import * as db from "./db";
import { applyTrafficMultiplier, normalizeTrafficMultiplier } from "../shared/trafficMultiplier";
import type { AgentHostTrafficStat, AgentTrafficStat } from "../shared/agentDtos";
import { DatabaseNotConfiguredError, registerDatabaseCloseHook } from "./dbRuntime";
import { trafficBillingUserLockKey, withKeyedTaskLock } from "./keyedTaskLock";
import { recordOperationsSources, recordOperationsTrafficMultiHost, type SourceObservation } from "./repositories/operationsRepository";
import { reconcileRuleLimitsWithStrictIds, recordRuleQuotaTraffic } from "./ruleLimits";
import { refreshUserRuleAgents, resolveEnabledTunnelEntryHostIds } from "./userAgentRefresh";
import { tunnelRuntimeFamily } from "./tunnelRuntimePlan";
import { uniquePositiveIds } from "./repositories/repositoryUtils";

const MAX_TRAFFIC_GROUP_COMMIT_HOSTS = 64;
const TRAFFIC_COALESCE_DELAY_MS = 4;

export type TrafficIngestLogSampleFn = (key: string, label: string, bytesIn: number, bytesOut: number, connections: number) => void;

export type TrafficIngestRequest = {
  host: any; analyticsEnabled: boolean; sourceSamples: SourceObservation[]; reportedRuleIds: number[];
  sourceStatus: unknown; sourceSampledAt: unknown; trafficReportId: string; trafficReportProducerId: string;
  stats: AgentTrafficStat[]; hostTraffic: AgentHostTrafficStat | null; logSample: TrafficIngestLogSampleFn;
};

export type TrafficIngestResult = {
  duplicate: boolean; hasRuleOrSourceWork: boolean; acceptedStatCount: number; routedAwayStatCount: number;
  ignoredStatCount: number; acceptedBytesIn: number; acceptedBytesOut: number; strictTrafficAccounting: boolean;
};

export type TrafficIngestPipelineStats = {
  batchesCommitted: number; requestsCommitted: number; coalescedRequests: number; maxBatchSizeSeen: number; fallbackSplits: number;
};

type QueueItem = { req: TrafficIngestRequest; resolve: (result: TrafficIngestResult) => void; reject: (error: unknown) => void };
type ExecutionState = TrafficIngestResult & {
  item: QueueItem; ruleIds: number[]; touchedUserIds: Set<number>; candidateLogicalRuleIds: Set<number>;
};

