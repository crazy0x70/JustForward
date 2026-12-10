package mws

import (
	"context"
	"errors"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"

	coredialer "github.com/go-gost/core/dialer"
	xlogger "github.com/go-gost/x/logger"
	xmd "github.com/go-gost/x/metadata"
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
	closed    atomic.Bool
	getConnFn func(context.Context) (net.Conn, error)
}

func (s *activeFakeMuxSession) GetConn() (net.Conn, error) { return nil, errors.New("unused") }
func (s *activeFakeMuxSession) GetConnContext(ctx context.Context) (net.Conn, error) {
	if s.getConnFn != nil {
		return s.getConnFn(ctx)
	}
	return nil, errors.New("unused")
}
func (s *activeFakeMuxSession) Accept() (net.Conn, error) { return nil, errors.New("unused") }
func (s *activeFakeMuxSession) Close() error              { s.closed.Store(true); return nil }
func (s *activeFakeMuxSession) IsClosed() bool            { return s.closed.Load() }
func (s *activeFakeMuxSession) NumStreams() int           { return 1 }

type countingNetDialer struct {
	dials atomic.Int32
}

func (d *countingNetDialer) Dial(ctx context.Context, network, addr string) (net.Conn, error) {
	d.dials.Add(1)
	return (netDialer{}).Dial(ctx, network, addr)
}

func TestRetiredDialerRejectsNewConnections(t *testing.T) {
	dialer := NewDialer().(*mwsDialer)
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

	d := NewDialer(coredialer.LoggerOption(xlogger.Nop())).(*mwsDialer)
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
	_ = cc.Close()
	if baseConn.closed.Load() {
		t.Fatal("shared live mux base conn was closed on concurrent Retire + Handshake")
	}
}

type retireRaceDialer struct {
	started chan struct{}
	release chan struct{}
	conn    *spyCloseConn
}

func (d *retireRaceDialer) Dial(ctx context.Context, network, addr string) (net.Conn, error) {
	close(d.started)
	<-d.release
	return d.conn, nil
}

func TestRetireDuringInFlightDialClosesFreshConn(t *testing.T) {
	raw, peer := net.Pipe()
	defer peer.Close()
	spy := &spyCloseConn{Conn: raw}

	d := NewDialer(coredialer.LoggerOption(xlogger.Nop())).(*mwsDialer)
	if err := d.Init(xmd.NewMetadata(nil)); err != nil {
		t.Fatal(err)
	}

	rd := &retireRaceDialer{
		started: make(chan struct{}),
		release: make(chan struct{}),
		conn:    spy,
	}
	errCh := make(chan error, 1)
	go func() {
		_, err := d.Dial(context.Background(), "10.0.0.9:443", coredialer.NetDialerDialOption(rd))
		errCh <- err
	}()

	<-rd.started
	d.Retire()
	close(rd.release)

	if err := <-errCh; !errors.Is(err, net.ErrClosed) {
		t.Fatalf("Dial error = %v, want net.ErrClosed", err)
	}
	if !spy.closed.Load() {
		t.Fatal("freshly dialed conn leaked when dialer retired during in-flight Dial")
	}
}

func TestRetireDuringInFlightHandshakeLeavesNoSession(t *testing.T) {
	addr := echoServer(t)
	d := NewDialer(coredialer.LoggerOption(xlogger.Nop())).(*mwsDialer)
	if err := d.Init(xmd.NewMetadata(nil)); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	conn, err := d.Dial(ctx, addr, coredialer.NetDialerDialOption(netDialer{}))
	if err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		cc, err := d.Handshake(ctx, conn, coredialer.AddrHandshakeOption(addr))
		if cc != nil {
			cc.Close()
		}
		done <- err
	}()
	d.Retire()

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Handshake hung during concurrent Retire")
	}

	d.sessionMutex.Lock()
	remaining := len(d.sessions)
	d.sessionMutex.Unlock()
	if remaining != 0 {
		t.Fatalf("retired dialer retained %d cached sessions, want 0", remaining)
	}
}

