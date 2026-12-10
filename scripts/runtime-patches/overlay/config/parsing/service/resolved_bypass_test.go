package service

import (
	"context"
	"errors"
	"net"
	"testing"
	"time"

	"github.com/go-gost/core/chain"
	"github.com/go-gost/core/dialer"
	corelogger "github.com/go-gost/core/logger"
	"github.com/go-gost/core/resolver"
	xbypass "github.com/go-gost/x/bypass"
	xchain "github.com/go-gost/x/chain"
	tcp_dialer "github.com/go-gost/x/dialer/tcp"
	xhop "github.com/go-gost/x/hop"
	ictx "github.com/go-gost/x/internal/ctx"
	net_dialer "github.com/go-gost/x/internal/net/dialer"
	"github.com/go-gost/x/internal/net/udp"
	xlogger "github.com/go-gost/x/logger"
	"github.com/stretchr/testify/require"
)

type udpDomainAddr string

func (addr udpDomainAddr) Network() string { return "udp" }
func (addr udpDomainAddr) String() string  { return string(addr) }

type loopbackUDPResolver struct{ t *testing.T }

func (r loopbackUDPResolver) Resolve(ctx context.Context, network, host string, _ ...resolver.Option) ([]net.IP, error) {
	r.t.Helper()
	bp, _ := ictx.DialBypassFromContext(ctx)
	require.Nil(r.t, bp, "the service resolver must not inherit the destination bypass")
	require.Equal(r.t, "ip", network)
	return []net.IP{net.IPv4(127, 0, 0, 1)}, nil
}

func TestResolvedBypassUDPRelay(t *testing.T) {
	ctx := context.Background()
	receiver, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	require.NoError(t, err)
	defer receiver.Close()
	sender, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	require.NoError(t, err)
	defer sender.Close()
	_, port, err := net.SplitHostPort(receiver.LocalAddr().String())
	require.NoError(t, err)
	dst := udpDomainAddr(net.JoinHostPort("relay.test", port))
	router := xchain.NewRouter(
		chain.ResolverRouterOption(loopbackUDPResolver{t: t}),
		chain.LoggerRouterOption(xlogger.Nop()),
	)
	defer router.Close()
	bp := xbypass.NewBypass(xbypass.NetworkOption("udp"), xbypass.MatchersOption([]string{"127.0.0.0/8"}))
	defer bp.(interface{ Close() error }).Close()
	resolvedRouter := &resolvedBypassRouter{Router: router, bypass: bp, service: "test"}

	checked := udp.ResolvePacketConn(ctx, sender, resolvedRouter, nil)
	n, err := checked.WriteTo([]byte("denied"), dst)
	require.NoError(t, err)
	require.Zero(t, n)

	unchecked := udp.ResolvePacketConn(ctx, sender, router, nil)
	n, err = unchecked.WriteTo([]byte("allowed"), dst)
	require.NoError(t, err)
	require.Equal(t, len("allowed"), n)

	require.NoError(t, receiver.SetReadDeadline(time.Now().Add(time.Second)))
	buf := make([]byte, 32)
	n, _, err = receiver.ReadFromUDP(buf)
	require.NoError(t, err)
	require.Equal(t, "allowed", string(buf[:n]))
}

func TestResolvedBypassUDPDomainWhitelist(t *testing.T) {
	ctx := context.Background()
	receiver, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	require.NoError(t, err)
	defer receiver.Close()
	sender, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	require.NoError(t, err)
	defer sender.Close()
	_, port, err := net.SplitHostPort(receiver.LocalAddr().String())
	require.NoError(t, err)

	router := xchain.NewRouter(
		chain.ResolverRouterOption(loopbackUDPResolver{t: t}),
		chain.LoggerRouterOption(xlogger.Nop()),
	)
	defer router.Close()

	bp := xbypass.NewBypass(
		xbypass.WhitelistOption(true),
		xbypass.MatchersOption([]string{"relay.test"}),
	)
	defer bp.(interface{ Close() error }).Close()
	resolvedRouter := &resolvedBypassRouter{Router: router, bypass: bp, service: "test"}

	checked := udp.ResolvePacketConn(ctx, sender, resolvedRouter, nil)

	// Non-whitelisted domain resolving to loopback must be dropped.
	n, err := checked.WriteTo([]byte("blocked"), udpDomainAddr(net.JoinHostPort("blocked.test", port)))
	require.NoError(t, err)
	require.Zero(t, n)

	// Whitelisted domain resolving to loopback must succeed.
	n, err = checked.WriteTo([]byte("ok-wl"), udpDomainAddr(net.JoinHostPort("relay.test", port)))
	require.NoError(t, err)
	require.Equal(t, len("ok-wl"), n)

	require.NoError(t, receiver.SetReadDeadline(time.Now().Add(time.Second)))
	buf := make([]byte, 32)
	n, _, err = receiver.ReadFromUDP(buf)
	require.NoError(t, err)
	require.Equal(t, "ok-wl", string(buf[:n]))
}

