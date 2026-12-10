package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// Round 2 Fix #1: Monotonic clock anchor prevents NTP wall-clock steps from
// locking out encrypted responses while keeping replay/rewind defenses intact.
func TestRound2DecryptForPanelSurvivesNTPStepWithMonotonicAnchor(t *testing.T) {
	resetEncryptedResponseStateForTests()
	prevWall := encryptedResponseWallNow
	prevMono := encryptedResponseMonotonicNow
	prevSpan := encryptedResponseMonotonicSpan
	t.Cleanup(func() {
		encryptedResponseWallNow = prevWall
		encryptedResponseMonotonicNow = prevMono
		encryptedResponseMonotonicSpan = prevSpan
		resetEncryptedResponseStateForTests()
	})

	const token = "round2-ntp-step-token"
	const panel = "https://ntp-step.example.test"

	panelT0 := time.Date(2026, time.December, 9, 12, 0, 0, 0, time.UTC)
	monoT0 := time.Date(2026, time.December, 9, 0, 0, 0, 0, time.UTC)

	// Host boots with RTC 10 minutes behind panel time.
	currentWall := panelT0.Add(-10 * time.Minute)
	currentMono := monoT0
	encryptedResponseWallNow = func() time.Time { return currentWall }
	encryptedResponseMonotonicNow = func() time.Time { return currentMono }
	encryptedResponseMonotonicSpan = func(anchor, now time.Time) time.Duration { return now.Sub(anchor) }

	// Also anchor an SSE clock hint prior to the NTP step.
	streamOffset, ok := parseEncryptedResponseClockOffsetAt(stringHeader(panelT0), currentWall)
	if !ok {
		t.Fatal("expected initial SSE clock offset to parse")
	}
	streamAnchor := encryptedResponseClockAnchor{
		panelTime: currentWall.Add(streamOffset).Round(0),
		localAt:   currentMono,
	}

	// 1. First encrypted response succeeds and anchors panelT0 to monoT0.
	env1, err := encryptAt(map[string]any{"seq": 1}, token, panelT0.UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decryptForPanel(env1, token, panel, stringHeader(panelT0)); err != nil {
		t.Fatalf("initial response at slow RTC failed: %v", err)
	}

	// 2. Simulate NTP stepping local wall clock FORWARD by +10 minutes (to true
	// wall time) while only 30s of monotonic time has elapsed.
	currentMono = monoT0.Add(30 * time.Second)
	currentWall = panelT0.Add(30 * time.Second)

	// Verify monotonic SSE clock hint stays at panelT0+30s (not jumped by +10m).
	sseHint := encryptedResponseClockHeaderFromAnchor(streamAnchor, currentMono)
	if sseHint != stringHeader(panelT0.Add(30*time.Second)) {
		t.Fatalf("SSE monotonic clock hint drifted after NTP step: got %s want %s", sseHint, stringHeader(panelT0.Add(30*time.Second)))
	}

	env2, err := encryptAt(map[string]any{"seq": 2}, token, panelT0.Add(30*time.Second).UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	plain2, err := decryptForPanel(env2, token, panel, stringHeader(panelT0.Add(30*time.Second)))
	if err != nil {
		t.Fatalf("post-NTP forward step response falsely rejected: %v", err)
	}
	if string(plain2) != `{"seq":2}` {
		t.Fatalf("unexpected plaintext: %s", plain2)
	}

	// 3. Simulate a backward local wall-clock jump (-15m) with no header on env3.
	currentMono = monoT0.Add(60 * time.Second)
	currentWall = panelT0.Add(-15 * time.Minute)
	env3, err := encryptAt(map[string]any{"seq": 3}, token, panelT0.Add(60*time.Second).UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decryptForPanel(env3, token, panel, ""); err != nil {
		t.Fatalf("post-NTP backward step response without header rejected: %v", err)
	}

	// 4. Exact replay of env2 must still be rejected.
	if _, err := decryptForPanel(env2, token, panel, stringHeader(panelT0.Add(30*time.Second))); err == nil || !strings.Contains(err.Error(), "replay") {
		t.Fatalf("expected replay rejection for env2, got %v", err)
	}

	// 5. Replaying an old valid envelope (-2h) with forged matching header must fail.
	staleTime := panelT0.Add(-2 * time.Hour)
	staleEnv, err := encryptAt(map[string]any{"seq": "stale"}, token, staleTime.UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decryptForPanel(staleEnv, token, panel, stringHeader(staleTime)); err == nil || !strings.Contains(err.Error(), "timestamp") {
		t.Fatalf("expected stale backward rewind envelope to be rejected, got %v", err)
	}

	// 6. Delayed replay held past replay window (+10m monotonic) must be rejected
	// even if accompanied by a forged header matching the delayed envelope.
	currentMono = monoT0.Add(11 * time.Minute)
	currentWall = panelT0.Add(11 * time.Minute)
	delayedEnv, err := encryptAt(map[string]any{"seq": "delayed"}, token, panelT0.Add(45*time.Second).UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decryptForPanel(delayedEnv, token, panel, stringHeader(panelT0.Add(45*time.Second))); err == nil || !strings.Contains(err.Error(), "timestamp") {
		t.Fatalf("expected delayed envelope past monotonic window to be rejected, got %v", err)
	}
}

// Round 2 Fix #2: Disjoint TCP and UDP rules sharing the same listen port must
// not clobber each other across Realm dynamic sync, legacy service cleanup,
// orphan reclaim, protocol guard cleanup, and iptables mangle deletion.
func TestRound2DisjointProtocolSharedPortIsolation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix socket / POSIX process isolation test")
	}
	tmpDir, err := os.MkdirTemp("/tmp", "jf-r2-disjoint-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	prevAPIDir := realmAPIDir
	prevOrphanRealmAPIDir := orphanRealmAPIDir
	prevOrphanRealmCfgDir := orphanManagedRealmConfigDir
	prevRealmCfgDir := managedRealmConfigDir
	prevAllowedRoots := managedConfigAllowedRoots
	prevStateDir := agentStateDir
	prevListProcs := listOSProcessesFn
	prevKillOrphan := killOrphanPIDFn
	prevAliveOrphan := isOrphanPIDAliveFn
	prevForwardExec := forwardExecCommand

	realmDir := filepath.Join(tmpDir, "realm-cfg")
	apiDir := filepath.Join(tmpDir, "realm-api")
	stateDir := filepath.Join(tmpDir, "state")
	for _, dir := range []string{realmDir, apiDir, stateDir} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}

	realmAPIDir = apiDir
	orphanRealmAPIDir = apiDir
	managedRealmConfigDir = realmDir
	orphanManagedRealmConfigDir = realmDir
	managedConfigAllowedRoots = []string{realmDir}
	agentStateDir = stateDir

	realmRuntimeMu.Lock()
	prevTracked := realmDynamicEndpoints
	prevGen := realmDynamicSyncedGeneration
	realmDynamicEndpoints = map[string]PortForwardSpec{}
	realmDynamicSyncedGeneration = 0
	realmRuntimeMu.Unlock()

	t.Cleanup(func() {
		processSupervisor.mu.Lock()
		delete(processSupervisor.processes, realmRuntimeServiceName)
		delete(processSupervisor.onRestart, realmRuntimeServiceName)
		processSupervisor.mu.Unlock()
		realmRuntimeMu.Lock()
		realmDynamicEndpoints = prevTracked
		realmDynamicSyncedGeneration = prevGen
		realmRuntimeMu.Unlock()
		realmAPIDir = prevAPIDir
		orphanRealmAPIDir = prevOrphanRealmAPIDir
		managedRealmConfigDir = prevRealmCfgDir
		orphanManagedRealmConfigDir = prevOrphanRealmCfgDir
		managedConfigAllowedRoots = prevAllowedRoots
		agentStateDir = prevStateDir
		listOSProcessesFn = prevListProcs
		killOrphanPIDFn = prevKillOrphan
		isOrphanPIDAliveFn = prevAliveOrphan
		forwardExecCommand = prevForwardExec
	})

	// Mock Unix API for shared realm runtime.
	sockPath := realmSharedSocketPath()
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var mu sync.Mutex
	live := map[string]realmEndpointSnapshot{}
	deletedIDs := []string{}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		n := len(live)
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "status": "ok", "endpoints": n})
	})
	mux.HandleFunc("/endpoints", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		list := make([]realmEndpointSnapshot, 0, len(live))
		for _, ep := range live {
			list = append(list, ep)
		}
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "endpoints": list})
	})
	mux.HandleFunc("/endpoints/", func(w http.ResponseWriter, r *http.Request) {
		epID := strings.TrimPrefix(r.URL.Path, "/endpoints/")
		switch r.Method {
		case http.MethodPut:
			var body realmAPIEndpointConf
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			live[epID] = realmEndpointSnapshot{
				ID:           epID,
				Listen:       body.Listen,
				Remote:       body.Remote,
				TCPListening: body.Network.NoTCP == nil || !*body.Network.NoTCP,
				UDPListening: body.Network.UseUDP != nil && *body.Network.UseUDP,
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0})
		case http.MethodDelete:
			mu.Lock()
			deletedIDs = append(deletedIDs, epID)
			_, existed := live[epID]
			delete(live, epID)
			mu.Unlock()
			if !existed {
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 1})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0})
		}
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	// Create a fake executable so ensureSharedRealmRuntimeLocked skips launching if supervisor is active.
	fakeRealmBin := filepath.Join(tmpDir, "realm")
	if err := os.WriteFile(fakeRealmBin, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	// Mark supervisor as running at generation 1 with the exact signature ensureSharedRealmRuntimeLocked computes.
	processSupervisor.mu.Lock()
	processSupervisor.processes[realmRuntimeServiceName] = &supervisedProcess{
		name:       realmRuntimeServiceName,
		running:    true,
		generation: 1,
	}
	processSupervisor.mu.Unlock()

	const sharedPort = 28443
	udpSpec := PortForwardSpec{
		RuleID:     101,
		Tool:       "realm",
		Protocol:   "udp",
		ListenPort: sharedPort,
		TargetHost: "192.0.2.10",
		TargetPort: 5353,
	}
	tcpSpec := PortForwardSpec{
		RuleID:     102,
		Tool:       "realm",
		Protocol:   "tcp",
		ListenPort: sharedPort,
		TargetHost: "192.0.2.20",
		TargetPort: 443,
	}

	// Pre-populate active UDP rule on sharedPort.
	udpID := realmDynamicEndpointID(sharedPort, "udp")
	tcpID := realmDynamicEndpointID(sharedPort, "tcp")
	realmRuntimeMu.Lock()
	realmDynamicEndpoints[udpID] = udpSpec
	realmDynamicSyncedGeneration = 1
	realmRuntimeMu.Unlock()
	mu.Lock()
	live[udpID] = realmEndpointSnapshot{ID: udpID, Listen: "[::0]:28443", Remote: "192.0.2.10:5353", UDPListening: true}
	mu.Unlock()

	// 2c: Legacy proto-less "justforward-realm-<port>" must NOT consider UDP sibling active
	// and must NOT tear down the UDP dynamic endpoint.
	cacheManagedServiceActivity("justforward-realm-28443", false)
	listOSProcessesFn = func() []osProcessEntry { return nil }
	if managedServiceActive("justforward-realm-28443") {
		t.Fatal("legacy proto-less justforward-realm-28443 falsely treated UDP sibling as active")
	}
	cleanupManagedService("justforward-realm-28443")
	stopManagedServiceProcess("justforward-realm-28443")
	realmRuntimeMu.Lock()
	_, udpStillTracked := realmDynamicEndpoints[udpID]
	realmRuntimeMu.Unlock()
	if !udpStillTracked {
		t.Fatal("legacy proto-less cleanup/stop wiped disjoint UDP dynamic endpoint")
	}

	// 2a: Rehydrate + apply TCP on the same port when generation bumped (1 -> 2).
	// Applying TCP must NOT delete the UDP sibling and MUST rehydrate UDP too!
	processSupervisor.mu.Lock()
	processSupervisor.processes[realmRuntimeServiceName].generation = 2
	// Match exact signature so startOrUpdate becomes a no-op on already-running supervised process.
	args := []string{"--api-unix", sockPath}
	processSupervisor.processes[realmRuntimeServiceName].binary = fakeRealmBin
	processSupervisor.processes[realmRuntimeServiceName].args = args
	processSupervisor.mu.Unlock()

	// Simulate fresh daemon after restart (live map empty).
	mu.Lock()
	live = map[string]realmEndpointSnapshot{}
	deletedIDs = nil
	mu.Unlock()

	// Keep signature matching by reading what ensureSharedRealmRuntimeLocked computes.
	// Since startOrUpdate checks proc.signature == sig, compute identical signature.
	processSupervisor.mu.Lock()
	processSupervisor.processes[realmRuntimeServiceName].signature = realmSharedRuntimeSigForTest(fakeRealmBin, sockPath)
	processSupervisor.mu.Unlock()

	if err := applyDynamicRealmEndpoint(fakeRealmBin, tcpSpec); err != nil {
		t.Fatalf("applyDynamicRealmEndpoint(tcp) failed: %v", err)
	}
	mu.Lock()
	_, liveUDP := live[udpID]
	_, liveTCP := live[tcpID]
	dels := append([]string(nil), deletedIDs...)
	mu.Unlock()
	if !liveUDP || !liveTCP {
		t.Fatalf("expected both UDP and TCP live on shared port: liveUDP=%v liveTCP=%v", liveUDP, liveTCP)
	}
	for _, delID := range dels {
		if delID == udpID {
			t.Fatalf("applying TCP on shared port deleted disjoint UDP endpoint %s (deletes=%v)", udpID, dels)
		}
	}

	// 2d: cleanupNonGostBackendsForPort for TCP must preserve UDP sibling.
	forwardExecCommand = func(_ context.Context, _ string, _ ...string) ([]byte, error) { return nil, nil }
	cleanupNonGostBackendsForPort(tcpSpec.RuleID, sharedPort, "tcp")
	realmRuntimeMu.Lock()
	_, udpAfterGuardCleanup := realmDynamicEndpoints[udpID]
	_, tcpAfterGuardCleanup := realmDynamicEndpoints[tcpID]
	realmRuntimeMu.Unlock()
	if !udpAfterGuardCleanup || tcpAfterGuardCleanup {
		t.Fatalf("cleanupNonGostBackendsForPort(tcp) failed isolation: udp=%v tcp=%v", udpAfterGuardCleanup, tcpAfterGuardCleanup)
	}

	// 2b & 2c: Orphan reclaim for TCP / legacy proto-less name must NOT kill UDP orphans.
	udpRealmCfg := filepath.Join(realmDir, fmt.Sprintf("realm-%d-udp.toml", sharedPort))
	tcpRealmCfg := filepath.Join(realmDir, fmt.Sprintf("realm-%d-tcp.toml", sharedPort))
	_ = os.WriteFile(udpRealmCfg, []byte("[[endpoints]]\n"), 0600)
	_ = os.WriteFile(tcpRealmCfg, []byte("[[endpoints]]\n"), 0600)

	const udpRealmPID = 41001
	const tcpRealmPID = 41002
	const udpSocatPID = 41003
	alive := map[int]bool{udpRealmPID: true, tcpRealmPID: true, udpSocatPID: true}
	var killedMu sync.Mutex
	killed := map[int]bool{}
	isOrphanPIDAliveFn = func(pid int) bool {
		killedMu.Lock()
		defer killedMu.Unlock()
		return alive[pid]
	}
	killOrphanPIDFn = func(pid int, _ syscall.Signal) error {
		killedMu.Lock()
		killed[pid] = true
		alive[pid] = false
		killedMu.Unlock()
		return nil
	}
	listOSProcessesFn = func() []osProcessEntry {
		return []osProcessEntry{
			{PID: udpRealmPID, Exe: "/usr/local/bin/realm", Args: []string{"/usr/local/bin/realm", "-c", udpRealmCfg}},
			{PID: tcpRealmPID, Exe: "/usr/local/bin/realm", Args: []string{"/usr/local/bin/realm", "-c", tcpRealmCfg}},
			{PID: udpSocatPID, Exe: "/usr/bin/socat", Args: []string{"socat", fmt.Sprintf("UDP-LISTEN:%d,fork,reuseaddr", sharedPort), "UDP:192.0.2.10:5353"}},
		}
	}

	// Legacy proto-less "justforward-realm-28443" kills TCP orphan only, never UDP orphan.
	reclaimOrphanedManagedServiceByName(fmt.Sprintf("justforward-realm-%d", sharedPort))
	killedMu.Lock()
	if killed[udpRealmPID] || !killed[tcpRealmPID] {
		killedMu.Unlock()
		t.Fatalf("legacy realm orphan reclaim violated protocol isolation: killed=%v", killed)
	}
	// Restore tcpRealmPID for before-apply test.
	alive[tcpRealmPID] = true
	delete(killed, tcpRealmPID)
	killedMu.Unlock()

	// reclaimOrphanedPortProcessesBeforeApply for TCP realm/socat must not kill UDP orphans.
	reclaimOrphanedPortProcessesBeforeApply(action{ForwardType: "realm", SourcePort: sharedPort, Protocol: "tcp"})
	killedMu.Lock()
	if killed[udpRealmPID] || killed[udpSocatPID] || !killed[tcpRealmPID] {
		killedMu.Unlock()
		t.Fatalf("reclaimOrphanedPortProcessesBeforeApply(realm, tcp) violated protocol isolation: killed=%v", killed)
	}
	killedMu.Unlock()

	// 2e: removeIptablesForwardForPort for TCP must only delete -p tcp mangle rules,
	// preserving -p udp mangle stat rules on the same port.
	statMarker := jfStatPrefixForPort(sharedPort)
	var iptCalls [][]string
	forwardExecCommand = func(_ context.Context, name string, args ...string) ([]byte, error) {
		iptCalls = append(iptCalls, append([]string{name}, args...))
		joined := strings.Join(args, " ")
		if strings.Contains(joined, "-t mangle -S") {
			return []byte(strings.Join([]string{
				"-N JUSTFORWARD_STATS_IN",
				fmt.Sprintf("-A JUSTFORWARD_STATS_IN -p tcp --dport %d -m comment --comment %q -j RETURN", sharedPort, statMarker+"in"),
				fmt.Sprintf("-A JUSTFORWARD_STATS_IN -p udp --dport %d -m comment --comment %q -j RETURN", sharedPort, statMarker+"in"),
			}, "\n") + "\n"), nil
		}
		return nil, nil
	}
	removeIptablesForwardForPort(0, sharedPort, "tcp")
	deletedTCPMangle := false
	deletedUDPMangle := false
	for _, call := range iptCalls {
		joined := strings.Join(call, " ")
		if strings.Contains(joined, "-t mangle -D JUSTFORWARD_STATS_IN") {
			if strings.Contains(joined, " -p tcp ") {
				deletedTCPMangle = true
			}
			if strings.Contains(joined, " -p udp ") {
				deletedUDPMangle = true
			}
		}
	}
	if !deletedTCPMangle || deletedUDPMangle {
		t.Fatalf("iptables mangle deletion violated protocol isolation: deletedTCP=%v deletedUDP=%v", deletedTCPMangle, deletedUDPMangle)
	}
}

