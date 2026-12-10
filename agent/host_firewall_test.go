package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func resetHostFirewallTestHooks(t *testing.T) {
	t.Helper()
	prevGOOS := hostFirewallGOOS
	prevStatusExec := hostFirewallStatusExec
	prevLookPath := hostFirewallLookPath
	prevIsExec := hostFirewallIsExecutable
	prevForwardExec := forwardExecCommand
	prevIPv6 := hostSupportsIPv6Fn
	prevRuntimeCfg := runtimeConfigPath
	prevTunnelCfg := tunnelRuntimeConfigPath
	prevRealmDir := managedRealmConfigDir
	prevRealmExitCfg := realmTunnelExitConfigPath
	prevStateDir := agentStateDir
	prevDesiredPort := desiredRunningRulesByPort
	prevDesiredRulePort := desiredRunningRulesByRulePort
	prevOwnedSocat := map[int]bool{}
	ownedSocatPortsMu.RLock()
	for k, v := range ownedSocatPortsMem {
		prevOwnedSocat[k] = v
	}
	ownedSocatPortsMu.RUnlock()

	resetCache := func() {
		hostFirewallMu.Lock()
		lastHostFirewallReconcile = time.Time{}
		hostFirewallCacheValid = false
		lastHostFirewallDesiredKey = ""
		hostFirewallHasActiveRules = false
		hostFirewallIptChainKnown = map[string]bool{}
		hostFirewallMu.Unlock()
		hostFirewallLogMu.Lock()
		lastHostFirewallSummary = ""
		hostFirewallLogMu.Unlock()
	}

	t.Cleanup(func() {
		hostFirewallGOOS = prevGOOS
		hostFirewallStatusExec = prevStatusExec
		hostFirewallLookPath = prevLookPath
		hostFirewallIsExecutable = prevIsExec
		forwardExecCommand = prevForwardExec
		hostSupportsIPv6Fn = prevIPv6
		runtimeConfigPath = prevRuntimeCfg
		tunnelRuntimeConfigPath = prevTunnelCfg
		managedRealmConfigDir = prevRealmDir
		realmTunnelExitConfigPath = prevRealmExitCfg
		agentStateDir = prevStateDir
		desiredRunningRuleMu.Lock()
		desiredRunningRulesByPort = prevDesiredPort
		desiredRunningRulesByRulePort = prevDesiredRulePort
		desiredRunningRuleMu.Unlock()
		ownedSocatPortsMu.Lock()
		ownedSocatPortsMem = prevOwnedSocat
		ownedSocatPortsMu.Unlock()
		resetCache()
	})

	tmp := t.TempDir()
	hostFirewallGOOS = "linux"
	hostSupportsIPv6Fn = func() bool { return false }
	runtimeConfigPath = filepath.Join(tmp, "config.json")
	tunnelRuntimeConfigPath = filepath.Join(tmp, "tunnels.json")
	managedRealmConfigDir = filepath.Join(tmp, "realm")
	realmTunnelExitConfigPath = filepath.Join(tmp, "realm", "tunnel-exit.toml")
	agentStateDir = filepath.Join(tmp, "state")
	desiredRunningRuleMu.Lock()
	desiredRunningRulesByPort = map[string]runningRule{}
	desiredRunningRulesByRulePort = map[string]runningRule{}
	desiredRunningRuleMu.Unlock()
	ownedSocatPortsMu.Lock()
	ownedSocatPortsMem = map[int]bool{}
	ownedSocatPortsMu.Unlock()
	resetCache()
}

