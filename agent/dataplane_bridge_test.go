package main

import (
	"bytes"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"
)

func findBuiltRustDataplaneBinary(t *testing.T) string {
	t.Helper()
	candidates := []string{
		os.Getenv("JUSTFORWARD_DATAPLANE_BIN"),
		filepath.Join("..", "dataplane", "target", "release", "justforward-dataplane"),
		filepath.Join("..", "dataplane", "target", "debug", "justforward-dataplane"),
	}
	for _, p := range candidates {
		if p == "" {
			continue
		}
		if info, err := os.Stat(p); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return p
		}
	}
	t.Skip("justforward-dataplane binary not built; run pnpm build:dataplane first")
	return ""
}

func startLocalTCPEcho(t *testing.T) (int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo: %v", err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, func() { _ = ln.Close() }
}

func reserveFreeTCPPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve tcp port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func TestRustDataplaneBridgeGuardForwardBlockTrafficAndGoFallback(t *testing.T) {
	bin := findBuiltRustDataplaneBinary(t)
	echoPort, stopEcho := startLocalTCPEcho(t)
	defer stopEcho()
	listenPort := reserveFreeTCPPort(t)

	prevReporter := protocolBlockReports
	var blockedMu sync.Mutex
	var blockedProtos []string
	testReporter := newProtocolBlockReporter(8, 0, 16, func(_ Config, rule guardRule, proto string) {
		blockedMu.Lock()
		blockedProtos = append(blockedProtos, proto)
		blockedMu.Unlock()
	})
	protocolBlockReports = testReporter
	defer func() {
		testReporter.close()
		protocolBlockReports = prevReporter
	}()

	t.Setenv("JUSTFORWARD_DATAPLANE_BIN", bin)
	if !enableRustDataplaneIfAvailable() {
		t.Fatal("expected rust dataplane to enable")
	}
	defer func() {
		stopRustDataplane()
		syncProtocolGuards(Config{}, nil)
	}()

	rule := guardRule{
		RuleID:      901,
		ListenPort:  listenPort,
		BindAddress: "127.0.0.1",
		TargetIP:    "127.0.0.1",
		TargetPort:  echoPort,
		Protocol:    "tcp",
		Policy:      protocolPolicy{BlockHTTP: true},
	}
	syncProtocolGuards(Config{}, []guardRule{rule})

	// 0. Steady-state heartbeat sync with identical rule must skip redundant IPC,
	// while a rate-limit change must push an in-place apply update.
	rpcIDAfterStart := rustDataplane.nextID.Load()
	syncProtocolGuards(Config{}, []guardRule{rule})
	if got := rustDataplane.nextID.Load(); got != rpcIDAfterStart {
		t.Fatalf("expected steady-state guard sync to skip IPC (nextID %d -> %d)", rpcIDAfterStart, got)
	}
	rateUpdated := rule
	rateUpdated.LimitIn = 64 * 1024 * 1024
	syncProtocolGuards(Config{}, []guardRule{rateUpdated})
	if got := rustDataplane.nextID.Load(); got <= rpcIDAfterStart {
		t.Fatalf("expected rate-limit update to send apply IPC (nextID stayed %d)", got)
	}
	syncProtocolGuards(Config{}, []guardRule{rule})

	// 1. Verify non-HTTP traffic passes through Rust dataplane and increments native traffic counters.
	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)), 3*time.Second)
	if err != nil {
		t.Fatalf("dial rust guard: %v", err)
	}
	payload := bytes.Repeat([]byte("JF-RUST-DATAPLANE"), 256)
	if _, err := conn.Write(payload); err != nil {
		t.Fatalf("write payload: %v", err)
	}
	got := make([]byte, len(payload))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("read echoed payload: %v", err)
	}
	_ = conn.Close()
	if !bytes.Equal(got, payload) {
		t.Fatal("echoed payload mismatch via rust dataplane")
	}

	// 2. Verify HTTP payload is blocked by Rust dataplane and forwarded to block reporter.
	httpConn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)), 3*time.Second)
	if err != nil {
		t.Fatalf("dial rust guard for http: %v", err)
	}
	_ = httpConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _ = httpConn.Write([]byte("GET /blocked HTTP/1.1\r\nHost: test\r\n\r\n"))
	buf := make([]byte, 32)
	n, _ := httpConn.Read(buf)
	_ = httpConn.Close()
	if n != 0 {
		t.Fatalf("expected HTTP request to be blocked, got %d bytes", n)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		blockedMu.Lock()
		hasHTTP := len(blockedProtos) > 0 && blockedProtos[0] == "http"
		blockedMu.Unlock()
		if hasHTTP {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	blockedMu.Lock()
	if len(blockedProtos) == 0 || blockedProtos[0] != "http" {
		blockedMu.Unlock()
		t.Fatalf("expected http block event from rust dataplane, got %v", blockedProtos)
	}
	blockedMu.Unlock()

	// 3. Verify native traffic snapshot pulls Rust counters seamlessly.
	states := []localRuleState{{
		Port:        strconv.Itoa(listenPort),
		RuleID:      901,
		ForwardType: "guard",
		Protocol:    "tcp",
	}}
	snap := guardNativeTrafficSnapshot(states)
	sample, ok := snap[strconv.Itoa(listenPort)]
	if !ok || sample.counters.In < uint64(len(payload)) || sample.counters.Out < uint64(len(payload)) {
		t.Fatalf("unexpected rust dataplane traffic snapshot: %+v", snap)
	}
	if !protocolGuardRuleStateReady(states[0], nil) {
		t.Fatal("expected rust-managed guard rule to report ready")
	}
	owned := collectOwnedInstancePortsByProtocol()
	if !owned.tcp[listenPort] {
		t.Fatalf("expected collectOwnedInstancePortsByProtocol to claim rust dataplane tcp port %d", listenPort)
	}
	if !isGuardBackendProtocolOwnedByThisAgent(901, echoPort, "guard", "tcp") {
		t.Fatalf("expected isGuardBackendProtocolOwnedByThisAgent to recognize rust dataplane target port %d", echoPort)
	}

	// 4. Kill Rust sidecar unexpectedly and verify automatic zero-downtime Go fallback.
	rustDataplane.mu.Lock()
	proc := rustDataplane.cmd.Process
	rustDataplane.mu.Unlock()
	if proc != nil {
		_ = proc.Kill()
	}

	fallbackReady := false
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		protocolGuardMu.Lock()
		_, hasGoGuard := protocolGuards[guardID(rule)]
		protocolGuardMu.Unlock()
		if hasGoGuard {
			fallbackReady = true
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if !fallbackReady {
		t.Fatal("expected automatic fallback to built-in Go protocolGuardServer after rust sidecar crash")
	}

	// Confirm Go splice-accelerated fallback forwards traffic seamlessly on the same port.
	fbConn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)), 3*time.Second)
	if err != nil {
		t.Fatalf("dial fallback Go guard: %v", err)
	}
	defer fbConn.Close()
	msg := bytes.Repeat([]byte("GO-SPLICE-OK"), 128)
	if _, err := fbConn.Write(msg); err != nil {
		t.Fatalf("write fallback msg: %v", err)
	}
	fbGot := make([]byte, len(msg))
	if _, err := io.ReadFull(fbConn, fbGot); err != nil {
		t.Fatalf("read fallback msg: %v", err)
	}
	if !bytes.Equal(fbGot, msg) {
		t.Fatal("fallback Go guard echoed mismatched data")
	}
}

