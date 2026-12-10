package main

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestTCPingCounterPreservesSuppressedSuccessesAndHealth(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Now()
	sent := 0
	var last map[string]any
	for i := 0; i < 1000; i++ {
		report := tcpingGateResult(1, i == 150, 8)
		report["probeCount"] = 3
		report["probeSuccesses"] = 3
		if i == 150 {
			report["probeSuccesses"] = 0
		}
		plan := gate.plan([]map[string]any{report}, nil, nil, i == 999, now.Add(time.Duration(i)*time.Second))
		if _, changed := report["probeCounterEpoch"]; changed {
			t.Fatal("must not mutate current health report")
		}
		if len(plan.results) > 0 {
			sent++
			last = plan.results[0]
			if tcpingReportInt(last, "probeCount") != 3 {
				t.Fatal("must preserve current batch for health decisions")
			}
			if (i == 150) != tcpingReportStatus(last) {
				t.Fatal("health status changed")
			}
			gate.commit(plan)
			gate.commit(plan) // An acknowledgement is not another probe.
		} else if i == 150 || i == 151 {
			t.Fatal("failure/recovery must be immediate")
		}
	}
	if sent >= 10 {
		t.Fatalf("steady report throttling lost: %d reports", sent)
	}
	if tcpingReportInt(last, "probeTotalCount") != 3000 || tcpingReportInt(last, "probeTotalSuccesses") != 2997 {
		t.Fatalf("suppressed probes lost or counted twice: %+v", last)
	}
}

func TestTCPingCountersSeparateEpochsAndBoundMemory(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Now()
	report := tcpingGateResult(1, false, 8)
	first := gate.plan([]map[string]any{report}, nil, nil, true, now).results[0]
	second := gate.plan([]map[string]any{report}, nil, nil, true, now.Add(time.Second)).results[0]
	if tcpingReportInt(second, "probeTotalCount") != 2 || first["probeCounterEpoch"] != second["probeCounterEpoch"] {
		t.Fatal("unacknowledged POST must keep monotonic counters")
	}
	restarted := newTCPingReportGate().plan([]map[string]any{report}, nil, nil, true, now).results[0]
	if restarted["probeCounterEpoch"] == first["probeCounterEpoch"] {
		t.Fatal("restart must rotate epoch")
	}
	report["topologyKey"] = "new-topology"
	changed := gate.plan([]map[string]any{report}, nil, nil, true, now.Add(2*time.Second)).results[0]
	if changed["probeCounterEpoch"] == first["probeCounterEpoch"] {
		t.Fatal("topology change must rotate counter stream")
	}
	expired := gate.plan([]map[string]any{report}, nil, nil, true, now.Add(tcpingReportStateTTL+3*time.Second)).results[0]
	if expired["probeCounterEpoch"] == changed["probeCounterEpoch"] {
		t.Fatal("TTL reset must use a new epoch")
	}
	for _, element := range gate.counters {
		element.Value.(*tcpingProbeCounter).count = tcpingCounterMax
	}
	rolled := gate.plan([]map[string]any{report}, nil, nil, true, now.Add(tcpingReportStateTTL+4*time.Second)).results[0]
	if rolled["probeCounterEpoch"] == expired["probeCounterEpoch"] || tcpingReportInt(rolled, "probeTotalCount") != 1 {
		t.Fatal("counter overflow must rotate epoch")
	}
	gate = newTCPingReportGate()
	for i := 0; i <= tcpingCounterCapacity; i++ {
		item := map[string]any{"ruleId": i + 1, "probeKey": fmt.Sprint(i), "isTimeout": false}
		gate.countReports("rule", []map[string]any{item}, now)
	}
	if len(gate.counters) != tcpingCounterCapacity || gate.counterOrder.Len() != tcpingCounterCapacity {
		t.Fatal("counter cache must be bounded")
	}
	gate.plan(nil, nil, nil, false, now.Add(tcpingReportStateTTL+time.Second))
	if len(gate.counters) != 0 || gate.counterOrder.Len() != 0 {
		t.Fatal("expired counters must be reclaimed")
	}
}

func TestTCPingCountersConcurrentCollections(t *testing.T) {
	gate := newTCPingReportGate()
	var workers sync.WaitGroup
	for i := 0; i < 100; i++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			plan := gate.plan([]map[string]any{tcpingGateResult(1, false, 8)}, nil, nil, true, time.Now())
			gate.commit(plan)
		}()
	}
	workers.Wait()
	last := gate.plan([]map[string]any{tcpingGateResult(1, false, 8)}, nil, nil, true, time.Now()).results[0]
	if tcpingReportInt(last, "probeTotalCount") != 101 {
		t.Fatalf("lost concurrent probes: %+v", last)
	}
}

