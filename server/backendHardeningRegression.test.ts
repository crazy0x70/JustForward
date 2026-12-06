import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isRestrictedIp } from "./ssrf";
import { encryptPayload, isEncryptedEnvelope } from "./agentCrypto";
import { supportsAgentFeature } from "./agentRouteUtils";
import {
  createPanelBackupEnvelope,
  decryptMigrationSnapshotBackup,
  type MigrationSnapshot,
} from "./migration";
import { generateInstallScript } from "./agentInstallScripts";
import { castInteger } from "./dbCompat";
import {
  buildTunnelRuleLatencyProbe,
  validateTunnelRuleLatencyReport,
} from "./ruleLatency";

test("ssrf isRestrictedIp blocks canonical, expanded, mapped, NAT64, 6to4, Teredo and private IPv6 forms", () => {
  const blocked = [
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::0001",
    "0:0:0:0:0:0:0:0",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:0001",
    "::ffff:10.0.0.1",
    "::127.0.0.1",
    "64:ff9b::127.0.0.1",
    "64:ff9b:1::10.0.0.1",
    "2002:7f00:1::",
    "2001::1",
    "100::1",
    "fe80::1",
    "fe90::1%eth0",
    "fec0::1",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "2001:db8::1",
  ];
  for (const ip of blocked) {
    assert.equal(isRestrictedIp(ip, false), true, `expected ${ip} to be restricted`);
  }

  const allowed = [
    "8.8.8.8",
    "1.1.1.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
  ];
  for (const ip of allowed) {
    assert.equal(isRestrictedIp(ip, false), false, `expected ${ip} to be allowed`);
  }
});

test("agentCrypto isEncryptedEnvelope requires a non-negative safe integer timestamp", () => {
  const valid = encryptPayload({ ok: true }, "secret-token-1234", { timestampMs: 1_700_000_000_000 });
  assert.equal(isEncryptedEnvelope(valid), true);
  assert.equal(isEncryptedEnvelope({ ...valid, ts: 1_700_000_000_000.5 }), false);
  assert.equal(isEncryptedEnvelope({ ...valid, ts: -1 }), false);
  assert.equal(isEncryptedEnvelope({ ...valid, ts: Number.NaN }), false);
  assert.equal(isEncryptedEnvelope({ ...valid, ts: Number.POSITIVE_INFINITY }), false);
  assert.equal(isEncryptedEnvelope({ ...valid, ts: "1700000000000" }), false);
});

test("supportsAgentFeature distinguishes legacy 2.2.x agents from JustForward 0.x and dev agents", () => {
  assert.equal(supportsAgentFeature("dev", "2.2.187"), true);
  assert.equal(supportsAgentFeature("dev", "2.2.187", "0.1.0"), true);
  assert.equal(supportsAgentFeature("0.0.1-rc", "2.2.187"), true);
  assert.equal(supportsAgentFeature("0.0.1-rc", "2.2.171"), true);
  assert.equal(supportsAgentFeature("0.0.2", "2.2.199"), true);
  assert.equal(supportsAgentFeature("2.2.170", "2.2.171"), false);
  assert.equal(supportsAgentFeature("2.2.171", "2.2.171"), true);
  assert.equal(supportsAgentFeature("0.0.0-alpha", "2.2.187"), false);
  assert.equal(supportsAgentFeature("0.0.0-alpha", "2.2.187", "0.0.1"), false);
});

test("decryptMigrationSnapshotBackup rejects truncated GCM parameters and malformed tables", () => {
  const source: MigrationSnapshot = {
    version: 1,
    exportedAt: 2_000_000,
    tables: { users: [{ id: 1, username: "admin" }] },
  };
  const encrypted = createPanelBackupEnvelope(source, "strong-pass-1234");
  assert.equal(encrypted.encrypted, true);

  // Truncated auth tag (12 bytes instead of 16)
  assert.throws(
    () => decryptMigrationSnapshotBackup(JSON.stringify({ ...encrypted, tag: Buffer.alloc(12).toString("base64") }), "strong-pass-1234"),
    /格式无效|损坏/,
  );
  // Truncated IV (8 bytes instead of 12)
  assert.throws(
    () => decryptMigrationSnapshotBackup(JSON.stringify({ ...encrypted, iv: Buffer.alloc(8).toString("base64") }), "strong-pass-1234"),
    /格式无效|损坏/,
  );
  // Truncated salt (8 bytes instead of 16)
  assert.throws(
    () => decryptMigrationSnapshotBackup(
      JSON.stringify({ ...encrypted, kdf: { ...encrypted.kdf, salt: Buffer.alloc(8).toString("base64") } }),
      "strong-pass-1234",
    ),
    /格式无效|损坏/,
  );
  // Array instead of plain object for tables
  assert.throws(
    () => decryptMigrationSnapshotBackup(JSON.stringify({ version: 1, exportedAt: 1, tables: [] })),
    /无效/,
  );
});

