import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("forward resource renames propagate without restarting unchanged runtimes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-group-rename-"));
  const databasePath = path.join(directory, "rename.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));

    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await schema.ensureDatabaseSchema();

    const groups = await import(moduleUrl("server/repositories/forwardGroupRepository.ts"));
    const service = await import(moduleUrl("server/services/forwardGroupService.ts"));
    const q = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => {
      const placeholders = values.map(() => "?").join(", ");
      await runtime.executeRaw(
        "INSERT INTO " + q(table) + " (" + columns.map(q).join(", ") + ") VALUES (" + placeholders + ")",
        values,
      );
    };
    const baseInput = (overrides) => ({
      name: "resource",
      remark: null,
      groupMode: "failover",
      groupType: "host",
      protocol: "tcp",
      forwardType: "iptables",
      proxyProtocolReceive: false,
      proxyProtocolSend: false,
      proxyProtocolExitReceive: false,
      proxyProtocolExitSend: false,
      proxyProtocolVersion: 1,
      tcpFastOpen: false,
      zeroCopy: false,
      udpOverTcp: false,
      udpOverTcpPort: null,
      failoverEnabled: false,
      failoverStrategy: "fallback",
      failoverTargets: [],
      domain: null,
      recordType: "A",
      failoverSeconds: 60,
      recoverSeconds: 120,
      trafficMultiplier: 100,
      chinaHealthCheckEnabled: false,
      chinaHealthCheckTarget: null,
      autoFailback: true,
      isEnabled: true,
      members: [],
      ...overrides,
    });
    const insertTemplate = async (id, groupId, hostId, name, sourcePort) => {
      await insert(
        "forward_rules",
        ["id", "hostId", "name", "forwardType", "protocol", "forwardGroupId", "isForwardGroupTemplate", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning"],
        [id, hostId, name, "iptables", "tcp", groupId, 1, sourcePort, "203.0.113.10", 443, 1, 1, 0],
      );
      await groups.syncForwardGroupRules(groupId);
      await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning" = 1 WHERE "forwardGroupRuleId" = ?', [id]);
    };
    const managedChildren = (templateId) => runtime.queryRaw(
      'SELECT "id", "name", "isRunning" FROM "forward_rules" WHERE "forwardGroupRuleId" = ? ORDER BY "id"',
      [templateId],
    );

    try {
      const now = Math.floor(Date.now() / 1000);
      for (const [id, publicIp, privateIp] of [
        [1, "198.51.100.1", "10.0.0.1"],
        [2, "198.51.100.2", "10.0.0.2"],
        [3, "198.51.100.3", "10.0.0.3"],
      ]) {
        await insert(
          "hosts",
          ["id", "name", "ip", "ipv4", "entryIp", "tunnelEntryIp", "userId", "isOnline", "lastHeartbeat"],
          [id, "host-" + id, publicIp, publicIp, publicIp, privateIp, 1, 1, now],
        );
      }

      const portInput = baseInput({
        name: "port-old",
        groupMode: "port",
        members: [
          { memberType: "host", hostId: 1, priority: 0, isEnabled: true },
          { memberType: "host", hostId: 2, priority: 1, isEnabled: true },
        ],
      });
      const portId = await service.createForwardGroupFromInput(portInput, 1);
      await insertTemplate(100, portId, 1, "port-template", 16000);
      const updatedPort = await service.updateForwardGroupFromInput(portId, {
        ...portInput,
        name: "port-new",
      });
      const renamedChildren = await managedChildren(100);
      assert.equal(updatedPort.name, "port-new");
      assert.equal(renamedChildren.length, 2);
      assert.ok(renamedChildren.every((rule) => rule.name === "[Group:port-new] port-template"));
      assert.ok(renamedChildren.every((rule) => Number(rule.isRunning) === 1), "rename-only update must not restart unchanged port children");

      await service.updateForwardGroupFromInput(portId, {
        ...portInput,
        name: "port-new",
        members: [{ memberType: "host", hostId: 1, priority: 0, isEnabled: true }],
      });
      const activeAfterShrink = await runtime.queryRaw(
        'SELECT "id", "hostId", "isRunning", "pendingDelete" FROM "forward_rules" WHERE "forwardGroupRuleId" = 100 ORDER BY "hostId"',
      );
      const host1Child = activeAfterShrink.find((row) => Number(row.hostId) === 1);
      const host2Child = activeAfterShrink.find((row) => Number(row.hostId) === 2);
      assert.equal(Number(host1Child?.pendingDelete), 0);
      assert.equal(Number(host1Child?.isRunning), 1, "retained entry host child must stay running");
      assert.ok(!host2Child || Number(host2Child.pendingDelete) === 1, "removed entry host child must be marked pendingDelete or removed");

      const listedPort = (await groups.getForwardGroups()).find((group) => Number(group.id) === Number(portId));
      assert.equal(listedPort.name, "port-new");
      assert.deepEqual(listedPort.members.map((m) => Number(m.hostId)), [1]);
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
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("forward-group test history matches the exact group id", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-forward-group-test-"));
  const databasePath = path.join(directory, "forward-group-test.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));

    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await schema.ensureDatabaseSchema();

    const groups = await import(moduleUrl("server/repositories/forwardGroupRepository.ts"));
    const insertTest = async (id, groupId, status, updatedAt) => {
      await runtime.executeRaw(
        'INSERT INTO "forward_tests" ("id", "ruleId", "hostId", "userId", "status", "message", "createdAt", "updatedAt") VALUES (?, 0, 1, ?, ?, ?, ?, ?)',
        [id, groupId, status, JSON.stringify({ kind: "forward-chain-hop-summary", groupId, message: "group-" + groupId }), updatedAt, updatedAt],
      );
    };

    try {
      await insertTest(1, 1, "success", 100);
      await insertTest(2, 1, "failed", 100);
      await insertTest(3, 1, "pending", 300);
      await insertTest(4, 1, "running", 300);
      await insertTest(10, 10, "success", 200);
      await insertTest(11, 10, "pending", 400);

      const historical = await groups.getLatestForwardGroupTest(1, { includeActive: false });
      assert.equal(Number(historical?.id), 2, "completed rows with equal timestamps must prefer the larger id");
      assert.equal(JSON.parse(String(historical?.message)).groupId, 1);

      const withActive = await groups.getLatestForwardGroupTest(1);
      assert.equal(Number(withActive?.id), 4, "active rows with equal timestamps must prefer the larger id");
      assert.equal(JSON.parse(String(withActive?.message)).groupId, 1, "group 10 active rows must not leak into group 1");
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
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
