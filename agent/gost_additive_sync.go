package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"reflect"
	"regexp"
	"slices"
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

func newUnixHTTPClient(socket string) (*http.Client, func()) {
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "unix", socket)
		},
	}
	client := &http.Client{
		Transport:     transport,
		Timeout:       5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return client, transport.CloseIdleConnections
}

func doUnixJSONRequest(
	ctx context.Context,
	client *http.Client,
	method, urlStr string,
	object any,
	setContentTypeAlways bool,
	requireAckEnvelope bool,
	label string,
	makeErr func(status, code int) error,
) ([]byte, error) {
	var body io.Reader
	if object != nil {
		data, err := json.Marshal(object)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, urlStr, body)
	if err != nil {
		return nil, err
	}
	if setContentTypeAlways || object != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%s local API unavailable: %w", label, err)
	}
	defer resp.Body.Close()
	const responseLimit = 16 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, responseLimit+1))
	if err != nil {
		return nil, err
	}
	if len(data) > responseLimit {
		return nil, fmt.Errorf("%s API response exceeds limit", label)
	}
	var envelope struct {
		Code int `json:"code"`
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_ = json.Unmarshal(data, &envelope)
		return nil, makeErr(resp.StatusCode, envelope.Code)
	}
	if requireAckEnvelope {
		if err := json.Unmarshal(data, &envelope); err != nil {
			return nil, fmt.Errorf("invalid %s API acknowledgement", label)
		}
		if envelope.Code != 0 {
			return nil, makeErr(resp.StatusCode, envelope.Code)
		}
	}
	return data, nil
}

func pollUnixAPIReady[T any](ctx context.Context, retryable func(error) bool, probe func(context.Context) (T, error)) (T, error) {
	waitCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	for {
		val, err := probe(waitCtx)
		if err == nil || !retryable(err) {
			return val, err
		}
		timer := time.NewTimer(50 * time.Millisecond)
		select {
		case <-waitCtx.Done():
			timer.Stop()
			var zero T
			return zero, err
		case <-timer.C:
		}
	}
}

// readLiveConfig waits briefly through the startup window while GOST binds its
// private Unix-domain API socket.
func (api gostAPIClient) readLiveConfig(ctx context.Context) ([]byte, error) {
	return pollUnixAPIReady(ctx, func(err error) bool {
		return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED)
	}, func(c context.Context) ([]byte, error) {
		return api.request(c, http.MethodGet, "", nil)
	})
}

func (e *gostAPIError) Error() string {
	return fmt.Sprintf("GOST API HTTP=%d code=%d", e.status, e.code)
}

func (api gostAPIClient) request(ctx context.Context, method, path string, object any) ([]byte, error) {
	return doUnixJSONRequest(ctx, api.client, method, api.baseURL+"/config"+path, object, true, method != http.MethodGet, "GOST", func(status, code int) error {
		return &gostAPIError{status, code}
	})
}

