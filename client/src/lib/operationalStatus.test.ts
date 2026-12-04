import assert from "node:assert/strict";
import test from "node:test";
import {
  resolvePortForwardOperationalStatus,
  resolveTunnelOperationalStatus,
} from "./operationalStatus";

test("tunnel status distinguishes disabled, offline, unhealthy probe, degraded, online, and healthy", () => {
  assert.equal(
    resolveTunnelOperationalStatus({
      isEnabled: false,
      entryHosts: [{ isOnline: true }],
      exitHosts: [{ isOnline: true }],
      latestLatencyMs: 20,
    }).state,
    "disabled",
  );

  assert.equal(
    resolveTunnelOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: false }],
      exitHosts: [{ isOnline: true }],
      latestLatencyMs: 20,
    }).label,
    "入口离线",
  );

  assert.equal(
    resolveTunnelOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: true }],
      exitHosts: [{ isOnline: false }],
    }).label,
    "出口离线",
  );

  assert.equal(
    resolveTunnelOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: true }],
      exitHosts: [{ isOnline: true }],
      latestLatencyIsTimeout: true,
    }).state,
    "unhealthy",
  );

  assert.equal(
    resolveTunnelOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: true }, { isOnline: false }],
      exitHosts: [{ isOnline: true }],
    }).state,
    "degraded",
  );

  assert.equal(
    resolveTunnelOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: true }],
      exitHosts: [{ isOnline: true }],
      latestLatencyMs: null,
    }).state,
    "online",
  );

  assert.equal(
    resolveTunnelOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: true }],
      exitHosts: [{ isOnline: true }],
      latestLatencyMs: 32,
    }).state,
    "healthy",
  );
});

test("port forward status distinguishes disabled, offline, sync error, listening, degraded, pending, and idle", () => {
  assert.equal(
    resolvePortForwardOperationalStatus({
      isEnabled: false,
      entryHosts: [{ isOnline: true }],
    }).state,
    "disabled",
  );

  assert.equal(
    resolvePortForwardOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: false }],
    }).state,
    "offline",
  );

  assert.equal(
    resolvePortForwardOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: true }],
      entryRuntime: {
        expectedHostCount: 1,
        runningHostCount: 1,
        nodes: [{
          memberId: 1,
          hostId: 1,
          hostName: "hk",
          online: true,
          status: "running",
          expectedRuleCount: 2,
          runningRuleCount: 2,
          configuredRuleCount: 2,
          syncDiagnostic: null,
          runtimeErrors: [],
        }],
      },
    }).state,
    "listening",
  );

  assert.equal(
    resolvePortForwardOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: true }],
      entryRuntime: {
        expectedHostCount: 1,
        runningHostCount: 0,
        nodes: [{
          memberId: 1,
          hostId: 1,
          hostName: "hk",
          online: true,
          status: "pending",
          expectedRuleCount: 1,
          runningRuleCount: 0,
          configuredRuleCount: 1,
          syncDiagnostic: null,
          runtimeErrors: [{ ruleId: 1, runtimeRuleId: 1, message: "EADDRINUSE", reportedAt: 1 }],
        }],
      },
    }).state,
    "error",
  );

  assert.equal(
    resolvePortForwardOperationalStatus({
      isEnabled: true,
      entryHosts: [{ isOnline: true }],
      entryRuntime: {
        expectedHostCount: 1,
        runningHostCount: 0,
        nodes: [{
          memberId: 1,
          hostId: 1,
          hostName: "hk",
          online: true,
          status: "idle",
          expectedRuleCount: 0,
          runningRuleCount: 0,
          configuredRuleCount: 0,
          syncDiagnostic: null,
          runtimeErrors: [],
        }],
      },
    }).state,
    "idle",
  );
});
