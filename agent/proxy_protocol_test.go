package main

import (
	"bytes"
	"net"
	"testing"
	"time"
)

func TestDetectHTTPProtocolRequiresRequestLine(t *testing.T) {
	for _, sample := range []string{
		"GET /",
		"GET / HTTP/1.1",
		"GET / HTTP/1.1\n",
		"GET / HTTP/3.0\r\n",
		"GET\t/\tHTTP/1.1\r\n",
		"GET /\x00 HTTP/1.1\r\n",
		"GET example.com HTTP/1.1\r\n",
	} {
		if detectHTTPProtocol([]byte(sample)) {
			t.Fatalf("unexpected HTTP detection for %q", sample)
		}
	}
	for _, sample := range []string{
		"GET / HTTP/1.1\r\nHost: example.com\r\n",
		"OPTIONS * HTTP/1.0\r\n",
		"CONNECT example.com:443 HTTP/1.1\r\n",
		"GET https://example.com/ HTTP/1.1\r\n",
	} {
		if !detectHTTPProtocol([]byte(sample)) {
			t.Fatalf("expected HTTP detection for %q", sample)
		}
	}
}

func TestDetectTLSProtocolRequiresHandshakeShape(t *testing.T) {
	if detectTLSProtocol([]byte{0x16, 0x03, 0x03, 0x00, 0x10}) {
		t.Fatal("expected short tls record to be rejected")
	}
	if !detectTLSProtocol([]byte{0x16, 0x03, 0x03, 0x00, 0x48, 0x01, 0x00, 0x00, 0x44}) {
		t.Fatal("expected shaped tls record to be detected")
	}
}

func TestDetectSocksProtocolRequiresFullGreeting(t *testing.T) {
	if detectSocksProtocol([]byte{0x05, 0x02, 0x00}) {
		t.Fatal("expected incomplete socks greeting to be rejected")
	}
	if !detectSocksProtocol([]byte{0x05, 0x01, 0x00}) {
		t.Fatal("expected one-method socks greeting to be detected")
	}
	if !detectSocksProtocol([]byte{0x05, 0x02, 0x00, 0x02}) {
		t.Fatal("expected socks greeting to be detected")
	}
	if detectSocksProtocol([]byte{0x05, 0x02, 0x00, 0x02, 0x91, 0x7c, 0x36, 0xa4}) {
		t.Fatal("encrypted payload sharing a socks prefix must be rejected")
	}
}

func TestProtocolGuardRequiresSocksServerConfirmation(t *testing.T) {
	inspection := newProtocolGuardInspection(protocolPolicy{BlockSocks: true})
	if proto, blocked := inspection.inspectClient([]byte{0x05, 0x02}); blocked || proto != "" {
		t.Fatalf("fragmented greeting prefix blocked proto=%q", proto)
	}
	if proto, blocked := inspection.inspectClient([]byte{0x00, 0x02}); blocked || proto != "" {
		t.Fatalf("client greeting must remain a candidate proto=%q", proto)
	}
	if proto, blocked := inspection.inspectServer([]byte{0x05, 0x00}); !blocked || proto != "socks" {
		t.Fatalf("matching server response not blocked proto=%q blocked=%v", proto, blocked)
	}
}

func TestProtocolGuardDoesNotBlockSS2022CollisionPrefix(t *testing.T) {
	inspection := newProtocolGuardInspection(protocolPolicy{BlockSocks: true})
	if proto, blocked := inspection.inspectClient([]byte{0x05, 0x02, 0x00, 0x02}); blocked || proto != "" {
		t.Fatalf("collision prefix blocked before confirmation proto=%q", proto)
	}
	if proto, blocked := inspection.inspectClient([]byte{0x91, 0x7c, 0x36, 0xa4, 0xe8, 0x19}); blocked || proto != "" {
		t.Fatalf("continued encrypted payload blocked proto=%q", proto)
	}
	if proto, blocked := inspection.inspectServer([]byte{0x05, 0x00}); blocked || proto != "" {
		t.Fatalf("cleared collision candidate was revived proto=%q", proto)
	}
}

