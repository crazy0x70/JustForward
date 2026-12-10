import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import * as db from "../db";
import { closeDatabase, connectDatabase, executeRaw, insertAndGetId, nowDate, queryRaw } from "../dbRuntime";
import { ensureDatabaseSchema } from "../dbSchema";
import { appRouter } from "../routers";
import { createBackendExpressApp } from "../backendListener";
import { agentTokenFingerprint, decryptPayload, encryptPayload, resetAgentCryptoCaches, signAgentChallengeAuthProof } from "../agentCrypto";
import { resetAgentAuthChallengesForTests } from "../agentAuthChallenge";
import { getHeartbeatFastPathStats, resetHeartbeatFastPathStats } from "../agentHeartbeatRoute";
import { legacyAgentUpgradeCnbAccelerator } from "../agentRouteUtils";
import { CNB_REPO_URL } from "../../shared/releaseSources";
import { createPanelBackupEnvelope, decryptMigrationSnapshotBackup, exportMigrationSnapshot, importMigrationSnapshot } from "../migration";
import { runLegacyMigrationCli } from "../legacyMigrationCli";
import { resetAdminPassword, runResetAdminPasswordCli } from "../resetAdminPasswordCli";
import { createLoginAuthSession } from "../loginSessionService";
import { getAuthSessionIdentity } from "../repositories/sessionRepository";
import { resetTopologyEpoch } from "../topologyEpoch";
import { clearAuthRateLimitStateForTests } from "../authRateLimit";
import { ENV } from "../env";

function mkCtx(user: any = null) {
  const cookiesOut: Record<string, string> = {};
  return {
    cookiesOut,
    ctx: {
      req: { headers: { host: "panel.example.com" }, cookies: {}, socket: { remoteAddress: "127.0.0.1" }, protocol: "http", get: (h: string) => (h.toLowerCase() === "host" ? "panel.example.com" : "") } as any,
      res: { cookie(name: string, val: string) { cookiesOut[name] = val; }, clearCookie() {}, setHeader() {} } as any,
      user, authSession: null, authFailureReason: null,
    },
  };
}

function listenAgentApp(): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(createBackendExpressApp());
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === "object" && addr ? addr.port : 0 });
    });
  });
}

function rawReq(port: number, reqPath: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method: opts.method || "GET", headers: opts.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.from(c)));
      res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function agentSignedPost(port: number, apiPath: string, token: string, payload: Record<string, unknown>) {
  const chRes = await rawReq(port, "/api/agent/auth-challenge?count=1");
  assert.equal(chRes.status, 200);
  const challenge = JSON.parse(chRes.body).challenges[0] as string;
  const env = encryptPayload(payload, token);
  const body = JSON.stringify(env);
  const nonce = Math.random().toString(16).slice(2).padEnd(16, "0").slice(0, 16);
  const sig = signAgentChallengeAuthProof({ token, method: "POST", path: apiPath, bodyText: body, challenge, nonce });
  const auth = `Bearer v2.${agentTokenFingerprint(token)}.${challenge}.${nonce}.${sig}`;
  const res = await rawReq(port, apiPath, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), Authorization: auth },
    body,
  });
  return { status: res.status, data: res.status === 200 ? decryptPayload(JSON.parse(res.body), token) : JSON.parse(res.body) };
}

