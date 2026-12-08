package main

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

func listenPortOwnerPIDs(port int) []int {
	seen := map[int]bool{}
	for _, protocol := range []string{"tcp", "udp"} {
		for _, pid := range listenPortOwnerPIDsForProtocol(port, protocol) {
			seen[pid] = true
		}
	}
	pids := make([]int, 0, len(seen))
	for pid := range seen {
		pids = append(pids, pid)
	}
	sort.Ints(pids)
	return pids
}

func listenPortOwnerPIDsForProtocol(port int, protocol string) []int {
	if port <= 0 {
		return nil
	}
	if _, err := exec.LookPath("ss"); err != nil {
		return nil
	}
	portText := strconv.Itoa(port)
	args := []string{"-H", "-ltnp"}
	if normalizeRuntimeProtocol(protocol) == "udp" {
		args = []string{"-H", "-lunp"}
	}
	out, _ := commandCombinedOutputWithTimeout(3*time.Second, "ss", args...)
	text := filterListenPortLines(string(out), portText)
	if strings.TrimSpace(text) == "" {
		return nil
	}
	re := regexp.MustCompile(`pid=([0-9]+)`)
	seen := map[int]bool{}
	var pids []int
	for _, match := range re.FindAllStringSubmatch(text, -1) {
		pid, err := strconv.Atoi(match[1])
		if err != nil || pid <= 0 || seen[pid] {
			continue
		}
		seen[pid] = true
		pids = append(pids, pid)
	}
	sort.Ints(pids)
	return pids
}

type runtimeListenSnapshot struct {
	tcpPorts map[int][]string
	udpPorts map[int][]string
	usable   bool
}

func newRuntimeListenSnapshot() *runtimeListenSnapshot {
	snapshot := &runtimeListenSnapshot{
		tcpPorts: map[int][]string{},
		udpPorts: map[int][]string{},
	}
	if _, err := exec.LookPath("ss"); err == nil {
		if out, err := commandCombinedOutputWithTimeout(3*time.Second, "ss", "-H", "-ltnup"); err == nil {
			snapshot.usable = true
			snapshot.parseSSListenOutput(string(out))
		}
	}
	if !snapshot.usable {
		snapshot.parseProcNetListenFiles()
	}
	if !snapshot.usable {
		populateSnapshotViaNetstat(snapshot)
	}
	return snapshot
}

func (s *runtimeListenSnapshot) parseSSListenOutput(text string) {
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		proto := strings.ToLower(strings.TrimSpace(fields[0]))
		if strings.HasPrefix(proto, "tcp") {
			proto = "tcp"
		} else if strings.HasPrefix(proto, "udp") {
			proto = "udp"
		} else {
			continue
		}
		port := addrPort(fields[4])
		if port <= 0 {
			continue
		}
		s.add(proto, port, line)
	}
}

func (s *runtimeListenSnapshot) parseProcNetListenFiles() {
	files := []struct {
		path     string
		protocol string
	}{
		{"/proc/net/tcp", "tcp"},
		{"/proc/net/tcp6", "tcp"},
		{"/proc/net/udp", "udp"},
		{"/proc/net/udp6", "udp"},
	}
	for _, file := range files {
		raw, err := os.ReadFile(file.path)
		if err != nil {
			continue
		}
		s.usable = true
		for idx, line := range strings.Split(string(raw), "\n") {
			if idx == 0 {
				continue
			}
			fields := strings.Fields(strings.TrimSpace(line))
			if len(fields) < 4 {
				continue
			}
			if file.protocol == "tcp" && strings.ToUpper(fields[3]) != "0A" {
				continue
			}
			if file.protocol == "udp" && procNetLocalPort(fields[2]) != 0 {
				continue
			}
			port := procNetLocalPort(fields[1])
			if port <= 0 {
				continue
			}
			s.add(file.protocol, port, file.path+":"+fields[1])
		}
	}
}

func procNetLocalPort(value string) int {
	idx := strings.LastIndex(value, ":")
	if idx < 0 || idx >= len(value)-1 {
		return 0
	}
	raw := strings.TrimSpace(value[idx+1:])
	port64, err := strconv.ParseInt(raw, 16, 32)
	if err != nil || port64 <= 0 || port64 > 65535 {
		return 0
	}
	return int(port64)
}

func (s *runtimeListenSnapshot) add(protocol string, port int, line string) {
	if s == nil || port <= 0 {
		return
	}
	protocol = normalizeRuntimeProtocol(protocol)
	if protocol == "udp" {
		s.udpPorts[port] = append(s.udpPorts[port], line)
	} else {
		s.tcpPorts[port] = append(s.tcpPorts[port], line)
	}
	s.usable = true
}

func runtimeListenPortReady(snapshot *runtimeListenSnapshot, port int, protocol string, processNeedles []string) bool {
	if port <= 0 {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if snapshot != nil && snapshot.usable {
			if !snapshot.protocolPortReady(port, proto, processNeedles) {
				return false
			}
			continue
		}
		if !runtimePortOccupiedByProtocol(port, proto) {
			return false
		}
	}
	return true
}

