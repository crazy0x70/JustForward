import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { assertIntegerForwardRulePorts } from "./repositories/forwardRuleRepository";

test("forward rule writers reject fractional and out-of-range ports", () => {
  assert.doesNotThrow(() => assertIntegerForwardRulePorts({ sourcePort: 0, targetPort: 443, gostRelayPort: null, tunnelExitPort: undefined, udpOverTcpPort: "8443" }));
  for (const data of [{ targetPort: 80.5 }, { sourcePort: 10000.25 }, { gostRelayPort: Number.NaN }, { tunnelExitPort: 65536 }, { udpOverTcpPort: -1 }, { targetPort: Number.POSITIVE_INFINITY }]) {
    assert.throws(() => assertIntegerForwardRulePorts(data), /整数/);
  }
});

test("port inputs are integers in every router schema and the install script route cannot reject", () => {
  for (const file of ["server/routers/rules.crud.ts", "server/routers/rules.ports.ts", "server/routers/tunnels.ts"]) {
    const source = fs.readFileSync(file, "utf8");
    const loose = source.split(/\r?\n/).filter((line) => /[pP]ort[A-Za-z]*: z\.number\(\)/.test(line) && !line.includes(".int()"));
    assert.deepEqual(loose, [], `${file} accepts a fractional port`);
  }
  const routes = fs.readFileSync("server/agentRoutes.ts", "utf8");
  const handler = routes.slice(routes.indexOf('agentRouter.get("/api/agent/install.sh"'), routes.indexOf("export { agentRouter }"));
  assert.match(handler, /try \{[\s\S]+\} catch \(error\) \{[\s\S]+res\.status\(503\)/);
  assert.equal(routes.includes("/api/agent/assets/"), false);
  assert.match(fs.readFileSync("server/index.ts", "utf8"), /process\.on\("unhandledRejection"/);
  assert.match(fs.readFileSync("server/routers/hosts.ts", "utf8"), /limit: z\.number\(\)\.int\(\)\.min\(1\)\.max\(1440\)/);
});

test("AGENT_TUNNEL_PATHS omits orphaned endpoints and server/index.ts has no duplicate dedicated-backend agent guard", () => {
  const middlewareSrc = fs.readFileSync("server/agentEncryptionMiddleware.ts", "utf8");
  for (const orphaned of [
    "/api/agent/stream-unlock-progress",
    "/api/agent/stream-unlock-result",
    "/api/agent/ip-switch-claim",
    "/api/agent/ip-switch-result",
    "/api/agent/plugin-action-result",
    "/api/agent/support-bundle-result",
    "/api/agent/migration-rollback",
  ]) {
    assert.equal(middlewareSrc.includes(orphaned), false, `orphaned path must be pruned: ${orphaned}`);
  }
  const serverIndex = fs.readFileSync("server/index.ts", "utf8");
  const dedicatedGuardMatches = serverIndex.match(/getActiveDedicatedBackendPort\(\)\s*>\s*0/g) || [];
  assert.equal(dedicatedGuardMatches.length, 1, "dedicated backend port guard should appear once before body parsing");
});
