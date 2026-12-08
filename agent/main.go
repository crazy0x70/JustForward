package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

var Version = "dev"
var agentProcessStartedAt = time.Now()
var agentBootID = readAgentBootID()
var runtimeAgentToken atomic.Value
var encryptedResponseReplayMu sync.Mutex
var encryptedResponseReplay = make(map[string]time.Time)
var encryptedResponseClockMu sync.RWMutex
var encryptedResponseClock = make(map[string]time.Duration)

const selfUpgradeLockTimeout = 10 * time.Minute
const encryptedResponseReplayWindow = 5 * time.Minute
const encryptedResponseReplayCacheLimit = 4096
const encryptedResponseClockMaxOffset = 24 * time.Hour
const encryptedResponseClockHeader = "X-JustForward-Panel-Time"
const iperf3IdleTimeout = 3 * time.Minute
const selfTestIdlePollInterval = 60 * time.Second
const selfTestActivePollInterval = 2 * time.Second
const selfTestActiveWindow = 2 * time.Minute
const publicIPRefreshInterval = time.Minute
const heartbeatStaticReportInterval = 10 * time.Minute
const trafficCollectInterval = 3 * time.Second
const trafficCollectMaxInterval = 30 * time.Second
const countingChainRepairInitialDelay = 2 * time.Second
const countingChainRepairPace = 100 * time.Millisecond
const runtimeActionRefreshInterval = 30 * time.Minute
const agentLogRetention = 72 * time.Hour
const agentLogMaxBytes int64 = 8 * 1024 * 1024
const agentLogTailBytes int64 = 4 * 1024 * 1024
const agentLogMinimumTailBytes int64 = 256 * 1024
const agentLogDirectoryMaxBytes int64 = 64 * 1024 * 1024
const agentLogDirectoryTargetBytes int64 = 48 * 1024 * 1024
const agentLogSizeCheckInterval = 10 * time.Second
const agentLogRetentionCheckInterval = time.Hour
const agentMemoryCacheRetention = 24 * time.Hour
const agentReportLogMaxKeys = 2048
const agentSlowRequestThreshold = 1500 * time.Millisecond
const agentReportLogInterval = 30 * time.Second
const transientAgentCommLogInterval = 5 * time.Minute

// A successful heartbeat is useful when diagnosing a silent Agent, but it
// must not turn the normal heartbeat cadence into a log stream.  Anomalous
// responses use the shorter agentReportLogInterval below.
const agentHeartbeatSummaryLogInterval = 5 * time.Minute
const agentEventStreamReconnectMinDelay = 3 * time.Second
const agentEventStreamReconnectMaxDelay = 30 * time.Second
const agentEventStreamStableResetInterval = 5 * time.Minute
const agentEventStreamInactivityTimeout = 75 * time.Second
const agentEventStreamMaxTokenBytes = 8 * 1024 * 1024
const actionBacklogKeepaliveInterval = 10 * time.Second
const agentPresenceInterval = 5 * time.Second
const agentPresenceMinInterval = 2 * time.Second
const agentPresenceMaxInterval = 5 * time.Second
const agentFullHeartbeatInterval = 5 * time.Minute
const agentIdleHeartbeatIntervalSeconds = 60
const agentInteractiveHeartbeatMaxIntervalSeconds = 3
const agentHeartbeatRetryMinInterval = 5 * time.Second
const agentHeartbeatRetryMaxInterval = 30 * time.Second
const agentHeartbeatRetryLimit = 4
const agentHeartbeatRetryCooldown = time.Minute
const agentMetricsSchedulerResolution = 5 * time.Second
const agentForwardGroupHealthProbeMaxInterval = 30 * time.Second
const actionQueueCapacity = 4096

// 动作 worker 从基础并发起步，积压时自动扩容到上限。空闲 worker 只阻塞等待队列，
// 不消耗 CPU；状态上报由独立批处理器完成，因此 worker 只负责实际转发动作。
var actionWorkerBaseConcurrency = resolveActionWorkerBaseConcurrency()
var actionWorkerConcurrency = resolveActionWorkerMaxConcurrency()
var actionWorkerStartedCount int64

func resolveActionWorkerBaseConcurrency() int {
	cores := runtime.NumCPU()
	workers := cores * 2
	if workers < 8 {
		workers = 8
	}
	if workers > 16 {
		workers = 16
	}
	return workers
}

func resolveActionWorkerMaxConcurrency() int {
	workers := runtime.NumCPU() * 8
	if workers < 16 {
		workers = 16
	}
	if workers > 64 {
		workers = 64
	}
	if workers < actionWorkerBaseConcurrency {
		workers = actionWorkerBaseConcurrency
	}
	return workers
}

const actionQueueBacklogLogThreshold = 50
const actionQueueSlowWaitThreshold = 3 * time.Second
const actionSlowHandleThreshold = 15 * time.Second
const actionShellTimeout = 90 * time.Second
const actionShellSlowThreshold = 5 * time.Second
const shellInlineMaxBytes = 8 * 1024
const protocolGuardSampleMaxBytes = 512
const protocolGuardTLSMinRecordSize = 64
const protocolGuardSOCKS5MaxMethods = 16
const protocolGuardUDPIdleTimeout = 2 * time.Minute

// Each UDP session owns a socket, goroutine and maximum-size datagram buffer.
// Bound each rule so a source flood cannot reserve hundreds of megabytes before cleanup.
const protocolGuardUDPMaxSessions = 512

// Protocol guard copies use 32 KiB chunks while UDP packets may be almost
// 64 KiB. Keep the bucket burst large enough for either without allowing an
// unbounded one-time burst when a very high rate is configured.
const protocolGuardRateBurstMin = 64 * 1024
const protocolGuardRateBurstMax = 1024 * 1024
const protocolGuardRateWaitChunk = 16 * 1024

// Protocol-block notifications are advisory: the local Guard already blocks
// the connection. Keep panel reporting bounded when the panel is unavailable
// or a scanner opens many blocked connections at once.
const protocolBlockReportQueueSize = 32
const protocolBlockReportCooldown = 30 * time.Second
const protocolBlockReportStateMaxKeys = 2048
const agentVerboseEnv = "JUSTFORWARD_AGENT_VERBOSE_LOG"

var agentLogDir = "/var/log/justforward-agent"
var agentLogPath = agentLogDir + "/agent-go.log"

const defaultConfigPath = "/etc/justforward/agent/config.json"
const legacyConfigPath = "/etc/justforward-agent/config.json"
const runtimeServiceName = "justforward-runtime"
const tunnelRuntimeServiceName = "justforward-tunnel-runtime"

