package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func pickFreePort(t *testing.T, network string) int {
	t.Helper()
	if network == "udp" {
		pc, err := net.ListenPacket("udp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := pc.LocalAddr().(*net.UDPAddr).Port
		_ = pc.Close()
		return port
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func startEchoTCPServer(t *testing.T, prefix string) (string, int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				if prefix != "" {
					_, _ = io.WriteString(conn, prefix)
				}
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()
	addr := ln.Addr().(*net.TCPAddr)
	stop := func() { _ = ln.Close(); <-done }
	t.Cleanup(stop)
	return addr.IP.String(), addr.Port, stop
}

func startEchoUDPServer(t *testing.T) (string, int, func()) {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 4096)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = pc.WriteTo(buf[:n], from)
		}
	}()
	addr := pc.LocalAddr().(*net.UDPAddr)
	stop := func() { _ = pc.Close(); <-done }
	t.Cleanup(stop)
	return addr.IP.String(), addr.Port, stop
}

func newEncryptedMockPanel(t *testing.T, token string, requireV2 bool, handler func(path string, payload map[string]any) any) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var v2Seen atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/agent/auth-challenge" {
			var batch []string
			for range 4 {
				var raw [64]byte
				_, _ = rand.Read(raw[:])
				batch = append(batch, base64.RawURLEncoding.EncodeToString(raw[:]))
			}
			w.Header().Set(agentAuthCapabilityHeader, agentAuthChallengeCapability)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"v": 2, "challenges": batch})
			return
		}
		body, _ := io.ReadAll(r.Body)
		auth := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if requireV2 && !strings.HasPrefix(auth, "v2.") {
			w.Header().Set(agentAuthCapabilityHeader, agentAuthChallengeCapability)
			w.Header().Set(agentAuthResultHeader, agentAuthResultRejected)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"request timestamp expired"}`))
			return
		}
		if strings.HasPrefix(auth, "v2.") {
			parts := strings.Split(auth, ".")
			if len(parts) != 5 {
				http.Error(w, "malformed v2 proof", http.StatusUnauthorized)
				return
			}
			want := signAgentChallengeAuthProof(token, r.Method, r.URL.RequestURI(), body, parts[2], parts[3])
			if parts[4] != want {
				http.Error(w, "invalid v2 sig", http.StatusUnauthorized)
				return
			}
			v2Seen.Add(1)
		}
		var env envelope
		if err := json.Unmarshal(body, &env); err != nil {
			http.Error(w, "bad envelope", http.StatusBadRequest)
			return
		}
		plain, err := decryptForPanel(env, token, "", "")
		if err != nil {
			http.Error(w, "decrypt failed: "+err.Error(), http.StatusBadRequest)
			return
		}
		var req struct {
			Path    string         `json:"path"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.Unmarshal(plain, &req); err != nil {
			http.Error(w, "bad payload", http.StatusBadRequest)
			return
		}
		respObj := any(map[string]any{"ok": true})
		if handler != nil {
			respObj = handler(req.Path, req.Payload)
		}
		enc, err := encrypt(respObj, token)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set(agentAuthCapabilityHeader, agentAuthChallengeCapability)
		w.Header().Set(agentAuthResultHeader, agentAuthResultAccepted)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(enc)
	}))
	t.Cleanup(srv.Close)
	return srv, &v2Seen
}

func TestBehavioralLoopbackTCPAndUDPRelay(t *testing.T) {
	tcpHost, tcpPort, _ := startEchoTCPServer(t, "")
	_, udpPort, _ := startEchoUDPServer(t)

	// Guard for TCP echo.
	tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	tcpGuardPort := tcpLn.Addr().(*net.TCPAddr).Port
	tcpGuard := newProtocolGuardServer(guardRule{
		RuleID: 9101, ListenPort: tcpGuardPort, BindAddress: "127.0.0.1",
		TargetIP: tcpHost, TargetPort: tcpPort, Protocol: "tcp",
	})
	tcpGuard.tcpLn = tcpLn
	defer tcpGuard.close()
	go acceptWithRetry(tcpGuard.tcpLn, tcpGuard.done, func(time.Duration, error) {}, func(c net.Conn) {
		tcpGuard.handleConn(Config{PanelURL: "http://127.0.0.1:1", Token: "tok"}, c)
	})

	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", tcpGuardPort), 2*time.Second)
	if err != nil {
		t.Fatalf("dial tcp guard: %v", err)
	}
	msg := "HELLO-LOOPBACK-GUARD-TCP-12345"
	_, _ = conn.Write([]byte(msg))
	got := make([]byte, len(msg))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("read tcp echo: %v", err)
	}
	_ = conn.Close()
	if string(got) != msg {
		t.Fatalf("tcp echo mismatch: got %q want %q", got, msg)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) && (tcpGuard.trafficIn.Load() < uint64(len(msg)) || tcpGuard.trafficOut.Load() < uint64(len(msg))) {
		time.Sleep(5 * time.Millisecond)
	}
	if tcpGuard.trafficIn.Load() < uint64(len(msg)) || tcpGuard.trafficOut.Load() < uint64(len(msg)) || tcpGuard.trafficConns.Load() < 1 {
		t.Fatalf("expected non-zero tcp traffic stats, got in=%d out=%d conns=%d",
			tcpGuard.trafficIn.Load(), tcpGuard.trafficOut.Load(), tcpGuard.trafficConns.Load())
	}

	// Guard for UDP echo with two distinct client sockets verifying reply symmetry.
	udpConn, err := listenUDPReplyConn("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	udpGuardPort := udpConn.LocalAddr().(*net.UDPAddr).Port
	udpGuard := newProtocolGuardServer(guardRule{
		RuleID: 9102, ListenPort: udpGuardPort, BindAddress: "127.0.0.1",
		TargetIP: "127.0.0.1", TargetPort: udpPort, Protocol: "udp",
	})
	udpGuard.udpConn = udpConn
	defer udpGuard.close()
	go udpGuard.serveUDP()

	for _, payload := range []string{"udp-client-alpha", "udp-client-beta"} {
		c, err := net.DialTimeout("udp", fmt.Sprintf("127.0.0.1:%d", udpGuardPort), 2*time.Second)
		if err != nil {
			t.Fatalf("dial udp guard: %v", err)
		}
		_ = c.SetDeadline(time.Now().Add(2 * time.Second))
		if _, err := c.Write([]byte(payload)); err != nil {
			_ = c.Close()
			t.Fatalf("write udp: %v", err)
		}
		buf := make([]byte, 128)
		n, err := c.Read(buf)
		_ = c.Close()
		if err != nil || string(buf[:n]) != payload {
			t.Fatalf("udp echo mismatch: got %q err=%v want %q", buf[:n], err, payload)
		}
	}
	if udpGuard.trafficIn.Load() == 0 || udpGuard.trafficOut.Load() == 0 {
		t.Fatalf("expected non-zero udp traffic stats, got in=%d out=%d",
			udpGuard.trafficIn.Load(), udpGuard.trafficOut.Load())
	}
}

