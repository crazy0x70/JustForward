import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  invalidateAgentDesiredStateCache,
  nextHostConfigRevision,
} from "./agentHeartbeatRoute";

test("nextHostConfigRevision stays monotonic across panel restarts and avoids stale rejections", () => {
  const hostId = 880_001;
  invalidateAgentDesiredStateCache(hostId);

  // Simulate panel restart where agent already holds revision 4 with a different hash.
  const bumped = nextHostConfigRevision(hostId, "hash-new", {
    floorRevision: 4,
    reportedReceivedRevision: 4,
    reportedReceivedHash: "hash-old",
    reportedAppliedHash: "hash-old",
  });
  assert.equal(bumped, 5, "hash change after panel restart must advance strictly past agent revision");

  // Simulate another host after panel restart where agent already holds the exact same hash at revision 9.
  const hostId2 = 880_002;
  const adopted = nextHostConfigRevision(hostId2, "hash-same", {
    floorRevision: 9,
    reportedReceivedRevision: 9,
    reportedReceivedHash: "hash-same",
    reportedAppliedHash: "hash-same",
  });
  assert.equal(adopted, 9, "matching hash after panel restart must adopt agent revision instead of dropping lower");

  // Next change on hostId2 must advance to 10.
  const nextChanged = nextHostConfigRevision(hostId2, "hash-next", {
    floorRevision: 9,
    reportedReceivedRevision: 9,
    reportedReceivedHash: "hash-same",
    reportedAppliedHash: "hash-same",
  });
  assert.equal(nextChanged, 10);
});