const pendingQueue: QueueItem[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;

const pipelineStats: TrafficIngestPipelineStats = {
  batchesCommitted: 0, requestsCommitted: 0, coalescedRequests: 0, maxBatchSizeSeen: 0, fallbackSplits: 0,
};

export const getTrafficIngestPipelineStats = (): TrafficIngestPipelineStats => ({ ...pipelineStats });
export function resetTrafficIngestPipelineStats() {
  Object.assign(pipelineStats, { batchesCommitted: 0, requestsCommitted: 0, coalescedRequests: 0, maxBatchSizeSeen: 0, fallbackSplits: 0 });
}

registerDatabaseCloseHook(() => {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  const dropped = pendingQueue.splice(0);
  if (dropped.length > 0) {
    const err = new DatabaseNotConfiguredError("Database closed during traffic ingest");
    for (const item of dropped) item.reject(err);
  }
});

const isJustForwardTunnel = (tunnel: any) => String(tunnel?.mode || "").toLowerCase() === "justforward";
const tunnelUsesExtraExitHosts = (tunnel: any) =>
  !!tunnel?.loadBalanceEnabled && String(tunnel?.loadBalanceStrategy || "").trim().toLowerCase() !== "none";

async function withTrafficAccountingUserLocks<T>(userIds: number[], task: () => Promise<T>): Promise<T> {
  const keys = uniquePositiveIds(userIds).sort((a, b) => a - b).map(trafficBillingUserLockKey);
  const run = (i: number): Promise<T> => (i >= keys.length ? task() : withKeyedTaskLock(keys[i], () => run(i + 1)));
  return run(0);
}

export function trafficAccountingHostIds(
  rule: any, tunnel: any | null, entryHostIds: Set<number> | undefined, extraExitHostIds: Set<number> | undefined,
) {
  if (!tunnel) return new Set([Number(rule.hostId || 0)]);
  const family = tunnelRuntimeFamily(tunnel);
  if (isJustForwardTunnel(tunnel) || family === "gost" || family === "realm") {
    return entryHostIds && entryHostIds.size > 0 ? new Set(entryHostIds) : new Set([Number(tunnel.entryHostId || 0)]);
  }
  const ids = new Set<number>([Number(tunnel.exitHostId || 0)]);
  if (tunnelUsesExtraExitHosts(tunnel)) for (const hostId of extraExitHostIds || []) ids.add(Number(hostId));
  return ids;
}

export function shouldAccountForwardRuleTraffic(rule: any, group: any | null) {
  if (!Number(rule?.forwardGroupId || 0) || !Number(rule?.forwardGroupRuleId || 0) || !Number(rule?.forwardGroupMemberId || 0)) return true;
  if (String(group?.groupMode || "failover") !== "chain") return true;
  const firstMember = [...(group.members || [])]
    .filter((m: any) => !!m.isEnabled)
    .sort((a: any, b: any) => Number(a.priority) - Number(b.priority))[0] as any;
  if (Number(firstMember?.id || 0) !== Number(rule.forwardGroupMemberId)) return false;
  const firstHostId = Number(firstMember?.hostId || 0);
  return !firstHostId || Number(rule?.hostId || 0) === firstHostId;
}

function quotaTrafficMultiplierForRule(rule: any, tunnel: any | null, group: any | null) {
  if (Number(rule?.forwardGroupId || 0) > 0 && group && ["port", "chain", "failover"].includes(String(group?.groupMode || "failover"))) {
    return normalizeTrafficMultiplier(group?.trafficMultiplier);
  }
  return tunnel ? normalizeTrafficMultiplier((tunnel as any).trafficMultiplier) : 100;
}

function createExecutionState(item: QueueItem): ExecutionState {
  const hasRuleOrSourceWork = item.req.stats.length > 0 || item.req.sourceSamples.length > 0;
  return {
    item, hasRuleOrSourceWork,
    ruleIds: hasRuleOrSourceWork ? uniquePositiveIds([...item.req.reportedRuleIds, ...item.req.stats.map((s) => s.ruleId)]) : [],
    duplicate: false, acceptedStatCount: 0, routedAwayStatCount: 0, ignoredStatCount: 0,
    acceptedBytesIn: 0, acceptedBytesOut: 0, strictTrafficAccounting: false,
    touchedUserIds: new Set<number>(), candidateLogicalRuleIds: new Set<number>(),
  };
}

function resetStateForAttempt(state: ExecutionState) {
  Object.assign(state, {
    duplicate: false, acceptedStatCount: 0, routedAwayStatCount: 0, ignoredStatCount: 0,
    acceptedBytesIn: 0, acceptedBytesOut: 0, strictTrafficAccounting: false,
  });
  state.touchedUserIds.clear();
  state.candidateLogicalRuleIds.clear();
}

const toIngestResult = (s: ExecutionState): TrafficIngestResult => ({
  duplicate: s.duplicate, hasRuleOrSourceWork: s.hasRuleOrSourceWork,
  acceptedStatCount: s.acceptedStatCount, routedAwayStatCount: s.routedAwayStatCount, ignoredStatCount: s.ignoredStatCount,
  acceptedBytesIn: s.acceptedBytesIn, acceptedBytesOut: s.acceptedBytesOut, strictTrafficAccounting: s.strictTrafficAccounting,
});

async function claimReportAndRecordHostTraffic(state: ExecutionState) {
  const { req } = state.item;
  if (req.trafficReportId && !(await db.claimAgentTrafficReport(req.host.id, req.trafficReportId, req.trafficReportProducerId))) {
    state.duplicate = true;
    return false;
  }
  if (req.hostTraffic) {
    await db.recordHostTrafficSample(req.host.id, {
      bytesIn: Number(req.hostTraffic.bytesIn) || 0,
      bytesOut: Number(req.hostTraffic.bytesOut) || 0,
    });
  }
  return true;
}

async function executeTrafficBatch(batch: QueueItem[]): Promise<TrafficIngestResult[]> {
  const states = batch.map(createExecutionState);
  if (!states.some((s) => s.hasRuleOrSourceWork)) {
    await db.withDatabaseTransaction(async () => {
      for (const state of states) {
        resetStateForAttempt(state);
        if (!await claimReportAndRecordHostTraffic(state)) continue;
        const { req } = state.item;
        if (req.analyticsEnabled && req.trafficReportId) {
          await recordOperationsSources(req.host, [], new Map(), new Map(), req.sourceStatus, req.sourceSampledAt);
        }
      }
    }, { retryConflicts: true });
    return states.map(toIngestResult);
  }

  const allPrelimIds = uniquePositiveIds(states.flatMap((s) => s.ruleIds));
  const prelimContexts = allPrelimIds.length > 0 ? await db.getForwardRuleTrafficContextsByIds(allPrelimIds) as any[] : [];
  const prelimByRuleId = new Map<number, any>(prelimContexts.map((ctx) => [Number(ctx.rule.id), ctx]));
  const accountingUserIds = prelimContexts.map((ctx) => Number(ctx?.rule?.userId || 0)).filter((id) => id > 0);

  await withTrafficAccountingUserLocks(accountingUserIds, () => db.withDatabaseTransaction(async () => {
    const activeStates: ExecutionState[] = [];
    for (const state of states) {
      resetStateForAttempt(state);
      if (await claimReportAndRecordHostTraffic(state)) activeStates.push(state);
    }

    const ruleStates = activeStates.filter((s) => s.hasRuleOrSourceWork);
    const activeRuleIds = uniquePositiveIds(ruleStates.flatMap((s) => s.ruleIds));
    const contextsByRuleId = new Map<number, any>();
    const entryHostsByTunnelId = new Map<number, Set<number>>();
    const extraExitHostsByTunnelId = new Map<number, Set<number>>();

    if (activeRuleIds.length > 0) {
      const tunnelById = new Map<number, any>();
      for (const ctx of await db.getForwardRuleTrafficContextsByIds(activeRuleIds) as any[]) {
        contextsByRuleId.set(Number(ctx.rule.id), ctx);
        const tid = Number(ctx?.tunnel?.id || 0);
        if (tid > 0 && !tunnelById.has(tid)) tunnelById.set(tid, ctx.tunnel);
      }
      const tunnelIds = Array.from(tunnelById.keys());
      const [entryPairs, exitNodes] = await Promise.all([
        Promise.all(Array.from(tunnelById.values(), async (t) => [Number(t.id), await resolveEnabledTunnelEntryHostIds(t)] as const)),
        tunnelIds.length > 0 ? db.getTunnelExitNodesByTunnelIds(tunnelIds) : Promise.resolve([]),
      ]);
      for (const [tid, hostIds] of entryPairs) entryHostsByTunnelId.set(tid, hostIds);
      for (const node of exitNodes as any[]) {
        const tid = Number(node?.tunnelId || 0), hid = Number(node?.hostId || 0);
        if (tid <= 0 || hid <= 0 || node?.isEnabled === false) continue;
        let set = extraExitHostsByTunnelId.get(tid);
        if (!set) { set = new Set<number>(); extraExitHostsByTunnelId.set(tid, set); }
        set.add(hid);
      }
    }

    const mergedQuotaByUser = new Map<number, number>();
    const mergedTrafficBatch: db.TrafficStatBatchItem[] = [];
    const mergedOpsEntries: Array<{ stat: any; userId: number; host: any }> = [];

    for (const state of activeStates) {
      const { req } = state.item;
      if (!state.hasRuleOrSourceWork) {
        if (req.analyticsEnabled && req.trafficReportId) {
          await recordOperationsSources(req.host, [], new Map(), new Map(), req.sourceStatus, req.sourceSampledAt);
        }
        continue;
      }

      for (const ruleId of state.ruleIds) {
        const r = (contextsByRuleId.get(ruleId) || prelimByRuleId.get(ruleId))?.rule;
        if (r && (Number(r.forwardGroupRuleId) > 0 || Number(r.trafficLimit) > 0 || r.expiresAt || r.ruleLimitReason)) {
          state.candidateLogicalRuleIds.add(Number(r.forwardGroupRuleId || r.id));
        }
      }

      for (const stat of req.stats) {
        const bytesIn = Number(stat.bytesIn) || 0;
        const bytesOut = Number(stat.bytesOut) || 0;
        const context = contextsByRuleId.get(Number(stat.ruleId)) as any;
        if (!context || context.rule.pendingDelete || !context.rule.isEnabled || !shouldAccountForwardRuleTraffic(context.rule, context.group)) {
          state.ignoredStatCount += 1;
          continue;
        }
        const { rule, tunnel, group } = context;
        const tunnelId = Number(rule.tunnelId || 0);
        const tidKey = Number(tunnel?.id || tunnelId);
        const accountingHostIds = trafficAccountingHostIds(rule, tunnel, entryHostsByTunnelId.get(tidKey), extraExitHostsByTunnelId.get(tidKey));
        const ruleBytes = bytesIn + bytesOut;
        if (!accountingHostIds.has(Number(req.host.id))) {
          state.routedAwayStatCount += 1;
          if (ruleBytes > 0 && tunnel && !isJustForwardTunnel(tunnel)) {
            req.logSample(`tunnel:${req.host.id}:${tunnelId}:${rule.id}`, `[TunnelTraffic] host=${req.host.id} tunnel=${tunnelId} rule=${rule.id}`, bytesIn, bytesOut, stat.connections || 0);
          }
          continue;
        }
        const statRow = { ruleId: stat.ruleId, hostId: req.host.id, bytesIn, bytesOut, connections: stat.connections || 0 };
        const userId = Number(rule.userId);
        mergedTrafficBatch.push({ stat: statRow, userId });
        mergedOpsEntries.push({ stat: statRow, userId, host: req.host });
        state.acceptedStatCount += 1;
        state.acceptedBytesIn += bytesIn;
        state.acceptedBytesOut += bytesOut;
        if (ruleBytes > 0) {
          req.logSample(`rule:${req.host.id}:${rule.id}`, `[Traffic] host=${req.host.id} rule=${rule.id}`, bytesIn, bytesOut, stat.connections || 0);
          const quotaBytes = applyTrafficMultiplier(ruleBytes, quotaTrafficMultiplierForRule(rule, tunnel, group));
          if (quotaBytes > 0) {
            state.touchedUserIds.add(userId);
            mergedQuotaByUser.set(userId, (mergedQuotaByUser.get(userId) || 0) + quotaBytes);
          }
        }
      }
    }

    if (mergedTrafficBatch.length > 0) {
      await db.insertTrafficStatsBatch(mergedTrafficBatch);
      await recordOperationsTrafficMultiHost(mergedOpsEntries, contextsByRuleId);
      await recordRuleQuotaTraffic(mergedTrafficBatch, contextsByRuleId);
    }

    for (const { item: { req } } of ruleStates) {
      if (req.analyticsEnabled && req.trafficReportId) {
        await recordOperationsSources(req.host, req.sourceSamples, contextsByRuleId, entryHostsByTunnelId, req.sourceStatus, req.sourceSampledAt);
      }
    }

    if (mergedQuotaByUser.size > 0) {
      const strictUserIds = new Set<number>();
      for (const user of await db.addUsersTrafficBatch(mergedQuotaByUser)) {
        if (!user) continue;
        if (Number(user.trafficLimit || 0) > 0) strictUserIds.add(Number(user.id));
        if (user.trafficLimit > 0 && user.trafficUsed >= user.trafficLimit) {
          console.log(`[Traffic] User ${user.id} traffic exceeded limit, disabling rules`);
          await db.setUserForwardAccess(user.id, false, "traffic_limit");
          await refreshUserRuleAgents(user.id, "traffic-limit-exceeded");
        }
        if (user.expiresAt && new Date(user.expiresAt) <= new Date()) {
          console.log(`[Traffic] User ${user.id} account expired, disabling rules`);
          await db.setUserForwardAccess(user.id, false, "expired");
          await refreshUserRuleAgents(user.id, "user-expired");
        }
      }
      if (strictUserIds.size > 0) {
        for (const state of ruleStates) {
          if (Array.from(state.touchedUserIds).some((uid) => strictUserIds.has(uid))) state.strictTrafficAccounting = true;
        }
      }
    }
  }, { retryConflicts: true }));

  const allCandidateLogicalIds = new Set<number>();
  for (const state of states) {
    if (!state.duplicate && state.hasRuleOrSourceWork) for (const id of state.candidateLogicalRuleIds) allCandidateLogicalIds.add(id);
  }
  if (allCandidateLogicalIds.size > 0) {
    try {
      const strictRuleIds = await reconcileRuleLimitsWithStrictIds(Array.from(allCandidateLogicalIds));
      if (strictRuleIds.size > 0) {
        for (const state of states) {
          if (!state.duplicate && state.hasRuleOrSourceWork && Array.from(state.candidateLogicalRuleIds).some((id) => strictRuleIds.has(id))) {
            state.strictTrafficAccounting = true;
          }
        }
      }
    } catch (error) {
      console.warn(`[TrafficIngest] post-commit rule limit reconciliation failed rules=${allCandidateLogicalIds.size}:`, error instanceof Error ? error.message : String(error));
      for (const state of states) {
        if (!state.duplicate && state.hasRuleOrSourceWork && state.candidateLogicalRuleIds.size > 0) state.strictTrafficAccounting = true;
      }
    }
  }
  return states.map(toIngestResult);
}

function takeDistinctHostBatch(): QueueItem[] {
  const batch: QueueItem[] = [];
  const seenHostIds = new Set<number>();
  const deferred: QueueItem[] = [];
  while (pendingQueue.length > 0 && batch.length < MAX_TRAFFIC_GROUP_COMMIT_HOSTS) {
    const next = pendingQueue.shift()!;
    const hostId = Number(next.req.host?.id || 0);
    if (hostId > 0 && seenHostIds.has(hostId)) { deferred.push(next); continue; }
    if (hostId > 0) seenHostIds.add(hostId);
    batch.push(next);
  }
  if (deferred.length > 0) pendingQueue.unshift(...deferred);
  return batch;
}

async function flushQueueLoop() {
  if (flushing) return;
  flushing = true;
  try {
    while (pendingQueue.length > 0) {
      const batch = takeDistinctHostBatch();
      if (batch.length === 0) break;
      try {
        const results = await executeTrafficBatch(batch);
        pipelineStats.batchesCommitted += 1;
        pipelineStats.requestsCommitted += batch.length;
        if (batch.length > 1) pipelineStats.coalescedRequests += batch.length;
        pipelineStats.maxBatchSizeSeen = Math.max(pipelineStats.maxBatchSizeSeen, batch.length);
        batch.forEach((item, i) => item.resolve(results[i]));
      } catch (batchError) {
        if (batch.length === 1) {
          batch[0].reject(batchError);
        } else {
          pipelineStats.fallbackSplits += 1;
          for (const single of batch) {
            try {
              const [result] = await executeTrafficBatch([single]);
              pipelineStats.batchesCommitted += 1;
              pipelineStats.requestsCommitted += 1;
              single.resolve(result);
            } catch (singleError) { single.reject(singleError); }
          }
        }
      }
    }
  } finally {
    flushing = false;
    if (pendingQueue.length > 0) scheduleFlush();
  }
}

function scheduleFlush() {
  if (flushing) return;
  if (pendingQueue.length >= MAX_TRAFFIC_GROUP_COMMIT_HOSTS) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    void flushQueueLoop();
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = null; void flushQueueLoop(); }, TRAFFIC_COALESCE_DELAY_MS);
}

export function enqueueTrafficIngest(req: TrafficIngestRequest): Promise<TrafficIngestResult> {
  return new Promise<TrafficIngestResult>((resolve, reject) => {
    pendingQueue.push({ req, resolve, reject });
    scheduleFlush();
  });
}
