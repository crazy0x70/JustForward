import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ruleTrafficUsed, ruleLimitReason } from "../shared/ruleLimits";

test("rule quota uses cumulative directional totals; optional expiry doesn't depend on creation time", () => {
  assert.equal(ruleTrafficUsed("outbound", 600, 500), 500);
  assert.equal(ruleTrafficUsed("both", 600, 500), 1100);
  assert.equal(ruleTrafficUsed("max", 600, 500), 600);
  assert.equal(ruleLimitReason({ trafficLimit: 1000, trafficMode: "both" }, { bytesIn: 600, bytesOut: 500 }), "traffic_limit");
  assert.equal(ruleLimitReason({ trafficLimit: 1000, trafficMode: "max" }, { bytesIn: 600, bytesOut: 500 }), null);
  assert.equal(ruleLimitReason({ trafficLimit: 0, expiresAt: null }), null);
  assert.equal(ruleLimitReason({ expiresAt: new Date(10) }, undefined, 10), "expired");
  assert.equal(ruleLimitReason({ expiresAt: new Date(11) }, undefined, 10), null);
});

test("real SQLite rule quotas, SSRF private-IP guard, admin permissions, expiry, resets, member inheritance and migration defaults", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-rule-limits-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "server/ruleLimits.fixture.ts"], {
      cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: path.join(directory, "limits.db"), JUSTFORWARD_LOG_DIR: path.join(directory, "logs") },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
