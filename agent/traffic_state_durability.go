package main

import (
	"sync"
	"sync/atomic"
)

var (
	trafficStateDurabilityMu         sync.Mutex
	trafficStateDirectoryDirty       atomic.Bool
	trafficStateDirectoryMutationSeq uint64
	trafficStateDirectorySync        = syncTrafficStateDirectory
)

func syncTrafficStateDirectoryAfterMutation(stateDir string) error {
	trafficStateDurabilityMu.Lock()
	trafficStateDirectoryMutationSeq++
	seq := trafficStateDirectoryMutationSeq
	trafficStateDirectoryDirty.Store(true)
	trafficStateDurabilityMu.Unlock()

	if err := trafficStateDirectorySync(stateDir); err != nil {
		return err
	}

	trafficStateDurabilityMu.Lock()
	if trafficStateDirectoryMutationSeq == seq {
		trafficStateDirectoryDirty.Store(false)
	}
	trafficStateDurabilityMu.Unlock()
	return nil
}

func ensureTrafficStateDirectoryDurable(stateDir string) error {
	trafficStateDurabilityMu.Lock()
	if !trafficStateDirectoryDirty.Load() {
		trafficStateDurabilityMu.Unlock()
		return nil
	}
	seq := trafficStateDirectoryMutationSeq
	trafficStateDurabilityMu.Unlock()

	if err := trafficStateDirectorySync(stateDir); err != nil {
		return err
	}

	trafficStateDurabilityMu.Lock()
	if trafficStateDirectoryMutationSeq == seq {
		trafficStateDirectoryDirty.Store(false)
	}
	trafficStateDurabilityMu.Unlock()
	return nil
}
