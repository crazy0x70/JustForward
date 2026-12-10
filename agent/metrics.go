package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv6"
)

var agentStateDir = "/var/lib/justforward-agent"

const (
	tcpingRuleBatchSize                    = 24
	tcpingProbeBatchSize                   = 12
	tcpingMaxConcurrency                   = 16
	tcpingProbeTimeout                     = 2 * time.Second
	tcpingTCPProbeCount                    = 3
	tcpingPingProbeCount                   = 5
	systemPingConcurrency                  = 8
	networkTargetDNSTTL                    = 30 * time.Second
	networkTargetDNSFailureTTL             = 5 * time.Second
	networkTargetDNSCacheMaxEntries        = 1024
	activeTrafficReportEvery               = 10 * time.Second
	steadyTrafficReportEvery               = 30 * time.Second
	idleHostTrafficReportEvery             = 5 * time.Minute
	pendingTrafficReportFile               = "traffic_report.pending"
	trafficReportIdentityFile              = "traffic_report.identity"
	connectDefaultPort                     = 22
	trafficConnectionSourceConntrack       = "conntrack-snapshot-v1"
	trafficConnectionSourceProcessNFT      = "process-nft-v1"
	trafficConnectionSourceProcessIptables = "process-iptables-v1"
)

var (
	tcpingCursorMu              sync.Mutex
	tcpingRuleCursor            int
	tcpingTunnelCursor          int
	tcpingForwardGroupCursor    int
	tcpingCollectRunning        int32
	tcpingProbeRunning          atomic.Bool
	trafficLocalSnapshotRunning atomic.Bool
	systemPingSlots             = make(chan struct{}, systemPingConcurrency)
	networkTargetDNSMu          sync.Mutex
	networkTargetDNSCache       = map[string]networkTargetDNSCacheEntry{}
	networkTargetDNSCalls       = map[string]*networkTargetDNSCall{}
	lookupNetworkTargetIPs      = net.DefaultResolver.LookupIPAddr
	dialNetworkTimeout          = net.DialTimeout
	trafficPrevMu               sync.Mutex
	trafficPrevCache            = map[string]trafficPrevState{}
	conntrackFlowMu             sync.Mutex
	conntrackFlowsByPort        = map[string]map[string]struct{}{}
	conntrackTotalsByPort       = map[string]uint64{}
	freshProcessConnMu          sync.Mutex
	freshProcessConnRule        = map[string]int{}
	trafficStateDir             = agentStateDir
	lastRuleTrafficReportAt     time.Time
	lastHostTrafficReportAt     time.Time
	activeTrafficReportNanos    atomic.Int64
	trafficReportSequence       atomic.Uint64
)

func markFreshProcessConnectionCounter(port, ruleID int) {
	if port <= 0 || ruleID <= 0 {
		return
	}
	freshProcessConnMu.Lock()
	freshProcessConnRule[strconv.Itoa(port)] = ruleID
	freshProcessConnMu.Unlock()
}

func freshProcessConnectionCounter(port string, ruleID int) bool {
	freshProcessConnMu.Lock()
	defer freshProcessConnMu.Unlock()
	return ruleID > 0 && freshProcessConnRule[port] == ruleID
}

func clearFreshProcessConnectionCounter(port string, ruleID int) {
	freshProcessConnMu.Lock()
	if ruleID <= 0 || freshProcessConnRule[port] == ruleID {
		delete(freshProcessConnRule, port)
	}
	freshProcessConnMu.Unlock()
}

type networkTargetDNSCacheEntry struct {
	addresses []string
	expiresAt time.Time
}
type networkTargetDNSCall struct {
	done      chan struct{}
	addresses []string
}
type localRuleState struct {
	Port, ForwardType, TargetIP, Protocol string
	RuleID, TunnelID, TargetPort          int
}
type trafficCounters struct {
	In, Out, Connections uint64
}
type trafficCounterFamily uint8

const (
	trafficCounterFamilyNone trafficCounterFamily = iota
	trafficCounterFamilyIptables
	trafficCounterFamilyNativeNFT
	trafficCounterFamilyProcess
)

func validTrafficConnectionSource(source string) bool {
	switch source {
	case "", trafficConnectionSourceConntrack, trafficConnectionSourceProcessNFT, trafficConnectionSourceProcessIptables, trafficSourceGostNative, trafficSourceGuardNative:
		return true
	default:
		return false
	}
}

func normalizeTrafficConnectionSource(source string) string {
	if validTrafficConnectionSource(source) && source != "" {
		return source
	}
	return trafficConnectionSourceConntrack
}

func isPersistentProcessConnectionSource(source string) bool {
	return source == trafficConnectionSourceProcessNFT || source == trafficConnectionSourceProcessIptables
}

func shouldCollectRuleTraffic(state localRuleState) bool {
	return state.RuleID > 0 && parseStatePort(state.Port) > 0 && trafficCounterFamilyForForwardType(state.ForwardType) != trafficCounterFamilyNone
}

func trafficCounterFamilyForForwardType(forwardType string) trafficCounterFamily {
	n := strings.ToLower(strings.TrimSpace(forwardType))
	switch {
	case n == "justforward" || strings.HasPrefix(n, "justforward-") || n == "gost-tunnel" || strings.HasPrefix(n, "gost-tunnel-"):
		return trafficCounterFamilyNone
	case n == "nftables":
		return trafficCounterFamilyNativeNFT
	case n == "iptables":
		return trafficCounterFamilyIptables
	default:
		return trafficCounterFamilyProcess
	}
}

func collectableRuleTrafficStates(states []localRuleState) []localRuleState {
	filtered := make([]localRuleState, 0, len(states))
	for _, s := range states {
		if shouldCollectRuleTraffic(s) {
			filtered = append(filtered, s)
		}
	}
	return filtered
}

func collectableRuleTrafficPorts(states []localRuleState) map[string]bool {
	ports := map[string]bool{}
	for _, s := range states {
		if shouldCollectRuleTraffic(s) && s.Port != "" {
			ports[s.Port] = true
		}
	}
	return ports
}

func collectableRuleTrafficProtocols(states []localRuleState) map[string]map[string]bool {
	byPort := map[string]map[string]bool{}
	for _, s := range states {
		if !shouldCollectRuleTraffic(s) || s.Port == "" {
			continue
		}
		if byPort[s.Port] == nil {
			byPort[s.Port] = map[string]bool{}
		}
		for _, p := range runtimeProtocols(s.Protocol) {
			byPort[s.Port][p] = true
		}
	}
	return byPort
}

type trafficSnapshotRequirements struct {
	iptables, nativeNFT, processNFT bool
}

func trafficSnapshotRequirementsForStates(states []localRuleState) (req trafficSnapshotRequirements) {
	for _, s := range states {
		if !shouldCollectRuleTraffic(s) {
			continue
		}
		switch trafficCounterFamilyForForwardType(s.ForwardType) {
		case trafficCounterFamilyIptables:
			req.iptables = true
		case trafficCounterFamilyNativeNFT:
			req.nativeNFT = true
		case trafficCounterFamilyProcess:
			req.processNFT = true
		}
	}
	return req
}

func processTrafficNeedsIptablesFallback(states []localRuleState, nftProcessMarkers map[string]bool) bool {
	for _, state := range states {
		if shouldCollectRuleTraffic(state) && trafficCounterFamilyForForwardType(state.ForwardType) == trafficCounterFamilyProcess && !hasCompleteNftProcessLayout(state, nftProcessMarkers) {
			return true
		}
	}
	return false
}

func hasCompleteProcessLayout(state localRuleState, markers map[string]bool, suffixes ...string) bool {
	if state.Port == "" {
		return false
	}
	for _, protocol := range runtimeProtocols(state.Protocol) {
		for _, suffix := range suffixes {
			if !markers[state.Port+":"+protocol+":"+suffix] {
				return false
			}
		}
	}
	return true
}

func hasCompleteNftProcessLayout(state localRuleState, markers map[string]bool) bool {
	return hasCompleteProcessLayout(state, markers, "in", "out")
}

func processConnectionCounterSource(state localRuleState, d trafficDiagnosticsSnapshot) string {
	if trafficCounterFamilyForForwardType(state.ForwardType) != trafficCounterFamilyProcess {
		return ""
	}
	if hasCompleteProcessLayout(state, d.nftProcessMarkers, "in", "out") {
		if hasCompleteProcessLayout(state, d.nftProcessMarkers, "conn") {
			return trafficConnectionSourceProcessNFT
		}
		return ""
	}
	if hasCompleteProcessLayout(state, d.iptablesMarkers, "in", "out", "conn") || hasCompleteProcessLayout(state, d.ip6tablesMarkers, "in", "out", "conn") {
		return trafficConnectionSourceProcessIptables
	}
	return ""
}

func conntrackFallbackTrafficStates(states []localRuleState, d trafficDiagnosticsSnapshot) []localRuleState {
	fallback := make([]localRuleState, 0, len(states))
	for _, s := range states {
		if processConnectionCounterSource(s, d) == "" {
			fallback = append(fallback, s)
		}
	}
	return fallback
}

func connectionCounterForTrafficState(state localRuleState, counters trafficCounters, conntrackTotal uint64, d trafficDiagnosticsSnapshot) (uint64, string) {
	if source := processConnectionCounterSource(state, d); source != "" {
		return counters.Connections, source
	}
	return conntrackTotal, trafficConnectionSourceConntrack
}

func connectionTotalForTrafficState(state localRuleState, counters trafficCounters, conntrackTotal uint64, d trafficDiagnosticsSnapshot) uint64 {
	total, _ := connectionCounterForTrafficState(state, counters, conntrackTotal, d)
	return total
}

func prepareConnectionCounterBaseline(state localRuleState, prev trafficPrevState, total uint64, source string) (uint64, string, uint64) {
	if prev.ruleID == state.RuleID && isNativeTrafficSource(prev.connSource) && prev.connSource != source {
		return total, source, total
	}
	prevTotal := prev.conns
	freshEpoch := isPersistentProcessConnectionSource(source) && freshProcessConnectionCounter(state.Port, state.RuleID)
	if freshEpoch {
		prevTotal = 0
	}
	if trafficCounterFamilyForForwardType(state.ForwardType) == trafficCounterFamilyProcess && isPersistentProcessConnectionSource(prev.connSource) && source == trafficConnectionSourceConntrack {
		return prev.conns, prev.connSource, prev.conns
	}
	if prev.ruleID > 0 && prev.ruleID == state.RuleID && prev.connSource != "" && prev.connSource != source && !freshEpoch {
		if prev.connSource == trafficConnectionSourceConntrack && isPersistentProcessConnectionSource(source) {
			prevTotal = 0
		} else {
			prevTotal = total
		}
	}
	return total, source, prevTotal
}

func shouldCountFreshInitialConnections(initial bool, state localRuleState, source string) bool {
	return initial && isPersistentProcessConnectionSource(source) && freshProcessConnectionCounter(state.Port, state.RuleID)
}

func countersForRuleTrafficState(state localRuleState, iptablesCounters map[string]trafficCounters, nftCounters map[int]trafficCounters, nftProcessCounters map[string]trafficCounters, nftProcessMarkers map[string]bool) trafficCounters {
	switch trafficCounterFamilyForForwardType(state.ForwardType) {
	case trafficCounterFamilyIptables:
		return iptablesCounters[state.Port]
	case trafficCounterFamilyNativeNFT:
		return nftCounters[state.RuleID]
	case trafficCounterFamilyProcess:
		if hasCompleteNftProcessLayout(state, nftProcessMarkers) {
			return nftProcessCounters[state.Port]
		}
		return iptablesCounters[state.Port]
	default:
		return trafficCounters{}
	}
}

func countingLayoutPresentForTrafficState(state localRuleState, d trafficDiagnosticsSnapshot) bool {
	switch trafficCounterFamilyForForwardType(state.ForwardType) {
	case trafficCounterFamilyIptables:
		target := strings.Trim(strings.TrimSpace(state.TargetIP), "[]")
		if net.ParseIP(target) == nil || state.TargetPort <= 0 {
			return true
		}
		if strings.Contains(target, ":") {
			return d.ip6tablesMarkers[state.Port]
		}
		return d.iptablesMarkers[state.Port]
	case trafficCounterFamilyProcess:
		return hasCompleteProcessLayout(state, d.nftProcessMarkers, "in", "out") || hasCompleteProcessLayout(state, d.iptablesMarkers, "in", "out") || hasCompleteProcessLayout(state, d.ip6tablesMarkers, "in", "out")
	default:
		return true
	}
}

func repairMissingCountingLayouts(states []localRuleState, d trafficDiagnosticsSnapshot) map[string]bool {
	missing := map[string]bool{}
	for _, state := range states {
		if state.Port == "" {
			continue
		}
		layoutPresent := countingLayoutPresentForTrafficState(state, d)
		connMissing := trafficCounterFamilyForForwardType(state.ForwardType) == trafficCounterFamilyProcess && layoutPresent && processConnectionCounterSource(state, d) == ""
		if layoutPresent && !connMissing {
			continue
		}
		if !layoutPresent {
			missing[state.Port] = true
		}
		port, err := strconv.Atoi(state.Port)
		if err != nil || port <= 0 || !invalidateCountingChainState(state.Port) {
			continue
		}
		if connMissing {
			markFreshProcessConnectionCounter(port, state.RuleID)
		}
		ensureCountingChainsIfNeeded(runningRule{RuleID: state.RuleID, SourcePort: port, TargetIP: state.TargetIP, TargetPort: state.TargetPort, Protocol: state.Protocol, ForwardType: state.ForwardType})
	}
	return missing
}

