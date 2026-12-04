package main

import (
	"encoding/base64"
	"path/filepath"
	"testing"
	"time"
)

func TestPrepareDesiredActionJobsAddsSharedRuntimePhase(t *testing.T) {
	portDone := make(chan struct{})
	gostDone := make(chan struct{})
	jobs := []actionJob{
		{action: action{StatusType: "rule", ForwardType: "gost", SourcePort: 9911}, done: portDone},
		{action: action{StatusType: "runtime", ForwardType: "gost-runtime-sync"}, done: gostDone},
	}

	prepared := prepareDesiredActionJobs(jobs)
	if len(prepared) != 2 {
		t.Fatalf("prepared jobs = %d, want 2", len(prepared))
	}
	if !isSharedRuntimeSyncAction(prepared[0].action) {
		t.Fatalf("shared runtime job was not placed first: %#v", prepared)
	}
	portJob := prepared[1]
	if len(portJob.prerequisites) != 1 {
		t.Fatalf("port prerequisites = %d, want 1", len(portJob.prerequisites))
	}
	if len(portJob.resultPrereqs) != 1 {
		t.Fatalf("port result prerequisites = %d, want 1", len(portJob.resultPrereqs))
	}
	gostResult := prepared[0].result
	if gostResult == nil {
		t.Fatal("shared runtime result handle was not prepared")
	}

	released := make(chan struct{})
	go func() {
		waitForActionPrerequisites(portJob)
		close(released)
	}()
	select {
	case <-released:
		t.Fatal("port job was released before its gost runtime completed")
	case <-time.After(20 * time.Millisecond):
	}
	gostResult.complete(true)
	close(gostDone)
	select {
	case <-released:
	case <-time.After(time.Second):
		t.Fatal("port job did not resume after shared runtime completed")
	}
}

func TestSharedRuntimeActionRequiredByCurrentAndPreviousOwners(t *testing.T) {
	gostRuntime := action{StatusType: "runtime", ForwardType: "gost-runtime-sync"}
	realm := action{Op: "apply", StatusType: "rule", ForwardType: "realm", SourcePort: 15992}

	tests := []struct {
		name      string
		runtime   action
		dependent action
		oldOwner  string
		required  bool
	}{
		{name: "gost to realm", runtime: gostRuntime, dependent: realm, oldOwner: "gost-tunnel", required: true},
		{name: "gost target keeps existing direction", runtime: gostRuntime, dependent: action{Op: "apply", StatusType: "rule", ForwardType: "gost", SourcePort: 15994}, oldOwner: "socat", required: true},
		{name: "gost-backed guard follows gost", runtime: gostRuntime, dependent: action{Op: "apply", StatusType: "rule", ForwardType: "guard", RuntimeBackendForwardType: "gost", SourcePort: 15996}, oldOwner: "realm", required: true},
		{name: "kernel guard has no shared runtime", runtime: gostRuntime, dependent: action{Op: "apply", StatusType: "rule", ForwardType: "guard", SourcePort: 15997}, oldOwner: "realm", required: false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := sharedRuntimeActionRequiredBy(test.runtime, test.dependent, test.oldOwner); got != test.required {
				t.Fatalf("required=%v, want %v", got, test.required)
			}
		})
	}
}

func TestSharedRuntimeHandoffCleansOrphanBeforeBinding(t *testing.T) {
	target := action{Op: "apply", StatusType: "rule", RuleID: 48, ForwardType: "gost", SourcePort: 24001, Protocol: "tcp"}
	for _, previous := range []localActionRuntimeSnapshot{
		{},
		{valid: true, ruleID: 48, forwardType: "gost", protocol: "tcp", hasProtocol: true},
	} {
		job := actionJob{action: target, previousRuntime: previous}
		if !actionJobNeedsPreRuntimeHandoffWithListenerProbe(job, func(a action) bool { return a.SourcePort == 24001 && a.Protocol == "tcp" }) {
			t.Fatal("orphaned listener must be handed off before gost runtime sync despite missing or stale markers")
		}
		if actionJobNeedsPreRuntimeHandoffWithListenerProbe(job, func(action) bool { return false }) {
			t.Fatal("ready/empty listener unexpectedly requires a handoff")
		}
	}
	for _, op := range []string{"remove", ""} {
		a := target
		a.Op = op
		if actionJobNeedsPreRuntimeHandoffWithListenerProbe(actionJob{action: a}, func(action) bool { return true }) {
			t.Fatal("non-apply action scheduled an orphan handoff")
		}
	}
}