var runtimeConfigPath = "/etc/justforward/runtime/gost.json"
var tunnelRuntimeConfigPath = "/etc/justforward/runtime/tunnel-gost.json"

const legacyGostServiceName = "justforward-gost"
const legacyTunnelServiceName = "justforward-tunnels"
const legacyGostConfigPath = "/etc/justforward-gost/config.json"
const legacyTunnelConfigPath = "/etc/justforward-tunnels/config.json"
const legacyRuntimeConfigPath = "/etc/justforward-runtime/config.json"
const legacyTunnelRuntimeConfigPath = "/etc/justforward-tunnel-runtime/config.json"

var desiredStateRecordPath = "/var/lib/justforward-agent/desired_state_records.json"
var desiredStateVersionPath = "/var/lib/justforward-agent/desired_state_agent_version"

var upgradeStarted int32
var upgradeStartedAt int64
var agentShuttingDown atomic.Bool

func beginAgentShutdown() {
	agentShuttingDown.Store(true)
	// Stop control-plane work in memory without writing retired-installations/<id>
	// so a foreground syscall.Exec self-upgrade reuses the same installation identity.
	agentSuperseded.Store(true)
}

var protocolGuardMu sync.Mutex
var protocolGuards = map[string]*protocolGuardServer{}
var protocolGuardsClosed bool
var protocolGuardSyncMu sync.Mutex
var protocolGuardSyncGeneration atomic.Uint64
var protocolGuardSyncWaitMu sync.Mutex
var protocolGuardRateMu sync.Mutex
var protocolGuardRates = map[protocolGuardRateKey]*protocolGuardSharedRateLimiter{}
var failoverControlMu sync.Mutex
var failoverMu sync.Mutex
var failoverProxies = map[string]*failoverProxy{}
var failoverProxiesClosed bool
var lastTCPingAt time.Time
var tcpingScheduleMu sync.Mutex
var agentMetricsWakeCh = make(chan struct{}, 1)
var agentMetricsForceTCPing atomic.Bool
var agentLogMu sync.Mutex
var agentLogSizePrunedAt time.Time
var agentLogRetentionPrunedAt time.Time
var agentLogMaintenanceOnce sync.Once
var activeConfigPath string
var runtimePanelURL atomic.Value
var actionQueue = make(chan actionJob, actionQueueCapacity)
var actionEpochMu sync.Mutex
var latestActionIssuedAt = map[string]int64{}

