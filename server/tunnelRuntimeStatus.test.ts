import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearTunnelRuntimeStatus,
  clearTunnelRuntimeStatusForHost,
  getTunnelRuntimeTopologyStatus,
  recordTunnelRuntimeHostStatus,
} from "./tunnelRuntimeStatus";

test("runtime topology distinguishes chain and relay failover", () => {
  const tunnelId = 91;
  clearTunnelRuntimeStatus(tunnelId);
  recordTunnelRuntimeHostStatus(tunnelId, 1, true);
  recordTunnelRuntimeHostStatus(tunnelId, 2, true);
  recordTunnelRuntimeHostStatus(tunnelId, 3, false);
  recordTunnelRuntimeHostStatus(tunnelId, 4, true);
  const topology = { hopHostIds: [1, 2, 3, 4], primaryExitHostId: 4 };
  assert.equal(getTunnelRuntimeTopologyStatus(tunnelId, { ...topology, relayMode: "chain" }).running, false);
  assert.equal(getTunnelRuntimeTopologyStatus(tunnelId, { ...topology, relayMode: "failover" }).running, true);
});

test("runtime topology accepts a healthy extra exit and clears offline hosts", () => {
  const tunnelId = 92;
  clearTunnelRuntimeStatus(tunnelId);
  recordTunnelRuntimeHostStatus(tunnelId, 10, false);
  recordTunnelRuntimeHostStatus(tunnelId, 11, true);
  const status = getTunnelRuntimeTopologyStatus(tunnelId, {
    primaryExitHostId: 10,
    extraExitHostIds: [11],
    loadBalanceEnabled: true,
    loadBalanceStrategy: "fallback",
  });
  assert.equal(status.running, true);
  assert.deepEqual(clearTunnelRuntimeStatusForHost(11), [tunnelId]);
  assert.equal(getTunnelRuntimeTopologyStatus(tunnelId, {
    primaryExitHostId: 10,
    extraExitHostIds: [11],
    loadBalanceEnabled: true,
    loadBalanceStrategy: "fallback",
  }).running, false);
});