func TestSharedRuntimeHandoffStopsOnlyProcessAndRestartsOnRollback(t *testing.T) {
	previousStop := stopManagedServiceProcessForHandoff
	previousRestart := restartManagedServiceProcessForHandoff
	var stopped []string
	var restarted []string
	stopManagedServiceProcessForHandoff = func(name string) bool {
		stopped = append(stopped, name)
		return true
	}
	restartManagedServiceProcessForHandoff = func(name string) {
		restarted = append(restarted, name)
	}
	t.Cleanup(func() {
		stopManagedServiceProcessForHandoff = previousStop
		restartManagedServiceProcessForHandoff = previousRestart
	})

	state := &actionHandoffState{}
	previous := &localActionRuntimeSnapshot{
		valid:        true,
		ruleID:       9981,
		forwardType:  "gost",
		protocol:     "tcp",
		hasProtocol:  true,
		handoffState: state,
	}
	target := action{Op: "apply", StatusType: "rule", RuleID: 9981, ForwardType: "realm", SourcePort: 15981, Protocol: "tcp", HandoffOnly: true}
	if !stopPreviousSharedRuntimeForHandoff(target, previous, newActionMessage()) {
		t.Fatal("shared runtime handoff failed")
	}
	if len(stopped) != 1 || stopped[0] != runtimeServiceName {
		t.Fatalf("stopped services=%v, want only %s", stopped, runtimeServiceName)
	}
	if len(restarted) != 0 {
		t.Fatalf("old service restarted before rollback: %v", restarted)
	}
	state.runRollback()
	if len(restarted) != 1 || restarted[0] != runtimeServiceName {
		t.Fatalf("rollback restarted services=%v, want only %s", restarted, runtimeServiceName)
	}
}

func TestQueuedOwnerSnapshotSurvivesDesiredMarkerReplacement(t *testing.T) {
	a := action{
		Op:          "apply",
		StatusType:  "rule",
		RuleID:      9941,
		TunnelID:    994,
		ForwardType: "gost-tunnel",
		SourcePort:  15998,
		Protocol:    "both",
	}
	previous := localActionRuntimeSnapshot{
		valid:       true,
		ruleID:      a.RuleID,
		tunnelID:    a.TunnelID,
		forwardType: "realm",
		protocol:    "both",
		hasProtocol: true,
	}
	if !shouldUsePreviousRuleRuntime(
		a,
		a.RuleID,
		a.ForwardType,
		a.TunnelID,
		a.Protocol,
		true,
		&previous,
		false,
	) {
		t.Fatal("queued owner was lost after the marker changed to the desired owner")
	}
	if shouldUsePreviousRuleRuntime(
		a,
		a.RuleID,
		a.ForwardType,
		a.TunnelID,
		a.Protocol,
		true,
		&previous,
		true,
	) {
		t.Fatal("a healthy desired listener was replaced using a stale queued owner")
	}
}

func TestForcedRuntimeSyncCannotBeAdoptedFromOldSuccessRecord(t *testing.T) {
	forced := action{StatusType: "runtime", ForwardType: "gost-runtime-sync", ForceRuntimeSync: true}
	if desiredActionRecordConsistent(forced, nil) {
		t.Fatal("forced runtime reconciliation was treated as already consistent")
	}
	ordinary := action{StatusType: "runtime", ForwardType: "gost-runtime-sync"}
	if !desiredActionRecordConsistent(ordinary, nil) {
		t.Fatal("ordinary runtime action lost its idempotent record behavior")
	}
	missingManagedConfig := action{
		Op:          "apply",
		StatusType:  "runtime",
		ForwardType: "gost-runtime-sync",
		ManagedConfigs: []managedConfigSpec{{
			Path:        filepath.Join(t.TempDir(), "missing.json"),
			ServiceName: runtimeServiceName,
		}},
	}
	if desiredActionRecordConsistent(missingManagedConfig, nil) {
		t.Fatal("runtime action adopted an old success record after its managed config disappeared")
	}
}

