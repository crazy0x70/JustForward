import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import {
  InsertTrafficStat,
  forwardRules,
  forwardGroups,
  forwardGroupMembers,
  tunnels,
  tcpingStats, InsertTcpingStat,
  tunnelLatencyStats, InsertTunnelLatencyStat,
  forwardGroupLatencyStats, InsertForwardGroupLatencyStat,
} from "../../drizzle/schema";
import { afterDatabaseCommit, executeRaw, getDb, getDatabaseKind, nowDate, queryRaw, rawAffectedRows, registerDatabaseCloseHook, withDatabaseTransaction } from "../dbRuntime";
import { boolLiteral, bucketExpression, limitOffset, quoteIdentifier } from "../dbCompat";
import { clampPositiveInt, epochSeconds, inChunks, rowBool, rowDate, sqlBool, sqlPlaceholders, uniquePositiveIds } from "./repositoryUtils";
import { getSetting, setSetting } from "./settingsRepository";
import { notifyTunnelLatencyRefresh } from "../tunnelLatencyRefresh";
import { normalizeAgentProbeCounts } from "../../shared/agentDtos";
import { getProbeCounterStatistics } from "./probeCounterRepository";
import { SELF_TEST_MAX_LIFETIME_SECONDS } from "../selfTestTiming";
import { LATENCY_HISTORY_HOURS } from "../../shared/latencyHistory";
import { deleteExpiredHistoryRows } from "./historyRetention";
import { mapLatencyChartBucket, queryLatencyChartBuckets, queryLatestHistoryRows } from "./latencyHistoryRepository";
import { scopedTrafficSource } from "./trafficQueryScope";
import { dashboardSummaries } from "../backgroundSummaryCache";
import { billingStartOfCalendarDay } from "../../shared/billingTime";
import { writeMysqlTrafficCounters } from "../mysqlTrafficCounters";
import { nonNegativeCounter } from "./hostMetricsRepository";

const TRAFFIC_BUCKET_MINUTES = 30;
const TRAFFIC_BUCKET_SECONDS = TRAFFIC_BUCKET_MINUTES * 60;
const TRAFFIC_BUCKET_RETENTION_HOURS = 72;
const LEGACY_TRAFFIC_REPORT_RETENTION_HOURS = 7 * 24;
const TRAFFIC_BUCKET_BACKFILL_MARKER = "v3";
const TRAFFIC_BUCKET_BACKFILL_SETTING = "trafficStatBucketsBackfilled";
const USER_TRAFFIC_COUNTER_BACKFILL_SETTING = "user-traffic-counters-v2";
const USER_TRAFFIC_COUNTER_BACKFILL_MARKER = "v2";
const TRAFFIC_WRITE_BATCH_ROWS = 64;
const warnedTrafficKeys = new Set<string>();
let trafficBucketsReadyState: boolean | null = null;

registerDatabaseCloseHook(() => { trafficBucketsReadyState = null; });

export {
  insertHostMetric,
  cleanOldHostMetrics,
  getLatestHostMetrics,
  getLatestHostMetricRows,
  getLatestHostMetricSnapshots,
  summarizeHostInstantTraffic,
  type HostTrafficMeasureMode,
  allocateHostTrafficCorrection,
  recordHostTrafficSample,
  getHostTraffic,
  getHostTrafficSummary,
  resetHostTraffic,
  correctHostTraffic,
} from "./hostMetricsRepository";

const numeric = (value: unknown) => Number(value) || 0;
const trafficBucketFor = (seconds: number, bucketSeconds: number) => Math.floor(seconds / bucketSeconds) * bucketSeconds;
const bucketStartFor = (seconds: number) => trafficBucketFor(seconds, TRAFFIC_BUCKET_SECONDS);
const bucketExprSql = (alias: string, bucketSec: number) => bucketExpression(alias, "recordedAt", bucketSec);
const retentionCutoffSeconds = (retainHours: number) => Math.floor((Date.now() - Math.max(1, Math.floor(Number(retainHours) || 0)) * 3_600_000) / 1000);
const canUseTrafficBuckets = (since?: Date) => !!since && epochSeconds(since) >= retentionCutoffSeconds(TRAFFIC_BUCKET_RETENTION_HOURS);
const mappedProbeCounts = (row: { isTimeout?: unknown; probeCount?: unknown; probeSuccesses?: unknown }) =>
  normalizeAgentProbeCounts({ ...row, isTimeout: rowBool(row.isTimeout) });

function withProbeCounts<T extends { isTimeout?: unknown; probeCount?: unknown; probeSuccesses?: unknown }>(stat: T) {
  const probeCounts = normalizeAgentProbeCounts(stat, { legacyZeroAsSuccess: false });
  return { ...stat, ...probeCounts, isTimeout: probeCounts.probeSuccesses <= 0 };
}

function managedParentRuleJoin(childAlias: string, parentAlias = "parent") {
  const q = quoteIdentifier;
  return `LEFT JOIN ${q("forward_rules")} ${parentAlias}
          ON ${parentAlias}.${q("id")} = ${childAlias}.${q("forwardGroupRuleId")}
         AND ${parentAlias}.${q("forwardGroupId")} = ${childAlias}.${q("forwardGroupId")}
         AND ${parentAlias}.${q("isForwardGroupTemplate")} = ${boolLiteral(true)}`;
}

function warnTrafficOnce(key: string, label: string, error: unknown, context?: { ruleId?: number; hostId?: number; userId?: number }) {
  if (warnedTrafficKeys.has(key)) return;
  warnedTrafficKeys.add(key);
  const details = [context?.ruleId ? `rule=${context.ruleId}` : "", context?.hostId ? `host=${context.hostId}` : "", context?.userId ? `user=${context.userId}` : ""].filter(Boolean).join(" ");
  console.warn(`${label} failed${details ? ` ${details}` : ""}; report will retry:`, error instanceof Error ? error.message : String(error));
}

// ==================== Traffic Stats Queries ====================

export type TrafficStatBatchItem = { stat: InsertTrafficStat; userId: number };

async function executeBulkRows(tableName: string, columns: string[], rows: any[][], suffix = "") {
  if (rows.length === 0) return;
  const q = quoteIdentifier;
  const rowPlaceholder = `(${sqlPlaceholders(columns.length)})`;
  for (const batch of inChunks(rows, TRAFFIC_WRITE_BATCH_ROWS)) {
    await executeRaw(
      `INSERT INTO ${q(tableName)} (${columns.map(q).join(", ")}) VALUES ${batch.map(() => rowPlaceholder).join(", ")}${suffix}`,
      batch.flat(),
    );
  }
}

async function upsertCountersBatch(spec: {
  table: string; columns: string[]; keys: string[]; add: string[]; replace: string[]; rows: any[][];
}) {
  if (spec.rows.length === 0) return;
  const kind = getDatabaseKind();
  if (kind === "mysql") {
    await writeMysqlTrafficCounters(spec, { query: queryRaw, execute: executeRaw });
    return;
  }
  const q = quoteIdentifier;
  const excluded = kind === "postgresql" ? "EXCLUDED" : "excluded";
  const current = (col: string) => (kind === "postgresql" ? `${q(spec.table)}.${q(col)}` : q(col));
  const assignments = [
    ...spec.replace.map((col) => `${q(col)} = ${excluded}.${q(col)}`),
    ...spec.add.map((col) => `${q(col)} = ${current(col)} + ${excluded}.${q(col)}`),
  ];
  await executeBulkRows(spec.table, spec.columns, spec.rows, ` ON CONFLICT (${spec.keys.map(q).join(", ")}) DO UPDATE SET ${assignments.join(", ")}`);
}

type AggregatedTrafficRow = {
  ruleId: number; hostId: number; userId: number;
  bytesIn: number; bytesOut: number; connections: number; recordedAt: Date;
};

function aggregateTrafficBatch(items: TrafficStatBatchItem[]) {
  const rawRows: AggregatedTrafficRow[] = [];
  const countersByRuleHost = new Map<string, AggregatedTrafficRow>();
  const now = nowDate();
  for (const item of items) {
    const ruleId = Math.floor(Number(item.stat.ruleId || 0));
    const hostId = Math.floor(Number(item.stat.hostId || 0));
    if (ruleId <= 0 || hostId <= 0) continue;
    const row: AggregatedTrafficRow = {
      ruleId, hostId,
      userId: Math.max(0, Math.floor(Number(item.userId || 0))),
      bytesIn: nonNegativeCounter(item.stat.bytesIn),
      bytesOut: nonNegativeCounter(item.stat.bytesOut),
      connections: Math.max(0, Math.floor(numeric(item.stat.connections))),
      recordedAt: item.stat.recordedAt instanceof Date ? item.stat.recordedAt : now,
    };
    rawRows.push(row);
    if (row.userId <= 0 || (row.bytesIn <= 0 && row.bytesOut <= 0 && row.connections <= 0)) continue;
    const key = `${row.ruleId}:${row.hostId}`;
    const agg = countersByRuleHost.get(key);
    if (agg) {
      agg.userId = row.userId; agg.bytesIn += row.bytesIn; agg.bytesOut += row.bytesOut; agg.connections += row.connections;
      if (row.recordedAt > agg.recordedAt) agg.recordedAt = row.recordedAt;
    } else {
      countersByRuleHost.set(key, { ...row });
    }
  }
  return { rawRows, counterRows: Array.from(countersByRuleHost.values()) };
}

async function upsertTrafficAggregates(rows: AggregatedTrafficRow[]) {
  if (rows.length === 0) return;
  const nowSec = epochSeconds(nowDate());
  const byUser = new Map<number, { userId: number; bytesIn: number; bytesOut: number; connections: number }>();
  const byBucket = new Map<string, AggregatedTrafficRow & { bucketStart: number }>();
  for (const row of rows) {
    const u = byUser.get(row.userId) || { userId: row.userId, bytesIn: 0, bytesOut: 0, connections: 0 };
    u.bytesIn += row.bytesIn; u.bytesOut += row.bytesOut; u.connections += row.connections;
    byUser.set(row.userId, u);
    const bucketStart = bucketStartFor(epochSeconds(row.recordedAt));
    const bKey = `${bucketStart}:${row.ruleId}:${row.hostId}`;
    const b = byBucket.get(bKey);
    if (b) { b.userId = row.userId; b.bytesIn += row.bytesIn; b.bytesOut += row.bytesOut; b.connections += row.connections; }
    else byBucket.set(bKey, { ...row, bucketStart });
  }
  const first = rows[0];
  try {
    const userValues = Array.from(byUser.values()).sort((a, b) => a.userId - b.userId);
    await upsertCountersBatch({
      table: "user_traffic_counters",
      columns: ["userId", "bytesIn", "bytesOut", "connections", "createdAt", "updatedAt"],
      keys: ["userId"], add: ["bytesIn", "bytesOut", "connections"], replace: ["updatedAt"],
      rows: userValues.map((r) => [r.userId, r.bytesIn, r.bytesOut, r.connections, nowSec, nowSec]),
    });
    await upsertCountersBatch({
      table: "forward_rule_traffic_counters",
      columns: ["ruleId", "hostId", "userId", "bytesIn", "bytesOut", "connections", "createdAt", "updatedAt"],
      keys: ["ruleId", "hostId"], add: ["bytesIn", "bytesOut", "connections"], replace: ["userId", "updatedAt"],
      rows: rows.map((r) => [r.ruleId, r.hostId, r.userId, r.bytesIn, r.bytesOut, r.connections, nowSec, nowSec]),
    });
  } catch (error) {
    warnTrafficOnce("user-counter", "[TrafficCounter] User counter update", error, { ruleId: first?.ruleId, userId: first?.userId });
    throw error;
  }
  try {
    await upsertCountersBatch({
      table: "traffic_stat_buckets",
      columns: ["bucketStart", "bucketMinutes", "userId", "ruleId", "hostId", "bytesIn", "bytesOut", "connections", "updatedAt"],
      keys: ["bucketStart", "bucketMinutes", "ruleId", "hostId"], add: ["bytesIn", "bytesOut", "connections"], replace: ["userId", "updatedAt"],
      rows: Array.from(byBucket.values()).map((r) => [r.bucketStart, TRAFFIC_BUCKET_MINUTES, r.userId, r.ruleId, r.hostId, r.bytesIn, r.bytesOut, r.connections, nowSec]),
    });
  } catch (error) {
    warnTrafficOnce("traffic-bucket", "[TrafficSummary] Bucket update", error, { ruleId: first?.ruleId, hostId: first?.hostId, userId: first?.userId });
    throw error;
  }
}

export async function insertTrafficStatsBatch(items: TrafficStatBatchItem[]) {
  if (!await getDb() || items.length === 0) return { samples: 0, counters: 0, users: 0 };
  const { rawRows, counterRows } = aggregateTrafficBatch(items);
  if (rawRows.length === 0) return { samples: 0, counters: 0, users: 0 };
  await executeBulkRows("traffic_stats", ["ruleId", "hostId", "bytesIn", "bytesOut", "connections", "recordedAt"],
    rawRows.map((row) => [row.ruleId, row.hostId, row.bytesIn, row.bytesOut, row.connections, row.recordedAt]));
  await upsertTrafficAggregates(counterRows);
  return { samples: rawRows.length, counters: counterRows.length, users: new Set(counterRows.map((row) => row.userId)).size };
}

