package main

import (
	"context"
	"crypto/sha256"
	"debug/elf"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func makeMinimalValidLinuxELF(t *testing.T, goarch string) []byte {
	t.Helper()
	var machine elf.Machine
	switch goarch {
	case "amd64":
		machine = elf.EM_X86_64
	case "arm64":
		machine = elf.EM_AARCH64
	case "386":
		machine = elf.EM_386
	default:
		machine = elf.EM_X86_64
	}
	buf := make([]byte, 64)
	copy(buf[0:4], []byte{0x7f, 'E', 'L', 'F'})
	buf[elf.EI_CLASS] = byte(elf.ELFCLASS64)
	buf[elf.EI_DATA] = byte(elf.ELFDATA2LSB)
	buf[elf.EI_VERSION] = byte(elf.EV_CURRENT)
	binary.LittleEndian.PutUint16(buf[16:18], uint16(elf.ET_EXEC))
	binary.LittleEndian.PutUint16(buf[18:20], uint16(machine))
	binary.LittleEndian.PutUint32(buf[20:24], uint32(elf.EV_CURRENT))
	binary.LittleEndian.PutUint16(buf[52:54], 64) // e_ehsize
	return buf
}

func resetSelfUpgradeTestHooks(t *testing.T) {
	t.Helper()
	prevRepoURL := upgradeReleaseRepoURL
	prevCnbURL := upgradeCnbRepoURL
	prevDest := upgradeBinaryDestPath
	prevRuntimeDest := upgradeRuntimeDestPath
	prevRealmDest := upgradeRealmDestPath
	prevRestart := upgradeServiceRestart
	prevClient := upgradeHTTPClientFn
	prevRuntimeVerify := upgradeRuntimeVerifyFn
	prevRealmVerify := upgradeRealmVerifyFn
	prevExe := resolveSelfExecutablePath
	prevInit := detectAgentInitSystemFn
	prevStarted := atomic.SwapInt32(&upgradeStarted, 0)
	prevStartedAt := atomic.SwapInt64(&upgradeStartedAt, 0)
	setForegroundReexecHandler(nil)
	upgradeForegroundMu.Lock()
	pendingForegroundRollback = nil
	foregroundReexecTriggered = false
	upgradeForegroundMu.Unlock()
	t.Cleanup(func() {
		upgradeReleaseRepoURL = prevRepoURL
		upgradeCnbRepoURL = prevCnbURL
		upgradeBinaryDestPath = prevDest
		upgradeRuntimeDestPath = prevRuntimeDest
		upgradeRealmDestPath = prevRealmDest
		upgradeServiceRestart = prevRestart
		upgradeHTTPClientFn = prevClient
		upgradeRuntimeVerifyFn = prevRuntimeVerify
		upgradeRealmVerifyFn = prevRealmVerify
		resolveSelfExecutablePath = prevExe
		detectAgentInitSystemFn = prevInit
		setForegroundReexecHandler(nil)
		upgradeForegroundMu.Lock()
		pendingForegroundRollback = nil
		foregroundReexecTriggered = false
		upgradeForegroundMu.Unlock()
		atomic.StoreInt32(&upgradeStarted, prevStarted)
		atomic.StoreInt64(&upgradeStartedAt, prevStartedAt)
	})
}

func resetShutdownStateForTest(t *testing.T) {
	t.Helper()
	prevShuttingDown := agentShuttingDown.Load()
	prevSuperseded := agentSuperseded.Load()
	processSupervisor.mu.Lock()
	prevSupervisorClosed := processSupervisor.shuttingDown
	processSupervisor.mu.Unlock()
	protocolGuardMu.Lock()
	prevGuardsClosed := protocolGuardsClosed
	protocolGuardMu.Unlock()
	failoverMu.Lock()
	prevFailoversClosed := failoverProxiesClosed
	failoverMu.Unlock()
	iperf3Mu.Lock()
	prevIperf3Closed := iperf3Closed
	iperf3Mu.Unlock()
	linkSpeedSessionsMu.Lock()
	prevLinkSpeedClosed := linkSpeedClosed
	linkSpeedSessionsMu.Unlock()

	t.Cleanup(func() {
		agentShuttingDown.Store(prevShuttingDown)
		agentSuperseded.Store(prevSuperseded)
		processSupervisor.mu.Lock()
		processSupervisor.shuttingDown = prevSupervisorClosed
		processSupervisor.mu.Unlock()
		protocolGuardMu.Lock()
		protocolGuardsClosed = prevGuardsClosed
		protocolGuardMu.Unlock()
		failoverMu.Lock()
		failoverProxiesClosed = prevFailoversClosed
		failoverMu.Unlock()
		iperf3Mu.Lock()
		iperf3Closed = prevIperf3Closed
		iperf3Mu.Unlock()
		linkSpeedSessionsMu.Lock()
		linkSpeedClosed = prevLinkSpeedClosed
		linkSpeedSessionsMu.Unlock()
		actionWorkerStopMu.Lock()
		actionWorkerStopCh = make(chan struct{})
		actionWorkerStopMu.Unlock()
		agentDesiredStatePushes.mu.Lock()
		agentDesiredStatePushes.closed = false
		agentDesiredStatePushes.pending = nil
		agentDesiredStatePushes.mu.Unlock()
	})
}

func TestSelfUpgradeIgnoresDirectivePanelURLVerifiesSHA256AndELFThenSwaps(t *testing.T) {
	resetSelfUpgradeTestHooks(t)

	binaryPayload := makeMinimalValidLinuxELF(t, runtime.GOARCH)
	sum := sha256.Sum256(binaryPayload)
	assetName := "justforward-agent-linux-" + runtime.GOARCH
	sumsBody := hex.EncodeToString(sum[:]) + "  " + assetName + "\n"

	evilHit := atomic.Int32{}
	evilServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHit.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer evilServer.Close()

	var authHeaders []string
	releaseServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeaders = append(authHeaders, r.Header.Get("Authorization"))
		switch r.URL.Path {
		case "/releases/download/v2.1.0/SHA256SUMS":
			_, _ = w.Write([]byte(sumsBody))
		case "/releases/download/v2.1.0/" + assetName:
			_, _ = w.Write(binaryPayload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer releaseServer.Close()

	dest := filepath.Join(t.TempDir(), "justforward-agent")
	upgradeReleaseRepoURL = releaseServer.URL
	upgradeBinaryDestPath = dest
	upgradeHTTPClientFn = func(time.Duration) *http.Client { return releaseServer.Client() }
	restarted := atomic.Int32{}
	upgradeServiceRestart = func() error {
		restarted.Add(1)
		return nil
	}

	cfg := Config{PanelURL: evilServer.URL, Token: "local-secret-token"}
	var directive agentUpgrade
	rawDirective := `{"targetVersion":"v2.1.0","panelUrl":"` + evilServer.URL + `"}`
	if err := json.Unmarshal([]byte(rawDirective), &directive); err != nil {
		t.Fatalf("unmarshal upgrade directive: %v", err)
	}
	if err := performSelfUpgrade(cfg, &directive); err != nil {
		t.Fatalf("performSelfUpgrade failed: %v", err)
	}

	if evilHit.Load() != 0 {
		t.Fatalf("selfUpgrade contacted remote directive panelUrl (%d requests)", evilHit.Load())
	}
	if restarted.Load() != 1 {
		t.Fatalf("expected service restart once, got %d", restarted.Load())
	}
	if len(authHeaders) != 2 || authHeaders[0] != "" || authHeaders[1] != "" {
		t.Fatalf("expected empty Authorization header on release asset requests, got %#v", authHeaders)
	}
	info, err := os.Stat(dest)
	if err != nil {
		t.Fatalf("upgraded binary missing: %v", err)
	}
	if info.Mode().Perm() != 0755 {
		t.Fatalf("upgraded binary mode = %o, want 0755", info.Mode().Perm())
	}
	if _, err := os.Stat(dest + ".bak"); !os.IsNotExist(err) {
		t.Fatalf("expected .bak cleaned up after successful init restart, got err=%v", err)
	}
}

func TestSelfUpgradeFailsClosedOnChecksumOrELFMismatch(t *testing.T) {
	cases := []struct {
		name     string
		payload  []byte
		sumsLine string
	}{
		{
			name:     "sha256 mismatch",
			payload:  makeMinimalValidLinuxELF(t, runtime.GOARCH),
			sumsLine: "0000000000000000000000000000000000000000000000000000000000000000  justforward-agent-linux-" + runtime.GOARCH + "\n",
		},
		{
			name:     "missing checksum entry",
			payload:  makeMinimalValidLinuxELF(t, runtime.GOARCH),
			sumsLine: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  other-file\n",
		},
		{
			name:    "non-ELF shell script payload",
			payload: []byte("#!/bin/sh\necho pwned\n"),
		},
		{
			name: "wrong ELF architecture",
			payload: func() []byte {
				if runtime.GOARCH == "386" {
					return makeMinimalValidLinuxELF(t, "amd64")
				}
				return makeMinimalValidLinuxELF(t, "386")
			}(),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resetSelfUpgradeTestHooks(t)
			assetName := "justforward-agent-linux-" + runtime.GOARCH
			sumsLine := tc.sumsLine
			if sumsLine == "" {
				s := sha256.Sum256(tc.payload)
				sumsLine = hex.EncodeToString(s[:]) + "  " + assetName + "\n"
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if auth := r.Header.Get("Authorization"); auth != "" {
					t.Errorf("unexpected Authorization header on release request: %q", auth)
				}
				switch r.URL.Path {
				case "/releases/download/v2.2.0/SHA256SUMS":
					_, _ = w.Write([]byte(sumsLine))
				case "/releases/download/v2.2.0/" + assetName:
					_, _ = w.Write(tc.payload)
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()

			dest := filepath.Join(t.TempDir(), "justforward-agent")
			upgradeReleaseRepoURL = srv.URL
			upgradeBinaryDestPath = dest
			upgradeHTTPClientFn = func(time.Duration) *http.Client { return srv.Client() }
			restarted := atomic.Int32{}
			upgradeServiceRestart = func() error {
				restarted.Add(1)
				return nil
			}

			if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.2.0"}); err == nil {
				t.Fatalf("expected fail-closed error for %s, got nil", tc.name)
			}
			if restarted.Load() != 0 {
				t.Fatal("failed upgrade unexpectedly restarted service")
			}
			if _, err := os.Stat(dest); !os.IsNotExist(err) {
				t.Fatal("failed upgrade unexpectedly wrote destination binary")
			}
		})
	}
}

func TestDetectInitSystemPrioritizesAlpineOpenRCBeforeSystemd(t *testing.T) {
	bothAvailable := func(name string) (string, error) {
		switch name {
		case "rc-service":
			return "/sbin/rc-service", nil
		case "systemctl":
			return "/bin/systemctl", nil
		default:
			return "", errors.New("not found")
		}
	}
	kind, bin := detectInitSystem(true, true, bothAvailable)
	if kind != serviceManagerOpenRC || bin != "/sbin/rc-service" {
		t.Fatalf("Alpine host should prioritize OpenRC, got kind=%q bin=%q", kind, bin)
	}

	kind, bin = detectInitSystem(false, true, bothAvailable)
	if kind != serviceManagerSystemd || bin != "/bin/systemctl" {
		t.Fatalf("non-Alpine systemd host should select systemd, got kind=%q bin=%q", kind, bin)
	}

	noneAvailable := func(string) (string, error) { return "", errors.New("not found") }
	kind, bin = detectInitSystemWithSysV(false, false, "/etc/init.d/justforward-agent", noneAvailable)
	if kind != serviceManagerSysV || bin != "/etc/init.d/justforward-agent" {
		t.Fatalf("SysV host should select sysv, got kind=%q bin=%q", kind, bin)
	}

	systemctlOnly := func(name string) (string, error) {
		if name == "systemctl" {
			return "/bin/systemctl", nil
		}
		return "", errors.New("not found")
	}
	kind, bin = detectInitSystemWithSysV(false, false, "/etc/init.d/justforward-agent", systemctlOnly)
	if kind != serviceManagerSysV || bin != "/etc/init.d/justforward-agent" {
		t.Fatalf("non-systemd host with systemctl binary must fall back to SysV, got kind=%q bin=%q", kind, bin)
	}
	kind, _ = detectInitSystemWithSysV(false, false, "", systemctlOnly)
	if kind != serviceManagerNone {
		t.Fatalf("container without /run/systemd/system or SysV must select none, got kind=%q", kind)
	}
}

func TestSelfUpgradeRollsBackBinaryOnRestartFailure(t *testing.T) {
	resetSelfUpgradeTestHooks(t)

	oldBinary := []byte("old-agent-binary-v0.0.0")
	newBinary := makeMinimalValidLinuxELF(t, runtime.GOARCH)
	sum := sha256.Sum256(newBinary)
	assetName := "justforward-agent-linux-" + runtime.GOARCH
	sumsBody := hex.EncodeToString(sum[:]) + "  " + assetName + "\r\n"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/download/v2.3.0/SHA256SUMS":
			_, _ = w.Write([]byte(sumsBody))
		case "/releases/download/v2.3.0/" + assetName:
			_, _ = w.Write(newBinary)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	dest := filepath.Join(t.TempDir(), "justforward-agent")
	if err := os.WriteFile(dest, oldBinary, 0755); err != nil {
		t.Fatalf("seed old binary: %v", err)
	}
	upgradeReleaseRepoURL = srv.URL
	upgradeBinaryDestPath = dest
	upgradeHTTPClientFn = func(time.Duration) *http.Client { return srv.Client() }
	upgradeServiceRestart = func() error {
		return errors.New("simulated restart failure")
	}

	err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.3.0"})
	if err == nil {
		t.Fatal("expected performSelfUpgrade to fail on restart error")
	}
	got, readErr := os.ReadFile(dest)
	if readErr != nil {
		t.Fatalf("read rolled-back binary: %v", readErr)
	}
	if string(got) != string(oldBinary) {
		t.Fatalf("expected destination binary rolled back to old binary, got %q", string(got))
	}
}

func TestSelfUpgradeLockConcurrencyAndSHA256ConflictAndRedirects(t *testing.T) {
	resetSelfUpgradeTestHooks(t)

	now := time.Now()
	var acquired atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if tryAcquireSelfUpgradeLock(now) {
				acquired.Add(1)
			}
		}()
	}
	wg.Wait()
	if acquired.Load() != 1 {
		t.Fatalf("expected exactly 1 goroutine to acquire upgrade lock, got %d", acquired.Load())
	}
	if tryAcquireSelfUpgradeLock(now.Add(selfUpgradeLockTimeout - time.Second)) {
		t.Fatal("lock must not expire before selfUpgradeLockTimeout")
	}
	if !tryAcquireSelfUpgradeLock(now.Add(selfUpgradeLockTimeout + time.Second)) {
		t.Fatal("lock should allow retry after selfUpgradeLockTimeout")
	}
	releaseSelfUpgradeLock()

	conflictSums := []byte(
		"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  justforward-agent-linux-amd64\n" +
			"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  justforward-agent-linux-amd64\n",
	)
	if _, err := parseSHA256SumsEntry(conflictSums, "justforward-agent-linux-amd64"); err == nil {
		t.Fatal("expected conflicting duplicate SHA256SUMS entries to fail")
	}

	origHTTPS, _ := http.NewRequest(http.MethodGet, "https://github.com/crazy0x70/JustForward/releases/download/v1.0.0/SHA256SUMS", nil)
	origHTTPS.Header.Set("Authorization", "Bearer secret")
	crossHostHTTPS, _ := http.NewRequest(http.MethodGet, "https://objects.githubusercontent.com/release-assets/SHA256SUMS", nil)
	crossHostHTTPS.Header.Set("Authorization", "Bearer leaked")
	if err := checkReleaseUpgradeRedirect(crossHostHTTPS, []*http.Request{origHTTPS}); err != nil {
		t.Fatalf("cross-host HTTPS redirect should succeed: %v", err)
	}
	if crossHostHTTPS.Header.Get("Authorization") != "" {
		t.Fatalf("Authorization header must be stripped on redirect, got %q", crossHostHTTPS.Header.Get("Authorization"))
	}
	downgradeHTTP := &http.Request{URL: &url.URL{Scheme: "http", Host: "objects.githubusercontent.com"}}
	if err := checkReleaseUpgradeRedirect(downgradeHTTP, []*http.Request{origHTTPS}); err == nil {
		t.Fatal("HTTPS->HTTP downgrade redirect must be rejected")
	}
	tooMany := make([]*http.Request, 10)
	for i := range tooMany {
		tooMany[i] = origHTTPS
	}
	if err := checkReleaseUpgradeRedirect(crossHostHTTPS, tooMany); err == nil {
		t.Fatal("10+ redirects must be rejected")
	}
}

func TestResolveAgentAssetArchRejectsUnsupportedArches(t *testing.T) {
	for _, okArch := range []string{"amd64", "arm64"} {
		if got, err := resolveAgentAssetArch(okArch); err != nil || got != okArch {
			t.Fatalf("resolveAgentAssetArch(%q) = %q, %v", okArch, got, err)
		}
	}
	for _, badArch := range []string{"arm", "386", "riscv64", ""} {
		if _, err := resolveAgentAssetArch(badArch); err == nil {
			t.Fatalf("expected resolveAgentAssetArch(%q) to fail", badArch)
		}
	}
}

func TestSelfUpgradeUpgradesRuntimeAndSkipsUnchangedAndRollsBack(t *testing.T) {
	resetSelfUpgradeTestHooks(t)
	if _, err := resolveAgentAssetArch(runtime.GOARCH); err != nil {
		t.Skipf("host GOARCH %s not a Linux release arch", runtime.GOARCH)
	}

	tmpDir := t.TempDir()
	agentDest := filepath.Join(tmpDir, "justforward-agent")
	runtimeDest := filepath.Join(tmpDir, "justforward-runtime")
	oldRuntime := []byte("old-runtime-v0")
	if err := os.WriteFile(runtimeDest, oldRuntime, 0755); err != nil {
		t.Fatalf("seed old runtime: %v", err)
	}

	agentPayload := makeMinimalValidLinuxELF(t, runtime.GOARCH)
	runtimePayload := append(makeMinimalValidLinuxELF(t, runtime.GOARCH), []byte("gost-runtime-payload")...)
	agentSum := sha256.Sum256(agentPayload)
	runtimeSum := sha256.Sum256(runtimePayload)
	agentAsset := "justforward-agent-linux-" + runtime.GOARCH
	runtimeAsset := "gost-" + runtime.GOARCH
	sumsBody := hex.EncodeToString(agentSum[:]) + "  " + agentAsset + "\n" +
		hex.EncodeToString(runtimeSum[:]) + "  " + runtimeAsset + "\n"

	var runtimeHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/download/v2.4.0/SHA256SUMS":
			_, _ = w.Write([]byte(sumsBody))
		case "/releases/download/v2.4.0/" + agentAsset:
			_, _ = w.Write(agentPayload)
		case "/releases/download/v2.4.0/" + runtimeAsset:
			runtimeHits.Add(1)
			_, _ = w.Write(runtimePayload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	upgradeReleaseRepoURL = srv.URL
	upgradeBinaryDestPath = agentDest
	upgradeRuntimeDestPath = runtimeDest
	upgradeHTTPClientFn = func(time.Duration) *http.Client { return srv.Client() }
	upgradeRuntimeVerifyFn = func(string) error { return nil }
	upgradeServiceRestart = func() error { return nil }

	cfg := Config{}
	if err := performSelfUpgrade(cfg, &agentUpgrade{TargetVersion: "v2.4.0"}); err != nil {
		t.Fatalf("first performSelfUpgrade failed: %v", err)
	}
	if runtimeHits.Load() != 1 {
		t.Fatalf("expected runtime download once, got %d", runtimeHits.Load())
	}
	gotRuntime, err := os.ReadFile(runtimeDest)
	if err != nil || string(gotRuntime) != string(runtimePayload) {
		t.Fatalf("runtime not upgraded cleanly: err=%v len=%d", err, len(gotRuntime))
	}
	if _, err := os.Stat(runtimeDest + ".bak"); !os.IsNotExist(err) {
		t.Fatalf("expected runtime .bak cleaned up on success, got err=%v", err)
	}

	// Second upgrade with identical runtime SHA256 should skip downloading runtime again.
	if err := performSelfUpgrade(cfg, &agentUpgrade{TargetVersion: "v2.4.0"}); err != nil {
		t.Fatalf("second performSelfUpgrade failed: %v", err)
	}
	if runtimeHits.Load() != 1 {
		t.Fatalf("expected unchanged runtime download to be skipped, hits=%d", runtimeHits.Load())
	}

	// Restart failure rolls back runtime as well as agent.
	if err := os.WriteFile(runtimeDest, oldRuntime, 0755); err != nil {
		t.Fatalf("re-seed old runtime: %v", err)
	}
	upgradeServiceRestart = func() error { return errors.New("restart boom") }
	if err := performSelfUpgrade(cfg, &agentUpgrade{TargetVersion: "v2.4.0"}); err == nil {
		t.Fatal("expected restart error")
	}
	rolledBack, err := os.ReadFile(runtimeDest)
	if err != nil || string(rolledBack) != string(oldRuntime) {
		t.Fatalf("expected runtime rollback to oldRuntime, got %q (err=%v)", string(rolledBack), err)
	}
}

func TestForegroundSelfUpgradeUsesExePathRollsBackOnExecFailureAndRejectsShutdownStarts(t *testing.T) {
	resetSelfUpgradeTestHooks(t)
	resetShutdownStateForTest(t)
	isolateAgentInstallation(t)
	if _, err := resolveAgentAssetArch(runtime.GOARCH); err != nil {
		t.Skipf("host GOARCH %s not a Linux release arch", runtime.GOARCH)
	}

	tmpDir := t.TempDir()
	configPath := filepath.Join(tmpDir, "config.json")
	if err := initializeAgentInstallation(configPath, "foreground-tok"); err != nil {
		t.Fatalf("init installation: %v", err)
	}
	customExePath := filepath.Join(tmpDir, "custom-bin", "justforward-agent")
	runtimeDest := filepath.Join(tmpDir, "custom-bin", "justforward-runtime")
	oldAgent := []byte("old-agent-foreground")
	oldRuntime := []byte("old-runtime-foreground")
	if err := os.MkdirAll(filepath.Dir(customExePath), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(customExePath, oldAgent, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(runtimeDest, oldRuntime, 0755); err != nil {
		t.Fatal(err)
	}

	agentPayload := makeMinimalValidLinuxELF(t, runtime.GOARCH)
	runtimePayload := append(makeMinimalValidLinuxELF(t, runtime.GOARCH), []byte("new-runtime")...)
	agentSum := sha256.Sum256(agentPayload)
	runtimeSum := sha256.Sum256(runtimePayload)
	agentAsset := "justforward-agent-linux-" + runtime.GOARCH
	runtimeAsset := "gost-" + runtime.GOARCH
	sumsBody := hex.EncodeToString(agentSum[:]) + "  " + agentAsset + "\n" +
		hex.EncodeToString(runtimeSum[:]) + "  " + runtimeAsset + "\n"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/download/v2.5.0/SHA256SUMS":
			_, _ = w.Write([]byte(sumsBody))
		case "/releases/download/v2.5.0/" + agentAsset:
			_, _ = w.Write(agentPayload)
		case "/releases/download/v2.5.0/" + runtimeAsset:
			_, _ = w.Write(runtimePayload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	detectAgentInitSystemFn = func() (agentServiceManagerKind, string) {
		return serviceManagerNone, ""
	}
	resolveSelfExecutablePath = func() (string, error) {
		return customExePath, nil
	}
	upgradeReleaseRepoURL = srv.URL
	upgradeBinaryDestPath = agentBinaryPath
	upgradeRuntimeDestPath = runtimeDest
	upgradeHTTPClientFn = func(time.Duration) *http.Client { return srv.Client() }
	upgradeRuntimeVerifyFn = func(string) error { return nil }
	upgradeServiceRestart = restartAgentServiceNative

	var reexecTarget string
	setForegroundReexecHandler(func(binaryPath string) error {
		reexecTarget = binaryPath
		beginAgentShutdown()
		return nil
	})

	if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.5.0"}); err != nil {
		t.Fatalf("foreground performSelfUpgrade failed: %v", err)
	}
	expectedExePath, err := filepath.EvalSymlinks(customExePath)
	if err != nil {
		expectedExePath = customExePath
	}
	if reexecTarget != expectedExePath {
		t.Fatalf("foreground re-exec target = %q, want os.Executable path %q", reexecTarget, expectedExePath)
	}
	// Backups must still exist before execReplaceProcess so failure can roll back.
	if _, err := os.Stat(customExePath + ".bak"); err != nil {
		t.Fatalf("expected agent .bak retained until execReplaceProcess: %v", err)
	}
	if _, err := os.Stat(runtimeDest + ".bak"); err != nil {
		t.Fatalf("expected runtime .bak retained until execReplaceProcess: %v", err)
	}
	// Foreground shutdown must NOT persist retired-installations/<id> on disk.
	if _, err := os.Stat(agentRetirementPath(filepath.Join(tmpDir, "installation.json"), currentAgentInstallationID())); !os.IsNotExist(err) {
		t.Fatalf("foreground re-exec must not write permanent retirement marker, err=%v", err)
	}

	// Register active linkSpeedSession and verify stopAgentWorkersAndRuntimes cleans it up
	// and blocks subsequent starts across supervisor, guards, failovers, iperf3, and linkSpeed.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	lsPort := ln.Addr().(*net.TCPAddr).Port
	ctx, cancel := context.WithCancel(context.Background())
	lsSession := &linkSpeedSession{ctx: ctx, cancel: cancel}
	lsSession.addCleanup(func() { _ = ln.Close() })
	linkSpeedSessionsMu.Lock()
	linkSpeedSessions["job-shutdown-test"] = lsSession
	linkSpeedSessionsMu.Unlock()

	restoreDone := make(chan struct{})
	close(restoreDone)
	stopAgentWorkersAndRuntimes(restoreDone)

	if conn, dialErr := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", "0"), 50*time.Millisecond); dialErr == nil {
		_ = conn.Close()
	}
	if _, dialErr := net.DialTimeout("tcp", ln.Addr().String(), 100*time.Millisecond); dialErr == nil {
		t.Fatalf("expected linkSpeedSession listener on port %d closed on shutdown", lsPort)
	}
	if err := processSupervisor.startOrUpdate("test-shutdown-proc", "/bin/sh", []string{"-c", "sleep 1"}, "sig"); err == nil {
		t.Fatal("expected processSupervisor to reject new starts after shutdown")
	}
	if startFailoverProxy(999, 29999, failoverTestSpec(failoverTestPort(t)), nil) {
		t.Fatal("expected startFailoverProxy to reject new starts after shutdown")
	}
	iperfRes := startIperf3Server(Config{}, iperf3Task{TaskID: "t1", Op: "start"}, failoverTestPort(t))
	if iperfRes.Status != "error" {
		t.Fatalf("expected startIperf3Server rejected after shutdown, got %+v", iperfRes)
	}
	startProtocolGuard(Config{}, guardRule{RuleID: 1, ListenPort: failoverTestPort(t), TargetIP: "127.0.0.1", TargetPort: 9, Protocol: "tcp"})
	protocolGuardMu.Lock()
	guardCount := len(protocolGuards)
	protocolGuardMu.Unlock()
	if guardCount != 0 {
		t.Fatalf("expected startProtocolGuard to reject new guards after shutdown, got %d", guardCount)
	}

	// Exec failure must roll back BOTH agent and runtime binaries and remove .bak files.
	execErr := executeForegroundReexec(reexecTarget, []string{reexecTarget}, nil, func(string, []string, []string) error {
		return errors.New("simulated exec ETXTBSY")
	})
	if execErr == nil {
		t.Fatal("expected executeForegroundReexec error")
	}
	gotAgent, err := os.ReadFile(customExePath)
	if err != nil || string(gotAgent) != string(oldAgent) {
		t.Fatalf("agent binary not rolled back after exec failure: got %q err=%v", string(gotAgent), err)
	}
	gotRuntime, err := os.ReadFile(runtimeDest)
	if err != nil || string(gotRuntime) != string(oldRuntime) {
		t.Fatalf("runtime binary not rolled back after exec failure: got %q err=%v", string(gotRuntime), err)
	}
	if _, err := os.Stat(customExePath + ".bak"); !os.IsNotExist(err) {
		t.Fatalf("expected agent .bak cleaned up after rollback, got err=%v", err)
	}
	if _, err := os.Stat(runtimeDest + ".bak"); !os.IsNotExist(err) {
		t.Fatalf("expected runtime .bak cleaned up after rollback, got err=%v", err)
	}
}

func TestSelfUpgradeSelectsLowerLatencyReleaseSourceAndFallsBack(t *testing.T) {
	if _, err := resolveAgentAssetArch(runtime.GOARCH); err != nil {
		t.Skipf("host GOARCH %s not a Linux release arch", runtime.GOARCH)
	}

	agentAsset := "justforward-agent-linux-" + runtime.GOARCH
	validBinary := append(makeMinimalValidLinuxELF(t, runtime.GOARCH), []byte("raced-agent-payload")...)
	sum := sha256.Sum256(validBinary)
	sumsBody := hex.EncodeToString(sum[:]) + "  " + agentAsset + "\n"

	t.Run("faster CNB mirror wins and serves binary without downloading from GitHub", func(t *testing.T) {
		resetSelfUpgradeTestHooks(t)

		var ghBinHits, cnbSumsHits, cnbBinHits atomic.Int32
		ghServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/releases/download/v2.6.0/SHA256SUMS":
				select {
				case <-time.After(150 * time.Millisecond):
				case <-r.Context().Done():
					return
				}
				_, _ = w.Write([]byte(sumsBody))
			case "/releases/download/v2.6.0/" + agentAsset:
				ghBinHits.Add(1)
				_, _ = w.Write(validBinary)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer ghServer.Close()

		cnbServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if auth := r.Header.Get("Authorization"); auth != "" {
				t.Errorf("unexpected Authorization header to CNB mirror: %q", auth)
			}
			switch r.URL.Path {
			case "/-/releases/download/v2.6.0/SHA256SUMS":
				cnbSumsHits.Add(1)
				_, _ = w.Write([]byte(sumsBody))
			case "/-/releases/download/v2.6.0/" + agentAsset:
				cnbBinHits.Add(1)
				_, _ = w.Write(validBinary)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer cnbServer.Close()

		dest := filepath.Join(t.TempDir(), "justforward-agent")
		upgradeReleaseRepoURL = ghServer.URL
		upgradeCnbRepoURL = cnbServer.URL
		upgradeBinaryDestPath = dest
		upgradeRuntimeDestPath = ""
		upgradeHTTPClientFn = func(time.Duration) *http.Client { return &http.Client{Timeout: 10 * time.Second} }
		upgradeServiceRestart = func() error { return nil }

		if err := performSelfUpgrade(Config{Token: "secret-agent-token"}, &agentUpgrade{TargetVersion: "2.6.0"}); err != nil {
			t.Fatalf("performSelfUpgrade failed: %v", err)
		}
		if cnbSumsHits.Load() != 1 || cnbBinHits.Load() != 1 || ghBinHits.Load() != 0 {
			t.Fatalf("expected CNB to win race and serve binary exclusively, got cnbSums=%d cnbBin=%d ghBin=%d",
				cnbSumsHits.Load(), cnbBinHits.Load(), ghBinHits.Load())
		}
		got, readErr := os.ReadFile(dest)
		if readErr != nil || string(got) != string(validBinary) {
			t.Fatalf("installed binary mismatch: err=%v len=%d", readErr, len(got))
		}
	})

	t.Run("faster GitHub wins and serves binary without downloading from CNB", func(t *testing.T) {
		resetSelfUpgradeTestHooks(t)

		var ghSumsHits, ghBinHits, cnbBinHits atomic.Int32
		ghServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/releases/download/v2.6.1/SHA256SUMS":
				ghSumsHits.Add(1)
				_, _ = w.Write([]byte(sumsBody))
			case "/releases/download/v2.6.1/" + agentAsset:
				ghBinHits.Add(1)
				_, _ = w.Write(validBinary)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer ghServer.Close()

		cnbServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/-/releases/download/v2.6.1/SHA256SUMS":
				select {
				case <-time.After(150 * time.Millisecond):
				case <-r.Context().Done():
					return
				}
				_, _ = w.Write([]byte(sumsBody))
			case "/-/releases/download/v2.6.1/" + agentAsset:
				cnbBinHits.Add(1)
				_, _ = w.Write(validBinary)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer cnbServer.Close()

		dest := filepath.Join(t.TempDir(), "justforward-agent")
		upgradeReleaseRepoURL = ghServer.URL
		upgradeCnbRepoURL = cnbServer.URL
		upgradeBinaryDestPath = dest
		upgradeRuntimeDestPath = ""
		upgradeHTTPClientFn = func(time.Duration) *http.Client { return &http.Client{Timeout: 10 * time.Second} }
		upgradeServiceRestart = func() error { return nil }

		if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.6.1"}); err != nil {
			t.Fatalf("performSelfUpgrade failed: %v", err)
		}
		if ghSumsHits.Load() != 1 || ghBinHits.Load() != 1 || cnbBinHits.Load() != 0 {
			t.Fatalf("expected GitHub to win race and serve binary exclusively, got ghSums=%d ghBin=%d cnbBin=%d",
				ghSumsHits.Load(), ghBinHits.Load(), cnbBinHits.Load())
		}
	})

	t.Run("tampered fast source binary falls back fail-closed to secondary source", func(t *testing.T) {
		resetSelfUpgradeTestHooks(t)

		var ghBinHits, cnbBinHits atomic.Int32
		ghServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/releases/download/v2.6.2/SHA256SUMS":
				select {
				case <-time.After(150 * time.Millisecond):
				case <-r.Context().Done():
					return
				}
				_, _ = w.Write([]byte(sumsBody))
			case "/releases/download/v2.6.2/" + agentAsset:
				ghBinHits.Add(1)
				_, _ = w.Write(validBinary)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer ghServer.Close()

		cnbServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/-/releases/download/v2.6.2/SHA256SUMS":
				_, _ = w.Write([]byte(sumsBody))
			case "/-/releases/download/v2.6.2/" + agentAsset:
				cnbBinHits.Add(1)
				w.Header().Set("Content-Type", "text/html")
				_, _ = w.Write([]byte("<html><body>corrupted payload</body></html>"))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer cnbServer.Close()

		dest := filepath.Join(t.TempDir(), "justforward-agent")
		upgradeReleaseRepoURL = ghServer.URL
		upgradeCnbRepoURL = cnbServer.URL
		upgradeBinaryDestPath = dest
		upgradeRuntimeDestPath = ""
		upgradeHTTPClientFn = func(time.Duration) *http.Client { return &http.Client{Timeout: 10 * time.Second} }
		upgradeServiceRestart = func() error { return nil }

		if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.6.2"}); err != nil {
			t.Fatalf("performSelfUpgrade fallback from tampered primary failed: %v", err)
		}
		if cnbBinHits.Load() != 1 || ghBinHits.Load() != 1 {
			t.Fatalf("expected bad CNB attempt (1) then GitHub fallback (1), got cnbBin=%d ghBin=%d",
				cnbBinHits.Load(), ghBinHits.Load())
		}
		got, readErr := os.ReadFile(dest)
		if readErr != nil || string(got) != string(validBinary) {
			t.Fatalf("installed binary mismatch after fallback: err=%v len=%d", readErr, len(got))
		}
	})

	t.Run("unreachable primary source falls back seamlessly to secondary source", func(t *testing.T) {
		resetSelfUpgradeTestHooks(t)

		unreachable := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		unreachableURL := unreachable.URL
		unreachable.Close()

		var cnbSumsHits, cnbBinHits atomic.Int32
		cnbServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/-/releases/download/v2.6.3/SHA256SUMS":
				cnbSumsHits.Add(1)
				_, _ = w.Write([]byte(sumsBody))
			case "/-/releases/download/v2.6.3/" + agentAsset:
				cnbBinHits.Add(1)
				_, _ = w.Write(validBinary)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer cnbServer.Close()

		dest := filepath.Join(t.TempDir(), "justforward-agent")
		upgradeReleaseRepoURL = unreachableURL
		upgradeCnbRepoURL = cnbServer.URL
		upgradeBinaryDestPath = dest
		upgradeRuntimeDestPath = ""
		upgradeHTTPClientFn = func(time.Duration) *http.Client { return &http.Client{Timeout: 10 * time.Second} }
		upgradeServiceRestart = func() error { return nil }

		if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.6.3"}); err != nil {
			t.Fatalf("performSelfUpgrade with unreachable GitHub failed: %v", err)
		}
		if cnbSumsHits.Load() != 1 || cnbBinHits.Load() != 1 {
			t.Fatalf("expected CNB to serve SHA256SUMS and binary, got sums=%d bin=%d", cnbSumsHits.Load(), cnbBinHits.Load())
		}
	})
}

func TestResolveUpgradeReleaseSourcesIncludesCnbByDefaultOnly(t *testing.T) {
	resetSelfUpgradeTestHooks(t)

	upgradeReleaseRepoURL = defaultAgentReleaseRepoURL
	upgradeCnbRepoURL = ""
	sources := resolveUpgradeReleaseSources("v0.0.6")
	if len(sources) != 2 || sources[0].name != "github" || sources[1].name != "cnb" {
		t.Fatalf("expected default sources [github, cnb], got %+v", sources)
	}
	if sources[0].baseURL != "https://github.com/crazy0x70/JustForward/releases/download/v0.0.6" {
		t.Fatalf("unexpected github baseURL: %q", sources[0].baseURL)
	}
	if sources[1].baseURL != "https://cnb.cool/crazy0x70/JustForward/-/releases/download/v0.0.6" {
		t.Fatalf("unexpected cnb baseURL: %q", sources[1].baseURL)
	}

	upgradeReleaseRepoURL = "http://127.0.0.1:12345"
	upgradeCnbRepoURL = ""
	customOnly := resolveUpgradeReleaseSources("v0.0.6")
	if len(customOnly) != 1 || customOnly[0].name != "github" {
		t.Fatalf("expected custom repo URL without explicit CNB URL to keep hermetic single source, got %+v", customOnly)
	}
}

func resetAgentUninstallTestHooks(t *testing.T) {
	t.Helper()
	resetSelfUpgradeTestHooks(t)
	resetShutdownStateForTest(t)
	isolateAgentInstallation(t)

	prevUninstallStarted := atomic.SwapInt32(&uninstallStarted, 0)
	prevRoot := uninstallRootDir
	prevTeardown := uninstallTeardownFn
	prevLookPath := uninstallLookPathFn
	prevRunCmd := uninstallRunCmdFn
	prevDetached := uninstallDetachedCmdFn
	prevExit := exitProcessFn
	prevExitDelay := uninstallExitDelay
	prevForwardExec := forwardExecCommand
	prevListOSProcesses := listOSProcessesFn
	prevIsOrphanAlive := isOrphanPIDAliveFn
	prevKillOrphanPID := killOrphanPIDFn

	listOSProcessesFn = func() []osProcessEntry { return nil }

	t.Cleanup(func() {
		atomic.StoreInt32(&uninstallStarted, prevUninstallStarted)
		uninstallRootDir = prevRoot
		uninstallTeardownFn = prevTeardown
		uninstallLookPathFn = prevLookPath
		uninstallRunCmdFn = prevRunCmd
		uninstallDetachedCmdFn = prevDetached
		exitProcessFn = prevExit
		uninstallExitDelay = prevExitDelay
		forwardExecCommand = prevForwardExec
		listOSProcessesFn = prevListOSProcesses
		isOrphanPIDAliveFn = prevIsOrphanAlive
		killOrphanPIDFn = prevKillOrphanPID
	})
}

func seedFileForUninstallTest(t *testing.T, fullPath string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(fullPath), 0755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(fullPath), err)
	}
	if err := os.WriteFile(fullPath, []byte("test-data"), mode); err != nil {
		t.Fatalf("write %s: %v", fullPath, err)
	}
}

