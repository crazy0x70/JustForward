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

const (
	selfUpgradeLockTimeout                            = 10 * time.Minute
	encryptedResponseReplayWindow                     = 5 * time.Minute
	encryptedResponseReplayCacheLimit                 = 4096
	encryptedResponseClockMaxOffset                   = 24 * time.Hour
	encryptedResponseClockHeader                      = "X-JustForward-Panel-Time"
	iperf3IdleTimeout                                 = 3 * time.Minute
	selfTestIdlePollInterval                          = 60 * time.Second
	selfTestActivePollInterval                        = 2 * time.Second
	selfTestActiveWindow                              = 2 * time.Minute
	publicIPRefreshInterval                           = time.Minute
	heartbeatStaticReportInterval                     = 10 * time.Minute
	trafficCollectInterval                            = 3 * time.Second
	trafficCollectMaxInterval                         = 30 * time.Second
	countingChainRepairInitialDelay                   = 2 * time.Second
	countingChainRepairPace                           = 100 * time.Millisecond
	runtimeActionRefreshInterval                      = 30 * time.Minute
	agentLogRetention                                 = 72 * time.Hour
	agentLogMaxBytes                            int64 = 8 * 1024 * 1024
	agentLogTailBytes                           int64 = 4 * 1024 * 1024
	agentLogMinimumTailBytes                    int64 = 256 * 1024
	agentLogDirectoryMaxBytes                   int64 = 64 * 1024 * 1024
	agentLogDirectoryTargetBytes                int64 = 48 * 1024 * 1024
	agentLogSizeCheckInterval                         = 10 * time.Second
	agentLogRetentionCheckInterval                    = time.Hour
	agentMemoryCacheRetention                         = 24 * time.Hour
	agentReportLogMaxKeys                             = 2048
	agentSlowRequestThreshold                         = 1500 * time.Millisecond
	agentReportLogInterval                            = 30 * time.Second
	transientAgentCommLogInterval                     = 5 * time.Minute
	agentHeartbeatSummaryLogInterval                  = 5 * time.Minute
	agentEventStreamReconnectMinDelay                 = 3 * time.Second
	agentEventStreamReconnectMaxDelay                 = 30 * time.Second
	agentEventStreamStableResetInterval               = 5 * time.Minute
	agentEventStreamInactivityTimeout                 = 75 * time.Second
	agentEventStreamMaxTokenBytes                     = 8 * 1024 * 1024
	actionBacklogKeepaliveInterval                    = 10 * time.Second
	agentPresenceInterval                             = 5 * time.Second
	agentPresenceMinInterval                          = 2 * time.Second
	agentPresenceMaxInterval                          = 5 * time.Second
	agentFullHeartbeatInterval                        = 5 * time.Minute
	agentIdleHeartbeatIntervalSeconds                 = 60
	agentInteractiveHeartbeatMaxIntervalSeconds       = 3
	agentHeartbeatRetryMinInterval                    = 5 * time.Second
	agentHeartbeatRetryMaxInterval                    = 30 * time.Second
	agentHeartbeatRetryLimit                          = 4
	agentHeartbeatRetryCooldown                       = time.Minute
	agentMetricsSchedulerResolution                   = 5 * time.Second
	agentForwardGroupHealthProbeMaxInterval           = 30 * time.Second
	actionQueueCapacity                               = 4096
	actionQueueBacklogLogThreshold                    = 50
	actionQueueSlowWaitThreshold                      = 3 * time.Second
	actionSlowHandleThreshold                         = 15 * time.Second
	actionShellTimeout                                = 90 * time.Second
	actionShellSlowThreshold                          = 5 * time.Second
	shellInlineMaxBytes                               = 8 * 1024
	protocolGuardSampleMaxBytes                       = 512
	protocolGuardTLSMinRecordSize                     = 64
	protocolGuardSOCKS5MaxMethods                     = 16
	protocolGuardUDPIdleTimeout                       = 2 * time.Minute
	protocolGuardUDPMaxSessions                       = 512
	protocolGuardRateBurstMin                         = 64 * 1024
	protocolGuardRateBurstMax                         = 1024 * 1024
	protocolGuardRateWaitChunk                        = 16 * 1024
	protocolBlockReportQueueSize                      = 32
	protocolBlockReportCooldown                       = 30 * time.Second
	protocolBlockReportStateMaxKeys                   = 2048
	agentVerboseEnv                                   = "JUSTFORWARD_AGENT_VERBOSE_LOG"
	defaultConfigPath                                 = "/etc/justforward/agent/config.json"
	legacyConfigPath                                  = "/etc/justforward-agent/config.json"
	runtimeServiceName                                = "justforward-runtime"
	tunnelRuntimeServiceName                          = "justforward-tunnel-runtime"
	legacyGostServiceName                             = "justforward-gost"
	legacyTunnelServiceName                           = "justforward-tunnels"
	legacyGostConfigPath                              = "/etc/justforward-gost/config.json"
	legacyTunnelConfigPath                            = "/etc/justforward-tunnels/config.json"
	legacyRuntimeConfigPath                           = "/etc/justforward-runtime/config.json"
	legacyTunnelRuntimeConfigPath                     = "/etc/justforward-tunnel-runtime/config.json"
	localRuntimeReadinessCacheTTL                     = 5 * time.Second
)

