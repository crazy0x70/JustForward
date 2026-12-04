//go:build !unix

package main

import (
	"os"
)

func openAndLockAgentInstanceFile(path string) (*os.File, bool, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, false, err
	}
	if err := lockAgentStateFile(file); err != nil {
		_ = file.Close()
		return nil, true, err
	}
	return file, false, nil
}

func unlockAgentInstanceFile(file *os.File) error {
	if file == nil {
		return nil
	}
	return unlockAgentStateFile(file)
}