type trafficDiagnosticsSnapshot struct {
	iptablesMarkers, ip6tablesMarkers, nftProcessMarkers map[string]bool
	nftMarkers                                           map[int]bool
}
type trafficPrevState struct {
	ruleID                            int
	in, out, conns                    uint64
	connSource, byteSource, byteEpoch string
}
type trafficBaselineUpdate struct {
	port  string
	state trafficPrevState
}
type persistedTrafficBaseline struct {
	Port       string `json:"port"`
	RuleID     int    `json:"ruleId"`
	In         uint64 `json:"in"`
	Out        uint64 `json:"out"`
	Conns      uint64 `json:"conns"`
	ConnSource string `json:"connSource,omitempty"`
	ByteSource string `json:"byteSource,omitempty"`
	ByteEpoch  string `json:"byteEpoch,omitempty"`
}
type pendingTrafficReport struct {
	Payload        map[string]any             `json:"payload"`
	Baselines      []persistedTrafficBaseline `json:"baselines,omitempty"`
	Identity       string                     `json:"identity"`
	HasRuleTraffic bool                       `json:"hasRuleTraffic"`
	HasHostTraffic bool                       `json:"hasHostTraffic"`
	StatCount      int                        `json:"statCount"`
}
type tcpingTask struct {
	Kind, ProbeType, Method, TargetIP, SeriesKey, SeriesLabel, ProbeKey, TopologyKey string
	RuleID, TunnelID, GroupID, MemberID, TargetPort, HopIndex, HopCount              int
	FailoverSeconds, RecoverSeconds, SourcePort                                      int
	GroupHealth                                                                      *forwardGroupHealthSpec
	shared                                                                           *probeRoundCache
}
type probeRoundCache struct {
	mu      sync.Mutex
	entries map[string]*probeRoundEntry
}
type probeRoundEntry struct {
	once        sync.Once
	measurement probeMeasurement
}
type tcpingTaskResult struct {
	Kind    string
	Payload map[string]any
}
type probeMeasurement struct {
	LatencyMs, ProbeCount, ProbeSuccesses int
	Reachable                             bool
	Detail                                string
}

func newProbeRoundCache() *probeRoundCache {
	return &probeRoundCache{entries: map[string]*probeRoundEntry{}}
}

func (c *probeRoundCache) measure(key string, probe func() probeMeasurement) probeMeasurement {
	if c == nil || key == "" {
		return probe()
	}
	c.mu.Lock()
	entry := c.entries[key]
	if entry == nil {
		entry = &probeRoundEntry{}
		c.entries[key] = entry
	}
	c.mu.Unlock()
	entry.once.Do(func() { entry.measurement = probe() })
	return entry.measurement
}

func probeRoundKey(method, host string, port int) string {
	if target := strings.ToLower(strings.TrimSpace(host)); target != "" {
		return method + "|" + target + "|" + strconv.Itoa(port)
	}
	return ""
}

func newTrafficReportID() string {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err == nil {
		return "agent-" + hex.EncodeToString(nonce)
	}
	return fmt.Sprintf("agent-%x-%x", time.Now().UnixNano(), trafficReportSequence.Add(1))
}

func trafficReportProducerID(identity string) string { return "agent-" + strings.TrimSpace(identity) }
func pendingTrafficReportPath() string               { return trafficStateDir + "/" + pendingTrafficReportFile }
func trafficReportIdentity(cfg Config) string {
	return trafficReportIdentityForPanel(cfg, currentPanelURL(cfg))
}
func trafficReportIdentityForPanel(cfg Config, panelURL string) string {
	hash := sha256.Sum256([]byte(strings.TrimRight(strings.TrimSpace(panelURL), "/") + "\x00" + cfg.Token))
	return hex.EncodeToString(hash[:])
}

func writeTrafficStateFile(path string, data []byte, mode os.FileMode) (err error) {
	if err = ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return err
	}
	if err = os.MkdirAll(trafficStateDir, 0755); err != nil {
		return err
	}
	file, err := os.CreateTemp(trafficStateDir, ".traffic-state-*")
	if err != nil {
		return err
	}
	tmp, closed := file.Name(), false
	defer func() {
		if err != nil {
			if !closed {
				_ = file.Close()
			}
			_ = os.Remove(tmp)
		}
	}()
	if err = file.Chmod(mode); err != nil {
		return err
	}
	if _, err = file.Write(data); err != nil {
		return err
	}
	if err = file.Sync(); err != nil {
		return err
	}
	closed = true
	if err = file.Close(); err != nil {
		return err
	}
	return replaceTrafficStateFile(tmp, path, trafficStateDir)
}

func ensureTrafficReportIdentity(identity string) error {
	if strings.TrimSpace(identity) == "" {
		return fmt.Errorf("traffic report identity is empty")
	}
	if err := ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return err
	}
	path := trafficStateDir + "/" + trafficReportIdentityFile
	raw, err := os.ReadFile(path)
	if err == nil && strings.TrimSpace(string(raw)) == identity {
		return nil
	}
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := clearTrafficBaselinesForIdentityChange(); err != nil {
		return err
	}
	return writeTrafficStateFile(path, []byte(identity+"\n"), 0600)
}

func trafficReportString(payload map[string]any, field string) (string, bool) {
	v, ok := payload[field].(string)
	return v, ok && v != "" && v == strings.TrimSpace(v)
}

func toAnySlice[T any](items []T) ([]any, bool) {
	out := make([]any, len(items))
	for i := range items {
		out[i] = items[i]
	}
	return out, true
}

func trafficReportSlice(value any) ([]any, bool) {
	switch typed := value.(type) {
	case []any:
		return typed, true
	case [][]any:
		return toAnySlice(typed)
	case []map[string]any:
		return toAnySlice(typed)
	default:
		return nil, false
	}
}

func trafficReportInteger(value any) (int, bool) {
	u, ok := trafficReportUint(value)
	if !ok || u == 0 || u > uint64(^uint(0)>>1) {
		return 0, false
	}
	return int(u), true
}

func trafficReportUint(value any) (uint64, bool) {
	switch v := value.(type) {
	case uint64:
		return v, true
	case uint:
		return uint64(v), true
	case uint32:
		return uint64(v), true
	case int:
		return uint64(v), v >= 0
	case int32:
		return uint64(v), v >= 0
	case int64:
		return uint64(v), v >= 0
	case float64:
		if v < 0 || v != math.Trunc(v) {
			return 0, false
		}
		parsed, err := strconv.ParseUint(strconv.FormatFloat(v, 'f', -1, 64), 10, 64)
		return parsed, err == nil
	case json.Number:
		parsed, err := strconv.ParseUint(v.String(), 10, 64)
		return parsed, err == nil
	default:
		return 0, false
	}
}

func validateTrafficReportNumbers(values ...any) bool {
	for _, value := range values {
		if _, ok := trafficReportUint(value); !ok {
			return false
		}
	}
	return true
}

func pendingTrafficPayloadSummary(payload map[string]any) ([]int, bool, error) {
	objectStats, hasObject := payload["stats"]
	compactStats, hasCompact := payload["s"]
	if hasObject == hasCompact {
		return nil, false, fmt.Errorf("traffic report must contain exactly one stats representation")
	}
	rawStats, hostKey, forbiddenHostKey := compactStats, "h", "hostTraffic"
	if hasObject {
		rawStats, hostKey, forbiddenHostKey = objectStats, "hostTraffic", "h"
	}
	rows, ok := trafficReportSlice(rawStats)
	if !ok {
		return nil, false, fmt.Errorf("traffic report stats is not an array")
	}
	ruleIDs := make([]int, 0, len(rows))
	for _, rawRow := range rows {
		var rid any
		var counters []any
		if hasObject {
			row, ok := rawRow.(map[string]any)
			if !ok {
				return nil, false, fmt.Errorf("traffic report stats contains an invalid row")
			}
			rid, counters = row["ruleId"], []any{row["bytesIn"], row["bytesOut"], row["connections"]}
		} else {
			row, ok := trafficReportSlice(rawRow)
			if !ok || len(row) != 4 {
				return nil, false, fmt.Errorf("traffic report compact stats contains an invalid row")
			}
			rid, counters = row[0], row[1:]
		}
		ruleID, ok := trafficReportInteger(rid)
		if !ok || !validateTrafficReportNumbers(counters...) {
			return nil, false, fmt.Errorf("traffic report stats contains invalid counters")
		}
		ruleIDs = append(ruleIDs, ruleID)
	}
	if _, mixed := payload[forbiddenHostKey]; mixed {
		return nil, false, fmt.Errorf("traffic report mixes compact and object host traffic")
	}
	host, hasHost := payload[hostKey]
	if hasHost {
		if hasObject {
			vals, ok := host.(map[string]any)
			if !ok || !validateTrafficReportNumbers(vals["bytesIn"], vals["bytesOut"]) {
				return nil, false, fmt.Errorf("traffic report host traffic is invalid")
			}
		} else if vals, ok := trafficReportSlice(host); !ok || len(vals) != 2 || !validateTrafficReportNumbers(vals...) {
			return nil, false, fmt.Errorf("traffic report compact host traffic is invalid")
		}
	}
	return ruleIDs, hasHost, nil
}

func validatePendingTrafficReport(report pendingTrafficReport) error {
	identity := report.Identity
	if decoded, err := hex.DecodeString(identity); err != nil || len(decoded) != sha256.Size || identity != strings.ToLower(identity) {
		return fmt.Errorf("traffic report identity is invalid")
	}
	if reportID, ok := trafficReportString(report.Payload, "reportId"); !ok || len(reportID) > 128 {
		return fmt.Errorf("traffic report id is invalid")
	}
	if producerID, ok := trafficReportString(report.Payload, "reportProducerId"); !ok || len(producerID) > 128 || producerID != trafficReportProducerID(identity) {
		return fmt.Errorf("traffic report producer id is invalid")
	}
	ruleIDs, hasHostTraffic, err := pendingTrafficPayloadSummary(report.Payload)
	if err != nil {
		return err
	}
	if report.StatCount != len(ruleIDs) || report.StatCount != len(report.Baselines) {
		return fmt.Errorf("traffic report stats and baselines do not match")
	}
	if report.HasRuleTraffic != (report.StatCount > 0) || report.HasHostTraffic != hasHostTraffic {
		return fmt.Errorf("traffic report content flags do not match payload")
	}
	if report.StatCount == 0 && !report.HasHostTraffic {
		return fmt.Errorf("traffic report has no traffic payload")
	}
	ruleCounts := make(map[int]int, len(ruleIDs))
	for _, id := range ruleIDs {
		ruleCounts[id]++
	}
	ports := make(map[string]struct{}, len(report.Baselines))
	for _, b := range report.Baselines {
		portText := strings.TrimSpace(b.Port)
		if port, err := strconv.Atoi(portText); err != nil || !validActionPort(port) || strconv.Itoa(port) != portText {
			return fmt.Errorf("traffic report baseline port is invalid")
		}
		if _, dup := ports[portText]; dup {
			return fmt.Errorf("traffic report contains duplicate baseline port %s", portText)
		}
		ports[portText] = struct{}{}
		if !validTrafficConnectionSource(b.ConnSource) {
			return fmt.Errorf("traffic report baseline connection source is invalid")
		}
		if !validTrafficByteIdentity(b.ByteSource, b.ByteEpoch) {
			return fmt.Errorf("traffic report baseline byte source is invalid")
		}
		if b.RuleID <= 0 || ruleCounts[b.RuleID] <= 0 {
			return fmt.Errorf("traffic report baseline rule does not match payload")
		}
		ruleCounts[b.RuleID]--
	}
	for _, rem := range ruleCounts {
		if rem != 0 {
			return fmt.Errorf("traffic report baseline rules do not match payload")
		}
	}
	return nil
}

func persistedTrafficBaselines(updates []trafficBaselineUpdate) []persistedTrafficBaseline {
	out := make([]persistedTrafficBaseline, 0, len(updates))
	for _, u := range updates {
		out = append(out, persistedTrafficBaseline{
			Port: u.port, RuleID: u.state.ruleID, In: u.state.in, Out: u.state.out, Conns: u.state.conns,
			ConnSource: u.state.connSource, ByteSource: u.state.byteSource, ByteEpoch: u.state.byteEpoch,
		})
	}
	return out
}

func pendingTrafficBaselineUpdates(baselines []persistedTrafficBaseline) []trafficBaselineUpdate {
	out := make([]trafficBaselineUpdate, 0, len(baselines))
	for _, b := range baselines {
		if strings.TrimSpace(b.Port) != "" && b.RuleID > 0 {
			out = append(out, trafficBaselineUpdate{
				port: b.Port,
				state: trafficPrevState{
					ruleID: b.RuleID, in: b.In, out: b.Out, conns: b.Conns,
					connSource: normalizeTrafficConnectionSource(b.ConnSource), byteSource: b.ByteSource, byteEpoch: b.ByteEpoch,
				},
			})
		}
	}
	return out
}

func savePendingTrafficReport(report pendingTrafficReport) error {
	if err := validatePendingTrafficReport(report); err != nil {
		return fmt.Errorf("validate pending traffic report: %w", err)
	}
	raw, err := json.Marshal(report)
	if err != nil {
		return err
	}
	return writeTrafficStateFile(pendingTrafficReportPath(), raw, 0600)
}

func clearTrafficBaselinesForIdentityChange() error {
	if err := ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return err
	}
	files, err := os.ReadDir(trafficStateDir)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	for _, f := range files {
		if name := f.Name(); strings.HasPrefix(name, "traffic_") && strings.HasSuffix(name, ".prev") {
			if err := removeTrafficStateFile(trafficStateDir+"/"+name, trafficStateDir); err != nil {
				return err
			}
		}
	}
	if err := removeTrafficStateFile(pendingTrafficReportPath(), trafficStateDir); err != nil {
		return err
	}
	trafficPrevMu.Lock()
	trafficPrevCache = map[string]trafficPrevState{}
	trafficPrevMu.Unlock()
	conntrackFlowMu.Lock()
	conntrackFlowsByPort, conntrackTotalsByPort = map[string]map[string]struct{}{}, map[string]uint64{}
	conntrackFlowMu.Unlock()
	freshProcessConnMu.Lock()
	freshProcessConnRule = map[string]int{}
	freshProcessConnMu.Unlock()
	lastRuleTrafficReportAt, lastHostTrafficReportAt = time.Time{}, time.Time{}
	return nil
}

