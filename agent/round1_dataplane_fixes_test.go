package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	"syscall"
	"testing"
	"time"
)

// Helper subprocess used by dataplane bridge tests to speak the stdio JSON RPC
// protocol deterministically without requiring a compiled Rust binary.
func TestRound1MockDataplaneHelperProcess(t *testing.T) {
	mode := os.Getenv("JF_TEST_MOCK_DATAPLANE_MODE")
	if mode == "" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	enc := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var cmd rustDataplaneCommand
		if err := json.Unmarshal(scanner.Bytes(), &cmd); err != nil {
			continue
		}
		switch cmd.Op {
		case "shutdown":
			os.Exit(0)
		case "apply":
			if mode == "fail-second-apply" {
				// Succeed on initial apply, exit abruptly on subsequent apply.
				mode = "fail-now"
			} else if mode == "fail-now" {
				os.Exit(1)
			} else if mode == "oversized-line" {
				// Emit a line exceeding rustDataplaneMaxLineBytes and stay alive
				// waiting on stdin to verify readLoop kills the process instead of
				// hanging forever in cmd.Wait().
				_, _ = os.Stdout.Write(bytes.Repeat([]byte("A"), rustDataplaneMaxLineBytes+4096))
				_, _ = os.Stdout.Write([]byte("\n"))
				time.Sleep(30 * time.Second)
				os.Exit(0)
			}
			if mode == "delay-apply" {
				time.Sleep(40 * time.Millisecond)
			}
			ids := make([]string, 0, len(cmd.Guards))
			for _, g := range cmd.Guards {
				ids = append(ids, guardID(g))
			}
			_ = enc.Encode(rustDataplaneMessage{
				Type:         "ack",
				ID:           cmd.ID,
				OK:           true,
				ActiveGuards: ids,
			})
		case "snapshot":
			_ = enc.Encode(rustDataplaneMessage{
				Type: "stats",
				ID:   cmd.ID,
				OK:   true,
				Guards: []rustDataplaneGuardStat{{
					RuleID:   701,
					Port:     17001,
					Protocol: "tcp",
					TCPReady: true,
					In:       4096,
					Out:      8192,
					Conns:    3,
					Epoch:    "rs-01978377aabb-0001",
				}},
			})
		}
	}
	os.Exit(0)
}

func writeMockDataplaneWrapper(t *testing.T, mode string) string {
	t.Helper()
	testBin, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test binary: %v", err)
	}
	wrapper := filepath.Join(t.TempDir(), "mock-dataplane.sh")
	script := fmt.Sprintf("#!/bin/sh\nJF_TEST_MOCK_DATAPLANE_MODE=%q exec %q -test.run=^TestRound1MockDataplaneHelperProcess$\n", mode, testBin)
	if err := os.WriteFile(wrapper, []byte(script), 0755); err != nil {
		t.Fatalf("write mock dataplane wrapper: %v", err)
	}
	return wrapper
}

func newTestDataplaneClient(bin string) *rustDataplaneClient {
	c := &rustDataplaneClient{
		binaryPath:  bin,
		pending:     map[uint64]chan rustDataplaneMessage{},
		activeRules: map[string]guardRule{},
	}
	c.enabled.Store(true)
	return c
}

// #18: Rust dataplane epoch must be SHA-256 hex encoded so validTrafficByteIdentity passes.
func TestRound1DataplaneTrafficEpochValidSHA256Identity(t *testing.T) {
	rawEpoch := "rs-01978377aabb-0001"
	got := rustDataplaneTrafficEpoch(rawEpoch)
	wantSum := sha256.Sum256([]byte(rawEpoch))
	want := hex.EncodeToString(wantSum[:])
	if got != want {
		t.Fatalf("rustDataplaneTrafficEpoch(%q) = %q, want %q", rawEpoch, got, want)
	}
	if !validTrafficByteIdentity(trafficSourceGuardNative, got) {
		t.Fatalf("epoch %q failed validTrafficByteIdentity", got)
	}
	if rustDataplaneTrafficEpoch("   ") != "" {
		t.Fatal("expected blank epoch to normalize to empty string")
	}

	client := newTestDataplaneClient(writeMockDataplaneWrapper(t, "normal"))
	defer client.stop()
	rule := guardRule{RuleID: 701, ListenPort: 17001, TargetIP: "127.0.0.1", TargetPort: 18001, Protocol: "tcp"}
	if _, err := client.syncGuards(Config{}, []guardRule{rule}, []guardRule{rule}); err != nil {
		t.Fatalf("syncGuards: %v", err)
	}
	snap := client.trafficSnapshot([]localRuleState{{
		RuleID:      701,
		Port:        "17001",
		Protocol:    "tcp",
		ForwardType: "guard",
	}})
	sample, ok := snap["17001"]
	if !ok {
		t.Fatalf("missing snapshot for port 17001: %+v", snap)
	}
	if sample.epoch != want {
		t.Fatalf("snapshot epoch = %q, want %q", sample.epoch, want)
	}
	if !validTrafficByteIdentity(sample.source, sample.epoch) {
		t.Fatalf("snapshot failed validTrafficByteIdentity: source=%q epoch=%q", sample.source, sample.epoch)
	}
	if sample.counters.In != 4096 || sample.counters.Out != 8192 || sample.counters.Connections != 3 {
		t.Fatalf("unexpected counters: %+v", sample.counters)
	}
}

