//go:build !windows

package main

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

func flockWithEINTR(fd int, how int) error {
	for {
		err := unix.Flock(fd, how)
		if !errors.Is(err, unix.EINTR) {
			return err
		}
	}
}

func lockAgentStateFile(file *os.File) error {
	return flockWithEINTR(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB)
}

func lockBBRStateFile(file *os.File, write bool) error {
	mode := unix.LOCK_SH
	if write {
		mode = unix.LOCK_EX
	}
	return flockWithEINTR(int(file.Fd()), mode|unix.LOCK_NB)
}

func unlockAgentStateFile(file *os.File) error {
	return flockWithEINTR(int(file.Fd()), unix.LOCK_UN)
}

func replaceTrafficStateFile(source string, target string, stateDir string) error {
	if err := os.Rename(source, target); err != nil {
		return err
	}
	return syncTrafficStateDirectoryAfterMutation(stateDir)
}

func removeTrafficStateFile(path string, stateDir string) error {
	if err := os.Remove(path); err != nil {
		if os.IsNotExist(err) {
			return ensureTrafficStateDirectoryDurable(stateDir)
		}
		return err
	}
	return syncTrafficStateDirectoryAfterMutation(stateDir)
}

func syncTrafficStateDirectory(stateDir string) error {
	directory, err := os.Open(stateDir)
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}