test("buildTunnelRuleLatencyProbe topologyKey matches validateTunnelRuleLatencyReport for domain targets", () => {
  const rule = { id: 42, targetIp: "example.com", targetPort: 443, protocol: "tcp", tunnelId: 7 };
  const tunnel = { id: 7, entryHostId: 1, exitHostId: 2, mode: "realm_tls" };
  const probe = buildTunnelRuleLatencyProbe({
    hostId: 2,
    rule,
    tunnel,
    targetIp: "93.184.216.34",
  });
  assert.ok(probe);
  assert.equal(probe.targetIp, "93.184.216.34");
  const validated = validateTunnelRuleLatencyReport({
    hostId: 2,
    rule,
    tunnel,
    report: {
      method: probe.method,
      targetPort: 443,
      topologyKey: probe.topologyKey,
    },
  });
  assert.equal(validated, true);
});

test("generateInstallScript preserves proxy env, explicit upgrade overrides, full uninstall cleanup and realm failure exit", () => {
  const script = generateInstallScript("https://panel.example.com", {
    defaultToken: "tok-123",
  });
  assert.match(script, /configure_proxy_env\(\)/);
  assert.match(script, /export JUSTFORWARD_AGENT_PROXY http_proxy=/);
  assert.match(script, /PANEL_URL_EXPLICIT="true"/);
  assert.match(script, /TOKEN_EXPLICIT="true"/);
  assert.match(script, /nft delete table inet justforward/);
  assert.match(script, /rm -f "\$GO_AGENT_BIN" "\$\{GO_AGENT_BIN\}\.bak" "\$RUNTIME_BIN" "\$\{RUNTIME_BIN\}\.bak"/);
  assert.match(script, /return 1/);
  assert.match(script, /JUSTFORWARD_CURL_LOW_SPEED_TIME/);
});

test("castInteger emits 64-bit BIGINT on PostgreSQL, SIGNED on MySQL, and INTEGER on SQLite", () => {
  assert.equal(castInteger("x", "postgresql"), "CAST(x AS BIGINT)");
  assert.equal(castInteger("x", "mysql"), "CAST(x AS SIGNED)");
  assert.equal(castInteger("x", "sqlite"), "CAST(x AS INTEGER)");
});