// #20: Serialize syncGuards/stopGuardsMatching, preserve lastDesired, return nil on failure,
// drain pending inside if c.cmd == cmd, and kill child on scanner.Err().
func TestRound1DataplaneBridgeConcurrentStopDesiredPreservationFailureAndScannerKill(t *testing.T) {
	// A. Concurrent stopGuardsMatching must not resurrect stopped guards and must preserve unready lastDesired rules.
	client := newTestDataplaneClient(writeMockDataplaneWrapper(t, "delay-apply"))
	defer client.stop()
	ruleA := guardRule{RuleID: 801, ListenPort: 28001, TargetIP: "127.0.0.1", TargetPort: 38001, Protocol: "tcp"}
	ruleB := guardRule{RuleID: 802, ListenPort: 28002, TargetIP: "127.0.0.1", TargetPort: 38002, Protocol: "tcp"}
	ruleC := guardRule{RuleID: 803, ListenPort: 28003, TargetIP: "127.0.0.1", TargetPort: 38003, Protocol: "tcp"}
	ruleUnready := guardRule{RuleID: 804, ListenPort: 28004, TargetIP: "127.0.0.1", TargetPort: 38004, Protocol: "tcp"}

	ready := []guardRule{ruleA, ruleB, ruleC}
	allDesired := []guardRule{ruleA, ruleB, ruleC, ruleUnready}
	if _, err := client.syncGuards(Config{}, ready, allDesired); err != nil {
		t.Fatalf("initial syncGuards: %v", err)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	var stoppedA, stoppedB []guardRule
	go func() {
		defer wg.Done()
		stoppedA = client.stopGuardsMatching(func(r guardRule) bool { return r.RuleID == ruleA.RuleID })
	}()
	go func() {
		defer wg.Done()
		stoppedB = client.stopGuardsMatching(func(r guardRule) bool { return r.RuleID == ruleB.RuleID })
	}()
	wg.Wait()

	if len(stoppedA) != 1 || stoppedA[0].RuleID != ruleA.RuleID {
		t.Fatalf("unexpected stoppedA: %+v", stoppedA)
	}
	if len(stoppedB) != 1 || stoppedB[0].RuleID != ruleB.RuleID {
		t.Fatalf("unexpected stoppedB: %+v", stoppedB)
	}
	active := client.activeGuardRules()
	if len(active) != 1 || active[0].RuleID != ruleC.RuleID {
		t.Fatalf("expected only ruleC active after concurrent stops, got %+v", active)
	}
	client.mu.Lock()
	desiredCopy := append([]guardRule(nil), client.lastDesired...)
	client.mu.Unlock()
	desiredIDs := map[int]bool{}
	for _, r := range desiredCopy {
		desiredIDs[r.RuleID] = true
	}
	if !desiredIDs[ruleC.RuleID] || !desiredIDs[ruleUnready.RuleID] || desiredIDs[ruleA.RuleID] || desiredIDs[ruleB.RuleID] {
		t.Fatalf("lastDesired was clobbered or kept stopped rules: %+v", desiredCopy)
	}

	// B. stopGuardsMatching must return nil when Apply fails.
	failClient := newTestDataplaneClient(writeMockDataplaneWrapper(t, "fail-second-apply"))
	defer failClient.stop()
	if _, err := failClient.syncGuards(Config{}, []guardRule{ruleA}, []guardRule{ruleA}); err != nil {
		t.Fatalf("initial failClient sync: %v", err)
	}
	if stopped := failClient.stopGuardsMatching(func(r guardRule) bool { return r.RuleID == ruleA.RuleID }); stopped != nil {
		t.Fatalf("expected nil on failed stopGuardsMatching, got %+v", stopped)
	}

	// C. Oversized stdout line (bufio.ErrTooLong) must kill child and not hang cmd.Wait().
	oversizedClient := newTestDataplaneClient(writeMockDataplaneWrapper(t, "oversized-line"))
	defer oversizedClient.stop()
	start := time.Now()
	if _, err := oversizedClient.syncGuards(Config{}, []guardRule{ruleA}, []guardRule{ruleA}); err == nil {
		t.Fatal("expected error when dataplane emits oversized line")
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("oversized line hung readLoop/cmd.Wait for %v", elapsed)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && oversizedClient.processAlive.Load() {
		time.Sleep(10 * time.Millisecond)
	}
	if oversizedClient.processAlive.Load() {
		t.Fatal("expected oversized stdout error to kill child and clear processAlive")
	}

	// D. Stale readLoop exiting after c.cmd changed must NOT close the new process's pending RPC channel.
	staleClient := &rustDataplaneClient{
		pending:     map[uint64]chan rustDataplaneMessage{},
		activeRules: map[string]guardRule{},
	}
	staleClient.enabled.Store(true)
	oldCmd := exec.Command("/bin/sh", "-c", "exit 0")
	oldStdout, err := oldCmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := oldCmd.Start(); err != nil {
		t.Fatal(err)
	}
	newCmd := exec.Command("/bin/sh", "-c", "exit 0")
	newCh := make(chan rustDataplaneMessage, 1)
	staleClient.mu.Lock()
	staleClient.cmd = newCmd // Already replaced by a newer process!
	staleClient.mu.Unlock()
	staleClient.pendingMu.Lock()
	staleClient.pending[999] = newCh
	staleClient.pendingMu.Unlock()

	staleClient.readLoop(oldCmd, oldStdout)

	staleClient.pendingMu.Lock()
	stillPresent := staleClient.pending[999] == newCh
	staleClient.pendingMu.Unlock()
	if !stillPresent {
		t.Fatal("stale readLoop drained pending channel belonging to newer process")
	}
	select {
	case _, ok := <-newCh:
		if !ok {
			t.Fatal("stale readLoop closed pending channel belonging to newer process")
		}
	default:
	}
}

// #19: GOST delta sync forward/rollback ordering and omitting 40004 skips from rollback.
func TestRound1GostDeltaDependencyOrderingAndSkip40004(t *testing.T) {
	live := map[string]any{
		"limiters": []any{map[string]any{"name": "lim-old", "limits": []any{"$ 1MB 1MB"}}},
		"chains":   []any{map[string]any{"name": "chain-old", "hops": []any{map[string]any{"name": "h1"}}}},
		"services": []any{
			map[string]any{"name": "svc-keep", "addr": ":10001", "limiter": "lim-old", "handler": map[string]any{"chain": "chain-old"}},
			map[string]any{"name": "svc-gone", "addr": ":10002"},
		},
	}
	desired := map[string]any{
		"limiters": []any{map[string]any{"name": "lim-new", "limits": []any{"$ 2MB 2MB"}}},
		"chains":   []any{map[string]any{"name": "chain-new", "hops": []any{map[string]any{"name": "h2"}}}},
		"services": []any{
			map[string]any{"name": "svc-keep", "addr": ":10001", "limiter": "lim-new", "handler": map[string]any{"chain": "chain-new"}},
		},
	}
	plan, reason, err := planGostDelta(live, desired)
	if err != nil || reason != "" {
		t.Fatalf("planGostDelta err=%v reason=%q", err, reason)
	}

	var requests []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entry := r.Method + " " + r.URL.Path
		requests = append(requests, entry)
		// svc-gone was already absent -> 40004; rollback must NOT recreate it!
		if entry == "DELETE /config/services/svc-gone" {
			w.WriteHeader(400)
			_, _ = io.WriteString(w, `{"code":40004}`)
			return
		}
		w.WriteHeader(200)
		_, _ = io.WriteString(w, `{}`)
	}))
	defer server.Close()

	var restore func() bool
	if err := applyGostDelta(context.Background(), gostAPIClient{server.Client(), server.URL}, plan, func(fn func() bool) { restore = fn }); err != nil {
		t.Fatalf("applyGostDelta: %v", err)
	}
	wantForward := []string{
		"DELETE /config/services/svc-gone",
		"POST /config/limiters",
		"POST /config/chains",
		"PUT /config/services/svc-keep",
		"DELETE /config/chains/chain-old",
		"DELETE /config/limiters/lim-old",
	}
	if strings.Join(requests, "|") != strings.Join(wantForward, "|") {
		t.Fatalf("forward order:\ngot:  %v\nwant: %v", requests, wantForward)
	}

	requests = nil
	if restore == nil || !restore() {
		t.Fatal("restore failed")
	}
	// Note: svc-gone returned 40004 on DELETE so it MUST NOT be recreated by POST /config/services!
	wantRollback := []string{
		"POST /config/limiters",
		"POST /config/chains",
		"PUT /config/services/svc-keep",
		"DELETE /config/chains/chain-new",
		"DELETE /config/limiters/lim-new",
	}
	if strings.Join(requests, "|") != strings.Join(wantRollback, "|") {
		t.Fatalf("rollback order:\ngot:  %v\nwant: %v", requests, wantRollback)
	}
}

