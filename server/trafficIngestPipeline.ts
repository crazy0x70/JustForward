import * as db from "./db";
import { applyTrafficMultiplier, normalizeTrafficMultiplier } from "../shared/trafficMultiplier";
import type { AgentHostTrafficStat, AgentTrafficStat } from "../shared/agentDtos";
import { DatabaseNotConfiguredError, registerDatabaseCloseHook } from "./dbRuntime";
import { trafficBillingUserLockKey, withKeyedTaskLock } from "./keyedTaskLock";
import {
  recordOperationsSources,
  recordOperationsTrafficMultiHost,
  type SourceObservation,
} from "./repositories/operationsRepository";
import {
  reconcileRuleLimitsWithStrictIds,
  recordRuleQuotaTraffic,
} from "./ruleLimits";
import { refreshUserRuleAgents, resolveEnabledTunnelEntryHostIds } from "./userAgentRefresh";
import { tunnelRuntimeFamily } from "./tunnelRuntimePlan";

const MAX_TRAFFIC_GROUP_COMMIT_HOSTS = 64;
const TRAFFIC_COALESCE_DELAY_MS = 4;

export type TrafficIngestLogSampleFn = (
  key: string,
  label: string,
  bytesIn: number,
  bytesOut: number,
  connections: number,
) => void;

export type TrafficIngestRequest = {
  host: any;
  analyticsEnabled: boolean;
  sourceSamples: SourceObservation[];
  reportedRuleIds: number[];
  sourceStatus: unknown;
  sourceSampledAt: unknown;
  trafficReportId: string;
  trafficReportProducerId: string;
  stats: AgentTrafficStat[];
  hostTraffic: AgentHostTrafficStat | null;
  logSample: TrafficIngestLogSampleFn;
};

export type TrafficIngestResult = {
  duplicate: boolean;
  hasRuleOrSourceWork: boolean;
  acceptedStatCount: number;
  routedAwayStatCount: number;
  ignoredStatCount: number;
  acceptedBytesIn: number;
  acceptedBytesOut: number;
  strictTrafficAccounting: boolean;
};

export type TrafficIngestPipelineStats = {
  batchesCommitted: number;
  requestsCommitted: number;
  coalescedRequests: number;
  maxBatchSizeSeen: number;
  fallbackSplits: number;
};

type QueueItem = {
  req: TrafficIngestRequest;
  resolve: (result: TrafficIngestResult) => void;
  reject: (error: unknown) => void;
};

type ExecutionState = {
  item: QueueItem;
  hasRuleOrSourceWork: boolean;
  ruleIds: number[];
  duplicate: boolean;
  acceptedStatCount: number;
  routedAwayStatCount: number;
  ignoredStatCount: number;
  acceptedBytesIn: number;
  acceptedBytesOut: number;
  strictTrafficAccounting: boolean;
  touchedUserIds: Set<number>;
  candidateLogicalRuleIds: Set<number>;
};

