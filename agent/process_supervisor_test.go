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
