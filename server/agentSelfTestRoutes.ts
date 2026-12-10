import { Router, Request, Response } from "express";
import * as db from "./db";
import { claimPendingSelfTestsForAgent, parseSelfTestMeta } from "./agentRouteUtils";
import { recordTunnelHopTestResult } from "./tunnelHopTestState";
import { recordHopTestResult } from "./hopTestState";
import { appendPanelLog } from "./_core/panelLogger";
import { getAgentHostIdentityFromRequest } from "./agentAuth";
import { normalizeLinkProbeMethod } from "@shared/latencyProbe";
import { cleanTunnelSeriesLabel, resolveSegmentProbeMethod, structuredLinkTestMessage, tunnelHopLatencyMode, tunnelHopModeText, tunnelProbeMethod } from "./linkTestMessages";
import { canReuseRecentTunnelLatencySample, combineTunnelRuleLatencySample, tunnelRuleLatencySampleSucceeded } from "./ruleLatency";
import { clearRuleLatencyQueryCaches } from "./ruleLatencyQueryCache";
import { waitForTunnelLatencyRefresh } from "./tunnelLatencyRefresh";
import { getTunnelAutoHopDetails } from "./tunnelAutoLatencyState";
import { getTunnelMultiEntryHopDetails } from "./tunnelMultiEntryLatencyState";
import { tunnelProbeTopologyKey } from "./probeTopology";
import { isTunnelRelayFailover } from "../shared/tunnelRelay";
import { selectTunnelLatencyDetailPathKey, structuredTunnelMessageMatchesLatency, timestampMs, tunnelDetailsMatchTopology, tunnelLatencySampleIsAfterBaseline } from "./tunnelLatencyDetails";
import { FORWARD_TUNNEL_LATENCY_WAIT_MS } from "./selfTestTiming";
import { settleManualTunnelProbeBatch } from "./tunnelManualProbe";
import { settleRuleTunnelProbeBatch } from "./ruleTunnelManualProbe";
import { settleForwardChainProbeBatch } from "./forwardChainManualProbe";
import { resolveEnabledTunnelEntryHostIds } from "./userAgentRefresh";

async function loadTunnelTopology(tunnel: any) {
  const tunnelId = Number(tunnel?.id || 0);
  if (!tunnelId) return null;
  const [hops, exitNodes, entryHostIdSet] = await Promise.all([
    db.getTunnelHops(tunnelId).catch(() => []) as Promise<any[]>,
    db.getTunnelExitNodes(tunnelId).catch(() => []) as Promise<any[]>,
    resolveEnabledTunnelEntryHostIds(tunnel).catch(() => new Set(Number(tunnel?.entryHostId || 0) > 0 ? [Number(tunnel.entryHostId)] : [])),
  ]);
  return { tunnelId, hops, exitNodes, entryHostIds: Array.from(entryHostIdSet).sort((a, b) => a - b) };
}

async function isTunnelDetailsCurrent(tunnel: any, details: any[]) {
  const topo = await loadTunnelTopology(tunnel);
  return topo ? tunnelDetailsMatchTopology({ tunnel, hops: topo.hops, exitNodes: topo.exitNodes, entryHostIds: topo.entryHostIds, details }) : false;
}

