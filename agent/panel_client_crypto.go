package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

func post(cfg Config, path string, payload any, out any) error {
	return postWithClient(agentSyncHTTPClient, cfg, path, payload, out)
}

func postHeartbeat(cfg Config, path string, payload any, out any) error {
	return postHeartbeatWithClient(agentSyncHTTPClient, cfg, path, payload, out)
}

func postHeartbeatWithClient(client *http.Client, cfg Config, path string, payload any, out any) error {
	finish, ok := heartbeatRequests.tryStart(heartbeatRequestLaneFull)
	if !ok {
		return errHeartbeatRequestInFlight
	}
	return postHeartbeatAfterStart(client, cfg, path, payload, out, finish)
}

func postHeartbeatWithClientTracked(client *http.Client, cfg Config, path string, payload any, out any) (uint64, error) {
	finish, generation, ok := heartbeatRequests.tryStartTracked(heartbeatRequestLanePresence)
	if !ok {
		return generation, errHeartbeatRequestInFlight
	}
	return generation, postHeartbeatAfterStart(client, cfg, path, payload, out, finish)
}

func postHeartbeatWithClientIfGeneration(client *http.Client, cfg Config, path string, payload any, out any, expectedGeneration uint64) error {
	finish, err := heartbeatRequests.tryStartIfGeneration(heartbeatRequestLanePresence, expectedGeneration)
	if err != nil {
		return err
	}
	return postHeartbeatAfterStart(client, cfg, path, payload, out, finish)
}

func postHeartbeatAfterStart(client *http.Client, cfg Config, path string, payload any, out any, finish func(bool)) error {
	if path == "/api/agent/heartbeat" {
		if fields, ok := payload.(map[string]any); ok {
			fields["portAccessLimitsSupported"] = true
			fields["ipAccessLimitsSupported"] = true
			fields["connectionLimitsSupported"] = true
		}
	}
	err := postWithClient(client, cfg, path, payload, out)
	finish(err == nil)
	return err
}

func postWithClient(client *http.Client, cfg Config, path string, payload any, out any) error {
	return postWithClientToPanelURL(client, cfg, currentPanelURL(cfg), path, payload, out)
}

func postToPanelURL(cfg Config, panelURL string, path string, payload any, out any) error {
	return postWithClientToPanelURL(agentSyncHTTPClient, cfg, panelURL, path, payload, out)
}

func postWithClientToPanelURL(client *http.Client, cfg Config, panelURL string, path string, payload any, out any) error {
	if path != "/api/agent/register" {
		if err := ensureAgentInstallationRegistered(cfg); err != nil {
			return err
		}
	}
	if agentSuperseded.Load() {
		return quietSupersededAgentResponse(out)
	}
	negotiationRetryUsed := false
	rejectionRetryUsed := false
	var err error
	for requestNumber := 0; requestNumber < 4; requestNumber++ {
		err = postOnceWithClientToPanelURL(client, cfg, panelURL, path, payload, out)
		if err == nil {
			return nil
		}
		if agentRequestResponseAuthenticated(err) {
			return err
		}
		attempt, hasAttempt := agentRequestAttemptFromError(err)
		if agentRequestAuthRejected(err) && hasAttempt && attempt.auth.version == "v2" && !rejectionRetryUsed {
			rejectionRetryUsed = true
			logf("retrying agent request after challenge rejection path=%s", path)
			continue
		}
		if !isClockSyncCandidateError(err) || (hasAttempt && attempt.auth.version == "v2") {
			return err
		}
		if hasAttempt && !attempt.auth.challengeKnownAtStart && agentAuthChallengeV2Known(panelURL) && !negotiationRetryUsed {
			negotiationRetryUsed = true
			logf("retrying agent request with challenge auth path=%s", path)
			continue
		}
		return err
	}
	return err
}

func postOnce(cfg Config, path string, payload any, out any) error {
	return postOnceWithClient(agentSyncHTTPClient, cfg, path, payload, out)
}

func postOnceWithClient(client *http.Client, cfg Config, path string, payload any, out any) error {
	return postOnceWithClientToPanelURL(client, cfg, currentPanelURL(cfg), path, payload, out)
}

