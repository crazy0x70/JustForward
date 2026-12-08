package main

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type hostFirewallPortSpec struct {
	Proto string
	Port  int
}

type hostFirewallState struct {
	UfwInstalled               bool
	UfwActive                  bool
	FirewalldInstalled         bool
	FirewalldActive            bool
	IptablesInputRestrictiveV4 bool
	IptablesInputRestrictiveV6 bool
	IptablesFwdRestrictiveV4   bool
	IptablesFwdRestrictiveV6   bool
	ExternalNftInputChains     []nftChainRef
	ExternalNftForwardChainsV4 []nftChainRef
	ExternalNftForwardChainsV6 []nftChainRef

	iptInputListV4  string
	iptInputListV6  string
	nftRuleset      string
	nftAvailable    bool
	iptV4Available  bool
	iptV6Available  bool
	iptV4Binary     string
	iptV6Binary     string
	nftBinary       string
}

const hostFirewallCacheTTL = 30 * time.Second

var (
	hostFirewallMu             sync.Mutex
	hostFirewallGOOS           = runtime.GOOS
	hostFirewallStatusExec     = runHostFirewallStatusCommand
	hostFirewallLookPath       = exec.LookPath
	hostFirewallIsExecutable   = isExecutableFile
	hostFirewallLogMu          sync.Mutex
	lastHostFirewallSummary    string
	lastHostFirewallReconcile  time.Time
	hostFirewallCacheValid     bool
	lastHostFirewallDesiredKey string
	hostFirewallHasActiveRules bool
	hostFirewallIptChainKnown  = map[string]bool{}
	realmTomlBoolFieldPattern  = regexp.MustCompile(`(?im)^\s*(use_udp|no_tcp)\s*=\s*(true|false)\s*$`)
)

func runHostFirewallStatusCommand(ctx context.Context, binary string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Env = append(envWithoutProxyVars(os.Environ()), "LC_ALL=C", "LANG=C")
	return cmd.CombinedOutput()
}

func resolveUfwExecutable() (string, bool) {
	return resolveExecutableWithFallback(hostFirewallLookPath, hostFirewallIsExecutable, "ufw", "/usr/sbin/ufw", "/sbin/ufw")
}

func resolveFirewallCmdExecutable() (string, bool) {
	return resolveExecutableWithFallback(hostFirewallLookPath, hostFirewallIsExecutable, "firewall-cmd", "/usr/bin/firewall-cmd", "/bin/firewall-cmd")
}

func jfHostFirewallJumpComment() string {
	return jfHostFwCommentPrefix + "input"
}

func jfHostFirewallPortComment(proto string, port int) string {
	return fmt.Sprintf("%s%s-%d", jfHostFwCommentPrefix, proto, port)
}

func iptablesLineIsRestrictiveInput(line string, ufwActive bool) bool {
	if line == "-P INPUT DROP" || line == "-P INPUT REJECT" {
		return true
	}
	if !strings.HasPrefix(line, "-A INPUT ") {
		return false
	}
	return strings.Contains(line, " -j DROP") ||
		strings.Contains(line, " -j REJECT") ||
		strings.Contains(line, " -j ufw-reject-input") ||
		strings.Contains(line, " -j IN_public") ||
		strings.Contains(line, " -j FIREWALLD") ||
		(ufwActive && strings.Contains(line, " -j ufw-before-input"))
}

func iptablesFilterInputIsRestrictive(listOutput string, ufwActive bool) bool {
	for _, rawLine := range strings.Split(listOutput, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if iptablesLineIsRestrictiveInput(line, ufwActive) {
			return true
		}
	}
	return false
}

func extractIptablesRuleComment(line string) string {
	fields := splitIptablesRuleFields(line)
	for i := 0; i+1 < len(fields); i++ {
		if fields[i] == "--comment" {
			return fields[i+1]
		}
	}
	return ""
}

func iptablesRuleHasJumpTarget(line, chainName string) bool {
	fields := splitIptablesRuleFields(line)
	for i := 0; i+1 < len(fields); i++ {
		if fields[i] == "-j" && fields[i+1] == chainName {
			return true
		}
	}
	return false
}