func TestBehavioralFailoverProxyStrategiesAndFailback(t *testing.T) {
	origDir := persistentFailoverDir
	persistentFailoverDir = filepath.Join(t.TempDir(), "failover")
	t.Cleanup(func() { persistentFailoverDir = origDir })

	hA, pA, stopA := startEchoTCPServer(t, "A:")
	hB, pB, _ := startEchoTCPServer(t, "B:")
	hC, pC, _ := startEchoTCPServer(t, "C:")
	listenPort := pickFreePort(t, "tcp")
	ruleID := 9201
	t.Cleanup(func() { stopFailoverProxy(ruleID, listenPort) })

	readTag := func() string {
		c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", listenPort), 2*time.Second)
		if err != nil {
			t.Fatalf("dial failover proxy: %v", err)
		}
		defer c.Close()
		_ = c.SetDeadline(time.Now().Add(2 * time.Second))
		_, _ = c.Write([]byte("ping"))
		if tc, ok := c.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
		out, err := io.ReadAll(c)
		if err != nil {
			t.Fatalf("read failover response: %v", err)
		}
		return string(out)
	}

	spec := failoverSpec{
		Enabled: true, ListenPort: listenPort, BindAddress: "127.0.0.1", Protocol: "tcp",
		Strategy: "fallback", AutoFailback: true, FailoverSeconds: 1, RecoverSeconds: 1,
		Targets: []failoverTarget{{hA, pA}, {hB, pB}},
	}
	if !startFailoverProxy(ruleID, listenPort, spec, nil) {
		t.Fatal("startFailoverProxy fallback failed")
	}
	if got := readTag(); got != "A:ping" {
		t.Fatalf("expected primary A:ping, got %q", got)
	}

	// Kill backend A -> automatic fallback to B on next dial attempt.
	stopA()
	if got := readTag(); got != "B:ping" {
		t.Fatalf("expected failover to B:ping, got %q", got)
	}

	// Hot-update same bind port to round_robin across B & C without listener restart.
	spec.Strategy = "round_robin"
	spec.Targets = []failoverTarget{{hB, pB}, {hC, pC}}
	if !startFailoverProxy(ruleID, listenPort, spec, nil) {
		t.Fatal("hot-update failover proxy to round_robin failed")
	}
	seenB, seenC := 0, 0
	for range 6 {
		switch got := readTag(); got {
		case "B:ping":
			seenB++
		case "C:ping":
			seenC++
		default:
			t.Fatalf("unexpected round_robin output %q", got)
		}
	}
	if seenB != 3 || seenC != 3 {
		t.Fatalf("round_robin unbalanced: B=%d C=%d", seenB, seenC)
	}

	// Hot-update to ip_hash -> deterministic pinning.
	spec.Strategy = "ip_hash"
	if !startFailoverProxy(ruleID, listenPort, spec, nil) {
		t.Fatal("hot-update failover proxy to ip_hash failed")
	}
	first := readTag()
	for range 4 {
		if got := readTag(); got != first {
			t.Fatalf("ip_hash not sticky for same client IP: got %q want %q", got, first)
		}
	}
}

type trickleConn struct {
	net.Conn
	r io.Reader
}

func (c *trickleConn) Read(p []byte) (int, error) {
	if len(p) > 1 {
		p = p[:1]
	}
	return c.r.Read(p)
}

