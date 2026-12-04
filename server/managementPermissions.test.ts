import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-management-permissions-"));
process.env.DATABASE_TYPE = "sqlite";
process.env.SQLITE_PATH = path.join(directory, "permissions.db");
process.env.DATABASE_CONFIG_PATH = path.join(directory, "database.json");
process.env.JUSTFORWARD_LOG_DIR = path.join(directory, "logs");
process.env.JUSTFORWARD_JWT_SECRET_PATH = path.join(directory, "jwt.secret");
let runtime: typeof import("./dbRuntime");
let hosts: typeof import("./routers/hosts").hostsRouter;
let tunnels: typeof import("./routers/tunnels").tunnelsRouter;
let server: ReturnType<ReturnType<typeof express>["listen"]> | undefined;
const context = (role: "admin" | "user" | null, id = role === "admin" ? 1 : 2) => ({
  user: role ? { id, role, accountEnabled: true, canAddRules: false } : null,
  req: { headers: {}, socket: {} }, res: {}, authSession: null, authFailureReason: null,
}) as any;

before(async () => {
  runtime = await import("./dbRuntime");
  await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH! } });
  await (await import("./dbSchema")).ensureDatabaseSchema();
  for (const [id, role] of [[1, "admin"], [2, "user"], [3, "admin"]] as const) {
    await runtime.insertAndGetId("users", { id, username: `permissions-${id}`, password: "unused", role, accountEnabled: id !== 3, canAddRules: false });
  }
  hosts = (await import("./routers/hosts")).hostsRouter;
  tunnels = (await import("./routers/tunnels")).tunnelsRouter;
});

after(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); }
  await runtime?.closeDatabase();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("ordinary users cannot mint infrastructure or recover tokens, even when they own legacy resources", async () => {
  await runtime.insertAndGetId("hosts", { id: 10, name: "legacy-user-host", ip: "192.0.2.10", userId: 2, agentToken: "legacy-host-secret" });
  await runtime.insertAndGetId("tunnels", { id: 10, name: "legacy-user-tunnel", userId: 2, entryHostId: 10, exitHostId: 10, listenPort: 21000 });
  const userHosts = hosts.createCaller(context("user"));
  const userTunnels = tunnels.createCaller(context("user"));
  const beforeRows = await runtime.queryRaw("SELECT id, name FROM hosts ORDER BY id");
  const attempts = [
    () => userHosts.create({ name: "unauthorized", ip: "192.0.2.20" }),
    () => userHosts.update({ id: 10, name: "forged" }),
    () => userHosts.prepareDelete({ id: 10 }), () => userHosts.deleteImpact({ id: 10 }), () => userHosts.delete({ id: 10 }),
    () => userHosts.getInstallCommand({ hostId: 10 }),
    () => userTunnels.create({ name: "forged", entryHostId: 10, exitHostId: 10 }),
    () => userTunnels.update({ id: 10, name: "forged" }), () => userTunnels.deleteImpact({ id: 10 }), () => userTunnels.delete({ id: 10 }),
    () => userTunnels.test({ id: 10 }),
  ];
  for (const attempt of attempts) await assert.rejects(attempt, { code: "FORBIDDEN" });
  assert.deepEqual(await runtime.queryRaw("SELECT id, name FROM hosts ORDER BY id"), beforeRows);
  assert.equal((await runtime.queryRaw<any>("SELECT name FROM tunnels WHERE id=10"))[0].name, "legacy-user-tunnel");
  const visible = await userHosts.getById({ id: 10 });
  assert.equal(visible?.name, "legacy-user-host");
  assert.equal((visible as any).agentToken, undefined, "read access never discloses the Agent credential");
});

