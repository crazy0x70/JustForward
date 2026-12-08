package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"debug/elf"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	agentBinaryPath   = "/usr/local/bin/justforward-agent"
	runtimeBinaryPath = "/usr/local/bin/justforward-runtime"
	agentServiceName  = "justforward-agent"
)

const (
	defaultAgentReleaseRepoURL = "https://github.com/crazy0x70/JustForward"
	maxAgentBinaryBytes        = 128 << 20 // 128 MiB safety cap
	maxChecksumsFileBytes      = 1 << 20   // 1 MiB safety cap
)

var safeReleaseVersionPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

type agentUninstallDirective struct {
	Requested bool   `json:"requested"`
	Reason    string `json:"reason,omitempty"`
}

type foregroundUpgradeRollback struct {
	agentDest          string
	agentBackup        string
	agentHadExisting   bool
	runtimeDest        string
	runtimeBackup      string
	runtimeHadExisting bool
}

var (
	upgradeStateMu            sync.Mutex
	uninstallStarted          int32
	upgradeReleaseRepoURL     = defaultAgentReleaseRepoURL
	upgradeBinaryDestPath     = agentBinaryPath
	upgradeRuntimeDestPath    = runtimeBinaryPath
	upgradeServiceRestart     = restartAgentServiceNative
	upgradeHTTPClientFn       = newDefaultUpgradeHTTPClient
	upgradeRuntimeVerifyFn    = verifyStagedRuntimeBinaryDefault
	resolveSelfExecutablePath = os.Executable
	detectAgentInitSystemFn   = detectAgentInitSystem
	uninstallRootDir          = "/"
	uninstallTeardownFn       = teardownAllManagedForwarding
	uninstallLookPathFn       = exec.LookPath
	uninstallRunCmdFn         = runDirectCommand
	uninstallDetachedCmdFn    = startDetachedServiceCommand
	exitProcessFn             = os.Exit
	uninstallExitDelay        = 200 * time.Millisecond
	upgradeForegroundMu       sync.Mutex
	upgradeForegroundReexec   func(string) error
	foregroundReexecTriggered bool
	pendingForegroundRollback *foregroundUpgradeRollback
)

func setForegroundReexecHandler(fn func(string) error) {
	upgradeForegroundMu.Lock()
	upgradeForegroundReexec = fn
	upgradeForegroundMu.Unlock()
}

func resolveAgentUpgradeDestPath() string {
	override := strings.TrimSpace(upgradeBinaryDestPath)
	if override != "" && override != agentBinaryPath {
		return override
	}
	kind, _ := detectAgentInitSystemFn()
	if kind == serviceManagerNone && resolveSelfExecutablePath != nil {
		if exePath, err := resolveSelfExecutablePath(); err == nil && strings.TrimSpace(exePath) != "" {
			if resolved, symErr := filepath.EvalSymlinks(exePath); symErr == nil && strings.TrimSpace(resolved) != "" {
				exePath = resolved
			}
			cleanExe := filepath.Clean(exePath)
			if !(isNamedAgentInstance() && cleanExe == filepath.Clean(primaryAgentBinaryPath)) {
				return cleanExe
			}
		}
	}
	if override != "" {
		return override
	}
	return agentBinaryPath
}

func cleanupStaleUpgradeBackups() {
	seen := map[string]bool{}
	for _, base := range []string{resolveAgentUpgradeDestPath(), agentBinaryPath, runtimeBinaryPath} {
		base = strings.TrimSpace(base)
		if base == "" {
			continue
		}
		bak := base + ".bak"
		if seen[bak] {
			continue
		}
		seen[bak] = true
		_ = os.Remove(bak)
	}
}

func rollbackPendingForegroundUpgrade() {
	upgradeForegroundMu.Lock()
	rb := pendingForegroundRollback
	pendingForegroundRollback = nil
	foregroundReexecTriggered = false
	upgradeForegroundMu.Unlock()
	if rb == nil {
		return
	}
	if rollbackSwappedExecutable(rb.agentDest, rb.agentBackup, rb.agentHadExisting) && rb.agentBackup != "" {
		_ = os.Remove(rb.agentBackup)
	}
	if rb.runtimeDest != "" && (rb.runtimeHadExisting || rb.runtimeBackup != "") {
		if rollbackSwappedExecutable(rb.runtimeDest, rb.runtimeBackup, rb.runtimeHadExisting) && rb.runtimeBackup != "" {
			_ = os.Remove(rb.runtimeBackup)
		}
	}
}

func normalizeUpgradeGithubAccelerator(raw string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" || strings.ContainsAny(trimmed, " \t\r\n") {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	if !strings.EqualFold(parsed.Scheme, "http") && !strings.EqualFold(parsed.Scheme, "https") {
		return ""
	}
	if parsed.Host == "" || parsed.Hostname() == "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return ""
	}
	return trimmed
}

func parseCnbUpgradeMirrorBase(normalizedAccel string) (string, string, bool) {
	parsed, err := url.Parse(normalizedAccel)
	if err != nil {
		return "", "", false
	}
	host := strings.ToLower(parsed.Hostname())
	if host != "cnb.cool" && host != "cnb.build" {
		return "", "", false
	}
	origin := parsed.Scheme + "://" + parsed.Host
	rawPath := strings.Split(strings.Trim(parsed.Path, "/"), "/-/")[0]
	var parts []string
	for _, seg := range strings.Split(rawPath, "/") {
		if seg != "" {
			parts = append(parts, seg)
		}
	}
	slug := ""
	if len(parts) >= 2 {
		repo := strings.TrimSuffix(parts[1], ".git")
		if parts[0] != "" && repo != "" {
			slug = parts[0] + "/" + repo
		}
	} else if len(parts) == 0 {
		if repoParsed, err := url.Parse(strings.TrimRight(strings.TrimSpace(upgradeReleaseRepoURL), "/")); err == nil {
			repoParts := strings.Split(strings.Trim(repoParsed.Path, "/"), "/")
			if len(repoParts) >= 2 && repoParts[0] != "" && repoParts[1] != "" {
				slug = repoParts[0] + "/" + strings.TrimSuffix(repoParts[1], ".git")
			}
		}
		if slug == "" {
			slug = "crazy0x70/JustForward"
		}
	}
	if slug == "" {
		return "", "", false
	}
	return origin + "/" + slug, strings.ToLower(slug), true
}

