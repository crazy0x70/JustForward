package net_test

import (
	"bytes"
	"context"
	"io"
	"net"
	"sync"
	"testing"

	"github.com/go-gost/core/observer/stats"
	xnet "github.com/go-gost/x/internal/net"
	xstats "github.com/go-gost/x/observer/stats"
	stats_wrapper "github.com/go-gost/x/observer/stats/wrapper"
)

type maxReadTrackingConn struct {
	*net.TCPConn
	mu      sync.Mutex
	maxRead int
}

func (c *maxReadTrackingConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	if len(p) > c.maxRead {
		c.maxRead = len(p)
	}
	c.mu.Unlock()
	return c.TCPConn.Read(p)
}

// TestPipe_StatsWrapperExactByteAccounting verifies that xnet.Pipe with the
// full 64 KiB pooled buffer preserves exact stats_wrapper InputBytes,
// OutputBytes, and TotalConns accounting required by agent/gost_traffic.go.
func TestPipe_StatsWrapperExactByteAccounting(t *testing.T) {
	const uploadSize = 256 * 1024
	const downloadSize = 192 * 1024

	ln1, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln1.Close()
	ln2, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln2.Close()

	srv1Ch := make(chan net.Conn, 1)
	go func() {
		c, _ := ln1.Accept()
		srv1Ch <- c
	}()
	srv2Ch := make(chan net.Conn, 1)
	go func() {
		c, _ := ln2.Accept()
		srv2Ch <- c
	}()

	cli1, err := net.Dial("tcp", ln1.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer cli1.Close()
	cli2, err := net.Dial("tcp", ln2.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer cli2.Close()

	inConn := <-srv1Ch
	defer inConn.Close()
	upPeer := <-srv2Ch
	defer upPeer.Close()

	trackedTCP := &maxReadTrackingConn{TCPConn: inConn.(*net.TCPConn)}
	tcpStats := &xstats.Stats{}
	wrappedIn := stats_wrapper.WrapConn(trackedTCP, tcpStats)

	done := make(chan error, 1)
	go func() {
		defer wrappedIn.Close()
		defer cli2.Close()
		done <- xnet.Pipe(context.Background(), wrappedIn, cli2)
	}()

	uploadPayload := bytes.Repeat([]byte("U"), uploadSize)
	downloadPayload := bytes.Repeat([]byte("D"), downloadSize)

	var wg sync.WaitGroup
	wg.Add(4)
	go func() {
		defer wg.Done()
		if _, err := cli1.Write(uploadPayload); err != nil {
			t.Errorf("cli1 write: %v", err)
		}
		_ = cli1.(*net.TCPConn).CloseWrite()
	}()
	go func() {
		defer wg.Done()
		got, err := io.ReadAll(cli1)
		if err != nil {
			t.Errorf("cli1 read: %v", err)
		}
		if len(got) != downloadSize {
			t.Errorf("cli1 read %d bytes, want %d", len(got), downloadSize)
		}
	}()
	go func() {
		defer wg.Done()
		if _, err := upPeer.Write(downloadPayload); err != nil {
			t.Errorf("upPeer write: %v", err)
		}
		_ = upPeer.(*net.TCPConn).CloseWrite()
	}()
	go func() {
		defer wg.Done()
		got, err := io.ReadAll(upPeer)
		if err != nil {
			t.Errorf("upPeer read: %v", err)
		}
		if len(got) != uploadSize {
			t.Errorf("upPeer read %d bytes, want %d", len(got), uploadSize)
		}
	}()

	wg.Wait()
	if err := <-done; err != nil {
		t.Fatalf("Pipe error: %v", err)
	}

	if got := tcpStats.Get(stats.KindInputBytes); got != uploadSize {
		t.Fatalf("InputBytes = %d, want %d", got, uploadSize)
	}
	if got := tcpStats.Get(stats.KindOutputBytes); got != downloadSize {
		t.Fatalf("OutputBytes = %d, want %d", got, downloadSize)
	}
	if got := tcpStats.Get(stats.KindTotalConns); got != 1 {
		t.Fatalf("TotalConns = %d, want 1", got)
	}
	if trackedTCP.maxRead < 64*1024 {
		t.Fatalf("max Read buffer = %d, want >= 65536", trackedTCP.maxRead)
	}
}
