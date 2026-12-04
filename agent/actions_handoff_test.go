package main

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRuleActionNeedsPreRuntimeHandoff(t *testing.T) {
	desired := action{Op: "apply", RuleID: 8, TunnelID: 20, ForwardType: "gost-tunnel", Protocol: "both", SourcePort: 12000}
	if ruleActionNeedsPreRuntimeHandoff(desired, 8, "gost-tunnel", 20, "both", true) {
		t.Fatal("matching local runtime must not be cleaned before shared runtime sync")
	}
	if !ruleActionNeedsPreRuntimeHandoff(desired, 8, "iptables", 0, "both", true) {
		t.Fatal("forward type transition must clean the old listener before shared runtime sync")
	}
	if !ruleActionNeedsPreRuntimeHandoff(desired, 8, "gost-tunnel", 19, "both", true) {
		t.Fatal("tunnel transition on the same port must perform a runtime handoff")
	}
	if !ruleActionNeedsPreRuntimeHandoff(desired, 8, "gost-tunnel", 20, "tcp", true) {
		t.Fatal("protocol transition on the same port must perform a runtime handoff")
	}
}

func TestActionIngressAcceptsIndependentActionsConcurrently(t *testing.T) {
	buffer := actionIngressBuffer{byKey: map[string]*actionIngressItem{}}
	const workers = 32
	const perWorker = 64
	var group sync.WaitGroup
	for worker := 0; worker < workers; worker++ {
		group.Add(1)
		go func(worker int) {
			defer group.Done()
			for index := 0; index < perWorker; index++ {
				id := worker*perWorker + index + 1
				buffer.push(actionJob{action: action{Op: "apply", RuleID: id, SourcePort: 10000 + id, Protocol: "tcp", ForwardType: "gost", IssuedAt: int64(id)}})
			}
		}(worker)
	}
	group.Wait()
	if got, want := buffer.len(), workers*perWorker; got != want {
		t.Fatalf("concurrent ingress count=%d want=%d", got, want)
	}
	seen := map[string]bool{}
	for {
		job, ok := buffer.pop()
		if !ok {
			break
		}
		key := fmt.Sprintf("%d", job.action.RuleID)
		if seen[key] {
			t.Fatalf("duplicate action %s", key)
		}
		seen[key] = true
	}
	if len(seen) != workers*perWorker {
		t.Fatalf("popped=%d want=%d", len(seen), workers*perWorker)
	}
}

func TestTunnelActionNeedsPreRuntimeHandoff(t *testing.T) {
	desired := action{Op: "apply", TunnelID: 15, ForwardType: "gost-tunnel", SourcePort: 13000}
	if tunnelActionNeedsPreRuntimeHandoff(desired, 15, "gost-tunnel") {
		t.Fatal("matching tunnel runtime must not be handed off")
	}
	if !tunnelActionNeedsPreRuntimeHandoff(desired, 14, "gost-tunnel") {
		t.Fatal("reassigned tunnel port must be handed off")
	}
}

func TestHandoffActionUsesIndependentQueueIdentity(t *testing.T) {
	base := action{Op: "apply", RuleID: 3, SourcePort: 14000, Protocol: "tcp", ForwardType: "gost", IssuedAt: 10}
	handoff := base
	handoff.HandoffOnly = true
	if actionQueueKey(base) == actionQueueKey(handoff) || !strings.HasPrefix(actionQueueKey(handoff), "handoff:") {
		t.Fatal("handoff cleanup must not replace the actual apply action in the ingress queue")
	}
}

