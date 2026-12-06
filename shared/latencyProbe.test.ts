import assert from "node:assert/strict";
import test from "node:test";
import {
  isRuleLatencyReportMethodCompatible,
  linkProbeMethodForProtocol,
  normalizeRuleLatencyProbeMethod,
  ruleLatencyProbeMethodForProtocol,
} from "./latencyProbe";
import {
  combineAgentProbeCounts,
  isSelfTestMeta,
  normalizeAgentProbeCounts,
} from "./agentDtos";
import {
  buildRuleAgentSelfTestPayload,
  buildMetaAgentSelfTestPayload,
  buildTunnelAgentSelfTestPayload,
  claimPendingSelfTestsForAgent,
} from "../server/agentRouteUtils";
import { clearForwardGroupAutoHopLatencyState, recordForwardGroupAutoHopLatency } from "../server/forwardGroupAutoLatencyState";
import { clearTunnelMultiEntryLatencyState, recordTunnelMultiEntryLatency } from "../server/tunnelMultiEntryLatencyState";
import { completeIperf3AgentTask, enqueueIperf3AgentTask, getIperf3Status } from "../server/iperf3AgentTasks";

test("all rules use ICMP link ping instead of TCPing", () => {
  assert.equal(linkProbeMethodForProtocol("udp"), "ping");
  assert.equal(linkProbeMethodForProtocol("tcp"), "ping");
  assert.equal(linkProbeMethodForProtocol("both"), "ping");
  assert.equal(ruleLatencyProbeMethodForProtocol("udp"), "ping");
  assert.equal(ruleLatencyProbeMethodForProtocol("tcp"), "ping");
  assert.equal(ruleLatencyProbeMethodForProtocol("both"), "ping");
  assert.equal(normalizeRuleLatencyProbeMethod("ping"), "ping");
  assert.equal(normalizeRuleLatencyProbeMethod("tcp"), "tcping");
  assert.equal(normalizeRuleLatencyProbeMethod("tcping"), "tcping");
  assert.equal(normalizeRuleLatencyProbeMethod(undefined), "ping");
});

test("UDP rules reject legacy or TCPing reports while TCP rules accept ping and rolling-upgrade legacy reports", () => {
  assert.equal(isRuleLatencyReportMethodCompatible("udp", "ping"), true);
  assert.equal(isRuleLatencyReportMethodCompatible("udp", "tcping"), false);
  assert.equal(isRuleLatencyReportMethodCompatible("udp", undefined), false);
  assert.equal(isRuleLatencyReportMethodCompatible("tcp", "ping"), true);
  assert.equal(isRuleLatencyReportMethodCompatible("tcp", "tcping"), true);
  assert.equal(isRuleLatencyReportMethodCompatible("tcp", undefined), true);
});

test("direct Realm UDP and entry-group self-tests dispatch ICMP while preserving UDP protocol tag", () => {
  const udpRule = { id: 1, hostId: 1, forwardType: "realm", protocol: "udp", sourcePort: 10002, targetIp: "hy2.example.test", targetPort: 30817 };
  const udpPayload = buildRuleAgentSelfTestPayload({ id: 20, ruleId: 1 }, udpRule);
  assert.equal(udpPayload.method, "ping");
  assert.equal(udpPayload.protocol, "udp");
  const tcpRule = { ...udpRule, id: 2, protocol: "tcp" };
  const tcpPayload = buildRuleAgentSelfTestPayload({ id: 22, ruleId: 2 }, tcpRule);
  assert.equal(tcpPayload.method, "ping");
  assert.equal(tcpPayload.protocol, "ping");
  const entry = buildMetaAgentSelfTestPayload({ id: 21, ruleId: 1 }, {
    kind: "forward-group", groupId: 2, memberId: 3, runtimeRuleId: 4,
    forwardType: "realm", sourcePort: 10002, targetIp: udpRule.targetIp, targetPort: udpRule.targetPort, method: "ping",
  });
  assert.ok(entry && "method" in entry);
  assert.equal(entry.method, "ping");
  assert.equal(entry?.protocol, "ping");
});

test("tunnel self-test meta validates known kinds and respects method override", () => {
  assert.equal(isSelfTestMeta({ kind: "tunnel", tunnelId: 5, method: "ping" }), true);
  assert.equal(isSelfTestMeta({ kind: "tunnel-hop", tunnelId: 5, method: "tcp" }), true);
  assert.equal(isSelfTestMeta({ kind: "tunnel-hop-summary", tunnelId: 5 }), false);
  const forwardPayload = buildTunnelAgentSelfTestPayload({ id: 30 }, {
    kind: "tunnel", tunnelId: 5, targetIp: "198.51.100.2", targetPort: 443,
  });
  assert.equal(forwardPayload?.method, "ping");
  assert.equal(forwardPayload?.protocol, "ping");
  const reversePayload = buildTunnelAgentSelfTestPayload({ id: 31 }, {
    kind: "tunnel-hop", tunnelId: 6, targetIp: "127.0.0.1", targetPort: 8443, method: "tcp",
  });
  assert.equal(reversePayload?.method, "tcp");
  assert.equal(reversePayload?.protocol, "tcp");
});

