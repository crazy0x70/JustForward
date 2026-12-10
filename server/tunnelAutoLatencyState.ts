import { combineAgentProbeCounts, normalizeAgentProbeCounts, optionalAgentProbeCounts } from "../shared/agentDtos";
import { setBoundedMapValue } from "./boundedCache";

export type TunnelAutoHopDetail = {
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

type AutoHopResult = TunnelAutoHopDetail & { generation: string };

const byTunnel = new Map<string, Map<number, AutoHopResult>>();
const AUTO_HOP_TTL_MS = 6 * 60 * 1000;
const AUTO_HOP_MAX_PATHS = 10_000;
const AUTO_HOP_PRUNE_INTERVAL_MS = 60 * 1000;
let lastPrunedAt = 0;

const tunnelPathStateKey = (tunnelId: number, pathKey?: string | null) =>
  `${tunnelId}:${String(pathKey || "default").trim().toLowerCase() || "default"}`;
const positiveHostId = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

function pruneExpiredTunnels(now: number) {
  if (now - lastPrunedAt < AUTO_HOP_PRUNE_INTERVAL_MS) return;
  lastPrunedAt = now;
  for (const [key, hops] of byTunnel.entries()) {
    for (const [idx, result] of hops.entries()) if (now - result.recordedAt > AUTO_HOP_TTL_MS) hops.delete(idx);
    if (hops.size === 0) byTunnel.delete(key);
  }
}

function attachAggregateProbeCounts<T extends { success: boolean; latencyMs: number | null }>(aggregate: T, results: AutoHopResult[]) {
  const extra = optionalAgentProbeCounts(combineAgentProbeCounts(results), aggregate.success);
  return Object.keys(extra).length > 0 ? { ...aggregate, ...extra } : aggregate;
}

export function clearTunnelAutoHopLatencyState(tunnelId: number) {
  if (!Number.isInteger(Number(tunnelId)) || Number(tunnelId) <= 0) return;
  const prefix = `${Number(tunnelId)}:`;
  for (const key of byTunnel.keys()) if (key.startsWith(prefix)) byTunnel.delete(key);
}

function cleanupTunnelHopResults(stateKey: string, hopCount: number, generation: string, now: number) {
  const hops = byTunnel.get(stateKey);
  if (!hops) return;
  for (const [idx, result] of hops.entries()) {
    if (idx >= hopCount || result.hopCount !== hopCount || result.generation !== generation || now - result.recordedAt > AUTO_HOP_TTL_MS) {
      hops.delete(idx);
    }
  }
  if (hops.size === 0) byTunnel.delete(stateKey);
}

function aggregateTunnelHopResults(stateKey: string, hopCount: number, generation: string, now: number, allowEarlyFailure = false) {
  cleanupTunnelHopResults(stateKey, hopCount, generation, now);
  const hops = byTunnel.get(stateKey);
  if (!hops) return null;
  const hopSucceeded = (r: AutoHopResult) => (r.probeSuccesses ?? (r.isTimeout ? 0 : 1)) > 0 && Number(r.latencyMs || 0) > 0;
  if (allowEarlyFailure && Array.from(hops.values()).some((r) => r.generation === generation && now - r.recordedAt <= AUTO_HOP_TTL_MS && !hopSucceeded(r))) {
    return attachAggregateProbeCounts({ success: false, latencyMs: null }, Array.from(hops.values()));
  }

  const results: AutoHopResult[] = [];
  for (let i = 0; i < hopCount; i++) {
    const result = hops.get(i);
    if (!result || result.hopCount !== hopCount || result.generation !== generation || now - result.recordedAt > AUTO_HOP_TTL_MS) return null;
    results.push(result);
  }
  const successful = combineAgentProbeCounts(results).probeSuccesses > 0 && results.every(hopSucceeded);
  return attachAggregateProbeCounts({
    success: successful,
    latencyMs: successful ? results.reduce((sum, r) => sum + Number(r.latencyMs || 0), 0) : null,
  }, results);
}

export function recordTunnelAutoHopLatency(input: {
  tunnelId: number; hopIndex: number; hopCount: number; latencyMs: number | null; isTimeout: boolean;
  generation?: string | null; pathKey?: string | null; allowEarlyFailure?: boolean;
  fromHostId?: number | null; toHostId?: number | null; probeCount?: number | null; probeSuccesses?: number | null;
}): null | { success: boolean; latencyMs: number | null; probeCount?: number; probeSuccesses?: number } {
  const tunnelId = Number(input.tunnelId), hopIndex = Number(input.hopIndex), hopCount = Number(input.hopCount);
  if (!Number.isFinite(tunnelId) || tunnelId <= 0 || !Number.isFinite(hopIndex) || hopIndex < 0 || !Number.isFinite(hopCount) || hopCount <= 0 || hopIndex >= hopCount) return null;
  const generation = String(input.generation || `legacy:${hopCount}`).slice(0, 1024);
  const stateKey = tunnelPathStateKey(tunnelId, input.pathKey);
  const now = Date.now();
  pruneExpiredTunnels(now);
  const hops = byTunnel.get(stateKey) || new Map<number, AutoHopResult>();
  setBoundedMapValue(byTunnel, stateKey, hops, AUTO_HOP_MAX_PATHS);
  for (const [idx, result] of hops.entries()) {
    if (result.hopCount !== hopCount || result.generation !== generation || now - result.recordedAt > AUTO_HOP_TTL_MS) hops.delete(idx);
  }
  hops.set(hopIndex, {
    hopIndex, hopCount, generation,
    fromHostId: positiveHostId(input.fromHostId), toHostId: positiveHostId(input.toHostId),
    latencyMs: input.latencyMs, isTimeout: !!input.isTimeout,
    ...normalizeAgentProbeCounts(input, { legacyZeroAsSuccess: false }),
    recordedAt: now,
  });
  return aggregateTunnelHopResults(stateKey, hopCount, generation, now, !!input.allowEarlyFailure);
}

export function getTunnelAutoHopAggregate(tunnelId: number, hopCount: number, generation?: string, pathKey?: string | null, allowEarlyFailure = false) {
  const id = Number(tunnelId), count = Number(hopCount);
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(count) || count <= 0) return null;
  const stateKey = tunnelPathStateKey(id, pathKey);
  return aggregateTunnelHopResults(stateKey, count, String(generation || byTunnel.get(stateKey)?.get(0)?.generation || `legacy:${count}`), Date.now(), allowEarlyFailure);
}