func TestQueuedOwnerSnapshotSurvivesSpeculativeTargetMarkers(t *testing.T) {
	ruleAction := action{Op: "apply", StatusType: "rule", RuleID: 81, TunnelID: 18, ForwardType: "realm", Protocol: "tcp", SourcePort: 65431}
	rulePrevious := &localActionRuntimeSnapshot{
		valid: true, ruleID: 80, tunnelID: 17, forwardType: "gost", protocol: "tcp", hasProtocol: true,
	}
	if !shouldUsePreviousRuleRuntime(ruleAction, 81, "realm", 18, "tcp", true, rulePrevious, false) {
		t.Fatal("unready target marker hid the queued rule owner")
	}
	if shouldUsePreviousRuleRuntime(ruleAction, 81, "realm", 18, "tcp", true, rulePrevious, true) {
		t.Fatal("ready target runtime was replaced by a stale queued rule owner")
	}

	tunnelAction := action{Op: "apply", StatusType: "tunnel", TunnelID: 28, ForwardType: "gost-tunnel", SourcePort: 65432}
	tunnelPrevious := &localActionRuntimeSnapshot{valid: true, tunnel: true, tunnelID: 27, forwardType: "gost-tunnel"}
	if !shouldUsePreviousTunnelRuntime(tunnelAction, 28, "gost-tunnel", tunnelPrevious, false) {
		t.Fatal("unready target marker hid the queued tunnel owner")
	}
	if shouldUsePreviousTunnelRuntime(tunnelAction, 28, "gost-tunnel", tunnelPrevious, true) {
		t.Fatal("ready target tunnel was replaced by a stale queued owner")
	}
}

func TestFailedHandoffResultBlocksSharedRuntimePrerequisite(t *testing.T) {
	result := newActionJobResult()
	result.complete(false)
	job := actionJob{
		action:        action{StatusType: "runtime", ForwardType: "gost-runtime-sync"},
		resultPrereqs: []*actionJobResult{result},
	}
	if waitForActionPrerequisites(job) {
		t.Fatal("shared runtime prerequisite accepted a failed handoff")
	}
}

func TestSuccessfulHandoffResultReleasesSharedRuntimePrerequisite(t *testing.T) {
	result := newActionJobResult()
	result.complete(true)
	job := actionJob{
		action:        action{StatusType: "runtime", ForwardType: "gost-runtime-sync"},
		resultPrereqs: []*actionJobResult{result},
	}
	if !waitForActionPrerequisites(job) {
		t.Fatal("shared runtime prerequisite rejected a successful handoff")
	}
}

func TestFailedSharedRuntimeResultBlocksDependentPerPortAction(t *testing.T) {
	jobs := []actionJob{
		{action: action{StatusType: "runtime", ForwardType: "gost-runtime-sync"}},
		{action: action{Op: "apply", StatusType: "rule", RuleID: 18, SourcePort: 15018, Protocol: "tcp", ForwardType: "gost"}},
	}
	prepared := prepareDesiredActionJobs(jobs)
	if len(prepared) != 2 || prepared[0].result == nil || len(prepared[1].resultPrereqs) != 1 {
		t.Fatalf("shared runtime result dependency was not prepared: %#v", prepared)
	}
	prepared[0].result.complete(false)
	if waitForActionPrerequisites(prepared[1]) {
		t.Fatal("dependent per-port action accepted a failed shared runtime sync")
	}
}

func TestSuccessfulSharedRuntimeResultReleasesDependentPerPortAction(t *testing.T) {
	jobs := []actionJob{
		{action: action{StatusType: "runtime", ForwardType: "gost-runtime-sync"}},
		{action: action{Op: "apply", StatusType: "rule", RuleID: 19, SourcePort: 15019, Protocol: "tcp", ForwardType: "gost"}},
	}
	prepared := prepareDesiredActionJobs(jobs)
	prepared[0].result.complete(true)
	if !waitForActionPrerequisites(prepared[1]) {
		t.Fatal("dependent per-port action rejected a successful shared runtime sync")
	}
}

func TestUnqueuedActionPublishesFailedResult(t *testing.T) {
	done := make(chan struct{})
	result := newActionJobResult()
	finishUnqueuedActionJob(actionJob{done: done, result: result})
	if result.wait() {
		t.Fatal("unqueued action published a successful result")
	}
	select {
	case <-done:
	default:
		t.Fatal("unqueued action did not close its completion channel")
	}
}