func loadPendingTrafficReport(expectedIdentity string) (pendingTrafficReport, bool, error) {
	if err := ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return pendingTrafficReport{}, false, err
	}
	raw, err := os.ReadFile(pendingTrafficReportPath())
	if err != nil {
		if os.IsNotExist(err) {
			return pendingTrafficReport{}, false, nil
		}
		return pendingTrafficReport{}, false, err
	}
	var report pendingTrafficReport
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&report); err != nil {
		return pendingTrafficReport{}, false, fmt.Errorf("decode pending traffic report: %w", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		if err == nil {
			return pendingTrafficReport{}, false, fmt.Errorf("decode pending traffic report: multiple JSON values")
		}
		return pendingTrafficReport{}, false, fmt.Errorf("decode pending traffic report trailing data: %w", err)
	}
	if err := validatePendingTrafficReport(report); err != nil {
		return pendingTrafficReport{}, false, fmt.Errorf("validate pending traffic report: %w", err)
	}
	if expectedIdentity != "" && report.Identity != expectedIdentity {
		return pendingTrafficReport{}, false, clearTrafficBaselinesForIdentityChange()
	}
	return report, true, nil
}

func completePendingTrafficReport(report pendingTrafficReport) error {
	if err := ensureTrafficStateDirectoryDurable(trafficStateDir); err != nil {
		return err
	}
	if err := validatePendingTrafficReport(report); err != nil {
		return fmt.Errorf("validate pending traffic report: %w", err)
	}
	updates := pendingTrafficBaselineUpdates(report.Baselines)
	currentUpdates := updates[:0]
	for _, u := range updates {
		rawRuleID, err := os.ReadFile(trafficStateDir + "/port_" + u.port + ".rule")
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return fmt.Errorf("read current traffic rule port %s: %w", u.port, err)
		}
		currentRuleID, err := strconv.Atoi(strings.TrimSpace(string(rawRuleID)))
		if err != nil || currentRuleID <= 0 {
			return fmt.Errorf("read current traffic rule port %s: invalid rule id", u.port)
		}
		if currentRuleID == u.state.ruleID {
			currentUpdates = append(currentUpdates, u)
		}
	}
	if err := commitTrafficBaselines(true, currentUpdates); err != nil {
		return err
	}
	if err := removeTrafficStateFile(pendingTrafficReportPath(), trafficStateDir); err != nil {
		return err
	}
	if report.HasRuleTraffic {
		lastRuleTrafficReportAt = time.Now()
	}
	if report.HasHostTraffic {
		lastHostTrafficReportAt = time.Now()
	}
	return nil
}

func shouldReportRuleTraffic(statCount int, now time.Time) bool {
	return statCount > 0 && (lastRuleTrafficReportAt.IsZero() || now.Sub(lastRuleTrafficReportAt) >= currentActiveTrafficReportInterval())
}
func currentActiveTrafficReportInterval() time.Duration {
	return agentPeriodicInterval(configuredActiveTrafficReportInterval(), "traffic")
}
func configuredActiveTrafficReportInterval() time.Duration {
	if d := time.Duration(activeTrafficReportNanos.Load()); d >= activeTrafficReportEvery && d <= steadyTrafficReportEvery {
		return d
	}
	return activeTrafficReportEvery
}

func setActiveTrafficReportIntervalSeconds(seconds int) {
	if seconds <= 0 {
		return
	}
	interval := min(max(time.Duration(seconds)*time.Second, activeTrafficReportEvery), steadyTrafficReportEvery)
	prev := configuredActiveTrafficReportInterval()
	activeTrafficReportNanos.Store(int64(interval))
	if interval < prev {
		trafficCollectMu.Lock()
		nextTrafficCollectInterval = min(nextTrafficCollectInterval, interval)
		trafficCollectMu.Unlock()
		wakeAgentMetricsScheduler()
	}
}

func shouldIncludeHostTraffic(reportingRuleTraffic bool, now time.Time) bool {
	return reportingRuleTraffic || lastHostTrafficReportAt.IsZero() || now.Sub(lastHostTrafficReportAt) >= idleHostTrafficReportEvery
}

func postAndCompleteTrafficReport(cfg Config, reportPanelURL string, pending pendingTrafficReport, errKey, errLabel string, onComplete func()) {
	response := map[string]any{}
	if err := postToPanelURL(cfg, reportPanelURL, "/api/agent/traffic", pending.Payload, &response); err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError(errKey, err)
		} else {
			logRateLimited(errKey+"-failed", agentReportLogInterval, "%s failed stats=%d: %v", errLabel, pending.StatCount, err)
		}
		return
	}
	updateSourceAnalyticsPolicy(response)
	if seconds, ok := response["trafficReportInterval"].(float64); ok {
		setActiveTrafficReportIntervalSeconds(int(seconds))
	}
	if err := completePendingTrafficReport(pending); err != nil {
		logRateLimited("traffic-report-complete-failed", agentReportLogInterval, "traffic report baseline commit failed stats=%d: %v", pending.StatCount, err)
		return
	}
	if onComplete != nil {
		onComplete()
	}
}

func scheduleTrafficCollection(cfg Config) bool {
	now := time.Now()
	trafficCollectMu.Lock()
	if trafficCollectRunning || (!lastTrafficCollectAt.IsZero() && now.Sub(lastTrafficCollectAt) < nextTrafficCollectInterval) || atomic.LoadInt64(&actionPendingCount) > 0 {
		trafficCollectMu.Unlock()
		return false
	}
	trafficCollectRunning, lastTrafficCollectAt = true, now
	trafficCollectMu.Unlock()
	go func() {
		next := collectTraffic(cfg)
		trafficCollectMu.Lock()
		nextTrafficCollectInterval, lastTrafficCollectAt, trafficCollectRunning = next, time.Now(), false
		trafficCollectMu.Unlock()
	}()
	return true
}

func prioritizeTrafficCollectionForRules(ruleCount int) {
	if ruleCount <= 0 {
		return
	}
	trafficCollectMu.Lock()
	if nextTrafficCollectInterval >= idleHostTrafficReportEvery {
		lastTrafficCollectAt, nextTrafficCollectInterval = time.Time{}, trafficCollectInterval
	}
	trafficCollectMu.Unlock()
}

func collectTraffic(cfg Config) time.Duration {
	started := time.Now()
	var quietWait time.Duration
	activeElapsed := func() time.Duration { return max(time.Since(started)-quietWait, 0) }
	discoveredStates := readLocalRuleStates()
	states := collectableRuleTrafficStates(discoveredStates)
	nextInterval := trafficCollectionIntervalForRuleCount(len(states))
	defer func() {
		if elapsed := activeElapsed(); elapsed >= nextInterval/2 {
			logRateLimited("traffic-collect-slow", 5*time.Minute, "traffic collect slow rules=%d discovered=%d duration=%s nextInterval=%s", len(states), len(discoveredStates), elapsed.Truncate(time.Millisecond), trafficCollectBackoffInterval(nextInterval, elapsed))
		}
	}()
	stats, pendingBaselines, watched := []map[string]any{}, make([]trafficBaselineUpdate, 0, len(states)), len(states)
	reportPanelURL := currentPanelURL(cfg)
	reportIdentity := trafficReportIdentityForPanel(cfg, reportPanelURL)
	if err := ensureTrafficReportIdentity(reportIdentity); err != nil {
		logRateLimited("traffic-report-identity-failed", agentReportLogInterval, "traffic report identity state failed: %v", err)
		return trafficCollectBackoffInterval(nextInterval, time.Since(started))
	}
	pending, hasPending, err := loadPendingTrafficReport(reportIdentity)
	if err != nil {
		logRateLimited("traffic-report-pending-load-failed", agentReportLogInterval, "traffic report pending state load failed: %v", err)
		return trafficCollectBackoffInterval(nextInterval, time.Since(started))
	}
	if hasPending {
		postAndCompleteTrafficReport(cfg, reportPanelURL, pending, "traffic-report-retry", "traffic report retry", func() {
			logRateLimited("traffic-report-ok", 5*time.Minute, "traffic report retry ok stats=%d hostTraffic=%v", pending.StatCount, pending.HasHostTraffic)
		})
		return trafficCollectBackoffInterval(trafficCollectionIntervalForRuleCount(len(states)), time.Since(started))
	}
	if len(states) > 0 {
		quietWait = waitForTCPingProbeQuiet(1500*time.Millisecond, 20*time.Millisecond)
	}
	trafficLocalSnapshotRunning.Store(true)
	defer trafficLocalSnapshotRunning.Store(false)
	if len(states) > 0 {
		kernelUnavailable := kernelTrafficUnavailable()
		req := trafficSnapshotRequirementsForStates(states)
		iptablesCounters, nftCounters, nftProcessCounters := map[string]trafficCounters{}, map[int]trafficCounters{}, map[string]trafficCounters{}
		diag := trafficDiagnosticsSnapshot{iptablesMarkers: map[string]bool{}, ip6tablesMarkers: map[string]bool{}, nftMarkers: map[int]bool{}, nftProcessMarkers: map[string]bool{}}
		if req.nativeNFT && !kernelUnavailable {
			nftCounters, diag.nftMarkers = nftablesCounterSnapshotWithDiagnostics()
		}
		if req.processNFT && !kernelUnavailable {
			nftProcessCounters, diag.nftProcessMarkers = nftProcessCounterSnapshotWithDiagnostics()
		}
		if !kernelUnavailable && (req.iptables || processTrafficNeedsIptablesFallback(states, diag.nftProcessMarkers)) {
			var iptDiag trafficDiagnosticsSnapshot
			iptablesCounters, iptDiag = iptablesCounterSnapshotWithDiagnostics()
			diag.iptablesMarkers, diag.ip6tablesMarkers = iptDiag.iptablesMarkers, iptDiag.ip6tablesMarkers
		}
		var fallbackStates, kernelStates []localRuleState
		for _, s := range states {
			if kernelUnavailable || !countingLayoutPresentForTrafficState(s, diag) {
				fallbackStates = append(fallbackStates, s)
			}
		}
		nativeSamples := gostNativeTrafficSnapshot(states)
		if nativeSamples == nil {
			nativeSamples = map[string]nativeTrafficSample{}
		}
		for port, sample := range guardNativeTrafficSnapshot(fallbackStates) {
			nativeSamples[port] = sample
		}
		for _, s := range states {
			if _, native := nativeSamples[s.Port]; !native {
				kernelStates = append(kernelStates, s)
			}
		}
		connCounts, connTotals := map[string]uint64{}, map[string]uint64{}
		if !kernelUnavailable {
			connCounts, connTotals = conntrackConnectionsSnapshot(conntrackFallbackTrafficStates(kernelStates, diag))
		}
		missingLayouts := repairMissingCountingLayouts(kernelStates, diag)
		if len(fallbackStates) > 0 && shouldLogAgentReport("traffic-counter-compatibility", 5*time.Minute) {
			unavailable := 0
			for _, s := range fallbackStates {
				if _, native := nativeSamples[s.Port]; !native {
					unavailable++
				}
			}
			logf("traffic compatibility nativeRules=%d unavailable=%d; native=listener-payload-bytes; unavailable rules require NET_ADMIN/kernel tools or a native-statistics engine (GOST/JustForward)", len(nativeSamples), unavailable)
		}
		for _, s := range states {
			nativeSample, native := nativeSamples[s.Port]
			if missingLayouts[s.Port] || (kernelUnavailable && !native) {
				continue
			}
			counters := countersForRuleTrafficState(s, iptablesCounters, nftCounters, nftProcessCounters, diag.nftProcessMarkers)
			byteSource, byteEpoch := kernelTrafficByteSource(s, diag), ""
			if native {
				counters, byteSource, byteEpoch = nativeSample.counters, nativeSample.source, nativeSample.epoch
			}
			prev := readPrevState(s.Port)
			prevConns, initialBaseline := prev.conns, prev.ruleID <= 0 || prev.ruleID != s.RuleID
			din, dout, newByteBaseline := trafficByteDeltas(prev, s.RuleID, counters, byteSource, byteEpoch)
			connTotal, connSource := connectionCounterForTrafficState(s, counters, connTotals[s.Port], diag)
			if native {
				connTotal, connSource = counters.Connections, nativeSample.source
				if newByteBaseline || prev.connSource != connSource || connTotal < prevConns {
					prevConns = connTotal
				}
			} else {
				connTotal, connSource, prevConns = prepareConnectionCounterBaseline(s, prev, connTotal, connSource)
			}
			dconns := delta(connTotal, prevConns)
			if initialBaseline && !shouldCountFreshInitialConnections(initialBaseline, s, connSource) {
				dconns = 0
			}
			nextBaseline := trafficPrevState{ruleID: s.RuleID, in: counters.In, out: counters.Out, conns: connTotal, connSource: connSource, byteSource: byteSource, byteEpoch: byteEpoch}
			if din > 0 || dout > 0 || dconns > 0 {
				stats = append(stats, map[string]any{"ruleId": s.RuleID, "bytesIn": din, "bytesOut": dout, "connections": dconns})
				pendingBaselines = append(pendingBaselines, trafficBaselineUpdate{port: s.Port, state: nextBaseline})
			} else if err := writePrevState(s.Port, nextBaseline); err != nil {
				logRateLimited("traffic-baseline-write-failed", agentReportLogInterval, "traffic baseline write failed port=%s rule=%d: %v", s.Port, s.RuleID, err)
			}
			if !native {
				logTrafficCounterDiagnostic(s, counters, din, dout, connCounts[s.Port], nftCounters, diag)
			}
		}
	}
	now := time.Now()
	reportRuleTraffic := shouldReportRuleTraffic(len(stats), now)
	var hostTraffic map[string]any
	if shouldIncludeHostTraffic(reportRuleTraffic, now) {
		hostTraffic = map[string]any{"bytesIn": netBytes(0), "bytesOut": netBytes(1)}
	}
	var reportBytesIn, reportBytesOut uint64
	for _, stat := range stats {
		if v, ok := trafficReportUint(stat["bytesIn"]); ok {
			reportBytesIn += v
		}
		if v, ok := trafficReportUint(stat["bytesOut"]); ok {
			reportBytesOut += v
		}
	}
	payload := map[string]any{"stats": stats}
	if hostTraffic != nil {
		payload["hostTraffic"] = hostTraffic
	}
	if compactAgentReports.Load() {
		compactStats := make([][]any, 0, len(stats))
		for _, stat := range stats {
			compactStats = append(compactStats, []any{stat["ruleId"], stat["bytesIn"], stat["bytesOut"], stat["connections"]})
		}
		payload = map[string]any{"s": compactStats}
		if hostTraffic != nil {
			payload["h"] = []any{hostTraffic["bytesIn"], hostTraffic["bytesOut"]}
		}
	}
	if reportRuleTraffic || hostTraffic != nil {
		sourceRows, sourceStatus := collectSourceAnalytics(discoveredStates)
		trafficLocalSnapshotRunning.Store(false)
		if sourceAnalyticsEnabled.Load() {
			payload["sourceSamples"], payload["sourceStatus"], payload["sourceSampledAt"] = sourceRows, sourceStatus, time.Now().Unix()
		}
		payload["reportId"], payload["reportProducerId"] = newTrafficReportID(), trafficReportProducerID(reportIdentity)
		pending := pendingTrafficReport{
			Payload: payload, Baselines: persistedTrafficBaselines(pendingBaselines),
			Identity: reportIdentity, HasRuleTraffic: len(stats) > 0, HasHostTraffic: hostTraffic != nil, StatCount: len(stats),
		}
		if err := savePendingTrafficReport(pending); err != nil {
			logRateLimited("traffic-report-persist-failed", agentReportLogInterval, "traffic report pending state failed stats=%d: %v", len(stats), err)
			return trafficCollectBackoffInterval(trafficCollectionIntervalForRuleCount(len(states)), activeElapsed())
		}
		postAndCompleteTrafficReport(cfg, reportPanelURL, pending, "traffic-report", fmt.Sprintf("traffic report watched=%d", watched), func() {
			logRateLimited("traffic-report-ok", 5*time.Minute, "traffic report ok watched=%d collectable=%d stats=%d bytes=%d/%d hostTraffic=%v", watched, len(states), len(stats), reportBytesIn, reportBytesOut, hostTraffic != nil)
		})
	} else {
		trafficLocalSnapshotRunning.Store(false)
	}
	if len(states) > 0 && len(stats) == 0 && hostTraffic == nil {
		logRateLimited("traffic-collect-empty", 5*time.Minute, "traffic collect no deltas watched=%d collectable=%d discovered=%d", watched, len(states), len(discoveredStates))
	}
	return trafficCollectBackoffInterval(trafficCollectionIntervalForRuleCount(len(states)), activeElapsed())
}