func postOnceWithClientToPanelURL(client *http.Client, cfg Config, panelURL string, path string, payload any, out any) error {
	if agentSuperseded.Load() {
		return quietSupersededAgentResponse(out)
	}
	startedAt := time.Now()
	env, err := encrypt(map[string]any{
		"path":           path,
		"payload":        payload,
		"installationId": currentAgentInstallationID(),
	}, cfg.Token)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(env)
	panelURL = strings.TrimRight(strings.TrimSpace(panelURL), "/")
	if panelURL == "" {
		return fmt.Errorf("panel URL is empty")
	}
	req, err := http.NewRequest("POST", panelURL+"/api/sync", bytes.NewReader(body))
	if err != nil {
		return err
	}
	auth, err := newAgentRequestAuth(req.Context(), client, panelURL, cfg.Token, req.Method, req.URL.Path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+auth.proof)
	res, err := client.Do(req)
	if agentSuperseded.Load() {
		if res != nil {
			_ = res.Body.Close()
		}
		return quietSupersededAgentResponse(out)
	}
	if err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError("post:"+path, err)
		} else {
			logRateLimited("post-error:"+path, agentReportLogInterval, "agent request failed path=%s duration=%s error=%v", path, time.Since(startedAt).Round(time.Millisecond), err)
		}
		return wrapAgentRequestAttemptError(err, auth, "", false)
	}
	defer res.Body.Close()
	observeAgentAuthCapability(panelURL, res.Header.Get(agentAuthCapabilityHeader))
	authResult := res.Header.Get(agentAuthResultHeader)
	responseAuthenticated := strings.EqualFold(strings.TrimSpace(authResult), agentAuthResultAccepted)
	resBody, readErr := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if readErr != nil {
		return wrapAgentRequestAttemptError(readErr, auth, authResult, responseAuthenticated)
	}
	decodedBody := resBody
	var respEnv envelope
	var decryptErr error
	decryptedResponse := false
	if err := json.Unmarshal(resBody, &respEnv); err == nil && respEnv.V == 1 {
		if plain, err := decryptForPanel(respEnv, cfg.Token, panelURL, res.Header.Get(encryptedResponseClockHeader)); err == nil {
			decodedBody = plain
			decryptedResponse = true
			responseAuthenticated = true
		} else {
			decryptErr = err
		}
	}
	if auth.version == "v2" && !responseAuthenticated && strings.EqualFold(strings.TrimSpace(authResult), agentAuthResultRejected) {
		invalidateAgentAuthChallenges(panelURL, auth.challengeGeneration)
	}
	if res.StatusCode >= 300 {
		if decryptErr != nil {
			return wrapAgentRequestAttemptError(
				agentHTTPStatusError{StatusCode: res.StatusCode, Status: res.Status, Detail: decryptErr.Error()},
				auth, authResult, responseAuthenticated,
			)
		}
		return wrapAgentRequestAttemptError(
			agentHTTPStatusError{StatusCode: res.StatusCode, Status: res.Status, Detail: formatPanelErrorBody(decodedBody)},
			auth, authResult, responseAuthenticated,
		)
	}
	if decryptErr != nil {
		return wrapAgentRequestAttemptError(decryptErr, auth, authResult, responseAuthenticated)
	}
	if !decryptedResponse {
		return wrapAgentRequestAttemptError(fmt.Errorf("panel response was not encrypted"), auth, authResult, false)
	}
	if err := json.Unmarshal(decodedBody, out); err != nil {
		return wrapAgentRequestAttemptError(err, auth, authResult, responseAuthenticated)
	}
	observeAgentOwnershipResponse(decodedBody, decryptedResponse)
	if elapsed := time.Since(startedAt); elapsed >= agentSlowRequestThreshold {
		logRateLimited("post-slow:"+path, agentReportLogInterval, "agent request slow path=%s duration=%s status=%d", path, elapsed.Round(time.Millisecond), res.StatusCode)
	}
	return nil
}

func formatPanelErrorBody(body []byte) string {
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return ""
	}
	var panelErr panelErrorResp
	if err := json.Unmarshal(body, &panelErr); err != nil {
		return trimmed
	}
	parts := make([]string, 0, 3)
	if panelErr.Error != "" {
		parts = append(parts, panelErr.Error)
	}
	if panelErr.Message != "" && panelErr.Message != panelErr.Error {
		parts = append(parts, panelErr.Message)
	}
	if panelErr.Hint != "" {
		parts = append(parts, "提示: "+panelErr.Hint)
	}
	if len(parts) == 0 {
		return trimmed
	}
	return strings.Join(parts, "；")
}

