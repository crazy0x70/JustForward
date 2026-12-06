import { randomUUID } from "node:crypto";
import { executeRaw, queryRaw, rawAffectedRows, withDatabaseTransaction, getDatabaseKind } from "./dbRuntime";
import { quoteIdentifier as q, boolLiteral } from "./dbCompat";
import { createForwardTest } from "./repositories/forwardTestRepository";
import { insertTcpingStat } from "./repositories/metricsRepository";
import { buildRuleTunnelProbeResult } from "./ruleTunnelProbeResult";
import { recoverUnsettledProbeBatches, type ManualTunnelProbe } from "./tunnelManualProbe";
import { isProbeRowSettled, tunnelProbeMethod } from "./linkTestMessages";
import { linkProbeMethodForRule } from "../shared/latencyProbe";
import { clearRuleLatencyQueryCaches } from "./ruleLatencyQueryCache";
import { appendPanelLog } from "./_core/panelLogger";
import type { ResolvedRuleChainedPlan } from "./ruleChainedTopology";

export async function queueRuleTunnelProbeBatch(rule: any, tunnel: any, probes: ManualTunnelProbe[], hosts: Map<number, any>) {
  if (!probes.length) throw new Error("隧道没有可测试的有效链路");
  const batchId = `rt-${randomUUID()}`;
  const hopMethod = tunnelProbeMethod(tunnel);
  const requests: any[] = probes.map(probe => ({ ...probe, kind: "tunnel-hop", method: hopMethod }));
  // Probe the target once per actual exit, not from an arbitrary entry. Each
  // alternative path includes its own exit-to-target result.
  const targets = new Map<number, Set<string>>();
  for (const probe of probes.filter(probe => probe.hopIndex === probe.hopCount - 1)) {
    const keys = targets.get(probe.toHostId) || new Set<string>();
    probe.pathKeys.forEach(key => keys.add(key));
    targets.set(probe.toHostId, keys);
  }
  for (const [fromHostId, keys] of targets) requests.push({
    kind: "forward-via-tunnel", fromHostId, toHostId: null,
    targetIp: rule.targetIp, targetPort: rule.targetPort, method: linkProbeMethodForRule(rule),
    pathKeys: [...keys], hopLabel: `出口 -> 目标 ${rule.targetIp}:${rule.targetPort}`,
    routeLabel: `${hosts.get(fromHostId)?.name || `主机${fromHostId}`} -> 目标 ${rule.targetIp}:${rule.targetPort}`,
  });
  return withDatabaseTransaction(async () => {
    let id = 0;
    for (const request of requests) id = Number(await createForwardTest({
      ruleId: Number(rule.id), userId: Number(rule.userId), hostId: request.fromHostId, batchId,
      message: JSON.stringify({ ...request, tunnelId: Number(tunnel.id),
        entryHostId: Number(tunnel.entryHostId), exitHostId: Number(tunnel.exitHostId), batchId }),
    }));
    appendPanelLog("info", `[SelfTest] rule=${rule.id} tunnel=${tunnel.id} batch=${batchId} queued segments=${requests.length}`);
    return { id, queued: requests.length, hostIds: [...new Set(requests.map(request => Number(request.fromHostId)))] };
  });
}

export async function queueChainedRuleTunnelProbeBatch(rule: any, rootTunnel: any, plan: ResolvedRuleChainedPlan) {
  if (!plan.probes.length) throw new Error("隧道没有可测试的有效链路");
  const batchId = `rt-${randomUUID()}`;
  const activeHostIds = new Set<number>();
  const queued = await withDatabaseTransaction(async () => {
    let id = 0;
    for (const probe of plan.probes) {
      const payload = JSON.stringify({
        edgeKey: probe.edgeKey,
        kind: probe.kind,
        fromHostId: probe.fromHostId,
        toHostId: probe.toHostId,
        dispatchHostId: probe.dispatchHostId,
        targetIp: probe.targetIp,
        targetPort: probe.targetPort,
        method: probe.method,
        hopIndex: probe.hopIndex,
        hopCount: probe.hopCount,
        hopLabel: probe.hopLabel,
        routeLabel: probe.routeLabel,
        pathKeys: probe.pathKeys,
        ...(probe.dnatPassthrough ? { dnatPassthrough: true, nextEdgeKeys: probe.nextEdgeKeys || [] } : {}),
        ...(probe.downstreamRuleId ? { downstreamRuleId: probe.downstreamRuleId } : {}),
        tunnelId: Number(probe.probeTunnelId || rootTunnel.id),
        entryHostId: Number(rootTunnel.entryHostId),
        exitHostId: Number(rootTunnel.exitHostId),
        batchId,
      });
      const preFailed = typeof probe.preFailedError === "string" && probe.preFailedError.trim().length > 0;
      id = Number(await createForwardTest({
        ruleId: Number(rule.id),
        userId: Number(rule.userId),
        hostId: probe.dispatchHostId,
        batchId,
        requestMessage: payload,
        message: preFailed ? probe.preFailedError!.trim() : payload,
        status: preFailed ? "failed" : "pending",
        listenOk: false,
        targetReachable: false,
        forwardOk: false,
      }));
      if (!preFailed) activeHostIds.add(probe.dispatchHostId);
    }
    appendPanelLog(
      "info",
      `[SelfTest] rule=${rule.id} chained-tunnel=${rootTunnel.id} batch=${batchId} chainRules=${plan.chainItems.map((item) => item.ruleId).join("->")} queued segments=${plan.probes.length} activeHosts=${activeHostIds.size}`,
    );
    return { id, queued: plan.probes.length, hostIds: Array.from(activeHostIds) };
  });
  if (queued.hostIds.length === 0) {
    await settleRuleTunnelProbeBatch(batchId);
  }
  return queued;
}

export async function settleRuleTunnelProbeBatch(batchId: string) {
  if (!batchId?.startsWith("rt-")) return false;
  return withDatabaseTransaction(async () => {
    const lock = getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE";
    const rows = await queryRaw<any>(`SELECT * FROM ${q("forward_tests")} WHERE ${q("batchId")} = ? ORDER BY ${q("id")}${lock}`, [batchId]);
    if (!rows.length || rows.every(isProbeRowSettled)) return false;
    const result = buildRuleTunnelProbeResult(rows)!;
    if (result.status === "running") return false;
    const claimed = await executeRaw(`UPDATE ${q("forward_tests")} SET ${q("batchSettled")} = ${boolLiteral(true)}
      WHERE ${q("batchId")} = ? AND ${q("batchSettled")} = ${boolLiteral(false)}`, [batchId]);
    if (!rawAffectedRows(claimed)) return false;
    await insertTcpingStat({ ruleId: Number(result.ruleId), hostId: Number(result.hostId),
      latencyMs: result.latencyMs, isTimeout: result.status !== "success" });
    clearRuleLatencyQueryCaches();
    const missingHosts = [...new Set(rows.filter(row => row.status === "timeout").map(row => row.hostId))];
    appendPanelLog(result.status === "success" && !missingHosts.length ? "info" : "warn",
      `[SelfTest] rule=${result.ruleId} batch=${batchId} completed segments=${rows.length} status=${result.status} latency=${result.latencyMs ?? "-"}ms unreportedHosts=${missingHosts.join(",") || "-"}`);
    return true;
  });
}

export async function recoverRuleTunnelProbeBatches() {
  await recoverUnsettledProbeBatches("rt-", settleRuleTunnelProbeBatch);
}
