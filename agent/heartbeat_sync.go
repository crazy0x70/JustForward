package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

func successfulHeartbeatDelaySeconds(serverInterval int, fallbackInterval int, presenceSupported bool, eventStreamConnected bool) int {
	interval := serverInterval
	if interval <= 0 {
		interval = fallbackInterval
	}
	if presenceSupported {
		// New Agents schedule service and link probes locally. A service probe's
		// short interval must not force an expensive full panel reconciliation.
		// Values up to three seconds are reserved for interactive work and live
		// metrics, while SSE wakes configuration changes immediately.
		if eventStreamConnected && interval > agentInteractiveHeartbeatMaxIntervalSeconds {
			interval = int(agentFullHeartbeatInterval / time.Second)
		} else if !eventStreamConnected && interval > agentIdleHeartbeatIntervalSeconds {
			interval = agentIdleHeartbeatIntervalSeconds
		}
	}
	if interval < 2 {
		interval = 2
	}
	return interval
}

func jitterSuccessfulHeartbeatDelaySeconds(seconds int) int {
	if seconds < 60 {
		return seconds
	}
	base := time.Duration(seconds) * time.Second
	jittered := stableIntervalJitterBelow(base, agentBootID+":full-heartbeat", agentPeriodicJitterPercent)
	return max(2, int(jittered/time.Second))
}

func heartbeatStateSnapshotCopy() heartbeatStateSnapshot {
	heartbeatStateMu.Lock()
	defer heartbeatStateMu.Unlock()
	return heartbeatStateSnapshot{
		RunningRules:       append([]runningRule(nil), heartbeatStateCache.RunningRules...),
		RuleLatencyProbes:  append([]ruleLatencyProbe(nil), heartbeatStateCache.RuleLatencyProbes...),
		TunnelProbes:       append([]tunnelProbe(nil), heartbeatStateCache.TunnelProbes...),
		ForwardGroupProbes: append([]forwardGroupProbe(nil), heartbeatStateCache.ForwardGroupProbes...),
		GuardRules:         append([]guardRule(nil), heartbeatStateCache.GuardRules...),
		DNSWatch:           append([]dnsWatchItem(nil), heartbeatStateCache.DNSWatch...),
	}
}

func nextHeartbeatRetryInterval(previous time.Duration) time.Duration {
	if previous < agentHeartbeatRetryMinInterval {
		return agentHeartbeatRetryMinInterval
	}
	next := previous * 2
	if next > agentHeartbeatRetryMaxInterval {
		return agentHeartbeatRetryMaxInterval
	}
	return next
}

type heartbeatRetryState struct {
	failures int
	delay    time.Duration
	pending  bool
}

func (state *heartbeatRetryState) active() bool {
	return state.pending
}

var errHeartbeatRequestInFlight = errors.New("another heartbeat request is already in flight")
var errHeartbeatRetrySuperseded = errors.New("heartbeat retry canceled by a successful heartbeat")

// A full reconciliation may occupy its HTTP client for up to 60 seconds.
// Presence needs its own single-flight lane so that slow work cannot suppress
// liveness, while the shared success generation still cancels stale retries.
type heartbeatRequestLane uint8

const (
	heartbeatRequestLaneFull heartbeatRequestLane = iota
	heartbeatRequestLanePresence
	heartbeatRequestLaneCount
)

type heartbeatRequestCoordinator struct {
	mu                sync.Mutex
	inFlight          [heartbeatRequestLaneCount]bool
	successGeneration uint64
	successCh         chan struct{}
}

func newHeartbeatRequestCoordinator() *heartbeatRequestCoordinator {
	return &heartbeatRequestCoordinator{successCh: make(chan struct{})}
}

func (coordinator *heartbeatRequestCoordinator) tryStart(lane heartbeatRequestLane) (func(bool), bool) {
	finish, _, ok := coordinator.tryStartTracked(lane)
	return finish, ok
}

func (coordinator *heartbeatRequestCoordinator) tryStartTracked(lane heartbeatRequestLane) (func(bool), uint64, bool) {
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	if coordinator.inFlight[lane] {
		return nil, coordinator.successGeneration, false
	}
	return coordinator.startLocked(lane), coordinator.successGeneration, true
}

func (coordinator *heartbeatRequestCoordinator) tryStartIfGeneration(lane heartbeatRequestLane, expected uint64) (func(bool), error) {
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	if coordinator.successGeneration != expected {
		return nil, errHeartbeatRetrySuperseded
	}
	if coordinator.inFlight[lane] {
		return nil, errHeartbeatRequestInFlight
	}
	return coordinator.startLocked(lane), nil
}

func (coordinator *heartbeatRequestCoordinator) startLocked(lane heartbeatRequestLane) func(bool) {
	coordinator.inFlight[lane] = true
	var once sync.Once
	return func(success bool) {
		once.Do(func() {
			coordinator.mu.Lock()
			coordinator.inFlight[lane] = false
			if success {
				coordinator.successGeneration++
				close(coordinator.successCh)
				coordinator.successCh = make(chan struct{})
			}
			coordinator.mu.Unlock()
		})
	}
}

func (coordinator *heartbeatRequestCoordinator) successSnapshot() (uint64, <-chan struct{}) {
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	return coordinator.successGeneration, coordinator.successCh
}

var heartbeatRequests = newHeartbeatRequestCoordinator()

func (state *heartbeatRetryState) reset() {
	state.failures = 0
	state.delay = 0
	state.pending = false
}

// failure returns the next delay and whether the next request belongs to the
// current retry burst. Four retries plus the initial request bound each burst
// to five attempts; a later scheduled heartbeat starts a fresh burst.
func (state *heartbeatRetryState) failure(err error) (time.Duration, bool) {
	state.pending = true
	if !isRetryableHeartbeatError(err) {
		state.failures = 0
		state.delay = 0
		return agentHeartbeatRetryCooldown, false
	}
	state.failures++
	if state.failures > agentHeartbeatRetryLimit {
		state.failures = 0
		state.delay = 0
		return agentHeartbeatRetryCooldown, false
	}
	state.delay = nextHeartbeatRetryInterval(state.delay)
	return state.delay, true
}

func signalHeartbeatWake() {
	select {
	case heartbeatWakeCh <- struct{}{}:
	default:
	}
}

func restoreHeartbeatWakeIntent(fromSSE bool, urgentRefresh bool, forceReconcile bool) {
	if fromSSE {
		heartbeatWakeFromSSE.Store(true)
	}
	if urgentRefresh {
		heartbeatUrgentWakeFromSSE.Store(true)
	}
	if forceReconcile {
		heartbeatForceReconcileWake.Store(true)
	}
}

