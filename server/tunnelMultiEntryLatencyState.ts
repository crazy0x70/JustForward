import { combineAgentProbeCounts, normalizeAgentProbeCounts, optionalAgentProbeCounts } from "../shared/agentDtos";
import { setBoundedMapValue } from "./boundedCache";

export type TunnelEntryLatencyDetail = {
  hostId: number;
  label: string;
  latencyMs: number | null;
  isTimeout: boolean;
  probeCount?: number;
  probeSuccesses?: number;
};

export type TunnelMultiEntryHopDetail = {
  hopIndex: number;
  hopCount: number;
  fromHostId: number | null;
  toHostId: number | null;
  latencyMs: number | null;
  isTimeout: boolean;
  probeCount?: number;
  probeSuccesses?: number;
  recordedAt: number;
};

type ProbeResult = {
  latencyMs: number | null;
  isTimeout: boolean;
  label: string;
  fromHostId: number;
  toHostId: number | null;
  hopIndex: number;
  probeCount: number;
  probeSuccesses: number;
  recordedAt: number;
};

type MultiEntryPathState = {
  generation: string;
  hopCount: number;
  expectedEntryHostIds: number[];
  entryHops: Map<number, ProbeResult>;
  sharedHops: Map<number, ProbeResult>;
  createdAt: number;
  updatedAt: number;
};

export type TunnelMultiEntryLatencyAggregate = {
  success: boolean;
  partial: boolean;
  latencyMs: number | null;
  details: TunnelEntryLatencyDetail[];
  probeCount?: number;
  probeSuccesses?: number;
};

const states = new Map<string, MultiEntryPathState>();
const MULTI_ENTRY_PROBE_TTL_MS = 6 * 60 * 1000;
const MULTI_ENTRY_WARMUP_MS = 2 * 60 * 1000;
const MULTI_ENTRY_MAX_STATES = 10_000;

const normalizeHostIds = (values: number[]) =>
  Array.from(new Set((values || []).map(Number).filter((v) => Number.isInteger(v) && v > 0))).sort((a, b) => a - b);
const pathStateKey = (tunnelId: number, pathKey?: string | null) =>
  `${tunnelId}:${String(pathKey || "default").trim().toLowerCase() || "default"}`;
const expectedSignature = (hostIds: number[]) => hostIds.join(",");
const resultSucceeded = (result: ProbeResult | undefined) => !!result && result.probeSuccesses > 0 && Number(result.latencyMs || 0) > 0;

function pruneMapByTimestamp<K, V>(map: Map<K, V>, now: number, ts: (value: V) => number) {
  for (const [key, value] of map.entries()) {
    if (now - ts(value) > MULTI_ENTRY_PROBE_TTL_MS) map.delete(key);
  }
}

const cleanExpiredResults = (state: MultiEntryPathState, now: number) => {
  pruneMapByTimestamp(state.entryHops, now, (r) => r.recordedAt);
  pruneMapByTimestamp(state.sharedHops, now, (r) => r.recordedAt);
};
const cleanExpiredStates = (now: number) => pruneMapByTimestamp(states, now, (s) => s.updatedAt);

export function clearTunnelMultiEntryLatencyState(tunnelId: number) {
  if (!Number.isInteger(Number(tunnelId)) || Number(tunnelId) <= 0) return;
  const prefix = `${Number(tunnelId)}:`;
  for (const key of states.keys()) if (key.startsWith(prefix)) states.delete(key);
}

function representativeProbeCounts(details: Array<{ probeCount?: number; probeSuccesses?: number; isTimeout: boolean }>, fallback: ProbeResult[] = []) {
  const successful = details
    .map((detail) => normalizeAgentProbeCounts(detail, { legacyZeroAsSuccess: false }))
    .filter((c) => c.probeSuccesses > 0)
    .sort((a, b) => b.probeSuccesses / b.probeCount - a.probeSuccesses / a.probeCount);
  return successful.length > 0 ? successful[0] : combineAgentProbeCounts(fallback);
}

function maybeAttachCounts<T extends { isTimeout: boolean }>(detail: T, counts: { probeCount: number; probeSuccesses: number }) {
  const extra = optionalAgentProbeCounts(counts, !detail.isTimeout);
  return Object.keys(extra).length > 0 ? { ...detail, ...extra } : detail;
}

