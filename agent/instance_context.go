package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

const (
	primaryManagedRuntimeConfigDir = "/etc/justforward/runtime"
	primaryManagedRealmConfigDir   = "/etc/justforward/realm"
	primaryAgentRunDir             = "/run/justforward-agent"
	primaryGostAPIDir              = "/run/justforward-agent/gost-api"
	primaryAgentStateDir           = "/var/lib/justforward-agent"
	primaryAgentLogDir             = "/var/log/justforward-agent"
	primaryAgentBinaryPath         = "/usr/local/bin/justforward-agent"
	primaryRuntimeBinaryPath       = "/usr/local/bin/justforward-runtime"
	primaryAgentServiceName        = "justforward-agent"
	primaryAgentPidFilePath        = "/run/justforward-agent.pid"
	primaryEtcJustForwardRoot      = "/etc/justforward"
	primaryLibBinRoot              = "/usr/local/lib/justforward"
)

var (
	instanceContextMu      sync.RWMutex
	activeInstanceSlotID   = "primary"
	activeInstanceSlotKey  = ""
	activeInstancePanelKey = ""
	activeEtcRootDir       = primaryEtcJustForwardRoot
	activeAgentRunDir      = primaryAgentRunDir
	activeAgentPidFilePath = primaryAgentPidFilePath

	jfRuleCommentPrefix   = "jf-rule-"
	jfStatCommentPrefix   = "jf-stat-"
	jfHostFwCommentPrefix = "jf-hostfw-"
	jfHostFwInputChain    = "JF_INPUT"

	portLimitDispatchPrefix = "JF_PD_"
	portLimitCounterPrefix  = "JF_PC_"
	ipLimitDispatchPrefix   = "JF_ID_"
	ipLimitCounterPrefix    = "JF_IU_"
	ipLimitSetV4Prefix      = "JF_IA_"
	ipLimitSetV6Prefix      = "JF_IB_"
	limitChainHashHexLen    = 20

	otherNamedInstanceIptablesCommentPattern = regexp.MustCompile(`jf-[0-9a-f]{6}-(?:rule|stat|hostfw)-`)
	ownedSocatPortsMu                        sync.RWMutex
	ownedSocatPortsMem                       = map[int]bool{}
)

type agentInstanceLayout struct {
	SlotID                  string
	SlotKey                 string
	PanelKey                string
	CanonicalPanelURL       string
	IsNamedSlot             bool
	EtcRootDir              string
	InstancesRootDir        string
	ConfigPath              string
	ManagedRuntimeConfigDir string
	ManagedRealmConfigDir   string
	StateDir                string
	LogDir                  string
	RunDir                  string
	GostAPIDir              string
	PidFilePath             string
	AgentBinaryPath         string
	RuntimeBinaryPath       string
	ServiceName             string
}

// canonicalPanelURL normalizes panelUrl identically to shared/agentPanelUrl.ts
// and scripts/install-agent.sh: trim whitespace, lowercase scheme & host, strip
// default port (:80 for http, :443 for https), and strip trailing slashes.
func canonicalPanelURL(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimRight(s, "/")
	if s == "" {
		return ""
	}
	idx := strings.Index(s, "://")
	if idx <= 0 {
		return strings.ToLower(s)
	}
	scheme := strings.ToLower(s[:idx])
	rest := s[idx+3:]
	hostport := rest
	pathPart := ""
	if slash := strings.IndexByte(rest, '/'); slash >= 0 {
		hostport = rest[:slash]
		pathPart = strings.TrimRight(rest[slash:], "/")
	}
	host := ""
	port := ""
	if strings.HasPrefix(hostport, "[") {
		if rb := strings.IndexByte(hostport, ']'); rb > 0 {
			host = strings.ToLower(hostport[:rb+1])
			after := hostport[rb+1:]
			if strings.HasPrefix(after, ":") {
				port = after[1:]
			}
		} else {
			host = strings.ToLower(hostport)
		}
	} else if colon := strings.IndexByte(hostport, ':'); colon >= 0 && strings.IndexByte(hostport[colon+1:], ':') < 0 {
		host = strings.ToLower(hostport[:colon])
		port = hostport[colon+1:]
	} else {
		host = strings.ToLower(hostport)
	}
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		if ip := net.ParseIP(host[1 : len(host)-1]); ip != nil && ip.To4() == nil {
			host = "[" + strings.ToLower(ip.String()) + "]"
		}
	}
	if port != "" {
		return scheme + "://" + host + ":" + port + pathPart
	}
	return scheme + "://" + host + pathPart
}