/** Claim a traffic report once per producer so network retries cannot bill it twice. */
export async function claimAgentTrafficReport(hostId: number, reportId: string, producerId = "") {
  const id = Math.floor(Number(hostId) || 0);
  const key = String(reportId || "").trim().slice(0, 128);
  const producer = String(producerId || "").trim().slice(0, 128);
  if (id <= 0 || !key) return true;
  const q = quoteIdentifier;
  const nowSec = epochSeconds(nowDate());
  const isMysql = getDatabaseKind() === "mysql";
  if (!producer) {
    const legacySql = isMysql
      ? `INSERT IGNORE INTO ${q("agent_traffic_reports")} (${q("hostId")}, ${q("reportId")}, ${q("receivedAt")}) VALUES (?, ?, ?)`
      : `INSERT INTO ${q("agent_traffic_reports")} (${q("hostId")}, ${q("reportId")}, ${q("receivedAt")}) VALUES (?, ?, ?) ON CONFLICT (${q("hostId")}, ${q("reportId")}) DO NOTHING`;
    const inserted = rawAffectedRows(await executeRaw(legacySql, [id, key, nowSec])) > 0;
    if (!inserted) {
      await executeRaw(`UPDATE ${q("agent_traffic_reports")} SET ${q("receivedAt")} = ? WHERE ${q("hostId")} = ? AND ${q("reportId")} = ?`, [nowSec, id, key]);
    }
    return inserted;
  }
  const insertSql = isMysql
    ? `INSERT IGNORE INTO ${q("agent_traffic_reports")} (${q("hostId")}, ${q("producerId")}, ${q("reportId")}, ${q("receivedAt")}) VALUES (?, ?, ?, ?)`
    : `INSERT INTO ${q("agent_traffic_reports")} (${q("hostId")}, ${q("producerId")}, ${q("reportId")}, ${q("receivedAt")}) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`;
  if (rawAffectedRows(await executeRaw(insertSql, [id, producer, key, nowSec])) > 0) return true;
  const updated = await executeRaw(
    `UPDATE ${q("agent_traffic_reports")} SET ${q("reportId")} = ?, ${q("receivedAt")} = ? WHERE ${q("hostId")} = ? AND ${q("producerId")} = ? AND ${q("reportId")} <> ?`,
    [key, nowSec, id, producer, key],
  );
  if (rawAffectedRows(updated) > 0) return true;
  await executeRaw(
    `UPDATE ${q("agent_traffic_reports")} SET ${q("receivedAt")} = ? WHERE ${q("hostId")} = ? AND ${q("producerId")} = ? AND ${q("reportId")} = ?`,
    [nowSec, id, producer, key],
  );
  return false;
}

export async function cleanOldTrafficStats(retainHours: number = 72) {
  if (!await getDb()) return;
  await deleteExpiredHistoryRows("agent_traffic_reports", "receivedAt", retentionCutoffSeconds(Math.max(retainHours, LEGACY_TRAFFIC_REPORT_RETENTION_HOURS)), {
    whereSql: `${quoteIdentifier("producerId")} IS NULL`,
  }).catch(() => undefined);
  await deleteExpiredHistoryRows("traffic_stats", "recordedAt", retentionCutoffSeconds(retainHours));
}

async function tableRowCount(tableName: string) {
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(`SELECT COUNT(*) AS ${q("count")} FROM ${q(tableName)}`).catch(() => []);
  return Number(rows[0]?.count || 0);
}

async function getCounterUserIdsForRuleIds(ruleIds: number[]) {
  const ids = uniquePositiveIds(ruleIds);
  const result = new Set<number>();
  const q = quoteIdentifier;
  for (const batch of inChunks(ids, 500)) {
    const rows = await queryRaw<any>(
      `SELECT DISTINCT ${q("userId")} FROM ${q("forward_rule_traffic_counters")} WHERE ${q("ruleId")} IN (${sqlPlaceholders(batch.length)})`,
      batch,
    ).catch(() => []);
    for (const uid of uniquePositiveIds((rows as any[]).map((r) => r.userId))) result.add(uid);
  }
  return Array.from(result);
}

export async function rebuildUserTrafficCountersFromRuleCounters(userIds?: number[]) {
  const ids = uniquePositiveIds(userIds);
  if (userIds !== undefined && ids.length === 0) return 0;
  const q = quoteIdentifier;
  const nowSec = epochSeconds(nowDate());
  if (ids.length > 0) {
    let inserted = 0;
    for (const batch of inChunks(ids, 400)) {
      const where = `WHERE ${q("userId")} IN (${sqlPlaceholders(batch.length)})`;
      await executeRaw(`DELETE FROM ${q("user_traffic_counters")} ${where}`, batch);
      const result = await executeRaw(
        `INSERT INTO ${q("user_traffic_counters")}
           (${q("userId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("createdAt")}, ${q("updatedAt")})
         SELECT ${q("userId")}, COALESCE(SUM(${q("bytesIn")}), 0), COALESCE(SUM(${q("bytesOut")}), 0), COALESCE(SUM(${q("connections")}), 0), ?, ?
           FROM ${q("forward_rule_traffic_counters")} ${where} GROUP BY ${q("userId")}`,
        [nowSec, nowSec, ...batch],
      );
      inserted += rawAffectedRows(result);
    }
    return inserted;
  }
  await executeRaw(`DELETE FROM ${q("user_traffic_counters")}`);
  const result = await executeRaw(
    `INSERT INTO ${q("user_traffic_counters")}
       (${q("userId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("createdAt")}, ${q("updatedAt")})
     SELECT ${q("userId")}, COALESCE(SUM(${q("bytesIn")}), 0), COALESCE(SUM(${q("bytesOut")}), 0), COALESCE(SUM(${q("connections")}), 0), ?, ?
       FROM ${q("forward_rule_traffic_counters")} GROUP BY ${q("userId")}`,
    [nowSec, nowSec],
  );
  return rawAffectedRows(result);
}

async function repairTrafficCounterOwnership() {
  const db = await getDb();
  if (!db) return { counterRows: 0, bucketRows: 0 };
  const ruleRows = await db.select({
    id: forwardRules.id, userId: forwardRules.userId, groupId: forwardRules.forwardGroupId,
    parentRuleId: forwardRules.forwardGroupRuleId, isTemplate: forwardRules.isForwardGroupTemplate,
  }).from(forwardRules) as any[];
  const ruleById = new Map<number, { userId: number; groupId: number; isTemplate: boolean }>();
  for (const row of ruleRows) {
    const id = Number(row.id || 0), userId = Number(row.userId || 0);
    if (id > 0 && userId > 0) ruleById.set(id, { userId, groupId: Number(row.groupId || 0), isTemplate: rowBool(row.isTemplate) });
  }
  const ruleIdsByOwner = new Map<number, number[]>();
  for (const row of ruleRows) {
    const ruleId = Number(row.id || 0), groupId = Number(row.groupId || 0);
    const parent = ruleById.get(Number(row.parentRuleId || 0));
    const ownerId = parent?.isTemplate && parent.groupId > 0 && parent.groupId === groupId ? parent.userId : Number(row.userId || 0);
    if (ruleId <= 0 || ownerId <= 0) continue;
    const list = ruleIdsByOwner.get(ownerId);
    if (list) list.push(ruleId); else ruleIdsByOwner.set(ownerId, [ruleId]);
  }
  const q = quoteIdentifier;
  let counterRows = 0, bucketRows = 0;
  for (const [ownerId, ruleIds] of ruleIdsByOwner) {
    for (const batch of inChunks(ruleIds, 500)) {
      const ph = sqlPlaceholders(batch.length);
      const params = [ownerId, ...batch, ownerId];
      counterRows += rawAffectedRows(await executeRaw(`UPDATE ${q("forward_rule_traffic_counters")} SET ${q("userId")} = ? WHERE ${q("ruleId")} IN (${ph}) AND ${q("userId")} <> ?`, params));
      bucketRows += rawAffectedRows(await executeRaw(`UPDATE ${q("traffic_stat_buckets")} SET ${q("userId")} = ? WHERE ${q("ruleId")} IN (${ph}) AND ${q("userId")} <> ?`, params));
    }
  }
  return { counterRows, bucketRows };
}

export async function getTrafficStats(ruleId: number, limit = 60) {
  if (!await getDb()) return [];
  const rule = await getRuleWithCreatedAt(ruleId);
  const { queryRuleIds, parentByChildRuleId } = await expandTrafficQueryRuleIds([ruleId]);
  const effectiveRuleIds = queryRuleIds.length > 0 ? queryRuleIds : [ruleId];
  const q = quoteIdentifier;
  const conditions = [`${q("ruleId")} IN (${sqlPlaceholders(effectiveRuleIds.length)})`];
  const params: any[] = [...effectiveRuleIds];
  if (rule?.createdAt) { conditions.push(`${q("recordedAt")} >= ?`); params.push(epochSeconds(rule.createdAt)); }
  const limitSql = limitOffset(clampPositiveInt(limit, 60, 500));
  const rows = await queryRaw<any>(
    `SELECT ${q("id")}, ${q("ruleId")}, ${q("hostId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("recordedAt")}
       FROM ${q("traffic_stats")} WHERE ${conditions.join(" AND ")} ORDER BY ${q("recordedAt")} DESC ${limitSql.sql}`,
    [...params, ...limitSql.params],
  );
  return rows.map((row) => ({ ...row, ruleId: parentByChildRuleId.get(Number(row.ruleId)) || Number(row.ruleId), recordedAt: rowDate(row.recordedAt) }));
}

export async function resetRuleTrafficStats(ruleIds: number[]) {
  const empty = { requestedRuleIds: [] as number[], clearedRuleIds: [] as number[], deletedStats: 0, deletedBuckets: 0, deletedCounters: 0, deletedTcping: 0, deletedForwardTests: 0, deletedGroupLatency: 0 };
  const requestedRuleIds = uniquePositiveIds(ruleIds);
  if (!await getDb() || requestedRuleIds.length === 0) return empty;
  const { queryRuleIds } = await expandTrafficQueryRuleIds(requestedRuleIds);
  const clearedRuleIds = queryRuleIds.length > 0 ? queryRuleIds : requestedRuleIds;
  const q = quoteIdentifier;
  const affectedCounterUserIds = await getCounterUserIdsForRuleIds(clearedRuleIds);
  let deletedStats = 0, deletedBuckets = 0, deletedCounters = 0, deletedTcping = 0, deletedForwardTests = 0, deletedGroupLatency = 0;
  for (const batch of inChunks(clearedRuleIds, 500)) {
    const ph = sqlPlaceholders(batch.length);
    const del = (table: string) => executeRaw(`DELETE FROM ${q(table)} WHERE ${q("ruleId")} IN (${ph})`, batch).then(rawAffectedRows);
    deletedStats += await del("traffic_stats");
    deletedBuckets += await del("traffic_stat_buckets");
    deletedCounters += await del("forward_rule_traffic_counters");
    await del("resource_traffic_baselines");
    deletedTcping += await del("tcping_stats");
    deletedForwardTests += await del("forward_tests");
  }
  if (affectedCounterUserIds.length > 0) {
    await rebuildUserTrafficCountersFromRuleCounters(affectedCounterUserIds).catch((error) => {
      console.warn("[TrafficCounter] User counter rebuild after rule reset skipped:", error instanceof Error ? error.message : String(error));
    });
  }
  const forwardGroupIdSet = new Set<number>();
  for (const batch of inChunks(clearedRuleIds, 400)) {
    const groupRows = await queryRaw<any>(
      `SELECT DISTINCT ${q("forwardGroupId")} AS ${q("forwardGroupId")} FROM ${q("forward_rules")} WHERE ${q("id")} IN (${sqlPlaceholders(batch.length)}) AND ${q("forwardGroupId")} IS NOT NULL`,
      batch,
    );
    for (const gid of uniquePositiveIds(groupRows.map((r) => r.forwardGroupId))) forwardGroupIdSet.add(gid);
  }
  for (const batch of inChunks(Array.from(forwardGroupIdSet), 500)) {
    deletedGroupLatency += rawAffectedRows(await executeRaw(
      `DELETE FROM ${q("forward_group_latency_stats")} WHERE ${q("groupId")} IN (${sqlPlaceholders(batch.length)})`,
      batch,
    ));
  }
  await afterDatabaseCommit(() => dashboardSummaries.clear(affectedCounterUserIds));
  return { requestedRuleIds, clearedRuleIds, deletedStats, deletedBuckets, deletedCounters, deletedTcping, deletedForwardTests, deletedGroupLatency };
}

async function getRuleWithCreatedAt(ruleId: number): Promise<{ id: number; createdAt: Date } | null> {
  const db = await getDb();
  if (!db) return null;
  const row = (await db.select({ id: forwardRules.id, createdAt: forwardRules.createdAt }).from(forwardRules).where(eq(forwardRules.id, ruleId)).limit(1))[0] as any;
  return row ? { id: Number(row.id), createdAt: row.createdAt } : null;
}

async function trafficBucketsReady() {
  if (trafficBucketsReadyState === null) {
    trafficBucketsReadyState = (await getSetting(TRAFFIC_BUCKET_BACKFILL_SETTING).catch(() => null)) === TRAFFIC_BUCKET_BACKFILL_MARKER;
  }
  return trafficBucketsReadyState;
}

export async function cleanOldTrafficStatBuckets(retainHours: number = 72) {
  if (!await getDb()) return;
  await deleteExpiredHistoryRows("traffic_stat_buckets", "bucketStart", Math.max(0, retentionCutoffSeconds(retainHours) - TRAFFIC_BUCKET_SECONDS), {
    whereSql: `${quoteIdentifier("bucketMinutes")} = ?`,
    whereParams: [TRAFFIC_BUCKET_MINUTES],
  });
}

