import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("single-device login replaces all prior sessions of the same account without affecting other users", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-login-session-"));
  const databasePath = path.join(directory, "session.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw('INSERT INTO "users" ("id", "username", "password", "name") VALUES (?, ?, ?, ?)', [1, "alice", "x", "Alice"]);
      await runtime.executeRaw('INSERT INTO "users" ("id", "username", "password", "name") VALUES (?, ?, ?, ?)', [2, "bob", "x", "Bob"]);

      const users = await import(url("server/repositories/userRepository.ts"));
      const sessions = await import(url("server/repositories/sessionRepository.ts"));
      const policy = await import(url("server/loginSessionService.ts"));
      const sessionValues = await import(url("server/session.ts"));

      // Alice has active browser + mobile sessions, and Bob has an independent active browser session.
      await sessions.createAuthSession({ userId: 1, sid: "alice-browser-a", kind: "browser", expiresAt: new Date(Date.now() + 60_000) });
      await sessions.createAuthSession({ userId: 1, sid: "alice-mobile-a", kind: "mobile", expiresAt: new Date(Date.now() + 60_000) });
      await users.setUserSessionToken(1, "browser", sessionValues.encodeSessionLease("alice-browser-a"), { touchUserUpdatedAt: false });
      await users.setUserSessionToken(1, "mobile", sessionValues.encodeSessionLease("alice-mobile-a"), { touchUserUpdatedAt: false });
      await policy.createLoginAuthSession({ userId: 2, sid: "bob-browser-a", kind: "browser", expiresAt: new Date(Date.now() + 60_000) });

      // Alice logging in on a new device replaces all of Alice's older sessions (across kinds) but leaves Bob online.
      await policy.createLoginAuthSession({
        userId: 1,
        sid: "alice-browser-b",
        kind: "browser",
        expiresAt: new Date(Date.now() + 60_000),
      });

      const alice = await users.getUserById(1);
      assert.equal(sessionValues.parseSessionLease(alice.browserSessionToken).sid, "alice-browser-b");
      assert.equal(alice.mobileSessionToken, null);
      const aliceRows = await runtime.queryRaw('SELECT "sid", "revokedAt", "revokeReason" FROM "auth_sessions" WHERE "userId" = ? ORDER BY "sid"', [1]);
      assert.equal(aliceRows.length, 3);
      assert.equal(aliceRows[0].sid, "alice-browser-a");
      assert.ok(aliceRows[0].revokedAt);
      assert.equal(aliceRows[0].revokeReason, "replaced_by_login");
      assert.equal(aliceRows[1].sid, "alice-browser-b");
      assert.equal(aliceRows[1].revokedAt, null);
      assert.equal(aliceRows[2].sid, "alice-mobile-a");
      assert.ok(aliceRows[2].revokedAt);
      assert.equal(aliceRows[2].revokeReason, "replaced_by_login");

      const bob = await users.getUserById(2);
      assert.equal(sessionValues.parseSessionLease(bob.browserSessionToken).sid, "bob-browser-a");
      const bobRows = await runtime.queryRaw('SELECT "sid", "revokedAt" FROM "auth_sessions" WHERE "userId" = ?', [2]);
      assert.equal(bobRows.length, 1);
      assert.equal(bobRows[0].revokedAt, null, "another user account must remain online");

      // Concurrent logins for the same account keep exactly one winner.
      await runtime.executeRaw('INSERT INTO "users" ("id", "username", "password", "name") VALUES (?, ?, ?, ?)', [3, "charlie", "x", "Charlie"]);
      await Promise.all([
        policy.createLoginAuthSession({ userId: 3, sid: "concurrent-a", kind: "browser", expiresAt: new Date(Date.now() + 60_000) }),
        policy.createLoginAuthSession({ userId: 3, sid: "concurrent-b", kind: "browser", expiresAt: new Date(Date.now() + 60_000) }),
      ]);
      const concurrentRows = await runtime.queryRaw('SELECT "sid", "revokedAt" FROM "auth_sessions" WHERE "userId" = ?', [3]);
      assert.equal(concurrentRows.filter((row) => row.revokedAt == null).length, 1);
      const concurrentUser = await users.getUserById(3);
      const winner = sessionValues.parseSessionLease(concurrentUser.browserSessionToken).sid;
      assert.equal(concurrentRows.find((row) => row.revokedAt == null).sid, winner);

      // Even an idle/remembered session older than SESSION_ACTIVE_LEASE_TTL_MS is revoked on a new login.
      await runtime.executeRaw('INSERT INTO "users" ("id", "username", "password", "name") VALUES (?, ?, ?, ?)', [4, "carol", "x", "Carol"]);
      await sessions.createAuthSession({
        userId: 4,
        sid: "remembered-cookie",
        kind: "browser",
        expiresAt: new Date(Date.now() + 60_000),
      });
      await users.setUserSessionToken(
        4,
        "browser",
        sessionValues.encodeSessionLease("remembered-cookie", Date.now() - sessionValues.SESSION_ACTIVE_LEASE_TTL_MS - 1),
        { touchUserUpdatedAt: false },
      );
      await policy.createLoginAuthSession({
        userId: 4,
        sid: "fresh-login",
        kind: "browser",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const remembered = await runtime.queryRaw('SELECT "revokedAt", "revokeReason" FROM "auth_sessions" WHERE "sid" = ?', ["remembered-cookie"]);
      assert.ok(remembered[0].revokedAt, "idle previous device session must be revoked on new login");
      assert.equal(remembered[0].revokeReason, "replaced_by_login");
      const rememberedUser = await users.getUserById(4);
      assert.equal(sessionValues.parseSessionLease(rememberedUser.browserSessionToken).sid, "fresh-login");

      // cleanOldAuthSessions prunes expired and old revoked sessions while keeping active and recent ones.
      const nowSec = Math.floor(Date.now() / 1000);
      await runtime.executeRaw(
        'INSERT INTO "auth_sessions" ("sid", "userId", "kind", "expiresAt", "revokedAt", "revokeReason", "createdAt", "lastSeenAt") VALUES (?, 2, ?, ?, NULL, NULL, ?, ?), (?, 2, ?, ?, ?, ?, ?, ?), (?, 2, ?, ?, ?, ?, ?, ?)',
        [
          "expired-session", "browser", nowSec - 10, nowSec - 100, nowSec - 100,
          "old-revoked-session", "browser", nowSec + 3600, nowSec - 10 * 24 * 3600, "logout", nowSec - 10 * 24 * 3600, nowSec - 10 * 24 * 3600,
          "recent-revoked-session", "browser", nowSec + 3600, nowSec - 60, "logout", nowSec - 120, nowSec - 60,
        ],
      );
      const pruned = await sessions.cleanOldAuthSessions(24 * 7);
      assert.ok(pruned >= 2, "expired and old revoked auth_sessions must be deleted");
      const remainingSids = (await runtime.queryRaw('SELECT "sid" FROM "auth_sessions" WHERE "userId" = 2 ORDER BY "sid"')).map((r) => r.sid);
      assert.deepEqual(remainingSids, ["bob-browser-a", "recent-revoked-session"]);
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

test("two distinct panels in the same browser keep isolated session cookies across ports and even cloned secrets", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-multi-panel-cookie-"));
  const databasePath = path.join(directory, "panel.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const schema = await import(url("server/dbSchema.ts"));
    const { ENV } = await import(url("server/env.ts"));
    const { COOKIE_NAME } = await import(url("shared/const.ts"));
    const { getSessionCookieName } = await import(url("server/_core/cookies.ts"));
    const { createContext } = await import(url("server/_core/context.ts"));
    const { authRouter, createLoginSession } = await import(url("server/routers/auth.ts"));
    const { databaseHealth } = await import(url("server/databaseHealthState.ts"));

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw('INSERT INTO "users" ("id", "username", "password", "name", "role", "accountEnabled") VALUES (1, ?, ?, ?, ?, 1), (2, ?, ?, ?, ?, 1)', [
        "admin-a", "x", "Admin A", "admin",
        "admin-b", "x", "Admin B", "admin",
      ]);
      databaseHealth.healthy();

      // Browser shares one cookie jar across ports on the same IP/hostname (RFC 6265).
      const browserJar = {};
      const makeReq = (host) => ({
        headers: { host },
        protocol: "http",
        secure: false,
        cookies: { ...browserJar },
        get: (name) => (name.toLowerCase() === "host" ? host : undefined),
      });
      const makeRes = () => ({
        cookie(name, value) { browserJar[name] = value; },
        clearCookie(name) { delete browserJar[name]; },
      });

      const hostA = "127.0.0.1:54321";
      const hostB = "127.0.0.1:54323";

      // 1. Even if two panels on the same host share an identical cloned cookieSecret, cookie names differ by authority.
      const cookieA = getSessionCookieName(makeReq(hostA));
      const cookieB = getSessionCookieName(makeReq(hostB));
      assert.notEqual(cookieA, COOKIE_NAME);
      assert.notEqual(cookieB, COOKIE_NAME);
      assert.notEqual(cookieA, cookieB);

      const userA = (await runtime.queryRaw('SELECT * FROM "users" WHERE "id" = 1'))[0];
      const userB = (await runtime.queryRaw('SELECT * FROM "users" WHERE "id" = 2'))[0];

      // Log into Panel A (port 54321), then open & log into Panel B (port 54323) in the same browser.
      await createLoginSession({ req: makeReq(hostA), res: makeRes() }, userA);
      assert.ok(browserJar[cookieA], "Panel A sets its scoped cookie");
      assert.equal(browserJar[COOKIE_NAME], undefined, "legacy global cookie must not be written");

      // Opening Panel B before logging in sends Panel A's cookie; Panel B must NOT clear Panel A's cookie.
      const preLoginB = await createContext({ req: makeReq(hostB), res: makeRes(), info: {} });
      assert.equal(preLoginB.user, null);
      assert.equal(preLoginB.authFailureReason, null);
      assert.ok(browserJar[cookieA], "visiting Panel B must preserve Panel A's cookie");

      // Log into Panel B with a different secret (standard independent panel) AND verify both panels stay authenticated.
      const secretA = ENV.cookieSecret;
      const secretB = "b".repeat(64);
      ENV.cookieSecret = secretB;
      const cookieBDiffSecret = getSessionCookieName(makeReq(hostB));
      assert.notEqual(cookieBDiffSecret, cookieA);
      await createLoginSession({ req: makeReq(hostB), res: makeRes() }, userB);
      assert.ok(browserJar[cookieBDiffSecret]);
      assert.ok(browserJar[cookieA]);

      // Verify Panel B stays authenticated with its secret.
      const ctxB = await createContext({ req: makeReq(hostB), res: makeRes(), info: {} });
      assert.equal(ctxB.user?.id, 2);

      // Switch back to Panel A (secretA): Panel A must stay authenticated and NOT clear Panel B's cookie.
      ENV.cookieSecret = secretA;
      const ctxA = await createContext({ req: makeReq(hostA), res: makeRes(), info: {} });
      assert.equal(ctxA.user?.id, 1);
      assert.ok(browserJar[cookieBDiffSecret], "Panel A requests must preserve Panel B's cookie");

      // Logging out of Panel B clears only Panel B's cookie, leaving Panel A logged in.
      ENV.cookieSecret = secretB;
      const logoutCtxB = await createContext({ req: makeReq(hostB), res: makeRes(), info: {} });
      await authRouter.createCaller(logoutCtxB).logout();
      assert.equal(browserJar[cookieBDiffSecret], undefined);
      assert.ok(browserJar[cookieA], "logging out of Panel B must not clear Panel A's cookie");

      ENV.cookieSecret = secretA;
      const ctxAAfterBLogout = await createContext({ req: makeReq(hostA), res: makeRes(), info: {} });
      assert.equal(ctxAAfterBLogout.user?.id, 1);

      // Even if an older un-upgraded panel holds a foreign-signed legacy app_session_id cookie on the same host,
      // an upgraded panel must not clear that legacy cookie when its signature belongs to another secret.
      const jwt = (await import("jsonwebtoken")).default;
      browserJar[COOKIE_NAME] = jwt.sign({ userId: 99, sid: "legacy-other-panel", kind: "browser" }, "f".repeat(64), { expiresIn: "1h" });
      const foreignLegacyReq = makeReq("127.0.0.1:54329");
      const foreignCtx = await createContext({ req: foreignLegacyReq, res: makeRes(), info: {} });
      assert.equal(foreignCtx.user, null);
      assert.ok(browserJar[COOKIE_NAME], "foreign-signed legacy app_session_id must not be cleared");

      // Cross-kind single-device lease check: if revokeOtherUserAuthSessions failed leaving an old browser
      // auth_session row active while mobileSessionToken holds the newer winner (and browserSessionToken is null),
      // createContext must reject the old browser cookie as session_replaced instead of reclaiming browserSessionToken.
      ENV.cookieSecret = secretA;
      const sessions = await import(url("server/repositories/sessionRepository.ts"));
      const usersRepo = await import(url("server/repositories/userRepository.ts"));
      const sessionValues = await import(url("server/session.ts"));
      const displacedBrowserToken = jwt.sign(
        { userId: 1, sid: "old-browser-sid", kind: "browser", scope: cookieA },
        secretA,
        { expiresIn: "1h" },
      );
      await sessions.createAuthSession({ userId: 1, sid: "old-browser-sid", kind: "browser", expiresAt: new Date(Date.now() + 60_000) });
      await usersRepo.setUserSessionToken(1, "browser", null, { touchUserUpdatedAt: false });
      await usersRepo.setUserSessionToken(1, "mobile", sessionValues.encodeSessionLease("mobile-winner-sid"), { touchUserUpdatedAt: false });
      browserJar[cookieA] = displacedBrowserToken;
      const displacedCtx = await createContext({ req: makeReq(hostA), res: makeRes(), info: {} });
      assert.equal(displacedCtx.user, null);
      assert.equal(displacedCtx.authFailureReason, "session_replaced");
      const afterDisplacedUser = await usersRepo.getUserById(1);
      assert.equal(afterDisplacedUser.browserSessionToken, null, "displaced browser session must not reclaim browserSessionToken");
      assert.equal(sessionValues.parseSessionLease(afterDisplacedUser.mobileSessionToken).sid, "mobile-winner-sid");

      // Logout lease race: if a newer browser login took over the lease after ctx.user was loaded,
      // old session logout must NOT wipe the newer login's browserSessionToken.
      await sessions.createAuthSession({ userId: 1, sid: "logout-stale-sid", kind: "browser", expiresAt: new Date(Date.now() + 60_000) });
      await usersRepo.setUserSessionToken(1, "mobile", null, { touchUserUpdatedAt: false });
      await usersRepo.setUserSessionToken(1, "browser", sessionValues.encodeSessionLease("newer-browser-winner"), { touchUserUpdatedAt: false });
      const staleLogoutUser = { ...(await usersRepo.getUserById(1)), browserSessionToken: sessionValues.encodeSessionLease("logout-stale-sid") };
      await authRouter.createCaller({
        req: makeReq(hostA),
        res: makeRes(),
        user: staleLogoutUser,
        authSession: { kind: "browser", sid: "logout-stale-sid", token: "t", legacy: false, source: "cookie", cookieName: cookieA },
        authFailureReason: null,
      }).logout();
      const afterRaceLogoutUser = await usersRepo.getUserById(1);
      assert.equal(
        sessionValues.parseSessionLease(afterRaceLogoutUser.browserSessionToken).sid,
        "newer-browser-winner",
        "stale logout must not clear a newer device's active session lease",
      );
    } finally {
      await runtime.closeDatabase();
    }
  `;

  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_TYPE: "sqlite",
      JUSTFORWARD_TEST_DB: databasePath,
      JUSTFORWARD_JWT_SECRET_PATH: path.join(directory, "jwt.secret"),
      JUSTFORWARD_DEV_PANEL: "0",
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  fs.rmSync(directory, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