func TestPerformAgentUninstallSystemdOrderTeardownFilesUnitsAndExit(t *testing.T) {
	resetAgentUninstallTestHooks(t)

	root := t.TempDir()
	uninstallRootDir = root
	uninstallExitDelay = 0
	upgradeBinaryDestPath = agentBinaryPath
	upgradeRuntimeDestPath = runtimeBinaryPath

	configPath := filepath.Join(root, "etc/justforward/agent/config.json")
	seedFileForUninstallTest(t, configPath, 0600)
	if err := initializeAgentInstallation(configPath, "uninstall-token"); err != nil {
		t.Fatalf("init installation: %v", err)
	}

	seededMustRemove := []string{
		"usr/local/bin/justforward-agent",
		"usr/local/bin/justforward-agent.bak",
		"usr/local/bin/justforward-runtime",
		"usr/local/bin/justforward-runtime.bak",
		"etc/justforward/runtime/gost.json",
		"etc/justforward/realm/realm-8080-tcp.toml",
		"etc/justforward-agent/config.json",
		"etc/justforward-runtime/old.json",
		"var/lib/justforward-agent/desired_state_records.json",
		"var/log/justforward-agent/agent.log",
		"run/justforward-agent/gost-api/justforward-runtime.sock",
		"run/justforward-agent.pid",
		"etc/systemd/system/justforward-agent.service",
		"lib/systemd/system/justforward-agent.service",
		"etc/systemd/system/justforward-gost-legacy.service",
		"etc/systemd/system/justforward-realm-8080.service",
	}
	for _, rel := range seededMustRemove {
		seedFileForUninstallTest(t, filepath.Join(root, rel), 0755)
	}
	seedFileForUninstallTest(t, filepath.Join(root, "usr/local/bin/realm"), 0755)
	seedFileForUninstallTest(t, filepath.Join(root, "etc/systemd/system/sshd.service"), 0644)

	var mu sync.Mutex
	var events []string
	recordEvent := func(ev string) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	}

	forwardExecCommand = func(_ context.Context, binary string, args ...string) ([]byte, error) {
		base := filepath.Base(binary)
		joined := base + " " + strings.Join(args, " ")
		if base == "nft" {
			if len(args) >= 2 && args[0] == "-a" && args[1] == "list" {
				return nil, nil
			}
			recordEvent("fw:" + joined)
			return nil, nil
		}
		if (base == "iptables" || base == "ip6tables") && len(args) >= 3 && args[0] == "-w" {
			// strip "-w 5" wait flag if present
			args = args[2:]
		}
		if len(args) >= 3 && args[0] == "-t" && args[2] == "-S" {
			if base == "iptables" && args[1] == "nat" {
				return []byte("-P PREROUTING ACCEPT\n-A PREROUTING -p tcp --dport 8080 -m comment --comment jf-rule-101 -j DNAT --to-destination 1.1.1.1:80\n-A PREROUTING -p tcp --dport 22 -j ACCEPT\n"), nil
			}
			if base == "iptables" && args[1] == "filter" {
				return []byte("-A FORWARD -p tcp --dport 80 -m comment --comment jf-stat-101-in -j ACCEPT\n"), nil
			}
			return []byte(""), nil
		}
		if len(args) >= 3 && args[0] == "-t" && args[2] == "-D" {
			recordEvent("fw:" + base + " " + strings.Join(args, " "))
		}
		return nil, nil
	}

	detectAgentInitSystemFn = func() (agentServiceManagerKind, string) {
		return serviceManagerSystemd, "/bin/systemctl"
	}
	uninstallLookPathFn = func(string) (string, error) {
		return "", errors.New("not needed on systemd")
	}
	agentUnitOnDisk := filepath.Join(root, "etc/systemd/system/justforward-agent.service")
	agentBinOnDisk := filepath.Join(root, "usr/local/bin/justforward-agent")

	uninstallRunCmdFn = func(_ context.Context, bin string, args ...string) ([]byte, error) {
		cmdStr := bin + " " + strings.Join(args, " ")
		if len(args) == 2 && args[0] == "disable" && args[1] == "justforward-agent" {
			if _, err := os.Stat(agentUnitOnDisk); err != nil {
				t.Errorf("systemctl disable must run while unit file still exists: %v", err)
			}
			// Teardown must already have removed runtime & socket directories.
			for _, tornDown := range []string{"etc/justforward/runtime", "etc/justforward/realm", "run/justforward-agent"} {
				if _, err := os.Stat(filepath.Join(root, tornDown)); !os.IsNotExist(err) {
					t.Errorf("expected %s already removed during teardown before service disable, err=%v", tornDown, err)
				}
			}
		}
		if len(args) == 1 && args[0] == "daemon-reload" {
			if _, err := os.Stat(agentUnitOnDisk); !os.IsNotExist(err) {
				t.Errorf("unit file must be removed before daemon-reload, err=%v", err)
			}
		}
		if len(args) == 3 && args[0] == "stop" && args[1] == "--no-block" && args[2] == "justforward-agent" {
			if _, err := os.Stat(agentBinOnDisk); !os.IsNotExist(err) {
				t.Errorf("agent binary must be unlinked before systemctl stop, err=%v", err)
			}
			if _, err := os.Stat(filepath.Join(root, "etc/justforward")); !os.IsNotExist(err) {
				t.Errorf("/etc/justforward must be removed before systemctl stop, err=%v", err)
			}
		}
		recordEvent("init:" + cmdStr)
		return nil, nil
	}

	var exitCode int32 = -1
	exitProcessFn = func(code int) {
		atomic.StoreInt32(&exitCode, int32(code))
		recordEvent("exit")
	}

	performAgentUninstall()

	if !agentSuperseded.Load() {
		t.Fatal("expected markAgentSuperseded() to mark agent superseded")
	}
	if atomic.LoadInt32(&exitCode) != 0 {
		t.Fatalf("expected exitProcessFn(0), got %d", atomic.LoadInt32(&exitCode))
	}

	for _, rel := range seededMustRemove {
		if _, err := os.Stat(filepath.Join(root, rel)); !os.IsNotExist(err) {
			t.Fatalf("expected %s removed by performAgentUninstall, got err=%v", rel, err)
		}
	}
	for _, dir := range []string{"etc/justforward", "etc/justforward-agent", "var/lib/justforward-agent", "var/log/justforward-agent", "run/justforward-agent"} {
		if _, err := os.Stat(filepath.Join(root, dir)); !os.IsNotExist(err) {
			t.Fatalf("expected directory %s removed, got err=%v", dir, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "usr/local/bin/realm")); err != nil {
		t.Fatalf("expected /usr/local/bin/realm preserved (matching install-agent.sh), err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "etc/systemd/system/sshd.service")); err != nil {
		t.Fatalf("expected unrelated sshd.service preserved, err=%v", err)
	}

	wantOrder := []string{
		"fw:nft delete table inet justforward",
		"fw:nft delete table inet justforward_traffic",
		"fw:nft delete table inet justforward_connection_limits",
		"fw:iptables -t nat -D PREROUTING -p tcp --dport 8080 -m comment --comment jf-rule-101 -j DNAT --to-destination 1.1.1.1:80",
		"fw:iptables -t filter -D FORWARD -p tcp --dport 80 -m comment --comment jf-stat-101-in -j ACCEPT",
		"init:/bin/systemctl stop justforward-gost-legacy",
		"init:/bin/systemctl disable justforward-gost-legacy",
		"init:/bin/systemctl stop justforward-realm-8080",
		"init:/bin/systemctl disable justforward-realm-8080",
		"init:/bin/systemctl disable justforward-agent",
		"init:/bin/systemctl daemon-reload",
		"init:/bin/systemctl reset-failed justforward-agent",
		"init:/bin/systemctl stop --no-block justforward-agent",
		"exit",
	}
	if strings.Join(events, "\n") != strings.Join(wantOrder, "\n") {
		t.Fatalf("unexpected uninstall command sequence:\ngot:\n%s\n\nwant:\n%s", strings.Join(events, "\n"), strings.Join(wantOrder, "\n"))
	}
}

func TestPerformAgentUninstallOpenRCSysVAndContainerModes(t *testing.T) {
	t.Run("openrc", func(t *testing.T) {
		resetAgentUninstallTestHooks(t)
		root := t.TempDir()
		uninstallRootDir = root
		uninstallExitDelay = 0
		uninstallTeardownFn = func() {}

		seedFileForUninstallTest(t, filepath.Join(root, "etc/init.d/justforward-agent"), 0755)
		seedFileForUninstallTest(t, filepath.Join(root, "etc/conf.d/justforward-agent"), 0644)
		seedFileForUninstallTest(t, filepath.Join(root, "usr/local/bin/justforward-agent"), 0755)

		detectAgentInitSystemFn = func() (agentServiceManagerKind, string) {
			return serviceManagerOpenRC, "/sbin/rc-service"
		}
		uninstallLookPathFn = func(name string) (string, error) {
			if name == "rc-update" {
				return "/sbin/rc-update", nil
			}
			return "", errors.New("not found")
		}
		var steps []string
		uninstallRunCmdFn = func(_ context.Context, bin string, args ...string) ([]byte, error) {
			if (len(args) > 0 && args[0] == "del") || (len(args) >= 2 && args[1] == "zap") {
				if _, err := os.Stat(filepath.Join(root, "etc/init.d/justforward-agent")); err != nil {
					t.Errorf("OpenRC %v must run before /etc/init.d/justforward-agent removal: %v", args, err)
				}
			}
			steps = append(steps, bin+" "+strings.Join(args, " "))
			return nil, nil
		}
		uninstallDetachedCmdFn = func(bin string, args ...string) error {
			steps = append(steps, "detached:"+bin+" "+strings.Join(args, " "))
			return nil
		}
		exitProcessFn = func(code int) {
			steps = append(steps, "exit")
		}

		performAgentUninstall()

		for _, rel := range []string{"etc/init.d/justforward-agent", "etc/conf.d/justforward-agent", "usr/local/bin/justforward-agent"} {
			if _, err := os.Stat(filepath.Join(root, rel)); !os.IsNotExist(err) {
				t.Fatalf("expected %s removed, err=%v", rel, err)
			}
		}
		want := []string{
			"/sbin/rc-update del justforward-agent default",
			"/sbin/rc-service justforward-agent zap",
			"exit",
		}
		if strings.Join(steps, "|") != strings.Join(want, "|") {
			t.Fatalf("got steps %v, want %v", steps, want)
		}
	})

	t.Run("sysv", func(t *testing.T) {
		resetAgentUninstallTestHooks(t)
		root := t.TempDir()
		uninstallRootDir = root
		uninstallExitDelay = 0
		uninstallTeardownFn = func() {}

		initScript := filepath.Join(root, "etc/init.d/justforward-agent")
		seedFileForUninstallTest(t, initScript, 0755)
		detectAgentInitSystemFn = func() (agentServiceManagerKind, string) {
			return serviceManagerSysV, initScript
		}
		uninstallLookPathFn = func(name string) (string, error) {
			switch name {
			case "update-rc.d":
				return "/usr/sbin/update-rc.d", nil
			case "chkconfig":
				return "/sbin/chkconfig", nil
			default:
				return "", errors.New("not found")
			}
		}
		var steps []string
		uninstallRunCmdFn = func(_ context.Context, bin string, args ...string) ([]byte, error) {
			steps = append(steps, bin+" "+strings.Join(args, " "))
			return nil, nil
		}
		uninstallDetachedCmdFn = func(bin string, args ...string) error {
			steps = append(steps, "detached:"+filepath.Base(bin)+" "+strings.Join(args, " "))
			return nil
		}
		exitProcessFn = func(code int) {
			steps = append(steps, "exit")
		}

		performAgentUninstall()

		if _, err := os.Stat(initScript); !os.IsNotExist(err) {
			t.Fatalf("expected SysV init script removed, err=%v", err)
		}
		want := []string{
			"/usr/sbin/update-rc.d -f justforward-agent remove",
			"/sbin/chkconfig justforward-agent off",
			"exit",
		}
		if strings.Join(steps, "|") != strings.Join(want, "|") {
			t.Fatalf("got steps %v, want %v", steps, want)
		}
	})

	t.Run("container foreground", func(t *testing.T) {
		resetAgentUninstallTestHooks(t)
		root := t.TempDir()
		uninstallRootDir = root
		uninstallExitDelay = 0
		uninstallTeardownFn = func() {}

		customExe := filepath.Join(root, "opt/custom/justforward-agent")
		seedFileForUninstallTest(t, customExe, 0755)
		seedFileForUninstallTest(t, customExe+".bak", 0755)
		detectAgentInitSystemFn = func() (agentServiceManagerKind, string) {
			return serviceManagerNone, ""
		}
		resolveSelfExecutablePath = func() (string, error) {
			return customExe, nil
		}
		exited := atomic.Int32{}
		exitProcessFn = func(code int) {
			exited.Add(1)
		}

		performAgentUninstall()

		if exited.Load() != 1 {
			t.Fatalf("expected exitProcessFn called once, got %d", exited.Load())
		}
		if _, err := os.Stat(customExe); !os.IsNotExist(err) {
			t.Fatalf("expected foreground executable removed, err=%v", err)
		}
		if _, err := os.Stat(customExe + ".bak"); !os.IsNotExist(err) {
			t.Fatalf("expected foreground backup removed, err=%v", err)
		}
	})
}

func TestHandleAgentUninstallDeduplicatesConcurrentRequests(t *testing.T) {
	resetAgentUninstallTestHooks(t)
	root := t.TempDir()
	uninstallRootDir = root
	uninstallExitDelay = 0
	uninstallTeardownFn = func() {}
	detectAgentInitSystemFn = func() (agentServiceManagerKind, string) {
		return serviceManagerNone, ""
	}
	resolveSelfExecutablePath = func() (string, error) { return "", errors.New("none") }

	done := make(chan struct{}, 4)
	var runs atomic.Int32
	exitProcessFn = func(int) {
		runs.Add(1)
		done <- struct{}{}
	}

	handleAgentUninstall(nil)
	handleAgentUninstall(&agentUninstallDirective{Requested: false})
	if runs.Load() != 0 {
		t.Fatal("unrequested directive must not trigger uninstall")
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			handleAgentUninstall(&agentUninstallDirective{Requested: true, Reason: "host-deleted"})
		}()
	}
	wg.Wait()

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for handleAgentUninstall")
	}
	time.Sleep(30 * time.Millisecond)
	if runs.Load() != 1 {
		t.Fatalf("expected performAgentUninstall to execute exactly once, got %d", runs.Load())
	}
}

