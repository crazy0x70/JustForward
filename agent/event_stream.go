package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"
)

func prepareAgentEventStreamRetry(cfg Config, err error) bool {
	if agentRequestResponseAuthenticated(err) {
		return false
	}
	attempt, hasAttempt := agentRequestAttemptFromError(err)
	if agentRequestAuthRejected(err) && hasAttempt && attempt.auth.version == "v2" {
		return true
	}
	if !isClockSyncCandidateError(err) {
		return false
	}
	if hasAttempt {
		if attempt.auth.version == "v2" {
			return false
		}
		if !attempt.auth.challengeKnownAtStart && agentAuthChallengeV2Known(currentPanelURL(cfg)) {
			return true
		}
	}
	return false
}

func agentEventStream(cfg Config) {
	delay := agentEventStreamReconnectMinDelay
	for {
		if agentSuperseded.Load() {
			return
		}
		startedAt := time.Now()
		if err := runAgentEventStream(cfg); err != nil {
			logAgentCommError("event-stream", err)
			challengeAuthKnown := prepareAgentEventStreamRetry(cfg, err)
			if challengeAuthKnown {
				delay = agentEventStreamReconnectMinDelay
			}
			time.Sleep(delay)
			if challengeAuthKnown {
				continue
			}
			if time.Since(startedAt) >= agentEventStreamStableResetInterval {
				delay = agentEventStreamReconnectMinDelay
			} else {
				delay *= 2
				if delay > agentEventStreamReconnectMaxDelay {
					delay = agentEventStreamReconnectMaxDelay
				}
			}
			continue
		}
		delay = agentEventStreamReconnectMinDelay
	}
}