test("claimPendingSelfTestsForAgent does not claim orphaned tests for deleted rules", async () => {
  const claimed: number[] = [];
  const dispatched = await claimPendingSelfTestsForAgent({
    pendingTests: [
      { id: 1, ruleId: 999, requestMessage: null, message: null },
      { id: 2, ruleId: 10, requestMessage: null, message: null },
    ],
    markRunning: async (testId) => {
      claimed.push(testId);
      return true;
    },
    resolveRule: async (ruleId) => ruleId === 10
      ? { id: 10, forwardType: "gost", protocol: "tcp", sourcePort: 1000, targetIp: "198.51.100.1", targetPort: 443 }
      : null,
  });
  assert.deepEqual(claimed, [2]);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].testId, 2);
});

test("probe count normalization and combination preserve exact ratios without float truncation", () => {
  assert.deepEqual(normalizeAgentProbeCounts({ isTimeout: false }), {
    probeCount: 1,
    probeSuccesses: 1,
  });
  assert.deepEqual(normalizeAgentProbeCounts({
    isTimeout: false,
    probeCount: 5,
    probeSuccesses: 0,
  }, { legacyZeroAsSuccess: false }), {
    probeCount: 5,
    probeSuccesses: 0,
  });
  assert.deepEqual(normalizeAgentProbeCounts({
    isTimeout: false,
    probeCount: 5,
    probeSuccesses: 0,
  }), {
    probeCount: 5,
    probeSuccesses: 5,
  });
  assert.deepEqual(combineAgentProbeCounts([
    { probeCount: 100, probeSuccesses: 29, isTimeout: false },
    { probeCount: 100, probeSuccesses: 100, isTimeout: false },
  ]), {
    probeCount: 100,
    probeSuccesses: 29,
  });
  assert.equal(recordForwardGroupAutoHopLatency({
    groupId: 99001, hopIndex: 0, hopCount: 2, latencyMs: 10, isTimeout: false,
    probeCount: 100, probeSuccesses: 29, generation: "fp-test",
  }), null);
  assert.deepEqual(recordForwardGroupAutoHopLatency({
    groupId: 99001, hopIndex: 1, hopCount: 2, latencyMs: 12, isTimeout: false,
    probeCount: 100, probeSuccesses: 100, generation: "fp-test",
  }), {
    success: true,
    latencyMs: 22,
    probeCount: 100,
    probeSuccesses: 29,
  });
  clearForwardGroupAutoHopLatencyState(99001);
  assert.equal(recordForwardGroupAutoHopLatency({
    groupId: 99001, hopIndex: 1, hopCount: 2, latencyMs: 12, isTimeout: false,
    probeCount: 100, probeSuccesses: 100, generation: "fp-test",
  }), null);
  clearForwardGroupAutoHopLatencyState(99001);
});

test("multi-entry tunnel latency treats null latency as timeout with zero probe successes", () => {
  const tunnelId = 99002;
  clearTunnelMultiEntryLatencyState(tunnelId);
  assert.equal(recordTunnelMultiEntryLatency({
    tunnelId, sourceHostId: 11, expectedEntryHostIds: [11, 12],
    hopIndex: 0, hopCount: 1, latencyMs: null, isTimeout: false, generation: "g1",
  }), null);
  const aggregate = recordTunnelMultiEntryLatency({
    tunnelId, sourceHostId: 12, expectedEntryHostIds: [11, 12],
    hopIndex: 0, hopCount: 1, latencyMs: null, isTimeout: false, generation: "g1",
  });
  assert.equal(aggregate?.success, false);
  assert.equal(aggregate?.details.every((detail) => detail.isTimeout && detail.probeSuccesses === undefined), true);
  clearTunnelMultiEntryLatencyState(tunnelId);
});

test("stale iperf3 completion for an older taskId does not overwrite the active task", () => {
  const hostId = 998_765;
  const first = enqueueIperf3AgentTask(hostId, { op: "start", port: 5201 }, 60_000);
  assert.equal(completeIperf3AgentTask(hostId, {
    taskId: "stale-other-task", op: "start", port: 5201, status: "error", output: "stale",
  }), false);
  assert.equal(getIperf3Status(hostId).state, "queued");
  assert.equal(completeIperf3AgentTask(hostId, {
    taskId: first.task.taskId, op: "start", port: 5201, status: "stopped", output: "done",
  }), true);
  assert.equal(getIperf3Status(hostId).state, "stopped");
});
