import { desc, eq } from "drizzle-orm";
import { hostMetrics, InsertHostMetric } from "../../drizzle/schema";
import { executeRaw, getDb, getDatabaseKind, nowDate, queryRaw, registerDatabaseCloseHook, withDatabaseTransaction } from "../dbRuntime";
import { boolLiteral, quoteIdentifier } from "../dbCompat";
import { epochSeconds, inChunks, rowDate, sqlPlaceholders, uniquePositiveIds } from "./repositoryUtils";
import { appendPanelLog } from "../_core/panelLogger";
import { reconcileHostTrafficPolicy } from "../hostTrafficPolicy";
import { deleteExpiredHistoryRows } from "./historyRetention";
import { hostNetworkSpeed } from "../../shared/hostNetworkSpeed";
import { hostNetworkLive } from "../hostNetworkLive";

const LATEST_METRIC_HOST_BATCH_SIZE = 100;
const HOST_TRAFFIC_COLUMNS = [
  "id", "hostId", "bytesIn", "bytesOut", "lastSystemIn", "lastSystemOut",
  "lastDeltaIn", "lastDeltaOut", "lastReportedAt", "resetAt", "createdAt", "updatedAt",
] as const;

const numeric = (value: unknown) => Number(value) || 0;
const optNum = (value: unknown) => (value == null ? null : numeric(value));

async function queryLatestHostMetricRows(hostIds: number[], columns: readonly string[]) {
  const q = quoteIdentifier;
  const sortedHostIds = [...hostIds].sort((a, b) => a - b);
  const innerColumns = columns.map(q).join(", ");
  const outerColumns = columns.map((c) => `recent.${q(c)}`).join(", ");
  const rows: any[] = [];
  for (const batch of inChunks(sortedHostIds, LATEST_METRIC_HOST_BATCH_SIZE)) {
    const perHostQueries = batch.map(() =>
      `SELECT ${outerColumns} FROM (SELECT ${innerColumns} FROM ${q("host_metrics")} WHERE ${q("hostId")} = ? ORDER BY ${q("recordedAt")} DESC, ${q("id")} DESC LIMIT 2) recent`,
    );
    const batchRows = await queryRaw<any>(
      `SELECT combined.* FROM (${perHostQueries.join("\nUNION ALL\n")}) combined
        ORDER BY combined.${q("hostId")} ASC, combined.${q("recordedAt")} DESC, combined.${q("id")} DESC`,
      batch,
    );
    rows.push(...batchRows);
  }
  let previousHostId = 0;
  let rank = 0;
  return rows.map((row) => {
    const hostId = Number(row?.hostId || 0);
    if (hostId !== previousHostId) { previousHostId = hostId; rank = 0; }
    rank += 1;
    return { ...row, rn: rank };
  });
}

// ==================== Host Metrics Queries ====================

export async function insertHostMetric(metric: InsertHostMetric) {
  const db = await getDb();
  if (db) await db.insert(hostMetrics).values(metric);
}

export async function cleanOldHostMetrics(retainHours: number = 72) {
  if (!await getDb()) return;
  const cutoff = Math.floor((Date.now() - Math.max(1, Math.floor(Number(retainHours) || 0)) * 3_600_000) / 1000);
  await deleteExpiredHistoryRows("host_metrics", "recordedAt", cutoff);
}

export async function getLatestHostMetrics(hostId: number, limit = 60) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(hostMetrics).where(eq(hostMetrics.hostId, hostId))
    .orderBy(desc(hostMetrics.recordedAt), desc(hostMetrics.id)).limit(limit);
}

export async function getLatestHostMetricRows(hostIds?: number[]) {
  if (!await getDb()) return [];
  const ids = uniquePositiveIds(hostIds);
  if (ids.length === 0) return [];
  const rows = await queryLatestHostMetricRows(ids, [
    "id", "hostId", "cpuUsage", "load1", "load5", "load15", "memoryUsage", "memoryUsed", "swapUsage",
    "swapUsed", "swapTotal", "networkIn", "networkOut", "diskUsage", "diskUsed", "diskTotal", "uptime", "recordedAt",
  ]).catch(() => []);
  const byHost = new Map<number, any[]>();
  for (const row of rows as any[]) {
    const hostId = Number(row?.hostId || 0);
    if (hostId <= 0) continue;
    const item = {
      id: Number(row?.id || 0), hostId,
      cpuUsage: optNum(row?.cpuUsage), load1: optNum(row?.load1), load5: optNum(row?.load5), load15: optNum(row?.load15),
      memoryUsage: optNum(row?.memoryUsage), memoryUsed: optNum(row?.memoryUsed),
      swapUsage: optNum(row?.swapUsage), swapUsed: optNum(row?.swapUsed), swapTotal: optNum(row?.swapTotal),
      networkIn: optNum(row?.networkIn), networkOut: optNum(row?.networkOut),
      diskUsage: optNum(row?.diskUsage), diskUsed: optNum(row?.diskUsed), diskTotal: optNum(row?.diskTotal),
      uptime: optNum(row?.uptime), recordedAt: rowDate(row?.recordedAt),
      rn: Math.max(1, Math.floor(Number(row?.rn || 0))),
    };
    const bucket = byHost.get(hostId);
    if (bucket) bucket.push(item); else byHost.set(hostId, [item]);
  }
  return Array.from(byHost.values()).map((bucket) => {
    const [latest, previous] = bucket.sort((a, b) => a.rn - b.rn);
    if (!latest) return null;
    const speed = hostNetworkSpeed(latest, previous);
    return hostNetworkLive.merge({ ...latest, networkSpeedIn: speed.in, networkSpeedOut: speed.out });
  }).filter(Boolean);
}