func iptablesInputJumpStatus(inputList, chainName, jumpComment string, ufwActive bool) (present bool, needsReposition bool) {
	sawRestrictive := false
	for _, rawLine := range strings.Split(inputList, "\n") {
		line := strings.TrimSpace(rawLine)
		if !strings.HasPrefix(line, "-A INPUT ") {
			continue
		}
		if extractIptablesRuleComment(line) == jumpComment || iptablesRuleHasJumpTarget(line, chainName) {
			present = true
			if sawRestrictive {
				needsReposition = true
			}
			continue
		}
		if iptablesLineIsRestrictiveInput(line, ufwActive) {
			sawRestrictive = true
		}
	}
	return present, needsReposition
}

func findRestrictiveExternalNftInputChains(ruleset string, skipIptV4, skipIptV6 bool) []nftChainRef {
	var out []nftChainRef
	for _, ch := range parseNftRulesetChains(ruleset) {
		if ch.Family != "inet" && ch.Family != "ip" && ch.Family != "ip6" {
			continue
		}
		if isJustForwardOwnedNftTable(ch.Table) {
			continue
		}
		if skipIptV4 && ch.Family == "ip" && ch.Table == "filter" && ch.Chain == "INPUT" {
			continue
		}
		if skipIptV6 && ch.Family == "ip6" && ch.Table == "filter" && ch.Chain == "INPUT" {
			continue
		}
		if !strings.Contains(ch.Body, "type filter hook input") {
			continue
		}
		if strings.Contains(ch.Body, "policy drop") || nftChainHasDropOrReject(ch.Body) {
			out = append(out, ch)
		}
	}
	return out
}

func detectHostFirewallState() hostFirewallState {
	state := hostFirewallState{}
	if hostFirewallGOOS != "linux" {
		return state
	}

	if ufwBin, ok := resolveUfwExecutable(); ok {
		state.UfwInstalled = true
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		out, err := hostFirewallStatusExec(ctx, ufwBin, "status")
		cancel()
		if err == nil && strings.Contains(strings.ToLower(string(out)), "status: active") {
			state.UfwActive = true
		}
	}

	if fwCmdBin, ok := resolveFirewallCmdExecutable(); ok {
		state.FirewalldInstalled = true
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		out, err := hostFirewallStatusExec(ctx, fwCmdBin, "--state")
		cancel()
		if err == nil && strings.TrimSpace(strings.ToLower(string(out))) == "running" {
			state.FirewalldActive = true
		}
	} else if hostFirewallIsExecutable("/usr/sbin/firewalld") {
		state.FirewalldInstalled = true
	}

	if iptBin, ok := resolveExecutableWithFallback(hostFirewallLookPath, hostFirewallIsExecutable, "iptables", "/usr/sbin/iptables", "/sbin/iptables"); ok {
		state.iptV4Available = true
		state.iptV4Binary = iptBin
		if out, err := iptablesExec(iptBin, "-t", "filter", "-S", "INPUT"); err == nil {
			text := string(out)
			state.iptInputListV4 = text
			if strings.Contains(text, "-j ufw-before-input") && (strings.Contains(text, "-P INPUT DROP") || strings.Contains(text, "-j ufw-reject-input")) {
				state.UfwActive = true
			}
			if strings.Contains(text, "IN_public") || strings.Contains(text, "FIREWALLD") {
				state.FirewalldActive = true
			}
			state.IptablesInputRestrictiveV4 = iptablesFilterInputIsRestrictive(text, state.UfwActive)
		}
		if out, err := iptablesExec(iptBin, "-t", "filter", "-S", "FORWARD"); err == nil {
			state.IptablesFwdRestrictiveV4 = iptablesFilterForwardIsRestrictive(string(out))
		}
	}

	if hostSupportsIPv6Fn() {
		if ip6tBin, ok := resolveExecutableWithFallback(hostFirewallLookPath, hostFirewallIsExecutable, "ip6tables", "/usr/sbin/ip6tables", "/sbin/ip6tables"); ok {
			state.iptV6Available = true
			state.iptV6Binary = ip6tBin
			if out, err := iptablesExec(ip6tBin, "-t", "filter", "-S", "INPUT"); err == nil {
				text := string(out)
				state.iptInputListV6 = text
				state.IptablesInputRestrictiveV6 = iptablesFilterInputIsRestrictive(text, state.UfwActive)
			}
			if out, err := iptablesExec(ip6tBin, "-t", "filter", "-S", "FORWARD"); err == nil {
				state.IptablesFwdRestrictiveV6 = iptablesFilterForwardIsRestrictive(string(out))
			}
		}
	}

	if nftBin, ok := resolveExecutableWithFallback(hostFirewallLookPath, hostFirewallIsExecutable, "nft", "/usr/sbin/nft", "/sbin/nft"); ok {
		state.nftAvailable = true
		state.nftBinary = nftBin
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		out, err := forwardExecCommand(ctx, nftBin, "-a", "list", "ruleset")
		cancel()
		if err == nil && len(out) > 0 {
			text := string(out)
			state.nftRuleset = text
			if strings.Contains(text, "table inet firewalld") || strings.Contains(text, "table ip firewalld") {
				state.FirewalldActive = true
			}
			state.ExternalNftInputChains = findRestrictiveExternalNftInputChains(text, state.IptablesInputRestrictiveV4 || state.UfwActive, state.IptablesInputRestrictiveV6 || state.UfwActive)
			state.ExternalNftForwardChainsV4 = findRestrictiveExternalNftForwardChains(text, "ip", state.IptablesFwdRestrictiveV4)
			state.ExternalNftForwardChainsV6 = findRestrictiveExternalNftForwardChains(text, "ip6", state.IptablesFwdRestrictiveV6)
		}
	}

	logHostFirewallStateChange(state)
	return state
}

