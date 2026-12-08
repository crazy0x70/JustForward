package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// PortForwardSpec is the typed, shell-free specification sent by the panel for
// port-forwarding rules across the 5 supported engines:
// iptables, nftables, realm, socat, and gost.
type PortForwardSpec struct {
	RuleID               int      `json:"ruleId"`
	Tool                 string   `json:"tool"`
	Protocol             string   `json:"protocol"`
	ListenPort           int      `json:"listenPort"`
	TargetHost           string   `json:"targetHost"`
	TargetPort           int      `json:"targetPort"`
	ExtraRemotes         []string `json:"extraRemotes,omitempty"`
	Balance              string   `json:"balance,omitempty"`
	BindIP               string   `json:"bindIp,omitempty"`
	InterfaceName        string   `json:"interfaceName,omitempty"`
	ProxyProtocolReceive bool     `json:"proxyProtocolReceive,omitempty"`
	ProxyProtocolSend    bool     `json:"proxyProtocolSend,omitempty"`
	ProxyProtocolVersion int      `json:"proxyProtocolVersion,omitempty"`
	RateLimitMbps        int      `json:"rateLimitMbps,omitempty"`
	TCPFastOpen          bool     `json:"tcpFastOpen,omitempty"`
	ZeroCopy             bool     `json:"zeroCopy,omitempty"`
	ListenTransport      string   `json:"listenTransport,omitempty"`
	RemoteTransport      string   `json:"remoteTransport,omitempty"`
}

var (
	validForwardHostPattern      = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$`)
	validForwardInterfacePattern = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,15}$`)
	validRealmTransportPattern   = regexp.MustCompile(`^[A-Za-z0-9._:/;=-]{1,256}$`)
	validRealmBalancePattern     = regexp.MustCompile(`^[A-Za-z0-9_:,.\s-]{1,256}$`)
	nftForwardTableName          = "justforward"
	nftProcessTrafficTableName   = "justforward_traffic"
	forwardExecCommand           = runDirectCommand
)

func runDirectCommand(ctx context.Context, binary string, args ...string) ([]byte, error) {
	return exec.CommandContext(ctx, binary, args...).CombinedOutput()
}

func resolveActionPortForwardSpec(a action) (PortForwardSpec, bool) {
	if a.PortForward != nil {
		spec := *a.PortForward
		if spec.RuleID <= 0 {
			spec.RuleID = a.RuleID
		}
		if strings.TrimSpace(spec.Tool) == "" {
			spec.Tool = a.ForwardType
		}
		if strings.TrimSpace(spec.Protocol) == "" {
			spec.Protocol = a.Protocol
		}
		if spec.ListenPort <= 0 {
			spec.ListenPort = a.SourcePort
		}
		if strings.TrimSpace(spec.TargetHost) == "" {
			spec.TargetHost = a.TargetIP
		}
		if spec.TargetPort <= 0 {
			spec.TargetPort = a.TargetPort
		}
		if strings.TrimSpace(spec.InterfaceName) == "" {
			spec.InterfaceName = a.NetworkInterface
		}
		return spec, true
	}
	tool := strings.ToLower(strings.TrimSpace(a.ForwardType))
	switch tool {
	case "iptables", "nftables", "realm", "socat", "gost":
		return PortForwardSpec{
			RuleID:        a.RuleID,
			Tool:          tool,
			Protocol:      a.Protocol,
			ListenPort:    a.SourcePort,
			TargetHost:    a.TargetIP,
			TargetPort:    a.TargetPort,
			InterfaceName: a.NetworkInterface,
		}, true
	default:
		return PortForwardSpec{}, false
	}
}

func normalizePortForwardSpec(spec PortForwardSpec, requireTarget bool) (PortForwardSpec, error) {
	spec.Tool = strings.ToLower(strings.TrimSpace(spec.Tool))
	switch spec.Tool {
	case "iptables", "nftables", "realm", "socat", "gost":
	default:
		return PortForwardSpec{}, fmt.Errorf("unsupported port forward tool %q", spec.Tool)
	}
	spec.Protocol = normalizeForwardProtocol(spec.Protocol)
	if spec.ListenPort < 1 || spec.ListenPort > 65535 {
		return PortForwardSpec{}, fmt.Errorf("invalid listenPort %d", spec.ListenPort)
	}
	spec.BindIP = cleanForwardHost(spec.BindIP)
	if spec.BindIP != "" && net.ParseIP(spec.BindIP) == nil {
		return PortForwardSpec{}, fmt.Errorf("invalid bindIp %q", spec.BindIP)
	}
	spec.InterfaceName = strings.TrimSpace(spec.InterfaceName)
	if spec.InterfaceName != "" && !validForwardInterfacePattern.MatchString(spec.InterfaceName) {
		return PortForwardSpec{}, fmt.Errorf("invalid interfaceName %q", spec.InterfaceName)
	}
	if spec.ProxyProtocolVersion == 0 {
		spec.ProxyProtocolVersion = 2
	}
	if spec.ProxyProtocolVersion != 1 && spec.ProxyProtocolVersion != 2 {
		return PortForwardSpec{}, fmt.Errorf("invalid proxyProtocolVersion %d", spec.ProxyProtocolVersion)
	}
	if spec.RateLimitMbps < 0 {
		return PortForwardSpec{}, fmt.Errorf("invalid rateLimitMbps %d", spec.RateLimitMbps)
	}
	spec.ListenTransport = strings.TrimSpace(spec.ListenTransport)
	if spec.ListenTransport != "" && !validRealmTransportPattern.MatchString(spec.ListenTransport) {
		return PortForwardSpec{}, fmt.Errorf("invalid listenTransport %q", spec.ListenTransport)
	}
	spec.RemoteTransport = strings.TrimSpace(spec.RemoteTransport)
	if spec.RemoteTransport != "" && !validRealmTransportPattern.MatchString(spec.RemoteTransport) {
		return PortForwardSpec{}, fmt.Errorf("invalid remoteTransport %q", spec.RemoteTransport)
	}
	spec.Balance = strings.TrimSpace(spec.Balance)
	if spec.Balance != "" && !validRealmBalancePattern.MatchString(spec.Balance) {
		return PortForwardSpec{}, fmt.Errorf("invalid balance %q", spec.Balance)
	}
	if len(spec.ExtraRemotes) > 0 {
		cleaned := make([]string, 0, len(spec.ExtraRemotes))
		for _, item := range spec.ExtraRemotes {
			trimmed := strings.TrimSpace(item)
			if trimmed == "" {
				continue
			}
			host, portStr, splitErr := net.SplitHostPort(trimmed)
			if splitErr != nil {
				return PortForwardSpec{}, fmt.Errorf("invalid extraRemote %q", trimmed)
			}
			portNum, convErr := strconv.Atoi(portStr)
			if convErr != nil || portNum < 1 || portNum > 65535 {
				return PortForwardSpec{}, fmt.Errorf("invalid extraRemote port in %q", trimmed)
			}
			cleanHost := cleanForwardHost(host)
			if err := validateForwardTargetHost("realm", cleanHost); err != nil {
				return PortForwardSpec{}, err
			}
			cleaned = append(cleaned, net.JoinHostPort(cleanHost, strconv.Itoa(portNum)))
		}
		spec.ExtraRemotes = cleaned
	}
	spec.TargetHost = cleanForwardHost(spec.TargetHost)
	if requireTarget {
		if spec.TargetPort < 1 || spec.TargetPort > 65535 {
			return PortForwardSpec{}, fmt.Errorf("invalid targetPort %d", spec.TargetPort)
		}
		if err := validateForwardTargetHost(spec.Tool, spec.TargetHost); err != nil {
			return PortForwardSpec{}, err
		}
	} else if spec.TargetHost != "" {
		if err := validateForwardTargetHost("realm", spec.TargetHost); err != nil {
			return PortForwardSpec{}, err
		}
	}
	return spec, nil
}

func normalizeForwardProtocol(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "tcp":
		return "tcp"
	case "udp":
		return "udp"
	default:
		return "both"
	}
}

func expandForwardProtocols(proto string) []string {
	switch normalizeForwardProtocol(proto) {
	case "tcp":
		return []string{"tcp"}
	case "udp":
		return []string{"udp"}
	default:
		return []string{"tcp", "udp"}
	}
}

func cleanForwardHost(raw string) string {
	h := strings.TrimSpace(raw)
	if strings.HasPrefix(h, "[") && strings.HasSuffix(h, "]") {
		h = h[1 : len(h)-1]
	}
	return strings.TrimSpace(h)
}

func validateForwardTargetHost(tool, host string) error {
	if host == "" {
		return errors.New("targetHost is required")
	}
	if strings.ContainsAny(host, " \t\r\n;|$`&<>\"'\\") {
		return fmt.Errorf("invalid targetHost %q", host)
	}
	ip := net.ParseIP(host)
	if tool == "iptables" || tool == "nftables" {
		if ip == nil {
			return fmt.Errorf("%s requires numeric IP targetHost, got %q", tool, host)
		}
		return nil
	}
	if ip != nil {
		return nil
	}
	if len(host) > 253 || !validForwardHostPattern.MatchString(host) {
		return fmt.Errorf("invalid targetHost %q", host)
	}
	return nil
}

