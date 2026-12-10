package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func TestHelperOrphanPortHolder(t *testing.T) {
	if os.Getenv("JF_TEST_HELPER_PORT_HOLDER") != "1" {
		return
	}
	addr := os.Getenv("JF_TEST_HELPER_LISTEN_ADDR")
	readyFile := os.Getenv("JF_TEST_HELPER_READY_FILE")
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen %s: %v\n", addr, err)
		os.Exit(2)
	}
	defer ln.Close()
	if readyFile != "" {
		_ = os.WriteFile(readyFile, []byte(ln.Addr().String()), 0600)
	}
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	<-sigCh
	os.Exit(0)
}

func startRealOrphanPortHolder(t *testing.T) (pid int, port int, addr string) {
	t.Helper()
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("allocate port: %v", err)
	}
	targetAddr := probe.Addr().String()
	targetPort := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	readyFile := filepath.Join(t.TempDir(), "ready")
	cmd := exec.Command(exe, "-test.run=^TestHelperOrphanPortHolder$")
	cmd.Env = append(os.Environ(),
		"JF_TEST_HELPER_PORT_HOLDER=1",
		"JF_TEST_HELPER_LISTEN_ADDR="+targetAddr,
		"JF_TEST_HELPER_READY_FILE="+readyFile,
	)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper: %v", err)
	}
	// Reap child in background as soon as it exits so it never lingers as a zombie.
	go func() { _ = cmd.Wait() }()
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
	})

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if raw, readErr := os.ReadFile(readyFile); readErr == nil && len(raw) > 0 {
			return cmd.Process.Pid, targetPort, targetAddr
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("helper process did not bind %s in time", targetAddr)
	return 0, 0, ""
}

func TestClassifyOrphanedManagedProcessesStrictlyMatchesJustForwardConfigs(t *testing.T) {
	cases := []struct {
		name      string
		entry     osProcessEntry
		wantMatch bool
		wantKind  string
		wantSvc   string
		wantPort  int
		wantProto string
		wantLeg   bool
	}{
		{
			name:      "main gost runtime",
			entry:     osProcessEntry{PID: 101, Exe: "/usr/local/bin/justforward-runtime", Args: []string{"/usr/local/bin/justforward-runtime", "-C", runtimeConfigPath}},
			wantMatch: true, wantKind: "gost", wantSvc: runtimeServiceName,
		},
		{
			name:      "tunnel gost runtime",
			entry:     osProcessEntry{PID: 102, Args: []string{"/usr/local/bin/gost", "-C=" + tunnelRuntimeConfigPath}},
			wantMatch: true, wantKind: "gost", wantSvc: tunnelRuntimeServiceName,
		},
		{
			name:      "legacy gost config",
			entry:     osProcessEntry{PID: 103, Args: []string{"gost", "-C", legacyGostConfigPath}},
			wantMatch: true, wantKind: "gost", wantSvc: runtimeServiceName, wantLeg: true,
		},
		{
			name:      "unrelated custom gost ignored",
			entry:     osProcessEntry{PID: 104, Args: []string{"/usr/local/bin/gost", "-C", "/opt/other/gost.json"}},
			wantMatch: false,
		},
		{
			name:      "jailed realm per-port toml",
			entry:     osProcessEntry{PID: 105, Args: []string{"/usr/local/bin/realm", "-c", filepath.Join(orphanManagedRealmConfigDir, "realm-23456-both.toml")}},
			wantMatch: true, wantKind: "realm", wantSvc: "justforward-realm-both-23456", wantPort: 23456, wantProto: "both",
		},
		{
			name:      "jailed realm tunnel exit",
			entry:     osProcessEntry{PID: 106, Args: []string{"/usr/local/bin/realm", "-c", orphanRealmTunnelExitConfigPath}},
			wantMatch: true, wantKind: "realm-tunnel", wantSvc: realmTunnelExitServiceName,
		},
		{
			name:      "unrelated user realm config ignored",
			entry:     osProcessEntry{PID: 107, Args: []string{"/usr/local/bin/realm", "-c", "/root/my-realm.toml"}},
			wantMatch: false,
		},
		{
			name:      "managed socat tcp6 listener",
			entry:     osProcessEntry{PID: 108, Args: []string{"/usr/bin/socat", "TCP6-LISTEN:34567,fork,reuseaddr,backlog=128,ipv6only=0", "TCP:198.51.100.2:443"}},
			wantMatch: true, wantKind: "socat", wantSvc: "justforward-socat-tcp-34567", wantPort: 34567, wantProto: "tcp",
		},
		{
			name:      "managed socat udp4 listener",
			entry:     osProcessEntry{PID: 109, Args: []string{"/usr/bin/socat", "UDP4-LISTEN:34568,fork,reuseaddr", "UDP:198.51.100.2:53"}},
			wantMatch: true, wantKind: "socat", wantSvc: "justforward-socat-udp-34568", wantPort: 34568, wantProto: "udp",
		},
		{
			name:      "managed socat ipv6 dial target",
			entry:     osProcessEntry{PID: 111, Args: []string{"/usr/bin/socat", "TCP6-LISTEN:34569,bind=[::1],fork,reuseaddr,backlog=128", "TCP6:[2001:db8::2]:443"}},
			wantMatch: true, wantKind: "socat", wantSvc: "justforward-socat-tcp-34569", wantPort: 34569, wantProto: "tcp",
		},
		{
			name:      "unrelated socat unix socket relay ignored",
			entry:     osProcessEntry{PID: 110, Args: []string{"/usr/bin/socat", "UNIX-LISTEN:/tmp/docker.sock,fork", "STDIO"}},
			wantMatch: false,
		},
		{
			name:      "unrelated socat tcp-to-unix docker socket proxy ignored",
			entry:     osProcessEntry{PID: 112, Args: []string{"/usr/bin/socat", "TCP4-LISTEN:2375,fork,reuseaddr", "UNIX-CONNECT:/var/run/docker.sock"}},
			wantMatch: false,
		},
		{
			name:      "unrelated socat tcp-to-exec relay ignored",
			entry:     osProcessEntry{PID: 113, Args: []string{"/usr/bin/socat", "TCP4-LISTEN:8080,fork,reuseaddr", "EXEC:/bin/cat"}},
			wantMatch: false,
		},
		{
			name:      "unrelated socat with extra flags ignored",
			entry:     osProcessEntry{PID: 114, Args: []string{"/usr/bin/socat", "-d", "TCP4-LISTEN:8080,fork,reuseaddr", "TCP:198.51.100.2:80"}},
			wantMatch: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := classifyOrphanedManagedProcess(tc.entry)
			if ok != tc.wantMatch {
				t.Fatalf("classify ok=%v, want %v (got=%+v)", ok, tc.wantMatch, got)
			}
			if !ok {
				return
			}
			if got.Kind != tc.wantKind || got.ServiceName != tc.wantSvc || got.Port != tc.wantPort || got.Protocol != tc.wantProto || got.Legacy != tc.wantLeg {
				t.Fatalf("classify mismatch: got=%+v", got)
			}
		})
	}
}

