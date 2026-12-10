package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

type osProcessEntry struct {
	PID  int
	PPID int
	Exe  string
	Args []string
}

type orphanedManagedProcess struct {
	PID         int
	ServiceName string
	Kind        string // "gost", "realm", "realm-tunnel", "socat"
	Port        int
	Protocol    string
	ConfigPath  string
	Legacy      bool
}

var (
	realmPortConfigFilePattern = regexp.MustCompile(`^realm-([0-9]+)-(tcp|udp|both)\.toml$`)
	socatManagedListenPattern  = regexp.MustCompile(`^(TCP4|TCP6|TCP|UDP4|UDP6|UDP)-LISTEN:([0-9]+),.*fork,reuseaddr`)
	socatManagedDialPattern    = regexp.MustCompile(`^(TCP|TCP6|UDP|UDP6):.+:[0-9]+$`)

	// Overridable hooks/paths for deterministic unit tests without root.
	listOSProcessesFn               = listOSProcessesDefault
	killOrphanPIDFn                 = killOSPIDDefault
	isOrphanPIDAliveFn              = isOSPIDRunningDefault
	orphanGostRuntimeConfigPath     = runtimeConfigPath
	orphanGostTunnelConfigPath      = tunnelRuntimeConfigPath
	orphanGostAPIDir                = gostAPIDir
	orphanRealmAPIDir               = realmAPIDir
	orphanManagedRealmConfigDir     = managedRealmConfigDir
	orphanRealmTunnelExitConfigPath = realmTunnelExitConfigPath
)

func (s *managedProcessSupervisor) activePIDs() map[int]bool {
	s.mu.Lock()
	procs := make([]*supervisedProcess, 0, len(s.processes))
	for _, proc := range s.processes {
		if proc != nil {
			procs = append(procs, proc)
		}
	}
	s.mu.Unlock()

	pids := make(map[int]bool, len(procs))
	for _, proc := range procs {
		proc.mu.Lock()
		if proc.running && proc.pid > 0 {
			pids[proc.pid] = true
		}
		proc.mu.Unlock()
	}
	return pids
}

func listOSProcessesDefault() []osProcessEntry {
	if runtime.GOOS == "windows" {
		return nil
	}
	selfPID := os.Getpid()
	parentPID := os.Getppid()

	if procEntries, err := os.ReadDir("/proc"); err == nil && len(procEntries) > 0 {
		out := make([]osProcessEntry, 0, 64)
		sawNumeric := false
		for _, d := range procEntries {
			if !d.IsDir() {
				continue
			}
			pid, convErr := strconv.Atoi(d.Name())
			if convErr != nil || pid <= 1 {
				continue
			}
			sawNumeric = true
			if pid == selfPID || pid == parentPID {
				continue
			}
			pidDir := "/proc/" + d.Name()
			exe, _ := os.Readlink(pidDir + "/exe")
			exe = strings.TrimSuffix(strings.TrimSpace(exe), " (deleted)")
			rawCmd, readErr := os.ReadFile(pidDir + "/cmdline")
			var args []string
			if readErr == nil && len(rawCmd) > 0 {
				trimmed := strings.TrimRight(string(rawCmd), "\x00")
				if trimmed != "" {
					args = strings.Split(trimmed, "\x00")
				}
			}
			if exe == "" && len(args) == 0 {
				continue
			}
			ppid := readProcStatPPID(pidDir + "/stat")
			out = append(out, osProcessEntry{PID: pid, PPID: ppid, Exe: exe, Args: args})
		}
		if sawNumeric {
			return out
		}
	}

	outBytes, err := commandOutputWithTimeout(3*time.Second, "ps", "-ax", "-o", "pid=,ppid=,command=")
	if err != nil || len(outBytes) == 0 {
		return nil
	}
	lines := strings.Split(strings.ReplaceAll(string(outBytes), "\r\n", "\n"), "\n")
	out := make([]osProcessEntry, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		pid, convErr := strconv.Atoi(fields[0])
		if convErr != nil || pid <= 1 || pid == selfPID || pid == parentPID {
			continue
		}
		ppid, _ := strconv.Atoi(fields[1])
		out = append(out, osProcessEntry{
			PID:  pid,
			PPID: ppid,
			Args: fields[2:],
		})
	}
	return out
}