func wakeHeartbeat() {
	heartbeatForceReconcileWake.Store(true)
	signalHeartbeatWake()
}

// Presence remains collection-free. It can wake the existing serialized
// metrics lane when SSE is unavailable, without forcing a runtime audit.
func requestMetricsHeartbeat(refresh bool, now time.Time) {
	last := lastMetricsHeartbeatAt.Load()
	if !refresh || (last > 0 && now.UnixMilli()-last < 3000) {
		return
	}
	heartbeatMetricsWake.Store(true)
	signalHeartbeatWake()
}

// wakeHeartbeatFromSSE 由 SSE 推送触发，标记本次唤醒来源为 SSE。
// 主循环据此判断：若 Agent 正忙（actions pending），只发轻量 keepalive，
// 避免在 churn 窗口内重复执行 ss/systemctl/config 全扫描。
func shouldUseBusyHeartbeat(fromSSE bool, urgentRefresh bool, pending int64, lastFullHeartbeatAt time.Time, now time.Time) bool {
	return fromSSE && !urgentRefresh && pending > 0 && !lastFullHeartbeatAt.IsZero() && now.Sub(lastFullHeartbeatAt) < actionBacklogKeepaliveInterval
}

func shouldUseMetricsOnlyHeartbeat(metricsOnly bool, fromSSE bool, urgentRefresh bool, forceReconcileWake bool, pending int64, lastFullHeartbeatAt time.Time, now time.Time) bool {
	return metricsOnly && !fromSSE && !urgentRefresh && !forceReconcileWake && pending == 0 &&
		!lastFullHeartbeatAt.IsZero() && now.Sub(lastFullHeartbeatAt) < agentFullHeartbeatInterval
}

func wakeHeartbeatFromSSE(urgent bool) {
	heartbeatWakeFromSSE.Store(true)
	if urgent {
		heartbeatUrgentWakeFromSSE.Store(true)
	}
	signalHeartbeatWake()
}

func wakeAgentMetricsScheduler() {
	select {
	case agentMetricsWakeCh <- struct{}{}:
	default:
	}
}

func retainForcedTCPingRequest() {
	agentMetricsForceTCPing.Store(true)
	// Pair with finishTCPingCollection so either side wakes after a busy collector releases.
	if atomic.LoadInt32(&tcpingCollectRunning) == 0 && atomic.LoadInt64(&actionPendingCount) == 0 {
		wakeAgentMetricsScheduler()
	}
}

func agentPresenceLoop(cfg Config) {
	delay := scheduledAgentPresenceInterval(0)
	var retries heartbeatRetryState
	retryGeneration := uint64(0)
	for {
		timer := time.NewTimer(delay)
		if retries.active() {
			generation, successCh := heartbeatRequests.successSnapshot()
			if generation != retryGeneration {
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				retries.reset()
				delay = scheduledAgentPresenceInterval(0)
				continue
			}
			select {
			case <-timer.C:
			case <-successCh:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				retries.reset()
				delay = scheduledAgentPresenceInterval(0)
				continue
			}
		} else {
			<-timer.C
		}
		if !agentPresenceSupported.Load() {
			delay = scheduledAgentPresenceInterval(0)
			retries.reset()
			continue
		}
		retryAttempt := retries.active()
		var nextInterval int
		var attemptGeneration uint64
		var err error
		if retryAttempt {
			nextInterval, attemptGeneration, err = heartbeatPresenceRetry(cfg, retryGeneration)
		} else {
			nextInterval, attemptGeneration, err = heartbeatPresence(cfg)
		}
		if errors.Is(err, errHeartbeatRetrySuperseded) {
			retries.reset()
			delay = scheduledAgentPresenceInterval(0)
			continue
		}
		if errors.Is(err, errHeartbeatRequestInFlight) {
			if retryAttempt {
				delay = agentPresenceMinInterval
			} else {
				delay = scheduledAgentPresenceInterval(0)
			}
			continue
		}
		if err != nil {
			logAgentCommError("presence", err)
			currentGeneration, _ := heartbeatRequests.successSnapshot()
			if currentGeneration != attemptGeneration {
				retries.reset()
				delay = scheduledAgentPresenceInterval(0)
				continue
			}
			var retrying bool
			delay, retrying = retries.failure(err)
			retryGeneration = currentGeneration
			if !retrying && shouldLogAgentReport("presence-retry-paused", agentReportLogInterval) {
				logf("presence retry burst stopped; next scheduled attempt in %s: %v", delay, err)
			}
			continue
		}
		retries.reset()
		delay = scheduledAgentPresenceInterval(nextInterval)
	}
}

func boundedAgentPresenceInterval(serverIntervalSeconds int) time.Duration {
	interval := agentPresenceInterval
	if serverIntervalSeconds > 0 {
		interval = time.Duration(serverIntervalSeconds) * time.Second
	}
	if interval < agentPresenceMinInterval {
		return agentPresenceMinInterval
	}
	if interval > agentPresenceMaxInterval {
		return agentPresenceMaxInterval
	}
	return interval
}

func scheduledAgentPresenceInterval(serverIntervalSeconds int) time.Duration {
	upperBound := boundedAgentPresenceInterval(serverIntervalSeconds)
	delay := stableIntervalJitterBelow(
		upperBound,
		agentBootID+":presence",
		agentPeriodicJitterPercent,
	)
	if delay < agentPresenceMinInterval {
		return agentPresenceMinInterval
	}
	return delay
}

func agentMetricsScheduler(cfg Config) {
	ticker := time.NewTicker(agentMetricsSchedulerResolution)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			force := agentMetricsForceTCPing.Swap(false)
			if !scheduleAgentTCPing(cfg, force) && force {
				retainForcedTCPingRequest()
			}
			scheduleTrafficCollection(cfg)
		case <-agentMetricsWakeCh:
			force := agentMetricsForceTCPing.Swap(false)
			if force && !scheduleAgentTCPing(cfg, true) {
				retainForcedTCPingRequest()
			}
			state := heartbeatStateSnapshotCopy()
			prioritizeTrafficCollectionForRules(len(state.RunningRules))
			scheduleTrafficCollection(cfg)
		}
	}
}

