import { Router, Request, Response } from "express";
import * as db from "./db";
import { sourceAnalyticsEnabled, parseSourceObservations } from "./repositories/operationsRepository";
import { isHostMetricsWatching } from "./agentEvents";
import { resolveEnabledTunnelEntryHostIds } from "./userAgentRefresh";
import {
  enqueueTrafficIngest,
  shouldAccountForwardRuleTraffic,
  trafficAccountingHostIds,
} from "./trafficIngestPipeline";
export { shouldAccountForwardRuleTraffic, trafficAccountingHostIds };
import {
  combineAgentProbeCounts,
  isAgentForwardGroupLatencyResult,
  isAgentHostTrafficStat,
  isAgentTcpingResult,
  isAgentTrafficStat,
  isAgentTunnelTcpingResult,
  normalizeAgentProbeCounts,
  optionalAgentProbeCounts,
  hasAgentProbeCounter,
  type AgentForwardGroupLatencyResult,
  type AgentHostTrafficStat,
  type AgentTcpingResult,
  type AgentTrafficStat,
  type AgentTunnelTcpingResult,
} from "../shared/agentDtos";
import { cleanTunnelSeriesKey, cleanTunnelSeriesLabel } from "./linkTestMessages";
import { recordForwardGroupAutoHopLatency } from "./forwardGroupAutoLatencyState";
import { getTunnelAutoHopAggregate, recordTunnelAutoHopLatency } from "./tunnelAutoLatencyState";
import { getTunnelMultiEntryLatency, recordTunnelMultiEntryLatency } from "./tunnelMultiEntryLatencyState";
import { tunnelMultiEntryProbeMessage } from "./tunnelMultiEntryProbeMessage";
import { completeLookingGlassAgentTask, updateLookingGlassAgentTaskProgress, type LookingGlassMethod } from "./lookingGlassAgentTasks";
import { completeIperf3AgentTask } from "./iperf3AgentTasks";
import { claimLinkSpeedTask, reportLinkSpeedTask } from "./linkSpeedTasks";
import { getAgentHostIdentityFromRequest } from "./agentAuth";
import { mapWithConcurrency } from "./asyncPool";
import { forwardGroupProbeTopologyKey, tunnelProbeTopologyKey } from "./probeTopology";
import { isReverseTunnel } from "../shared/tunnelDirection";
import { observeReverseTunnelConnection, reverseTunnelProbeKey } from "./reverseTunnelStatus";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { isTunnelRelayFailover, tunnelRelayCandidates } from "../shared/tunnelRelay";
import { exitGroupUsesMultipleExits } from "../shared/exitStrategy";
import { isRuleLatencyReportMethodCompatible } from "../shared/latencyProbe";
import { combineTunnelRuleLatencySample, validateTunnelRuleLatencyReport } from "./ruleLatency";
import { resolveChainedPeriodicDownstreamLatency } from "./ruleChainedTopology";
import { clearRuleLatencyQueryCaches } from "./ruleLatencyQueryCache";
import { agentTcpingReportGate } from "./agentTcpingReportGate";
import { selectAgentTrafficReportInterval } from "./agentHeartbeatGate";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";
import { probeCounterSnapshot, type ProbeCounterSnapshot } from "./repositories/probeCounterRepository";
import { agentProbeCounterReportGate } from "./agentProbeCounterReportGate";

const VERBOSE_AGENT_REPORTS = /^(1|true|yes|on)$/i.test(String(process.env.JUSTFORWARD_VERBOSE_AGENT_REPORTS || ""));
const trafficReportLogIntervalMs = 10_000;
const tcpingReportLogIntervalMs = 30_000;
const trafficReportSummaryLogIntervalMs = 5 * 60_000;
const REPORT_LOG_CACHE_MAX = 20_000;
const REPORT_LOG_CACHE_RETENTION_MS = 60 * 60 * 1000;

type TrafficReportLogBucket = { lastLoggedAt: number; updatedAt: number; samples: number; bytesIn: number; bytesOut: number; connectionsMax: number };
const trafficReportLogBuckets = new Map<string, TrafficReportLogBucket>();
const reportLogTimes = new Map<string, number>();

const reportLogCacheCleanupTimer = setInterval(() => {
  const now = Date.now();
  const expired = (ts: number) => !Number.isFinite(ts) || now - ts >= REPORT_LOG_CACHE_RETENTION_MS;
  pruneMapEntries(trafficReportLogBuckets, (b) => expired(b.updatedAt));
  pruneMapEntries(reportLogTimes, expired);
}, 10 * 60 * 1000);
reportLogCacheCleanupTimer.unref?.();

function logTrafficReportSample(key: string, label: string, bytesIn: number, bytesOut: number, connections: number) {
  if (!VERBOSE_AGENT_REPORTS) return;
  const now = Date.now();
  const b = trafficReportLogBuckets.get(key) || { lastLoggedAt: 0, updatedAt: now, samples: 0, bytesIn: 0, bytesOut: 0, connectionsMax: 0 };
  b.samples += 1;
  b.bytesIn += Math.max(0, Number(bytesIn) || 0);
  b.bytesOut += Math.max(0, Number(bytesOut) || 0);
  b.connectionsMax = Math.max(b.connectionsMax, Number(connections) || 0);
  b.updatedAt = now;
  if (b.lastLoggedAt === 0 || now - b.lastLoggedAt >= trafficReportLogIntervalMs) {
    console.log(`${label} samples=${b.samples} in=${b.bytesIn} out=${b.bytesOut} connectionsMax=${b.connectionsMax}`);
    setBoundedMapValue(trafficReportLogBuckets, key, { lastLoggedAt: now, updatedAt: now, samples: 0, bytesIn: 0, bytesOut: 0, connectionsMax: 0 }, REPORT_LOG_CACHE_MAX);
    return;
  }
  setBoundedMapValue(trafficReportLogBuckets, key, b, REPORT_LOG_CACHE_MAX);
}

function shouldLogReport(key: string, intervalMs: number) {
  const now = Date.now();
  if (now - (reportLogTimes.get(key) || 0) < intervalMs) return false;
  setBoundedMapValue(reportLogTimes, key, now, REPORT_LOG_CACHE_MAX);
  return true;
}

