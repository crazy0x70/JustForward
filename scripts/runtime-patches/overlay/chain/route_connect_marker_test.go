package chain_test

import (
	"context"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"

	corechain "github.com/go-gost/core/chain"
	corelogger "github.com/go-gost/core/logger"
	xchain "github.com/go-gost/x/chain"
	"github.com/go-gost/x/config"
	chainparser "github.com/go-gost/x/config/parsing/chain"
	serviceparser "github.com/go-gost/x/config/parsing/service"
	_ "github.com/go-gost/x/connector/relay"
	_ "github.com/go-gost/x/dialer/tcp"
	_ "github.com/go-gost/x/handler/relay"
	_ "github.com/go-gost/x/listener/tcp"
	xlogger "github.com/go-gost/x/logger"
	"github.com/go-gost/x/registry"
)

func TestPlainTCPFailoverMarksNodeOnRelayConnectFailure(t *testing.T) {
	corelogger.SetDefault(xlogger.Nop())

	echo, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		for {
			c, e := echo.Accept()
			if e != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	// Broken plain TCP primary accepts TCP (SYN-ACK) and closes immediately
	// during Transport.Connect (relay handshake).
	brokenPrimary, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer brokenPrimary.Close()
	var primaryAccepts atomic.Int32
	go func() {
		for {
			c, e := brokenPrimary.Accept()
			if e != nil {
				return
			}
			primaryAccepts.Add(1)
			_ = c.Close()
		}
	}()

	backupRelay, err := serviceparser.ParseService(&config.ServiceConfig{
		Name:     "healthy-backup-relay",
		Addr:     "127.0.0.1:0",
		Listener: &config.ListenerConfig{Type: "tcp"},
		Handler:  &config.HandlerConfig{Type: "relay", Metadata: map[string]any{"nodelay": true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	backupDone := make(chan struct{})
	go func() { defer close(backupDone); _ = backupRelay.Serve() }()
	defer func() { _ = backupRelay.Close(); <-backupDone }()

	const chainName = "plain-tcp-failover-chain"
	parsedChain, err := chainparser.ParseChain(&config.ChainConfig{
		Name: chainName,
		Hops: []*config.HopConfig{{
			Name: "exits",
			Selector: &config.SelectorConfig{
				Strategy:    "fifo",
				MaxFails:    1,
				FailTimeout: 100 * time.Millisecond,
			},
			Nodes: []*config.NodeConfig{
				{
					Name:      "primary-broken-relay",
					Addr:      brokenPrimary.Addr().String(),
					Connector: &config.ConnectorConfig{Type: "relay", Metadata: map[string]any{"nodelay": true}},
					Dialer:    &config.DialerConfig{Type: "tcp"},
				},
				{
					Name:      "backup-healthy-relay",
					Addr:      backupRelay.Addr().String(),
					Connector: &config.ConnectorConfig{Type: "relay", Metadata: map[string]any{"nodelay": true}},
					Dialer:    &config.DialerConfig{Type: "tcp"},
				},
			},
		}},
	}, xlogger.Nop())
	if err != nil {
		t.Fatal(err)
	}
	if err := registry.ReplaceChain(chainName, parsedChain); err != nil {
		t.Fatal(err)
	}
	defer registry.ChainRegistry().Unregister(chainName)

	router := xchain.NewRouter(
		corechain.ChainRouterOption(parsedChain),
		corechain.RetriesRouterOption(1),
		corechain.TimeoutRouterOption(2*time.Second),
		corechain.LoggerRouterOption(xlogger.Nop()),
	).WithRequiredChain()

	for i := 0; i < 6; i++ {
		if i == 2 {
			// Wait past FailTimeout to verify passive recovery keeps primary excluded.
			time.Sleep(150 * time.Millisecond)
		}
		conn, dialErr := router.Dial(context.Background(), "tcp", echo.Addr().String())
		if dialErr != nil {
			t.Fatalf("dial #%d failed: %v", i, dialErr)
		}
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		if _, err := conn.Write([]byte("ping")); err != nil {
			_ = conn.Close()
			t.Fatalf("write #%d failed: %v", i, err)
		}
		var reply [4]byte
		if _, err := io.ReadFull(conn, reply[:]); err != nil || string(reply[:]) != "ping" {
			_ = conn.Close()
			t.Fatalf("read #%d got %q err=%v", i, string(reply[:]), err)
		}
		_ = conn.Close()
	}

	if got := primaryAccepts.Load(); got != 1 {
		t.Fatalf("broken plain-tcp primary accepted %d connections across 6 dials, want 1", got)
	}
}

func TestMultiHopPlainTCPRelayConnectFailureMarksBrokenFirstHop(t *testing.T) {
	corelogger.SetDefault(xlogger.Nop())

	echo, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		for {
			c, e := echo.Accept()
			if e != nil {
				return
			}
			go func(conn net.Conn) { defer conn.Close(); _, _ = io.Copy(conn, conn) }(c)
		}
	}()

	brokenMid, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer brokenMid.Close()
	var brokenMidAccepts atomic.Int32
	go func() {
		for {
			c, e := brokenMid.Accept()
			if e != nil {
				return
			}
			brokenMidAccepts.Add(1)
			_ = c.Close()
		}
	}()

	healthyMid, err := serviceparser.ParseService(&config.ServiceConfig{
		Name:     "healthy-mid-relay",
		Addr:     "127.0.0.1:0",
		Listener: &config.ListenerConfig{Type: "tcp"},
		Handler:  &config.HandlerConfig{Type: "relay", Metadata: map[string]any{"nodelay": true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	midDone := make(chan struct{})
	go func() { defer close(midDone); _ = healthyMid.Serve() }()
	defer func() { _ = healthyMid.Close(); <-midDone }()

	exitRelay, err := serviceparser.ParseService(&config.ServiceConfig{
		Name:     "healthy-exit-relay",
		Addr:     "127.0.0.1:0",
		Listener: &config.ListenerConfig{Type: "tcp"},
		Handler:  &config.HandlerConfig{Type: "relay", Metadata: map[string]any{"nodelay": true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	exitDone := make(chan struct{})
	go func() { defer close(exitDone); _ = exitRelay.Serve() }()
	defer func() { _ = exitRelay.Close(); <-exitDone }()

	const chainName = "multihop-plain-tcp-failover"
	parsedChain, err := chainparser.ParseChain(&config.ChainConfig{
		Name: chainName,
		Hops: []*config.HopConfig{
			{
				Name: "mid-hop",
				Selector: &config.SelectorConfig{
					Strategy:    "fifo",
					MaxFails:    1,
					FailTimeout: 5 * time.Second,
				},
				Nodes: []*config.NodeConfig{
					{
						Name:      "mid-broken",
						Addr:      brokenMid.Addr().String(),
						Connector: &config.ConnectorConfig{Type: "relay", Metadata: map[string]any{"nodelay": true}},
						Dialer:    &config.DialerConfig{Type: "tcp"},
					},
					{
						Name:      "mid-healthy",
						Addr:      healthyMid.Addr().String(),
						Connector: &config.ConnectorConfig{Type: "relay", Metadata: map[string]any{"nodelay": true}},
						Dialer:    &config.DialerConfig{Type: "tcp"},
					},
				},
			},
			{
				Name: "exit-hop",
				Nodes: []*config.NodeConfig{{
					Name:      "exit",
					Addr:      exitRelay.Addr().String(),
					Connector: &config.ConnectorConfig{Type: "relay", Metadata: map[string]any{"nodelay": true}},
					Dialer:    &config.DialerConfig{Type: "tcp"},
				}},
			},
		},
	}, xlogger.Nop())
	if err != nil {
		t.Fatal(err)
	}
	if closer, ok := parsedChain.(io.Closer); ok {
		defer closer.Close()
	}

	router := xchain.NewRouter(
		corechain.ChainRouterOption(parsedChain),
		corechain.RetriesRouterOption(1),
		corechain.TimeoutRouterOption(2*time.Second),
		corechain.LoggerRouterOption(xlogger.Nop()),
	).WithRequiredChain()

	for i := 0; i < 4; i++ {
		conn, dialErr := router.Dial(context.Background(), "tcp", echo.Addr().String())
		if dialErr != nil {
			t.Fatalf("multihop dial #%d failed: %v", i, dialErr)
		}
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		_, _ = conn.Write([]byte("ok"))
		var reply [2]byte
		if _, err := io.ReadFull(conn, reply[:]); err != nil || string(reply[:]) != "ok" {
			_ = conn.Close()
			t.Fatalf("multihop read #%d got %q err=%v", i, string(reply[:]), err)
		}
		_ = conn.Close()
	}

	if got := brokenMidAccepts.Load(); got != 1 {
		t.Fatalf("broken mid relay accepted %d connections across 4 dials, want 1", got)
	}
}