func scheduleAgentTCPing(cfg Config, force bool) bool {
	state := heartbeatStateSnapshotCopy()
	interval := tcpingDueInterval(
		len(state.RunningRules)+len(state.RuleLatencyProbes),
		len(state.TunnelProbes)+len(state.ForwardGroupProbes),
	)
	interval = agentPeriodicInterval(interval, "tcping")
	interval = capForwardGroupHealthProbeInterval(interval, state.ForwardGroupProbes)
	for _, rule := range state.RunningRules {
		interval = capForwardGroupHealthSpecInterval(interval, rule.GroupHealth)
	}
	for _, probe := range state.RuleLatencyProbes {
		interval = capForwardGroupHealthSpecInterval(interval, probe.GroupHealth)
	}
	tcpingScheduleMu.Lock()
	due := lastTCPingAt.IsZero() || time.Since(lastTCPingAt) >= interval
	tcpingScheduleMu.Unlock()
	if !force && !due {
		return false
	}
	if scheduleTCPingCollection(cfg, state.RuleLatencyProbes, state.TunnelProbes, state.ForwardGroupProbes, force) {
		tcpingScheduleMu.Lock()
		lastTCPingAt = time.Now()
		tcpingScheduleMu.Unlock()
		return true
	}
	return false
}

func capForwardGroupHealthProbeInterval(interval time.Duration, probes []forwardGroupProbe) time.Duration {
	for _, probe := range probes {
		probeType := strings.ToLower(strings.TrimSpace(probe.ProbeType))
		if probeType != "china" && probeType != "entry" {
			continue
		}
		interval = capForwardGroupHealthSpecInterval(interval, &forwardGroupHealthSpec{
			FailoverSeconds: probe.FailoverSeconds,
			RecoverSeconds:  probe.RecoverSeconds,
		})
	}
	return interval
}

func capForwardGroupHealthSpecInterval(interval time.Duration, health *forwardGroupHealthSpec) time.Duration {
	if health == nil {
		return interval
	}
	windowSeconds := health.FailoverSeconds
	if windowSeconds <= 0 || (health.RecoverSeconds > 0 && health.RecoverSeconds < windowSeconds) {
		windowSeconds = health.RecoverSeconds
	}
	if windowSeconds <= 0 {
		windowSeconds = 60
	}
	probeInterval := time.Duration(windowSeconds) * time.Second / 2
	if probeInterval < 5*time.Second {
		probeInterval = 5 * time.Second
	}
	if probeInterval > agentForwardGroupHealthProbeMaxInterval {
		probeInterval = agentForwardGroupHealthProbeMaxInterval
	}
	if interval > probeInterval {
		return probeInterval
	}
	return interval
}

func loadConfigWithFallback(path string) (string, Config, error) {
	resolvedPath, cfg, migrated, err := loadConfigWithFallbackPaths(path, defaultConfigPath, legacyConfigPath)
	if migrated {
		logf("config migrated from %s to %s", legacyConfigPath, defaultConfigPath)
	}
	return resolvedPath, cfg, err
}

func loadConfigWithFallbackPaths(path string, canonicalPath string, legacyPath string) (string, Config, bool, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		path = canonicalPath
	}
	cfg, err := loadConfig(path)
	if err == nil {
		return path, cfg, false, nil
	}
	if path != canonicalPath {
		return path, Config{}, false, err
	}
	legacyCfg, legacyRaw, legacyErr := readConfigFile(legacyPath)
	if legacyErr != nil {
		return path, Config{}, false, err
	}
	if writeConfigFileAtomic(canonicalPath, legacyRaw) == nil {
		return canonicalPath, legacyCfg, true, nil
	}
	return legacyPath, legacyCfg, false, nil
}

func loadConfig(path string) (Config, error) {
	cfg, _, err := readConfigFile(path)
	return cfg, err
}

func readConfigFile(path string) (Config, []byte, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return Config{}, nil, err
	}
	var cfg Config
	if err := json.Unmarshal(b, &cfg); err != nil {
		return Config{}, nil, err
	}
	if cfg.PanelURL == "" || cfg.Token == "" {
		return Config{}, nil, fmt.Errorf("panelUrl/token required")
	}
	return cfg, b, nil
}

func writeConfigFileAtomic(path string, raw []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".justforward-agent-config-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpPath, path)
}

func normalizePanelURL(raw string) string {
	value := strings.TrimSpace(raw)
	if value == "" {
		return ""
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return ""
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return ""
	}
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return strings.TrimRight(parsed.String(), "/")
}

func setRuntimePanelURL(panelURL string) {
	normalized := normalizePanelURL(panelURL)
	if normalized == "" {
		return
	}
	panelURLStream.Lock()
	runtimePanelURL.Store(normalized)
	if panelURLStream.cancel != nil && panelURLStream.url != normalized {
		panelURLStream.cancel()
	}
	panelURLStream.Unlock()
}

func currentPanelURL(cfg Config) string {
	if value, ok := runtimePanelURL.Load().(string); ok && value != "" {
		return value
	}
	return strings.TrimRight(cfg.PanelURL, "/")
}

type agentPanelURLUpdate struct {
	TargetPanelURL string `json:"targetPanelUrl"`
	RolloutID      string `json:"rolloutId"`
	IssuedAt       int64  `json:"issuedAt,omitempty"`
}

type panelURLVerifyResp struct {
	Success          bool   `json:"success"`
	HostID           int    `json:"hostId"`
	VerifiedPanelURL string `json:"verifiedPanelUrl"`
}

const panelURLUpdateFailureCooldown = 45 * time.Second

var panelURLUpdateState = struct {
	mu             sync.Mutex
	inFlight       bool
	inFlightKey    string
	pending        *agentPanelURLUpdate
	failedCooldown map[string]time.Time
}{
	failedCooldown: map[string]time.Time{},
}

var panelURLVerifyHTTPClientFn = func() *http.Client {
	return &http.Client{
		Timeout:   8 * time.Second,
		Transport: agentSyncHTTPClient.Transport,
	}
}

func setActiveInstancePanelKey(panelKey string) {
	instanceContextMu.Lock()
	activeInstancePanelKey = strings.TrimSpace(panelKey)
	instanceContextMu.Unlock()
}

func validateTargetPanelURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("target panelUrl is empty")
	}
	if len(trimmed) > 2048 || strings.ContainsAny(trimmed, " \t\r\n\\") {
		return "", fmt.Errorf("target panelUrl contains invalid characters")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Hostname() == "" {
		return "", fmt.Errorf("invalid target panelUrl")
	}
	if !strings.EqualFold(parsed.Scheme, "http") && !strings.EqualFold(parsed.Scheme, "https") {
		return "", fmt.Errorf("target panelUrl must use http or https")
	}
	if parsed.User != nil {
		return "", fmt.Errorf("target panelUrl must not contain userinfo")
	}
	if parsed.RawQuery != "" || strings.Contains(trimmed, "?") {
		return "", fmt.Errorf("target panelUrl must not contain query parameters")
	}
	if parsed.Fragment != "" || strings.Contains(trimmed, "#") {
		return "", fmt.Errorf("target panelUrl must not contain fragment")
	}
	canon := canonicalPanelURL(trimmed)
	if canon == "" || normalizePanelURL(canon) == "" {
		return "", fmt.Errorf("invalid canonical target panelUrl")
	}
	return canon, nil
}