function logTrafficReportSummary(input: {
  hostId: number; hostName?: string; reported: number; accepted: number; routedAway: number; ignored: number;
  bytesIn: number; bytesOut: number; hostBytesIn?: number; hostBytesOut?: number; duplicate?: boolean; durationMs: number;
}) {
  if (input.hostId <= 0 || !shouldLogReport(`traffic-summary:${input.hostId}`, trafficReportSummaryLogIntervalMs)) return;
  const name = String(input.hostName || "-").replace(/[\r\n\t]+/g, " ").slice(0, 96);
  const hostBytes = input.hostBytesIn !== undefined || input.hostBytesOut !== undefined
    ? ` hostBytes=${Math.max(0, Number(input.hostBytesIn) || 0)}/${Math.max(0, Number(input.hostBytesOut) || 0)}`
    : "";
  console.info(
    `[Agent Traffic] summary host=${input.hostId} name=${name} reported=${input.reported} accepted=${input.accepted}`
      + ` routedAway=${input.routedAway} ignored=${input.ignored}`
      + ` bytes=${Math.max(0, Number(input.bytesIn) || 0)}/${Math.max(0, Number(input.bytesOut) || 0)}`
      + `${hostBytes} duplicate=${input.duplicate === true} duration=${Math.max(0, Number(input.durationMs) || 0)}ms`,
  );
}

function logTcpingReportSummary(hostId: number, results: AgentTcpingResult[], tunnelResults: AgentTunnelTcpingResult[], forwardGroupResults: AgentForwardGroupLatencyResult[]) {
  if (!VERBOSE_AGENT_REPORTS || !shouldLogReport(`tcping:${hostId}`, tcpingReportLogIntervalMs)) return;
  const all = [...results, ...tunnelResults, ...forwardGroupResults] as Array<{ latencyMs?: unknown; isTimeout?: unknown }>;
  const timeouts = all.filter((item) => !!item.isTimeout).length;
  const latencies = all.map((item) => Number(item.latencyMs)).filter((v) => Number.isFinite(v) && v > 0);
  const avg = latencies.length ? `${Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length)}ms` : "-";
  console.info(`[Agent TCPing] host=${hostId} rules=${results.length} tunnels=${tunnelResults.length} groups=${forwardGroupResults.length} timeouts=${timeouts}/${all.length} avg=${avg}`);
}

function compactTrafficStats(value: unknown): AgentTrafficStat[] {
  if (!Array.isArray(value)) return [];
  const stats: AgentTrafficStat[] = [];
  for (const row of value) {
    if (!Array.isArray(row)) continue;
    const ruleId = Number(row[0]);
    if (Number.isFinite(ruleId)) stats.push({ ruleId, bytesIn: Number(row[1]) || 0, bytesOut: Number(row[2]) || 0, connections: Number(row[3]) || 0 });
  }
  return stats;
}

const tunnelEntryHostIds = resolveEnabledTunnelEntryHostIds;

function positiveLatency(v: unknown): number | null {
  return typeof v === "number" && v > 0 ? v : null;
}

function groupByPositiveId<T>(items: T[], getId: (item: T) => unknown) {
  const map = new Map<number, T[]>();
  for (const item of items) {
    const id = Number(getId(item) || 0);
    if (id <= 0) continue;
    const rows = map.get(id);
    if (rows) rows.push(item);
    else map.set(id, [item]);
  }
  return map;
}

export function tunnelProbeTargetHostId(
  tunnel: any,
  hops: any[],
  exitNodes: any[],
  report: AgentTunnelTcpingResult,
  seriesKey = "",
) {
  const hopIndex = Number(report.hopIndex);
  const hopCount = Number(report.hopCount);
  if (Number.isInteger(hopIndex) && Number.isInteger(hopCount) && hopCount > 0) {
    if (isTunnelRelayFailover(tunnel, hops) && /^relay-\d+$/.test(seriesKey)) {
      const relayIndex = Number(seriesKey.slice("relay-".length)) - 1;
      const relay = tunnelRelayCandidates(hops)[relayIndex] as any;
      if (relay && hopIndex === 0) return Number(relay.hostId || 0) || null;
      if (relay && hopIndex === 1) return Number(hops[hops.length - 1]?.hostId || 0) || null;
    }
    return Number(hops[hopIndex + 1]?.hostId || 0) || null;
  }
  if (seriesKey === "primary") return Number(tunnel?.exitHostId || 0) || null;
  const exitMatch = seriesKey.match(/^exit-(\d+)$/);
  if (exitMatch && tunnel?.loadBalanceEnabled && exitGroupUsesMultipleExits(tunnel?.loadBalanceStrategy)) {
    const exitIndex = Number(exitMatch[1]) - 2;
    const activeExits = [...(exitNodes || [])]
      .filter((node) => node?.isEnabled !== false && Number(node?.hostId || 0) > 0 && Number(node?.listenPort || 0) > 0)
      .sort((left, right) => Number(left?.seq || 0) - Number(right?.seq || 0));
    if (exitIndex >= 0) return Number(activeExits[exitIndex]?.hostId || 0) || null;
  }
  return Number(tunnel?.exitHostId || 0) || null;
}

type TunnelRelayAggregate = {
  key: string;
  label: string;
  aggregate: { success: boolean; latencyMs: number | null; probeCount?: number; probeSuccesses?: number } | null;
};

export function readyTunnelRelayAggregates(aggregates: TunnelRelayAggregate[]) {
  const completed = aggregates.filter((item): item is TunnelRelayAggregate & {
    aggregate: { success: boolean; latencyMs: number | null; probeCount?: number; probeSuccesses?: number };
  } => item.aggregate !== null);
  return completed.some((item) => item.aggregate.success) || completed.length === aggregates.length
    ? completed
    : [];
}

