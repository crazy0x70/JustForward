package main

import (
	"context"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxPendingDNSChanges        = 512
	dnsChangeConfirmations      = 3
	dnsChangeConfirmationWindow = 10 * time.Second
	dnsRollbackHoldDown         = 5 * time.Minute
	dnsWatchIdlePollInterval    = 30 * time.Second
	dnsWatchConfirmPollInterval = 2 * time.Second
)

var dnsWatchScanMu sync.Mutex
var agentDNSWatchWakeCh = make(chan struct{}, 1)

type dnsWatchCandidate struct {
	IPs           []string
	Confirmations int
	FirstSeen     time.Time
}

type dnsWatchRetiredSnapshot struct {
	IPs        []string
	ReplacedAt time.Time
}

func takePendingDNSChanges() []dnsChangeReport {
	dnsWatchMu.Lock()
	defer dnsWatchMu.Unlock()
	if len(pendingDNSChanges) == 0 {
		return nil
	}
	changes := compactDNSChangeReports(pendingDNSChanges)
	pendingDNSChanges = nil
	return changes
}

func queuePendingDNSChanges(changes []dnsChangeReport) {
	if len(changes) == 0 {
		return
	}
	dnsWatchMu.Lock()
	appendPendingDNSChangesLocked(changes)
	dnsWatchMu.Unlock()
}

func preserveDNSChangesAfterHeartbeat(changes []dnsChangeReport, reconciliationCoalesced bool) {
	if !reconciliationCoalesced {
		return
	}
	queuePendingDNSChanges(changes)
}

func hasPendingDNSChanges() bool {
	dnsWatchMu.Lock()
	defer dnsWatchMu.Unlock()
	return len(pendingDNSChanges) > 0
}

func wakeAgentDNSWatchScheduler() { signalChan(agentDNSWatchWakeCh) }

func agentDNSWatchScheduler() {
	nextScanAt := time.Now().Add(dnsWatchIdlePollInterval)
	lastWatchSignature := ""
	for {
		if agentShuttingDown.Load() || agentSuperseded.Load() {
			return
		}
		timer := time.NewTimer(max(time.Until(nextScanAt), 0))
		woke := false
		select {
		case <-timer.C:
		case <-agentDNSWatchWakeCh:
			woke = true
			stopProtocolGuardRateTimer(timer)
		}
		state := heartbeatStateSnapshotCopy()
		watchSignature := dnsWatchItemsSignature(state.DNSWatch)
		if woke && !dnsWatchWakeNeedsScan(watchSignature, lastWatchSignature, time.Now(), nextScanAt) {
			continue
		}
		needsConfirmation := updateDNSWatch(state.DNSWatch)
		lastWatchSignature = watchSignature
		wakeHeartbeatForPendingDNS()
		if needsConfirmation {
			nextScanAt = time.Now().Add(dnsWatchConfirmPollInterval)
		} else {
			nextScanAt = time.Now().Add(dnsWatchIdlePollInterval)
		}
	}
}

func dnsWatchWakeNeedsScan(currentSignature string, lastSignature string, now time.Time, nextScanAt time.Time) bool {
	return currentSignature != lastSignature || !now.Before(nextScanAt)
}

func dnsWatchItemsSignature(items []dnsWatchItem) string {
	keys := make([]string, 0, len(items))
	for _, item := range items {
		host := normalizeDNSWatchHost(item.Host)
		if host == "" {
			continue
		}
		keys = append(keys, strings.ToLower(host)+"\x00"+strings.TrimSpace(item.Scope)+"\x00"+strconv.Itoa(item.RefID))
	}
	slices.Sort(keys)
	return strings.Join(keys, "\x01")
}

func wakeHeartbeatForPendingDNS() bool {
	if !hasPendingDNSChanges() {
		return false
	}
	wakeHeartbeat()
	return true
}

func updateDNSWatch(items []dnsWatchItem) bool {
	return updateDNSWatchWithLookupAt(items, lookupDNSWatchIPs, time.Now())
}

