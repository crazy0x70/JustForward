package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func resetAgentInstanceContextForTest(t *testing.T) {
	t.Helper()
	logDir := t.TempDir()
	agentLogDir = logDir
	agentLogPath = filepath.Join(logDir, "agent-go.log")
	t.Cleanup(func() {
		configureAgentInstanceContext(defaultConfigPath, "")
		ownedSocatPortsMu.Lock()
		ownedSocatPortsMem = map[int]bool{}
		ownedSocatPortsMu.Unlock()
		loopbackRemapMu.Lock()
		guardBackendAssignments = map[int]loopbackPortAssignment{}
		failoverBackendAssignments = map[int]loopbackPortAssignment{}
		loopbackRemapsLoadedDir = ""
		loopbackRemapMu.Unlock()
		_ = applyHeartbeatState(heartbeatResp{
			RunningRules:      []runningRule{},
			RuleLatencyProbes: []ruleLatencyProbe{},
			GuardRules:        []guardRule{},
		})
	})
}

func TestCanonicalPanelURLAndPanelURLKeyParity(t *testing.T) {
	cases := []struct {
		raw       string
		wantCanon string
	}{
		{
			raw:       "  HTTPS://Panel-A.Example.COM:443/// ",
			wantCanon: "https://panel-a.example.com",
		},
		{
			raw:       "http://PANEL-B.Example.com:80/",
			wantCanon: "http://panel-b.example.com",
		},
		{
			raw:       "https://panel-c.example.com:8443/sub/path///",
			wantCanon: "https://panel-c.example.com:8443/sub/path",
		},
		{
			raw:       "https://[2001:DB8::1]:443/",
			wantCanon: "https://[2001:db8::1]",
		},
		{
			raw:       "http://[2001:DB8::1]:8080/",
			wantCanon: "http://[2001:db8::1]:8080",
		},
		{
			raw:       "http://[2001:0DB8:0:0:0:0:0:1]:54321/",
			wantCanon: "http://[2001:db8::1]:54321",
		},
		{
			raw:       "https://[FE80:0000:0000:0000:0202:B3FF:FE1E:8329]:443/",
			wantCanon: "https://[fe80::202:b3ff:fe1e:8329]",
		},
		{
			raw:       "http://[0:0:0:0:0:0:0:1]:80/",
			wantCanon: "http://[::1]",
		},
		{
			raw:       "http://127.0.0.1:443/",
			wantCanon: "http://127.0.0.1:443",
		},
		{
			raw:       "https://127.0.0.1:80/",
			wantCanon: "https://127.0.0.1:80",
		},
	}

	for _, tc := range cases {
		gotCanon := canonicalPanelURL(tc.raw)
		if gotCanon != tc.wantCanon {
			t.Fatalf("canonicalPanelURL(%q) = %q, want %q", tc.raw, gotCanon, tc.wantCanon)
		}
		sum := sha256.Sum256([]byte(tc.wantCanon))
		wantKey := hex.EncodeToString(sum[:])[:12]
		gotKey := panelURLKey(tc.raw)
		if gotKey != wantKey {
			t.Fatalf("panelURLKey(%q) = %q, want %q", tc.raw, gotKey, wantKey)
		}
	}

	// Cross-check parity with scripts/install-agent.sh on Unix hosts where /bin/sh is available.
	if runtime.GOOS != "windows" {
		scriptPath := filepath.Clean(filepath.Join("..", "scripts", "install-agent.sh"))
		if _, err := os.Stat(scriptPath); err == nil {
			for _, tc := range cases {
				shCode := fmt.Sprintf(`
sed '/^configure_options_and_proxy /,$d' %q > "$TMP_INSTALLER"
. "$TMP_INSTALLER"
c=$(canonical_panel_url %q)
k=$(panel_url_key %q)
printf '%%s|%%s\n' "$c" "$k"
`, scriptPath, tc.raw, tc.raw)
				tmpInstaller := filepath.Join(t.TempDir(), "installer-lib.sh")
				cmd := exec.Command("/bin/sh", "-c", shCode)
				cmd.Env = append(os.Environ(), "TMP_INSTALLER="+tmpInstaller)
				out, err := cmd.CombinedOutput()
				if err != nil {
					t.Fatalf("posix sh parity check failed for %q: %v\n%s", tc.raw, err, string(out))
				}
				parts := strings.Split(strings.TrimSpace(string(out)), "|")
				if len(parts) != 2 {
					t.Fatalf("unexpected sh output %q", string(out))
				}
				if parts[0] != tc.wantCanon {
					t.Fatalf("sh canonical_panel_url(%q) = %q, want %q", tc.raw, parts[0], tc.wantCanon)
				}
				if parts[1] != panelURLKey(tc.raw) {
					t.Fatalf("sh panel_url_key(%q) = %q, want %q", tc.raw, parts[1], panelURLKey(tc.raw))
				}
			}
		}
	}
}

