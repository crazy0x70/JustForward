package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxReportedOccupiedPortsPerProto = 8192
	internalLoopbackPortMin          = 40000
	internalLoopbackPortMax          = 59999
)

type occupiedPortsPayload struct {
	TCP []int `json:"tcp"`
	UDP []int `json:"udp"`
}

type loopbackPortAssignment struct {
	desiredPort int
	actualPort  int
	protocol    string
	forwardType string
	removedAt   time.Time
}

type persistedLoopbackRemaps struct {
	Guard    map[string]persistedLoopbackEntry `json:"guard,omitempty"`
	Failover map[string]persistedLoopbackEntry `json:"failover,omitempty"`
}

type persistedLoopbackEntry struct {
	DesiredPort int    `json:"desiredPort"`
	ActualPort  int    `json:"actualPort"`
	Protocol    string `json:"protocol"`
	ForwardType string `json:"forwardType"`
}

const guardRemapRetentionGrace = 60 * time.Second

var (
	captureRuntimeListenSnapshotFn = newRuntimeListenSnapshot

	loopbackRemapMu            sync.Mutex
	guardBackendAssignments    = map[int]loopbackPortAssignment{}
	failoverBackendAssignments = map[int]loopbackPortAssignment{}
	loopbackRemapsLoadedDir    = ""
	loopbackPortProbeFn        = isLoopbackPortFreeByBind

	realmTomlListenLinePattern = regexp.MustCompile(`(?m)^\s*listen\s*=\s*['"]([^'"]+)['"]`)
)

func loopbackRemapsFilePath() string {
	dir := strings.TrimSpace(agentStateDir)
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "loopback_remaps.json")
}

func ensureLoopbackRemapsLoadedLocked() {
	dir := filepath.Clean(strings.TrimSpace(agentStateDir))
	if dir == "" || dir == "." || dir == loopbackRemapsLoadedDir {
		return
	}
	loopbackRemapsLoadedDir = dir
	raw, err := os.ReadFile(filepath.Join(dir, "loopback_remaps.json"))
	if err != nil || len(raw) == 0 {
		return
	}
	var doc persistedLoopbackRemaps
	if json.Unmarshal(raw, &doc) != nil {
		return
	}
	for rawID, e := range doc.Guard {
		id, convErr := strconv.Atoi(rawID)
		if convErr != nil || id <= 0 || e.ActualPort < 1 || e.ActualPort > 65535 {
			continue
		}
		if _, exists := guardBackendAssignments[id]; !exists {
			guardBackendAssignments[id] = loopbackPortAssignment{
				desiredPort: e.DesiredPort,
				actualPort:  e.ActualPort,
				protocol:    normalizeRuntimeProtocol(e.Protocol),
				forwardType: strings.ToLower(strings.TrimSpace(e.ForwardType)),
			}
		}
	}
	for rawID, e := range doc.Failover {
		id, convErr := strconv.Atoi(rawID)
		if convErr != nil || id <= 0 || e.ActualPort < 1 || e.ActualPort > 65535 {
			continue
		}
		if _, exists := failoverBackendAssignments[id]; !exists {
			failoverBackendAssignments[id] = loopbackPortAssignment{
				desiredPort: e.DesiredPort,
				actualPort:  e.ActualPort,
				protocol:    normalizeRuntimeProtocol(e.Protocol),
				forwardType: strings.ToLower(strings.TrimSpace(e.ForwardType)),
			}
		}
	}
}

func persistLoopbackRemapsLocked() {
	if agentShuttingDown.Load() || agentSuperseded.Load() {
		return
	}
	path := loopbackRemapsFilePath()
	if path == "" {
		return
	}
	dir := filepath.Dir(path)
	// Avoid creating system directories during unit tests using default /var/lib/justforward-agent
	// when the state directory has not been initialized.
	if _, err := os.Stat(dir); err != nil {
		return
	}
	doc := persistedLoopbackRemaps{
		Guard:    map[string]persistedLoopbackEntry{},
		Failover: map[string]persistedLoopbackEntry{},
	}
	for id, e := range guardBackendAssignments {
		if id > 0 && e.actualPort > 0 && e.removedAt.IsZero() {
			doc.Guard[strconv.Itoa(id)] = persistedLoopbackEntry{
				DesiredPort: e.desiredPort,
				ActualPort:  e.actualPort,
				Protocol:    e.protocol,
				ForwardType: e.forwardType,
			}
		}
	}
	for id, e := range failoverBackendAssignments {
		if id > 0 && e.actualPort > 0 && e.removedAt.IsZero() {
			doc.Failover[strconv.Itoa(id)] = persistedLoopbackEntry{
				DesiredPort: e.desiredPort,
				ActualPort:  e.actualPort,
				Protocol:    e.protocol,
				ForwardType: e.forwardType,
			}
		}
	}
	if len(doc.Guard) == 0 && len(doc.Failover) == 0 {
		_ = os.Remove(path)
		return
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0644); err == nil {
		_ = os.Rename(tmp, path)
	}
}