func applyUpgradeGithubAccelerator(targetURL, accel string) string {
	target := strings.TrimSpace(targetURL)
	normalizedAccel := normalizeUpgradeGithubAccelerator(accel)
	if normalizedAccel == "" || target == "" {
		return target
	}
	if target == normalizedAccel || strings.HasPrefix(target, normalizedAccel+"/") {
		return target
	}
	repoBase := strings.TrimRight(strings.TrimSpace(upgradeReleaseRepoURL), "/")
	if cnbBase, cnbSlugLower, ok := parseCnbUpgradeMirrorBase(normalizedAccel); ok {
		if repoBase != "" && strings.HasPrefix(target, repoBase+"/releases/download/") {
			return cnbBase + "/-/releases/download/" + strings.TrimPrefix(target, repoBase+"/releases/download/")
		}
		if parsed, err := url.Parse(target); err == nil &&
			strings.EqualFold(parsed.Hostname(), "github.com") {
			trimmedPath := strings.TrimPrefix(parsed.Path, "/")
			if idx := strings.Index(trimmedPath, "/releases/download/"); idx > 0 {
				slug := strings.ToLower(strings.TrimSuffix(trimmedPath[:idx], ".git"))
				if slug == cnbSlugLower {
					return cnbBase + "/-/releases/download/" + trimmedPath[idx+len("/releases/download/"):]
				}
			}
		}
		return target
	}
	matchesRepo := repoBase != "" && strings.HasPrefix(target, repoBase+"/")
	matchesGithubHost := false
	if !matchesRepo {
		if parsed, err := url.Parse(target); err == nil &&
			(strings.EqualFold(parsed.Scheme, "http") || strings.EqualFold(parsed.Scheme, "https")) {
			host := strings.ToLower(parsed.Hostname())
			matchesGithubHost = host == "github.com" ||
				strings.HasSuffix(host, ".github.com") ||
				host == "githubusercontent.com" ||
				strings.HasSuffix(host, ".githubusercontent.com")
		}
	}
	if matchesRepo || matchesGithubHost {
		return normalizedAccel + "/" + target
	}
	return target
}

func newDefaultUpgradeHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:       timeout,
		Transport:     agentSyncHTTPClient.Transport,
		CheckRedirect: checkReleaseUpgradeRedirect,
	}
}

func checkReleaseUpgradeRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return errors.New("too many redirects")
	}
	if len(via) == 0 || via[0] == nil || via[0].URL == nil || req == nil || req.URL == nil {
		return errors.New("invalid redirect request")
	}
	if !strings.EqualFold(req.URL.Scheme, "http") && !strings.EqualFold(req.URL.Scheme, "https") {
		return fmt.Errorf("refusing upgrade redirect to unsupported scheme %q", req.URL.Scheme)
	}
	orig := via[0].URL
	prev := via[len(via)-1].URL
	if (strings.EqualFold(orig.Scheme, "https") || (prev != nil && strings.EqualFold(prev.Scheme, "https"))) &&
		!strings.EqualFold(req.URL.Scheme, "https") {
		return fmt.Errorf("refusing upgrade redirect scheme downgrade from https to %q", req.URL.Scheme)
	}
	if req.Header != nil {
		req.Header.Del("Authorization")
	}
	return nil
}

// selfUpgrade downloads the target agent binary and SHA256SUMS from GitHub
// Releases (with optional GitHub accelerator + direct fallback, ignoring any
// panelUrl field in the directive and never sending the Agent Bearer token),
// verifies SHA-256 fail-closed and ELF magic/arch in Go, atomically swaps the
// binary (0755) with rollback backup, and restarts the service via fixed
// OpenRC/systemd/SysV exec.Command (no shell, no install.sh).
func selfUpgrade(cfg Config, up *agentUpgrade) {
	if up == nil {
		return
	}
	if !tryAcquireSelfUpgradeLock(time.Now()) {
		return
	}

	go func() {
		if err := performSelfUpgrade(cfg, up); err != nil {
			logf("self-upgrade failed target=%s release=%s err=%v", strings.TrimSpace(up.TargetVersion), strings.TrimSpace(up.ReleaseVersion), err)
			releaseSelfUpgradeLock()
		}
	}()
}

func tryAcquireSelfUpgradeLock(now time.Time) bool {
	upgradeStateMu.Lock()
	defer upgradeStateMu.Unlock()
	if atomic.LoadInt32(&upgradeStarted) != 0 {
		startedUnix := atomic.LoadInt64(&upgradeStartedAt)
		if startedUnix <= 0 {
			logf("self-upgrade already in progress, ignoring duplicate request")
			return false
		}
		startedAt := time.Unix(startedUnix, 0)
		if now.Sub(startedAt) < selfUpgradeLockTimeout {
			logf("self-upgrade already started at %s, ignoring duplicate request", startedAt.Format(time.RFC3339))
			return false
		}
		logf("self-upgrade lock expired after %s, allowing retry", now.Sub(startedAt).Round(time.Second))
	}
	atomic.StoreInt32(&upgradeStarted, 1)
	atomic.StoreInt64(&upgradeStartedAt, now.Unix())
	return true
}

func releaseSelfUpgradeLock() {
	upgradeStateMu.Lock()
	atomic.StoreInt32(&upgradeStarted, 0)
	atomic.StoreInt64(&upgradeStartedAt, 0)
	upgradeStateMu.Unlock()
}

