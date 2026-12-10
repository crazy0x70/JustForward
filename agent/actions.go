package main

import (
	"cmp"
	"container/list"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	desiredActionFailureRetryInterval = 30 * time.Second
	desiredRuntimeReadyCacheTTL       = 2 * time.Second
	currentDesiredActionApplySchema   = 3
	staleDesiredStateWakeCooldown     = 5 * time.Second
	actionIngressCapacity             = actionQueueCapacity
	desiredActionFlushDebounce        = 250 * time.Millisecond
	desiredActionFlushMaxDelay        = 5 * time.Second
	desiredGostMainRuntimeScope       = "gost-main"
	desiredGostTunnelRuntimeScope     = "gost-tunnel"
)

var (
	desiredActionRecordsMem           = map[string]desiredActionRecord{}
	desiredActionRecordsLoaded        bool
	desiredActionRecordsDirty         atomic.Bool
	desiredActionRecordsRevision      uint64
	desiredActionFlushCh              = make(chan struct{}, 1)
	writeDesiredActionRecordsSnapshot = flushDesiredActionRecordsToDisk
	desiredRuntimeReadyMu             sync.Mutex
	desiredGostRuntimeReadyCache      = map[string]desiredRuntimeReadyCacheEntry{}
	actionSerialMu                    sync.Mutex
	actionSerialLocks                 = map[string]*actionSerialLock{}
	desiredActionRecordMu             sync.Mutex
	desiredRevisionMu                 sync.Mutex
	desiredLastReceivedRevision       int64
	desiredLastAppliedRevision        int64
	desiredLastReceivedHash           string
	desiredLastAppliedHash            string
	desiredLastAppliedAggregate       bool
	staleDesiredStateWakeLastNano     atomic.Int64
	sharedGostRuntimeSyncGate         sync.RWMutex
	actionIngress                     = actionIngressBuffer{byKey: map[string]*actionIngressItem{}}
	actionIngressWakeCh               = make(chan struct{}, 1)
	actionWorkerScaleCh               = make(chan struct{}, 1)
	actionWorkerStopMu                sync.Mutex
	actionWorkerStopCh                = make(chan struct{})
	actionWorkerInFlightWG            sync.WaitGroup
)

type desiredRuntimeReadyCacheEntry struct {
	value     bool
	checkedAt time.Time
}

func wakeHeartbeatForStaleDesiredState() bool {
	now := time.Now().UnixNano()
	for {
		last := staleDesiredStateWakeLastNano.Load()
		if last > 0 && now-last < int64(staleDesiredStateWakeCooldown) {
			return false
		}
		if staleDesiredStateWakeLastNano.CompareAndSwap(last, now) {
			wakeHeartbeat()
			return true
		}
	}
}

func isStaleRevisionLocked(rev int64) bool {
	return desiredLastReceivedRevision > 0 && (rev == 0 || rev < desiredLastReceivedRevision)
}

// rememberDesiredStateReceived accepts only monotonic desired-state generations.
func rememberDesiredStateReceived(state *desiredState) bool {
	if state == nil {
		return false
	}
	desiredRevisionMu.Lock()
	defer desiredRevisionMu.Unlock()
	rev, hash := state.ConfigRevision, strings.TrimSpace(state.ConfigHash)
	if isStaleRevisionLocked(rev) {
		return false
	}
	if rev > desiredLastReceivedRevision || (rev == desiredLastReceivedRevision && hash != "" && hash != desiredLastReceivedHash) {
		desiredLastReceivedRevision, desiredLastReceivedHash = rev, hash
	}
	return true
}

func desiredStateRevisionIsStale(state *desiredState) bool {
	if state == nil {
		return true
	}
	desiredRevisionMu.Lock()
	defer desiredRevisionMu.Unlock()
	return isStaleRevisionLocked(state.ConfigRevision)
}

func rememberDesiredActionApplied(a action) {
	if a.ConfigRevision <= 0 {
		return
	}
	desiredRevisionMu.Lock()
	if a.ConfigRevision > desiredLastAppliedRevision || (a.ConfigRevision == desiredLastAppliedRevision && !desiredLastAppliedAggregate) {
		desiredLastAppliedRevision, desiredLastAppliedHash, desiredLastAppliedAggregate = a.ConfigRevision, strings.TrimSpace(a.ConfigHash), false
	}
	desiredRevisionMu.Unlock()
}

func rememberDesiredStateApplied(state *desiredState) {
	if state == nil || state.ConfigRevision < 0 || strings.TrimSpace(state.ConfigHash) == "" {
		return
	}
	desiredRevisionMu.Lock()
	if state.ConfigRevision >= desiredLastAppliedRevision {
		desiredLastAppliedRevision, desiredLastAppliedHash, desiredLastAppliedAggregate = state.ConfigRevision, strings.TrimSpace(state.ConfigHash), true
	}
	desiredRevisionMu.Unlock()
}

func desiredRevisionSnapshot() (int64, int64, string, string) {
	desiredRevisionMu.Lock()
	defer desiredRevisionMu.Unlock()
	return desiredLastReceivedRevision, desiredLastAppliedRevision, desiredLastReceivedHash, desiredLastAppliedHash
}

type actionIngressItem struct {
	job  actionJob
	key  string
	node *list.Element
}

type actionIngressBuffer struct {
	mu    sync.Mutex
	space *sync.Cond
	items list.List
	byKey map[string]*actionIngressItem
}

func (b *actionIngressBuffer) push(job actionJob) (int, *actionJob) {
	key := actionQueueKey(job.action)
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.byKey == nil {
		b.byKey = map[string]*actionIngressItem{}
	}
	if b.space == nil {
		b.space = sync.NewCond(&b.mu)
	}
	for b.items.Len() >= actionIngressCapacity && (key == "" || b.byKey[key] == nil) {
		b.space.Wait()
	}
	var replaced *actionJob
	if key != "" {
		if current := b.byKey[key]; current != nil {
			if compareActionGeneration(job.action, current.job.action) < 0 {
				return b.items.Len(), &job
			}
			b.items.Remove(current.node)
			old := current.job
			replaced = &old
		}
	}
	item := &actionIngressItem{job: job, key: key}
	item.node = b.items.PushBack(item)
	if key != "" {
		b.byKey[key] = item
	}
	return b.items.Len(), replaced
}

func (b *actionIngressBuffer) pop() (actionJob, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	front := b.items.Front()
	if front == nil {
		return actionJob{}, false
	}
	item := b.items.Remove(front).(*actionIngressItem)
	if item.key != "" {
		delete(b.byKey, item.key)
	}
	if b.space != nil {
		b.space.Signal()
	}
	return item.job, true
}

func (b *actionIngressBuffer) len() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.items.Len()
}

func (b *actionIngressBuffer) reset() []actionJob {
	b.mu.Lock()
	defer b.mu.Unlock()
	pending := make([]actionJob, 0, b.items.Len())
	for node := b.items.Front(); node != nil; node = node.Next() {
		pending = append(pending, node.Value.(*actionIngressItem).job)
	}
	b.items.Init()
	b.byKey = map[string]*actionIngressItem{}
	if b.space != nil {
		b.space.Broadcast()
	}
	return pending
}

type actionSerialLock struct {
	mu   sync.Mutex
	refs int
}

func reserveQueuedAction(a action) bool {
	if key := actionQueueKey(a); key != "" && a.IssuedAt > 0 {
		queuedActionMu.Lock()
		existing, exists := queuedActionKeys[key]
		if !exists {
			delete(queuedActionConfigRevision, key)
		}
		if exists {
			cmpGen := compareActionGeneration(a, action{IssuedAt: existing, ConfigRevision: queuedActionConfigRevision[key]})
			if cmpGen <= 0 {
				queuedActionMu.Unlock()
				if cmpGen == 0 {
					logActionDuplicateSkip(a, key)
				}
				return false
			}
		}
		queuedActionKeys[key], queuedActionConfigRevision[key] = a.IssuedAt, a.ConfigRevision
		queuedActionMu.Unlock()
	}
	return true
}