export async function ensureTrafficStatBucketsBackfilled(options: { force?: boolean; preserveExisting?: boolean; logger?: Pick<typeof console, "info" | "warn"> } = {}) {
  const logger = options.logger ?? console;
  if (!await getDb()) return { skipped: true, rows: 0 };
  if (options.preserveExisting) {
    const existingRows = await tableRowCount("traffic_stat_buckets");
    if (existingRows > 0) {
      await setSetting(TRAFFIC_BUCKET_BACKFILL_SETTING, TRAFFIC_BUCKET_BACKFILL_MARKER);
      await setSetting("trafficStatBucketsBackfilledAt", String(epochSeconds(nowDate())));
      trafficBucketsReadyState = true;
      logger.info?.(`[TrafficSummary] Imported buckets preserved rows=${existingRows}`);
      return { skipped: true, rows: existingRows };
    }
  }
  if (!options.force && (await getSetting(TRAFFIC_BUCKET_BACKFILL_SETTING).catch(() => null)) === TRAFFIC_BUCKET_BACKFILL_MARKER) {
    trafficBucketsReadyState = true;
    logger.info?.(`[TrafficSummary] Bucket backfill already completed marker=${TRAFFIC_BUCKET_BACKFILL_MARKER}; skipping`);
    return { skipped: true, rows: 0 };
  }
  const startedAt = Date.now();
  const q = quoteIdentifier;
  const bucketSql = bucketExprSql("ts", TRAFFIC_BUCKET_SECONDS);
  const rows = await withDatabaseTransaction(async () => {
    await executeRaw(`DELETE FROM ${q("traffic_stat_buckets")}`);
    const result = await executeRaw(
      `INSERT INTO ${q("traffic_stat_buckets")}
         (${q("bucketStart")}, ${q("bucketMinutes")}, ${q("userId")}, ${q("ruleId")}, ${q("hostId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("updatedAt")})
       SELECT ${bucketSql}, ?, COALESCE(parent.${q("userId")}, fr.${q("userId")}), ts.${q("ruleId")}, ts.${q("hostId")},
              COALESCE(SUM(ts.${q("bytesIn")}), 0), COALESCE(SUM(ts.${q("bytesOut")}), 0), COALESCE(SUM(ts.${q("connections")}), 0), ?
         FROM ${q("traffic_stats")} ts
         INNER JOIN ${q("forward_rules")} fr ON fr.${q("id")} = ts.${q("ruleId")}
         ${managedParentRuleJoin("fr")}
        GROUP BY ${bucketSql}, COALESCE(parent.${q("userId")}, fr.${q("userId")}), ts.${q("ruleId")}, ts.${q("hostId")}`,
      [TRAFFIC_BUCKET_MINUTES, epochSeconds(nowDate())],
    );
    await setSetting(TRAFFIC_BUCKET_BACKFILL_SETTING, TRAFFIC_BUCKET_BACKFILL_MARKER);
    await setSetting("trafficStatBucketsBackfilledAt", String(epochSeconds(nowDate())));
    return rawAffectedRows(result);
  });
  trafficBucketsReadyState = true;
  logger.info?.(`[TrafficSummary] Bucket backfill complete marker=${TRAFFIC_BUCKET_BACKFILL_MARKER} rows=${rows} elapsedMs=${Date.now() - startedAt}`);
  return { skipped: false, rows };
}

async function repairAndPreserveExistingCounters(ruleRows: number, userRows: number) {
  const repaired = await withDatabaseTransaction(async () => ({
    ...await repairTrafficCounterOwnership(),
    rebuiltUserRows: ruleRows > 0 ? await rebuildUserTrafficCountersFromRuleCounters() : userRows,
  }));
  await setSetting(USER_TRAFFIC_COUNTER_BACKFILL_SETTING, USER_TRAFFIC_COUNTER_BACKFILL_MARKER);
  return repaired;
}

export async function ensureUserTrafficCountersBackfilled(options: { force?: boolean; preserveExisting?: boolean; logger?: Pick<typeof console, "info" | "warn"> } = {}) {
  const logger = options.logger ?? console;
  if (!await getDb()) return { skipped: true, rows: 0 };
  if (options.preserveExisting) {
    const [ruleRows, userRows] = await Promise.all([tableRowCount("forward_rule_traffic_counters"), tableRowCount("user_traffic_counters")]);
    if (ruleRows > 0 || userRows > 0) {
      const repaired = await repairAndPreserveExistingCounters(ruleRows, userRows);
      logger.info?.(`[TrafficCounter] Imported cumulative counters preserved ruleRows=${ruleRows} userRows=${userRows} repairedRules=${repaired.counterRows} repairedBuckets=${repaired.bucketRows}`);
      return { skipped: true, rows: ruleRows + repaired.rebuiltUserRows };
    }
  }
  if (!options.force && (await getSetting(USER_TRAFFIC_COUNTER_BACKFILL_SETTING).catch(() => null)) === USER_TRAFFIC_COUNTER_BACKFILL_MARKER) {
    logger.info?.("[TrafficCounter] User/rule counter backfill already completed; skipping");
    return { skipped: true, rows: 0 };
  }
  const existingCounterRows = await tableRowCount("forward_rule_traffic_counters");
  if (!options.force && existingCounterRows > 0) {
    const repaired = await repairAndPreserveExistingCounters(existingCounterRows, 0);
    logger.info?.(`[TrafficCounter] Existing cumulative counters detected rows=${existingCounterRows}; preserving repairedRules=${repaired.counterRows} repairedBuckets=${repaired.bucketRows}`);
    return { skipped: true, rows: existingCounterRows + repaired.rebuiltUserRows };
  }
  const startedAt = Date.now();
  const q = quoteIdentifier;
  const rebuilt = await withDatabaseTransaction(async () => {
    const nowSec = epochSeconds(nowDate());
    await executeRaw(`DELETE FROM ${q("forward_rule_traffic_counters")}`);
    await executeRaw(`DELETE FROM ${q("user_traffic_counters")}`);
    let ruleRows = 0;
    const cols = `(${q("ruleId")}, ${q("hostId")}, ${q("userId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("connections")}, ${q("createdAt")}, ${q("updatedAt")})`;
    if (await tableRowCount("traffic_stats") > 0) {
      const result = await executeRaw(
        `INSERT INTO ${q("forward_rule_traffic_counters")} ${cols}
         SELECT ts.${q("ruleId")}, ts.${q("hostId")}, COALESCE(parent.${q("userId")}, fr.${q("userId")}),
                COALESCE(SUM(ts.${q("bytesIn")}), 0), COALESCE(SUM(ts.${q("bytesOut")}), 0), COALESCE(SUM(ts.${q("connections")}), 0), ?, ?
           FROM ${q("traffic_stats")} ts
           INNER JOIN ${q("forward_rules")} fr ON fr.${q("id")} = ts.${q("ruleId")}
           ${managedParentRuleJoin("fr")}
          GROUP BY ts.${q("ruleId")}, ts.${q("hostId")}, COALESCE(parent.${q("userId")}, fr.${q("userId")})`,
        [nowSec, nowSec],
      );
      ruleRows = rawAffectedRows(result);
    } else if (await tableRowCount("traffic_stat_buckets") > 0) {
      const result = await executeRaw(
        `INSERT INTO ${q("forward_rule_traffic_counters")} ${cols}
         SELECT b.${q("ruleId")}, b.${q("hostId")}, COALESCE(parent.${q("userId")}, fr.${q("userId")}, b.${q("userId")}),
                COALESCE(SUM(b.${q("bytesIn")}), 0), COALESCE(SUM(b.${q("bytesOut")}), 0), COALESCE(SUM(b.${q("connections")}), 0), ?, ?
           FROM ${q("traffic_stat_buckets")} b
           LEFT JOIN ${q("forward_rules")} fr ON fr.${q("id")} = b.${q("ruleId")}
           ${managedParentRuleJoin("fr")}
          WHERE b.${q("bucketMinutes")} = ?
          GROUP BY b.${q("ruleId")}, b.${q("hostId")}, COALESCE(parent.${q("userId")}, fr.${q("userId")}, b.${q("userId")})`,
        [nowSec, nowSec, TRAFFIC_BUCKET_MINUTES],
      );
      ruleRows = rawAffectedRows(result);
    }
    return { ...await repairTrafficCounterOwnership(), ruleRows, userRows: await rebuildUserTrafficCountersFromRuleCounters() };
  });
  await setSetting(USER_TRAFFIC_COUNTER_BACKFILL_SETTING, USER_TRAFFIC_COUNTER_BACKFILL_MARKER);
  await setSetting("userTrafficCountersBackfilledAt", String(epochSeconds(nowDate())));
  logger.info?.(`[TrafficCounter] User/rule counter backfill complete ruleRows=${rebuilt.ruleRows} userRows=${rebuilt.userRows} repairedRules=${rebuilt.counterRows} repairedBuckets=${rebuilt.bucketRows} elapsedMs=${Date.now() - startedAt}`);
  return { skipped: false, rows: rebuilt.ruleRows + rebuilt.userRows };
}

type RuleTrafficIdentity = { id: number; hostId: number; sourcePort: number; userId: number };
type TrafficSummaryRow = { ruleId: number; hostId: number; bytesIn: number; bytesOut: number; connections: number };

const mapTrafficSummaryRows = (rows: any[]): TrafficSummaryRow[] =>
  rows.map((r) => ({ ruleId: Number(r.ruleId), hostId: Number(r.hostId), bytesIn: numeric(r.bytesIn), bytesOut: numeric(r.bytesOut), connections: numeric(r.connections) }))
    .filter((row) => row.ruleId > 0 && row.hostId > 0);

async function queryTrafficSummaryRows(spec: {
  table: "traffic_stat_buckets" | "traffic_stats" | "forward_rule_traffic_counters";
  alias: string; hasOwnUserId: boolean; innerJoinRules?: boolean;
  extraConditions?: string[]; extraParams?: any[];
  sinceColumn?: string; sinceValue?: number;
  opts: { userId?: number; hostId?: number; ruleIds?: number[] };
  swallowError?: boolean;
}) {
  const q = quoteIdentifier;
  const { alias, opts } = spec;
  const source = scopedTrafficSource(spec.table, alias, opts.userId, spec.hasOwnUserId);
  const conditions = [...(spec.extraConditions || [])];
  const params: any[] = [...(spec.extraParams || [])];
  if (opts.hostId) { conditions.push(`${alias}.${q("hostId")} = ?`); params.push(opts.hostId); }
  if (spec.sinceColumn && spec.sinceValue !== undefined) { conditions.push(`${alias}.${q(spec.sinceColumn)} >= ?`); params.push(spec.sinceValue); }
  if (opts.userId) {
    conditions.push(`COALESCE(parent.${q("userId")}, fr.${q("userId")}${spec.hasOwnUserId ? `, ${alias}.${q("userId")}` : ""}) = ?`);
    params.push(opts.userId);
  }
  if (opts.ruleIds?.length) { conditions.push(`${alias}.${q("ruleId")} IN (${sqlPlaceholders(opts.ruleIds.length)})`); params.push(...opts.ruleIds); }
  const joinSql = spec.innerJoinRules
    ? `INNER JOIN ${q("forward_rules")} fr ON fr.${q("id")} = ${alias}.${q("ruleId")}\n       ${managedParentRuleJoin("fr")}`
    : opts.userId
      ? `LEFT JOIN ${q("forward_rules")} fr ON fr.${q("id")} = ${alias}.${q("ruleId")}\n       ${managedParentRuleJoin("fr")}`
      : "";
  const run = queryRaw<TrafficSummaryRow>(
    `SELECT ${alias}.${q("ruleId")} AS ${q("ruleId")}, ${alias}.${q("hostId")} AS ${q("hostId")},
            COALESCE(SUM(${alias}.${q("bytesIn")}), 0) AS ${q("bytesIn")},
            COALESCE(SUM(${alias}.${q("bytesOut")}), 0) AS ${q("bytesOut")},
            COALESCE(SUM(${alias}.${q("connections")}), 0) AS ${q("connections")}
       FROM ${source.sql} ${joinSql} ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
      GROUP BY ${alias}.${q("ruleId")}, ${alias}.${q("hostId")}`,
    [...source.params, ...params],
  );
  const rows = spec.swallowError ? await run.catch(() => null) : await run;
  return rows ? mapTrafficSummaryRows(rows as any[]) : null;
}

async function getTrafficSummaryRowsFromBuckets(opts: { userId?: number; hostId?: number; since?: Date; ruleIds?: number[] }) {
  if (!await trafficBucketsReady() || (opts.since && !canUseTrafficBuckets(opts.since))) return null;
  const rows = await queryTrafficSummaryRows({
    table: "traffic_stat_buckets", alias: "b", hasOwnUserId: true,
    extraConditions: [`b.${quoteIdentifier("bucketMinutes")} = ?`], extraParams: [TRAFFIC_BUCKET_MINUTES],
    sinceColumn: "bucketStart", sinceValue: opts.since ? bucketStartFor(epochSeconds(opts.since)) : undefined,
    opts, swallowError: true,
  });
  return rows && rows.length > 0 ? rows : null;
}

const getTrafficSummaryRowsFromStats = async (opts: { userId?: number; hostId?: number; since?: Date; ruleIds?: number[] }) =>
  (await queryTrafficSummaryRows({
    table: "traffic_stats", alias: "ts", hasOwnUserId: false, innerJoinRules: true,
    sinceColumn: "recordedAt", sinceValue: opts.since ? epochSeconds(opts.since) : undefined, opts,
  })) || [];

const getTrafficSummaryRowsFromCounters = async (opts: { userId?: number; hostId?: number; ruleIds?: number[] }) =>
  (await queryTrafficSummaryRows({ table: "forward_rule_traffic_counters", alias: "c", hasOwnUserId: true, opts, swallowError: true })) || [];

const ruleTrafficIdentityKey = (rule: RuleTrafficIdentity | undefined | null) =>
  rule ? `${Number(rule.userId) || 0}:${Number(rule.hostId) || 0}:${Number(rule.sourcePort) || 0}` : "";

function mergeTrafficSummaryRows(rows: TrafficSummaryRow[]) {
  const merged = new Map<string, TrafficSummaryRow>();
  for (const item of rows) {
    const key = `${item.ruleId}:${item.hostId}`;
    const prev = merged.get(key);
    if (prev) { prev.bytesIn += item.bytesIn; prev.bytesOut += item.bytesOut; prev.connections += item.connections; }
    else merged.set(key, { ...item });
  }
  return Array.from(merged.values());
}

function fillMissingTrafficSummaryRows(primary: TrafficSummaryRow[], fallback: TrafficSummaryRow[]) {
  const keys = new Set(primary.map((item) => `${item.ruleId}:${item.hostId}`));
  return [...primary, ...fallback.filter((item) => !keys.has(`${item.ruleId}:${item.hostId}`))];
}

