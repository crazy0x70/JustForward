import {
  combineAgentProbeCounts,
  normalizeAgentProbeCounts,
  optionalAgentProbeCounts,
} from "../shared/agentDtos";
import { setBoundedMapValue } from "./boundedCache";

type AutoHopResult = {
  hopCount: number;
  generation: string;
  latencyMs: number | null;
  isTimeout: boolean;
  probeCount: number;
  probeSuccesses: number;
  recordedAt: number;
};

const byGroup = new Map<number, Map<number, AutoHopResult>>();

const AUTO_HOP_TTL_MS = 6 * 60 * 1000;
const AUTO_HOP_MAX_GROUPS = 10_000;
const AUTO_HOP_PRUNE_INTERVAL_MS = 60 * 1000;
let lastPrunedAt = 0;

function pruneExpiredGroups(now: number) {
  if (now - lastPrunedAt < AUTO_HOP_PRUNE_INTERVAL_MS) return;
  lastPrunedAt = now;
  for (const [id, hops] of byGroup.entries()) {
    for (const [idx, result] of hops.entries()) {
      if (now - result.recordedAt > AUTO_HOP_TTL_MS) hops.delete(idx);
    }
    if (hops.size === 0) byGroup.delete(id);
  }
}

export function clearForwardGroupAutoHopLatencyState(groupId: number) {
  const id = Number(groupId);
  if (!Number.isInteger(id) || id <= 0) return;
  byGroup.delete(id);
}

export function recordForwardGroupAutoHopLatency(input: {
  groupId: number;
  hopIndex: number;
  hopCount: number;
  latencyMs: number | null;
  isTimeout: boolean;
  probeCount?: number | null;
  probeSuccesses?: number | null;
  generation?: string | null;
}): null | {
  success: boolean;
  latencyMs: number | null;
  probeCount?: number;
  probeSuccesses?: number;
} {
  const groupId = Number(input.groupId);
  const hopIndex = Number(input.hopIndex);
  const hopCount = Number(input.hopCount);
  if (!Number.isFinite(groupId) || groupId <= 0) return null;
  if (!Number.isFinite(hopIndex) || hopIndex < 0) return null;
  if (!Number.isFinite(hopCount) || hopCount <= 0 || hopIndex >= hopCount) return null;
  const generation = String(input.generation || `legacy:${hopCount}`).slice(0, 1024);

  const sampleCounts = normalizeAgentProbeCounts(input, { legacyZeroAsSuccess: false });

  const now = Date.now();
  pruneExpiredGroups(now);
  let hops = byGroup.get(groupId);
  if (!hops) {
    hops = new Map<number, AutoHopResult>();
  }
  setBoundedMapValue(byGroup, groupId, hops, AUTO_HOP_MAX_GROUPS);
  for (const [idx, result] of hops.entries()) {
    if (result.hopCount !== hopCount || result.generation !== generation || now - result.recordedAt > AUTO_HOP_TTL_MS) {
      hops.delete(idx);
    }
  }
  hops.set(hopIndex, {
    hopCount,
    generation,
    latencyMs: input.latencyMs,
    isTimeout: !!input.isTimeout,
    ...sampleCounts,
    recordedAt: now,
  });
  if (hops.size < hopCount) return null;

  const results: AutoHopResult[] = [];
  for (let i = 0; i < hopCount; i++) {
    const result = hops.get(i);
    if (!result || result.hopCount !== hopCount || result.generation !== generation || now - result.recordedAt > AUTO_HOP_TTL_MS) return null;
    results.push(result);
  }

  const counts = combineAgentProbeCounts(results);
  // A path remains reachable when each hop has at least one successful
  // packet. `isTimeout` is a legacy binary field and may be true on a
  // partially-lost sample; the packet counters are authoritative here.
  const successful = counts.probeSuccesses > 0 && results.every((result) => (
    result.probeSuccesses > 0 && Number(result.latencyMs || 0) > 0
  ));
  return {
    success: successful,
    latencyMs: successful ? results.reduce((sum, result) => sum + Number(result.latencyMs || 0), 0) : null,
    ...optionalAgentProbeCounts(counts, successful),
  };
}
