package socks

import (
	"bytes"
	"fmt"
	"math"
	"net"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/go-gost/gosocks5"
)

type writeCountingConn struct {
	net.Conn
	maxChunk int
	writes   atomic.Int64
	mu       sync.Mutex
	buf      bytes.Buffer
}

func (c *writeCountingConn) Read(b []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buf.Read(b)
}

func (c *writeCountingConn) Write(b []byte) (int, error) {
	c.writes.Add(1)
	if c.maxChunk > 0 && len(b) > c.maxChunk {
		b = b[:c.maxChunk]
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buf.Write(b)
}

func (c *writeCountingConn) Close() error { return nil }

func Test_udpTunConn_SingleWritePerDatagram(t *testing.T) {
	cases := []struct {
		name    string
		addr    net.Addr
		payload []byte
	}{
		{
			name:    "ipv4 small",
			addr:    &net.UDPAddr{IP: net.ParseIP("1.1.1.1"), Port: 53},
			payload: []byte("hello-socks-udp"),
		},
		{
			name:    "ipv6 medium",
			addr:    &net.UDPAddr{IP: net.ParseIP("2001:db8::1"), Port: 51820},
			payload: bytes.Repeat([]byte{0xcd}, 1420),
		},
		{
			name:    "domain target",
			addr:    &domainAddr{network: "udp", host: "dns.google", port: 53},
			payload: []byte("query"),
		},
		{
			name:    "max uint16 payload",
			addr:    &net.UDPAddr{IP: net.ParseIP("10.0.0.1"), Port: 9999},
			payload: bytes.Repeat([]byte{0x3c}, math.MaxUint16),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := &writeCountingConn{}
			tun := UDPTunServerConn(raw)

			n, err := tun.WriteTo(tc.payload, tc.addr)
			if err != nil {
				t.Fatalf("WriteTo: %v", err)
			}
			if n != len(tc.payload) {
				t.Fatalf("WriteTo n = %d, want %d", n, len(tc.payload))
			}
			if got := raw.writes.Load(); got != 1 {
				t.Fatalf("underlying Write count = %d, want 1", got)
			}

			gotBuf := make([]byte, len(tc.payload)+16)
			rn, raddr, err := UDPTunServerConn(raw).ReadFrom(gotBuf)
			if err != nil {
				t.Fatalf("ReadFrom: %v", err)
			}
			if !bytes.Equal(gotBuf[:rn], tc.payload) {
				t.Fatalf("round-trip payload mismatch (len %d vs %d)", rn, len(tc.payload))
			}
			if raddr.String() != tc.addr.String() {
				t.Fatalf("round-trip addr = %q, want %q", raddr.String(), tc.addr.String())
			}
		})
	}
}

func Test_udpTunConn_ShortWriteLoopsToCompletion(t *testing.T) {
	raw := &writeCountingConn{maxChunk: 5}
	tun := UDPTunClientPacketConn(raw)

	addr := &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 5353}
	payload := bytes.Repeat([]byte("chunked!"), 8)
	n, err := tun.WriteTo(payload, addr)
	if err != nil {
		t.Fatalf("WriteTo: %v", err)
	}
	if n != len(payload) {
		t.Fatalf("WriteTo n = %d, want %d", n, len(payload))
	}
	if raw.writes.Load() <= 1 {
		t.Fatalf("expected multiple chunked writes, got %d", raw.writes.Load())
	}

	gotBuf := make([]byte, 256)
	rn, raddr, err := UDPTunServerConn(raw).ReadFrom(gotBuf)
	if err != nil {
		t.Fatalf("ReadFrom: %v", err)
	}
	if !bytes.Equal(gotBuf[:rn], payload) || raddr.String() != addr.String() {
		t.Fatalf("decoded (%q, %s), want (%q, %s)", gotBuf[:rn], raddr, payload, addr)
	}
}

func Test_udpTunConn_RejectsOversizedPayload(t *testing.T) {
	raw := &writeCountingConn{}
	tun := UDPTunClientPacketConn(raw)
	addr := &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 53}

	if _, err := tun.WriteTo(make([]byte, math.MaxUint16+1), addr); err == nil {
		t.Fatal("expected error for payload > math.MaxUint16")
	}
	if raw.writes.Load() != 0 {
		t.Fatalf("oversized datagram issued %d writes, want 0", raw.writes.Load())
	}
}

func Test_udpTunConn_ConcurrentSingleWriteRaceSafety(t *testing.T) {
	const writers = 8
	const perWriter = 40
	raw := &writeCountingConn{}
	tun := UDPTunClientPacketConn(raw)

	var wg sync.WaitGroup
	for w := 1; w <= writers; w++ {
		wg.Add(1)
		go func(id byte) {
			defer wg.Done()
			addr := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 21000 + int(id)}
			payload := bytes.Repeat([]byte{id}, 1280)
			for range perWriter {
				if _, err := tun.WriteTo(payload, addr); err != nil {
					t.Errorf("writer %d WriteTo: %v", id, err)
					return
				}
			}
		}(byte(w))
	}
	wg.Wait()

	wantWrites := int64(writers * perWriter)
	if got := raw.writes.Load(); got != wantWrites {
		t.Fatalf("total underlying Writes = %d, want %d (1 per datagram)", got, wantWrites)
	}

	stream := bytes.NewReader(raw.buf.Bytes())
	for i := range int(wantWrites) {
		socksAddr := gosocks5.Addr{}
		dgram := gosocks5.UDPDatagram{Header: &gosocks5.UDPHeader{Addr: &socksAddr}}
		if _, err := dgram.ReadFrom(stream); err != nil {
			t.Fatalf("frame %d decode failed: %v", i, err)
		}
		id, ok := payloadID(dgram.Data)
		if !ok {
			t.Fatalf("frame %d payload corrupted", i)
		}
		wantAddr := fmt.Sprintf("127.0.0.1:%d", 21000+int(id))
		if socksAddr.String() != wantAddr {
			t.Fatalf("frame %d addr = %s, want %s", i, socksAddr.String(), wantAddr)
		}
	}
}
