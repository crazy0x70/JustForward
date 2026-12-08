package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	rustDataplaneRPCTimeout    = 5 * time.Second
	rustDataplaneMaxLineBytes  = 4 * 1024 * 1024
	defaultRustDataplaneBinary = "/usr/local/bin/justforward-dataplane"
)

type rustDataplaneCommand struct {
	Op     string      `json:"op"`
	ID     uint64      `json:"id,omitempty"`
	Guards []guardRule `json:"guards,omitempty"`
}

type rustDataplaneGuardStat struct {
	RuleID   int    `json:"ruleId"`
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
	TCPReady bool   `json:"tcpReady"`
	UDPReady bool   `json:"udpReady"`
	In       uint64 `json:"in"`
	Out      uint64 `json:"out"`
	Conns    uint64 `json:"conns"`
	Epoch    string `json:"epoch"`
}

type rustDataplaneMessage struct {
	Type         string                   `json:"type"`
	ID           uint64                   `json:"id"`
	OK           bool                     `json:"ok"`
	Error        string                   `json:"error"`
	ActiveGuards []string                 `json:"activeGuards"`
	Guards       []rustDataplaneGuardStat `json:"guards"`
	RuleID       int                      `json:"ruleId"`
	TunnelID     int                      `json:"tunnelId"`
	ListenPort   int                      `json:"listenPort"`
	Protocol     string                   `json:"protocol"`
}

type rustDataplaneClient struct {
	mu           sync.Mutex
	enabled      atomic.Bool
	binaryPath   string
	cmd          *exec.Cmd
	stdin        io.WriteCloser
	rpcMu        sync.Mutex
	nextID       atomic.Uint64
	pendingMu    sync.Mutex
	pending      map[uint64]chan rustDataplaneMessage
	activeRules  map[string]guardRule
	lastCfg      Config
	lastDesired  []guardRule
	stopping     bool
	processAlive atomic.Bool
}

var rustDataplane = &rustDataplaneClient{
	pending:     map[uint64]chan rustDataplaneMessage{},
	activeRules: map[string]guardRule{},
}

func resolveRustDataplaneBinary() string {
	raw := strings.TrimSpace(os.Getenv("JUSTFORWARD_DATAPLANE_BIN"))
	switch strings.ToLower(raw) {
	case "off", "0", "false", "disabled", "go":
		return ""
	}
	if raw != "" {
		if isExecutableFile(raw) {
			return raw
		}
		return ""
	}
	candidates := make([]string, 0, 2)
	if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), "justforward-dataplane"))
	}
	candidates = append(candidates, defaultRustDataplaneBinary)
	for _, candidate := range candidates {
		if isExecutableFile(candidate) {
			return candidate
		}
	}
	return ""
}

func guardRulesEqualFull(a, b guardRule) bool {
	return guardRoutingSignature(a) == guardRoutingSignature(b) &&
		normalizeProtocolGuardRateLimit(a.LimitIn) == normalizeProtocolGuardRateLimit(b.LimitIn) &&
		normalizeProtocolGuardRateLimit(a.LimitOut) == normalizeProtocolGuardRateLimit(b.LimitOut) &&
		normalizeProtocolGuardRateLimitScope(a.RateLimitScope, a.RuleID, a.ListenPort) ==
			normalizeProtocolGuardRateLimitScope(b.RateLimitScope, b.RuleID, b.ListenPort)
}

func enableRustDataplaneIfAvailable() bool {
	bin := resolveRustDataplaneBinary()
	if bin == "" {
		return false
	}
	rustDataplane.mu.Lock()
	rustDataplane.binaryPath = bin
	rustDataplane.stopping = false
	rustDataplane.mu.Unlock()
	rustDataplane.enabled.Store(true)
	logf("rust dataplane enabled binary=%s", bin)
	return true
}

func stopRustDataplane() {
	rustDataplane.stop()
}

func (c *rustDataplaneClient) isEnabled() bool {
	return c != nil && c.enabled.Load()
}