func resolveUpgradeAssetVersion(up *agentUpgrade) (string, error) {
	if up == nil {
		return "", errors.New("missing upgrade directive")
	}
	ver := strings.TrimSpace(up.ReleaseVersion)
	if ver == "" {
		ver = strings.TrimSpace(up.TargetVersion)
	}
	if ver == "" {
		return "", errors.New("upgrade version is empty")
	}
	if !safeReleaseVersionPattern.MatchString(ver) || strings.Contains(ver, "..") {
		return "", fmt.Errorf("unsafe upgrade version %q", ver)
	}
	return ver, nil
}

func resolveAgentAssetArch(goarch string) (string, error) {
	switch goarch {
	case "amd64", "arm64":
		return goarch, nil
	default:
		return "", fmt.Errorf("unsupported agent architecture %q", goarch)
	}
}

func performSelfUpgrade(cfg Config, up *agentUpgrade) error {
	_ = cfg
	version, err := resolveUpgradeAssetVersion(up)
	if err != nil {
		return err
	}
	arch, err := resolveAgentAssetArch(runtime.GOARCH)
	if err != nil {
		return err
	}
	tag := "v" + strings.TrimPrefix(version, "v")
	repoURL := strings.TrimRight(strings.TrimSpace(upgradeReleaseRepoURL), "/")
	if repoURL == "" {
		repoURL = defaultAgentReleaseRepoURL
	}
	assetName := fmt.Sprintf("justforward-agent-linux-%s", arch)
	runtimeAssetName := fmt.Sprintf("gost-%s", arch)
	directBaseURL := fmt.Sprintf("%s/releases/download/%s", repoURL, url.PathEscape(tag))
	directSumsURL := directBaseURL + "/SHA256SUMS"
	directBinURL := directBaseURL + "/" + url.PathEscape(assetName)
	accel := normalizeUpgradeGithubAccelerator(up.GithubAccelerator)

	logf("self-upgrade starting version=%s tag=%s asset=%s repo=%s accelerator=%t", version, tag, assetName, repoURL, accel != "")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	expectedHash, expectedRuntimeHash, err := downloadAndParseReleaseChecksums(ctx, directSumsURL, accel, assetName, runtimeAssetName)
	if err != nil {
		return err
	}

	binCandidates := buildReleaseDownloadCandidates(directBinURL, accel)
	binBytes, err := downloadAndVerifyReleaseCandidates(ctx, binCandidates, assetName, expectedHash, arch)
	if err != nil {
		return err
	}

	runtimeDestPath := strings.TrimSpace(upgradeRuntimeDestPath)
	var runtimeBytes []byte
	if expectedRuntimeHash != "" && runtimeDestPath != "" {
		currentRuntimeHash, hashErr := fileSHA256Hex(runtimeDestPath)
		if hashErr != nil || !strings.EqualFold(currentRuntimeHash, expectedRuntimeHash) {
			directRuntimeURL := directBaseURL + "/" + url.PathEscape(runtimeAssetName)
			runtimeCandidates := buildReleaseDownloadCandidates(directRuntimeURL, accel)
			runtimeBytes, err = downloadAndVerifyReleaseCandidates(ctx, runtimeCandidates, runtimeAssetName, expectedRuntimeHash, arch)
			if err != nil {
				return err
			}
			if upgradeRuntimeVerifyFn != nil {
				if err := verifyStagedRuntimeBytes(filepath.Dir(runtimeDestPath), runtimeBytes, upgradeRuntimeVerifyFn); err != nil {
					return fmt.Errorf("runtime self-check failed for %s: %w", runtimeAssetName, err)
				}
			}
		}
	}

	var runtimeBackupPath string
	var hadExistingRuntime bool
	if len(runtimeBytes) > 0 {
		runtimeBackupPath = runtimeDestPath + ".bak"
		hadExistingRuntime, err = backupExistingExecutable(runtimeDestPath, runtimeBackupPath)
		if err != nil {
			return fmt.Errorf("backup existing runtime %s: %w", runtimeDestPath, err)
		}
		if err := atomicSwapExecutable(runtimeDestPath, runtimeBytes); err != nil {
			_ = os.Remove(runtimeBackupPath)
			return fmt.Errorf("swap runtime %s: %w", runtimeDestPath, err)
		}
		logf("self-upgrade verified & swapped runtime=%s sha256=%s", runtimeDestPath, expectedRuntimeHash[:16])
	}

	destPath := resolveAgentUpgradeDestPath()
	backupPath := destPath + ".bak"
	hadExisting, err := backupExistingExecutable(destPath, backupPath)
	if err != nil {
		if len(runtimeBytes) > 0 {
			if rollbackSwappedExecutable(runtimeDestPath, runtimeBackupPath, hadExistingRuntime) && runtimeBackupPath != "" {
				_ = os.Remove(runtimeBackupPath)
			}
		}
		return fmt.Errorf("backup existing binary %s: %w", destPath, err)
	}
	if err := atomicSwapExecutable(destPath, binBytes); err != nil {
		_ = os.Remove(backupPath)
		if len(runtimeBytes) > 0 {
			if rollbackSwappedExecutable(runtimeDestPath, runtimeBackupPath, hadExistingRuntime) && runtimeBackupPath != "" {
				_ = os.Remove(runtimeBackupPath)
			}
		}
		return fmt.Errorf("swap binary %s: %w", destPath, err)
	}

	upgradeForegroundMu.Lock()
	foregroundReexecTriggered = false
	pendingForegroundRollback = &foregroundUpgradeRollback{
		agentDest:          destPath,
		agentBackup:        backupPath,
		agentHadExisting:   hadExisting,
		runtimeDest:        runtimeDestPath,
		runtimeBackup:      runtimeBackupPath,
		runtimeHadExisting: hadExistingRuntime && len(runtimeBytes) > 0,
	}
	if len(runtimeBytes) == 0 {
		pendingForegroundRollback.runtimeDest = ""
		pendingForegroundRollback.runtimeBackup = ""
		pendingForegroundRollback.runtimeHadExisting = false
	}
	upgradeForegroundMu.Unlock()

	logf("self-upgrade verified & swapped binary=%s sha256=%s; restarting service", destPath, expectedHash[:16])
	if err := upgradeServiceRestart(); err != nil {
		upgradeForegroundMu.Lock()
		pendingForegroundRollback = nil
		foregroundReexecTriggered = false
		upgradeForegroundMu.Unlock()
		if rollbackSwappedExecutable(destPath, backupPath, hadExisting) && backupPath != "" {
			_ = os.Remove(backupPath)
		}
		if len(runtimeBytes) > 0 {
			if rollbackSwappedExecutable(runtimeDestPath, runtimeBackupPath, hadExistingRuntime) && runtimeBackupPath != "" {
				_ = os.Remove(runtimeBackupPath)
			}
		}
		return fmt.Errorf("restart %s: %w", agentServiceName, err)
	}

	upgradeForegroundMu.Lock()
	reexecTriggered := foregroundReexecTriggered
	if !reexecTriggered {
		pendingForegroundRollback = nil
	}
	upgradeForegroundMu.Unlock()

	// For init-managed restarts (OpenRC/systemd/SysV), restart launch succeeded
	// so backups are no longer needed. For foreground syscall.Exec, keep .bak
	// until execReplaceProcess succeeds (or rolls back on failure).
	if !reexecTriggered {
		if backupPath != "" {
			_ = os.Remove(backupPath)
		}
		if runtimeBackupPath != "" {
			_ = os.Remove(runtimeBackupPath)
		}
	}
	return nil
}