func TestPerformAgentUninstallReclaimsAdoptedAndOrphanedManagedProcesses(t *testing.T) {
	resetAgentUninstallTestHooks(t)

	root := t.TempDir()
	uninstallRootDir = root
	uninstallExitDelay = 0
	forwardExecCommand = func(_ context.Context, _ string, _ ...string) ([]byte, error) {
		return nil, nil
	}
	detectAgentInitSystemFn = func() (agentServiceManagerKind, string) {
		return serviceManagerNone, ""
	}
	resolveSelfExecutablePath = func() (string, error) {
		return "", errors.New("none")
	}
	exitProcessFn = func(int) {}

	var mu sync.Mutex
	alive := map[int]bool{
		41001: true, // seamlessly adopted shared justforward-runtime
		41002: true, // orphaned jailed realm
		41003: true, // orphaned managed socat
		41998: true, // unrelated Docker socket TCP->UNIX socat relay (must NOT be killed)
		41999: true, // unrelated UNIX-LISTEN socat process (must NOT be killed)
	}
	killed := map[int]bool{}

	listOSProcessesFn = func() []osProcessEntry {
		return []osProcessEntry{
			{
				PID:  41001,
				Exe:  "/usr/local/bin/justforward-runtime",
				Args: []string{"/usr/local/bin/justforward-runtime", "-C", runtimeConfigPath},
			},
			{
				PID:  41002,
				Exe:  "/usr/local/bin/realm",
				Args: []string{"/usr/local/bin/realm", "-c", "/etc/justforward/realm/realm-9090-tcp.toml"},
			},
			{
				PID:  41003,
				Exe:  "/usr/bin/socat",
				Args: []string{"socat", "TCP4-LISTEN:9091,fork,reuseaddr", "TCP:127.0.0.1:80"},
			},
			{
				PID:  41998,
				Exe:  "/usr/bin/socat",
				Args: []string{"socat", "TCP4-LISTEN:2375,fork,reuseaddr", "UNIX-CONNECT:/var/run/docker.sock"},
			},
			{
				PID:  41999,
				Exe:  "/usr/bin/socat",
				Args: []string{"socat", "UNIX-LISTEN:/tmp/unrelated.sock,fork", "STDIO"},
			},
		}
	}
	isOrphanPIDAliveFn = func(pid int) bool {
		mu.Lock()
		defer mu.Unlock()
		return alive[pid]
	}
	killOrphanPIDFn = func(pid int, _ syscall.Signal) error {
		mu.Lock()
		defer mu.Unlock()
		killed[pid] = true
		delete(alive, pid)
		return nil
	}

	performAgentUninstall()

	mu.Lock()
	defer mu.Unlock()
	for _, wantKilled := range []int{41001, 41002, 41003} {
		if !killed[wantKilled] {
			t.Fatalf("expected adopted/orphaned managed process pid=%d to be terminated during uninstall", wantKilled)
		}
	}
	for _, wantKept := range []int{41998, 41999} {
		if killed[wantKept] {
			t.Fatalf("unrelated process pid=%d must not be killed during uninstall", wantKept)
		}
	}
}