func captureRuntimeListenSnapshot() *runtimeListenSnapshot {
	if captureRuntimeListenSnapshotFn != nil {
		return captureRuntimeListenSnapshotFn()
	}
	return newRuntimeListenSnapshot()
}

// parseNetstatListenOutput parses cross-OS `netstat -an` output (macOS/BSD and
// Windows) as a fallback when neither Linux `ss` nor `/proc/net/*` is available.
func (s *runtimeListenSnapshot) parseNetstatListenOutput(text string) {
	if s == nil {
		return
	}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		protoRaw := strings.ToLower(fields[0])
		isTCP := strings.HasPrefix(protoRaw, "tcp")
		isUDP := strings.HasPrefix(protoRaw, "udp")
		if !isTCP && !isUDP {
			continue
		}
		s.usable = true
		if isTCP {
			state := strings.ToUpper(fields[len(fields)-1])
			// Windows `netstat -ano` puts PID last and LISTENING second-to-last.
			if state != "LISTEN" && state != "LISTENING" {
				if len(fields) >= 5 {
					prev := strings.ToUpper(fields[len(fields)-2])
					if prev != "LISTEN" && prev != "LISTENING" {
						continue
					}
				} else {
					continue
				}
			}
			localField := fields[3]
			if strings.EqualFold(fields[0], "tcp") && len(fields) >= 4 && (strings.Contains(fields[1], ":") || strings.Contains(fields[1], ".")) && !isDigitsOnly(fields[1]) {
				localField = fields[1]
			}
			if port := parseNetstatAddrPort(localField); port >= 1 && port <= 65535 {
				s.add("tcp", port, line)
			}
			continue
		}
		// UDP: only treat unconnected listeners (*.*, *:*, 0.0.0.0:0, [::]:0) as listening.
		localField := fields[3]
		foreignField := ""
		if len(fields) >= 5 {
			foreignField = fields[4]
		}
		if strings.EqualFold(fields[0], "udp") && len(fields) >= 3 && (strings.Contains(fields[1], ":") || strings.Contains(fields[1], ".")) && !isDigitsOnly(fields[1]) {
			localField = fields[1]
			foreignField = fields[2]
		}
		if !isNetstatUnconnectedForeign(foreignField) {
			continue
		}
		if port := parseNetstatAddrPort(localField); port >= 1 && port <= 65535 {
			s.add("udp", port, line)
		}
	}
}

