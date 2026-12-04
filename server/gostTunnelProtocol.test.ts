import assert from "node:assert/strict";
import test from "node:test";
import {
  GOST_MUX_KEEPALIVE_METADATA,
  gostMuxKeepaliveMetadata,
  gostTunnelHandlerMetadata,
  planGostTunnelExitRelay,
  planGostTunnelRuleProtocol,
} from "./gostTunnelProtocol";

test("gostTunnelHandlerMetadata always enforces chain.strict=true", () => {
  assert.deepEqual(gostTunnelHandlerMetadata(), { "chain.strict": true });
  assert.deepEqual(gostTunnelHandlerMetadata({ proxyProtocol: "2" }), {
    proxyProtocol: "2",
    "chain.strict": true,
  });
});

test("gostMuxKeepaliveMetadata emits 15s/45s on mtls/mwss/mtcp and omits on non-mux modes", () => {
  for (const mode of ["mtls", "mwss", "mtcp"]) {
    assert.deepEqual(gostMuxKeepaliveMetadata(mode), GOST_MUX_KEEPALIVE_METADATA);
    const exitRelay = planGostTunnelExitRelay({ tunnelId: 10, secretSeed: "seed", mode });
    assert.equal(exitRelay.metadata?.["mux.keepaliveInterval"], "15s");
    assert.equal(exitRelay.metadata?.["mux.keepaliveTimeout"], "45s");
  }
  for (const mode of ["tls", "wss", "tcp"]) {
    assert.equal(gostMuxKeepaliveMetadata(mode), undefined);
    const plan = planGostTunnelRuleProtocol({ protocol: "both", tunnelId: 10, ruleId: 1, secretSeed: "seed", mode });
    assert.equal(plan.chainConnector.metadata?.["mux.keepaliveInterval"], undefined);
  }
});
