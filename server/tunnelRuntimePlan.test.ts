import assert from "node:assert/strict";
import test from "node:test";
import {
  JUSTFORWARD_V3_RUNTIME_CAPABILITY,
  gostTunnelTransportType,
  hostSupportsJustForwardV3Runtime,
  isPassiveJustForwardFirstHopMarker,
  planJustForwardV3Capability,
  planGostTunnelProbeListeners,
  planManualTunnelTestRefresh,
  shouldReconcileGostRuntime,
  shouldReconcileNginxRuntime,
  tunnelExitRuntimeForwardType,
  tunnelHopRuntimeForwardType,
  tunnelRuleRuntimeForwardType,
  tunnelRuntimeFamily,
} from "./tunnelRuntimePlan";
import {
  defaultTunnelHostAddress,
  selectEntryGroupTunnelTestAddress,
  selectTunnelDialAddress,
} from "./tunnelAddressSelection";

test("maps each GOST tunnel mode to its native transport", () => {
  for (const mode of ["tls", "wss", "tcp", "mtls", "mwss", "mtcp"] as const) {
    assert.equal(gostTunnelTransportType(mode), mode);
  }
});

test("normalizes GOST transport names and safely defaults unknown modes", () => {
  assert.equal(gostTunnelTransportType("  MWSS  "), "mwss");
  assert.equal(gostTunnelTransportType("unsupported"), "tls");
  assert.equal(gostTunnelTransportType(null), "tls");
});

test("keeps a configured IPv6 endpoint after runtime restart", () => {
  const exit = {
    entryIp: "209.33.172.59",
    ipv4: "209.33.172.59",
    ipv6: "2001:db8:43::1",
  };
  assert.equal(
    selectTunnelDialAddress({ connectHost: "2001:db8:43::1" }, exit),
    "2001:db8:43::1",
  );
});

test("entry-group direct tunnel test uses configured IPv6 instead of exit IPv4", () => {
  const exit = {
    entryIp: "209.33.172.59",
    ipv4: "209.33.172.59",
    ipv6: "2001:db8:43::1",
  };
  assert.equal(
    selectEntryGroupTunnelTestAddress({ connectHost: "2001:db8:43::1" }, null, exit),
    "2001:db8:43::1",
  );
});

test("entry-group multi-hop tunnel test uses the next hop configured address", () => {
  const nextHost = { entryIp: "203.0.113.20", ipv6: "2001:db8:20::1" };
  assert.equal(
    selectEntryGroupTunnelTestAddress(
      { connectHost: "2001:db8:43::1" },
      { connectHost: "2001:db8:20::1" },
      nextHost,
    ),
    "2001:db8:20::1",
  );
});

test("entry-group WireGuard test keeps the next hop private address", () => {
  const nextHost = {
    entryIp: "103.177.163.138",
    ipv4: "103.177.163.138",
    tunnelEntryIp: "10.23.0.8",
  };
  assert.equal(
    selectEntryGroupTunnelTestAddress(
      { connectHost: "10.99.0.9" },
      { connectHost: "10.23.0.8" },
      nextHost,
    ),
    "10.23.0.8",
  );
});

test("private tunnels recover the configured private host address for legacy rows", () => {
  const exit = {
    entryIp: "103.177.163.138",
    ipv4: "103.177.163.138",
    tunnelEntryIp: "10.23.0.8",
  };
  assert.equal(
    selectTunnelDialAddress({ networkType: "private" }, exit),
    "10.23.0.8",
  );
  assert.equal(
    selectEntryGroupTunnelTestAddress(
      { networkType: "private" },
      { hostId: 2, connectHost: null },
      exit,
    ),
    "10.23.0.8",
  );
});

test("defaultTunnelHostAddress filters placeholder addresses and follows strict host address precedence", () => {
  assert.equal(
    defaultTunnelHostAddress({
      entryIp: "unknown",
      preferredIpv4: "0.0.0.0",
      ipv4: "198.51.100.12",
      preferredIpv6: "2001:db8::2",
      ipv6: "2001:db8::3",
      ip: "198.51.100.99",
    }),
    "198.51.100.12",
  );
  assert.equal(
    defaultTunnelHostAddress({
      entryIp: "  ",
      preferredIpv4: "203.0.113.5",
      ipv4: "198.51.100.12",
    }),
    "203.0.113.5",
  );
  assert.equal(
    defaultTunnelHostAddress({
      entryIp: "::",
      preferredIpv4: "[::]",
      ipv4: "[::0]",
      preferredIpv6: "2001:db8::10",
      ipv6: "2001:db8::20",
    }),
    "2001:db8::10",
  );
  assert.equal(
    defaultTunnelHostAddress({
      entryIp: "UNKNOWN",
      ip: "0.0.0.0",
      tunnelEntryIp: "10.10.0.5",
    }),
    "10.10.0.5",
  );
  assert.equal(
    defaultTunnelHostAddress({
      entryIp: "unknown",
      ipv4: "0.0.0.0",
      ipv6: "::",
      ip: "[::0]",
      tunnelEntryIp: "",
    }),
    "",
  );
  assert.equal(
    selectTunnelDialAddress(
      { connectHost: "unknown" },
      { ip: "0.0.0.0", ipv4: "198.51.100.55" },
    ),
    "198.51.100.55",
  );
});