func TestTCPingCountersDoNotCountSyntheticSelfHops(t *testing.T) {
	gate := newTCPingReportGate()
	report := tcpingGateHop("group", 3, 0, "group-self", false)
	report["method"] = "self"
	plan := gate.plan(nil, nil, []map[string]any{report}, true, time.Now())
	if len(plan.forwardGroups) != 1 {
		t.Fatal("synthetic hop must still participate in health topology")
	}
	if _, counted := plan.forwardGroups[0]["probeTotalCount"]; counted {
		t.Fatal("synthetic success must not dilute actual failure rate")
	}
}

func tcpingGateResult(id int, timeout bool, latency int) map[string]any {
	return map[string]any{
		"ruleId": id, "tunnelId": 0, "probeKey": "rule-probe", "latencyMs": latency, "isTimeout": timeout,
	}
}

func tcpingGateHop(kind string, ownerID, hop int, topology string, timeout bool) map[string]any {
	result := map[string]any{
		"probeKey":    topology + ":hop:" + string(rune('0'+hop)),
		"topologyKey": topology,
		"hopIndex":    hop,
		"hopCount":    2,
		"latencyMs":   10 + hop,
		"isTimeout":   timeout,
	}
	if kind == "tunnel" {
		result["tunnelId"] = ownerID
	} else {
		result["groupId"] = ownerID
	}
	return result
}

func TestTCPingReportGateSuppressesStableAutoProbes(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC)
	results := []map[string]any{tcpingGateResult(1, false, 10)}
	tunnels := []map[string]any{
		tcpingGateHop("tunnel", 2, 0, "tunnel-topology", false),
		tcpingGateHop("tunnel", 2, 1, "tunnel-topology", false),
	}
	groups := []map[string]any{
		tcpingGateHop("group", 3, 0, "group-topology", false),
		tcpingGateHop("group", 3, 1, "group-topology", false),
	}

	first := gate.plan(results, tunnels, groups, false, now)
	if len(first.results) != 1 || len(first.tunnels) != 2 || len(first.forwardGroups) != 2 {
		t.Fatalf("first report was not complete: %+v", first)
	}
	gate.commit(first)

	results[0]["latencyMs"] = 99
	stable := gate.plan(results, tunnels, groups, false, now.Add(59*time.Second))
	if len(stable.results) != 0 || len(stable.tunnels) != 0 || len(stable.forwardGroups) != 0 {
		t.Fatalf("stable automatic probes were not suppressed: %+v", stable)
	}
	refresh := gate.plan(results, tunnels, groups, false, now.Add(time.Minute))
	if len(refresh.tunnels) != 2 || len(refresh.results) != 0 || len(refresh.forwardGroups) != 0 {
		t.Fatalf("tunnels refresh each minute without increasing rule/group cadence: %+v", refresh)
	}
	gate.commit(refresh)
	retry := gate.plan(results, tunnels, groups, false, now.Add(2*time.Minute))
	if len(retry.tunnels) != 2 {
		t.Fatal("steady tunnel snapshots must recur, not only on the first deadline")
	}
	// A failed HTTP delivery is not committed and must remain retryable.
	if len(gate.plan(results, tunnels, groups, false, now.Add(2*time.Minute+time.Second)).tunnels) != 2 {
		t.Fatal("failed tunnel refresh must retry without another minute's delay")
	}
}

func TestTCPingReportGateSendsWholeTopologyOnFailureAndRecovery(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC)
	tunnels := []map[string]any{
		tcpingGateHop("tunnel", 2, 0, "tunnel-topology", false),
		tcpingGateHop("tunnel", 2, 1, "tunnel-topology", false),
	}
	gate.commit(gate.plan(nil, tunnels, nil, false, now))

	tunnels[1]["isTimeout"] = true
	failure := gate.plan(nil, tunnels, nil, false, now.Add(time.Second))
	if len(failure.tunnels) != 2 {
		t.Fatalf("failure transition must report the complete topology, got %d hops", len(failure.tunnels))
	}
	gate.commit(failure)

	tunnels[1]["isTimeout"] = false
	recovery := gate.plan(nil, tunnels, nil, false, now.Add(2*time.Second))
	if len(recovery.tunnels) != 2 {
		t.Fatalf("recovery transition must report the complete topology, got %d hops", len(recovery.tunnels))
	}
}

