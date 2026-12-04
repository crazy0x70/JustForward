package mtcp

import (
	"context"
	"errors"
	"net"
	"sync/atomic"
	"testing"

	coredialer "github.com/go-gost/core/dialer"
)

type spyCloseConn struct {
	net.Conn
	closed atomic.Bool
}

func (c *spyCloseConn) Close() error {
	c.closed.Store(true)
	return c.Conn.Close()
}

type activeFakeMuxSession struct {
	closed atomic.Bool
}

func (s *activeFakeMuxSession) GetConn() (net.Conn, error) { return nil, errors.New("unused") }
func (s *activeFakeMuxSession) Accept() (net.Conn, error)  { return nil, errors.New("unused") }
func (s *activeFakeMuxSession) Close() error               { s.closed.Store(true); return nil }
func (s *activeFakeMuxSession) IsClosed() bool             { return s.closed.Load() }
func (s *activeFakeMuxSession) NumStreams() int            { return 1 }

func TestRetiredDialerRejectsNewConnections(t *testing.T) {
	dialer := NewDialer().(*mtcpDialer)
	dialer.Retire()

	if _, err := dialer.Dial(context.Background(), "127.0.0.1:1"); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("Dial error = %v, want net.ErrClosed", err)
	}
}

func TestSessionCloseReleasesPreHandshakeConnection(t *testing.T) {
	conn, peer := net.Pipe()
	defer peer.Close()
	session := &muxSession{conn: conn}

	if err := session.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if !session.IsClosed() {
		t.Fatal("pre-handshake session still reports open after Close")
	}
}

func TestRetireBetweenDialAndHandshakePreservesLiveSharedMuxConn(t *testing.T) {
	raw, peer := net.Pipe()
	defer raw.Close()
	defer peer.Close()
	baseConn := &spyCloseConn{Conn: raw}
	fakeMux := &activeFakeMuxSession{}
	defer fakeMux.Close()

	d := NewDialer().(*mtcpDialer)
	const addr = "127.0.0.1:443"
	d.sessions[addr] = &muxSession{conn: baseConn, session: fakeMux}

	cc, err := d.Dial(context.Background(), addr)
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	d.Retire()

	if _, err := d.Handshake(context.Background(), cc, coredialer.AddrHandshakeOption(addr)); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("Handshake error = %v, want net.ErrClosed", err)
	}
	// Simulate chain/route.go unconditionally calling cc.Close() on Handshake error.
	_ = cc.Close()
	if baseConn.closed.Load() {
		t.Fatal("shared live mux base conn was closed on concurrent Retire + Handshake")
	}
}
