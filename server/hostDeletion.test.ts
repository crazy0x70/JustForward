import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("host deletion blocks active/disabled references and safely deletes only unused hosts", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-host-delete-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const mod = (file) => import(pathToFileURL(path.join(process.cwd(), file)).href);
    const runtime = await mod("server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await mod("server/dbSchema.ts")).ensureDatabaseSchema();
    const groups = await mod("server/repositories/forwardGroupRepository.ts");
    const rules = await mod("server/repositories/forwardRuleRepository.ts");
    const deletion = await mod("server/hostDeletion.ts");
    const insert = async (table, data) => {
      const keys = Object.keys(data);
      await runtime.executeRaw('INSERT INTO "' + table + '" (' + keys.map(k => '"' + k + '"').join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')', Object.values(data));
    };
    const now = Math.floor(Date.now() / 1000);
    for (let id = 1; id <= 12; id++) await insert("hosts", {
      id, name: "host-" + id, ip: "198.51.100." + id, ipv4: "198.51.100." + id,
      userId: 1, isOnline: 1, lastHeartbeat: now,
    });
    const member = (hostId, priority = 0) => ({ memberType: "host", hostId, priority, isEnabled: true });
    const portGroup = async (id, hostId) => {
      await insert("forward_groups", { id, name: "port-group-" + id, userId: 1, groupMode: "port", groupType: "host", forwardType: "gost", protocol: "tcp", targetIp: "203.0.113.50", targetPort: 443, isEnabled: 1 });
      await groups.replaceForwardGroupMembers(id, [member(hostId)]);
    };
    const template = async (id, groupId, hostId, port) => {
      await insert("forward_rules", { id, hostId, name: "template-" + id, userId: 1, forwardType: "gost", protocol: "tcp", sourcePort: port, targetIp: "203.0.113.50", targetPort: 443, forwardGroupId: groupId, isForwardGroupTemplate: 1, isEnabled: 1, isRunning: 1 });
      await groups.syncForwardGroupRules(groupId);
      await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning" = 1 WHERE "forwardGroupRuleId" = ?', [id]);
    };
    try {
      // Replacing port group host retires old host child and allows deletion once cleaned up
      await portGroup(10, 1);
      await template(100, 10, 1, 18000);
      const before = await runtime.queryRaw('SELECT "id", "hostId" FROM "forward_rules" WHERE "forwardGroupRuleId" = 100');
      const removed = before.find(r => r.hostId === 1);
      await groups.replaceForwardGroupMembers(10, [member(2)]);
      assert.deepEqual(await runtime.queryRaw('SELECT "hostId" FROM "forward_rules" WHERE "id" = 100'), [{ hostId: 2 }]);
      assert.deepEqual(await runtime.queryRaw('SELECT "isEnabled", "pendingDelete" FROM "forward_rules" WHERE "id" = ?', [removed.id]), [{ isEnabled: 0, pendingDelete: 1 }]);
      let impact = await deletion.prepareHostDeletion(1);
      assert.equal(impact.blocked, false);
      assert.equal(impact.pendingCleanupCount, 1);
      await assert.rejects(() => deletion.deleteHostWithImpact(1, true), /清理/);
      await rules.updateRuleRunningStatus(removed.id, false);
      await deletion.deleteHostWithImpact(1);
      assert.deepEqual(await runtime.queryRaw('SELECT "id" FROM "hosts" WHERE "id" = 1'), []);

      // Existing deployments with stale template host IDs self-heal during preview.
      await portGroup(11, 6);
      await template(200, 11, 6, 18001);
      await runtime.executeRaw('UPDATE "forward_rules" SET "hostId" = 5 WHERE "id" = 200');
      impact = await deletion.prepareHostDeletion(5);
      assert.equal(impact.blocked, false);
      await deletion.deleteHostWithImpact(5);
      assert.deepEqual(await runtime.queryRaw('SELECT "hostId" FROM "forward_rules" WHERE "id" = 200'), [{ hostId: 6 }]);

      // Disabled direct rules and port group membership without rules are real dependencies.
      await insert("forward_rules", { id: 300, hostId: 3, name: "disabled-rule", userId: 1, forwardType: "gost", protocol: "tcp", sourcePort: 18002, targetIp: "203.0.113.50", targetPort: 443, isEnabled: 0 });
      impact = await deletion.getHostDeletionImpact(3);
      assert.equal(impact.rules.items[0].name, "disabled-rule");
      await assert.rejects(() => deletion.deleteHostWithImpact(3, true), /disabled-rule/);
      const { hostsRouter } = await mod("server/routers/hosts.ts");
      const caller = hostsRouter.createCaller({ user: { id: 99, role: "user" }, req: { headers: {} }, res: {} });
      for (const action of ["prepareDelete", "deleteImpact", "delete"]) {
        await assert.rejects(() => caller[action]({ id: 3 }), { code: "FORBIDDEN" });
      }
      assert.deepEqual(await runtime.queryRaw('SELECT "id" FROM "hosts" WHERE "id" = 3'), [{ id: 3 }]);
      await portGroup(12, 4);
      assert.equal((await deletion.getHostDeletionImpact(4)).groups.count, 1);
      assert.equal((await deletion.getHostDeletionImpact(4)).groups.items[0].groupMode, "port");
      await assert.rejects(() => deletion.deleteHostWithImpact(4, true), /port-group-12/);

      // Direct tunnel entry and exit references block even when disabled.
      await insert("tunnels", { id: 20, name: "disabled-tunnel", userId: 1, entryHostId: 7, exitHostId: 8, mode: "tls", listenPort: 19000, isEnabled: 0 });
      for (const hostId of [7, 8]) {
        impact = await deletion.getHostDeletionImpact(hostId);
        assert.equal(impact.tunnels.items[0].name, "disabled-tunnel");
        await assert.rejects(() => deletion.deleteHostWithImpact(hostId, true), /disabled-tunnel/);
      }

      // Offline cleanup needs explicit consent and never bypasses live references.
      await insert("forward_rules", { id: 400, hostId: 9, name: "retired", userId: 1, forwardType: "gost", protocol: "tcp", sourcePort: 18003, targetIp: "203.0.113.50", targetPort: 443, isEnabled: 0, isRunning: 1, pendingDelete: 1 });
      await runtime.executeRaw('UPDATE "hosts" SET "isOnline" = 0 WHERE "id" = 9');
      await assert.rejects(() => deletion.deleteHostWithImpact(9), /离线/);
      await deletion.deleteHostWithImpact(9, true);
      assert.deepEqual(await runtime.queryRaw('SELECT "id" FROM "hosts" WHERE "id" = 9'), []);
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

test("group deletion, tunnel entry updates, and tombstone purge release obsolete host bindings", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-host-delete-regression-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const mod = (file) => import(pathToFileURL(path.join(process.cwd(), file)).href);
    const runtime = await mod("server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await mod("server/dbSchema.ts")).ensureDatabaseSchema();
    const groups = await mod("server/repositories/forwardGroupRepository.ts");
    const rules = await mod("server/repositories/forwardRuleRepository.ts");
    const hosts = await mod("server/repositories/hostRepository.ts");
    const deletion = await mod("server/hostDeletion.ts");
    const insert = async (table, data) => {
      const keys = Object.keys(data);
      await runtime.executeRaw('INSERT INTO "' + table + '" (' + keys.map(k => '"' + k + '"').join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')', Object.values(data));
    };
    const member = (hostId, priority = 0) => ({ memberType: "host", hostId, priority, isEnabled: true });
    const portGroup = async (id, hostId) => {
      await insert("forward_groups", { id, name: "group-" + id, userId: 1, groupMode: "port", groupType: "host", forwardType: "gost", protocol: "tcp", targetIp: "203.0.113.50", targetPort: 443, isEnabled: 1 });
      await groups.replaceForwardGroupMembers(id, [member(hostId)]);
    };
    const template = async (id, groupId, hostId, port) => {
      await insert("forward_rules", { id, hostId, name: "template-" + id, userId: 1, forwardType: "gost", protocol: "tcp", sourcePort: port, targetIp: "203.0.113.50", targetPort: 443, forwardGroupId: groupId, isForwardGroupTemplate: 1, isEnabled: 1 });
      await groups.syncForwardGroupRules(groupId);
      await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning" = 1 WHERE "forwardGroupRuleId" = ?', [id]);
    };
    const state = async (id) => (await runtime.queryRaw('SELECT "isRunning", "pendingDelete" FROM "forward_rules" WHERE "id" = ?', [id]))[0];
    const now = Math.floor(Date.now() / 1000);
    try {
      for (let id = 1; id <= 30; id++) await insert("hosts", { id, name: "host-" + id, ip: "198.51.100." + id, ipv4: "198.51.100." + id, userId: 1, isOnline: 1, lastHeartbeat: now });

      // A truly deleted group cannot block deletion through orphan members.
      await insert("forward_group_members", { groupId: 99999, memberType: "host", hostId: 29 });
      assert.equal((await deletion.getHostDeletionImpact(29)).groups.count, 0);
      assert.equal((await deletion.prepareHostDeletion(29)).blocked, false);

      // Group deletion: templates cannot receive Agent acknowledgements.
      await portGroup(112, 18);
      await template(1600, 112, 18, 18012);
      const deletedChildren = await runtime.queryRaw('SELECT "id" FROM "forward_rules" WHERE "forwardGroupRuleId" = 1600');
      await groups.deleteForwardGroup(112);
      assert.deepEqual(await state(1600), { isRunning: 0, pendingDelete: 1 });
      assert.equal((await deletion.prepareHostDeletion(18)).pendingCleanupCount, 1);
      for (const row of deletedChildren) await rules.updateRuleRunningStatus(row.id, false);
      // Historical releases marked a template running forever; repair it.
      await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning" = 1 WHERE "id" = 1600');
      assert.equal((await deletion.getHostDeletionImpact(18)).pendingCleanupCount, 0);
      assert.equal((await deletion.prepareHostDeletion(18)).pendingCleanupCount, 0);
      assert.deepEqual(await state(1600), { isRunning: 0, pendingDelete: 1 });
      assert.equal((await hosts.getHostRuleDeleteBlockers(18)).pendingCleanupCount, 0);
      await deletion.deleteHostWithImpact(18);

      // Direct tunnel entry replacement moves tunnel rules cleanly and rolls back on port conflict.
      const { tunnelsRouter } = await mod("server/routers/tunnels.ts");
      const tunnelCaller = tunnelsRouter.createCaller({ user: { id: 1, role: "admin" }, req: { headers: {} }, res: {} });
      await insert("tunnels", { id: 201, name: "front replacement", mode: "tls", entryHostId: 24, exitHostId: 27, listenPort: 19010, userId: 1 });
      await runtime.executeRaw('UPDATE "hosts" SET "portRangeStart" = 18400, "portRangeEnd" = 18402 WHERE "id" = 26');
      const addTunnelRule = (id, hostId, sourcePort, options = {}) => insert("forward_rules", {
        id, name: "site-" + id, hostId, sourcePort, targetIp: "203.0.113.50", targetPort: 443,
        userId: 1, protocol: "tcp", forwardType: "gost", tunnelId: 201, ...options,
      });
      const ruleRows = async () => runtime.queryRaw('SELECT "id", "hostId", "sourcePort", "isEnabled", "isRunning", "pendingDelete" FROM "forward_rules" WHERE "tunnelId" = 201 ORDER BY "id"');
      await addTunnelRule(1910, 24, 18400, { isRunning: 1 });
      await addTunnelRule(1911, 24, 18401, { isEnabled: 0 });
      await addTunnelRule(1912, 24, 18402, { isEnabled: 0, isRunning: 1, pendingDelete: 1 });
      const original = await ruleRows();
      await addTunnelRule(1913, 25, 18400, { tunnelId: null, forwardType: "realm" });
      await assert.rejects(() => tunnelCaller.update({ id: 201, entryHostId: 25, exitHostId: 27 }), /site-1910.*18400/);
      assert.equal((await runtime.queryRaw('SELECT "entryHostId" FROM "tunnels" WHERE "id" = 201'))[0].entryHostId, 24);
      assert.deepEqual(await ruleRows(), original, "a port conflict rolls back the whole tunnel edit");
      await tunnelCaller.update({ id: 201, entryHostId: 26, exitHostId: 27 });
      const moved = original.map(row => row.pendingDelete ? row : { ...row, hostId: 26, isRunning: 0 });
      assert.deepEqual(await ruleRows(), moved);
      assert.equal((await deletion.prepareHostDeletion(24)).pendingCleanupCount, 1, "an actual pending deletion survives entry sync");
      await rules.updateRuleRunningStatus(1912, false);
      await deletion.deleteHostWithImpact(24);

      // Startup/periodic purge also heals old template tombstones, never a real listener.
      await insert("forward_rules", { id: 1900, hostId: 23, userId: 1, name: "old-template", sourcePort: 18015, targetIp: "203.0.113.50", targetPort: 443, isForwardGroupTemplate: 1, pendingDelete: 1, isRunning: 1 });
      await insert("forward_rules", { id: 1901, hostId: 23, userId: 1, name: "real-cleanup", sourcePort: 18016, targetIp: "203.0.113.50", targetPort: 443, pendingDelete: 1, isRunning: 1 });
      await rules.purgeSettledPendingForwardRuleDeletes();
      assert.equal(await state(1900), undefined);
      assert.deepEqual(await state(1901), { isRunning: 1, pendingDelete: 1 });
      await assert.rejects(() => deletion.deleteHostWithImpact(23, true), /清理/);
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

test("deletion preview and mutation require administrators and UI cannot force-delete actual dependencies", () => {
  const source = fs.readFileSync("server/routers/hosts.ts", "utf8");
  for (const name of ["prepareDelete", "deleteImpact", "delete"]) {
    assert.match(source, new RegExp(`\\b${name}:\\s*adminProcedure`));
  }
  const ui = fs.readFileSync("client/src/components/hosts/HostDeleteDialog.tsx", "utf8");
  assert.match(ui, /data\.blocked \|\| waiting \|\| \(offlineCleanup && !confirmOfflineCleanup\)/);
  assert.match(ui, /prepareDelete\(\{ id: hostId \}\)/);
  assert.match(ui, /refetchIntervalInBackground: false/);
  assert.match(ui, /utils\.hosts\.deleteImpact\.setData\(\{ id: data\.hostId \}, data\)/);
  assert.match(ui, /utils\.hosts\.deleteImpact\.invalidate\(\{ id: data\.hostId \}\)/);
  assert.doesNotMatch(ui, /href: "\/forward-groups"/);
});

test("deleteHostWithImpact honors uninstallAgent toggle, never sends uninstall on blocked delete, and delivers tombstoned uninstall on SSE/heartbeat reconnect", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-host-delete-uninstall-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import crypto from "node:crypto";
    import { EventEmitter } from "node:events";
    import http from "node:http";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    import express from "express";

    const mod = (file) => import(pathToFileURL(path.join(process.cwd(), file)).href);
    const runtime = await mod("server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await mod("server/dbSchema.ts")).ensureDatabaseSchema();

    const { hostsRouter } = await mod("server/routers/hosts.ts");
    const { agentRouter } = await mod("server/agentRoutes.ts");
    const events = await mod("server/agentEvents.ts");
    const agentCrypto = await mod("server/agentCrypto.ts");
    const { issueAgentAuthChallenges } = await mod("server/agentAuthChallenge.ts");
    const { panelCryptoNowMs } = await mod("server/panelClock.ts");

    class FakeStream extends EventEmitter {
      writes = [];
      ended = false;
      destroyed = false;
      writableEnded = false;
      writableFinished = false;
      write(chunk) { this.writes.push(String(chunk)); return true; }
      end() { this.ended = true; this.writableEnded = true; this.writableFinished = true; this.emit("finish"); }
      destroy() { this.destroyed = true; this.emit("close"); }
    }

    const insert = async (table, data) => {
      const keys = Object.keys(data);
      await runtime.executeRaw(
        'INSERT INTO "' + table + '" (' + keys.map(k => '"' + k + '"').join(",") + ") VALUES (" + keys.map(() => "?").join(",") + ")",
        Object.values(data),
      );
    };

    const makeV2Bearer = (token, method, reqPath, bodyText = "") => {
      const [challenge] = issueAgentAuthChallenges(1);
      const nonce = crypto.randomBytes(16).toString("hex");
      const fp = agentCrypto.agentTokenFingerprint(token);
      const sig = agentCrypto.signAgentChallengeAuthProof({
        token,
        method,
        path: reqPath,
        bodyText,
        challenge,
        nonce,
      });
      return "Bearer v2." + fp + "." + challenge + "." + nonce + "." + sig;
    };

    const now = Math.floor(Date.now() / 1000);
    await insert("users", {
      id: 1,
      username: "admin",
      password: "hashed-password",
      name: "Admin",
      role: "admin",
      accountEnabled: 1,
    });
    await insert("hosts", {
      id: 51,
      name: "blocked-online",
      ip: "198.51.100.51",
      ipv4: "198.51.100.51",
      agentToken: "tok-blocked-51-secret",
      userId: 1,
      isOnline: 1,
      lastHeartbeat: now,
    });
    await insert("forward_rules", {
      id: 5100,
      hostId: 51,
      name: "active-dep",
      userId: 1,
      forwardType: "gost",
      protocol: "tcp",
      sourcePort: 25100,
      targetIp: "203.0.113.51",
      targetPort: 443,
      isEnabled: 1,
    });
    await insert("hosts", {
      id: 52,
      name: "online-sse-connected",
      ip: "198.51.100.52",
      ipv4: "198.51.100.52",
      agentToken: "tok-connected-52-secret",
      userId: 1,
      isOnline: 1,
      lastHeartbeat: now,
    });
    await insert("hosts", {
      id: 53,
      name: "online-reconnecting",
      ip: "198.51.100.53",
      ipv4: "198.51.100.53",
      agentToken: "tok-reconnect-53-secret",
      userId: 1,
      isOnline: 1,
      lastHeartbeat: now,
    });
    await insert("hosts", {
      id: 54,
      name: "online-keep-agent",
      ip: "198.51.100.54",
      ipv4: "198.51.100.54",
      agentToken: "tok-keep-54-secret",
      userId: 1,
      isOnline: 1,
      lastHeartbeat: now,
    });

    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use(agentRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const baseUrl = "http://127.0.0.1:" + port;

    const adminCaller = hostsRouter.createCaller({
      user: { id: 1, role: "admin" },
      req: { headers: {} },
      res: {},
    });

    try {
      // 1. Blocked deletion NEVER sends agent-uninstall or registers a tombstone.
      const blockedStream = new FakeStream();
      events.registerAgentEventClient(51, "tok-blocked-51-secret", blockedStream);
      await assert.rejects(() => adminCaller.delete({ id: 51, uninstallAgent: true }), /active-dep/);
      assert.equal(blockedStream.writes.length, 0);
      assert.equal(blockedStream.ended, false);
      assert.equal(events.resolveAgentUninstallTombstoneByToken("tok-blocked-51-secret"), null);
      events.evictAgentEventClient(51);

      // 2. Deleting an SSE-connected host with default uninstallAgent=true pushes agent-uninstall and closes stream.
      const connectedStream = new FakeStream();
      events.registerAgentEventClient(52, "tok-connected-52-secret", connectedStream);
      const del52 = await adminCaller.delete({ id: 52 });
      assert.equal(del52.success, true);
      assert.equal(del52.uninstallAgent, true);
      assert.equal(del52.agentUninstallPushed, true);
      assert.equal(connectedStream.ended, true);
      assert.equal(connectedStream.writes.length, 1);
      const env52 = JSON.parse(connectedStream.writes[0].split("data: ")[1]);
      const msg52 = agentCrypto.decryptPayload(env52, "tok-connected-52-secret", { validateTimestamp: false });
      assert.equal(msg52.type, "agent-uninstall");
      assert.deepEqual(msg52.data, { requested: true, reason: "host-deleted" });

      // 3. Deleting a host while its SSE stream was disconnected registers tombstone and delivers uninstall on reconnect,
      //    even when agentAuthTokenCache was freshly loaded <1000ms before deletion.
      const tokenRepo = await import("./server/repositories/tokenRepository.ts");
      await tokenRepo.getAgentAuthTokenCandidates({ force: true });
      const del53 = await adminCaller.delete({ id: 53, uninstallAgent: true });
      assert.equal(del53.success, true);
      assert.equal(del53.agentUninstallPushed, false);
      assert.deepEqual(await runtime.queryRaw('SELECT "id" FROM "hosts" WHERE "id" = 53'), []);
      assert.equal(await tokenRepo.isKnownAgentAuthToken("tok-reconnect-53-secret"), false, "post-commit cache invalidation must evict deleted host token");

      // 3a. Reconnect via GET /api/stream?e=...
      const streamQueryEnv = JSON.stringify(
        agentCrypto.encryptPayload({ agentVersion: "2.5.0", installationId: "a".repeat(64) }, "tok-reconnect-53-secret", { timestampMs: panelCryptoNowMs() }),
      );
      const streamRes = await fetch(baseUrl + "/api/stream?e=" + encodeURIComponent(streamQueryEnv), {
        headers: {
          Accept: "text/event-stream",
          Authorization: makeV2Bearer("tok-reconnect-53-secret", "GET", "/api/stream", streamQueryEnv),
        },
      });
      assert.equal(streamRes.status, 200);
      const streamText = await streamRes.text();
      assert.match(streamText, /^event: message\ndata: /);
      const streamDecoded = agentCrypto.decryptPayload(
        JSON.parse(streamText.trim().split("data: ")[1]),
        "tok-reconnect-53-secret",
        { validateTimestamp: false },
      );
      assert.equal(streamDecoded.type, "agent-uninstall");
      assert.deepEqual(streamDecoded.data, { requested: true, reason: "host-deleted" });

      // 3b. Reconnect via GET /api/agent/events
      const eventsRes = await fetch(baseUrl + "/api/agent/events", {
        headers: {
          Accept: "text/event-stream",
          Authorization: makeV2Bearer("tok-reconnect-53-secret", "GET", "/api/agent/events", ""),
        },
      });
      assert.equal(eventsRes.status, 200);
      const eventsDecoded = agentCrypto.decryptPayload(
        JSON.parse((await eventsRes.text()).trim().split("data: ")[1]),
        "tok-reconnect-53-secret",
        { validateTimestamp: false },
      );
      assert.equal(eventsDecoded.type, "agent-uninstall");

      // 3c. Reconnect via POST /api/sync (register -> presence -> heartbeat)
      const postSync = async (tunneledPath, payload, token) => {
        const bodyText = JSON.stringify(
          agentCrypto.encryptPayload(
            { path: tunneledPath, payload, installationId: "a".repeat(64) },
            token,
            { timestampMs: panelCryptoNowMs() },
          ),
        );
        const res = await fetch(baseUrl + "/api/sync", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: makeV2Bearer(token, "POST", "/api/sync", bodyText),
          },
          body: bodyText,
        });
        return { status: res.status, raw: await res.json() };
      };

      const regRes = await postSync("/api/agent/register", { token: "tok-reconnect-53-secret" }, "tok-reconnect-53-secret");
      assert.equal(regRes.status, 200);
      const regPlain = agentCrypto.decryptPayload(regRes.raw, "tok-reconnect-53-secret", { validateTimestamp: false });
      assert.equal(regPlain.success, true);

      const disallowedSyncRes = await postSync("/api/agent/not-allowlisted", {}, "tok-reconnect-53-secret");
      assert.equal(disallowedSyncRes.status, 400, "tombstone /api/sync fallback must enforce AGENT_TUNNEL_PATHS allowlist");

      const presRes = await postSync("/api/agent/presence", {}, "tok-reconnect-53-secret");
      assert.equal(presRes.status, 200);
      const presPlain = agentCrypto.decryptPayload(presRes.raw, "tok-reconnect-53-secret", { validateTimestamp: false });
      assert.equal(presPlain.presence, false);
      assert.deepEqual(presPlain.agentUninstall, { requested: true, reason: "host-deleted" });

      const hbRes = await postSync("/api/agent/heartbeat", { agentVersion: "2.5.0" }, "tok-reconnect-53-secret");
      assert.equal(hbRes.status, 200);
      const hbPlain = agentCrypto.decryptPayload(hbRes.raw, "tok-reconnect-53-secret", { validateTimestamp: false });
      assert.deepEqual(hbPlain.agentUninstall, { requested: true, reason: "host-deleted" });
      assert.deepEqual(await runtime.queryRaw('SELECT "id" FROM "hosts" WHERE "id" = 53'), [], "tombstone must never recreate host row");

      // 4. Deleting with uninstallAgent=false closes SSE stream WITHOUT sending agent-uninstall and rejects reconnects with 401.
      const keepStream = new FakeStream();
      events.registerAgentEventClient(54, "tok-keep-54-secret", keepStream);
      const del54 = await adminCaller.delete({ id: 54, uninstallAgent: false });
      assert.equal(del54.success, true);
      assert.equal(del54.uninstallAgent, false);
      assert.equal(del54.agentUninstallPushed, false);
      assert.equal(keepStream.ended, true);
      assert.equal(keepStream.writes.length, 0);

      const keepReconnectEnv = JSON.stringify(
        agentCrypto.encryptPayload({ agentVersion: "2.5.0" }, "tok-keep-54-secret", { timestampMs: panelCryptoNowMs() }),
      );
      const keepStreamRes = await fetch(baseUrl + "/api/stream?e=" + encodeURIComponent(keepReconnectEnv), {
        headers: { Authorization: makeV2Bearer("tok-keep-54-secret", "GET", "/api/stream", keepReconnectEnv) },
      });
      assert.equal(keepStreamRes.status, 401);

      const keepHbRes = await postSync("/api/agent/heartbeat", { agentVersion: "2.5.0" }, "tok-keep-54-secret");
      assert.equal(keepHbRes.status, 401);

      // Direct deleteHost must cascade-clean rule-dependent tables (tcping_stats, forward_tests, forward_rule_tunnel_exits, agent_installations)
      await insert("hosts", { id: 59, name: "cascade-host", ip: "198.51.100.59", ipv4: "198.51.100.59", agentToken: "tok-cascade-59", userId: 1, isOnline: 0, lastHeartbeat: now - 300 });
      await insert("forward_rules", { id: 5900, hostId: 59, name: "cascade-rule", userId: 1, forwardType: "gost", protocol: "tcp", sourcePort: 25900, targetIp: "203.0.113.59", targetPort: 443, isEnabled: 0 });
      await insert("forward_tests", { id: 5901, ruleId: 5900, hostId: 59, userId: 1, status: "success", listenOk: 1, targetReachable: 1, forwardOk: 1, latencyMs: 10 });
      await insert("tcping_stats", { id: 5902, ruleId: 5900, hostId: 59, latencyMs: 10, isTimeout: 0 });
      await insert("forward_rule_tunnel_exits", { id: 5903, ruleId: 5900, tunnelId: 1, exitNodeId: 1, exitHostId: 59, exitSeq: 1, tunnelExitPort: 25901 });
      const hostRepo = await mod("server/repositories/hostRepository.ts");
      await hostRepo.deleteHost(59);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_rules" WHERE "id" = 5900'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_tests" WHERE "ruleId" = 5900'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "tcping_stats" WHERE "ruleId" = 5900'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_rule_tunnel_exits" WHERE "ruleId" = 5900'))[0].c, 0);
    } finally {
      events.clearAllAgentUninstallTombstones();
      await new Promise((resolve) => server.close(resolve));
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        JUSTFORWARD_TEST_DB: path.join(directory, "test.db"),
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
      },
      encoding: "utf8",
      timeout: 90_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
