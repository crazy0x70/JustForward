package main

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

func readLocalRuntimeReadiness() localRuntimeReadiness {
	readiness := localRuntimeReadiness{
		runtimePorts:               map[int]bool{},
		gostRuntimePorts:           map[int]bool{},
		tunnelRuntimePorts:         map[int]bool{},
		gostRuntimePortProtocols:   map[int]map[string]bool{},
		tunnelRuntimePortProtocols: map[int]map[string]bool{},
		gostRuntimeReady:           true,
		tunnelRuntimeReady:         true,
		sharedRuntimeReady:         true,
		serviceActiveCache:         map[string]bool{},
		kernelSnapshot:             newKernelForwardSnapshot(),
		listenSnapshot:             newRuntimeListenSnapshot(),
	}
	configs := []struct {
		path    string
		service string
		kind    string
	}{
		{runtimeConfigPath, runtimeServiceName, "gost"},
		{tunnelRuntimeConfigPath, tunnelRuntimeServiceName, "tunnel-gost"},
	}
	for _, cfg := range configs {
		listens, ok := readGostRuntimeServiceListens(cfg.path)
		hasWork := ok && len(listens) > 0
		if !ok {
			if _, statErr := os.Stat(cfg.path); statErr == nil && shouldLogAgentReport("runtime-config-unreadable:"+cfg.kind, agentReportLogInterval) {
				logf("runtime readiness config unreadable kind=%s service=%s path=%s", cfg.kind, cfg.service, cfg.path)
			}
		} else if len(listens) == 0 && shouldLogAgentReport("runtime-config-empty:"+cfg.kind, 5*time.Minute) {
			logf("runtime readiness config empty kind=%s service=%s path=%s", cfg.kind, cfg.service, cfg.path)
		}
		for _, listen := range listens {
			if port := addrPort(listen.Addr); port > 0 {
				readiness.runtimePorts[port] = true
				protocol := normalizeRuntimeProtocol(listen.Protocol)
				switch cfg.kind {
				case "tunnel-gost":
					readiness.tunnelRuntimePorts[port] = true
					addRuntimePortProtocol(readiness.tunnelRuntimePortProtocols, port, protocol)
				default:
					readiness.gostRuntimePorts[port] = true
					addRuntimePortProtocol(readiness.gostRuntimePortProtocols, port, protocol)
				}
			}
		}
		active := false
		if hasWork {
			active = managedServiceActive(cfg.service)
		}
		readiness.serviceActiveCache[cfg.service] = active
		if hasWork && !active {
			if shouldLogAgentReport("runtime-service-inactive:"+cfg.kind, agentReportLogInterval) {
				logf("runtime readiness service inactive kind=%s service=%s listeners=%d path=%s", cfg.kind, cfg.service, len(listens), cfg.path)
			}
			readiness.sharedRuntimeReady = false
			switch cfg.kind {
			case "tunnel-gost":
				readiness.tunnelRuntimeReady = false
			default:
				readiness.gostRuntimeReady = false
			}
		}
		readiness.serviceStates = append(readiness.serviceStates, localRuntimeServiceState{
			Name:    cfg.service,
			Active:  active,
			HasWork: hasWork,
		})
	}
	return readiness
}

// readLocalRuntimeReadinessCached 返回带 TTL 缓存的 readLocalRuntimeReadiness 结果。
// 相同 TTL 窗口内多次调用（SSE 唤醒风暴、primeDesiredRuntimeReadyCacheForActions）
// 只产生一次 ss/systemctl/config 读取。
// 调用 invalidateLocalRuntimeReadinessCache() 可提前失效（如 action 执行完毕后）。
func readLocalRuntimeReadinessCached() localRuntimeReadiness {
	localRuntimeReadinessCacheMu.Lock()
	defer localRuntimeReadinessCacheMu.Unlock()
	if !localRuntimeReadinessCacheInvalid &&
		localRuntimeReadinessCacheResult != nil &&
		time.Since(localRuntimeReadinessCachedAt) < localRuntimeReadinessCacheTTL {
		return *localRuntimeReadinessCacheResult
	}
	r := readLocalRuntimeReadiness()
	localRuntimeReadinessCacheResult = &r
	localRuntimeReadinessCachedAt = time.Now()
	localRuntimeReadinessCacheInvalid = false
	return r
}

func invalidateLocalRuntimeReadinessCache() {
	localRuntimeReadinessCacheMu.Lock()
	localRuntimeReadinessCacheInvalid = true
	localRuntimeReadinessCacheMu.Unlock()
	desiredRuntimeReadyMu.Lock()
	desiredGostRuntimeReadyCache = map[string]desiredRuntimeReadyCacheEntry{}
	desiredRuntimeReadyMu.Unlock()
	broadcastManagedRuntimeListenReady()
}

func (r *localRuntimeReadiness) managedServiceActiveCached(name string) bool {
	name = sanitizeServiceName(name)
	if name == "" {
		return false
	}
	if r.serviceActiveCache == nil {
		r.serviceActiveCache = map[string]bool{}
	}
	if active, ok := r.serviceActiveCache[name]; ok {
		return active
	}
	active := managedServiceActive(name)
	r.serviceActiveCache[name] = active
	return active
}

func addRuntimePortProtocol(ports map[int]map[string]bool, port int, protocol string) {
	if ports == nil || port <= 0 {
		return
	}
	protocol = normalizeRuntimeProtocol(protocol)
	if ports[port] == nil {
		ports[port] = map[string]bool{}
	}
	for _, proto := range runtimeProtocols(protocol) {
		ports[port][proto] = true
	}
}

func runtimePortProtocolConfigured(ports map[int]map[string]bool, port int, protocol string) bool {
	if ports == nil || port <= 0 {
		return false
	}
	configured := ports[port]
	if len(configured) == 0 {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if !configured[proto] && !configured["both"] {
			return false
		}
	}
	return true
}

func (r *localRuntimeReadiness) gostReadyForPort(port int, protocol string) bool {
	if r == nil || port <= 0 {
		return false
	}
	return r.gostMainReadyForPort(port, protocol) || r.gostTunnelReadyForPort(port, protocol)
}

func (r *localRuntimeReadiness) gostMainReadyForPort(port int, protocol string) bool {
	if r == nil || port <= 0 {
		return false
	}
	// runtimeServiceName ("justforward-runtime") is the actual binary; Linux ss(8)
	// truncates comm to 15 chars so it appears as "justforward-run" in ss output.
	// Keep "gost" for environments that still run the upstream gost binary directly.
	runtimeNeedles := []string{"gost", "justforward-run"}
	return r.gostRuntimeReady &&
		r.gostRuntimePorts[port] &&
		runtimePortProtocolConfigured(r.gostRuntimePortProtocols, port, protocol) &&
		runtimeListenPortReady(r.listenSnapshot, port, protocol, runtimeNeedles)
}

func (r *localRuntimeReadiness) gostTunnelReadyForPort(port int, protocol string) bool {
	if r == nil || port <= 0 {
		return false
	}
	runtimeNeedles := []string{"gost", "justforward-run"}
	return r.tunnelRuntimeReady &&
		r.tunnelRuntimePorts[port] &&
		runtimePortProtocolConfigured(r.tunnelRuntimePortProtocols, port, protocol) &&
		runtimeListenPortReady(r.listenSnapshot, port, protocol, runtimeNeedles)
}

// Prefer the runtime family that owns the action. Falling back only when the
// preferred config does not declare the port keeps rolling upgrades compatible,
// while preventing a stale duplicate in the other config from marking a healthy
// TLS listener as failed.
func (r *localRuntimeReadiness) gostReadyForPortInScope(port int, protocol string, scope string) bool {
	if r == nil || port <= 0 {
		return false
	}
	switch strings.TrimSpace(scope) {
	case desiredGostTunnelRuntimeScope:
		if r.tunnelRuntimePorts[port] {
			return r.gostTunnelReadyForPort(port, protocol)
		}
		return r.gostMainReadyForPort(port, protocol)
	default:
		if r.gostRuntimePorts[port] {
			return r.gostMainReadyForPort(port, protocol)
		}
		return r.gostTunnelReadyForPort(port, protocol)
	}
}

func addrPort(addr string) int {
	text := strings.TrimSpace(addr)
	if text == "" {
		return 0
	}
	if idx := strings.LastIndex(text, "://"); idx >= 0 {
		text = text[idx+3:]
	}
	_, rawPort, err := net.SplitHostPort(text)
	if err != nil {
		idx := strings.LastIndex(text, ":")
		if idx < 0 || idx >= len(text)-1 {
			return 0
		}
		rawPort = text[idx+1:]
	}
	port, err := strconv.Atoi(strings.Trim(strings.TrimSpace(rawPort), "[]"))
	if err != nil || port <= 0 || port > 65535 {
		return 0
	}
	return port
}

func localRuleManagedServiceGroups(forwardType string, port int, protocol string) [][]string {
	if port <= 0 {
		return nil
	}
	portText := strconv.Itoa(port)
	normalizedProtocol := normalizeRuntimeProtocol(protocol)
	switch strings.TrimSpace(forwardType) {
	case "realm":
		alternatives := []string{"justforward-realm-" + normalizedProtocol + "-" + portText}
		if normalizedProtocol != "udp" {
			alternatives = append(alternatives, "justforward-realm-"+portText)
		}
		return [][]string{alternatives}
	case "socat":
		if normalizedProtocol == "both" {
			return [][]string{
				{"justforward-socat-tcp-" + portText},
				{"justforward-socat-udp-" + portText},
			}
		}
		alternatives := []string{"justforward-socat-" + normalizedProtocol + "-" + portText}
		if normalizedProtocol != "udp" {
			alternatives = append(alternatives, "justforward-socat-"+portText)
		}
		return [][]string{alternatives}
	default:
		return nil
	}
}

func managedServiceGroupsActiveCached(readiness *localRuntimeReadiness, groups [][]string) bool {
	if readiness == nil || len(groups) == 0 {
		return false
	}
	for _, alternatives := range groups {
		active := false
		for _, name := range alternatives {
			if readiness.managedServiceActiveCached(name) {
				active = true
				break
			}
		}
		if !active {
			return false
		}
	}
	return true
}

func managedRuleListenProcessNeedles(forwardType string) []string {
	switch strings.TrimSpace(forwardType) {
	case "realm":
		return []string{"realm"}
	case "socat":
		return []string{"socat"}
	default:
		return nil
	}
}

func managedRuleServiceListenReady(forwardType string, port int, protocol string, readiness *localRuntimeReadiness) bool {
	groups := localRuleManagedServiceGroups(forwardType, port, protocol)
	if !managedServiceGroupsActiveCached(readiness, groups) {
		return false
	}
	return runtimeListenPortReady(readiness.listenSnapshot, port, protocol, managedRuleListenProcessNeedles(forwardType))
}

func localRuleStateReady(state localRuleState, readiness *localRuntimeReadiness) bool {
	port := atoi(state.Port)
	if port <= 0 || readiness == nil {
		return false
	}
	forwardType := strings.TrimSpace(state.ForwardType)
	switch forwardType {
	case "guard":
		return protocolGuardRuleStateReady(state, readiness)
	case "realm", "socat":
		return managedRuleServiceListenReady(forwardType, port, state.Protocol, readiness)
	case "iptables":
		return readiness.kernelSnapshot != nil && readiness.kernelSnapshot.localRuleStateReady(state)
	case "nftables":
		return readiness.kernelSnapshot != nil && readiness.kernelSnapshot.localRuleStateReady(state)
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return readiness.gostReadyForPortInScope(
			port,
			gostRuntimeListenProtocol(forwardType, state.Protocol),
			desiredGostRuntimeScope(forwardType),
		)
	default:
		return true
	}
}

func localTunnelStateReady(tunnelID int, port int, forwardType string, readiness *localRuntimeReadiness) bool {
	if tunnelID <= 0 || port <= 0 || readiness == nil {
		return false
	}
	switch strings.TrimSpace(forwardType) {
	case "gost-tunnel":
		return readiness.gostReadyForPortInScope(port, "tcp", desiredGostTunnelRuntimeScope)
	default:
		return true
	}
}

type kernelForwardSnapshot struct {
	nftLoaded                  bool
	nftTable                   string
	nftRulesetLoaded           bool
	nftRuleset                 string
	iptablesLoaded             map[string]bool
	iptablesNatRule            map[string]string
	iptablesFilterLoaded       map[string]bool
	iptablesFilterForward      map[string]string
	iptablesMangleLoaded       bool
	iptablesJustForwardMarkers map[int]bool
}

