import assert from "node:assert/strict";
import test from "node:test";
import {
  effectiveTunnelProxyProtocolOptions,
  gostProxyProtocolMetadata,
  gostTunnelProxyProtocolPlan,
  planGuardAndBackendProxyProtocol,
  resolveRuleProxyProtocolOptions,
} from "./gostProxyProtocol";

test("serializes GOST PROXY Protocol versions as metadata strings", () => {
  assert.deepEqual(gostProxyProtocolMetadata(1), { proxyProtocol: "1" });
  assert.deepEqual(gostProxyProtocolMetadata(2), { proxyProtocol: "2" });
  assert.deepEqual(gostProxyProtocolMetadata("2"), { proxyProtocol: "2" });

  const decoded = JSON.parse(JSON.stringify(gostProxyProtocolMetadata(2)));
  assert.equal(typeof decoded.proxyProtocol, "string");
  assert.equal(decoded.proxyProtocol, "2");
});

test("falls back to PROXY Protocol v1 for unsupported versions", () => {
  for (const version of [undefined, null, 0, 3, "invalid"]) {
    assert.deepEqual(gostProxyProtocolMetadata(version), { proxyProtocol: "1" });
  }
});

test("maps tunnel switches only to entry listener and entry handler metadata", () => {
  const planBoth = gostTunnelProxyProtocolPlan({
    entryReceive: true,
    entrySend: true,
    exitReceive: true,
    exitSend: true,
    version: 2,
  });
  assert.deepEqual(planBoth, {
    entryListener: { proxyProtocol: "2" },
    entryHandler: { proxyProtocol: "2" },
  });
  assert.equal("exitBridgeReceive" in (planBoth as Record<string, unknown>), false);
  assert.equal("exitBridgeSend" in (planBoth as Record<string, unknown>), false);

  assert.deepEqual(gostTunnelProxyProtocolPlan({
    entryReceive: false,
    entrySend: true,
    version: 1,
  }), {
    entryListener: undefined,
    entryHandler: { proxyProtocol: "1" },
  });
});

test("normalizes effective tunnel PROXY Protocol options without dead exit bridge fields", () => {
  const effective = effectiveTunnelProxyProtocolOptions({
    entryReceive: false,
    entrySend: true,
    exitReceive: true,
    exitSend: true,
    version: 2,
  });
  assert.deepEqual(effective, {
    entryReceive: false,
    entrySend: true,
    version: 2,
  });
  assert.equal("exitReceive" in (effective as Record<string, unknown>), false);
  assert.equal("exitSend" in (effective as Record<string, unknown>), false);
});

test("uses tunnel PROXY Protocol settings over a stale tunnel-rule snapshot", () => {
  const rule = {
    id: 4,
    tunnelId: 5,
    protocol: "both",
    proxyProtocolReceive: false,
    proxyProtocolSend: false,
    proxyProtocolExitReceive: false,
    proxyProtocolExitSend: false,
    proxyProtocolVersion: 1,
  };
  const tunnel = {
    id: 5,
    mode: "tls",
    proxyProtocolReceive: false,
    proxyProtocolSend: true,
    proxyProtocolExitReceive: true,
    proxyProtocolExitSend: true,
    proxyProtocolVersion: 2,
  };

  assert.deepEqual(resolveRuleProxyProtocolOptions(rule, tunnel), {
    proxyProtocolReceive: false,
    proxyProtocolSend: true,
    proxyProtocolExitReceive: false,
    proxyProtocolExitSend: false,
    proxyProtocolVersion: 2,
  });
});

test("plans Protocol Guard and local backend PROXY Protocol hops across all 4 combinations", () => {
  const matrix: Array<{
    receive: boolean;
    send: boolean;
    expectedGuard: [boolean, boolean];
    expectedLocalBackend: [boolean, boolean];
  }> = [
    { receive: false, send: false, expectedGuard: [false, false], expectedLocalBackend: [false, false] },
    { receive: true, send: false, expectedGuard: [true, false], expectedLocalBackend: [false, false] },
    { receive: false, send: true, expectedGuard: [false, true], expectedLocalBackend: [true, true] },
    { receive: true, send: true, expectedGuard: [true, true], expectedLocalBackend: [true, true] },
  ];

  for (const row of matrix) {
    assert.deepEqual(
      planGuardAndBackendProxyProtocol({
        useGuard: false,
        hasLocalBackend: true,
        receive: row.receive,
        send: row.send,
        version: 2,
      }),
      {
        backendReceive: row.receive,
        backendSend: row.send,
        guardReceive: false,
        guardSend: false,
        version: 2,
      },
    );

    assert.deepEqual(
      planGuardAndBackendProxyProtocol({
        useGuard: true,
        hasLocalBackend: false,
        receive: row.receive,
        send: row.send,
        version: 1,
      }),
      {
        backendReceive: false,
        backendSend: false,
        guardReceive: row.expectedGuard[0],
        guardSend: row.expectedGuard[1],
        version: 1,
      },
    );

    assert.deepEqual(
      planGuardAndBackendProxyProtocol({
        useGuard: true,
        hasLocalBackend: true,
        receive: row.receive,
        send: row.send,
        version: 2,
      }),
      {
        backendReceive: row.expectedLocalBackend[0],
        backendSend: row.expectedLocalBackend[1],
        guardReceive: row.expectedGuard[0],
        guardSend: row.expectedGuard[1],
        version: 2,
      },
    );
  }
});

test("keeps direct rule settings and disables PROXY Protocol for unsupported tunnel paths", () => {
  assert.deepEqual(resolveRuleProxyProtocolOptions({
    protocol: "tcp",
    proxyProtocolReceive: true,
    proxyProtocolSend: true,
    proxyProtocolVersion: 2,
  }), {
    proxyProtocolReceive: true,
    proxyProtocolSend: true,
    proxyProtocolExitReceive: false,
    proxyProtocolExitSend: false,
    proxyProtocolVersion: 2,
  });

  assert.deepEqual(resolveRuleProxyProtocolOptions({ protocol: "udp", tunnelId: 8 }, {
    id: 8,
    mode: "tls",
    proxyProtocolSend: true,
    proxyProtocolExitSend: true,
    proxyProtocolVersion: 2,
  }), {
    proxyProtocolReceive: false,
    proxyProtocolSend: false,
    proxyProtocolExitReceive: false,
    proxyProtocolExitSend: false,
    proxyProtocolVersion: 1,
  });

  for (const realmMode of ["realm_tcp", "realm_tls", "realm_ws", "realm_wss"] as const) {
    assert.deepEqual(resolveRuleProxyProtocolOptions({ protocol: "tcp", tunnelId: 9 }, {
      id: 9,
      mode: realmMode,
      proxyProtocolReceive: true,
      proxyProtocolSend: true,
      proxyProtocolVersion: 2,
    }), {
      proxyProtocolReceive: true,
      proxyProtocolSend: true,
      proxyProtocolExitReceive: false,
      proxyProtocolExitSend: false,
      proxyProtocolVersion: 2,
    }, `Realm tunnel mode ${realmMode} must preserve PROXY Protocol options`);
  }
});