func (c *rustDataplaneClient) ensureStartedLocked() error {
	if c.stopping || agentShuttingDown.Load() {
		return errors.New("dataplane shutting down")
	}
	if c.cmd != nil && c.processAlive.Load() {
		return nil
	}
	bin := c.binaryPath
	if bin == "" {
		bin = resolveRustDataplaneBinary()
		c.binaryPath = bin
	}
	if bin == "" {
		return errors.New("rust dataplane binary unavailable")
	}
	cmd := exec.Command(bin, "--stdio")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return err
	}
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return err
	}
	c.cmd = cmd
	c.stdin = stdin
	c.processAlive.Store(true)
	go c.readLoop(cmd, stdout)
	return nil
}

func (c *rustDataplaneClient) readLoop(cmd *exec.Cmd, stdout io.Reader) {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 0, 64*1024), rustDataplaneMaxLineBytes)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var msg rustDataplaneMessage
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			continue
		}
		switch msg.Type {
		case "blocked":
			c.mu.Lock()
			cfg := c.lastCfg
			rule, ok := c.activeRules[guardID(guardRule{RuleID: msg.RuleID, ListenPort: msg.ListenPort})]
			c.mu.Unlock()
			if !ok {
				rule = guardRule{RuleID: msg.RuleID, TunnelID: msg.TunnelID, ListenPort: msg.ListenPort}
			}
			enqueueProtocolBlockReport(cfg, rule, msg.Protocol)
		case "ack", "stats":
			c.pendingMu.Lock()
			ch := c.pending[msg.ID]
			delete(c.pending, msg.ID)
			c.pendingMu.Unlock()
			if ch != nil {
				select {
				case ch <- msg:
				default:
				}
			}
		}
	}
	_ = cmd.Wait()

	var fallbackCfg Config
	var fallbackRules []guardRule
	needFallback := false

	c.mu.Lock()
	if c.cmd == cmd {
		c.cmd = nil
		c.stdin = nil
		c.processAlive.Store(false)
		wasActive := len(c.activeRules) > 0
		c.activeRules = map[string]guardRule{}
		if !c.stopping && !agentShuttingDown.Load() && wasActive && c.enabled.Load() {
			fallbackCfg = c.lastCfg
			fallbackRules = append([]guardRule(nil), c.lastDesired...)
			needFallback = true
			// Temporarily fall back to Go until next explicit enable/restart.
			c.enabled.Store(false)
		}
	}
	c.mu.Unlock()

	c.pendingMu.Lock()
	for id, ch := range c.pending {
		close(ch)
		delete(c.pending, id)
	}
	c.pendingMu.Unlock()

	if needFallback {
		logf("rust dataplane exited unexpectedly; falling back to built-in Go protocol guard for %d rule(s)", len(fallbackRules))
		go syncProtocolGuards(fallbackCfg, fallbackRules)
	}
}

func (c *rustDataplaneClient) call(cmd rustDataplaneCommand) (rustDataplaneMessage, error) {
	c.rpcMu.Lock()
	defer c.rpcMu.Unlock()

	c.mu.Lock()
	if err := c.ensureStartedLocked(); err != nil {
		c.mu.Unlock()
		return rustDataplaneMessage{}, err
	}
	stdin := c.stdin
	c.mu.Unlock()

	id := c.nextID.Add(1)
	cmd.ID = id
	payload, err := json.Marshal(cmd)
	if err != nil {
		return rustDataplaneMessage{}, err
	}
	payload = append(payload, '\n')

	ch := make(chan rustDataplaneMessage, 1)
	c.pendingMu.Lock()
	c.pending[id] = ch
	c.pendingMu.Unlock()

	if _, err := stdin.Write(payload); err != nil {
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return rustDataplaneMessage{}, err
	}

	timer := time.NewTimer(rustDataplaneRPCTimeout)
	defer timer.Stop()
	select {
	case msg, ok := <-ch:
		if !ok {
			return rustDataplaneMessage{}, errors.New("rust dataplane pipe closed")
		}
		return msg, nil
	case <-timer.C:
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return rustDataplaneMessage{}, fmt.Errorf("rust dataplane %s timed out", cmd.Op)
	}
}