func (s *runtimeListenSnapshot) protocolPortReady(port int, protocol string, processNeedles []string) bool {
	if s == nil || !s.usable || port <= 0 {
		return false
	}
	var lines []string
	if normalizeRuntimeProtocol(protocol) == "udp" {
		lines = s.udpPorts[port]
	} else {
		lines = s.tcpPorts[port]
	}
	if len(lines) == 0 {
		return false
	}
	needles := normalizeRuntimeProcessNeedles(processNeedles)
	if len(needles) == 0 {
		return true
	}
	ownerSeen := false
	enforceInstancePID := isNamedAgentInstance() || hostHasOtherAgentInstances()
	var ownedPIDs map[int]bool
	var pidPattern *regexp.Regexp
	for _, line := range lines {
		lower := strings.ToLower(line)
		if strings.Contains(lower, "users:") || strings.Contains(lower, "pid=") {
			ownerSeen = true
			needleMatched := false
			for _, needle := range needles {
				if strings.Contains(lower, needle) {
					needleMatched = true
					break
				}
			}
			if !needleMatched {
				continue
			}
			if enforceInstancePID && strings.Contains(lower, "pid=") {
				if pidPattern == nil {
					pidPattern = regexp.MustCompile(`pid=([0-9]+)`)
				}
				matches := pidPattern.FindAllStringSubmatch(line, -1)
				if len(matches) > 0 {
					if ownedPIDs == nil {
						ownedPIDs = instanceOwnedListenerPIDs()
					}
					pidOwned := false
					for _, m := range matches {
						if pid, err := strconv.Atoi(m[1]); err == nil && ownedPIDs[pid] {
							pidOwned = true
							break
						}
					}
					if !pidOwned {
						continue
					}
				}
			}
			return true
		}
	}
	return !ownerSeen
}

func normalizeRuntimeProcessNeedles(values []string) []string {
	seen := map[string]bool{}
	result := []string{}
	for _, value := range values {
		value = strings.ToLower(strings.TrimSpace(value))
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		result = append(result, value)
	}
	return result
}

func runtimePortOccupiedByProtocol(port int, protocol string) bool {
	if port <= 0 {
		return false
	}
	addr := ":" + strconv.Itoa(port)
	if normalizeRuntimeProtocol(protocol) == "udp" {
		conn, err := net.ListenPacket("udp", addr)
		if err != nil {
			return true
		}
		_ = conn.Close()
		return false
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return true
	}
	_ = ln.Close()
	return false
}

