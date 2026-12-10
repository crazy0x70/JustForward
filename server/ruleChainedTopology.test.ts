import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildRuleTunnelProbeResult } from "./ruleTunnelProbeResult";

test("buildRuleTunnelProbeResult subtracts downstream raw latency on dnatPassthrough hops", () => {
  const mkRow = (id: number, request: Record<string, unknown>, latencyMs: number) => {
    const requestMessage = JSON.stringify({ tunnelId: 10, pathKeys: ["cp-1"], ...request });
    return { id, ruleId: 101, hostId: id, requestMessage, message: requestMessage, status: "success", latencyMs };
  };
  const rows = [
    mkRow(1, { edgeKey: "e0", kind: "tunnel-hop", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 3, routeLabel: "深圳 -> 香港" }, 12),
    mkRow(2, { edgeKey: "e1", kind: "forward-via-tunnel", fromHostId: 2, toHostId: 3, hopIndex: 1, hopCount: 3, routeLabel: "香港 -> 东京", dnatPassthrough: true, nextEdgeKeys: ["e2"] }, 80),
    mkRow(3, { edgeKey: "e2", kind: "forward-via-tunnel", fromHostId: 3, toHostId: null, hopIndex: 2, hopCount: 3, routeLabel: "东京 -> 目标 1.1.1.1:443" }, 50),
  ];

  const result = buildRuleTunnelProbeResult(rows)!;
  assert.equal(result.status, "success");
  assert.equal(result.latencyMs, 92, "total must be 12 + (80 - 50) + 50 = 92 without double-counting downstream 50ms");
  const details = JSON.parse(result.message).details;
  assert.deepEqual(details.map((detail: any) => detail.latencyMs), [12, 30, 50]);

  // Order-independent DAG memoization: downstream edge row precedes upstream dnatPassthrough row.
  const outOfOrderRows = [rows[0], rows[2], rows[1]];
  const outOfOrderResult = buildRuleTunnelProbeResult(outOfOrderRows)!;
  assert.equal(outOfOrderResult.latencyMs, 92);
  const outOfOrderDetails = JSON.parse(outOfOrderResult.message).details;
  assert.deepEqual(outOfOrderDetails.map((detail: any) => detail.latencyMs), [12, 50, 30]);
});

test("buildRuleTunnelProbeResult preserves explicit null fromHostId on same-host virtual rule nodes", () => {
  const mkRow = (id: number, hostId: number, request: Record<string, unknown>, latencyMs: number) => {
    const requestMessage = JSON.stringify({ tunnelId: 10, pathKeys: ["cp-1"], ...request });
    return { id, ruleId: 101, hostId, requestMessage, message: requestMessage, status: "success", latencyMs };
  };
  const rows = [
    mkRow(1, 1, { edgeKey: "e0", kind: "tunnel-hop", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 3, routeLabel: "深圳 -> 香港" }, 10),
    mkRow(2, 2, { edgeKey: "e1", kind: "forward-via-tunnel", fromHostId: 2, toHostId: null, hopIndex: 1, hopCount: 3, routeLabel: "香港 -> 香港本机端口转发 (:20002)" }, 1),
    mkRow(3, 2, { edgeKey: "e2", kind: "forward-via-tunnel", fromHostId: null, toHostId: 4, hopIndex: 2, hopCount: 3, routeLabel: "香港本机端口转发 (:20002) -> 洛杉矶" }, 140),
  ];
  const result = buildRuleTunnelProbeResult(rows)!;
  assert.equal(result.status, "success");
  assert.equal(result.latencyMs, 151);
  const details = JSON.parse(result.message).details;
  assert.equal(details[2].fromHostId, null);
  assert.equal(details[2].toHostId, 4);
});