func TestPerPanelInstanceLockAllowsDifferentPanelsAndBlocksSameCanonicalPanel(t *testing.T) {
	resetAgentInstanceContextForTest(t)

	tmpDir := t.TempDir()
	lockDir := filepath.Join(tmpDir, "locks")
	t.Setenv("JUSTFORWARD_AGENT_LOCK_DIR", lockDir)

	cfgA1Path := filepath.Join(tmpDir, "slot-a1", "config.json")
	cfgA2Path := filepath.Join(tmpDir, "slot-a2", "config.json")
	cfgBPath := filepath.Join(tmpDir, "slot-b", "config.json")
	for _, p := range []string{cfgA1Path, cfgA2Path, cfgBPath} {
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(cfgA1Path, []byte(`{"panelUrl":"HTTPS://Panel-Alpha.Example.COM:443/","token":"tok_a1","interval":30}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgA2Path, []byte(`{"panelUrl":"https://panel-alpha.example.com","token":"tok_a2","interval":30}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgBPath, []byte(`{"panelUrl":"https://panel-beta.example.com:8443/","token":"tok_b","interval":30}`), 0600); err != nil {
		t.Fatal(err)
	}

	lockA1, err := acquireAgentInstanceLock(cfgA1Path)
	if err != nil {
		t.Fatalf("acquireAgentInstanceLock(cfgA1) failed: %v", err)
	}
	defer lockA1.Close()

	wantLockA := filepath.Join(lockDir, "panel-"+panelURLKey("https://panel-alpha.example.com")+".lock")
	if lockA1.Path() != wantLockA {
		t.Fatalf("lockA1.Path() = %q, want %q", lockA1.Path(), wantLockA)
	}

	// Second Agent with SAME canonical panelUrl in a DIFFERENT directory MUST fail immediately.
	if dupLock, dupErr := acquireAgentInstanceLock(cfgA2Path); dupErr == nil {
		_ = dupLock.Close()
		t.Fatal("expected duplicate canonical panelUrl lock acquisition to fail")
	} else if !errors.Is(dupErr, errAgentInstanceLocked) && runtime.GOOS != "windows" {
		t.Fatalf("expected errAgentInstanceLocked, got %v", dupErr)
	}

	// Second Agent with DIFFERENT panelUrl MUST succeed concurrently.
	lockB, err := acquireAgentInstanceLock(cfgBPath)
	if err != nil {
		t.Fatalf("acquireAgentInstanceLock(cfgB) failed while lockA1 held: %v", err)
	}
	defer lockB.Close()

	wantLockB := filepath.Join(lockDir, "panel-"+panelURLKey("https://panel-beta.example.com:8443")+".lock")
	if lockB.Path() != wantLockB || lockB.Path() == lockA1.Path() {
		t.Fatalf("lockB.Path() = %q, want distinct %q", lockB.Path(), wantLockB)
	}

	// Releasing lockA1 allows cfgA2 to acquire panel-alpha lock while lockB remains held.
	if err := lockA1.Close(); err != nil {
		t.Fatalf("lockA1.Close(): %v", err)
	}
	lockA2, err := acquireAgentInstanceLock(cfgA2Path)
	if err != nil {
		t.Fatalf("acquireAgentInstanceLock(cfgA2) after release failed: %v", err)
	}
	_ = lockA2.Close()
}

func TestNamedInstanceLayoutManagedConfigRemapAndNetfilterLimits(t *testing.T) {
	resetAgentInstanceContextForTest(t)

	hostRoot := t.TempDir()
	panelBURL := "https://panel-two.example.com"
	keyB := panelURLKey(panelBURL)
	namedCfgPath := filepath.Join(hostRoot, "etc", "justforward", "instances", keyB, "agent", "config.json")
	if err := os.MkdirAll(filepath.Dir(namedCfgPath), 0700); err != nil {
		t.Fatal(err)
	}

	layout := configureAgentInstanceContext(namedCfgPath, panelBURL)
	if !layout.IsNamedSlot || layout.SlotKey != keyB {
		t.Fatalf("expected named slot %q, got %+v", keyB, layout)
	}
	if agentServiceName != "justforward-agent-"+keyB {
		t.Fatalf("agentServiceName = %q, want %q", agentServiceName, "justforward-agent-"+keyB)
	}
	wantBin := filepath.Join(hostRoot, "usr", "local", "lib", "justforward", keyB, "justforward-agent")
	if agentBinaryPath != wantBin {
		t.Fatalf("agentBinaryPath = %q, want %q", agentBinaryPath, wantBin)
	}
	wantRtDir := filepath.Join(hostRoot, "etc", "justforward", "instances", keyB, "runtime")
	if managedRuntimeConfigDir != wantRtDir {
		t.Fatalf("managedRuntimeConfigDir = %q, want %q", managedRuntimeConfigDir, wantRtDir)
	}

	// Verify Netfilter chain & ipset length limits (xtables <= 28, ipset <= 31 including _T swap suffix).
	for _, chain := range []string{
		portLimitChain(portLimitDispatchPrefix, []portAccessLimitSpec{{UserID: 7, MaxIPs: 3, Ports: []int{65535}}}),
		portLimitChain(portLimitCounterPrefix, 65535),
		portLimitChain(ipLimitDispatchPrefix, 199),
		portLimitChain(ipLimitCounterPrefix, []any{199, true}),
	} {
		if len(chain) > 28 {
			t.Fatalf("xtables chain %q length %d exceeds Linux 28-char limit", chain, len(chain))
		}
		if !strings.HasPrefix(chain, "JF"+strings.ToUpper(keyB[:6])) {
			t.Fatalf("expected chain %q to carry instance prefix JF%s", chain, strings.ToUpper(keyB[:6]))
		}
		if managedLimitChain(chain, []string{"JF_PD_", "JF_PC_", "JF_ID_", "JF_IU_"}) {
			t.Fatalf("primary slot prefix wrongly matched named instance chain %q", chain)
		}
	}
	setV4, setV6 := ipLimitSetName(199, false), ipLimitSetName(199, true)
	for _, setName := range []string{setV4, setV6, setV4 + "_T", setV6 + "_T"} {
		if len(setName) > 31 {
			t.Fatalf("ipset name %q length %d exceeds Linux 31-char limit", setName, len(setName))
		}
	}
	if nftForwardTableName != "justforward_"+keyB[:8] {
		t.Fatalf("nftForwardTableName = %q", nftForwardTableName)
	}
	if nftProcessTrafficTable != "justforward_traffic_"+keyB[:8] {
		t.Fatalf("nftProcessTrafficTable = %q", nftProcessTrafficTable)
	}
	if connectionLimitTable != "jf_connlimit_"+keyB[:8] {
		t.Fatalf("connectionLimitTable = %q", connectionLimitTable)
	}
	for _, tbl := range []string{nftForwardTableName, nftProcessTrafficTable, connectionLimitTable} {
		if len(tbl) > 31 {
			t.Fatalf("nft table %q length %d exceeds Linux <4.18 NFT_TABLE_MAXNAMELEN (31)", tbl, len(tbl))
		}
	}
	if jfRuleComment(18) != "jf-"+keyB[:6]+"-rule-18" {
		t.Fatalf("jfRuleComment(18) = %q", jfRuleComment(18))
	}
	if jfStatComment("2080", "in") != "jf-"+keyB[:6]+"-stat-2080:in" {
		t.Fatalf("jfStatComment = %q", jfStatComment("2080", "in"))
	}

	// Verify 6-char named slot key also gets full Netfilter namespacing (no >=8 gap).
	shortCfgPath := filepath.Join(hostRoot, "etc", "justforward", "instances", "abcdef", "agent", "config.json")
	shortLayout := configureAgentInstanceContext(shortCfgPath, "https://short-slot.example.com")
	if !shortLayout.IsNamedSlot || shortLayout.SlotKey != "abcdef" {
		t.Fatalf("expected 6-char named slot abcdef, got %+v", shortLayout)
	}
	if nftForwardTableName != "justforward_abcdef" || jfRuleCommentPrefix != "jf-abcdef-rule-" || portLimitDispatchPrefix != "JFABCDEFPD_" {
		t.Fatalf("6-char slot failed Netfilter namespacing: nft=%q rule=%q chain=%q", nftForwardTableName, jfRuleCommentPrefix, portLimitDispatchPrefix)
	}
	layout = configureAgentInstanceContext(namedCfgPath, panelBURL)

	// Cross-instance iptables comment isolation.
	if lineBelongsToCurrentInstanceIptables("-A PREROUTING -p tcp --dport 80 -j DNAT --to-destination 1.1.1.1:80 -m comment --comment jf-rule-1") {
		t.Fatal("named instance B must NOT claim primary instance rule comment jf-rule-1")
	}
	if !lineBelongsToCurrentInstanceIptables("-A PREROUTING -p tcp --dport 80 -j DNAT --to-destination 1.1.1.1:80 -m comment --comment " + jfRuleComment(1)) {
		t.Fatal("named instance B must claim its own rule comment")
	}

	// Transparent remapping of panel-emitted /etc/justforward/runtime/gost.json and unix:///run/justforward-agent/...
	panelGostJSON := `{"api":{"addr":"unix:///run/justforward-agent/gost-api/justforward-runtime.sock"},"services":[{"name":"jf-11-tcp","addr":":21011","listener":{"type":"tcp"}}]}`
	spec := managedConfigSpec{
		Path:          "/etc/justforward/runtime/gost.json",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(panelGostJSON)),
		Mode:          0600,
		ServiceName:   "",
	}
	tx, err := applyManagedConfigs([]managedConfigSpec{spec})
	if err != nil {
		t.Fatalf("applyManagedConfigs failed: %v", err)
	}
	if len(tx.backups) != 1 {
		t.Fatalf("expected 1 backup, got %d", len(tx.backups))
	}
	writtenPath := filepath.Join(wantRtDir, "gost.json")
	rawOnDisk, err := os.ReadFile(writtenPath)
	if err != nil {
		t.Fatalf("expected remapped config at %s: %v", writtenPath, err)
	}
	wantSock := "unix://" + filepath.ToSlash(filepath.Join(layout.RunDir, "gost-api", "justforward-runtime.sock"))
	if !strings.Contains(string(rawOnDisk), wantSock) {
		t.Fatalf("expected socket addr rewritten to %q, got %s", wantSock, string(rawOnDisk))
	}
	if !managedConfigMatchesDesired(spec) {
		t.Fatal("managedConfigMatchesDesired must match remapped path & content")
	}
	listens, ok := managedConfigRuntimeListens(spec)
	if !ok || len(listens) != 1 || addrPort(listens[0].Addr) != 21011 {
		t.Fatalf("managedConfigRuntimeListens failed after remap: ok=%v listens=%+v", ok, listens)
	}

	// Fail-closed: traversal paths must still be rejected.
	badSpec := managedConfigSpec{
		Path:          "/etc/justforward/runtime/../outside.json",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(`{}`)),
	}
	if _, err := applyManagedConfigs([]managedConfigSpec{badSpec}); err == nil {
		t.Fatal("expected traversal path to be rejected")
	}
}

