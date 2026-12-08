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

func normalizeProtocolGuardRateLimit(value int64) int64 {
	if value <= 0 {
		return 0
	}
	return value
}

func protocolGuardRateBurst(bytesPerSecond int64) int {
	bytesPerSecond = normalizeProtocolGuardRateLimit(bytesPerSecond)
	if bytesPerSecond <= 0 {
		return protocolGuardRateBurstMin
	}
	// A 100 ms burst keeps the limiter smooth at normal rates while the
	// minimum still admits one maximum-sized UDP datagram or copy chunk.
	burst := bytesPerSecond / 10
	if burst < protocolGuardRateBurstMin {
		burst = protocolGuardRateBurstMin
	}
	if burst > protocolGuardRateBurstMax {
		burst = protocolGuardRateBurstMax
	}
	return int(burst)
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
	// The configured burst is intentionally at least the largest payload we
	// pass here. Keep a defensive split for future callers with larger chunks.
	for bytes > 0 {
		n := bytes
		// Every configured bucket has at least this burst. Using the stable
		// minimum prevents a concurrent burst decrease from invalidating a
		// WaitN request that was sized using stale configuration.
		if n > protocolGuardRateWaitChunk {
			n = protocolGuardRateWaitChunk
		}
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
				break
			case <-ctx.Done():
				stopProtocolGuardRateTimer(timer)
				reservation.CancelAt(time.Now())
				return ctx.Err()
			case <-guardChanged:
				now = time.Now()
				stopProtocolGuardRateTimer(timer)
				if !now.Before(readyAt) {
					break
				}
				reservation.CancelAt(now)
				return errProtocolGuardRateLimiterChanged
			case <-limiterChanged:
				now = time.Now()
				stopProtocolGuardRateTimer(timer)
				if !now.Before(readyAt) {
					break
				}
				reservation.CancelAt(now)
				continue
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
	rule         guardRule
	tcpLn        net.Listener
	udpConn      net.PacketConn
	done         chan struct{}
	doneOnce     sync.Once
	ctx          context.Context
	cancel       context.CancelFunc
	rateMu       sync.RWMutex
	rateScope    string
	rateIn       *protocolGuardSharedRateLimiter
	rateOut      *protocolGuardSharedRateLimiter
	rateChanged  chan struct{}
	closed       bool
	trafficIn    atomic.Uint64
	trafficOut   atomic.Uint64
	trafficConns atomic.Uint64
	trafficEpoch string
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
	if s == nil {
		return nil
	}
	s.rateMu.RLock()
	defer s.rateMu.RUnlock()
	if direction == protocolGuardRateOut {
		return s.rateOut
	}
	return s.rateIn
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
		n := bytes
		if n > protocolGuardRateWaitChunk {
			n = protocolGuardRateWaitChunk
		}
		for {
			if s.ctx != nil {
				if serverErr := s.ctx.Err(); serverErr != nil {
					return serverErr
				}
			}
			limiter, rateChanged := s.rateWaitState(direction)
			if limiter == nil {
				return nil
			}
			err := limiter.wait(ctx, rateChanged, n)
			if err == nil {
				break
			}
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			if s.ctx != nil {
				if serverErr := s.ctx.Err(); serverErr != nil {
					return serverErr
				}
			}
			if errors.Is(err, errProtocolGuardRateLimiterChanged) {
				// The guard switched scope, enabled/disabled a direction, or changed
				// rate. Fetch the current limiter and retry only this unfinished chunk.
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

func (i *protocolGuardInspection) inspectClient(chunk []byte) (string, bool) {
	if i == nil || len(chunk) == 0 || !i.policy.enabled() || i.clientDoneFast.Load() {
		return "", false
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.blocked || i.clientInspectionDone {
		return "", false
	}
	if len(i.clientSample) < protocolGuardSampleMaxBytes {
		remaining := protocolGuardSampleMaxBytes - len(i.clientSample)
		if remaining > len(chunk) {
			remaining = len(chunk)
		}
		i.clientSample = append(i.clientSample, chunk[:remaining]...)
	}
	if i.policy.BlockHTTP && detectHTTPProtocol(i.clientSample) {
		i.blocked = true
		i.clientInspectionDone = true
		i.clientDoneFast.Store(true)
		i.socksCandidate.Store(false)
		return "http", true
	}
	if i.policy.BlockTLS && detectTLSProtocol(i.clientSample) {
		i.blocked = true
		i.clientInspectionDone = true
		i.clientDoneFast.Store(true)
		i.socksCandidate.Store(false)
		return "tls", true
	}
	if !i.policy.BlockSocks {
		if len(i.clientSample) >= protocolGuardSampleMaxBytes {
			i.clientInspectionDone = true
			i.clientDoneFast.Store(true)
		}
		return "", false
	}
	version, methods, ok := detectSocksClientHandshake(i.clientSample)
	if !ok {
		i.socksVersion = 0
		i.socks5Methods = nil
		i.serverSample = nil
		i.socksCandidate.Store(false)
		if len(i.clientSample) >= protocolGuardSampleMaxBytes {
			i.clientInspectionDone = true
			i.clientDoneFast.Store(true)
		}
		return "", false
	}
	i.socksVersion = version
	i.socks5Methods = methods
	i.serverSample = nil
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
	if len(i.serverSample) < 16 {
		remaining := 16 - len(i.serverSample)
		if remaining > len(chunk) {
			remaining = len(chunk)
		}
		i.serverSample = append(i.serverSample, chunk[:remaining]...)
	}
	switch i.socksVersion {
	case 0x05:
		if len(i.serverSample) < 2 {
			return "", false
		}
		method := i.serverSample[1]
		if i.serverSample[0] == 0x05 && (method == 0xff || i.socks5Methods[method]) {
			i.blocked = true
			i.clientInspectionDone = true
			i.socksCandidate.Store(false)
			return "socks", true
		}
	case 0x04:
		if len(i.serverSample) < 8 {
			return "", false
		}
		status := i.serverSample[1]
		if (i.serverSample[0] == 0x00 || i.serverSample[0] == 0x04) && status >= 0x5a && status <= 0x5d {
			i.blocked = true
			i.clientInspectionDone = true
			i.socksCandidate.Store(false)
			return "socks", true
		}
	}
	i.socksVersion = 0
	i.socks5Methods = nil
	i.serverSample = nil
	i.socksCandidate.Store(false)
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

func stopProtocolGuardsBlockingPort(port int, protocol string) {
	if port <= 0 {
		return
	}
	rustDataplane.stopGuardsMatching(func(rule guardRule) bool {
		return rule.ListenPort == port && runtimeProtocolsOverlap(rule.Protocol, protocol)
	})
	protocolGuardMu.Lock()
	var ids []string
	for id, srv := range protocolGuards {
		if srv != nil && srv.rule.ListenPort == port && runtimeProtocolsOverlap(srv.rule.Protocol, protocol) {
			ids = append(ids, id)
		}
	}
	protocolGuardMu.Unlock()
	for _, id := range ids {
		stopProtocolGuard(id)
	}
}

func stopObsoleteProtocolGuardsBeforeActions(rules []guardRule, actions []action) {
	wanted := map[string]bool{}
	activeBackends := map[string]bool{}
	for _, rule := range rules {
		if rule.RuleID <= 0 || rule.ListenPort <= 0 || rule.TargetIP == "" || rule.TargetPort <= 0 {
			continue
		}
		if protocolGuardTargetsOwnListener(rule) {
			continue
		}
		wanted[guardID(rule)] = true
		bt := strings.ToLower(strings.TrimSpace(rule.BackendForwardType))
		if rule.BackendPort > 0 && bt != "" {
			activeBackends[fmt.Sprintf("%s:%d", bt, rule.BackendPort)] = true
		}
	}
	nonGuardedPortProto := map[int]string{}
	for _, a := range actions {
		if strings.TrimSpace(a.Op) != "apply" || a.SourcePort <= 0 {
			continue
		}
		if strings.TrimSpace(a.ForwardType) == "guard" || isGuardedBackendAction(a) {
			continue
		}
		if prev, ok := nonGuardedPortProto[a.SourcePort]; ok && prev != normalizeRuntimeProtocol(a.Protocol) {
			nonGuardedPortProto[a.SourcePort] = "both"
		} else {
			nonGuardedPortProto[a.SourcePort] = normalizeRuntimeProtocol(a.Protocol)
		}
	}

	rustStopped := rustDataplane.stopGuardsMatching(func(rule guardRule) bool {
		id := guardID(rule)
		if !wanted[id] {
			return true
		}
		if neededProto, ok := nonGuardedPortProto[rule.ListenPort]; ok && runtimeProtocolsOverlap(rule.Protocol, neededProto) {
			return true
		}
		return false
	})
	for _, stopped := range rustStopped {
		backendPort := stopped.BackendPort
		backendType := strings.ToLower(strings.TrimSpace(stopped.BackendForwardType))
		if backendPort > 0 && backendPort != stopped.ListenPort && (backendType == "realm" || backendType == "socat") {
			if !activeBackends[fmt.Sprintf("%s:%d", backendType, backendPort)] && !hasDesiredRunningRuleOnPort(backendPort) {
				cleanupManagedRuleProtocol(backendType, backendPort, "both")
			}
		}
	}

	protocolGuardMu.Lock()
	var stopIDs []string
	for id, srv := range protocolGuards {
		if srv == nil {
			continue
		}
		if !wanted[id] {
			stopIDs = append(stopIDs, id)
			continue
		}
		if neededProto, ok := nonGuardedPortProto[srv.rule.ListenPort]; ok && runtimeProtocolsOverlap(srv.rule.Protocol, neededProto) {
			stopIDs = append(stopIDs, id)
		}
	}
	protocolGuardMu.Unlock()

	for _, id := range stopIDs {
		stopped, ok := stopProtocolGuard(id)
		if !ok {
			continue
		}
		backendPort := stopped.BackendPort
		backendType := strings.ToLower(strings.TrimSpace(stopped.BackendForwardType))
		if backendPort > 0 && backendPort != stopped.ListenPort && (backendType == "realm" || backendType == "socat") {
			if !activeBackends[fmt.Sprintf("%s:%d", backendType, backendPort)] && !hasDesiredRunningRuleOnPort(backendPort) {
				cleanupManagedRuleProtocol(backendType, backendPort, "both")
			}
		}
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
	type guardBackendKey struct {
		port        int
		forwardType string
	}
	activeBackends := map[guardBackendKey]bool{}
	for _, rule := range rules {
		if rule.RuleID <= 0 || rule.ListenPort <= 0 || rule.TargetIP == "" || rule.TargetPort <= 0 {
			continue
		}
		if protocolGuardTargetsOwnListener(rule) {
			continue
		}
		backendType := strings.ToLower(strings.TrimSpace(rule.BackendForwardType))
		if rule.BackendPort > 0 && backendType != "" {
			activeBackends[guardBackendKey{port: rule.BackendPort, forwardType: backendType}] = true
		}
	}
	cleanupStoppedGuardBackend := func(stopped guardRule) {
		backendPort := stopped.BackendPort
		if backendPort <= 0 || backendPort == stopped.ListenPort {
			return
		}
		backendType := strings.ToLower(strings.TrimSpace(stopped.BackendForwardType))
		if backendType != "realm" && backendType != "socat" {
			return
		}
		if activeBackends[guardBackendKey{port: backendPort, forwardType: backendType}] {
			return
		}
		if hasDesiredRunningRuleOnPort(backendPort) {
			return
		}
		cleanupManagedRuleProtocol(backendType, backendPort, "both")
	}

	wanted := map[string]string{}
	readiness := readLocalRuntimeReadinessCached()
	if rustDataplane.isEnabled() {
		readyRustRules := make([]guardRule, 0, len(rules))
		for _, rule := range rules {
			if rule.RuleID <= 0 || rule.ListenPort <= 0 || rule.TargetIP == "" || rule.TargetPort <= 0 {
				continue
			}
			if protocolGuardTargetsOwnListener(rule) {
				continue
			}
			if !protocolGuardBackendReady(rule, &readiness) {
				continue
			}
			readyRustRules = append(readyRustRules, rule)
		}
		if stoppedRules, err := rustDataplane.syncGuards(cfg, readyRustRules, rules); err == nil {
			for _, stopped := range stoppedRules {
				cleanupStoppedGuardBackend(stopped)
			}
			reconcileHostFirewallPortsIfChanged()
			return
		} else {
			logf("rust dataplane sync failed (%v); falling back to built-in Go protocol guard", err)
			rustDataplane.disableAndFallback()
		}
	}
	for _, rule := range rules {
		if rule.RuleID <= 0 || rule.ListenPort <= 0 || rule.TargetIP == "" || rule.TargetPort <= 0 {
			continue
		}
		if protocolGuardTargetsOwnListener(rule) {
			if shouldLogAgentReport(fmt.Sprintf("protocol-guard-self-target:%d:%d", rule.RuleID, rule.ListenPort), agentReportLogInterval) {
				logf("protocol guard rejected self target rule=%d listen=:%d target=%s:%d", rule.RuleID, rule.ListenPort, rule.TargetIP, rule.TargetPort)
			}
			continue
		}
		id := guardID(rule)
		sig := guardRoutingSignature(rule)
		wanted[id] = sig
		protocolGuardMu.Lock()
		existing := protocolGuards[id]
		protocolGuardMu.Unlock()
		if existing != nil && guardRoutingSignature(existing.rule) == sig {
			// Rate values and scope are deliberately outside the routing
			// signature. Update the token buckets in place so active listeners
			// and connections do not flap when a user changes a limit.
			existing.updateRateLimits(rule)
			continue
		}
		if !protocolGuardBackendReady(rule, &readiness) {
			backendChanged := existing != nil && (existing.rule.BackendPort != rule.BackendPort ||
				!strings.EqualFold(strings.TrimSpace(existing.rule.BackendForwardType), strings.TrimSpace(rule.BackendForwardType)))
			if existing != nil && (backendChanged || !protocolGuardBackendReady(existing.rule, &readiness)) {
				if stopped, ok := stopProtocolGuard(id); ok {
					cleanupStoppedGuardBackend(stopped)
				}
			}
			if shouldLogAgentReport(fmt.Sprintf("protocol-guard-backend-not-ready:%d:%d", rule.RuleID, rule.ListenPort), agentReportLogInterval) {
				logf("protocol guard backend not ready rule=%d listen=%d backend=%s:%d protocol=%s", rule.RuleID, rule.ListenPort, rule.BackendForwardType, rule.BackendPort, normalizeRuntimeProtocol(rule.Protocol))
			}
			continue
		}
		if stopped, ok := stopProtocolGuard(id); ok {
			cleanupStoppedGuardBackend(stopped)
		}
		startProtocolGuard(cfg, rule)
	}

	protocolGuardMu.Lock()
	ids := make([]string, 0, len(protocolGuards))
	for id := range protocolGuards {
		if _, ok := wanted[id]; !ok {
			ids = append(ids, id)
		}
	}
	protocolGuardMu.Unlock()
	for _, id := range ids {
		if stopped, ok := stopProtocolGuard(id); ok {
			cleanupStoppedGuardBackend(stopped)
		}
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
	cleanupNonGostBackendsForPort(rule.RuleID, rule.ListenPort, "both")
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

func (s *protocolGuardServer) serveTCP(cfg Config) {
	for {
		conn, err := s.tcpLn.Accept()
		if err != nil {
			select {
			case <-s.done:
				return
			default:
				logf("protocol guard accept rule=%d: %v", s.rule.RuleID, err)
				return
			}
		}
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

func (s *protocolGuardServer) copyTCPToTargetWithGuard(ctx context.Context, cfg Config, client net.Conn, target net.Conn, initial []byte, inspection *protocolGuardInspection) error {
	writeChunk := func(chunk []byte) error {
		if len(chunk) == 0 {
			return nil
		}
		if proto, blocked := inspection.inspectClient(chunk); blocked {
			enqueueProtocolBlockReport(cfg, s.rule, proto)
			return fmt.Errorf("protocol blocked: %s", proto)
		}
		if err := s.waitRate(ctx, protocolGuardRateIn, len(chunk)); err != nil {
			return err
		}
		n, err := target.Write(chunk)
		s.trafficIn.Add(uint64(n))
		return err
	}
	if err := writeChunk(initial); err != nil {
		return err
	}
	clientTCP, clientIsTCP := client.(*net.TCPConn)
	targetTCP, targetIsTCP := target.(*net.TCPConn)
	buf := getAgentByteBuffer(32 * 1024)
	defer putAgentByteBuffer(buf)
	for {
		if clientIsTCP && targetIsTCP && inspection.canPromoteClientFastpath() && s.rateLimiter(protocolGuardRateIn) == nil {
			done, err := s.copyTCPZeroCopyFastpath(ctx, targetTCP, clientTCP, &s.trafficIn, protocolGuardRateIn)
			if done {
				return err
			}
		}
		n, err := client.Read(buf)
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

func (s *protocolGuardServer) copyTCPToClientWithGuard(ctx context.Context, cfg Config, client net.Conn, target net.Conn, inspection *protocolGuardInspection) error {
	clientTCP, clientIsTCP := client.(*net.TCPConn)
	targetTCP, targetIsTCP := target.(*net.TCPConn)
	buf := getAgentByteBuffer(32 * 1024)
	defer putAgentByteBuffer(buf)
	for {
		if clientIsTCP && targetIsTCP && inspection.canPromoteServerFastpath() && s.rateLimiter(protocolGuardRateOut) == nil {
			done, err := s.copyTCPZeroCopyFastpath(ctx, clientTCP, targetTCP, &s.trafficOut, protocolGuardRateOut)
			if done {
				return err
			}
		}
		n, err := target.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if proto, blocked := inspection.inspectServer(chunk); blocked {
				enqueueProtocolBlockReport(cfg, s.rule, proto)
				return fmt.Errorf("protocol blocked: %s", proto)
			}
			if err := s.waitRate(ctx, protocolGuardRateOut, len(chunk)); err != nil {
				return err
			}
			written, writeErr := client.Write(chunk)
			s.trafficOut.Add(uint64(written))
			if writeErr != nil {
				return writeErr
			}
		}
		if err != nil {
			return err
		}
	}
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
			select {
			case <-s.done:
				return
			default:
			}
			if errors.Is(err, net.ErrClosed) {
				return
			}
			if shouldLogAgentReport(fmt.Sprintf("protocol-guard-udp-read:%d", s.rule.RuleID), agentReportLogInterval) {
				logf("protocol guard udp read transient error rule=%d: %v", s.rule.RuleID, err)
			}
			continue
		}
		if n <= 0 || clientAddr == nil {
			continue
		}
		// The loop consumes the packet synchronously before the next ReadFrom,
		// so the read buffer remains valid for the target Write. Avoid a heap
		// allocation for every datagram on high-PPS UDP rules.
		packet := buf[:n]
		if err := s.waitRate(s.ctx, protocolGuardRateIn, len(packet)); err != nil {
			select {
			case <-s.done:
				return
			default:
			}
			continue
		}
		key := udpReplySessionKey(clientAddr)
		sessionMu.Lock()
		session := sessions[key]
		if session == nil {
			if len(sessions) >= protocolGuardUDPMaxSessions {
				sessionMu.Unlock()
				if shouldLogAgentReport(fmt.Sprintf("protocol-guard-udp-session-limit:%d", s.rule.RuleID), agentReportLogInterval) {
					logf("protocol guard udp session limit reached rule=%d sessions=%d", s.rule.RuleID, protocolGuardUDPMaxSessions)
				}
				continue
			}
			target, err := net.DialTimeout("udp", net.JoinHostPort(s.rule.TargetIP, strconv.Itoa(s.rule.TargetPort)), 10*time.Second)
			if err != nil {
				sessionMu.Unlock()
				if shouldLogAgentReport(fmt.Sprintf("protocol-guard-udp-dial:%d", s.rule.RuleID), agentReportLogInterval) {
					logf("protocol guard udp dial target rule=%d: %v", s.rule.RuleID, err)
				}
				continue
			}
			session = &protocolGuardUDPSession{target: target, last: time.Now()}
			s.trafficConns.Add(1)
			sessions[key] = session
			go s.copyUDPToClient(key, clientAddr, target, sessions, &sessionMu)
		}
		session.last = time.Now()
		target := session.target
		sessionMu.Unlock()
		written, err := target.Write(packet)
		s.trafficIn.Add(uint64(written))
		if err != nil {
			sessionMu.Lock()
			if sessions[key] == session {
				delete(sessions, key)
			}
			sessionMu.Unlock()
			_ = target.Close()
			if shouldLogAgentReport(fmt.Sprintf("protocol-guard-udp-write:%d", s.rule.RuleID), agentReportLogInterval) {
				logf("protocol guard udp write target rule=%d client=%s: %v", s.rule.RuleID, key, err)
			}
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
				if shouldLogAgentReport(fmt.Sprintf("protocol-guard-udp-reply:%d", s.rule.RuleID), agentReportLogInterval) {
					logf("protocol guard udp reply failed rule=%d client=%s: %v", s.rule.RuleID, key, err)
				}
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
