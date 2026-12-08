import { desc, eq } from "drizzle-orm";
import { hostMetrics, InsertHostMetric } from "../../drizzle/schema";
import { executeRaw, getDb, getDatabaseKind, nowDate, queryRaw, registerDatabaseCloseHook, withDatabaseTransaction } from "../dbRuntime";
import { boolLiteral, quoteIdentifier } from "../dbCompat";
import { epochSeconds } from "./repositoryUtils";
import { appendPanelLog } from "../_core/panelLogger";
import { reconcileHostTrafficPolicy } from "../hostTrafficPolicy";
import { deleteExpiredHistoryRows } from "./historyRetention";
import { hostNetworkSpeed } from "../../shared/hostNetworkSpeed";
import { hostNetworkLive } from "../hostNetworkLive";

const LATEST_METRIC_HOST_BATCH_SIZE = 100;

function rowDate(value: unknown) {
  if (value instanceof Date) return value;
  const n = Number(value || 0);
  return new Date(n * 1000);
}

function numeric(value: unknown) {
  return Number(value) || 0;
}

function retentionCutoffSeconds(retainHours: number) {
  const hours = Math.max(1, Math.floor(Number(retainHours) || 0));
  return Math.floor((Date.now() - hours * 60 * 60 * 1000) / 1000);
}

async function queryLatestHostMetricRows(
  hostIds: number[],
  columns: readonly string[],
) {
  const q = quoteIdentifier;

  // Seek the last two samples per host on every dialect. Window-ranking the
  // entire retained history makes a tiny live summary grow with history size.
  const sortedHostIds = [...hostIds].sort((a, b) => a - b);
  const rows: any[] = [];
  for (let offset = 0; offset < sortedHostIds.length; offset += LATEST_METRIC_HOST_BATCH_SIZE) {
    const batch = sortedHostIds.slice(offset, offset + LATEST_METRIC_HOST_BATCH_SIZE);
    const innerColumns = columns.map((column) => q(column)).join(", ");
    const outerColumns = columns.map((column) => `recent.${q(column)}`).join(", ");
    const perHostQueries = batch.map(() => (
      `SELECT ${outerColumns}
         FROM (
           SELECT ${innerColumns}
             FROM ${q("host_metrics")}
            WHERE ${q("hostId")} = ?
            ORDER BY ${q("recordedAt")} DESC, ${q("id")} DESC
            LIMIT 2
         ) recent`
    ));
    const batchRows = await queryRaw<any>(
      `SELECT combined.*
         FROM (${perHostQueries.join("\nUNION ALL\n")}) combined
        ORDER BY combined.${q("hostId")} ASC,
                 combined.${q("recordedAt")} DESC,
                 combined.${q("id")} DESC`,
      batch,
    );
    rows.push(...batchRows);
  }

  let previousHostId = 0;
  let rank = 0;
  return rows.map((row) => {
    const hostId = Number(row?.hostId || 0);
    if (hostId !== previousHostId) {
      previousHostId = hostId;
      rank = 0;
    }
    rank += 1;
    return { ...row, rn: rank };
  });
}

// ==================== Host Metrics Queries ====================

export async function insertHostMetric(metric: InsertHostMetric) {
  const db = await getDb();
  if (!db) return;
  await db.insert(hostMetrics).values(metric);
}

export async function cleanOldHostMetrics(retainHours: number = 72) {
  const db = await getDb();
  if (!db) return;
  const cutoff = retentionCutoffSeconds(retainHours);
  await deleteExpiredHistoryRows("host_metrics", "recordedAt", cutoff);
}

export async function getLatestHostMetrics(hostId: number, limit = 60) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(hostMetrics).where(eq(hostMetrics.hostId, hostId))
    .orderBy(desc(hostMetrics.recordedAt), desc(hostMetrics.id)).limit(limit);
}