// #21: PROXY protocol v2 signature re-check, version check before length, and overall deadline.
func TestRound1ProxyProtocolV2DivergenceAndOverallDeadline(t *testing.T) {
	// 1. Non-PROXY data starting with \r\n whose bytes 14..15 are 0xffff (65535)
	// must NOT be misparsed as a 65KB v2 header, and trailing stream bytes must stay intact.
	c1, s1 := net.Pipe()
	defer c1.Close()
	defer s1.Close()
	go func() {
		_, _ = c1.Write([]byte("NOT_PROXY_DA\xff\xffTAIL"))
		_ = c1.Close()
	}()
	_, rem, ok, err := consumeProxyProtocolFromConn(s1, []byte("\r\n"), 200*time.Millisecond)
	if err != nil {
		t.Fatalf("non-PROXY starting with CRLF returned error: %v", err)
	}
	if ok {
		t.Fatal("non-PROXY starting with CRLF was parsed as PROXY protocol")
	}
	tail, err := io.ReadAll(s1)
	if err != nil {
		t.Fatalf("read trailing non-PROXY bytes: %v", err)
	}
	full := string(rem) + string(tail)
	if want := "\r\nNOT_PROXY_DA\xff\xffTAIL"; full != want {
		t.Fatalf("reconstructed payload = %q (rem=%q tail=%q), want %q", full, rem, tail, want)
	}

	// 2. Short non-PROXY data starting with \r followed by immediate EOF must pass through cleanly.
	c2, s2 := net.Pipe()
	defer c2.Close()
	defer s2.Close()
	go func() {
		_, _ = c2.Write([]byte("X"))
		_ = c2.Close()
	}()
	_, rem, ok, err = consumeProxyProtocolFromConn(s2, []byte("\r"), 200*time.Millisecond)
	if err != nil || ok || string(rem) != "\rX" {
		t.Fatalf("short non-PROXY got rem=%q ok=%v err=%v", rem, ok, err)
	}

	// 3. Matching v2 signature with invalid version nibble (0x31) and huge length (0xffff)
	// must reject immediately without waiting to read 65535 bytes.
	c3, s3 := net.Pipe()
	defer c3.Close()
	defer s3.Close()
	badVer := append(append([]byte(nil), proxyProtocolV2Signature...), 0x31, 0x11, 0xff, 0xff)
	start := time.Now()
	_, _, _, err = consumeProxyProtocolFromConn(s3, badVer, 2*time.Second)
	if err == nil || !strings.Contains(err.Error(), "invalid proxy protocol v2 version") {
		t.Fatalf("expected invalid v2 version error, got %v", err)
	}
	if time.Since(start) > 200*time.Millisecond {
		t.Fatalf("invalid v2 version waited for payload instead of failing fast: %v", time.Since(start))
	}

	// 4. Slowloris overall deadline test (v1): dribbling 1 byte every 25ms must fail near 80ms, not keep resetting.
	c4, s4 := net.Pipe()
	defer c4.Close()
	defer s4.Close()
	go func() {
		payload := []byte("ROXY TCP4 1.2.3.4 5.6.7.8 1234 5678\r\n")
		for _, b := range payload {
			time.Sleep(25 * time.Millisecond)
			if _, werr := c4.Write([]byte{b}); werr != nil {
				return
			}
		}
	}()
	start = time.Now()
	_, _, _, err = consumeProxyProtocolFromConn(s4, []byte("P"), 80*time.Millisecond)
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected slowloris v1 read to time out")
	}
	if elapsed > 250*time.Millisecond {
		t.Fatalf("v1 slowloris exceeded overall deadline (deadline was reset per Read): %v", elapsed)
	}

	// 5. Slowloris overall deadline test (v2): dribbling 1 byte every 25ms must fail near 80ms.
	c5, s5 := net.Pipe()
	defer c5.Close()
	defer s5.Close()
	go func() {
		full := buildProxyProtocol(2, proxyProtocolInfo{SourceIP: "198.51.100.7", SourcePort: 51443, DestIP: "10.0.0.5", DestPort: 8443}, nil, nil, nil)
		for _, b := range full[2:] {
			time.Sleep(25 * time.Millisecond)
			if _, werr := c5.Write([]byte{b}); werr != nil {
				return
			}
		}
	}()
	start = time.Now()
	_, _, _, err = consumeProxyProtocolFromConn(s5, []byte("\r\n"), 80*time.Millisecond)
	elapsed = time.Since(start)
	if err == nil {
		t.Fatal("expected slowloris v2 read to time out")
	}
	if elapsed > 250*time.Millisecond {
		t.Fatalf("v2 slowloris exceeded overall deadline (deadline was reset per Read): %v", elapsed)
	}
}

