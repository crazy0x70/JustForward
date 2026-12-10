import fs from "fs";
import path from "path";
import { loadMysqlDriver, loadPostgresqlDriver, loadSqliteDriver } from "./databaseDrivers";
import { MYSQL_COMPATIBILITY_FLAGS } from "./mysqlCompatibility";
import {
  applyLegacyCompatibilityMigration,
  inspectLegacyCompatibility,
  type LegacyMigrationDatabase,
  type LegacyMigrationDatabaseKind,
  type LegacyMigrationReport,
} from "./legacyMigration";

type ServerConfig = { host: string; port: number; user: string; password: string; database: string; ssl: boolean };
type DatabaseConfig =
  | { type: "sqlite"; path: string }
  | { type: "mysql"; config: ServerConfig }
  | { type: "postgresql"; config: ServerConfig };
type CliOptions = { apply: boolean; json: boolean; help: boolean; configPath: string | null; sqlitePath: string | null };

const USAGE = [
  "JustForward legacy compatibility migration",
  "",
  "Usage:",
  "  node dist/migrate-legacy.js [--json]",
  "  node dist/migrate-legacy.js --apply [--json]",
  "",
  "Options:",
  "  --apply            Apply the migration. Without this flag the command is read-only.",
  "  --config PATH      Override DATABASE_CONFIG_PATH.",
  "  --sqlite PATH      Override SQLITE_PATH and use SQLite.",
  "  --json             Print the report as JSON.",
  "  --help             Show this help.",
  "",
  "Stop the panel and back up the database before using --apply.",
  "No migration is executed automatically by the panel or installer.",
].join("\n");

function takeValue(argv: string[], index: number, option: string) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { apply: false, json: false, help: false, configPath: null, sqlitePath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") options.apply = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--config") options.configPath = takeValue(argv, i++, arg);
    else if (arg.startsWith("--config=")) options.configPath = arg.slice(9);
    else if (arg === "--sqlite") options.sqlitePath = takeValue(argv, i++, arg);
    else if (arg.startsWith("--sqlite=")) options.sqlitePath = arg.slice(9);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

const envValue = (...names: string[]) => names.map((n) => String(process.env[n] ?? "").trim()).find(Boolean) ?? "";
const rawEnv = (...names: string[]) => names.map((n) => process.env[n]).find((v) => v !== undefined);
const boolValue = (value: unknown) => String(value ?? "").trim().toLowerCase() === "true";

function normalizeDatabaseKind(value: unknown): LegacyMigrationDatabaseKind | "" {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "postgres" || normalized === "pg" || normalized === "postgresql") return "postgresql";
  return normalized === "mysql" || normalized === "sqlite" ? normalized : "";
}

function configFromUrl(rawUrl: string, defaultPort: number): ServerConfig {
  const url = new URL(rawUrl);
  return {
    host: url.hostname,
    port: Number(url.port || defaultPort),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.replace(/^\/+/, ""),
    ssl: url.searchParams.get("ssl") === "true" || url.searchParams.get("sslmode") === "require",
  };
}

function serverConfigFromEnv(
  defaultPort: number,
  keys: { url: string[]; host: string[]; port: string[]; user: string[]; password: string[]; database: string[]; ssl: string[] },
): ServerConfig | null {
  const url = envValue(...keys.url);
  if (url) return configFromUrl(url, defaultPort);
  const host = envValue(...keys.host);
  const user = envValue(...keys.user);
  const database = envValue(...keys.database);
  if (!host || !user || !database) return null;
  return {
    host,
    port: Number(envValue(...keys.port) || defaultPort),
    user,
    password: rawEnv(...keys.password) ?? "",
    database,
    ssl: boolValue(rawEnv(...keys.ssl)),
  };
}

const mysqlConfigFromEnv = () => serverConfigFromEnv(3306, {
  url: ["MYSQL_URL"], host: ["MYSQL_HOST"], port: ["MYSQL_PORT"], user: ["MYSQL_USER"],
  password: ["MYSQL_PASSWORD"], database: ["MYSQL_DATABASE"], ssl: ["MYSQL_SSL"],
});

const postgresConfigFromEnv = () => serverConfigFromEnv(5432, {
  url: ["POSTGRES_URL", "POSTGRESQL_URL", "PG_URL"],
  host: ["POSTGRES_HOST", "POSTGRESQL_HOST", "PGHOST"],
  port: ["POSTGRES_PORT", "POSTGRESQL_PORT", "PGPORT"],
  user: ["POSTGRES_USER", "POSTGRESQL_USER", "PGUSER"],
  password: ["POSTGRES_PASSWORD", "POSTGRESQL_PASSWORD", "PGPASSWORD"],
  database: ["POSTGRES_DATABASE", "POSTGRESQL_DATABASE", "PGDATABASE"],
  ssl: ["POSTGRES_SSL", "POSTGRESQL_SSL", "PGSSL"],
});