func formatHostFirewallToolStatus(installed, active bool) string {
	switch {
	case active && installed:
		return "installed(active)"
	case active:
		return "active"
	case installed:
		return "installed(inactive)"
	default:
		return "missing"
	}
}

func formatHostFirewallFamilyFlags(v4, v6 bool) string {
	switch {
	case v4 && v6:
		return "v4,v6"
	case v4:
		return "v4"
	case v6:
		return "v6"
	default:
		return "none"
	}
}

func logHostFirewallStateChange(state hostFirewallState) {
	summary := fmt.Sprintf(
		"ufw=%s firewalld=%s restrictiveInput=%s restrictiveForward=%s nftInputChains=%d nftForwardChains=%d",
		formatHostFirewallToolStatus(state.UfwInstalled, state.UfwActive),
		formatHostFirewallToolStatus(state.FirewalldInstalled, state.FirewalldActive),
		formatHostFirewallFamilyFlags(state.IptablesInputRestrictiveV4, state.IptablesInputRestrictiveV6),
		formatHostFirewallFamilyFlags(state.IptablesFwdRestrictiveV4, state.IptablesFwdRestrictiveV6),
		len(state.ExternalNftInputChains),
		len(state.ExternalNftForwardChainsV4)+len(state.ExternalNftForwardChainsV6),
	)
	hostFirewallLogMu.Lock()
	changed := summary != lastHostFirewallSummary
	if changed {
		lastHostFirewallSummary = summary
	}
	hostFirewallLogMu.Unlock()
	if changed {
		logf("host firewall status: %s", summary)
	}
}

func isLoopbackBindHost(host string) bool {
	cleaned := cleanForwardHost(host)
	if cleaned == "" || cleaned == "0.0.0.0" || cleaned == "::" || cleaned == "::0" || cleaned == "*" {
		return false
	}
	if strings.EqualFold(cleaned, "localhost") {
		return true
	}
	ip := net.ParseIP(cleaned)
	return ip != nil && ip.IsLoopback()
}

func extractPublicListenPort(addr string) (int, bool) {
	trimmed := strings.TrimSpace(addr)
	if trimmed == "" {
		return 0, false
	}
	if idx := strings.Index(trimmed, "://"); idx >= 0 {
		trimmed = trimmed[idx+3:]
	}
	if strings.HasPrefix(trimmed, ":") {
		port, err := strconv.Atoi(trimmed[1:])
		return port, err == nil && port >= 1 && port <= 65535
	}
	host, portStr, err := net.SplitHostPort(trimmed)
	if err != nil {
		return 0, false
	}
	if isLoopbackBindHost(host) {
		return 0, false
	}
	port, err := strconv.Atoi(portStr)
	return port, err == nil && port >= 1 && port <= 65535
}

func gostListenerHostFirewallProtos(listenerType string) []string {
	switch strings.ToLower(strings.TrimSpace(listenerType)) {
	case "rtcp", "rudp":
		// Reverse-tunnel remote listeners bind on the remote endpoint, not locally.
		return nil
	case "udp", "quic", "kcp", "dtls":
		return []string{"udp"}
	case "tcp", "tls", "mtls", "mtcp", "ws", "wss", "mws", "mwss", "grpc", "h2", "h2c", "ssh", "sshd", "relay", "obfs4":
		return []string{"tcp"}
	default:
		return []string{"tcp", "udp"}
	}
}

