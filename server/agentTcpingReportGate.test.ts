import assert from "node:assert/strict";
import test from "node:test";
import { AgentTcpingReportGate } from "./agentTcpingReportGate";

function input(overrides: Record<string, unknown> = {}) {
  return {
    hostId: 7,
    results: [],
    tunnels: [],
    forwardGroups: [],
    services: [],
    ...overrides,
  } as any;
}

function tunnelHop(hopIndex: number, isTimeout = false) {
  return {
    tunnelId: 11,
    topologyKey: "topology-a",
    probeKey: `tunnel-11-hop-${hopIndex}`,
    hopIndex,
    hopCount: 2,
    latencyMs: isTimeout ? 0 : 10 + hopIndex,
    isTimeout,
  };
}

test("TCPing gate reports complete topologies on failure and recovery transitions", () => {
  const gate = new AgentTcpingReportGate();
  const now = Date.parse("2026-07-24T10:00:00Z");
  const healthy = [tunnelHop(0), tunnelHop(1)];
  const first = gate.plan(input({ tunnels: healthy }), now);
  assert.equal(first.tunnels.length, 2);
  first.commit();

  assert.equal(gate.plan(input({ tunnels: healthy }), now + 29_000).tunnels.length, 0);
  const refresh = gate.plan(input({ tunnels: healthy }), now + 60_000);
  assert.equal(refresh.tunnels.length, 2);
  refresh.commit();

  const failure = gate.plan(input({ tunnels: [tunnelHop(0), tunnelHop(1, true)] }), now + 61_000);
  assert.equal(failure.tunnels.length, 2);
  failure.commit();

  const recovery = gate.plan(input({ tunnels: healthy }), now + 62_000);
  assert.equal(recovery.tunnels.length, 2);
});

test("tunnel refreshes survive forced-report phase shifts and delayed delivery", () => {
  const gate = new AgentTcpingReportGate();
  const now = Date.parse("2026-10-22T00:00:00Z");
  const tunnels = [tunnelHop(0), tunnelHop(1)];
  gate.plan(input({ tunnels }), now).commit();
  gate.plan(input({ tunnels, force: true }), now + 1_000).commit();
  // A five-minute second gate would swallow the next Agent snapshot.
  for (const offset of [60_000, 125_000, 181_000, 245_000, 365_000]) {
    const plan = gate.plan(input({ tunnels }), now + offset);
    assert.equal(plan.tunnels.length, 2);
    plan.commit();
  }
});

test("TCPing gate retries uncommitted work and emits five minute snapshots", () => {
  const gate = new AgentTcpingReportGate();
  const now = Date.parse("2026-07-24T10:00:00Z");
  const report = { ruleId: 21, latencyMs: 12, isTimeout: false, probeKey: "rule-21" };

  assert.equal(gate.plan(input({ results: [report] }), now).results.length, 1);
  const retry = gate.plan(input({ results: [report] }), now + 1_000);
  assert.equal(retry.results.length, 1);
  retry.commit();

  assert.equal(gate.plan(input({ results: [report] }), now + 4 * 60_000).results.length, 0);
  const snapshot = gate.plan(input({ results: [{ ...report, latencyMs: 99 }] }), now + 5 * 60_000 + 1_000);
  assert.equal(snapshot.results.length, 1, "latency-only changes remain quiet until the snapshot");
  assert.deepEqual([...snapshot.transitionRuleIds], [], "a stable snapshot must not retrigger failover");
});

test("TCPing gate forwards packet-loss changes while a probe remains reachable", () => {
  const gate = new AgentTcpingReportGate();
  const now = Date.parse("2026-07-24T10:00:00Z");
  const partial = { ruleId: 22, latencyMs: 14, isTimeout: false, probeCount: 5, probeSuccesses: 4, probeKey: "rule-22" };
  const first = gate.plan(input({ results: [partial] }), now);
  assert.equal(first.results.length, 1);
  first.commit();

  const recovered = gate.plan(input({
    results: [{ ...partial, probeSuccesses: 5 }],
  }), now + 1_000);
  assert.equal(recovered.results.length, 1, "packet-loss changes must not wait for the five-minute snapshot");
});

