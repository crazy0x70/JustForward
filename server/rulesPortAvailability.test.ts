import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("forward-group port checks cover every entry and exclude the edited template children", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-rule-port-check-"));
  const databasePath = path.join(directory, "port-check.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const { rulesRouter } = await import(moduleUrl("server/routers/rules.ts"));
    const q = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => {
      await runtime.executeRaw(
        "INSERT INTO " + q(table) + " (" + columns.map(q).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
        values,
      );
    };

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);
      await insert("hosts", ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [1, "entry", "198.51.100.10", "198.51.100.10", 1, 1, now, 17000, 18000]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [2, "tunnel-exit", "198.51.100.11", "198.51.100.11", 1, 1, now, 17650, 17650]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [3, "overlapping-entry-exit", "198.51.100.12", "198.51.100.12", 1, 1, now, 17800, 17800]);
      await insert("forward_groups", [
        "id", "name", "groupType", "groupMode", "domain", "recordType", "targetIp",
        "userId", "isEnabled", "activeMemberId", "failoverSeconds", "recoverSeconds", "autoFailback",
      ], [10, "saved-forward", "host", "port", "", "A", "0.0.0.0", 1, 1, null, 60, 120, 1]);
      await insert("forward_groups", [
        "id", "name", "groupType", "groupMode", "domain", "recordType", "targetIp",
        "userId", "isEnabled", "activeMemberId", "failoverSeconds", "recoverSeconds", "autoFailback",
      ], [11, "private-forward", "host", "port", "", "A", "0.0.0.0", 1, 1, null, 60, 120, 1]);
      await insert("forward_groups", [
        "id", "name", "groupType", "groupMode", "domain", "recordType", "targetIp",
        "userId", "isEnabled", "activeMemberId", "failoverSeconds", "recoverSeconds", "autoFailback",
      ], [12, "tunnel-port-conflict", "host", "port", "", "A", "0.0.0.0", 1, 1, null, 60, 120, 1]);
      await insert("forward_groups", [
        "id", "name", "groupType", "groupMode", "domain", "recordType", "targetIp",
        "userId", "isEnabled", "activeMemberId", "failoverSeconds", "recoverSeconds", "autoFailback",
      ], [13, "rule-exit-port-conflict", "host", "port", "", "A", "0.0.0.0", 1, 1, null, 60, 120, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [101, 10, "host", 1, 0, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [121, 12, "host", 2, 0, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [1310, 13, "host", 3, 0, 1]);
      await insert("tunnels", ["id", "name", "entryHostId", "exitHostId", "listenPort", "userId"], [200, "occupied-listener", 1, 2, 17650, 1]);
      await insert("tunnels", ["id", "name", "entryHostId", "exitHostId", "listenPort", "userId", "mode"], [201, "child-exit", 1, 3, 17800, 1, "tls"]);
      await insert("forward_rules", [
        "id", "hostId", "name", "forwardType", "protocol", "forwardGroupId", "isForwardGroupTemplate",
        "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning",
      ], [100, 1, "template", "iptables", "tcp", 10, 1, 17500, "203.0.113.10", 80, 1, 1, 0]);
      await insert("forward_rules", [
        "id", "hostId", "name", "forwardType", "protocol", "forwardGroupId", "forwardGroupRuleId",
        "forwardGroupMemberId", "isForwardGroupTemplate", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning",
      ], [101, 1, "child", "iptables", "tcp", 10, 100, 101, 0, 17500, "203.0.113.10", 80, 1, 1, 0]);
      await insert("forward_rules", [
        "id", "hostId", "name", "forwardType", "protocol", "forwardGroupId", "isForwardGroupTemplate",
        "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning",
      ], [130, 1, "tunnel-template", "gost", "tcp", 10, 1, 17400, "203.0.113.20", 443, 1, 1, 0]);
      await insert("forward_rules", [
        "id", "hostId", "name", "forwardType", "protocol", "tunnelId", "tunnelExitPort", "forwardGroupId", "forwardGroupRuleId",
        "forwardGroupMemberId", "isForwardGroupTemplate", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning",
      ], [131, 1, "tunnel-child", "gost", "tcp", 201, 17700, 10, 130, 101, 0, 17400, "203.0.113.20", 443, 1, 1, 0]);

      const caller = rulesRouter.createCaller({
        req: { headers: {} },
        res: { clearCookie() {} },
        user: { id: 1, username: "admin", role: "admin", accountEnabled: true },
        authSession: null,
        authFailureReason: null,
      });
      assert.deepEqual(
        await caller.checkPort({ forwardGroupId: 10, sourcePort: 17500, protocol: "tcp" }),
        { used: true, reason: "Entry agent port 17500 is already used" },
      );
      assert.deepEqual(
        await caller.checkPort({ forwardGroupId: 10, sourcePort: 17500, protocol: "udp" }),
        { used: true, reason: "Entry agent port 17500 is already used" },
      );
      assert.deepEqual(
        await caller.checkPort({ forwardGroupId: 10, sourcePort: 17501, protocol: "tcp" }),
        { used: false },
      );
      assert.deepEqual(
        await caller.checkPort({ forwardGroupId: 10, sourcePort: 17500, excludeRuleId: 100, protocol: "tcp" }),
        { used: false },
      );
      assert.deepEqual(
        await caller.checkPort({ forwardGroupId: 10, sourcePort: 16000, protocol: "tcp" }),
        { used: true, reason: "入口端口必须在允许范围内：17000-18000" },
      );
      assert.deepEqual(
        await caller.checkPort({ forwardGroupId: 12, sourcePort: 17650, protocol: "tcp" }),
        { used: true, reason: "Entry agent port 17650 is already used" },
      );
      await assert.rejects(
        () => caller.randomPort({ forwardGroupId: 12, protocol: "tcp" }),
        /入口端口区间内已无可用端口/,
      );
      assert.deepEqual(
        await caller.checkPort({ forwardGroupId: 13, sourcePort: 17800, excludeRuleId: 130, protocol: "tcp" }),
        { used: true, reason: "Entry agent port 17800 is already used" },
      );
      await assert.rejects(
        () => caller.randomPort({ forwardGroupId: 13, excludeRuleId: 130, protocol: "tcp" }),
        /入口端口区间内已无可用端口/,
      );

      await insert("user_forward_group_permissions", ["userId", "forwardGroupId"], [2, 10]);
      const userCaller = rulesRouter.createCaller({
        req: { headers: {} },
        res: { clearCookie() {} },
        user: { id: 2, username: "viewer", role: "user", accountEnabled: true },
        authSession: null,
        authFailureReason: null,
      });
      assert.deepEqual(
        await userCaller.checkPort({ forwardGroupId: 10, sourcePort: 17501, protocol: "tcp" }),
        { used: false },
      );
      assert.deepEqual(
        await userCaller.effectivePortPolicy({ forwardGroupId: 10 }),
        { rangeText: "17000-18000" },
      );
      await assert.rejects(
        () => userCaller.checkPort({ forwardGroupId: 11, sourcePort: 17501, protocol: "tcp" }),
        /无权使用该端口转发/,
      );
      await runtime.executeRaw('UPDATE "hosts" SET "portRangeStart" = ?, "portRangeEnd" = ? WHERE "id" = ?', [17500, 17500, 1]);
      assert.deepEqual(
        await caller.randomPort({ hostId: 1, excludeRuleId: 100, protocol: "tcp" }),
        { port: 17500 },
      );
      assert.deepEqual(
        await caller.randomPort({ forwardGroupId: 10, excludeRuleId: 100, protocol: "tcp" }),
        { port: 17500 },
      );
      await assert.rejects(
        () => caller.randomPort({ forwardGroupId: 10, protocol: "udp" }),
        /入口端口区间内已无可用端口/,
      );
    } finally {
      await runtime.closeDatabase();
    }
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
    encoding: "utf8",
    timeout: 60_000,
  });
  fs.rmSync(directory, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("direct-host and port-forward create, lookup, tool preflight, and concurrent updates enforce host port ranges", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-rule-port-enable-"));
  const databasePath = path.join(directory, "port-enable.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const { rulesRouter } = await import(moduleUrl("server/routers/rules.ts"));
    const q = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => {
      await runtime.executeRaw(
        "INSERT INTO " + q(table) + " (" + columns.map(q).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
        values,
      );
    };
    const callerContext = (user) => ({
      req: { headers: {} },
      res: { clearCookie() {} },
      user,
      authSession: null,
      authFailureReason: null,
    });

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await insert("users", ["id", "username", "password", "role", "canAddRules", "manualCanAddRules"], [1, "admin", "x", "admin", 1, 1]);
      await insert("users", ["id", "username", "password", "role", "canAddRules", "manualCanAddRules"], [2, "limited", "x", "user", 1, 1]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [1, "entry", "198.51.100.10", "198.51.100.10", 1, 1, Math.floor(Date.now() / 1000), 17000, 18000]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [2, "limited-entry", "198.51.100.11", "198.51.100.11", 2, 1, Math.floor(Date.now() / 1000), 17000, 18000]);
      await insert("user_host_permissions", ["userId", "hostId"], [2, 2]);
      await insert("forward_groups", ["id", "name", "groupType", "groupMode", "domain", "targetIp", "userId", "isEnabled"], [10, "limited-group", "host", "port", "", "0.0.0.0", 2, 1]);
      await insert("forward_groups", ["id", "name", "groupType", "groupMode", "domain", "targetIp", "userId", "isEnabled"], [11, "second-limited-group", "host", "port", "", "0.0.0.0", 2, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [101, 10, "host", 1, 0, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [111, 11, "host", 1, 0, 1]);
      await insert("user_forward_group_permissions", ["userId", "forwardGroupId"], [2, 10]);
      await insert("user_forward_group_permissions", ["userId", "forwardGroupId"], [2, 11]);

      const limitedUser = { id: 2, username: "limited", role: "user", accountEnabled: true };
      const limitedCaller = rulesRouter.createCaller(callerContext(limitedUser));

      assert.deepEqual(
        await limitedCaller.checkPort({ hostId: 2, sourcePort: 16999, protocol: "tcp" }),
        { used: true, reason: "端口必须在允许范围内：17000-18000" },
      );
      assert.deepEqual(
        await limitedCaller.checkPort({ hostId: 2, sourcePort: 17500, protocol: "tcp" }),
        { used: false },
      );
      assert.deepEqual(
        await limitedCaller.effectivePortPolicy({ hostId: 2 }),
        { rangeText: "17000-18000" },
      );
      const randomPort = await limitedCaller.randomPort({ hostId: 2, protocol: "tcp" });
      assert.ok(randomPort.port >= 17000 && randomPort.port <= 18000, "random port escaped host range: " + randomPort.port);

      // A missing runtime is a configuration problem, not an occupied port.
      await runtime.executeRaw('UPDATE "hosts" SET "portRangeStart" = ?, "portRangeEnd" = ? WHERE "id" = ?', [10000, 10019, 1]);
      const { updateAgentToolInventory } = await import(moduleUrl("server/agentToolInventory.ts"));
      updateAgentToolInventory(1, { realm: false }, Date.now());
      await runtime.executeRaw('UPDATE "forward_groups" SET "forwardType" = ? WHERE "id" = ?', ["realm", 10]);
      assert.deepEqual(await limitedCaller.effectivePortPolicy({ forwardGroupId: 10 }), { rangeText: "10000-10019" });
      for (let i = 0; i < 20; i++) {
        const allocated = await limitedCaller.randomPort({ forwardGroupId: 10, protocol: "tcp" });
        assert.ok(allocated.port >= 10000 && allocated.port <= 10019);
        assert.deepEqual(await limitedCaller.checkPort({ forwardGroupId: 10, sourcePort: allocated.port, protocol: "tcp" }), {
          used: false,
          configurationError: "所选入口缺少转发工具 realm：entry",
        });
      }
      updateAgentToolInventory(1, { realm: true }, Date.now());
      const availablePort = await limitedCaller.randomPort({ forwardGroupId: 10, protocol: "tcp" });
      assert.deepEqual(await limitedCaller.checkPort({ forwardGroupId: 10, sourcePort: availablePort.port, protocol: "tcp" }), { used: false });
      updateAgentToolInventory(1, { realm: false }, Date.now());
      await assert.rejects(() => limitedCaller.create({ forwardGroupId: 10, name: "missing-runtime", forwardType: "realm", protocol: "tcp", sourcePort: availablePort.port, targetIp: "1.1.1.1", targetPort: 8080, isEnabled: true }), /缺少转发工具 realm/);
      await insert("forward_rules", ["id", "hostId", "name", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning"], [999, 1, "occupied-with-missing-tool", "iptables", "tcp", availablePort.port, "1.1.1.1", 8080, 1, 1, 0]);
      assert.deepEqual(await limitedCaller.checkPort({ forwardGroupId: 10, sourcePort: availablePort.port, protocol: "tcp" }), { used: true, reason: "Entry agent port " + availablePort.port + " is already used" });
      await runtime.executeRaw('DELETE FROM "forward_rules" WHERE "id" = ?', [999]);
      await runtime.executeRaw('UPDATE "forward_groups" SET "forwardType" = ? WHERE "id" = ?', ["iptables", 10]);
      await runtime.executeRaw('UPDATE "hosts" SET "portRangeStart" = ?, "portRangeEnd" = ? WHERE "id" = ?', [17000, 18000, 1]);

      const directRule = {
        hostId: 2,
        name: "limited-direct-rule",
        forwardType: "iptables",
        protocol: "tcp",
        sourcePort: 16999,
        targetIp: "1.1.1.1",
        targetPort: 8080,
        isEnabled: true,
      };
      await assert.rejects(
        () => limitedCaller.create(directRule),
        /源端口必须在允许范围内：17000-18000/,
      );
      const created = await limitedCaller.create({ ...directRule, name: "limited-direct-rule-in-range", sourcePort: 17500 });
      assert.equal(created.sourcePort, 17500);
      assert.ok(Number(created.id) > 0);
      assert.deepEqual(
        await runtime.queryRaw('SELECT "hostId", "sourcePort", "userId" FROM "forward_rules" WHERE "id" = ?', [created.id]),
        [{ hostId: 2, sourcePort: 17500, userId: 2 }],
      );

      const groupImportBase = {
        forwardGroupId: 10,
        name: "random-group-import",
        forwardType: "iptables",
        protocol: "tcp",
        sourcePort: 0,
        targetIp: "1.1.1.1",
        targetPort: 50010,
        isEnabled: true,
      };
      const originalRandom = Math.random;
      Math.random = () => 0;
      let importedOne;
      let importedTwo;
      try {
        [importedOne, importedTwo] = await Promise.all([
          limitedCaller.create(groupImportBase),
          limitedCaller.create({ ...groupImportBase, forwardGroupId: 11, name: "random-group-import-2", targetIp: "8.8.8.8" }),
        ]);
      } finally {
        Math.random = originalRandom;
      }
      assert.ok(importedOne.sourcePort >= 17000 && importedOne.sourcePort <= 18000, "first random group port escaped host range");
      assert.ok(importedTwo.sourcePort >= 17000 && importedTwo.sourcePort <= 18000, "second random group port escaped host range");
      assert.notEqual(importedOne.sourcePort, importedTwo.sourcePort, "rules sharing a target port must receive distinct listener ports");

      Math.random = () => 0;
      try {
        await Promise.all([
          limitedCaller.update({ id: importedOne.id, sourcePort: 0 }),
          limitedCaller.update({ id: importedTwo.id, sourcePort: 0 }),
        ]);
      } finally {
        Math.random = originalRandom;
      }
      const reassigned = await runtime.queryRaw(
        'SELECT "sourcePort" FROM "forward_rules" WHERE "id" IN (?, ?) ORDER BY "id"',
        [importedOne.id, importedTwo.id],
      );
      assert.equal(reassigned.length, 2);
      assert.notEqual(reassigned[0].sourcePort, reassigned[1].sourcePort, "concurrent updates must reserve distinct listener ports");
      assert.ok(reassigned.every((row) => Number(row.sourcePort) >= 17000 && Number(row.sourcePort) <= 18000));
    } finally {
      await runtime.closeDatabase();
    }
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
    encoding: "utf8",
    timeout: 60_000,
  });
  fs.rmSync(directory, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("multi-entry randomPort/sourcePort=0, reserveLocalTunnelExitPort, linkSpeedPlan hops, and lookingGlass iperf3Start enforce port ranges", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-global-port-ranges-"));
  const databasePath = path.join(directory, "global-port-ranges.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const { rulesRouter } = await import(moduleUrl("server/routers/rules.ts"));
    const { lookingGlassRouter } = await import(moduleUrl("server/routers/lookingGlass.ts"));
    const { completeIperf3AgentTask } = await import(moduleUrl("server/iperf3AgentTasks.ts"));
    const db = await import(moduleUrl("server/db.ts"));
    const { reserveLocalTunnelExitPort } = await import(moduleUrl("server/repositories/tunnelRepository.ts"));
    const { buildLinkSpeedPlan } = await import(moduleUrl("server/linkSpeedPlan.ts"));
    const { releaseHostPortReservations } = await import(moduleUrl("server/portReservations.ts"));
    const q = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => {
      await runtime.executeRaw(
        "INSERT INTO " + q(table) + " (" + columns.map(q).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
        values,
      );
    };

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);
      await insert("users", ["id", "username", "password", "role", "accountEnabled", "canAddRules", "manualCanAddRules"], [1, "admin", "x", "admin", 1, 1, 1]);
      // Host 1: unrestricted; Host 2: narrow 22600-22604; Host 3 (exit): narrow 31000-31005
      await insert("hosts", ["id", "name", "ip", "ipv4", "agentToken", "userId", "isOnline", "lastHeartbeat"], [1, "entry-wide", "198.51.100.1", "198.51.100.1", "tok-1", 1, 1, now]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "agentToken", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [2, "entry-narrow", "198.51.100.2", "198.51.100.2", "tok-2", 1, 1, now, 22600, 22604]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "agentToken", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [3, "exit-narrow", "198.51.100.3", "198.51.100.3", "tok-3", 1, 1, now, 31000, 31005]);

      await insert("forward_groups", ["id", "name", "groupType", "groupMode", "targetIp", "userId", "isEnabled"], [50, "__tunnel_entry_60", "host", "entry", "0.0.0.0", 1, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [501, 50, "host", 1, 0, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [502, 50, "host", 2, 1, 1]);
      await insert("tunnels", ["id", "name", "entryHostId", "entryGroupId", "exitHostId", "mode", "listenPort", "portRangeStart", "portRangeEnd", "userId", "isEnabled"], [60, "asymmetric-multi-entry", 1, 50, 3, "tls", 31000, 22601, 22603, 1, 1]);

      const ctx = {
        req: { headers: {} },
        res: { clearCookie() {} },
        user: { id: 1, username: "admin", role: "admin", accountEnabled: true },
        authSession: null,
        authFailureReason: null,
      };
      const rulesCaller = rulesRouter.createCaller(ctx);
      const lgCaller = lookingGlassRouter.createCaller(ctx);

      // 0. Unified resolveTunnelEntryHostIds exported via db preserves priority order, skips disabled members, and honors fallbackHostId
      assert.deepEqual(await db.resolveTunnelEntryHostIds({ entryHostId: 1, entryGroupId: 50 }), [1, 2]);
      assert.deepEqual(await db.resolveTunnelEntryHostIds({ entryHostId: 0, entryGroupId: null }, 2), [2]);
      await runtime.executeRaw('UPDATE "forward_group_members" SET "isEnabled" = 0 WHERE "id" = ?', [502]);
      assert.deepEqual(await db.resolveTunnelEntryHostIds({ entryHostId: 1, entryGroupId: 50 }), [1]);
      await runtime.executeRaw('UPDATE "forward_group_members" SET "isEnabled" = 1 WHERE "id" = ?', [502]);

      // 1. Multi-entry randomPort within asymmetric narrow range (entry-1 wide, entry-2 22600-22604, tunnel 22601-22603)
      assert.deepEqual(await rulesCaller.effectivePortPolicy({ hostId: 1, tunnelId: 60 }), { rangeText: "22601-22603" });
      for (let i = 0; i < 15; i += 1) {
        const res = await rulesCaller.randomPort({ hostId: 1, tunnelId: 60, protocol: "tcp" });
        assert.ok(res.port >= 22601 && res.port <= 22603, "multi-entry randomPort escaped combined range: " + res.port);
      }

      // 2. Multi-entry sourcePort=0 create & update allocate strictly inside 22601-22603
      const r1 = await rulesCaller.create({
        hostId: 1, tunnelId: 60, name: "multi-auto-1", forwardType: "gost", protocol: "tcp",
        sourcePort: 0, targetIp: "203.0.113.10", targetPort: 443, isEnabled: true,
      });
      const r2 = await rulesCaller.create({
        hostId: 1, tunnelId: 60, name: "multi-auto-2", forwardType: "gost", protocol: "tcp",
        sourcePort: 0, targetIp: "203.0.113.11", targetPort: 443, isEnabled: true,
      });
      assert.ok(r1.sourcePort >= 22601 && r1.sourcePort <= 22603);
      assert.ok(r2.sourcePort >= 22601 && r2.sourcePort <= 22603);
      assert.notEqual(r1.sourcePort, r2.sourcePort);
      await rulesCaller.update({ id: r1.id, sourcePort: 0 });
      const updatedR1 = (await runtime.queryRaw('SELECT "sourcePort" FROM "forward_rules" WHERE "id" = ?', [r1.id]))[0];
      assert.ok(Number(updatedR1.sourcePort) >= 22601 && Number(updatedR1.sourcePort) <= 22603);

      // 3. reserveLocalTunnelExitPort enforces exit host policy and rejects stale out-of-policy currentPort
      const localRes = await reserveLocalTunnelExitPort(3, { id: 99, exitHostId: 3, listenPort: 55555 });
      assert.ok(localRes, "expected exit reservation within host 3 policy");
      assert.ok(localRes.port >= 31000 && localRes.port <= 31005, "reserveLocalTunnelExitPort escaped host policy: " + localRes.port);
      assert.notEqual(localRes.port, 55555);
      localRes.release();

      // 4. buildLinkSpeedPlan allocates exit hop from exit host's own policy (31000-31005), not tunnel entry range (22601-22603)
      const speedPlan = await buildLinkSpeedPlan(
        { id: 60, name: "asymmetric-multi-entry", entryHostId: 1, exitHostId: 3, mode: "tls", listenPort: 31000, portRangeStart: 22601, portRangeEnd: 22603, isEnabled: true },
        "tunnel",
        "tcp",
        "ab".repeat(32),
      );
      try {
        const exitGost = speedPlan.hosts.get(3).find((c) => c.kind === "gost");
        assert.ok(exitGost, "exit hop component expected");
        assert.ok(exitGost.port >= 31000 && exitGost.port <= 31005, "exit hop speed port escaped exit host policy: " + exitGost.port);
      } finally {
        releaseHostPortReservations(speedPlan.reservations);
      }

      // 5. lookingGlass.iperf3Start validates explicit port against host policy & occupancy, and auto-allocates within host policy
      await assert.rejects(
        () => lgCaller.iperf3Start({ hostId: 3, port: 5201 }),
        /iperf3 端口必须在允许范围内：31000-31005/,
      );
      await assert.rejects(
        () => lgCaller.iperf3Start({ hostId: 3, port: 31000 }),
        /已被占用/,
      );
      const started = await lgCaller.iperf3Start({ hostId: 3 });
      assert.ok(started.port >= 31001 && started.port <= 31005, "auto iperf3 port escaped host range or collided with tunnel listenPort: " + started.port);
      completeIperf3AgentTask(3, { taskId: started.taskId, op: "start", port: started.port, status: "stopped", output: "stopped" });
      const explicitStarted = await lgCaller.iperf3Start({ hostId: 3, port: 31002 });
      assert.equal(explicitStarted.port, 31002);
      completeIperf3AgentTask(3, { taskId: explicitStarted.taskId, op: "start", port: 31002, status: "stopped", output: "stopped" });
    } finally {
      await runtime.closeDatabase();
    }
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
    encoding: "utf8",
    timeout: 60_000,
  });
  fs.rmSync(directory, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("register and heartbeat occupiedPorts drive protocol-isolated auto-avoidance, preserve self-owned rule/tunnel updates, and clear on delete/TTL", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-occupied-port-avoidance-"));
  const databasePath = path.join(directory, "occupied-port-avoidance.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import { randomUUID } from "node:crypto";
    import express from "express";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const db = await import(moduleUrl("server/db.ts"));
    const { agentRouter } = await import(moduleUrl("server/agentRoutes.ts"));
    const { encryptPayload, decryptPayload } = await import(moduleUrl("server/agentCrypto.ts"));
    const { rulesRouter } = await import(moduleUrl("server/routers/rules.ts"));
    const { queuedRuleTasks } = await import(moduleUrl("server/routers/rules.tasks.ts"));
    const { createAuthSession } = await import(moduleUrl("server/repositories/sessionRepository.ts"));
    const { tunnelsRouter } = await import(moduleUrl("server/routers/tunnels.ts"));
    const { reserveLocalTunnelExitPort } = await import(moduleUrl("server/repositories/tunnelRepository.ts"));
    const { deleteHostWithImpact } = await import(moduleUrl("server/hostDeletion.ts"));
    const {
      HOST_OCCUPIED_PORTS_TTL_MS,
      MAX_HOST_OCCUPIED_PORTS_PER_PROTOCOL,
      sanitizeOccupiedPortList,
      updateHostOccupiedPorts,
      getHostOccupiedPortsSnapshot,
      getHostExternallyOccupiedPorts,
      isHostPortExternallyOccupied,
      resetHostOccupiedPortsForTest,
    } = await import(moduleUrl("server/hostOccupiedPorts.ts"));

    const q = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => {
      await runtime.executeRaw(
        "INSERT INTO " + q(table) + " (" + columns.map(q).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
        values,
      );
    };

    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use(agentRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const baseUrl = "http://127.0.0.1:" + server.address().port;

    const postAgentEncrypted = async (endpoint, token, payload) => {
      const res = await fetch(baseUrl + endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(encryptPayload(payload, token)),
      });
      const raw = await res.json();
      assert.equal(res.status, 200, JSON.stringify(raw));
      return decryptPayload(raw, token, { validateTimestamp: false });
    };

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      resetHostOccupiedPortsForTest();

      // 0. Sanitization, deduplication, sorting, 8192 cap, and undefined preservation
      const oversized = Array.from({ length: 9000 }, (_, i) => 9000 - i);
      const sanitized = sanitizeOccupiedPortList([-5, 0, "abc", 65536, 443, "80", 443, 22, ...oversized]);
      assert.equal(sanitized.length, MAX_HOST_OCCUPIED_PORTS_PER_PROTOCOL);
      assert.equal(sanitized[0], 1);
      assert.equal(sanitized[21], 22);
      assert.equal(sanitized.at(-1), MAX_HOST_OCCUPIED_PORTS_PER_PROTOCOL);

      updateHostOccupiedPorts(77, { tcp: [8080, 22], udp: [53] }, 1_000_000);
      assert.equal(updateHostOccupiedPorts(77, undefined, 1_000_050), null);
      assert.deepEqual(getHostOccupiedPortsSnapshot(77, 1_000_100), {
        tcp: [22, 8080],
        udp: [53],
        updatedAt: 1_000_000,
      });
      // TTL expiration clears stale entry automatically
      assert.equal(getHostOccupiedPortsSnapshot(77, 1_000_000 + HOST_OCCUPIED_PORTS_TTL_MS), null);
      assert.equal(isHostPortExternallyOccupied(77, 8080, "tcp", 1_000_000 + HOST_OCCUPIED_PORTS_TTL_MS), false);
      resetHostOccupiedPortsForTest();

      const now = Math.floor(Date.now() / 1000);
      await insert("users", ["id", "username", "password", "role", "accountEnabled", "canAddRules", "manualCanAddRules"], [1, "admin", "x", "admin", 1, 1, 1]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "agentToken", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [1, "coexist-entry-a", "198.51.100.21", "198.51.100.21", "agent-tok-1", 1, 1, now, 15000, 15004]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "agentToken", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [2, "coexist-entry-b", "198.51.100.22", "198.51.100.22", "agent-tok-2", 1, 1, now, 15000, 15004]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "agentToken", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [3, "coexist-exit", "198.51.100.23", "198.51.100.23", "agent-tok-3", 1, 1, now, 31000, 31003]);
      await insert("hosts", ["id", "name", "ip", "ipv4", "agentToken", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [4, "ephemeral-delete-host", "198.51.100.24", "198.51.100.24", "agent-tok-4", 1, 0, now - 3600, 41000, 41005]);

      await insert("forward_groups", ["id", "name", "groupType", "groupMode", "forwardType", "targetIp", "userId", "isEnabled"], [20, "multi-agent-port-group", "host", "port", "gost", "0.0.0.0", 1, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [201, 20, "host", 1, 0, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [202, 20, "host", 2, 1, 1]);

      const ctx = {
        req: { headers: {} },
        res: { clearCookie() {} },
        user: { id: 1, username: "admin", role: "admin", accountEnabled: true },
        authSession: null,
        authFailureReason: null,
      };
      const rulesCaller = rulesRouter.createCaller(ctx);
      const tunnelsCaller = tunnelsRouter.createCaller(ctx);

      // 1. Ingest occupiedPorts via POST /api/agent/register on host 1 & host 3, and POST /api/agent/heartbeat on host 2
      const regRes1 = await postAgentEncrypted("/api/agent/register", "agent-tok-1", {
        token: "agent-tok-1",
        osInfo: "Ubuntu 24.04",
        agentVersion: "2.2.250",
        occupiedPorts: {
          tcp: [22, 15001, 15002],
          udp: [15000],
        },
      });
      assert.equal(regRes1.success, true);

      const hbRes2 = await postAgentEncrypted("/api/agent/heartbeat", "agent-tok-2", {
        agentVersion: "2.2.250",
        occupiedPorts: {
          tcp: [15000, 15003],
          udp: [15003],
        },
      });
      assert.equal(hbRes2.success, true);

      const regRes3 = await postAgentEncrypted("/api/agent/register", "agent-tok-3", {
        token: "agent-tok-3",
        agentVersion: "2.2.250",
        occupiedPorts: {
          tcp: [31000, 31001],
          udp: [31002],
        },
      });
      assert.equal(regRes3.success, true);

      // 2. Protocol isolation on host 1:
      //    - 15000 has UDP occupied only -> blocks UDP & both, allows TCP!
      //    - 15001 has TCP occupied only -> blocks TCP & both, allows UDP!
      assert.equal((await rulesCaller.checkPort({ hostId: 1, sourcePort: 15000, protocol: "udp" })).used, true);
      assert.equal((await rulesCaller.checkPort({ hostId: 1, sourcePort: 15000, protocol: "both" })).used, true);
      assert.deepEqual(await rulesCaller.checkPort({ hostId: 1, sourcePort: 15000, protocol: "tcp" }), { used: false });

      assert.equal((await rulesCaller.checkPort({ hostId: 1, sourcePort: 15001, protocol: "tcp" })).used, true);
      assert.equal((await rulesCaller.checkPort({ hostId: 1, sourcePort: 15001, protocol: "both" })).used, true);
      assert.deepEqual(await rulesCaller.checkPort({ hostId: 1, sourcePort: 15001, protocol: "udp" }), { used: false });

      // 3. Forward-group port allocation across host 1 (TCP occupied: 15001,15002) and host 2 (TCP occupied: 15000,15003)
      //    Leaves ONLY 15004 for TCP across both group members!
      const fgPort = await db.findAvailableForwardGroupPort(20, null, null, "tcp");
      assert.equal(fgPort, 15004, "findAvailableForwardGroupPort must skip externally occupied ports across all member hosts");
      const fgRandom = await rulesCaller.randomPort({ forwardGroupId: 20, protocol: "tcp" });
      assert.equal(fgRandom.port, 15004);
      const fgCreated = await rulesCaller.create({
        forwardGroupId: 20,
        name: "fg-auto-rule",
        forwardType: "gost",
        protocol: "tcp",
        sourcePort: 0,
        targetIp: "203.0.113.88",
        targetPort: 443,
        isEnabled: true,
      });
      assert.equal(fgCreated.sourcePort, 15004);

      // 4. Direct host randomPort & sourcePort=0 auto-allocation on host 1:
      //    Host 1 range is 15000..15004; 15004 is now owned by fgCreated child;
      //    For protocol="both": 15000 (ext UDP), 15001 (ext TCP), 15002 (ext TCP), 15004 (DB rule) -> ONLY 15003 is free!
      const host1RandomBoth = await rulesCaller.randomPort({ hostId: 1, protocol: "both" });
      assert.equal(host1RandomBoth.port, 15003);
      const host1AutoRule = await rulesCaller.create({
        hostId: 1,
        name: "host1-auto-both",
        forwardType: "gost",
        protocol: "both",
        sourcePort: 0,
        targetIp: "203.0.113.89",
        targetPort: 8443,
        isEnabled: true,
      });
      assert.equal(host1AutoRule.sourcePort, 15003);

      // And for protocol="tcp" on host 1: 15000 ONLY has external UDP occupied, so TCP rule can still claim 15000!
      const host1TcpRule = await rulesCaller.create({
        hostId: 1,
        name: "host1-tcp-on-15000",
        forwardType: "gost",
        protocol: "tcp",
        sourcePort: 0,
        targetIp: "203.0.113.90",
        targetPort: 8080,
        isEnabled: true,
      });
      assert.equal(host1TcpRule.sourcePort, 15000);

      // 5. Tunnel exit port allocation (reserveLocalTunnelExitPort & tunnels.create) on host 3 (31000..31003):
      //    31000, 31001 (ext TCP) and 31002 (ext UDP) are occupied -> ONLY 31003 is available for protocol="both"!
      const localExitRes = await reserveLocalTunnelExitPort(3);
      assert.ok(localExitRes, "expected available exit port on host 3");
      assert.equal(localExitRes.port, 31003);
      localExitRes.release();

      const createdTunnel = await tunnelsCaller.create({
        name: "auto-avoid-exit-tunnel",
        entryHostId: 1,
        exitHostId: 3,
        mode: "tls",
      });
      assert.equal(createdTunnel.listenPort, 31003);

      // 6. CRITICAL SELF-EXEMPTION:
      //    Simulate momentary timing window where heartbeat occupiedPorts temporarily includes
      //    ports ALREADY owned by rules/tunnels in THIS panel (15000, 15003, 15004 on host 1; 15004 on host 2; 31003 on host 3).
      await postAgentEncrypted("/api/agent/heartbeat", "agent-tok-1", {
        agentVersion: "2.2.250",
        occupiedPorts: {
          tcp: [15000, 15001, 15002, 15003, 15004],
          udp: [15000, 15003],
        },
      });
      await postAgentEncrypted("/api/agent/heartbeat", "agent-tok-2", {
        agentVersion: "2.2.250",
        occupiedPorts: {
          tcp: [15000, 15003, 15004],
          udp: [15003],
        },
      });
      await postAgentEncrypted("/api/agent/heartbeat", "agent-tok-3", {
        agentVersion: "2.2.250",
        occupiedPorts: {
          tcp: [31000, 31001, 31003],
          udp: [31002, 31003],
        },
      });

      // Updating existing direct TCP rule on 15000 succeeds cleanly despite 15000 in occupiedPorts.tcp:
      assert.deepEqual(
        await rulesCaller.checkPort({ hostId: 1, sourcePort: 15000, excludeRuleId: host1TcpRule.id, protocol: "tcp" }),
        { used: false },
      );
      await rulesCaller.update({
        id: host1TcpRule.id,
        name: "host1-tcp-on-15000-renamed",
        sourcePort: 15000,
        protocol: "tcp",
        targetIp: "203.0.113.91",
      });
      // Expanding TCP-only rule 15000 to "both" while external UDP 15000 is NOT owned by host1TcpRule is still blocked!
      await assert.rejects(
        () => rulesCaller.update({ id: host1TcpRule.id, sourcePort: 15000, protocol: "both" }),
        /已被.*占用/,
      );
      // Updating existing "both" rule on 15003 succeeds cleanly despite 15003 in occupiedPorts.tcp & udp:
      await rulesCaller.update({
        id: host1AutoRule.id,
        name: "host1-auto-both-renamed",
        sourcePort: 15003,
        protocol: "both",
      });
      // Updating existing forward-group template rule on 15004 succeeds cleanly despite 15004 in host 1 & 2 occupiedPorts:
      assert.deepEqual(
        await rulesCaller.checkPort({ forwardGroupId: 20, sourcePort: 15004, excludeRuleId: fgCreated.id, protocol: "tcp" }),
        { used: false },
      );
      await rulesCaller.update({
        id: fgCreated.id,
        name: "fg-auto-rule-renamed",
        sourcePort: 15004,
        protocol: "tcp",
      });
      // Updating existing tunnel on 31003 and reserveLocalTunnelExitPort with current tunnel succeeds cleanly:
      const preservedExitRes = await reserveLocalTunnelExitPort(3, {
        id: createdTunnel.id,
        exitHostId: 3,
        listenPort: 31003,
      });
      assert.ok(preservedExitRes);
      assert.equal(preservedExitRes.port, 31003);
      preservedExitRes.release();
      const updatedTunnel = await tunnelsCaller.update({
        id: createdTunnel.id,
        name: "auto-avoid-exit-tunnel-renamed",
        rateLimitMbps: 50,
      });
      assert.equal(updatedTunnel.success, true);
      assert.equal(updatedTunnel.tunnel?.listenPort, 31003);

      // Once tunnel is disabled (no OS listener owned by THIS panel), an externally bound 31003
      // MUST NOT be treated as self-owned — reserveLocalTunnelExitPort rejects 31003 and reallocates to 31004!
      await db.updateTunnel(createdTunnel.id, { isEnabled: false });
      assert.equal(await db.isTunnelListenPortUsed(3, 31003, createdTunnel.id), true);
      assert.equal(await reserveLocalTunnelExitPort(3, {
        id: createdTunnel.id,
        exitHostId: 3,
        listenPort: 31003,
      }), null, "disabled tunnel must not reuse externally bound 31003 when 31000..31003 are exhausted");
      await db.updateHost(3, { portRangeEnd: 31004 });
      const disabledReallocRes = await reserveLocalTunnelExitPort(3, {
        id: createdTunnel.id,
        exitHostId: 3,
        listenPort: 31003,
      });
      assert.ok(disabledReallocRes);
      assert.equal(disabledReallocRes.port, 31004, "disabled tunnel must reallocate to 31004 instead of falsely exempting 31003");
      disabledReallocRes.release();
      await db.updateTunnel(createdTunnel.id, { isEnabled: true });

      // 7. Batch task conflictStrategy="auto" detects externally occupied port and auto-selects next free port
      await insert("hosts", ["id", "name", "ip", "ipv4", "agentToken", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [5, "batch-auto-host", "198.51.100.25", "198.51.100.25", "agent-tok-5", 1, 1, now, 42000, 42002]);
      updateHostOccupiedPorts(5, { tcp: [42000, 42001], udp: [] });
      await createAuthSession({
        sid: "sid-admin-batch",
        userId: 1,
        kind: "browser",
        tokenHash: "hash-admin-batch",
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const sessionCaller = rulesRouter.createCaller({
        ...ctx,
        req: { headers: {}, protocol: "http" },
        authSession: { userId: 1, sid: "sid-admin-batch", kind: "browser", token: "unused" },
      });
      const enqueued = await sessionCaller.enqueueTask({
        requestId: randomUUID(),
        title: "batch auto avoid external port",
        actions: [{
          operation: "create",
          conflictStrategy: "auto",
          input: {
            hostId: 5,
            name: "batch-auto-rule",
            forwardType: "gost",
            protocol: "tcp",
            sourcePort: 42000,
            targetIp: "203.0.113.95",
            targetPort: 443,
            isEnabled: true,
          },
        }],
      });
      let finishedTask = null;
      for (let i = 0; i < 500; i += 1) {
        const cur = queuedRuleTasks.get(1, enqueued.task.id);
        if (cur?.finishedAt) {
          finishedTask = cur;
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(finishedTask, "batch task must finish");
      assert.equal(finishedTask.failed, 0, JSON.stringify(finishedTask));
      assert.equal(finishedTask.results[0]?.value?.sourcePort, 42002, "batch conflictStrategy=auto must skip externally occupied 42000-42001 and pick 42002");

      // 8. Host deletion (both deleteHostWithImpact and deleteHost) immediately clears cached occupiedPorts
      updateHostOccupiedPorts(4, { tcp: [41000, 41001], udp: [41002] });
      assert.equal(getHostExternallyOccupiedPorts(4, "both").size, 3);
      await deleteHostWithImpact(4, true, false);
      assert.equal(getHostOccupiedPortsSnapshot(4), null);
      assert.equal(getHostExternallyOccupiedPorts(4, "both").size, 0);

      await db.deleteHost(5);
      assert.equal(getHostOccupiedPortsSnapshot(5), null);
      assert.equal(getHostExternallyOccupiedPorts(5, "both").size, 0);

      // 9. Creating sequential disabled rules with sourcePort=0 softly avoids earlier disabled rules' ports
      await insert("hosts", ["id", "name", "ip", "ipv4", "agentToken", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"], [6, "disabled-seq-host", "198.51.100.26", "198.51.100.26", "agent-tok-6", 1, 1, now, 43000, 43005]);
      const disabledOne = await rulesCaller.create({
        hostId: 6, name: "disabled-auto-1", forwardType: "gost", protocol: "tcp",
        sourcePort: 0, targetIp: "203.0.113.61", targetPort: 80, isEnabled: false,
      });
      const disabledTwo = await rulesCaller.create({
        hostId: 6, name: "disabled-auto-2", forwardType: "gost", protocol: "tcp",
        sourcePort: 0, targetIp: "203.0.113.62", targetPort: 80, isEnabled: false,
      });
      assert.notEqual(disabledOne.sourcePort, disabledTwo.sourcePort, "sequential disabled rules with sourcePort=0 should receive distinct ports when free ports exist");
    } finally {
      resetHostOccupiedPortsForTest();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await runtime.closeDatabase();
    }
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
    encoding: "utf8",
    timeout: 60_000,
  });
  fs.rmSync(directory, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