func isDigitsOnly(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isNetstatUnconnectedForeign(foreign string) bool {
	f := strings.TrimSpace(foreign)
	if f == "" || f == "*.*" || f == "*:*" || f == "0.0.0.0:*" || f == "[::]:*" || f == "::*" {
		return true
	}
	return parseNetstatAddrPort(f) == 0 && (strings.HasSuffix(f, ":0") || strings.HasSuffix(f, ".0") || strings.HasSuffix(f, "*"))
}

func parseNetstatAddrPort(token string) int {
	trimmed := strings.TrimSpace(token)
	if trimmed == "" || trimmed == "*.*" || trimmed == "*:*" {
		return 0
	}
	if p := addrPort(trimmed); p >= 1 && p <= 65535 {
		return p
	}
	// macOS/BSD netstat uses `.port` (e.g. `*.8080`, `127.0.0.1.5432`, `::1.53`).
	if dot := strings.LastIndexByte(trimmed, '.'); dot >= 0 && dot+1 < len(trimmed) {
		p, err := strconv.Atoi(trimmed[dot+1:])
		if err == nil && p >= 1 && p <= 65535 {
			return p
		}
	}
	return 0
}

func populateSnapshotViaNetstat(s *runtimeListenSnapshot) {
	if s == nil {
		return
	}
	if out, err := commandCombinedOutputWithTimeout(3*time.Second, "netstat", "-an"); err == nil && len(out) > 0 {
		s.parseNetstatListenOutput(string(out))
	}
}

type ownedInstancePorts struct {
	tcp map[int]bool
	udp map[int]bool
}

func (o *ownedInstancePorts) record(port int, protocol string) {
	if port < 1 || port > 65535 {
		return
	}
	switch strings.ToLower(strings.TrimSpace(protocol)) {
	case "tcp", "tcp4", "tcp6":
		o.tcp[port] = true
	case "udp", "udp4", "udp6":
		o.udp[port] = true
	default:
		o.tcp[port] = true
		o.udp[port] = true
	}
}

// collectOwnedInstancePortsByProtocol returns TCP and UDP ports currently owned
// or managed by THIS Agent instance separately by protocol so an owned TCP
// listener never hides an external UDP listener on the same port (or vice versa).
func collectOwnedInstancePortsByProtocol() ownedInstancePorts {
	owned := ownedInstancePorts{
		tcp: map[int]bool{},
		udp: map[int]bool{},
	}

	// 1. Persisted state markers in this instance's state directory.
	seenDirs := map[string]bool{}
	for _, dir := range []string{agentStateDir, trafficStateDir} {
		cleanDir := filepath.Clean(strings.TrimSpace(dir))
		if cleanDir == "" || cleanDir == "." || seenDirs[cleanDir] {
			continue
		}
		seenDirs[cleanDir] = true
		entries, err := os.ReadDir(cleanDir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			switch {
			case strings.HasPrefix(name, "port_") && strings.HasSuffix(name, ".rule"):
				portStr := strings.TrimSuffix(strings.TrimPrefix(name, "port_"), ".rule")
				port := atoi(portStr)
				proto := "both"
				if _, _, targetProto, ok := readTargetInfo(portStr); ok && strings.TrimSpace(targetProto) != "" {
					proto = targetProto
				}
				owned.record(port, proto)
			case strings.HasPrefix(name, "tunnel_") && strings.HasSuffix(name, ".id"):
				portStr := strings.TrimSuffix(strings.TrimPrefix(name, "tunnel_"), ".id")
				owned.record(atoi(portStr), "tcp")
			case strings.HasPrefix(name, "socat_") && strings.HasSuffix(name, ".owned"):
				port := atoi(strings.TrimSuffix(strings.TrimPrefix(name, "socat_"), ".owned"))
				tcpActive := processSupervisor.isActive(socatProcessName(port, "tcp"))
				udpActive := processSupervisor.isActive(socatProcessName(port, "udp"))
				if tcpActive && !udpActive {
					owned.record(port, "tcp")
				} else if udpActive && !tcpActive {
					owned.record(port, "udp")
				} else {
					owned.record(port, "both")
				}
			}
		}
	}

	// 2. In-memory desired running rules.
	desiredRunningRuleMu.Lock()
	for _, r := range desiredRunningRulesByPort {
		owned.record(r.SourcePort, r.Protocol)
		if r.Failover != nil && r.Failover.Enabled {
			fp := strings.TrimSpace(r.Failover.Protocol)
			if fp == "" {
				fp = "tcp"
			}
			owned.record(r.Failover.ListenPort, fp)
		}
	}
	for _, r := range desiredRunningRulesByRulePort {
		owned.record(r.SourcePort, r.Protocol)
		if r.Failover != nil && r.Failover.Enabled {
			fp := strings.TrimSpace(r.Failover.Protocol)
			if fp == "" {
				fp = "tcp"
			}
			owned.record(r.Failover.ListenPort, fp)
		}
	}
	desiredRunningRuleMu.Unlock()

	// 3. Cached heartbeat running rules & guard rules.
	hbSnap := heartbeatStateSnapshotCopy()
	for _, r := range hbSnap.RunningRules {
		owned.record(r.SourcePort, r.Protocol)
		if r.Failover != nil && r.Failover.Enabled {
			fp := strings.TrimSpace(r.Failover.Protocol)
			if fp == "" {
				fp = "tcp"
			}
			owned.record(r.Failover.ListenPort, fp)
		}
	}
	for _, g := range hbSnap.GuardRules {
		owned.record(g.ListenPort, g.Protocol)
		owned.record(g.BackendPort, g.Protocol)
		if strings.TrimSpace(g.TargetIP) == "127.0.0.1" {
			owned.record(g.TargetPort, g.Protocol)
		}
	}

	// 4. Live in-process Protocol Guard & Rust dataplane listeners & backends.
	for _, rule := range rustDataplane.activeGuardRules() {
		owned.record(rule.ListenPort, rule.Protocol)
		owned.record(rule.BackendPort, rule.Protocol)
		if strings.TrimSpace(rule.TargetIP) == "127.0.0.1" {
			owned.record(rule.TargetPort, rule.Protocol)
		}
	}
	protocolGuardMu.Lock()
	for _, srv := range protocolGuards {
		if srv == nil {
			continue
		}
		owned.record(srv.rule.ListenPort, srv.rule.Protocol)
		owned.record(srv.rule.BackendPort, srv.rule.Protocol)
		if strings.TrimSpace(srv.rule.TargetIP) == "127.0.0.1" {
			owned.record(srv.rule.TargetPort, srv.rule.Protocol)
		}
	}
	protocolGuardMu.Unlock()

	// 5. Remapped loopback backend assignments.
	loopbackRemapMu.Lock()
	for _, entry := range guardBackendAssignments {
		if entry.removedAt.IsZero() {
			owned.record(entry.actualPort, entry.protocol)
		}
	}
	for _, entry := range failoverBackendAssignments {
		if entry.removedAt.IsZero() {
			owned.record(entry.actualPort, entry.protocol)
		}
	}
	loopbackRemapMu.Unlock()

	// 6. Live failover proxies.
	failoverMu.Lock()
	for _, proxy := range failoverProxies {
		if proxy == nil {
			continue
		}
		proxy.mu.Lock()
		fp := strings.TrimSpace(proxy.spec.Protocol)
		if fp == "" {
			fp = "tcp"
		}
		listenPort := proxy.spec.ListenPort
		proxy.mu.Unlock()
		owned.record(proxy.sourcePort, fp)
		owned.record(listenPort, fp)
		if proxy.ln != nil && proxy.ln.Addr() != nil {
			owned.record(addrPort(proxy.ln.Addr().String()), fp)
		}
	}
	failoverMu.Unlock()

	// 7. Supervised per-port realm/socat processes & in-memory socat ownership.
	ownedSocatPortsMu.RLock()
	for port := range ownedSocatPortsMem {
		tcpActive := processSupervisor.isActive(socatProcessName(port, "tcp"))
		udpActive := processSupervisor.isActive(socatProcessName(port, "udp"))
		if tcpActive && !udpActive {
			owned.record(port, "tcp")
		} else if udpActive && !tcpActive {
			owned.record(port, "udp")
		} else {
			owned.record(port, "both")
		}
	}
	ownedSocatPortsMu.RUnlock()

	processSupervisor.mu.Lock()
	for name, proc := range processSupervisor.processes {
		if proc == nil {
			continue
		}
		if _, proto, p, ok := parseManagedPerPortServiceName(name); ok {
			owned.record(p, proto)
		} else if idx := strings.LastIndexByte(name, '-'); idx >= 0 && idx+1 < len(name) {
			if p, err := strconv.Atoi(name[idx+1:]); err == nil {
				owned.record(p, "both")
			}
		}
	}
	processSupervisor.mu.Unlock()

	// 8. Shared & tunnel GOST service ports in this instance's runtimeConfigDir.
	for _, cfgPath := range []string{runtimeConfigPath, tunnelRuntimeConfigPath} {
		if listens, ok := readGostRuntimeServiceListens(cfgPath); ok {
			for _, listen := range listens {
				if listen.Protocol == "rtcp" || listen.Protocol == "rudp" {
					continue
				}
				owned.record(addrPort(listen.Addr), listen.Protocol)
			}
		}
	}

	// 9. Jailed Realm configs in this instance's managedRealmConfigDir.
	if entries, err := os.ReadDir(managedRealmConfigDir); err == nil {
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			if m := realmPortConfigFilePattern.FindStringSubmatch(entry.Name()); len(m) == 3 {
				owned.record(atoi(m[1]), m[2])
			}
		}
	}
	if rawExit, err := os.ReadFile(realmTunnelExitConfigPath); err == nil && len(rawExit) > 0 {
		for _, m := range realmTomlListenLinePattern.FindAllStringSubmatch(string(rawExit), -1) {
			if len(m) >= 2 {
				owned.record(addrPort(m[1]), "tcp")
			}
		}
	}

	// 10. Active iperf3 server port.
	iperf3Mu.Lock()
	if iperf3Server != nil {
		owned.record(iperf3Server.port, "both")
	}
	iperf3Mu.Unlock()

	// 11. Active link-speed session ports.
	linkSpeedSessionsMu.Lock()
	for _, sess := range linkSpeedSessions {
		if sess == nil {
			continue
		}
		sess.mu.Lock()
		if !sess.closed {
			for _, p := range sess.ports {
				owned.record(p, "both")
			}
		}
		sess.mu.Unlock()
	}
	linkSpeedSessionsMu.Unlock()

	return owned
}