func TestHostnameSessionReuseAndGracefulRetire(t *testing.T) {
	addr := echoServer(t)
	const host = "exit.example:443"
	d := NewDialer(coredialer.LoggerOption(xlogger.Nop())).(*mwsDialer)
	if err := d.Init(xmd.NewMetadata(nil)); err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	cd := &countingNetDialer{}
	ctx := context.Background()

	c1, err := d.Dial(ctx, addr, coredialer.HostDialOption(host), coredialer.NetDialerDialOption(cd))
	if err != nil {
		t.Fatalf("Dial 1: %v", err)
	}
	s1, err := d.Handshake(ctx, c1, coredialer.AddrHandshakeOption(host))
	if err != nil {
		t.Fatalf("Handshake 1: %v", err)
	}
	defer s1.Close()

	c2, err := d.Dial(ctx, addr, coredialer.HostDialOption(host), coredialer.NetDialerDialOption(cd))
	if err != nil {
		t.Fatalf("Dial 2: %v", err)
	}
	s2, err := d.Handshake(ctx, c2, coredialer.AddrHandshakeOption(host))
	if err != nil {
		t.Fatalf("Handshake 2: %v", err)
	}
	defer s2.Close()

	if got := cd.dials.Load(); got != 1 {
		t.Fatalf("TCP dial count = %d, want 1 (session must be reused by hostname key)", got)
	}
	d.sessionMutex.Lock()
	sessionCount := len(d.sessions)
	d.sessionMutex.Unlock()
	if sessionCount != 1 {
		t.Fatalf("cached sessions = %d, want 1 (no stranded IP placeholder)", sessionCount)
	}

	d.Retire()
	time.Sleep(30 * time.Millisecond)

	const payload = "graceful-drain-over-hostname"
	if _, err := s1.Write([]byte(payload)); err != nil {
		t.Fatalf("Write on active stream after Retire failed: %v", err)
	}
	buf := make([]byte, len(payload))
	if _, err := io.ReadFull(s1, buf); err != nil {
		t.Fatalf("Read on active stream after Retire failed: %v", err)
	}
	if string(buf) != payload {
		t.Fatalf("echo = %q, want %q", string(buf), payload)
	}
}

func TestCanceledHandshakeDoesNotDropHealthySession(t *testing.T) {
	addr := echoServer(t)
	d := NewDialer(coredialer.LoggerOption(xlogger.Nop())).(*mwsDialer)
	if err := d.Init(xmd.NewMetadata(nil)); err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	ctx := context.Background()
	c1, err := d.Dial(ctx, addr, coredialer.NetDialerDialOption(netDialer{}))
	if err != nil {
		t.Fatalf("Dial 1: %v", err)
	}
	s1, err := d.Handshake(ctx, c1, coredialer.AddrHandshakeOption(addr))
	if err != nil {
		t.Fatalf("Handshake 1: %v", err)
	}
	defer s1.Close()

	c2, err := d.Dial(ctx, addr, coredialer.NetDialerDialOption(netDialer{}))
	if err != nil {
		t.Fatalf("Dial 2: %v", err)
	}
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := d.Handshake(canceledCtx, c2, coredialer.AddrHandshakeOption(addr)); !errors.Is(err, context.Canceled) {
		t.Fatalf("Handshake(canceled) err = %v, want context.Canceled", err)
	}
	_ = c2.Close()

	d.sessionMutex.Lock()
	remaining := len(d.sessions)
	d.sessionMutex.Unlock()
	if remaining != 1 {
		t.Fatalf("cached sessions after pre-canceled Handshake = %d, want 1", remaining)
	}

	const msg = "peer-still-alive"
	if _, err := s1.Write([]byte(msg)); err != nil {
		t.Fatalf("Write on s1 failed: %v", err)
	}
	buf := make([]byte, len(msg))
	if _, err := io.ReadFull(s1, buf); err != nil {
		t.Fatalf("Read on s1 failed: %v", err)
	}
	if string(buf) != msg {
		t.Fatalf("echo = %q, want %q", string(buf), msg)
	}

	raw, peer := net.Pipe()
	defer raw.Close()
	defer peer.Close()
	baseConn := &spyCloseConn{Conn: raw}
	fakeMux := &activeFakeMuxSession{
		getConnFn: func(context.Context) (net.Conn, error) {
			return nil, context.Canceled
		},
	}
	d2 := NewDialer(coredialer.LoggerOption(xlogger.Nop())).(*mwsDialer)
	const key = "mid-cancel.example:443"
	d2.sessions[key] = &muxSession{conn: baseConn, session: fakeMux}
	shared, err := d2.Dial(ctx, "127.0.0.1:443", coredialer.HostDialOption(key))
	if err != nil {
		t.Fatalf("Dial(fake): %v", err)
	}
	if _, err := d2.Handshake(ctx, shared, coredialer.AddrHandshakeOption(key)); !errors.Is(err, context.Canceled) {
		t.Fatalf("Handshake(mid-cancel) err = %v, want context.Canceled", err)
	}
	if fakeMux.closed.Load() || baseConn.closed.Load() {
		t.Fatal("mid-call context.Canceled tore down healthy shared mux session")
	}
	d2.sessionMutex.Lock()
	stillPresent := d2.sessions[key] != nil
	d2.sessionMutex.Unlock()
	if !stillPresent {
		t.Fatal("mid-call context.Canceled deleted healthy session from cache")
	}
}

// cancelOnSecondWriteConn allows the WebSocket HTTP Upgrade request (write #1)
// to complete so initSession installs the wrapped ws_util.Conn session into
// d.sessions, then cancels ctx and blocks the smux cmdSYN write (write #2)
// until closed so Handshake deterministically fails with context.Canceled on
// the builder path.
type cancelOnSecondWriteConn struct {
	net.Conn
	cancel context.CancelFunc
	writes atomic.Int32
	closed chan struct{}
	closeOnce atomic.Bool
}