func newKernelForwardSnapshot() *kernelForwardSnapshot {
	return &kernelForwardSnapshot{
		iptablesLoaded:             map[string]bool{},
		iptablesNatRule:            map[string]string{},
		iptablesFilterLoaded:       map[string]bool{},
		iptablesFilterForward:      map[string]string{},
		iptablesJustForwardMarkers: map[int]bool{},
	}
}

func actionRequiresKernelForwardConsistency(a action) bool {
	if a.SourcePort <= 0 || strings.TrimSpace(a.StatusType) == "runtime" || strings.TrimSpace(a.StatusType) == "tunnel" {
		return false
	}
	switch strings.TrimSpace(a.ForwardType) {
	case "iptables", "nftables":
		return true
	default:
		return false
	}
}

func (s *kernelForwardSnapshot) desiredActionConsistent(a action) bool {
	if !actionRequiresKernelForwardConsistency(a) {
		return true
	}
	switch strings.TrimSpace(a.Op) {
	case "apply":
		return s.actionApplyReady(a)
	case "remove":
		return s.actionRemoveDone(a)
	default:
		return true
	}
}

func (s *kernelForwardSnapshot) actionApplyReady(a action) bool {
	return s.kernelRuleApplyPresent(a.ForwardType, a.RuleID, a.SourcePort, a.TargetIP, a.TargetPort, a.Protocol)
}

func accessLimitActionSerialKeys(a action) []string {
	seen := map[string]bool{}
	keys := make([]string, 0)
	addKey := func(k string) {
		if k != "" && !seen[k] {
			seen[k] = true
			keys = append(keys, k)
		}
	}
	if a.PortAccessLimits != nil {
		addKey("access-limit:port")
	}
	if a.IPAccessLimits != nil {
		addKey("access-limit:ip")
	}
	if a.ConnectionLimits != nil {
		addKey("access-limit:conn")
	}
	return keys
}

func scheduleAccessLimitMaintenance(actions []action, completed []<-chan struct{}) {
	// Structured access limits (PortAccessLimits, IPAccessLimits, ConnectionLimits)
	// are applied natively via direct nft/iptables/ipset commands on action apply.
}

func (s *kernelForwardSnapshot) actionRemoveDone(a action) bool {
	return !s.kernelRuleResiduePresent(a.ForwardType, a.RuleID, a.SourcePort, a.Protocol)
}

func (s *kernelForwardSnapshot) localRuleStateReady(state localRuleState) bool {
	return s.kernelRuleApplyPresent(state.ForwardType, state.RuleID, atoi(state.Port), state.TargetIP, state.TargetPort, state.Protocol)
}

func readLocalRuntimeRuleStates() []localRuleState {
	states := readLocalRuleStates()
	return appendKernelForwardResidueStates(states)
}

type kernelForwardResidueState struct {
	state localRuleState
	tcp   bool
	udp   bool
}

func appendKernelForwardResidueStates(states []localRuleState) []localRuleState {
	existingPorts := map[string]bool{}
	for _, state := range states {
		if strings.TrimSpace(state.Port) != "" {
			existingPorts[state.Port] = true
		}
	}
	residue := newKernelForwardSnapshot().localResidueStates(existingPorts)
	if len(residue) == 0 {
		return states
	}
	return append(states, residue...)
}

func (s *kernelForwardSnapshot) localResidueStates(existingPorts map[string]bool) []localRuleState {
	byPort := map[string]*kernelForwardResidueState{}
	add := func(forwardType string, ruleID int, port int, proto string, targetIP string, targetPort int) {
		if port <= 0 {
			return
		}
		portText := strconv.Itoa(port)
		if existingPorts != nil && existingPorts[portText] {
			return
		}
		item := byPort[portText]
		if item == nil {
			item = &kernelForwardResidueState{
				state: localRuleState{
					Port:        portText,
					RuleID:      ruleID,
					ForwardType: forwardType,
					TargetIP:    targetIP,
					TargetPort:  targetPort,
				},
			}
			byPort[portText] = item
		}
		if item.state.RuleID <= 0 && ruleID > 0 {
			item.state.RuleID = ruleID
		}
		if item.state.TargetIP == "" && targetIP != "" {
			item.state.TargetIP = targetIP
		}
		if item.state.TargetPort <= 0 && targetPort > 0 {
			item.state.TargetPort = targetPort
		}
		switch proto {
		case "udp":
			item.udp = true
		default:
			item.tcp = true
		}
	}
	for _, rawLine := range strings.Split(s.nftTableText(), "\n") {
		line := kernelNormalizeLine(rawLine)
		if line == "" || !strings.Contains(line, "dnat") {
			continue
		}
		proto, port, ok := kernelLineDport(line)
		if !ok {
			continue
		}
		ruleID := kernelLineRuleID(line)
		targetIP, targetPort, _ := kernelLineDnatTarget(line)
		add("nftables", ruleID, port, proto, targetIP, targetPort)
	}
	for _, binary := range iptablesAgentBinaries() {
		for _, rawLine := range strings.Split(s.iptablesNatPreroutingText(binary), "\n") {
			line := kernelNormalizeLine(rawLine)
			if line == "" || !strings.Contains(line, "-j DNAT") || !lineBelongsToCurrentInstanceIptables(line) {
				continue
			}
			proto, port, ok := kernelLineDport(line)
			if !ok || !s.iptablesJustForwardMarkerSeenForPort(port) {
				continue
			}
			targetIP, targetPort, _ := kernelLineDnatTarget(line)
			add("iptables", 0, port, proto, targetIP, targetPort)
		}
	}
	if len(byPort) == 0 {
		return nil
	}
	ports := make([]string, 0, len(byPort))
	for port := range byPort {
		ports = append(ports, port)
	}
	sort.Slice(ports, func(i, j int) bool { return atoi(ports[i]) < atoi(ports[j]) })
	out := make([]localRuleState, 0, len(ports))
	for _, port := range ports {
		item := byPort[port]
		if item.tcp && item.udp {
			item.state.Protocol = "both"
		} else if item.udp {
			item.state.Protocol = "udp"
		} else {
			item.state.Protocol = "tcp"
		}
		out = append(out, item.state)
	}
	return out
}

func (s *kernelForwardSnapshot) kernelRuleApplyPresent(forwardType string, ruleID int, sourcePort int, targetIP string, targetPort int, protocol string) bool {
	if sourcePort <= 0 {
		return false
	}
	switch strings.TrimSpace(forwardType) {
	case "nftables":
		return s.nftForwardRulePresent(ruleID, sourcePort, targetIP, targetPort, protocol)
	case "iptables":
		return s.iptablesForwardRulePresent(ruleID, sourcePort, targetIP, targetPort, protocol)
	default:
		return true
	}
}

func (s *kernelForwardSnapshot) kernelRuleResiduePresent(forwardType string, ruleID int, sourcePort int, protocol string) bool {
	if sourcePort <= 0 {
		return false
	}
	switch strings.TrimSpace(forwardType) {
	case "nftables":
		return s.nftForwardRuleResiduePresent(ruleID, sourcePort, protocol)
	case "iptables":
		return s.iptablesForwardRuleResiduePresent(sourcePort, protocol)
	default:
		return false
	}
}

func (s *kernelForwardSnapshot) nftTableText() string {
	if s == nil {
		return ""
	}
	if s.nftLoaded {
		return s.nftTable
	}
	s.nftLoaded = true
	nftBin, ok := resolveNftExecutable()
	if !ok {
		return ""
	}
	raw, err := commandOutputWithTimeout(5*time.Second, nftBin, "-a", "list", "table", "inet", nftForwardTableName)
	if err != nil {
		return ""
	}
	s.nftTable = string(raw)
	return s.nftTable
}

func (s *kernelForwardSnapshot) iptablesNatPreroutingText(binary string) string {
	if s == nil || strings.TrimSpace(binary) == "" {
		return ""
	}
	if s.iptablesLoaded == nil {
		s.iptablesLoaded = map[string]bool{}
	}
	if s.iptablesNatRule == nil {
		s.iptablesNatRule = map[string]string{}
	}
	if s.iptablesLoaded[binary] {
		return s.iptablesNatRule[binary]
	}
	s.iptablesLoaded[binary] = true
	resolved, ok := resolveIptablesExecutable(binary == "ip6tables")
	if !ok {
		return ""
	}
	raw, err := commandOutputWithTimeout(5*time.Second, resolved, "-w", "5", "-t", "nat", "-S", "PREROUTING")
	if err != nil {
		return ""
	}
	s.iptablesNatRule[binary] = string(raw)
	return s.iptablesNatRule[binary]
}

func (s *kernelForwardSnapshot) nftRulesetText() string {
	if s == nil {
		return ""
	}
	if s.nftRulesetLoaded {
		return s.nftRuleset
	}
	s.nftRulesetLoaded = true
	nftBin, ok := resolveNftExecutable()
	if !ok {
		return ""
	}
	raw, err := commandOutputWithTimeout(5*time.Second, nftBin, "-a", "list", "ruleset")
	if err != nil {
		return ""
	}
	s.nftRuleset = string(raw)
	return s.nftRuleset
}

func (s *kernelForwardSnapshot) iptablesFilterForwardText(binary string) string {
	if s == nil || strings.TrimSpace(binary) == "" {
		return ""
	}
	if s.iptablesFilterLoaded == nil {
		s.iptablesFilterLoaded = map[string]bool{}
	}
	if s.iptablesFilterForward == nil {
		s.iptablesFilterForward = map[string]string{}
	}
	if s.iptablesFilterLoaded[binary] {
		return s.iptablesFilterForward[binary]
	}
	s.iptablesFilterLoaded[binary] = true
	resolved, ok := resolveIptablesExecutable(binary == "ip6tables")
	if !ok {
		return ""
	}
	raw, err := commandOutputWithTimeout(5*time.Second, resolved, "-w", "5", "-t", "filter", "-S", "FORWARD")
	if err != nil {
		return ""
	}
	s.iptablesFilterForward[binary] = string(raw)
	return s.iptablesFilterForward[binary]
}

func (s *kernelForwardSnapshot) nftForwardRulePresent(ruleID int, sourcePort int, targetIP string, targetPort int, protocol string) bool {
	text := s.nftTableText()
	if text == "" {
		return false
	}
	if !strings.Contains(text, "jf-dnat-masquerade") {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if !nftDnatLinePresent(text, ruleID, proto, sourcePort, targetIP, targetPort) {
			return false
		}
	}
	if ruleID > 0 {
		inComment := jfRuleComment(ruleID) + "-in"
		outComment := jfRuleComment(ruleID) + "-out"
		if !strings.Contains(text, inComment) || !strings.Contains(text, outComment) {
			return false
		}
		target := kernelCleanAddress(targetIP)
		iptBinary := iptablesAgentBinaryForTarget(target)
		fwdText := s.iptablesFilterForwardText(iptBinary)
		iptHandled := false
		if iptablesFilterForwardIsRestrictive(fwdText) {
			if !lineHasJustForwardRuleMarker(fwdText, ruleID) {
				return false
			}
			iptHandled = true
		}
		targetFamily := "ip"
		if isIPv6Host(target) {
			targetFamily = "ip6"
		}
		if ruleset := s.nftRulesetText(); ruleset != "" {
			for _, ext := range findRestrictiveExternalNftForwardChains(ruleset, targetFamily, iptHandled) {
				if !strings.Contains(ext.Body, inComment) || !strings.Contains(ext.Body, outComment) {
					return false
				}
			}
		}
	}
	return true
}

func (s *kernelForwardSnapshot) nftForwardRuleResiduePresent(ruleID int, sourcePort int, protocol string) bool {
	text := s.nftTableText()
	if text == "" {
		return false
	}
	for _, rawLine := range strings.Split(text, "\n") {
		line := kernelNormalizeLine(rawLine)
		if line == "" {
			continue
		}
		if ruleID > 0 && lineHasJustForwardRuleMarker(line, ruleID) {
			return true
		}
		if strings.Contains(line, "dnat") {
			for _, proto := range runtimeProtocols(protocol) {
				if kernelLineHasProtoDport(line, proto, sourcePort) {
					return true
				}
			}
		}
	}
	return false
}