func TestResolvedBypassTCPDomainWhitelist(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	_, port, err := net.SplitHostPort(ln.Addr().String())
	require.NoError(t, err)

	router := xchain.NewRouter(
		chain.ResolverRouterOption(loopbackUDPResolver{t: t}),
		chain.LoggerRouterOption(xlogger.Nop()),
	)
	defer router.Close()

	bp := xbypass.NewBypass(
		xbypass.WhitelistOption(true),
		xbypass.MatchersOption([]string{"allowed.test"}),
	)
	defer bp.(interface{ Close() error }).Close()
	resolvedRouter := &resolvedBypassRouter{Router: router, bypass: bp, service: "test"}

	conn, err := resolvedRouter.Dial(context.Background(), "tcp", net.JoinHostPort("allowed.test", port))
	require.NoError(t, err, "whitelisted domain must succeed even after router resolves it to an IP")
	require.NoError(t, conn.Close())

	conn, err = resolvedRouter.Dial(context.Background(), "tcp", net.JoinHostPort("blocked.test", port))
	if conn != nil {
		_ = conn.Close()
	}
	require.Error(t, err)
	require.True(t, errors.Is(err, net_dialer.ErrDialDenied), "err = %v, want ErrDialDenied", err)
}

func TestResolvedBypassChainHopNotBlockedByDestinationBypass(t *testing.T) {
	corelogger.SetDefault(xlogger.Nop())
	hopLn, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer hopLn.Close()
	accepted := make(chan struct{}, 1)
	go func() {
		for {
			c, err := hopLn.Accept()
			if err != nil {
				return
			}
			select {
			case accepted <- struct{}{}:
			default:
			}
			_ = c.Close()
		}
	}()

	d := tcp_dialer.NewDialer(dialer.LoggerOption(xlogger.Nop()))
	require.NoError(t, d.Init(nil))
	tr := xchain.NewTransport(d, nil, chain.AddrTransportOption(hopLn.Addr().String()))
	node := chain.NewNode("private-hop", hopLn.Addr().String(), chain.TransportNodeOption(tr))
	hp := xhop.NewHop(xhop.NodeOption(node), xhop.LoggerOption(xlogger.Nop()))
	ch := xchain.NewChain("private-chain", xchain.LoggerChainOption(xlogger.Nop()))
	ch.AddHop(hp)
	defer ch.Close()

	router := xchain.NewRouter(
		chain.ChainRouterOption(ch),
		chain.LoggerRouterOption(xlogger.Nop()),
	)
	defer router.Close()

	// Destination bypass denies all loopback IPs (127.0.0.0/8), which includes the proxy hop IP.
	bp := xbypass.NewBypass(xbypass.MatchersOption([]string{"127.0.0.0/8"}))
	defer bp.(interface{ Close() error }).Close()
	resolvedRouter := &resolvedBypassRouter{Router: router, bypass: bp, service: "test"}

	conn, err := resolvedRouter.Dial(context.Background(), "tcp", "198.51.100.10:443")
	require.NoError(t, err, "private-IP proxy chain hop must not be rejected by service destination bypass")
	require.NoError(t, conn.Close())

	select {
	case <-accepted:
	case <-time.After(time.Second):
		t.Fatal("proxy chain hop did not receive connection")
	}
}
