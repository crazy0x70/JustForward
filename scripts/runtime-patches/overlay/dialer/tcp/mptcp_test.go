package tcp

import (
	"context"
	"net"
	"testing"

	"github.com/go-gost/core/dialer"
	ictx "github.com/go-gost/x/internal/ctx"
	xlogger "github.com/go-gost/x/logger"
	xmd "github.com/go-gost/x/metadata"
)

type captureNetDialer struct {
	gotMPTCP bool
}

func (c *captureNetDialer) Dial(ctx context.Context, network, addr string) (net.Conn, error) {
	c.gotMPTCP = ictx.MPTCPFromContext(ctx)
	a, b := net.Pipe()
	_ = b.Close()
	return a, nil
}

func TestTCPDialer_MPTCPMetadataPropagation(t *testing.T) {
	t.Run("default off", func(t *testing.T) {
		d := NewDialer(dialer.LoggerOption(xlogger.Nop()))
		if err := d.Init(nil); err != nil {
			t.Fatalf("Init(nil): %v", err)
		}
		capDialer := &captureNetDialer{}
		conn, err := d.Dial(context.Background(), "127.0.0.1:80", dialer.NetDialerDialOption(capDialer))
		if err != nil {
			t.Fatalf("Dial: %v", err)
		}
		_ = conn.Close()
		if capDialer.gotMPTCP {
			t.Fatalf("expected default tcp dialer MPTCP context=false, got true")
		}
	})

	t.Run("opt-in true", func(t *testing.T) {
		d := NewDialer(dialer.LoggerOption(xlogger.Nop()))
		if err := d.Init(xmd.NewMetadata(map[string]any{"mptcp": true})); err != nil {
			t.Fatalf("Init(mptcp=true): %v", err)
		}
		capDialer := &captureNetDialer{}
		conn, err := d.Dial(context.Background(), "127.0.0.1:80", dialer.NetDialerDialOption(capDialer))
		if err != nil {
			t.Fatalf("Dial: %v", err)
		}
		_ = conn.Close()
		if !capDialer.gotMPTCP {
			t.Fatalf("expected opt-in tcp dialer MPTCP context=true, got false")
		}
	})

	t.Run("inner non-mptcp dialer overrides outer mptcp context", func(t *testing.T) {
		d := NewDialer(dialer.LoggerOption(xlogger.Nop()))
		if err := d.Init(nil); err != nil {
			t.Fatalf("Init(nil): %v", err)
		}
		capDialer := &captureNetDialer{}
		outerCtx := ictx.ContextWithMPTCP(context.Background(), true)
		conn, err := d.Dial(outerCtx, "127.0.0.1:80", dialer.NetDialerDialOption(capDialer))
		if err != nil {
			t.Fatalf("Dial: %v", err)
		}
		_ = conn.Close()
		if capDialer.gotMPTCP {
			t.Fatalf("expected inner default tcp dialer to override outer MPTCP=true to false, got true")
		}
	})
}