function readJsonFile(filePath: string) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, any>;
  } catch (error) {
    throw new Error(`Cannot parse database config ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function normalizeServerConfig(input: Record<string, any>, defaultPort: number): ServerConfig | null {
  if (!input?.host || !input?.user || !input?.database) return null;
  return {
    host: String(input.host).trim(),
    port: Number(input.port || defaultPort),
    user: String(input.user).trim(),
    password: String(input.password ?? ""),
    database: String(input.database).trim(),
    ssl: boolValue(input.ssl),
  };
}

function isCliDockerRuntime() {
  if (envValue("JUSTFORWARD_PORT_MANAGEMENT").toLowerCase() === "docker" || fs.existsSync("/.dockerenv")) return true;
  try {
    return /docker|containerd|kubepods|libpod/i.test(fs.readFileSync("/proc/1/cgroup", "utf8"));
  } catch {
    return false;
  }
}

function resolveCliSqlitePath(rawPath: string) {
  const fallback = envValue("SQLITE_PATH") || "/data/justforward.db";
  const trimmed = String(rawPath || "").trim() || fallback;
  if (trimmed === ":memory:") return ":memory:";
  if (isCliDockerRuntime() && !path.isAbsolute(trimmed)) {
    const dataDir = path.dirname(path.resolve(fallback));
    const rel = trimmed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (!rel || rel === ".") return path.resolve(fallback);
    if (path.basename(dataDir) === "data" && (rel === "data" || rel.startsWith("data/"))) {
      const sub = rel.slice(4).replace(/^\/+/, "");
      return sub ? path.resolve(dataDir, sub) : path.resolve(fallback);
    }
    return path.resolve(dataDir, rel);
  }
  return path.resolve(trimmed);
}

function resolveDatabaseConfig(options: CliOptions): DatabaseConfig {
  const defaultSqlite = () => resolveCliSqlitePath(envValue("SQLITE_PATH") || "/data/justforward.db");
  if (options.sqlitePath) return { type: "sqlite", path: resolveCliSqlitePath(options.sqlitePath) };

  const explicitType = normalizeDatabaseKind(envValue("DATABASE_TYPE", "DB_TYPE"));
  const mysqlEnv = mysqlConfigFromEnv();
  const postgresEnv = postgresConfigFromEnv();
  if (explicitType === "sqlite") return { type: "sqlite", path: defaultSqlite() };
  if (explicitType === "mysql" && mysqlEnv) return { type: "mysql", config: mysqlEnv };
  if (explicitType === "postgresql" && postgresEnv) return { type: "postgresql", config: postgresEnv };
  if (postgresEnv) return { type: "postgresql", config: postgresEnv };
  if (mysqlEnv) return { type: "mysql", config: mysqlEnv };

  const configPath = path.resolve(options.configPath || envValue("DATABASE_CONFIG_PATH", "DB_CONFIG_PATH") || "/data/database.json");
  const fileConfig = readJsonFile(configPath);
  if (fileConfig) {
    const type = normalizeDatabaseKind(fileConfig.type);
    if (type === "sqlite") {
      return { type, path: resolveCliSqlitePath(String(fileConfig.sqlite?.path || fileConfig.path || envValue("SQLITE_PATH") || "/data/justforward.db")) };
    }
    if (type === "mysql") {
      const config = normalizeServerConfig(fileConfig.mysql || fileConfig, 3306);
      if (config) return { type, config };
    }
    if (type === "postgresql") {
      const config = normalizeServerConfig(fileConfig.postgresql || fileConfig.postgres || fileConfig.pg || fileConfig, 5432);
      if (config) return { type, config };
    }
    throw new Error(`Database config ${configPath} is incomplete`);
  }

  const legacyMysql = readJsonFile(path.resolve(envValue("MYSQL_CONFIG_PATH") || "/data/mysql.json"));
  const legacyConfig = legacyMysql ? normalizeServerConfig(legacyMysql, 3306) : null;
  if (legacyConfig) return { type: "mysql", config: legacyConfig };

  const sqlitePath = defaultSqlite();
  if (fs.existsSync(sqlitePath)) return { type: "sqlite", path: sqlitePath };
  throw new Error(`Database is not configured. Checked ${configPath} and ${sqlitePath}`);
}

const postgresSql = (sql: string) => { let index = 0; return sql.replace(/\?/g, () => `$${++index}`); };

async function runTx<T>(begin: () => Promise<unknown> | void, commit: () => Promise<unknown> | void, rollback: () => Promise<unknown> | void, work: () => Promise<T>) {
  await begin();
  try {
    const result = await work();
    await commit();
    return result;
  } catch (error) {
    await rollback();
    throw error;
  }
}

async function openDatabase(config: DatabaseConfig): Promise<{ db: LegacyMigrationDatabase; close: () => Promise<void> }> {
  if (config.type === "sqlite") {
    if (!fs.existsSync(config.path)) throw new Error(`SQLite database does not exist: ${config.path}`);
    const Database = await loadSqliteDriver();
    const sqlite = new Database(config.path);
    sqlite.pragma("busy_timeout = 10000");
    sqlite.pragma("foreign_keys = ON");
    return {
      db: {
        kind: "sqlite",
        async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) { return sqlite.prepare(sql).all(...params) as T[]; },
        async execute(sql: string, params: unknown[] = []) { return sqlite.prepare(sql).run(...params).changes; },
        transaction: (work) => runTx(() => { sqlite.exec("BEGIN IMMEDIATE"); }, () => { sqlite.exec("COMMIT"); }, () => { sqlite.exec("ROLLBACK"); }, work),
      },
      close: async () => { sqlite.close(); },
    };
  }

  if (config.type === "mysql") {
    const mysql = await loadMysqlDriver();
    const connection = await mysql.createConnection({
      ...config.config,
      ssl: config.config.ssl ? {} : undefined,
      connectTimeout: 10_000,
      supportBigNumbers: true,
      bigNumberStrings: true,
      flags: MYSQL_COMPATIBILITY_FLAGS,
    });
    return {
      db: {
        kind: "mysql",
        async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
          const [rows] = await connection.query(sql, params as any[]);
          return rows as T[];
        },
        async execute(sql: string, params: unknown[] = []) {
          const [result] = await connection.execute(sql, params as any[]) as any;
          return Number(result?.affectedRows || 0);
        },
        transaction: (work) => runTx(() => connection.beginTransaction(), () => connection.commit(), () => connection.rollback(), work),
      },
      close: async () => connection.end(),
    };
  }

  const pg = await loadPostgresqlDriver();
  const client = new pg.Client({ ...config.config, connectionTimeoutMillis: 10_000, ssl: config.config.ssl ? true : undefined });
  await client.connect();
  return {
    db: {
      kind: "postgresql",
      async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
        return (await client.query(postgresSql(sql), params)).rows as T[];
      },
      async execute(sql: string, params: unknown[] = []) {
        return Number((await client.query(postgresSql(sql), params)).rowCount || 0);
      },
      transaction: (work) => runTx(() => client.query("BEGIN"), () => client.query("COMMIT"), () => client.query("ROLLBACK"), work),
    },
    close: async () => client.end(),
  };
}

function forwardProtocolsLabel(report: LegacyMigrationReport) {
  if (report.forwardProtocols.state !== "pending") return report.forwardProtocols.state;
  return report.forwardProtocols.hasCurrentKey
    ? "pending (nginx_stream kept, nginx_tls removed)"
    : "pending (nginx_tls renamed to nginx_stream)";
}

function printReport(report: LegacyMigrationReport) {
  for (const line of [
    `Migration: ${report.migrationId}`,
    `Database: ${report.databaseKind}`,
    `Completion marker: ${report.markerPresent ? "present" : "absent"}`,
    `Legacy tunnel modes: ${report.legacyTunnelModes}`,
    `Forward protocol settings: ${forwardProtocolsLabel(report)}`,
    `Legacy session values: ${report.legacySessionValues} across ${report.legacySessionUsers} users`,
    `Current session values preserved: ${report.currentSessionValues}`,
    `Pending changes: ${report.pendingChanges}`,
  ]) console.log(line);
  for (const warning of report.warnings) console.warn(`Warning: ${warning}`);
}

export async function runLegacyMigrationCli(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) { console.log(USAGE); return; }

  const connection = await openDatabase(resolveDatabaseConfig(options));
  try {
    if (!options.apply) {
      const report = await inspectLegacyCompatibility(connection.db);
      if (options.json) console.log(JSON.stringify({ mode: "check", report }, null, 2));
      else {
        printReport(report);
        console.log("Check only: no data was changed. Re-run with --apply after stopping the panel and creating a backup.");
      }
      return;
    }

    const result = await applyLegacyCompatibilityMigration(connection.db);
    if (options.json) console.log(JSON.stringify({ mode: "apply", result }, null, 2));
    else {
      printReport(result.before);
      console.log(`Applied: tunnel modes=${result.applied.tunnelModes}, forward settings=${result.applied.forwardProtocols}, session values=${result.applied.sessionValues}`);
      console.log(`Remaining legacy changes: ${result.after.pendingChanges}`);
      console.log("Migration complete. Restart the panel and upgrade Agents to the matching JustForward release.");
    }
  } finally {
    await connection.close();
  }
}

if (Boolean(process.argv[1]) && /(?:^|[\\/])(?:migrate-legacy\.m?js|legacyMigrationCli\.ts)$/.test(process.argv[1])) {
  runLegacyMigrationCli().catch((error) => {
    console.error(`Migration failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
