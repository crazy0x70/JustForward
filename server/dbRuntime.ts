import fs from "fs";
import path from "path";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool, PoolOptions, ConnectionOptions } from "mysql2/promise";
import type pg from "pg";
import { loadMysqlDriver, loadPostgresqlDriver, loadSqliteDriver, type SqliteDatabase } from "./databaseDrivers";
import { SCHEMA_DIALECT } from "../drizzle/schema";
import { ENV } from "./env";
import { isDockerRuntime } from "./runtimeEnv";
import { databasePoolSettingsForHostCount } from "./databasePoolSizing";
import { databaseHealth } from "./databaseHealthState";
import { dashboardSummaries, operationsSummaries } from "./backgroundSummaryCache";
import { MYSQL_COMPATIBILITY_FLAGS } from "./mysqlCompatibility";
import { displayQueries } from "./displayQueryCache";
import { clearAllHostOccupiedPorts } from "./hostOccupiedPorts";
import { invalidateAgentAuthTokenCandidates } from "./repositories/tokenRepository";
import { clearRuleLatencyQueryCaches, latencyHistoryQueryCache } from "./ruleLatencyQueryCache";
import { agentStatusOrderGuard } from "./agentStatusOrdering";
import { agentHeartbeatGate, agentStableHeartbeatPlanCache } from "./agentHeartbeatGate";
import { agentTcpingReportGate } from "./agentTcpingReportGate";
import { retryTransactionConflicts, type TransactionAttemptState } from "./transactionRetry";
import { guardDatabasePool } from "./databaseNetworkGuard";

export type DatabaseKind = "mysql" | "sqlite" | "postgresql";
export const MYSQL_MIN_VERSION = "8.0.13";
const MYSQL_MIN_VERSION_PARTS = [8, 0, 13] as const;

export interface MysqlConfig {
  host: string; port: number; user: string; password: string; database: string; ssl?: boolean;
}
export interface SqliteConfig { path: string; }
export type PostgresqlConfig = MysqlConfig;

export type DatabaseConfig =
  | { type: "mysql"; mysql: MysqlConfig }
  | { type: "sqlite"; sqlite: SqliteConfig }
  | { type: "postgresql"; postgresql: PostgresqlConfig };

type Db = any;

function reportingDatabaseClient<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key === "query" || key === "execute") {
        return (...args: any[]) => {
          try {
            const result = Reflect.apply(value, target, args);
            return result && typeof result.catch === "function"
              ? result.catch((error: unknown) => { databaseHealth.unavailable(error); throw error; })
              : result;
          } catch (error) { databaseHealth.unavailable(error); throw error; }
        };
      }
      return value.bind(target);
    },
  });
}

let _kind: DatabaseKind | null = null;
let _pool: Pool | null = null;
let _pgPool: pg.Pool | null = null;
let _sqlite: SqliteDatabase | null = null;
let _db: Db | null = null;
let _databasePoolHostCount = 0;
let _databasePoolSettings = databasePoolSettingsForHostCount(0);

type DatabaseTransactionContext = {
  db: Db;
  mysqlConnection?: any;
  postgresClient?: any;
  sqlite?: SqliteDatabase;
  afterCommit: Array<() => Promise<void> | void>;
  afterSettled: Array<() => Promise<void> | void>;
};

const transactionContext = new AsyncLocalStorage<DatabaseTransactionContext>();
const sqliteConnectionLockContext = new AsyncLocalStorage<{ sqlite: SqliteDatabase; active: boolean }>();
let sqliteConnectionQueue: Promise<void> = Promise.resolve();
let sqliteConnectionPending = 0;
let sqliteConnectionSliceStartedAt = Date.now();
let sqliteConnectionSliceOperations = 0;
let sqliteConnectionSlowLogAt = 0;
const SQLITE_SLICE_MAX_MS = 8;
const SQLITE_SLICE_MAX_OPS = 32;
const SQLITE_SLOW_LOG_INTERVAL_MS = 5 * 60 * 1000;
const SQLITE_SLOW_THRESHOLD_MS = 2_000;

