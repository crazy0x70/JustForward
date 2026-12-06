import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentStatusOrderGuard, normalizeAgentStatusIssuedAt } from "./agentStatusOrdering";
import { stableDesiredStateHash } from "./agentHeartbeatRoute";

test("Agent status ordering accepts equal/new epochs and rejects older results", () => {
  const guard = new AgentStatusOrderGuard();
  const now = 2_000_000;
  assert.equal(guard.accept("host:1:rule:7", 100, now), true);
  assert.equal(guard.accept("host:1:rule:7", 200, now), true);
  assert.equal(guard.accept("host:1:rule:7", 100, now), false);
  assert.equal(guard.accept("host:1:rule:7", 200, now), true);
  assert.equal(guard.accept("host:2:rule:7", 100, now), true);
});

test("Agent status ordering rejects an old ACK after a newer action is dispatched", () => {
  const guard = new AgentStatusOrderGuard();
  const now = 2_000_000;
  guard.expect("host:1:rule:9", 300, now);
  assert.equal(guard.accept("host:1:rule:9", 200, now), false);
  assert.equal(guard.accept("host:1:rule:9", 300, now), true);
});

test("Agent status ordering keeps legacy and invalid timestamps compatible", () => {
  const guard = new AgentStatusOrderGuard();
  const now = 2_000_000;
  assert.equal(guard.accept("host:1:rule:8", undefined, now), true);
  assert.equal(guard.accept("host:1:rule:8", 100, now), true);
  assert.equal(guard.accept("host:1:rule:8", now + 10 * 60 * 1000, now), true);
  assert.equal(normalizeAgentStatusIssuedAt(now + 10 * 60 * 1000, now), 0);
});

test("Agent status ordering bounds state capacity and resets cleanly on clear()", () => {
  const guard = new AgentStatusOrderGuard(3, 10_000);
  const now = 3_000_000;
  guard.expect("k1", 100, now);
  guard.expect("k2", 100, now);
  guard.expect("k3", 100, now);
  guard.expect("k4", 100, now);
  // k1 was evicted by capacity cap 3, so epoch 50 is accepted again; k4 remains enforced
  assert.equal(guard.accept("k1", 50, now), true);
  assert.equal(guard.accept("k4", 50, now), false);
  guard.clear();
  assert.equal(guard.accept("k4", 50, now), true);
});

test("stableDesiredStateHash ignores reportStatus so running-state flips do not churn config hashes", () => {
  const baseAction = {
    op: "apply",
    ruleId: 42,
    forwardType: "realm",
    protocol: "both",
    sourcePort: 12000,
    targetIp: "203.0.113.10",
    targetPort: 443,
  };
  const hashWithReport = stableDesiredStateHash([{ ...baseAction, reportStatus: true }]);
  const hashWithoutReport = stableDesiredStateHash([baseAction]);
  const hashWithFalseReport = stableDesiredStateHash([{ ...baseAction, reportStatus: false }]);
  assert.equal(hashWithReport, hashWithoutReport);
  assert.equal(hashWithFalseReport, hashWithoutReport);
});