func (c *cancelOnSecondWriteConn) Write(p []byte) (int, error) {
	if c.writes.Add(1) == 2 {
		c.cancel()
		<-c.closed
		return 0, net.ErrClosed
	}
	return c.Conn.Write(p)
}

func (c *cancelOnSecondWriteConn) Close() error {
	if c.closeOnce.CompareAndSwap(false, true) {
		close(c.closed)
	}
	return c.Conn.Close()
}

type wrapDialer struct {
	wrap func(net.Conn) net.Conn
}

func (w wrapDialer) Dial(ctx context.Context, network, addr string) (net.Conn, error) {
	c, err := (netDialer{}).Dial(ctx, network, addr)
	if err != nil {
		return nil, err
	}
	if w.wrap != nil {
		return w.wrap(c), nil
	}
	return c, nil
}

func TestBuilderCanceledDropsCachedSession(t *testing.T) {
	addr := echoServer(t)
	d := NewDialer(coredialer.LoggerOption(xlogger.Nop())).(*mwsDialer)
	if err := d.Init(xmd.NewMetadata(nil)); err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	raw, err := d.Dial(ctx, addr, coredialer.NetDialerDialOption(wrapDialer{
		wrap: func(c net.Conn) net.Conn {
			return &cancelOnSecondWriteConn{Conn: c, cancel: cancel, closed: make(chan struct{})}
		},
	}))
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	if _, err := d.Handshake(ctx, raw, coredialer.AddrHandshakeOption(addr)); !errors.Is(err, context.Canceled) {
		t.Fatalf("Handshake(builder canceled) err = %v, want context.Canceled", err)
	}
	// Simulate chain/route.go unconditionally closing raw TCP conn on Handshake error.
	_ = raw.Close()

	d.sessionMutex.Lock()
	remaining := len(d.sessions)
	d.sessionMutex.Unlock()
	if remaining != 0 {
		t.Fatalf("broken mws session remained cached after builder cancel: len=%d, want 0", remaining)
	}

	// Next caller must establish a fresh healthy session and complete echo.
	cNext, err := d.Dial(context.Background(), addr, coredialer.NetDialerDialOption(netDialer{}))
	if err != nil {
		t.Fatalf("Dial next: %v", err)
	}
	sNext, err := d.Handshake(context.Background(), cNext, coredialer.AddrHandshakeOption(addr))
	if err != nil {
		t.Fatalf("Handshake next: %v", err)
	}
	defer sNext.Close()

	const want = "recovered-mws-after-builder-cancel"
	if _, err := sNext.Write([]byte(want)); err != nil {
		t.Fatalf("Write next: %v", err)
	}
	buf := make([]byte, len(want))
	if _, err := io.ReadFull(sNext, buf); err != nil {
		t.Fatalf("Read next: %v", err)
	}
	if string(buf) != want {
		t.Fatalf("echo = %q, want %q", string(buf), want)
	}
}

func TestWaiterCanceledWhileBlockedOnBuilderDoesNotPublishSession(t *testing.T) {
	addr := echoServer(t)
	d := NewDialer(coredialer.LoggerOption(xlogger.Nop())).(*mwsDialer)
	if err := d.Init(xmd.NewMetadata(nil)); err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	b, err := d.builderFor(addr)
	if err != nil {
		t.Fatalf("builderFor: %v", err)
	}
	b.mu.Lock()

	raw, err := (netDialer{}).Dial(context.Background(), "tcp", addr)
	if err != nil {
		d.releaseBuilder(addr, b)
		t.Fatalf("dial: %v", err)
	}
	spy := &spyCloseConn{Conn: raw}
	d.sessionMutex.Lock()
	d.sessions[addr] = &muxSession{conn: spy}
	d.sessionMutex.Unlock()

	waitCtx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		_, err := d.Handshake(waitCtx, spy, coredialer.AddrHandshakeOption(addr))
		errCh <- err
	}()

	deadline := time.Now().Add(2 * time.Second)
	for {
		d.sessionMutex.Lock()
		refs := b.refs
		d.sessionMutex.Unlock()
		if refs >= 2 {
			break
		}
		if time.Now().After(deadline) {
			cancel()
			d.releaseBuilder(addr, b)
			t.Fatal("timed out waiting for waiter to block on builder lock")
		}
		time.Sleep(time.Millisecond)
	}

	cancel()
	d.releaseBuilder(addr, b)

	if err := <-errCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiter Handshake err = %v, want context.Canceled", err)
	}
	if !spy.closed.Load() {
		t.Fatal("waiter baseConn was not closed after canceling while blocked on builder")
	}
	d.sessionMutex.Lock()
	remaining := len(d.sessions)
	d.sessionMutex.Unlock()
	if remaining != 0 {
		t.Fatalf("canceled waiter published %d session(s), want 0", remaining)
	}
}