test("migration import deduplicates tunnels/groups/rules on incremental re-import and silently ignores legacy tables and unknown columns", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-migration-hardening-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    const rt = await import("./server/dbRuntime.ts");
    const schema = await import("./server/dbSchema.ts");
    const migration = await import("./server/migration.ts");
    await rt.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await schema.ensureDatabaseSchema();
    try {
      const now = Math.floor(Date.now() / 1000);
      const insert = (table, row) => rt.executeRaw(
        'INSERT INTO "' + table + '" (' + Object.keys(row).map(k => '"' + k + '"').join(",") + ') VALUES (' + Object.keys(row).map(() => "?").join(",") + ')',
        Object.values(row),
      );
      await insert("users", { id: 1, username: "admin", password: "hash-value", role: "admin" });
      await insert("hosts", { id: 1, name: "entry-a", ip: "198.51.100.1", userId: 1, agentToken: "tok-entry-a" });
      await insert("hosts", { id: 2, name: "exit-a", ip: "198.51.100.2", userId: 1, agentToken: "tok-exit-a" });
      await insert("tunnels", { id: 1, name: "tun-a", entryHostId: 1, exitHostId: 2, mode: "realm_tls", listenPort: 30001, userId: 1, isEnabled: 1 });
      await insert("forward_groups", { id: 1, name: "grp-a", groupMode: "port", groupType: "host", targetIp: "", userId: 1, isEnabled: 1 });
      await insert("forward_group_members", { id: 1, groupId: 1, memberType: "host", hostId: 1, priority: 0, isEnabled: 1 });
      await insert("forward_rules", { id: 1, hostId: 1, name: "rule-a", forwardType: "gost", protocol: "tcp", tunnelId: 1, tunnelExitPort: 35001, sourcePort: 25001, targetIp: "203.0.113.10", targetPort: 443, userId: 1, isEnabled: 1 });

      const exported = await migration.exportMigrationSnapshot();
      // Inject legacy tables, legacy settings, and unknown/removed columns into snapshot
      exported.tables.support_tickets = [{ id: 1, userId: 1, title: "legacy ticket" }];
      exported.tables.announcements = [{ id: 1, title: "legacy notice", content: "old" }];
      exported.tables.users = exported.tables.users.map((u) => ({
        ...u,
        supportTicketNotificationSubscribed: true,
        maliciousInjectedCol: "DROP TABLE users",
      }));
      exported.tables.system_settings = [
        ...(exported.tables.system_settings || []),
        { key: "sidebarMenu", value: '{"tickets":true}', updatedAt: now },
        { key: "customSidebarPages", value: '[]', updatedAt: now },
        { key: "supportTicketsEnabled", value: "true", updatedAt: now },
        { key: "personalizationTheme", value: "ink", updatedAt: now },
      ];

      const result = await migration.importMigrationSnapshot(exported);
      assert.equal(result.mode, "incremental");
      assert.equal(result.reused.tunnels, 1, "tunnels should be reused instead of duplicated");
      assert.equal(result.reused.forward_groups, 1, "forward_groups should be reused instead of duplicated");
      assert.equal(result.reused.forward_group_members, 1, "forward_group_members should be reused");
      assert.equal(result.reused.forward_rules, 1, "forward_rules should be reused instead of duplicated");

      for (const table of ["tunnels", "forward_groups", "forward_group_members", "forward_rules"]) {
        const [{ c }] = await rt.queryRaw('SELECT COUNT(*) AS c FROM "' + table + '"');
        assert.equal(Number(c), 1, table + " must not have duplicate rows after incremental re-import");
      }
      const legacySettingRows = await rt.queryRaw(
        'SELECT "key" FROM "system_settings" WHERE "key" IN (?, ?, ?, ?)',
        ["sidebarMenu", "customSidebarPages", "supportTicketsEnabled", "personalizationTheme"],
      );
      assert.equal(legacySettingRows.length, 0, "legacy dead settings must be skipped on import");
    } finally {
      await rt.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        JUSTFORWARD_TEST_DB: path.join(directory, "panel.db"),
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
      },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Realm tunnel multi-entry port conflicts, traffic accounting, heartbeat guard/probe contracts, status/protocol-block routes, and rule edit preservation", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-realm-hardening-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import express from "express";
    const rt = await import("./server/dbRuntime.ts");
    const schema = await import("./server/dbSchema.ts");
    await rt.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await schema.ensureDatabaseSchema();
    const db = await import("./server/db.ts");
    const { registerAgentHeartbeatRoute } = await import("./server/agentHeartbeatRoute.ts");
    const { registerAgentStatusRoutes } = await import("./server/agentStatusRoutes.ts");
    const { trafficAccountingHostIds } = await import("./server/agentReportRoutes.ts");
    const { tunnelsRouter } = await import("./server/routers/tunnels.ts");
    const { crudRulesRouter } = await import("./server/routers/rules.crud.ts");

    const now = Math.floor(Date.now() / 1000);
    const insert = (table, row) => rt.executeRaw(
      'INSERT INTO "' + table + '" (' + Object.keys(row).map(k => '"' + k + '"').join(",") + ') VALUES (' + Object.keys(row).map(() => "?").join(",") + ')',
      Object.values(row),
    );
    await insert("users", { id: 1, username: "admin", password: "hash-value", role: "admin" });
    await insert("hosts", { id: 1, name: "entry-1", ip: "198.51.100.1", ipv4: "198.51.100.1", entryIp: "198.51.100.1", userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: "0.0.1-rc", agentToken: "tok-e1" });
    await insert("hosts", { id: 2, name: "entry-2", ip: "198.51.100.2", ipv4: "198.51.100.2", entryIp: "198.51.100.2", userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: "0.0.1-rc", agentToken: "tok-e2" });
    await insert("hosts", { id: 3, name: "exit-1", ip: "198.51.100.3", ipv4: "198.51.100.3", entryIp: "198.51.100.3", userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: "0.0.1-rc", agentToken: "tok-x1" });
    await insert("forward_groups", { id: 10, name: "entry-group", groupMode: "entry", groupType: "host", targetIp: "", userId: 1, isEnabled: 1 });
    await insert("forward_group_members", { id: 11, groupId: 10, memberType: "host", hostId: 1, priority: 0, isEnabled: 1 });
    await insert("forward_group_members", { id: 12, groupId: 10, memberType: "host", hostId: 2, priority: 1, isEnabled: 1 });
    await insert("tunnels", {
      id: 20, name: "realm-multi-entry", entryHostId: 1, entryGroupId: 10, exitHostId: 3,
      mode: "realm_tls", listenPort: 32000, userId: 1, isEnabled: 1, blockHttp: 1,
    });
    await insert("forward_rules", {
      id: 30, hostId: 1, name: "realm-rule", forwardType: "gost", protocol: "both",
      tunnelId: 20, tunnelExitPort: 38080, sourcePort: 28080, targetIp: "203.0.113.50", targetPort: 443,
      rateLimitMbps: 25, userId: 1, isEnabled: 1, isRunning: 0,
    });

    // 1. Multi-entry port conflict detection must catch secondary entry host (entry-2)
    assert.equal(await db.isPortUsedOnHost(2, 28080), true, "secondary entry host port must be detected as used");
    assert.equal(await db.isPortUsedOnHost(2, 28081), false, "unrelated port on secondary entry host must be free");

    // 2. Realm tunnel traffic accounting must include both entry hosts
    const tunnelRow = await db.getTunnelById(20);
    const ruleRow = await db.getForwardRuleById(30);
    const accountingHosts = trafficAccountingHostIds(
      ruleRow,
      tunnelRow,
      new Set([1, 2]),
      undefined,
    );
    assert.ok(accountingHosts.has(1) && accountingHosts.has(2), "Realm tunnel traffic must account on all entry hosts");

    // 3. Spin up express agent router for heartbeat, rule-status, and protocol-block
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.agentToken = String(req.headers["x-agent-token"] || "");
      next();
    });
    registerAgentHeartbeatRoute(app);
    registerAgentStatusRoutes(app);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const baseUrl = "http://127.0.0.1:" + server.address().port;

    try {
      // Entry-1 heartbeat
      const entryRes = await fetch(baseUrl + "/api/agent/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-token": "tok-e1" },
        body: JSON.stringify({ agentVersion: "0.0.1-rc", forceReconcile: true }),
      });
      const entryBody = await entryRes.json();
      assert.equal(entryRes.status, 200, JSON.stringify(entryBody));

      const entryRuleAction = (entryBody.desiredState?.actions || []).find((a) => a.ruleId === 30 && a.op === "apply");
      assert.ok(entryRuleAction, "entry heartbeat must emit apply action for Realm tunnel rule 30");
      assert.equal(entryRuleAction.sourcePort, 28080, "action sourcePort must remain canonical rule sourcePort");
      assert.equal(entryRuleAction.tunnelId, 20);

      const guard = (entryBody.guardRules || []).find((g) => g.ruleId === 30);
      assert.ok(guard, "tunnel-level blockHttp must produce a guardRule for rule 30");
      assert.equal(guard.blockHttp, true);
      assert.equal(guard.listenPort, 28080);
      assert.ok(Number(guard.backendPort) > 0, "process-backed Realm tunnel guard must allocate a loopback backendPort");
      assert.equal(guard.protocol, "tcp", "non-UDP realm_tls guard must clamp protocol=both to tcp");
      const runningRule = (entryBody.runningRules || []).find((r) => r.ruleId === 30);
      assert.equal(runningRule?.forwardType, "guard", "guarded rule must report forwardType=guard in runningRules");
      assert.ok((entryBody.forwardGroupProbes || []).some((p) => p.groupId === 10), "entry host must receive forwardGroupProbes");

      // Exit-1 heartbeat: verify realm-tunnel-sync (reportStatus=true) and tunnel rule latency probe are emitted on exit host
      const exitRes = await fetch(baseUrl + "/api/agent/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-token": "tok-x1" },
        body: JSON.stringify({ agentVersion: "0.0.1-rc", forceReconcile: true }),
      });
      const exitBody = await exitRes.json();
      assert.equal(exitRes.status, 200, JSON.stringify(exitBody));
      const realmSync = (exitBody.desiredState?.actions || []).find((a) => a.forwardType === "realm-tunnel-sync");
      assert.ok(realmSync, "exit heartbeat must emit realm-tunnel-sync");
      assert.equal(realmSync.reportStatus, true, "realm-tunnel-sync must set reportStatus=true");
      assert.ok((exitBody.ruleLatencyProbes || []).some((p) => p.ruleId === 30), "exit host must receive ruleLatencyProbes for tunnel rule 30");

      // Agent rule-status reporting tunnelExitPort & clamped tcp protocol must succeed
      const statusRes = await fetch(baseUrl + "/api/agent/rule-status", {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-token": "tok-e1" },
        body: JSON.stringify({
          ruleId: 30,
          tunnelId: 20,
          isRunning: true,
          sourcePort: 28080,
          targetPort: 38080,
          protocol: "tcp",
          forwardType: "realm",
        }),
      });
      const statusBody = await statusRes.json();
      assert.equal(statusRes.status, 200, JSON.stringify(statusBody));
      assert.notEqual(statusBody.ignored, true, "rule-status must not be ignored as stale: " + JSON.stringify(statusBody));
      const updatedRuleAfterStatus = await db.getForwardRuleById(30);
      assert.equal(Boolean(updatedRuleAfterStatus?.isRunning), true, "rule-status must mark Realm tunnel rule running");

      // Agent protocol-block reporting for tunnel-level blockHttp must be authorized (not 403)
      const blockRes = await fetch(baseUrl + "/api/agent/protocol-block", {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-token": "tok-e1" },
        body: JSON.stringify({
          ruleId: 30,
          protocol: "http",
          blockedCount: 3,
          sourceIp: "198.51.100.99",
        }),
      });
      assert.equal(blockRes.status, 200, await blockRes.text());

      // 4. Editing tunnel & rule must preserve forwardType="gost", tunnelId, tunnelExitPort and allow rateLimitMbps on 0.0.1-rc
      const adminUser = await db.getUserById(1);
      const ctx = {
        user: adminUser,
        authSession: { kind: "browser", sid: "test-sid", token: "tok", legacy: false, source: "cookie" },
        authFailureReason: null,
        req: { headers: {}, protocol: "http" },
        res: { clearCookie() {}, cookie() {}, setHeader() {} },
      };
      const tunnelsCaller = tunnelsRouter.createCaller(ctx);
      await tunnelsCaller.update({
        id: 20,
        name: "realm-multi-entry-renamed",
        mode: "realm_wss",
      });
      const ruleAfterTunnelUpdate = await db.getForwardRuleById(30);
      assert.equal(ruleAfterTunnelUpdate?.forwardType, "gost");
      assert.equal(Number(ruleAfterTunnelUpdate?.tunnelId), 20);
      assert.equal(ruleAfterTunnelUpdate?.protocol, "tcp", "tunnels.update should clamp protocol=both to tcp for non-UDP Realm");

      const rulesCaller = crudRulesRouter.createCaller(ctx);
      await rulesCaller.update({
        id: 30,
        name: "realm-rule-edited",
        rateLimitMbps: 50,
      });
      const ruleAfterEdit = await db.getForwardRuleById(30);
      assert.equal(Number(ruleAfterEdit?.tunnelId), 20, "editing tunnel rule must preserve tunnelId");
      assert.equal(Number(ruleAfterEdit?.tunnelExitPort), 38080, "editing tunnel rule must preserve tunnelExitPort");
      assert.equal(Number(ruleAfterEdit?.rateLimitMbps), 50, "rateLimitMbps update must succeed on 0.0.1-rc host");
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rt.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        JUSTFORWARD_TEST_DB: path.join(directory, "panel.db"),
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
      },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("core repository hardening: permission dedup/atomicity, resetHostTraffic upsert, pendingDelete edit guard, INT32 search safety, and summary cache bounds", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-core-hardening-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    const rt = await import("./server/dbRuntime.ts");
    const schema = await import("./server/dbSchema.ts");
    const db = await import("./server/db.ts");
    const { crudRulesRouter } = await import("./server/routers/rules.crud.ts");
    const { createBackgroundSummaryCache } = await import("./server/backgroundSummaryCache.ts");
    const { assertSafeOutboundHost } = await import("./server/ssrf.ts");
    await rt.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await schema.ensureDatabaseSchema();
    try {
      await rt.executeRaw('INSERT INTO "users" ("id", "username", "password", "role", "accountEnabled") VALUES (1, \'admin\', \'x\', \'admin\', 1), (2, \'u2\', \'x\', \'user\', 1)');
      await rt.executeRaw('INSERT INTO "hosts" ("id", "name", "ip", "userId", "isOnline") VALUES (10, \'h10\', \'198.51.100.10\', 1, 1)');
      await rt.executeRaw('INSERT INTO "tunnels" ("id", "name", "entryHostId", "exitHostId", "mode", "listenPort", "userId", "isEnabled") VALUES (20, \'t20\', 10, 10, \'tls\', 20020, 1, 1)');
      await rt.executeRaw('INSERT INTO "forward_groups" ("id", "name", "groupType", "groupMode", "targetIp", "userId", "isEnabled") VALUES (30, \'g30\', \'host\', \'port\', \'203.0.113.1\', 1, 1)');
      await rt.executeRaw('INSERT INTO "forward_rules" ("id", "hostId", "name", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "pendingDelete") VALUES (40, 10, \'pending-rule\', \'iptables\', \'tcp\', 15040, \'203.0.113.40\', 80, 1, 0, 1)');

      // Duplicate permission IDs must be deduplicated atomically instead of throwing UNIQUE violation after DELETE.
      await db.setUserHostPermissions(2, [10, 10, 10]);
      assert.deepEqual(await db.getUserAllowedHostIds(2), [10]);
      await db.setUserTunnelPermissions(2, [20, 20]);
      assert.deepEqual(await db.getUserAllowedTunnelIds(2), [20]);

      // resetHostTraffic works idempotently via atomic upsert (both fresh insert and reset of existing counter).
      const firstReset = await db.resetHostTraffic(10);
      assert.equal(firstReset.bytesIn, 0);
      await rt.executeRaw('UPDATE "host_traffic_counters" SET "bytesIn" = 12345, "bytesOut" = 67890 WHERE "hostId" = 10');
      const secondReset = await db.resetHostTraffic(10);
      assert.equal(secondReset.bytesIn, 0);
      assert.equal(secondReset.bytesOut, 0);

      // Large (>INT32) numeric search tokens must not crash paged search queries.
      const hugeNumber = "999999999999";
      assert.equal((await db.getHostsPage({ page: 1, pageSize: 10, search: hugeNumber })).items.length, 0);
      assert.equal((await db.getForwardRulesPage({ page: 1, pageSize: 10, category: "all", search: hugeNumber })).items.length, 0);
      assert.equal((await db.getTunnelsPage({ page: 1, pageSize: 10, search: hugeNumber })).items.length, 0);
      assert.equal((await db.getForwardGroupsPage({ page: 1, pageSize: 10, search: hugeNumber })).items.length, 0);
      assert.equal((await db.getUserOptionsPage({ search: hugeNumber })).items.length, 0);

      // rules.update must reject pendingDelete rules instead of resurrecting them.
      const adminUser = await db.getUserById(1);
      const rulesCaller = crudRulesRouter.createCaller({
        user: adminUser,
        authSession: { kind: "browser", sid: "s", token: "t", legacy: false, source: "cookie" },
        authFailureReason: null,
        req: { headers: {}, protocol: "http" },
        res: { clearCookie() {}, cookie() {}, setHeader() {} },
      });
      await assert.rejects(
        () => rulesCaller.update({ id: 40, name: "resurrected", isEnabled: true }),
        (err) => err?.code === "NOT_FOUND",
      );

      // SSRF strips multiple trailing dots on localhost.
      await assert.rejects(() => assertSafeOutboundHost("localhost..", { allowPrivate: false }));

      // BackgroundSummaryCache must not evict existing hot entries when one oversized value exceeds maxBytes.
      const cache = createBackgroundSummaryCache({ maxEntries: 10, maxBytes: 128 });
      await cache.get("1:small", async () => ({ ok: true }));
      const huge = await cache.get("2:huge", async () => ({ blob: "x".repeat(512) }));
      assert.equal(huge.blob.length, 512);
      assert.equal(cache.size().entries, 1, "hot entry must remain cached when oversized entry is skipped");
      let smallLoads = 0;
      await cache.get("1:small", async () => { smallLoads++; return { ok: true }; });
      assert.equal(smallLoads, 0, "existing hot entry must still hit cache");
    } finally {
      await rt.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        JUSTFORWARD_TEST_DB: path.join(directory, "panel.db"),
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
      },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