func TestBehavioralProxyProtocolV1AndV2EndToEnd(t *testing.T) {
	// 1) Unit round-trip of v1/v2 with 1-byte-at-a-time trickle reader.
	cases := []struct {
		ver  int
		info proxyProtocolInfo
	}{
		{1, proxyProtocolInfo{SourceIP: "203.0.113.7", DestIP: "198.51.100.2", SourcePort: 54321, DestPort: 443}},
		{1, proxyProtocolInfo{SourceIP: "2001:db8::1", DestIP: "2001:db8::2", SourcePort: 12345, DestPort: 8443}},
		{2, proxyProtocolInfo{SourceIP: "198.51.100.9", DestIP: "203.0.113.4", SourcePort: 40001, DestPort: 80}},
		{2, proxyProtocolInfo{SourceIP: "2001:db8:abcd::9", DestIP: "2001:db8:abcd::1", SourcePort: 40002, DestPort: 443}},
	}
	for _, tc := range cases {
		hdr := buildProxyProtocol(tc.ver, tc.info, nil, nil, nil)
		wire := append(append([]byte(nil), hdr...), []byte("PAYLOAD")...)
		c1, c2 := net.Pipe()
		tcConn := &trickleConn{Conn: c1, r: bytes.NewReader(wire[1:])}
		info, rem, matched, err := consumeProxyProtocolFromConn(tcConn, wire[:1], 2*time.Second)
		_ = c1.Close()
		_ = c2.Close()
		if err != nil || !matched {
			t.Fatalf("v%d consume failed: matched=%v err=%v", tc.ver, matched, err)
		}
		if info.SourceIP != tc.info.SourceIP || info.SourcePort != tc.info.SourcePort {
			t.Fatalf("v%d info mismatch: got %+v want %+v", tc.ver, info, tc.info)
		}
		rest, _ := io.ReadAll(io.MultiReader(bytes.NewReader(rem), tcConn.r))
		if string(rest) != "PAYLOAD" {
			t.Fatalf("v%d trailing payload mismatch: got %q", tc.ver, rest)
		}
	}

	// 2) End-to-end v1 -> v2 translation through live loopback protocolGuardServer.
	received := make(chan []byte, 1)
	beLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer beLn.Close()
	go func() {
		c, err := beLn.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		b, _ := io.ReadAll(c)
		received <- b
	}()
	gLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	g := newProtocolGuardServer(guardRule{
		RuleID: 9301, ListenPort: gLn.Addr().(*net.TCPAddr).Port, BindAddress: "127.0.0.1",
		TargetIP: "127.0.0.1", TargetPort: beLn.Addr().(*net.TCPAddr).Port, Protocol: "tcp",
		ProxyProtocolReceive: true, ProxyProtocolSend: true, ProxyProtocolVersion: 2,
	})
	g.tcpLn = gLn
	defer g.close()
	go acceptWithRetry(g.tcpLn, g.done, func(time.Duration, error) {}, func(c net.Conn) {
		g.handleConn(Config{PanelURL: "http://127.0.0.1:1", Token: "tok"}, c)
	})

	cli, err := net.DialTimeout("tcp", gLn.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(cli, "PROXY TCP4 198.51.100.77 203.0.113.88 55111 443\r\nAPP-DATA-XYZ")
	_ = cli.Close()
	select {
	case raw := <-received:
		info, rem, matched, err := consumeProxyProtocol(raw)
		if err != nil || !matched || !bytes.HasPrefix(raw, proxyProtocolV2Signature) {
			t.Fatalf("backend did not receive valid proxy v2 header: matched=%v err=%v raw=%x", matched, err, raw)
		}
		if info.SourceIP != "198.51.100.77" || info.SourcePort != 55111 || string(rem) != "APP-DATA-XYZ" {
			t.Fatalf("unexpected translated proxy v2 frame: info=%+v rem=%q", info, rem)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for backend proxy protocol payload")
	}
}

func TestBehavioralEncryptedPanelAndRuntimeMocks(t *testing.T) {
	// 1) Encrypted panel HTTP mock forcing V1 -> V2 challenge-response upgrade.
	token := "behavioral-panel-token-999"
	srv, v2Calls := newEncryptedMockPanel(t, token, true, func(path string, payload map[string]any) any {
		return map[string]any{"echoPath": path, "ok": true}
	})
	agentAuthChallengeCache.Lock()
	agentAuthChallengeCache.panels = map[string]*agentAuthChallengePanelState{}
	agentAuthChallengeCache.Unlock()

	var out map[string]any
	cfg := Config{PanelURL: srv.URL, Token: token}
	err := postWithClientToPanelURL(&http.Client{Timeout: 5 * time.Second}, cfg, srv.URL, "/api/agent/ping", map[string]any{"hello": "world"}, &out)
	if err != nil {
		t.Fatalf("V1->V2 negotiated post failed: %v", err)
	}
	if out["echoPath"] != "/api/agent/ping" || v2Calls.Load() < 1 {
		t.Fatalf("expected V2 upgrade & echo, v2Calls=%d out=%v", v2Calls.Load(), out)
	}

	// 2) Local Unix-socket mock GOST control server: additive delta sync + metrics parsing.
	// Use short /tmp dir to stay well under macOS 104-byte Unix socket sun_path limit.
	sockDir, err := os.MkdirTemp("/tmp", "jf-behav-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	gostSock := filepath.Join(sockDir, "gost.sock")
	gostLn, err := net.Listen("unix", gostSock)
	if err != nil {
		t.Fatal(err)
	}
	var gostMu sync.Mutex
	gostState := map[string]any{
		"api":      map[string]any{"addr": gostSock},
		"chains":   []any{},
		"services": []any{},
	}
	var gostOps []string
	gostSrv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gostMu.Lock()
		defer gostMu.Unlock()
		gostOps = append(gostOps, r.Method+" "+r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/config":
			_ = json.NewEncoder(w).Encode(gostState)
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/config/"):
			col := strings.TrimPrefix(r.URL.Path, "/config/")
			var obj map[string]any
			_ = json.NewDecoder(r.Body).Decode(&obj)
			list, _ := gostState[col].([]any)
			gostState[col] = append(list, obj)
			_, _ = w.Write([]byte(`{"code":0,"msg":"OK"}`))
		default:
			_, _ = w.Write([]byte(`{"code":0,"msg":"OK"}`))
		}
	})}
	go func() { _ = gostSrv.Serve(gostLn) }()
	t.Cleanup(func() { _ = gostSrv.Close(); _ = gostLn.Close() })

	api, closeAPI := localGostAPI(gostSock)
	defer closeAPI()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	liveRaw, err := api.request(ctx, "GET", "", nil)
	if err != nil {
		t.Fatalf("gost readLiveConfig: %v", err)
	}
	var live map[string]any
	_ = json.Unmarshal(liveRaw, &live)
	desired := map[string]any{
		"api":      map[string]any{"addr": gostSock},
		"chains":   []any{map[string]any{"name": "chain-1", "hops": []any{}}},
		"services": []any{map[string]any{"name": "svc-1", "addr": ":18080"}},
	}
	plan, reason, err := planGostDelta(live, desired)
	if err != nil || reason != "" || len(plan) == 0 {
		t.Fatalf("planGostDelta failed: reason=%q err=%v plan=%+v", reason, err, plan)
	}
	if err := applyGostDelta(ctx, api, plan, nil); err != nil {
		t.Fatalf("applyGostDelta failed: %v", err)
	}
	// Verify dependency order: chains posted before services.
	chainIdx, svcIdx := -1, -1
	for i, op := range gostOps {
		if op == "POST /config/chains" {
			chainIdx = i
		}
		if op == "POST /config/services" {
			svcIdx = i
		}
	}
	if chainIdx < 0 || svcIdx < 0 || chainIdx > svcIdx {
		t.Fatalf("expected chains before services, ops=%v", gostOps)
	}

	// Verify parseGostTrafficSnapshot against GOST JSON service status snapshot.
	gostSnapJSON := `{"services":[{"name":"jf-55-tcp","addr":":18080","metadata":{"enableStats":true},"listener":{"type":"tcp"},"status":{"createTime":1700000000,"state":"running","stats":{"inputBytes":4096,"outputBytes":8192,"totalConns":12}}}]}`
	snap, err := parseGostTrafficSnapshot([]byte(gostSnapJSON), []localRuleState{{Port: "18080", ForwardType: "gost", Protocol: "tcp", RuleID: 55}}, "epoch-1")
	if err != nil || snap["18080"].counters.In != 4096 || snap["18080"].counters.Out != 8192 || snap["18080"].counters.Connections != 12 {
		t.Fatalf("parseGostTrafficSnapshot mismatch: snap=%+v err=%v", snap, err)
	}

	// 3) Local Unix-socket mock Realm dynamic endpoint API.
	realmSock := filepath.Join(sockDir, "realm.sock")
	realmLn, err := net.Listen("unix", realmSock)
	if err != nil {
		t.Fatal(err)
	}
	var realmMu sync.Mutex
	realmEps := map[string]realmEndpointSnapshot{}
	realmSrv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		realmMu.Lock()
		defer realmMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/endpoints":
			out := make([]realmEndpointSnapshot, 0, len(realmEps))
			for _, e := range realmEps {
				out = append(out, e)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"endpoints": out})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/endpoints/"):
			id := strings.TrimPrefix(r.URL.Path, "/endpoints/")
			var conf struct{ Listen, Remote string }
			_ = json.NewDecoder(r.Body).Decode(&conf)
			realmEps[id] = realmEndpointSnapshot{ID: id, Listen: conf.Listen, Remote: conf.Remote}
			_, _ = w.Write([]byte(`{"code":0,"ok":true}`))
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/endpoints/"):
			delete(realmEps, strings.TrimPrefix(r.URL.Path, "/endpoints/"))
			_, _ = w.Write([]byte(`{"code":0,"ok":true}`))
		}
	})}
	go func() { _ = realmSrv.Serve(realmLn) }()
	t.Cleanup(func() { _ = realmSrv.Close(); _ = realmLn.Close() })

	rAPI, closeRAPI := unixClient(realmSock, false)
	defer closeRAPI()
	if _, err := rAPI.pollGet(ctx, "/health"); err != nil {
		t.Fatalf("realm health: %v", err)
	}
	id := epID(19001, "tcp")
	pl := buildRealmAPIEndpointPayload(id, PortForwardSpec{ListenPort: 19001, TargetHost: "127.0.0.1", TargetPort: 8080, Protocol: "tcp"})
	if _, err := rAPI.request(ctx, "PUT", "/endpoints/"+id, pl); err != nil {
		t.Fatalf("realm putEndpoint: %v", err)
	}
	var epResp realmEndpointsResp
	if !rAPI.getJSON(ctx, "/endpoints", &epResp) || len(epResp.Endpoints) != 1 || epResp.Endpoints[0].ID != id {
		t.Fatalf("realm listEndpoints mismatch: eps=%+v", epResp.Endpoints)
	}
	rAPI.delEP(ctx, id)
	epResp = realmEndpointsResp{}
	if !rAPI.getJSON(ctx, "/endpoints", &epResp) || len(epResp.Endpoints) != 0 {
		t.Fatalf("expected 0 endpoints after delete, got %d", len(epResp.Endpoints))
	}

	// 4) Local mock Rust Dataplane subprocess over JSON-lines stdio.
	if runtime.GOOS != "windows" {
		mockDP := filepath.Join(sockDir, "mock-dp.sh")
		script := "#!/bin/sh\nwhile IFS= read -r line; do\n  case \"$line\" in\n    *\"\\\"op\\\":\\\"snapshot\\\"\"*) printf '{\"type\":\"stats\",\"id\":2,\"ok\":true,\"guards\":[{\"ruleId\":77,\"port\":18081,\"protocol\":\"tcp\",\"tcpReady\":true,\"in\":300,\"out\":600,\"conns\":3,\"epoch\":\"dp-ep-1\"}]}\\n' ;;\n    *) printf '{\"type\":\"ack\",\"id\":1,\"ok\":true}\\n' ;;\n  esac\ndone\n"
		if err := os.WriteFile(mockDP, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
		dp := &rustDataplaneClient{
			binaryPath:  mockDP,
			pending:     map[uint64]chan rustDataplaneMessage{},
			activeRules: map[string]guardRule{},
		}
		dp.enabled.Store(true)
		t.Cleanup(func() { dp.stop() })
		if _, _, err := dp.call("ping", nil, true); err != nil {
			t.Fatalf("mock dataplane ping failed: %v", err)
		}
		stats := dp.trafficSnapshot([]localRuleState{{Port: "18081", RuleID: 77, ForwardType: "guard"}})
		if stats["18081"].counters.In != 300 || stats["18081"].counters.Out != 600 || !validTrafficByteIdentity(trafficSourceGuardNative, stats["18081"].epoch) {
			t.Fatalf("mock dataplane trafficSnapshot mismatch: %+v", stats)
		}
		dp.stop()
	}
}

