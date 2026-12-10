import nodeCrypto from "crypto";
import { MIGRATION_TABLES, ensureDatabaseSchema, getDatabaseTableDefs } from "./dbSchema";
import { connectDatabase, executeRaw, getDatabaseKind, nowDate, queryRaw, registerDatabaseCloseHook, withDatabaseTransaction } from "./dbRuntime";
import { countAll, quoteIdentifier } from "./dbCompat";
import { inChunks, rowBool, sqlPlaceholders } from "./repositories/repositoryUtils";
import { setSetting } from "./repositories/settingsRepository";
import { maintainCurrentPostgresqlDatabase } from "./postgresqlMaintenance";
import { maintainCurrentMysqlDatabase } from "./mysqlMaintenance";
import { APP_VERSION } from "../shared/versions";
import { ensureTrafficStatBucketsBackfilled, ensureUserTrafficCountersBackfilled } from "./repositories/metricsRepository";
import { normalizePanelMigrationScope, type PanelMigrationScope } from "../shared/panelMigration";

export interface MigrationSnapshot {
  version: 1;
  exportedAt: number;
  appVersion?: string;
  sourcePanelUrl?: string;
  dataScope?: PanelMigrationScope;
  tables: Record<string, Record<string, any>[]>;
}

export interface MigrationSnapshotSummary {
  exportedAt: number;
  sourcePanelUrl?: string;
  appVersion?: string;
  userCount: number;
  hostCount: number;
  ruleCount: number;
  tunnelCount: number;
  forwardGroupCount: number;
  tableCounts: Record<string, number>;
}

export interface MigrationImportResult {
  success: true;
  mode: "restore" | "incremental";
  partial: boolean;
  warnings: string[];
  insertedRows: number;
  updatedRows: number;
  reusedRows: number;
  skippedRows: number;
  alreadyImported?: boolean;
  agentValidation?: { requestedHosts: number; reachedHosts: number; pendingHosts: number };
  summary: MigrationSnapshotSummary;
  existingData: {
    hasExistingData: boolean; businessDataCount: number; userCount: number;
    hostCount: number; ruleCount: number; tunnelCount: number; forwardGroupCount: number;
  };
  inserted: Record<string, number>;
  updated: Record<string, number>;
  reused: Record<string, number>;
  skipped: Record<string, number>;
  hostCount: number;
  panelUrl?: string;
  dataScope?: PanelMigrationScope;
  transferMode?: "structured";
}

export interface MigrationImportedIds {
  hosts: Record<number, number>;
  tunnels: Record<number, number>;
  forwardRules: Record<number, number>;
}

export type PanelBackupFormat = "justforward-panel-backup";

export interface EncryptedPanelBackup {
  format: PanelBackupFormat;
  version: 1;
  encrypted: true;
  exportedAt: number;
  appVersion: string;
  cipher: "aes-256-gcm";
  kdf: { name: "scrypt"; salt: string; keyLength: 32; cost: number; blockSize: number; parallelization: number };
  iv: string;
  tag: string;
  data: string;
}

export interface PlaintextPanelBackup {
  format: PanelBackupFormat;
  version: 1;
  encrypted: false;
  exportedAt: number;
  appVersion: string;
  snapshot: MigrationSnapshot;
}

export type PanelBackupEnvelope = EncryptedPanelBackup | PlaintextPanelBackup;
export type MigrationSnapshotExportProgress = {
  table: (typeof MIGRATION_TABLES)[number];
  tableIndex: number;
  tableTotal: number;
  status: "reading" | "complete";
  rowCount?: number;
};

type MigrationTableName = (typeof MIGRATION_TABLES)[number];
type ImportMaps = Record<string, Map<number, number>>;
type PreparedImportRow = { row: Record<string, any>; existingWhere?: Record<string, any> };
type PreparedRestoreRow = { source: Record<string, any>; oldId: number; payload: Record<string, any> };
type PreparedGeneratedRow = PreparedRestoreRow & { existingWhere?: Record<string, any> };

const quote = quoteIdentifier;
const normalizePanelUrl = (url: string) => {
  const v = url.trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(v) ? v : `http://${v}`;
};

export const ESSENTIAL_MIGRATION_OMITTED_TABLES = new Set<MigrationTableName>([
  "host_metrics", "tunnel_latency_stats", "forward_group_latency_stats", "traffic_stats", "traffic_stat_buckets",
  "operations_traffic_daily", "operations_source_daily", "operations_source_status", "operations_ip_geo",
  "tcping_stats", "probe_counter_snapshots", "forward_tests", "forward_group_events", "ip_geo_cache", "config_audit_events",
]);

const IMPORT_TABLE_ORDER = [
  "users", "hosts", "agent_installations", "tunnels", "tunnel_exit_nodes", "forward_groups", "forward_group_members",
  "forward_rules", "forward_rule_tunnel_exits", "tunnel_hops", "user_host_permissions", "user_tunnel_permissions",
  "user_forward_group_permissions", "host_metrics", "host_traffic_counters", "user_traffic_counters",
  "forward_rule_traffic_counters", "resource_traffic_baselines", "tunnel_latency_stats", "forward_group_latency_stats",
  "traffic_stats", "traffic_stat_buckets", "operations_traffic_daily", "operations_source_daily",
  "operations_source_status", "operations_ip_geo", "agent_traffic_reports", "tcping_stats", "probe_counter_snapshots",
  "forward_tests", "forward_group_events", "ip_geo_cache", "config_audit_events", "system_settings",
] as const;

const BEST_EFFORT_MIGRATION_TABLES = new Set<MigrationTableName>([
  "resource_traffic_baselines", "host_metrics", "host_traffic_counters", "user_traffic_counters",
  "forward_rule_traffic_counters", "traffic_stats", "traffic_stat_buckets", "operations_traffic_daily",
  "operations_source_daily", "operations_source_status", "operations_ip_geo", "tunnel_latency_stats",
  "forward_group_latency_stats", "ip_geo_cache", "tcping_stats", "probe_counter_snapshots",
  "forward_tests", "forward_group_events", "config_audit_events", "system_settings",
]);

const missingImportTables = MIGRATION_TABLES.filter((t) => !(IMPORT_TABLE_ORDER as readonly string[]).includes(t));
if (missingImportTables.length > 0) throw new Error(`Migration import order is incomplete: ${missingImportTables.join(", ")}`);

