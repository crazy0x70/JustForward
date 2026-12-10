package local

import (
	"context"
	"errors"
	"io"
	"net"
	"testing"
	"time"

	"github.com/go-gost/core/chain"
	"github.com/go-gost/core/handler"
	"github.com/go-gost/core/hop"
	xchain "github.com/go-gost/x/chain"
	xhop "github.com/go-gost/x/hop"
	xlogger "github.com/go-gost/x/logger"
	xmd "github.com/go-gost/x/metadata"
	xrecorder "github.com/go-gost/x/recorder"
	xs "github.com/go-gost/x/selector"
)

// dialSequence returns a hop that yields nodes in order on each Select call
// and repeats the last node once the sequence is exhausted.
func dialSequence(nodes ...*chain.Node) *mockHop {
	var i int
	return &mockHop{
		selectFn: func(ctx context.Context, opts ...hop.SelectOption) *chain.Node {
			if len(nodes) == 0 {
				return nil
			}
			if i >= len(nodes) {
				return nodes[len(nodes)-1]
			}
			n := nodes[i]
			i++
			return n
		},
	}
}

// countingRouter fails for addresses in fail, succeeds for the rest and
// records every dial attempt. Successful dials return the server half of a
// net.Pipe; tests close result.cc.
type countingRouter struct {
	attempts []string
	fail     map[string]bool
}

func (r *countingRouter) router() *mockRouter {
	return &mockRouter{
		opts: &chain.RouterOptions{},
		dialFn: func(ctx context.Context, network, address string) (net.Conn, error) {
			r.attempts = append(r.attempts, address)
			if r.fail[address] {
				return nil, errors.New("connection refused")
			}
			server, _ := net.Pipe()
			return server, nil
		},
	}
}