type LatestHostMetricSnapshot = {
  id: number; hostId: number; networkIn: number | null; networkOut: number | null;
  uptime?: number | null; recordedAt: Date; rn: number;
};

export async function getLatestHostMetricSnapshots(hostIds?: number[]) {
  if (!await getDb()) return [] as LatestHostMetricSnapshot[];
  const ids = uniquePositiveIds(hostIds);
  if (ids.length === 0) return [];
  const rows = await queryLatestHostMetricRows(ids, ["id", "hostId", "networkIn", "networkOut", "uptime", "recordedAt"]).catch(() => []);
  const mapped: LatestHostMetricSnapshot[] = (rows as any[]).map((row) => ({
    id: Number(row?.id || 0), hostId: Number(row?.hostId || 0),
    networkIn: optNum(row?.networkIn), networkOut: optNum(row?.networkOut),
    uptime: optNum(row?.uptime), recordedAt: rowDate(row?.recordedAt),
    rn: Math.max(1, Math.floor(Number(row?.rn || 0))),
  })).filter((row) => row.hostId > 0);
  return ids.flatMap((hostId) => hostNetworkLive.snapshots(hostId) || mapped.filter((row) => row.hostId === hostId))
    .sort((a, b) => a.hostId - b.hostId || a.rn - b.rn);
}

export function summarizeHostInstantTraffic(rows: LatestHostMetricSnapshot[]) {
  const byHost = new Map<number, LatestHostMetricSnapshot[]>();
  for (const row of rows) {
    const bucket = byHost.get(row.hostId);
    if (bucket) bucket.push(row); else byHost.set(row.hostId, [row]);
  }
  let currentTrafficIn = 0, currentTrafficOut = 0, measuredHosts = 0, measuredIn = 0, measuredOut = 0;
  for (const bucket of byHost.values()) {
    if (bucket.length < 2) continue;
    const [latest, previous] = bucket.sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime() || b.id - a.id);
    const speed = hostNetworkSpeed(latest, previous);
    currentTrafficIn += speed.in ?? 0;
    currentTrafficOut += speed.out ?? 0;
    if (speed.in !== null) measuredIn += 1;
    if (speed.out !== null) measuredOut += 1;
    if (speed.in !== null || speed.out !== null) measuredHosts += 1;
  }
  return {
    currentTrafficIn: measuredIn ? currentTrafficIn : null,
    currentTrafficOut: measuredOut ? currentTrafficOut : null,
    currentTrafficTotal: measuredHosts ? currentTrafficIn + currentTrafficOut : null,
    measuredHosts,
  };
}

type HostTrafficSample = { bytesIn?: number; bytesOut?: number; reportedAt?: Date };
export type HostTrafficMeasureMode = "outbound" | "both" | "max";

const hostTrafficBaselineCache = new Map<number, { bytesIn: number; bytesOut: number }>();
registerDatabaseCloseHook(() => { hostTrafficBaselineCache.clear(); });

