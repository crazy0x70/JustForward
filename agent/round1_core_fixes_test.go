package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestHelperCoreFixesSubprocess is a helper subprocess entry point used by
// diagnostics tests (looking glass concurrent stdout/stderr, iperf3 pipe drain
// before cmd.Wait, and iperf3 port-rebind restart).
func TestHelperCoreFixesSubprocess(t *testing.T) {
	mode := os.Getenv("JF_CORE_FIXES_HELPER_MODE")
	if mode == "" {
		return
	}
	switch mode {
	case "looking-glass-burst":
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				fmt.Fprintf(os.Stdout, "stdout-line-%02d\n", i)
				time.Sleep(time.Millisecond)
			}
		}()
		go func() {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				fmt.Fprintf(os.Stderr, "stderr-line-%02d\n", i)
				time.Sleep(time.Millisecond)
			}
		}()
		wg.Wait()
		os.Exit(0)
	case "iperf3-fast-exit":
		for i := 0; i < 25; i++ {
			fmt.Fprintf(os.Stdout, "iperf-out-%02d\n", i)
			fmt.Fprintf(os.Stderr, "iperf-err-%02d\n", i)
		}
		os.Exit(1)
	case "iperf3-listen":
		port := os.Getenv("JF_CORE_FIXES_HELPER_PORT")
		ln, err := net.Listen("tcp", net.JoinHostPort("", port))
		if err != nil {
			fmt.Fprintf(os.Stderr, "listen failed: %v\n", err)
			os.Exit(2)
		}
		defer ln.Close()
		fmt.Fprintf(os.Stdout, "listening on %s\n", port)
		// Block until killed by parent (use Sleep instead of select{} so the Go
		// runtime deadlock detector cannot terminate the test subprocess).
		time.Sleep(time.Minute)
	}
}

// #10: Concurrent callers of readLocalRuntimeReadinessCached() must not race on
// serviceActiveCache or lazy-loaded kernelForwardSnapshot fields/maps.
func TestReadLocalRuntimeReadinessCachedConcurrentRaceClean(t *testing.T) {
	prevReadFn := readLocalRuntimeReadinessFn
	t.Cleanup(func() {
		readLocalRuntimeReadinessFn = prevReadFn
		invalidateLocalRuntimeReadinessCache()
	})

	readLocalRuntimeReadinessFn = func() localRuntimeReadiness {
		return localRuntimeReadiness{
			runtimePorts:               map[int]bool{},
			gostRuntimePorts:           map[int]bool{},
			tunnelRuntimePorts:         map[int]bool{},
			gostRuntimePortProtocols:   map[int]map[string]bool{},
			tunnelRuntimePortProtocols: map[int]map[string]bool{},
			gostRuntimeReady:           true,
			tunnelRuntimeReady:         true,
			sharedRuntimeReady:         true,
			serviceActiveCache:         map[string]bool{"justforward-runtime": true},
			kernelSnapshot:             newKernelForwardSnapshot(),
			listenSnapshot:             &runtimeListenSnapshot{tcpPorts: map[int][]string{}, udpPorts: map[int][]string{}},
		}
	}
	invalidateLocalRuntimeReadinessCache()

	const workers = 24
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		i := i
		go func() {
			defer wg.Done()
			r := readLocalRuntimeReadinessCached()
			// Mutate per-caller serviceActiveCache concurrently.
			svcName := fmt.Sprintf("justforward-realm-tcp-%d", 20000+i)
			r.serviceActiveCache[svcName] = (i%2 == 0)
			_ = r.managedServiceActiveCached("justforward-runtime")
			// Exercise every lazy-loaded field/map on the shared kernelForwardSnapshot.
			_ = r.kernelSnapshot.nftTableText()
			_ = r.kernelSnapshot.nftRulesetText()
			_ = r.kernelSnapshot.iptablesNatPreroutingText("iptables")
			_ = r.kernelSnapshot.iptablesNatPreroutingText("ip6tables")
			_ = r.kernelSnapshot.iptablesFilterForwardText("iptables")
			_ = r.kernelSnapshot.iptablesFilterForwardText("ip6tables")
			_ = r.kernelSnapshot.iptablesJustForwardMarkerSeenForPort(20000 + i)
		}()
	}
	wg.Wait()

	// Cached serviceActiveCache must not have leaked caller-local writes.
	fresh := readLocalRuntimeReadinessCached()
	if len(fresh.serviceActiveCache) != 1 || !fresh.serviceActiveCache["justforward-runtime"] {
		t.Fatalf("cached serviceActiveCache mutated by callers: %#v", fresh.serviceActiveCache)
	}
}

