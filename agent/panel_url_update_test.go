package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type recordedAgentSyncCall struct {
	Path    string
	Payload map[string]any
}

type mockEncryptedPanel struct {
	server *httptest.Server
	token  string
	hostID int
	plain  bool

	mu    sync.Mutex
	calls []recordedAgentSyncCall
}

func newMockEncryptedPanel(t *testing.T, token string, hostID int, plain bool) *mockEncryptedPanel {
	t.Helper()
	mock := &mockEncryptedPanel{
		token:  token,
		hostID: hostID,
		plain:  plain,
	}
	challenges := testAgentAuthChallenges(agentAuthChallengeBatchSize, 7)
	mock.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/agent/auth-challenge":
			w.Header().Set(agentAuthCapabilityHeader, agentAuthChallengeCapability)
			_ = json.NewEncoder(w).Encode(map[string]any{"v": 2, "challenges": challenges})
		case "/api/sync":
			rawBody, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			w.Header().Set(agentAuthCapabilityHeader, agentAuthChallengeCapability)
			if mock.plain {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"success":          true,
					"hostId":           mock.hostID,
					"verifiedPanelUrl": mock.server.URL,
				})
				return
			}
			var env envelope
			if err := json.Unmarshal(rawBody, &env); err != nil {
				http.Error(w, "invalid envelope", http.StatusUnauthorized)
				return
			}
			plainBytes, err := decrypt(env, mock.token)
			if err != nil {
				w.Header().Set(agentAuthResultHeader, agentAuthResultRejected)
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "Unauthorized", "message": "MAC verification failed"})
				return
			}
			var tunnelReq struct {
				Path    string         `json:"path"`
				Payload map[string]any `json:"payload"`
			}
			if err := json.Unmarshal(plainBytes, &tunnelReq); err != nil {
				http.Error(w, "invalid payload", http.StatusBadRequest)
				return
			}
			mock.mu.Lock()
			mock.calls = append(mock.calls, recordedAgentSyncCall{
				Path:    tunnelReq.Path,
				Payload: tunnelReq.Payload,
			})
			mock.mu.Unlock()

			w.Header().Set(agentAuthResultHeader, agentAuthResultAccepted)
			var respBody map[string]any
			switch tunnelReq.Path {
			case "/api/agent/panel-url-verify":
				respBody = map[string]any{
					"success":          true,
					"hostId":           mock.hostID,
					"verifiedPanelUrl": tunnelReq.Payload["targetPanelUrl"],
				}
			case "/api/agent/panel-url-status":
				respBody = map[string]any{"success": true}
			default:
				respBody = map[string]any{"success": true}
			}
			respEnv, err := encrypt(respBody, mock.token)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(respEnv)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(mock.server.Close)
	return mock
}

func (m *mockEncryptedPanel) snapshotCalls() []recordedAgentSyncCall {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]recordedAgentSyncCall, len(m.calls))
	copy(out, m.calls)
	return out
}

