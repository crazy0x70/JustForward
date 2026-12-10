import fs from "fs";
import path from "path";
import { resolveCookieSecret } from "./cookieSecret";

const defaultDataFile = (name: string) => (process.platform !== "win32" && fs.existsSync("/data") ? `/data/${name}` : path.resolve(process.cwd(), "data", name));
const readIntEnv = (names: string[], fb: number, min: number, max: number) => {
  for (const n of names) { const r = process.env[n]; if (r !== undefined && r.trim() !== "") { const v = Number.parseInt(r, 10); if (Number.isFinite(v)) return Math.max(min, Math.min(max, v)); } }
  return fb;
};

export const ENV = {
  cookieSecret: resolveCookieSecret("", [String(process.env.JUSTFORWARD_JWT_SECRET_PATH || "").trim(), path.join(path.dirname(String(process.env.SQLITE_PATH || defaultDataFile("justforward.db"))), "jwt.secret"), path.resolve(process.cwd(), "data", "jwt.secret")].filter(Boolean)),
  mysqlUrl: process.env.MYSQL_URL ?? "", mysqlHost: process.env.MYSQL_HOST ?? "", mysqlPort: Number.parseInt(process.env.MYSQL_PORT || "3306", 10),
  mysqlUser: process.env.MYSQL_USER ?? "", mysqlPassword: process.env.MYSQL_PASSWORD ?? "", mysqlDatabase: process.env.MYSQL_DATABASE ?? "",
  mysqlSsl: process.env.MYSQL_SSL === "true", mysqlConfigPath: process.env.MYSQL_CONFIG_PATH ?? defaultDataFile("mysql.json"),
  postgresUrl: process.env.POSTGRES_URL ?? process.env.POSTGRESQL_URL ?? process.env.PG_URL ?? "",
  postgresHost: process.env.POSTGRES_HOST ?? process.env.POSTGRESQL_HOST ?? process.env.PGHOST ?? "",
  postgresPort: Number.parseInt(process.env.POSTGRES_PORT || process.env.POSTGRESQL_PORT || process.env.PGPORT || "5432", 10),
  postgresUser: process.env.POSTGRES_USER ?? process.env.POSTGRESQL_USER ?? process.env.PGUSER ?? "",
  postgresPassword: process.env.POSTGRES_PASSWORD ?? process.env.POSTGRESQL_PASSWORD ?? process.env.PGPASSWORD ?? "",
  postgresDatabase: process.env.POSTGRES_DATABASE ?? process.env.POSTGRESQL_DATABASE ?? process.env.PGDATABASE ?? "",
  postgresSsl: process.env.POSTGRES_SSL === "true" || process.env.POSTGRESQL_SSL === "true" || process.env.PGSSL === "true",
  databaseType: process.env.DATABASE_TYPE ?? process.env.DB_TYPE ?? "",
  databaseConfigPath: process.env.DATABASE_CONFIG_PATH ?? process.env.DB_CONFIG_PATH ?? defaultDataFile("database.json"),
  sqlitePath: process.env.SQLITE_PATH ?? defaultDataFile("justforward.db"),
  port: Number.parseInt(process.env.PORT || "54321", 10),
  publicPort: readIntEnv(["JUSTFORWARD_PUBLIC_PORT", "JUSTFORWARD_EXTERNAL_PORT"], 0, 1, 65535),
  backendPort: readIntEnv(["BACKEND_PORT", "AGENT_PORT", "JUSTFORWARD_BACKEND_PORT"], 54322, 0, 65535),
  publicBackendPort: readIntEnv(["JUSTFORWARD_PUBLIC_BACKEND_PORT"], 0, 0, 65535),
  portConfigPath: process.env.JUSTFORWARD_PORT_CONFIG_PATH ?? "",
  portManagement: process.env.JUSTFORWARD_PORT_MANAGEMENT ?? "",
  upgradeCommand: process.env.JUSTFORWARD_UPGRADE_COMMAND ?? "",
  isProduction: process.env.NODE_ENV === "production",
};