function aggregateMultiEntryState(state: MultiEntryPathState, now: number): TunnelMultiEntryLatencyAggregate | null {
  cleanExpiredResults(state, now);
  const sharedResults: ProbeResult[] = [];
  for (let i = 1; i < state.hopCount; i += 1) {
    const shared = state.sharedHops.get(i);
    if (!shared) return null;
    sharedResults.push(shared);
  }
  const sharedFailed = sharedResults.some((shared) => !resultSucceeded(shared));
  const sharedLatency = sharedResults.reduce((sum, shared) => sum + Number(shared.latencyMs || 0), 0);
  const sharedCounts = combineAgentProbeCounts(sharedResults);
  const details: TunnelEntryLatencyDetail[] = state.expectedEntryHostIds.flatMap((hostId) => {
    const entry = state.entryHops.get(hostId);
    if (!entry && !sharedFailed) return [];
    const success = !sharedFailed && resultSucceeded(entry);
    const entryCounts = entry ? combineAgentProbeCounts([entry, ...sharedResults]) : { probeCount: sharedCounts.probeCount, probeSuccesses: 0 };
    return [maybeAttachCounts({
      hostId,
      label: entry?.label || `入口 ${hostId}`,
      latencyMs: success ? Number(entry?.latencyMs || 0) + sharedLatency : null,
      isTimeout: !success,
    }, entryCounts)];
  });
  const successful = details.filter((d) => !d.isTimeout && Number(d.latencyMs || 0) > 0);
  if (successful.length > 0) {
    return {
      success: true,
      partial: successful.length < state.expectedEntryHostIds.length,
      latencyMs: Math.max(...successful.map((d) => Number(d.latencyMs))),
      details,
      ...optionalAgentProbeCounts(representativeProbeCounts(successful), true),
    };
  }
  if (sharedFailed || details.length === state.expectedEntryHostIds.length) {
    const failureCounts = representativeProbeCounts([], [...state.entryHops.values(), ...sharedResults]);
    return { success: false, partial: false, latencyMs: null, details, ...optionalAgentProbeCounts(failureCounts, false) };
  }
  return null;
}

export function recordTunnelMultiEntryLatency(input: {
  tunnelId: number;
  sourceHostId: number;
  sourceLabel?: string | null;
  expectedEntryHostIds: number[];
  hopIndex: number;
  hopCount: number;
  latencyMs: number | null;
  isTimeout: boolean;
  generation?: string | null;
  pathKey?: string | null;
  toHostId?: number | null;
  probeCount?: number | null;
  probeSuccesses?: number | null;
}): TunnelMultiEntryLatencyAggregate | null {
  const tunnelId = Number(input.tunnelId), sourceHostId = Number(input.sourceHostId);
  const hopIndex = Number(input.hopIndex), hopCount = Number(input.hopCount);
  const expectedEntryHostIds = normalizeHostIds(input.expectedEntryHostIds);
  if (!Number.isInteger(tunnelId) || tunnelId <= 0 || !Number.isInteger(sourceHostId) || sourceHostId <= 0) return null;
  if (!Number.isInteger(hopIndex) || hopIndex < 0 || !Number.isInteger(hopCount) || hopCount <= 0 || hopIndex >= hopCount) return null;
  if (expectedEntryHostIds.length < 2 || (hopIndex === 0 && !expectedEntryHostIds.includes(sourceHostId))) return null;

  const generation = String(input.generation || `legacy:${hopCount}`).slice(0, 1024);
  const key = pathStateKey(tunnelId, input.pathKey);
  const now = Date.now();
  cleanExpiredStates(now);
  let state = states.get(key);
  if (!state || state.generation !== generation || state.hopCount !== hopCount || expectedSignature(state.expectedEntryHostIds) !== expectedSignature(expectedEntryHostIds)) {
    state = { generation, hopCount, expectedEntryHostIds, entryHops: new Map(), sharedHops: new Map(), createdAt: now, updatedAt: now };
    setBoundedMapValue(states, key, state, MULTI_ENTRY_MAX_STATES);
  }
  cleanExpiredResults(state, now);
  const latencyMs = typeof input.latencyMs === "number" && input.latencyMs > 0 ? input.latencyMs : null;
  const isTimeout = !!input.isTimeout || latencyMs === null;
  const toHostId = Number(input.toHostId);
  const result: ProbeResult = {
    latencyMs,
    isTimeout,
    label: String(input.sourceLabel || "").trim().slice(0, 96),
    fromHostId: sourceHostId,
    toHostId: Number.isInteger(toHostId) && toHostId > 0 ? toHostId : null,
    hopIndex,
    ...normalizeAgentProbeCounts({ ...input, isTimeout }, { legacyZeroAsSuccess: false }),
    recordedAt: now,
  };
  if (hopIndex === 0) state.entryHops.set(sourceHostId, result);
  else state.sharedHops.set(hopIndex, result);
  state.updatedAt = now;
  return aggregateMultiEntryState(state, now);
}