func updateConfigFilePanelURL(configPath, newPanelURL string) error {
	configPath = strings.TrimSpace(configPath)
	if configPath == "" {
		return nil
	}
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return fmt.Errorf("read config %s: %w", configPath, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("parse config %s: %w", configPath, err)
	}
	if doc == nil {
		return fmt.Errorf("config %s is not a JSON object", configPath)
	}
	if existing, ok := doc["panelUrl"].(string); ok && existing == newPanelURL {
		return nil
	}
	doc["panelUrl"] = newPanelURL
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("encode config %s: %w", configPath, err)
	}
	encoded = append(encoded, '\n')
	if err := writeConfigFileAtomic(configPath, encoded); err != nil {
		return fmt.Errorf("write config %s: %w", configPath, err)
	}
	return nil
}

func reportPanelURLStatus(
	client *http.Client,
	cfg Config,
	panelURL string,
	rolloutID string,
	status string,
	targetPanelURL string,
	currentURL string,
	errMsg string,
) error {
	if strings.TrimSpace(panelURL) == "" {
		return nil
	}
	payload := map[string]any{
		"rolloutId":       rolloutID,
		"status":          status,
		"targetPanelUrl":  targetPanelURL,
		"currentPanelUrl": currentURL,
	}
	if strings.TrimSpace(errMsg) != "" {
		payload["error"] = strings.TrimSpace(errMsg)
	}
	var out map[string]any
	return postWithClientToPanelURL(client, cfg, panelURL, "/api/agent/panel-url-status", payload, &out)
}

func panelURLDirectiveDedupKey(directive agentPanelURLUpdate) string {
	keyTarget := strings.TrimSpace(directive.TargetPanelURL)
	if canon, err := validateTargetPanelURL(directive.TargetPanelURL); err == nil {
		keyTarget = canon
	}
	return strings.TrimSpace(directive.RolloutID) + "|" + keyTarget
}

func handlePanelURLUpdateDirective(cfg Config, directive agentPanelURLUpdate) {
	if agentSuperseded.Load() || agentShuttingDown.Load() {
		return
	}
	dedupKey := panelURLDirectiveDedupKey(directive)

	now := time.Now()
	panelURLUpdateState.mu.Lock()
	if panelURLUpdateState.inFlight {
		if dedupKey != panelURLUpdateState.inFlightKey {
			if panelURLUpdateState.pending == nil ||
				directive.IssuedAt == 0 ||
				panelURLUpdateState.pending.IssuedAt == 0 ||
				directive.IssuedAt >= panelURLUpdateState.pending.IssuedAt {
				queued := directive
				panelURLUpdateState.pending = &queued
			}
		}
		panelURLUpdateState.mu.Unlock()
		return
	}
	for k, until := range panelURLUpdateState.failedCooldown {
		if !now.Before(until) {
			delete(panelURLUpdateState.failedCooldown, k)
		}
	}
	if until, ok := panelURLUpdateState.failedCooldown[dedupKey]; ok && now.Before(until) {
		panelURLUpdateState.mu.Unlock()
		return
	}
	panelURLUpdateState.inFlight = true
	panelURLUpdateState.inFlightKey = dedupKey
	panelURLUpdateState.mu.Unlock()

	current := directive
	currentKey := dedupKey
	for {
		err := applyPanelURLUpdate(cfg, current)

		panelURLUpdateState.mu.Lock()
		if err != nil {
			if len(panelURLUpdateState.failedCooldown) >= 64 {
				panelURLUpdateState.failedCooldown = map[string]time.Time{}
			}
			panelURLUpdateState.failedCooldown[currentKey] = time.Now().Add(panelURLUpdateFailureCooldown)
		} else {
			delete(panelURLUpdateState.failedCooldown, currentKey)
		}

		var nextDirective *agentPanelURLUpdate
		for panelURLUpdateState.pending != nil {
			candidate := panelURLUpdateState.pending
			panelURLUpdateState.pending = nil
			if agentSuperseded.Load() || agentShuttingDown.Load() {
				break
			}
			candKey := panelURLDirectiveDedupKey(*candidate)
			now = time.Now()
			for k, until := range panelURLUpdateState.failedCooldown {
				if !now.Before(until) {
					delete(panelURLUpdateState.failedCooldown, k)
				}
			}
			if until, ok := panelURLUpdateState.failedCooldown[candKey]; ok && now.Before(until) {
				continue
			}
			nextDirective = candidate
			currentKey = candKey
			panelURLUpdateState.inFlightKey = candKey
			break
		}

		if nextDirective == nil {
			panelURLUpdateState.inFlight = false
			panelURLUpdateState.inFlightKey = ""
			panelURLUpdateState.mu.Unlock()
			return
		}
		panelURLUpdateState.mu.Unlock()
		current = *nextDirective
	}
}