// latestActionConfigRevision is kept separately so existing tests and legacy
// callers that reset latestActionIssuedAt remain source-compatible.
var latestActionConfigRevision = map[string]int64{}
var desiredRunningRuleMu sync.Mutex
var desiredRunningRulesByPort = map[string]runningRule{}
var desiredRunningRulesByRulePort = map[string]runningRule{}
var iperf3Mu sync.Mutex
var iperf3Server *iperf3Process
var iperf3Closed bool
var dnsWatchMu sync.Mutex
var dnsWatchSnapshot = map[string][]string{}
var dnsWatchCandidates = map[string]dnsWatchCandidate{}
var dnsWatchRetiredSnapshots = map[string]dnsWatchRetiredSnapshot{}
var pendingDNSChanges []dnsChangeReport
var publicIPMu sync.Mutex
var publicIPv4Cache string
var publicIPv6Cache string
var publicIPCheckedAt time.Time
var publicIPRefreshRunning bool
var lastTrafficCollectAt time.Time
var nextTrafficCollectInterval = trafficCollectInterval
var trafficCollectMu sync.Mutex
var trafficCollectRunning bool
var cpuUsageMu sync.Mutex
var previousCPUTimes cpuTimes
var previousCPUReady bool
var countingChainMu sync.Mutex
var countingChainSignatures = map[string]string{}
var countingChainCheckedAt = map[string]time.Time{}
var countingChainRepairPending = map[string]bool{}
var countingChainRepairCleanup = map[string]bool{}
var countingChainRepairQueue = make(chan runningRule, actionQueueCapacity)
var countingChainRepairWorkersOnce sync.Once
var runtimeActionMu sync.Mutex
var runtimeActionCache = map[string]runtimeActionState{}
var runtimeProxyLogMu sync.Mutex
var runtimeProxyLogSignatures = map[string]string{}
var dnsWatchHostPattern = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9\-_.]*[A-Za-z0-9])?$`)
var agentReportLogMu sync.Mutex
var agentReportLogAt = map[string]time.Time{}
var agentMemoryPrunedAt time.Time
var actionPendingCount int64
var runtimeActionEpoch atomic.Uint64
var heartbeatWakeCh = make(chan struct{}, 1)
var heartbeatWakeFromSSE atomic.Bool // SSE 唤醒时置 true；主循环读取后清零
var heartbeatUrgentWakeFromSSE atomic.Bool
var heartbeatForceReconcileWake atomic.Bool
var heartbeatMetricsWake atomic.Bool
var lastMetricsHeartbeatAt atomic.Int64
var presenceNetworkMetricsRequested atomic.Bool
var agentEventStreamConnected atomic.Bool
var agentVerboseLogs = isEnvTruthy(os.Getenv(agentVerboseEnv))
var queuedActionMu sync.Mutex
var queuedActionKeys = map[string]int64{}

// queuedActionConfigRevision tracks the desired-state generation represented
// by a queued action. IssuedAt remains for backwards compatibility with
// legacy panel messages, but revision is the authoritative ordering signal
// when both are available.
var queuedActionConfigRevision = map[string]int64{}
var protectedActionPortMu sync.Mutex
var protectedActionPorts = map[string]int{}
var compactAgentReports atomic.Bool
var agentPresenceSupported atomic.Bool
var heartbeatStaticReport heartbeatStaticSnapshot
var heartbeatStateMu sync.Mutex
var heartbeatStateCache heartbeatStateSnapshot
var heartbeatStateSignatures = map[string]string{}
var localRuntimeStateMu sync.Mutex
var lastLocalRuntimeStateSignature string
var forceSendLocalRuntimeState = true

// readLocalRuntimeReadiness 的跨心跳缓存。
// TTL 5s：正常心跳间隔 30s，对数据新鲜度无影响；
// 在 SSE 唤醒风暴（churn）期间可消除重复的 ss/systemctl 调用。
const localRuntimeReadinessCacheTTL = 5 * time.Second

var localRuntimeReadinessCacheMu sync.Mutex
var localRuntimeReadinessCacheResult *localRuntimeReadiness
var localRuntimeReadinessCachedAt time.Time
var localRuntimeReadinessCacheInvalid bool

// Closing and replacing this channel broadcasts readiness invalidation to every
// waiter. A buffered single-value channel only wakes one worker and leaves the
// rest waiting for the polling interval.
var managedRuntimeListenReadyMu sync.Mutex
var managedRuntimeListenReadyCh = make(chan struct{})

func managedRuntimeListenReadySignal() <-chan struct{} {
	managedRuntimeListenReadyMu.Lock()
	defer managedRuntimeListenReadyMu.Unlock()
	return managedRuntimeListenReadyCh
}

func broadcastManagedRuntimeListenReady() {
	managedRuntimeListenReadyMu.Lock()
	close(managedRuntimeListenReadyCh)
	managedRuntimeListenReadyCh = make(chan struct{})
	managedRuntimeListenReadyMu.Unlock()
}

type actionJob struct {
	cfg                      Config
	action                   action
	previousRuntime          localActionRuntimeSnapshot
	done                     chan struct{}
	result                   *actionJobResult
	resultOK                 bool
	resultReady              bool
	dependentResultOK        bool
	dependentResultReady     bool
	handoffFinalizedByResult bool
	desiredKey               string
	desiredSignature         string
	enqueuedAt               time.Time
	protectedPort            string
	prerequisites            []<-chan struct{}
	resultPrereqs            []*actionJobResult
	dependentResults         []*actionJobResult
}

type localActionRuntimeSnapshot struct {
	valid        bool
	tunnel       bool
	ruleID       int
	tunnelID     int
	forwardType  string
	protocol     string
	hasProtocol  bool
	handoffState *actionHandoffState
}

type actionHandoffState struct {
	mu                      sync.Mutex
	once                    sync.Once
	commit                  func()
	rollback                func()
	stoppedSharedServices   []string
	stoppedSharedServiceSet map[string]bool
}

func (state *actionHandoffState) setFinalizers(commit, rollback func()) {
	if state == nil {
		return
	}
	state.mu.Lock()
	state.commit = commit
	state.rollback = rollback
	state.mu.Unlock()
}

func (state *actionHandoffState) registerStoppedSharedService(name string) bool {
	if state == nil {
		return false
	}
	name = sanitizeServiceName(name)
	if name == "" {
		return false
	}
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.stoppedSharedServiceSet == nil {
		state.stoppedSharedServiceSet = map[string]bool{}
	}
	if state.stoppedSharedServiceSet[name] {
		return false
	}
	state.stoppedSharedServiceSet[name] = true
	state.stoppedSharedServices = append(state.stoppedSharedServices, name)
	return true
}

func (state *actionHandoffState) runCommit() {
	if state == nil {
		return
	}
	state.mu.Lock()
	commit := state.commit
	state.mu.Unlock()
	state.once.Do(func() {
		if commit != nil {
			commit()
		}
	})
}

func (state *actionHandoffState) finish() {
	if state == nil {
		return
	}
	state.once.Do(func() {})
}

func (state *actionHandoffState) cancel() {
	if state == nil {
		return
	}
	state.once.Do(func() {})
}

func (state *actionHandoffState) runRollback() {
	if state == nil {
		return
	}
	state.mu.Lock()
	rollback := state.rollback
	stoppedSharedServices := append([]string(nil), state.stoppedSharedServices...)
	state.mu.Unlock()
	state.once.Do(func() {
		if rollback != nil {
			rollback()
		}
		for _, service := range stoppedSharedServices {
			restartManagedServiceProcessForHandoff(service)
		}
		if len(stoppedSharedServices) > 0 {
			invalidateLocalRuntimeReadinessCache()
			requestLocalRuntimeStateUpload()
		}
	})
}

type actionJobResult struct {
	done            chan struct{}
	once            sync.Once
	ok              atomic.Bool
	finalizerMu     sync.Mutex
	finalizerOnce   sync.Once
	dependentCount  int
	dependentFailed bool
	commitFn        func()
	rollbackFn      func()
}

func newActionJobResult() *actionJobResult {
	return &actionJobResult{done: make(chan struct{})}
}

func (result *actionJobResult) complete(ok bool) {
	if result == nil {
		return
	}
	result.once.Do(func() {
		result.ok.Store(ok)
		close(result.done)
	})
}

func (result *actionJobResult) wait() bool {
	if result == nil {
		return true
	}
	<-result.done
	return result.ok.Load()
}

func (result *actionJobResult) setFinalizers(commit, rollback func()) {
	if result == nil {
		return
	}
	result.finalizerMu.Lock()
	result.commitFn = commit
	result.rollbackFn = rollback
	result.finalizerMu.Unlock()
}

func (result *actionJobResult) addDependent() {
	if result == nil {
		return
	}
	result.finalizerMu.Lock()
	result.dependentCount++
	result.finalizerMu.Unlock()
}

func (result *actionJobResult) hasDependents() bool {
	if result == nil {
		return false
	}
	result.finalizerMu.Lock()
	defer result.finalizerMu.Unlock()
	return result.dependentCount > 0
}

func (result *actionJobResult) resolveDependent(ok bool) {
	if result == nil {
		return
	}
	result.finalizerMu.Lock()
	if result.dependentCount <= 0 {
		result.finalizerMu.Unlock()
		return
	}
	if !ok {
		result.dependentFailed = true
	}
	result.dependentCount--
	ready := result.dependentCount == 0
	failed := result.dependentFailed
	commit := result.commitFn
	rollback := result.rollbackFn
	result.finalizerMu.Unlock()
	if !ready {
		return
	}
	result.finalizerOnce.Do(func() {
		if failed {
			if rollback != nil {
				rollback()
			}
			return
		}
		if commit != nil {
			commit()
		}
	})
}

func (result *actionJobResult) rollback() {
	if result == nil {
		return
	}
	result.finalizerMu.Lock()
	rollback := result.rollbackFn
	result.finalizerMu.Unlock()
	result.finalizerOnce.Do(func() {
		if rollback != nil {
			rollback()
		}
	})
}

type heartbeatStaticSnapshot struct {
	PrimaryIP               string
	IPv4                    string
	IPv6                    string
	DefaultNetworkInterface string
	OSInfo                  string
	MemoryTotal             uint64
	Version                 string
	ReportedAt              time.Time
	Initialized             bool
}

type runtimeActionState struct {
	Signature string
	CheckedAt time.Time
	Success   bool
}

type Config struct {
	PanelURL string `json:"panelUrl"`
	Token    string `json:"token"`
	Interval int    `json:"interval"`
	ProxyURL string `json:"proxyUrl,omitempty"`
}

type envelope struct {
	V   int    `json:"v"`
	IV  string `json:"iv"`
	CT  string `json:"ct"`
	MAC string `json:"mac"`
	TS  int64  `json:"ts"`
}

type panelErrorResp struct {
	Error   string `json:"error"`
	Message string `json:"message"`
	Hint    string `json:"hint"`
}

type agentHTTPStatusError struct {
	StatusCode int
	Status     string
	Detail     string
}

func (e agentHTTPStatusError) Error() string {
	if strings.TrimSpace(e.Detail) == "" {
		return e.Status
	}
	return e.Status + ": " + e.Detail
}

type heartbeatResp struct {
	Actions                 []action                 `json:"actions"`
	DesiredState            *desiredState            `json:"desiredState,omitempty"`
	SelfTests               []selfTest               `json:"selfTests"`
	RunningRules            []runningRule            `json:"runningRules"`
	RuleLatencyProbes       []ruleLatencyProbe       `json:"ruleLatencyProbes"`
	TunnelProbes            []tunnelProbe            `json:"tunnelProbes"`
	ForwardGroupProbes      []forwardGroupProbe      `json:"forwardGroupProbes"`
	GuardRules              []guardRule              `json:"guardRules"`
	DNSWatch                []dnsWatchItem           `json:"dnsWatch"`
	LookingGlassTests       []lookingGlassTask       `json:"lookingGlassTests"`
	Iperf3Tasks             []iperf3Task             `json:"iperf3Tasks"`
	LinkSpeedTasks          []linkSpeedTask          `json:"linkSpeedTasks"`
	AgentUpgrade            *agentUpgrade            `json:"agentUpgrade"`
	AgentUninstall          *agentUninstallDirective `json:"agentUninstall,omitempty"`
	PanelURLUpdate          *agentPanelURLUpdate     `json:"panelUrlUpdate,omitempty"`
	StateSignatures         map[string]string        `json:"stateSignatures,omitempty"`
	RequestLocalState       bool                     `json:"requestLocalState,omitempty"`
	ForceTCPing             bool                     `json:"forceTcping"`
	NextInterval            int                      `json:"nextInterval"`
	CompactReports          bool                     `json:"compactReports"`
	Presence                bool                     `json:"presence,omitempty"`
	PresenceSupported       bool                     `json:"presenceSupported,omitempty"`
	ReconciliationCoalesced bool                     `json:"reconciliationCoalesced,omitempty"`
	NextPresenceInterval    int                      `json:"nextPresenceInterval,omitempty"`
	MetricsOnly             bool                     `json:"metricsOnly,omitempty"`
	RefreshMetrics          bool                     `json:"refreshMetrics,omitempty"`
	TrafficReportInterval   int                      `json:"trafficReportInterval,omitempty"`
}

type heartbeatResult struct {
	NextInterval            int
	ReconciliationCoalesced bool
	MetricsOnly             bool
}

type heartbeatStateSnapshot struct {
	RunningRules       []runningRule
	RuleLatencyProbes  []ruleLatencyProbe
	TunnelProbes       []tunnelProbe
	ForwardGroupProbes []forwardGroupProbe
	GuardRules         []guardRule
	DNSWatch           []dnsWatchItem
}

type localRuntimeStatePayload struct {
	Rules    []localRuntimeRuleState    `json:"rules,omitempty"`
	Tunnels  []localRuntimeTunnelState  `json:"tunnels,omitempty"`
	Services []localRuntimeServiceState `json:"services,omitempty"`
}

type localRuntimeRuleState struct {
	Port             int    `json:"port"`
	RuleID           int    `json:"ruleId"`
	TunnelID         int    `json:"tunnelId,omitempty"`
	ForwardType      string `json:"forwardType"`
	TargetIP         string `json:"targetIp,omitempty"`
	TargetPort       int    `json:"targetPort,omitempty"`
	Protocol         string `json:"protocol,omitempty"`
	TransportVersion string `json:"transportVersion,omitempty"`
	Ready            bool   `json:"ready"`
}

type localRuntimeTunnelState struct {
	Port             int    `json:"port"`
	TunnelID         int    `json:"tunnelId"`
	ForwardType      string `json:"forwardType"`
	TransportVersion string `json:"transportVersion,omitempty"`
	Ready            bool   `json:"ready"`
}

type localRuntimeServiceState struct {
	Name            string `json:"name"`
	Active          bool   `json:"active"`
	HasWork         bool   `json:"hasWork"`
	Status          string `json:"status,omitempty"`
	Message         string `json:"message,omitempty"`
	HooksReady      *bool  `json:"hooksReady,omitempty"`
	ConnectionState string `json:"connectionState,omitempty"`
}

type localRuntimeReadiness struct {
	runtimePorts               map[int]bool
	gostRuntimePorts           map[int]bool
	tunnelRuntimePorts         map[int]bool
	gostRuntimePortProtocols   map[int]map[string]bool
	tunnelRuntimePortProtocols map[int]map[string]bool
	gostRuntimeReady           bool
	tunnelRuntimeReady         bool
	sharedRuntimeReady         bool
	serviceStates              []localRuntimeServiceState
	serviceActiveCache         map[string]bool
	kernelSnapshot             *kernelForwardSnapshot
	listenSnapshot             *runtimeListenSnapshot
}

func heartbeatStateSignaturePayload() map[string]string {
	heartbeatStateMu.Lock()
	defer heartbeatStateMu.Unlock()
	if len(heartbeatStateSignatures) == 0 {
		return nil
	}
	out := make(map[string]string, len(heartbeatStateSignatures))
	for key, value := range heartbeatStateSignatures {
		if strings.TrimSpace(value) != "" {
			out[key] = value
		}
	}
	return out
}

func applyHeartbeatState(resp heartbeatResp) heartbeatStateSnapshot {
	heartbeatStateMu.Lock()
	defer heartbeatStateMu.Unlock()
	hasStateSignature := func(name string) bool {
		return strings.TrimSpace(resp.StateSignatures[name]) != ""
	}
	if resp.RunningRules != nil {
		heartbeatStateCache.RunningRules = append([]runningRule(nil), resp.RunningRules...)
		if !hasStateSignature("runningRules") {
			delete(heartbeatStateSignatures, "runningRules")
		}
	}
	if resp.RuleLatencyProbes != nil {
		heartbeatStateCache.RuleLatencyProbes = append([]ruleLatencyProbe(nil), resp.RuleLatencyProbes...)
		if !hasStateSignature("ruleLatencyProbes") {
			delete(heartbeatStateSignatures, "ruleLatencyProbes")
		}
	}
	if resp.TunnelProbes != nil {
		heartbeatStateCache.TunnelProbes = append([]tunnelProbe(nil), resp.TunnelProbes...)
		if !hasStateSignature("tunnelProbes") {
			delete(heartbeatStateSignatures, "tunnelProbes")
		}
	}
	if resp.ForwardGroupProbes != nil {
		heartbeatStateCache.ForwardGroupProbes = append([]forwardGroupProbe(nil), resp.ForwardGroupProbes...)
		if !hasStateSignature("forwardGroupProbes") {
			delete(heartbeatStateSignatures, "forwardGroupProbes")
		}
	}
	if resp.GuardRules != nil {
		heartbeatStateCache.GuardRules = append([]guardRule(nil), resp.GuardRules...)
		if !hasStateSignature("guardRules") {
			delete(heartbeatStateSignatures, "guardRules")
		}
	}
	if resp.DNSWatch != nil {
		heartbeatStateCache.DNSWatch = append([]dnsWatchItem(nil), resp.DNSWatch...)
		if !hasStateSignature("dnsWatch") {
			delete(heartbeatStateSignatures, "dnsWatch")
		}
	}
	if len(resp.StateSignatures) > 0 {
		for key, value := range resp.StateSignatures {
			if strings.TrimSpace(value) != "" {
				heartbeatStateSignatures[key] = value
			}
		}
	}
	return heartbeatStateSnapshot{
		RunningRules:       append([]runningRule(nil), heartbeatStateCache.RunningRules...),
		RuleLatencyProbes:  append([]ruleLatencyProbe(nil), heartbeatStateCache.RuleLatencyProbes...),
		TunnelProbes:       append([]tunnelProbe(nil), heartbeatStateCache.TunnelProbes...),
		ForwardGroupProbes: append([]forwardGroupProbe(nil), heartbeatStateCache.ForwardGroupProbes...),
		GuardRules:         append([]guardRule(nil), heartbeatStateCache.GuardRules...),
		DNSWatch:           append([]dnsWatchItem(nil), heartbeatStateCache.DNSWatch...),
	}
}

type selfTestResp struct {
	SelfTests []selfTest `json:"selfTests"`
}

type action struct {
	TunnelID                  int                 `json:"tunnelId"`
	StatusType                string              `json:"statusType"`
	RuleID                    int                 `json:"ruleId"`
	IssuedAt                  int64               `json:"issuedAt,omitempty"`
	ConfigRevision            int64               `json:"configRevision,omitempty"`
	ConfigHash                string              `json:"configHash,omitempty"`
	KnownRunning              bool                `json:"knownRunning,omitempty"`
	Op                        string              `json:"op"`
	ForwardType               string              `json:"forwardType"`
	RuntimeBackendForwardType string              `json:"runtimeBackendForwardType,omitempty"`
	SourcePort                int                 `json:"sourcePort"`
	TargetIP                  string              `json:"targetIp"`
	TargetPort                int                 `json:"targetPort"`
	Protocol                  string              `json:"protocol"`
	NetworkInterface          string              `json:"networkInterface,omitempty"`
	PortForward               *PortForwardSpec    `json:"portForward,omitempty"`
	ManagedConfigs            []managedConfigSpec `json:"managedConfigs,omitempty"`
	Failover                  *failoverSpec       `json:"failover,omitempty"`
	ReportStatus              *bool               `json:"reportStatus,omitempty"`
	FailureMessage            string              `json:"failureMessage,omitempty"`
	ForceRuntimeSync          bool                `json:"forceRuntimeSync,omitempty"`
	HandoffOnly               bool                `json:"-"`

	PortAccessLimits []portAccessLimitSpec `json:"portAccessLimits,omitempty"`
	IPAccessLimits   []ipAccessLimitSpec   `json:"ipAccessLimits,omitempty"`
	ConnectionLimits []connectionLimitSpec `json:"connectionLimits,omitempty"`
}

type desiredState struct {
	Version        int      `json:"version"`
	IssuedAt       int64    `json:"issuedAt,omitempty"`
	ConfigRevision int64    `json:"configRevision,omitempty"`
	ConfigHash     string   `json:"configHash,omitempty"`
	Actions        []action `json:"actions"`
}

type desiredActionRecord struct {
	Signature   string `json:"signature"`
	Success     bool   `json:"success"`
	UpdatedAt   int64  `json:"updatedAt"`
	ApplySchema int    `json:"applySchema,omitempty"`
	Failures    int    `json:"failures,omitempty"`
}

type runningRule struct {
	RuleID      int                     `json:"ruleId"`
	TunnelID    int                     `json:"tunnelId,omitempty"`
	SourcePort  int                     `json:"sourcePort"`
	TargetIP    string                  `json:"targetIp"`
	TargetPort  int                     `json:"targetPort"`
	Protocol    string                  `json:"protocol"`
	ForwardType string                  `json:"forwardType"`
	Failover    *failoverSpec           `json:"failover,omitempty"`
	GroupHealth *forwardGroupHealthSpec `json:"forwardGroupHealth,omitempty"`
}

type forwardGroupHealthSpec struct {
	GroupID         int `json:"groupId"`
	MemberID        int `json:"memberId"`
	FailoverSeconds int `json:"failoverSeconds"`
	RecoverSeconds  int `json:"recoverSeconds"`
}

type failoverTarget struct {
	TargetIP   string `json:"targetIp"`
	TargetPort int    `json:"targetPort"`
}

type failoverSpec struct {
	Enabled         bool             `json:"enabled"`
	ListenPort      int              `json:"listenPort"`
	BindAddress     string           `json:"bindAddress"`
	Protocol        string           `json:"protocol"`
	Strategy        string           `json:"strategy"`
	Targets         []failoverTarget `json:"targets"`
	FailoverSeconds int              `json:"failoverSeconds"`
	RecoverSeconds  int              `json:"recoverSeconds"`
	AutoFailback    bool             `json:"autoFailback"`
}

type tunnelProbe struct {
	TunnelID    int    `json:"tunnelId"`
	TargetIP    string `json:"targetIp"`
	TargetPort  int    `json:"targetPort"`
	Protocol    string `json:"protocol"`
	Method      string `json:"method,omitempty"`
	HopIndex    int    `json:"hopIndex"`
	HopCount    int    `json:"hopCount"`
	SeriesKey   string `json:"seriesKey"`
	SeriesLabel string `json:"seriesLabel"`
	ProbeKey    string `json:"probeKey,omitempty"`
	TopologyKey string `json:"topologyKey,omitempty"`
}

type ruleLatencyProbe struct {
	RuleID      int                     `json:"ruleId"`
	TunnelID    int                     `json:"tunnelId"`
	TargetIP    string                  `json:"targetIp"`
	TargetPort  int                     `json:"targetPort"`
	Method      string                  `json:"method"`
	ProbeKey    string                  `json:"probeKey,omitempty"`
	TopologyKey string                  `json:"topologyKey,omitempty"`
	GroupHealth *forwardGroupHealthSpec `json:"forwardGroupHealth,omitempty"`
}

type forwardGroupProbe struct {
	GroupID         int    `json:"groupId"`
	MemberID        int    `json:"memberId"`
	ProbeType       string `json:"probeType"`
	TargetIP        string `json:"targetIp"`
	TargetPort      int    `json:"targetPort"`
	Method          string `json:"method"`
	HopIndex        int    `json:"hopIndex"`
	HopCount        int    `json:"hopCount"`
	FailoverSeconds int    `json:"failoverSeconds,omitempty"`
	RecoverSeconds  int    `json:"recoverSeconds,omitempty"`
	ProbeKey        string `json:"probeKey,omitempty"`
	TopologyKey     string `json:"topologyKey,omitempty"`
}

type dnsWatchItem struct {
	Host  string `json:"host"`
	Scope string `json:"scope"`
	RefID int    `json:"refId"`
}

type dnsChangeReport struct {
	Host  string   `json:"host"`
	Scope string   `json:"scope,omitempty"`
	RefID int      `json:"refId,omitempty"`
	Old   []string `json:"old,omitempty"`
	New   []string `json:"new,omitempty"`
}

type agentUpgrade struct {
	TargetVersion     string `json:"targetVersion"`
	ReleaseVersion    string `json:"releaseVersion"`
	GithubAccelerator string `json:"githubAccelerator,omitempty"`
}

type agentEventMessage struct {
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

type agentRefreshEvent struct {
	Reason string `json:"reason"`
	Urgent bool   `json:"urgent"`
}

// agentDesiredStatePush 是服务端经 SSE 下发的 desiredState 推送载荷，
// 包含运行规则及其延迟探测配置，让 Agent 无需等待下一个心跳即可立即执行。
type agentDesiredStatePush struct {
	DesiredState      *desiredState      `json:"desiredState,omitempty"`
	RunningRules      []runningRule      `json:"runningRules,omitempty"`
	RuleLatencyProbes []ruleLatencyProbe `json:"ruleLatencyProbes,omitempty"`
	GuardRules        []guardRule        `json:"guardRules,omitempty"`
	StateSignatures   map[string]string  `json:"stateSignatures,omitempty"`
}

type desiredStatePushJob struct {
	cfg  Config
	push agentDesiredStatePush
}

// desiredStatePushScheduler serializes reconciliation work and keeps at most
// the newest not-yet-started push. Desired-state events are snapshots, so an
// older pending snapshot must not delay a newer one during a push burst.
type desiredStatePushScheduler struct {
	mu      sync.Mutex
	running bool
	closed  bool
	idleCh  chan struct{}
	pending *desiredStatePushJob
	process func(Config, agentDesiredStatePush)
}

func newDesiredStatePushScheduler(process func(Config, agentDesiredStatePush)) *desiredStatePushScheduler {
	return &desiredStatePushScheduler{process: process}
}

func (scheduler *desiredStatePushScheduler) schedule(cfg Config, push agentDesiredStatePush) {
	job := desiredStatePushJob{cfg: cfg, push: push}
	scheduler.mu.Lock()
	if scheduler.closed || agentShuttingDown.Load() || agentSuperseded.Load() {
		scheduler.mu.Unlock()
		return
	}
	if scheduler.running {
		scheduler.pending = &job
		scheduler.mu.Unlock()
		if shouldLogAgentReport("desired-state-push-coalesced", agentHeartbeatSummaryLogInterval) {
			actionCount := 0
			if push.DesiredState != nil {
				actionCount = len(push.DesiredState.Actions)
			}
			logf("desired state push coalesced actions=%d runningRules=%d latencyProbes=%d", actionCount, len(push.RunningRules), len(push.RuleLatencyProbes))
		}
		return
	}
	scheduler.running = true
	scheduler.idleCh = make(chan struct{})
	scheduler.mu.Unlock()
	if shouldLogAgentReport("desired-state-push-queued", agentHeartbeatSummaryLogInterval) {
		actionCount := 0
		if push.DesiredState != nil {
			actionCount = len(push.DesiredState.Actions)
		}
		logf("desired state push accepted actions=%d runningRules=%d latencyProbes=%d", actionCount, len(push.RunningRules), len(push.RuleLatencyProbes))
	}
	go scheduler.run(job)
}

func (scheduler *desiredStatePushScheduler) run(job desiredStatePushJob) {
	for {
		if agentShuttingDown.Load() || agentSuperseded.Load() {
			scheduler.mu.Lock()
			scheduler.pending = nil
			scheduler.running = false
			if scheduler.idleCh != nil {
				close(scheduler.idleCh)
				scheduler.idleCh = nil
			}
			scheduler.mu.Unlock()
			return
		}
		startedAt := time.Now()
		scheduler.process(job.cfg, job.push)
		scheduler.mu.Lock()
		hasPending := scheduler.pending != nil && !scheduler.closed && !agentShuttingDown.Load() && !agentSuperseded.Load()
		scheduler.mu.Unlock()
		if shouldLogAgentReport("desired-state-push-processed", agentHeartbeatSummaryLogInterval) {
			actionCount := 0
			if job.push.DesiredState != nil {
				actionCount = len(job.push.DesiredState.Actions)
			}
			logf("desired state push processed actions=%d duration=%s pending=%v", actionCount, time.Since(startedAt).Round(time.Millisecond), hasPending)
		}
		scheduler.mu.Lock()
		if scheduler.pending == nil || scheduler.closed || agentShuttingDown.Load() || agentSuperseded.Load() {
			scheduler.pending = nil
			scheduler.running = false
			if scheduler.idleCh != nil {
				close(scheduler.idleCh)
				scheduler.idleCh = nil
			}
			scheduler.mu.Unlock()
			return
		}
		job = *scheduler.pending
		scheduler.pending = nil
		scheduler.mu.Unlock()
	}
}

func (scheduler *desiredStatePushScheduler) stopAndWait(timeout time.Duration) bool {
	scheduler.mu.Lock()
	scheduler.closed = true
	scheduler.pending = nil
	idleCh := scheduler.idleCh
	running := scheduler.running
	scheduler.mu.Unlock()
	if !running || idleCh == nil {
		return true
	}
	if timeout <= 0 {
		<-idleCh
		return true
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-idleCh:
		return true
	case <-timer.C:
		return false
	}
}

var agentDesiredStatePushes = newDesiredStatePushScheduler(handleAgentDesiredStatePush)

type selfTest struct {
	TestID               int    `json:"testId"`
	Kind                 string `json:"kind,omitempty"`
	RuleID               int    `json:"ruleId"`
	ForwardType          string `json:"forwardType"`
	SourcePort           int    `json:"sourcePort"`
	Protocol             string `json:"protocol"`
	Method               string `json:"method"`
	TargetIP             string `json:"targetIp"`
	TargetPort           int    `json:"targetPort"`
	TunnelID             int    `json:"tunnelId,omitempty"`
	runtimeActionsWaited bool
}

type protocolPolicy struct {
	BlockHTTP  bool `json:"blockHttp"`
	BlockSocks bool `json:"blockSocks"`
	BlockTLS   bool `json:"blockTls"`
}

func (p protocolPolicy) enabled() bool {
	return p.BlockHTTP || p.BlockSocks || p.BlockTLS
}

type guardRule struct {
	RuleID               int            `json:"ruleId"`
	TunnelID             int            `json:"tunnelId"`
	ListenPort           int            `json:"listenPort"`
	BindAddress          string         `json:"bindAddress"`
	TargetIP             string         `json:"targetIp"`
	TargetPort           int            `json:"targetPort"`
	BackendPort          int            `json:"backendPort"`
	BackendForwardType   string         `json:"backendForwardType"`
	Protocol             string         `json:"protocol"`
	Policy               protocolPolicy `json:"policy"`
	ProxyProtocolReceive bool           `json:"proxyProtocolReceive"`
	ProxyProtocolSend    bool           `json:"proxyProtocolSend"`
	ProxyProtocolVersion int            `json:"proxyProtocolVersion"`
	LimitIn              int64          `json:"limitIn"`
	LimitOut             int64          `json:"limitOut"`
	RateLimitScope       string         `json:"rateLimitScope"`
}

func (g *guardRule) UnmarshalJSON(data []byte) error {
	type guardRuleAlias guardRule
	var raw struct {
		guardRuleAlias
		SourcePort int  `json:"sourcePort"`
		BlockHTTP  bool `json:"blockHttp"`
		BlockSocks bool `json:"blockSocks"`
		BlockTLS   bool `json:"blockTls"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*g = guardRule(raw.guardRuleAlias)
	if g.ListenPort <= 0 && raw.SourcePort > 0 {
		g.ListenPort = raw.SourcePort
	}
	if raw.BlockHTTP {
		g.Policy.BlockHTTP = true
	}
	if raw.BlockSocks {
		g.Policy.BlockSocks = true
	}
	if raw.BlockTLS {
		g.Policy.BlockTLS = true
	}
	return nil
}