func trafficCollectionIntervalForRuleCount(count int) time.Duration {
	interval := trafficCollectIntervalForRuleCount(count)
	if count > 0 {
		interval = max(interval, currentActiveTrafficReportInterval())
	}
	return interval
}

func trafficCollectIntervalForRuleCount(count int) time.Duration {
	switch {
	case count <= 0:
		return idleHostTrafficReportEvery
	case count >= 500:
		return 15 * time.Second
	case count >= 300:
		return 12 * time.Second
	case count >= 150:
		return 8 * time.Second
	case count >= 50:
		return 5 * time.Second
	default:
		return trafficCollectInterval
	}
}

func trafficCollectBackoffInterval(base, elapsed time.Duration) time.Duration {
	if base >= idleHostTrafficReportEvery {
		return base
	}
	next := base
	if elapsed >= 5*time.Second {
		next = base * 3
	} else if elapsed >= 2*time.Second {
		next = base * 2
	}
	return min(max(next, trafficCollectInterval), trafficCollectMaxInterval)
}

func waitForFlagQuiet(check func() bool, maxWait, step time.Duration) time.Duration {
	if maxWait <= 0 || !check() {
		return 0
	}
	if step <= 0 {
		step = 20 * time.Millisecond
	}
	started := time.Now()
	for deadline := started.Add(maxWait); check(); {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return time.Since(started)
		}
		time.Sleep(min(step, remaining))
	}
	return time.Since(started)
}

func waitForTrafficCollectionQuiet(maxWait, step time.Duration) {
	waitForFlagQuiet(trafficLocalSnapshotRunning.Load, maxWait, step)
}
func waitForTCPingProbeQuiet(maxWait, step time.Duration) time.Duration {
	return waitForFlagQuiet(tcpingProbeRunning.Load, maxWait, step)
}

func collectTCPing(cfg Config, ruleProbes []ruleLatencyProbe, probes []tunnelProbe, groupProbes []forwardGroupProbe, force bool, startActionEpoch uint64, startedWithActionsPending bool) {
	defer tcpingProbeRunning.Store(false)
	waitForTrafficCollectionQuiet(1500*time.Millisecond, 20*time.Millisecond)
	directProbeByRuleID := map[int]ruleLatencyProbe{}
	for _, p := range ruleProbes {
		if p.RuleID > 0 && p.TunnelID <= 0 {
			directProbeByRuleID[p.RuleID] = p
		}
	}
	seenDirectRuleIDs := map[int]bool{}
	var ruleTasks []tcpingTask
	for _, state := range readLocalRuleStates() {
		if task, ok := buildRuleLatencyProbeTaskWithOverride(state, directProbeByRuleID); ok {
			seenDirectRuleIDs[task.RuleID] = true
			ruleTasks = append(ruleTasks, task)
		}
	}
	for _, p := range ruleProbes {
		if p.TunnelID <= 0 {
			if !seenDirectRuleIDs[p.RuleID] {
				if task, ok := buildExplicitDirectRuleLatencyProbeTask(p); ok {
					seenDirectRuleIDs[task.RuleID] = true
					ruleTasks = append(ruleTasks, task)
				}
			}
		} else if task, ok := buildExplicitRuleLatencyProbeTask(p); ok {
			ruleTasks = append(ruleTasks, task)
		}
	}
	tunnelTasks := buildTunnelProbeTasks(probes)
	var forwardGroupTasks []tcpingTask
	for _, p := range groupProbes {
		method, targetIP := normalizeForwardGroupProbeMethod(p.Method, p.TargetPort), strings.TrimSpace(p.TargetIP)
		if p.GroupID <= 0 || p.HopCount <= 0 || (method != "self" && targetIP == "") || (method == "tcp" && p.TargetPort <= 0) {
			continue
		}
		forwardGroupTasks = append(forwardGroupTasks, tcpingTask{
			Kind: "forwardGroup", GroupID: p.GroupID, MemberID: p.MemberID, ProbeType: p.ProbeType,
			Method: method, TargetIP: targetIP, TargetPort: p.TargetPort, HopIndex: p.HopIndex, HopCount: p.HopCount,
			FailoverSeconds: p.FailoverSeconds, RecoverSeconds: p.RecoverSeconds, ProbeKey: p.ProbeKey, TopologyKey: p.TopologyKey,
		})
	}
	var healthRuleTasks, ordinaryRuleTasks []tcpingTask
	for _, t := range ruleTasks {
		if t.GroupHealth != nil {
			healthRuleTasks = append(healthRuleTasks, t)
		} else {
			ordinaryRuleTasks = append(ordinaryRuleTasks, t)
		}
	}
	cycleInterval := tcpingDueInterval(len(ruleTasks), len(tunnelTasks)+len(forwardGroupTasks))
	ruleLimit := tcpingDynamicBatchLimit(len(ordinaryRuleTasks), tcpingRuleBatchSize, tcpingRoundsForWindow(cycleInterval, 3*time.Minute), 256)
	if force {
		ruleLimit = len(ordinaryRuleTasks)
	}
	tcpingCursorMu.Lock()
	selected := append(slices.Clone(healthRuleTasks), rotateTCPingTasks(ordinaryRuleTasks, &tcpingRuleCursor, ruleLimit)...)
	selected = append(selected, rotateTCPingTasks(tunnelTasks, &tcpingTunnelCursor, len(tunnelTasks))...)
	selected = append(selected, rotateTCPingTasks(forwardGroupTasks, &tcpingForwardGroupCursor, len(forwardGroupTasks))...)
	tcpingCursorMu.Unlock()
	if len(selected) == 0 {
		return
	}
	results, tunnels, forwardGroups := runTCPingTasks(selected)
	tcpingProbeRunning.Store(false)
	results, tunnels, forwardGroups = filterRuntimeProbeResultsAfterActions(startActionEpoch, startedWithActionsPending, force, results, tunnels, forwardGroups)
	plan := agentTCPingReportGate.plan(results, tunnels, forwardGroups, force, time.Now())
	results, tunnels, forwardGroups = plan.results, plan.tunnels, plan.forwardGroups
	if len(results) == 0 && len(tunnels) == 0 && len(forwardGroups) == 0 {
		return
	}
	payload := map[string]any{"results": results, "tunnels": tunnels, "forwardGroups": forwardGroups, "force": force}
	if err := post(cfg, "/api/agent/tcping", payload, &map[string]any{}); err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError("tcping-report", err)
		} else {
			logRateLimited("tcping-report-failed", agentReportLogInterval, "tcping report failed rules=%d tunnels=%d groups=%d: %v", len(results), len(tunnels), len(forwardGroups), err)
		}
		return
	}
	agentTCPingReportGate.commit(plan)
	if agentVerboseLogs && (len(tunnels) > 0 || len(forwardGroups) > 0) && shouldLogAgentReport("tcping-report-ok", agentReportLogInterval) {
		total, timeouts, avgLatency := summarizeTCPingReport(results, tunnels, forwardGroups)
		logf("tcping report ok rules=%d tunnels=%d groups=%d timeouts=%d/%d avg=%s", len(results), len(tunnels), len(forwardGroups), timeouts, total, avgLatency)
	}
}

func filterRuntimeProbeResultsAfterActions(startActionEpoch uint64, startedWithActionsPending, force bool, results, tunnels, forwardGroups []map[string]any) ([]map[string]any, []map[string]any, []map[string]any) {
	endEpoch, pending := runtimeActionEpoch.Load(), atomic.LoadInt64(&actionPendingCount)
	if !startedWithActionsPending && pending == 0 && endEpoch == startActionEpoch {
		return results, tunnels, forwardGroups
	}
	if len(results) > 0 || len(tunnels) > 0 || len(forwardGroups) > 0 {
		logVerbosef("tcping runtime results discarded after action change epoch=%d->%d pending=%d rules=%d tunnels=%d groups=%d",
			startActionEpoch, endEpoch, pending, len(results), len(tunnels), len(forwardGroups))
		if force {
			retainForcedTCPingRequest()
		}
	}
	return nil, nil, nil
}

func normalizeTunnelProbeMethod(method, protocol string) string {
	m := strings.ToLower(strings.TrimSpace(method))
	if m == "" {
		m = strings.ToLower(strings.TrimSpace(protocol))
	}
	switch m {
	case "ping":
		return "ping"
	case "connect", "udp":
		return "connect"
	default:
		return "tcp"
	}
}

func normalizeRuleLatencyProbeMethod(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "ping":
		return "ping"
	case "connect", "udp":
		return "connect"
	default:
		return "tcping"
	}
}

func normalizeForwardGroupProbeMethod(raw string, targetPort int) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "self", "ping":
		return strings.ToLower(strings.TrimSpace(raw))
	case "connect", "udp":
		return "connect"
	case "tcp", "tcping":
		return "tcp"
	default:
		if targetPort > 0 {
			return "tcp"
		}
		return "connect"
	}
}

func buildTunnelProbeTasks(probes []tunnelProbe) []tcpingTask {
	tasks := make([]tcpingTask, 0, len(probes))
	for _, p := range probes {
		method, targetIP := normalizeTunnelProbeMethod(p.Method, p.Protocol), strings.TrimSpace(p.TargetIP)
		if p.TunnelID <= 0 || targetIP == "" || (method == "tcp" && p.TargetPort <= 0) {
			continue
		}
		tasks = append(tasks, tcpingTask{
			Kind: "tunnel", TunnelID: p.TunnelID, TargetIP: targetIP, TargetPort: p.TargetPort, Method: method,
			HopIndex: p.HopIndex, HopCount: p.HopCount, SeriesKey: p.SeriesKey, SeriesLabel: p.SeriesLabel, ProbeKey: p.ProbeKey, TopologyKey: p.TopologyKey,
		})
	}
	return tasks
}

func buildRuleLatencyProbeTask(state localRuleState) (tcpingTask, bool) {
	return buildRuleLatencyProbeTaskWithOverride(state, nil)
}

func buildRuleLatencyProbeTaskWithOverride(state localRuleState, directOverrides map[int]ruleLatencyProbe) (tcpingTask, bool) {
	port := parseStatePort(state.Port)
	var groupHealth *forwardGroupHealthSpec
	if desired, ok := desiredRunningRuleForStatePort(state.RuleID, port); ok {
		state.TunnelID, state.ForwardType, state.TargetIP, state.TargetPort, state.Protocol, groupHealth =
			desired.TunnelID, desired.ForwardType, desired.TargetIP, desired.TargetPort, desired.Protocol, desired.GroupHealth
	}
	if state.TunnelID > 0 {
		return tcpingTask{}, false
	}
	method, probeKey, topologyKey := "tcping", "", ""
	if normalizeRuntimeProtocol(state.Protocol) == "udp" {
		method = "connect"
	}
	if ov, ok := directOverrides[state.RuleID]; ok {
		if strings.TrimSpace(ov.Method) != "" {
			method = normalizeRuleLatencyProbeMethod(ov.Method)
		}
		if s := strings.TrimSpace(ov.TargetIP); s != "" {
			state.TargetIP = s
		}
		if ov.TargetPort > 0 {
			state.TargetPort = ov.TargetPort
		}
		if s := strings.TrimSpace(ov.ProbeKey); s != "" {
			probeKey = s
		}
		if s := strings.TrimSpace(ov.TopologyKey); s != "" {
			topologyKey = s
		}
		if ov.GroupHealth != nil {
			groupHealth = ov.GroupHealth
		}
	}
	if normalizeRuntimeProtocol(state.Protocol) == "udp" && method == "tcping" {
		method = "connect"
	}
	targetIP := strings.TrimSpace(state.TargetIP)
	if state.RuleID <= 0 || port <= 0 || targetIP == "" || (method == "tcping" && state.TargetPort <= 0) {
		return tcpingTask{}, false
	}
	if probeKey == "" {
		probeKey = fmt.Sprintf("rule:%d:%s:%d:%s", state.RuleID, strings.ToLower(targetIP), state.TargetPort, method)
	}
	return tcpingTask{
		Kind: "rule", RuleID: state.RuleID, Method: method, TargetIP: targetIP, TargetPort: state.TargetPort,
		SourcePort: port, ProbeKey: probeKey, TopologyKey: topologyKey, GroupHealth: groupHealth,
	}, true
}