func enqueueAction(cfg Config, a action) <-chan struct{} {
	done := make(chan struct{})
	if isOlderAction(a, true) || !reserveQueuedAction(a) {
		close(done)
		return done
	}
	markRuntimeActionQueued()
	enqueueActionJob(actionJob{cfg: cfg, action: a, previousRuntime: captureLocalActionRuntimeSnapshot(a), done: done})
	return done
}

func desiredStateActions(state *desiredState) []action {
	if state == nil {
		return nil
	}
	return state.Actions
}

func syncDesiredState(cfg Config, state *desiredState) []<-chan struct{} {
	if state == nil || agentSuperseded.Load() {
		return nil
	}
	if !rememberDesiredStateReceived(state) {
		received, applied, receivedHash, _ := desiredRevisionSnapshot()
		logRateLimited("desired-state-stale-skip", agentReportLogInterval, "desired state stale snapshot skipped revision=%d hash=%s latestReceivedRevision=%d latestReceivedHash=%s appliedRevision=%d", state.ConfigRevision, compactLogField(state.ConfigHash, 80), received, compactLogField(receivedHash, 80), applied)
		wakeHeartbeatForStaleDesiredState()
		return nil
	}
	kernelSnapshot := newKernelForwardSnapshot()
	primeDesiredRuntimeReadyCacheForActions(state.Actions)
	desiredActionRecordMu.Lock()
	records := readDesiredActionRecordsLocked()
	done := make([]<-chan struct{}, 0, len(state.Actions))
	seen := make(map[string]bool, len(state.Actions))
	pendingJobs := make([]actionJob, 0, len(state.Actions))
	var adoptedStatusReports []action
	retryQueued, retryDeferred, maxFailures := 0, 0, 0
	for _, a := range state.Actions {
		if a.IssuedAt <= 0 {
			a.IssuedAt = state.IssuedAt
		}
		isOlderAction(a, true)
		key := desiredActionKey(a)
		if key == "" {
			doneCh := make(chan struct{})
			pendingJobs = append(pendingJobs, actionJob{cfg: cfg, action: a, previousRuntime: captureLocalActionRuntimeSnapshot(a), done: doneCh})
			done = append(done, doneCh)
			continue
		}
		signature := desiredActionSignature(a)
		seen[key] = true
		record, hasRecord := records[key]
		forceSchemaApply := desiredActionRecordForcesApply(record, hasRecord)
		if desiredActionRecordMatches(record, hasRecord, signature) {
			if record.Success {
				if desiredActionRecordConsistent(a, kernelSnapshot) {
					if shouldReportExistingDesiredActionStatus(a) {
						writeState(a)
						adoptedStatusReports = append(adoptedStatusReports, a)
					}
					continue
				}
				delete(records, key)
				logRateLimited("desired-state-drift:"+key, agentReportLogInterval, "desired state drift detected; reapply queued key=%s reason=runtime-drift %s", key, actionLogSummary(a))
			} else if time.Since(time.Unix(record.UpdatedAt, 0)) < desiredActionFailureRetryInterval {
				retryDeferred++
				continue
			}
		}
		if !hasRecord && !forceSchemaApply && canAdoptDesiredAction(a) {
			records[key] = newDesiredActionRecord(signature, true)
			rememberDesiredActionApplied(a)
			if shouldReportDesiredAdoptionStatus(a) {
				writeState(a)
				adoptedStatusReports = append(adoptedStatusReports, a)
			}
			continue
		}
		doneCh := make(chan struct{})
		if isOlderAction(a, true) || !reserveQueuedAction(a) {
			close(doneCh)
			continue
		}
		pendingJobs = append(pendingJobs, actionJob{
			cfg: cfg, action: a, previousRuntime: captureLocalActionRuntimeSnapshot(a),
			done: doneCh, desiredKey: key, desiredSignature: signature,
		})
		if hasRecord && !record.Success && record.Signature == signature {
			retryQueued++
			maxFailures = max(maxFailures, record.Failures)
		}
		done = append(done, doneCh)
	}
	for key := range records {
		if !seen[key] {
			delete(records, key)
		}
	}
	writeDesiredActionRecordsLocked(records)
	desiredActionRecordMu.Unlock()
	if retryQueued > 0 || retryDeferred > 0 {
		logRateLimited("desired-action-retries", 5*time.Minute, "desired action retry summary queued=%d cooldownDeferred=%d maxConsecutiveFailures=%d minRetryInterval=%s; unchanged healthy actions retained", retryQueued, retryDeferred, maxFailures, desiredActionFailureRetryInterval)
	}
	pendingJobs = prepareDesiredActionJobs(pendingJobs)
	if len(adoptedStatusReports) > 0 {
		go reportAdoptedDesiredActions(cfg, adoptedStatusReports)
	}
	for _, job := range pendingJobs {
		if isOlderAction(job.action, true) {
			releaseQueuedAction(job.action)
			finishUnqueuedActionJob(job)
			continue
		}
		if job.desiredKey == "" && !reserveQueuedAction(job.action) {
			finishUnqueuedActionJob(job)
			continue
		}
		markRuntimeActionQueued()
		enqueueActionJob(job)
	}
	rememberDesiredStateAppliedAfterActions(state, done)
	return done
}

func desiredStateActionRecordsApplied(state *desiredState) bool {
	if state == nil {
		return false
	}
	desiredActionRecordMu.Lock()
	defer desiredActionRecordMu.Unlock()
	records := readDesiredActionRecordsLocked()
	for _, a := range state.Actions {
		key := desiredActionKey(a)
		if key == "" {
			return false
		}
		if record, ok := records[key]; !record.Success || !desiredActionRecordMatches(record, ok, desiredActionSignature(a)) {
			return false
		}
	}
	return true
}

func rememberDesiredStateAppliedAfterActions(state *desiredState, done []<-chan struct{}) {
	if state == nil {
		return
	}
	snapshot := *state
	snapshot.Actions = slices.Clone(state.Actions)
	markApplied := func() {
		if desiredStateActionRecordsApplied(&snapshot) {
			rememberDesiredStateApplied(&snapshot)
		}
	}
	if len(done) == 0 {
		markApplied()
		return
	}
	go func() {
		for _, ch := range done {
			if ch != nil {
				<-ch
			}
		}
		markApplied()
	}()
}

func desiredActionRecordConsistent(a action, kernelSnapshot *kernelForwardSnapshot) bool {
	if actionRequiresKernelForwardConsistency(a) {
		if kernelSnapshot == nil {
			kernelSnapshot = newKernelForwardSnapshot()
		}
		return kernelSnapshot.desiredActionConsistent(a)
	}
	if strings.TrimSpace(a.StatusType) == "runtime" {
		return !a.ForceRuntimeSync && runtimeActionReady(a)
	}
	if strings.TrimSpace(a.Op) == "apply" {
		return canAdoptDesiredAction(a)
	}
	return true
}

func reportAdoptedDesiredActions(cfg Config, actions []action) {
	for _, a := range actions {
		reportActionStatus(cfg, a, true, "local runtime already matches desired state")
	}
}

func shouldReportDesiredAdoptionStatus(a action) bool {
	return strings.TrimSpace(a.StatusType) != "runtime" && shouldReportActionStatus(a)
}

func shouldReportExistingDesiredActionStatus(a action) bool {
	return strings.TrimSpace(a.Op) == "apply" && a.ReportStatus != nil && *a.ReportStatus && shouldReportDesiredAdoptionStatus(a)
}

func effectiveActionStatusType(a action) string {
	if st := strings.TrimSpace(a.StatusType); st != "" {
		return st
	}
	if a.RuleID > 0 {
		return "rule"
	}
	if a.TunnelID > 0 {
		return "tunnel"
	}
	return ""
}

func desiredActionKey(a action) string {
	statusType := effectiveActionStatusType(a)
	switch {
	case statusType == "runtime":
		return "runtime:" + runtimeActionKey(a)
	case statusType == "tunnel" && a.TunnelID > 0:
		return fmt.Sprintf("tunnel:%d:%d:%s", a.TunnelID, a.SourcePort, a.ForwardType)
	case a.RuleID > 0:
		return fmt.Sprintf("rule:%d:%d:%d:%s", a.RuleID, a.TunnelID, a.SourcePort, a.ForwardType)
	case a.SourcePort > 0:
		return fmt.Sprintf("port:%d:%s", a.SourcePort, a.ForwardType)
	default:
		return ""
	}
}

