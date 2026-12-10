import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import {
  clearPanelUrlRollout,
  dismissPanelUrlRolloutAlert,
  evaluateAgentHeartbeatPanelUrl,
  getPanelUrlRolloutStatus,
  recordPanelUrlStatus,
  recordPanelUrlVerification,
  startPanelUrlRollout,
} from "./agentPanelUrlRollout";
import {
  pushAgentPanelUrl,
  pushAgentUpgrade,
  registerAgentEventClient,
} from "./agentEvents";
import { decryptPayload, encryptPayload } from "./agentCrypto";
import { AGENT_TUNNEL_PATHS } from "./agentEncryptionMiddleware";

class FakeEventResponse extends EventEmitter {
  writes: string[] = [];
  destroyed = false;
  writableEnded = false;
  writableFinished = false;

  write(value: string) {
    this.writes.push(String(value));
    return true;
  }

  end() {
    this.writableEnded = true;
    this.writableFinished = true;
    this.emit("finish");
  }

  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

test("pushAgentPanelUrl emits encrypted agent-panel-url SSE event without touching agent-upgrade", () => {
  const response = new FakeEventResponse();
  const stream = registerAgentEventClient(930_001, "panel-url-sse-token", response as any);
  try {
    assert.equal(
      pushAgentPanelUrl(930_001, {
        targetPanelUrl: "https://new-panel.example.com",
        rolloutId: "purl-test-1",
        issuedAt: 1_700_000_000_000,
      }),
      true,
    );
    assert.equal(response.writes.length, 1);
    const envelope = JSON.parse(response.writes[0].split("data: ")[1]);
    const decoded = decryptPayload(envelope, "panel-url-sse-token", { validateTimestamp: false }) as any;
    assert.equal(decoded.type, "agent-panel-url");
    assert.deepEqual(decoded.data, {
      targetPanelUrl: "https://new-panel.example.com",
      rolloutId: "purl-test-1",
      issuedAt: 1_700_000_000_000,
    });

    // Security invariant: agent-upgrade must never include panelUrl.
    assert.equal(pushAgentUpgrade(930_001, "2.9.0", "2.9.0"), true);
    const upgradeEnvelope = JSON.parse(response.writes[1].split("data: ")[1]);
    const upgradeDecoded = decryptPayload(upgradeEnvelope, "panel-url-sse-token", { validateTimestamp: false }) as any;
    assert.equal(upgradeDecoded.type, "agent-upgrade");
    assert.equal("panelUrl" in upgradeDecoded.data, false);
  } finally {
    stream.close();
  }
});

test("startPanelUrlRollout pushes only to eligible online hosts, tracks verification/applied, and skips per-host overrides", async () => {
  clearPanelUrlRollout();
  try {
    const pushedUrls: Array<{ hostId: number; targetPanelUrl: string; rolloutId: string }> = [];
    const refreshedHosts: Array<{ hostId: number; reason: string; urgent?: boolean }> = [];
    const logs: Array<{ level: string; message: string }> = [];
    let now = 1_700_000_100_000;

    const summary = await startPanelUrlRollout({
      targetPanelUrl: "https://New-Agent.Example.COM:443/",
      previousPanelUrl: "https://old-agent.example.com",
      hosts: [
        { id: 1, name: "HK-01", ip: "198.51.100.1", isOnline: true },
        { id: 2, name: "JP-02", ip: "198.51.100.2", isOnline: false },
        { id: 3, name: "Custom-03", ip: "198.51.100.3", isOnline: true, agentPanelUrlEnabled: true, agentPanelUrl: "https://custom.example.com" },
      ],
      timeoutMs: 15_000,
      now: () => now,
      pushPanelUrl: (hostId, payload) => {
        pushedUrls.push({ hostId, targetPanelUrl: payload.targetPanelUrl, rolloutId: payload.rolloutId });
        return true;
      },
      pushRefresh: (hostId, reason, options) => {
        refreshedHosts.push({ hostId, reason, urgent: options?.urgent });
        return true;
      },
      log: (level, message) => logs.push({ level, message }),
    });

    assert.equal(summary.targetPanelUrl, "https://new-agent.example.com");
    assert.equal(summary.status, "running");
    assert.equal(summary.hasAlert, false);
    assert.equal(summary.counts.total, 2);
    assert.equal(summary.counts.online, 1);
    assert.equal(summary.counts.testing, 1);
    assert.equal(summary.counts.offline, 1);
    assert.deepEqual(pushedUrls.map((p) => p.hostId), [1]);
    assert.deepEqual(refreshedHosts, [{ hostId: 1, reason: "panel-url-updated", urgent: true }]);

    now += 1_000;
    const verifyRes = recordPanelUrlVerification({
      host: { id: 1, name: "HK-01", ip: "198.51.100.1" },
      rolloutId: summary.rolloutId!,
      targetPanelUrl: "https://new-agent.example.com",
      previousPanelUrl: "https://old-agent.example.com",
      now,
    });
    assert.equal(verifyRes.success, true);
    assert.equal(verifyRes.hostId, 1);

    now += 500;
    recordPanelUrlStatus({
      host: { id: 1, name: "HK-01", ip: "198.51.100.1" },
      rolloutId: summary.rolloutId!,
      status: "applied",
      targetPanelUrl: "https://new-agent.example.com",
      currentPanelUrl: "https://new-agent.example.com",
      now,
    });

    const afterApply = getPanelUrlRolloutStatus();
    assert.equal(afterApply.status, "warning", "offline host remains pending sync while online hosts succeeded");
    assert.equal(afterApply.hasAlert, false);
    assert.equal(afterApply.counts.applied, 1);
    assert.equal(afterApply.counts.offline, 1);
    assert.ok(afterApply.finishedAt !== null);

    // Offline host comes back online with old URL -> anti-drift emits directive and moves it to testing.
    now += 5_000;
    const driftDirective = evaluateAgentHeartbeatPanelUrl({
      host: { id: 2, name: "JP-02", ip: "198.51.100.2", isOnline: true },
      reportedPanelUrl: "https://old-agent.example.com",
      configuredPanelUrl: "https://new-agent.example.com",
      now,
    });
    assert.deepEqual(driftDirective, {
      targetPanelUrl: "https://new-agent.example.com",
      rolloutId: summary.rolloutId,
      issuedAt: summary.startedAt,
    });
    assert.equal(getPanelUrlRolloutStatus().status, "running");

    // Once host 2 reports heartbeat with the new URL, it auto-marks applied and rollout reaches success.
    now += 1_000;
    const settledDirective = evaluateAgentHeartbeatPanelUrl({
      host: { id: 2, name: "JP-02", ip: "198.51.100.2", isOnline: true },
      reportedPanelUrl: "https://new-agent.example.com/",
      configuredPanelUrl: "https://new-agent.example.com",
      now,
    });
    assert.equal(settledDirective, null);
    const finalStatus = getPanelUrlRolloutStatus();
    assert.equal(finalStatus.status, "success");
    assert.equal(finalStatus.counts.applied, 2);
    assert.equal(finalStatus.counts.offline, 0);
  } finally {
    clearPanelUrlRollout();
  }
});

test("rollout timeout and explicit failure raise alerts, log errors, respect backoff, and support dismiss + recovery", async () => {
  clearPanelUrlRollout();
  try {
    const logs: Array<{ level: string; message: string }> = [];
    let now = 1_700_000_200_000;

    const started = await startPanelUrlRollout({
      targetPanelUrl: "https://broken-panel.example.com",
      previousPanelUrl: "https://old-panel.example.com",
      hosts: [
        { id: 10, name: "SG-10", ip: "203.0.113.10", isOnline: true },
        { id: 11, name: "US-11", ip: "203.0.113.11", isOnline: true },
      ],
      timeoutMs: 120,
      now: () => now,
      pushPanelUrl: () => true,
      pushRefresh: () => true,
      log: (level, message) => logs.push({ level, message }),
    });

    // Host 10 reports explicit failure.
    recordPanelUrlStatus({
      host: { id: 10, name: "SG-10", ip: "203.0.113.10" },
      rolloutId: started.rolloutId!,
      status: "failed",
      targetPanelUrl: "https://broken-panel.example.com",
      currentPanelUrl: "https://old-panel.example.com",
      error: "dial tcp: i/o timeout",
      now,
    });

    let status = getPanelUrlRolloutStatus();
    assert.equal(status.hasAlert, true);
    assert.equal(status.dismissed, false);
    assert.equal(status.counts.failed, 1);
    assert.equal(status.counts.testing, 1);
    assert.ok(logs.some((l) => l.level === "error" && l.message.includes("[PanelURL]") && l.message.includes("host=10")));

    // Anti-drift respects 60s failure backoff for host 10.
    assert.equal(
      evaluateAgentHeartbeatPanelUrl({
        host: { id: 10, name: "SG-10", isOnline: true },
        reportedPanelUrl: "https://old-panel.example.com",
        configuredPanelUrl: "https://broken-panel.example.com",
        now: now + 10_000,
      }),
      null,
    );
    // After 60s backoff expires, anti-drift re-issues update directive.
    const retried = evaluateAgentHeartbeatPanelUrl({
      host: { id: 10, name: "SG-10", isOnline: true },
      reportedPanelUrl: "https://old-panel.example.com",
      configuredPanelUrl: "https://broken-panel.example.com",
      now: now + 61_000,
    });
    assert.ok(retried && retried.targetPanelUrl === "https://broken-panel.example.com");

    // Advance virtual clock past 120ms timeout so host 11 times out.
    now += 500;
    status = getPanelUrlRolloutStatus();
    assert.equal(status.status, "error");
    assert.equal(status.counts.timeout, 1);
    assert.equal(status.counts.failed, 1);
    assert.equal(status.hasAlert, true);
    assert.ok(logs.some((l) => l.level === "error" && l.message.includes("[PanelURL]") && l.message.includes("host=11") && l.message.includes("timeout")));

    // Dismiss alert banner.
    const dismissed = dismissPanelUrlRolloutAlert(started.rolloutId!);
    assert.equal(dismissed.hasAlert, true);
    assert.equal(dismissed.dismissed, true);

    // Once both hosts later connect on the new URL, alert clears automatically.
    evaluateAgentHeartbeatPanelUrl({
      host: { id: 10, name: "SG-10", isOnline: true },
      reportedPanelUrl: "https://broken-panel.example.com",
      configuredPanelUrl: "https://broken-panel.example.com",
      now: now + 2_000,
    });
    evaluateAgentHeartbeatPanelUrl({
      host: { id: 11, name: "US-11", isOnline: true },
      reportedPanelUrl: "https://broken-panel.example.com",
      configuredPanelUrl: "https://broken-panel.example.com",
      now: now + 2_000,
    });
    const recovered = getPanelUrlRolloutStatus();
    assert.equal(recovered.status, "success");
    assert.equal(recovered.hasAlert, false);
    assert.equal(recovered.counts.applied, 2);
  } finally {
    clearPanelUrlRollout();
  }
});

test("anti-drift skips hosts with per-host panel URL override", () => {
  clearPanelUrlRollout();
  const directive = evaluateAgentHeartbeatPanelUrl({
    host: {
      id: 77,
      name: "Override-Host",
      isOnline: true,
      agentPanelUrlEnabled: true,
      agentPanelUrl: "https://isolated.example.com",
    },
    reportedPanelUrl: "https://isolated.example.com",
    configuredPanelUrl: "https://global.example.com",
  });
  assert.equal(directive, null);
});

test("dismissed rollout alert stays dismissed on repeated failures from the same host, but re-alerts on a newly failing host", async () => {
  clearPanelUrlRollout();
  try {
    let now = 1_700_000_300_000;
    const started = await startPanelUrlRollout({
      targetPanelUrl: "https://broken-retry.example.com",
      previousPanelUrl: "https://old-retry.example.com",
      hosts: [
        { id: 21, name: "HK-21", ip: "198.51.100.21", isOnline: true },
        { id: 22, name: "SG-22", ip: "198.51.100.22", isOnline: true },
      ],
      timeoutMs: 15_000,
      now: () => now,
      pushPanelUrl: () => true,
      pushRefresh: () => true,
      log: () => {},
    });

    // Host 21 fails and host 22 succeeds.
    recordPanelUrlStatus({
      host: { id: 21, name: "HK-21", ip: "198.51.100.21" },
      rolloutId: started.rolloutId!,
      status: "failed",
      targetPanelUrl: "https://broken-retry.example.com",
      currentPanelUrl: "https://old-retry.example.com",
      error: "dial tcp: timeout",
      now,
    });
    recordPanelUrlStatus({
      host: { id: 22, name: "SG-22", ip: "198.51.100.22" },
      rolloutId: started.rolloutId!,
      status: "applied",
      targetPanelUrl: "https://broken-retry.example.com",
      currentPanelUrl: "https://broken-retry.example.com",
      now,
    });

    const dismissed = dismissPanelUrlRolloutAlert(started.rolloutId!);
    assert.equal(dismissed.hasAlert, true);
    assert.equal(dismissed.dismissed, true);

    // After 60s backoff expires, host 21 retries and fails again -> alert must remain dismissed.
    now += 61_000;
    const retryDirective = evaluateAgentHeartbeatPanelUrl({
      host: { id: 21, name: "HK-21", isOnline: true },
      reportedPanelUrl: "https://old-retry.example.com",
      configuredPanelUrl: "https://broken-retry.example.com",
      now,
    });
    assert.ok(retryDirective);
    recordPanelUrlStatus({
      host: { id: 21, name: "HK-21", ip: "198.51.100.21" },
      rolloutId: started.rolloutId!,
      status: "failed",
      targetPanelUrl: "https://broken-retry.example.com",
      currentPanelUrl: "https://old-retry.example.com",
      error: "dial tcp: timeout",
      now: now + 500,
    });
    const afterSameHostRetry = getPanelUrlRolloutStatus();
    assert.equal(afterSameHostRetry.hasAlert, true);
    assert.equal(afterSameHostRetry.dismissed, true);

    // If a newly failing host (previously applied) reports failed, dismissed resets to false.
    recordPanelUrlStatus({
      host: { id: 22, name: "SG-22", ip: "198.51.100.22" },
      rolloutId: started.rolloutId!,
      status: "failed",
      targetPanelUrl: "https://broken-retry.example.com",
      currentPanelUrl: "https://old-retry.example.com",
      error: "connection refused",
      now: now + 1_000,
    });
    const afterNewHostFailure = getPanelUrlRolloutStatus();
    assert.equal(afterNewHostFailure.hasAlert, true);
    assert.equal(afterNewHostFailure.dismissed, false);
  } finally {
    clearPanelUrlRollout();
  }
});

test("offline hosts recovering directly via heartbeat, verify, or status keep counts.online >= counts.applied", async () => {
  clearPanelUrlRollout();
  try {
    let now = 1_700_000_400_000;
    const started = await startPanelUrlRollout({
      targetPanelUrl: "https://direct-recover.example.com",
      previousPanelUrl: "https://old-recover.example.com",
      hosts: [
        { id: 31, name: "Online-31", ip: "198.51.100.31", isOnline: true },
        { id: 32, name: "Offline-32", ip: "198.51.100.32", isOnline: false },
        { id: 33, name: "Offline-33", ip: "198.51.100.33", isOnline: false },
        { id: 34, name: "Offline-34", ip: "198.51.100.34", isOnline: false },
      ],
      timeoutMs: 15_000,
      now: () => now,
      pushPanelUrl: () => true,
      pushRefresh: () => true,
      log: () => {},
    });

    assert.equal(started.counts.online, 1);
    assert.equal(started.counts.offline, 3);

    // Host 31 completes normally.
    recordPanelUrlStatus({
      host: { id: 31, name: "Online-31", ip: "198.51.100.31" },
      rolloutId: started.rolloutId!,
      status: "applied",
      targetPanelUrl: "https://direct-recover.example.com",
      currentPanelUrl: "https://direct-recover.example.com",
      now: now + 100,
    });

    // Offline host 32 comes online directly reporting configured URL on heartbeat.
    evaluateAgentHeartbeatPanelUrl({
      host: { id: 32, name: "Offline-32", ip: "198.51.100.32", isOnline: true },
      reportedPanelUrl: "https://direct-recover.example.com",
      configuredPanelUrl: "https://direct-recover.example.com",
      now: now + 200,
    });
    let current = getPanelUrlRolloutStatus();
    assert.equal(current.counts.online, 2);
    assert.equal(current.counts.applied, 2);
    assert.equal(current.counts.offline, 2);
    assert.ok(current.counts.online >= current.counts.applied);

    // Offline host 33 reports panel-url-verify directly without prior heartbeat.
    recordPanelUrlVerification({
      host: { id: 33, name: "Offline-33", ip: "198.51.100.33" },
      rolloutId: started.rolloutId!,
      targetPanelUrl: "https://direct-recover.example.com",
      previousPanelUrl: "https://old-recover.example.com",
      now: now + 300,
    });
    current = getPanelUrlRolloutStatus();
    assert.equal(current.counts.online, 3);
    assert.equal(current.counts.testing, 1);
    assert.equal(current.counts.offline, 1);
    assert.ok(current.counts.online >= current.counts.applied);

    // Offline host 34 reports applied status directly.
    recordPanelUrlStatus({
      host: { id: 34, name: "Offline-34", ip: "198.51.100.34" },
      rolloutId: started.rolloutId!,
      status: "applied",
      targetPanelUrl: "https://direct-recover.example.com",
      currentPanelUrl: "https://direct-recover.example.com",
      now: now + 400,
    });
    // Host 33 finishes applied.
    recordPanelUrlStatus({
      host: { id: 33, name: "Offline-33", ip: "198.51.100.33" },
      rolloutId: started.rolloutId!,
      status: "applied",
      targetPanelUrl: "https://direct-recover.example.com",
      currentPanelUrl: "https://direct-recover.example.com",
      now: now + 500,
    });
    current = getPanelUrlRolloutStatus();
    assert.equal(current.status, "success");
    assert.equal(current.counts.online, 4);
    assert.equal(current.counts.applied, 4);
    assert.equal(current.counts.offline, 0);
    assert.ok(current.counts.online >= current.counts.applied);
  } finally {
    clearPanelUrlRollout();
  }
});

test("unseen host verifying during an active rollout receives a deadline and times out if status never arrives", async () => {
  clearPanelUrlRollout();
  try {
    let now = 1_700_000_500_000;
    const started = await startPanelUrlRollout({
      targetPanelUrl: "https://unseen-host.example.com",
      previousPanelUrl: "https://old-unseen.example.com",
      hosts: [
        { id: 41, name: "Known-41", ip: "198.51.100.41", isOnline: true },
      ],
      timeoutMs: 120,
      now: () => now,
      pushPanelUrl: () => true,
      pushRefresh: () => true,
      log: () => {},
    });
    recordPanelUrlStatus({
      host: { id: 41, name: "Known-41", ip: "198.51.100.41" },
      rolloutId: started.rolloutId!,
      status: "applied",
      targetPanelUrl: "https://unseen-host.example.com",
      currentPanelUrl: "https://unseen-host.example.com",
      now: now + 10,
    });
    assert.equal(getPanelUrlRolloutStatus().status, "success");

    // Host 42 was absent at rollout start; once it verifies, rollout resumes with a deadline for host 42.
    now += 20;
    recordPanelUrlVerification({
      host: { id: 42, name: "Unseen-42", ip: "198.51.100.42" },
      rolloutId: started.rolloutId!,
      targetPanelUrl: "https://unseen-host.example.com",
      previousPanelUrl: "https://old-unseen.example.com",
      now,
    });
    const whileTesting = getPanelUrlRolloutStatus();
    assert.equal(whileTesting.status, "running");
    assert.equal(whileTesting.finishedAt, null);
    assert.equal(whileTesting.counts.testing, 1);

    // Advancing past timeoutMs must transition host 42 to timeout instead of sticking in running forever.
    now += 200;
    const afterTimeout = getPanelUrlRolloutStatus();
    assert.equal(afterTimeout.status, "error");
    assert.equal(afterTimeout.counts.timeout, 1);
    assert.equal(afterTimeout.counts.testing, 0);
    assert.ok(afterTimeout.finishedAt !== null);
  } finally {
    clearPanelUrlRollout();
  }
});

test("authenticated /api/agent/panel-url-verify and /api/agent/panel-url-status routes work via encrypted /api/sync tunnel", async () => {
  clearPanelUrlRollout();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-panel-url-routes-"));
  const runtime = await import("./dbRuntime");
  const prevDbPath = process.env.JUSTFORWARD_TEST_DB;
  const prevDbType = process.env.DATABASE_TYPE;
  const prevLogDir = process.env.JUSTFORWARD_LOG_DIR;
  try {
    process.env.DATABASE_TYPE = "sqlite";
    process.env.JUSTFORWARD_TEST_DB = path.join(tmpDir, "routes.db");
    process.env.JUSTFORWARD_LOG_DIR = path.join(tmpDir, "logs");

    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await import("./dbSchema")).ensureDatabaseSchema();
    const userId = await runtime.insertAndGetId("users", {
      username: "panel-url-admin",
      password: "unused",
      role: "admin",
    });
    const token = "panel-url-route-agent-token-0123456789";
    const hostId = await runtime.insertAndGetId("hosts", {
      name: "Route-Host-1",
      ip: "198.51.100.55",
      agentToken: token,
      userId,
      isOnline: 1,
      lastHeartbeat: Math.floor(Date.now() / 1000),
    });

    const { agentRouter } = await import("./agentRoutes");
    assert.equal(AGENT_TUNNEL_PATHS.has("/api/agent/panel-url-verify"), true);
    assert.equal(AGENT_TUNNEL_PATHS.has("/api/agent/panel-url-status"), true);

    const app = express();
    app.use(express.json());
    app.use(agentRouter);

    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Unauthenticated request is rejected with 401.
      const unauth = await fetch(`${baseUrl}/api/agent/panel-url-verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rolloutId: "r1" }),
      });
      assert.equal(unauth.status, 401);

      const started = await startPanelUrlRollout({
        targetPanelUrl: baseUrl,
        previousPanelUrl: "http://127.0.0.1:19999",
        hosts: [{ id: hostId, name: "Route-Host-1", ip: "198.51.100.55", isOnline: true }],
        pushPanelUrl: () => true,
        pushRefresh: () => true,
      });

      // Encrypted /api/sync call to /api/agent/panel-url-verify.
      const verifyEnvelope = encryptPayload({
        path: "/api/agent/panel-url-verify",
        payload: {
          rolloutId: started.rolloutId,
          targetPanelUrl: baseUrl,
          previousPanelUrl: "http://127.0.0.1:19999",
          agentVersion: "dev",
        },
      }, token);
      const verifyResp = await fetch(`${baseUrl}/api/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(verifyEnvelope),
      });
      assert.equal(verifyResp.status, 200);
      const verifyDecoded = decryptPayload(await verifyResp.json(), token, { validateTimestamp: false }) as any;
      assert.equal(verifyDecoded.success, true);
      assert.equal(verifyDecoded.hostId, hostId);
      assert.equal(verifyDecoded.verifiedPanelUrl, baseUrl);

      // Encrypted /api/sync call to /api/agent/panel-url-status (applied).
      const statusEnvelope = encryptPayload({
        path: "/api/agent/panel-url-status",
        payload: {
          rolloutId: started.rolloutId,
          status: "applied",
          targetPanelUrl: baseUrl,
          currentPanelUrl: baseUrl,
        },
      }, token);
      const statusResp = await fetch(`${baseUrl}/api/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(statusEnvelope),
      });
      assert.equal(statusResp.status, 200);
      const statusDecoded = decryptPayload(await statusResp.json(), token, { validateTimestamp: false }) as any;
      assert.equal(statusDecoded.success, true);

      const finalRollout = getPanelUrlRolloutStatus();
      assert.equal(finalRollout.status, "success");
      assert.equal(finalRollout.counts.applied, 1);
      assert.ok(finalRollout.hosts[0]?.verifiedAt);
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  } finally {
    clearPanelUrlRollout();
    await runtime.closeDatabase();
    if (prevDbPath === undefined) delete process.env.JUSTFORWARD_TEST_DB;
    else process.env.JUSTFORWARD_TEST_DB = prevDbPath;
    if (prevDbType === undefined) delete process.env.DATABASE_TYPE;
    else process.env.DATABASE_TYPE = prevDbType;
    if (prevLogDir === undefined) delete process.env.JUSTFORWARD_LOG_DIR;
    else process.env.JUSTFORWARD_LOG_DIR = prevLogDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