func panelURLKey(rawPanelURL string) string {
	canon := canonicalPanelURL(rawPanelURL)
	if canon == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(canon))
	return hex.EncodeToString(sum[:])[:12]
}

func sanitizeSlotKeyHex(raw string) string {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if len(trimmed) < 6 {
		return ""
	}
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return ""
		}
	}
	if len(trimmed) > 12 {
		return trimmed[:12]
	}
	return trimmed
}

func deriveAgentInstanceLayout(configPath, panelURL string) agentInstanceLayout {
	cleanCfg := filepath.Clean(strings.TrimSpace(configPath))
	canonPanel := canonicalPanelURL(panelURL)
	pKey := panelURLKey(canonPanel)

	slotKey := sanitizeSlotKeyHex(os.Getenv("JUSTFORWARD_INSTANCE_KEY"))
	etcRoot := primaryEtcJustForwardRoot
	var hostPrefix string

	// Detect /etc/justforward/instances/<panelKey>/agent/config.json (or test-prefixed <root>/etc/justforward/instances/<panelKey>/agent/config.json).
	cfgDir := filepath.Dir(cleanCfg)
	if filepath.Base(cfgDir) == "agent" {
		slotDir := filepath.Dir(cfgDir)
		instancesDir := filepath.Dir(slotDir)
		if filepath.Base(instancesDir) == "instances" {
			candidateKey := sanitizeSlotKeyHex(filepath.Base(slotDir))
			if candidateKey != "" {
				slotKey = candidateKey
				etcRoot = filepath.Dir(instancesDir)
			}
		} else if filepath.Base(cfgDir) == "agent" && filepath.Base(filepath.Dir(cfgDir)) == "justforward" {
			etcRoot = filepath.Dir(cfgDir)
		}
	}
	if strings.HasSuffix(filepath.ToSlash(etcRoot), "/etc/justforward") {
		prefix := strings.TrimSuffix(filepath.ToSlash(etcRoot), "/etc/justforward")
		if prefix != "" && prefix != "/" {
			hostPrefix = filepath.FromSlash(prefix)
		}
	}
	if envEtc := strings.TrimSpace(os.Getenv("JUSTFORWARD_ETC_ROOT")); envEtc != "" {
		etcRoot = filepath.Clean(envEtc)
	}

	prefixed := func(stdAbs string) string {
		if hostPrefix == "" {
			return stdAbs
		}
		return filepath.Join(hostPrefix, strings.TrimPrefix(stdAbs, "/"))
	}

	layout := agentInstanceLayout{
		SlotID:            "primary",
		SlotKey:           "",
		PanelKey:          pKey,
		CanonicalPanelURL: canonPanel,
		IsNamedSlot:       false,
		EtcRootDir:        etcRoot,
		InstancesRootDir:  filepath.Join(etcRoot, "instances"),
		ConfigPath:        cleanCfg,
	}

	if slotKey != "" {
		layout.SlotID = slotKey
		layout.SlotKey = slotKey
		if layout.PanelKey == "" {
			layout.PanelKey = slotKey
		}
		layout.IsNamedSlot = true
		instanceDir := filepath.Join(etcRoot, "instances", slotKey)
		libRoot := prefixed(primaryLibBinRoot)
		if envLib := strings.TrimSpace(os.Getenv("JUSTFORWARD_LIB_BIN_ROOT")); envLib != "" {
			libRoot = filepath.Clean(envLib)
		}
		layout.ManagedRuntimeConfigDir = filepath.Join(instanceDir, "runtime")
		layout.ManagedRealmConfigDir = filepath.Join(instanceDir, "realm")
		layout.StateDir = prefixed("/var/lib/justforward-agent-" + slotKey)
		layout.LogDir = prefixed("/var/log/justforward-agent-" + slotKey)
		layout.RunDir = prefixed("/run/justforward-agent-" + slotKey)
		layout.PidFilePath = prefixed("/run/justforward-agent-" + slotKey + ".pid")
		layout.AgentBinaryPath = filepath.Join(libRoot, slotKey, "justforward-agent")
		layout.RuntimeBinaryPath = filepath.Join(libRoot, slotKey, "justforward-runtime")
		layout.ServiceName = "justforward-agent-" + slotKey
	} else {
		layout.ManagedRuntimeConfigDir = filepath.Join(etcRoot, "runtime")
		layout.ManagedRealmConfigDir = filepath.Join(etcRoot, "realm")
		layout.StateDir = prefixed(primaryAgentStateDir)
		layout.LogDir = prefixed(primaryAgentLogDir)
		layout.RunDir = prefixed(primaryAgentRunDir)
		layout.PidFilePath = prefixed(primaryAgentPidFilePath)
		layout.AgentBinaryPath = prefixed(primaryAgentBinaryPath)
		layout.RuntimeBinaryPath = prefixed(primaryRuntimeBinaryPath)
		layout.ServiceName = primaryAgentServiceName
	}

	if v := strings.TrimSpace(os.Getenv("JUSTFORWARD_RUNTIME_CONFIG_DIR")); v != "" {
		layout.ManagedRuntimeConfigDir = filepath.Clean(v)
	}
	if v := strings.TrimSpace(os.Getenv("JUSTFORWARD_REALM_CONFIG_DIR")); v != "" {
		layout.ManagedRealmConfigDir = filepath.Clean(v)
	}
	if v := strings.TrimSpace(os.Getenv("JUSTFORWARD_STATE_DIR")); v != "" {
		layout.StateDir = filepath.Clean(v)
	}
	if v := strings.TrimSpace(os.Getenv("JUSTFORWARD_LOG_DIR")); v != "" {
		layout.LogDir = filepath.Clean(v)
	}
	if v := strings.TrimSpace(os.Getenv("JUSTFORWARD_RUN_DIR")); v != "" {
		layout.RunDir = filepath.Clean(v)
	}
	if v := strings.TrimSpace(os.Getenv("JUSTFORWARD_AGENT_BIN")); v != "" {
		layout.AgentBinaryPath = filepath.Clean(v)
	}
	if v := strings.TrimSpace(os.Getenv("JUSTFORWARD_RUNTIME_BIN")); v != "" {
		layout.RuntimeBinaryPath = filepath.Clean(v)
	}
	if v := strings.TrimSpace(os.Getenv("JUSTFORWARD_SERVICE_NAME")); v != "" {
		layout.ServiceName = v
	}
	layout.GostAPIDir = filepath.Join(layout.RunDir, "gost-api")
	return layout
}