test("chained tunnel-to-port-forward, tunnel-to-tunnel-to-port-forward, same-host loopback, DNAT, cycle guard, and ACL isolation", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-chained-topo-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const mod = (file) => import(pathToFileURL(path.join(process.cwd(), file)).href);
    const runtime = await mod("server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await mod("server/dbSchema.ts")).ensureDatabaseSchema();
    const db = await mod("server/db.ts");
    const { selfTestRulesRouter } = await mod("server/routers/rules.selfTest.ts");
    const { Router } = await import("express");
    const { registerAgentSelfTestRoutes } = await mod("server/agentSelfTestRoutes.ts");

    const router = Router();
    registerAgentSelfTestRoutes(router);
    const agentRequest = async (route, hostId, body = {}) => {
      let result;
      await router.stack.find((layer) => layer.route?.path === route).route.stack[0].handle(
        { agentToken: "token-" + hostId, body },
        { json: (value) => { result = value; }, status: (code) => { throw new Error("HTTP " + code); } },
      );
      return result;
    };

    const adminCaller = selfTestRulesRouter.createCaller({ user: { id: 1, role: "admin" }, req: { headers: {} }, res: {} });
    const userACaller = selfTestRulesRouter.createCaller({ user: { id: 2, role: "user" }, req: { headers: {} }, res: {} });
    const rowsForBatch = (batchId) => runtime.queryRaw('SELECT * FROM forward_tests WHERE batchId = ? ORDER BY id', [batchId]);
    const reportRow = (row, latencyMs) => agentRequest("/api/agent/selftest-result", row.hostId, {
      testId: row.id,
      targetReachable: true,
      latencyMs,
    });

    try {
      await runtime.insertAndGetId("users", { id: 1, username: "admin", password: "x", role: "admin", accountEnabled: true });
      await runtime.insertAndGetId("users", { id: 2, username: "alice", password: "x", role: "user", accountEnabled: true });
      await runtime.insertAndGetId("users", { id: 3, username: "bob", password: "x", role: "user", accountEnabled: true });

      const hostDefs = [
        { id: 1, name: "深圳入口", ip: "198.51.100.1", ipv4: "198.51.100.1", geoCountryCode: "CN", geoCountryName: "中国", geoRegion: "深圳" },
        { id: 2, name: "香港中转", ip: "198.51.100.2", ipv4: "198.51.100.2", geoCountryCode: "HK", geoCountryName: "中国香港", geoRegion: "香港" },
        { id: 3, name: "东京节点", ip: "198.51.100.3", ipv4: "198.51.100.3", geoCountryCode: "US", geoCountryCodeOverride: "JP", geoCountryName: "美国", geoEmoji: "🇺🇸", geoRegion: "旧金山" },
        { id: 4, name: "洛杉矶落地", ip: "198.51.100.4", ipv4: "198.51.100.4", geoCountryCode: "US", geoCountryName: "美国", geoRegion: "洛杉矶" },
        { id: 5, name: "管理员私密内网机", ip: "198.51.100.5", ipv4: "198.51.100.5", geoCountryCode: "SG", geoCountryName: "新加坡", geoRegion: "新加坡" },
      ];
      for (const h of hostDefs) {
        await runtime.insertAndGetId("hosts", { ...h, userId: 1, isOnline: true, agentToken: "token-" + h.id });
      }

      // Tunnels: T10 (1->2), T11 (2->3)
      await runtime.insertAndGetId("tunnels", { id: 10, userId: 1, name: "深港隧道", entryHostId: 1, exitHostId: 2, listenPort: 40001, mode: "tls", isEnabled: true });
      await runtime.insertAndGetId("tunnels", { id: 11, userId: 1, name: "港日隧道", entryHostId: 2, exitHostId: 3, listenPort: 40002, mode: "tls", isEnabled: true });

      // Port Forward Groups:
      // G20: Realm on Host 3
      await runtime.insertAndGetId("forward_groups", { id: 20, userId: 1, name: "东京Realm端口转发", groupMode: "port", groupType: "host", forwardType: "realm", targetIp: "1.1.1.1", targetPort: 443, isEnabled: true });
      await runtime.insertAndGetId("forward_group_members", { id: 201, groupId: 20, memberType: "host", hostId: 3, priority: 0, isEnabled: true });

      // G21: iptables DNAT on Host 3
      await runtime.insertAndGetId("forward_groups", { id: 21, userId: 1, name: "东京iptables端口转发", groupMode: "port", groupType: "host", forwardType: "iptables", targetIp: "1.0.0.1", targetPort: 443, isEnabled: true });
      await runtime.insertAndGetId("forward_group_members", { id: 211, groupId: 21, memberType: "host", hostId: 3, priority: 0, isEnabled: true });

      // G22: Realm on Host 2 (same-host loopback target)
      await runtime.insertAndGetId("forward_groups", { id: 22, userId: 1, name: "香港本机端口转发", groupMode: "port", groupType: "host", forwardType: "realm", targetIp: "198.51.100.4", targetPort: 8443, isEnabled: true });
      await runtime.insertAndGetId("forward_group_members", { id: 221, groupId: 22, memberType: "host", hostId: 2, priority: 0, isEnabled: true });

      // Port-forward template rules + their synced child rules
      await runtime.insertAndGetId("forward_rules", {
        id: 200, userId: 1, hostId: 3, name: "东京落地转发", forwardGroupId: 20, isForwardGroupTemplate: true,
        forwardType: "realm", protocol: "tcp", sourcePort: 20001, targetIp: "1.1.1.1", targetPort: 443, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 2001, userId: 1, hostId: 3, name: "东京落地转发-child", forwardGroupId: 20, forwardGroupRuleId: 200, forwardGroupMemberId: 201,
        isForwardGroupTemplate: false, forwardType: "realm", protocol: "tcp", sourcePort: 20001, targetIp: "1.1.1.1", targetPort: 443, isEnabled: true,
      });

      await runtime.insertAndGetId("forward_rules", {
        id: 201, userId: 1, hostId: 3, name: "东京DNAT转发", forwardGroupId: 21, isForwardGroupTemplate: true,
        forwardType: "iptables", protocol: "tcp", sourcePort: 20002, targetIp: "1.0.0.1", targetPort: 443, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 2011, userId: 1, hostId: 3, name: "东京DNAT转发-child", forwardGroupId: 21, forwardGroupRuleId: 201, forwardGroupMemberId: 211,
        isForwardGroupTemplate: false, forwardType: "iptables", protocol: "tcp", sourcePort: 20002, targetIp: "1.0.0.1", targetPort: 443, isEnabled: true,
      });

      await runtime.insertAndGetId("forward_rules", {
        id: 202, userId: 1, hostId: 2, name: "香港本机落地", forwardGroupId: 22, isForwardGroupTemplate: true,
        forwardType: "realm", protocol: "tcp", sourcePort: 20003, targetIp: "198.51.100.4", targetPort: 8443, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 2021, userId: 1, hostId: 2, name: "香港本机落地-child", forwardGroupId: 22, forwardGroupRuleId: 202, forwardGroupMemberId: 221,
        isForwardGroupTemplate: false, forwardType: "realm", protocol: "tcp", sourcePort: 20003, targetIp: "198.51.100.4", targetPort: 8443, isEnabled: true,
      });

      // Scenario 1: Cross-host Tunnel -> Realm Port Forward (101 -> 200)
      await runtime.insertAndGetId("forward_rules", {
        id: 101, userId: 1, hostId: 1, tunnelId: 10, name: "深港日专线",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 10001, targetIp: "198.51.100.3", targetPort: 20001, isEnabled: true,
      });

      const topo1 = await adminCaller.linkTopology({ ruleId: 101 });
      assert.equal(topo1.isChained, true);
      assert.deepEqual(topo1.chainItems.map((i) => [i.ruleId, i.routeType]), [[101, "tunnel"], [200, "port"]]);
      assert.equal(topo1.finalTarget, "1.1.1.1:443");
      assert.equal(topo1.plannedSegments.length, 3);
      assert.deepEqual(topo1.plannedSegments.map((s) => [s.from, s.to]), [
        ["深圳入口", "香港中转"],
        ["香港中转", "东京节点"],
        ["东京节点", "目标 1.1.1.1:443"],
      ]);
      assert.equal(topo1.nodeMeta["1"]?.agentToken, undefined, "must never expose agentToken");
      assert.equal(topo1.nodeMeta["3"]?.countryCode, "JP", "geoCountryCodeOverride must override automatic countryCode");
      assert.equal(topo1.nodeMeta["3"]?.emoji, "🇯🇵", "geoCountryCodeOverride must override stale automatic emoji");
      assert.ok(Array.isArray(topo1.nodeTooltips["东京节点"]?.items) && topo1.nodeTooltips["东京节点"].items.length === 1);

      const start1 = await adminCaller.startSelfTest({ ruleId: 101 });
      assert.equal(start1.queued, 3);
      const row1 = await db.getForwardTestById(start1.id);
      const batch1 = await rowsForBatch(row1.batchId);
      assert.deepEqual(batch1.map((r) => r.hostId), [1, 2, 3]);
      for (const r of batch1) {
        const pulled = await agentRequest("/api/agent/selftest-pull", r.hostId);
        assert.equal(pulled.selfTests.some((t) => t.testId === r.id), true);
      }
      await reportRow(batch1[0], 11);
      await reportRow(batch1[1], 38);
      const partial1 = await adminCaller.latestTest({ ruleId: 101, includeActive: true });
      assert.equal(partial1.status, "running");
      await reportRow(batch1[2], 7);
      const done1 = await adminCaller.latestTest({ ruleId: 101, includeActive: false });
      assert.equal(done1.status, "success");
      assert.equal(done1.latencyMs, 56, "11 + 38 + 7 = 56");
      const stats1 = await runtime.queryRaw('SELECT * FROM tcping_stats WHERE ruleId = 101');
      assert.equal(stats1.length, 1);
      assert.equal(Number(stats1[0].latencyMs), 56);

      // Scenario 2: Cross-host Tunnel -> iptables Port Forward (102 -> 201)
      // With TCP probing, the bridge hop traverses kernel DNAT to the downstream target,
      // so raw latency (80ms = 30ms hop + 50ms downstream) has downstream 50ms subtracted cleanly.
      await runtime.insertAndGetId("forward_rules", {
        id: 102, userId: 1, hostId: 1, tunnelId: 10, name: "深港DNAT专线",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 10002, targetIp: "198.51.100.3", targetPort: 20002, isEnabled: true,
      });
      const start2 = await adminCaller.startSelfTest({ ruleId: 102 });
      const batch2 = await rowsForBatch((await db.getForwardTestById(start2.id)).batchId);
      assert.equal(batch2.length, 3);
      assert.equal(JSON.parse(batch2[1].requestMessage).method, "tcp");
      assert.equal(JSON.parse(batch2[1].requestMessage).dnatPassthrough, true);
      for (const r of batch2) await agentRequest("/api/agent/selftest-pull", r.hostId);
      await reportRow(batch2[0], 12);
      await reportRow(batch2[1], 80);
      await reportRow(batch2[2], 50);
      const done2 = await adminCaller.latestTest({ ruleId: 102, includeActive: false });
      assert.equal(done2.status, "success");
      assert.equal(done2.latencyMs, 92, "TCP DNAT passthrough subtracts downstream 50ms: 12 + (80 - 50) + 50 = 92");
      assert.deepEqual(JSON.parse(done2.message).details.map((d) => d.latencyMs), [12, 30, 50]);

      // Scenario 3: Multi-stage Tunnel 1 -> Tunnel 2 -> Port Forward (103 -> 104 -> 200)
      await runtime.insertAndGetId("forward_rules", {
        id: 104, userId: 1, hostId: 2, tunnelId: 11, name: "港日接力隧道",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 10004, targetIp: "198.51.100.3", targetPort: 20001, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 103, userId: 1, hostId: 1, tunnelId: 10, name: "三级串联专线",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 10003, targetIp: "198.51.100.2", targetPort: 10004, isEnabled: true,
      });
      const topo3 = await adminCaller.linkTopology({ ruleId: 103 });
      assert.equal(topo3.isChained, true);
      assert.deepEqual(topo3.chainItems.map((i) => [i.ruleId, i.routeType]), [
        [103, "tunnel"],
        [104, "tunnel"],
        [200, "port"],
      ]);
      assert.equal(topo3.plannedSegments.length, 4);
      assert.deepEqual(topo3.plannedSegments.map((s) => [s.from, s.to]), [
        ["深圳入口", "香港中转"],
        ["香港中转", "东京节点"],
        ["东京节点", "东京落地转发 (:20001)"],
        ["东京落地转发 (:20001)", "目标 1.1.1.1:443"],
      ]);
      assert.equal(topo3.plannedSegments[3].fromHostId, null, "outgoing edge from virtual node keeps fromHostId=null");
      const start3 = await adminCaller.startSelfTest({ ruleId: 103 });
      const batch3 = await rowsForBatch((await db.getForwardTestById(start3.id)).batchId);
      assert.deepEqual(batch3.map((r) => r.hostId), [1, 2, 3, 3]);
      for (const hid of [1, 2, 3]) await agentRequest("/api/agent/selftest-pull", hid);
      await reportRow(batch3[0], 10);
      await reportRow(batch3[1], 35);
      await reportRow(batch3[2], 1);
      await reportRow(batch3[3], 8);
      const done3 = await adminCaller.latestTest({ ruleId: 103, includeActive: false });
      assert.equal(done3.status, "success");
      assert.equal(done3.latencyMs, 54);

      // Scenario 4: Same-host Loopback Tunnel -> Port Forward (105 -> 202 via 127.0.0.1:20003)
      await runtime.insertAndGetId("forward_rules", {
        id: 105, userId: 1, hostId: 1, tunnelId: 10, name: "同机回环串联",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 10005, targetIp: "127.0.0.1", targetPort: 20003, isEnabled: true,
      });
      const topo4 = await adminCaller.linkTopology({ ruleId: 105 });
      assert.equal(topo4.isChained, true);
      assert.deepEqual(topo4.chainItems.map((i) => i.ruleId), [105, 202]);
      assert.deepEqual(topo4.plannedSegments.map((s) => [s.from, s.to, s.fromHostId, s.toHostId]), [
        ["深圳入口", "香港中转", 1, 2],
        ["香港中转", "香港本机落地 (:20003)", 2, null],
        ["香港本机落地 (:20003)", "洛杉矶落地", null, 4],
      ]);
      const start4 = await adminCaller.startSelfTest({ ruleId: 105 });
      const batch4 = await rowsForBatch((await db.getForwardTestById(start4.id)).batchId);
      assert.deepEqual(batch4.map((r) => r.hostId), [1, 2, 2]);
      for (const hid of [1, 2]) await agentRequest("/api/agent/selftest-pull", hid);
      await reportRow(batch4[0], 11);
      await reportRow(batch4[1], 1);
      await reportRow(batch4[2], 138);
      const done4 = await adminCaller.latestTest({ ruleId: 105, includeActive: false });
      assert.equal(done4.status, "success");
      assert.equal(done4.latencyMs, 150);

      // Scenario 5A: Cycle guard (301 -> 302 -> 301) must terminate cleanly
      await runtime.insertAndGetId("forward_rules", {
        id: 301, userId: 1, hostId: 1, tunnelId: 10, name: "循环规则A",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 30001, targetIp: "198.51.100.2", targetPort: 30002, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 302, userId: 1, hostId: 2, tunnelId: 11, name: "循环规则B",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 30002, targetIp: "198.51.100.1", targetPort: 30001, isEnabled: true,
      });
      const cycleTopo = await adminCaller.linkTopology({ ruleId: 301 });
      assert.equal(cycleTopo.isChained, true);
      assert.deepEqual(cycleTopo.chainItems.map((i) => i.ruleId), [301, 302], "must stop before re-entering visited rule 301");

      // Scenario 5B: Tenant ACL isolation (Alice's rule targeting Bob's private port-forward rule)
      await runtime.insertAndGetId("user_tunnel_permissions", { userId: 2, tunnelId: 10 });
      await runtime.insertAndGetId("user_forward_group_permissions", { userId: 2, forwardGroupId: 22 });
      await runtime.insertAndGetId("forward_rules", {
        id: 401, userId: 3, hostId: 3, name: "Bob私密端口转发",
        forwardType: "realm", protocol: "tcp", sourcePort: 40401, targetIp: "9.9.9.9", targetPort: 443, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 402, userId: 2, hostId: 1, tunnelId: 10, name: "Alice规则",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 40402, targetIp: "198.51.100.3", targetPort: 40401, isEnabled: true,
      });
      const aliceTopo = await userACaller.linkTopology({ ruleId: 402 });
      assert.equal(aliceTopo.isChained, false, "non-admin user must not resolve another user's private rule");
      const aliceStart = await userACaller.startSelfTest({ ruleId: 402 });
      const aliceBatch = await rowsForBatch((await db.getForwardTestById(aliceStart.id)).batchId);
      assert.deepEqual(aliceBatch.map((r) => r.hostId), [1, 2], "must not dispatch probe onto Bob's host 3");

      // Scenario 5C: Non-admin user chaining own rules must not discover unauthorized admin-only host metadata via final targetIp
      await runtime.insertAndGetId("forward_rules", {
        id: 403, userId: 2, hostId: 2, name: "Alice本机端口转发", forwardGroupId: 22, isForwardGroupTemplate: true,
        forwardType: "realm", protocol: "tcp", sourcePort: 40403, targetIp: "198.51.100.5", targetPort: 9443, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 4031, userId: 2, hostId: 2, name: "Alice本机端口转发-child", forwardGroupId: 22, forwardGroupRuleId: 403, forwardGroupMemberId: 221,
        isForwardGroupTemplate: false, forwardType: "realm", protocol: "tcp", sourcePort: 40403, targetIp: "198.51.100.5", targetPort: 9443, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 404, userId: 2, hostId: 1, tunnelId: 10, name: "Alice串联探测规则",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 40404, targetIp: "127.0.0.1", targetPort: 40403, isEnabled: true,
      });
      const aliceChainedTopo = await userACaller.linkTopology({ ruleId: 404 });
      assert.equal(aliceChainedTopo.isChained, true);
      const lastSegment = aliceChainedTopo.plannedSegments[aliceChainedTopo.plannedSegments.length - 1];
      assert.equal(lastSegment.toHostId, null, "must not bind final target to unauthorized admin-only host");
      assert.equal(lastSegment.to, "目标 198.51.100.5:9443", "must not leak unauthorized admin host name");
      assert.equal(aliceChainedTopo.nodeMeta["5"], undefined, "must not expose unauthorized admin host metadata");

      // Scenario 6: Chained UDP Tunnel -> UDP Forward Chain preserves "connect" method on chain hops
      await runtime.insertAndGetId("forward_groups", {
        id: 23, userId: 1, name: "日美UDP转发链", groupMode: "chain", groupType: "host",
        forwardType: "realm", targetIp: "8.8.8.8", targetPort: 53, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_group_members", { id: 231, groupId: 23, memberType: "host", hostId: 3, priority: 0, isEnabled: true });
      await runtime.insertAndGetId("forward_group_members", { id: 232, groupId: 23, memberType: "host", hostId: 4, priority: 1, isEnabled: true });
      await runtime.insertAndGetId("forward_rules", {
        id: 500, userId: 1, hostId: 3, name: "UDP链模板", forwardGroupId: 23, isForwardGroupTemplate: true,
        forwardType: "realm", protocol: "udp", sourcePort: 20500, targetIp: "8.8.8.8", targetPort: 53, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 5001, userId: 1, hostId: 3, name: "UDP链-1", forwardGroupId: 23, forwardGroupRuleId: 500, forwardGroupMemberId: 231,
        isForwardGroupTemplate: false, forwardType: "realm", protocol: "udp", sourcePort: 20500, targetIp: "198.51.100.4", targetPort: 20500, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 5002, userId: 1, hostId: 4, name: "UDP链-2", forwardGroupId: 23, forwardGroupRuleId: 500, forwardGroupMemberId: 232,
        isForwardGroupTemplate: false, forwardType: "realm", protocol: "udp", sourcePort: 20500, targetIp: "8.8.8.8", targetPort: 53, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 501, userId: 1, hostId: 1, tunnelId: 10, name: "UDP隧道串联链",
        forwardType: "gost-tunnel", protocol: "udp", sourcePort: 10501, targetIp: "198.51.100.3", targetPort: 20500, isEnabled: true,
      });
      const udpChainTopo = await adminCaller.linkTopology({ ruleId: 501 });
      assert.equal(udpChainTopo.isChained, true);
      assert.deepEqual(
        udpChainTopo.plannedSegments.map((s) => s.method),
        ["tcp", "connect", "connect", "connect"],
        "tunnel hop uses tcp while UDP bridge, chain hop, and final target preserve connect",
      );

      // Scenario 7 (#23): External entryGroup on a chain with [host 3, host 5] where upstream targets ONLY host 3
      // must NOT append an unrelated hop-0 edge from host 5 -> chain hop.
      await runtime.insertAndGetId("forward_groups", {
        id: 24, userId: 1, name: "多入口组", groupMode: "entry", groupType: "host",
        forwardType: "realm", targetIp: "0.0.0.0", isEnabled: true,
      });
      await runtime.insertAndGetId("forward_group_members", { id: 241, groupId: 24, memberType: "host", hostId: 3, priority: 0, isEnabled: true });
      await runtime.insertAndGetId("forward_group_members", { id: 242, groupId: 24, memberType: "host", hostId: 5, priority: 1, isEnabled: true });
      await runtime.insertAndGetId("forward_groups", {
        id: 25, userId: 1, name: "外部入口转发链", groupMode: "chain", groupType: "host", entryGroupId: 24,
        forwardType: "realm", targetIp: "1.1.1.1", targetPort: 443, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_group_members", { id: 251, groupId: 25, memberType: "host", hostId: 4, priority: 0, isEnabled: true });
      await runtime.insertAndGetId("forward_rules", {
        id: 600, userId: 1, hostId: 3, name: "外部入口链模板", forwardGroupId: 25, isForwardGroupTemplate: true,
        forwardType: "realm", protocol: "tcp", sourcePort: 20600, targetIp: "1.1.1.1", targetPort: 443, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 6001, userId: 1, hostId: 3, name: "外部入口-3", forwardGroupId: 25, forwardGroupRuleId: 600, forwardGroupMemberId: 241,
        isForwardGroupTemplate: false, forwardType: "realm", protocol: "tcp", sourcePort: 20600, targetIp: "198.51.100.4", targetPort: 20600, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 6002, userId: 1, hostId: 5, name: "外部入口-5", forwardGroupId: 25, forwardGroupRuleId: 600, forwardGroupMemberId: 242,
        isForwardGroupTemplate: false, forwardType: "realm", protocol: "tcp", sourcePort: 20600, targetIp: "198.51.100.4", targetPort: 20600, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 6003, userId: 1, hostId: 4, name: "链出口-4", forwardGroupId: 25, forwardGroupRuleId: 600, forwardGroupMemberId: 251,
        isForwardGroupTemplate: false, forwardType: "realm", protocol: "tcp", sourcePort: 20600, targetIp: "1.1.1.1", targetPort: 443, isEnabled: true,
      });
      await runtime.insertAndGetId("forward_rules", {
        id: 601, userId: 1, hostId: 1, tunnelId: 10, name: "仅指向入口3的串联规则",
        forwardType: "gost-tunnel", protocol: "tcp", sourcePort: 10601, targetIp: "198.51.100.3", targetPort: 20600, isEnabled: true,
      });
      const extEntryTopo = await adminCaller.linkTopology({ ruleId: 601 });
      assert.equal(extEntryTopo.isChained, true);
      assert.equal(
        extEntryTopo.plannedSegments.some((s) => s.fromHostId === 5 || s.toHostId === 5),
        false,
        "unrelated entry-group host 5 must not be appended to host 3's chained topology",
      );
      assert.deepEqual(
        extEntryTopo.plannedSegments.map((s) => [s.fromHostId, s.toHostId]),
        [[1, 2], [2, 3], [3, 4], [4, null]],
      );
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
        JUSTFORWARD_TEST_DB: path.join(directory, "chained.db"),
        JUSTFORWARD_LOG_DIR: directory,
      },
      encoding: "utf8",
      timeout: 90_000,
    });
    assert.equal(result.status, 0, `${result.stderr || result.stdout}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