func isIPv6Host(host string) bool {
	ip := net.ParseIP(cleanForwardHost(host))
	return ip != nil && ip.To4() == nil
}

// ---------------------------------------------------------------------------
// Managed Native Go Process Supervisor (gost, realm, socat)
// ---------------------------------------------------------------------------

type supervisedProcess struct {
	name      string
	binary    string
	args      []string
	signature string
	cancel    context.CancelFunc
	done      chan struct{}
	mu        sync.Mutex
	pid       int
	running   bool
	lastErr   string
}

type supervisedOpLock struct {
	mu   sync.Mutex
	refs int
}

type managedProcessSupervisor struct {
	mu           sync.Mutex
	shuttingDown bool
	processes    map[string]*supervisedProcess
	opMu         map[string]*supervisedOpLock
}

var processSupervisor = &managedProcessSupervisor{
	processes: map[string]*supervisedProcess{},
	opMu:      map[string]*supervisedOpLock{},
}

func (s *managedProcessSupervisor) lockName(name string) func() {
	s.mu.Lock()
	if s.opMu == nil {
		s.opMu = map[string]*supervisedOpLock{}
	}
	entry := s.opMu[name]
	if entry == nil {
		entry = &supervisedOpLock{}
		s.opMu[name] = entry
	}
	entry.refs++
	s.mu.Unlock()
	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		s.mu.Lock()
		entry.refs--
		if entry.refs <= 0 && s.opMu[name] == entry {
			delete(s.opMu, name)
		}
		s.mu.Unlock()
	}
}

func envWithoutProxyVars(env []string) []string {
	filtered := make([]string, 0, len(env))
	for _, entry := range env {
		key := entry
		if sep := strings.IndexByte(entry, '='); sep >= 0 {
			key = entry[:sep]
		}
		switch strings.ToUpper(strings.TrimSpace(key)) {
		case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY":
			continue
		}
		filtered = append(filtered, entry)
	}
	return filtered
}

var hostSupportsIPv6Fn = detectHostIPv6Support

func detectHostIPv6Support() bool {
	if runtime.GOOS != "linux" {
		return true
	}
	if _, err := os.Stat("/proc/net/if_inet6"); err != nil {
		return false
	}
	if raw, err := os.ReadFile("/proc/sys/net/ipv6/conf/all/disable_ipv6"); err == nil {
		if strings.TrimSpace(string(raw)) == "1" {
			return false
		}
	}
	return true
}

func (s *managedProcessSupervisor) startOrUpdate(name, binary string, args []string, signature string) error {
	if name == "" || binary == "" {
		return fmt.Errorf("invalid supervised process name=%q binary=%q", name, binary)
	}
	unlock := s.lockName(name)
	defer unlock()
	return s.startOrUpdateLocked(name, binary, args, signature)
}

func (s *managedProcessSupervisor) startOrUpdateLocked(name, binary string, args []string, signature string) error {
	s.mu.Lock()
	if s.shuttingDown || agentShuttingDown.Load() {
		s.mu.Unlock()
		return errors.New("agent is shutting down")
	}
	existing := s.processes[name]
	if existing != nil && existing.signature == signature && existing.isRunning() {
		s.mu.Unlock()
		return nil
	}
	if existing != nil {
		delete(s.processes, name)
	}
	s.mu.Unlock()

	if existing != nil {
		existing.stop()
	}

	// Best-effort stop of any conflicting legacy systemd unit of the exact same
	// managed name so the native Go supervisor can bind the listener cleanly.
	stopLegacyManagedSystemdService(name)

	ctx, cancel := context.WithCancel(context.Background())
	proc := &supervisedProcess{
		name:      name,
		binary:    binary,
		args:      append([]string(nil), args...),
		signature: signature,
		cancel:    cancel,
		done:      make(chan struct{}),
	}

	startedCh := make(chan error, 1)
	s.mu.Lock()
	if s.shuttingDown || agentShuttingDown.Load() {
		s.mu.Unlock()
		cancel()
		return errors.New("agent is shutting down")
	}
	superseded := s.processes[name]
	s.processes[name] = proc
	s.mu.Unlock()
	if superseded != nil && superseded != proc {
		superseded.stop()
	}

	go proc.superviseLoop(ctx, startedCh)

	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case err := <-startedCh:
		if err != nil {
			s.mu.Lock()
			if s.processes[name] == proc {
				delete(s.processes, name)
			}
			s.mu.Unlock()
			proc.stop()
			return err
		}
		return nil
	case <-timer.C:
		return nil
	}
}

func (s *managedProcessSupervisor) restart(name, binary string, args []string, signature string) error {
	if name == "" || binary == "" {
		return fmt.Errorf("invalid supervised process name=%q binary=%q", name, binary)
	}
	unlock := s.lockName(name)
	defer unlock()
	s.stopLocked(name)
	return s.startOrUpdateLocked(name, binary, args, signature)
}

func (s *managedProcessSupervisor) stop(name string) {
	unlock := s.lockName(name)
	defer unlock()
	s.stopLocked(name)
}

func (s *managedProcessSupervisor) stopLocked(name string) {
	s.mu.Lock()
	proc := s.processes[name]
	delete(s.processes, name)
	s.mu.Unlock()
	if proc != nil {
		proc.stop()
	}
	stopLegacyManagedSystemdService(name)
}

func (s *managedProcessSupervisor) stopAll() {
	s.mu.Lock()
	s.shuttingDown = true
	procs := make([]*supervisedProcess, 0, len(s.processes))
	for name, proc := range s.processes {
		procs = append(procs, proc)
		delete(s.processes, name)
	}
	s.mu.Unlock()
	var wg sync.WaitGroup
	for _, proc := range procs {
		if proc == nil {
			continue
		}
		wg.Add(1)
		go func(p *supervisedProcess) {
			defer wg.Done()
			p.stop()
		}(proc)
	}
	wg.Wait()
}

func (s *managedProcessSupervisor) isActive(name string) bool {
	s.mu.Lock()
	proc := s.processes[name]
	s.mu.Unlock()
	return proc != nil && proc.isRunning()
}

func (s *managedProcessSupervisor) activeNames() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	names := make([]string, 0, len(s.processes))
	for name, proc := range s.processes {
		if proc.isRunning() {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	return names
}

func (p *supervisedProcess) isRunning() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.running
}

func (p *supervisedProcess) stop() {
	p.cancel()
	select {
	case <-p.done:
	case <-time.After(4 * time.Second):
	}
}

func (p *supervisedProcess) superviseLoop(ctx context.Context, firstStart chan<- error) {
	defer close(p.done)
	backoff := time.Second
	reportedFirst := false
	reportFirst := func(err error) {
		if !reportedFirst {
			reportedFirst = true
			firstStart <- err
		}
	}

	for {
		if ctx.Err() != nil {
			reportFirst(ctx.Err())
			return
		}
		cmd := exec.Command(p.binary, p.args...)
		configureSupervisedProcessCommand(cmd)
		cmd.Env = append(envWithoutProxyVars(os.Environ()), "GODEBUG=disablethp=1")
		startedAt := time.Now()
		if err := cmd.Start(); err != nil {
			p.mu.Lock()
			p.running = false
			p.lastErr = err.Error()
			p.mu.Unlock()
			logf("supervised process start failed name=%s binary=%s err=%v", p.name, p.binary, err)
			reportFirst(err)
			return
		}

		p.mu.Lock()
		p.pid = cmd.Process.Pid
		p.running = true
		p.lastErr = ""
		p.mu.Unlock()
		logf("supervised process started name=%s pid=%d binary=%s", p.name, cmd.Process.Pid, p.binary)

		waitDone := make(chan error, 1)
		go func() { waitDone <- cmd.Wait() }()

		// Give the process a short grace window before declaring initial start ok.
		if !reportedFirst {
			timer := time.NewTimer(150 * time.Millisecond)
			select {
			case err := <-waitDone:
				timer.Stop()
				p.mu.Lock()
				p.running = false
				p.pid = 0
				if err != nil {
					p.lastErr = err.Error()
				}
				p.mu.Unlock()
				if err == nil {
					err = fmt.Errorf("process %s exited immediately", p.name)
				}
				reportFirst(err)
				return
			case <-timer.C:
				reportFirst(nil)
			case <-ctx.Done():
				timer.Stop()
			}
		}

		var waitErr error
		select {
		case waitErr = <-waitDone:
		case <-ctx.Done():
			terminateChildProcess(cmd, waitDone)
			p.mu.Lock()
			p.running = false
			p.pid = 0
			p.mu.Unlock()
			reportFirst(ctx.Err())
			return
		}

		p.mu.Lock()
		p.running = false
		p.pid = 0
		if waitErr != nil {
			p.lastErr = waitErr.Error()
		}
		p.mu.Unlock()
		if ctx.Err() != nil {
			reportFirst(ctx.Err())
			return
		}
		if time.Since(startedAt) >= 30*time.Second {
			backoff = time.Second
		}
		logf("supervised process exited name=%s err=%v; restarting in %s", p.name, waitErr, backoff)
		timer := time.NewTimer(backoff)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return
		}
		backoff *= 2
		if backoff > 10*time.Second {
			backoff = 10 * time.Second
		}
	}
}