func readProcStatPPID(statPath string) int {
	raw, err := os.ReadFile(statPath)
	if err != nil || len(raw) == 0 {
		return 0
	}
	text := string(raw)
	closeParen := strings.LastIndexByte(text, ')')
	if closeParen < 0 || closeParen+1 >= len(text) {
		return 0
	}
	fields := strings.Fields(text[closeParen+1:])
	if len(fields) < 2 {
		return 0
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil || ppid < 0 {
		return 0
	}
	return ppid
}

func isShellInterpreterToken(tok string) bool {
	base := filepath.Base(strings.TrimSpace(tok))
	switch base {
	case "sh", "bash", "dash", "ash", "zsh":
		return true
	default:
		return false
	}
}

func effectiveManagedProcessArgv(entry osProcessEntry) (string, []string) {
	exeBase := ""
	if strings.TrimSpace(entry.Exe) != "" {
		exeBase = filepath.Base(strings.TrimSpace(entry.Exe))
	}
	args := entry.Args
	if len(args) >= 2 && isShellInterpreterToken(args[0]) {
		secondBase := filepath.Base(strings.TrimSpace(args[1]))
		switch secondBase {
		case "justforward-runtime", "gost", "realm", "socat":
			args = args[1:]
			exeBase = secondBase
		}
	}
	if (exeBase == "" || isShellInterpreterToken(exeBase)) && len(args) > 0 {
		exeBase = filepath.Base(strings.TrimSpace(args[0]))
	}
	return exeBase, args
}

func extractShortFlagValue(args []string, flag string) string {
	prefix := flag + "="
	for i := 0; i < len(args); i++ {
		arg := strings.TrimSpace(args[i])
		if arg == flag && i+1 < len(args) {
			return strings.TrimSpace(args[i+1])
		}
		if strings.HasPrefix(arg, prefix) {
			return strings.TrimSpace(strings.TrimPrefix(arg, prefix))
		}
	}
	return ""
}

func classifyOrphanedManagedProcess(entry osProcessEntry) (orphanedManagedProcess, bool) {
	if entry.PID <= 1 {
		return orphanedManagedProcess{}, false
	}
	binBase, argv := effectiveManagedProcessArgv(entry)
	switch binBase {
	case "justforward-runtime", "gost":
		cfgRaw := extractShortFlagValue(argv, "-C")
		if cfgRaw == "" {
			return orphanedManagedProcess{}, false
		}
		cfgClean := filepath.Clean(cfgRaw)
		switch cfgClean {
		case filepath.Clean(orphanGostRuntimeConfigPath):
			return orphanedManagedProcess{PID: entry.PID, ServiceName: runtimeServiceName, Kind: "gost", ConfigPath: cfgClean}, true
		case filepath.Clean(orphanGostTunnelConfigPath):
			return orphanedManagedProcess{PID: entry.PID, ServiceName: tunnelRuntimeServiceName, Kind: "gost", ConfigPath: cfgClean}, true
		case filepath.Clean(legacyRuntimeConfigPath), filepath.Clean(legacyGostConfigPath):
			if isNamedAgentInstance() {
				return orphanedManagedProcess{}, false
			}
			return orphanedManagedProcess{PID: entry.PID, ServiceName: runtimeServiceName, Kind: "gost", ConfigPath: cfgClean, Legacy: true}, true
		case filepath.Clean(legacyTunnelRuntimeConfigPath), filepath.Clean(legacyTunnelConfigPath):
			if isNamedAgentInstance() {
				return orphanedManagedProcess{}, false
			}
			return orphanedManagedProcess{PID: entry.PID, ServiceName: tunnelRuntimeServiceName, Kind: "gost", ConfigPath: cfgClean, Legacy: true}, true
		}
		if filepath.Dir(cfgClean) == filepath.Clean(filepath.Dir(orphanGostRuntimeConfigPath)) || filepath.Dir(cfgClean) == filepath.Clean(managedRuntimeConfigDir) {
			return orphanedManagedProcess{PID: entry.PID, Kind: "gost", ConfigPath: cfgClean, Legacy: true}, true
		}
		return orphanedManagedProcess{}, false

	case "realm":
		if apiUnixRaw := extractShortFlagValue(argv, "--api-unix"); apiUnixRaw != "" {
			switch filepath.Clean(apiUnixRaw) {
			case filepath.Clean(filepath.Join(orphanRealmAPIDir, realmTunnelExitServiceName+".sock")):
				return orphanedManagedProcess{PID: entry.PID, ServiceName: realmTunnelExitServiceName, Kind: "realm-tunnel", ConfigPath: filepath.Clean(extractShortFlagValue(argv, "-c"))}, true
			case filepath.Clean(filepath.Join(orphanRealmAPIDir, realmRuntimeServiceName+".sock")):
				return orphanedManagedProcess{PID: entry.PID, ServiceName: realmRuntimeServiceName, Kind: "realm-shared"}, true
			}
		}
		if cfgRaw := extractShortFlagValue(argv, "-c"); cfgRaw != "" {
			cfgClean := filepath.Clean(cfgRaw)
			if cfgClean == filepath.Clean(orphanRealmTunnelExitConfigPath) {
				return orphanedManagedProcess{PID: entry.PID, ServiceName: realmTunnelExitServiceName, Kind: "realm-tunnel", ConfigPath: cfgClean}, true
			}
			if filepath.Dir(cfgClean) == filepath.Clean(orphanManagedRealmConfigDir) {
				if m := realmPortConfigFilePattern.FindStringSubmatch(filepath.Base(cfgClean)); len(m) == 3 {
					if port, err := strconv.Atoi(m[1]); err == nil && port >= 1 && port <= 65535 {
						return orphanedManagedProcess{PID: entry.PID, ServiceName: realmProcessName(port, m[2]), Kind: "realm", Port: port, Protocol: m[2], ConfigPath: cfgClean}, true
					}
				}
			}
			return orphanedManagedProcess{}, false
		}
		if listenRaw, remoteRaw := extractShortFlagValue(argv, "-l"), extractShortFlagValue(argv, "-r"); listenRaw != "" && remoteRaw != "" && !isNamedAgentInstance() && !hostHasOtherAgentInstances() {
			if port := addrPort(listenRaw); port >= 1 && port <= 65535 {
				return orphanedManagedProcess{PID: entry.PID, ServiceName: "justforward-realm-" + strconv.Itoa(port), Kind: "realm", Port: port, Protocol: "both", Legacy: true}, true
			}
		}
		return orphanedManagedProcess{}, false

	case "socat":
		if len(argv) != 3 {
			return orphanedManagedProcess{}, false
		}
		m := socatManagedListenPattern.FindStringSubmatch(strings.TrimSpace(argv[1]))
		if len(m) != 3 || !socatManagedDialPattern.MatchString(strings.TrimSpace(argv[2])) {
			return orphanedManagedProcess{}, false
		}
		port, err := strconv.Atoi(m[2])
		if err != nil || port < 1 || port > 65535 {
			return orphanedManagedProcess{}, false
		}
		proto := "tcp"
		if strings.HasPrefix(strings.ToUpper(m[1]), "UDP") {
			proto = "udp"
		}
		return orphanedManagedProcess{PID: entry.PID, ServiceName: socatProcessName(port, proto), Kind: "socat", Port: port, Protocol: proto}, true
	}
	return orphanedManagedProcess{}, false
}

func scanOrphanedManagedProcesses() []orphanedManagedProcess {
	supervised := processSupervisor.activePIDs()
	selfPID := os.Getpid()
	parentPID := os.Getppid()
	entries := listOSProcessesFn()
	seen := make(map[int]bool, len(entries))
	orphans := make([]orphanedManagedProcess, 0, 8)
	for _, entry := range entries {
		if entry.PID <= 1 || entry.PID == selfPID || entry.PID == parentPID || supervised[entry.PID] || (entry.PPID > 0 && supervised[entry.PPID]) || seen[entry.PID] {
			continue
		}
		if matched, ok := classifyOrphanedManagedProcess(entry); ok {
			seen[entry.PID] = true
			orphans = append(orphans, matched)
		}
	}
	return orphans
}

func killOSPIDDefault(pid int, sig syscall.Signal) error {
	if pid <= 1 || pid == os.Getpid() || pid == os.Getppid() {
		return nil
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	if sig == syscall.SIGKILL {
		return proc.Kill()
	}
	return proc.Signal(sig)
}

func isOSPIDRunningDefault(pid int) bool {
	if pid <= 1 {
		return false
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	if err := proc.Signal(syscall.Signal(0)); err != nil {
		return false
	}
	if rawStat, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat"); err == nil {
		if strings.Contains(string(rawStat), ") Z ") {
			return false
		}
	} else if runtime.GOOS != "windows" {
		if out, psErr := commandOutputWithTimeout(time.Second, "ps", "-o", "stat=", "-p", strconv.Itoa(pid)); psErr == nil {
			stat := strings.TrimSpace(string(out))
			if strings.HasPrefix(stat, "Z") || strings.HasPrefix(stat, "z") {
				return false
			}
		}
	}
	return true
}

func terminateOrphanPIDs(pids []int, reason string) int {
	selfPID := os.Getpid()
	parentPID := os.Getppid()
	supervised := processSupervisor.activePIDs()

	unique := make([]int, 0, len(pids))
	seen := make(map[int]bool, len(pids))
	for _, pid := range pids {
		if pid <= 1 || pid == selfPID || pid == parentPID || supervised[pid] || seen[pid] {
			continue
		}
		seen[pid] = true
		if isOrphanPIDAliveFn(pid) {
			unique = append(unique, pid)
		}
	}
	if len(unique) == 0 {
		return 0
	}
	slices.Sort(unique)
	for _, pid := range unique {
		logf("terminating orphaned managed forwarding process pid=%d reason=%s", pid, reason)
		_ = killOrphanPIDFn(pid, syscall.SIGTERM)
	}

	deadline := time.Now().Add(1500 * time.Millisecond)
	remaining := unique
	for len(remaining) > 0 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
		stillAlive := remaining[:0]
		for _, pid := range remaining {
			if isOrphanPIDAliveFn(pid) {
				stillAlive = append(stillAlive, pid)
			}
		}
		remaining = stillAlive
	}
	for _, pid := range remaining {
		if isOrphanPIDAliveFn(pid) {
			logf("escalating SIGKILL to orphaned managed forwarding process pid=%d reason=%s", pid, reason)
			_ = killOrphanPIDFn(pid, syscall.SIGKILL)
		}
	}
	if len(remaining) > 0 {
		time.Sleep(50 * time.Millisecond)
	}
	return len(unique)
}

func probeGostUnixSocketLiveConfig(socket string, timeout time.Duration) (map[string]any, bool) {
	if strings.TrimSpace(socket) == "" {
		return nil, false
	}
	if info, err := os.Stat(socket); err != nil || info.IsDir() {
		return nil, false
	}
	api, closeIdle := localGostAPI(socket)
	defer closeIdle()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	data, err := api.request(ctx, http.MethodGet, "", nil)
	if err != nil {
		return nil, false
	}
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil, false
	}
	return parsed, true
}