// realmSharedRuntimeSigForTest computes the exact signature ensureSharedRealmRuntimeLocked expects.
func realmSharedRuntimeSigForTest(binary, sockPath string) string {
	return sha256HexString(binary + "\x00--api-unix\x00" + sockPath)
}

func sha256HexString(s string) string {
	return rustDataplaneTrafficEpoch(s)
}

// Round 2 Fix #3 & #7: Empty GOST stop reclaims orphans & clears activity cache,
// tryGostAdditiveSync on empty services clears tx.restoreRuntime, and forceRestart
// skips GOST additive sync & no-op rollback protection.
func TestRound2GostEmptyStopAndForceRestart(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix domain socket GOST runtime test")
	}
	tmpDir, err := os.MkdirTemp("/tmp", "jf-r2-gost-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	prevRuntimeCfg := runtimeConfigPath
	prevOrphanRuntimeCfg := orphanGostRuntimeConfigPath
	prevAllowedRoots := managedConfigAllowedRoots
	prevGostAPIDir := gostAPIDir
	prevOrphanGostAPIDir := orphanGostAPIDir
	prevListProcs := listOSProcessesFn
	prevKillOrphan := killOrphanPIDFn
	prevAliveOrphan := isOrphanPIDAliveFn

	gostCfg := filepath.Join(tmpDir, "gost.json")
	apiDir := filepath.Join(tmpDir, "gost-api")
	if err := os.MkdirAll(apiDir, 0700); err != nil {
		t.Fatal(err)
	}
	runtimeConfigPath = gostCfg
	orphanGostRuntimeConfigPath = gostCfg
	managedConfigAllowedRoots = []string{tmpDir}
	gostAPIDir = apiDir
	orphanGostAPIDir = apiDir

	t.Cleanup(func() {
		processSupervisor.stop(runtimeServiceName)
		cacheManagedServiceActivity(runtimeServiceName, false)
		runtimeConfigPath = prevRuntimeCfg
		orphanGostRuntimeConfigPath = prevOrphanRuntimeCfg
		managedConfigAllowedRoots = prevAllowedRoots
		gostAPIDir = prevGostAPIDir
		orphanGostAPIDir = prevOrphanGostAPIDir
		listOSProcessesFn = prevListProcs
		killOrphanPIDFn = prevKillOrphan
		isOrphanPIDAliveFn = prevAliveOrphan
	})

	// Mock live GOST Unix socket API.
	sockPath := filepath.Join(apiDir, runtimeServiceName+".sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var apiHits atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		apiHits.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"services": []any{}})
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	// Setup an orphan GOST PID and stale active=true cache.
	const orphanGostPID = 42001
	alive := true
	killed := false
	isOrphanPIDAliveFn = func(pid int) bool { return pid == orphanGostPID && alive }
	killOrphanPIDFn = func(pid int, _ syscall.Signal) error {
		if pid == orphanGostPID {
			killed = true
			alive = false
		}
		return nil
	}
	listOSProcessesFn = func() []osProcessEntry {
		if !alive {
			return nil
		}
		return []osProcessEntry{{
			PID:  orphanGostPID,
			Exe:  "/usr/local/bin/justforward-runtime",
			Args: []string{"/usr/local/bin/justforward-runtime", "-C", gostCfg},
		}}
	}

	// Part A (#3): stopManagedGostRuntime must reclaim orphan and clear activity cache.
	cacheManagedServiceActivity(runtimeServiceName, true)
	stopManagedGostRuntime(runtimeServiceName)
	if !killed {
		t.Fatal("stopManagedGostRuntime failed to reclaim orphaned GOST process")
	}
	if active, ok := cachedManagedServiceActivity(runtimeServiceName); !ok || active {
		t.Fatalf("stopManagedGostRuntime left stale cached activity: active=%v ok=%v", active, ok)
	}

	// Part B (#3): tryGostAdditiveSync on empty services must clear tx restoreRuntime.
	alive = true
	killed = false
	prevCfg := fmt.Sprintf(`{"api":{"addr":"unix://%s"},"services":[{"name":"svc-1","addr":":18080"}]}`, sockPath)
	if err := os.WriteFile(gostCfg, []byte(prevCfg), 0600); err != nil {
		t.Fatal(err)
	}
	emptyCfg := fmt.Sprintf(`{"api":{"addr":"unix://%s"},"services":[]}`, sockPath)
	tx, err := applyManagedConfigs([]managedConfigSpec{{
		Path:          gostCfg,
		ServiceName:   runtimeServiceName,
		Format:        "json",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(emptyCfg)),
	}})
	if err != nil {
		t.Fatal(err)
	}
	cacheManagedServiceActivity(runtimeServiceName, true)
	protectGostRuntimeRollback(tx)
	if tx.backups[0].restoreRuntime != nil {
		t.Fatal("protectGostRuntimeRollback must not install no-op restore callback for empty desired services")
	}
	// Even if a restore callback was pre-installed, tryGostAdditiveSync must clear it on empty services.
	tx.setRuntimeRestore(gostCfg, func() bool { return true })
	handled, err := tryGostAdditiveSync(runtimeServiceName, gostCfg, tx)
	if err != nil || !handled {
		t.Fatalf("tryGostAdditiveSync empty config = (%v, %v), want (true, nil)", handled, err)
	}
	if tx.backups[0].restoreRuntime != nil {
		t.Fatal("tryGostAdditiveSync on empty config did not clear no-op restoreRuntime callback")
	}
	if !killed {
		t.Fatal("tryGostAdditiveSync on empty config did not stop orphan GOST runtime")
	}
	tx.commit()

	// Part C (#7): syncGostRuntimeNative with forceRestart=true must skip additive
	// sync (0 API hits), clear restoreRuntime, and remove .sha256 on empty config.
	alive = true
	killed = false
	apiHits.Store(0)
	_ = os.WriteFile(gostCfg+".sha256", []byte("sha256:stale"), 0600)
	tx2, err := applyManagedConfigs([]managedConfigSpec{{
		Path:          gostCfg,
		ServiceName:   runtimeServiceName,
		Format:        "json",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(emptyCfg)),
	}})
	if err != nil {
		t.Fatal(err)
	}
	tx2.setRuntimeRestore(gostCfg, func() bool { return true })
	msg := &actionMessage{}
	if ok := syncGostRuntimeNative(tx2, true, msg); !ok {
		t.Fatalf("syncGostRuntimeNative(forceRestart=true) failed: %s", msg.get())
	}
	if apiHits.Load() != 0 {
		t.Fatalf("forceRestart invoked GOST additive API %d times; expected 0", apiHits.Load())
	}
	if tx2.backups[0].restoreRuntime != nil {
		t.Fatal("forceRestart left restoreRuntime populated on transaction")
	}
	if !killed {
		t.Fatal("forceRestart did not stop/reclaim empty GOST runtime")
	}
	if _, err := os.Stat(gostCfg + ".sha256"); !os.IsNotExist(err) {
		t.Fatalf("forceRestart did not remove .sha256 on empty GOST config: err=%v", err)
	}
	tx2.commit()
}