async function getForwardGroupModeMap(groupIds: number[]) {
  const db = await getDb();
  const ids = uniquePositiveIds(groupIds);
  const map = new Map<number, string>();
  if (!db || ids.length === 0) return map;
  const rows = await db.select({ id: forwardGroups.id, groupMode: forwardGroups.groupMode }).from(forwardGroups).where(inArray(forwardGroups.id, ids));
  for (const row of rows as any[]) map.set(Number(row.id), String(row.groupMode || "failover"));
  return map;
}

async function getChainGroupIdForTemplateRule(ruleId: number) {
  const db = await getDb();
  const id = Number(ruleId || 0);
  if (!db || !Number.isInteger(id) || id <= 0) return null;
  const rows = await db.select({ forwardGroupId: forwardRules.forwardGroupId })
    .from(forwardRules)
    .innerJoin(forwardGroups, eq(forwardGroups.id, forwardRules.forwardGroupId))
    .where(and(eq(forwardRules.id, id), eq(forwardRules.pendingDelete, false), eq(forwardGroups.groupMode, "chain")))
    .limit(1);
  const groupId = Number((rows as any[])[0]?.forwardGroupId || 0);
  return groupId > 0 ? groupId : null;
}

type ForwardGroupLatencyChildRow = { id: number; groupId: number; memberId: number };

function selectPreferredForwardGroupLatencyChild(
  childRows: ForwardGroupLatencyChildRow[],
  preferredMemberIds: number[],
  fallbackHasData?: (row: ForwardGroupLatencyChildRow) => boolean,
) {
  for (const memberId of uniquePositiveIds(preferredMemberIds)) {
    const matched = childRows.find((row) => Number(row.memberId) === memberId);
    if (matched) return matched;
  }
  return (fallbackHasData && childRows.find(fallbackHasData)) || childRows[0];
}

async function getFirstEnabledMemberByGroup(groupIds: number[]) {
  const db = await getDb();
  const ids = uniquePositiveIds(groupIds);
  const map = new Map<number, { id: number; hostId: number; priority: number }>();
  if (!db || ids.length === 0) return map;
  const rows = await db.select({
    id: forwardGroupMembers.id, groupId: forwardGroupMembers.groupId,
    hostId: forwardGroupMembers.hostId, priority: forwardGroupMembers.priority,
  }).from(forwardGroupMembers).where(and(inArray(forwardGroupMembers.groupId, ids), eq(forwardGroupMembers.isEnabled, true)));
  for (const row of rows as any[]) {
    const groupId = Number(row.groupId || 0), id = Number(row.id || 0), priority = Number(row.priority || 0);
    if (groupId <= 0 || id <= 0) continue;
    const prev = map.get(groupId);
    if (!prev || priority < prev.priority || (priority === prev.priority && id < prev.id)) {
      map.set(groupId, { id, hostId: Number(row.hostId || 0), priority });
    }
  }
  return map;
}

async function getActiveMemberByGroup(groupIds: number[]) {
  const db = await getDb();
  const ids = uniquePositiveIds(groupIds);
  const map = new Map<number, number>();
  if (!db || ids.length === 0) return map;
  const rows = await db.select({ id: forwardGroups.id, activeMemberId: forwardGroups.activeMemberId }).from(forwardGroups).where(inArray(forwardGroups.id, ids));
  for (const row of rows as any[]) {
    const groupId = Number(row.id || 0), activeMemberId = Number(row.activeMemberId || 0);
    if (groupId > 0 && activeMemberId > 0) map.set(groupId, activeMemberId);
  }
  return map;
}

async function filterNonChainOrEntryChainChildren<T extends { groupId: number; memberId: number; hostId: number }>(childRows: T[]) {
  const groupModeById = await getForwardGroupModeMap(childRows.map((r) => r.groupId));
  const chainGroupIds = uniquePositiveIds(childRows.filter((r) => groupModeById.get(r.groupId) === "chain").map((r) => r.groupId));
  const firstMemberByGroup = await getFirstEnabledMemberByGroup(chainGroupIds);
  return childRows.filter((row) => {
    if (groupModeById.get(row.groupId) !== "chain") return true;
    const first = firstMemberByGroup.get(row.groupId);
    return Number(first?.id || 0) === row.memberId && (!Number(first?.hostId || 0) || Number(first?.hostId || 0) === row.hostId);
  });
}

async function expandTrafficQueryRuleIds(ruleIds: number[]) {
  const requestedRuleIds = uniquePositiveIds(ruleIds);
  const db = requestedRuleIds.length > 0 ? await getDb() : null;
  if (!db) return { queryRuleIds: [] as number[], parentByChildRuleId: new Map<number, number>() };
  const rows = await db.select({
    id: forwardRules.id, parentId: forwardRules.forwardGroupRuleId,
    groupId: forwardRules.forwardGroupId, memberId: forwardRules.forwardGroupMemberId, hostId: forwardRules.hostId,
  }).from(forwardRules).where(and(
    inArray(forwardRules.forwardGroupRuleId, requestedRuleIds),
    sql`(${forwardRules.pendingDelete} = ${sqlBool(false)} OR EXISTS (SELECT 1 FROM ${forwardGroups} WHERE ${forwardGroups.id} = ${forwardRules.forwardGroupId} AND ${forwardGroups.groupMode} = 'port'))`,
  ));
  const childRows = await filterNonChainOrEntryChainChildren((rows as any[]).map((r) => ({
    id: Number(r.id || 0), parentId: Number(r.parentId || 0), groupId: Number(r.groupId || 0),
    memberId: Number(r.memberId || 0), hostId: Number(r.hostId || 0),
  })).filter((r) => r.id > 0 && r.parentId > 0));
  return {
    queryRuleIds: uniquePositiveIds([...requestedRuleIds, ...childRows.map((r) => r.id)]),
    parentByChildRuleId: new Map(childRows.map((r) => [r.id, r.parentId])),
  };
}

async function selectRuleTrafficIdentities(db: any, ruleIds: number[], extraConds: any[] = []): Promise<RuleTrafficIdentity[]> {
  const rows: RuleTrafficIdentity[] = [];
  for (const batch of inChunks(ruleIds, 400)) {
    const batchRows = await db.select({
      id: forwardRules.id, hostId: forwardRules.hostId, sourcePort: forwardRules.sourcePort, userId: forwardRules.userId,
    }).from(forwardRules).where(and(inArray(forwardRules.id, batch), ...extraConds));
    for (const row of batchRows as any[]) {
      rows.push({ id: Number(row.id), hostId: Number(row.hostId), sourcePort: Number(row.sourcePort), userId: Number(row.userId) });
    }
  }
  return rows;
}

async function normalizeTrafficSummaryRowsForRules(rows: TrafficSummaryRow[], opts: { userId?: number; hostId?: number }, requestedRuleIds: number[]) {
  const db = await getDb();
  if (!db) return rows;
  let result = rows;
  const groupChildIds = uniquePositiveIds(result.map((r) => r.ruleId));
  if (groupChildIds.length > 0) {
    const childRows = await db.select({
      id: forwardRules.id, parentId: forwardRules.forwardGroupRuleId, groupId: forwardRules.forwardGroupId,
      memberId: forwardRules.forwardGroupMemberId, hostId: forwardRules.hostId,
    }).from(forwardRules).where(and(inArray(forwardRules.id, groupChildIds), sql`${forwardRules.forwardGroupRuleId} IS NOT NULL`));
    const eligible = await filterNonChainOrEntryChainChildren((childRows as any[]).map((r) => ({
      id: Number(r.id), parentId: Number(r.parentId), groupId: Number(r.groupId || 0),
      memberId: Number(r.memberId || 0), hostId: Number(r.hostId || 0),
    })));
    const parentByChild = new Map(eligible.map((r) => [r.id, { parentId: r.parentId, hostId: r.hostId }]));
    if (parentByChild.size > 0) {
      result = mergeTrafficSummaryRows(result.map((item) => {
        const parent = parentByChild.get(item.ruleId);
        return parent ? { ...item, ruleId: parent.parentId, hostId: parent.hostId } : item;
      }));
    }
  }
  if (opts.userId) {
    const userRuleRows = await db.select({ id: forwardRules.id }).from(forwardRules).where(eq(forwardRules.userId, opts.userId));
    const ok = new Set(userRuleRows.map((r: { id: unknown }) => Number(r.id)));
    result = result.filter((r) => ok.has(r.ruleId));
  }
  if (requestedRuleIds.length > 0) {
    const requestedConds: any[] = [eq(forwardRules.pendingDelete, false)];
    if (opts.userId) requestedConds.push(eq(forwardRules.userId, opts.userId));
    if (opts.hostId) requestedConds.push(eq(forwardRules.hostId, opts.hostId));
    const visibleRequestedRows = await selectRuleTrafficIdentities(db, requestedRuleIds, requestedConds);
    const visibleRequestedIds = new Set(visibleRequestedRows.map((r) => r.id));
    const requestedByIdentity = new Map(visibleRequestedRows.map((r) => [ruleTrafficIdentityKey(r), r] as const).filter(([k]) => !!k));
    const identityByRuleId = new Map((await selectRuleTrafficIdentities(db, uniquePositiveIds(result.map((i) => i.ruleId)))).map((r) => [r.id, r]));
    result = mergeTrafficSummaryRows(result.map((item) => {
      if (visibleRequestedIds.has(item.ruleId)) return item;
      const currentRule = requestedByIdentity.get(ruleTrafficIdentityKey(identityByRuleId.get(item.ruleId)));
      return currentRule ? { ...item, ruleId: currentRule.id, hostId: currentRule.hostId } : item;
    })).filter((item) => visibleRequestedIds.has(item.ruleId));
    const existingKeys = new Set(result.map((i) => `${i.ruleId}:${i.hostId}`));
    for (const row of visibleRequestedRows) {
      const key = `${row.id}:${row.hostId}`;
      if (!existingKeys.has(key)) {
        result.push({ ruleId: row.id, hostId: row.hostId, bytesIn: 0, bytesOut: 0, connections: 0 });
        existingKeys.add(key);
      }
    }
  }
  return result;
}

const withEmptyTrafficLatency = (rows: TrafficSummaryRow[]) =>
  rows.map((item) => ({ ...item, latestLatencyMs: null as number | null, latestLatencyIsTimeout: false, latestLatencyAt: null as Date | null }));

export function shouldUseLatencyCandidate(
  current: { recordedAt?: Date | string | null } | null | undefined,
  candidate: { recordedAt?: Date | string | null },
) {
  const currentAt = current?.recordedAt ? new Date(current.recordedAt).getTime() : 0;
  const candidateAt = candidate.recordedAt ? new Date(candidate.recordedAt).getTime() : 0;
  if (!Number.isFinite(candidateAt) || candidateAt <= 0) return currentAt <= 0;
  return !Number.isFinite(currentAt) || candidateAt >= currentAt;
}

export async function getTotalTraffic(userId?: number) {
  if (!await getDb()) return { totalIn: 0, totalOut: 0 };
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(
    `SELECT COALESCE(SUM(${q("bytesIn")}), 0) AS ${q("totalIn")}, COALESCE(SUM(${q("bytesOut")}), 0) AS ${q("totalOut")}
       FROM ${q("user_traffic_counters")}${userId ? ` WHERE ${q("userId")} = ?` : ""}`,
    userId ? [userId] : [],
  ).catch(() => []);
  return { totalIn: numeric(rows[0]?.totalIn), totalOut: numeric(rows[0]?.totalOut) };
}

export const getForwardGroupTrafficSummaries = (groupIds: number[], userId?: number) => getResourceTrafficSummaries("group", groupIds, userId);
export const getTunnelTrafficSummaries = (tunnelIds: number[], userId?: number) => getResourceTrafficSummaries("tunnel", tunnelIds, userId);

type ResourceTrafficBaseline = {
  groupId: number; ruleId: number; hostId: number;
  bytesIn: number; bytesOut: number; dailyIn: number; dailyOut: number; resetDay: number;
};

export async function resetPortForwardResourceTraffic(groupId: number) {
  return withDatabaseTransaction(async () => {
    const q = quoteIdentifier;
    const groups = await queryRaw<{ groupMode: string }>(`SELECT ${q("groupMode")} FROM ${q("forward_groups")} WHERE ${q("id")} = ?`, [groupId]);
    if (!groups[0]) throw new Error("转发资源不存在");
    if (groups[0].groupMode !== "port") throw new Error("仅端口转发资源支持重置统计流量");
    const snapshot = new Map<string, ResourceTrafficBaseline>();
    await getResourceTrafficSummaries("group", [groupId], undefined, snapshot);
    await executeRaw(`DELETE FROM ${q("resource_traffic_baselines")} WHERE ${q("groupId")} = ?`, [groupId]);
    const resetAt = epochSeconds(nowDate());
    const columns = ["groupId", "ruleId", "hostId", "bytesIn", "bytesOut", "dailyIn", "dailyOut", "resetDay", "resetAt"] as const;
    const rows = Array.from(snapshot.values());
    await executeBulkRows("resource_traffic_baselines", [...columns], rows.map((row) => columns.map((c) => (c === "resetAt" ? resetAt : row[c]))));
    return { success: true, ruleCount: new Set(rows.map((row) => row.ruleId)).size };
  });
}