test("behavioral: end-to-end setup, auth/sessions, hosts, encrypted agent lifecycle, tunnels, forward groups & billing", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-behav-e2e-"));
  const dbPath = path.join(tmpDir, "e2e.sqlite");
  const prevSqlite = ENV.sqlitePath;
  const prevDbType = ENV.databaseType;
  const prevDbCfg = ENV.databaseConfigPath;
  ENV.sqlitePath = dbPath;
  ENV.databaseType = "sqlite";
  ENV.databaseConfigPath = path.join(tmpDir, "database.json");
  let agentSrv: { server: http.Server; port: number } | null = null;

  try {
    await closeDatabase();
    resetTopologyEpoch();
    resetAgentCryptoCaches();
    resetAgentAuthChallengesForTests();
    clearAuthRateLimitStateForTests();
    resetHeartbeatFastPathStats();

    // 1. Bootstrap & default admin seeding.
    const init = await db.initDatabase();
    assert.equal(init.ready, true);
    assert.equal(init.hasAdmin, true);
    await db.setSetting("authCaptchaEnabled", "false");

    // 2. Auth login, initial password change, user creation & permission grant.
    const loginCtx = mkCtx(null);
    const anon = appRouter.createCaller(loginCtx.ctx);
    const loggedIn = await anon.auth.login({ username: db.DEFAULT_ADMIN_USERNAME, password: db.DEFAULT_ADMIN_PASSWORD });
    assert.equal(loggedIn.username, db.DEFAULT_ADMIN_USERNAME);
    assert.equal(loggedIn.mustChangePassword, true);

    let admin = await db.getUserByUsername(db.DEFAULT_ADMIN_USERNAME);
    assert.ok(admin);
    const initialAdminCaller = appRouter.createCaller(mkCtx(admin).ctx);
    await assert.rejects(() => initialAdminCaller.users.list(), (e: any) => e?.message === "PASSWORD_CHANGE_REQUIRED");
    await initialAdminCaller.auth.completeInitialPassword({ newPassword: "NewStrongPassword!2026" });
    admin = await db.getUserByUsername(db.DEFAULT_ADMIN_USERNAME);
    assert.equal(Boolean((admin as any).mustChangePassword), false);
    const adminCaller = appRouter.createCaller(mkCtx(admin).ctx);

    const createdUser = await adminCaller.users.create({ username: "alice", password: "AlicePassword123", name: "Alice", canAddRules: true });
    await adminCaller.users.updateTrafficSettings({ userId: createdUser.id, trafficLimit: 100_000, maxRules: 10, maxPorts: 10, canAddRules: true });

    // 3. Hosts, direct port-forward rule, GOST/Realm/JustForward tunnels & forward groups (port + failover + chain).
    const h1 = await adminCaller.hosts.create({ name: "HK-Entry", ip: "198.51.100.11", hostType: "master", portRangeStart: 10000, portRangeEnd: 30000 });
    const h2 = await adminCaller.hosts.create({ name: "JP-Exit", ip: "198.51.100.22", hostType: "slave", portRangeStart: 10000, portRangeEnd: 30000 });
    const host1 = await db.getHostById(h1.id) as any;
    const host2 = await db.getHostById(h2.id) as any;
    assert.ok(host1?.agentToken && host2?.agentToken);

    await adminCaller.users.setHostPermissions({ userId: createdUser.id, hostIds: [h1.id] });

    // Create GOST (tls, mwss) and Realm (realm_tls) tunnels.
    const gostTun = await adminCaller.tunnels.create({ name: "GOST-TLS", entryHostId: h1.id, exitHostId: h2.id, mode: "tls", trafficMultiplier: 150 });
    const realmTun = await adminCaller.tunnels.create({ name: "Realm-TLS", entryHostId: h1.id, exitHostId: h2.id, mode: "realm_tls", trafficMultiplier: 100 });
    const mwssTun = await adminCaller.tunnels.create({ name: "GOST-MWSS", entryHostId: h1.id, exitHostId: h2.id, mode: "mwss", trafficMultiplier: 100 });
    assert.ok(gostTun.id > 0 && realmTun.id > 0 && mwssTun.id > 0);
    await adminCaller.users.setTunnelPermissions({ userId: createdUser.id, tunnelIds: [gostTun.id] });

    // Create Port Forward Group via router + Failover & Chain groups via DB service layer.
    const portGroup = await adminCaller.forwardGroups.create({
      name: "Edge-Port-Group", groupMode: "port", groupType: "host", forwardType: "gost", protocol: "both",
      members: [{ memberType: "host", hostId: h1.id, priority: 0, isEnabled: true }],
    });
    assert.ok(portGroup.id > 0);
    const failoverGroupId = await db.createForwardGroup({
      name: "Failover-Group", groupMode: "failover", groupType: "host", forwardType: "gost", protocol: "both",
      sourcePort: 0, targetIp: "203.0.113.5", targetPort: 443, isEnabled: true, userId: admin!.id,
    } as any, [{ memberType: "host", hostId: h1.id, priority: 0, isEnabled: true } as any, { memberType: "host", hostId: h2.id, priority: 1, isEnabled: true } as any]);
    const chainGroupId = await db.createForwardGroup({
      name: "Chain-Group", groupMode: "chain", groupType: "host", forwardType: "gost", protocol: "both",
      sourcePort: 0, targetIp: "203.0.113.6", targetPort: 443, isEnabled: true, userId: admin!.id,
    } as any, [{ memberType: "host", hostId: h1.id, priority: 0, isEnabled: true } as any, { memberType: "host", hostId: h2.id, priority: 1, isEnabled: true } as any]);
    assert.ok(failoverGroupId > 0 && chainGroupId > 0);

    // Create direct port-forward rule + tunnel-backed rule for Alice, plus group template rule for Admin.
    const alice = await db.getUserById(createdUser.id);
    const aliceCaller = appRouter.createCaller(mkCtx(alice).ctx);
    const directRule = await aliceCaller.rules.create({
      name: "Alice-Direct", hostId: h1.id, forwardType: "gost", protocol: "both", sourcePort: 15001, targetIp: "1.1.1.1", targetPort: 443,
    });
    const tunnelRule = await aliceCaller.rules.create({
      name: "Alice-Tunnel", tunnelId: gostTun.id, forwardType: "gost", protocol: "both", sourcePort: 15002, targetIp: "8.8.8.8", targetPort: 443,
    });
    const groupRule = await adminCaller.rules.create({
      name: "Group-Template-Rule", forwardGroupId: portGroup.id, forwardType: "gost", protocol: "both", sourcePort: 15003, targetIp: "9.9.9.9", targetPort: 443,
    });
    assert.ok(directRule.id > 0 && tunnelRule.id > 0 && groupRule.id > 0);

    // 4. Real Express HTTP encrypted Agent lifecycle: register -> heartbeat (full + steady fast-path) -> status -> traffic (idempotent + quota!).
    agentSrv = await listenAgentApp();
    const installId = "a".repeat(64);
    const reg = await agentSignedPost(agentSrv.port, "/api/agent/register", host1.agentToken, {
      token: host1.agentToken, installationId: installId, osInfo: "Linux 6.6", cpuInfo: "x86_64", memoryTotal: 4096, agentVersion: "0.0.7",
    });
    assert.equal(reg.status, 200);
    assert.equal(reg.data.hostId, h1.id);

    // First heartbeat compiles full desiredState (actions + configRevision + configHash + stateSignatures).
    const hb1 = await agentSignedPost(agentSrv.port, "/api/agent/heartbeat", host1.agentToken, {
      agentVersion: "0.0.7", agentBootId: "boot-h1", defaultNetworkInterface: "eth0", installationId: installId,
    });
    assert.equal(hb1.status, 200);
    assert.equal(hb1.data.success, true);
    assert.ok(Array.isArray(hb1.data.desiredState?.actions) && hb1.data.desiredState.actions.length >= 2, `Expected compiled desiredState actions, got ${hb1.data.desiredState?.actions?.length}`);
    assert.ok(hb1.data.desiredState.configRevision >= 1 && hb1.data.desiredState.configHash);

    // Next heartbeat matching applied revision/hash/signatures: hits steady-state O(1) fast path!
    resetHeartbeatFastPathStats();
    const hb2 = await agentSignedPost(agentSrv.port, "/api/agent/heartbeat", host1.agentToken, {
      agentVersion: "0.0.7", agentBootId: "boot-h1", defaultNetworkInterface: "eth0", installationId: installId,
      agentLastReceivedRevision: hb1.data.desiredState.configRevision, agentLastAppliedRevision: hb1.data.desiredState.configRevision,
      agentLastReceivedHash: hb1.data.desiredState.configHash, agentLastAppliedHash: hb1.data.desiredState.configHash,
      stateSignatures: hb1.data.stateSignatures,
    });
    assert.equal(hb2.status, 200);
    assert.equal(hb2.data.success, true);
    assert.deepEqual(hb2.data.actions, []);
    assert.equal(hb2.data.desiredState, undefined);
    assert.ok(getHeartbeatFastPathStats().hits >= 1, "Steady heartbeat must hit O(1) fast path");

    // Rule status update & batch status update.
    const st1 = await agentSignedPost(agentSrv.port, "/api/agent/rule-status", host1.agentToken, {
      ruleId: directRule.id, isRunning: true, sourcePort: 15001, targetPort: 443, issuedAt: Date.now(), installationId: installId,
    });
    assert.equal(st1.status, 200);
    assert.equal(Boolean((await db.getForwardRuleById(directRule.id))?.isRunning), true);

    // Traffic report with idempotent duplicate retry & quota limit enforcement.
    const trafficPayload = {
      reportId: "rep-001", producerId: "prod-h1", installationId: installId,
      stats: [{ ruleId: directRule.id, bytesIn: 20_000, bytesOut: 30_000, connections: 5 }],
    };
    const tr1 = await agentSignedPost(agentSrv.port, "/api/agent/traffic", host1.agentToken, trafficPayload);
    assert.equal(tr1.status, 200);
    const aliceAfter1 = await db.getUserById(createdUser.id) as any;
    assert.equal(Number(aliceAfter1.trafficUsed), 50_000);

    // Replay same reportId -> strictly idempotent (no double-billing!).
    const trDup = await agentSignedPost(agentSrv.port, "/api/agent/traffic", host1.agentToken, trafficPayload);
    assert.equal(trDup.status, 200);
    assert.equal(Number((await db.getUserById(createdUser.id) as any).trafficUsed), 50_000);

    // Exceed Alice's 100_000 byte trafficLimit -> forward access automatically disabled!
    const trOver = await agentSignedPost(agentSrv.port, "/api/agent/traffic", host1.agentToken, {
      reportId: "rep-002", producerId: "prod-h1", installationId: installId,
      stats: [{ ruleId: directRule.id, bytesIn: 40_000, bytesOut: 40_000, connections: 3 }],
    });
    assert.equal(trOver.status, 200);
    const aliceAfterOver = await db.getUserById(createdUser.id) as any;
    assert.equal(Number(aliceAfterOver.trafficUsed), 130_000);
    assert.equal(Boolean(aliceAfterOver.canAddRules), false, "Exceeding trafficLimit must disable forward access");

    // 5. Encrypted Backup & Restore roundtrip into a brand-new SQLite DB.
    const snap = await exportMigrationSnapshot("https://panel.example.com", { dataScope: "essential" });
    const encBackup = createPanelBackupEnvelope(snap, "BackupPass!2026");
    assert.equal(encBackup.encrypted, true);
    assert.throws(() => decryptMigrationSnapshotBackup(JSON.stringify(encBackup), "WrongPassword!"), /密码错误|损坏/);
    const decrypted = decryptMigrationSnapshotBackup(JSON.stringify(encBackup), "BackupPass!2026");
    assert.equal(decrypted.tables.hosts.length, 2);

    const restoreDbPath = path.join(tmpDir, "restored.sqlite");
    await closeDatabase();
    ENV.sqlitePath = restoreDbPath;
    await connectDatabase({ type: "sqlite", sqlite: { path: restoreDbPath } });
    await ensureDatabaseSchema();
    const imported = await importMigrationSnapshot(decrypted, { targetPanelUrl: "https://restored.example.com" });
    assert.equal(imported.success, true);
    assert.equal(imported.hostCount, 2);
    assert.equal((await db.getHosts()).length, 2);
    assert.equal((await db.getTunnels()).length, 3);
  } finally {
    if (agentSrv) await new Promise<void>((r) => agentSrv!.server.close(() => r()));
    await closeDatabase();
    ENV.sqlitePath = prevSqlite;
    ENV.databaseType = prevDbType;
    ENV.databaseConfigPath = prevDbCfg;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("behavioral: legacy migration CLI & reset-admin-password CLI end-to-end", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-behav-cli-"));
  const dbPath = path.join(tmpDir, "cli.sqlite");
  try {
    await closeDatabase();
    await connectDatabase({ type: "sqlite", sqlite: { path: dbPath } });
    await ensureDatabaseSchema();

    const now = nowDate();
    const adminId = await insertAndGetId("users", {
      username: "cli-admin", password: "old-password-hash", role: "admin", accountEnabled: false,
      mustChangePassword: true, browserSessionToken: "legacy-raw-token-abc", createdAt: now, updatedAt: now, lastSignedIn: now,
    });
    const hostId = await insertAndGetId("hosts", { name: "h1", ip: "198.51.100.3", agentToken: "tok-cli-1", userId: adminId, createdAt: now, updatedAt: now });
    await insertAndGetId("tunnels", { name: "old-nginx", userId: adminId, entryHostId: hostId, exitHostId: hostId, mode: "nginx_tls", listenPort: 24100, createdAt: now, updatedAt: now });
    await db.setSetting("forwardProtocols", JSON.stringify({ gost: true, nginx_tls: true }));
    await createLoginAuthSession({ userId: adminId, sid: "cli-sid-1", kind: "browser", expiresAt: new Date(Date.now() + 3600_000) });

    // 1. Legacy migration CLI --help, check (--json), --apply, and idempotent re-check.
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));
    try {
      await runLegacyMigrationCli(["--help"]);
      assert.ok(logs.join("\n").includes("migrate-legacy.js"));
      logs.length = 0;

      await runLegacyMigrationCli(["--sqlite", dbPath, "--json"]);
      const checkOut = JSON.parse(logs.join("\n"));
      assert.equal(checkOut.mode, "check");
      assert.equal(checkOut.report.legacyTunnelModes, 1);
      assert.equal(checkOut.report.forwardProtocols.state, "pending");
      assert.ok(checkOut.report.pendingChanges >= 2);
      logs.length = 0;

      await runLegacyMigrationCli(["--sqlite", dbPath, "--apply", "--json"]);
      const applyOut = JSON.parse(logs.join("\n"));
      assert.equal(applyOut.mode, "apply");
      assert.equal(applyOut.result.applied.tunnelModes, 1);
      assert.equal(applyOut.result.applied.forwardProtocols, 1);
      assert.equal(applyOut.result.after.pendingChanges, 0);
      logs.length = 0;

      await runResetAdminPasswordCli(["--help"]);
      assert.ok(logs.join("\n").includes("reset-admin-password.js"));
    } finally { console.log = origLog; }

    // 2. resetAdminPassword resets password, enables account, clears mustChangePassword & revokes sessions.
    const resetRes = await resetAdminPassword({ selector: "cli-admin", newPassword: "ResetStrongPassword!99", enableAccount: true });
    assert.equal(resetRes.username, "cli-admin");
    assert.equal(resetRes.accountEnabled, true);
    assert.ok(await db.authenticateUser("cli-admin", "ResetStrongPassword!99"));
    const revoked = await getAuthSessionIdentity(adminId, "cli-sid-1", "browser");
    assert.equal(revoked?.session ?? null, null, "Existing auth sessions must be revoked after password reset");
    const migratedTunnels = await queryRaw<{ mode: string }>(`SELECT "mode" FROM "tunnels" WHERE "name" = ?`, ["old-nginx"]);
    assert.equal(migratedTunnels[0]?.mode, "nginx_stream");
    void executeRaw;
  } finally {
    await closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("behavioral: legacyAgentUpgradeCnbAccelerator unlocks CNB fallback only for <=0.0.6 Mainland China/unknown hosts", () => {
  assert.equal(legacyAgentUpgradeCnbAccelerator({ agentVersion: "0.0.6", geoCountryCode: "CN" }, CNB_REPO_URL), CNB_REPO_URL);
  assert.equal(legacyAgentUpgradeCnbAccelerator({ agentVersion: "v0.0.5", geoCountryCode: null }, CNB_REPO_URL), CNB_REPO_URL);
  assert.equal(legacyAgentUpgradeCnbAccelerator({ agentVersion: "", geoCountryCode: "cn" }, CNB_REPO_URL), CNB_REPO_URL);
  assert.equal(legacyAgentUpgradeCnbAccelerator({ agentVersion: "0.0.6", geoCountryCode: "US", geoCountryCodeOverride: "CN" }, CNB_REPO_URL), CNB_REPO_URL);
  assert.equal(legacyAgentUpgradeCnbAccelerator({ agentVersion: "0.0.6", geoCountryCode: "US" }, CNB_REPO_URL), undefined);
  assert.equal(legacyAgentUpgradeCnbAccelerator({ agentVersion: "0.0.6", geoCountryCode: "CN", geoCountryCodeOverride: "SG" }, CNB_REPO_URL), undefined);
  assert.equal(legacyAgentUpgradeCnbAccelerator({ agentVersion: "0.0.7", geoCountryCode: "CN" }, CNB_REPO_URL), undefined);
  assert.equal(legacyAgentUpgradeCnbAccelerator({ agentVersion: "0.0.8", geoCountryCode: null }, CNB_REPO_URL), undefined);
  assert.equal(legacyAgentUpgradeCnbAccelerator({ agentVersion: "dev", geoCountryCode: "CN" }, CNB_REPO_URL), undefined);
});