// #11: Superseded or shutdown-skipped dependent jobs must not trigger rollback
// of a healthy gost-runtime-sync prerequisite, while genuine execution failures still do.
func TestSupersededAndShutdownDependentJobDoesNotRollbackGostRuntimeSync(t *testing.T) {
	resetHandoffActionEpochForTest(t)

	// Subcase A: dependent superseded before execution (!resultReady && isOlderAction).
	oldAction := action{
		Op:          "apply",
		StatusType:  "rule",
		RuleID:      911001,
		SourcePort:  51101,
		Protocol:    "tcp",
		ForwardType: "gost",
		IssuedAt:    100,
	}
	if isOlderAction(oldAction, true) {
		t.Fatal("initial action unexpectedly older")
	}
	newerAction := oldAction
	newerAction.IssuedAt = 200
	if isOlderAction(newerAction, true) {
		t.Fatal("newer action unexpectedly older")
	}

	prereq := newActionJobResult()
	prereq.addDependent()
	commits := 0
	rollbacks := 0
	prereq.setFinalizers(func() { commits++ }, func() { rollbacks++ })
	prereq.complete(true)

	skippedSuperseded := actionJob{
		action:        oldAction,
		resultPrereqs: []*actionJobResult{prereq},
		resultReady:   false,
		resultOK:      false,
	}
	if ok := resolveFinalActionJobOutcome(skippedSuperseded); ok {
		t.Fatal("superseded job outcome should remain false")
	}
	if commits != 1 || rollbacks != 0 {
		t.Fatalf("superseded dependent triggered wrong finalizer: commits=%d rollbacks=%d (want 1/0)", commits, rollbacks)
	}

	// Subcase B: dependent skipped during shutdown (!resultReady && agentShuttingDown).
	prevShuttingDown := agentShuttingDown.Swap(true)
	t.Cleanup(func() { agentShuttingDown.Store(prevShuttingDown) })

	prereqShutdown := newActionJobResult()
	prereqShutdown.addDependent()
	shutdownCommits := 0
	shutdownRollbacks := 0
	prereqShutdown.setFinalizers(func() { shutdownCommits++ }, func() { shutdownRollbacks++ })
	prereqShutdown.complete(true)

	skippedShutdown := actionJob{
		action:        newerAction,
		resultPrereqs: []*actionJobResult{prereqShutdown},
		resultReady:   false,
		resultOK:      false,
	}
	if ok := resolveFinalActionJobOutcome(skippedShutdown); ok {
		t.Fatal("shutdown-skipped job outcome should remain false")
	}
	if shutdownCommits != 1 || shutdownRollbacks != 0 {
		t.Fatalf("shutdown-skipped dependent triggered wrong finalizer: commits=%d rollbacks=%d (want 1/0)", shutdownCommits, shutdownRollbacks)
	}
	agentShuttingDown.Store(prevShuttingDown)

	// Subcase C: dependent actually executed and failed (resultReady && !resultOK) MUST roll back.
	prereqFail := newActionJobResult()
	prereqFail.addDependent()
	failCommits := 0
	failRollbacks := 0
	prereqFail.setFinalizers(func() { failCommits++ }, func() { failRollbacks++ })
	prereqFail.complete(true)

	failedJob := actionJob{
		action:        newerAction,
		resultPrereqs: []*actionJobResult{prereqFail},
		resultReady:   true,
		resultOK:      false,
	}
	if ok := resolveFinalActionJobOutcome(failedJob); ok {
		t.Fatal("failed job outcome should be false")
	}
	if failCommits != 0 || failRollbacks != 1 {
		t.Fatalf("real dependent failure did not trigger rollback: commits=%d rollbacks=%d (want 0/1)", failCommits, failRollbacks)
	}
}

