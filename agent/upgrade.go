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
	"slices"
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
	defaultAgentCnbRepoURL     = "https://cnb.cool/crazy0x70/JustForward"
	maxAgentBinaryBytes        = 128 << 20 // 128 MiB safety cap
	maxChecksumsFileBytes      = 1 << 20   // 1 MiB safety cap
)

var safeReleaseVersionPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

type agentUninstallDirective struct {
	Requested bool   `json:"requested"`
	Reason    string `json:"reason,omitempty"`
}

type swappedExecutable struct {
	dest        string
	backup      string
	hadExisting bool
}

func (s swappedExecutable) rollbackAndRemoveBackup() {
	if s.dest != "" && (s.hadExisting || s.backup != "") {
		if rollbackSwappedExecutable(s.dest, s.backup, s.hadExisting) && s.backup != "" {
			_ = os.Remove(s.backup)
		}
	}
}

func rollbackSwappedSlice(swapped []swappedExecutable) {
	for i := len(swapped) - 1; i >= 0; i-- {
		swapped[i].rollbackAndRemoveBackup()
	}
}

type foregroundUpgradeRollback struct {
	swapped []swappedExecutable
}

var (
	upgradeStateMu            sync.Mutex
	uninstallStarted          int32
	upgradeReleaseRepoURL     = defaultAgentReleaseRepoURL
	upgradeCnbRepoURL         = ""
	upgradeBinaryDestPath     = agentBinaryPath
	upgradeRuntimeDestPath    = runtimeBinaryPath
	upgradeRealmDestPath      = primaryRealmBinaryPath
	upgradeServiceRestart     = restartAgentServiceNative
	upgradeHTTPClientFn       = newDefaultUpgradeHTTPClient
	upgradeRuntimeVerifyFn    = verifyStagedRuntimeBinaryDefault
	upgradeRealmVerifyFn      = verifyStagedRealmBinaryDefault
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

func resolvedSelfExecutablePath() (string, bool) {
	if resolveSelfExecutablePath == nil {
		return "", false
	}
	exePath, err := resolveSelfExecutablePath()
	if err != nil || strings.TrimSpace(exePath) == "" {
		return "", false
	}
	if resolved, symErr := filepath.EvalSymlinks(exePath); symErr == nil && strings.TrimSpace(resolved) != "" {
		exePath = resolved
	}
	return filepath.Clean(exePath), true
}

func resolveAgentUpgradeDestPath() string {
	override := strings.TrimSpace(upgradeBinaryDestPath)
	if override != "" && override != agentBinaryPath {
		return override
	}
	if kind, _ := detectAgentInitSystemFn(); kind == serviceManagerNone {
		if cleanExe, ok := resolvedSelfExecutablePath(); ok && !(isNamedAgentInstance() && cleanExe == filepath.Clean(primaryAgentBinaryPath)) {
			return cleanExe
		}
	}
	if override != "" {
		return override
	}
	return agentBinaryPath
}

func cleanupStaleUpgradeBackups() {
	seen := map[string]bool{}
	for _, base := range []string{resolveAgentUpgradeDestPath(), agentBinaryPath, runtimeBinaryPath, realmBinaryPath, upgradeRealmDestPath} {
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
	if rb != nil {
		rollbackSwappedSlice(rb.swapped)
	}
}

type releaseSourceBase struct {
	name    string
	baseURL string
}

func resolveUpgradeReleaseSources(tag string) []releaseSourceBase {
	repoURL := strings.TrimRight(strings.TrimSpace(upgradeReleaseRepoURL), "/")
	if repoURL == "" {
		repoURL = defaultAgentReleaseRepoURL
	}
	escapedTag := url.PathEscape(tag)
	sources := []releaseSourceBase{
		{
			name:    "github",
			baseURL: fmt.Sprintf("%s/releases/download/%s", repoURL, escapedTag),
		},
	}
	cnbRepo := strings.TrimRight(strings.TrimSpace(upgradeCnbRepoURL), "/")
	if cnbRepo == "" && repoURL == defaultAgentReleaseRepoURL {
		cnbRepo = defaultAgentCnbRepoURL
	}
	if cnbRepo != "" {
		sources = append(sources, releaseSourceBase{
			name:    "cnb",
			baseURL: fmt.Sprintf("%s/-/releases/download/%s", cnbRepo, escapedTag),
		})
	}
	return sources
}

type releaseChecksumCache struct {
	assetName        string
	runtimeAssetName string
	realmAssetName   string
	byBaseURL        map[string]map[string]string
}

func fetchAndParseReleaseChecksums(
	ctx context.Context,
	targetURL, assetName, runtimeAssetName, realmAssetName string,
) (map[string]string, error) {
	sumsBytes, err := downloadReleaseAsset(ctx, targetURL, maxChecksumsFileBytes)
	if err != nil {
		return nil, fmt.Errorf("download SHA256SUMS: %w", err)
	}
	expectedHash, err := parseSHA256SumsEntry(sumsBytes, assetName)
	if err != nil {
		return nil, fmt.Errorf("parse SHA256SUMS: %w", err)
	}
	expectedRuntimeHash, err := parseSHA256SumsEntryOptional(sumsBytes, runtimeAssetName)
	if err != nil {
		return nil, fmt.Errorf("parse SHA256SUMS for %s: %w", runtimeAssetName, err)
	}
	expectedRealmHash, err := parseSHA256SumsEntryOptional(sumsBytes, realmAssetName)
	if err != nil {
		return nil, fmt.Errorf("parse SHA256SUMS for %s: %w", realmAssetName, err)
	}
	return map[string]string{
		assetName:        expectedHash,
		runtimeAssetName: expectedRuntimeHash,
		realmAssetName:   expectedRealmHash,
	}, nil
}

func (c *releaseChecksumCache) expectedHash(ctx context.Context, base releaseSourceBase, assetName string) (string, error) {
	sums, ok := c.byBaseURL[base.baseURL]
	if !ok {
		var err error
		sums, err = fetchAndParseReleaseChecksums(ctx, base.baseURL+"/SHA256SUMS", c.assetName, c.runtimeAssetName, c.realmAssetName)
		if err != nil {
			return "", err
		}
		c.byBaseURL[base.baseURL] = sums
	}
	return sums[assetName], nil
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

// selfUpgrade downloads the target agent binary and SHA256SUMS by racing
// GitHub Releases and CNB Releases on this host to choose the lower-latency
// mirror with automatic fallback (ignoring any panelUrl field in the directive
// and never sending the Agent Bearer token), verifies SHA-256 fail-closed and
// ELF magic/arch in Go, atomically swaps the binary (0755) with rollback
// backup, and restarts the service via fixed OpenRC/systemd/SysV exec.Command
// (no shell, no install.sh).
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

func downloadOptionalUpgradeBinary(
	ctx context.Context,
	orderedBases []releaseSourceBase,
	checksums *releaseChecksumCache,
	destPath, assetName, arch, label string,
	verifyFn func(string) error,
) ([]byte, string, error) {
	if destPath == "" || len(orderedBases) == 0 {
		return nil, "", nil
	}
	primaryHash, err := checksums.expectedHash(ctx, orderedBases[0], assetName)
	if err != nil || primaryHash == "" {
		return nil, "", err
	}
	if cur, err := fileSHA256Hex(destPath); err == nil && strings.EqualFold(cur, primaryHash) {
		return nil, primaryHash, nil
	}
	data, verifiedHash, err := downloadAndVerifyReleaseCandidates(ctx, orderedBases, checksums, assetName, arch)
	if err != nil {
		return nil, "", err
	}
	if verifyFn != nil {
		if err := verifyStagedRuntimeBytes(filepath.Dir(destPath), data, verifyFn); err != nil {
			return nil, "", fmt.Errorf("%s self-check failed for %s: %w", label, assetName, err)
		}
	}
	return data, verifiedHash, nil
}

func swapWithBackup(destPath string, data []byte, label string) (swappedExecutable, error) {
	backupPath := destPath + ".bak"
	hadExisting, err := backupExistingExecutable(destPath, backupPath)
	if err != nil {
		return swappedExecutable{}, fmt.Errorf("backup existing %s %s: %w", label, destPath, err)
	}
	if err := atomicSwapExecutable(destPath, data); err != nil {
		_ = os.Remove(backupPath)
		return swappedExecutable{}, fmt.Errorf("swap %s %s: %w", label, destPath, err)
	}
	return swappedExecutable{dest: destPath, backup: backupPath, hadExisting: hadExisting}, nil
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
	assetName, runtimeAssetName, realmAssetName := fmt.Sprintf("justforward-agent-linux-%s", arch), fmt.Sprintf("gost-%s", arch), fmt.Sprintf("realm-%s", arch)
	sources := resolveUpgradeReleaseSources(tag)
	logf("self-upgrade starting version=%s tag=%s asset=%s sources=%d", version, tag, assetName, len(sources))
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	orderedBases, checksums, err := raceReleaseChecksumsAndOrderBases(ctx, sources, assetName, runtimeAssetName, realmAssetName)
	if err != nil {
		return err
	}
	binBytes, expectedHash, err := downloadAndVerifyReleaseCandidates(ctx, orderedBases, checksums, assetName, arch)
	if err != nil {
		return err
	}
	runtimeDestPath, realmDestPath := strings.TrimSpace(upgradeRuntimeDestPath), strings.TrimSpace(upgradeRealmDestPath)
	runtimeBytes, expectedRuntimeHash, err := downloadOptionalUpgradeBinary(ctx, orderedBases, checksums, runtimeDestPath, runtimeAssetName, arch, "runtime", upgradeRuntimeVerifyFn)
	if err != nil {
		return err
	}
	realmBytes, expectedRealmHash, err := downloadOptionalUpgradeBinary(ctx, orderedBases, checksums, realmDestPath, realmAssetName, arch, "realm", upgradeRealmVerifyFn)
	if err != nil {
		return err
	}

	destPath := resolveAgentUpgradeDestPath()
	plan := []struct {
		dest, label, hash string
		data              []byte
	}{
		{runtimeDestPath, "runtime", expectedRuntimeHash, runtimeBytes},
		{realmDestPath, "realm", expectedRealmHash, realmBytes},
		{destPath, "binary", expectedHash, binBytes},
	}
	swapped := make([]swappedExecutable, 0, 3)
	for _, item := range plan {
		if len(item.data) == 0 {
			continue
		}
		entry, swapErr := swapWithBackup(item.dest, item.data, item.label)
		if swapErr != nil {
			rollbackSwappedSlice(swapped)
			return swapErr
		}
		swapped = append(swapped, entry)
		if item.label != "binary" {
			logf("self-upgrade verified & swapped %s=%s sha256=%s", item.label, item.dest, item.hash[:16])
		}
	}

	upgradeForegroundMu.Lock()
	foregroundReexecTriggered = false
	pendingForegroundRollback = &foregroundUpgradeRollback{swapped: swapped}
	upgradeForegroundMu.Unlock()

	logf("self-upgrade verified & swapped binary=%s sha256=%s; restarting service", destPath, expectedHash[:16])
	if err := upgradeServiceRestart(); err != nil {
		upgradeForegroundMu.Lock()
		pendingForegroundRollback, foregroundReexecTriggered = nil, false
		upgradeForegroundMu.Unlock()
		rollbackSwappedSlice(swapped)
		return fmt.Errorf("restart %s: %w", agentServiceName, err)
	}

	upgradeForegroundMu.Lock()
	reexecTriggered := foregroundReexecTriggered
	if !reexecTriggered {
		pendingForegroundRollback = nil
	}
	upgradeForegroundMu.Unlock()
	if !reexecTriggered {
		for _, entry := range swapped {
			if entry.backup != "" {
				_ = os.Remove(entry.backup)
			}
		}
	}
	return nil
}

func raceReleaseChecksumsAndOrderBases(
	ctx context.Context,
	sources []releaseSourceBase,
	assetName, runtimeAssetName, realmAssetName string,
) ([]releaseSourceBase, *releaseChecksumCache, error) {
	if len(sources) == 0 {
		return nil, nil, errors.New("no release sources configured")
	}

	cache := &releaseChecksumCache{
		assetName:        assetName,
		runtimeAssetName: runtimeAssetName,
		realmAssetName:   realmAssetName,
		byBaseURL:        make(map[string]map[string]string, len(sources)),
	}

	if len(sources) == 1 {
		sums, err := fetchAndParseReleaseChecksums(ctx, sources[0].baseURL+"/SHA256SUMS", assetName, runtimeAssetName, realmAssetName)
		if err != nil {
			return nil, nil, err
		}
		cache.byBaseURL[sources[0].baseURL] = sums
		return sources, cache, nil
	}

	type raceResult struct {
		idx     int
		source  releaseSourceBase
		sums    map[string]string
		elapsed time.Duration
		err     error
	}

	raceCtx, raceCancel := context.WithCancel(ctx)
	defer raceCancel()

	results := make(chan raceResult, len(sources))
	for i, src := range sources {
		go func(idx int, source releaseSourceBase) {
			start := time.Now()
			sums, err := fetchAndParseReleaseChecksums(raceCtx, source.baseURL+"/SHA256SUMS", assetName, runtimeAssetName, realmAssetName)
			results <- raceResult{
				idx:     idx,
				source:  source,
				sums:    sums,
				elapsed: time.Since(start),
				err:     err,
			}
		}(i, src)
	}

	errParts := make([]string, 0, len(sources))
	for range sources {
		res := <-results
		if res.err == nil {
			raceCancel()
			logf("self-upgrade selected release source=%s latency=%s", res.source.name, res.elapsed.Round(time.Millisecond))
			cache.byBaseURL[res.source.baseURL] = res.sums
			ordered := make([]releaseSourceBase, 0, len(sources))
			ordered = append(ordered, sources[res.idx])
			for i, src := range sources {
				if i != res.idx {
					ordered = append(ordered, src)
				}
			}
			return ordered, cache, nil
		}
		errParts = append(errParts, fmt.Sprintf("%s: %v", res.source.name, res.err))
	}

	return nil, nil, fmt.Errorf("all release sources failed for SHA256SUMS (%s)", strings.Join(errParts, "; "))
}

func downloadAndVerifyReleaseCandidates(
	ctx context.Context,
	orderedBases []releaseSourceBase,
	checksums *releaseChecksumCache,
	assetName, arch string,
) ([]byte, string, error) {
	if len(orderedBases) == 0 {
		return nil, "", fmt.Errorf("no download URLs for %s", assetName)
	}
	var lastErr error
	escapedAsset := url.PathEscape(assetName)
	for i, base := range orderedBases {
		candidateURL := base.baseURL + "/" + escapedAsset
		expectedHash, err := checksums.expectedHash(ctx, base, assetName)
		if err == nil && expectedHash == "" {
			err = fmt.Errorf("checksum entry for %s not found in %s SHA256SUMS", assetName, base.name)
		}
		var data []byte
		if err == nil {
			data, err = downloadAndVerifyELF(ctx, candidateURL, assetName, expectedHash, arch)
		}
		if err == nil {
			return data, expectedHash, nil
		}
		lastErr = err
		if i+1 < len(orderedBases) {
			logf("self-upgrade download candidate failed asset=%s url=%s err=%v; trying fallback", assetName, candidateURL, err)
		}
	}
	return nil, "", lastErr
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

func verifyStagedBinaryVersionAndHelp(binPath, verFlag, verNeedle, label, helpErr string, lowerHelp bool, helpNeedles ...string) error {
	if runtime.GOOS != "linux" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, binPath, verFlag).CombinedOutput()
	if err != nil || !strings.Contains(string(out), verNeedle) {
		if out2, err2 := exec.CommandContext(ctx, binPath, "--version").CombinedOutput(); err2 != nil || !strings.Contains(string(out2), verNeedle) {
			return fmt.Errorf("unexpected %s version output (%v): %s", label, err, compactLogOutput(string(out)))
		}
	}
	helpCtx, helpCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer helpCancel()
	helpOut, _ := exec.CommandContext(helpCtx, binPath, "-h").CombinedOutput()
	helpStr := string(helpOut)
	if lowerHelp {
		helpStr = strings.ToLower(helpStr)
	}
	for _, needle := range helpNeedles {
		if !strings.Contains(helpStr, needle) {
			return errors.New(helpErr)
		}
	}
	return nil
}

func verifyStagedRuntimeBinaryDefault(binPath string) error {
	return verifyStagedBinaryVersionAndHelp(binPath, "-V", "justforward-runtime ", "runtime", "runtime help output missing required -L/-F flags", true, "-l", "-f")
}

func verifyStagedRealmBinaryDefault(binPath string) error {
	return verifyStagedBinaryVersionAndHelp(binPath, "-v", "justforward-realm ", "realm", "realm help output missing required -c/--api-unix flags", false, "-c", "--api-unix")
}

func writeTempFile(dir, pattern string, data []byte, dirMode, fileMode os.FileMode, syncFile bool) (string, error) {
	if err := os.MkdirAll(dir, dirMode); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	cleanup := func(err error) (string, error) {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return "", err
	}
	if err := tmp.Chmod(fileMode); err != nil {
		return cleanup(err)
	}
	if _, err := tmp.Write(data); err != nil {
		return cleanup(err)
	}
	if syncFile {
		if err := tmp.Sync(); err != nil {
			return cleanup(err)
		}
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	return tmpPath, nil
}

func writeTempFileAtomic(destPath, pattern string, data []byte, dirMode, fileMode os.FileMode, syncFile bool) error {
	tmpPath, err := writeTempFile(filepath.Dir(destPath), pattern, data, dirMode, fileMode, syncFile)
	if err != nil {
		return err
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func verifyStagedRuntimeBytes(dir string, data []byte, verifyFn func(string) error) error {
	if verifyFn == nil {
		return nil
	}
	tmpPath, err := writeTempFile(dir, ".justforward-runtime-verify-*", data, 0755, 0755, false)
	if err != nil {
		return err
	}
	defer os.Remove(tmpPath)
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
	return writeTempFileAtomic(destPath, ".justforward-agent-upgrade-*", data, 0755, 0755, true)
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

func detectInitSystemCore(preferOpenRC, allowOpenRC, allowSystemd bool, initScriptPath string, lookPath func(string) (string, error)) (agentServiceManagerKind, string) {
	if preferOpenRC {
		if p, err := lookPath("rc-service"); err == nil && p != "" {
			return serviceManagerOpenRC, p
		}
	}
	if allowSystemd {
		if p, err := lookPath("systemctl"); err == nil && p != "" {
			return serviceManagerSystemd, p
		}
	}
	if allowOpenRC {
		if p, err := lookPath("rc-service"); err == nil && p != "" {
			return serviceManagerOpenRC, p
		}
	}
	if initScriptPath != "" {
		return serviceManagerSysV, initScriptPath
	}
	return serviceManagerNone, ""
}

func detectInitSystemForService(alpineExists, openrcRunning, systemdRunning, systemdUnitExists bool, initScriptPath string, lookPath func(string) (string, error)) (agentServiceManagerKind, string) {
	openrcAvailable := openrcRunning && initScriptPath != ""
	return detectInitSystemCore(alpineExists && openrcAvailable, openrcAvailable, systemdRunning && systemdUnitExists, initScriptPath, lookPath)
}

func detectInitSystem(alpineExists, systemdExists bool, lookPath func(string) (string, error)) (agentServiceManagerKind, string) {
	return detectInitSystemWithSysV(alpineExists, systemdExists, "", lookPath)
}

func detectInitSystemWithSysV(alpineExists, systemdExists bool, sysvScriptPath string, lookPath func(string) (string, error)) (agentServiceManagerKind, string) {
	return detectInitSystemCore(alpineExists, true, systemdExists, sysvScriptPath, lookPath)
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
	slices.Sort(names)
	return names
}

func disableServiceAutostartNative(ctx context.Context, kind agentServiceManagerKind, bin, serviceName string) {
	switch kind {
	case serviceManagerOpenRC:
		if rcUpdate, err := uninstallLookPathFn("rc-update"); err == nil && rcUpdate != "" {
			_, _ = uninstallRunCmdFn(ctx, rcUpdate, "del", serviceName, "default")
		}
	case serviceManagerSystemd:
		_, _ = uninstallRunCmdFn(ctx, bin, "disable", serviceName)
	case serviceManagerSysV:
		if updateRCD, err := uninstallLookPathFn("update-rc.d"); err == nil && updateRCD != "" {
			_, _ = uninstallRunCmdFn(ctx, updateRCD, "-f", serviceName, "remove")
		}
		if chkconfig, err := uninstallLookPathFn("chkconfig"); err == nil && chkconfig != "" {
			_, _ = uninstallRunCmdFn(ctx, chkconfig, serviceName, "off")
		}
	}
}

func stopAndDisableLegacyServiceNative(ctx context.Context, kind agentServiceManagerKind, bin, serviceName string) {
	if !uninstallLegacyServicePattern.MatchString(serviceName) {
		return
	}
	switch kind {
	case serviceManagerOpenRC:
		_, _ = uninstallRunCmdFn(ctx, bin, serviceName, "stop")
	case serviceManagerSystemd:
		_, _ = uninstallRunCmdFn(ctx, bin, "stop", serviceName)
	case serviceManagerSysV:
		initScript := filepath.Join(resolveUninstallPath("/etc/init.d"), serviceName)
		if info, err := os.Stat(initScript); err == nil && !info.IsDir() && info.Mode()&0111 != 0 {
			_, _ = uninstallRunCmdFn(ctx, initScript, "stop")
		}
	}
	disableServiceAutostartNative(ctx, kind, bin, serviceName)
}

func removeExecutableAndBackup(path string) {
	if path != "" {
		_ = os.Remove(path)
		_ = os.Remove(path + ".bak")
	}
}

func removeLegacyServiceUnitFiles(serviceName string) {
	for _, p := range []string{
		filepath.Join(resolveUninstallPath("/etc/systemd/system"), serviceName+".service"),
		filepath.Join(resolveUninstallPath("/lib/systemd/system"), serviceName+".service"),
		filepath.Join(resolveUninstallPath("/etc/init.d"), serviceName),
		filepath.Join(resolveUninstallPath("/etc/conf.d"), serviceName),
	} {
		_ = os.Remove(p)
	}
}

func removeUninstallFilesAndDirectories(kind agentServiceManagerKind) {
	for _, filePath := range uninstallManagedFiles {
		if resolved := resolveUninstallPath(filePath); resolved != "" {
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
		removeExecutableAndBackup(customAgent)
	}
	if customRuntime := strings.TrimSpace(upgradeRuntimeDestPath); customRuntime != "" && customRuntime != runtimeBinaryPath {
		removeExecutableAndBackup(customRuntime)
	}
	if kind == serviceManagerNone {
		if cleanExe, ok := resolvedSelfExecutablePath(); ok {
			isPrimaryBin := cleanExe == filepath.Clean(primaryAgentBinaryPath) || cleanExe == filepath.Clean(resolveUninstallPath(primaryAgentBinaryPath))
			if filepath.Base(cleanExe) == "justforward-agent" && !(isNamedAgentInstance() && isPrimaryBin) {
				removeExecutableAndBackup(cleanExe)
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
		if agentBinDir := filepath.Dir(resolveUninstallPath(agentBinaryPath)); agentBinDir != "" && agentBinDir != "." {
			_ = os.Remove(agentBinDir)
			_ = os.Remove(filepath.Dir(agentBinDir))
		}
	}
	if etcResolved := resolveUninstallPath(etcRootClean); etcResolved != "" {
		_ = os.Remove(filepath.Join(etcResolved, "instances"))
		_ = os.Remove(etcResolved)
	}
}

// handleAgentUninstall cleanly tears down all managed forwarding rules,
// processes, and jailed runtime configs, removes service units, binaries,
// configuration, and state directories via pure Go, then stops the service and
// terminates the Agent process. Zero shell commands are ever executed.
func handleAgentUninstall(directive *agentUninstallDirective) {
	if directive == nil || !directive.Requested || !atomic.CompareAndSwapInt32(&uninstallStarted, 0, 1) {
		return
	}
	logf("agent uninstall requested reason=%q; tearing down managed forwarding runtimes and removing installation", strings.TrimSpace(directive.Reason))
	go performAgentUninstall()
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

	var legacyServices []string
	if !isNamedAgentInstance() && !hostHasOtherAgentInstances() {
		legacyServices = discoverLegacyUninstallServices()
	}
	for _, legacyName := range legacyServices {
		stopAndDisableLegacyServiceNative(ctx, kind, bin, legacyName)
	}
	disableServiceAutostartNative(ctx, kind, bin, agentServiceName)
	if kind == serviceManagerOpenRC {
		_, _ = uninstallRunCmdFn(ctx, bin, agentServiceName, "zap")
	}

	for _, unitPath := range uninstallAgentUnitFiles {
		if resolved := resolveUninstallPath(unitPath); resolved != "" {
			_ = os.Remove(resolved)
		}
	}
	for _, legacyName := range legacyServices {
		removeLegacyServiceUnitFiles(legacyName)
	}
	if kind == serviceManagerSystemd {
		_, _ = uninstallRunCmdFn(ctx, bin, "daemon-reload")
		_, _ = uninstallRunCmdFn(ctx, bin, "reset-failed", agentServiceName)
	}

	removeUninstallFilesAndDirectories(kind)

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