func TestMultiInstanceOrphanScannerAndSelfUninstallPreserveSiblingInstances(t *testing.T) {
	resetAgentUninstallTestHooks(t)
	resetAgentInstanceContextForTest(t)

	root := t.TempDir()
	uninstallRootDir = root
	uninstallExitDelay = 0
	forwardExecCommand = func(_ context.Context, _ string, _ ...string) ([]byte, error) { return nil, nil }
	detectAgentInitSystemFn = func() (agentServiceManagerKind, string) { return serviceManagerNone, "" }
	resolveSelfExecutablePath = func() (string, error) { return "", errors.New("none") }
	exitProcessFn = func(int) {}

	panelAURL := "https://panel-a.example.com"
	panelBURL := "https://panel-b.example.com"
	keyB := panelURLKey(panelBURL)

	primaryCfg := filepath.Join(root, "etc/justforward/agent/config.json")

	// Seed files for BOTH Primary Slot (Panel A) and Named Slot (Panel B).
	primaryFiles := []string{
		"etc/justforward/agent/config.json",
		"etc/justforward/runtime/gost.json",
		"etc/justforward/realm/realm-18080-tcp.toml",
		"var/lib/justforward-agent/port_18081.rule",
		"var/lib/justforward-agent/socat_18081.owned",
		"var/log/justforward-agent/agent-go.log",
		"run/justforward-agent/gost-api/justforward-runtime.sock",
		"usr/local/bin/justforward-agent",
		"usr/local/bin/justforward-runtime",
	}
	namedFiles := []string{
		"etc/justforward/instances/" + keyB + "/agent/config.json",
		"etc/justforward/instances/" + keyB + "/runtime/gost.json",
		"etc/justforward/instances/" + keyB + "/realm/realm-29090-tcp.toml",
		"var/lib/justforward-agent-" + keyB + "/port_29091.rule",
		"var/lib/justforward-agent-" + keyB + "/socat_29091.owned",
		"var/log/justforward-agent-" + keyB + "/agent-go.log",
		"run/justforward-agent-" + keyB + "/gost-api/justforward-runtime.sock",
		"usr/local/lib/justforward/" + keyB + "/justforward-agent",
		"usr/local/lib/justforward/" + keyB + "/justforward-runtime",
	}
	for _, rel := range append(append([]string{}, primaryFiles...), namedFiles...) {
		seedFileForUninstallTest(t, filepath.Join(root, rel), 0644)
	}

	// Configure as Primary Slot (Panel A) under root.
	layoutA := configureAgentInstanceContext(primaryCfg, panelAURL)
	if layoutA.IsNamedSlot {
		t.Fatal("expected primary slot for Panel A")
	}
	if !hostHasOtherAgentInstances() {
		t.Fatal("expected hostHasOtherAgentInstances() == true when Named Slot B exists")
	}

	var mu sync.Mutex
	alive := map[int]bool{
		51001: true, // Panel A GOST
		51002: true, // Panel A Realm
		51003: true, // Panel A owned Socat (port 18081)
		52001: true, // Panel B GOST (MUST SURVIVE)
		52002: true, // Panel B Realm (MUST SURVIVE)
		52003: true, // Panel B Socat on port 29091 (MUST SURVIVE)
	}
	killed := map[int]bool{}

	listOSProcessesFn = func() []osProcessEntry {
		return []osProcessEntry{
			{PID: 51001, Exe: layoutA.RuntimeBinaryPath, Args: []string{layoutA.RuntimeBinaryPath, "-C", layoutA.ManagedRuntimeConfigDir + "/gost.json"}},
			{PID: 51002, Exe: "/usr/local/bin/realm", Args: []string{"/usr/local/bin/realm", "-c", layoutA.ManagedRealmConfigDir + "/realm-18080-tcp.toml"}},
			{PID: 51003, Exe: "/usr/bin/socat", Args: []string{"socat", "TCP4-LISTEN:18081,fork,reuseaddr", "TCP:127.0.0.1:80"}},
			{PID: 52001, Exe: filepath.Join(root, "usr/local/lib/justforward", keyB, "justforward-runtime"), Args: []string{"justforward-runtime", "-C", filepath.Join(root, "etc/justforward/instances", keyB, "runtime/gost.json")}},
			{PID: 52002, Exe: "/usr/local/bin/realm", Args: []string{"/usr/local/bin/realm", "-c", filepath.Join(root, "etc/justforward/instances", keyB, "realm/realm-29090-tcp.toml")}},
			{PID: 52003, Exe: "/usr/bin/socat", Args: []string{"socat", "TCP4-LISTEN:29091,fork,reuseaddr", "TCP:127.0.0.1:81"}},
		}
	}
	isOrphanPIDAliveFn = func(pid int) bool {
		mu.Lock()
		defer mu.Unlock()
		return alive[pid]
	}
	killOrphanPIDFn = func(pid int, _ syscall.Signal) error {
		mu.Lock()
		defer mu.Unlock()
		killed[pid] = true
		delete(alive, pid)
		return nil
	}

	// Uninstall Primary Slot (Panel A) while Named Slot (Panel B) is active!
	performAgentUninstall()

	for _, pidA := range []int{51001, 51002, 51003} {
		if !killed[pidA] {
			t.Fatalf("expected Panel A process pid=%d to be terminated on Panel A uninstall", pidA)
		}
	}
	for _, pidB := range []int{52001, 52002, 52003} {
		if killed[pidB] {
			t.Fatalf("Panel B process pid=%d MUST NOT be killed when Panel A uninstalls!", pidB)
		}
	}
	for _, rel := range primaryFiles {
		if _, err := os.Stat(filepath.Join(root, rel)); !os.IsNotExist(err) {
			t.Fatalf("expected Panel A file %s removed, err=%v", rel, err)
		}
	}
	for _, rel := range namedFiles {
		if _, err := os.Stat(filepath.Join(root, rel)); err != nil {
			t.Fatalf("Panel B file %s MUST be preserved when Panel A uninstalls: %v", rel, err)
		}
	}
}