func TestDetectHostFirewallStateUFWAndFirewalld(t *testing.T) {
	resetHostFirewallTestHooks(t)

	hostFirewallLookPath = func(name string) (string, error) {
		switch name {
		case "ufw":
			return "/usr/sbin/ufw", nil
		case "firewall-cmd":
			return "/usr/bin/firewall-cmd", nil
		case "iptables":
			return "/usr/sbin/iptables", nil
		case "nft":
			return "/usr/sbin/nft", nil
		default:
			return "", errors.New("not found")
		}
	}
	hostFirewallIsExecutable = func(path string) bool { return path != "" }

	t.Run("ufw active and firewalld inactive", func(t *testing.T) {
		hostFirewallStatusExec = func(_ context.Context, binary string, args ...string) ([]byte, error) {
			if strings.HasSuffix(binary, "ufw") {
				return []byte("Status: active\n"), nil
			}
			return []byte("not running\n"), errors.New("exit 252")
		}
		forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
			if binary == "sh" || binary == "/bin/sh" || binary == "bash" {
				t.Fatalf("forbidden shell call: %s %v", binary, args)
			}
			joined := strings.Join(args, " ")
			switch {
			case strings.Contains(joined, "-S INPUT"):
				return []byte("-P INPUT DROP\n-A INPUT -j ufw-before-input\n-A INPUT -j ufw-reject-input\n"), nil
			case strings.Contains(joined, "-S FORWARD"):
				return []byte("-P FORWARD DROP\n-A FORWARD -j ufw-before-forward\n"), nil
			case strings.Contains(joined, "list ruleset"):
				return []byte(""), nil
			default:
				return nil, nil
			}
		}

		state := detectHostFirewallState()
		if !state.UfwInstalled || !state.UfwActive {
			t.Fatalf("expected ufw installed & active, got %+v", state)
		}
		if !state.FirewalldInstalled || state.FirewalldActive {
			t.Fatalf("expected firewalld installed & inactive, got %+v", state)
		}
		if !state.IptablesInputRestrictiveV4 || !state.IptablesFwdRestrictiveV4 {
			t.Fatalf("expected restrictive v4 INPUT/FORWARD, got %+v", state)
		}
	})

	t.Run("firewalld running with inet firewalld nft table", func(t *testing.T) {
		hostFirewallStatusExec = func(_ context.Context, binary string, args ...string) ([]byte, error) {
			if strings.HasSuffix(binary, "ufw") {
				return []byte("Status: inactive\n"), nil
			}
			return []byte("running\n"), nil
		}
		forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
			joined := strings.Join(args, " ")
			switch {
			case strings.Contains(joined, "-S INPUT"):
				return []byte("-P INPUT ACCEPT\n"), nil
			case strings.Contains(joined, "-S FORWARD"):
				return []byte("-P FORWARD ACCEPT\n"), nil
			case strings.Contains(joined, "list ruleset"):
				return []byte(`table inet firewalld {
	chain filter_INPUT {
		type filter hook input priority filter + 10; policy accept;
		reject with icmpx type admin-prohibited # handle 10
	}
	chain filter_FORWARD {
		type filter hook forward priority filter + 10; policy accept;
		reject with icmpx type admin-prohibited # handle 11
	}
}
`), nil
			default:
				return nil, nil
			}
		}

		state := detectHostFirewallState()
		if state.UfwActive {
			t.Fatalf("expected ufw inactive, got %+v", state)
		}
		if !state.FirewalldInstalled || !state.FirewalldActive {
			t.Fatalf("expected firewalld active, got %+v", state)
		}
		if len(state.ExternalNftInputChains) != 1 || state.ExternalNftInputChains[0].Table != "firewalld" {
			t.Fatalf("expected inet firewalld filter_INPUT detected, got %+v", state.ExternalNftInputChains)
		}
		if len(state.ExternalNftForwardChainsV4) != 1 || state.ExternalNftForwardChainsV4[0].Table != "firewalld" {
			t.Fatalf("expected inet firewalld filter_FORWARD detected, got %+v", state.ExternalNftForwardChainsV4)
		}
	})
}