func logAgentCommError(scope string, err error) {
	if err == nil || agentSuperseded.Load() {
		return
	}
	if scope = strings.TrimSpace(scope); scope == "" {
		scope = "unknown"
	}
	if isTransientAgentCommError(err) {
		logRateLimited("agent-comm-transient:"+scope, transientAgentCommLogInterval, "agent communication temporary issue scope=%s; will retry: %v", scope, err)
		return
	}
	logRateLimited("agent-comm-error:"+scope, agentReportLogInterval, "agent communication error scope=%s: %v", scope, err)
}

func containsAnyMarker(msg string, markers []string) bool {
	return slices.ContainsFunc(markers, func(m string) bool { return strings.Contains(msg, m) })
}

func isTransientAgentCommError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(strings.TrimSpace(err.Error()))
	if msg == "" || containsAnyMarker(msg, []string{
		"400 bad request", "401 unauthorized", "403 forbidden",
		"mac verification failed", "invalid encrypted request", "decryption failed",
	}) {
		return false
	}
	return containsAnyMarker(msg, []string{
		"520", "502 bad gateway", "503 service unavailable", "504 gateway timeout",
		"internal_error", "stream error", "connection reset", "connection refused",
		"connection aborted", "unexpected eof", "eof", "timeout",
		"temporarily unavailable", "tls handshake timeout", "no such host",
	})
}

func isRetryableHeartbeatError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var networkErr net.Error
	if errors.As(err, &networkErr) && (networkErr.Timeout() || networkErr.Temporary()) {
		return true
	}
	var statusErr agentHTTPStatusError
	if errors.As(err, &statusErr) {
		return statusErr.StatusCode == http.StatusRequestTimeout ||
			statusErr.StatusCode == http.StatusTooEarly ||
			statusErr.StatusCode == http.StatusTooManyRequests ||
			statusErr.StatusCode >= http.StatusInternalServerError
	}
	return isTransientAgentCommError(err)
}

func isClockSyncCandidateError(err error) bool {
	if err == nil || agentRequestResponseAuthenticated(err) {
		return false
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "mac verification failed") {
		return false
	}
	return containsAnyMarker(msg, []string{
		"timestamp", "replay protection", "400 bad request", "401 unauthorized",
		"event stream status: 400", "event stream status: 401", "invalid encrypted request", "decryption failed",
	})
}

type cachedAgentCipherKey struct {
	block  cipher.Block
	keyMac [32]byte
}

var (
	agentCipherKeyMu    sync.RWMutex
	agentCipherKeyCache = map[string]cachedAgentCipherKey{}
)

func getAgentCipherKeys(token string) (cachedAgentCipherKey, error) {
	agentCipherKeyMu.RLock()
	cached, ok := agentCipherKeyCache[token]
	agentCipherKeyMu.RUnlock()
	if ok {
		return cached, nil
	}
	keyEnc := sha256.Sum256([]byte(token + "|justforward-agent-v1"))
	keyMac := sha256.Sum256([]byte(token + "|justforward-agent-mac"))
	block, err := aes.NewCipher(keyEnc[:])
	if err != nil {
		return cachedAgentCipherKey{}, err
	}
	entry := cachedAgentCipherKey{block: block, keyMac: keyMac}
	agentCipherKeyMu.Lock()
	if len(agentCipherKeyCache) >= 64 {
		agentCipherKeyCache = map[string]cachedAgentCipherKey{}
	}
	agentCipherKeyCache[token] = entry
	agentCipherKeyMu.Unlock()
	return entry, nil
}

func encrypt(payload any, token string) (envelope, error) {
	return encryptAt(payload, token, time.Now().UnixMilli())
}

func encryptAt(payload any, token string, ts int64) (envelope, error) {
	plain, err := json.Marshal(payload)
	if err != nil {
		return envelope{}, err
	}
	keys, err := getAgentCipherKeys(token)
	if err != nil {
		return envelope{}, err
	}
	iv := make([]byte, aes.BlockSize)
	if _, err := rand.Read(iv); err != nil {
		return envelope{}, err
	}
	ct := make([]byte, len(plain))
	cipher.NewCTR(keys.block, iv).XORKeyStream(ct, plain)
	mac := calcMAC(keys.keyMac[:], iv, ct, ts)
	return envelope{V: 1, IV: hex.EncodeToString(iv), CT: hex.EncodeToString(ct), MAC: hex.EncodeToString(mac), TS: ts}, nil
}