const tableDefsList = getDatabaseTableDefs();
const migrationBoolColumns = new Map(tableDefsList.map((t) => [t.name, t.columns.filter((c) => c.type === "bool").map((c) => c.name)]));
const migrationAllowedColumns = new Map(tableDefsList.map((t) => [t.name, new Set(t.columns.map((c) => c.name))]));

const PANEL_DATA_SUMMARY_CACHE_TTL_MS = 10_000;
const PANEL_DATA_SUMMARY_TABLES = ["users", "hosts", "forward_rules", "tunnels", "forward_groups"] as const;
const PANEL_DATA_EXTRA_BUSINESS_TABLES = MIGRATION_TABLES.filter((t) => t !== "system_settings" && !(PANEL_DATA_SUMMARY_TABLES as readonly string[]).includes(t));
let panelDataSummaryCache: { kind: string | null; expiresAt: number; data: any } | null = null;
export function invalidatePanelDataSummaryCache() { panelDataSummaryCache = null; }
registerDatabaseCloseHook(() => invalidatePanelDataSummaryCache());

const normalizeValue = (value: any) =>
  value instanceof Date ? Math.floor(value.getTime() / 1000) : (typeof value === "boolean" && getDatabaseKind() !== "postgresql" ? (value ? 1 : 0) : value);
const toNumberId = (value: unknown) => {
  const id = Number(value);
  return Number.isFinite(id) && id > 0 ? id : null;
};
const mapId = (maps: ImportMaps, table: string, value: unknown) => {
  const id = toNumberId(value);
  return id ? (maps[table]?.get(id) ?? null) : null;
};
const mapRequiredId = (maps: ImportMaps, table: string, value: unknown) => {
  const mapped = mapId(maps, table, value);
  if (!mapped) throw new Error(`依赖数据缺失：${table}#${value}`);
  return mapped;
};
const mapOptionalId = (maps: ImportMaps, table: string, value: unknown) =>
  (value === null || value === undefined || value === "" || value === 0 || value === "0") ? null : mapRequiredId(maps, table, value);
const incrementCounter = (target: Record<string, number>, table: string) => { target[table] = (target[table] || 0) + 1; };
const sortedSnapshotRows = (snapshot: MigrationSnapshot, table: string) => [...(snapshot.tables?.[table] || [])].sort((a, b) => Number(a.id || 0) - Number(b.id || 0));

function normalizeImportPayload(table: string, row: Record<string, any>) {
  const allowed = migrationAllowedColumns.get(table);
  const normalized: Record<string, any> = {};
  for (const [k, v] of Object.entries(row)) if (v !== undefined && (!allowed || allowed.has(k))) normalized[k] = v;
  for (const col of migrationBoolColumns.get(table) || []) {
    if (normalized[col] !== undefined && normalized[col] !== null) normalized[col] = rowBool(normalized[col]);
  }
  return normalized;
}

export async function exportMigrationSnapshot(
  sourcePanelUrl?: string,
  options: { dataScope?: PanelMigrationScope; consistent?: boolean; onProgress?: (progress: MigrationSnapshotExportProgress) => void } = {},
): Promise<MigrationSnapshot> {
  await connectDatabase();
  await ensureDatabaseSchema();
  const dataScope = normalizePanelMigrationScope(options.dataScope);
  const tables: MigrationSnapshot["tables"] = {};
  const includedTables = MIGRATION_TABLES.filter((t) => dataScope !== "essential" || !ESSENTIAL_MIGRATION_OMITTED_TABLES.has(t));
  const readTables = async () => {
    if (options.consistent && getDatabaseKind() === "postgresql") await executeRaw("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    for (const [index, table] of includedTables.entries()) {
      const tableIndex = index + 1;
      options.onProgress?.({ table, tableIndex, tableTotal: includedTables.length, status: "reading" });
      const rows = await queryRaw(`SELECT * FROM ${quote(table)}`);
      tables[table] = rows;
      options.onProgress?.({ table, tableIndex, tableTotal: includedTables.length, status: "complete", rowCount: rows.length });
    }
  };
  if (options.consistent) await withDatabaseTransaction(readTables);
  else await readTables();
  return { version: 1, exportedAt: Date.now(), appVersion: APP_VERSION, sourcePanelUrl, dataScope, tables };
}

export function pruneMigrationSnapshotForPanelBackup(snapshot: MigrationSnapshot): MigrationSnapshot {
  const tables: MigrationSnapshot["tables"] = {};
  for (const table of MIGRATION_TABLES) {
    if (ESSENTIAL_MIGRATION_OMITTED_TABLES.has(table)) continue;
    const rows = snapshot.tables?.[table];
    if (Array.isArray(rows) && rows.length > 0) tables[table] = rows;
  }
  return { ...snapshot, tables };
}

const getTableCount = async (table: string) =>
  Number((await queryRaw<{ count: number }>(`SELECT ${countAll()} FROM ${quote(table)}`).catch(() => []))[0]?.count || 0);
const hasAnyRows = async (table: string) => (await queryRaw(`SELECT 1 AS present FROM ${quote(table)} LIMIT 1`).catch(() => [])).length > 0;

async function hasExtraBusinessData() {
  if (PANEL_DATA_EXTRA_BUSINESS_TABLES.length === 0) return false;
  const sql = PANEL_DATA_EXTRA_BUSINESS_TABLES.map((t) => `SELECT '${t}' AS table_name, CASE WHEN EXISTS (SELECT 1 FROM ${quote(t)} LIMIT 1) THEN 1 ELSE 0 END AS has_rows`).join(" UNION ALL ");
  const rows = await queryRaw<{ has_rows: number | string | boolean }>(sql).catch(() => []);
  if (rows.length > 0) return rows.some((r) => r.has_rows === true || Number(r.has_rows || 0) > 0);
  return (await Promise.all(PANEL_DATA_EXTRA_BUSINESS_TABLES.map(hasAnyRows))).some(Boolean);
}

