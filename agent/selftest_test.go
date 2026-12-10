package main

import (
	"net"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestSelfTestProbeMethodDefaultsToTCPAndConnectForUDP(t *testing.T) {
	for _, test := range []selfTest{
		{Protocol: "udp"},
		{Protocol: "UDP", Method: "tcp"},
		{Protocol: "UDP", Method: "tcping"},
		{Protocol: "UDP", Method: "connect"},
		{Method: "udp"},
		{Method: "connect"},
		{Protocol: "tcp", Method: "connect"},
		{Protocol: "both", Method: "connect"},
	} {
		if got := selfTestProbeMethod(test); got != "connect" {
			t.Fatalf("%+v selected %s, want connect", test, got)
		}
	}
	for _, test := range []selfTest{
		{Protocol: "ping"},
		{Protocol: "ping", Method: "ping"},
		{Protocol: "tcp", Method: "ping"},
		{Protocol: "both", Method: "ping"},
		{Protocol: "udp", Method: "ping"},
		{Method: "ping"},
	} {
		if got := selfTestProbeMethod(test); got != "ping" {
			t.Fatalf("%+v selected %s, want ping", test, got)
		}
	}
	for _, test := range []selfTest{
		{Protocol: "tcp"},
		{Protocol: "tcp", Method: "tcp"},
		{Protocol: "tcp", Method: "tcping"},
		{Protocol: "both"},
		{Protocol: "both", Method: "tcp"},
		{Protocol: "both", Method: "tcping"},
		{Protocol: "ping", Method: "tcp"},
		{Protocol: "ping", Method: "tcping"},
		{Method: "tcp"},
		{Method: "tcping"},
		{},
	} {
		if got := selfTestProbeMethod(test); got != "tcp" {
			t.Fatalf("%+v selected %s, want tcp", test, got)
		}
	}
}

func TestFormatSelfTestConnectMessageAndExecution(t *testing.T) {
	if got := formatSelfTestConnectMessage(selfTest{TargetIP: "198.51.100.1", TargetPort: 51820}, true, 18, "198.51.100.1"); got != "目标 198.51.100.1:51820 连接可达，延迟 18ms" {
		t.Fatalf("unexpected reachable IP message: %q", got)
	}
	if got := formatSelfTestConnectMessage(selfTest{TargetIP: "udp.example.com", TargetPort: 51820}, true, 22, "198.51.100.2"); got != "目标 udp.example.com:51820 连接可达，延迟 22ms，解析到 198.51.100.2" {
		t.Fatalf("unexpected reachable domain message: %q", got)
	}
	if got := formatSelfTestConnectMessage(selfTest{TargetIP: "198.51.100.1", TargetPort: 0}, true, 9, "198.51.100.1"); got != "目标 198.51.100.1 连接可达，延迟 9ms" {
		t.Fatalf("unexpected portless reachable message: %q", got)
	}
	if got := formatSelfTestConnectMessage(selfTest{TargetIP: "198.51.100.1", TargetPort: 51820}, false, 0, ""); got != "目标 198.51.100.1:51820 连接不可达或超时" {
		t.Fatalf("unexpected unreachable message: %q", got)
	}
	if got := formatSelfTestConnectMessage(selfTest{TargetIP: "198.51.100.1", TargetPort: 0}, false, 0, ""); got != "目标 198.51.100.1 连接不可达或超时" {
		t.Fatalf("unexpected portless unreachable message: %q", got)
	}

	originalDial := dialNetworkTimeout
	t.Cleanup(func() { dialNetworkTimeout = originalDial })

	// Connect self-test succeeds on TCP RST (ECONNREFUSED) and uses port 22 when TargetPort == 0.
	var dialed string
	dialNetworkTimeout = func(network, address string, _ time.Duration) (net.Conn, error) {
		dialed = network + ":" + address
		return nil, syscall.ECONNREFUSED
	}
	latency, reachable, resolved, target, msg := runSelfTestTCPOrConnect(selfTest{
		TestID: 1, TargetIP: "198.51.100.9", TargetPort: 0, Protocol: "udp", Method: "connect",
	}, "connect")
	if !reachable || latency < 1 || resolved != "198.51.100.9" || target != "198.51.100.9" || dialed != "tcp:198.51.100.9:22" {
		t.Fatalf("unexpected portless connect self-test result: latency=%d reachable=%v resolved=%q target=%q dialed=%q msg=%q", latency, reachable, resolved, target, dialed, msg)
	}
	if !strings.HasPrefix(msg, "目标 198.51.100.9 连接可达，延迟 ") {
		t.Fatalf("unexpected connect self-test reachable message: %q", msg)
	}

	// Unroutable connect self-test returns unreachable with zero latency.
	dialNetworkTimeout = func(string, string, time.Duration) (net.Conn, error) {
		return nil, syscall.ENETUNREACH
	}
	latency, reachable, resolved, target, msg = runSelfTestTCPOrConnect(selfTest{
		TestID: 2, TargetIP: "198.51.100.9", TargetPort: 51820, Protocol: "udp", Method: "connect",
	}, "connect")
	if reachable || latency != 0 || resolved != "" || target != "198.51.100.9:51820" || msg != "目标 198.51.100.9:51820 连接不可达或超时" {
		t.Fatalf("unexpected unreachable connect self-test result: latency=%d reachable=%v resolved=%q target=%q msg=%q", latency, reachable, resolved, target, msg)
	}
}

func TestFormatSelfTestPingMessageMentionsUDPOnlyForUDPRules(t *testing.T) {
	udpFail := formatSelfTestPingMessage(selfTest{TargetIP: "198.51.100.1", Protocol: "udp"}, false, 0, "timeout")
	if !strings.Contains(udpFail, "不代表 UDP 端口不通") {
		t.Fatalf("expected UDP disclaimer for udp protocol, got %q", udpFail)
	}
	for _, tc := range []selfTest{
		{TargetIP: "198.51.100.1", Protocol: "tcp", Method: "ping"},
		{TargetIP: "198.51.100.1", Protocol: "both", Method: "ping"},
		{TargetIP: "198.51.100.1", Protocol: "ping", Method: "ping"},
		{TargetIP: "198.51.100.1", Kind: "tunnel", Protocol: "ping", Method: "ping"},
		{TargetIP: "198.51.100.1", Kind: "tunnel-hop", Protocol: "tcp", Method: "ping"},
	} {
		msg := formatSelfTestPingMessage(tc, false, 0, "timeout")
		if strings.Contains(msg, "UDP") {
			t.Fatalf("unexpected UDP disclaimer for %+v: %q", tc, msg)
		}
		if !strings.Contains(msg, "ICMP Ping未收到响应或无法执行：timeout") {
			t.Fatalf("unexpected failure message for %+v: %q", tc, msg)
		}
	}
	okMsg := formatSelfTestPingMessage(selfTest{TargetIP: "198.51.100.1", Protocol: "udp"}, true, 18, "")
	if okMsg != "目标 198.51.100.1 ICMP Ping可达，延迟 18ms" {
		t.Fatalf("unexpected success message: %q", okMsg)
	}
}

func TestSelfTestPollingOnlyFallsBackWithoutEventStream(t *testing.T) {
	if selfTestIdlePollInterval < agentPresenceInterval {
		t.Fatalf("idle self-test fallback polls too often: got=%s minimum=%s", selfTestIdlePollInterval, agentPresenceInterval)
	}
	if shouldPollSelfTests(true) {
		t.Fatal("connected event streams already wake the heartbeat and must suppress idle self-test polling")
	}
	if !shouldPollSelfTests(false) {
		t.Fatal("self-test polling must remain available while the event stream is disconnected")
	}
}

func TestSelfTestInFlightDeduplicatesRetries(t *testing.T) {
	selfTestInFlightMu.Lock()
	selfTestInFlight = map[int]bool{}
	selfTestInFlightMu.Unlock()
	t.Cleanup(func() {
		selfTestInFlightMu.Lock()
		selfTestInFlight = map[int]bool{}
		selfTestInFlightMu.Unlock()
	})

	if !claimSelfTest(77) {
		t.Fatal("first delivery should claim the test")
	}
	if claimSelfTest(77) {
		t.Fatal("duplicate delivery must not run concurrently")
	}
	releaseSelfTest(77)
	if !claimSelfTest(77) {
		t.Fatal("a released test should be retryable")
	}
}

func TestTunnelSelfTestsRetryTransientListenerReadiness(t *testing.T) {
	for _, kind := range []string{"tunnel", "tunnel-hop", "forward-via-tunnel", "forward-via-tunnel-entry", "forward-chain"} {
		if attempts := selfTestTCPAttempts(selfTest{Kind: kind}); attempts != 4 {
			t.Fatalf("kind %s attempts = %d, want 4", kind, attempts)
		}
	}
	if attempts := selfTestTCPAttempts(selfTest{Kind: ""}); attempts != 1 {
		t.Fatalf("direct test attempts = %d, want 1", attempts)
	}
}

func TestTunnelAndMultiEntrySelfTestsWaitForRuntime(t *testing.T) {
	for _, test := range []selfTest{
		{Kind: "tunnel"},
		{Kind: "tunnel-hop"},
		{Kind: "forward-via-tunnel-entry"},
		{Kind: "forward-chain"},
	} {
		if !selfTestDependsOnRuntime(test) {
			t.Fatalf("test %+v should wait for runtime", test)
		}
		if window := selfTestTCPReadinessWindow(test); window != selfTestRuntimeReadinessWindow {
			t.Fatalf("test %+v readiness window=%s", test, window)
		}
	}
	if selfTestDependsOnRuntime(selfTest{}) {
		t.Fatal("direct rule test must not wait for unrelated runtime actions")
	}
	if selfTestDependsOnRuntime(selfTest{Kind: "forward-chain-target"}) {
		t.Fatal("forward-chain final target must not wait for runtime actions")
	}
	if attempts := selfTestTCPAttempts(selfTest{Kind: "forward-chain-target"}); attempts != 1 {
		t.Fatalf("forward-chain final target attempts=%d, want 1", attempts)
	}
	if window := selfTestTCPReadinessWindow(selfTest{Kind: "tunnel", runtimeActionsWaited: true}); window != selfTestPostActionReadinessWindow {
		t.Fatalf("post-action readiness window=%s, want %s", window, selfTestPostActionReadinessWindow)
	}
	if total := selfTestActionWaitWindow + selfTestPostActionReadinessWindow; total > selfTestRuntimeReadinessWindow {
		t.Fatalf("action wait plus probe window=%s exceeds manual test budget=%s", total, selfTestRuntimeReadinessWindow)
	}
}

func TestWaitForActionBatchReportsCompletion(t *testing.T) {
	first := make(chan struct{})
	second := make(chan struct{})
	close(first)
	close(second)
	if !waitForActionBatch([]<-chan struct{}{first, nil, second}, time.Second) {
		t.Fatal("completed action batch reported a timeout")
	}
}

func TestActionWaitTimeoutKeepsFullRuntimeReadinessWindow(t *testing.T) {
	pending := make(chan struct{})
	actionsCompleted := waitForActionBatch([]<-chan struct{}{pending}, 5*time.Millisecond)
	if actionsCompleted {
		t.Fatal("unfinished action batch reported completion")
	}
	test := selfTest{Kind: "tunnel", runtimeActionsWaited: actionsCompleted}
	if window := selfTestTCPReadinessWindow(test); window != selfTestRuntimeReadinessWindow {
		t.Fatalf("timed-out action wait selected readiness window=%s, want %s", window, selfTestRuntimeReadinessWindow)
	}
}

func TestSelfTestRetryDelayIsBounded(t *testing.T) {
	if got := selfTestRetryDelay(1); got != 250*time.Millisecond {
		t.Fatalf("first retry delay=%s", got)
	}
	if got := selfTestRetryDelay(100); got != selfTestRetryMaxDelay {
		t.Fatalf("retry delay was not capped: %s", got)
	}
}