async function loadFreshTunnelAutoDetails(tunnel: any, latestLatency: any) {
  const topo = await loadTunnelTopology(tunnel);
  if (!topo) return [];
  const { tunnelId, hops, exitNodes, entryHostIds } = topo;
  const topologyKey = tunnelProbeTopologyKey(tunnel, hops, exitNodes);
  const hopCount = isTunnelRelayFailover(tunnel, hops) ? 2 : (Array.isArray(hops) && hops.length >= 2 ? hops.length - 1 : 1);
  const referenceAt = timestampMs(latestLatency?.recordedAt);
  const batchSeries = await db.getTunnelLatencyBranchSeriesForTotal(tunnelId, Number(latestLatency?.id || 0)).catch(() => []) as any[];
  const pathKey = selectTunnelLatencyDetailPathKey(latestLatency, batchSeries);
  const rawDetails = entryHostIds.length > 1
    ? getTunnelMultiEntryHopDetails({ tunnelId, expectedEntryHostIds: entryHostIds, hopCount, generation: `${topologyKey}:entries:${entryHostIds.join(",")}`, pathKey, referenceAt })
    : getTunnelAutoHopDetails({ tunnelId, hopCount, generation: topologyKey, pathKey, referenceAt });
  if (!rawDetails?.length) return [];

  const hostIds = Array.from(new Set(rawDetails.flatMap((d) => [d.fromHostId, d.toHostId].map((v) => Number(v || 0)).filter((v) => v > 0))));
  const hostRows = await Promise.all(hostIds.map((hid) => db.getHostById(hid).catch(() => null)));
  const hostNames = new Map(hostIds.map((hid, idx) => [hid, String((hostRows[idx] as any)?.name || `主机${hid}`)]));
  return rawDetails.map((detail, index) => {
    const fromId = Number(detail.fromHostId || 0) || 0;
    const toId = Number(detail.toHostId || 0) || 0;
    const fromName = hostNames.get(fromId) || (fromId > 0 ? `主机${fromId}` : `节点 ${index + 1}`);
    const toName = hostNames.get(toId) || (toId > 0 ? `主机${toId}` : `节点 ${index + 2}`);
    const success = !detail.isTimeout && typeof detail.latencyMs === "number" && detail.latencyMs > 0;
    return {
      success, latencyMs: success ? detail.latencyMs : null, message: success ? null : "隧道跳探测超时",
      fromHostId: fromId || null, toHostId: toId || null, hopIndex: detail.hopIndex, hopCount: detail.hopCount,
      hopLabel: `${detail.hopIndex + 1}/${detail.hopCount} ${fromId || fromName}->${toId || toName}`,
      routeLabel: `${fromName} -> ${toName}`, method: tunnelProbeMethod(tunnel), pending: false,
    };
  });
}