// #11 (part 2): gost-runtime-sync dependent rollback finalizer must serialize on
// sharedGostRuntimeSyncGate and skip rolling back a config if superseded by a newer revision.
func TestGostRuntimeSyncDependentRollbackGuardsWithSyncGateAndSupersession(t *testing.T) {
	resetHandoffActionEpochForTest(t)

	tmpDir := t.TempDir()
	prevRoots := managedConfigAllowedRoots
	prevRuntimePath := runtimeConfigPath
	prevTunnelPath := tunnelRuntimeConfigPath
	managedConfigAllowedRoots = append([]string{tmpDir}, prevRoots...)
	runtimeConfigPath = filepath.Join(tmpDir, "gost.json")
	tunnelRuntimeConfigPath = filepath.Join(tmpDir, "tunnel-gost.json")
	t.Cleanup(func() {
		managedConfigAllowedRoots = prevRoots
		runtimeConfigPath = prevRuntimePath
		tunnelRuntimeConfigPath = prevTunnelPath
	})

	if err := os.WriteFile(runtimeConfigPath, []byte(`{"services":[{"name":"old"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	newContent := `{"services":[{"name":"new"}]}`
	spec := managedConfigSpec{
		Path:          runtimeConfigPath,
		Format:        "json",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(newContent)),
	}
	tx, err := applyManagedConfigs([]managedConfigSpec{spec})
	if err != nil {
		t.Fatalf("applyManagedConfigs: %v", err)
	}
	var restoreCalled atomic.Bool
	tx.setRuntimeRestore(runtimeConfigPath, func() bool {
		restoreCalled.Store(true)
		return true
	})

	runtimeAction := action{
		Op:             "apply",
		StatusType:     "runtime",
		ForwardType:    "gost-runtime-sync",
		ManagedConfigs: []managedConfigSpec{spec},
		IssuedAt:       100,
	}
	if isOlderAction(runtimeAction, true) {
		t.Fatal("initial runtime action unexpectedly older")
	}

	jobResult := newActionJobResult()
	jobResult.addDependent()
	// Mirror the exact finalizer installed at kernel_runtime_state.go:1209-1217.
	jobResult.setFinalizers(
		tx.commit,
		func() {
			sharedGostRuntimeSyncGate.Lock()
			defer sharedGostRuntimeSyncGate.Unlock()
			if isOlderAction(runtimeAction, false) {
				tx.commit()
				return
			}
			_ = tx.rollback()
		},
	)

	// Hold sharedGostRuntimeSyncGate while a newer revision supersedes runtimeAction.
	sharedGostRuntimeSyncGate.Lock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		jobResult.resolveDependent(false)
	}()

	// Verify rollback blocks on sharedGostRuntimeSyncGate before supersession completes.
	select {
	case <-done:
		sharedGostRuntimeSyncGate.Unlock()
		t.Fatal("rollback bypassed sharedGostRuntimeSyncGate")
	case <-time.After(40 * time.Millisecond):
	}

	newerRuntime := runtimeAction
	newerRuntime.IssuedAt = 200
	if isOlderAction(newerRuntime, true) {
		sharedGostRuntimeSyncGate.Unlock()
		t.Fatal("newer runtime action unexpectedly older")
	}
	sharedGostRuntimeSyncGate.Unlock()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for dependent rollback finalizer")
	}

	if restoreCalled.Load() {
		t.Fatal("superseded gost-runtime-sync rollback unexpectedly restored old runtime")
	}
	got, err := os.ReadFile(runtimeConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != newContent {
		t.Fatalf("superseded rollback overwrote healthy gost.json: got=%q want=%q", string(got), newContent)
	}
}

// #12: Applying or removing a disjoint-protocol rule on a shared port must not
// wipe the surviving rule's kernel rules or port state files.
func TestDisjointProtocolRulesPreserveKernelRulesAndPortState(t *testing.T) {
	tmpDir := t.TempDir()
	prevStateDir := agentStateDir
	prevForwardExec := forwardExecCommand
	agentStateDir = tmpDir
	t.Cleanup(func() {
		agentStateDir = prevStateDir
		forwardExecCommand = prevForwardExec
	})

	// Rule 10 owns TCP 8080 via nftables.
	if err := os.WriteFile(filepath.Join(tmpDir, "port_8080.rule"), []byte("10\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmpDir, "port_8080.fwtype"), []byte("nftables\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmpDir, "target_8080.info"), []byte("198.51.100.10\n443\ntcp\n"), 0644); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var deletedHandles []string
	var execCalls []string
	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		joined := binary + " " + strings.Join(args, " ")
		mu.Lock()
		execCalls = append(execCalls, joined)
		mu.Unlock()
		// Return a fake nft chain listing containing Rule 10 (TCP 8080) and Rule 20 (UDP 8080).
		if strings.Contains(joined, "list chain") {
			return []byte(strings.Join([]string{
				`table inet justforward {`,
				`  chain prerouting {`,
				`    meta l4proto tcp tcp dport 8080 dnat ip to 198.51.100.10:443 comment "jf-rule-10" # handle 101`,
				`    meta l4proto udp udp dport 8080 dnat ip to 198.51.100.20:5353 comment "jf-rule-20" # handle 202`,
				`  }`,
				`}`,
			}, "\n")), nil
		}
		if strings.Contains(joined, "delete rule") {
			mu.Lock()
			deletedHandles = append(deletedHandles, joined)
			mu.Unlock()
		}
		return nil, nil
	}

	// Case 1: Disjoint-protocol Rule 20 (UDP 8080, realm) must NOT touch Rule 10's nftables rules.
	cleanupKernelForwardPortBeforeApply(action{
		Op:          "apply",
		RuleID:      20,
		SourcePort:  8080,
		Protocol:    "udp",
		ForwardType: "realm",
	})
	if len(deletedHandles) != 0 || len(execCalls) != 0 {
		t.Fatalf("disjoint realm apply touched existing TCP nftables rule: calls=%v deletes=%v", execCalls, deletedHandles)
	}

	// Case 2: Disjoint-protocol Rule 20 (UDP 8080, nftables) must only clean UDP / Rule 20 (handle 202), NEVER Rule 10 (handle 101).
	cleanupKernelForwardPortBeforeApply(action{
		Op:          "apply",
		RuleID:      20,
		SourcePort:  8080,
		Protocol:    "udp",
		ForwardType: "nftables",
	})
	for _, del := range deletedHandles {
		if strings.Contains(del, "handle 101") {
			t.Fatalf("disjoint nftables apply deleted surviving Rule 10 TCP handle 101: %v", deletedHandles)
		}
	}
	foundHandle202 := false
	for _, del := range deletedHandles {
		if strings.Contains(del, "handle 202") {
			foundHandle202 = true
		}
	}
	if !foundHandle202 {
		t.Fatalf("expected disjoint nftables apply to clean its own UDP handle 202, got deletes=%v", deletedHandles)
	}

	// Case 3: Overlapping-protocol Rule 20 (TCP 8080, realm) IS reassigned and MUST clean Rule 10 (handle 101).
	deletedHandles = nil
	cleanupKernelForwardPortBeforeApply(action{
		Op:          "apply",
		RuleID:      20,
		SourcePort:  8080,
		Protocol:    "tcp",
		ForwardType: "realm",
	})
	foundHandle101 := false
	for _, del := range deletedHandles {
		if strings.Contains(del, "handle 101") {
			foundHandle101 = true
		}
	}
	if !foundHandle101 {
		t.Fatalf("overlapping reassigned rule did not clean previous Rule 10 handle 101: deletes=%v", deletedHandles)
	}

	// Case 4: shouldRemovePortStateForAction protects Rule 10's state when removing disjoint Rule 20.
	if shouldRemovePortStateForAction(action{Op: "remove", RuleID: 20, SourcePort: 8080, Protocol: "udp"}) {
		t.Fatal("shouldRemovePortStateForAction allowed Rule 20 remove to wipe Rule 10 state")
	}
	if !shouldRemovePortStateForAction(action{Op: "remove", RuleID: 10, SourcePort: 8080, Protocol: "tcp"}) {
		t.Fatal("shouldRemovePortStateForAction blocked owning Rule 10 remove")
	}
	if !shouldRemovePortStateForAction(action{Op: "remove", RuleID: 20, SourcePort: 8081, Protocol: "udp"}) {
		t.Fatal("shouldRemovePortStateForAction blocked remove on port with no persisted rule owner")
	}
}