type MultiEntryLookupInput = { tunnelId: number; expectedEntryHostIds: number[]; hopCount: number; generation?: string | null; pathKey?: string | null };

function matchMultiEntryState(input: MultiEntryLookupInput, defaultToExistingGen = false) {
  const tunnelId = Number(input.tunnelId), hopCount = Number(input.hopCount);
  const expectedEntryHostIds = normalizeHostIds(input.expectedEntryHostIds);
  if (!Number.isInteger(tunnelId) || tunnelId <= 0 || !Number.isInteger(hopCount) || hopCount <= 0 || expectedEntryHostIds.length < 2) return null;
  const key = pathStateKey(tunnelId, input.pathKey);
  const state = states.get(key);
  if (!state) return null;
  const generation = String(input.generation || (defaultToExistingGen ? state.generation : `legacy:${hopCount}`)).slice(0, 1024);
  if (state.generation !== generation || state.hopCount !== hopCount || expectedSignature(state.expectedEntryHostIds) !== expectedSignature(expectedEntryHostIds)) return null;
  return { key, now: Date.now(), state, expectedEntryHostIds, hopCount };
}

export function getTunnelMultiEntryLatency(input: MultiEntryLookupInput): TunnelMultiEntryLatencyAggregate | null {
  const matched = matchMultiEntryState(input);
  if (!matched) return null;
  if (matched.now - matched.state.updatedAt > MULTI_ENTRY_PROBE_TTL_MS) { states.delete(matched.key); return null; }
  return aggregateMultiEntryState(matched.state, matched.now);
}

export function tunnelMultiEntryProbeWarmingUp(input: { tunnelId: number; pathKey?: string | null }) {
  const state = states.get(pathStateKey(input.tunnelId, input.pathKey));
  return !!state && Date.now() - state.createdAt < MULTI_ENTRY_WARMUP_MS;
}

export function getTunnelMultiEntryHopDetails(input: MultiEntryLookupInput & { referenceAt?: number | Date | null; maxAgeMs?: number }) {
  cleanExpiredStates(Date.now());
  const matched = matchMultiEntryState(input, true);
  if (!matched) return null;
  const { now, state, expectedEntryHostIds, hopCount } = matched;
  cleanExpiredResults(state, now);
  const referenceAt = input.referenceAt instanceof Date ? input.referenceAt.getTime() : Number(input.referenceAt || 0);
  const maxAgeMs = Math.max(1_000, Number(input.maxAgeMs || MULTI_ENTRY_PROBE_TTL_MS));
  const isFresh = (recordedAt: number) => now - recordedAt <= maxAgeMs && (referenceAt <= 0 || Math.abs(recordedAt - referenceAt) <= maxAgeMs);
  const toHopDetail = (hopIndex: number, fromHostId: number | null, toHostId: number | null, s: ProbeResult): TunnelMultiEntryHopDetail => ({
    hopIndex, hopCount, fromHostId, toHostId, latencyMs: s.latencyMs, isTimeout: s.isTimeout, recordedAt: s.recordedAt,
    ...(s.probeCount !== 1 || s.probeSuccesses !== (s.isTimeout ? 0 : 1) ? { probeCount: s.probeCount, probeSuccesses: s.probeSuccesses } : {}),
  });
  const sharedFirstSource = state.sharedHops.get(1)?.fromHostId || null;
  const details: TunnelMultiEntryHopDetail[] = [];
  for (const hostId of expectedEntryHostIds) {
    const entry = state.entryHops.get(hostId);
    if (entry && isFresh(entry.recordedAt)) details.push(toHopDetail(0, hostId, entry.toHostId || sharedFirstSource, entry));
  }
  for (let hopIndex = 1; hopIndex < hopCount; hopIndex += 1) {
    const shared = state.sharedHops.get(hopIndex);
    if (shared && isFresh(shared.recordedAt)) details.push(toHopDetail(hopIndex, shared.fromHostId || null, shared.toHostId || null, shared));
  }
  return details.length > 0 ? details : null;
}