test("keeps an idle GOST tunnel listening for latency probes", () => {
  const listeners = planGostTunnelProbeListeners(7, [{
    id: 11,
    mode: "tls",
    isEnabled: true,
    protocolEnabled: true,
    exitHostId: 7,
    listenPort: 21045,
    loadBalanceEnabled: false,
  }], new Map(), new Set());
  assert.deepEqual(listeners, [{
    tunnelId: 11,
    mode: "tls",
    listenPort: 21045,
    name: "jf-tunnel-probe-11",
  }]);
});

test("lets business listeners replace probes and keeps idle extra exits probeable", () => {
  const listeners = planGostTunnelProbeListeners(7, [{
    id: 12,
    mode: "wss",
    isEnabled: true,
    protocolEnabled: true,
    exitHostId: 7,
    listenPort: 22001,
    loadBalanceEnabled: true,
  }], new Map([[12, [
    { id: 31, hostId: 7, listenPort: 22002, isEnabled: true },
    { id: 32, hostId: 8, listenPort: 22003, isEnabled: true },
  ]]]), new Set(["7:22001"]));
  assert.deepEqual(listeners, [{
    tunnelId: 12,
    mode: "wss",
    listenPort: 22002,
    name: "jf-tunnel-probe-12-exit-31",
  }]);
});

test("does not listen on extra exits when the exit group strategy is disabled", () => {
  const listeners = planGostTunnelProbeListeners(7, [{
    id: 13,
    mode: "tls",
    isEnabled: true,
    protocolEnabled: true,
    exitHostId: 8,
    listenPort: 22011,
    loadBalanceEnabled: true,
    loadBalanceStrategy: "none",
  }], new Map([[13, [
    { id: 33, hostId: 7, listenPort: 22012, isEnabled: true },
  ]]]), new Set());
  assert.deepEqual(listeners, []);
});

test("does not plan probes for disabled protocols or non-GOST tunnels", () => {
  const listeners = planGostTunnelProbeListeners(7, [
    { id: 1, mode: "tls", isEnabled: false, exitHostId: 7, listenPort: 23001 },
    { id: 2, mode: "tls", isEnabled: true, protocolEnabled: false, exitHostId: 7, listenPort: 23002 },
    { id: 3, mode: "justforward", isEnabled: true, protocolEnabled: true, exitHostId: 7, listenPort: 23003 },
    { id: 4, mode: "nginx_stream", isEnabled: true, protocolEnabled: true, exitHostId: 7, listenPort: 23004 },
    { id: 5, mode: "unsupported", isEnabled: true, protocolEnabled: true, exitHostId: 7, listenPort: 23005 },
  ], new Map(), new Set());
  assert.deepEqual(listeners, []);
});

test("manual tests do not restart an already running multi-exit tunnel", () => {
  assert.equal(planManualTunnelTestRefresh({
    isRunning: true,
    loadBalanceEnabled: true,
    extraExitCount: 2,
  }), "none");
  assert.equal(planManualTunnelTestRefresh({
    isRunning: true,
    hopHostCount: 4,
  }), "none");
});

test("manual tests coordinate refresh only while tunnel runtime is stopped", () => {
  assert.equal(planManualTunnelTestRefresh({
    isRunning: false,
    loadBalanceEnabled: true,
    extraExitCount: 2,
  }), "coordinated");
  assert.equal(planManualTunnelTestRefresh({
    isRunning: false,
    hopHostCount: 4,
  }), "coordinated");
  assert.equal(planManualTunnelTestRefresh({ isRunning: false }), "endpoint");
});

test("keeps nginx tunnels out of the GOST runtime family", () => {
  const tunnel = { mode: "nginx_stream" };
  assert.equal(tunnelRuntimeFamily(tunnel), "nginx");
  assert.equal(tunnelExitRuntimeForwardType(tunnel), "nginx-tunnel-exit");
  assert.equal(tunnelHopRuntimeForwardType(tunnel), null);
  assert.equal(tunnelRuleRuntimeForwardType(tunnel), "nginx-tunnel");
});

test("keeps JustForward and GOST tunnel action types unchanged", () => {
  assert.equal(tunnelExitRuntimeForwardType({ mode: "justforward" }), "justforward-tunnel");
  assert.equal(tunnelHopRuntimeForwardType({ mode: "justforward" }), "justforward-tunnel");
  assert.equal(tunnelRuleRuntimeForwardType({ mode: "justforward" }), "justforward");
  for (const mode of ["tls", "wss", "tcp", "mtls", "mwss", "mtcp"]) {
    assert.equal(tunnelExitRuntimeForwardType({ mode }), "gost-tunnel");
    assert.equal(tunnelHopRuntimeForwardType({ mode }), "gost-tunnel");
    assert.equal(tunnelRuleRuntimeForwardType({ mode }), "gost");
  }
});