// #13: kernelLineDnatTargetMatches must treat canonical and expanded IPv6 targets as equal.
func TestKernelLineDnatTargetMatchesCanonicalAndExpandedIPv6(t *testing.T) {
	nftLine := `meta l4proto tcp tcp dport 443 dnat ip6 to [2001:db8::1]:8443 comment "jf-rule-10"`
	iptLine := `-A PREROUTING -p tcp --dport 443 -j DNAT --to-destination [2001:db8::1]:8443`

	matchingTargets := []string{
		"2001:0db8:0000:0000:0000:0000:0000:0001",
		"[2001:0DB8::0001]",
		"2001:DB8::1",
		"2001:db8::1",
	}
	for _, line := range []string{nftLine, iptLine} {
		for _, target := range matchingTargets {
			if !kernelLineDnatTargetMatches(line, target, 8443) {
				t.Fatalf("expected %q to match target=%q port=8443", line, target)
			}
		}
		if kernelLineDnatTargetMatches(line, "2001:0db8::2", 8443) {
			t.Fatalf("unexpected match for different IPv6 target on %q", line)
		}
		if kernelLineDnatTargetMatches(line, "2001:0db8::1", 443) {
			t.Fatalf("unexpected match for different port on %q", line)
		}
	}
	ipv4Line := `meta l4proto tcp tcp dport 80 dnat ip to 198.51.100.5:8080`
	if !kernelLineDnatTargetMatches(ipv4Line, "198.51.100.5", 8080) {
		t.Fatal("expected IPv4 DNAT match")
	}
	if kernelLineDnatTargetMatches(ipv4Line, "198.51.100.6", 8080) {
		t.Fatal("unexpected IPv4 DNAT match for wrong IP")
	}
}