func localGostAPI(socket string) (gostAPIClient, func()) {
	client, closeIdle := newUnixHTTPClient(socket)
	return gostAPIClient{client, "http://localhost"}, closeIdle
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
		cp := maps.Clone(object)
		if collection == "services" {
			delete(cp, "status")
			if forwarder, ok := cp["forwarder"].(map[string]any); ok {
				f := maps.Clone(forwarder)
				if nodes, ok := forwarder["nodes"].([]any); ok {
					filtered := make([]any, len(nodes))
					for i, raw := range nodes {
						node, ok := raw.(map[string]any)
						if !ok {
							filtered[i] = raw
							continue
						}
						n := make(map[string]any, len(node))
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
				cp["forwarder"] = f
			}
		}
		result[name] = cp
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
	for _, pair := range [2][2]map[string]any{{live, desired}, {desired, live}} {
		for key, value := range pair[0] {
			if key == "services" || key == "chains" || key == "limiters" || key == "api" {
				continue
			}
			if !reflect.DeepEqual(normalizedGostValue(value), normalizedGostValue(pair[1][key])) {
				return "global-config-changed"
			}
		}
	}
	return ""
}

func planGostDelta(live, desired map[string]any) (gostDeltaPlan, string, error) {
	if reason := checkGostGlobalSyncEligible(live, desired); reason != "" {
		return gostDeltaPlan{}, reason, nil
	}
	var plan gostDeltaPlan
	removalsByCol := map[string][]gostAddition{}
	for _, collection := range []string{"limiters", "chains", "services"} {
		old, err := gostObjects(live, collection)
		if err != nil {
			return gostDeltaPlan{}, "", err
		}
		next, err := gostObjects(desired, collection)
		if err != nil {
			return gostDeltaPlan{}, "", err
		}
		var removeNames, updateNames, addNames []string
		for name := range old {
			if next[name] == nil {
				removeNames = append(removeNames, name)
			}
		}
		for name, obj := range next {
			if prev, exists := old[name]; !exists {
				addNames = append(addNames, name)
			} else if !reflect.DeepEqual(normalizedGostValue(prev), normalizedGostValue(obj)) {
				updateNames = append(updateNames, name)
			}
		}
		slices.Sort(removeNames)
		slices.Sort(updateNames)
		slices.Sort(addNames)
		for _, name := range removeNames {
			removalsByCol[collection] = append(removalsByCol[collection], gostAddition{collection, name, old[name]})
		}
		for _, name := range updateNames {
			plan.updates = append(plan.updates, gostUpdate{collection: collection, name: name, previous: old[name], desired: next[name]})
		}
		for _, name := range addNames {
			plan.additions = append(plan.additions, gostAddition{collection, name, next[name]})
		}
	}
	for _, col := range []string{"services", "chains", "limiters"} {
		plan.removals = append(plan.removals, removalsByCol[col]...)
	}
	return plan, "", nil
}

// planGostAdditions checks purely additive plans (kept for strict-additive tests).
func planGostAdditions(live, desired map[string]any) ([]gostAddition, string, error) {
	plan, reason, err := planGostDelta(live, desired)
	if err != nil || reason != "" {
		return nil, reason, err
	}
	for _, col := range []string{"limiters", "chains", "services"} {
		if slices.ContainsFunc(plan.removals, func(a gostAddition) bool { return a.collection == col }) {
			return nil, col + "-removed", nil
		}
		if slices.ContainsFunc(plan.updates, func(u gostUpdate) bool { return u.collection == col }) {
			return nil, col + "-changed", nil
		}
	}
	return plan.additions, "", nil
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
			cp := maps.Clone(old)
			delete(cp, "status")
			probes = append(probes, gostAddition{"services", name, cp})
		} else {
			filtered = append(filtered, raw)
		}
	}
	cp := maps.Clone(live)
	cp["services"] = filtered
	return cp, probes
}

type gostDeltaUndoOp struct {
	method     string
	collection string
	name       string
	object     map[string]any
}