func desiredActionSignature(a action) string { return actionCommandSignature(a) }
func desiredActionRecordForcesApply(record desiredActionRecord, exists bool) bool {
	return exists && record.ApplySchema != currentDesiredActionApplySchema
}
func desiredActionRecordMatches(record desiredActionRecord, exists bool, signature string) bool {
	return exists && record.ApplySchema == currentDesiredActionApplySchema && record.Signature == signature
}
func newDesiredActionRecord(signature string, success bool) desiredActionRecord {
	return desiredActionRecord{Signature: signature, Success: success, UpdatedAt: time.Now().Unix(), ApplySchema: currentDesiredActionApplySchema}
}

func isGuardedBackendAction(a action) bool {
	return a.PortForward != nil && a.SourcePort > 0 && strings.TrimSpace(a.PortForward.BindIP) == "127.0.0.1" && a.PortForward.ListenPort > 0 && a.PortForward.ListenPort != a.SourcePort
}

func desiredActionForwardTypeCompatible(local string, a action) bool {
	return desiredForwardTypeCompatible(local, a.ForwardType) || (strings.TrimSpace(local) == "guard" && isGuardedBackendAction(a))
}

func canAdoptDesiredAction(a action) bool {
	if strings.TrimSpace(a.Op) != "apply" || strings.TrimSpace(a.StatusType) == "runtime" || a.SourcePort <= 0 {
		return false
	}
	port := strconv.Itoa(a.SourcePort)
	if strings.TrimSpace(a.StatusType) == "tunnel" || (a.TunnelID > 0 && a.RuleID <= 0) {
		return readTunnelIDByPort(port) == a.TunnelID && desiredForwardTypeCompatible(readTunnelForwardTypeByPort(port), a.ForwardType) && desiredActionLocalRuntimeReady(a)
	}
	localTunnelID := readRuleTunnelIDByPort(port)
	return readRuleIDByPort(port) == a.RuleID && (localTunnelID <= 0 || localTunnelID == a.TunnelID) && desiredActionForwardTypeCompatible(readForwardTypeByPort(port), a) && desiredActionLocalRuntimeReady(a)
}

func desiredActionLocalRuntimeReady(a action) bool {
	if a.Failover != nil && a.Failover.Enabled {
		return false
	}
	listenPort, forwardType := effectiveActionListenPort(a), strings.TrimSpace(a.ForwardType)
	switch forwardType {
	case "realm", "socat":
		readiness := readLocalRuntimeReadinessCached()
		return managedRuleServiceListenReady(forwardType, listenPort, a.Protocol, &readiness)
	case "iptables", "nftables":
		return newKernelForwardSnapshot().actionApplyReady(a)
	case "guard":
		return desiredGuardActionReady(a)
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return desiredGostRuntimeReady(listenPort, a.Protocol, a.ForwardType)
	default:
		return a.KnownRunning
	}
}

func desiredGuardActionReady(a action) bool {
	readiness := readLocalRuntimeReadinessCached()
	return protocolGuardRuleStateReady(localRuleState{Port: strconv.Itoa(a.SourcePort), RuleID: a.RuleID, ForwardType: "guard", Protocol: a.Protocol}, &readiness)
}

func desiredGostRuntimeScope(forwardType string) string {
	switch strings.TrimSpace(forwardType) {
	case "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return desiredGostTunnelRuntimeScope
	default:
		return desiredGostMainRuntimeScope
	}
}

func gostRuntimeListenProtocol(forwardType, protocol string) string {
	switch strings.TrimSpace(forwardType) {
	case "gost-tunnel-exit", "gost-tunnel-hop":
		return "tcp"
	default:
		return normalizeRuntimeProtocol(protocol)
	}
}

func desiredGostRuntimeReady(port int, protocol, forwardType string) bool {
	if port <= 0 {
		return false
	}
	protocol, scope := gostRuntimeListenProtocol(forwardType, protocol), desiredGostRuntimeScope(forwardType)
	return cachedDesiredRuntimeReady(desiredGostRuntimeReadyCache, port, protocol, func() bool {
		readiness := readLocalRuntimeReadinessCached()
		return readiness.gostReadyForPortInScope(port, protocol, scope)
	}, scope)
}

func cachedDesiredRuntimeReady(cache map[string]desiredRuntimeReadyCacheEntry, port int, protocol string, compute func() bool, scopes ...string) bool {
	if port <= 0 {
		return false
	}
	key, now := desiredRuntimeReadyCacheKey(port, protocol, scopes...), time.Now()
	desiredRuntimeReadyMu.Lock()
	if entry, ok := cache[key]; ok && now.Sub(entry.checkedAt) <= desiredRuntimeReadyCacheTTL {
		desiredRuntimeReadyMu.Unlock()
		return entry.value
	}
	desiredRuntimeReadyMu.Unlock()
	value := compute()
	desiredRuntimeReadyMu.Lock()
	cache[key] = desiredRuntimeReadyCacheEntry{value: value, checkedAt: now}
	if len(cache) > 2048 {
		for k, entry := range cache {
			if now.Sub(entry.checkedAt) > desiredRuntimeReadyCacheTTL {
				delete(cache, k)
			}
		}
	}
	desiredRuntimeReadyMu.Unlock()
	return value
}

func desiredRuntimeReadyCacheKey(port int, protocol string, scopes ...string) string {
	if len(scopes) > 0 {
		if scope := strings.TrimSpace(scopes[0]); scope != "" {
			return fmt.Sprintf("%s:%d:%s", scope, port, normalizeRuntimeProtocol(protocol))
		}
	}
	return fmt.Sprintf("%d:%s", port, normalizeRuntimeProtocol(protocol))
}

func primeDesiredRuntimeReadyCacheForActions(actions []action) {
	type portKey struct {
		port         int
		proto, scope string
	}
	unique := map[portKey]struct{}{}
	for _, a := range actions {
		listenPort := effectiveActionListenPort(a)
		if listenPort <= 0 {
			continue
		}
		switch ft := strings.TrimSpace(a.ForwardType); ft {
		case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop", "guard":
			unique[portKey{listenPort, gostRuntimeListenProtocol(ft, a.Protocol), desiredGostRuntimeScope(ft)}] = struct{}{}
		}
	}
	if len(unique) == 0 {
		return
	}
	needCompute := make([]portKey, 0, len(unique))
	desiredRuntimeReadyMu.Lock()
	now := time.Now()
	for pk := range unique {
		if entry, ok := desiredGostRuntimeReadyCache[desiredRuntimeReadyCacheKey(pk.port, pk.proto, pk.scope)]; !ok || now.Sub(entry.checkedAt) > desiredRuntimeReadyCacheTTL {
			needCompute = append(needCompute, pk)
		}
	}
	desiredRuntimeReadyMu.Unlock()
	if len(needCompute) == 0 {
		return
	}
	readiness := readLocalRuntimeReadinessCached()
	results := make(map[string]bool, len(needCompute))
	for _, pk := range needCompute {
		results[desiredRuntimeReadyCacheKey(pk.port, pk.proto, pk.scope)] = readiness.gostReadyForPortInScope(pk.port, pk.proto, pk.scope)
	}
	now = time.Now()
	desiredRuntimeReadyMu.Lock()
	for key, value := range results {
		desiredGostRuntimeReadyCache[key] = desiredRuntimeReadyCacheEntry{value: value, checkedAt: now}
	}
	desiredRuntimeReadyMu.Unlock()
}

func desiredForwardTypeCompatible(local, desired string) bool {
	local, desired = strings.TrimSpace(local), strings.TrimSpace(desired)
	return local != "" && local == desired
}

func ensureDesiredActionRecordsLoadedLocked() {
	if desiredActionRecordsLoaded {
		return
	}
	records := map[string]desiredActionRecord{}
	if raw, err := os.ReadFile(desiredStateRecordPath); err == nil && len(raw) > 0 {
		_ = json.Unmarshal(raw, &records)
	}
	desiredActionRecordsMem, desiredActionRecordsLoaded = records, true
}