func terminateChildProcess(cmd *exec.Cmd, waitDone <-chan error) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	if err := signalSupervisedProcessGroup(cmd.Process.Pid, syscall.SIGTERM); err != nil {
		_ = cmd.Process.Signal(syscall.SIGTERM)
	}
	select {
	case <-waitDone:
		return
	case <-time.After(2 * time.Second):
	}
	if err := signalSupervisedProcessGroup(cmd.Process.Pid, syscall.SIGKILL); err != nil {
		_ = cmd.Process.Kill()
	}
	select {
	case <-waitDone:
	case <-time.After(1 * time.Second):
	}
}

var legacyManagedServiceNamePattern = regexp.MustCompile(`^justforward-(runtime|tunnel-runtime|gost|tunnels|realm-[0-9]+(?:-(?:tcp|udp|both))?|socat-(?:tcp|udp)-[0-9]+)$`)

func stopLegacyManagedSystemdService(name string) {
	if isNamedAgentInstance() || hostHasOtherAgentInstances() {
		return
	}
	if !legacyManagedServiceNamePattern.MatchString(name) {
		return
	}
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return
	}
	systemctl, err := exec.LookPath("systemctl")
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, systemctl, "is-active", name+".service").CombinedOutput()
	if err != nil || strings.TrimSpace(string(out)) != "active" {
		return
	}
	_, _ = exec.CommandContext(ctx, systemctl, "stop", name+".service").CombinedOutput()
	_, _ = exec.CommandContext(ctx, systemctl, "disable", name+".service").CombinedOutput()
}

// ---------------------------------------------------------------------------
// Native GOST Runtime Lifecycle (no shell, no systemd unit writes)
// ---------------------------------------------------------------------------

func resolveGostRuntimeBinary() (string, error) {
	candidates := []string{runtimeBinaryPath, "/usr/local/bin/justforward-runtime", "/usr/local/bin/gost"}
	seen := map[string]bool{}
	for _, candidate := range candidates {
		candidate = strings.TrimSpace(candidate)
		if candidate == "" || seen[candidate] {
			continue
		}
		seen[candidate] = true
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0111 != 0 {
			return candidate, nil
		}
	}
	if p, err := exec.LookPath("gost"); err == nil && p != "" {
		return p, nil
	}
	return "", errors.New("justforward-runtime (gost) binary not found")
}

func gostConfigHasActiveWork(data []byte) (bool, error) {
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil {
		return false, err
	}
	if services, ok := parsed["services"].([]any); ok && len(services) > 0 {
		return true, nil
	}
	return false, nil
}

func startOrRestartManagedGostRuntime(service, configPath string, forceRestart bool) error {
	if !((service == runtimeServiceName && configPath == runtimeConfigPath) ||
		(service == tunnelRuntimeServiceName && configPath == tunnelRuntimeConfigPath)) {
		return fmt.Errorf("invalid GOST runtime service=%q path=%q", service, configPath)
	}
	data, err := os.ReadFile(configPath)
	if err != nil {
		return err
	}
	hasWork, err := gostConfigHasActiveWork(data)
	if err != nil {
		return fmt.Errorf("parse %s: %w", configPath, err)
	}
	if !hasWork {
		processSupervisor.stop(service)
		_ = os.Remove(gostAPIDir + "/" + service + ".sock")
		return nil
	}
	binary, err := resolveGostRuntimeBinary()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(gostAPIDir, 0700); err != nil {
		return err
	}
	sum := sha256.Sum256(data)
	sig := hex.EncodeToString(sum[:])
	args := []string{"-C", configPath}
	if forceRestart {
		return processSupervisor.restart(service, binary, args, sig)
	}
	return processSupervisor.startOrUpdate(service, binary, args, sig)
}

func stopManagedGostRuntime(service string) {
	processSupervisor.stop(service)
	_ = os.Remove(gostAPIDir + "/" + service + ".sock")
}

// ---------------------------------------------------------------------------
// Native Port Forward Execution (iptables, nftables, realm, socat, gost)
// ---------------------------------------------------------------------------

func applyPortForwardAction(a action, message *actionMessage) bool {
	rawSpec, ok := resolveActionPortForwardSpec(a)
	if !ok {
		message.set("unsupported port forward action forwardType=%s", a.ForwardType)
		return false
	}
	spec, err := normalizePortForwardSpec(rawSpec, true)
	if err != nil {
		message.set("invalid portForward spec: %v", err)
		return false
	}
	switch spec.Tool {
	case "iptables":
		if err := applyIptablesForward(spec); err != nil {
			message.set("iptables apply failed: %v", err)
			return false
		}
		return true
	case "nftables":
		if err := applyNftablesForward(spec); err != nil {
			message.set("nftables apply failed: %v", err)
			return false
		}
		return true
	case "realm":
		if err := applyRealmForward(spec); err != nil {
			message.set("realm apply failed: %v", err)
			return false
		}
		return true
	case "socat":
		if err := applySocatForward(spec); err != nil {
			message.set("socat apply failed: %v", err)
			return false
		}
		return true
	case "gost":
		// Clean up any non-GOST listeners on the same port; the shared GOST
		// runtime itself is synced via gost-runtime-sync.
		cleanupNonGostBackendsForPort(spec.RuleID, spec.ListenPort, spec.Protocol)
		return true
	default:
		message.set("unsupported port forward tool %q", spec.Tool)
		return false
	}
}

func isPortOwnedByAnotherActiveRule(ruleID, port int) bool {
	if port < 1 || port > 65535 {
		return false
	}
	desiredRunningRuleMu.Lock()
	for _, r := range desiredRunningRulesByRulePort {
		if r.RuleID > 0 && r.RuleID != ruleID && r.SourcePort == port {
			desiredRunningRuleMu.Unlock()
			return true
		}
	}
	for _, r := range desiredRunningRulesByPort {
		if r.RuleID > 0 && r.RuleID != ruleID && r.SourcePort == port {
			desiredRunningRuleMu.Unlock()
			return true
		}
	}
	desiredRunningRuleMu.Unlock()

	for _, rule := range rustDataplane.activeGuardRules() {
		if rule.RuleID > 0 && rule.RuleID != ruleID {
			if rule.ListenPort == port || rule.BackendPort == port {
				return true
			}
		}
	}

	protocolGuardMu.Lock()
	for _, srv := range protocolGuards {
		if srv != nil && srv.rule.RuleID > 0 && srv.rule.RuleID != ruleID {
			if srv.rule.ListenPort == port || srv.rule.BackendPort == port {
				protocolGuardMu.Unlock()
				return true
			}
		}
	}
	protocolGuardMu.Unlock()

	loopbackRemapMu.Lock()
	for rID, entry := range guardBackendAssignments {
		if rID > 0 && rID != ruleID && entry.removedAt.IsZero() && entry.actualPort == port {
			loopbackRemapMu.Unlock()
			return true
		}
	}
	loopbackRemapMu.Unlock()
	return false
}

func removePortForwardAction(a action, message *actionMessage) bool {
	rawSpec, ok := resolveActionPortForwardSpec(a)
	if !ok {
		return true
	}
	spec, err := normalizePortForwardSpec(rawSpec, false)
	if err != nil {
		// Best-effort cleanup even on partial removal specs.
		if a.SourcePort > 0 && a.SourcePort <= 65535 {
			cleanupAllPortForwardBackends(a.RuleID, a.SourcePort, a.Protocol)
		}
		return true
	}
	isLoopbackBackend := a.SourcePort > 0 && spec.ListenPort > 0 && spec.ListenPort != a.SourcePort
	if !isLoopbackBackend || !isPortOwnedByAnotherActiveRule(spec.RuleID, spec.ListenPort) {
		cleanupAllPortForwardBackends(spec.RuleID, spec.ListenPort, spec.Protocol)
	}
	if isLoopbackBackend && !isPortOwnedByAnotherActiveRule(spec.RuleID, a.SourcePort) {
		removeCountingRulesNative(a.SourcePort)
	}
	return true
}

func cleanupNonGostBackendsForPort(ruleID, port int, proto string) {
	if port < 1 || port > 65535 {
		return
	}
	removeIptablesForwardForPort(ruleID, port, proto)
	removeNftablesForwardForPort(ruleID, port, proto)
	removeRealmForwardForPortSupervisedOnly(port, proto)
	removeSocatForwardForPortSupervisedOnly(port, proto)
	reclaimOrphanedPortProcesses(port, proto, "cleanup-non-gost:"+strconv.Itoa(port))
	if !processSupervisor.isActive(socatProcessName(port, "tcp")) &&
		!processSupervisor.isActive(socatProcessName(port, "udp")) {
		unmarkSocatPortOwned(port)
	}
}