func collectRealmTomlFirewallPorts(data string, fallbackProto string, add func(int, string)) {
	proto := strings.TrimSpace(fallbackProto)
	useUDPSet, useUDP := false, false
	noTCPSet, noTCP := false, false
	for _, m := range realmTomlBoolFieldPattern.FindAllStringSubmatch(data, -1) {
		if len(m) != 3 {
			continue
		}
		val := strings.EqualFold(m[2], "true")
		switch strings.ToLower(m[1]) {
		case "use_udp":
			useUDPSet, useUDP = true, val
		case "no_tcp":
			noTCPSet, noTCP = true, val
		}
	}
	if useUDPSet || noTCPSet {
		switch {
		case noTCP && useUDP:
			proto = "udp"
		case !noTCP && useUDP:
			proto = "both"
		case !noTCP && !useUDP:
			proto = "tcp"
		default:
			return
		}
	}
	if proto == "" {
		proto = "tcp"
	}
	for _, m := range realmTomlListenLinePattern.FindAllStringSubmatch(data, -1) {
		if len(m) >= 2 {
			if port, valid := extractPublicListenPort(m[1]); valid {
				add(port, proto)
			}
		}
	}
}

func isSocatLoopbackListenArgs(args []string) bool {
	if len(args) == 0 {
		return false
	}
	lower := strings.ToLower(args[0])
	idx := strings.Index(lower, "bind=")
	if idx < 0 {
		return false
	}
	rest := lower[idx+len("bind="):]
	if comma := strings.IndexByte(rest, ','); comma >= 0 {
		rest = rest[:comma]
	}
	return isLoopbackBindHost(rest)
}

func collectManagedHostFirewallPorts() []hostFirewallPortSpec {
	seen := map[hostFirewallPortSpec]bool{}
	add := func(port int, proto string) {
		if port < 1 || port > 65535 {
			return
		}
		for _, p := range expandForwardProtocols(proto) {
			seen[hostFirewallPortSpec{Proto: p, Port: port}] = true
		}
	}
	addRuleState := func(r localRuleState) {
		port := parseStatePort(r.Port)
		ft := strings.ToLower(strings.TrimSpace(r.ForwardType))
		switch ft {
		case "iptables", "nftables":
			if isLoopbackBindHost(r.TargetIP) && r.TargetPort >= 1 && r.TargetPort <= 65535 {
				add(r.TargetPort, r.Protocol)
			}
		case "realm", "socat", "gost", "gost-tunnel", "gost-tunnel-exit", "gost-tunnel-hop", "guard", "":
			add(port, r.Protocol)
		}
	}

	for _, state := range desiredRunningRuleStatesSnapshot() {
		addRuleState(state)
	}
	for _, state := range readLocalRuleStates() {
		addRuleState(state)
	}

	for _, rule := range rustDataplane.activeGuardRules() {
		add(rule.ListenPort, rule.Protocol)
	}

	protocolGuardMu.Lock()
	for _, srv := range protocolGuards {
		if srv != nil {
			add(srv.rule.ListenPort, srv.rule.Protocol)
		}
	}
	protocolGuardMu.Unlock()

	failoverMu.Lock()
	for _, proxy := range failoverProxies {
		if proxy == nil {
			continue
		}
		proxy.mu.Lock()
		listenPort := proxy.spec.ListenPort
		bindAddr := proxy.spec.BindAddress
		proto := strings.TrimSpace(proxy.spec.Protocol)
		proxy.mu.Unlock()
		if proto == "" {
			proto = "tcp"
		}
		if !isLoopbackBindHost(bindAddr) {
			add(listenPort, proto)
		}
	}
	failoverMu.Unlock()

	for _, cfgPath := range []string{runtimeConfigPath, tunnelRuntimeConfigPath} {
		listens, ok := readGostRuntimeServiceListens(cfgPath)
		if !ok {
			continue
		}
		for _, listen := range listens {
			if port, valid := extractPublicListenPort(listen.Addr); valid {
				for _, proto := range gostListenerHostFirewallProtos(listen.Protocol) {
					seen[hostFirewallPortSpec{Proto: proto, Port: port}] = true
				}
			}
		}
	}

	if entries, err := os.ReadDir(managedRealmConfigDir); err == nil {
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			if match := realmPortConfigFilePattern.FindStringSubmatch(entry.Name()); len(match) == 3 {
				data, readErr := os.ReadFile(managedRealmConfigDir + "/" + entry.Name())
				if readErr == nil && len(data) > 0 {
					collectRealmTomlFirewallPorts(string(data), match[2], add)
				} else if port, err := strconv.Atoi(match[1]); err == nil {
					add(port, match[2])
				}
			}
		}
	}
	if data, err := os.ReadFile(realmTunnelExitConfigPath); err == nil && len(data) > 0 {
		collectRealmTomlFirewallPorts(string(data), "tcp", add)
	}

	supervisedSocatPorts := map[int]bool{}
	processSupervisor.mu.Lock()
	for name, proc := range processSupervisor.processes {
		if proc == nil || !proc.isRunning() {
			continue
		}
		kind, proto, port, ok := parseManagedPerPortServiceName(name)
		if !ok || kind != "socat" {
			continue
		}
		supervisedSocatPorts[port] = true
		if !isSocatLoopbackListenArgs(proc.args) {
			add(port, proto)
		}
	}
	processSupervisor.mu.Unlock()

	ownedSocatPortsMu.RLock()
	for port := range ownedSocatPortsMem {
		if !supervisedSocatPorts[port] {
			add(port, "both")
		}
	}
	ownedSocatPortsMu.RUnlock()

	out := make([]hostFirewallPortSpec, 0, len(seen))
	for spec := range seen {
		out = append(out, spec)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Port != out[j].Port {
			return out[i].Port < out[j].Port
		}
		return out[i].Proto < out[j].Proto
	})
	return out
}