func TestHandoffResultCommitsOnlyAfterEverySharedRuntimeSucceeds(t *testing.T) {
	commits := 0
	rollbacks := 0
	result := newActionJobResult()
	result.addDependent()
	result.addDependent()
	result.setFinalizers(func() { commits++ }, func() { rollbacks++ })

	result.resolveDependent(true)
	if commits != 0 || rollbacks != 0 {
		t.Fatalf("handoff finalized early commits=%d rollbacks=%d", commits, rollbacks)
	}
	result.resolveDependent(true)
	if commits != 1 || rollbacks != 0 {
		t.Fatalf("handoff finalization commits=%d rollbacks=%d, want 1/0", commits, rollbacks)
	}
}

func TestHandoffResultRollsBackAfterAnySharedRuntimeFailure(t *testing.T) {
	commits := 0
	rollbacks := 0
	result := newActionJobResult()
	result.addDependent()
	result.addDependent()
	result.setFinalizers(func() { commits++ }, func() { rollbacks++ })

	result.resolveDependent(false)
	result.resolveDependent(true)
	if commits != 0 || rollbacks != 1 {
		t.Fatalf("handoff finalization commits=%d rollbacks=%d, want 0/1", commits, rollbacks)
	}
}

func TestStaleNonBatchHandoffFinalizationDoesNotRestoreOldRuntime(t *testing.T) {
	resetHandoffActionEpochForTest(t)
	older := action{
		Op:          "apply",
		StatusType:  "rule",
		RuleID:      970001,
		TunnelID:    9700,
		SourcePort:  57001,
		Protocol:    "tcp",
		ForwardType: "realm",
		IssuedAt:    100,
	}
	if isOlderAction(older, true) {
		t.Fatal("initial handoff generation unexpectedly stale")
	}

	commits := 0
	rollbacks := 0
	state := &actionHandoffState{}
	state.setFinalizers(func() { commits++ }, func() { rollbacks++ })
	releaseBlocker := acquireActionSerialLocks(actionSerialKeys(older))
	if releaseBlocker == nil {
		t.Fatal("expected handoff serial lock")
	}
	blockerReleased := false
	t.Cleanup(func() {
		if !blockerReleased {
			releaseBlocker()
		}
	})

	finalized := make(chan bool, 1)
	go func() {
		finalized <- finalizeActionHandoffState(older, state, actionHandoffRollback)
	}()
	waitForActionSerialRefs(t, "port:57001", 2)

	newer := older
	newer.IssuedAt = 200
	newer.ForwardType = "gost"
	if isOlderAction(newer, true) {
		t.Fatal("new handoff generation unexpectedly stale")
	}
	releaseBlocker()
	blockerReleased = true

	select {
	case current := <-finalized:
		if current {
			t.Fatal("stale handoff finalization was accepted")
		}
	case <-time.After(time.Second):
		t.Fatal("stale handoff finalization did not resume")
	}
	state.runCommit()
	state.runRollback()
	if commits != 0 || rollbacks != 0 {
		t.Fatalf("stale handoff mutated runtime commits=%d rollbacks=%d", commits, rollbacks)
	}
}

func resetHandoffActionEpochForTest(t *testing.T) {
	t.Helper()
	actionEpochMu.Lock()
	previous := latestActionIssuedAt
	latestActionIssuedAt = map[string]int64{}
	actionEpochMu.Unlock()
	t.Cleanup(func() {
		actionEpochMu.Lock()
		latestActionIssuedAt = previous
		actionEpochMu.Unlock()
	})
}

func waitForActionSerialRefs(t *testing.T, key string, want int) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		actionSerialMu.Lock()
		lock := actionSerialLocks[key]
		refs := 0
		if lock != nil {
			refs = lock.refs
		}
		actionSerialMu.Unlock()
		if refs >= want {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("serial lock %s did not reach %d references", key, want)
}