func TestStoppingExitRuntimeRunsBeforeStartingExitRuntime(t *testing.T) {
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

	gostActive := action{
		StatusType:  "runtime",
		ForwardType: "gost-runtime-sync",
		ManagedConfigs: []managedConfigSpec{{
			Path:          "/etc/justforward/runtime/tunnel-gost.json",
			ServiceName:   "justforward-tunnel-runtime",
			ContentBase64: b64(`{"services":[{"name":"jf-tunnel-exit-3-20000","addr":":20000"}]}`),
		}},
	}
	gostEmpty := action{
		StatusType:  "runtime",
		ForwardType: "gost-runtime-sync",
		ManagedConfigs: []managedConfigSpec{{
			Path:          "/etc/justforward/runtime/tunnel-gost.json",
			ServiceName:   "justforward-tunnel-runtime",
			ContentBase64: b64(`{"services":[]}`),
		}},
	}
	realmActive := action{
		StatusType:  "runtime",
		ForwardType: "realm-tunnel-sync",
		ManagedConfigs: []managedConfigSpec{{
			Path:          "/etc/justforward/realm/tunnel-exit.toml",
			ServiceName:   "justforward-realm-tunnel-exit",
			ContentBase64: b64("[[endpoints]]\nlisten = \"0.0.0.0:20000\"\nremote = \"127.0.0.1:9\"\n"),
		}},
	}
	realmEmpty := action{
		StatusType:  "runtime",
		ForwardType: "realm-tunnel-sync",
		ManagedConfigs: []managedConfigSpec{{
			Path:          "/etc/justforward/realm/tunnel-exit.toml",
			ServiceName:   "justforward-realm-tunnel-exit",
			ContentBase64: b64("# empty\n"),
		}},
	}

	// Realm -> GOST: empty realm-tunnel-sync must complete before active gost-runtime-sync.
	gostDone1 := make(chan struct{})
	realmDone1 := make(chan struct{})
	ordered1 := prepareDesiredActionJobsWithOwnerResolver([]actionJob{
		{action: gostActive, done: gostDone1},
		{action: realmEmpty, done: realmDone1},
	}, nil)
	if len(ordered1) != 2 || !actionJobHasDonePrerequisite(ordered1[0], realmDone1) {
		t.Fatalf("expected active gost-runtime-sync to wait for empty realm-tunnel-sync")
	}
	if actionJobHasDonePrerequisite(ordered1[1], gostDone1) {
		t.Fatalf("unexpected reverse cycle on empty realm-tunnel-sync")
	}

	// GOST -> Realm: empty gost-runtime-sync must complete before active realm-tunnel-sync.
	gostDone2 := make(chan struct{})
	realmDone2 := make(chan struct{})
	ordered2 := prepareDesiredActionJobsWithOwnerResolver([]actionJob{
		{action: gostEmpty, done: gostDone2},
		{action: realmActive, done: realmDone2},
	}, nil)
	if len(ordered2) != 2 || !actionJobHasDonePrerequisite(ordered2[1], gostDone2) {
		t.Fatalf("expected active realm-tunnel-sync to wait for empty gost-runtime-sync")
	}
	if actionJobHasDonePrerequisite(ordered2[0], realmDone2) {
		t.Fatalf("unexpected reverse cycle on empty gost-runtime-sync")
	}

	// Both active: no cyclic dependency added.
	gostDone3 := make(chan struct{})
	realmDone3 := make(chan struct{})
	ordered3 := prepareDesiredActionJobsWithOwnerResolver([]actionJob{
		{action: gostActive, done: gostDone3},
		{action: realmActive, done: realmDone3},
	}, nil)
	if actionJobHasDonePrerequisite(ordered3[0], realmDone3) || actionJobHasDonePrerequisite(ordered3[1], gostDone3) {
		t.Fatalf("unexpected prerequisite when both exit runtimes are active")
	}
}