func collectDesiredHostFirewallPorts(extraPorts ...hostFirewallPortSpec) ([]hostFirewallPortSpec, string) {
	desiredMap := map[hostFirewallPortSpec]bool{}
	for _, spec := range collectManagedHostFirewallPorts() {
		desiredMap[spec] = true
	}
	for _, spec := range extraPorts {
		if spec.Port >= 1 && spec.Port <= 65535 {
			for _, p := range expandForwardProtocols(spec.Proto) {
				desiredMap[hostFirewallPortSpec{Proto: p, Port: spec.Port}] = true
			}
		}
	}
	desired := make([]hostFirewallPortSpec, 0, len(desiredMap))
	for spec := range desiredMap {
		desired = append(desired, spec)
	}
	sort.Slice(desired, func(i, j int) bool {
		if desired[i].Port != desired[j].Port {
			return desired[i].Port < desired[j].Port
		}
		return desired[i].Proto < desired[j].Proto
	})
	return desired, formatHostFirewallDesiredKey(desired)
}

func formatHostFirewallDesiredKey(desired []hostFirewallPortSpec) string {
	if len(desired) == 0 {
		return ""
	}
	var b strings.Builder
	for i, spec := range desired {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(spec.Proto)
		b.WriteByte(':')
		b.WriteString(strconv.Itoa(spec.Port))
	}
	return b.String()
}

func reconcileHostFirewallPorts(extraPorts ...hostFirewallPortSpec) {
	if hostFirewallGOOS != "linux" {
		return
	}
	desired, desiredKey := collectDesiredHostFirewallPorts(extraPorts...)
	hostFirewallMu.Lock()
	defer hostFirewallMu.Unlock()
	reconcileHostFirewallPortsLocked(desired, desiredKey)
}

func reconcileHostFirewallPortsIfChanged(extraPorts ...hostFirewallPortSpec) {
	if hostFirewallGOOS != "linux" {
		return
	}
	desired, desiredKey := collectDesiredHostFirewallPorts(extraPorts...)
	hostFirewallMu.Lock()
	defer hostFirewallMu.Unlock()
	if hostFirewallCacheValid &&
		desiredKey == lastHostFirewallDesiredKey &&
		!lastHostFirewallReconcile.IsZero() &&
		time.Since(lastHostFirewallReconcile) < hostFirewallCacheTTL {
		return
	}
	reconcileHostFirewallPortsLocked(desired, desiredKey)
}

func maybeReconcileHostFirewallPeriodic(interval time.Duration) {
	if hostFirewallGOOS != "linux" || interval <= 0 {
		return
	}
	hostFirewallMu.Lock()
	if !lastHostFirewallReconcile.IsZero() && time.Since(lastHostFirewallReconcile) < interval {
		hostFirewallMu.Unlock()
		return
	}
	hostFirewallMu.Unlock()

	desired, desiredKey := collectDesiredHostFirewallPorts()
	hostFirewallMu.Lock()
	defer hostFirewallMu.Unlock()
	if !lastHostFirewallReconcile.IsZero() && time.Since(lastHostFirewallReconcile) < interval {
		return
	}
	if desiredKey == "" && hostFirewallCacheValid && lastHostFirewallDesiredKey == "" && !hostFirewallHasActiveRules {
		lastHostFirewallReconcile = time.Now()
		return
	}
	reconcileHostFirewallPortsLocked(desired, desiredKey)
}