func applyPanelURLUpdate(cfg Config, directive agentPanelURLUpdate) error {
	if agentSuperseded.Load() || agentShuttingDown.Load() {
		return nil
	}
	verifyClient := panelURLVerifyHTTPClientFn()
	rawCurrentURL := currentPanelURL(cfg)
	previousURL := canonicalPanelURL(rawCurrentURL)
	if previousURL == "" {
		previousURL = strings.TrimRight(strings.TrimSpace(rawCurrentURL), "/")
	}

	canonicalTarget, err := validateTargetPanelURL(directive.TargetPanelURL)
	if err != nil {
		logf("panel URL update rejected rollout=%s target=%s err=%v", compactLogField(directive.RolloutID, 64), compactLogField(directive.TargetPanelURL, 200), err)
		_ = reportPanelURLStatus(verifyClient, cfg, previousURL, directive.RolloutID, "failed", strings.TrimSpace(directive.TargetPanelURL), previousURL, err.Error())
		return err
	}

	if canonicalTarget == previousURL {
		if strings.TrimSpace(activeConfigPath) != "" {
			if cfgErr := updateConfigFilePanelURL(activeConfigPath, canonicalTarget); cfgErr != nil {
				logf("panel URL config sync failed rollout=%s target=%s err=%v", compactLogField(directive.RolloutID, 64), compactLogField(canonicalTarget, 200), cfgErr)
				_ = reportPanelURLStatus(verifyClient, cfg, previousURL, directive.RolloutID, "failed", canonicalTarget, previousURL, cfgErr.Error())
				return cfgErr
			}
		}
		_ = reportPanelURLStatus(verifyClient, cfg, canonicalTarget, directive.RolloutID, "applied", canonicalTarget, canonicalTarget, "")
		return nil
	}

	newPanelKey := panelURLKey(canonicalTarget)
	oldPanelKey := currentInstancePanelKey()
	var acquiredNewLock *agentInstanceLock
	lockSwapped := false
	defer func() {
		if acquiredNewLock != nil && !lockSwapped {
			_ = acquiredNewLock.Close()
		}
	}()

	if newPanelKey != "" && newPanelKey != oldPanelKey {
		newLock, contended, lockErr := acquireAgentInstanceLockForPanelKey(activeConfigPath, newPanelKey)
		if lockErr != nil {
			reportErr := lockErr
			if contended {
				reportErr = fmt.Errorf("panel URL conflict: another Agent instance already manages %s: %v", canonicalTarget, lockErr)
			}
			logf("panel URL update aborted on instance lock rollout=%s target=%s contended=%v err=%v", compactLogField(directive.RolloutID, 64), compactLogField(canonicalTarget, 200), contended, reportErr)
			_ = reportPanelURLStatus(verifyClient, cfg, previousURL, directive.RolloutID, "failed", canonicalTarget, previousURL, reportErr.Error())
			return reportErr
		}
		acquiredNewLock = newLock
	}

	var verifyResp panelURLVerifyResp
	verifyErr := postWithClientToPanelURL(
		verifyClient,
		cfg,
		canonicalTarget,
		"/api/agent/panel-url-verify",
		map[string]any{
			"rolloutId":        directive.RolloutID,
			"targetPanelUrl":   canonicalTarget,
			"previousPanelUrl": previousURL,
			"agentVersion":     Version,
		},
		&verifyResp,
	)
	if verifyErr == nil && (!verifyResp.Success || verifyResp.HostID <= 0) {
		verifyErr = fmt.Errorf("panel connectivity verification returned invalid response")
	}
	if verifyErr != nil {
		logf("panel URL connectivity test failed rollout=%s target=%s keeping=%s err=%v", compactLogField(directive.RolloutID, 64), compactLogField(canonicalTarget, 200), compactLogField(previousURL, 200), verifyErr)
		_ = reportPanelURLStatus(verifyClient, cfg, previousURL, directive.RolloutID, "failed", canonicalTarget, previousURL, verifyErr.Error())
		return verifyErr
	}

	if strings.TrimSpace(activeConfigPath) != "" {
		if cfgErr := updateConfigFilePanelURL(activeConfigPath, canonicalTarget); cfgErr != nil {
			logf("panel URL config write failed rollout=%s target=%s keeping=%s err=%v", compactLogField(directive.RolloutID, 64), compactLogField(canonicalTarget, 200), compactLogField(previousURL, 200), cfgErr)
			_ = reportPanelURLStatus(verifyClient, cfg, previousURL, directive.RolloutID, "failed", canonicalTarget, previousURL, cfgErr.Error())
			return cfgErr
		}
	}

	if acquiredNewLock != nil {
		swapActiveAgentInstanceLock(acquiredNewLock)
		lockSwapped = true
	}
	if newPanelKey != "" {
		setActiveInstancePanelKey(newPanelKey)
	}
	setRuntimePanelURL(canonicalTarget)
	logf("panel URL updated rollout=%s from=%s to=%s", compactLogField(directive.RolloutID, 64), compactLogField(previousURL, 200), compactLogField(canonicalTarget, 200))

	cfgForTarget := cfg
	cfgForTarget.PanelURL = canonicalTarget
	if statusErr := reportPanelURLStatus(verifyClient, cfgForTarget, canonicalTarget, directive.RolloutID, "applied", canonicalTarget, canonicalTarget, ""); statusErr != nil {
		logf("panel URL applied status report failed rollout=%s target=%s err=%v", compactLogField(directive.RolloutID, 64), compactLogField(canonicalTarget, 200), statusErr)
	}
	wakeHeartbeat()
	return nil
}

func register(cfg Config) error {
	if agentSuperseded.Load() {
		return nil
	}
	ipv4, ipv6 := publicIPs()
	ipv4Addresses, ipv6Addresses := publicAddressInventory()
	primaryIP := ipv4
	if primaryIP == "" {
		primaryIP = ipv6
	}
	if primaryIP == "" {
		primaryIP = "unknown"
	}
	payload := map[string]any{
		"token":         cfg.Token,
		"panelUrl":      currentPanelURL(cfg),
		"ip":            primaryIP,
		"ipv4":          ipv4,
		"ipv6":          ipv6,
		"osInfo":        osInfo(),
		"cpuInfo":       cpuInfo(),
		"memoryTotal":   memTotal(),
		"agentVersion":  Version,
		"ipv4Addresses": ipv4Addresses,
		"ipv6Addresses": ipv6Addresses,
	}
	if occ := collectExternalOccupiedPorts(); occ != nil {
		payload["occupiedPorts"] = occ
	}
	var out map[string]any
	if err := post(cfg, "/api/agent/register", payload, &out); err != nil {
		return err
	}
	if !agentSuperseded.Load() {
		agentInstallationRegistered.Store(true)
	}
	return nil
}

// logHeartbeatResponse records the control-plane result without including the
// request payload (which may contain target addresses or other user data).
// Stable heartbeats are sampled; responses that require work are sampled more
// frequently so a stalled reconciliation can be diagnosed promptly.
func logHeartbeatResponse(mode string, resp *heartbeatResp, duration time.Duration) {
	if resp == nil {
		return
	}
	mode = strings.TrimSpace(mode)
	if mode == "" {
		mode = "full"
	}
	desiredActions := 0
	if resp.DesiredState != nil {
		desiredActions = len(resp.DesiredState.Actions)
	}
	anomalous := resp.RequestLocalState
	anomalous = anomalous || resp.ReconciliationCoalesced
	anomalous = anomalous || resp.AgentUpgrade != nil || (resp.AgentUninstall != nil && resp.AgentUninstall.Requested)
	anomalous = anomalous || len(resp.Actions) > 0 || len(resp.SelfTests) > 0
	anomalous = anomalous || len(resp.LookingGlassTests) > 0 || len(resp.Iperf3Tasks) > 0 || len(resp.LinkSpeedTasks) > 0
	interval := agentHeartbeatSummaryLogInterval
	if anomalous {
		interval = agentReportLogInterval
	}
	if !shouldLogAgentReport("heartbeat-response:"+mode, interval) {
		return
	}
	receivedRevision, appliedRevision, _, _ := desiredRevisionSnapshot()
	logf(
		"heartbeat response mode=%s duration=%s actions=%d desiredActions=%d runningRules=%d tunnelProbes=%d "+
			"selfTests=%d interactive=%d/%d/%d next=%ds coalesced=%v requestLocalState=%v "+
			"metricsOnly=%v forceTcping=%v pendingActions=%d queued=%d ingress=%d workers=%d/%d "+
			"revisions=%d/%d eventStream=%v",
		mode,
		duration.Round(time.Millisecond),
		len(resp.Actions),
		desiredActions,
		len(resp.RunningRules),
		len(resp.TunnelProbes),
		len(resp.SelfTests),
		len(resp.LookingGlassTests),
		len(resp.Iperf3Tasks),
		len(resp.LinkSpeedTasks),
		resp.NextInterval,
		resp.ReconciliationCoalesced,
		resp.RequestLocalState,
		resp.MetricsOnly,
		resp.ForceTCPing,
		atomic.LoadInt64(&actionPendingCount),
		len(actionQueue),
		actionIngress.len(),
		atomic.LoadInt64(&actionWorkerStartedCount),
		actionWorkerConcurrency,
		receivedRevision,
		appliedRevision,
		agentEventStreamConnected.Load(),
	)
}

