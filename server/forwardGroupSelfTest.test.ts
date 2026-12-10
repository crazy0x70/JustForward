import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("group rule tests follow active host/tunnel members and persist their selected runtime", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-group-selftest-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const mod = file => import(pathToFileURL(path.join(process.cwd(), file)).href);
    const runtime = await mod("server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await mod("server/dbSchema.ts")).ensureDatabaseSchema();
    const db = await mod("server/db.ts");
    const { selfTestRulesRouter } = await mod("server/routers/rules.selfTest.ts");
    const utils = await mod("server/agentRouteUtils.ts");
    const { Router } = await import("express");
    const { registerAgentSelfTestRoutes } = await mod("server/agentSelfTestRoutes.ts");
    const insert = async (table, data) => {
      const keys = Object.keys(data);
      await runtime.executeRaw('INSERT INTO "' + table + '" (' + keys.map(k => '"' + k + '"').join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')', Object.values(data));
    };
    const now = Math.floor(Date.now() / 1000);
    const caller = selfTestRulesRouter.createCaller({ user: { id: 1, role: "user" }, req: { headers: {} }, res: {} });
    const state = async id => db.getForwardTestById(id);
    const start = async () => state((await caller.startSelfTest({ ruleId: 100 })).id);
    const agentRouter = Router();
    registerAgentSelfTestRoutes(agentRouter);
    const route = path => agentRouter.stack.find(layer => layer.route?.path === path).route.stack[0].handle;
    const request = async (path, hostId, body = {}) => {
      let result;
      await route(path)({ agentToken: "token-" + hostId, body }, { json: value => result = value, status: code => { throw new Error("HTTP " + code); } });
      return result;
    };
    try {
      // Agents belong to an enabled administrator; the rule caller stays a regular user.
      await insert("users", { id: 1000, username: "agent-admin", password: "unused", role: "admin", accountEnabled: 1 });
      await insert("users", { id: 1, username: "rule-user", password: "unused", role: "user", accountEnabled: 1 });
      for (let id = 1; id <= 4; id++) await insert("hosts", { id, name: "host-" + id, ip: "198.51.100." + id, ipv4: "198.51.100." + id, userId: 1000, isOnline: 1, agentToken: "token-" + id, lastHeartbeat: id === 1 ? now - 600 : now });
      await insert("forward_groups", { id: 10, name: "failover", groupMode: "failover", groupType: "host", userId: 1, domain: "entry.example.test", activeMemberId: 102, isEnabled: 1, targetIp: "203.0.113.10" });
      for (const [id, hostId, priority] of [[101, 1, 0], [102, 2, 1]]) await insert("forward_group_members", { id, groupId: 10, memberType: "host", hostId, priority, isEnabled: 1 });
      const rule = { userId: 1, name: "my-rule", sourcePort: 18000, targetIp: "203.0.113.10", targetPort: 443, forwardType: "gost", protocol: "tcp", isEnabled: 1, pendingDelete: 0, forwardGroupId: 10 };
      await insert("forward_rules", { ...rule, id: 100, hostId: 1, isForwardGroupTemplate: 1 });
      for (const [id, hostId, memberId] of [[110, 1, 101], [120, 2, 102]]) await insert("forward_rules", { ...rule, id, hostId, forwardGroupRuleId: 100, forwardGroupMemberId: memberId });

      const first = await start();
      assert.equal(first.ruleId, 100, "results belong to the user's logical rule");
      assert.equal(first.hostId, 2, "offline first member must not receive tests after failover");
      assert.equal(first.message, null, "forward-group metadata must not be exposed as an error message");
      const meta = utils.parseSelfTestMeta(first.requestMessage);
      assert.equal(meta.kind, "forward-group");
      assert.equal(meta.runtimeRuleId, 120);
      assert.equal(meta.sourceLabel, "host-2");

      // Recovery must not override the still-active member when auto-failback is off.
      await runtime.executeRaw('UPDATE "hosts" SET "lastHeartbeat" = ? WHERE "id" = 1', [now]);
      assert.equal((await start()).hostId, 2);
      await runtime.executeRaw('UPDATE "forward_groups" SET "activeMemberId" = 101 WHERE "id" = 10');
      const returned = await start();
      assert.equal(returned.hostId, 1, "follow the actual switch back");

      // Changes after enqueue cannot silently re-target a pending test.
      await runtime.executeRaw('UPDATE "forward_rules" SET "targetPort" = 8443 WHERE "id" = 100');
      const pulled = await request("/api/agent/selftest-pull", 2);
      const payload = pulled.selfTests.find(test => test.testId === first.id);
      assert.equal(payload.ruleId, 120);
      assert.equal(payload.targetPort, 443);
      assert.deepEqual(payload, utils.buildMetaAgentSelfTestPayload(first, meta), "heartbeat and dedicated pull share the same snapshot builder");
      await request("/api/agent/selftest-result", 2, { testId: first.id, targetReachable: true, latencyMs: 12 });
      assert.equal((await state(first.id)).status, "success");
      assert.equal((await db.getLatestForwardTest(100, { includeActive: false })).id, first.id);
      assert.equal(utils.parseSelfTestMeta((await state(first.id)).requestMessage).runtimeRuleId, 120);
      assert.equal((await runtime.queryRaw('SELECT "hostId" FROM "tcping_stats" WHERE "ruleId" = 100'))[0].hostId, 2);

      const unauthorized = selfTestRulesRouter.createCaller({ user: { id: 9, role: "user" }, req: { headers: {} }, res: {} });
      await assert.rejects(() => unauthorized.startSelfTest({ ruleId: 100 }), /无权操作/);
      await runtime.executeRaw('UPDATE "hosts" SET "lastHeartbeat" = ? WHERE "id" = 1', [now - 600]);
      await assert.rejects(() => start(), /活动入口/, "do not probe a standby while the actual active route is still offline");
      await runtime.executeRaw('UPDATE "forward_groups" SET "activeMemberId" = 102 WHERE "id" = 10');
      await runtime.executeRaw('UPDATE "forward_rules" SET "pendingDelete" = 1 WHERE "id" = 120');
      await assert.rejects(() => start(), /活动入口/, "never reuse a retired child listener");
      await runtime.executeRaw('UPDATE "forward_rules" SET "pendingDelete" = 0 WHERE "id" = 120');
      await runtime.executeRaw('UPDATE "forward_groups" SET "isEnabled" = 0 WHERE "id" = 10');
      await assert.rejects(() => start(), /停用/);

      // A group without a domain has no singular DDNS route: use an available listener.
      await runtime.executeRaw('UPDATE "forward_groups" SET "isEnabled" = 1, "domain" = NULL, "activeMemberId" = NULL WHERE "id" = 10');
      assert.equal((await start()).hostId, 2);

      // Chain probe settings belong in requestMessage, never in the visible result message.
      await runtime.executeRaw('UPDATE "forward_groups" SET "groupMode" = ? WHERE "id" = 10', ["chain"]);
      const chainFirst = await start();
      assert.equal(chainFirst.message, null);
      const chainRows = await runtime.queryRaw('SELECT "requestMessage", "message" FROM "forward_tests" WHERE "batchId" = ? ORDER BY "id"', [chainFirst.batchId]);
      assert.ok(chainRows.length > 0);
      assert.ok(chainRows.every(row => row.message == null && utils.parseSelfTestMeta(row.requestMessage)?.kind === "forward-chain"));
      // Keep the later tunnel assertions independent from the chain sync.
      await runtime.executeRaw('UPDATE "forward_groups" SET "groupMode" = ?, "targetPort" = ? WHERE "id" = ?', ["failover", 443, 10]);
      await runtime.executeRaw('UPDATE "forward_rules" SET "targetPort" = ? WHERE "id" IN (100, 110, 120)', [443]);

      // Tunnel members must execute the existing tunnel+target test, not direct template testing.
      for (const [id, entryHostId, exitHostId] of [[20, 1, 3], [21, 2, 4]]) await insert("tunnels", { id, name: "tunnel-" + id, entryHostId, exitHostId, userId: 1, listenPort: 19000 + id, mode: "tls", isEnabled: 1 });
      await runtime.executeRaw('UPDATE "forward_groups" SET "groupType" = ?, "groupMode" = ?, "domain" = ?, "activeMemberId" = 102 WHERE "id" = 10', ["tunnel", "failover", "entry.example.test"]);
      for (const [memberId, tunnelId, childId] of [[101, 20, 110], [102, 21, 120]]) {
        await runtime.executeRaw('UPDATE "forward_group_members" SET "memberType" = ?, "hostId" = NULL, "tunnelId" = ? WHERE "id" = ?', ["tunnel", tunnelId, memberId]);
        await runtime.executeRaw('UPDATE "forward_rules" SET "tunnelId" = ? WHERE "id" = ?', [tunnelId, childId]);
      }
      const viaTunnel = await start();
      assert.equal(viaTunnel.hostId, 4, "use the active tunnel's exit to test its target");
      const tunnelMeta = utils.parseSelfTestMeta(viaTunnel.requestMessage);
      assert.equal(tunnelMeta.kind, "forward-via-tunnel");
      assert.equal(tunnelMeta.tunnelId, 21);
      assert.equal(tunnelMeta.entryHostId, 2);
      assert.equal(tunnelMeta.targetPort, 443, "use runtime child parameters, not stale template fields");
      assert.equal(utils.buildMetaAgentSelfTestPayload(viaTunnel, tunnelMeta).tunnelId, 21);

      // Testing must not rewrite the template's metadata or trigger a failover.
      assert.equal((await db.getForwardRuleById(100)).hostId, 1);
      assert.equal((await db.getForwardGroupById(10)).activeMemberId, 102);

      // Direct single-host rule on an offline host fails immediately with a concrete offline reason instead of hanging pending.
      await runtime.executeRaw('UPDATE "hosts" SET "isOnline" = 0, "lastHeartbeat" = ? WHERE "id" = 1', [now - 600]);
      await insert("forward_rules", {
        id: 500, userId: 1, hostId: 1, name: "direct-offline-rule", sourcePort: 18500,
        targetIp: "203.0.113.50", targetPort: 443, forwardType: "gost", protocol: "tcp",
        isEnabled: 1, pendingDelete: 0,
      });
      const directOffline = await state((await caller.startSelfTest({ ruleId: 500 })).id);
      assert.equal(directOffline.status, "failed");
      assert.match(String(directOffline.message || ""), /离线/);
    } finally { await runtime.closeDatabase(); }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(), env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: path.join(directory, "test.db"), JUSTFORWARD_LOG_DIR: path.join(directory, "logs") },
      encoding: "utf8", timeout: 90_000,
    });
      assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("heartbeat delivers Port-Entry secondary-host, Forward-Chain hop, and Failover-Group self-tests with SSE active and claims rows as running", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-hb-group-selftest-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import { EventEmitter } from "node:events";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    import express from "express";
    const mod = file => import(pathToFileURL(path.join(process.cwd(), file)).href);
    const runtime = await mod("server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await mod("server/dbSchema.ts")).ensureDatabaseSchema();
    const db = await mod("server/db.ts");
    const { selfTestRulesRouter } = await mod("server/routers/rules.selfTest.ts");
    const { registerAgentHeartbeatRoute } = await mod("server/agentHeartbeatRoute.ts");
    const { registerAgentSelfTestRoutes } = await mod("server/agentSelfTestRoutes.ts");
    const { registerAgentEventClient } = await mod("server/agentEvents.ts");
    const insert = async (table, data) => {
      const keys = Object.keys(data);
      await runtime.executeRaw('INSERT INTO "' + table + '" (' + keys.map(k => '"' + k + '"').join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')', Object.values(data));
    };
    const now = Math.floor(Date.now() / 1000);
    await insert("users", { id: 1000, username: "agent-admin", password: "unused", role: "admin", accountEnabled: 1 });
    await insert("users", { id: 1, username: "rule-user", password: "unused", role: "user", accountEnabled: 1 });
    for (let id = 1; id <= 3; id++) {
      await insert("hosts", {
        id,
        name: "host-" + id,
        ip: "198.51.100." + id,
        ipv4: "198.51.100." + id,
        userId: 1000,
        isOnline: 1,
        agentVersion: "2.2.250",
        agentToken: "hb-token-" + id,
        lastHeartbeat: now,
      });
    }

    class Stream extends EventEmitter { frames = []; write(f) { this.frames.push(f); return true; } end() {} }
    const sseClients = [1, 2, 3].map(id => registerAgentEventClient(id, "hb-token-" + id, new Stream()));

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.agentToken = String(req.headers["x-agent-token"] || "");
      next();
    });
    registerAgentHeartbeatRoute(app);
    registerAgentSelfTestRoutes(app);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const baseUrl = "http://127.0.0.1:" + server.address().port;

    const postAgent = async (endpoint, hostId, body = {}) => {
      const res = await fetch(baseUrl + endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-token": "hb-token-" + hostId },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      assert.equal(res.status, 200, JSON.stringify(json));
      return json;
    };
    const beat = hostId => postAgent("/api/agent/heartbeat", hostId, { agentVersion: "2.2.250", forceReconcile: true });
    const pull = hostId => postAgent("/api/agent/selftest-pull", hostId, {});
    const report = (hostId, payload) => postAgent("/api/agent/selftest-result", hostId, payload);
    const caller = selfTestRulesRouter.createCaller({ user: { id: 1, role: "user" }, req: { headers: {} }, res: {} });

    try {
      // 1. Failover-Group failed over to member host-2 (template rule 100 belongs to host-1)
      await insert("forward_groups", {
        id: 10, name: "failover-group", groupMode: "failover", groupType: "host",
        userId: 1, domain: "failover.example.test", activeMemberId: 102, isEnabled: 1, targetIp: "203.0.113.10",
      });
      await insert("forward_group_members", { id: 101, groupId: 10, memberType: "host", hostId: 1, priority: 0, isEnabled: 1 });
      await insert("forward_group_members", { id: 102, groupId: 10, memberType: "host", hostId: 2, priority: 1, isEnabled: 1 });
      const baseFailover = {
        userId: 1, name: "failover-rule", sourcePort: 18100, targetIp: "203.0.113.10",
        targetPort: 443, forwardType: "gost", protocol: "tcp", isEnabled: 1, pendingDelete: 0, forwardGroupId: 10,
      };
      await insert("forward_rules", { ...baseFailover, id: 100, hostId: 1, isForwardGroupTemplate: 1 });
      await insert("forward_rules", { ...baseFailover, id: 110, hostId: 1, forwardGroupRuleId: 100, forwardGroupMemberId: 101 });
      await insert("forward_rules", { ...baseFailover, id: 120, hostId: 2, forwardGroupRuleId: 100, forwardGroupMemberId: 102 });

      const startedFailover = await caller.startSelfTest({ ruleId: 100 });
      const hbFailover = await beat(2);
      assert.equal(hbFailover.selfTests.length, 1, "SSE-connected failed-over host-2 must receive selfTest via heartbeat");
      assert.equal(hbFailover.selfTests[0].testId, startedFailover.id);
      assert.equal(hbFailover.selfTests[0].ruleId, 120);
      assert.equal(hbFailover.selfTests[0].targetIp, "203.0.113.10");
      assert.equal(hbFailover.selfTests[0].targetPort, 443);
      assert.equal((await db.getForwardTestById(startedFailover.id)).status, "running", "heartbeat must claim test as running");
      assert.deepEqual((await beat(2)).selfTests, [], "second heartbeat must not re-dispatch running test");
      assert.deepEqual((await pull(2)).selfTests, [], "selftest-pull must not double-dispatch heartbeat-claimed test");
      await report(2, { testId: startedFailover.id, targetReachable: true, latencyMs: 11 });
      assert.equal((await db.getForwardTestById(startedFailover.id)).status, "success");

      // 2. Port-Entry group (groupMode = "port"): secondary host-2 & primary host-1 both receive via heartbeat
      await insert("forward_groups", {
        id: 20, name: "port-entry-group", groupMode: "port", groupType: "host",
        userId: 1, isEnabled: 1, targetIp: "203.0.113.20",
      });
      await insert("forward_group_members", { id: 201, groupId: 20, memberType: "host", hostId: 1, priority: 0, isEnabled: 1 });
      await insert("forward_group_members", { id: 202, groupId: 20, memberType: "host", hostId: 2, priority: 1, isEnabled: 1 });
      const basePortEntry = {
        userId: 1, name: "port-entry-rule", sourcePort: 18200, targetIp: "203.0.113.20",
        targetPort: 8443, forwardType: "gost", protocol: "tcp", isEnabled: 1, pendingDelete: 0, forwardGroupId: 20,
      };
      await insert("forward_rules", { ...basePortEntry, id: 200, hostId: 1, isForwardGroupTemplate: 1 });
      await insert("forward_rules", { ...basePortEntry, id: 210, hostId: 1, forwardGroupRuleId: 200, forwardGroupMemberId: 201 });
      await insert("forward_rules", { ...basePortEntry, id: 220, hostId: 2, forwardGroupRuleId: 200, forwardGroupMemberId: 202 });

      await caller.startSelfTest({ ruleId: 200 });
      const hbPort1 = await beat(1);
      const hbPort2 = await beat(2);
      assert.equal(hbPort1.selfTests.length, 1, "primary port-entry host-1 receives selfTest via heartbeat");
      assert.equal(hbPort2.selfTests.length, 1, "secondary port-entry host-2 receives selfTest via heartbeat");
      assert.equal(hbPort1.selfTests[0].ruleId, 210);
      assert.equal(hbPort2.selfTests[0].ruleId, 220);
      assert.equal(hbPort2.selfTests[0].targetIp, "203.0.113.20");
      assert.equal(hbPort2.selfTests[0].targetPort, 8443);
      await report(1, { testId: hbPort1.selfTests[0].testId, targetReachable: true, latencyMs: 8 });
      await report(2, { testId: hbPort2.selfTests[0].testId, targetReachable: true, latencyMs: 14 });
      assert.equal((await db.getForwardTestById(hbPort1.selfTests[0].testId)).status, "success");
      assert.equal((await db.getForwardTestById(hbPort2.selfTests[0].testId)).status, "success");

      // 3. Forward-Chain (groupMode = "chain"): intermediate hop host-2 receives hop metadata via heartbeat
      await insert("forward_groups", {
        id: 30, name: "chain-group", groupMode: "chain", groupType: "host", forwardType: "gost",
        userId: 1, isEnabled: 1, targetIp: "203.0.113.30",
      });
      await insert("forward_group_members", { id: 301, groupId: 30, memberType: "host", hostId: 1, priority: 0, isEnabled: 1 });
      await insert("forward_group_members", { id: 302, groupId: 30, memberType: "host", hostId: 2, priority: 1, isEnabled: 1 });
      await insert("forward_group_members", { id: 303, groupId: 30, memberType: "host", hostId: 3, priority: 2, isEnabled: 1 });
      await insert("forward_rules", {
        id: 300, userId: 1, hostId: 1, name: "chain-template", sourcePort: 18300,
        targetIp: "203.0.113.30", targetPort: 9443, forwardType: "gost", protocol: "tcp",
        isEnabled: 1, pendingDelete: 0, forwardGroupId: 30, isForwardGroupTemplate: 1,
      });
      await insert("forward_rules", {
        id: 310, userId: 1, hostId: 1, name: "chain-hop-1", sourcePort: 18300,
        targetIp: "198.51.100.2", targetPort: 18300, forwardType: "gost", protocol: "tcp",
        isEnabled: 1, pendingDelete: 0, forwardGroupId: 30, forwardGroupRuleId: 300, forwardGroupMemberId: 301,
      });
      await insert("forward_rules", {
        id: 320, userId: 1, hostId: 2, name: "chain-hop-2", sourcePort: 18300,
        targetIp: "198.51.100.3", targetPort: 18300, forwardType: "gost", protocol: "tcp",
        isEnabled: 1, pendingDelete: 0, forwardGroupId: 30, forwardGroupRuleId: 300, forwardGroupMemberId: 302,
      });
      await insert("forward_rules", {
        id: 330, userId: 1, hostId: 3, name: "chain-hop-3", sourcePort: 18300,
        targetIp: "203.0.113.30", targetPort: 9443, forwardType: "gost", protocol: "tcp",
        isEnabled: 1, pendingDelete: 0, forwardGroupId: 30, forwardGroupRuleId: 300, forwardGroupMemberId: 303,
      });

      await caller.startSelfTest({ ruleId: 300 });
      const hbChain1 = await beat(1);
      const hbChain2 = await beat(2);
      const hbChain3 = await beat(3);
      assert.equal(hbChain1.selfTests.length, 1, "chain entry host-1 receives hop selfTest via heartbeat");
      assert.equal(hbChain2.selfTests.length, 1, "chain intermediate hop host-2 receives hop selfTest via heartbeat");
      assert.equal(hbChain3.selfTests.length, 1, "chain exit hop host-3 receives final target selfTest via heartbeat");
      assert.equal(hbChain1.selfTests[0].method, "tcp");
      assert.equal(hbChain1.selfTests[0].targetPort, 18300);
      assert.equal(hbChain2.selfTests[0].targetIp, "198.51.100.3");
      assert.equal(hbChain2.selfTests[0].method, "tcp");
      assert.equal(hbChain2.selfTests[0].targetPort, 18300);
      assert.equal(hbChain3.selfTests[0].targetIp, "203.0.113.30");
      assert.equal(hbChain3.selfTests[0].method, "tcp");
      assert.equal(hbChain3.selfTests[0].targetPort, 9443);
      for (const [hostId, hb] of [[1, hbChain1], [2, hbChain2], [3, hbChain3]]) {
        assert.equal((await db.getForwardTestById(hb.selfTests[0].testId)).status, "running");
        await report(hostId, { testId: hb.selfTests[0].testId, targetReachable: true, latencyMs: 7 });
        assert.equal((await db.getForwardTestById(hb.selfTests[0].testId)).status, "success");
      }
      const latestRuleChain = await db.getLatestForwardTest(300, { includeActive: false });
      assert.equal(latestRuleChain?.status, "success");
      assert.equal(latestRuleChain?.latencyMs, 21, "rule forward-chain batch must settle total latency across all 3 hops");
      const latestRuleChainPayload = JSON.parse(String(latestRuleChain?.message || "{}"));
      assert.equal(latestRuleChainPayload.kind, "forward-chain-hop-summary");
      assert.equal(latestRuleChainPayload.details?.length, 3);
      const chainStats = await runtime.queryRaw('SELECT "latencyMs", "isTimeout" FROM "forward_group_latency_stats" WHERE "groupId" = 30 ORDER BY "id" DESC LIMIT 1');
      assert.equal(chainStats[0]?.latencyMs, 21);
      assert.equal(Number(chainStats[0]?.isTimeout || 0), 0);

      // 4. Group-level Forward Chain self-test (ruleId=0) must settle durably and remain visible via getLatestForwardGroupTest
      const { runForwardGroupChainSelfTest } = await mod("server/services/forwardGroupService.ts");
      const groupChainStart = await runForwardGroupChainSelfTest(30);
      assert.equal(groupChainStart.pending, true);
      assert.equal(groupChainStart.queued, 2);
      const hbGroupChain1 = await beat(1);
      const hbGroupChain2 = await beat(2);
      assert.equal(hbGroupChain1.selfTests.length, 1);
      assert.equal(hbGroupChain2.selfTests.length, 1);
      assert.equal(hbGroupChain1.selfTests[0].method, "tcp");
      assert.equal(hbGroupChain1.selfTests[0].targetPort, 18300);
      assert.equal(hbGroupChain2.selfTests[0].method, "tcp");
      assert.equal(hbGroupChain2.selfTests[0].targetPort, 18300);
      await report(1, { testId: hbGroupChain1.selfTests[0].testId, targetReachable: true, latencyMs: 9 });
      await report(2, { testId: hbGroupChain2.selfTests[0].testId, targetReachable: true, latencyMs: 11 });
      const latestGroupChain = await db.getLatestForwardGroupTest(30, { includeActive: false });
      assert.equal(latestGroupChain?.status, "success");
      assert.equal(latestGroupChain?.latencyMs, 20);
      const latestGroupChainPayload = JSON.parse(String(latestGroupChain?.message || "{}"));
      assert.equal(latestGroupChainPayload.kind, "forward-chain-hop-summary");
      assert.equal(latestGroupChainPayload.groupId, 30);
      assert.equal(latestGroupChainPayload.details?.length, 2);
    } finally {
      for (const c of sseClients) c.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: path.join(directory, "test.db"), JUSTFORWARD_LOG_DIR: path.join(directory, "logs") },
      encoding: "utf8",
      timeout: 90_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
