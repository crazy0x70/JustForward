package main

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

// Discovery only: no version subprocesses, downloads or service restarts on
// the heartbeat path. Match the fallback paths used by the panel's apply code.
func isExecutableFile(path string) bool {
	if strings.TrimSpace(path) == "" {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode()&0111 != 0
}

func resolveExecutableWithFallback(lookup func(string) (string, error), executable func(string) bool, name string, fallbackPaths ...string) (string, bool) {
	if lookup != nil {
		if path, err := lookup(name); err == nil && path != "" && (executable == nil || executable(path)) {
			return path, true
		}
	}
	for _, path := range fallbackPaths {
		if executable != nil && executable(path) {
			return path, true
		}
	}
	return "", false
}

func resolveNftExecutable() (string, bool) {
	return resolveExecutableWithFallback(exec.LookPath, isExecutableFile, "nft", "/usr/sbin/nft", "/sbin/nft")
}

func resolveIptablesExecutable(ipv6 bool) (string, bool) {
	name := "iptables"
	fallbacks := []string{"/usr/sbin/iptables", "/sbin/iptables"}
	if ipv6 {
		name = "ip6tables"
		fallbacks = []string{"/usr/sbin/ip6tables", "/sbin/ip6tables"}
	}
	return resolveExecutableWithFallback(exec.LookPath, isExecutableFile, name, fallbacks...)
}

func resolveIPSetExecutable() (string, bool) {
	return resolveExecutableWithFallback(exec.LookPath, isExecutableFile, "ipset", "/usr/sbin/ipset", "/sbin/ipset")
}

func resolveSysctlExecutable() (string, bool) {
	return resolveExecutableWithFallback(exec.LookPath, isExecutableFile, "sysctl", "/usr/sbin/sysctl", "/sbin/sysctl")
}

func discoverForwardTools(lookup func(string) (string, error), executable func(string) bool, platform string) map[string]bool {
	anyExecutable := func(paths ...string) bool {
		for _, path := range paths {
			if executable(path) {
				return true
			}
		}
		return false
	}
	command := func(name string) bool { path, err := lookup(name); return err == nil && executable(path) }
	_, hasIptables := resolveExecutableWithFallback(lookup, executable, "iptables", "/usr/sbin/iptables", "/sbin/iptables")
	_, hasNftables := resolveExecutableWithFallback(lookup, executable, "nft", "/usr/sbin/nft", "/sbin/nft")
	_, hasSocat := resolveExecutableWithFallback(lookup, executable, "socat", "/usr/bin/socat")
	linux := platform == "linux"
	return map[string]bool{
		"iptables": linux && hasIptables,
		"nftables": linux && hasNftables,
		"realm":    linux && anyExecutable(realmBinaryPath, "/usr/local/bin/realm"),
		"socat":    linux && hasSocat,
		"gost":     linux && (anyExecutable(runtimeBinaryPath, "/usr/local/bin/justforward-runtime", "/usr/local/bin/gost") || command("gost")),
	}
}

var forwardToolInventoryCache struct {
	sync.Mutex
	tools     map[string]bool
	checkedAt time.Time
}

func forwardToolInventory() (map[string]bool, int64) {
	forwardToolInventoryCache.Lock()
	defer forwardToolInventoryCache.Unlock()
	if forwardToolInventoryCache.tools == nil || time.Since(forwardToolInventoryCache.checkedAt) >= 30*time.Second {
		tools := discoverForwardTools(exec.LookPath, isExecutableFile, runtime.GOOS)
		if fmt.Sprint(tools) != fmt.Sprint(forwardToolInventoryCache.tools) {
			available, missing := []string{}, []string{}
			for tool, found := range tools {
				if found {
					available = append(available, tool)
				} else {
					missing = append(missing, tool)
				}
			}
			sort.Strings(available)
			sort.Strings(missing)
			logf("forward tool inventory available=%s missing=%s platform=%s; executable discovery only", strings.Join(available, ","), strings.Join(missing, ","), runtime.GOOS)
		}
		forwardToolInventoryCache.tools = tools
		forwardToolInventoryCache.checkedAt = time.Now()
	}
	copy := map[string]bool{}
	for key, value := range forwardToolInventoryCache.tools {
		copy[key] = value
	}
	return copy, forwardToolInventoryCache.checkedAt.UnixMilli()
}
