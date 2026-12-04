package main

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestCompactShellFailureOutputKeepsFailureTail(t *testing.T) {
	output := []byte(strings.Repeat("service startup output ", 100) + "runtime bind failed")
	got := compactShellFailureOutput(output, errors.New("exit status 1"), false)
	if len([]rune(got)) > 240 {
		t.Fatalf("failure output is too long: %d", len([]rune(got)))
	}
	if !strings.HasSuffix(got, "runtime bind failed") {
		t.Fatalf("failure tail was lost: %q", got)
	}
}

func TestCompactShellFailureOutputFallsBackToExecutionError(t *testing.T) {
	if got := compactShellFailureOutput(nil, errors.New("exit status 1"), false); got != "exit status 1" {
		t.Fatalf("unexpected execution fallback: %q", got)
	}
	if got := compactShellFailureOutput(nil, context.DeadlineExceeded, true); got != "command timed out" {
		t.Fatalf("unexpected timeout fallback: %q", got)
	}
}