test("tunnels.delete with confirmRules deletes associated rules post-commit and tunnels reject exit PROXY protocol", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-tunnel-delete-"));
  const databasePath = path.join(directory, "tunnel-delete.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const db = await import(url("server/db.ts"));
    const agentEvents = await import(url("server/agentEvents.ts"));
    const { tunnelsRouter } = await import(url("server/routers/tunnels.ts"));
    const { rulesRouter } = await import(url("server/routers/rules.ts"));

    const ctx = {
      req: { headers: {} },
      res: { clearCookie() {} },
      user: { id: 1, username: "admin", role: "admin", accountEnabled: true },
      authSession: null,
      authFailureReason: null,
    };
    const tunnelCaller = tunnelsRouter.createCaller(ctx);
    const ruleCaller = rulesRouter.createCaller(ctx);

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw(
        'INSERT INTO "users" ("id", "username", "password", "role", "canAddRules", "manualCanAddRules", "accountEnabled") VALUES (1, \'admin\', \'x\', \'admin\', 1, 1, 1)',
      );
      for (const [id, name, ip] of [[1, "entry-1", "198.51.100.1"], [2, "entry-2", "198.51.100.2"], [3, "exit-1", "198.51.100.3"], [4, "exit-2", "198.51.100.4"]]) {
        await runtime.executeRaw(
          'INSERT INTO "hosts" ("id", "name", "ip", "ipv4", "entryIp", "userId", "isOnline", "portRangeStart", "portRangeEnd") VALUES (?, ?, ?, ?, ?, 1, 1, 15000, 25000)',
          [id, name, ip, ip, ip],
        );
      }

      await assert.rejects(
        () => tunnelCaller.create({
          name: "bad-exit-pp",
          entryHostIds: [1],
          exitHostIds: [3],
          mode: "tls",
          proxyProtocolExitReceive: true,
        }),
        (err) => err?.code === "BAD_REQUEST",
      );
      await assert.rejects(
        () => tunnelCaller.create({
          name: "bad-exit-pp-send",
          entryHostIds: [1],
          exitHostIds: [3],
          mode: "tls",
          proxyProtocolExitSend: true,
        }),
        (err) => err?.code === "BAD_REQUEST",
      );

      const createdTunnel = await tunnelCaller.create({
        name: "multi-tunnel",
        entryHostIds: [1, 2],
        exitHostIds: [3, 4],
        mode: "realm_tcp",
        proxyProtocolExitReceive: false,
        proxyProtocolExitSend: false,
      });

      await assert.rejects(
        () => tunnelCaller.update({ id: createdTunnel.id, proxyProtocolExitSend: true }),
        (err) => err?.code === "BAD_REQUEST",
      );

      const createdRule = await ruleCaller.create({
        hostId: 1,
        tunnelId: createdTunnel.id,
        name: "tunnel-backed-rule",
        forwardType: "gost",
        protocol: "tcp",
        sourcePort: 16200,
        targetIp: "203.0.113.55",
        targetPort: 443,
      });
      await runtime.executeRaw('INSERT INTO "forward_tests" ("ruleId", "hostId", "userId", "status") VALUES (?, 1, 1, \'success\')', [createdRule.id]);
      await runtime.executeRaw('INSERT INTO "tcping_stats" ("ruleId", "hostId", "latencyMs") VALUES (?, 1, 12)', [createdRule.id]);
      await runtime.executeRaw('INSERT INTO "forward_rule_traffic_counters" ("ruleId", "hostId", "userId", "bytesIn", "bytesOut") VALUES (?, 1, 1, 100, 200)', [createdRule.id]);
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id", "userId", "hostId", "tunnelId", "name", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "forwardGroupRuleId", "isEnabled", "isRunning", "pendingDelete") VALUES (9001, 1, 4, ?, \'backup-child-rule\', \'gost\', \'tcp\', 16200, \'203.0.113.55\', 443, ?, 1, 1, 0)',
        [createdTunnel.id, createdRule.id],
      );
      await runtime.executeRaw('INSERT INTO "forward_groups" ("id", "userId", "name", "groupMode", "targetIp", "targetPort") VALUES (501, 1, \'ext-tunnel-group\', \'tunnel\', \'203.0.113.55\', 443)');
      await runtime.executeRaw('INSERT INTO "forward_group_members" ("id", "groupId", "memberType", "tunnelId", "priority") VALUES (601, 501, \'tunnel\', ?, 1)', [createdTunnel.id]);
      await runtime.executeRaw('UPDATE "forward_groups" SET "activeMemberId" = 601 WHERE "id" = 501');

      assert.equal(await db.isPortUsedOnHost(1, 16200, undefined, "tcp"), true);
      assert.equal(await db.isPortUsedOnHost(2, 16200, undefined, "tcp"), true);

      await assert.rejects(
        () => tunnelCaller.delete({ id: createdTunnel.id }),
        /关联转发规则/,
      );

      // Verify inside write callback that DB transaction has already committed the rule/tunnel deletion
      const postCommitChecks = [];
      const verifyHandles = [1, 2, 3, 4].map((hid) =>
        agentEvents.registerAgentEventClient(hid, "token-" + hid, {
          writableEnded: false,
          write() {
            const sqlite = runtime.getSqlite();
            const remainingRules = sqlite.prepare('SELECT COUNT(*) AS c FROM "forward_rules" WHERE "id" = ?').get(createdRule.id).c;
            const remainingTunnels = sqlite.prepare('SELECT COUNT(*) AS c FROM "tunnels" WHERE "id" = ?').get(createdTunnel.id).c;
            postCommitChecks.push({ hostId: hid, remainingRules, remainingTunnels });
            return true;
          },
          end() {},
        }),
      );

      await tunnelCaller.delete({ id: createdTunnel.id, confirmRules: true });
      verifyHandles.forEach((h) => h.close());

      assert.deepEqual(
        postCommitChecks.map((item) => item.hostId).sort((a, b) => a - b),
        [1, 2, 3, 4],
        "all entry and exit hosts must receive urgent refresh after tunnel delete",
      );
      assert.ok(
        postCommitChecks.every((item) => item.remainingRules === 0 && item.remainingTunnels === 0),
        "SSE refresh must fire strictly after tunnel and rule rows are deleted in DB",
      );

      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_rules"'))[0].c, 0, "rules must be deleted rather than converted into local direct rules");
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_rule_tunnel_exits"'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_tests"'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "tcping_stats"'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_rule_traffic_counters"'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT "activeMemberId" FROM "forward_groups" WHERE "id" = 501'))[0].activeMemberId, null, "activeMemberId referencing deleted tunnel member must be cleared");
      await runtime.executeRaw('DELETE FROM "forward_groups" WHERE "id" = 501');
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_groups"'))[0].c, 0, "internal multi-entry group must be cleaned up");
      assert.equal(await db.isPortUsedOnHost(1, 16200, undefined, "tcp"), false);
      assert.equal(await db.isPortUsedOnHost(2, 16200, undefined, "tcp"), false);

      // Verify migrateToTunnelId refreshes both sourceHops and targetHops relay hosts
      for (const hid of [5, 6]) {
        const ip = "198.51.100." + hid;
        await runtime.executeRaw(
          'INSERT INTO "hosts" ("id", "name", "ip", "ipv4", "entryIp", "userId", "isOnline", "portRangeStart", "portRangeEnd") VALUES (?, ?, ?, ?, ?, 1, 1, 15000, 25000)',
          [hid, "hop-" + hid, ip, ip, ip],
        );
      }
      const migSrc = await tunnelCaller.create({
        name: "mig-src",
        entryHostId: 1,
        exitHostId: 3,
        mode: "mtls",
      });
      const migDst = await tunnelCaller.create({
        name: "mig-dst",
        entryHostId: 2,
        exitHostId: 4,
        mode: "mtls",
      });
      await runtime.executeRaw('INSERT INTO "tunnel_hops" ("tunnelId", "seq", "hostId", "listenPort") VALUES (?, 2, 5, 18101)', [migSrc.id]);
      await runtime.executeRaw('INSERT INTO "tunnel_hops" ("tunnelId", "seq", "hostId", "listenPort") VALUES (?, 2, 6, 18201)', [migDst.id]);
      await ruleCaller.create({
        hostId: 1,
        tunnelId: migSrc.id,
        name: "mig-rule",
        forwardType: "gost",
        protocol: "tcp",
        sourcePort: 16210,
        targetIp: "203.0.113.66",
        targetPort: 443,
      });
      const migRefreshed = [];
      const migHandles = [1, 2, 3, 4, 5, 6].map((hid) =>
        agentEvents.registerAgentEventClient(hid, "token-" + hid, {
          writableEnded: false,
          write() {
            migRefreshed.push(hid);
            return true;
          },
          end() {},
        }),
      );
      await tunnelCaller.delete({ id: migSrc.id, migrateToTunnelId: migDst.id });
      migHandles.forEach((h) => h.close());
      assert.deepEqual(migRefreshed.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6], "migrateToTunnelId must refresh sourceHops and targetHops in addition to entry/exit hosts");

      // replaceForwardGroupMembers must validate targetHostIdForMember before modifying existing members/rules (atomic transaction)
      const groupRepo = await import(url("server/repositories/forwardGroupRepository.ts"));
      const protectedGroupId = await groupRepo.createForwardGroup({
        name: "atomic-members-group",
        groupMode: "port",
        groupType: "host",
        forwardType: "gost",
        protocol: "tcp",
        sourcePort: 18500,
        targetIp: "203.0.113.88",
        targetPort: 443,
        userId: 1,
        isEnabled: true,
      }, [{ memberType: "host", hostId: 1, priority: 0, isEnabled: true }]);
      await assert.rejects(
        () => groupRepo.replaceForwardGroupMembers(protectedGroupId, [{ memberType: "host", hostId: 999999, priority: 0, isEnabled: true }]),
        /不存在|Host|主机/,
      );
      const intactMembers = await runtime.queryRaw('SELECT "hostId" FROM "forward_group_members" WHERE "groupId" = ?', [protectedGroupId]);
      assert.deepEqual(intactMembers.map((m) => Number(m.hostId)), [1], "failed replacement must not delete existing members");

      // deleteForwardGroup must reject deleting entry/exit groups referenced by chain groups or tunnels,
      // while multi-entry -> single-entry tunnel downgrade clears entryGroupId before cleaning up __tunnel_entry_*.
      const sharedEntryId = await groupRepo.createForwardGroup({
        name: "chain-ref-entry",
        groupMode: "entry",
        groupType: "host",
        domain: "entry-ref.example.test",
        recordType: "A",
        forwardType: "gost",
        protocol: "both",
        sourcePort: 1,
        targetIp: "0.0.0.0",
        targetPort: 1,
        userId: 1,
        isEnabled: true,
      }, [{ memberType: "host", hostId: 1, priority: 0, isEnabled: true }]);
      await runtime.executeRaw(
        'INSERT INTO "forward_groups" ("id", "userId", "name", "groupMode", "groupType", "entryGroupId", "targetIp", "isEnabled") VALUES (701, 1, ?, ?, ?, ?, ?, 1)',
        ["ref-chain", "chain", "host", sharedEntryId, "203.0.113.70"],
      );
      await assert.rejects(() => groupRepo.deleteForwardGroup(sharedEntryId), /转发链|引用/);
      await runtime.executeRaw('DELETE FROM "forward_groups" WHERE "id" = 701');

      const multiEntryTunnel = await tunnelCaller.create({
        name: "downgrade-multi-entry",
        entryHostIds: [1, 2],
        exitHostIds: [3],
        mode: "tls",
      });
      const multiTunnelRow = (await runtime.queryRaw('SELECT "entryGroupId" FROM "tunnels" WHERE "id" = ?', [multiEntryTunnel.id]))[0];
      const internalEntryGroupId = Number(multiTunnelRow.entryGroupId);
      assert.ok(internalEntryGroupId > 0);
      await assert.rejects(() => groupRepo.deleteForwardGroup(internalEntryGroupId), /隧道引用/);
      await tunnelCaller.update({ id: multiEntryTunnel.id, entryHostIds: [1], exitHostIds: [3] });
      assert.equal((await runtime.queryRaw('SELECT "entryGroupId" FROM "tunnels" WHERE "id" = ?', [multiEntryTunnel.id]))[0].entryGroupId, null);
      assert.equal((await runtime.queryRaw('SELECT "id" FROM "forward_groups" WHERE "id" = ?', [internalEntryGroupId])).length, 0, "downgrading multi-entry tunnel must clean up obsolete internal entry group");

      // Cross-host concurrent tunnel runtime status updates must serialize under tunnel-runtime-status:<id>
      const express = (await import("express")).default;
      const { registerAgentStatusRoutes } = await import(url("server/agentStatusRoutes.ts"));
      await runtime.executeRaw('UPDATE "hosts" SET "agentToken" = ? WHERE "id" = 3', ["st-tok-3"]);
      await runtime.executeRaw('UPDATE "hosts" SET "agentToken" = ? WHERE "id" = 4', ["st-tok-4"]);
      const lbTunnel = await tunnelCaller.create({
        name: "concurrent-status-lb",
        entryHostIds: [1],
        exitHostIds: [3, 4],
        mode: "tls",
        loadBalanceEnabled: true,
        loadBalanceStrategy: "round_robin",
      });
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.agentToken = String(req.headers["x-agent-token"] || ""); next(); });
      registerAgentStatusRoutes(app);
      const statusServer = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => statusServer.once("listening", resolve));
      const postStatus = async (token, isRunning) => {
        const res = await fetch("http://127.0.0.1:" + statusServer.address().port + "/api/agent/rule-status", {
          method: "POST",
          headers: { "content-type": "application/json", "x-agent-token": token },
          body: JSON.stringify({ statusType: "tunnel", tunnelId: lbTunnel.id, isRunning }),
        });
        assert.equal(res.status, 200);
      };
      try {
        await Promise.all([postStatus("st-tok-3", true), postStatus("st-tok-4", false)]);
        const lbRow = (await runtime.queryRaw('SELECT "isRunning" FROM "tunnels" WHERE "id" = ?', [lbTunnel.id]))[0];
        assert.equal(Boolean(lbRow.isRunning), true, "DB isRunning must stay synchronized with aggregated multi-exit status");
        await postStatus("st-tok-3", false);
        const lbRowAfterBothDown = (await runtime.queryRaw('SELECT "isRunning" FROM "tunnels" WHERE "id" = ?', [lbTunnel.id]))[0];
        assert.equal(Boolean(lbRowAfterBothDown.isRunning), false);
      } finally {
        statusServer.closeAllConnections();
        await new Promise((resolve) => statusServer.close(resolve));
      }
    } finally {
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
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