func gostConfigPathForService(service string) string {
	switch service {
	case runtimeServiceName:
		return orphanGostRuntimeConfigPath
	case tunnelRuntimeServiceName:
		return orphanGostTunnelConfigPath
	default:
		return ""
	}
}

// hasHealthyAdoptedUnmanagedService allows managedServiceActive to recognize a
// single healthy surviving shared GOST runtime across seamless Agent upgrades
// or restarts so tryGostAdditiveSync can sync it in-place without dropping
// active forwarding connections.
func hasHealthyAdoptedUnmanagedService(name string) bool {
	if name == realmTunnelExitServiceName {
		return hasHealthyAdoptedRealmTunnelService()
	}
	if name == realmRuntimeServiceName {
		return hasHealthyAdoptedRealmSharedService()
	}
	cfgPath := gostConfigPathForService(name)
	if cfgPath == "" {
		return false
	}
	if !gostRuntimeConfigHasServices(cfgPath) {
		return false
	}
	orphans := scanOrphanedManagedProcesses()
	count := 0
	for _, p := range orphans {
		if p.Kind == "gost" && p.ServiceName == name {
			if p.Legacy {
				return false
			}
			count++
		}
	}
	if count != 1 {
		return false
	}
	socket := filepath.Join(orphanGostAPIDir, name+".sock")
	_, ok := probeGostUnixSocketLiveConfig(socket, 500*time.Millisecond)
	return ok
}