func buildExplicitRuleProbeTask(p ruleLatencyProbe, wantTunnel bool) (tcpingTask, bool) {
	method, targetIP := normalizeRuleLatencyProbeMethod(p.Method), strings.TrimSpace(p.TargetIP)
	if p.RuleID <= 0 || (p.TunnelID > 0) != wantTunnel || targetIP == "" || (method == "tcping" && p.TargetPort <= 0) {
		return tcpingTask{}, false
	}
	probeKey := strings.TrimSpace(p.ProbeKey)
	if probeKey == "" {
		if wantTunnel {
			probeKey = fmt.Sprintf("rule:%d:tunnel:%d:%s:%d:%s", p.RuleID, p.TunnelID, strings.ToLower(targetIP), p.TargetPort, method)
		} else {
			probeKey = fmt.Sprintf("rule:%d:%s:%d:%s", p.RuleID, strings.ToLower(targetIP), p.TargetPort, method)
		}
	}
	return tcpingTask{
		Kind: "rule", RuleID: p.RuleID, TunnelID: p.TunnelID, Method: method, TargetIP: targetIP, TargetPort: p.TargetPort,
		ProbeKey: probeKey, TopologyKey: strings.TrimSpace(p.TopologyKey), GroupHealth: p.GroupHealth,
	}, true
}

func buildExplicitDirectRuleLatencyProbeTask(p ruleLatencyProbe) (tcpingTask, bool) {
	return buildExplicitRuleProbeTask(p, false)
}
func buildExplicitRuleLatencyProbeTask(p ruleLatencyProbe) (tcpingTask, bool) {
	return buildExplicitRuleProbeTask(p, true)
}

func scheduleTCPingCollection(cfg Config, ruleProbes []ruleLatencyProbe, probes []tunnelProbe, groupProbes []forwardGroupProbe, force bool) bool {
	startEpoch, pendingActions := runtimeActionEpoch.Load(), atomic.LoadInt64(&actionPendingCount) > 0
	if pendingActions && (len(ruleProbes) > 0 || len(probes) > 0 || len(groupProbes) > 0) {
		logVerbosef("tcping collect deferred while runtime actions are pending=%d", atomic.LoadInt64(&actionPendingCount))
		return false
	}
	if !atomic.CompareAndSwapInt32(&tcpingCollectRunning, 0, 1) {
		logVerbosef("tcping collect skip because previous run is still active")
		return false
	}
	tcpingProbeRunning.Store(true)
	rpCopy, pCopy, gpCopy := slices.Clone(ruleProbes), slices.Clone(probes), slices.Clone(groupProbes)
	go func() {
		started := time.Now()
		defer finishTCPingCollection()
		collectTCPing(cfg, rpCopy, pCopy, gpCopy, force, startEpoch, pendingActions)
		if elapsed := time.Since(started); elapsed >= 5*time.Second {
			logRateLimited("tcping-collect-slow-async", 5*time.Minute, "tcping collect slow duration=%s ruleProbes=%d tunnels=%d groups=%d force=%v", elapsed.Round(time.Millisecond), len(rpCopy), len(pCopy), len(gpCopy), force)
		}
	}()
	return true
}

func finishTCPingCollection() {
	tcpingProbeRunning.Store(false)
	atomic.StoreInt32(&tcpingCollectRunning, 0)
	if agentMetricsForceTCPing.Load() {
		wakeAgentMetricsScheduler()
	}
}

func tcpingDynamicBatchLimit(total, minimum, targetRounds, maximum int) int {
	if total <= 0 {
		return 0
	}
	limit := max((total+max(targetRounds, 1)-1)/max(targetRounds, 1), minimum)
	if maximum > 0 {
		limit = min(limit, maximum)
	}
	return min(limit, total)
}

func tcpingRoundsForWindow(interval, window time.Duration) int {
	if interval <= 0 || window <= interval {
		return 1
	}
	return int((window + interval - 1) / interval)
}

func summarizeTCPingReport(results, tunnels, forwardGroups []map[string]any) (int, int, string) {
	total, timeouts, latencyTotal, latencyCount := 0, 0, 0, 0
	for _, group := range [][]map[string]any{results, tunnels, forwardGroups} {
		for _, item := range group {
			total++
			if timeout, _ := item["isTimeout"].(bool); timeout {
				timeouts++
			}
			switch v := item["latencyMs"].(type) {
			case int:
				if v > 0 {
					latencyTotal += v
					latencyCount++
				}
			case int64:
				if v > 0 {
					latencyTotal += int(v)
					latencyCount++
				}
			case float64:
				if v > 0 && !math.IsInf(v, 0) {
					latencyTotal += int(v)
					latencyCount++
				}
			}
		}
	}
	if latencyCount == 0 {
		return total, timeouts, "-"
	}
	return total, timeouts, fmt.Sprintf("%dms", latencyTotal/latencyCount)
}

func readLocalRuleStates() []localRuleState {
	files, err := os.ReadDir(agentStateDir)
	if err != nil {
		return nil
	}
	states := make([]localRuleState, 0, len(files))
	for _, f := range files {
		name := f.Name()
		if !strings.HasPrefix(name, "port_") || !strings.HasSuffix(name, ".rule") {
			continue
		}
		port := strings.TrimSuffix(strings.TrimPrefix(name, "port_"), ".rule")
		ridBytes, err := os.ReadFile(agentStateDir + "/" + name)
		if err != nil {
			continue
		}
		ruleID, _ := strconv.Atoi(strings.TrimSpace(string(ridBytes)))
		if desired, ok := desiredRunningRuleForStatePort(ruleID, parseStatePort(port)); ok {
			states = append(states, localRuleState{
				Port: port, RuleID: ruleID, TunnelID: desired.TunnelID, ForwardType: desired.ForwardType,
				TargetIP: desired.TargetIP, TargetPort: desired.TargetPort, Protocol: desired.Protocol,
			})
			continue
		}
		targetIP, targetPort, protocol, _ := readTargetInfo(port)
		states = append(states, localRuleState{
			Port: port, RuleID: ruleID, TunnelID: readRuleTunnelIDByPort(port), ForwardType: readForwardTypeByPort(port),
			TargetIP: targetIP, TargetPort: targetPort, Protocol: protocol,
		})
	}
	sort.Slice(states, func(i, j int) bool {
		if states[i].RuleID != states[j].RuleID {
			return states[i].RuleID < states[j].RuleID
		}
		return states[i].Port < states[j].Port
	})
	return states
}

func parseStatePort(value string) int {
	port, _ := strconv.Atoi(strings.TrimSpace(value))
	return port
}

func rotateTCPingTasks(tasks []tcpingTask, cursor *int, limit int) []tcpingTask {
	if len(tasks) == 0 || limit <= 0 {
		return nil
	}
	if limit >= len(tasks) {
		*cursor = 0
		return slices.Clone(tasks)
	}
	start := max(*cursor%len(tasks), 0)
	selected := make([]tcpingTask, limit)
	for i := range limit {
		selected[i] = tasks[(start+i)%len(tasks)]
	}
	*cursor = (start + limit) % len(tasks)
	return selected
}

func runTCPingTasks(tasks []tcpingTask) ([]map[string]any, []map[string]any, []map[string]any) {
	workers := tcpingTaskConcurrency(len(tasks))
	out, shared, jobs := make(chan tcpingTaskResult, len(tasks)), newProbeRoundCache(), make(chan tcpingTask, workers)
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for task := range jobs {
				out <- executeTCPingTaskWithProbes(task, pingLatencyDetailed)
			}
		}()
	}
	for _, task := range tasks {
		task.shared = shared
		jobs <- task
	}
	close(jobs)
	wg.Wait()
	close(out)
	results, tunnels, forwardGroups := []map[string]any{}, []map[string]any{}, []map[string]any{}
	for r := range out {
		if r.Payload == nil {
			continue
		}
		switch r.Kind {
		case "rule":
			results = append(results, r.Payload)
		case "tunnel":
			tunnels = append(tunnels, r.Payload)
		case "forwardGroup":
			forwardGroups = append(forwardGroups, r.Payload)
		}
	}
	return results, tunnels, forwardGroups
}

func tcpingTaskConcurrency(taskCount int) int {
	if taskCount <= 0 {
		return 0
	}
	limit := min(max(runtime.NumCPU()*4, 8), tcpingMaxConcurrency)
	if atomic.LoadInt64(&actionPendingCount) > 0 {
		limit = min(limit, 4)
	}
	return min(limit, taskCount)
}

func executeTCPingTaskWithProbes(task tcpingTask, pingProbe func(string, time.Duration, int) probeMeasurement) tcpingTaskResult {
	m := probeMeasurement{ProbeCount: 1}
	switch {
	case task.Kind == "forwardGroup" && task.Method == "self":
		m.Reachable, m.ProbeSuccesses = true, 1
	case task.Method == "ping":
		if pingProbe != nil {
			m = task.shared.measure(probeRoundKey("ping", task.TargetIP, 0), func() probeMeasurement {
				return pingProbe(task.TargetIP, tcpingProbeTimeout, tcpingPingProbeCount)
			})
		}
		if !m.Reachable {
			logRateLimited("icmp-probe-failed", time.Minute, "latency probe failed kind=%s rule=%d method=icmp target=%s replies=%d/%d detail=%q", task.Kind, task.RuleID, task.TargetIP, m.ProbeSuccesses, m.ProbeCount, m.Detail)
		}
	case task.Method == "connect":
		m = task.shared.measure(probeRoundKey("connect", task.TargetIP, task.TargetPort), func() probeMeasurement {
			return connectLatencyWithProbes(task.TargetIP, task.TargetPort, tcpingProbeTimeout, tcpingTCPProbeCount)
		})
	default:
		m = task.shared.measure(probeRoundKey("tcp", task.TargetIP, task.TargetPort), func() probeMeasurement {
			return tcpLatencyWithProbes(task.TargetIP, task.TargetPort, tcpingProbeTimeout, tcpingTCPProbeCount)
		})
	}
	m.ProbeCount = max(m.ProbeCount, 1)
	m.ProbeSuccesses = min(max(m.ProbeSuccesses, 0), m.ProbeCount)
	if m.ProbeSuccesses == 0 {
		m.Reachable = false
	}
	payload := map[string]any{}
	setNonEmpty := func(k, v string) {
		if v != "" {
			payload[k] = v
		}
	}
	switch task.Kind {
	case "rule":
		payload["ruleId"], payload["tunnelId"], payload["sourcePort"] = task.RuleID, task.TunnelID, task.SourcePort
	case "tunnel":
		payload["tunnelId"] = task.TunnelID
		if task.HopCount > 0 {
			payload["hopIndex"], payload["hopCount"] = task.HopIndex, task.HopCount
		}
		setNonEmpty("seriesKey", task.SeriesKey)
		setNonEmpty("seriesLabel", task.SeriesLabel)
	case "forwardGroup":
		payload["groupId"], payload["method"], payload["hopIndex"], payload["hopCount"] = task.GroupID, task.Method, task.HopIndex, task.HopCount
		if task.MemberID > 0 {
			payload["memberId"] = task.MemberID
		}
		setNonEmpty("probeType", task.ProbeType)
	default:
		return tcpingTaskResult{}
	}
	setNonEmpty("targetIp", task.TargetIP)
	if task.TargetPort > 0 {
		payload["targetPort"] = task.TargetPort
	}
	setNonEmpty("method", task.Method)
	setNonEmpty("probeKey", task.ProbeKey)
	setNonEmpty("topologyKey", task.TopologyKey)
	payload["probeCount"], payload["probeSuccesses"] = m.ProbeCount, m.ProbeSuccesses
	if m.Reachable {
		payload["latencyMs"], payload["isTimeout"] = m.LatencyMs, false
	} else {
		payload["latencyMs"], payload["isTimeout"] = 0, true
	}
	applyForwardGroupHealthDecision(task, m.Reachable, payload, time.Now())
	return tcpingTaskResult{Kind: task.Kind, Payload: payload}
}

func aggregateTCPProbeSamples(samples []int) int {
	if len(samples) == 0 {
		return 0
	}
	sorted := slices.Clone(samples)
	sort.Ints(sorted)
	switch len(sorted) {
	case 1:
		return sorted[0]
	case 2:
		if sorted[1] >= sorted[0]*3 && sorted[1]-sorted[0] >= 80 {
			return sorted[0]
		}
		return (sorted[0] + sorted[1]) / 2
	default:
		return sorted[len(sorted)/2]
	}
}

func tcpLatencyWithProbes(host string, port int, timeout time.Duration, count int) probeMeasurement {
	count = min(max(count, 1), tcpingTCPProbeCount)
	if timeout <= 0 {
		timeout = tcpingProbeTimeout
	}
	deadline, samples := time.Now().Add(timeout), make([]int, 0, count)
	for i := range count {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			break
		}
		fairSlice := remaining / time.Duration(count-i)
		attemptTimeout := fairSlice
		if len(samples) == 0 && count-i > 1 {
			attemptTimeout = min(remaining, max(fairSlice, timeout*3/4))
		} else if attemptTimeout < 650*time.Millisecond && remaining > attemptTimeout {
			attemptTimeout = min(remaining, 650*time.Millisecond)
		}
		if latency, reachable, _ := tcpLatencyResolved(host, port, attemptTimeout); reachable {
			samples = append(samples, max(latency, 1))
		}
	}
	m := probeMeasurement{ProbeCount: count, ProbeSuccesses: len(samples), Reachable: len(samples) > 0}
	if len(samples) > 0 {
		m.LatencyMs = max(aggregateTCPProbeSamples(samples), 1)
	}
	return m
}