// #22: Obsolete nftables connection-limit chains must be sorted and flushed before deletion.
func TestRound1ConnectionLimitsFlushesBeforeDeletingObsoleteChains(t *testing.T) {
	spec := connectionLimitSpec{UserID: 7, MaxConnections: 16, TCPPorts: []int{80}}
	keepChain := connectionLimitChain(spec)
	current := connectionLimitSnapshot{
		exists: true,
		chains: map[string]bool{
			"ingress":         true,
			"local":           true,
			"dispatch":        true,
			keepChain:         true,
			"user_99_limit_2": true,
			"user_12_limit_4": true,
		},
		rules: map[string][]string{
			keepChain:         {"jf-" + keepChain},
			"user_99_limit_2": {"jf-user_99_limit_2"},
			"user_12_limit_4": {"jf-user_12_limit_4"},
		},
	}
	plan := connectionLimitPlan([]connectionLimitSpec{spec}, current)
	table := "inet " + connectionLimitTable
	wantSuffix := fmt.Sprintf(
		"flush chain %s user_12_limit_4\ndelete chain %s user_12_limit_4\nflush chain %s user_99_limit_2\ndelete chain %s user_99_limit_2\n",
		table, table, table, table,
	)
	if !strings.HasSuffix(plan, wantSuffix) {
		t.Fatalf("expected sorted flush+delete suffix:\nwant:\n%s\ngot plan:\n%s", wantSuffix, plan)
	}
}

type flakyAcceptListener struct {
	mu           sync.Mutex
	errorsLeft   int
	transientErr error
	conns        chan net.Conn
	closed       chan struct{}
	closeOnce    sync.Once
	acceptCalls  atomic.Int32
}

func (l *flakyAcceptListener) Accept() (net.Conn, error) {
	l.acceptCalls.Add(1)
	l.mu.Lock()
	if l.errorsLeft > 0 {
		l.errorsLeft--
		err := l.transientErr
		l.mu.Unlock()
		return nil, err
	}
	l.mu.Unlock()
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *flakyAcceptListener) Close() error {
	l.closeOnce.Do(func() { close(l.closed) })
	return nil
}

func (l *flakyAcceptListener) Addr() net.Addr {
	return &net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 12345}
}

