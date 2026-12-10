import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTunnelRuleLatencyProbe,
  canReuseRecentTunnelLatencySample,
  combineTunnelRuleLatencySample,
  parseLatencyEpochMs,
  TUNNEL_RULE_LATENCY_FRESH_MS,
  tunnelRuleLatencySampleSucceeded,
  tunnelRuleLatencyTopologyKey,
  validateTunnelRuleLatencyReport,
} from "./ruleLatency";

const rule = {
  id: 71,
  tunnelId: 8,
  targetIp: "game.example.com",
  targetPort: 443,
  protocol: "tcp",
  isEnabled: true,
  pendingDelete: false,
};
const tunnel = { id: 8, exitHostId: 22, isEnabled: true };

test("tunnel rule latency probes are created only for the canonical exit host", () => {
  assert.equal(buildTunnelRuleLatencyProbe({ hostId: 11, rule, tunnel }), null);
  assert.deepEqual(buildTunnelRuleLatencyProbe({ hostId: 22, rule, tunnel }), {
    ruleId: 71,
    tunnelId: 8,
    targetIp: "game.example.com",
    targetPort: 443,
    method: "tcping",
    probeKey: tunnelRuleLatencyTopologyKey(rule, tunnel),
    topologyKey: tunnelRuleLatencyTopologyKey(rule, tunnel),
  });
  const udpRule = { ...rule, id: 72, protocol: "udp" };
  assert.deepEqual(buildTunnelRuleLatencyProbe({ hostId: 22, rule: udpRule, tunnel }), {
    ruleId: 72,
    tunnelId: 8,
    targetIp: "game.example.com",
    targetPort: 443,
    method: "connect",
    probeKey: tunnelRuleLatencyTopologyKey(udpRule, tunnel),
    topologyKey: tunnelRuleLatencyTopologyKey(udpRule, tunnel),
  });
});

test("tunnel rule latency reports reject entry hosts and stale topology", () => {
  const topologyKey = tunnelRuleLatencyTopologyKey(rule, tunnel);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 11,
    rule,
    tunnel,
    report: { targetPort: 443, method: "tcping", topologyKey },
  }), false);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 22,
    rule,
    tunnel,
    report: { targetPort: 443, method: "tcping", topologyKey: `${topologyKey}:old` },
  }), false);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 22,
    rule,
    tunnel,
    report: { targetPort: 443, method: "ping", topologyKey },
  }), true);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 22,
    rule,
    tunnel,
    report: { targetPort: 443, method: "tcping", topologyKey },
  }), true);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 22,
    rule,
    tunnel,
    report: { targetPort: 443, method: "connect", topologyKey },
  }), true);
  const udpRule = { ...rule, id: 72, protocol: "udp" };
  const udpTopologyKey = tunnelRuleLatencyTopologyKey(udpRule, tunnel);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 22,
    rule: udpRule,
    tunnel,
    report: { targetPort: 443, method: "connect", topologyKey: udpTopologyKey },
  }), true);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 22,
    rule: udpRule,
    tunnel,
    report: { targetPort: 443, method: "ping", topologyKey: udpTopologyKey },
  }), true);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 22,
    rule: udpRule,
    tunnel,
    report: { targetPort: 443, method: "tcping", topologyKey: udpTopologyKey },
  }), false);
});

test("tunnel rule latency is the fresh tunnel path plus exit-to-target latency", () => {
  const nowMs = Date.parse("2026-07-20T10:00:00Z");
  assert.deepEqual(combineTunnelRuleLatencySample({
    targetLatencyMs: 131,
    targetIsTimeout: false,
    tunnelLatencyMs: 6,
    tunnelIsTimeout: false,
    tunnelRecordedAt: new Date(nowMs - 1000),
    nowMs,
  }), { latencyMs: 137, isTimeout: false });
  assert.equal(combineTunnelRuleLatencySample({
    targetLatencyMs: 131,
    targetIsTimeout: false,
    tunnelLatencyMs: 6,
    tunnelIsTimeout: false,
    tunnelRecordedAt: new Date(nowMs - 6 * 60 * 1000),
    nowMs,
  }), null);
  assert.deepEqual(combineTunnelRuleLatencySample({
    targetLatencyMs: 131,
    targetIsTimeout: false,
    tunnelLatencyMs: null,
    tunnelIsTimeout: true,
    tunnelRecordedAt: new Date(nowMs - 1000),
    nowMs,
  }), { latencyMs: null, isTimeout: true });
  assert.deepEqual(combineTunnelRuleLatencySample({
    targetLatencyMs: null,
    targetIsTimeout: true,
    nowMs,
  }), { latencyMs: null, isTimeout: true });
});

