import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createPanelBackupEnvelope,
  decryptMigrationSnapshotBackup,
  encryptMigrationSnapshot,
  pruneMigrationSnapshotForPanelBackup,
  type MigrationSnapshot,
} from "./migration";

function snapshot(tables: MigrationSnapshot["tables"]): MigrationSnapshot {
  return {
    version: 1,
    exportedAt: 2_000_000,
    tables,
  };
}

test("essential snapshot pruning keeps business data and removes rebuildable history", () => {
  const result = pruneMigrationSnapshotForPanelBackup({
    ...snapshot({
      users: [{ id: 1, username: "admin" }],
      forward_rules: [{ id: 2, userId: 1 }],
      traffic_stats: [{ id: 3, ruleId: 2 }],
      traffic_stat_buckets: [{ id: 4, ruleId: 2 }],
      host_metrics: [{ id: 5, hostId: 1 }],
    }),
    dataScope: "essential",
  });
  assert.equal(result.tables.users.length, 1);
  assert.equal(result.tables.forward_rules.length, 1);
  assert.equal(result.tables.traffic_stats, undefined);
  assert.equal(result.tables.traffic_stat_buckets, undefined);
  assert.equal(result.tables.host_metrics, undefined);
});

test("panel backup supports passwordless plaintext export/restore and optional AES-256-GCM encryption", () => {
  const source = snapshot({
    users: [{ id: 1, username: "admin", role: "admin" }],
    hosts: [{ id: 1, name: "node-1", ip: "198.51.100.1", userId: 1 }],
  });

  // Passwordless backup (Req 5.16 & 5.17)
  const plaintextEnvelope = createPanelBackupEnvelope(source, "");
  assert.equal(plaintextEnvelope.format, "justforward-panel-backup");
  assert.equal(plaintextEnvelope.version, 1);
  assert.equal(plaintextEnvelope.encrypted, false);
  const restoredPlain = decryptMigrationSnapshotBackup(JSON.stringify(plaintextEnvelope), "");
  assert.deepEqual(restoredPlain.tables.users, source.tables.users);
  assert.deepEqual(restoredPlain.tables.hosts, source.tables.hosts);

  // Legacy justforward-panel-backup format accepted for both plaintext & encrypted
  const legacyPlain = { ...plaintextEnvelope, format: "justforward-panel-backup" };
  const restoredLegacyPlain = decryptMigrationSnapshotBackup(JSON.stringify(legacyPlain));
  assert.deepEqual(restoredLegacyPlain.tables.users, source.tables.users);

  // Short password rejected
  assert.throws(() => createPanelBackupEnvelope(source, "short"), /至少需要 8 位/);

  // Password-encrypted backup (AES-256-GCM + scrypt)
  const encryptedEnvelope = createPanelBackupEnvelope(source, "strong-backup-pass");
  assert.equal(encryptedEnvelope.format, "justforward-panel-backup");
  assert.equal(encryptedEnvelope.encrypted, true);
  assert.throws(() => decryptMigrationSnapshotBackup(JSON.stringify(encryptedEnvelope), ""), /请输入备份密码/);
  assert.throws(() => decryptMigrationSnapshotBackup(JSON.stringify(encryptedEnvelope), "wrong-password-123"), /密码不正确|损坏/);
  const restoredEncrypted = decryptMigrationSnapshotBackup(JSON.stringify(encryptedEnvelope), "strong-backup-pass");
  assert.deepEqual(restoredEncrypted.tables.users, source.tables.users);

  // Legacy encrypted justforward-panel-backup format accepted
  const legacyEncrypted = { ...encryptMigrationSnapshot(source, "legacy-pass-1234"), format: "justforward-panel-backup" };
  const restoredLegacyEncrypted = decryptMigrationSnapshotBackup(JSON.stringify(legacyEncrypted), "legacy-pass-1234");
  assert.deepEqual(restoredLegacyEncrypted.tables.hosts, source.tables.hosts);
});

