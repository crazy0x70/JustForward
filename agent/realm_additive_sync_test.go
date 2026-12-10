package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRealmPayloadAndUnixAPIClient(t *testing.T) {
	spec := PortForwardSpec{
		RuleID:       42,
		Tool:         "realm",
		Protocol:     "both",
		ListenPort:   18443,
		TargetHost:   "192.0.2.10",
		TargetPort:   443,
		ExtraRemotes: []string{"192.0.2.11:443"},
		BindIP:       "127.0.0.1",
	}
	id := realmDynamicEndpointID(spec.ListenPort, spec.Protocol)
	if id != "jf-port-18443-both" {
		t.Fatalf("id = %q, want jf-port-18443-both", id)
	}
	port, proto, ok := parseRealmDynamicEndpointID(id)
	if !ok || port != 18443 || proto != "both" {
		t.Fatalf("parseRealmDynamicEndpointID(%q) = (%d, %q, %v)", id, port, proto, ok)
	}

	payload := buildRealmAPIEndpointPayload(id, spec)
	if payload.Listen != "127.0.0.1:18443" || payload.Remote != "192.0.2.10:443" {
		t.Fatalf("unexpected listen/remote: %+v", payload)
	}
	if payload.Failover == nil || !*payload.Failover || payload.Network.Failover == nil || !*payload.Network.Failover {
		t.Fatalf("expected failover=true for multi-target spec: %+v", payload)
	}
	if payload.Balance != "roundrobin: 1, 1" {
		t.Fatalf("expected default roundrobin balance, got %q", payload.Balance)
	}
	if payload.Network.TCPTimeout == nil || *payload.Network.TCPTimeout != 5 {
		t.Fatalf("expected tcp_timeout=5, got %v", payload.Network.TCPTimeout)
	}

	toml := renderRealmTOML(spec)
	if !strings.Contains(toml, "failover = true") {
		t.Fatalf("renderRealmTOML must emit failover = true when ExtraRemotes is set:\n%s", toml)
	}
	if !strings.Contains(toml, "tcp_timeout = 5") || strings.Contains(toml, "tcp_timeout = 300") {
		t.Fatalf("renderRealmTOML must emit tcp_timeout = 5:\n%s", toml)
	}

	// Mock Unix-domain HTTP Control API server matching Realm's API contract.
	tmpDir, err := os.MkdirTemp("/tmp", "jf-rlm-api-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })
	sockPath := filepath.Join(tmpDir, "realm.sock")

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var mu sync.Mutex
	endpoints := map[string]realmEndpointSnapshot{}
	reloads := 0

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		n := len(endpoints)
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "status": "ok", "endpoints": n})
	})
	mux.HandleFunc("/endpoints", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		list := make([]realmEndpointSnapshot, 0, len(endpoints))
		for _, ep := range endpoints {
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
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "error": err.Error()})
				return
			}
			mu.Lock()
			endpoints[epID] = realmEndpointSnapshot{
				ID:           epID,
				Listen:       body.Listen,
				Remote:       body.Remote,
				TCPListening: true,
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "action": "added"})
		case http.MethodDelete:
			mu.Lock()
			_, existed := endpoints[epID]
			delete(endpoints, epID)
			mu.Unlock()
			if !existed {
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "removed": false})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "removed": true})
		}
	})
	mux.HandleFunc("/reload", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		reloads++
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0})
	})

	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	api, closeIdle := localRealmAPI(sockPath)
	defer closeIdle()
	ctx := context.Background()

	if err := api.waitReady(ctx); err != nil {
		t.Fatalf("waitReady failed: %v", err)
	}
	if err := api.putEndpoint(ctx, id, payload); err != nil {
		t.Fatalf("putEndpoint failed: %v", err)
	}
	list, err := api.listEndpoints(ctx)
	if err != nil || len(list) != 1 || list[0].ID != id {
		t.Fatalf("listEndpoints = (%+v, %v), want 1 entry %q", list, err, id)
	}
	if err := api.reloadFromDisk(ctx); err != nil {
		t.Fatalf("reloadFromDisk failed: %v", err)
	}
	if reloads != 1 {
		t.Fatalf("reloads = %d, want 1", reloads)
	}
	if err := api.deleteEndpoint(ctx, id); err != nil {
		t.Fatalf("deleteEndpoint failed: %v", err)
	}
	// Idempotent delete on already-removed endpoint must return nil.
	if err := api.deleteEndpoint(ctx, id); err != nil {
		t.Fatalf("second deleteEndpoint should ignore 404, got: %v", err)
	}
}

