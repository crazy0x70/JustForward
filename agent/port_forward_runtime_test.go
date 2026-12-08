package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNormalizePortForwardSpecValidatesAndRejectsInjection(t *testing.T) {
	validCases := []PortForwardSpec{
		{RuleID: 1, Tool: "iptables", Protocol: "tcp", ListenPort: 8080, TargetHost: "203.0.113.10", TargetPort: 443},
		{RuleID: 2, Tool: "nftables", Protocol: "both", ListenPort: 8443, TargetHost: "2001:db8::10", TargetPort: 443},
		{RuleID: 3, Tool: "realm", Protocol: "udp", ListenPort: 5353, TargetHost: "upstream.example.com", TargetPort: 53, BindIP: "0.0.0.0", InterfaceName: "eth0", ZeroCopy: true, TCPFastOpen: true},
		{RuleID: 4, Tool: "socat", Protocol: "both", ListenPort: 9000, TargetHost: "198.51.100.5", TargetPort: 9001},
		{RuleID: 5, Tool: "gost", Protocol: "tcp", ListenPort: 10000, TargetHost: "api.example.org", TargetPort: 443},
	}
	for _, spec := range validCases {
		if _, err := normalizePortForwardSpec(spec, true); err != nil {
			t.Fatalf("valid spec %+v rejected: %v", spec, err)
		}
	}

	invalidCases := []struct {
		name string
		spec PortForwardSpec
	}{
		{name: "nginx rejected", spec: PortForwardSpec{Tool: "nginx", ListenPort: 8080, TargetHost: "1.1.1.1", TargetPort: 80}},
		{name: "unknown tool", spec: PortForwardSpec{Tool: "sh", ListenPort: 8080, TargetHost: "1.1.1.1", TargetPort: 80}},
		{name: "port zero", spec: PortForwardSpec{Tool: "realm", ListenPort: 0, TargetHost: "1.1.1.1", TargetPort: 80}},
		{name: "port overflow", spec: PortForwardSpec{Tool: "realm", ListenPort: 70000, TargetHost: "1.1.1.1", TargetPort: 80}},
		{name: "target port zero", spec: PortForwardSpec{Tool: "realm", ListenPort: 8080, TargetHost: "1.1.1.1", TargetPort: 0}},
		{name: "shell injection in host", spec: PortForwardSpec{Tool: "realm", ListenPort: 8080, TargetHost: "1.1.1.1;id", TargetPort: 80}},
		{name: "subshell in host", spec: PortForwardSpec{Tool: "socat", ListenPort: 8080, TargetHost: "$(whoami).evil", TargetPort: 80}},
		{name: "hostname for iptables", spec: PortForwardSpec{Tool: "iptables", ListenPort: 8080, TargetHost: "example.com", TargetPort: 80}},
		{name: "hostname for nftables", spec: PortForwardSpec{Tool: "nftables", ListenPort: 8080, TargetHost: "example.com", TargetPort: 80}},
		{name: "invalid bindIp", spec: PortForwardSpec{Tool: "realm", ListenPort: 8080, TargetHost: "1.1.1.1", TargetPort: 80, BindIP: "eth0;id"}},
		{name: "invalid interfaceName", spec: PortForwardSpec{Tool: "realm", ListenPort: 8080, TargetHost: "1.1.1.1", TargetPort: 80, InterfaceName: "eth0 && id"}},
		{name: "newline injection in listenTransport", spec: PortForwardSpec{Tool: "realm", ListenPort: 8080, TargetHost: "1.1.1.1", TargetPort: 80, ListenTransport: "tls\nremote = \"evil:1\""}},
		{name: "quote injection in remoteTransport", spec: PortForwardSpec{Tool: "realm", ListenPort: 8080, TargetHost: "1.1.1.1", TargetPort: 80, RemoteTransport: `ws;host="evil"`}},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := normalizePortForwardSpec(tc.spec, true); err == nil {
				t.Fatalf("invalid spec %+v was accepted", tc.spec)
			}
		})
	}
}