func configureAgentInstanceContext(configPath, panelURL string) agentInstanceLayout {
	layout := deriveAgentInstanceLayout(configPath, panelURL)
	applyAgentInstanceLayout(layout)
	return layout
}

func applyAgentInstanceLayout(layout agentInstanceLayout) {
	instanceContextMu.Lock()
	activeInstanceSlotID = layout.SlotID
	activeInstanceSlotKey = layout.SlotKey
	activeInstancePanelKey = layout.PanelKey
	activeEtcRootDir = layout.EtcRootDir
	activeAgentRunDir = layout.RunDir
	activeAgentPidFilePath = layout.PidFilePath
	instanceContextMu.Unlock()

	managedRuntimeConfigDir = layout.ManagedRuntimeConfigDir
	managedRealmConfigDir = layout.ManagedRealmConfigDir
	managedConfigAllowedRoots = []string{
		managedRuntimeConfigDir,
		managedRealmConfigDir,
	}
	runtimeConfigPath = filepath.Join(managedRuntimeConfigDir, "gost.json")
	tunnelRuntimeConfigPath = filepath.Join(managedRuntimeConfigDir, "tunnel-gost.json")
	realmTunnelExitConfigPath = filepath.Join(managedRealmConfigDir, "tunnel-exit.toml")

	gostAPIDir = layout.GostAPIDir
	orphanGostRuntimeConfigPath = runtimeConfigPath
	orphanGostTunnelConfigPath = tunnelRuntimeConfigPath
	orphanGostAPIDir = gostAPIDir
	orphanManagedRealmConfigDir = managedRealmConfigDir
	orphanRealmTunnelExitConfigPath = realmTunnelExitConfigPath

	agentStateDir = layout.StateDir
	trafficStateDir = layout.StateDir
	persistentRuntimeDir = layout.StateDir
	persistentFailoverDir = filepath.Join(layout.StateDir, "failover")
	desiredStateRecordPath = filepath.Join(layout.StateDir, "desired_state_records.json")
	desiredStateVersionPath = filepath.Join(layout.StateDir, "desired_state_agent_version")

	agentLogDir = layout.LogDir
	agentLogPath = filepath.Join(layout.LogDir, "agent-go.log")

	agentBinaryPath = layout.AgentBinaryPath
	runtimeBinaryPath = layout.RuntimeBinaryPath
	upgradeBinaryDestPath = layout.AgentBinaryPath
	upgradeRuntimeDestPath = layout.RuntimeBinaryPath
	agentServiceName = layout.ServiceName

	teardownManagedDirs = []string{
		managedRuntimeConfigDir,
		managedRealmConfigDir,
		layout.RunDir,
	}

	uninstallAgentUnitFiles = []string{
		"/etc/systemd/system/" + agentServiceName + ".service",
		"/lib/systemd/system/" + agentServiceName + ".service",
		"/etc/init.d/" + agentServiceName,
		"/etc/conf.d/" + agentServiceName,
	}
	uninstallManagedFiles = []string{
		agentBinaryPath,
		agentBinaryPath + ".bak",
		runtimeBinaryPath,
		runtimeBinaryPath + ".bak",
		layout.PidFilePath,
	}
	if layout.IsNamedSlot {
		instanceRoot := filepath.Join(layout.EtcRootDir, "instances", layout.SlotKey)
		uninstallManagedDirectories = []string{
			instanceRoot,
			layout.StateDir,
			layout.LogDir,
			layout.RunDir,
		}
	} else {
		uninstallManagedDirectories = []string{
			layout.EtcRootDir,
			"/etc/justforward-agent",
			"/etc/justforward-runtime",
			"/etc/justforward-tunnel-runtime",
			"/etc/justforward-gost",
			"/etc/justforward-tunnels",
			layout.StateDir,
			layout.LogDir,
			layout.RunDir,
		}
	}

	if layout.IsNamedSlot && len(layout.SlotKey) >= 6 {
		key8 := strings.ToLower(layout.SlotKey)
		if len(key8) > 8 {
			key8 = key8[:8]
		}
		key6 := strings.ToLower(layout.SlotKey[:6])
		ukey6 := strings.ToUpper(key6)
		nftForwardTableName = "justforward_" + key8
		nftProcessTrafficTableName = "justforward_traffic_" + key8
		nftProcessTrafficTable = nftProcessTrafficTableName
		connectionLimitTable = "jf_connlimit_" + key8
		jfRuleCommentPrefix = "jf-" + key6 + "-rule-"
		jfStatCommentPrefix = "jf-" + key6 + "-stat-"
		jfHostFwCommentPrefix = "jf-" + key6 + "-hostfw-"
		jfHostFwInputChain = "JF_" + ukey6 + "_IN"
		portLimitDispatchPrefix = "JF" + ukey6 + "PD_"
		portLimitCounterPrefix = "JF" + ukey6 + "PC_"
		ipLimitDispatchPrefix = "JF" + ukey6 + "ID_"
		ipLimitCounterPrefix = "JF" + ukey6 + "IU_"
		ipLimitSetV4Prefix = "JF" + ukey6 + "IA_"
		ipLimitSetV6Prefix = "JF" + ukey6 + "IB_"
		limitChainHashHexLen = 16
	} else {
		nftForwardTableName = "justforward"
		nftProcessTrafficTableName = "justforward_traffic"
		nftProcessTrafficTable = nftProcessTrafficTableName
		connectionLimitTable = "justforward_connection_limits"
		jfRuleCommentPrefix = "jf-rule-"
		jfStatCommentPrefix = "jf-stat-"
		jfHostFwCommentPrefix = "jf-hostfw-"
		jfHostFwInputChain = "JF_INPUT"
		portLimitDispatchPrefix = "JF_PD_"
		portLimitCounterPrefix = "JF_PC_"
		ipLimitDispatchPrefix = "JF_ID_"
		ipLimitCounterPrefix = "JF_IU_"
		ipLimitSetV4Prefix = "JF_IA_"
		ipLimitSetV6Prefix = "JF_IB_"
		limitChainHashHexLen = 20
	}
}