export function nonNegativeCounter(value: unknown) {
  const n = Number(value);
  return !Number.isFinite(n) || n <= 0 ? 0 : Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

export function allocateHostTrafficCorrection(
  current: { bytesIn?: unknown; bytesOut?: unknown },
  usedBytes: unknown,
  measureMode: HostTrafficMeasureMode,
) {
  const bytesIn = nonNegativeCounter(current?.bytesIn);
  const bytesOut = nonNegativeCounter(current?.bytesOut);
  const target = nonNegativeCounter(usedBytes);
  if (measureMode === "outbound") return { bytesIn, bytesOut: target };
  if (measureMode === "max") {
    if (Math.max(bytesIn, bytesOut) === 0) return { bytesIn: 0, bytesOut: target };
    return bytesIn >= bytesOut
      ? { bytesIn: target, bytesOut: Math.min(target, Math.floor(target * (bytesOut / bytesIn))) }
      : { bytesIn: Math.min(target, Math.floor(target * (bytesIn / bytesOut))), bytesOut: target };
  }
  const total = bytesIn + bytesOut;
  if (total === 0) return { bytesIn: 0, bytesOut: target };
  const correctedIn = Math.min(target, Math.floor(target * (bytesIn / total)));
  return { bytesIn: correctedIn, bytesOut: target - correctedIn };
}

function nullableRowDate(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return value instanceof Date ? value : new Date(n * 1000);
}

function zeroHostTraffic(hostId: number) {
  return {
    id: 0, hostId, bytesIn: 0, bytesOut: 0,
    lastSystemIn: null as number | null, lastSystemOut: null as number | null,
    lastDeltaIn: 0, lastDeltaOut: 0,
    lastReportedAt: null as Date | null, resetAt: null as Date | null,
    createdAt: null as Date | null, updatedAt: null as Date | null,
  };
}

function mapHostTrafficRow(row: any, fallbackHostId = 0) {
  return {
    id: Number(row?.id || 0),
    hostId: Number(row?.hostId || fallbackHostId || 0),
    bytesIn: nonNegativeCounter(row?.bytesIn),
    bytesOut: nonNegativeCounter(row?.bytesOut),
    lastSystemIn: row?.lastSystemIn == null ? null : nonNegativeCounter(row.lastSystemIn),
    lastSystemOut: row?.lastSystemOut == null ? null : nonNegativeCounter(row.lastSystemOut),
    lastDeltaIn: nonNegativeCounter(row?.lastDeltaIn),
    lastDeltaOut: nonNegativeCounter(row?.lastDeltaOut),
    lastReportedAt: nullableRowDate(row?.lastReportedAt),
    resetAt: nullableRowDate(row?.resetAt),
    createdAt: nullableRowDate(row?.createdAt),
    updatedAt: nullableRowDate(row?.updatedAt),
  };
}

async function getHostTrafficRow(hostId: number) {
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(
    `SELECT ${HOST_TRAFFIC_COLUMNS.map(q).join(", ")} FROM ${q("host_traffic_counters")} WHERE ${q("hostId")} = ? LIMIT 1`,
    [hostId],
  ).catch(() => []);
  return rows[0] || null;
}

async function upsertHostTrafficCounter(
  cols: string[],
  values: unknown[],
  buildUpdates: (ctx: { current: (col: string) => string; incoming: (col: string) => string }) => string[],
) {
  const q = quoteIdentifier;
  const kind = getDatabaseKind();
  const isMysql = kind === "mysql";
  const excluded = kind === "postgresql" ? "EXCLUDED" : "excluded";
  const current = (col: string) => (kind === "postgresql" ? `${q("host_traffic_counters")}.${q(col)}` : q(col));
  const incoming = (col: string) => (isMysql ? `VALUES(${q(col)})` : `${excluded}.${q(col)}`);
  const conflict = isMysql ? "ON DUPLICATE KEY UPDATE" : `ON CONFLICT (${q("hostId")}) DO UPDATE SET`;
  await executeRaw(
    `INSERT INTO ${q("host_traffic_counters")} (${cols.map(q).join(", ")}) VALUES (${sqlPlaceholders(cols.length)}) ${conflict} ${buildUpdates({ current, incoming }).join(", ")}`,
    values,
  );
}

export async function recordHostTrafficSample(hostId: number, sample: HostTrafficSample) {
  const id = Number(hostId);
  if (!await getDb() || !Number.isFinite(id) || id <= 0) return null;
  const systemIn = nonNegativeCounter(sample.bytesIn);
  const systemOut = nonNegativeCounter(sample.bytesOut);
  const nowSec = epochSeconds(sample.reportedAt || nowDate());
  const previous = hostTrafficBaselineCache.get(id);
  if (previous && (systemIn < previous.bytesIn || systemOut < previous.bytesOut)) {
    appendPanelLog("warn", `[HostTraffic] counter baseline reset host=${id} prevIn=${previous.bytesIn} nextIn=${systemIn} prevOut=${previous.bytesOut} nextOut=${systemOut}`);
  }
  hostTrafficBaselineCache.set(id, { bytesIn: systemIn, bytesOut: systemOut });

  const q = quoteIdentifier;
  await upsertHostTrafficCounter(
    ["hostId", "bytesIn", "bytesOut", "lastSystemIn", "lastSystemOut", "lastDeltaIn", "lastDeltaOut", "lastReportedAt", "createdAt", "updatedAt"],
    [id, 0, 0, systemIn, systemOut, 0, 0, nowSec, nowSec, nowSec],
    ({ current, incoming }) => {
      const delta = (dir: "In" | "Out") =>
        `CASE WHEN ${current(`lastSystem${dir}`)} IS NOT NULL AND ${incoming(`lastSystem${dir}`)} >= ${current(`lastSystem${dir}`)} THEN ${incoming(`lastSystem${dir}`)} - ${current(`lastSystem${dir}`)} ELSE 0 END`;
      return [
        `${q("bytesIn")} = ${current("bytesIn")} + ${delta("In")}`,
        `${q("bytesOut")} = ${current("bytesOut")} + ${delta("Out")}`,
        `${q("lastDeltaIn")} = ${delta("In")}`,
        `${q("lastDeltaOut")} = ${delta("Out")}`,
        `${q("lastSystemIn")} = ${incoming("lastSystemIn")}`,
        `${q("lastSystemOut")} = ${incoming("lastSystemOut")}`,
        `${q("lastReportedAt")} = ${incoming("lastReportedAt")}`,
        `${q("updatedAt")} = ${incoming("updatedAt")}`,
      ];
    },
  );
  await reconcileHostTrafficPolicy(id);
  return null;
}

export async function getHostTraffic(hostId: number) {
  const id = Number(hostId);
  if (!await getDb()) return zeroHostTraffic(id || 0);
  if (!Number.isFinite(id) || id <= 0) return zeroHostTraffic(0);
  const row = await getHostTrafficRow(id);
  return row ? mapHostTrafficRow(row, id) : zeroHostTraffic(id);
}

export async function getHostTrafficSummary(hostIds?: number[]) {
  if (!await getDb()) return [];
  const hasHostFilter = Array.isArray(hostIds);
  const ids = uniquePositiveIds(hostIds);
  if (hasHostFilter && ids.length === 0) return [];
  const q = quoteIdentifier;
  const where = hasHostFilter ? `WHERE ${q("hostId")} IN (${sqlPlaceholders(ids.length)})` : "";
  const rows = await queryRaw<any>(
    `SELECT ${HOST_TRAFFIC_COLUMNS.map(q).join(", ")} FROM ${q("host_traffic_counters")} ${where} ORDER BY ${q("hostId")} ASC`,
    ids,
  ).catch(() => []);
  const mapped = (rows as any[]).map((row) => mapHostTrafficRow(row));
  if (!hasHostFilter) return mapped;
  const byHost = new Map(mapped.map((row) => [row.hostId, row]));
  return ids.map((id) => byHost.get(id) || zeroHostTraffic(id));
}

export async function resetHostTraffic(hostId: number) {
  if (!await getDb()) return zeroHostTraffic(Number(hostId) || 0);
  return withDatabaseTransaction(async () => {
    const id = Number(hostId);
    if (!Number.isFinite(id) || id <= 0) return zeroHostTraffic(0);
    const nowSec = epochSeconds(nowDate());
    const q = quoteIdentifier;
    await executeRaw(`UPDATE ${q("hosts")} SET ${q("trafficShutdownTriggered")} = ${boolLiteral(false)} WHERE ${q("id")} = ?`, [id]);
    await upsertHostTrafficCounter(
      ["hostId", "bytesIn", "bytesOut", "lastDeltaIn", "lastDeltaOut", "resetAt", "createdAt", "updatedAt"],
      [id, 0, 0, 0, 0, nowSec, nowSec, nowSec],
      ({ incoming }) => [
        `${q("bytesIn")} = 0`, `${q("bytesOut")} = 0`, `${q("lastDeltaIn")} = 0`, `${q("lastDeltaOut")} = 0`,
        `${q("resetAt")} = ${incoming("resetAt")}`, `${q("updatedAt")} = ${incoming("updatedAt")}`,
      ],
    );
    await reconcileHostTrafficPolicy(id);
    return getHostTraffic(id);
  });
}

export async function correctHostTraffic(hostId: number, usedBytes: number, measureMode: HostTrafficMeasureMode) {
  const id = Number(hostId);
  if (!await getDb()) return zeroHostTraffic(id || 0);
  if (!Number.isFinite(id) || id <= 0) return zeroHostTraffic(0);
  const corrected = allocateHostTrafficCorrection((await getHostTrafficRow(id)) || {}, usedBytes, measureMode);
  const nowSec = epochSeconds(nowDate());
  const q = quoteIdentifier;
  await upsertHostTrafficCounter(
    ["hostId", "bytesIn", "bytesOut", "lastDeltaIn", "lastDeltaOut", "createdAt", "updatedAt"],
    [id, corrected.bytesIn, corrected.bytesOut, 0, 0, nowSec, nowSec],
    ({ incoming }) => [
      `${q("bytesIn")} = ${incoming("bytesIn")}`, `${q("bytesOut")} = ${incoming("bytesOut")}`,
      `${q("lastDeltaIn")} = 0`, `${q("lastDeltaOut")} = 0`, `${q("updatedAt")} = ${incoming("updatedAt")}`,
    ],
  );
  await reconcileHostTrafficPolicy(id);
  return getHostTraffic(id);
}