func main() {
	configPath := flag.String("config", defaultConfigPath, "config file")
	onceRegister := flag.Bool("register", false, "register and exit")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.BoolVar(showVersion, "v", false, "print version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(Version)
		return
	}

	resolvedConfigPath, cfg, err := loadConfigWithFallback(*configPath)
	if err != nil {
		fatal("load config: %v", err)
	}
	if cfg.Interval <= 0 {
		cfg.Interval = 30
	}
	if canon := canonicalPanelURL(cfg.PanelURL); canon != "" {
		cfg.PanelURL = canon
	} else {
		cfg.PanelURL = strings.TrimRight(cfg.PanelURL, "/")
	}
	activeConfigPath = resolvedConfigPath
	configureAgentInstanceContext(resolvedConfigPath, cfg.PanelURL)
	if err := initializeAgentInstallation(resolvedConfigPath, cfg.Token); err != nil {
		fatal("load installation identity: %v", err)
	}
	if err := configureAgentManagementProxy(cfg.ProxyURL); err != nil {
		fatal("proxy configuration: %v", err)
	}
	setRuntimePanelURL(cfg.PanelURL)
	runtimeAgentToken.Store(cfg.Token)

	if *onceRegister {
		if err := register(cfg); err != nil {
			fatal("register: %v", err)
		}
		return
	}
	instanceLock, err := acquireAgentInstanceLock(resolvedConfigPath)
	if err != nil {
		fatal("single-instance lock: %v", err)
	}
	setActiveAgentInstanceLock(instanceLock)
	defer closeActiveAgentInstanceLock()

	cleanupStaleUpgradeBackups()
	if reexecPath := runAgentLoop(cfg); reexecPath != "" {
		_ = closeActiveAgentInstanceLock()
		if err := executeForegroundReexec(reexecPath, os.Args, os.Environ(), execReplaceProcess); err != nil {
			fatal("re-exec upgraded agent %s: %v", reexecPath, err)
		}
	}
}