func currentInstancePanelKey() string {
	instanceContextMu.RLock()
	defer instanceContextMu.RUnlock()
	return activeInstancePanelKey
}

func isNamedAgentInstance() bool {
	instanceContextMu.RLock()
	defer instanceContextMu.RUnlock()
	return activeInstanceSlotKey != ""
}

func currentInstanceSlotKey() string {
	instanceContextMu.RLock()
	defer instanceContextMu.RUnlock()
	return activeInstanceSlotKey
}

func currentEtcRootDir() string {
	instanceContextMu.RLock()
	defer instanceContextMu.RUnlock()
	if activeEtcRootDir != "" {
		return activeEtcRootDir
	}
	return primaryEtcJustForwardRoot
}

func currentAgentRunDir() string {
	instanceContextMu.RLock()
	defer instanceContextMu.RUnlock()
	if activeAgentRunDir != "" {
		return activeAgentRunDir
	}
	return primaryAgentRunDir
}

// remapManagedConfigPath maps panel-emitted canonical paths
// (/etc/justforward/runtime/<file>, /etc/justforward/realm/<file>) to this
// instance's isolated directories while leaving traversal or invalid paths
// untouched so validateManagedConfigPath still rejects them fail-closed.
func remapManagedConfigPath(rawPath string) string {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return rawPath
	}
	for _, seg := range strings.Split(filepath.ToSlash(trimmed), "/") {
		if seg == ".." {
			return rawPath
		}
	}
	slashed := filepath.ToSlash(filepath.Clean(trimmed))
	const stdRuntimePrefix = primaryManagedRuntimeConfigDir + "/"
	if strings.HasPrefix(slashed, stdRuntimePrefix) {
		rel := strings.TrimPrefix(slashed, stdRuntimePrefix)
		if rel != "" && !strings.Contains(rel, "/") && filepath.Clean(managedRuntimeConfigDir) != filepath.Clean(primaryManagedRuntimeConfigDir) {
			return filepath.Join(managedRuntimeConfigDir, rel)
		}
	}
	const stdRealmPrefix = primaryManagedRealmConfigDir + "/"
	if strings.HasPrefix(slashed, stdRealmPrefix) {
		rel := strings.TrimPrefix(slashed, stdRealmPrefix)
		if rel != "" && !strings.Contains(rel, "/") && filepath.Clean(managedRealmConfigDir) != filepath.Clean(primaryManagedRealmConfigDir) {
			return filepath.Join(managedRealmConfigDir, rel)
		}
	}
	return rawPath
}