function logSlowSqliteConnection(label: string, waitMs: number, holdMs: number) {
  if (waitMs < SQLITE_SLOW_THRESHOLD_MS && holdMs < SQLITE_SLOW_THRESHOLD_MS) return;
  const now = Date.now();
  if (now - sqliteConnectionSlowLogAt < SQLITE_SLOW_LOG_INTERVAL_MS) return;
  sqliteConnectionSlowLogAt = now;
  console.warn(`[Database] SQLite operation slow label=${label} waitMs=${Math.max(0, Math.round(waitMs))} holdMs=${Math.max(0, Math.round(holdMs))} pending=${sqliteConnectionPending}`);
}

async function yieldContendedSqliteQueueIfNeeded(wasQueued: boolean) {
  if (!wasQueued) {
    sqliteConnectionSliceStartedAt = Date.now();
    sqliteConnectionSliceOperations = 0;
    return;
  }
  const now = Date.now();
  if (sqliteConnectionSliceOperations < SQLITE_SLICE_MAX_OPS && now - sqliteConnectionSliceStartedAt < SQLITE_SLICE_MAX_MS) return;
  sqliteConnectionSliceOperations = 0;
  await new Promise<void>((resolve) => setImmediate(resolve));
  sqliteConnectionSliceStartedAt = Date.now();
}

async function withSqliteConnectionLock<T>(sqlite: SqliteDatabase, work: () => Promise<T> | T, label = "query"): Promise<T> {
  const inherited = sqliteConnectionLockContext.getStore();
  if (inherited?.active && inherited.sqlite === sqlite) return work();
  const wasQueued = sqliteConnectionPending > 0;
  const queuedAt = Date.now();
  sqliteConnectionPending += 1;
  const previous = sqliteConnectionQueue;
  let release: () => void = () => {};
  sqliteConnectionQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  const waitMs = Date.now() - queuedAt;
  await yieldContendedSqliteQueueIfNeeded(wasQueued);
  sqliteConnectionSliceOperations += 1;

  const lock = { sqlite, active: true };
  const startedAt = Date.now();
  try {
    return await sqliteConnectionLockContext.run(lock, work);
  } finally {
    logSlowSqliteConnection(String(label || "query"), waitMs, Date.now() - startedAt);
    lock.active = false;
    sqliteConnectionPending = Math.max(0, sqliteConnectionPending - 1);
    release();
  }
}

async function createSqliteDrizzleDatabase(sqlite: SqliteDatabase): Promise<Db> {
  const { drizzle: drizzleSqliteProxy } = await import("drizzle-orm/sqlite-proxy");
  return drizzleSqliteProxy(((sqlText: string, params: any[], method: "run" | "all" | "get" | "values") =>
    reportDatabaseErrors(() => withSqliteConnectionLock(sqlite, () => {
      const statement = sqlite.prepare(sqlText);
      if (method === "run") return { rows: [], ...statement.run(...params) };
      if (method === "get") return { rows: statement.raw().get(...params) };
      return { rows: statement.raw().all(...params) };
    }, `drizzle-${method}`))
  ) as any) as Db;
}

export class DatabaseNotConfiguredError extends Error {
  constructor(message = "Database is not configured") {
    super(message);
    this.name = "DatabaseNotConfiguredError";
  }
}

export class DatabaseDialectMismatchError extends Error {
  constructor(public configuredType: DatabaseKind, public schemaType: DatabaseKind) {
    super(`Database type changed to ${configuredType}; server restart is required`);
    this.name = "DatabaseDialectMismatchError";
  }
}

const configFilePath = () => ENV.databaseConfigPath || path.resolve(process.cwd(), "data", "database.json");
const legacyMysqlConfigPath = () => ENV.mysqlConfigPath || path.resolve(process.cwd(), "data", "mysql.json");
export const getDatabaseConfigPath = () => configFilePath();
export const defaultSqlitePath = () => ENV.sqlitePath || "/data/justforward.db";

export function resolveSqliteFilePath(rawPath?: string | null): string {
  const fallback = defaultSqlitePath();
  const trimmed = String(rawPath ?? "").trim() || fallback;
  if (trimmed === ":memory:") return ":memory:";
  if (isDockerRuntime() && !path.isAbsolute(trimmed)) {
    const dataDir = path.dirname(path.resolve(fallback));
    const rel = trimmed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (!rel || rel === ".") return path.resolve(fallback);
    if (path.basename(dataDir) === "data" && (rel === "data" || rel.startsWith("data/"))) {
      const sub = rel.slice("data".length).replace(/^\/+/, "");
      return sub ? path.resolve(dataDir, sub) : path.resolve(fallback);
    }
    return path.resolve(dataDir, rel);
  }
  return path.resolve(trimmed);
}

