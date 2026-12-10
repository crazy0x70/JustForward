package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
)

var (
	managedRuntimeConfigDir = "/etc/justforward/runtime"
	managedRealmConfigDir   = "/etc/justforward/realm"
)

// managedConfigAllowedRoots can be overridden in unit tests only.
var managedConfigAllowedRoots = []string{
	managedRuntimeConfigDir,
	managedRealmConfigDir,
}

type managedConfigSpec struct {
	Path          string `json:"path"`
	ContentBase64 string `json:"contentBase64"`
	Format        string `json:"format,omitempty"`
	Mode          uint32 `json:"mode,omitempty"`
	ServiceName   string `json:"serviceName,omitempty"`
}

type managedConfigBackup struct {
	spec         managedConfigSpec
	previous     []byte
	hadPrevious  bool
	previousMode os.FileMode
	generation   uint64
	// Incremental runtimes restore only the listeners changed by this transaction,
	// rather than restarting every listener in the shared process on failure.
	restoreRuntime func() bool
}

type managedConfigTransaction struct {
	backups    []managedConfigBackup
	stateMu    sync.Mutex
	finished   bool
	rollbackOK bool
}

var managedConfigMutationMu sync.Mutex
var managedConfigGeneration atomic.Uint64
var managedConfigCurrentGeneration = map[string]uint64{}

// validateManagedConfigPath jails managed config writes strictly inside
// /etc/justforward/runtime/ and /etc/justforward/realm/ (no "..", no symlinks,
// no arbitrary paths).
func validateManagedConfigPath(rawPath string) (string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", fmt.Errorf("managed config path is empty")
	}
	if strings.ContainsRune(trimmed, 0) {
		return "", fmt.Errorf("managed config path contains NUL byte")
	}
	if !filepath.IsAbs(trimmed) {
		return "", fmt.Errorf("managed config path must be absolute: %q", rawPath)
	}
	if slices.Contains(strings.Split(filepath.ToSlash(trimmed), "/"), "..") {
		return "", fmt.Errorf("managed config path must not contain '..': %q", rawPath)
	}
	cleaned := filepath.Clean(trimmed)
	matchedRoot := ""
	for _, root := range managedConfigAllowedRoots {
		cleanRoot := filepath.Clean(root)
		rel, err := filepath.Rel(cleanRoot, cleaned)
		if err != nil {
			continue
		}
		if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			continue
		}
		// Disallow nested subdirectories inside jailed config dirs; files must
		// live directly inside /etc/justforward/runtime/ or /etc/justforward/realm/.
		if strings.ContainsRune(rel, os.PathSeparator) || strings.Contains(rel, "/") {
			return "", fmt.Errorf("managed config path must be a direct child of allowed directory: %q", rawPath)
		}
		matchedRoot = cleanRoot
		break
	}
	if matchedRoot == "" {
		return "", fmt.Errorf("managed config path outside allowed directories (%s, %s): %q", managedRuntimeConfigDir, managedRealmConfigDir, rawPath)
	}
	if err := rejectSymlinksUpToRoot(matchedRoot, cleaned); err != nil {
		return "", err
	}
	return cleaned, nil
}