func TestReconcileOrphanedManagedProcessesReclaimsWedgedPortAndPreservesDesiredAndGuardBackends(t *testing.T) {
	realmDir := t.TempDir()
	prevRealmDir := orphanManagedRealmConfigDir
	orphanManagedRealmConfigDir = realmDir
	t.Cleanup(func() { orphanManagedRealmConfigDir = prevRealmDir })

	wedgedPID, wedgedPort, wedgedAddr := startRealOrphanPortHolder(t)
	desiredPID, desiredPort, _ := startRealOrphanPortHolder(t)
	guardBackendPID, guardBackendPort, _ := startRealOrphanPortHolder(t)

	// Confirm the orphaned process is genuinely holding wedgedAddr right now.
	if ln, err := net.Listen("tcp", wedgedAddr); err == nil {
		_ = ln.Close()
		t.Fatalf("expected %s to be occupied by orphan PID %d", wedgedAddr, wedgedPID)
	}

	staleToml := filepath.Join(realmDir, fmt.Sprintf("realm-%d-tcp.toml", wedgedPort))
	keptToml := filepath.Join(realmDir, fmt.Sprintf("realm-%d-tcp.toml", desiredPort))
	if err := os.WriteFile(staleToml, []byte("[[endpoints]]\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keptToml, []byte("[[endpoints]]\n"), 0600); err != nil {
		t.Fatal(err)
	}

	prevList := listOSProcessesFn
	listOSProcessesFn = func() []osProcessEntry {
		return []osProcessEntry{
			{PID: wedgedPID, Args: []string{"/usr/local/bin/realm", "-c", staleToml}},
			{PID: desiredPID, Args: []string{"/usr/local/bin/realm", "-c", keptToml}},
			{PID: guardBackendPID, Args: []string{"/usr/bin/socat", fmt.Sprintf("TCP4-LISTEN:%d,fork,reuseaddr,backlog=128", guardBackendPort), "TCP:127.0.0.1:8080"}},
		}
	}
	t.Cleanup(func() { listOSProcessesFn = prevList })

	reconcileOrphanedManagedProcesses(
		[]runningRule{{RuleID: 1, SourcePort: desiredPort, ForwardType: "realm", Protocol: "tcp"}},
		[]guardRule{{RuleID: 2, ListenPort: 29991, BackendPort: guardBackendPort, BackendForwardType: "socat", Protocol: "tcp"}},
		nil,
		nil,
	)

	// Wedged orphan must be terminated, stale TOML removed, and TCP port immediately bindable!
	deadline := time.Now().Add(3 * time.Second)
	bound := false
	for time.Now().Before(deadline) {
		if ln, err := net.Listen("tcp", wedgedAddr); err == nil {
			_ = ln.Close()
			bound = true
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if !bound {
		t.Fatalf("wedged port %s was NOT reclaimed after reconcileOrphanedManagedProcesses", wedgedAddr)
	}
	if _, err := os.Stat(staleToml); !os.IsNotExist(err) {
		t.Fatalf("expected stale realm config %s to be removed", staleToml)
	}

	// Desired realm rule and guard backend socat MUST stay alive.
	if !isOSPIDRunningDefault(desiredPID) {
		t.Fatal("desired realm process was wrongly killed")
	}
	if !isOSPIDRunningDefault(guardBackendPID) {
		t.Fatal("active protocol guard socat backend was wrongly killed")
	}
	if _, err := os.Stat(keptToml); err != nil {
		t.Fatalf("desired realm config %s was wrongly removed: %v", keptToml, err)
	}
}

func TestPrepareGostRuntimeBeforeSyncAdoptsHealthySocketAndReclaimsDeadOrConflictingOrphans(t *testing.T) {
	// Use short /tmp path so Unix socket path stays well within 104-byte sun_path limit on macOS.
	shortDir, err := os.MkdirTemp("/tmp", "jf-sup-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortDir) })

	cfgDir := filepath.Join(shortDir, "runtime")
	realmDir := filepath.Join(shortDir, "realm")
	apiDir := filepath.Join(shortDir, "api")
	for _, d := range []string{cfgDir, realmDir, apiDir} {
		if mkErr := os.MkdirAll(d, 0700); mkErr != nil {
			t.Fatal(mkErr)
		}
	}
	gostCfgPath := filepath.Join(cfgDir, "gost.json")
	sockPath := filepath.Join(apiDir, runtimeServiceName+".sock")

	prevRoots := managedConfigAllowedRoots
	prevGostCfg := orphanGostRuntimeConfigPath
	prevAPIDir := orphanGostAPIDir
	prevRealmDir := orphanManagedRealmConfigDir
	managedConfigAllowedRoots = append([]string{cfgDir, realmDir}, prevRoots...)
	orphanGostRuntimeConfigPath = gostCfgPath
	orphanGostAPIDir = apiDir
	orphanManagedRealmConfigDir = realmDir
	t.Cleanup(func() {
		managedConfigAllowedRoots = prevRoots
		orphanGostRuntimeConfigPath = prevGostCfg
		orphanGostAPIDir = prevAPIDir
		orphanManagedRealmConfigDir = prevRealmDir
		cacheManagedServiceActivity(runtimeServiceName, false)
	})

	healthyGostPID, _, _ := startRealOrphanPortHolder(t)
	conflictRealmPID, conflictPort, conflictAddr := startRealOrphanPortHolder(t)

	// Start a mock Unix-domain GOST API server representing the healthy surviving justforward-runtime.
	unixLn, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix %s: %v", sockPath, err)
	}
	var healthyMode = true
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !healthyMode {
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, `{"services":[{"name":"svc-1","status":{"state":"failed"}}]}`)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, fmt.Sprintf(`{"api":{"addr":"unix://%s"},"services":[{"name":"svc-1","addr":":18080"}]}`, sockPath))
		}),
	}
	go func() { _ = srv.Serve(unixLn) }()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = unixLn.Close()
	})

	prevCfgBytes, _ := json.Marshal(map[string]any{
		"api":      map[string]any{"addr": "unix://" + sockPath},
		"services": []any{map[string]any{"name": "svc-1", "addr": ":18080"}},
	})
	if err := os.WriteFile(gostCfgPath, prevCfgBytes, 0600); err != nil {
		t.Fatal(err)
	}

	conflictRealmToml := filepath.Join(realmDir, fmt.Sprintf("realm-%d-tcp.toml", conflictPort))
	_ = os.WriteFile(conflictRealmToml, []byte("[[endpoints]]\n"), 0600)

	prevList := listOSProcessesFn
	listOSProcessesFn = func() []osProcessEntry {
		var entries []osProcessEntry
		if isOSPIDRunningDefault(healthyGostPID) {
			entries = append(entries, osProcessEntry{
				PID:  healthyGostPID,
				Args: []string{"/usr/local/bin/justforward-runtime", "-C", gostCfgPath},
			})
		}
		if isOSPIDRunningDefault(conflictRealmPID) {
			entries = append(entries, osProcessEntry{
				PID:  conflictRealmPID,
				Args: []string{"/usr/local/bin/realm", "-c", conflictRealmToml},
			})
		}
		return entries
	}
	t.Cleanup(func() { listOSProcessesFn = prevList })

	// 1. Healthy surviving GOST runtime is recognized as active for seamless adoption.
	cacheManagedServiceActivity(runtimeServiceName, false)
	invalidateLocalRuntimeReadinessCache()
	if !hasHealthyAdoptedUnmanagedService(runtimeServiceName) {
		t.Fatal("expected healthy surviving unmanaged GOST runtime with live Unix socket to be recognized")
	}

	// 2. prepareGostRuntimeBeforeSync preserves healthy GOST runtime while reclaiming
	//    the orphaned realm process wedging conflictPort!
	desiredBytes, _ := json.Marshal(map[string]any{
		"api": map[string]any{"addr": "unix://" + sockPath},
		"services": []any{
			map[string]any{"name": "svc-1", "addr": ":18080"},
			map[string]any{"name": "svc-2", "addr": fmt.Sprintf(":%d", conflictPort)},
		},
	})
	tx, err := applyManagedConfigs([]managedConfigSpec{{
		Path:          gostCfgPath,
		ServiceName:   runtimeServiceName,
		Format:        "json",
		ContentBase64: base64.StdEncoding.EncodeToString(desiredBytes),
	}})
	if err != nil {
		t.Fatalf("applyManagedConfigs: %v", err)
	}
	prepareGostRuntimeBeforeSync(tx, false)
	tx.commit()

	if !isOSPIDRunningDefault(healthyGostPID) {
		t.Fatal("healthy surviving GOST runtime MUST NOT be killed during seamless additive sync")
	}
	if isOSPIDRunningDefault(conflictRealmPID) {
		t.Fatal("conflicting orphaned realm holding desired GOST port should have been terminated")
	}
	if ln, listenErr := net.Listen("tcp", conflictAddr); listenErr != nil {
		t.Fatalf("expected reclaimed port %s to be bindable: %v", conflictAddr, listenErr)
	} else {
		_ = ln.Close()
	}

	// 3. When the surviving GOST listener becomes unhealthy (requiring restart),
	//    prepareGostRuntimeBeforeSync terminates the unmanaged orphan so the new
	//    supervised runtime can bind cleanly without EADDRINUSE.
	healthyMode = false
	txUnhealthy, err := applyManagedConfigs([]managedConfigSpec{{
		Path:          gostCfgPath,
		ServiceName:   runtimeServiceName,
		Format:        "json",
		ContentBase64: base64.StdEncoding.EncodeToString(desiredBytes),
	}})
	if err != nil {
		t.Fatalf("applyManagedConfigs unhealthy: %v", err)
	}
	prepareGostRuntimeBeforeSync(txUnhealthy, false)
	txUnhealthy.commit()

	if isOSPIDRunningDefault(healthyGostPID) {
		t.Fatal("unhealthy unmanaged GOST runtime must be terminated before full restart")
	}
}