func TestClassifyOrphanedRealmSharedAndTunnelProcesses(t *testing.T) {
	prevAPIDir := orphanRealmAPIDir
	orphanRealmAPIDir = "/run/justforward-agent/realm-api"
	t.Cleanup(func() { orphanRealmAPIDir = prevAPIDir })

	shared, ok := classifyOrphanedManagedProcess(osProcessEntry{
		PID:  30001,
		Exe:  "/usr/local/bin/realm",
		Args: []string{"/usr/local/bin/realm", "--api-unix", "/run/justforward-agent/realm-api/justforward-realm-runtime.sock"},
	})
	if !ok || shared.Kind != "realm-shared" || shared.ServiceName != realmRuntimeServiceName {
		t.Fatalf("shared classification = (%+v, %v)", shared, ok)
	}

	tunnel, ok := classifyOrphanedManagedProcess(osProcessEntry{
		PID:  30002,
		Exe:  "/usr/local/bin/realm",
		Args: []string{"/usr/local/bin/realm", "-c", "/etc/justforward/realm/tunnel-exit.toml", "--api-unix", "/run/justforward-agent/realm-api/justforward-realm-tunnel-exit.sock"},
	})
	if !ok || tunnel.Kind != "realm-tunnel" || tunnel.ServiceName != realmTunnelExitServiceName {
		t.Fatalf("tunnel classification = (%+v, %v)", tunnel, ok)
	}
}

func startTaggedEchoServer(t *testing.T, tag string) (int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				buf := make([]byte, 128)
				n, err := c.Read(buf)
				if err != nil || n == 0 {
					return
				}
				_, _ = c.Write([]byte(tag + ":" + string(buf[:n])))
			}(conn)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, func() { _ = ln.Close() }
}

func pickFreeTCPPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func roundTripTCP(port int, msg string) (string, error) {
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 2*time.Second)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := conn.Write([]byte(msg)); err != nil {
		return "", err
	}
	buf, err := io.ReadAll(conn)
	if err != nil {
		return "", err
	}
	return string(buf), nil
}

func supervisedProcessPID(name string) int {
	processSupervisor.mu.Lock()
	proc := processSupervisor.processes[name]
	processSupervisor.mu.Unlock()
	if proc == nil {
		return 0
	}
	proc.mu.Lock()
	defer proc.mu.Unlock()
	if !proc.running {
		return 0
	}
	return proc.pid
}