test("a tunnel rule cannot succeed from the target segment alone", () => {
  assert.equal(tunnelRuleLatencySampleSucceeded(true, null), false);
  assert.equal(tunnelRuleLatencySampleSucceeded(true, { latencyMs: null, isTimeout: true }), false);
  assert.equal(tunnelRuleLatencySampleSucceeded(true, { latencyMs: null, isTimeout: false }), false);
  assert.equal(tunnelRuleLatencySampleSucceeded(false, { latencyMs: 47, isTimeout: false }), false);
  assert.equal(tunnelRuleLatencySampleSucceeded(true, { latencyMs: 47, isTimeout: false }), true);
});

test("missing latency values cannot become a synthetic zero-millisecond path", () => {
  const recordedAt = new Date();
  assert.deepEqual(combineTunnelRuleLatencySample({
    targetLatencyMs: null,
    targetIsTimeout: false,
    tunnelLatencyMs: 12,
    tunnelRecordedAt: recordedAt,
  }), { latencyMs: null, isTimeout: true });
  assert.equal(combineTunnelRuleLatencySample({
    targetLatencyMs: 15,
    targetIsTimeout: false,
    tunnelLatencyMs: null,
    tunnelRecordedAt: recordedAt,
  }), null);
});

test("a recent successful tunnel sample can be reused while a refresh is still pending", () => {
  const nowMs = Date.parse("2026-07-20T10:00:00Z");
  const recordedAt = new Date(nowMs - 2_000);
  assert.equal(canReuseRecentTunnelLatencySample({
    sample: { latencyMs: 8, isTimeout: false, recordedAt },
    tunnel: {
      lastTestStatus: "success",
      lastTestAt: recordedAt,
      updatedAt: recordedAt,
    },
    nowMs,
  }), true);
});

test("recent tunnel sample reuse fails closed for stale, failed, or changed tunnels", () => {
  const nowMs = Date.parse("2026-07-20T10:00:00Z");
  const recordedAt = new Date(nowMs - 2_000);
  const base = {
    sample: { latencyMs: 8, isTimeout: false, recordedAt },
    tunnel: { lastTestStatus: "success", lastTestAt: recordedAt, updatedAt: recordedAt },
    nowMs,
  };
  assert.equal(canReuseRecentTunnelLatencySample({
    ...base,
    sample: { ...base.sample, recordedAt: new Date(nowMs - TUNNEL_RULE_LATENCY_FRESH_MS - 1) },
  }), false);
  assert.equal(canReuseRecentTunnelLatencySample({
    ...base,
    tunnel: { ...base.tunnel, lastTestStatus: "failed" },
  }), false);
  assert.equal(canReuseRecentTunnelLatencySample({
    ...base,
    tunnel: { ...base.tunnel, updatedAt: new Date(nowMs) },
  }), false);
});

test("multi-exit tunnel rule probes accept elected secondary exit hosts and carry forwardGroupHealth", () => {
  const health = { groupId: 7, memberId: 71, failoverSeconds: 30, recoverSeconds: 90 };
  const probe = buildTunnelRuleLatencyProbe({
    hostId: 33,
    rule,
    tunnel,
    allowedExitHostIds: [22, 33],
    forwardGroupHealth: health,
  });
  assert.ok(probe, "elected secondary exit host 33 must build a probe");
  assert.deepEqual(probe.forwardGroupHealth, health);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 33,
    rule,
    tunnel,
    allowedExitHostIds: [22, 33],
    report: { targetPort: 443, method: "tcping", topologyKey: probe.topologyKey },
  }), true);
  assert.equal(validateTunnelRuleLatencyReport({
    hostId: 33,
    rule,
    tunnel,
    allowedExitHostIds: [22],
    report: { targetPort: 443, method: "tcping", topologyKey: probe.topologyKey },
  }), false);
});

test("parseLatencyEpochMs rejects zero and negative numeric timestamps instead of falling through to Date.parse", () => {
  for (const invalid of [0, -1, -2026, "0", "-1", "-2026", "  ", "", null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(parseLatencyEpochMs(invalid), 0, `expected 0 for ${JSON.stringify(invalid)}`);
  }
  assert.equal(parseLatencyEpochMs(1_700_000_000), 1_700_000_000_000);
  assert.equal(parseLatencyEpochMs("1700000000"), 1_700_000_000_000);
  assert.equal(parseLatencyEpochMs("2026-07-20T10:00:00Z"), Date.parse("2026-07-20T10:00:00Z"));
  const nowMs = Date.parse("2026-07-20T10:00:00Z");
  assert.equal(combineTunnelRuleLatencySample({
    targetLatencyMs: 25,
    targetIsTimeout: false,
    tunnelLatencyMs: 10,
    tunnelIsTimeout: false,
    tunnelRecordedAt: "0",
    nowMs,
  }), null);
  assert.equal(canReuseRecentTunnelLatencySample({
    sample: { latencyMs: 12, isTimeout: false, recordedAt: new Date(nowMs - 2_000) },
    tunnel: { lastTestStatus: "success", updatedAt: "-2026", lastTestAt: 0 },
    nowMs,
  }), true);
});