func TestReconcileHostFirewallPortsUFWInputChainAddRemoveAndTeardown(t *testing.T) {
	resetHostFirewallTestHooks(t)

	hostFirewallLookPath = func(name string) (string, error) {
		switch name {
		case "ufw":
			return "/usr/sbin/ufw", nil
		case "iptables":
			return "/usr/sbin/iptables", nil
		default:
			return "", errors.New("not found")
		}
	}
	hostFirewallIsExecutable = func(path string) bool { return path != "" }
	hostFirewallStatusExec = func(_ context.Context, _ string, _ ...string) ([]byte, error) {
		return []byte("Status: active\n"), nil
	}

	chainExists := false
	jumpPresent := false
	chainRules := map[string]bool{}
	var mutations []string

	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		if binary == "sh" || binary == "/bin/sh" || binary == "bash" {
			t.Fatalf("forbidden shell call: %s %v", binary, args)
		}
		joined := strings.Join(args, " ")
		switch {
		case strings.Contains(joined, "-S INPUT"):
			lines := []string{"-P INPUT DROP"}
			if jumpPresent {
				lines = append(lines, fmt.Sprintf(`-A INPUT -j %s -m comment --comment "%s"`, jfHostFwInputChain, jfHostFirewallJumpComment()))
			}
			lines = append(lines, "-A INPUT -j ufw-before-input")
			return []byte(strings.Join(lines, "\n") + "\n"), nil
		case strings.Contains(joined, "-S FORWARD"):
			return []byte("-P FORWARD DROP\n"), nil
		case strings.Contains(joined, "-S "+jfHostFwInputChain):
			if !chainExists {
				return []byte("iptables: No chain/target/match by that name.\n"), errors.New("exit 1")
			}
			lines := []string{"-N " + jfHostFwInputChain}
			for rule := range chainRules {
				lines = append(lines, rule)
			}
			return []byte(strings.Join(lines, "\n") + "\n"), nil
		case strings.Contains(joined, "-N "+jfHostFwInputChain):
			chainExists = true
			mutations = append(mutations, joined)
			return nil, nil
		case strings.Contains(joined, "-C INPUT"):
			if jumpPresent {
				return nil, nil
			}
			return nil, errors.New("not present")
		case strings.Contains(joined, "-I INPUT 1"):
			jumpPresent = true
			mutations = append(mutations, joined)
			return nil, nil
		case strings.Contains(joined, "-D INPUT"):
			jumpPresent = false
			mutations = append(mutations, joined)
			return nil, nil
		case strings.Contains(joined, "-C "+jfHostFwInputChain):
			return nil, errors.New("not present")
		case strings.Contains(joined, "-A "+jfHostFwInputChain):
			idx := strings.Index(joined, "-A ")
			chainRules[joined[idx:]] = true
			mutations = append(mutations, joined)
			return nil, nil
		case strings.Contains(joined, "-D "+jfHostFwInputChain):
			idx := strings.Index(joined, "-D ")
			delete(chainRules, "-A "+joined[idx+3:])
			mutations = append(mutations, joined)
			return nil, nil
		case strings.Contains(joined, "-F "+jfHostFwInputChain):
			chainRules = map[string]bool{}
			mutations = append(mutations, joined)
			return nil, nil
		case strings.Contains(joined, "-X "+jfHostFwInputChain):
			chainExists = false
			mutations = append(mutations, joined)
			return nil, nil
		default:
			return nil, nil
		}
	}

	// Write a GOST tunnel exit config listening on :23456 (quic -> UDP only),
	// :23457 (tls -> TCP only), and :23458 (rtcp remote listener -> must NOT open locally),
	// plus a desired realm rule on :10001 tcp.
	if err := os.WriteFile(tunnelRuntimeConfigPath, []byte(`{"services":[
		{"addr":":23456","listener":{"type":"quic"}},
		{"addr":":23457","listener":{"type":"tls"}},
		{"addr":":23458","listener":{"type":"rtcp"}}
	]}`), 0600); err != nil {
		t.Fatal(err)
	}
	rememberDesiredRunningRules([]runningRule{
		{RuleID: 10, SourcePort: 10001, TargetIP: "198.51.100.1", TargetPort: 443, Protocol: "tcp", ForwardType: "realm"},
	})

	reconcileHostFirewallPorts()

	if !chainExists || !jumpPresent {
		t.Fatalf("expected JF_INPUT chain and INPUT jump rule to be created, mutations=%v", mutations)
	}
	joinedMutations := strings.Join(mutations, "\n")
	for _, want := range []string{
		"-N " + jfHostFwInputChain,
		"-I INPUT 1 -j " + jfHostFwInputChain,
		"-A " + jfHostFwInputChain + " -p tcp --dport 10001 -j ACCEPT -m comment --comment " + jfHostFirewallPortComment("tcp", 10001),
		"-A " + jfHostFwInputChain + " -p udp --dport 23456 -j ACCEPT -m comment --comment " + jfHostFirewallPortComment("udp", 23456),
		"-A " + jfHostFwInputChain + " -p tcp --dport 23457 -j ACCEPT -m comment --comment " + jfHostFirewallPortComment("tcp", 23457),
	} {
		if !strings.Contains(joinedMutations, want) {
			t.Fatalf("missing expected UFW/JF_INPUT mutation %q:\n%s", want, joinedMutations)
		}
	}
	for _, forbidden := range []string{
		jfHostFirewallPortComment("tcp", 23456),
		jfHostFirewallPortComment("udp", 23457),
		"23458",
	} {
		if strings.Contains(joinedMutations, forbidden) {
			t.Fatalf("unexpected overly-permissive mutation %q:\n%s", forbidden, joinedMutations)
		}
	}

	// Clear all active rules & tunnel configs -> chain should tear down completely.
	_ = os.Remove(tunnelRuntimeConfigPath)
	rememberDesiredRunningRules(nil)
	mutations = nil
	reconcileHostFirewallPorts()
	if chainExists || jumpPresent {
		t.Fatalf("expected JF_INPUT chain and jump torn down when no managed ports remain, mutations=%v", mutations)
	}
}