export async function getPanelDataSummary(options: { useCache?: boolean } = {}) {
  await connectDatabase();
  await ensureDatabaseSchema();
  const useCache = options.useCache !== false;
  const cacheKind = getDatabaseKind();
  const now = Date.now();
  if (useCache && panelDataSummaryCache?.kind === cacheKind && panelDataSummaryCache.expiresAt > now) return panelDataSummaryCache.data;

  const coreCounts = await queryRaw<any>(
    `SELECT (SELECT COUNT(*) FROM ${quote("users")}) AS user_count, (SELECT COUNT(*) FROM ${quote("hosts")}) AS host_count,
            (SELECT COUNT(*) FROM ${quote("forward_rules")}) AS rule_count, (SELECT COUNT(*) FROM ${quote("tunnels")}) AS tunnel_count,
            (SELECT COUNT(*) FROM ${quote("forward_groups")}) AS forward_group_count`,
  ).then(([row]) => ({
    userCount: Number(row?.user_count || 0), hostCount: Number(row?.host_count || 0),
    ruleCount: Number(row?.rule_count || 0), tunnelCount: Number(row?.tunnel_count || 0), forwardGroupCount: Number(row?.forward_group_count || 0),
  })).catch(async () => ({
    userCount: await getTableCount("users"), hostCount: await getTableCount("hosts"),
    ruleCount: await getTableCount("forward_rules"), tunnelCount: await getTableCount("tunnels"), forwardGroupCount: await getTableCount("forward_groups"),
  }));
  const { userCount, hostCount, ruleCount, tunnelCount, forwardGroupCount } = coreCounts;
  const coreBusinessDataCount = Math.max(0, userCount - 1) + hostCount + ruleCount + tunnelCount + forwardGroupCount;
  const businessDataCount = coreBusinessDataCount + (coreBusinessDataCount > 0 ? 0 : (await hasExtraBusinessData() ? 1 : 0));
  const counts: Record<string, number> = {
    ...Object.fromEntries(MIGRATION_TABLES.map((t) => [t, 0])),
    users: userCount, hosts: hostCount, forward_rules: ruleCount, tunnels: tunnelCount, forward_groups: forwardGroupCount,
  };
  const data = { hasExistingData: businessDataCount > 0, businessDataCount, userCount, hostCount, ruleCount, tunnelCount, forwardGroupCount, tableCounts: counts };
  if (useCache) panelDataSummaryCache = { kind: cacheKind, expiresAt: now + PANEL_DATA_SUMMARY_CACHE_TTL_MS, data };
  return data;
}

export function summarizeMigrationSnapshot(snapshot: MigrationSnapshot): MigrationSnapshotSummary {
  const tableCounts: Record<string, number> = Object.fromEntries(MIGRATION_TABLES.map((t) => [t, Array.isArray(snapshot.tables?.[t]) ? snapshot.tables[t].length : 0]));
  return {
    exportedAt: snapshot.exportedAt || Date.now(), sourcePanelUrl: snapshot.sourcePanelUrl, appVersion: snapshot.appVersion,
    userCount: tableCounts.users || 0, hostCount: tableCounts.hosts || 0, ruleCount: tableCounts.forward_rules || 0,
    tunnelCount: tableCounts.tunnels || 0, forwardGroupCount: tableCounts.forward_groups || 0, tableCounts,
  };
}

const BACKUP_FORMAT = "justforward-panel-backup" as const;
const BACKUP_CIPHER = "aes-256-gcm" as const;
const BACKUP_KDF = { name: "scrypt" as const, keyLength: 32 as const, cost: 16384, blockSize: 8, parallelization: 1 };
const deriveBackupKey = (password: string, salt: Buffer) =>
  nodeCrypto.scryptSync(password, salt, BACKUP_KDF.keyLength, { N: BACKUP_KDF.cost, r: BACKUP_KDF.blockSize, p: BACKUP_KDF.parallelization });

function assertValidSnapshot(snapshot: any): MigrationSnapshot {
  if (!snapshot || snapshot.version !== 1 || !snapshot.tables || typeof snapshot.tables !== "object" || Array.isArray(snapshot.tables)) {
    throw new Error("备份内容无效");
  }
  return snapshot as MigrationSnapshot;
}

export function createPlaintextPanelBackup(snapshot: MigrationSnapshot): PlaintextPanelBackup {
  return { format: BACKUP_FORMAT, version: 1, encrypted: false, exportedAt: snapshot.exportedAt || Date.now(), appVersion: APP_VERSION, snapshot };
}

export function encryptMigrationSnapshot(snapshot: MigrationSnapshot, password: string): EncryptedPanelBackup {
  const pwd = String(password || "");
  if (pwd.length < 8) throw new Error("备份密码至少需要 8 位");
  const salt = nodeCrypto.randomBytes(16), iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv(BACKUP_CIPHER, deriveBackupKey(pwd, salt), iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(snapshot), "utf8")), cipher.final()]);
  return {
    format: BACKUP_FORMAT, version: 1, encrypted: true, exportedAt: snapshot.exportedAt || Date.now(), appVersion: APP_VERSION,
    cipher: BACKUP_CIPHER, kdf: { ...BACKUP_KDF, salt: salt.toString("base64") },
    iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: encrypted.toString("base64"),
  };
}

export function createPanelBackupEnvelope(snapshot: MigrationSnapshot, password?: string): PanelBackupEnvelope {
  const pwd = String(password || "");
  return pwd ? encryptMigrationSnapshot(snapshot, pwd) : createPlaintextPanelBackup(snapshot);
}

export function decryptMigrationSnapshotBackup(rawContent: string, password = ""): MigrationSnapshot {
  let backup: any;
  try { backup = JSON.parse(rawContent); } catch { throw new Error("备份文件格式无效，无法解析 JSON"); }
  if (!backup || String(backup.format || "") !== BACKUP_FORMAT || backup.version !== 1) throw new Error("备份文件格式无效或版本不受支持");
  if (backup.encrypted === false) return assertValidSnapshot(backup.snapshot);
  if (backup.encrypted !== true) throw new Error("备份文件格式无效或版本不受支持");
  if (!String(password || "")) throw new Error("该备份文件已加密，请输入备份密码");
  if (backup.cipher !== BACKUP_CIPHER || backup.kdf?.name !== "scrypt" || typeof backup.kdf?.salt !== "string"
    || typeof backup.iv !== "string" || typeof backup.tag !== "string" || typeof backup.data !== "string") {
    throw new Error("备份文件加密方式不受支持");
  }
  const salt = Buffer.from(backup.kdf.salt, "base64"), iv = Buffer.from(backup.iv, "base64"), tag = Buffer.from(backup.tag, "base64");
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) throw new Error("备份密码错误或备份文件已损坏");
  try {
    const decipher = nodeCrypto.createDecipheriv(BACKUP_CIPHER, deriveBackupKey(String(password), salt), iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(Buffer.from(backup.data, "base64")), decipher.final()]);
    return assertValidSnapshot(JSON.parse(decrypted.toString("utf8")));
  } catch (error) {
    if (error instanceof Error && error.message === "备份内容无效") throw error;
    throw new Error("备份密码错误或备份文件已损坏");
  }
}