func buildReleaseDownloadCandidates(directURL, accel string) []string {
	if accel != "" {
		accelURL := applyUpgradeGithubAccelerator(directURL, accel)
		if accelURL != "" && accelURL != directURL {
			return []string{accelURL, directURL}
		}
	}
	return []string{directURL}
}

func downloadAndParseReleaseChecksums(ctx context.Context, directSumsURL, accel, assetName, runtimeAssetName string) (string, string, error) {
	fetchAndParse := func(attemptCtx context.Context, targetURL string) (string, string, error) {
		sumsBytes, err := downloadReleaseAsset(attemptCtx, targetURL, maxChecksumsFileBytes)
		if err != nil {
			return "", "", fmt.Errorf("download SHA256SUMS: %w", err)
		}
		expectedHash, err := parseSHA256SumsEntry(sumsBytes, assetName)
		if err != nil {
			return "", "", fmt.Errorf("parse SHA256SUMS: %w", err)
		}
		expectedRuntimeHash, err := parseSHA256SumsEntryOptional(sumsBytes, runtimeAssetName)
		if err != nil {
			return "", "", fmt.Errorf("parse SHA256SUMS for %s: %w", runtimeAssetName, err)
		}
		return expectedHash, expectedRuntimeHash, nil
	}

	directCtx := ctx
	var directCancel context.CancelFunc
	if accel != "" {
		directCtx, directCancel = context.WithTimeout(ctx, 15*time.Second)
		defer directCancel()
	}
	expectedHash, expectedRuntimeHash, err := fetchAndParse(directCtx, directSumsURL)
	if err == nil {
		return expectedHash, expectedRuntimeHash, nil
	}
	if accel == "" {
		return "", "", err
	}
	accelSumsURL := applyUpgradeGithubAccelerator(directSumsURL, accel)
	if accelSumsURL == directSumsURL {
		return "", "", err
	}
	logf("self-upgrade direct SHA256SUMS failed (%v); falling back to github accelerator", err)
	accelHash, accelRuntimeHash, accelErr := fetchAndParse(ctx, accelSumsURL)
	if accelErr != nil {
		return "", "", fmt.Errorf("direct SHA256SUMS failed (%v); accelerator fallback failed: %w", err, accelErr)
	}
	return accelHash, accelRuntimeHash, nil
}

func downloadAndVerifyReleaseCandidates(ctx context.Context, candidates []string, assetName, expectedHash, arch string) ([]byte, error) {
	if len(candidates) == 0 {
		return nil, fmt.Errorf("no download URLs for %s", assetName)
	}
	var lastErr error
	for i, candidateURL := range candidates {
		data, err := downloadAndVerifyELF(ctx, candidateURL, assetName, expectedHash, arch)
		if err == nil {
			return data, nil
		}
		lastErr = err
		if i+1 < len(candidates) {
			logf("self-upgrade download candidate failed asset=%s url=%s err=%v; trying fallback", assetName, candidateURL, err)
		}
	}
	return nil, lastErr
}

func downloadAndVerifyELF(ctx context.Context, assetURL, assetName, expectedHash, arch string) ([]byte, error) {
	data, err := downloadReleaseAsset(ctx, assetURL, maxAgentBinaryBytes)
	if err != nil {
		return nil, fmt.Errorf("download %s: %w", assetName, err)
	}
	actualSum := sha256.Sum256(data)
	actualHash := hex.EncodeToString(actualSum[:])
	if !strings.EqualFold(actualHash, expectedHash) {
		return nil, fmt.Errorf("SHA-256 mismatch for %s: expected=%s actual=%s", assetName, expectedHash, actualHash)
	}
	if err := verifyLinuxELFBinary(data, arch); err != nil {
		return nil, fmt.Errorf("ELF verification failed for %s: %w", assetName, err)
	}
	return data, nil
}

