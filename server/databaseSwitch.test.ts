import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  databaseSwitchProbeValueType,
  describeDatabaseSwitchFailure,
  getDatabaseSwitchStagePlan,
} from "./databaseSwitch";

test("database write probe uses an indexable MySQL value column", () => {
  assert.equal(databaseSwitchProbeValueType("mysql"), "VARCHAR(191)");
  assert.equal(databaseSwitchProbeValueType("postgresql"), "TEXT");
  assert.equal(databaseSwitchProbeValueType("sqlite"), "TEXT");
});

test("explains PostgreSQL schema permission failures with an actionable grant", () => {
  const error = Object.assign(new Error("permission denied for schema public"), { code: "42501" });
  const failure = describeDatabaseSwitchFailure(error, {
    type: "postgresql",
    postgresql: {
      host: "127.0.0.1",
      port: 5432,
      user: "justforward",
      password: "secret",
      database: "justforward",
      ssl: false,
    },
  });

  assert.equal(failure.code, "POSTGRESQL_SCHEMA_PERMISSION_DENIED");
  assert.match(failure.message, /justforward/);
  assert.match(failure.message, /public/);
  assert.equal(failure.detail, "permission denied for schema public");
  assert.equal(failure.suggestionCommand, 'GRANT USAGE, CREATE ON SCHEMA "public" TO "justforward";');
  assert.doesNotMatch(`${failure.message}${failure.suggestion}`, /secret/);
});

test("does not suggest a schema grant for other PostgreSQL object permission failures", () => {
  const error = Object.assign(new Error("permission denied for table existing_data"), { code: "42501" });
  const failure = describeDatabaseSwitchFailure(error, {
    type: "postgresql",
    postgresql: {
      host: "127.0.0.1",
      port: 5432,
      user: "justforward",
      password: "secret",
      database: "justforward",
      ssl: false,
    },
  });

  assert.equal(failure.code, "POSTGRESQL_WRITE_PERMISSION_DENIED");
  assert.equal(failure.suggestionCommand, undefined);
  assert.match(failure.suggestion || "", /数据库对象操作权限|建表/);
});

test("explains MySQL write permission failures without exposing credentials", () => {
  const error = Object.assign(new Error("CREATE command denied to user"), { code: "ER_TABLEACCESS_DENIED_ERROR" });
  const failure = describeDatabaseSwitchFailure(error, {
    type: "mysql",
    mysql: {
      host: "127.0.0.1",
      port: 3306,
      user: "justforward",
      password: "secret",
      database: "justforward",
      ssl: false,
    },
  });

  assert.equal(failure.code, "MYSQL_WRITE_PERMISSION_DENIED");
  assert.match(failure.suggestion || "", /CREATE/);
  assert.doesNotMatch(`${failure.message}${failure.suggestion}`, /secret/);
});

test("database switch stage plans expose PostgreSQL optimization as a distinct step", () => {
  assert.deepEqual(getDatabaseSwitchStagePlan("sqlite"), [
    "connection",
    "permissions",
    "schema",
    "target-check",
    "export",
    "transfer",
    "switch",
  ]);
  assert.deepEqual(getDatabaseSwitchStagePlan("postgresql"), [
    "connection",
    "permissions",
    "schema",
    "target-check",
    "export",
    "transfer",
    "optimize",
    "switch",
  ]);
});

function cleanDatabaseEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "DATABASE_TYPE",
    "DB_TYPE",
    "DATABASE_CONFIG_PATH",
    "DB_CONFIG_PATH",
    "MYSQL_CONFIG_PATH",
    "SQLITE_PATH",
    "MYSQL_URL",
    "MYSQL_HOST",
    "MYSQL_PORT",
    "MYSQL_USER",
    "MYSQL_PASSWORD",
    "MYSQL_DATABASE",
    "MYSQL_SSL",
    "POSTGRES_URL",
    "POSTGRESQL_URL",
    "PG_URL",
    "POSTGRES_HOST",
    "POSTGRESQL_HOST",
    "PGHOST",
    "POSTGRES_PORT",
    "POSTGRESQL_PORT",
    "PGPORT",
    "POSTGRES_USER",
    "POSTGRESQL_USER",
    "PGUSER",
    "POSTGRES_PASSWORD",
    "POSTGRESQL_PASSWORD",
    "PGPASSWORD",
    "POSTGRES_DATABASE",
    "POSTGRESQL_DATABASE",
    "PGDATABASE",
    "POSTGRES_SSL",
    "POSTGRESQL_SSL",
    "PGSSL",
    "JUSTFORWARD_PORT_MANAGEMENT",
  ]) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runIsolatedTsx(script: string, envOverrides: Record<string, string | undefined>) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: cleanDatabaseEnv(envOverrides),
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test("Docker SQLite path resolution maps relative ./data paths into persistent /data and rejects ephemeral paths", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jf-docker-sqlite-path-"));
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    runIsolatedTsx(
      String.raw`
        import assert from "node:assert/strict";
        import path from "node:path";
        import { resolveSqliteFilePath } from "./server/dbRuntime.ts";
        import { assertSqliteTargetPersistable, testDatabaseSwitchTarget } from "./server/databaseSwitch.ts";

        const dataDir = path.dirname(path.resolve(process.env.SQLITE_PATH));
        assert.equal(resolveSqliteFilePath("./data/justforward.db"), path.join(dataDir, "justforward.db"));
        assert.equal(resolveSqliteFilePath("data/custom.db"), path.join(dataDir, "custom.db"));
        assert.equal(resolveSqliteFilePath("nested/panel.db"), path.join(dataDir, "nested", "panel.db"));
        assert.equal(resolveSqliteFilePath("./panel.db"), path.join(dataDir, "panel.db"));

        assert.doesNotThrow(() => {
          assertSqliteTargetPersistable({ type: "sqlite", sqlite: { path: "./data/custom.db" } });
        });
        assert.throws(
          () => assertSqliteTargetPersistable({ type: "sqlite", sqlite: { path: "/app/data/escape.db" } }),
          (error) => error?.failure?.code === "SQLITE_PATH_NOT_PERSISTENT",
        );
        assert.throws(
          () => assertSqliteTargetPersistable({ type: "sqlite", sqlite: { path: path.join(path.dirname(dataDir), "outside.db") } }),
          (error) => error?.failure?.code === "SQLITE_PATH_NOT_PERSISTENT",
        );
        await assert.rejects(
          testDatabaseSwitchTarget({ type: "sqlite", sqlite: { path: "/app/escape.db" } }),
          (error) => error?.failure?.code === "SQLITE_PATH_NOT_PERSISTENT",
        );
      `,
      {
        JUSTFORWARD_PORT_MANAGEMENT: "docker",
        DATABASE_CONFIG_PATH: path.join(dataDir, "database.json"),
        SQLITE_PATH: path.join(dataDir, "justforward.db"),
        JUSTFORWARD_JWT_SECRET_PATH: path.join(dataDir, "jwt.secret"),
        JUSTFORWARD_LOG_DIR: path.join(dataDir, "logs"),
      },
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("SCHEMA_DIALECT and readDatabaseConfig stay aligned across database.json, env overrides, partial env, and legacy mysql.json", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jf-dialect-parity-"));
  try {
    const checkCase = (name: string, envOverrides: Record<string, string | undefined>, expected: string) => {
      const stdout = runIsolatedTsx(
        String.raw`
          import { SCHEMA_DIALECT } from "./drizzle/schema.ts";
          import { readDatabaseConfig } from "./server/dbRuntime.ts";
          process.stdout.write(JSON.stringify({
            schemaDialect: SCHEMA_DIALECT,
            configType: readDatabaseConfig()?.type ?? null,
          }));
        `,
        {
          JUSTFORWARD_JWT_SECRET_PATH: path.join(tmpRoot, "jwt.secret"),
          JUSTFORWARD_LOG_DIR: path.join(tmpRoot, "logs"),
          ...envOverrides,
        },
      );
      const parsed = JSON.parse(stdout) as { schemaDialect: string; configType: string | null };
      assert.equal(parsed.schemaDialect, expected, `${name}: SCHEMA_DIALECT mismatch`);
      assert.equal(parsed.configType, expected, `${name}: readDatabaseConfig().type mismatch`);
    };

    const pgConfigPath = path.join(tmpRoot, "pg-database.json");
    fs.writeFileSync(pgConfigPath, JSON.stringify({
      type: "postgresql",
      postgresql: { host: "127.0.0.1", port: 5432, user: "jf", password: "pw", database: "jf" },
    }));
    checkCase("postgresql database.json", {
      DATABASE_CONFIG_PATH: pgConfigPath,
      MYSQL_CONFIG_PATH: path.join(tmpRoot, "missing-mysql.json"),
      SQLITE_PATH: path.join(tmpRoot, "justforward.db"),
    }, "postgresql");

    const sqliteConfigPath = path.join(tmpRoot, "sqlite-database.json");
    fs.writeFileSync(sqliteConfigPath, JSON.stringify({
      type: "sqlite",
      sqlite: { path: path.join(tmpRoot, "justforward.db") },
    }));
    checkCase("POSTGRES_URL overrides sqlite database.json", {
      DATABASE_CONFIG_PATH: sqliteConfigPath,
      MYSQL_CONFIG_PATH: path.join(tmpRoot, "missing-mysql.json"),
      SQLITE_PATH: path.join(tmpRoot, "justforward.db"),
      POSTGRES_URL: "postgres://jf:pw@127.0.0.1:5432/jf",
    }, "postgresql");

    checkCase("partial MYSQL_HOST without user/database falls back to sqlite", {
      DATABASE_CONFIG_PATH: path.join(tmpRoot, "nonexistent.json"),
      MYSQL_CONFIG_PATH: path.join(tmpRoot, "missing-mysql.json"),
      SQLITE_PATH: path.join(tmpRoot, "justforward.db"),
      MYSQL_HOST: "127.0.0.1",
    }, "sqlite");

    const legacyMysqlPath = path.join(tmpRoot, "legacy-mysql.json");
    fs.writeFileSync(legacyMysqlPath, JSON.stringify({
      host: "127.0.0.1",
      port: 3306,
      user: "jf",
      password: "pw",
      database: "jf",
    }));
    checkCase("legacy mysql.json without database.json", {
      DATABASE_CONFIG_PATH: path.join(tmpRoot, "nonexistent.json"),
      MYSQL_CONFIG_PATH: legacyMysqlPath,
      SQLITE_PATH: path.join(tmpRoot, "justforward.db"),
    }, "mysql");

    const incompleteMysqlConfig = path.join(tmpRoot, "incomplete-mysql.json");
    fs.writeFileSync(incompleteMysqlConfig, JSON.stringify({
      type: "mysql",
      mysql: { host: "127.0.0.1", port: 3306, database: "jf" },
    }));
    checkCase("incomplete mysql database.json falls back to sqlite", {
      DATABASE_CONFIG_PATH: incompleteMysqlConfig,
      MYSQL_CONFIG_PATH: path.join(tmpRoot, "missing-mysql.json"),
      SQLITE_PATH: path.join(tmpRoot, "justforward.db"),
    }, "sqlite");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("online SQLite database switch persists atomically in /data, checkpoints WAL, preserves active auth_sessions, and reuses untouched bootstrap DB", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jf-switch-e2e-"));
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    runIsolatedTsx(
      String.raw`
        import assert from "node:assert/strict";
        import fs from "node:fs";
        import path from "node:path";
        import { initDatabase, getUserByUsername, createHost } from "./server/db.ts";
        import { closeDatabase, executeRaw, nowDate, queryRaw } from "./server/dbRuntime.ts";
        import { ensureDatabaseSchema } from "./server/dbSchema.ts";
        import { loadSqliteDriver } from "./server/databaseDrivers.ts";
        import { createAuthSession, revokeAuthSession } from "./server/repositories/sessionRepository.ts";
        import { getDatabaseSwitchJob, startDatabaseSwitch } from "./server/databaseSwitch.ts";
        import { hashPassword } from "./server/password.ts";

        const dataDir = path.dirname(path.resolve(process.env.SQLITE_PATH));
        const configPath = path.resolve(process.env.DATABASE_CONFIG_PATH);

        const waitForJob = async (jobId) => {
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            const job = getDatabaseSwitchJob(jobId);
            if (job && (job.status === "success" || job.status === "failed")) return job;
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
          throw new Error("Timed out waiting for database switch job");
        };

        try {
          const init = await initDatabase();
          assert.equal(init.ready, true);
          const admin = await getUserByUsername("JustForward");
          assert.ok(admin);
          await executeRaw('UPDATE "users" SET "mustChangePassword" = 0 WHERE "id" = ?', [admin.id]);
          await createHost({ name: "persist-host", ip: "198.51.100.10", userId: admin.id });
          const future = new Date(Date.now() + 3600_000);
          await createAuthSession({ userId: admin.id, sid: "active-sid", kind: "browser", expiresAt: future });
          await createAuthSession({ userId: admin.id, sid: "revoked-sid", kind: "browser", expiresAt: future });
          await revokeAuthSession(admin.id, "revoked-sid", "browser", "logout");

          // 1. Migrate using relative Docker-style ./data/migrated.db path.
          const migratedJob = await waitForJob(
            startDatabaseSwitch({ type: "sqlite", sqlite: { path: "./data/migrated.db" } }).id,
          );
          assert.equal(migratedJob.status, "success", migratedJob.error || migratedJob.detail);

          const expectedMigratedPath = path.join(dataDir, "migrated.db");
          const savedConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
          assert.deepEqual(savedConfig, { type: "sqlite", sqlite: { path: expectedMigratedPath } });
          assert.equal(
            fs.readdirSync(dataDir).some((name) => name.includes(".tmp.")),
            false,
            "atomic config write must not leave temporary files",
          );

          // Verify data is checkpointed and readable from a fresh readonly handle.
          const Sqlite = await loadSqliteDriver();
          const inspect = new Sqlite(expectedMigratedPath, { readonly: true });
          try {
            const hosts = inspect.prepare('SELECT "name", "ip" FROM "hosts"').all();
            assert.deepEqual(hosts, [{ name: "persist-host", ip: "198.51.100.10" }]);
            const sessions = inspect.prepare('SELECT "sid" FROM "auth_sessions" ORDER BY "sid"').all();
            assert.deepEqual(sessions, [{ sid: "active-sid" }]);
          } finally {
            inspect.close();
          }

          // 2. Switching into an untouched bootstrap DB (only JustForward admin with mustChangePassword=1, 0 sessions) succeeds.
          const bootstrapPath = path.join(dataDir, "bootstrap.db");
          const bootSqlite = new Sqlite(bootstrapPath);
          try {
            await ensureDatabaseSchema(bootSqlite);
            const now = Math.floor(nowDate().getTime() / 1000);
            bootSqlite.prepare(
              'INSERT INTO "users" ("username", "password", "role", "accountEnabled", "mustChangePassword", "createdAt", "updatedAt", "lastSignedIn") VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
            ).run("JustForward", hashPassword("JustForward"), "admin", now, now, now);
          } finally {
            bootSqlite.close();
          }
          const reuseJob = await waitForJob(
            startDatabaseSwitch({ type: "sqlite", sqlite: { path: "bootstrap.db" } }).id,
          );
          assert.equal(reuseJob.status, "success", reuseJob.error || reuseJob.detail);
          const hostsAfterReuse = await queryRaw('SELECT "name" FROM "hosts"');
          assert.deepEqual(hostsAfterReuse, [{ name: "persist-host" }]);

          // 3. Switching into a DB where admin already changed password (mustChangePassword=0) must still be rejected.
          const occupiedPath = path.join(dataDir, "occupied.db");
          const occupiedSqlite = new Sqlite(occupiedPath);
          try {
            await ensureDatabaseSchema(occupiedSqlite);
            const now = Math.floor(nowDate().getTime() / 1000);
            occupiedSqlite.prepare(
              'INSERT INTO "users" ("username", "password", "role", "accountEnabled", "mustChangePassword", "createdAt", "updatedAt", "lastSignedIn") VALUES (?, ?, ?, 1, 0, ?, ?, ?)',
            ).run("JustForward", hashPassword("ChangedPassword123!"), "admin", now, now, now);
          } finally {
            occupiedSqlite.close();
          }
          const blockedJob = await waitForJob(
            startDatabaseSwitch({ type: "sqlite", sqlite: { path: occupiedPath } }).id,
          );
          assert.equal(blockedJob.status, "failed");
          assert.match(blockedJob.error || "", /目标数据库不是空库/);
        } finally {
          await closeDatabase();
        }
      `,
      {
        JUSTFORWARD_PORT_MANAGEMENT: "docker",
        DATABASE_CONFIG_PATH: path.join(dataDir, "database.json"),
        SQLITE_PATH: path.join(dataDir, "justforward.db"),
        JUSTFORWARD_JWT_SECRET_PATH: path.join(dataDir, "jwt.secret"),
        JUSTFORWARD_LOG_DIR: path.join(dataDir, "logs"),
        NODE_ENV: "test",
        JUSTFORWARD_DEV_PANEL: "0",
      },
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
