package main

import (
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestAgentEventStreamScannerAcceptsLargeDesiredState(t *testing.T) {
	payload := strings.Repeat("x", 2*1024*1024)
	scanner := newAgentEventStreamScanner(strings.NewReader(payload + "\n"))
	if !scanner.Scan() {
		t.Fatalf("large event was rejected: %v", scanner.Err())
	}
	if got := len(scanner.Text()); got != len(payload) {
		t.Fatalf("event length = %d, want %d", got, len(payload))
	}
}

func TestAgentEventStreamChallengeNegotiationSkipsClockSync(t *testing.T) {
	resetAgentAuthChallengeCacheForTests()
	t.Cleanup(resetAgentAuthChallengeCacheForTests)
	previousPanelURL, _ := runtimePanelURL.Load().(string)
	runtimePanelURL.Store("")
	t.Cleanup(func() { runtimePanelURL.Store(previousPanelURL) })
	cfg := Config{PanelURL: "https://panel.example.test"}
	clockError := errors.New("event stream status: 401 Unauthorized: Request timestamp out of window")
	legacyErr := wrapAgentRequestAttemptError(clockError, agentRequestAuth{version: "v1"}, agentAuthResultRejected, false)
	if fastRetry := prepareAgentEventStreamRetry(cfg, legacyErr); fastRetry {
		t.Fatal("legacy timestamp rejection retried without a challenge")
	}

	observeAgentAuthCapability(cfg.PanelURL, agentAuthChallengeCapability)
	negotiationErr := wrapAgentRequestAttemptError(clockError, agentRequestAuth{version: "v1"}, agentAuthResultRejected, false)
	if fastRetry := prepareAgentEventStreamRetry(cfg, negotiationErr); !fastRetry {
		t.Fatal("negotiated event stream retry did not use challenge auth")
	}

	fallbackErr := wrapAgentRequestAttemptError(
		clockError,
		agentRequestAuth{version: "v1", challengeKnownAtStart: true},
		agentAuthResultRejected,
		false,
	)
	if fastRetry := prepareAgentEventStreamRetry(cfg, fallbackErr); fastRetry {
		t.Fatal("challenge fetch failure retried legacy auth without a new challenge")
	}

	ordinaryV2Err := wrapAgentRequestAttemptError(io.EOF, agentRequestAuth{version: "v2"}, "", false)
	if fastRetry := prepareAgentEventStreamRetry(cfg, ordinaryV2Err); fastRetry {
		t.Fatal("ordinary v2 disconnect bypassed exponential backoff")
	}

	authenticatedErr := wrapAgentRequestAttemptError(
		clockError,
		agentRequestAuth{version: "v2"},
		agentAuthResultAccepted,
		true,
	)
	if fastRetry := prepareAgentEventStreamRetry(cfg, authenticatedErr); fastRetry {
		t.Fatal("authenticated stream business error bypassed exponential backoff")
	}
}

func TestHandleAgentDesiredStatePushAppliesExplicitEmptyRunningRulesAndProbes(t *testing.T) {
	heartbeatStateMu.Lock()
	prevState := heartbeatStateCache
	prevSigs := heartbeatStateSignatures
	heartbeatStateCache = heartbeatStateSnapshot{
		RunningRules: []runningRule{{RuleID: 77, SourcePort: 18077, Protocol: "tcp", ForwardType: "realm"}},
		RuleLatencyProbes: []ruleLatencyProbe{{
			RuleID:     77,
			TargetIP:   "198.51.100.7",
			TargetPort: 443,
		}},
	}
	heartbeatStateSignatures = map[string]string{
		"runningRules":      "sig-rules",
		"ruleLatencyProbes": "sig-probes",
	}
	heartbeatStateMu.Unlock()
	rememberDesiredRunningRules(heartbeatStateCache.RunningRules)
	t.Cleanup(func() {
		heartbeatStateMu.Lock()
		heartbeatStateCache = prevState
		heartbeatStateSignatures = prevSigs
		heartbeatStateMu.Unlock()
		rememberDesiredRunningRules(prevState.RunningRules)
	})

	// Omitted slices in JSON decode as nil and must preserve existing cached state.
	var omittedPush agentDesiredStatePush
	if err := json.Unmarshal([]byte(`{}`), &omittedPush); err != nil {
		t.Fatalf("unmarshal omitted push: %v", err)
	}
	handleAgentDesiredStatePush(Config{}, omittedPush)
	heartbeatStateMu.Lock()
	if len(heartbeatStateCache.RunningRules) != 1 || len(heartbeatStateCache.RuleLatencyProbes) != 1 {
		heartbeatStateMu.Unlock()
		t.Fatalf("omitted push unexpectedly cleared cached rules/probes")
	}
	heartbeatStateMu.Unlock()

	// Explicit empty JSON arrays decode as non-nil len 0 and must clear stale rules/probes.
	var emptyPush agentDesiredStatePush
	if err := json.Unmarshal([]byte(`{"runningRules":[],"ruleLatencyProbes":[]}`), &emptyPush); err != nil {
		t.Fatalf("unmarshal empty push: %v", err)
	}
	if emptyPush.RunningRules == nil || emptyPush.RuleLatencyProbes == nil {
		t.Fatalf("expected non-nil empty slices after JSON decode: %+v", emptyPush)
	}
	handleAgentDesiredStatePush(Config{}, emptyPush)

	heartbeatStateMu.Lock()
	gotRules := len(heartbeatStateCache.RunningRules)
	gotProbes := len(heartbeatStateCache.RuleLatencyProbes)
	heartbeatStateMu.Unlock()
	if gotRules != 0 || gotProbes != 0 {
		t.Fatalf("explicit empty SSE push retained stale state: rules=%d probes=%d", gotRules, gotProbes)
	}
	if _, exists := desiredRunningRuleForAction(action{RuleID: 77, SourcePort: 18077, Protocol: "tcp"}); exists {
		t.Fatal("desiredRunningRulesByPort retained removed rule after explicit empty SSE push")
	}
}
