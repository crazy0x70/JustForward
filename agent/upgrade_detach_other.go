//go:build !unix

package main

import (
	"errors"
	"os/exec"
	"syscall"
)

func configureDetachedServiceCommand(cmd *exec.Cmd) {}

func configureSupervisedProcessCommand(cmd *exec.Cmd) {}

func signalSupervisedProcessGroup(pid int, sig syscall.Signal) error {
	return errors.New("process group signaling unsupported on this platform")
}

func execReplaceProcess(binaryPath string, argv []string, envv []string) error {
	return errors.New("process replacement unsupported on this platform")
}
