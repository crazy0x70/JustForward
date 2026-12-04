import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("routine routes and local captcha do not load unused optional service engines", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-routine-dependencies-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", String.raw`
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      const loaded = name => Object.keys(require.cache).some(file => file.replaceAll("\\", "/").includes("/node_modules/" + name + "/"));
      const rt = await import("./server/dbRuntime.ts");
      await rt.connectDatabase({type:"sqlite",sqlite:{path:process.env.SQLITE_PATH}});
      try {
        await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
        await import("./server/routers.ts");
        await import("./server/agentRoutes.ts");
        const { authCaptcha: captcha } = await import("./server/authCaptcha.ts");
        for (const name of ["exceljs", "nodemailer", "undici", "mysql2", "pg", "ip2region.js", "svg-captcha"]) {
          assert.equal(loaded(name), false, name + " loaded unexpectedly");
        }
        captcha.pruneExpired();
        captcha.clearForTest();
        assert.equal(captcha.createLocalChallenge("slider", "192.0.2.1", "login").kind, "slider");
        for (const name of ["exceljs", "nodemailer", "undici", "mysql2", "pg", "ip2region.js", "svg-captcha"]) {
          assert.equal(loaded(name), false, name + " loaded after local captcha");
        }
        captcha.clearForTest();
      } finally { await rt.closeDatabase(); }
    `], {
      encoding: "utf8", timeout: 30_000,
      env: {
        ...process.env, NODE_ENV: "test", DATABASE_TYPE: "sqlite", SQLITE_PATH: path.join(directory, "panel.db"),
        DATABASE_CONFIG_PATH: path.join(directory, "database.json"), MYSQL_CONFIG_PATH: path.join(directory, "mysql.json"),
        JUSTFORWARD_JWT_SECRET_PATH: path.join(directory, "jwt.secret"),
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"), TEST_DIRECTORY: directory,
      },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
