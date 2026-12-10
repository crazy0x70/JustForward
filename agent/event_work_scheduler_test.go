package main

import (
	"testing"
	"time"
)

func TestDesiredStatePushSchedulerCoalescesToLatestPendingSnapshot(t *testing.T) {
	processed := make(chan string, 3)
	releaseFirst := make(chan struct{})
	scheduler := newDesiredStatePushScheduler(func(_ Config, push agentDesiredStatePush) {
		marker := push.StateSignatures["marker"]
		processed <- marker
		if marker == "first" {
			<-releaseFirst
		}
	})

	scheduler.schedule(Config{}, agentDesiredStatePush{StateSignatures: map[string]string{"marker": "first"}})
	select {
	case marker := <-processed:
		if marker != "first" {
			t.Fatalf("first processed marker = %q", marker)
		}
	case <-time.After(time.Second):
		t.Fatal("first desired-state push did not start")
	}
	scheduler.schedule(Config{}, agentDesiredStatePush{StateSignatures: map[string]string{"marker": "superseded"}})
	scheduler.schedule(Config{}, agentDesiredStatePush{StateSignatures: map[string]string{"marker": "latest"}})
	close(releaseFirst)

	select {
	case marker := <-processed:
		if marker != "latest" {
			t.Fatalf("pending processed marker = %q, want latest", marker)
		}
	case <-time.After(time.Second):
		t.Fatal("latest desired-state push was not processed")
	}
	select {
	case marker := <-processed:
		t.Fatalf("superseded desired-state push was unexpectedly processed: %q", marker)
	case <-time.After(30 * time.Millisecond):
	}
}

func TestDesiredStatePushSchedulerReleasesLockBeforePostProcessLogging(t *testing.T) {
	entered := make(chan struct{})
	scheduler := newDesiredStatePushScheduler(func(_ Config, _ agentDesiredStatePush) {
		// Hold agentReportLogMu before returning so run()'s post-process
		// shouldLogAgentReport blocks until we release it.
		agentReportLogMu.Lock()
		close(entered)
	})
	unlocked := false
	defer func() {
		if !unlocked {
			agentReportLogMu.Unlock()
		}
	}()

	scheduler.schedule(Config{}, agentDesiredStatePush{StateSignatures: map[string]string{"marker": "one"}})
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("first job did not run")
	}

	// Grab idleCh once the job is in flight; finishLocked closes idleCh before
	// run() unlocks scheduler.mu and enters shouldLogAgentReport.
	scheduler.mu.Lock()
	idleCh := scheduler.idleCh
	scheduler.mu.Unlock()
	if idleCh != nil {
		select {
		case <-idleCh:
		case <-time.After(time.Second):
			t.Fatal("scheduler did not finish job")
		}
	}

	// Now run() is blocked on agentReportLogMu inside shouldLogAgentReport.
	// If scheduler.mu were still held across logging, acquiring it here would deadlock.
	acquired := make(chan struct{})
	go func() {
		scheduler.mu.Lock()
		scheduler.mu.Unlock()
		close(acquired)
	}()
	select {
	case <-acquired:
	case <-time.After(time.Second):
		t.Fatal("scheduler.mu remained held across post-process logging")
	}

	agentReportLogMu.Unlock()
	unlocked = true

	if !scheduler.stopAndWait(time.Second) {
		t.Fatal("scheduler did not stop cleanly")
	}
}