func reconcileHostFirewallPortsLocked(desired []hostFirewallPortSpec, desiredKey string) {
	lastHostFirewallReconcile = time.Now()
	state := detectHostFirewallState()

	allOK := true
	hasActive := false
	if state.iptV4Available {
		ok, active := reconcileIptablesHostFirewallInput(state.iptV4Binary, state.iptInputListV4, state.IptablesInputRestrictiveV4 || state.UfwActive, state.UfwActive, desired)
		allOK = allOK && ok
		hasActive = hasActive || active
	}
	if state.iptV6Available {
		ok, active := reconcileIptablesHostFirewallInput(state.iptV6Binary, state.iptInputListV6, state.IptablesInputRestrictiveV6 || state.UfwActive, state.UfwActive, desired)
		allOK = allOK && ok
		hasActive = hasActive || active
	}
	if state.nftAvailable && state.nftRuleset != "" {
		ok, active := reconcileNftHostFirewallInput(state.nftBinary, state.ExternalNftInputChains, desired)
		allOK = allOK && ok
		hasActive = hasActive || active

		// Clean up any stale instance-owned hostfw rules left in external nft chains
		// that are no longer classified as restrictive.
		restrictiveSet := make(map[string]bool, len(state.ExternalNftInputChains))
		for _, ch := range state.ExternalNftInputChains {
			restrictiveSet[ch.Family+"\x00"+ch.Table+"\x00"+ch.Chain] = true
		}
		var staleChains []nftChainRef
		for _, ch := range parseNftRulesetChains(state.nftRuleset) {
			if isJustForwardOwnedNftTable(ch.Table) {
				continue
			}
			if restrictiveSet[ch.Family+"\x00"+ch.Table+"\x00"+ch.Chain] {
				continue
			}
			if nftLineHasCommentPrefix(ch.Body, jfHostFwCommentPrefix) {
				staleChains = append(staleChains, ch)
			}
		}
		if len(staleChains) > 0 {
			staleOK, _ := reconcileNftHostFirewallInput(state.nftBinary, staleChains, nil)
			allOK = allOK && staleOK
		}
	}

	hostFirewallHasActiveRules = hasActive
	if allOK {
		hostFirewallCacheValid = true
		lastHostFirewallDesiredKey = desiredKey
	} else {
		hostFirewallCacheValid = false
	}
}