func TestCleanupNonGostBackendsAndDirectRemoveReclaimBoundOrphanPorts(t *testing.T) {
	realmDir := t.TempDir()
	prevRealmDir := orphanManagedRealmConfigDir
	prevForwardExec := forwardExecCommand
	orphanManagedRealmConfigDir = realmDir
	forwardExecCommand = func(_ context.Context, _ string, _ ...string) ([]byte, error) {
		return nil, nil
	}
	t.Cleanup(func() {
		orphanManagedRealmConfigDir = prevRealmDir
		forwardExecCommand = prevForwardExec
	})

	guardOrphanPID, guardPort, guardAddr := startRealOrphanPortHolder(t)
	socatOrphanPID, socatPort, socatAddr := startRealOrphanPortHolder(t)
	dockerProxyPID, _, _ := startRealOrphanPortHolder(t)

	guardToml := filepath.Join(realmDir, fmt.Sprintf("realm-%d-both.toml", guardPort))
	if err := os.WriteFile(guardToml, []byte("[[endpoints]]\n"), 0600); err != nil {
		t.Fatal(err)
	}

	prevList := listOSProcessesFn
	listOSProcessesFn = func() []osProcessEntry {
		var entries []osProcessEntry
		if isOSPIDRunningDefault(guardOrphanPID) {
			entries = append(entries, osProcessEntry{
				PID:  guardOrphanPID,
				Args: []string{"/usr/local/bin/realm", "-c", guardToml},
			})
		}
		if isOSPIDRunningDefault(socatOrphanPID) {
			entries = append(entries, osProcessEntry{
				PID:  socatOrphanPID,
				Args: []string{"/usr/bin/socat", fmt.Sprintf("TCP4-LISTEN:%d,fork,reuseaddr,backlog=128", socatPort), "TCP:127.0.0.1:8080"},
			})
		}
		if isOSPIDRunningDefault(dockerProxyPID) {
			entries = append(entries, osProcessEntry{
				PID:  dockerProxyPID,
				Args: []string{"/usr/bin/socat", fmt.Sprintf("TCP4-LISTEN:%d,fork,reuseaddr", socatPort), "UNIX-CONNECT:/var/run/docker.sock"},
			})
		}
		return entries
	}
	t.Cleanup(func() { listOSProcessesFn = prevList })

	// 1. cleanupNonGostBackendsForPort (invoked by prepareProtocolGuardPort on SSE push)
	//    must terminate the unsupervised realm process holding guardPort so Protocol Guard can bind!
	cleanupNonGostBackendsForPort(901, guardPort, "both")
	if isOSPIDRunningDefault(guardOrphanPID) {
		t.Fatal("expected cleanupNonGostBackendsForPort to terminate orphaned realm process")
	}
	if ln, err := net.Listen("tcp", guardAddr); err != nil {
		t.Fatalf("expected guardPort %s bindable after cleanupNonGostBackendsForPort: %v", guardAddr, err)
	} else {
		_ = ln.Close()
	}

	// 2. removeSocatForwardForPort must terminate the managed socat orphan while preserving
	//    the unrelated TCP4-LISTEN -> UNIX-CONNECT:/var/run/docker.sock process even on the same port number!
	removeSocatForwardForPort(socatPort, "tcp")
	if isOSPIDRunningDefault(socatOrphanPID) {
		t.Fatal("expected removeSocatForwardForPort to terminate orphaned managed socat process")
	}
	if !isOSPIDRunningDefault(dockerProxyPID) {
		t.Fatal("unrelated socat TCP->UNIX Docker socket proxy must NOT be killed")
	}
	if ln, err := net.Listen("tcp", socatAddr); err != nil {
		t.Fatalf("expected socatPort %s bindable after removeSocatForwardForPort: %v", socatAddr, err)
	} else {
		_ = ln.Close()
	}
}

