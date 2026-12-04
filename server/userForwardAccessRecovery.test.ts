import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("forward access recovery restores only rules paused by eligibility", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-access-recovery-"));
  const databasePath = path.join(directory, "access-recovery.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const users = await import(moduleUrl("server/repositories/userRepository.ts"));
    const recovery = await import(moduleUrl("server/repositories/userForwardAccessRecovery.ts"));
    const groups = await import(moduleUrl("server/repositories/forwardGroupRepository.ts"));
    const tunnels = await import(moduleUrl("server/repositories/tunnelRepository.ts"));
    const locks = await import(moduleUrl("server/keyedTaskLock.ts"));
    const q = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => runtime.executeRaw(
      "INSERT INTO " + q(table) + " (" + columns.map(q).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
      values,
    );
    const rule = async (id) => (await runtime.queryRaw(
      'SELECT "isEnabled", "isRunning", "pendingDelete", "disabledByUser", "disabledByTunnel", "disabledByGroup", "protocolBlockReason" FROM "forward_rules" WHERE "id" = ?',
      [id],
    ))[0];
    const bool = (value) => value === true || value === 1 || value === "1";

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await insert("users", ["id", "username", "password", "role", "canAddRules", "allowJustForwardTunnel", "accountEnabled"], [1, "member", "x", "user", 1, 1, 1]);
      for (const [id, name, ip] of [[1, "direct", "198.51.100.1"], [2, "group-a", "198.51.100.2"], [3, "group-b", "198.51.100.3"], [4, "exit", "198.51.100.4"]]) {
        await insert("hosts", ["id", "name", "ip", "userId", "portRangeStart", "portRangeEnd"], [id, name, ip, 1, 10000, 20000]);
      }
      await insert("forward_groups", ["id", "name", "groupType", "groupMode", "targetIp", "userId", "isEnabled"], [20, "enabled-group", "host", "port", "203.0.113.20", 1, 1]);
      await insert("forward_groups", ["id", "name", "groupType", "groupMode", "targetIp", "userId", "isEnabled"], [21, "disabled-group", "host", "port", "203.0.113.21", 1, 0]);
      await insert("forward_groups", ["id", "name", "groupType", "groupMode", "targetIp", "userId", "isEnabled"], [22, "tunnel-entry-group", "host", "entry", "203.0.113.22", 1, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "isEnabled"], [200, 20, "host", 2, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "isEnabled"], [210, 21, "host", 3, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "isEnabled"], [220, 22, "host", 2, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "isEnabled"], [221, 22, "host", 3, 1]);
      await insert("tunnels", ["id", "name", "entryHostId", "exitHostId", "mode", "listenPort", "userId", "isEnabled"], [30, "disabled-tunnel", 1, 4, "tls", 19000, 1, 0]);
      await insert("tunnels", ["id", "name", "entryHostId", "exitHostId", "entryGroupId", "mode", "listenPort", "userId", "isEnabled"], [31, "multi-entry-tunnel", 1, 4, 22, "tls", 19001, 1, 1]);

      const directColumns = ["id", "hostId", "name", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning", "disabledByUser", "disabledByTunnel", "protocolBlockReason", "pendingDelete"];
      await insert("forward_rules", directColumns, [100, 1, "previously-running", "iptables", "tcp", 11000, "203.0.113.1", 80, 1, 1, 1, 0, 0, null, 0]);
      await insert("forward_rules", directColumns, [101, 1, "manually-off", "iptables", "tcp", 11001, "203.0.113.2", 80, 1, 0, 0, 0, 0, null, 0]);
      await insert("forward_rules", directColumns, [102, 1, "pending-delete", "iptables", "tcp", 11002, "203.0.113.3", 80, 1, 0, 0, 1, 0, null, 1]);
      await insert("forward_rules", directColumns, [103, 1, "tunnel-blocked", "iptables", "tcp", 11003, "203.0.113.4", 80, 1, 0, 0, 1, 1, null, 0]);
      await insert("forward_rules", directColumns, [104, 1, "protocol-blocked", "iptables", "tcp", 11004, "203.0.113.5", 80, 1, 0, 0, 1, 0, "blocked by agent", 0]);
      await insert("forward_rules", ["id", "hostId", "name", "forwardType", "protocol", "tunnelId", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "disabledByUser"], [109, 1, "disabled-tunnel-rule", "gost", "tcp", 30, 11009, "203.0.113.9", 80, 1, 0, 1]);
      await insert("forward_rules", ["id", "hostId", "name", "forwardType", "protocol", "tunnelId", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "disabledByUser"], [110, 1, "multi-entry-tunnel-rule", "gost", "tcp", 31, 11010, "203.0.113.10", 80, 1, 1, 0]);

      const groupedColumns = ["id", "hostId", "name", "forwardType", "protocol", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning", "disabledByUser"];
      await insert("forward_rules", groupedColumns, [105, 2, "enabled-template", "iptables", "tcp", 20, null, null, 1, 11105, "203.0.113.6", 80, 1, 0, 0, 1]);
      await insert("forward_rules", groupedColumns, [106, 2, "enabled-child", "iptables", "tcp", 20, 105, 200, 0, 11105, "203.0.113.6", 80, 1, 0, 0, 1]);
      await insert("forward_rules", groupedColumns, [107, 3, "disabled-template", "iptables", "tcp", 21, null, null, 1, 11107, "203.0.113.7", 80, 1, 0, 0, 1]);
      await insert("forward_rules", groupedColumns, [108, 3, "disabled-child", "iptables", "tcp", 21, 107, 210, 0, 11107, "203.0.113.7", 80, 1, 0, 0, 1]);
      await insert("forward_rules", groupedColumns, [114, 2, "tunnel-blocked-child-template", "iptables", "tcp", 20, null, null, 1, 11114, "203.0.113.14", 80, 1, 0, 0, 1]);
      await insert("forward_rules", [...groupedColumns, "disabledByTunnel"], [115, 2, "tunnel-blocked-child", "iptables", "tcp", 20, 114, 200, 0, 11114, "203.0.113.14", 80, 1, 0, 0, 1, 1]);

      await users.disableAllUserRules(1);
      assert.equal(bool((await rule(100)).disabledByUser), true);
      assert.equal(bool((await rule(101)).disabledByUser), false, "a manually disabled rule must not become recoverable");
      assert.equal(bool((await rule(102)).disabledByUser), true, "pending deletes must remain untouched");

      const restored = await recovery.restoreUserForwardRulesAfterAccessRecovery(1);
      assert.ok(restored.clearedRuleIds.includes(100));
      assert.equal(bool((await rule(100)).isEnabled), true);
      assert.equal(bool((await rule(101)).isEnabled), false);
      assert.equal(bool((await rule(101)).disabledByUser), false);
      assert.equal(bool((await rule(102)).disabledByUser), true);
      assert.equal(bool((await rule(103)).isEnabled), false);
      assert.equal(bool((await rule(103)).disabledByUser), false);
      assert.equal(bool((await rule(103)).disabledByTunnel), true);
      assert.equal(bool((await rule(104)).isEnabled), false);
      assert.equal((await rule(104)).protocolBlockReason, "blocked by agent");
      assert.equal(bool((await rule(105)).isEnabled), true);
      assert.equal(bool((await rule(106)).isEnabled), true, "managed children follow the restored template");
      assert.equal(bool((await rule(107)).isEnabled), false);
      assert.equal(bool((await rule(108)).isEnabled), false, "a disabled group must keep its child stopped");
      assert.equal(bool((await rule(107)).disabledByGroup), true, "the group recovery path must retain ownership of the blocker");
      assert.equal(bool((await rule(114)).isEnabled), true);
      assert.equal(bool((await rule(115)).isEnabled), false, "group sync must not clear a generated child's tunnel blocker");
      assert.equal(bool((await rule(115)).disabledByTunnel), true);
      assert.equal(bool((await rule(109)).isEnabled), false, "a disabled tunnel must keep its rule stopped");
      assert.equal(bool((await rule(109)).disabledByTunnel), true, "the tunnel recovery path must retain ownership of the blocker");
      assert.equal(bool((await rule(110)).isEnabled), true);
      assert.deepEqual(
        [1, 2, 3, 4].filter((hostId) => restored.refreshedHostIds.includes(hostId)),
        [1, 2, 3, 4],
        "multi-entry tunnel recovery must refresh every enabled endpoint Agent",
      );

      await groups.setForwardGroupEnabled(21, true);
      assert.equal(bool((await rule(107)).isEnabled), true);
      assert.equal(bool((await rule(108)).isEnabled), true, "enabling the group later must finish restoring its child");
      await tunnels.updateTunnel(30, { isEnabled: true });
      await tunnels.restoreForwardRulesByTunnel(30);
      assert.equal(bool((await rule(109)).isEnabled), true, "enabling the tunnel later must finish restoring its direct rule");

      await runtime.executeRaw('UPDATE "forward_rules" SET "isEnabled" = 0, "disabledByUser" = 1 WHERE "id" = 100');
      await runtime.withDatabaseTransaction(async () => {
        await recovery.scheduleUserForwardRulesAfterAccessRecovery(1);
        assert.equal(bool((await rule(100)).isEnabled), false, "restore must wait for the surrounding transaction to commit");
      });
      assert.equal(bool((await rule(100)).isEnabled), true);

      await runtime.executeRaw('UPDATE "forward_rules" SET "isEnabled" = 0, "disabledByUser" = 1 WHERE "id" = 100');
      const billingLock = locks.trafficBillingUserLockKey(1);
      await locks.withKeyedTaskLock(billingLock, async () => {
        await runtime.withDatabaseTransaction(async () => {
          await recovery.scheduleUserForwardRulesAfterAccessRecovery(1);
        });
        assert.equal(bool((await rule(100)).isEnabled), false, "restore queued by a billing transaction must not deadlock its lock holder");
      });
      await locks.withKeyedTaskLock(billingLock, async () => undefined);
      assert.equal(bool((await rule(100)).isEnabled), true, "restore must run immediately after the billing lock is released");

      await runtime.executeRaw('UPDATE "forward_rules" SET "isEnabled" = 0, "disabledByUser" = 1 WHERE "id" = 100');
      await runtime.executeRaw('UPDATE "users" SET "accountEnabled" = 0 WHERE "id" = 1');
      await recovery.restoreUserForwardRulesAfterAccessRecovery(1);
      assert.equal(bool((await rule(100)).disabledByUser), true, "a disabled account cannot restore rules");
      await runtime.executeRaw('UPDATE "users" SET "accountEnabled" = 1, "forwardAccessPauseReason" = ? WHERE "id" = 1', ["manual"]);
      await recovery.restoreUserForwardRulesAfterAccessRecovery(1);
      assert.equal(bool((await rule(100)).disabledByUser), true, "a manual access pause cannot restore rules");
    } finally {
      await runtime.closeDatabase().catch(() => undefined);
    }
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("users.updateTrafficSettings immediately refreshes Agents when user loses forward eligibility", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-traffic-eligibility-refresh-"));
  const databasePath = path.join(directory, "eligibility-refresh.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const agentEvents = await import(moduleUrl("server/agentEvents.ts"));
    const locks = await import(moduleUrl("server/keyedTaskLock.ts"));
    const { usersRouter } = await import(moduleUrl("server/routers/users.ts"));

    const bool = (value) => value === true || value === 1 || value === "1";

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw(
        'INSERT INTO "users" ("id", "username", "password", "role", "accountEnabled", "canAddRules", "manualCanAddRules", "trafficUsed", "trafficLimit", "manualTrafficLimit") VALUES (99, \'admin\', \'x\', \'admin\', 1, 1, 1, 0, 0, 0), (1, \'member\', \'x\', \'user\', 1, 1, 1, 5000, 10000, 10000)',
      );
      for (const [id, name, ip] of [[1, "direct", "198.51.100.1"], [2, "entry-b", "198.51.100.2"], [3, "exit", "198.51.100.3"]]) {
        await runtime.executeRaw(
          'INSERT INTO "hosts" ("id", "name", "ip", "userId", "portRangeStart", "portRangeEnd") VALUES (?, ?, ?, 99, 10000, 20000)',
          [id, name, ip],
        );
      }
      await runtime.executeRaw(
        'INSERT INTO "forward_groups" ("id", "name", "groupType", "groupMode", "targetIp", "userId", "isEnabled") VALUES (22, \'entry-grp\', \'host\', \'entry\', \'0.0.0.0\', 99, 1)',
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_group_members" ("id", "groupId", "memberType", "hostId", "isEnabled") VALUES (220, 22, \'host\', 1, 1), (221, 22, \'host\', 2, 1)',
      );
      await runtime.executeRaw(
        'INSERT INTO "tunnels" ("id", "name", "entryHostId", "exitHostId", "entryGroupId", "mode", "listenPort", "userId", "isEnabled", "isRunning") VALUES (31, \'tun\', 1, 3, 22, \'tls\', 19001, 99, 1, 1)',
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id", "hostId", "name", "forwardType", "protocol", "tunnelId", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning", "disabledByUser", "pendingDelete") VALUES (100, 1, \'tun-rule\', \'gost\', \'tcp\', 31, 12000, \'203.0.113.10\', 443, 1, 1, 1, 0, 0)',
      );

      const refreshed = [];
      const handles = [1, 2, 3].map((hid) =>
        agentEvents.registerAgentEventClient(hid, "tok-" + hid, {
          writableEnded: false,
          write() {
            refreshed.push(hid);
            return true;
          },
          end() {},
        }),
      );

      const adminCaller = usersRouter.createCaller({
        req: { headers: {} },
        res: { clearCookie() {} },
        user: { id: 99, username: "admin", role: "admin", accountEnabled: true },
        authSession: null,
        authFailureReason: null,
      });

      // 1. Lowering trafficLimit <= trafficUsed disables rules and immediately pushes Agent refreshes
      refreshed.length = 0;
      await adminCaller.updateTrafficSettings({ userId: 1, trafficLimit: 4000 });
      assert.deepEqual(refreshed.sort((a, b) => a - b), [1, 2, 3]);
      let ruleRow = (await runtime.queryRaw('SELECT "isEnabled", "isRunning", "disabledByUser" FROM "forward_rules" WHERE "id" = 100'))[0];
      assert.equal(bool(ruleRow.isEnabled), false);
      assert.equal(bool(ruleRow.isRunning), true, "keep isRunning=true so heartbeat emits explicit op=remove");
      assert.equal(bool(ruleRow.disabledByUser), true);

      // Restore quota -> recovers once queued recovery drains user entitlement lock
      const userLock = locks.trafficBillingUserLockKey(1);
      await adminCaller.updateTrafficSettings({ userId: 1, trafficLimit: 20000 });
      await locks.withKeyedTaskLock(userLock, async () => undefined);
      ruleRow = (await runtime.queryRaw('SELECT "isEnabled", "disabledByUser" FROM "forward_rules" WHERE "id" = 100'))[0];
      assert.equal(bool(ruleRow.isEnabled), true);
      assert.equal(bool(ruleRow.disabledByUser), false);
      await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning" = 1 WHERE "id" = 100');

      // 2. Setting past expiresAt disables rules and immediately pushes Agent refreshes
      refreshed.length = 0;
      await adminCaller.updateTrafficSettings({ userId: 1, expiresAt: new Date(Date.now() - 120_000).toISOString() });
      assert.deepEqual(refreshed.sort((a, b) => a - b), [1, 2, 3]);
      ruleRow = (await runtime.queryRaw('SELECT "isEnabled", "disabledByUser" FROM "forward_rules" WHERE "id" = 100'))[0];
      assert.equal(bool(ruleRow.isEnabled), false);
      assert.equal(bool(ruleRow.disabledByUser), true);

      // Renew -> recovers
      await adminCaller.updateTrafficSettings({ userId: 1, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
      await locks.withKeyedTaskLock(userLock, async () => undefined);
      ruleRow = (await runtime.queryRaw('SELECT "isEnabled", "disabledByUser" FROM "forward_rules" WHERE "id" = 100'))[0];
      assert.equal(bool(ruleRow.isEnabled), true);
      await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning" = 1 WHERE "id" = 100');

      // 3. Setting canAddRules=false disables rules and immediately pushes Agent refreshes
      refreshed.length = 0;
      await adminCaller.updateTrafficSettings({ userId: 1, canAddRules: false });
      assert.deepEqual(refreshed.sort((a, b) => a - b), [1, 2, 3]);
      ruleRow = (await runtime.queryRaw('SELECT "isEnabled", "disabledByUser" FROM "forward_rules" WHERE "id" = 100'))[0];
      assert.equal(bool(ruleRow.isEnabled), false);

      handles.forEach((h) => h.close());
    } finally {
      await runtime.closeDatabase().catch(() => undefined);
    }
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        JUSTFORWARD_TEST_DB: databasePath,
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
        JUSTFORWARD_JWT_SECRET_PATH: path.join(directory, "jwt.secret"),
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