func nftDnatLinePresent(text string, ruleID int, proto string, sourcePort int, targetIP string, targetPort int) bool {
	for _, rawLine := range strings.Split(text, "\n") {
		line := kernelNormalizeLine(rawLine)
		if line == "" || !strings.Contains(line, "dnat") || !kernelLineHasProtoDport(line, proto, sourcePort) {
			continue
		}
		if !kernelLineDnatTargetMatches(line, targetIP, targetPort) {
			continue
		}
		return true
	}
	return false
}

func (s *kernelForwardSnapshot) iptablesForwardRulePresent(ruleID int, sourcePort int, targetIP string, targetPort int, protocol string) bool {
	target := kernelCleanAddress(targetIP)
	iptBinary := iptablesAgentBinaryForTarget(target)
	for _, proto := range runtimeProtocols(protocol) {
		if !iptablesDnatLinePresent(s.iptablesNatPreroutingText(iptBinary), proto, sourcePort, target, targetPort) {
			return false
		}
	}
	if ruleID > 0 {
		fwdText := s.iptablesFilterForwardText(iptBinary)
		if iptablesFilterForwardIsRestrictive(fwdText) && !lineHasJustForwardRuleMarker(fwdText, ruleID) {
			return false
		}
		targetFamily := "ip"
		if isIPv6Host(target) {
			targetFamily = "ip6"
		}
		if ruleset := s.nftRulesetText(); ruleset != "" {
			inComment := jfRuleComment(ruleID) + "-in"
			outComment := jfRuleComment(ruleID) + "-out"
			for _, ext := range findRestrictiveExternalNftForwardChains(ruleset, targetFamily, true) {
				if !strings.Contains(ext.Body, inComment) || !strings.Contains(ext.Body, outComment) {
					return false
				}
			}
		}
	}
	return true
}

func (s *kernelForwardSnapshot) iptablesForwardRuleResiduePresent(sourcePort int, protocol string) bool {
	for _, binary := range iptablesAgentBinaries() {
		text := s.iptablesNatPreroutingText(binary)
		for _, rawLine := range strings.Split(text, "\n") {
			line := kernelNormalizeLine(rawLine)
			if line == "" || !strings.Contains(line, "-j DNAT") || !lineBelongsToCurrentInstanceIptables(line) {
				continue
			}
			for _, proto := range runtimeProtocols(protocol) {
				if kernelLineHasProtoDport(line, proto, sourcePort) {
					return true
				}
			}
		}
	}
	return false
}

func iptablesDnatLinePresent(text string, proto string, sourcePort int, targetIP string, targetPort int) bool {
	for _, rawLine := range strings.Split(text, "\n") {
		line := kernelNormalizeLine(rawLine)
		if line == "" || !strings.Contains(line, "-j DNAT") || !lineBelongsToCurrentInstanceIptables(line) || !kernelLineHasProtoDport(line, proto, sourcePort) {
			continue
		}
		if kernelLineDnatTargetMatches(line, targetIP, targetPort) {
			return true
		}
	}
	return false
}

func kernelNormalizeLine(line string) string {
	return strings.Join(strings.Fields(line), " ")
}

func kernelCleanAddress(value string) string {
	return strings.ToLower(strings.Trim(strings.TrimSpace(value), "[]"))
}

func kernelLineHasProtoDport(line string, proto string, port int) bool {
	if port <= 0 {
		return false
	}
	lineProto, linePort, ok := kernelLineDport(line)
	return ok && lineProto == strings.TrimSpace(proto) && linePort == port
}

func kernelLineDnatTargetMatches(line string, targetIP string, targetPort int) bool {
	target := kernelCleanAddress(targetIP)
	if target == "" || targetPort <= 0 || net.ParseIP(target) == nil {
		return true
	}
	lineTarget, linePort, ok := kernelLineDnatTarget(strings.ToLower(line))
	if ok == false {
		return false
	}
	return kernelCleanAddress(lineTarget) == target && linePort == targetPort
}

func kernelLineDport(line string) (string, int, bool) {
	for _, proto := range []string{"tcp", "udp"} {
		prefixes := []string{"--dport ", proto + " dport "}
		if !strings.Contains(line, "-p "+proto+" ") && !strings.Contains(line, "meta l4proto "+proto) && !strings.Contains(line, proto+" dport ") {
			continue
		}
		for _, prefix := range prefixes {
			idx := strings.Index(line, prefix)
			if idx < 0 {
				continue
			}
			rest := strings.TrimSpace(line[idx+len(prefix):])
			if rest == "" {
				continue
			}
			fields := strings.Fields(rest)
			if len(fields) == 0 {
				continue
			}
			portText := strings.Trim(fields[0], "[];,")
			port, err := strconv.Atoi(portText)
			if err == nil && port > 0 && port <= 65535 {
				return proto, port, true
			}
		}
	}
	return "", 0, false
}

func kernelLineRuleID(line string) int {
	match := jfRuleIDRegex().FindStringSubmatch(line)
	if len(match) < 2 {
		return 0
	}
	id, _ := strconv.Atoi(match[1])
	return id
}

func kernelLineDnatTarget(line string) (string, int, bool) {
	tail := line
	if idx := strings.Index(tail, "--to-destination "); idx >= 0 {
		tail = tail[idx+len("--to-destination "):]
	} else if idx := strings.Index(tail, " to "); idx >= 0 {
		tail = tail[idx+len(" to "):]
	} else {
		return "", 0, false
	}
	fields := strings.Fields(tail)
	if len(fields) == 0 {
		return "", 0, false
	}
	token := strings.Trim(fields[0], "\"'`;")
	if strings.HasPrefix(token, "[") {
		if end := strings.Index(token, "]"); end > 0 && len(token) > end+2 && token[end+1] == ':' {
			port, err := strconv.Atoi(strings.Trim(token[end+2:], "[];,"))
			if err == nil && port > 0 {
				return strings.Trim(token[1:end], "[]"), port, true
			}
		}
	}
	idx := strings.LastIndex(token, ":")
	if idx <= 0 || idx >= len(token)-1 {
		return strings.Trim(token, "[]"), 0, false
	}
	port, err := strconv.Atoi(strings.Trim(token[idx+1:], "[];,"))
	if err != nil || port <= 0 {
		return strings.Trim(token, "[]"), 0, false
	}
	return strings.Trim(token[:idx], "[]"), port, true
}

func (s *kernelForwardSnapshot) iptablesJustForwardMarkerSeenForPort(port int) bool {
	if s == nil || port <= 0 {
		return false
	}
	if !s.iptablesMangleLoaded {
		s.iptablesMangleLoaded = true
		markerPattern := jfStatPortPrefixRegex()
		for _, binary := range iptablesAgentBinaries() {
			resolved, ok := resolveIptablesExecutable(binary == "ip6tables")
			if !ok {
				continue
			}
			raw, err := commandOutputWithTimeout(5*time.Second, resolved, "-w", "5", "-t", "mangle", "-S")
			if err != nil {
				continue
			}
			for _, match := range markerPattern.FindAllStringSubmatch(string(raw), -1) {
				if len(match) < 2 {
					continue
				}
				markerPort, err := strconv.Atoi(match[1])
				if err == nil && markerPort > 0 {
					s.iptablesJustForwardMarkers[markerPort] = true
				}
			}
		}
	}
	return s.iptablesJustForwardMarkers[port]
}

func readLocalRuntimeStatePayload() localRuntimeStatePayload {
	readiness := readLocalRuntimeReadinessCached()
	ruleStates := readLocalRuntimeRuleStates()
	ruleStates = mergeDesiredDisjointRuleStates(ruleStates, desiredRunningRuleStatesSnapshot())
	rules := make([]localRuntimeRuleState, 0, len(ruleStates))
	for _, state := range ruleStates {
		port := atoi(state.Port)
		if port <= 0 {
			continue
		}
		rules = append(rules, localRuntimeRuleState{
			Port:        port,
			RuleID:      state.RuleID,
			TunnelID:    state.TunnelID,
			ForwardType: strings.TrimSpace(state.ForwardType),
			TargetIP:    strings.TrimSpace(state.TargetIP),
			TargetPort:  state.TargetPort,
			Protocol:    strings.TrimSpace(state.Protocol),
			Ready:       localRuleStateReady(state, &readiness),
		})
	}
	tunnels := []localRuntimeTunnelState{}
	files, err := os.ReadDir(agentStateDir)
	if err == nil {
		for _, f := range files {
			name := f.Name()
			if !strings.HasPrefix(name, "tunnel_") || !strings.HasSuffix(name, ".id") {
				continue
			}
			port := strings.TrimSuffix(strings.TrimPrefix(name, "tunnel_"), ".id")
			portValue := atoi(port)
			if portValue <= 0 {
				continue
			}
			tunnelID := readTunnelIDByPort(port)
			if tunnelID <= 0 {
				continue
			}
			forwardType := strings.TrimSpace(readTunnelForwardTypeByPort(port))
			tunnels = append(tunnels, localRuntimeTunnelState{
				Port:        portValue,
				TunnelID:    tunnelID,
				ForwardType: forwardType,
				Ready:       localTunnelStateReady(tunnelID, portValue, forwardType, &readiness),
			})
		}
	}
	sort.Slice(rules, func(i, j int) bool {
		if rules[i].Port == rules[j].Port {
			return rules[i].RuleID < rules[j].RuleID
		}
		return rules[i].Port < rules[j].Port
	})
	sort.Slice(tunnels, func(i, j int) bool {
		if tunnels[i].Port == tunnels[j].Port {
			return tunnels[i].TunnelID < tunnels[j].TunnelID
		}
		return tunnels[i].Port < tunnels[j].Port
	})
	return localRuntimeStatePayload{Rules: rules, Tunnels: tunnels, Services: readiness.serviceStates}
}

func mergeDesiredDisjointRuleStates(ruleStates []localRuleState, desiredStates []localRuleState) []localRuleState {
	seenRuleStates := map[string]bool{}
	reportedProtocolsByPort := map[string][]string{}
	for _, state := range ruleStates {
		key := fmt.Sprintf("%d:%s:%s", state.RuleID, state.Port, normalizeRuntimeProtocol(state.Protocol))
		seenRuleStates[key] = true
		reportedProtocolsByPort[state.Port] = append(reportedProtocolsByPort[state.Port], state.Protocol)
	}
	// The legacy on-disk marker is keyed only by port. Merge the desired rule
	// snapshot only when another disjoint protocol is already recorded on that
	// port, so a completely missing listener cannot be mistaken for desired state.
	for _, state := range desiredStates {
		key := fmt.Sprintf("%d:%s:%s", state.RuleID, state.Port, normalizeRuntimeProtocol(state.Protocol))
		if seenRuleStates[key] {
			continue
		}
		hasDisjointReportedProtocol := false
		for _, reportedProtocol := range reportedProtocolsByPort[state.Port] {
			if !runtimeProtocolsOverlap(reportedProtocol, state.Protocol) {
				hasDisjointReportedProtocol = true
				break
			}
		}
		if !hasDisjointReportedProtocol {
			continue
		}
		seenRuleStates[key] = true
		ruleStates = append(ruleStates, state)
	}
	return ruleStates
}

func localRuntimeStateSignature(state localRuntimeStatePayload) string {
	raw, err := json.Marshal(state)
	if err != nil {
		return ""
	}
	h := fnv.New64a()
	_, _ = h.Write(raw)
	return strconv.FormatUint(h.Sum64(), 16)
}

func localRuntimeStateForHeartbeat() (string, *localRuntimeStatePayload) {
	state := readLocalRuntimeStatePayload()
	signature := localRuntimeStateSignature(state)
	localRuntimeStateMu.Lock()
	sendFull := forceSendLocalRuntimeState || signature != lastLocalRuntimeStateSignature
	if sendFull {
		lastLocalRuntimeStateSignature = signature
		forceSendLocalRuntimeState = false
	}
	localRuntimeStateMu.Unlock()
	if sendFull {
		return signature, &state
	}
	return signature, nil
}

func requestLocalRuntimeStateUpload() {
	localRuntimeStateMu.Lock()
	forceSendLocalRuntimeState = true
	localRuntimeStateMu.Unlock()
	// 运行时状态有变化，丢弃 readiness 缓存以便下次心跳重新采集。
	invalidateLocalRuntimeReadinessCache()
}