func decrypt(env envelope, token string) ([]byte, error) {
	return decryptForPanel(env, token, "", "")
}

type encryptedResponseClockAnchor struct {
	panelTime time.Time
	localAt   time.Time
}

var (
	encryptedResponseHighTS        = make(map[string]int64)
	encryptedResponseWallNow       = time.Now
	encryptedResponseMonotonicNow  = time.Now
	encryptedResponseMonotonicSpan = func(anchor time.Time, now time.Time) time.Duration {
		return now.Sub(anchor)
	}
)

// decryptForPanel authenticates the envelope before using the optional panel
// time header. It anchors panel time with Go's monotonic clock so local NTP
// wall-clock steps (forward or backward) never lock out the Agent, while
// monotonic elapsed time + highestTS still prevent clock poisoning and delayed
// or backward-rewound replays.
func decryptForPanel(env envelope, token, panelURL, serverTimeHeader string) ([]byte, error) {
	keys, err := getAgentCipherKeys(token)
	if err != nil {
		return nil, err
	}
	iv, err := hex.DecodeString(env.IV)
	if err != nil {
		return nil, err
	}
	if len(iv) != aes.BlockSize {
		return nil, fmt.Errorf("invalid encrypted response iv length")
	}
	ct, err := hex.DecodeString(env.CT)
	if err != nil {
		return nil, err
	}
	got, err := hex.DecodeString(env.MAC)
	if err != nil {
		return nil, fmt.Errorf("mac verification failed")
	}
	want := calcMAC(keys.keyMac[:], iv, ct, env.TS)
	if !hmac.Equal(got, want) {
		return nil, fmt.Errorf("mac verification failed")
	}
	if env.TS <= 0 {
		return nil, fmt.Errorf("encrypted response timestamp out of window")
	}
	wallNow := encryptedResponseWallNow()
	monoNow := encryptedResponseMonotonicNow()
	envTime := time.UnixMilli(env.TS)
	normalizedPanel := normalizePanelURL(panelURL)

	encryptedResponseClockMu.RLock()
	anchor, hasAnchor := encryptedResponseClock[normalizedPanel]
	highestTS := encryptedResponseHighTS[normalizedPanel]
	encryptedResponseClockMu.RUnlock()

	if highestTS > 0 && envTime.Before(time.UnixMilli(highestTS).Add(-encryptedResponseReplayWindow)) {
		return nil, fmt.Errorf("encrypted response timestamp out of window")
	}

	headerOffset, hasHeaderTime := parseEncryptedResponseClockOffsetAt(serverTimeHeader, wallNow)
	var headerServerTime time.Time
	if hasHeaderTime {
		headerServerTime = wallNow.Add(headerOffset).Round(0)
	}

	shouldUpdateClock := false
	nextAnchor := encryptedResponseClockAnchor{panelTime: headerServerTime, localAt: monoNow}
	if hasAnchor {
		expectedPanelNow := encryptedResponseAnchorPanelNow(anchor, monoNow)
		if absDuration(expectedPanelNow.Sub(envTime)) <= encryptedResponseReplayWindow {
			shouldUpdateClock = normalizedPanel != "" && hasHeaderTime &&
				absDuration(headerServerTime.Sub(expectedPanelNow)) <= encryptedResponseReplayWindow &&
				absDuration(headerServerTime.Sub(envTime)) <= encryptedResponseReplayWindow
		} else if normalizedPanel != "" && hasHeaderTime &&
			headerServerTime.After(expectedPanelNow) &&
			absDuration(headerServerTime.Sub(envTime)) <= encryptedResponseReplayWindow {
			shouldUpdateClock = true
		} else {
			return nil, fmt.Errorf("encrypted response timestamp out of window")
		}
	} else {
		effectiveNow := wallNow
		if normalizedPanel != "" && hasHeaderTime {
			effectiveNow, shouldUpdateClock = headerServerTime, true
		}
		if absDuration(effectiveNow.Sub(envTime)) > encryptedResponseReplayWindow {
			return nil, fmt.Errorf("encrypted response timestamp out of window")
		}
	}

	replayKey := hex.EncodeToString(want)
	encryptedResponseReplayMu.Lock()
	for key, expiresAt := range encryptedResponseReplay {
		if expiresAt.Before(monoNow) {
			delete(encryptedResponseReplay, key)
		}
	}
	if _, exists := encryptedResponseReplay[replayKey]; exists {
		encryptedResponseReplayMu.Unlock()
		return nil, fmt.Errorf("encrypted response replay detected")
	}
	if len(encryptedResponseReplay) >= encryptedResponseReplayCacheLimit {
		var oldestKey string
		var oldestExpiry time.Time
		for key, expiresAt := range encryptedResponseReplay {
			if oldestKey == "" || expiresAt.Before(oldestExpiry) {
				oldestKey, oldestExpiry = key, expiresAt
			}
		}
		if oldestKey != "" {
			delete(encryptedResponseReplay, oldestKey)
		}
	}
	encryptedResponseReplay[replayKey] = monoNow.Add(encryptedResponseReplayWindow)
	encryptedResponseReplayMu.Unlock()

	if normalizedPanel != "" {
		encryptedResponseClockMu.Lock()
		if shouldUpdateClock {
			encryptedResponseClock[normalizedPanel] = nextAnchor
		}
		if env.TS > encryptedResponseHighTS[normalizedPanel] {
			encryptedResponseHighTS[normalizedPanel] = env.TS
		}
		encryptedResponseClockMu.Unlock()
	}

	plain := make([]byte, len(ct))
	cipher.NewCTR(keys.block, iv).XORKeyStream(plain, ct)
	return plain, nil
}