func remapManagedConfigContent(data []byte) []byte {
	if len(data) == 0 {
		return data
	}
	runDir := filepath.ToSlash(filepath.Clean(currentAgentRunDir()))
	rtDir := filepath.ToSlash(filepath.Clean(managedRuntimeConfigDir))
	rlmDir := filepath.ToSlash(filepath.Clean(managedRealmConfigDir))

	out := data
	if runDir != primaryAgentRunDir {
		out = bytes.ReplaceAll(out, []byte("unix://"+primaryAgentRunDir+"/"), []byte("unix://"+runDir+"/"))
		out = bytes.ReplaceAll(out, []byte(primaryAgentRunDir+"/"), []byte(runDir+"/"))
	}
	if rtDir != primaryManagedRuntimeConfigDir {
		out = bytes.ReplaceAll(out, []byte(primaryManagedRuntimeConfigDir+"/"), []byte(rtDir+"/"))
	}
	if rlmDir != primaryManagedRealmConfigDir {
		out = bytes.ReplaceAll(out, []byte(primaryManagedRealmConfigDir+"/"), []byte(rlmDir+"/"))
	}
	return out
}

func remapManagedConfigSpec(spec managedConfigSpec) managedConfigSpec {
	remappedPath := remapManagedConfigPath(spec.Path)
	needContentRemap := filepath.ToSlash(filepath.Clean(currentAgentRunDir())) != primaryAgentRunDir ||
		filepath.ToSlash(filepath.Clean(managedRuntimeConfigDir)) != primaryManagedRuntimeConfigDir ||
		filepath.ToSlash(filepath.Clean(managedRealmConfigDir)) != primaryManagedRealmConfigDir

	if remappedPath == spec.Path && !needContentRemap {
		return spec
	}
	spec.Path = remappedPath
	if needContentRemap && spec.ContentBase64 != "" {
		if decoded, err := base64.StdEncoding.DecodeString(spec.ContentBase64); err == nil && len(decoded) > 0 {
			replaced := remapManagedConfigContent(decoded)
			if !bytes.Equal(replaced, decoded) {
				spec.ContentBase64 = base64.StdEncoding.EncodeToString(replaced)
			}
		}
	}
	return spec
}