test("TCPing gate marks rule failure and recovery as failover transitions", () => {
  const gate = new AgentTcpingReportGate();
  const now = Date.parse("2026-07-24T10:00:00Z");
  const healthy = { ruleId: 31, latencyMs: 8, isTimeout: false };
  const first = gate.plan(input({ results: [healthy] }), now);
  assert.deepEqual([...first.transitionRuleIds], [31]);
  first.commit();

  const failure = gate.plan(input({ results: [{ ...healthy, latencyMs: null, isTimeout: true }] }), now + 1_000);
  assert.deepEqual([...failure.transitionRuleIds], [31]);
  failure.commit();

  const recovery = gate.plan(input({ results: [healthy] }), now + 2_000);
  assert.deepEqual([...recovery.transitionRuleIds], [31]);
});

test("TCPing gate always preserves configured service history and forced reports", () => {
  const gate = new AgentTcpingReportGate();
  const now = Date.parse("2026-07-24T10:00:00Z");
  const reports = {
    results: [{ ruleId: 41, latencyMs: 4, isTimeout: false }],
    services: [{ serviceId: 51, latencyMs: 5, isTimeout: false }],
  };
  const first = gate.plan(input(reports), now);
  first.commit();

  const stable = gate.plan(input(reports), now + 1_000);
  assert.equal(stable.results.length, 0);
  assert.equal(stable.services.length, 1);

  const forced = gate.plan(input({ ...reports, force: true }), now + 2_000);
  assert.equal(forced.results.length, 1);
  assert.deepEqual([...forced.transitionRuleIds], [41]);
});

test("TCPing gate accepts Agent health transitions and one-minute health snapshots", () => {
  const gate = new AgentTcpingReportGate();
  const now = Date.parse("2026-07-28T12:00:00Z");
  const report = {
    groupId: 8,
    memberId: 81,
    probeType: "entry",
    topologyKey: "group-health-8-81",
    isTimeout: false,
    healthStatus: "healthy" as const,
  };
  gate.plan(input({ forwardGroups: [report] }), now).commit();
  assert.equal(gate.plan(input({ forwardGroups: [report] }), now + 59_000).forwardGroups.length, 0);
  assert.equal(gate.plan(input({ forwardGroups: [report] }), now + 60_000).forwardGroups.length, 1);

  const transition = gate.plan(input({
    forwardGroups: [{ ...report, isTimeout: true, healthStatus: "unhealthy" as const }],
  }), now + 61_000);
  assert.equal(transition.forwardGroups.length, 1);
});

test("TCPing gate partial commit only records validated reports and clear() drops state", () => {
  const gate = new AgentTcpingReportGate();
  const now = Date.parse("2026-07-28T13:00:00Z");
  const validTunnel = { tunnelId: 11, seriesKey: "primary", topologyKey: "topo-valid", isTimeout: false };
  const forgedTunnel = { tunnelId: 99, seriesKey: "primary", topologyKey: "topo-forged", isTimeout: false };
  const plan = gate.plan(input({ tunnels: [validTunnel, forgedTunnel] }), now);
  assert.equal(plan.tunnels.length, 2);
  // Commit only the validated report; the forged one must not poison throttle state
  plan.commit(new Set([validTunnel]));

  const next = gate.plan(input({ tunnels: [validTunnel, forgedTunnel] }), now + 5_000);
  assert.deepEqual(next.tunnels.map((r) => r.tunnelId), [99]);
  gate.clear();
  assert.equal(gate.plan(input({ tunnels: [validTunnel] }), now + 6_000).tunnels.length, 1);
});