async function findExistingRow(table: string, where: Record<string, any>) {
  const entries = Object.entries(where).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (entries.length === 0) return null;
  const rows = await queryRaw<Record<string, any>>(
    `SELECT * FROM ${quote(table)} WHERE ${entries.map(([k]) => `${quote(k)} = ?`).join(" AND ")} LIMIT 1`,
    entries.map(([, v]) => normalizeValue(v)),
  ).catch(() => []);
  return rows[0] || null;
}

const findExistingId = async (table: string, where: Record<string, any>) => toNumberId((await findExistingRow(table, where))?.id) || null;

async function insertOrReuseSystemSetting(row: Record<string, any>, mode: "restore" | "incremental") {
  const key = String(row.key || "");
  if (!key) return "skipped" as const;
  if (await findExistingRow("system_settings", { key })) {
    if (mode !== "restore") return "reused" as const;
    await setSetting(key, row.value ?? null);
    return "updated" as const;
  }
  await setSetting(key, row.value ?? null);
  return "inserted" as const;
}

function canonicalImportLookupValue(value: any) {
  const norm = normalizeValue(value);
  if (typeof norm === "boolean") return `n:${norm ? "1" : "0"}`;
  if (typeof norm === "number" || typeof norm === "bigint") return `n:${String(norm)}`;
  const text = String(norm);
  return `s:${getDatabaseKind() === "mysql" ? text.toLocaleLowerCase("en-US") : text}`;
}

function importLookupDescriptor(where?: Record<string, any>) {
  const entries = where ? Object.entries(where).filter(([, v]) => v !== undefined && v !== null && v !== "").sort(([a], [b]) => a.localeCompare(b)) : [];
  if (entries.length === 0) return null;
  const columns = entries.map(([c]) => c);
  const signature = columns.join("\u001f");
  return { columns, signature, key: `${signature}\u001d${entries.map(([, v]) => canonicalImportLookupValue(v)).join("\u001e")}` };
}

async function preloadExistingImportIds(table: string, rows: PreparedGeneratedRow[]) {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const desc = importLookupDescriptor(row.existingWhere);
    if (desc) groups.set(desc.signature, desc.columns);
  }
  const ids = new Map<string, number>();
  for (const columns of groups.values()) {
    const existingRows = await queryRaw<Record<string, any>>(`SELECT ${[quote("id"), ...columns.map(quote)].join(", ")} FROM ${quote(table)}`);
    for (const existing of existingRows) {
      const desc = importLookupDescriptor(Object.fromEntries(columns.map((c) => [c, existing[c]])));
      const id = toNumberId(existing.id);
      if (desc && id) ids.set(desc.key, id);
    }
  }
  return ids;
}

const buildBatchInsertSql = (table: string, columns: string[], rowCount: number) =>
  `INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES ${Array.from({ length: rowCount }, () => `(${sqlPlaceholders(columns.length)})`).join(", ")}`;

async function insertBatchWithIsolation<T extends PreparedRestoreRow>(
  columns: string[], rows: T[], runBatch: (columns: string[], batch: T[]) => Promise<void>, onSingleError: (row: T, error: unknown) => Promise<void> | void,
): Promise<void> {
  if (rows.length === 0) return;
  try {
    await runBatch(columns, rows);
  } catch (error) {
    if (rows.length === 1) { await onSingleError(rows[0], error); return; }
    const mid = Math.ceil(rows.length / 2);
    await insertBatchWithIsolation(columns, rows.slice(0, mid), runBatch, onSingleError);
    await insertBatchWithIsolation(columns, rows.slice(mid), runBatch, onSingleError);
  }
}

async function insertGroupedRows<T extends PreparedRestoreRow>(
  rows: T[], runBatch: (columns: string[], batch: T[]) => Promise<void>, onSingleError: (row: T, error: unknown) => Promise<void> | void,
) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const sig = Object.keys(row.payload).sort().join("\u0000");
    const list = groups.get(sig);
    if (list) list.push(row); else groups.set(sig, [row]);
  }
  const paramLimit = getDatabaseKind() === "sqlite" ? 900 : getDatabaseKind() === "postgresql" ? 30_000 : 10_000;
  for (const group of groups.values()) {
    const columns = Object.keys(group[0].payload).sort();
    const rowsPerBatch = Math.max(1, Math.min(500, Math.floor(paramLimit / Math.max(1, columns.length))));
    for (const batch of inChunks(group, rowsPerBatch)) await insertBatchWithIsolation(columns, batch, runBatch, onSingleError);
  }
}

const SIMPLE_IMPORT_SPECS: Record<string, { req?: Record<string, string>; opt?: Record<string, string>; where?: string[] }> = {
  tunnel_hops: { req: { tunnelId: "tunnels", hostId: "hosts" }, where: ["tunnelId", "seq"] },
  tunnel_exit_nodes: { req: { tunnelId: "tunnels", hostId: "hosts" }, where: ["tunnelId", "seq"] },
  forward_rule_tunnel_exits: { req: { ruleId: "forward_rules", tunnelId: "tunnels", exitNodeId: "tunnel_exit_nodes", exitHostId: "hosts" }, where: ["ruleId", "exitNodeId"] },
  agent_installations: { req: { hostId: "hosts" }, where: ["hostId", "installationId"] },
  host_metrics: { req: { hostId: "hosts" } },
  host_traffic_counters: { req: { hostId: "hosts" }, where: ["hostId"] },
  user_traffic_counters: { req: { userId: "users" }, where: ["userId"] },
  forward_rule_traffic_counters: { req: { ruleId: "forward_rules", hostId: "hosts", userId: "users" }, where: ["ruleId", "hostId"] },
  resource_traffic_baselines: { req: { groupId: "forward_groups", ruleId: "forward_rules", hostId: "hosts" }, where: ["groupId", "ruleId", "hostId"] },
  traffic_stats: { req: { ruleId: "forward_rules", hostId: "hosts" } },
  operations_source_status: { req: { hostId: "hosts" }, where: ["hostId"] },
  traffic_stat_buckets: { req: { userId: "users", ruleId: "forward_rules", hostId: "hosts" }, where: ["bucketStart", "bucketMinutes", "ruleId", "hostId"] },
  tunnel_latency_stats: { req: { tunnelId: "tunnels" } },
  forward_group_latency_stats: { req: { groupId: "forward_groups" } },
  tcping_stats: { req: { ruleId: "forward_rules", hostId: "hosts" } },
  forward_tests: { req: { ruleId: "forward_rules", hostId: "hosts", userId: "users" } },
  user_host_permissions: { req: { userId: "users", hostId: "hosts" }, where: ["userId", "hostId"] },
  user_tunnel_permissions: { req: { userId: "users", tunnelId: "tunnels" }, where: ["userId", "tunnelId"] },
  user_forward_group_permissions: { req: { userId: "users", forwardGroupId: "forward_groups" }, where: ["userId", "forwardGroupId"] },
  forward_group_events: { req: { groupId: "forward_groups" }, opt: { memberId: "forward_group_members" } },
};