// #14: waitForManagedRuntimeActionListenReady must bypass stale negative caches
// on retry iterations, and realm-tunnel-sync must invalidate readiness cache.
func TestWaitForManagedRuntimeActionListenReadyBypassesStaleCacheOnRetry(t *testing.T) {
	prevReadFn := readLocalRuntimeReadinessFn
	t.Cleanup(func() {
		readLocalRuntimeReadinessFn = prevReadFn
		invalidateLocalRuntimeReadinessCache()
	})

	const port = 24414
	var calls atomic.Int32
	readLocalRuntimeReadinessFn = func() localRuntimeReadiness {
		n := calls.Add(1)
		ready := n >= 2
		r := localRuntimeReadiness{
			runtimePorts:               map[int]bool{},
			gostRuntimePorts:           map[int]bool{},
			tunnelRuntimePorts:         map[int]bool{},
			gostRuntimePortProtocols:   map[int]map[string]bool{},
			tunnelRuntimePortProtocols: map[int]map[string]bool{},
			gostRuntimeReady:           ready,
			tunnelRuntimeReady:         true,
			sharedRuntimeReady:         ready,
			serviceActiveCache: map[string]bool{
				fmt.Sprintf("justforward-realm-tcp-%d", port): ready,
			},
			kernelSnapshot: newKernelForwardSnapshot(),
			listenSnapshot: &runtimeListenSnapshot{usable: true, tcpPorts: map[int][]string{}, udpPorts: map[int][]string{}},
		}
		if ready {
			r.runtimePorts[port] = true
			r.gostRuntimePorts[port] = true
			r.gostRuntimePortProtocols[port] = map[string]bool{"tcp": true}
			r.listenSnapshot.tcpPorts[port] = []string{
				fmt.Sprintf(`LISTEN 0 128 0.0.0.0:%d 0.0.0.0:* users:(("realm",pid=1,fd=3),("justforward-run",pid=2,fd=4))`, port),
			}
		}
		return r
	}

	// Prime stale negative cache (call #1).
	invalidateLocalRuntimeReadinessCache()
	_ = readLocalRuntimeReadinessCached()
	if desiredGostRuntimeReady(port, "tcp", "gost") {
		t.Fatal("expected initial primed gost readiness to be false")
	}

	// Retry inside waitForManagedRuntimeActionListenReady must observe call #2 immediately (<1s, well under 5s/2s TTL).
	started := time.Now()
	if !waitForManagedRuntimeActionListenReady(action{Op: "apply", ForwardType: "gost", SourcePort: port, Protocol: "tcp"}, 1500*time.Millisecond) {
		t.Fatal("gost wait did not bypass stale negative cache on retry")
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("gost wait stalled on stale cache: elapsed=%s", elapsed)
	}

	// Same check for realm against stale negative localRuntimeReadinessCache.
	calls.Store(0)
	invalidateLocalRuntimeReadinessCache()
	_ = readLocalRuntimeReadinessCached()
	started = time.Now()
	if !waitForManagedRuntimeActionListenReady(action{Op: "apply", ForwardType: "realm", SourcePort: port, Protocol: "tcp"}, 1500*time.Millisecond) {
		t.Fatal("realm wait did not bypass stale negative cache on retry")
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("realm wait stalled on stale cache: elapsed=%s", elapsed)
	}

	// realm-tunnel-sync completion must invalidate localRuntimeReadinessCache.
	calls.Store(0)
	invalidateLocalRuntimeReadinessCache()
	_ = readLocalRuntimeReadinessCached()
	localRuntimeReadinessCacheMu.Lock()
	if localRuntimeReadinessCacheInvalid {
		localRuntimeReadinessCacheMu.Unlock()
		t.Fatal("expected readiness cache to be valid before realm-tunnel-sync")
	}
	localRuntimeReadinessCacheMu.Unlock()

	// Trigger realm-tunnel-sync with an invalid managed config path so it exits cleanly without touching OS services.
	_ = handleActionJobWithRuntimeSnapshot(Config{}, action{
		Op:          "apply",
		StatusType:  "runtime",
		ForwardType: "realm-tunnel-sync",
		ManagedConfigs: []managedConfigSpec{{
			Path:          "/nonexistent-escape/../../etc/passwd",
			ContentBase64: base64.StdEncoding.EncodeToString([]byte("x")),
		}},
	}, nil, nil, nil)

	localRuntimeReadinessCacheMu.Lock()
	invalidated := localRuntimeReadinessCacheInvalid
	localRuntimeReadinessCacheMu.Unlock()
	if !invalidated {
		t.Fatal("realm-tunnel-sync did not invalidate localRuntimeReadinessCache on completion")
	}
}

// #16: heartbeatKeepalive (busy: true) must NOT commit heartbeatStaticReport so
// metadata changes observed during an action backlog are still sent on the next full heartbeat.
func TestHeartbeatKeepaliveDoesNotCommitHeartbeatStaticReport(t *testing.T) {
	const token = "tok_keepalive_static_regression_test"
	var sawBusy atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var reqEnv envelope
		if err := json.NewDecoder(r.Body).Decode(&reqEnv); err == nil && reqEnv.V == 1 {
			if plain, err := decrypt(reqEnv, token); err == nil {
				var body map[string]any
				if json.Unmarshal(plain, &body) == nil {
					if inner, ok := body["payload"].(map[string]any); ok {
						if busy, _ := inner["busy"].(bool); busy {
							sawBusy.Store(true)
						}
					}
				}
			}
		}
		env, err := encrypt(map[string]any{"ok": true, "nextInterval": 30}, token)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(env)
	}))
	defer srv.Close()

	prevStatic := heartbeatStaticReport
	prevPanelURL, _ := runtimePanelURL.Load().(string)
	publicIPMu.Lock()
	prevIPv4, prevIPv6, prevChecked := publicIPv4Cache, publicIPv6Cache, publicIPCheckedAt
	publicIPv4Cache = "203.0.113.55"
	publicIPv6Cache = ""
	publicIPCheckedAt = time.Now()
	publicIPMu.Unlock()

	heartbeatStaticReport = heartbeatStaticSnapshot{
		PrimaryIP:   "203.0.113.10",
		IPv4:        "203.0.113.10",
		Version:     Version,
		Initialized: true,
		ReportedAt:  time.Now(),
	}
	runtimePanelURL.Store(srv.URL)
	t.Cleanup(func() {
		heartbeatStaticReport = prevStatic
		runtimePanelURL.Store(prevPanelURL)
		publicIPMu.Lock()
		publicIPv4Cache, publicIPv6Cache, publicIPCheckedAt = prevIPv4, prevIPv6, prevChecked
		publicIPMu.Unlock()
	})

	if _, err := heartbeatKeepalive(Config{PanelURL: srv.URL, Token: token, Interval: 30}); err != nil {
		t.Fatalf("heartbeatKeepalive failed: %v", err)
	}
	if !sawBusy.Load() {
		t.Fatal("expected keepalive request to send busy=true")
	}
	if heartbeatStaticReport.PrimaryIP != "203.0.113.10" || heartbeatStaticReport.IPv4 != "203.0.113.10" {
		t.Fatalf("heartbeatKeepalive unexpectedly committed heartbeatStaticReport: %+v", heartbeatStaticReport)
	}
}