func TestReconcileHostFirewallPortsFirewalldNftReloadSelfHeal(t *testing.T) {
	resetHostFirewallTestHooks(t)

	hostFirewallLookPath = func(name string) (string, error) {
		switch name {
		case "firewall-cmd":
			return "/usr/bin/firewall-cmd", nil
		case "nft":
			return "/usr/sbin/nft", nil
		default:
			return "", errors.New("not found")
		}
	}
	hostFirewallIsExecutable = func(path string) bool { return path != "" }
	hostFirewallStatusExec = func(_ context.Context, _ string, _ ...string) ([]byte, error) {
		return []byte("running\n"), nil
	}

	firewalldRules := []string{}
	var nftCalls []string

	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		if binary == "sh" || binary == "/bin/sh" || binary == "bash" {
			t.Fatalf("forbidden shell call: %s %v", binary, args)
		}
		joined := strings.Join(args, " ")
		if strings.Contains(joined, "list ruleset") {
			var b strings.Builder
			b.WriteString("table inet firewalld {\n\tchain filter_INPUT {\n\t\ttype filter hook input priority filter + 10; policy accept;\n")
			for idx, rule := range firewalldRules {
				fmt.Fprintf(&b, "\t\t%s # handle %d\n", rule, 100+idx)
			}
			b.WriteString("\t\treject with icmpx type admin-prohibited # handle 10\n\t}\n}\n")
			return []byte(b.String()), nil
		}
		if strings.HasPrefix(joined, "insert rule inet firewalld filter_INPUT ") {
			nftCalls = append(nftCalls, joined)
			firewalldRules = append(firewalldRules, strings.TrimPrefix(joined, "insert rule inet firewalld filter_INPUT "))
			return nil, nil
		}
		if strings.HasPrefix(joined, "delete rule inet firewalld filter_INPUT handle ") {
			nftCalls = append(nftCalls, joined)
			firewalldRules = nil
			return nil, nil
		}
		return nil, nil
	}

	rememberDesiredRunningRules([]runningRule{
		{RuleID: 21, SourcePort: 18443, TargetIP: "198.51.100.2", TargetPort: 443, Protocol: "both", ForwardType: "gost"},
	})

	reconcileHostFirewallPorts()
	if len(firewalldRules) != 2 {
		t.Fatalf("expected 2 rules (tcp+udp) inserted into inet firewalld filter_INPUT, got %v", firewalldRules)
	}

	// Steady-state reconcile must issue zero insert/delete mutations.
	nftCalls = nil
	reconcileHostFirewallPorts()
	if len(nftCalls) != 0 {
		t.Fatalf("expected steady-state reconcile to emit zero mutations, got %v", nftCalls)
	}

	// Simulate firewall-cmd --reload wiping inet firewalld rules -> next reconcile restores them.
	firewalldRules = nil
	reconcileHostFirewallPorts()
	if len(firewalldRules) != 2 {
		t.Fatalf("expected reload drift recovery to restore 2 rules, got %v", firewalldRules)
	}
}

func TestApplyIptablesForwardInsertsFirewalldCompanionForwardRule(t *testing.T) {
	prevExec := forwardExecCommand
	t.Cleanup(func() { forwardExecCommand = prevExec })

	var calls []string
	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		if binary == "sh" || binary == "/bin/sh" || binary == "bash" {
			t.Fatalf("forbidden shell call: %s %v", binary, args)
		}
		joined := strings.Join(args, " ")
		calls = append(calls, binary+" "+joined)
		if strings.Contains(joined, "-C ") {
			return nil, errors.New("not present")
		}
		if strings.Contains(joined, "list ruleset") {
			return []byte(`table inet firewalld {
	chain filter_FORWARD {
		type filter hook forward priority filter + 10; policy accept;
		reject with icmpx type admin-prohibited # handle 20
	}
}
`), nil
		}
		return []byte{}, nil
	}

	err := applyIptablesForward(PortForwardSpec{
		RuleID:     77,
		Tool:       "iptables",
		Protocol:   "tcp",
		ListenPort: 19077,
		TargetHost: "203.0.113.77",
		TargetPort: 8443,
	})
	if err != nil {
		t.Fatalf("applyIptablesForward error: %v", err)
	}
	joined := strings.Join(calls, "\n")
	for _, want := range []string{
		"-t filter -I FORWARD 1 -p tcp -d 203.0.113.77 --dport 8443 -j ACCEPT -m comment --comment jf-rule-77",
		"insert rule inet firewalld filter_FORWARD meta l4proto tcp ip daddr 203.0.113.77 tcp dport 8443 ct original proto-dst 19077 accept comment \"jf-rule-77-in\"",
		"insert rule inet firewalld filter_FORWARD meta l4proto tcp ip saddr 203.0.113.77 tcp sport 8443 ct original proto-dst 19077 ct state established,related accept comment \"jf-rule-77-out\"",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing expected iptables+firewalld command %q:\n%s", want, joined)
		}
	}
}