func TestGuardBackendLoopbackPortCollisionAutoFallbackAndPersistence(t *testing.T) {
	resetAgentInstanceContextForTest(t)

	// Bind a real TCP listener in 40000..59999 simulating Panel A occupying that loopback port.
	var occupiedLn net.Listener
	var occupiedPort int
	for p := 41200; p <= 41350; p++ {
		ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", p))
		if err == nil {
			occupiedLn = ln
			occupiedPort = p
			break
		}
	}
	if occupiedLn == nil {
		t.Skip("unable to bind loopback test port in 41200..41350")
	}
	defer occupiedLn.Close()

	gostCfg := fmt.Sprintf(`{"services":[{"name":"jf-77-tcp","addr":"127.0.0.1:%d","listener":{"type":"tcp"}}]}`, occupiedPort)
	resp := heartbeatResp{
		RunningRules: []runningRule{
			{RuleID: 77, SourcePort: 25077, TargetIP: "198.51.100.9", TargetPort: 443, Protocol: "tcp", ForwardType: "guard"},
		},
		GuardRules: []guardRule{
			{
				RuleID:             77,
				ListenPort:         25077,
				BackendPort:        occupiedPort,
				TargetIP:           "127.0.0.1",
				TargetPort:         occupiedPort,
				Protocol:           "tcp",
				BackendForwardType: "gost",
			},
		},
		DesiredState: &desiredState{
			ConfigRevision: 1,
			ConfigHash:     "rev-1",
			Actions: []action{
				{
					Op:          "apply",
					StatusType:  "runtime",
					ForwardType: "gost-runtime-sync",
					ManagedConfigs: []managedConfigSpec{
						{
							Path:          "/etc/justforward/runtime/gost.json",
							ContentBase64: base64.StdEncoding.EncodeToString([]byte(gostCfg)),
						},
					},
				},
				{
					Op:          "apply",
					RuleID:      77,
					StatusType:  "rule",
					ForwardType: "gost",
					SourcePort:  25077,
					Protocol:    "tcp",
					PortForward: &PortForwardSpec{
						RuleID:     77,
						Tool:       "gost",
						BindIP:     "127.0.0.1",
						ListenPort: occupiedPort,
						TargetHost: "198.51.100.9",
						TargetPort: 443,
						Protocol:   "tcp",
					},
				},
			},
		},
	}

	remapHeartbeatInternalLoopbackPorts(&resp)
	actualPort := resp.GuardRules[0].BackendPort
	if actualPort == occupiedPort || actualPort < internalLoopbackPortMin || actualPort > internalLoopbackPortMax {
		t.Fatalf("expected fallback loopback port in [%d,%d] != %d, got %d", internalLoopbackPortMin, internalLoopbackPortMax, occupiedPort, actualPort)
	}
	if resp.GuardRules[0].TargetPort != actualPort {
		t.Fatalf("GuardRules[0].TargetPort = %d, want %d", resp.GuardRules[0].TargetPort, actualPort)
	}
	if resp.DesiredState.Actions[1].SourcePort != 25077 || resp.DesiredState.Actions[1].PortForward.ListenPort != actualPort {
		t.Fatalf("apply action PortForward.ListenPort was not rewritten in lockstep: %+v", resp.DesiredState.Actions[1].PortForward)
	}
	decodedGost, err := base64.StdEncoding.DecodeString(resp.DesiredState.Actions[0].ManagedConfigs[0].ContentBase64)
	if err != nil {
		t.Fatal(err)
	}
	wantAddr := fmt.Sprintf("127.0.0.1:%d", actualPort)
	if !strings.Contains(string(decodedGost), wantAddr) {
		t.Fatalf("expected gost.json service addr rewritten to %q, got %s", wantAddr, string(decodedGost))
	}

	// Commit heartbeat state, then simulate a compact delta heartbeat (GuardRules == nil)
	// and verify the SAME fallback port is preserved!
	_ = applyHeartbeatState(resp)
	deltaResp := heartbeatResp{
		GuardRules: nil,
		DesiredState: &desiredState{
			ConfigRevision: 2,
			ConfigHash:     "rev-2",
			Actions: []action{
				{
					Op:          "apply",
					StatusType:  "runtime",
					ForwardType: "gost-runtime-sync",
					ManagedConfigs: []managedConfigSpec{
						{
							Path:          "/etc/justforward/runtime/gost.json",
							ContentBase64: base64.StdEncoding.EncodeToString([]byte(gostCfg)),
						},
					},
				},
			},
		},
	}
	remapHeartbeatInternalLoopbackPorts(&deltaResp)
	decodedDeltaGost, _ := base64.StdEncoding.DecodeString(deltaResp.DesiredState.Actions[0].ManagedConfigs[0].ContentBase64)
	if !strings.Contains(string(decodedDeltaGost), wantAddr) {
		t.Fatalf("delta heartbeat lost persisted fallback port %q: %s", wantAddr, string(decodedDeltaGost))
	}

	// Verify remove action (even when BindIP is omitted, like Realm Tunnel remove)
	// rewrites PortForward.ListenPort to actualPort so teardown cleans the real listener.
	removeResp := heartbeatResp{
		GuardRules: []guardRule{},
		DesiredState: &desiredState{
			ConfigRevision: 3,
			ConfigHash:     "rev-3",
			Actions: []action{
				{
					Op:          "remove",
					RuleID:      77,
					StatusType:  "rule",
					ForwardType: "realm",
					SourcePort:  25077,
					Protocol:    "tcp",
					PortForward: &PortForwardSpec{
						RuleID:     77,
						Tool:       "realm",
						ListenPort: occupiedPort,
						Protocol:   "tcp",
					},
				},
			},
		},
	}
	remapHeartbeatInternalLoopbackPorts(&removeResp)
	if removeResp.DesiredState.Actions[0].PortForward.ListenPort != actualPort {
		t.Fatalf("remove action PortForward.ListenPort = %d, want %d", removeResp.DesiredState.Actions[0].PortForward.ListenPort, actualPort)
	}

	// Also verify op: "remove" when Panel's candidate desiredPort shifted on a later heartbeat
	// (e.g. occupiedPorts caused Panel to compute occupiedPort+1 != prev.desiredPort).
	reapplyResp := resp
	remapHeartbeatInternalLoopbackPorts(&reapplyResp)
	shiftedPort := occupiedPort + 1
	if shiftedPort == actualPort {
		shiftedPort = occupiedPort + 2
	}
	shiftedRemoveResp := heartbeatResp{
		GuardRules: []guardRule{},
		DesiredState: &desiredState{
			ConfigRevision: 4,
			ConfigHash:     "rev-4",
			Actions: []action{
				{
					Op:          "remove",
					RuleID:      77,
					StatusType:  "rule",
					ForwardType: "realm",
					SourcePort:  25077,
					Protocol:    "tcp",
					PortForward: &PortForwardSpec{
						RuleID:     77,
						Tool:       "realm",
						ListenPort: shiftedPort,
						Protocol:   "tcp",
					},
				},
			},
		},
	}
	remapHeartbeatInternalLoopbackPorts(&shiftedRemoveResp)
	if shiftedRemoveResp.DesiredState.Actions[0].PortForward.ListenPort != actualPort {
		t.Fatalf("shifted remove action PortForward.ListenPort = %d, want %d (shifted=%d)", shiftedRemoveResp.DesiredState.Actions[0].PortForward.ListenPort, actualPort, shiftedPort)
	}
}

