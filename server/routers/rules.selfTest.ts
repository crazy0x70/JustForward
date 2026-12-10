import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import * as db from "../db";
import { appendPanelLog } from "../_core/panelLogger";
import { pushAgentRefresh } from "../agentEvents";
import { planManualTunnelProbes } from "../tunnelManualProbe";
import { queueChainedRuleTunnelProbeBatch, queueRuleTunnelProbeBatch } from "../ruleTunnelManualProbe";
import { resolveRuleChainedPlan } from "../ruleChainedTopology";
import { requireRuleProtocolEnabled } from "../forwardProtocolSettings";
import { randomUUID } from "node:crypto";
import { linkProbeMethodForRule } from "@shared/latencyProbe";
import { ruleLatencySeriesQueryCache as selfTestQueryCache, latencyHistoryQueryCache } from "../ruleLatencyQueryCache";
import { latencyChartBucketSeconds } from "../../shared/latencyHistory";
import { latencyHistoryWindowInput, resolveLatencyHistoryWindow } from "../latencyHistoryWindow";

const isEnabledFlag = (value: unknown) => value === true || Number(value) === 1;

async function getOwnedRule(ruleId: number, user: { id: number; role: string }, forbiddenMsg?: string) {
  const rule = await db.getForwardRuleById(ruleId);
  if (!rule) {
    if (forbiddenMsg) throw new Error("规则不存在");
    return null;
  }
  if (user.role !== "admin" && rule.userId !== user.id) {
    if (forbiddenMsg) throw new Error(forbiddenMsg);
    return null;
  }
  return rule;
}

