package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

func signalChan(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func logRateLimited(key string, interval time.Duration, format string, args ...any) {
	if shouldLogAgentReport(key, interval) {
		logf(format, args...)
	}
}

func listenPortOwnerSummary(port int) string {
	if port <= 0 {
		return ""
	}
	portText := strconv.Itoa(port)
	probes := []struct {
		name       string
		args       []string
		filterPort bool
	}{
		{"ss", []string{"-ltnup"}, true},
		{"lsof", []string{"-nP", "-iTCP:" + portText, "-sTCP:LISTEN"}, false},
		{"lsof", []string{"-nP", "-iUDP:" + portText}, false},
		{"fuser", []string{"-v", "-n", "tcp", portText}, false},
		{"fuser", []string{"-v", "-n", "udp", portText}, false},
	}
	for _, p := range probes {
		if _, err := exec.LookPath(p.name); err != nil {
			continue
		}
		out, _ := commandCombinedOutputWithTimeout(3*time.Second, p.name, p.args...)
		text := strings.TrimSpace(string(out))
		if p.filterPort {
			text = filterListenPortLines(text, portText)
		}
		if text != "" {
			return compactLogOutput(p.name + " " + strings.Join(p.args, " ") + ": " + text)
		}
	}
	return ""
}

func filterListenPortLines(text, portText string) string {
	if strings.TrimSpace(text) == "" {
		return ""
	}
	var matched []string
	for _, line := range strings.Split(text, "\n") {
		if line = strings.TrimSpace(line); listenPortLineMatches(line, portText) {
			matched = append(matched, line)
		}
	}
	return strings.Join(matched, "\n")
}

func listenPortLineMatches(line, portText string) bool {
	needle := ":" + portText
	for offset := 0; ; {
		idx := strings.Index(line[offset:], needle)
		if idx < 0 {
			return false
		}
		end := offset + idx + len(needle)
		if end >= len(line) || line[end] < '0' || line[end] > '9' {
			return true
		}
		offset = end
	}
}

func compactLogOutput(text string) string {
	var parts []string
	for _, line := range strings.Split(strings.ReplaceAll(strings.TrimSpace(text), "\r\n", "\n"), "\n") {
		if line = strings.Join(strings.Fields(line), " "); line != "" {
			parts = append(parts, line)
		}
	}
	compact := strings.Join(parts, " | ")
	if len(compact) > 900 {
		return compact[:900] + "..."
	}
	return compact
}

func compactLogField(value string, limit int) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, value)
	compact := strings.Join(strings.Fields(strings.TrimSpace(cleaned)), " ")
	if compact == "" {
		return "-"
	}
	if limit > 0 && len(compact) > limit {
		return compact[:limit] + "..."
	}
	return compact
}

func osInfo() string {
	if b, err := os.ReadFile("/etc/os-release"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			if name, ok := strings.CutPrefix(line, "PRETTY_NAME="); ok {
				return strings.Trim(name, `"`)
			}
		}
	}
	return runtime.GOOS + "/" + runtime.GOARCH
}

func publicIPs() (string, string) {
	publicIPMu.Lock()
	ipv4, ipv6 := publicIPv4Cache, publicIPv6Cache
	if (publicIPCheckedAt.IsZero() || time.Since(publicIPCheckedAt) >= publicIPRefreshInterval) && !publicIPRefreshRunning {
		publicIPRefreshRunning = true
		go refreshPublicIPs()
	}
	publicIPMu.Unlock()
	return ipv4, ipv6
}

func refreshPublicIPs() {
	localV4, localV6, localErr := localPublicAddresses()
	ipv4Ch, ipv6Ch := make(chan string, 1), make(chan string, 1)
	go func() {
		ipv4Ch <- fetchPublicIP([]string{"https://api.ipify.org", "https://ipv4.icanhazip.com", "https://v4.ident.me"}, false)
	}()
	go func() {
		if len(localV6) > 0 && localV6[0] != "" {
			ipv6Ch <- localV6[0]
			return
		}
		ipv6Ch <- fetchPublicIP([]string{"https://api6.ipify.org", "https://ipv6.icanhazip.com", "https://v6.ident.me"}, true)
	}()
	applyRefreshedPublicIPs(<-ipv4Ch, <-ipv6Ch, localV4, localV6, localErr)
}