async function getResourceTrafficSummaries(kind: "group" | "tunnel", resourceIds: number[], userId?: number, snapshot?: Map<string, ResourceTrafficBaseline>) {
  const ids = uniquePositiveIds(resourceIds);
  const totals = new Map(ids.map((id) => [id, { bytesIn: 0, bytesOut: 0, totalBytes: 0, ruleCount: 0, daily: { bytesIn: 0, bytesOut: 0, totalBytes: 0 } }]));
  if (!await getDb() || ids.length === 0) return totals;
  const q = quoteIdentifier;
  const ph = sqlPlaceholders(ids.length);
  const baselineKey = (groupId: number, ruleId: number, hostId: number) => `${groupId}:${ruleId}:${hostId}`;
  const baselineRows = kind === "group" && !snapshot
    ? await queryRaw<ResourceTrafficBaseline>(`SELECT * FROM ${q("resource_traffic_baselines")} WHERE ${q("groupId")} IN (${ph})`, ids)
    : [];
  const baselines = new Map(baselineRows.map((row) => [baselineKey(Number(row.groupId), Number(row.ruleId), Number(row.hostId)), row]));

  const rules = await queryRaw<{
    id: number; logicalRuleId: number; groupId: number | null; groupEntryId: number | null;
    tunnelId: number | null; tunnelEntryId: number | null; tunnelExitId: number | null;
  }>(
    `SELECT r.${q("id")}, COALESCE(p.${q("id")}, r.${q("id")}) AS ${q("logicalRuleId")},
            r.${q("forwardGroupId")} AS ${q("groupId")}, r.${q("tunnelId")} AS ${q("tunnelId")},
            g.${q("entryGroupId")} AS ${q("groupEntryId")}, t.${q("entryGroupId")} AS ${q("tunnelEntryId")}, t.${q("exitGroupId")} AS ${q("tunnelExitId")}
       FROM ${q("forward_rules")} r
       LEFT JOIN ${q("forward_rules")} p ON p.${q("id")} = r.${q("forwardGroupRuleId")}
         AND p.${q("forwardGroupId")} = r.${q("forwardGroupId")}
         AND p.${q("isForwardGroupTemplate")} = ${boolLiteral(true)}
         AND p.${q("pendingDelete")} = ${boolLiteral(false)}
       LEFT JOIN ${q("forward_groups")} g ON g.${q("id")} = r.${q("forwardGroupId")}
       LEFT JOIN ${q("forward_group_members")} m ON m.${q("id")} = r.${q("forwardGroupMemberId")}
         AND m.${q("groupId")} = r.${q("forwardGroupId")} AND m.${q("memberType")} = 'tunnel' AND m.${q("tunnelId")} = r.${q("tunnelId")}
       LEFT JOIN ${q("tunnels")} t ON t.${q("id")} = r.${q("tunnelId")}
      WHERE r.${q("pendingDelete")} = ${boolLiteral(false)}
        AND (r.${q("forwardGroupRuleId")} IS NULL OR (p.${q("id")} IS NOT NULL AND m.${q("id")} IS NOT NULL))
        ${userId !== undefined ? `AND COALESCE(p.${q("userId")}, r.${q("userId")}) = ?` : ""}
        AND ${kind === "tunnel" ? `r.${q("tunnelId")} IN (${ph})` : `((r.${q("forwardGroupRuleId")} IS NULL AND (r.${q("forwardGroupId")} IN (${ph}) OR g.${q("entryGroupId")} IN (${ph}))) OR t.${q("entryGroupId")} IN (${ph}) OR t.${q("exitGroupId")} IN (${ph}))`}`,
    [...(userId !== undefined ? [userId] : []), ...ids, ...(kind === "group" ? [...ids, ...ids, ...ids] : [])],
  );
  const resourcesByRule = new Map<number, { logicalRuleId: number; resourceIds: number[] }>();
  for (const rule of rules) {
    const isRoot = Number(rule.id) === Number(rule.logicalRuleId);
    const linkedIds = kind === "tunnel" ? [rule.tunnelId] : [...(isRoot ? [rule.groupId, rule.groupEntryId] : []), rule.tunnelEntryId, rule.tunnelExitId];
    resourcesByRule.set(Number(rule.id), {
      logicalRuleId: Number(rule.logicalRuleId),
      resourceIds: uniquePositiveIds(linkedIds).filter((id) => totals.has(id)),
    });
  }
  const logicalRulesByResource = new Map(ids.map((id) => [id, new Set<number>()]));
  for (const [ruleId, link] of resourcesByRule) {
    if (ruleId !== link.logicalRuleId) {
      const rootResources = resourcesByRule.get(link.logicalRuleId)?.resourceIds || [];
      link.resourceIds = link.resourceIds.filter((id) => !rootResources.includes(id));
    }
    for (const id of link.resourceIds) logicalRulesByResource.get(id)!.add(link.logicalRuleId);
  }
  const configuredReferences = await queryRaw<{ logicalRuleId: number; tunnelId: number; tunnelEntryId: number | null; tunnelExitId: number | null }>(
    `SELECT DISTINCT r.${q("id")} AS ${q("logicalRuleId")}, t.${q("id")} AS ${q("tunnelId")},
            t.${q("entryGroupId")} AS ${q("tunnelEntryId")}, t.${q("exitGroupId")} AS ${q("tunnelExitId")}
       FROM ${q("forward_rules")} r
       JOIN ${q("forward_group_members")} m ON m.${q("groupId")} = r.${q("forwardGroupId")} AND m.${q("memberType")} = 'tunnel'
       JOIN ${q("tunnels")} t ON t.${q("id")} = m.${q("tunnelId")}
      WHERE r.${q("pendingDelete")} = ${boolLiteral(false)} AND r.${q("forwardGroupRuleId")} IS NULL
        AND r.${q("isForwardGroupTemplate")} = ${boolLiteral(true)}
        ${userId !== undefined ? `AND r.${q("userId")} = ?` : ""}
        AND ${kind === "tunnel" ? `t.${q("id")} IN (${ph})` : `(t.${q("entryGroupId")} IN (${ph}) OR t.${q("exitGroupId")} IN (${ph}))`}`,
    [...(userId !== undefined ? [userId] : []), ...ids, ...(kind === "group" ? ids : [])],
  );
  for (const link of configuredReferences) {
    for (const id of (kind === "tunnel" ? [link.tunnelId] : [link.tunnelEntryId, link.tunnelExitId]).map(Number)) {
      logicalRulesByResource.get(id)?.add(Number(link.logicalRuleId));
    }
  }
  for (const [id, logicalIds] of logicalRulesByResource) totals.get(id)!.ruleCount = logicalIds.size;

  const since = billingStartOfCalendarDay(nowDate());
  const resetDay = epochSeconds(since);
  const capture = (groupId: number, ruleId: number, hostId: number) => {
    if (!snapshot) return undefined;
    const key = baselineKey(groupId, ruleId, hostId);
    let row = snapshot.get(key);
    if (!row) snapshot.set(key, (row = { groupId, ruleId, hostId, bytesIn: 0, bytesOut: 0, dailyIn: 0, dailyOut: 0, resetDay }));
    return row;
  };
  for (const managedChildren of [false, true]) {
    const ruleIds = Array.from(resourcesByRule).filter(([id, link]) => (id !== link.logicalRuleId) === managedChildren && link.resourceIds.length > 0).map(([id]) => id);
    for (const batch of inChunks(ruleIds, 200)) {
      const opts = { ruleIds: batch, userId };
      const [rows, dailyRows] = await Promise.all([
        managedChildren ? getTrafficSummaryRowsFromCounters(opts) : getTrafficCounterSummaryByRule(opts),
        managedChildren ? getTrafficSummaryRowsForPeriod({ ...opts, since }) : getTrafficSummaryByRule({ ...opts, since, includeLatency: false }),
      ]);
      for (const row of rows) {
        for (const id of resourcesByRule.get(row.ruleId)?.resourceIds || []) {
          const total = totals.get(id)!;
          const captured = capture(id, row.ruleId, row.hostId);
          if (captured) { captured.bytesIn += row.bytesIn; captured.bytesOut += row.bytesOut; }
          const baseline = baselines.get(baselineKey(id, row.ruleId, row.hostId));
          const bIn = Math.max(0, row.bytesIn - Number(baseline?.bytesIn || 0));
          const bOut = Math.max(0, row.bytesOut - Number(baseline?.bytesOut || 0));
          total.bytesIn += bIn; total.bytesOut += bOut; total.totalBytes += bIn + bOut;
        }
      }
      for (const row of dailyRows) {
        for (const id of resourcesByRule.get(row.ruleId)?.resourceIds || []) {
          const daily = totals.get(id)!.daily;
          const captured = capture(id, row.ruleId, row.hostId);
          if (captured) { captured.dailyIn += row.bytesIn; captured.dailyOut += row.bytesOut; }
          const baseline = baselines.get(baselineKey(id, row.ruleId, row.hostId));
          const sameDay = Number(baseline?.resetDay) === resetDay;
          const bIn = Math.max(0, row.bytesIn - (sameDay ? Number(baseline?.dailyIn || 0) : 0));
          const bOut = Math.max(0, row.bytesOut - (sameDay ? Number(baseline?.dailyOut || 0) : 0));
          daily.bytesIn += bIn; daily.bytesOut += bOut; daily.totalBytes += bIn + bOut;
        }
      }
    }
  }
  return totals;
}

export async function getTrafficCounterSummaryByRule(opts: { userId?: number; hostId?: number; ruleIds?: number[]; includeLatency?: boolean } = {}) {
  if (!await getDb()) return withEmptyTrafficLatency([]);
  const requestedRuleIds = uniquePositiveIds(opts.ruleIds);
  const expandedRuleIds = requestedRuleIds.length > 0 ? (await expandTrafficQueryRuleIds(requestedRuleIds)).queryRuleIds : requestedRuleIds;
  const rows = await getTrafficSummaryRowsFromCounters({ ...opts, ruleIds: expandedRuleIds });
  const output = withEmptyTrafficLatency(await normalizeTrafficSummaryRowsForRules(rows, opts, requestedRuleIds));
  if (!opts.includeLatency || output.length === 0) return output;
  const latencyRuleIds = requestedRuleIds.length > 0 ? requestedRuleIds : uniquePositiveIds(output.map((r) => r.ruleId));
  if (latencyRuleIds.length === 0) return output;
  const latencyRows = await getTrafficSummaryByRule({ userId: opts.userId, hostId: opts.hostId, ruleIds: latencyRuleIds, includeLatency: true }).catch(() => [] as any[]);
  const latestByRuleId = new Map<number, { latestLatencyMs: number | null; latestLatencyIsTimeout: boolean; latestLatencyAt: Date | string | null }>();
  for (const row of latencyRows as any[]) {
    const ruleId = Number(row.ruleId || 0);
    if (ruleId <= 0) continue;
    const prev = latestByRuleId.get(ruleId);
    const prevAt = prev?.latestLatencyAt ? new Date(prev.latestLatencyAt).getTime() : 0;
    const nextAt = row.latestLatencyAt ? new Date(row.latestLatencyAt).getTime() : 0;
    if (!prev || nextAt >= prevAt) {
      latestByRuleId.set(ruleId, {
        latestLatencyMs: row.latestLatencyMs == null ? null : Number(row.latestLatencyMs),
        latestLatencyIsTimeout: !!row.latestLatencyIsTimeout,
        latestLatencyAt: row.latestLatencyAt || null,
      });
    }
  }
  return output.map((row) => ({ ...row, ...(latestByRuleId.get(row.ruleId) || {}) }));
}

async function getTrafficSummaryRowsForPeriod(queryOpts: { userId?: number; hostId?: number; since: Date; ruleIds?: number[] }) {
  const bucketRows = await getTrafficSummaryRowsFromBuckets(queryOpts);
  if (!bucketRows) return getTrafficSummaryRowsFromStats(queryOpts);
  const rawRows = await getTrafficSummaryRowsFromStats(queryOpts).catch(() => null);
  return rawRows ? fillMissingTrafficSummaryRows(rawRows, bucketRows) : bucketRows;
}