func heartbeatStaticChanged(a, b heartbeatStaticSnapshot) bool {
	return a.PrimaryIP != b.PrimaryIP ||
		a.IPv4 != b.IPv4 ||
		a.IPv6 != b.IPv6 ||
		a.DefaultNetworkInterface != b.DefaultNetworkInterface ||
		a.OSInfo != b.OSInfo ||
		a.MemoryTotal != b.MemoryTotal ||
		a.Version != b.Version
}

func shouldCommitHeartbeatStaticReport(compactEnabled bool, shouldReportStatic bool, reconciliationCoalesced bool) bool {
	return !reconciliationCoalesced && (!compactEnabled || shouldReportStatic)
}

func defaultNetworkInterface() string {
	if runtime.GOOS != "linux" {
		return ""
	}
	if raw, err := os.ReadFile("/proc/net/route"); err == nil {
		if name := defaultIPv4NetworkInterface(raw); name != "" {
			return name
		}
	}
	if raw, err := os.ReadFile("/proc/net/ipv6_route"); err == nil {
		return defaultIPv6NetworkInterface(raw)
	}
	return ""
}

func defaultIPv4NetworkInterface(raw []byte) string {
	lines := strings.Split(string(raw), "\n")
	for _, line := range lines[1:] {
		fields := strings.Fields(line)
		if len(fields) < 4 || fields[1] != "00000000" {
			continue
		}
		flags, err := strconv.ParseUint(fields[3], 16, 64)
		if err != nil || flags&0x1 == 0 {
			continue
		}
		name := strings.TrimSpace(fields[0])
		if validNetworkInterfaceName(name) {
			return name
		}
	}
	return ""
}

func defaultIPv6NetworkInterface(raw []byte) string {
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 || strings.Trim(fields[0], "0") != "" {
			continue
		}
		prefixLength, err := strconv.ParseUint(fields[1], 16, 16)
		if err != nil || prefixLength != 0 {
			continue
		}
		flags, err := strconv.ParseUint(fields[len(fields)-2], 16, 64)
		if err != nil || flags&0x1 == 0 {
			continue
		}
		name := strings.TrimSpace(fields[len(fields)-1])
		if validNetworkInterfaceName(name) {
			return name
		}
	}
	return ""
}