func TestConsumeProxyProtocolV1(t *testing.T) {
	info, remaining, ok, err := consumeProxyProtocolV1([]byte("PROXY TCP4 203.0.113.9 10.0.0.5 45123 443\r\nGET / HTTP/1.1\r\n"))
	if err != nil {
		t.Fatalf("consumeProxyProtocolV1 error: %v", err)
	}
	if !ok {
		t.Fatal("expected proxy protocol header")
	}
	if got := string(remaining); got != "GET / HTTP/1.1\r\n" {
		t.Fatalf("remaining payload = %q", got)
	}
	if info.SourceIP != "203.0.113.9" || info.SourcePort != 45123 || info.DestIP != "10.0.0.5" || info.DestPort != 443 {
		t.Fatalf("unexpected proxy info: %+v", info)
	}
}

func TestConsumeProxyProtocolV1WithoutHeader(t *testing.T) {
	input := []byte("GET / HTTP/1.1\r\n")
	_, remaining, ok, err := consumeProxyProtocolV1(input)
	if err != nil {
		t.Fatalf("consumeProxyProtocolV1 error: %v", err)
	}
	if ok {
		t.Fatal("did not expect proxy protocol header")
	}
	if string(remaining) != string(input) {
		t.Fatalf("remaining payload = %q", string(remaining))
	}
}

func TestBuildProxyProtocolV1UsesParsedSource(t *testing.T) {
	header := buildProxyProtocolV1(
		proxyProtocolInfo{SourceIP: "198.51.100.7", SourcePort: 51443, DestIP: "10.0.0.5", DestPort: 8443},
		&net.TCPAddr{IP: net.ParseIP("192.0.2.10"), Port: 40000},
		nil,
		&net.TCPAddr{IP: net.ParseIP("10.0.0.5"), Port: 8443},
	)
	want := "PROXY TCP4 198.51.100.7 10.0.0.5 51443 8443\r\n"
	if header != want {
		t.Fatalf("header = %q, want %q", header, want)
	}
}

func TestBuildProxyProtocolV1FallsBackToClientAddr(t *testing.T) {
	header := buildProxyProtocolV1(
		proxyProtocolInfo{},
		&net.TCPAddr{IP: net.ParseIP("192.0.2.10"), Port: 40000},
		nil,
		&net.TCPAddr{IP: net.ParseIP("10.0.0.5"), Port: 8443},
	)
	want := "PROXY TCP4 192.0.2.10 10.0.0.5 40000 8443\r\n"
	if header != want {
		t.Fatalf("header = %q, want %q", header, want)
	}
}

func TestBuildAndConsumeProxyProtocolV2(t *testing.T) {
	header := buildProxyProtocol(2,
		proxyProtocolInfo{SourceIP: "198.51.100.7", SourcePort: 51443, DestIP: "10.0.0.5", DestPort: 8443},
		&net.TCPAddr{IP: net.ParseIP("192.0.2.10"), Port: 40000},
		nil,
		&net.TCPAddr{IP: net.ParseIP("10.0.0.5"), Port: 8443},
	)
	payload := append(header, []byte("payload")...)
	info, remaining, ok, err := consumeProxyProtocol(payload)
	if err != nil {
		t.Fatalf("consumeProxyProtocol v2 error: %v", err)
	}
	if !ok {
		t.Fatal("expected proxy protocol v2 header")
	}
	if string(remaining) != "payload" {
		t.Fatalf("remaining payload = %q", string(remaining))
	}
	if info.SourceIP != "198.51.100.7" || info.SourcePort != 51443 || info.DestIP != "10.0.0.5" || info.DestPort != 8443 {
		t.Fatalf("unexpected proxy info: %+v", info)
	}
}