// Round 2 Fix #4: Back-to-back supervisor crashes during rehydration must not
// drop the wakeup; triggerDynamicRealmRehydrate converges to the latest generation.
func TestRound2DynamicRealmRehydrateBackToBackCrashConverges(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix domain socket test")
	}
	tmpDir, err := os.MkdirTemp("/tmp", "jf-r2-rehyd-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	prevAPIDir := realmAPIDir
	realmAPIDir = tmpDir
	realmRuntimeMu.Lock()
	prevTracked := realmDynamicEndpoints
	prevGen := realmDynamicSyncedGeneration
	realmDynamicEndpoints = map[string]PortForwardSpec{
		"jf-port-28555-tcp": {
			RuleID:     55,
			Tool:       "realm",
			Protocol:   "tcp",
			ListenPort: 28555,
			TargetHost: "192.0.2.55",
			TargetPort: 443,
		},
	}
	realmDynamicSyncedGeneration = 1
	realmRuntimeMu.Unlock()
	realmRehydrateInFlight.Store(false)
	realmRehydratePending.Store(false)

	t.Cleanup(func() {
		processSupervisor.mu.Lock()
		delete(processSupervisor.processes, realmRuntimeServiceName)
		processSupervisor.mu.Unlock()
		realmAPIDir = prevAPIDir
		realmRuntimeMu.Lock()
		realmDynamicEndpoints = prevTracked
		realmDynamicSyncedGeneration = prevGen
		realmRuntimeMu.Unlock()
		realmRehydrateInFlight.Store(false)
		realmRehydratePending.Store(false)
	})

	sockPath := realmSharedSocketPath()
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var mu sync.Mutex
	live := map[string]realmEndpointSnapshot{}
	var putCount atomic.Int32

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		n := len(live)
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "endpoints": n})
	})
	mux.HandleFunc("/endpoints/", func(w http.ResponseWriter, r *http.Request) {
		epID := strings.TrimPrefix(r.URL.Path, "/endpoints/")
		if r.Method == http.MethodPut {
			var body realmAPIEndpointConf
			_ = json.NewDecoder(r.Body).Decode(&body)
			n := putCount.Add(1)
			if n == 1 {
				// Simulate a second crash-restart occurring WHILE pass 1 is in flight!
				processSupervisor.mu.Lock()
				processSupervisor.processes[realmRuntimeServiceName].generation = 3
				processSupervisor.mu.Unlock()
				mu.Lock()
				live = map[string]realmEndpointSnapshot{}
				mu.Unlock()
				// Second onRestart callback fires concurrently while pass 1 owns realmRehydrateInFlight.
				go triggerDynamicRealmRehydrate()
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 0})
				return
			}
			mu.Lock()
			live[epID] = realmEndpointSnapshot{ID: epID, Listen: body.Listen, Remote: body.Remote, TCPListening: true}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0})
		}
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	processSupervisor.mu.Lock()
	processSupervisor.processes[realmRuntimeServiceName] = &supervisedProcess{
		name:       realmRuntimeServiceName,
		running:    true,
		generation: 2,
	}
	processSupervisor.mu.Unlock()

	triggerDynamicRealmRehydrate()

	realmRuntimeMu.Lock()
	syncedGen := realmDynamicSyncedGeneration
	realmRuntimeMu.Unlock()
	mu.Lock()
	_, restored := live["jf-port-28555-tcp"]
	mu.Unlock()
	if syncedGen != 3 || !restored || putCount.Load() < 2 {
		t.Fatalf("back-to-back crash lost rehydrate wakeup: syncedGen=%d restored=%v putCount=%d", syncedGen, restored, putCount.Load())
	}
}

