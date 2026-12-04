package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestGostTunnelReadinessIgnoresUnhealthyDuplicateMainRuntime(t *testing.T) {
	const port = 61082
	snapshot := &runtimeListenSnapshot{
		tcpPorts: map[int][]string{
			port: {`tcp LISTEN 0 4096 *:61082 *:* users:(("justforward-run",pid=42,fd=3))`},
		},
		udpPorts: map[int][]string{},
		usable:   true,
	}
	readiness := localRuntimeReadiness{
		gostRuntimePorts:           map[int]bool{port: true},
		tunnelRuntimePorts:         map[int]bool{port: true},
		gostRuntimePortProtocols:   map[int]map[string]bool{port: {"tcp": true}},
		tunnelRuntimePortProtocols: map[int]map[string]bool{port: {"tcp": true}},
		gostRuntimeReady:           false,
		tunnelRuntimeReady:         true,
		listenSnapshot:             snapshot,
	}

	if !readiness.gostReadyForPortInScope(port, "tcp", desiredGostTunnelRuntimeScope) {
		t.Fatal("healthy tunnel TLS listener was rejected because the duplicate main runtime was unhealthy")
	}
	if readiness.gostReadyForPortInScope(port, "tcp", desiredGostMainRuntimeScope) {
		t.Fatal("main runtime action unexpectedly adopted the tunnel runtime duplicate")
	}
}

func TestGostTunnelReadinessFallsBackToLegacyMainRuntimeLayout(t *testing.T) {
	const port = 64291
	snapshot := &runtimeListenSnapshot{
		tcpPorts: map[int][]string{
			port: {`tcp LISTEN 0 4096 *:64291 *:* users:(("gost",pid=43,fd=4))`},
		},
		udpPorts: map[int][]string{},
		usable:   true,
	}
	readiness := localRuntimeReadiness{
		gostRuntimePorts:         map[int]bool{port: true},
		tunnelRuntimePorts:       map[int]bool{},
		gostRuntimePortProtocols: map[int]map[string]bool{port: {"tcp": true}},
		gostRuntimeReady:         true,
		tunnelRuntimeReady:       false,
		listenSnapshot:           snapshot,
	}

	if !readiness.gostReadyForPortInScope(port, "tcp", desiredGostTunnelRuntimeScope) {
		t.Fatal("tunnel action did not accept the legacy main-runtime listener")
	}
}

func TestGostTLSListenerIsClassifiedAsTCP(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tunnel-gost.json")
	raw := []byte(`{"services":[{"name":"tls-exit","addr":":61082","listener":{"type":"tls"}}]}`)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	listens, ok := readGostRuntimeServiceListens(path)
	if !ok || len(listens) != 1 {
		t.Fatalf("TLS listener parse ok=%v listens=%+v", ok, listens)
	}
	protocols := map[int]map[string]bool{}
	addRuntimePortProtocol(protocols, addrPort(listens[0].Addr), listens[0].Protocol)
	if !runtimePortProtocolConfigured(protocols, 61082, "tcp") {
		t.Fatalf("TLS listener was not mapped to TCP: %+v", protocols)
	}
}

func TestGostRuntimeReadinessCacheSeparatesMainAndTunnelScopes(t *testing.T) {
	mainKey := desiredRuntimeReadyCacheKey(61082, "tcp", desiredGostMainRuntimeScope)
	tunnelKey := desiredRuntimeReadyCacheKey(61082, "tcp", desiredGostTunnelRuntimeScope)
	if mainKey == tunnelKey {
		t.Fatalf("runtime scopes share cache key %q", mainKey)
	}
}

func TestLocalRuleManagedServiceGroupsUseProtocolQualifiedNames(t *testing.T) {
	tests := []struct {
		name        string
		forwardType string
		protocol    string
		want        [][]string
	}{
		{
			name:        "realm tcp with legacy fallback",
			forwardType: "realm",
			protocol:    "tcp",
			want:        [][]string{{"justforward-realm-tcp-12001", "justforward-realm-12001"}},
		},
		{
			name:        "socat udp protocol service",
			forwardType: "socat",
			protocol:    "udp",
			want:        [][]string{{"justforward-socat-udp-12001"}},
		},
		{
			name:        "socat both requires both services",
			forwardType: "socat",
			protocol:    "both",
			want: [][]string{
				{"justforward-socat-tcp-12001"},
				{"justforward-socat-udp-12001"},
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := localRuleManagedServiceGroups(tt.forwardType, 12001, tt.protocol)
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("service groups = %#v, want %#v", got, tt.want)
			}
		})
	}
}

