import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

function runBootstrapFlow(body: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-bootstrap-flow-"));
  const databasePath = path.join(directory, "justforward.db");
  const configPath = path.join(directory, "database.json");
  const secretPath = path.join(directory, "jwt.secret");

  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const url = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(url("server/dbRuntime.ts"));
    const db = await import(url("server/db.ts"));
    const { appRouter } = await import(url("server/routers.ts"));
    const { resetAdminPassword } = await import(url("server/resetAdminPasswordCli.ts"));
    const { PASSWORD_CHANGE_REQUIRED_ERR_MSG } = await import(url("shared/const.ts"));
    try {
      ${body}
    } finally {
      await runtime.closeDatabase();
    }
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_CONFIG_PATH: configPath,
        SQLITE_PATH: databasePath,
        JUSTFORWARD_JWT_SECRET_PATH: secretPath,
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
        NODE_ENV: "test",
        JUSTFORWARD_DEV_PANEL: "0",
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("fresh startup auto-connects SQLite, seeds default JustForward admin, and enforces initial password change", () => {
  runBootstrapFlow(String.raw`
    // No database.json and no sqlite file yet: readDatabaseConfig defaults to SQLite automatically.
    const cfg = runtime.readDatabaseConfig();
    assert.equal(cfg?.type, "sqlite");
    assert.equal(cfg?.sqlite.path, process.env.SQLITE_PATH);

    const init = await db.initDatabase();
    assert.equal(init.ready, true);
    assert.equal(init.hasAdmin, true);

    const seeded = await db.getUserByUsername("JustForward");
    assert.ok(seeded, "default admin JustForward must be seeded");
    assert.equal(seeded.role, "admin");
    assert.equal(Boolean(seeded.mustChangePassword), true);

    // Calling initDatabase again is idempotent and does not duplicate admin rows.
    const secondInit = await db.initDatabase();
    assert.equal(secondInit.ready, true);
    const adminRows = await runtime.queryRaw('SELECT COUNT(*) AS count FROM "users" WHERE "role" = ?', ["admin"]);
    assert.equal(Number(adminRows[0].count), 1);

    // Login with default credentials succeeds and flags mustChangePassword=true.
    await db.setSetting("authCaptchaEnabled", "false");
    const cookies = [];
    const mockCtx = {
      req: { headers: {}, socket: { remoteAddress: "127.0.0.1" }, ip: "127.0.0.1", protocol: "http", get: () => "127.0.0.1:54321" },
      res: { cookie: (...args) => cookies.push(args), clearCookie: () => {}, setHeader: () => {} },
      user: null,
      authSession: null,
      authFailureReason: null,
    };
    const publicCaller = appRouter.createCaller(mockCtx);
    const loginResult = await publicCaller.auth.login({ username: "JustForward", password: "JustForward" });
    assert.equal(loginResult.username, "JustForward");
    assert.equal(Boolean(loginResult.mustChangePassword), true);
    assert.equal(cookies.length, 1);

    // While mustChangePassword is true, protected/admin procedures reject with PASSWORD_CHANGE_REQUIRED.
    const lockedUser = await db.getUserById(seeded.id);
    const lockedCaller = appRouter.createCaller({ ...mockCtx, user: lockedUser });
    const me = await lockedCaller.auth.me();
    assert.equal(Boolean(me?.mustChangePassword), true);

    await assert.rejects(
      lockedCaller.system.adminSettings(),
      (err) => err?.code === "FORBIDDEN" && err?.message === PASSWORD_CHANGE_REQUIRED_ERR_MSG,
    );
    await assert.rejects(
      lockedCaller.auth.updateProfile({ name: "Blocked" }),
      (err) => err?.code === "FORBIDDEN" && err?.message === PASSWORD_CHANGE_REQUIRED_ERR_MSG,
    );

    // Reject keeping the initial default password.
    await assert.rejects(
      lockedCaller.auth.completeInitialPassword({ username: "JustForward", newPassword: "JustForward" }),
      (err) => err?.code === "BAD_REQUEST" && /默认密码/.test(err?.message || ""),
    );

    // Completing initial password change without changing username keeps JustForward and unlocks protected APIs.
    const updated = await lockedCaller.auth.completeInitialPassword({ newPassword: "StrongPassword123!" });
    assert.equal(updated.username, "JustForward");
    assert.equal(Boolean(updated.mustChangePassword), false);

    const unlockedUser = await db.getUserById(seeded.id);
    assert.equal(Boolean(unlockedUser.mustChangePassword), false);
    const unlockedCaller = appRouter.createCaller({ ...mockCtx, user: unlockedUser });
    const settings = await unlockedCaller.system.adminSettings();
    assert.equal(typeof settings.webPort, "number");

    // Once initial password change is completed, calling completeInitialPassword again must fail.
    await assert.rejects(
      unlockedCaller.auth.completeInitialPassword({ newPassword: "AnotherStrongPassword1!" }),
      (err) => err?.code === "BAD_REQUEST" && /无需执行首次修改/.test(err?.message || ""),
    );
  `);
});

test("initial password change allows renaming admin username, prevents collisions, and resetAdminPassword clears mustChangePassword", () => {
  runBootstrapFlow(String.raw`
    await db.initDatabase();
    const seeded = await db.getUserByUsername("JustForward");
    assert.ok(seeded);
    await db.createUser({ username: "existinguser", password: "Password123456!" });

    const mockCtx = {
      req: { headers: {}, socket: { remoteAddress: "127.0.0.1" }, ip: "127.0.0.1", protocol: "http", get: () => "127.0.0.1:54321" },
      res: { cookie: () => {}, clearCookie: () => {}, setHeader: () => {} },
      user: seeded,
      authSession: null,
      authFailureReason: null,
    };
    const caller = appRouter.createCaller(mockCtx);

    await assert.rejects(
      caller.auth.completeInitialPassword({ username: "bad name", newPassword: "NewStrongPassword1!" }),
      (err) => err?.code === "BAD_REQUEST" && /空白/.test(err?.message || ""),
    );
    await assert.rejects(
      caller.auth.completeInitialPassword({ username: "ExistingUser", newPassword: "NewStrongPassword1!" }),
      (err) => err?.code === "BAD_REQUEST" && /已存在/.test(err?.message || ""),
    );

    const renamed = await caller.auth.completeInitialPassword({ username: "opsadmin", newPassword: "NewStrongPassword1!" });
    assert.equal(renamed.username, "opsadmin");
    assert.equal(Boolean(renamed.mustChangePassword), false);

    // Restarting after rename must NOT re-seed JustForward because an admin already exists.
    await db.initDatabase();
    assert.equal(await db.getUserByUsername("JustForward"), undefined);
    assert.ok(await db.getUserByUsername("opsadmin"));

    // Resetting admin password via CLI also clears mustChangePassword.
    await runtime.executeRaw('UPDATE "users" SET "mustChangePassword" = 1 WHERE "id" = ?', [seeded.id]);
    await resetAdminPassword({ selector: "opsadmin", newPassword: "RecoveredPassword99!" });
    const recovered = await db.getUserById(seeded.id);
    assert.equal(Boolean(recovered.mustChangePassword), false);

    // auth.changePassword revokes previous sessions and rotates a fresh cookie for the active caller.
    await db.setSetting("authCaptchaEnabled", "false");
    const changeCookies = [];
    const changeCtx = {
      req: { headers: {}, socket: { remoteAddress: "127.0.0.1" }, ip: "127.0.0.1", protocol: "http", get: () => "127.0.0.1:54321" },
      res: { cookie: (...args) => changeCookies.push(args), clearCookie: () => {}, setHeader: () => {} },
      user: null,
      authSession: null,
      authFailureReason: null,
    };
    const pub = appRouter.createCaller(changeCtx);
    await pub.auth.login({ username: "opsadmin", password: "RecoveredPassword99!" });
    const oldSessions = await runtime.queryRaw('SELECT "sid", "revokedAt" FROM "auth_sessions" WHERE "userId" = ? AND "revokedAt" IS NULL', [seeded.id]);
    assert.equal(oldSessions.length, 1);
    const oldSid = oldSessions[0].sid;

    const authed = appRouter.createCaller({
      ...changeCtx,
      user: await db.getUserById(seeded.id),
      authSession: { kind: "browser", sid: oldSid, token: "t", legacy: false, source: "cookie" },
    });
    const res = await authed.auth.changePassword({ oldPassword: "RecoveredPassword99!", newPassword: "RotatedPassword99!" });
    assert.equal(res.success, true);
    assert.equal(changeCookies.length, 2, "changePassword should rotate the caller session cookie");
    const revokedOld = await runtime.queryRaw('SELECT "revokedAt", "revokeReason" FROM "auth_sessions" WHERE "sid" = ?', [oldSid]);
    assert.ok(revokedOld[0]?.revokedAt, "previous session must be revoked");
    assert.equal(revokedOld[0]?.revokeReason, "password_changed");
    const activeAfter = await runtime.queryRaw('SELECT "sid" FROM "auth_sessions" WHERE "userId" = ? AND "revokedAt" IS NULL', [seeded.id]);
    assert.equal(activeAfter.length, 1, "exactly one rotated session should remain active");
    assert.notEqual(activeAfter[0].sid, oldSid);
  `);
});
