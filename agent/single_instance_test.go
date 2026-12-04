package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestSingleInstanceLockBlocksSecondInstanceAndRecordsPID(t *testing.T) {
	tmpDir := t.TempDir()
	lockPath := filepath.Join(tmpDir, "run", "agent.lock")
	fallbackPath := filepath.Join(tmpDir, "fallback", "agent.lock")

	prevCandidates := agentInstanceLockCandidates
	agentInstanceLockCandidates = func(string) []string {
		return []string{lockPath, fallbackPath}
	}
	t.Cleanup(func() {
		agentInstanceLockCandidates = prevCandidates
	})

	first, err := acquireAgentInstanceLock(filepath.Join(tmpDir, "config.json"))
	if err != nil {
		t.Fatalf("first acquireAgentInstanceLock failed: %v", err)
	}
	defer first.Close()

	if first.Path() != lockPath {
		t.Fatalf("expected primary lock path %q, got %q", lockPath, first.Path())
	}

	// Verify PID was written to lockfile and GC cannot finalize retained *os.File.
	runtime.GC()
	runtime.GC()
	rawPID, err := os.ReadFile(lockPath)
	if err != nil {
		t.Fatalf("read lockfile PID: %v", err)
	}
	wantPID := strconv.Itoa(os.Getpid())
	if strings.TrimSpace(string(rawPID)) != wantPID {
		t.Fatalf("lockfile PID = %q, want %q", strings.TrimSpace(string(rawPID)), wantPID)
	}

	// Second concurrent acquireAgentInstanceLock MUST fail immediately with active PID
	// and MUST NOT fall back to fallbackPath on lock contention!
	started := time.Now()
	second, err := acquireAgentInstanceLock(filepath.Join(tmpDir, "config.json"))
	elapsed := time.Since(started)
	if err == nil {
		_ = second.Close()
		t.Fatal("expected second concurrent acquireAgentInstanceLock to fail while first holds lock")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("expected non-blocking lock failure, took %s", elapsed)
	}
	if !errors.Is(err, errAgentInstanceLocked) && runtime.GOOS != "windows" {
		t.Fatalf("expected errAgentInstanceLocked, got: %v", err)
	}
	if !strings.Contains(err.Error(), wantPID) {
		t.Fatalf("expected contention error to report owner PID %s, got: %v", wantPID, err)
	}
	if _, statErr := os.Stat(fallbackPath); !os.IsNotExist(statErr) {
		t.Fatalf("contended primary lock must NOT fall back to secondary path %s", fallbackPath)
	}

	// Releasing first lock allows immediate re-acquisition.
	if err := first.Close(); err != nil {
		t.Fatalf("close first lock: %v", err)
	}
	third, err := acquireAgentInstanceLock(filepath.Join(tmpDir, "config.json"))
	if err != nil {
		t.Fatalf("re-acquire after Close() failed: %v", err)
	}
	_ = third.Close()
}