func TestBehavioralDNSWatchRotationAndHoldDown(t *testing.T) {
	dnsWatchMu.Lock()
	dnsWatchSnapshot = map[string][]string{}
	dnsWatchCandidates = map[string]dnsWatchCandidate{}
	dnsWatchRetiredSnapshots = map[string]dnsWatchRetiredSnapshot{}
	pendingDNSChanges = nil
	dnsWatchMu.Unlock()

	items := []dnsWatchItem{{Host: "edge.example.com", Scope: "rule", RefID: 42}}
	t0 := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

	// Initial discovery establishes baseline without needing confirmation or emitting change.
	if updateDNSWatchWithLookupAt(items, func(string) []string { return []string{"1.1.1.1"} }, t0) {
		t.Fatal("initial discovery should not require confirmation")
	}
	if len(takePendingDNSChanges()) != 0 {
		t.Fatal("initial discovery should not emit dns change")
	}
	// First observation of new IP starts candidate hold-down (returns pendingConfirm=true, emits nothing yet).
	if !updateDNSWatchWithLookupAt(items, func(string) []string { return []string{"2.2.2.2"} }, t0.Add(10*time.Second)) {
		t.Fatal("first observation should enter confirmation hold-down")
	}
	if len(takePendingDNSChanges()) != 0 {
		t.Fatal("unconfirmed observation should not emit change")
	}
	// Flap back to 1.1.1.1 cancels candidate.
	if updateDNSWatchWithLookupAt(items, func(string) []string { return []string{"1.1.1.1"} }, t0.Add(20*time.Second)) {
		t.Fatal("reverting to baseline should clear confirmation")
	}
	// Persistent new IP held past confirmation count & window emits confirmed rotation.
	tStart := t0.Add(30 * time.Second)
	for i := range dnsChangeConfirmations {
		_ = updateDNSWatchWithLookupAt(items, func(string) []string { return []string{"3.3.3.3"} }, tStart.Add(time.Duration(i)*(dnsChangeConfirmationWindow+time.Second)))
	}
	changes := takePendingDNSChanges()
	if len(changes) != 1 || changes[0].Host != "edge.example.com" || len(changes[0].New) != 1 || changes[0].New[0] != "3.3.3.3" {
		t.Fatalf("unexpected dns change report: %+v", changes)
	}
	// Rollback hold-down suppresses immediate flip back to retired 1.1.1.1.
	if updateDNSWatchWithLookupAt(items, func(string) []string { return []string{"1.1.1.1"} }, tStart.Add(time.Duration(dnsChangeConfirmations)*(dnsChangeConfirmationWindow+time.Second)+5*time.Second)) {
		t.Fatal("retired IP should be suppressed during rollback hold-down")
	}
}

func TestBehavioralDurableTrafficCounterPersistenceAcrossRestart(t *testing.T) {
	origDir := trafficStateDir
	trafficStateDir = t.TempDir()
	t.Cleanup(func() {
		trafficStateDir = origDir
		trafficPrevMu.Lock()
		trafficPrevCache = map[string]trafficPrevState{}
		trafficPrevMu.Unlock()
	})
	trafficPrevMu.Lock()
	trafficPrevCache = map[string]trafficPrevState{}
	trafficPrevMu.Unlock()

	id1 := strings.Repeat("a", 64)
	ep1 := strings.Repeat("1", 64)
	if err := ensureTrafficReportIdentity(id1); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(trafficStateDir, "port_8080.rule"), []byte("88\n"), 0644); err != nil {
		t.Fatal(err)
	}
	want := trafficPrevState{ruleID: 88, in: 12345, out: 67890, conns: 9, connSource: trafficSourceGostNative, byteSource: trafficSourceGostNative, byteEpoch: ep1}
	if err := writePrevState("8080", want); err != nil {
		t.Fatal(err)
	}
	// Clear in-memory cache to simulate Agent process restart.
	trafficPrevMu.Lock()
	trafficPrevCache = map[string]trafficPrevState{}
	trafficPrevMu.Unlock()
	if got := readPrevState("8080"); got != want {
		t.Fatalf("persisted baseline mismatch after restart: got %+v want %+v", got, want)
	}

	// Save pending report, recover across restart, and complete atomically.
	pending := pendingTrafficReport{
		Identity: id1, HasRuleTraffic: true, StatCount: 1,
		Payload:   map[string]any{"reportId": newTrafficReportID(), "reportProducerId": trafficReportProducerID(id1), "stats": []any{map[string]any{"ruleId": 88}}},
		Baselines: []persistedTrafficBaseline{{Port: "8080", RuleID: 88, In: 20000, Out: 90000, Conns: 15, ConnSource: trafficSourceGostNative, ByteSource: trafficSourceGostNative, ByteEpoch: ep1}},
	}
	if err := savePendingTrafficReport(pending); err != nil {
		t.Fatal(err)
	}
	loaded, ok, err := loadPendingTrafficReport(id1)
	if err != nil || !ok || loaded.Identity != id1 || len(loaded.Baselines) != 1 {
		t.Fatalf("loadPendingTrafficReport failed: ok=%v err=%v loaded=%+v", ok, err, loaded)
	}
	if err := completePendingTrafficReport(loaded); err != nil {
		t.Fatal(err)
	}
	if _, stillPending, _ := loadPendingTrafficReport(id1); stillPending {
		t.Fatal("pending report should be cleared after completion")
	}
	if got := readPrevState("8080"); got.in != 20000 || got.out != 90000 {
		t.Fatalf("baseline not updated after completion: %+v", got)
	}

	// Identity change wipes old baselines so counters never leak across panels.
	if err := ensureTrafficReportIdentity(strings.Repeat("b", 64)); err != nil {
		t.Fatal(err)
	}
	if got := readPrevState("8080"); got.in != 0 || got.out != 0 {
		t.Fatalf("identity change did not clear old baseline: %+v", got)
	}
}