export function registerAgentSelfTestRoutes(agentRouter: Router) {
  agentRouter.post("/api/agent/selftest-result", async (req: Request, res: Response) => {
    try {
      const host = await getAgentHostIdentityFromRequest(req);
      if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
      const { testId, targetReachable, latencyMs, message, resolvedTargetIp } = req.body || {};
      if (!Number.isInteger(testId) || testId <= 0) { res.status(400).json({ error: "testId is required" }); return; }
      const t = await db.getForwardTestById(testId);
      if (!t || t.hostId !== host.id) { res.status(404).json({ error: "test not found" }); return; }

      const meta = parseSelfTestMeta((t as any).requestMessage ?? (t as any).message);
      const success = !!targetReachable;
      const cleanLatency = typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0 ? Math.max(1, Math.round(latencyMs)) : null;
      const cleanMessage = typeof message === "string" ? message.slice(0, 4000) : null;
      const cleanResolvedTargetIp = typeof resolvedTargetIp === "string" ? resolvedTargetIp.trim().slice(0, 255) : "";
      if (typeof targetReachable !== "boolean" || (targetReachable && cleanLatency === null)) {
        res.status(400).json({ error: "Invalid probe result: successful probes require a finite latency" });
        return;
      }

      const durableBatchId = String((t as any).batchId || "");
      if (/^(?:tp|fc|rt|pe)-/.test(durableBatchId)) {
        const accepted = await db.completeForwardTestIfActive(testId, {
          status: success ? "success" : "failed", listenOk: true, targetReachable: success, forwardOk: success,
          latencyMs: success ? cleanLatency : null, message: cleanMessage,
        });
        if (durableBatchId.startsWith("tp-")) await settleManualTunnelProbeBatch(durableBatchId);
        else if (durableBatchId.startsWith("rt-")) await settleRuleTunnelProbeBatch(durableBatchId);
        else if (durableBatchId.startsWith("fc-")) await settleForwardChainProbeBatch(durableBatchId);
        res.json({ success: true, ignored: !accepted });
        return;
      }

      const isForwardViaTunnel = meta?.kind === "forward-via-tunnel" && typeof meta.tunnelId === "number";
      const tunnelLatencyBaselineId = isForwardViaTunnel ? Number((meta as any).tunnelLatencyBaselineId || 0) : 0;
      const refreshedTunnelLatency = isForwardViaTunnel
        ? await waitForTunnelLatencyRefresh({ tunnelId: meta.tunnelId, baselineId: tunnelLatencyBaselineId, loadLatest: db.getLatestTunnelLatency, waitMs: FORWARD_TUNNEL_LATENCY_WAIT_MS })
        : null;
      if (!isForwardViaTunnel) {
        const accepted = await db.completeForwardTestIfActive(testId, {
          status: success ? "success" : "failed", listenOk: true, targetReachable: !!targetReachable, forwardOk: success,
          latencyMs: cleanLatency, message: cleanMessage,
        });
        if (!accepted) { res.json({ success: true, ignored: true }); return; }
      }

      if (meta?.kind === "tunnel" && typeof meta.tunnelId === "number") {
        if (success) await db.updateTunnelRunningStatus(meta.tunnelId, true);
        await db.updateTunnelTestResult(meta.tunnelId, { status: success ? "success" : "failed", latencyMs: success ? cleanLatency : null, message: cleanMessage });
        await db.insertTunnelLatencyStat({ tunnelId: meta.tunnelId, latencyMs: success ? cleanLatency : null, isTimeout: !success }, { message: cleanMessage });
        if (success) console.log(`[TunnelTest] tunnel=${meta.tunnelId} entry-agent tcping success latency=${cleanLatency}ms`);
        else console.warn(`[TunnelTest] tunnel=${meta.tunnelId} entry-agent tcping failed: ${cleanMessage || "unknown"}`);
      }

      if (meta?.kind === "tunnel-hop" && typeof meta.tunnelId === "number") {
        const hopLabel = String((meta as any).hopLabel || "hop");
        const latencyMode = tunnelHopLatencyMode(meta as any);
        const modeText = tunnelHopModeText(latencyMode);
        const aggregate = recordTunnelHopTestResult(testId, {
          success, latencyMs: success ? cleanLatency : null, message: cleanMessage, hopLabel,
          routeLabel: typeof (meta as any).routeLabel === "string" ? (meta as any).routeLabel : null,
          groupKey: typeof (meta as any).groupKey === "string" ? (meta as any).groupKey : null,
          groupLabel: typeof (meta as any).groupLabel === "string" ? (meta as any).groupLabel : null,
        }, { latencyMode, successPrefix: modeText.successPrefix, failurePrefix: modeText.failurePrefix, totalLabel: modeText.totalLabel });
        if (success) console.log(`[TunnelTest] tunnel=${meta.tunnelId} ${hopLabel} success latency=${cleanLatency ?? "-"}ms`);
        else console.warn(`[TunnelTest] tunnel=${meta.tunnelId} ${hopLabel} failed: ${cleanMessage || "unknown"}`);
        if (aggregate) {
          const aggregateMessage = structuredLinkTestMessage({ kind: modeText.kind, tunnelId: aggregate.tunnelId, message: aggregate.message, details: aggregate.details, totalLatencyMs: aggregate.latencyMs });
          if (aggregate.success) await db.updateTunnelRunningStatus(aggregate.tunnelId, true);
          await db.updateTunnelTestResult(aggregate.tunnelId, { status: aggregate.success ? "success" : "failed", latencyMs: aggregate.success ? aggregate.latencyMs : null, message: aggregateMessage });
          const recordedAt = new Date();
          if (latencyMode === "max") {
            let idx = 0;
            for (const detail of aggregate.details || []) {
              idx += 1;
              const branchLatency = typeof (detail as any).latencyMs === "number" && (detail as any).latencyMs > 0 ? Number((detail as any).latencyMs) : null;
              await db.insertTunnelLatencyStat({
                tunnelId: aggregate.tunnelId, latencyMs: (detail as any).success ? branchLatency : null, isTimeout: !(detail as any).success,
                seriesKey: idx === 1 ? "primary" : `exit-${idx}`, seriesLabel: cleanTunnelSeriesLabel((detail as any).routeLabel || (detail as any).hopLabel, `出口 ${idx}`), recordedAt,
              }, { preserveMessage: true, updateTunnel: false });
            }
          }
          await db.insertTunnelLatencyStat({
            tunnelId: aggregate.tunnelId, latencyMs: aggregate.success ? aggregate.latencyMs : null, isTimeout: !aggregate.success,
            seriesKey: "total", seriesLabel: modeText.seriesLabel, recordedAt,
          }, { message: aggregateMessage });
          if (aggregate.success) console.log(`[TunnelTest] tunnel=${aggregate.tunnelId} multi-hop total latency=${aggregate.latencyMs}ms`);
          else console.warn(`[TunnelTest] tunnel=${aggregate.tunnelId} multi-hop failed: ${aggregate.message}`);
        }
      }

      if (isForwardViaTunnel) {
        const tunnel = await db.getTunnelById(meta.tunnelId);
        const tunnelLatencyRefreshed = tunnelLatencySampleIsAfterBaseline(refreshedTunnelLatency, tunnelLatencyBaselineId);
        const tunnelProbeReused = !tunnelLatencyRefreshed && canReuseRecentTunnelLatencySample({ sample: refreshedTunnelLatency, tunnel });
        const tunnelLatency = tunnelLatencyRefreshed || tunnelProbeReused ? refreshedTunnelLatency : null;
        const combinedLatency = combineTunnelRuleLatencySample({
          targetLatencyMs: cleanLatency, targetIsTimeout: !success,
          tunnelLatencyMs: (tunnelLatency as any)?.latencyMs, tunnelIsTimeout: !!(tunnelLatency as any)?.isTimeout, tunnelRecordedAt: (tunnelLatency as any)?.recordedAt,
        });
        const tunnelLatencyMs = combinedLatency && !combinedLatency.isTimeout && typeof (tunnelLatency as any)?.latencyMs === "number" ? Number((tunnelLatency as any).latencyMs) : 0;
        let tunnelDetails: any[] = tunnelLatency ? await loadFreshTunnelAutoDetails(tunnel, tunnelLatency) : [];
        const tunnelMessage = typeof (tunnel as any)?.lastTestMessage === "string" ? String((tunnel as any).lastTestMessage).trim() : "";
        const tunnelTestStatus = String((tunnel as any)?.lastTestStatus || "");
        if (tunnelLatency && !tunnelDetails.length && tunnelMessage.startsWith("{") && tunnelTestStatus !== "pending" && tunnelTestStatus !== "running") {
          try {
            const parsed = JSON.parse(tunnelMessage);
            if (Array.isArray(parsed?.details) && structuredTunnelMessageMatchesLatency(parsed?.generatedAt, (tunnelLatency as any)?.recordedAt)) {
              tunnelDetails = parsed.details
                .filter((d: any) => !d?.pending && (d?.success || d?.message || typeof d?.latencyMs === "number"))
                .map((d: any) => ({
                  success: !!d.success, latencyMs: typeof d.latencyMs === "number" ? d.latencyMs : null, message: typeof d.message === "string" ? d.message : null,
                  fromHostId: Number(d.fromHostId || 0) || null, toHostId: Number(d.toHostId || 0) || null,
                  hopIndex: typeof d.hopIndex === "number" && Number.isInteger(d.hopIndex) && d.hopIndex >= 0 ? d.hopIndex : null,
                  hopCount: typeof d.hopCount === "number" && Number.isInteger(d.hopCount) && d.hopCount > 0 ? d.hopCount : null,
                  hopLabel: typeof d.hopLabel === "string" ? d.hopLabel : null, routeLabel: typeof d.routeLabel === "string" ? d.routeLabel : null,
                  method: resolveSegmentProbeMethod(d.method, tunnelProbeMethod(tunnel)), pending: d.pending === true,
                  groupKey: typeof d.groupKey === "string" ? d.groupKey : null, groupLabel: typeof d.groupLabel === "string" ? d.groupLabel : null,
                }));
              if (!(await isTunnelDetailsCurrent(tunnel, tunnelDetails))) tunnelDetails = [];
            }
          } catch { tunnelDetails = []; }
        }
        const overallSuccess = tunnelRuleLatencySampleSucceeded(success, combinedLatency);
        const tunnelProbeTimedOut = !tunnelLatency || !!(tunnelLatency as any).isTimeout;
        const overallTimedOut = success && (!combinedLatency || combinedLatency.isTimeout);
        const totalLatency = combinedLatency && !combinedLatency.isTimeout ? combinedLatency.latencyMs : null;
        const target = `${meta.targetIp || "-"}:${meta.targetPort || "-"}`;
        const resolvedTargetText = cleanResolvedTargetIp && cleanResolvedTargetIp !== String(meta.targetIp || "").trim() ? `解析到 ${cleanResolvedTargetIp}` : "";
        const messageParts = [
          `隧道整体链路测试 ${overallSuccess ? "成功" : overallTimedOut ? "超时" : "失败"}`,
          `出口到目标 ${target}${success ? ` ${cleanLatency}ms` : ""}${resolvedTargetText ? `，${resolvedTargetText}` : ""}`,
        ];
        if (tunnelLatencyMs > 0) messageParts.push(`隧道段 ${tunnelLatencyMs}ms`);
        if (tunnelProbeTimedOut) messageParts.push("隧道段探测超时");
        if (tunnelProbeReused) messageParts.push("隧道探测未刷新，沿用最近成功样本");
        if (cleanMessage && !success) messageParts.push(cleanMessage);
        const structuredMessage = structuredLinkTestMessage({
          kind: "forward-via-tunnel", tunnelId: meta.tunnelId, message: messageParts.join("; "), totalLatencyMs: totalLatency, tunnelProbeTimedOut,
          details: [...tunnelDetails, {
            success, latencyMs: success ? cleanLatency : null,
            message: success && resolvedTargetText ? resolvedTargetText : success ? null : (cleanMessage || messageParts.join("; ")),
            fromHostId: Number(host.id) || null, hopLabel: `出口 -> 目标 ${target}`, routeLabel: `出口 -> 目标 ${target}`, method: normalizeLinkProbeMethod(meta.method),
          }],
        });
        const accepted = await db.completeForwardTestIfActive(testId, {
          status: overallSuccess ? "success" : overallTimedOut ? "timeout" : "failed",
          listenOk: true, targetReachable: success, forwardOk: overallSuccess, latencyMs: totalLatency, message: structuredMessage,
        });
        if (!accepted) { res.json({ success: true, ignored: true }); return; }
        if (combinedLatency) {
          await db.insertTcpingStat({ ruleId: Number(t.ruleId), hostId: Number(host.id), latencyMs: combinedLatency.isTimeout ? null : combinedLatency.latencyMs, isTimeout: combinedLatency.isTimeout });
          clearRuleLatencyQueryCaches();
        }
        console.log(`[SelfTest] tunnel rule overall test=${testId} tunnel=${meta.tunnelId} success=${overallSuccess} targetLatency=${cleanLatency ?? "-"}ms tunnelLatency=${tunnelLatencyMs || "-"}ms total=${totalLatency ?? "-"}ms`);
      }

      if (meta?.kind === "forward-via-tunnel-entry" && typeof meta.tunnelId === "number") {
        const entryTarget = `${meta.entryIp || "-"}:${meta.entrySourcePort || "-"}`;
        const finalTarget = `${meta.targetIp || "-"}:${meta.targetPort || "-"}`;
        const parts = [`隧道入口端口检测 ${success ? "成功" : "失败"}`, `入口 ${entryTarget}${success && cleanLatency !== null ? ` ${cleanLatency}ms` : ""}`, `最终目标 ${finalTarget}`];
        if (cleanMessage && !success) parts.push(cleanMessage);
        await db.updateForwardTestResult(testId, { status: success ? "success" : "failed", listenOk: success, targetReachable: success, forwardOk: success, latencyMs: success ? cleanLatency : null, message: parts.join("; ") });
        if (success) console.log(`[SelfTest] tunnel rule entry-port test=${testId} tunnel=${meta.tunnelId} success latency=${cleanLatency ?? "-"}ms entry=${entryTarget} target=${finalTarget}`);
        else console.warn(`[SelfTest] tunnel rule entry-port test=${testId} tunnel=${meta.tunnelId} failed entry=${entryTarget} target=${finalTarget}: ${cleanMessage || "unknown"}`);
      }

      if (meta?.kind === "forward-chain" && typeof meta.groupId === "number") {
        const entryTarget = `${meta.entryIp || "-"}:${meta.entrySourcePort || "-"}`;
        const finalTarget = `${meta.targetIp || "-"}:${meta.targetPort || "-"}`;
        const hopLabel = String((meta as any).hopLabel || "");
        const latencyMode = (meta as any).latencyMode === "multi-source-remaining-path" ? "multi-source-remaining-path" : (meta as any).latencyMode === "remaining-path" ? "remaining-path" : "sum";
        if (hopLabel) {
          const aggregate = recordHopTestResult(testId, {
            success, latencyMs: success ? cleanLatency : null, message: cleanMessage, hopLabel,
            routeLabel: typeof (meta as any).routeLabel === "string" ? (meta as any).routeLabel : null,
            method: normalizeLinkProbeMethod((meta as any).method),
          }, { successPrefix: "转发链逐跳测试成功", failurePrefix: "转发链逐跳测试失败", latencyMode });
          if (aggregate) {
            const aggregateMessage = structuredLinkTestMessage({ kind: "forward-chain-hop-summary", groupId: meta.groupId, message: aggregate.message, details: aggregate.details, totalLatencyMs: aggregate.latencyMs });
            await db.updateForwardTestResult(testId, {
              status: aggregate.success ? "success" : "failed", listenOk: aggregate.success, targetReachable: aggregate.success, forwardOk: aggregate.success,
              latencyMs: aggregate.success ? aggregate.latencyMs : null, message: aggregateMessage,
            });
            await db.insertForwardGroupLatencyStat({ groupId: meta.groupId, latencyMs: aggregate.success ? aggregate.latencyMs : null, isTimeout: !aggregate.success });
            appendPanelLog(aggregate.success ? "info" : "warn", `[SelfTest] forward-chain group=${meta.groupId} aggregate success=${aggregate.success} latency=${aggregate.success && aggregate.latencyMs !== null ? `${aggregate.latencyMs}ms` : "-"} message=${aggregate.message}`);
          }
          res.json({ success: true });
          return;
        }
        const parts = [`转发链检测 ${success ? "成功" : "失败"}`, `入口 ${entryTarget}${success && cleanLatency !== null ? ` ${cleanLatency}ms` : ""}`, `最终目标 ${finalTarget}`];
        if (cleanMessage && !success) parts.push(cleanMessage);
        await db.updateForwardTestResult(testId, { status: success ? "success" : "failed", listenOk: success, targetReachable: success, forwardOk: success, latencyMs: success ? cleanLatency : null, message: parts.join("; ") });
        appendPanelLog(success ? "info" : "warn", `[SelfTest] forward-chain test=${testId} group=${meta.groupId} success=${success} latency=${success && cleanLatency !== null ? `${cleanLatency}ms` : "-"} entry=${entryTarget} target=${finalTarget}${cleanMessage && !success ? ` message=${cleanMessage}` : ""}`);
      }

      if (!meta || meta.kind === "forward-group") {
        await db.insertTcpingStat({ ruleId: Number(t.ruleId), hostId: Number(host.id), latencyMs: success && cleanLatency !== null ? cleanLatency : null, isTimeout: !success || cleanLatency === null });
        clearRuleLatencyQueryCaches();
        appendPanelLog(success ? "info" : "warn", `[SelfTest] rule=${t.ruleId} direct test=${testId} host=${host.id} success=${success} latency=${success && cleanLatency !== null ? `${cleanLatency}ms` : "-"}${cleanMessage ? ` message=${cleanMessage}` : ""}`);
      }
      res.json({ success: true });
    } catch (error) {
      console.error("[Agent SelfTest] Error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  agentRouter.post("/api/agent/selftest-pull", async (req: Request, res: Response) => {
    try {
      const host = await getAgentHostIdentityFromRequest(req);
      if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
      const selfTests = await claimPendingSelfTestsForAgent({
        pendingTests: await db.getPendingForwardTestsByHost(host.id),
        markRunning: (testId) => db.markForwardTestRunning(testId),
        resolveRule: (ruleId) => db.getForwardRuleById(ruleId),
      });
      res.json({ success: true, selfTests });
    } catch (error) {
      console.error("[Agent SelfTest Pull] Error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });
}