func parseEncryptedResponseClockOffsetAt(raw string, now time.Time) (time.Duration, bool) {
	value, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || value <= 0 {
		return 0, false
	}
	offset := time.UnixMilli(value).Sub(now)
	if absDuration(offset) > encryptedResponseClockMaxOffset {
		return 0, false
	}
	return offset, true
}

func encryptedResponseAnchorPanelNow(anchor encryptedResponseClockAnchor, monoNow time.Time) time.Time {
	return anchor.panelTime.Add(max(encryptedResponseMonotonicSpan(anchor.localAt, monoNow), 0))
}

func encryptedResponseClockHeaderAt(offset time.Duration, now time.Time) string {
	return strconv.FormatInt(now.Add(offset).UnixMilli(), 10)
}

func encryptedResponseClockHeaderFromAnchor(anchor encryptedResponseClockAnchor, monoNow time.Time) string {
	return strconv.FormatInt(encryptedResponseAnchorPanelNow(anchor, monoNow).UnixMilli(), 10)
}

func encryptedResponseNow(panelURL string) time.Time {
	if normalized := normalizePanelURL(panelURL); normalized != "" {
		encryptedResponseClockMu.RLock()
		anchor, ok := encryptedResponseClock[normalized]
		encryptedResponseClockMu.RUnlock()
		if ok {
			return encryptedResponseAnchorPanelNow(anchor, encryptedResponseMonotonicNow())
		}
	}
	return encryptedResponseWallNow()
}

func hasEncryptedResponseClock(panelURL string) bool {
	normalized := normalizePanelURL(panelURL)
	if normalized == "" {
		return false
	}
	encryptedResponseClockMu.RLock()
	_, ok := encryptedResponseClock[normalized]
	encryptedResponseClockMu.RUnlock()
	return ok
}

func absDuration(value time.Duration) time.Duration {
	if value < 0 {
		return -value
	}
	return value
}

func resetEncryptedResponseStateForTests() {
	encryptedResponseReplayMu.Lock()
	encryptedResponseReplay = make(map[string]time.Time)
	encryptedResponseReplayMu.Unlock()
	encryptedResponseClockMu.Lock()
	encryptedResponseClock = make(map[string]encryptedResponseClockAnchor)
	encryptedResponseHighTS = make(map[string]int64)
	encryptedResponseClockMu.Unlock()
}

func calcMAC(key, iv, ct []byte, ts int64) []byte {
	var tsb [8]byte
	binary.BigEndian.PutUint64(tsb[:], uint64(ts))
	m := hmac.New(sha256.New, key)
	m.Write([]byte("v1"))
	m.Write(iv)
	m.Write(ct)
	m.Write(tsb[:])
	return m.Sum(nil)
}