func TestCollectManagedHostFirewallPortsSkipsLoopbackAndClearsRemovedSocat(t *testing.T) {
	resetHostFirewallTestHooks(t)

	if err := os.MkdirAll(managedRealmConfigDir, 0700); err != nil {
		t.Fatal(err)
	}
	// Loopback guard backend realm config must NOT open in public firewall.
	loopbackRealm := "[network]\nuse_udp = true\nno_tcp = false\n\n[[endpoints]]\nlisten = \"127.0.0.1:45100\"\nremote = \"198.51.100.1:443\"\n"
	if err := os.WriteFile(filepath.Join(managedRealmConfigDir, "realm-45100-both.toml"), []byte(loopbackRealm), 0600); err != nil {
		t.Fatal(err)
	}
	// Public TCP-only realm tunnel exit must open TCP only (not UDP).
	exitToml := "[network]\nno_tcp = false\nuse_udp = false\n\n[[endpoints]]\nlisten = \"[::0]:24443\"\nremote = \"127.0.0.1:9\"\n"
	if err := os.WriteFile(realmTunnelExitConfigPath, []byte(exitToml), 0600); err != nil {
		t.Fatal(err)
	}
	// Loopback failover proxy must NOT open its internal ListenPort.
	prevFailovers := failoverProxies
	failoverMu.Lock()
	failoverProxies = map[string]*failoverProxy{
		"1:10010": {
			ruleID:     1,
			sourcePort: 10010,
			spec:       failoverSpec{ListenPort: 45200, BindAddress: "127.0.0.1", Protocol: "tcp"},
		},
	}
	failoverMu.Unlock()
	t.Cleanup(func() {
		failoverMu.Lock()
		failoverProxies = prevFailovers
		failoverMu.Unlock()
	})

	// Mark socat owned, then clean up via cleanupNonGostBackendsForPort -> must not leak.
	markSocatPortOwned(19999)
	forwardExecCommand = func(_ context.Context, _ string, _ ...string) ([]byte, error) { return nil, nil }
	prevListProcs := listOSProcessesFn
	listOSProcessesFn = func() []osProcessEntry { return nil }
	t.Cleanup(func() { listOSProcessesFn = prevListProcs })
	cleanupNonGostBackendsForPort(99, 19999, "both")

	ports := collectManagedHostFirewallPorts()
	got := formatHostFirewallDesiredKey(ports)
	if got != "tcp:24443" {
		t.Fatalf("expected only tcp:24443 (loopback realm, loopback failover, cleaned socat excluded), got %q", got)
	}
}

func TestReconcileHostFirewallPortsExactCommentMatchingAndJumpReposition(t *testing.T) {
	resetHostFirewallTestHooks(t)

	hostFirewallLookPath = func(name string) (string, error) {
		if name == "iptables" {
			return "/usr/sbin/iptables", nil
		}
		return "", errors.New("not found")
	}
	hostFirewallIsExecutable = func(path string) bool { return path != "" }

	chainRules := map[string]bool{
		"-A " + jfHostFwInputChain + " -p tcp --dport 8080 -j ACCEPT -m comment --comment " + jfHostFirewallPortComment("tcp", 8080): true,
	}
	jumpShadowed := true
	var mutations []string

	forwardExecCommand = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		switch {
		case strings.Contains(joined, "-S INPUT"):
			lines := []string{"-P INPUT DROP"}
			if jumpShadowed {
				lines = append(lines,
					"-A INPUT -j ufw-before-input",
					fmt.Sprintf(`-A INPUT -j %s -m comment --comment "%s"`, jfHostFwInputChain, jfHostFirewallJumpComment()),
				)
			} else {
				lines = append(lines,
					fmt.Sprintf(`-A INPUT -j %s -m comment --comment "%s"`, jfHostFwInputChain, jfHostFirewallJumpComment()),
					"-A INPUT -j ufw-before-input",
				)
			}
			return []byte(strings.Join(lines, "\n") + "\n"), nil
		case strings.Contains(joined, "-S FORWARD"):
			return []byte("-P FORWARD ACCEPT\n"), nil
		case strings.Contains(joined, "-S "+jfHostFwInputChain):
			lines := []string{"-N " + jfHostFwInputChain}
			for r := range chainRules {
				lines = append(lines, r)
			}
			return []byte(strings.Join(lines, "\n") + "\n"), nil
		case strings.Contains(joined, "-D INPUT"):
			jumpShadowed = false
			mutations = append(mutations, joined)
			return nil, nil
		case strings.Contains(joined, "-C INPUT"):
			return nil, errors.New("not present")
		case strings.Contains(joined, "-I INPUT 1"):
			jumpShadowed = false
			mutations = append(mutations, joined)
			return nil, nil
		case strings.Contains(joined, "-C "+jfHostFwInputChain):
			return nil, errors.New("not present")
		case strings.Contains(joined, "-A "+jfHostFwInputChain):
			idx := strings.Index(joined, "-A ")
			chainRules[joined[idx:]] = true
			mutations = append(mutations, joined)
			return nil, nil
		case strings.Contains(joined, "-D "+jfHostFwInputChain):
			idx := strings.Index(joined, "-D ")
			delete(chainRules, "-A "+joined[idx+3:])
			mutations = append(mutations, joined)
			return nil, nil
		default:
			return nil, nil
		}
	}

	// Port 8080 already exists; now switch desired to ONLY port 80 (prefix of 8080!).
	// Port 80 MUST be added (not skipped due to substring match inside 8080),
	// port 8080 MUST be deleted, and shadowed jump MUST be repositioned to INPUT 1.
	rememberDesiredRunningRules([]runningRule{
		{RuleID: 1, SourcePort: 80, TargetIP: "198.51.100.1", TargetPort: 80, Protocol: "tcp", ForwardType: "gost"},
	})
	reconcileHostFirewallPorts()

	if jumpShadowed {
		t.Fatalf("expected shadowed jump rule to be repositioned to INPUT 1, mutations=%v", mutations)
	}
	want80 := "-A " + jfHostFwInputChain + " -p tcp --dport 80 -j ACCEPT -m comment --comment " + jfHostFirewallPortComment("tcp", 80)
	want8080 := "-A " + jfHostFwInputChain + " -p tcp --dport 8080 -j ACCEPT -m comment --comment " + jfHostFirewallPortComment("tcp", 8080)
	if !chainRules[want80] {
		t.Fatalf("expected port 80 to be added despite port 8080 prefix overlap; chainRules=%v mutations=%v", chainRules, mutations)
	}
	if chainRules[want8080] {
		t.Fatalf("expected stale port 8080 to be removed despite port 80 prefix overlap; chainRules=%v mutations=%v", chainRules, mutations)
	}
}