func heartbeat(cfg Config, forceReconcile ...bool) (heartbeatResult, error) {
	if agentSuperseded.Load() {
		return heartbeatResult{NextInterval: 300}, nil
	}
	startedAt := time.Now()
	pruneAgentRuntimeData()
	ipv4, ipv6 := publicIPs()
	primaryIP := ipv4
	if primaryIP == "" {
		primaryIP = ipv6
	}
	dnsChanges := takePendingDNSChanges()
	memInfo := readMeminfo()
	memoryTotal := memTotalFrom(memInfo)
	memoryUsed := memUsedFrom(memInfo)
	cpuUsageValue := cpuUsage()
	uptimeValue := uptime()
	netIn := netBytes(0)
	netOut := netBytes(1)
	receivedRevision, appliedRevision, receivedHash, appliedHash := desiredRevisionSnapshot()
	compactEnabled := compactAgentReports.Load()
	currentStatic := heartbeatStaticSnapshot{
		PrimaryIP:               primaryIP,
		IPv4:                    ipv4,
		IPv6:                    ipv6,
		DefaultNetworkInterface: defaultNetworkInterface(),
		OSInfo:                  osInfo(),
		MemoryTotal:             memoryTotal,
		Version:                 Version,
	}
	previousStatic := heartbeatStaticReport
	shouldReportStatic := !previousStatic.Initialized ||
		heartbeatStaticChanged(currentStatic, previousStatic) ||
		time.Since(previousStatic.ReportedAt) >= heartbeatStaticReportInterval
	payload := map[string]any{
		"panelUrl":                  currentPanelURL(cfg),
		"linkSpeedSupported":        true,
		"agentBootId":               agentBootID,
		"agentBootedAt":             time.Now().Unix() - uptimeValue,
		"agentProcessId":            os.Getpid(),
		"agentProcessStartedAt":     agentProcessStartedAt.Unix(),
		"agentLastReceivedRevision": receivedRevision,
		"agentLastAppliedRevision":  appliedRevision,
		"agentLastReceivedHash":     receivedHash,
		"agentLastAppliedHash":      appliedHash,
		"cpuUsage":                  cpuUsageValue,
		"memoryUsage":               usagePercent(memoryUsed, memoryTotal),
		"memoryUsed":                memoryUsed,
		"memoryTotal":               memoryTotal,
		"networkIn":                 netIn,
		"networkOut":                netOut,
		"uptime":                    uptimeValue,
	}
	if !compactEnabled || shouldReportStatic {
		payload["osInfo"] = currentStatic.OSInfo
		payload["agentVersion"] = Version
	}
	if len(forceReconcile) > 0 && forceReconcile[0] {
		payload["forceReconcile"] = true
	}
	forwardTools, forwardToolsCheckedAt := forwardToolInventory()
	payload["forwardTools"] = forwardTools
	payload["forwardToolsCheckedAt"] = forwardToolsCheckedAt
	payload["ipv4Addresses"], payload["ipv6Addresses"] = publicAddressInventory()
	if (!compactEnabled || shouldReportStatic) && primaryIP != "" {
		payload["ip"] = primaryIP
	}
	if (!compactEnabled || shouldReportStatic) && ipv4 != "" {
		payload["ipv4"] = ipv4
	}
	if (!compactEnabled || shouldReportStatic) && ipv6 != "" {
		payload["ipv6"] = ipv6
	}
	if currentStatic.DefaultNetworkInterface != "" {
		payload["defaultNetworkInterface"] = currentStatic.DefaultNetworkInterface
	}
	if len(dnsChanges) > 0 {
		payload["dnsChanged"] = dnsChanges
	}
	if signatures := heartbeatStateSignaturePayload(); len(signatures) > 0 {
		payload["stateSignatures"] = signatures
	}
	if signature, localState := localRuntimeStateForHeartbeat(); signature != "" {
		payload["localStateSignature"] = signature
		if localState != nil {
			payload["localState"] = localState
		}
	}
	if occ := collectExternalOccupiedPorts(); occ != nil {
		payload["occupiedPorts"] = occ
	}
	var resp heartbeatResp
	if err := postHeartbeat(cfg, "/api/agent/heartbeat", payload, &resp); err != nil {
		queuePendingDNSChanges(dnsChanges)
		return heartbeatResult{NextInterval: cfg.Interval}, err
	}
	logHeartbeatResponse("full", &resp, time.Since(startedAt))
	if agentSuperseded.Load() {
		return heartbeatResult{NextInterval: 300}, nil
	}
	compactAgentReports.Store(resp.CompactReports)
	agentPresenceSupported.Store(resp.PresenceSupported)
	if resp.TrafficReportInterval > 0 {
		setActiveTrafficReportIntervalSeconds(resp.TrafficReportInterval)
	}
	preserveDNSChangesAfterHeartbeat(dnsChanges, resp.ReconciliationCoalesced)
	if shouldCommitHeartbeatStaticReport(compactEnabled, shouldReportStatic, resp.ReconciliationCoalesced) {
		currentStatic.ReportedAt = time.Now()
		currentStatic.Initialized = true
		heartbeatStaticReport = currentStatic
	}
	if resp.AgentUninstall != nil && resp.AgentUninstall.Requested {
		handleAgentUninstall(resp.AgentUninstall)
		return heartbeatResult{NextInterval: 300}, nil
	}
	if resp.AgentUpgrade != nil {
		go selfUpgrade(cfg, resp.AgentUpgrade)
	}
	if resp.PanelURLUpdate != nil {
		go handlePanelURLUpdateDirective(cfg, *resp.PanelURLUpdate)
	}
	for _, task := range resp.LookingGlassTests {
		go handleLookingGlassTask(cfg, task)
	}
	for _, task := range resp.Iperf3Tasks {
		go handleIperf3Task(cfg, task)
	}
	for _, task := range resp.LinkSpeedTasks {
		go handleLinkSpeedTask(cfg, task)
	}
	if resp.RequestLocalState {
		requestLocalRuntimeStateUpload()
		next := resp.NextInterval
		if next <= 0 || next > 2 {
			next = 2
		}
		return heartbeatResult{NextInterval: next, ReconciliationCoalesced: resp.ReconciliationCoalesced, MetricsOnly: false}, nil
	}
	if resp.ReconciliationCoalesced {
		return heartbeatResult{NextInterval: resp.NextInterval, ReconciliationCoalesced: true, MetricsOnly: resp.MetricsOnly}, nil
	}
	remapHeartbeatInternalLoopbackPorts(&resp)
	state := applyHeartbeatState(resp)
	wakeAgentDNSWatchScheduler()
	rememberDesiredRunningRules(state.RunningRules)
	pendingActionPorts := map[string]bool{}
	actionDone := make([]<-chan struct{}, 0, len(resp.Actions)+len(desiredStateActions(resp.DesiredState)))
	for _, a := range desiredStateActions(resp.DesiredState) {
		if a.SourcePort > 0 && shouldReportActionStatus(a) {
			if key := actionProtectedPort(a); key != "" {
				pendingActionPorts[key] = true
			}
		}
	}
	if resp.GuardRules != nil {
		stopObsoleteProtocolGuardsBeforeActions(state.GuardRules, desiredStateActions(resp.DesiredState))
	}
	for _, done := range syncDesiredState(cfg, resp.DesiredState) {
		actionDone = append(actionDone, done)
	}
	for _, a := range resp.Actions {
		if a.SourcePort > 0 && shouldReportActionStatus(a) {
			if key := actionProtectedPort(a); key != "" {
				pendingActionPorts[key] = true
			}
		}
		actionDone = append(actionDone, enqueueAction(cfg, a))
	}
	dependentSelfTests := make([]selfTest, 0, len(resp.SelfTests))
	for _, t := range resp.SelfTests {
		if !selfTestDependsOnRuntime(t) {
			enqueueSelfTest(cfg, t)
			continue
		}
		dependentSelfTests = append(dependentSelfTests, t)
	}
	enqueueSelfTestsAfterActions(cfg, dependentSelfTests, actionDone)
	activeActionPorts := snapshotProtectedActionPorts()
	for port := range activeActionPorts {
		pendingActionPorts[port] = true
	}
	reconcileOrphanedManagedProcesses(state.RunningRules, state.GuardRules, resp.DesiredState, pendingActionPorts)
	syncRunningRuleState(state.RunningRules, pendingActionPorts)
	for _, r := range state.RunningRules {
		if runningRuleStateWriteProtected(r, pendingActionPorts) {
			logVerbosef("running rule state write deferred for pending action rule=%d port=%d protocol=%s", r.RuleID, r.SourcePort, normalizeRuntimeProtocol(r.Protocol))
			continue
		}
		writeRunningRuleState(r)
		ensureCountingChainsIfNeeded(r)
	}
	syncProtocolGuardsAfterActions(cfg, state.GuardRules, actionDone)
	maybeReconcileHostFirewallPeriodic(30 * time.Second)
	if resp.ForceTCPing {
		agentMetricsForceTCPing.Store(true)
	}
	wakeAgentMetricsScheduler()
	return heartbeatResult{NextInterval: resp.NextInterval, MetricsOnly: resp.MetricsOnly}, nil
}

