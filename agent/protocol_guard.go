package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/time/rate"
)

type protocolGuardRateDirection string

const (
	protocolGuardRateIn  protocolGuardRateDirection = "in"
	protocolGuardRateOut protocolGuardRateDirection = "out"
)

type protocolGuardRateKey struct {
	scope     string
	direction protocolGuardRateDirection
}

// protocolGuardSharedRateLimiter is shared by all guards using the same
// scope and direction. rate.Limiter is safe for concurrent use; the mutex
// protects the small amount of configuration metadata used for hot updates.
type protocolGuardSharedRateLimiter struct {
	mu             sync.Mutex
	limiter        *rate.Limiter
	changed        chan struct{}
	bytesPerSecond int64
	burst          int
	refs           int
}

var errProtocolGuardRateLimiterChanged = errors.New("protocol guard rate limiter changed")

func normalizeProtocolGuardRateLimit(value int64) int64 { return max(value, 0) }

func protocolGuardRateBurst(bytesPerSecond int64) int {
	if bytesPerSecond = normalizeProtocolGuardRateLimit(bytesPerSecond); bytesPerSecond <= 0 {
		return protocolGuardRateBurstMin
	}
	return int(min(max(bytesPerSecond/10, protocolGuardRateBurstMin), protocolGuardRateBurstMax))
}

func normalizeProtocolGuardRateLimitScope(scope string, ruleID, listenPort int) string {
	scope = strings.ToLower(strings.TrimSpace(scope))
	if scope != "" {
		return scope
	}
	// Empty scopes must not accidentally pool unrelated rules. Rule IDs are
	// stable across heartbeats and therefore provide a deterministic fallback.
	return fmt.Sprintf("guard:%d:%d", ruleID, listenPort)
}

func (l *protocolGuardSharedRateLimiter) setRate(bytesPerSecond int64) {
	if l == nil {
		return
	}
	bytesPerSecond = normalizeProtocolGuardRateLimit(bytesPerSecond)
	burst := protocolGuardRateBurst(bytesPerSecond)
	l.mu.Lock()
	if l.bytesPerSecond == bytesPerSecond && l.burst == burst {
		l.mu.Unlock()
		return
	}
	now := time.Now()
	// SetBurstAt before SetLimitAt preserves accumulated tokens as much as
	// possible when a user changes the value while traffic is flowing.
	l.limiter.SetBurstAt(now, burst)
	l.limiter.SetLimitAt(now, rate.Limit(bytesPerSecond))
	l.bytesPerSecond = bytesPerSecond
	l.burst = burst
	oldChanged := l.changed
	l.changed = make(chan struct{})
	l.mu.Unlock()
	if oldChanged != nil {
		// Cancel reservations made against the previous configuration. Waiters
		// retry against the new rate without tearing down their TCP connection.
		close(oldChanged)
	}
}

func acquireProtocolGuardRateLimiter(scope string, direction protocolGuardRateDirection, bytesPerSecond int64) *protocolGuardSharedRateLimiter {
	bytesPerSecond = normalizeProtocolGuardRateLimit(bytesPerSecond)
	if bytesPerSecond <= 0 {
		return nil
	}
	key := protocolGuardRateKey{scope: scope, direction: direction}
	protocolGuardRateMu.Lock()
	defer protocolGuardRateMu.Unlock()
	limiter := protocolGuardRates[key]
	if limiter == nil {
		burst := protocolGuardRateBurst(bytesPerSecond)
		limiter = &protocolGuardSharedRateLimiter{
			limiter:        rate.NewLimiter(rate.Limit(bytesPerSecond), burst),
			changed:        make(chan struct{}),
			bytesPerSecond: bytesPerSecond,
			burst:          burst,
		}
		protocolGuardRates[key] = limiter
	} else {
		limiter.setRate(bytesPerSecond)
	}
	limiter.refs++
	return limiter
}

func releaseProtocolGuardRateLimiter(scope string, direction protocolGuardRateDirection, limiter *protocolGuardSharedRateLimiter) {
	if limiter == nil {
		return
	}
	key := protocolGuardRateKey{scope: scope, direction: direction}
	protocolGuardRateMu.Lock()
	current := protocolGuardRates[key]
	if current != limiter {
		protocolGuardRateMu.Unlock()
		return
	}
	if limiter.refs > 0 {
		limiter.refs--
	}
	if limiter.refs == 0 {
		delete(protocolGuardRates, key)
	}
	shouldCancel := limiter.refs == 0
	protocolGuardRateMu.Unlock()
	if shouldCancel {
		limiter.cancelWaiters()
	}
}

func (l *protocolGuardSharedRateLimiter) cancelWaiters() {
	if l == nil {
		return
	}
	l.mu.Lock()
	changed := l.changed
	l.changed = nil
	l.mu.Unlock()
	if changed != nil {
		close(changed)
	}
}