func TestRenderRealmTOMLAndSocatArgs(t *testing.T) {
	spec := PortForwardSpec{
		RuleID:               12,
		Tool:                 "realm",
		Protocol:             "both",
		ListenPort:           12345,
		TargetHost:           "203.0.113.20",
		TargetPort:           443,
		BindIP:               "0.0.0.0",
		InterfaceName:        "eth0",
		ProxyProtocolReceive: true,
		ProxyProtocolSend:    true,
		ProxyProtocolVersion: 2,
	}
	toml := renderRealmTOML(spec)
	for _, want := range []string{
		"use_udp = true",
		"[[endpoints]]",
		`listen = "0.0.0.0:12345"`,
		`remote = "203.0.113.20:443"`,
		`listen_interface = "eth0"`,
		"accept_proxy = true",
		"send_proxy = true",
		"send_proxy_version = 2",
	} {
		if !strings.Contains(toml, want) {
			t.Fatalf("realm TOML missing %q:\n%s", want, toml)
		}
	}
	if strings.Contains(toml, "zero_copy") || strings.Contains(toml, "fast_open") {
		t.Fatalf("realm 2.9 TOML should omit deprecated zero_copy/fast_open:\n%s", toml)
	}

	encryptedSpec := spec
	encryptedSpec.ListenTransport = "ws;host=www.bing.com;path=/jf-123456789abc;tls;sni=www.bing.com;insecure"
	encryptedSpec.RemoteTransport = "ws;host=www.bing.com;path=/jf-123456789abc;tls;sni=www.bing.com;insecure"
	encryptedToml := renderRealmTOML(encryptedSpec)
	for _, want := range []string{
		"use_udp = false",
		`listen_transport = "ws;host=www.bing.com;path=/jf-123456789abc;tls;sni=www.bing.com;insecure"`,
		`remote_transport = "ws;host=www.bing.com;path=/jf-123456789abc;tls;sni=www.bing.com;insecure"`,
	} {
		if !strings.Contains(encryptedToml, want) {
			t.Fatalf("encrypted realm TOML missing %q:\n%s", want, encryptedToml)
		}
	}

	tcpArgs := buildSocatArgs(PortForwardSpec{
		Tool:       "socat",
		Protocol:   "tcp",
		ListenPort: 18080,
		TargetHost: "2001:db8::9",
		TargetPort: 8443,
		BindIP:     "127.0.0.1",
	}, "tcp")
	if len(tcpArgs) != 2 ||
		tcpArgs[0] != "TCP4-LISTEN:18080,bind=127.0.0.1,fork,reuseaddr,backlog=128" ||
		tcpArgs[1] != "TCP6:[2001:db8::9]:8443" {
		t.Fatalf("unexpected socat tcp args: %#v", tcpArgs)
	}
	udpArgs := buildSocatArgs(PortForwardSpec{
		Tool:       "socat",
		Protocol:   "udp",
		ListenPort: 18081,
		TargetHost: "198.51.100.7",
		TargetPort: 53,
	}, "udp")
	if len(udpArgs) != 2 ||
		udpArgs[0] != "UDP6-LISTEN:18081,fork,reuseaddr,ipv6only=0" ||
		udpArgs[1] != "UDP:198.51.100.7:53" {
		t.Fatalf("unexpected socat udp args: %#v", udpArgs)
	}
}

func TestNativeIptablesAndNftablesForwardUseDirectArgvZeroShell(t *testing.T) {
	prevExec := forwardExecCommand
	t.Cleanup(func() { forwardExecCommand = prevExec })

	var calls []string
	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		if binary == "sh" || binary == "/bin/sh" || binary == "bash" {
			t.Fatalf("forbidden shell invocation detected: %s %v", binary, args)
		}
		line := binary + " " + strings.Join(args, " ")
		calls = append(calls, line)
		// Simulate -C rule-not-present so -A gets called cleanly.
		for _, a := range args {
			if a == "-C" {
				return nil, fmt.Errorf("not present")
			}
		}
		return []byte{}, nil
	}

	if err := applyIptablesForward(PortForwardSpec{
		RuleID:     51,
		Tool:       "iptables",
		Protocol:   "both",
		ListenPort: 22022,
		TargetHost: "203.0.113.10",
		TargetPort: 443,
	}); err != nil {
		t.Fatalf("applyIptablesForward error: %v", err)
	}
	joined := strings.Join(calls, "\n")
	for _, want := range []string{
		"-t nat -A PREROUTING -p tcp --dport 22022 -j DNAT --to-destination 203.0.113.10:443",
		"-t nat -A PREROUTING -p udp --dport 22022 -j DNAT --to-destination 203.0.113.10:443",
		"-t nat -A POSTROUTING -p tcp -d 203.0.113.10 --dport 443 -j MASQUERADE",
		"-I FORWARD 1 -p tcp -d 203.0.113.10 --dport 443 -j ACCEPT",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("iptables direct argv missing %q:\n%s", want, joined)
		}
	}

	calls = nil
	if err := applyNftablesForward(PortForwardSpec{
		RuleID:     52,
		Tool:       "nftables",
		Protocol:   "tcp",
		ListenPort: 22023,
		TargetHost: "2001:db8::52",
		TargetPort: 8443,
	}); err != nil {
		t.Fatalf("applyNftablesForward error: %v", err)
	}
	nftJoined := strings.Join(calls, "\n")
	for _, want := range []string{
		"add table inet justforward",
		"add rule inet justforward prerouting meta l4proto tcp tcp dport 22023 dnat ip6 to [2001:db8::52]:8443",
		"add rule inet justforward postrouting ct status dnat masquerade",
		"jf-rule-52-in",
		"jf-rule-52-out",
	} {
		if !strings.Contains(nftJoined, want) {
			t.Fatalf("nftables direct argv missing %q:\n%s", want, nftJoined)
		}
	}
}