export async function getLatestHostMetricRows(hostIds?: number[]) {
  const db = await getDb();
  if (!db) return [];
  const ids = Array.from(new Set((hostIds || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (ids.length === 0) return [];
  const rows = await queryLatestHostMetricRows(ids, [
    "id", "hostId", "cpuUsage", "load1", "load5", "load15", "memoryUsage", "memoryUsed", "swapUsage",
    "swapUsed", "swapTotal", "networkIn", "networkOut", "diskUsage",
    "diskUsed", "diskTotal", "uptime", "recordedAt",
  ]).catch(() => []);
  const mapped = (rows as any[])
    .map((row) => ({
      id: Number(row?.id || 0),
      hostId: Number(row?.hostId || 0),
      cpuUsage: row?.cpuUsage == null ? null : numeric(row.cpuUsage),
      load1: row?.load1 == null ? null : numeric(row.load1),
      load5: row?.load5 == null ? null : numeric(row.load5),
      load15: row?.load15 == null ? null : numeric(row.load15),
      memoryUsage: row?.memoryUsage == null ? null : numeric(row.memoryUsage),
      memoryUsed: row?.memoryUsed == null ? null : numeric(row.memoryUsed),
      swapUsage: row?.swapUsage == null ? null : numeric(row.swapUsage),
      swapUsed: row?.swapUsed == null ? null : numeric(row.swapUsed),
      swapTotal: row?.swapTotal == null ? null : numeric(row.swapTotal),
      networkIn: row?.networkIn == null ? null : numeric(row.networkIn),
      networkOut: row?.networkOut == null ? null : numeric(row.networkOut),
      diskUsage: row?.diskUsage == null ? null : numeric(row.diskUsage),
      diskUsed: row?.diskUsed == null ? null : numeric(row.diskUsed),
      diskTotal: row?.diskTotal == null ? null : numeric(row.diskTotal),
      uptime: row?.uptime == null ? null : numeric(row.uptime),
      recordedAt: rowDate(row?.recordedAt),
      rn: Math.max(1, Math.floor(Number(row?.rn || 0))),
    }))
    .filter((row) => row.hostId > 0);
  const byHost = new Map<number, typeof mapped>();
  for (const row of mapped) {
    const bucket = byHost.get(row.hostId);
    if (bucket) bucket.push(row);
    else byHost.set(row.hostId, [row]);
  }
  return Array.from(byHost.values()).map((bucket) => {
    const sorted = bucket.sort((a, b) => a.rn - b.rn);
    const latest = sorted[0];
    const previous = sorted[1];
    if (!latest) return null;
    const speed = hostNetworkSpeed(latest, previous);
    return hostNetworkLive.merge({
      ...latest,
      networkSpeedIn: speed.in,
      networkSpeedOut: speed.out,
    });
  }).filter(Boolean);
}

type LatestHostMetricSnapshot = {
  id: number;
  hostId: number;
  networkIn: number | null;
  networkOut: number | null;
  uptime?: number | null;
  recordedAt: Date;
  rn: number;
};

function mapLatestHostMetricSnapshot(row: any): LatestHostMetricSnapshot {
  return {
    id: Number(row?.id || 0),
    hostId: Number(row?.hostId || 0),
    networkIn: row?.networkIn == null ? null : numeric(row.networkIn),
    networkOut: row?.networkOut == null ? null : numeric(row.networkOut),
    uptime: row?.uptime == null ? null : numeric(row.uptime),
    recordedAt: rowDate(row?.recordedAt),
    rn: Math.max(1, Math.floor(Number(row?.rn || 0))),
  };
}

export async function getLatestHostMetricSnapshots(hostIds?: number[]) {
  const db = await getDb();
  if (!db) return [] as LatestHostMetricSnapshot[];
  const ids = Array.from(new Set((hostIds || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (ids.length === 0) return [];
  const rows = await queryLatestHostMetricRows(
    ids,
    ["id", "hostId", "networkIn", "networkOut", "uptime", "recordedAt"],
  ).catch(() => []);
  const mapped = (rows as any[]).map(mapLatestHostMetricSnapshot).filter((row) => row.hostId > 0);
  return ids.flatMap(hostId => hostNetworkLive.snapshots(hostId) || mapped.filter(row => row.hostId === hostId))
    .sort((a, b) => a.hostId - b.hostId || a.rn - b.rn);
}

export function summarizeHostInstantTraffic(rows: LatestHostMetricSnapshot[]) {
  const byHost = new Map<number, LatestHostMetricSnapshot[]>();
  for (const row of rows) {
    const bucket = byHost.get(row.hostId);
    if (bucket) {
      bucket.push(row);
    } else {
      byHost.set(row.hostId, [row]);
    }
  }

  let currentTrafficIn = 0;
  let currentTrafficOut = 0;
  let measuredHosts = 0;
  let measuredIn = 0;
  let measuredOut = 0;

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


type HostTrafficSample = {
  bytesIn?: number;
  bytesOut?: number;
  reportedAt?: Date;
};

export type HostTrafficMeasureMode = "outbound" | "both" | "max";

const hostTrafficBaselineCache = new Map<number, { bytesIn: number; bytesOut: number }>();
registerDatabaseCloseHook(() => {
  hostTrafficBaselineCache.clear();
});

export function nonNegativeCounter(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

export function allocateHostTrafficCorrection(
  current: { bytesIn?: unknown; bytesOut?: unknown },
  usedBytes: unknown,
  measureMode: HostTrafficMeasureMode,
) {
  const bytesIn = nonNegativeCounter(current?.bytesIn);
  const bytesOut = nonNegativeCounter(current?.bytesOut);
  const target = nonNegativeCounter(usedBytes);

  if (measureMode === "outbound") {
    return { bytesIn, bytesOut: target };
  }

  if (measureMode === "max") {
    const currentMax = Math.max(bytesIn, bytesOut);
    if (currentMax === 0) return { bytesIn: 0, bytesOut: target };
    if (bytesIn >= bytesOut) {
      return { bytesIn: target, bytesOut: Math.min(target, Math.floor(target * (bytesOut / bytesIn))) };
    }
    return { bytesIn: Math.min(target, Math.floor(target * (bytesIn / bytesOut))), bytesOut: target };
  }

  const currentTotal = bytesIn + bytesOut;
  if (currentTotal === 0) return { bytesIn: 0, bytesOut: target };
  const correctedIn = Math.min(target, Math.floor(target * (bytesIn / currentTotal)));
  return { bytesIn: correctedIn, bytesOut: target - correctedIn };
}

function nullableRowDate(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (value instanceof Date) return value;
  return new Date(n * 1000);
}

function zeroHostTraffic(hostId: number) {
  return {
    id: 0,
    hostId,
    bytesIn: 0,
    bytesOut: 0,
    lastSystemIn: null as number | null,
    lastSystemOut: null as number | null,
    lastDeltaIn: 0,
    lastDeltaOut: 0,
    lastReportedAt: null as Date | null,
    resetAt: null as Date | null,
    createdAt: null as Date | null,
    updatedAt: null as Date | null,
  };
}

function mapHostTrafficRow(row: any, fallbackHostId = 0) {
  const hostId = Number(row?.hostId || fallbackHostId || 0);
  return {
    id: Number(row?.id || 0),
    hostId,
    bytesIn: nonNegativeCounter(row?.bytesIn),
    bytesOut: nonNegativeCounter(row?.bytesOut),
    lastSystemIn: row?.lastSystemIn === null || row?.lastSystemIn === undefined ? null : nonNegativeCounter(row.lastSystemIn),
    lastSystemOut: row?.lastSystemOut === null || row?.lastSystemOut === undefined ? null : nonNegativeCounter(row.lastSystemOut),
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
    `SELECT ${q("id")}, ${q("hostId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("lastSystemIn")}, ${q("lastSystemOut")}, ${q("lastDeltaIn")}, ${q("lastDeltaOut")}, ${q("lastReportedAt")}, ${q("resetAt")}, ${q("createdAt")}, ${q("updatedAt")}
       FROM ${q("host_traffic_counters")}
      WHERE ${q("hostId")} = ?
      LIMIT 1`,
    [hostId],
  ).catch(() => []);
  return rows[0] || null;
}

export async function recordHostTrafficSample(hostId: number, sample: HostTrafficSample) {
  const db = await getDb();
  if (!db) return null;
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return null;

  const systemIn = nonNegativeCounter(sample.bytesIn);
  const systemOut = nonNegativeCounter(sample.bytesOut);
  const now = sample.reportedAt || nowDate();
  const nowSec = epochSeconds(now);
  const q = quoteIdentifier;
  const table = q("host_traffic_counters");
  const previous = hostTrafficBaselineCache.get(id);
  const counterReset = !!previous && (systemIn < previous.bytesIn || systemOut < previous.bytesOut);
  if (counterReset) {
    appendPanelLog(
      "warn",
      `[HostTraffic] counter baseline reset host=${id} prevIn=${previous?.bytesIn ?? "-"} nextIn=${systemIn} prevOut=${previous?.bytesOut ?? "-"} nextOut=${systemOut}`,
    );
  }
  hostTrafficBaselineCache.set(id, { bytesIn: systemIn, bytesOut: systemOut });

  const cols = ["hostId", "bytesIn", "bytesOut", "lastSystemIn", "lastSystemOut", "lastDeltaIn", "lastDeltaOut", "lastReportedAt", "createdAt", "updatedAt"];
  const values = [id, 0, 0, systemIn, systemOut, 0, 0, nowSec, nowSec, nowSec];
  const kind = getDatabaseKind();
  if (kind === "mysql") {
    const incomingIn = `VALUES(${q("lastSystemIn")})`;
    const incomingOut = `VALUES(${q("lastSystemOut")})`;
    const deltaIn = `CASE WHEN ${q("lastSystemIn")} IS NOT NULL AND ${incomingIn} >= ${q("lastSystemIn")} THEN ${incomingIn} - ${q("lastSystemIn")} ELSE 0 END`;
    const deltaOut = `CASE WHEN ${q("lastSystemOut")} IS NOT NULL AND ${incomingOut} >= ${q("lastSystemOut")} THEN ${incomingOut} - ${q("lastSystemOut")} ELSE 0 END`;
    await executeRaw(
      `INSERT INTO ${table} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
       ON DUPLICATE KEY UPDATE
         ${q("bytesIn")} = ${q("bytesIn")} + ${deltaIn},
         ${q("bytesOut")} = ${q("bytesOut")} + ${deltaOut},
         ${q("lastDeltaIn")} = ${deltaIn},
         ${q("lastDeltaOut")} = ${deltaOut},
         ${q("lastSystemIn")} = ${incomingIn},
         ${q("lastSystemOut")} = ${incomingOut},
         ${q("lastReportedAt")} = VALUES(${q("lastReportedAt")}),
         ${q("updatedAt")} = VALUES(${q("updatedAt")})`,
      values,
    );
    await reconcileHostTrafficPolicy(id);
    return null;
  }

  const excluded = kind === "postgresql" ? "EXCLUDED" : "excluded";
  const current = (column: string) => kind === "postgresql" ? `${q("host_traffic_counters")}.${q(column)}` : q(column);
  const incoming = (column: string) => `${excluded}.${q(column)}`;
  const delta = (column: "In" | "Out") => (
    `CASE WHEN ${current(`lastSystem${column}`)} IS NOT NULL AND ${incoming(`lastSystem${column}`)} >= ${current(`lastSystem${column}`)}`
      + ` THEN ${incoming(`lastSystem${column}`)} - ${current(`lastSystem${column}`)} ELSE 0 END`
  );
  await executeRaw(
    `INSERT INTO ${table} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
     ON CONFLICT (${q("hostId")}) DO UPDATE SET
       ${q("bytesIn")} = ${current("bytesIn")} + ${delta("In")},
       ${q("bytesOut")} = ${current("bytesOut")} + ${delta("Out")},
       ${q("lastDeltaIn")} = ${delta("In")},
       ${q("lastDeltaOut")} = ${delta("Out")},
       ${q("lastSystemIn")} = ${incoming("lastSystemIn")},
       ${q("lastSystemOut")} = ${incoming("lastSystemOut")},
       ${q("lastReportedAt")} = ${incoming("lastReportedAt")},
       ${q("updatedAt")} = ${incoming("updatedAt")}`,
    values,
  );
  await reconcileHostTrafficPolicy(id);
  return null;
}

export async function getHostTraffic(hostId: number) {
  const db = await getDb();
  if (!db) return zeroHostTraffic(Number(hostId) || 0);
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return zeroHostTraffic(0);
  const row = await getHostTrafficRow(id);
  return row ? mapHostTrafficRow(row, id) : zeroHostTraffic(id);
}

export async function getHostTrafficSummary(hostIds?: number[]) {
  const db = await getDb();
  if (!db) return [];
  const hasHostFilter = Array.isArray(hostIds);
  const ids = Array.from(new Set((hostIds || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (hasHostFilter && ids.length === 0) return [];
  const q = quoteIdentifier;
  const where = hasHostFilter ? `WHERE ${q("hostId")} IN (${ids.map(() => "?").join(",")})` : "";
  const rows = await queryRaw<any>(
    `SELECT ${q("id")}, ${q("hostId")}, ${q("bytesIn")}, ${q("bytesOut")}, ${q("lastSystemIn")}, ${q("lastSystemOut")}, ${q("lastDeltaIn")}, ${q("lastDeltaOut")}, ${q("lastReportedAt")}, ${q("resetAt")}, ${q("createdAt")}, ${q("updatedAt")}
       FROM ${q("host_traffic_counters")}
      ${where}
      ORDER BY ${q("hostId")} ASC`,
    ids,
  ).catch(() => []);
  const mapped = (rows as any[]).map((row) => mapHostTrafficRow(row));
  if (!hasHostFilter) return mapped;
  const byHost = new Map(mapped.map((row) => [row.hostId, row]));
  return ids.map((id) => byHost.get(id) || zeroHostTraffic(id));
}

export async function resetHostTraffic(hostId: number) {
  if (!await getDb()) return zeroHostTraffic(Number(hostId) || 0);
  return withDatabaseTransaction(() => resetHostTrafficImpl(hostId));
}

async function resetHostTrafficImpl(hostId: number) {
  const db = await getDb();
  if (!db) return zeroHostTraffic(Number(hostId) || 0);
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return zeroHostTraffic(0);
  const nowSec = epochSeconds(nowDate());
  const q = quoteIdentifier;
  const table = q("host_traffic_counters");
  const kind = getDatabaseKind();
  await executeRaw(`UPDATE ${q("hosts")} SET ${q("trafficShutdownTriggered")} = ${boolLiteral(false)} WHERE ${q("id")} = ?`, [id]);
  const cols = ["hostId", "bytesIn", "bytesOut", "lastDeltaIn", "lastDeltaOut", "resetAt", "createdAt", "updatedAt"];
  const conflictSql = kind === "mysql"
    ? `ON DUPLICATE KEY UPDATE
         ${q("bytesIn")} = 0,
         ${q("bytesOut")} = 0,
         ${q("lastDeltaIn")} = 0,
         ${q("lastDeltaOut")} = 0,
         ${q("resetAt")} = VALUES(${q("resetAt")}),
         ${q("updatedAt")} = VALUES(${q("updatedAt")})`
    : `ON CONFLICT (${q("hostId")}) DO UPDATE SET
         ${q("bytesIn")} = 0,
         ${q("bytesOut")} = 0,
         ${q("lastDeltaIn")} = 0,
         ${q("lastDeltaOut")} = 0,
         ${q("resetAt")} = excluded.${q("resetAt")},
         ${q("updatedAt")} = excluded.${q("updatedAt")}`;
  await executeRaw(
    `INSERT INTO ${table} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ${conflictSql}`,
    [id, 0, 0, 0, 0, nowSec, nowSec, nowSec],
  );
  await reconcileHostTrafficPolicy(id);
  return getHostTraffic(id);
}

export async function correctHostTraffic(
  hostId: number,
  usedBytes: number,
  measureMode: HostTrafficMeasureMode,
) {
  const db = await getDb();
  if (!db) return zeroHostTraffic(Number(hostId) || 0);
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return zeroHostTraffic(0);

  const existing = await getHostTrafficRow(id);
  const corrected = allocateHostTrafficCorrection(existing || {}, usedBytes, measureMode);
  const nowSec = epochSeconds(nowDate());
  const q = quoteIdentifier;
  const table = q("host_traffic_counters");
  const columns = ["hostId", "bytesIn", "bytesOut", "lastDeltaIn", "lastDeltaOut", "createdAt", "updatedAt"];
  const values = [id, corrected.bytesIn, corrected.bytesOut, 0, 0, nowSec, nowSec];
  const kind = getDatabaseKind();

  if (kind === "mysql") {
    await executeRaw(
      `INSERT INTO ${table} (${columns.map(q).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
       ON DUPLICATE KEY UPDATE
         ${q("bytesIn")} = VALUES(${q("bytesIn")}),
         ${q("bytesOut")} = VALUES(${q("bytesOut")}),
         ${q("lastDeltaIn")} = 0,
         ${q("lastDeltaOut")} = 0,
         ${q("updatedAt")} = VALUES(${q("updatedAt")})`,
      values,
    );
  } else {
    const excluded = kind === "postgresql" ? "EXCLUDED" : "excluded";
    await executeRaw(
      `INSERT INTO ${table} (${columns.map(q).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
       ON CONFLICT (${q("hostId")}) DO UPDATE SET
         ${q("bytesIn")} = ${excluded}.${q("bytesIn")},
         ${q("bytesOut")} = ${excluded}.${q("bytesOut")},
         ${q("lastDeltaIn")} = 0,
         ${q("lastDeltaOut")} = 0,
         ${q("updatedAt")} = ${excluded}.${q("updatedAt")}`,
      values,
    );
  }

  await reconcileHostTrafficPolicy(id);
  return getHostTraffic(id);
}