func reconcileIptablesHostFirewallInput(binary, inputList string, restrictive bool, ufwActive bool, desired []hostFirewallPortSpec) (bool, bool) {
	chainName := jfHostFwInputChain
	jumpComment := jfHostFirewallJumpComment()
	jumpPresent, jumpNeedsReposition := iptablesInputJumpStatus(inputList, chainName, jumpComment, ufwActive)

	if !restrictive || len(desired) == 0 {
		if jumpPresent || hostFirewallIptChainKnown[binary] {
			ok := teardownIptablesHostFirewallChain(binary, chainName, jumpComment)
			if ok {
				delete(hostFirewallIptChainKnown, binary)
			}
			return ok, !ok
		}
		return true, false
	}

	existingOut, err := iptablesExec(binary, "-t", "filter", "-S", chainName)
	if err != nil {
		if _, createErr := iptablesExec(binary, "-t", "filter", "-N", chainName); createErr != nil {
			logf("host firewall chain create failed binary=%s chain=%s: %v", binary, chainName, createErr)
			return false, hostFirewallIptChainKnown[binary]
		}
		existingOut = nil
	}
	hostFirewallIptChainKnown[binary] = true

	jumpArgs := []string{"-j", chainName, "-m", "comment", "--comment", jumpComment}
	if jumpNeedsReposition {
		deleteIptablesRulesMatching(binary, "filter", "INPUT", func(line string) bool {
			return extractIptablesRuleComment(line) == jumpComment || iptablesRuleHasJumpTarget(line, chainName)
		})
		jumpPresent = false
	}
	if !jumpPresent {
		if err := iptablesEnsureRuleFirst(binary, "filter", "INPUT", jumpArgs); err != nil {
			logf("host firewall input jump failed binary=%s chain=%s: %v", binary, chainName, err)
			return false, true
		}
	}

	desiredComments := make(map[string]bool, len(desired))
	for _, spec := range desired {
		desiredComments[jfHostFirewallPortComment(spec.Proto, spec.Port)] = true
	}

	allOK := true
	existingComments := map[string]bool{}
	existingLines := strings.Split(string(existingOut), "\n")
	for i := len(existingLines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(existingLines[i])
		if !strings.HasPrefix(line, "-A "+chainName+" ") {
			continue
		}
		comment := extractIptablesRuleComment(line)
		if comment != "" && desiredComments[comment] && !existingComments[comment] {
			existingComments[comment] = true
			continue
		}
		fields := splitIptablesRuleFields(line)
		if len(fields) >= 3 {
			fields[0] = "-D"
			delArgs := append([]string{"-t", "filter"}, fields...)
			if _, delErr := iptablesExec(binary, delArgs...); delErr != nil {
				allOK = false
				logf("host firewall stale rule delete failed binary=%s chain=%s: %v", binary, chainName, delErr)
			}
		}
	}

	for _, spec := range desired {
		comment := jfHostFirewallPortComment(spec.Proto, spec.Port)
		if existingComments[comment] {
			continue
		}
		ruleArgs := []string{
			"-p", spec.Proto,
			"--dport", strconv.Itoa(spec.Port),
			"-j", "ACCEPT",
			"-m", "comment", "--comment", comment,
		}
		if err := iptablesEnsureRule(binary, "filter", chainName, ruleArgs); err != nil {
			allOK = false
			logf("host firewall allow port failed binary=%s proto=%s port=%d: %v", binary, spec.Proto, spec.Port, err)
		}
	}
	return allOK, true
}

func teardownIptablesHostFirewallChain(binary, chainName, jumpComment string) bool {
	deleteIptablesRulesMatching(binary, "filter", "INPUT", func(line string) bool {
		return extractIptablesRuleComment(line) == jumpComment || iptablesRuleHasJumpTarget(line, chainName)
	})
	_, flushErr := iptablesExec(binary, "-t", "filter", "-F", chainName)
	_, delErr := iptablesExec(binary, "-t", "filter", "-X", chainName)
	if flushErr == nil && delErr == nil {
		return true
	}
	// If the chain no longer exists, teardown is already complete.
	_, checkErr := iptablesExec(binary, "-t", "filter", "-S", chainName)
	return checkErr != nil
}

func cleanupHostFirewallInputRules() {
	hostFirewallMu.Lock()
	defer hostFirewallMu.Unlock()
	chainName := jfHostFwInputChain
	jumpComment := jfHostFirewallJumpComment()
	for _, ipv6 := range []bool{false, true} {
		binary := resolveIptablesBinary(ipv6)
		out, err := iptablesExec(binary, "-t", "filter", "-S")
		if err != nil {
			continue
		}
		found := false
		for _, rawLine := range strings.Split(string(out), "\n") {
			line := strings.TrimSpace(rawLine)
			if line == "-N "+chainName || extractIptablesRuleComment(line) == jumpComment || iptablesRuleHasJumpTarget(line, chainName) {
				found = true
				break
			}
		}
		if found {
			teardownIptablesHostFirewallChain(binary, chainName, jumpComment)
		}
	}
	hostFirewallCacheValid = false
	lastHostFirewallDesiredKey = ""
	hostFirewallHasActiveRules = false
	hostFirewallIptChainKnown = map[string]bool{}
}

func nftLineHasCommentPrefix(text, prefix string) bool {
	return prefix != "" && strings.Contains(text, `comment "`+prefix)
}

func nftChainHasRuleProtoComment(body, proto, comment string) bool {
	wantComment := fmt.Sprintf("comment %q", comment)
	for _, rawLine := range strings.Split(body, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || !strings.Contains(line, wantComment) {
			continue
		}
		if proto == "" || strings.Contains(line, " "+proto+" ") || strings.HasPrefix(line, proto+" ") {
			return true
		}
	}
	return false
}