func TestLookingGlassCommandEnforcesStrictIPValidation(t *testing.T) {
	cmd, args, err := lookingGlassCommand("ping", "1.1.1.1")
	if err != nil || cmd != "ping" || len(args) == 0 || args[len(args)-1] != "1.1.1.1" {
		t.Fatalf("valid IPv4 ping rejected: cmd=%q args=%v err=%v", cmd, args, err)
	}
	cmd, args, err = lookingGlassCommand("mtr6", "2606:4700:4700::1111")
	if err != nil || cmd != "mtr" || len(args) == 0 || args[len(args)-1] != "2606:4700:4700::1111" {
		t.Fatalf("valid IPv6 mtr rejected: cmd=%q args=%v err=%v", cmd, args, err)
	}
	for _, bad := range []struct {
		method string
		host   string
	}{
		{"ping", "-I"},
		{"ping", "--flood"},
		{"traceroute", "-T"},
		{"mtr", "1.1.1.1;id"},
		{"ping", "example.com"},
		{"ping", "2001:db8::1"},
		{"ping6", "1.1.1.1"},
	} {
		if _, _, err := lookingGlassCommand(bad.method, bad.host); err == nil {
			t.Fatalf("expected lookingGlassCommand(%q, %q) to fail", bad.method, bad.host)
		}
	}
}

func TestRealmMultiTargetConfigValidationAndToml(t *testing.T) {
	spec := PortForwardSpec{
		RuleID:       101,
		Tool:         "realm",
		Protocol:     "both",
		ListenPort:   24001,
		TargetHost:   "192.168.1.10",
		TargetPort:   3000,
		ExtraRemotes: []string{"192.168.1.11:3001", "example.com:8000"},
		Balance:      "roundrobin: 1, 1, 1",
	}
	normalized, err := normalizePortForwardSpec(spec, true)
	if err != nil {
		t.Fatalf("normalizePortForwardSpec rejected valid multi-target spec: %v", err)
	}
	if len(normalized.ExtraRemotes) != 2 {
		t.Fatalf("expected 2 ExtraRemotes, got %v", normalized.ExtraRemotes)
	}
	toml := renderRealmTOML(normalized)
	for _, want := range []string{
		`listen = "[::0]:24001"`,
		`remote = "192.168.1.10:3000"`,
		`extra_remotes = ["192.168.1.11:3001", "example.com:8000"]`,
		`balance = "roundrobin: 1, 1, 1"`,
	} {
		if !strings.Contains(toml, want) {
			t.Fatalf("renderRealmTOML missing %q:\n%s", want, toml)
		}
	}

	// Reject malformed extra_remotes or balance strings (injection defense)
	badSpec := spec
	badSpec.ExtraRemotes = []string{"192.168.1.11:3001\"\n[network]"}
	if _, err := normalizePortForwardSpec(badSpec, true); err == nil {
		t.Fatalf("expected malformed ExtraRemotes to be rejected")
	}
	badBal := spec
	badBal.Balance = "roundrobin: 1; rm -rf /"
	if _, err := normalizePortForwardSpec(badBal, true); err == nil {
		t.Fatalf("expected malformed Balance to be rejected")
	}
}

