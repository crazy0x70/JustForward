package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
)

func withTempManagedConfigRoots(t *testing.T) (string, string) {
	t.Helper()
	base := t.TempDir()
	runtimeDir := filepath.Join(base, "runtime")
	realmDir := filepath.Join(base, "realm")
	if err := os.MkdirAll(runtimeDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(realmDir, 0700); err != nil {
		t.Fatal(err)
	}
	prev := managedConfigAllowedRoots
	managedConfigAllowedRoots = []string{runtimeDir, realmDir}
	t.Cleanup(func() { managedConfigAllowedRoots = prev })
	return runtimeDir, realmDir
}

func TestManagedConfigJailRejectsEscapeAndSymlinks(t *testing.T) {
	runtimeDir, _ := withTempManagedConfigRoots(t)
	outside := filepath.Join(t.TempDir(), "evil.conf")
	symlinkTarget := filepath.Join(runtimeDir, "link.json")
	if err := os.Symlink(outside, symlinkTarget); err != nil {
		t.Fatal(err)
	}

	b64 := base64.StdEncoding.EncodeToString([]byte(`{"ok":true}`))
	badSpecs := []managedConfigSpec{
		{Path: "/etc/cron.d/pwn", ContentBase64: b64},
		{Path: "/etc/systemd/system/evil.service", ContentBase64: b64},
		{Path: filepath.Join(runtimeDir, "..", "escape.json"), ContentBase64: b64},
		{Path: filepath.Join(runtimeDir, "sub", "nested.json"), ContentBase64: b64},
		{Path: symlinkTarget, ContentBase64: b64},
		{Path: filepath.Join(runtimeDir, "exec.json"), ContentBase64: b64, Mode: 0755},
	}
	for _, spec := range badSpecs {
		if _, err := applyManagedConfigs([]managedConfigSpec{spec}); err == nil {
			t.Fatalf("expected managed config jail to reject %+v", spec)
		}
	}
}

func TestManagedConfigTransactionEnforces0600AndRollsBack(t *testing.T) {
	runtimeDir, _ := withTempManagedConfigRoots(t)
	target := filepath.Join(runtimeDir, "gost.json")
	if err := os.WriteFile(target, []byte(`{"v":1}`), 0600); err != nil {
		t.Fatal(err)
	}

	tx, err := applyManagedConfigs([]managedConfigSpec{{
		Path:          target,
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(`{"v":2}`)),
		Format:        "json",
	}})
	if err != nil {
		t.Fatalf("applyManagedConfigs failed: %v", err)
	}
	info, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("expected mode 0600, got %#o", info.Mode().Perm())
	}
	if !tx.rollback() {
		t.Fatal("rollback returned false")
	}
	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != `{"v":1}` {
		t.Fatalf("expected rollback to restore original content, got %q", string(got))
	}
}
