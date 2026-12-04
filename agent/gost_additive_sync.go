package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var gostAPIDir = "/run/justforward-agent/gost-api"

var gostObjectNamePattern = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,128}$`)

type gostAPIClient struct {
	client  *http.Client
	baseURL string
}

type gostAPIError struct{ status, code int }

// readLiveConfig waits briefly through the startup window while GOST binds its
// private Unix-domain API socket.
func (api gostAPIClient) readLiveConfig(ctx context.Context) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	for {
		data, err := api.request(ctx, http.MethodGet, "", nil)
		if err == nil || !(errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED)) {
			return data, err
		}
		timer := time.NewTimer(50 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, err
		case <-timer.C:
		}
	}
}

func (e *gostAPIError) Error() string {
	return fmt.Sprintf("GOST API HTTP=%d code=%d", e.status, e.code)
}

// The response body can contain credentials/target addresses in upstream
// parser errors. Never include it in logs or status messages.
func (api gostAPIClient) request(ctx context.Context, method, path string, object any) ([]byte, error) {
	var body io.Reader
	if object != nil {
		data, err := json.Marshal(object)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, api.baseURL+"/config"+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := api.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("GOST local API unavailable: %w", err)
	}
	defer resp.Body.Close()
	const responseLimit = 16 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, responseLimit+1))
	if err != nil {
		return nil, err
	}
	if len(data) > responseLimit {
		return nil, fmt.Errorf("GOST API response exceeds limit")
	}
	var envelope struct {
		Code int `json:"code"`
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_ = json.Unmarshal(data, &envelope)
		return nil, &gostAPIError{resp.StatusCode, envelope.Code}
	}
	if method != http.MethodGet {
		if err := json.Unmarshal(data, &envelope); err != nil {
			return nil, fmt.Errorf("invalid GOST API acknowledgement")
		}
		if envelope.Code != 0 {
			return nil, &gostAPIError{resp.StatusCode, envelope.Code}
		}
	}
	return data, nil
}

func localGostAPI(socket string) (gostAPIClient, func()) {
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "unix", socket)
		},
	}
	return gostAPIClient{&http.Client{Transport: transport, Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, "http://localhost"}, transport.CloseIdleConnections
}

type gostAddition struct {
	collection, name string
	object           map[string]any
}

type gostUpdate struct {
	collection, name string
	previous         map[string]any
	desired          map[string]any
}

type gostDeltaPlan struct {
	removals  []gostAddition
	updates   []gostUpdate
	additions []gostAddition
}

func (p gostDeltaPlan) empty() bool {
	return len(p.removals) == 0 && len(p.updates) == 0 && len(p.additions) == 0
}

// GOST serializes omitted optional fields as empty/default values and adds a
// live service status. Those must not turn an unchanged listener into an edit.
func normalizedGostValue(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := map[string]any{}
		for key, item := range v {
			// Metadata is an untyped map: explicit false/zero can be meaningful
			// and must not be treated like omitted Go struct defaults.
			if key == "metadata" {
				if metadata, ok := item.(map[string]any); ok && len(metadata) > 0 {
					normalized := make(map[string]any, len(metadata))
					collision := false
					for name, value := range metadata {
						lower := strings.ToLower(name)
						if previous, exists := normalized[lower]; exists && !reflect.DeepEqual(previous, value) {
							collision = true
						}
						normalized[lower] = value
					}
					if collision {
						out[key] = metadata // Ambiguous config must not appear equal.
					} else {
						out[key] = normalized
					}
				} else if item != nil && !ok {
					out[key] = item
				}
				continue
			}
			// GOST loads duration strings from JSON through Viper, but its API
			// returns Go time.Duration as nanoseconds. Compare those semantically.
			switch key {
			case "failTimeout", "timeout", "reload", "ttl", "validity":
				if text, ok := item.(string); ok {
					if duration, err := time.ParseDuration(text); err == nil {
						item = float64(duration)
					}
				}
				if number, ok := item.(float64); ok && number == 0 {
					continue
				}
			case "maxFails":
				if number, ok := item.(float64); ok && number == 0 {
					continue
				}
			}
			if normalized := normalizedGostValue(item); normalized != nil {
				out[key] = normalized
			}
		}
		if len(out) == 0 {
			return nil
		}
		return out
	case []any:
		if len(v) == 0 {
			return nil
		}
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = normalizedGostValue(item)
		}
		return out
	case nil:
		return nil
	case string:
		if v == "" {
			return nil
		}
	}
	return value
}

func gostObjects(config map[string]any, collection string) (map[string]map[string]any, error) {
	result := map[string]map[string]any{}
	if config[collection] == nil {
		return result, nil
	}
	items, ok := config[collection].([]any)
	if !ok {
		return nil, fmt.Errorf("invalid GOST %s list", collection)
	}
	for _, item := range items {
		object, ok := item.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("invalid GOST %s object", collection)
		}
		name, _ := object["name"].(string)
		if !gostObjectNamePattern.MatchString(name) || result[name] != nil {
			return nil, fmt.Errorf("invalid or duplicate GOST %s name", collection)
		}
		// Do not mutate either input snapshot.
		copy := map[string]any{}
		for key, value := range object {
			if collection != "services" || key != "status" {
				copy[key] = value
			}
		}
		if collection == "services" {
			if forwarder, ok := copy["forwarder"].(map[string]any); ok {
				f := map[string]any{}
				for key, value := range forwarder {
					f[key] = value
				}
				if nodes, ok := forwarder["nodes"].([]any); ok {
					filtered := make([]any, len(nodes))
					for i, raw := range nodes {
						node, ok := raw.(map[string]any)
						if !ok {
							filtered[i] = raw
							continue
						}
						n := map[string]any{}
						for key, value := range node {
							if key == "connector" || key == "dialer" {
								if hint, ok := value.(map[string]any); ok && len(hint) == 1 && (hint["type"] == "tcp" || hint["type"] == "udp") {
									continue
								}
							}
							n[key] = value
						}
						filtered[i] = n
					}
					f["nodes"] = filtered
				}
				copy["forwarder"] = f
			}
		}
		result[name] = copy
	}
	return result, nil
}

func checkGostGlobalSyncEligible(live, desired map[string]any) string {
	if services, ok := live["services"].([]any); ok {
		for _, item := range services {
			service, _ := item.(map[string]any)
			status, _ := service["status"].(map[string]any)
			if state, _ := status["state"].(string); state == "closed" || state == "failed" {
				return "unhealthy-listener"
			}
		}
	}
	for key, value := range live {
		if key == "services" || key == "chains" || key == "limiters" || key == "api" {
			continue
		}
		if !reflect.DeepEqual(normalizedGostValue(value), normalizedGostValue(desired[key])) {
			return "global-config-changed"
		}
	}
	for key, value := range desired {
		if key == "services" || key == "chains" || key == "limiters" || key == "api" {
			continue
		}
		if !reflect.DeepEqual(normalizedGostValue(value), normalizedGostValue(live[key])) {
			return "global-config-changed"
		}
	}
	return ""
}

// planGostDelta plans full in-place incremental updates over GOST's Unix-socket
// API: DELETE removals (services -> chains -> limiters), PUT updates
// (limiters -> chains -> services), and POST additions (limiters -> chains -> services).
func planGostDelta(live, desired map[string]any) (gostDeltaPlan, string, error) {
	if reason := checkGostGlobalSyncEligible(live, desired); reason != "" {
		return gostDeltaPlan{}, reason, nil
	}
	var plan gostDeltaPlan

	// Removals must run services -> chains -> limiters so removed services drop
	// references before chains or limiters are deleted.
	for _, collection := range []string{"services", "chains", "limiters"} {
		old, err := gostObjects(live, collection)
		if err != nil {
			return gostDeltaPlan{}, "", err
		}
		next, err := gostObjects(desired, collection)
		if err != nil {
			return gostDeltaPlan{}, "", err
		}
		var names []string
		for name := range old {
			if next[name] == nil {
				names = append(names, name)
			}
		}
		sort.Strings(names)
		for _, name := range names {
			plan.removals = append(plan.removals, gostAddition{collection, name, old[name]})
		}
	}

	// Updates and additions run limiters -> chains -> services so dependent
	// services always reference up-to-date chains/limiters.
	for _, collection := range []string{"limiters", "chains", "services"} {
		old, err := gostObjects(live, collection)
		if err != nil {
			return gostDeltaPlan{}, "", err
		}
		next, err := gostObjects(desired, collection)
		if err != nil {
			return gostDeltaPlan{}, "", err
		}
		var updateNames, addNames []string
		for name, obj := range next {
			prev, exists := old[name]
			if !exists {
				addNames = append(addNames, name)
				continue
			}
			if !reflect.DeepEqual(normalizedGostValue(prev), normalizedGostValue(obj)) {
				updateNames = append(updateNames, name)
			}
		}
		sort.Strings(updateNames)
		sort.Strings(addNames)
		for _, name := range updateNames {
			plan.updates = append(plan.updates, gostUpdate{
				collection: collection,
				name:       name,
				previous:   old[name],
				desired:    next[name],
			})
		}
		for _, name := range addNames {
			plan.additions = append(plan.additions, gostAddition{collection, name, next[name]})
		}
	}

	return plan, "", nil
}

// planGostAdditions checks purely additive plans (kept for strict-additive tests).
func planGostAdditions(live, desired map[string]any) ([]gostAddition, string, error) {
	if reason := checkGostGlobalSyncEligible(live, desired); reason != "" {
		return nil, reason, nil
	}
	var additions []gostAddition
	for _, collection := range []string{"limiters", "chains", "services"} {
		old, err := gostObjects(live, collection)
		if err != nil {
			return nil, "", err
		}
		next, err := gostObjects(desired, collection)
		if err != nil {
			return nil, "", err
		}
		for name, object := range old {
			if next[name] == nil {
				return nil, collection + "-removed", nil
			}
			if !reflect.DeepEqual(normalizedGostValue(object), normalizedGostValue(next[name])) {
				return nil, collection + "-changed", nil
			}
		}
		names := make([]string, 0)
		for name := range next {
			if old[name] == nil {
				names = append(names, name)
			}
		}
		sort.Strings(names)
		for _, name := range names {
			additions = append(additions, gostAddition{collection, name, next[name]})
		}
	}
	return additions, "", nil
}

func planGostProbeReplacements(live, desired map[string]any) (map[string]any, []gostAddition) {
	next, err := gostObjects(desired, "services")
	if err != nil {
		return live, nil
	}
	filtered := make([]any, 0)
	var probes []gostAddition
	services, _ := live["services"].([]any)
	for _, raw := range services {
		old, _ := raw.(map[string]any)
		name, _ := old["name"].(string)
		parts := strings.Split(strings.TrimPrefix(name, "jf-tunnel-probe-"), "-")
		id := parts[0]
		_, idErr := strconv.Atoi(id)
		handler, _ := old["handler"].(map[string]any)
		forwarder, _ := old["forwarder"].(map[string]any)
		nodes, _ := forwarder["nodes"].([]any)
		probeTarget := false
		if len(nodes) == 1 {
			node, _ := nodes[0].(map[string]any)
			probeTarget = node["addr"] == "127.0.0.1:9"
		}
		replace := false
		if strings.HasPrefix(name, "jf-tunnel-probe-") && idErr == nil && id != "0" && handler["type"] == "tcp" && probeTarget && next[name] == nil {
			for newName, service := range next {
				if strings.HasPrefix(newName, "jf-tunnel-exit-"+id+"-") && service["addr"] == old["addr"] {
					replace = true
					break
				}
			}
		}
		if replace {
			copy := make(map[string]any, len(old))
			for key, value := range old {
				if key != "status" {
					copy[key] = value
				}
			}
			probes = append(probes, gostAddition{"services", name, copy})
		} else {
			filtered = append(filtered, raw)
		}
	}
	copy := make(map[string]any, len(live))
	for key, value := range live {
		copy[key] = value
	}
	copy["services"] = filtered
	return copy, probes
}

func applyGostDelta(ctx context.Context, api gostAPIClient, plan gostDeltaPlan, setRestore func(func() bool)) error {
	var removed []gostAddition
	var updated []gostUpdate
	var added []gostAddition

	restoreFn := func() bool {
		defer api.client.CloseIdleConnections()
		rollbackCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		ok := true
		// 1. Delete newly added objects in reverse order.
		for i := len(added) - 1; i >= 0; i-- {
			item := added[i]
			_, err := api.request(rollbackCtx, http.MethodDelete, "/"+item.collection+"/"+item.name, nil)
			if apiErr, yes := err.(*gostAPIError); yes && apiErr.code == 40004 {
				err = nil
			}
			if err != nil {
				ok = false
				logf("gost delta rollback delete failed collection=%s name=%s error=%v", item.collection, item.name, err)
			}
		}
		// 2. Restore modified objects via PUT in reverse order.
		for i := len(updated) - 1; i >= 0; i-- {
			item := updated[i]
			if _, err := api.request(rollbackCtx, http.MethodPut, "/"+item.collection+"/"+item.name, item.previous); err != nil {
				ok = false
				logf("gost delta rollback put failed collection=%s name=%s error=%v", item.collection, item.name, err)
			}
		}
		// 3. Recreate deleted objects in reverse order (limiters -> chains -> services).
		for i := len(removed) - 1; i >= 0; i-- {
			item := removed[i]
			_, err := api.request(rollbackCtx, http.MethodPost, "/"+item.collection, item.object)
			if apiErr, yes := err.(*gostAPIError); yes && apiErr.code == 40002 {
				err = nil
			}
			if err != nil {
				ok = false
				logf("gost delta rollback recreate failed collection=%s name=%s error=%v", item.collection, item.name, err)
			}
		}
		return ok
	}
	if setRestore != nil {
		setRestore(restoreFn)
	}
	failWithRollback := func(err error) error {
		if setRestore == nil {
			restoreFn()
		}
		return err
	}

	// 1. Apply DELETE removals (services -> chains -> limiters).
	for _, item := range plan.removals {
		removed = append(removed, item)
		_, err := api.request(ctx, http.MethodDelete, "/"+item.collection+"/"+item.name, nil)
		if apiErr, yes := err.(*gostAPIError); yes && apiErr.code == 40004 {
			continue
		}
		if err != nil {
			return failWithRollback(fmt.Errorf("delete %s/%s: %w", item.collection, item.name, err))
		}
	}

	// 2. Apply PUT updates (limiters -> chains -> services).
	for _, item := range plan.updates {
		updated = append(updated, item)
		if _, err := api.request(ctx, http.MethodPut, "/"+item.collection+"/"+item.name, item.desired); err != nil {
			return failWithRollback(fmt.Errorf("put %s/%s: %w", item.collection, item.name, err))
		}
	}

	// 3. Apply POST additions (limiters -> chains -> services).
	for _, item := range plan.additions {
		added = append(added, item)
		if _, err := api.request(ctx, http.MethodPost, "/"+item.collection, item.object); err != nil {
			if apiErr, ok := err.(*gostAPIError); ok && apiErr.code == 40002 {
				added = added[:len(added)-1]
			}
			return failWithRollback(fmt.Errorf("add %s/%s: %w", item.collection, item.name, err))
		}
	}
	return nil
}

func applyGostProbeReplacements(ctx context.Context, api gostAPIClient, probes, additions []gostAddition, setRestore func(func() bool)) error {
	return applyGostDelta(ctx, api, gostDeltaPlan{removals: probes, additions: additions}, setRestore)
}

func applyGostAdditions(ctx context.Context, api gostAPIClient, additions []gostAddition, setRestore func(func() bool)) error {
	return applyGostDelta(ctx, api, gostDeltaPlan{additions: additions}, setRestore)
}

func gostAPISocket(config map[string]any) string {
	api, _ := config["api"].(map[string]any)
	addr, _ := api["addr"].(string)
	if !strings.HasPrefix(addr, "unix://") {
		return ""
	}
	return strings.TrimPrefix(addr, "unix://")
}

func gostAPIPathPrefix(config map[string]any) string {
	api, _ := config["api"].(map[string]any)
	prefix, _ := api["pathPrefix"].(string)
	return strings.TrimRight(strings.TrimSpace(prefix), "/")
}

func protectGostRuntimeRollback(tx *managedConfigTransaction) {
	if tx == nil {
		return
	}
	for _, backup := range tx.backups {
		service := backup.spec.ServiceName
		if !((service == runtimeServiceName && backup.spec.Path == runtimeConfigPath) ||
			(service == tunnelRuntimeServiceName && backup.spec.Path == tunnelRuntimeConfigPath)) {
			continue
		}
		var previous, desired map[string]any
		data, err := os.ReadFile(backup.spec.Path)
		if err != nil {
			continue
		}
		if json.Unmarshal(backup.previous, &previous) != nil || json.Unmarshal(data, &desired) != nil {
			continue
		}
		socket := gostAPIDir + "/" + service + ".sock"
		services, _ := desired["services"].([]any)
		if len(services) > 0 && gostAPISocket(previous) == socket && gostAPISocket(desired) == socket && managedServiceActive(service) {
			tx.setRuntimeRestore(backup.spec.Path, func() bool { return true })
		}
	}
}

func isGostSocketUnavailableErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ENOENT) || errors.Is(err, net.ErrClosed) {
		return true
	}
	return strings.Contains(err.Error(), "GOST local API unavailable")
}

// tryGostAdditiveSync performs full in-place GOST synchronization (POST/PUT/DELETE)
// over the Unix-domain API socket. Returns handled=false when a process start or
// restart is needed (bootstrap, stopped runtime, global config change, unhealthy
// listener, or unreachable API socket).
func tryGostAdditiveSync(service, path string, tx *managedConfigTransaction) (handled bool, err error) {
	var backup *managedConfigBackup
	if tx != nil {
		for i := range tx.backups {
			if tx.backups[i].spec.Path == path && tx.backups[i].spec.ServiceName == service {
				backup = &tx.backups[i]
				break
			}
		}
	}
	if backup == nil {
		return true, fmt.Errorf("GOST sync missing managed config transaction")
	}
	var desired, previous map[string]any
	data, err := os.ReadFile(path)
	if err != nil {
		return true, err
	}
	if err := json.Unmarshal(data, &desired); err != nil {
		return true, err
	}
	// If desired config has no services, stop the runtime cleanly.
	services, _ := desired["services"].([]any)
	if len(services) == 0 {
		stopManagedGostRuntime(service)
		_ = os.Remove(path + ".sha256")
		logf("gost runtime stopped (no desired services) service=%s", service)
		return true, nil
	}

	socket := gostAPIDir + "/" + service + ".sock"
	if gostAPISocket(desired) != socket {
		logf("gost runtime config has no private Unix API; using managed process restart service=%s", service)
		return false, nil
	}
	_ = json.Unmarshal(backup.previous, &previous)
	if !backup.hadPrevious || gostAPISocket(previous) != socket || gostAPIPathPrefix(previous) != "" || gostAPIPathPrefix(desired) != "" || !managedServiceActive(service) {
		logf("gost runtime bootstrap/recovery requires process start service=%s", service)
		return false, nil
	}

	tx.setRuntimeRestore(path, func() bool { return true })
	api, closeIdle := localGostAPI(socket)
	defer closeIdle()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	liveData, err := api.readLiveConfig(ctx)
	if err != nil {
		if isGostSocketUnavailableErr(err) {
			tx.setRuntimeRestore(path, nil)
			logf("gost local API socket unavailable service=%s err=%v; falling back to restart", service, err)
			return false, nil
		}
		return true, err
	}
	var live map[string]any
	if err := json.Unmarshal(liveData, &live); err != nil {
		tx.setRuntimeRestore(path, nil)
		logf("gost live config invalid service=%s; falling back to restart", service)
		return false, nil
	}
	plan, reason, err := planGostDelta(live, desired)
	if err != nil {
		return true, err
	}
	if reason != "" {
		_ = os.Remove(path + ".sha256")
		tx.setRuntimeRestore(path, nil)
		logf("gost runtime requires restart service=%s reason=%s", service, reason)
		return false, nil
	}
	if !plan.empty() {
		if err := applyGostDelta(ctx, api, plan, func(restore func() bool) { tx.setRuntimeRestore(path, restore) }); err != nil {
			if isGostSocketUnavailableErr(err) {
				tx.setRuntimeRestore(path, nil)
				logf("gost API dropped during delta sync service=%s err=%v; falling back to restart", service, err)
				return false, nil
			}
			return true, err
		}
	}
	hash := sha256.Sum256(data)
	if err := writeManagedConfigAtomic(path+".sha256", []byte(fmt.Sprintf("sha256:%x", hash)), 0600); err != nil {
		return true, err
	}
	if !plan.empty() {
		logf("gost runtime in-place sync service=%s added=%d updated=%d removed=%d", service, len(plan.additions), len(plan.updates), len(plan.removals))
	}
	return true, nil
}

// syncGostRuntimeNative reconciles all GOST managed configs in the transaction
// via Unix-socket in-place sync, falling back to direct Go process supervision
// (NO shell execution, NO systemd unit file writes).
func syncGostRuntimeNative(tx *managedConfigTransaction, forceRestart bool, message *actionMessage) bool {
	if tx == nil || len(tx.backups) == 0 {
		// No managed configs sent -> ensure idle runtimes are stopped if their
		// on-disk configs are empty.
		for _, pair := range [][2]string{
			{runtimeServiceName, runtimeConfigPath},
			{tunnelRuntimeServiceName, tunnelRuntimeConfigPath},
		} {
			if data, err := os.ReadFile(pair[1]); err == nil {
				if hasWork, parseErr := gostConfigHasActiveWork(data); parseErr == nil && !hasWork {
					stopManagedGostRuntime(pair[0])
				}
			}
		}
		return true
	}

	seen := map[string]bool{}
	for _, backup := range tx.backups {
		service := strings.TrimSpace(backup.spec.ServiceName)
		path := backup.spec.Path
		if service == "" {
			switch path {
			case runtimeConfigPath:
				service = runtimeServiceName
			case tunnelRuntimeConfigPath:
				service = tunnelRuntimeServiceName
			}
		}
		if !((service == runtimeServiceName && path == runtimeConfigPath) ||
			(service == tunnelRuntimeServiceName && path == tunnelRuntimeConfigPath)) {
			continue
		}
		seen[service] = true
		handled, err := tryGostAdditiveSync(service, path, tx)
		if err != nil {
			message.set("GOST incremental sync failed service=%s: %v", service, err)
			logf("gost incremental sync failed service=%s error=%v; preserving existing listeners", service, err)
			return false
		}
		if !handled {
			if err := startOrRestartManagedGostRuntime(service, path, forceRestart || managedServiceActive(service)); err != nil {
				message.set("GOST runtime start/restart failed service=%s: %v", service, err)
				logf("gost runtime restart failed service=%s error=%v", service, err)
				return false
			}
			if data, readErr := os.ReadFile(path); readErr == nil {
				hash := sha256.Sum256(data)
				_ = writeManagedConfigAtomic(path+".sha256", []byte(fmt.Sprintf("sha256:%x", hash)), 0600)
			}
		}
	}
	// If a gost-runtime-sync only supplied one config, check if the other should stay untouched.
	_ = seen
	return true
}