func TestOccupiedPortsWireContractInRegisterAndHeartbeat(t *testing.T) {
	resetAgentInstanceContextForTest(t)
	isolateAgentInstallation(t)

	stateDir := t.TempDir()
	agentStateDir = stateDir
	trafficStateDir = stateDir
	if err := os.WriteFile(filepath.Join(stateDir, "port_10001.rule"), []byte("501"), 0644); err != nil {
		t.Fatal(err)
	}

	// Seed public IP cache so register/heartbeat never hit external IP echo services.
	publicIPMu.Lock()
	prevIPv4, prevIPv6, prevChecked := publicIPv4Cache, publicIPv6Cache, publicIPCheckedAt
	publicIPv4Cache = "203.0.113.55"
	publicIPv6Cache = ""
	publicIPCheckedAt = time.Now()
	publicIPMu.Unlock()
	t.Cleanup(func() {
		publicIPMu.Lock()
		publicIPv4Cache = prevIPv4
		publicIPv6Cache = prevIPv6
		publicIPCheckedAt = prevChecked
		publicIPMu.Unlock()
	})

	prevCapture := captureRuntimeListenSnapshotFn
	t.Cleanup(func() { captureRuntimeListenSnapshotFn = prevCapture })

	var mu sync.Mutex
	var registerBodies []map[string]any
	var heartbeatBodies []map[string]any

	const testToken = "tok_occupied_ports_contract"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		if r.URL.Path == "/api/sync" {
			var env envelope
			if json.Unmarshal(raw, &env) == nil {
				if plain, err := decrypt(env, testToken); err == nil {
					var inner struct {
						Path    string         `json:"path"`
						Payload map[string]any `json:"payload"`
					}
					if json.Unmarshal(plain, &inner) == nil {
						mu.Lock()
						switch inner.Path {
						case "/api/agent/register":
							registerBodies = append(registerBodies, inner.Payload)
						case "/api/agent/heartbeat":
							heartbeatBodies = append(heartbeatBodies, inner.Payload)
						}
						mu.Unlock()
					}
				}
			}
			respEnv, _ := encrypt(map[string]any{"nextInterval": 30}, testToken)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(respEnv)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"nextInterval":30}`))
	}))
	defer srv.Close()

	cfg := Config{
		PanelURL: srv.URL,
		Token:    testToken,
		Interval: 30,
	}
	runtimeAgentToken.Store(cfg.Token)
	t.Cleanup(func() {
		runtimePanelURL.Store("")
		runtimeAgentToken.Store("")
	})

	// Case 1: OS snapshot usable with external ports (22, 80, Panel B's 20002) + self-owned 10001.
	captureRuntimeListenSnapshotFn = func() *runtimeListenSnapshot {
		return &runtimeListenSnapshot{
			usable: true,
			tcpPorts: map[int][]string{
				20002: {"panel-b"},
				22:    {"sshd"},
				10001: {"self-rule"},
				80:    {"nginx"},
			},
			udpPorts: map[int][]string{
				10001: {"self-rule-udp"},
				20002: {"panel-b-udp"},
				53:    {"dns"},
			},
		}
	}

	if err := register(cfg); err != nil {
		t.Fatalf("register failed: %v", err)
	}
	if _, err := heartbeat(cfg); err != nil {
		t.Fatalf("heartbeat failed: %v", err)
	}

	assertPortsEqual := func(got any, wantTCP, wantUDP []float64) {
		t.Helper()
		obj, ok := got.(map[string]any)
		if !ok {
			t.Fatalf("expected occupiedPorts object, got %T (%v)", got, got)
		}
		toFloats := func(v any) []float64 {
			arr, ok := v.([]any)
			if !ok {
				t.Fatalf("expected JSON array, got %T (%v)", v, v)
			}
			out := make([]float64, 0, len(arr))
			for _, item := range arr {
				out = append(out, item.(float64))
			}
			return out
		}
		if !reflect.DeepEqual(toFloats(obj["tcp"]), wantTCP) {
			t.Fatalf("tcp = %v, want %v", obj["tcp"], wantTCP)
		}
		if !reflect.DeepEqual(toFloats(obj["udp"]), wantUDP) {
			t.Fatalf("udp = %v, want %v", obj["udp"], wantUDP)
		}
	}

	mu.Lock()
	if len(registerBodies) != 1 || len(heartbeatBodies) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 register & 1 heartbeat request, got %d / %d", len(registerBodies), len(heartbeatBodies))
	}
	regBody1 := registerBodies[0]
	hbBody1 := heartbeatBodies[0]
	mu.Unlock()

	assertPortsEqual(regBody1["occupiedPorts"], []float64{22, 80, 20002}, []float64{53, 20002})
	assertPortsEqual(hbBody1["occupiedPorts"], []float64{22, 80, 20002}, []float64{53, 20002})

	// Case 2: OS snapshot usable, ONLY self-owned port 10001 listening -> empty arrays [] sent!
	if err := os.WriteFile(filepath.Join(stateDir, "port_10001.rule"), []byte("501"), 0644); err != nil {
		t.Fatal(err)
	}
	captureRuntimeListenSnapshotFn = func() *runtimeListenSnapshot {
		return &runtimeListenSnapshot{
			usable:   true,
			tcpPorts: map[int][]string{10001: {"self"}},
			udpPorts: map[int][]string{10001: {"self"}},
		}
	}
	if err := register(cfg); err != nil {
		t.Fatalf("register (empty external) failed: %v", err)
	}
	mu.Lock()
	regBody2 := registerBodies[len(registerBodies)-1]
	mu.Unlock()
	assertPortsEqual(regBody2["occupiedPorts"], []float64{}, []float64{})

	// Case 3: OS snapshot NOT usable -> occupiedPorts omitted completely!
	captureRuntimeListenSnapshotFn = func() *runtimeListenSnapshot {
		return &runtimeListenSnapshot{usable: false}
	}
	if err := register(cfg); err != nil {
		t.Fatalf("register (unusable snapshot) failed: %v", err)
	}
	mu.Lock()
	regBody3 := registerBodies[len(registerBodies)-1]
	mu.Unlock()
	if _, exists := regBody3["occupiedPorts"]; exists {
		t.Fatalf("expected occupiedPorts omitted when !snapshot.usable, got %v", regBody3["occupiedPorts"])
	}
}

func TestAuditRegressionsProtocolIsolatedOwnedPortsAndSocatReclaim(t *testing.T) {
	resetAgentInstanceContextForTest(t)
	hostRoot := t.TempDir()
	namedCfg := filepath.Join(hostRoot, "etc", "justforward", "instances", "b2c3d4e5f6a7", "agent", "config.json")
	configureAgentInstanceContext(namedCfg, "https://panel-b.example.com")
	if err := os.MkdirAll(agentStateDir, 0755); err != nil {
		t.Fatal(err)
	}
	// Own TCP-only port 8080 via state marker + target info.
	if err := os.WriteFile(filepath.Join(agentStateDir, "port_8080.rule"), []byte("10"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentStateDir, "target_8080.info"), []byte("1.1.1.1\n80\ntcp\n"), 0644); err != nil {
		t.Fatal(err)
	}
	snap := &runtimeListenSnapshot{
		usable:   true,
		tcpPorts: map[int][]string{8080: {"self-tcp"}, 9000: {"ext-tcp"}},
		udpPorts: map[int][]string{8080: {"ext-udp-on-same-port"}},
	}
	occ := collectExternalOccupiedPortsFromSnapshot(snap, collectOwnedInstancePortsByProtocol())
	if !reflect.DeepEqual(occ.TCP, []int{9000}) {
		t.Fatalf("expected external TCP=[9000], got %v", occ.TCP)
	}
	if !reflect.DeepEqual(occ.UDP, []int{8080}) {
		t.Fatalf("expected external UDP=[8080] (must not be hidden by owned TCP 8080), got %v", occ.UDP)
	}

	// Verify reclaimOrphanedManagedServiceByName NEVER kills sibling instance's untracked socat.
	prevList := listOSProcessesFn
	prevKill := killOrphanPIDFn
	prevAlive := isOrphanPIDAliveFn
	t.Cleanup(func() {
		listOSProcessesFn = prevList
		killOrphanPIDFn = prevKill
		isOrphanPIDAliveFn = prevAlive
	})
	var killed []int
	listOSProcessesFn = func() []osProcessEntry {
		return []osProcessEntry{
			{PID: 4242, Exe: "/usr/bin/socat", Args: []string{"socat", "TCP-LISTEN:31000,fork,reuseaddr", "TCP:1.1.1.1:80"}},
		}
	}
	killOrphanPIDFn = func(pid int, sig syscall.Signal) error {
		killed = append(killed, pid)
		return nil
	}
	isOrphanPIDAliveFn = func(pid int) bool { return false }

	if n := reclaimOrphanedManagedServiceByName("justforward-socat-tcp-31000"); n != 0 || len(killed) != 0 {
		t.Fatalf("reclaimOrphanedManagedServiceByName killed sibling untracked socat: count=%d killed=%v", n, killed)
	}
}

func TestAuditRegressionsDetectInitSystemAndGuardedActionCompatibility(t *testing.T) {
	resetAgentInstanceContextForTest(t)
	lookAll := func(name string) (string, error) { return "/usr/bin/" + name, nil }
	// Without /run/openrc or systemd unit, must fall back to serviceManagerNone.
	if kind, _ := detectInitSystemForService(true, false, true, false, "", lookAll); kind != serviceManagerNone {
		t.Fatalf("expected serviceManagerNone without /run/openrc or systemd unit, got %s", kind)
	}
	if kind, _ := detectInitSystemForService(true, true, false, false, "/etc/init.d/justforward-agent", lookAll); kind != serviceManagerOpenRC {
		t.Fatalf("expected serviceManagerOpenRC when /run/openrc and init script exist, got %s", kind)
	}
	if kind, _ := detectInitSystemForService(false, false, true, true, "", lookAll); kind != serviceManagerSystemd {
		t.Fatalf("expected serviceManagerSystemd when /run/systemd/system and unit exist, got %s", kind)
	}

	// Guarded backend action compatibility: localForwardType="guard" must be compatible with
	// a backend apply action targeting 127.0.0.1:<backendPort>.
	guardedAction := action{
		Op:          "apply",
		RuleID:      99,
		SourcePort:  18080,
		ForwardType: "realm",
		Protocol:    "tcp",
		PortForward: &PortForwardSpec{
			Tool:       "realm",
			BindIP:     "127.0.0.1",
			ListenPort: 41234,
		},
	}
	if !isGuardedBackendAction(guardedAction) {
		t.Fatal("expected isGuardedBackendAction=true")
	}
	if !desiredActionForwardTypeCompatible("guard", guardedAction) {
		t.Fatal("expected guard localForwardType to be compatible with guarded backend apply action")
	}
	if desiredActionForwardTypeCompatible("guard", action{Op: "apply", SourcePort: 18080, ForwardType: "realm"}) {
		t.Fatal("non-loopback realm action must not be compatible with guard localForwardType")
	}
}

func TestAuditRegressionsLoopbackProtocolUpgradeAndStaleFileAndProbes(t *testing.T) {
	resetAgentInstanceContextForTest(t)
	hostRoot := t.TempDir()
	configureAgentInstanceContext(filepath.Join(hostRoot, "etc", "justforward", "agent", "config.json"), "https://panel-a.example.com")
	if err := os.MkdirAll(managedRealmConfigDir, 0755); err != nil {
		t.Fatal(err)
	}
	// Seed a stale realm TOML on disk with NO running process; must NOT be trusted as owned!
	if err := os.WriteFile(filepath.Join(managedRealmConfigDir, "realm-41500-tcp.toml"), []byte("[log]\n"), 0644); err != nil {
		t.Fatal(err)
	}
	prevList := listOSProcessesFn
	t.Cleanup(func() { listOSProcessesFn = prevList })
	listOSProcessesFn = func() []osProcessEntry { return nil }

	if isGuardBackendProtocolOwnedByThisAgent(77, 41500, "realm", "tcp") {
		t.Fatal("stale realm TOML on disk with no live process must not be treated as owned")
	}

	// Probe udp on tcp->both upgrade when tcp is owned by guard but udp is busy externally.
	protocolGuardMu.Lock()
	protocolGuards[guardID(guardRule{RuleID: 78, ListenPort: 28080})] = &protocolGuardServer{
		rule: guardRule{RuleID: 78, ListenPort: 28080, BackendPort: 41501, Protocol: "tcp", BackendForwardType: "realm"},
	}
	protocolGuardMu.Unlock()
	t.Cleanup(func() {
		protocolGuardMu.Lock()
		delete(protocolGuards, guardID(guardRule{RuleID: 78, ListenPort: 28080}))
		protocolGuardMu.Unlock()
	})
	probeBusyUDP := func(port int, proto string) bool {
		return !(port == 41501 && proto == "udp")
	}
	if isGuardBackendPortUsableForRule(78, 41501, "realm", "both", map[int]bool{}, probeBusyUDP) {
		t.Fatal("expected tcp->both upgrade to detect busy UDP on previously TCP-only port 41501")
	}

	// Tunnel ping probe method + direct rule latency probe override.
	tTasks := buildTunnelProbeTasks([]tunnelProbe{
		{TunnelID: 5, TargetIP: "198.51.100.1", TargetPort: 0, Method: "ping", HopIndex: 1, HopCount: 2},
	})
	if len(tTasks) != 1 || tTasks[0].Method != "ping" {
		t.Fatalf("expected tunnel ping task, got %+v", tTasks)
	}
	pingCalled := false
	res := executeTCPingTaskWithProbes(tTasks[0], func(ip string, _ time.Duration, _ int) probeMeasurement {
		pingCalled = true
		return probeMeasurement{Reachable: true, LatencyMs: 12, ProbeCount: 1, ProbeSuccesses: 1}
	})
	if !pingCalled || res.Payload["isTimeout"] != false || res.Payload["latencyMs"] != 12 {
		t.Fatalf("expected executeTCPingTaskWithProbes to invoke pingProbe for tunnel ping task, got %+v", res)
	}

	rTask, ok := buildRuleLatencyProbeTaskWithOverride(
		localRuleState{RuleID: 12, Port: "18080", TargetIP: "198.51.100.2", TargetPort: 443, Protocol: "tcp"},
		map[int]ruleLatencyProbe{
			12: {RuleID: 12, TunnelID: 0, TargetIP: "198.51.100.2", TargetPort: 443, Method: "ping", GroupHealth: &forwardGroupHealthSpec{GroupID: 3, MemberID: 9}},
		},
	)
	if !ok || rTask.Method != "ping" || rTask.GroupHealth == nil || rTask.GroupHealth.GroupID != 3 {
		t.Fatalf("expected direct rule latency probe override with ping + GroupHealth, got ok=%v task=%+v", ok, rTask)
	}
}