test("recognizes only the passive JustForward first-hop marker", () => {
  const marker = {
    tunnelId: 17,
    port: 25117,
    forwardType: "justforward-tunnel",
    ready: false,
  };
  assert.equal(isPassiveJustForwardFirstHopMarker({
    isFirstHop: true,
    tunnelId: 17,
    port: 25117,
    local: marker,
  }), true);
  assert.equal(isPassiveJustForwardFirstHopMarker({
    isFirstHop: true,
    tunnelId: 17,
    port: 25117,
    local: { ...marker, transportVersion: "v2" },
  }), false);
  assert.equal(isPassiveJustForwardFirstHopMarker({
    isFirstHop: false,
    tunnelId: 17,
    port: 25117,
    local: marker,
  }), false);
  assert.equal(isPassiveJustForwardFirstHopMarker({
    isFirstHop: true,
    tunnelId: 17,
    port: 25117,
    local: { ...marker, ready: true },
  }), false);
});

test("rejects unknown tunnel modes instead of treating them as GOST", () => {
  const tunnel = { mode: "unsupported" };
  assert.equal(tunnelRuntimeFamily(tunnel), null);
  assert.equal(tunnelExitRuntimeForwardType(tunnel), null);
  assert.equal(tunnelHopRuntimeForwardType(tunnel), null);
  assert.equal(tunnelRuleRuntimeForwardType(tunnel), null);
});

test("reconciles a stale nginx runtime even when desired marker files are gone", () => {
  assert.equal(shouldReconcileNginxRuntime({
    configChanged: false,
    serviceUnhealthy: false,
    bootstrap: false,
    desiredRelevant: false,
    reportedHasWork: true,
  }), true);
  assert.equal(shouldReconcileNginxRuntime({
    configChanged: false,
    serviceUnhealthy: false,
    bootstrap: false,
    desiredRelevant: false,
    reportedHasWork: false,
  }), false);
});

test("periodically reconciles desired and stale GOST shared runtimes", () => {
  assert.equal(shouldReconcileGostRuntime({
    configChanged: false,
    serviceUnhealthy: false,
    bootstrap: false,
    desiredRelevant: true,
    reportedHasWork: false,
  }), true);
  assert.equal(shouldReconcileGostRuntime({
    configChanged: false,
    serviceUnhealthy: false,
    bootstrap: false,
    desiredRelevant: false,
    reportedHasWork: true,
  }), true);
  assert.equal(shouldReconcileGostRuntime({
    configChanged: false,
    serviceUnhealthy: false,
    bootstrap: false,
    desiredRelevant: false,
    reportedHasWork: false,
  }), false);
});

test("V3 requires an explicit runtime capability on every host of the link", () => {
  const hostCapabilitiesById = new Map<number, readonly string[]>([
    [1, [JUSTFORWARD_V3_RUNTIME_CAPABILITY]],
    [2, ["justforward.v1", "justforward.v2"]],
    [3, [JUSTFORWARD_V3_RUNTIME_CAPABILITY, "justforward.v2"]],
  ]);

  const granted = planJustForwardV3Capability({ requiredHostIds: [1, 3], hostCapabilitiesById });
  assert.deepEqual(granted, { supported: true, requiredHostIds: [1, 3], unsupportedHostIds: [] });

  const missingExit = planJustForwardV3Capability({ requiredHostIds: [1, 2, 3, 2], hostCapabilitiesById });
  assert.deepEqual(missingExit, { supported: false, requiredHostIds: [1, 2, 3], unsupportedHostIds: [2] });

  // An unknown host reports no capability at all.
  const unknownHost = planJustForwardV3Capability({ requiredHostIds: [9], hostCapabilitiesById });
  assert.deepEqual(unknownHost, { supported: false, requiredHostIds: [9], unsupportedHostIds: [9] });

  // No host means support is unknown, never granted.
  assert.deepEqual(planJustForwardV3Capability({ requiredHostIds: [], hostCapabilitiesById }), {
    supported: false,
    requiredHostIds: [],
    unsupportedHostIds: [],
  });
  assert.deepEqual(planJustForwardV3Capability({ requiredHostIds: [0, -1, Number.NaN, "host" as any], hostCapabilitiesById }), {
    supported: false,
    requiredHostIds: [],
    unsupportedHostIds: [],
  });
});

test("V3 runtime capability matching ignores case and surrounding whitespace", () => {
  assert.equal(hostSupportsJustForwardV3Runtime([" justforward.V3 "]), true);
  assert.equal(hostSupportsJustForwardV3Runtime(["justforward.v2"]), false);
  assert.equal(hostSupportsJustForwardV3Runtime([]), false);
  assert.equal(hostSupportsJustForwardV3Runtime(null), false);
});