func collectExternalOccupiedPorts() *occupiedPortsPayload {
	snapshot := captureRuntimeListenSnapshot()
	return collectExternalOccupiedPortsFromSnapshot(snapshot, collectOwnedInstancePortsByProtocol())
}

func collectExternalOccupiedPortsFromSnapshot(snapshot *runtimeListenSnapshot, owned ownedInstancePorts) *occupiedPortsPayload {
	if snapshot == nil || !snapshot.usable {
		return nil
	}
	buildSortedUnique := func(src map[int][]string, ownedSet map[int]bool) []int {
		if len(src) == 0 {
			return make([]int, 0)
		}
		out := make([]int, 0, len(src))
		seen := make(map[int]bool, len(src))
		for port := range src {
			if port < 1 || port > 65535 || seen[port] || ownedSet[port] {
				continue
			}
			seen[port] = true
			out = append(out, port)
		}
		sort.Ints(out)
		if len(out) > maxReportedOccupiedPortsPerProto {
			out = out[:maxReportedOccupiedPortsPerProto]
		}
		return out
	}
	return &occupiedPortsPayload{
		TCP: buildSortedUnique(snapshot.tcpPorts, owned.tcp),
		UDP: buildSortedUnique(snapshot.udpPorts, owned.udp),
	}
}