func TestNftAndIptablesRemovalRespectExactPortAndRuleIDBoundaries(t *testing.T) {
	prevExec := forwardExecCommand
	t.Cleanup(func() { forwardExecCommand = prevExec })

	var deletedNftHandles []string
	var deletedIptablesRules []string
	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if strings.HasSuffix(binary, "nft") {
			if len(args) >= 2 && args[0] == "-a" && args[1] == "list" {
				chain := args[len(args)-1]
				if chain == "prerouting" {
					return []byte(strings.Join([]string{
						`table inet justforward {`,
						`  chain prerouting {`,
						`    meta l4proto tcp tcp dport 80 dnat ip to 192.0.2.1:80 comment "jf-rule-1" # handle 11`,
						`    meta l4proto tcp tcp dport 8080 dnat ip to 192.0.2.10:8080 comment "jf-rule-10" # handle 22`,
						`  }`,
						`}`,
					}, "\n")), nil
				}
				return []byte(strings.Join([]string{
					`  chain forward {`,
					`    meta l4proto tcp ip daddr 192.0.2.1 tcp dport 80 counter accept comment "jf-rule-1-in" # handle 33`,
					`    meta l4proto tcp ip daddr 192.0.2.10 tcp dport 8080 counter accept comment "jf-rule-10-in" # handle 44`,
					`  }`,
				}, "\n")), nil
			}
			if len(args) >= 2 && args[0] == "delete" && args[1] == "rule" {
				deletedNftHandles = append(deletedNftHandles, args[len(args)-1])
			}
			return nil, nil
		}
		// iptables / ip6tables mock
		if strings.Contains(joined, "-t nat -S PREROUTING") {
			return []byte(strings.Join([]string{
				`-A PREROUTING -p tcp --dport 80 -j DNAT --to-destination 192.0.2.1:80 -m comment --comment jf-rule-1`,
				`-A PREROUTING -p tcp --dport 8080 -j DNAT --to-destination 192.0.2.10:8080 -m comment --comment jf-rule-10`,
			}, "\n")), nil
		}
		if strings.Contains(joined, "-t nat -S POSTROUTING") {
			return []byte(strings.Join([]string{
				`-A POSTROUTING -p tcp -d 192.0.2.1 --dport 80 -j MASQUERADE -m comment --comment jf-rule-1`,
				`-A POSTROUTING -p tcp -d 192.0.2.10 --dport 8080 -j MASQUERADE -m comment --comment jf-rule-10`,
			}, "\n")), nil
		}
		if strings.Contains(joined, "-t filter -S FORWARD") {
			return []byte(strings.Join([]string{
				`-A FORWARD -p tcp -d 192.0.2.1 --dport 80 -j ACCEPT -m comment --comment jf-rule-1`,
				`-A FORWARD -p tcp -d 192.0.2.10 --dport 8080 -j ACCEPT -m comment --comment jf-rule-10`,
			}, "\n")), nil
		}
		if strings.Contains(joined, " -D ") {
			deletedIptablesRules = append(deletedIptablesRules, binary+" "+joined)
		}
		return nil, nil
	}

	removeNftablesForwardForPort(1, 80, "tcp")
	for _, h := range deletedNftHandles {
		if h == "22" || h == "44" {
			t.Fatalf("removeNftablesForwardForPort(1, 80) wrongly deleted port 8080 / jf-rule-10 handle %s: %v", h, deletedNftHandles)
		}
	}
	if len(deletedNftHandles) < 2 {
		t.Fatalf("expected nft handles 11 and 33 deleted, got %v", deletedNftHandles)
	}

	// Call removeIptablesForwardForPort with ruleID=0 to verify it discovers jf-rule-1 from PREROUTING and cleans POSTROUTING & FORWARD without touching jf-rule-10.
	removeIptablesForwardForPort(0, 80, "tcp")
	iptJoined := strings.Join(deletedIptablesRules, "\n")
	if strings.Contains(iptJoined, "jf-rule-10") || strings.Contains(iptJoined, "8080") {
		t.Fatalf("removeIptablesForwardForPort(0, 80) wrongly deleted rule 10:\n%s", iptJoined)
	}
	for _, want := range []string{"-t nat -D PREROUTING", "-t nat -D POSTROUTING", "-t filter -D FORWARD"} {
		if !strings.Contains(iptJoined, want) {
			t.Fatalf("removeIptablesForwardForPort missed %q:\n%s", want, iptJoined)
		}
	}

	// Verify residue check does not confuse jf-rule-1 with jf-rule-10.
	snap := &kernelForwardSnapshot{
		nftLoaded: true,
		nftTable:  `meta l4proto tcp tcp dport 8080 dnat ip to 192.0.2.10:8080 comment "jf-rule-10" # handle 22`,
	}
	if snap.nftForwardRuleResiduePresent(1, 80, "tcp") {
		t.Fatal("nftForwardRuleResiduePresent(1, 80) falsely matched jf-rule-10 / port 8080")
	}
	if !snap.nftForwardRuleResiduePresent(10, 8080, "tcp") {
		t.Fatal("nftForwardRuleResiduePresent(10, 8080) should match jf-rule-10")
	}
}