func fileSHA256Hex(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func verifyStagedRuntimeBinaryDefault(binPath string) error {
	if runtime.GOOS != "linux" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, binPath, "-V").CombinedOutput()
	if err != nil || !strings.Contains(string(out), "justforward-runtime ") {
		out2, err2 := exec.CommandContext(ctx, binPath, "--version").CombinedOutput()
		if err2 != nil || !strings.Contains(string(out2), "justforward-runtime ") {
			return fmt.Errorf("unexpected runtime version output (%v): %s", err, compactLogOutput(string(out)))
		}
	}
	helpCtx, helpCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer helpCancel()
	helpOut, _ := exec.CommandContext(helpCtx, binPath, "-h").CombinedOutput()
	lowerHelp := strings.ToLower(string(helpOut))
	if !strings.Contains(lowerHelp, "-l") || !strings.Contains(lowerHelp, "-f") {
		return errors.New("runtime help output missing required -L/-F flags")
	}
	return nil
}

func verifyStagedRuntimeBytes(dir string, data []byte, verifyFn func(string) error) error {
	if verifyFn == nil {
		return nil
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".justforward-runtime-verify-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0755); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return verifyFn(tmpPath)
}

func rollbackSwappedExecutable(destPath, backupPath string, hadExisting bool) bool {
	if destPath == "" {
		return true
	}
	if hadExisting {
		if rbErr := restoreExecutableBackup(backupPath, destPath); rbErr != nil {
			logf("self-upgrade rollback failed backup=%s dest=%s err=%v", backupPath, destPath, rbErr)
			return false
		}
		logf("self-upgrade rolled back binary=%s from %s after restart failure", destPath, backupPath)
		return true
	}
	if rmErr := os.Remove(destPath); rmErr != nil && !os.IsNotExist(rmErr) {
		return false
	}
	return true
}

func downloadReleaseAsset(ctx context.Context, targetURL string, maxBytes int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "JustForward-Agent/"+Version)

	client := upgradeHTTPClientFn(2 * time.Minute)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d from %s", resp.StatusCode, targetURL)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("asset exceeds max size (%d bytes)", maxBytes)
	}
	if len(data) == 0 {
		return nil, errors.New("downloaded asset is empty")
	}
	return data, nil
}

func parseSHA256SumsEntry(data []byte, assetName string) (string, error) {
	return parseSHA256SumsEntryWithRequired(data, assetName, true)
}

func parseSHA256SumsEntryOptional(data []byte, assetName string) (string, error) {
	return parseSHA256SumsEntryWithRequired(data, assetName, false)
}

func parseSHA256SumsEntryWithRequired(data []byte, assetName string, required bool) (string, error) {
	scanner := bufio.NewScanner(bytes.NewReader(data))
	found := ""
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		digest := strings.ToLower(strings.TrimSpace(fields[0]))
		name := strings.TrimPrefix(strings.TrimSpace(fields[1]), "*")
		name = filepath.Base(name)
		if name != assetName {
			continue
		}
		if len(digest) != 64 {
			return "", fmt.Errorf("invalid sha256 length for %s", assetName)
		}
		if _, err := hex.DecodeString(digest); err != nil {
			return "", fmt.Errorf("invalid sha256 hex for %s: %w", assetName, err)
		}
		if found != "" && found != digest {
			return "", fmt.Errorf("conflicting duplicate checksum entries for %s in SHA256SUMS", assetName)
		}
		found = digest
	}
	if err := scanner.Err(); err != nil {
		return "", err
	}
	if found == "" && required {
		return "", fmt.Errorf("checksum entry for %s not found in SHA256SUMS", assetName)
	}
	return found, nil
}

func verifyLinuxELFBinary(data []byte, expectedArch string) error {
	if len(data) < 64 || !bytes.Equal(data[:4], []byte{0x7f, 'E', 'L', 'F'}) {
		return errors.New("not a valid ELF binary")
	}
	f, err := elf.NewFile(bytes.NewReader(data))
	if err != nil {
		return fmt.Errorf("parse ELF header: %w", err)
	}
	defer f.Close()
	if f.Type != elf.ET_EXEC && f.Type != elf.ET_DYN {
		return fmt.Errorf("unexpected ELF type %v", f.Type)
	}
	var wantMachine elf.Machine
	switch expectedArch {
	case "amd64":
		wantMachine = elf.EM_X86_64
	case "arm64":
		wantMachine = elf.EM_AARCH64
	default:
		return fmt.Errorf("unsupported arch %q", expectedArch)
	}
	if f.Machine != wantMachine {
		return fmt.Errorf("ELF architecture mismatch: got %v, want %v", f.Machine, wantMachine)
	}
	return nil
}

func atomicSwapExecutable(destPath string, data []byte) error {
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".justforward-agent-upgrade-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0755); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func backupExistingExecutable(destPath, backupPath string) (bool, error) {
	info, err := os.Stat(destPath)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	if !info.Mode().IsRegular() {
		return false, fmt.Errorf("%s is not a regular file", destPath)
	}
	existing, err := os.ReadFile(destPath)
	if err != nil {
		return false, err
	}
	if err := atomicSwapExecutable(backupPath, existing); err != nil {
		return false, err
	}
	return true, nil
}

func restoreExecutableBackup(backupPath, destPath string) error {
	data, err := os.ReadFile(backupPath)
	if err != nil {
		return err
	}
	return atomicSwapExecutable(destPath, data)
}

type agentServiceManagerKind string

const (
	serviceManagerOpenRC  agentServiceManagerKind = "openrc"
	serviceManagerSystemd agentServiceManagerKind = "systemd"
	serviceManagerSysV    agentServiceManagerKind = "sysv"
	serviceManagerNone    agentServiceManagerKind = "none"
)

func hasInstalledSystemdUnit(serviceName string) bool {
	if strings.TrimSpace(serviceName) == "" {
		return false
	}
	for _, dir := range []string{"/etc/systemd/system", "/lib/systemd/system"} {
		info, err := os.Stat(filepath.Join(dir, serviceName+".service"))
		if err == nil && !info.IsDir() {
			return true
		}
	}
	return false
}