func setupPanelURLTestEnv(t *testing.T, initialPanelURL, token string) (string, Config) {
	t.Helper()
	resetAgentAuthChallengeCacheForTests()
	resetShutdownStateForTest(t)
	isolateAgentInstallation(t)

	tmpDir := t.TempDir()
	lockDir := filepath.Join(tmpDir, "locks")
	if err := os.MkdirAll(lockDir, 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("JUSTFORWARD_AGENT_LOCK_DIR", lockDir)

	cfgPath := filepath.Join(tmpDir, "config.json")
	initialDoc := map[string]any{
		"panelUrl": initialPanelURL,
		"token":    token,
		"interval": 30,
		"proxyUrl": "",
		"custom":   "preserve-me",
	}
	raw, err := json.MarshalIndent(initialDoc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, raw, 0600); err != nil {
		t.Fatal(err)
	}

	prevConfigPath := activeConfigPath
	prevPanelKey := currentInstancePanelKey()
	prevRuntimeURL, _ := runtimePanelURL.Load().(string)
	prevVerifyClientFn := panelURLVerifyHTTPClientFn
	prevRegistered := agentInstallationRegistered.Load()

	activeConfigPath = cfgPath
	setActiveInstancePanelKey(panelURLKey(initialPanelURL))
	setRuntimePanelURL(initialPanelURL)
	agentInstallationRegistered.Store(true)

	initialLock, err := acquireAgentInstanceLock(cfgPath)
	if err != nil {
		t.Fatalf("acquire initial instance lock: %v", err)
	}
	setActiveAgentInstanceLock(initialLock)

	panelURLUpdateState.mu.Lock()
	panelURLUpdateState.inFlight = false
	panelURLUpdateState.inFlightKey = ""
	panelURLUpdateState.pending = nil
	panelURLUpdateState.failedCooldown = map[string]time.Time{}
	panelURLUpdateState.mu.Unlock()

	t.Cleanup(func() {
		_ = closeActiveAgentInstanceLock()
		activeConfigPath = prevConfigPath
		setActiveInstancePanelKey(prevPanelKey)
		if prevRuntimeURL != "" {
			runtimePanelURL.Store(prevRuntimeURL)
		} else {
			runtimePanelURL.Store("")
		}
		panelURLVerifyHTTPClientFn = prevVerifyClientFn
		agentInstallationRegistered.Store(prevRegistered)
		resetAgentAuthChallengeCacheForTests()
		panelURLUpdateState.mu.Lock()
		panelURLUpdateState.inFlight = false
		panelURLUpdateState.inFlightKey = ""
		panelURLUpdateState.pending = nil
		panelURLUpdateState.failedCooldown = map[string]time.Time{}
		panelURLUpdateState.mu.Unlock()
	})

	return cfgPath, Config{
		PanelURL: initialPanelURL,
		Token:    token,
		Interval: 30,
	}
}

func readJSONConfigMap(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read config %s: %v", path, err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("parse config %s: %v", path, err)
	}
	return out
}

func TestPanelURLUpdateReachablePanelVerifiesPersistsSwitchesAndReportsApplied(t *testing.T) {
	const token = "panel-url-update-success-token"
	oldPanel := newMockEncryptedPanel(t, token, 11, false)
	newPanel := newMockEncryptedPanel(t, token, 11, false)

	cfgPath, cfg := setupPanelURLTestEnv(t, oldPanel.server.URL, token)

	// Simulate an active SSE stream connected to oldPanel to verify setRuntimePanelURL cancels it.
	streamCtx, streamURL, releaseStream := newPanelURLStreamContext(cfg)
	defer releaseStream()
	if streamURL != oldPanel.server.URL {
		t.Fatalf("initial streamURL=%q want=%q", streamURL, oldPanel.server.URL)
	}

	directive := agentPanelURLUpdate{
		TargetPanelURL: newPanel.server.URL + "/",
		RolloutID:      "rollout-reachable-1",
		IssuedAt:       time.Now().UnixMilli(),
	}
	if err := applyPanelURLUpdate(cfg, directive); err != nil {
		t.Fatalf("applyPanelURLUpdate failed: %v", err)
	}

	// Runtime URL switched & old SSE stream canceled.
	if got := currentPanelURL(cfg); got != newPanel.server.URL {
		t.Fatalf("currentPanelURL = %q, want %q", got, newPanel.server.URL)
	}
	select {
	case <-streamCtx.Done():
	default:
		t.Fatal("expected old SSE stream context to be canceled after panel URL switch")
	}

	// Config file updated atomically while preserving existing fields.
	saved := readJSONConfigMap(t, cfgPath)
	if saved["panelUrl"] != newPanel.server.URL {
		t.Fatalf("config panelUrl = %v, want %q", saved["panelUrl"], newPanel.server.URL)
	}
	if saved["token"] != token || saved["custom"] != "preserve-me" {
		t.Fatalf("config fields were not preserved: %#v", saved)
	}

	// Active lock swapped to new panel key.
	wantKey := panelURLKey(newPanel.server.URL)
	if gotKey := currentInstancePanelKey(); gotKey != wantKey {
		t.Fatalf("activeInstancePanelKey = %q, want %q", gotKey, wantKey)
	}
	activeLock := currentActiveAgentInstanceLock()
	if activeLock == nil || !strings.HasSuffix(activeLock.Path(), "panel-"+wantKey+".lock") {
		t.Fatalf("expected active lock for panel key %s, got %v", wantKey, activeLock)
	}

	// New panel received verify THEN applied status; old panel received nothing.
	newCalls := newPanel.snapshotCalls()
	if len(newCalls) != 2 {
		t.Fatalf("expected 2 calls to new panel (verify + applied), got %d: %#v", len(newCalls), newCalls)
	}
	if newCalls[0].Path != "/api/agent/panel-url-verify" {
		t.Fatalf("first call path = %q, want /api/agent/panel-url-verify", newCalls[0].Path)
	}
	if newCalls[1].Path != "/api/agent/panel-url-status" || newCalls[1].Payload["status"] != "applied" {
		t.Fatalf("second call = %#v, want panel-url-status applied", newCalls[1])
	}
	if len(oldPanel.snapshotCalls()) != 0 {
		t.Fatalf("old panel should not receive failure reports on success: %#v", oldPanel.snapshotCalls())
	}
}

