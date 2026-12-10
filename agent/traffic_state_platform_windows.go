//go:build windows

package main

import (
	"errors"
	"os"

	"golang.org/x/sys/windows"
)

const (
	// Lock a sentinel byte past the small PID payload so mandatory Windows byte-range
	// locks do not block another process from reading the owner PID via os.ReadFile.
	agentStateLockSentinelOffset = uint32(0x7fffffff)
	// Compile-time guard verifying single_instance_other.go's syscall.Errno(33) matches
	// windows.ERROR_LOCK_VIOLATION.
	_ = uint(windows.ERROR_LOCK_VIOLATION) - 33
	_ = 33 - uint(windows.ERROR_LOCK_VIOLATION)
)

func lockAgentStateFile(file *os.File) error {
	overlapped := &windows.Overlapped{
		Offset: agentStateLockSentinelOffset,
	}
	return windows.LockFileEx(
		windows.Handle(file.Fd()),
		windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY,
		0,
		1,
		0,
		overlapped,
	)
}

func unlockAgentStateFile(file *os.File) error {
	overlapped := &windows.Overlapped{
		Offset: agentStateLockSentinelOffset,
	}
	return windows.UnlockFileEx(windows.Handle(file.Fd()), 0, 1, 0, overlapped)
}

func lockBBRStateFile(file *os.File, write bool) error {
	mode := uint32(windows.LOCKFILE_FAIL_IMMEDIATELY)
	if write {
		mode |= windows.LOCKFILE_EXCLUSIVE_LOCK
	}
	return windows.LockFileEx(windows.Handle(file.Fd()), mode, 0, 1, 0, new(windows.Overlapped))
}

func replaceTrafficStateFile(source string, target string, stateDir string) error {
	from, err := windows.UTF16PtrFromString(source)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	if err := windows.MoveFileEx(from, to, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH); err != nil {
		return err
	}
	return syncTrafficStateDirectoryAfterMutation(stateDir)
}

func removeTrafficStateFile(path string, stateDir string) error {
	from, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	tombstone, err := windows.UTF16PtrFromString(path + ".removed")
	if err != nil {
		return err
	}
	if err := windows.MoveFileEx(from, tombstone, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH); err != nil {
		if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return ensureTrafficStateDirectoryDurable(stateDir)
		}
		return err
	}
	if err := syncTrafficStateDirectoryAfterMutation(stateDir); err != nil {
		return err
	}
	_ = os.Remove(path + ".removed")
	return nil
}

// MoveFileEx with MOVEFILE_WRITE_THROUGH provides the required metadata
// durability on Windows. Keep this hook for shared ordering checks and tests.
func syncTrafficStateDirectory(string) error {
	return nil
}