export function getTunnelAutoHopDetails(input: {
  tunnelId: number; hopCount: number; generation?: string | null; pathKey?: string | null; referenceAt?: number | Date | null; maxAgeMs?: number;
}) {
  const tunnelId = Number(input.tunnelId), hopCount = Number(input.hopCount);
  if (!Number.isInteger(tunnelId) || tunnelId <= 0 || !Number.isInteger(hopCount) || hopCount <= 0) return null;
  const stateKey = tunnelPathStateKey(tunnelId, input.pathKey);
  const hops = byTunnel.get(stateKey);
  if (!hops) return null;
  const generation = String(input.generation || hops.get(0)?.generation || `legacy:${hopCount}`).slice(0, 1024);
  const now = Date.now();
  cleanupTunnelHopResults(stateKey, hopCount, generation, now);
  const refreshed = byTunnel.get(stateKey);
  if (!refreshed) return null;
  const referenceAt = input.referenceAt instanceof Date ? input.referenceAt.getTime() : Number(input.referenceAt || 0);
  const maxAgeMs = Math.max(1_000, Number(input.maxAgeMs || AUTO_HOP_TTL_MS));
  const details: TunnelAutoHopDetail[] = [];
  for (let hopIndex = 0; hopIndex < hopCount; hopIndex += 1) {
    const r = refreshed.get(hopIndex);
    if (!r || r.hopCount !== hopCount || r.generation !== generation || now - r.recordedAt > maxAgeMs) return null;
    if (referenceAt > 0 && Math.abs(r.recordedAt - referenceAt) > 30_000) return null;
    details.push({
      hopIndex: r.hopIndex, hopCount: r.hopCount, fromHostId: r.fromHostId, toHostId: r.toHostId,
      latencyMs: r.latencyMs, isTimeout: r.isTimeout, recordedAt: r.recordedAt,
      ...(r.probeCount !== 1 || r.probeSuccesses !== (r.isTimeout ? 0 : 1) ? { probeCount: r.probeCount, probeSuccesses: r.probeSuccesses } : {}),
    });
  }
  return details;
}