test("backup import reports partial success after row-level failures instead of throwing", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-partial-import-"));
  const databasePath = path.join(directory, "panel.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const migration = await import(moduleUrl("server/migration.ts"));
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const result = await migration.importMigrationSnapshot({
        version: 1,
        exportedAt: Date.now(),
        tables: {
          forward_rules: [{
            id: 1,
            hostId: 999,
            userId: 999,
            name: "orphan",
            forwardType: "gost",
            protocol: "tcp",
            sourcePort: 12000,
            targetIp: "example.com",
            targetPort: 443,
          }],
        },
      });
      assert.equal(result.success, true);
      assert.equal(result.partial, true);
      assert.equal(result.skippedRows, 1);
      assert.match(result.warnings[0], /其余数据已经导入/);
    } finally {
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("essential export skips rebuildable history while full export preserves traffic buckets", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-scope-export-"));
  const sourcePath = path.join(directory, "source.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const { loadSqliteDriver } = await import(moduleUrl("server/databaseDrivers.ts"));
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const migration = await import(moduleUrl("server/migration.ts"));
    const BetterSqlite3 = await loadSqliteDriver();
    const sourcePath = process.env.JUSTFORWARD_SOURCE_DB;
    const now = Math.floor(Date.now() / 1000);

    const source = new BetterSqlite3(sourcePath);
    await schema.ensureDatabaseSchema(source);
    source.prepare("INSERT INTO users (id, username, password, role) VALUES (1, 'admin', 'hash', 'admin')").run();
    source.prepare("INSERT INTO hosts (id, name, ip, userId, isOnline, lastHeartbeat) VALUES (1, 'edge', '192.0.2.1', 1, 1, ?)").run(now);
    source.prepare("INSERT INTO agent_installations (hostId, installationId) VALUES (1, ?), (1, ?)").run("a".repeat(64), "b".repeat(64));
    source.prepare("INSERT INTO tunnels (id, name, entryHostId, exitHostId, listenPort, userId, isEnabled, isRunning) VALUES (1, 'tunnel', 1, 1, 22000, 1, 1, 1)").run();
    source.prepare("INSERT INTO forward_rules (id, hostId, name, forwardType, protocol, tunnelId, sourcePort, targetIp, targetPort, userId, isEnabled, isRunning, pendingDelete) VALUES (1, 1, 'rule', 'gost', 'tcp', 1, 12000, 'example.com', 443, 1, 1, 1, 0)").run();
    source.prepare("INSERT INTO host_metrics (id, hostId, cpuUsage, recordedAt) VALUES (1, 1, 77, ?)").run(now);
    source.prepare("INSERT INTO tcping_stats (id, ruleId, hostId, latencyMs, isTimeout, recordedAt) VALUES (1, 1, 1, 33, 0, ?)").run(now);
    source.prepare("INSERT INTO host_traffic_counters (id, hostId, bytesIn, bytesOut) VALUES (1, 1, 1000, 2000)").run();
    source.prepare("INSERT INTO traffic_stat_buckets (id, bucketStart, bucketMinutes, userId, ruleId, hostId, bytesIn, bytesOut, connections) VALUES (1, ?, 30, 1, 1, 1, 500, 600, 2)").run(now);
    source.prepare("INSERT INTO agent_traffic_reports (id, hostId, producerId, reportId, receivedAt) VALUES (1, 1, 'agent-producer', 'pending-report', ?)").run(now);
    source.close();

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: sourcePath } });
      const exportProgress = [];
      const essential = await migration.exportMigrationSnapshot("https://old.example.com", {
        dataScope: "essential",
        onProgress: (progress) => exportProgress.push(progress),
      });
      assert.equal(essential.dataScope, "essential");
      assert.equal(essential.tables.users.length, 1);
      assert.equal(essential.tables.agent_installations.length, 2, "retired identities are essential business state");
      assert.equal(essential.tables.host_traffic_counters.length, 1);
      assert.equal(essential.tables.agent_traffic_reports.length, 1);
      assert.equal(essential.tables.host_metrics, undefined);
      assert.equal(essential.tables.tcping_stats, undefined);
      assert.equal(essential.tables.traffic_stat_buckets, undefined);
      assert.equal(essential.tables.config_audit_events, undefined);
      assert.equal(exportProgress[0].status, "reading");
      assert.equal(exportProgress.at(-1).status, "complete");
      assert.equal(exportProgress.at(-1).tableIndex, exportProgress.at(-1).tableTotal);
      const full = await migration.exportMigrationSnapshot("https://old.example.com", { dataScope: "full" });
      assert.equal(full.tables.traffic_stat_buckets.length, 1);
    } finally {
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_SOURCE_DB: sourcePath },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("structured restore batches 3,000 rules, isolates invalid rows, and preserves cumulative traffic", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-structured-migration-"));
  const databasePath = path.join(directory, "target.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const migration = await import(moduleUrl("server/migration.ts"));
    const now = Math.floor(Date.now() / 1000);
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw("INSERT INTO users (id, username, password, role) VALUES (1, 'admin', 'temporary', 'admin')");

      const metrics = Array.from({ length: 10_000 }, (_, index) => ({
        id: 1_000 + index,
        hostId: 100,
        cpuUsage: index % 100,
        recordedAt: now + index,
      }));
      const rules = Array.from({ length: 3_000 }, (_, index) => ({
        id: 300 + index,
        hostId: 100,
        name: "rule-" + index,
        forwardType: "gost",
        protocol: index % 2 === 0 ? "tcp" : "udp",
        tunnelId: 200,
        sourcePort: 12_000 + index,
        targetIp: "target-" + index + ".example.com",
        targetPort: 20_000 + index,
        userId: 10,
        isEnabled: 1,
        isRunning: 1,
        pendingDelete: index === 0 ? 1 : 0,
      }));
      const buckets = Array.from({ length: 240 }, (_, index) => ({
        id: 3_000 + index,
        bucketStart: now + index * 1_800,
        bucketMinutes: 30,
        userId: 10,
        ruleId: 300,
        hostId: 100,
        bytesIn: 1_000 + index,
        bytesOut: 2_000 + index,
        connections: index,
        updatedAt: now,
      }));
      const progress = [];
      const startedAt = Date.now();
      const result = await migration.importMigrationSnapshot({
        version: 1,
        exportedAt: Date.now(),
        dataScope: "full",
        tables: {
          users: [{ id: 10, username: "admin", password: "source", role: "admin" }],
          hosts: [{ id: 100, name: "edge", ip: "192.0.2.1", userId: 10, isOnline: 1 }],
          tunnels: [{ id: 200, name: "tunnel", entryHostId: 100, exitHostId: 100, listenPort: 22000, userId: 10, isEnabled: 1, isRunning: 1 }],
          forward_rules: rules,
          host_metrics: [...metrics, { id: 99_999, hostId: 100, cpuUsage: 50, recordedAt: null }],
          forward_rule_traffic_counters: [{ id: 400, ruleId: 300, hostId: 100, userId: 10, bytesIn: 123456, bytesOut: 654321, connections: 7 }],
          user_traffic_counters: [{ id: 500, userId: 10, bytesIn: 123456, bytesOut: 654321, connections: 7 }],
          traffic_stat_buckets: buckets,
        },
      }, {
        onProgress: (value, step) => progress.push({ value, step }),
      });

      assert.equal(result.mode, "restore");
      assert.equal(result.partial, false);
      assert.equal(result.inserted.forward_rules, rules.length);
      assert.equal(result.inserted.host_metrics, metrics.length);
      assert.equal(result.skipped.host_metrics, 1);
      assert.equal(result.inserted.traffic_stat_buckets, buckets.length);
      assert.equal(result.reused.users, 1);
      assert.equal((await runtime.queryRaw("SELECT COUNT(*) AS count FROM host_metrics"))[0].count, metrics.length);
      assert.equal((await runtime.queryRaw("SELECT COUNT(*) AS count FROM forward_rules"))[0].count, rules.length);
      assert.equal((await runtime.queryRaw("SELECT COUNT(*) AS count FROM forward_rules WHERE isRunning <> 0"))[0].count, 0);
      assert.equal((await runtime.queryRaw("SELECT COUNT(*) AS count FROM traffic_stat_buckets"))[0].count, buckets.length);
      assert.deepEqual(
        await runtime.queryRaw("SELECT id, userId, isOnline FROM hosts WHERE id = 100"),
        [{ id: 100, userId: 1, isOnline: 0 }],
      );
      assert.deepEqual(
        await runtime.queryRaw("SELECT id, hostId, userId, isRunning, pendingDelete FROM forward_rules WHERE id = 300"),
        [{ id: 300, hostId: 100, userId: 1, isRunning: 0, pendingDelete: 1 }],
      );
      assert.equal((await runtime.queryRaw("SELECT COUNT(*) AS count FROM forward_rules WHERE pendingDelete <> 0"))[0].count, 1);
      assert.deepEqual(
        await runtime.queryRaw("SELECT bytesIn, bytesOut, connections FROM forward_rule_traffic_counters WHERE id = 400"),
        [{ bytesIn: 123456, bytesOut: 654321, connections: 7 }],
      );
      assert.ok(progress.some((item) => item.step.includes("host_metrics") && item.step.includes("/")));
      assert.ok(new Set(progress.map((item) => item.value)).size > 5);
      assert.ok(Date.now() - startedAt < 15_000, "3,000-rule structured migration exceeded 15 seconds");
    } finally {
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("incremental structured migration batches generated IDs and keeps valid rules when one row fails", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-incremental-migration-"));
  const databasePath = path.join(directory, "target.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const migration = await import(moduleUrl("server/migration.ts"));
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw("INSERT INTO users (id, username, password, role) VALUES (1, 'admin', 'temporary', 'admin')");
      await runtime.executeRaw("INSERT INTO hosts (id, name, ip, userId, agentToken) VALUES (1, 'existing', '192.0.2.1', 1, 'existing-token')");
      await runtime.executeRaw("INSERT INTO forward_rules (id, hostId, name, forwardType, protocol, sourcePort, targetIp, targetPort, userId) VALUES (1, 1, 'existing-rule', 'gost', 'tcp', 15000, 'existing.example.com', 443, 1)");
      await runtime.executeRaw("INSERT INTO forward_rule_traffic_counters (id, ruleId, hostId, userId, bytesIn, bytesOut, connections) VALUES (1, 1, 1, 1, 777, 888, 9)");
      await runtime.executeRaw("INSERT INTO user_traffic_counters (id, userId, bytesIn, bytesOut, connections) VALUES (1, 1, 777, 888, 9)");

      const rules = Array.from({ length: 3_000 }, (_, index) => ({
        id: 300 + index,
        hostId: 100,
        name: "incremental-rule-" + index,
        forwardType: "gost",
        protocol: index % 2 === 0 ? "tcp" : "udp",
        sourcePort: 16_000 + index,
        targetIp: "incremental-" + index + ".example.com",
        targetPort: 24_000 + index,
        userId: 10,
        isEnabled: true,
        isRunning: true,
      }));
      let importedIds = null;
      const startedAt = Date.now();
      const result = await migration.importMigrationSnapshot({
        version: 1,
        exportedAt: Date.now(),
        dataScope: "essential",
        tables: {
          users: [{ id: 10, username: "admin", password: "source", role: "admin" }],
          hosts: [{ id: 100, name: "new-edge", ip: "198.51.100.10", userId: 10, agentToken: "new-token", isOnline: true }],
          forward_rules: [
            ...rules,
            { id: 99_999, hostId: 100, name: null, forwardType: "gost", protocol: "tcp", sourcePort: 30_000, targetIp: "invalid.example.com", targetPort: 443, userId: 10 },
          ],
        },
      }, {
        onImportedIds: (value) => { importedIds = value; },
      });

      assert.equal(result.mode, "incremental");
      assert.equal(result.partial, true);
      assert.equal(result.inserted.forward_rules, rules.length);
      assert.equal(result.skipped.forward_rules, 1);
      assert.equal((await runtime.queryRaw("SELECT COUNT(*) AS count FROM forward_rules"))[0].count, rules.length + 1);
      assert.equal((await runtime.queryRaw("SELECT COUNT(*) AS count FROM forward_rules WHERE isRunning <> 0"))[0].count, 0);
      assert.deepEqual(
        await runtime.queryRaw("SELECT bytesIn, bytesOut, connections FROM forward_rule_traffic_counters WHERE id = 1"),
        [{ bytesIn: 777, bytesOut: 888, connections: 9 }],
      );
      assert.ok(importedIds);
      assert.notEqual(importedIds.hosts[100], 100);
      const [importedHost] = await runtime.queryRaw("SELECT id, agentToken, isOnline FROM hosts WHERE id = ?", [importedIds.hosts[100]]);
      assert.equal(importedHost.agentToken, "new-token");
      assert.equal(importedHost.isOnline, 0);
      const [firstRule] = await runtime.queryRaw("SELECT id, hostId, userId FROM forward_rules WHERE name = ?", ["incremental-rule-0"]);
      assert.equal(firstRule.hostId, importedIds.hosts[100]);
      assert.equal(firstRule.userId, 1);
      assert.equal(importedIds.forwardRules[300], firstRule.id);
      assert.ok(Date.now() - startedAt < 15_000, "3,000-rule incremental migration exceeded 15 seconds");
    } finally {
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("overwrite and incremental migrations remap deferred tunnel/group entryGroupId and exitGroupId and invalidate agent token cache", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-migration-deferred-fks-"));
  const restoreDbPath = path.join(directory, "restore.db");
  const incrementalDbPath = path.join(directory, "incremental.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const migration = await import(moduleUrl("server/migration.ts"));
    const tokenRepo = await import(moduleUrl("server/repositories/tokenRepository.ts"));

    const snapshot = {
      version: 1,
      exportedAt: Date.now(),
      dataScope: "essential",
      tables: {
        users: [{ id: 10, username: "admin", password: "source", role: "admin", accountEnabled: true }],
        hosts: [
          { id: 100, name: "src-entry", ip: "198.51.100.100", userId: 10, agentToken: "imported-agent-token-100" },
          { id: 101, name: "src-exit", ip: "198.51.100.101", userId: 10, agentToken: "imported-agent-token-101" },
        ],
        tunnels: [
          { id: 200, name: "mapped-tunnel", entryHostId: 100, exitHostId: 101, entryGroupId: 1, exitGroupId: 2, listenPort: 23000, userId: 10, isEnabled: true },
          { id: 201, name: "dangling-group-tunnel", entryHostId: 100, exitHostId: 101, entryGroupId: 999, exitGroupId: null, listenPort: 23001, userId: 10, isEnabled: true },
        ],
        forward_groups: [
          { id: 1, name: "__tunnel_entry_200", groupType: "host", groupMode: "entry", targetIp: "0.0.0.0", userId: 10, isEnabled: true },
          { id: 2, name: "src-exit-group", groupType: "host", groupMode: "exit", targetIp: "0.0.0.0", userId: 10, isEnabled: true },
          { id: 3, name: "src-port-group", groupType: "host", groupMode: "port", entryGroupId: 1, targetIp: "0.0.0.0", userId: 10, isEnabled: true },
          { id: 4, name: "src-unmapped-entry-group", groupType: "host", groupMode: "port", entryGroupId: 888, targetIp: "0.0.0.0", userId: 10, isEnabled: true },
        ],
        forward_group_members: [
          { id: 301, groupId: 1, memberType: "host", hostId: 100, priority: 0, isEnabled: true },
          { id: 302, groupId: 2, memberType: "host", hostId: 101, priority: 0, isEnabled: true },
          { id: 303, groupId: 3, memberType: "host", hostId: 101, priority: 0, isEnabled: true },
        ],
      },
    };

    try {
      // 1. Overwrite / restore mode
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_RESTORE_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw("INSERT INTO users (id, username, password, role, accountEnabled) VALUES (1, 'admin', 'init', 'admin', 1)");
      const restoreRes = await migration.importMigrationSnapshot(snapshot);
      assert.equal(restoreRes.mode, "restore");
      assert.equal(restoreRes.partial, false);
      assert.deepEqual(
        await runtime.queryRaw('SELECT "name", "entryGroupId", "exitGroupId" FROM "tunnels" ORDER BY "id"'),
        [
          { name: "mapped-tunnel", entryGroupId: 1, exitGroupId: 2 },
          { name: "dangling-group-tunnel", entryGroupId: null, exitGroupId: null },
        ],
      );
      assert.deepEqual(
        await runtime.queryRaw('SELECT "name", "entryGroupId" FROM "forward_groups" WHERE "id" IN (3, 4) ORDER BY "id"'),
        [
          { name: "src-port-group", entryGroupId: 1 },
          { name: "src-unmapped-entry-group", entryGroupId: null },
        ],
      );
      assert.equal(await tokenRepo.isKnownAgentAuthToken("imported-agent-token-100"), true);
      await runtime.closeDatabase();

      // 2. Incremental mode into non-empty DB with pre-occupied group IDs 1 & 2 and primed token cache
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_INCREMENTAL_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw("INSERT INTO users (id, username, password, role, accountEnabled) VALUES (1, 'admin', 'init', 'admin', 1), (2, 'other', 'init', 'user', 1)");
      await runtime.executeRaw("INSERT INTO hosts (id, name, ip, userId, agentToken) VALUES (1, 'pre-existing-host', '192.0.2.10', 1, 'pre-existing-token')");
      await runtime.executeRaw("INSERT INTO forward_groups (id, name, groupType, groupMode, targetIp, userId, isEnabled) VALUES (1, 'other-user-group-1', 'host', 'entry', '0.0.0.0', 2, 1), (2, 'other-user-group-2', 'host', 'exit', '0.0.0.0', 2, 1)");

      // Prime agentAuthTokenCache before import; "imported-agent-token-100" must NOT remain cached as invalid after import
      assert.equal(await tokenRepo.isKnownAgentAuthToken("pre-existing-token"), true);
      assert.equal(await tokenRepo.isKnownAgentAuthToken("imported-agent-token-100"), false);

      const incRes = await migration.importMigrationSnapshot(snapshot);
      assert.equal(incRes.mode, "incremental");
      assert.equal(incRes.partial, false);

      const importedEntryGroup = (await runtime.queryRaw('SELECT "id" FROM "forward_groups" WHERE "name" = ?', ["__tunnel_entry_200"]))[0];
      const importedExitGroup = (await runtime.queryRaw('SELECT "id" FROM "forward_groups" WHERE "name" = ?', ["src-exit-group"]))[0];
      assert.ok(importedEntryGroup.id > 2, "incremental import must allocate a new ID instead of colliding with group #1");
      assert.ok(importedExitGroup.id > 2, "incremental import must allocate a new ID instead of colliding with group #2");

      assert.deepEqual(
        await runtime.queryRaw('SELECT "name", "entryGroupId", "exitGroupId" FROM "tunnels" ORDER BY "id"'),
        [
          { name: "mapped-tunnel", entryGroupId: importedEntryGroup.id, exitGroupId: importedExitGroup.id },
          { name: "dangling-group-tunnel", entryGroupId: null, exitGroupId: null },
        ],
      );
      assert.deepEqual(
        await runtime.queryRaw('SELECT "name", "entryGroupId" FROM "forward_groups" WHERE "name" IN (?, ?) ORDER BY "name"', ["src-port-group", "src-unmapped-entry-group"]),
        [
          { name: "src-port-group", entryGroupId: importedEntryGroup.id },
          { name: "src-unmapped-entry-group", entryGroupId: null },
        ],
      );
      assert.equal(await tokenRepo.isKnownAgentAuthToken("imported-agent-token-100"), true, "agent token cache must be invalidated after import");
    } finally {
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        JUSTFORWARD_RESTORE_DB: restoreDbPath,
        JUSTFORWARD_INCREMENTAL_DB: incrementalDbPath,
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
        JUSTFORWARD_JWT_SECRET_PATH: path.join(directory, "jwt.secret"),
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy v0.0.2 backups with retired rule_groups tables import cleanly and startup drops retired rule_groups tables once", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-retired-rule-groups-"));
  const dbPath = path.join(directory, "legacy-upgrade.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const db = await import(url("server/db.ts"));
    const migration = await import(url("server/migration.ts"));

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await runtime.executeRaw('CREATE TABLE "rule_groups" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "userId" INTEGER NOT NULL, "name" TEXT NOT NULL)');
      await runtime.executeRaw('CREATE TABLE "rule_group_members" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "userId" INTEGER NOT NULL, "ruleId" INTEGER NOT NULL, "groupId" INTEGER NOT NULL)');
      await runtime.executeRaw('INSERT INTO "rule_groups" ("id", "userId", "name") VALUES (1, 1, \'Legacy Group\')');
      await runtime.executeRaw('INSERT INTO "rule_group_members" ("userId", "ruleId", "groupId") VALUES (1, 10, 1)');
      await runtime.closeDatabase();

      // Startup initDatabase() runs dropRetiredRuleGroupTablesOnce() and records marker.
      const initResult = await db.initDatabase();
      assert.equal(initResult.ready, true);
      const remainingTables = await runtime.queryRaw(
        'SELECT "name" FROM sqlite_master WHERE "type" = ? AND "name" IN (?, ?)',
        ["table", "rule_groups", "rule_group_members"],
      );
      assert.deepEqual(remainingTables, [], "retired rule_groups tables must be dropped on startup");
      assert.ok(await db.getSetting("drop-retired-rule-groups-v1"), "drop-retired-rule-groups-v1 marker must be recorded");

      // Importing a v0.0.2 snapshot containing rule_groups & rule_group_members succeeds cleanly and ignores them.
      const now = Math.floor(Date.now() / 1000);
      const legacySnapshot = {
        version: 1,
        exportedAt: now * 1000,
        tables: {
          users: [{ id: 10, username: "legacyadmin", password: "hash-value", role: "admin", accountEnabled: 1 }],
          hosts: [{ id: 10, name: "legacy-host", ip: "198.51.100.50", userId: 10, agentToken: "legacy-tok-50" }],
          forward_rules: [{ id: 10, hostId: 10, name: "legacy-rule", forwardType: "iptables", protocol: "tcp", sourcePort: 15555, targetIp: "203.0.113.50", targetPort: 80, userId: 10, isEnabled: 1 }],
          rule_groups: [{ id: 99, userId: 10, name: "v0.0.2 group", sortOrder: 0, createdAt: now }],
          rule_group_members: [{ id: 199, userId: 10, ruleId: 10, groupId: 99 }],
        },
      };
      const importResult = await migration.importMigrationSnapshot(legacySnapshot);
      assert.equal(importResult.partial, false, "legacy snapshot import must not report partial failure");
      assert.equal(importResult.inserted.forward_rules, 1);
      assert.equal(importResult.skipped.rule_groups || 0, 0);
      assert.equal(importResult.skipped.rule_group_members || 0, 0);
      const postImportTables = await runtime.queryRaw(
        'SELECT "name" FROM sqlite_master WHERE "type" = ? AND "name" IN (?, ?)',
        ["table", "rule_groups", "rule_group_members"],
      );
      assert.deepEqual(postImportTables, [], "importing legacy snapshot must not recreate retired rule_groups tables");
    } finally {
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        SQLITE_PATH: dbPath,
        DATABASE_CONFIG_PATH: path.join(directory, "database.json"),
        JUSTFORWARD_TEST_DB: dbPath,
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
        JUSTFORWARD_JWT_SECRET_PATH: path.join(directory, "jwt.secret"),
        JUSTFORWARD_DEV_PANEL: "0",
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