function normalizeNetConfig(config: MysqlConfig, defaultPort: number): MysqlConfig {
  return {
    host: config.host.trim(),
    port: Number(config.port || defaultPort),
    user: config.user.trim(),
    password: config.password || "",
    database: config.database.trim(),
    ssl: !!config.ssl,
  };
}
const normalizeSqlite = (config: SqliteConfig): SqliteConfig => ({ path: resolveSqliteFilePath(config.path) });

export async function assertSupportedMysqlServer(query: (sqlText: string) => Promise<any>) {
  const result = await query("SELECT VERSION() AS version");
  const rows = Array.isArray(result) ? result[0] : result;
  const row = Array.isArray(rows) ? rows[0] : rows;
  const versionText = String(row?.version ?? row?.["VERSION()"] ?? row?.["@@version"] ?? "").trim();
  const match = versionText.match(/(\d+)\.(\d+)\.(\d+)/);
  const parts = match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  let supported = Boolean(parts);
  if (parts) {
    for (let i = 0; i < MYSQL_MIN_VERSION_PARTS.length; i += 1) {
      if (parts[i] !== MYSQL_MIN_VERSION_PARTS[i]) { supported = parts[i] > MYSQL_MIN_VERSION_PARTS[i]; break; }
    }
  }
  if (!supported) {
    throw new Error(`Unsupported MySQL server version ${versionText || "unknown"}. JustForward requires MySQL ${MYSQL_MIN_VERSION} or later. MySQL 5.7 does not support the current metrics queries and default-value DDL syntax.`);
  }
}

export const getDatabasePoolSettings = () => ({ ..._databasePoolSettings });

export function setDatabasePoolHostCount(value: unknown) {
  const hostCount = Math.max(0, Math.floor(Number(value) || 0));
  const previous = _databasePoolSettings;
  const next = databasePoolSettingsForHostCount(hostCount);
  _databasePoolHostCount = hostCount;
  _databasePoolSettings = next;
  const mysqlConfig = (_pool as any)?.pool?.config;
  if (mysqlConfig) {
    Object.assign(mysqlConfig, { connectionLimit: next.maxOpen, maxIdle: next.maxIdle, idleTimeout: next.idleTimeoutMillis, queueLimit: next.queueLimit });
  }
  if (_pgPool) {
    Object.assign(_pgPool.options, { max: next.maxOpen, min: next.maxIdle, idleTimeoutMillis: next.idleTimeoutMillis, maxLifetimeSeconds: next.maxLifetimeSeconds });
  }
  if ((_pool || _pgPool) && (previous.maxOpen !== next.maxOpen || previous.maxIdle !== next.maxIdle)) {
    console.info(`[Database] Pool capacity adjusted hosts=${hostCount} maxOpen=${next.maxOpen} maxIdle=${next.maxIdle} queueLimit=${next.queueLimit}`);
  }
  return getDatabasePoolSettings();
}

export async function refreshDatabasePoolSettings() {
  if (_kind !== "mysql" && _kind !== "postgresql") return getDatabasePoolSettings();
  const [row] = await queryRaw<{ count: number | string }>("SELECT COUNT(*) AS count FROM hosts");
  return setDatabasePoolHostCount(row?.count ?? _databasePoolHostCount);
}

function readNetEnv(kind: "mysql" | "postgresql"): MysqlConfig | null {
  const isPg = kind === "postgresql";
  const rawUrl = isPg ? ENV.postgresUrl : ENV.mysqlUrl;
  const defaultPort = isPg ? 5432 : 3306;
  if (rawUrl) {
    const url = new URL(rawUrl);
    return normalizeNetConfig({
      host: url.hostname,
      port: Number(url.port || defaultPort),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: url.pathname.replace(/^\/+/, ""),
      ssl: url.searchParams.get("ssl") === "true" || (isPg && url.searchParams.get("sslmode") === "require"),
    }, defaultPort);
  }
  const host = isPg ? ENV.postgresHost : ENV.mysqlHost;
  const user = isPg ? ENV.postgresUser : ENV.mysqlUser;
  const database = isPg ? ENV.postgresDatabase : ENV.mysqlDatabase;
  if (host && user && database) {
    return normalizeNetConfig({
      host, port: isPg ? ENV.postgresPort : ENV.mysqlPort, user,
      password: isPg ? ENV.postgresPassword : ENV.mysqlPassword,
      database, ssl: isPg ? ENV.postgresSsl : ENV.mysqlSsl,
    }, defaultPort);
  }
  return null;
}