export async function getTrafficSummaryByRule(opts: { userId?: number; hostId?: number; since?: Date; ruleIds?: number[]; includeLatency?: boolean } = {}) {
  const db = await getDb();
  if (!db) return withEmptyTrafficLatency([]);
  const requestedRuleIds = uniquePositiveIds(opts.ruleIds);
  const expandedRuleIds = requestedRuleIds.length > 0 ? (await expandTrafficQueryRuleIds(requestedRuleIds)).queryRuleIds : requestedRuleIds;
  const since = opts.since ?? new Date(Date.now() - TRAFFIC_BUCKET_RETENTION_HOURS * 3_600_000);
  const result = await normalizeTrafficSummaryRowsForRules(await getTrafficSummaryRowsForPeriod({ ...opts, since, ruleIds: expandedRuleIds }), opts, requestedRuleIds);
  if (result.length === 0 || opts.includeLatency === false) return withEmptyTrafficLatency(result);

  const ruleIds = uniquePositiveIds(result.map((r) => r.ruleId));
  const [ruleLatencyRows, childLatencyRows] = ruleIds.length > 0
    ? await Promise.all([
      db.select({ id: forwardRules.id, tunnelId: forwardRules.tunnelId }).from(forwardRules)
        .where(and(inArray(forwardRules.id, ruleIds), eq(forwardRules.pendingDelete, false))),
      db.select({ id: forwardRules.id, groupId: forwardRules.forwardGroupId, parentId: forwardRules.forwardGroupRuleId, memberId: forwardRules.forwardGroupMemberId })
        .from(forwardRules).where(and(inArray(forwardRules.forwardGroupRuleId, ruleIds), eq(forwardRules.pendingDelete, false))),
    ])
    : [[], []];
  const tunnelRuleIds = new Set((ruleLatencyRows as any[]).filter((r) => Number(r.tunnelId || 0) > 0).map((r) => Number(r.id)));
  const latencyGroupModeById = await getForwardGroupModeMap((childLatencyRows as any[]).map((r) => Number(r.groupId || 0)));
  const parentChainChildren = new Map<number, number[]>();
  const parentFailoverChildRows = new Map<number, ForwardGroupLatencyChildRow[]>();
  const parentByChildRule = new Map<number, number>();
  const chainParentRuleIds = new Set<number>();

  for (const row of childLatencyRows as any[]) {
    const childId = Number(row.id), parentId = Number(row.parentId), groupId = Number(row.groupId || 0), memberId = Number(row.memberId || 0);
    if (childId <= 0 || parentId <= 0) continue;
    if (latencyGroupModeById.get(groupId) === "chain") {
      chainParentRuleIds.add(parentId);
      const list = parentChainChildren.get(parentId);
      if (list) list.push(childId); else parentChainChildren.set(parentId, [childId]);
      continue;
    }
    parentByChildRule.set(childId, parentId);
    const list = parentFailoverChildRows.get(parentId);
    if (list) list.push({ id: childId, groupId, memberId }); else parentFailoverChildRows.set(parentId, [{ id: childId, groupId, memberId }]);
  }

  const latencyRuleIds = uniquePositiveIds([...ruleIds, ...parentByChildRule.keys(), ...Array.from(parentChainChildren.values()).flat()]);
  const latestRows = await queryLatestHistoryRows("tcping_stats", "ruleId", latencyRuleIds, { orderByTime: true });
  latestRows.sort((a, b) => Number(b.recordedAt) - Number(a.recordedAt));
  const latestByRule = new Map<number, any>();
  const latestByRawRule = new Map<number, any>();
  for (const row of latestRows as any[]) {
    row.isTimeout = rowBool(row.isTimeout);
    row.recordedAt = rowDate(row.recordedAt);
    const rowRuleId = Number(row.ruleId);
    if (!latestByRawRule.has(rowRuleId)) latestByRawRule.set(rowRuleId, row);
    const parentId = parentByChildRule.get(rowRuleId) || 0;
    if ((!parentId && parentFailoverChildRows.has(rowRuleId)) || (parentId && parentFailoverChildRows.has(parentId))) continue;
    const ruleId = parentId || rowRuleId;
    if (!latestByRule.has(ruleId)) latestByRule.set(ruleId, row);
  }

  const failoverGroupIds = uniquePositiveIds(Array.from(parentFailoverChildRows.values()).flat().map((r) => r.groupId));
  const [activeMemberByGroup, firstMemberByGroup] = await Promise.all([getActiveMemberByGroup(failoverGroupIds), getFirstEnabledMemberByGroup(failoverGroupIds)]);
  for (const [parentId, childRows] of parentFailoverChildRows) {
    const groupId = Number(childRows.find((r) => r.groupId > 0)?.groupId || 0);
    const selectedChild = selectPreferredForwardGroupLatencyChild(
      childRows,
      [Number(activeMemberByGroup.get(groupId) || 0), Number(firstMemberByGroup.get(groupId)?.id || 0)],
      (row) => latestByRawRule.has(row.id),
    );
    const latest = selectedChild ? latestByRawRule.get(selectedChild.id) : null;
    if (latest) {
      latestByRule.set(parentId, {
        ruleId: parentId,
        latencyMs: latest.isTimeout || latest.latencyMs == null ? null : Number(latest.latencyMs),
        isTimeout: !!latest.isTimeout,
        recordedAt: latest.recordedAt,
      });
    } else {
      latestByRule.delete(parentId);
    }
  }
  for (const [parentId, childIds] of parentChainChildren) {
    let latencySum = 0, recordedAt: Date | null = null, isTimeout = childIds.length === 0, hasLatency = false;
    for (const childId of childIds) {
      const latest = latestByRawRule.get(childId);
      if (!latest) { isTimeout = true; continue; }
      if (!recordedAt || new Date(latest.recordedAt).getTime() > new Date(recordedAt).getTime()) recordedAt = latest.recordedAt;
      if (latest.isTimeout || latest.latencyMs == null) { isTimeout = true; continue; }
      latencySum += Number(latest.latencyMs) || 0;
      hasLatency = true;
    }
    latestByRule.set(parentId, { ruleId: parentId, latencyMs: !isTimeout && hasLatency ? latencySum : null, isTimeout, recordedAt });
  }

  const q = quoteIdentifier;
  const mergeLatestForwardTests = async (targetSet: Set<number>, messageFilterSql: string, orderBySql: string) => {
    const targetIds = Array.from(targetSet);
    if (targetIds.length === 0) return;
    const rows = await queryRaw<any>(
      `SELECT ft.${q("ruleId")} AS ${q("ruleId")}, ft.${q("latencyMs")} AS ${q("latencyMs")},
              ft.${q("status")} AS ${q("status")}, ft.${q("updatedAt")} AS ${q("updatedAt")}, ft.${q("createdAt")} AS ${q("createdAt")}
         FROM ${q("forward_tests")} ft
         INNER JOIN (
           SELECT ${q("ruleId")}, MAX(${q("updatedAt")}) AS ${q("updatedAt")}
             FROM ${q("forward_tests")}
            WHERE ${q("ruleId")} IN (${sqlPlaceholders(targetIds.length)}) AND ${q("status")} IN ('success', 'failed', 'timeout')${messageFilterSql}
            GROUP BY ${q("ruleId")}
         ) latest ON latest.${q("ruleId")} = ft.${q("ruleId")} AND latest.${q("updatedAt")} = ft.${q("updatedAt")}
        WHERE ft.${q("status")} IN ('success', 'failed', 'timeout')${messageFilterSql.replaceAll(q("message"), `ft.${q("message")}`)}
        ORDER BY ${orderBySql}`,
      targetIds,
    );
    for (const row of rows as any[]) {
      const ruleId = Number(row.ruleId);
      if (!targetSet.has(ruleId) || latestByRule.get(ruleId)?.source === "forward_test") continue;
      const status = String(row.status || "").toLowerCase();
      const candidate = {
        ruleId,
        latencyMs: status === "success" && row.latencyMs != null ? Number(row.latencyMs) : null,
        isTimeout: status !== "success",
        recordedAt: rowDate(row.updatedAt || row.createdAt),
        source: "forward_test",
      };
      if (shouldUseLatencyCandidate(latestByRule.get(ruleId), candidate)) latestByRule.set(ruleId, candidate);
    }
  };
  await mergeLatestForwardTests(chainParentRuleIds, "", `ft.${q("updatedAt")} DESC, CASE WHEN ft.${q("message")} LIKE '%forward-chain-hop-summary%' THEN 0 ELSE 1 END, ft.${q("createdAt")} DESC, ft.${q("id")} DESC`);
  await mergeLatestForwardTests(tunnelRuleIds, ` AND ${q("message")} LIKE '%"kind":"forward-via-tunnel"%'`, `ft.${q("updatedAt")} DESC, ft.${q("createdAt")} DESC`);

  return result.map((item) => {
    const latest = latestByRule.get(item.ruleId);
    return { ...item, latestLatencyMs: latest && !latest.isTimeout ? (latest.latencyMs ?? null) : null, latestLatencyIsTimeout: !!latest?.isTimeout, latestLatencyAt: latest?.recordedAt ?? null };
  });
}

export async function getTrafficSeriesByRule(ruleId: number, opts: { bucketMinutes?: number; since?: Date } = {}) {
  if (!await getDb()) return [] as Array<{ bucket: Date; bytesIn: number; bytesOut: number; connections: number }>;
  const bucket = clampPositiveInt(opts.bucketMinutes, 1, 60);
  const since = opts.since ?? new Date(Date.now() - 3_600_000);
  const rule = await getRuleWithCreatedAt(ruleId);
  const effectiveSince = rule?.createdAt && rule.createdAt > since ? rule.createdAt : since;
  const sinceSec = Math.floor(effectiveSince.getTime() / 1000);
  const bucketSec = bucket * 60;
  const startBucketSec = trafficBucketFor(sinceSec, bucketSec);
  const { queryRuleIds } = await expandTrafficQueryRuleIds([ruleId]);
  const effectiveRuleIds = queryRuleIds.length > 0 ? queryRuleIds : [ruleId];
  const q = quoteIdentifier;
  const ph = sqlPlaceholders(effectiveRuleIds.length);
  const useBuckets = bucket === TRAFFIC_BUCKET_MINUTES && await trafficBucketsReady() && canUseTrafficBuckets(since);
  const bucketRows = useBuckets
    ? await queryRaw<any>(
      `SELECT b.${q("bucketStart")} AS ${q("bucket")}, COALESCE(SUM(b.${q("bytesIn")}), 0) AS ${q("bytesIn")},
              COALESCE(SUM(b.${q("bytesOut")}), 0) AS ${q("bytesOut")}, COALESCE(SUM(b.${q("connections")}), 0) AS ${q("connections")}
         FROM ${q("traffic_stat_buckets")} b
        WHERE b.${q("bucketMinutes")} = ? AND b.${q("ruleId")} IN (${ph}) AND b.${q("bucketStart")} >= ?
        GROUP BY b.${q("bucketStart")} ORDER BY b.${q("bucketStart")} ASC`,
      [TRAFFIC_BUCKET_MINUTES, ...effectiveRuleIds, bucketStartFor(sinceSec)],
    ).catch(() => null)
    : null;
  const rows = bucketRows?.length ? bucketRows : await queryRaw<any>(
    `SELECT ${bucketExprSql("ts", bucketSec)} AS ${q("bucket")}, COALESCE(SUM(ts.${q("bytesIn")}), 0) AS ${q("bytesIn")},
            COALESCE(SUM(ts.${q("bytesOut")}), 0) AS ${q("bytesOut")}, COALESCE(SUM(ts.${q("connections")}), 0) AS ${q("connections")}
       FROM ${q("traffic_stats")} ts
      WHERE ts.${q("ruleId")} IN (${ph}) AND ts.${q("recordedAt")} >= ?
      GROUP BY ${bucketExprSql("ts", bucketSec)} ORDER BY ${q("bucket")} ASC`,
    [...effectiveRuleIds, sinceSec],
  );
  return rows.map((r: any) => ({ bucket: new Date(Number(r.bucket) * 1000), bytesIn: numeric(r.bytesIn), bytesOut: numeric(r.bytesOut), connections: numeric(r.connections) }))
    .filter((r) => r.bucket.getTime() / 1000 >= startBucketSec);
}

export async function getGlobalTrafficSeries(opts: { bucketMinutes?: number; since?: Date; userId?: number } = {}) {
  if (!await getDb()) return [] as Array<{ bucket: Date; bytesIn: number; bytesOut: number }>;
  const bucket = clampPositiveInt(opts.bucketMinutes, 5, 60);
  const since = opts.since ?? new Date(Date.now() - 24 * 3_600_000);
  const bucketSec = bucket * 60;
  const sinceSec = epochSeconds(since);
  const startBucketSec = trafficBucketFor(sinceSec, bucketSec);
  const endBucketSec = trafficBucketFor(epochSeconds(nowDate()), bucketSec);
  const q = quoteIdentifier;
  const rulesTable = q("forward_rules");
  const userRawSource = scopedTrafficSource("traffic_stats", "ts", opts.userId);
  const userBucketSource = scopedTrafficSource("traffic_stat_buckets", "b", opts.userId, true);
  const useBuckets = bucket === TRAFFIC_BUCKET_MINUTES && await trafficBucketsReady() && canUseTrafficBuckets(since);
  const bucketRows = useBuckets
    ? await queryRaw<any>(
      `SELECT b.${q("bucketStart")} AS ${q("bucket")}, COALESCE(SUM(b.${q("bytesIn")}), 0) AS ${q("bytesIn")}, COALESCE(SUM(b.${q("bytesOut")}), 0) AS ${q("bytesOut")}
         FROM ${userBucketSource.sql}
         ${opts.userId ? `LEFT JOIN ${rulesTable} fr ON fr.${q("id")} = b.${q("ruleId")}\n       ${managedParentRuleJoin("fr")}` : ""}
        WHERE b.${q("bucketMinutes")} = ? AND b.${q("bucketStart")} >= ?
          ${opts.userId ? `AND COALESCE(parent.${q("userId")}, fr.${q("userId")}, b.${q("userId")}) = ?` : ""}
        GROUP BY b.${q("bucketStart")} ORDER BY b.${q("bucketStart")} ASC`,
      [...userBucketSource.params, TRAFFIC_BUCKET_MINUTES, startBucketSec, ...(opts.userId ? [opts.userId] : [])],
    ).catch(() => null)
    : null;
  const rows = bucketRows?.length ? bucketRows : await queryRaw<any>(
    `SELECT ${bucketExprSql("ts", bucketSec)} AS ${q("bucket")}, COALESCE(SUM(ts.${q("bytesIn")}), 0) AS ${q("bytesIn")}, COALESCE(SUM(ts.${q("bytesOut")}), 0) AS ${q("bytesOut")}
       FROM ${opts.userId ? userRawSource.sql : `${q("traffic_stats")} ts`}
       ${opts.userId ? `INNER JOIN ${rulesTable} fr ON fr.${q("id")} = ts.${q("ruleId")}\n       ${managedParentRuleJoin("fr")}` : ""}
      WHERE ts.${q("recordedAt")} >= ?${opts.userId ? ` AND COALESCE(parent.${q("userId")}, fr.${q("userId")}) = ?` : ""}
      GROUP BY ${bucketExprSql("ts", bucketSec)} ORDER BY ${q("bucket")} ASC`,
    opts.userId ? [...userRawSource.params, sinceSec, opts.userId] : [sinceSec],
  );
  if (rows.length === 0) return [];
  const byBucket = new Map<number, { bytesIn: number; bytesOut: number }>();
  for (const row of rows as any[]) {
    const val = Number(row.bucket);
    if (Number.isFinite(val)) byBucket.set(val, { bytesIn: numeric(row.bytesIn), bytesOut: numeric(row.bytesOut) });
  }
  const result: Array<{ bucket: Date; bytesIn: number; bytesOut: number }> = [];
  for (let b = startBucketSec; b <= endBucketSec; b += bucketSec) {
    const point = byBucket.get(b);
    result.push({ bucket: new Date(b * 1000), bytesIn: point?.bytesIn ?? 0, bytesOut: point?.bytesOut ?? 0 });
  }
  return result;
}

// ==================== TCPing & Latency Stats ====================

export async function insertTcpingStat(stat: InsertTcpingStat) {
  await insertTcpingStats([stat]);
}