func TestUnknownListenerCleanupKeepsProtocolLanesSeparate(t *testing.T) {
	tcpServices := strings.Join(managedListenerServiceNamesForProtocol(12002, "tcp"), ",")
	udpServices := strings.Join(managedListenerServiceNamesForProtocol(12002, "udp"), ",")
	if !strings.Contains(tcpServices, "justforward-realm-tcp-12002") || strings.Contains(tcpServices, "justforward-realm-udp-12002") {
		t.Fatalf("unexpected TCP cleanup services: %s", tcpServices)
	}
	if !strings.Contains(udpServices, "justforward-realm-udp-12002") || strings.Contains(udpServices, "justforward-realm-tcp-12002") {
		t.Fatalf("unexpected UDP cleanup services: %s", udpServices)
	}
}

func TestDesiredRuleSnapshotKeepsDisjointProtocolsOnSamePort(t *testing.T) {
	rememberDesiredRunningRules([]runningRule{
		{RuleID: 101, SourcePort: 12003, Protocol: "tcp", ForwardType: "socat", TargetIP: "192.0.2.10", TargetPort: 80},
		{RuleID: 102, SourcePort: 12003, Protocol: "udp", ForwardType: "socat", TargetIP: "192.0.2.11", TargetPort: 53},
	})
	t.Cleanup(func() { rememberDesiredRunningRules(nil) })
	states := desiredRunningRuleStatesSnapshot()
	if len(states) != 2 {
		t.Fatalf("desired state count = %d, want 2", len(states))
	}
	seen := map[string]bool{}
	for _, state := range states {
		seen[state.Protocol] = true
	}
	if !seen["tcp"] || !seen["udp"] {
		t.Fatalf("desired protocol states = %#v", seen)
	}
}

func TestMergeDesiredRuleStatesOnlyFillsDisjointProtocolLane(t *testing.T) {
	reported := []localRuleState{{Port: "12003", RuleID: 101, Protocol: "tcp"}}
	desired := []localRuleState{
		{Port: "12003", RuleID: 102, Protocol: "udp"},
		{Port: "12003", RuleID: 103, Protocol: "tcp"},
		{Port: "12004", RuleID: 104, Protocol: "udp"},
	}
	merged := mergeDesiredDisjointRuleStates(reported, desired)
	if len(merged) != 2 {
		t.Fatalf("merged state count = %d, want 2: %#v", len(merged), merged)
	}
	if merged[1].RuleID != 102 || merged[1].Protocol != "udp" {
		t.Fatalf("unexpected merged state: %#v", merged[1])
	}
}

func TestRuntimeProtocolOverlap(t *testing.T) {
	if runtimeProtocolsOverlap("tcp", "udp") {
		t.Fatal("disjoint TCP and UDP lanes were treated as overlapping")
	}
	if !runtimeProtocolsOverlap("both", "udp") || !runtimeProtocolsOverlap("tcp", "tcp") {
		t.Fatal("overlapping protocol lanes were treated as disjoint")
	}
}