func applyGostDelta(ctx context.Context, api gostAPIClient, plan gostDeltaPlan, setRestore func(func() bool)) error {
	var undo []gostDeltaUndoOp

	restoreFn := func() bool {
		defer api.client.CloseIdleConnections()
		rollbackCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		ok := true
		// Replay inverse operations in exact reverse order of forward execution.
		for i := len(undo) - 1; i >= 0; i-- {
			op := undo[i]
			switch op.method {
			case http.MethodDelete:
				_, err := api.request(rollbackCtx, http.MethodDelete, "/"+op.collection+"/"+op.name, nil)
				if apiErr, yes := err.(*gostAPIError); yes && apiErr.code == 40004 {
					err = nil
				}
				if err != nil {
					ok = false
					logf("gost delta rollback delete failed collection=%s name=%s error=%v", op.collection, op.name, err)
				}
			case http.MethodPut:
				if _, err := api.request(rollbackCtx, http.MethodPut, "/"+op.collection+"/"+op.name, op.object); err != nil {
					ok = false
					logf("gost delta rollback put failed collection=%s name=%s error=%v", op.collection, op.name, err)
				}
			case http.MethodPost:
				_, err := api.request(rollbackCtx, http.MethodPost, "/"+op.collection, op.object)
				if apiErr, yes := err.(*gostAPIError); yes && apiErr.code == 40002 {
					err = nil
				}
				if err != nil {
					ok = false
					logf("gost delta rollback recreate failed collection=%s name=%s error=%v", op.collection, op.name, err)
				}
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

	applyRemovals := func(collection string) error {
		for _, item := range plan.removals {
			if item.collection != collection {
				continue
			}
			_, err := api.request(ctx, http.MethodDelete, "/"+item.collection+"/"+item.name, nil)
			if apiErr, yes := err.(*gostAPIError); yes && apiErr.code == 40004 {
				continue
			}
			undo = append(undo, gostDeltaUndoOp{
				method:     http.MethodPost,
				collection: item.collection,
				name:       item.name,
				object:     item.object,
			})
			if err != nil {
				return failWithRollback(fmt.Errorf("delete %s/%s: %w", item.collection, item.name, err))
			}
		}
		return nil
	}
	applyUpdates := func(collection string) error {
		for _, item := range plan.updates {
			if item.collection != collection {
				continue
			}
			undo = append(undo, gostDeltaUndoOp{
				method:     http.MethodPut,
				collection: item.collection,
				name:       item.name,
				object:     item.previous,
			})
			if _, err := api.request(ctx, http.MethodPut, "/"+item.collection+"/"+item.name, item.desired); err != nil {
				return failWithRollback(fmt.Errorf("put %s/%s: %w", item.collection, item.name, err))
			}
		}
		return nil
	}
	applyAdditions := func(collection string) error {
		for _, item := range plan.additions {
			if item.collection != collection {
				continue
			}
			undo = append(undo, gostDeltaUndoOp{
				method:     http.MethodDelete,
				collection: item.collection,
				name:       item.name,
			})
			if _, err := api.request(ctx, http.MethodPost, "/"+item.collection, item.object); err != nil {
				if apiErr, ok := err.(*gostAPIError); ok && apiErr.code == 40002 {
					undo = undo[:len(undo)-1]
				}
				return failWithRollback(fmt.Errorf("add %s/%s: %w", item.collection, item.name, err))
			}
		}
		return nil
	}

	steps := []struct {
		fn  func(string) error
		col string
	}{
		{applyRemovals, "services"},
		{applyAdditions, "limiters"}, {applyUpdates, "limiters"},
		{applyAdditions, "chains"}, {applyUpdates, "chains"},
		{applyUpdates, "services"}, {applyAdditions, "services"},
		{applyRemovals, "chains"}, {applyRemovals, "limiters"},
	}
	for _, step := range steps {
		if err := step.fn(step.col); err != nil {
			return err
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

func normalizedGostManagedServiceName(serviceName, path string) string {
	service := strings.TrimSpace(serviceName)
	if service != "" {
		return service
	}
	switch path {
	case runtimeConfigPath:
		return runtimeServiceName
	case tunnelRuntimeConfigPath:
		return tunnelRuntimeServiceName
	default:
		return ""
	}
}

func isManagedGostServicePath(service, path string) bool {
	return (service == runtimeServiceName && path == runtimeConfigPath) ||
		(service == tunnelRuntimeServiceName && path == tunnelRuntimeConfigPath)
}

func protectGostRuntimeRollback(tx *managedConfigTransaction) {
	if tx == nil {
		return
	}
	for _, backup := range tx.backups {
		service := normalizedGostManagedServiceName(backup.spec.ServiceName, backup.spec.Path)
		if !isManagedGostServicePath(service, backup.spec.Path) {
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
	service = normalizedGostManagedServiceName(service, path)
	var backup *managedConfigBackup
	if tx != nil {
		for i := range tx.backups {
			if tx.backups[i].spec.Path == path && normalizedGostManagedServiceName(tx.backups[i].spec.ServiceName, tx.backups[i].spec.Path) == service {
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
		tx.setRuntimeRestore(path, nil)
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

	for _, backup := range tx.backups {
		path := backup.spec.Path
		service := normalizedGostManagedServiceName(backup.spec.ServiceName, path)
		if !isManagedGostServicePath(service, path) {
			continue
		}
		handled := false
		if forceRestart {
			tx.setRuntimeRestore(path, nil)
		} else {
			var err error
			handled, err = tryGostAdditiveSync(service, path, tx)
			if err != nil {
				message.set("GOST incremental sync failed service=%s: %v", service, err)
				logf("gost incremental sync failed service=%s error=%v; preserving existing listeners", service, err)
				return false
			}
		}
		if !handled {
			if err := startOrRestartManagedGostRuntime(service, path, forceRestart || managedServiceActive(service)); err != nil {
				message.set("GOST runtime start/restart failed service=%s: %v", service, err)
				logf("gost runtime restart failed service=%s error=%v", service, err)
				return false
			}
			if data, readErr := os.ReadFile(path); readErr == nil {
				if hasWork, parseErr := gostConfigHasActiveWork(data); parseErr == nil && !hasWork {
					_ = os.Remove(path + ".sha256")
				} else {
					hash := sha256.Sum256(data)
					_ = writeManagedConfigAtomic(path+".sha256", []byte(fmt.Sprintf("sha256:%x", hash)), 0600)
				}
			}
		}
	}
	return true
}