func jfRuleComment(ruleID int) string {
	return fmt.Sprintf("%s%d", jfRuleCommentPrefix, ruleID)
}

func jfStatComment(portStr, suffix string) string {
	return jfStatCommentPrefix + portStr + ":" + suffix
}

func jfStatPrefixForPort(port int) string {
	return fmt.Sprintf("%s%d:", jfStatCommentPrefix, port)
}

func jfStatDirectionRegex() *regexp.Regexp {
	return regexp.MustCompile(regexp.QuoteMeta(jfStatCommentPrefix) + `([0-9]+):(in|out|conn)`)
}

func jfStatPortPrefixRegex() *regexp.Regexp {
	return regexp.MustCompile(regexp.QuoteMeta(jfStatCommentPrefix) + `([0-9]+):`)
}

func jfRuleDirectionRegex() *regexp.Regexp {
	return regexp.MustCompile(regexp.QuoteMeta(jfRuleCommentPrefix) + `([0-9]+)(?::|-)(in|out)`)
}

func jfRuleIDRegex() *regexp.Regexp {
	return regexp.MustCompile(regexp.QuoteMeta(jfRuleCommentPrefix) + `([0-9]+)`)
}

// lineBelongsToCurrentInstanceIptables reports whether an iptables `-S` rule
// line may be claimed/deleted by THIS Agent instance during port cleanup.
func lineBelongsToCurrentInstanceIptables(line string) bool {
	if isNamedAgentInstance() {
		return strings.Contains(line, jfRuleCommentPrefix) || strings.Contains(line, jfStatCommentPrefix)
	}
	if otherNamedInstanceIptablesCommentPattern.MatchString(line) {
		return false
	}
	if strings.Contains(line, jfRuleCommentPrefix) || strings.Contains(line, jfStatCommentPrefix) {
		return true
	}
	return !hostHasOtherAgentInstances()
}