function normalizeDatabaseType(value: string | null | undefined): DatabaseKind | "" {
  const type = String(value || "").toLowerCase();
  if (type === "postgresql" || type === "postgres" || type === "pg") return "postgresql";
  return type === "mysql" || type === "sqlite" ? type : "";
}

export function readDatabaseConfig(): DatabaseConfig | null {
  const explicitType = normalizeDatabaseType(ENV.databaseType);
  const envMysql = readNetEnv("mysql");
  const envPostgresql = readNetEnv("postgresql");
  if (explicitType === "sqlite") return { type: "sqlite", sqlite: normalizeSqlite({ path: defaultSqlitePath() }) };
  if (explicitType === "mysql" && envMysql) return { type: "mysql", mysql: envMysql };
  if (explicitType === "postgresql" && envPostgresql) return { type: "postgresql", postgresql: envPostgresql };
  if (envPostgresql) return { type: "postgresql", postgresql: envPostgresql };
  if (envMysql) return { type: "mysql", mysql: envMysql };

  const file = configFilePath();
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const parsedType = normalizeDatabaseType(parsed?.type);
      if (parsedType === "sqlite") return { type: "sqlite", sqlite: normalizeSqlite(parsed.sqlite || parsed) };
      if (parsedType === "mysql") {
        const cfg = parsed.mysql || parsed;
        if (cfg?.host && cfg?.user && cfg?.database) return { type: "mysql", mysql: normalizeNetConfig(cfg, 3306) };
      }
      if (parsedType === "postgresql") {
        const cfg = parsed.postgresql || parsed.postgres || parsed.pg || parsed;
        if (cfg?.host && cfg?.user && cfg?.database) return { type: "postgresql", postgresql: normalizeNetConfig(cfg, 5432) };
      }
    } catch { return null; }
  }

  const legacy = legacyMysqlConfigPath();
  if (fs.existsSync(legacy)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(legacy, "utf8"));
      if (parsed?.host && parsed?.user && parsed?.database) return { type: "mysql", mysql: normalizeNetConfig(parsed, 3306) };
    } catch { return null; }
  }
  if (explicitType === "mysql" || explicitType === "postgresql") return null;
  return { type: "sqlite", sqlite: normalizeSqlite({ path: defaultSqlitePath() }) };
}

export function maskDatabaseConfig(config: DatabaseConfig | null) {
  if (!config) return null;
  if (config.type === "sqlite") return { type: "sqlite" as const, sqlite: { path: config.sqlite.path } };
  if (config.type === "postgresql") {
    return { type: "postgresql" as const, postgresql: { ...config.postgresql, password: config.postgresql.password ? "********" : "" } };
  }
  return { type: "mysql" as const, mysql: { ...config.mysql, password: config.mysql.password ? "********" : "" } };
}

export function writeDatabaseConfig(config: DatabaseConfig) {
  const normalized: DatabaseConfig = config.type === "sqlite"
    ? { type: "sqlite", sqlite: normalizeSqlite(config.sqlite) }
    : config.type === "postgresql"
      ? { type: "postgresql", postgresql: normalizeNetConfig(config.postgresql, 5432) }
      : { type: "mysql", mysql: normalizeNetConfig(config.mysql, 3306) };
  const file = configFilePath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(dir, `.${path.basename(file)}.tmp.${process.pid}.${Date.now()}`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpFile, "w", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpFile, file);
    try { fs.chmodSync(file, 0o600); } catch { /* ignore non-POSIX fs */ }
  } catch (error) {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
    throw error;
  }
}