func runAgentEventStream(cfg Config) error {
	if err := ensureAgentInstallationRegistered(cfg); err != nil {
		return err
	}
	if agentSuperseded.Load() {
		return nil
	}
	env, err := encrypt(map[string]any{"agentVersion": Version, "installationId": currentAgentInstallationID()}, cfg.Token)
	if err != nil {
		return err
	}
	query, _ := json.Marshal(env)
	streamContext, panelURL, releaseStream := newPanelURLStreamContext(cfg)
	defer releaseStream()
	req, err := http.NewRequestWithContext(streamContext, "GET", panelURL+"/api/stream?e="+url.QueryEscape(string(query)), nil)
	if err != nil {
		return err
	}
	auth, err := newAgentRequestAuthWithBodies(
		req.Context(), agentEventHTTPClient, panelURL, cfg.Token, req.Method, req.URL.Path, nil, query,
	)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("Authorization", "Bearer "+auth.proof)

	resp, err := agentEventHTTPClient.Do(req)
	if err != nil {
		return wrapAgentRequestAttemptError(err, auth, "", false)
	}
	defer resp.Body.Close()
	observeAgentAuthCapability(panelURL, resp.Header.Get(agentAuthCapabilityHeader))
	streamWallNow := encryptedResponseWallNow()
	streamMonoNow := encryptedResponseMonotonicNow()
	streamClockOffset, hasStreamClockOffset := parseEncryptedResponseClockOffsetAt(
		resp.Header.Get(encryptedResponseClockHeader),
		streamWallNow,
	)
	streamClockAnchor := encryptedResponseClockAnchor{
		panelTime: streamWallNow.Add(streamClockOffset).Round(0),
		localAt:   streamMonoNow,
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		authResult := resp.Header.Get(agentAuthResultHeader)
		responseAuthenticated := strings.EqualFold(strings.TrimSpace(authResult), agentAuthResultAccepted)
		if auth.version == "v2" && !responseAuthenticated && strings.EqualFold(strings.TrimSpace(authResult), agentAuthResultRejected) {
			invalidateAgentAuthChallenges(panelURL, auth.challengeGeneration)
		}
		return wrapAgentRequestAttemptError(
			fmt.Errorf("event stream status: %s: %s", resp.Status, strings.TrimSpace(string(body))),
			auth,
			authResult,
			responseAuthenticated,
		)
	}
	agentEventStreamConnected.Store(true)
	if shouldLogAgentReport("event-stream-connected", agentHeartbeatSummaryLogInterval) {
		logf("event stream connected")
	}
	defer func() {
		agentEventStreamConnected.Store(false)
	}()
	// A reconnect may have happened after a self-test was queued while the
	// stream was unavailable. Reconcile once so SSE-connected Agents do not
	// wait for the fallback self-test poller.
	wakeHeartbeatFromSSE(true)

	scanner := newAgentEventStreamScanner(resp.Body)
	var inactivityExpired atomic.Bool
	inactivityTimer := time.AfterFunc(agentEventStreamInactivityTimeout, func() {
		inactivityExpired.Store(true)
		_ = resp.Body.Close()
	})
	defer inactivityTimer.Stop()
	var data strings.Builder
	for scanner.Scan() {
		inactivityTimer.Reset(agentEventStreamInactivityTimeout)
		line := scanner.Text()
		if line == "" {
			if data.Len() > 0 {
				var msg agentEventMessage
				serverTimeHeader := ""
				if hasStreamClockOffset && !hasEncryptedResponseClock(panelURL) {
					serverTimeHeader = encryptedResponseClockHeaderFromAnchor(streamClockAnchor, encryptedResponseMonotonicNow())
				}
				if err := decodeEventDataForPanel(data.String(), cfg.Token, panelURL, serverTimeHeader, &msg); err != nil {
					logf("decode agent event: %v", err)
				} else if msg.Type == "agent-upgrade" {
					var up agentUpgrade
					if err := json.Unmarshal(msg.Data, &up); err != nil {
						logf("decode agent upgrade payload: %v", err)
					} else {
						if shouldLogAgentReport("event-stream-upgrade", agentReportLogInterval) {
							logf("event stream upgrade requested target=%s release=%s", compactLogField(up.TargetVersion, 128), compactLogField(up.ReleaseVersion, 128))
						}
						go selfUpgrade(cfg, &up)
					}
				} else if msg.Type == "agent-uninstall" {
					var directive agentUninstallDirective
					if err := json.Unmarshal(msg.Data, &directive); err != nil {
						logf("decode agent-uninstall payload: %v", err)
					} else {
						directive.Requested = true
						handleAgentUninstall(&directive)
						return nil
					}
				} else if msg.Type == "agent-superseded" {
					markAgentSuperseded()
					return nil
				} else if msg.Type == "agent-refresh" {
					var refresh agentRefreshEvent
					if err := json.Unmarshal(msg.Data, &refresh); err != nil {
						logf("decode agent-refresh payload: %v", err)
					}
					if refresh.Urgent && shouldLogAgentReport("event-stream-refresh-urgent", agentReportLogInterval) {
						logf("event stream refresh received urgent=%v reason=%s", refresh.Urgent, compactLogField(refresh.Reason, 160))
					}
					if strings.Contains(strings.ToLower(refresh.Reason), "selftest") {
						go triggerImmediateSelfTestPull(cfg)
					}
					wakeHeartbeatFromSSE(refresh.Urgent)
				} else if msg.Type == "agent-panel-url" {
					var update agentPanelURLUpdate
					if err := json.Unmarshal(msg.Data, &update); err != nil {
						logf("decode agent-panel-url payload: %v", err)
					} else {
						go handlePanelURLUpdateDirective(cfg, update)
					}
				} else if msg.Type == "agent-desired-state" {
					var push agentDesiredStatePush
					if err := json.Unmarshal(msg.Data, &push); err != nil {
						logf("decode agent-desired-state payload: %v", err)
					} else {
						if shouldLogAgentReport("event-stream-desired-state", agentHeartbeatSummaryLogInterval) {
							actionCount := 0
							revision := int64(0)
							if push.DesiredState != nil {
								actionCount = len(push.DesiredState.Actions)
								revision = push.DesiredState.ConfigRevision
							}
							logf("event stream desired state received revision=%d actions=%d runningRules=%d latencyProbes=%d", revision, actionCount, len(push.RunningRules), len(push.RuleLatencyProbes))
						}
						agentDesiredStatePushes.schedule(cfg, push)
					}
				}
			}
			data.Reset()
			continue
		}
		if strings.HasPrefix(line, "data:") {
			if data.Len() > 0 {
				data.WriteByte('\n')
			}
			data.WriteString(strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	if inactivityExpired.Load() {
		return fmt.Errorf("event stream inactive for %s", agentEventStreamInactivityTimeout)
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return io.EOF
}

func newAgentEventStreamScanner(r io.Reader) *bufio.Scanner {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), agentEventStreamMaxTokenBytes)
	return scanner
}

func decodeEventDataForPanel(raw string, token string, panelURL string, serverTimeHeader string, out any) error {
	var env envelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		return err
	}
	plain, err := decryptForPanel(env, token, panelURL, serverTimeHeader)
	if err != nil {
		return err
	}
	return json.Unmarshal(plain, out)
}

// handleAgentDesiredStatePush 处理服务端通过 SSE 推送的 desiredState，
// 立即执行 desired state 对账，无需等待下一个心跳周期。
// 与心跳路径的 syncDesiredState 共享同一幂等性机制（签名 + desired_state_records.json），
// 因此即使心跳和 SSE 推送同时触发也不会重复执行。
func handleAgentDesiredStatePush(cfg Config, push agentDesiredStatePush) {
	if agentSuperseded.Load() {
		return
	}
	if push.DesiredState == nil && push.GuardRules == nil && push.RunningRules == nil && push.RuleLatencyProbes == nil && len(push.StateSignatures) == 0 {
		return
	}
	if push.DesiredState != nil && desiredStateRevisionIsStale(push.DesiredState) {
		if shouldLogAgentReport("desired-state-push-stale-skip", agentReportLogInterval) {
			logf("stale desired state push ignored before applying runtime snapshot revision=%d hash=%s", push.DesiredState.ConfigRevision, compactLogField(push.DesiredState.ConfigHash, 80))
		}
		wakeHeartbeatForStaleDesiredState()
		return
	}
	remapDesiredPushInternalLoopbackPorts(&push)
	// 先应用 running rules，stale-remove 保护依赖这份数据。
	if push.GuardRules != nil || push.RunningRules != nil || push.RuleLatencyProbes != nil || len(push.StateSignatures) > 0 {
		partial := heartbeatResp{
			RunningRules:      push.RunningRules,
			RuleLatencyProbes: push.RuleLatencyProbes,
			GuardRules:        push.GuardRules,
			StateSignatures:   push.StateSignatures,
		}
		state := applyHeartbeatState(partial)
		rememberDesiredRunningRules(state.RunningRules)
	}
	if push.GuardRules != nil {
		stopObsoleteProtocolGuardsBeforeActions(push.GuardRules, desiredStateActions(push.DesiredState))
	}
	done := syncDesiredState(cfg, push.DesiredState)
	// Guards belong to this desired snapshot as much as the backend actions.
	// An upgrade loses their in-process listeners even when persisted backend
	// services survive. Restore them on SSE delivery instead of waiting for a
	// later full heartbeat. An omitted section from an older panel preserves it.
	if push.GuardRules != nil {
		syncProtocolGuardsAfterActions(cfg, push.GuardRules, done)
	}
	// desired state 里可能夹带 apply 动作，这些动作执行完才能准确上报端口 ready，
	// 这里不阻塞等待，让 worker pool 自行处理；后续心跳会确认最终状态。
	// 通知下一次心跳重新采集本地状态（可能由于 worker 还未完成所以暂缓），
	// 同时失效 readiness 缓存，让采集结果反映最新运行时状态。
	requestLocalRuntimeStateUpload()
}
