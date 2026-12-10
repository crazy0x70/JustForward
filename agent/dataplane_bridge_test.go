package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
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
	if !validTrafficByteIdentity(sample.source, sample.epoch) {
		t.Fatalf("expected rust dataplane traffic epoch to satisfy validTrafficByteIdentity, got source=%q epoch=%q", sample.source, sample.epoch)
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

func TestHelperFakeDataplane(t *testing.T) {
	mode := os.Getenv("JF_TEST_FAKE_DATAPLANE_MODE")
	if mode == "" {
		return
	}
	if spawnLog := os.Getenv("JF_TEST_FAKE_DATAPLANE_SPAWN_LOG"); spawnLog != "" {
		if f, err := os.OpenFile(spawnLog, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600); err == nil {
			_, _ = f.WriteString("spawn\n")
			_ = f.Close()
		}
	}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64*1024), rustDataplaneMaxLineBytes)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var cmd rustDataplaneCommand
		if err := json.Unmarshal([]byte(line), &cmd); err != nil {
			continue
		}
		switch cmd.Op {
		case "apply":
			active := make([]string, 0, len(cmd.Guards))
			for _, g := range cmd.Guards {
				active = append(active, guardID(g))
			}
			if mode == "ack-then-crash" {
				for i := 0; i < 20000; i++ {
					active = append(active, "pad-"+strconv.Itoa(i))
				}
			}
			raw, _ := json.Marshal(rustDataplaneMessage{Type: "ack", ID: cmd.ID, OK: true, ActiveGuards: active})
			_, _ = os.Stdout.Write(append(raw, '\n'))
			if mode == "ack-then-crash" {
				os.Exit(0)
			}
		case "snapshot":
			raw, _ := json.Marshal(rustDataplaneMessage{Type: "stats", ID: cmd.ID, OK: true})
			_, _ = os.Stdout.Write(append(raw, '\n'))
		case "shutdown":
			os.Exit(0)
		}
	}
	os.Exit(0)
}

func writeFakeDataplaneWrapper(t *testing.T, mode, spawnLog string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	script := filepath.Join(t.TempDir(), "fake-dataplane.sh")
	body := fmt.Sprintf(
		"#!/bin/sh\nJF_TEST_FAKE_DATAPLANE_MODE=%q JF_TEST_FAKE_DATAPLANE_SPAWN_LOG=%q exec %q -test.run=^TestHelperFakeDataplane$ -- \"$@\"\n",
		mode, spawnLog, exe,
	)
	if err := os.WriteFile(script, []byte(body), 0700); err != nil {
		t.Fatalf("write fake dataplane wrapper: %v", err)
	}
	return script
}

func countSpawnLines(path string) int {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	n := 0
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) != "" {
			n++
		}
	}
	return n
}

func TestRustDataplaneCrashAfterFirstApplyAckTriggersGoFallback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX wrapper script test")
	}
	echoPort, stopEcho := startLocalTCPEcho(t)
	defer stopEcho()
	listenPort := reserveFreeTCPPort(t)
	wrapper := writeFakeDataplaneWrapper(t, "ack-then-crash", "")

	protocolGuardMu.Lock()
	prevClosed := protocolGuardsClosed
	protocolGuardsClosed = false
	protocolGuardMu.Unlock()
	t.Cleanup(func() {
		stopRustDataplane()
		syncProtocolGuards(Config{}, nil)
		protocolGuardMu.Lock()
		protocolGuardsClosed = prevClosed
		protocolGuardMu.Unlock()
	})

	t.Setenv("JUSTFORWARD_DATAPLANE_BIN", wrapper)
	if !enableRustDataplaneIfAvailable() {
		t.Fatal("expected fake rust dataplane to enable")
	}

	rule := guardRule{
		RuleID:      911,
		ListenPort:  listenPort,
		BindAddress: "127.0.0.1",
		TargetIP:    "127.0.0.1",
		TargetPort:  echoPort,
		Protocol:    "tcp",
	}
	syncProtocolGuards(Config{}, []guardRule{rule})

	deadline := time.Now().Add(2 * time.Second)
	fallbackReady := false
	for time.Now().Before(deadline) {
		protocolGuardMu.Lock()
		_, hasGoGuard := protocolGuards[guardID(rule)]
		protocolGuardMu.Unlock()
		if hasGoGuard {
			fallbackReady = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !fallbackReady {
		t.Fatal("expected Go fallback guard to activate when dataplane crashes immediately after first apply ack")
	}

	rustDataplane.mu.Lock()
	staleActiveCount := len(rustDataplane.activeRules)
	rustDataplane.mu.Unlock()
	if rustDataplane.isEnabled() || staleActiveCount != 0 {
		t.Fatalf("expected dead rust dataplane disabled with empty activeRules, got enabled=%v activeRules=%d",
			rustDataplane.isEnabled(), staleActiveCount)
	}

	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)), 2*time.Second)
	if err != nil {
		t.Fatalf("dial fallback Go guard: %v", err)
	}
	defer conn.Close()
	msg := []byte("GO-FALLBACK-AFTER-FIRST-ACK")
	if _, err := conn.Write(msg); err != nil {
		t.Fatalf("write fallback msg: %v", err)
	}
	got := make([]byte, len(msg))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("read fallback msg: %v", err)
	}
	if !bytes.Equal(got, msg) {
		t.Fatalf("fallback echo mismatch: got %q want %q", got, msg)
	}
}

