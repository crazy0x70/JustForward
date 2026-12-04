//go:build unix

package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

func openAndLockAgentInstanceFile(path string) (*os.File, bool, error) {
	const maxUnlinkRetries = 16
	for attempt := 0; attempt < maxUnlinkRetries; attempt++ {
		var fd int
		var err error
		for {
			fd, err = syscall.Open(path, syscall.O_CREAT|syscall.O_RDWR|syscall.O_CLOEXEC, 0600)
			if !errors.Is(err, syscall.EINTR) {
				break
			}
		}
		if err != nil {
			return nil, false, err
		}
		// Enforce FD_CLOEXEC explicitly before acquiring Flock so spawned child
		// runtimes (justforward-runtime, realm, socat) can never inherit fd.
		syscall.CloseOnExec(fd)

		for {
			err = syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB)
			if !errors.Is(err, syscall.EINTR) {
				break
			}
		}
		if err != nil {
			_ = syscall.Close(fd)
			if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
				return nil, true, fmt.Errorf("%w: %v", errAgentInstanceLocked, err)
			}
			return nil, false, err
		}

		// Verify the locked fd still corresponds to the inode at path so a
		// concurrent unlink/recreate cannot leave two processes holding locks on
		// different inodes.
		var fdStat, pathStat syscall.Stat_t
		if fstatErr := syscall.Fstat(fd, &fdStat); fstatErr == nil {
			statErr := syscall.Stat(path, &pathStat)
			if statErr != nil || fdStat.Dev != pathStat.Dev || fdStat.Ino != pathStat.Ino {
				_ = syscall.Flock(fd, syscall.LOCK_UN)
				_ = syscall.Close(fd)
				continue
			}
		}

		file := os.NewFile(uintptr(fd), path)
		if file == nil {
			_ = syscall.Flock(fd, syscall.LOCK_UN)
			_ = syscall.Close(fd)
			return nil, false, errors.New("failed to wrap locked file descriptor")
		}
		return file, false, nil
	}
	return nil, false, fmt.Errorf("agent instance lock file %s was repeatedly replaced", path)
}

func unlockAgentInstanceFile(file *os.File) error {
	if file == nil {
		return nil
	}
	return syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
}