const SKIPPED_SYSTEM_SETTING_KEYS = new Set([
  "databaseConfigured", "databaseType", "mysqlConfigured", "mysqlHost", "mysqlDatabase",
  "postgresqlConfigured", "postgresqlHost", "postgresqlDatabase", "sqlitePath", "setupDataChoice",
  "panelPublicUrl", "migratedToPanelUrl", "migratedAt", "panelMigrationId", "panelMigrationPhase",
  "panelMigrationTargetPanelUrl", "panelMigrationHostIds", "panelMigrationSourceUrl", "panelMigrationStartedAt",
  "agentMigrationTargetPanelUrl", "agentMigrationTargetExpiresAt", "lastPanelBackupImportFingerprint",
  "lastPanelBackupImportResult", "sidebarMenu", "customSidebarPages", "supportTicketsEnabled",
  "supportTicketNotificationsEnabled", "registrationEnabled", "homepageEnabled", "homepageCustomEnabled",
  "personalizationTheme", "allowMultiDeviceLogin", "lookingGlassUserEnabled",
]);

const AUDIT_RESOURCE_TABLES: Record<string, string> = { host: "hosts", tunnel: "tunnels", forward_rule: "forward_rules", rule: "forward_rules", forward_group: "forward_groups", user: "users" };

async function prepareImportRow(table: string, source: Record<string, any>, maps: ImportMaps): Promise<PreparedImportRow | null> {
  const row = { ...source };
  delete row.id;
  const simple = SIMPLE_IMPORT_SPECS[table];
  if (simple) {
    for (const [col, ref] of Object.entries(simple.req || {})) row[col] = mapRequiredId(maps, ref, source[col]);
    for (const [col, ref] of Object.entries(simple.opt || {})) row[col] = mapOptionalId(maps, ref, source[col]);
    return simple.where ? { row, existingWhere: Object.fromEntries(simple.where.map((c) => [c, row[c]])) } : { row };
  }
  switch (table) {
    case "users":
      if (!row.username) return null;
      delete row.browserSessionToken; delete row.mobileSessionToken; delete row.telegramSessionToken;
      for (const key of ["googleSubject", "telegramId", "telegramBindCode", "telegramLoginCode", "discordId", "discordBindCode", "discordLoginCode"]) {
        if (row[key] && await findExistingId("users", { [key]: row[key] })) {
          row[key] = null;
          if (key.endsWith("Code")) row[`${key}ExpiresAt`] = null;
        }
      }
      return { row, existingWhere: { username: row.username } };
    case "hosts":
      row.userId = mapRequiredId(maps, "users", source.userId);
      Object.assign(row, { isOnline: false, lastHeartbeat: null, agentUpgradeRequested: false, agentUpgradeTargetVersion: null, agentUpgradeReleaseVersion: null, agentUpgradeRequestedAt: null });
      return { row, existingWhere: row.agentToken ? { agentToken: row.agentToken } : undefined };
    case "tunnels":
      row.entryHostId = mapRequiredId(maps, "hosts", source.entryHostId);
      row.exitHostId = mapRequiredId(maps, "hosts", source.exitHostId);
      row.userId = mapRequiredId(maps, "users", source.userId);
      Object.assign(row, { entryGroupId: null, exitGroupId: null, isRunning: false });
      return { row, existingWhere: { userId: row.userId, name: row.name, entryHostId: row.entryHostId, exitHostId: row.exitHostId, listenPort: row.listenPort } };
    case "forward_groups":
      row.userId = mapRequiredId(maps, "users", source.userId);
      Object.assign(row, { entryGroupId: null, activeMemberId: null });
      return { row, existingWhere: { userId: row.userId, name: row.name, groupMode: row.groupMode || "failover" } };
    case "forward_group_members":
      row.groupId = mapRequiredId(maps, "forward_groups", source.groupId);
      row.hostId = mapOptionalId(maps, "hosts", source.hostId);
      row.tunnelId = mapOptionalId(maps, "tunnels", source.tunnelId);
      row.ruleId = null;
      return {
        row,
        existingWhere: row.hostId ? { groupId: row.groupId, memberType: row.memberType, hostId: row.hostId }
          : row.tunnelId ? { groupId: row.groupId, memberType: row.memberType, tunnelId: row.tunnelId } : undefined,
      };
    case "forward_rules":
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      row.userId = mapRequiredId(maps, "users", source.userId);
      row.tunnelId = mapOptionalId(maps, "tunnels", source.tunnelId);
      row.forwardGroupId = mapOptionalId(maps, "forward_groups", source.forwardGroupId);
      row.forwardGroupRuleId = null;
      row.forwardGroupMemberId = mapOptionalId(maps, "forward_group_members", source.forwardGroupMemberId);
      row.isRunning = false;
      row.pendingDelete = source.pendingDelete ?? false;
      return {
        row,
        existingWhere: row.name ? {
          hostId: row.hostId, userId: row.userId, name: row.name, sourcePort: row.sourcePort, protocol: row.protocol || "both",
          ...(row.tunnelId ? { tunnelId: row.tunnelId } : {}),
          ...(row.forwardGroupId ? { forwardGroupId: row.forwardGroupId } : {}),
          ...(row.forwardGroupMemberId ? { forwardGroupMemberId: row.forwardGroupMemberId } : {}),
        } : undefined,
      };
    case "operations_traffic_daily":
    case "operations_source_daily": {
      const historicalId = (ref: string, v: unknown) => mapId(maps, ref, v) || -Math.abs(Number(v) || 0);
      row.ruleId = historicalId("forward_rules", source.ruleId);
      row.logicalRuleId = historicalId("forward_rules", source.logicalRuleId);
      row.hostId = historicalId("hosts", source.hostId);
      row.userId = historicalId("users", source.userId);
      if (table === "operations_traffic_daily") {
        const [kind, id] = String(source.resourceKey || "").split(":");
        row.resourceKey = `${kind}:${historicalId(kind === "group" ? "forward_groups" : kind === "tunnel" ? "tunnels" : "hosts", id)}`;
        return { row, existingWhere: { dayStart: row.dayStart, ruleId: row.ruleId, hostId: row.hostId, userId: row.userId, resourceKey: row.resourceKey } };
      }
      return { row, existingWhere: { dayStart: row.dayStart, ruleId: row.ruleId, hostId: row.hostId, ip: row.ip } };
    }
    case "agent_traffic_reports":
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      row.producerId = String(source.producerId || row.producerId || "").trim().slice(0, 128) || null;
      row.reportId = String(source.reportId || row.reportId || "").slice(0, 128);
      return row.reportId ? { row, existingWhere: row.producerId ? { hostId: row.hostId, producerId: row.producerId } : { hostId: row.hostId, reportId: row.reportId } } : null;
    case "probe_counter_snapshots": {
      const refTable = source.kind === "rule" ? "forward_rules" : source.kind === "tunnel" ? "tunnels" : source.kind === "forwardGroup" ? "forward_groups" : null;
      if (!refTable) return null;
      row.refId = mapRequiredId(maps, refTable, source.refId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row, existingWhere: { hostId: row.hostId, kind: row.kind, refId: row.refId, probeKey: row.probeKey, epoch: row.epoch, totalCount: row.totalCount } };
    }
    case "operations_ip_geo":
    case "ip_geo_cache":
      return { row, existingWhere: row.address ? { address: row.address } : undefined };
    case "system_settings": {
      const key = String(source.key || "");
      return key && !SKIPPED_SYSTEM_SETTING_KEYS.has(key) ? { row: { key, value: source.value ?? null, updatedAt: source.updatedAt || nowDate() }, existingWhere: { key } } : null;
    }
    case "config_audit_events": {
      const ref = AUDIT_RESOURCE_TABLES[String(source.resourceType || "").trim()] || null;
      const rawRes = toNumberId(source.resourceId);
      row.resourceId = ref && rawRes ? (maps[ref]?.get(rawRes) ?? rawRes) : (rawRes ?? 0);
      for (const [field, target] of [["hostId", "hosts"], ["actorUserId", "users"]] as const) {
        if (source[field] !== undefined && source[field] !== null) {
          const raw = toNumberId(source[field]);
          row[field] = raw ? (maps[target]?.get(raw) ?? raw) : null;
        }
      }
      return { row };
    }
    default:
      return { row };
  }
}