func TestRustDataplaneStopAllReleasesPort(t *testing.T) {
	bin := findBuiltRustDataplaneBinary(t)
	echoPort, stopEcho := startLocalTCPEcho(t)
	defer stopEcho()
	listenPort := reserveFreeTCPPort(t)

	protocolGuardMu.Lock()
	prevClosed := protocolGuardsClosed
	protocolGuardsClosed = false
	protocolGuardMu.Unlock()
	defer func() {
		stopRustDataplane()
		protocolGuardMu.Lock()
		protocolGuardsClosed = prevClosed
		protocolGuardMu.Unlock()
	}()

	t.Setenv("JUSTFORWARD_DATAPLANE_BIN", bin)
	if !enableRustDataplaneIfAvailable() {
		t.Fatal("expected rust dataplane to enable")
	}
	rule := guardRule{
		RuleID:      902,
		ListenPort:  listenPort,
		BindAddress: "127.0.0.1",
		TargetIP:    "127.0.0.1",
		TargetPort:  echoPort,
		Protocol:    "tcp",
	}
	syncProtocolGuards(Config{}, []guardRule{rule})
	if len(rustDataplane.activeGuardRules()) != 1 {
		t.Fatalf("expected 1 active rust guard rule, got %d", len(rustDataplane.activeGuardRules()))
	}

	stopAllProtocolGuards()
	if rustDataplane.isEnabled() || rustDataplane.processAlive.Load() {
		t.Fatal("expected stopAllProtocolGuards to shut down rust dataplane")
	}
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)))
	if err != nil {
		t.Fatalf("expected listen port %d to be released after stopAllProtocolGuards: %v", listenPort, err)
	}
	_ = ln.Close()

	// Verify single JUSTFORWARD_DATAPLANE_BIN=off flag disables Rust dataplane.
	t.Setenv("JUSTFORWARD_DATAPLANE_BIN", "off")
	if resolveRustDataplaneBinary() != "" {
		t.Fatal("expected JUSTFORWARD_DATAPLANE_BIN=off to disable rust dataplane")
	}
}