export async function validateTunnelProbeSource(
  hostId: number,
  tunnel: any,
  report: AgentTunnelTcpingResult,
  context?: { hops: any[]; exitNodes: any[]; entryHostIds?: Set<number>; topologyKey?: string },
) {
  if (!tunnel?.isEnabled) return false;
  const hops = context?.hops || await db.getTunnelHops(Number(tunnel.id)) as any[];
  const exitNodes = context?.exitNodes || await db.getTunnelExitNodes(Number(tunnel.id)) as any[];
  const topologyKey = String((report as any).topologyKey || "");
  const expectedTopologyKey = context?.topologyKey || tunnelProbeTopologyKey(tunnel, hops, exitNodes);
  if (topologyKey && topologyKey !== expectedTopologyKey) return false;
  if (isReverseTunnel(tunnel)) {
    const gost = tunnel.mode === "tls";
    return Number(hostId) === Number(tunnel.entryHostId)
      && topologyKey === expectedTopologyKey
      && report.probeKey === reverseTunnelProbeKey(tunnel)
      && Number(report.targetPort) === Number(gost ? tunnel.reverseListenPort : tunnel.listenPort)
      && (!gost || report.method === "gost-reverse");
  }
  const hopIndex = Number(report.hopIndex);
  const hopCount = Number(report.hopCount);
  if (Number.isInteger(hopIndex) && Number.isInteger(hopCount) && hopCount > 0) {
    if (isTunnelRelayFailover(tunnel, hops)) {
      const relayMatch = String(report.seriesKey || "").match(/^relay-(\d+)$/);
      const relayIndex = Number(relayMatch?.[1] || 0);
      const relays = tunnelRelayCandidates(hops) as any[];
      if (!relayMatch || relayIndex <= 0 || relayIndex > relays.length || hopCount !== 2 || hopIndex < 0 || hopIndex > 1) return false;
      const relay = relays[relayIndex - 1] as any;
      if (hopIndex === 0) {
        const entryHostIds = context?.entryHostIds || await tunnelEntryHostIds(tunnel);
        return entryHostIds.has(Number(hostId))
          && (!report.targetPort || Number(relay?.listenPort || 0) === Number(report.targetPort));
      }
      const finalExit = hops[hops.length - 1] as any;
      return Number(relay?.hostId || 0) === Number(hostId)
        && (!report.targetPort || Number(finalExit?.listenPort || 0) === Number(report.targetPort));
    }
    if (!Array.isArray(hops) || hops.length - 1 !== hopCount || hopIndex < 0 || hopIndex >= hopCount) return false;
    if (hopIndex === 0) {
      const entryHostIds = context?.entryHostIds || await tunnelEntryHostIds(tunnel);
      if (!entryHostIds.has(Number(hostId))) return false;
    } else if (Number(hops[hopIndex]?.hostId || 0) !== Number(hostId)) {
      return false;
    }
    const expectedPort = Number(hops[hopIndex + 1]?.listenPort || 0);
    return !report.targetPort || expectedPort === Number(report.targetPort);
  }
  const entryHostIds = context?.entryHostIds || await tunnelEntryHostIds(tunnel);
  if (!entryHostIds.has(Number(hostId))) return false;
  const expectedPorts = new Set<number>([Number(tunnel.listenPort || 0)]);
  for (const node of exitNodes) {
    if (node?.isEnabled !== false && Number(node?.listenPort || 0) > 0) expectedPorts.add(Number(node.listenPort));
  }
  return !report.targetPort || expectedPorts.has(Number(report.targetPort));
}

