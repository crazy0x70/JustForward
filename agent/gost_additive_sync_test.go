package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func gostTestConfig(t *testing.T, raw string) map[string]any {
	t.Helper()
	var config map[string]any
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		t.Fatal(err)
	}
	return config
}

type gostStartupTransport struct {
	calls int
	fail  bool
}

func (transport *gostStartupTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	transport.calls++
	if transport.fail || transport.calls < 3 {
		return nil, os.ErrNotExist
	}
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"services":[]}`)), Header: make(http.Header)}, nil
}

func TestGostLiveConfigWaitsForRuntimeAPIBind(t *testing.T) {
	transport := &gostStartupTransport{}
	api := gostAPIClient{client: &http.Client{Transport: transport}, baseURL: "http://localhost"}
	data, err := api.readLiveConfig(context.Background())
	if err != nil || string(data) != `{"services":[]}` || transport.calls != 3 {
		t.Fatalf("startup API did not recover: calls=%d err=%v", transport.calls, err)
	}
	transport.fail = true
	ctx, cancel := context.WithTimeout(context.Background(), 75*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := api.readLiveConfig(ctx); err == nil || time.Since(start) > time.Second {
		t.Fatalf("unavailable API did not honor cancellation: %v", err)
	}
}

func TestGostNativeStatsMetadataCasingKeepsAdditionsIncremental(t *testing.T) {
	live := gostTestConfig(t, `{"services":[{"name":"jf-1-tcp","metadata":{"enablestats":true,"observer.resettraffic":false,"dialtimeout":"3s"}}]}`)
	desired := gostTestConfig(t, `{"services":[{"name":"jf-1-tcp","metadata":{"enableStats":true,"observer.resetTraffic":false,"dialTimeout":"3s"}},{"name":"jf-2-tcp"}]}`)
	plan, reason, err := planGostAdditions(live, desired)
	if err != nil || reason != "" || len(plan) != 1 || plan[0].name != "jf-2-tcp" {
		t.Fatalf("metadata casing restarted listeners: plan=%+v reason=%s err=%v", plan, reason, err)
	}
	// Case normalization must not hide a real change to stats/reset semantics.
	changed := gostTestConfig(t, `{"services":[{"name":"jf-1-tcp","metadata":{"enableStats":true,"observer.resetTraffic":true,"dialTimeout":"3s"}},{"name":"jf-2-tcp"}]}`)
	if _, reason, _ := planGostAdditions(live, changed); reason == "" {
		t.Fatal("a genuine metadata edit was misclassified as additive")
	}
}

func TestGostAdditionPlanPreservesExistingChainsAndListeners(t *testing.T) {
	live := gostTestConfig(t, `{"services":[{"name":"jf-1-tcp","addr":":11001","handler":{"type":"tcp","metadata":{}},"status":{"state":"ready","stats":{"inputBytes":1000}}},{"name":"jf-2-tcp","addr":":11002"}],"chains":null,"limiters":[],"log":null}`)
	desired := gostTestConfig(t, `{"services":[{"name":"jf-2-tcp","addr":":11002"},{"name":"jf-1-tcp","addr":":11001","handler":{"type":"tcp"}},{"name":"jf-3-tcp","addr":":11003","handler":{"chain":"new-chain"},"limiter":"new-limit"}],"chains":[{"name":"new-chain","hops":[]}],"limiters":[{"name":"new-limit","limits":["$ 1MB 1MB"]}]}`)
	plan, reason, err := planGostAdditions(live, desired)
	if err != nil || reason != "" {
		t.Fatalf("plan=%v reason=%s error=%v", plan, reason, err)
	}
	if len(plan) != 3 || plan[0].collection != "limiters" || plan[1].collection != "chains" || plan[2].name != "jf-3-tcp" {
		t.Fatalf("wrong additive order: %+v", plan)
	}
	if live["services"].([]any)[0].(map[string]any)["status"] == nil {
		t.Fatal("planning mutated the live snapshot")
	}
}

func TestGostAdditionPlanDoesNotIgnoreEditsRemovalsOrUnhealthyListeners(t *testing.T) {
	for _, tc := range []struct{ live, desired, reason string }{
		{`{"services":[{"name":"jf-1","addr":":1"}]}`, `{"services":[{"name":"jf-1","addr":":2"}]}`, "services-changed"},
		{`{"services":[{"name":"jf-1","addr":":1"}]}`, `{"services":[]}`, "services-removed"},
		{`{"limiters":[{"name":"limit","limits":["$ 1MB 1MB"]}]}`, `{"limiters":[{"name":"limit","limits":["$ 2MB 2MB"]}]}`, "limiters-changed"},
		{`{"services":[{"name":"jf-1","status":{"state":"closed"}}]}`, `{"services":[{"name":"jf-1"}]}`, "unhealthy-listener"},
		{`{"services":[],"log":{"level":"debug"}}`, `{"services":[]}`, "global-config-changed"},
		{`{"services":[{"name":"jf-1","metadata":{"keepalive":false}}]}`, `{"services":[{"name":"jf-1"}]}`, "services-changed"},
	} {
		_, reason, err := planGostAdditions(gostTestConfig(t, tc.live), gostTestConfig(t, tc.desired))
		if err != nil || reason != tc.reason {
			t.Fatalf("reason=%s err=%v want=%s", reason, err, tc.reason)
		}
	}
	for _, raw := range []string{`{"services":[{"name":"../escape"}]}`, `{"services":[{"name":"duplicate"},{"name":"duplicate"}]}`} {
		if _, _, err := planGostAdditions(map[string]any{}, gostTestConfig(t, raw)); err == nil {
			t.Fatal("unsafe/duplicate name accepted")
		}
	}
}

func TestGostAdditionPlanNormalizesTypedDurationsButNotMetadata(t *testing.T) {
	live := gostTestConfig(t, `{"chains":[{"name":"existing","hops":[{"name":"hop","selector":{"strategy":"fifo","maxFails":0,"failTimeout":5000000000},"nodes":[]}]}]}`)
	desired := gostTestConfig(t, `{"chains":[{"name":"existing","hops":[{"name":"hop","selector":{"strategy":"fifo","failTimeout":"5s"}}]}],"services":[{"name":"new","addr":":2"}]}`)
	plan, reason, err := planGostAdditions(live, desired)
	if err != nil || reason != "" || len(plan) != 1 {
		t.Fatalf("plan=%v reason=%s err=%v", plan, reason, err)
	}
}

func TestGostAddFailureRollsBackOnlyAttemptedAdditions(t *testing.T) {
	var requests []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests = append(requests, r.Method+" "+r.URL.Path)
		if r.Method == "POST" && r.URL.Path == "/config/services" {
			w.WriteHeader(500)
			_, _ = io.WriteString(w, `{"code":40003,"msg":"secret must not appear in log"}`)
			return
		}
		if r.Method == "DELETE" && strings.HasSuffix(r.URL.Path, "new-service") {
			w.WriteHeader(400)
			_, _ = io.WriteString(w, `{"code":40004}`)
			return
		}
		_, _ = io.WriteString(w, `{"msg":"OK"}`)
	}))
	defer server.Close()
	api := gostAPIClient{server.Client(), server.URL}
	var restore func() bool
	err := applyGostAdditions(context.Background(), api, []gostAddition{
		{"limiters", "new-limit", map[string]any{"name": "new-limit"}},
		{"chains", "new-chain", map[string]any{"name": "new-chain"}},
		{"services", "new-service", map[string]any{"name": "new-service"}},
	}, func(fn func() bool) { restore = fn })
	if err == nil || strings.Contains(err.Error(), "secret") {
		t.Fatalf("unsafe or missing API failure: %v", err)
	}
	if restore == nil || !restore() {
		t.Fatal("incremental rollback failed")
	}
	want := "POST /config/limiters|POST /config/chains|POST /config/services|DELETE /config/services/new-service|DELETE /config/chains/new-chain|DELETE /config/limiters/new-limit"
	if strings.Join(requests, "|") != want {
		t.Fatalf("requests=%v", requests)
	}
}

func TestGostDuplicateCreationDoesNotDeleteOtherOperatorsListener(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "DELETE" {
			t.Error("deleted an object that was not created by this transaction")
		}
		w.WriteHeader(400)
		_, _ = io.WriteString(w, `{"code":40002}`)
	}))
	defer server.Close()
	var restore func() bool
	err := applyGostAdditions(context.Background(), gostAPIClient{server.Client(), server.URL}, []gostAddition{{"services", "new", map[string]any{"name": "new"}}}, func(fn func() bool) { restore = fn })
	if err == nil || !restore() {
		t.Fatalf("duplicate rollback error=%v", err)
	}
}

func TestGostIncrementalRollbackRestoresDiskWithoutSharedRestart(t *testing.T) {
	dir := t.TempDir()
	previousRoots := managedConfigAllowedRoots
	managedConfigAllowedRoots = append([]string{dir}, previousRoots...)
	t.Cleanup(func() { managedConfigAllowedRoots = previousRoots })

	path := filepath.Join(dir, "gost.json")
	old := []byte(`{"services":[]}`)
	if err := os.WriteFile(path, old, 0600); err != nil {
		t.Fatal(err)
	}
	tx, err := applyManagedConfigs([]managedConfigSpec{{Path: path, ServiceName: "must-not-restart", Format: "json", ContentBase64: base64.StdEncoding.EncodeToString([]byte(`{"services":[{"name":"new"}]}`))}})
	if err != nil {
		t.Fatal(err)
	}
	restored := 0
	tx.setRuntimeRestore(path, func() bool { restored++; return true })
	if !tx.rollback() || !tx.rollback() || restored != 1 {
		t.Fatalf("restore calls=%d", restored)
	}
	raw, _ := os.ReadFile(path)
	if string(raw) != string(old) {
		t.Fatalf("disk config not restored: %s", raw)
	}
}

func TestPlanAndApplyGostDeltaInPlacePutDeleteAddAndRollback(t *testing.T) {
	live := map[string]any{
		"api": map[string]any{"addr": "unix://" + gostAPIDir + "/" + runtimeServiceName + ".sock"},
		"limiters": []any{
			map[string]any{"name": "lim-keep", "limits": []any{"$ 10MB 10MB"}},
			map[string]any{"name": "lim-update", "limits": []any{"$ 5MB 5MB"}},
			map[string]any{"name": "lim-del", "limits": []any{"$ 2MB 2MB"}},
		},
		"chains": []any{
			map[string]any{"name": "chain-update", "hops": []any{map[string]any{"name": "h1"}}},
			map[string]any{"name": "chain-del", "hops": []any{map[string]any{"name": "h-old"}}},
		},
		"services": []any{
			map[string]any{"name": "svc-keep", "addr": ":10001"},
			map[string]any{"name": "svc-update", "addr": ":10002", "limiter": "lim-update"},
			map[string]any{"name": "svc-del", "addr": ":10003"},
		},
	}
	desired := map[string]any{
		"api": map[string]any{"addr": "unix://" + gostAPIDir + "/" + runtimeServiceName + ".sock"},
		"limiters": []any{
			map[string]any{"name": "lim-keep", "limits": []any{"$ 10MB 10MB"}},
			map[string]any{"name": "lim-update", "limits": []any{"$ 20MB 20MB"}},
			map[string]any{"name": "lim-add", "limits": []any{"$ 30MB 30MB"}},
		},
		"chains": []any{
			map[string]any{"name": "chain-update", "hops": []any{map[string]any{"name": "h2"}}},
			map[string]any{"name": "chain-add", "hops": []any{map[string]any{"name": "h-new"}}},
		},
		"services": []any{
			map[string]any{"name": "svc-keep", "addr": ":10001"},
			map[string]any{"name": "svc-update", "addr": ":10002", "limiter": "lim-update", "chain": "chain-update"},
			map[string]any{"name": "svc-add", "addr": ":10004"},
		},
	}

	plan, reason, err := planGostDelta(live, desired)
	if err != nil || reason != "" {
		t.Fatalf("planGostDelta err=%v reason=%q", err, reason)
	}
	if len(plan.removals) != 3 || len(plan.updates) != 3 || len(plan.additions) != 3 {
		t.Fatalf("unexpected delta counts removals=%d updates=%d additions=%d", len(plan.removals), len(plan.updates), len(plan.additions))
	}
	// Removals must be ordered: services -> chains -> limiters
	if plan.removals[0].collection != "services" || plan.removals[1].collection != "chains" || plan.removals[2].collection != "limiters" {
		t.Fatalf("unexpected removal order: %+v", plan.removals)
	}
	// Updates & additions must be ordered: limiters -> chains -> services
	if plan.updates[0].collection != "limiters" || plan.updates[1].collection != "chains" || plan.updates[2].collection != "services" {
		t.Fatalf("unexpected update order: %+v", plan.updates)
	}
	if plan.additions[0].collection != "limiters" || plan.additions[1].collection != "chains" || plan.additions[2].collection != "services" {
		t.Fatalf("unexpected addition order: %+v", plan.additions)
	}

	var calls []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		w.WriteHeader(200)
		_, _ = io.WriteString(w, `{}`)
	}))
	defer server.Close()

	var restore func() bool
	if err := applyGostDelta(context.Background(), gostAPIClient{server.Client(), server.URL}, plan, func(fn func() bool) { restore = fn }); err != nil {
		t.Fatalf("applyGostDelta failed: %v", err)
	}
	wantOrder := []string{
		"DELETE /config/services/svc-del",
		"POST /config/limiters",
		"PUT /config/limiters/lim-update",
		"POST /config/chains",
		"PUT /config/chains/chain-update",
		"PUT /config/services/svc-update",
		"POST /config/services",
		"DELETE /config/chains/chain-del",
		"DELETE /config/limiters/lim-del",
	}
	if len(calls) != len(wantOrder) {
		t.Fatalf("calls=%v want=%v", calls, wantOrder)
	}
	for i := range wantOrder {
		if calls[i] != wantOrder[i] {
			t.Fatalf("call[%d]=%q want=%q (all=%v)", i, calls[i], wantOrder[i], calls)
		}
	}
	calls = nil
	if restore == nil || !restore() {
		t.Fatal("delta restore callback failed")
	}
	wantRestoreOrder := []string{
		"POST /config/limiters",
		"POST /config/chains",
		"DELETE /config/services/svc-add",
		"PUT /config/services/svc-update",
		"PUT /config/chains/chain-update",
		"DELETE /config/chains/chain-add",
		"PUT /config/limiters/lim-update",
		"DELETE /config/limiters/lim-add",
		"POST /config/services",
	}
	if len(calls) != len(wantRestoreOrder) {
		t.Fatalf("restore calls=%v want=%v", calls, wantRestoreOrder)
	}
	for i := range wantRestoreOrder {
		if calls[i] != wantRestoreOrder[i] {
			t.Fatalf("restore call[%d]=%q want=%q (all=%v)", i, calls[i], wantRestoreOrder[i], calls)
		}
	}

	// Verify mid-flight failure rolls back applied mutations in exact reverse order.
	var failCalls []string
	failServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entry := r.Method + " " + r.URL.Path
		failCalls = append(failCalls, entry)
		if entry == "POST /config/services" && len(failCalls) <= 7 {
			w.WriteHeader(500)
			_, _ = io.WriteString(w, `{"msg":"bind failed"}`)
			return
		}
		w.WriteHeader(200)
		_, _ = io.WriteString(w, `{}`)
	}))
	defer failServer.Close()

	err = applyGostDelta(context.Background(), gostAPIClient{failServer.Client(), failServer.URL}, plan, nil)
	if err == nil {
		t.Fatal("expected applyGostDelta error on POST /config/services failure")
	}
	wantFailCalls := []string{
		"DELETE /config/services/svc-del",
		"POST /config/limiters",
		"PUT /config/limiters/lim-update",
		"POST /config/chains",
		"PUT /config/chains/chain-update",
		"PUT /config/services/svc-update",
		"POST /config/services",
		"DELETE /config/services/svc-add",
		"PUT /config/services/svc-update",
		"PUT /config/chains/chain-update",
		"DELETE /config/chains/chain-add",
		"PUT /config/limiters/lim-update",
		"DELETE /config/limiters/lim-add",
		"POST /config/services",
	}
	if len(failCalls) != len(wantFailCalls) {
		t.Fatalf("failCalls=%v want=%v", failCalls, wantFailCalls)
	}
	for i := range wantFailCalls {
		if failCalls[i] != wantFailCalls[i] {
			t.Fatalf("failCall[%d]=%q want=%q (all=%v)", i, failCalls[i], wantFailCalls[i], failCalls)
		}
	}
}

func TestGostAPISocketRequiresUnixScheme(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:1234", "0.0.0.0:1234", gostAPIDir + "/" + runtimeServiceName + ".sock"} {
		if gostAPISocket(map[string]any{"api": map[string]any{"addr": addr}}) != "" {
			t.Fatal("non-Unix API accepted")
		}
	}
}

// Opt-in real-runtime coverage. CI uses the source-built JustForward runtime
// bundled with the Agent. This proves two established TCP connections survive
// adding a third rule and a subsequent port-conflict rollback, not just that
// the generated command text looks correct.
func TestGostRealRuntimeAddAndPortConflictPreserveEstablishedConnections(t *testing.T) {
	binary := os.Getenv("JUSTFORWARD_TEST_GOST_BINARY")
	if binary == "" {
		t.Skip("set JUSTFORWARD_TEST_GOST_BINARY to exercise upstream GOST")
	}
	dir, err := os.MkdirTemp("", "jf-gost-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	previousRoots := managedConfigAllowedRoots
	managedConfigAllowedRoots = append([]string{dir}, previousRoots...)
	t.Cleanup(func() { managedConfigAllowedRoots = previousRoots })
	socket := filepath.Join(dir, "api.sock")
	api, closeIdle := localGostAPI(socket)
	defer closeIdle()
	echo, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		for {
			conn, err := echo.Accept()
			if err != nil {
				return
			}
			go func() { defer conn.Close(); _, _ = io.Copy(conn, conn) }()
		}
	}()
	freeAddress := func() string {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := l.Addr().String()
		l.Close()
		return addr
	}
	service := func(name, addr string) map[string]any {
		return map[string]any{"name": name, "addr": addr, "metadata": map[string]any{"enableStats": true, "observer.resetTraffic": false}, "handler": map[string]any{"type": "tcp"}, "listener": map[string]any{"type": "tcp"}, "forwarder": map[string]any{"nodes": []any{map[string]any{"name": name + "-target", "addr": echo.Addr().String(), "connector": map[string]any{"type": "tcp"}, "dialer": map[string]any{"type": "tcp"}}}}}
	}
	udpEcho, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer udpEcho.Close()
	go func() {
		buffer := make([]byte, 2048)
		for {
			size, addr, err := udpEcho.ReadFrom(buffer)
			if err != nil {
				return
			}
			_, _ = udpEcho.WriteTo(buffer[:size], addr)
		}
	}()
	udpPort, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	udpAddr := udpPort.LocalAddr().String()
	udpPort.Close()
	udpService := map[string]any{"name": "jf-udp", "addr": udpAddr, "handler": map[string]any{"type": "udp"}, "listener": map[string]any{"type": "udp"}, "forwarder": map[string]any{"nodes": []any{map[string]any{"name": "udp-target", "addr": udpEcho.LocalAddr().String(), "connector": map[string]any{"type": "udp"}, "dialer": map[string]any{"type": "udp"}}}}}
	udpService["name"] = "jf-42-udp"
	udpService["metadata"] = map[string]any{"enableStats": true, "observer.resetTraffic": false}
	addr1, addr2 := freeAddress(), freeAddress()
	probeAddr := freeAddress()
	probe := service("jf-tunnel-probe-77", probeAddr)
	probe["forwarder"] = map[string]any{"nodes": []any{map[string]any{"name": "probe-target", "addr": "127.0.0.1:9", "connector": map[string]any{"type": "tcp"}, "dialer": map[string]any{"type": "tcp"}}}}
	config := map[string]any{"services": []any{service("jf-41-tcp", addr1), service("jf-2", addr2), udpService, probe}, "api": map[string]any{"addr": "unix://" + socket}}
	path := filepath.Join(dir, "gost.json")
	raw, _ := json.Marshal(config)
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "gost.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	defer logFile.Close()
	cmd := exec.Command(binary, "-C", path)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var liveData []byte
	for {
		liveData, err = api.request(ctx, "GET", "", nil)
		if err == nil {
			break
		}
		if ctx.Err() != nil {
			log, _ := os.ReadFile(logPath)
			t.Fatalf("GOST API not ready: %v\n%s", err, log)
		}
		time.Sleep(50 * time.Millisecond)
	}
	connect := func(addr string) net.Conn {
		var conn net.Conn
		var err error
		for i := 0; i < 60; i++ {
			conn, err = net.DialTimeout("tcp", addr, 100*time.Millisecond)
			if err == nil {
				return conn
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatal(err)
		return nil
	}
	c1, c2 := connect(addr1), connect(addr2)
	defer c1.Close()
	defer c2.Close()
	check := func(conn net.Conn) {
		t.Helper()
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		if _, err := conn.Write([]byte("still-connected")); err != nil {
			t.Fatal(err)
		}
		data := make([]byte, 15)
		if _, err := io.ReadFull(conn, data); err != nil {
			t.Fatal(err)
		}
		if string(data) != "still-connected" {
			t.Fatalf("unexpected echo %q", data)
		}
	}
	check(c1)
	check(c2)
	udp, err := net.Dial("udp", udpAddr)
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	checkUDP := func() {
		t.Helper()
		_ = udp.SetDeadline(time.Now().Add(3 * time.Second))
		if _, err := udp.Write([]byte("udp-alive")); err != nil {
			t.Fatal(err)
		}
		buffer := make([]byte, 32)
		size, err := udp.Read(buffer)
		if err != nil || string(buffer[:size]) != "udp-alive" {
			t.Fatalf("UDP echo size=%d err=%v", size, err)
		}
	}
	checkUDP()
	// Verify actual upstream listener counters, including UDP, while the TCP
	// connection remains open. Reading twice must not reset cumulative bytes.
	_, tcpPort, _ := net.SplitHostPort(addr1)
	_, udpPortText, _ := net.SplitHostPort(udpAddr)
	trafficStates := []localRuleState{
		{RuleID: 41, Port: tcpPort, Protocol: "tcp", ForwardType: "gost"},
		{RuleID: 42, Port: udpPortText, Protocol: "udp", ForwardType: "gost"},
	}
	for i := 0; i < 2; i++ {
		trafficData, err := api.request(ctx, "GET", "", nil)
		if err != nil {
			t.Fatal(err)
		}
		samples, err := parseGostTrafficSnapshot(trafficData, trafficStates, "test-runtime")
		if err != nil || len(samples) != 2 {
			t.Fatalf("native traffic unavailable: %v %+v", err, samples)
		}
		if samples[tcpPort].counters.In != 15 || samples[tcpPort].counters.Out != 15 || samples[tcpPort].counters.Connections != 1 {
			t.Fatalf("unexpected TCP counters: %+v", samples[tcpPort])
		}
		if samples[udpPortText].counters.In != 9 || samples[udpPortText].counters.Out != 9 {
			t.Fatalf("unexpected UDP counters: %+v", samples[udpPortText])
		}
	}
	var live map[string]any
	if err := json.Unmarshal(liveData, &live); err != nil {
		t.Fatal(err)
	}
	addr3 := freeAddress()
	config["services"] = append(config["services"].([]any), service("jf-3", addr3))
	plan, reason, err := planGostAdditions(live, config)
	if err != nil || reason != "" || len(plan) != 1 {
		t.Fatalf("actual runtime plan reason=%s error=%v plan=%v live=%s", reason, err, plan, liveData)
	}
	newData, _ := json.Marshal(config)
	tx, err := applyManagedConfigs([]managedConfigSpec{{Path: path, ServiceName: "must-not-restart", Format: "json", ContentBase64: base64.StdEncoding.EncodeToString(newData)}})
	if err != nil {
		t.Fatal(err)
	}
	if err := applyGostAdditions(ctx, api, plan, func(fn func() bool) { tx.setRuntimeRestore(path, fn) }); err != nil {
		t.Fatal(err)
	}
	tx.commit()
	c3 := connect(addr3)
	defer c3.Close()
	check(c3)
	check(c1)
	check(c2)
	checkUDP()
	// The first business rule replaces an idle probe without restarting the
	// shared process or disconnecting the other tunnel's established streams.
	liveData, err = api.request(ctx, "GET", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(liveData, &live); err != nil {
		t.Fatal(err)
	}
	services := make([]any, 0)
	for _, raw := range config["services"].([]any) {
		if raw.(map[string]any)["name"] != "jf-tunnel-probe-77" {
			services = append(services, raw)
		}
	}
	services = append(services, service("jf-tunnel-exit-77-501-22001", probeAddr))
	config["services"] = services
	filtered, probes := planGostProbeReplacements(live, config)
	plan, reason, err = planGostAdditions(filtered, config)
	if err != nil || reason != "" || len(probes) != 1 {
		t.Fatalf("actual probe replacement reason=%s probes=%v err=%v", reason, probes, err)
	}
	newData, _ = json.Marshal(config)
	tx, err = applyManagedConfigs([]managedConfigSpec{{Path: path, ServiceName: "must-not-restart", Format: "json", ContentBase64: base64.StdEncoding.EncodeToString(newData)}})
	if err != nil {
		t.Fatal(err)
	}
	if err := applyGostProbeReplacements(ctx, api, probes, plan, func(fn func() bool) { tx.setRuntimeRestore(path, fn) }); err != nil {
		t.Fatal(err)
	}
	tx.commit()
	probeBusiness := connect(probeAddr)
	defer probeBusiness.Close()
	check(probeBusiness)
	check(c1)
	check(c2)
	check(c3)
	checkUDP()
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	failedData, _ := json.Marshal(map[string]any{"services": append(config["services"].([]any), service("jf-4", freeAddress()), service("jf-conflict", occupied.Addr().String())), "api": config["api"]})
	failedTx, err := applyManagedConfigs([]managedConfigSpec{{Path: path, ServiceName: "must-not-restart", Format: "json", ContentBase64: base64.StdEncoding.EncodeToString(failedData)}})
	if err != nil {
		t.Fatal(err)
	}
	conflict := gostAddition{"services", "jf-conflict", service("jf-conflict", occupied.Addr().String())}
	addedBeforeConflict := gostAddition{"services", "jf-4", service("jf-4", freeAddress())}
	if err := applyGostAdditions(ctx, api, []gostAddition{addedBeforeConflict, conflict}, func(fn func() bool) { failedTx.setRuntimeRestore(path, fn) }); err == nil {
		t.Fatal("expected actual port conflict")
	}
	if !failedTx.rollback() {
		t.Fatal("actual rollback failed")
	}
	restoredData, _ := os.ReadFile(path)
	if string(restoredData) != string(newData) {
		t.Fatal("port-conflict rollback did not restore committed config")
	}
	liveAfter, _ := api.request(ctx, "GET", "", nil)
	var after map[string]any
	_ = json.Unmarshal(liveAfter, &after)
	objects, err := gostObjects(after, "services")
	if err != nil || objects["jf-4"] != nil || objects["jf-conflict"] != nil {
		t.Fatalf("rollback left added listeners: %v %v", objects, err)
	}
	check(c1)
	check(c2)
	check(c3)
	checkUDP()
	t.Log(fmt.Sprintf("GOST PID %d retained all three established connections after add and conflict", cmd.Process.Pid))
}