func executeForegroundReexec(reexecPath string, argv []string, envv []string, execFn func(string, []string, []string) error) error {
	if execFn == nil {
		execFn = execReplaceProcess
	}
	err := execFn(reexecPath, argv, envv)
	if err != nil {
		rollbackPendingForegroundUpgrade()
		return err
	}
	return nil
}

func waitSignalOrTimeout(ch <-chan struct{}, timeout time.Duration) {
	if ch == nil {
		return
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
	}
}

func stopAgentWorkersAndRuntimes(restoreDone <-chan struct{}) {
	beginAgentShutdown()
	agentDesiredStatePushes.stopAndWait(5 * time.Second)
	waitSignalOrTimeout(restoreDone, 5*time.Second)
	stopActionWorkersAndWait(5 * time.Second)
	flushDesiredActionRecordsOnce()
	processSupervisor.stopAll()
	stopRustDataplane()
	stopAllProtocolGuards()
	stopAllFailoverProxies()
	shutdownIperf3Server("Agent 进程关闭，已停止 iperf3 服务端")
	stopAllLinkSpeedSessions()
}

func runAgentLoop(cfg Config) string {
	stateLock, err := acquireAgentStateLock(trafficStateDir)
	if err != nil {
		fatal("acquire Agent state lock: %v", err)
	}
	defer stateLock.Close()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(sigCh)
	shutdownCh := make(chan struct{})
	var shutdownOnce sync.Once
	var reexecMu sync.Mutex
	pendingReexecBinary := ""
	setForegroundReexecHandler(func(binaryPath string) error {
		reexecMu.Lock()
		pendingReexecBinary = binaryPath
		reexecMu.Unlock()
		logf("self-upgrade triggering foreground re-exec binary=%s", binaryPath)
		beginAgentShutdown()
		shutdownOnce.Do(func() { close(shutdownCh) })
		return nil
	})
	defer setForegroundReexecHandler(nil)
	getPendingReexecBinary := func() string {
		reexecMu.Lock()
		defer reexecMu.Unlock()
		return pendingReexecBinary
	}
	go func() {
		select {
		case sig := <-sigCh:
			logf("received signal %v; shutting down managed runtimes cleanly", sig)
			beginAgentShutdown()
			shutdownOnce.Do(func() { close(shutdownCh) })
		case <-shutdownCh:
		}
	}()
	restoreDone := make(chan struct{})
	defer func() {
		stopAgentWorkersAndRuntimes(restoreDone)
	}()
	restoreCountingChainStates(agentBootID)

	startAgentLogMaintenance()
	enableRustDataplaneIfAvailable()
	if err := register(cfg); err != nil {
		logAgentCommError("register", err)
	} else if shouldLogAgentReport("register-ok", agentHeartbeatSummaryLogInterval) {
		logf("agent registration succeeded version=%s", Version)
	}
	resetDesiredActionRecordsAfterAgentUpgrade()
	startDesiredActionRecordsFlusher()
	startActionStatusReporter()
	go actionWorker()
	go selfTestPoller(cfg)
	go agentEventStream(cfg)
	go agentPresenceLoop(cfg)
	go agentMetricsScheduler(cfg)
	go agentDNSWatchScheduler()
	go func() {
		defer close(restoreDone)
		if agentShuttingDown.Load() || agentSuperseded.Load() {
			return
		}
		restorePersistedJustForwardRuntimes(cfg)
		wakeHeartbeat()
	}()
	lastFullHeartbeatAt := time.Time{}
	metricsOnlyMode := false
	for {
		select {
		case <-shutdownCh:
			return getPendingReexecBinary()
		default:
		}
		pending := atomic.LoadInt64(&actionPendingCount)
		if agentSuperseded.Load() {
			t := time.NewTimer(time.Minute)
			select {
			case <-shutdownCh:
				t.Stop()
				return getPendingReexecBinary()
			case <-t.C:
			}
			continue
		}
		fromSSE := heartbeatWakeFromSSE.Swap(false)
		urgentRefresh := heartbeatUrgentWakeFromSSE.Swap(false)
		forceReconcileWake := heartbeatForceReconcileWake.Swap(false)
		metricsWake := heartbeatMetricsWake.Swap(false)
		now := time.Now()
		if pending > 0 {
			if shouldLogAgentReport("heartbeat-pending-continue", agentReportLogInterval) {
				logf("heartbeat continue while actions pending=%d queued=%d workers=%d/%d fromSSE=%v", pending, len(actionQueue), atomic.LoadInt64(&actionWorkerStartedCount), actionWorkerConcurrency, fromSSE)
			}
		}
		useActionBacklogKeepalive := !forceReconcileWake && shouldUseBusyHeartbeat(fromSSE, urgentRefresh, pending, lastFullHeartbeatAt, now)
		useMetricsOnlyHeartbeat := shouldUseMetricsOnlyHeartbeat(metricsOnlyMode || metricsWake, fromSSE, urgentRefresh, forceReconcileWake, pending, lastFullHeartbeatAt, now)
		if useActionBacklogKeepalive || useMetricsOnlyHeartbeat {
			result, err := heartbeatKeepalive(cfg)
			requestSkipped := errors.Is(err, errHeartbeatRequestInFlight)
			if requestSkipped {
				restoreHeartbeatWakeIntent(fromSSE, urgentRefresh, forceReconcileWake)
				if metricsWake {
					heartbeatMetricsWake.Store(true)
				}
			}
			if err != nil && !requestSkipped {
				logAgentCommError("heartbeat-keepalive", err)
			} else if err == nil {
				lastMetricsHeartbeatAt.Store(time.Now().UnixMilli())
				metricsOnlyMode = result.MetricsOnly
			}
			nextInterval := result.NextInterval
			if requestSkipped {
				nextInterval = int(agentPresenceInterval / time.Second)
			} else if err != nil {
				nextInterval = cfg.Interval
			} else if nextInterval < 2 {
				nextInterval = cfg.Interval
			}
			if nextInterval < 2 {
				nextInterval = 2
			}
			waitTimer := time.NewTimer(time.Duration(nextInterval) * time.Second)
			select {
			case <-shutdownCh:
				waitTimer.Stop()
				return getPendingReexecBinary()
			case <-heartbeatWakeCh:
				if !waitTimer.Stop() {
					select {
					case <-waitTimer.C:
					default:
					}
				}
			case <-waitTimer.C:
			}
			continue
		} else {
			forceFullAudit := metricsOnlyMode && !lastFullHeartbeatAt.IsZero() && now.Sub(lastFullHeartbeatAt) >= agentFullHeartbeatInterval
			result, err := heartbeat(cfg, fromSSE || urgentRefresh || forceReconcileWake || forceFullAudit)
			requestSkipped := errors.Is(err, errHeartbeatRequestInFlight)
			if requestSkipped {
				restoreHeartbeatWakeIntent(fromSSE, urgentRefresh, forceReconcileWake || forceFullAudit)
				if metricsWake {
					heartbeatMetricsWake.Store(true)
				}
			}
			if err != nil && !requestSkipped {
				logAgentCommError("heartbeat", err)
			} else if err == nil {
				lastMetricsHeartbeatAt.Store(time.Now().UnixMilli())
				metricsOnlyMode = result.MetricsOnly
				if result.ReconciliationCoalesced {
					restoreHeartbeatWakeIntent(fromSSE, urgentRefresh, forceReconcileWake || forceFullAudit)
				} else {
					lastFullHeartbeatAt = time.Now()
				}
			}
			nextInterval := result.NextInterval
			if requestSkipped {
				nextInterval = int(agentPresenceInterval / time.Second)
			} else if err != nil {
				nextInterval = cfg.Interval
			} else if result.ReconciliationCoalesced {
				nextInterval = 5
			} else {
				nextInterval = successfulHeartbeatDelaySeconds(
					nextInterval,
					cfg.Interval,
					agentPresenceSupported.Load(),
					agentEventStreamConnected.Load(),
				)
				nextInterval = jitterSuccessfulHeartbeatDelaySeconds(nextInterval)
			}
			if nextInterval < 2 {
				nextInterval = 2
			}
			waitTimer := time.NewTimer(time.Duration(nextInterval) * time.Second)
			select {
			case <-shutdownCh:
				waitTimer.Stop()
				return getPendingReexecBinary()
			case <-heartbeatWakeCh:
				if !waitTimer.Stop() {
					select {
					case <-waitTimer.C:
					default:
					}
				}
			case <-waitTimer.C:
			}
			continue
		}
	}
}