func (c *rustDataplaneClient) syncGuards(cfg Config, readyRules []guardRule, allDesired []guardRule) ([]guardRule, error) {
	if !c.isEnabled() {
		return nil, errors.New("rust dataplane disabled")
	}
	protocolGuardMu.Lock()
	guardsClosed := protocolGuardsClosed
	protocolGuardMu.Unlock()
	if guardsClosed || agentShuttingDown.Load() {
		return nil, errors.New("protocol guards closed")
	}
	c.mu.Lock()
	c.lastCfg = cfg
	c.lastDesired = append([]guardRule(nil), allDesired...)
	prevSnapshot := make(map[string]guardRule, len(c.activeRules))
	for id, rule := range c.activeRules {
		prevSnapshot[id] = rule
	}
	c.mu.Unlock()

	// Do not spawn the sidecar when there are zero guard rules and no running sidecar.
	if len(readyRules) == 0 && !c.processAlive.Load() {
		c.mu.Lock()
		prev := c.activeRules
		c.activeRules = map[string]guardRule{}
		c.mu.Unlock()
		var stopped []guardRule
		for _, rule := range prev {
			stopped = append(stopped, rule)
		}
		return stopped, nil
	}

	// Free any existing in-process Go guards before Rust binds the ports.
	protocolGuardMu.Lock()
	goIDs := make([]string, 0, len(protocolGuards))
	for id := range protocolGuards {
		goIDs = append(goIDs, id)
	}
	protocolGuardMu.Unlock()
	for _, id := range goIDs {
		stopProtocolGuard(id)
	}

	// Steady-state fast path: skip port scans and stdio IPC when the running
	// Rust dataplane already serves the exact same guard rule set.
	if c.processAlive.Load() && len(goIDs) == 0 && len(readyRules) == len(prevSnapshot) {
		unchanged := true
		seen := make(map[string]struct{}, len(readyRules))
		for _, rule := range readyRules {
			id := guardID(rule)
			if _, dup := seen[id]; dup {
				unchanged = false
				break
			}
			seen[id] = struct{}{}
			prevRule, ok := prevSnapshot[id]
			if !ok || !guardRulesEqualFull(prevRule, rule) {
				unchanged = false
				break
			}
		}
		if unchanged {
			return nil, nil
		}
	}

	for _, rule := range readyRules {
		if prevRule, ok := prevSnapshot[guardID(rule)]; ok && guardRoutingSignature(prevRule) == guardRoutingSignature(rule) {
			continue
		}
		prepareProtocolGuardPort(rule)
	}

	resp, err := c.call(rustDataplaneCommand{Op: "apply", Guards: readyRules})
	if err != nil {
		return nil, err
	}
	activeSet := make(map[string]bool, len(resp.ActiveGuards))
	for _, id := range resp.ActiveGuards {
		activeSet[id] = true
	}
	nextActive := make(map[string]guardRule, len(readyRules))
	for _, rule := range readyRules {
		id := guardID(rule)
		if activeSet[id] {
			nextActive[id] = rule
		}
	}
	c.mu.Lock()
	prevActive := c.activeRules
	c.activeRules = nextActive
	c.mu.Unlock()
	var stopped []guardRule
	for id, oldRule := range prevActive {
		nextRule, stillActive := nextActive[id]
		if !stillActive || oldRule.BackendPort != nextRule.BackendPort ||
			!strings.EqualFold(strings.TrimSpace(oldRule.BackendForwardType), strings.TrimSpace(nextRule.BackendForwardType)) {
			stopped = append(stopped, oldRule)
		}
	}
	if !resp.OK && resp.Error != "" {
		logf("rust dataplane partial apply warning: %s", resp.Error)
	}
	return stopped, nil
}

func (c *rustDataplaneClient) disableAndFallback() {
	c.stop()
	c.mu.Lock()
	c.stopping = false
	c.mu.Unlock()
}

