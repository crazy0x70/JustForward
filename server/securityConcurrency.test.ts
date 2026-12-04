import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("security-sensitive database workflows remain atomic under concurrency", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-security-concurrency-"));
  const databasePath = path.join(directory, "security.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const users = await import(url("server/repositories/userRepository.ts"));
    const ports = await import(url("server/portReservations.ts"));

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();

      // Atomic cycle traffic reset: only one concurrent caller resets a user for a given cycle boundary.
      await runtime.executeRaw(
        'INSERT INTO "users" ("id", "username", "password", "role", "trafficAutoReset", "trafficResetDay", "trafficUsed") VALUES (?, ?, ?, ?, ?, ?, ?)',
        [1, "cycle-user", "hash", "user", 1, 15, 500_000],
      );
      const boundary = new Date("2026-08-14T16:00:00.000Z");
      const resetAt = new Date("2026-08-14T17:00:00.000Z");
      const resetResults = await Promise.all(
        Array.from({ length: 12 }, () => users.resetUserTrafficForCycle(1, boundary, resetAt)),
      );
      assert.equal(resetResults.filter(Boolean).length, 1, "at most one concurrent cycle reset should claim the cycle");
      const [user] = await runtime.queryRaw('SELECT "trafficUsed" FROM "users" WHERE "id" = ?', [1]);
      assert.equal(Number(user.trafficUsed), 0);

      // Concurrent port reservations on the same host/port must grant exclusive ownership to exactly one caller.
      const reservations = await Promise.all(
        Array.from({ length: 12 }, () => ports.reserveSpecificHostPort({
          hostId: 10,
          port: 20500,
          protocol: "both",
          isUsed: async () => false,
        })),
      );
      const granted = reservations.filter(Boolean);
      assert.equal(granted.length, 1, "only one concurrent caller may reserve the same host port");
      ports.releaseHostPortReservations(granted);
    } finally {
      await runtime.closeDatabase().catch(() => undefined);
    }
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
