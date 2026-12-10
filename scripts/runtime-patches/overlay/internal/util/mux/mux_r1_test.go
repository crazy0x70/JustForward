package mux

import (
	"context"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
)

func TestOpenAwaitedFastReturnsCanceledCtx(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	var called atomic.Int32
	_, err := openAwaited(ctx, time.Second, func() (net.Conn, error) {
		called.Add(1)
		a, b := net.Pipe()
		_ = b.Close()
		return a, nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if called.Load() != 0 {
		t.Fatalf("open() called %d times for pre-canceled ctx, want 0", called.Load())
	}
}

func TestSessionStallCloseOnceUnderConcurrentTimeouts(t *testing.T) {
	var closes atomic.Int32
	done := make(chan struct{})
	st := newSessionStall(time.Millisecond, func() error {
		if closes.Add(1) == 1 {
			close(done)
		}
		time.Sleep(10 * time.Millisecond)
		return nil
	})

	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st.observe(yamux.ErrConnectionWriteTimeout)
		}()
	}
	wg.Wait()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("expected stall close callback to run")
	}
	time.Sleep(30 * time.Millisecond)
	if got := closes.Load(); got != 1 {
		t.Fatalf("close called %d times, want exactly 1", got)
	}
}