func pathAncestors(cleanPath string) []string {
	cur := filepath.Clean(cleanPath)
	var rev []string
	for {
		rev = append(rev, cur)
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	slices.Reverse(rev)
	return rev
}

func isAllowedOSSystemSymlink(path string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	wantSuffix := ""
	switch filepath.Clean(path) {
	case "/var":
		wantSuffix = "private/var"
	case "/tmp":
		wantSuffix = "private/tmp"
	case "/etc":
		wantSuffix = "private/etc"
	default:
		return false
	}
	linkTarget, err := os.Readlink(path)
	if err != nil {
		return false
	}
	cleaned := strings.TrimPrefix(filepath.Clean(linkTarget), "/")
	return cleaned == wantSuffix
}

func rejectSymlinksUpToRoot(root, target string) error {
	// Walk from filesystem root down to the managed config root so any symlinked
	// parent directory (e.g. /etc/justforward or /etc/justforward/instances/<slot>)
	// or symlinked managed root is rejected before creating or writing configs.
	for _, dirPath := range pathAncestors(root) {
		info, err := os.Lstat(dirPath)
		if err != nil {
			if os.IsNotExist(err) {
				break
			}
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			if isAllowedOSSystemSymlink(dirPath) {
				resolvedInfo, statErr := os.Stat(dirPath)
				if statErr != nil {
					return statErr
				}
				if !resolvedInfo.IsDir() {
					return fmt.Errorf("managed config root is not a directory: %q", dirPath)
				}
				continue
			}
			return fmt.Errorf("managed config directory is a symlink: %q", dirPath)
		}
		if !info.IsDir() {
			return fmt.Errorf("managed config root is not a directory: %q", dirPath)
		}
	}
	if info, err := os.Lstat(target); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("managed config target is a symlink: %q", target)
		}
		if info.IsDir() {
			return fmt.Errorf("managed config target is a directory: %q", target)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	return nil
}

func managedConfigMatchesDesired(spec managedConfigSpec) bool {
	spec = remapManagedConfigSpec(spec)
	cleaned, err := validateManagedConfigPath(spec.Path)
	if err != nil {
		return false
	}
	desired, err := base64.StdEncoding.DecodeString(spec.ContentBase64)
	if err != nil || len(desired) == 0 {
		return false
	}
	actual, err := os.ReadFile(cleaned)
	return err == nil && bytes.Equal(actual, desired)
}

func validateManagedConfigSpec(spec managedConfigSpec, data []byte) error {
	if len(data) == 0 {
		return fmt.Errorf("%s is empty", spec.Path)
	}
	switch strings.ToLower(strings.TrimSpace(spec.Format)) {
	case "", "text", "toml":
	case "json":
		var decoded any
		if err := json.Unmarshal(data, &decoded); err != nil {
			return fmt.Errorf("%s contains invalid JSON: %w", spec.Path, err)
		}
	default:
		return fmt.Errorf("%s uses unsupported format %q", spec.Path, spec.Format)
	}
	return nil
}

// managedConfigFileMode enforces strict non-executable 0600 permissions for all
// managed configuration files.
func managedConfigFileMode(spec managedConfigSpec) (os.FileMode, error) {
	if spec.Mode != 0 && (spec.Mode > 0777 || spec.Mode&0111 != 0) {
		return 0, fmt.Errorf("%s uses invalid or executable file mode %#o", spec.Path, spec.Mode)
	}
	return 0600, nil
}

func applyManagedConfigs(specs []managedConfigSpec) (*managedConfigTransaction, error) {
	managedConfigMutationMu.Lock()
	defer managedConfigMutationMu.Unlock()

	tx := &managedConfigTransaction{backups: make([]managedConfigBackup, 0, len(specs))}
	generation := managedConfigGeneration.Add(1)
	fail := func(stagedPath string, err error) (*managedConfigTransaction, error) {
		if stagedPath != "" {
			_ = os.Remove(stagedPath)
		}
		tx.rollbackLocked()
		return nil, err
	}
	for _, raw := range specs {
		spec := remapManagedConfigSpec(raw)
		cleaned, err := validateManagedConfigPath(spec.Path)
		if err != nil {
			return fail("", err)
		}
		spec.Path = cleaned
		mode, err := managedConfigFileMode(spec)
		if err != nil {
			return fail("", err)
		}
		data, err := base64.StdEncoding.DecodeString(spec.ContentBase64)
		if err != nil {
			return fail("", fmt.Errorf("decode %s: %w", spec.Path, err))
		}
		if err := validateManagedConfigSpec(spec, data); err != nil {
			return fail("", err)
		}
		if err := os.MkdirAll(filepath.Dir(spec.Path), 0700); err != nil {
			return fail("", err)
		}
		if _, err := validateManagedConfigPath(spec.Path); err != nil {
			return fail("", err)
		}
		stagedPath, err := writeTempFile(filepath.Dir(spec.Path), ".justforward-config-*", data, 0700, mode, false)
		if err != nil {
			return fail("", err)
		}
		previous, readErr := os.ReadFile(spec.Path)
		hadPrevious := readErr == nil
		previousMode := mode
		if readErr != nil && !os.IsNotExist(readErr) {
			return fail(stagedPath, readErr)
		}
		if hadPrevious {
			info, statErr := os.Lstat(spec.Path)
			if statErr != nil {
				return fail(stagedPath, statErr)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return fail(stagedPath, fmt.Errorf("managed config target became a symlink: %q", spec.Path))
			}
			previousMode = 0600
			if err := writeManagedConfigAtomic(spec.Path+".justforward-last-good", previous, previousMode); err != nil {
				return fail(stagedPath, err)
			}
		}
		tx.backups = append(tx.backups, managedConfigBackup{spec: spec, previous: previous, hadPrevious: hadPrevious, previousMode: previousMode, generation: generation})
		if err := os.Rename(stagedPath, spec.Path); err != nil {
			return fail(stagedPath, err)
		}
		managedConfigCurrentGeneration[spec.Path] = generation
	}
	return tx, nil
}

func writeManagedConfigAtomic(path string, data []byte, mode os.FileMode) error {
	mode = mode.Perm() &^ 0111
	if mode == 0 {
		mode = 0600
	}
	return writeTempFileAtomic(path, ".justforward-restore-*", data, 0700, mode, false)
}

func (tx *managedConfigTransaction) rollback() bool {
	if tx == nil {
		return true
	}
	managedConfigMutationMu.Lock()
	defer managedConfigMutationMu.Unlock()
	return tx.rollbackLocked()
}

func (tx *managedConfigTransaction) rollbackLocked() bool {
	if tx == nil {
		return true
	}
	tx.stateMu.Lock()
	defer tx.stateMu.Unlock()
	if tx.finished {
		return tx.rollbackOK
	}
	ok := true
	services := map[string]bool{}
	for index := len(tx.backups) - 1; index >= 0; index-- {
		backup := tx.backups[index]
		if managedConfigCurrentGeneration[backup.spec.Path] != backup.generation {
			logf("managed config rollback skipped stale generation path=%s generation=%d current=%d", backup.spec.Path, backup.generation, managedConfigCurrentGeneration[backup.spec.Path])
			continue
		}
		var err error
		if backup.hadPrevious {
			err = writeManagedConfigAtomic(backup.spec.Path, backup.previous, 0600)
		} else {
			err = os.Remove(backup.spec.Path)
			if os.IsNotExist(err) {
				err = nil
			}
		}
		if err != nil {
			ok = false
			logf("managed config restore failed path=%s error=%v", backup.spec.Path, err)
			continue
		}
		delete(managedConfigCurrentGeneration, backup.spec.Path)
		_ = os.Remove(backup.spec.Path + ".sha256")
		if backup.restoreRuntime != nil {
			ok = backup.restoreRuntime() && ok
		} else if service := normalizedGostManagedServiceName(backup.spec.ServiceName, backup.spec.Path); service != "" {
			services[service] = services[service] || backup.hadPrevious
		}
	}
	for service, restore := range services {
		if restore {
			restartManagedService(service)
		} else {
			cleanupManagedService(service)
		}
	}
	tx.finished = true
	tx.rollbackOK = ok
	return ok
}

func (tx *managedConfigTransaction) setRuntimeRestore(path string, restore func() bool) {
	if tx == nil {
		return
	}
	tx.stateMu.Lock()
	defer tx.stateMu.Unlock()
	for i := range tx.backups {
		if tx.backups[i].spec.Path == path {
			tx.backups[i].restoreRuntime = restore
			return
		}
	}
}

func (tx *managedConfigTransaction) commit() {
	if tx == nil {
		return
	}
	managedConfigMutationMu.Lock()
	defer managedConfigMutationMu.Unlock()
	tx.stateMu.Lock()
	defer tx.stateMu.Unlock()
	if tx.finished {
		return
	}
	for _, backup := range tx.backups {
		if managedConfigCurrentGeneration[backup.spec.Path] == backup.generation {
			delete(managedConfigCurrentGeneration, backup.spec.Path)
		}
	}
	tx.finished = true
	tx.rollbackOK = true
}