func cleanupAllPortForwardBackends(ruleID, port int, proto string) {
	cleanupNonGostBackendsForPort(ruleID, port, proto)
	removeCountingRulesNative(port)
}

// ---------------------------------------------------------------------------
// Kernel Forwarding: sysctl helper (direct /proc/sys write)
// ---------------------------------------------------------------------------

func ensureProcSysFlag(procPath, sysctlKey string, runSysctl func(string) error) error {
	if raw, err := os.ReadFile(procPath); err == nil && strings.TrimSpace(string(raw)) == "1" {
		return nil
	}
	writeErr := os.WriteFile(procPath, []byte("1\n"), 0644)
	if writeErr == nil {
		return nil
	}
	if runSysctl != nil {
		if cmdErr := runSysctl(sysctlKey + "=1"); cmdErr == nil {
			return nil
		}
	}
	return writeErr
}

func enableIPForwarding(ipv6 bool) error {
	runSysctl := func(arg string) error {
		sysctlBin, ok := resolveSysctlExecutable()
		if !ok {
			return errors.New("sysctl binary not found")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, err := forwardExecCommand(ctx, sysctlBin, "-w", arg)
		return err
	}
	if err := ensureProcSysFlag("/proc/sys/net/ipv4/ip_forward", "net.ipv4.ip_forward", runSysctl); err != nil {
		return fmt.Errorf("enable ipv4 forwarding: %w", err)
	}
	if ipv6 {
		_ = ensureProcSysFlag("/proc/sys/net/ipv6/conf/all/forwarding", "net.ipv6.conf.all.forwarding", runSysctl)
	}
	return nil
}

// ---------------------------------------------------------------------------
// iptables / ip6tables (direct exec.CommandContext, zero shell)
// ---------------------------------------------------------------------------

func resolveIptablesBinary(ipv6 bool) string {
	if p, ok := resolveIptablesExecutable(ipv6); ok {
		return p
	}
	if ipv6 {
		return "/usr/sbin/ip6tables"
	}
	return "/usr/sbin/iptables"
}

func iptablesExec(binary string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return forwardExecCommand(ctx, binary, append([]string{"-w", "5"}, args...)...)
}

func iptablesEnsureRule(binary, table, chain string, ruleArgs []string) error {
	checkArgs := []string{}
	if table != "" {
		checkArgs = append(checkArgs, "-t", table)
	}
	checkArgs = append(checkArgs, "-C", chain)
	checkArgs = append(checkArgs, ruleArgs...)
	if _, err := iptablesExec(binary, checkArgs...); err == nil {
		return nil
	}
	addArgs := []string{}
	if table != "" {
		addArgs = append(addArgs, "-t", table)
	}
	addArgs = append(addArgs, "-A", chain)
	addArgs = append(addArgs, ruleArgs...)
	out, err := iptablesExec(binary, addArgs...)
	if err != nil {
		return fmt.Errorf("%s %v failed: %w (%s)", binary, addArgs, err, compactLogOutput(string(out)))
	}
	return nil
}

func iptablesEnsureRuleFirst(binary, table, chain string, ruleArgs []string) error {
	checkArgs := []string{}
	if table != "" {
		checkArgs = append(checkArgs, "-t", table)
	}
	checkArgs = append(checkArgs, "-C", chain)
	checkArgs = append(checkArgs, ruleArgs...)
	if _, err := iptablesExec(binary, checkArgs...); err == nil {
		return nil
	}
	insertArgs := []string{}
	if table != "" {
		insertArgs = append(insertArgs, "-t", table)
	}
	insertArgs = append(insertArgs, "-I", chain, "1")
	insertArgs = append(insertArgs, ruleArgs...)
	out, err := iptablesExec(binary, insertArgs...)
	if err != nil {
		return fmt.Errorf("%s %v failed: %w (%s)", binary, insertArgs, err, compactLogOutput(string(out)))
	}
	return nil
}

func iptablesFilterForwardIsRestrictive(listOutput string) bool {
	for _, rawLine := range strings.Split(listOutput, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "-P FORWARD DROP" || line == "-P FORWARD REJECT" {
			return true
		}
		if strings.HasPrefix(line, "-A FORWARD ") {
			comment := extractIptablesRuleComment(line)
			if strings.HasPrefix(comment, jfRuleCommentPrefix) || otherNamedInstanceIptablesCommentPattern.MatchString(comment) {
				continue
			}
			return true
		}
	}
	return false
}

func ensureIptablesForwardAcceptRules(binary string, spec PortForwardSpec, proto, targetPortStr, comment string) error {
	fwdIn := []string{"-p", proto, "-d", spec.TargetHost, "--dport", targetPortStr, "-j", "ACCEPT", "-m", "comment", "--comment", comment}
	if err := iptablesEnsureRuleFirst(binary, "filter", "FORWARD", fwdIn); err != nil {
		return err
	}
	fwdOut := []string{"-p", proto, "-s", spec.TargetHost, "--sport", targetPortStr, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT", "-m", "comment", "--comment", comment}
	if err := iptablesEnsureRuleFirst(binary, "filter", "FORWARD", fwdOut); err != nil {
		return err
	}
	return nil
}

func applyIptablesForward(spec PortForwardSpec) error {
	ipv6 := isIPv6Host(spec.TargetHost)
	if err := enableIPForwarding(ipv6); err != nil {
		return err
	}
	// Clean conflicting backends on this port before applying.
	removeNftablesForwardForPort(spec.RuleID, spec.ListenPort, spec.Protocol)
	removeRealmForwardForPort(spec.ListenPort, spec.Protocol)
	removeSocatForwardForPort(spec.ListenPort, spec.Protocol)
	removeIptablesForwardForPort(spec.RuleID, spec.ListenPort, spec.Protocol)

	binary := resolveIptablesBinary(ipv6)
	portStr := strconv.Itoa(spec.ListenPort)
	targetPortStr := strconv.Itoa(spec.TargetPort)
	dnatDest := spec.TargetHost + ":" + targetPortStr
	if ipv6 {
		dnatDest = "[" + spec.TargetHost + "]:" + targetPortStr
	}
	comment := jfRuleComment(spec.RuleID)

	for _, proto := range expandForwardProtocols(spec.Protocol) {
		prerouting := []string{"-p", proto, "--dport", portStr}
		if spec.BindIP != "" && isIPv6Host(spec.BindIP) == ipv6 {
			prerouting = append(prerouting, "-d", spec.BindIP)
		}
		if spec.InterfaceName != "" {
			prerouting = append(prerouting, "-i", spec.InterfaceName)
		}
		prerouting = append(prerouting, "-j", "DNAT", "--to-destination", dnatDest, "-m", "comment", "--comment", comment)
		if err := iptablesEnsureRule(binary, "nat", "PREROUTING", prerouting); err != nil {
			return err
		}

		postrouting := []string{"-p", proto, "-d", spec.TargetHost, "--dport", targetPortStr, "-j", "MASQUERADE", "-m", "comment", "--comment", comment}
		if err := iptablesEnsureRule(binary, "nat", "POSTROUTING", postrouting); err != nil {
			return err
		}

		if err := ensureIptablesForwardAcceptRules(binary, spec, proto, targetPortStr, comment); err != nil {
			return err
		}

		// Mangle traffic counting rules.
		inMarker := jfStatComment(portStr, "in")
		outMarker := jfStatComment(portStr, "out")
		_ = iptablesEnsureRule(binary, "mangle", "FORWARD", []string{"-p", proto, "-m", "conntrack", "--ctorigdstport", portStr, "-d", spec.TargetHost, "--dport", targetPortStr, "-m", "comment", "--comment", inMarker})
		_ = iptablesEnsureRule(binary, "mangle", "FORWARD", []string{"-p", proto, "-m", "conntrack", "--ctorigdstport", portStr, "-s", spec.TargetHost, "--sport", targetPortStr, "-m", "comment", "--comment", outMarker})
	}
	if err := ensureCompanionExternalNftForwardRules(spec, true); err != nil {
		return err
	}
	return nil
}

// lineHasJustForwardRuleMarker matches this instance's rule comment on exact digit boundaries
// so rule 1 never falsely matches rule 10 or rule 100, nor another instance's rules.
func lineHasJustForwardRuleMarker(line string, ruleID int) bool {
	if ruleID <= 0 || line == "" {
		return false
	}
	prefix := jfRuleComment(ruleID)
	offset := 0
	for {
		idx := strings.Index(line[offset:], prefix)
		if idx < 0 {
			return false
		}
		start := offset + idx
		end := start + len(prefix)
		prevOK := start == 0
		if !prevOK {
			ch := line[start-1]
			prevOK = !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-')
		}
		nextOK := end == len(line)
		if !nextOK {
			ch := line[end]
			nextOK = ch < '0' || ch > '9'
		}
		if prevOK && nextOK {
			return true
		}
		offset = end
	}
}

func extractJustForwardRuleIDFromLine(line string) int {
	idx := strings.Index(line, jfRuleCommentPrefix)
	if idx < 0 {
		return 0
	}
	rest := line[idx+len(jfRuleCommentPrefix):]
	end := 0
	for end < len(rest) && rest[end] >= '0' && rest[end] <= '9' {
		end++
	}
	if end == 0 {
		return 0
	}
	id, err := strconv.Atoi(rest[:end])
	if err != nil || id <= 0 {
		return 0
	}
	return id
}

func removeIptablesForwardForPort(ruleID, port int, proto string) {
	if (port < 1 || port > 65535) && ruleID <= 0 {
		return
	}
	protos := expandForwardProtocols(proto)
	allDiscoveredRuleIDs := map[int]struct{}{}
	if ruleID > 0 {
		allDiscoveredRuleIDs[ruleID] = struct{}{}
	}
	for _, ipv6 := range []bool{false, true} {
		binary := resolveIptablesBinary(ipv6)
		discoveredRuleIDs := map[int]struct{}{}
		if ruleID > 0 {
			discoveredRuleIDs[ruleID] = struct{}{}
		}
		if port >= 1 && port <= 65535 {
			portStr := strconv.Itoa(port)
			// Remove matching DNAT PREROUTING rules owned by THIS instance and
			// record any rule ID markers so companion POSTROUTING / FORWARD rules
			// are cleaned up without touching other coexisting Agent instances.
			for _, p := range protos {
				deleteIptablesRulesMatching(binary, "nat", "PREROUTING", func(line string) bool {
					matched := strings.Contains(line, " -p "+p+" ") &&
						(strings.Contains(line, " --dport "+portStr+" ") || strings.HasSuffix(line, " --dport "+portStr)) &&
						strings.Contains(line, " -j DNAT ") &&
						lineBelongsToCurrentInstanceIptables(line)
					if matched {
						if rid := extractJustForwardRuleIDFromLine(line); rid > 0 {
							discoveredRuleIDs[rid] = struct{}{}
							allDiscoveredRuleIDs[rid] = struct{}{}
						}
					}
					return matched
				})
			}
			// Remove matching mangle counting rules for this port.
			marker := jfStatPrefixForPort(port)
			deleteIptablesRulesMatching(binary, "mangle", "", func(line string) bool {
				return strings.Contains(line, marker)
			})
		}
		for rid := range discoveredRuleIDs {
			rid := rid
			deleteIptablesRulesMatching(binary, "nat", "PREROUTING", func(line string) bool {
				return lineHasJustForwardRuleMarker(line, rid)
			})
			deleteIptablesRulesMatching(binary, "nat", "POSTROUTING", func(line string) bool {
				return lineHasJustForwardRuleMarker(line, rid)
			})
			deleteIptablesRulesMatching(binary, "filter", "FORWARD", func(line string) bool {
				return lineHasJustForwardRuleMarker(line, rid)
			})
		}
	}
	if len(allDiscoveredRuleIDs) > 0 {
		deleteExternalNftRulesMatching(resolveNftBinary(), func(line string) bool {
			for rid := range allDiscoveredRuleIDs {
				if lineHasJustForwardRuleMarker(line, rid) {
					return true
				}
			}
			return false
		})
	}
}

func deleteIptablesRulesMatching(binary, table, chain string, match func(string) bool) {
	listArgs := []string{"-t", table, "-S"}
	if chain != "" {
		listArgs = append(listArgs, chain)
	}
	out, err := iptablesExec(binary, listArgs...)
	if err != nil {
		return
	}
	lines := strings.Split(string(out), "\n")
	// Delete in reverse order so rule positions stay valid.
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "-A ") || !match(line) {
			continue
		}
		fields := splitIptablesRuleFields(line)
		if len(fields) < 3 {
			continue
		}
		fields[0] = "-D"
		delArgs := append([]string{"-t", table}, fields...)
		_, _ = iptablesExec(binary, delArgs...)
	}
}

