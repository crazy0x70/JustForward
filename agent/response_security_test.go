package main

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDecryptForPanelUsesAuthenticatedServerClock(t *testing.T) {
	resetEncryptedResponseStateForTests()
	const token = "response-clock-token"
	const panel = "https://panel.example.test/"
	serverNow := time.Now().Add(10 * time.Minute)
	env, err := encryptAt(map[string]any{"ok": true}, token, serverNow.UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decrypt(env, token); err == nil || !strings.Contains(err.Error(), "timestamp") {
		t.Fatalf("expected local clock rejection, got %v", err)
	}
	resetEncryptedResponseStateForTests()
	plain, err := decryptForPanel(env, token, panel, stringHeader(serverNow))
	if err != nil {
		t.Fatalf("server clock should authorize response: %v", err)
	}
	if string(plain) != `{"ok":true}` {
		t.Fatalf("unexpected plaintext: %s", plain)
	}
}

func TestDecryptForPanelRejectsReplayAndBadClockHeader(t *testing.T) {
	resetEncryptedResponseStateForTests()
	const token = "response-replay-token"
	env, err := encrypt(map[string]any{"ok": true}, token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decryptForPanel(env, token, "https://panel.example.test", "not-a-time"); err != nil {
		t.Fatal(err)
	}
	if _, err := decryptForPanel(env, token, "https://panel.example.test", ""); err == nil || !strings.Contains(err.Error(), "replay") {
		t.Fatalf("expected replay rejection, got %v", err)
	}
	if got := len(encryptedResponseClock); got != 0 {
		t.Fatalf("invalid clock header polluted clock state: %d", got)
	}
}

func TestDecryptForPanelBadMACDoesNotPolluteClock(t *testing.T) {
	resetEncryptedResponseStateForTests()
	const token = "response-mac-token"
	env, err := encrypt(map[string]any{"ok": true}, token)
	if err != nil {
		t.Fatal(err)
	}
	env.MAC = strings.Repeat("0", len(env.MAC))
	serverNow := time.Now().Add(10 * time.Minute)
	if _, err := decryptForPanel(env, token, "https://panel.example.test", stringHeader(serverNow)); err == nil || !strings.Contains(err.Error(), "mac") {
		t.Fatalf("expected MAC rejection, got %v", err)
	}
	if got := len(encryptedResponseClock); got != 0 {
		t.Fatalf("bad MAC polluted clock state: %d", got)
	}
}

func TestEventStreamClockHintKeepsItsOffsetAsTheStreamAges(t *testing.T) {
	connectionTime := time.Date(2026, time.August, 14, 12, 0, 0, 0, time.UTC)
	serverTime := connectionTime.Add(10 * time.Minute)
	offset, ok := parseEncryptedResponseClockOffsetAt(stringHeader(serverTime), connectionTime)
	if !ok {
		t.Fatal("expected a valid stream clock offset")
	}

	twoHoursLater := connectionTime.Add(2 * time.Hour)
	refreshedHeader := encryptedResponseClockHeaderAt(offset, twoHoursLater)
	refreshedOffset, ok := parseEncryptedResponseClockOffsetAt(refreshedHeader, twoHoursLater)
	if !ok {
		t.Fatal("expected the refreshed stream clock hint to stay valid")
	}
	if delta := absDuration(refreshedOffset - 10*time.Minute); delta > time.Millisecond {
		t.Fatalf("stream clock offset drifted by %s", delta)
	}
}

func TestEncryptedResponseReplayCacheBounded(t *testing.T) {
	resetEncryptedResponseStateForTests()
	const token = "response-cache-token"
	for i := 0; i < encryptedResponseReplayCacheLimit+128; i++ {
		env, err := encrypt(map[string]any{"i": i}, token)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := decrypt(env, token); err != nil {
			t.Fatal(err)
		}
	}
	if got := len(encryptedResponseReplay); got > encryptedResponseReplayCacheLimit {
		t.Fatalf("replay cache exceeded limit: %d", got)
	}
}

func stringHeader(value time.Time) string {
	return strconv.FormatInt(value.UnixMilli(), 10)
}

func TestDecryptForPanelRejectsNon16ByteIVWithoutPanic(t *testing.T) {
	resetEncryptedResponseStateForTests()
	const token = "iv-shift-token"
	env, err := encrypt(map[string]any{"ok": true}, token)
	if err != nil {
		t.Fatal(err)
	}
	// Move 1 byte (2 hex chars) from IV into CT; without IV length check
	// calcMAC("v1"||iv||ct||ts) would still match and cipher.NewCTR would panic.
	shifted := env
	shifted.CT = shifted.IV[len(shifted.IV)-2:] + shifted.CT
	shifted.IV = shifted.IV[:len(shifted.IV)-2]
	if _, err := decryptForPanel(shifted, token, "https://panel.example.test", ""); err == nil {
		t.Fatal("expected non-16-byte IV to be rejected")
	}
}

func TestDecryptForPanelRejectsCaseFlippedMACReplayAndMalformedMAC(t *testing.T) {
	resetEncryptedResponseStateForTests()
	const token = "mac-case-replay-token"
	env, err := encrypt(map[string]any{"ok": true}, token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decryptForPanel(env, token, "https://panel.example.test", ""); err != nil {
		t.Fatalf("initial decrypt failed: %v", err)
	}
	upper := env
	upper.MAC = strings.ToUpper(env.MAC)
	if _, err := decryptForPanel(upper, token, "https://panel.example.test", ""); err == nil || !strings.Contains(err.Error(), "replay") {
		t.Fatalf("expected case-flipped MAC replay rejection, got %v", err)
	}
	badHex := env
	badHex.MAC = "zzzz"
	if _, err := decryptForPanel(badHex, token, "https://panel.example.test", ""); err == nil || !strings.Contains(err.Error(), "mac") {
		t.Fatalf("expected malformed hex MAC rejection, got %v", err)
	}
}

func TestDecryptForPanelPreventsClockPoisoningAndBackwardRewindReplay(t *testing.T) {
	resetEncryptedResponseStateForTests()
	const token = "clock-hardening-token"
	const panel = "https://clock-hardened.example.test"

	// 1. Forged +12h clock header on a valid current envelope must NOT poison
	// encryptedResponseClock and must be rejected.
	freshEnv, err := encrypt(map[string]any{"step": 1}, token)
	if err != nil {
		t.Fatal(err)
	}
	poisonedHeader := stringHeader(time.Now().Add(12 * time.Hour))
	if _, err := decryptForPanel(freshEnv, token, panel, poisonedHeader); err == nil {
		t.Fatal("expected mismatched +12h clock header to fail freshness check")
	}
	if hasEncryptedResponseClock(panel) {
		t.Fatal("rejected response poisoned encryptedResponseClock")
	}

	// 2. Establish authentic current clock via a normal response.
	now := time.Now()
	liveEnv, err := encryptAt(map[string]any{"step": 2}, token, now.UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decryptForPanel(liveEnv, token, panel, stringHeader(now)); err != nil {
		t.Fatalf("valid live response failed: %v", err)
	}

	// 3. Replaying an old valid envelope (2 hours old) with a forged matching
	// X-JustForward-Panel-Time header must NOT rewind the panel clock.
	staleTime := now.Add(-2 * time.Hour)
	staleEnv, err := encryptAt(map[string]any{"step": "old"}, token, staleTime.UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decryptForPanel(staleEnv, token, panel, stringHeader(staleTime)); err == nil || !strings.Contains(err.Error(), "timestamp") {
		t.Fatalf("expected stale envelope with backward clock header to be rejected, got %v", err)
	}
	if delta := absDuration(encryptedResponseNow(panel).Sub(time.Now())); delta > time.Minute {
		t.Fatalf("backward clock header rewound panel clock by %s", delta)
	}
}

func TestPostOnceRejectsPlaintext200ForAllSyncPaths(t *testing.T) {
	resetEncryptedResponseStateForTests()
	resetAgentAuthChallengeCacheForTests()
	t.Cleanup(resetAgentAuthChallengeCacheForTests)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"nextInterval":30,"agentUninstall":true}`))
	}))
	defer srv.Close()

	cfg := Config{PanelURL: srv.URL, Token: "plaintext-mitm-token"}
	for _, path := range []string{"/api/agent/heartbeat", "/api/agent/presence", "/api/agent/panel-url-verify"} {
		var out map[string]any
		err := postOnceWithClientToPanelURL(srv.Client(), cfg, srv.URL, path, map[string]any{}, &out)
		if err == nil || !strings.Contains(err.Error(), "not encrypted") {
			t.Fatalf("path %s accepted unencrypted 200 response: err=%v out=%#v", path, err, out)
		}
		if out != nil {
			t.Fatalf("path %s unmarshaled unencrypted payload: %#v", path, out)
		}
	}
}

func TestPostOnceSurfacesTruncatedBodyReadErrorAsTransient(t *testing.T) {
	resetEncryptedResponseStateForTests()
	resetAgentAuthChallengeCacheForTests()
	t.Cleanup(resetAgentAuthChallengeCacheForTests)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", http.StatusInternalServerError)
			return
		}
		conn, buf, err := hj.Hijack()
		if err != nil {
			return
		}
		// Claim 1000-byte body, send 10 bytes, then abruptly close TCP connection.
		_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{\"v\":1,\"iv")
		_ = buf.Flush()
		_ = conn.Close()
	}))
	defer srv.Close()

	var out map[string]any
	cfg := Config{PanelURL: srv.URL, Token: "truncated-body-token"}
	err := postOnceWithClientToPanelURL(srv.Client(), cfg, srv.URL, "/api/agent/heartbeat", map[string]any{}, &out)
	if err == nil {
		t.Fatal("expected error for truncated HTTP response body")
	}
	if !isTransientAgentCommError(err) {
		t.Fatalf("expected truncated body error to be classified as transient, got: %v", err)
	}
}