func TestEnvWithoutProxyVarsAndIPv4OnlyFallback(t *testing.T) {
	cleaned := envWithoutProxyVars([]string{
		"PATH=/usr/bin",
		"HTTP_PROXY=http://127.0.0.1:7890",
		"http_proxy=http://127.0.0.1:7890",
		"HTTPS_PROXY=socks5h://127.0.0.1:1080",
		"ALL_PROXY=socks5h://127.0.0.1:1080",
		"no_proxy=localhost",
		"HOME=/root",
	})
	joined := strings.Join(cleaned, "\n")
	for _, forbidden := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "ALL_PROXY", "no_proxy"} {
		if strings.Contains(joined, forbidden) {
			t.Fatalf("envWithoutProxyVars leaked %s: %v", forbidden, cleaned)
		}
	}
	if !strings.Contains(joined, "PATH=/usr/bin") || !strings.Contains(joined, "HOME=/root") {
		t.Fatalf("envWithoutProxyVars dropped non-proxy vars: %v", cleaned)
	}

	prevV6 := hostSupportsIPv6Fn
	hostSupportsIPv6Fn = func() bool { return false }
	t.Cleanup(func() { hostSupportsIPv6Fn = prevV6 })

	toml := renderRealmTOML(PortForwardSpec{
		RuleID:     1,
		Tool:       "realm",
		Protocol:   "tcp",
		ListenPort: 9090,
		TargetHost: "198.51.100.1",
		TargetPort: 80,
	})
	if !strings.Contains(toml, `listen = "0.0.0.0:9090"`) {
		t.Fatalf("IPv4-only host should render 0.0.0.0 in Realm TOML:\n%s", toml)
	}
	tcpArgs := buildSocatArgs(PortForwardSpec{ListenPort: 9090, TargetHost: "198.51.100.1", TargetPort: 80}, "tcp")
	if !strings.HasPrefix(tcpArgs[0], "TCP4-LISTEN:9090,") {
		t.Fatalf("IPv4-only host should use TCP4-LISTEN for socat, got %#v", tcpArgs)
	}
	udpArgs := buildSocatArgs(PortForwardSpec{ListenPort: 9091, TargetHost: "198.51.100.1", TargetPort: 53}, "udp")
	if !strings.HasPrefix(udpArgs[0], "UDP4-LISTEN:9091,") {
		t.Fatalf("IPv4-only host should use UDP4-LISTEN for socat, got %#v", udpArgs)
	}
}

func TestGuardRuleDualSchemaAndActionListenPortAndHardening(t *testing.T) {
	// Flat compat payload
	var flat guardRule
	if err := json.Unmarshal([]byte(`{"ruleId":7,"sourcePort":18080,"targetIp":"127.0.0.1","targetPort":28080,"backendPort":28080,"backendForwardType":"realm","protocol":"tcp","blockHttp":true,"blockTls":true}`), &flat); err != nil {
		t.Fatalf("unmarshal flat guardRule: %v", err)
	}
	if flat.ListenPort != 18080 || !flat.Policy.BlockHTTP || flat.Policy.BlockSocks || !flat.Policy.BlockTLS {
		t.Fatalf("unexpected flat guardRule normalization: %+v", flat)
	}
	// Canonical nested payload takes precedence for listenPort
	var canonical guardRule
	if err := json.Unmarshal([]byte(`{"ruleId":8,"listenPort":19090,"sourcePort":10000,"targetIp":"127.0.0.1","targetPort":29090,"policy":{"blockSocks":true}}`), &canonical); err != nil {
		t.Fatalf("unmarshal canonical guardRule: %v", err)
	}
	if canonical.ListenPort != 19090 || !canonical.Policy.BlockSocks {
		t.Fatalf("unexpected canonical guardRule: %+v", canonical)
	}

	// effectiveActionListenPort prefers PortForward.ListenPort (loopback backendPort)
	a := action{SourcePort: 18080, PortForward: &PortForwardSpec{ListenPort: 28080}}
	if got := effectiveActionListenPort(a); got != 28080 {
		t.Fatalf("effectiveActionListenPort = %d, want 28080", got)
	}
	if got := effectiveActionListenPort(action{SourcePort: 18080}); got != 18080 {
		t.Fatalf("effectiveActionListenPort fallback = %d, want 18080", got)
	}

	// failoverProxy.stop() is idempotent
	fp := &failoverProxy{done: make(chan struct{})}
	fp.stop()
	fp.stop()

	// pingLatencyDetailed rejects flag injection
	m := pingLatencyDetailed("--flood", time.Second, 2)
	if m.Reachable || m.ProbeSuccesses != 0 {
		t.Fatalf("unexpected ping measurement for flag target: %+v", m)
	}

	// fetchPublicIP enforces address family match
	v6Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("2001:db8::1\n"))
	}))
	defer v6Srv.Close()
	v4Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("203.0.113.9\n"))
	}))
	defer v4Srv.Close()
	if got := fetchPublicIP([]string{v6Srv.URL}, false); got != "" {
		t.Fatalf("IPv4 lookup accepted IPv6 response: %q", got)
	}
	if got := fetchPublicIP([]string{v4Srv.URL}, true); got != "" {
		t.Fatalf("IPv6 lookup accepted IPv4 response: %q", got)
	}
	if got := fetchPublicIP([]string{v4Srv.URL}, false); got != "203.0.113.9" {
		t.Fatalf("IPv4 lookup failed: got %q", got)
	}
	if got := fetchPublicIP([]string{v6Srv.URL}, true); got != "2001:db8::1" {
		t.Fatalf("IPv6 lookup failed: got %q", got)
	}
}