// splitIptablesRuleFields parses `-S` output respecting double-quoted comment strings.
func splitIptablesRuleFields(line string) []string {
	var fields []string
	var cur strings.Builder
	inQuote := false
	for i := 0; i < len(line); i++ {
		ch := line[i]
		if ch == '"' {
			inQuote = !inQuote
			continue
		}
		if !inQuote && (ch == ' ' || ch == '\t') {
			if cur.Len() > 0 {
				fields = append(fields, cur.String())
				cur.Reset()
			}
			continue
		}
		cur.WriteByte(ch)
	}
	if cur.Len() > 0 {
		fields = append(fields, cur.String())
	}
	return fields
}

func removeCountingRulesNative(port int) {
	if port < 1 || port > 65535 {
		return
	}
	marker := jfStatPrefixForPort(port)
	for _, ipv6 := range []bool{false, true} {
		if binary, ok := resolveIptablesExecutable(ipv6); ok {
			deleteIptablesRulesMatching(binary, "mangle", "", func(line string) bool {
				return strings.Contains(line, marker)
			})
		}
	}
	if nft, ok := resolveNftExecutable(); ok {
		for _, chain := range []string{"input", "output", "forward"} {
			deleteNftRulesMatching(nft, nftProcessTrafficTableName, chain, func(line string) bool {
				return strings.Contains(line, marker)
			})
		}
	}
}

// ---------------------------------------------------------------------------
// nftables (direct exec.CommandContext, zero shell)
// ---------------------------------------------------------------------------

func resolveNftBinary() string {
	if p, ok := resolveNftExecutable(); ok {
		return p
	}
	return "/usr/sbin/nft"
}

func nftExec(args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return forwardExecCommand(ctx, resolveNftBinary(), args...)
}

func ensureNftForwardTableAndChains() error {
	if _, err := nftExec("add", "table", "inet", nftForwardTableName); err != nil {
		return fmt.Errorf("nft add table inet %s: %w", nftForwardTableName, err)
	}
	chains := [][]string{
		{"add", "chain", "inet", nftForwardTableName, "prerouting", "{ type nat hook prerouting priority dstnat; policy accept; }"},
		{"add", "chain", "inet", nftForwardTableName, "postrouting", "{ type nat hook postrouting priority srcnat; policy accept; }"},
		{"add", "chain", "inet", nftForwardTableName, "forward", "{ type filter hook forward priority filter; policy accept; }"},
	}
	for _, args := range chains {
		if out, err := nftExec(args...); err != nil {
			return fmt.Errorf("nft %v: %w (%s)", args, err, compactLogOutput(string(out)))
		}
	}
	return nil
}

func applyNftablesForward(spec PortForwardSpec) error {
	ipv6 := isIPv6Host(spec.TargetHost)
	if err := enableIPForwarding(ipv6); err != nil {
		return err
	}
	removeIptablesForwardForPort(spec.RuleID, spec.ListenPort, spec.Protocol)
	removeRealmForwardForPort(spec.ListenPort, spec.Protocol)
	removeSocatForwardForPort(spec.ListenPort, spec.Protocol)

	if err := ensureNftForwardTableAndChains(); err != nil {
		return err
	}
	removeNftablesForwardForPort(spec.RuleID, spec.ListenPort, spec.Protocol)

	family := "ip"
	dnatTarget := fmt.Sprintf("%s:%d", spec.TargetHost, spec.TargetPort)
	if ipv6 {
		family = "ip6"
		dnatTarget = fmt.Sprintf("[%s]:%d", spec.TargetHost, spec.TargetPort)
	}
	portStr := strconv.Itoa(spec.ListenPort)
	targetPortStr := strconv.Itoa(spec.TargetPort)
	comment := jfRuleComment(spec.RuleID)
	inComment := comment + "-in"
	outComment := comment + "-out"

	// Ensure shared masquerade rule for DNAT traffic exists once.
	if !nftChainContainsComment(nftForwardTableName, "postrouting", "jf-dnat-masquerade") {
		if out, err := nftExec("add", "rule", "inet", nftForwardTableName, "postrouting", "ct", "status", "dnat", "masquerade", "comment", `"jf-dnat-masquerade"`); err != nil {
			return fmt.Errorf("nft postrouting masquerade rule failed: %w (%s)", err, compactLogOutput(string(out)))
		}
	}

	for _, proto := range expandForwardProtocols(spec.Protocol) {
		preArgs := []string{"add", "rule", "inet", nftForwardTableName, "prerouting"}
		if spec.InterfaceName != "" {
			preArgs = append(preArgs, "iifname", fmt.Sprintf("%q", spec.InterfaceName))
		}
		if spec.BindIP != "" && isIPv6Host(spec.BindIP) == ipv6 {
			preArgs = append(preArgs, family, "daddr", spec.BindIP)
		}
		preArgs = append(preArgs, "meta", "l4proto", proto, proto, "dport", portStr, "dnat", family, "to", dnatTarget, "comment", fmt.Sprintf("%q", comment))
		if out, err := nftExec(preArgs...); err != nil {
			return fmt.Errorf("nft prerouting rule failed: %w (%s)", err, compactLogOutput(string(out)))
		}

		inArgs := []string{
			"add", "rule", "inet", nftForwardTableName, "forward",
			"meta", "l4proto", proto, family, "daddr", spec.TargetHost, proto, "dport", targetPortStr,
			"ct", "original", "proto-dst", portStr, "counter", "accept", "comment", fmt.Sprintf("%q", inComment),
		}
		if out, err := nftExec(inArgs...); err != nil {
			return fmt.Errorf("nft forward-in rule failed: %w (%s)", err, compactLogOutput(string(out)))
		}

		outArgs := []string{
			"add", "rule", "inet", nftForwardTableName, "forward",
			"meta", "l4proto", proto, family, "saddr", spec.TargetHost, proto, "sport", targetPortStr,
			"ct", "original", "proto-dst", portStr, "ct", "state", "established,related",
			"counter", "accept", "comment", fmt.Sprintf("%q", outComment),
		}
		if out, err := nftExec(outArgs...); err != nil {
			return fmt.Errorf("nft forward-out rule failed: %w (%s)", err, compactLogOutput(string(out)))
		}
	}

	// Netfilter evaluates every base chain on NF_INET_FORWARD independently: an
	// accept in inet justforward does not bypass a DROP policy or REJECT rule in
	// iptables/ip6tables filter FORWARD (e.g. Docker/UFW/cloud defaults) or in an
	// external nftables filter forward chain (e.g. Debian /etc/nftables.conf).
	iptBinary := resolveIptablesBinary(ipv6)
	iptForwardHandled := false
	if fwdListOut, fwdListErr := iptablesExec(iptBinary, "-t", "filter", "-S", "FORWARD"); fwdListErr == nil && iptablesFilterForwardIsRestrictive(string(fwdListOut)) {
		for _, proto := range expandForwardProtocols(spec.Protocol) {
			if err := ensureIptablesForwardAcceptRules(iptBinary, spec, proto, targetPortStr, comment); err != nil {
				return fmt.Errorf("nft companion iptables forward rule failed: %w", err)
			}
		}
		iptForwardHandled = true
	}

	if err := ensureCompanionExternalNftForwardRules(spec, iptForwardHandled); err != nil {
		return err
	}
	return nil
}