func resolveActionWorkerBaseConcurrency() int { return min(max(runtime.NumCPU()*2, 8), 16) }
func resolveActionWorkerMaxConcurrency() int {
	return max(min(max(runtime.NumCPU()*8, 16), 64), actionWorkerBaseConcurrency)
}

var Version = "dev"

var (
	agentProcessStartedAt             = time.Now()
	agentBootID                       = readAgentBootID()
	runtimeAgentToken                 atomic.Value
	encryptedResponseReplayMu         sync.Mutex
	encryptedResponseReplay           = make(map[string]time.Time)
	encryptedResponseClockMu          sync.RWMutex
	encryptedResponseClock            = make(map[string]encryptedResponseClockAnchor)
	actionWorkerBaseConcurrency       = resolveActionWorkerBaseConcurrency()
	actionWorkerConcurrency           = resolveActionWorkerMaxConcurrency()
	actionWorkerStartedCount          int64
	agentLogDir                       = "/var/log/justforward-agent"
	agentLogPath                      = agentLogDir + "/agent-go.log"
	runtimeConfigPath                 = "/etc/justforward/runtime/gost.json"
	tunnelRuntimeConfigPath           = "/etc/justforward/runtime/tunnel-gost.json"
	desiredStateRecordPath            = "/var/lib/justforward-agent/desired_state_records.json"
	desiredStateVersionPath           = "/var/lib/justforward-agent/desired_state_agent_version"
	upgradeStarted                    int32
	upgradeStartedAt                  int64
	agentShuttingDown                 atomic.Bool
	protocolGuardMu                   sync.Mutex
	protocolGuards                    = map[string]*protocolGuardServer{}
	protocolGuardsClosed              bool
	protocolGuardSyncMu               sync.Mutex
	protocolGuardSyncGeneration       atomic.Uint64
	protocolGuardSyncWaitMu           sync.Mutex
	protocolGuardRateMu               sync.Mutex
	protocolGuardRates                = map[protocolGuardRateKey]*protocolGuardSharedRateLimiter{}
	failoverControlMu                 sync.Mutex
	failoverMu                        sync.Mutex
	failoverProxies                   = map[string]*failoverProxy{}
	failoverProxiesClosed             bool
	lastTCPingAt                      time.Time
	tcpingScheduleMu                  sync.Mutex
	agentMetricsWakeCh                = make(chan struct{}, 1)
	agentMetricsForceTCPing           atomic.Bool
	agentLogMu                        sync.Mutex
	agentLogSizePrunedAt              time.Time
	agentLogRetentionPrunedAt         time.Time
	agentLogMaintenanceOnce           sync.Once
	activeConfigPath                  string
	runtimePanelURL                   atomic.Value
	actionQueue                       = make(chan actionJob, actionQueueCapacity)
	actionEpochMu                     sync.Mutex
	latestActionIssuedAt              = map[string]int64{}
	latestActionConfigRevision        = map[string]int64{}
	desiredRunningRuleMu              sync.Mutex
	desiredRunningRulesByPort         = map[string]runningRule{}
	desiredRunningRulesByRulePort     = map[string]runningRule{}
	iperf3Mu                          sync.Mutex
	iperf3Server                      *iperf3Process
	iperf3Closed                      bool
	dnsWatchMu                        sync.Mutex
	dnsWatchSnapshot                  = map[string][]string{}
	dnsWatchCandidates                = map[string]dnsWatchCandidate{}
	dnsWatchRetiredSnapshots          = map[string]dnsWatchRetiredSnapshot{}
	pendingDNSChanges                 []dnsChangeReport
	publicIPMu                        sync.Mutex
	publicIPv4Cache                   string
	publicIPv6Cache                   string
	publicIPCheckedAt                 time.Time
	publicIPRefreshRunning            bool
	lastTrafficCollectAt              time.Time
	nextTrafficCollectInterval        = trafficCollectInterval
	trafficCollectMu                  sync.Mutex
	trafficCollectRunning             bool
	cpuUsageMu                        sync.Mutex
	previousCPUTimes                  cpuTimes
	previousCPUReady                  bool
	countingChainMu                   sync.Mutex
	countingChainSignatures           = map[string]string{}
	countingChainCheckedAt            = map[string]time.Time{}
	countingChainRepairPending        = map[string]bool{}
	countingChainRepairCleanup        = map[string]bool{}
	countingChainRepairQueue          = make(chan runningRule, actionQueueCapacity)
	countingChainRepairWorkersOnce    sync.Once
	runtimeActionMu                   sync.Mutex
	runtimeActionCache                = map[string]runtimeActionState{}
	runtimeProxyLogMu                 sync.Mutex
	runtimeProxyLogSignatures         = map[string]string{}
	dnsWatchHostPattern               = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9\-_.]*[A-Za-z0-9])?$`)
	agentReportLogMu                  sync.Mutex
	agentReportLogAt                  = map[string]time.Time{}
	agentMemoryPrunedAt               time.Time
	actionPendingCount                int64
	runtimeActionEpoch                atomic.Uint64
	heartbeatWakeCh                   = make(chan struct{}, 1)
	heartbeatWakeFromSSE              atomic.Bool
	heartbeatUrgentWakeFromSSE        atomic.Bool
	heartbeatForceReconcileWake       atomic.Bool
	heartbeatMetricsWake              atomic.Bool
	lastMetricsHeartbeatAt            atomic.Int64
	presenceNetworkMetricsRequested   atomic.Bool
	agentEventStreamConnected         atomic.Bool
	agentVerboseLogs                  = isEnvTruthy(os.Getenv(agentVerboseEnv))
	queuedActionMu                    sync.Mutex
	queuedActionKeys                  = map[string]int64{}
	queuedActionConfigRevision        = map[string]int64{}
	protectedActionPortMu             sync.Mutex
	protectedActionPorts              = map[string]int{}
	compactAgentReports               atomic.Bool
	agentPresenceSupported            atomic.Bool
	heartbeatStaticReport             heartbeatStaticSnapshot
	heartbeatStateMu                  sync.Mutex
	heartbeatStateCache               heartbeatStateSnapshot
	heartbeatStateSignatures          = map[string]string{}
	localRuntimeStateMu               sync.Mutex
	lastLocalRuntimeStateSignature    string
	forceSendLocalRuntimeState        = true
	localRuntimeReadinessCacheMu      sync.Mutex
	localRuntimeReadinessCacheResult  *localRuntimeReadiness
	localRuntimeReadinessCachedAt     time.Time
	localRuntimeReadinessCacheInvalid bool
	managedRuntimeListenReadyMu       sync.Mutex
	managedRuntimeListenReadyCh       = make(chan struct{})
)

func beginAgentShutdown() {
	agentShuttingDown.Store(true)
	agentSuperseded.Store(true)
}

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
	if state != nil {
		state.once.Do(func() {})
	}
}

func (state *actionHandoffState) cancel() { state.finish() }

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

func syncHeartbeatSlice[T any](dst *[]T, src []T, key string, respSigs map[string]string) {
	if src == nil {
		return
	}
	*dst = append([]T(nil), src...)
	if strings.TrimSpace(respSigs[key]) == "" {
		delete(heartbeatStateSignatures, key)
	}
}

func applyHeartbeatState(resp heartbeatResp) heartbeatStateSnapshot {
	heartbeatStateMu.Lock()
	defer heartbeatStateMu.Unlock()
	syncHeartbeatSlice(&heartbeatStateCache.RunningRules, resp.RunningRules, "runningRules", resp.StateSignatures)
	syncHeartbeatSlice(&heartbeatStateCache.RuleLatencyProbes, resp.RuleLatencyProbes, "ruleLatencyProbes", resp.StateSignatures)
	syncHeartbeatSlice(&heartbeatStateCache.TunnelProbes, resp.TunnelProbes, "tunnelProbes", resp.StateSignatures)
	syncHeartbeatSlice(&heartbeatStateCache.ForwardGroupProbes, resp.ForwardGroupProbes, "forwardGroupProbes", resp.StateSignatures)
	syncHeartbeatSlice(&heartbeatStateCache.GuardRules, resp.GuardRules, "guardRules", resp.StateSignatures)
	syncHeartbeatSlice(&heartbeatStateCache.DNSWatch, resp.DNSWatch, "dnsWatch", resp.StateSignatures)
	for key, value := range resp.StateSignatures {
		if strings.TrimSpace(value) != "" {
			heartbeatStateSignatures[key] = value
		}
	}
	return heartbeatStateSnapshotCopyLocked()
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
	TargetVersion  string `json:"targetVersion"`
	ReleaseVersion string `json:"releaseVersion"`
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

func (scheduler *desiredStatePushScheduler) finishLocked() {
	scheduler.pending, scheduler.running = nil, false
	if scheduler.idleCh != nil {
		close(scheduler.idleCh)
		scheduler.idleCh = nil
	}
}

func (scheduler *desiredStatePushScheduler) schedule(cfg Config, push agentDesiredStatePush) {
	job := desiredStatePushJob{cfg: cfg, push: push}
	scheduler.mu.Lock()
	if scheduler.closed || agentShuttingDown.Load() || agentSuperseded.Load() {
		scheduler.mu.Unlock()
		return
	}
	actionCount := len(desiredStateActions(push.DesiredState))
	if scheduler.running {
		scheduler.pending = &job
		scheduler.mu.Unlock()
		logRateLimited("desired-state-push-coalesced", agentHeartbeatSummaryLogInterval,
			"desired state push coalesced actions=%d runningRules=%d latencyProbes=%d", actionCount, len(push.RunningRules), len(push.RuleLatencyProbes))
		return
	}
	scheduler.running, scheduler.idleCh = true, make(chan struct{})
	scheduler.mu.Unlock()
	logRateLimited("desired-state-push-queued", agentHeartbeatSummaryLogInterval,
		"desired state push accepted actions=%d runningRules=%d latencyProbes=%d", actionCount, len(push.RunningRules), len(push.RuleLatencyProbes))
	go scheduler.run(job)
}

func (scheduler *desiredStatePushScheduler) run(job desiredStatePushJob) {
	for {
		if agentShuttingDown.Load() || agentSuperseded.Load() {
			scheduler.mu.Lock()
			scheduler.finishLocked()
			scheduler.mu.Unlock()
			return
		}
		startedAt := time.Now()
		scheduler.process(job.cfg, job.push)
		scheduler.mu.Lock()
		hasPending := scheduler.pending != nil && !scheduler.closed && !agentShuttingDown.Load() && !agentSuperseded.Load()
		var nextJob desiredStatePushJob
		if !hasPending {
			scheduler.finishLocked()
		} else {
			nextJob, scheduler.pending = *scheduler.pending, nil
		}
		scheduler.mu.Unlock()
		logRateLimited("desired-state-push-processed", agentHeartbeatSummaryLogInterval,
			"desired state push processed actions=%d duration=%s pending=%v", len(desiredStateActions(job.push.DesiredState)), time.Since(startedAt).Round(time.Millisecond), hasPending)
		if !hasPending {
			return
		}
		job = nextJob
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
	g.Policy.BlockHTTP = g.Policy.BlockHTTP || raw.BlockHTTP
	g.Policy.BlockSocks = g.Policy.BlockSocks || raw.BlockSocks
	g.Policy.BlockTLS = g.Policy.BlockTLS || raw.BlockTLS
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
			logRateLimited("heartbeat-pending-continue", agentReportLogInterval,
				"heartbeat continue while actions pending=%d queued=%d workers=%d/%d fromSSE=%v",
				pending, len(actionQueue), atomic.LoadInt64(&actionWorkerStartedCount), actionWorkerConcurrency, fromSSE)
		}
		useKeepalive := (!forceReconcileWake && shouldUseBusyHeartbeat(fromSSE, urgentRefresh, pending, lastFullHeartbeatAt, now)) ||
			shouldUseMetricsOnlyHeartbeat(metricsOnlyMode || metricsWake, fromSSE, urgentRefresh, forceReconcileWake, pending, lastFullHeartbeatAt, now)
		var (
			result         heartbeatResult
			err            error
			forceFullAudit bool
		)
		if useKeepalive {
			result, err = heartbeatKeepalive(cfg)
		} else {
			forceFullAudit = metricsOnlyMode && !lastFullHeartbeatAt.IsZero() && now.Sub(lastFullHeartbeatAt) >= agentFullHeartbeatInterval
			result, err = heartbeat(cfg, fromSSE || urgentRefresh || forceReconcileWake || forceFullAudit)
		}
		requestSkipped := errors.Is(err, errHeartbeatRequestInFlight)
		if requestSkipped {
			restoreHeartbeatWakeIntent(fromSSE, urgentRefresh, forceReconcileWake || forceFullAudit)
			if metricsWake {
				heartbeatMetricsWake.Store(true)
			}
		} else if err != nil {
			op := "heartbeat"
			if useKeepalive {
				op = "heartbeat-keepalive"
			}
			logAgentCommError(op, err)
		} else {
			lastMetricsHeartbeatAt.Store(time.Now().UnixMilli())
			metricsOnlyMode = result.MetricsOnly
			if !useKeepalive {
				if result.ReconciliationCoalesced {
					restoreHeartbeatWakeIntent(fromSSE, urgentRefresh, forceReconcileWake || forceFullAudit)
				} else {
					lastFullHeartbeatAt = time.Now()
				}
			}
		}
		nextInterval := result.NextInterval
		switch {
		case requestSkipped:
			nextInterval = int(agentPresenceInterval / time.Second)
		case err != nil:
			nextInterval = cfg.Interval
		case useKeepalive:
			if nextInterval < 2 {
				nextInterval = cfg.Interval
			}
		case result.ReconciliationCoalesced:
			nextInterval = 5
		default:
			nextInterval = jitterSuccessfulHeartbeatDelaySeconds(successfulHeartbeatDelaySeconds(
				nextInterval, cfg.Interval, agentPresenceSupported.Load(), agentEventStreamConnected.Load(),
			))
		}
		waitTimer := time.NewTimer(time.Duration(max(nextInterval, 2)) * time.Second)
		select {
		case <-shutdownCh:
			waitTimer.Stop()
			return getPendingReexecBinary()
		case <-heartbeatWakeCh:
			stopProtocolGuardRateTimer(waitTimer)
		case <-waitTimer.C:
		}
	}
}