func readDesiredActionRecordsLocked() map[string]desiredActionRecord {
	ensureDesiredActionRecordsLoadedLocked()
	return maps.Clone(desiredActionRecordsMem)
}

func writeDesiredActionRecordsLocked(records map[string]desiredActionRecord) {
	desiredActionRecordsMem, desiredActionRecordsLoaded = records, true
	markDesiredActionRecordsDirtyLocked()
}

func markDesiredActionRecordsDirtyLocked() {
	desiredActionRecordsRevision++
	desiredActionRecordsDirty.Store(true)
	signalChan(desiredActionFlushCh)
}

func flushDesiredActionRecordsToDisk(records map[string]desiredActionRecord) error {
	if err := os.MkdirAll(agentStateDir, 0755); err != nil {
		return err
	}
	raw, err := json.Marshal(records)
	if err != nil {
		return err
	}
	tmpPath := desiredStateRecordPath + ".tmp"
	if err := os.WriteFile(tmpPath, raw, 0644); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, desiredStateRecordPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func flushDesiredActionRecordsOnce() {
	if agentShuttingDown.Load() || agentSuperseded.Load() {
		return
	}
	desiredActionRecordMu.Lock()
	ensureDesiredActionRecordsLoadedLocked()
	if !desiredActionRecordsDirty.Load() {
		desiredActionRecordMu.Unlock()
		return
	}
	revision, snapshot := desiredActionRecordsRevision, maps.Clone(desiredActionRecordsMem)
	desiredActionRecordMu.Unlock()

	err := writeDesiredActionRecordsSnapshot(snapshot)
	desiredActionRecordMu.Lock()
	if err == nil && desiredActionRecordsRevision == revision {
		desiredActionRecordsDirty.Store(false)
	}
	stillDirty := desiredActionRecordsDirty.Load()
	desiredActionRecordMu.Unlock()
	if err != nil {
		logRateLimited("desired-state-record-flush", agentReportLogInterval, "desired state record flush failed: %v", err)
	}
	if stillDirty {
		signalChan(desiredActionFlushCh)
	}
}

func startDesiredActionRecordsFlusher() {
	go func() {
		ticker := time.NewTicker(desiredActionFlushMaxDelay)
		defer ticker.Stop()
		var timer *time.Timer
		var timerCh <-chan time.Time
		for {
			select {
			case <-desiredActionFlushCh:
				if timer == nil {
					timer = time.NewTimer(desiredActionFlushDebounce)
				} else {
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
					timer.Reset(desiredActionFlushDebounce)
				}
				timerCh = timer.C
			case <-timerCh:
				timerCh = nil
				flushDesiredActionRecordsOnce()
			case <-ticker.C:
				flushDesiredActionRecordsOnce()
			}
		}
	}()
}

func rememberDesiredActionResult(key, signature string, ok bool) {
	desiredActionRecordMu.Lock()
	ensureDesiredActionRecordsLoadedLocked()
	record := newDesiredActionRecord(signature, ok)
	previous, exists := desiredActionRecordsMem[key]
	samePrevFailed := desiredActionRecordMatches(previous, exists, signature) && !previous.Success
	if !ok {
		record.Failures = 1
		if samePrevFailed {
			record.Failures = min(previous.Failures+1, 1000000)
		}
	}
	desiredActionRecordsMem[key] = record
	markDesiredActionRecordsDirtyLocked()
	desiredActionRecordMu.Unlock()
	if ok && samePrevFailed {
		logRateLimited("desired-action-recovered:"+key, 5*time.Minute, "desired action recovered key=%s previousConsecutiveFailures=%d; retry state cleared", key, previous.Failures)
	}
}

func resetDesiredActionRecordsAfterAgentUpgrade() {
	desiredActionRecordMu.Lock()
	defer desiredActionRecordMu.Unlock()
	_ = os.MkdirAll(agentStateDir, 0755)
	raw, err := os.ReadFile(desiredStateVersionPath)
	previous := strings.TrimSpace(string(raw))
	if previous == "" {
		logf("agent desired state version initialized; preserving local retry records")
	} else if previous != Version {
		ensureDesiredActionRecordsLoadedLocked()
		removedFailures := 0
		for key, record := range desiredActionRecordsMem {
			if !record.Success {
				delete(desiredActionRecordsMem, key)
				removedFailures++
			}
		}
		if removedFailures > 0 {
			markDesiredActionRecordsDirtyLocked()
		}
		logf("agent version changed from %s to %s; preserved successful desired state records and released failed retries=%d", previous, Version, removedFailures)
	}
	if err != nil || previous != Version {
		_ = os.WriteFile(desiredStateVersionPath, []byte(Version+"\n"), 0644)
	}
}

func enqueueActionJob(job actionJob) {
	if job.enqueuedAt.IsZero() {
		job.enqueuedAt = time.Now()
	}
	if job.protectedPort == "" {
		job.protectedPort = protectActionPort(actionProtectedPort(job.action))
	}
	if pending := atomic.LoadInt64(&actionPendingCount); pending >= actionQueueBacklogLogThreshold {
		logRateLimited("action-queue-backlog", agentReportLogInterval, "action queue backlog pendingActions=%d queued=%d ingress=%d capacity=%d next=%s", pending, len(actionQueue), actionIngress.len(), actionQueueCapacity, actionLogSummary(job.action))
	}
	if actionIngress.len() >= actionIngressCapacity {
		logRateLimited("action-ingress-capacity", agentReportLogInterval, "action ingress at capacity ingress=%d capacity=%d workerQueue=%d; independent new actions wait for space, pending keys still coalesce", actionIngress.len(), actionIngressCapacity, len(actionQueue))
	}
	depth, replaced := actionIngress.push(job)
	if replaced != nil {
		finishActionJob(*replaced)
	}
	signalChan(actionIngressWakeCh)
	signalChan(actionWorkerScaleCh)
	if depth >= actionQueueCapacity {
		logRateLimited("action-ingress-backlog", agentReportLogInterval, "action ingress backlog pendingActions=%d ingress=%d capacity=%d workerQueue=%d; ingress is bounded with producer backpressure", atomic.LoadInt64(&actionPendingCount), depth, actionIngressCapacity, len(actionQueue))
	}
}

func currentActionWorkerStopCh() chan struct{} {
	actionWorkerStopMu.Lock()
	defer actionWorkerStopMu.Unlock()
	return actionWorkerStopCh
}

func actionWorkerStopped() bool {
	select {
	case <-currentActionWorkerStopCh():
		return true
	default:
		return false
	}
}

func stopActionWorkersAndWait(timeout time.Duration) bool {
	actionWorkerStopMu.Lock()
	select {
	case <-actionWorkerStopCh:
	default:
		close(actionWorkerStopCh)
	}
	actionWorkerStopMu.Unlock()
	signalChan(actionIngressWakeCh)
	signalChan(actionWorkerScaleCh)
	done := make(chan struct{})
	go func() {
		actionWorkerInFlightWG.Wait()
		close(done)
	}()
	if timeout <= 0 {
		<-done
		return true
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func actionWorker() {
	go actionDispatcherLoop()
	startActionWorkerLoops(min(max(actionWorkerBaseConcurrency, 1), actionWorkerConcurrency))
	go actionWorkerScaler()
}

func actionDispatcherLoop() {
	stopCh := currentActionWorkerStopCh()
	for !agentShuttingDown.Load() {
		job, ok := actionIngress.pop()
		if !ok {
			select {
			case <-stopCh:
				return
			case <-actionIngressWakeCh:
				continue
			}
		}
		if isOlderAction(job.action, false) || agentShuttingDown.Load() {
			finishActionJob(job)
			continue
		}
		select {
		case actionQueue <- job:
		case <-stopCh:
			finishActionJob(job)
			return
		}
	}
}

func finishActionJob(job actionJob)         { finishActionJobOutcome(job, true) }
func finishUnqueuedActionJob(job actionJob) { finishActionJobOutcome(job, false) }

func finishActionJobOutcome(job actionJob, releasePending bool) {
	finalize := func() {
		job.result.complete(resolveFinalActionJobOutcome(job))
		if job.done != nil {
			close(job.done)
		}
		if !releasePending {
			return
		}
		releaseProtectedActionPort(job.protectedPort)
		releaseQueuedAction(job.action)
		if atomic.AddInt64(&actionPendingCount, -1) == 0 {
			wakeHeartbeat()
		}
	}
	if !job.resultReady && (len(job.prerequisites) > 0 || len(job.resultPrereqs) > 0) {
		go finalize()
		return
	}
	finalize()
}

func resolveFinalActionJobOutcome(job actionJob) bool {
	prerequisitesOK := true
	for _, ch := range job.prerequisites {
		if ch != nil {
			<-ch
		}
	}
	for _, prereq := range job.resultPrereqs {
		if !prereq.wait() {
			prerequisitesOK = false
		}
	}
	ok := job.resultReady && job.resultOK && prerequisitesOK
	if !job.resultReady && prerequisitesOK && !isOlderAction(job.action, false) &&
		sharedRuntimeOwnsDesiredActionListener(job.action) && desiredActionLocalRuntimeReady(job.action) {
		ok = true
		logf("action completion adopted ready shared runtime %s", actionLogSummary(job.action))
	}
	dependentOK := ok || (!job.resultReady && prerequisitesOK && (isOlderAction(job.action, false) || agentShuttingDown.Load() || agentSuperseded.Load() || actionWorkerStopped()))
	for _, prereq := range job.resultPrereqs {
		prereq.resolveDependent(dependentOK)
	}
	resolveActionJobHandoffResult(job, ok)
	return ok
}

func resolveActionJobHandoffResult(job actionJob, ok bool) {
	state := job.previousRuntime.handoffState
	if state == nil || job.action.HandoffOnly {
		return
	}
	fin := actionHandoffCommit
	if !ok {
		fin = actionHandoffRollback
	}
	finalizeActionHandoffState(job.action, state, fin)
}

type actionHandoffFinalization uint8

const (
	actionHandoffCommit actionHandoffFinalization = iota
	actionHandoffFinish
	actionHandoffRollback
)

func finalizeActionHandoffState(guard action, state *actionHandoffState, finalization actionHandoffFinalization) bool {
	if state == nil {
		return false
	}
	if unlock := acquireActionSerialLocks(actionSerialKeys(guard)); unlock != nil {
		defer unlock()
	}
	if isOlderAction(guard, false) {
		state.cancel()
		logf("runtime handoff finalization cancelled by newer desired state %s", actionLogSummary(guard))
		return false
	}
	finalizeActionHandoffStateUnlocked(state, finalization)
	return true
}

func finalizeActionHandoffStateUnlocked(state *actionHandoffState, finalization actionHandoffFinalization) {
	switch finalization {
	case actionHandoffCommit:
		state.runCommit()
	case actionHandoffFinish:
		state.finish()
	case actionHandoffRollback:
		state.runRollback()
	}
}

func sharedRuntimeOwnsDesiredActionListener(a action) bool {
	return sharedRuntimeOwnerForAction(a) != ""
}

func startActionWorkerLoops(count int) {
	for range count {
		go actionWorkerLoop(int(atomic.AddInt64(&actionWorkerStartedCount, 1)))
	}
}

func actionWorkerScaler() {
	stopCh := currentActionWorkerStopCh()
	for {
		select {
		case <-stopCh:
			return
		case _, ok := <-actionWorkerScaleCh:
			if !ok || agentShuttingDown.Load() {
				return
			}
		}
		pending, started := atomic.LoadInt64(&actionPendingCount), atomic.LoadInt64(&actionWorkerStartedCount)
		if pending <= started || started >= int64(actionWorkerConcurrency) {
			continue
		}
		target := min(max(pending, int64(actionWorkerBaseConcurrency)), int64(actionWorkerConcurrency))
		if add := int(target - started); add > 0 {
			startActionWorkerLoops(add)
			logf("action workers scaled pendingActions=%d workers=%d/%d", pending, target, actionWorkerConcurrency)
		}
	}
}

func actionWorkerLoop(workerID int) {
	stopCh := currentActionWorkerStopCh()
	for {
		select {
		case <-stopCh:
			return
		case job, ok := <-actionQueue:
			if !ok {
				return
			}
			if agentShuttingDown.Load() || agentSuperseded.Load() {
				finishActionJob(job)
				return
			}
			actionWorkerInFlightWG.Add(1)
			runActionWorkerJob(workerID, job)
			actionWorkerInFlightWG.Done()
		}
	}
}

func runActionWorkerJob(workerID int, job actionJob) {
	if !job.enqueuedAt.IsZero() {
		if waited := time.Since(job.enqueuedAt); waited >= actionQueueSlowWaitThreshold {
			logRateLimited("action-queue-wait-slow", agentReportLogInterval, "action queue wait slow worker=%d waited=%s pendingActions=%d queued=%d %s", workerID, waited.Round(time.Millisecond), atomic.LoadInt64(&actionPendingCount), len(actionQueue), actionLogSummary(job.action))
		}
	}
	defer func() { finishActionJob(job) }()
	if agentShuttingDown.Load() || agentSuperseded.Load() || isOlderAction(job.action, false) {
		return
	}
	if !waitForActionPrerequisites(job) {
		logf("action prerequisite failed; skipping %s", actionLogSummary(job.action))
		return
	}
	if agentShuttingDown.Load() || agentSuperseded.Load() || isOlderAction(job.action, false) {
		return
	}
	releaseRuntimeGate := acquireSharedRuntimeSyncGate(job.action)
	if releaseRuntimeGate != nil {
		var once sync.Once
		release := releaseRuntimeGate
		releaseRuntimeGate = func() { once.Do(release) }
		defer releaseRuntimeGate()
	}
	unlock, current := acquireCurrentActionSerialLocks(job.action)
	if !current {
		return
	}
	if unlock != nil {
		defer unlock()
	}
	if agentShuttingDown.Load() || agentSuperseded.Load() {
		return
	}
	started := time.Now()
	ok := handleActionJobWithRuntimeSnapshot(job.cfg, job.action, releaseRuntimeGate, &job.previousRuntime, job.result)
	job.resultOK, job.resultReady = ok, true
	if ok {
		rememberDesiredActionApplied(job.action)
	}
	elapsed := time.Since(started)
	if elapsed >= actionSlowHandleThreshold {
		logRateLimited("action-handle-slow:"+actionDiagnosticKey(job.action), agentReportLogInterval, "action handle slow worker=%d duration=%s ok=%v pendingActions=%d queued=%d %s", workerID, elapsed.Round(time.Millisecond), ok, atomic.LoadInt64(&actionPendingCount), len(actionQueue), actionLogSummary(job.action))
	}
	if !ok && !agentSuperseded.Load() {
		logRateLimited("action-handle-failed:"+actionDiagnosticKey(job.action), agentReportLogInterval, "action handle failed worker=%d duration=%s pendingActions=%d queued=%d %s", workerID, elapsed.Round(time.Millisecond), atomic.LoadInt64(&actionPendingCount), len(actionQueue), actionLogSummary(job.action))
	}
	if job.desiredKey != "" && job.desiredSignature != "" {
		rememberDesiredActionResult(job.desiredKey, job.desiredSignature, ok)
	}
}

func isSharedRuntimeSyncAction(a action) bool {
	if strings.TrimSpace(a.StatusType) != "runtime" {
		return false
	}
	ft := strings.TrimSpace(a.ForwardType)
	return ft == "gost-runtime-sync" || ft == "realm-tunnel-sync"
}

func prepareDesiredActionJobs(jobs []actionJob) []actionJob {
	return prepareDesiredActionJobsWithOwnerResolver(jobs, localForwardTypeForAction)
}

func prepareDesiredActionJobsWithOwnerResolver(jobs []actionJob, resolveOwner func(action) string) []actionJob {
	if len(jobs) < 2 {
		return jobs
	}
	sharedRuntimeJobs, remainingJobs := make([]actionJob, 0, 2), make([]actionJob, 0, len(jobs))
	for _, job := range jobs {
		if isSharedRuntimeSyncAction(job.action) {
			if job.result == nil {
				job.result = newActionJobResult()
			}
			sharedRuntimeJobs = append(sharedRuntimeJobs, job)
			continue
		}
		remainingJobs = append(remainingJobs, job)
	}
	if len(sharedRuntimeJobs) == 0 {
		return jobs
	}
	previousForwardTypes := make([]string, len(remainingJobs))
	sharedRuntimeTransitions := map[string]map[string]bool{}
	for i := range remainingJobs {
		job := &remainingJobs[i]
		prevFT := strings.TrimSpace(job.previousRuntime.forwardType)
		if prevFT == "" && resolveOwner != nil {
			prevFT = resolveOwner(job.action)
		}
		previousForwardTypes[i] = prevFT
		if !actionJobNeedsPreRuntimeHandoff(*job) {
			continue
		}
		prevOwner, desiredOwner := sharedRuntimeOwnerForForwardType(prevFT), sharedRuntimeOwnerForAction(job.action)
		if prevOwner == "" || desiredOwner == "" || prevOwner == desiredOwner {
			continue
		}
		if sharedRuntimeTransitions[prevOwner] == nil {
			sharedRuntimeTransitions[prevOwner] = map[string]bool{}
		}
		sharedRuntimeTransitions[prevOwner][desiredOwner] = true
	}
	var handoffJobs []actionJob
	for i := range remainingJobs {
		job := &remainingJobs[i]
		var relevant []int
		for rIdx := range sharedRuntimeJobs {
			if sharedRuntimeActionRequiredBy(sharedRuntimeJobs[rIdx].action, job.action, previousForwardTypes[i]) {
				relevant = append(relevant, rIdx)
			}
		}
		if len(relevant) == 0 {
			continue
		}
		for _, rIdx := range relevant {
			rt := &sharedRuntimeJobs[rIdx]
			if rt.done != nil {
				job.prerequisites = append(job.prerequisites, rt.done)
			}
			job.resultPrereqs = append(job.resultPrereqs, rt.result)
			rt.result.addDependent()
		}
		if !actionJobNeedsPreRuntimeHandoff(*job) {
			continue
		}
		result, handoffAction := newActionJobResult(), job.action
		handoffAction.HandoffOnly = true
		handoffJobs = append(handoffJobs, actionJob{cfg: job.cfg, action: handoffAction, previousRuntime: job.previousRuntime, done: make(chan struct{}), result: result})
		for _, rIdx := range relevant {
			sharedRuntimeJobs[rIdx].resultPrereqs = append(sharedRuntimeJobs[rIdx].resultPrereqs, result)
			result.addDependent()
		}
		handoffGuard, handoffState := job.action, job.previousRuntime.handoffState
		result.setFinalizers(nil, func() { finalizeActionHandoffState(handoffGuard, handoffState, actionHandoffRollback) })
	}
	linkStoppingExitRuntimeTransitions(sharedRuntimeJobs, sharedRuntimeTransitions)
	linkOneWaySharedRuntimeTransitions(sharedRuntimeJobs, sharedRuntimeTransitions)
	ordered := make([]actionJob, 0, len(handoffJobs)+len(sharedRuntimeJobs)+len(remainingJobs))
	return append(append(append(ordered, handoffJobs...), sharedRuntimeJobs...), remainingJobs...)
}

func decodeManagedConfigContent(a action, matchSvc, matchSuffix string) ([]byte, bool) {
	for _, cfg := range a.ManagedConfigs {
		if strings.TrimSpace(cfg.ServiceName) != matchSvc && !strings.HasSuffix(strings.TrimSpace(cfg.Path), matchSuffix) {
			continue
		}
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(cfg.ContentBase64))
		return raw, err == nil
	}
	return nil, false
}

func gostTunnelExitServicesPresent(a action) (bool, bool) {
	raw, ok := decodeManagedConfigContent(a, "justforward-tunnel-runtime", "/tunnel-gost.json")
	if !ok {
		return false, false
	}
	var doc struct {
		Services []json.RawMessage `json:"services"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return false, false
	}
	return len(doc.Services) > 0, true
}

func realmTunnelExitEndpointsPresent(a action) (bool, bool) {
	raw, ok := decodeManagedConfigContent(a, "justforward-realm-tunnel-exit", "/tunnel-exit.toml")
	return ok && strings.Contains(string(raw), "[[endpoints]]"), ok
}

func linkStoppingExitRuntimeTransitions(runtimeJobs []actionJob, transitions map[string]map[string]bool) {
	gostIndex, realmIndex := -1, -1
	for i := range runtimeJobs {
		switch strings.TrimSpace(runtimeJobs[i].action.ForwardType) {
		case "gost-runtime-sync":
			gostIndex = i
		case "realm-tunnel-sync":
			realmIndex = i
		}
	}
	if gostIndex < 0 || realmIndex < 0 {
		return
	}
	gostActive, gostKnown := gostTunnelExitServicesPresent(runtimeJobs[gostIndex].action)
	realmActive, realmKnown := realmTunnelExitEndpointsPresent(runtimeJobs[realmIndex].action)
	if !gostKnown || !realmKnown || gostActive == realmActive {
		return
	}
	stoppingOwner, startingOwner := "gost-runtime-sync", "realm-tunnel-sync"
	if gostActive {
		stoppingOwner, startingOwner = "realm-tunnel-sync", "gost-runtime-sync"
	}
	if transitions[startingOwner][stoppingOwner] {
		return
	}
	if transitions[stoppingOwner] == nil {
		transitions[stoppingOwner] = map[string]bool{}
	}
	transitions[stoppingOwner][startingOwner] = true
}

func linkOneWaySharedRuntimeTransitions(runtimeJobs []actionJob, transitions map[string]map[string]bool) {
	indexes := make(map[string]int, len(runtimeJobs))
	for i := range runtimeJobs {
		indexes[strings.TrimSpace(runtimeJobs[i].action.ForwardType)] = i
	}
	for prevOwner, desiredOwners := range transitions {
		prevIdx, ok := indexes[prevOwner]
		if !ok {
			continue
		}
		for desiredOwner := range desiredOwners {
			desiredIdx, ok := indexes[desiredOwner]
			if !ok || desiredIdx == prevIdx || transitions[desiredOwner][prevOwner] {
				continue
			}
			prevJob, desiredJob := &runtimeJobs[prevIdx], &runtimeJobs[desiredIdx]
			if prevJob.done != nil && !actionJobHasDonePrerequisite(*desiredJob, prevJob.done) {
				desiredJob.prerequisites = append(desiredJob.prerequisites, prevJob.done)
			}
			if prevJob.result != nil && !slices.Contains(desiredJob.resultPrereqs, prevJob.result) {
				desiredJob.resultPrereqs = append(desiredJob.resultPrereqs, prevJob.result)
				prevJob.result.addDependent()
			}
		}
	}
}

func actionJobHasDonePrerequisite(job actionJob, prerequisite <-chan struct{}) bool {
	return slices.Contains(job.prerequisites, prerequisite)
}

func actionJobNeedsPreRuntimeHandoff(job actionJob) bool {
	return actionJobNeedsPreRuntimeHandoffWithListenerProbe(job, func(a action) bool {
		return !desiredActionLocalRuntimeReady(a) && unknownManagedListenerCleanupNeeded(effectiveActionListenPort(a), a.Protocol)
	})
}

func actionJobNeedsPreRuntimeHandoffWithListenerProbe(job actionJob, needsCleanup func(action) bool) bool {
	a := job.action
	if strings.TrimSpace(a.Op) != "apply" || !actionNeedsSharedRuntimePhase(a) || !validActionPort(a.SourcePort) {
		return false
	}
	if sharedRuntimeOwnsDesiredActionListener(a) && needsCleanup != nil && needsCleanup(a) {
		return true
	}
	prev := job.previousRuntime
	if !prev.valid {
		return actionNeedsPreRuntimeHandoff(a)
	}
	if prev.tunnel {
		return tunnelActionNeedsPreRuntimeHandoff(a, prev.tunnelID, prev.forwardType)
	}
	return ruleActionNeedsPreRuntimeHandoff(a, prev.ruleID, prev.forwardType, prev.tunnelID, prev.protocol, prev.hasProtocol)
}

func localForwardTypeForAction(a action) string {
	snapshot := captureLocalActionRuntimeSnapshot(a)
	ft := strings.TrimSpace(snapshot.forwardType)
	if !snapshot.valid || ft == "" {
		if sharedRuntimeOwnsDesiredActionListener(a) {
			return activeSharedRuntimeForwardType(a.SourcePort, a.Protocol)
		}
		return ft
	}
	if ft != strings.TrimSpace(a.ForwardType) || desiredActionLocalRuntimeReady(a) {
		return ft
	}
	if owner := activeSharedRuntimeForwardType(a.SourcePort, a.Protocol); owner != "" {
		return owner
	}
	return ft
}

func captureLocalActionRuntimeSnapshot(a action) localActionRuntimeSnapshot {
	if !validActionPort(a.SourcePort) || strings.TrimSpace(a.StatusType) == "runtime" {
		return localActionRuntimeSnapshot{}
	}
	port := strconv.Itoa(a.SourcePort)
	if strings.TrimSpace(a.StatusType) == "tunnel" || (a.TunnelID > 0 && a.RuleID <= 0) {
		s := localActionRuntimeSnapshot{
			tunnel: true, tunnelID: readTunnelIDByPort(port),
			forwardType: strings.TrimSpace(readTunnelForwardTypeByPort(port)), handoffState: &actionHandoffState{},
		}
		s.valid = s.tunnelID > 0 || s.forwardType != ""
		return s
	}
	_, _, protocol, hasProtocol := readTargetInfo(port)
	s := localActionRuntimeSnapshot{
		ruleID: readRuleIDByPort(port), tunnelID: readRuleTunnelIDByPort(port),
		forwardType: strings.TrimSpace(readForwardTypeByPort(port)), protocol: protocol,
		hasProtocol: hasProtocol, handoffState: &actionHandoffState{},
	}
	s.valid = s.ruleID > 0 || s.forwardType != ""
	return s
}

func activeSharedRuntimeForwardType(port int, protocol string) string {
	if !validActionPort(port) {
		return ""
	}
	if len(managedGostConfigPathsForListenPortProtocol(port, protocol)) > 0 {
		return "gost"
	}
	for _, cfg := range managedRuntimeConfigs() {
		if managedRuntimeConfigUsesPort(cfg.path, port) {
			return "gost"
		}
	}
	return ""
}

func sharedRuntimeOwnerForForwardType(forwardType string) string {
	switch strings.TrimSpace(forwardType) {
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return "gost-runtime-sync"
	default:
		return ""
	}
}

func sharedRuntimeOwnerForAction(a action) string {
	if strings.TrimSpace(a.ForwardType) == "guard" {
		return sharedRuntimeOwnerForForwardType(a.RuntimeBackendForwardType)
	}
	return sharedRuntimeOwnerForForwardType(a.ForwardType)
}

func sharedRuntimeActionRequiredBy(runtimeAction, dependent action, previousForwardType string) bool {
	if !isSharedRuntimeSyncAction(runtimeAction) || strings.TrimSpace(dependent.StatusType) == "runtime" {
		return false
	}
	rt := strings.TrimSpace(runtimeAction.ForwardType)
	return rt == sharedRuntimeOwnerForAction(dependent) || rt == sharedRuntimeOwnerForForwardType(previousForwardType)
}

func actionNeedsPreRuntimeHandoff(a action) bool {
	if strings.TrimSpace(a.Op) != "apply" || !actionNeedsSharedRuntimePhase(a) || !validActionPort(a.SourcePort) {
		return false
	}
	port := strconv.Itoa(a.SourcePort)
	if strings.TrimSpace(a.StatusType) == "tunnel" || (a.TunnelID > 0 && a.RuleID <= 0) {
		return tunnelActionNeedsPreRuntimeHandoff(a, readTunnelIDByPort(port), strings.TrimSpace(readTunnelForwardTypeByPort(port)))
	}
	if a.RuleID <= 0 {
		return false
	}
	_, _, localProtocol, hasLocalProtocol := readTargetInfo(port)
	return ruleActionNeedsPreRuntimeHandoff(a, readRuleIDByPort(port), strings.TrimSpace(readForwardTypeByPort(port)), readRuleTunnelIDByPort(port), localProtocol, hasLocalProtocol)
}

func tunnelActionNeedsPreRuntimeHandoff(a action, localTunnelID int, localForwardType string) bool {
	localFT := strings.TrimSpace(localForwardType)
	return localTunnelID > 0 && (localTunnelID != a.TunnelID || (localFT != "" && localFT != strings.TrimSpace(a.ForwardType)))
}

func ruleActionNeedsPreRuntimeHandoff(a action, localRuleID int, localForwardType string, localTunnelID int, localProtocol string, hasLocalProtocol bool) bool {
	localFT := strings.TrimSpace(localForwardType)
	return localRuleID > 0 && (localRuleID != a.RuleID ||
		(localFT != "" && localFT != strings.TrimSpace(a.ForwardType)) ||
		(localTunnelID != a.TunnelID && (localTunnelID > 0 || a.TunnelID > 0)) ||
		(hasLocalProtocol && normalizeRuntimeProtocol(localProtocol) != normalizeRuntimeProtocol(a.Protocol)))
}

func actionNeedsSharedRuntimePhase(a action) bool {
	if strings.TrimSpace(a.StatusType) == "runtime" || !validActionPort(a.SourcePort) {
		return false
	}
	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat", "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop", "guard":
		return true
	default:
		return false
	}
}

func waitForActionPrerequisites(job actionJob) bool {
	if len(job.prerequisites) == 0 && len(job.resultPrereqs) == 0 {
		return true
	}
	startedAt := time.Now()
	for _, ch := range job.prerequisites {
		if ch != nil {
			<-ch
		}
	}
	ok := true
	for _, res := range job.resultPrereqs {
		if !res.wait() {
			ok = false
		}
	}
	if waited := time.Since(startedAt); waited >= actionQueueSlowWaitThreshold {
		logRateLimited("action-runtime-prerequisite-wait", agentReportLogInterval, "action runtime prerequisite wait duration=%s %s", waited.Round(time.Millisecond), actionLogSummary(job.action))
	}
	return ok
}

func acquireSharedRuntimeSyncGate(a action) func() {
	if strings.TrimSpace(a.StatusType) == "runtime" {
		if strings.TrimSpace(a.ForwardType) == "gost-runtime-sync" {
			sharedGostRuntimeSyncGate.Lock()
			return sharedGostRuntimeSyncGate.Unlock
		}
		return nil
	}
	if sharedRuntimeOwnerForAction(a) == "gost-runtime-sync" {
		sharedGostRuntimeSyncGate.RLock()
		return sharedGostRuntimeSyncGate.RUnlock
	}
	return nil
}

func actionSerialKeys(a action) []string {
	if strings.TrimSpace(a.StatusType) == "runtime" {
		return []string{"runtime:" + runtimeActionKey(a)}
	}
	keys := make([]string, 0, 3)
	if a.RuleID > 0 {
		keys = append(keys, fmt.Sprintf("rule:%d", a.RuleID))
	} else if a.TunnelID > 0 {
		keys = append(keys, fmt.Sprintf("tunnel:%d", a.TunnelID))
	}
	if validActionPort(a.SourcePort) {
		keys = append(keys, fmt.Sprintf("port:%d", a.SourcePort))
	}
	keys = append(keys, accessLimitActionSerialKeys(a)...)
	sort.Strings(keys)
	return keys
}

func acquireCurrentActionSerialLocks(a action) (func(), bool) {
	unlock := acquireActionSerialLocks(actionSerialKeys(a))
	if isOlderAction(a, false) {
		if unlock != nil {
			unlock()
		}
		return nil, false
	}
	return unlock, true
}

func acquireActionSerialLocks(keys []string) func() {
	if len(keys) == 0 {
		return nil
	}
	normalized := make([]string, 0, len(keys))
	for _, key := range keys {
		if key = strings.TrimSpace(key); key != "" {
			normalized = append(normalized, key)
		}
	}
	slices.Sort(normalized)
	unique := slices.Compact(normalized)
	if len(unique) == 0 {
		return nil
	}
	unlocks := make([]func(), 0, len(unique))
	for _, key := range unique {
		unlocks = append(unlocks, acquireActionSerialLock(key))
	}
	return func() {
		for i := len(unlocks) - 1; i >= 0; i-- {
			unlocks[i]()
		}
	}
}

func acquireActionSerialLock(key string) func() {
	if key = strings.TrimSpace(key); key == "" {
		return nil
	}
	actionSerialMu.Lock()
	lock := actionSerialLocks[key]
	if lock == nil {
		lock = &actionSerialLock{}
		actionSerialLocks[key] = lock
	}
	lock.refs++
	actionSerialMu.Unlock()

	startedAt := time.Now()
	lock.mu.Lock()
	if waited := time.Since(startedAt); waited >= actionQueueSlowWaitThreshold {
		logRateLimited("action-serial-wait:"+key, agentReportLogInterval, "action serial wait slow key=%s waited=%s", key, waited.Round(time.Millisecond))
	}
	return func() {
		lock.mu.Unlock()
		actionSerialMu.Lock()
		if lock.refs--; lock.refs <= 0 {
			delete(actionSerialLocks, key)
		}
		actionSerialMu.Unlock()
	}
}

func actionProtectedPort(a action) string {
	if !validActionPort(a.SourcePort) || strings.TrimSpace(a.StatusType) == "runtime" {
		return ""
	}
	return actionPortProtocolKey(a.SourcePort, a.Protocol)
}

func validActionPort(port int) bool { return port > 0 && port <= 65535 }

func protectActionPort(port string) string {
	if port = strings.TrimSpace(port); port == "" {
		return ""
	}
	protectedActionPortMu.Lock()
	protectedActionPorts[port]++
	protectedActionPortMu.Unlock()
	return port
}

func releaseProtectedActionPort(port string) {
	if port = strings.TrimSpace(port); port == "" {
		return
	}
	protectedActionPortMu.Lock()
	if protectedActionPorts[port] <= 1 {
		delete(protectedActionPorts, port)
	} else {
		protectedActionPorts[port]--
	}
	protectedActionPortMu.Unlock()
}

func snapshotProtectedActionPorts() map[string]bool {
	protectedActionPortMu.Lock()
	defer protectedActionPortMu.Unlock()
	if len(protectedActionPorts) == 0 {
		return nil
	}
	ports := make(map[string]bool, len(protectedActionPorts))
	for port := range protectedActionPorts {
		ports[port] = true
	}
	return ports
}

func markRuntimeActionQueued() {
	atomic.AddInt64(&actionPendingCount, 1)
	runtimeActionEpoch.Add(1)
}

func waitForActionBatch(done []<-chan struct{}, timeout time.Duration) bool {
	if len(done) == 0 {
		return true
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	completed := 0
	for _, ch := range done {
		if ch == nil {
			continue
		}
		select {
		case <-ch:
			completed++
		case <-timer.C:
			logf("selftest action wait timeout completed=%d total=%d timeout=%s", completed, len(done), timeout)
			return false
		}
	}
	return true
}

func logActionDuplicateSkip(a action, key string) {
	pending := atomic.LoadInt64(&actionPendingCount)
	if agentVerboseLogs {
		logf("action queue duplicate skip key=%s pendingActions=%d %s", key, pending, actionLogSummary(a))
	} else if pending >= actionQueueBacklogLogThreshold {
		logRateLimited("action-queue-duplicate:"+key, agentReportLogInterval, "action queue duplicate skip key=%s pendingActions=%d queued=%d %s", key, pending, len(actionQueue), actionLogSummary(a))
	}
}

func actionLogSummary(a action) string {
	return fmt.Sprintf("op=%s statusType=%s rule=%d tunnel=%d port=%d forwardType=%s protocol=%s issuedAt=%d",
		strings.TrimSpace(a.Op), strings.TrimSpace(a.StatusType), a.RuleID, a.TunnelID, a.SourcePort, strings.TrimSpace(a.ForwardType), strings.TrimSpace(a.Protocol), a.IssuedAt)
}

func actionDiagnosticKey(a action) string {
	if key := actionQueueKey(a); key != "" {
		return key
	}
	st := strings.TrimSpace(a.StatusType)
	if st == "" {
		st = "unknown"
	}
	return fmt.Sprintf("%s:%s:%d:%d:%d", st, strings.TrimSpace(a.Op), a.RuleID, a.TunnelID, a.SourcePort)
}

func compareActionGeneration(a, b action) int {
	if a.ConfigRevision > 0 || b.ConfigRevision > 0 {
		if a.ConfigRevision <= 0 {
			return -1
		}
		if b.ConfigRevision <= 0 {
			return 1
		}
		if c := cmp.Compare(a.ConfigRevision, b.ConfigRevision); c != 0 {
			return c
		}
	}
	return cmp.Compare(a.IssuedAt, b.IssuedAt)
}

func actionStaleKeys(a action) []string {
	statusType, isRemove := effectiveActionStatusType(a), strings.TrimSpace(a.Op) == "remove"
	if statusType == "runtime" {
		return []string{"runtime:" + runtimeActionKey(a)}
	}
	var keys []string
	if statusType == "tunnel" && a.TunnelID > 0 {
		keys = append(keys, fmt.Sprintf("tunnel:%d:%d", a.TunnelID, a.SourcePort))
		if !isRemove {
			keys = append(keys, fmt.Sprintf("tunnel:%d", a.TunnelID))
		}
	}
	if a.RuleID > 0 {
		keys = append(keys, fmt.Sprintf("rule:%d:%d:%d", a.RuleID, a.TunnelID, a.SourcePort), fmt.Sprintf("rule:%d:%d", a.RuleID, a.SourcePort))
		if !isRemove {
			keys = append(keys, fmt.Sprintf("rule:%d", a.RuleID))
		}
	}
	if validActionPort(a.SourcePort) {
		for _, proto := range runtimeProtocols(a.Protocol) {
			keys = append(keys, fmt.Sprintf("port:%d:%s", a.SourcePort, proto))
		}
	}
	return keys
}

func isOlderAction(a action, remember bool) bool {
	if a.IssuedAt <= 0 {
		return false
	}
	keys := actionStaleKeys(a)
	if len(keys) == 0 {
		return false
	}
	actionEpochMu.Lock()
	var latest action
	latestSet := false
	for _, key := range keys {
		ts, exists := latestActionIssuedAt[key]
		if !exists {
			delete(latestActionConfigRevision, key)
			continue
		}
		cand := action{IssuedAt: ts, ConfigRevision: latestActionConfigRevision[key]}
		if !latestSet || compareActionGeneration(cand, latest) > 0 {
			latest, latestSet = cand, true
		}
	}
	if remember {
		for _, key := range keys {
			existing := action{IssuedAt: latestActionIssuedAt[key], ConfigRevision: latestActionConfigRevision[key]}
			if _, exists := latestActionIssuedAt[key]; !exists || compareActionGeneration(a, existing) > 0 {
				latestActionIssuedAt[key], latestActionConfigRevision[key] = a.IssuedAt, a.ConfigRevision
			}
		}
		if !latestSet || compareActionGeneration(a, latest) > 0 {
			latest, latestSet = a, true
		}
	}
	actionEpochMu.Unlock()
	if latestSet && compareActionGeneration(a, latest) < 0 {
		logRateLimited("action-stale-drop", agentReportLogInterval, "action stale drop op=%s statusType=%s rule=%d tunnel=%d port=%d issuedAt=%d revision=%d latestIssuedAt=%d latestRevision=%d", a.Op, a.StatusType, a.RuleID, a.TunnelID, a.SourcePort, a.IssuedAt, a.ConfigRevision, latest.IssuedAt, latest.ConfigRevision)
		return true
	}
	return false
}

func actionQueueKey(a action) string {
	keys := actionStaleKeys(a)
	if len(keys) == 0 {
		return ""
	}
	key := strings.Join(keys, "|")
	if a.HandoffOnly {
		return "handoff:" + key
	}
	return key
}

func releaseQueuedAction(a action) {
	key := actionQueueKey(a)
	if key == "" || a.IssuedAt <= 0 {
		return
	}
	queuedActionMu.Lock()
	if queuedActionKeys[key] == a.IssuedAt && queuedActionConfigRevision[key] == a.ConfigRevision {
		delete(queuedActionKeys, key)
		delete(queuedActionConfigRevision, key)
	}
	queuedActionMu.Unlock()
}