function poolOptions(config: MysqlConfig): PoolOptions {
  const pool = getDatabasePoolSettings();
  return {
    host: config.host, port: config.port, user: config.user, password: config.password, database: config.database,
    connectTimeout: pool.connectTimeoutMillis, enableKeepAlive: true, keepAliveInitialDelay: 10_000,
    timezone: "+00:00", dateStrings: false, flags: MYSQL_COMPATIBILITY_FLAGS, ssl: config.ssl ? {} : undefined,
    waitForConnections: true, connectionLimit: pool.maxOpen, maxIdle: pool.maxIdle,
    idleTimeout: pool.idleTimeoutMillis, queueLimit: pool.queueLimit,
  } satisfies ConnectionOptions & PoolOptions;
}

function pgPoolOptions(config: PostgresqlConfig): pg.PoolConfig {
  const pool = getDatabasePoolSettings();
  const options: pg.PoolConfig & { min?: number; maxLifetimeSeconds?: number } = {
    host: config.host, port: config.port, user: config.user, password: config.password, database: config.database,
    max: pool.maxOpen, min: pool.maxIdle, idleTimeoutMillis: pool.idleTimeoutMillis,
    connectionTimeoutMillis: pool.connectTimeoutMillis, keepAlive: true, keepAliveInitialDelayMillis: 10_000,
    maxLifetimeSeconds: pool.maxLifetimeSeconds, ssl: config.ssl ? true : undefined,
  };
  return options;
}

export async function testMysqlConnection(config: MysqlConfig) {
  const mysql = await loadMysqlDriver();
  const pool = guardDatabasePool(mysql.createPool({ ...poolOptions(normalizeNetConfig(config, 3306)), connectionLimit: 1, maxIdle: 1 }), "mysql", () => ({ ...getDatabasePoolSettings(), maxOpen: 1 }));
  try {
    await pool.query("SELECT 1");
    await assertSupportedMysqlServer((sqlText) => pool.query(sqlText));
  } finally { await pool.end(); }
}

export async function testPostgresqlConnection(config: PostgresqlConfig) {
  const pg = await loadPostgresqlDriver();
  const pool = guardDatabasePool(new pg.Pool(pgPoolOptions(normalizeNetConfig(config, 5432))), "postgresql", getDatabasePoolSettings);
  pool.on("error", () => {});
  try { await pool.query("SELECT 1"); } finally { await pool.end().catch(() => undefined); }
}

export async function testSqliteConnection(config: SqliteConfig) {
  const normalized = normalizeSqlite(config);
  const Database = await loadSqliteDriver();
  fs.mkdirSync(path.dirname(normalized.path), { recursive: true });
  const sqlite = new Database(normalized.path);
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    sqlite.prepare("SELECT 1").get();
  } finally { sqlite.close(); }
}

export async function testDatabaseConnection(config: DatabaseConfig) {
  if (config.type === "mysql") await testMysqlConnection(config.mysql);
  else if (config.type === "postgresql") await testPostgresqlConnection(config.postgresql);
  else await testSqliteConnection(config.sqlite);
}

let connectionAttempt: { key: string; promise: Promise<Db | null> } | null = null;

export async function reportDatabaseErrors<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) { databaseHealth.unavailable(error); throw error; }
}

export async function connectDatabase(config = readDatabaseConfig()): Promise<Db | null> {
  const key = JSON.stringify(config);
  if (connectionAttempt) {
    if (connectionAttempt.key === key) return connectionAttempt.promise;
    await connectionAttempt.promise.catch(() => undefined);
    return connectDatabase(config);
  }
  const promise = connectDatabaseOnce(config).catch(async (error) => {
    databaseHealth.configure(config?.type || null);
    databaseHealth.unavailable(error);
    await closeDatabase();
    throw error;
  });
  connectionAttempt = { key, promise };
  try { return await promise; } finally {
    if (connectionAttempt?.promise === promise) connectionAttempt = null;
  }
}

function describeDatabaseConfigSource() {
  if (normalizeDatabaseType(ENV.databaseType) === "sqlite" || readNetEnv("postgresql") || readNetEnv("mysql")) return "env";
  const file = configFilePath();
  if (fs.existsSync(file)) return `file:${file}`;
  const legacy = legacyMysqlConfigPath();
  return fs.existsSync(legacy) ? `file:${legacy}` : "default";
}

