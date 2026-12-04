package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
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
	for _, seg := range strings.Split(filepath.ToSlash(trimmed), "/") {
		if seg == ".." {
			return "", fmt.Errorf("managed config path must not contain '..': %q", rawPath)
		}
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

func rejectSymlinksUpToRoot(root, target string) error {
	// Check root and any existing intermediate path components for symlinks.
	checkPath := root
	if info, err := os.Lstat(checkPath); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("managed config directory is a symlink: %q", checkPath)
		}
		if !info.IsDir() {
			return fmt.Errorf("managed config root is not a directory: %q", checkPath)
		}
	} else if !os.IsNotExist(err) {
		return err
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
	// If the root directory exists, verify EvalSymlinks stays consistent so a
	// parent directory symlink (e.g. /etc/justforward -> /tmp) cannot escape.
	if _, err := os.Stat(root); err == nil {
		resolvedRoot, err := filepath.EvalSymlinks(root)
		if err != nil {
			return fmt.Errorf("resolve managed config root %q: %w", root, err)
		}
		resolvedTarget := filepath.Join(resolvedRoot, filepath.Base(target))
		if _, err := os.Lstat(resolvedTarget); err == nil {
			if info, lerr := os.Lstat(resolvedTarget); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("managed config target is a symlink: %q", target)
			}
		}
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
	for _, raw := range specs {
		spec := remapManagedConfigSpec(raw)
		cleaned, err := validateManagedConfigPath(spec.Path)
		if err != nil {
			tx.rollbackLocked()
			return nil, err
		}
		spec.Path = cleaned
		mode, err := managedConfigFileMode(spec)
		if err != nil {
			tx.rollbackLocked()
			return nil, err
		}
		data, err := base64.StdEncoding.DecodeString(spec.ContentBase64)
		if err != nil {
			tx.rollbackLocked()
			return nil, fmt.Errorf("decode %s: %w", spec.Path, err)
		}
		if err := validateManagedConfigSpec(spec, data); err != nil {
			tx.rollbackLocked()
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(spec.Path), 0700); err != nil {
			tx.rollbackLocked()
			return nil, err
		}
		// Re-check symlink constraint after directory creation.
		if _, err := validateManagedConfigPath(spec.Path); err != nil {
			tx.rollbackLocked()
			return nil, err
		}
		staged, err := os.CreateTemp(filepath.Dir(spec.Path), ".justforward-config-*")
		if err != nil {
			tx.rollbackLocked()
			return nil, err
		}
		stagedPath := staged.Name()
		cleanup := func() { _ = os.Remove(stagedPath) }
		if _, err = staged.Write(data); err == nil {
			err = staged.Chmod(mode)
		}
		if closeErr := staged.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			cleanup()
			tx.rollbackLocked()
			return nil, err
		}
		previous, readErr := os.ReadFile(spec.Path)
		hadPrevious := readErr == nil
		previousMode := mode
		if readErr != nil && !os.IsNotExist(readErr) {
			cleanup()
			tx.rollbackLocked()
			return nil, readErr
		}
		if hadPrevious {
			info, statErr := os.Lstat(spec.Path)
			if statErr != nil {
				cleanup()
				tx.rollbackLocked()
				return nil, statErr
			}
			if info.Mode()&os.ModeSymlink != 0 {
				cleanup()
				tx.rollbackLocked()
				return nil, fmt.Errorf("managed config target became a symlink: %q", spec.Path)
			}
			previousMode = 0600
			if err := writeManagedConfigAtomic(spec.Path+".justforward-last-good", previous, previousMode); err != nil {
				cleanup()
				tx.rollbackLocked()
				return nil, err
			}
		}
		tx.backups = append(tx.backups, managedConfigBackup{spec: spec, previous: previous, hadPrevious: hadPrevious, previousMode: previousMode, generation: generation})
		if err := os.Rename(stagedPath, spec.Path); err != nil {
			cleanup()
			tx.rollbackLocked()
			return nil, err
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
	tmp, err := os.CreateTemp(filepath.Dir(path), ".justforward-restore-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err = tmp.Write(data); err == nil {
		err = tmp.Chmod(mode)
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmpPath, path)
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
		} else if service := strings.TrimSpace(backup.spec.ServiceName); service != "" {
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