// Round 2 Fix #5: Mixed IPv4 source + IPv6 destination must encode as IPv6
// (AF_INET6 / TCP6 with ::ffff:<ipv4>) in both PROXY protocol v1 and v2.
func TestRound2ProxyProtocolMixedIPv4SrcIPv6Dst(t *testing.T) {
	info := proxyProtocolInfo{
		SourceIP:   "198.51.100.10",
		SourcePort: 51443,
		DestIP:     "2001:db8::1",
		DestPort:   8443,
	}

	v2 := buildProxyProtocol(2, info, nil, nil, nil)
	if len(v2) != 52 || v2[13] != 0x21 {
		t.Fatalf("expected 52-byte AF_INET6 v2 header (0x21), got len=%d fam=0x%02x", len(v2), v2[13])
	}
	parsedV2, _, ok, err := consumeProxyProtocol(v2)
	if err != nil || !ok {
		t.Fatalf("consumeProxyProtocol(v2) failed: ok=%v err=%v", ok, err)
	}
	if parsedV2.SourceIP != "198.51.100.10" || parsedV2.DestIP != "2001:db8::1" || parsedV2.SourcePort != 51443 || parsedV2.DestPort != 8443 {
		t.Fatalf("v2 mixed IPv4->IPv6 corrupted addresses: %+v", parsedV2)
	}

	v1 := buildProxyProtocolV1(info, nil, nil, nil)
	wantV1 := "PROXY TCP6 ::ffff:198.51.100.10 2001:db8::1 51443 8443\r\n"
	if v1 != wantV1 {
		t.Fatalf("v1 mixed IPv4->IPv6 = %q, want %q", v1, wantV1)
	}
	parsedV1, _, ok, err := consumeProxyProtocol([]byte(v1))
	if err != nil || !ok {
		t.Fatalf("consumeProxyProtocol(v1) failed: ok=%v err=%v", ok, err)
	}
	if parsedV1.SourceIP != "::ffff:198.51.100.10" || !net.ParseIP(parsedV1.SourceIP).Equal(net.ParseIP("198.51.100.10")) || parsedV1.DestIP != "2001:db8::1" || parsedV1.SourcePort != 51443 || parsedV1.DestPort != 8443 {
		t.Fatalf("v1 mixed IPv4->IPv6 round-trip mismatch: %+v", parsedV1)
	}
}

