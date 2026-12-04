import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("port forward group sync creates an enabled child listener for every enabled entry host", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-group-listeners-"));
  const databasePath = path.join(directory, "listeners.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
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
      for (const [id, ip] of [[1, "198.51.100.10"], [2, "198.51.100.20"]]) {
        await insert("hosts", ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat"], [id, "host-" + id, ip, ip, 1, 1, now]);
      }
      await insert("forward_groups", [
        "id", "name", "groupType", "groupMode", "forwardType", "failoverRuntimeInheritanceEnabled", "proxyProtocolSend", "proxyProtocolVersion", "domain", "recordType", "targetIp",
        "userId", "isEnabled", "activeMemberId", "failoverSeconds", "recoverSeconds", "autoFailback",
      ], [10, "group", "host", "port", " GOST ", 1, 1, 2, null, "A", "0.0.0.0", 1, 1, null, 60, 120, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [101, 10, "host", 1, 0, 1]);
      await insert("forward_group_members", ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"], [102, 10, "host", 2, 1, 1]);
      await insert("forward_rules", [
        "id", "hostId", "name", "forwardType", "protocol", "forwardGroupId", "isForwardGroupTemplate",
        "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning",
      ], [100, 1, "template", "realm", "tcp", 10, 1, 16000, "203.0.113.10", 80, 1, 1, 0]);

      const forwardGroups = await import(moduleUrl("server/repositories/forwardGroupRepository.ts"));
      await forwardGroups.syncForwardGroupRules(10);
      const children = await runtime.queryRaw(
        'SELECT "forwardGroupMemberId", "hostId", "sourcePort", "forwardType", "proxyProtocolSend", "proxyProtocolVersion", "isEnabled", "pendingDelete" FROM "forward_rules" WHERE "forwardGroupId" = ? AND "isForwardGroupTemplate" = 0 ORDER BY "forwardGroupMemberId"',
        [10],
      );
      assert.deepEqual(children, [
        { forwardGroupMemberId: 101, hostId: 1, sourcePort: 16000, forwardType: "gost", proxyProtocolSend: 1, proxyProtocolVersion: 2, isEnabled: 1, pendingDelete: 0 },
        { forwardGroupMemberId: 102, hostId: 2, sourcePort: 16000, forwardType: "gost", proxyProtocolSend: 1, proxyProtocolVersion: 2, isEnabled: 1, pendingDelete: 0 },
      ]);

      const beforeResync = await runtime.queryRaw(
        'SELECT "updatedAt" FROM "forward_rules" WHERE "id" = 101',
      );
      await forwardGroups.syncForwardGroupRules(10, { preserveRuntime: true });
      const afterResync = await runtime.queryRaw(
        'SELECT "updatedAt" FROM "forward_rules" WHERE "id" = 101',
      );
      assert.equal(afterResync[0]?.updatedAt, beforeResync[0]?.updatedAt, "Agent reconciliation retries unchanged stopped children without a database rewrite");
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

test("maintenance skips unchanged unavailable children without suppressing config changes or recovery", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-group-maintenance-"));
  const databasePath = path.join(directory, "maintenance.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const insert = (table, values) => runtime.executeRaw(
      'INSERT INTO "' + table + '" (' + Object.keys(values).map(key => '"' + key + '"').join(',')
        + ') VALUES (' + Object.keys(values).map(() => '?').join(',') + ')', Object.values(values));
    const rows = () => runtime.queryRaw('SELECT * FROM forward_rules WHERE forwardGroupId = 10 AND isForwardGroupTemplate = 0 AND pendingDelete = 0 ORDER BY id');
    const clear = () => runtime.executeRaw('DELETE FROM rule_updates');
    const changedHosts = async (groupId = 10) => (await runtime.queryRaw(
      'SELECT DISTINCT r.hostId FROM rule_updates u JOIN forward_rules r ON r.id = u.ruleId WHERE r.forwardGroupId = ? ORDER BY r.hostId', [groupId]
    )).map(row => Number(row.hostId));
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);
      for (const id of [1, 2, 3, 4]) {
        await insert('hosts', { id, name: 'host-' + id, ip: '198.51.100.' + id, userId: 1,
          isOnline: id === 2 ? 0 : 1, lastHeartbeat: id === 4 ? now - 3600 : now,
          trafficLimit: id === 3 ? 1000 : 0, trafficFailoverEnabled: id === 3 ? 1 : 0,
          trafficFailoverExcluded: id === 3 ? 1 : 0 });
      }
      await insert('forward_groups', { id: 10, name: 'group', groupType: 'host', groupMode: 'port',
        forwardType: 'gost', failoverRuntimeInheritanceEnabled: 1, targetIp: '0.0.0.0', userId: 1, isEnabled: 1 });
      for (const hostId of [1, 2, 3, 4]) {
        await insert('forward_group_members', { id: 100 + hostId, groupId: 10, memberType: 'host', hostId, priority: hostId, isEnabled: 1 });
      }
      const addTemplate = (id) => insert('forward_rules', { id, hostId: 1, name: 'template-' + id,
        forwardType: 'gost', protocol: 'tcp', forwardGroupId: 10, isForwardGroupTemplate: 1,
        sourcePort: 16000 + id, targetIp: '203.0.113.80', targetPort: 80, userId: 1, isEnabled: 1, isRunning: 0 });
      await addTemplate(1000);
      await addTemplate(2000);
      const groups = await import(moduleUrl('server/repositories/forwardGroupRepository.ts'));
      const sync = () => groups.syncForwardGroupRules(10, { preserveRuntime: true });
      await sync();
      assert.equal((await rows()).length, 8);
      await runtime.executeRaw('CREATE TABLE rule_updates (ruleId INTEGER NOT NULL)');
      await runtime.executeRaw('CREATE TRIGGER audit_rule_update AFTER UPDATE ON forward_rules BEGIN INSERT INTO rule_updates VALUES (NEW.id); END');
      await sync();
      await sync();
      assert.deepEqual(await changedHosts(), [], 'unchanged stopped children must not be rewritten, including online hosts');

      // Metadata is still synchronized, without clearing an unavailable child's diagnostic.
      await runtime.executeRaw("UPDATE forward_rules SET runtimeDiagnostic = 'keep diagnostic' WHERE forwardGroupId = 10 AND isForwardGroupTemplate = 0");
      await runtime.executeRaw("UPDATE forward_rules SET name = 'renamed' WHERE isForwardGroupTemplate = 1");
      await clear();
      await sync();
      const renamed = await rows();
      assert.ok(renamed.every(row => row.name === '[Group:group] renamed'));
      assert.ok(renamed.filter(row => row.hostId !== 1).every(row => row.runtimeDiagnostic === 'keep diagnostic'));
      await clear();
      await sync();
      assert.deepEqual(await changedHosts(), [], 'metadata must not be rewritten when unchanged');

      await runtime.executeRaw('UPDATE forward_rules SET targetPort = 81 WHERE isForwardGroupTemplate = 1');
      await clear();
      await sync();
      assert.deepEqual(await changedHosts(), [1, 2, 3, 4], 'configuration changes must reach unavailable hosts too');
      assert.ok((await rows()).every(row => row.targetPort === 81));

      await runtime.executeRaw('UPDATE hosts SET isOnline = 1, lastHeartbeat = ? WHERE id IN (2, 4)', [now]);
      await runtime.executeRaw('UPDATE hosts SET trafficFailoverExcluded = 0 WHERE id = 3');
      await clear();
      await sync();
      assert.deepEqual(await changedHosts(), [], 'returning online does not change the desired configuration or overwrite an ACK');

      // Running children are preserved, but previously omitted runtime fields must still be reconciled.
      await runtime.executeRaw('UPDATE forward_rules SET isRunning = 1 WHERE forwardGroupId = 10 AND isForwardGroupTemplate = 0');
      await runtime.executeRaw('UPDATE forward_rules SET blockHttp = 1 WHERE hostId = 2 AND isForwardGroupTemplate = 0');
      await clear();
      await sync();
      assert.deepEqual(await changedHosts(), [2]);
      assert.ok((await rows()).filter(row => row.hostId === 2).every(row => row.blockHttp === 0));

      await runtime.executeRaw("UPDATE forward_rules SET isEnabled = 0, isRunning = 0, protocolBlockReason = 'blocked' WHERE hostId = 3 AND isForwardGroupTemplate = 0");
      await clear();
      await sync();
      assert.ok(!(await changedHosts()).includes(3), 'an unchanged blocked child must not be rewritten on an online host');
      await runtime.executeRaw('UPDATE forward_rules SET isEnabled = 1, protocolBlockReason = NULL WHERE hostId = 3 AND isForwardGroupTemplate = 0');

      const deletedId = (await rows()).find(row => row.hostId === 2).id;
      await runtime.executeRaw('UPDATE hosts SET isOnline = 0 WHERE id = 2');
      await runtime.executeRaw('UPDATE forward_rules SET pendingDelete = 1, isEnabled = 0, isRunning = 1 WHERE id = ?', [deletedId]);
      await sync();
      assert.equal((await rows()).filter(row => row.hostId === 2).length, 2, 'pending-delete children cannot be preserved as active listeners');
      assert.equal(Number((await runtime.queryRaw('SELECT pendingDelete FROM forward_rules WHERE id = ?', [deletedId]))[0].pendingDelete), 1);
      await runtime.executeRaw('UPDATE hosts SET isOnline = 1 WHERE id = 2');

      // Host SELECTs must not grow with template count. Count real SQL, not mocks.
      let hostSelects = 0;
      let restorePrepare;
      await runtime.withSqliteExclusive(sqlite => {
        const prepare = sqlite.prepare;
        sqlite.prepare = function(sql, ...args) {
          if (/\bfrom\s+"?hosts"?\b/i.test(sql)) hostSelects++;
          return prepare.call(this, sql, ...args);
        };
        restorePrepare = () => { sqlite.prepare = prepare; };
      });
      const measure = async () => {
        await runtime.executeRaw('UPDATE forward_rules SET isRunning = 1 WHERE forwardGroupId = 10 AND isForwardGroupTemplate = 0');
        hostSelects = 0;
        await sync();
        return hostSelects;
      };
      const small = await measure();
      for (let id = 3000; id < 3020; id++) await addTemplate(id);
      await sync();
      const large = await measure();
      restorePrepare();
      assert.ok(small > 0, 'SQL instrumentation must see host reads');
      assert.equal(large, small, 'host SELECT count must be independent of template count');

      // A disabled dependency should converge once, then perform zero rule UPDATEs.
      await runtime.executeRaw('UPDATE forward_groups SET isEnabled = 0 WHERE id = 10');
      await runtime.executeRaw('UPDATE forward_rules SET isRunning = 1 WHERE isForwardGroupTemplate = 1');
      await sync();
      await clear();
      await sync();
      assert.deepEqual(await changedHosts(), [], 'disabled rules/templates must not be repeatedly rewritten');

      await runtime.executeRaw('DELETE FROM forward_group_members WHERE id = 104');
      await sync();
      assert.ok((await runtime.queryRaw('SELECT pendingDelete FROM forward_rules WHERE hostId = 4 AND isForwardGroupTemplate = 0')).every(row => row.pendingDelete === 1),
        'removed members must still have their listeners marked for deletion');
      await clear();
      await sync();
      assert.deepEqual(await changedHosts(), [], 'pending-delete listeners must not be rewritten every round');
    } finally {
      await runtime.closeDatabase();
    }
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
    encoding: "utf8",
    timeout: 90_000,
  });
  fs.rmSync(directory, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