func TestBehavioralProcessSupervisorAndServiceBatcher(t *testing.T) {
	// 1) managedServiceBatcher coalesces concurrent requests cleanly.
	var batchCalls atomic.Int32
	var seenNames sync.Map
	b := newManagedServiceBatcher(30*time.Millisecond, 16, func(reqs []managedServiceStartRequest) []bool {
		batchCalls.Add(1)
		res := make([]bool, len(reqs))
		for i, r := range reqs {
			seenNames.Store(r.name, true)
			res[i] = true
		}
		return res
	})
	t.Cleanup(func() { close(b.queue) })
	var wg sync.WaitGroup
	for i := range 6 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if !b.submit(fmt.Sprintf("svc-%d", idx%3), true, false) {
				t.Errorf("batcher submit %d failed", idx)
			}
		}(i)
	}
	wg.Wait()
	if batchCalls.Load() == 0 {
		t.Fatal("expected at least one batch execution")
	}
	for i := range 3 {
		if _, ok := seenNames.Load(fmt.Sprintf("svc-%d", i)); !ok {
			t.Fatalf("missing coalesced service svc-%d", i)
		}
	}

	// 2) Real subprocess supervision: start, backoff/restart callback, and clean stopAll.
	if runtime.GOOS != "windows" {
		sup := &managedProcessSupervisor{
			processes: map[string]*supervisedProcess{},
			opMu:      map[string]*supervisedOpLock{},
			onRestart: map[string]func(){},
		}
		t.Cleanup(func() { sup.stopAll() })
		restarted := make(chan struct{}, 2)
		sup.setOnRestart("short-job", func() {
			select {
			case restarted <- struct{}{}:
			default:
			}
		})
		if err := sup.startOrUpdate("short-job", "/bin/sh", []string{"-c", "sleep 0.35"}, "sig-1"); err != nil {
			t.Fatalf("supervisor startOrUpdate failed: %v", err)
		}
		if !sup.isActive("short-job") {
			t.Fatal("expected supervised process to be active")
		}
		// Wait briefly for at least one automatic backoff restart or graceful stop.
		select {
		case <-restarted:
		case <-time.After(2 * time.Second):
		}
		sup.stopAll()
		if sup.isActive("short-job") {
			t.Fatal("supervisor stopAll did not deactivate short-job")
		}
	}
}

func TestBehavioralMultiInstanceSlotIsolationAndLock(t *testing.T) {
	tmp := t.TempDir()
	def := deriveAgentInstanceLayout("/etc/justforward-agent/config.json", "https://panel-a.example.com")
	instA := deriveAgentInstanceLayout("/etc/justforward/instances/aabbcc112233/agent/config.json", "https://panel-a.example.com")
	instB := deriveAgentInstanceLayout("/etc/justforward/instances/ddeeff445566/agent/config.json", "https://panel-b.example.com")

	if def.IsNamedSlot || !instA.IsNamedSlot || !instB.IsNamedSlot {
		t.Fatalf("unexpected IsNamedSlot flags: def=%v instA=%v instB=%v", def.IsNamedSlot, instA.IsNamedSlot, instB.IsNamedSlot)
	}
	if instA.SlotKey == instB.SlotKey || instA.StateDir == instB.StateDir || instA.ServiceName == instB.ServiceName {
		t.Fatalf("distinct instances collided in slot layout: A=%+v B=%+v", instA, instB)
	}

	// Exclusive file lock contention and release.
	lockPath := filepath.Join(tmp, "agent.lock")
	lock1, busy, err := acquireAgentInstanceLockFromCandidates([]string{lockPath})
	if err != nil || busy || lock1 == nil {
		t.Fatalf("first lock acquire failed: busy=%v err=%v", busy, err)
	}
	lock2, busy2, err2 := acquireAgentInstanceLockFromCandidates([]string{lockPath})
	if err2 == nil || !busy2 || lock2 != nil {
		t.Fatalf("second concurrent lock should report busy: busy=%v err=%v", busy2, err2)
	}
	if err := lock1.Close(); err != nil {
		t.Fatal(err)
	}
	lock3, busy3, err3 := acquireAgentInstanceLockFromCandidates([]string{lockPath})
	if err3 != nil || busy3 || lock3 == nil {
		t.Fatalf("re-acquire after close failed: busy=%v err=%v", busy3, err3)
	}
	_ = lock3.Close()

	// Remap & iptables ownership isolation for named instance.
	applyAgentInstanceLayout(instB)
	prefixB := jfRuleCommentPrefix
	applyAgentInstanceLayout(instA)
	prefixA := jfRuleCommentPrefix
	t.Cleanup(func() { applyAgentInstanceLayout(def) })
	rawCfg := base64.StdEncoding.EncodeToString([]byte("addr: unix://" + primaryAgentRunDir + "/gost.sock\n"))
	remapped := remapManagedConfigSpec(managedConfigSpec{Path: "/etc/justforward/runtime/gost.yaml", ContentBase64: rawCfg, ServiceName: "justforward-gost"})
	decCfg, _ := base64.StdEncoding.DecodeString(remapped.ContentBase64)
	if !strings.Contains(remapped.Path, instA.SlotKey) || !strings.Contains(string(decCfg), instA.SlotKey) {
		t.Fatalf("expected named instance remap of path & content, got path=%q cfg=%q", remapped.Path, decCfg)
	}
	if !lineBelongsToCurrentInstanceIptables(`-A FORWARD -m comment --comment "` + prefixA + `10:in" -j ACCEPT`) {
		t.Fatal("current instance iptables line should match")
	}
	if lineBelongsToCurrentInstanceIptables(`-A FORWARD -m comment --comment "` + prefixB + `10:in" -j ACCEPT`) {
		t.Fatal("sibling instance iptables line must not match")
	}
}

