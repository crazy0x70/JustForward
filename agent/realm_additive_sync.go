package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const realmRuntimeServiceName = "justforward-realm-runtime"

var (
	realmAPIDir            = primaryRealmAPIDir
	realmBinaryPath        = primaryRealmBinaryPath
	realmSupportsUnixAPIFn = realmBinarySupportsUnixAPI

	realmCapCacheMu sync.Mutex
	realmCapCache   = map[string]realmBinaryCapEntry{}

	realmRuntimeMu               sync.Mutex
	realmDynamicEndpoints        = map[string]PortForwardSpec{}
	realmDynamicSyncedGeneration uint64
	realmRehydrateInFlight       atomic.Bool
	realmRehydratePending        atomic.Bool
)

type realmBinaryCapEntry struct {
	modTimeNano int64
	size        int64
	supported   bool
}

func realmBinarySupportsUnixAPI(binary string) bool {
	clean := filepath.Clean(strings.TrimSpace(binary))
	if clean == "" || clean == "." {
		return false
	}
	info, err := os.Stat(clean)
	if err != nil || info.IsDir() {
		return false
	}
	modNano := info.ModTime().UnixNano()
	size := info.Size()

	realmCapCacheMu.Lock()
	if cached, ok := realmCapCache[clean]; ok && cached.modTimeNano == modNano && cached.size == size {
		realmCapCacheMu.Unlock()
		return cached.supported
	}
	realmCapCacheMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, _ := exec.CommandContext(ctx, clean, "-h").CombinedOutput()
	supported := strings.Contains(string(out), "--api-unix")

	realmCapCacheMu.Lock()
	realmCapCache[clean] = realmBinaryCapEntry{
		modTimeNano: modNano,
		size:        size,
		supported:   supported,
	}
	realmCapCacheMu.Unlock()
	return supported
}

func realmSharedSocketPath() string {
	return filepath.Join(realmAPIDir, realmRuntimeServiceName+".sock")
}

func realmTunnelExitSocketPath() string {
	return filepath.Join(realmAPIDir, realmTunnelExitServiceName+".sock")
}

func realmDynamicEndpointID(port int, proto string) string {
	return fmt.Sprintf("jf-port-%d-%s", port, normalizeForwardProtocol(proto))
}

func parseRealmDynamicEndpointID(id string) (port int, proto string, ok bool) {
	if !strings.HasPrefix(id, "jf-port-") {
		return 0, "", false
	}
	rest := strings.TrimPrefix(id, "jf-port-")
	sep := strings.LastIndexByte(rest, '-')
	if sep <= 0 || sep+1 >= len(rest) {
		return 0, "", false
	}
	p, err := strconv.Atoi(rest[:sep])
	if err != nil || p < 1 || p > 65535 {
		return 0, "", false
	}
	pr := rest[sep+1:]
	if pr != "tcp" && pr != "udp" && pr != "both" {
		return 0, "", false
	}
	return p, pr, true
}

type realmAPIClient struct {
	client  *http.Client
	baseURL string
}

type realmAPIError struct {
	status int
	code   int
}

func (e *realmAPIError) Error() string {
	return fmt.Sprintf("Realm API HTTP=%d code=%d", e.status, e.code)
}

func localRealmAPI(socket string) (realmAPIClient, func()) {
	client, closeIdle := newUnixHTTPClient(socket)
	return realmAPIClient{client: client, baseURL: "http://localhost"}, closeIdle
}

func (api realmAPIClient) request(ctx context.Context, method, path string, object any) ([]byte, error) {
	return doUnixJSONRequest(ctx, api.client, method, api.baseURL+path, object, false, true, "Realm", func(status, code int) error {
		return &realmAPIError{status: status, code: code}
	})
}

func (api realmAPIClient) waitReady(ctx context.Context) error {
	_, err := pollUnixAPIReady(ctx, func(err error) bool {
		return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED) ||
			strings.Contains(err.Error(), "no such file") || strings.Contains(err.Error(), "connection refused")
	}, func(c context.Context) (struct{}, error) {
		_, err := api.request(c, http.MethodGet, "/health", nil)
		return struct{}{}, err
	})
	return err
}