func primarySlotHasNamedSiblingInstances(etcRoot string) bool {
	if strings.TrimSpace(etcRoot) == "" {
		etcRoot = currentEtcRootDir()
	}
	instancesDir := filepath.Join(etcRoot, "instances")
	entries, err := os.ReadDir(instancesDir)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		// Any sibling directory under instances/ (including mid-install slots
		// before config.json is written) must be preserved by Primary cleanup.
		return true
	}
	return false
}

func hostHasOtherAgentInstances() bool {
	etcRoot := resolveUninstallPath(currentEtcRootDir())
	slotKey := currentInstanceSlotKey()
	if slotKey == "" {
		if primarySlotHasNamedSiblingInstances(etcRoot) {
			return true
		}
	} else {
		primaryCfg := filepath.Join(etcRoot, "agent", "config.json")
		if info, err := os.Stat(primaryCfg); err == nil && !info.IsDir() {
			return true
		}
		instancesDir := filepath.Join(etcRoot, "instances")
		if entries, err := os.ReadDir(instancesDir); err == nil {
			for _, entry := range entries {
				if !entry.IsDir() || entry.Name() == slotKey {
					continue
				}
				cfg := filepath.Join(instancesDir, entry.Name(), "agent", "config.json")
				if info, statErr := os.Stat(cfg); statErr == nil && !info.IsDir() {
					return true
				}
			}
		}
	}
	if myPanelKey := currentInstancePanelKey(); myPanelKey != "" {
		ownLockName := "panel-" + myPanelKey + ".lock"
		lockDirs := []string{resolveUninstallPath(defaultPanelRunLockRootDir)}
		if envDir := strings.TrimSpace(os.Getenv("JUSTFORWARD_AGENT_LOCK_DIR")); envDir != "" {
			lockDirs = append(lockDirs, filepath.Clean(envDir))
		}
		for _, dir := range lockDirs {
			entries, err := os.ReadDir(dir)
			if err != nil {
				continue
			}
			for _, entry := range entries {
				name := entry.Name()
				if !entry.IsDir() && strings.HasPrefix(name, "panel-") && strings.HasSuffix(name, ".lock") && name != ownLockName {
					return true
				}
			}
		}
	}
	return false
}

func markSocatPortOwned(port int) {
	if port < 1 || port > 65535 {
		return
	}
	ownedSocatPortsMu.Lock()
	ownedSocatPortsMem[port] = true
	ownedSocatPortsMu.Unlock()
	if strings.TrimSpace(agentStateDir) != "" {
		_ = os.MkdirAll(agentStateDir, 0755)
		_ = os.WriteFile(filepath.Join(agentStateDir, fmt.Sprintf("socat_%d.owned", port)), []byte("1\n"), 0644)
	}
}

func unmarkSocatPortOwned(port int) {
	if port < 1 || port > 65535 {
		return
	}
	ownedSocatPortsMu.Lock()
	delete(ownedSocatPortsMem, port)
	ownedSocatPortsMu.Unlock()
	if strings.TrimSpace(agentStateDir) != "" {
		_ = os.Remove(filepath.Join(agentStateDir, fmt.Sprintf("socat_%d.owned", port)))
	}
}

func isPortTrackedByThisInstance(port int) bool {
	if port < 1 || port > 65535 {
		return false
	}
	ownedSocatPortsMu.RLock()
	inMem := ownedSocatPortsMem[port]
	ownedSocatPortsMu.RUnlock()
	if inMem {
		return true
	}
	portText := strconv.Itoa(port)
	for _, dir := range []string{agentStateDir, trafficStateDir} {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		for _, name := range []string{
			"port_" + portText + ".rule",
			"socat_" + portText + ".owned",
			"tunnel_" + portText + ".id",
		} {
			if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
				return true
			}
		}
	}
	if _, ok := desiredRunningRuleForStatePort(0, port); ok {
		return true
	}
	if hasDesiredRunningRuleOnPort(port) {
		return true
	}
	return false
}