func readTargetInfo(port string) (string, int, string, bool) {
	b, err := os.ReadFile(agentStateDir + "/target_" + port + ".info")
	if err != nil {
		return "", 0, "tcp", false
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) < 2 {
		return "", 0, "tcp", false
	}
	targetIP, protocol := strings.TrimSpace(lines[0]), "tcp"
	targetPort, _ := strconv.Atoi(strings.TrimSpace(lines[1]))
	if len(lines) >= 3 {
		protocol = normalizeRuntimeProtocol(lines[2])
	}
	return targetIP, targetPort, protocol, targetIP != "" && targetPort > 0
}

func resolveProbeTargets(target string, timeout time.Duration) []string {
	if net.ParseIP(target) != nil {
		return []string{target}
	}
	return resolveNetworkTargetIPs(target, timeout)
}

func tcpLatency(ip string, port int, timeout time.Duration) (int, bool) {
	latency, ok, _ := tcpLatencyResolved(ip, port, timeout)
	return latency, ok
}

func tcpLatencyResolved(host string, port int, timeout time.Duration) (int, bool, string) {
	target := normalizeNetworkTargetHost(host)
	if target == "" || port <= 0 {
		return 0, false, ""
	}
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	deadline := time.Now().Add(timeout)
	targets := resolveProbeTargets(target, time.Until(deadline))
	portText := strconv.Itoa(port)
	for _, dialHost := range targets {
		if remaining := time.Until(deadline); remaining <= 0 {
			break
		} else if latency, ok, _ := dialProbeAttempt("tcp", net.JoinHostPort(dialHost, portText), remaining, false); ok {
			return latency, true, dialHost
		}
	}
	return 0, false, ""
}

func isConnRefusedError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.Errno(10061)) {
		return true
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "connection refused") || strings.Contains(lower, "actively refused")
}

func isUnroutableNetworkError(err error) bool {
	if err == nil {
		return false
	}
	for _, target := range []error{syscall.ENETUNREACH, syscall.EHOSTUNREACH, syscall.EADDRNOTAVAIL, syscall.Errno(10051), syscall.Errno(10065), syscall.Errno(10049)} {
		if errors.Is(err, target) {
			return true
		}
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "network is unreachable") || strings.Contains(lower, "no route to host") || strings.Contains(lower, "host is unreachable") || strings.Contains(lower, "cannot assign requested address")
}

func connectLatencyResolved(host string, port int, timeout time.Duration) (int, bool, string) {
	if m, resolved := connectLatencyDetailed(host, port, timeout, 1); m.Reachable {
		return m.LatencyMs, true, resolved
	}
	return 0, false, ""
}

func connectLatencyWithProbes(host string, port int, timeout time.Duration, count int) probeMeasurement {
	m, _ := connectLatencyDetailed(host, port, timeout, count)
	return m
}

func clampLatencyMs(d time.Duration) int { return max(int(d.Milliseconds()), 1) }

func dialProbeAttempt(network, addr string, timeout time.Duration, acceptRefused bool) (int, bool, error) {
	start := time.Now()
	conn, err := dialNetworkTimeout(network, addr, timeout)
	elapsed := time.Since(start)
	if conn != nil {
		_ = conn.Close()
	}
	if err == nil || (acceptRefused && isConnRefusedError(err)) {
		return clampLatencyMs(elapsed), true, nil
	}
	return 0, false, err
}

func connectLatencyDetailed(host string, port int, timeout time.Duration, count int) (probeMeasurement, string) {
	fail := probeMeasurement{ProbeCount: 1}
	target := normalizeNetworkTargetHost(host)
	if target == "" {
		return fail, ""
	}
	if port <= 0 {
		port = connectDefaultPort
	}
	count = min(max(count, 1), tcpingTCPProbeCount)
	if timeout <= 0 {
		timeout = tcpingProbeTimeout
	}
	deadline := time.Now().Add(timeout)
	targets := resolveProbeTargets(target, time.Until(deadline))
	if len(targets) == 0 {
		return fail, ""
	}
	portText, samples, resolvedHost, unroutable := strconv.Itoa(port), make([]int, 0, count), "", make(map[string]bool, len(targets))
	for _, dialHost := range targets {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			break
		}
		tcpBudget := remaining - min(250*time.Millisecond, remaining/4)
		if count > 1 && timeout*3/4 > 0 {
			tcpBudget = min(tcpBudget, timeout*3/4)
		}
		if tcpBudget <= 0 {
			tcpBudget = remaining
		}
		if latency, ok, err := dialProbeAttempt("tcp", net.JoinHostPort(dialHost, portText), tcpBudget, true); ok {
			samples, resolvedHost = append(samples, latency), dialHost
			break
		} else if isUnroutableNetworkError(err) {
			unroutable[dialHost] = true
			continue
		}
		break
	}
	if len(samples) > 0 {
		for i := 1; i < count; i++ {
			remaining := time.Until(deadline)
			if remaining <= 0 {
				break
			}
			attemptTimeout := remaining / time.Duration(count-i)
			if attemptTimeout < 650*time.Millisecond && remaining > attemptTimeout {
				attemptTimeout = min(remaining, 650*time.Millisecond)
			}
			if latency, ok, _ := dialProbeAttempt("tcp", net.JoinHostPort(resolvedHost, portText), attemptTimeout, true); ok {
				samples = append(samples, latency)
			}
		}
		return probeMeasurement{LatencyMs: max(aggregateTCPProbeSamples(samples), 1), Reachable: true, ProbeCount: count, ProbeSuccesses: len(samples)}, resolvedHost
	}
	if len(unroutable) == len(targets) {
		return fail, ""
	}
	for _, dialHost := range targets {
		if unroutable[dialHost] {
			continue
		}
		if remaining := time.Until(deadline); remaining <= 0 {
			break
		} else if latency, ok, _ := dialProbeAttempt("udp", net.JoinHostPort(dialHost, portText), remaining, false); ok {
			return probeMeasurement{LatencyMs: latency, Reachable: true, ProbeCount: 1, ProbeSuccesses: 1}, dialHost
		}
	}
	return fail, ""
}

func resolveNetworkTargetIPs(host string, timeout time.Duration) []string {
	if host = strings.ToLower(strings.TrimSpace(host)); host == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	now := time.Now()
	networkTargetDNSMu.Lock()
	if cached, ok := networkTargetDNSCache[host]; ok && now.Before(cached.expiresAt) {
		addresses := slices.Clone(cached.addresses)
		networkTargetDNSMu.Unlock()
		return addresses
	}
	delete(networkTargetDNSCache, host)
	if call := networkTargetDNSCalls[host]; call != nil {
		done := call.done
		networkTargetDNSMu.Unlock()
		select {
		case <-done:
			return slices.Clone(call.addresses)
		case <-ctx.Done():
			return nil
		}
	}
	call := &networkTargetDNSCall{done: make(chan struct{})}
	networkTargetDNSCalls[host] = call
	networkTargetDNSMu.Unlock()

	addrs, err := lookupNetworkTargetIPs(ctx, host)
	if err != nil {
		addrs = nil
	}
	seen, v4, v6 := map[string]bool{}, make([]string, 0, len(addrs)), make([]string, 0, len(addrs))
	for _, addr := range addrs {
		value := strings.TrimSpace(addr.String())
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		if addr.IP != nil && addr.IP.To4() != nil {
			v4 = append(v4, value)
		} else {
			v6 = append(v6, value)
		}
	}
	targets := append(v4, v6...)
	ttl := networkTargetDNSTTL
	if len(targets) == 0 {
		ttl = networkTargetDNSFailureTTL
	}
	networkTargetDNSMu.Lock()
	call.addresses = slices.Clone(targets)
	networkTargetDNSCache[host] = networkTargetDNSCacheEntry{addresses: slices.Clone(targets), expiresAt: time.Now().Add(ttl)}
	pruneNetworkTargetDNSCacheLocked(time.Now(), host)
	delete(networkTargetDNSCalls, host)
	close(call.done)
	networkTargetDNSMu.Unlock()
	return targets
}

func pruneNetworkTargetDNSCacheLocked(now time.Time, protectedKeys ...string) {
	for key, entry := range networkTargetDNSCache {
		if !entry.expiresAt.After(now) && !slices.Contains(protectedKeys, key) {
			delete(networkTargetDNSCache, key)
		}
	}
	for key := range networkTargetDNSCache {
		if len(networkTargetDNSCache) <= networkTargetDNSCacheMaxEntries {
			break
		}
		if !slices.Contains(protectedKeys, key) {
			delete(networkTargetDNSCache, key)
		}
	}
}

func pingLatency(host string, timeout time.Duration) (int, bool, string) {
	return pingLatencyWithCount(host, timeout, 1)
}
func pingLatencyWithCount(host string, timeout time.Duration, count int) (int, bool, string) {
	r := pingLatencyDetailed(host, timeout, count)
	return r.LatencyMs, r.Reachable, r.Detail
}

func normalizeNetworkTargetHost(host string) string {
	target := strings.TrimSpace(strings.ReplaceAll(host, "：", ":"))
	if target == "" {
		return ""
	}
	lower := strings.ToLower(target)
	for _, prefix := range []string{"tcp://", "udp://"} {
		if strings.HasPrefix(lower, prefix) {
			target = strings.TrimSpace(target[len(prefix):])
			break
		}
	}
	if parsedHost, _, err := net.SplitHostPort(target); err == nil {
		return strings.TrimSpace(parsedHost)
	}
	if strings.HasPrefix(target, "[") {
		if end := strings.Index(target, "]"); end > 0 {
			return strings.TrimSpace(target[1:end])
		}
	}
	return target
}

func pingFamilyArg(host string) string {
	ip := net.ParseIP(normalizeNetworkTargetHost(host))
	if ip == nil {
		return ""
	}
	if ip.To4() != nil {
		return "-4"
	}
	return "-6"
}

func pingLatencyDetailed(host string, timeout time.Duration, count int) probeMeasurement {
	target := normalizeNetworkTargetHost(host)
	if target == "" || strings.HasPrefix(target, "-") {
		return probeMeasurement{ProbeCount: maxProbeCount(count), Detail: "目标无效"}
	}
	count = max(count, 1)
	if latency, ok, detail, sent, successes, err := nativePingLatencyDetailed(target, timeout, count); err == nil {
		return probeMeasurement{LatencyMs: latency, Reachable: ok, Detail: detail, ProbeCount: normalizeProbeCount(sent, count), ProbeSuccesses: clampProbeSuccesses(successes, sent, ok)}
	} else {
		logRateLimited("native-ping-fallback", 5*time.Minute, "native ping unavailable target=%s: %v; falling back to system ping", target, err)
	}
	start, ctxTimeout := time.Now(), timeout+time.Second
	if count > 1 {
		ctxTimeout = timeout*time.Duration(count) + 2*time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), ctxTimeout)
	defer cancel()
	select {
	case systemPingSlots <- struct{}{}:
		defer func() { <-systemPingSlots }()
	case <-ctx.Done():
		return probeMeasurement{ProbeCount: count, Detail: "system ping queue timeout"}
	}
	var args []string
	if familyArg := pingFamilyArg(target); familyArg != "" {
		args = append(args, familyArg)
	}
	if runtime.GOOS == "windows" {
		args = append(args, "-n", strconv.Itoa(count), "-w", strconv.Itoa(int(timeout.Milliseconds())), target)
	} else {
		args = append(args, "-c", strconv.Itoa(count), "-W", strconv.Itoa(max(int(timeout.Seconds()), 1)), target)
	}
	cmd := exec.CommandContext(ctx, "ping", args...)
	if runtime.GOOS != "windows" {
		env := os.Environ()
		filtered := make([]string, 0, len(env)+3)
		for _, entry := range env {
			if name, _, _ := strings.Cut(entry, "="); name != "LC_ALL" && name != "LANG" && name != "LANGUAGE" {
				filtered = append(filtered, entry)
			}
		}
		cmd.Env = append(filtered, "LC_ALL=C", "LANG=C", "LANGUAGE=C")
	}
	output, err := cmd.CombinedOutput()
	elapsed, text := clampLatencyMs(time.Since(start)), string(output)
	sent, successes := parsePingProbeCounts(text, count)
	probeCount := normalizeProbeCount(sent, count)
	if parsed := parsePingLatencyMs(text); parsed > 0 {
		return probeMeasurement{LatencyMs: parsed, Reachable: true, ProbeCount: probeCount, ProbeSuccesses: clampProbeSuccesses(max(successes, 1), sent, true)}
	}
	if ctx.Err() == context.DeadlineExceeded || err != nil {
		detail, partialLatency := "timeout", 0
		if successes > 0 {
			partialLatency = elapsed
		}
		if ctx.Err() != context.DeadlineExceeded {
			if detail = strings.TrimSpace(text); detail == "" {
				detail = err.Error()
			}
		}
		return probeMeasurement{LatencyMs: partialLatency, Reachable: successes > 0, ProbeCount: probeCount, ProbeSuccesses: clampProbeSuccesses(successes, sent, false), Detail: detail}
	}
	if successes <= 0 {
		return probeMeasurement{ProbeCount: probeCount, Detail: "no ping replies"}
	}
	return probeMeasurement{LatencyMs: elapsed, Reachable: true, ProbeCount: probeCount, ProbeSuccesses: clampProbeSuccesses(successes, sent, true)}
}

func maxProbeCount(value int) int { return min(max(value, 1), 1024) }
func normalizeProbeCount(sent, fb int) int {
	if sent <= 0 {
		sent = fb
	}
	return maxProbeCount(sent)
}
func clampProbeSuccesses(s, c int, ok bool) int {
	if s <= 0 && ok {
		s = 1
	}
	return min(max(s, 0), max(c, 1))
}

