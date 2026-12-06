package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
)

const (
	defaultAgentRunLockPath    = "/run/justforward-agent/agent.lock"
	defaultAgentStateLockPath  = "/var/lib/justforward-agent/agent.lock"
	agentInstanceLockFileName  = "agent.lock"
	defaultPanelRunLockRootDir = "/run/justforward-agent-locks"
	defaultPanelTmpLockRootDir = "/tmp/justforward-agent-locks"
)

var (
	errAgentInstanceLocked                 = errors.New("agent instance already running")
	agentInstanceLockCandidates            = defaultAgentInstanceLockCandidates
	agentInstanceLockCandidatesForPanelKey = defaultAgentInstanceLockCandidatesForPanelKey
	retainedAgentInstanceLockMu            sync.Mutex
	retainedAgentInstanceLocks             = map[*agentInstanceLock]*os.File{}
	activeInstanceLockMu                   sync.Mutex
	activeInstanceLock                     *agentInstanceLock
)

type agentInstanceLock struct {
	mu   sync.Mutex
	path string
	file *os.File
}

func resolvePanelKeyForInstanceLock(configPath string) string {
	trimmedCfg := strings.TrimSpace(configPath)
	if trimmedCfg != "" {
		if cfg, err := loadConfig(trimmedCfg); err == nil && strings.TrimSpace(cfg.PanelURL) != "" {
			if key := panelURLKey(cfg.PanelURL); key != "" {
				return key
			}
		}
	}
	return currentInstancePanelKey()
}

func defaultAgentInstanceLockCandidates(configPath string) []string {
	var raw []string
	if panelKey := resolvePanelKeyForInstanceLock(configPath); panelKey != "" {
		lockName := "panel-" + panelKey + ".lock"
		if envDir := strings.TrimSpace(os.Getenv("JUSTFORWARD_AGENT_LOCK_DIR")); envDir != "" {
			raw = append(raw, filepath.Join(envDir, lockName))
		}
		raw = append(raw,
			filepath.Join(defaultPanelRunLockRootDir, lockName),
			filepath.Join(defaultPanelTmpLockRootDir, lockName),
		)
		if trimmed := strings.TrimSpace(configPath); trimmed != "" {
			raw = append(raw, filepath.Join(filepath.Dir(trimmed), lockName))
		}
	} else {
		raw = []string{
			defaultAgentRunLockPath,
			defaultAgentStateLockPath,
		}
		if trimmed := strings.TrimSpace(configPath); trimmed != "" {
			raw = append(raw, filepath.Join(filepath.Dir(trimmed), agentInstanceLockFileName))
		}
	}
	seen := make(map[string]bool, len(raw))
	candidates := make([]string, 0, len(raw))
	for _, p := range raw {
		cleaned := filepath.Clean(strings.TrimSpace(p))
		if cleaned == "" || cleaned == "." || seen[cleaned] {
			continue
		}
		seen[cleaned] = true
		candidates = append(candidates, cleaned)
	}
	return candidates
}

func defaultAgentInstanceLockCandidatesForPanelKey(configPath, panelKey string) []string {
	panelKey = strings.TrimSpace(panelKey)
	if panelKey == "" {
		return nil
	}
	lockName := "panel-" + panelKey + ".lock"
	var raw []string
	if envDir := strings.TrimSpace(os.Getenv("JUSTFORWARD_AGENT_LOCK_DIR")); envDir != "" {
		raw = append(raw, filepath.Join(envDir, lockName))
	}
	raw = append(raw,
		filepath.Join(defaultPanelRunLockRootDir, lockName),
		filepath.Join(defaultPanelTmpLockRootDir, lockName),
	)
	if trimmed := strings.TrimSpace(configPath); trimmed != "" {
		raw = append(raw, filepath.Join(filepath.Dir(trimmed), lockName))
	}
	seen := make(map[string]bool, len(raw))
	candidates := make([]string, 0, len(raw))
	for _, p := range raw {
		cleaned := filepath.Clean(strings.TrimSpace(p))
		if cleaned == "" || cleaned == "." || seen[cleaned] {
			continue
		}
		seen[cleaned] = true
		candidates = append(candidates, cleaned)
	}
	return candidates
}

func acquireAgentInstanceLockForPanelKey(configPath, panelKey string) (*agentInstanceLock, bool, error) {
	candidates := agentInstanceLockCandidatesForPanelKey(configPath, panelKey)
	if len(candidates) == 0 {
		return nil, false, errors.New("no candidate paths configured for panel instance lock")
	}
	var lastOpenErr error
	for _, candidate := range candidates {
		lock, contended, err := acquireAgentInstanceLockAt(candidate)
		if err == nil {
			return lock, false, nil
		}
		if contended {
			return nil, true, err
		}
		lastOpenErr = err
	}
	return nil, false, fmt.Errorf("unable to open any agent instance lock path (%s): %w", strings.Join(candidates, ", "), lastOpenErr)
}