export async function insertTcpingStats(stats: InsertTcpingStat[]) {
  const db = await getDb();
  if (db && stats.length > 0) await db.insert(tcpingStats).values(stats.map((s) => withProbeCounts(s)) as InsertTcpingStat[]);
}

export async function updateTunnelAutoProbeMessage(tunnelId: number, message: string) {
  const db = await getDb();
  if (!db) return;
  await db.update(tunnels).set({ lastTestMessage: message }).where(and(
    eq(tunnels.id, tunnelId),
    or(isNull(tunnels.lastTestStatus), notInArray(tunnels.lastTestStatus, ["pending", "running"])),
  ));
}

export async function insertTunnelLatencyStat(
  stat: InsertTunnelLatencyStat,
  options: { message?: string | null; preserveMessage?: boolean; updateTunnel?: boolean } = {},
) {
  const db = await getDb();
  if (!db) return;
  const normalizedStat = withProbeCounts(stat) as InsertTunnelLatencyStat;
  await db.insert(tunnelLatencyStats).values(normalizedStat);
  const seriesKey = String((stat as any).seriesKey || "").trim().toLowerCase();
  if (!seriesKey || seriesKey === "total") notifyTunnelLatencyRefresh(stat.tunnelId);
  if (options.updateTunnel === false) return;
  const now = nowDate();
  const updates: any = {
    lastLatencyMs: normalizedStat.isTimeout ? null : (normalizedStat.latencyMs ?? null),
    lastTestStatus: normalizedStat.isTimeout ? "failed" : "success",
    lastTestAt: now, updatedAt: now,
    ...(options.message !== undefined ? { lastTestMessage: options.message } : !options.preserveMessage ? { lastTestMessage: null } : {}),
  };
  await db.update(tunnels).set(updates).where(and(
    eq(tunnels.id, stat.tunnelId),
    ...(options.preserveMessage ? [or(isNull(tunnels.lastTestStatus), notInArray(tunnels.lastTestStatus, ["pending", "running"]))] : []),
  ));
}

const mapLatencySampleRow = (row: any) => ({
  latencyMs: row.latencyMs == null ? null : Number(row.latencyMs),
  isTimeout: rowBool(row.isTimeout),
  ...mappedProbeCounts(row),
  recordedAt: rowDate(row.recordedAt),
});