// #23: protocolGuardServer.serveTCP must retry transient Accept errors and only exit on done or net.ErrClosed.
func TestRound1ProtocolGuardServeTCPRetriesTransientAcceptErrors(t *testing.T) {
	echoPort, stopEcho := startLocalTCPEcho(t)
	defer stopEcho()

	ln := &flakyAcceptListener{
		errorsLeft:   3,
		transientErr: syscall.EMFILE,
		conns:        make(chan net.Conn, 1),
		closed:       make(chan struct{}),
	}
	server := newProtocolGuardServer(guardRule{
		RuleID:     951,
		ListenPort: 29501,
		TargetIP:   "127.0.0.1",
		TargetPort: echoPort,
		Protocol:   "tcp",
	})
	server.tcpLn = ln
	servedDone := make(chan struct{})
	go func() {
		server.serveTCP(Config{})
		close(servedDone)
	}()

	clientSide, serverSide := net.Pipe()
	defer clientSide.Close()
	ln.conns <- serverSide

	msg := []byte("survived-emfile")
	_ = clientSide.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := clientSide.Write(msg); err != nil {
		t.Fatalf("write through guard after transient accept errors: %v", err)
	}
	got := make([]byte, len(msg))
	if _, err := io.ReadFull(clientSide, got); err != nil {
		t.Fatalf("read echoed bytes after transient accept errors: %v", err)
	}
	if !bytes.Equal(got, msg) {
		t.Fatalf("echo mismatch: got %q want %q", got, msg)
	}
	_ = clientSide.Close()

	// Closing listener with net.ErrClosed must exit serveTCP cleanly.
	_ = ln.Close()
	select {
	case <-servedDone:
	case <-time.After(time.Second):
		t.Fatal("serveTCP did not exit after net.ErrClosed")
	}
	server.close()
}