test("administrators retain management access; anonymous and disabled sessions cannot create resources", async () => {
  const created = await hosts.createCaller(context("admin")).create({ name: "admin-host", ip: "192.0.2.11" });
  assert.ok(created.id > 0 && created.agentToken.length === 32);
  await hosts.createCaller(context("admin")).update({ id: created.id, name: "admin-renamed" });
  for (const ctx of [context(null), { ...context("admin"), user: { id: 3, role: "admin", accountEnabled: false }, res: { clearCookie() {} } }]) {
    await assert.rejects(() => hosts.createCaller(ctx).create({ name: "forged", ip: "192.0.2.12" }), { code: "UNAUTHORIZED" });
  }
});

test("ordinary-user or disabled-admin host tokens cannot register; enabled administrator host registration works", async () => {
  const { agentRouter } = await import("./agentRoutes");
  const { encryptPayload, decryptPayload } = await import("./agentCrypto");
  const { panelCryptoNowMs } = await import("./panelClock");
  const app = express(); app.use(express.json()); app.use(agentRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server!.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  await runtime.insertAndGetId("hosts", { name: "disabled-admin-host", ip: "192.0.2.21", userId: 3, agentToken: "disabled-admin-secret" });
  await runtime.insertAndGetId("hosts", { name: "valid-admin-host", ip: "192.0.2.22", userId: 1, agentToken: "valid-admin-secret" });
  for (const [token, expected] of [["legacy-host-secret", 401], ["disabled-admin-secret", 401], ["unknown-token", 401], ["valid-admin-secret", 200]] as const) {
    (await import("./repositories/tokenRepository")).invalidateAgentAuthTokenCandidates();
    const response = await fetch(`http://127.0.0.1:${port}/api/agent/register`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(encryptPayload({ token, ip: "192.0.2.22" }, token, { timestampMs: panelCryptoNowMs() })),
    });
    const raw = await response.json();
    const body = expected === 200 ? decryptPayload(raw, token) : raw;
    assert.equal(response.status, expected, JSON.stringify(body));
  }
});

test("all Agent auth lanes reject untrusted credentials and revocation invalidates a warm cache", async () => {
  const { encryptPayload, agentTokenFingerprint, signAgentAuthProof } = await import("./agentCrypto");
  const { panelCryptoNowMs } = await import("./panelClock");
  const auth = await import("./repositories/tokenRepository");
  const users = await import("./repositories/userRepository");
  const hostRepo = await import("./repositories/hostRepository");
  const port = (server!.address() as { port: number }).port;
  for (const token of ["legacy-host-secret", "disabled-admin-secret", "attacker-chosen-secret"]) {
    assert.equal(await auth.isKnownAgentAuthToken(token), false);
    for (const mode of ["raw", "signed", "no-header", "sync"] as const) {
      const route = mode === "sync" ? "/api/sync" : "/api/agent/heartbeat";
      const envelope = encryptPayload(mode === "sync" ? { path: "/api/agent/heartbeat", payload: {} } : {}, token, { timestampMs: panelCryptoNowMs() });
      const body = JSON.stringify(envelope);
      const ts = panelCryptoNowMs(), nonce = "0123456789abcdef";
      const credential = mode === "signed" ? `v1.${agentTokenFingerprint(token)}.${ts}.${nonce}.${signAgentAuthProof({ token, method: "POST", path: route, ts, nonce, bodyText: body })}` : token;
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: "POST", headers: { "content-type": "application/json", ...(mode !== "no-header" ? { authorization: `Bearer ${credential}` } : {}) }, body,
      });
      assert.equal(response.status, 401, `${mode} must reject an untrusted credential`);
      await response.arrayBuffer();
    }
    const events = await fetch(`http://127.0.0.1:${port}/api/agent/events`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(events.status, 401); await events.arrayBuffer();
  }
  assert.equal(await auth.isKnownAgentAuthToken("valid-admin-secret"), true);
  await users.updateUserRole(1, "user");
  assert.equal(await auth.isKnownAgentAuthToken("valid-admin-secret"), false);
  assert.equal(await hostRepo.getHostByAgentToken("valid-admin-secret"), undefined);
  assert.equal(await auth.getAgentAuthHostIdentity("valid-admin-secret"), undefined);
  await users.updateUserRole(1, "admin");
  assert.equal(await auth.isKnownAgentAuthToken("valid-admin-secret"), true);
  await users.setUserAccountEnabled(1, false);
  assert.equal(await auth.isKnownAgentAuthToken("valid-admin-secret"), false);
  assert.equal(await hostRepo.getHostByAgentToken("valid-admin-secret"), undefined);
  assert.equal(await auth.getAgentAuthHostIdentity("valid-admin-secret"), undefined);
  await users.setUserAccountEnabled(1, true);
  assert.equal(await auth.isKnownAgentAuthToken("valid-admin-secret"), true);
  const host = (await hostRepo.getHostByAgentToken("valid-admin-secret"))!;
  await hostRepo.deleteHost(host.id);
  auth.invalidateAgentAuthTokenCandidates();
  assert.equal(await auth.isKnownAgentAuthToken("valid-admin-secret"), false);
});

