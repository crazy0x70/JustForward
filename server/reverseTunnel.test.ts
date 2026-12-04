import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { AGENT_VERSION } from "../shared/versions";

const directory = mkdtempSync(join(tmpdir(), "justforward-tunnel-test-"));
process.env.DATABASE_TYPE = "sqlite";
process.env.SQLITE_PATH = join(directory, "panel.db");
process.env.DATABASE_CONFIG_PATH = join(directory, "database.json");
process.env.JUSTFORWARD_LOG_DIR = join(directory, "logs");
process.env.JUSTFORWARD_JWT_SECRET_PATH = join(directory, "jwt.secret");

let runtime: typeof import("./dbRuntime");
let db: typeof import("./db");
let tunnels: typeof import("./routers/tunnels").tunnelsRouter;
let rules: typeof import("./routers/rules.crud").crudRulesRouter;
let server: ReturnType<ReturnType<typeof express>["listen"]>;

const context = (id: number, role: string) => ({
  user: { id, role, accountEnabled: true },
  req: { headers: {}, socket: {} }, res: {}, authSession: null, authFailureReason: null,
}) as any;

before(async () => {
  runtime = await import("./dbRuntime");
  await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH! } });
  await (await import("./dbSchema")).ensureDatabaseSchema();
  db = await import("./db");
  tunnels = (await import("./routers/tunnels")).tunnelsRouter;
  rules = (await import("./routers/rules.crud")).crudRulesRouter;
  for (const [id, role] of [[1, "admin"], [2, "user"]] as const) {
    await runtime.insertAndGetId("users", { id, username: `tunnel-${id}`, password: "unused", role, accountEnabled: true });
  }
  for (const id of [11, 22, 33]) {
    await runtime.insertAndGetId("hosts", {
      id, name: `host-${id}`, ip: `192.0.2.${id}`, userId: 1, isOnline: true,
      agentVersion: AGENT_VERSION, agentToken: `tunnel-token-${id}`,
      portRangeStart: 23000, portRangeEnd: 25000,
    });
  }
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).agentToken = String(req.headers.authorization || "").replace(/^Bearer /, "");
    next();
  });
  (await import("./agentHeartbeatRoute")).registerAgentHeartbeatRoute(app);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((done) => server.once("listening", done));
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  await runtime?.closeDatabase();
  rmSync(directory, { recursive: true, force: true });
});

async function heartbeat(hostId: number) {
  const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/agent/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer tunnel-token-${hostId}` },
    body: JSON.stringify({
      agentVersion: AGENT_VERSION,
      forceReconcile: true,
      localState: { rules: [], tunnels: [], services: [] },
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result;
}

test("GOST tunnels enforce strict entry/exit hosts, emit chain.strict and mux keepalive, and support inline delete rule migration", async () => {
  const admin = tunnels.createCaller(context(1, "admin"));
  const ordinary = tunnels.createCaller(context(2, "user"));
  const adminRules = rules.createCaller(context(1, "admin"));

  await assert.rejects(() => ordinary.create({ name: "unauth", entryHostId: 11, exitHostId: 22, mode: "tls" }), { code: "FORBIDDEN" });
  await assert.rejects(() => admin.create({ name: "same-host", entryHostId: 11, exitHostId: 11, mode: "tls" }), /不能相同|不能重叠/);

  const sourceTunnel = await admin.create({
    name: "source-mtls",
    entryHostId: 11,
    exitHostId: 22,
    mode: "mtls",
  });
  const targetTunnel = await admin.create({
    name: "target-tls",
    entryHostId: 11,
    exitHostId: 33,
    mode: "tls",
  });
  assert.ok(sourceTunnel.listenPort >= 23000 && sourceTunnel.listenPort <= 25000);

  const createdRule = await adminRules.create({
    name: "migrated-rule",
    hostId: 11,
    tunnelId: sourceTunnel.id,
    forwardType: "gost",
    protocol: "tcp",
    sourcePort: 23100,
    targetIp: "198.51.100.90",
    targetPort: 443,
  });

  // Verify heartbeat emits zero shell commands, chain.strict=true, and mux keepalive 15s/45s
  const entryHb = await heartbeat(11);
  const actions = [...(entryHb.desiredState?.actions || []), ...(entryHb.actions || [])];
  for (const action of actions) {
    assert.equal("commands" in action, false);
    assert.equal("preCommands" in action, false);
    assert.equal("postCommands" in action, false);
  }
  const syncAction = actions.find((action: any) => action.forwardType === "gost-runtime-sync");
  assert.ok(syncAction);
  const entryJsonCfg = (syncAction.managedConfigs || []).find((cfg: any) => cfg.path === "/etc/justforward/runtime/gost.json");
  assert.ok(entryJsonCfg);
  const entryPlan = JSON.parse(Buffer.from(entryJsonCfg.contentBase64, "base64").toString("utf8"));
  const ruleSvc = (entryPlan.services || []).find((svc: any) => svc.name === `jf-${createdRule.id}-tcp`);
  assert.ok(ruleSvc);
  assert.equal(ruleSvc.handler?.metadata?.["chain.strict"], true);
  const chainNode = (entryPlan.chains || [])[0]?.hops?.[0]?.nodes?.[0];
  assert.equal(chainNode?.connector?.metadata?.["mux.keepaliveInterval"], "15s");
  assert.equal(chainNode?.connector?.metadata?.["mux.keepaliveTimeout"], "45s");
  assert.equal(chainNode?.dialer?.metadata?.["mux.keepaliveInterval"], "15s");
  assert.equal(chainNode?.dialer?.metadata?.["mux.keepaliveTimeout"], "45s");

  // Also verify exit host emits tunnel-gost.json with mux keepalive metadata
  const exitHb = await heartbeat(22);
  const exitActions = [...(exitHb.desiredState?.actions || []), ...(exitHb.actions || [])];
  const exitSync = exitActions.find((action: any) => action.forwardType === "gost-runtime-sync");
  assert.ok(exitSync);
  const exitJsonCfg = (exitSync.managedConfigs || []).find((cfg: any) => cfg.path === "/etc/justforward/runtime/tunnel-gost.json");
  assert.ok(exitJsonCfg);
  const exitPlan = JSON.parse(Buffer.from(exitJsonCfg.contentBase64, "base64").toString("utf8"));
  const exitSvc = (exitPlan.services || []).find((svc: any) => svc.name === `jf-tunnel-exit-${sourceTunnel.id}-${sourceTunnel.listenPort}`);
  assert.ok(exitSvc);
  assert.equal(exitSvc.listener?.metadata?.["mux.keepaliveInterval"], "15s");
  assert.equal(exitSvc.listener?.metadata?.["mux.keepaliveTimeout"], "45s");
  assert.equal(exitSvc.handler?.metadata?.["mux.keepaliveInterval"], "15s");
  assert.equal(exitSvc.handler?.metadata?.["mux.keepaliveTimeout"], "45s");

  // Delete sourceTunnel while migrating its rules inline to targetTunnel
  const deleted = await admin.delete({ id: sourceTunnel.id, migrateToTunnelId: targetTunnel.id });
  assert.equal(deleted.success, true);
  assert.equal(deleted.migratedRuleCount, 1);
  assert.equal(await db.getTunnelById(sourceTunnel.id), undefined);
  const migratedRule = await db.getForwardRuleById(createdRule.id);
  assert.equal(migratedRule?.tunnelId, targetTunnel.id);
  assert.equal(migratedRule?.hostId, 11);
});