func TestDialTarget_RetryOnDialFailure(t *testing.T) {
	rt := &countingRouter{fail: map[string]bool{"10.0.0.1:80": true}}
	h := newInitdHandler(withRouter(rt.router()))
	h.md.maxTries = 3
	h.Forward(dialSequence(
		chain.NewNode("node-a", "10.0.0.1:80"),
		chain.NewNode("node-b", "10.0.0.2:80"),
	))
	ro := &xrecorder.HandlerRecorderObject{}

	res, err := h.dialTarget(context.Background(), newStringConn(nil), ro, nopLog(), "tcp", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	defer res.cc.Close()

	if len(rt.attempts) != 2 {
		t.Fatalf("expected 2 dial attempts, got %v", rt.attempts)
	}
	if rt.attempts[0] != "10.0.0.1:80" || rt.attempts[1] != "10.0.0.2:80" {
		t.Errorf("unexpected attempt order: %v", rt.attempts)
	}
	if res.target.Name != "node-b" {
		t.Errorf("expected node-b, got %s", res.target.Name)
	}
	if ro.Host != "10.0.0.2:80" {
		t.Errorf("expected recorder host 10.0.0.2:80, got %s", ro.Host)
	}
}

func TestDialTarget_DefaultNoRetry(t *testing.T) {
	rt := &countingRouter{fail: map[string]bool{"10.0.0.1:80": true}}
	h := newInitdHandler(withRouter(rt.router()))
	h.Forward(dialSequence(chain.NewNode("node-a", "10.0.0.1:80")))

	_, err := h.dialTarget(context.Background(), newStringConn(nil), &xrecorder.HandlerRecorderObject{}, nopLog(), "tcp", "")
	if err == nil {
		t.Fatal("expected error")
	}
	if len(rt.attempts) != 1 {
		t.Errorf("expected 1 dial attempt with default maxTries, got %v", rt.attempts)
	}
}

func TestDialTarget_SkipsAlreadyTriedTarget(t *testing.T) {
	rt := &countingRouter{fail: map[string]bool{"10.0.0.1:80": true}}
	h := newInitdHandler(withRouter(rt.router()))
	h.md.maxTries = 5
	// The hop keeps returning the same target, like the last-resort path when
	// every node is marked failed.
	h.Forward(dialSequence(chain.NewNode("node-a", "10.0.0.1:80")))

	_, err := h.dialTarget(context.Background(), newStringConn(nil), &xrecorder.HandlerRecorderObject{}, nopLog(), "tcp", "")
	if err == nil {
		t.Fatal("expected error")
	}
	if len(rt.attempts) != 1 {
		t.Errorf("expected 1 dial attempt for a repeated target, got %v", rt.attempts)
	}
}

func TestDialTarget_StopsOnContextCancel(t *testing.T) {
	rt := &countingRouter{fail: map[string]bool{"10.0.0.1:80": true}}
	h := newInitdHandler(withRouter(rt.router()))
	h.md.maxTries = 3
	h.Forward(dialSequence(chain.NewNode("node-a", "10.0.0.1:80")))

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_, err := h.dialTarget(ctx, newStringConn(nil), &xrecorder.HandlerRecorderObject{}, nopLog(), "tcp", "")
	if !errors.Is(err, context.Canceled) {
		t.Errorf("expected context.Canceled, got %v", err)
	}
	if len(rt.attempts) != 0 {
		t.Errorf("expected no dial attempts after cancel, got %v", rt.attempts)
	}
}

// TestForwardLocal_FailoverSelectorFirstConnectionSwitchesToHealthyBackup
// verifies end-to-end that JustForwardFailoverNodeSelector paired with
// handler/forward/local (maxTries >= 2) fails over from a dead primary to a
// healthy backup on the very first incoming TCP connection without dropping it.
func TestForwardLocal_FailoverSelectorFirstConnectionSwitchesToHealthyBackup(t *testing.T) {
	// Reserve and immediately close a local TCP port to guarantee a fast
	// connection-refused dead primary.
	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := deadLn.Addr().String()
	deadLn.Close()

	// Healthy backup TCP echo server.
	backupLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer backupLn.Close()
	go func() {
		for {
			c, err := backupLn.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, _ = io.Copy(c, c)
			}(c)
		}
	}()

	primary := chain.NewNode("primary", deadAddr)
	backup := chain.NewNode("backup", backupLn.Addr().String())
	fwdHop := xhop.NewHop(
		xhop.NameOption("failover-targets"),
		xhop.NodeOption(primary, backup),
		xhop.SelectorOption(xs.JustForwardFailoverNodeSelector(1, 30*time.Second)),
		xhop.LoggerOption(xlogger.Nop()),
	)
	if closer, ok := fwdHop.(io.Closer); ok {
		defer closer.Close()
	}

	router := xchain.NewRouter(
		chain.TimeoutRouterOption(2*time.Second),
		chain.LoggerRouterOption(xlogger.Nop()),
	)
	defer router.Close()

	h := NewHandler(
		handler.RouterOption(router),
		handler.LoggerOption(xlogger.Nop()),
	)
	if err := h.Init(xmd.NewMetadata(map[string]any{
		"maxTries": 2,
	})); err != nil {
		t.Fatalf("Init: %v", err)
	}
	h.(handler.Forwarder).Forward(fwdHop)

	// Start a local TCP listener feeding the handler so the test exercises real
	// half-close TCP forwarding on the very first connection.
	frontLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer frontLn.Close()

	done := make(chan error, 1)
	go func() {
		c, err := frontLn.Accept()
		if err != nil {
			done <- err
			return
		}
		done <- h.Handle(context.Background(), c)
	}()

	client, err := net.DialTimeout("tcp", frontLn.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatalf("dial front: %v", err)
	}
	defer client.Close()

	const payload = "first-conn-failover-ok"
	if _, err := client.Write([]byte(payload)); err != nil {
		t.Fatalf("write: %v", err)
	}
	_ = client.(*net.TCPConn).CloseWrite()

	got, err := io.ReadAll(client)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(got) != payload {
		t.Fatalf("echoed = %q, want %q", string(got), payload)
	}
	if err := <-done; err != nil {
		t.Fatalf("Handle error: %v", err)
	}
	if primary.Marker().Count() < 1 {
		t.Fatalf("primary fail count = %d, want >= 1", primary.Marker().Count())
	}
	if backup.Marker().Count() != 0 {
		t.Fatalf("backup fail count = %d, want 0", backup.Marker().Count())
	}
}