func isLoopbackPortFreeByBind(port int, protocol string) bool {
	if port < 1 || port > 65535 {
		return false
	}
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	for _, proto := range runtimeProtocols(protocol) {
		if proto == "udp" {
			conn, err := net.ListenPacket("udp4", addr)
			if err != nil {
				return false
			}
			_ = conn.Close()
		} else {
			ln, err := net.Listen("tcp4", addr)
			if err != nil {
				return false
			}
			_ = ln.Close()
		}
	}
	return true
}

func isGuardBackendProtocolOwnedByThisAgent(ruleID int, port int, forwardType string, proto string) bool {
	if ruleID <= 0 || port < 1 || port > 65535 {
		return false
	}
	proto = strings.ToLower(strings.TrimSpace(proto))
	if proto != "udp" {
		proto = "tcp"
	}

	for _, rule := range rustDataplane.activeGuardRules() {
		if rule.RuleID == ruleID && (rule.BackendPort == port || rule.TargetPort == port) {
			if (proto == "tcp" && guardTCPEnabled(rule)) || (proto == "udp" && guardUDPEnabled(rule)) {
				return true
			}
		}
	}

	protocolGuardMu.Lock()
	for _, srv := range protocolGuards {
		if srv != nil && srv.rule.RuleID == ruleID && (srv.rule.BackendPort == port || srv.rule.TargetPort == port) {
			if (proto == "tcp" && guardTCPEnabled(srv.rule)) || (proto == "udp" && guardUDPEnabled(srv.rule)) {
				protocolGuardMu.Unlock()
				return true
			}
		}
	}
	protocolGuardMu.Unlock()

	ft := strings.ToLower(strings.TrimSpace(forwardType))
	switch ft {
	case "gost":
		if !managedServiceActive(runtimeServiceName) {
			return false
		}
		if raw, err := os.ReadFile(runtimeConfigPath); err == nil && len(raw) > 0 {
			var parsed struct {
				Services []struct {
					Name     string `json:"name"`
					Addr     string `json:"addr"`
					Listener struct {
						Type string `json:"type"`
					} `json:"listener"`
				} `json:"services"`
			}
			if json.Unmarshal(raw, &parsed) == nil {
				prefix := fmt.Sprintf("jf-%d-", ruleID)
				for _, svc := range parsed.Services {
					if !strings.HasPrefix(svc.Name, prefix) || addrPort(svc.Addr) != port {
						continue
					}
					lt := strings.ToLower(strings.TrimSpace(svc.Listener.Type))
					if lt == "" {
						if strings.Contains(strings.ToLower(svc.Name), "udp") {
							lt = "udp"
						} else {
							lt = "tcp"
						}
					}
					if lt == proto {
						return true
					}
				}
			}
		}
	case "realm":
		candidates := []string{proto, "both"}
		for _, p := range candidates {
			if processSupervisor.isActive(realmProcessName(port, p)) {
				return true
			}
		}
		// Also recognize a live surviving unmanaged realm process for this
		// instance's config file (across an Agent restart), without trusting
		// stale on-disk TOML files when no process is actually running.
		for _, orphan := range scanOrphanedManagedProcesses() {
			if orphan.Kind == "realm" && orphan.Port == port && runtimeProtocolsOverlap(orphan.Protocol, proto) {
				return true
			}
		}
	case "socat":
		if processSupervisor.isActive(socatProcessName(port, proto)) {
			return true
		}
		if isPortTrackedByThisInstance(port) {
			for _, orphan := range scanOrphanedManagedProcesses() {
				if orphan.Kind == "socat" && orphan.Port == port && runtimeProtocolsOverlap(orphan.Protocol, proto) {
					return true
				}
			}
		}
	}
	return false
}

func isGuardBackendPortUsableForRule(
	ruleID int,
	port int,
	forwardType string,
	protocol string,
	reserved map[int]bool,
	probe func(int, string) bool,
) bool {
	if port < 1 || port > 65535 {
		return false
	}
	for _, p := range runtimeProtocols(protocol) {
		if isGuardBackendProtocolOwnedByThisAgent(ruleID, port, forwardType, p) {
			continue
		}
		if reserved[port] || !probe(port, p) {
			return false
		}
	}
	return true
}

func selectFreeLoopbackFallbackPort(preferred int, protocol string, reserved map[int]bool) (int, bool) {
	span := internalLoopbackPortMax - internalLoopbackPortMin + 1
	startOffset := 0
	if preferred >= internalLoopbackPortMin && preferred <= internalLoopbackPortMax {
		startOffset = (preferred - internalLoopbackPortMin + 1) % span
	} else if preferred > 0 {
		startOffset = preferred % span
	}
	probe := loopbackPortProbeFn
	if probe == nil {
		probe = isLoopbackPortFreeByBind
	}
	for i := 0; i < span; i++ {
		candidate := internalLoopbackPortMin + ((startOffset + i) % span)
		if candidate == preferred || reserved[candidate] {
			continue
		}
		if probe(candidate, protocol) {
			return candidate, true
		}
	}
	return 0, false
}