async function updateMappedColumn(table: string, column: string, updates: Array<{ id: number; value: number }>) {
  const rows = [...new Map(updates.map((u) => [u.id, u.value]))].map(([id, value]) => ({ id, value }));
  for (const chunk of inChunks(rows, 250)) {
    const cases = chunk.map(() => "WHEN ? THEN ?").join(" ");
    await executeRaw(
      `UPDATE ${quote(table)} SET ${quote(column)} = CASE ${quote("id")} ${cases} ELSE ${quote(column)} END WHERE ${quote("id")} IN (${sqlPlaceholders(chunk.length)})`,
      [...chunk.flatMap((i) => [i.id, i.value]), ...chunk.map((i) => i.id)],
    );
  }
}

async function fixDeferredForwardGroupReferences(snapshot: MigrationSnapshot, maps: ImportMaps) {
  const errors: string[] = [];
  const collect = (srcTable: string, srcCol: string, refTable: string, strict = false) => {
    const out: Array<{ id: number; value: number }> = [];
    for (const row of sortedSnapshotRows(snapshot, srcTable)) {
      const nextId = mapId(maps, srcTable, row.id);
      if (!nextId) continue;
      try {
        const val = strict ? mapOptionalId(maps, refTable, row[srcCol]) : mapId(maps, refTable, row[srcCol]);
        if (val) out.push({ id: nextId, value: val });
      } catch (error) {
        errors.push(`${srcTable}#${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return out;
  };
  const tasks: Array<[string, string, Array<{ id: number; value: number }>]> = [
    ["tunnels", "entryGroupId", collect("tunnels", "entryGroupId", "forward_groups")],
    ["tunnels", "exitGroupId", collect("tunnels", "exitGroupId", "forward_groups")],
    ["forward_groups", "entryGroupId", collect("forward_groups", "entryGroupId", "forward_groups")],
    ["forward_groups", "activeMemberId", collect("forward_groups", "activeMemberId", "forward_group_members", true)],
    ["forward_group_members", "ruleId", collect("forward_group_members", "ruleId", "forward_rules", true)],
    ["forward_rules", "forwardGroupRuleId", collect("forward_rules", "forwardGroupRuleId", "forward_rules", true)],
  ];
  await withDatabaseTransaction(async () => {
    for (const [table, col, updates] of tasks) await updateMappedColumn(table, col, updates);
  });
  if (errors.length > 0) throw new Error(`${errors.length} 条延迟关联无法恢复；${errors.slice(0, 3).join("；")}`);
}

async function resetImportedRuntimeState(maps: ImportMaps) {
  const now = Math.floor(Date.now() / 1000);
  const updateByIds = async (table: string, ids: number[], patch: Record<string, any>) => {
    const cols = Object.keys(patch);
    for (const chunk of inChunks(ids, 400)) {
      await executeRaw(
        `UPDATE ${quote(table)} SET ${cols.map((k) => `${quote(k)} = ?`).join(", ")} WHERE ${quote("id")} IN (${sqlPlaceholders(chunk.length)})`,
        [...cols.map((k) => normalizeValue(patch[k])), ...chunk],
      );
    }
  };
  const uniqueVals = (table: string) => [...new Set([...(maps[table]?.values() || [])])].filter(Boolean);
  await withDatabaseTransaction(async () => {
    await updateByIds("hosts", uniqueVals("hosts"), {
      isOnline: false, lastHeartbeat: null, mimicAvailable: null, mimicVersion: null, mimicStatus: "pending", mimicMessage: null, mimicCheckedAt: null,
      agentUpgradeRequested: false, agentUpgradeTargetVersion: null, agentUpgradeReleaseVersion: null, agentUpgradeRequestedAt: null, updatedAt: now,
    });
    await updateByIds("tunnels", uniqueVals("tunnels"), { isRunning: false, updatedAt: now });
    await updateByIds("forward_rules", uniqueVals("forward_rules"), { isRunning: false, updatedAt: now });
  });
}

async function syncPostgresqlSequences() {
  if (getDatabaseKind() !== "postgresql") return;
  for (const table of MIGRATION_TABLES) {
    if (table === "system_settings") continue;
    const maxId = `COALESCE((SELECT MAX(${quote("id")}) FROM ${quote(table)}), 0)`;
    await executeRaw(
      `SELECT CASE WHEN pg_get_serial_sequence(?, 'id') IS NOT NULL THEN setval(pg_get_serial_sequence(?, 'id')::regclass, GREATEST(${maxId}, 1), ${maxId} > 0) END`,
      [table, table],
    );
  }
}

export async function importMigrationSnapshot(
  snapshot: MigrationSnapshot,
  options: { targetPanelUrl?: string; onProgress?: (progress: number, step: string) => void; onImportedIds?: (ids: MigrationImportedIds) => void } | ((progress: number, step: string) => void) = {},
): Promise<MigrationImportResult> {
  const onProgress = typeof options === "function" ? options : options.onProgress;
  const targetPanelUrl = typeof options === "function" ? undefined : options.targetPanelUrl;
  const onImportedIds = typeof options === "function" ? undefined : options.onImportedIds;
  await connectDatabase();
  await ensureDatabaseSchema();
  if (!snapshot || snapshot.version !== 1 || !snapshot.tables || typeof snapshot.tables !== "object") throw new Error("迁移数据格式无效");

  const existingData = await getPanelDataSummary({ useCache: false });
  const mode = existingData.hasExistingData ? "incremental" : "restore";
  const dataScope = normalizePanelMigrationScope(snapshot.dataScope);
  const summary = summarizeMigrationSnapshot(snapshot);
  const maps: ImportMaps = Object.fromEntries(MIGRATION_TABLES.map((t) => [t, new Map<number, number>()]));
  const inserted: Record<string, number> = {}, updated: Record<string, number> = {}, reused: Record<string, number> = {}, skipped: Record<string, number> = {};
  const warnings: string[] = [];

  const totalRows = Math.max(1, IMPORT_TABLE_ORDER.reduce((sum, t) => sum + (snapshot.tables?.[t]?.length || 0), 0));
  let processed = 0, lastProgress = -1, lastProgressAt = 0;
  const reportRowProgress = (table: string, force = false) => {
    const progress = Math.min(90, 45 + Math.floor((processed / totalRows) * 45));
    const now = Date.now();
    if (!force && progress === lastProgress && now - lastProgressAt < 1_000) return;
    lastProgress = progress; lastProgressAt = now;
    onProgress?.(progress, `正在导入 ${table}（${processed}/${totalRows}）`);
  };
  let mysqlStep = 1;
  if (getDatabaseKind() === "mysql") {
    const [row] = await queryRaw<{ step: number | string }>("SELECT @@auto_increment_increment AS step");
    mysqlStep = Math.max(1, Number(row?.step || 1));
  }

  onProgress?.(40, mode === "incremental" ? "正在增量合并旧面板数据" : "正在导入旧面板数据");
  const recordMapped = (table: string, counter: Record<string, number>, oldId: number, newId: number) => {
    maps[table].set(oldId, newId);
    incrementCounter(counter, table);
    processed += 1;
    reportRowProgress(table);
  };
  const recordSkip = (table: string, source: Record<string, any>, error?: unknown) => {
    incrementCounter(skipped, table);
    processed += 1;
    reportRowProgress(table);
    if (error !== undefined) console.warn(`[Migration] skipped ${table}#${source.id || "-"}: ${error instanceof Error ? error.message : String(error)}`);
  };

  for (const table of IMPORT_TABLE_ORDER) {
    const rows = sortedSnapshotRows(snapshot, table);
    if (rows.length === 0) continue;
    reportRowProgress(table, true);

    if (table === "system_settings") {
      for (const source of rows) {
        try {
          const prepared = await prepareImportRow(table, source, maps);
          if (!prepared) { incrementCounter(skipped, table); continue; }
          const status = await insertOrReuseSystemSetting(prepared.row, mode);
          incrementCounter(status === "inserted" ? inserted : status === "updated" ? updated : status === "reused" ? reused : skipped, table);
        } catch (error) {
          incrementCounter(skipped, table);
          console.warn(`[Migration] skipped ${table}#${source.id || "-"}: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          processed += 1;
          reportRowProgress(table);
        }
      }
      reportRowProgress(table, true);
      continue;
    }

    const restoreDirect = mode === "restore" && table !== "users";
    const preparedRows: PreparedGeneratedRow[] = [];
    for (const source of rows) {
      const oldId = toNumberId(source.id);
      try {
        if (!oldId) throw new Error("源数据缺少有效 ID");
        const prepared = await prepareImportRow(table, source, maps);
        if (!prepared) { recordSkip(table, source); continue; }
        preparedRows.push({
          source, oldId, existingWhere: prepared.existingWhere,
          payload: normalizeImportPayload(table, restoreDirect ? { id: oldId, ...prepared.row } : prepared.row),
        });
      } catch (error) {
        recordSkip(table, source, error);
      }
    }

    if (restoreDirect) {
      await insertGroupedRows(
        preparedRows,
        async (columns, batch) => {
          await withDatabaseTransaction(() => executeRaw(buildBatchInsertSql(table, columns, batch.length), batch.flatMap((i) => columns.map((c) => normalizeValue(i.payload[c])))));
          for (const row of batch) recordMapped(table, inserted, row.oldId, row.oldId);
        },
        (row, error) => recordSkip(table, row.source, error),
      );
      reportRowProgress(table, true);
      continue;
    }

    const destinationHasRows = await hasAnyRows(table);
    let existingIds = new Map<string, number>();
    let preloadFailed = false;
    if (destinationHasRows && preparedRows.some((r) => !!r.existingWhere)) {
      try { existingIds = await preloadExistingImportIds(table, preparedRows); } catch (error) {
        preloadFailed = true;
        console.warn(`[Migration] bulk duplicate lookup failed table=${table}, falling back to row lookup: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const generatedRows: PreparedGeneratedRow[] = [];
    for (const row of preparedRows) {
      const existingId = destinationHasRows && row.existingWhere
        ? (preloadFailed ? await findExistingId(table, row.existingWhere) : (existingIds.get(importLookupDescriptor(row.existingWhere)?.key || "") || null))
        : null;
      if (existingId) recordMapped(table, reused, row.oldId, existingId);
      else generatedRows.push(row);
    }
    await insertGroupedRows(
      generatedRows,
      async (columns, batch) => {
        const sql = buildBatchInsertSql(table, columns, batch.length);
        const params = batch.flatMap((i) => columns.map((c) => normalizeValue(i.payload[c])));
        const ids = await withDatabaseTransaction(async () => {
          if (getDatabaseKind() === "mysql") {
            const firstId = toNumberId(((await executeRaw(sql, params)) as any)?.insertId);
            if (!firstId) throw new Error("批量写入后未返回有效 ID");
            return batch.map((_, idx) => firstId + idx * mysqlStep);
          }
          const returned = await queryRaw<{ id: number | string }>(`${sql} RETURNING ${quote("id")}`, params);
          const mappedIds = returned.map((i) => toNumberId(i.id)).filter((id): id is number => !!id);
          if (mappedIds.length !== batch.length) throw new Error("批量写入返回的 ID 数量不一致");
          return mappedIds;
        });
        batch.forEach((row, idx) => recordMapped(table, inserted, row.oldId, ids[idx]));
      },
      async (row, error) => {
        const existingId = row.existingWhere ? await findExistingId(table, row.existingWhere) : null;
        if (existingId) recordMapped(table, reused, row.oldId, existingId);
        else recordSkip(table, row.source, error);
      },
    );
    reportRowProgress(table, true);
  }

  const criticalSkipped = Object.entries(skipped).filter(([t, count]) => count > 0 && !BEST_EFFORT_MIGRATION_TABLES.has(t as MigrationTableName));
  if (criticalSkipped.length > 0) {
    warnings.push(`部分关键数据未能导入：${criticalSkipped.map(([t, c]) => `${t} ${c} 条`).join("，")}。其余数据已经导入，请先检查结果，不要重复提交同一备份。`);
  }
  onImportedIds?.({ hosts: Object.fromEntries(maps.hosts || []), tunnels: Object.fromEntries(maps.tunnels || []), forwardRules: Object.fromEntries(maps.forward_rules || []) });

  const runPostImportStep = async (label: string, task: () => Promise<void>) => {
    try { await task(); } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warnings.push(`${label}未完全完成：${detail}`);
      console.warn(`[Migration] ${label} failed after rows were imported: ${detail}`);
    }
  };

  onProgress?.(92, "正在修复关联关系");
  await runPostImportStep("关联关系修复", () => fixDeferredForwardGroupReferences(snapshot, maps));
  await runPostImportStep("运行状态重置", () => resetImportedRuntimeState(maps));
  await runPostImportStep("数据库序列同步", syncPostgresqlSequences);

  onProgress?.(95, "正在恢复系统标记");
  await runPostImportStep("系统标记恢复", async () => {
    await setSetting("setupDataChoice", "use-existing");
    await setSetting("lastPanelImportAt", String(Math.floor(Date.now() / 1000)));
    await setSetting("lastPanelImportMode", mode);
    await setSetting("lastPanelMigrationScope", dataScope);
    if (targetPanelUrl) await setSetting("panelPublicUrl", normalizePanelUrl(targetPanelUrl));
  });
  invalidatePanelDataSummaryCache();
  const [{ invalidateAgentAuthTokenCandidates }, { clearAllHostOccupiedPorts }, { clearLinkAccessScopeCache }, { displayQueries }, { dashboardSummaries, operationsSummaries }] = await Promise.all([
    import("./repositories/tokenRepository"), import("./hostOccupiedPorts"), import("./linkAccessView"), import("./displayQueryCache"), import("./backgroundSummaryCache"),
  ]);
  invalidateAgentAuthTokenCandidates(); clearAllHostOccupiedPorts(); clearLinkAccessScopeCache(); displayQueries.invalidate(); dashboardSummaries.clear(); operationsSummaries.clear();

  onProgress?.(96, "正在重建流量汇总缓存");
  const importedTrafficBuckets = (snapshot.tables.traffic_stat_buckets?.length || 0) > 0;
  const importedTrafficCounters = (snapshot.tables.forward_rule_traffic_counters?.length || 0) > 0 || (snapshot.tables.user_traffic_counters?.length || 0) > 0;
  const rebuildCombined = mode === "incremental" && dataScope === "full" && (snapshot.tables.traffic_stats?.length || 0) > 0;
  await ensureTrafficStatBucketsBackfilled({
    preserveExisting: !rebuildCombined && (mode === "incremental" || importedTrafficBuckets),
    force: dataScope === "full" && (snapshot.tables.traffic_stats?.length || 0) > 0,
  }).catch((e) => console.warn("[TrafficSummary] Post-migration bucket backfill skipped:", e instanceof Error ? e.message : String(e)));
  await ensureUserTrafficCountersBackfilled({ preserveExisting: mode === "incremental" || importedTrafficCounters, force: true })
    .catch((e) => console.warn("[TrafficCounter] Post-migration cumulative counter backfill skipped:", e instanceof Error ? e.message : String(e)));

  onProgress?.(97, "正在优化数据库查询性能");
  await maintainCurrentPostgresqlDatabase({ forceAnalyze: true }).catch((e) => console.warn("[PostgreSQL] Post-migration maintenance skipped:", e instanceof Error ? e.message : String(e)));
  await maintainCurrentMysqlDatabase({ forceAnalyze: true }).catch((e) => console.warn("[MySQL] Post-migration maintenance skipped:", e instanceof Error ? e.message : String(e)));

  const sumCounts = (c: Record<string, number>) => Object.values(c).reduce((s, n) => s + Math.max(0, Number(n) || 0), 0);
  return {
    success: true, mode, partial: criticalSkipped.length > 0 || warnings.length > 0, warnings,
    insertedRows: sumCounts(inserted), updatedRows: sumCounts(updated), reusedRows: sumCounts(reused), skippedRows: sumCounts(skipped),
    summary,
    existingData: {
      hasExistingData: existingData.hasExistingData, businessDataCount: existingData.businessDataCount, userCount: existingData.userCount,
      hostCount: existingData.hostCount, ruleCount: existingData.ruleCount, tunnelCount: existingData.tunnelCount, forwardGroupCount: existingData.forwardGroupCount,
    },
    inserted, updated, reused, skipped,
    hostCount: maps.hosts?.size || summary.hostCount,
    panelUrl: targetPanelUrl ? normalizePanelUrl(targetPanelUrl) : undefined,
    dataScope, transferMode: "structured",
  };
}