// Round 2 Fix #6: managedConfigTransaction.rollbackLocked must resolve empty
// ServiceName via normalizedGostManagedServiceName(Path) so GOST is cleaned up.
func TestRound2ManagedConfigRollbackResolvesEmptyGostServiceName(t *testing.T) {
	tmpDir := t.TempDir()
	prevRuntimeCfg := runtimeConfigPath
	prevOrphanRuntimeCfg := orphanGostRuntimeConfigPath
	prevAllowedRoots := managedConfigAllowedRoots
	prevStateDir := agentStateDir
	prevListProcs := listOSProcessesFn
	prevKillOrphan := killOrphanPIDFn
	prevAliveOrphan := isOrphanPIDAliveFn

	gostCfg := filepath.Join(tmpDir, "gost.json")
	runtimeConfigPath = gostCfg
	orphanGostRuntimeConfigPath = gostCfg
	managedConfigAllowedRoots = []string{tmpDir}
	agentStateDir = tmpDir

	t.Cleanup(func() {
		cacheManagedServiceActivity(runtimeServiceName, false)
		runtimeConfigPath = prevRuntimeCfg
		orphanGostRuntimeConfigPath = prevOrphanRuntimeCfg
		managedConfigAllowedRoots = prevAllowedRoots
		agentStateDir = prevStateDir
		listOSProcessesFn = prevListProcs
		killOrphanPIDFn = prevKillOrphan
		isOrphanPIDAliveFn = prevAliveOrphan
	})

	const orphanPID = 43001
	alive := true
	killed := false
	isOrphanPIDAliveFn = func(pid int) bool { return pid == orphanPID && alive }
	killOrphanPIDFn = func(pid int, _ syscall.Signal) error {
		if pid == orphanPID {
			killed = true
			alive = false
		}
		return nil
	}
	listOSProcessesFn = func() []osProcessEntry {
		if !alive {
			return nil
		}
		return []osProcessEntry{{
			PID:  orphanPID,
			Exe:  "/usr/local/bin/justforward-runtime",
			Args: []string{"/usr/local/bin/justforward-runtime", "-C", gostCfg},
		}}
	}

	tx, err := applyManagedConfigs([]managedConfigSpec{{
		Path:          gostCfg,
		ServiceName:   "", // intentionally empty — must resolve via Path!
		Format:        "json",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(`{"services":[]}`)),
	}})
	if err != nil {
		t.Fatal(err)
	}
	cacheManagedServiceActivity(runtimeServiceName, true)

	if !tx.rollback() {
		t.Fatal("tx.rollback() returned false")
	}
	if !killed {
		t.Fatal("rollback with empty ServiceName did not clean up GOST runtime service")
	}
	if active, ok := cachedManagedServiceActivity(runtimeServiceName); !ok || active {
		t.Fatalf("rollback with empty ServiceName left GOST activity cache active: active=%v ok=%v", active, ok)
	}
}