func remapHeartbeatInternalLoopbackPorts(resp *heartbeatResp) {
	if resp == nil {
		return
	}
	var desiredActions []action
	if resp.DesiredState != nil {
		desiredActions = resp.DesiredState.Actions
	}
	guardSlice := resp.GuardRules
	authoritativeGuards := resp.GuardRules != nil
	if !authoritativeGuards {
		guardSlice = heartbeatStateSnapshotCopy().GuardRules
	}
	remappedGuards := remapSnapshotInternalLoopbackPorts(guardSlice, authoritativeGuards, desiredActions, resp.Actions, resp.RunningRules)
	if authoritativeGuards {
		resp.GuardRules = remappedGuards
	}
}

func remapDesiredPushInternalLoopbackPorts(push *agentDesiredStatePush) {
	if push == nil {
		return
	}
	var desiredActions []action
	if push.DesiredState != nil {
		desiredActions = push.DesiredState.Actions
	}
	guardSlice := push.GuardRules
	authoritativeGuards := push.GuardRules != nil
	if !authoritativeGuards {
		guardSlice = heartbeatStateSnapshotCopy().GuardRules
	}
	remappedGuards := remapSnapshotInternalLoopbackPorts(guardSlice, authoritativeGuards, desiredActions, nil, push.RunningRules)
	if authoritativeGuards {
		push.GuardRules = remappedGuards
	}
}