// reclaimAllOrphanedManagedProcesses terminates all unsupervised JustForward
// forwarding processes (including seamlessly adopted justforward-runtime/gost
// instances across upgrades, jailed realm processes, and managed socat
// listeners) during complete Agent teardown/uninstall.
func reclaimAllOrphanedManagedProcesses(reason string) int {
	orphans := scanOrphanedManagedProcesses()
	if len(orphans) == 0 {
		return 0
	}
	allowUntrackedSocat := !isNamedAgentInstance() && !hostHasOtherAgentInstances()
	pids := make([]int, 0, len(orphans))
	for _, p := range orphans {
		if p.Kind == "socat" && !allowUntrackedSocat && !isPortTrackedByThisInstance(p.Port) {
			continue
		}
		pids = append(pids, p.PID)
	}
	return terminateOrphanPIDs(pids, reason)
}

// reclaimOrphanedManagedServiceByName terminates any unsupervised OS process
// matching a managed service name (gost, realm-tunnel, per-port realm/socat).
func reclaimOrphanedManagedServiceByName(name string) int {
	name = sanitizeServiceName(name)
	if name == "" {
		return 0
	}
	allowUntrackedSocat := !isNamedAgentInstance() && !hostHasOtherAgentInstances()
	var pids []int
	for _, p := range scanOrphanedManagedProcesses() {
		if p.Kind == "socat" && !allowUntrackedSocat && !isPortTrackedByThisInstance(p.Port) {
			continue
		}
		if p.ServiceName == name {
			pids = append(pids, p.PID)
			continue
		}
		if p.Port > 0 {
			portText := strconv.Itoa(p.Port)
			if p.Kind == "realm" && name == "justforward-realm-"+portText && runtimeProtocolsOverlap(p.Protocol, "tcp") {
				pids = append(pids, p.PID)
			} else if p.Kind == "socat" && name == "justforward-socat-"+portText && p.Protocol == "tcp" {
				pids = append(pids, p.PID)
			}
		}
	}
	count := terminateOrphanPIDs(pids, "stop-service:"+name)
	if name == runtimeServiceName || name == tunnelRuntimeServiceName {
		if !processSupervisor.isActive(name) {
			_ = os.Remove(filepath.Join(orphanGostAPIDir, name+".sock"))
		}
	}
	if name == realmTunnelExitServiceName || name == realmRuntimeServiceName {
		if !processSupervisor.isActive(name) {
			_ = os.Remove(filepath.Join(orphanRealmAPIDir, name+".sock"))
		}
	}
	return count
}

