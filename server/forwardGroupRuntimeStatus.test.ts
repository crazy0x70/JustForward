import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { summarizeForwardGroupRuntime } from "./forwardGroupRuntimeStatus";

test("forward group runtime requires every expected managed child listener", () => {
  const base = {
    group: { id: 1, groupMode: "failover", isEnabled: true },
    members: [
      { id: 11, isEnabled: true },
      { id: 12, isEnabled: true },
    ],
    templateRules: [{ id: 100, isEnabled: true, pendingDelete: false }],
  };

  const partial = summarizeForwardGroupRuntime({
    ...base,
    childRules: [
      { id: 101, forwardGroupRuleId: 100, forwardGroupMemberId: 11, isEnabled: true, isRunning: true, pendingDelete: false },
      { id: 103, forwardGroupRuleId: 100, forwardGroupMemberId: 11, isEnabled: true, isRunning: true, pendingDelete: false },
    ],
  });
  assert.equal(partial.status, "degraded");
  assert.equal(partial.expectedRuleCount, 2);
  assert.equal(partial.runningRuleCount, 1);
  assert.equal(partial.failedRuleCount, 1);
  assert.equal(partial.ruleStatuses[0]?.status, "degraded");

  const healthy = summarizeForwardGroupRuntime({
    ...base,
    childRules: [
      { id: 101, forwardGroupRuleId: 100, forwardGroupMemberId: 11, isEnabled: true, isRunning: true, pendingDelete: false },
      { id: 102, forwardGroupRuleId: 100, forwardGroupMemberId: 12, isEnabled: true, isRunning: true, pendingDelete: false },
    ],
  });
  assert.equal(healthy.status, "running");
  assert.equal(healthy.failedRuleCount, 0);
});

test("forward chain runtime includes external entry listeners", () => {
  const summary = summarizeForwardGroupRuntime({
    group: { id: 2, groupMode: "chain", entryGroupId: 9, isEnabled: true },
    members: [{ id: 21, hostId: 201, isEnabled: true }, { id: 22, hostId: 202, isEnabled: true }],
    entryMembers: [{ id: 91, hostId: 901, isEnabled: true }, { id: 92, hostId: 902, isEnabled: true }],
    templateRules: [{ id: 200, isEnabled: true, pendingDelete: false }],
    childRules: [],
  });

  assert.equal(summary.status, "pending");
  assert.equal(summary.expectedRuleCount, 4);
  assert.equal(summary.ruleStatuses[0]?.expectedRuleCount, 4);
});

test("saved forward group without template rules remains idle", () => {
  const summary = summarizeForwardGroupRuntime({
    group: { id: 3, groupMode: "port", isEnabled: true },
    members: [{ id: 31, isEnabled: true }],
  });
  assert.equal(summary.status, "idle");
  assert.equal(summary.expectedRuleCount, 0);
});