func hasOpenRCRuntimeDir() bool {
	info, err := os.Stat("/run/openrc")
	return err == nil && info.IsDir()
}

func detectAgentInitSystem() (agentServiceManagerKind, string) {
	_, alpineErr := os.Stat("/etc/alpine-release")
	systemdInfo, systemdErr := os.Stat("/run/systemd/system")
	initScript := findExecutableSysVScript(agentServiceName)
	return detectInitSystemForService(
		alpineErr == nil,
		hasOpenRCRuntimeDir(),
		systemdErr == nil && systemdInfo.IsDir(),
		hasInstalledSystemdUnit(agentServiceName),
		initScript,
		exec.LookPath,
	)
}

// detectInitSystemForService requires both an active init manager and an
// installed unit/init script for the service so `--no-service` and container
// foreground agents fall back to serviceManagerNone (syscall.Exec).
func detectInitSystemForService(
	alpineExists bool,
	openrcRunning bool,
	systemdRunning bool,
	systemdUnitExists bool,
	initScriptPath string,
	lookPath func(string) (string, error),
) (agentServiceManagerKind, string) {
	openrcAvailable := openrcRunning && initScriptPath != ""
	if alpineExists && openrcAvailable {
		if p, err := lookPath("rc-service"); err == nil && p != "" {
			return serviceManagerOpenRC, p
		}
	}
	if systemdRunning && systemdUnitExists {
		if p, err := lookPath("systemctl"); err == nil && p != "" {
			return serviceManagerSystemd, p
		}
	}
	if openrcAvailable {
		if p, err := lookPath("rc-service"); err == nil && p != "" {
			return serviceManagerOpenRC, p
		}
	}
	if initScriptPath != "" {
		return serviceManagerSysV, initScriptPath
	}
	return serviceManagerNone, ""
}

// detectInitSystem prioritizes /etc/alpine-release -> OpenRC before systemd so
// Alpine never invokes a systemctl compatibility shim.
func detectInitSystem(alpineExists, systemdExists bool, lookPath func(string) (string, error)) (agentServiceManagerKind, string) {
	return detectInitSystemWithSysV(alpineExists, systemdExists, "", lookPath)
}

func detectInitSystemWithSysV(alpineExists, systemdExists bool, sysvScriptPath string, lookPath func(string) (string, error)) (agentServiceManagerKind, string) {
	if alpineExists {
		if p, err := lookPath("rc-service"); err == nil && p != "" {
			return serviceManagerOpenRC, p
		}
	}
	if systemdExists {
		if p, err := lookPath("systemctl"); err == nil && p != "" {
			return serviceManagerSystemd, p
		}
	}
	if p, err := lookPath("rc-service"); err == nil && p != "" {
		return serviceManagerOpenRC, p
	}
	if sysvScriptPath != "" {
		return serviceManagerSysV, sysvScriptPath
	}
	return serviceManagerNone, ""
}

func findExecutableSysVScript(serviceName string) string {
	scriptPath := filepath.Join("/etc/init.d", serviceName)
	info, err := os.Stat(scriptPath)
	if err != nil || info.IsDir() || info.Mode()&0111 == 0 {
		return ""
	}
	return scriptPath
}