test("TCPing gate immediately passes downward spike recovery from >=100ms while keeping 10ms -> 99ms throttled", () => {
  const gate = new AgentTcpingReportGate();
  const now = Date.parse("2026-07-28T14:00:00Z");

  // 260ms spike committed, then drops >=2x to 8ms -> bypasses steady window immediately without triggering failover.
  const spikedRule = { ruleId: 61, latencyMs: 260, isTimeout: false, probeKey: "rule-61" };
  const first = gate.plan(input({ results: [spikedRule] }), now);
  assert.equal(first.results.length, 1);
  first.commit();

  const modest = gate.plan(input({ results: [{ ...spikedRule, latencyMs: 200 }] }), now + 5_000);
  assert.equal(modest.results.length, 0, "drops smaller than 2x must stay throttled");

  const recovered = gate.plan(input({ results: [{ ...spikedRule, latencyMs: 8 }] }), now + 10_000);
  assert.equal(recovered.results.length, 1, "260ms -> 8ms recovery must bypass steady window immediately");
  assert.deepEqual([...recovered.transitionRuleIds], [], "healthy latency recovery must not retrigger failover");
  recovered.commit();

  // Subsequent low-latency steady probes stay throttled.
  assert.equal(gate.plan(input({ results: [{ ...spikedRule, latencyMs: 7 }] }), now + 15_000).results.length, 0);

  // 10ms -> 99ms stays throttled.
  const lowRule = { ruleId: 62, latencyMs: 10, isTimeout: false, probeKey: "rule-62" };
  gate.plan(input({ results: [lowRule] }), now).commit();
  assert.equal(
    gate.plan(input({ results: [{ ...lowRule, latencyMs: 99 }] }), now + 15_000).results.length,
    0,
    "10ms -> 99ms fluctuation must stay throttled",
  );

  // Tunnel 240ms -> 6ms recovers immediately within the 30s steady window.
  const tunnelSpike = { ...tunnelHop(0), latencyMs: 240 };
  gate.plan(input({ tunnels: [tunnelSpike] }), now).commit();
  const tunnelRecovered = gate.plan(input({ tunnels: [{ ...tunnelHop(0), latencyMs: 6 }] }), now + 5_000);
  assert.equal(tunnelRecovered.tunnels.length, 1);
});

test("TCPing gate enforces strengthened downward spike-recovery thresholds without triggering failover", () => {
  const now = Date.parse("2026-07-28T15:00:00Z");
  const cases = [
    { name: "DC sub-100ms spike 85ms -> 5ms bypasses", prevMs: 85, nextMs: 5, expectPass: true },
    { name: "3-digit to 2-digit recovery 145ms -> 65ms bypasses", prevMs: 145, nextMs: 65, expectPass: true },
    { name: "3-digit to 2-digit non-halving 145ms -> 80ms bypasses", prevMs: 145, nextMs: 80, expectPass: true },
    { name: "upward 10ms -> 99ms stays throttled", prevMs: 10, nextMs: 99, expectPass: false },
    { name: "upward 6ms -> 55ms stays throttled", prevMs: 6, nextMs: 55, expectPass: false },
    { name: "minor drop 55ms -> 40ms stays throttled", prevMs: 55, nextMs: 40, expectPass: false },
    { name: "minor drop 110ms -> 85ms stays throttled", prevMs: 110, nextMs: 85, expectPass: false },
    { name: "odd halving boundary 71ms -> 35ms bypasses", prevMs: 71, nextMs: 35, expectPass: true },
    { name: "odd halving boundary 71ms -> 36ms stays throttled", prevMs: 71, nextMs: 36, expectPass: false },
    { name: "odd floor boundary 71ms -> 35.5ms stays throttled", prevMs: 71, nextMs: 35.5, expectPass: false },
    { name: "exact halving boundary 70ms -> 35ms bypasses", prevMs: 70, nextMs: 35, expectPass: true },
  ];

  cases.forEach((tc, index) => {
    const gate = new AgentTcpingReportGate();
    const ruleId = 200 + index;
    const base = { ruleId, latencyMs: tc.prevMs, isTimeout: false, probeKey: `rule-${ruleId}` };
    const first = gate.plan(input({ results: [base] }), now);
    assert.equal(first.results.length, 1, `${tc.name}: initial report must pass`);
    first.commit();

    const next = gate.plan(input({ results: [{ ...base, latencyMs: tc.nextMs }] }), now + 10_000);
    assert.equal(
      next.results.length,
      tc.expectPass ? 1 : 0,
      `${tc.name}: expected ${tc.expectPass ? "bypass" : "throttled"} for ${tc.prevMs}ms -> ${tc.nextMs}ms`,
    );
    assert.deepEqual(
      [...next.transitionRuleIds],
      [],
      `${tc.name}: healthy latency change must never trigger failover transition`,
    );
  });
});