func TestEnsureProcSysFlagSkipsWriteWhenAlreadyEnabled(t *testing.T) {
	dir := t.TempDir()
	flagPath := filepath.Join(dir, "ip_forward")
	if err := os.WriteFile(flagPath, []byte("1\n"), 0444); err != nil {
		t.Fatalf("seed read-only proc flag: %v", err)
	}
	sysctlCalled := false
	err := ensureProcSysFlag(flagPath, "net.ipv4.ip_forward", func(string) error {
		sysctlCalled = true
		return fmt.Errorf("sysctl should not run when already 1")
	})
	if err != nil {
		t.Fatalf("expected read-only enabled flag to succeed without writing: %v", err)
	}
	if sysctlCalled {
		t.Fatal("sysctl fallback should not run when proc flag is already 1")
	}

	disabledPath := filepath.Join(dir, "disabled_forward")
	if err := os.WriteFile(disabledPath, []byte("0\n"), 0444); err != nil {
		t.Fatalf("seed read-only disabled flag: %v", err)
	}
	unwritableFlagPath := disabledPath
	if os.Geteuid() == 0 {
		// root with CAP_DAC_OVERRIDE can overwrite 0444 regular files; a child path under a regular file fails with ENOTDIR even as root.
		unwritableFlagPath = filepath.Join(disabledPath, "readonly_child")
	}
	sysctlCalled = false
	err = ensureProcSysFlag(unwritableFlagPath, "net.ipv4.ip_forward", func(arg string) error {
		sysctlCalled = true
		if arg != "net.ipv4.ip_forward=1" {
			t.Fatalf("unexpected sysctl arg %q", arg)
		}
		return fmt.Errorf("read-only /proc/sys")
	})
	if err == nil {
		t.Fatal("expected error when flag is 0 and both write and sysctl fail")
	}
	if !sysctlCalled {
		t.Fatal("expected sysctl fallback when write fails and flag is 0")
	}
}

func TestNftablesForwardInstallsAndCleansCompanionIptablesForwardAccept(t *testing.T) {
	prevExec := forwardExecCommand
	t.Cleanup(func() { forwardExecCommand = prevExec })

	var calls []string
	var deletedFilterRules []string
	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		calls = append(calls, binary+" "+joined)
		if strings.HasSuffix(binary, "nft") {
			if len(args) >= 2 && args[0] == "-a" && args[1] == "list" && args[2] == "chain" && args[len(args)-1] == "prerouting" {
				return []byte(`table inet justforward {
  chain prerouting {
    tcp dport 10001 dnat ip to 1.2.3.4:58615 comment "jf-rule-71" # handle 11
  }
}`), nil
			}
			return []byte{}, nil
		}
		if strings.Contains(joined, "-t filter -S FORWARD") {
			return []byte(strings.Join([]string{
				`-P FORWARD DROP`,
				`-A FORWARD -j DOCKER-USER`,
				`-A FORWARD -p tcp -d 1.2.3.4 --dport 58615 -j ACCEPT -m comment --comment jf-rule-71`,
				`-A FORWARD -p tcp -s 1.2.3.4 --sport 58615 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT -m comment --comment jf-rule-71`,
				`-A FORWARD -p tcp -d 5.6.7.8 --dport 443 -j ACCEPT -m comment --comment jf-rule-72`,
			}, "\n")), nil
		}
		if strings.Contains(joined, " -C ") {
			return nil, fmt.Errorf("not present")
		}
		if strings.Contains(joined, "-t filter -D FORWARD") {
			deletedFilterRules = append(deletedFilterRules, joined)
		}
		return []byte{}, nil
	}

	if err := applyNftablesForward(PortForwardSpec{
		RuleID:     71,
		Tool:       "nftables",
		Protocol:   "tcp",
		ListenPort: 10001,
		TargetHost: "1.2.3.4",
		TargetPort: 58615,
	}); err != nil {
		t.Fatalf("applyNftablesForward failed: %v", err)
	}
	joined := strings.Join(calls, "\n")
	for _, want := range []string{
		"-t filter -I FORWARD 1 -p tcp -d 1.2.3.4 --dport 58615 -j ACCEPT -m comment --comment jf-rule-71",
		"-t filter -I FORWARD 1 -p tcp -s 1.2.3.4 --sport 58615 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT -m comment --comment jf-rule-71",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected companion iptables FORWARD insert %q:\n%s", want, joined)
		}
	}

	deletedFilterRules = nil
	removeNftablesForwardForPort(71, 10001, "tcp")
	delJoined := strings.Join(deletedFilterRules, "\n")
	if !strings.Contains(delJoined, "jf-rule-71") {
		t.Fatalf("expected removeNftablesForwardForPort to clean companion iptables FORWARD rules:\n%s", delJoined)
	}
	if strings.Contains(delJoined, "jf-rule-72") {
		t.Fatalf("removeNftablesForwardForPort wrongly deleted unrelated rule 72:\n%s", delJoined)
	}
}

