import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_FORWARD_PROTOCOL_SETTINGS,
  FORWARD_TYPES,
  TUNNEL_PROTOCOLS,
  formatTunnelProtocolShort,
  isForwardProtocolEnabled,
  normalizeForwardProtocolSettings,
  normalizeForwardRuleProtocol,
} from "./forwardTypes";

test("exposes the 5 lightweight forward types and GOST + Realm tunnel protocols", () => {
  assert.deepEqual([...FORWARD_TYPES], ["iptables", "nftables", "realm", "socat", "gost"]);
  assert.deepEqual([...TUNNEL_PROTOCOLS], ["tls", "wss", "tcp", "mtls", "mwss", "mtcp", "realm_tls", "realm_wss", "realm_ws", "realm_tcp"]);
  assert.equal(formatTunnelProtocolShort("tls"), "TLS");
  assert.equal(formatTunnelProtocolShort("wss"), "WSS");
  assert.equal(formatTunnelProtocolShort("mtls"), "MTLS");
  assert.equal(formatTunnelProtocolShort("realm_tls"), "TLS");
  assert.equal(formatTunnelProtocolShort("realm_wss"), "WSS");
  assert.equal(formatTunnelProtocolShort("realm_ws"), "WS");
  assert.equal(formatTunnelProtocolShort("realm_tcp"), "TCP");
});

test("normalizes forward protocol settings and ignores removed legacy engines", () => {
  const normalized = normalizeForwardProtocolSettings({
    iptables: false,
    tls: "false",
    wss: "true",
    nginx: true,
    justforward: true,
    nginx_stream: true,
  });
  assert.equal(normalized.iptables, false);
  assert.equal(normalized.tls, false);
  assert.equal(normalized.wss, true);
  assert.equal(normalized.gost, true);
  assert.equal("nginx" in normalized, false);
  assert.equal("justforward" in normalized, false);
  assert.equal("nginx_stream" in normalized, false);
  assert.equal(isForwardProtocolEnabled(normalized, "tls"), false);
  assert.equal(isForwardProtocolEnabled(DEFAULT_FORWARD_PROTOCOL_SETTINGS, "mtcp"), true);
});

test("normalizes forward rule L4 protocol values", () => {
  assert.equal(normalizeForwardRuleProtocol("TCP+UDP"), "both");
  assert.equal(normalizeForwardRuleProtocol("udp"), "udp");
  assert.equal(normalizeForwardRuleProtocol("invalid"), "tcp");
});