func waitForActionListenPortFree(a action, timeout time.Duration) bool {
	listenPort := effectiveActionListenPort(a)
	if listenPort <= 0 {
		return true
	}
	protos := runtimeProtocols(a.Protocol)
	if len(protos) == 0 {
		protos = []string{"tcp"}
	}
	deadline := time.Now().Add(timeout)
	for {
		busy := false
		for _, proto := range protos {
			if listenPortBusy(proto, listenPort) {
				busy = true
				break
			}
		}
		if !busy {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func managedServiceActive(name string) bool {
	name = sanitizeServiceName(name)
	if name == "" {
		return false
	}
	if processSupervisor.isActive(name) {
		cacheManagedServiceActivity(name, true)
		return true
	}
	if active, ok := cachedManagedServiceActivity(name); ok {
		return active
	}
	if hasHealthyAdoptedUnmanagedService(name) {
		cacheManagedServiceActivity(name, true)
		return true
	}
	if isNamedAgentInstance() {
		cacheManagedServiceActivity(name, false)
		return false
	}
	active := false
	_, alpineErr := os.Stat("/etc/alpine-release")
	_, systemdErr := os.Stat("/run/systemd/system")
	kind, bin := detectInitSystemWithSysV(alpineErr == nil, systemdErr == nil, findExecutableSysVScript(name), exec.LookPath)
	switch kind {
	case serviceManagerOpenRC:
		_, err := commandCombinedOutputWithTimeout(10*time.Second, bin, name, "status")
		active = err == nil
	case serviceManagerSystemd:
		_, err := commandCombinedOutputWithTimeout(10*time.Second, bin, "is-active", "--quiet", name+".service")
		active = err == nil
	case serviceManagerSysV:
		_, err := commandCombinedOutputWithTimeout(10*time.Second, bin, "status")
		active = err == nil
	}
	cacheManagedServiceActivity(name, active)
	return active
}

func managedRuleProtocolServiceNames(forwardType string, port int, protocol string) []string {
	groups := localRuleManagedServiceGroups(forwardType, port, protocol)
	seen := map[string]bool{}
	names := make([]string, 0, 4)
	for _, group := range groups {
		for _, name := range group {
			name = sanitizeServiceName(name)
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			names = append(names, name)
		}
	}
	return names
}

func cleanupManagedRuleProtocol(forwardType string, port int, protocol string) bool {
	forwardType = strings.TrimSpace(forwardType)
	if forwardType != "realm" && forwardType != "socat" {
		return false
	}
	if forwardType == "realm" {
		removeRealmForwardForPort(port, protocol)
	} else {
		removeSocatForwardForPort(port, protocol)
	}
	names := managedRuleProtocolServiceNames(forwardType, port, protocol)
	for _, name := range names {
		cleanupManagedService(name)
	}
	return len(names) > 0
}

func cleanupLocalManagedRuleServices(a action) {
	if a.RuleID <= 0 || a.SourcePort <= 0 {
		return
	}
	port := strconv.Itoa(a.SourcePort)
	if readRuleIDByPort(port) != a.RuleID {
		return
	}
	forwardType := readForwardTypeByPort(port)
	_, _, protocol, ok := readTargetInfo(port)
	if !ok {
		protocol = a.Protocol
	}
	cleanupManagedRuleProtocol(forwardType, a.SourcePort, protocol)
}

func cleanupManagedService(name string) {
	name = sanitizeServiceName(name)
	if name == "" {
		return
	}
	processSupervisor.stop(name)
	reclaimOrphanedManagedServiceByName(name)
	_ = os.Remove(agentStateDir + "/service_" + name + ".signature")
	cacheManagedServiceActivity(name, false)
}

var stopManagedServiceProcessForHandoff = stopManagedServiceProcess
var restartManagedServiceProcessForHandoff = restartManagedService

func stopManagedServiceProcess(name string) bool {
	name = sanitizeServiceName(name)
	if name == "" {
		return false
	}
	processSupervisor.stop(name)
	reclaimOrphanedManagedServiceByName(name)
	cacheManagedServiceActivity(name, false)
	return true
}

func unknownManagedListenerCleanupNeeded(port int, protocol string) bool {
	if !validActionPort(port) {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if listenPortBusy(proto, port) {
			return true
		}
	}
	for _, name := range managedListenerServiceNamesForProtocol(port, protocol) {
		if processSupervisor.isActive(name) {
			return true
		}
	}
	return false
}

func restartManagedService(name string) {
	name = sanitizeServiceName(name)
	if name == "" {
		return
	}
	switch name {
	case runtimeServiceName:
		err := startOrRestartManagedGostRuntime(runtimeServiceName, runtimeConfigPath, true)
		cacheManagedServiceActivity(name, err == nil)
		return
	case tunnelRuntimeServiceName:
		err := startOrRestartManagedGostRuntime(tunnelRuntimeServiceName, tunnelRuntimeConfigPath, true)
		cacheManagedServiceActivity(name, err == nil)
		return
	case realmTunnelExitServiceName:
		err := syncRealmTunnelExitRuntime(true)
		cacheManagedServiceActivity(name, err == nil)
		return
	}
	if isNamedAgentInstance() {
		cacheManagedServiceActivity(name, false)
		return
	}
	_, alpineErr := os.Stat("/etc/alpine-release")
	_, systemdErr := os.Stat("/run/systemd/system")
	kind, bin := detectInitSystemWithSysV(alpineErr == nil, systemdErr == nil, findExecutableSysVScript(name), exec.LookPath)
	ok := false
	switch kind {
	case serviceManagerOpenRC:
		_, err := commandCombinedOutputWithTimeout(30*time.Second, bin, name, "restart")
		ok = err == nil
	case serviceManagerSystemd:
		_, _ = commandCombinedOutputWithTimeout(10*time.Second, bin, "reset-failed", name+".service")
		_, err := commandCombinedOutputWithTimeout(30*time.Second, bin, "restart", name+".service")
		ok = err == nil
	case serviceManagerSysV:
		_, err := commandCombinedOutputWithTimeout(30*time.Second, bin, "restart")
		ok = err == nil
	}
	cacheManagedServiceActivity(name, ok)
}

func sanitizeServiceName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" || strings.HasPrefix(name, "-") || name == "." || name == ".." {
		return ""
	}
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' || r == '@' {
			continue
		}
		return ""
	}
	return name
}