func TestNftablesForwardInstallsAndCleansExternalNftForwardChainAccept(t *testing.T) {
	prevExec := forwardExecCommand
	t.Cleanup(func() { forwardExecCommand = prevExec })

	var calls []string
	var deletedExternal []string
	externalRuleset := strings.Join([]string{
		`table inet filter { # handle 1`,
		`	chain forward { # handle 2`,
		`		type filter hook forward priority filter; policy drop;`,
		`	}`,
		`}`,
		`table inet justforward { # handle 3`,
		`	chain prerouting { # handle 4`,
		`		type nat hook prerouting priority dstnat; policy accept;`,
		`	}`,
		`}`,
	}, "\n")
	populatedExternalRuleset := strings.Join([]string{
		`table inet filter { # handle 1`,
		`	chain forward { # handle 2`,
		`		type filter hook forward priority filter; policy drop;`,
		`		ip daddr 1.2.3.4 tcp dport 58615 ct original proto-dst 10001 accept comment "jf-rule-73-in" # handle 91`,
		`		ip saddr 1.2.3.4 tcp sport 58615 ct original proto-dst 10001 ct state established,related accept comment "jf-rule-73-out" # handle 92`,
		`		ip daddr 9.9.9.9 tcp dport 443 accept comment "jf-rule-74-in" # handle 99`,
		`	}`,
		`}`,
	}, "\n")

	deleting := false
	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		calls = append(calls, binary+" "+joined)
		if strings.HasSuffix(binary, "nft") {
			if joined == "-a list ruleset" {
				if deleting {
					return []byte(populatedExternalRuleset), nil
				}
				return []byte(externalRuleset), nil
			}
			if strings.HasPrefix(joined, "delete rule inet filter forward handle ") {
				deletedExternal = append(deletedExternal, args[len(args)-1])
			}
			return []byte{}, nil
		}
		return []byte{}, nil
	}

	if err := applyNftablesForward(PortForwardSpec{
		RuleID:     73,
		Tool:       "nftables",
		Protocol:   "tcp",
		ListenPort: 10001,
		TargetHost: "1.2.3.4",
		TargetPort: 58615,
	}); err != nil {
		t.Fatalf("applyNftablesForward failed: %v", err)
	}
	joined := strings.Join(calls, "\n")
	for _, want := range []string{
		`insert rule inet filter forward meta l4proto tcp ip daddr 1.2.3.4 tcp dport 58615 ct original proto-dst 10001 accept comment "jf-rule-73-in"`,
		`insert rule inet filter forward meta l4proto tcp ip saddr 1.2.3.4 tcp sport 58615 ct original proto-dst 10001 ct state established,related accept comment "jf-rule-73-out"`,
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected companion external nft insert %q:\n%s", want, joined)
		}
	}

	deleting = true
	removeNftablesForwardForPort(73, 10001, "tcp")
	delJoined := strings.Join(deletedExternal, ",")
	if !strings.Contains(delJoined, "91") || !strings.Contains(delJoined, "92") {
		t.Fatalf("expected handles 91 and 92 deleted from inet filter forward, got %v", deletedExternal)
	}
	if strings.Contains(delJoined, "99") {
		t.Fatalf("wrongly deleted unrelated handle 99 from inet filter forward: %v", deletedExternal)
	}
}

