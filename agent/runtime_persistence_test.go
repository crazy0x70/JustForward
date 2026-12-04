package main

import (
	"path/filepath"
	"testing"
)

func usePersistentRuntimeTestDirs(t *testing.T) {
	t.Helper()
	oldRuntimeDir := persistentRuntimeDir
	oldFailoverDir := persistentFailoverDir
	persistentRuntimeDir = t.TempDir()
	persistentFailoverDir = filepath.Join(persistentRuntimeDir, "failover")
	t.Cleanup(func() {
		persistentRuntimeDir = oldRuntimeDir
		persistentFailoverDir = oldFailoverDir
	})
}

func TestPersistFailoverSpecs(t *testing.T) {
	usePersistentRuntimeTestDirs(t)

	failover := failoverSpec{
		Enabled: true, ListenPort: 24001, BindAddress: "127.0.0.1", Protocol: "tcp",
		Strategy: "fallback", Targets: []failoverTarget{
			{TargetIP: "198.51.100.10", TargetPort: 443},
			{TargetIP: "198.51.100.11", TargetPort: 443},
		},
	}
	if err := persistFailoverSpec(45, 25001, failover); err != nil {
		t.Fatalf("persist failover spec: %v", err)
	}
	loadedFailovers := loadPersistedFailovers()
	if len(loadedFailovers) != 1 || loadedFailovers[0].RuleID != 45 || loadedFailovers[0].SourcePort != 25001 {
		t.Fatalf("unexpected failover snapshots: %#v", loadedFailovers)
	}
	removePersistedFailoverSpec(45, 25001)
	if loadedFailovers = loadPersistedFailovers(); len(loadedFailovers) != 0 {
		t.Fatalf("failover snapshot was not removed: %#v", loadedFailovers)
	}
}

func TestRestorePersistedFailoverSkipsRemovedSnapshot(t *testing.T) {
	usePersistentRuntimeTestDirs(t)
	failover := failoverSpec{
		Enabled: true, ListenPort: 24002, BindAddress: "127.0.0.1", Protocol: "tcp",
		Strategy: "fallback", Targets: []failoverTarget{
			{TargetIP: "198.51.100.10", TargetPort: 443},
			{TargetIP: "198.51.100.11", TargetPort: 443},
		},
	}
	if err := persistFailoverSpec(46, 25002, failover); err != nil {
		t.Fatalf("persist failover spec: %v", err)
	}
	loaded := loadPersistedFailovers()
	if len(loaded) != 1 {
		t.Fatalf("expected 1 failover snapshot, got %d", len(loaded))
	}
	removePersistedFailoverSpec(46, 25002)
	started := false
	restored, current := restorePersistedFailoverIfCurrent(loaded[0], nil, func(int, int, failoverSpec, *actionMessage) bool {
		started = true
		return true
	})
	if restored || current || started {
		t.Fatalf("stale failover snapshot should not restore: restored=%v current=%v started=%v", restored, current, started)
	}
}