async function connectDatabaseOnce(config: DatabaseConfig | null) {
  databaseHealth.configure(config?.type || null);
  if (!config) {
    _kind = null; _pool = null; _pgPool = null; _sqlite = null; _db = null;
    return null;
  }
  if (_db && _kind === config.type) return _db;
  if (config.type !== SCHEMA_DIALECT) throw new DatabaseDialectMismatchError(config.type, SCHEMA_DIALECT);
  await closeDatabase();
  const source = describeDatabaseConfigSource();

  if (config.type === "mysql") {
    const normalized = normalizeNetConfig(config.mysql, 3306);
    const [mysql, { drizzle: drizzleMysql }] = await Promise.all([loadMysqlDriver(), import("drizzle-orm/mysql2")]);
    _pool = guardDatabasePool(mysql.createPool(poolOptions(normalized)), "mysql", getDatabasePoolSettings);
    await _pool.query("SELECT 1");
    await assertSupportedMysqlServer((sqlText) => _pool!.query(sqlText));
    _db = drizzleMysql(reportingDatabaseClient(_pool)) as Db;
    _kind = "mysql";
    console.log(`[Database] MySQL connected at ${normalized.host}:${normalized.port}/${normalized.database} source=${source}`);
    return _db;
  }

  if (config.type === "postgresql") {
    const normalized = normalizeNetConfig(config.postgresql, 5432);
    const [pg, { drizzle: drizzlePostgres }] = await Promise.all([loadPostgresqlDriver(), import("drizzle-orm/node-postgres")]);
    _pgPool = guardDatabasePool(new pg.Pool(pgPoolOptions(normalized)), "postgresql", getDatabasePoolSettings);
    _pgPool.on("error", (error) => { databaseHealth.unavailable(error); });
    await _pgPool.query("SELECT 1");
    _db = drizzlePostgres(reportingDatabaseClient(_pgPool)) as Db;
    _kind = "postgresql";
    console.log(`[Database] PostgreSQL connected at ${normalized.host}:${normalized.port}/${normalized.database} source=${source}`);
    return _db;
  }

  const normalized = normalizeSqlite(config.sqlite);
  const Database = await loadSqliteDriver();
  fs.mkdirSync(path.dirname(normalized.path), { recursive: true });
  _sqlite = new Database(normalized.path);
  for (const pragma of ["journal_mode = WAL", "synchronous = NORMAL", "temp_store = MEMORY", "cache_size = -32000", "foreign_keys = ON"]) {
    _sqlite.pragma(pragma);
  }
  _db = await createSqliteDrizzleDatabase(_sqlite);
  _kind = "sqlite";
  console.log(`[Database] SQLite opened at ${normalized.path} source=${source}`);
  return _db;
}

var databaseCloseHooks: Set<() => void> | undefined;
export function registerDatabaseCloseHook(hook: () => void) {
  (databaseCloseHooks ??= new Set()).add(hook);
}

export async function closeDatabase() {
  dashboardSummaries.clear();
  operationsSummaries.clear();
  displayQueries.invalidate();
  invalidateAgentAuthTokenCandidates();
  clearAllHostOccupiedPorts();
  clearRuleLatencyQueryCaches();
  latencyHistoryQueryCache.clear();
  agentStatusOrderGuard.clear();
  agentHeartbeatGate.clear();
  agentStableHeartbeatPlanCache.invalidate();
  agentTcpingReportGate.clear();
  for (const hook of databaseCloseHooks || []) {
    try { hook(); } catch (error) { console.error("[Database] close hook failed:", error instanceof Error ? error.message : String(error)); }
  }
  if (_pool) await _pool.end().catch(() => undefined);
  if (_pgPool) await _pgPool.end().catch(() => undefined);
  if (_sqlite) {
    try { if (!_sqlite.readonly && !_sqlite.inTransaction) _sqlite.pragma("wal_checkpoint(TRUNCATE)"); } catch {}
    try { _sqlite.close(); } catch {}
  }
  _pool = null; _pgPool = null; _sqlite = null; _db = null; _kind = null;
}

export async function reconnectDatabase() {
  await closeDatabase();
  return connectDatabase();
}

export async function getDb() {
  return transactionContext.getStore()?.db ?? _db ?? connectDatabase();
}

export const isDatabaseTransactionActive = () => !!transactionContext.getStore();