func handleAction(cfg Config, a action) bool {
	return handleActionWithRuntimeGate(cfg, a, nil)
}

func handleActionWithRuntimeGate(cfg Config, a action, releaseRuntimeGate func()) bool {
	return handleActionWithRuntimeSnapshot(cfg, a, releaseRuntimeGate, nil)
}

func handleActionWithRuntimeSnapshot(cfg Config, a action, releaseRuntimeGate func(), previousRuntime *localActionRuntimeSnapshot) bool {
	return handleActionJobWithRuntimeSnapshot(cfg, a, releaseRuntimeGate, previousRuntime, nil)
}

func handleActionJobWithRuntimeSnapshot(cfg Config, a action, releaseRuntimeGate func(), previousRuntime *localActionRuntimeSnapshot, jobResult *actionJobResult) bool {
	if agentSuperseded.Load() {
		return false
	}
	ok := true
	actionMessage := &actionMessage{}
	skippedStaleRemove := false
	if strings.TrimSpace(a.StatusType) == "runtime" {
		var managedConfigTx *managedConfigTransaction
		if shouldSkipRuntimeAction(a) {
			return true
		}
		if a.ForwardType == "ip-access-limit-sync" {
			err := configureIPAccessLimits(a.IPAccessLimits, false)
			ok = err == nil
			rememberRuntimeActionResult(a, ok)
			if err != nil {
				actionMessage.set("IP限制未生效: %v", err)
				if shouldLogAgentReport("ip-access-limit-sync", agentReportLogInterval) {
					logf("%s", actionMessage.get())
				}
			} else {
				actionMessage.set("IP限制已同步 users=%d; different source IPs share entry-host quota; probation=5s bidirectionalBytes>=512", len(a.IPAccessLimits))
			}
			if a.ReportStatus != nil && *a.ReportStatus {
				reportActionStatus(cfg, a, ok, actionMessage.get())
			}
			return ok
		}
		if a.ForwardType == "connection-limit-sync" {
			err := syncConnectionLimits(a.ConnectionLimits, false)
			ok = err == nil
			rememberRuntimeActionResult(a, ok)
			if err != nil {
				actionMessage.set("%v", err)
				if shouldLogAgentReport("connection-limit-sync", agentReportLogInterval) {
					logf("%v", err)
				}
			} else {
				actionMessage.set("连接数限制已同步 users=%d; TCP/UDP IPv4/IPv6 share entry-host user quota", len(a.ConnectionLimits))
			}
			if a.ReportStatus != nil && *a.ReportStatus {
				reportActionStatus(cfg, a, ok, actionMessage.get())
			}
			return ok
		}
		if a.ForwardType == "port-access-limit-sync" {
			err := syncPortAccessLimits(systemPortLimitFirewall{}, a.PortAccessLimits, false)
			ok = err == nil
			rememberPortLimitHealth(a, ok)
			rememberRuntimeActionResult(a, ok)
			if err != nil {
				actionMessage.set("%v", err)
				if shouldLogAgentReport("port-access-limit-sync", agentReportLogInterval) {
					logf("%v", err)
				}
			} else {
				actionMessage.set("TCP port access limits synchronized users=%d; existing forwarding connections preserved", len(a.PortAccessLimits))
			}
			if a.ReportStatus != nil && *a.ReportStatus {
				reportActionStatus(cfg, a, ok, actionMessage.get())
			}
			return ok
		}
		if strings.TrimSpace(a.ForwardType) == "realm-tunnel-sync" {
			if len(a.ManagedConfigs) > 0 {
				var err error
				managedConfigTx, err = applyManagedConfigs(a.ManagedConfigs)
				if err != nil {
					ok = false
					actionMessage.set("realm tunnel managed config failed: %v", err)
					logf("realm tunnel config apply failed error=%v", err)
				}
			}
			if ok {
				prepareRealmTunnelBeforeSync(a.ForceRuntimeSync)
				if err := syncRealmTunnelExitRuntime(a.ForceRuntimeSync); err != nil {
					ok = false
					actionMessage.set("realm tunnel exit sync failed: %v", err)
					logf("realm tunnel exit sync failed error=%v", err)
				}
			}
			if !ok && managedConfigTx != nil {
				managedConfigTx.rollback()
			} else if ok && managedConfigTx != nil {
				managedConfigTx.commit()
			}
			if ok {
				reconcileHostFirewallPortsIfChanged()
			}
			rememberRuntimeActionResult(a, ok)
			if a.ReportStatus != nil && *a.ReportStatus {
				reportActionStatus(cfg, a, ok, actionMessage.get())
			}
			return ok
		}
		if strings.TrimSpace(a.ForwardType) != "gost-runtime-sync" {
			actionMessage.set("unsupported runtime action: %s", strings.TrimSpace(a.ForwardType))
			logf("rejected unsupported runtime action forwardType=%s", strings.TrimSpace(a.ForwardType))
			return false
		}
		if a.ForceRuntimeSync {
			logf("runtime reconciliation start forwardType=%s configs=%d", strings.TrimSpace(a.ForwardType), len(a.ManagedConfigs))
		}
		logVerbosef("action start op=%s statusType=%s rule=%d tunnel=%d forwardType=%s port=%d protocol=%s", a.Op, a.StatusType, a.RuleID, a.TunnelID, a.ForwardType, a.SourcePort, a.Protocol)
		if len(a.ManagedConfigs) > 0 {
			var err error
			managedConfigTx, err = applyManagedConfigs(a.ManagedConfigs)
			if err != nil {
				ok = false
				actionMessage.set("managed config validation failed: %v", err)
				logf("managed config apply failed forwardType=%s configs=%d error=%v", a.ForwardType, len(a.ManagedConfigs), err)
			}
		}
		if ok {
			prepareGostRuntimeBeforeSync(managedConfigTx, a.ForceRuntimeSync)
			protectGostRuntimeRollback(managedConfigTx)
			ok = syncGostRuntimeNative(managedConfigTx, a.ForceRuntimeSync, actionMessage) && ok
		}
		if ok && shouldVerifyManagedRuntimeSync(a) {
			invalidateLocalRuntimeReadinessCache()
			if !waitForManagedRuntimeSyncReady(a, 12*time.Second) {
				ok = false
				actionMessage.set("managed runtime listeners not ready after sync: %s", strings.TrimSpace(a.ForwardType))
				logf("managed runtime sync listener verification failed forwardType=%s configs=%d; rolling back", strings.TrimSpace(a.ForwardType), len(a.ManagedConfigs))
			}
		}
		if !ok && managedConfigTx != nil {
			rollbackOK := managedConfigTx.rollback()
			logf("managed config rollback complete forwardType=%s ok=%v configs=%d", a.ForwardType, rollbackOK, len(a.ManagedConfigs))
		} else if ok && managedConfigTx != nil {
			if jobResult != nil && jobResult.hasDependents() {
				jobResult.setFinalizers(
					managedConfigTx.commit,
					func() {
						rollbackOK := managedConfigTx.rollback()
						invalidateLocalRuntimeReadinessCache()
						requestLocalRuntimeStateUpload()
						logf("managed config dependent rollback complete forwardType=%s ok=%v configs=%d", a.ForwardType, rollbackOK, len(a.ManagedConfigs))
					},
				)
			} else {
				managedConfigTx.commit()
			}
		}
		logGostRuntimeProxySummary(runtimeConfigPath, runtimeServiceName)
		logGostRuntimeProxySummary(tunnelRuntimeConfigPath, tunnelRuntimeServiceName)
		if ok {
			reconcileHostFirewallPortsIfChanged()
		}
		if a.ForceRuntimeSync || !ok || agentVerboseLogs {
			logf("runtime action complete forwardType=%s ok=%v", a.ForwardType, ok)
		}
		rememberRuntimeActionResult(a, ok)
		invalidateLocalRuntimeReadinessCache()
		if a.ReportStatus != nil && *a.ReportStatus {
			if !ok {
				message := strings.TrimSpace(actionMessage.get())
				if message == "" {
					message = strings.TrimSpace(a.FailureMessage)
				}
				if message == "" {
					message = fmt.Sprintf("runtime action failed: %s", strings.TrimSpace(a.ForwardType))
				}
				actionMessage.set("%s", message)
			}
			reportActionStatus(cfg, a, ok, actionMessage.get())
		}
		return ok
	}
	if a.HandoffOnly {
		logf("runtime handoff cleanup start %s", actionLogSummary(a))
		cleanup := cleanupStaleRuntimeBeforeApply(cfg, a, actionMessage, previousRuntime)
		invalidateLocalRuntimeReadinessCache()
		return cleanup.ok
	}
	logVerbosef("action start op=%s statusType=%s rule=%d tunnel=%d forwardType=%s port=%d protocol=%s", a.Op, a.StatusType, a.RuleID, a.TunnelID, a.ForwardType, a.SourcePort, a.Protocol)
	logIPv6ActionDiagnostic(a)
	logActionPortHandoff(a)
	if a.Op == "apply" {
		cleanup := cleanupStaleRuntimeBeforeApply(cfg, a, actionMessage, previousRuntime)
		if !cleanup.ok {
			ok = false
		} else {
			cleanupKernelForwardPortBeforeApply(a)
			switch strings.ToLower(strings.TrimSpace(a.ForwardType)) {
			case "iptables", "nftables", "realm", "socat", "gost":
				reclaimOrphanedPortProcessesBeforeApply(a)
				ok = applyPortForwardAction(a, actionMessage) && ok
			case "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop", "guard":
				// Managed via gost-runtime-sync or syncProtocolGuardsAfterActions.
			default:
				if a.PortForward != nil {
					reclaimOrphanedPortProcessesBeforeApply(a)
					ok = applyPortForwardAction(a, actionMessage) && ok
				}
			}
		}
		if cleanup.ok && a.Failover != nil && a.Failover.Enabled {
			failoverOK := startFailoverProxy(a.RuleID, a.SourcePort, *a.Failover, actionMessage)
			if !failoverOK || agentVerboseLogs {
				logf("action failover rule=%d listen=%d targets=%d ok=%v", a.RuleID, a.Failover.ListenPort, len(a.Failover.Targets), failoverOK)
			}
			ok = failoverOK && ok
		}
		if releaseRuntimeGate != nil {
			releaseRuntimeGate()
		}
		if ok && shouldVerifyManagedRuntimeListen(a) && !waitForManagedRuntimeActionListenReady(a, 12*time.Second) {
			ok = false
			message := fmt.Sprintf("managed runtime listener not ready after apply port=%d protocol=%s forwardType=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), strings.TrimSpace(a.ForwardType))
			actionMessage.set("%s", message)
			if shouldLogAgentReport(fmt.Sprintf("managed-runtime-listen-missing:%d:%s:%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), a.ForwardType), agentReportLogInterval) {
				logf("%s %s readiness={%s} owner=%s", message, actionLogSummary(a), managedRuntimeActionReadinessDiagnostic(a), listenPortOwnerSummary(a.SourcePort))
			}
			requestLocalRuntimeStateUpload()
		}
		if ok && shouldReportActionStatus(a) {
			writeState(a)
		}
	} else {
		if shouldSkipRemoveForReassignedPort(a) {
			ok = true
			skippedStaleRemove = true
		} else {
			stopFailoverProxy(a.RuleID, a.SourcePort)
			ok = removePortForwardAction(a, actionMessage) && ok
			reclaimOrphanedPortProcesses(a.SourcePort, a.Protocol, "remove-action")
			cleanupLocalManagedRuleServices(a)
			if shouldReportActionStatus(a) && !actionRequiresKernelForwardConsistency(a) {
				removeState(a.SourcePort)
			}
		}
		if releaseRuntimeGate != nil {
			releaseRuntimeGate()
		}
	}
	if ok && !skippedStaleRemove && actionRequiresKernelForwardConsistency(a) && !newKernelForwardSnapshot().desiredActionConsistent(a) {
		ok = false
		message := fmt.Sprintf("kernel firewall state mismatch after %s", strings.TrimSpace(a.Op))
		actionMessage.set("%s", message)
		if shouldLogAgentReport(fmt.Sprintf("kernel-forward-mismatch:%d:%d:%s:%s", a.RuleID, a.SourcePort, a.ForwardType, a.Op), agentReportLogInterval) {
			logf("%s %s", message, actionLogSummary(a))
		}
		requestLocalRuntimeStateUpload()
	}
	if ok && !skippedStaleRemove && a.Op == "apply" {
		if desired, exists := desiredRunningRuleForAction(a); exists && countingRuleModeForForwardType(desired.ForwardType) == countingRuleProcess {
			ensureCountingChainsIfNeeded(desired)
		}
	}

	if ok && !skippedStaleRemove && a.Op == "remove" && shouldReportActionStatus(a) && actionRequiresKernelForwardConsistency(a) {
		removeState(a.SourcePort)
	}
	if !skippedStaleRemove {
		reconcileHostFirewallPortsIfChanged()
	}
	if skippedStaleRemove {
		requestLocalRuntimeStateUpload()
		return ok
	}
	if !shouldReportActionStatus(a) {
		invalidateLocalRuntimeReadinessCache()
		return ok
	}
	running := ok && a.Op == "apply"
	reportActionStatus(cfg, a, running, actionMessage.get())
	invalidateLocalRuntimeReadinessCache()
	return ok
}

func shouldVerifyManagedRuntimeListen(a action) bool {
	if strings.TrimSpace(a.Op) != "apply" || strings.TrimSpace(a.StatusType) == "runtime" || a.SourcePort <= 0 {
		return false
	}
	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat", "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return true
	default:
		return false
	}
}

func effectiveActionListenPort(a action) int {
	if a.PortForward != nil && a.PortForward.ListenPort > 0 {
		return a.PortForward.ListenPort
	}
	return a.SourcePort
}

func waitForManagedRuntimeActionListenReady(a action, timeout time.Duration) bool {
	if managedRuntimeActionListenReady(a) {
		return true
	}
	deadlineTimer := time.NewTimer(timeout)
	defer deadlineTimer.Stop()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		// 优先响应 invalidateLocalRuntimeReadinessCache 发出的信号（另一个 worker
		// 刚完成了影响 runtime 的动作），其次是 200ms 周期 tick，最后是超时。
		signal := managedRuntimeListenReadySignal()
		select {
		case <-signal:
		case <-ticker.C:
		case <-deadlineTimer.C:
			return managedRuntimeActionListenReady(a)
		}
		if managedRuntimeActionListenReady(a) {
			return true
		}
	}
}