func TestReconcileHostFirewallPortsCachingAndIdlePeriodicZeroSubprocess(t *testing.T) {
	resetHostFirewallTestHooks(t)

	execCount := 0
	hostFirewallLookPath = func(name string) (string, error) {
		if name == "iptables" {
			return "/usr/sbin/iptables", nil
		}
		return "", errors.New("not found")
	}
	hostFirewallIsExecutable = func(path string) bool { return path != "" }
	forwardExecCommand = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		execCount++
		joined := strings.Join(args, " ")
		if strings.Contains(joined, "-S INPUT") {
			return []byte("-P INPUT ACCEPT\n"), nil
		}
		if strings.Contains(joined, "-S FORWARD") {
			return []byte("-P FORWARD ACCEPT\n"), nil
		}
		return nil, nil
	}

	rememberDesiredRunningRules([]runningRule{
		{RuleID: 1, SourcePort: 12000, TargetIP: "198.51.100.1", TargetPort: 443, Protocol: "tcp", ForwardType: "gost"},
	})

	// First change-triggered reconcile probes live firewall state.
	reconcileHostFirewallPortsIfChanged()
	if execCount == 0 {
		t.Fatal("expected initial reconcileHostFirewallPortsIfChanged to probe firewall")
	}

	// Steady-state repeated calls must execute ZERO subprocesses.
	execCount = 0
	reconcileHostFirewallPortsIfChanged()
	reconcileHostFirewallPortsIfChanged()
	if execCount != 0 {
		t.Fatalf("expected cached steady-state reconcileHostFirewallPortsIfChanged to run 0 subprocesses, got %d", execCount)
	}

	// Changing desired ports invalidates the cache immediately.
	rememberDesiredRunningRules(nil)
	reconcileHostFirewallPortsIfChanged()
	if execCount == 0 {
		t.Fatal("expected desired port change to trigger reconcile")
	}

	// Idle host with 0 desired ports and 0 active rules skips periodic shelling out.
	execCount = 0
	hostFirewallMu.Lock()
	lastHostFirewallReconcile = time.Now().Add(-time.Minute)
	hostFirewallMu.Unlock()
	maybeReconcileHostFirewallPeriodic(30 * time.Second)
	if execCount != 0 {
		t.Fatalf("expected idle periodic reconcile with 0 rules to run 0 subprocesses, got %d", execCount)
	}
}