type nftChainRef struct {
	Family string
	Table  string
	Chain  string
	Body   string
}

func isJustForwardOwnedNftTable(table string) bool {
	t := strings.TrimSpace(table)
	if t == "" {
		return false
	}
	return t == "justforward" ||
		t == nftForwardTableName ||
		t == nftProcessTrafficTableName ||
		t == connectionLimitTable ||
		strings.HasPrefix(t, "justforward_") ||
		strings.HasPrefix(t, "jf_")
}

func nftChainHasDropOrReject(body string) bool {
	for _, rawLine := range strings.Split(body, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "type ") {
			continue
		}
		if idx := strings.Index(line, " comment "); idx >= 0 {
			line = line[:idx]
		}
		if idx := strings.Index(line, "#"); idx >= 0 {
			line = line[:idx]
		}
		for _, field := range strings.Fields(line) {
			token := strings.Trim(field, ";,")
			if token == "drop" || token == "reject" {
				return true
			}
		}
	}
	return false
}

func parseNftRulesetChains(ruleset string) []nftChainRef {
	var chains []nftChainRef
	var currentFamily, currentTable, currentChain string
	var body strings.Builder
	depth := 0
	inChain := false
	for _, rawLine := range strings.Split(ruleset, "\n") {
		trimmed := strings.TrimSpace(rawLine)
		openCount := strings.Count(trimmed, "{")
		closeCount := strings.Count(trimmed, "}")
		if depth == 0 && strings.HasPrefix(trimmed, "table ") && openCount > 0 {
			fields := strings.Fields(trimmed)
			if len(fields) >= 3 {
				currentFamily = fields[1]
				currentTable = strings.TrimSuffix(fields[2], "{")
			}
			depth += openCount - closeCount
			if depth < 0 {
				depth = 0
			}
			continue
		}
		if depth == 1 && !inChain && strings.HasPrefix(trimmed, "chain ") && openCount > 0 {
			fields := strings.Fields(trimmed)
			if len(fields) >= 2 {
				currentChain = strings.TrimSuffix(fields[1], "{")
				body.Reset()
				inChain = true
			}
			depth += openCount - closeCount
			if depth <= 1 {
				if inChain && currentFamily != "" && currentTable != "" && currentChain != "" {
					chains = append(chains, nftChainRef{
						Family: currentFamily,
						Table:  currentTable,
						Chain:  currentChain,
						Body:   body.String(),
					})
				}
				inChain = false
				currentChain = ""
				body.Reset()
			}
			if depth <= 0 {
				depth = 0
				currentFamily = ""
				currentTable = ""
			}
			continue
		}
		if inChain {
			nextDepth := depth + openCount - closeCount
			if nextDepth <= 1 {
				beforeClose := strings.TrimSpace(strings.TrimSuffix(trimmed, "}"))
				if beforeClose != "" {
					body.WriteString(beforeClose)
					body.WriteByte('\n')
				}
				if currentFamily != "" && currentTable != "" && currentChain != "" {
					chains = append(chains, nftChainRef{
						Family: currentFamily,
						Table:  currentTable,
						Chain:  currentChain,
						Body:   body.String(),
					})
				}
				inChain = false
				currentChain = ""
				body.Reset()
			} else {
				body.WriteString(trimmed)
				body.WriteByte('\n')
			}
			depth = nextDepth
			if depth <= 0 {
				depth = 0
				currentFamily = ""
				currentTable = ""
			}
			continue
		}
		depth += openCount - closeCount
		if depth <= 0 {
			depth = 0
			currentFamily = ""
			currentTable = ""
		}
	}
	return chains
}

func findRestrictiveExternalNftForwardChains(ruleset, targetFamily string, skipIptablesFilterForward bool) []nftChainRef {
	var out []nftChainRef
	for _, ch := range parseNftRulesetChains(ruleset) {
		if ch.Family != "inet" && ch.Family != targetFamily {
			continue
		}
		if isJustForwardOwnedNftTable(ch.Table) {
			continue
		}
		if skipIptablesFilterForward && ch.Family == targetFamily && ch.Table == "filter" && ch.Chain == "FORWARD" {
			continue
		}
		if !strings.Contains(ch.Body, "type filter hook forward") {
			continue
		}
		if strings.Contains(ch.Body, "policy drop") || nftChainHasDropOrReject(ch.Body) {
			out = append(out, ch)
		}
	}
	return out
}

func deleteExternalNftRulesMatching(nftBinary string, match func(string) bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	out, err := forwardExecCommand(ctx, nftBinary, "-a", "list", "ruleset")
	cancel()
	if err != nil || len(out) == 0 {
		return
	}
	for _, ch := range parseNftRulesetChains(string(out)) {
		if isJustForwardOwnedNftTable(ch.Table) {
			continue
		}
		for _, line := range strings.Split(ch.Body, "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || !match(trimmed) {
				continue
			}
			idx := strings.LastIndex(trimmed, "# handle ")
			if idx < 0 {
				continue
			}
			handle := strings.TrimSpace(trimmed[idx+len("# handle "):])
			if _, parseErr := strconv.Atoi(handle); parseErr != nil {
				continue
			}
			delCtx, delCancel := context.WithTimeout(context.Background(), 5*time.Second)
			_, _ = forwardExecCommand(delCtx, nftBinary, "delete", "rule", ch.Family, ch.Table, ch.Chain, "handle", handle)
			delCancel()
		}
	}
}

func nftChainContainsComment(table, chain, comment string) bool {
	out, err := nftExec("-a", "list", "chain", "inet", table, chain)
	if err != nil {
		return false
	}
	return strings.Contains(string(out), fmt.Sprintf(`comment "%s"`, comment))
}

func removeNftablesForwardForPort(ruleID, port int, proto string) {
	nft := resolveNftBinary()
	discoveredRuleIDs := map[int]bool{}
	if ruleID > 0 {
		discoveredRuleIDs[ruleID] = true
	}
	if port >= 1 && port <= 65535 {
		rulePattern := jfRuleIDRegex()
		for _, p := range expandForwardProtocols(proto) {
			deleteNftRulesMatching(nft, nftForwardTableName, "prerouting", func(line string) bool {
				normalized := kernelNormalizeLine(line)
				if !kernelLineHasProtoDport(normalized, p, port) || !strings.Contains(normalized, " dnat ") {
					return false
				}
				if match := rulePattern.FindStringSubmatch(line); len(match) >= 2 {
					if discoveredID, err := strconv.Atoi(match[1]); err == nil && discoveredID > 0 {
						discoveredRuleIDs[discoveredID] = true
					}
				}
				return true
			})
		}
	}
	if len(discoveredRuleIDs) > 0 {
		matchDiscovered := func(line string) bool {
			for id := range discoveredRuleIDs {
				if lineHasJustForwardRuleMarker(line, id) {
					return true
				}
			}
			return false
		}
		for _, chain := range []string{"prerouting", "postrouting", "forward"} {
			deleteNftRulesMatching(nft, nftForwardTableName, chain, matchDiscovered)
		}
		deleteExternalNftRulesMatching(nft, matchDiscovered)
		for _, ipv6 := range []bool{false, true} {
			deleteIptablesRulesMatching(resolveIptablesBinary(ipv6), "filter", "FORWARD", matchDiscovered)
		}
	}
}