func TestPanelURLUpdateUnreachableOrWrongTokenPreservesOldConfigAndReportsFailed(t *testing.T) {
	const token = "panel-url-update-fail-token"

	t.Run("unreachable target panel", func(t *testing.T) {
		oldPanel := newMockEncryptedPanel(t, token, 22, false)
		deadPanel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		deadURL := deadPanel.URL
		deadPanel.Close()

		cfgPath, cfg := setupPanelURLTestEnv(t, oldPanel.server.URL, token)
		oldLockPath := currentActiveAgentInstanceLock().Path()

		err := applyPanelURLUpdate(cfg, agentPanelURLUpdate{
			TargetPanelURL: deadURL,
			RolloutID:      "rollout-dead-1",
		})
		if err == nil {
			t.Fatal("expected error for unreachable target panel")
		}
		if got := currentPanelURL(cfg); got != oldPanel.server.URL {
			t.Fatalf("runtimePanelURL changed to %q on failure, want %q", got, oldPanel.server.URL)
		}
		if saved := readJSONConfigMap(t, cfgPath); saved["panelUrl"] != oldPanel.server.URL {
			t.Fatalf("config.json modified on failure: %#v", saved)
		}
		if currentActiveAgentInstanceLock().Path() != oldLockPath {
			t.Fatalf("active lock swapped unexpectedly on failure")
		}

		oldCalls := oldPanel.snapshotCalls()
		if len(oldCalls) != 1 || oldCalls[0].Path != "/api/agent/panel-url-status" || oldCalls[0].Payload["status"] != "failed" {
			t.Fatalf("expected failed status reported to old panel, got %#v", oldCalls)
		}
		if oldCalls[0].Payload["currentPanelUrl"] != oldPanel.server.URL {
			t.Fatalf("reported currentPanelUrl = %v, want %q", oldCalls[0].Payload["currentPanelUrl"], oldPanel.server.URL)
		}
	})

	t.Run("wrong token target panel", func(t *testing.T) {
		oldPanel := newMockEncryptedPanel(t, token, 23, false)
		wrongTokenPanel := newMockEncryptedPanel(t, "different-panel-token", 23, false)

		cfgPath, cfg := setupPanelURLTestEnv(t, oldPanel.server.URL, token)
		err := applyPanelURLUpdate(cfg, agentPanelURLUpdate{
			TargetPanelURL: wrongTokenPanel.server.URL,
			RolloutID:      "rollout-wrong-token",
		})
		if err == nil {
			t.Fatal("expected error when target panel rejects token")
		}
		if got := currentPanelURL(cfg); got != oldPanel.server.URL {
			t.Fatalf("runtimePanelURL changed to %q on auth failure", got)
		}
		if saved := readJSONConfigMap(t, cfgPath); saved["panelUrl"] != oldPanel.server.URL {
			t.Fatalf("config.json changed on auth failure: %#v", saved)
		}
		oldCalls := oldPanel.snapshotCalls()
		if len(oldCalls) != 1 || oldCalls[0].Payload["status"] != "failed" {
			t.Fatalf("expected failed report on old panel, got %#v", oldCalls)
		}
	})

	t.Run("unencrypted plaintext 200 endpoint is rejected", func(t *testing.T) {
		oldPanel := newMockEncryptedPanel(t, token, 24, false)
		spoofPanel := newMockEncryptedPanel(t, token, 24, true)

		cfgPath, cfg := setupPanelURLTestEnv(t, oldPanel.server.URL, token)
		err := applyPanelURLUpdate(cfg, agentPanelURLUpdate{
			TargetPanelURL: spoofPanel.server.URL,
			RolloutID:      "rollout-plaintext-spoof",
		})
		if err == nil {
			t.Fatal("expected unencrypted verify response to be rejected")
		}
		if got := currentPanelURL(cfg); got != oldPanel.server.URL {
			t.Fatalf("runtimePanelURL switched to unencrypted server: %q", got)
		}
		if saved := readJSONConfigMap(t, cfgPath); saved["panelUrl"] != oldPanel.server.URL {
			t.Fatalf("config.json switched to unencrypted server: %#v", saved)
		}
		oldCalls := oldPanel.snapshotCalls()
		if len(oldCalls) != 1 || oldCalls[0].Payload["status"] != "failed" {
			t.Fatalf("expected failed report on old panel, got %#v", oldCalls)
		}
	})
}