func TestReconcileHostFirewallPortsCleansStaleNftRulesWhenChainNoLongerRestrictive(t *testing.T) {
	resetHostFirewallTestHooks(t)

	hostFirewallLookPath = func(name string) (string, error) {
		if name == "nft" {
			return "/usr/sbin/nft", nil
		}
		return "", errors.New("not found")
	}
	hostFirewallIsExecutable = func(path string) bool { return path != "" }

	var deletedHandles []string
	forwardExecCommand = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if strings.Contains(joined, "list ruleset") {
			// External inet filter input is now policy accept with no drop/reject,
			// but still contains a leftover jf-hostfw rule (handle 42) and another instance's rule (handle 43).
			return []byte(`table inet filter {
	chain input {
		type filter hook input priority filter; policy accept;
		meta l4proto tcp tcp dport 10001 accept comment "jf-hostfw-tcp-10001" # handle 42
		meta l4proto tcp tcp dport 10002 accept comment "jf-abc123-hostfw-tcp-10002" # handle 43
	}
}
`), nil
		}
		if strings.HasPrefix(joined, "delete rule inet filter input handle ") {
			deletedHandles = append(deletedHandles, args[len(args)-1])
		}
		return nil, nil
	}

	reconcileHostFirewallPorts()
	if len(deletedHandles) != 1 || deletedHandles[0] != "42" {
		t.Fatalf("expected only own stale handle 42 deleted (preserving sibling handle 43), got %v", deletedHandles)
	}
}

func TestHostFirewallMultiInstanceIsolationAndOwnedNftTable(t *testing.T) {
	resetHostFirewallTestHooks(t)

	prevLayout := deriveAgentInstanceLayout("/etc/justforward/agent/config.json", "https://primary.example")
	namedLayout := deriveAgentInstanceLayout("/etc/justforward/instances/abcdef123456/agent/config.json", "https://named.example")
	applyAgentInstanceLayout(namedLayout)
	t.Cleanup(func() {
		applyAgentInstanceLayout(prevLayout)
	})

	if !isJustForwardOwnedNftTable("justforward") {
		t.Fatal("named instance must still treat primary 'justforward' table as JustForward-owned")
	}
	if !isJustForwardOwnedNftTable(nftForwardTableName) {
		t.Fatalf("named instance must treat its own table %q as JustForward-owned", nftForwardTableName)
	}
	if jfHostFwInputChain != "JF_ABCDEF_IN" {
		t.Fatalf("unexpected named hostfw chain %q", jfHostFwInputChain)
	}
	if jfHostFwCommentPrefix != "jf-abcdef-hostfw-" {
		t.Fatalf("unexpected named hostfw comment prefix %q", jfHostFwCommentPrefix)
	}

	// Ensure iptablesFilterForwardIsRestrictive ignores JustForward's own ACCEPT rules when policy is ACCEPT.
	if iptablesFilterForwardIsRestrictive("-P FORWARD ACCEPT\n-A FORWARD -p tcp -d 1.2.3.4 --dport 443 -j ACCEPT -m comment --comment jf-abcdef-rule-1\n") {
		t.Fatal("expected ACCEPT policy with only JustForward rule markers to be non-restrictive")
	}
	if !iptablesFilterForwardIsRestrictive("-P FORWARD ACCEPT\n-A FORWARD -j ufw-before-forward\n") {
		t.Fatal("expected ACCEPT policy with external ufw-before-forward jump to be restrictive")
	}
}

func TestEnsureCompanionExternalNftForwardRulesBothProtocolsInsertsMissingUDP(t *testing.T) {
	prevExec := forwardExecCommand
	t.Cleanup(func() { forwardExecCommand = prevExec })

	var inserts []string
	forwardExecCommand = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if joined == "-a list ruleset" {
			return []byte(`table inet filter {
	chain forward {
		type filter hook forward priority filter; policy drop;
		meta l4proto tcp ip daddr 1.2.3.4 tcp dport 443 ct original proto-dst 10001 accept comment "jf-rule-91-in" # handle 1
		meta l4proto tcp ip saddr 1.2.3.4 tcp sport 443 ct original proto-dst 10001 ct state established,related accept comment "jf-rule-91-out" # handle 2
	}
}
`), nil
		}
		if strings.HasPrefix(joined, "insert rule ") {
			inserts = append(inserts, joined)
		}
		return nil, nil
	}

	err := ensureCompanionExternalNftForwardRules(PortForwardSpec{
		RuleID:     91,
		Protocol:   "both",
		ListenPort: 10001,
		TargetHost: "1.2.3.4",
		TargetPort: 443,
	}, true)
	if err != nil {
		t.Fatalf("ensureCompanionExternalNftForwardRules error: %v", err)
	}
	joined := strings.Join(inserts, "\n")
	if strings.Contains(joined, "meta l4proto tcp") {
		t.Fatalf("should not re-insert existing tcp companion rules:\n%s", joined)
	}
	if !strings.Contains(joined, `meta l4proto udp ip daddr 1.2.3.4 udp dport 443 ct original proto-dst 10001 accept comment "jf-rule-91-in"`) ||
		!strings.Contains(joined, `meta l4proto udp ip saddr 1.2.3.4 udp sport 443 ct original proto-dst 10001 ct state established,related accept comment "jf-rule-91-out"`) {
		t.Fatalf("expected missing udp companion rules to be inserted:\n%s", joined)
	}
}