func deleteNftRulesMatching(nftBinary, table, chain string, match func(string) bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	out, err := forwardExecCommand(ctx, nftBinary, "-a", "list", "chain", "inet", table, chain)
	cancel()
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(out), "\n") {
		trimmed := strings.TrimSpace(line)
		if !match(trimmed) {
			continue
		}
		idx := strings.LastIndex(trimmed, "# handle ")
		if idx < 0 {
			continue
		}
		handle := strings.TrimSpace(trimmed[idx+len("# handle "):])
		if _, parseErr := strconv.Atoi(handle); parseErr != nil {
			continue
		}
		delCtx, delCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, _ = forwardExecCommand(delCtx, nftBinary, "delete", "rule", "inet", table, chain, "handle", handle)
		delCancel()
	}
}

// ---------------------------------------------------------------------------
// realm (jailed TOML in /etc/justforward/realm/ 0600 + native Go supervisor)
// ---------------------------------------------------------------------------

func realmProcessName(port int, proto string) string {
	return fmt.Sprintf("justforward-realm-%s-%d", normalizeForwardProtocol(proto), port)
}

func realmConfigPathFor(port int, proto string) string {
	return filepath.Join(managedRealmConfigDir, fmt.Sprintf("realm-%d-%s.toml", port, normalizeForwardProtocol(proto)))
}

var realmTunnelExitConfigPath = "/etc/justforward/realm/tunnel-exit.toml"

const realmTunnelExitServiceName = "justforward-realm-tunnel-exit"

func renderRealmTOML(spec PortForwardSpec) string {
	listenHost := "[::0]"
	if !hostSupportsIPv6Fn() {
		listenHost = "0.0.0.0"
	}
	if spec.BindIP != "" {
		if isIPv6Host(spec.BindIP) {
			listenHost = "[" + spec.BindIP + "]"
		} else {
			listenHost = spec.BindIP
		}
	}
	listenAddr := fmt.Sprintf("%s:%d", listenHost, spec.ListenPort)
	remoteAddr := net.JoinHostPort(spec.TargetHost, strconv.Itoa(spec.TargetPort))
	useUDP := (spec.Protocol == "udp" || spec.Protocol == "both") && spec.ListenTransport == "" && spec.RemoteTransport == ""
	lines := []string{
		"[log]",
		`level = "warn"`,
		"",
		"[network]",
		fmt.Sprintf("use_udp = %t", useUDP),
		fmt.Sprintf("no_tcp = %t", spec.Protocol == "udp" && spec.ListenTransport == "" && spec.RemoteTransport == ""),
		"tcp_timeout = 300",
		"udp_timeout = 30",
		"ipv6_only = false",
		fmt.Sprintf("send_proxy = %t", spec.ProxyProtocolSend),
		fmt.Sprintf("send_proxy_version = %d", spec.ProxyProtocolVersion),
		fmt.Sprintf("accept_proxy = %t", spec.ProxyProtocolReceive),
		"accept_proxy_timeout = 5",
		"",
		"[[endpoints]]",
		fmt.Sprintf("listen = %q", listenAddr),
		fmt.Sprintf("remote = %q", remoteAddr),
	}
	if len(spec.ExtraRemotes) > 0 {
		quoted := make([]string, 0, len(spec.ExtraRemotes))
		for _, r := range spec.ExtraRemotes {
			quoted = append(quoted, fmt.Sprintf("%q", r))
		}
		lines = append(lines, fmt.Sprintf("extra_remotes = [%s]", strings.Join(quoted, ", ")))
		bal := spec.Balance
		if bal == "" {
			weights := make([]string, 1+len(spec.ExtraRemotes))
			for i := range weights {
				weights[i] = "1"
			}
			bal = "roundrobin: " + strings.Join(weights, ", ")
		}
		lines = append(lines, fmt.Sprintf("balance = %q", bal))
	}
	if spec.ListenTransport != "" {
		lines = append(lines, fmt.Sprintf("listen_transport = %q", spec.ListenTransport))
	}
	if spec.RemoteTransport != "" {
		lines = append(lines, fmt.Sprintf("remote_transport = %q", spec.RemoteTransport))
	}
	if spec.InterfaceName != "" {
		lines = append(lines, fmt.Sprintf("listen_interface = %q", spec.InterfaceName))
	}
	lines = append(lines, "")
	return strings.Join(lines, "\n")
}

func resolveRealmBinary() (string, error) {
	binary := "/usr/local/bin/realm"
	if _, err := os.Stat(binary); err == nil {
		return binary, nil
	}
	if p, lookErr := exec.LookPath("realm"); lookErr == nil && p != "" {
		return p, nil
	}
	return "", errors.New("realm binary not found at /usr/local/bin/realm")
}

func syncRealmTunnelExitRuntime(forceRestart bool) error {
	cfgPath, err := validateManagedConfigPath(realmTunnelExitConfigPath)
	if err != nil {
		return err
	}
	data, err := os.ReadFile(cfgPath)
	if err != nil {
		if os.IsNotExist(err) {
			processSupervisor.stop(realmTunnelExitServiceName)
			return nil
		}
		return err
	}
	if !strings.Contains(string(data), "[[endpoints]]") {
		processSupervisor.stop(realmTunnelExitServiceName)
		return nil
	}
	binary, err := resolveRealmBinary()
	if err != nil {
		return err
	}
	args := []string{"-c", cfgPath}
	sum := sha256.Sum256(data)
	sig := hex.EncodeToString(sum[:])
	if forceRestart {
		return processSupervisor.restart(realmTunnelExitServiceName, binary, args, sig)
	}
	return processSupervisor.startOrUpdate(realmTunnelExitServiceName, binary, args, sig)
}

func applyRealmForward(spec PortForwardSpec) error {
	removeIptablesForwardForPort(spec.RuleID, spec.ListenPort, spec.Protocol)
	removeNftablesForwardForPort(spec.RuleID, spec.ListenPort, spec.Protocol)
	removeSocatForwardForPort(spec.ListenPort, spec.Protocol)

	cfgPath, err := validateManagedConfigPath(realmConfigPathFor(spec.ListenPort, spec.Protocol))
	if err != nil {
		return err
	}
	tomlContent := []byte(renderRealmTOML(spec))
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0700); err != nil {
		return err
	}
	if err := writeManagedConfigAtomic(cfgPath, tomlContent, 0600); err != nil {
		return err
	}
	binary, err := resolveRealmBinary()
	if err != nil {
		return err
	}
	args := []string{"-c", cfgPath}
	if spec.InterfaceName != "" {
		args = append(args, "--interface", spec.InterfaceName)
	}
	sum := sha256.Sum256(append(tomlContent, []byte(strings.Join(args, "\x00"))...))
	sig := hex.EncodeToString(sum[:])
	// Stop any mismatched protocol lane for the same port (and reclaim any
	// unsupervised orphan realm lanes) before starting.
	var orphanLanes []string
	for _, other := range []string{"tcp", "udp", "both"} {
		if other != spec.Protocol {
			processSupervisor.stop(realmProcessName(spec.ListenPort, other))
			_ = os.Remove(realmConfigPathFor(spec.ListenPort, other))
			_ = os.Remove(realmConfigPathFor(spec.ListenPort, other) + ".sha256")
			orphanLanes = append(orphanLanes, other)
		} else if !processSupervisor.isActive(realmProcessName(spec.ListenPort, spec.Protocol)) {
			orphanLanes = append(orphanLanes, spec.Protocol)
		}
	}
	reclaimOrphanedKindPortLanes("realm", spec.ListenPort, orphanLanes, "apply-realm-lanes:"+strconv.Itoa(spec.ListenPort))
	return processSupervisor.startOrUpdate(realmProcessName(spec.ListenPort, spec.Protocol), binary, args, sig)
}

func realmRemovalLanes(proto string) []string {
	if p := strings.ToLower(strings.TrimSpace(proto)); p == "tcp" || p == "udp" {
		return []string{p, "both"}
	}
	return []string{"tcp", "udp", "both"}
}

func removeRealmForwardForPortSupervisedOnly(port int, proto string) []string {
	if port < 1 || port > 65535 {
		return nil
	}
	lanes := realmRemovalLanes(proto)
	for _, lane := range lanes {
		processSupervisor.stop(realmProcessName(port, lane))
		_ = os.Remove(realmConfigPathFor(port, lane))
		_ = os.Remove(realmConfigPathFor(port, lane) + ".sha256")
	}
	// Also stop legacy single-format service name if present.
	stopLegacyManagedSystemdService(fmt.Sprintf("justforward-realm-%d", port))
	return lanes
}

func removeRealmForwardForPort(port int, proto string) {
	lanes := removeRealmForwardForPortSupervisedOnly(port, proto)
	if len(lanes) > 0 {
		reclaimOrphanedKindPortLanes("realm", port, lanes, "remove-realm:"+strconv.Itoa(port))
	}
}

// ---------------------------------------------------------------------------
// socat (direct validated argv + native Go supervisor, zero shell)
// ---------------------------------------------------------------------------