func TestBehavioralSelfTestAndTCPUDPLinkProbes(t *testing.T) {
	// 1) TCPing & Connect probes against open vs closed loopback port.
	host, openPort, _ := startEchoTCPServer(t, "")
	closedPort := pickFreePort(t, "tcp")

	mOpen := tcpLatencyWithProbes(host, openPort, 2*time.Second, 2)
	if !mOpen.Reachable || mOpen.ProbeSuccesses != 2 || mOpen.LatencyMs < 1 {
		t.Fatalf("open tcp probe unexpected: %+v", mOpen)
	}
	mClosed := tcpLatencyWithProbes(host, closedPort, 500*time.Millisecond, 1)
	if mClosed.Reachable {
		t.Fatalf("closed tcp probe should be unreachable: %+v", mClosed)
	}
	mConnClosed, resolved := connectLatencyDetailed(host, closedPort, 500*time.Millisecond, 1)
	if !mConnClosed.Reachable || resolved == "" {
		t.Fatalf("connect probe should treat ECONNREFUSED on live host as reachable: %+v resolved=%q", mConnClosed, resolved)
	}

	// 2) Loopback TCP & UDP link speed measurement.
	speedTok := strings.Repeat("0123456789abcdef", 4)
	speedTask := linkSpeedTask{TaskID: "ls-1", JobID: "j-1", Token: speedTok, Duration: 1, RateMbps: 20}
	tcpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer tcpLn.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	srvTCPTask := speedTask
	go func() {
		for {
			c, err := tcpLn.Accept()
			if err != nil {
				return
			}
			go serveSpeedTCP(ctx, srvTCPTask, c)
		}
	}()
	clientTCPTask := speedTask
	clientTCPTask.Target = tcpLn.Addr().String()
	mTCP, err := runSpeedTCP(ctx, clientTCPTask, "upload", nil)
	if err != nil || mTCP.Bytes == 0 || mTCP.Mbps <= 0 {
		t.Fatalf("runSpeedTCP upload failed: m=%+v err=%v", mTCP, err)
	}

	udpPort := pickFreePort(t, "udp")
	sess := &linkSpeedSession{ctx: ctx, cancel: cancel}
	if err := startSpeedUDPReceiver(sess, speedTask, fmt.Sprintf("127.0.0.1:%d", udpPort)); err != nil {
		t.Fatalf("startSpeedUDPReceiver failed: %v", err)
	}
	defer sess.close()
	clientUDPTask := speedTask
	clientUDPTask.Target = fmt.Sprintf("127.0.0.1:%d", udpPort)
	mUDP, err := runSpeedUDP(ctx, clientUDPTask, "upload", nil)
	if err != nil || mUDP.Bytes == 0 {
		t.Fatalf("runSpeedUDP upload failed: m=%+v err=%v", mUDP, err)
	}

	// 3) handleSelfTest posts signed encrypted result to local mock panel.
	var reported atomic.Bool
	srv, _ := newEncryptedMockPanel(t, "selftest-tok", false, func(path string, payload map[string]any) any {
		if path == "/api/agent/selftest-result" && payload["testId"] != nil && payload["targetReachable"] == true {
			reported.Store(true)
		}
		return map[string]any{"ok": true}
	})
	handleSelfTest(Config{PanelURL: srv.URL, Token: "selftest-tok"}, selfTest{
		TestID: 707, RuleID: 12, ForwardType: "iptables", SourcePort: openPort,
		Protocol: "tcp", Method: "tcp", TargetIP: host, TargetPort: openPort,
	})
	if !reported.Load() {
		t.Fatal("handleSelfTest did not post result to mock panel")
	}
}

func makeTestLinuxELF(arch string, tag byte) []byte {
	elfBytes := make([]byte, 256)
	copy(elfBytes, []byte{0x7f, 'E', 'L', 'F', 2, 1, 1})
	binary.LittleEndian.PutUint16(elfBytes[16:18], 2) // ET_EXEC
	binary.LittleEndian.PutUint16(elfBytes[18:20], mapBool(arch == "arm64", uint16(183), uint16(62)))
	binary.LittleEndian.PutUint32(elfBytes[20:24], 1) // EV_CURRENT
	elfBytes[128] = tag
	return elfBytes
}