func TestReconcileHostFirewallPortsDeduplicatesRulesAndInvalidatesCacheOnDeleteError(t *testing.T) {
	resetHostFirewallTestHooks(t)

	hostFirewallLookPath = func(name string) (string, error) {
		switch name {
		case "iptables":
			return "/usr/sbin/iptables", nil
		case "nft":
			return "/usr/sbin/nft", nil
		default:
			return "", errors.New("not found")
		}
	}
	hostFirewallIsExecutable = func(path string) bool { return path != "" }

	failIptDelete := true
	iptDeletes := 0
	var nftDeletedHandles []string
	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if strings.HasSuffix(binary, "nft") {
			if strings.Contains(joined, "list ruleset") {
				return []byte(`table inet firewalld {
	chain filter_INPUT {
		type filter hook input priority filter + 10; policy accept;
		meta l4proto tcp tcp dport 10001 accept comment "jf-hostfw-tcp-10001" # handle 50
		meta l4proto tcp tcp dport 10001 accept comment "jf-hostfw-tcp-10001" # handle 51
		reject with icmpx type admin-prohibited # handle 10
	}
}
`), nil
			}
			if strings.HasPrefix(joined, "delete rule inet firewalld filter_INPUT handle ") {
				nftDeletedHandles = append(nftDeletedHandles, args[len(args)-1])
			}
			return nil, nil
		}
		switch {
		case strings.Contains(joined, "-S INPUT"):
			return []byte("-P INPUT DROP\n-A INPUT -j " + jfHostFwInputChain + " -m comment --comment " + jfHostFirewallJumpComment() + "\n"), nil
		case strings.Contains(joined, "-S FORWARD"):
			return []byte("-P FORWARD ACCEPT\n"), nil
		case strings.Contains(joined, "-S "+jfHostFwInputChain):
			rule := "-A " + jfHostFwInputChain + " -p tcp --dport 10001 -j ACCEPT -m comment --comment " + jfHostFirewallPortComment("tcp", 10001)
			stale := "-A " + jfHostFwInputChain + " -p tcp --dport 10002 -j ACCEPT -m comment --comment " + jfHostFirewallPortComment("tcp", 10002)
			return []byte(strings.Join([]string{"-N " + jfHostFwInputChain, rule, rule, stale}, "\n") + "\n"), nil
		case strings.Contains(joined, "-D "+jfHostFwInputChain):
			iptDeletes++
			if failIptDelete {
				return []byte("xtables lock busy"), errors.New("exit 4")
			}
			return nil, nil
		default:
			return nil, nil
		}
	}

	rememberDesiredRunningRules([]runningRule{
		{RuleID: 1, SourcePort: 10001, TargetIP: "198.51.100.1", TargetPort: 443, Protocol: "tcp", ForwardType: "gost"},
	})

	// First call: duplicate nft handle 51 is deleted (keeping handle 50); iptables delete errors invalidate cache.
	reconcileHostFirewallPortsIfChanged()
	if len(nftDeletedHandles) != 1 || nftDeletedHandles[0] != "51" {
		t.Fatalf("expected duplicate nft handle 51 deleted while keeping 50, got %v", nftDeletedHandles)
	}
	if iptDeletes != 2 {
		t.Fatalf("expected 2 iptables deletes (1 stale + 1 duplicate), got %d", iptDeletes)
	}

	// Second call with unchanged desired ports MUST retry because cache was invalidated by delete error.
	failIptDelete = false
	iptDeletes = 0
	reconcileHostFirewallPortsIfChanged()
	if iptDeletes != 2 {
		t.Fatalf("expected retry after failed stale-rule deletion, got %d deletes", iptDeletes)
	}
}

func TestIptablesRuleHasJumpTargetRejectsEmptyChainName(t *testing.T) {
	if iptablesRuleHasJumpTarget("-A INPUT -p tcp --dport 80", "") {
		t.Fatal("empty chainName must not match a rule with no -j target")
	}
	if iptablesRuleHasJumpTarget("-A INPUT -j JF_INPUT", "") {
		t.Fatal("empty chainName must not match a rule with a -j target")
	}
	if !iptablesRuleHasJumpTarget("-A INPUT -j JF_INPUT -m comment --comment test", "JF_INPUT") {
		t.Fatal("expected matching -j target to return true")
	}
	if iptablesRuleHasJumpTarget("-A INPUT -j OTHER_CHAIN", "JF_INPUT") {
		t.Fatal("expected non-matching -j target to return false")
	}
}
