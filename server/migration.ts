import nodeCrypto from "crypto";
import { MIGRATION_TABLES, ensureDatabaseSchema, getDatabaseTableDefs } from "./dbSchema";
import {
  connectDatabase,
  executeRaw,
  getDatabaseKind,
  nowDate,
  queryRaw,
  registerDatabaseCloseHook,
  withDatabaseTransaction,
} from "./dbRuntime";
import { countAll, quoteIdentifier } from "./dbCompat";
import { setSetting } from "./repositories/settingsRepository";
import { maintainCurrentPostgresqlDatabase } from "./postgresqlMaintenance";
import { maintainCurrentMysqlDatabase } from "./mysqlMaintenance";
import { APP_VERSION } from "../shared/versions";
import { ensureTrafficStatBucketsBackfilled, ensureUserTrafficCountersBackfilled } from "./repositories/metricsRepository";
import {
  normalizePanelMigrationScope,
  type PanelMigrationScope,
} from "../shared/panelMigration";

export type MigrationJobStatus = "pending" | "running" | "success" | "failed";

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
  agentValidation?: {
    requestedHosts: number;
    reachedHosts: number;
    pendingHosts: number;
  };
  summary: MigrationSnapshotSummary;
  existingData: {
    hasExistingData: boolean;
    businessDataCount: number;
    userCount: number;
    hostCount: number;
    ruleCount: number;
    tunnelCount: number;
    forwardGroupCount: number;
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
  kdf: {
    name: "scrypt";
    salt: string;
    keyLength: 32;
    cost: number;
    blockSize: number;
    parallelization: number;
  };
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

export interface MigrationJob {
  id: string;
  status: MigrationJobStatus;
  progress: number;
  step: string;
  message?: string;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

function normalizePanelUrl(url: string) {
  const value = url.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(value)) return `http://${value}`;
  return value;
}

export function getMigrationJob(_id: string): MigrationJob | null {
  return null;
}

export function hasActivePanelMigration() {
  return false;
}

export const ESSENTIAL_MIGRATION_OMITTED_TABLES = new Set<(typeof MIGRATION_TABLES)[number]>([
  "host_metrics",
  "tunnel_latency_stats",
  "forward_group_latency_stats",
  "traffic_stats",
  "traffic_stat_buckets",
  "operations_traffic_daily",
  "operations_source_daily",
  "operations_source_status",
  "operations_ip_geo",
  "tcping_stats",
  "probe_counter_snapshots",
  "forward_tests",
  "forward_group_events",
  "ip_geo_cache",
  "config_audit_events",
]);

export type MigrationSnapshotExportProgress = {
  table: (typeof MIGRATION_TABLES)[number];
  tableIndex: number;
  tableTotal: number;
  status: "reading" | "complete";
  rowCount?: number;
};

export async function exportMigrationSnapshot(
  sourcePanelUrl?: string,
  options: {
    dataScope?: PanelMigrationScope;
    consistent?: boolean;
    onProgress?: (progress: MigrationSnapshotExportProgress) => void;
  } = {},
): Promise<MigrationSnapshot> {
  await connectDatabase();
  await ensureDatabaseSchema();
  const dataScope = normalizePanelMigrationScope(options.dataScope);
  const tables: MigrationSnapshot["tables"] = {};
  const includedTables = MIGRATION_TABLES.filter((table) => (
    dataScope !== "essential" || !ESSENTIAL_MIGRATION_OMITTED_TABLES.has(table)
  ));
  const readTables = async () => {
    if (options.consistent && getDatabaseKind() === "postgresql") await executeRaw("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    for (let index = 0; index < includedTables.length; index += 1) {
      const table = includedTables[index];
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

type MigrationTableName = (typeof MIGRATION_TABLES)[number];

const PANEL_BACKUP_OMITTED_TABLES = ESSENTIAL_MIGRATION_OMITTED_TABLES;

export function pruneMigrationSnapshotForPanelBackup(snapshot: MigrationSnapshot): MigrationSnapshot {
  const tables: MigrationSnapshot["tables"] = {};
  for (const table of MIGRATION_TABLES) {
    if (PANEL_BACKUP_OMITTED_TABLES.has(table)) continue;
    const rows = snapshot.tables?.[table];
    if (Array.isArray(rows) && rows.length > 0) tables[table] = rows;
  }
  return { ...snapshot, tables };
}

function quote(name: string) {
  return quoteIdentifier(name);
}

function normalizeValue(value: any) {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (typeof value === "boolean" && getDatabaseKind() !== "postgresql") return value ? 1 : 0;
  return value;
}

function compact<T extends Record<string, any>>(obj: T): T {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

const migrationBoolColumns = new Map(
  getDatabaseTableDefs().map((table) => [
    table.name,
    table.columns.filter((column) => column.type === "bool").map((column) => column.name),
  ]),
);

const migrationAllowedColumns = new Map(
  getDatabaseTableDefs().map((table) => [
    table.name,
    new Set(table.columns.map((column) => column.name)),
  ]),
);

function normalizeImportPayload(table: string, row: Record<string, any>) {
  const allowedColumns = migrationAllowedColumns.get(table);
  const raw = compact(row);
  const normalized: Record<string, any> = allowedColumns
    ? Object.fromEntries(Object.entries(raw).filter(([key]) => allowedColumns.has(key)))
    : raw;
  for (const column of migrationBoolColumns.get(table) || []) {
    const value = normalized[column];
    if (value === undefined || value === null) continue;
    normalized[column] = value === true
      || value === 1
      || value === "1"
      || String(value).trim().toLowerCase() === "true";
  }
  return normalized;
}

function toNumberId(value: unknown) {
  const id = Number(value);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function mapId(maps: ImportMaps, table: string, value: unknown) {
  const id = toNumberId(value);
  if (!id) return null;
  return maps[table]?.get(id) ?? null;
}

function mapOptionalId(maps: ImportMaps, table: string, value: unknown) {
  if (value === null || value === undefined || value === "" || value === 0 || value === "0") return null;
  return mapRequiredId(maps, table, value);
}

function mapRequiredId(maps: ImportMaps, table: string, value: unknown) {
  const mapped = mapId(maps, table, value);
  if (!mapped) throw new Error(`依赖数据缺失：${table}#${value}`);
  return mapped;
}

function incrementCounter(target: Record<string, number>, table: string) {
  target[table] = (target[table] || 0) + 1;
}

const PANEL_DATA_SUMMARY_CACHE_TTL_MS = 10_000;
const PANEL_DATA_SUMMARY_TABLES = ["users", "hosts", "forward_rules", "tunnels", "forward_groups"] as const;
const PANEL_DATA_EXTRA_BUSINESS_TABLES = MIGRATION_TABLES.filter(
  (table) => table !== "system_settings" && !(PANEL_DATA_SUMMARY_TABLES as readonly string[]).includes(table),
);

let panelDataSummaryCache: { kind: string | null; expiresAt: number; data: any } | null = null;

export function invalidatePanelDataSummaryCache() {
  panelDataSummaryCache = null;
}

registerDatabaseCloseHook(() => invalidatePanelDataSummaryCache());

async function getTableCount(table: string) {
  const rows = await queryRaw<{ count: number }>(`SELECT ${countAll()} FROM ${quote(table)}`).catch(() => []);
  return Number(rows[0]?.count || 0);
}

async function getPanelCoreCounts() {
  const [row] = await queryRaw<{
    user_count: number | string;
    host_count: number | string;
    rule_count: number | string;
    tunnel_count: number | string;
    forward_group_count: number | string;
  }>(
    `SELECT
      (SELECT COUNT(*) FROM ${quote("users")}) AS user_count,
      (SELECT COUNT(*) FROM ${quote("hosts")}) AS host_count,
      (SELECT COUNT(*) FROM ${quote("forward_rules")}) AS rule_count,
      (SELECT COUNT(*) FROM ${quote("tunnels")}) AS tunnel_count,
      (SELECT COUNT(*) FROM ${quote("forward_groups")}) AS forward_group_count`,
  );
  return {
    userCount: Number(row?.user_count || 0),
    hostCount: Number(row?.host_count || 0),
    ruleCount: Number(row?.rule_count || 0),
    tunnelCount: Number(row?.tunnel_count || 0),
    forwardGroupCount: Number(row?.forward_group_count || 0),
  };
}

async function hasAnyRows(table: string) {
  const rows = await queryRaw(`SELECT 1 AS present FROM ${quote(table)} LIMIT 1`).catch(() => []);
  return rows.length > 0;
}

async function hasExtraBusinessData() {
  if (PANEL_DATA_EXTRA_BUSINESS_TABLES.length === 0) return false;
  const sql = PANEL_DATA_EXTRA_BUSINESS_TABLES
    .map((table) => `SELECT '${table}' AS table_name, CASE WHEN EXISTS (SELECT 1 FROM ${quote(table)} LIMIT 1) THEN 1 ELSE 0 END AS has_rows`)
    .join(" UNION ALL ");
  const rows = await queryRaw<{ table_name: string; has_rows: number | string | boolean }>(sql).catch(() => []);
  if (rows.length > 0) {
    return rows.some((row) => row.has_rows === true || Number(row.has_rows || 0) > 0);
  }
  const flags = await Promise.all(PANEL_DATA_EXTRA_BUSINESS_TABLES.map((table) => hasAnyRows(table)));
  return flags.some(Boolean);
}

export async function getPanelDataSummary(options: { useCache?: boolean } = {}) {
  await connectDatabase();
  await ensureDatabaseSchema();
  const useCache = options.useCache !== false;
  const cacheKind = getDatabaseKind();
  const now = Date.now();
  if (useCache && panelDataSummaryCache && panelDataSummaryCache.kind === cacheKind && panelDataSummaryCache.expiresAt > now) {
    return panelDataSummaryCache.data;
  }

  const coreCounts = await getPanelCoreCounts().catch(async () => ({
    userCount: await getTableCount("users"),
    hostCount: await getTableCount("hosts"),
    ruleCount: await getTableCount("forward_rules"),
    tunnelCount: await getTableCount("tunnels"),
    forwardGroupCount: await getTableCount("forward_groups"),
  }));
  const { userCount, hostCount, ruleCount, tunnelCount, forwardGroupCount } = coreCounts;
  const coreBusinessDataCount = Math.max(0, userCount - 1) + hostCount + ruleCount + tunnelCount + forwardGroupCount;
  const extraBusinessData = coreBusinessDataCount > 0 ? false : await hasExtraBusinessData();
  const businessDataCount = coreBusinessDataCount + (extraBusinessData ? 1 : 0);
  const counts: Record<string, number> = Object.fromEntries(MIGRATION_TABLES.map((table) => [table, 0]));
  counts.users = userCount;
  counts.hosts = hostCount;
  counts.forward_rules = ruleCount;
  counts.tunnels = tunnelCount;
  counts.forward_groups = forwardGroupCount;

  const data = {
    hasExistingData: businessDataCount > 0,
    businessDataCount,
    userCount,
    hostCount,
    ruleCount,
    tunnelCount,
    forwardGroupCount,
    tableCounts: counts,
  };
  if (useCache) {
    panelDataSummaryCache = { kind: cacheKind, expiresAt: now + PANEL_DATA_SUMMARY_CACHE_TTL_MS, data };
  }
  return data;
}

export function summarizeMigrationSnapshot(snapshot: MigrationSnapshot): MigrationSnapshotSummary {
  const tableCounts: Record<string, number> = {};
  for (const table of MIGRATION_TABLES) {
    tableCounts[table] = Array.isArray(snapshot.tables?.[table]) ? snapshot.tables[table].length : 0;
  }
  return {
    exportedAt: snapshot.exportedAt || Date.now(),
    sourcePanelUrl: snapshot.sourcePanelUrl,
    appVersion: snapshot.appVersion,
    userCount: tableCounts.users || 0,
    hostCount: tableCounts.hosts || 0,
    ruleCount: tableCounts.forward_rules || 0,
    tunnelCount: tableCounts.tunnels || 0,
    forwardGroupCount: tableCounts.forward_groups || 0,
    tableCounts,
  };
}

const BACKUP_FORMAT = "justforward-panel-backup" as const;
const ACCEPTED_BACKUP_FORMATS = new Set<string>(["justforward-panel-backup"]);
const BACKUP_CIPHER = "aes-256-gcm" as const;
const BACKUP_KDF = { name: "scrypt" as const, keyLength: 32 as const, cost: 16384, blockSize: 8, parallelization: 1 };

function deriveBackupKey(password: string, salt: Buffer) {
  return nodeCrypto.scryptSync(password, salt, BACKUP_KDF.keyLength, {
    N: BACKUP_KDF.cost,
    r: BACKUP_KDF.blockSize,
    p: BACKUP_KDF.parallelization,
  });
}

export function createPlaintextPanelBackup(snapshot: MigrationSnapshot): PlaintextPanelBackup {
  return {
    format: BACKUP_FORMAT,
    version: 1,
    encrypted: false,
    exportedAt: snapshot.exportedAt || Date.now(),
    appVersion: APP_VERSION,
    snapshot,
  };
}

export function encryptMigrationSnapshot(snapshot: MigrationSnapshot, password: string): EncryptedPanelBackup {
  const trimmedPassword = String(password || "");
  if (trimmedPassword.length < 8) throw new Error("备份密码至少需要 8 位");
  const salt = nodeCrypto.randomBytes(16);
  const iv = nodeCrypto.randomBytes(12);
  const key = deriveBackupKey(trimmedPassword, salt);
  const cipher = nodeCrypto.createCipheriv(BACKUP_CIPHER, key, iv);
  const payload = Buffer.from(JSON.stringify(snapshot), "utf8");
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: BACKUP_FORMAT,
    version: 1,
    encrypted: true,
    exportedAt: snapshot.exportedAt || Date.now(),
    appVersion: APP_VERSION,
    cipher: BACKUP_CIPHER,
    kdf: {
      ...BACKUP_KDF,
      salt: salt.toString("base64"),
    },
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  };
}

export function createPanelBackupEnvelope(snapshot: MigrationSnapshot, password?: string): PanelBackupEnvelope {
  const rawPassword = String(password || "");
  if (!rawPassword) return createPlaintextPanelBackup(snapshot);
  return encryptMigrationSnapshot(snapshot, rawPassword);
}

export function decryptMigrationSnapshotBackup(rawContent: string, password = ""): MigrationSnapshot {
  let backup: any;
  try {
    backup = JSON.parse(rawContent);
  } catch {
    throw new Error("备份文件格式无效，无法解析 JSON");
  }
  if (!backup || !ACCEPTED_BACKUP_FORMATS.has(String(backup.format || "")) || backup.version !== 1) {
    throw new Error("备份文件格式无效或版本不受支持");
  }
  if (backup.encrypted === false) {
    const snapshot = backup.snapshot as MigrationSnapshot;
    if (!snapshot || snapshot.version !== 1 || !snapshot.tables || typeof snapshot.tables !== "object" || Array.isArray(snapshot.tables)) {
      throw new Error("备份内容无效");
    }
    return snapshot;
  }
  if (backup.encrypted !== true) {
    throw new Error("备份文件格式无效或版本不受支持");
  }
  if (!String(password || "")) {
    throw new Error("该备份文件已加密，请输入备份密码");
  }
  if (
    backup.cipher !== BACKUP_CIPHER
    || backup.kdf?.name !== "scrypt"
    || typeof backup.kdf?.salt !== "string"
    || typeof backup.iv !== "string"
    || typeof backup.tag !== "string"
    || typeof backup.data !== "string"
  ) {
    throw new Error("备份文件加密方式不受支持");
  }
  const salt = Buffer.from(backup.kdf.salt, "base64");
  const iv = Buffer.from(backup.iv, "base64");
  const tag = Buffer.from(backup.tag, "base64");
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
    throw new Error("备份密码错误或备份文件已损坏");
  }
  try {
    const key = deriveBackupKey(String(password || ""), salt);
    const decipher = nodeCrypto.createDecipheriv(BACKUP_CIPHER, key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(backup.data, "base64")),
      decipher.final(),
    ]);
    const snapshot = JSON.parse(decrypted.toString("utf8")) as MigrationSnapshot;
    if (!snapshot || snapshot.version !== 1 || !snapshot.tables || typeof snapshot.tables !== "object" || Array.isArray(snapshot.tables)) {
      throw new Error("备份内容无效");
    }
    return snapshot;
  } catch (error) {
    if (error instanceof Error && error.message === "备份内容无效") throw error;
    throw new Error("备份密码错误或备份文件已损坏");
  }
}

type ImportMaps = Record<string, Map<number, number>>;
type PreparedImportRow = {
  row: Record<string, any>;
  existingWhere?: Record<string, any>;
};

const IMPORT_TABLE_ORDER = [
  "users",
  "hosts",
  "agent_installations",
  "tunnels",
  "tunnel_exit_nodes",
  "forward_groups",
  "forward_group_members",
  "forward_rules",
  "rule_groups",
  "rule_group_members",
  "forward_rule_tunnel_exits",
  "tunnel_hops",
  "user_host_permissions",
  "user_tunnel_permissions",
  "user_forward_group_permissions",
  "host_metrics",
  "host_traffic_counters",
  "user_traffic_counters",
  "forward_rule_traffic_counters",
  "resource_traffic_baselines",
  "tunnel_latency_stats",
  "forward_group_latency_stats",
  "traffic_stats",
  "traffic_stat_buckets",
  "operations_traffic_daily",
  "operations_source_daily",
  "operations_source_status",
  "operations_ip_geo",
  "agent_traffic_reports",
  "tcping_stats",
  "probe_counter_snapshots",
  "forward_tests",
  "forward_group_events",
  "ip_geo_cache",
  "config_audit_events",
  "system_settings",
] as const;

const BEST_EFFORT_MIGRATION_TABLES = new Set<MigrationTableName>([
  "resource_traffic_baselines",
  "host_metrics",
  "host_traffic_counters",
  "user_traffic_counters",
  "forward_rule_traffic_counters",
  "traffic_stats",
  "traffic_stat_buckets",
  "operations_traffic_daily",
  "operations_source_daily",
  "operations_source_status",
  "operations_ip_geo",
  "tunnel_latency_stats",
  "forward_group_latency_stats",
  "ip_geo_cache",
  "tcping_stats",
  "probe_counter_snapshots",
  "forward_tests",
  "forward_group_events",
  "config_audit_events",
  "system_settings",
]);

const missingImportTables = MIGRATION_TABLES.filter(
  (table) => !(IMPORT_TABLE_ORDER as readonly string[]).includes(table),
);
if (missingImportTables.length > 0) {
  throw new Error(`Migration import order is incomplete: ${missingImportTables.join(", ")}`);
}

function sortedSnapshotRows(snapshot: MigrationSnapshot, table: string) {
  return [...(snapshot.tables?.[table] || [])].sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
}

async function findExistingRow(table: string, where: Record<string, any>) {
  const entries = Object.entries(where).filter(([, value]) => value !== undefined && value !== null && value !== "");
  if (entries.length === 0) return null;
  const conditions = entries.map(([key]) => `${quote(key)} = ?`).join(" AND ");
  const rows = await queryRaw<Record<string, any>>(
    `SELECT * FROM ${quote(table)} WHERE ${conditions} LIMIT 1`,
    entries.map(([, value]) => normalizeValue(value)),
  ).catch(() => []);
  return rows[0] || null;
}

async function findExistingId(table: string, where: Record<string, any>) {
  const row = await findExistingRow(table, where);
  const id = toNumberId(row?.id);
  return id || null;
}

async function insertOrReuseSystemSetting(row: Record<string, any>, mode: "restore" | "incremental") {
  const key = String(row.key || "");
  if (!key) return "skipped" as const;
  const existing = await findExistingRow("system_settings", { key });
  if (existing) {
    if (mode === "restore") {
      await setSetting(key, row.value ?? null);
      return "updated" as const;
    }
    return "reused" as const;
  }
  await setSetting(key, row.value ?? null);
  return "inserted" as const;
}

type PreparedRestoreRow = {
  source: Record<string, any>;
  oldId: number;
  payload: Record<string, any>;
};

type PreparedGeneratedRow = PreparedRestoreRow & {
  existingWhere?: Record<string, any>;
};

const STRUCTURED_MIGRATION_BATCH_ROWS = 500;

function chunkValues<T>(values: T[], size: number) {
  const chunks: T[][] = [];
  const safeSize = Math.max(1, Math.floor(size));
  for (let index = 0; index < values.length; index += safeSize) {
    chunks.push(values.slice(index, index + safeSize));
  }
  return chunks;
}

function importLookupEntries(where?: Record<string, any>) {
  if (!where) return [];
  return Object.entries(where)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .sort(([left], [right]) => left.localeCompare(right));
}

function canonicalImportLookupValue(value: any) {
  const normalized = normalizeValue(value);
  if (typeof normalized === "boolean") return `n:${normalized ? "1" : "0"}`;
  if (typeof normalized === "number" || typeof normalized === "bigint") return `n:${String(normalized)}`;
  const text = String(normalized);
  return `s:${getDatabaseKind() === "mysql" ? text.toLocaleLowerCase("en-US") : text}`;
}

function importLookupDescriptor(where?: Record<string, any>) {
  const entries = importLookupEntries(where);
  if (entries.length === 0) return null;
  const columns = entries.map(([column]) => column);
  const signature = columns.join("\u001f");
  return {
    columns,
    signature,
    key: `${signature}\u001d${entries.map(([, value]) => canonicalImportLookupValue(value)).join("\u001e")}`,
  };
}

async function preloadExistingImportIds(table: string, rows: PreparedGeneratedRow[]) {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const descriptor = importLookupDescriptor(row.existingWhere);
    if (descriptor) groups.set(descriptor.signature, descriptor.columns);
  }
  const ids = new Map<string, number>();
  for (const columns of groups.values()) {
    const existingRows = await queryRaw<Record<string, any>>(
      `SELECT ${[quote("id"), ...columns.map(quote)].join(", ")} FROM ${quote(table)}`,
    );
    for (const existing of existingRows) {
      const descriptor = importLookupDescriptor(Object.fromEntries(columns.map((column) => [column, existing[column]])));
      const id = toNumberId(existing.id);
      if (descriptor && id) ids.set(descriptor.key, id);
    }
  }
  return ids;
}

function structuredMigrationParameterLimit() {
  if (getDatabaseKind() === "sqlite") return 900;
  if (getDatabaseKind() === "postgresql") return 30_000;
  return 10_000;
}

function restoreRowSignature(payload: Record<string, any>) {
  return Object.keys(payload).sort().join("\u0000");
}

async function executeRestoreBatch(table: string, columns: string[], rows: PreparedRestoreRow[]) {
  const rowPlaceholders = `(${columns.map(() => "?").join(", ")})`;
  const sql = `INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES ${rows.map(() => rowPlaceholders).join(", ")}`;
  const params = rows.flatMap((item) => columns.map((column) => normalizeValue(item.payload[column])));
  await withDatabaseTransaction(async () => {
    await executeRaw(sql, params);
  });
}

async function insertRestoreBatchWithIsolation(
  table: string,
  columns: string[],
  rows: PreparedRestoreRow[],
  onInserted: (row: PreparedRestoreRow) => void,
  onSkipped: (row: PreparedRestoreRow, error: unknown) => void,
): Promise<void> {
  if (rows.length === 0) return;
  try {
    await executeRestoreBatch(table, columns, rows);
    for (const row of rows) onInserted(row);
  } catch (error) {
    if (rows.length === 1) {
      onSkipped(rows[0], error);
      return;
    }
    const middle = Math.ceil(rows.length / 2);
    await insertRestoreBatchWithIsolation(table, columns, rows.slice(0, middle), onInserted, onSkipped);
    await insertRestoreBatchWithIsolation(table, columns, rows.slice(middle), onInserted, onSkipped);
  }
}

async function insertRestoreRows(
  table: string,
  rows: PreparedRestoreRow[],
  onInserted: (row: PreparedRestoreRow) => void,
  onSkipped: (row: PreparedRestoreRow, error: unknown) => void,
) {
  const groups = new Map<string, PreparedRestoreRow[]>();
  for (const row of rows) {
    const signature = restoreRowSignature(row.payload);
    const group = groups.get(signature) || [];
    group.push(row);
    groups.set(signature, group);
  }
  for (const group of groups.values()) {
    const columns = Object.keys(group[0].payload).sort();
    const rowsPerBatch = Math.max(1, Math.min(
      STRUCTURED_MIGRATION_BATCH_ROWS,
      Math.floor(structuredMigrationParameterLimit() / Math.max(1, columns.length)),
    ));
    for (let index = 0; index < group.length; index += rowsPerBatch) {
      await insertRestoreBatchWithIsolation(
        table,
        columns,
        group.slice(index, index + rowsPerBatch),
        onInserted,
        onSkipped,
      );
    }
  }
}

async function executeGeneratedBatch(
  table: string,
  columns: string[],
  rows: PreparedGeneratedRow[],
  mysqlStep: number,
) {
  const rowPlaceholders = `(${columns.map(() => "?").join(", ")})`;
  const sql = `INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES ${rows.map(() => rowPlaceholders).join(", ")}`;
  const params = rows.flatMap((item) => columns.map((column) => normalizeValue(item.payload[column])));
  return withDatabaseTransaction(async () => {
    if (getDatabaseKind() === "mysql") {
      const result: any = await executeRaw(sql, params);
      const firstId = toNumberId(result?.insertId);
      if (!firstId) throw new Error("批量写入后未返回有效 ID");
      return rows.map((_, index) => firstId + index * mysqlStep);
    }
    const returned = await queryRaw<{ id: number | string }>(`${sql} RETURNING ${quote("id")}`, params);
    const ids = returned.map((item) => toNumberId(item.id)).filter((id): id is number => !!id);
    if (ids.length !== rows.length) throw new Error("批量写入返回的 ID 数量不一致");
    return ids;
  });
}

async function insertGeneratedBatchWithIsolation(
  table: string,
  columns: string[],
  rows: PreparedGeneratedRow[],
  mysqlStep: number,
  onInserted: (row: PreparedGeneratedRow, id: number) => void,
  onReused: (row: PreparedGeneratedRow, id: number) => void,
  onSkipped: (row: PreparedGeneratedRow, error: unknown) => void,
): Promise<void> {
  if (rows.length === 0) return;
  try {
    const ids = await executeGeneratedBatch(table, columns, rows, mysqlStep);
    rows.forEach((row, index) => onInserted(row, ids[index]));
  } catch (error) {
    if (rows.length === 1) {
      const row = rows[0];
      const existingId = row.existingWhere ? await findExistingId(table, row.existingWhere) : null;
      if (existingId) onReused(row, existingId);
      else onSkipped(row, error);
      return;
    }
    const middle = Math.ceil(rows.length / 2);
    await insertGeneratedBatchWithIsolation(
      table,
      columns,
      rows.slice(0, middle),
      mysqlStep,
      onInserted,
      onReused,
      onSkipped,
    );
    await insertGeneratedBatchWithIsolation(
      table,
      columns,
      rows.slice(middle),
      mysqlStep,
      onInserted,
      onReused,
      onSkipped,
    );
  }
}

async function insertGeneratedRows(
  table: string,
  rows: PreparedGeneratedRow[],
  mysqlStep: number,
  onInserted: (row: PreparedGeneratedRow, id: number) => void,
  onReused: (row: PreparedGeneratedRow, id: number) => void,
  onSkipped: (row: PreparedGeneratedRow, error: unknown) => void,
) {
  const groups = new Map<string, PreparedGeneratedRow[]>();
  for (const row of rows) {
    const signature = restoreRowSignature(row.payload);
    const group = groups.get(signature) || [];
    group.push(row);
    groups.set(signature, group);
  }
  for (const group of groups.values()) {
    const columns = Object.keys(group[0].payload).sort();
    const rowsPerBatch = Math.max(1, Math.min(
      STRUCTURED_MIGRATION_BATCH_ROWS,
      Math.floor(structuredMigrationParameterLimit() / Math.max(1, columns.length)),
    ));
    for (let index = 0; index < group.length; index += rowsPerBatch) {
      await insertGeneratedBatchWithIsolation(
        table,
        columns,
        group.slice(index, index + rowsPerBatch),
        mysqlStep,
        onInserted,
        onReused,
        onSkipped,
      );
    }
  }
}

async function sanitizeUserUniqueFields(row: Record<string, any>) {
  for (const key of ["telegramId", "telegramBindCode", "telegramLoginCode", "discordId", "discordBindCode", "discordLoginCode"]) {
    if (!row[key]) continue;
    const existing = await findExistingId("users", { [key]: row[key] });
    if (existing) {
      row[key] = null;
      if (key === "telegramBindCode") row.telegramBindCodeExpiresAt = null;
      if (key === "telegramLoginCode") row.telegramLoginCodeExpiresAt = null;
      if (key === "discordBindCode") row.discordBindCodeExpiresAt = null;
      if (key === "discordLoginCode") row.discordLoginCodeExpiresAt = null;
    }
  }
}

function mappedResourceId(maps: ImportMaps, resourceType: unknown, resourceId: unknown) {
  const type = String(resourceType || "");
  if (type === "host") return mapRequiredId(maps, "hosts", resourceId);
  if (type === "tunnel") return mapRequiredId(maps, "tunnels", resourceId);
  if (type === "forward_group") return mapRequiredId(maps, "forward_groups", resourceId);
  return toNumberId(resourceId);
}

function mapStoredHostIds(maps: ImportMaps, value: unknown) {
  if (value === null || value === undefined || value === "") return value;
  let parsed: unknown[];
  if (Array.isArray(value)) {
    parsed = value;
  } else {
    const raw = String(value).trim();
    if (raw.startsWith("[")) {
      try {
        const json = JSON.parse(raw);
        if (!Array.isArray(json)) throw new Error("invalid host list");
        parsed = json;
      } catch {
        throw new Error("主机范围格式无效");
      }
    } else {
      parsed = raw.split(",").map((item) => item.trim()).filter(Boolean);
    }
  }
  const mapped = Array.from(new Set(parsed.map((hostId) => mapRequiredId(maps, "hosts", hostId))));
  return mapped.length > 0 ? mapped.sort((a, b) => a - b).join(",") : null;
}

async function prepareImportRow(table: string, source: Record<string, any>, maps: ImportMaps): Promise<PreparedImportRow | null> {
  const row = { ...source };
  delete row.id;

  switch (table) {
    case "users":
      if (!row.username) return null;
      await sanitizeUserUniqueFields(row);
      return { row, existingWhere: { username: row.username } };

    case "hosts":
      row.userId = mapRequiredId(maps, "users", source.userId);
      row.isOnline = false;
      row.lastHeartbeat = null;
      row.agentUpgradeRequested = false;
      row.agentUpgradeTargetVersion = null;
      row.agentUpgradeReleaseVersion = null;
      row.agentUpgradeRequestedAt = null;
      return { row, existingWhere: row.agentToken ? { agentToken: row.agentToken } : undefined };

    case "rule_groups":
      row.userId = mapRequiredId(maps, "users", source.userId);
      return { row, existingWhere: { userId: row.userId, name: row.name } };

    case "rule_group_members":
      row.userId = mapRequiredId(maps, "users", source.userId);
      row.ruleId = mapRequiredId(maps, "forward_rules", source.ruleId);
      row.groupId = mapRequiredId(maps, "rule_groups", source.groupId);
      return { row, existingWhere: { userId: row.userId, ruleId: row.ruleId, groupId: row.groupId } };

    case "tunnels":
      row.entryHostId = mapRequiredId(maps, "hosts", source.entryHostId);
      row.exitHostId = mapRequiredId(maps, "hosts", source.exitHostId);
      row.userId = mapRequiredId(maps, "users", source.userId);
      row.entryGroupId = null;
      row.exitGroupId = null;
      row.isRunning = false;
      return {
        row,
        existingWhere: {
          userId: row.userId,
          name: row.name,
          entryHostId: row.entryHostId,
          exitHostId: row.exitHostId,
          listenPort: row.listenPort,
        },
      };

    case "tunnel_hops":
      row.tunnelId = mapRequiredId(maps, "tunnels", source.tunnelId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row, existingWhere: { tunnelId: row.tunnelId, seq: row.seq } };

    case "tunnel_exit_nodes":
      row.tunnelId = mapRequiredId(maps, "tunnels", source.tunnelId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row, existingWhere: { tunnelId: row.tunnelId, seq: row.seq } };

    case "forward_groups":
      row.userId = mapRequiredId(maps, "users", source.userId);
      row.entryGroupId = null;
      row.activeMemberId = null;
      return {
        row,
        existingWhere: {
          userId: row.userId,
          name: row.name,
          groupMode: row.groupMode || "failover",
        },
      };

    case "forward_group_members":
      row.groupId = mapRequiredId(maps, "forward_groups", source.groupId);
      row.hostId = mapOptionalId(maps, "hosts", source.hostId);
      row.tunnelId = mapOptionalId(maps, "tunnels", source.tunnelId);
      row.ruleId = null;
      return {
        row,
        existingWhere: row.hostId
          ? { groupId: row.groupId, memberType: row.memberType, hostId: row.hostId }
          : row.tunnelId
            ? { groupId: row.groupId, memberType: row.memberType, tunnelId: row.tunnelId }
            : undefined,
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
        existingWhere: row.name
          ? {
              hostId: row.hostId,
              userId: row.userId,
              name: row.name,
              sourcePort: row.sourcePort,
              protocol: row.protocol || "both",
              ...(row.tunnelId ? { tunnelId: row.tunnelId } : {}),
              ...(row.forwardGroupId ? { forwardGroupId: row.forwardGroupId } : {}),
              ...(row.forwardGroupMemberId ? { forwardGroupMemberId: row.forwardGroupMemberId } : {}),
            }
          : undefined,
      };

    case "forward_rule_tunnel_exits":
      row.ruleId = mapRequiredId(maps, "forward_rules", source.ruleId);
      row.tunnelId = mapRequiredId(maps, "tunnels", source.tunnelId);
      row.exitNodeId = mapRequiredId(maps, "tunnel_exit_nodes", source.exitNodeId);
      row.exitHostId = mapRequiredId(maps, "hosts", source.exitHostId);
      return { row, existingWhere: { ruleId: row.ruleId, exitNodeId: row.exitNodeId } };

    case "agent_installations":
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row, existingWhere: { hostId: row.hostId, installationId: row.installationId } };

    case "host_metrics":
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row };

    case "host_traffic_counters":
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row, existingWhere: { hostId: row.hostId } };

    case "user_traffic_counters":
      row.userId = mapRequiredId(maps, "users", source.userId);
      return { row, existingWhere: { userId: row.userId } };

    case "forward_rule_traffic_counters":
      row.ruleId = mapRequiredId(maps, "forward_rules", source.ruleId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      row.userId = mapRequiredId(maps, "users", source.userId);
      return { row, existingWhere: { ruleId: row.ruleId, hostId: row.hostId } };

    case "resource_traffic_baselines":
      row.groupId = mapRequiredId(maps, "forward_groups", source.groupId);
      row.ruleId = mapRequiredId(maps, "forward_rules", source.ruleId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row, existingWhere: { groupId: row.groupId, ruleId: row.ruleId, hostId: row.hostId } };

    case "traffic_stats":
      row.ruleId = mapRequiredId(maps, "forward_rules", source.ruleId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row };

    case "operations_traffic_daily":
    case "operations_source_daily": {
      // Historical rows survive resource deletion. Negative IDs keep deleted
      // identities separate from live destination IDs during merge imports.
      const historicalId = (table: string, value: unknown) => mapId(maps, table, value) || -Math.abs(Number(value) || 0);
      row.ruleId = historicalId("forward_rules", source.ruleId);
      row.logicalRuleId = historicalId("forward_rules", source.logicalRuleId);
      row.hostId = historicalId("hosts", source.hostId);
      row.userId = historicalId("users", source.userId);
      if (table === "operations_traffic_daily") {
        const [kind, id] = String(source.resourceKey || "").split(":");
        const target = kind === "group" ? "forward_groups" : kind === "tunnel" ? "tunnels" : "hosts";
        row.resourceKey = `${kind}:${historicalId(target, id)}`;
        return { row, existingWhere: { dayStart: row.dayStart, ruleId: row.ruleId, hostId: row.hostId, userId: row.userId, resourceKey: row.resourceKey } };
      }
      return { row, existingWhere: { dayStart: row.dayStart, ruleId: row.ruleId, hostId: row.hostId, ip: row.ip } };
    }
    case "operations_source_status":
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row, existingWhere: { hostId: row.hostId } };

    case "traffic_stat_buckets":
      row.userId = mapRequiredId(maps, "users", source.userId);
      row.ruleId = mapRequiredId(maps, "forward_rules", source.ruleId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return {
        row,
        existingWhere: {
          bucketStart: row.bucketStart,
          bucketMinutes: row.bucketMinutes,
          ruleId: row.ruleId,
          hostId: row.hostId,
        },
      };

    case "agent_traffic_reports":
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      row.producerId = String(source.producerId || row.producerId || "").trim().slice(0, 128) || null;
      row.reportId = String(source.reportId || row.reportId || "").slice(0, 128);
      return row.reportId ? {
        row,
        existingWhere: row.producerId
          ? { hostId: row.hostId, producerId: row.producerId }
          : { hostId: row.hostId, reportId: row.reportId },
      } : null;

    case "tunnel_latency_stats":
      row.tunnelId = mapRequiredId(maps, "tunnels", source.tunnelId);
      return { row };

    case "forward_group_latency_stats":
      row.groupId = mapRequiredId(maps, "forward_groups", source.groupId);
      return { row };

    case "tcping_stats":
      row.ruleId = mapRequiredId(maps, "forward_rules", source.ruleId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row };

    case "probe_counter_snapshots": {
      const refTable = source.kind === "rule" ? "forward_rules"
        : source.kind === "tunnel" ? "tunnels" : source.kind === "forwardGroup" ? "forward_groups" : null;
      if (!refTable) return null;
      row.refId = mapRequiredId(maps, refTable, source.refId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row, existingWhere: { hostId: row.hostId, kind: row.kind, refId: row.refId,
        probeKey: row.probeKey, epoch: row.epoch, totalCount: row.totalCount } };
    }

    case "forward_tests":
      row.ruleId = mapRequiredId(maps, "forward_rules", source.ruleId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      row.userId = mapRequiredId(maps, "users", source.userId);
      return { row };

    case "user_host_permissions":
      row.userId = mapRequiredId(maps, "users", source.userId);
      row.hostId = mapRequiredId(maps, "hosts", source.hostId);
      return { row, existingWhere: { userId: row.userId, hostId: row.hostId } };

    case "user_tunnel_permissions":
      row.userId = mapRequiredId(maps, "users", source.userId);
      row.tunnelId = mapRequiredId(maps, "tunnels", source.tunnelId);
      return { row, existingWhere: { userId: row.userId, tunnelId: row.tunnelId } };

    case "user_forward_group_permissions":
      row.userId = mapRequiredId(maps, "users", source.userId);
      row.forwardGroupId = mapRequiredId(maps, "forward_groups", source.forwardGroupId);
      return { row, existingWhere: { userId: row.userId, forwardGroupId: row.forwardGroupId } };

    case "forward_group_events":
      row.groupId = mapRequiredId(maps, "forward_groups", source.groupId);
      row.memberId = mapOptionalId(maps, "forward_group_members", source.memberId);
      return { row };

    case "operations_ip_geo":
    case "ip_geo_cache":
      return { row, existingWhere: row.address ? { address: row.address } : undefined };

    case "system_settings": {
      const key = String(source.key || "");
      if (!key) return null;
      const skippedKeys = new Set([
        "databaseConfigured",
        "databaseType",
        "mysqlConfigured",
        "mysqlHost",
        "mysqlDatabase",
        "postgresqlConfigured",
        "postgresqlHost",
        "postgresqlDatabase",
        "sqlitePath",
        "setupDataChoice",
        "panelPublicUrl",
        "migratedToPanelUrl",
        "migratedAt",
        "panelMigrationId",
        "panelMigrationPhase",
        "panelMigrationTargetPanelUrl",
        "panelMigrationHostIds",
        "panelMigrationSourceUrl",
        "panelMigrationStartedAt",
        "agentMigrationTargetPanelUrl",
        "agentMigrationTargetExpiresAt",
        "lastPanelBackupImportFingerprint",
        "lastPanelBackupImportResult",
        "sidebarMenu",
        "customSidebarPages",
        "supportTicketsEnabled",
        "supportTicketNotificationsEnabled",
        "registrationEnabled",
        "homepageEnabled",
        "homepageCustomEnabled",
        "personalizationTheme",
      ]);
      if (skippedKeys.has(key)) return null;
      return { row: { key, value: source.value ?? null, updatedAt: source.updatedAt || nowDate() }, existingWhere: { key } };
    }

    case "config_audit_events": {
      const resourceType = String(source.resourceType || "").trim();
      const rawResourceId = toNumberId(source.resourceId);
      const resourceTable =
        resourceType === "host"
          ? "hosts"
          : resourceType === "tunnel"
            ? "tunnels"
            : resourceType === "forward_rule" || resourceType === "rule"
              ? "forward_rules"
              : resourceType === "forward_group"
                ? "forward_groups"
                : resourceType === "user"
                  ? "users"
                  : null;
      const mappedResId = resourceTable && rawResourceId
        ? (maps[resourceTable]?.get(rawResourceId) ?? rawResourceId)
        : (rawResourceId ?? 0);
      row.resourceId = mappedResId;
      if (source.hostId !== undefined && source.hostId !== null) {
        const rawHostId = toNumberId(source.hostId);
        row.hostId = rawHostId ? (maps.hosts?.get(rawHostId) ?? rawHostId) : null;
      }
      if (source.actorUserId !== undefined && source.actorUserId !== null) {
        const rawActorId = toNumberId(source.actorUserId);
        row.actorUserId = rawActorId ? (maps.users?.get(rawActorId) ?? rawActorId) : null;
      }
      return { row };
    }

    default:
      return { row };
  }
}

