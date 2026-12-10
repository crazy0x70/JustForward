//go:build !unix

package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

const windowsErrorLockViolation = syscall.Errno(33)

func openAndLockAgentInstanceFile(path string) (*os.File, bool, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, false, err
	}
	if err := lockAgentStateFile(file); err != nil {
		_ = file.Close()
		if errors.Is(err, windowsErrorLockViolation) {
			return nil, true, fmt.Errorf("%w: %v", errAgentInstanceLocked, err)
		}
		return nil, false, err
	}
	return file, false, nil
}

func unlockAgentInstanceFile(file *os.File) error {
	if file == nil {
		return nil
	}
	return unlockAgentStateFile(file)
}