// reclaimOrphanedKindPortLanes terminates unsupervised realm or socat processes
// on port matching any of the specified protocol lanes, scanning the OS process
// table at most once per call.
func reclaimOrphanedKindPortLanes(kind string, port int, lanes []string, reason string) int {
	if port < 1 || port > 65535 || len(lanes) == 0 || (kind != "realm" && kind != "socat") {
		return 0
	}
	if kind == "socat" && (isNamedAgentInstance() || hostHasOtherAgentInstances()) && !isPortTrackedByThisInstance(port) {
		return 0
	}
	laneSet := make(map[string]bool, len(lanes))
	for _, lane := range lanes {
		if trimmed := strings.ToLower(strings.TrimSpace(lane)); trimmed != "" {
			laneSet[trimmed] = true
		}
	}
	if len(laneSet) == 0 {
		return 0
	}
	var pids []int
	for _, p := range scanOrphanedManagedProcesses() {
		if p.Port != port || p.Kind != kind {
			continue
		}
		if laneSet[p.Protocol] || (p.Legacy && p.Protocol == "both") {
			pids = append(pids, p.PID)
		}
	}
	return terminateOrphanPIDs(pids, reason)
}

// reclaimOrphanedPortProcesses terminates any unsupervised per-port realm/socat
// processes whose protocol overlaps proto (or all protocols when proto is "both").
// When coexisting JustForward Agent instances are present on the host, untracked
// socat listeners are never killed so Agent A never terminates Agent B's socat.
func reclaimOrphanedPortProcesses(port int, proto string, reason string) int {
	if port < 1 || port > 65535 {
		return 0
	}
	allowUntrackedSocat := (!isNamedAgentInstance() && !hostHasOtherAgentInstances()) || isPortTrackedByThisInstance(port)
	var pids []int
	for _, p := range scanOrphanedManagedProcesses() {
		if p.Port != port || (p.Kind != "realm" && p.Kind != "socat") {
			continue
		}
		if p.Kind == "socat" && !allowUntrackedSocat {
			continue
		}
		if runtimeProtocolsOverlap(p.Protocol, proto) {
			pids = append(pids, p.PID)
		}
	}
	return terminateOrphanPIDs(pids, reason)
}

func reclaimOrphanedPortProcessesBeforeApply(a action) {
	if a.SourcePort < 1 || a.SourcePort > 65535 {
		return
	}
	proto := a.Protocol
	ft := strings.ToLower(strings.TrimSpace(a.ForwardType))
	if reclaimOrphanedPortProcesses(a.SourcePort, proto, "before-apply:"+ft+":"+strconv.Itoa(a.SourcePort)) > 0 {
		waitForActionListenPortFree(a, 2*time.Second)
	}
}

func prepareRealmTunnelBeforeSync(forceRestart bool) {
	if !forceRestart && (processSupervisor.isActive(realmTunnelExitServiceName) || hasHealthyAdoptedRealmTunnelService()) {
		return
	}
	var pids []int
	for _, p := range scanOrphanedManagedProcesses() {
		if p.Kind == "realm-tunnel" || p.ServiceName == realmTunnelExitServiceName {
			pids = append(pids, p.PID)
		}
	}
	terminateOrphanPIDs(pids, "prepare-realm-tunnel-sync")
}

