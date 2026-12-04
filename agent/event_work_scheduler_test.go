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