func applyRefreshedPublicIPs(ipv4, ipv6 string, localV4, localV6 []string, localErr error) bool {
	publicIPMu.Lock()
	prevIPv4, prevIPv6, prevV4Addrs, prevV6Addrs := publicIPv4Cache, publicIPv6Cache, publicIPv4AddressesCache, publicIPv6AddressesCache
	if ipv4 != "" {
		publicIPv4Cache = ipv4
	}
	if ipv6 != "" {
		publicIPv6Cache = ipv6
	}
	publicIPCheckedAt = time.Now()
	baseV4, baseV6 := prevV4Addrs, prevV6Addrs
	if localErr == nil {
		baseV4, baseV6 = localV4, localV6
	}
	nextV4Addrs := canonicalPublicAddresses(append(slices.Clone(baseV4), publicIPv4Cache), false)
	nextV6Addrs := canonicalPublicAddresses(append(slices.Clone(baseV6), publicIPv6Cache), true)
	publicIPv4AddressesCache, publicIPv6AddressesCache = nextV4Addrs, nextV6Addrs
	addressChanged := publicIPv4Cache != prevIPv4 || publicIPv6Cache != prevIPv6 || !slices.Equal(prevV4Addrs, nextV4Addrs) || !slices.Equal(prevV6Addrs, nextV6Addrs)
	publicIPRefreshRunning = false
	publicIPMu.Unlock()
	if addressChanged {
		logf("[HostAddress] public IP change detected; requesting configuration refresh")
		wakeHeartbeat()
	}
	return addressChanged
}

func fetchPublicIP(urls []string, expectIPv6 bool) string {
	if len(urls) == 0 {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	results := make(chan string, len(urls))
	for _, u := range urls {
		go func(target string) {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
			if err != nil {
				results <- ""
				return
			}
			res, err := agentPublicHTTPClient.Do(req)
			if err != nil {
				results <- ""
				return
			}
			body, _ := io.ReadAll(io.LimitReader(res.Body, 128))
			_ = res.Body.Close()
			ip := ""
			if parsed := net.ParseIP(strings.TrimSpace(string(body))); res.StatusCode < 300 && parsed != nil {
				if isV4 := parsed.To4() != nil; expectIPv6 && !isV4 {
					ip = parsed.String()
				} else if !expectIPv6 && isV4 {
					ip = parsed.To4().String()
				}
			}
			results <- ip
		}(u)
	}
	for range urls {
		select {
		case ip := <-results:
			if ip != "" {
				cancel()
				return ip
			}
		case <-ctx.Done():
			return ""
		}
	}
	return ""
}

func publicIPv6Literal(value string) string {
	ip := net.ParseIP(strings.Trim(strings.TrimSpace(value), "[]"))
	if ip == nil || ip.To4() != nil || !ip.IsGlobalUnicast() || isUniqueLocalIPv6(ip) {
		return ""
	}
	return ip.String()
}

func isUniqueLocalIPv6(ip net.IP) bool {
	ip = ip.To16()
	return ip != nil && ip[0]&0xfe == 0xfc
}

func readMeminfo() map[string]uint64 {
	out := map[string]uint64{}
	b, _ := os.ReadFile("/proc/meminfo")
	for _, line := range strings.Split(string(b), "\n") {
		if fields := strings.Fields(line); len(fields) >= 2 {
			v, _ := strconv.ParseUint(fields[1], 10, 64)
			out[strings.TrimSuffix(fields[0], ":")] = v * 1024
		}
	}
	return out
}

func memTotalFrom(m map[string]uint64) uint64 { return m["MemTotal"] }
func memTotal() uint64                        { return memTotalFrom(readMeminfo()) }

func memUsedFrom(m map[string]uint64) uint64 {
	if total, avail := m["MemTotal"], m["MemAvailable"]; total > avail {
		return total - avail
	}
	return 0
}

func usagePercent(used, total uint64) int {
	if total == 0 {
		return 0
	}
	return int(used * 100 / total)
}

func uptime() int64 {
	b, _ := os.ReadFile("/proc/uptime")
	if f := strings.Fields(string(b)); len(f) > 0 {
		v, _ := strconv.ParseFloat(f[0], 64)
		return int64(v)
	}
	return 0
}

func readAgentBootID() string {
	raw, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func cpuInfo() string {
	model, cores := "", runtime.NumCPU()
	if b, err := os.ReadFile("/proc/cpuinfo"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(line, "model name") {
				if _, val, ok := strings.Cut(line, ":"); ok {
					model = strings.TrimSpace(val)
				}
				break
			}
		}
	}
	if model == "" {
		model = "Unknown CPU"
	}
	if cores <= 0 {
		return model
	}
	if cores == 1 {
		return fmt.Sprintf("%s 1 Virtual Core", model)
	}
	return fmt.Sprintf("%s %d Virtual Cores", model, cores)
}

type cpuTimes struct {
	Idle, Total uint64
}

func cpuUsage() int {
	current, ok := readCPUTimes()
	if !ok {
		return cpuLoadAveragePercentFallback()
	}
	cpuUsageMu.Lock()
	ready := previousCPUReady
	if !ready {
		previousCPUTimes, previousCPUReady = current, true
	}
	cpuUsageMu.Unlock()
	if !ready {
		time.Sleep(200 * time.Millisecond)
		if next, ok := readCPUTimes(); ok {
			current = next
		}
	}
	return cpuUsageFromTimes(current)
}

func cpuUsageFromTimes(current cpuTimes) int {
	cpuUsageMu.Lock()
	defer cpuUsageMu.Unlock()
	previous := previousCPUTimes
	previousCPUTimes, previousCPUReady = current, true
	if current.Total <= previous.Total {
		return 0
	}
	totalDelta := current.Total - previous.Total
	idleDelta := uint64(0)
	if current.Idle > previous.Idle {
		idleDelta = current.Idle - previous.Idle
	}
	if idleDelta >= totalDelta {
		return 0
	}
	return min(max(int(((totalDelta-idleDelta)*100+totalDelta/2)/totalDelta), 0), 100)
}

func readCPUTimes() (cpuTimes, bool) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return cpuTimes{}, false
	}
	for _, line := range strings.Split(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || fields[0] != "cpu" {
			continue
		}
		var total, idle uint64
		for i, field := range fields[1:] {
			v, _ := strconv.ParseUint(field, 10, 64)
			total += v
			if i == 3 || i == 4 {
				idle += v
			}
		}
		return cpuTimes{Idle: idle, Total: total}, total > 0
	}
	return cpuTimes{}, false
}