type realmEndpointSnapshot struct {
	ID           string `json:"id"`
	Listen       string `json:"listen"`
	Remote       string `json:"remote"`
	TCPListening bool   `json:"tcp_listening"`
	UDPListening bool   `json:"udp_listening"`
}

func (api realmAPIClient) listEndpoints(ctx context.Context) ([]realmEndpointSnapshot, error) {
	data, err := api.request(ctx, http.MethodGet, "/endpoints", nil)
	if err != nil {
		return nil, err
	}
	var payload struct {
		Code      int                     `json:"code"`
		Endpoints []realmEndpointSnapshot `json:"endpoints"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}
	return payload.Endpoints, nil
}

type realmAPINetConf struct {
	NoTCP              *bool `json:"no_tcp,omitempty"`
	UseUDP             *bool `json:"use_udp,omitempty"`
	IPv6Only           *bool `json:"ipv6_only,omitempty"`
	SendProxy          *bool `json:"send_proxy,omitempty"`
	SendProxyVersion   *int  `json:"send_proxy_version,omitempty"`
	AcceptProxy        *bool `json:"accept_proxy,omitempty"`
	AcceptProxyTimeout *int  `json:"accept_proxy_timeout,omitempty"`
	TCPTimeout         *int  `json:"tcp_timeout,omitempty"`
	UDPTimeout         *int  `json:"udp_timeout,omitempty"`
	Failover           *bool `json:"failover,omitempty"`
}

type realmAPIEndpointConf struct {
	ID              string          `json:"id,omitempty"`
	Listen          string          `json:"listen"`
	Remote          string          `json:"remote"`
	ExtraRemotes    []string        `json:"extra_remotes,omitempty"`
	Balance         string          `json:"balance,omitempty"`
	Failover        *bool           `json:"failover,omitempty"`
	Interface       string          `json:"interface,omitempty"`
	ListenInterface string          `json:"listen_interface,omitempty"`
	ListenTransport string          `json:"listen_transport,omitempty"`
	RemoteTransport string          `json:"remote_transport,omitempty"`
	Network         realmAPINetConf `json:"network,omitempty"`
}

func boolPtr(v bool) *bool { return &v }
func intPtr(v int) *int    { return &v }

func buildRealmAPIEndpointPayload(id string, spec PortForwardSpec) realmAPIEndpointConf {
	listenHost := "[::0]"
	if !hostSupportsIPv6Fn() {
		listenHost = "0.0.0.0"
	}
	if spec.BindIP != "" {
		if isIPv6Host(spec.BindIP) {
			listenHost = "[" + spec.BindIP + "]"
		} else {
			listenHost = spec.BindIP
		}
	}
	listenAddr := fmt.Sprintf("%s:%d", listenHost, spec.ListenPort)
	remoteAddr := net.JoinHostPort(spec.TargetHost, strconv.Itoa(spec.TargetPort))
	useUDP := (spec.Protocol == "udp" || spec.Protocol == "both") && spec.ListenTransport == "" && spec.RemoteTransport == ""
	noTCP := spec.Protocol == "udp" && spec.ListenTransport == "" && spec.RemoteTransport == ""

	sendProxyVer := spec.ProxyProtocolVersion
	if sendProxyVer != 1 && sendProxyVer != 2 {
		sendProxyVer = 2
	}

	listenInterface := ""
	if spec.InterfaceName != "" && !isLoopbackBindHost(spec.BindIP) {
		listenInterface = spec.InterfaceName
	}

	payload := realmAPIEndpointConf{
		ID:              id,
		Listen:          listenAddr,
		Remote:          remoteAddr,
		ListenInterface: listenInterface,
		ListenTransport: spec.ListenTransport,
		RemoteTransport: spec.RemoteTransport,
		Network: realmAPINetConf{
			NoTCP:              boolPtr(noTCP),
			UseUDP:             boolPtr(useUDP),
			IPv6Only:           boolPtr(false),
			TCPTimeout:         intPtr(5),
			UDPTimeout:         intPtr(30),
			SendProxy:          boolPtr(spec.ProxyProtocolSend),
			SendProxyVersion:   intPtr(sendProxyVer),
			AcceptProxy:        boolPtr(spec.ProxyProtocolReceive),
			AcceptProxyTimeout: intPtr(5),
		},
	}

	if len(spec.ExtraRemotes) > 0 {
		payload.ExtraRemotes = append([]string(nil), spec.ExtraRemotes...)
		bal := spec.Balance
		if bal == "" {
			weights := make([]string, 1+len(spec.ExtraRemotes))
			for i := range weights {
				weights[i] = "1"
			}
			bal = "roundrobin: " + strings.Join(weights, ", ")
		}
		payload.Balance = bal
		payload.Failover = boolPtr(true)
		payload.Network.Failover = boolPtr(true)
	}
	return payload
}

func (api realmAPIClient) putEndpoint(ctx context.Context, id string, payload realmAPIEndpointConf) error {
	_, err := api.request(ctx, http.MethodPut, "/endpoints/"+url.PathEscape(id), payload)
	return err
}

func (api realmAPIClient) deleteEndpoint(ctx context.Context, id string) error {
	_, err := api.request(ctx, http.MethodDelete, "/endpoints/"+url.PathEscape(id), nil)
	if err != nil {
		var apiErr *realmAPIError
		if errors.As(err, &apiErr) && apiErr.status == http.StatusNotFound {
			return nil
		}
		return err
	}
	return nil
}

func (api realmAPIClient) reloadFromDisk(ctx context.Context) error {
	_, err := api.request(ctx, http.MethodPost, "/reload", nil)
	return err
}

func probeRealmUnixSocketHealth(socket string, timeout time.Duration) (int, bool) {
	if strings.TrimSpace(socket) == "" {
		return 0, false
	}
	if info, err := os.Stat(socket); err != nil || info.IsDir() {
		return 0, false
	}
	api, closeIdle := localRealmAPI(socket)
	defer closeIdle()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	data, err := api.request(ctx, http.MethodGet, "/health", nil)
	if err != nil {
		return 0, false
	}
	var payload struct {
		Code      int `json:"code"`
		Endpoints int `json:"endpoints"`
	}
	if err := json.Unmarshal(data, &payload); err != nil || payload.Code != 0 {
		return 0, false
	}
	return payload.Endpoints, true
}

func hasHealthyAdoptedRealmService(kind, serviceName string) bool {
	count := 0
	for _, p := range scanOrphanedManagedProcesses() {
		if p.Kind == kind && p.ServiceName == serviceName {
			count++
		}
	}
	if count != 1 {
		return false
	}
	_, ok := probeRealmUnixSocketHealth(filepath.Join(orphanRealmAPIDir, serviceName+".sock"), 500*time.Millisecond)
	return ok
}

func hasHealthyAdoptedRealmTunnelService() bool {
	if raw, err := os.ReadFile(orphanRealmTunnelExitConfigPath); err != nil || !strings.Contains(string(raw), "[[endpoints]]") {
		return false
	}
	return hasHealthyAdoptedRealmService("realm-tunnel", realmTunnelExitServiceName)
}

func hasHealthyAdoptedRealmSharedService() bool {
	return hasHealthyAdoptedRealmService("realm-shared", realmRuntimeServiceName)
}

func cacheRealmEndpointActivity(port int, proto string, active bool) {
	cacheManagedServiceActivity(realmProcessName(port, proto), active)
	if runtimeProtocolsOverlap(proto, "tcp") {
		cacheManagedServiceActivity(fmt.Sprintf("justforward-realm-%d", port), active)
	}
}

func stopSharedRealmRuntimeLocked(sockPath string) {
	processSupervisor.stop(realmRuntimeServiceName)
	reclaimOrphanedManagedServiceByName(realmRuntimeServiceName)
	_ = os.Remove(sockPath)
	realmDynamicSyncedGeneration = 0
	cacheManagedServiceActivity(realmRuntimeServiceName, false)
}

func listLiveRealmEndpointsAtSocket(sockPath string, timeout time.Duration) ([]realmEndpointSnapshot, bool) {
	if info, err := os.Stat(sockPath); err != nil || info.IsDir() {
		return nil, false
	}
	api, closeIdle := localRealmAPI(sockPath)
	defer closeIdle()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	live, err := api.listEndpoints(ctx)
	return live, err == nil
}

func syncMissingDynamicRealmEndpointsLocked(ctx context.Context, api realmAPIClient, updateCache bool, skip func(PortForwardSpec) bool) (allSynced bool, rehydrated int) {
	allSynced = true
	if len(realmDynamicEndpoints) == 0 {
		return true, 0
	}
	live, listErr := api.listEndpoints(ctx)
	if listErr != nil && !updateCache {
		return false, 0
	}
	liveSet := make(map[string]bool, len(live))
	for _, ep := range live {
		liveSet[ep.ID] = true
	}
	for _, k := range slices.Sorted(maps.Keys(realmDynamicEndpoints)) {
		tracked := realmDynamicEndpoints[k]
		if (skip != nil && skip(tracked)) || liveSet[k] {
			continue
		}
		if err := api.putEndpoint(ctx, k, buildRealmAPIEndpointPayload(k, tracked)); err != nil {
			allSynced = false
			if updateCache {
				cacheRealmEndpointActivity(tracked.ListenPort, tracked.Protocol, false)
				logf("shared realm runtime rehydrate put id=%s failed: %v", k, err)
			}
			continue
		}
		rehydrated++
		if updateCache {
			cacheRealmEndpointActivity(tracked.ListenPort, tracked.Protocol, true)
		}
	}
	return allSynced, rehydrated
}

func ensureSharedRealmRuntimeLocked(binary string) (string, error) {
	if err := os.MkdirAll(realmAPIDir, 0700); err != nil {
		return "", err
	}
	processSupervisor.setOnRestart(realmRuntimeServiceName, triggerDynamicRealmRehydrate)
	sockPath := realmSharedSocketPath()
	if !processSupervisor.isActive(realmRuntimeServiceName) {
		if hasHealthyAdoptedRealmSharedService() {
			return sockPath, nil
		}
		reclaimOrphanedManagedServiceByName(realmRuntimeServiceName)
		_ = os.Remove(sockPath)
		realmDynamicSyncedGeneration = 0
	}
	args := []string{"--api-unix", sockPath}
	sum := sha256.Sum256([]byte(binary + "\x00" + strings.Join(args, "\x00")))
	sig := hex.EncodeToString(sum[:])
	if err := processSupervisor.startOrUpdate(realmRuntimeServiceName, binary, args, sig); err != nil {
		return "", err
	}
	api, closeIdle := localRealmAPI(sockPath)
	defer closeIdle()
	if err := api.waitReady(context.Background()); err != nil {
		return "", fmt.Errorf("shared realm runtime failed readiness check: %w", err)
	}
	cacheManagedServiceActivity(realmRuntimeServiceName, true)
	return sockPath, nil
}

func triggerDynamicRealmRehydrate() {
	realmRehydratePending.Store(true)
	for {
		if !realmRehydrateInFlight.CompareAndSwap(false, true) {
			return
		}
		const maxPasses = 8
		for pass := 0; pass < maxPasses; pass++ {
			realmRehydratePending.Store(false)
			genChanged := rehydrateDynamicRealmEndpoints()
			if !genChanged && !realmRehydratePending.Load() {
				break
			}
		}
		realmRehydrateInFlight.Store(false)
		if !realmRehydratePending.Load() {
			return
		}
	}
}

func rehydrateDynamicRealmEndpoints() bool {
	realmRuntimeMu.Lock()
	defer realmRuntimeMu.Unlock()

	gen, active := processSupervisor.generation(realmRuntimeServiceName)
	if !active || gen == 0 {
		realmDynamicSyncedGeneration = 0
		return false
	}
	if len(realmDynamicEndpoints) == 0 {
		realmDynamicSyncedGeneration = gen
		return false
	}
	sockPath := realmSharedSocketPath()
	api, closeIdle := localRealmAPI(sockPath)
	defer closeIdle()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := api.waitReady(ctx); err != nil {
		logf("shared realm runtime rehydrate waitReady failed: %v", err)
		latestGen, latestActive := processSupervisor.generation(realmRuntimeServiceName)
		return latestActive && latestGen > 0 && latestGen != gen
	}
	allSynced, rehydrated := syncMissingDynamicRealmEndpointsLocked(ctx, api, true, nil)
	latestGen, latestActive := processSupervisor.generation(realmRuntimeServiceName)
	if allSynced && latestActive && latestGen == gen {
		realmDynamicSyncedGeneration = gen
	}
	if rehydrated > 0 {
		logf("shared realm runtime rehydrated %d dynamic endpoints after restart", rehydrated)
	}
	invalidateLocalRuntimeReadinessCache()
	return latestActive && latestGen > 0 && latestGen != gen
}

func applyDynamicRealmEndpoint(binary string, spec PortForwardSpec) error {
	realmRuntimeMu.Lock()
	defer realmRuntimeMu.Unlock()

	sockPath, err := ensureSharedRealmRuntimeLocked(binary)
	if err != nil {
		return err
	}
	api, closeIdle := localRealmAPI(sockPath)
	defer closeIdle()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	allTrackedSynced, _ := syncMissingDynamicRealmEndpointsLocked(ctx, api, false, func(tracked PortForwardSpec) bool {
		return tracked.ListenPort == spec.ListenPort && runtimeProtocolsOverlap(tracked.Protocol, spec.Protocol)
	})

	targetID := realmDynamicEndpointID(spec.ListenPort, spec.Protocol)
	for _, other := range realmRemovalLanes(spec.Protocol) {
		if other == spec.Protocol {
			continue
		}
		otherID := realmDynamicEndpointID(spec.ListenPort, other)
		delete(realmDynamicEndpoints, otherID)
		_ = api.deleteEndpoint(ctx, otherID)
		cacheManagedServiceActivity(realmProcessName(spec.ListenPort, other), false)
	}

	if err := api.putEndpoint(ctx, targetID, buildRealmAPIEndpointPayload(targetID, spec)); err != nil {
		return err
	}

	realmDynamicEndpoints[targetID] = spec
	if gen, active := processSupervisor.generation(realmRuntimeServiceName); active && gen > 0 && allTrackedSynced {
		realmDynamicSyncedGeneration = gen
	}
	cacheRealmEndpointActivity(spec.ListenPort, spec.Protocol, true)
	return nil
}

func removeDynamicRealmEndpoint(port int, proto string) {
	removeDynamicRealmEndpointLanes(port, proto, realmRemovalLanes(proto))
}

func removeDynamicRealmEndpointLanes(port int, proto string, lanes []string) {
	if port < 1 || port > 65535 || len(lanes) == 0 {
		return
	}
	realmRuntimeMu.Lock()
	defer realmRuntimeMu.Unlock()

	for _, lane := range lanes {
		delete(realmDynamicEndpoints, realmDynamicEndpointID(port, lane))
		cacheManagedServiceActivity(realmProcessName(port, lane), false)
	}
	tcpPortStillTracked := false
	for _, ep := range realmDynamicEndpoints {
		if ep.ListenPort == port && runtimeProtocolsOverlap(ep.Protocol, "tcp") {
			tcpPortStillTracked = true
			break
		}
	}
	if !tcpPortStillTracked && runtimeProtocolsOverlap(proto, "tcp") {
		cacheManagedServiceActivity(fmt.Sprintf("justforward-realm-%d", port), false)
	}

	sockPath := realmSharedSocketPath()
	if info, err := os.Stat(sockPath); err == nil && !info.IsDir() {
		api, closeIdle := localRealmAPI(sockPath)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		for _, lane := range lanes {
			_ = api.deleteEndpoint(ctx, realmDynamicEndpointID(port, lane))
		}
		liveCount := -1
		if len(realmDynamicEndpoints) == 0 {
			if live, listErr := api.listEndpoints(ctx); listErr == nil {
				liveCount = len(live)
			}
		}
		cancel()
		closeIdle()
		if len(realmDynamicEndpoints) == 0 && liveCount == 0 {
			stopSharedRealmRuntimeLocked(sockPath)
		}
	} else if len(realmDynamicEndpoints) == 0 && (processSupervisor.isActive(realmRuntimeServiceName) || hasHealthyAdoptedRealmSharedService()) {
		stopSharedRealmRuntimeLocked(sockPath)
	}
}

func isDynamicRealmPortActive(port int, proto string) bool {
	if port < 1 || port > 65535 {
		return false
	}
	supGen, supActive := processSupervisor.generation(realmRuntimeServiceName)
	if !supActive && !hasHealthyAdoptedRealmSharedService() {
		return false
	}
	needRehydrate := false
	realmRuntimeMu.Lock()
	if supActive && supGen > 0 && realmDynamicSyncedGeneration == supGen {
		for _, ep := range realmDynamicEndpoints {
			if ep.ListenPort == port && runtimeProtocolsOverlap(ep.Protocol, proto) {
				realmRuntimeMu.Unlock()
				return true
			}
		}
	} else if supActive && supGen > 0 && len(realmDynamicEndpoints) > 0 {
		needRehydrate = true
	}
	realmRuntimeMu.Unlock()
	if needRehydrate {
		go triggerDynamicRealmRehydrate()
	}

	if live, ok := listLiveRealmEndpointsAtSocket(realmSharedSocketPath(), 500*time.Millisecond); ok {
		for _, ep := range live {
			if epPort, epProto, parsed := parseRealmDynamicEndpointID(ep.ID); parsed && epPort == port && runtimeProtocolsOverlap(epProto, proto) {
				return true
			}
			if addrPort(ep.Listen) == port &&
				((ep.TCPListening && runtimeProtocolsOverlap("tcp", proto)) ||
					(ep.UDPListening && runtimeProtocolsOverlap("udp", proto))) {
				return true
			}
		}
	}
	return false
}

func pruneUndesiredDynamicRealmEndpoints(isDesired func(int, string) bool, isPortProtected func(int, string) bool) {
	type staleTarget struct {
		port  int
		proto string
	}
	seen := map[string]bool{}
	var stale []staleTarget
	addStale := func(port int, proto string) {
		if port < 1 || port > 65535 || (isDesired != nil && isDesired(port, proto)) || (isPortProtected != nil && isPortProtected(port, proto)) {
			return
		}
		key := realmDynamicEndpointID(port, proto)
		if !seen[key] {
			seen[key] = true
			stale = append(stale, staleTarget{port: port, proto: proto})
		}
	}

	realmRuntimeMu.Lock()
	for _, ep := range realmDynamicEndpoints {
		addStale(ep.ListenPort, ep.Protocol)
	}
	realmRuntimeMu.Unlock()

	if live, ok := listLiveRealmEndpointsAtSocket(realmSharedSocketPath(), 3*time.Second); ok {
		for _, ep := range live {
			if epPort, epProto, parsed := parseRealmDynamicEndpointID(ep.ID); parsed {
				addStale(epPort, epProto)
			}
		}
	}
	for _, item := range stale {
		removeDynamicRealmEndpointLanes(item.port, item.proto, []string{normalizeRuntimeProtocol(item.proto)})
	}
}

func syncRealmTunnelExitRuntimeDynamic(binary, cfgPath string, forceRestart bool) error {
	if err := os.MkdirAll(realmAPIDir, 0700); err != nil {
		return err
	}
	sockPath := realmTunnelExitSocketPath()

	if !forceRestart && (processSupervisor.isActive(realmTunnelExitServiceName) || hasHealthyAdoptedRealmTunnelService()) {
		api, closeIdle := localRealmAPI(sockPath)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		reloadErr := api.reloadFromDisk(ctx)
		cancel()
		closeIdle()
		if reloadErr == nil {
			cacheManagedServiceActivity(realmTunnelExitServiceName, true)
			logf("realm tunnel exit hot-reloaded without restart config=%s", cfgPath)
			return nil
		}
		logf("realm tunnel exit hot-reload failed (%v); falling back to clean restart", reloadErr)
		forceRestart = true
	}

	reclaimOrphanedManagedServiceByName(realmTunnelExitServiceName)
	_ = os.Remove(sockPath)

	args := []string{"-c", cfgPath, "--api-unix", sockPath}
	sum := sha256.Sum256([]byte(binary + "\x00" + strings.Join(args, "\x00")))
	if err := startOrRestartSupervisedService(realmTunnelExitServiceName, binary, args, hex.EncodeToString(sum[:]), forceRestart); err != nil {
		return err
	}
	api, closeIdle := localRealmAPI(sockPath)
	defer closeIdle()
	if waitErr := api.waitReady(context.Background()); waitErr != nil {
		return fmt.Errorf("realm tunnel exit failed control API readiness check: %w", waitErr)
	}
	cacheManagedServiceActivity(realmTunnelExitServiceName, true)
	return nil
}