export const selfTestRulesRouter = router({
  probeStatistics: protectedProcedure
    .input(z.object({ ruleId: z.number().int().positive(), ...latencyHistoryWindowInput }))
    .query(async ({ input, ctx }) => {
      await getOwnedRule(input.ruleId, ctx.user, "无权查看此规则");
      const window = resolveLatencyHistoryWindow(input);
      return (window.longHistory ? latencyHistoryQueryCache : selfTestQueryCache).get(
        `ruleProbeStatistics:${ctx.user.id}:${input.ruleId}:${window.cacheKey}`, window.cacheOptions,
        () => db.getTcpingProbeStatisticsByRule(input.ruleId, window.since, window.until),
      );
    }),

  tcpingSeries: protectedProcedure
    .input(z.object({ ruleId: z.number(), ...latencyHistoryWindowInput }))
    .query(async ({ input, ctx }) => {
      await getOwnedRule(input.ruleId, ctx.user, "无权查看此规则");
      const window = resolveLatencyHistoryWindow(input);
      return (window.longHistory ? latencyHistoryQueryCache : selfTestQueryCache).get(
        `tcpingSeries:${ctx.user.id}:${input.ruleId}:${window.cacheKey}`, window.cacheOptions,
        () => db.getTcpingSeriesByRule(input.ruleId, { ...window, bucketSeconds: latencyChartBucketSeconds(window.hours) }),
      );
    }),

  startSelfTest: protectedProcedure
    .input(z.object({ ruleId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const rule = (await getOwnedRule(input.ruleId, ctx.user, "无权操作此规则"))!;
      await requireRuleProtocolEnabled(rule);
      let hostId = rule.hostId;
      let runtimeRule: any = rule;
      let requestMessage: string | null = null;

      if ((rule as any).isForwardGroupTemplate && (rule as any).forwardGroupId) {
        const group = await db.getForwardGroupById(Number((rule as any).forwardGroupId)) as any;
        if (group?.groupMode === "port") {
          if (!group.isEnabled) throw new Error("转发组不存在或已停用");
          if (Number(group.entryGroupId) > 0 && !(await db.getForwardGroupById(Number(group.entryGroupId)))?.isEnabled) {
            throw new Error("入口组不存在或已停用");
          }
          const members = (group.members || []).filter((m: any) => m.memberType === "host" && isEnabledFlag(m.isEnabled));
          if (!members.length) throw new Error("端口转发没有可测试的入口");
          const children = await db.getForwardGroupChildRulesForTemplate(Number(rule.id)) as any[];
          const batchId = `pe-${randomUUID()}`;
          const testHostIds = new Set<number>();
          let firstTestId = 0;
          await db.withDatabaseTransaction(async () => {
            for (const member of members) {
              const entryHostId = Number(member.hostId);
              const [sourceHost, liveness] = await Promise.all([db.getHostById(entryHostId), db.resolveMemberAgentLiveness(member)]);
              const child = children.find((c) => Number(c.forwardGroupMemberId) === Number(member.id)
                && Number(c.hostId) === entryHostId && !isEnabledFlag(c.pendingDelete) && isEnabledFlag(c.isEnabled));
              const error = liveness.trafficExcluded ? "入口主机流量达量，已暂停参与转发"
                : !liveness.available ? "入口主机离线，无法执行探测"
                : !child ? "入口规则尚未同步，请检查节点运行详情" : null;
              if (child) await requireRuleProtocolEnabled(child);
              const snap = child || rule;
              const id = await db.createForwardTest({
                ruleId: rule.id, hostId: entryHostId, userId: rule.userId, batchId, message: error, status: error ? "failed" : "pending",
                listenOk: false, targetReachable: false, forwardOk: false,
                requestMessage: JSON.stringify({
                  kind: "forward-group", groupId: group.id, memberId: member.id, runtimeRuleId: child?.id || 0,
                  forwardType: snap.forwardType, sourcePort: snap.sourcePort, targetIp: snap.targetIp, targetPort: snap.targetPort,
                  method: linkProbeMethodForRule(snap), sourceLabel: sourceHost?.name || `主机 #${entryHostId}`, targetLabel: rule.name,
                }),
              });
              if (!firstTestId) firstTestId = Number(id);
              if (!error) testHostIds.add(entryHostId);
            }
          });
          for (const id of testHostIds) pushAgentRefresh(id, "port-entry-selftest", { urgent: true });
          appendPanelLog("info", `[SelfTest] rule=${rule.id} port-group=${group.id} batch=${batchId} entries=${members.length} dispatchedHosts=${testHostIds.size}`);
          return { id: firstTestId, queued: members.length };
        }
        if (String(group?.groupMode || "failover") === "chain") {
          await db.syncForwardGroupRules(Number(group.id));
          const probes = await db.getForwardGroupChainProbes(Number(group.id), { includeFinalTarget: true, templateRule: rule });
          if (probes.length === 0) throw new Error("转发链没有可测试的有效链路");
          const chainLatencyMode = probes.some((p) => p.method === "tcp") && ["iptables", "nftables"].includes(String(group.forwardType || "").trim().toLowerCase())
            ? (Number(group.entryGroupId || 0) > 0 ? "multi-source-remaining-path" : "remaining-path")
            : "sum";
          const batchId = `fc-${randomUUID()}`;
          const testHostIds = new Set<number>();
          let firstTestId = 0;
          await db.withDatabaseTransaction(async () => {
            for (const probe of probes) {
              const testId = await db.createForwardTest({
                ruleId: rule.id, hostId: probe.fromHostId, userId: rule.userId, status: "pending",
                listenOk: false, targetReachable: false, forwardOk: false, batchId,
                requestMessage: JSON.stringify({
                  kind: "forward-chain", groupId: group.id, ruleId: rule.id,
                  entryIp: probe.targetIp, entrySourcePort: probe.targetPort, targetIp: probe.targetIp, targetPort: probe.targetPort,
                  method: probe.method, hopLabel: probe.hopLabel, routeLabel: probe.routeLabel, batchId, latencyMode: chainLatencyMode, runtimeDependent: probe.runtimeDependent,
                }),
              });
              if (!firstTestId) firstTestId = Number(testId);
              testHostIds.add(probe.fromHostId);
            }
          });
          appendPanelLog("info", `[SelfTest] rule=${rule.id} forward-chain=${group.id} batch=${batchId} queued segments=${probes.length} sourceHosts=${testHostIds.size}`);
          for (const id of testHostIds) pushAgentRefresh(id, "forward-chain-rule-selftest", { urgent: true });
          return { id: firstTestId, queued: probes.length };
        }
        const selected = await db.getForwardGroupRuleForSelfTest(rule, group);
        runtimeRule = selected.rule;
        await requireRuleProtocolEnabled(runtimeRule);
        hostId = runtimeRule.hostId;
        const sourceHost = await db.getHostById(hostId);
        requestMessage = JSON.stringify({
          kind: "forward-group", groupId: selected.groupId, memberId: selected.memberId, runtimeRuleId: runtimeRule.id,
          forwardType: runtimeRule.forwardType, sourcePort: runtimeRule.sourcePort, targetIp: runtimeRule.targetIp, targetPort: runtimeRule.targetPort,
          method: linkProbeMethodForRule(runtimeRule), sourceLabel: sourceHost?.name || `主机 #${hostId}`, targetLabel: rule.name,
        });
      }

      if (runtimeRule.tunnelId) {
        const tunnel = await db.getTunnelById(runtimeRule.tunnelId);
        if (!tunnel) throw new Error("隧道不存在");
        if (!runtimeRule.targetIp) throw new Error("目标地址不可用，请检查规则目标地址");
        const chainedPlan = await resolveRuleChainedPlan(rule, ctx.user, { runtimeRule });
        const queueInput = { ...runtimeRule, id: rule.id, userId: rule.userId };
        if (chainedPlan.isChained) {
          const queued = await queueChainedRuleTunnelProbeBatch(queueInput, tunnel, chainedPlan);
          for (const id of queued.hostIds) pushAgentRefresh(id, "forward-selftest-via-tunnel", { urgent: true });
          return { id: queued.id, queued: queued.queued };
        }
        const [hops, exits, entryGroup] = await Promise.all([
          db.getTunnelHops(Number(tunnel.id)), db.getTunnelExitNodes(Number(tunnel.id)),
          tunnel.entryGroupId ? db.getForwardGroupById(Number(tunnel.entryGroupId)) : null,
        ]);
        const entryHostIds = [...new Set<number>(isEnabledFlag(entryGroup?.isEnabled) && entryGroup?.groupMode === "entry"
          ? (entryGroup.members || []).filter((m: any) => m.memberType === "host" && (m.isEnabled == null || isEnabledFlag(m.isEnabled)))
              .map((m: any) => Number(m.hostId)).filter((id: number) => id > 0)
          : [])];
        if (!entryHostIds.length) entryHostIds.push(Number(tunnel.entryHostId));
        const hostIds = [...new Set([...entryHostIds, Number(tunnel.exitHostId), ...hops.map((h: any) => Number(h.hostId)), ...exits.map((e: any) => Number(e.hostId))])];
        const hostRows = await Promise.all(hostIds.map((id) => db.getHostById(id)));
        const hosts = new Map(hostIds.map((id, i) => [id, hostRows[i]]));
        const queued = await queueRuleTunnelProbeBatch(queueInput, tunnel, planManualTunnelProbes({ tunnel, hops, exits, entryHostIds, hosts }), hosts);
        for (const id of queued.hostIds) pushAgentRefresh(id, "forward-selftest-via-tunnel", { urgent: true });
        return { id: queued.id, queued: queued.queued };
      }

      const targetHost = await db.getHostById(hostId);
      if (targetHost && !targetHost.isOnline) {
        const id = await db.createForwardTest({
          ruleId: rule.id, hostId, userId: rule.userId, status: "failed",
          listenOk: false, targetReachable: false, forwardOk: false, requestMessage, message: "入口主机离线，无法执行探测",
        });
        appendPanelLog("warn", `[SelfTest] rule=${rule.id} skipped direct test=${id}: host=${hostId} offline`);
        return { id };
      }

      const id = await db.createForwardTest({
        ruleId: rule.id, hostId, userId: rule.userId, status: "pending", listenOk: false, targetReachable: false, forwardOk: false, requestMessage, message: null,
      });
      pushAgentRefresh(hostId, "forward-selftest", { urgent: true });
      appendPanelLog("info", `[SelfTest] rule=${rule.id} queued direct test=${id} from host=${hostId} to target=${rule.targetIp}:${rule.targetPort}`);
      return { id };
    }),

  linkTopology: protectedProcedure
    .input(z.object({ ruleId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const rule = await getOwnedRule(input.ruleId, ctx.user);
      if (!rule) return null;
      const { isChained, chainItems, finalTarget, finalTargetIp, sourceLabel, targetLabel, nodeMeta, nodeTooltips, plannedSegments } = await resolveRuleChainedPlan(rule, ctx.user);
      return { isChained, chainItems, finalTarget, finalTargetIp, sourceLabel, targetLabel, nodeMeta, nodeTooltips, plannedSegments };
    }),

  latestTest: protectedProcedure
    .input(z.object({ ruleId: z.number(), includeActive: z.boolean().optional().default(true) }))
    .query(async ({ input, ctx }) => {
      const rule = await getOwnedRule(input.ruleId, ctx.user);
      return rule ? (await db.getLatestForwardTest(input.ruleId, { includeActive: input.includeActive })) || null : null;
    }),
});
