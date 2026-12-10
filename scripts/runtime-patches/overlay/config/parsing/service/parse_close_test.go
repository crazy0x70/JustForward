package service_test

import (
	"crypto/tls"
	"net"
	"testing"

	corelogger "github.com/go-gost/core/logger"
	"github.com/go-gost/x/config"
	"github.com/go-gost/x/config/parsing"
	serviceparser "github.com/go-gost/x/config/parsing/service"
	_ "github.com/go-gost/x/listener/tcp"
	xlogger "github.com/go-gost/x/logger"
)

func TestParseServiceClosesListenerOnHandlerFailure(t *testing.T) {
	corelogger.SetDefault(xlogger.Nop())
	previousTLS := parsing.DefaultTLSConfig()
	parsing.SetDefaultTLSConfig(&tls.Config{})
	defer parsing.SetDefaultTLSConfig(previousTLS)

	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := probe.Addr().String()
	probe.Close()

	_, err = serviceparser.ParseService(&config.ServiceConfig{
		Name: "listener-close-on-error",
		Addr: addr,
		Listener: &config.ListenerConfig{
			Type: "tcp",
		},
		Handler: &config.HandlerConfig{
			Type: "nonexistent-handler-type",
		},
	})
	if err == nil {
		t.Fatal("expected ParseService to fail for unknown handler type")
	}

	rebind, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("listener socket leaked after ParseService failure: %v", err)
	}
	rebind.Close()
}

func TestParseServiceReturnsErrorWithoutPanicOnListenerInitFailure(t *testing.T) {
	corelogger.SetDefault(xlogger.Nop())
	previousTLS := parsing.DefaultTLSConfig()
	parsing.SetDefaultTLSConfig(&tls.Config{})
	defer parsing.SetDefaultTLSConfig(previousTLS)

	// Keep the port bound so tcpListener.Init fails with EADDRINUSE while its
	// internal net.Listener field is still nil.
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()

	_, err = serviceparser.ParseService(&config.ServiceConfig{
		Name: "listener-init-eaddrinuse",
		Addr: occupied.Addr().String(),
		Listener: &config.ListenerConfig{
			Type: "tcp",
		},
		Handler: &config.HandlerConfig{
			Type: "nonexistent-handler-type",
		},
	})
	if err == nil {
		t.Fatal("expected ParseService to return bind error for occupied port")
	}
}