test("forceReconcile heartbeat with unchanged desiredStateHash preserves in-flight rule-status and emits reportStatus while not running", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-pf-reconcile-"));
  const dbPath = path.join(dir, "reconcile.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import express from "express";
    import http from "node:http";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const {
      invalidateAgentDesiredStateCache,
      registerAgentHeartbeatRoute,
    } = await import(url("server/agentHeartbeatRoute.ts"));
    const { registerAgentStatusRoutes } = await import(url("server/agentStatusRoutes.ts"));
    const { updateAgentToolInventory } = await import(url("server/agentToolInventory.ts"));

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);
      await runtime.executeRaw(
        'INSERT INTO "users" ("id","username","password","role") VALUES (?,?,?,?)',
        [1, "admin", "hash", "admin"],
      );
      await runtime.executeRaw(
        'INSERT INTO "hosts" ("id","name","ip","ipv4","agentToken","userId","isOnline","lastHeartbeat") VALUES (?,?,?,?,?,?,?,?)',
        [1, "entry-1", "198.51.100.1", "198.51.100.1", "tok-1", 1, 1, now],
      );
      await runtime.executeRaw(
        'INSERT INTO "hosts" ("id","name","ip","ipv4","agentToken","userId","isOnline","lastHeartbeat") VALUES (?,?,?,?,?,?,?,?)',
        [2, "exit-1", "198.51.100.2", "198.51.100.2", "tok-2", 1, 1, now],
      );
      updateAgentToolInventory(1, { iptables: true, nftables: true, realm: true, socat: true, gost: true }, Date.now());
      updateAgentToolInventory(2, { iptables: true, nftables: true, realm: true, socat: true, gost: true }, Date.now());

      // Insert direct/port-forward rule, GOST tunnel + rule, and Realm tunnel + rule (all initially isRunning = 0).
      await runtime.executeRaw(
        'INSERT INTO "tunnels" ("id","name","mode","entryHostId","exitHostId","listenPort","isEnabled","isRunning","userId") VALUES (?,?,?,?,?,?,?,?,?)',
        [10, "gost-tun", "tls", 1, 2, 21000, 1, 1, 1],
      );
      await runtime.executeRaw(
        'INSERT INTO "tunnels" ("id","name","mode","entryHostId","exitHostId","listenPort","isEnabled","isRunning","userId") VALUES (?,?,?,?,?,?,?,?,?)',
        [11, "realm-tun", "realm_tls", 1, 2, 21001, 1, 1, 1],
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id","hostId","name","forwardType","protocol","sourcePort","targetIp","targetPort","isEnabled","isRunning","pendingDelete","userId") VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [101, 1, "direct-rule", "realm", "tcp", 15001, "203.0.113.10", 443, 1, 0, 0, 1],
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id","hostId","name","forwardType","protocol","tunnelId","tunnelExitPort","sourcePort","targetIp","targetPort","isEnabled","isRunning","pendingDelete","userId") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [102, 1, "gost-rule", "gost", "tcp", 10, 21000, 15002, "203.0.113.11", 443, 1, 0, 0, 1],
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id","hostId","name","forwardType","protocol","tunnelId","tunnelExitPort","sourcePort","targetIp","targetPort","isEnabled","isRunning","pendingDelete","userId") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [103, 1, "realm-rule", "realm", "tcp", 11, 21001, 15003, "203.0.113.12", 443, 1, 0, 0, 1],
      );

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.agentToken = String(req.headers.authorization || "").replace(/^Bearer /, "");
        next();
      });
      const router = express.Router();
      registerAgentHeartbeatRoute(router);
      registerAgentStatusRoutes(router);
      app.use(router);
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = "http://127.0.0.1:" + server.address().port;

      const post = async (route, body) => {
        const res = await fetch(base + route, {
          method: "POST",
          headers: { authorization: "Bearer tok-1", "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 200, route + " status=" + res.status);
        return res.json();
      };

      try {
        // Heartbeat #1 (t1): all 3 rules have isRunning=0, so all 3 apply actions must set reportStatus: true.
        const hb1 = await post("/api/agent/heartbeat", { agentVersion: "2.2.171" });
        assert.ok(hb1.desiredState, "hb1 must send desiredState");
        const t1 = Number(hb1.desiredState.issuedAt);
        const hash1 = hb1.desiredState.configHash;
        const rev1 = hb1.desiredState.configRevision;
        for (const ruleId of [101, 102, 103]) {
          const action = hb1.desiredState.actions.find((a) => a.op === "apply" && Number(a.ruleId) === ruleId);
          assert.ok(action, "expected apply action for rule " + ruleId);
          assert.equal(action.reportStatus, true, "rule " + ruleId + " must set reportStatus=true when isRunning=false");
        }

        // Wait a tiny tick so Heartbeat #2 gets strictly greater responseIssuedAt (t2 > t1).
        await new Promise((resolve) => setTimeout(resolve, 15));

        // Heartbeat #2 (forceReconcile: true, t2 > t1) arrives BEFORE in-flight rule-status-batch from t1!
        const hb2 = await post("/api/agent/heartbeat", {
          agentVersion: "2.2.171",
          forceReconcile: true,
          agentLastReceivedRevision: rev1,
          agentLastAppliedRevision: rev1,
          agentLastReceivedHash: hash1,
          agentLastAppliedHash: hash1,
        });
        assert.ok(hb2.desiredState, "hb2 forceReconcile must send desiredState");
        assert.ok(Number(hb2.desiredState.issuedAt) > t1, "hb2 issuedAt must be strictly after hb1");
        assert.equal(hb2.desiredState.configHash, hash1, "hb2 hash must remain identical");
        assert.equal(hb2.desiredState.configRevision, rev1, "hb2 revision must remain identical");
        for (const ruleId of [101, 102, 103]) {
          const action = hb2.desiredState.actions.find((a) => a.op === "apply" && Number(a.ruleId) === ruleId);
          assert.equal(action?.reportStatus, true, "hb2 must still request reportStatus while rule is not running");
        }

        // Now in-flight /api/agent/rule-status-batch from t1 arrives! Must NOT be rejected as stale!
        const batchRes = await post("/api/agent/rule-status-batch", {
          statuses: [
            { ruleId: 101, sourcePort: 15001, targetPort: 443, protocol: "tcp", forwardType: "realm", isRunning: true, issuedAt: t1 },
            { ruleId: 102, tunnelId: 10, sourcePort: 15002, targetPort: 443, protocol: "tcp", forwardType: "gost", isRunning: true, issuedAt: t1 },
            { ruleId: 103, tunnelId: 11, sourcePort: 15003, targetPort: 21001, protocol: "tcp", forwardType: "realm", isRunning: true, issuedAt: t1 },
          ],
        });
        assert.equal(batchRes.accepted, 3, "all 3 in-flight status reports from t1 must be accepted");
        assert.equal(batchRes.ignored, 0, "none of the t1 status reports may be ignored as stale: " + JSON.stringify(batchRes));

        const runningRows = await runtime.queryRaw(
          'SELECT "id","isRunning" FROM "forward_rules" WHERE "id" IN (101,102,103) ORDER BY "id" ASC',
        );
        assert.deepEqual(
          runningRows.map((row) => [Number(row.id), Number(row.isRunning)]),
          [[101, 1], [102, 1], [103, 1]],
          "all 3 rules must now be marked isRunning=1 in DB",
        );

        // Heartbeat #3 (forceReconcile: true) now omits reportStatus while keeping the EXACT same desiredStateHash.
        const hb3 = await post("/api/agent/heartbeat", {
          agentVersion: "2.2.171",
          forceReconcile: true,
          agentLastReceivedRevision: rev1,
          agentLastAppliedRevision: rev1,
          agentLastReceivedHash: hash1,
          agentLastAppliedHash: hash1,
        });
        assert.equal(hb3.desiredState.configHash, hash1, "isRunning false->true must not change desiredStateHash");
        assert.equal(hb3.desiredState.configRevision, rev1, "isRunning false->true must not bump configRevision");
        for (const ruleId of [101, 102, 103]) {
          const action = hb3.desiredState.actions.find((a) => a.op === "apply" && Number(a.ruleId) === ruleId);
          assert.equal(action?.reportStatus, undefined, "rule " + ruleId + " must omit reportStatus once isRunning=true");
        }

        // Verify invalidateAgentDesiredStateCache clears AgentHeartbeatGate so an immediate non-forced heartbeat is not coalesced,
        // and when desiredStateHash genuinely changes, agentStatusOrderGuard still advances to reject stale reports from t1.
        await runtime.executeRaw('UPDATE "forward_rules" SET "targetIp"=? WHERE "id"=101', ["203.0.113.99"]);
        await new Promise((resolve) => setTimeout(resolve, 15));
        invalidateAgentDesiredStateCache(1);
        const hbImmediate = await post("/api/agent/heartbeat", { agentVersion: "2.2.171" });
        assert.notEqual(hbImmediate.reconciliationCoalesced, true, "heartbeat after invalidateAgentDesiredStateCache must not be coalesced");
        assert.ok(hbImmediate.desiredState, "heartbeat after cache invalidation must return desiredState");
        assert.notEqual(hbImmediate.desiredState.configHash, hash1, "targetIp edit must change desiredStateHash");

        const staleAfterEdit = await post("/api/agent/rule-status", {
          ruleId: 101,
          sourcePort: 15001,
          targetPort: 443,
          protocol: "tcp",
          forwardType: "realm",
          isRunning: false,
          issuedAt: t1,
        });
        assert.equal(staleAfterEdit.ignored, true, "stale report from t1 must still be ignored after desiredStateHash changes");
        assert.equal(staleAfterEdit.stale, true);
      } finally {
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