// #24 & #25: Failover proxy race-free target updates, TCP half-close, disable/shrink stop, and accept backoff.
func TestRound1FailoverProxyFixes(t *testing.T) {
	oldPersistentDir := persistentFailoverDir
	persistentFailoverDir = filepath.Join(t.TempDir(), "failover")
	t.Cleanup(func() { persistentFailoverDir = oldPersistentDir })

	// 1. TCP half-close preserves response after client CloseWrite().
	halfCloseBackend, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer halfCloseBackend.Close()
	go func() {
		for {
			c, aerr := halfCloseBackend.Accept()
			if aerr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				req, _ := io.ReadAll(conn)
				time.Sleep(40 * time.Millisecond)
				_, _ = conn.Write(append([]byte("RESP:"), req...))
			}(c)
		}
	}()
	backendPort := halfCloseBackend.Addr().(*net.TCPAddr).Port

	const ruleID = 920001
	const sourcePort = 62001
	t.Cleanup(func() { stopFailoverProxy(ruleID, sourcePort) })

	listenPort := failoverTestPort(t)
	spec := failoverSpec{
		Enabled:         true,
		ListenPort:      listenPort,
		BindAddress:     "127.0.0.1",
		Protocol:        "tcp",
		Strategy:        "fallback",
		FailoverSeconds: 60,
		RecoverSeconds:  120,
		Targets: []failoverTarget{
			{TargetIP: "127.0.0.1", TargetPort: backendPort},
			{TargetIP: "127.0.0.1", TargetPort: backendPort},
		},
	}
	if !startFailoverProxy(ruleID, sourcePort, spec, nil) {
		t.Fatal("startFailoverProxy failed")
	}

	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)), 2*time.Second)
	if err != nil {
		t.Fatalf("dial failover proxy: %v", err)
	}
	if _, err := conn.Write([]byte("half-close-request")); err != nil {
		t.Fatal(err)
	}
	if err := conn.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	resp, err := io.ReadAll(conn)
	_ = conn.Close()
	if err != nil {
		t.Fatalf("read half-closed response: %v", err)
	}
	if string(resp) != "RESP:half-close-request" {
		t.Fatalf("half-close response = %q, want %q", resp, "RESP:half-close-request")
	}

	// 1b. Half-close drain timeout prevents indefinite hang when upstream never sends FIN.
	stalledBackend, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer stalledBackend.Close()
	stalledRelease := make(chan struct{})
	defer close(stalledRelease)
	go func() {
		for {
			c, aerr := stalledBackend.Accept()
			if aerr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(io.Discard, conn)
				<-stalledRelease
			}(c)
		}
	}()
	prevDrainTimeout := failoverHalfCloseDrainTimeoutOverride.Swap(int64(80 * time.Millisecond))
	t.Cleanup(func() { failoverHalfCloseDrainTimeoutOverride.Store(prevDrainTimeout) })
	stalledPort := stalledBackend.Addr().(*net.TCPAddr).Port
	drainSpec := spec
	drainSpec.Targets = []failoverTarget{
		{TargetIP: "127.0.0.1", TargetPort: stalledPort},
		{TargetIP: "127.0.0.1", TargetPort: stalledPort},
	}
	if !startFailoverProxy(ruleID, sourcePort, drainSpec, nil) {
		t.Fatal("update to stalled backend failed")
	}
	drainConn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	drainStart := time.Now()
	_, _ = drainConn.Write([]byte("half-close-stalled"))
	_ = drainConn.(*net.TCPConn).CloseWrite()
	_ = drainConn.SetReadDeadline(time.Now().Add(time.Second))
	_, _ = io.ReadAll(drainConn)
	_ = drainConn.Close()
	if elapsed := time.Since(drainStart); elapsed > 600*time.Millisecond {
		t.Fatalf("half-close drain did not honor bounded deadline: %v", elapsed)
	}

	// 2. Concurrent in-place target updates while handleConn dials failing targets must not race (-race)
	//    and must not block on synchronous checkHealth().
	closedPort1 := failoverTestPort(t)
	closedPort2 := failoverTestPort(t)
	closedPort3 := failoverTestPort(t)
	failSpec := spec
	failSpec.Targets = []failoverTarget{
		{TargetIP: "127.0.0.1", TargetPort: closedPort1},
		{TargetIP: "127.0.0.1", TargetPort: closedPort2},
	}
	if !startFailoverProxy(ruleID, sourcePort, failSpec, nil) {
		t.Fatal("update to failing targets failed")
	}
	proxy := currentFailoverProxy(ruleID, sourcePort)
	if proxy == nil {
		t.Fatal("missing proxy")
	}
	var raceWG sync.WaitGroup
	raceWG.Add(1)
	go func() {
		defer raceWG.Done()
		for i := 0; i < 20; i++ {
			next := failSpec
			if i%2 == 0 {
				next.Targets = []failoverTarget{
					{TargetIP: "127.0.0.1", TargetPort: closedPort1},
					{TargetIP: "127.0.0.1", TargetPort: closedPort2},
					{TargetIP: "127.0.0.1", TargetPort: closedPort3},
				}
			}
			_ = startFailoverProxy(ruleID, sourcePort, next, nil)
			time.Sleep(time.Millisecond)
		}
	}()
	start := time.Now()
	for i := 0; i < 8; i++ {
		raceWG.Add(1)
		go func() {
			defer raceWG.Done()
			cA, cB := net.Pipe()
			_ = cB.Close()
			proxy.handleConn(cA)
		}()
	}
	raceWG.Wait()
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("dial failure path blocked unexpectedly (possible sync checkHealth storm): %v", elapsed)
	}

	// 3. Disabling failover (Enabled=false) must stop the running proxy and release the port (#25).
	disabled := failSpec
	disabled.Enabled = false
	if !startFailoverProxy(ruleID, sourcePort, disabled, nil) {
		t.Fatal("startFailoverProxy(Enabled=false) returned false")
	}
	if currentFailoverProxy(ruleID, sourcePort) != nil {
		t.Fatal("disabled failover proxy was leaked in failoverProxies")
	}
	rebind, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)))
	if err != nil {
		t.Fatalf("port %d not released after disabling failover: %v", listenPort, err)
	}
	_ = rebind.Close()

	// 4. Shrinking targets below 2 must also stop the running proxy and release the port (#25).
	if !startFailoverProxy(ruleID, sourcePort, spec, nil) {
		t.Fatal("restart failover proxy failed")
	}
	shrunk := spec
	shrunk.Targets = shrunk.Targets[:1]
	if !startFailoverProxy(ruleID, sourcePort, shrunk, nil) {
		t.Fatal("startFailoverProxy(<2 targets) returned false")
	}
	if currentFailoverProxy(ruleID, sourcePort) != nil {
		t.Fatal("shrunk failover proxy was leaked in failoverProxies")
	}
	rebind, err = net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)))
	if err != nil {
		t.Fatalf("port %d not released after shrinking targets < 2: %v", listenPort, err)
	}
	_ = rebind.Close()

	// 5. acceptLoop must back off on transient errors (no busy-spin) and exit on net.ErrClosed (#25).
	flakyLn := &flakyAcceptListener{
		errorsLeft:   100,
		transientErr: syscall.EMFILE,
		conns:        make(chan net.Conn),
		closed:       make(chan struct{}),
	}
	pLoop := &failoverProxy{
		ruleID: 920002,
		ln:     flakyLn,
		done:   make(chan struct{}),
	}
	loopDone := make(chan struct{})
	go func() {
		pLoop.acceptLoop()
		close(loopDone)
	}()
	time.Sleep(50 * time.Millisecond)
	calls := flakyLn.acceptCalls.Load()
	if calls > 10 {
		t.Fatalf("failover acceptLoop spun without backoff: %d calls in 50ms", calls)
	}
	// Set remaining errors to 0 and close listener with net.ErrClosed (without closing p.done).
	flakyLn.mu.Lock()
	flakyLn.errorsLeft = 0
	flakyLn.mu.Unlock()
	_ = flakyLn.Close()
	select {
	case <-loopDone:
	case <-time.After(time.Second):
		t.Fatal("failover acceptLoop did not exit on net.ErrClosed")
	}
}

// #26: syncProtocolGuardsLocked must stop obsolete guards before starting new guards on the same port.
func TestRound1SyncProtocolGuardsStopsObsoleteBeforeStartingReplacement(t *testing.T) {
	echoPort, stopEcho := startLocalTCPEcho(t)
	defer stopEcho()
	listenPort := reserveFreeTCPPort(t)

	prevRustEnabled := rustDataplane.enabled.Swap(false)
	protocolGuardMu.Lock()
	origGuards := protocolGuards
	origClosed := protocolGuardsClosed
	protocolGuards = map[string]*protocolGuardServer{}
	protocolGuardsClosed = false
	protocolGuardMu.Unlock()
	t.Cleanup(func() {
		protocolGuardMu.Lock()
		for _, srv := range protocolGuards {
			srv.close()
		}
		protocolGuards = origGuards
		protocolGuardsClosed = origClosed
		protocolGuardMu.Unlock()
		rustDataplane.enabled.Store(prevRustEnabled)
	})

	ruleOld := guardRule{
		RuleID:      961,
		ListenPort:  listenPort,
		BindAddress: "127.0.0.1",
		TargetIP:    "127.0.0.1",
		TargetPort:  echoPort,
		Protocol:    "both",
	}
	syncProtocolGuards(Config{}, []guardRule{ruleOld})

	ruleNew := ruleOld
	ruleNew.RuleID = 962
	syncProtocolGuards(Config{}, []guardRule{ruleNew})

	protocolGuardMu.Lock()
	_, oldStillPresent := protocolGuards[guardID(ruleOld)]
	newSrv := protocolGuards[guardID(ruleNew)]
	protocolGuardMu.Unlock()
	if oldStillPresent {
		t.Fatal("obsolete guard was not removed")
	}
	if newSrv == nil || newSrv.tcpLn == nil || newSrv.udpConn == nil {
		t.Fatalf("replacement guard failed to bind port %d (likely EADDRINUSE): %+v", listenPort, newSrv)
	}

	c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(listenPort)), 2*time.Second)
	if err != nil {
		t.Fatalf("dial replacement guard: %v", err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := c.Write([]byte("reassigned-ok")); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len("reassigned-ok"))
	if _, err := io.ReadFull(c, got); err != nil || string(got) != "reassigned-ok" {
		t.Fatalf("echo via replacement guard got=%q err=%v", got, err)
	}
}