func TestRealmDynamicSyncLiveBinaryZeroDowntime(t *testing.T) {
	nativeBin, err := filepath.Abs("../dist/agent/realm-native")
	if err != nil || !isExecutableFile(nativeBin) {
		t.Skip("dist/agent/realm-native not built; skipping live binary zero-downtime test")
	}

	tmpDir, err := os.MkdirTemp("/tmp", "jf-rlm-live-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	prevRealmBin := realmBinaryPath
	prevRealmCfgDir := managedRealmConfigDir
	prevAllowedRoots := managedConfigAllowedRoots
	prevRealmAPIDir := realmAPIDir
	prevOrphanRealmAPIDir := orphanRealmAPIDir
	prevOrphanRealmCfgDir := orphanManagedRealmConfigDir
	prevTunnelExitCfg := realmTunnelExitConfigPath
	prevOrphanTunnelExitCfg := orphanRealmTunnelExitConfigPath
	prevListProcs := listOSProcessesFn
	prevForwardExec := forwardExecCommand

	realmDir := filepath.Join(tmpDir, "realm-cfg")
	apiDir := filepath.Join(tmpDir, "realm-api")
	if err := os.MkdirAll(realmDir, 0700); err != nil {
		t.Fatal(err)
	}

	realmBinaryPath = nativeBin
	managedRealmConfigDir = realmDir
	managedConfigAllowedRoots = []string{realmDir}
	realmAPIDir = apiDir
	orphanRealmAPIDir = apiDir
	orphanManagedRealmConfigDir = realmDir
	realmTunnelExitConfigPath = filepath.Join(realmDir, "tunnel-exit.toml")
	orphanRealmTunnelExitConfigPath = realmTunnelExitConfigPath
	listOSProcessesFn = func() []osProcessEntry { return nil }
	forwardExecCommand = func(_ context.Context, _ string, _ ...string) ([]byte, error) { return nil, nil }

	t.Cleanup(func() {
		processSupervisor.stop(realmRuntimeServiceName)
		processSupervisor.stop(realmTunnelExitServiceName)
		realmRuntimeMu.Lock()
		realmDynamicEndpoints = map[string]PortForwardSpec{}
		realmRuntimeMu.Unlock()
		realmBinaryPath = prevRealmBin
		managedRealmConfigDir = prevRealmCfgDir
		managedConfigAllowedRoots = prevAllowedRoots
		realmAPIDir = prevRealmAPIDir
		orphanRealmAPIDir = prevOrphanRealmAPIDir
		orphanManagedRealmConfigDir = prevOrphanRealmCfgDir
		realmTunnelExitConfigPath = prevTunnelExitCfg
		orphanRealmTunnelExitConfigPath = prevOrphanTunnelExitCfg
		listOSProcessesFn = prevListProcs
		forwardExecCommand = prevForwardExec
	})

	if !realmBinarySupportsUnixAPI(nativeBin) {
		t.Fatalf("expected %s to advertise --api-unix", nativeBin)
	}

	echoAPort, stopA := startTaggedEchoServer(t, "A")
	defer stopA()
	echoBPort, stopB := startTaggedEchoServer(t, "B")
	defer stopB()

	p1 := pickFreeTCPPort(t)
	p2 := pickFreeTCPPort(t)

	// 1. Add first Realm forwarding rule -> starts shared daemon once.
	if err := applyRealmForward(PortForwardSpec{
		RuleID:     1,
		Tool:       "realm",
		Protocol:   "tcp",
		ListenPort: p1,
		BindIP:     "127.0.0.1",
		TargetHost: "127.0.0.1",
		TargetPort: echoAPort,
	}); err != nil {
		t.Fatalf("applyRealmForward(p1) failed: %v", err)
	}
	pid1 := supervisedProcessPID(realmRuntimeServiceName)
	if pid1 <= 0 {
		t.Fatalf("expected %s to be running", realmRuntimeServiceName)
	}
	if !managedServiceActive(realmProcessName(p1, "tcp")) {
		t.Fatalf("expected managedServiceActive(%s) == true", realmProcessName(p1, "tcp"))
	}
	if resp, err := roundTripTCP(p1, "ping1"); err != nil || resp != "A:ping1" {
		t.Fatalf("p1 relay = (%q, %v), want A:ping1", resp, err)
	}

	// 2. Add second rule -> SAME daemon PID (zero restart!), both ports work.
	if err := applyRealmForward(PortForwardSpec{
		RuleID:     2,
		Tool:       "realm",
		Protocol:   "tcp",
		ListenPort: p2,
		BindIP:     "127.0.0.1",
		TargetHost: "127.0.0.1",
		TargetPort: echoBPort,
	}); err != nil {
		t.Fatalf("applyRealmForward(p2) failed: %v", err)
	}
	if pid2 := supervisedProcessPID(realmRuntimeServiceName); pid2 != pid1 {
		t.Fatalf("shared realm daemon restarted on second rule: pid1=%d pid2=%d", pid1, pid2)
	}
	if resp, err := roundTripTCP(p2, "ping2"); err != nil || resp != "B:ping2" {
		t.Fatalf("p2 relay = (%q, %v), want B:ping2", resp, err)
	}

	// 3. Hot-update p1 remote target A -> B in place (same PID, zero listen downtime).
	if err := applyRealmForward(PortForwardSpec{
		RuleID:     1,
		Tool:       "realm",
		Protocol:   "tcp",
		ListenPort: p1,
		BindIP:     "127.0.0.1",
		TargetHost: "127.0.0.1",
		TargetPort: echoBPort,
	}); err != nil {
		t.Fatalf("applyRealmForward(p1 update) failed: %v", err)
	}
	if pid3 := supervisedProcessPID(realmRuntimeServiceName); pid3 != pid1 {
		t.Fatalf("shared realm daemon restarted on in-place update: pid1=%d pid3=%d", pid1, pid3)
	}
	if resp, err := roundTripTCP(p1, "ping3"); err != nil || resp != "B:ping3" {
		t.Fatalf("p1 updated relay = (%q, %v), want B:ping3", resp, err)
	}

	// 4. Delete p1 -> p2 keeps running; delete p2 -> shared daemon stops automatically.
	removeRealmForwardForPort(p1, "tcp")
	if resp, err := roundTripTCP(p2, "still-up"); err != nil || resp != "B:still-up" {
		t.Fatalf("p2 relay interrupted by deleting p1: (%q, %v)", resp, err)
	}
	removeRealmForwardForPort(p2, "tcp")
	if processSupervisor.isActive(realmRuntimeServiceName) {
		t.Fatalf("expected %s to stop automatically once 0 endpoints remain", realmRuntimeServiceName)
	}

	// 5. Tunnel exit zero-downtime POST /reload without PID change.
	p3 := pickFreeTCPPort(t)
	p4 := pickFreeTCPPort(t)
	exitToml1 := fmt.Sprintf("[network]\nno_tcp = false\nuse_udp = false\n\n[[endpoints]]\nlisten = \"127.0.0.1:%d\"\nremote = \"127.0.0.1:%d\"\n", p3, echoAPort)
	if err := os.WriteFile(realmTunnelExitConfigPath, []byte(exitToml1), 0600); err != nil {
		t.Fatal(err)
	}
	if err := syncRealmTunnelExitRuntime(false); err != nil {
		t.Fatalf("initial syncRealmTunnelExitRuntime failed: %v", err)
	}
	tunnelPID1 := supervisedProcessPID(realmTunnelExitServiceName)
	if tunnelPID1 <= 0 {
		t.Fatalf("expected %s to be running", realmTunnelExitServiceName)
	}
	if resp, err := roundTripTCP(p3, "t1"); err != nil || resp != "A:t1" {
		t.Fatalf("tunnel p3 = (%q, %v), want A:t1", resp, err)
	}

	exitToml2 := exitToml1 + fmt.Sprintf("\n[[endpoints]]\nlisten = \"127.0.0.1:%d\"\nremote = \"127.0.0.1:%d\"\n", p4, echoBPort)
	if err := os.WriteFile(realmTunnelExitConfigPath, []byte(exitToml2), 0600); err != nil {
		t.Fatal(err)
	}
	if err := syncRealmTunnelExitRuntime(false); err != nil {
		t.Fatalf("hot-reload syncRealmTunnelExitRuntime failed: %v", err)
	}
	if tunnelPID2 := supervisedProcessPID(realmTunnelExitServiceName); tunnelPID2 != tunnelPID1 {
		t.Fatalf("tunnel exit restarted instead of hot-reloading: pid1=%d pid2=%d", tunnelPID1, tunnelPID2)
	}
	if resp, err := roundTripTCP(p4, "t2"); err != nil || resp != "B:t2" {
		t.Fatalf("tunnel p4 after hot-reload = (%q, %v), want B:t2", resp, err)
	}
}

func TestRealmPayloadOmitsOutboundInterfaceAndLoopbackListenInterface(t *testing.T) {
	// Public bind: never emit outbound Interface; keep ListenInterface.
	pubSpec := PortForwardSpec{
		RuleID:        1,
		Tool:          "realm",
		Protocol:      "tcp",
		ListenPort:    18080,
		TargetHost:    "192.0.2.10",
		TargetPort:    443,
		InterfaceName: "eth0",
	}
	pubPayload := buildRealmAPIEndpointPayload("jf-port-18080-tcp", pubSpec)
	if pubPayload.Interface != "" {
		t.Fatalf("API payload must not set outbound Interface, got %q", pubPayload.Interface)
	}
	if pubPayload.ListenInterface != "eth0" {
		t.Fatalf("public bind should preserve ListenInterface=eth0, got %q", pubPayload.ListenInterface)
	}
	if !strings.Contains(renderRealmTOML(pubSpec), `listen_interface = "eth0"`) {
		t.Fatalf("public bind TOML missing listen_interface:\n%s", renderRealmTOML(pubSpec))
	}

	// Loopback bind (e.g. Protocol Guard backend): omit ListenInterface in both API & TOML.
	for _, bindIP := range []string{"127.0.0.1", "::1"} {
		loopSpec := pubSpec
		loopSpec.BindIP = bindIP
		loopPayload := buildRealmAPIEndpointPayload("jf-port-18080-tcp", loopSpec)
		if loopPayload.Interface != "" || loopPayload.ListenInterface != "" {
			t.Fatalf("loopback bind %q must omit Interface and ListenInterface: %+v", bindIP, loopPayload)
		}
		if strings.Contains(renderRealmTOML(loopSpec), "listen_interface") {
			t.Fatalf("loopback bind %q TOML must not emit listen_interface:\n%s", bindIP, renderRealmTOML(loopSpec))
		}
	}

	// Verify validRealmBalancePattern accepts ha, roundrobin, and iphash formats.
	for _, bal := range []string{"ha: 1, 1", "roundrobin: 1, 2", "iphash: 1, 1"} {
		spec, err := normalizePortForwardSpec(PortForwardSpec{
			Tool:         "realm",
			Protocol:     "tcp",
			ListenPort:   18080,
			TargetHost:   "192.0.2.10",
			TargetPort:   443,
			ExtraRemotes: []string{"192.0.2.11:443"},
			Balance:      bal,
		}, false)
		if err != nil || spec.Balance != bal {
			t.Fatalf("normalizePortForwardSpec rejected valid balance %q: (%+v, %v)", bal, spec, err)
		}
	}
}

func TestPruneUndesiredDynamicRealmEndpointsQueriesAdoptedUnixSocket(t *testing.T) {
	tmpDir, err := os.MkdirTemp("/tmp", "jf-rlm-prune-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	prevAPIDir := realmAPIDir
	realmAPIDir = tmpDir
	realmRuntimeMu.Lock()
	prevTracked := realmDynamicEndpoints
	prevGen := realmDynamicSyncedGeneration
	realmDynamicEndpoints = map[string]PortForwardSpec{}
	realmDynamicSyncedGeneration = 0
	realmRuntimeMu.Unlock()
	t.Cleanup(func() {
		realmAPIDir = prevAPIDir
		realmRuntimeMu.Lock()
		realmDynamicEndpoints = prevTracked
		realmDynamicSyncedGeneration = prevGen
		realmRuntimeMu.Unlock()
	})

	sockPath := realmSharedSocketPath()
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var mu sync.Mutex
	live := map[string]realmEndpointSnapshot{
		"jf-port-18080-tcp": {ID: "jf-port-18080-tcp", Listen: "[::0]:18080", Remote: "192.0.2.1:80", TCPListening: true},
		"jf-port-19090-tcp": {ID: "jf-port-19090-tcp", Listen: "[::0]:19090", Remote: "192.0.2.2:80", TCPListening: true},
	}
	mux := http.NewServeMux()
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
		if r.Method == http.MethodDelete {
			mu.Lock()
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

	// realmDynamicEndpoints is empty (simulating Agent restart adopting daemon).
	pruneUndesiredDynamicRealmEndpoints(func(port int, proto string) bool {
		return port == 18080 && normalizeRuntimeProtocol(proto) == "tcp"
	}, func(int, string) bool { return false })

	mu.Lock()
	_, kept18080 := live["jf-port-18080-tcp"]
	_, kept19090 := live["jf-port-19090-tcp"]
	mu.Unlock()
	if !kept18080 || kept19090 {
		t.Fatalf("expected 18080 kept and 19090 pruned from adopted daemon: kept18080=%v kept19090=%v", kept18080, kept19090)
	}
}

func TestReconcileOrphanedManagedProcessesPrunesStaleDynamicRealmProtocolLanes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix domain socket supervisor test")
	}
	tmpDir, err := os.MkdirTemp("/tmp", "jf-rlm-proto-prune-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	prevAPIDir := realmAPIDir
	realmAPIDir = tmpDir
	prevOrphanDir := orphanManagedRealmConfigDir
	orphanManagedRealmConfigDir = filepath.Join(tmpDir, "realm-configs")
	prevPending := atomic.SwapInt64(&actionPendingCount, 0)
	realmRuntimeMu.Lock()
	prevTracked := realmDynamicEndpoints
	realmDynamicEndpoints = map[string]PortForwardSpec{
		"jf-port-18888-tcp":  {RuleID: 1, Tool: "realm", Protocol: "tcp", ListenPort: 18888, TargetHost: "192.0.2.1", TargetPort: 443},
		"jf-port-18888-udp":  {RuleID: 2, Tool: "realm", Protocol: "udp", ListenPort: 18888, TargetHost: "192.0.2.2", TargetPort: 53},
		"jf-port-18888-both": {RuleID: 3, Tool: "realm", Protocol: "both", ListenPort: 18888, TargetHost: "192.0.2.3", TargetPort: 8443},
	}
	realmRuntimeMu.Unlock()
	t.Cleanup(func() {
		realmAPIDir = prevAPIDir
		orphanManagedRealmConfigDir = prevOrphanDir
		atomic.StoreInt64(&actionPendingCount, prevPending)
		realmRuntimeMu.Lock()
		realmDynamicEndpoints = prevTracked
		realmRuntimeMu.Unlock()
	})

	sockPath := realmSharedSocketPath()
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var mu sync.Mutex
	live := map[string]realmEndpointSnapshot{
		"jf-port-18888-tcp":  {ID: "jf-port-18888-tcp", Listen: "0.0.0.0:18888", TCPListening: true},
		"jf-port-18888-udp":  {ID: "jf-port-18888-udp", Listen: "0.0.0.0:18888", UDPListening: true},
		"jf-port-18888-both": {ID: "jf-port-18888-both", Listen: "0.0.0.0:18888", TCPListening: true, UDPListening: true},
	}
	var deletedIDs []string
	mux := http.NewServeMux()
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
		if r.Method == http.MethodDelete {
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

	reconcileOrphanedManagedProcesses(
		[]runningRule{{RuleID: 1, SourcePort: 18888, ForwardType: "realm", Protocol: "tcp"}},
		nil,
		nil,
		nil,
	)

	mu.Lock()
	_, keptTCP := live["jf-port-18888-tcp"]
	_, keptUDP := live["jf-port-18888-udp"]
	_, keptBoth := live["jf-port-18888-both"]
	deletedCopy := append([]string(nil), deletedIDs...)
	mu.Unlock()

	if !keptTCP || keptUDP || keptBoth {
		t.Fatalf("expected tcp preserved and stale udp/both pruned on shared port 18888: keptTCP=%v keptUDP=%v keptBoth=%v deleted=%v", keptTCP, keptUDP, keptBoth, deletedCopy)
	}
	for _, id := range deletedCopy {
		if id == "jf-port-18888-tcp" {
			t.Fatalf("pruning stale both/udp lane must never delete desired tcp sibling: deleted=%v", deletedCopy)
		}
	}
	realmRuntimeMu.Lock()
	_, trackedTCP := realmDynamicEndpoints["jf-port-18888-tcp"]
	_, trackedUDP := realmDynamicEndpoints["jf-port-18888-udp"]
	_, trackedBoth := realmDynamicEndpoints["jf-port-18888-both"]
	realmRuntimeMu.Unlock()
	if !trackedTCP || trackedUDP || trackedBoth {
		t.Fatalf("expected tracked dynamic endpoints to keep only tcp: trackedTCP=%v trackedUDP=%v trackedBoth=%v", trackedTCP, trackedUDP, trackedBoth)
	}
}

func TestDynamicRealmRestartGenerationCheckAndRehydration(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix domain socket supervisor test")
	}
	tmpDir, err := os.MkdirTemp("/tmp", "jf-rlm-rehyd-")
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
		"jf-port-18555-tcp": {
			RuleID:     55,
			Tool:       "realm",
			Protocol:   "tcp",
			ListenPort: 18555,
			TargetHost: "192.0.2.55",
			TargetPort: 443,
		},
	}
	realmDynamicSyncedGeneration = 1
	realmRuntimeMu.Unlock()
	t.Cleanup(func() {
		processSupervisor.mu.Lock()
		delete(processSupervisor.processes, realmRuntimeServiceName)
		delete(processSupervisor.onRestart, realmRuntimeServiceName)
		processSupervisor.mu.Unlock()
		realmAPIDir = prevAPIDir
		realmRuntimeMu.Lock()
		realmDynamicEndpoints = prevTracked
		realmDynamicSyncedGeneration = prevGen
		realmRuntimeMu.Unlock()
	})

	sockPath := realmSharedSocketPath()
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var mu sync.Mutex
	live := map[string]realmEndpointSnapshot{}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		n := len(live)
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "endpoints": n})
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
		if r.Method == http.MethodPut {
			var body realmAPIEndpointConf
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			live[epID] = realmEndpointSnapshot{ID: epID, Listen: body.Listen, Remote: body.Remote, TCPListening: true}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0})
		}
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	// Simulate a crash-restarted supervised process at generation 2 (while
	// realmDynamicSyncedGeneration is still 1) and empty live /endpoints.
	processSupervisor.mu.Lock()
	processSupervisor.processes[realmRuntimeServiceName] = &supervisedProcess{
		name:       realmRuntimeServiceName,
		running:    true,
		generation: 2,
	}
	processSupervisor.mu.Unlock()

	// Pause automatic background trigger so we can assert pre-rehydration state first.
	realmRehydrateInFlight.Store(true)
	if isDynamicRealmPortActive(18555, "tcp") {
		realmRehydrateInFlight.Store(false)
		t.Fatal("stale in-memory realmDynamicEndpoints must not report dead port active after supervisor restart")
	}
	realmRehydrateInFlight.Store(false)

	// Rehydration should restore the tracked endpoint and update generation to 2.
	rehydrateDynamicRealmEndpoints()
	if !isDynamicRealmPortActive(18555, "tcp") {
		t.Fatal("expected port 18555 active after rehydrateDynamicRealmEndpoints")
	}
	mu.Lock()
	_, restored := live["jf-port-18555-tcp"]
	mu.Unlock()
	if !restored {
		t.Fatal("expected jf-port-18555-tcp to be re-PUT to restarted shared daemon")
	}

	// Verify processSupervisor invokes onRestart callback and bumps generation on real crash-restart.
	var restartCount atomic.Int32
	restartedCh := make(chan struct{}, 2)
	svcName := "justforward-test-restart-cb"
	marker := filepath.Join(tmpDir, "ran-once")
	script := filepath.Join(tmpDir, "crash-once.sh")
	body := fmt.Sprintf("#!/bin/sh\nif [ ! -f %q ]; then\n  touch %q\n  sleep 0.25\n  exit 1\nfi\nexec sleep 30\n", marker, marker)
	if err := os.WriteFile(script, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
	processSupervisor.setOnRestart(svcName, func() {
		restartCount.Add(1)
		select {
		case restartedCh <- struct{}{}:
		default:
		}
	})
	t.Cleanup(func() {
		processSupervisor.stop(svcName)
		processSupervisor.setOnRestart(svcName, nil)
	})
	if err := processSupervisor.startOrUpdate(svcName, script, nil, "sig-1"); err != nil {
		t.Fatalf("startOrUpdate crash-once script: %v", err)
	}
	gen1, ok := processSupervisor.generation(svcName)
	if !ok || gen1 == 0 {
		t.Fatalf("expected non-zero initial generation, got (%d, %v)", gen1, ok)
	}
	select {
	case <-restartedCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for processSupervisor onRestart callback")
	}
	gen2, ok := processSupervisor.generation(svcName)
	if !ok || gen2 <= gen1 || restartCount.Load() < 1 {
		t.Fatalf("expected generation increment after restart: gen1=%d gen2=%d ok=%v restarts=%d", gen1, gen2, ok, restartCount.Load())
	}
}