func TestTCPingReportGateSendsAgentHealthDecisionWithUnchangedRawTimeout(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Date(2026, 7, 28, 12, 0, 0, 0, time.UTC)
	report := tcpingGateHop("group", 3, 0, "group-health", true)
	report["memberId"] = 9
	report["healthStatus"] = "healthy"
	gate.commit(gate.plan(nil, nil, []map[string]any{report}, false, now))

	report["healthStatus"] = "unhealthy"
	transition := gate.plan(nil, nil, []map[string]any{report}, false, now.Add(time.Minute))
	if len(transition.forwardGroups) != 1 {
		t.Fatalf("health transition was suppressed: %+v", transition)
	}
}

func TestTCPingReportGateRetriesFailedPostsAndSendsFiveMinuteSnapshots(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC)
	results := []map[string]any{tcpingGateResult(1, false, 10)}

	failedPost := gate.plan(results, nil, nil, false, now)
	if len(failedPost.results) != 1 {
		t.Fatal("first report should be sent")
	}
	retry := gate.plan(results, nil, nil, false, now.Add(time.Second))
	if len(retry.results) != 1 {
		t.Fatal("an uncommitted report must be retried")
	}
	gate.commit(retry)

	beforeSnapshot := gate.plan(results, nil, nil, false, now.Add(4*time.Minute+59*time.Second))
	if len(beforeSnapshot.results) != 0 {
		t.Fatal("stable state should remain quiet before the snapshot deadline")
	}
	snapshot := gate.plan(results, nil, nil, false, now.Add(5*time.Minute+time.Second))
	if len(snapshot.results) != 1 {
		t.Fatal("stable state should emit a five minute snapshot")
	}
}

func TestTCPingReportGateSendsPacketLossRecoveryWithoutWaiting(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC)
	report := tcpingGateResult(7, false, 10)
	report["probeCount"] = 5
	report["probeSuccesses"] = 4
	first := gate.plan([]map[string]any{report}, nil, nil, false, now)
	if len(first.results) != 1 {
		t.Fatal("first packet-loss report should be sent")
	}
	gate.commit(first)
	report["probeSuccesses"] = 5
	recovered := gate.plan([]map[string]any{report}, nil, nil, false, now.Add(time.Second))
	if len(recovered.results) != 1 {
		t.Fatal("packet-loss recovery should not wait for the five-minute snapshot")
	}
}

func TestTCPingReportGateForceAndTunnelRulesBypassSuppression(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC)
	direct := tcpingGateResult(1, false, 10)
	tunnelRule := map[string]any{
		"ruleId": 2, "tunnelId": 9, "probeKey": "tunnel-rule", "latencyMs": 20, "isTimeout": false,
	}
	results := []map[string]any{direct, tunnelRule}
	gate.commit(gate.plan(results, nil, nil, false, now))

	stable := gate.plan(results, nil, nil, false, now.Add(time.Minute))
	if len(stable.results) != 1 || stable.results[0]["ruleId"] != 2 {
		t.Fatalf("tunnel rules must continue to reach server-side composed health evaluation: %+v", stable.results)
	}
	forced := gate.plan(results, nil, nil, true, now.Add(2*time.Minute))
	if len(forced.results) != 2 {
		t.Fatalf("force TCPing must include every rule, got %d", len(forced.results))
	}
}

func TestTCPingReportGateImmediateRecoveryFromHighLatencySpike(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC)

	// Committed 260ms spike recovers immediately to 8ms within steady window.
	spike := tcpingGateResult(11, false, 260)
	first := gate.plan([]map[string]any{spike}, nil, nil, false, now)
	if len(first.results) != 1 {
		t.Fatalf("initial spike report should be sent: %+v", first)
	}
	gate.commit(first)

	// Modest drop (<2x) stays throttled.
	modest := tcpingGateResult(11, false, 200)
	if got := gate.plan([]map[string]any{modest}, nil, nil, false, now.Add(5*time.Second)); len(got.results) != 0 {
		t.Fatalf("modest latency change should stay throttled: %+v", got)
	}

	// >=2x drop from >=100ms bypasses throttle immediately.
	recovered := tcpingGateResult(11, false, 8)
	recoveryPlan := gate.plan([]map[string]any{recovered}, nil, nil, false, now.Add(10*time.Second))
	if len(recoveryPlan.results) != 1 || tcpingReportInt(recoveryPlan.results[0], "latencyMs") != 8 {
		t.Fatalf("downward spike recovery should bypass steady window immediately: %+v", recoveryPlan)
	}
	gate.commit(recoveryPlan)

	// Once recovered below 100ms, 10ms -> 99ms (and 8ms -> 99ms) remains throttled.
	low := tcpingGateResult(12, false, 10)
	gate.commit(gate.plan([]map[string]any{low}, nil, nil, false, now))
	jitter := tcpingGateResult(12, false, 99)
	if got := gate.plan([]map[string]any{jitter}, nil, nil, false, now.Add(15*time.Second)); len(got.results) != 0 {
		t.Fatalf("10ms -> 99ms fluctuation must stay throttled: %+v", got)
	}

	// Tunnel spike recovery also passes immediately.
	tunnelSpike := []map[string]any{
		tcpingGateHop("tunnel", 22, 0, "spike-topo", false),
	}
	tunnelSpike[0]["latencyMs"] = 240
	gate.commit(gate.plan(nil, tunnelSpike, nil, false, now))
	tunnelRecovered := []map[string]any{
		tcpingGateHop("tunnel", 22, 0, "spike-topo", false),
	}
	tunnelRecovered[0]["latencyMs"] = 6
	if got := gate.plan(nil, tunnelRecovered, nil, false, now.Add(5*time.Second)); len(got.tunnels) != 1 {
		t.Fatalf("tunnel spike recovery 240ms -> 6ms should bypass steady window: %+v", got)
	}
}

