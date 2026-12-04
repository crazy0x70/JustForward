//go:build unix

package main

import (
	"os/exec"
	"syscall"
)

func configureDetachedServiceCommand(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
}

func configureSupervisedProcessCommand(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}
}

func signalSupervisedProcessGroup(pid int, sig syscall.Signal) error {
	if pid <= 1 {
		return nil
	}
	return syscall.Kill(-pid, sig)
}

func execReplaceProcess(binaryPath string, argv []string, envv []string) error {
	return syscall.Exec(binaryPath, argv, envv)
}