test("heartbeat advances configRevision past agent pre-restart revision, persists it, and does not duplicate-push over SSE", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-hb-rev-"));
  const dbPath = path.join(dir, "hb-rev.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import express from "express";
    import http from "node:http";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const { registerAgentHeartbeatRoute } = await import(url("server/agentHeartbeatRoute.ts"));
    const { agentHeartbeatGate } = await import(url("server/agentHeartbeatGate.ts"));
    const { registerAgentEventClient } = await import(url("server/agentEvents.ts"));

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);
      await runtime.executeRaw(
        'INSERT INTO "users" ("id","username","password","role") VALUES (?,?,?,?)',
        [1, "admin", "hash", "admin"]
      );
      await runtime.executeRaw(
        'INSERT INTO "hosts" ("id","name","ip","ipv4","agentToken","userId","isOnline","lastHeartbeat") VALUES (?,?,?,?,?,?,?,?)',
        [1, "node-1", "198.51.100.1", "198.51.100.1", "rev-test-token", 1, 1, now]
      );

      // Attach a mock SSE stream for host 1 to verify heartbeat does not duplicate-push desiredState over SSE.
      const sseFrames = [];
      const mockRes = {
        destroyed: false,
        writableEnded: false,
        writableFinished: false,
        write(chunk) { sseFrames.push(String(chunk)); return true; },
        once() {},
        off() {},
        end() { this.writableEnded = true; },
      };
      const streamHandle = registerAgentEventClient(1, "rev-test-token", mockRes);

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.agentToken = String(req.headers.authorization || "").replace(/^Bearer /, "");
        next();
      });
      const router = express.Router();
      registerAgentHeartbeatRoute(router);
      app.use(router);
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = "http://127.0.0.1:" + server.address().port;

      try {
        // 1. Agent connects right after Panel restart reporting pre-restart revision 12 and an older hash.
        const firstRes = await fetch(base + "/api/agent/heartbeat", {
          method: "POST",
          headers: { authorization: "Bearer rev-test-token", "content-type": "application/json" },
          body: JSON.stringify({
            agentVersion: "0.0.1-rc",
            forceReconcile: true,
            agentLastReceivedRevision: 12,
            agentLastAppliedRevision: 12,
            agentLastReceivedHash: "old-pre-restart-hash",
            agentLastAppliedHash: "old-pre-restart-hash",
          }),
        });
        assert.equal(firstRes.status, 200);
        const firstBody = await firstRes.json();
        assert.ok(firstBody.desiredState, "first heartbeat must deliver desiredState");
        assert.equal(firstBody.desiredState.configRevision, 13, "configRevision must advance strictly past pre-restart agent revision 12");
        assert.equal(sseFrames.length, 0, "heartbeat must not duplicate-push desiredState over SSE when already returned in HTTP response");
        for (const action of firstBody.desiredState.actions) {
          if (action.forwardType === "gost-runtime-sync" || action.forwardType === "realm-tunnel-sync") {
            assert.equal(action.forceRuntimeSync, false, "forceReconcile heartbeat must not echo forceRuntimeSync=true and trigger an agent sync loop");
          }
        }

        const [hostAfterFirst] = await runtime.queryRaw(
          'SELECT "agentLastReceivedRevision","agentLastAppliedRevision","agentLastReceivedHash","agentLastAppliedHash" FROM "hosts" WHERE "id"=1'
        );
        assert.equal(Number(hostAfterFirst.agentLastReceivedRevision), 12);
        assert.equal(Number(hostAfterFirst.agentLastAppliedRevision), 12);
        assert.equal(hostAfterFirst.agentLastReceivedHash, "old-pre-restart-hash");

        // 2. Agent applies revision 13 and reports back on the next normal heartbeat (after coalesce window).
        agentHeartbeatGate.clear(1);
        const appliedHash = firstBody.desiredState.configHash;
        const secondRes = await fetch(base + "/api/agent/heartbeat", {
          method: "POST",
          headers: { authorization: "Bearer rev-test-token", "content-type": "application/json" },
          body: JSON.stringify({
            agentVersion: "0.0.1-rc",
            agentLastReceivedRevision: 13,
            agentLastAppliedRevision: 13,
            agentLastReceivedHash: appliedHash,
            agentLastAppliedHash: appliedHash,
          }),
        });
        assert.equal(secondRes.status, 200);
        const secondBody = await secondRes.json();
        assert.equal(secondBody.desiredState, undefined, "steady-state heartbeat within resend window must not resend desiredState");
        assert.equal(sseFrames.length, 0, "steady-state heartbeat must not emit additional SSE frames");

        // 3. Even if a forced reconcile arrives for the unchanged hash, revision stays 13 and SSE is not spammed again.
        const thirdRes = await fetch(base + "/api/agent/heartbeat", {
          method: "POST",
          headers: { authorization: "Bearer rev-test-token", "content-type": "application/json" },
          body: JSON.stringify({
            agentVersion: "0.0.1-rc",
            forceReconcile: true,
            agentLastReceivedRevision: 13,
            agentLastAppliedRevision: 13,
            agentLastReceivedHash: appliedHash,
            agentLastAppliedHash: appliedHash,
          }),
        });
        assert.equal(thirdRes.status, 200);
        const thirdBody = await thirdRes.json();
        assert.equal(thirdBody.desiredState?.configRevision, 13, "unchanged forced reconcile must keep revision monotonic and stable");
        assert.equal(sseFrames.length, 0, "unchanged forced reconcile must not spam SSE with duplicate desiredState");

        const [hostAfterSecond] = await runtime.queryRaw(
          'SELECT "agentLastReceivedRevision","agentLastAppliedRevision","agentLastReceivedHash","agentLastAppliedHash" FROM "hosts" WHERE "id"=1'
        );
        assert.equal(Number(hostAfterSecond.agentLastReceivedRevision), 13);
        assert.equal(Number(hostAfterSecond.agentLastAppliedRevision), 13);
        assert.equal(hostAfterSecond.agentLastReceivedHash, appliedHash);
        assert.equal(hostAfterSecond.agentLastAppliedHash, appliedHash);
      } finally {
        streamHandle.close();
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      await runtime.closeDatabase();
    }
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: dbPath },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("editing tunnel strategy/mode and port-forward tool updates template rules and dispatches updated desiredState to agents", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-edit-sync-"));
  const dbPath = path.join(dir, "edit-sync.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import express from "express";
    import http from "node:http";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const { registerAgentHeartbeatRoute } = await import(url("server/agentHeartbeatRoute.ts"));
    const { agentHeartbeatGate } = await import(url("server/agentHeartbeatGate.ts"));
    const { registerAgentEventClient } = await import(url("server/agentEvents.ts"));
    const { tunnelsRouter } = await import(url("server/routers/tunnels.ts"));
    const { createForwardGroupFromInput, updateForwardGroupFromInput } = await import(url("server/services/forwardGroupService.ts"));
    const { updateAgentToolInventory } = await import(url("server/agentToolInventory.ts"));
    const db = await import(url("server/db.ts"));

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);
      await runtime.executeRaw('INSERT INTO "users" ("id","username","password","role") VALUES (?,?,?,?)', [1, "admin", "hash", "admin"]);
      await runtime.executeRaw('INSERT INTO "hosts" ("id","name","ip","ipv4","agentToken","userId","isOnline","lastHeartbeat") VALUES (?,?,?,?,?,?,?,?)', [1, "entry-1", "198.51.100.1", "198.51.100.1", "tok-1", 1, 1, now]);
      await runtime.executeRaw('INSERT INTO "hosts" ("id","name","ip","ipv4","agentToken","userId","isOnline","lastHeartbeat") VALUES (?,?,?,?,?,?,?,?)', [2, "exit-1", "198.51.100.2", "198.51.100.2", "tok-2", 1, 1, now]);
      await runtime.executeRaw('INSERT INTO "hosts" ("id","name","ip","ipv4","agentToken","userId","isOnline","lastHeartbeat") VALUES (?,?,?,?,?,?,?,?)', [3, "exit-2", "198.51.100.3", "198.51.100.3", "tok-3", 1, 1, now]);

      for (const hid of [1, 2, 3]) {
        updateAgentToolInventory(hid, { iptables: true, nftables: true, realm: true, socat: true, gost: true }, Date.now());
      }

      const sseByHost = new Map([[1, []], [2, []], [3, []]]);
      const handles = [1, 2, 3].map((hid) => registerAgentEventClient(hid, "tok-" + hid, {
        destroyed: false,
        writableEnded: false,
        writableFinished: false,
        write(chunk) { sseByHost.get(hid).push(String(chunk)); return true; },
        once() {},
        off() {},
        end() { this.writableEnded = true; },
      }));

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.agentToken = String(req.headers.authorization || "").replace(/^Bearer /, "");
        next();
      });
      const router = express.Router();
      registerAgentHeartbeatRoute(router);
      app.use(router);
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = "http://127.0.0.1:" + server.address().port;

      const hb = async (hostId, extra = {}) => {
        agentHeartbeatGate.clear(hostId);
        const res = await fetch(base + "/api/agent/heartbeat", {
          method: "POST",
          headers: { authorization: "Bearer tok-" + hostId, "content-type": "application/json" },
          body: JSON.stringify({ agentVersion: "0.0.1-rc", ...extra }),
        });
        assert.equal(res.status, 200);
        return res.json();
      };

      const caller = tunnelsRouter.createCaller({
        user: { id: 1, role: "admin", username: "admin" },
        req: { headers: {} },
        res: {},
      });

      try {
        // 1. Create a multi-exit GOST tunnel with round_robin strategy and attach a forward rule.
        const created = await caller.create({
          name: "t-sync",
          mode: "tls",
          entryHostIds: [1],
          exitHostIds: [2, 3],
          loadBalanceStrategy: "round_robin",
        });
        await runtime.executeRaw(
          'INSERT INTO "forward_rules" ("id","hostId","name","forwardType","protocol","tunnelId","tunnelExitPort","sourcePort","targetIp","targetPort","isEnabled","isRunning","pendingDelete","userId") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [10, 1, "rule-t", "gost", "both", created.id, created.listenPort, 10000, "203.0.113.10", 8080, 1, 0, 0, 1]
        );

        const hbEntry1 = await hb(1);
        assert.ok(hbEntry1.desiredState, "entry host must receive initial desiredState");
        const entryGostApply = hbEntry1.desiredState.actions.find((a) => a.ruleId === 10 && a.forwardType === "gost" && a.op === "apply");
        assert.ok(entryGostApply, "GOST tunnel rule must emit a per-rule apply action for backend cleanup & status reporting");
        const gostSync1 = hbEntry1.desiredState.actions.find((a) => a.forwardType === "gost-runtime-sync");
        const gostJson1 = JSON.parse(Buffer.from(gostSync1.managedConfigs[0].contentBase64, "base64").toString("utf8"));
        assert.equal(gostJson1.chains[0].hops[0].selector.strategy, "round");

        // 2. Edit tunnel strategy round_robin -> fallback and verify entry host receives SSE refresh + updated GOST chain strategy.
        const framesBeforeEdit = sseByHost.get(1).length;
        await caller.update({
          id: created.id,
          entryHostIds: [1],
          exitHostIds: [2, 3],
          loadBalanceStrategy: "fallback",
          rateLimitMbps: 50,
        });
        assert.ok(sseByHost.get(1).length > framesBeforeEdit, "editing tunnel strategy/rateLimit must push urgent refresh to entry host");

        const hbEntry2 = await hb(1, {
          agentLastReceivedRevision: hbEntry1.desiredState.configRevision,
          agentLastAppliedRevision: hbEntry1.desiredState.configRevision,
          agentLastReceivedHash: hbEntry1.desiredState.configHash,
          agentLastAppliedHash: hbEntry1.desiredState.configHash,
        });
        assert.ok(hbEntry2.desiredState, "entry host must receive updated desiredState after tunnel strategy/rateLimit edit");
        assert.ok(hbEntry2.desiredState.configRevision > hbEntry1.desiredState.configRevision);
        const gostSync2 = hbEntry2.desiredState.actions.find((a) => a.forwardType === "gost-runtime-sync");
        const gostJson2 = JSON.parse(Buffer.from(gostSync2.managedConfigs[0].contentBase64, "base64").toString("utf8"));
        assert.equal(gostJson2.chains[0].hops[0].selector.strategy, "fifo");
        assert.ok(gostJson2.limiters.length > 0, "edited rateLimitMbps must be emitted in GOST limiters");

        // 3. Edit tunnel mode tls -> realm_tls and verify exit host receives Realm endpoints and entry host switches rule to realm.
        await caller.update({
          id: created.id,
          mode: "realm_tls",
          entryHostIds: [1],
          exitHostIds: [2, 3],
          loadBalanceStrategy: "fallback",
        });
        const hbExitRealm = await hb(2);
        const realmSyncExit = hbExitRealm.desiredState.actions.find((a) => a.forwardType === "realm-tunnel-sync");
        const realmToml = Buffer.from(realmSyncExit.managedConfigs[0].contentBase64, "base64").toString("utf8");
        assert.match(realmToml, /\[\[endpoints\]\]/);

        // 4. Switch tunnel back realm_tls -> tls and verify exit host emits realm-tunnel-sync (stopping) BEFORE gost-runtime-sync (starting).
        await caller.update({
          id: created.id,
          mode: "tls",
          entryHostIds: [1],
          exitHostIds: [2, 3],
          loadBalanceStrategy: "random",
        });
        const hbExitGost = await hb(2, {
          agentLastReceivedRevision: hbExitRealm.desiredState.configRevision,
          agentLastAppliedRevision: hbExitRealm.desiredState.configRevision,
          agentLastReceivedHash: hbExitRealm.desiredState.configHash,
          agentLastAppliedHash: hbExitRealm.desiredState.configHash,
        });
        const realmIdx = hbExitGost.desiredState.actions.findIndex((a) => a.forwardType === "realm-tunnel-sync");
        const gostIdx = hbExitGost.desiredState.actions.findIndex((a) => a.forwardType === "gost-runtime-sync");
        assert.ok(realmIdx >= 0 && gostIdx >= 0 && realmIdx < gostIdx, "stopping realm-tunnel-sync must be ordered before starting gost-runtime-sync");

        // 5. Create a Port Forward (iptables) with a template rule, edit tool iptables -> nftables, and verify template + child + agent sync.
        const groupId = await createForwardGroupFromInput({
          name: "pf-sync",
          groupMode: "port",
          groupType: "host",
          forwardType: "iptables",
          protocol: "both",
          failoverSeconds: 60,
          recoverSeconds: 120,
          autoFailback: false,
          isEnabled: true,
          members: [{ memberType: "host", hostId: 1, priority: 0, isEnabled: true }],
        }, 1);
        await runtime.executeRaw(
          'INSERT INTO "forward_rules" ("id","hostId","name","forwardType","protocol","forwardGroupId","isForwardGroupTemplate","sourcePort","targetIp","targetPort","isEnabled","isRunning","pendingDelete","userId") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [20, 1, "pf-rule-1", "iptables", "both", groupId, 1, 10001, "203.0.113.20", 443, 1, 0, 0, 1]
        );
        await db.syncForwardGroupRules(groupId);
        await updateForwardGroupFromInput(groupId, {
          name: "pf-sync",
          groupMode: "port",
          groupType: "host",
          forwardType: "nftables",
          protocol: "both",
          failoverSeconds: 60,
          recoverSeconds: 120,
          autoFailback: false,
          isEnabled: true,
          members: [{ memberType: "host", hostId: 1, priority: 0, isEnabled: true }],
        });
        const [templateRow] = await runtime.queryRaw('SELECT "forwardType" FROM "forward_rules" WHERE "id"=20');
        assert.equal(templateRow.forwardType, "nftables", "template rule forwardType must sync when port forward tool changes");
        const childRows = await runtime.queryRaw('SELECT "forwardType" FROM "forward_rules" WHERE "forwardGroupRuleId"=20 AND "pendingDelete"=0');
        assert.equal(childRows.length, 1);
        assert.equal(childRows[0].forwardType, "nftables", "child rule forwardType must sync when port forward tool changes");
        const hbPortAfter = await hb(1);
        const nftAction = hbPortAfter.desiredState.actions.find((a) => a.sourcePort === 10001 && a.forwardType === "nftables" && a.op === "apply");
        assert.ok(nftAction, "agent heartbeat must deliver updated nftables port-forward action");
      } finally {
        for (const h of handles) h.close();
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      await runtime.closeDatabase();
    }
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: dbPath },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