// Round 2 Fix #8: rustDataplaneClient.stop() must wait for cmd.Wait() and
// processAlive=false before returning so immediate fallback binds do not hit EADDRINUSE.
func TestRound2RustDataplaneStopWaitsForProcessExit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX script subprocess test")
	}
	tmpDir := t.TempDir()
	script := filepath.Join(tmpDir, "stubborn-dataplane.sh")
	// Deliberately ignore stdin EOF / shutdown JSON so stop() must escalate to Kill()
	// and wait for readLoopWithExited to finish cmd.Wait() + processAlive=false.
	if err := os.WriteFile(script, []byte("#!/bin/sh\nexec sleep 30\n"), 0700); err != nil {
		t.Fatal(err)
	}

	client := &rustDataplaneClient{
		binaryPath:  script,
		pending:     map[uint64]chan rustDataplaneMessage{},
		activeRules: map[string]guardRule{},
	}
	client.enabled.Store(true)
	client.mu.Lock()
	err := client.ensureStartedLocked()
	exited := client.exited
	client.mu.Unlock()
	if err != nil {
		t.Fatalf("ensureStartedLocked failed: %v", err)
	}
	if !client.processAlive.Load() || exited == nil {
		t.Fatal("expected running child process and non-nil exited channel")
	}

	start := time.Now()
	client.stop()
	elapsed := time.Since(start)

	if client.processAlive.Load() {
		t.Fatal("stop() returned while processAlive was still true")
	}
	select {
	case <-exited:
	default:
		t.Fatal("stop() returned before readLoopWithExited closed exited channel after cmd.Wait()")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("stop() took unexpectedly long (%s)", elapsed)
	}
}