export async function afterDatabaseCommit(work: () => Promise<void> | void) {
  const active = transactionContext.getStore();
  if (active) { active.afterCommit.push(work); return; }
  await work();
}

export async function afterDatabaseTransactionSettled(work: () => Promise<void> | void) {
  const active = transactionContext.getStore();
  if (active) { active.afterSettled.push(work); return; }
  await work();
}

async function runHooks(label: string, callbacks: Array<() => Promise<void> | void>) {
  for (const callback of callbacks) {
    try { await callback(); } catch (error) {
      console.error(`[Database] ${label} callback failed:`, error instanceof Error ? error.message : String(error));
    }
  }
}

export async function withDatabaseTransaction<T>(work: () => Promise<T>, options: { retryConflicts?: boolean } = {}): Promise<T> {
  return reportDatabaseErrors(() => retryTransactionConflicts((state) => runDatabaseTransaction(work, state), options.retryConflicts));
}

async function executeWithTransactionHooks<T>(
  runner: (afterCommit: Array<() => Promise<void> | void>, afterSettled: Array<() => Promise<void> | void>) => Promise<T>,
): Promise<T> {
  const afterCommit: Array<() => Promise<void> | void> = [];
  const afterSettled: Array<() => Promise<void> | void> = [];
  let result: T;
  try { result = await runner(afterCommit, afterSettled); } finally { await runHooks("afterSettled", afterSettled); }
  await runHooks("afterCommit", afterCommit);
  return result;
}

async function runDatabaseTransaction<T>(work: () => Promise<T>, attempt: TransactionAttemptState): Promise<T> {
  if (transactionContext.getStore()) return work();
  if (!_db || !_kind) await connectDatabase();
  if (_kind === "mysql") {
    if (!_pool) throw new DatabaseNotConfiguredError("MySQL database is not connected");
    const pool = _pool;
    const { drizzle: drizzleMysql } = await import("drizzle-orm/mysql2");
    return executeWithTransactionHooks(async (afterCommit, afterSettled) => {
      const connection = await pool.getConnection();
      let rollbackError: unknown = null;
      try {
        await connection.beginTransaction();
        const db = drizzleMysql(reportingDatabaseClient(connection) as any) as Db;
        const result = await transactionContext.run({ db, mysqlConnection: connection, afterCommit, afterSettled }, work);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback().then(() => { attempt.rolledBack = true; }).catch((err) => { rollbackError = err; });
        throw error;
      } finally {
        if (rollbackError) { try { connection.destroy(); } catch {} } else connection.release();
      }
    });
  }
  if (_kind === "postgresql") {
    if (!_pgPool) throw new DatabaseNotConfiguredError("PostgreSQL database is not connected");
    const pool = _pgPool;
    const { drizzle: drizzlePostgres } = await import("drizzle-orm/node-postgres");
    return executeWithTransactionHooks(async (afterCommit, afterSettled) => {
      const client = await pool.connect();
      let rollbackError: unknown = null;
      try {
        await client.query("BEGIN");
        const db = drizzlePostgres(reportingDatabaseClient(client) as any) as Db;
        const result = await transactionContext.run({ db, postgresClient: client, afterCommit, afterSettled }, work);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").then(() => { attempt.rolledBack = true; }).catch((err) => { rollbackError = err; });
        throw error;
      } finally {
        if (rollbackError) client.release(rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)));
        else client.release();
      }
    });
  }
  if (_kind === "sqlite") {
    if (!_sqlite || !_db) throw new DatabaseNotConfiguredError("SQLite database is not connected");
    const sqlite = _sqlite;
    const db = _db;
    return executeWithTransactionHooks((afterCommit, afterSettled) =>
      withSqliteConnectionLock(sqlite, async () => {
        try {
          sqlite.exec("BEGIN IMMEDIATE");
          const result = await transactionContext.run({ db, sqlite, afterCommit, afterSettled }, work);
          sqlite.exec("COMMIT");
          return result;
        } catch (error) {
          try { sqlite.exec("ROLLBACK"); attempt.rolledBack = true; } catch {}
          throw error;
        }
      }, "transaction"));
  }
  throw new DatabaseNotConfiguredError();
}

