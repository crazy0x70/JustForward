package dialer

import (
	"context"
	"net"
	"testing"

	ictx "github.com/go-gost/x/internal/ctx"
	xlogger "github.com/go-gost/x/logger"
)

func TestDialer_MPTCPDefaultOffAndOptIn(t *testing.T) {
	t.Run("default off", func(t *testing.T) {
		d := &Dialer{Log: xlogger.Nop()}
		netd := d.newNetDialer(context.Background(), "tcp", "127.0.0.1:80", "", nil, false, xlogger.Nop())
		if netd.MultipathTCP() {
			t.Fatalf("expected default net.Dialer.MultipathTCP()=false, got true")
		}
	})

	t.Run("opt-in via struct field", func(t *testing.T) {
		d := &Dialer{MPTCP: true, Log: xlogger.Nop()}
		netd := d.newNetDialer(context.Background(), "tcp", "127.0.0.1:80", "", nil, false, xlogger.Nop())
		if !netd.MultipathTCP() {
			t.Fatalf("expected Dialer{MPTCP:true} MultipathTCP()=true, got false")
		}
	})

	t.Run("opt-in via context", func(t *testing.T) {
		d := &Dialer{Log: xlogger.Nop()}
		ctx := ictx.ContextWithMPTCP(context.Background(), true)
		netd := d.newNetDialer(ctx, "tcp", "127.0.0.1:80", "", nil, false, xlogger.Nop())
		if !netd.MultipathTCP() {
			t.Fatalf("expected ContextWithMPTCP(true) MultipathTCP()=true, got false")
		}
	})

	t.Run("explicit false context stays off", func(t *testing.T) {
		d := &Dialer{Log: xlogger.Nop()}
		ctx := ictx.ContextWithMPTCP(context.Background(), false)
		netd := d.newNetDialer(ctx, "tcp", "127.0.0.1:80", "", nil, false, xlogger.Nop())
		if netd.MultipathTCP() {
			t.Fatalf("expected ContextWithMPTCP(false) MultipathTCP()=false, got true")
		}
	})

	t.Run("loopback dial succeeds with opt-in MPTCP", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("net.Listen: %v", err)
		}
		defer ln.Close()
		go func() {
			c, err := ln.Accept()
			if err == nil {
				_ = c.Close()
			}
		}()

		d := &Dialer{Log: xlogger.Nop()}
		ctx := ictx.ContextWithMPTCP(context.Background(), true)
		conn, err := d.Dial(ctx, "tcp", ln.Addr().String())
		if err != nil {
			t.Fatalf("Dial with MPTCP opt-in failed: %v", err)
		}
		_ = conn.Close()
	})
}