func TestNftablesForwardPropagatesMasqueradeError(t *testing.T) {
	prevExec := forwardExecCommand
	t.Cleanup(func() { forwardExecCommand = prevExec })

	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if strings.HasSuffix(binary, "nft") && strings.Contains(joined, "jf-dnat-masquerade") && strings.HasPrefix(joined, "add rule") {
			return []byte("Error: Could not process rule: No such file or directory"), fmt.Errorf("exit status 1")
		}
		return []byte{}, nil
	}

	err := applyNftablesForward(PortForwardSpec{
		RuleID:     75,
		Tool:       "nftables",
		Protocol:   "tcp",
		ListenPort: 10001,
		TargetHost: "1.2.3.4",
		TargetPort: 58615,
	})
	if err == nil || !strings.Contains(err.Error(), "masquerade") {
		t.Fatalf("expected masquerade failure to propagate, got %v", err)
	}
}

func TestNftForwardRulePresentRequiresMasqueradeForwardAndCompanionAccept(t *testing.T) {
	baseTable := strings.Join([]string{
		`table inet justforward {`,
		`  chain prerouting {`,
		`    tcp dport 10001 dnat ip to 1.2.3.4:58615 comment "jf-rule-81" # handle 5`,
		`  }`,
		`  chain postrouting {`,
		`    ct status dnat masquerade comment "jf-dnat-masquerade" # handle 4`,
		`  }`,
		`  chain forward {`,
		`    ip daddr 1.2.3.4 tcp dport 58615 ct original proto-dst 10001 counter accept comment "jf-rule-81-in" # handle 6`,
		`    ip saddr 1.2.3.4 tcp sport 58615 ct original proto-dst 10001 ct state established,related counter accept comment "jf-rule-81-out" # handle 7`,
		`  }`,
		`}`,
	}, "\n")

	makeSnap := func(nftTable, iptFwd, ruleset string) *kernelForwardSnapshot {
		return &kernelForwardSnapshot{
			nftLoaded:             true,
			nftTable:              nftTable,
			nftRulesetLoaded:      true,
			nftRuleset:            ruleset,
			iptablesFilterLoaded:  map[string]bool{"iptables": true},
			iptablesFilterForward: map[string]string{"iptables": iptFwd},
		}
	}

	if makeSnap(strings.ReplaceAll(baseTable, "jf-dnat-masquerade", "other"), "-P FORWARD ACCEPT\n", "").nftForwardRulePresent(81, 10001, "1.2.3.4", 58615, "tcp") {
		t.Fatal("expected false when jf-dnat-masquerade is missing")
	}
	if makeSnap(strings.ReplaceAll(baseTable, "jf-rule-81-out", "other"), "-P FORWARD ACCEPT\n", "").nftForwardRulePresent(81, 10001, "1.2.3.4", 58615, "tcp") {
		t.Fatal("expected false when forward-out rule is missing")
	}
	if makeSnap(baseTable, "-P FORWARD DROP\n-A FORWARD -j DOCKER-USER\n", "").nftForwardRulePresent(81, 10001, "1.2.3.4", 58615, "tcp") {
		t.Fatal("expected false when restrictive iptables FORWARD chain lacks jf-rule-81")
	}
	extDropOnly := "table inet filter {\n  chain forward {\n    type filter hook forward priority filter; policy drop;\n  }\n}\n"
	if makeSnap(baseTable, "-P FORWARD ACCEPT\n", extDropOnly).nftForwardRulePresent(81, 10001, "1.2.3.4", 58615, "tcp") {
		t.Fatal("expected false when external inet filter forward drop chain lacks jf-rule-81")
	}
	extWithRule := "table inet filter {\n  chain forward {\n    type filter hook forward priority filter; policy drop;\n    ip daddr 1.2.3.4 accept comment \"jf-rule-81-in\"\n    ip saddr 1.2.3.4 accept comment \"jf-rule-81-out\"\n  }\n}\n"
	iptWithRule := "-P FORWARD DROP\n-A FORWARD -p tcp -d 1.2.3.4 --dport 58615 -j ACCEPT -m comment --comment jf-rule-81\n"
	if !makeSnap(baseTable, iptWithRule, extWithRule).nftForwardRulePresent(81, 10001, "1.2.3.4", 58615, "tcp") {
		t.Fatal("expected true when prerouting, masquerade, forward, and companion accept rules are all present")
	}
}