func TestSelfUpgradeSwapsAndRollsBackRealmBinary(t *testing.T) {
	resetSelfUpgradeTestHooks(t)

	agentPayload := makeMinimalValidLinuxELF(t, runtime.GOARCH)
	realmPayload := append(makeMinimalValidLinuxELF(t, runtime.GOARCH), []byte("justforward-realm-new")...)
	agentSum := sha256.Sum256(agentPayload)
	realmSum := sha256.Sum256(realmPayload)
	agentAsset := "justforward-agent-linux-" + runtime.GOARCH
	realmAsset := "realm-" + runtime.GOARCH
	sumsBody := hex.EncodeToString(agentSum[:]) + "  " + agentAsset + "\n" +
		hex.EncodeToString(realmSum[:]) + "  " + realmAsset + "\n"

	releaseServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/download/v2.2.0/SHA256SUMS":
			_, _ = w.Write([]byte(sumsBody))
		case "/releases/download/v2.2.0/" + agentAsset:
			_, _ = w.Write(agentPayload)
		case "/releases/download/v2.2.0/" + realmAsset:
			_, _ = w.Write(realmPayload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer releaseServer.Close()

	tmp := t.TempDir()
	agentDest := filepath.Join(tmp, "justforward-agent")
	realmDest := filepath.Join(tmp, "realm")
	if err := os.WriteFile(agentDest, []byte("old-agent"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(realmDest, []byte("old-realm"), 0755); err != nil {
		t.Fatal(err)
	}

	upgradeReleaseRepoURL = releaseServer.URL
	upgradeBinaryDestPath = agentDest
	upgradeRuntimeDestPath = ""
	upgradeRealmDestPath = realmDest
	upgradeHTTPClientFn = func(time.Duration) *http.Client { return releaseServer.Client() }
	verifyCalled := atomic.Int32{}
	upgradeRealmVerifyFn = func(binPath string) error {
		verifyCalled.Add(1)
		return nil
	}

	// 1. Restart failure must roll back both agent and realm binaries cleanly.
	upgradeServiceRestart = func() error { return errors.New("restart boom") }
	if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.2.0"}); err == nil {
		t.Fatal("expected performSelfUpgrade to fail on restart error")
	}
	if verifyCalled.Load() != 1 {
		t.Fatalf("expected realm verify to run once, got %d", verifyCalled.Load())
	}
	if got, _ := os.ReadFile(realmDest); string(got) != "old-realm" {
		t.Fatalf("realm binary not rolled back after restart failure: got %q", string(got))
	}

	// 2. Successful restart swaps both agent and realm binaries and cleans .bak.
	upgradeServiceRestart = func() error { return nil }
	if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.2.0"}); err != nil {
		t.Fatalf("performSelfUpgrade failed: %v", err)
	}
	if got, _ := os.ReadFile(realmDest); string(got) != string(realmPayload) {
		t.Fatalf("realm binary not swapped to upgraded payload")
	}
	if _, err := os.Stat(realmDest + ".bak"); !os.IsNotExist(err) {
		t.Fatalf("expected realm .bak to be removed after restart, err=%v", err)
	}
}

func TestSelfUpgradeDivergentHashMirrorFallback(t *testing.T) {
	if _, err := resolveAgentAssetArch(runtime.GOARCH); err != nil {
		t.Skipf("host GOARCH %s not a Linux release arch", runtime.GOARCH)
	}

	agentAsset := "justforward-agent-linux-" + runtime.GOARCH
	runtimeAsset := "gost-" + runtime.GOARCH

	agentPayloadA := append(makeMinimalValidLinuxELF(t, runtime.GOARCH), []byte("mirror-a-agent-build")...)
	runtimePayloadA := append(makeMinimalValidLinuxELF(t, runtime.GOARCH), []byte("mirror-a-gost-build")...)
	agentSumA := sha256.Sum256(agentPayloadA)
	runtimeSumA := sha256.Sum256(runtimePayloadA)
	sumsBodyA := hex.EncodeToString(agentSumA[:]) + "  " + agentAsset + "\n" +
		hex.EncodeToString(runtimeSumA[:]) + "  " + runtimeAsset + "\n"

	agentPayloadB := append(makeMinimalValidLinuxELF(t, runtime.GOARCH), []byte("mirror-b-independent-ci-agent-build")...)
	runtimePayloadB := append(makeMinimalValidLinuxELF(t, runtime.GOARCH), []byte("mirror-b-independent-ci-gost-build")...)
	agentSumB := sha256.Sum256(agentPayloadB)
	runtimeSumB := sha256.Sum256(runtimePayloadB)
	sumsBodyB := hex.EncodeToString(agentSumB[:]) + "  " + agentAsset + "\n" +
		hex.EncodeToString(runtimeSumB[:]) + "  " + runtimeAsset + "\n"

	t.Run("divergent-hash fallback mirror verifies against its own cached SHA256SUMS", func(t *testing.T) {
		resetSelfUpgradeTestHooks(t)

		var cnbBinHits, cnbRuntimeHits, ghSumsServed, ghBinHits, ghRuntimeHits atomic.Int32
		var ghSumsCalls atomic.Int32

		ghServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/releases/download/v2.7.0/SHA256SUMS":
				if ghSumsCalls.Add(1) == 1 {
					// Delay initial race attempt so CNB wins the SHA256SUMS race.
					select {
					case <-time.After(150 * time.Millisecond):
					case <-r.Context().Done():
						return
					}
				}
				if r.Context().Err() != nil {
					return
				}
				ghSumsServed.Add(1)
				_, _ = w.Write([]byte(sumsBodyB))
			case "/releases/download/v2.7.0/" + agentAsset:
				ghBinHits.Add(1)
				_, _ = w.Write(agentPayloadB)
			case "/releases/download/v2.7.0/" + runtimeAsset:
				ghRuntimeHits.Add(1)
				_, _ = w.Write(runtimePayloadB)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer ghServer.Close()

		cnbServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/-/releases/download/v2.7.0/SHA256SUMS":
				_, _ = w.Write([]byte(sumsBodyA))
			case "/-/releases/download/v2.7.0/" + agentAsset:
				cnbBinHits.Add(1)
				w.WriteHeader(http.StatusBadGateway)
			case "/-/releases/download/v2.7.0/" + runtimeAsset:
				cnbRuntimeHits.Add(1)
				w.WriteHeader(http.StatusBadGateway)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer cnbServer.Close()

		tmp := t.TempDir()
		agentDest := filepath.Join(tmp, "justforward-agent")
		runtimeDest := filepath.Join(tmp, "justforward-runtime")
		upgradeReleaseRepoURL = ghServer.URL
		upgradeCnbRepoURL = cnbServer.URL
		upgradeBinaryDestPath = agentDest
		upgradeRuntimeDestPath = runtimeDest
		upgradeRealmDestPath = ""
		upgradeHTTPClientFn = func(time.Duration) *http.Client { return &http.Client{Timeout: 10 * time.Second} }
		upgradeRuntimeVerifyFn = func(string) error { return nil }
		restarted := atomic.Int32{}
		upgradeServiceRestart = func() error {
			restarted.Add(1)
			return nil
		}

		if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.7.0"}); err != nil {
			t.Fatalf("performSelfUpgrade failed on divergent-hash fallback mirror: %v", err)
		}
		if restarted.Load() != 1 {
			t.Fatalf("expected restart once, got %d", restarted.Load())
		}
		if cnbBinHits.Load() != 1 || ghBinHits.Load() != 1 || cnbRuntimeHits.Load() != 1 || ghRuntimeHits.Load() != 1 {
			t.Fatalf("unexpected mirror hits: cnbBin=%d ghBin=%d cnbRuntime=%d ghRuntime=%d",
				cnbBinHits.Load(), ghBinHits.Load(), cnbRuntimeHits.Load(), ghRuntimeHits.Load())
		}
		if ghSumsServed.Load() != 1 {
			t.Fatalf("expected fallback mirror SHA256SUMS to be fetched once and cached, got %d", ghSumsServed.Load())
		}
		if got, err := os.ReadFile(agentDest); err != nil || string(got) != string(agentPayloadB) {
			t.Fatalf("installed agent binary mismatch: err=%v len=%d", err, len(got))
		}
		if got, err := os.ReadFile(runtimeDest); err != nil || string(got) != string(runtimePayloadB) {
			t.Fatalf("installed runtime binary mismatch: err=%v len=%d", err, len(got))
		}
	})

	t.Run("tampered binary on fallback mirror still fails closed", func(t *testing.T) {
		resetSelfUpgradeTestHooks(t)

		var ghSumsCalls atomic.Int32
		ghServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/releases/download/v2.7.1/SHA256SUMS":
				if ghSumsCalls.Add(1) == 1 {
					select {
					case <-time.After(150 * time.Millisecond):
					case <-r.Context().Done():
						return
					}
				}
				_, _ = w.Write([]byte(sumsBodyB))
			case "/releases/download/v2.7.1/" + agentAsset:
				_, _ = w.Write(append(makeMinimalValidLinuxELF(t, runtime.GOARCH), []byte("tampered-on-mirror-b")...))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer ghServer.Close()

		cnbServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/-/releases/download/v2.7.1/SHA256SUMS":
				_, _ = w.Write([]byte(sumsBodyA))
			case "/-/releases/download/v2.7.1/" + agentAsset:
				w.WriteHeader(http.StatusBadGateway)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer cnbServer.Close()

		dest := filepath.Join(t.TempDir(), "justforward-agent")
		upgradeReleaseRepoURL = ghServer.URL
		upgradeCnbRepoURL = cnbServer.URL
		upgradeBinaryDestPath = dest
		upgradeRuntimeDestPath = ""
		upgradeRealmDestPath = ""
		upgradeHTTPClientFn = func(time.Duration) *http.Client { return &http.Client{Timeout: 10 * time.Second} }
		restarted := atomic.Int32{}
		upgradeServiceRestart = func() error {
			restarted.Add(1)
			return nil
		}

		if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.7.1"}); err == nil {
			t.Fatal("expected tampered binary on fallback mirror to fail closed")
		}
		if restarted.Load() != 0 {
			t.Fatal("failed fallback upgrade must not restart service")
		}
		if _, err := os.Stat(dest); !os.IsNotExist(err) {
			t.Fatalf("failed fallback upgrade must not write destination binary, err=%v", err)
		}
	})

	t.Run("unavailable SHA256SUMS on fallback mirror fails closed without trusting primary hash", func(t *testing.T) {
		resetSelfUpgradeTestHooks(t)

		var ghBinHits atomic.Int32
		ghServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/releases/download/v2.7.2/SHA256SUMS":
				w.WriteHeader(http.StatusServiceUnavailable)
			case "/releases/download/v2.7.2/" + agentAsset:
				ghBinHits.Add(1)
				_, _ = w.Write(agentPayloadA)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer ghServer.Close()

		cnbServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/-/releases/download/v2.7.2/SHA256SUMS":
				_, _ = w.Write([]byte(sumsBodyA))
			case "/-/releases/download/v2.7.2/" + agentAsset:
				w.WriteHeader(http.StatusBadGateway)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer cnbServer.Close()

		dest := filepath.Join(t.TempDir(), "justforward-agent")
		upgradeReleaseRepoURL = ghServer.URL
		upgradeCnbRepoURL = cnbServer.URL
		upgradeBinaryDestPath = dest
		upgradeRuntimeDestPath = ""
		upgradeRealmDestPath = ""
		upgradeHTTPClientFn = func(time.Duration) *http.Client { return &http.Client{Timeout: 10 * time.Second} }
		upgradeServiceRestart = func() error { return nil }

		if err := performSelfUpgrade(Config{}, &agentUpgrade{TargetVersion: "v2.7.2"}); err == nil {
			t.Fatal("expected missing SHA256SUMS on fallback mirror to fail closed")
		}
		if ghBinHits.Load() != 0 {
			t.Fatalf("expected fallback binary not to be downloaded when fallback SHA256SUMS fails, got %d hits", ghBinHits.Load())
		}
	})
}