func cpuLoadAveragePercentFallback() int {
	b, _ := os.ReadFile("/proc/loadavg")
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return 0
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	return min(max(int((v/float64(max(runtime.NumCPU(), 1)))*100+0.5), 0), 100)
}

func netBytes(idx int) uint64 {
	b, _ := os.ReadFile("/proc/net/dev")
	var total uint64
	col := 9
	if idx == 0 {
		col = 1
	}
	for _, line := range strings.Split(string(b), "\n") {
		if !strings.Contains(line, ":") || strings.Contains(line, "lo:") {
			continue
		}
		if parts := strings.Fields(strings.ReplaceAll(line, ":", " ")); len(parts) > 9 {
			v, _ := strconv.ParseUint(parts[col], 10, 64)
			total += v
		}
	}
	return total
}

func shouldLogAgentReport(key string, interval time.Duration) bool {
	now := time.Now()
	agentReportLogMu.Lock()
	defer agentReportLogMu.Unlock()
	pruneTimeMapLocked(agentReportLogAt, now, agentMemoryCacheRetention, agentReportLogMaxKeys)
	if last := agentReportLogAt[key]; !last.IsZero() && now.Sub(last) < interval {
		return false
	}
	agentReportLogAt[key] = now
	return true
}

func isEnvTruthy(value string) bool {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func logVerbosef(format string, args ...any) {
	if agentVerboseLogs {
		logf(format, args...)
	}
}

func logf(format string, args ...any) {
	now := time.Now()
	line := now.Format(time.RFC3339) + " " + fmt.Sprintf(format, args...) + "\n"
	fmt.Print(line)
	if agentShuttingDown.Load() || atomic.LoadInt32(&uninstallStarted) != 0 {
		return
	}
	agentLogMu.Lock()
	defer agentLogMu.Unlock()
	if err := appendAgentDailyLog(agentLogPath, now, line); err != nil {
		reportAgentLogError("write", err)
	}
	pruneAgentLocalLogsLocked()
}

func startAgentLogMaintenance() {
	agentLogMaintenanceOnce.Do(func() {
		pruneAgentLocalLogs()
		go func() {
			ticker := time.NewTicker(agentLogSizeCheckInterval)
			defer ticker.Stop()
			for range ticker.C {
				pruneAgentLocalLogs()
			}
		}()
	})
}

func pruneAgentRuntimeData() {
	pruneAgentLocalLogs()
	pruneAgentMemoryCaches()
}

func pruneAgentLocalLogs() {
	agentLogMu.Lock()
	defer agentLogMu.Unlock()
	pruneAgentLocalLogsLocked()
}

func pruneAgentLocalLogsLocked() {
	now := time.Now()
	checkSizes := agentLogSizePrunedAt.IsZero() || now.Sub(agentLogSizePrunedAt) >= agentLogSizeCheckInterval
	checkRetention := agentLogRetentionPrunedAt.IsZero() || now.Sub(agentLogRetentionPrunedAt) >= agentLogRetentionCheckInterval
	if !checkSizes && !checkRetention {
		return
	}
	if err := rotateAgentLogFile(agentLogPath, now); err != nil {
		reportAgentLogError("rotation", err)
	}
	if checkSizes {
		agentLogSizePrunedAt = now
	}
	if checkRetention {
		agentLogRetentionPrunedAt = now
	}
	pruneLogDirectory(agentLogDir, agentLogPath, now, checkRetention, logPruneLimits{
		fileMaxBytes: agentLogMaxBytes, fileTailBytes: agentLogTailBytes, minimumTail: agentLogMinimumTailBytes,
		directoryMax: agentLogDirectoryMaxBytes, directoryTarget: agentLogDirectoryTargetBytes, retention: agentLogRetention,
	})
}

type logPruneLimits struct {
	fileMaxBytes, fileTailBytes, minimumTail, directoryMax, directoryTarget int64
	retention                                                               time.Duration
}

type logFileUsage struct {
	path    string
	size    int64
	modTime time.Time
}

func pruneLogDirectory(dir, primaryPath string, now time.Time, checkRetention bool, limits logPruneLimits) {
	paths, err := filepath.Glob(filepath.Join(dir, "*.log"))
	if err != nil || len(paths) == 0 {
		paths = []string{primaryPath}
	}
	for _, path := range paths {
		if day, ok := agentLogArchiveDay(primaryPath, path, now.Location()); ok && day.Before(agentLogRetentionStart(now)) {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				reportAgentLogError("cleanup", err)
			}
			continue
		}
		pruneAgentLocalLogFile(path, now, checkRetention, limits)
	}
	enforceLogDirectoryLimit(paths, primaryPath, limits)
}