// Round 2 Fix #9: Empty connection limits on unprivileged LXC/Docker containers
// must return nil without invoking nft, while non-empty specs still fail loudly.
func TestRound2SyncConnectionLimitsSkipsEmptyOnUnprivilegedContainer(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fake nft binary test")
	}
	prevUnavailable := kernelTrafficUnavailable
	t.Cleanup(func() { kernelTrafficUnavailable = prevUnavailable })
	kernelTrafficUnavailable = func() bool { return true }

	tmpDir := t.TempDir()
	marker := filepath.Join(tmpDir, "nft-called")
	fakeNFT := filepath.Join(tmpDir, "nft")
	body := fmt.Sprintf("#!/bin/sh\ntouch %q\necho 'Operation not permitted' >&2\nexit 1\n", marker)
	if err := os.WriteFile(fakeNFT, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", tmpDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	if err := syncConnectionLimits(nil, false); err != nil {
		t.Fatalf("expected empty syncConnectionLimits on unprivileged container to return nil, got: %v", err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("empty syncConnectionLimits unexpectedly invoked nft on unprivileged container")
	}

	if err := syncConnectionLimits([]connectionLimitSpec{{
		UserID:         1,
		MaxConnections: 4,
		TCPPorts:       []int{18080},
	}}, false); err == nil {
		t.Fatal("expected non-empty syncConnectionLimits to return error when nft fails with EPERM")
	}
}

// Round 2 Fix #10: source_analytics.go must resolve conntrack via
// resolveConntrackExecutable() (handling systemd/cron minimal PATH).
func TestRound2SourceAnalyticsUsesResolveConntrackExecutable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fake conntrack CLI test")
	}
	if _, err := os.Stat("/proc/net/nf_conntrack"); err == nil {
		t.Skip("/proc/net/nf_conntrack exists on host; CLI fallback not exercised")
	}
	if _, err := os.Stat("/proc/net/ip_conntrack"); err == nil {
		t.Skip("/proc/net/ip_conntrack exists on host; CLI fallback not exercised")
	}

	prevEnabled := sourceAnalyticsEnabled.Load()
	prevSampler := sourceSampler
	prevLookPath := ipLimitLookPath
	prevIsExec := ipLimitIsExecutable
	t.Cleanup(func() {
		sourceAnalyticsEnabled.Store(prevEnabled)
		sourceSampler = prevSampler
		ipLimitLookPath = prevLookPath
		ipLimitIsExecutable = prevIsExec
	})

	sourceAnalyticsEnabled.Store(true)
	sourceSampler = sourceAnalyticsSampler{}
	states := []localRuleState{{Port: "18080", RuleID: 7, ForwardType: "gost", Protocol: "tcp"}}

	// 1. When resolveConntrackExecutable reports unavailable, return ("unavailable").
	var lookedUpName string
	ipLimitLookPath = func(name string) (string, error) {
		lookedUpName = name
		return "", errors.New("not in PATH")
	}
	ipLimitIsExecutable = func(string) bool { return false }

	rows, status := collectSourceAnalytics(states)
	if lookedUpName != "conntrack" {
		t.Fatalf("expected resolveConntrackExecutable to look up %q, got %q", "conntrack", lookedUpName)
	}
	if status != "unavailable" || len(rows) != 0 {
		t.Fatalf("expected unavailable when conntrack unresolved, got status=%q rows=%v", status, rows)
	}

	// 2. When resolveConntrackExecutable finds an executable via fallback path,
	// collectSourceAnalytics executes it and samples visitor flows.
	tmpDir := t.TempDir()
	fakeConntrack := filepath.Join(tmpDir, "conntrack")
	line := "ipv4 2 tcp 6 100 ESTABLISHED src=203.0.113.42 dst=127.0.0.1 sport=51234 dport=18080 packets=1 bytes=128 src=127.0.0.1 dst=203.0.113.42 sport=18080 dport=51234 packets=1 bytes=256"
	script := fmt.Sprintf("#!/bin/sh\necho %q\n", line)
	if err := os.WriteFile(fakeConntrack, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	ipLimitLookPath = func(name string) (string, error) {
		if name == "conntrack" {
			return fakeConntrack, nil
		}
		return "", errors.New("unexpected lookup")
	}
	ipLimitIsExecutable = isExecutableFile
	sourceSampler = sourceAnalyticsSampler{}

	rows, status = collectSourceAnalytics(states)
	if status != "sampled" || len(rows) != 1 || rows[0]["ip"] != "203.0.113.42" {
		t.Fatalf("expected sampled row via resolved conntrack binary, got status=%q rows=%v", status, rows)
	}
}