func TestPanelURLUpdateLockContentionAbortsCleanlyAndReportsFailed(t *testing.T) {
	const token = "panel-url-lock-conflict-token"
	oldPanel := newMockEncryptedPanel(t, token, 33, false)
	newPanel := newMockEncryptedPanel(t, token, 33, false)

	cfgPath, cfg := setupPanelURLTestEnv(t, oldPanel.server.URL, token)

	// Simulate another Agent instance on the same machine already holding the lock for newPanel.
	newKey := panelURLKey(newPanel.server.URL)
	otherLockPath := filepath.Join(os.Getenv("JUSTFORWARD_AGENT_LOCK_DIR"), "panel-"+newKey+".lock")
	otherLock, contended, err := acquireAgentInstanceLockAt(otherLockPath)
	if err != nil || contended {
		t.Fatalf("seed competing lock at %s: contended=%v err=%v", otherLockPath, contended, err)
	}
	defer otherLock.Close()

	err = applyPanelURLUpdate(cfg, agentPanelURLUpdate{
		TargetPanelURL: newPanel.server.URL,
		RolloutID:      "rollout-lock-conflict",
	})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "conflict") {
		t.Fatalf("expected lock conflict error, got: %v", err)
	}

	if got := currentPanelURL(cfg); got != oldPanel.server.URL {
		t.Fatalf("runtimePanelURL changed on lock contention: %q", got)
	}
	if saved := readJSONConfigMap(t, cfgPath); saved["panelUrl"] != oldPanel.server.URL {
		t.Fatalf("config.json changed on lock contention: %#v", saved)
	}
	if len(newPanel.snapshotCalls()) != 0 {
		t.Fatalf("new panel should not be contacted when lock is already contended: %#v", newPanel.snapshotCalls())
	}
	oldCalls := oldPanel.snapshotCalls()
	if len(oldCalls) != 1 || oldCalls[0].Path != "/api/agent/panel-url-status" || oldCalls[0].Payload["status"] != "failed" {
		t.Fatalf("expected failed conflict report to old panel, got %#v", oldCalls)
	}
	errStr, _ := oldCalls[0].Payload["error"].(string)
	if !strings.Contains(strings.ToLower(errStr), "conflict") {
		t.Fatalf("expected conflict reason in error payload, got %q", errStr)
	}
}

func TestPanelURLUpdateRejectsInvalidURLAndDedupsFailureCooldown(t *testing.T) {
	const token = "panel-url-invalid-and-dedup-token"
	oldPanel := newMockEncryptedPanel(t, token, 44, false)
	cfgPath, cfg := setupPanelURLTestEnv(t, oldPanel.server.URL, token)

	for _, bad := range []string{
		"https://user:pass@panel.example.com",
		"https://panel.example.com/?token=leak",
		"https://panel.example.com/#frag",
		"javascript:alert(1)",
		"",
	} {
		if _, err := validateTargetPanelURL(bad); err == nil {
			t.Fatalf("expected validateTargetPanelURL(%q) to fail", bad)
		}
	}

	deadPanel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadURL := deadPanel.URL
	deadPanel.Close()

	directive := agentPanelURLUpdate{
		TargetPanelURL: deadURL,
		RolloutID:      "rollout-cooldown-1",
	}
	handlePanelURLUpdateDirective(cfg, directive)
	handlePanelURLUpdateDirective(cfg, directive)

	// Cooldown must prevent the duplicate call from firing a second failure report.
	oldCalls := oldPanel.snapshotCalls()
	if len(oldCalls) != 1 {
		t.Fatalf("expected exactly 1 failed report due to cooldown dedup, got %d", len(oldCalls))
	}
	if saved := readJSONConfigMap(t, cfgPath); saved["panelUrl"] != oldPanel.server.URL {
		t.Fatalf("config.json changed unexpectedly: %#v", saved)
	}

	// Verify context helper still works cleanly when switching to same URL.
	ctx, _, release := newPanelURLStreamContext(cfg)
	defer release()
	if err := applyPanelURLUpdate(cfg, agentPanelURLUpdate{
		TargetPanelURL: oldPanel.server.URL + "/",
		RolloutID:      "rollout-same-url",
	}); err != nil {
		t.Fatalf("same-URL update should succeed: %v", err)
	}
	if ctx.Err() == context.Canceled {
		t.Fatal("same-URL update must not cancel active SSE stream")
	}
}