// #17: defaultIPv6NetworkInterface must ignore Linux RTF_REJECT (0x200) routes and loopback "lo".
func TestDefaultIPv6NetworkInterfaceIgnoresRejectAndLoopback(t *testing.T) {
	onlyRejectLo := strings.Join([]string{
		"00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 ffffffff 00000001 00000000 00200201 lo",
		"00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001 lo",
		"00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000201 eth0",
	}, "\n")
	if got := defaultIPv6NetworkInterface([]byte(onlyRejectLo)); got != "" {
		t.Fatalf("expected empty default IPv6 interface for reject/lo routes, got %q", got)
	}

	withRealRoute := onlyRejectLo + "\n00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000100 00000001 00000000 00000003 ens3\n"
	if got := defaultIPv6NetworkInterface([]byte(withRealRoute)); got != "ens3" {
		t.Fatalf("expected ens3 default IPv6 interface, got %q", got)
	}
}

// #30: Concurrent stdout, stderr, and ticker progress reports for looking glass
// must be race-free and serialized with fresh snapshots.
func TestLookingGlassProgressEmissionIsRaceFree(t *testing.T) {
	prevReportFn := reportLookingGlassProgressFn
	t.Cleanup(func() { reportLookingGlassProgressFn = prevReportFn })

	var activeCalls atomic.Int32
	var maxConcurrent atomic.Int32
	var seenMu sync.Mutex
	var snapshots []lookingGlassResult
	reportLookingGlassProgressFn = func(_ Config, res lookingGlassResult) {
		cur := activeCalls.Add(1)
		for {
			prev := maxConcurrent.Load()
			if cur <= prev || maxConcurrent.CompareAndSwap(prev, cur) {
				break
			}
		}
		time.Sleep(time.Millisecond)
		activeCalls.Add(-1)
		seenMu.Lock()
		snapshots = append(snapshots, res)
		seenMu.Unlock()
	}

	base := lookingGlassResult{
		TaskID:          "lg-race-test",
		Method:          "ping",
		Target:          "198.51.100.1",
		ResolvedAddress: "198.51.100.1",
	}
	var progressMu sync.Mutex
	progress := func(output string, durationMs int) {
		progressMu.Lock()
		defer progressMu.Unlock()
		snap := base
		snap.Output = output
		snap.DurationMs = durationMs
		reportLookingGlassProgressFn(Config{}, snap)
	}

	t.Setenv("JF_CORE_FIXES_HELPER_MODE", "looking-glass-burst")
	out, exitCode, timedOut := runLookingGlassCommand(
		os.Args[0],
		[]string{"-test.run=^TestHelperCoreFixesSubprocess$"},
		10*time.Second,
		progress,
	)
	if timedOut || exitCode == nil || *exitCode != 0 {
		t.Fatalf("helper failed: timedOut=%v exitCode=%v out=%q", timedOut, exitCode, out)
	}
	if maxConcurrent.Load() != 1 {
		t.Fatalf("progress emissions ran concurrently: maxConcurrent=%d", maxConcurrent.Load())
	}
	if !strings.Contains(out, "stdout-line-39") || !strings.Contains(out, "stderr-line-39") {
		t.Fatalf("missing expected stdout/stderr lines in output: %q", out)
	}
	seenMu.Lock()
	defer seenMu.Unlock()
	if len(snapshots) == 0 {
		t.Fatal("expected at least one progress snapshot")
	}
	for i := 1; i < len(snapshots); i++ {
		if len(snapshots[i].Output) < len(snapshots[i-1].Output) && !strings.Contains(snapshots[i-1].Output, "命令正在执行") {
			t.Fatalf("progress snapshots regressed out of order at %d: prevLen=%d curLen=%d", i, len(snapshots[i-1].Output), len(snapshots[i].Output))
		}
	}
}

