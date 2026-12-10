package main

import (
	"bufio"
	"bytes"
	"context"
	"debug/elf"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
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

const (
	defaultAgentReleaseRepoURL   = "https://github.com/crazy0x70/JustForward"
	defaultAgentCnbRepoURL       = "https://cnb.cool/crazy0x70/JustForward"
	upgradeSourceStreakThreshold = 3
)

type agentServiceManagerKind string

const (
	serviceManagerOpenRC  agentServiceManagerKind = "openrc"
	serviceManagerSystemd agentServiceManagerKind = "systemd"
	serviceManagerSysV    agentServiceManagerKind = "sysv"
	serviceManagerNone    agentServiceManagerKind = "none"
)

type agentUninstallDirective struct {
	Requested bool   `json:"requested"`
	Reason    string `json:"reason,omitempty"`
}
type swappedExecutable struct {
	dest, backup string
	hadExisting  bool
}
type releaseSourceBase struct{ name, baseURL string }
type upgradeSourcePreference struct {
	Source           string `json:"source"`
	ConsecutiveCount int    `json:"consecutiveCount"`
	UpdatedAt        int64  `json:"updatedAt,omitempty"`
}

var (
	agentBinaryPath               = "/usr/local/bin/justforward-agent"
	runtimeBinaryPath             = "/usr/local/bin/justforward-runtime"
	agentServiceName              = "justforward-agent"
	safeReleaseVersionPattern     = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	uninstallLegacyServicePattern = regexp.MustCompile(`^justforward-(runtime|tunnel-runtime|gost|tunnels|(?:socat|realm|gost)-[A-Za-z0-9_.-]+)$`)
	upgradeStateMu                sync.Mutex
	uninstallStarted              int32
	upgradeReleaseRepoURL         = defaultAgentReleaseRepoURL
	upgradeCnbRepoURL             = ""
	upgradeBinaryDestPath         = agentBinaryPath
	upgradeRuntimeDestPath        = runtimeBinaryPath
	upgradeRealmDestPath          = primaryRealmBinaryPath
	upgradeServiceRestart         = restartAgentServiceNative
	upgradeSourceProbeTimeout     = 5 * time.Second
	upgradeFetchSumsTimeout       = 20 * time.Second
	upgradeReadStallTimeout       = 20 * time.Second
	upgradeRetryBaseDelay         = 15 * time.Second
	upgradeRetryTarget            = ""
	upgradeRetryCount             = 0
	upgradeRetryTimer             *time.Timer
	upgradeSourcePrefMu           sync.Mutex
	upgradeSourcePreferencePath   = "/var/lib/justforward-agent/upgrade_source_preference.json"
	uninstallRootDir              = "/"
	upgradeForegroundMu           sync.Mutex
	upgradeForegroundReexec       func(string) error
	foregroundReexecTriggered     bool
	pendingForegroundRollback     []swappedExecutable
	uninstallAgentUnitFiles       = []string{"/etc/systemd/system/justforward-agent.service", "/lib/systemd/system/justforward-agent.service", "/etc/init.d/justforward-agent", "/etc/conf.d/justforward-agent"}
	uninstallManagedFiles         = []string{agentBinaryPath, agentBinaryPath + ".bak", runtimeBinaryPath, runtimeBinaryPath + ".bak", "/run/justforward-agent.pid"}
	uninstallManagedDirectories   = []string{"/etc/justforward", "/etc/justforward-agent", "/etc/justforward-runtime", "/etc/justforward-tunnel-runtime", "/etc/justforward-gost", "/etc/justforward-tunnels", "/var/lib/justforward-agent", "/var/log/justforward-agent", "/run/justforward-agent"}
)

func setForegroundReexecHandler(fn func(string) error) {
	withLock(&upgradeForegroundMu, func() { upgradeForegroundReexec = fn })
}
func resolvedSelfExecutablePath() (string, bool) {
	p, err := os.Executable()
	if err != nil || strings.TrimSpace(p) == "" {
		return "", false
	}
	if r, err := filepath.EvalSymlinks(p); err == nil && strings.TrimSpace(r) != "" {
		p = r
	}
	return filepath.Clean(p), true
}
func resolveAgentUpgradeDestPath() string {
	ov := strings.TrimSpace(upgradeBinaryDestPath)
	if ov != "" && ov != agentBinaryPath {
		return ov
	}
	if kind, _ := detectAgentInitSystem(); kind == serviceManagerNone {
		if exe, ok := resolvedSelfExecutablePath(); ok && !(isNamedAgentInstance() && exe == filepath.Clean(primaryAgentBinaryPath)) {
			return exe
		}
	}
	return mapBool(ov != "", ov, agentBinaryPath)
}
func cleanupStaleUpgradeBackups() {
	for _, base := range []string{resolveAgentUpgradeDestPath(), agentBinaryPath, runtimeBinaryPath, realmBinaryPath, upgradeRealmDestPath} {
		if base = strings.TrimSpace(base); base != "" {
			_ = os.Remove(base + ".bak")
		}
	}
}
func rollbackSwappedSlice(swapped []swappedExecutable) {
	for _, s := range slices.Backward(swapped) {
		if s.dest == "" {
			continue
		}
		ok := false
		if s.hadExisting {
			data, err := os.ReadFile(s.backup)
			ok = err == nil && writeTempFileAtomic(s.dest, ".justforward-agent-upgrade-*", data, 0755, 0755, true) == nil
		} else if err := os.Remove(s.dest); err == nil || os.IsNotExist(err) {
			ok = true
		}
		doIf(ok && s.backup != "", func() { _ = os.Remove(s.backup) })
	}
}
func rollbackPendingForegroundUpgrade() {
	var rb []swappedExecutable
	withLock(&upgradeForegroundMu, func() {
		rb, pendingForegroundRollback, foregroundReexecTriggered = pendingForegroundRollback, nil, false
	})
	rollbackSwappedSlice(rb)
}
func checkReleaseUpgradeRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 || len(via) == 0 || via[0] == nil || via[0].URL == nil || req == nil || req.URL == nil {
		return errors.New("invalid or excessive redirects")
	}
	if !strings.EqualFold(req.URL.Scheme, "http") && !strings.EqualFold(req.URL.Scheme, "https") {
		return fmt.Errorf("refusing redirect to unsupported scheme %q", req.URL.Scheme)
	}
	prev := via[len(via)-1].URL
	if (strings.EqualFold(via[0].URL.Scheme, "https") || (prev != nil && strings.EqualFold(prev.Scheme, "https"))) && !strings.EqualFold(req.URL.Scheme, "https") {
		return fmt.Errorf("refusing redirect downgrade from https to %q", req.URL.Scheme)
	}
	if req.Header != nil {
		req.Header.Del("Authorization")
	}
	return nil
}
func releaseSelfUpgradeLock() {
	withLock(&upgradeStateMu, func() { atomic.StoreInt32(&upgradeStarted, 0); atomic.StoreInt64(&upgradeStartedAt, 0) })
}
func clearSelfUpgradeRetryTimer() {
	withLock(&upgradeStateMu, func() {
		if upgradeRetryTimer != nil {
			upgradeRetryTimer.Stop()
			upgradeRetryTimer = nil
		}
		upgradeRetryTarget, upgradeRetryCount = "", 0
	})
}
func scheduleSelfUpgradeRetry(target string) {
	if agentShuttingDown.Load() || agentSuperseded.Load() {
		return
	}
	var delay time.Duration
	var attempt int
	withLock(&upgradeStateMu, func() {
		if upgradeRetryTimer != nil {
			upgradeRetryTimer.Stop()
			upgradeRetryTimer = nil
		}
		if target != upgradeRetryTarget {
			upgradeRetryTarget, upgradeRetryCount = target, 0
		}
		if upgradeRetryCount >= 5 {
			return
		}
		upgradeRetryCount++
		attempt = upgradeRetryCount
		mults := [...]int{1, 2, 4, 8, 12}
		base := mapBool(upgradeRetryBaseDelay > 0, upgradeRetryBaseDelay, 15*time.Second)
		delay = min(base*time.Duration(mults[attempt-1]), 3*time.Minute)
		upgradeRetryTimer = time.AfterFunc(delay, func() {
			withLock(&upgradeStateMu, func() { upgradeRetryTimer = nil })
			if !agentShuttingDown.Load() && !agentSuperseded.Load() {
				wakeHeartbeat()
			}
		})
	})
	if delay > 0 {
		logf("self-upgrade scheduling heartbeat retry target=%s attempt=%d delay=%s", target, attempt, delay.Round(time.Millisecond))
	}
}
func selfUpgrade(cfg Config, up *agentUpgrade) {
	if up == nil {
		return
	}
	acquired := false
	withLock(&upgradeStateMu, func() {
		now := time.Now()
		if atomic.LoadInt32(&upgradeStarted) != 0 {
			if st := atomic.LoadInt64(&upgradeStartedAt); st <= 0 || now.Sub(time.Unix(st, 0)) < selfUpgradeLockTimeout {
				return
			}
		}
		atomic.StoreInt32(&upgradeStarted, 1)
		atomic.StoreInt64(&upgradeStartedAt, now.Unix())
		acquired = true
	})
	if !acquired {
		return
	}
	go func() {
		if err := performSelfUpgrade(cfg, up); err != nil {
			ver, verr := resolveUpgradeAssetVersion(up)
			target := mapBool(ver != "", ver, strings.TrimSpace(up.TargetVersion))
			logf("self-upgrade failed target=%s err=%v", target, err)
			releaseSelfUpgradeLock()
			if verr == nil {
				scheduleSelfUpgradeRetry(ver)
			}
			return
		}
		clearSelfUpgradeRetryTimer()
	}()
}
func resolveUpgradeAssetVersion(up *agentUpgrade) (string, error) {
	if up == nil {
		return "", errors.New("missing upgrade directive")
	}
	v := mapBool(strings.TrimSpace(up.ReleaseVersion) != "", strings.TrimSpace(up.ReleaseVersion), strings.TrimSpace(up.TargetVersion))
	if v == "" || !safeReleaseVersionPattern.MatchString(v) || strings.Contains(v, "..") {
		return "", fmt.Errorf("unsafe upgrade version %q", v)
	}
	return v, nil
}
func performSelfUpgrade(cfg Config, up *agentUpgrade) error {
	_ = cfg
	ver, err := resolveUpgradeAssetVersion(up)
	if err != nil {
		return err
	}
	arch := runtime.GOARCH
	if arch != "amd64" && arch != "arm64" {
		return fmt.Errorf("unsupported agent architecture %q", arch)
	}
	esc, agentAsset, rtAsset, realmAsset := url.PathEscape("v"+strings.TrimPrefix(ver, "v")), "justforward-agent-linux-"+arch, "gost-"+arch, "realm-"+arch
	repo := mapBool(strings.TrimRight(strings.TrimSpace(upgradeReleaseRepoURL), "/") != "", strings.TrimRight(strings.TrimSpace(upgradeReleaseRepoURL), "/"), defaultAgentReleaseRepoURL)
	srcs := []releaseSourceBase{{"github", repo + "/releases/download/" + esc}}
	if cnb := strings.TrimRight(strings.TrimSpace(upgradeCnbRepoURL), "/"); cnb != "" {
		srcs = append(srcs, releaseSourceBase{"cnb", cnb + "/-/releases/download/" + esc})
	} else if repo == defaultAgentReleaseRepoURL {
		srcs = append(srcs, releaseSourceBase{"cnb", defaultAgentCnbRepoURL + "/-/releases/download/" + esc})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	defer agentUpgradeHTTPTransport.CloseIdleConnections()
	fetchSums := func(fctx context.Context, base releaseSourceBase) (map[string]string, error) {
		raw, err := downloadReleaseAsset(fctx, base.baseURL+"/SHA256SUMS", 1<<20)
		if err != nil {
			return nil, fmt.Errorf("download SHA256SUMS: %w", err)
		}
		m := map[string]string{}
		for _, spec := range []struct {
			name string
			req  bool
		}{{agentAsset, true}, {rtAsset, false}, {realmAsset, false}} {
			if h, err := parseSHA256SumsEntryWithRequired(raw, spec.name, spec.req); err != nil {
				return nil, err
			} else {
				m[spec.name] = h
			}
		}
		return m, nil
	}
	multiSource := len(srcs) > 1
	prevPref := upgradeSourcePreference{}
	if multiSource {
		prevPref = loadUpgradeSourcePreference()
	}
	fellBack := false
	ordered, sumsByBase, err := selectUpgradeReleaseSources(ctx, srcs, agentAsset, prevPref, fetchSums)
	if err != nil {
		return err
	}
	getHash := func(b releaseSourceBase, asset string) (string, error) {
		m, ok := sumsByBase[b.baseURL]
		if !ok {
			sctx, scancel := context.WithTimeout(ctx, mapBool(upgradeFetchSumsTimeout > 0, upgradeFetchSumsTimeout, 20*time.Second))
			defer scancel()
			var err error
			if m, err = fetchSums(sctx, b); err != nil {
				return "", err
			}
			sumsByBase[b.baseURL] = m
		}
		return m[asset], nil
	}
	dlVerify := func(asset string) ([]byte, string, error) {
		var lastErr error
		for i := 0; i < len(ordered); i++ {
			if i > 0 && multiSource && !fellBack {
				fellBack = true
				resetUpgradeSourcePreference()
			}
			b := ordered[i]
			h, data := "", []byte(nil)
			err := runErr(
				func() (e error) { h, e = getHash(b, asset); return e },
				func() error { return errIf(h == "", "checksum entry for %s not found in %s SHA256SUMS", asset, b.name) },
				func() (e error) {
					data, e = downloadReleaseAsset(ctx, b.baseURL+"/"+url.PathEscape(asset), 128<<20)
					return e
				},
				func() error { return errIf(!strings.EqualFold(sha256Hex(data), h), "SHA-256 mismatch for %s", asset) },
				func() error { return verifyLinuxELFBinary(data, arch) },
			)
			if err == nil {
				if i > 0 {
					ordered = append([]releaseSourceBase{b}, slices.Delete(slices.Clone(ordered), i, i+1)...)
					logf("self-upgrade switched active release source to %s", b.name)
				}
				return data, h, nil
			}
			lastErr = err
		}
		return nil, "", lastErr
	}
	dlOptional := func(dest, asset, verFlag, needle string, lowerHelp bool, flags ...string) ([]byte, error) {
		if dest == "" {
			return nil, nil
		}
		if h, err := getHash(ordered[0], asset); err != nil || h == "" {
			return nil, err
		} else if cur, rerr := os.ReadFile(dest); rerr == nil && strings.EqualFold(sha256Hex(cur), h) {
			return nil, nil
		}
		data, _, err := dlVerify(asset)
		if err != nil || runtime.GOOS != "linux" {
			return data, err
		}
		tmp, err := writeTempFile(filepath.Dir(dest), ".justforward-runtime-verify-*", data, 0755, 0755, false)
		if err != nil {
			return nil, err
		}
		defer os.Remove(tmp)
		if err := verifyStagedBin(tmp, verFlag, needle, lowerHelp, flags...); err != nil {
			return nil, fmt.Errorf("self-check failed for %s: %w", asset, err)
		}
		return data, nil
	}
	var binBytes, rtBytes, realmBytes []byte
	var binHash string
	rtDest, realmDest := strings.TrimSpace(upgradeRuntimeDestPath), strings.TrimSpace(upgradeRealmDestPath)
	if err := runErr(
		func() (e error) { binBytes, binHash, e = dlVerify(agentAsset); return e },
		func() (e error) {
			rtBytes, e = dlOptional(rtDest, rtAsset, "-V", "justforward-runtime ", true, "-l", "-f")
			return e
		},
		func() (e error) {
			realmBytes, e = dlOptional(realmDest, realmAsset, "-v", "justforward-realm ", false, "-c", "--api-unix")
			return e
		},
	); err != nil {
		return err
	}
	destPath := resolveAgentUpgradeDestPath()
	var swapped []swappedExecutable
	for _, it := range []struct {
		dest, label string
		data        []byte
	}{{rtDest, "runtime", rtBytes}, {realmDest, "realm", realmBytes}, {destPath, "binary", binBytes}} {
		if len(it.data) == 0 {
			continue
		}
		bak, had := it.dest+".bak", false
		if info, serr := os.Stat(it.dest); serr == nil {
			if !info.Mode().IsRegular() {
				rollbackSwappedSlice(swapped)
				return fmt.Errorf("%s is not a regular file", it.dest)
			}
			if existing, rerr := os.ReadFile(it.dest); rerr != nil || writeTempFileAtomic(bak, ".justforward-agent-upgrade-*", existing, 0755, 0755, true) != nil {
				rollbackSwappedSlice(swapped)
				return fmt.Errorf("backup %s failed", it.dest)
			}
			had = true
		} else if !os.IsNotExist(serr) {
			rollbackSwappedSlice(swapped)
			return serr
		}
		if err := writeTempFileAtomic(it.dest, ".justforward-agent-upgrade-*", it.data, 0755, 0755, true); err != nil {
			_ = os.Remove(bak)
			rollbackSwappedSlice(swapped)
			return fmt.Errorf("swap %s %s: %w", it.label, it.dest, err)
		}
		swapped = append(swapped, swappedExecutable{it.dest, bak, had})
	}
	withLock(&upgradeForegroundMu, func() { foregroundReexecTriggered, pendingForegroundRollback = false, swapped })
	if multiSource && !fellBack && len(ordered) > 0 {
		activeSource := ordered[0].name
		nextCount := mapBool(prevPref.Source == activeSource && prevPref.ConsecutiveCount > 0, prevPref.ConsecutiveCount+1, 1)
		saveUpgradeSourcePreference(upgradeSourcePreference{Source: activeSource, ConsecutiveCount: nextCount})
	}
	logf("self-upgrade verified & swapped binary=%s sha256=%s; restarting service", destPath, binHash[:16])
	if err := upgradeServiceRestart(); err != nil {
		if multiSource && !fellBack {
			saveUpgradeSourcePreference(prevPref)
		}
		rollbackPendingForegroundUpgrade()
		return fmt.Errorf("restart %s: %w", agentServiceName, err)
	}
	reexec := false
	withLock(&upgradeForegroundMu, func() {
		reexec = foregroundReexecTriggered
		doIf(!reexec, func() { pendingForegroundRollback = nil })
	})
	doIf(!reexec, func() { each(swapped, func(s swappedExecutable) { _ = os.Remove(s.backup) }) })
	return nil
}
func verifyStagedBin(binPath, verFlag, needle string, lowerHelp bool, helpNeedles ...string) error {
	if out, err := commandCombinedOutputWithTimeout(5*time.Second, binPath, verFlag); err != nil || !strings.Contains(string(out), needle) {
		if out2, err2 := commandCombinedOutputWithTimeout(5*time.Second, binPath, "--version"); err2 != nil || !strings.Contains(string(out2), needle) {
			return fmt.Errorf("unexpected version output: %s", compactLogOutput(string(out)))
		}
	}
	hout, _ := commandCombinedOutputWithTimeout(5*time.Second, binPath, "-h")
	hs := mapBool(lowerHelp, strings.ToLower(string(hout)), string(hout))
	for _, n := range helpNeedles {
		if !strings.Contains(hs, n) {
			return fmt.Errorf("binary help missing required flag %s", n)
		}
	}
	return nil
}
func writeTempFile(dir, pattern string, data []byte, dirMode, fileMode os.FileMode, syncFile bool) (string, error) {
	if err := os.MkdirAll(dir, dirMode); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", err
	}
	tp := tmp.Name()
	if err = tmp.Chmod(fileMode); err == nil {
		_, err = tmp.Write(data)
	}
	if err == nil && syncFile {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(tp)
		return "", err
	}
	return tp, nil
}
func writeTempFileAtomic(destPath, pattern string, data []byte, dirMode, fileMode os.FileMode, syncFile bool) error {
	tp, err := writeTempFile(filepath.Dir(destPath), pattern, data, dirMode, fileMode, syncFile)
	if err != nil {
		return err
	}
	if err := os.Rename(tp, destPath); err != nil {
		_ = os.Remove(tp)
		return err
	}
	return nil
}
func resolveUpgradeSourcePreferencePath() string {
	p := strings.TrimSpace(upgradeSourcePreferencePath)
	def := filepath.Join(primaryAgentStateDir, "upgrade_source_preference.json")
	if p != "" && filepath.Clean(p) != filepath.Clean(def) {
		return filepath.Clean(p)
	}
	if ov := strings.TrimSpace(upgradeBinaryDestPath); ov != "" && ov != agentBinaryPath {
		return filepath.Join(filepath.Dir(ov), "upgrade_source_preference.json")
	}
	return p
}
func loadUpgradeSourcePreference() upgradeSourcePreference {
	p := resolveUpgradeSourcePreferencePath()
	if p == "" {
		return upgradeSourcePreference{}
	}
	var pref upgradeSourcePreference
	withLock(&upgradeSourcePrefMu, func() {
		raw, err := os.ReadFile(p)
		if err != nil || len(raw) == 0 || len(raw) > 4096 {
			return
		}
		if json.Unmarshal(raw, &pref) != nil || strings.TrimSpace(pref.Source) == "" || pref.ConsecutiveCount <= 0 {
			pref = upgradeSourcePreference{}
		} else {
			pref.Source = strings.TrimSpace(pref.Source)
		}
	})
	return pref
}
func saveUpgradeSourcePreference(pref upgradeSourcePreference) {
	p := resolveUpgradeSourcePreferencePath()
	if p == "" {
		return
	}
	pref.Source = strings.TrimSpace(pref.Source)
	if pref.Source == "" || pref.ConsecutiveCount <= 0 {
		withLock(&upgradeSourcePrefMu, func() { _ = os.Remove(p) })
		return
	}
	pref.UpdatedAt = time.Now().Unix()
	raw, err := json.Marshal(pref)
	if err != nil {
		return
	}
	withLock(&upgradeSourcePrefMu, func() {
		_ = writeTempFileAtomic(p, ".justforward-upgrade-src-*", raw, 0755, 0644, true)
	})
}
func resetUpgradeSourcePreference() {
	saveUpgradeSourcePreference(upgradeSourcePreference{})
}
func selectUpgradeReleaseSources(
	ctx context.Context,
	srcs []releaseSourceBase,
	agentAsset string,
	pref upgradeSourcePreference,
	fetchSums func(context.Context, releaseSourceBase) (map[string]string, error),
) ([]releaseSourceBase, map[string]map[string]string, error) {
	sumsByBase := map[string]map[string]string{}
	if len(srcs) == 0 {
		return nil, sumsByBase, errors.New("no release sources configured")
	}
	if len(srcs) == 1 {
		sctx, scancel := context.WithTimeout(ctx, mapBool(upgradeFetchSumsTimeout > 0, upgradeFetchSumsTimeout, 20*time.Second))
		defer scancel()
		sums, err := fetchSums(sctx, srcs[0])
		if err != nil {
			return nil, sumsByBase, fmt.Errorf("release source %s failed for SHA256SUMS: %w", srcs[0].name, err)
		}
		sumsByBase[srcs[0].baseURL] = sums
		return slices.Clone(srcs), sumsByBase, nil
	}
	if idx := slices.IndexFunc(srcs, func(s releaseSourceBase) bool { return s.name == pref.Source }); idx >= 0 && pref.ConsecutiveCount >= upgradeSourceStreakThreshold {
		logf("self-upgrade using preferred release source=%s streak=%d (skipping probe)", srcs[idx].name, pref.ConsecutiveCount)
		return append([]releaseSourceBase{srcs[idx]}, slices.Delete(slices.Clone(srcs), idx, idx+1)...), sumsByBase, nil
	}
	raceProbe := func(timeout time.Duration) ([]releaseSourceBase, []string, bool) {
		pctx, pcancel := context.WithTimeout(ctx, timeout)
		defer pcancel()
		type probeRes struct {
			idx     int
			src     releaseSourceBase
			sums    map[string]string
			elapsed time.Duration
			err     error
		}
		ch := make(chan probeRes, len(srcs))
		for i, src := range srcs {
			go func(idx int, s releaseSourceBase) {
				started := time.Now()
				sums, err := fetchSums(pctx, s)
				if err == nil {
					err = probeReleaseBinaryCDN(pctx, s.baseURL+"/"+url.PathEscape(agentAsset), timeout)
				}
				ch <- probeRes{idx: idx, src: s, sums: sums, elapsed: time.Since(started), err: err}
			}(i, src)
		}
		var ordered []releaseSourceBase
		var errs []string
		hadTimeout := false
		for range srcs {
			r := <-ch
			if r.err == nil && len(ordered) == 0 {
				pcancel()
				sumsByBase[r.src.baseURL] = r.sums
				ordered = append([]releaseSourceBase{srcs[r.idx]}, slices.Delete(slices.Clone(srcs), r.idx, r.idx+1)...)
				logf("self-upgrade probe selected source=%s latency=%s", r.src.name, r.elapsed.Round(time.Millisecond))
			} else if r.err != nil {
				if errors.Is(r.err, context.DeadlineExceeded) || os.IsTimeout(r.err) || strings.Contains(r.err.Error(), "stalled") {
					hadTimeout = true
				}
				errs = append(errs, fmt.Sprintf("%s: %v", r.src.name, r.err))
			}
		}
		return ordered, errs, hadTimeout
	}
	probeTimeout := mapBool(upgradeSourceProbeTimeout > 0, upgradeSourceProbeTimeout, 5*time.Second)
	ordered, errs, hadTimeout := raceProbe(probeTimeout)
	if len(ordered) > 0 {
		return ordered, sumsByBase, nil
	}
	fallbackTimeout := mapBool(upgradeFetchSumsTimeout > 0, upgradeFetchSumsTimeout, 20*time.Second)
	if hadTimeout && fallbackTimeout > probeTimeout && ctx.Err() == nil {
		if ordered2, errs2, _ := raceProbe(fallbackTimeout); len(ordered2) > 0 {
			return ordered2, sumsByBase, nil
		} else if len(errs2) > 0 {
			errs = errs2
		}
	}
	return nil, sumsByBase, fmt.Errorf("all release sources failed access check (%s)", strings.Join(errs, "; "))
}
func probeReleaseBinaryCDN(ctx context.Context, binaryURL string, stallTimeout time.Duration) error {
	reqCtx, reqCancel := context.WithCancel(ctx)
	defer reqCancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, binaryURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "JustForward-Agent/"+Version)
	req.Header.Set("Range", "bytes=0-63")
	resp, err := (&http.Client{Transport: agentUpgradeHTTPTransport, CheckRedirect: checkReleaseUpgradeRedirect}).Do(req)
	if err != nil {
		return err
	}
	defer func() {
		reqCancel()
		_ = resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("HTTP %d from %s", resp.StatusCode, binaryURL)
	}
	if stallTimeout <= 0 {
		stallTimeout = 5 * time.Second
	}
	var stalled atomic.Bool
	stallTimer := time.AfterFunc(stallTimeout, func() {
		stalled.Store(true)
		reqCancel()
	})
	defer stallTimer.Stop()
	var magic [4]byte
	if _, err := io.ReadFull(resp.Body, magic[:]); err != nil {
		if stalled.Load() {
			return fmt.Errorf("probe stalled after %s from %s", stallTimeout, binaryURL)
		}
		return err
	}
	if !bytes.Equal(magic[:], []byte{0x7f, 'E', 'L', 'F'}) {
		return fmt.Errorf("probe response from %s is not an ELF binary", binaryURL)
	}
	return nil
}
func downloadReleaseAsset(ctx context.Context, targetURL string, maxBytes int64) ([]byte, error) {
	reqCtx, reqCancel := context.WithCancel(ctx)
	defer reqCancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "JustForward-Agent/"+Version)
	resp, err := (&http.Client{Transport: agentUpgradeHTTPTransport, CheckRedirect: checkReleaseUpgradeRedirect}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d from %s", resp.StatusCode, targetURL)
	}
	stallTimeout := mapBool(upgradeReadStallTimeout > 0, upgradeReadStallTimeout, 20*time.Second)
	var stalled atomic.Bool
	stallTimer := time.AfterFunc(stallTimeout, func() {
		stalled.Store(true)
		reqCancel()
	})
	defer stallTimer.Stop()
	lr := io.LimitReader(resp.Body, maxBytes+1)
	var out bytes.Buffer
	buf := make([]byte, 32<<10)
	for {
		n, rerr := lr.Read(buf)
		if n > 0 {
			stallTimer.Reset(stallTimeout)
			_, _ = out.Write(buf[:n])
			if int64(out.Len()) > maxBytes {
				return nil, fmt.Errorf("invalid asset size %d", out.Len())
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			if stalled.Load() {
				return nil, fmt.Errorf("download stalled after %s from %s", stallTimeout, targetURL)
			}
			return nil, rerr
		}
	}
	if out.Len() == 0 {
		return nil, errors.New("invalid asset size 0")
	}
	return out.Bytes(), nil
}
func parseSHA256SumsEntry(data []byte, assetName string) (string, error) {
	return parseSHA256SumsEntryWithRequired(data, assetName, true)
}
func parseSHA256SumsEntryWithRequired(data []byte, assetName string, required bool) (string, error) {
	sc, found := bufio.NewScanner(bytes.NewReader(data)), ""
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 || filepath.Base(strings.TrimPrefix(strings.TrimSpace(fields[1]), "*")) != assetName {
			continue
		}
		d := strings.ToLower(strings.TrimSpace(fields[0]))
		if _, err := hex.DecodeString(d); len(d) != 64 || err != nil {
			return "", fmt.Errorf("invalid sha256 for %s", assetName)
		}
		if found != "" && found != d {
			return "", fmt.Errorf("conflicting duplicate checksum entries for %s", assetName)
		}
		found = d
	}
	if err := sc.Err(); err != nil {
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
	want := map[string]elf.Machine{"amd64": elf.EM_X86_64, "arm64": elf.EM_AARCH64}[expectedArch]
	if (f.Type != elf.ET_EXEC && f.Type != elf.ET_DYN) || want == 0 || f.Machine != want {
		return fmt.Errorf("ELF mismatch type=%v machine=%v want=%v", f.Type, f.Machine, want)
	}
	return nil
}
func findExecutableSysVScript(serviceName string) string {
	if p := filepath.Join("/etc/init.d", strings.TrimSpace(serviceName)); strings.TrimSpace(serviceName) != "" && isExecutableFile(p) {
		return p
	}
	return ""
}
func detectInitSystemWithSysV(alpine, systemd bool, initScript string, lookPath func(string) (string, error)) (agentServiceManagerKind, string) {
	return detectInitSystemCore(alpine, true, systemd, initScript, lookPath)
}
func detectAgentInitSystem() (agentServiceManagerKind, string) {
	_, aErr := os.Stat("/etc/alpine-release")
	rcInfo, rcErr := os.Stat("/run/openrc")
	sdInfo, sdErr := os.Stat("/run/systemd/system")
	hasUnit := slices.ContainsFunc([]string{"/etc/systemd/system", "/lib/systemd/system"}, func(d string) bool {
		fi, err := os.Stat(filepath.Join(d, agentServiceName+".service"))
		return err == nil && !fi.IsDir()
	})
	initScript := findExecutableSysVScript(agentServiceName)
	rcAvail := rcErr == nil && rcInfo.IsDir() && initScript != ""
	return detectInitSystemCore(aErr == nil && rcAvail, rcAvail, sdErr == nil && sdInfo.IsDir() && hasUnit, initScript, exec.LookPath)
}
func detectInitSystemCore(preferRC, allowRC, allowSD bool, initScript string, lookPath func(string) (string, error)) (agentServiceManagerKind, string) {
	for _, c := range []struct {
		ok   bool
		bin  string
		kind agentServiceManagerKind
	}{{preferRC, "rc-service", serviceManagerOpenRC}, {allowSD, "systemctl", serviceManagerSystemd}, {allowRC, "rc-service", serviceManagerOpenRC}} {
		if c.ok {
			if p, err := lookPath(c.bin); err == nil && p != "" {
				return c.kind, p
			}
		}
	}
	return mapBool(initScript != "", serviceManagerSysV, serviceManagerNone), initScript
}
func startDetachedServiceCommand(bin string, args ...string) error {
	cmd := exec.Command(bin, args...)
	configureDetachedServiceCommand(cmd)
	if dn, err := os.OpenFile(os.DevNull, os.O_RDWR, 0); err == nil {
		cmd.Stdin, cmd.Stdout, cmd.Stderr = dn, dn, dn
		defer dn.Close()
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}
func restartAgentServiceNative() error {
	kind, bin := detectAgentInitSystem()
	switch kind {
	case serviceManagerOpenRC:
		return startDetachedServiceCommand(bin, agentServiceName, "restart")
	case serviceManagerSystemd:
		if out, err := commandCombinedOutputWithTimeout(30*time.Second, bin, "restart", "--no-block", agentServiceName); err != nil {
			return fmt.Errorf("systemctl restart failed: %w (%s)", err, compactLogOutput(string(out)))
		}
		return nil
	case serviceManagerSysV:
		return startDetachedServiceCommand(bin, "restart")
	default:
		var fn func(string) error
		withLock(&upgradeForegroundMu, func() { fn = upgradeForegroundReexec })
		if fn != nil {
			if err := fn(resolveAgentUpgradeDestPath()); err != nil {
				return err
			}
			withLock(&upgradeForegroundMu, func() { foregroundReexecTriggered = true })
			return nil
		}
		return errors.New("no supported init system found")
	}
}
func resolveUninstallPath(absPath string) string {
	clean, root := filepath.Clean(strings.TrimSpace(absPath)), filepath.Clean(strings.TrimSpace(uninstallRootDir))
	if clean == "" || clean == "." {
		return ""
	}
	if root == "" || root == "." || root == "/" || clean == root || strings.HasPrefix(clean, root+string(filepath.Separator)) {
		return clean
	}
	return filepath.Join(root, strings.TrimPrefix(clean, "/"))
}
func handleAgentUninstall(directive *agentUninstallDirective) {
	if directive != nil && directive.Requested && atomic.CompareAndSwapInt32(&uninstallStarted, 0, 1) {
		logf("agent uninstall requested reason=%q", strings.TrimSpace(directive.Reason))
		go performAgentUninstall()
	}
}
func performAgentUninstall() {
	agentShuttingDown.Store(true)
	clearSelfUpgradeRetryTimer()
	markAgentSuperseded()
	teardownAllManagedForwarding()
	kind, bin := detectAgentInitSystem()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	disableAuto := func(svc string) {
		switch kind {
		case serviceManagerOpenRC:
			if p, err := exec.LookPath("rc-update"); err == nil && p != "" {
				_, _ = runDirectCommand(ctx, p, "del", svc, "default")
			}
		case serviceManagerSystemd:
			_, _ = runDirectCommand(ctx, bin, "disable", svc)
		case serviceManagerSysV:
			for _, c := range []struct {
				bin  string
				args []string
			}{{"update-rc.d", []string{"-f", svc, "remove"}}, {"chkconfig", []string{svc, "off"}}} {
				if p, err := exec.LookPath(c.bin); err == nil && p != "" {
					_, _ = runDirectCommand(ctx, p, c.args...)
				}
			}
		}
	}
	if !isNamedAgentInstance() && !hostHasOtherAgentInstances() {
		seen := map[string]bool{}
		for _, item := range [][2]string{{"/etc/systemd/system", ".service"}, {"/lib/systemd/system", ".service"}, {"/etc/init.d", ""}} {
			entries, _ := os.ReadDir(resolveUninstallPath(item[0]))
			for _, e := range entries {
				if !e.IsDir() && (item[1] == "" || strings.HasSuffix(e.Name(), item[1])) {
					if name := strings.TrimSuffix(e.Name(), item[1]); uninstallLegacyServicePattern.MatchString(name) {
						seen[name] = true
					}
				}
			}
		}
		for _, svc := range slices.Sorted(maps.Keys(seen)) {
			switch kind {
			case serviceManagerOpenRC:
				_, _ = runDirectCommand(ctx, bin, svc, "stop")
			case serviceManagerSystemd:
				_, _ = runDirectCommand(ctx, bin, "stop", svc)
			case serviceManagerSysV:
				if p := filepath.Join(resolveUninstallPath("/etc/init.d"), svc); isExecutableFile(p) {
					_, _ = runDirectCommand(ctx, p, "stop")
				}
			}
			disableAuto(svc)
			for _, p := range []string{"/etc/systemd/system/" + svc + ".service", "/lib/systemd/system/" + svc + ".service", "/etc/init.d/" + svc, "/etc/conf.d/" + svc} {
				_ = os.Remove(resolveUninstallPath(p))
			}
		}
	}
	disableAuto(agentServiceName)
	doIf(kind == serviceManagerOpenRC, func() { _, _ = runDirectCommand(ctx, bin, agentServiceName, "zap") })
	each(append(slices.Clone(uninstallAgentUnitFiles), uninstallManagedFiles...), func(p string) {
		doIf(resolveUninstallPath(p) != "", func() { _ = os.Remove(resolveUninstallPath(p)) })
	})
	doIf(kind == serviceManagerSystemd, func() {
		_, _ = runDirectCommand(ctx, bin, "daemon-reload")
		_, _ = runDirectCommand(ctx, bin, "reset-failed", agentServiceName)
	})
	if pKey := currentInstancePanelKey(); pKey != "" {
		ln := "panel-" + pKey + ".lock"
		if d := strings.TrimSpace(os.Getenv("JUSTFORWARD_AGENT_LOCK_DIR")); d != "" {
			_ = os.Remove(filepath.Join(filepath.Clean(d), ln))
		}
		_ = os.Remove(resolveUninstallPath(filepath.Join(defaultPanelRunLockRootDir, ln)))
		_ = os.Remove(resolveUninstallPath(filepath.Join(defaultPanelTmpLockRootDir, ln)))
	}
	each([]string{strings.TrimSpace(upgradeBinaryDestPath), strings.TrimSpace(upgradeRuntimeDestPath)}, func(p string) {
		doIf(p != "" && p != agentBinaryPath && p != runtimeBinaryPath, func() { _ = os.Remove(p); _ = os.Remove(p + ".bak") })
	})
	if kind == serviceManagerNone {
		if exe, ok := resolvedSelfExecutablePath(); ok && filepath.Base(exe) == "justforward-agent" && !(isNamedAgentInstance() && (exe == filepath.Clean(primaryAgentBinaryPath) || exe == filepath.Clean(resolveUninstallPath(primaryAgentBinaryPath)))) {
			_, _ = os.Remove(exe), os.Remove(exe+".bak")
		}
	}
	preserveSiblings, etcRoot := !isNamedAgentInstance() && hostHasOtherAgentInstances(), filepath.Clean(currentEtcRootDir())
	for _, dp := range uninstallManagedDirectories {
		cd := filepath.Clean(strings.TrimSpace(dp))
		if !isNamedAgentInstance() && cd == etcRoot {
			each([]string{"agent", "runtime", "realm"}, func(sub string) { removeManagedUninstallDir(resolveUninstallPath(filepath.Join(etcRoot, sub))) })
		} else if !preserveSiblings || !slices.Contains([]string{"/etc/justforward-runtime", "/etc/justforward-tunnel-runtime", "/etc/justforward-gost", "/etc/justforward-tunnels"}, cd) {
			removeManagedUninstallDir(resolveUninstallPath(dp))
		}
	}
	doIf(isNamedAgentInstance(), func() {
		if d := filepath.Dir(resolveUninstallPath(agentBinaryPath)); d != "" && d != "." {
			_, _ = os.Remove(d), os.Remove(filepath.Dir(d))
		}
	})
	if r := resolveUninstallPath(etcRoot); r != "" {
		_, _ = os.Remove(filepath.Join(r, "instances")), os.Remove(r)
	}
	doIf(kind == serviceManagerSystemd, func() { _, _ = runDirectCommand(ctx, bin, "stop", "--no-block", agentServiceName) })
	time.Sleep(200 * time.Millisecond)
	os.Exit(0)
}
