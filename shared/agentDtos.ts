export type AgentTrafficStat = { ruleId: number; bytesIn?: number; bytesOut?: number; connections?: number };
export type AgentHostTrafficStat = { bytesIn?: number; bytesOut?: number };
export type AgentProbeCounter = { probeCounterEpoch?: string; probeTotalCount?: number; probeTotalSuccesses?: number };
export type AgentProbeCounts = { probeCount: number; probeSuccesses: number };
export type AgentProbeCountNormalizationOptions = { legacyZeroAsSuccess?: boolean };

type AgentProbeBase = {
  targetIp?: string; targetPort?: number; probeKey?: string; topologyKey?: string;
  latencyMs?: number | null; isTimeout?: boolean; probeCount?: number; probeSuccesses?: number;
};

type AgentHealthFields = { healthStatus?: "unknown" | "healthy" | "unhealthy"; healthPending?: boolean };

export type AgentTcpingResult = AgentProbeCounter & AgentProbeBase & AgentHealthFields & {
  ruleId: number; tunnelId?: number; sourcePort?: number; method?: "tcping" | "connect" | "ping" | string;
};

export type AgentTunnelTcpingResult = AgentProbeCounter & AgentProbeBase & {
  tunnelId: number; method?: "tcp" | "tcping" | "connect" | "ping" | string;
  hopIndex?: number; hopCount?: number; seriesKey?: string | null; seriesLabel?: string | null;
};

export type AgentHostProbeServiceResult = AgentProbeBase & {
  serviceId: number; method?: "tcping" | "connect" | "ping" | string;
};

export type AgentForwardGroupLatencyResult = AgentProbeCounter & AgentProbeBase & AgentHealthFields & {
  groupId: number; memberId?: number; probeType?: "chain" | "china" | string;
  hopIndex?: number; hopCount?: number; method?: "tcp" | "connect" | "ping" | string;
};

export function hasAgentProbeCounter(value: AgentProbeCounter | null | undefined): boolean {
  return !!value && typeof value.probeCounterEpoch === "string"
    && /^[a-zA-Z0-9_-]{1,64}$/.test(value.probeCounterEpoch)
    && Number.isSafeInteger(value.probeTotalCount) && Number(value.probeTotalCount) >= 1 && Number(value.probeTotalCount) <= 1_000_000_000
    && Number.isSafeInteger(value.probeTotalSuccesses) && Number(value.probeTotalSuccesses) >= 0 && Number(value.probeTotalSuccesses) <= Number(value.probeTotalCount);
}

export function normalizeAgentProbeCounts(
  value: { probeCount?: unknown; probeSuccesses?: unknown; isTimeout?: unknown } | null | undefined,
  options: AgentProbeCountNormalizationOptions = {},
): AgentProbeCounts {
  const rawCount = Number(value?.probeCount);
  const probeCount = Number.isInteger(rawCount) && rawCount >= 1 && rawCount <= 1024 ? rawCount : 1;
  const rawSuccesses = Number(value?.probeSuccesses);
  const hasSuccesses = value?.probeSuccesses !== undefined && value?.probeSuccesses !== null && Number.isInteger(rawSuccesses);
  let probeSuccesses = Math.max(0, Math.min(probeCount, hasSuccesses ? rawSuccesses : (value?.isTimeout === true ? 0 : probeCount)));
  if (probeSuccesses === 0 && value?.isTimeout !== true && (!hasSuccesses || options.legacyZeroAsSuccess !== false)) {
    probeSuccesses = probeCount;
  }
  return { probeCount, probeSuccesses };
}

export function combineAgentProbeCounts(
  samples: Array<{ probeCount?: unknown; probeSuccesses?: unknown; isTimeout?: unknown }>,
  options: AgentProbeCountNormalizationOptions = { legacyZeroAsSuccess: false },
): AgentProbeCounts {
  if (!samples.length) return { probeCount: 1, probeSuccesses: 0 };
  const normalized = samples.map((s) => normalizeAgentProbeCounts(s, options));
  const probeCount = Math.max(...normalized.map((i) => i.probeCount), 1);
  const ratio = Math.min(...normalized.map((i) => i.probeSuccesses / i.probeCount));
  return { probeCount, probeSuccesses: Math.max(0, Math.min(probeCount, Math.floor(ratio * probeCount + 1e-9))) };
}

export function optionalAgentProbeCounts(counts: AgentProbeCounts, succeeded: boolean): Partial<AgentProbeCounts> {
  return counts.probeCount === 1 && counts.probeSuccesses === (succeeded ? 1 : 0) ? {} : { probeCount: counts.probeCount, probeSuccesses: counts.probeSuccesses };
}

type ProbeMethod = "tcp" | "connect" | "ping";
export type SelfTestMeta =
  | { kind: "forward-group"; groupId: number; memberId: number; runtimeRuleId: number; forwardType: string; sourcePort: number; targetIp: string; targetPort: number; method: ProbeMethod; sourceLabel?: string; targetLabel?: string }
  | { kind: "tunnel"; tunnelId: number; targetIp?: string; targetPort?: number; method?: ProbeMethod; wireGuardPeerId?: string }
  | { kind: "tunnel-hop"; tunnelId: number; targetIp?: string; targetPort?: number; method?: ProbeMethod; hopLabel?: string; routeLabel?: string; batchId?: string; groupKey?: string; groupLabel?: string; latencyMode?: "sum" | "max" | "multi-source"; wireGuardPeerId?: string }
  | { kind: "forward-via-tunnel"; tunnelId: number; targetIp?: string; targetPort?: number; method?: ProbeMethod; tunnelLatencyBaselineId?: number }
  | { kind: "forward-via-tunnel-entry"; tunnelId: number; entryIp?: string; entrySourcePort?: number; targetIp?: string; targetPort?: number; method?: ProbeMethod }
  | { kind: "forward-chain"; groupId: number; entryIp?: string; entrySourcePort?: number; targetIp?: string; targetPort?: number; method?: ProbeMethod; hopLabel?: string; routeLabel?: string; batchId?: string; groupKey?: string; groupLabel?: string; latencyMode?: "sum" | "max" | "multi-source" | "remaining-path" | "multi-source-remaining-path"; runtimeDependent?: boolean };