func nativePingLatencyDetailed(target string, timeout time.Duration, count int) (int, bool, string, int, int, error) {
	count = max(count, 1)
	if runtime.GOOS == "windows" {
		return 0, false, "", count, 0, fmt.Errorf("native ping unsupported on windows")
	}
	if timeout <= 0 {
		timeout = tcpingProbeTimeout
	}
	deadline := time.Now().Add(timeout)
	targets := resolveProbeTargets(target, timeout)
	if len(targets) == 0 {
		return 0, false, "resolve failed", count, 0, nil
	}
	return nativePingTargetsDetailed(targets, deadline, count, nativePingIPDetailed)
}

func nativePingTargetsDetailed(targets []string, deadline time.Time, count int, probe func(net.IP, time.Duration, int) (int, bool, error, int, int)) (int, bool, string, int, int, error) {
	var v4, v6, ips []net.IP
	seen := map[string]bool{}
	for _, target := range targets {
		ip := net.ParseIP(target)
		if ip == nil || seen[ip.String()] {
			continue
		}
		seen[ip.String()] = true
		if ip.To4() != nil {
			v4 = append(v4, ip)
		} else {
			v6 = append(v6, ip)
		}
	}
	for len(ips) < 8 && (len(v4) > 0 || len(v6) > 0) {
		if len(v4) > 0 {
			ips, v4 = append(ips, v4[0]), v4[1:]
		}
		if len(v6) > 0 && len(ips) < 8 {
			ips, v6 = append(ips, v6[0]), v6[1:]
		}
	}
	type result struct {
		latency, sent, successes int
		ok                       bool
		err                      error
	}
	results := make([]result, len(ips))
	var workers sync.WaitGroup
	for i, ip := range ips {
		workers.Add(1)
		go func(i int, ip net.IP) {
			defer workers.Done()
			if remaining := time.Until(deadline); remaining > 0 {
				r := &results[i]
				r.latency, r.ok, r.err, r.sent, r.successes = probe(ip, remaining, count)
			}
		}(i, ip)
	}
	workers.Wait()
	var lastErr error
	partialLatency, partialSent, partialSuccesses, partialDetail := 0, 0, 0, ""
	for i, r := range results {
		if r.err != nil {
			lastErr = r.err
			continue
		}
		if r.ok {
			return r.latency, true, ips[i].String(), r.sent, r.successes, nil
		}
		if r.sent > 0 && (r.successes > partialSuccesses || (r.successes == partialSuccesses && r.sent > partialSent)) {
			partialLatency, partialSent, partialSuccesses, partialDetail = r.latency, r.sent, r.successes, ips[i].String()
		}
	}
	if partialSent > 0 {
		return partialLatency, false, partialDetail, partialSent, partialSuccesses, nil
	}
	if lastErr != nil {
		return 0, false, "", count, 0, lastErr
	}
	return 0, false, "timeout", count, 0, nil
}

func nativePingIPDetailed(ip net.IP, timeout time.Duration, count int) (int, bool, error, int, int) {
	return nativePingIPWithPacketConn(ip, timeout, count, net.ListenPacket)
}

func nativePingIPWithPacketConn(ip net.IP, timeout time.Duration, count int, listen func(string, string) (net.PacketConn, error)) (int, bool, error, int, int) {
	if ip == nil {
		return 0, false, fmt.Errorf("invalid ping address"), 0, 0
	}
	ipv4 := ip.To4()
	network, bind, replyType := "ip4:icmp", "0.0.0.0", byte(0)
	if ipv4 == nil {
		network, bind, replyType = "ip6:ipv6-icmp", "::", 129
	} else {
		ip = ipv4
	}
	conn, err := listen(network, bind)
	if err != nil {
		return 0, false, err, 0, 0
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(timeout)); err != nil {
		return 0, false, err, 0, 0
	}
	id, baseSeq := os.Getpid()&0xffff, int(time.Now().UnixNano())&0xffff
	sentAt, packets := map[int]time.Time{}, map[int][]byte{}
	for i := range count {
		seq := (baseSeq + i) & 0xffff
		packet := buildICMPEchoRequest(8, id, seq)
		if ipv4 == nil {
			packet, err = (&icmp.Message{Type: ipv6.ICMPTypeEchoRequest, Body: &icmp.Echo{ID: id, Seq: seq, Data: packet[8:]}}).Marshal(nil)
			if err != nil {
				return 0, false, err, len(sentAt), 0
			}
		}
		sentAt[seq], packets[seq] = time.Now(), packet
		if _, err := conn.WriteTo(packet, &net.IPAddr{IP: ip}); err != nil {
			return 0, false, err, len(sentAt), 0
		}
	}
	buf, totalLatency, successes := make([]byte, 1500), 0, 0
	for successes < count {
		n, addr, err := conn.ReadFrom(buf)
		if err != nil {
			break
		}
		if ipAddr, ok := addr.(*net.IPAddr); ok && !ipAddr.IP.Equal(ip) {
			continue
		}
		msg := buf[:n]
		if ipv4 != nil {
			msg = stripIPv4Header(msg)
		}
		if len(msg) < 8 || msg[0] != replyType || msg[1] != 0 || int(binary.BigEndian.Uint16(msg[4:6])) != id {
			continue
		}
		seq := int(binary.BigEndian.Uint16(msg[6:8]))
		started, ok := sentAt[seq]
		if !ok || !bytes.Equal(msg[8:], packets[seq][8:]) {
			continue
		}
		delete(sentAt, seq)
		totalLatency += clampLatencyMs(time.Since(started))
		successes++
	}
	if successes == 0 {
		return 0, false, nil, count, 0
	}
	return max(totalLatency/successes, 1), true, nil, count, successes
}

func buildICMPEchoRequest(typ byte, id, seq int) []byte {
	payload := make([]byte, 24)
	payload[0] = typ
	binary.BigEndian.PutUint16(payload[4:6], uint16(id))
	binary.BigEndian.PutUint16(payload[6:8], uint16(seq))
	binary.BigEndian.PutUint64(payload[8:16], uint64(time.Now().UnixNano()))
	copy(payload[16:], "justforward")
	binary.BigEndian.PutUint16(payload[2:4], icmpChecksum(payload))
	return payload
}

func stripIPv4Header(packet []byte) []byte {
	if len(packet) < 20 || packet[0]>>4 != 4 {
		return packet
	}
	if hLen := int(packet[0]&0x0f) * 4; hLen >= 20 && len(packet) >= hLen+8 {
		return packet[hLen:]
	}
	return packet
}

func icmpChecksum(data []byte) uint16 {
	var sum uint32
	for i := 0; i+1 < len(data); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(data[i : i+2]))
	}
	if len(data)%2 == 1 {
		sum += uint32(data[len(data)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	return ^uint16(sum)
}

var (
	pingSummaryPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)(?:rtt|round-trip)[^=]*=\s*[0-9]+(?:\.[0-9]+)?/([0-9]+(?:\.[0-9]+)?)`),
		regexp.MustCompile(`(?i)Average\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*ms`),
		regexp.MustCompile(`(?:平均|平均值)[^=：:]*[=：:]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:毫秒|ms)`),
		regexp.MustCompile(`(?i)avg[/=]\s*([0-9]+(?:\.[0-9]+)?)`),
	}
	pingSubMsPattern  = regexp.MustCompile(`(?i)(?:time|时间)\s*<\s*1\s*(?:ms|毫秒)`)
	pingTimePattern   = regexp.MustCompile(`(?i)(?:time|时间)[=<]\s*([0-9]+(?:\.[0-9]+)?)\s*(?:ms|毫秒)`)
	pingCountPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)(\d+)\s+packets?\s+transmitted,\s*(\d+)\s+(?:packets?\s+)?received`),
		regexp.MustCompile(`(?i)packets?:\s*sent\s*=\s*(\d+),\s*received\s*=\s*(\d+)`),
		regexp.MustCompile(`(?i)packets?\s*[:：]\s*sent\s*[=:：]\s*(\d+)\s*[,，]\s*received\s*[=:：]\s*(\d+)`),
		regexp.MustCompile(`(?:数据包|数据包数)\s*[:：]?\s*(?:已发送|发送)\s*[=:：]\s*(\d+).*?(?:已接收|接收)\s*[=:：]\s*(\d+)`),
		regexp.MustCompile(`(?i)(\d+)\s*(?:个)?(?:数据包|packets?).*?(\d+)\s*(?:个)?(?:已接收|received)`),
	}
	pingReplyLinePattern = regexp.MustCompile(`(?im)(?:\btime|时间)\s*(?:[=<]\s*[0-9]+(?:\.[0-9]+)?|<\s*1)\s*(?:ms|毫秒)`)
	nftLegacyChainRe     = regexp.MustCompile(`^chain\s+(in|out)_([0-9]+)\s+\{`)
)

func parsePingLatencyMs(output string) int {
	for _, p := range pingSummaryPatterns {
		if m := p.FindStringSubmatch(output); len(m) >= 2 {
			if latency := roundPositiveLatency(m[1]); latency > 0 {
				return latency
			}
		}
	}
	if pingSubMsPattern.MatchString(output) {
		return 1
	}
	total, count := 0, 0
	for _, m := range pingTimePattern.FindAllStringSubmatch(output, -1) {
		if len(m) >= 2 {
			if latency := roundPositiveLatency(m[1]); latency > 0 {
				total += latency
				count++
			}
		}
	}
	if count > 0 {
		return total / count
	}
	return 0
}

func parsePingProbeCounts(output string, fallback int) (int, int) {
	count, text := maxProbeCount(fallback), strings.TrimSpace(output)
	for _, p := range pingCountPatterns {
		if m := p.FindStringSubmatch(text); len(m) >= 3 {
			sent, e1 := strconv.Atoi(m[1])
			recv, e2 := strconv.Atoi(m[2])
			if e1 == nil && e2 == nil && sent >= 1 && recv >= 0 {
				return maxProbeCount(sent), min(recv, sent)
			}
		}
	}
	if replyLines := pingReplyLinePattern.FindAllStringIndex(text, -1); len(replyLines) > 0 {
		return count, min(len(replyLines), count)
	}
	return count, 0
}

func roundPositiveLatency(value string) int {
	if v, err := strconv.ParseFloat(value, 64); err == nil && v > 0 {
		return max(int(v+0.5), 1)
	}
	return 0
}

func iptablesCounterSnapshotWithDiagnostics() (map[string]trafficCounters, trafficDiagnosticsSnapshot) {
	chainCounters := map[string]map[string]uint64{}
	diag := trafficDiagnosticsSnapshot{iptablesMarkers: map[string]bool{}, ip6tablesMarkers: map[string]bool{}, nftMarkers: map[int]bool{}}
	parseIptablesCounterSnapshot("iptables", chainCounters, diag.iptablesMarkers)
	parseIptablesCounterSnapshot("ip6tables", chainCounters, diag.ip6tablesMarkers)
	out := map[string]trafficCounters{}
	for marker, byChain := range chainCounters {
		port, dir, ok := strings.Cut(marker, ":")
		if !ok {
			continue
		}
		var maxBytes uint64
		for _, v := range byChain {
			maxBytes = max(maxBytes, v)
		}
		c := out[port]
		switch dir {
		case "in":
			c.In = maxBytes
		case "out":
			c.Out = maxBytes
		default:
			c.Connections = maxBytes
		}
		out[port] = c
	}
	return out, diag
}

func parseIptablesCounterSnapshot(binary string, chainCounters map[string]map[string]uint64, markers map[string]bool) {
	resolved, ok := resolveIptablesExecutable(binary == "ip6tables")
	if !ok {
		return
	}
	raw, err := commandOutputWithTimeout(5*time.Second, resolved, "-w", "5", "-t", "mangle", "-nvxL")
	if err != nil {
		return
	}
	pattern, currentChain := jfStatDirectionRegex(), ""
	for _, line := range strings.Split(string(raw), "\n") {
		if line = strings.TrimSpace(line); line == "" {
			continue
		}
		if strings.HasPrefix(line, "Chain ") {
			if fields := strings.Fields(line); len(fields) >= 2 {
				currentChain = fields[1]
			}
			continue
		}
		match := pattern.FindStringSubmatch(line)
		if len(match) < 3 || currentChain == "" {
			continue
		}
		port, dir := match[1], match[2]
		markers[port] = true
		if proto := nftProcessCounterProtocol(line); proto != "" {
			markers[port+":"+proto+":"+dir] = true
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		idx := 1
		if dir == "conn" {
			idx = 0
		}
		if v, err := strconv.ParseUint(fields[idx], 10, 64); err == nil {
			key := port + ":" + dir
			if chainCounters[key] == nil {
				chainCounters[key] = map[string]uint64{}
			}
			chainCounters[key][currentChain] += v
		}
	}
}

func nftablesCounterSnapshotWithDiagnostics() (map[int]trafficCounters, map[int]bool) {
	out, markers := map[int]trafficCounters{}, map[int]bool{}
	nftBin, ok := resolveNftExecutable()
	if !ok {
		return out, markers
	}
	raw, err := commandOutputWithTimeout(5*time.Second, nftBin, "-a", "list", "table", "inet", nftForwardTableName)
	if err != nil {
		return out, markers
	}
	pattern, legacyDir, legacyRuleID := jfRuleDirectionRegex(), "", 0
	for _, line := range strings.Split(string(raw), "\n") {
		if line = strings.TrimSpace(line); line == "" {
			continue
		}
		if m := nftLegacyChainRe.FindStringSubmatch(line); len(m) >= 3 {
			legacyDir = m[1]
			if legacyRuleID, _ = strconv.Atoi(m[2]); legacyRuleID > 0 {
				markers[legacyRuleID] = true
			}
			continue
		}
		if strings.HasPrefix(line, "chain ") {
			legacyDir, legacyRuleID = "", 0
		}
		cm := pattern.FindStringSubmatch(line)
		ruleID, dir := legacyRuleID, legacyDir
		if len(cm) >= 3 {
			ruleID, _ = strconv.Atoi(cm[1])
			dir = cm[2]
			if ruleID > 0 {
				markers[ruleID] = true
			}
		}
		bytesVal, ok := nftCounterBytes(line)
		if !ok || (len(cm) < 3 && (ruleID <= 0 || dir == "")) {
			continue
		}
		c := out[ruleID]
		if dir == "in" {
			c.In += bytesVal
		} else {
			c.Out += bytesVal
		}
		out[ruleID] = c
	}
	return out, markers
}

func nftProcessCounterSnapshotWithDiagnostics() (map[string]trafficCounters, map[string]bool) {
	nftBin, ok := resolveNftExecutable()
	if !ok {
		return map[string]trafficCounters{}, map[string]bool{}
	}
	raw, err := commandOutputWithTimeout(5*time.Second, nftBin, "-a", "list", "table", "inet", nftProcessTrafficTable)
	if err != nil {
		return map[string]trafficCounters{}, map[string]bool{}
	}
	return parseNftProcessCounterSnapshot(string(raw))
}

func parseNftProcessCounterSnapshot(raw string) (map[string]trafficCounters, map[string]bool) {
	out, markers, markerDirs := map[string]trafficCounters{}, map[string]bool{}, map[string]uint8{}
	pattern, currentChain := jfStatDirectionRegex(), ""
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "chain ") {
			currentChain = ""
			if fields := strings.Fields(line); len(fields) >= 2 {
				currentChain = fields[1]
			}
			continue
		}
		match := pattern.FindStringSubmatch(line)
		if len(match) < 3 {
			continue
		}
		port, dir := match[1], match[2]
		if ((dir == "in" || dir == "conn") && currentChain != "input") || (dir == "out" && currentChain != "output") {
			continue
		}
		if dir == "conn" && (!strings.Contains(line, "ct state new") || !strings.Contains(line, "ct status != confirmed")) {
			continue
		}
		proto := nftProcessCounterProtocol(line)
		if proto == "" {
			continue
		}
		markers[port+":"+proto+":"+dir] = true
		c := out[port]
		switch dir {
		case "in":
			markerDirs[port] |= 1
			if v, ok := nftCounterBytes(line); ok {
				c.In += v
				out[port] = c
			}
		case "out":
			markerDirs[port] |= 2
			if v, ok := nftCounterBytes(line); ok {
				c.Out += v
				out[port] = c
			}
		case "conn":
			markerDirs[port] |= 4
			if v, ok := nftCounterValue(line, "packets"); ok {
				c.Connections += v
				out[port] = c
			}
		}
	}
	for port, dirs := range markerDirs {
		markers[port] = dirs == 7
	}
	return out, markers
}