func TestTCPingReportGateDownwardSpikeRecoveryThresholds(t *testing.T) {
	now := time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC)

	tests := []struct {
		name     string
		prevMs   int
		nextMs   int
		wantPass bool
	}{
		{name: "dc sub-100ms spike 85ms -> 5ms bypasses", prevMs: 85, nextMs: 5, wantPass: true},
		{name: "3-digit to 2-digit recovery 145ms -> 65ms bypasses", prevMs: 145, nextMs: 65, wantPass: true},
		{name: "3-digit to 2-digit non-halving 145ms -> 80ms bypasses", prevMs: 145, nextMs: 80, wantPass: true},
		{name: "upward 10ms -> 99ms stays throttled", prevMs: 10, nextMs: 99, wantPass: false},
		{name: "upward 6ms -> 55ms stays throttled", prevMs: 6, nextMs: 55, wantPass: false},
		{name: "minor drop 55ms -> 40ms stays throttled", prevMs: 55, nextMs: 40, wantPass: false},
		{name: "minor drop across 100ms 110ms -> 85ms stays throttled", prevMs: 110, nextMs: 85, wantPass: false},
		{name: "odd halving boundary 71ms -> 35ms bypasses", prevMs: 71, nextMs: 35, wantPass: true},
		{name: "odd halving boundary 71ms -> 36ms stays throttled", prevMs: 71, nextMs: 36, wantPass: false},
		{name: "exact halving boundary 70ms -> 35ms bypasses", prevMs: 70, nextMs: 35, wantPass: true},
	}

	for idx, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gate := newTCPingReportGate()
			ruleID := 100 + idx
			first := gate.plan([]map[string]any{tcpingGateResult(ruleID, false, tc.prevMs)}, nil, nil, false, now)
			if len(first.results) != 1 {
				t.Fatalf("initial report should be sent: %+v", first)
			}
			gate.commit(first)

			next := gate.plan([]map[string]any{tcpingGateResult(ruleID, false, tc.nextMs)}, nil, nil, false, now.Add(10*time.Second))
			gotPass := len(next.results) == 1
			if gotPass != tc.wantPass {
				t.Fatalf("%dms -> %dms pass=%v, want %v (plan=%+v)", tc.prevMs, tc.nextMs, gotPass, tc.wantPass, next)
			}
		})
	}
}

func TestTCPingReportGateCountReportsHandlesNilElement(t *testing.T) {
	gate := newTCPingReportGate()
	now := time.Date(2026, 7, 28, 12, 0, 0, 0, time.UTC)

	counted := gate.countReports("rule", []map[string]any{nil}, now)
	if len(counted) != 1 || counted[0] == nil {
		t.Fatalf("expected 1 non-nil counted report for nil input element, got %#v", counted)
	}
	if epoch, _ := counted[0]["probeCounterEpoch"].(string); epoch == "" {
		t.Fatalf("expected non-empty probeCounterEpoch, got %#v", counted[0])
	}
	if tcpingReportInt(counted[0], "probeTotalCount") != 1 || tcpingReportInt(counted[0], "probeTotalSuccesses") != 1 {
		t.Fatalf("unexpected counters for nil element: %#v", counted[0])
	}

	plan := gate.plan([]map[string]any{nil}, nil, nil, true, now.Add(time.Second))
	if len(plan.results) != 1 || tcpingReportInt(plan.results[0], "probeTotalCount") != 2 {
		t.Fatalf("expected plan with nil element to succeed and increment counter, got %#v", plan.results)
	}
}
