package main

// Distinct source-IP admission is local to one Agent/user, shared by all entry
// ports (TCP and UDP). Conntrack is observed only while limits are configured.
// A persistent, bidirectional flow must pass probation before consuming a slot.
import (
	"bufio"
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const ipLimitProbation = 5 * time.Second
const ipLimitReleaseGrace = 10 * time.Second
const ipLimitUDPIdle = 20 * time.Second // plus release grace: about 30 s total
const ipLimitSampleInterval = 2 * time.Second
const ipLimitMaxFlows = 20000
const ipLimitSnapshotBytes = 8 * 1024 * 1024

type ipAccessLimitSpec struct {
	UserID   int   `json:"userId"`
	MaxIPs   int   `json:"maxIPs"`
	TCPPorts []int `json:"tcpPorts"`
	UDPPorts []int `json:"udpPorts"`
}

type ipLimitFlow struct {
	key, ip, protocol string
	user              int
	in, out           uint64
	business          bool
}
type ipLimitObservation struct {
	first, activity time.Time
	in, out         uint64
}
type ipLimitAdmission struct {
	spec ipAccessLimitSpec
	ips  map[string]time.Time
}
type ipLimitPolicy struct {
	Spec ipAccessLimitSpec
	IPs  []string
	Full bool
}
type ipLimitState struct {
	flows map[string]ipLimitObservation
	users map[int]*ipLimitAdmission
}

func normalizeIPAccessLimits(specs []ipAccessLimitSpec) ([]ipAccessLimitSpec, error) {
	if len(specs) > 5000 {
		return nil, fmt.Errorf("too many IP-limit users")
	}
	result := make([]ipAccessLimitSpec, 0, len(specs))
	users := map[int]bool{}
	owners := map[string]int{}
	for _, spec := range specs {
		if spec.UserID <= 0 || users[spec.UserID] || spec.MaxIPs < 0 || spec.MaxIPs > 100000 {
			return nil, fmt.Errorf("invalid IP limit user=%d", spec.UserID)
		}
		users[spec.UserID] = true
		if spec.MaxIPs == 0 {
			continue
		}
		normalize := func(ports []int, protocol string) ([]int, error) {
			unique := map[int]bool{}
			for _, port := range ports {
				key := protocol + ":" + strconv.Itoa(port)
				if !validActionPort(port) || (owners[key] != 0 && owners[key] != spec.UserID) {
					return nil, fmt.Errorf("invalid or overlapping IP-limit port=%s", key)
				}
				owners[key], unique[port] = spec.UserID, true
			}
			return slices.Sorted(maps.Keys(unique)), nil
		}
		var err error
		if spec.TCPPorts, err = normalize(spec.TCPPorts, "tcp"); err != nil {
			return nil, err
		}
		if spec.UDPPorts, err = normalize(spec.UDPPorts, "udp"); err != nil {
			return nil, err
		}
		if len(spec.TCPPorts)+len(spec.UDPPorts) > 0 {
			result = append(result, spec)
		}
	}
	slices.SortFunc(result, func(a, b ipAccessLimitSpec) int { return cmp.Compare(a.UserID, b.UserID) })
	return result, nil
}

func (s *ipLimitState) configure(specs []ipAccessLimitSpec) {
	users := map[int]*ipLimitAdmission{}
	for _, spec := range specs {
		state := s.users[spec.UserID]
		if state == nil {
			state = &ipLimitAdmission{ips: map[string]time.Time{}}
		}
		state.spec = spec
		if len(state.ips) > spec.MaxIPs {
			ips := slices.Collect(maps.Keys(state.ips))
			slices.SortFunc(ips, func(a, b string) int {
				if state.ips[a].Equal(state.ips[b]) {
					return cmp.Compare(a, b)
				}
				if state.ips[a].After(state.ips[b]) {
					return -1
				}
				return 1
			})
			for _, ip := range ips[spec.MaxIPs:] {
				delete(state.ips, ip)
			}
		}
		users[spec.UserID] = state
	}
	s.users = users
}

func (s *ipLimitState) observe(flows []ipLimitFlow, now time.Time) []ipLimitPolicy {
	next := make(map[string]ipLimitObservation, len(flows))
	type candidate struct {
		user  int
		ip    string
		first time.Time
	}
	candidates := []candidate{}
	for _, flow := range flows {
		user := s.users[flow.user]
		if user == nil {
			continue
		}
		observation, found := s.flows[flow.key]
		if !found || flow.in < observation.in || flow.out < observation.out {
			observation = ipLimitObservation{first: now, activity: now}
		}
		if flow.in != observation.in || flow.out != observation.out {
			observation.activity = now
		}
		observation.in, observation.out = flow.in, flow.out
		next[flow.key] = observation
		active := flow.protocol == "tcp" || now.Sub(observation.activity) <= ipLimitUDPIdle
		if _, admitted := user.ips[flow.ip]; admitted && active {
			user.ips[flow.ip] = now
		} else if active && flow.business && now.Sub(observation.first) >= ipLimitProbation && (flow.protocol == "tcp" || observation.activity.Equal(now)) {
			candidates = append(candidates, candidate{flow.user, flow.ip, observation.first})
		}
	}
	s.flows = next // Short-lived scans disappear, never accumulating over time.
	for _, user := range s.users {
		for ip, last := range user.ips {
			if now.Sub(last) >= ipLimitReleaseGrace {
				delete(user.ips, ip)
			}
		}
	}
	slices.SortFunc(candidates, func(a, b candidate) int {
		if a.first.Equal(b.first) {
			return cmp.Compare(a.ip, b.ip)
		}
		if a.first.Before(b.first) {
			return -1
		}
		return 1
	})
	for _, candidate := range candidates {
		user := s.users[candidate.user]
		if _, exists := user.ips[candidate.ip]; !exists && len(user.ips) < user.spec.MaxIPs {
			user.ips[candidate.ip] = now
		}
	}
	return s.policies()
}

func (s *ipLimitState) policies() []ipLimitPolicy {
	out := make([]ipLimitPolicy, 0, len(s.users))
	for _, user := range s.users {
		out = append(out, ipLimitPolicy{
			Spec: user.spec,
			IPs:  slices.Sorted(maps.Keys(user.ips)),
			Full: len(user.ips) >= user.spec.MaxIPs,
		})
	}
	slices.SortFunc(out, func(a, b ipLimitPolicy) int { return cmp.Compare(a.Spec.UserID, b.Spec.UserID) })
	return out
}

func scanIPLimitFlows(reader io.Reader, specs []ipAccessLimitSpec, local map[string]bool) ([]ipLimitFlow, error) {
	owners := map[string]int{}
	for _, spec := range specs {
		for _, port := range spec.TCPPorts {
			owners["tcp:"+strconv.Itoa(port)] = spec.UserID
		}
		for _, port := range spec.UDPPorts {
			owners["udp:"+strconv.Itoa(port)] = spec.UserID
		}
	}
	bounded := &io.LimitedReader{R: reader, N: ipLimitSnapshotBytes}
	scanner := bufio.NewScanner(bounded)
	scanner.Buffer(make([]byte, 4096), 65536)
	flows := []ipLimitFlow{}
	seen := map[string]bool{}
	for scanner.Scan() {
		line := scanner.Text()
		protocol, src, dst, sport, port, ok := conntrackOriginalTuple(line)
		src, dst = normalizedSourceIP(src), normalizedSourceIP(dst)
		user := owners[protocol+":"+port]
		if !ok || user == 0 || src == "" || !local[dst] || strings.Contains(line, "[UNREPLIED]") {
			continue
		}
		if protocol == "tcp" && !strings.Contains(line, " ESTABLISHED ") {
			continue
		}
		if protocol != "tcp" && protocol != "udp" {
			continue
		}
		ip := net.ParseIP(src)
		if ip == nil || ip.IsUnspecified() || ip.IsMulticast() {
			continue
		}
		counter := sourceAccounting(line)
		if !counter.accounting {
			return nil, fmt.Errorf("IP limit requires conntrack byte accounting (net.netfilter.nf_conntrack_acct=1); existing flows may need reconnecting")
		}
		key := strconv.Itoa(user) + "|" + protocol + "|" + src + "|" + dst + "|" + sport + "|" + port
		if seen[key] {
			continue
		}
		if len(flows) >= ipLimitMaxFlows {
			return nil, fmt.Errorf("IP-limit flow observation budget exceeded; retaining previous admission state")
		}
		seen[key] = true
		// Require reply traffic and more than a bare TCP handshake. This is a
		// traffic heuristic, not application authentication or scan detection.
		business := counter.in > 0 && counter.out > 0 && counter.in+counter.out >= 512
		flows = append(flows, ipLimitFlow{key, src, protocol, user, counter.in, counter.out, business})
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if bounded.N == 0 {
		return nil, fmt.Errorf("IP-limit conntrack snapshot exceeds observation budget")
	}
	return flows, nil
}

var (
	ipLimitLookPath     = exec.LookPath
	ipLimitIsExecutable = isExecutableFile
)

func resolveConntrackExecutable() (string, bool) {
	return resolveExecutableWithFallback(ipLimitLookPath, ipLimitIsExecutable, "conntrack", "/usr/sbin/conntrack", "/sbin/conntrack", "/usr/bin/conntrack")
}

func readIPLimitFlows(specs []ipAccessLimitSpec) ([]ipLimitFlow, error) {
	local := localAnalyticsAddresses()
	for _, path := range []string{"/proc/net/nf_conntrack", "/proc/net/ip_conntrack"} {
		if file, err := os.Open(path); err == nil {
			defer file.Close()
			return scanIPLimitFlows(file, specs, local)
		}
	}
	conntrackBin, ok := resolveConntrackExecutable()
	if !ok {
		return nil, fmt.Errorf("IP-limit conntrack unavailable: conntrack binary not found")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, conntrackBin, "-L", "-o", "extended")
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, fmt.Errorf("IP-limit conntrack unavailable: %w", err)
	}
	flows, scanErr := scanIPLimitFlows(pipe, specs, local)
	if scanErr != nil {
		_ = cmd.Process.Kill()
	}
	err = cmd.Wait()
	if scanErr != nil {
		return nil, scanErr
	}
	if err != nil {
		return nil, fmt.Errorf("IP-limit conntrack snapshot failed: %w", err)
	}
	return flows, nil
}

func ipLimitSetName(user int, ipv6 bool) string {
	prefix := ipLimitSetV4Prefix
	if ipv6 {
		prefix = ipLimitSetV6Prefix
	}
	return portLimitChain(prefix, user)
}

func ipLimitRules(policies []ipLimitPolicy, ipv6 bool) (string, map[string][][]string) {
	rules := map[string][][]string{}
	if len(policies) == 0 {
		return "", rules
	}
	// IP membership is atomically updated in ipset, so large quotas do not
	// create a firewall rule or command per active client on every sample.
	type shape struct {
		Spec ipAccessLimitSpec
		Full bool
	}
	shapes := []shape{}
	for _, policy := range policies {
		shapes = append(shapes, shape{policy.Spec, policy.Full})
	}
	dispatch := portLimitChain(ipLimitDispatchPrefix, shapes)
	for _, policy := range policies {
		counter := portLimitChain(ipLimitCounterPrefix, []any{policy.Spec.UserID, policy.Full})
		if policy.Full {
			rules[counter] = [][]string{{"-m", "set", "--match-set", ipLimitSetName(policy.Spec.UserID, ipv6), "src", "-j", "RETURN"}, {"-j", "DROP"}}
		} else {
			rules[counter] = [][]string{{"-j", "RETURN"}}
		}
		for _, group := range []struct {
			protocol string
			ports    []int
		}{{"tcp", policy.Spec.TCPPorts}, {"udp", policy.Spec.UDPPorts}} {
			for start := 0; start < len(group.ports); start += 15 {
				ports := make([]string, 0, 15)
				for _, port := range group.ports[start:min(start+15, len(group.ports))] {
					ports = append(ports, strconv.Itoa(port))
				}
				rules[dispatch] = append(rules[dispatch], []string{"-p", group.protocol, "-m", "multiport", "--dports", strings.Join(ports, ","), "-j", counter})
			}
		}
	}
	rules[dispatch] = append(rules[dispatch], []string{"-j", "RETURN"})
	return dispatch, rules
}

func ipLimitHook(dispatch, base string) []string {
	args := []string{"-m", "conntrack", "--ctdir", "ORIGINAL", "-m", "addrtype", "--dst-type", "LOCAL"}
	if base == "PREROUTING" {
		args = append(args, "!", "-i", "lo")
	}
	return append(args, "-j", dispatch)
}

func ipsetCommand(input string, args ...string) (string, error) {
	ipsetBin, ok := resolveIPSetExecutable()
	if !ok {
		return "", errors.New("IP-limit ipset: ipset binary not found")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, ipsetBin, args...)
	if input != "" {
		cmd.Stdin = strings.NewReader(input)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("IP-limit ipset: %s", compactShellFailureOutput(out, err, ctx.Err() != nil))
	}
	return string(out), nil
}

func syncIPLimitFirewall(policies []ipLimitPolicy, checkOnly bool) error {
	_, hasIPSet := resolveIPSetExecutable()
	return syncIPLimitFirewallWith(systemPortLimitFirewall{}, policies, checkOnly, hasIPSet, ipsetCommand)
}

func filterIPsForFamily(ips []string, ipv6 bool) []string {
	out := make([]string, 0, len(ips))
	for _, raw := range ips {
		if ip := net.ParseIP(raw); ip != nil && (ip.To4() == nil) == ipv6 {
			out = append(out, ip.String())
		}
	}
	return out
}

func syncIPLimitFirewallWith(fw portLimitFirewall, policies []ipLimitPolicy, checkOnly, hasIPSet bool, runIPSet func(string, ...string) (string, error)) error {
	if len(policies) > 0 && (!hasIPSet || !fw.Available("iptables")) {
		return fmt.Errorf("IP限制需要 ipset、iptables 和连接跟踪权限；请安装组件并确认 CAP_NET_ADMIN")
	}
	for _, binary := range []string{"iptables", "ip6tables"} {
		ipv6 := binary == "ip6tables"
		if ipv6 && !fw.IPv6Enabled() {
			continue
		}
		if !fw.Available(binary) {
			if len(policies) > 0 {
				return fmt.Errorf("IP限制未生效：缺少 %s", binary)
			}
			continue
		}
		for _, policy := range policies {
			name := ipLimitSetName(policy.Spec.UserID, ipv6)
			familyIPs := filterIPsForFamily(policy.IPs, ipv6)
			if checkOnly {
				saved, err := runIPSet("", "save", name)
				if err != nil {
					return err
				}
				actual := map[string]bool{}
				for _, line := range strings.Split(saved, "\n") {
					if fields := strings.Fields(line); len(fields) >= 3 && fields[0] == "add" && fields[1] == name {
						actual[normalizedSourceIP(fields[2])] = true
					}
				}
				expected := make(map[string]bool, len(familyIPs))
				for _, ip := range familyIPs {
					expected[ip] = true
				}
				if len(actual) != len(expected) {
					return fmt.Errorf("IP-limit membership drift: %s", name)
				}
				for ip := range expected {
					if !actual[ip] {
						return fmt.Errorf("IP-limit membership missing: %s", name)
					}
				}
				continue
			}
			family, temporary := mapBool(ipv6, "inet6", "inet"), name+"_T"
			var restore strings.Builder
			fmt.Fprintf(&restore, "create %s hash:ip family %s maxelem 100000 -exist\ncreate %s hash:ip family %s maxelem 100000 -exist\nflush %s\n", name, family, temporary, family, temporary)
			for _, ip := range familyIPs {
				fmt.Fprintf(&restore, "add %s %s -exist\n", temporary, ip)
			}
			fmt.Fprintf(&restore, "swap %s %s\ndestroy %s\n", temporary, name, temporary)
			if _, err := runIPSet(restore.String(), "restore"); err != nil {
				return err
			}
		}
		dispatch, rules := ipLimitRules(policies, ipv6)
		if err := reconcileLimitPlan(fw, binary, dispatch, rules, checkOnly, []string{ipLimitDispatchPrefix, ipLimitCounterPrefix}, ipLimitHook); err != nil {
			return err
		}
	}
	if !checkOnly && hasIPSet {
		names, err := runIPSet("", "list", "-name")
		if err != nil {
			return err
		}
		keep := map[string]bool{}
		for _, policy := range policies {
			keep[ipLimitSetName(policy.Spec.UserID, false)] = true
			keep[ipLimitSetName(policy.Spec.UserID, true)] = true
		}
		for _, name := range strings.Fields(names) {
			if !keep[name] && managedLimitChain(strings.TrimSuffix(name, "_T"), []string{ipLimitSetV4Prefix, ipLimitSetV6Prefix}) {
				if _, err := runIPSet("", "destroy", name); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// Old tunnel actions used filter-table per-IP connlimit rules. Preserve their
// independent total-connection cap (mask 0), removing only the obsolete cap.
func cleanupLegacyIPConnectionCaps() error {
	if isNamedAgentInstance() {
		return nil
	}
	runIpt := func(resolved string, args ...string) ([]byte, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return exec.CommandContext(ctx, resolved, append([]string{"-w", "5"}, args...)...).CombinedOutput()
	}
	for _, binary := range []string{"iptables", "ip6tables"} {
		resolved, ok := resolveIptablesExecutable(binary == "ip6tables")
		if !ok || (binary == "ip6tables" && !(systemPortLimitFirewall{}).IPv6Enabled()) {
			continue
		}
		out, err := runIpt(resolved, "-S")
		if err != nil {
			return fmt.Errorf("旧 IP 连接限制清理失败: %s", compactShellFailureOutput(out, err, false))
		}
		for _, line := range strings.Split(string(out), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 6 || fields[0] != "-A" || !strings.HasPrefix(fields[1], "JF_LIMIT_u") || !strings.Contains(line, "--connlimit-above") {
				continue
			}
			perIP := false
			for i := 2; i+1 < len(fields); i++ {
				if fields[i] == "--connlimit-mask" && (fields[i+1] == "32" || fields[i+1] == "128") {
					perIP = true
				}
			}
			if !perIP {
				continue
			}
			fields[0] = "-D"
			if out, err = runIpt(resolved, fields...); err != nil {
				return fmt.Errorf("旧 IP 连接限制清理失败: %s", compactShellFailureOutput(out, err, false))
			}
		}
	}
	return nil
}

var distinctIPController struct {
	sync.Mutex
	state     ipLimitState
	specs     []ipAccessLimitSpec
	stop      chan struct{}
	signature string
	applied   string
	ready     time.Time
	verified  time.Time
}

func configureIPAccessLimits(specs []ipAccessLimitSpec, checkOnly bool) error {
	normalized, err := normalizeIPAccessLimits(specs)
	if err != nil {
		return err
	}
	c := &distinctIPController
	c.Lock()
	defer c.Unlock()
	if checkOnly {
		if c.stop == nil && len(normalized) > 0 {
			return fmt.Errorf("IP-limit observer not running")
		}
		if c.signature != portLimitChain("", normalized) || (len(normalized) > 0 && time.Since(c.ready) > 15*time.Second) {
			return fmt.Errorf("IP-limit observation is not healthy")
		}
		return nil
	}
	if len(normalized) > 0 {
		accounting, readErr := os.ReadFile("/proc/sys/net/netfilter/nf_conntrack_acct")
		if readErr != nil || strings.TrimSpace(string(accounting)) != "1" {
			return fmt.Errorf("IP限制需要开启 net.netfilter.nf_conntrack_acct=1，并具备连接跟踪读取权限")
		}
		if _, err := readIPLimitFlows(normalized); err != nil {
			return err
		}
	}
	state := ipLimitState{flows: c.state.flows, users: map[int]*ipLimitAdmission{}}
	for user, admission := range c.state.users {
		state.users[user] = &ipLimitAdmission{spec: admission.spec, ips: maps.Clone(admission.ips)}
	}
	state.configure(normalized)
	cleanupOnly := len(normalized) == 0 && len(c.specs) == 0
	apply := func() error {
		if err := syncIPLimitFirewall(state.policies(), false); err != nil {
			return err
		}
		if err := syncPortAccessLimits(systemPortLimitFirewall{}, nil, false); err != nil {
			return err
		}
		return cleanupLegacyIPConnectionCaps()
	}
	if err := apply(); err != nil {
		if !cleanupOnly {
			return err
		}
		logRateLimited("ip-access-limit-idle-cleanup", time.Hour, "IP限制未配置；旧限制清理无法确认（请检查权限或旧防火墙规则）: %v", err)
	}
	c.state, c.specs = state, normalized
	c.applied = portLimitChain("", state.policies())
	c.signature = portLimitChain("", normalized)
	c.ready, c.verified = time.Now(), time.Now()
	if len(normalized) == 0 {
		if c.stop != nil {
			close(c.stop)
			c.stop = nil
		}
		c.state = ipLimitState{}
		return nil
	}
	if c.stop == nil {
		c.stop = make(chan struct{})
		go observeIPAccessLimits(c.stop)
	}
	return nil
}

func observeIPAccessLimits(stop <-chan struct{}) {
	ticker := time.NewTicker(ipLimitSampleInterval)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case now := <-ticker.C:
			c := &distinctIPController
			c.Lock()
			select {
			case <-stop:
				c.Unlock()
				return
			default:
			}
			flows, err := readIPLimitFlows(c.specs)
			if err == nil {
				policies := c.state.observe(flows, now)
				policySignature := portLimitChain("", policies)
				if c.applied != policySignature {
					err = syncIPLimitFirewall(policies, false)
					if err == nil {
						c.verified = now
						c.applied = policySignature
					}
				} else if now.Sub(c.verified) >= 30*time.Second {
					err = syncIPLimitFirewall(policies, true)
					if err != nil {
						err = syncIPLimitFirewall(policies, false)
					}
					if err == nil {
						c.verified = now
					}
					if err == nil {
						err = cleanupLegacyIPConnectionCaps()
					}
				}
			}
			if err == nil {
				c.ready = now
			} else {
				c.ready, c.verified = time.Time{}, time.Time{}
				logRateLimited("ip-access-limit-observer", time.Minute, "IP限制未完整生效: %v; retaining forwarding and previous firewall admission state", err)
			}
			c.Unlock()
		}
	}
}