const normalizeTunnelLatencySeriesKey = (value: unknown) =>
  String(value || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "total";

function tunnelLatencySeriesSortRank(key: string) {
  if (key === "total") return [0, 0];
  if (key === "primary") return [1, 0];
  const match = key.match(/^exit-(\d+)$/);
  return match ? [2, Number(match[1]) || 0] : [3, 0];
}

const totalSeriesPredicate = (alias: string) => {
  const col = `${alias ? `${alias}.` : ""}${quoteIdentifier("seriesKey")}`;
  return `(${col} IS NULL OR ${col} = '' OR ${col} = 'total')`;
};

export async function getLatestTunnelLatencies(tunnelIds: number[]) {
  const ids = uniquePositiveIds(tunnelIds);
  const latest = new Map<number, { latencyMs: number | null; isTimeout: boolean; probeCount: number; probeSuccesses: number; recordedAt: Date }>();
  if (!await getDb() || ids.length === 0) return latest;
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(
    `SELECT s.${q("tunnelId")} AS ${q("tunnelId")}, s.${q("latencyMs")} AS ${q("latencyMs")}, s.${q("isTimeout")} AS ${q("isTimeout")},
            s.${q("probeCount")} AS ${q("probeCount")}, s.${q("probeSuccesses")} AS ${q("probeSuccesses")}, s.${q("recordedAt")} AS ${q("recordedAt")}
       FROM ${q("tunnel_latency_stats")} s
       INNER JOIN (
         SELECT ${q("tunnelId")}, MAX(CASE WHEN ${totalSeriesPredicate("")} THEN ${q("id")} ELSE NULL END) AS ${q("id")}
           FROM ${q("tunnel_latency_stats")} WHERE ${q("tunnelId")} IN (${sqlPlaceholders(ids.length)}) GROUP BY ${q("tunnelId")}
       ) latest ON latest.${q("tunnelId")} = s.${q("tunnelId")} AND latest.${q("id")} = s.${q("id")}`,
    ids,
  );
  for (const row of rows) latest.set(Number(row.tunnelId), mapLatencySampleRow(row));
  return latest;
}

export async function getLatestTunnelLatencySeries(tunnelIds: number[]) {
  const ids = uniquePositiveIds(tunnelIds);
  const grouped = new Map<number, Array<{ seriesKey: string; seriesLabel: string | null; latencyMs: number | null; isTimeout: boolean; probeCount: number; probeSuccesses: number; recordedAt: Date }>>();
  if (!await getDb() || ids.length === 0) return grouped;
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(
    `SELECT s.${q("tunnelId")} AS ${q("tunnelId")}, COALESCE(NULLIF(s.${q("seriesKey")}, ''), 'total') AS ${q("seriesKey")},
            s.${q("seriesLabel")} AS ${q("seriesLabel")}, s.${q("latencyMs")} AS ${q("latencyMs")}, s.${q("isTimeout")} AS ${q("isTimeout")},
            s.${q("probeCount")} AS ${q("probeCount")}, s.${q("probeSuccesses")} AS ${q("probeSuccesses")}, s.${q("recordedAt")} AS ${q("recordedAt")}
       FROM ${q("tunnel_latency_stats")} s
       INNER JOIN (
         SELECT ${q("tunnelId")}, COALESCE(NULLIF(${q("seriesKey")}, ''), 'total') AS ${q("seriesKey")}, MAX(${q("id")}) AS ${q("id")}
           FROM ${q("tunnel_latency_stats")} WHERE ${q("tunnelId")} IN (${sqlPlaceholders(ids.length)})
          GROUP BY ${q("tunnelId")}, COALESCE(NULLIF(${q("seriesKey")}, ''), 'total')
       ) latest ON latest.${q("tunnelId")} = s.${q("tunnelId")} AND latest.${q("id")} = s.${q("id")}`,
    ids,
  );
  for (const row of rows) {
    const tunnelId = Number(row.tunnelId);
    if (!Number.isFinite(tunnelId) || tunnelId <= 0) continue;
    const item = { seriesKey: normalizeTunnelLatencySeriesKey(row.seriesKey), seriesLabel: row.seriesLabel ? String(row.seriesLabel) : null, ...mapLatencySampleRow(row) };
    const list = grouped.get(tunnelId);
    if (list) list.push(item); else grouped.set(tunnelId, [item]);
  }
  for (const series of grouped.values()) {
    series.sort((a, b) => {
      const [rankA, tieA] = tunnelLatencySeriesSortRank(a.seriesKey);
      const [rankB, tieB] = tunnelLatencySeriesSortRank(b.seriesKey);
      return (rankA - rankB) || (tieA - tieB) || a.seriesKey.localeCompare(b.seriesKey, "en");
    });
  }
  return grouped;
}

export async function getTunnelLatencyBranchSeriesForTotal(tunnelId: number, totalId: number) {
  const tid = Number(tunnelId), totId = Number(totalId);
  if (!await getDb() || !Number.isInteger(tid) || tid <= 0 || !Number.isInteger(totId) || totId <= 0) return [];
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(
    `SELECT s.${q("seriesKey")} AS ${q("seriesKey")}, s.${q("seriesLabel")} AS ${q("seriesLabel")}, s.${q("latencyMs")} AS ${q("latencyMs")},
            s.${q("isTimeout")} AS ${q("isTimeout")}, s.${q("probeCount")} AS ${q("probeCount")}, s.${q("probeSuccesses")} AS ${q("probeSuccesses")}, s.${q("recordedAt")} AS ${q("recordedAt")}
       FROM ${q("tunnel_latency_stats")} s
      WHERE s.${q("tunnelId")} = ?
        AND s.${q("id")} > COALESCE((SELECT MAX(previous.${q("id")}) FROM ${q("tunnel_latency_stats")} previous WHERE previous.${q("tunnelId")} = ? AND previous.${q("id")} < ? AND ${totalSeriesPredicate("previous")}), 0)
        AND s.${q("id")} < ? AND NOT ${totalSeriesPredicate("s")}
        AND EXISTS (SELECT 1 FROM ${q("tunnel_latency_stats")} current_total WHERE current_total.${q("id")} = ? AND current_total.${q("tunnelId")} = ? AND ${totalSeriesPredicate("current_total")})
      ORDER BY s.${q("id")} ASC`,
    [tid, tid, totId, totId, totId, tid],
  );
  return rows.map((row) => ({ ...mapLatencySampleRow(row), seriesKey: normalizeTunnelLatencySeriesKey(row.seriesKey), seriesLabel: row.seriesLabel ? String(row.seriesLabel) : null }));
}

async function queryRawLatencySamples(table: string, idColumn: string, id: number, since: Date, limit: number, extraCols: string[] = [], slowLogLabel?: string) {
  const q = quoteIdentifier;
  const startedAt = Date.now();
  const page = limitOffset(limit);
  const cols = ["latencyMs", "isTimeout", "probeCount", "probeSuccesses", "recordedAt", ...extraCols].map(q).join(", ");
  const rows = await queryRaw<any>(
    `SELECT ${cols} FROM ${q(table)} WHERE ${q(idColumn)} = ? AND ${q("recordedAt")} >= ? ORDER BY ${q("recordedAt")} DESC, ${q("id")} DESC ${page.sql}`,
    [id, epochSeconds(since), ...page.params],
  );
  const elapsedMs = Date.now() - startedAt;
  if (slowLogLabel && elapsedMs > 800) console.warn(`${slowLogLabel}=${id} rows=${rows.length} elapsedMs=${elapsedMs}`);
  return rows.reverse();
}

type LatencySeriesOpts = { since?: Date; until?: Date; limit?: number; bucketSeconds?: number; dayBoundaries?: Date[]; includeTrend?: boolean };

export async function getTunnelLatencySeries(tunnelId: number, opts: LatencySeriesOpts = {}) {
  if (!await getDb()) return [];
  const since = opts.since ?? new Date(Date.now() - 24 * 3_600_000);
  if (opts.bucketSeconds) {
    const rows = await queryLatencyChartBuckets("tunnel_latency_stats", "tunnelId", [tunnelId], since, opts.bucketSeconds, opts.until, opts.dayBoundaries, opts.includeTrend);
    return rows.reverse().map((row) => ({ ...mapLatencyChartBucket(row), seriesKey: String(row.seriesKey || "total"), seriesLabel: row.seriesLabel ? String(row.seriesLabel) : null }));
  }
  const rows = await queryRawLatencySamples("tunnel_latency_stats", "tunnelId", tunnelId, since, clampPositiveInt(opts.limit, 20_000, 50_000), ["seriesKey", "seriesLabel"], "[TunnelLatency] slow tunnel");
  return rows.map((row) => ({ ...mapLatencySampleRow(row), seriesKey: String(row.seriesKey || "").trim() || "total", seriesLabel: row.seriesLabel ? String(row.seriesLabel) : null }));
}

export async function insertForwardGroupLatencyStat(stat: InsertForwardGroupLatencyStat) {
  const db = await getDb();
  if (db) await db.insert(forwardGroupLatencyStats).values(withProbeCounts(stat) as InsertForwardGroupLatencyStat);
}

export async function getForwardGroupLatencySeries(groupId: number, opts: LatencySeriesOpts = {}) {
  if (!await getDb()) return [];
  const since = opts.since ?? new Date(Date.now() - 24 * 3_600_000);
  if (opts.bucketSeconds) {
    return (await queryLatencyChartBuckets("forward_group_latency_stats", "groupId", [groupId], since, opts.bucketSeconds, opts.until, opts.dayBoundaries, opts.includeTrend)).reverse().map(mapLatencyChartBucket);
  }
  return (await queryRawLatencySamples("forward_group_latency_stats", "groupId", groupId, since, clampPositiveInt(opts.limit, 2880, 10_000), [], "[ForwardGroupLatency] slow group")).map(mapLatencySampleRow);
}

async function selectNonChainLatencyChildId(children: ForwardGroupLatencyChildRow[]) {
  if (children.length === 0) return null;
  const groupId = Number(children[0].groupId || 0);
  const groupChildren = children.filter((r) => r.groupId === groupId);
  const [active, first] = await Promise.all([getActiveMemberByGroup([groupId]), getFirstEnabledMemberByGroup([groupId])]);
  return selectPreferredForwardGroupLatencyChild(groupChildren, [Number(active.get(groupId) || 0), Number(first.get(groupId)?.id || 0)])?.id ?? null;
}

export async function getTcpingSeriesByRule(ruleId: number, opts: LatencySeriesOpts = {}) {
  const db = await getDb();
  if (!db) return [];
  const since = opts.since ?? new Date(Date.now() - 24 * 3_600_000);
  const limit = clampPositiveInt(opts.limit, 2880, 10_000);
  const chainGroupId = await getChainGroupIdForTemplateRule(ruleId);
  if (chainGroupId) {
    const groupSeries = await getForwardGroupLatencySeries(chainGroupId, { ...opts, since, limit });
    if (groupSeries.length > 0) return groupSeries;
  }
  let seriesRuleId = ruleId;
  const childRows = await db.select({
    id: forwardRules.id, groupId: forwardRules.forwardGroupId, memberId: forwardRules.forwardGroupMemberId,
  }).from(forwardRules).where(and(eq(forwardRules.forwardGroupRuleId, ruleId), eq(forwardRules.pendingDelete, false))).orderBy(asc(forwardRules.id)) as any[];
  if (childRows.length > 0) {
    const groupModeById = await getForwardGroupModeMap(childRows.map((r) => Number(r.groupId || 0)));
    const chainChildren = childRows.filter((r) => groupModeById.get(Number(r.groupId || 0)) === "chain");
    if (chainChildren.length > 0) {
      const childIds = uniquePositiveIds(chainChildren.map((r) => r.id));
      const q = quoteIdentifier;
      const page = limitOffset(Math.max(limit * childIds.length, limit));
      const rawRows = opts.bucketSeconds
        ? (await queryLatencyChartBuckets("tcping_stats", "ruleId", childIds, since, opts.bucketSeconds, opts.until, opts.dayBoundaries, opts.includeTrend))
          .map((row) => ({ ...row, isTimeout: Number(row.probeSuccesses) <= 0 }))
        : await queryRaw<any>(
          `SELECT ${q("ruleId")}, ${q("latencyMs")}, ${q("isTimeout")}, ${q("probeCount")}, ${q("probeSuccesses")}, ${q("recordedAt")}
             FROM ${q("tcping_stats")} WHERE ${q("ruleId")} IN (${sqlPlaceholders(childIds.length)}) AND ${q("recordedAt")} >= ?
            ORDER BY ${q("recordedAt")} DESC, ${q("id")} DESC ${page.sql}`,
          [...childIds, epochSeconds(since), ...page.params],
        );
      const bucketMs = opts.bucketSeconds ? opts.bucketSeconds * 1000 : 30_000;
      const byBucket = new Map<number, { latencyMs: number; count: number; probeCount: number; probeSuccesses: number; recordedAt: Date; minLatencyMs: number | null; maxLatencyMs: number | null; dayStart?: number }>();
      for (const row of (rawRows as any[]).reverse()) {
        const at = rowDate(row.recordedAt);
        const key = opts.bucketSeconds ? Number(row.bucketStart) * 1000 : Math.floor(at.getTime() / bucketMs) * bucketMs;
        const prev = byBucket.get(key) || {
          latencyMs: 0, count: 0, probeCount: 0, probeSuccesses: 0, recordedAt: at,
          minLatencyMs: null, maxLatencyMs: null, dayStart: row.dayStart == null ? undefined : Number(row.dayStart) * 1000,
        };
        const rawProbeCount = Number(row.probeCount);
        const probeCount = Number.isSafeInteger(rawProbeCount) && rawProbeCount >= 1 && rawProbeCount <= (opts.bucketSeconds ? 1_000_000_000 : 1024) ? rawProbeCount : 1;
        const rawSuccesses = Number(row.probeSuccesses);
        let probeSuccesses = Number.isInteger(rawSuccesses) ? Math.max(0, Math.min(probeCount, rawSuccesses)) : (rowBool(row.isTimeout) ? 0 : probeCount);
        if (!rowBool(row.isTimeout) && probeSuccesses === 0) probeSuccesses = probeCount;
        prev.probeCount += probeCount;
        prev.probeSuccesses += probeSuccesses;
        if (probeSuccesses > 0 && row.latencyMs != null) {
          prev.latencyMs += Number(row.latencyMs) || 0;
          prev.minLatencyMs = (prev.minLatencyMs ?? 0) + Number(row.minLatencyMs ?? row.latencyMs);
          prev.maxLatencyMs = (prev.maxLatencyMs ?? 0) + Number(row.maxLatencyMs ?? row.latencyMs);
        }
        prev.count += 1;
        if (at.getTime() > new Date(prev.recordedAt).getTime()) prev.recordedAt = at;
        byBucket.set(key, prev);
      }
      return Array.from(byBucket.entries()).sort((a, b) => a[0] - b[0]).slice(-limit).map(([key, b]) => {
        const totalProbeCount = Math.max(1, b.probeCount + Math.max(0, childIds.length - b.count));
        const probeSuccesses = Math.max(0, Math.min(totalProbeCount, b.probeSuccesses));
        const isTimeout = probeSuccesses <= 0;
        return {
          latencyMs: isTimeout ? null : b.latencyMs, isTimeout, probeCount: totalProbeCount, probeSuccesses,
          recordedAt: b.recordedAt, dayStart: opts.dayBoundaries ? b.dayStart ?? Number(key) : undefined,
          minLatencyMs: b.minLatencyMs, maxLatencyMs: b.maxLatencyMs,
        };
      });
    }
    const nonChainChildren: ForwardGroupLatencyChildRow[] = childRows
      .map((r) => ({ id: Number(r.id || 0), groupId: Number(r.groupId || 0), memberId: Number(r.memberId || 0) }))
      .filter((r) => r.id > 0 && groupModeById.get(r.groupId) !== "chain");
    const selectedId = await selectNonChainLatencyChildId(nonChainChildren);
    if (selectedId) seriesRuleId = selectedId;
  }
  if (opts.bucketSeconds) {
    return (await queryLatencyChartBuckets("tcping_stats", "ruleId", [seriesRuleId], since, opts.bucketSeconds, opts.until, opts.dayBoundaries, opts.includeTrend)).reverse().map(mapLatencyChartBucket);
  }
  return (await queryRawLatencySamples("tcping_stats", "ruleId", seriesRuleId, since, limit)).map(mapLatencySampleRow);
}

export async function getGlobalTcpingSeries(opts: { bucketMinutes?: number; since?: Date; userId?: number } = {}) {
  if (!await getDb()) return [];
  const bucketSec = clampPositiveInt(opts.bucketMinutes, 1, 60) * 60;
  const since = opts.since ?? new Date(Date.now() - 24 * 3_600_000);
  const q = quoteIdentifier;
  const conditions = [`s.${q("recordedAt")} >= ?`];
  const params: any[] = [epochSeconds(since)];
  if (opts.userId) { conditions.push(`fr.${q("userId")} = ?`); params.push(opts.userId); }
  const bucketExpr = bucketExprSql("s", bucketSec);
  const cnt = `CASE WHEN s.${q("probeCount")} BETWEEN 1 AND 1024 THEN s.${q("probeCount")} ELSE 1 END`;
  const succ = `CASE WHEN s.${q("isTimeout")} = ${boolLiteral(true)} AND (s.${q("probeSuccesses")} IS NULL OR s.${q("probeSuccesses")} <= 0) THEN 0
    WHEN s.${q("probeSuccesses")} > 0 THEN CASE WHEN s.${q("probeSuccesses")} > (${cnt}) THEN (${cnt}) ELSE s.${q("probeSuccesses")} END
    WHEN s.${q("isTimeout")} = ${boolLiteral(true)} THEN 0 ELSE (${cnt}) END`;
  const okLatency = `CASE WHEN (${succ}) > 0 AND s.${q("latencyMs")} IS NOT NULL THEN s.${q("latencyMs")} END`;
  const rows = await queryRaw<any>(
    `SELECT ${bucketExpr} AS ${q("bucket")},
            COALESCE(AVG(${okLatency}), 0) AS ${q("avgLatency")}, COALESCE(MAX(${okLatency}), 0) AS ${q("maxLatency")},
            COALESCE(MIN(${okLatency}), 0) AS ${q("minLatency")}, SUM((${cnt}) - (${succ})) AS ${q("timeoutCount")}, SUM(${cnt}) AS ${q("totalCount")}
       FROM ${q("tcping_stats")} s ${opts.userId ? `INNER JOIN ${q("forward_rules")} fr ON fr.${q("id")} = s.${q("ruleId")}` : ""}
      WHERE ${conditions.join(" AND ")} GROUP BY ${bucketExpr} ORDER BY ${q("bucket")} ASC`,
    params,
  );
  return rows.map((r: any) => ({
    bucket: new Date(Number(r.bucket) * 1000), avgLatency: Math.round(numeric(r.avgLatency)),
    maxLatency: numeric(r.maxLatency), minLatency: numeric(r.minLatency),
    timeoutCount: numeric(r.timeoutCount), totalCount: numeric(r.totalCount),
  }));
}

export async function getTcpingProbeStatisticsByRule(ruleId: number, since: Date, until?: Date) {
  const db = await getDb();
  if (!db) return getProbeCounterStatistics("rule", [], since, until);
  const chainGroupId = await getChainGroupIdForTemplateRule(ruleId);
  if (chainGroupId) return getProbeCounterStatistics("forwardGroup", chainGroupId, since, until);
  const children = await db.select({
    id: forwardRules.id, groupId: forwardRules.forwardGroupId, memberId: forwardRules.forwardGroupMemberId,
  }).from(forwardRules).where(and(eq(forwardRules.forwardGroupRuleId, ruleId), eq(forwardRules.pendingDelete, false))).orderBy(asc(forwardRules.id)) as any[];
  if (!children.length) return getProbeCounterStatistics("rule", ruleId, since, until);
  const modes = await getForwardGroupModeMap(children.map((r) => Number(r.groupId || 0)));
  const chain = children.filter((r) => modes.get(Number(r.groupId)) === "chain");
  if (chain.length) return getProbeCounterStatistics("forwardGroup", Number(chain[0].groupId), since, until);
  const selectedId = await selectNonChainLatencyChildId(children.map((r) => ({ id: Number(r.id), groupId: Number(r.groupId), memberId: Number(r.memberId) })));
  return getProbeCounterStatistics("rule", selectedId || ruleId, since, until);
}

export async function cleanOldTcpingStats(retainHours: number = LATENCY_HISTORY_HOURS) {
  if (!await getDb()) return;
  const cutoff = retentionCutoffSeconds(retainHours);
  await deleteExpiredHistoryRows("tcping_stats", "recordedAt", cutoff);
  await deleteExpiredHistoryRows("forward_group_latency_stats", "recordedAt", cutoff);
  await deleteExpiredHistoryRows("probe_counter_snapshots", "recordedAt", cutoff);
}

export async function cleanOldTunnelLatencyStats(retainHours: number = LATENCY_HISTORY_HOURS) {
  if (!await getDb()) return;
  const cutoff = retentionCutoffSeconds(retainHours);
  await deleteExpiredHistoryRows("tunnel_latency_stats", "recordedAt", cutoff);
}

export type TimedOutForwardTest = {
  id: number; ruleId: number; hostId: number; message: string | null;
  requestMessage?: string | null; batchId?: string | null; timeoutSeconds?: number;
};

type ActiveForwardTestCandidate = TimedOutForwardTest & {
  status: string; createdAt: number; updatedAt: number; firstDispatchedAt?: number | null;
};

export async function timeoutStaleForwardTests(
  ttlSeconds: number = 60,
  timeoutForTest?: (test: TimedOutForwardTest) => number,
): Promise<TimedOutForwardTest[]> {
  if (!await getDb()) return [];
  const baseTimeoutSeconds = Math.max(1, Math.floor(Number(ttlSeconds) || 60));
  const nowMs = Date.now(), nowSec = Math.floor(nowMs / 1000);
  const baseCutoffSec = Math.floor((nowMs - baseTimeoutSeconds * 1000) / 1000);
  const maxLifetimeCutoff = nowSec - SELF_TEST_MAX_LIFETIME_SECONDS;
  const q = quoteIdentifier;
  const staleCond = `((${q("status")} = 'pending' AND ${q("createdAt")} < ?) OR (${q("status")} = 'running' AND COALESCE(${q("firstDispatchedAt")}, ${q("updatedAt")}) < ?) OR (${q("status")} IN ('pending', 'running') AND ${q("createdAt")} < ?))`;
  const candidates = await queryRaw<ActiveForwardTestCandidate>(
    `SELECT ${["id", "ruleId", "hostId", "message", "requestMessage", "batchId", "firstDispatchedAt", "status", "createdAt", "updatedAt"].map(q).join(", ")}
       FROM ${q("forward_tests")} WHERE ${staleCond}`,
    [baseCutoffSec, baseCutoffSec, maxLifetimeCutoff],
  );
  if (candidates.length === 0) return [];
  const timeoutById = new Map<number, number>();
  for (const c of candidates) {
    const id = Number(c.id);
    if (!Number.isFinite(id) || id <= 0) continue;
    const req = Number(timeoutForTest?.(c));
    const effectiveTimeout = Number.isFinite(req) && req > 0 ? Math.max(baseTimeoutSeconds, Math.floor(req)) : baseTimeoutSeconds;
    const refSec = String(c.status) === "running" ? Number(c.firstDispatchedAt ?? c.updatedAt) : Number(c.createdAt);
    const cutoffSec = Math.floor((nowMs - effectiveTimeout * 1000) / 1000);
    const lifetimeExceeded = Number(c.createdAt) < maxLifetimeCutoff;
    if (!lifetimeExceeded && (!Number.isFinite(refSec) || refSec >= cutoffSec)) continue;
    timeoutById.set(id, effectiveTimeout);
  }
  if (timeoutById.size === 0) return [];
  const messageExpr = getDatabaseKind() === "mysql"
    ? "CONCAT('自测超时：Agent 未在', ?, '秒内上报结果，请检查 Agent 是否在线或已升级到最新版本')"
    : "('自测超时：Agent 未在' || ? || '秒内上报结果，请检查 Agent 是否在线或已升级到最新版本')";
  const changedIds: number[] = [];
  for (const [id, effectiveTimeout] of timeoutById) {
    const cutoffSec = Math.floor((nowMs - effectiveTimeout * 1000) / 1000);
    const info = await executeRaw(
      `UPDATE ${q("forward_tests")} SET ${q("status")} = 'timeout', ${q("message")} = COALESCE(NULLIF(${q("message")}, ''), ${messageExpr}), ${q("updatedAt")} = ?
        WHERE ${q("id")} = ? AND ${staleCond}`,
      [effectiveTimeout, nowSec, id, cutoffSec, cutoffSec, maxLifetimeCutoff],
    );
    if (rawAffectedRows(info) > 0) changedIds.push(id);
  }
  if (changedIds.length === 0) return [];
  const timedOut = await queryRaw<TimedOutForwardTest>(
    `SELECT ${["id", "ruleId", "hostId", "message", "requestMessage", "batchId"].map(q).join(", ")}
       FROM ${q("forward_tests")} WHERE ${q("id")} IN (${sqlPlaceholders(changedIds.length)}) AND ${q("status")} = 'timeout' AND ${q("updatedAt")} = ?`,
    [...changedIds, nowSec],
  );
  return timedOut.map((test) => ({ ...test, timeoutSeconds: timeoutById.get(Number(test.id)) || baseTimeoutSeconds }));
}