func nftProcessCounterProtocol(line string) string {
	for _, f := range strings.Fields(line) {
		if f == "tcp" || f == "udp" {
			return f
		}
	}
	return ""
}

func nftCounterBytes(line string) (uint64, bool) { return nftCounterValue(line, "bytes") }

func nftCounterValue(line, name string) (uint64, bool) {
	fields := strings.Fields(line)
	for i := 0; i+1 < len(fields); i++ {
		if fields[i] == name {
			if v, err := strconv.ParseUint(fields[i+1], 10, 64); err == nil {
				return v, true
			}
		}
	}
	return 0, false
}

func logTrafficCounterDiagnostic(state localRuleState, counters trafficCounters, din, dout, connections uint64, nftCounters map[int]trafficCounters, d trafficDiagnosticsSnapshot) {
	if state.RuleID <= 0 || state.Port == "" || !shouldLogAgentReport("traffic-diag:"+strconv.Itoa(state.RuleID)+":"+state.Port, 5*time.Minute) {
		return
	}
	target := strings.Trim(strings.TrimSpace(state.TargetIP), "[]")
	targetIPv6 := strings.Contains(target, ":")
	ft := strings.ToLower(strings.TrimSpace(state.ForwardType))
	nftMarker := ft == "nftables" && d.nftMarkers[state.RuleID]
	_, nftCounter := nftCounters[state.RuleID]
	missing := counters.In == 0 && counters.Out == 0 && connections > 0
	if !missing && !(agentVerboseLogs && (counters.In == 0 && counters.Out == 0 && connections == 0 || din > 0 || dout > 0 || connections > 0 || targetIPv6 || ft == "nftables" || ft == "iptables")) {
		return
	}
	prefix, suffix := "traffic diag", ""
	if missing {
		prefix, suffix = "traffic diag missing counters", " hint=traffic-is-flowing-but-counter-rule-did-not-match"
	}
	logf("%s rule=%d port=%s type=%s target=%s:%d targetIPv6=%v counters=%d/%d delta=%d/%d conns=%d iptablesMarker=%v ip6tablesMarker=%v nftMarker=%v nftProcessMarker=%v nftCounter=%v%s",
		prefix, state.RuleID, state.Port, state.ForwardType, target, state.TargetPort, targetIPv6,
		counters.In, counters.Out, din, dout, connections, d.iptablesMarkers[state.Port], d.ip6tablesMarkers[state.Port], nftMarker, d.nftProcessMarkers[state.Port], nftCounter, suffix)
}

func conntrackConnectionsSnapshot(states []localRuleState) (map[string]uint64, map[string]uint64) {
	active, totals, protocolsByPort := map[string]uint64{}, map[string]uint64{}, collectableRuleTrafficProtocols(states)
	if len(protocolsByPort) == 0 {
		conntrackFlowMu.Lock()
		conntrackFlowsByPort, conntrackTotalsByPort = map[string]map[string]struct{}{}, map[string]uint64{}
		conntrackFlowMu.Unlock()
		return active, totals
	}
	baselines := make(map[string]uint64, len(protocolsByPort))
	for port := range protocolsByPort {
		_, _, _, baselines[port] = readPrev(port)
	}
	raw, err := os.ReadFile("/proc/net/nf_conntrack")
	if err != nil {
		raw, err = os.ReadFile("/proc/net/ip_conntrack")
	}
	if err != nil {
		conntrackFlowMu.Lock()
		for port := range protocolsByPort {
			total, ok := conntrackTotalsByPort[port]
			if !ok {
				total = baselines[port]
				conntrackTotalsByPort[port] = total
			}
			totals[port] = total
		}
		pruneConntrackState(protocolsByPort)
		conntrackFlowMu.Unlock()
		return active, totals
	}
	current := parseConntrackFlowSnapshot(string(raw), protocolsByPort)
	conntrackFlowMu.Lock()
	active, totals = updateConntrackConnectionTotals(conntrackFlowsByPort, current, conntrackTotalsByPort, baselines, protocolsByPort)
	conntrackFlowsByPort, conntrackTotalsByPort = current, totals
	conntrackFlowMu.Unlock()
	return active, totals
}

func updateConntrackConnectionTotals(previous, current map[string]map[string]struct{}, existingTotals, baselines map[string]uint64, protocolsByPort map[string]map[string]bool) (map[string]uint64, map[string]uint64) {
	active, totals := make(map[string]uint64, len(protocolsByPort)), make(map[string]uint64, len(protocolsByPort))
	for port := range protocolsByPort {
		flows := current[port]
		active[port] = uint64(len(flows))
		total, ok := existingTotals[port]
		if !ok {
			total = baselines[port]
		}
		if prevFlows, ok := previous[port]; ok {
			for flow := range flows {
				if _, existed := prevFlows[flow]; !existed {
					total++
				}
			}
		}
		totals[port] = total
	}
	return active, totals
}

func pruneConntrackState(protocolsByPort map[string]map[string]bool) {
	for port := range conntrackFlowsByPort {
		if _, keep := protocolsByPort[port]; !keep {
			delete(conntrackFlowsByPort, port)
		}
	}
	for port := range conntrackTotalsByPort {
		if _, keep := protocolsByPort[port]; !keep {
			delete(conntrackTotalsByPort, port)
		}
	}
}

func parseConntrackFlowSnapshot(raw string, protocolsByPort map[string]map[string]bool) map[string]map[string]struct{} {
	out := make(map[string]map[string]struct{}, len(protocolsByPort))
	for port := range protocolsByPort {
		out[port] = map[string]struct{}{}
	}
	for _, line := range strings.Split(raw, "\n") {
		if proto, srcIP, dstIP, srcPort, dstPort, ok := conntrackOriginalTuple(line); ok && protocolsByPort[dstPort][proto] {
			out[dstPort][proto+"|"+srcIP+"|"+dstIP+"|"+srcPort+"|"+dstPort] = struct{}{}
		}
	}
	return out
}

func conntrackOriginalTuple(line string) (protocol, sourceIP, targetIP, sourcePort, targetPort string, ok bool) {
	for _, field := range strings.Fields(line) {
		switch {
		case protocol == "" && (field == "tcp" || field == "udp"):
			protocol = field
		case sourceIP == "" && strings.HasPrefix(field, "src="):
			sourceIP = strings.TrimPrefix(field, "src=")
		case sourceIP != "" && targetIP == "" && strings.HasPrefix(field, "dst="):
			targetIP = strings.TrimPrefix(field, "dst=")
		case targetIP != "" && sourcePort == "" && strings.HasPrefix(field, "sport="):
			sourcePort = strings.TrimPrefix(field, "sport=")
		case sourcePort != "" && strings.HasPrefix(field, "dport="):
			targetPort = strings.TrimPrefix(field, "dport=")
			return protocol, sourceIP, targetIP, sourcePort, targetPort, protocol != "" && sourceIP != "" && targetIP != "" && sourcePort != "" && targetPort != ""
		}
	}
	return "", "", "", "", "", false
}

func iptablesLegacyBytes(chain string) uint64 {
	byChain := map[string]uint64{}
	for _, ipv6 := range []bool{false, true} {
		binary, ok := resolveIptablesExecutable(ipv6)
		if !ok || binary == "" {
			continue
		}
		for _, parent := range []string{"PREROUTING", "INPUT", "FORWARD", "OUTPUT", "POSTROUTING"} {
			raw, err := commandOutputWithTimeout(5*time.Second, binary, "-w", "5", "-t", "mangle", "-nvxL", parent)
			if err != nil {
				continue
			}
			for _, line := range strings.Split(string(raw), "\n") {
				if strings.Contains(line, chain) {
					if fields := strings.Fields(line); len(fields) >= 2 {
						if v, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
							byChain[parent] += v
						}
					}
				}
			}
		}
	}
	var maxBytes uint64
	for _, v := range byChain {
		maxBytes = max(maxBytes, v)
	}
	return maxBytes
}

func readPrevState(port string) trafficPrevState {
	trafficPrevMu.Lock()
	if cached, ok := trafficPrevCache[port]; ok {
		trafficPrevMu.Unlock()
		return cached
	}
	trafficPrevMu.Unlock()
	var state trafficPrevState
	if raw, err := os.ReadFile(trafficStateDir + "/traffic_" + port + ".prev"); err == nil {
		lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
		parseU := func(i int) uint64 { v, _ := strconv.ParseUint(strings.TrimSpace(lines[i]), 10, 64); return v }
		if len(lines) >= 3 {
			rid, _ := strconv.Atoi(strings.TrimSpace(lines[0]))
			state = trafficPrevState{ruleID: rid, in: parseU(1), out: parseU(2), connSource: trafficConnectionSourceConntrack}
			if len(lines) >= 4 {
				state.conns = parseU(3)
			}
			if len(lines) >= 5 && validTrafficConnectionSource(strings.TrimSpace(lines[4])) {
				state.connSource = normalizeTrafficConnectionSource(strings.TrimSpace(lines[4]))
			}
			if len(lines) >= 6 {
				state.byteSource = strings.TrimSpace(lines[5])
			}
			if len(lines) >= 7 {
				state.byteEpoch = strings.TrimSpace(lines[6])
			}
		} else if len(lines) == 2 {
			state = trafficPrevState{in: parseU(0), out: parseU(1), connSource: trafficConnectionSourceConntrack}
		}
	}
	cacheTrafficPrev(port, state)
	return state
}

func readPrev(port string) (int, uint64, uint64, uint64) {
	s := readPrevState(port)
	return s.ruleID, s.in, s.out, s.conns
}

func writePrev(port string, ruleID int, in, out, conns uint64) {
	_ = writePrevState(port, trafficPrevState{ruleID: ruleID, in: in, out: out, conns: conns, connSource: trafficConnectionSourceConntrack})
}

func writePrevState(port string, next trafficPrevState) error {
	next.connSource = normalizeTrafficConnectionSource(next.connSource)
	trafficPrevMu.Lock()
	previous, exists := trafficPrevCache[port]
	trafficPrevMu.Unlock()
	if exists && previous == next {
		if isPersistentProcessConnectionSource(next.connSource) {
			clearFreshProcessConnectionCounter(port, next.ruleID)
		}
		return nil
	}
	data := []byte(fmt.Sprintf("%d\n%d\n%d\n%d\n%s\n%s\n%s\n", next.ruleID, next.in, next.out, next.conns, next.connSource, next.byteSource, next.byteEpoch))
	if err := writeTrafficStateFile(trafficStateDir+"/traffic_"+port+".prev", data, 0644); err != nil {
		return err
	}
	cacheTrafficPrev(port, next)
	if isPersistentProcessConnectionSource(next.connSource) {
		clearFreshProcessConnectionCounter(port, next.ruleID)
	}
	return nil
}

func commitTrafficBaselines(reportSucceeded bool, updates []trafficBaselineUpdate) error {
	if !reportSucceeded {
		return nil
	}
	for _, u := range updates {
		if err := writePrevState(u.port, u.state); err != nil {
			return fmt.Errorf("persist traffic baseline port %s: %w", u.port, err)
		}
	}
	return nil
}

func cacheTrafficPrev(port string, state trafficPrevState) {
	trafficPrevMu.Lock()
	trafficPrevCache[port] = state
	trafficPrevMu.Unlock()
}

func invalidateTrafficPrev(port string) {
	trafficPrevMu.Lock()
	delete(trafficPrevCache, port)
	trafficPrevMu.Unlock()
}

func delta(cur, prev uint64) uint64 {
	if cur >= prev {
		return cur - prev
	}
	return cur
}