function sameProbeTarget(left: unknown, right: unknown) {
  return String(left || "").trim().replace(/^\[|\]$/g, "").toLowerCase()
    === String(right || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
}

function tunnelBranchPriorityRank(key: unknown, index: number): [number, number] {
  const normalized = String(key || "").trim().toLowerCase();
  if (normalized === "primary") return [0, 0];
  const exitMatch = normalized.match(/^exit-(\d+)$/);
  if (exitMatch) return [1, Number(exitMatch[1])];
  const relayMatch = normalized.match(/^relay-(\d+)$/);
  if (relayMatch) return [2, Number(relayMatch[1])];
  return [3, index];
}

function pickFallbackTunnelBranch<T extends { key?: string; latencyMs: number | null; isTimeout: boolean }>(
  branches: T[],
  strategy: unknown,
): T | undefined {
  if (String(strategy || "").trim().toLowerCase() !== "fallback") return undefined;
  return branches
    .map((branch, index) => ({ branch, index }))
    .filter(({ branch }) => !branch.isTimeout && Number(branch.latencyMs || 0) > 0)
    .sort((left, right) => {
      const [leftGroup, leftOrder] = tunnelBranchPriorityRank(left.branch.key, left.index);
      const [rightGroup, rightOrder] = tunnelBranchPriorityRank(right.branch.key, right.index);
      return leftGroup - rightGroup || leftOrder - rightOrder || left.index - right.index;
    })[0]?.branch;
}

export function summarizeTunnelBranches(
  branches: Array<{
    key?: string;
    latencyMs: number | null;
    isTimeout: boolean;
    probeCount?: number;
    probeSuccesses?: number;
  }>,
  options?: { strategy?: string },
) {
  const successful = branches.filter((branch) => !branch.isTimeout && Number(branch.latencyMs || 0) > 0);
  const normalizeBranchCounts = (branch: typeof branches[number]) =>
    normalizeAgentProbeCounts(branch, { legacyZeroAsSuccess: false });
  const successfulCounts = successful
    .map(normalizeBranchCounts)
    .sort((left, right) => right.probeSuccesses / right.probeCount - left.probeSuccesses / left.probeCount);
  const activeFallbackBranch = pickFallbackTunnelBranch(branches, options?.strategy);
  const unavailable = successful.length === 0;
  const counts = activeFallbackBranch
    ? normalizeBranchCounts(activeFallbackBranch)
    : successfulCounts.length > 0
      ? successfulCounts[0]
      : branches.length > 0
        ? combineAgentProbeCounts(branches)
        : { probeCount: 1, probeSuccesses: 0 };
  return {
    unavailable,
    partial: successful.length > 0 && successful.length < branches.length,
    latencyMs: activeFallbackBranch
      ? Number(activeFallbackBranch.latencyMs)
      : successful.length > 0
        ? Math.max(...successful.map((branch) => Number(branch.latencyMs)))
        : null,
    ...optionalAgentProbeCounts(counts, !unavailable),
  };
}

/**
 * Compose the exit-to-target probe with the current tunnel sample. Both
 * probes describe the same end-to-end request from different hops, so retain
 * the lowest success ratio instead of silently reporting a clean target
 * probe when the tunnel itself had partial loss.
 */
export function combineTunnelRuleProbeCounts(input: {
  target: { isTimeout?: unknown; probeCount?: unknown; probeSuccesses?: unknown };
  tunnel?: { isTimeout?: unknown; probeCount?: unknown; probeSuccesses?: unknown } | null;
  combinedIsTimeout: boolean;
}) {
  const target = normalizeAgentProbeCounts(input.target, { legacyZeroAsSuccess: false });
  if (!input.tunnel) {
    return {
      probeCount: target.probeCount,
      probeSuccesses: input.combinedIsTimeout ? 0 : target.probeSuccesses,
    };
  }
  // Tunnel rows can predate counter telemetry. Successful legacy rows have
  // the new column's zero default, which normalizeAgentProbeCounts recognizes
  // as one successful probe at this database-read boundary.
  const tunnel = normalizeAgentProbeCounts(input.tunnel);
  const combined = combineAgentProbeCounts([target, tunnel]);
  return input.combinedIsTimeout ? { probeCount: combined.probeCount, probeSuccesses: 0 } : combined;
}

function compactHostTraffic(value: unknown): AgentHostTrafficStat | null {
  if (!Array.isArray(value)) return null;
  const bytesIn = Number(value[0]) || 0;
  const bytesOut = Number(value[1]) || 0;
  if (!Number.isFinite(bytesIn) && !Number.isFinite(bytesOut)) return null;
  return { bytesIn, bytesOut };
}

function postAgentReport(
  agentRouter: Router,
  path: string,
  handler: (host: any, req: Request, res: Response) => Promise<void> | void,
  options: { logLabel?: string; errorMessage?: string } = {},
) {
  agentRouter.post(path, async (req: Request, res: Response) => {
    try {
      const host = await getAgentHostIdentityFromRequest(req);
      if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
      await handler(host, req, res);
    } catch (error) {
      if (options.logLabel) console.error(`${options.logLabel} Error:`, error);
      res.status(500).json({ error: options.errorMessage || "Internal server error" });
    }
  });
}

function requireTaskResult(req: Request, res: Response) {
  const result = req.body?.result;
  if (!result?.taskId) { res.status(400).json({ error: "result.taskId is required" }); return null; }
  return result;
}

export function registerAgentReportRoutes(agentRouter: Router) {
  postAgentReport(agentRouter, "/api/agent/looking-glass-result", (host, req, res) => {
    const result = requireTaskResult(req, res);
    if (!result) return;
    res.json({
      success: completeLookingGlassAgentTask(host.id, {
        taskId: String(result.taskId),
        method: result.method as LookingGlassMethod,
        target: String(result.target || ""),
        port: result.port == null ? undefined : Number(result.port),
        resolvedAddress: String(result.resolvedAddress || ""),
        resolvedAddresses: Array.isArray(result.resolvedAddresses) ? result.resolvedAddresses.map(String) : [],
        output: String(result.output || ""),
        exitCode: result.exitCode == null ? null : Number(result.exitCode),
        timedOut: !!result.timedOut,
        durationMs: Number(result.durationMs || 0),
        startedAt: String(result.startedAt || new Date().toISOString()),
        finishedAt: String(result.finishedAt || new Date().toISOString()),
        error: result.error ? String(result.error) : undefined,
      }),
    });
  }, { logLabel: "[Agent LookingGlass]" });

  postAgentReport(agentRouter, "/api/agent/looking-glass-progress", (host, req, res) => {
    const result = requireTaskResult(req, res);
    if (!result) return;
    res.json({
      success: updateLookingGlassAgentTaskProgress(host.id, {
        taskId: String(result.taskId),
        output: String(result.output || ""),
        durationMs: Number(result.durationMs || 0),
        startedAt: String(result.startedAt || new Date().toISOString()),
        error: result.error ? String(result.error) : undefined,
      }),
    });
  }, { logLabel: "[Agent LookingGlassProgress]" });

  postAgentReport(agentRouter, "/api/agent/link-speed-claim", (host, req, res) => {
    res.json({ allowed: claimLinkSpeedTask(host.id, String(req.body?.taskId || ""), String(req.body?.jobId || "")) });
  }, { errorMessage: "Speed test claim failed" });

  postAgentReport(agentRouter, "/api/agent/link-speed-result", (host, req, res) => {
    res.json({ success: reportLinkSpeedTask(host.id, req.body?.result) });
  }, { errorMessage: "Speed test report failed" });

  postAgentReport(agentRouter, "/api/agent/iperf3-result", (host, req, res) => {
    const result = requireTaskResult(req, res);
    if (!result) return;
    res.json({
      success: completeIperf3AgentTask(host.id, {
        taskId: String(result.taskId),
        op: result.op === "stop" ? "stop" : "start",
        port: Number(result.port || 5201),
        status: result.status === "stopped" ? "stopped" : result.status === "error" ? "error" : "running",
        output: String(result.output || ""),
        pid: result.pid == null ? null : Number(result.pid),
        startedAt: result.startedAt ? String(result.startedAt) : undefined,
        updatedAt: result.updatedAt ? String(result.updatedAt) : undefined,
        error: result.error ? String(result.error) : undefined,
      }),
    });
  }, { logLabel: "[Agent Iperf3]" });

  agentRouter.post("/api/agent/traffic", async (req: Request, res: Response) => {
    const requestStartedAt = Date.now();
    let logHostId = 0;
    let logHostName = "";
    try {
      const host = await getAgentHostIdentityFromRequest(req);
      if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
      logHostId = Number((host as any).id || 0);
      logHostName = cleanTunnelSeriesLabel((host as any).name, "-");
      const analyticsEnabled = await sourceAnalyticsEnabled();
      const sourceSamples = analyticsEnabled && typeof req.body?.reportId === "string" ? parseSourceObservations(req.body?.sourceSamples) : [];
      const trafficReportId = typeof req.body?.reportId === "string" ? req.body.reportId.trim().slice(0, 128) : "";
      const trafficReportProducerId = typeof req.body?.reportProducerId === "string" ? req.body.reportProducerId.trim().slice(0, 128) : "";

      const objectStats = Array.isArray(req.body?.stats) ? req.body.stats.filter(isAgentTrafficStat) : [];
      const stats: AgentTrafficStat[] = objectStats.length > 0 ? objectStats : compactTrafficStats(req.body?.s);
      const hostTraffic: AgentHostTrafficStat | null = isAgentHostTrafficStat(req.body?.hostTraffic)
        ? req.body.hostTraffic
        : compactHostTraffic(req.body?.h);
      if (!Array.isArray(req.body?.stats) && !Array.isArray(req.body?.s) && !hostTraffic) {
        res.status(400).json({ error: "stats array or hostTraffic is required" });
        return;
      }

      const outcome = await enqueueTrafficIngest({
        host,
        analyticsEnabled,
        sourceSamples,
        reportedRuleIds: sourceSamples.map((row) => row.ruleId),
        sourceStatus: req.body?.sourceStatus,
        sourceSampledAt: req.body?.sourceSampledAt,
        trafficReportId,
        trafficReportProducerId,
        stats,
        hostTraffic,
        logSample: logTrafficReportSample,
      });

      const durationMs = Date.now() - requestStartedAt;
      if (outcome.duplicate) {
        logTrafficReportSummary({
          hostId: logHostId, hostName: logHostName, reported: stats.length,
          accepted: 0, routedAway: 0, ignored: 0, bytesIn: 0, bytesOut: 0,
          hostBytesIn: !outcome.hasRuleOrSourceWork && hostTraffic ? Number(hostTraffic.bytesIn) || 0 : undefined,
          hostBytesOut: !outcome.hasRuleOrSourceWork && hostTraffic ? Number(hostTraffic.bytesOut) || 0 : undefined,
          duplicate: true, durationMs,
        });
        res.json({ success: true, duplicate: true, sourceAnalyticsEnabled: analyticsEnabled });
        return;
      }

      logTrafficReportSummary({
        hostId: logHostId, hostName: logHostName, reported: stats.length,
        accepted: outcome.acceptedStatCount, routedAway: outcome.routedAwayStatCount, ignored: outcome.ignoredStatCount,
        bytesIn: outcome.acceptedBytesIn, bytesOut: outcome.acceptedBytesOut,
        hostBytesIn: hostTraffic ? Number(hostTraffic.bytesIn) || 0 : undefined,
        hostBytesOut: hostTraffic ? Number(hostTraffic.bytesOut) || 0 : undefined,
        durationMs,
      });
      if (durationMs >= 2_000 && shouldLogReport(`traffic-slow:${logHostId}`, 60_000)) {
        console.warn(`[Agent Traffic] slow host=${logHostId} name=${logHostName || "-"} stats=${stats.length} duration=${durationMs}ms`);
      }

      if (!outcome.hasRuleOrSourceWork) {
        res.json({ success: true, sourceAnalyticsEnabled: analyticsEnabled });
        return;
      }
      res.json({
        success: true,
        sourceAnalyticsEnabled: analyticsEnabled,
        trafficReportInterval: selectAgentTrafficReportInterval({
          metricsWatching: isHostMetricsWatching(Number(host.id)),
          strictAccounting: outcome.strictTrafficAccounting,
        }),
      });
    } catch (error) {
      console.error(`[Agent Traffic] Error host=${logHostId || "-"} name=${logHostName || "-"}:`, error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  postAgentReport(agentRouter, "/api/agent/tcping", async (host, req, res) => {
    const parsedResults: AgentTcpingResult[] = Array.isArray(req.body?.results) ? req.body.results.filter(isAgentTcpingResult) : [];
    const rawTunnelResults = Array.isArray(req.body?.tunnels) ? req.body.tunnels : (Array.isArray(req.body?.tunnelResults) ? req.body.tunnelResults : []);
    const parsedTunnelResults: AgentTunnelTcpingResult[] = rawTunnelResults.filter(isAgentTunnelTcpingResult);
    const rawForwardGroupResults = Array.isArray(req.body?.forwardGroups) ? req.body.forwardGroups : (Array.isArray(req.body?.forwardGroupResults) ? req.body.forwardGroupResults : []);
    const parsedForwardGroupResults: AgentForwardGroupLatencyResult[] = rawForwardGroupResults.filter(isAgentForwardGroupLatencyResult);
    for (const report of [...parsedResults, ...parsedTunnelResults, ...parsedForwardGroupResults]) {
      const probeCounts = normalizeAgentProbeCounts(report, { legacyZeroAsSuccess: false });
      Object.assign(report, probeCounts);
      report.isTimeout = probeCounts.probeSuccesses <= 0;
    }
    if (!parsedResults.length && !parsedTunnelResults.length && !parsedForwardGroupResults.length) {
      res.status(400).json({ error: "results, tunnels or forwardGroups array is required" });
      return;
    }
    const force = req.body?.force === true;
    const topologyGatePlan = agentTcpingReportGate.plan({
      hostId: Number(host.id), force, gateRules: false,
      results: parsedResults, tunnels: parsedTunnelResults, forwardGroups: parsedForwardGroupResults, services: [],
    });
    const { results, tunnels: tunnelResults, forwardGroups: forwardGroupResults } = topologyGatePlan;
    logTcpingReportSummary(host.id, results, tunnelResults, forwardGroupResults);

    const counterSnapshots: ProbeCounterSnapshot[] = [];
    const validatedTopologyReports = new Set<unknown>();
    const collectCounter = (kind: "rule" | "tunnel" | "forwardGroup", refId: number, report: any) => {
      validatedTopologyReports.add(report);
      const snapshot = probeCounterSnapshot(kind, refId, Number(host.id), report);
      if (snapshot) counterSnapshots.push(snapshot);
    };
    const acceptedTunnelReports = new Set(tunnelResults);
    const acceptedGroupReports = new Set(forwardGroupResults);
    const counterTunnelReports = parsedTunnelResults;
    const counterGroupReports = parsedForwardGroupResults.filter((report) => acceptedGroupReports.has(report)
      || (hasAgentProbeCounter(report) && !["china", "entry"].includes(String(report.probeType || ""))));
    if (!results.length && !counterTunnelReports.length && !counterGroupReports.length) {
      res.json({ success: true });
      return;
    }

    const tunnelResultsById = groupByPositiveId(counterTunnelReports, (r) => r.tunnelId);
    await mapWithConcurrency(Array.from(tunnelResultsById.entries()), 12, async ([tunnelId, reports]) => withKeyedTaskLock(`tunnel-latency:${tunnelId}`, async () => {
      const [tunnel, hops, exitNodes] = await Promise.all([
        db.getTunnelById(tunnelId), db.getTunnelHops(tunnelId), db.getTunnelExitNodes(tunnelId),
      ]) as [any, any[], any[]];
      if (!tunnel) return;
      const entryHostIds = await tunnelEntryHostIds(tunnel);
      const topologyKey = tunnelProbeTopologyKey(tunnel, hops, exitNodes);
      const orderedEntryHostIds = Array.from(entryHostIds).sort((a, b) => a - b);
      const multiEntry = orderedEntryHostIds.length > 1;
      const multiEntryGeneration = `${topologyKey}:entries:${orderedEntryHostIds.join(",")}`;
      const relayFailover = isTunnelRelayFailover(tunnel, hops);
      const relayCandidateCount = relayFailover ? tunnelRelayCandidates(hops).length : 0;
      const ensureTunnelRunning = async (ok: boolean) => {
        if (ok && !tunnel.isRunning) {
          await db.updateTunnelRunningStatus(tunnelId, true);
          tunnel.isRunning = true;
        }
      };
      const liveProbeMessage = (pathKey: string, hopCount: number, totalLatencyMs: number | null) => {
        const snapshot = tunnelMultiEntryProbeMessage({
          tunnelId, expectedEntryHostIds: orderedEntryHostIds, hopCount,
          generation: multiEntryGeneration, pathKey, totalLatencyMs,
        });
        if (snapshot?.missingEntryHostIds.length && !snapshot.warmingUp && snapshot.sampleAgeMs >= 30_000
          && shouldLogReport(`tunnel-probe-missing:${tunnelId}`, 5 * 60_000)) {
          console.warn(`[TunnelProbe] incomplete tunnel=${tunnelId} path=${pathKey} missingEntryHosts=${snapshot.missingEntryHostIds.join(",")} expectedEntries=${orderedEntryHostIds.length}; no fresh Agent samples, not a confirmed network timeout`);
        }
        return snapshot?.message;
      };
      const branchByKey = new Map<string, { key: string; label: string; latencyMs: number | null; isTimeout: boolean; probeCount?: number; probeSuccesses?: number }>();
      const incompletePaths = new Map<string, number>();

      for (const report of reports) {
        if (!await validateTunnelProbeSource(Number(host.id), tunnel, report, { hops, exitNodes, entryHostIds, topologyKey })) continue;
        collectCounter("tunnel", tunnelId, report);
        const accepted = acceptedTunnelReports.has(report);
        const latencyValue = positiveLatency(report.latencyMs);
        const isTimeout = !!report.isTimeout || latencyValue === null;
        if (isReverseTunnel(tunnel)) observeReverseTunnelConnection(tunnel, !isTimeout);
        const seriesKey = cleanTunnelSeriesKey(report.seriesKey);
        const hopIndex = Number(report.hopIndex);
        const hopCount = Number(report.hopCount);
        const hasHop = Number.isInteger(hopIndex) && Number.isInteger(hopCount) && hopCount > 0;
        const toHostId = tunnelProbeTargetHostId(tunnel, hops, exitNodes, report, seriesKey);
        const probeSuccesses = isTimeout ? 0 : report.probeSuccesses;

        if (multiEntry) {
          const aggregate = recordTunnelMultiEntryLatency({
            tunnelId, sourceHostId: Number(host.id), sourceLabel: String((host as any).name || `入口 ${host.id}`),
            expectedEntryHostIds: orderedEntryHostIds, hopIndex: hasHop ? hopIndex : 0, hopCount: hasHop ? hopCount : 1,
            latencyMs: latencyValue, isTimeout, probeCount: report.probeCount, probeSuccesses,
            generation: multiEntryGeneration, pathKey: seriesKey || "default", toHostId,
          });
          if (!accepted) continue;
          if (!aggregate) { incompletePaths.set(seriesKey || "default", hasHop ? hopCount : 1); continue; }
          incompletePaths.delete(seriesKey || "default");
          const recordedAt = new Date();
          await mapWithConcurrency(aggregate.details, 4, async (detail) => {
            const branchLabel = seriesKey ? cleanTunnelSeriesLabel(report.seriesLabel, seriesKey) : "";
            await db.insertTunnelLatencyStat({
              tunnelId, latencyMs: detail.isTimeout ? null : detail.latencyMs, isTimeout: detail.isTimeout,
              probeCount: detail.probeCount ?? 1, probeSuccesses: detail.probeSuccesses ?? (detail.isTimeout ? 0 : 1),
              seriesKey: cleanTunnelSeriesKey(`entry-${detail.hostId}${seriesKey ? `-${seriesKey}` : ""}`),
              seriesLabel: cleanTunnelSeriesLabel(branchLabel ? `${detail.label} / ${branchLabel}` : detail.label, `入口 ${detail.hostId}`),
              recordedAt,
            }, { preserveMessage: true, updateTunnel: false });
          });
          if (seriesKey) {
            branchByKey.set(seriesKey, {
              key: seriesKey, label: cleanTunnelSeriesLabel(report.seriesLabel, seriesKey === "primary" ? "主出口" : seriesKey),
              latencyMs: aggregate.success ? aggregate.latencyMs : null, isTimeout: !aggregate.success,
              probeCount: aggregate.probeCount ?? 1, probeSuccesses: aggregate.probeSuccesses ?? (aggregate.success ? 1 : 0),
            });
            continue;
          }
          await db.insertTunnelLatencyStat({
            tunnelId, latencyMs: aggregate.success ? aggregate.latencyMs : null, isTimeout: !aggregate.success,
            probeCount: aggregate.probeCount ?? 1, probeSuccesses: aggregate.probeSuccesses ?? (aggregate.success ? 1 : 0),
            seriesKey: "total", seriesLabel: aggregate.partial ? "可用入口最大延迟" : "多入口最大延迟", recordedAt,
          }, { preserveMessage: true, message: liveProbeMessage("default", hasHop ? hopCount : 1, aggregate.latencyMs) });
          await ensureTunnelRunning(aggregate.success);
          continue;
        }
        if (!accepted) continue;
        const autoHopBase = {
          tunnelId, latencyMs: latencyValue, isTimeout, probeCount: report.probeCount, probeSuccesses,
          generation: topologyKey, fromHostId: Number(host.id), toHostId,
        };
        if (relayFailover && seriesKey && /^relay-\d+$/.test(seriesKey)) {
          recordTunnelAutoHopLatency({ ...autoHopBase, hopIndex: Number(report.hopIndex), hopCount: 2, pathKey: seriesKey, allowEarlyFailure: true });
          continue;
        }
        if (seriesKey) {
          recordTunnelAutoHopLatency({ ...autoHopBase, hopIndex: hasHop ? hopIndex : 0, hopCount: hasHop ? hopCount : 1, pathKey: seriesKey });
          branchByKey.set(seriesKey, {
            key: seriesKey, label: cleanTunnelSeriesLabel(report.seriesLabel, seriesKey === "primary" ? "主出口" : seriesKey),
            latencyMs: latencyValue, isTimeout, probeCount: Number(report.probeCount) || 1, probeSuccesses: isTimeout ? 0 : (Number(report.probeSuccesses) || 0),
          });
          continue;
        }
        if (hasHop) {
          const aggregate = recordTunnelAutoHopLatency({ ...autoHopBase, hopIndex, hopCount });
          if (!aggregate) continue;
          await db.insertTunnelLatencyStat({
            tunnelId, latencyMs: aggregate.success ? aggregate.latencyMs : null, isTimeout: !aggregate.success,
            probeCount: aggregate.probeCount ?? 1, probeSuccesses: aggregate.probeSuccesses ?? (aggregate.success ? 1 : 0),
            seriesKey: "total", seriesLabel: "总延迟",
          }, { preserveMessage: true });
          await ensureTunnelRunning(aggregate.success);
          continue;
        }
        await db.insertTunnelLatencyStat({
          tunnelId, latencyMs: latencyValue, isTimeout,
          probeCount: Number(report.probeCount) || 1, probeSuccesses: isTimeout ? 0 : (Number(report.probeSuccesses) || 0),
          seriesKey: "total", seriesLabel: "总延迟",
        }, { preserveMessage: true });
        await ensureTunnelRunning(!isTimeout);
      }

      if (!reports.some((report) => acceptedTunnelReports.has(report))) return;
      if (relayFailover) {
        const aggregates = Array.from({ length: relayCandidateCount }, (_, index) => {
          const key = `relay-${index + 1}`;
          return {
            key, label: `中转 ${index + 1}`,
            aggregate: multiEntry
              ? getTunnelMultiEntryLatency({ tunnelId, expectedEntryHostIds: orderedEntryHostIds, hopCount: 2, generation: multiEntryGeneration, pathKey: key })
              : getTunnelAutoHopAggregate(tunnelId, 2, topologyKey, key, true),
          };
        });
        for (const item of readyTunnelRelayAggregates(aggregates)) {
          branchByKey.set(item.key, {
            key: item.key, label: item.label,
            latencyMs: item.aggregate.success ? item.aggregate.latencyMs : null, isTimeout: !item.aggregate.success,
            probeCount: item.aggregate.probeCount ?? 1, probeSuccesses: item.aggregate.probeSuccesses ?? (item.aggregate.success ? 1 : 0),
          });
        }
      }

      const branches = Array.from(branchByKey.values());
      if (branches.length === 0) {
        const path = [...incompletePaths.keys()].sort((a, b) =>
          Number(b === "default" || b === "primary") - Number(a === "default" || a === "primary") || a.localeCompare(b))[0];
        if (path) {
          const message = liveProbeMessage(path, incompletePaths.get(path)!, null);
          if (message) await db.updateTunnelAutoProbeMessage(tunnelId, message);
        }
        return;
      }
      const recordedAt = new Date();
      await mapWithConcurrency(branches, 4, async (branch) => {
        await db.insertTunnelLatencyStat({
          tunnelId, latencyMs: branch.isTimeout ? null : branch.latencyMs, isTimeout: branch.isTimeout,
          probeCount: branch.probeCount || 1, probeSuccesses: branch.probeSuccesses ?? (branch.isTimeout ? 0 : 1),
          seriesKey: branch.key, seriesLabel: branch.label, recordedAt,
        }, { preserveMessage: true, updateTunnel: false });
      });
      const branchStrategy = String(tunnel.loadBalanceStrategy || "");
      const summary = summarizeTunnelBranches(branches, { strategy: branchStrategy });
      const representative = pickFallbackTunnelBranch(branches, branchStrategy)
        ?? [...branches].sort((a, b) => Number(b.latencyMs || 0) - Number(a.latencyMs || 0))[0];
      const currentProbeMessage = multiEntry && representative
        ? liveProbeMessage(representative.key, relayFailover ? 2 : Math.max(1, hops.length - 1), summary.latencyMs)
        : undefined;
      await db.insertTunnelLatencyStat({
        tunnelId, latencyMs: summary.latencyMs, isTimeout: summary.unavailable,
        probeCount: summary.probeCount ?? 1, probeSuccesses: summary.probeSuccesses ?? (summary.unavailable ? 0 : 1),
        seriesKey: "total", seriesLabel: summary.partial ? "可用出口最大延迟" : "最大延迟", recordedAt,
      }, { preserveMessage: true, message: currentProbeMessage });
      await ensureTunnelRunning(!summary.unavailable);
    }));

    const needsForwardGroupHealthTopology = forwardGroupResults.some((r) => ["china", "entry"].includes(String(r.probeType || "")));
    const healthTopology = needsForwardGroupHealthTopology
      ? await db.getForwardGroupProbeTopologyForHost(Number(host.id)) as any
      : { chinaHealthProbes: [], entryHealthProbes: [] };
    const probeMap = (list: any[]) => new Map((list || []).map((p: any) => [`${Number(p.groupId)}:${Number(p.memberId)}`, p]));
    const chinaExpectedByKey = probeMap(healthTopology.chinaHealthProbes);
    const entryExpectedByKey = probeMap(healthTopology.entryHealthProbes);
    const forwardGroupResultsById = groupByPositiveId(counterGroupReports, (r) => r.groupId);

    await mapWithConcurrency(Array.from(forwardGroupResultsById.entries()), 12, async ([groupId, reports]) => {
      const group = await db.getForwardGroupById(groupId) as any;
      if (!group?.isEnabled) return;
      const isChain = String(group.groupMode || "failover") === "chain";
      const chainProbes = isChain ? await db.getForwardGroupChainProbes(groupId) : [];
      const topologyKey = forwardGroupProbeTopologyKey(groupId, chainProbes);
      for (const report of reports) {
        const probeType = String(report.probeType || "");
        if (probeType === "china" || probeType === "entry") {
          if (!acceptedGroupReports.has(report)) continue;
          const memberId = Number(report.memberId || 0);
          const expected = (probeType === "china" ? chinaExpectedByKey : entryExpectedByKey).get(`${groupId}:${memberId}`) as any;
          if (!expected) continue;
          if (probeType === "china") {
            if ((report.targetIp && !sameProbeTarget(report.targetIp, expected.targetIp)) || (report.targetPort && Number(report.targetPort) !== Number(expected.targetPort))) continue;
            validatedTopologyReports.add(report);
            await db.updateForwardGroupMemberChinaHealth({
              groupId, memberId, hostId: Number(host.id),
              latencyMs: positiveLatency(report.latencyMs), isTimeout: !!report.isTimeout, healthStatus: report.healthStatus,
            });
          } else {
            if (report.healthStatus === undefined) continue;
            validatedTopologyReports.add(report);
            await db.updateForwardGroupMemberAgentHealth({ groupId, memberId, hostId: Number(host.id), healthStatus: report.healthStatus });
          }
          continue;
        }
        if (!isChain || (report.topologyKey && report.topologyKey !== topologyKey)) continue;
        const hopIndex = Number(report.hopIndex);
        const hopCount = Number(report.hopCount);
        if (!Number.isInteger(hopIndex) || !Number.isInteger(hopCount) || hopCount <= 0) continue;
        const expected = (chainProbes as any[]).find((p: any) =>
          Number(p.fromHostId) === Number(host.id) && Number(p.hopIndex) === hopIndex && Number(p.hopCount) === hopCount
          && (!report.targetIp || sameProbeTarget(report.targetIp, p.targetIp))
          && (!report.targetPort || Number(report.targetPort) === Number(p.targetPort)));
        if (!expected) continue;
        collectCounter("forwardGroup", groupId, report);
        if (!acceptedGroupReports.has(report)) continue;
        const aggregate = recordForwardGroupAutoHopLatency({
          groupId, hopIndex, hopCount, latencyMs: positiveLatency(report.latencyMs),
          isTimeout: !!report.isTimeout, probeCount: report.probeCount, probeSuccesses: report.probeSuccesses, generation: topologyKey,
        });
        if (!aggregate) continue;
        await db.insertForwardGroupLatencyStat({
          groupId, latencyMs: aggregate.success ? aggregate.latencyMs : null, isTimeout: !aggregate.success,
          probeCount: aggregate.probeCount ?? 1, probeSuccesses: aggregate.probeSuccesses ?? (aggregate.success ? 1 : 0),
        });
      }
    });

    const reportedRuleRows = await db.getForwardRulesByIds(results.map((r) => Number(r.ruleId || 0))) as any[];
    const reportedRuleById = new Map(reportedRuleRows.map((rule: any) => [Number(rule.id), rule]));
    const memoize = <T>(fn: (id: number) => Promise<T>) => {
      const cache = new Map<number, Promise<T>>();
      return (id: number) => {
        let p = cache.get(id);
        if (!p) { p = fn(id); cache.set(id, p); }
        return p;
      };
    };
    const getTunnelContext = memoize(async (tunnelId: number) => {
      const tunnel = await db.getTunnelById(tunnelId) as any;
      if (!tunnel) return null;
      const allowedExitHostIds: number[] = [];
      if (Number(tunnel.exitHostId || 0) > 0) allowedExitHostIds.push(Number(tunnel.exitHostId));
      if ((tunnel.loadBalanceEnabled === true || Number(tunnel.loadBalanceEnabled) === 1) && exitGroupUsesMultipleExits(tunnel.loadBalanceStrategy)) {
        for (const node of (await db.getTunnelExitNodes(tunnelId).catch(() => []) as any[])) {
          if (node?.isEnabled === false || Number(node?.isEnabled) === 0) continue;
          const hid = Number(node?.hostId || 0);
          if (hid > 0 && !allowedExitHostIds.includes(hid)) allowedExitHostIds.push(hid);
        }
      }
      return { tunnel, allowedExitHostIds };
    });
    const getLatestTunnelLatency = memoize((tunnelId: number) => db.getLatestTunnelLatency(tunnelId));

    const ruleStats = await mapWithConcurrency(results, 16, async (report) => {
      const ruleId = Number(report.ruleId);
      if (ruleId <= 0) return null;
      const rule = reportedRuleById.get(ruleId) as any;
      if (!rule || rule.pendingDelete || !rule.isEnabled) return null;
      const tunnelId = Number(rule.tunnelId || 0);
      const baseLatency = typeof report.latencyMs === "number" && Number.isFinite(report.latencyMs) && report.latencyMs >= 0 ? Number(report.latencyMs) : null;
      if (tunnelId <= 0) {
        if (Number(rule.hostId || 0) !== Number(host.id)) return null;
        if (report.sourcePort && Number(report.sourcePort) !== Number(rule.sourcePort || 0)) return null;
        if (report.targetPort && Number(report.targetPort) !== Number(rule.targetPort || 0)) return null;
        if (!isRuleLatencyReportMethodCompatible(rule.protocol, report.method)) return null;
        collectCounter("rule", ruleId, report);
        const isTimeout = !!report.isTimeout || baseLatency === null;
        const latencyMs = isTimeout ? null : baseLatency;
        return {
          stat: {
            ruleId, hostId: host.id, latencyMs, isTimeout,
            probeCount: Number(report.probeCount) || 1, probeSuccesses: isTimeout ? 0 : (Number(report.probeSuccesses) || 0),
            healthStatus: report.healthStatus || null, healthPending: !!report.healthPending,
          },
          gateReport: { ...report, latencyMs, isTimeout },
        };
      }

      const tunnelContext = await getTunnelContext(tunnelId);
      if (!tunnelContext || !validateTunnelRuleLatencyReport({ hostId: host.id, rule, tunnel: tunnelContext.tunnel, report, allowedExitHostIds: tunnelContext.allowedExitHostIds })) return null;
      collectCounter("rule", ruleId, report);
      const latestTunnelLatency = report.isTimeout ? null : await getLatestTunnelLatency(tunnelId);
      let combined = combineTunnelRuleLatencySample({
        targetLatencyMs: baseLatency, targetIsTimeout: !!report.isTimeout,
        tunnelLatencyMs: latestTunnelLatency?.latencyMs, tunnelIsTimeout: !!latestTunnelLatency?.isTimeout, tunnelRecordedAt: latestTunnelLatency?.recordedAt,
      });
      if (!combined) return null;
      if (!combined.isTimeout && combined.latencyMs !== null) {
        const downstream = await resolveChainedPeriodicDownstreamLatency(rule);
        if (downstream) {
          combined = downstream.isTimeout
            ? { latencyMs: null, isTimeout: true }
            : downstream.latencyMs !== null
              ? { latencyMs: Math.round(combined.latencyMs + downstream.latencyMs), isTimeout: false }
              : combined;
        }
      }
      const tunnelIntroducedTimeout = combined.isTimeout && !report.isTimeout;
      const composedProbeCounts = combineTunnelRuleProbeCounts({ target: report, tunnel: latestTunnelLatency, combinedIsTimeout: combined.isTimeout });
      return {
        stat: {
          ruleId, hostId: host.id, latencyMs: combined.latencyMs, isTimeout: combined.isTimeout,
          probeCount: composedProbeCounts.probeCount, probeSuccesses: composedProbeCounts.probeSuccesses,
          healthStatus: tunnelIntroducedTimeout ? null : report.healthStatus || null,
          healthPending: tunnelIntroducedTimeout ? false : !!report.healthPending,
        },
        gateReport: { ...report, tunnelId, latencyMs: combined.latencyMs, isTimeout: combined.isTimeout },
      };
    });

    const validRuleStats = ruleStats.filter((entry): entry is NonNullable<typeof entry> => !!entry);
    const ruleGatePlan = agentTcpingReportGate.plan({
      hostId: Number(host.id), force, results: validRuleStats.map((entry) => entry.gateReport),
      tunnels: [], forwardGroups: [], services: [],
    });
    const acceptedRuleIds = new Set(ruleGatePlan.results.map((r) => Number(r.ruleId)));
    const stats = validRuleStats.filter((e) => acceptedRuleIds.has(Number(e.stat.ruleId))).map((e) => e.stat);

    if (stats.length > 0) {
      await db.insertTcpingStats(stats);
      clearRuleLatencyQueryCaches();
      db.scheduleForwardGroupFailover(Array.from(new Set(stats
        .filter((stat) => ruleGatePlan.transitionRuleIds.has(Number(stat.ruleId)))
        .map((stat) => Number(reportedRuleById.get(stat.ruleId)?.forwardGroupId || 0))
        .filter((groupId) => Number.isInteger(groupId) && groupId > 0))));
    }

    const counterPlan = agentProbeCounterReportGate.plan(counterSnapshots, force);
    await db.insertProbeCounterSnapshots(counterPlan.rows);
    counterPlan.commit();
    topologyGatePlan.commit(validatedTopologyReports);
    ruleGatePlan.commit();
    res.json({ success: true });
  }, { logLabel: "[Agent TCPing]" });
}