// Round 3 Fix (#76 #2): reclaimOrphanedKindPortLanes must not treat "both" in
// laneSet (e.g. from realmRemovalLanes("tcp") == ["tcp", "both"]) as a wildcard
// that kills disjoint-protocol ("udp") orphaned Realm processes on the same port.
func TestRound3ReclaimOrphanedKindPortLanesPreservesDisjointProtocol(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process orphan reclaim test")
	}
	tmpDir := t.TempDir()
	prevOrphanRealmCfgDir := orphanManagedRealmConfigDir
	prevListProcs := listOSProcessesFn
	prevKillOrphan := killOrphanPIDFn
	prevAliveOrphan := isOrphanPIDAliveFn

	orphanManagedRealmConfigDir = tmpDir
	t.Cleanup(func() {
		orphanManagedRealmConfigDir = prevOrphanRealmCfgDir
		listOSProcessesFn = prevListProcs
		killOrphanPIDFn = prevKillOrphan
		isOrphanPIDAliveFn = prevAliveOrphan
	})

	const sharedPort = 29443
	tcpCfg := filepath.Join(tmpDir, fmt.Sprintf("realm-%d-tcp.toml", sharedPort))
	udpCfg := filepath.Join(tmpDir, fmt.Sprintf("realm-%d-udp.toml", sharedPort))
	bothCfg := filepath.Join(tmpDir, fmt.Sprintf("realm-%d-both.toml", sharedPort))
	for _, p := range []string{tcpCfg, udpCfg, bothCfg} {
		if err := os.WriteFile(p, []byte("[[endpoints]]\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}

	const (
		tcpPID  = 44001
		udpPID  = 44002
		bothPID = 44003
	)
	var mu sync.Mutex
	alive := map[int]bool{tcpPID: true, udpPID: true, bothPID: true}
	killed := map[int]bool{}
	isOrphanPIDAliveFn = func(pid int) bool {
		mu.Lock()
		defer mu.Unlock()
		return alive[pid]
	}
	killOrphanPIDFn = func(pid int, _ syscall.Signal) error {
		mu.Lock()
		killed[pid] = true
		alive[pid] = false
		mu.Unlock()
		return nil
	}
	listOSProcessesFn = func() []osProcessEntry {
		return []osProcessEntry{
			{PID: tcpPID, Exe: "/usr/local/bin/realm", Args: []string{"/usr/local/bin/realm", "-c", tcpCfg}},
			{PID: udpPID, Exe: "/usr/local/bin/realm", Args: []string{"/usr/local/bin/realm", "-c", udpCfg}},
			{PID: bothPID, Exe: "/usr/local/bin/realm", Args: []string{"/usr/local/bin/realm", "-c", bothCfg}},
		}
	}

	// 1. realmRemovalLanes("tcp") == ["tcp", "both"] must reclaim tcp & both,
	//    while preserving the disjoint udp orphan on the same port.
	reclaimOrphanedKindPortLanes("realm", sharedPort, realmRemovalLanes("tcp"), "test-r3-tcp")
	mu.Lock()
	if !killed[tcpPID] || !killed[bothPID] || killed[udpPID] {
		mu.Unlock()
		t.Fatalf("realmRemovalLanes(tcp) violated protocol isolation: killed=%v", killed)
	}
	// Reset all three processes for UDP check.
	alive = map[int]bool{tcpPID: true, udpPID: true, bothPID: true}
	killed = map[int]bool{}
	mu.Unlock()

	// 2. realmRemovalLanes("udp") == ["udp", "both"] must reclaim udp & both,
	//    while preserving the disjoint tcp orphan on the same port.
	reclaimOrphanedKindPortLanes("realm", sharedPort, realmRemovalLanes("udp"), "test-r3-udp")
	mu.Lock()
	if !killed[udpPID] || !killed[bothPID] || killed[tcpPID] {
		mu.Unlock()
		t.Fatalf("realmRemovalLanes(udp) violated protocol isolation: killed=%v", killed)
	}
	// Reset all three processes for BOTH check.
	alive = map[int]bool{tcpPID: true, udpPID: true, bothPID: true}
	killed = map[int]bool{}
	mu.Unlock()

	// 3. realmRemovalLanes("both") == ["tcp", "udp", "both"] must reclaim all three lanes.
	reclaimOrphanedKindPortLanes("realm", sharedPort, realmRemovalLanes("both"), "test-r3-both")
	mu.Lock()
	if !killed[tcpPID] || !killed[udpPID] || !killed[bothPID] {
		mu.Unlock()
		t.Fatalf("realmRemovalLanes(both) did not reclaim all lanes: killed=%v", killed)
	}
	mu.Unlock()
}