// #31 & #32: iperf3 server drains stdout/stderr pipes before cmd.Wait(), waits
// for old process exit before rebinding the same port, and clears iperf3Server on stop/failed restart.
func TestIperf3ServerDrainsOutputBeforeWaitAndCleanlyRestartsSamePort(t *testing.T) {
	prevCmd := iperf3Command
	prevReport := reportIperf3ResultFn
	iperf3Mu.Lock()
	prevClosed := iperf3Closed
	iperf3Closed = false
	iperf3Mu.Unlock()
	var trackedProcs []*iperf3Process
	t.Cleanup(func() {
		stopIperf3Server("test cleanup")
		for _, proc := range trackedProcs {
			if proc != nil {
				proc.waitExited(3 * time.Second)
			}
		}
		iperf3Mu.Lock()
		iperf3Closed = prevClosed
		iperf3Mu.Unlock()
		iperf3Command = prevCmd
		reportIperf3ResultFn = prevReport
	})

	var reportedMu sync.Mutex
	var reported []iperf3Result
	reportIperf3ResultFn = func(_ Config, res iperf3Result) {
		reportedMu.Lock()
		reported = append(reported, res)
		reportedMu.Unlock()
	}

	// Part 1 (#31): Fast-exiting process output on both stdout and stderr must be fully drained before cmd.Wait().
	port1, err := pickAvailableIperf3Port()
	if err != nil {
		t.Fatal(err)
	}
	iperf3Command = func(p int) *exec.Cmd {
		cmd := exec.Command(os.Args[0], "-test.run=^TestHelperCoreFixesSubprocess$")
		cmd.Env = append(os.Environ(), "JF_CORE_FIXES_HELPER_MODE=iperf3-fast-exit")
		return cmd
	}
	resFast := startIperf3Server(Config{}, iperf3Task{TaskID: "fast-exit", Op: "start", Port: port1}, port1)
	if resFast.Status != "running" {
		t.Fatalf("start fast-exit helper failed: %+v", resFast)
	}
	iperf3Mu.Lock()
	fastProc := iperf3Server
	iperf3Mu.Unlock()
	if fastProc != nil {
		trackedProcs = append(trackedProcs, fastProc)
		fastProc.waitExited(5 * time.Second)
	}
	// Wait briefly for markExited report.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		reportedMu.Lock()
		n := len(reported)
		reportedMu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	reportedMu.Lock()
	if len(reported) == 0 {
		reportedMu.Unlock()
		t.Fatal("expected markExited report for fast-exit iperf3 process")
	}
	fastOutput := reported[0].Output
	reported = nil
	reportedMu.Unlock()
	for _, want := range []string{"iperf-out-00", "iperf-out-24", "iperf-err-00", "iperf-err-24"} {
		if !strings.Contains(fastOutput, want) {
			t.Fatalf("fast-exit iperf3 output truncated (missing %q): %s", want, fastOutput)
		}
	}

	// Part 2 (#32a): Start listening server on port2, wait until bound, then restart on the SAME port2.
	port2, err := pickAvailableIperf3Port()
	if err != nil {
		t.Fatal(err)
	}
	iperf3Command = func(p int) *exec.Cmd {
		cmd := exec.Command(os.Args[0], "-test.run=^TestHelperCoreFixesSubprocess$")
		cmd.Env = append(os.Environ(),
			"JF_CORE_FIXES_HELPER_MODE=iperf3-listen",
			"JF_CORE_FIXES_HELPER_PORT="+strconv.Itoa(p),
		)
		return cmd
	}
	first := startIperf3Server(Config{}, iperf3Task{TaskID: "listen-1", Op: "start", Port: port2}, port2)
	if first.Status != "running" {
		t.Fatalf("first iperf3 start failed: %+v", first)
	}
	iperf3Mu.Lock()
	firstProc := iperf3Server
	iperf3Mu.Unlock()
	if firstProc == nil {
		t.Fatal("expected first iperf3Server process")
	}
	trackedProcs = append(trackedProcs, firstProc)
	// Wait until child reports listening on stdout without calling net.Listen on
	// port2 from the parent (which would race and cause EADDRINUSE in the child).
	wantBanner := "listening on " + strconv.Itoa(port2)
	bindDeadline := time.Now().Add(5 * time.Second)
	bound := false
	for time.Now().Before(bindDeadline) {
		if strings.Contains(firstProc.currentOutput(), wantBanner) {
			bound = true
			break
		}
		select {
		case <-firstProc.exited:
			t.Fatalf("first helper exited before binding port %d: %s", port2, firstProc.currentOutput())
		default:
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !bound || checkIperf3PortAvailable(port2) == nil {
		t.Fatalf("first helper never bound port %d: output=%q", port2, firstProc.currentOutput())
	}

	// Immediate restart on the SAME port2 must wait for old child exit and succeed without EADDRINUSE.
	second := startIperf3Server(Config{}, iperf3Task{TaskID: "listen-2", Op: "start", Port: port2}, port2)
	if second.Status != "running" {
		t.Fatalf("restart on same port %d failed (port-reuse race): %+v", port2, second)
	}
	iperf3Mu.Lock()
	secondProc := iperf3Server
	iperf3Mu.Unlock()
	if secondProc != nil {
		trackedProcs = append(trackedProcs, secondProc)
	}

	// Part 3 (#32b): Failed restart (occupied target port) must leave iperf3Server == nil and emit NO stray stopped report.
	blocker, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Close()
	busyPort := blocker.Addr().(*net.TCPAddr).Port

	reportedMu.Lock()
	reported = nil
	reportedMu.Unlock()

	failed := startIperf3Server(Config{}, iperf3Task{TaskID: "listen-fail", Op: "start", Port: busyPort}, busyPort)
	if failed.Status != "error" {
		t.Fatalf("expected error starting on occupied port %d, got %+v", busyPort, failed)
	}
	iperf3Mu.Lock()
	stale := iperf3Server
	iperf3Mu.Unlock()
	if stale != nil {
		t.Fatalf("failed restart left stale non-nil iperf3Server pointer: %+v", stale)
	}
	time.Sleep(100 * time.Millisecond)
	reportedMu.Lock()
	strayCount := len(reported)
	reportedMu.Unlock()
	if strayCount != 0 {
		t.Fatalf("old stopped iperf3 process emitted stray status reports after failed restart: %d", strayCount)
	}
}

// #34: applyRefreshedPublicIPs must wake heartbeat on initial "" -> non-empty discovery,
// primary IP changes, and secondary IPv4/IPv6 alias changes, without spuriously waking on unchanged state.
func TestApplyRefreshedPublicIPsWakesHeartbeatOnInitialDiscoveryAndAliasChanges(t *testing.T) {
	publicIPMu.Lock()
	prevV4, prevV6 := publicIPv4Cache, publicIPv6Cache
	prevV4Addrs, prevV6Addrs := publicIPv4AddressesCache, publicIPv6AddressesCache
	prevChecked, prevRunning := publicIPCheckedAt, publicIPRefreshRunning
	publicIPv4Cache, publicIPv6Cache = "", ""
	publicIPv4AddressesCache, publicIPv6AddressesCache = nil, nil
	publicIPMu.Unlock()
	t.Cleanup(func() {
		publicIPMu.Lock()
		publicIPv4Cache, publicIPv6Cache = prevV4, prevV6
		publicIPv4AddressesCache, publicIPv6AddressesCache = prevV4Addrs, prevV6Addrs
		publicIPCheckedAt, publicIPRefreshRunning = prevChecked, prevRunning
		publicIPMu.Unlock()
	})

	drainWake := func() bool {
		select {
		case <-heartbeatWakeCh:
			return true
		default:
			return false
		}
	}
	drainWake()

	// 1. Offline/empty discovery (nil -> []string{}) must NOT spuriously wake heartbeat.
	if changed := applyRefreshedPublicIPs("", "", nil, nil, nil); changed {
		t.Fatal("empty offline discovery falsely reported address change")
	}
	if drainWake() {
		t.Fatal("empty offline discovery spuriously woke heartbeat")
	}

	// 2. Initial "" -> non-empty IPv4 discovery MUST wake heartbeat.
	if changed := applyRefreshedPublicIPs("1.1.1.1", "", []string{"1.1.1.1"}, nil, nil); !changed {
		t.Fatal("initial IPv4 discovery did not report address change")
	}
	if !drainWake() {
		t.Fatal("initial IPv4 discovery did not wake heartbeat")
	}

	// 3. Repeated identical state must NOT wake heartbeat.
	if changed := applyRefreshedPublicIPs("1.1.1.1", "", []string{"1.1.1.1"}, nil, nil); changed {
		t.Fatal("unchanged public IPs falsely reported address change")
	}
	if drainWake() {
		t.Fatal("unchanged public IPs spuriously woke heartbeat")
	}

	// 4. Secondary IPv4 alias added while primary IPv4 stays unchanged MUST wake heartbeat.
	if changed := applyRefreshedPublicIPs("1.1.1.1", "", []string{"1.1.1.1", "8.8.8.8"}, nil, nil); !changed {
		t.Fatal("secondary IPv4 alias addition did not report address change")
	}
	if !drainWake() {
		t.Fatal("secondary IPv4 alias addition did not wake heartbeat")
	}

	// 5. Secondary IPv6 alias added MUST wake heartbeat.
	if changed := applyRefreshedPublicIPs("1.1.1.1", "2606:4700:4700::1111", []string{"1.1.1.1", "8.8.8.8"}, []string{"2606:4700:4700::1111", "2606:4700:4700::2222"}, nil); !changed {
		t.Fatal("IPv6 discovery/alias addition did not report address change")
	}
	if !drainWake() {
		t.Fatal("IPv6 discovery/alias addition did not wake heartbeat")
	}

	// 6. Secondary alias removed MUST wake heartbeat.
	if changed := applyRefreshedPublicIPs("1.1.1.1", "2606:4700:4700::1111", []string{"1.1.1.1"}, []string{"2606:4700:4700::1111"}, nil); !changed {
		t.Fatal("secondary alias removal did not report address change")
	}
	if !drainWake() {
		t.Fatal("secondary alias removal did not wake heartbeat")
	}
}
