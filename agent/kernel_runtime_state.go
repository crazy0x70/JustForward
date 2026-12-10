package main

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"maps"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	readLocalRuntimeReadinessFn = readLocalRuntimeReadiness
	gostRuntimeNeedles          = []string{"gost", "justforward-run"}
)

func readLocalRuntimeReadiness() localRuntimeReadiness {
	r := localRuntimeReadiness{
		runtimePorts: map[int]bool{}, gostRuntimePorts: map[int]bool{}, tunnelRuntimePorts: map[int]bool{},
		gostRuntimePortProtocols: map[int]map[string]bool{}, tunnelRuntimePortProtocols: map[int]map[string]bool{},
		gostRuntimeReady: true, tunnelRuntimeReady: true, sharedRuntimeReady: true,
		serviceActiveCache: map[string]bool{}, kernelSnapshot: newKernelForwardSnapshot(), listenSnapshot: newRuntimeListenSnapshot(),
	}
	scopes := []struct {
		path, service, kind string
		ports               map[int]bool
		protos              map[int]map[string]bool
		ready               *bool
	}{
		{runtimeConfigPath, runtimeServiceName, "gost", r.gostRuntimePorts, r.gostRuntimePortProtocols, &r.gostRuntimeReady},
		{tunnelRuntimeConfigPath, tunnelRuntimeServiceName, "tunnel-gost", r.tunnelRuntimePorts, r.tunnelRuntimePortProtocols, &r.tunnelRuntimeReady},
	}
	for _, sc := range scopes {
		listens, ok := readGostRuntimeServiceListens(sc.path)
		hasWork := ok && len(listens) > 0
		if !ok {
			if _, statErr := os.Stat(sc.path); statErr == nil {
				logRateLimited("runtime-config-unreadable:"+sc.kind, agentReportLogInterval, "runtime readiness config unreadable kind=%s service=%s path=%s", sc.kind, sc.service, sc.path)
			}
		} else if len(listens) == 0 {
			logRateLimited("runtime-config-empty:"+sc.kind, 5*time.Minute, "runtime readiness config empty kind=%s service=%s path=%s", sc.kind, sc.service, sc.path)
		}
		for _, listen := range listens {
			if port := addrPort(listen.Addr); port > 0 {
				r.runtimePorts[port], sc.ports[port] = true, true
				addRuntimePortProtocol(sc.protos, port, normalizeRuntimeProtocol(listen.Protocol))
			}
		}
		active := hasWork && managedServiceActive(sc.service)
		r.serviceActiveCache[sc.service] = active
		if hasWork && !active {
			logRateLimited("runtime-service-inactive:"+sc.kind, agentReportLogInterval, "runtime readiness service inactive kind=%s service=%s listeners=%d path=%s", sc.kind, sc.service, len(listens), sc.path)
			r.sharedRuntimeReady, *sc.ready = false, false
		}
		r.serviceStates = append(r.serviceStates, localRuntimeServiceState{Name: sc.service, Active: active, HasWork: hasWork})
	}
	return r
}

func cloneLocalRuntimeReadiness(src localRuntimeReadiness) localRuntimeReadiness {
	src.serviceActiveCache = maps.Clone(src.serviceActiveCache)
	if src.serviceActiveCache == nil {
		src.serviceActiveCache = map[string]bool{}
	}
	return src
}