test("getForwardGroupOptions attaches ruleRuntimeStatuses and respects presence confirmed-offline liveness", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-group-options-runtime-"));
  const dbPath = path.join(dir, "options-runtime.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const groups = await import(url("server/repositories/forwardGroupRepository.ts"));
    const { agentFastLivenessTracker } = await import(url("server/agentFastLiveness.ts"));

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);
      await runtime.executeRaw('INSERT INTO "users" ("id","username","password","role") VALUES (?,?,?,?)', [1, "admin", "hash", "admin"]);
      await runtime.executeRaw('INSERT INTO "users" ("id","username","password","role") VALUES (?,?,?,?)', [2, "alice", "hash", "user"]);
      await runtime.executeRaw(
        'INSERT INTO "hosts" ("id","name","ip","ipv4","agentToken","userId","isOnline","lastHeartbeat","agentVersion") VALUES (?,?,?,?,?,?,?,?,?)',
        [10, "port-entry-1", "198.51.100.10", "198.51.100.10", "tok-10", 1, 1, now, "2.2.171"],
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_groups" ("id","name","groupMode","groupType","forwardType","protocol","targetIp","targetPort","isEnabled","userId") VALUES (?,?,?,?,?,?,?,?,?,?)',
        [20, "Port Group A", "port", "host", "realm", "both", "0.0.0.0", 1, 1, 1],
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_group_members" ("id","groupId","memberType","hostId","priority","isEnabled") VALUES (?,?,?,?,?,?)',
        [30, 20, "host", 10, 0, 1],
      );
      // Template rules for admin (userId=1) and alice (userId=2), plus corresponding child rules.
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id","hostId","name","forwardType","protocol","sourcePort","targetIp","targetPort","isEnabled","isRunning","pendingDelete","userId","forwardGroupId","isForwardGroupTemplate") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [200, 10, "admin-tmpl", "realm", "tcp", 18000, "203.0.113.10", 443, 1, 0, 0, 1, 20, 1],
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id","hostId","name","forwardType","protocol","sourcePort","targetIp","targetPort","isEnabled","isRunning","pendingDelete","userId","forwardGroupId","forwardGroupRuleId","forwardGroupMemberId","isForwardGroupTemplate") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [201, 10, "admin-child", "realm", "tcp", 18000, "203.0.113.10", 443, 1, 0, 0, 1, 20, 200, 30, 0],
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id","hostId","name","forwardType","protocol","sourcePort","targetIp","targetPort","isEnabled","isRunning","pendingDelete","userId","forwardGroupId","isForwardGroupTemplate") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [210, 10, "alice-tmpl", "realm", "tcp", 18001, "203.0.113.11", 443, 1, 0, 0, 2, 20, 1],
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id","hostId","name","forwardType","protocol","sourcePort","targetIp","targetPort","isEnabled","isRunning","pendingDelete","userId","forwardGroupId","forwardGroupRuleId","forwardGroupMemberId","isForwardGroupTemplate") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [211, 10, "alice-child", "realm", "tcp", 18001, "203.0.113.11", 443, 1, 1, 0, 2, 20, 210, 30, 0],
      );

      // Before admin's child rule confirms listening, group runtime is degraded (1 running / 2 expected).
      const before = await groups.getForwardGroupOptions([20]);
      assert.equal(before.length, 1);
      assert.equal(before[0].templateRuleCount, 2);
      assert.equal(before[0].runtimeStatus, "degraded");
      assert.equal(before[0].runtimeExpectedRuleCount, 2);
      assert.equal(before[0].runtimeConfiguredRuleCount, 2);
      assert.equal(before[0].runtimeRunningRuleCount, 1);
      assert.equal(before[0].runtimeFailedRuleCount, 1);
      assert.equal(before[0].members[0].host.isOnline, true);
      const adminStatusBefore = before[0].ruleRuntimeStatuses.find((s) => Number(s.templateRuleId) === 200);
      const aliceStatusBefore = before[0].ruleRuntimeStatuses.find((s) => Number(s.templateRuleId) === 210);
      assert.equal(adminStatusBefore?.status, "pending");
      assert.equal(adminStatusBefore?.userId, 1);
      assert.equal(aliceStatusBefore?.status, "running");
      assert.equal(aliceStatusBefore?.userId, 2);

      // Non-admin scoping via filterForwardGroupFieldsForUse only exposes alice's rule status and strips userId.
      const scopedAlice = groups.filterForwardGroupFieldsForUse(before, undefined, 2);
      assert.equal(scopedAlice[0].runtimeStatus, "running");
      assert.equal(scopedAlice[0].ruleRuntimeStatuses.length, 1);
      assert.equal(scopedAlice[0].ruleRuntimeStatuses[0].templateRuleId, 210);
      assert.equal("userId" in scopedAlice[0].ruleRuntimeStatuses[0], false);

      // Once admin's child rule confirms listening, getForwardGroupOptions reflects running.
      await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning"=1 WHERE "id"=201');
      const after = await groups.getForwardGroupOptions([20]);
      assert.equal(after[0].runtimeStatus, "running");
      assert.equal(after[0].runtimeRunningRuleCount, 2);
      assert.equal(after[0].runtimeFailedRuleCount, 0);
      const adminStatusAfter = after[0].ruleRuntimeStatuses.find((s) => Number(s.templateRuleId) === 200);
      assert.equal(adminStatusAfter?.status, "running");

      // Presence-capable host confirmed offline overrides stale fresh DB heartbeat in hydrated members.
      agentFastLivenessTracker.registerHost({ id: 10, agentVersion: "2.2.171", isOnline: true, lastHeartbeat: new Date() });
      const internalState = agentFastLivenessTracker.hosts.get(10);
      internalState.confirmedOffline = true;
      const offlineOptions = await groups.getForwardGroupOptions([20]);
      assert.equal(offlineOptions[0].members[0].host.isOnline, false);
      agentFastLivenessTracker.clear();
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