func orphanPIDs(orphans []orphanedManagedProcess) []int {
	pids := make([]int, 0, len(orphans))
	for _, p := range orphans {
		pids = append(pids, p.PID)
	}
	return pids
}

func prepareGostRuntimeBeforeSync(tx *managedConfigTransaction, forceRestart bool) {
	orphans := scanOrphanedManagedProcesses()
	if len(orphans) == 0 {
		return
	}
	var legacyPIDs []int
	byService := map[string][]orphanedManagedProcess{}
	for _, p := range orphans {
		if p.Kind != "gost" {
			continue
		}
		if p.Legacy || p.ServiceName == "" {
			legacyPIDs = append(legacyPIDs, p.PID)
		} else {
			byService[p.ServiceName] = append(byService[p.ServiceName], p)
		}
	}
	terminateOrphanPIDs(legacyPIDs, "legacy-gost-runtime")

	if tx == nil || len(tx.backups) == 0 {
		for _, pair := range [][2]string{{runtimeServiceName, orphanGostRuntimeConfigPath}, {tunnelRuntimeServiceName, orphanGostTunnelConfigPath}} {
			svc, cfgPath := pair[0], pair[1]
			if !gostRuntimeConfigHasServices(cfgPath) && !processSupervisor.isActive(svc) && terminateOrphanPIDs(orphanPIDs(byService[svc]), "idle-gost-runtime:"+svc) > 0 {
				_ = os.Remove(filepath.Join(orphanGostAPIDir, svc+".sock"))
			}
		}
		return
	}

	for i := range tx.backups {
		backup := &tx.backups[i]
		service, path := strings.TrimSpace(backup.spec.ServiceName), backup.spec.Path
		if service == "" {
			switch filepath.Clean(path) {
			case filepath.Clean(orphanGostRuntimeConfigPath):
				service = runtimeServiceName
			case filepath.Clean(orphanGostTunnelConfigPath):
				service = tunnelRuntimeServiceName
			}
		}
		if service != runtimeServiceName && service != tunnelRuntimeServiceName {
			continue
		}
		if listens, ok := readGostRuntimeServiceListens(path); ok {
			for _, listen := range listens {
				if listen.Protocol != "rtcp" && listen.Protocol != "rudp" {
					if port := addrPort(listen.Addr); validActionPort(port) {
						reclaimOrphanedPortProcesses(port, listen.Protocol, "gost-port-takeover:"+strconv.Itoa(port))
					}
				}
			}
		}
		svcOrphans := byService[service]
		if len(svcOrphans) == 0 {
			continue
		}
		svcPIDs := orphanPIDs(svcOrphans)
		if processSupervisor.isActive(service) {
			terminateOrphanPIDs(svcPIDs, "duplicate-gost-runtime:"+service)
			continue
		}
		if canSeamlessAdoptUnmanagedGost(service, path, backup, svcOrphans, forceRestart) {
			continue
		}
		if terminateOrphanPIDs(svcPIDs, "unadoptable-gost-runtime:"+service) > 0 {
			_ = os.Remove(filepath.Join(orphanGostAPIDir, service+".sock"))
			cacheManagedServiceActivity(service, false)
		}
	}
}