func (c *rustDataplaneClient) stopGuardsMatching(match func(rule guardRule) bool) []guardRule {
	if !c.isEnabled() || !c.processAlive.Load() {
		return nil
	}
	c.mu.Lock()
	var kept []guardRule
	var stopped []guardRule
	for _, rule := range c.activeRules {
		if match(rule) {
			stopped = append(stopped, rule)
		} else {
			kept = append(kept, rule)
		}
	}
	cfg := c.lastCfg
	c.mu.Unlock()
	if len(stopped) == 0 {
		return nil
	}
	if _, err := c.syncGuards(cfg, kept, kept); err != nil {
		logf("rust dataplane stop matching guards failed: %v", err)
	}
	return stopped
}

func (c *rustDataplaneClient) isRuleReady(state localRuleState, readiness *localRuntimeReadiness) (bool, bool) {
	if !c.isEnabled() || !c.processAlive.Load() {
		return false, false
	}
	port := atoi(state.Port)
	if state.RuleID <= 0 || port <= 0 {
		return false, false
	}
	id := guardID(guardRule{RuleID: state.RuleID, ListenPort: port})
	c.mu.Lock()
	rule, ok := c.activeRules[id]
	c.mu.Unlock()
	if !ok {
		return false, false
	}
	expected := guardRule{Protocol: state.Protocol}
	if guardTCPEnabled(expected) && !guardTCPEnabled(rule) {
		return true, false
	}
	if guardUDPEnabled(expected) && !guardUDPEnabled(rule) {
		return true, false
	}
	return true, protocolGuardBackendReady(rule, readiness)
}

func (c *rustDataplaneClient) activeGuardRules() []guardRule {
	if !c.isEnabled() || !c.processAlive.Load() {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]guardRule, 0, len(c.activeRules))
	for _, rule := range c.activeRules {
		out = append(out, rule)
	}
	return out
}

func (c *rustDataplaneClient) trafficSnapshot(states []localRuleState) map[string]nativeTrafficSample {
	if !c.isEnabled() || !c.processAlive.Load() {
		return nil
	}
	hasGuard := false
	for _, state := range states {
		if strings.ToLower(strings.TrimSpace(state.ForwardType)) == "guard" {
			hasGuard = true
			break
		}
	}
	if !hasGuard {
		return nil
	}
	resp, err := c.call(rustDataplaneCommand{Op: "snapshot"})
	if err != nil || len(resp.Guards) == 0 {
		return nil
	}
	byID := make(map[string]rustDataplaneGuardStat, len(resp.Guards))
	for _, g := range resp.Guards {
		byID[guardID(guardRule{RuleID: g.RuleID, ListenPort: g.Port})] = g
	}
	out := make(map[string]nativeTrafficSample, len(resp.Guards))
	for _, state := range states {
		if strings.ToLower(strings.TrimSpace(state.ForwardType)) != "guard" {
			continue
		}
		stat, ok := byID[guardID(guardRule{RuleID: state.RuleID, ListenPort: parseStatePort(state.Port)})]
		if !ok || stat.Epoch == "" || normalizeRuntimeProtocol(stat.Protocol) != normalizeRuntimeProtocol(state.Protocol) {
			continue
		}
		out[state.Port] = nativeTrafficSample{
			counters: trafficCounters{In: stat.In, Out: stat.Out, Connections: stat.Conns},
			epoch:    stat.Epoch,
			source:   trafficSourceGuardNative,
		}
	}
	return out
}

func (c *rustDataplaneClient) stop() {
	c.rpcMu.Lock()
	c.mu.Lock()
	c.stopping = true
	c.enabled.Store(false)
	cmd := c.cmd
	stdin := c.stdin
	c.activeRules = map[string]guardRule{}
	c.mu.Unlock()
	if cmd != nil && stdin != nil {
		_, _ = stdin.Write([]byte("{\"op\":\"shutdown\",\"id\":0}\n"))
		_ = stdin.Close()
	}
	c.rpcMu.Unlock()
	if cmd != nil && stdin != nil {
		for i := 0; i < 20 && c.processAlive.Load(); i++ {
			time.Sleep(25 * time.Millisecond)
		}
		if c.processAlive.Load() && cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
	}
}