func setActiveAgentInstanceLock(lock *agentInstanceLock) {
	activeInstanceLockMu.Lock()
	activeInstanceLock = lock
	activeInstanceLockMu.Unlock()
}

func currentActiveAgentInstanceLock() *agentInstanceLock {
	activeInstanceLockMu.Lock()
	defer activeInstanceLockMu.Unlock()
	return activeInstanceLock
}

func swapActiveAgentInstanceLock(newLock *agentInstanceLock) {
	activeInstanceLockMu.Lock()
	oldLock := activeInstanceLock
	activeInstanceLock = newLock
	activeInstanceLockMu.Unlock()
	if oldLock != nil && oldLock != newLock {
		_ = oldLock.Close()
	}
}

func closeActiveAgentInstanceLock() error {
	activeInstanceLockMu.Lock()
	lock := activeInstanceLock
	activeInstanceLock = nil
	activeInstanceLockMu.Unlock()
	if lock == nil {
		return nil
	}
	return lock.Close()
}

// acquireAgentInstanceLock acquires an exclusive non-blocking OS lock with
// O_CLOEXEC set so child processes (justforward-runtime, realm, socat) never
// inherit the lock descriptor across Agent restarts or upgrades.
func acquireAgentInstanceLock(configPath string) (*agentInstanceLock, error) {
	candidates := agentInstanceLockCandidates(configPath)
	if len(candidates) == 0 {
		return nil, errors.New("no candidate paths configured for agent instance lock")
	}
	var lastOpenErr error
	for _, candidate := range candidates {
		lock, contended, err := acquireAgentInstanceLockAt(candidate)
		if err == nil {
			return lock, nil
		}
		if contended {
			return nil, err
		}
		lastOpenErr = err
	}
	return nil, fmt.Errorf("unable to open any agent instance lock path (%s): %w", strings.Join(candidates, ", "), lastOpenErr)
}

func acquireAgentInstanceLockAt(path string) (*agentInstanceLock, bool, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, false, errors.New("agent instance lock path is empty")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return nil, false, fmt.Errorf("create lock directory for %s: %w", path, err)
	}
	file, contended, err := openAndLockAgentInstanceFile(path)
	if err != nil {
		if contended {
			ownerPID := readAgentLockOwnerPID(path)
			if ownerPID != "" {
				return nil, true, fmt.Errorf("another JustForward Agent instance is already running (pid %s, lock %s): %w", ownerPID, path, err)
			}
			return nil, true, fmt.Errorf("another JustForward Agent instance is already running (lock %s): %w", path, err)
		}
		return nil, false, fmt.Errorf("open/lock %s: %w", path, err)
	}

	lock := &agentInstanceLock{
		path: path,
		file: file,
	}
	retainAgentInstanceLock(lock, file)

	if err := writeAgentLockPID(file, os.Getpid()); err != nil {
		_ = lock.Close()
		return nil, false, fmt.Errorf("record PID in %s: %w", path, err)
	}
	runtime.KeepAlive(file)
	return lock, false, nil
}

func writeAgentLockPID(file *os.File, pid int) error {
	if err := file.Truncate(0); err != nil {
		return err
	}
	if _, err := file.Seek(0, 0); err != nil {
		return err
	}
	if _, err := file.WriteString(strconv.Itoa(pid) + "\n"); err != nil {
		return err
	}
	return file.Sync()
}

func readAgentLockOwnerPID(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return ""
	}
	return fields[0]
}

func retainAgentInstanceLock(lock *agentInstanceLock, file *os.File) {
	if lock == nil || file == nil {
		return
	}
	retainedAgentInstanceLockMu.Lock()
	retainedAgentInstanceLocks[lock] = file
	retainedAgentInstanceLockMu.Unlock()
}

func releaseRetainedAgentInstanceLock(lock *agentInstanceLock) {
	if lock == nil {
		return
	}
	retainedAgentInstanceLockMu.Lock()
	delete(retainedAgentInstanceLocks, lock)
	retainedAgentInstanceLockMu.Unlock()
}

func (l *agentInstanceLock) Path() string {
	if l == nil {
		return ""
	}
	return l.path
}

func (l *agentInstanceLock) Close() error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	file := l.file
	l.file = nil
	l.mu.Unlock()
	releaseRetainedAgentInstanceLock(l)
	if file == nil {
		return nil
	}
	unlockErr := unlockAgentInstanceFile(file)
	closeErr := file.Close()
	runtime.KeepAlive(file)
	if unlockErr != nil {
		return unlockErr
	}
	return closeErr
}