func TestSingleInstanceLockCloseOnExecDoesNotLeakToChildProcesses(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX /bin/sleep O_CLOEXEC test runs on Unix")
	}
	sleepBin, err := exec.LookPath("sleep")
	if err != nil {
		if _, statErr := os.Stat("/bin/sleep"); statErr == nil {
			sleepBin = "/bin/sleep"
		} else {
			t.Skip("sleep binary not found")
		}
	}

	tmpDir := t.TempDir()
	lockPath := filepath.Join(tmpDir, "agent.lock")

	prevCandidates := agentInstanceLockCandidates
	agentInstanceLockCandidates = func(string) []string {
		return []string{lockPath}
	}
	t.Cleanup(func() {
		agentInstanceLockCandidates = prevCandidates
	})

	parentLock, err := acquireAgentInstanceLock(filepath.Join(tmpDir, "config.json"))
	if err != nil {
		t.Fatalf("parent acquireAgentInstanceLock failed: %v", err)
	}

	// Spawn a real child subprocess (/bin/sleep 5) while holding agent.lock.
	child := exec.Command(sleepBin, "5")
	if err := child.Start(); err != nil {
		_ = parentLock.Close()
		t.Fatalf("start child %s: %v", sleepBin, err)
	}
	t.Cleanup(func() {
		if child.Process != nil {
			_ = child.Process.Kill()
			_, _ = child.Process.Wait()
		}
	})

	// Close/release the parent's lock while /bin/sleep 5 is still alive!
	if err := parentLock.Close(); err != nil {
		t.Fatalf("close parentLock: %v", err)
	}
	if child.ProcessState != nil && child.ProcessState.Exited() {
		t.Fatal("child sleep exited prematurely before re-acquire test")
	}

	// Because O_CLOEXEC was set BEFORE Flock, /bin/sleep 5 did NOT inherit the
	// lock fd, so a new Agent instance immediately acquires agent.lock!
	reacquired, err := acquireAgentInstanceLock(filepath.Join(tmpDir, "config.json"))
	if err != nil {
		t.Fatalf("new acquireAgentInstanceLock failed while child subprocess was running (O_CLOEXEC leak!): %v", err)
	}
	_ = reacquired.Close()
}

func TestSingleInstanceLockFallsBackWhenPrimaryDirectoryUnwritable(t *testing.T) {
	tmpDir := t.TempDir()
	blockingFile := filepath.Join(tmpDir, "not-a-directory")
	if err := os.WriteFile(blockingFile, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	unwritablePrimary := filepath.Join(blockingFile, "agent.lock")
	cfgDir := filepath.Join(tmpDir, "cfg")
	if err := os.MkdirAll(cfgDir, 0700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(cfgDir, "config.json")

	prevCandidates := agentInstanceLockCandidates
	agentInstanceLockCandidates = func(cp string) []string {
		return []string{unwritablePrimary, filepath.Join(filepath.Dir(cp), agentInstanceLockFileName)}
	}
	t.Cleanup(func() {
		agentInstanceLockCandidates = prevCandidates
	})

	lock, err := acquireAgentInstanceLock(cfgPath)
	if err != nil {
		t.Fatalf("expected fallback lock acquisition to succeed, got: %v", err)
	}
	defer lock.Close()

	wantFallback := filepath.Join(cfgDir, agentInstanceLockFileName)
	if lock.Path() != wantFallback {
		t.Fatalf("lock.Path() = %q, want %q", lock.Path(), wantFallback)
	}
}

func TestSingleInstanceLockDoesNotBlockVersionCLIFlags(t *testing.T) {
	tmpDir := t.TempDir()
	binPath := filepath.Join(tmpDir, "justforward-agent-test")
	if runtime.GOOS == "windows" {
		binPath += ".exe"
	}
	buildCmd := exec.Command("go", "build", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build test binary failed: %v\n%s", err, string(out))
	}

	cfgDir := filepath.Join(tmpDir, "cfg")
	if err := os.MkdirAll(cfgDir, 0700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(cfgDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"panelUrl":"http://127.0.0.1:1","token":"tok_test","interval":30}`), 0600); err != nil {
		t.Fatal(err)
	}

	// Hold the fallback lock in cfgDir AND verify --version / -v still succeed immediately.
	lock, _, err := acquireAgentInstanceLockAt(filepath.Join(cfgDir, agentInstanceLockFileName))
	if err != nil {
		t.Fatalf("acquireAgentInstanceLockAt: %v", err)
	}
	defer lock.Close()

	for _, flagArg := range []string{"--version", "-version", "-v"} {
		out, runErr := exec.Command(binPath, flagArg).CombinedOutput()
		if runErr != nil {
			t.Fatalf("%s failed while lock was held: %v\n%s", flagArg, runErr, string(out))
		}
		if strings.TrimSpace(string(out)) == "" {
			t.Fatalf("%s returned empty version output", flagArg)
		}
	}
}