func startDetachedServiceCommand(bin string, args ...string) error {
	cmd := exec.Command(bin, args...)
	configureDetachedServiceCommand(cmd)
	devNull, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err == nil {
		cmd.Stdin = devNull
		cmd.Stdout = devNull
		cmd.Stderr = devNull
		defer devNull.Close()
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func restartAgentServiceNative() error {
	kind, bin := detectAgentInitSystemFn()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	switch kind {
	case serviceManagerOpenRC:
		// Launch detached in a new session so OpenRC's stop phase does not kill
		// the restart helper before it starts the upgraded agent binary.
		if err := startDetachedServiceCommand(bin, agentServiceName, "restart"); err != nil {
			return fmt.Errorf("rc-service restart launch failed: %w", err)
		}
		return nil
	case serviceManagerSystemd:
		// Use --no-block so systemctl does not block waiting for our own process
		// to exit before returning.
		out, err := exec.CommandContext(ctx, bin, "restart", "--no-block", agentServiceName).CombinedOutput()
		if err != nil {
			return fmt.Errorf("systemctl restart failed: %w (%s)", err, compactLogOutput(string(out)))
		}
		return nil
	case serviceManagerSysV:
		if err := startDetachedServiceCommand(bin, "restart"); err != nil {
			return fmt.Errorf("sysv restart launch failed: %w", err)
		}
		return nil
	default:
		upgradeForegroundMu.Lock()
		reexecFn := upgradeForegroundReexec
		upgradeForegroundMu.Unlock()
		if reexecFn != nil {
			destPath := resolveAgentUpgradeDestPath()
			if err := reexecFn(destPath); err != nil {
				return err
			}
			upgradeForegroundMu.Lock()
			foregroundReexecTriggered = true
			upgradeForegroundMu.Unlock()
			return nil
		}
		return errors.New("no supported init system found (OpenRC, systemd, or SysV)")
	}
}

var uninstallLegacyServicePattern = regexp.MustCompile(`^justforward-(runtime|tunnel-runtime|gost|tunnels|(?:socat|realm|gost)-[A-Za-z0-9_.-]+)$`)

var (
	uninstallAgentUnitFiles = []string{
		"/etc/systemd/system/justforward-agent.service",
		"/lib/systemd/system/justforward-agent.service",
		"/etc/init.d/justforward-agent",
		"/etc/conf.d/justforward-agent",
	}
	uninstallManagedFiles = []string{
		agentBinaryPath,
		agentBinaryPath + ".bak",
		runtimeBinaryPath,
		runtimeBinaryPath + ".bak",
		"/run/justforward-agent.pid",
	}
	uninstallManagedDirectories = []string{
		"/etc/justforward",
		"/etc/justforward-agent",
		"/etc/justforward-runtime",
		"/etc/justforward-tunnel-runtime",
		"/etc/justforward-gost",
		"/etc/justforward-tunnels",
		"/var/lib/justforward-agent",
		"/var/log/justforward-agent",
		"/run/justforward-agent",
	}
)

func resolveUninstallPath(absPath string) string {
	clean := filepath.Clean(strings.TrimSpace(absPath))
	if clean == "" || clean == "." {
		return ""
	}
	root := filepath.Clean(strings.TrimSpace(uninstallRootDir))
	if root == "" || root == "." || root == "/" {
		return clean
	}
	if clean == root || strings.HasPrefix(clean, root+string(filepath.Separator)) {
		return clean
	}
	return filepath.Join(root, strings.TrimPrefix(clean, "/"))
}

func discoverLegacyUninstallServices() []string {
	seen := map[string]bool{}
	for _, item := range []struct {
		dir    string
		suffix string
	}{
		{dir: resolveUninstallPath("/etc/systemd/system"), suffix: ".service"},
		{dir: resolveUninstallPath("/lib/systemd/system"), suffix: ".service"},
		{dir: resolveUninstallPath("/etc/init.d"), suffix: ""},
	} {
		entries, err := os.ReadDir(item.dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			if item.suffix != "" {
				if !strings.HasSuffix(name, item.suffix) {
					continue
				}
				name = strings.TrimSuffix(name, item.suffix)
			}
			if uninstallLegacyServicePattern.MatchString(name) {
				seen[name] = true
			}
		}
	}
	names := make([]string, 0, len(seen))
	for name := range seen {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func stopAndDisableLegacyServiceNative(ctx context.Context, kind agentServiceManagerKind, bin, serviceName string) {
	if !uninstallLegacyServicePattern.MatchString(serviceName) {
		return
	}
	switch kind {
	case serviceManagerOpenRC:
		_, _ = uninstallRunCmdFn(ctx, bin, serviceName, "stop")
		if rcUpdate, err := uninstallLookPathFn("rc-update"); err == nil && rcUpdate != "" {
			_, _ = uninstallRunCmdFn(ctx, rcUpdate, "del", serviceName, "default")
		}
	case serviceManagerSystemd:
		_, _ = uninstallRunCmdFn(ctx, bin, "stop", serviceName)
		_, _ = uninstallRunCmdFn(ctx, bin, "disable", serviceName)
	case serviceManagerSysV:
		initScript := filepath.Join(resolveUninstallPath("/etc/init.d"), serviceName)
		if info, err := os.Stat(initScript); err == nil && !info.IsDir() && info.Mode()&0111 != 0 {
			_, _ = uninstallRunCmdFn(ctx, initScript, "stop")
		}
		if updateRCD, err := uninstallLookPathFn("update-rc.d"); err == nil && updateRCD != "" {
			_, _ = uninstallRunCmdFn(ctx, updateRCD, "-f", serviceName, "remove")
		}
		if chkconfig, err := uninstallLookPathFn("chkconfig"); err == nil && chkconfig != "" {
			_, _ = uninstallRunCmdFn(ctx, chkconfig, serviceName, "off")
		}
	}
}

func removeUninstallFilesAndDirectories(kind agentServiceManagerKind) {
	for _, filePath := range uninstallManagedFiles {
		resolved := resolveUninstallPath(filePath)
		if resolved != "" {
			_ = os.Remove(resolved)
		}
	}
	if pKey := currentInstancePanelKey(); pKey != "" {
		lockName := "panel-" + pKey + ".lock"
		if envLockDir := strings.TrimSpace(os.Getenv("JUSTFORWARD_AGENT_LOCK_DIR")); envLockDir != "" {
			_ = os.Remove(filepath.Join(filepath.Clean(envLockDir), lockName))
		}
		_ = os.Remove(resolveUninstallPath(filepath.Join(defaultPanelRunLockRootDir, lockName)))
		_ = os.Remove(resolveUninstallPath(filepath.Join(defaultPanelTmpLockRootDir, lockName)))
	}
	if customAgent := strings.TrimSpace(upgradeBinaryDestPath); customAgent != "" && customAgent != agentBinaryPath {
		_ = os.Remove(customAgent)
		_ = os.Remove(customAgent + ".bak")
	}
	if customRuntime := strings.TrimSpace(upgradeRuntimeDestPath); customRuntime != "" && customRuntime != runtimeBinaryPath {
		_ = os.Remove(customRuntime)
		_ = os.Remove(customRuntime + ".bak")
	}
	if kind == serviceManagerNone && resolveSelfExecutablePath != nil {
		if exePath, err := resolveSelfExecutablePath(); err == nil && strings.TrimSpace(exePath) != "" {
			if resolved, symErr := filepath.EvalSymlinks(exePath); symErr == nil && strings.TrimSpace(resolved) != "" {
				exePath = resolved
			}
			cleanExe := filepath.Clean(exePath)
			primaryBin := filepath.Clean(primaryAgentBinaryPath)
			primaryResolvedBin := filepath.Clean(resolveUninstallPath(primaryAgentBinaryPath))
			isPrimaryBin := cleanExe == primaryBin || cleanExe == primaryResolvedBin
			if filepath.Base(cleanExe) == "justforward-agent" && !(isNamedAgentInstance() && isPrimaryBin) {
				_ = os.Remove(cleanExe)
				_ = os.Remove(cleanExe + ".bak")
			}
		}
	}
	preserveSiblingInstances := !isNamedAgentInstance() && hostHasOtherAgentInstances()
	etcRootClean := filepath.Clean(currentEtcRootDir())
	for _, dirPath := range uninstallManagedDirectories {
		cleanDir := filepath.Clean(strings.TrimSpace(dirPath))
		if !isNamedAgentInstance() && cleanDir == etcRootClean {
			// Always remove only Primary's subdirectories and prune instances/
			// and /etc/justforward only when empty so sibling or mid-install
			// Named Slots under /etc/justforward/instances/ are never wiped.
			for _, sub := range []string{"agent", "runtime", "realm"} {
				removeManagedUninstallDir(resolveUninstallPath(filepath.Join(etcRootClean, sub)))
			}
			continue
		}
		if preserveSiblingInstances {
			switch cleanDir {
			case "/etc/justforward-runtime", "/etc/justforward-tunnel-runtime", "/etc/justforward-gost", "/etc/justforward-tunnels":
				continue
			}
		}
		removeManagedUninstallDir(resolveUninstallPath(dirPath))
	}
	if isNamedAgentInstance() {
		// Remove empty parent directories without touching other coexisting slots.
		if agentBinDir := filepath.Dir(resolveUninstallPath(agentBinaryPath)); agentBinDir != "" && agentBinDir != "." {
			_ = os.Remove(agentBinDir)
			_ = os.Remove(filepath.Dir(agentBinDir))
		}
		etcResolved := resolveUninstallPath(etcRootClean)
		if etcResolved != "" {
			_ = os.Remove(filepath.Join(etcResolved, "instances"))
			_ = os.Remove(etcResolved)
		}
	} else {
		etcResolved := resolveUninstallPath(etcRootClean)
		if etcResolved != "" {
			_ = os.Remove(filepath.Join(etcResolved, "instances"))
			_ = os.Remove(etcResolved)
		}
	}
}

// handleAgentUninstall cleanly tears down all managed forwarding rules,
// processes, and jailed runtime configs, removes service units, binaries,
// configuration, and state directories via pure Go, then stops the service and
// terminates the Agent process. Zero shell commands are ever executed.
func handleAgentUninstall(directive *agentUninstallDirective) {
	if directive == nil || !directive.Requested {
		return
	}
	if !atomic.CompareAndSwapInt32(&uninstallStarted, 0, 1) {
		return
	}
	logf("agent uninstall requested reason=%q; tearing down managed forwarding runtimes and removing installation", strings.TrimSpace(directive.Reason))
	go func() {
		performAgentUninstall()
	}()
}

func performAgentUninstall() {
	agentShuttingDown.Store(true)
	markAgentSuperseded()
	if uninstallTeardownFn != nil {
		uninstallTeardownFn()
	}

	kind, bin := detectAgentInitSystemFn()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// 1. Disable service auto-start FIRST while unit files still exist, and
	// stop/disable any legacy managed unit files if present on a single-instance host.
	var legacyServices []string
	if !isNamedAgentInstance() && !hostHasOtherAgentInstances() {
		legacyServices = discoverLegacyUninstallServices()
	}
	for _, legacyName := range legacyServices {
		stopAndDisableLegacyServiceNative(ctx, kind, bin, legacyName)
	}
	switch kind {
	case serviceManagerOpenRC:
		if rcUpdate, err := uninstallLookPathFn("rc-update"); err == nil && rcUpdate != "" {
			_, _ = uninstallRunCmdFn(ctx, rcUpdate, "del", agentServiceName, "default")
		}
		// Clear OpenRC runtime state synchronously while /etc/init.d/<svc>
		// still exists so rc-status does not report the service as crashed
		// and the uninstaller is not killed before removing files below.
		_, _ = uninstallRunCmdFn(ctx, bin, agentServiceName, "zap")
	case serviceManagerSystemd:
		_, _ = uninstallRunCmdFn(ctx, bin, "disable", agentServiceName)
	case serviceManagerSysV:
		if updateRCD, err := uninstallLookPathFn("update-rc.d"); err == nil && updateRCD != "" {
			_, _ = uninstallRunCmdFn(ctx, updateRCD, "-f", agentServiceName, "remove")
		}
		if chkconfig, err := uninstallLookPathFn("chkconfig"); err == nil && chkconfig != "" {
			_, _ = uninstallRunCmdFn(ctx, chkconfig, agentServiceName, "off")
		}
	}

	// 2. Remove service unit files and reload systemd daemon state.
	for _, unitPath := range uninstallAgentUnitFiles {
		if resolved := resolveUninstallPath(unitPath); resolved != "" {
			_ = os.Remove(resolved)
		}
	}
	for _, legacyName := range legacyServices {
		_ = os.Remove(filepath.Join(resolveUninstallPath("/etc/systemd/system"), legacyName+".service"))
		_ = os.Remove(filepath.Join(resolveUninstallPath("/lib/systemd/system"), legacyName+".service"))
		_ = os.Remove(filepath.Join(resolveUninstallPath("/etc/init.d"), legacyName))
		_ = os.Remove(filepath.Join(resolveUninstallPath("/etc/conf.d"), legacyName))
	}
	if kind == serviceManagerSystemd {
		_, _ = uninstallRunCmdFn(ctx, bin, "daemon-reload")
		_, _ = uninstallRunCmdFn(ctx, bin, "reset-failed", agentServiceName)
	}

	// 3. Unlink installed JustForward binaries & directories on disk before
	// stopping the service (Linux allows unlinking a running ELF cleanly).
	removeUninstallFilesAndDirectories(kind)

	// 4. Stop systemd service if applicable and exit cleanly (OpenRC state was
	// zapped in step 1 while the init script existed, and SysV scripts were
	// already unlinked above).
	if kind == serviceManagerSystemd {
		_, _ = uninstallRunCmdFn(ctx, bin, "stop", "--no-block", agentServiceName)
	}

	if uninstallExitDelay > 0 {
		time.Sleep(uninstallExitDelay)
	}
	if exitProcessFn != nil {
		exitProcessFn(0)
	}
}