func remapSnapshotInternalLoopbackPorts(
	guardRules []guardRule,
	authoritativeGuards bool,
	desiredActions []action,
	directActions []action,
	runningRules []runningRule,
) []guardRule {
	loopbackRemapMu.Lock()
	defer loopbackRemapMu.Unlock()
	ensureLoopbackRemapsLoadedLocked()

	probe := loopbackPortProbeFn
	if probe == nil {
		probe = isLoopbackPortFreeByBind
	}

	reserved := map[int]bool{}
	for _, r := range runningRules {
		if r.SourcePort > 0 {
			reserved[r.SourcePort] = true
		}
	}
	for _, g := range guardRules {
		if g.ListenPort > 0 {
			reserved[g.ListenPort] = true
		}
	}
	for _, list := range [][]action{desiredActions, directActions} {
		for _, a := range list {
			if a.SourcePort > 0 {
				reserved[a.SourcePort] = true
			}
		}
	}

	activeGuardRuleIDs := map[int]bool{}
	guardRemapsByRule := map[int]loopbackPortAssignment{}
	outGuards := guardRules
	if len(guardRules) > 0 {
		outGuards = append([]guardRule(nil), guardRules...)
	}

	for i := range outGuards {
		g := &outGuards[i]
		if g.RuleID <= 0 || g.BackendPort <= 0 || g.BackendPort == g.ListenPort || strings.TrimSpace(g.TargetIP) != "127.0.0.1" {
			continue
		}
		activeGuardRuleIDs[g.RuleID] = true
		desiredPort := g.BackendPort
		if !authoritativeGuards {
			if prev, ok := guardBackendAssignments[g.RuleID]; ok && prev.desiredPort > 0 && prev.actualPort == g.BackendPort {
				desiredPort = prev.desiredPort
			}
		}
		proto := normalizeRuntimeProtocol(g.Protocol)
		ft := strings.ToLower(strings.TrimSpace(g.BackendForwardType))

		actualPort := desiredPort
		if prev, ok := guardBackendAssignments[g.RuleID]; ok && prev.actualPort > 0 {
			// Keep existing active assignment across heartbeats/restarts so
			// established connections never flap, while still probing any newly
			// added protocol lane (e.g. tcp -> both).
			if isGuardBackendPortUsableForRule(g.RuleID, prev.actualPort, ft, proto, reserved, probe) {
				actualPort = prev.actualPort
			}
		}
		if actualPort == desiredPort {
			if !isGuardBackendPortUsableForRule(g.RuleID, desiredPort, ft, proto, reserved, probe) {
				if fallback, ok := selectFreeLoopbackFallbackPort(desiredPort, proto, reserved); ok {
					actualPort = fallback
					logf("protocol guard backend port collision on 127.0.0.1:%d (rule=%d); auto-selected 127.0.0.1:%d", desiredPort, g.RuleID, actualPort)
				}
			}
		}

		reserved[actualPort] = true
		assignment := loopbackPortAssignment{
			desiredPort: desiredPort,
			actualPort:  actualPort,
			protocol:    proto,
			forwardType: ft,
		}
		guardBackendAssignments[g.RuleID] = assignment
		if actualPort != desiredPort {
			guardRemapsByRule[g.RuleID] = assignment
			g.BackendPort = actualPort
			if g.TargetPort == desiredPort {
				g.TargetPort = actualPort
			}
		}
	}

	removeActionRuleIDs := map[int]bool{}
	// Rewrite coupled apply/remove actions and GOST managedConfigs for any remapped guard backends.
	rewriteActionList := func(actions []action) {
		for i := range actions {
			a := &actions[i]
			if a.RuleID > 0 {
				if remap, ok := guardRemapsByRule[a.RuleID]; ok && strings.TrimSpace(a.Op) == "apply" {
					if a.PortForward != nil && strings.TrimSpace(a.PortForward.BindIP) == "127.0.0.1" && a.PortForward.ListenPort == remap.desiredPort {
						cp := *a.PortForward
						cp.ListenPort = remap.actualPort
						a.PortForward = &cp
					}
				} else if prev, hadPrev := guardBackendAssignments[a.RuleID]; hadPrev && prev.actualPort > 0 && strings.TrimSpace(a.Op) == "remove" {
					removeActionRuleIDs[a.RuleID] = true
					if a.PortForward != nil && a.PortForward.ListenPort > 0 && a.PortForward.ListenPort != a.SourcePort && a.PortForward.ListenPort != prev.actualPort {
						cp := *a.PortForward
						cp.ListenPort = prev.actualPort
						a.PortForward = &cp
					}
				}
			}
			if len(guardRemapsByRule) > 0 && len(a.ManagedConfigs) > 0 && strings.TrimSpace(a.ForwardType) == "gost-runtime-sync" {
				for cIdx := range a.ManagedConfigs {
					a.ManagedConfigs[cIdx] = rewriteGostManagedConfigGuardPorts(a.ManagedConfigs[cIdx], guardRemapsByRule)
				}
			}
		}
	}
	rewriteActionList(desiredActions)
	rewriteActionList(directActions)

	if authoritativeGuards {
		now := time.Now()
		liveGuardRuleIDs := map[int]bool{}
		for _, rule := range rustDataplane.activeGuardRules() {
			if rule.RuleID > 0 {
				liveGuardRuleIDs[rule.RuleID] = true
			}
		}
		protocolGuardMu.Lock()
		for _, srv := range protocolGuards {
			if srv != nil && srv.rule.RuleID > 0 {
				liveGuardRuleIDs[srv.rule.RuleID] = true
			}
		}
		protocolGuardMu.Unlock()
		for ruleID, entry := range guardBackendAssignments {
			if activeGuardRuleIDs[ruleID] {
				continue
			}
			if removeActionRuleIDs[ruleID] || liveGuardRuleIDs[ruleID] {
				entry.removedAt = now
				guardBackendAssignments[ruleID] = entry
				continue
			}
			if entry.removedAt.IsZero() {
				entry.removedAt = now
				guardBackendAssignments[ruleID] = entry
				continue
			}
			if now.Sub(entry.removedAt) >= guardRemapRetentionGrace {
				delete(guardBackendAssignments, ruleID)
			}
		}
	}

	// Also auto-fallback local loopback failover proxy ListenPort (127.0.0.1:<port> != SourcePort)
	// when coupled to a local rule targeting 127.0.0.1:<ListenPort>.
	remapLoopbackFailoverActions(desiredActions, directActions, runningRules, authoritativeGuards, reserved, probe)
	persistLoopbackRemapsLocked()

	return outGuards
}

func rewriteGostManagedConfigGuardPorts(spec managedConfigSpec, remaps map[int]loopbackPortAssignment) managedConfigSpec {
	if len(remaps) == 0 || spec.ContentBase64 == "" {
		return spec
	}
	cleanPath := strings.ToLower(strings.TrimSpace(spec.Path))
	if !strings.HasSuffix(cleanPath, "/gost.json") && spec.ServiceName != runtimeServiceName {
		return spec
	}
	decoded, err := base64.StdEncoding.DecodeString(spec.ContentBase64)
	if err != nil || len(decoded) == 0 {
		return spec
	}
	var doc map[string]any
	if err := json.Unmarshal(decoded, &doc); err != nil {
		return spec
	}
	services, ok := doc["services"].([]any)
	if !ok || len(services) == 0 {
		return spec
	}
	changed := false
	for _, rawSvc := range services {
		svc, ok := rawSvc.(map[string]any)
		if !ok {
			continue
		}
		name, _ := svc["name"].(string)
		addr, _ := svc["addr"].(string)
		for ruleID, remap := range remaps {
			prefix := fmt.Sprintf("jf-%d-", ruleID)
			if !strings.HasPrefix(name, prefix) {
				continue
			}
			wantOld := net.JoinHostPort("127.0.0.1", strconv.Itoa(remap.desiredPort))
			if strings.TrimSpace(addr) == wantOld || addrPort(addr) == remap.desiredPort {
				svc["addr"] = net.JoinHostPort("127.0.0.1", strconv.Itoa(remap.actualPort))
				changed = true
			}
		}
	}
	if !changed {
		return spec
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return spec
	}
	spec.ContentBase64 = base64.StdEncoding.EncodeToString(encoded)
	return spec
}

