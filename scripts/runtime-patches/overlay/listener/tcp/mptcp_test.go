package tcp

import (
	"testing"

	"github.com/go-gost/core/listener"
	xlogger "github.com/go-gost/x/logger"
	xmd "github.com/go-gost/x/metadata"
)

func TestTCPListener_MPTCPDefaultOffAndOptIn(t *testing.T) {
	t.Run("default off", func(t *testing.T) {
		ln := NewListener(
			listener.AddrOption("127.0.0.1:0"),
			listener.LoggerOption(xlogger.Nop()),
		).(*tcpListener)
		if err := ln.Init(nil); err != nil {
			t.Fatalf("Init(nil): %v", err)
		}
		defer ln.Close()

		if ln.md.mptcp {
			t.Fatalf("expected default md.mptcp=false, got true")
		}
		cfg := ln.listenConfig()
		if cfg.MultipathTCP() {
			t.Fatalf("expected default listenConfig().MultipathTCP()=false, got true")
		}
	})

	t.Run("explicit false", func(t *testing.T) {
		ln := NewListener(
			listener.AddrOption("127.0.0.1:0"),
			listener.LoggerOption(xlogger.Nop()),
		).(*tcpListener)
		if err := ln.Init(xmd.NewMetadata(map[string]any{"mptcp": false})); err != nil {
			t.Fatalf("Init(mptcp=false): %v", err)
		}
		defer ln.Close()

		cfg := ln.listenConfig()
		if cfg.MultipathTCP() {
			t.Fatalf("expected listenConfig().MultipathTCP()=false, got true")
		}
	})

	t.Run("opt-in true", func(t *testing.T) {
		ln := NewListener(
			listener.AddrOption("127.0.0.1:0"),
			listener.LoggerOption(xlogger.Nop()),
		).(*tcpListener)
		if err := ln.Init(xmd.NewMetadata(map[string]any{"mptcp": true})); err != nil {
			t.Fatalf("Init(mptcp=true): %v", err)
		}
		defer ln.Close()

		if !ln.md.mptcp {
			t.Fatalf("expected md.mptcp=true, got false")
		}
		cfg := ln.listenConfig()
		if !cfg.MultipathTCP() {
			t.Fatalf("expected opt-in listenConfig().MultipathTCP()=true, got false")
		}
	})
}