func TestPanelURLUpdateSupersedingDirectiveWhileInFlightDrainsAndAppliesLatest(t *testing.T) {
	const token = "panel-url-supersede-inflight-token"
	oldPanel := newMockEncryptedPanel(t, token, 55, false)
	goodNewPanel := newMockEncryptedPanel(t, token, 55, false)

	verifyStarted := make(chan struct{}, 1)
	releaseSlow := make(chan struct{})
	slowBadPanel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case verifyStarted <- struct{}{}:
		default:
		}
		<-releaseSlow
		http.Error(w, "upstream unavailable", http.StatusBadGateway)
	}))
	defer slowBadPanel.Close()

	cfgPath, cfg := setupPanelURLTestEnv(t, oldPanel.server.URL, token)

	badDirective := agentPanelURLUpdate{
		TargetPanelURL: slowBadPanel.URL,
		RolloutID:      "purl-1-typo",
		IssuedAt:       1000,
	}
	goodDirective := agentPanelURLUpdate{
		TargetPanelURL: goodNewPanel.server.URL,
		RolloutID:      "purl-2-fixed",
		IssuedAt:       2000,
	}

	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		handlePanelURLUpdateDirective(cfg, badDirective)
	}()

	select {
	case <-verifyStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first panel URL verification to start")
	}

	// While purl-1 is blocked in-flight, purl-2 arrives and must be queued instead of dropped.
	handlePanelURLUpdateDirective(cfg, goodDirective)
	// A duplicate of the in-flight purl-1 must not clobber the queued purl-2.
	handlePanelURLUpdateDirective(cfg, badDirective)

	close(releaseSlow)
	select {
	case <-firstDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for in-flight handler and queued superseding directive to finish")
	}

	if got := currentPanelURL(cfg); got != goodNewPanel.server.URL {
		t.Fatalf("currentPanelURL = %q, want %q after draining superseding directive", got, goodNewPanel.server.URL)
	}
	if saved := readJSONConfigMap(t, cfgPath); saved["panelUrl"] != goodNewPanel.server.URL {
		t.Fatalf("config.json panelUrl = %v, want %q", saved["panelUrl"], goodNewPanel.server.URL)
	}

	newCalls := goodNewPanel.snapshotCalls()
	if len(newCalls) != 2 || newCalls[0].Path != "/api/agent/panel-url-verify" || newCalls[1].Path != "/api/agent/panel-url-status" || newCalls[1].Payload["status"] != "applied" {
		t.Fatalf("expected verify + applied on goodNewPanel, got %#v", newCalls)
	}
	if newCalls[1].Payload["rolloutId"] != "purl-2-fixed" {
		t.Fatalf("expected applied rolloutId purl-2-fixed, got %v", newCalls[1].Payload["rolloutId"])
	}

	oldCalls := oldPanel.snapshotCalls()
	if len(oldCalls) != 1 || oldCalls[0].Path != "/api/agent/panel-url-status" || oldCalls[0].Payload["status"] != "failed" || oldCalls[0].Payload["rolloutId"] != "purl-1-typo" {
		t.Fatalf("expected failed report for purl-1-typo on oldPanel, got %#v", oldCalls)
	}

	panelURLUpdateState.mu.Lock()
	inFlight := panelURLUpdateState.inFlight
	pending := panelURLUpdateState.pending
	panelURLUpdateState.mu.Unlock()
	if inFlight || pending != nil {
		t.Fatalf("expected clean update state after drain, got inFlight=%v pending=%v", inFlight, pending)
	}
}