func isFailoverLoopbackOwnedByThisAgent(ruleID, sourcePort, listenPort int) bool {
	id := failoverID(ruleID, sourcePort)
	failoverMu.Lock()
	defer failoverMu.Unlock()
	existing := failoverProxies[id]
	if existing == nil {
		return false
	}
	existing.mu.Lock()
	defer existing.mu.Unlock()
	return existing.spec.ListenPort == listenPort
}

func remapLoopbackFailoverActions(
	desiredActions []action,
	directActions []action,
	runningRules []runningRule,
	authoritative bool,
	reserved map[int]bool,
	probe func(int, string) bool,
) {
	failoverRemaps := map[int]loopbackPortAssignment{}
	activeFailoverRules := map[int]bool{}

	considerSpec := func(ruleID, sourcePort int, spec *failoverSpec) {
		if ruleID <= 0 || spec == nil || !spec.Enabled || spec.ListenPort <= 0 || spec.ListenPort == sourcePort {
			return
		}
		bind := strings.TrimSpace(spec.BindAddress)
		if bind != "" && bind != "127.0.0.1" {
			return
		}
		activeFailoverRules[ruleID] = true
		if existingRemap, seen := failoverRemaps[ruleID]; seen {
			spec.BindAddress = "127.0.0.1"
			spec.ListenPort = existingRemap.actualPort
			return
		}
		desiredPort := spec.ListenPort
		actualPort := desiredPort
		if prev, ok := failoverBackendAssignments[ruleID]; ok && prev.actualPort > 0 {
			if isFailoverLoopbackOwnedByThisAgent(ruleID, sourcePort, prev.actualPort) || (!reserved[prev.actualPort] && probe(prev.actualPort, "tcp")) {
				actualPort = prev.actualPort
			}
		}
		if actualPort == desiredPort && !isFailoverLoopbackOwnedByThisAgent(ruleID, sourcePort, desiredPort) {
			if reserved[desiredPort] || !probe(desiredPort, "tcp") {
				if fallback, ok := selectFreeLoopbackFallbackPort(desiredPort, "tcp", reserved); ok {
					actualPort = fallback
					logf("failover loopback port collision on 127.0.0.1:%d (rule=%d); auto-selected 127.0.0.1:%d", desiredPort, ruleID, actualPort)
				}
			}
		}
		reserved[actualPort] = true
		entry := loopbackPortAssignment{desiredPort: desiredPort, actualPort: actualPort, protocol: "tcp", forwardType: "failover"}
		failoverBackendAssignments[ruleID] = entry
		failoverRemaps[ruleID] = entry
		if actualPort != desiredPort {
			spec.BindAddress = "127.0.0.1"
			spec.ListenPort = actualPort
		}
	}

	for _, list := range [][]action{desiredActions, directActions} {
		for i := range list {
			a := &list[i]
			if strings.TrimSpace(a.Op) == "apply" && a.Failover != nil && a.Failover.Enabled && strings.TrimSpace(a.TargetIP) == "127.0.0.1" && a.TargetPort == a.Failover.ListenPort {
				cp := *a.Failover
				considerSpec(a.RuleID, a.SourcePort, &cp)
				a.Failover = &cp
				if remap, ok := failoverRemaps[a.RuleID]; ok && remap.actualPort != remap.desiredPort {
					a.TargetPort = remap.actualPort
					if a.PortForward != nil && strings.TrimSpace(a.PortForward.TargetHost) == "127.0.0.1" && a.PortForward.TargetPort == remap.desiredPort {
						pf := *a.PortForward
						pf.TargetPort = remap.actualPort
						a.PortForward = &pf
					}
				}
			}
		}
	}
	for i := range runningRules {
		r := &runningRules[i]
		if r.Failover != nil && r.Failover.Enabled {
			if r.RuleID > 0 {
				activeFailoverRules[r.RuleID] = true
			}
			if remap, ok := failoverRemaps[r.RuleID]; ok && remap.actualPort != remap.desiredPort && r.Failover.ListenPort == remap.desiredPort {
				cp := *r.Failover
				cp.BindAddress = "127.0.0.1"
				cp.ListenPort = remap.actualPort
				r.Failover = &cp
				if strings.TrimSpace(r.TargetIP) == "127.0.0.1" && r.TargetPort == remap.desiredPort {
					r.TargetPort = remap.actualPort
				}
			}
		}
	}
	if authoritative {
		for ruleID := range failoverBackendAssignments {
			if !activeFailoverRules[ruleID] {
				delete(failoverBackendAssignments, ruleID)
			}
		}
	}
}