func canSeamlessAdoptUnmanagedGost(service, path string, backup *managedConfigBackup, orphans []orphanedManagedProcess, forceRestart bool) bool {
	if forceRestart || len(orphans) != 1 || orphans[0].Legacy || backup == nil || !backup.hadPrevious {
		return false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	var desired, previous map[string]any
	if json.Unmarshal(data, &desired) != nil || json.Unmarshal(backup.previous, &previous) != nil {
		return false
	}
	services, _ := desired["services"].([]any)
	if len(services) == 0 {
		return false
	}
	socket := filepath.Join(orphanGostAPIDir, service+".sock")
	if gostAPISocket(desired) != socket || gostAPISocket(previous) != socket {
		return false
	}
	if gostAPIPathPrefix(desired) != "" || gostAPIPathPrefix(previous) != "" {
		return false
	}
	live, ok := probeGostUnixSocketLiveConfig(socket, 1500*time.Millisecond)
	if !ok {
		return false
	}
	return checkGostGlobalSyncEligible(live, desired) == ""
}

// reconcileOrphanedManagedProcesses sweeps orphaned realm/socat/gost processes
// and stale /etc/justforward/realm/realm-<port>-<proto>.toml files left behind
// by a prior crashed or overwritten Agent instance when no longer desired.
func reconcileOrphanedManagedProcesses(runningRules []runningRule, guardRules []guardRule, state *desiredState, protectedPorts map[string]bool) {
	if agentShuttingDown.Load() || agentSuperseded.Load() {
		return
	}

	type desiredPortProto struct {
		port  int
		proto string
	}

	desiredRealmPorts := map[int]bool{}
	desiredRealmPortProtos := map[desiredPortProto]bool{}
	desiredSocatPorts := map[int]bool{}
	desiredSocatPortProtos := map[desiredPortProto]bool{}
	desiredAnyPorts := map[int]bool{}

	recordDesired := func(port int, forwardType, protocol string) {
		if port < 1 || port > 65535 {
			return
		}
		desiredAnyPorts[port] = true
		switch strings.ToLower(strings.TrimSpace(forwardType)) {
		case "realm":
			desiredRealmPorts[port] = true
			for _, proto := range runtimeProtocols(protocol) {
				desiredRealmPortProtos[desiredPortProto{port: port, proto: proto}] = true
			}
		case "socat":
			desiredSocatPorts[port] = true
			for _, proto := range runtimeProtocols(protocol) {
				desiredSocatPortProtos[desiredPortProto{port: port, proto: proto}] = true
			}
		}
	}
	matchesDesiredPortProto := func(desired map[desiredPortProto]bool, port int, proto string) bool {
		lanes := runtimeProtocols(proto)
		if len(lanes) == 0 {
			return false
		}
		for _, lane := range lanes {
			if !desired[desiredPortProto{port: port, proto: lane}] {
				return false
			}
		}
		return true
	}

	for _, r := range runningRules {
		if r.RuleID > 0 && r.SourcePort > 0 {
			recordDesired(r.SourcePort, r.ForwardType, r.Protocol)
		}
	}
	for _, g := range guardRules {
		if g.RuleID <= 0 {
			continue
		}
		if g.ListenPort > 0 {
			desiredAnyPorts[g.ListenPort] = true
		}
		if g.BackendPort > 0 {
			recordDesired(g.BackendPort, g.BackendForwardType, g.Protocol)
		}
	}
	for _, snapshot := range desiredRunningRuleStatesSnapshot() {
		if p := atoi(snapshot.Port); p > 0 {
			recordDesired(p, snapshot.ForwardType, snapshot.Protocol)
		}
	}
	if state != nil {
		for _, a := range state.Actions {
			if strings.TrimSpace(a.Op) == "apply" {
				proto := a.Protocol
				if strings.TrimSpace(proto) == "" && a.PortForward != nil {
					proto = a.PortForward.Protocol
				}
				if a.SourcePort > 0 {
					recordDesired(a.SourcePort, a.ForwardType, proto)
				}
				if listenPort := effectiveActionListenPort(a); listenPort > 0 && listenPort != a.SourcePort {
					recordDesired(listenPort, a.ForwardType, proto)
				}
			}
		}
	}

	actionsInFlight := atomic.LoadInt64(&actionPendingCount) > 0
	isPortProtected := func(port int, proto string) bool {
		if port < 1 || port > 65535 {
			return false
		}
		return protectedActionMatchesPort(protectedPorts, strconv.Itoa(port), proto)
	}

	allowUntrackedSocat := !isNamedAgentInstance() && !hostHasOtherAgentInstances()
	reclaimedSocatPorts := map[int]bool{}
	orphans := scanOrphanedManagedProcesses()
	var killPIDs []int
	for _, p := range orphans {
		switch p.Kind {
		case "realm":
			if isPortProtected(p.Port, p.Protocol) {
				continue
			}
			if !matchesDesiredPortProto(desiredRealmPortProtos, p.Port, p.Protocol) {
				killPIDs = append(killPIDs, p.PID)
			}
		case "socat":
			if isPortProtected(p.Port, p.Protocol) {
				continue
			}
			if !matchesDesiredPortProto(desiredSocatPortProtos, p.Port, p.Protocol) {
				if !allowUntrackedSocat && !isPortTrackedByThisInstance(p.Port) {
					continue
				}
				killPIDs = append(killPIDs, p.PID)
				reclaimedSocatPorts[p.Port] = true
			}
		case "realm-tunnel":
			if actionsInFlight {
				continue
			}
			raw, err := os.ReadFile(orphanRealmTunnelExitConfigPath)
			if err != nil || !strings.Contains(string(raw), "[[endpoints]]") {
				killPIDs = append(killPIDs, p.PID)
			}
		case "realm-shared":
			if processSupervisor.isActive(realmRuntimeServiceName) {
				killPIDs = append(killPIDs, p.PID)
				continue
			}
			if actionsInFlight {
				continue
			}
			if len(desiredRealmPorts) == 0 {
				killPIDs = append(killPIDs, p.PID)
			}
		case "gost":
			if p.Legacy || p.ServiceName == "" {
				killPIDs = append(killPIDs, p.PID)
				continue
			}
			if processSupervisor.isActive(p.ServiceName) {
				killPIDs = append(killPIDs, p.PID)
				continue
			}
			if actionsInFlight {
				continue
			}
			cfgPath := gostConfigPathForService(p.ServiceName)
			if cfgPath != "" && !gostRuntimeConfigHasServices(cfgPath) {
				killPIDs = append(killPIDs, p.PID)
			}
		}
	}
	terminateOrphanPIDs(killPIDs, "reconcile-orphans")
	for port := range reclaimedSocatPorts {
		if !desiredSocatPorts[port] &&
			!processSupervisor.isActive(socatProcessName(port, "tcp")) &&
			!processSupervisor.isActive(socatProcessName(port, "udp")) {
			unmarkSocatPortOwned(port)
		}
	}

	// Reap stale supervised per-port realm/socat processes (for example, a
	// guard backend started before startProtocolGuard failed on :sourcePort)
	// once no actions are in flight and their (port, proto) is no longer desired.
	if !actionsInFlight {
		pruneUndesiredDynamicRealmEndpoints(func(port int, proto string) bool {
			return matchesDesiredPortProto(desiredRealmPortProtos, port, proto)
		}, isPortProtected)
		for _, svcName := range processSupervisor.activeNames() {
			kind, proto, port, ok := parseManagedPerPortServiceName(svcName)
			if !ok || isPortProtected(port, proto) {
				continue
			}
			if kind == "realm" && !matchesDesiredPortProto(desiredRealmPortProtos, port, proto) {
				processSupervisor.stop(svcName)
			} else if kind == "socat" && !matchesDesiredPortProto(desiredSocatPortProtos, port, proto) {
				processSupervisor.stop(svcName)
				if !desiredSocatPorts[port] &&
					!processSupervisor.isActive(socatProcessName(port, "tcp")) &&
					!processSupervisor.isActive(socatProcessName(port, "udp")) {
					unmarkSocatPortOwned(port)
				}
			}
		}
	}

	// Also clean up stale /etc/justforward/realm/realm-<port>-<proto>.toml files
	// whose (port, proto) is no longer desired by any active or pending realm rule.
	if entries, err := os.ReadDir(orphanManagedRealmConfigDir); err == nil {
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			m := realmPortConfigFilePattern.FindStringSubmatch(entry.Name())
			if len(m) != 3 {
				continue
			}
			port, convErr := strconv.Atoi(m[1])
			if convErr != nil || port < 1 || port > 65535 {
				continue
			}
			proto := m[2]
			if matchesDesiredPortProto(desiredRealmPortProtos, port, proto) || (desiredAnyPorts[port] && !desiredRealmPorts[port]) || isPortProtected(port, proto) {
				continue
			}
			if processSupervisor.isActive(realmProcessName(port, proto)) {
				continue
			}
			fullPath := filepath.Join(orphanManagedRealmConfigDir, entry.Name())
			_ = os.Remove(fullPath)
			_ = os.Remove(fullPath + ".sha256")
		}
	}
}

var managedPerPortServiceNamePattern = regexp.MustCompile(`^justforward-(realm|socat)-(?:(tcp|udp|both)-)?([0-9]+)$`)

func parseManagedPerPortServiceName(name string) (kind, proto string, port int, ok bool) {
	m := managedPerPortServiceNamePattern.FindStringSubmatch(strings.TrimSpace(name))
	if len(m) != 4 {
		return "", "", 0, false
	}
	p, err := strconv.Atoi(m[3])
	if err != nil || p < 1 || p > 65535 {
		return "", "", 0, false
	}
	pr := m[2]
	if pr == "" {
		pr = "both"
	}
	return m[1], pr, p, true
}

func instanceOwnedListenerPIDs() map[int]bool {
	owned := processSupervisor.activePIDs()
	owned[os.Getpid()] = true
	for _, entry := range listOSProcessesFn() {
		if entry.PID <= 1 {
			continue
		}
		if entry.PPID > 0 && owned[entry.PPID] {
			owned[entry.PID] = true
			continue
		}
		if matched, ok := classifyOrphanedManagedProcess(entry); ok {
			if matched.Kind == "socat" && !isPortTrackedByThisInstance(matched.Port) {
				continue
			}
			owned[entry.PID] = true
		}
	}
	return owned
}
