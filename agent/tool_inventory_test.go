package main

import (
	"errors"
	"testing"
)

func TestResolveExecutableWithFallbackAndForwardToolDiscovery(t *testing.T) {
	existing := map[string]bool{
		"/usr/sbin/nft":                     true,
		"/sbin/iptables":                    true,
		"/sbin/ipset":                       true,
		"/sbin/sysctl":                      true,
		"/usr/local/bin/socat":              true,
		"/usr/local/bin/justforward-runtime": true,
	}
	lookup := func(name string) (string, error) {
		if name == "socat" {
			return "/usr/local/bin/socat", nil
		}
		return "", errors.New("not in PATH")
	}
	executable := func(path string) bool { return existing[path] }

	if got, ok := resolveExecutableWithFallback(lookup, executable, "nft", "/usr/sbin/nft", "/sbin/nft"); !ok || got != "/usr/sbin/nft" {
		t.Fatalf("expected /usr/sbin/nft fallback, got %q ok=%v", got, ok)
	}
	if got, ok := resolveExecutableWithFallback(lookup, executable, "iptables", "/usr/sbin/iptables", "/sbin/iptables"); !ok || got != "/sbin/iptables" {
		t.Fatalf("expected /sbin/iptables fallback, got %q ok=%v", got, ok)
	}
	if got, ok := resolveExecutableWithFallback(lookup, executable, "ipset", "/usr/sbin/ipset", "/sbin/ipset"); !ok || got != "/sbin/ipset" {
		t.Fatalf("expected /sbin/ipset fallback, got %q ok=%v", got, ok)
	}
	if got, ok := resolveExecutableWithFallback(lookup, executable, "sysctl", "/usr/sbin/sysctl", "/sbin/sysctl"); !ok || got != "/sbin/sysctl" {
		t.Fatalf("expected /sbin/sysctl fallback, got %q ok=%v", got, ok)
	}
	if got, ok := resolveExecutableWithFallback(lookup, executable, "ip6tables", "/usr/sbin/ip6tables", "/sbin/ip6tables"); ok || got != "" {
		t.Fatalf("expected missing ip6tables to return empty/false, got %q ok=%v", got, ok)
	}

	tools := discoverForwardTools(lookup, executable, "linux")
	for _, wantTrue := range []string{"iptables", "nftables", "socat", "gost"} {
		if !tools[wantTrue] {
			t.Fatalf("expected %s discovered on linux, got %+v", wantTrue, tools)
		}
	}
	if tools["realm"] {
		t.Fatalf("expected missing realm=false, got %+v", tools)
	}
	nonLinux := discoverForwardTools(lookup, executable, "darwin")
	for k, v := range nonLinux {
		if v {
			t.Fatalf("expected all tools false on darwin, got %s=true", k)
		}
	}
}
