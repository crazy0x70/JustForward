import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import {
  closeBackendListener,
  configureBackendListenerRuntime,
  DEFAULT_BACKEND_PORT,
  extractDirectRequestPort,
  getActiveDedicatedBackendPort,
  getBackendPortManagement,
  getConfiguredBackendPort,
  getPublicBackendPort,
  getPublicWebPort,
  getWebPortManagement,
  isAgentRoutePath,
  syncBackendListener,
} from "./backendListener";
import { ENV } from "./env";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function occupyPort(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

test("dedicated agent backend listener serves agent routes and blocks web UI / tRPC routes", async () => {
  const webPort = await getFreePort();
  const backendPort1 = await getFreePort();
  const backendPort2 = await getFreePort();
  const occupiedPort = await getFreePort();
  const blocker = await occupyPort(occupiedPort);

  try {
    configureBackendListenerRuntime({ webPort, listenHost: "127.0.0.1" });

    // 1. Bind dedicated backend port distinct from Web port
    const first = await syncBackendListener(backendPort1);
    assert.equal(first.configuredPort, backendPort1);
    assert.equal(first.activePort, backendPort1);
    assert.equal(first.sharedWithWebPort, false);
    assert.equal(getConfiguredBackendPort(), backendPort1);
    assert.equal(getActiveDedicatedBackendPort(), backendPort1);

    // Agent auth-challenge succeeds on backend port
    const challengeRes = await fetch(`http://127.0.0.1:${backendPort1}/api/agent/auth-challenge?count=1`);
    assert.equal(challengeRes.status, 200);
    const challengeJson = (await challengeRes.json()) as { v?: number; challenges?: unknown[] };
    assert.equal(challengeJson.v, 2);
    assert.ok(Array.isArray(challengeJson.challenges) && challengeJson.challenges.length >= 1);

    // Health endpoint responds on backend port
    const healthRes = await fetch(`http://127.0.0.1:${backendPort1}/api/database-health`);
    assert.equal(healthRes.status, 200);

    // Frontend Web UI and admin tRPC are NOT served on dedicated backend port
    const rootRes = await fetch(`http://127.0.0.1:${backendPort1}/`);
    assert.equal(rootRes.status, 404);
    const trpcRes = await fetch(`http://127.0.0.1:${backendPort1}/api/trpc/system.publicSettings`);
    assert.equal(trpcRes.status, 404);

    // 2. Hot-switch backend port to backendPort2
    const second = await syncBackendListener(backendPort2);
    assert.equal(second.activePort, backendPort2);
    assert.equal(getActiveDedicatedBackendPort(), backendPort2);
    const secondRes = await fetch(`http://127.0.0.1:${backendPort2}/api/agent/auth-challenge?count=1`);
    assert.equal(secondRes.status, 200);

    // 3. Attempting to bind an occupied port fails cleanly WITHOUT disrupting backendPort2
    await assert.rejects(() => syncBackendListener(occupiedPort), /已被占用/);
    assert.equal(getConfiguredBackendPort(), backendPort2);
    assert.equal(getActiveDedicatedBackendPort(), backendPort2);
    const stillAliveRes = await fetch(`http://127.0.0.1:${backendPort2}/api/agent/auth-challenge?count=1`);
    assert.equal(stillAliveRes.status, 200);

    // 4. Pinning backendPort === webPort closes the extra socket while remembering configuredPort
    const pinned = await syncBackendListener(webPort);
    assert.equal(pinned.configuredPort, webPort);
    assert.equal(pinned.activePort, 0);
    assert.equal(pinned.sharedWithWebPort, true);
    assert.equal(getConfiguredBackendPort(), webPort);
    assert.equal(getActiveDedicatedBackendPort(), 0);

    // 5. Clearing backend port (null) restores default shared mode (configuredPort === 0)
    const cleared = await syncBackendListener(null);
    assert.equal(cleared.configuredPort, 0);
    assert.equal(cleared.activePort, 0);
    assert.equal(cleared.sharedWithWebPort, true);
    assert.equal(getConfiguredBackendPort(), 0);
  } finally {
    await closeBackendListener();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

test("Docker runtime infers custom direct host port when JUSTFORWARD_PUBLIC_PORT is unset", () => {
  const prevPortManagement = ENV.portManagement;
  const prevPublicPort = ENV.publicPort;
  const prevPort = ENV.port;

  try {
    ENV.portManagement = "docker";
    ENV.publicPort = 0;
    ENV.port = 54321;

    assert.equal(extractDirectRequestPort({ headers: { host: "198.51.100.10:8080" } }), 8080);
    assert.equal(extractDirectRequestPort({ headers: { host: "[2001:db8::1]:18080" } }), 18080);
    assert.equal(extractDirectRequestPort({ headers: { host: "panel.example.com" } }), 0);
    assert.equal(
      extractDirectRequestPort({ headers: { host: "panel.example.com:8443", "x-forwarded-proto": "https" } }),
      0,
    );

    const directMgmt = getWebPortManagement({ req: { headers: { host: "198.51.100.10:8080" } } });
    assert.equal(directMgmt.docker, true);
    assert.equal(directMgmt.publicPort, 8080);
    assert.equal(directMgmt.containerPort, 54321);

    assert.equal(getPublicWebPort({ headers: { host: "[2001:db8::1]:18080" } }), 18080);
    assert.equal(
      getPublicWebPort({ headers: { host: "panel.example.com:8443", "x-forwarded-proto": "https" } }),
      54321,
    );
    assert.equal(getPublicWebPort({ headers: { host: "panel.example.com" } }), 54321);
    assert.equal(getPublicWebPort(), 54321);

    ENV.publicPort = 15432;
    assert.equal(getPublicWebPort({ headers: { host: "198.51.100.10:8080" } }), 15432);
  } finally {
    ENV.portManagement = prevPortManagement;
    ENV.publicPort = prevPublicPort;
    ENV.port = prevPort;
  }
});

test("default dual-port runtime exposes 54322 for Agent APIs and strictly classifies Agent route paths", () => {
  const prevPortManagement = ENV.portManagement;
  const prevBackendPort = ENV.backendPort;
  const prevPublicBackendPort = ENV.publicBackendPort;

  try {
    assert.equal(DEFAULT_BACKEND_PORT, 54322);
    assert.equal(ENV.backendPort, 54322);

    ENV.portManagement = "docker";
    ENV.backendPort = DEFAULT_BACKEND_PORT;
    ENV.publicBackendPort = 0;

    assert.equal(getPublicBackendPort(), 54322);
    const mgmt = getBackendPortManagement();
    assert.equal(mgmt.docker, true);
    assert.equal(mgmt.publicPort, 54322);
    assert.equal(mgmt.containerPort, 54322);
    assert.equal(mgmt.sharedWithWebPort, false);

    ENV.publicBackendPort = 18081;
    assert.equal(getPublicBackendPort(), 18081);
    assert.equal(getBackendPortManagement().sharedWithWebPort, false);

    ENV.publicBackendPort = 0;
    ENV.backendPort = 0;
    assert.equal(getPublicBackendPort(), 0);
    assert.equal(getBackendPortManagement().sharedWithWebPort, true);

    for (const agentPath of ["/api/agent", "/api/agent/heartbeat", "/api/agent/auth-challenge", "/api/sync", "/api/sync/v2", "/api/stream", "/api/stream/events"]) {
      assert.equal(isAgentRoutePath(agentPath), true, `expected Agent path: ${agentPath}`);
    }
    for (const webPath of ["/", "/login", "/api/trpc/auth.me", "/api/locale", "/api/database-health", "/api/agentic"]) {
      assert.equal(isAgentRoutePath(webPath), false, `expected non-Agent path: ${webPath}`);
    }
  } finally {
    ENV.portManagement = prevPortManagement;
    ENV.backendPort = prevBackendPort;
    ENV.publicBackendPort = prevPublicBackendPort;
  }
});
