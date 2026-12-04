package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	persistentStateFileVersion = 1
)

var (
	persistentRuntimeDir  = "/var/lib/justforward-agent"
	persistentFailoverDir = persistentRuntimeDir + "/failover"
	persistentRuntimeMu   sync.Mutex
)

// writePersistentJSON keeps a last-known-good runtime snapshot available even
// if the Agent is replaced while a write is in progress.
func writePersistentJSON(path string, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	directory := filepath.Dir(path)
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(directory, ".justforward-runtime-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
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
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	return os.Chmod(path, 0600)
}

func readPersistentJSONFiles(directory, prefix, suffix string, decode func([]byte) error) error {
	entries, err := os.ReadDir(directory)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasPrefix(entry.Name(), prefix) || !strings.HasSuffix(entry.Name(), suffix) {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(directory, entry.Name()))
		if err != nil {
			logf("persistent runtime snapshot read failed path=%s: %v", filepath.Join(directory, entry.Name()), err)
			continue
		}
		if err := decode(raw); err != nil {
			logf("persistent runtime snapshot decode failed path=%s: %v", filepath.Join(directory, entry.Name()), err)
		}
	}
	return nil
}

type persistedFailover struct {
	Version    int          `json:"version"`
	RuleID     int          `json:"ruleId"`
	SourcePort int          `json:"sourcePort"`
	Spec       failoverSpec `json:"spec"`
}

func persistentFailoverPath(ruleID int, sourcePort int) string {
	return filepath.Join(persistentFailoverDir, fmt.Sprintf("failover-%d-%d.json", ruleID, sourcePort))
}

func persistFailoverSpec(ruleID int, sourcePort int, spec failoverSpec) error {
	if ruleID <= 0 || sourcePort <= 0 {
		return fmt.Errorf("invalid failover persistence identity rule=%d port=%d", ruleID, sourcePort)
	}
	spec = normalizeFailoverSpec(spec)
	persistentRuntimeMu.Lock()
	defer persistentRuntimeMu.Unlock()
	return writePersistentJSON(persistentFailoverPath(ruleID, sourcePort), persistedFailover{
		Version: persistentStateFileVersion, RuleID: ruleID, SourcePort: sourcePort, Spec: spec,
	})
}

func removePersistedFailoverSpec(ruleID int, sourcePort int) {
	if ruleID <= 0 || sourcePort <= 0 {
		return
	}
	persistentRuntimeMu.Lock()
	defer persistentRuntimeMu.Unlock()
	_ = os.Remove(persistentFailoverPath(ruleID, sourcePort))
}

func loadPersistedFailovers() []persistedFailover {
	persistentRuntimeMu.Lock()
	defer persistentRuntimeMu.Unlock()
	return loadPersistedFailoversLocked()
}

func loadPersistedFailoversLocked() []persistedFailover {
	result := []persistedFailover{}
	_ = readPersistentJSONFiles(persistentFailoverDir, "failover-", ".json", func(raw []byte) error {
		var stored persistedFailover
		if err := json.Unmarshal(raw, &stored); err != nil {
			return err
		}
		stored.Spec = normalizeFailoverSpec(stored.Spec)
		if stored.RuleID <= 0 || stored.SourcePort <= 0 || !stored.Spec.Enabled || stored.Spec.ListenPort <= 0 || len(stored.Spec.Targets) < 2 {
			return fmt.Errorf("invalid failover snapshot")
		}
		result = append(result, stored)
		return nil
	})
	sort.Slice(result, func(i, j int) bool {
		if result[i].RuleID != result[j].RuleID {
			return result[i].RuleID < result[j].RuleID
		}
		return result[i].SourcePort < result[j].SourcePort
	})
	return result
}

func persistedFailoverSpecCurrent(candidate persistedFailover) bool {
	candidate.Spec = normalizeFailoverSpec(candidate.Spec)
	wantedSignature := failoverSignature(candidate.Spec)
	for _, current := range loadPersistedFailovers() {
		if current.RuleID == candidate.RuleID && current.SourcePort == candidate.SourcePort && failoverSignature(current.Spec) == wantedSignature {
			return true
		}
	}
	return false
}

type persistedFailoverRestoreStarter func(int, int, failoverSpec, *actionMessage) bool

func restorePersistedFailoverIfCurrent(candidate persistedFailover, message *actionMessage, start persistedFailoverRestoreStarter) (restored bool, current bool) {
	failoverControlMu.Lock()
	defer failoverControlMu.Unlock()
	if !persistedFailoverSpecCurrent(candidate) {
		return false, false
	}
	if start == nil {
		start = startFailoverProxyLocked
	}
	return start(candidate.RuleID, candidate.SourcePort, candidate.Spec, message), true
}

func restorePersistedJustForwardRuntimes(cfg Config) {
	if agentShuttingDown.Load() || agentSuperseded.Load() {
		return
	}
	startedAt := time.Now()
	restoredFailover := 0
	failoverSpecs := loadPersistedFailovers()
	for _, stored := range failoverSpecs {
		if agentShuttingDown.Load() || agentSuperseded.Load() {
			return
		}
		ok, current := restorePersistedFailoverIfCurrent(stored, nil, nil)
		if !current {
			logf("local failover restore skipped stale snapshot rule=%d source=%d", stored.RuleID, stored.SourcePort)
			continue
		}
		if ok {
			restoredFailover++
		}
	}
	logf(
		"local runtime restore complete failover=%d/%d duration=%s",
		restoredFailover,
		len(failoverSpecs),
		time.Since(startedAt).Round(time.Millisecond),
	)
}