func reconcileNftHostFirewallInput(nftBinary string, chains []nftChainRef, desired []hostFirewallPortSpec) (bool, bool) {
	desiredComments := make(map[string]bool, len(desired))
	for _, spec := range desired {
		desiredComments[jfHostFirewallPortComment(spec.Proto, spec.Port)] = true
	}

	allOK := true
	hasActive := len(chains) > 0 && len(desired) > 0
	for _, ext := range chains {
		keptComments := map[string]bool{}
		for _, rawLine := range strings.Split(ext.Body, "\n") {
			trimmed := strings.TrimSpace(rawLine)
			if trimmed == "" || !nftLineHasCommentPrefix(trimmed, jfHostFwCommentPrefix) {
				continue
			}
			matchedComment := ""
			for comment := range desiredComments {
				if strings.Contains(trimmed, fmt.Sprintf("comment %q", comment)) {
					matchedComment = comment
					break
				}
			}
			if matchedComment != "" && !keptComments[matchedComment] {
				keptComments[matchedComment] = true
				continue
			}
			idx := strings.LastIndex(trimmed, "# handle ")
			if idx < 0 {
				continue
			}
			handle := strings.TrimSpace(trimmed[idx+len("# handle "):])
			if _, parseErr := strconv.Atoi(handle); parseErr != nil {
				continue
			}
			delCtx, delCancel := context.WithTimeout(context.Background(), 5*time.Second)
			if _, err := forwardExecCommand(delCtx, nftBinary, "delete", "rule", ext.Family, ext.Table, ext.Chain, "handle", handle); err != nil {
				allOK = false
			}
			delCancel()
		}

		for _, spec := range desired {
			comment := jfHostFirewallPortComment(spec.Proto, spec.Port)
			if keptComments[comment] {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			out, err := forwardExecCommand(
				ctx,
				nftBinary,
				"insert", "rule", ext.Family, ext.Table, ext.Chain,
				"meta", "l4proto", spec.Proto,
				spec.Proto, "dport", strconv.Itoa(spec.Port),
				"accept", "comment", fmt.Sprintf("%q", comment),
			)
			cancel()
			if err != nil {
				allOK = false
				logf("host firewall nft allow port failed %s %s %s proto=%s port=%d: %v (%s)", ext.Family, ext.Table, ext.Chain, spec.Proto, spec.Port, err, compactLogOutput(string(out)))
			}
		}
	}
	return allOK, hasActive
}

func ensureCompanionExternalNftForwardRules(spec PortForwardSpec, skipIptablesFilterForward bool) error {
	rulesetOut, rulesetErr := nftExec("-a", "list", "ruleset")
	if rulesetErr != nil || len(rulesetOut) == 0 {
		return nil
	}
	family := "ip"
	if isIPv6Host(spec.TargetHost) {
		family = "ip6"
	}
	portStr := strconv.Itoa(spec.ListenPort)
	targetPortStr := strconv.Itoa(spec.TargetPort)
	comment := jfRuleComment(spec.RuleID)
	inComment := comment + "-in"
	outComment := comment + "-out"

	externalChains := findRestrictiveExternalNftForwardChains(string(rulesetOut), family, skipIptablesFilterForward)
	for _, ext := range externalChains {
		for _, proto := range expandForwardProtocols(spec.Protocol) {
			if !nftChainHasRuleProtoComment(ext.Body, proto, inComment) {
				extInArgs := []string{
					"insert", "rule", ext.Family, ext.Table, ext.Chain,
					"meta", "l4proto", proto, family, "daddr", spec.TargetHost, proto, "dport", targetPortStr,
					"ct", "original", "proto-dst", portStr, "accept", "comment", fmt.Sprintf("%q", inComment),
				}
				if out, err := nftExec(extInArgs...); err != nil {
					return fmt.Errorf("nft companion %s %s %s forward-in rule failed: %w (%s)", ext.Family, ext.Table, ext.Chain, err, compactLogOutput(string(out)))
				}
			}
			if !nftChainHasRuleProtoComment(ext.Body, proto, outComment) {
				extOutArgs := []string{
					"insert", "rule", ext.Family, ext.Table, ext.Chain,
					"meta", "l4proto", proto, family, "saddr", spec.TargetHost, proto, "sport", targetPortStr,
					"ct", "original", "proto-dst", portStr, "ct", "state", "established,related",
					"accept", "comment", fmt.Sprintf("%q", outComment),
				}
				if out, err := nftExec(extOutArgs...); err != nil {
					return fmt.Errorf("nft companion %s %s %s forward-out rule failed: %w (%s)", ext.Family, ext.Table, ext.Chain, err, compactLogOutput(string(out)))
				}
			}
		}
	}
	return nil
}