func commandExists(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

func isSystemdHost() bool {
	if _, err := os.Stat("/etc/alpine-release"); err == nil {
		return false
	}
	if !commandExists("systemctl") {
		return false
	}
	if st, err := os.Stat("/run/systemd/system"); err == nil && st.IsDir() {
		return true
	}
	return false
}

func writeState(a action) {
	if a.StatusType == "tunnel" && a.TunnelID > 0 && a.SourcePort > 0 {
		writeTunnelState(a)
		return
	}
	if a.RuleID <= 0 {
		return
	}
	_ = os.MkdirAll(agentStateDir, 0755)
	port := strconv.Itoa(a.SourcePort)
	resetTrafficStateIfRuleChanged(port, a.RuleID)
	_ = os.WriteFile(agentStateDir+"/port_"+port+".rule", []byte(strconv.Itoa(a.RuleID)), 0644)
	_ = os.WriteFile(agentStateDir+"/port_"+port+".fwtype", []byte(a.ForwardType), 0644)
	writeRuleTunnelState(port, a.TunnelID)
	if a.TargetIP != "" && a.TargetPort > 0 {
		_ = os.WriteFile(agentStateDir+"/target_"+port+".info", []byte(fmt.Sprintf("%s\n%d\n%s\n", a.TargetIP, a.TargetPort, normalizeRuntimeProtocol(a.Protocol))), 0644)
	}
}

func writeTunnelState(a action) {
	_ = os.MkdirAll(agentStateDir, 0755)
	port := strconv.Itoa(a.SourcePort)
	_ = os.WriteFile(agentStateDir+"/tunnel_"+port+".id", []byte(strconv.Itoa(a.TunnelID)), 0644)
	_ = os.WriteFile(agentStateDir+"/tunnel_"+port+".fwtype", []byte(a.ForwardType), 0644)
}

func writeRuleTunnelState(port string, tunnelID int) {
	if strings.TrimSpace(port) == "" {
		return
	}
	path := agentStateDir + "/port_" + port + ".tunnel"
	if tunnelID > 0 {
		_ = os.WriteFile(path, []byte(strconv.Itoa(tunnelID)), 0644)
		return
	}
	_ = os.Remove(path)
}

func writeRunningRuleState(r runningRule) {
	if r.RuleID <= 0 || r.SourcePort <= 0 {
		return
	}
	_ = os.MkdirAll(agentStateDir, 0755)
	port := strconv.Itoa(r.SourcePort)
	resetTrafficStateIfRuleChanged(port, r.RuleID)
	_ = os.WriteFile(agentStateDir+"/port_"+port+".rule", []byte(strconv.Itoa(r.RuleID)), 0644)
	_ = os.WriteFile(agentStateDir+"/port_"+port+".fwtype", []byte(r.ForwardType), 0644)
	writeRuleTunnelState(port, r.TunnelID)
	if r.TargetIP != "" && r.TargetPort > 0 {
		_ = os.WriteFile(agentStateDir+"/target_"+port+".info", []byte(fmt.Sprintf("%s\n%d\n%s\n", r.TargetIP, r.TargetPort, normalizeRuntimeProtocol(r.Protocol))), 0644)
	}
}

func runningRuleStateWriteProtected(r runningRule, protectedPorts map[string]bool) bool {
	if r.SourcePort <= 0 {
		return false
	}
	return protectedActionMatchesPort(protectedPorts, strconv.Itoa(r.SourcePort), r.Protocol)
}

func readRuleIDByPort(port string) int {
	b, err := os.ReadFile(agentStateDir + "/port_" + port + ".rule")
	if err != nil {
		return 0
	}
	id, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return id
}

func readForwardTypeByPort(port string) string {
	b, err := os.ReadFile(agentStateDir + "/port_" + port + ".fwtype")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func readRuleTunnelIDByPort(port string) int {
	b, err := os.ReadFile(agentStateDir + "/port_" + port + ".tunnel")
	if err != nil {
		return 0
	}
	id, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return id
}

func readTunnelIDByPort(port string) int {
	b, err := os.ReadFile(agentStateDir + "/tunnel_" + port + ".id")
	if err != nil {
		return 0
	}
	id, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return id
}

func readTunnelForwardTypeByPort(port string) string {
	b, err := os.ReadFile(agentStateDir + "/tunnel_" + port + ".fwtype")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func resetTrafficStateIfRuleChanged(port string, nextRuleID int) {
	if port == "" || nextRuleID <= 0 {
		return
	}
	currentRuleID := readRuleIDByPort(port)
	if currentRuleID > 0 && currentRuleID != nextRuleID {
		_ = os.Remove(agentStateDir + "/traffic_" + port + ".prev")
		invalidateTrafficPrev(port)
		logf("traffic baseline reset port=%s oldRule=%d newRule=%d", port, currentRuleID, nextRuleID)
	}
}

func syncRunningRuleState(rules []runningRule, protectedPorts map[string]bool) {
	wanted := map[string]bool{}
	wantedFailover := map[string]bool{}
	for _, r := range rules {
		if r.RuleID <= 0 || r.SourcePort <= 0 {
			continue
		}
		wanted[strconv.Itoa(r.SourcePort)] = true
		if r.Failover != nil && r.Failover.Enabled {
			wantedFailover[failoverID(r.RuleID, r.SourcePort)] = true
			port := strconv.Itoa(r.SourcePort)
			if protectedActionMatchesPort(protectedPorts, port, r.Protocol) {
				logVerbosef("failover reconcile deferred for pending action rule=%d port=%d protocol=%s", r.RuleID, r.SourcePort, normalizeRuntimeProtocol(r.Protocol))
			} else {
				startFailoverProxy(r.RuleID, r.SourcePort, *r.Failover, nil)
			}
		}
	}
	failoverMu.Lock()
	staleFailovers := make([]*failoverProxy, 0)
	for id, proxy := range failoverProxies {
		if !wantedFailover[id] {
			staleFailovers = append(staleFailovers, proxy)
		}
	}
	failoverMu.Unlock()
	for _, proxy := range staleFailovers {
		stopFailoverProxy(proxy.ruleID, proxy.sourcePort)
	}
	removedAnyStale := len(staleFailovers) > 0
	files, _ := os.ReadDir(agentStateDir)
	for _, f := range files {
		name := f.Name()
		if !strings.HasPrefix(name, "port_") || !strings.HasSuffix(name, ".rule") {
			continue
		}
		port := strings.TrimSuffix(strings.TrimPrefix(name, "port_"), ".rule")
		if !wanted[port] {
			localRuleID := readRuleIDByPort(port)
			if desired, ok := desiredRunningRuleForStatePort(localRuleID, atoi(port)); ok {
				logf("reconcile skip desired local rule port=%s rule=%d desiredTunnel=%d forwardType=%s", port, localRuleID, desired.TunnelID, desired.ForwardType)
				writeRunningRuleState(desired)
				continue
			}
			_, _, protocol, _ := readTargetInfo(port)
			if protectedActionMatchesPort(protectedPorts, port, protocol) {
				logVerbosef("reconcile skip pending action port=%s protocol=%s", port, normalizeRuntimeProtocol(protocol))
				continue
			}
			reconcileRemovePort(port)
			removedAnyStale = true
		}
	}
	if removedAnyStale {
		reconcileHostFirewallPortsIfChanged()
	}
}

func reconcileRemovePort(port string) {
	if port == "" {
		return
	}
	ruleID := readRuleIDByPort(port)
	forwardType := readForwardTypeByPort(port)
	portNum := atoi(port)
	logf("reconcile remove stale local rule port=%s rule=%d forwardType=%s", port, ruleID, forwardType)
	if ruleID > 0 {
		stopFailoverProxy(ruleID, portNum)
	}
	cleanupAllPortForwardBackends(ruleID, portNum, "both")
	reclaimOrphanedPortProcesses(portNum, "both", "reconcile-remove-port")
	removeStateByPort(port)
}

func iptablesAgentBinaries() []string {
	return []string{"iptables", "ip6tables"}
}

func iptablesAgentAddress(value string) string {
	text := strings.TrimSpace(value)
	text = strings.TrimPrefix(strings.TrimSuffix(text, "]"), "[")
	return text
}

func iptablesAgentBinaryForTarget(targetIP string) string {
	if strings.Contains(iptablesAgentAddress(targetIP), ":") {
		return "ip6tables"
	}
	return "iptables"
}

func iptablesAgentIsIPAddress(value string) bool {
	return net.ParseIP(iptablesAgentAddress(value)) != nil
}

func removeStateByPort(port string) {
	_ = os.Remove(agentStateDir + "/port_" + port + ".rule")
	_ = os.Remove(agentStateDir + "/port_" + port + ".fwtype")
	_ = os.Remove(agentStateDir + "/port_" + port + ".tunnel")
	_ = os.Remove(agentStateDir + "/target_" + port + ".info")
	_ = os.Remove(agentStateDir + "/traffic_" + port + ".prev")
	invalidateTrafficPrev(port)
	clearFreshProcessConnectionCounter(port, 0)
	removeTunnelStateByPort(port)
	forgetCountingChainState(port)
}

func removeTunnelStateByPort(port string) {
	_ = os.Remove(agentStateDir + "/tunnel_" + port + ".id")
	_ = os.Remove(agentStateDir + "/tunnel_" + port + ".fwtype")
}

func atoi(s string) int {
	v, _ := strconv.Atoi(strings.TrimSpace(s))
	return v
}

var nftProcessTrafficTable = "justforward_traffic"

type countingRuleMode string

const (
	countingRuleNone      countingRuleMode = "none"
	countingRuleKernel    countingRuleMode = "kernel"
	countingRuleProcess   countingRuleMode = "process"
	countingLayoutVersion                  = "v2"
)

func countingRuleModeForForwardType(forwardType string) countingRuleMode {
	normalized := strings.ToLower(strings.TrimSpace(forwardType))
	if normalized == "nftables" {
		return countingRuleNone
	}
	if normalized == "iptables" {
		return countingRuleKernel
	}
	return countingRuleProcess
}

func ensureNftProcessTrafficChains() bool {
	if _, ok := resolveNftExecutable(); !ok {
		return false
	}
	if _, err := nftExec("add", "table", "inet", nftProcessTrafficTable); err != nil {
		return false
	}
	_, _ = nftExec("add", "chain", "inet", nftProcessTrafficTable, "input", "{ type filter hook input priority mangle; policy accept; }")
	_, _ = nftExec("add", "chain", "inet", nftProcessTrafficTable, "output", "{ type filter hook output priority mangle; policy accept; }")
	return true
}

func nftProcessChainOutput(chain string) string {
	out, err := nftExec("list", "chain", "inet", nftProcessTrafficTable, chain)
	if err != nil {
		return ""
	}
	return string(out)
}

func nftProcessConnectionLayoutPresent(port int, protocol string) bool {
	if port <= 0 {
		return false
	}
	if _, ok := resolveNftExecutable(); !ok {
		return false
	}
	chainOut := nftProcessChainOutput("input")
	if chainOut == "" {
		return false
	}
	p := strconv.Itoa(port)
	marker := jfStatComment(p, "conn")
	for _, proto := range runtimeProtocols(protocol) {
		inMatch := proto + " dport " + p
		found := false
		for _, line := range strings.Split(chainOut, "\n") {
			if strings.Contains(line, marker) && strings.Contains(line, inMatch) &&
				strings.Contains(line, "ct state new") && strings.Contains(line, "ct status != confirmed") {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func installNftProcessCountingRules(port int, protocol string, skipExisting bool) bool {
	if port <= 0 || !ensureNftProcessTrafficChains() {
		return false
	}
	p := strconv.Itoa(port)
	inMarker := jfStatComment(p, "in")
	outMarker := jfStatComment(p, "out")
	connMarker := jfStatComment(p, "conn")
	var inputOut, outputOut string
	if skipExisting {
		inputOut = nftProcessChainOutput("input")
		outputOut = nftProcessChainOutput("output")
	}
	for _, proto := range runtimeProtocols(protocol) {
		inMatch := proto + " dport " + p
		outMatch := proto + " sport " + p
		if !skipExisting || !nftLinesMatchAll(inputOut, inMarker, inMatch) {
			if _, err := nftExec("add", "rule", "inet", nftProcessTrafficTable, "input", "meta", "l4proto", proto, proto, "dport", p, "counter", "comment", fmt.Sprintf("%q", inMarker)); err != nil {
				if _, err2 := nftExec("add", "rule", "inet", nftProcessTrafficTable, "input", "meta", "l4proto", proto, proto, "dport", p, "comment", fmt.Sprintf("%q", inMarker), "counter"); err2 != nil {
					return false
				}
			}
		}
		if !skipExisting || !nftLinesMatchAll(outputOut, outMarker, outMatch) {
			if _, err := nftExec("add", "rule", "inet", nftProcessTrafficTable, "output", "meta", "l4proto", proto, proto, "sport", p, "counter", "comment", fmt.Sprintf("%q", outMarker)); err != nil {
				if _, err2 := nftExec("add", "rule", "inet", nftProcessTrafficTable, "output", "meta", "l4proto", proto, proto, "sport", p, "comment", fmt.Sprintf("%q", outMarker), "counter"); err2 != nil {
					return false
				}
			}
		}
		if !skipExisting || !nftLinesMatchAll(inputOut, connMarker, inMatch, "ct state new", "ct status != confirmed") {
			if _, err := nftExec("add", "rule", "inet", nftProcessTrafficTable, "input", "meta", "l4proto", proto, proto, "dport", p, "ct", "state", "new", "ct", "status", "!=", "confirmed", "counter", "comment", fmt.Sprintf("%q", connMarker)); err != nil {
				return false
			}
		}
	}
	return true
}

func nftLinesMatchAll(content string, needles ...string) bool {
	for _, line := range strings.Split(content, "\n") {
		matched := true
		for _, n := range needles {
			if !strings.Contains(line, n) {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func iptablesProcessConnectionRuleArgs(port int, proto string) []string {
	p := strconv.Itoa(port)
	return []string{"-p", proto, "--dport", p, "-m", "conntrack", "--ctstate", "NEW", "!", "--ctstatus", "CONFIRMED", "-m", "comment", "--comment", jfStatComment(p, "conn")}
}

func iptablesProcessConnectionLayoutPresent(port int, protocol string) bool {
	if port <= 0 {
		return false
	}
	for _, ipv6 := range []bool{false, true} {
		binary, ok := resolveIptablesExecutable(ipv6)
		if !ok {
			continue
		}
		complete := true
		for _, proto := range runtimeProtocols(protocol) {
			args := append([]string{"-t", "mangle", "-C", "INPUT"}, iptablesProcessConnectionRuleArgs(port, proto)...)
			if _, err := iptablesExec(binary, args...); err != nil {
				complete = false
				break
			}
		}
		if complete {
			return true
		}
	}
	return false
}

func installIptablesProcessCountingRules(port int, protocol string) bool {
	if port <= 0 {
		return false
	}
	v4, ok := resolveIptablesExecutable(false)
	if !ok {
		return false
	}
	binaries := []string{v4}
	if v6, ok := resolveIptablesExecutable(true); ok {
		binaries = append(binaries, v6)
	}
	p := strconv.Itoa(port)
	inMarker := jfStatComment(p, "in")
	outMarker := jfStatComment(p, "out")
	for _, binary := range binaries {
		for _, proto := range runtimeProtocols(protocol) {
			if err := iptablesEnsureRule(binary, "mangle", "INPUT", []string{"-p", proto, "--dport", p, "-m", "comment", "--comment", inMarker}); err != nil {
				if binary == v4 {
					return false
				}
			}
			if err := iptablesEnsureRule(binary, "mangle", "OUTPUT", []string{"-p", proto, "--sport", p, "-m", "comment", "--comment", outMarker}); err != nil {
				if binary == v4 {
					return false
				}
			}
			if err := iptablesEnsureRule(binary, "mangle", "INPUT", iptablesProcessConnectionRuleArgs(port, proto)); err != nil {
				if binary == v4 {
					return false
				}
			}
		}
	}
	return true
}

func installIptablesKernelCountingRules(rule runningRule) bool {
	if rule.SourcePort <= 0 {
		return false
	}
	target := iptablesAgentAddress(rule.TargetIP)
	if !iptablesAgentIsIPAddress(target) || rule.TargetPort <= 0 {
		return false
	}
	binary, ok := resolveIptablesExecutable(strings.Contains(target, ":"))
	if !ok {
		return false
	}
	p := strconv.Itoa(rule.SourcePort)
	targetPort := strconv.Itoa(rule.TargetPort)
	inMarker := jfStatComment(p, "in")
	outMarker := jfStatComment(p, "out")
	for _, proto := range runtimeProtocols(rule.Protocol) {
		inArgs := []string{"-p", proto, "-m", "conntrack", "--ctorigdstport", p, "-d", target, "--dport", targetPort, "-m", "comment", "--comment", inMarker}
		outArgs := []string{"-p", proto, "-m", "conntrack", "--ctorigdstport", p, "-s", target, "--sport", targetPort, "-m", "comment", "--comment", outMarker}
		if err := iptablesEnsureRule(binary, "mangle", "FORWARD", inArgs); err != nil {
			return false
		}
		if err := iptablesEnsureRule(binary, "mangle", "FORWARD", outArgs); err != nil {
			return false
		}
	}
	return true
}

func ensureCountingChains(rule runningRule) bool {
	return ensureCountingChainsWithCleanup(rule, true)
}

func ensureCountingChainsWithCleanup(rule runningRule, cleanup bool) bool {
	if rule.SourcePort <= 0 {
		return true
	}
	p := strconv.Itoa(rule.SourcePort)
	mode := countingRuleModeForForwardType(rule.ForwardType)
	if mode != countingRuleNone && kernelTrafficUnavailable() {
		return false
	}
	if mode == countingRuleKernel {
		target := iptablesAgentAddress(rule.TargetIP)
		if !iptablesAgentIsIPAddress(target) || rule.TargetPort <= 0 {
			if shouldLogAgentReport("traffic-counting-unresolved:"+p, 5*time.Minute) {
				logf("traffic counting repair deferred port=%s target=%s:%d type=%s reason=target-unresolved", p, rule.TargetIP, rule.TargetPort, rule.ForwardType)
			}
			return false
		}
	}
	if !cleanup {
		return ensureCountingChainsNonDestructive(rule, mode)
	}

	removeCountingRulesNative(rule.SourcePort)
	installOK := false
	backend := string(mode)
	switch mode {
	case countingRuleNone:
		installOK = true
	case countingRuleKernel:
		backend = iptablesAgentBinaryForTarget(rule.TargetIP)
		installOK = installIptablesKernelCountingRules(rule)
	case countingRuleProcess:
		if _, nftOK := resolveNftExecutable(); nftOK && installNftProcessCountingRules(rule.SourcePort, rule.Protocol, false) {
			backend = "nft"
			installOK = true
		} else {
			removeCountingRulesNative(rule.SourcePort)
			backend = "iptables"
			installOK = installIptablesProcessCountingRules(rule.SourcePort, rule.Protocol)
		}
	}
	if installOK && cleanup && mode == countingRuleProcess {
		markFreshProcessConnectionCounter(rule.SourcePort, rule.RuleID)
	}
	if !installOK && shouldLogAgentReport("traffic-counting-repair:"+p, 5*time.Minute) {
		logf("traffic counting repair failed port=%s target=%s:%d protocol=%s type=%s mode=%s backend=%s", p, rule.TargetIP, rule.TargetPort, rule.Protocol, rule.ForwardType, mode, backend)
	}
	return installOK
}

// ensureCountingChainsNonDestructive repairs missing rules without flushing
// existing chains. This preserves counters when only the Agent process was
// restarted and the firewall layout is still present.
func ensureCountingChainsNonDestructive(rule runningRule, mode countingRuleMode) bool {
	if mode == countingRuleNone {
		return true
	}
	if mode == countingRuleKernel {
		return installIptablesKernelCountingRules(rule)
	}
	_, nftAvailable := resolveNftExecutable()
	nftConnectionLayoutPresent := nftAvailable && nftProcessConnectionLayoutPresent(rule.SourcePort, rule.Protocol)
	if nftAvailable && installNftProcessCountingRules(rule.SourcePort, rule.Protocol, true) {
		if nftConnectionLayoutPresent {
			clearFreshProcessConnectionCounter(strconv.Itoa(rule.SourcePort), rule.RuleID)
		} else {
			markFreshProcessConnectionCounter(rule.SourcePort, rule.RuleID)
		}
		return true
	}
	iptablesConnectionLayoutPresent := iptablesProcessConnectionLayoutPresent(rule.SourcePort, rule.Protocol)
	ok := installIptablesProcessCountingRules(rule.SourcePort, rule.Protocol)
	if ok {
		if iptablesConnectionLayoutPresent {
			clearFreshProcessConnectionCounter(strconv.Itoa(rule.SourcePort), rule.RuleID)
		} else {
			markFreshProcessConnectionCounter(rule.SourcePort, rule.RuleID)
		}
	}
	return ok
}

func ensureCountingChainsIfNeeded(r runningRule) {
	if r.SourcePort <= 0 {
		return
	}
	if countingRuleModeForForwardType(r.ForwardType) != countingRuleNone && kernelTrafficUnavailable() {
		if shouldLogAgentReport("traffic-counting-no-net-admin", 5*time.Minute) {
			logf("traffic kernel counting unavailable reason=CAP_NET_ADMIN-not-in-bounding-set; GOST/JustForward can use native traffic counters; other engines need host permissions")
		}
		return
	}
	signature := countingChainRuleSignature(r)
	key := strconv.Itoa(r.SourcePort)
	countingChainMu.Lock()
	lastSig := countingChainSignatures[key]
	lastChecked := countingChainCheckedAt[key]
	if (lastSig == signature && !lastChecked.IsZero()) || countingChainRepairPending[key] {
		countingChainMu.Unlock()
		return
	}
	countingChainSignatures[key] = signature
	if lastSig != signature {
		countingChainCheckedAt[key] = time.Time{}
	}
	countingChainRepairCleanup[key] = lastSig != signature
	countingChainRepairPending[key] = true
	countingChainMu.Unlock()
	countingChainRepairWorkersOnce.Do(startCountingChainRepairWorkers)
	select {
	case countingChainRepairQueue <- r:
	default:
		countingChainMu.Lock()
		delete(countingChainRepairPending, key)
		delete(countingChainRepairCleanup, key)
		countingChainCheckedAt[key] = time.Time{}
		countingChainMu.Unlock()
		if shouldLogAgentReport("traffic-counting-queue-full", agentReportLogInterval) {
			logf("traffic counting repair queue full pending=%d", len(countingChainRepairQueue))
		}
	}
}

func startCountingChainRepairWorkers() {
	go countingChainRepairWorker()
}

func countingChainRepairWorker() {
	for rule := range countingChainRepairQueue {
		if agentShuttingDown.Load() || agentSuperseded.Load() {
			return
		}
		for atomic.LoadInt64(&actionPendingCount) > 0 || time.Since(agentProcessStartedAt) < countingChainRepairInitialDelay {
			if agentShuttingDown.Load() || agentSuperseded.Load() {
				return
			}
			time.Sleep(250 * time.Millisecond)
		}
		if agentShuttingDown.Load() || agentSuperseded.Load() {
			return
		}
		cleanup := true
		key := strconv.Itoa(rule.SourcePort)
		countingChainMu.Lock()
		if value, exists := countingChainRepairCleanup[key]; exists {
			cleanup = value
		}
		countingChainMu.Unlock()
		ok := true
		current, exists := desiredRunningRuleForStatePort(rule.RuleID, rule.SourcePort)
		if exists && countingChainRuleSignature(current) == countingChainRuleSignature(rule) {
			ok = ensureCountingChainsWithCleanup(rule, cleanup)
		} else {
			ok = false
		}
		finishCountingChainRepair(rule, ok)
		time.Sleep(countingChainRepairPace)
	}
}

func countingChainRuleSignature(rule runningRule) string {
	forwardType := strings.ToLower(strings.TrimSpace(rule.ForwardType))
	prefix := fmt.Sprintf("%s|%d|%s|%s", countingLayoutVersion, rule.SourcePort, forwardType, normalizeRuntimeProtocol(rule.Protocol))
	if countingRuleModeForForwardType(forwardType) != countingRuleKernel {
		return prefix
	}
	return fmt.Sprintf("%s|%s|%d", prefix, strings.TrimSpace(rule.TargetIP), rule.TargetPort)
}

func removeState(port int) {
	removeStateByPort(strconv.Itoa(port))
}

type actionMessage struct {
	mu  sync.Mutex
	msg string
}

func newActionMessage() *actionMessage {
	return &actionMessage{}
}

func (m *actionMessage) set(format string, args ...any) {
	if m == nil {
		return
	}
	msg := fmt.Sprintf(format, args...)
	m.mu.Lock()
	m.msg = msg
	m.mu.Unlock()
	logf("%s", msg)
}

func (m *actionMessage) remember(format string, args ...any) {
	if m == nil {
		return
	}
	msg := fmt.Sprintf(format, args...)
	m.mu.Lock()
	m.msg = msg
	m.mu.Unlock()
}

func (m *actionMessage) get() string {
	if m == nil {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.msg
}

func listenPortBusy(proto string, port int) bool {
	if port <= 0 {
		return false
	}
	switch proto {
	case "udp":
		conn, err := net.ListenPacket("udp", ":"+strconv.Itoa(port))
		if err != nil {
			return true
		}
		_ = conn.Close()
		return false
	default:
		ln, err := net.Listen("tcp", ":"+strconv.Itoa(port))
		if err != nil {
			return true
		}
		_ = ln.Close()
		return false
	}
}

func runtimeProtocols(protocol string) []string {
	switch normalizeRuntimeProtocol(protocol) {
	case "udp":
		return []string{"udp"}
	case "both":
		return []string{"tcp", "udp"}
	default:
		return []string{"tcp"}
	}
}

func actionPortProtocolKey(port int, protocol string) string {
	if !validActionPort(port) {
		return ""
	}
	return fmt.Sprintf("%d:%s", port, normalizeRuntimeProtocol(protocol))
}

func runningRuleIDPortKey(ruleID int, port int) string {
	if ruleID <= 0 || !validActionPort(port) {
		return ""
	}
	return fmt.Sprintf("%d:%d", ruleID, port)
}

func protectedActionMatchesPort(protectedPorts map[string]bool, port string, protocol string) bool {
	if len(protectedPorts) == 0 || strings.TrimSpace(port) == "" {
		return false
	}
	if protectedPorts[port] {
		return true
	}
	portNumber := atoi(port)
	if portNumber <= 0 {
		return false
	}
	normalized := normalizeRuntimeProtocol(protocol)
	if protectedPorts[actionPortProtocolKey(portNumber, normalized)] || protectedPorts[actionPortProtocolKey(portNumber, "both")] {
		return true
	}
	if normalized == "both" {
		return protectedPorts[actionPortProtocolKey(portNumber, "tcp")] || protectedPorts[actionPortProtocolKey(portNumber, "udp")]
	}
	return false
}

func normalizeRuntimeProtocol(protocol string) string {
	value := strings.ToLower(strings.TrimSpace(protocol))
	compact := strings.NewReplacer(" ", "", "\t", "", "_", "", "+", "", "-", "", "/", "").Replace(value)
	switch {
	case value == "udp":
		return "udp"
	case value == "both" || compact == "tcpudp" || compact == "udptcp" || compact == "tcpandudp" || compact == "udpandtcp":
		return "both"
	default:
		return "tcp"
	}
}

func runtimeProtocolsOverlap(left string, right string) bool {
	leftProtocol := normalizeRuntimeProtocol(left)
	rightProtocol := normalizeRuntimeProtocol(right)
	return leftProtocol == "both" || rightProtocol == "both" || leftProtocol == rightProtocol
}