export const isAgentTrafficStat = (value: unknown): value is AgentTrafficStat => Boolean(value && Number.isFinite(Number((value as any).ruleId)));

export function isAgentHostTrafficStat(value: unknown): value is AgentHostTrafficStat {
  const item = value as Partial<AgentHostTrafficStat>;
  if (!item || typeof item !== "object") return false;
  return (item.bytesIn === undefined || Number.isFinite(Number(item.bytesIn)))
    && (item.bytesOut === undefined || Number.isFinite(Number(item.bytesOut)))
    && (item.bytesIn !== undefined || item.bytesOut !== undefined);
}

const validShortString = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
const validOptInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) =>
  v === undefined || v === null || (Number.isInteger(Number(v)) && Number(v) >= min && Number(v) <= max);
const validOptionalHealthDecision = (item: { healthStatus?: unknown; healthPending?: unknown }) =>
  (item.healthStatus === undefined || item.healthStatus === "unknown" || item.healthStatus === "healthy" || item.healthStatus === "unhealthy")
  && (item.healthPending === undefined || typeof item.healthPending === "boolean");

export const isAgentTcpingResult = (value: unknown): value is AgentTcpingResult =>
  validAgentProbeResult(value, "ruleId") && validOptInt((value as any).tunnelId, 0) && validOptionalHealthDecision(value as any);

export const isAgentTunnelTcpingResult = (value: unknown): value is AgentTunnelTcpingResult => {
  const item = value as Partial<AgentTunnelTcpingResult>;
  return validAgentProbeResult(item, "tunnelId") && validOptInt(item.hopIndex, 0) && validOptInt(item.hopCount, 1)
    && (item.seriesKey === undefined || item.seriesKey === null || validShortString(item.seriesKey, 64));
};

export const isAgentForwardGroupLatencyResult = (value: unknown): value is AgentForwardGroupLatencyResult => {
  const item = value as Partial<AgentForwardGroupLatencyResult>;
  return validAgentProbeResult(item, "groupId") && validOptInt(item.memberId, 1) && validOptInt(item.hopIndex, 0)
    && validOptInt(item.hopCount, 1) && validOptionalHealthDecision(item);
};

function validAgentProbeResult(item: any, idKey: string) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const id = Number(item[idKey]);
  if (!Number.isInteger(id) || id <= 0) return false;
  if (item.latencyMs !== undefined && item.latencyMs !== null && !Number.isFinite(Number(item.latencyMs))) return false;
  if (item.isTimeout !== undefined && typeof item.isTimeout !== "boolean") return false;
  if (item.probeCount !== undefined && (!Number.isInteger(Number(item.probeCount)) || Number(item.probeCount) < 1 || Number(item.probeCount) > 1024)) return false;
  if (item.probeSuccesses !== undefined && (!Number.isInteger(Number(item.probeSuccesses)) || Number(item.probeSuccesses) < 0 || Number(item.probeSuccesses) > 1024)) return false;
  if (item.probeCount !== undefined && item.probeSuccesses !== undefined && Number(item.probeSuccesses) > Number(item.probeCount)) return false;
  if (item.targetPort !== undefined && (!Number.isInteger(Number(item.targetPort)) || Number(item.targetPort) < 0 || Number(item.targetPort) > 65535)) return false;
  if (item.sourcePort !== undefined && (!Number.isInteger(Number(item.sourcePort)) || Number(item.sourcePort) < 0 || Number(item.sourcePort) > 65535)) return false;
  if (item.targetIp !== undefined && !validShortString(item.targetIp, 512)) return false;
  if (item.method !== undefined && !validShortString(item.method, 32)) return false;
  if (item.probeKey !== undefined && !validShortString(item.probeKey, 1024)) return false;
  if (item.topologyKey !== undefined && !validShortString(item.topologyKey, 2048)) return false;
  if ((item.probeCounterEpoch !== undefined || item.probeTotalCount !== undefined || item.probeTotalSuccesses !== undefined) && !hasAgentProbeCounter(item)) return false;
  if (hasAgentProbeCounter(item)) {
    const counts = normalizeAgentProbeCounts(item, { legacyZeroAsSuccess: false });
    if (item.probeTotalCount < counts.probeCount || item.probeTotalSuccesses < counts.probeSuccesses || item.probeTotalCount - item.probeTotalSuccesses < counts.probeCount - counts.probeSuccesses) return false;
  }
  return true;
}

const TUNNEL_META_KINDS = new Set(["tunnel", "tunnel-hop", "forward-via-tunnel", "forward-via-tunnel-entry"]);

export function isSelfTestMeta(value: unknown): value is SelfTestMeta {
  const meta = value as Partial<SelfTestMeta>;
  if (!meta || typeof meta !== "object" || typeof meta.kind !== "string") return false;
  if (meta.kind === "forward-chain" || meta.kind === "forward-group") return Number.isFinite(Number((meta as any).groupId));
  return TUNNEL_META_KINDS.has(meta.kind) && Number.isFinite(Number((meta as any).tunnelId));
}