// #27: serveUDP must unlock sessionMu during DialContext and cancel in-flight dial on close.
func TestRound1ProtocolGuardServeUDPUnlocksDuringDialAndCancelsOnClose(t *testing.T) {
	udpEcho, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer udpEcho.Close()
	var client1UpstreamAddr atomic.Value
	go func() {
		buf := make([]byte, 2048)
		for {
			n, addr, rerr := udpEcho.ReadFrom(buf)
			if rerr != nil {
				return
			}
			client1UpstreamAddr.Store(addr)
			_, _ = udpEcho.WriteTo(buf[:n], addr)
		}
	}()
	echoPort := udpEcho.LocalAddr().(*net.UDPAddr).Port

	guardUDP, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	guardPort := guardUDP.LocalAddr().(*net.UDPAddr).Port

	var dialCalls atomic.Int32
	secondDialStarted := make(chan struct{})
	secondDialCanceled := make(chan struct{})

	server := newProtocolGuardServer(guardRule{
		RuleID:     971,
		ListenPort: guardPort,
		TargetIP:   "127.0.0.1",
		TargetPort: echoPort,
		Protocol:   "udp",
	})
	server.udpConn = guardUDP
	server.udpDialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		n := dialCalls.Add(1)
		if n == 1 {
			return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, network, address)
		}
		close(secondDialStarted)
		<-ctx.Done()
		close(secondDialCanceled)
		return nil, ctx.Err()
	}
	serveDone := make(chan struct{})
	go func() {
		server.serveUDP()
		close(serveDone)
	}()
	defer server.close()

	// Client 1 establishes an active UDP session.
	c1, err := net.Dial("udp", guardUDP.LocalAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c1.Close()
	_ = c1.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := c1.Write([]byte("ping-1")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 64)
	n, err := c1.Read(buf)
	if err != nil || string(buf[:n]) != "ping-1" {
		t.Fatalf("client1 initial echo failed: n=%d err=%v", n, err)
	}

	// Client 2 triggers a slow blocking DialContext.
	c2, err := net.Dial("udp", guardUDP.LocalAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c2.Close()
	if _, err := c2.Write([]byte("trigger-slow-dial")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-secondDialStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("second UDP dial did not start")
	}

	// While client 2 is blocked inside DialContext, an existing UDP session's reply goroutine
	// must still be able to forward server replies and lock sessionMu without stalling!
	if upstreamAddr, ok := client1UpstreamAddr.Load().(net.Addr); ok && upstreamAddr != nil {
		if _, err := udpEcho.WriteTo([]byte("reply-during-dial"), upstreamAddr); err != nil {
			t.Fatalf("push server reply during slow dial: %v", err)
		}
		_ = c1.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		n, rerr := c1.Read(buf)
		if rerr != nil || string(buf[:n]) != "reply-during-dial" {
			t.Fatalf("existing UDP session blocked during concurrent DialContext: n=%d err=%v", n, rerr)
		}
	} else {
		t.Fatal("missing client1 upstream addr")
	}

	// Closing server must immediately cancel DialContext and exit serveUDP.
	server.close()
	select {
	case <-secondDialCanceled:
	case <-time.After(time.Second):
		t.Fatal("server.close() did not cancel blocking UDP DialContext")
	}
	select {
	case <-serveDone:
	case <-time.After(time.Second):
		t.Fatal("serveUDP did not exit cleanly after close")
	}
}

// #28: rejectSymlinksUpToRoot must reject symlinked parent directories while tolerating OS root symlinks (/var -> /private/var).
func TestRound1ManagedConfigRejectsSymlinkedParentDirectories(t *testing.T) {
	base := t.TempDir()
	outside := t.TempDir()

	realRoot := filepath.Join(base, "etc", "justforward", "runtime")
	symlinkParent := filepath.Join(base, "etc", "justforward-sym")
	if err := os.MkdirAll(filepath.Dir(symlinkParent), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, symlinkParent); err != nil {
		t.Fatal(err)
	}
	escapedRootNonExistent := filepath.Join(symlinkParent, "runtime")

	outsideExisting := filepath.Join(outside, "existing-runtime")
	if err := os.MkdirAll(outsideExisting, 0700); err != nil {
		t.Fatal(err)
	}
	escapedRootExisting := filepath.Join(symlinkParent, "existing-runtime")

	slotParent := filepath.Join(base, "etc", "justforward", "instances")
	if err := os.MkdirAll(slotParent, 0700); err != nil {
		t.Fatal(err)
	}
	symlinkSlot := filepath.Join(slotParent, "slot1")
	if err := os.Symlink(outside, symlinkSlot); err != nil {
		t.Fatal(err)
	}
	escapedSlotRoot := filepath.Join(symlinkSlot, "runtime")

	prev := managedConfigAllowedRoots
	managedConfigAllowedRoots = []string{realRoot, escapedRootNonExistent, escapedRootExisting, escapedSlotRoot}
	t.Cleanup(func() { managedConfigAllowedRoots = prev })

	b64 := base64.StdEncoding.EncodeToString([]byte(`{"ok":true}`))

	// Valid path under t.TempDir() (which is under /var/folders on macOS) must succeed!
	if _, err := applyManagedConfigs([]managedConfigSpec{{
		Path:          filepath.Join(realRoot, "gost.json"),
		ContentBase64: b64,
		Format:        "json",
	}}); err != nil {
		t.Fatalf("expected legitimate managed config path to succeed, got: %v", err)
	}

	// All symlinked parent paths must be rejected before creating or writing files.
	for _, badRoot := range []string{escapedRootNonExistent, escapedRootExisting, escapedSlotRoot} {
		target := filepath.Join(badRoot, "gost.json")
		if _, err := applyManagedConfigs([]managedConfigSpec{{
			Path:          target,
			ContentBase64: b64,
			Format:        "json",
		}}); err == nil {
			t.Fatalf("expected symlinked parent directory root %q to be rejected", badRoot)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, "runtime")); !os.IsNotExist(err) {
		t.Fatalf("symlinked parent escape created directory in outside dir: err=%v", err)
	}
}

// #29a & #29b: Inferred/trimmed GOST ServiceName matching + conntrack executable fallback resolution.
func TestRound1GostInferredServiceNameAndConntrackFallback(t *testing.T) {
	// #29a: Empty or padded ServiceName in managedConfigSpec must match in protectGostRuntimeRollback & tryGostAdditiveSync.
	dir := t.TempDir()
	prevRoots := managedConfigAllowedRoots
	prevRuntimePath := runtimeConfigPath
	prevTunnelPath := tunnelRuntimeConfigPath
	managedConfigAllowedRoots = append([]string{dir}, prevRoots...)
	runtimeConfigPath = filepath.Join(dir, "gost.json")
	tunnelRuntimeConfigPath = filepath.Join(dir, "tunnel-gost.json")
	t.Cleanup(func() {
		managedConfigAllowedRoots = prevRoots
		runtimeConfigPath = prevRuntimePath
		tunnelRuntimeConfigPath = prevTunnelPath
	})

	for _, rawService := range []string{"", "  " + runtimeServiceName + "  "} {
		if got := normalizedGostManagedServiceName(rawService, runtimeConfigPath); got != runtimeServiceName {
			t.Fatalf("normalizedGostManagedServiceName(%q, runtimeConfigPath) = %q, want %q", rawService, got, runtimeServiceName)
		}
	}
	if got := normalizedGostManagedServiceName("", tunnelRuntimeConfigPath); got != tunnelRuntimeServiceName {
		t.Fatalf("normalizedGostManagedServiceName(\"\", tunnelRuntimeConfigPath) = %q, want %q", got, tunnelRuntimeServiceName)
	}

	// Apply a config with empty ServiceName and empty services list -> tryGostAdditiveSync must find the backup
	// instead of returning "GOST sync missing managed config transaction"!
	tx, err := applyManagedConfigs([]managedConfigSpec{{
		Path:          runtimeConfigPath,
		ServiceName:   "",
		Format:        "json",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(`{"services":[]}`)),
	}})
	if err != nil {
		t.Fatalf("applyManagedConfigs: %v", err)
	}
	defer tx.commit()
	handled, err := tryGostAdditiveSync(runtimeServiceName, runtimeConfigPath, tx)
	if err != nil || !handled {
		t.Fatalf("tryGostAdditiveSync failed to match inferred ServiceName: handled=%v err=%v", handled, err)
	}

	// #29b: resolveConntrackExecutable falls back to /usr/sbin/conntrack and /sbin/conntrack.
	prevLookPath := ipLimitLookPath
	prevIsExec := ipLimitIsExecutable
	t.Cleanup(func() {
		ipLimitLookPath = prevLookPath
		ipLimitIsExecutable = prevIsExec
	})
	ipLimitLookPath = func(string) (string, error) { return "", errors.New("not in PATH") }
	ipLimitIsExecutable = func(path string) bool { return path == "/usr/sbin/conntrack" }
	if got, ok := resolveConntrackExecutable(); !ok || got != "/usr/sbin/conntrack" {
		t.Fatalf("expected /usr/sbin/conntrack fallback, got %q ok=%v", got, ok)
	}
	ipLimitIsExecutable = func(path string) bool { return path == "/sbin/conntrack" }
	if got, ok := resolveConntrackExecutable(); !ok || got != "/sbin/conntrack" {
		t.Fatalf("expected /sbin/conntrack fallback, got %q ok=%v", got, ok)
	}
	ipLimitIsExecutable = func(string) bool { return false }
	if got, ok := resolveConntrackExecutable(); ok || got != "" {
		t.Fatalf("expected false when conntrack missing everywhere, got %q ok=%v", got, ok)
	}
}