func readLocalRuntimeReadinessCached() localRuntimeReadiness {
	localRuntimeReadinessCacheMu.Lock()
	defer localRuntimeReadinessCacheMu.Unlock()
	if !localRuntimeReadinessCacheInvalid && localRuntimeReadinessCacheResult != nil && time.Since(localRuntimeReadinessCachedAt) < localRuntimeReadinessCacheTTL {
		return cloneLocalRuntimeReadiness(*localRuntimeReadinessCacheResult)
	}
	r := readLocalRuntimeReadinessFn()
	localRuntimeReadinessCacheResult, localRuntimeReadinessCachedAt, localRuntimeReadinessCacheInvalid = &r, time.Now(), false
	return cloneLocalRuntimeReadiness(r)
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
	if name = sanitizeServiceName(name); name == "" {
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
	if ports[port] == nil {
		ports[port] = map[string]bool{}
	}
	for _, proto := range runtimeProtocols(normalizeRuntimeProtocol(protocol)) {
		ports[port][proto] = true
	}
}

func runtimePortProtocolConfigured(ports map[int]map[string]bool, port int, protocol string) bool {
	if ports == nil || port <= 0 || len(ports[port]) == 0 {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if !ports[port][proto] && !ports[port]["both"] {
			return false
		}
	}
	return true
}

func (r *localRuntimeReadiness) gostReadyForScope(ready bool, ports map[int]bool, protos map[int]map[string]bool, port int, protocol string) bool {
	return r != nil && port > 0 && ready && ports[port] &&
		runtimePortProtocolConfigured(protos, port, protocol) &&
		runtimeListenPortReady(r.listenSnapshot, port, protocol, gostRuntimeNeedles)
}

func (r *localRuntimeReadiness) gostMainReadyForPort(port int, protocol string) bool {
	return r != nil && r.gostReadyForScope(r.gostRuntimeReady, r.gostRuntimePorts, r.gostRuntimePortProtocols, port, protocol)
}

func (r *localRuntimeReadiness) gostTunnelReadyForPort(port int, protocol string) bool {
	return r != nil && r.gostReadyForScope(r.tunnelRuntimeReady, r.tunnelRuntimePorts, r.tunnelRuntimePortProtocols, port, protocol)
}

func (r *localRuntimeReadiness) gostReadyForPortInScope(port int, protocol, scope string) bool {
	if r == nil || port <= 0 {
		return false
	}
	if strings.TrimSpace(scope) == desiredGostTunnelRuntimeScope {
		if r.tunnelRuntimePorts[port] {
			return r.gostTunnelReadyForPort(port, protocol)
		}
		return r.gostMainReadyForPort(port, protocol)
	}
	if r.gostRuntimePorts[port] {
		return r.gostMainReadyForPort(port, protocol)
	}
	return r.gostTunnelReadyForPort(port, protocol)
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
	if port, err := strconv.Atoi(strings.Trim(strings.TrimSpace(rawPort), "[]")); err == nil && validActionPort(port) {
		return port
	}
	return 0
}

func localRuleManagedServiceGroups(forwardType string, port int, protocol string) [][]string {
	if port <= 0 {
		return nil
	}
	portText, proto := strconv.Itoa(port), normalizeRuntimeProtocol(protocol)
	switch ft := strings.TrimSpace(forwardType); ft {
	case "realm", "socat":
		if ft == "socat" && proto == "both" {
			return [][]string{{"justforward-socat-tcp-" + portText}, {"justforward-socat-udp-" + portText}}
		}
		alts := []string{"justforward-" + ft + "-" + proto + "-" + portText}
		if proto != "udp" {
			alts = append(alts, "justforward-"+ft+"-"+portText)
		}
		return [][]string{alts}
	default:
		return nil
	}
}

func managedServiceGroupsActiveCached(readiness *localRuntimeReadiness, groups [][]string) bool {
	if readiness == nil || len(groups) == 0 {
		return false
	}
	for _, alts := range groups {
		active := false
		for _, name := range alts {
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
	switch ft := strings.TrimSpace(forwardType); ft {
	case "realm", "socat":
		return []string{ft}
	default:
		return nil
	}
}

func managedRuleServiceListenReady(forwardType string, port int, protocol string, readiness *localRuntimeReadiness) bool {
	return managedServiceGroupsActiveCached(readiness, localRuleManagedServiceGroups(forwardType, port, protocol)) &&
		runtimeListenPortReady(readiness.listenSnapshot, port, protocol, managedRuleListenProcessNeedles(forwardType))
}

func localRuleStateReady(state localRuleState, readiness *localRuntimeReadiness) bool {
	port := atoi(state.Port)
	if port <= 0 || readiness == nil {
		return false
	}
	switch ft := strings.TrimSpace(state.ForwardType); ft {
	case "guard":
		return protocolGuardRuleStateReady(state, readiness)
	case "realm", "socat":
		return managedRuleServiceListenReady(ft, port, state.Protocol, readiness)
	case "iptables", "nftables":
		return readiness.kernelSnapshot != nil && readiness.kernelSnapshot.localRuleStateReady(state)
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return readiness.gostReadyForPortInScope(port, gostRuntimeListenProtocol(ft, state.Protocol), desiredGostRuntimeScope(ft))
	default:
		return true
	}
}

func localTunnelStateReady(tunnelID, port int, forwardType string, readiness *localRuntimeReadiness) bool {
	if tunnelID <= 0 || port <= 0 || readiness == nil {
		return false
	}
	if strings.TrimSpace(forwardType) == "gost-tunnel" {
		return readiness.gostReadyForPortInScope(port, "tcp", desiredGostTunnelRuntimeScope)
	}
	return true
}

type kernelForwardSnapshot struct {
	mu                         sync.Mutex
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
		iptablesLoaded: map[string]bool{}, iptablesNatRule: map[string]string{},
		iptablesFilterLoaded: map[string]bool{}, iptablesFilterForward: map[string]string{},
		iptablesJustForwardMarkers: map[int]bool{},
	}
}

func actionRequiresKernelForwardConsistency(a action) bool {
	if a.SourcePort <= 0 || strings.TrimSpace(a.StatusType) == "runtime" || strings.TrimSpace(a.StatusType) == "tunnel" {
		return false
	}
	ft := strings.TrimSpace(a.ForwardType)
	return ft == "iptables" || ft == "nftables"
}

func (s *kernelForwardSnapshot) desiredActionConsistent(a action) bool {
	if !actionRequiresKernelForwardConsistency(a) {
		return true
	}
	switch strings.TrimSpace(a.Op) {
	case "apply":
		return s.actionApplyReady(a)
	case "remove":
		return !s.kernelRuleResiduePresent(a.ForwardType, a.RuleID, a.SourcePort, a.Protocol)
	default:
		return true
	}
}

func (s *kernelForwardSnapshot) actionApplyReady(a action) bool {
	return s.kernelRuleApplyPresent(a.ForwardType, a.RuleID, a.SourcePort, a.TargetIP, a.TargetPort, a.Protocol)
}

func accessLimitActionSerialKeys(a action) []string {
	keys := make([]string, 0, 3)
	if a.PortAccessLimits != nil {
		keys = append(keys, "access-limit:port")
	}
	if a.IPAccessLimits != nil {
		keys = append(keys, "access-limit:ip")
	}
	if a.ConnectionLimits != nil {
		keys = append(keys, "access-limit:conn")
	}
	return keys
}

func (s *kernelForwardSnapshot) localRuleStateReady(state localRuleState) bool {
	return s.kernelRuleApplyPresent(state.ForwardType, state.RuleID, atoi(state.Port), state.TargetIP, state.TargetPort, state.Protocol)
}

func readLocalRuntimeRuleStates() []localRuleState {
	return appendKernelForwardResidueStates(readLocalRuleStates())
}

type kernelForwardResidueState struct {
	state    localRuleState
	tcp, udp bool
}

func appendKernelForwardResidueStates(states []localRuleState) []localRuleState {
	existingPorts := make(map[string]bool, len(states))
	for _, state := range states {
		if strings.TrimSpace(state.Port) != "" {
			existingPorts[state.Port] = true
		}
	}
	return append(states, newKernelForwardSnapshot().localResidueStates(existingPorts)...)
}

func (s *kernelForwardSnapshot) localResidueStates(existingPorts map[string]bool) []localRuleState {
	byPort := map[string]*kernelForwardResidueState{}
	add := func(forwardType string, ruleID, port int, proto, targetIP string, targetPort int) {
		if port <= 0 {
			return
		}
		portText := strconv.Itoa(port)
		if existingPorts[portText] {
			return
		}
		item := byPort[portText]
		if item == nil {
			item = &kernelForwardResidueState{state: localRuleState{Port: portText, RuleID: ruleID, ForwardType: forwardType, TargetIP: targetIP, TargetPort: targetPort}}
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
		if proto == "udp" {
			item.udp = true
		} else {
			item.tcp = true
		}
	}
	for _, rawLine := range strings.Split(s.nftTableText(), "\n") {
		if line := kernelNormalizeLine(rawLine); strings.Contains(line, "dnat") {
			if proto, port, ok := kernelLineDport(line); ok {
				targetIP, targetPort, _ := kernelLineDnatTarget(line)
				add("nftables", kernelLineRuleID(line), port, proto, targetIP, targetPort)
			}
		}
	}
	for _, binary := range iptablesAgentBinaries() {
		for _, rawLine := range strings.Split(s.iptablesNatPreroutingText(binary), "\n") {
			if line := kernelNormalizeLine(rawLine); strings.Contains(line, "-j DNAT") && lineBelongsToCurrentInstanceIptables(line) {
				if proto, port, ok := kernelLineDport(line); ok && s.iptablesJustForwardMarkerSeenForPort(port) {
					targetIP, targetPort, _ := kernelLineDnatTarget(line)
					add("iptables", 0, port, proto, targetIP, targetPort)
				}
			}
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
		switch {
		case item.tcp && item.udp:
			item.state.Protocol = "both"
		case item.udp:
			item.state.Protocol = "udp"
		default:
			item.state.Protocol = "tcp"
		}
		out = append(out, item.state)
	}
	return out
}

func (s *kernelForwardSnapshot) kernelRuleApplyPresent(forwardType string, ruleID, sourcePort int, targetIP string, targetPort int, protocol string) bool {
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

func (s *kernelForwardSnapshot) kernelRuleResiduePresent(forwardType string, ruleID, sourcePort int, protocol string) bool {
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

func (s *kernelForwardSnapshot) nftCachedOutput(loaded *bool, cache *string, args ...string) string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !*loaded {
		*loaded = true
		if nftBin, ok := resolveNftExecutable(); ok {
			if raw, err := commandOutputWithTimeout(5*time.Second, nftBin, args...); err == nil {
				*cache = string(raw)
			}
		}
	}
	return *cache
}

func (s *kernelForwardSnapshot) iptablesCachedOutput(loaded *map[string]bool, cache *map[string]string, binary string, args ...string) string {
	if s == nil || strings.TrimSpace(binary) == "" {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if *loaded == nil {
		*loaded = map[string]bool{}
	}
	if *cache == nil {
		*cache = map[string]string{}
	}
	if !(*loaded)[binary] {
		(*loaded)[binary] = true
		if resolved, ok := resolveIptablesExecutable(binary == "ip6tables"); ok {
			if raw, err := commandOutputWithTimeout(5*time.Second, resolved, args...); err == nil {
				(*cache)[binary] = string(raw)
			}
		}
	}
	return (*cache)[binary]
}

func (s *kernelForwardSnapshot) nftTableText() string {
	return s.nftCachedOutput(&s.nftLoaded, &s.nftTable, "-a", "list", "table", "inet", nftForwardTableName)
}
func (s *kernelForwardSnapshot) iptablesNatPreroutingText(binary string) string {
	return s.iptablesCachedOutput(&s.iptablesLoaded, &s.iptablesNatRule, binary, "-w", "5", "-t", "nat", "-S", "PREROUTING")
}
func (s *kernelForwardSnapshot) nftRulesetText() string {
	return s.nftCachedOutput(&s.nftRulesetLoaded, &s.nftRuleset, "-a", "list", "ruleset")
}
func (s *kernelForwardSnapshot) iptablesFilterForwardText(binary string) string {
	return s.iptablesCachedOutput(&s.iptablesFilterLoaded, &s.iptablesFilterForward, binary, "-w", "5", "-t", "filter", "-S", "FORWARD")
}

func (s *kernelForwardSnapshot) externalForwardAllowPresent(ruleID int, target, iptBinary string, assumeIptHandled bool) bool {
	fwdText := s.iptablesFilterForwardText(iptBinary)
	iptHandled := assumeIptHandled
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
		inComment, outComment := jfRuleComment(ruleID)+"-in", jfRuleComment(ruleID)+"-out"
		for _, ext := range findRestrictiveExternalNftForwardChains(ruleset, targetFamily, iptHandled) {
			if !strings.Contains(ext.Body, inComment) || !strings.Contains(ext.Body, outComment) {
				return false
			}
		}
	}
	return true
}

func (s *kernelForwardSnapshot) nftForwardRulePresent(ruleID, sourcePort int, targetIP string, targetPort int, protocol string) bool {
	text := s.nftTableText()
	if text == "" || !strings.Contains(text, "jf-dnat-masquerade") {
		return false
	}
	for _, proto := range runtimeProtocols(protocol) {
		if !nftDnatLinePresent(text, ruleID, proto, sourcePort, targetIP, targetPort) {
			return false
		}
	}
	if ruleID > 0 {
		if !strings.Contains(text, jfRuleComment(ruleID)+"-in") || !strings.Contains(text, jfRuleComment(ruleID)+"-out") {
			return false
		}
		target := kernelCleanAddress(targetIP)
		return s.externalForwardAllowPresent(ruleID, target, iptablesAgentBinaryForTarget(target), false)
	}
	return true
}

func (s *kernelForwardSnapshot) nftForwardRuleResiduePresent(ruleID, sourcePort int, protocol string) bool {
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
		if line := kernelNormalizeLine(rawLine); strings.Contains(line, "dnat") && kernelLineHasProtoDport(line, proto, sourcePort) && kernelLineDnatTargetMatches(line, targetIP, targetPort) {
			return true
		}
	}
	return false
}

func (s *kernelForwardSnapshot) iptablesForwardRulePresent(ruleID, sourcePort int, targetIP string, targetPort int, protocol string) bool {
	target := kernelCleanAddress(targetIP)
	iptBinary := iptablesAgentBinaryForTarget(target)
	for _, proto := range runtimeProtocols(protocol) {
		if !iptablesDnatLinePresent(s.iptablesNatPreroutingText(iptBinary), proto, sourcePort, target, targetPort) {
			return false
		}
	}
	return ruleID <= 0 || s.externalForwardAllowPresent(ruleID, target, iptBinary, true)
}

func (s *kernelForwardSnapshot) iptablesForwardRuleResiduePresent(sourcePort int, protocol string) bool {
	for _, binary := range iptablesAgentBinaries() {
		for _, rawLine := range strings.Split(s.iptablesNatPreroutingText(binary), "\n") {
			if line := kernelNormalizeLine(rawLine); strings.Contains(line, "-j DNAT") && lineBelongsToCurrentInstanceIptables(line) {
				for _, proto := range runtimeProtocols(protocol) {
					if kernelLineHasProtoDport(line, proto, sourcePort) {
						return true
					}
				}
			}
		}
	}
	return false
}

func iptablesDnatLinePresent(text, proto string, sourcePort int, targetIP string, targetPort int) bool {
	for _, rawLine := range strings.Split(text, "\n") {
		if line := kernelNormalizeLine(rawLine); strings.Contains(line, "-j DNAT") && lineBelongsToCurrentInstanceIptables(line) && kernelLineHasProtoDport(line, proto, sourcePort) && kernelLineDnatTargetMatches(line, targetIP, targetPort) {
			return true
		}
	}
	return false
}

func kernelNormalizeLine(line string) string { return strings.Join(strings.Fields(line), " ") }
func kernelCleanAddress(v string) string {
	return strings.ToLower(strings.Trim(strings.TrimSpace(v), "[]"))
}

func kernelLineHasProtoDport(line, proto string, port int) bool {
	if port <= 0 {
		return false
	}
	lineProto, linePort, ok := kernelLineDport(line)
	return ok && lineProto == strings.TrimSpace(proto) && linePort == port
}

func kernelLineDnatTargetMatches(line, targetIP string, targetPort int) bool {
	target := kernelCleanAddress(targetIP)
	targetParsed := net.ParseIP(target)
	if target == "" || targetPort <= 0 || targetParsed == nil {
		return true
	}
	lineTarget, linePort, ok := kernelLineDnatTarget(strings.ToLower(line))
	if !ok || linePort != targetPort {
		return false
	}
	lineClean := kernelCleanAddress(lineTarget)
	if lineParsed := net.ParseIP(lineClean); lineParsed != nil {
		return targetParsed.Equal(lineParsed)
	}
	return lineClean == target
}

func kernelLineDport(line string) (string, int, bool) {
	for _, proto := range []string{"tcp", "udp"} {
		if !strings.Contains(line, "-p "+proto+" ") && !strings.Contains(line, "meta l4proto "+proto) && !strings.Contains(line, proto+" dport ") {
			continue
		}
		for _, prefix := range []string{"--dport ", proto + " dport "} {
			if idx := strings.Index(line, prefix); idx >= 0 {
				if fields := strings.Fields(line[idx+len(prefix):]); len(fields) > 0 {
					if port, err := strconv.Atoi(strings.Trim(fields[0], "[];,")); err == nil && validActionPort(port) {
						return proto, port, true
					}
				}
			}
		}
	}
	return "", 0, false
}

func kernelLineRuleID(line string) int {
	if m := jfRuleIDRegex().FindStringSubmatch(line); len(m) >= 2 {
		id, _ := strconv.Atoi(m[1])
		return id
	}
	return 0
}

func kernelLineDnatTarget(line string) (string, int, bool) {
	tail := ""
	if idx := strings.Index(line, "--to-destination "); idx >= 0 {
		tail = line[idx+len("--to-destination "):]
	} else if idx := strings.Index(line, " to "); idx >= 0 {
		tail = line[idx+len(" to "):]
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
			if port, err := strconv.Atoi(strings.Trim(token[end+2:], "[];,")); err == nil && port > 0 {
				return strings.Trim(token[1:end], "[]"), port, true
			}
		}
	}
	idx := strings.LastIndex(token, ":")
	if idx <= 0 || idx >= len(token)-1 {
		return strings.Trim(token, "[]"), 0, false
	}
	if port, err := strconv.Atoi(strings.Trim(token[idx+1:], "[];,")); err == nil && port > 0 {
		return strings.Trim(token[:idx], "[]"), port, true
	}
	return strings.Trim(token, "[]"), 0, false
}

func (s *kernelForwardSnapshot) iptablesJustForwardMarkerSeenForPort(port int) bool {
	if s == nil || port <= 0 {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.iptablesJustForwardMarkers == nil {
		s.iptablesJustForwardMarkers = map[int]bool{}
	}
	if !s.iptablesMangleLoaded {
		s.iptablesMangleLoaded = true
		pattern := jfStatPortPrefixRegex()
		for _, binary := range iptablesAgentBinaries() {
			resolved, ok := resolveIptablesExecutable(binary == "ip6tables")
			if !ok {
				continue
			}
			raw, err := commandOutputWithTimeout(5*time.Second, resolved, "-w", "5", "-t", "mangle", "-S")
			if err != nil {
				continue
			}
			for _, m := range pattern.FindAllStringSubmatch(string(raw), -1) {
				if len(m) >= 2 {
					if mp, err := strconv.Atoi(m[1]); err == nil && mp > 0 {
						s.iptablesJustForwardMarkers[mp] = true
					}
				}
			}
		}
	}
	return s.iptablesJustForwardMarkers[port]
}

func readLocalRuntimeStatePayload() localRuntimeStatePayload {
	readiness := readLocalRuntimeReadinessCached()
	ruleStates := mergeDesiredDisjointRuleStates(readLocalRuntimeRuleStates(), desiredRunningRuleStatesSnapshot())
	rules := make([]localRuntimeRuleState, 0, len(ruleStates))
	for _, state := range ruleStates {
		if port := atoi(state.Port); port > 0 {
			rules = append(rules, localRuntimeRuleState{
				Port: port, RuleID: state.RuleID, TunnelID: state.TunnelID,
				ForwardType: strings.TrimSpace(state.ForwardType), TargetIP: strings.TrimSpace(state.TargetIP),
				TargetPort: state.TargetPort, Protocol: strings.TrimSpace(state.Protocol),
				Ready: localRuleStateReady(state, &readiness),
			})
		}
	}
	tunnels := []localRuntimeTunnelState{}
	if files, err := os.ReadDir(agentStateDir); err == nil {
		for _, f := range files {
			name := f.Name()
			if !strings.HasPrefix(name, "tunnel_") || !strings.HasSuffix(name, ".id") {
				continue
			}
			port := strings.TrimSuffix(strings.TrimPrefix(name, "tunnel_"), ".id")
			portValue, tunnelID := atoi(port), readTunnelIDByPort(port)
			if portValue <= 0 || tunnelID <= 0 {
				continue
			}
			ft := strings.TrimSpace(readTunnelForwardTypeByPort(port))
			tunnels = append(tunnels, localRuntimeTunnelState{
				Port: portValue, TunnelID: tunnelID, ForwardType: ft,
				Ready: localTunnelStateReady(tunnelID, portValue, ft, &readiness),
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

func mergeDesiredDisjointRuleStates(ruleStates, desiredStates []localRuleState) []localRuleState {
	seen := make(map[string]bool, len(ruleStates))
	reportedProtocolsByPort := map[string][]string{}
	for _, s := range ruleStates {
		seen[fmt.Sprintf("%d:%s:%s", s.RuleID, s.Port, normalizeRuntimeProtocol(s.Protocol))] = true
		reportedProtocolsByPort[s.Port] = append(reportedProtocolsByPort[s.Port], s.Protocol)
	}
	for _, s := range desiredStates {
		key := fmt.Sprintf("%d:%s:%s", s.RuleID, s.Port, normalizeRuntimeProtocol(s.Protocol))
		if seen[key] {
			continue
		}
		disjoint := false
		for _, rp := range reportedProtocolsByPort[s.Port] {
			if !runtimeProtocolsOverlap(rp, s.Protocol) {
				disjoint = true
				break
			}
		}
		if disjoint {
			seen[key] = true
			ruleStates = append(ruleStates, s)
		}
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
	sig := localRuntimeStateSignature(state)
	localRuntimeStateMu.Lock()
	sendFull := forceSendLocalRuntimeState || sig != lastLocalRuntimeStateSignature
	if sendFull {
		lastLocalRuntimeStateSignature, forceSendLocalRuntimeState = sig, false
	}
	localRuntimeStateMu.Unlock()
	if sendFull {
		return sig, &state
	}
	return sig, nil
}

func requestLocalRuntimeStateUpload() {
	localRuntimeStateMu.Lock()
	forceSendLocalRuntimeState = true
	localRuntimeStateMu.Unlock()
	invalidateLocalRuntimeReadinessCache()
}

func runLimitSyncRuntimeAction(cfg Config, a action, err error, logKey, errPrefix, okMsg string) bool {
	ok := err == nil
	if logKey == "port-access-limit-sync" {
		rememberPortLimitHealth(a, ok)
	}
	rememberRuntimeActionResult(a, ok)
	msg := okMsg
	if err != nil {
		msg = errPrefix + err.Error()
		logRateLimited(logKey, agentReportLogInterval, "%s", msg)
	}
	if a.ReportStatus != nil && *a.ReportStatus {
		reportActionStatus(cfg, a, ok, msg)
	}
	return ok
}

func handleRuntimeAction(cfg Config, a action, actionMessage *actionMessage, jobResult *actionJobResult) bool {
	if shouldSkipRuntimeAction(a) {
		return true
	}
	ft := strings.TrimSpace(a.ForwardType)
	switch ft {
	case "ip-access-limit-sync":
		return runLimitSyncRuntimeAction(cfg, a, configureIPAccessLimits(a.IPAccessLimits, false), "ip-access-limit-sync", "IP限制未生效: ",
			fmt.Sprintf("IP限制已同步 users=%d; different source IPs share entry-host quota; probation=5s bidirectionalBytes>=512", len(a.IPAccessLimits)))
	case "connection-limit-sync":
		return runLimitSyncRuntimeAction(cfg, a, syncConnectionLimits(a.ConnectionLimits, false), "connection-limit-sync", "",
			fmt.Sprintf("连接数限制已同步 users=%d; TCP/UDP IPv4/IPv6 share entry-host user quota", len(a.ConnectionLimits)))
	case "port-access-limit-sync":
		return runLimitSyncRuntimeAction(cfg, a, syncPortAccessLimits(systemPortLimitFirewall{}, a.PortAccessLimits, false), "port-access-limit-sync", "",
			fmt.Sprintf("TCP port access limits synchronized users=%d; existing forwarding connections preserved", len(a.PortAccessLimits)))
	case "realm-tunnel-sync":
		ok := true
		var tx *managedConfigTransaction
		if len(a.ManagedConfigs) > 0 {
			var err error
			if tx, err = applyManagedConfigs(a.ManagedConfigs); err != nil {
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
		if tx != nil {
			if ok {
				tx.commit()
			} else {
				tx.rollback()
			}
		}
		if ok {
			reconcileHostFirewallPortsIfChanged()
		}
		rememberRuntimeActionResult(a, ok)
		invalidateLocalRuntimeReadinessCache()
		if a.ReportStatus != nil && *a.ReportStatus {
			reportActionStatus(cfg, a, ok, actionMessage.get())
		}
		return ok
	case "gost-runtime-sync":
	default:
		actionMessage.set("unsupported runtime action: %s", ft)
		logf("rejected unsupported runtime action forwardType=%s", ft)
		return false
	}

	ok := true
	var tx *managedConfigTransaction
	if a.ForceRuntimeSync {
		logf("runtime reconciliation start forwardType=%s configs=%d", ft, len(a.ManagedConfigs))
	}
	logVerbosef("action start op=%s statusType=%s rule=%d tunnel=%d forwardType=%s port=%d protocol=%s", a.Op, a.StatusType, a.RuleID, a.TunnelID, a.ForwardType, a.SourcePort, a.Protocol)
	if len(a.ManagedConfigs) > 0 {
		var err error
		if tx, err = applyManagedConfigs(a.ManagedConfigs); err != nil {
			ok = false
			actionMessage.set("managed config validation failed: %v", err)
			logf("managed config apply failed forwardType=%s configs=%d error=%v", a.ForwardType, len(a.ManagedConfigs), err)
		}
	}
	if ok {
		prepareGostRuntimeBeforeSync(tx, a.ForceRuntimeSync)
		if !a.ForceRuntimeSync {
			protectGostRuntimeRollback(tx)
		}
		ok = syncGostRuntimeNative(tx, a.ForceRuntimeSync, actionMessage)
	}
	if ok && shouldVerifyManagedRuntimeSync(a) {
		invalidateLocalRuntimeReadinessCache()
		if !waitForManagedRuntimeSyncReady(a, 12*time.Second) {
			ok = false
			actionMessage.set("managed runtime listeners not ready after sync: %s", ft)
			logf("managed runtime sync listener verification failed forwardType=%s configs=%d; rolling back", ft, len(a.ManagedConfigs))
		}
	}
	if tx != nil {
		if !ok {
			logf("managed config rollback complete forwardType=%s ok=%v configs=%d", a.ForwardType, tx.rollback(), len(a.ManagedConfigs))
		} else if jobResult != nil && jobResult.hasDependents() {
			jobResult.setFinalizers(tx.commit, func() {
				sharedGostRuntimeSyncGate.Lock()
				defer sharedGostRuntimeSyncGate.Unlock()
				if isOlderAction(a, false) {
					tx.commit()
					logf("managed config dependent rollback skipped by newer desired state forwardType=%s configs=%d", a.ForwardType, len(a.ManagedConfigs))
					return
				}
				rollbackOK := tx.rollback()
				invalidateLocalRuntimeReadinessCache()
				requestLocalRuntimeStateUpload()
				logf("managed config dependent rollback complete forwardType=%s ok=%v configs=%d", a.ForwardType, rollbackOK, len(a.ManagedConfigs))
			})
		} else {
			tx.commit()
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
			msg := strings.TrimSpace(actionMessage.get())
			if msg == "" {
				msg = strings.TrimSpace(a.FailureMessage)
			}
			if msg == "" {
				msg = fmt.Sprintf("runtime action failed: %s", ft)
			}
			actionMessage.set("%s", msg)
		}
		reportActionStatus(cfg, a, ok, actionMessage.get())
	}
	return ok
}

func handleActionJobWithRuntimeSnapshot(cfg Config, a action, releaseRuntimeGate func(), previousRuntime *localActionRuntimeSnapshot, jobResult *actionJobResult) bool {
	if agentSuperseded.Load() {
		return false
	}
	actionMessage := &actionMessage{}
	if strings.TrimSpace(a.StatusType) == "runtime" {
		return handleRuntimeAction(cfg, a, actionMessage, jobResult)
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
	ok, skippedStaleRemove := true, false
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
			default:
				if a.PortForward != nil {
					reclaimOrphanedPortProcessesBeforeApply(a)
					ok = applyPortForwardAction(a, actionMessage) && ok
				}
			}
			if a.Failover != nil && a.Failover.Enabled {
				failoverOK := startFailoverProxy(a.RuleID, a.SourcePort, *a.Failover, actionMessage)
				if !failoverOK || agentVerboseLogs {
					logf("action failover rule=%d listen=%d targets=%d ok=%v", a.RuleID, a.Failover.ListenPort, len(a.Failover.Targets), failoverOK)
				}
				ok = failoverOK && ok
			}
		}
		if releaseRuntimeGate != nil {
			releaseRuntimeGate()
		}
		if ok && shouldVerifyManagedRuntimeListen(a) {
			invalidateLocalRuntimeReadinessCache()
			if !waitForManagedRuntimeActionListenReady(a, 12*time.Second) {
				ok = false
				msg := fmt.Sprintf("managed runtime listener not ready after apply port=%d protocol=%s forwardType=%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), strings.TrimSpace(a.ForwardType))
				actionMessage.set("%s", msg)
				logRateLimited(fmt.Sprintf("managed-runtime-listen-missing:%d:%s:%s", a.SourcePort, normalizeRuntimeProtocol(a.Protocol), a.ForwardType), agentReportLogInterval,
					"%s %s readiness={%s} owner=%s", msg, actionLogSummary(a), managedRuntimeActionReadinessDiagnostic(a), listenPortOwnerSummary(a.SourcePort))
				requestLocalRuntimeStateUpload()
			}
		}
		if ok && shouldReportActionStatus(a) {
			writeState(a)
		}
	} else {
		if shouldSkipRemoveForReassignedPort(a) {
			skippedStaleRemove = true
		} else {
			stopFailoverProxy(a.RuleID, a.SourcePort)
			ok = removePortForwardAction(a, actionMessage) && ok
			reclaimOrphanedPortProcesses(a.SourcePort, a.Protocol, "remove-action")
			cleanupLocalManagedRuleServices(a)
			if shouldReportActionStatus(a) && !actionRequiresKernelForwardConsistency(a) && shouldRemovePortStateForAction(a) {
				removeState(a.SourcePort)
			}
		}
		if releaseRuntimeGate != nil {
			releaseRuntimeGate()
		}
	}
	if ok && !skippedStaleRemove && actionRequiresKernelForwardConsistency(a) && !newKernelForwardSnapshot().desiredActionConsistent(a) {
		ok = false
		msg := fmt.Sprintf("kernel firewall state mismatch after %s", strings.TrimSpace(a.Op))
		actionMessage.set("%s", msg)
		logRateLimited(fmt.Sprintf("kernel-forward-mismatch:%d:%d:%s:%s", a.RuleID, a.SourcePort, a.ForwardType, a.Op), agentReportLogInterval, "%s %s", msg, actionLogSummary(a))
		requestLocalRuntimeStateUpload()
	}
	if ok && !skippedStaleRemove && a.Op == "apply" {
		if desired, exists := desiredRunningRuleForAction(a); exists && countingRuleModeForForwardType(desired.ForwardType) == countingRuleProcess {
			ensureCountingChainsIfNeeded(desired)
		}
	}
	if ok && !skippedStaleRemove && a.Op == "remove" && shouldReportActionStatus(a) && actionRequiresKernelForwardConsistency(a) && shouldRemovePortStateForAction(a) {
		removeState(a.SourcePort)
	}
	if skippedStaleRemove {
		requestLocalRuntimeStateUpload()
		return ok
	}
	reconcileHostFirewallPortsIfChanged()
	if shouldReportActionStatus(a) {
		reportActionStatus(cfg, a, ok && a.Op == "apply", actionMessage.get())
	}
	invalidateLocalRuntimeReadinessCache()
	return ok
}

func shouldVerifyManagedRuntimeListen(a action) bool {
	return strings.TrimSpace(a.Op) == "apply" && strings.TrimSpace(a.StatusType) != "runtime" && a.SourcePort > 0 && actionUsesManagedListener(a)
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
		select {
		case <-managedRuntimeListenReadySignal():
		case <-ticker.C:
		case <-deadlineTimer.C:
			return managedRuntimeActionListenReadyFresh(a)
		}
		if managedRuntimeActionListenReadyFresh(a) {
			return true
		}
	}
}

func managedRuntimeActionListenReady(a action) bool {
	return managedRuntimeActionListenReadyWithCache(a, true)
}
func managedRuntimeActionListenReadyFresh(a action) bool {
	return managedRuntimeActionListenReadyWithCache(a, false)
}

func managedRuntimeActionListenReadyWithCache(a action, useCache bool) bool {
	port := effectiveActionListenPort(a)
	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat":
		readiness := readLocalRuntimeReadinessFn()
		if useCache {
			readiness = readLocalRuntimeReadinessCached()
		}
		return managedRuleServiceListenReady(a.ForwardType, port, a.Protocol, &readiness)
	case "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		if useCache {
			return desiredGostRuntimeReady(port, a.Protocol, a.ForwardType)
		}
		if port <= 0 {
			return false
		}
		readiness := readLocalRuntimeReadinessFn()
		return readiness.gostReadyForPortInScope(port, gostRuntimeListenProtocol(a.ForwardType, a.Protocol), desiredGostRuntimeScope(a.ForwardType))
	default:
		return true
	}
}

func managedRuntimeActionReadinessDiagnostic(a action) string {
	port, protocol, r := effectiveActionListenPort(a), gostRuntimeListenProtocol(a.ForwardType, a.Protocol), readLocalRuntimeReadiness()
	var configPath, serviceName, scope string
	var configured, protocolConfigured, serviceActive, socketReady, ready bool
	switch ft := strings.TrimSpace(a.ForwardType); ft {
	case "realm", "socat":
		scope = ft
		names := managedRuleProtocolServiceNames(ft, port, protocol)
		serviceName, configured, protocolConfigured = strings.Join(names, ","), len(names) > 0, len(names) > 0
		serviceActive = managedServiceGroupsActiveCached(&r, localRuleManagedServiceGroups(ft, port, protocol))
		socketReady = runtimeListenPortReady(r.listenSnapshot, port, protocol, managedRuleListenProcessNeedles(ft))
		ready = serviceActive && socketReady
	default:
		scope = desiredGostRuntimeScope(ft)
		useTunnel := (scope == desiredGostTunnelRuntimeScope && (r.tunnelRuntimePorts[port] || !r.gostRuntimePorts[port])) ||
			(scope != desiredGostTunnelRuntimeScope && !r.gostRuntimePorts[port] && r.tunnelRuntimePorts[port])
		socketReady = runtimeListenPortReady(r.listenSnapshot, port, protocol, gostRuntimeNeedles)
		if useTunnel {
			configPath, serviceName, configured = tunnelRuntimeConfigPath, tunnelRuntimeServiceName, r.tunnelRuntimePorts[port]
			protocolConfigured, ready = runtimePortProtocolConfigured(r.tunnelRuntimePortProtocols, port, protocol), r.gostTunnelReadyForPort(port, protocol)
		} else {
			configPath, serviceName, configured = runtimeConfigPath, runtimeServiceName, r.gostRuntimePorts[port]
			protocolConfigured, ready = runtimePortProtocolConfigured(r.gostRuntimePortProtocols, port, protocol), r.gostMainReadyForPort(port, protocol)
		}
		serviceActive = r.serviceActiveCache[serviceName]
	}
	return fmt.Sprintf("scope=%s config=%s listener=%s configured=%v protocolConfigured=%v service=%s active=%v socketReady=%v ready=%v",
		scope, configPath, managedRuntimeConfigListenSummary(configPath, port), configured, protocolConfigured, serviceName, serviceActive, socketReady, ready)
}

func managedRuntimeConfigListenSummary(path string, port int) string {
	if strings.TrimSpace(path) == "" || port <= 0 {
		return "none"
	}
	listens, ok := readGostRuntimeServiceListens(path)
	if !ok {
		return "unreadable"
	}
	var matches []string
	for _, l := range listens {
		if addrUsesPort(l.Addr, port) {
			matches = append(matches, fmt.Sprintf("%s@%s", strings.TrimSpace(l.Protocol), strings.TrimSpace(l.Addr)))
		}
	}
	if len(matches) == 0 {
		return "none"
	}
	sort.Strings(matches)
	return strings.Join(matches, ",")
}

func reportActionStatus(cfg Config, a action, running bool, message string) {
	if shouldReportActionStatus(a) {
		enqueueActionStatusReport(cfg, a, running, message)
	}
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
	localRuleID, localTunnelID := readRuleIDByPort(port), readRuleTunnelIDByPort(port)
	if localRuleID > 0 && localRuleID == a.RuleID && localTunnelID != a.TunnelID && (localTunnelID > 0 || a.TunnelID > 0) {
		logf("skip stale remove for tunnel reassigned port=%d rule=%d removeTunnel=%d currentTunnel=%d forwardType=%s", a.SourcePort, a.RuleID, a.TunnelID, localTunnelID, a.ForwardType)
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
	next, nextByRulePort := map[string]runningRule{}, map[string]runningRule{}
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
	desiredRunningRulesByPort, desiredRunningRulesByRulePort = next, nextByRulePort
	desiredRunningRuleMu.Unlock()
}

func desiredRunningRuleStatesSnapshot() []localRuleState {
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	states := make([]localRuleState, 0, len(desiredRunningRulesByRulePort))
	for _, r := range desiredRunningRulesByRulePort {
		if r.RuleID > 0 && r.SourcePort > 0 {
			states = append(states, localRuleState{
				Port: strconv.Itoa(r.SourcePort), RuleID: r.RuleID, TunnelID: r.TunnelID,
				ForwardType: r.ForwardType, TargetIP: r.TargetIP, TargetPort: r.TargetPort,
				Protocol: normalizeRuntimeProtocol(r.Protocol),
			})
		}
	}
	return states
}

func desiredRunningRuleForAction(a action) (runningRule, bool) {
	if a.SourcePort <= 0 {
		return runningRule{}, false
	}
	proto := normalizeRuntimeProtocol(a.Protocol)
	keys := []string{actionPortProtocolKey(a.SourcePort, proto)}
	if proto == "both" {
		keys = append(keys, actionPortProtocolKey(a.SourcePort, "tcp"), actionPortProtocolKey(a.SourcePort, "udp"))
	} else {
		keys = append(keys, actionPortProtocolKey(a.SourcePort, "both"))
	}
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	for _, key := range keys {
		if r, ok := desiredRunningRulesByPort[key]; key != "" && ok {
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

func desiredRunningRuleForStatePort(ruleID, port int) (runningRule, bool) {
	if ruleID <= 0 || port <= 0 {
		return runningRule{}, false
	}
	desiredRunningRuleMu.Lock()
	defer desiredRunningRuleMu.Unlock()
	r, ok := desiredRunningRulesByRulePort[runningRuleIDPortKey(ruleID, port)]
	return r, ok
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

func shouldRemovePortStateForAction(a action) bool {
	if a.SourcePort <= 0 {
		return false
	}
	if a.RuleID <= 0 {
		return true
	}
	localRuleID := readRuleIDByPort(strconv.Itoa(a.SourcePort))
	return localRuleID == 0 || localRuleID == a.RuleID
}

func cleanupKernelForwardPortBeforeApply(a action) {
	if a.Op != "apply" || a.SourcePort <= 0 {
		return
	}
	port := strconv.Itoa(a.SourcePort)
	localRuleID, localFT := readRuleIDByPort(port), readForwardTypeByPort(port)
	_, _, localProto, hasLocalTarget := readTargetInfo(port)
	cleanupProto := normalizeRuntimeProtocol(a.Protocol)
	removeKernel := func(ft string, ruleID int, proto string) {
		if ft == "iptables" {
			removeIptablesForwardForPort(ruleID, a.SourcePort, proto)
		} else if ft == "nftables" {
			removeNftablesForwardForPort(ruleID, a.SourcePort, proto)
		}
	}
	if localRuleID == a.RuleID && hasLocalTarget {
		cleanupProto = normalizeRuntimeProtocol(localProto)
		removeKernel(localFT, localRuleID, cleanupProto)
	}
	disjoint := a.RuleID > 0 && localRuleID > 0 && localRuleID != a.RuleID && hasLocalTarget && !runtimeProtocolsOverlap(localProto, a.Protocol)
	if a.RuleID > 0 && localRuleID > 0 && localRuleID != a.RuleID && !disjoint && (localFT == "iptables" || localFT == "nftables") && localFT != a.ForwardType {
		removeKernel(localFT, localRuleID, cleanupProto)
	}
	cleanupRuleID := localRuleID
	if disjoint {
		cleanupRuleID, cleanupProto = a.RuleID, normalizeRuntimeProtocol(a.Protocol)
	}
	removeKernel(a.ForwardType, cleanupRuleID, cleanupProto)
}

func logIPv6ActionDiagnostic(a action) {
	if a.SourcePort <= 0 || a.Op != "apply" {
		return
	}
	target := strings.Trim(strings.TrimSpace(a.TargetIP), "[]")
	if !strings.Contains(target, ":") || !shouldLogAgentReport(fmt.Sprintf("ipv6-forward-diag:%d:%d:%s", a.RuleID, a.SourcePort, a.ForwardType), 5*time.Minute) {
		return
	}
	_, ip6Installed := resolveIptablesExecutable(true)
	logf("ipv6-forward diag op=%s rule=%d tunnel=%d type=%s port=%d protocol=%s target=%s:%d failover=%v ip6tablesInstalled=%v",
		a.Op, a.RuleID, a.TunnelID, a.ForwardType, a.SourcePort, a.Protocol, target, a.TargetPort, a.Failover != nil && a.Failover.Enabled, ip6Installed)
}

func shouldSkipRuntimeAction(a action) bool {
	if a.ForceRuntimeSync {
		return false
	}
	key, sig, now := runtimeActionKey(a), actionCommandSignature(a), time.Now()
	runtimeActionMu.Lock()
	state := runtimeActionCache[key]
	recentMatch := state.Success && state.Signature == sig && !state.CheckedAt.IsZero() && now.Sub(state.CheckedAt) < runtimeActionRefreshInterval
	runtimeActionMu.Unlock()
	if recentMatch && runtimeActionReady(a) {
		return true
	}
	runtimeActionMu.Lock()
	runtimeActionCache[key] = runtimeActionState{Signature: sig, CheckedAt: now, Success: false}
	runtimeActionMu.Unlock()
	return false
}

func rememberRuntimeActionResult(a action, ok bool) {
	key, sig := runtimeActionKey(a), actionCommandSignature(a)
	runtimeActionMu.Lock()
	if state := runtimeActionCache[key]; state.Signature == sig {
		state.Success, state.CheckedAt = ok, time.Now()
		runtimeActionCache[key] = state
	}
	runtimeActionMu.Unlock()
}

func runtimeActionKey(a action) string {
	if key := strings.TrimSpace(a.ForwardType); key != "" {
		return key
	}
	return "runtime"
}

func runtimeActionServicesHealthy(a action) bool {
	switch a.ForwardType {
	case "connection-limit-sync":
		return syncConnectionLimits(a.ConnectionLimits, true) == nil
	case "port-access-limit-sync":
		return portAccessLimitsReady(a)
	case "ip-access-limit-sync":
		return configureIPAccessLimits(a.IPAccessLimits, true) == nil
	case "realm-tunnel-sync":
		for _, spec := range a.ManagedConfigs {
			if !managedConfigMatchesDesired(spec) {
				return false
			}
		}
		raw, err := os.ReadFile(realmTunnelExitConfigPath)
		return managedServiceActive(realmTunnelExitServiceName) == (err == nil && strings.Contains(string(raw), "[[endpoints]]"))
	}
	for _, name := range requiredGostRuntimeServicesFromLocalConfig() {
		if !managedServiceActive(name) {
			logRateLimited("runtime-action-service-inactive:"+strings.TrimSpace(a.ForwardType)+":"+name, agentReportLogInterval, "runtime action service inactive service=%s forwardType=%s op=%s", name, strings.TrimSpace(a.ForwardType), strings.TrimSpace(a.Op))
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
	return strings.TrimSpace(a.StatusType) == "runtime" && strings.TrimSpace(a.Op) == "apply" && len(a.ManagedConfigs) > 0 && strings.TrimSpace(a.ForwardType) == "gost-runtime-sync"
}

func waitForManagedRuntimeSyncReady(a action, timeout time.Duration) bool {
	if managedRuntimeSyncReady(a) {
		return true
	}
	for deadline := time.Now().Add(timeout); time.Now().Before(deadline); {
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
		for _, listen := range listens {
			if listen.Protocol == "rtcp" || listen.Protocol == "rudp" {
				continue
			}
			if port := addrPort(listen.Addr); port <= 0 || !runtimeListenPortReady(snapshot, port, listen.Protocol, gostRuntimeNeedles) {
				return false
			}
		}
	}
	return true
}

func managedConfigRuntimeListens(spec managedConfigSpec) ([]runtimeListenConfig, bool) {
	if path := strings.TrimSpace(remapManagedConfigSpec(spec).Path); strings.HasSuffix(strings.ToLower(path), ".json") {
		return readGostRuntimeServiceListens(path)
	}
	return nil, true
}

func requiredGostRuntimeServicesFromLocalConfig() []string {
	var services []string
	if gostRuntimeConfigHasServices(runtimeConfigPath) {
		services = append(services, runtimeServiceName)
	}
	if gostRuntimeConfigHasServices(tunnelRuntimeConfigPath) {
		services = append(services, tunnelRuntimeServiceName)
	}
	return services
}

func validNetworkInterfaceName(name string) bool {
	if name = strings.TrimSpace(name); name == "" || len(name) > 32 {
		return false
	}
	for _, r := range name {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.' || r == ':' || r == '@') {
			return false
		}
	}
	return true
}

func gostRuntimeConfigHasServices(path string) bool {
	listens, ok := readGostRuntimeServiceListens(path)
	return ok && len(listens) > 0
}

func logGostRuntimeProxySummary(path, label string) {
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	type nodeSpec struct {
		Name, Addr string
		Metadata   map[string]any
	}
	var cfg struct {
		Services []struct {
			Name, Addr string
			Metadata   map[string]any
			Handler    struct {
				Type, Chain string
				Metadata    map[string]any
			}
			Listener  struct{ Type string }
			Forwarder struct{ Nodes []nodeSpec }
		}
		Chains []struct {
			Name string
			Hops []struct {
				Name     string
				Metadata map[string]any
				Nodes    []nodeSpec
			}
		}
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		logf("proxy-debug %s config parse failed path=%s: %v", label, path, err)
		return
	}
	var lines []string
	for _, svc := range cfg.Services {
		receive, send := hasProxyProtocolMetadata(svc.Metadata), hasProxyProtocolMetadata(svc.Handler.Metadata)
		if !receive && !send && strings.TrimSpace(svc.Handler.Chain) == "" {
			continue
		}
		targets := make([]string, 0, max(len(svc.Forwarder.Nodes), 1))
		for _, n := range svc.Forwarder.Nodes {
			targets = append(targets, fmt.Sprintf("%s@%s", emptyDash(n.Name), emptyDash(n.Addr)))
		}
		if len(targets) == 0 {
			targets = append(targets, "-")
		}
		lines = append(lines, fmt.Sprintf("service=%s addr=%s listener=%s handler=%s chain=%s acceptProxy=%v sendProxy=%v targets=%s",
			emptyDash(svc.Name), emptyDash(svc.Addr), emptyDash(svc.Listener.Type), emptyDash(svc.Handler.Type), emptyDash(svc.Handler.Chain), receive, send, strings.Join(targets, ",")))
	}
	for _, chain := range cfg.Chains {
		for _, hop := range chain.Hops {
			hopSend, nodeSend := hasProxyProtocolMetadata(hop.Metadata), false
			targets := make([]string, 0, len(hop.Nodes))
			for _, n := range hop.Nodes {
				nodeSend = nodeSend || hasProxyProtocolMetadata(n.Metadata)
				targets = append(targets, fmt.Sprintf("%s@%s", emptyDash(n.Name), emptyDash(n.Addr)))
			}
			if hopSend || nodeSend {
				lines = append(lines, fmt.Sprintf("chain=%s hop=%s sendProxy=%v hopProxy=%v nodeProxy=%v nodes=%s",
					emptyDash(chain.Name), emptyDash(hop.Name), hopSend || nodeSend, hopSend, nodeSend, strings.Join(targets, ",")))
			}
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
		t := strings.ToLower(strings.TrimSpace(v))
		return t != "" && t != "0" && t != "false"
	default:
		return value != nil
	}
}

func emptyDash(v string) string {
	if v = strings.TrimSpace(v); v == "" {
		return "-"
	}
	return v
}

func actionCommandSignature(a action) string {
	h := fnv.New64a()
	write := func(value string) {
		_, _ = h.Write([]byte(value))
		_, _ = h.Write([]byte{0})
	}
	writeJSON := func(prefix string, v any) {
		if raw, err := json.Marshal(v); err == nil {
			write(prefix + string(raw))
		}
	}
	for _, field := range []string{
		a.Op, a.StatusType, a.ForwardType, strings.TrimSpace(a.RuntimeBackendForwardType),
		strconv.Itoa(a.RuleID), strconv.Itoa(a.TunnelID), strconv.Itoa(a.SourcePort),
		strings.TrimSpace(a.TargetIP), strconv.Itoa(a.TargetPort), normalizeRuntimeProtocol(a.Protocol), strings.TrimSpace(a.NetworkInterface),
	} {
		write(field)
	}
	if a.PortForward != nil {
		writeJSON("port-forward:", a.PortForward)
	}
	if len(a.PortAccessLimits) > 0 {
		writeJSON("", a.PortAccessLimits)
	}
	if len(a.IPAccessLimits) > 0 {
		writeJSON("ip-access-limits:", a.IPAccessLimits)
	}
	if len(a.ConnectionLimits) > 0 {
		writeJSON("connection-limits:", a.ConnectionLimits)
	}
	if a.ForceRuntimeSync {
		write("force-runtime-sync")
	}
	for _, cfg := range a.ManagedConfigs {
		writeJSON("", cfg)
	}
	if a.Failover != nil {
		writeJSON("", a.Failover)
	}
	return strconv.FormatUint(h.Sum64(), 16)
}

func logActionPortHandoff(a action) {
	if a.SourcePort <= 0 {
		return
	}
	port := strconv.Itoa(a.SourcePort)
	localRuleID, localFT := readRuleIDByPort(port), readForwardTypeByPort(port)
	if localRuleID <= 0 && localFT == "" {
		return
	}
	if a.Op == "apply" && (localRuleID != a.RuleID || (localFT != "" && localFT != a.ForwardType)) {
		logf("runtime handoff port=%d oldRule=%d oldForwardType=%s newRule=%d newForwardType=%s tunnel=%d", a.SourcePort, localRuleID, localFT, a.RuleID, a.ForwardType, a.TunnelID)
	} else if a.Op == "remove" {
		logf("runtime remove port=%d localRule=%d localForwardType=%s rule=%d forwardType=%s tunnel=%d", a.SourcePort, localRuleID, localFT, a.RuleID, a.ForwardType, a.TunnelID)
	}
}

type staleRuntimeCleanupResult struct {
	ok bool
}

func sharedRuntimeOwnerTransition(a action, prev *localActionRuntimeSnapshot) (string, string, bool) {
	if prev == nil || !prev.valid {
		return "", "", false
	}
	prevOwner, desiredOwner := sharedRuntimeOwnerForForwardType(prev.forwardType), sharedRuntimeOwnerForAction(a)
	return prevOwner, desiredOwner, prevOwner != "" && prevOwner != desiredOwner
}

func previousSharedRuntimeServiceNames(prev *localActionRuntimeSnapshot, listenPort int, protocol string) []string {
	if prev == nil || sharedRuntimeOwnerForForwardType(strings.TrimSpace(prev.forwardType)) != "gost-runtime-sync" {
		return nil
	}
	seen, services := map[string]bool{}, make([]string, 0, 2)
	add := func(name string) {
		if name = sanitizeServiceName(name); name != "" && !seen[name] {
			seen[name] = true
			services = append(services, name)
		}
	}
	for _, path := range managedGostConfigPathsForListenPortProtocol(listenPort, protocol) {
		add(managedGostServiceNameForConfig(path))
	}
	if len(services) > 0 {
		return services
	}
	candidates, fallback := []string{runtimeConfigPath}, runtimeServiceName
	if desiredGostRuntimeScope(strings.TrimSpace(prev.forwardType)) == desiredGostTunnelRuntimeScope {
		candidates, fallback = []string{tunnelRuntimeConfigPath}, tunnelRuntimeServiceName
		if !isNamedAgentInstance() {
			candidates = append(candidates, legacyTunnelRuntimeConfigPath, legacyTunnelConfigPath)
		}
	} else if !isNamedAgentInstance() {
		candidates = append(candidates, legacyRuntimeConfigPath, legacyGostConfigPath)
	}
	for _, path := range candidates {
		if managedRuntimeConfigUsesPort(path, listenPort) {
			add(managedGostServiceNameForConfig(path))
		}
	}
	if len(services) == 0 {
		add(fallback)
	}
	return services
}

func stopPreviousSharedRuntimeForHandoff(a action, prev *localActionRuntimeSnapshot, actionMessage *actionMessage) bool {
	prevOwner, desiredOwner, changed := sharedRuntimeOwnerTransition(a, prev)
	if !changed {
		return true
	}
	if prev.handoffState == nil {
		prev.handoffState = &actionHandoffState{}
	}
	proto := a.Protocol
	if prev.hasProtocol {
		proto = prev.protocol
	}
	for _, service := range previousSharedRuntimeServiceNames(prev, a.SourcePort, proto) {
		if !prev.handoffState.registerStoppedSharedService(service) {
			continue
		}
		logf("shared runtime handoff stopping old service=%s owner=%s desiredOwner=%s port=%d protocol=%s", service, prevOwner, desiredOwner, a.SourcePort, normalizeRuntimeProtocol(proto))
		if !stopManagedServiceProcessForHandoff(service) {
			actionMessage.set("shared runtime handoff failed stopping %s for port=%d", service, a.SourcePort)
			return false
		}
	}
	invalidateLocalRuntimeReadinessCache()
	oldAction := a
	oldAction.ForwardType, oldAction.Protocol = prev.forwardType, proto
	if !waitForActionListenPortFree(oldAction, 3*time.Second) {
		actionMessage.set("shared runtime handoff port still busy after stopping owner=%s port=%d protocol=%s", prevOwner, a.SourcePort, normalizeRuntimeProtocol(proto))
		logf("shared runtime handoff port still busy owner=%s desiredOwner=%s port=%d protocol=%s listeners=%s", prevOwner, desiredOwner, a.SourcePort, normalizeRuntimeProtocol(proto), listenPortOwnerSummary(a.SourcePort))
		return false
	}
	return true
}

func cleanupUnknownListenerIfNeeded(a action, listenPort int, requireManaged, wait bool) {
	if requireManaged && !actionUsesManagedListener(a) {
		return
	}
	if proto := gostRuntimeListenProtocol(a.ForwardType, a.Protocol); unknownManagedListenerCleanupNeeded(listenPort, proto) {
		cleanupUnknownManagedListener(strconv.Itoa(listenPort), listenPort, a.ForwardType, proto)
		if wait {
			waitForActionListenPortFree(a, 2*time.Second)
		}
	}
}

func cleanupUnknownAndBusyPort(a action, listenPort int, requireManaged, waitBeforeBusy bool) staleRuntimeCleanupResult {
	cleanupUnknownListenerIfNeeded(a, listenPort, requireManaged, waitBeforeBusy)
	cleanupGostRuntimeIfPortBusy(listenPort, gostRuntimeListenProtocol(a.ForwardType, a.Protocol))
	waitForActionListenPortFree(a, 2*time.Second)
	return staleRuntimeCleanupResult{ok: true}
}

func cleanupStaleRuntimeBeforeApply(cfg Config, a action, actionMessage *actionMessage, prev *localActionRuntimeSnapshot) staleRuntimeCleanupResult {
	if a.Op != "apply" || !validActionPort(a.SourcePort) {
		return staleRuntimeCleanupResult{ok: true}
	}
	if a.HandoffOnly && !stopPreviousSharedRuntimeForHandoff(a, prev, actionMessage) {
		return staleRuntimeCleanupResult{}
	}
	port := strconv.Itoa(a.SourcePort)
	if a.StatusType == "tunnel" && a.TunnelID > 0 {
		localTID, localFT := readTunnelIDByPort(port), readTunnelForwardTypeByPort(port)
		if shouldUsePreviousTunnelRuntime(a, localTID, localFT, prev) {
			localTID, localFT = prev.tunnelID, prev.forwardType
			logf("tunnel runtime cleanup uses queued owner snapshot port=%d oldTunnel=%d oldForwardType=%s", a.SourcePort, localTID, localFT)
		}
		if localTID <= 0 && localFT == "" {
			return cleanupUnknownAndBusyPort(a, a.SourcePort, true, true)
		}
		if localTID == a.TunnelID && (localFT == "" || localFT == a.ForwardType) {
			if !desiredActionLocalRuntimeReady(a) {
				cleanupUnknownListenerIfNeeded(a, a.SourcePort, true, true)
			}
			return staleRuntimeCleanupResult{ok: true}
		}
		logf("tunnel runtime cleanup before apply port=%d oldTunnel=%d oldForwardType=%s newTunnel=%d newForwardType=%s", a.SourcePort, localTID, localFT, a.TunnelID, a.ForwardType)
		cleanupAllPortForwardBackends(0, a.SourcePort, a.Protocol)
		waitForActionListenPortFree(a, 2*time.Second)
		removeTunnelStateByPort(port)
		return staleRuntimeCleanupResult{ok: true}
	}
	if a.RuleID <= 0 {
		return staleRuntimeCleanupResult{ok: true}
	}
	localRuleID, localFT, localRuleTID := readRuleIDByPort(port), readForwardTypeByPort(port), readRuleTunnelIDByPort(port)
	_, _, localProto, hasLocalProto := readTargetInfo(port)
	if shouldUsePreviousRuleRuntime(a, localRuleID, localFT, localRuleTID, localProto, hasLocalProto, prev) {
		localRuleID, localFT, localRuleTID, localProto, hasLocalProto = prev.ruleID, prev.forwardType, prev.tunnelID, prev.protocol, prev.hasProtocol
		logf("rule runtime cleanup uses queued owner snapshot port=%d oldRule=%d oldTunnel=%d oldForwardType=%s", a.SourcePort, localRuleID, localRuleTID, localFT)
	}
	if localRuleID <= 0 && localFT == "" {
		return cleanupUnknownAndBusyPort(a, a.SourcePort, true, true)
	}
	if !isGuardedBackendAction(a) && strings.TrimSpace(a.ForwardType) != "guard" {
		stopProtocolGuardsBlockingPort(a.SourcePort, a.Protocol)
	}
	if localRuleID == a.RuleID && (localRuleTID <= 0 || localRuleTID == a.TunnelID) && (localFT == "" || desiredActionForwardTypeCompatible(localFT, a)) {
		cleanupType := localFT
		if cleanupType == "guard" && isGuardedBackendAction(a) {
			cleanupType = a.ForwardType
		}
		if hasLocalProto && normalizeRuntimeProtocol(localProto) == "both" && normalizeRuntimeProtocol(a.Protocol) != "both" {
			droppedProto := "udp"
			if normalizeRuntimeProtocol(a.Protocol) == "udp" {
				droppedProto = "tcp"
			}
			if cleanupManagedRuleProtocol(cleanupType, effectiveActionListenPort(a), droppedProto) {
				invalidateLocalRuntimeReadinessCache()
				droppedAction := a
				droppedAction.Protocol = droppedProto
				waitForActionListenPortFree(droppedAction, 2*time.Second)
			}
		}
		if desiredActionLocalRuntimeReady(a) {
			return staleRuntimeCleanupResult{ok: true}
		}
		if hasLocalProto && normalizeRuntimeProtocol(localProto) != normalizeRuntimeProtocol(a.Protocol) {
			if cleanupManagedRuleProtocol(cleanupType, effectiveActionListenPort(a), localProto) {
				waitForActionListenPortFree(a, 2*time.Second)
			}
		}
		cleanupUnknownListenerIfNeeded(a, effectiveActionListenPort(a), true, true)
		return staleRuntimeCleanupResult{ok: true}
	}
	if localRuleID > 0 && localRuleID != a.RuleID && hasLocalProto && !runtimeProtocolsOverlap(localProto, a.Protocol) {
		return cleanupUnknownAndBusyPort(a, effectiveActionListenPort(a), false, false)
	}
	logf("runtime cleanup before apply port=%d oldRule=%d oldForwardType=%s newRule=%d newForwardType=%s", a.SourcePort, localRuleID, localFT, a.RuleID, a.ForwardType)
	if isGuardedBackendAction(a) {
		if listenPort := effectiveActionListenPort(a); !isPortOwnedByAnotherActiveRule(a.RuleID, listenPort) {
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

func targetReadyWithOverride(a action, override []bool) bool {
	if len(override) > 0 {
		return override[0]
	}
	return desiredActionLocalRuntimeReady(a)
}

func shouldUsePreviousTunnelRuntime(a action, localTunnelID int, localForwardType string, prev *localActionRuntimeSnapshot, targetReadyOverride ...bool) bool {
	return prev != nil && prev.valid && prev.tunnel &&
		!tunnelActionNeedsPreRuntimeHandoff(a, localTunnelID, localForwardType) &&
		tunnelActionNeedsPreRuntimeHandoff(a, prev.tunnelID, prev.forwardType) &&
		!targetReadyWithOverride(a, targetReadyOverride)
}

func shouldUsePreviousRuleRuntime(a action, localRuleID int, localForwardType string, localTunnelID int, localProtocol string, hasLocalProtocol bool, prev *localActionRuntimeSnapshot, targetReadyOverride ...bool) bool {
	return prev != nil && prev.valid && !prev.tunnel &&
		!ruleActionNeedsPreRuntimeHandoff(a, localRuleID, localForwardType, localTunnelID, localProtocol, hasLocalProtocol) &&
		ruleActionNeedsPreRuntimeHandoff(a, prev.ruleID, prev.forwardType, prev.tunnelID, prev.protocol, prev.hasProtocol) &&
		!targetReadyWithOverride(a, targetReadyOverride)
}

func actionUsesManagedListener(a action) bool {
	switch strings.TrimSpace(a.ForwardType) {
	case "realm", "socat", "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop":
		return true
	default:
		return false
	}
}

func cleanupUnknownManagedListener(port string, listenPort int, forwardType, protocol string) {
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
	p, seen, names := strconv.Itoa(port), map[string]bool{}, []string{}
	add := func(items ...string) {
		for _, n := range items {
			if !seen[n] {
				seen[n] = true
				names = append(names, n)
			}
		}
	}
	for _, proto := range runtimeProtocols(protocol) {
		if proto == "udp" {
			add("justforward-socat-udp-"+p, "justforward-realm-udp-"+p, "justforward-realm-both-"+p)
		} else {
			add("justforward-socat-"+p, "justforward-socat-tcp-"+p, "justforward-realm-"+p, "justforward-realm-tcp-"+p, "justforward-realm-both-"+p)
		}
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
		handled = true
		if managedRuntimeConfigUsesPortProtocol(configPath, port, protocol) {
			logf("runtime cleanup keeps shared %s for busy port=%d protocol=%s config=%s", svcName, port, protocol, configPath)
			continue
		}
		if addrs, ok := readGostRuntimeServiceAddrs(configPath); !ok || len(addrs) > 0 {
			logf("runtime cleanup restarting %s for stale gost listener port=%d protocol=%s config=%s", svcName, port, protocol, configPath)
			restartManagedService(svcName)
		} else {
			logf("runtime cleanup stopping %s for stale gost listener port=%d protocol=%s config=%s", svcName, port, protocol, configPath)
			cleanupManagedService(svcName)
		}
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

func managedRuntimeConfigUsesPortProtocol(path string, port int, protocol string) bool {
	listens, ok := readGostRuntimeServiceListens(path)
	if !ok {
		return false
	}
	protocol = normalizeRuntimeProtocol(protocol)
	for _, l := range listens {
		if addrUsesPort(l.Addr, port) && normalizeRuntimeProtocol(l.Protocol) == protocol {
			return true
		}
	}
	return false
}

type runtimeListenConfig struct {
	Addr, Protocol string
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
	if json.Unmarshal(b, &cfg) != nil {
		return nil, false
	}
	listens := make([]runtimeListenConfig, 0, len(cfg.Services))
	for _, svc := range cfg.Services {
		proto := strings.TrimSpace(svc.Listener.Type)
		if proto == "" {
			if strings.HasPrefix(strings.ToLower(strings.TrimSpace(svc.Addr)), "udp://") {
				proto = "udp"
			} else {
				proto = "tcp"
			}
		}
		listens = append(listens, runtimeListenConfig{Addr: svc.Addr, Protocol: proto})
	}
	return listens, true
}

func readGostRuntimeServiceAddrs(path string) ([]string, bool) {
	listens, ok := readGostRuntimeServiceListens(path)
	if !ok {
		return nil, false
	}
	addrs := make([]string, len(listens))
	for i, l := range listens {
		addrs[i] = l.Addr
	}
	return addrs, true
}

func addrUsesPort(addr string, port int) bool {
	text := strings.TrimSpace(addr)
	if text == "" || port <= 0 {
		return false
	}
	portText := strconv.Itoa(port)
	if text == ":"+portText {
		return true
	}
	_, rawPort, err := net.SplitHostPort(text)
	if err != nil {
		return strings.HasSuffix(text, ":"+portText)
	}
	value, err := strconv.Atoi(rawPort)
	return err == nil && value == port
}

type managedRuntimeConfigEntry struct {
	path, service string
}

func managedGostConfigPathsForListenPortProtocol(port int, protocol string) []string {
	paths := map[string]bool{}
	for _, pid := range listenPortOwnerPIDsForProtocol(port, protocol) {
		if cmdline, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline"); err == nil {
			cmd := strings.ReplaceAll(string(cmdline), "\x00", " ")
			for _, item := range managedRuntimeConfigs() {
				if strings.Contains(cmd, item.path) {
					paths[item.path] = true
				}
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

func managedRuntimeConfigs() []managedRuntimeConfigEntry {
	base := []managedRuntimeConfigEntry{{runtimeConfigPath, runtimeServiceName}, {tunnelRuntimeConfigPath, tunnelRuntimeServiceName}}
	if isNamedAgentInstance() {
		return base
	}
	return append(base,
		managedRuntimeConfigEntry{legacyRuntimeConfigPath, runtimeServiceName},
		managedRuntimeConfigEntry{legacyTunnelRuntimeConfigPath, tunnelRuntimeServiceName},
		managedRuntimeConfigEntry{legacyGostConfigPath, legacyGostServiceName},
		managedRuntimeConfigEntry{legacyTunnelConfigPath, legacyTunnelServiceName},
	)
}

func shouldReportActionStatus(a action) bool { return a.ReportStatus == nil || *a.ReportStatus }