func TestBehavioralAgentUpgradeDirectProbeFallbackAndRetry(t *testing.T) {
	arch := runtime.GOARCH
	if arch != "amd64" && arch != "arm64" {
		t.Skipf("unsupported test arch %s", arch)
	}
	agentAsset := "justforward-agent-linux-" + arch
	rtAsset := "gost-" + arch

	prevRepo, prevCnb := upgradeReleaseRepoURL, upgradeCnbRepoURL
	prevDest, prevRt, prevRlm := upgradeBinaryDestPath, upgradeRuntimeDestPath, upgradeRealmDestPath
	prevPrefPath := upgradeSourcePreferencePath
	prevRestart := upgradeServiceRestart
	prevProbeTO, prevSumsTO, prevStallTO, prevRetryDelay := upgradeSourceProbeTimeout, upgradeFetchSumsTimeout, upgradeReadStallTimeout, upgradeRetryBaseDelay
	t.Cleanup(func() {
		upgradeReleaseRepoURL, upgradeCnbRepoURL = prevRepo, prevCnb
		upgradeBinaryDestPath, upgradeRuntimeDestPath, upgradeRealmDestPath = prevDest, prevRt, prevRlm
		upgradeSourcePreferencePath = prevPrefPath
		upgradeServiceRestart = prevRestart
		upgradeSourceProbeTimeout, upgradeFetchSumsTimeout, upgradeReadStallTimeout, upgradeRetryBaseDelay = prevProbeTO, prevSumsTO, prevStallTO, prevRetryDelay
		clearSelfUpgradeRetryTimer()
		releaseSelfUpgradeLock()
		agentUpgradeHTTPTransport.CloseIdleConnections()
	})

	upgradeServiceRestart = func() error { return nil }
	upgradeSourceProbeTimeout = 100 * time.Millisecond
	upgradeFetchSumsTimeout = 250 * time.Millisecond
	upgradeReadStallTimeout = 100 * time.Millisecond

	// Subcase 1: GitHub serves HTML sinkhole on binary CDN (e.g. Mainland China block/hijack) -> direct Agent probe picks CNB.
	t.Run("DirectProbeSelectsCNBWhenGithubBinaryUnreachable", func(t *testing.T) {
		tmp := t.TempDir()
		dest := filepath.Join(tmp, "justforward-agent")
		_ = os.WriteFile(dest, []byte("old-agent"), 0755)
		cnbELF := makeTestLinuxELF(arch, 0xC1)
		cnbSum := sha256.Sum256(cnbELF)
		sumsText := hex.EncodeToString(cnbSum[:]) + "  " + agentAsset + "\n"

		var sawScriptReq, cnbFullDownloads atomic.Int32
		ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".sh") {
				sawScriptReq.Add(1)
			}
			if strings.HasSuffix(r.URL.Path, "/SHA256SUMS") {
				_, _ = w.Write([]byte(sumsText))
				return
			}
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<html>blocked</html>"))
		}))
		defer ghSrv.Close()
		cnbSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".sh") {
				sawScriptReq.Add(1)
			}
			if strings.HasSuffix(r.URL.Path, "/SHA256SUMS") {
				_, _ = w.Write([]byte(sumsText))
				return
			}
			if r.Header.Get("Range") == "" {
				cnbFullDownloads.Add(1)
			}
			_, _ = w.Write(cnbELF)
		}))
		defer cnbSrv.Close()

		upgradeReleaseRepoURL, upgradeCnbRepoURL = ghSrv.URL, cnbSrv.URL
		upgradeBinaryDestPath, upgradeRuntimeDestPath, upgradeRealmDestPath = dest, "", ""
		if err := performSelfUpgrade(Config{}, &agentUpgrade{ReleaseVersion: "0.0.8"}); err != nil {
			t.Fatalf("expected CNB upgrade to succeed, got err=%v", err)
		}
		if sawScriptReq.Load() != 0 {
			t.Fatalf("agent self-upgrade must not download shell scripts, got %d requests", sawScriptReq.Load())
		}
		if cnbFullDownloads.Load() != 1 {
			t.Fatalf("expected exactly 1 full binary download from CNB, got %d", cnbFullDownloads.Load())
		}
		if got, _ := os.ReadFile(dest); !bytes.Equal(got, cnbELF) {
			t.Fatalf("swapped binary does not match CNB ELF")
		}
	})

	// Subcase 2: Overseas fast GitHub beats slower CNB -> direct Agent probe picks GitHub.
	t.Run("DirectProbeSelectsFasterGithub", func(t *testing.T) {
		tmp := t.TempDir()
		dest := filepath.Join(tmp, "justforward-agent")
		_ = os.WriteFile(dest, []byte("old-agent"), 0755)
		ghELF := makeTestLinuxELF(arch, 0xA1)
		ghSum := sha256.Sum256(ghELF)
		sumsText := hex.EncodeToString(ghSum[:]) + "  " + agentAsset + "\n"

		var ghFullDownloads, cnbFullDownloads atomic.Int32
		ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/SHA256SUMS") {
				_, _ = w.Write([]byte(sumsText))
				return
			}
			if r.Header.Get("Range") == "" {
				ghFullDownloads.Add(1)
			}
			_, _ = w.Write(ghELF)
		}))
		defer ghSrv.Close()
		cnbSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-time.After(150 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
			if strings.HasSuffix(r.URL.Path, "/SHA256SUMS") {
				_, _ = w.Write([]byte(sumsText))
				return
			}
			if r.Header.Get("Range") == "" {
				cnbFullDownloads.Add(1)
			}
			_, _ = w.Write(ghELF)
		}))
		defer cnbSrv.Close()

		upgradeReleaseRepoURL, upgradeCnbRepoURL = ghSrv.URL, cnbSrv.URL
		upgradeBinaryDestPath, upgradeRuntimeDestPath, upgradeRealmDestPath = dest, "", ""
		if err := performSelfUpgrade(Config{}, &agentUpgrade{ReleaseVersion: "0.0.8"}); err != nil {
			t.Fatalf("expected GitHub upgrade to succeed, got err=%v", err)
		}
		if ghFullDownloads.Load() != 1 || cnbFullDownloads.Load() != 0 {
			t.Fatalf("expected GitHub full download=1 and CNB=0, got gh=%d cnb=%d", ghFullDownloads.Load(), cnbFullDownloads.Load())
		}
	})

	// Subcase 3: Primary stalls mid-stream -> stall timeout falls back to CNB and promotes CNB for subsequent assets.
	t.Run("StallFallbackPromotesBackupSourceForSubsequentAssets", func(t *testing.T) {
		tmp := t.TempDir()
		dest := filepath.Join(tmp, "justforward-agent")
		rtDest := filepath.Join(tmp, "justforward-runtime")
		_ = os.WriteFile(dest, []byte("old-agent"), 0755)
		agentELF := makeTestLinuxELF(arch, 0xB1)
		rtELF := makeTestLinuxELF(arch, 0xB2)
		agentSum := sha256.Sum256(agentELF)
		rtSum := sha256.Sum256(rtELF)
		sumsText := hex.EncodeToString(agentSum[:]) + "  " + agentAsset + "\n" + hex.EncodeToString(rtSum[:]) + "  " + rtAsset + "\n"

		var ghAgentFull, ghRtFull, cnbAgentFull, cnbRtFull atomic.Int32
		ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/SHA256SUMS") {
				_, _ = w.Write([]byte(sumsText))
				return
			}
			if r.Header.Get("Range") != "" {
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(agentELF[:64])
				return
			}
			if strings.HasSuffix(r.URL.Path, "/"+rtAsset) {
				ghRtFull.Add(1)
				_, _ = w.Write(rtELF)
				return
			}
			ghAgentFull.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(agentELF[:16])
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
		}))
		defer ghSrv.Close()
		cnbSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Range") != "" || (strings.HasSuffix(r.URL.Path, "/SHA256SUMS") && cnbAgentFull.Load() == 0) {
				select {
				case <-time.After(45 * time.Millisecond):
				case <-r.Context().Done():
					return
				}
			}
			if strings.HasSuffix(r.URL.Path, "/SHA256SUMS") {
				_, _ = w.Write([]byte(sumsText))
				return
			}
			if strings.HasSuffix(r.URL.Path, "/"+rtAsset) {
				cnbRtFull.Add(1)
				_, _ = w.Write(rtELF)
				return
			}
			if r.Header.Get("Range") == "" {
				cnbAgentFull.Add(1)
			}
			_, _ = w.Write(agentELF)
		}))
		defer cnbSrv.Close()

		upgradeReleaseRepoURL, upgradeCnbRepoURL = ghSrv.URL, cnbSrv.URL
		upgradeBinaryDestPath, upgradeRuntimeDestPath, upgradeRealmDestPath = dest, rtDest, ""
		err := performSelfUpgrade(Config{}, &agentUpgrade{ReleaseVersion: "0.0.8"})
		if runtime.GOOS != "linux" {
			if err != nil {
				t.Fatalf("expected stall fallback upgrade to succeed, got err=%v", err)
			}
		} else if err != nil && !strings.Contains(err.Error(), "self-check failed for "+rtAsset) {
			t.Fatalf("unexpected upgrade error on linux: %v", err)
		}
		if ghAgentFull.Load() != 1 || cnbAgentFull.Load() != 1 {
			t.Fatalf("expected ghAgentFull=1 cnbAgentFull=1, got gh=%d cnb=%d", ghAgentFull.Load(), cnbAgentFull.Load())
		}
		if ghRtFull.Load() != 0 || cnbRtFull.Load() != 1 {
			t.Fatalf("expected promoted CNB to serve runtime without retrying GitHub, got ghRt=%d cnbRt=%d", ghRtFull.Load(), cnbRtFull.Load())
		}
	})

	// Subcase 4: Transient upgrade failure releases lock and triggers retry heartbeat wake.
	t.Run("FailureSchedulesRetryHeartbeatWake", func(t *testing.T) {
		failSrv := httptest.NewServer(http.NotFoundHandler())
		defer failSrv.Close()
		upgradeSourcePreferencePath = filepath.Join(t.TempDir(), "upgrade_source_preference.json")
		upgradeReleaseRepoURL, upgradeCnbRepoURL = failSrv.URL, failSrv.URL
		upgradeRetryBaseDelay = 40 * time.Millisecond
		clearSelfUpgradeRetryTimer()
		releaseSelfUpgradeLock()
		for {
			select {
			case <-heartbeatWakeCh:
			default:
				goto drained
			}
		}
	drained:
		selfUpgrade(Config{}, &agentUpgrade{TargetVersion: "9.9.8", ReleaseVersion: "9.9.8"})
		select {
		case <-heartbeatWakeCh:
		case <-time.After(2 * time.Second):
			t.Fatal("expected selfUpgrade failure to schedule a heartbeat retry wake")
		}
		if atomic.LoadInt32(&upgradeStarted) != 0 {
			t.Fatal("expected self-upgrade lock to be released after failure")
		}
	})

	// Subcase 5: First 3 consecutive upgrades using CNB establish streak; 4th skips probing; fallback resets count to 0.
	t.Run("StreakSkipsProbeOnFourthUntilFallbackResetsCount", func(t *testing.T) {
		tmp := t.TempDir()
		dest := filepath.Join(tmp, "justforward-agent")
		prefPath := filepath.Join(tmp, "upgrade_source_preference.json")
		_ = os.WriteFile(dest, []byte("old-agent"), 0755)
		elfBin := makeTestLinuxELF(arch, 0xD1)
		elfSum := sha256.Sum256(elfBin)
		sumsText := hex.EncodeToString(elfSum[:]) + "  " + agentAsset + "\n"

		var ghDelayMs, cnbDelayMs atomic.Int64
		var cnbFail atomic.Bool
		var ghTotalReqs, ghFullReqs, cnbRangeProbes, cnbFullReqs atomic.Int32

		ghSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ghTotalReqs.Add(1)
			if d := ghDelayMs.Load(); d > 0 {
				select {
				case <-time.After(time.Duration(d) * time.Millisecond):
				case <-r.Context().Done():
					return
				}
			}
			if strings.HasSuffix(r.URL.Path, "/SHA256SUMS") {
				_, _ = w.Write([]byte(sumsText))
				return
			}
			if r.Header.Get("Range") != "" {
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(elfBin[:64])
				return
			}
			ghFullReqs.Add(1)
			_, _ = w.Write(elfBin)
		}))
		defer ghSrv.Close()

		cnbSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if cnbFail.Load() {
				http.Error(w, "upstream down", http.StatusBadGateway)
				return
			}
			if d := cnbDelayMs.Load(); d > 0 {
				select {
				case <-time.After(time.Duration(d) * time.Millisecond):
				case <-r.Context().Done():
					return
				}
			}
			if strings.HasSuffix(r.URL.Path, "/SHA256SUMS") {
				_, _ = w.Write([]byte(sumsText))
				return
			}
			if r.Header.Get("Range") != "" {
				cnbRangeProbes.Add(1)
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(elfBin[:64])
				return
			}
			cnbFullReqs.Add(1)
			_, _ = w.Write(elfBin)
		}))
		defer cnbSrv.Close()

		upgradeReleaseRepoURL, upgradeCnbRepoURL = ghSrv.URL, cnbSrv.URL
		upgradeBinaryDestPath, upgradeRuntimeDestPath, upgradeRealmDestPath = dest, "", ""
		upgradeSourcePreferencePath = prefPath

		// Upgrades 1, 2, 3: CNB wins direct probe each time; streak increments 1 -> 2 -> 3.
		ghDelayMs.Store(50)
		for run := 1; run <= 3; run++ {
			beforeProbes := cnbRangeProbes.Load()
			if err := performSelfUpgrade(Config{}, &agentUpgrade{ReleaseVersion: fmt.Sprintf("0.0.%d", 10+run)}); err != nil {
				t.Fatalf("upgrade #%d failed: %v", run, err)
			}
			if cnbRangeProbes.Load() != beforeProbes+1 {
				t.Fatalf("upgrade #%d expected direct probe (Range request) on CNB, got delta=%d", run, cnbRangeProbes.Load()-beforeProbes)
			}
			pref := loadUpgradeSourcePreference()
			if pref.Source != "cnb" || pref.ConsecutiveCount != run {
				t.Fatalf("upgrade #%d expected pref={cnb %d}, got %+v", run, run, pref)
			}
		}

		// Upgrade 4: streak == 3 -> skips probing completely (even with GitHub instant 0ms delay!).
		ghDelayMs.Store(0)
		ghTotalReqs.Store(0)
		cnbRangeProbes.Store(0)
		cnbFullReqs.Store(0)
		if err := performSelfUpgrade(Config{}, &agentUpgrade{ReleaseVersion: "0.0.14"}); err != nil {
			t.Fatalf("upgrade #4 failed: %v", err)
		}
		if ghTotalReqs.Load() != 0 || cnbRangeProbes.Load() != 0 || cnbFullReqs.Load() != 1 {
			t.Fatalf("upgrade #4 should skip probing and download directly from CNB: ghTotal=%d cnbProbes=%d cnbFull=%d", ghTotalReqs.Load(), cnbRangeProbes.Load(), cnbFullReqs.Load())
		}
		if pref := loadUpgradeSourcePreference(); pref.Source != "cnb" || pref.ConsecutiveCount != 4 {
			t.Fatalf("upgrade #4 expected pref={cnb 4}, got %+v", pref)
		}

		// Upgrade 5: pinned CNB fails -> falls back to GitHub and resets streak counter to 0.
		cnbFail.Store(true)
		ghFullReqs.Store(0)
		if err := performSelfUpgrade(Config{}, &agentUpgrade{ReleaseVersion: "0.0.15"}); err != nil {
			t.Fatalf("upgrade #5 fallback failed: %v", err)
		}
		if ghFullReqs.Load() != 1 {
			t.Fatalf("upgrade #5 expected fallback download from GitHub, got ghFull=%d", ghFullReqs.Load())
		}
		if pref := loadUpgradeSourcePreference(); pref.Source != "" || pref.ConsecutiveCount != 0 {
			t.Fatalf("upgrade #5 fallback must reset persisted preference to empty/0, got %+v", pref)
		}

		// Upgrades 6 & 7: CNB healthy again -> probing resumes and restarts count 1 -> 2.
		cnbFail.Store(false)
		ghDelayMs.Store(50)
		cnbRangeProbes.Store(0)
		for step := 1; step <= 2; step++ {
			if err := performSelfUpgrade(Config{}, &agentUpgrade{ReleaseVersion: fmt.Sprintf("0.0.%d", 15+step)}); err != nil {
				t.Fatalf("post-fallback upgrade #%d failed: %v", step, err)
			}
			if cnbRangeProbes.Load() != int32(step) {
				t.Fatalf("post-fallback upgrade #%d expected probing to resume, got cnbProbes=%d", step, cnbRangeProbes.Load())
			}
			if pref := loadUpgradeSourcePreference(); pref.Source != "cnb" || pref.ConsecutiveCount != step {
				t.Fatalf("post-fallback upgrade #%d expected pref={cnb %d}, got %+v", step, step, pref)
			}
		}

		// Upgrade 8: before CNB reaches 3, GitHub becomes faster -> probed run switches streak to github=1 instead of pinning.
		ghDelayMs.Store(0)
		cnbDelayMs.Store(50)
		if err := performSelfUpgrade(Config{}, &agentUpgrade{ReleaseVersion: "0.0.18"}); err != nil {
			t.Fatalf("upgrade #8 source switch failed: %v", err)
		}
		if pref := loadUpgradeSourcePreference(); pref.Source != "github" || pref.ConsecutiveCount != 1 {
			t.Fatalf("upgrade #8 expected streak reset to {github 1}, got %+v", pref)
		}
	})
}