func socatProcessName(port int, proto string) string {
	return fmt.Sprintf("justforward-socat-%s-%d", proto, port)
}

func buildSocatArgs(spec PortForwardSpec, proto string) []string {
	var listenArg, dialArg string
	ipv6Host := hostSupportsIPv6Fn()
	if proto == "udp" {
		if spec.BindIP != "" {
			if isIPv6Host(spec.BindIP) {
				listenArg = fmt.Sprintf("UDP6-LISTEN:%d,bind=[%s],fork,reuseaddr", spec.ListenPort, spec.BindIP)
			} else {
				listenArg = fmt.Sprintf("UDP4-LISTEN:%d,bind=%s,fork,reuseaddr", spec.ListenPort, spec.BindIP)
			}
		} else if ipv6Host {
			listenArg = fmt.Sprintf("UDP6-LISTEN:%d,fork,reuseaddr,ipv6only=0", spec.ListenPort)
		} else {
			listenArg = fmt.Sprintf("UDP4-LISTEN:%d,fork,reuseaddr", spec.ListenPort)
		}
		if isIPv6Host(spec.TargetHost) {
			dialArg = fmt.Sprintf("UDP6:[%s]:%d", spec.TargetHost, spec.TargetPort)
		} else {
			dialArg = fmt.Sprintf("UDP:%s:%d", spec.TargetHost, spec.TargetPort)
		}
	} else {
		if spec.BindIP != "" {
			if isIPv6Host(spec.BindIP) {
				listenArg = fmt.Sprintf("TCP6-LISTEN:%d,bind=[%s],fork,reuseaddr,backlog=128", spec.ListenPort, spec.BindIP)
			} else {
				listenArg = fmt.Sprintf("TCP4-LISTEN:%d,bind=%s,fork,reuseaddr,backlog=128", spec.ListenPort, spec.BindIP)
			}
		} else if ipv6Host {
			listenArg = fmt.Sprintf("TCP6-LISTEN:%d,fork,reuseaddr,backlog=128,ipv6only=0", spec.ListenPort)
		} else {
			listenArg = fmt.Sprintf("TCP4-LISTEN:%d,fork,reuseaddr,backlog=128", spec.ListenPort)
		}
		if isIPv6Host(spec.TargetHost) {
			dialArg = fmt.Sprintf("TCP6:[%s]:%d", spec.TargetHost, spec.TargetPort)
		} else {
			dialArg = fmt.Sprintf("TCP:%s:%d", spec.TargetHost, spec.TargetPort)
		}
	}
	return []string{listenArg, dialArg}
}

func applySocatForward(spec PortForwardSpec) error {
	removeIptablesForwardForPort(spec.RuleID, spec.ListenPort, spec.Protocol)
	removeNftablesForwardForPort(spec.RuleID, spec.ListenPort, spec.Protocol)
	removeRealmForwardForPort(spec.ListenPort, spec.Protocol)

	binary := "/usr/bin/socat"
	if _, err := os.Stat(binary); err != nil {
		if p, lookErr := exec.LookPath("socat"); lookErr == nil && p != "" {
			binary = p
		} else {
			return errors.New("socat binary not found at /usr/bin/socat")
		}
	}
	wanted := map[string]bool{}
	wantedList := expandForwardProtocols(spec.Protocol)
	for _, proto := range wantedList {
		wanted[proto] = true
	}
	var orphanLanes []string
	for _, other := range []string{"tcp", "udp"} {
		if !wanted[other] {
			processSupervisor.stop(socatProcessName(spec.ListenPort, other))
			orphanLanes = append(orphanLanes, other)
		} else if !processSupervisor.isActive(socatProcessName(spec.ListenPort, other)) {
			orphanLanes = append(orphanLanes, other)
		}
	}
	reclaimOrphanedKindPortLanes("socat", spec.ListenPort, orphanLanes, "apply-socat-lanes:"+strconv.Itoa(spec.ListenPort))
	for _, proto := range wantedList {
		args := buildSocatArgs(spec, proto)
		sum := sha256.Sum256([]byte(strings.Join(args, "\x00")))
		sig := hex.EncodeToString(sum[:])
		if err := processSupervisor.startOrUpdate(socatProcessName(spec.ListenPort, proto), binary, args, sig); err != nil {
			return err
		}
	}
	markSocatPortOwned(spec.ListenPort)
	return nil
}

func removeSocatForwardForPortSupervisedOnly(port int, proto string) []string {
	if port < 1 || port > 65535 {
		return nil
	}
	lanes := expandForwardProtocols(proto)
	for _, p := range lanes {
		processSupervisor.stop(socatProcessName(port, p))
	}
	return lanes
}

func removeSocatForwardForPort(port int, proto string) {
	lanes := removeSocatForwardForPortSupervisedOnly(port, proto)
	if len(lanes) > 0 {
		reclaimOrphanedKindPortLanes("socat", port, lanes, "remove-socat:"+strconv.Itoa(port))
	}
	if port >= 1 && port <= 65535 &&
		!processSupervisor.isActive(socatProcessName(port, "tcp")) &&
		!processSupervisor.isActive(socatProcessName(port, "udp")) {
		unmarkSocatPortOwned(port)
	}
}

// ---------------------------------------------------------------------------
// Complete Teardown for Structured AgentUninstall
// ---------------------------------------------------------------------------

var teardownManagedDirs = []string{
	managedRuntimeConfigDir,
	managedRealmConfigDir,
	"/run/justforward-agent",
}

func isSafeManagedUninstallDir(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	clean := filepath.Clean(trimmed)
	if clean == "." || clean == "/" || !filepath.IsAbs(clean) {
		return false
	}
	base := filepath.Base(clean)
	if strings.HasPrefix(base, "justforward") {
		return true
	}
	for _, seg := range strings.Split(filepath.ToSlash(clean), "/") {
		if seg == "justforward" {
			return true
		}
	}
	return false
}

func removeManagedUninstallDir(raw string) {
	if !isSafeManagedUninstallDir(raw) {
		return
	}
	_ = os.RemoveAll(filepath.Clean(strings.TrimSpace(raw)))
}

func teardownAllManagedForwarding() {
	beginAgentShutdown()
	agentDesiredStatePushes.stopAndWait(5 * time.Second)
	stopActionWorkersAndWait(5 * time.Second)
	processSupervisor.stopAll()
	reclaimAllOrphanedManagedProcesses("agent-uninstall-teardown")
	stopAllProtocolGuards()
	stopAllFailoverProxies()
	shutdownIperf3Server("Agent 卸载中，已停止 iperf3 服务端")
	stopAllLinkSpeedSessions()

	// Remove managed nftables tables (forwarding, process traffic, connection limits)
	// and any companion rules injected into external host nftables forward chains.
	_, _ = nftExec("delete", "table", "inet", nftForwardTableName)
	_, _ = nftExec("delete", "table", "inet", nftProcessTrafficTableName)
	_, _ = nftExec("delete", "table", "inet", connectionLimitTable)
	deleteExternalNftRulesMatching(resolveNftBinary(), func(line string) bool {
		return nftLineHasCommentPrefix(line, jfRuleCommentPrefix) || nftLineHasCommentPrefix(line, jfHostFwCommentPrefix)
	})
	cleanupHostFirewallInputRules()

	// Remove managed IP access limit & port access limit chains/ipsets.
	_ = configureIPAccessLimits(nil, false)
	_ = syncPortAccessLimits(systemPortLimitFirewall{}, nil, false)

	// Remove managed iptables rules carrying THIS instance's rule/stat comments.
	for _, ipv6 := range []bool{false, true} {
		binary := resolveIptablesBinary(ipv6)
		for _, table := range []string{"nat", "filter", "mangle"} {
			deleteIptablesRulesMatching(binary, table, "", func(line string) bool {
				return strings.Contains(line, jfRuleCommentPrefix) || strings.Contains(line, jfStatCommentPrefix)
			})
		}
	}

	// Clean jailed runtime/realm config directories and runtime sockets/files.
	for _, dir := range teardownManagedDirs {
		removeManagedUninstallDir(resolveUninstallPath(dir))
	}
}

func stopAllProtocolGuards() {
	_ = advanceProtocolGuardSyncWaiter()
	protocolGuardMu.Lock()
	protocolGuardsClosed = true
	guards := make([]*protocolGuardServer, 0, len(protocolGuards))
	for k, g := range protocolGuards {
		guards = append(guards, g)
		delete(protocolGuards, k)
	}
	protocolGuardMu.Unlock()
	stopRustDataplane()
	for _, g := range guards {
		if g != nil {
			g.close()
		}
	}
}

func stopAllFailoverProxies() {
	failoverControlMu.Lock()
	defer failoverControlMu.Unlock()
	failoverMu.Lock()
	failoverProxiesClosed = true
	proxies := make([]*failoverProxy, 0, len(failoverProxies))
	for k, p := range failoverProxies {
		proxies = append(proxies, p)
		delete(failoverProxies, k)
	}
	failoverMu.Unlock()
	for _, p := range proxies {
		if p != nil {
			p.stop()
		}
	}
}