func TestProtocolGuardProxyProtocolEndToEnd(t *testing.T) {
	tests := []struct {
		name           string
		version        int
		receive        bool
		send           bool
		incoming       proxyProtocolInfo
		expectedSource string
		expectHeader   bool
	}{
		{name: "plain input generates v1", version: 1, send: true, expectedSource: "127.0.0.1", expectHeader: true},
		{name: "v1 source is preserved", version: 1, receive: true, send: true, incoming: proxyProtocolInfo{SourceIP: "198.51.100.71", SourcePort: 45123, DestIP: "127.0.0.1", DestPort: 443}, expectedSource: "198.51.100.71", expectHeader: true},
		{name: "v2 source is preserved", version: 2, receive: true, send: true, incoming: proxyProtocolInfo{SourceIP: "203.0.113.82", SourcePort: 45124, DestIP: "127.0.0.1", DestPort: 8443}, expectedSource: "203.0.113.82", expectHeader: true},
		{name: "receive without send strips header", version: 1, receive: true, incoming: proxyProtocolInfo{SourceIP: "192.0.2.93", SourcePort: 45125, DestIP: "127.0.0.1", DestPort: 9443}},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			targetLn, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatalf("target listen: %v", err)
			}
			defer targetLn.Close()
			targetAddr := targetLn.Addr().(*net.TCPAddr)

			guardLn, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatalf("guard listen: %v", err)
			}
			guardAddr := guardLn.Addr().(*net.TCPAddr)
			server := &protocolGuardServer{
				rule: guardRule{
					RuleID:               991,
					ListenPort:           guardAddr.Port,
					TargetIP:             targetAddr.IP.String(),
					TargetPort:           targetAddr.Port,
					Protocol:             "tcp",
					ProxyProtocolReceive: tc.receive,
					ProxyProtocolSend:    tc.send,
					ProxyProtocolVersion: tc.version,
				},
				tcpLn: guardLn,
				done:  make(chan struct{}),
			}
			go server.serveTCP(Config{})
			defer server.close()

			client, err := net.DialTimeout("tcp", guardAddr.String(), 2*time.Second)
			if err != nil {
				t.Fatalf("dial guard: %v", err)
			}
			defer client.Close()
			payload := []byte("guard-proxy-payload")
			input := append([]byte(nil), payload...)
			if tc.receive {
				input = append(buildProxyProtocol(tc.version, tc.incoming, nil, nil, nil), payload...)
			}
			if _, err := client.Write(input); err != nil {
				t.Fatalf("write guard input: %v", err)
			}

			if tcpLn, ok := targetLn.(*net.TCPListener); ok {
				_ = tcpLn.SetDeadline(time.Now().Add(3 * time.Second))
			}
			target, err := targetLn.Accept()
			if err != nil {
				t.Fatalf("accept target: %v", err)
			}
			defer target.Close()
			_ = target.SetReadDeadline(time.Now().Add(3 * time.Second))
			received := make([]byte, 0, 256)
			buf := make([]byte, 256)
			for !bytes.Contains(received, payload) {
				n, readErr := target.Read(buf)
				if n > 0 {
					received = append(received, buf[:n]...)
				}
				if readErr != nil {
					t.Fatalf("read target: %v", readErr)
				}
			}

			info, remaining, ok, err := consumeProxyProtocol(received)
			if err != nil {
				t.Fatalf("parse target proxy header: %v", err)
			}
			if tc.expectHeader {
				if !ok {
					t.Fatalf("expected proxy header, got %q", received)
				}
				if info.SourceIP != tc.expectedSource {
					t.Fatalf("source IP = %q, want %q", info.SourceIP, tc.expectedSource)
				}
				if !bytes.Equal(remaining, payload) {
					t.Fatalf("remaining payload = %q", remaining)
				}
			} else {
				if ok {
					t.Fatalf("did not expect proxy header: %+v", info)
				}
				if !bytes.Equal(remaining, payload) {
					t.Fatalf("plain payload = %q", remaining)
				}
			}
		})
	}
}
func TestNormalizeNetworkTargetHost(t *testing.T) {
	cases := map[string]string{
		"2402:4e00:c05::1":             "2402:4e00:c05::1",
		"[2402:4e00:c05::1]":           "2402:4e00:c05::1",
		"[2402:4e00:c05::1]:444":       "2402:4e00:c05::1",
		"tcp://[2402:4e00:c05::1]:444": "2402:4e00:c05::1",
		"ipv6.example.com:1888":        "ipv6.example.com",
	}
	for input, want := range cases {
		if got := normalizeNetworkTargetHost(input); got != want {
			t.Fatalf("normalizeNetworkTargetHost(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestProtocolGuardProxyProtocolMixedFamilyAndUnknownFallback(t *testing.T) {
	v1Mixed := buildProxyProtocolV1(
		proxyProtocolInfo{SourceIP: "2001:db8::99", SourcePort: 51443},
		nil,
		nil,
		&net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 38001},
	)
	wantV1 := "PROXY TCP6 2001:db8::99 ::ffff:127.0.0.1 51443 38001\r\n"
	if v1Mixed != wantV1 {
		t.Fatalf("v1Mixed = %q, want %q", v1Mixed, wantV1)
	}
	parsedV1, _, ok, err := consumeProxyProtocol([]byte(v1Mixed))
	if err != nil || !ok || parsedV1.SourceIP != "2001:db8::99" {
		t.Fatalf("consumeProxyProtocol(v1Mixed) = %+v, ok=%v, err=%v", parsedV1, ok, err)
	}

	v2Mixed := buildProxyProtocol(2,
		proxyProtocolInfo{SourceIP: "2001:db8::99", SourcePort: 51443},
		nil,
		nil,
		&net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 38001},
	)
	parsedV2, _, ok, err := consumeProxyProtocol(v2Mixed)
	if err != nil || !ok || parsedV2.SourceIP != "2001:db8::99" || parsedV2.SourcePort != 51443 {
		t.Fatalf("consumeProxyProtocol(v2Mixed) = %+v, ok=%v, err=%v", parsedV2, ok, err)
	}

	for _, version := range []int{1, 2} {
		targetLn, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("target listen: %v", err)
		}
		defer targetLn.Close()
		targetAddr := targetLn.Addr().(*net.TCPAddr)

		guardLn, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("guard listen: %v", err)
		}
		guardAddr := guardLn.Addr().(*net.TCPAddr)
		server := &protocolGuardServer{
			rule: guardRule{
				RuleID:               992,
				ListenPort:           guardAddr.Port,
				TargetIP:             targetAddr.IP.String(),
				TargetPort:           targetAddr.Port,
				Protocol:             "tcp",
				ProxyProtocolReceive: true,
				ProxyProtocolSend:    true,
				ProxyProtocolVersion: version,
			},
			tcpLn: guardLn,
			done:  make(chan struct{}),
		}
		go server.serveTCP(Config{})
		defer server.close()

		client, err := net.DialTimeout("tcp", guardAddr.String(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial guard: %v", err)
		}
		defer client.Close()
		payload := []byte("after-unknown-header")
		var unknownHeader []byte
		if version == 2 {
			unknownHeader = buildProxyProtocolV2Local()
		} else {
			unknownHeader = []byte("PROXY UNKNOWN\r\n")
		}
		if _, err := client.Write(append(unknownHeader, payload...)); err != nil {
			t.Fatalf("write client: %v", err)
		}
		if tcpConn, ok := client.(*net.TCPConn); ok {
			_ = tcpConn.CloseWrite()
		}

		_ = targetLn.(*net.TCPListener).SetDeadline(time.Now().Add(2 * time.Second))
		target, err := targetLn.Accept()
		if err != nil {
			t.Fatalf("accept target v%d: %v", version, err)
		}
		defer target.Close()
		_ = target.SetReadDeadline(time.Now().Add(2 * time.Second))
		received := make([]byte, 0, 128)
		buf := make([]byte, 128)
		for !bytes.Contains(received, payload) {
			n, readErr := target.Read(buf)
			if n > 0 {
				received = append(received, buf[:n]...)
			}
			if readErr != nil {
				t.Fatalf("read target v%d: %v (got %q)", version, readErr, received)
			}
		}
		info, remaining, ok, err := consumeProxyProtocol(received)
		if err != nil || !ok {
			t.Fatalf("parse target header v%d: ok=%v err=%v raw=%q", version, ok, err, received)
		}
		if info.SourceIP != "127.0.0.1" {
			t.Fatalf("v%d UNKNOWN fallback sourceIP = %q, want 127.0.0.1", version, info.SourceIP)
		}
		if !bytes.Equal(remaining, payload) {
			t.Fatalf("v%d remaining = %q, want %q", version, remaining, payload)
		}
	}
}