export async function withSqliteExclusive<T>(work: (sqlite: SqliteDatabase) => Promise<T> | T): Promise<T> {
  if (transactionContext.getStore()) throw new Error("SQLite exclusive work cannot start inside a database transaction");
  if (!_db || !_kind) await connectDatabase();
  if (_kind !== "sqlite" || !_sqlite) throw new Error("SQLite direct migration requires an active SQLite database");
  const sqlite = _sqlite;
  return withSqliteConnectionLock(sqlite, () => work(sqlite), "exclusive");
}

export const getDatabaseKind = () => _kind;
export const getSchemaDialect = () => SCHEMA_DIALECT;
export const getPool = () => _pool;
export const getPostgresPool = () => _pgPool;
export const getSqlite = () => _sqlite;
export function requireSqlite() {
  if (!_sqlite) throw new DatabaseNotConfiguredError("SQLite database is not connected");
  return _sqlite;
}

function postgresSql(sqlText: string, params: any[] = []) {
  let index = 0;
  return { text: sqlText.replace(/\?/g, () => `$${++index}`), values: params };
}

function normalizeRawValue(value: any, kind = _kind) {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (typeof value === "boolean" && kind !== "postgresql") return value ? 1 : 0;
  return value;
}

async function runRaw(mode: "execute" | "query", sqlText: string, params: any[]) {
  const active = transactionContext.getStore();
  const normalized = params.map((v) => normalizeRawValue(v, _kind));
  if (_kind === "mysql") {
    const executor = active?.mysqlConnection || _pool;
    if (!executor) throw new DatabaseNotConfiguredError("MySQL database is not connected");
    const [result] = mode === "execute" ? await executor.execute(sqlText, normalized) : await executor.query(sqlText, normalized);
    return result;
  }
  if (_kind === "sqlite") {
    const sqlite = active?.sqlite || _sqlite;
    if (!sqlite) throw new DatabaseNotConfiguredError("SQLite database is not connected");
    return withSqliteConnectionLock(
      sqlite,
      () => mode === "execute" ? sqlite.prepare(sqlText).run(...normalized) : sqlite.prepare(sqlText).all(...normalized),
      mode === "execute" ? "executeRaw" : "queryRaw",
    );
  }
  if (_kind === "postgresql") {
    const executor = active?.postgresClient || _pgPool;
    if (!executor) throw new DatabaseNotConfiguredError("PostgreSQL database is not connected");
    const result = await executor.query(postgresSql(sqlText, normalized));
    return mode === "execute" ? result : result.rows;
  }
  throw new DatabaseNotConfiguredError();
}

export const executeRaw = (sqlText: string, params: any[] = []) =>
  reportDatabaseErrors(() => runRaw("execute", sqlText, params));

export const queryRaw = <T = Record<string, any>>(sqlText: string, params: any[] = []): Promise<T[]> =>
  reportDatabaseErrors(() => runRaw("query", sqlText, params) as Promise<T[]>);

const quoteIdentifier = (kind: DatabaseKind, id: string) =>
  kind === "mysql" ? `\`${id.replace(/`/g, "``")}\`` : `"${id.replace(/"/g, "\"\"")}"`;

export const quoteDbIdentifier = (id: string) => _kind ? quoteIdentifier(_kind, id) : `"${id}"`;
export const rawAffectedRows = (result: any) => Number(result?.affectedRows ?? result?.changes ?? result?.rowCount ?? 0);

export async function insertAndGetId(tableName: string, values: Record<string, any>): Promise<number> {
  if (!_kind) throw new DatabaseNotConfiguredError();
  const columns = Object.keys(values).filter((k) => values[k] !== undefined);
  const quoted = columns.map((k) => quoteIdentifier(_kind as DatabaseKind, k)).join(", ");
  const result: any = await executeRaw(
    `INSERT INTO ${quoteIdentifier(_kind as DatabaseKind, tableName)} (${quoted}) VALUES (${columns.map(() => "?").join(", ")})${_kind === "postgresql" ? " RETURNING id" : ""}`,
    columns.map((k) => normalizeRawValue(values[k], _kind)),
  );
  if (_kind === "postgresql") return Number(result?.rows?.[0]?.id || 0);
  if (_kind === "sqlite") return Number(result?.lastInsertRowid || 0);
  return Number(result?.insertId || 0);
}

export const nowDate = () => new Date();
