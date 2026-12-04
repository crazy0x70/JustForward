import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("disabling an account revokes every auth session and clears all leases", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-account-disable-"));
  const databasePath = path.join(directory, "session.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const users = await import(url("server/repositories/userRepository.ts"));
    const sessions = await import(url("server/repositories/sessionRepository.ts"));
    const session = await import(url("server/session.ts"));
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw('INSERT INTO "users" ("id", "username", "password", "name", "role", "accountEnabled") VALUES (?, ?, ?, ?, ?, ?)', [1, "admin@example.com", "x", "Admin", "user", 1]);
      for (const [kind, sid] of [["browser", "browser-1"], ["mobile", "mobile-1"], ["telegram", "telegram-1"]]) {
        await sessions.createAuthSession({ userId: 1, sid, kind, expiresAt: new Date(Date.now() + 60_000) });
        await users.setUserSessionToken(1, kind, session.encodeSessionLease(sid), { touchUserUpdatedAt: false });
      }

      await users.setUserAccountEnabled(1, false);
      const rows = await runtime.queryRaw('SELECT "sid", "revokedAt", "revokeReason" FROM "auth_sessions" WHERE "userId" = ? ORDER BY "sid"', [1]);
      assert.equal(rows.length, 3);
      assert.ok(rows.every((row) => row.revokedAt));
      assert.ok(rows.every((row) => row.revokeReason === "account_disabled"));
      const user = (await users.getUserById(1));
      assert.equal(Boolean(user.accountEnabled), false);
      assert.equal(user.browserSessionToken, null);
      assert.equal(user.mobileSessionToken, null);
      assert.equal(user.telegramSessionToken, null);
    } finally {
      await runtime.closeDatabase();
    }
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: databasePath },
    encoding: "utf8",
    timeout: 60_000,
  });
  fs.rmSync(directory, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("deleting a user purges sessions and forward rules, releases host/tunnel ports, and refreshes Agents", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-user-delete-"));
  const databasePath = path.join(directory, "user-delete.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const db = await import(url("server/db.ts"));
    const sessions = await import(url("server/repositories/sessionRepository.ts"));
    const agentEvents = await import(url("server/agentEvents.ts"));
    const { usersRouter } = await import(url("server/routers/users.ts"));

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw(
        'INSERT INTO "users" ("id", "username", "password", "role", "accountEnabled") VALUES (1, \'admin\', \'x\', \'admin\', 1), (2, \'customer\', \'x\', \'user\', 1)',
      );
      await sessions.createAuthSession({ userId: 2, sid: "sess-del-1", kind: "browser", expiresAt: new Date(Date.now() + 60_000) });

      for (const [id, name, ip] of [[10, "entry", "198.51.100.10"], [11, "exit-a", "198.51.100.11"], [12, "exit-b", "198.51.100.12"]]) {
        await runtime.executeRaw(
          'INSERT INTO "hosts" ("id", "name", "ip", "ipv4", "entryIp", "userId", "isOnline", "portRangeStart", "portRangeEnd") VALUES (?, ?, ?, ?, ?, 1, 1, 10000, 25000)',
          [id, name, ip, ip, ip],
        );
      }
      await runtime.executeRaw(
        'INSERT INTO "tunnels" ("id", "name", "entryHostId", "exitHostId", "mode", "listenPort", "userId", "isEnabled", "isRunning") VALUES (20, \'realm-tun\', 10, 11, \'realm_tcp\', 20000, 1, 1, 1)',
      );
      await runtime.executeRaw(
        'INSERT INTO "tunnel_exit_nodes" ("id", "tunnelId", "seq", "hostId", "listenPort", "isEnabled") VALUES (201, 20, 1, 12, 20001, 1)',
      );
      await runtime.executeRaw('INSERT INTO "user_host_permissions" ("userId", "hostId") VALUES (2, 10)');
      await runtime.executeRaw('INSERT INTO "user_tunnel_permissions" ("userId", "tunnelId") VALUES (2, 20)');
      await runtime.executeRaw('INSERT INTO "rule_groups" ("id", "userId", "name") VALUES (30, 2, \'g1\')');

      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id", "hostId", "name", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning", "pendingDelete") VALUES (101, 10, \'direct-r\', \'iptables\', \'tcp\', 14001, \'203.0.113.1\', 80, 2, 1, 1, 0)',
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_rules" ("id", "hostId", "name", "forwardType", "protocol", "tunnelId", "tunnelExitPort", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning", "pendingDelete") VALUES (102, 10, \'tunnel-r\', \'gost\', \'tcp\', 20, 19002, 14002, \'203.0.113.2\', 443, 2, 1, 1, 0)',
      );
      await runtime.executeRaw(
        'INSERT INTO "forward_rule_tunnel_exits" ("ruleId", "tunnelId", "exitNodeId", "exitSeq", "exitHostId", "tunnelExitPort") VALUES (102, 20, 201, 1, 12, 19003)',
      );
      await runtime.executeRaw('INSERT INTO "rule_group_members" ("userId", "ruleId", "groupId") VALUES (2, 101, 30)');

      assert.equal(await db.isPortUsedOnHost(10, 14001, undefined, "tcp"), true);
      assert.equal(await db.isPortUsedOnHost(10, 14002, undefined, "tcp"), true);
      assert.equal(await db.isPortUsedOnHost(11, 19002, undefined, "tcp"), true);
      assert.equal(await db.isPortUsedOnHost(12, 19003, undefined, "tcp"), true);

      const refreshedHosts = [];
      const handles = [10, 11, 12].map((hid) =>
        agentEvents.registerAgentEventClient(hid, "tok-" + hid, {
          writableEnded: false,
          write() {
            const sqlite = runtime.getSqlite();
            const remaining = sqlite.prepare('SELECT COUNT(*) AS c FROM "forward_rules" WHERE "userId" = 2').get().c;
            assert.equal(remaining, 0, "Agent refresh must run after user rules are deleted");
            refreshedHosts.push(hid);
            return true;
          },
          end() {},
        }),
      );

      const adminCaller = usersRouter.createCaller({
        req: { headers: {} },
        res: { clearCookie() {} },
        user: { id: 1, username: "admin", role: "admin", accountEnabled: true },
        authSession: null,
        authFailureReason: null,
      });
      await adminCaller.delete({ userId: 2 });
      handles.forEach((h) => h.close());

      assert.deepEqual(refreshedHosts.sort((a, b) => a - b), [10, 11, 12]);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "users" WHERE "id" = 2'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "auth_sessions" WHERE "userId" = 2'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_rules" WHERE "userId" = 2'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "forward_rule_tunnel_exits"'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "rule_groups" WHERE "userId" = 2'))[0].c, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS c FROM "rule_group_members" WHERE "userId" = 2'))[0].c, 0);
      assert.equal(await db.isPortUsedOnHost(10, 14001, undefined, "tcp"), false);
      assert.equal(await db.isPortUsedOnHost(10, 14002, undefined, "tcp"), false);
      assert.equal(await db.isPortUsedOnHost(11, 19002, undefined, "tcp"), false);
      assert.equal(await db.isPortUsedOnHost(12, 19003, undefined, "tcp"), false);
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
        JUSTFORWARD_TEST_DB: databasePath,
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
        JUSTFORWARD_JWT_SECRET_PATH: path.join(directory, "jwt.secret"),
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