func TestProtocolGuardProxyProtocolBlocksPostHeaderProtocolsAndPreservesIPv6(t *testing.T) {
	tlsHello := []byte{0x16, 0x03, 0x03, 0x00, 0x48, 0x01, 0x00, 0x00, 0x44}
	tlsHello = append(tlsHello, make([]byte, 0x48-4)...)
	httpReq := []byte("GET / HTTP/1.1\r\nHost: example.com\r\n\r\n")

	for _, version := range []int{1, 2} {
		// 1. Single-write [PROXY][HTTP] and [PROXY][TLS] are blocked BEFORE dialing backend.
		for _, blockedPayload := range [][]byte{httpReq, tlsHello} {
			targetLn, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatalf("target listen: %v", err)
			}
			targetAddr := targetLn.Addr().(*net.TCPAddr)

			guardLn, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				targetLn.Close()
				t.Fatalf("guard listen: %v", err)
			}
			guardAddr := guardLn.Addr().(*net.TCPAddr)
			server := &protocolGuardServer{
				rule: guardRule{
					RuleID:               993,
					ListenPort:           guardAddr.Port,
					TargetIP:             targetAddr.IP.String(),
					TargetPort:           targetAddr.Port,
					Protocol:             "tcp",
					Policy:               protocolPolicy{BlockHTTP: true, BlockTLS: true, BlockSocks: true},
					ProxyProtocolReceive: true,
					ProxyProtocolSend:    true,
					ProxyProtocolVersion: version,
				},
				tcpLn: guardLn,
				done:  make(chan struct{}),
			}
			go server.serveTCP(Config{})

			client, err := net.DialTimeout("tcp", guardAddr.String(), 2*time.Second)
			if err != nil {
				server.close()
				targetLn.Close()
				t.Fatalf("dial guard: %v", err)
			}
			header := buildProxyProtocol(version, proxyProtocolInfo{
				SourceIP: "2001:db8::88", SourcePort: 54321, DestIP: "2001:db8::1", DestPort: 443,
			}, nil, nil, nil)
			if _, err := client.Write(append(header, blockedPayload...)); err != nil {
				client.Close()
				server.close()
				targetLn.Close()
				t.Fatalf("write blocked payload: %v", err)
			}
			_ = client.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
			var tmp [16]byte
			if n, err := client.Read(tmp[:]); err == nil || n != 0 {
				client.Close()
				server.close()
				targetLn.Close()
				t.Fatalf("expected guard to close blocked connection v%d, read n=%d err=%v", version, n, err)
			}
			_ = targetLn.(*net.TCPListener).SetDeadline(time.Now().Add(100 * time.Millisecond))
			if accepted, acceptErr := targetLn.Accept(); acceptErr == nil {
				accepted.Close()
				client.Close()
				server.close()
				targetLn.Close()
				t.Fatalf("expected backend never to be dialed when first packet after PROXY is blocked (v%d)", version)
			}
			client.Close()
			server.close()
			targetLn.Close()
		}

		// 2. Split-write [PROXY] then [SOCKS5 greeting] blocks server confirmation; benign [PROXY IPv6][SSH] passes with IPv6 preserved.
		targetLn, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("target listen: %v", err)
		}
		defer targetLn.Close()
		targetAddr := targetLn.Addr().(*net.TCPAddr)

		guardLn, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("guard listen: %v", err)
		}
		guardAddr := guardLn.Addr().(*net.TCPAddr)
		server := &protocolGuardServer{
			rule: guardRule{
				RuleID:               994,
				ListenPort:           guardAddr.Port,
				TargetIP:             targetAddr.IP.String(),
				TargetPort:           targetAddr.Port,
				Protocol:             "tcp",
				Policy:               protocolPolicy{BlockHTTP: true, BlockTLS: true, BlockSocks: true},
				ProxyProtocolReceive: true,
				ProxyProtocolSend:    true,
				ProxyProtocolVersion: version,
			},
			tcpLn: guardLn,
			done:  make(chan struct{}),
		}
		go server.serveTCP(Config{})
		defer server.close()

		// 2a. SOCKS5 split write blocked upon server confirmation
		socksClient, err := net.DialTimeout("tcp", guardAddr.String(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial guard socks: %v", err)
		}
		header := buildProxyProtocol(version, proxyProtocolInfo{
			SourceIP: "2001:db8::77", SourcePort: 50001, DestIP: "2001:db8::1", DestPort: 1080,
		}, nil, nil, nil)
		if _, err := socksClient.Write(header); err != nil {
			socksClient.Close()
			t.Fatalf("write socks header: %v", err)
		}
		_ = targetLn.(*net.TCPListener).SetDeadline(time.Now().Add(2 * time.Second))
		socksTarget, err := targetLn.Accept()
		if err != nil {
			socksClient.Close()
			t.Fatalf("accept socks target: %v", err)
		}
		if _, err := socksClient.Write([]byte{0x05, 0x01, 0x00}); err != nil {
			socksTarget.Close()
			socksClient.Close()
			t.Fatalf("write socks greeting: %v", err)
		}
		_ = socksTarget.SetReadDeadline(time.Now().Add(2 * time.Second))
		targetBuf := make([]byte, 256)
		readBytes := make([]byte, 0, 128)
		for !bytes.HasSuffix(readBytes, []byte{0x05, 0x01, 0x00}) {
			n, rErr := socksTarget.Read(targetBuf)
			if n > 0 {
				readBytes = append(readBytes, targetBuf[:n]...)
			}
			if rErr != nil {
				socksTarget.Close()
				socksClient.Close()
				t.Fatalf("read socks target: %v", rErr)
			}
		}
		// Backend replies with SOCKS5 server choice; guard must block before forwarding to client.
		_, _ = socksTarget.Write([]byte{0x05, 0x00})
		_ = socksClient.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		var reply [8]byte
		if n, rErr := socksClient.Read(reply[:]); rErr == nil || n != 0 {
			socksTarget.Close()
			socksClient.Close()
			t.Fatalf("expected SOCKS5 server reply to be blocked v%d, got n=%d err=%v", version, n, rErr)
		}
		socksTarget.Close()
		socksClient.Close()

		// 2b. Allowed SSH banner with IPv6 inbound PROXY preserves 2001:db8::77 to IPv4 backend
		sshClient, err := net.DialTimeout("tcp", guardAddr.String(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial guard ssh: %v", err)
		}
		sshPayload := []byte("SSH-2.0-OpenSSH_9.6\r\n")
		if _, err := sshClient.Write(append(header, sshPayload...)); err != nil {
			sshClient.Close()
			t.Fatalf("write ssh payload: %v", err)
		}
		_ = targetLn.(*net.TCPListener).SetDeadline(time.Now().Add(2 * time.Second))
		sshTarget, err := targetLn.Accept()
		if err != nil {
			sshClient.Close()
			t.Fatalf("accept ssh target: %v", err)
		}
		_ = sshTarget.SetReadDeadline(time.Now().Add(2 * time.Second))
		sshReceived := make([]byte, 0, 256)
		for !bytes.Contains(sshReceived, sshPayload) {
			n, rErr := sshTarget.Read(targetBuf)
			if n > 0 {
				sshReceived = append(sshReceived, targetBuf[:n]...)
			}
			if rErr != nil {
				sshTarget.Close()
				sshClient.Close()
				t.Fatalf("read ssh target: %v", rErr)
			}
		}
		parsedSSH, remSSH, ok, err := consumeProxyProtocol(sshReceived)
		if err != nil || !ok || parsedSSH.SourceIP != "2001:db8::77" || !bytes.Equal(remSSH, sshPayload) {
			sshTarget.Close()
			sshClient.Close()
			t.Fatalf("unexpected SSH forwarded result v%d: info=%+v ok=%v err=%v rem=%q", version, parsedSSH, ok, err, remSSH)
		}
		sshTarget.Close()
		sshClient.Close()
	}
}