test("tunnels auto-resolve exit address/port, enforce port ranges, and scope normal-user /tunnels read-only access without IDOR", async () => {
  const { canPrefetchClientRoute } = await import("../shared/clientRoutes");
  const { forwardGroupsRouter } = await import("./routers/forwardGroups");
  const { clearLinkAccessScopeCache } = await import("./linkAccessView");
  const { databaseHealth } = await import("./databaseHealthState");
  databaseHealth.healthy();

  assert.equal(canPrefetchClientRoute("/tunnels", "user"), true);
  assert.equal(canPrefetchClientRoute("/tunnels", "admin"), true);
  assert.equal(canPrefetchClientRoute("/tunnels"), false);

  const now = Math.floor(Date.now() / 1000);
  await runtime.insertAndGetId("users", { id: 4, username: "scoped-user", password: "unused", role: "user", accountEnabled: true, canAddRules: true });
  await runtime.insertAndGetId("hosts", { id: 51, name: "entry-a", ip: "198.51.100.51", ipv4: "198.51.100.51", userId: 1, isOnline: true, lastHeartbeat: now, portRangeStart: 20000, portRangeEnd: 20100, agentToken: "tok-51" });
  await runtime.insertAndGetId("hosts", { id: 52, name: "entry-b", ip: "198.51.100.52", ipv4: "198.51.100.52", userId: 1, isOnline: true, lastHeartbeat: now, portRangeStart: 20050, portRangeEnd: 20200, agentToken: "tok-52" });
  await runtime.insertAndGetId("hosts", { id: 53, name: "exit-valid", ip: "198.51.100.53", ipv4: "198.51.100.53", userId: 1, isOnline: true, lastHeartbeat: now, portRangeStart: 30000, portRangeEnd: 30050, agentToken: "tok-53" });
  await runtime.insertAndGetId("hosts", { id: 54, name: "exit-placeholder", ip: "unknown", ipv4: "0.0.0.0", ipv6: "::", entryIp: "[::0]", userId: 1, isOnline: true, lastHeartbeat: now, agentToken: "tok-54" });

  const adminTunnels = tunnels.createCaller(context("admin", 1));
  const adminGroups = forwardGroupsRouter.createCaller(context("admin", 1));
  const scopedTunnels = tunnels.createCaller(context("user", 4));
  const scopedGroups = forwardGroupsRouter.createCaller(context("user", 4));

  // Exit host with only placeholder addresses is rejected with actionable Chinese error
  await assert.rejects(
    () => adminTunnels.create({ name: "bad-exit", entryHostIds: [51], exitHostIds: [54], mode: "tls" }),
    /缺少可用连接地址，请先接入 Agent 或在主机监控配置入口 IP/,
  );

  // Port range validation on tunnel create (half-filled, inverted, disjoint from entry host)
  await assert.rejects(
    () => adminTunnels.create({ name: "half-range", entryHostIds: [51], exitHostIds: [53], mode: "tls", portRangeStart: 20010, portRangeEnd: null }),
    /同时填写/,
  );
  await assert.rejects(
    () => adminTunnels.create({ name: "inverted-range", entryHostIds: [51], exitHostIds: [53], mode: "tls", portRangeStart: 20050, portRangeEnd: 20010 }),
    /不能大于/,
  );
  await assert.rejects(
    () => adminTunnels.create({ name: "disjoint-range", entryHostIds: [51], exitHostIds: [53], mode: "tls", portRangeStart: 21000, portRangeEnd: 21010 }),
    /无交集/,
  );

  // Create multi-entry tunnel (creates internal __tunnel_entry_* group) with auto listenPort inside exit policy & null connectHost
  const t1 = await adminTunnels.create({
    name: "assigned-tunnel",
    entryHostIds: [51, 52],
    exitHostIds: [53],
    mode: "tls",
    portRangeStart: 20060,
    portRangeEnd: 20090,
  });
  assert.ok(t1.listenPort >= 30000 && t1.listenPort <= 30050, `listenPort ${t1.listenPort} escaped exit host policy`);
  const t1Row = (await runtime.queryRaw<any>('SELECT "connectHost", "listenPort", "portRangeStart", "portRangeEnd" FROM "tunnels" WHERE "id" = ?', [t1.id]))[0];
  assert.equal(t1Row.connectHost, null);
  assert.equal(Number(t1Row.portRangeStart), 20060);
  assert.equal(Number(t1Row.portRangeEnd), 20090);

  // Seed legacy stale connectHost + verify update clears connectHost and preserves valid listenPort
  await runtime.executeRaw('UPDATE "tunnels" SET "connectHost" = ? WHERE "id" = ?', ["198.51.100.250", t1.id]);
  await adminTunnels.update({ id: t1.id, name: "assigned-tunnel-updated" });
  const t1AfterClean = (await runtime.queryRaw<any>('SELECT "connectHost", "listenPort" FROM "tunnels" WHERE "id" = ?', [t1.id]))[0];
  assert.equal(t1AfterClean.connectHost, null, "update must clear stale connectHost");
  assert.equal(Number(t1AfterClean.listenPort), t1.listenPort, "update must preserve in-policy listenPort on same exit host");

  // Narrowing exit host policy forces re-allocation on update
  await runtime.executeRaw('UPDATE "hosts" SET "portRangeStart" = ?, "portRangeEnd" = ? WHERE "id" = ?', [30100, 30110, 53]);
  await adminTunnels.update({ id: t1.id, name: "assigned-tunnel-reallocated" });
  const t1AfterRealloc = (await runtime.queryRaw<any>('SELECT "listenPort" FROM "tunnels" WHERE "id" = ?', [t1.id]))[0];
  assert.ok(Number(t1AfterRealloc.listenPort) >= 30100 && Number(t1AfterRealloc.listenPort) <= 30110, "out-of-policy listenPort must re-allocate");

  // Active rule blocks narrowing tunnel port range outside its sourcePort
  await runtime.insertAndGetId("forward_rules", {
    id: 501, hostId: 51, name: "busy-rule", forwardType: "gost", protocol: "tcp",
    tunnelId: t1.id, tunnelExitPort: Number(t1AfterRealloc.listenPort),
    sourcePort: 20075, targetIp: "203.0.113.10", targetPort: 443, userId: 1, isEnabled: true,
  });
  await assert.rejects(
    () => adminTunnels.update({ id: t1.id, portRangeStart: 20080, portRangeEnd: 20090 }),
    /busy-rule.*20075/,
  );

  // Create second unassigned tunnel and two port forwards (1 assigned, 1 unassigned)
  const t2 = await adminTunnels.create({ name: "unassigned-tunnel", entryHostIds: [51], exitHostIds: [53], mode: "tls" });
  const g1 = await adminGroups.create({
    name: "assigned-port-forward",
    groupMode: "port",
    groupType: "host",
    forwardType: "iptables",
    protocol: "both",
    portRangeStart: 20010,
    portRangeEnd: 20020,
    members: [{ memberType: "host", hostId: 51, isEnabled: true }],
  });
  const g2 = await adminGroups.create({
    name: "unassigned-port-forward",
    groupMode: "port",
    groupType: "host",
    forwardType: "iptables",
    protocol: "both",
    members: [{ memberType: "host", hostId: 52, isEnabled: true }],
  });

  await runtime.insertAndGetId("user_tunnel_permissions", { userId: 4, tunnelId: t1.id });
  await runtime.insertAndGetId("user_forward_group_permissions", { userId: 4, forwardGroupId: g1.id });
  await runtime.insertAndGetId("tunnel_latency_stats", {
    tunnelId: t1.id, seriesKey: "entry-a->exit-valid", seriesLabel: "internal-host-label:30100",
    latencyMs: 12, isTimeout: false, probeCount: 3, probeSuccesses: 3, recordedAt: new Date(now * 1000),
  });
  clearLinkAccessScopeCache();

  // Normal user /tunnels visibility & counts (excludes unassigned resources and internal __tunnel_entry_* group)
  assert.deepEqual(await scopedTunnels.sectionCounts({}), { tunnels: 1, ports: 1 });
  assert.deepEqual((await scopedTunnels.list()).map((t: any) => Number(t.id)), [t1.id]);
  assert.deepEqual((await scopedTunnels.options()).map((t: any) => Number(t.id)), [t1.id]);
  assert.deepEqual((await scopedTunnels.listPage({ page: 1, pageSize: 12 })).items.map((t: any) => Number(t.id)), [t1.id]);
  const visibleT1 = await scopedTunnels.getById({ id: t1.id }) as any;
  assert.equal(visibleT1?.id, t1.id);
  assert.equal(visibleT1?.entryHost?.portRangeStart, 20000);
  assert.equal(visibleT1?.entryHost?.portRangeEnd, 20100);
  assert.equal(JSON.stringify(visibleT1).includes("tok-51"), false);
  assert.equal(await scopedTunnels.getById({ id: t2.id }), null, "unassigned tunnel getById must return null");

  // Probe statistics & latencySeries ACL + seriesLabel stripping for non-admin
  await assert.rejects(() => scopedTunnels.probeStatistics({ tunnelId: t2.id, hours: 24 }), /permission/i);
  await assert.rejects(() => scopedTunnels.latencySeries({ tunnelId: t2.id, hours: 24 }), /permission/i);
  assert.ok(await scopedTunnels.probeStatistics({ tunnelId: t1.id, hours: 24 }));
  const userSeries = await scopedTunnels.latencySeries({ tunnelId: t1.id, hours: 24 }) as any[];
  assert.ok(userSeries.length > 0);
  assert.equal("seriesLabel" in userSeries[0], false, "seriesLabel must be stripped for non-admin");
  const adminSeries = await adminTunnels.latencySeries({ tunnelId: t1.id, hours: 24 }) as any[];
  assert.equal(adminSeries[0]?.seriesLabel, "internal-host-label:30100");

  // Port forward list & listPage strictly scoped to directly assigned groups and expose portRangeStart/End without tokens
  // Also scope ruleRuntimeStatuses / counts on shared port forwards so non-admin users only see their own template rules
  const g1MemberId = Number((await runtime.queryRaw<any>('SELECT "id" FROM "forward_group_members" WHERE "groupId" = ? LIMIT 1', [g1.id]))[0]?.id);
  await runtime.insertAndGetId("forward_rules", {
    id: 601, hostId: 51, name: "admin-failing-template", forwardType: "iptables", protocol: "tcp",
    forwardGroupId: g1.id, isForwardGroupTemplate: true, sourcePort: 20011, targetIp: "203.0.113.20", targetPort: 443,
    userId: 1, isEnabled: true, isRunning: false,
  });
  await runtime.insertAndGetId("forward_rules", {
    id: 602, hostId: 51, name: "admin-failing-child", forwardType: "iptables", protocol: "tcp",
    forwardGroupId: g1.id, forwardGroupRuleId: 601, forwardGroupMemberId: g1MemberId, isForwardGroupTemplate: false,
    sourcePort: 20011, targetIp: "203.0.113.20", targetPort: 443, userId: 1, isEnabled: true, isRunning: false,
  });
  await runtime.insertAndGetId("forward_rules", {
    id: 603, hostId: 51, name: "user-running-template", forwardType: "iptables", protocol: "tcp",
    forwardGroupId: g1.id, isForwardGroupTemplate: true, sourcePort: 20012, targetIp: "203.0.113.21", targetPort: 443,
    userId: 4, isEnabled: true, isRunning: false,
  });
  await runtime.insertAndGetId("forward_rules", {
    id: 604, hostId: 51, name: "user-running-child", forwardType: "iptables", protocol: "tcp",
    forwardGroupId: g1.id, forwardGroupRuleId: 603, forwardGroupMemberId: g1MemberId, isForwardGroupTemplate: false,
    sourcePort: 20012, targetIp: "203.0.113.21", targetPort: 443, userId: 4, isEnabled: true, isRunning: true,
  });

  const userPortList = await scopedGroups.list() as any[];
  assert.deepEqual(userPortList.map((g) => Number(g.id)), [g1.id]);
  assert.equal(userPortList[0].portRangeStart, 20010);
  assert.equal(userPortList[0].portRangeEnd, 20020);
  assert.equal(userPortList[0].members[0].host.portRangeStart, 20000);
  assert.equal(userPortList[0].members[0].host.portRangeEnd, 20100);
  assert.equal(userPortList[0].templateRuleCount, 1);
  assert.equal(userPortList[0].runtimeStatus, "running");
  assert.equal(userPortList[0].runtimeFailedRuleCount, 0);
  assert.deepEqual(userPortList[0].ruleRuntimeStatuses.map((s: any) => s.templateRuleId), [603]);
  assert.equal("userId" in userPortList[0].ruleRuntimeStatuses[0], false);
  assert.equal(JSON.stringify(userPortList).includes("tok-51"), false);
  const userPortPage = await scopedGroups.listPage({ page: 1, pageSize: 12, groupMode: "port" });
  assert.deepEqual(userPortPage.items.map((g: any) => Number(g.id)), [g1.id]);
  assert.equal(userPortPage.items.some((g: any) => Number(g.id) === g2.id), false);
  assert.deepEqual((userPortPage.items[0] as any).ruleRuntimeStatuses.map((s: any) => s.templateRuleId), [603]);
  assert.equal((userPortPage.items[0] as any).runtimeFailedRuleCount, 0);

  const adminPortList = await adminGroups.list() as any[];
  const adminG1 = adminPortList.find((g) => Number(g.id) === g1.id);
  assert.deepEqual(adminG1.ruleRuntimeStatuses.map((s: any) => s.templateRuleId).sort((a: number, b: number) => a - b), [601, 603]);
  assert.equal(adminG1.runtimeFailedRuleCount, 1);

  // Legacy chain forwardGroup: non-admin is blocked from forwardGroups.test (adminProcedure) and seriesLabel is stripped on latencySeries
  const legacyChainId = await runtime.insertAndGetId("forward_groups", {
    name: "legacy-chain", groupType: "host", groupMode: "chain", targetIp: "0.0.0.0", userId: 1, isEnabled: true,
  });
  await runtime.insertAndGetId("user_forward_group_permissions", { userId: 4, forwardGroupId: legacyChainId });
  await runtime.insertAndGetId("forward_group_latency_stats", {
    groupId: legacyChainId, latencyMs: 18, isTimeout: false, probeCount: 2, probeSuccesses: 2, recordedAt: new Date(now * 1000),
  });
  const userChainSeries = await scopedGroups.latencySeries({ groupId: legacyChainId, hours: 24 }) as any[];
  assert.ok(userChainSeries.length > 0);
  assert.equal("seriesLabel" in userChainSeries[0], false);

  // Realm tunnel update re-allocates out-of-policy existingRuleExitPort (even when primary listenPort stays in-policy)
  const realmTunnel = await adminTunnels.create({
    name: "realm-policy-tunnel",
    entryHostIds: [51],
    exitHostIds: [53],
    mode: "realm_tls",
  });
  assert.ok(realmTunnel.listenPort >= 30100 && realmTunnel.listenPort <= 30110);
  await runtime.insertAndGetId("forward_rules", {
    id: 701, hostId: 51, name: "realm-rule", forwardType: "gost", protocol: "tcp",
    tunnelId: realmTunnel.id, tunnelExitPort: realmTunnel.listenPort === 30100 ? 30101 : 30100,
    sourcePort: 20030, targetIp: "203.0.113.30", targetPort: 443, userId: 1, isEnabled: true,
  });
  await runtime.executeRaw('UPDATE "hosts" SET "portRangeStart" = ?, "portRangeEnd" = ? WHERE "id" = ?', [30200, 30205, 53]);
  await adminTunnels.update({ id: realmTunnel.id, name: "realm-policy-tunnel-reallocated" });
  const realmAfterShift = (await runtime.queryRaw<any>('SELECT "listenPort" FROM "tunnels" WHERE "id" = ?', [realmTunnel.id]))[0];
  const realmRuleAfterShift = (await runtime.queryRaw<any>('SELECT "tunnelExitPort" FROM "forward_rules" WHERE "id" = ?', [701]))[0];
  assert.ok(Number(realmAfterShift.listenPort) >= 30200 && Number(realmAfterShift.listenPort) <= 30205);
  assert.ok(Number(realmRuleAfterShift.tunnelExitPort) >= 30200 && Number(realmRuleAfterShift.tunnelExitPort) <= 30205);
  assert.notEqual(Number(realmRuleAfterShift.tunnelExitPort), Number(realmAfterShift.listenPort));

  // Even when primary listenPort stays within policy, an out-of-policy Realm rule exit port must re-allocate on update
  await runtime.executeRaw('UPDATE "forward_rules" SET "tunnelExitPort" = ? WHERE "id" = ?', [39999, 701]);
  await adminTunnels.update({ id: realmTunnel.id, name: "realm-policy-rule-repaired" });
  const realmRuleAfterRepair = (await runtime.queryRaw<any>('SELECT "tunnelExitPort" FROM "forward_rules" WHERE "id" = ?', [701]))[0];
  assert.ok(Number(realmRuleAfterRepair.tunnelExitPort) >= 30200 && Number(realmRuleAfterRepair.tunnelExitPort) <= 30205);
  assert.notEqual(Number(realmRuleAfterRepair.tunnelExitPort), Number(realmAfterShift.listenPort));

  // Non-admin blocked from tunnels.test, forwardGroups.test, and all mutations
  for (const call of [
    () => scopedTunnels.test({ id: t1.id }),
    () => scopedGroups.test({ groupId: g1.id }),
    () => scopedGroups.test({ groupId: legacyChainId }),
    () => scopedTunnels.create({ name: "x", entryHostId: 51, exitHostId: 53 }),
    () => scopedTunnels.update({ id: t1.id, name: "x" }),
    () => scopedTunnels.delete({ id: t1.id }),
    () => scopedGroups.create({ name: "x", groupMode: "port", groupType: "host", members: [{ memberType: "host", hostId: 51 }] }),
    () => scopedGroups.update({ id: g1.id, name: "x", groupMode: "port", groupType: "host", members: [{ memberType: "host", hostId: 51 }] }),
    () => scopedGroups.toggle({ id: g1.id, isEnabled: false }),
    () => scopedGroups.delete({ id: g1.id }),
  ]) {
    await assert.rejects(call, { code: "FORBIDDEN" });
  }
});