func TestSocatNarrowingReapsDroppedLaneAndPreservesDisjointSiblings(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process supervisor test")
	}

	t.Run("cleanupStaleRuntimeBeforeApply reaps dropped socat lane while keeping surviving lane and disjoint siblings", func(t *testing.T) {
		prevStateDir := agentStateDir
		prevReadinessFn := readLocalRuntimeReadinessFn
		prevListOS := listOSProcessesFn
		agentStateDir = t.TempDir()
		listOSProcessesFn = func() []osProcessEntry { return nil }
		t.Cleanup(func() {
			agentStateDir = prevStateDir
			readLocalRuntimeReadinessFn = prevReadinessFn
			listOSProcessesFn = prevListOS
			invalidateLocalRuntimeReadinessCache()
		})

		port := reserveFreeTCPPort(t)
		siblingPort := reserveFreeTCPPort(t)
		for siblingPort == port {
			siblingPort = reserveFreeTCPPort(t)
		}

		readLocalRuntimeReadinessFn = func() localRuntimeReadiness {
			return localRuntimeReadiness{
				serviceActiveCache: map[string]bool{},
				listenSnapshot: &runtimeListenSnapshot{
					tcpPorts: map[int][]string{
						port:        {fmt.Sprintf(`tcp LISTEN 0 128 *:%d *:* users:(("socat",pid=11,fd=3))`, port)},
						siblingPort: {fmt.Sprintf(`tcp LISTEN 0 128 *:%d *:* users:(("socat",pid=12,fd=3))`, siblingPort)},
					},
					udpPorts: map[int][]string{
						port:        {fmt.Sprintf(`udp UNCONN 0 0 *:%d *:* users:(("socat",pid=13,fd=3))`, port)},
						siblingPort: {fmt.Sprintf(`udp UNCONN 0 0 *:%d *:* users:(("socat",pid=14,fd=3))`, siblingPort)},
					},
					usable: true,
				},
			}
		}

		tcpSvc := socatProcessName(port, "tcp")
		udpSvc := socatProcessName(port, "udp")
		sibTCPSvc := socatProcessName(siblingPort, "tcp")
		t.Cleanup(func() {
			processSupervisor.stop(tcpSvc)
			processSupervisor.stop(udpSvc)
			processSupervisor.stop(sibTCPSvc)
			unmarkSocatPortOwned(port)
			unmarkSocatPortOwned(siblingPort)
		})

		// 1. Narrowing both -> tcp must reap udp while keeping tcp active without restart.
		if err := processSupervisor.startOrUpdate(tcpSvc, "/bin/sh", []string{"-c", "sleep 30"}, "sig-tcp"); err != nil {
			t.Fatalf("start %s: %v", tcpSvc, err)
		}
		if err := processSupervisor.startOrUpdate(udpSvc, "/bin/sh", []string{"-c", "sleep 30"}, "sig-udp"); err != nil {
			t.Fatalf("start %s: %v", udpSvc, err)
		}
		markSocatPortOwned(port)
		writeState(action{Op: "apply", RuleID: 77, ForwardType: "socat", Protocol: "both", SourcePort: port, TargetIP: "127.0.0.1", TargetPort: 8080})
		invalidateLocalRuntimeReadinessCache()

		tcpGenBefore, ok := processSupervisor.generation(tcpSvc)
		if !ok || !processSupervisor.isActive(udpSvc) {
			t.Fatalf("expected both socat lanes active before narrowing (tcpOK=%v udpActive=%v)", ok, processSupervisor.isActive(udpSvc))
		}
		res := cleanupStaleRuntimeBeforeApply(Config{}, action{
			Op: "apply", RuleID: 77, ForwardType: "socat", Protocol: "tcp", SourcePort: port, TargetIP: "127.0.0.1", TargetPort: 8080,
		}, &actionMessage{}, nil)
		if !res.ok {
			t.Fatal("expected cleanupStaleRuntimeBeforeApply to succeed")
		}
		if processSupervisor.isActive(udpSvc) {
			t.Fatalf("expected dropped udp lane %s to be stopped when narrowing socat both -> tcp", udpSvc)
		}
		tcpGenAfter, tcpStillActive := processSupervisor.generation(tcpSvc)
		if !tcpStillActive || tcpGenAfter != tcpGenBefore {
			t.Fatalf("expected surviving tcp lane %s to stay active untouched (active=%v gen %d -> %d)", tcpSvc, tcpStillActive, tcpGenBefore, tcpGenAfter)
		}
		if !isPortTrackedByThisInstance(port) {
			t.Fatalf("expected socat port %d ownership preserved while tcp lane remains active", port)
		}

		// 2. Narrowing both -> udp must reap tcp while keeping udp active without restart.
		if err := processSupervisor.startOrUpdate(udpSvc, "/bin/sh", []string{"-c", "sleep 30"}, "sig-udp-2"); err != nil {
			t.Fatalf("restart %s: %v", udpSvc, err)
		}
		writeState(action{Op: "apply", RuleID: 77, ForwardType: "socat", Protocol: "both", SourcePort: port, TargetIP: "127.0.0.1", TargetPort: 8080})
		invalidateLocalRuntimeReadinessCache()
		udpGenBefore, _ := processSupervisor.generation(udpSvc)

		res = cleanupStaleRuntimeBeforeApply(Config{}, action{
			Op: "apply", RuleID: 77, ForwardType: "socat", Protocol: "udp", SourcePort: port, TargetIP: "127.0.0.1", TargetPort: 8080,
		}, &actionMessage{}, nil)
		if !res.ok {
			t.Fatal("expected cleanupStaleRuntimeBeforeApply (both -> udp) to succeed")
		}
		if processSupervisor.isActive(tcpSvc) {
			t.Fatalf("expected dropped tcp lane %s to be stopped when narrowing socat both -> udp", tcpSvc)
		}
		udpGenAfter, udpStillActive := processSupervisor.generation(udpSvc)
		if !udpStillActive || udpGenAfter != udpGenBefore {
			t.Fatalf("expected surviving udp lane %s to stay active untouched (active=%v gen %d -> %d)", udpSvc, udpStillActive, udpGenBefore, udpGenAfter)
		}

		// 3. Applying a disjoint UDP sibling rule on the same port must preserve the existing TCP rule's lane untouched.
		if err := processSupervisor.startOrUpdate(sibTCPSvc, "/bin/sh", []string{"-c", "sleep 30"}, "sig-sib-tcp"); err != nil {
			t.Fatalf("start %s: %v", sibTCPSvc, err)
		}
		writeState(action{Op: "apply", RuleID: 88, ForwardType: "socat", Protocol: "tcp", SourcePort: siblingPort, TargetIP: "127.0.0.1", TargetPort: 8081})
		invalidateLocalRuntimeReadinessCache()
		sibTCPGenBefore, _ := processSupervisor.generation(sibTCPSvc)

		res = cleanupStaleRuntimeBeforeApply(Config{}, action{
			Op: "apply", RuleID: 89, ForwardType: "socat", Protocol: "udp", SourcePort: siblingPort, TargetIP: "127.0.0.1", TargetPort: 8082,
		}, &actionMessage{}, nil)
		if !res.ok {
			t.Fatal("expected disjoint sibling cleanup to succeed")
		}
		sibTCPGenAfter, sibTCPStillActive := processSupervisor.generation(sibTCPSvc)
		if !sibTCPStillActive || sibTCPGenAfter != sibTCPGenBefore {
			t.Fatalf("disjoint sibling TCP lane must remain untouched when applying UDP sibling: active=%v gen %d -> %d",
				sibTCPStillActive, sibTCPGenBefore, sibTCPGenAfter)
		}
	})

	t.Run("reconcileOrphanedManagedProcesses tracks port+proto for socat and realm", func(t *testing.T) {
		realmDir := t.TempDir()
		prevRealmDir := orphanManagedRealmConfigDir
		prevStateDir := agentStateDir
		prevList := listOSProcessesFn
		orphanManagedRealmConfigDir = realmDir
		agentStateDir = t.TempDir()
		desiredRunningRuleMu.Lock()
		prevByPort := desiredRunningRulesByPort
		prevByRulePort := desiredRunningRulesByRulePort
		desiredRunningRulesByPort = map[string]runningRule{}
		desiredRunningRulesByRulePort = map[string]runningRule{}
		desiredRunningRuleMu.Unlock()
		t.Cleanup(func() {
			orphanManagedRealmConfigDir = prevRealmDir
			agentStateDir = prevStateDir
			listOSProcessesFn = prevList
			desiredRunningRuleMu.Lock()
			desiredRunningRulesByPort = prevByPort
			desiredRunningRulesByRulePort = prevByRulePort
			desiredRunningRuleMu.Unlock()
		})

		narrowPort := reserveFreeTCPPort(t)
		siblingPort := reserveFreeTCPPort(t)
		for siblingPort == narrowPort {
			siblingPort = reserveFreeTCPPort(t)
		}
		mixedPort := reserveFreeTCPPort(t)
		for mixedPort == narrowPort || mixedPort == siblingPort {
			mixedPort = reserveFreeTCPPort(t)
		}

		// Supervised socat services for narrowed port (both running, only tcp desired).
		narrowTCP := socatProcessName(narrowPort, "tcp")
		narrowUDP := socatProcessName(narrowPort, "udp")
		// Supervised socat services for disjoint sibling port (both tcp and udp desired via separate rules).
		sibTCP := socatProcessName(siblingPort, "tcp")
		sibUDP := socatProcessName(siblingPort, "udp")
		// Supervised socat services for mixed port (realm tcp + socat udp desired; socat tcp is stale).
		mixedSocatTCP := socatProcessName(mixedPort, "tcp")
		mixedSocatUDP := socatProcessName(mixedPort, "udp")
		t.Cleanup(func() {
			for _, name := range []string{narrowTCP, narrowUDP, sibTCP, sibUDP, mixedSocatTCP, mixedSocatUDP} {
				processSupervisor.stop(name)
			}
			unmarkSocatPortOwned(narrowPort)
			unmarkSocatPortOwned(siblingPort)
			unmarkSocatPortOwned(mixedPort)
		})

		for _, name := range []string{narrowTCP, narrowUDP, sibTCP, sibUDP, mixedSocatTCP, mixedSocatUDP} {
			if err := processSupervisor.startOrUpdate(name, "/bin/sh", []string{"-c", "sleep 30"}, "sig-"+name); err != nil {
				t.Fatalf("start %s: %v", name, err)
			}
		}
		markSocatPortOwned(narrowPort)
		markSocatPortOwned(siblingPort)
		markSocatPortOwned(mixedPort)

		orphanNarrowSocatUDPPID, _, _ := startRealOrphanPortHolder(t)
		orphanMixedRealmTCPPID, _, _ := startRealOrphanPortHolder(t)
		orphanMixedRealmUDPPID, _, _ := startRealOrphanPortHolder(t)
		orphanMixedRealmBothPID, _, _ := startRealOrphanPortHolder(t)

		keptRealmToml := filepath.Join(realmDir, fmt.Sprintf("realm-%d-tcp.toml", mixedPort))
		staleRealmUDPToml := filepath.Join(realmDir, fmt.Sprintf("realm-%d-udp.toml", mixedPort))
		staleRealmBothToml := filepath.Join(realmDir, fmt.Sprintf("realm-%d-both.toml", mixedPort))
		for _, path := range []string{keptRealmToml, staleRealmUDPToml, staleRealmBothToml} {
			if err := os.WriteFile(path, []byte("[[endpoints]]\n"), 0600); err != nil {
				t.Fatal(err)
			}
		}

		listOSProcessesFn = func() []osProcessEntry {
			return []osProcessEntry{
				{PID: orphanNarrowSocatUDPPID, Args: []string{"/usr/bin/socat", fmt.Sprintf("UDP4-LISTEN:%d,fork,reuseaddr", narrowPort), "UDP:127.0.0.1:53"}},
				{PID: orphanMixedRealmTCPPID, Args: []string{"/usr/local/bin/realm", "-c", keptRealmToml}},
				{PID: orphanMixedRealmUDPPID, Args: []string{"/usr/local/bin/realm", "-c", staleRealmUDPToml}},
				{PID: orphanMixedRealmBothPID, Args: []string{"/usr/local/bin/realm", "-c", staleRealmBothToml}},
			}
		}

		reconcileOrphanedManagedProcesses(
			[]runningRule{
				{RuleID: 101, SourcePort: narrowPort, ForwardType: "socat", Protocol: "tcp"},
				{RuleID: 102, SourcePort: siblingPort, ForwardType: "socat", Protocol: "tcp"},
				{RuleID: 103, SourcePort: siblingPort, ForwardType: "socat", Protocol: "udp"},
				{RuleID: 104, SourcePort: mixedPort, ForwardType: "realm", Protocol: "tcp"},
				{RuleID: 105, SourcePort: mixedPort, ForwardType: "socat", Protocol: "udp"},
			},
			nil,
			nil,
			nil,
		)

		// Narrowed socat port: UDP supervised + orphan reaped, TCP kept, ownership kept.
		if processSupervisor.isActive(narrowUDP) {
			t.Fatalf("expected stale supervised %s to be reaped on narrowed socat port %s", narrowUDP, strconv.Itoa(narrowPort))
		}
		if isOSPIDRunningDefault(orphanNarrowSocatUDPPID) {
			t.Fatal("expected orphaned UDP socat process on narrowed port to be killed")
		}
		if !processSupervisor.isActive(narrowTCP) {
			t.Fatalf("expected desired supervised %s to remain active", narrowTCP)
		}
		if !isPortTrackedByThisInstance(narrowPort) {
			t.Fatal("expected narrowed socat port ownership preserved while TCP lane stays desired")
		}

		// Disjoint TCP + UDP socat sibling rules on same port: BOTH remain intact.
		if !processSupervisor.isActive(sibTCP) || !processSupervisor.isActive(sibUDP) {
			t.Fatalf("expected disjoint sibling socat lanes to remain active: tcp=%v udp=%v",
				processSupervisor.isActive(sibTCP), processSupervisor.isActive(sibUDP))
		}

		// Mixed realm(tcp) + socat(udp) on same port: stale lanes & tomls reaped, desired lanes kept.
		if processSupervisor.isActive(mixedSocatTCP) {
			t.Fatalf("expected stale supervised %s to be reaped when only socat udp is desired", mixedSocatTCP)
		}
		if !processSupervisor.isActive(mixedSocatUDP) {
			t.Fatalf("expected desired supervised %s to remain active", mixedSocatUDP)
		}
		if !isOSPIDRunningDefault(orphanMixedRealmTCPPID) {
			t.Fatal("expected desired realm tcp process to remain alive")
		}
		if isOSPIDRunningDefault(orphanMixedRealmUDPPID) {
			t.Fatal("expected stale realm udp process to be killed")
		}
		if isOSPIDRunningDefault(orphanMixedRealmBothPID) {
			t.Fatal("expected stale realm both process to be killed when only realm tcp is desired")
		}
		if _, err := os.Stat(keptRealmToml); err != nil {
			t.Fatalf("expected desired %s kept: %v", keptRealmToml, err)
		}
		if _, err := os.Stat(staleRealmUDPToml); !os.IsNotExist(err) {
			t.Fatalf("expected stale %s removed, err=%v", staleRealmUDPToml, err)
		}
		if _, err := os.Stat(staleRealmBothToml); !os.IsNotExist(err) {
			t.Fatalf("expected stale %s removed, err=%v", staleRealmBothToml, err)
		}
	})
}