func TestRustDataplaneTrafficSnapshotRaceDoesNotRespawnAfterCrashDisable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX wrapper script test")
	}
	spawnLog := filepath.Join(t.TempDir(), "spawns.log")
	wrapper := writeFakeDataplaneWrapper(t, "steady", spawnLog)

	protocolGuardMu.Lock()
	prevClosed := protocolGuardsClosed
	protocolGuardsClosed = false
	protocolGuardMu.Unlock()
	t.Cleanup(func() {
		protocolGuardMu.Lock()
		protocolGuardsClosed = prevClosed
		protocolGuardMu.Unlock()
	})

	client := &rustDataplaneClient{
		binaryPath:  wrapper,
		pending:     map[uint64]chan rustDataplaneMessage{},
		activeRules: map[string]guardRule{},
	}
	client.enabled.Store(true)
	t.Cleanup(func() { client.stop() })

	rule := guardRule{
		RuleID:      912,
		ListenPort:  reserveFreeTCPPort(t),
		BindAddress: "127.0.0.1",
		TargetIP:    "127.0.0.1",
		TargetPort:  9,
		Protocol:    "tcp",
	}
	if _, err := client.syncGuards(Config{}, []guardRule{rule}, nil); err != nil {
		t.Fatalf("initial syncGuards failed: %v", err)
	}
	if spawns := countSpawnLines(spawnLog); spawns != 1 {
		t.Fatalf("expected exactly 1 dataplane spawn after initial apply, got %d", spawns)
	}

	states := []localRuleState{{
		Port:        strconv.Itoa(rule.ListenPort),
		RuleID:      rule.RuleID,
		ForwardType: "guard",
		Protocol:    "tcp",
	}}

	// Hold rpcMu so a racing trafficSnapshot passes its unlocked pre-check while the
	// dataplane is still alive, then stalls before entering c.mu until after crash-disable.
	client.rpcMu.Lock()
	snapDone := make(chan map[string]nativeTrafficSample, 1)
	go func() {
		snapDone <- client.trafficSnapshot(states)
	}()
	time.Sleep(30 * time.Millisecond)

	client.mu.Lock()
	proc := client.cmd.Process
	client.mu.Unlock()
	if proc == nil {
		client.rpcMu.Unlock()
		t.Fatal("expected live fake dataplane child process")
	}
	_ = proc.Kill()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !client.enabled.Load() && !client.processAlive.Load() {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if client.enabled.Load() || client.processAlive.Load() {
		client.rpcMu.Unlock()
		t.Fatalf("expected crash-disable before releasing rpcMu, enabled=%v alive=%v",
			client.enabled.Load(), client.processAlive.Load())
	}

	client.rpcMu.Unlock()

	select {
	case snap := <-snapDone:
		if snap != nil {
			t.Fatalf("expected nil snapshot after crash-disable, got %+v", snap)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for racing trafficSnapshot to return")
	}

	if spawns := countSpawnLines(spawnLog); spawns != 1 {
		t.Fatalf("racing trafficSnapshot respawned orphaned dataplane after crash-disable: spawns=%d", spawns)
	}
	client.mu.Lock()
	stillCmd := client.cmd
	client.mu.Unlock()
	if stillCmd != nil || client.processAlive.Load() {
		t.Fatalf("expected no running dataplane after crash-disable, cmd=%v alive=%v", stillCmd != nil, client.processAlive.Load())
	}

	// Direct ensureStartedLocked must also refuse to spawn while crash-disabled (enabled=false, stopping=false).
	client.mu.Lock()
	ensureErr := client.ensureStartedLocked()
	client.mu.Unlock()
	if ensureErr == nil {
		t.Fatal("expected ensureStartedLocked to reject spawn when enabled=false")
	}
	if spawns := countSpawnLines(spawnLog); spawns != 1 {
		t.Fatalf("ensureStartedLocked spawned dataplane while disabled: spawns=%d", spawns)
	}

	// Even if enabled is true again, call(..., allowStart=false) must never respawn a stopped dataplane.
	client.enabled.Store(true)
	if _, _, err := client.call(rustDataplaneCommand{Op: "snapshot"}, false); err == nil {
		t.Fatal("expected call(snapshot, allowStart=false) to fail without spawning when dataplane is not running")
	}
	if spawns := countSpawnLines(spawnLog); spawns != 1 {
		t.Fatalf("call(snapshot, allowStart=false) unexpectedly spawned dataplane: spawns=%d", spawns)
	}
}
