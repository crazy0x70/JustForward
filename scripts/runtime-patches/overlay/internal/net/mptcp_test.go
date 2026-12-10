package net

import (
	"context"
	"testing"
)

func TestListenConfig_MPTCPDefaultOffAndOptIn(t *testing.T) {
	t.Run("default off", func(t *testing.T) {
		lc := &ListenConfig{}
		cfg := lc.effectiveListenConfig()
		if cfg.MultipathTCP() {
			t.Fatalf("expected default ListenConfig MultipathTCP()=false, got true")
		}
		// Even if embedded net.ListenConfig had MultipathTCP toggled, explicit
		// MPTCP=false keeps CVE-2026-98432 default-off protection intact.
		lc.ListenConfig.SetMultipathTCP(true)
		cfg = lc.effectiveListenConfig()
		if cfg.MultipathTCP() {
			t.Fatalf("expected ListenConfig{MPTCP:false} effective MultipathTCP()=false, got true")
		}
	})

	t.Run("opt-in enabled", func(t *testing.T) {
		lc := &ListenConfig{MPTCP: true}
		cfg := lc.effectiveListenConfig()
		if !cfg.MultipathTCP() {
			t.Fatalf("expected ListenConfig{MPTCP:true} effective MultipathTCP()=true, got false")
		}
		ln, err := lc.Listen(context.Background(), "tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("Listen with MPTCP=true failed: %v", err)
		}
		_ = ln.Close()
	})
}