func pruneAgentLocalLogFile(path string, now time.Time, checkRetention bool, limits logPruneLimits) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return
	}
	if info.Size() > limits.fileMaxBytes {
		trimLogFileTail(path, limits.fileTailBytes)
	}
	if !checkRetention || limits.retention <= 0 {
		return
	}
	if info, err = os.Stat(path); err != nil || !info.Mode().IsRegular() {
		return
	}
	cutoff := now.Add(-limits.retention)
	if _, isArchive := agentLogArchiveDay(agentLogPath, path, now.Location()); filepath.Base(path) == filepath.Base(agentLogPath) || isArchive {
		cutoff = agentLogRetentionStart(now)
	}
	if info.ModTime().Before(cutoff) {
		_ = os.Truncate(path, 0)
		return
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	lines := strings.Split(string(raw), "\n")
	retained, changed := make([]string, 0, len(lines)), false
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if t, ok := parseLogLineTime(line); ok && t.Before(cutoff) {
			changed = true
			continue
		}
		retained = append(retained, line)
	}
	if changed {
		var out []byte
		if len(retained) > 0 {
			out = []byte(strings.Join(retained, "\n") + "\n")
		}
		_ = os.WriteFile(path, out, 0644)
	}
	if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Size() > limits.fileMaxBytes {
		trimLogFileTail(path, limits.fileTailBytes)
	}
}

func parseLogLineTime(line string) (time.Time, bool) {
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return time.Time{}, false
	}
	if parsed, err := time.Parse(time.RFC3339, fields[0]); err == nil {
		return parsed, true
	}
	if len(fields) >= 2 {
		for _, layout := range []string{"2006/01/02 15:04:05.000000", "2006/01/02 15:04:05"} {
			if parsed, err := time.ParseInLocation(layout, fields[0]+" "+fields[1], time.Local); err == nil {
				return parsed, true
			}
		}
	}
	return time.Time{}, false
}