func (l *protocolGuardSharedRateLimiter) wait(ctx context.Context, guardChanged <-chan struct{}, bytes int) error {
	if l == nil || bytes <= 0 {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	for bytes > 0 {
		n := min(bytes, protocolGuardRateWaitChunk)
		for {
			l.mu.Lock()
			limiter, limiterChanged := l.limiter, l.changed
			l.mu.Unlock()
			if limiter == nil || limiterChanged == nil {
				return errProtocolGuardRateLimiterChanged
			}
			now := time.Now()
			reservation := limiter.ReserveN(now, n)
			if !reservation.OK() {
				return fmt.Errorf("protocol guard rate reservation exceeds burst: bytes=%d", n)
			}
			delay := reservation.DelayFrom(now)
			if delay <= 0 {
				break
			}
			readyAt := now.Add(delay)
			timer := time.NewTimer(delay)
			select {
			case <-timer.C:
			case <-ctx.Done():
				stopProtocolGuardRateTimer(timer)
				reservation.CancelAt(time.Now())
				return ctx.Err()
			case <-guardChanged:
				stopProtocolGuardRateTimer(timer)
				if now = time.Now(); now.Before(readyAt) {
					reservation.CancelAt(now)
					return errProtocolGuardRateLimiterChanged
				}
			case <-limiterChanged:
				stopProtocolGuardRateTimer(timer)
				if now = time.Now(); now.Before(readyAt) {
					reservation.CancelAt(now)
					continue
				}
			}
			break
		}
		bytes -= n
	}
	return nil
}

func stopProtocolGuardRateTimer(timer *time.Timer) {
	if timer == nil || timer.Stop() {
		return
	}
	select {
	case <-timer.C:
	default:
	}
}

type protocolGuardServer struct {
	rule           guardRule
	tcpLn          net.Listener
	udpConn        net.PacketConn
	done           chan struct{}
	doneOnce       sync.Once
	ctx            context.Context
	cancel         context.CancelFunc
	udpDialContext func(ctx context.Context, network, address string) (net.Conn, error)
	rateMu         sync.RWMutex
	rateScope      string
	rateIn         *protocolGuardSharedRateLimiter
	rateOut        *protocolGuardSharedRateLimiter
	rateChanged    chan struct{}
	closed         bool
	trafficIn      atomic.Uint64
	trafficOut     atomic.Uint64
	trafficConns   atomic.Uint64
	trafficEpoch   string
}

func newProtocolGuardServer(rule guardRule) *protocolGuardServer {
	ctx, cancel := context.WithCancel(context.Background())
	server := &protocolGuardServer{
		rule:   rule,
		done:   make(chan struct{}),
		ctx:    ctx,
		cancel: cancel,
	}
	epoch := sha256.Sum256([]byte(newTrafficReportID()))
	server.trafficEpoch = hex.EncodeToString(epoch[:])
	server.updateRateLimits(rule)
	return server
}

func (s *protocolGuardServer) updateRateLimits(rule guardRule) {
	if s == nil {
		return
	}
	scope := normalizeProtocolGuardRateLimitScope(rule.RateLimitScope, rule.RuleID, rule.ListenPort)
	limitIn := normalizeProtocolGuardRateLimit(rule.LimitIn)
	limitOut := normalizeProtocolGuardRateLimit(rule.LimitOut)
	in := acquireProtocolGuardRateLimiter(scope, protocolGuardRateIn, limitIn)
	out := acquireProtocolGuardRateLimiter(scope, protocolGuardRateOut, limitOut)
	s.rateMu.Lock()
	if s.closed {
		s.rateMu.Unlock()
		releaseProtocolGuardRateLimiter(scope, protocolGuardRateIn, in)
		releaseProtocolGuardRateLimiter(scope, protocolGuardRateOut, out)
		return
	}
	oldScope, oldIn, oldOut := s.rateScope, s.rateIn, s.rateOut
	changed := oldScope != scope || oldIn != in || oldOut != out
	var oldRateChanged chan struct{}
	if changed {
		oldRateChanged = s.rateChanged
		s.rateChanged = make(chan struct{})
	}
	s.rateScope, s.rateIn, s.rateOut = scope, in, out
	s.rateMu.Unlock()
	if oldRateChanged != nil {
		close(oldRateChanged)
	}
	if oldIn != nil {
		releaseProtocolGuardRateLimiter(oldScope, protocolGuardRateIn, oldIn)
	}
	if oldOut != nil {
		releaseProtocolGuardRateLimiter(oldScope, protocolGuardRateOut, oldOut)
	}
}

func (s *protocolGuardServer) rateLimiter(direction protocolGuardRateDirection) *protocolGuardSharedRateLimiter {
	l, _ := s.rateWaitState(direction)
	return l
}

func (s *protocolGuardServer) rateWaitState(direction protocolGuardRateDirection) (*protocolGuardSharedRateLimiter, <-chan struct{}) {
	if s == nil {
		return nil, nil
	}
	s.rateMu.RLock()
	defer s.rateMu.RUnlock()
	if direction == protocolGuardRateOut {
		return s.rateOut, s.rateChanged
	}
	return s.rateIn, s.rateChanged
}

func (s *protocolGuardServer) waitRate(ctx context.Context, direction protocolGuardRateDirection, bytes int) error {
	if s == nil || bytes <= 0 {
		return nil
	}
	if ctx == nil {
		ctx = s.ctx
	}
	if ctx == nil {
		ctx = context.Background()
	}
	for bytes > 0 {
		n := min(bytes, protocolGuardRateWaitChunk)
		for {
			if s.ctx != nil && s.ctx.Err() != nil {
				return s.ctx.Err()
			}
			limiter, rateChanged := s.rateWaitState(direction)
			if limiter == nil {
				return nil
			}
			err := limiter.wait(ctx, rateChanged, n)
			if err == nil {
				break
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if s.ctx != nil && s.ctx.Err() != nil {
				return s.ctx.Err()
			}
			if errors.Is(err, errProtocolGuardRateLimiterChanged) {
				continue
			}
			return err
		}
		bytes -= n
	}
	return nil
}

type protocolGuardInspection struct {
	mu                   sync.Mutex
	policy               protocolPolicy
	clientSample         []byte
	serverSample         []byte
	socksVersion         byte
	socks5Methods        map[byte]bool
	socksCandidate       atomic.Bool
	clientDoneFast       atomic.Bool
	clientInspectionDone bool
	blocked              bool
}

func newProtocolGuardInspection(policy protocolPolicy) *protocolGuardInspection {
	insp := &protocolGuardInspection{policy: policy}
	if !policy.enabled() {
		insp.clientInspectionDone = true
		insp.clientDoneFast.Store(true)
	}
	return insp
}

func (i *protocolGuardInspection) canPromoteClientFastpath() bool {
	return i == nil || !i.policy.enabled() || i.clientDoneFast.Load()
}

func (i *protocolGuardInspection) canPromoteServerFastpath() bool {
	return i == nil || !i.policy.BlockSocks || (i.clientDoneFast.Load() && !i.socksCandidate.Load())
}

func (i *protocolGuardInspection) markBlockedLocked() {
	i.blocked, i.clientInspectionDone = true, true
	i.clientDoneFast.Store(true)
	i.socksCandidate.Store(false)
}

func (i *protocolGuardInspection) resetSocksLocked() {
	i.socksVersion, i.socks5Methods, i.serverSample = 0, nil, nil
	i.socksCandidate.Store(false)
}

func (i *protocolGuardInspection) inspectClient(chunk []byte) (string, bool) {
	if i == nil || len(chunk) == 0 || !i.policy.enabled() || i.clientDoneFast.Load() {
		return "", false
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.blocked || i.clientInspectionDone {
		return "", false
	}
	if rem := protocolGuardSampleMaxBytes - len(i.clientSample); rem > 0 {
		i.clientSample = append(i.clientSample, chunk[:min(rem, len(chunk))]...)
	}
	if i.policy.BlockHTTP && detectHTTPProtocol(i.clientSample) {
		i.markBlockedLocked()
		return "http", true
	}
	if i.policy.BlockTLS && detectTLSProtocol(i.clientSample) {
		i.markBlockedLocked()
		return "tls", true
	}
	finishIfFull := func() {
		if len(i.clientSample) >= protocolGuardSampleMaxBytes {
			i.clientInspectionDone = true
			i.clientDoneFast.Store(true)
		}
	}
	if !i.policy.BlockSocks {
		finishIfFull()
		return "", false
	}
	version, methods, ok := detectSocksClientHandshake(i.clientSample)
	if !ok {
		i.resetSocksLocked()
		finishIfFull()
		return "", false
	}
	i.socksVersion, i.socks5Methods, i.serverSample = version, methods, nil
	i.socksCandidate.Store(true)
	return "", false
}

func (i *protocolGuardInspection) inspectServer(chunk []byte) (string, bool) {
	if i == nil || len(chunk) == 0 || !i.socksCandidate.Load() {
		return "", false
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.blocked || i.socksVersion == 0 {
		return "", false
	}
	if rem := 16 - len(i.serverSample); rem > 0 {
		i.serverSample = append(i.serverSample, chunk[:min(rem, len(chunk))]...)
	}
	switch i.socksVersion {
	case 0x05:
		if len(i.serverSample) < 2 {
			return "", false
		}
		if method := i.serverSample[1]; i.serverSample[0] == 0x05 && (method == 0xff || i.socks5Methods[method]) {
			i.markBlockedLocked()
			return "socks", true
		}
	case 0x04:
		if len(i.serverSample) < 8 {
			return "", false
		}
		if status := i.serverSample[1]; (i.serverSample[0] == 0x00 || i.serverSample[0] == 0x04) && status >= 0x5a && status <= 0x5d {
			i.markBlockedLocked()
			return "socks", true
		}
	}
	i.resetSocksLocked()
	return "", false
}

func guardID(rule guardRule) string {
	return strconv.Itoa(rule.RuleID) + ":" + strconv.Itoa(rule.ListenPort)
}

func guardRoutingSignature(rule guardRule) string {
	return strings.Join([]string{
		strconv.Itoa(rule.RuleID),
		strconv.Itoa(rule.TunnelID),
		strconv.Itoa(rule.ListenPort),
		protocolGuardBindAddress(rule),
		rule.TargetIP,
		strconv.Itoa(rule.TargetPort),
		strconv.Itoa(rule.BackendPort),
		strings.TrimSpace(rule.BackendForwardType),
		normalizeRuntimeProtocol(rule.Protocol),
		strconv.FormatBool(rule.Policy.BlockHTTP),
		strconv.FormatBool(rule.Policy.BlockSocks),
		strconv.FormatBool(rule.Policy.BlockTLS),
		strconv.FormatBool(rule.ProxyProtocolReceive),
		strconv.FormatBool(rule.ProxyProtocolSend),
		strconv.Itoa(normalizeProxyProtocolVersion(rule.ProxyProtocolVersion)),
	}, "|")
}

func protocolGuardBindAddress(rule guardRule) string {
	return strings.Trim(strings.TrimSpace(rule.BindAddress), "[]")
}

func protocolGuardListenAddress(rule guardRule) string {
	return net.JoinHostPort(protocolGuardBindAddress(rule), strconv.Itoa(rule.ListenPort))
}

func protocolGuardBackendReady(rule guardRule, readiness *localRuntimeReadiness) bool {
	if rule.BackendPort <= 0 {
		return true
	}
	if readiness == nil {
		return false
	}
	backendType := strings.TrimSpace(rule.BackendForwardType)
	switch backendType {
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return readiness.gostReadyForPortInScope(
			rule.BackendPort,
			gostRuntimeListenProtocol(backendType, rule.Protocol),
			desiredGostRuntimeScope(backendType),
		)
	case "realm", "socat":
		return runtimeListenPortReady(readiness.listenSnapshot, rule.BackendPort, rule.Protocol, managedRuleListenProcessNeedles(backendType))
	default:
		return runtimeListenPortReady(readiness.listenSnapshot, rule.BackendPort, rule.Protocol, nil)
	}
}

func protocolGuardRuleStateReady(state localRuleState, readiness *localRuntimeReadiness) bool {
	if handled, ready := rustDataplane.isRuleReady(state, readiness); handled {
		return ready
	}
	port := atoi(state.Port)
	if state.RuleID <= 0 || port <= 0 {
		return false
	}
	id := guardID(guardRule{RuleID: state.RuleID, ListenPort: port})
	protocolGuardMu.Lock()
	server := protocolGuards[id]
	protocolGuardMu.Unlock()
	if server == nil {
		return false
	}
	select {
	case <-server.done:
		return false
	default:
	}
	expected := guardRule{Protocol: state.Protocol}
	if guardTCPEnabled(expected) && server.tcpLn == nil {
		return false
	}
	if guardUDPEnabled(expected) && server.udpConn == nil {
		return false
	}
	return protocolGuardBackendReady(server.rule, readiness)
}

// guardSignature is retained for tests and callers that only need the stable
// route identity. Rate configuration is intentionally hot-swappable.
func guardSignature(rule guardRule) string {
	return guardRoutingSignature(rule)
}

func guardTCPEnabled(rule guardRule) bool {
	return normalizeRuntimeProtocol(rule.Protocol) != "udp"
}

func guardUDPEnabled(rule guardRule) bool {
	return normalizeRuntimeProtocol(rule.Protocol) != "tcp"
}

func protocolGuardTargetsOwnListener(rule guardRule) bool {
	if rule.ListenPort <= 0 || rule.TargetPort != rule.ListenPort {
		return false
	}
	host := strings.Trim(strings.TrimSpace(rule.TargetIP), "[]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsUnspecified())
}

type protocolGuardSyncWaiter struct {
	cancel  chan struct{}
	started chan struct{}
	done    chan struct{}
}

func newProtocolGuardSyncWaiter() *protocolGuardSyncWaiter {
	return &protocolGuardSyncWaiter{
		cancel:  make(chan struct{}),
		started: make(chan struct{}),
		done:    make(chan struct{}),
	}
}

var protocolGuardSyncWaiterCurrent = newProtocolGuardSyncWaiter()

// Every reconciliation owns one waiter lifecycle. Replacing it closes the
// previous cancellation channel, so an obsolete generation exits even when
// its action never completes.
func advanceProtocolGuardSyncWaiter() *protocolGuardSyncWaiter {
	next := newProtocolGuardSyncWaiter()
	protocolGuardSyncWaitMu.Lock()
	previous := protocolGuardSyncWaiterCurrent
	protocolGuardSyncWaiterCurrent = next
	protocolGuardSyncWaitMu.Unlock()
	if previous != nil {
		close(previous.cancel)
	}
	return next
}

func syncProtocolGuards(cfg Config, rules []guardRule) {
	protocolGuardSyncGeneration.Add(1)
	waiter := advanceProtocolGuardSyncWaiter()
	close(waiter.started)
	defer close(waiter.done)
	protocolGuardSyncMu.Lock()
	defer protocolGuardSyncMu.Unlock()
	syncProtocolGuardsLocked(cfg, rules)
}

func isValidGuardRule(rule guardRule) bool {
	return rule.RuleID > 0 && rule.ListenPort > 0 && rule.TargetIP != "" && rule.TargetPort > 0
}

func isChannelClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func stopProtocolGuardsMatching(match func(guardRule) bool) []guardRule {
	protocolGuardMu.Lock()
	var ids []string
	for id, srv := range protocolGuards {
		if srv != nil && match(srv.rule) {
			ids = append(ids, id)
		}
	}
	protocolGuardMu.Unlock()
	stopped := make([]guardRule, 0, len(ids))
	for _, id := range ids {
		if rule, ok := stopProtocolGuard(id); ok {
			stopped = append(stopped, rule)
		}
	}
	return stopped
}

func stopProtocolGuardsBlockingPort(port int, protocol string) {
	if port <= 0 {
		return
	}
	match := func(rule guardRule) bool {
		return rule.ListenPort == port && runtimeProtocolsOverlap(rule.Protocol, protocol)
	}
	rustDataplane.stopGuardsMatching(match)
	stopProtocolGuardsMatching(match)
}

func cleanupStoppedGuardBackendRule(stopped guardRule, activeBackends map[string]bool) {
	backendPort, backendType := stopped.BackendPort, strings.ToLower(strings.TrimSpace(stopped.BackendForwardType))
	if backendPort > 0 && backendPort != stopped.ListenPort && (backendType == "realm" || backendType == "socat") &&
		!activeBackends[fmt.Sprintf("%s:%d", backendType, backendPort)] && !hasDesiredRunningRuleOnPort(backendPort) {
		cleanupManagedRuleProtocol(backendType, backendPort, "both")
	}
}

func activeGuardBackends(rules []guardRule) map[string]bool {
	out := map[string]bool{}
	for _, rule := range rules {
		if !isValidGuardRule(rule) || protocolGuardTargetsOwnListener(rule) {
			continue
		}
		if bt := strings.ToLower(strings.TrimSpace(rule.BackendForwardType)); rule.BackendPort > 0 && bt != "" {
			out[fmt.Sprintf("%s:%d", bt, rule.BackendPort)] = true
		}
	}
	return out
}

func stopObsoleteProtocolGuardsBeforeActions(rules []guardRule, actions []action) {
	wanted := map[string]bool{}
	for _, rule := range rules {
		if isValidGuardRule(rule) && !protocolGuardTargetsOwnListener(rule) {
			wanted[guardID(rule)] = true
		}
	}
	activeBackends := activeGuardBackends(rules)
	nonGuardedPortProto := map[int]string{}
	for _, a := range actions {
		if strings.TrimSpace(a.Op) != "apply" || a.SourcePort <= 0 || strings.TrimSpace(a.ForwardType) == "guard" || isGuardedBackendAction(a) {
			continue
		}
		proto := normalizeRuntimeProtocol(a.Protocol)
		if prev, ok := nonGuardedPortProto[a.SourcePort]; ok && prev != proto {
			nonGuardedPortProto[a.SourcePort] = "both"
		} else {
			nonGuardedPortProto[a.SourcePort] = proto
		}
	}
	shouldStop := func(rule guardRule) bool {
		if !wanted[guardID(rule)] {
			return true
		}
		neededProto, ok := nonGuardedPortProto[rule.ListenPort]
		return ok && runtimeProtocolsOverlap(rule.Protocol, neededProto)
	}
	for _, stopped := range append(rustDataplane.stopGuardsMatching(shouldStop), stopProtocolGuardsMatching(shouldStop)...) {
		cleanupStoppedGuardBackendRule(stopped, activeBackends)
	}
}

func syncProtocolGuardsAfterActions(cfg Config, rules []guardRule, completed []<-chan struct{}) *protocolGuardSyncWaiter {
	generation := protocolGuardSyncGeneration.Add(1)
	waiter := advanceProtocolGuardSyncWaiter()
	rules = append([]guardRule(nil), rules...)
	if len(completed) == 0 {
		syncProtocolGuardsForGeneration(cfg, rules, generation)
		close(waiter.started)
		close(waiter.done)
		return waiter
	}
	waits := append([]<-chan struct{}(nil), completed...)
	go func() {
		close(waiter.started)
		defer close(waiter.done)
		for _, done := range waits {
			if done == nil {
				continue
			}
			select {
			case <-done:
			case <-waiter.cancel:
				return
			}
		}
		select {
		case <-waiter.cancel:
			return
		default:
		}
		// Keep the existing route until its backend action completes. The final
		// sync also verifies the new backend listener before switching the Guard.
		syncProtocolGuardsForGeneration(cfg, rules, generation)
	}()
	return waiter
}

func syncProtocolGuardsForGeneration(cfg Config, rules []guardRule, generation uint64) {
	protocolGuardSyncMu.Lock()
	defer protocolGuardSyncMu.Unlock()
	if protocolGuardSyncGeneration.Load() != generation {
		return
	}
	syncProtocolGuardsLocked(cfg, rules)
}

func syncProtocolGuardsLocked(cfg Config, rules []guardRule) {
	activeBackends := activeGuardBackends(rules)
	stopAndCleanup := func(id string) {
		if stopped, ok := stopProtocolGuard(id); ok {
			cleanupStoppedGuardBackendRule(stopped, activeBackends)
		}
	}
	readiness := readLocalRuntimeReadinessCached()
	if rustDataplane.isEnabled() {
		readyRustRules := make([]guardRule, 0, len(rules))
		for _, rule := range rules {
			if isValidGuardRule(rule) && !protocolGuardTargetsOwnListener(rule) && protocolGuardBackendReady(rule, &readiness) {
				readyRustRules = append(readyRustRules, rule)
			}
		}
		if stoppedRules, err := rustDataplane.syncGuards(cfg, readyRustRules, rules); err == nil {
			for _, stopped := range stoppedRules {
				cleanupStoppedGuardBackendRule(stopped, activeBackends)
			}
			reconcileHostFirewallPortsIfChanged()
			return
		} else {
			logf("rust dataplane sync failed (%v); falling back to built-in Go protocol guard", err)
			rustDataplane.disableAndFallback()
		}
	}

	wanted := map[string]string{}
	validRules := make([]guardRule, 0, len(rules))
	for _, rule := range rules {
		if !isValidGuardRule(rule) {
			continue
		}
		if protocolGuardTargetsOwnListener(rule) {
			logRateLimited(fmt.Sprintf("protocol-guard-self-target:%d:%d", rule.RuleID, rule.ListenPort), agentReportLogInterval,
				"protocol guard rejected self target rule=%d listen=:%d target=%s:%d", rule.RuleID, rule.ListenPort, rule.TargetIP, rule.TargetPort)
			continue
		}
		wanted[guardID(rule)] = guardRoutingSignature(rule)
		validRules = append(validRules, rule)
	}

	for _, stopped := range stopProtocolGuardsMatching(func(rule guardRule) bool {
		_, ok := wanted[guardID(rule)]
		return !ok
	}) {
		cleanupStoppedGuardBackendRule(stopped, activeBackends)
	}

	toStart := make([]guardRule, 0, len(validRules))
	for _, rule := range validRules {
		id := guardID(rule)
		protocolGuardMu.Lock()
		existing := protocolGuards[id]
		protocolGuardMu.Unlock()
		if existing != nil && guardRoutingSignature(existing.rule) == wanted[id] {
			existing.updateRateLimits(rule)
			continue
		}
		if !protocolGuardBackendReady(rule, &readiness) {
			if existing != nil {
				backendChanged := existing.rule.BackendPort != rule.BackendPort ||
					!strings.EqualFold(strings.TrimSpace(existing.rule.BackendForwardType), strings.TrimSpace(rule.BackendForwardType))
				if backendChanged || !protocolGuardBackendReady(existing.rule, &readiness) {
					stopAndCleanup(id)
				}
			}
			logRateLimited(fmt.Sprintf("protocol-guard-backend-not-ready:%d:%d", rule.RuleID, rule.ListenPort), agentReportLogInterval,
				"protocol guard backend not ready rule=%d listen=%d backend=%s:%d protocol=%s", rule.RuleID, rule.ListenPort, rule.BackendForwardType, rule.BackendPort, normalizeRuntimeProtocol(rule.Protocol))
			continue
		}
		if existing != nil {
			stopAndCleanup(id)
		}
		toStart = append(toStart, rule)
	}

	if len(toStart) > 0 {
		for _, stopped := range stopProtocolGuardsMatching(func(rule guardRule) bool {
			if sig, ok := wanted[guardID(rule)]; ok && guardRoutingSignature(rule) == sig {
				return false
			}
			for _, next := range toStart {
				if rule.ListenPort == next.ListenPort && runtimeProtocolsOverlap(rule.Protocol, next.Protocol) {
					return true
				}
			}
			return false
		}) {
			cleanupStoppedGuardBackendRule(stopped, activeBackends)
		}
	}

	for _, rule := range toStart {
		startProtocolGuard(cfg, rule)
	}
	reconcileHostFirewallPortsIfChanged()
}

func startProtocolGuard(cfg Config, rule guardRule) {
	if agentShuttingDown.Load() {
		return
	}
	protocolGuardMu.Lock()
	closed := protocolGuardsClosed
	protocolGuardMu.Unlock()
	if closed {
		return
	}
	prepareProtocolGuardPort(rule)
	server := newProtocolGuardServer(rule)
	listenAddress := protocolGuardListenAddress(rule)
	if guardTCPEnabled(rule) {
		ln, err := net.Listen("tcp", listenAddress)
		if err != nil {
			server.close()
			logf("protocol guard tcp listen failed rule=%d port=%d: %v", rule.RuleID, rule.ListenPort, err)
			return
		}
		server.tcpLn = ln
	}
	if guardUDPEnabled(rule) {
		conn, err := listenUDPReplyConn("udp", listenAddress)
		if err != nil {
			server.close()
			logf("protocol guard udp listen failed rule=%d port=%d: %v", rule.RuleID, rule.ListenPort, err)
			return
		}
		server.udpConn = conn
	}
	if server.tcpLn == nil && server.udpConn == nil {
		server.close()
		logf("protocol guard no protocol enabled rule=%d port=%d protocol=%s", rule.RuleID, rule.ListenPort, rule.Protocol)
		return
	}
	protocolGuardMu.Lock()
	if protocolGuardsClosed || agentShuttingDown.Load() {
		protocolGuardMu.Unlock()
		server.close()
		return
	}
	protocolGuards[guardID(rule)] = server
	protocolGuardMu.Unlock()
	if server.tcpLn != nil {
		go server.serveTCP(cfg)
	}
	if server.udpConn != nil {
		go server.serveUDP()
	}
	logf("protocol guard started rule=%d tunnel=%d listen=%s protocol=%s target=%s:%d proxyReceive=%v proxySend=%v proxyVersion=%d", rule.RuleID, rule.TunnelID, listenAddress, normalizeRuntimeProtocol(rule.Protocol), rule.TargetIP, rule.TargetPort, rule.ProxyProtocolReceive, rule.ProxyProtocolSend, normalizeProxyProtocolVersion(rule.ProxyProtocolVersion))
}

func prepareProtocolGuardPort(rule guardRule) {
	if rule.ListenPort <= 0 {
		return
	}
	backendPort := rule.BackendPort
	if backendPort <= 0 {
		backendPort = rule.TargetPort
	}
	if backendPort != rule.ListenPort {
		cleanupGostRuntimeIfPortBusy(rule.ListenPort, rule.Protocol)
	}
	cleanupNonGostBackendsForPort(rule.RuleID, rule.ListenPort, rule.Protocol)
}

func stopProtocolGuard(id string) (guardRule, bool) {
	protocolGuardMu.Lock()
	server := protocolGuards[id]
	if server != nil {
		delete(protocolGuards, id)
	}
	protocolGuardMu.Unlock()
	if server == nil {
		return guardRule{}, false
	}
	stoppedRule := server.rule
	server.close()
	logf("protocol guard stopped rule=%d port=%d", stoppedRule.RuleID, stoppedRule.ListenPort)
	return stoppedRule, true
}

func (s *protocolGuardServer) close() {
	s.doneOnce.Do(func() {
		if s.done != nil {
			close(s.done)
		}
		if s.cancel != nil {
			s.cancel()
		}
		if s.tcpLn != nil {
			_ = s.tcpLn.Close()
		}
		if s.udpConn != nil {
			_ = s.udpConn.Close()
		}
		s.rateMu.Lock()
		scope, in, out := s.rateScope, s.rateIn, s.rateOut
		rateChanged := s.rateChanged
		s.closed = true
		s.rateScope, s.rateIn, s.rateOut = "", nil, nil
		s.rateChanged = nil
		s.rateMu.Unlock()
		if rateChanged != nil {
			close(rateChanged)
		}
		releaseProtocolGuardRateLimiter(scope, protocolGuardRateIn, in)
		releaseProtocolGuardRateLimiter(scope, protocolGuardRateOut, out)
	})
}

const (
	protocolGuardAcceptRetryMinDelay = 5 * time.Millisecond
	protocolGuardAcceptRetryMaxDelay = 1 * time.Second
)

func (s *protocolGuardServer) serveTCP(cfg Config) {
	retryDelay := time.Duration(0)
	for {
		conn, err := s.tcpLn.Accept()
		if err != nil {
			if isChannelClosed(s.done) || errors.Is(err, net.ErrClosed) {
				return
			}
			if retryDelay == 0 {
				retryDelay = protocolGuardAcceptRetryMinDelay
			} else {
				retryDelay = min(retryDelay*2, protocolGuardAcceptRetryMaxDelay)
			}
			logRateLimited(fmt.Sprintf("protocol-guard-tcp-accept:%d", s.rule.RuleID), agentReportLogInterval,
				"protocol guard accept transient error rule=%d (retrying in %v): %v", s.rule.RuleID, retryDelay, err)
			timer := time.NewTimer(retryDelay)
			select {
			case <-s.done:
				stopProtocolGuardRateTimer(timer)
				return
			case <-timer.C:
			}
			continue
		}
		retryDelay = 0
		go s.handleConn(cfg, conn)
	}
}

func (s *protocolGuardServer) handleConn(cfg Config, client net.Conn) {
	s.trafficConns.Add(1)
	baseCtx := s.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	connCtx, cancelConn := context.WithCancel(baseCtx)
	defer cancelConn()
	defer client.Close()
	stopClientClose := context.AfterFunc(connCtx, func() { _ = client.Close() })
	defer stopClientClose()
	proxyInfo := proxyProtocolInfoFromConn(client)
	first := []byte(nil)
	if s.rule.ProxyProtocolReceive {
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		buf := getAgentByteBuffer(4096)
		n, err := client.Read(buf)
		_ = client.SetReadDeadline(time.Time{})
		if n > 0 {
			first = append(first, buf[:n]...)
		}
		putAgentByteBuffer(buf)
		if err != nil && (len(first) == 0 || !errors.Is(err, io.EOF)) {
			return
		}
		parsed, remaining, ok, err := consumeProxyProtocolFromConn(client, first, 5*time.Second)
		if err != nil {
			logf("protocol guard proxy receive failed rule=%d: %v", s.rule.RuleID, err)
			return
		}
		if ok {
			if parsed.SourceIP != "" {
				proxyInfo = parsed
			}
			first = remaining
		}
	}
	inspection := newProtocolGuardInspection(s.rule.Policy)
	if len(first) > 0 {
		if proto, blocked := inspection.inspectClient(first); blocked {
			enqueueProtocolBlockReport(cfg, s.rule, proto)
			return
		}
	}
	dialer := net.Dialer{Timeout: 10 * time.Second}
	target, err := dialer.DialContext(connCtx, "tcp", net.JoinHostPort(s.rule.TargetIP, strconv.Itoa(s.rule.TargetPort)))
	if err != nil {
		if connCtx.Err() == nil {
			logf("protocol guard dial target rule=%d: %v", s.rule.RuleID, err)
		}
		return
	}
	defer target.Close()
	stopTargetClose := context.AfterFunc(connCtx, func() { _ = target.Close() })
	defer stopTargetClose()
	if s.rule.ProxyProtocolSend {
		header := buildProxyProtocol(s.rule.ProxyProtocolVersion, proxyInfo, client.RemoteAddr(), target.LocalAddr(), target.RemoteAddr())
		if len(header) > 0 {
			if _, err := target.Write(header); err != nil {
				return
			}
		}
	}
	if len(first) > 0 {
		if err := s.waitRate(connCtx, protocolGuardRateIn, len(first)); err != nil {
			return
		}
		n, err := target.Write(first)
		s.trafficIn.Add(uint64(n))
		if err != nil {
			return
		}
		first = nil
	}
	errCh := make(chan error, 2)
	go func() { errCh <- s.copyTCPToTargetWithGuard(connCtx, cfg, client, target, first, inspection) }()
	go func() { errCh <- s.copyTCPToClientWithGuard(connCtx, cfg, client, target, inspection) }()
	<-errCh
	// A failure, EOF, or policy block in either direction owns the whole
	// connection. Cancel rate reservations and close both sockets so the other
	// copy goroutine cannot remain blocked in WaitN or network I/O.
	cancelConn()
	_ = client.Close()
	_ = target.Close()
	<-errCh
}

const protocolGuardZeroCopySliceBytes = 4 << 20

// copyTCPZeroCopyFastpath uses bare (*net.TCPConn).ReadFrom(*io.LimitedReader{R: *net.TCPConn})
// so Linux activates kernel splice(2) zero-copy while updating byte counters every <=4 MiB
// and yielding cleanly if a rate limit is dynamically turned on mid-stream.
func (s *protocolGuardServer) copyTCPZeroCopyFastpath(
	ctx context.Context,
	dstTCP *net.TCPConn,
	srcTCP *net.TCPConn,
	counter *atomic.Uint64,
	dir protocolGuardRateDirection,
) (bool, error) {
	for {
		if ctx != nil && ctx.Err() != nil {
			return true, ctx.Err()
		}
		if s.rateLimiter(dir) != nil {
			return false, nil
		}
		n, err := io.Copy(dstTCP, io.LimitReader(srcTCP, protocolGuardZeroCopySliceBytes))
		if n > 0 {
			counter.Add(uint64(n))
		}
		if err != nil {
			return true, err
		}
		if n < protocolGuardZeroCopySliceBytes {
			return true, nil
		}
	}
}

func (s *protocolGuardServer) copyTCPWithGuard(
	ctx context.Context, cfg Config, src, dst net.Conn, initial []byte,
	counter *atomic.Uint64, dir protocolGuardRateDirection,
	canFastpath func() bool, inspect func([]byte) (string, bool),
) error {
	writeChunk := func(chunk []byte) error {
		if len(chunk) == 0 {
			return nil
		}
		if proto, blocked := inspect(chunk); blocked {
			enqueueProtocolBlockReport(cfg, s.rule, proto)
			return fmt.Errorf("protocol blocked: %s", proto)
		}
		if err := s.waitRate(ctx, dir, len(chunk)); err != nil {
			return err
		}
		n, err := dst.Write(chunk)
		counter.Add(uint64(n))
		return err
	}
	if err := writeChunk(initial); err != nil {
		return err
	}
	srcTCP, srcIsTCP := src.(*net.TCPConn)
	dstTCP, dstIsTCP := dst.(*net.TCPConn)
	buf := getAgentByteBuffer(32 * 1024)
	defer putAgentByteBuffer(buf)
	for {
		if srcIsTCP && dstIsTCP && canFastpath() && s.rateLimiter(dir) == nil {
			if done, err := s.copyTCPZeroCopyFastpath(ctx, dstTCP, srcTCP, counter, dir); done {
				return err
			}
		}
		n, err := src.Read(buf)
		if n > 0 {
			if writeErr := writeChunk(buf[:n]); writeErr != nil {
				return writeErr
			}
		}
		if err != nil {
			return err
		}
	}
}

func (s *protocolGuardServer) copyTCPToTargetWithGuard(ctx context.Context, cfg Config, client, target net.Conn, initial []byte, inspection *protocolGuardInspection) error {
	return s.copyTCPWithGuard(ctx, cfg, client, target, initial, &s.trafficIn, protocolGuardRateIn, inspection.canPromoteClientFastpath, inspection.inspectClient)
}

func (s *protocolGuardServer) copyTCPToClientWithGuard(ctx context.Context, cfg Config, client, target net.Conn, inspection *protocolGuardInspection) error {
	return s.copyTCPWithGuard(ctx, cfg, target, client, nil, &s.trafficOut, protocolGuardRateOut, inspection.canPromoteServerFastpath, inspection.inspectServer)
}

type protocolGuardUDPSession struct {
	target net.Conn
	last   time.Time
}

func (s *protocolGuardServer) serveUDP() {
	sessions := map[string]*protocolGuardUDPSession{}
	var sessionMu sync.Mutex
	closeSessions := func() {
		sessionMu.Lock()
		defer sessionMu.Unlock()
		for key, session := range sessions {
			_ = session.target.Close()
			delete(sessions, key)
		}
	}
	cleanupTicker := time.NewTicker(30 * time.Second)
	stopCleanup := make(chan struct{})
	defer func() {
		close(stopCleanup)
		cleanupTicker.Stop()
		closeSessions()
	}()
	go func() {
		for {
			select {
			case <-s.done:
				closeSessions()
				return
			case <-stopCleanup:
				return
			case <-cleanupTicker.C:
				now := time.Now()
				sessionMu.Lock()
				for key, session := range sessions {
					if now.Sub(session.last) <= protocolGuardUDPIdleTimeout {
						continue
					}
					_ = session.target.Close()
					delete(sessions, key)
				}
				sessionMu.Unlock()
			}
		}
	}()

	buf := getAgentByteBuffer(65535)
	defer putAgentByteBuffer(buf)
	for {
		n, clientAddr, err := s.udpConn.ReadFrom(buf)
		if err != nil {
			if isChannelClosed(s.done) || errors.Is(err, net.ErrClosed) {
				return
			}
			logRateLimited(fmt.Sprintf("protocol-guard-udp-read:%d", s.rule.RuleID), agentReportLogInterval,
				"protocol guard udp read transient error rule=%d: %v", s.rule.RuleID, err)
			continue
		}
		if n <= 0 || clientAddr == nil {
			continue
		}
		packet := buf[:n]
		if err := s.waitRate(s.ctx, protocolGuardRateIn, len(packet)); err != nil {
			if isChannelClosed(s.done) {
				return
			}
			continue
		}
		var target, redundantTarget net.Conn
		key := udpReplySessionKey(clientAddr)
		sessionMu.Lock()
		session := sessions[key]
		if session == nil {
			if len(sessions) >= protocolGuardUDPMaxSessions {
				sessionMu.Unlock()
				logRateLimited(fmt.Sprintf("protocol-guard-udp-session-limit:%d", s.rule.RuleID), agentReportLogInterval,
					"protocol guard udp session limit reached rule=%d sessions=%d", s.rule.RuleID, protocolGuardUDPMaxSessions)
				continue
			}
			sessionMu.Unlock()

			dialCtx := s.ctx
			if dialCtx == nil {
				dialCtx = context.Background()
			}
			dialFn := s.udpDialContext
			if dialFn == nil {
				dialFn = (&net.Dialer{Timeout: 10 * time.Second}).DialContext
			}
			dialedTarget, err := dialFn(dialCtx, "udp", net.JoinHostPort(s.rule.TargetIP, strconv.Itoa(s.rule.TargetPort)))
			if err != nil {
				if isChannelClosed(s.done) {
					return
				}
				logRateLimited(fmt.Sprintf("protocol-guard-udp-dial:%d", s.rule.RuleID), agentReportLogInterval,
					"protocol guard udp dial target rule=%d: %v", s.rule.RuleID, err)
				continue
			}

			sessionMu.Lock()
			if isChannelClosed(s.done) {
				sessionMu.Unlock()
				_ = dialedTarget.Close()
				return
			}
			if existing := sessions[key]; existing != nil {
				session, redundantTarget = existing, dialedTarget
			} else if len(sessions) >= protocolGuardUDPMaxSessions {
				sessionMu.Unlock()
				_ = dialedTarget.Close()
				logRateLimited(fmt.Sprintf("protocol-guard-udp-session-limit:%d", s.rule.RuleID), agentReportLogInterval,
					"protocol guard udp session limit reached rule=%d sessions=%d", s.rule.RuleID, protocolGuardUDPMaxSessions)
				continue
			} else {
				session = &protocolGuardUDPSession{target: dialedTarget, last: time.Now()}
				s.trafficConns.Add(1)
				sessions[key] = session
				go s.copyUDPToClient(key, clientAddr, dialedTarget, sessions, &sessionMu)
			}
		}
		session.last, target = time.Now(), session.target
		sessionMu.Unlock()
		if redundantTarget != nil {
			_ = redundantTarget.Close()
		}
		written, err := target.Write(packet)
		s.trafficIn.Add(uint64(written))
		if err != nil {
			sessionMu.Lock()
			if sessions[key] == session {
				delete(sessions, key)
			}
			sessionMu.Unlock()
			_ = target.Close()
			logRateLimited(fmt.Sprintf("protocol-guard-udp-write:%d", s.rule.RuleID), agentReportLogInterval,
				"protocol guard udp write target rule=%d client=%s: %v", s.rule.RuleID, key, err)
		}
	}
}

func (s *protocolGuardServer) copyUDPToClient(key string, clientAddr net.Addr, target net.Conn, sessions map[string]*protocolGuardUDPSession, sessionMu *sync.Mutex) {
	buf := getAgentByteBuffer(65535)
	defer putAgentByteBuffer(buf)
	for {
		_ = target.SetReadDeadline(time.Now().Add(protocolGuardUDPIdleTimeout))
		n, err := target.Read(buf)
		if err != nil {
			break
		}
		if n > 0 {
			if err := s.waitRate(s.ctx, protocolGuardRateOut, n); err != nil {
				break
			}
			written, err := s.udpConn.WriteTo(buf[:n], clientAddr)
			s.trafficOut.Add(uint64(written))
			if err != nil {
				logRateLimited(fmt.Sprintf("protocol-guard-udp-reply:%d", s.rule.RuleID), agentReportLogInterval,
					"protocol guard udp reply failed rule=%d client=%s: %v", s.rule.RuleID, key, err)
				break
			}
		}
		sessionMu.Lock()
		if session := sessions[key]; session != nil && session.target == target {
			session.last = time.Now()
		}
		sessionMu.Unlock()
	}
	sessionMu.Lock()
	if session := sessions[key]; session != nil && session.target == target {
		delete(sessions, key)
	}
	sessionMu.Unlock()
	_ = target.Close()
}

func detectHTTPProtocol(data []byte) bool {
	if bytes.HasPrefix(data, []byte("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")) {
		return true
	}
	limit := minInt(len(data), 256)
	if limit < len("GET / HTTP/1.0\r\n") {
		return false
	}
	lineEnd := bytes.Index(data[:limit], []byte("\r\n"))
	if lineEnd < 0 {
		return false
	}
	parts := bytes.Split(data[:lineEnd], []byte{' '})
	if len(parts) != 3 {
		return false
	}
	method := string(parts[0])
	switch method {
	case "GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH", "CONNECT", "TRACE":
	default:
		return false
	}
	version := string(parts[2])
	if version != "HTTP/1.0" && version != "HTTP/1.1" {
		return false
	}
	return validHTTPRequestTarget(method, parts[1])
}

func validHTTPRequestTarget(method string, target []byte) bool {
	if len(target) == 0 {
		return false
	}
	for _, value := range target {
		if value < 0x21 || value > 0x7e {
			return false
		}
	}
	if method == "CONNECT" {
		return bytes.Contains(target, []byte{':'})
	}
	if bytes.Equal(target, []byte("*")) {
		return method == "OPTIONS"
	}
	if target[0] == '/' {
		return true
	}
	lower := bytes.ToLower(target)
	return bytes.HasPrefix(lower, []byte("http://")) || bytes.HasPrefix(lower, []byte("https://"))
}

func detectTLSProtocol(data []byte) bool {
	if len(data) < 9 {
		return false
	}
	if data[0] != 0x16 || data[1] != 0x03 || data[2] < 0x01 || data[2] > 0x04 {
		return false
	}
	recordLen := int(binary.BigEndian.Uint16(data[3:5]))
	if recordLen < protocolGuardTLSMinRecordSize || recordLen > 18432 {
		return false
	}
	if data[5] != 0x01 {
		return false
	}
	handshakeLen := int(data[6])<<16 | int(data[7])<<8 | int(data[8])
	if handshakeLen <= 0 || handshakeLen+4 > recordLen {
		return false
	}
	return true
}

func detectSocksProtocol(data []byte) bool {
	_, _, ok := detectSocksClientHandshake(data)
	return ok
}

func detectSocksClientHandshake(data []byte) (byte, map[byte]bool, bool) {
	if len(data) < 2 {
		return 0, nil, false
	}
	if data[0] == 0x04 {
		return 0x04, nil, detectSocks4Request(data)
	}
	if data[0] != 0x05 {
		return 0, nil, false
	}
	nMethods := int(data[1])
	if nMethods <= 0 || nMethods > protocolGuardSOCKS5MaxMethods || len(data) != 2+nMethods {
		return 0, nil, false
	}
	methods := make(map[byte]bool, nMethods)
	for _, method := range data[2:] {
		if method == 0xff || methods[method] {
			return 0, nil, false
		}
		methods[method] = true
	}
	return 0x05, methods, true
}

func detectSocks4Request(data []byte) bool {
	if len(data) < 9 || data[0] != 0x04 || (data[1] != 0x01 && data[1] != 0x02) {
		return false
	}
	userEnd := bytes.IndexByte(data[8:], 0x00)
	if userEnd < 0 {
		return false
	}
	end := 8 + userEnd + 1
	isSocks4A := data[4] == 0x00 && data[5] == 0x00 && data[6] == 0x00 && data[7] != 0x00
	if isSocks4A {
		domainEnd := bytes.IndexByte(data[end:], 0x00)
		if domainEnd <= 0 {
			return false
		}
		end += domainEnd + 1
	}
	return end == len(data)
}

type protocolBlockReportEvent struct {
	cfg   Config
	rule  guardRule
	proto string
	key   string
}

type protocolBlockReportState struct {
	last    time.Time
	pending bool
}

// protocolBlockReporter keeps protocol-block reporting off the connection
// goroutines. A blocked connection is already handled locally, so a failed or
// slow panel request must never be allowed to create an unbounded backlog.
type protocolBlockReporter struct {
	mu        sync.Mutex
	queue     chan protocolBlockReportEvent
	stop      chan struct{}
	done      chan struct{}
	closeOnce sync.Once
	closed    bool
	cooldown  time.Duration
	maxKeys   int
	states    map[string]*protocolBlockReportState
	report    func(Config, guardRule, string)
}

func newProtocolBlockReporter(queueSize int, cooldown time.Duration, maxKeys int, report func(Config, guardRule, string)) *protocolBlockReporter {
	if queueSize <= 0 {
		queueSize = 1
	}
	if cooldown < 0 {
		cooldown = 0
	}
	if maxKeys <= 0 {
		maxKeys = queueSize * 4
	}
	reporter := &protocolBlockReporter{
		queue:    make(chan protocolBlockReportEvent, queueSize),
		stop:     make(chan struct{}),
		done:     make(chan struct{}),
		cooldown: cooldown,
		maxKeys:  maxKeys,
		states:   make(map[string]*protocolBlockReportState),
		report:   report,
	}
	go reporter.run()
	return reporter
}

func protocolBlockReportKey(rule guardRule, proto string) string {
	// Include the route signature so a changed rule is not suppressed by a
	// cooldown entry left over from its previous target or policy.
	return guardRoutingSignature(rule) + "|" + strings.ToLower(strings.TrimSpace(proto))
}

func (r *protocolBlockReporter) pruneLocked(now time.Time) {
	for key, state := range r.states {
		if state == nil || state.pending || state.last.IsZero() {
			continue
		}
		if r.cooldown <= 0 || !now.Before(state.last.Add(r.cooldown)) {
			delete(r.states, key)
		}
	}
}

func (r *protocolBlockReporter) makeRoomLocked() bool {
	if len(r.states) < r.maxKeys {
		return true
	}
	oldestKey := ""
	var oldest time.Time
	for key, state := range r.states {
		if state == nil || state.pending {
			continue
		}
		if oldestKey == "" || state.last.Before(oldest) {
			oldestKey = key
			oldest = state.last
		}
	}
	if oldestKey == "" {
		return false
	}
	delete(r.states, oldestKey)
	return true
}

func (r *protocolBlockReporter) enqueue(cfg Config, rule guardRule, proto string) bool {
	if r == nil {
		return false
	}
	key := protocolBlockReportKey(rule, proto)
	now := time.Now()
	event := protocolBlockReportEvent{cfg: cfg, rule: rule, proto: strings.ToLower(strings.TrimSpace(proto)), key: key}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return false
	}
	r.pruneLocked(now)
	state := r.states[key]
	if state != nil && (state.pending || (r.cooldown > 0 && now.Before(state.last.Add(r.cooldown)))) {
		r.mu.Unlock()
		return false
	}
	if state == nil {
		if !r.makeRoomLocked() {
			r.mu.Unlock()
			return false
		}
		state = &protocolBlockReportState{}
		r.states[key] = state
	}
	state.last = now
	state.pending = true
	select {
	case r.queue <- event:
		r.mu.Unlock()
		return true
	default:
		// Keep the cooldown timestamp but release the pending flag. A later
		// connection can retry after the bounded cooldown without spinning.
		state.pending = false
		r.mu.Unlock()
		return false
	}
}

func (r *protocolBlockReporter) run() {
	defer close(r.done)
	for {
		select {
		case <-r.stop:
			return
		case event := <-r.queue:
			func() {
				defer func() {
					if recovered := recover(); recovered != nil {
						logf("protocol block reporter panic: %v", recovered)
					}
					r.mu.Lock()
					if state := r.states[event.key]; state != nil {
						state.pending = false
						state.last = time.Now()
					}
					r.mu.Unlock()
				}()
				if r.report != nil {
					r.report(event.cfg, event.rule, event.proto)
				}
			}()
		}
	}
}

func (r *protocolBlockReporter) close() {
	if r == nil {
		return
	}
	r.closeOnce.Do(func() {
		r.mu.Lock()
		r.closed = true
		r.mu.Unlock()
		close(r.stop)
		<-r.done
	})
}

var protocolBlockReports = newProtocolBlockReporter(
	protocolBlockReportQueueSize,
	protocolBlockReportCooldown,
	protocolBlockReportStateMaxKeys,
	reportProtocolBlock,
)

func enqueueProtocolBlockReport(cfg Config, rule guardRule, proto string) {
	_ = protocolBlockReports.enqueue(cfg, rule, proto)
}

func reportProtocolBlock(cfg Config, rule guardRule, proto string) {
	payload := map[string]any{
		"ruleId":     rule.RuleID,
		"tunnelId":   rule.TunnelID,
		"sourcePort": rule.ListenPort,
		"protocol":   proto,
	}
	if err := post(cfg, "/api/agent/protocol-block", payload, &map[string]any{}); err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError("protocol-block", err)
		} else {
			logf("protocol block report failed rule=%d protocol=%s: %v", rule.RuleID, proto, err)
		}
	} else {
		logf("protocol block reported rule=%d tunnel=%d protocol=%s", rule.RuleID, rule.TunnelID, proto)
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