func managedRuntimeActionListenReady(a action) bool {
	port := effectiveActionListenPort(a)
	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat":
		readiness := readLocalRuntimeReadinessCached()
		return managedRuleServiceListenReady(a.ForwardType, port, a.Protocol, &readiness)
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return desiredGostRuntimeReady(port, a.Protocol, a.ForwardType)
	default:
		return true
	}
}

func managedRuntimeActionReadinessDiagnostic(a action) string {
	port := effectiveActionListenPort(a)
	protocol := gostRuntimeListenProtocol(a.ForwardType, a.Protocol)
	readiness := readLocalRuntimeReadiness()
	configPath := ""
	serviceName := ""
	configured := false
	protocolConfigured := false
	serviceActive := false
	socketReady := false
	ready := false
	scope := ""

	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat":
		scope = strings.TrimSpace(a.ForwardType)
		serviceNames := managedRuleProtocolServiceNames(a.ForwardType, port, protocol)
		serviceName = strings.Join(serviceNames, ",")
		configured = len(serviceNames) > 0
		protocolConfigured = configured
		serviceActive = managedServiceGroupsActiveCached(&readiness, localRuleManagedServiceGroups(a.ForwardType, port, protocol))
		socketReady = runtimeListenPortReady(readiness.listenSnapshot, port, protocol, managedRuleListenProcessNeedles(a.ForwardType))
		ready = serviceActive && socketReady
	default:
		scope = desiredGostRuntimeScope(a.ForwardType)
		useTunnelRuntime := scope == desiredGostTunnelRuntimeScope
		if useTunnelRuntime && !readiness.tunnelRuntimePorts[port] && readiness.gostRuntimePorts[port] {
			useTunnelRuntime = false
		} else if !useTunnelRuntime && !readiness.gostRuntimePorts[port] && readiness.tunnelRuntimePorts[port] {
			useTunnelRuntime = true
		}
		if useTunnelRuntime {
			configPath = tunnelRuntimeConfigPath
			serviceName = tunnelRuntimeServiceName
			configured = readiness.tunnelRuntimePorts[port]
			protocolConfigured = runtimePortProtocolConfigured(readiness.tunnelRuntimePortProtocols, port, protocol)
			socketReady = runtimeListenPortReady(readiness.listenSnapshot, port, protocol, []string{"gost", "justforward-run"})
			ready = readiness.gostTunnelReadyForPort(port, protocol)
		} else {
			configPath = runtimeConfigPath
			serviceName = runtimeServiceName
			configured = readiness.gostRuntimePorts[port]
			protocolConfigured = runtimePortProtocolConfigured(readiness.gostRuntimePortProtocols, port, protocol)
			socketReady = runtimeListenPortReady(readiness.listenSnapshot, port, protocol, []string{"gost", "justforward-run"})
			ready = readiness.gostMainReadyForPort(port, protocol)
		}
		serviceActive = readiness.serviceActiveCache[serviceName]
	}

	return fmt.Sprintf(
		"scope=%s config=%s listener=%s configured=%v protocolConfigured=%v service=%s active=%v socketReady=%v ready=%v",
		scope,
		configPath,
		managedRuntimeConfigListenSummary(configPath, port),
		configured,
		protocolConfigured,
		serviceName,
		serviceActive,
		socketReady,
		ready,
	)
}

func managedRuntimeConfigListenSummary(path string, port int) string {
	if strings.TrimSpace(path) == "" || port <= 0 {
		return "none"
	}
	listens, ok := readGostRuntimeServiceListens(path)
	if !ok {
		return "unreadable"
	}
	matches := make([]string, 0, 2)
	for _, listen := range listens {
		if addrUsesPort(listen.Addr, port) {
			matches = append(matches, fmt.Sprintf("%s@%s", strings.TrimSpace(listen.Protocol), strings.TrimSpace(listen.Addr)))
		}
	}
	if len(matches) == 0 {
		return "none"
	}
	sort.Strings(matches)
	return strings.Join(matches, ",")
}

func reportActionStatus(cfg Config, a action, running bool, message string) {
	if !shouldReportActionStatus(a) {
		return
	}
	enqueueActionStatusReport(cfg, a, running, message)
}

