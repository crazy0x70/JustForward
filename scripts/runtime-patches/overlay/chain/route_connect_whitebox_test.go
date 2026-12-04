package chain

import (
	"context"
	"errors"
	"net"
	"testing"

	corechain "github.com/go-gost/core/chain"
	"github.com/go-gost/core/connector"
)

func TestRouteDialConnectFailurePreservesAndIncrementsMarkers(t *testing.T) {
	parentChain := NewChain("parent-chain")
	parentChain.Marker().Mark()

	failConn := &testConnector{
		connectFn: func(_ context.Context, conn net.Conn, _, _ string, _ ...connector.ConnectOption) (net.Conn, error) {
			if conn != nil {
				_ = conn.Close()
			}
			return nil, errors.New("relay auth failed")
		},
	}
	node := corechain.NewNode("n1", "127.0.0.1:8080",
		corechain.TransportNodeOption(NewTransport(&testDialer{}, failConn)),
	)
	// Pre-mark node (count=1); a failing Transport.Connect must NOT reset it to 0.
	node.Marker().Mark()

	rt := NewRoute(ChainRouteOption(parentChain))
	rt.addNode(node)
	if _, err := rt.Dial(context.Background(), "tcp", "127.0.0.1:80"); err == nil {
		t.Fatal("expected Transport.Connect error")
	}
	if got := node.Marker().Count(); got != 2 {
		t.Fatalf("node marker count = %d, want 2 (must not reset before Connect)", got)
	}
	if got := parentChain.Marker().Count(); got != 2 {
		t.Fatalf("chain marker count = %d, want 2", got)
	}
}

func TestRouteDialNilConnectorResetsMarkersAfterHandshake(t *testing.T) {
	parentChain := NewChain("raw-chain")
	parentChain.Marker().Mark()

	node := corechain.NewNode("raw-node", "127.0.0.1:8080",
		corechain.TransportNodeOption(NewTransport(&testDialer{}, nil)),
	)
	node.Marker().Mark()

	rt := NewRoute(ChainRouteOption(parentChain))
	rt.addNode(node)
	conn, err := rt.Dial(context.Background(), "tcp", "127.0.0.1:80")
	if err != nil {
		t.Fatalf("unexpected error on nil-connector transport: %v", err)
	}
	if conn != nil {
		_ = conn.Close()
	}
	if got := node.Marker().Count(); got != 0 {
		t.Fatalf("node marker count = %d, want 0", got)
	}
	if got := parentChain.Marker().Count(); got != 0 {
		t.Fatalf("chain marker count = %d, want 0", got)
	}
}

func TestRouteDialDownstreamUnreachableDoesNotPoisonHealthyExitNode(t *testing.T) {
	parentChain := NewChain("downstream-refused-chain")

	targetRefusedConn := &testConnector{
		connectFn: func(_ context.Context, conn net.Conn, _, _ string, _ ...connector.ConnectOption) (net.Conn, error) {
			if conn != nil {
				_ = conn.Close()
			}
			return nil, errors.New("103 Network unreachable")
		},
	}
	node := corechain.NewNode("healthy-exit", "127.0.0.1:8080",
		corechain.TransportNodeOption(NewTransport(&testDialer{}, targetRefusedConn)),
	)

	rt := NewRoute(ChainRouteOption(parentChain))
	rt.addNode(node)
	if _, err := rt.Dial(context.Background(), "tcp", "127.0.0.1:1"); err == nil {
		t.Fatal("expected downstream unreachable error")
	}
	if got := node.Marker().Count(); got != 0 {
		t.Fatalf("node marker count = %d, want 0 for downstream 103 Network unreachable", got)
	}
	if got := parentChain.Marker().Count(); got != 0 {
		t.Fatalf("chain marker count = %d, want 0 for downstream 103 Network unreachable", got)
	}
}

func TestRouteBindNilTransportReturnsErrorWithoutPanic(t *testing.T) {
	node := corechain.NewNode("no-transport-node", "127.0.0.1:8080")
	rt := NewRoute()
	rt.addNode(node)
	if _, err := rt.Bind(context.Background(), "tcp", "127.0.0.1:0"); err == nil {
		t.Fatal("expected error when lastNode transport is nil")
	}
}