const MIGRATION_ID_BATCH_SIZE = 400;
const MIGRATION_CASE_UPDATE_BATCH_SIZE = 250;

async function updateMappedColumn(
  table: string,
  column: string,
  updates: Array<{ id: number; value: number }>,
) {
  const deduplicated = new Map(updates.map((item) => [item.id, item.value]));
  const rows = [...deduplicated].map(([id, value]) => ({ id, value }));
  for (const chunk of chunkValues(rows, MIGRATION_CASE_UPDATE_BATCH_SIZE)) {
    const cases = chunk.map(() => `WHEN ? THEN ?`).join(" ");
    await executeRaw(
      `UPDATE ${quote(table)} SET ${quote(column)} = CASE ${quote("id")} ${cases} ELSE ${quote(column)} END WHERE ${quote("id")} IN (${chunk.map(() => "?").join(", ")})`,
      [
        ...chunk.flatMap((item) => [item.id, item.value]),
        ...chunk.map((item) => item.id),
      ],
    );
  }
}

async function fixDeferredForwardGroupReferences(snapshot: MigrationSnapshot, maps: ImportMaps) {
  const tunnelEntryGroupUpdates: Array<{ id: number; value: number }> = [];
  const tunnelExitGroupUpdates: Array<{ id: number; value: number }> = [];
  const groupEntryUpdates: Array<{ id: number; value: number }> = [];
  const groupUpdates: Array<{ id: number; value: number }> = [];
  const memberUpdates: Array<{ id: number; value: number }> = [];
  const ruleUpdates: Array<{ id: number; value: number }> = [];
  const errors: string[] = [];

  for (const tunnel of sortedSnapshotRows(snapshot, "tunnels")) {
    const nextId = mapId(maps, "tunnels", tunnel.id);
    if (!nextId) continue;
    const entryGroupId = mapId(maps, "forward_groups", tunnel.entryGroupId);
    if (entryGroupId) tunnelEntryGroupUpdates.push({ id: nextId, value: entryGroupId });
    const exitGroupId = mapId(maps, "forward_groups", tunnel.exitGroupId);
    if (exitGroupId) tunnelExitGroupUpdates.push({ id: nextId, value: exitGroupId });
  }

  for (const group of sortedSnapshotRows(snapshot, "forward_groups")) {
    const nextId = mapId(maps, "forward_groups", group.id);
    if (!nextId) continue;
    const entryGroupId = mapId(maps, "forward_groups", group.entryGroupId);
    if (entryGroupId) groupEntryUpdates.push({ id: nextId, value: entryGroupId });
    try {
      const activeMemberId = mapOptionalId(maps, "forward_group_members", group.activeMemberId);
      if (activeMemberId) groupUpdates.push({ id: nextId, value: activeMemberId });
    } catch (error) {
      errors.push(`forward_groups#${group.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const member of sortedSnapshotRows(snapshot, "forward_group_members")) {
    const nextId = mapId(maps, "forward_group_members", member.id);
    if (!nextId) continue;
    try {
      const ruleId = mapOptionalId(maps, "forward_rules", member.ruleId);
      if (ruleId) memberUpdates.push({ id: nextId, value: ruleId });
    } catch (error) {
      errors.push(`forward_group_members#${member.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const rule of sortedSnapshotRows(snapshot, "forward_rules")) {
    const nextId = mapId(maps, "forward_rules", rule.id);
    if (!nextId) continue;
    try {
      const forwardGroupRuleId = mapOptionalId(maps, "forward_rules", rule.forwardGroupRuleId);
      if (forwardGroupRuleId) ruleUpdates.push({ id: nextId, value: forwardGroupRuleId });
    } catch (error) {
      errors.push(`forward_rules#${rule.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  await withDatabaseTransaction(async () => {
    await updateMappedColumn("tunnels", "entryGroupId", tunnelEntryGroupUpdates);
    await updateMappedColumn("tunnels", "exitGroupId", tunnelExitGroupUpdates);
    await updateMappedColumn("forward_groups", "entryGroupId", groupEntryUpdates);
    await updateMappedColumn("forward_groups", "activeMemberId", groupUpdates);
    await updateMappedColumn("forward_group_members", "ruleId", memberUpdates);
    await updateMappedColumn("forward_rules", "forwardGroupRuleId", ruleUpdates);
  });
  if (errors.length > 0) throw new Error(`${errors.length} 条延迟关联无法恢复；${errors.slice(0, 3).join("；")}`);
}

async function resetImportedRuntimeState(maps: ImportMaps) {
  const now = Math.floor(Date.now() / 1000);
  const hostIds = [...new Set([...(maps.hosts?.values() || [])])].filter(Boolean);
  const tunnelIds = [...new Set([...(maps.tunnels?.values() || [])])].filter(Boolean);
  const ruleIds = [...new Set([...(maps.forward_rules?.values() || [])])].filter(Boolean);
  const updateByIds = async (table: string, ids: number[], patch: Record<string, any>) => {
    if (ids.length === 0) return;
    const columns = Object.keys(patch);
    for (const chunk of chunkValues(ids, MIGRATION_ID_BATCH_SIZE)) {
      await executeRaw(
        `UPDATE ${quote(table)} SET ${columns.map((key) => `${quote(key)} = ?`).join(", ")} WHERE ${quote("id")} IN (${chunk.map(() => "?").join(", ")})`,
        [...columns.map((key) => normalizeValue(patch[key])), ...chunk],
      );
    }
  };
  await withDatabaseTransaction(async () => {
    await updateByIds("hosts", hostIds, {
      isOnline: false,
      lastHeartbeat: null,
      mimicAvailable: null,
      mimicVersion: null,
      mimicStatus: "pending",
      mimicMessage: null,
      mimicCheckedAt: null,
      agentUpgradeRequested: false,
      agentUpgradeTargetVersion: null,
      agentUpgradeReleaseVersion: null,
      agentUpgradeRequestedAt: null,
      updatedAt: now,
    });
    await updateByIds("tunnels", tunnelIds, { isRunning: false, updatedAt: now });
    // Deletion tombstones are durable data; only the Agent runtime state resets after import.
    await updateByIds("forward_rules", ruleIds, { isRunning: false, updatedAt: now });
  });
}

async function syncPostgresqlSequences() {
  if (getDatabaseKind() !== "postgresql") return;
  for (const table of MIGRATION_TABLES) {
    if (table === "system_settings") continue;
    const maxId = `COALESCE((SELECT MAX(${quote("id")}) FROM ${quote(table)}), 0)`;
    await executeRaw(
      `SELECT setval(pg_get_serial_sequence(?, 'id')::regclass, GREATEST(${maxId}, 1), ${maxId} > 0)`,
      [table],
    ).catch(() => undefined);
  }
}

export async function importMigrationSnapshot(
  snapshot: MigrationSnapshot,
  options: {
    targetPanelUrl?: string;
    onProgress?: (progress: number, step: string) => void;
    onImportedIds?: (ids: MigrationImportedIds) => void;
  } | ((progress: number, step: string) => void) = {},
): Promise<MigrationImportResult> {
  const onProgress = typeof options === "function" ? options : options.onProgress;
  const targetPanelUrl = typeof options === "function" ? undefined : options.targetPanelUrl;
  const onImportedIds = typeof options === "function" ? undefined : options.onImportedIds;
  await connectDatabase();
  await ensureDatabaseSchema();
  if (!snapshot || snapshot.version !== 1 || !snapshot.tables || typeof snapshot.tables !== "object") {
    throw new Error("迁移数据格式无效");
  }

  const existingData = await getPanelDataSummary({ useCache: false });
  const mode = existingData.hasExistingData ? "incremental" : "restore";
  const dataScope = normalizePanelMigrationScope(snapshot.dataScope);
  const summary = summarizeMigrationSnapshot(snapshot);
  const maps: ImportMaps = {};
  const inserted: Record<string, number> = {};
  const updated: Record<string, number> = {};
  const reused: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  const warnings: string[] = [];
  for (const table of MIGRATION_TABLES) maps[table] = new Map();

  const totalRows = Math.max(1, IMPORT_TABLE_ORDER.reduce((sum, table) => sum + (snapshot.tables?.[table]?.length || 0), 0));
  let processed = 0;
  let lastProgress = -1;
  let lastProgressAt = 0;
  const reportRowProgress = (table: string, force = false) => {
    const progress = Math.min(90, 45 + Math.floor((processed / totalRows) * 45));
    const now = Date.now();
    if (!force && progress === lastProgress && now - lastProgressAt < 1_000) return;
    lastProgress = progress;
    lastProgressAt = now;
    onProgress?.(progress, `正在导入 ${table}（${processed}/${totalRows}）`);
  };
  let mysqlStep = 1;
  if (getDatabaseKind() === "mysql") {
    const [row] = await queryRaw<{ step: number | string }>("SELECT @@auto_increment_increment AS step");
    mysqlStep = Math.max(1, Number(row?.step || 1));
  }

  onProgress?.(40, mode === "incremental" ? "正在增量合并旧面板数据" : "正在导入旧面板数据");
  for (const table of IMPORT_TABLE_ORDER) {
    const rows = sortedSnapshotRows(snapshot, table);
    if (rows.length === 0) continue;
    reportRowProgress(table, true);

    if (mode === "restore" && table !== "users" && table !== "system_settings") {
      const preparedRows: PreparedRestoreRow[] = [];
      for (const source of rows) {
        const oldId = toNumberId(source.id);
        try {
          if (!oldId) throw new Error("源数据缺少有效 ID");
          const prepared = await prepareImportRow(table, source, maps);
          if (!prepared) {
            incrementCounter(skipped, table);
            processed += 1;
            reportRowProgress(table);
            continue;
          }
          preparedRows.push({
            source,
            oldId,
            payload: normalizeImportPayload(table, { id: oldId, ...prepared.row }),
          });
        } catch (error) {
          incrementCounter(skipped, table);
          processed += 1;
          reportRowProgress(table);
          console.warn(`[Migration] skipped ${table}#${source.id || "-"}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await insertRestoreRows(
        table,
        preparedRows,
        (row) => {
          maps[table].set(row.oldId, row.oldId);
          incrementCounter(inserted, table);
          processed += 1;
          reportRowProgress(table);
        },
        (row, error) => {
          incrementCounter(skipped, table);
          processed += 1;
          reportRowProgress(table);
          console.warn(`[Migration] skipped ${table}#${row.source.id || "-"}: ${error instanceof Error ? error.message : String(error)}`);
        },
      );
      reportRowProgress(table, true);
      continue;
    }

    if (table === "system_settings") {
      for (const source of rows) {
        try {
          const prepared = await prepareImportRow(table, source, maps);
          if (!prepared) {
            incrementCounter(skipped, table);
            continue;
          }
          const status = await insertOrReuseSystemSetting(prepared.row, mode);
          if (status === "inserted") incrementCounter(inserted, table);
          else if (status === "updated") incrementCounter(updated, table);
          else if (status === "reused") incrementCounter(reused, table);
          else incrementCounter(skipped, table);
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

    const destinationHasRows = await hasAnyRows(table);
    const preparedGeneratedRows: PreparedGeneratedRow[] = [];
    for (const source of rows) {
      const oldId = toNumberId(source.id);
      try {
        if (!oldId) throw new Error("源数据缺少有效 ID");
        const prepared = await prepareImportRow(table, source, maps);
        if (!prepared) {
          incrementCounter(skipped, table);
          processed += 1;
          reportRowProgress(table);
          continue;
        }
        preparedGeneratedRows.push({
          source,
          oldId,
          payload: normalizeImportPayload(table, prepared.row),
          existingWhere: prepared.existingWhere,
        });
      } catch (error) {
        incrementCounter(skipped, table);
        processed += 1;
        reportRowProgress(table);
        console.warn(`[Migration] skipped ${table}#${source.id || "-"}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let existingIds = new Map<string, number>();
    let preloadFailed = false;
    if (destinationHasRows && preparedGeneratedRows.some((row) => !!row.existingWhere)) {
      try {
        existingIds = await preloadExistingImportIds(table, preparedGeneratedRows);
      } catch (error) {
        preloadFailed = true;
        console.warn(`[Migration] bulk duplicate lookup failed table=${table}, falling back to row lookup: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const generatedRows: PreparedGeneratedRow[] = [];
    for (const row of preparedGeneratedRows) {
      let existingId: number | null = null;
      if (destinationHasRows && row.existingWhere) {
        if (preloadFailed) {
          existingId = await findExistingId(table, row.existingWhere);
        } else {
          const descriptor = importLookupDescriptor(row.existingWhere);
          existingId = descriptor ? existingIds.get(descriptor.key) || null : null;
        }
      }
      if (existingId) {
        maps[table].set(row.oldId, existingId);
        incrementCounter(reused, table);
        processed += 1;
        reportRowProgress(table);
      } else {
        generatedRows.push(row);
      }
    }
    await insertGeneratedRows(
      table,
      generatedRows,
      mysqlStep,
      (row, newId) => {
        maps[table].set(row.oldId, newId);
        incrementCounter(inserted, table);
        processed += 1;
        reportRowProgress(table);
      },
      (row, existingId) => {
        maps[table].set(row.oldId, existingId);
        incrementCounter(reused, table);
        processed += 1;
        reportRowProgress(table);
      },
      (row, error) => {
        incrementCounter(skipped, table);
        processed += 1;
        reportRowProgress(table);
        console.warn(`[Migration] skipped ${table}#${row.source.id || "-"}: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
    reportRowProgress(table, true);
  }

  const criticalSkipped = Object.entries(skipped)
    .filter(([table, count]) => count > 0 && !BEST_EFFORT_MIGRATION_TABLES.has(table as MigrationTableName));
  if (criticalSkipped.length > 0) {
    warnings.push(`部分关键数据未能导入：${criticalSkipped.map(([table, count]) => `${table} ${count} 条`).join("，")}。其余数据已经导入，请先检查结果，不要重复提交同一备份。`);
  }

  onImportedIds?.({
    hosts: Object.fromEntries(maps.hosts || []),
    tunnels: Object.fromEntries(maps.tunnels || []),
    forwardRules: Object.fromEntries(maps.forward_rules || []),
  });

  const runPostImportStep = async (label: string, task: () => Promise<void>) => {
    try {
      await task();
    } catch (error) {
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
  const { invalidateAgentAuthTokenCandidates } = await import("./repositories/tokenRepository");
  invalidateAgentAuthTokenCandidates();
  const { clearAllHostOccupiedPorts } = await import("./hostOccupiedPorts");
  clearAllHostOccupiedPorts();

  onProgress?.(96, "正在重建流量汇总缓存");
  const importedTrafficBuckets = (snapshot.tables.traffic_stat_buckets?.length || 0) > 0;
  const importedTrafficCounters = (snapshot.tables.forward_rule_traffic_counters?.length || 0) > 0
    || (snapshot.tables.user_traffic_counters?.length || 0) > 0;
  const rebuildCombinedTrafficBuckets = mode === "incremental"
    && dataScope === "full"
    && (snapshot.tables.traffic_stats?.length || 0) > 0;
  await ensureTrafficStatBucketsBackfilled({
    preserveExisting: !rebuildCombinedTrafficBuckets && (mode === "incremental" || importedTrafficBuckets),
    force: dataScope === "full" && (snapshot.tables.traffic_stats?.length || 0) > 0,
  }).catch((error) => {
    console.warn("[TrafficSummary] Post-migration bucket backfill skipped:", error instanceof Error ? error.message : String(error));
  });
  await ensureUserTrafficCountersBackfilled({
    preserveExisting: mode === "incremental" || importedTrafficCounters,
    force: true,
  }).catch((error) => {
    console.warn("[TrafficCounter] Post-migration cumulative counter backfill skipped:", error instanceof Error ? error.message : String(error));
  });

  onProgress?.(97, "正在优化数据库查询性能");
  await maintainCurrentPostgresqlDatabase({ forceAnalyze: true }).catch((error) => {
    console.warn("[PostgreSQL] Post-migration maintenance skipped:", error instanceof Error ? error.message : String(error));
  });
  await maintainCurrentMysqlDatabase({ forceAnalyze: true }).catch((error) => {
    console.warn("[MySQL] Post-migration maintenance skipped:", error instanceof Error ? error.message : String(error));
  });

  const countRows = (counts: Record<string, number>) => Object.values(counts)
    .reduce((sum, count) => sum + Math.max(0, Number(count) || 0), 0);
  const insertedRows = countRows(inserted);
  const updatedRows = countRows(updated);
  const reusedRows = countRows(reused);
  const skippedRows = countRows(skipped);

  return {
    success: true,
    mode,
    partial: criticalSkipped.length > 0 || warnings.length > 0,
    warnings,
    insertedRows,
    updatedRows,
    reusedRows,
    skippedRows,
    summary,
    existingData: {
      hasExistingData: existingData.hasExistingData,
      businessDataCount: existingData.businessDataCount,
      userCount: existingData.userCount,
      hostCount: existingData.hostCount,
      ruleCount: existingData.ruleCount,
      tunnelCount: existingData.tunnelCount,
      forwardGroupCount: existingData.forwardGroupCount,
    },
    inserted,
    updated,
    reused,
    skipped,
    hostCount: maps.hosts?.size || summary.hostCount,
    panelUrl: targetPanelUrl ? normalizePanelUrl(targetPanelUrl) : undefined,
    dataScope,
    transferMode: "structured",
  };
}