func shouldSkipRemoveForReassignedPort(a action) bool {
	if a.Op != "remove" || a.RuleID <= 0 || a.SourcePort <= 0 || strings.TrimSpace(a.StatusType) == "tunnel" {
		return false
	}
	if desired, ok := desiredRunningRuleForAction(a); ok && desired.RuleID > 0 {
		if desired.RuleID != a.RuleID {
			logf("skip stale remove for desired reassigned port=%d protocol=%s removeRule=%d desiredRule=%d forwardType=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), a.RuleID, desired.RuleID, a.ForwardType)
			return true
		}
		if desired.TunnelID != a.TunnelID && (desired.TunnelID > 0 || a.TunnelID > 0) {
			logf("skip stale remove for desired tunnel reassigned port=%d protocol=%s rule=%d removeTunnel=%d desiredTunnel=%d forwardType=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), a.RuleID, a.TunnelID, desired.TunnelID, a.ForwardType)
			return true
		}
		if strings.TrimSpace(desired.ForwardType) != "" && strings.TrimSpace(a.ForwardType) != "" && strings.TrimSpace(desired.ForwardType) != strings.TrimSpace(a.ForwardType) {
			logf("skip stale remove for desired type reassigned port=%d protocol=%s rule=%d removeType=%s desiredType=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), a.RuleID, a.ForwardType, desired.ForwardType)
			return true
		}
		if normalizeRuntimeProtocol(desired.Protocol) != normalizeRuntimeProtocol(a.Protocol) {
			logf("skip stale remove for desired protocol reassigned port=%d rule=%d removeProtocol=%s desiredProtocol=%s forwardType=%s", a.SourcePort, a.RuleID, normalizeRuntimeProtocol(a.Protocol), normalizeRuntimeProtocol(desired.Protocol), a.ForwardType)
			return true
		}
	}
	port := strconv.Itoa(a.SourcePort)
	localRuleID := readRuleIDByPort(port)
	localRuleTunnelID := readRuleTunnelIDByPort(port)
	if localRuleID > 0 && localRuleID == a.RuleID && localRuleTunnelID != a.TunnelID && (localRuleTunnelID > 0 || a.TunnelID > 0) {
		logf("skip stale remove for tunnel reassigned port=%d rule=%d removeTunnel=%d currentTunnel=%d forwardType=%s", a.SourcePort, a.RuleID, a.TunnelID, localRuleTunnelID, a.ForwardType)
		return true
	}
	if localRuleID <= 0 || localRuleID == a.RuleID {
		return false
	}
	if _, _, localProtocol, ok := readTargetInfo(port); ok && !runtimeProtocolsOverlap(localProtocol, a.Protocol) {
		return false
	}
	logf("skip stale remove for reassigned port=%d removeRule=%d currentRule=%d forwardType=%s", a.SourcePort, a.RuleID, localRuleID, a.ForwardType)
	return true
}

func rememberDesiredRunningRules(rules []runningRule) {
	next := map[string]runningRule{}
	nextByRulePort := map[string]runningRule{}
	for _, r := range rules {
		if r.RuleID <= 0 || r.SourcePort <= 0 {
			continue
		}
		next[actionPortProtocolKey(r.SourcePort, r.Protocol)] = r
		if key := runningRuleIDPortKey(r.RuleID, r.SourcePort); key != "" {
			nextByRulePort[key] = r
		}
	}
	desiredRunningRuleMu.Lock()
	desiredRunningRulesByPort = next
	desiredRunningRulesByRulePort = nextByRulePort
	desiredRunningRuleMu.Unlock()
}

func desiredRunningRuleStatesSnapshot() []localRuleState {
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	states := make([]localRuleState, 0, len(desiredRunningRulesByRulePort))
	for _, rule := range desiredRunningRulesByRulePort {
		if rule.RuleID <= 0 || rule.SourcePort <= 0 {
			continue
		}
		states = append(states, localRuleState{
			Port:        strconv.Itoa(rule.SourcePort),
			RuleID:      rule.RuleID,
			TunnelID:    rule.TunnelID,
			ForwardType: rule.ForwardType,
			TargetIP:    rule.TargetIP,
			TargetPort:  rule.TargetPort,
			Protocol:    normalizeRuntimeProtocol(rule.Protocol),
		})
	}
	return states
}

func desiredRunningRuleForAction(a action) (runningRule, bool) {
	if a.SourcePort <= 0 {
		return runningRule{}, false
	}
	protocol := normalizeRuntimeProtocol(a.Protocol)
	keys := []string{actionPortProtocolKey(a.SourcePort, protocol)}
	if protocol == "both" {
		keys = append(keys, actionPortProtocolKey(a.SourcePort, "tcp"), actionPortProtocolKey(a.SourcePort, "udp"))
	} else {
		keys = append(keys, actionPortProtocolKey(a.SourcePort, "both"))
	}
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	for _, key := range keys {
		if key == "" {
			continue
		}
		if r, ok := desiredRunningRulesByPort[key]; ok {
			return r, true
		}
	}
	if key := runningRuleIDPortKey(a.RuleID, a.SourcePort); key != "" {
		if r, ok := desiredRunningRulesByRulePort[key]; ok && runtimeProtocolsOverlap(r.Protocol, a.Protocol) {
			return r, true
		}
	}
	return runningRule{}, false
}

func desiredRunningRuleForStatePort(ruleID int, port int) (runningRule, bool) {
	if ruleID <= 0 || port <= 0 {
		return runningRule{}, false
	}
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	if r, ok := desiredRunningRulesByRulePort[runningRuleIDPortKey(ruleID, port)]; ok {
		return r, true
	}
	return runningRule{}, false
}

func hasDesiredRunningRuleOnPort(port int) bool {
	if port <= 0 {
		return false
	}
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	for _, proto := range []string{"both", "tcp", "udp"} {
		if _, ok := desiredRunningRulesByPort[actionPortProtocolKey(port, proto)]; ok {
			return true
		}
	}
	return false
}

func cleanupKernelForwardPortBeforeApply(a action) {
	if a.Op != "apply" || a.SourcePort <= 0 {
		return
	}
	port := strconv.Itoa(a.SourcePort)
	localRuleID := readRuleIDByPort(port)
	localForwardType := readForwardTypeByPort(port)
	_, _, localProtocol, hasLocalTarget := readTargetInfo(port)
	cleanupProtocol := normalizeRuntimeProtocol(a.Protocol)
	if localRuleID == a.RuleID && hasLocalTarget {
		cleanupProtocol = normalizeRuntimeProtocol(localProtocol)
		switch localForwardType {
		case "iptables":
			removeIptablesForwardForPort(localRuleID, a.SourcePort, cleanupProtocol)
		case "nftables":
			removeNftablesForwardForPort(localRuleID, a.SourcePort, cleanupProtocol)
		}
	}
	reassignedRule := a.RuleID > 0 && localRuleID > 0 && localRuleID != a.RuleID
	changedFromKernelForward := reassignedRule && (localForwardType == "iptables" || localForwardType == "nftables")
	if changedFromKernelForward && a.ForwardType != "iptables" {
		removeIptablesForwardForPort(localRuleID, a.SourcePort, cleanupProtocol)
	}
	if changedFromKernelForward && a.ForwardType != "nftables" {
		removeNftablesForwardForPort(localRuleID, a.SourcePort, cleanupProtocol)
	}
	switch a.ForwardType {
	case "iptables":
		removeIptablesForwardForPort(localRuleID, a.SourcePort, cleanupProtocol)
	case "nftables":
		removeNftablesForwardForPort(localRuleID, a.SourcePort, cleanupProtocol)
	}
}

func logIPv6ActionDiagnostic(a action) {
	if a.SourcePort <= 0 || a.Op != "apply" {
		return
	}
	target := strings.Trim(strings.TrimSpace(a.TargetIP), "[]")
	targetIPv6 := strings.Contains(target, ":")
	if !targetIPv6 {
		return
	}
	if !shouldLogAgentReport(fmt.Sprintf("ipv6-forward-diag:%d:%d:%s", a.RuleID, a.SourcePort, a.ForwardType), 5*time.Minute) {
		return
	}
	_, ip6tablesInstalled := resolveIptablesExecutable(true)
	logf(
		"ipv6-forward diag op=%s rule=%d tunnel=%d type=%s port=%d protocol=%s target=%s:%d failover=%v ip6tablesInstalled=%v",
		a.Op,
		a.RuleID,
		a.TunnelID,
		a.ForwardType,
		a.SourcePort,
		a.Protocol,
		target,
		a.TargetPort,
		a.Failover != nil && a.Failover.Enabled,
		ip6tablesInstalled,
	)
}

func shouldSkipRuntimeAction(a action) bool {
	if a.ForceRuntimeSync {
		return false
	}
	key := runtimeActionKey(a)
	signature := actionCommandSignature(a)
	now := time.Now()
	runtimeActionMu.Lock()
	state := runtimeActionCache[key]
	recentMatch := state.Success && state.Signature == signature && !state.CheckedAt.IsZero() && now.Sub(state.CheckedAt) < runtimeActionRefreshInterval
	runtimeActionMu.Unlock()
	if recentMatch && runtimeActionReady(a) {
		return true
	}
	runtimeActionMu.Lock()
	runtimeActionCache[key] = runtimeActionState{Signature: signature, CheckedAt: now, Success: false}
	runtimeActionMu.Unlock()
	return false
}

func rememberRuntimeActionResult(a action, ok bool) {
	key := runtimeActionKey(a)
	signature := actionCommandSignature(a)
	runtimeActionMu.Lock()
	state := runtimeActionCache[key]
	if state.Signature == signature {
		state.Success = ok
		state.CheckedAt = time.Now()
		runtimeActionCache[key] = state
	}
	runtimeActionMu.Unlock()
}

func runtimeActionKey(a action) string {
	key := strings.TrimSpace(a.ForwardType)
	if key == "" {
		key = "runtime"
	}
	return key
}

func runtimeActionServicesHealthy(a action) bool {
	if a.ForwardType == "connection-limit-sync" {
		return syncConnectionLimits(a.ConnectionLimits, true) == nil
	}
	if a.ForwardType == "port-access-limit-sync" {
		return portAccessLimitsReady(a)
	}
	if a.ForwardType == "ip-access-limit-sync" {
		return configureIPAccessLimits(a.IPAccessLimits, true) == nil
	}
	if a.ForwardType == "realm-tunnel-sync" {
		for _, spec := range a.ManagedConfigs {
			if !managedConfigMatchesDesired(spec) {
				return false
			}
		}
		raw, err := os.ReadFile(realmTunnelExitConfigPath)
		wantsRealmExit := err == nil && strings.Contains(string(raw), "[[endpoints]]")
		return managedServiceActive(realmTunnelExitServiceName) == wantsRealmExit
	}
	services := requiredGostRuntimeServicesFromLocalConfig()
	for _, name := range services {
		if !managedServiceActive(name) {
			if shouldLogAgentReport("runtime-action-service-inactive:"+strings.TrimSpace(a.ForwardType)+":"+name, agentReportLogInterval) {
				logf("runtime action service inactive service=%s forwardType=%s op=%s", name, strings.TrimSpace(a.ForwardType), strings.TrimSpace(a.Op))
			}
			return false
		}
	}
	return true
}

func runtimeActionReady(a action) bool {
	if shouldVerifyManagedRuntimeSync(a) {
		return managedRuntimeSyncReady(a)
	}
	return runtimeActionServicesHealthy(a)
}

func shouldVerifyManagedRuntimeSync(a action) bool {
	if strings.TrimSpace(a.StatusType) != "runtime" || strings.TrimSpace(a.Op) != "apply" || len(a.ManagedConfigs) == 0 {
		return false
	}
	return strings.TrimSpace(a.ForwardType) == "gost-runtime-sync"
}

func waitForManagedRuntimeSyncReady(a action, timeout time.Duration) bool {
	if managedRuntimeSyncReady(a) {
		return true
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		time.Sleep(300 * time.Millisecond)
		if managedRuntimeSyncReady(a) {
			return true
		}
	}
	return managedRuntimeSyncReady(a)
}

func managedRuntimeSyncReady(a action) bool {
	snapshot := newRuntimeListenSnapshot()
	for _, spec := range a.ManagedConfigs {
		if !managedConfigMatchesDesired(spec) {
			return false
		}
		service := sanitizeServiceName(spec.ServiceName)
		if service == "" {
			continue
		}
		listens, ok := managedConfigRuntimeListens(spec)
		if !ok {
			return false
		}
		if len(listens) == 0 {
			if managedServiceActive(service) {
				return false
			}
			continue
		}
		if !managedServiceActive(service) {
			return false
		}
		needles := []string{"gost", "justforward-run"}
		for _, listen := range listens {
			if listen.Protocol == "rtcp" || listen.Protocol == "rudp" {
				continue
			}
			port := addrPort(listen.Addr)
			if port <= 0 || !runtimeListenPortReady(snapshot, port, listen.Protocol, needles) {
				return false
			}
		}
	}
	return true
}

func managedConfigRuntimeListens(spec managedConfigSpec) ([]runtimeListenConfig, bool) {
	spec = remapManagedConfigSpec(spec)
	path := strings.TrimSpace(spec.Path)
	if strings.HasSuffix(strings.ToLower(path), ".json") {
		return readGostRuntimeServiceListens(path)
	}
	return nil, true
}

func requiredRuntimeServicesFromLocalConfig() []string {
	return requiredGostRuntimeServicesFromLocalConfig()
}

func requiredSharedRuntimeServicesFromLocalConfig() []string {
	return requiredGostRuntimeServicesFromLocalConfig()
}

func requiredGostRuntimeServicesFromLocalConfig() []string {
	services := []string{}
	if gostRuntimeConfigHasServices(runtimeConfigPath) {
		services = append(services, runtimeServiceName)
	}
	if gostRuntimeConfigHasServices(tunnelRuntimeConfigPath) {
		services = append(services, tunnelRuntimeServiceName)
	}
	return services
}

func validNetworkInterfaceName(name string) bool {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 32 {
		return false
	}
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') ||
			r == '_' || r == '-' || r == '.' || r == ':' || r == '@' {
			continue
		}
		return false
	}
	return true
}

func gostRuntimeConfigHasServices(path string) bool {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return false
	}
	var cfg struct {
		Services []json.RawMessage `json:"services"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return false
	}
	return len(cfg.Services) > 0
}

func logGostRuntimeProxySummary(path string, label string) {
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var cfg struct {
		Services []struct {
			Name     string         `json:"name"`
			Addr     string         `json:"addr"`
			Metadata map[string]any `json:"metadata"`
			Handler  struct {
				Type     string         `json:"type"`
				Chain    string         `json:"chain"`
				Metadata map[string]any `json:"metadata"`
			} `json:"handler"`
			Listener struct {
				Type string `json:"type"`
			} `json:"listener"`
			Forwarder struct {
				Nodes []struct {
					Name string `json:"name"`
					Addr string `json:"addr"`
				} `json:"nodes"`
			} `json:"forwarder"`
		} `json:"services"`
		Chains []struct {
			Name string `json:"name"`
			Hops []struct {
				Name     string         `json:"name"`
				Metadata map[string]any `json:"metadata"`
				Nodes    []struct {
					Name     string         `json:"name"`
					Addr     string         `json:"addr"`
					Metadata map[string]any `json:"metadata"`
				} `json:"nodes"`
			} `json:"hops"`
		} `json:"chains"`
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		logf("proxy-debug %s config parse failed path=%s: %v", label, path, err)
		return
	}
	lines := make([]string, 0)
	for _, svc := range cfg.Services {
		receive := hasProxyProtocolMetadata(svc.Metadata)
		send := hasProxyProtocolMetadata(svc.Handler.Metadata)
		targets := make([]string, 0, len(svc.Forwarder.Nodes))
		for _, node := range svc.Forwarder.Nodes {
			targets = append(targets, fmt.Sprintf("%s@%s", emptyDash(node.Name), emptyDash(node.Addr)))
		}
		if len(targets) == 0 {
			targets = append(targets, "-")
		}
		if receive || send || strings.TrimSpace(svc.Handler.Chain) != "" {
			lines = append(lines, fmt.Sprintf(
				"service=%s addr=%s listener=%s handler=%s chain=%s acceptProxy=%v sendProxy=%v targets=%s",
				emptyDash(svc.Name),
				emptyDash(svc.Addr),
				emptyDash(svc.Listener.Type),
				emptyDash(svc.Handler.Type),
				emptyDash(svc.Handler.Chain),
				receive,
				send,
				strings.Join(targets, ","),
			))
		}
	}
	for _, chain := range cfg.Chains {
		for _, hop := range chain.Hops {
			hopSend := hasProxyProtocolMetadata(hop.Metadata)
			nodeSend := false
			targets := make([]string, 0, len(hop.Nodes))
			for _, node := range hop.Nodes {
				if hasProxyProtocolMetadata(node.Metadata) {
					nodeSend = true
				}
				targets = append(targets, fmt.Sprintf("%s@%s", emptyDash(node.Name), emptyDash(node.Addr)))
			}
			if !hopSend && !nodeSend {
				continue
			}
			lines = append(lines, fmt.Sprintf(
				"chain=%s hop=%s sendProxy=%v hopProxy=%v nodeProxy=%v nodes=%s",
				emptyDash(chain.Name),
				emptyDash(hop.Name),
				hopSend || nodeSend,
				hopSend,
				nodeSend,
				strings.Join(targets, ","),
			))
		}
	}
	sort.Strings(lines)
	signature := strings.Join(lines, "\n")
	runtimeProxyLogMu.Lock()
	if runtimeProxyLogSignatures[label] == signature {
		runtimeProxyLogMu.Unlock()
		return
	}
	runtimeProxyLogSignatures[label] = signature
	runtimeProxyLogMu.Unlock()
	if len(lines) == 0 {
		logVerbosef("proxy-debug %s no proxyProtocol entries services=%d chains=%d path=%s", label, len(cfg.Services), len(cfg.Chains), path)
		return
	}
	logVerbosef("proxy-debug %s proxyProtocol summary entries=%d path=%s", label, len(lines), path)
	for _, line := range lines {
		logVerbosef("proxy-debug %s %s", label, line)
	}
}

func hasProxyProtocolMetadata(metadata map[string]any) bool {
	if len(metadata) == 0 {
		return false
	}
	value, ok := metadata["proxyProtocol"]
	if !ok {
		return false
	}
	switch v := value.(type) {
	case bool:
		return v
	case float64:
		return v != 0
	case string:
		text := strings.ToLower(strings.TrimSpace(v))
		return text != "" && text != "0" && text != "false"
	default:
		return value != nil
	}
}

func emptyDash(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "-"
	}
	return value
}

func actionCommandSignature(a action) string {
	h := fnv.New64a()
	write := func(value string) {
		_, _ = h.Write([]byte(value))
		_, _ = h.Write([]byte{0})
	}
	write(a.Op)
	write(a.StatusType)
	write(a.ForwardType)
	write(strings.TrimSpace(a.RuntimeBackendForwardType))
	write(strconv.Itoa(a.RuleID))
	write(strconv.Itoa(a.TunnelID))
	write(strconv.Itoa(a.SourcePort))
	write(strings.TrimSpace(a.TargetIP))
	write(strconv.Itoa(a.TargetPort))
	write(normalizeRuntimeProtocol(a.Protocol))
	write(strings.TrimSpace(a.NetworkInterface))
	if a.PortForward != nil {
		if raw, err := json.Marshal(a.PortForward); err == nil {
			write("port-forward:" + string(raw))
		}
	}
	if len(a.PortAccessLimits) > 0 {
		if raw, err := json.Marshal(a.PortAccessLimits); err == nil {
			write(string(raw))
		}
	}
	if len(a.IPAccessLimits) > 0 {
		if raw, err := json.Marshal(a.IPAccessLimits); err == nil {
			write("ip-access-limits:" + string(raw))
		}
	}
	if len(a.ConnectionLimits) > 0 {
		if raw, err := json.Marshal(a.ConnectionLimits); err == nil {
			write("connection-limits:" + string(raw))
		}
	}
	if a.ForceRuntimeSync {
		write("force-runtime-sync")
	}
	for _, config := range a.ManagedConfigs {
		if raw, err := json.Marshal(config); err == nil {
			write(string(raw))
		}
	}
	if a.Failover != nil {
		if raw, err := json.Marshal(a.Failover); err == nil {
			write(string(raw))
		}
	}
	return strconv.FormatUint(h.Sum64(), 16)
}

func logActionPortHandoff(a action) {
	if a.SourcePort <= 0 {
		return
	}
	port := strconv.Itoa(a.SourcePort)
	localRuleID := readRuleIDByPort(port)
	localForwardType := readForwardTypeByPort(port)
	if localRuleID <= 0 && localForwardType == "" {
		return
	}
	if a.Op == "apply" && (localRuleID != a.RuleID || (localForwardType != "" && localForwardType != a.ForwardType)) {
		logf(
			"runtime handoff port=%d oldRule=%d oldForwardType=%s newRule=%d newForwardType=%s tunnel=%d",
			a.SourcePort,
			localRuleID,
			localForwardType,
			a.RuleID,
			a.ForwardType,
			a.TunnelID,
		)
	}
	if a.Op == "remove" {
		logf(
			"runtime remove port=%d localRule=%d localForwardType=%s rule=%d forwardType=%s tunnel=%d",
			a.SourcePort,
			localRuleID,
			localForwardType,
			a.RuleID,
			a.ForwardType,
			a.TunnelID,
		)
	}
}

type staleRuntimeCleanupResult struct {
	ok bool
}

func sharedRuntimeOwnerTransition(a action, previousRuntime *localActionRuntimeSnapshot) (string, string, bool) {
	if previousRuntime == nil || !previousRuntime.valid {
		return "", "", false
	}
	previousOwner := sharedRuntimeOwnerForForwardType(previousRuntime.forwardType)
	desiredOwner := sharedRuntimeOwnerForAction(a)
	return previousOwner, desiredOwner, previousOwner != "" && previousOwner != desiredOwner
}

func previousSharedRuntimeServiceNames(previousRuntime *localActionRuntimeSnapshot, listenPort int, protocol string) []string {
	if previousRuntime == nil {
		return nil
	}
	previousForwardType := strings.TrimSpace(previousRuntime.forwardType)
	if sharedRuntimeOwnerForForwardType(previousForwardType) != "gost-runtime-sync" {
		return nil
	}
	seen := map[string]bool{}
	services := make([]string, 0, 2)
	appendService := func(name string) {
		name = sanitizeServiceName(name)
		if name == "" || seen[name] {
			return
		}
		seen[name] = true
		services = append(services, name)
	}
	for _, path := range managedGostConfigPathsForListenPortProtocol(listenPort, protocol) {
		appendService(managedGostServiceNameForConfig(path))
	}
	if len(services) > 0 {
		return services
	}
	candidates := []string{runtimeConfigPath}
	if !isNamedAgentInstance() {
		candidates = append(candidates, legacyRuntimeConfigPath, legacyGostConfigPath)
	}
	fallback := runtimeServiceName
	if desiredGostRuntimeScope(previousForwardType) == desiredGostTunnelRuntimeScope {
		candidates = []string{tunnelRuntimeConfigPath}
		if !isNamedAgentInstance() {
			candidates = append(candidates, legacyTunnelRuntimeConfigPath, legacyTunnelConfigPath)
		}
		fallback = tunnelRuntimeServiceName
	}
	for _, path := range candidates {
		if managedRuntimeConfigUsesPort(path, listenPort) {
			appendService(managedGostServiceNameForConfig(path))
		}
	}
	if len(services) == 0 {
		appendService(fallback)
	}
	return services
}

func stopPreviousSharedRuntimeForHandoff(a action, previousRuntime *localActionRuntimeSnapshot, actionMessage *actionMessage) bool {
	previousOwner, desiredOwner, changed := sharedRuntimeOwnerTransition(a, previousRuntime)
	if !changed {
		return true
	}
	if previousRuntime.handoffState == nil {
		previousRuntime.handoffState = &actionHandoffState{}
	}
	protocol := a.Protocol
	if previousRuntime.hasProtocol {
		protocol = previousRuntime.protocol
	}
	services := previousSharedRuntimeServiceNames(previousRuntime, a.SourcePort, protocol)
	for _, service := range services {
		if !previousRuntime.handoffState.registerStoppedSharedService(service) {
			continue
		}
		logf("shared runtime handoff stopping old service=%s owner=%s desiredOwner=%s port=%d protocol=%s", service, previousOwner, desiredOwner, a.SourcePort, normalizeRuntimeProtocol(protocol))
		if !stopManagedServiceProcessForHandoff(service) {
			actionMessage.set("shared runtime handoff failed stopping %s for port=%d", service, a.SourcePort)
			return false
		}
	}
	invalidateLocalRuntimeReadinessCache()
	oldAction := a
	oldAction.ForwardType = previousRuntime.forwardType
	oldAction.Protocol = protocol
	if !waitForActionListenPortFree(oldAction, 3*time.Second) {
		actionMessage.set("shared runtime handoff port still busy after stopping owner=%s port=%d protocol=%s", previousOwner, a.SourcePort, normalizeRuntimeProtocol(protocol))
		logf("shared runtime handoff port still busy owner=%s desiredOwner=%s port=%d protocol=%s listeners=%s", previousOwner, desiredOwner, a.SourcePort, normalizeRuntimeProtocol(protocol), listenPortOwnerSummary(a.SourcePort))
		return false
	}
	return true
}

func cleanupStaleRuntimeBeforeApply(cfg Config, a action, actionMessage *actionMessage, previousRuntime *localActionRuntimeSnapshot) staleRuntimeCleanupResult {
	if a.Op != "apply" || !validActionPort(a.SourcePort) {
		return staleRuntimeCleanupResult{ok: true}
	}
	if a.HandoffOnly && !stopPreviousSharedRuntimeForHandoff(a, previousRuntime, actionMessage) {
		return staleRuntimeCleanupResult{}
	}
	port := strconv.Itoa(a.SourcePort)
	if a.StatusType == "tunnel" && a.TunnelID > 0 {
		localTunnelID := readTunnelIDByPort(port)
		localForwardType := readTunnelForwardTypeByPort(port)
		if shouldUsePreviousTunnelRuntime(a, localTunnelID, localForwardType, previousRuntime) {
			localTunnelID = previousRuntime.tunnelID
			localForwardType = previousRuntime.forwardType
			logf("tunnel runtime cleanup uses queued owner snapshot port=%d oldTunnel=%d oldForwardType=%s", a.SourcePort, localTunnelID, localForwardType)
		}
		if localTunnelID <= 0 && localForwardType == "" {
			if actionUsesManagedListener(a) && unknownManagedListenerCleanupNeeded(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
				cleanupUnknownManagedListener(port, a.SourcePort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
				waitForActionListenPortFree(a, 2*time.Second)
			}
			cleanupGostRuntimeIfPortBusy(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
			waitForActionListenPortFree(a, 2*time.Second)
			return staleRuntimeCleanupResult{ok: true}
		}
		if localTunnelID == a.TunnelID && (localForwardType == "" || localForwardType == a.ForwardType) {
			if desiredActionLocalRuntimeReady(a) {
				return staleRuntimeCleanupResult{ok: true}
			}
			if actionUsesManagedListener(a) && unknownManagedListenerCleanupNeeded(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
				cleanupUnknownManagedListener(port, a.SourcePort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
				waitForActionListenPortFree(a, 2*time.Second)
			}
			return staleRuntimeCleanupResult{ok: true}
		}
		logf("tunnel runtime cleanup before apply port=%d oldTunnel=%d oldForwardType=%s newTunnel=%d newForwardType=%s", a.SourcePort, localTunnelID, localForwardType, a.TunnelID, a.ForwardType)
		cleanupAllPortForwardBackends(0, a.SourcePort, a.Protocol)
		waitForActionListenPortFree(a, 2*time.Second)
		removeTunnelStateByPort(port)
		return staleRuntimeCleanupResult{ok: true}
	}
	if a.RuleID <= 0 {
		return staleRuntimeCleanupResult{ok: true}
	}
	localRuleID := readRuleIDByPort(port)
	localForwardType := readForwardTypeByPort(port)
	localRuleTunnelID := readRuleTunnelIDByPort(port)
	_, _, localProtocol, hasLocalProtocol := readTargetInfo(port)
	if shouldUsePreviousRuleRuntime(a, localRuleID, localForwardType, localRuleTunnelID, localProtocol, hasLocalProtocol, previousRuntime) {
		localRuleID = previousRuntime.ruleID
		localForwardType = previousRuntime.forwardType
		localRuleTunnelID = previousRuntime.tunnelID
		localProtocol = previousRuntime.protocol
		hasLocalProtocol = previousRuntime.hasProtocol
		logf("rule runtime cleanup uses queued owner snapshot port=%d oldRule=%d oldTunnel=%d oldForwardType=%s", a.SourcePort, localRuleID, localRuleTunnelID, localForwardType)
	}
	if localRuleID <= 0 && localForwardType == "" {
		if actionUsesManagedListener(a) && unknownManagedListenerCleanupNeeded(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
			cleanupUnknownManagedListener(port, a.SourcePort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
			waitForActionListenPortFree(a, 2*time.Second)
		}
		cleanupGostRuntimeIfPortBusy(a.SourcePort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
		waitForActionListenPortFree(a, 2*time.Second)
		return staleRuntimeCleanupResult{ok: true}
	}
	if !isGuardedBackendAction(a) && strings.TrimSpace(a.ForwardType) != "guard" {
		stopProtocolGuardsBlockingPort(a.SourcePort, a.Protocol)
	}
	if localRuleID == a.RuleID && (localRuleTunnelID <= 0 || localRuleTunnelID == a.TunnelID) && (localForwardType == "" || desiredActionForwardTypeCompatible(localForwardType, a)) {
		if desiredActionLocalRuntimeReady(a) {
			return staleRuntimeCleanupResult{ok: true}
		}
		if hasLocalProtocol && normalizeRuntimeProtocol(localProtocol) != normalizeRuntimeProtocol(a.Protocol) {
			cleanupPort := effectiveActionListenPort(a)
			cleanupType := localForwardType
			if cleanupType == "guard" && isGuardedBackendAction(a) {
				cleanupType = a.ForwardType
			}
			if cleanupManagedRuleProtocol(cleanupType, cleanupPort, localProtocol) {
				waitForActionListenPortFree(a, 2*time.Second)
			}
		}
		if actionUsesManagedListener(a) {
			listenPort := effectiveActionListenPort(a)
			if unknownManagedListenerCleanupNeeded(listenPort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
				cleanupUnknownManagedListener(strconv.Itoa(listenPort), listenPort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
				waitForActionListenPortFree(a, 2*time.Second)
			}
		}
		return staleRuntimeCleanupResult{ok: true}
	}
	if localRuleID > 0 && localRuleID != a.RuleID && hasLocalProtocol && !runtimeProtocolsOverlap(localProtocol, a.Protocol) {
		listenPort := effectiveActionListenPort(a)
		if unknownManagedListenerCleanupNeeded(listenPort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol)) {
			cleanupUnknownManagedListener(strconv.Itoa(listenPort), listenPort, a.ForwardType, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
		}
		cleanupGostRuntimeIfPortBusy(listenPort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
		waitForActionListenPortFree(a, 2*time.Second)
		return staleRuntimeCleanupResult{ok: true}
	}
	logf("runtime cleanup before apply port=%d oldRule=%d oldForwardType=%s newRule=%d newForwardType=%s", a.SourcePort, localRuleID, localForwardType, a.RuleID, a.ForwardType)
	if isGuardedBackendAction(a) {
		listenPort := effectiveActionListenPort(a)
		if !isPortOwnedByAnotherActiveRule(a.RuleID, listenPort) {
			cleanupAllPortForwardBackends(localRuleID, listenPort, "both")
			reclaimOrphanedPortProcesses(listenPort, "both", "stale-runtime-cleanup")
		}
		waitForActionListenPortFree(a, 2*time.Second)
		return staleRuntimeCleanupResult{ok: true}
	}
	if localRuleID > 0 {
		stopFailoverProxyRuntime(localRuleID, a.SourcePort)
	}
	cleanupAllPortForwardBackends(localRuleID, a.SourcePort, "both")
	reclaimOrphanedPortProcesses(a.SourcePort, "both", "stale-runtime-cleanup")
	waitForActionListenPortFree(a, 2*time.Second)
	return staleRuntimeCleanupResult{ok: true}
}

func shouldUsePreviousTunnelRuntime(a action, localTunnelID int, localForwardType string, previous *localActionRuntimeSnapshot, targetReadyOverride ...bool) bool {
	if previous == nil || !previous.valid || !previous.tunnel {
		return false
	}
	currentMatches := !tunnelActionNeedsPreRuntimeHandoff(a, localTunnelID, localForwardType)
	previousDiffers := tunnelActionNeedsPreRuntimeHandoff(a, previous.tunnelID, previous.forwardType)
	targetReady := false
	if len(targetReadyOverride) > 0 {
		targetReady = targetReadyOverride[0]
	} else {
		targetReady = desiredActionLocalRuntimeReady(a)
	}
	return currentMatches && previousDiffers && !targetReady
}

func shouldUsePreviousRuleRuntime(a action, localRuleID int, localForwardType string, localTunnelID int, localProtocol string, hasLocalProtocol bool, previous *localActionRuntimeSnapshot, targetReadyOverride ...bool) bool {
	if previous == nil || !previous.valid || previous.tunnel {
		return false
	}
	currentMatches := !ruleActionNeedsPreRuntimeHandoff(a, localRuleID, localForwardType, localTunnelID, localProtocol, hasLocalProtocol)
	previousDiffers := ruleActionNeedsPreRuntimeHandoff(a, previous.ruleID, previous.forwardType, previous.tunnelID, previous.protocol, previous.hasProtocol)
	targetReady := false
	if len(targetReadyOverride) > 0 {
		targetReady = targetReadyOverride[0]
	} else {
		targetReady = desiredActionLocalRuntimeReady(a)
	}
	return currentMatches && previousDiffers && !targetReady
}

func actionUsesManagedListener(a action) bool {
	switch a.ForwardType {
	case "realm", "socat", "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return true
	default:
		return false
	}
}

func cleanupUnknownManagedListener(port string, listenPort int, forwardType string, protocol string) {
	logf("runtime cleanup unknown local state port=%s protocol=%s newForwardType=%s", port, normalizeRuntimeProtocol(protocol), forwardType)
	removeRealmForwardForPort(listenPort, protocol)
	removeSocatForwardForPort(listenPort, protocol)
	reclaimOrphanedPortProcesses(listenPort, protocol, "unknown-managed-listener")
	for _, name := range managedListenerServiceNamesForProtocol(listenPort, protocol) {
		cleanupManagedService(name)
	}
}

func managedListenerServiceNamesForProtocol(port int, protocol string) []string {
	if !validActionPort(port) {
		return nil
	}
	portText := strconv.Itoa(port)
	seen := map[string]bool{}
	names := []string{}
	appendName := func(name string) {
		if name == "" || seen[name] {
			return
		}
		seen[name] = true
		names = append(names, name)
	}
	for _, proto := range runtimeProtocols(protocol) {
		if proto == "udp" {
			appendName("justforward-socat-udp-" + portText)
			appendName("justforward-realm-udp-" + portText)
			appendName("justforward-realm-both-" + portText)
			continue
		}
		appendName("justforward-socat-" + portText)
		appendName("justforward-socat-tcp-" + portText)
		appendName("justforward-realm-" + portText)
		appendName("justforward-realm-tcp-" + portText)
		appendName("justforward-realm-both-" + portText)
	}
	return names
}

func cleanupGostRuntimeIfPortBusy(port int, protocol string) {
	if !validActionPort(port) {
		return
	}
	for _, proto := range runtimeProtocols(protocol) {
		cleanupGostRuntimeProtocolIfPortBusy(port, proto)
	}
}

func cleanupGostRuntimeProtocolIfPortBusy(port int, protocol string) {
	protocol = normalizeRuntimeProtocol(protocol)
	if !listenPortBusy(protocol, port) {
		return
	}
	handled := false
	for _, configPath := range managedGostConfigPathsForListenPortProtocol(port, protocol) {
		svcName := managedGostServiceNameForConfig(configPath)
		if svcName == "" {
			continue
		}
		if managedRuntimeConfigUsesPortProtocol(configPath, port, protocol) {
			logf("runtime cleanup keeps shared %s for busy port=%d protocol=%s config=%s", svcName, port, protocol, configPath)
			handled = true
			continue
		}
		serviceCount, ok := managedRuntimeConfigServiceCount(configPath)
		if !ok || serviceCount > 0 {
			logf("runtime cleanup restarting %s for stale gost listener port=%d protocol=%s config=%s", svcName, port, protocol, configPath)
			restartManagedService(svcName)
		} else {
			logf("runtime cleanup stopping %s for stale gost listener port=%d protocol=%s config=%s", svcName, port, protocol, configPath)
			cleanupManagedService(svcName)
		}
		handled = true
	}
	if !handled {
		logf("runtime cleanup found busy port=%d protocol=%s but owner is not a managed shared runtime: %s", port, protocol, listenPortOwnerSummary(port))
	}
}

func sharedManagedRuntimeOwnsPort(configPath string, port int) bool {
	return validActionPort(port) && managedRuntimeConfigUsesPort(configPath, port)
}

func sharedManagedRuntimeOwnsPortProtocol(configPath string, port int, protocol string) bool {
	return validActionPort(port) && managedRuntimeConfigUsesPortProtocol(configPath, port, protocol)
}

func managedRuntimeConfigUsesPort(path string, port int) bool {
	return gostRuntimeConfigUsesPort(path, port)
}

func managedRuntimeConfigUsesPortProtocol(path string, port int, protocol string) bool {
	listens, ok := readGostRuntimeServiceListens(path)
	if !ok {
		return false
	}
	protocol = normalizeRuntimeProtocol(protocol)
	for _, listen := range listens {
		if addrUsesPort(listen.Addr, port) && normalizeRuntimeProtocol(listen.Protocol) == protocol {
			return true
		}
	}
	return false
}

func managedRuntimeConfigServiceCount(path string) (int, bool) {
	return gostRuntimeConfigServiceCount(path)
}

func gostRuntimeConfigUsesPort(path string, port int) bool {
	addrs, ok := readGostRuntimeServiceAddrs(path)
	if !ok {
		return false
	}
	for _, addr := range addrs {
		if addrUsesPort(addr, port) {
			return true
		}
	}
	return false
}

func gostRuntimeConfigServiceCount(path string) (int, bool) {
	addrs, ok := readGostRuntimeServiceAddrs(path)
	return len(addrs), ok
}

type runtimeListenConfig struct {
	Addr     string
	Protocol string
}

func readGostRuntimeServiceListens(path string) ([]runtimeListenConfig, bool) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	var cfg struct {
		Services []struct {
			Addr     string `json:"addr"`
			Listener struct {
				Type string `json:"type"`
			} `json:"listener"`
		} `json:"services"`
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		return nil, false
	}
	listens := make([]runtimeListenConfig, 0, len(cfg.Services))
	for _, svc := range cfg.Services {
		protocol := strings.TrimSpace(svc.Listener.Type)
		if protocol == "" {
			protocol = protocolFromListenAddr(svc.Addr)
		}
		listens = append(listens, runtimeListenConfig{Addr: svc.Addr, Protocol: protocol})
	}
	return listens, true
}

func readGostRuntimeServiceAddrs(path string) ([]string, bool) {
	listens, ok := readGostRuntimeServiceListens(path)
	if !ok {
		return nil, false
	}
	addrs := make([]string, 0, len(listens))
	for _, listen := range listens {
		addrs = append(addrs, listen.Addr)
	}
	return addrs, true
}

func protocolFromListenAddr(addr string) string {
	value := strings.ToLower(strings.TrimSpace(addr))
	switch {
	case strings.HasPrefix(value, "udp://"):
		return "udp"
	case strings.HasPrefix(value, "tcp://"):
		return "tcp"
	default:
		return "tcp"
	}
}

func addrUsesPort(addr string, port int) bool {
	text := strings.TrimSpace(addr)
	if text == "" || port <= 0 {
		return false
	}
	if text == ":"+strconv.Itoa(port) {
		return true
	}
	_, rawPort, err := net.SplitHostPort(text)
	if err != nil {
		return strings.HasSuffix(text, ":"+strconv.Itoa(port))
	}
	value, err := strconv.Atoi(rawPort)
	return err == nil && value == port
}

func managedGostConfigPathsForListenPort(port int) []string {
	paths := map[string]bool{}
	for _, protocol := range []string{"tcp", "udp"} {
		for _, path := range managedGostConfigPathsForListenPortProtocol(port, protocol) {
			paths[path] = true
		}
	}
	result := make([]string, 0, len(paths))
	for path := range paths {
		result = append(result, path)
	}
	sort.Strings(result)
	return result
}

func managedGostConfigPathsForListenPortProtocol(port int, protocol string) []string {
	paths := map[string]bool{}
	for _, pid := range listenPortOwnerPIDsForProtocol(port, protocol) {
		cmdline, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
		if err != nil {
			continue
		}
		cmd := strings.ReplaceAll(string(cmdline), "\x00", " ")
		for _, item := range managedRuntimeConfigs() {
			if strings.Contains(cmd, item.path) {
				paths[item.path] = true
			}
		}
	}
	result := make([]string, 0, len(paths))
	for path := range paths {
		result = append(result, path)
	}
	sort.Strings(result)
	return result
}

func managedGostServiceNameForConfig(path string) string {
	for _, item := range managedRuntimeConfigs() {
		if path == item.path {
			return item.service
		}
	}
	return ""
}

func managedRuntimeConfigs() []struct {
	path    string
	service string
} {
	if isNamedAgentInstance() {
		return []struct {
			path    string
			service string
		}{
			{runtimeConfigPath, runtimeServiceName},
			{tunnelRuntimeConfigPath, tunnelRuntimeServiceName},
		}
	}
	return []struct {
		path    string
		service string
	}{
		{runtimeConfigPath, runtimeServiceName},
		{tunnelRuntimeConfigPath, tunnelRuntimeServiceName},
		{legacyRuntimeConfigPath, runtimeServiceName},
		{legacyTunnelRuntimeConfigPath, tunnelRuntimeServiceName},
		{legacyGostConfigPath, legacyGostServiceName},
		{legacyTunnelConfigPath, legacyTunnelServiceName},
	}
}

func shouldReportActionStatus(a action) bool {
	return a.ReportStatus == nil || *a.ReportStatus
}