func updateDNSWatchWithLookupAt(items []dnsWatchItem, lookup func(string) []string, now time.Time) bool {
	dnsWatchScanMu.Lock()
	defer dnsWatchScanMu.Unlock()

	watched := map[string]string{}
	watchedItems := map[string][]dnsWatchItem{}
	for _, item := range items {
		host := normalizeDNSWatchHost(item.Host)
		if host == "" {
			continue
		}
		item.Host = host
		key := strings.ToLower(host)
		watched[key] = host
		watchedItems[key] = append(watchedItems[key], item)
	}

	resolved := map[string][]string{}
	for key, host := range watched {
		if ips := lookup(host); len(ips) > 0 {
			resolved[key] = ips
		}
	}

	dnsWatchMu.Lock()
	defer dnsWatchMu.Unlock()

	nextSnapshot := map[string][]string{}
	for key, oldIPs := range dnsWatchSnapshot {
		if _, ok := watched[key]; ok && len(oldIPs) > 0 {
			nextSnapshot[key] = append([]string(nil), oldIPs...)
		}
	}
	nextRetiredSnapshots := map[string]dnsWatchRetiredSnapshot{}
	for key, retired := range dnsWatchRetiredSnapshots {
		if _, ok := watched[key]; ok && len(retired.IPs) > 0 && now.Sub(retired.ReplacedAt) < dnsRollbackHoldDown {
			nextRetiredSnapshots[key] = dnsWatchRetiredSnapshot{
				IPs:        append([]string(nil), retired.IPs...),
				ReplacedAt: retired.ReplacedAt,
			}
		}
	}

	nextCandidates := map[string]dnsWatchCandidate{}
	var reports []dnsChangeReport
	pendingConfirmation := false
	for key, host := range watched {
		ips := resolved[key]
		if len(ips) == 0 {
			continue
		}
		oldIPs, hadOld := dnsWatchSnapshot[key]
		if !hadOld || len(oldIPs) == 0 {
			nextSnapshot[key] = append([]string(nil), ips...)
			continue
		}
		if sameStringSlice(oldIPs, ips) {
			nextSnapshot[key] = append([]string(nil), oldIPs...)
			continue
		}
		if retired, ok := nextRetiredSnapshots[key]; ok && sameStringSlice(retired.IPs, ips) {
			nextSnapshot[key] = append([]string(nil), oldIPs...)
			continue
		}

		// Recursive DNS caches can briefly alternate between the retired and
		// current DDNS value. Keep serving the stable snapshot until the new
		// answer has remained consistent across both polls and elapsed time.
		candidate := dnsWatchCandidates[key]
		if sameStringSlice(candidate.IPs, ips) {
			candidate.Confirmations++
		} else {
			candidate = dnsWatchCandidate{
				IPs:           append([]string(nil), ips...),
				Confirmations: 1,
				FirstSeen:     now,
			}
		}
		if candidate.Confirmations < dnsChangeConfirmations || now.Sub(candidate.FirstSeen) < dnsChangeConfirmationWindow {
			nextCandidates[key] = candidate
			pendingConfirmation = true
			nextSnapshot[key] = append([]string(nil), oldIPs...)
			continue
		}

		nextSnapshot[key] = append([]string(nil), ips...)
		nextRetiredSnapshots[key] = dnsWatchRetiredSnapshot{
			IPs:        append([]string(nil), oldIPs...),
			ReplacedAt: now,
		}
		refs := watchedItems[key]
		if len(refs) == 0 {
			refs = []dnsWatchItem{{Host: host}}
		}
		for _, item := range refs {
			reports = append(reports, dnsChangeReport{
				Host:  host,
				Scope: item.Scope,
				RefID: item.RefID,
				Old:   append([]string(nil), oldIPs...),
				New:   append([]string(nil), ips...),
			})
		}
	}

	dnsWatchSnapshot = nextSnapshot
	dnsWatchCandidates = nextCandidates
	dnsWatchRetiredSnapshots = nextRetiredSnapshots
	if len(reports) > 0 {
		appendPendingDNSChangesLocked(reports)
	}
	return pendingConfirmation || len(reports) > 0
}

func appendPendingDNSChangesLocked(changes []dnsChangeReport) {
	if len(changes) == 0 {
		return
	}
	pendingDNSChanges = compactDNSChangeReports(append(pendingDNSChanges, changes...))
}

func compactDNSChangeReports(changes []dnsChangeReport) []dnsChangeReport {
	if len(changes) == 0 {
		return nil
	}
	seen := map[string]bool{}
	reversed := make([]dnsChangeReport, 0, min(len(changes), maxPendingDNSChanges))
	for i := len(changes) - 1; i >= 0 && len(reversed) < maxPendingDNSChanges; i-- {
		key := dnsChangeReportKey(changes[i])
		if seen[key] {
			continue
		}
		seen[key] = true
		reversed = append(reversed, changes[i])
	}
	slices.Reverse(reversed)
	return reversed
}

func dnsChangeReportKey(change dnsChangeReport) string {
	return strings.ToLower(strings.TrimSpace(change.Host)) + "\x00" + strings.TrimSpace(change.Scope) + "\x00" + strconv.Itoa(change.RefID)
}

func normalizeDNSWatchHost(raw string) string {
	host := strings.TrimSpace(raw)
	if host == "" || len(host) > 253 || net.ParseIP(host) != nil {
		return ""
	}
	host = strings.TrimSuffix(host, ".")
	if host == "" || !dnsWatchHostPattern.MatchString(host) {
		return ""
	}
	return host
}

func lookupDNSWatchIPs(host string) []string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip", host)
	if err != nil {
		return nil
	}
	values := make([]string, 0, len(ips))
	seen := map[string]bool{}
	for _, ip := range ips {
		if ip == nil {
			continue
		}
		value := ip.String()
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		values = append(values, value)
	}
	slices.Sort(values)
	return values
}

func sameStringSlice(a, b []string) bool { return slices.Equal(a, b) }