func heartbeatKeepalive(cfg Config) (heartbeatResult, error) {
	if agentSuperseded.Load() {
		return heartbeatResult{NextInterval: 300}, nil
	}
	startedAt := time.Now()
	ipv4, ipv6 := publicIPs()
	primaryIP := ipv4
	if primaryIP == "" {
		primaryIP = ipv6
	}
	memInfo := readMeminfo()
	memoryTotal := memTotalFrom(memInfo)
	memoryUsed := memUsedFrom(memInfo)
	currentStatic := heartbeatStaticSnapshot{
		PrimaryIP:               primaryIP,
		IPv4:                    ipv4,
		IPv6:                    ipv6,
		DefaultNetworkInterface: defaultNetworkInterface(),
		OSInfo:                  osInfo(),
		MemoryTotal:             memoryTotal,
		Version:                 Version,
	}
	previousStatic := heartbeatStaticReport
	shouldReportStatic := !previousStatic.Initialized ||
		heartbeatStaticChanged(currentStatic, previousStatic) ||
		time.Since(previousStatic.ReportedAt) >= heartbeatStaticReportInterval
	receivedRevision, appliedRevision, receivedHash, appliedHash := desiredRevisionSnapshot()
	uptimeValue := uptime()
	payload := map[string]any{
		"busy":                      true,
		"agentBootId":               agentBootID,
		"agentBootedAt":             time.Now().Unix() - uptimeValue,
		"agentProcessId":            os.Getpid(),
		"agentProcessStartedAt":     agentProcessStartedAt.Unix(),
		"agentLastReceivedRevision": receivedRevision,
		"agentLastAppliedRevision":  appliedRevision,
		"agentLastReceivedHash":     receivedHash,
		"agentLastAppliedHash":      appliedHash,
		"cpuUsage":                  cpuUsage(),
		"memoryUsage":               usagePercent(memoryUsed, memoryTotal),
		"memoryUsed":                memoryUsed,
		"memoryTotal":               memoryTotal,
		"networkIn":                 netBytes(0),
		"networkOut":                netBytes(1),
		"uptime":                    uptimeValue,
	}
	payload["ipv4Addresses"], payload["ipv6Addresses"] = publicAddressInventory()
	if shouldReportStatic && primaryIP != "" {
		payload["ip"] = primaryIP
	}
	if shouldReportStatic && ipv4 != "" {
		payload["ipv4"] = ipv4
	}
	if shouldReportStatic && ipv6 != "" {
		payload["ipv6"] = ipv6
	}
	if shouldReportStatic {
		payload["osInfo"] = currentStatic.OSInfo
		payload["agentVersion"] = Version
	}
	if currentStatic.DefaultNetworkInterface != "" {
		payload["defaultNetworkInterface"] = currentStatic.DefaultNetworkInterface
	}
	if occ := collectExternalOccupiedPorts(); occ != nil {
		payload["occupiedPorts"] = occ
	}
	var resp heartbeatResp
	if err := postHeartbeat(cfg, "/api/agent/heartbeat", payload, &resp); err != nil {
		return heartbeatResult{NextInterval: cfg.Interval}, err
	}
	logHeartbeatResponse("keepalive", &resp, time.Since(startedAt))
	if agentSuperseded.Load() {
		return heartbeatResult{NextInterval: 300}, nil
	}
	compactAgentReports.Store(resp.CompactReports)
	agentPresenceSupported.Store(resp.PresenceSupported)
	if resp.TrafficReportInterval > 0 {
		setActiveTrafficReportIntervalSeconds(resp.TrafficReportInterval)
	}
	if shouldReportStatic {
		currentStatic.ReportedAt = time.Now()
		currentStatic.Initialized = true
		heartbeatStaticReport = currentStatic
	}
	if resp.AgentUninstall != nil && resp.AgentUninstall.Requested {
		handleAgentUninstall(resp.AgentUninstall)
		return heartbeatResult{NextInterval: 300}, nil
	}
	if resp.RequestLocalState {
		requestLocalRuntimeStateUpload()
	}
	return heartbeatResult{NextInterval: resp.NextInterval, MetricsOnly: resp.MetricsOnly}, nil
}

// heartbeatPresence only proves that the authenticated Agent is alive. It is
// intentionally separate from heartbeatKeepalive: no local readiness probes,
// system scans, plugin inventory or runtime plan is performed here. When a
// viewer requests live rates, only cheap /proc network counters are included.
func heartbeatPresence(cfg Config) (int, uint64, error) {
	return heartbeatPresenceRequest(cfg, nil)
}

func heartbeatPresenceRetry(cfg Config, expectedGeneration uint64) (int, uint64, error) {
	return heartbeatPresenceRequest(cfg, &expectedGeneration)
}

func heartbeatPresenceRequest(cfg Config, expectedGeneration *uint64) (int, uint64, error) {
	if agentSuperseded.Load() {
		return 300, 0, nil
	}
	receivedRevision, appliedRevision, receivedHash, appliedHash := desiredRevisionSnapshot()
	payload := map[string]any{
		"mode":                      "presence",
		"agentBootId":               agentBootID,
		"agentProcessId":            os.Getpid(),
		"agentProcessStartedAt":     agentProcessStartedAt.Unix(),
		"agentLastReceivedRevision": receivedRevision,
		"agentLastAppliedRevision":  appliedRevision,
		"agentLastReceivedHash":     receivedHash,
		"agentLastAppliedHash":      appliedHash,
	}
	if presenceNetworkMetricsRequested.Load() {
		payload["networkSample"] = map[string]any{
			"networkIn": netBytes(0), "networkOut": netBytes(1), "uptime": uptime(),
		}
	}
	var resp heartbeatResp
	// Use the short-lived presence client, but retain the shared clock recovery
	// path so an authentication timestamp error cannot leave presence broken
	// until the next five-minute full heartbeat.
	requestGeneration := uint64(0)
	var err error
	if expectedGeneration == nil {
		requestGeneration, err = postHeartbeatWithClientTracked(agentPresenceHTTPClient, cfg, "/api/agent/presence", payload, &resp)
	} else {
		requestGeneration = *expectedGeneration
		err = postHeartbeatWithClientIfGeneration(agentPresenceHTTPClient, cfg, "/api/agent/presence", payload, &resp, *expectedGeneration)
	}
	if err != nil {
		var statusErr agentHTTPStatusError
		if errors.As(err, &statusErr) && (statusErr.StatusCode == http.StatusBadRequest ||
			statusErr.StatusCode == http.StatusNotFound ||
			statusErr.StatusCode == http.StatusMethodNotAllowed) {
			agentPresenceSupported.Store(false)
			wakeHeartbeat()
			return 0, requestGeneration, nil
		}
		return 0, requestGeneration, err
	}
	if !resp.Presence || !resp.PresenceSupported {
		// A panel older than the presence capability may return a normal
		// heartbeat response. Never discard actions from that response; stop
		// sending presence and let the legacy full-heartbeat path take over.
		agentPresenceSupported.Store(false)
		wakeHeartbeat()
		return 0, requestGeneration, nil
	}
	agentPresenceSupported.Store(true)
	presenceNetworkMetricsRequested.Store(resp.RefreshMetrics)
	requestMetricsHeartbeat(resp.RefreshMetrics, time.Now())
	return resp.NextPresenceInterval, requestGeneration, nil
}

func tcpingDueInterval(ruleCount int, linkProbeCount int) time.Duration {
	workCount := ruleCount + linkProbeCount
	interval := time.Minute
	switch {
	case workCount >= 500:
		interval = 15 * time.Second
	case workCount >= 200:
		interval = 20 * time.Second
	case workCount >= 100:
		interval = 30 * time.Second
	}
	return interval
}