func enforceLogDirectoryLimit(paths []string, primaryPath string, limits logPruneLimits) {
	if limits.directoryMax <= 0 || limits.directoryTarget <= 0 {
		return
	}
	cleanPrimary := filepath.Clean(primaryPath)
	files := make([]logFileUsage, 0, len(paths))
	var total int64
	for _, path := range paths {
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			files = append(files, logFileUsage{path: path, size: info.Size(), modTime: info.ModTime()})
			total += info.Size()
		}
	}
	if total <= limits.directoryMax {
		return
	}
	shrink := func(f *logFileUsage, keep int64) {
		before := f.size
		if keep > 0 {
			trimLogFileTail(f.path, keep)
		} else {
			_ = os.Truncate(f.path, 0)
		}
		if info, err := os.Stat(f.path); err == nil {
			f.size = info.Size()
			total -= before - info.Size()
		}
	}
	sort.Slice(files, func(i, j int) bool {
		if files[i].size == files[j].size {
			return files[i].modTime.Before(files[j].modTime)
		}
		return files[i].size > files[j].size
	})
	for i := range files {
		if total <= limits.directoryTarget {
			return
		}
		keep := limits.minimumTail
		if filepath.Clean(files[i].path) == cleanPrimary && limits.fileTailBytes > keep {
			keep = limits.fileTailBytes
		}
		if keep >= 0 && files[i].size > keep {
			shrink(&files[i], keep)
		}
	}
	if total <= limits.directoryTarget {
		return
	}
	sort.Slice(files, func(i, j int) bool {
		ip, jp := filepath.Clean(files[i].path) == cleanPrimary, filepath.Clean(files[j].path) == cleanPrimary
		if ip != jp {
			return !ip
		}
		return files[i].modTime.Before(files[j].modTime)
	})
	for i := range files {
		if total <= limits.directoryTarget {
			return
		}
		if files[i].size <= 0 {
			continue
		}
		keep := int64(0)
		if filepath.Clean(files[i].path) == cleanPrimary {
			keep = limits.minimumTail
		}
		shrink(&files[i], keep)
	}
}

func trimLogFileTail(path string, keepBytes int64) {
	if keepBytes <= 0 || keepBytes > int64(int(keepBytes)) {
		return
	}
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() || info.Size() <= keepBytes {
		return
	}
	buf := make([]byte, int(keepBytes))
	n, err := f.ReadAt(buf, info.Size()-keepBytes)
	if err != nil && err != io.EOF {
		return
	}
	data := buf[:n]
	if idx := bytes.IndexByte(data, '\n'); idx >= 0 && idx+1 < len(data) {
		data = data[idx+1:]
	}
	_ = os.WriteFile(path, data, 0644)
}

func pruneAgentMemoryCaches() {
	now := time.Now()
	if !agentMemoryPrunedAt.IsZero() && now.Sub(agentMemoryPrunedAt) < time.Hour {
		return
	}
	agentMemoryPrunedAt = now
	agentReportLogMu.Lock()
	pruneTimeMapLocked(agentReportLogAt, now, agentMemoryCacheRetention, agentReportLogMaxKeys)
	agentReportLogMu.Unlock()
	actionEpochMu.Lock()
	pruneIssuedAtMapLocked(latestActionIssuedAt, now, agentMemoryCacheRetention)
	for key := range latestActionConfigRevision {
		if _, exists := latestActionIssuedAt[key]; !exists {
			delete(latestActionConfigRevision, key)
		}
	}
	actionEpochMu.Unlock()
	runtimeActionMu.Lock()
	for key, state := range runtimeActionCache {
		if state.CheckedAt.IsZero() || now.Sub(state.CheckedAt) > agentMemoryCacheRetention {
			delete(runtimeActionCache, key)
		}
	}
	runtimeActionMu.Unlock()
}

func pruneTimeMapLocked(values map[string]time.Time, now time.Time, maxAge time.Duration, maxKeys int) {
	if len(values) == 0 {
		return
	}
	for key, seenAt := range values {
		if seenAt.IsZero() || now.Sub(seenAt) > maxAge {
			delete(values, key)
		}
	}
	if maxKeys <= 0 || len(values) <= maxKeys {
		return
	}
	type entry struct {
		key string
		at  time.Time
	}
	entries := make([]entry, 0, len(values))
	for key, seenAt := range values {
		entries = append(entries, entry{key, seenAt})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].at.Before(entries[j].at) })
	for i := 0; i < len(entries)-maxKeys; i++ {
		delete(values, entries[i].key)
	}
}

func pruneIssuedAtMapLocked(values map[string]int64, now time.Time, maxAge time.Duration) {
	for key, issuedAt := range values {
		if at := unixMillisOrSecondsTime(issuedAt); at.IsZero() || now.Sub(at) > maxAge {
			delete(values, key)
		}
	}
}

func unixMillisOrSecondsTime(value int64) time.Time {
	if value <= 0 {
		return time.Time{}
	}
	if value > 1_000_000_000_000 {
		return time.UnixMilli(value)
	}
	return time.Unix(value, 0)
}

func fatal(format string, args ...any) {
	logf(format, args...)
	os.Exit(1)
}