func TestLocalGostRuleReadinessDistinguishesTunnelTransportFromEntryProtocols(t *testing.T) {
	const port = 61083
	snapshot := &runtimeListenSnapshot{
		tcpPorts: map[int][]string{
			port: {`tcp LISTEN 0 4096 *:61083 *:* users:(("justforward-run",pid=44,fd=5))`},
		},
		udpPorts: map[int][]string{},
		usable:   true,
	}
	readiness := localRuntimeReadiness{
		tunnelRuntimePorts:         map[int]bool{port: true},
		tunnelRuntimePortProtocols: map[int]map[string]bool{port: {"tcp": true}},
		tunnelRuntimeReady:         true,
		listenSnapshot:             snapshot,
	}

	exitState := localRuleState{
		Port:        "61083",
		RuleID:      201,
		Protocol:    "both",
		ForwardType: "gost-tunnel-exit",
	}
	if !localRuleStateReady(exitState, &readiness) {
		t.Fatal("GOST tunnel exit rejected its physical TCP/TLS transport listener")
	}

	entryState := localRuleState{
		Port:        "61083",
		RuleID:      202,
		Protocol:    "both",
		ForwardType: "gost",
	}
	if localRuleStateReady(entryState, &readiness) {
		t.Fatal("ordinary GOST TCP+UDP entry was accepted without a UDP listener")
	}
}
func TestManagedRuleReadinessRequiresRealProtocolSockets(t *testing.T) {
	const port = 10889
	snapshot := &runtimeListenSnapshot{
		tcpPorts: map[int][]string{
			port: {`tcp LISTEN 0 4096 *:10889 *:* users:(("realm",pid=42,fd=3))`},
		},
		udpPorts: map[int][]string{
			port: {`udp UNCONN 0 0 *:10889 *:* users:(("realm",pid=42,fd=4))`},
		},
		usable: true,
	}
	readiness := localRuntimeReadiness{
		serviceActiveCache: map[string]bool{"justforward-realm-both-10889": true},
		listenSnapshot:     snapshot,
	}
	state := localRuleState{
		Port:        "10889",
		RuleID:      32,
		Protocol:    "both",
		ForwardType: "realm",
	}
	if !localRuleStateReady(state, &readiness) {
		t.Fatal("active realm service with TCP and UDP sockets should be ready")
	}

	delete(snapshot.udpPorts, port)
	if localRuleStateReady(state, &readiness) {
		t.Fatal("active realm service without its UDP socket must not be ready")
	}

	snapshot.udpPorts[port] = []string{`udp UNCONN 0 0 *:10889 *:* users:(("realm",pid=42,fd=4))`}
	snapshot.tcpPorts[port] = []string{`tcp LISTEN 0 4096 *:10889 *:* users:(("xray",pid=99,fd=3))`}
	if localRuleStateReady(state, &readiness) {
		t.Fatal("a socket owned by another process must not satisfy realm readiness")
	}
}

func TestSocatBothReadinessRequiresBothManagedServicesAndSockets(t *testing.T) {
	const port = 10871
	snapshot := &runtimeListenSnapshot{
		tcpPorts: map[int][]string{
			port: {`tcp LISTEN 0 4096 *:10871 *:* users:(("socat",pid=50,fd=3))`},
		},
		udpPorts: map[int][]string{
			port: {`udp UNCONN 0 0 *:10871 *:* users:(("socat",pid=51,fd=4))`},
		},
		usable: true,
	}
	readiness := localRuntimeReadiness{
		serviceActiveCache: map[string]bool{
			"justforward-socat-tcp-10871": true,
			"justforward-socat-udp-10871": true,
		},
		listenSnapshot: snapshot,
	}
	state := localRuleState{Port: "10871", RuleID: 36, Protocol: "both", ForwardType: "socat"}
	if !localRuleStateReady(state, &readiness) {
		t.Fatal("socat TCP+UDP rule should be ready when both services and sockets exist")
	}

	readiness.serviceActiveCache["justforward-socat-udp-10871"] = false
	if localRuleStateReady(state, &readiness) {
		t.Fatal("socat TCP+UDP rule must not be ready when one managed service is inactive")
	}
}

func TestManagedRuleApplyVerificationIncludesRealmAndSocat(t *testing.T) {
	for _, forwardType := range []string{"realm", "socat"} {
		if !shouldVerifyManagedRuntimeListen(action{Op: "apply", ForwardType: forwardType, SourcePort: 10889, Protocol: "both"}) {
			t.Fatalf("%s apply skipped listener verification", forwardType)
		}
	}
	if shouldVerifyManagedRuntimeListen(action{Op: "apply", ForwardType: "iptables", SourcePort: 10889, Protocol: "both"}) {
		t.Fatal("kernel forwarding should keep using kernel-state verification")
	}
}