func TestSyncRealmTunnelExitAndRestartManagedServiceClearCacheOnEmptyConfig(t *testing.T) {
	tmpDir := t.TempDir()
	prevCfg := realmTunnelExitConfigPath
	prevOrphanCfg := orphanRealmTunnelExitConfigPath
	prevAllowed := managedConfigAllowedRoots
	prevAPIDir := realmAPIDir
	prevListProcs := listOSProcessesFn
	realmTunnelExitConfigPath = filepath.Join(tmpDir, "tunnel-exit.toml")
	orphanRealmTunnelExitConfigPath = realmTunnelExitConfigPath
	managedConfigAllowedRoots = []string{tmpDir}
	realmAPIDir = tmpDir
	listOSProcessesFn = func() []osProcessEntry { return nil }
	t.Cleanup(func() {
		realmTunnelExitConfigPath = prevCfg
		orphanRealmTunnelExitConfigPath = prevOrphanCfg
		managedConfigAllowedRoots = prevAllowed
		realmAPIDir = prevAPIDir
		listOSProcessesFn = prevListProcs
	})

	if err := os.WriteFile(realmTunnelExitConfigPath, []byte("[log]\nlevel = \"warn\"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	cacheManagedServiceActivity(realmTunnelExitServiceName, true)
	restartManagedService(realmTunnelExitServiceName)
	if managedServiceActive(realmTunnelExitServiceName) {
		t.Fatal("restartManagedService cached active=true after stopping empty realm tunnel-exit config")
	}
}

func TestRecordRealmTomlOwnedPortsHonorsUDPAndNoTCP(t *testing.T) {
	bothOwned := ownedInstancePorts{tcp: map[int]bool{}, udp: map[int]bool{}}
	recordRealmTomlOwnedPorts(`
[network]
no_tcp = false
use_udp = true

[[endpoints]]
listen = "[::0]:25001"
remote = "192.0.2.1:25001"
`, &bothOwned)
	if !bothOwned.tcp[25001] || !bothOwned.udp[25001] {
		t.Fatalf("expected both TCP and UDP owned for port 25001, got tcp=%v udp=%v", bothOwned.tcp, bothOwned.udp)
	}

	udpOnly := ownedInstancePorts{tcp: map[int]bool{}, udp: map[int]bool{}}
	recordRealmTomlOwnedPorts(`
[network]
no_tcp = true
use_udp = true

[[endpoints]]
listen = "[::0]:25002"
remote = "192.0.2.2:25002"
`, &udpOnly)
	if udpOnly.tcp[25002] || !udpOnly.udp[25002] {
		t.Fatalf("expected UDP-only owned for port 25002, got tcp=%v udp=%v", udpOnly.tcp, udpOnly.udp)
	}

	tcpOnly := ownedInstancePorts{tcp: map[int]bool{}, udp: map[int]bool{}}
	recordRealmTomlOwnedPorts(`
[network]
no_tcp = false
use_udp = false

[[endpoints]]
listen = "[::0]:25003"
remote = "192.0.2.3:25003"
`, &tcpOnly)
	if !tcpOnly.tcp[25003] || tcpOnly.udp[25003] {
		t.Fatalf("expected TCP-only owned for port 25003, got tcp=%v udp=%v", tcpOnly.tcp, tcpOnly.udp)
	}
}