const pendingQueue: QueueItem[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;

const pipelineStats: TrafficIngestPipelineStats = {
  batchesCommitted: 0,
  requestsCommitted: 0,
  coalescedRequests: 0,
  maxBatchSizeSeen: 0,
  fallbackSplits: 0,
};

export function getTrafficIngestPipelineStats(): TrafficIngestPipelineStats {
  return { ...pipelineStats };
}

export function resetTrafficIngestPipelineStats() {
  pipelineStats.batchesCommitted = 0;
  pipelineStats.requestsCommitted = 0;
  pipelineStats.coalescedRequests = 0;
  pipelineStats.maxBatchSizeSeen = 0;
  pipelineStats.fallbackSplits = 0;
}

registerDatabaseCloseHook(() => {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const dropped = pendingQueue.splice(0);
  if (dropped.length > 0) {
    const closedError = new DatabaseNotConfiguredError("Database closed during traffic ingest");
    for (const item of dropped) {
      item.reject(closedError);
    }
  }
});

function isJustForwardTunnel(tunnel: any) {
  return String(tunnel?.mode || "").toLowerCase() === "justforward";
}

function tunnelUsesExtraExitHosts(tunnel: any) {
  return !!tunnel?.loadBalanceEnabled
    && String(tunnel?.loadBalanceStrategy || "").trim().toLowerCase() !== "none";
}

async function withTrafficAccountingUserLocks<T>(userIds: number[], task: () => Promise<T>): Promise<T> {
  const keys = Array.from(new Set(userIds
    .map((id) => Math.floor(Number(id) || 0))
    .filter((id) => id > 0)))
    .sort((left, right) => left - right)
    .map(trafficBillingUserLockKey);
  const run = (index: number): Promise<T> => (index >= keys.length
    ? task()
    : withKeyedTaskLock(keys[index], () => run(index + 1)));
  return run(0);
}

export function trafficAccountingHostIds(
  rule: any,
  tunnel: any | null,
  entryHostIds: Set<number> | undefined,
  extraExitHostIds: Set<number> | undefined,
) {
  if (!tunnel) return new Set([Number(rule.hostId || 0)]);
  const family = tunnelRuntimeFamily(tunnel);
  if (isJustForwardTunnel(tunnel) || family === "gost" || family === "realm") {
    return entryHostIds && entryHostIds.size > 0
      ? new Set(entryHostIds)
      : new Set([Number(tunnel.entryHostId || 0)]);
  }
  const ids = new Set<number>([Number(tunnel.exitHostId || 0)]);
  if (tunnelUsesExtraExitHosts(tunnel)) {
    for (const hostId of extraExitHostIds || []) ids.add(Number(hostId));
  }
  return ids;
}

export function shouldAccountForwardRuleTraffic(rule: any, group: any | null) {
  const groupId = Number(rule?.forwardGroupId || 0);
  const templateId = Number(rule?.forwardGroupRuleId || 0);
  const memberId = Number(rule?.forwardGroupMemberId || 0);
  if (!groupId || !templateId || !memberId) return true;
  if (String(group?.groupMode || "failover") !== "chain") return true;
  const members = [...(group.members || [])]
    .filter((member: any) => !!member.isEnabled)
    .sort((a: any, b: any) => Number(a.priority) - Number(b.priority));
  const firstMember = members[0] as any;
  if (Number(firstMember?.id || 0) !== memberId) return false;
  const firstHostId = Number(firstMember?.hostId || 0);
  if (!firstHostId) return true;
  return Number(rule?.hostId || 0) === firstHostId;
}

function quotaTrafficMultiplierForRule(rule: any, tunnel: any | null, group: any | null) {
  const groupId = Number(rule?.forwardGroupId || 0);
  if (groupId > 0) {
    if (group && ["port", "chain", "failover"].includes(String(group?.groupMode || "failover"))) {
      return normalizeTrafficMultiplier(group?.trafficMultiplier);
    }
  }
  if (tunnel) return normalizeTrafficMultiplier((tunnel as any).trafficMultiplier);
  return 100;
}

function createExecutionState(item: QueueItem): ExecutionState {
  const hasRuleOrSourceWork = item.req.stats.length > 0 || item.req.sourceSamples.length > 0;
  const ruleIds = hasRuleOrSourceWork
    ? Array.from(new Set([
      ...item.req.reportedRuleIds,
      ...item.req.stats.map((stat) => Number(stat.ruleId)),
    ].filter((id) => Number.isFinite(id) && id > 0)))
    : [];
  return {
    item,
    hasRuleOrSourceWork,
    ruleIds,
    duplicate: false,
    acceptedStatCount: 0,
    routedAwayStatCount: 0,
    ignoredStatCount: 0,
    acceptedBytesIn: 0,
    acceptedBytesOut: 0,
    strictTrafficAccounting: false,
    touchedUserIds: new Set<number>(),
    candidateLogicalRuleIds: new Set<number>(),
  };
}

function resetStateForAttempt(state: ExecutionState) {
  state.duplicate = false;
  state.acceptedStatCount = 0;
  state.routedAwayStatCount = 0;
  state.ignoredStatCount = 0;
  state.acceptedBytesIn = 0;
  state.acceptedBytesOut = 0;
  state.strictTrafficAccounting = false;
  state.touchedUserIds.clear();
  state.candidateLogicalRuleIds.clear();
}

function toIngestResult(state: ExecutionState): TrafficIngestResult {
  return {
    duplicate: state.duplicate,
    hasRuleOrSourceWork: state.hasRuleOrSourceWork,
    acceptedStatCount: state.acceptedStatCount,
    routedAwayStatCount: state.routedAwayStatCount,
    ignoredStatCount: state.ignoredStatCount,
    acceptedBytesIn: state.acceptedBytesIn,
    acceptedBytesOut: state.acceptedBytesOut,
    strictTrafficAccounting: state.strictTrafficAccounting,
  };
}

async function executeTrafficBatch(batch: QueueItem[]): Promise<TrafficIngestResult[]> {
  const states = batch.map(createExecutionState);
  const anyRuleOrSourceWork = states.some((state) => state.hasRuleOrSourceWork);

  // Fast path: all items in this coalesced batch are idle host-only reports.
  if (!anyRuleOrSourceWork) {
    await db.withDatabaseTransaction(async () => {
      for (const state of states) {
        resetStateForAttempt(state);
        const { req } = state.item;
        if (req.trafficReportId && !(await db.claimAgentTrafficReport(req.host.id, req.trafficReportId, req.trafficReportProducerId))) {
          state.duplicate = true;
          continue;
        }
        if (req.hostTraffic) {
          await db.recordHostTrafficSample(req.host.id, {
            bytesIn: Number(req.hostTraffic.bytesIn) || 0,
            bytesOut: Number(req.hostTraffic.bytesOut) || 0,
          });
        }
        if (req.analyticsEnabled && req.trafficReportId) {
          await recordOperationsSources(req.host, [], new Map(), new Map(), req.sourceStatus, req.sourceSampledAt);
        }
      }
    }, { retryConflicts: true });
    return states.map(toIngestResult);
  }

  const allPreliminaryRuleIds = Array.from(new Set(states.flatMap((state) => state.ruleIds)));
  const preliminaryTrafficContexts = allPreliminaryRuleIds.length > 0
    ? await db.getForwardRuleTrafficContextsByIds(allPreliminaryRuleIds)
    : [];
  const preliminaryByRuleId = new Map<number, any>(
    (preliminaryTrafficContexts as any[]).map((context) => [Number(context.rule.id), context]),
  );
  const accountingUserIds = (preliminaryTrafficContexts as any[])
    .map((context) => Number(context?.rule?.userId || 0))
    .filter((userId) => userId > 0);

  await withTrafficAccountingUserLocks(accountingUserIds, () => db.withDatabaseTransaction(async () => {
    for (const state of states) {
      resetStateForAttempt(state);
    }

    const activeStates: ExecutionState[] = [];
    for (const state of states) {
      const { req } = state.item;
      if (req.trafficReportId && !(await db.claimAgentTrafficReport(req.host.id, req.trafficReportId, req.trafficReportProducerId))) {
        state.duplicate = true;
        continue;
      }
      if (req.hostTraffic) {
        await db.recordHostTrafficSample(req.host.id, {
          bytesIn: Number(req.hostTraffic.bytesIn) || 0,
          bytesOut: Number(req.hostTraffic.bytesOut) || 0,
        });
      }
      activeStates.push(state);
    }

    const ruleStates = activeStates.filter((state) => state.hasRuleOrSourceWork);
    const activeRuleIds = Array.from(new Set(ruleStates.flatMap((state) => state.ruleIds)));

    const contextsByRuleId = new Map<number, any>();
    const entryHostsByTunnelId = new Map<number, Set<number>>();
    const extraExitHostsByTunnelId = new Map<number, Set<number>>();

    if (activeRuleIds.length > 0) {
      const trafficContexts = await db.getForwardRuleTrafficContextsByIds(activeRuleIds);
      const tunnelContextsById = new Map<number, any>();
      for (const context of trafficContexts as any[]) {
        contextsByRuleId.set(Number(context.rule.id), context);
        const tunnelId = Number(context?.tunnel?.id || 0);
        if (tunnelId > 0 && !tunnelContextsById.has(tunnelId)) {
          tunnelContextsById.set(tunnelId, context.tunnel);
        }
      }
      const tunnelContexts = Array.from(tunnelContextsById.values());
      const tunnelIds = Array.from(tunnelContextsById.keys());
      const [entryHostIdPairs, tunnelExitNodes] = await Promise.all([
        Promise.all(tunnelContexts.map(async (tunnel) => [Number(tunnel.id), await resolveEnabledTunnelEntryHostIds(tunnel)] as const)),
        tunnelIds.length > 0
          ? db.getTunnelExitNodesByTunnelIds(tunnelIds)
          : Promise.resolve([]),
      ]);
      for (const [tunnelId, hostIds] of entryHostIdPairs) {
        entryHostsByTunnelId.set(tunnelId, hostIds);
      }
      for (const node of tunnelExitNodes as any[]) {
        const tunnelId = Number(node?.tunnelId || 0);
        const hostId = Number(node?.hostId || 0);
        if (tunnelId <= 0 || hostId <= 0 || node?.isEnabled === false) continue;
        const hosts = extraExitHostsByTunnelId.get(tunnelId) || new Set<number>();
        hosts.add(hostId);
        extraExitHostsByTunnelId.set(tunnelId, hosts);
      }
    }

    const mergedQuotaTrafficByUser = new Map<number, number>();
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
        const ctx = contextsByRuleId.get(ruleId) || preliminaryByRuleId.get(ruleId);
        if (!ctx?.rule) continue;
        const r = ctx.rule;
        if (Number(r.forwardGroupRuleId) > 0 || Number(r.trafficLimit) > 0 || r.expiresAt || r.ruleLimitReason) {
          state.candidateLogicalRuleIds.add(Number(r.forwardGroupRuleId || r.id));
        }
      }

      for (const stat of req.stats) {
        const bytesIn = Number(stat.bytesIn) || 0;
        const bytesOut = Number(stat.bytesOut) || 0;
        const context = contextsByRuleId.get(Number(stat.ruleId)) as any;
        if (!context) {
          state.ignoredStatCount += 1;
          continue;
        }
        const { rule, tunnel, group } = context;
        if ((rule as any).pendingDelete || !(rule as any).isEnabled) {
          state.ignoredStatCount += 1;
          continue;
        }
        if (!shouldAccountForwardRuleTraffic(rule, group)) {
          state.ignoredStatCount += 1;
          continue;
        }
        const tunnelId = Number((rule as any).tunnelId || 0);
        const accountingHostIds = trafficAccountingHostIds(
          rule,
          tunnel,
          entryHostsByTunnelId.get(Number(tunnel?.id || tunnelId)),
          extraExitHostsByTunnelId.get(Number(tunnel?.id || tunnelId)),
        );
        if (!accountingHostIds.has(Number(req.host.id))) {
          state.routedAwayStatCount += 1;
          const ruleBytes = bytesIn + bytesOut;
          if (ruleBytes > 0 && tunnel && !isJustForwardTunnel(tunnel)) {
            req.logSample(
              `tunnel:${req.host.id}:${tunnelId}:${rule.id}`,
              `[TunnelTraffic] host=${req.host.id} tunnel=${tunnelId} rule=${rule.id}`,
              bytesIn,
              bytesOut,
              stat.connections || 0,
            );
          }
          continue;
        }
        const statRow = {
          ruleId: stat.ruleId,
          hostId: req.host.id,
          bytesIn,
          bytesOut,
          connections: stat.connections || 0,
        };
        const userId = Number(rule.userId);
        mergedTrafficBatch.push({ stat: statRow, userId });
        mergedOpsEntries.push({ stat: statRow, userId, host: req.host });
        state.acceptedStatCount += 1;
        state.acceptedBytesIn += bytesIn;
        state.acceptedBytesOut += bytesOut;
        const ruleBytes = bytesIn + bytesOut;
        if (ruleBytes > 0) {
          req.logSample(
            `rule:${req.host.id}:${rule.id}`,
            `[Traffic] host=${req.host.id} rule=${rule.id}`,
            bytesIn,
            bytesOut,
            stat.connections || 0,
          );
          const quotaBytes = applyTrafficMultiplier(ruleBytes, quotaTrafficMultiplierForRule(rule, tunnel, group));
          if (quotaBytes > 0) {
            state.touchedUserIds.add(userId);
            mergedQuotaTrafficByUser.set(userId, (mergedQuotaTrafficByUser.get(userId) || 0) + quotaBytes);
          }
        }
      }
    }

    if (mergedTrafficBatch.length > 0) {
      await db.insertTrafficStatsBatch(mergedTrafficBatch);
      await recordOperationsTrafficMultiHost(mergedOpsEntries, contextsByRuleId);
      await recordRuleQuotaTraffic(mergedTrafficBatch, contextsByRuleId);
    }

    for (const state of ruleStates) {
      const { req } = state.item;
      if (req.analyticsEnabled && req.trafficReportId) {
        await recordOperationsSources(
          req.host,
          req.sourceSamples,
          contextsByRuleId,
          entryHostsByTunnelId,
          req.sourceStatus,
          req.sourceSampledAt,
        );
      }
    }

    if (mergedQuotaTrafficByUser.size > 0) {
      const quotaUsers = await db.addUsersTrafficBatch(mergedQuotaTrafficByUser);
      const strictUserIds = new Set<number>();
      for (const user of quotaUsers) {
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
          for (const uid of state.touchedUserIds) {
            if (strictUserIds.has(uid)) {
              state.strictTrafficAccounting = true;
              break;
            }
          }
        }
      }
    }
  }, { retryConflicts: true }));

  // Post-commit rule limit reconciliation across all non-duplicate items in one pass.
  const allCandidateLogicalIds = new Set<number>();
  for (const state of states) {
    if (state.duplicate || !state.hasRuleOrSourceWork) continue;
    for (const id of state.candidateLogicalRuleIds) {
      allCandidateLogicalIds.add(id);
    }
  }
  if (allCandidateLogicalIds.size > 0) {
    const strictRuleIds = await reconcileRuleLimitsWithStrictIds(Array.from(allCandidateLogicalIds));
    if (strictRuleIds.size > 0) {
      for (const state of states) {
        if (state.duplicate || !state.hasRuleOrSourceWork) continue;
        for (const id of state.candidateLogicalRuleIds) {
          if (strictRuleIds.has(id)) {
            state.strictTrafficAccounting = true;
            break;
          }
        }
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
    if (hostId > 0 && seenHostIds.has(hostId)) {
      deferred.push(next);
      continue;
    }
    if (hostId > 0) seenHostIds.add(hostId);
    batch.push(next);
  }
  if (deferred.length > 0) {
    pendingQueue.unshift(...deferred);
  }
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
        if (batch.length > 1) {
          pipelineStats.coalescedRequests += batch.length;
        }
        if (batch.length > pipelineStats.maxBatchSizeSeen) {
          pipelineStats.maxBatchSizeSeen = batch.length;
        }
        for (let i = 0; i < batch.length; i += 1) {
          batch[i].resolve(results[i]);
        }
      } catch (batchError) {
        if (batch.length === 1) {
          batch[0].reject(batchError);
        } else {
          // Fault-isolation fallback: a rolled-back multi-host batch never fails healthy sibling hosts.
          pipelineStats.fallbackSplits += 1;
          for (const single of batch) {
            try {
              const [result] = await executeTrafficBatch([single]);
              pipelineStats.batchesCommitted += 1;
              pipelineStats.requestsCommitted += 1;
              single.resolve(result);
            } catch (singleError) {
              single.reject(singleError);
            }
          }
        }
      }
    }
  } finally {
    flushing = false;
    if (pendingQueue.length > 0) {
      scheduleFlush();
    }
  }
}

function scheduleFlush() {
  if (flushing) return;
  if (pendingQueue.length >= MAX_TRAFFIC_GROUP_COMMIT_HOSTS) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    void flushQueueLoop();
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushQueueLoop();
  }, TRAFFIC_COALESCE_DELAY_MS);
}

export function enqueueTrafficIngest(req: TrafficIngestRequest): Promise<TrafficIngestResult> {
  return new Promise<TrafficIngestResult>((resolve, reject) => {
    pendingQueue.push({ req, resolve, reject });
    scheduleFlush();
  });
}
