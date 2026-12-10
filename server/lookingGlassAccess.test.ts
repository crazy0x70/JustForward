import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("network test endpoints are strictly restricted to administrators", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-looking-glass-access-"));
  const databasePath = path.join(directory, "looking-glass.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const { lookingGlassRouter } = await import(moduleUrl("server/routers/lookingGlass.ts"));
    const { diagnoseNetwork } = await import(moduleUrl("server/networkDiagnostics.ts"));
    const quote = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => {
      await runtime.executeRaw(
        "INSERT INTO " + quote(table) + " (" + columns.map(quote).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
        values,
      );
    };
    const context = (user) => ({
      req: { headers: {} },
      res: { clearCookie() {} },
      user,
      authSession: null,
      authFailureReason: null,
    });

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);
      await insert("users", ["id", "username", "password", "role"], [1, "admin", "x", "admin"]);
      await insert("users", ["id", "username", "password", "role"], [2, "viewer", "x", "user"]);
      for (const [id, name, ownerId] of [
        [1, "manual", 1],
        [2, "hidden", 1],
        [3, "owned", 2],
      ]) {
        await insert(
          "hosts",
          ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat"],
          [id, name, "198.51.100." + id, "198.51.100." + id, ownerId, 1, now],
        );
      }
      await insert(
        "hosts",
        ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat", "agentToken"],
        [4, "offline-host", "198.51.100.4", "198.51.100.4", 1, 0, now - 600, "offline-token"],
      );
      await insert("user_host_permissions", ["userId", "hostId"], [2, 1]);

      const userCaller = lookingGlassRouter.createCaller(context({
        id: 2,
        username: "viewer",
        role: "user",
        accountEnabled: true,
      }));
      const adminCaller = lookingGlassRouter.createCaller(context({
        id: 1,
        username: "admin",
        role: "admin",
        accountEnabled: true,
      }));

      // Admin retains full access to all Looking Glass endpoints.
      assert.deepEqual(
        (await adminCaller.hosts()).map((host) => Number(host.id)).sort((a, b) => a - b),
        [1, 2, 3, 4],
      );
      const clientInfo = await adminCaller.clientInfo();
      assert.equal(typeof clientInfo.ip, "string");
      const report = await adminCaller.diagnose({ hostId: 1 });
      assert.equal(report.resourceName, "manual");
      // Offline hosts are rejected immediately for active probes instead of hanging queued, while read-only diagnose still works.
      await assert.rejects(
        () => adminCaller.start({ method: "ping", target: "1.1.1.1", hostId: 4 }),
        /离线/,
      );
      await assert.rejects(
        () => adminCaller.iperf3Start({ hostId: 4 }),
        /离线/,
      );
      const offlineDiag = await adminCaller.diagnose({ hostId: 4 });
      assert.equal(offlineDiag.resourceName, "offline-host");
      assert.equal(offlineDiag.checks.some((c) => c.name === "Agent 通讯" && c.status === "warning"), true);

      // Regular users are rejected with FORBIDDEN across every Looking Glass procedure and direct diagnostics.
      for (const attempt of [
        () => userCaller.hosts(),
        () => userCaller.clientInfo(),
        () => userCaller.diagnose({ hostId: 1 }),
        () => userCaller.start({ method: "ping", target: "1.1.1.1", hostId: 1 }),
        () => userCaller.status({ hostId: 1, taskId: "task-12345678" }),
        () => userCaller.iperf3Start({ hostId: 1 }),
        () => userCaller.iperf3Stop({ hostId: 1 }),
        () => userCaller.iperf3Status({ hostId: 1 }),
        () => diagnoseNetwork({ id: 2, role: "user" }, { hostId: 1 }),
      ]) {
        await assert.rejects(attempt, (error) => error?.code === "FORBIDDEN");
      }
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
