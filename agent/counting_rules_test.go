package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestCountingRuleModesSeparateNativeKernelAndProcessCounters(t *testing.T) {
	nativeNft := fmt.Sprint(countingRuleModeForForwardType("NFTABLES"))
	kernelDNAT := fmt.Sprint(countingRuleModeForForwardType("iptables"))
	process := fmt.Sprint(countingRuleModeForForwardType("gost"))

	for name, mode := range map[string]string{
		"nftables": nativeNft,
		"iptables": kernelDNAT,
		"process":  process,
	} {
		if strings.TrimSpace(mode) == "" {
			t.Fatalf("%s counting mode is empty", name)
		}
	}
	if nativeNft == process || kernelDNAT == process || nativeNft == kernelDNAT {
		t.Fatalf("counting modes collapse incompatible layouts: nftables=%q iptables=%q process=%q", nativeNft, kernelDNAT, process)
	}
	if fmt.Sprint(countingRuleModeForForwardType("realm")) != process ||
		fmt.Sprint(countingRuleModeForForwardType("socat")) != process ||
		fmt.Sprint(countingRuleModeForForwardType("guard")) != process {
		t.Fatalf("process forwarders must share the listener counting layout, got gost=%q realm=%q socat=%q guard=%q",
			process,
			fmt.Sprint(countingRuleModeForForwardType("realm")),
			fmt.Sprint(countingRuleModeForForwardType("socat")),
			fmt.Sprint(countingRuleModeForForwardType("guard")),
		)
	}
}

func TestCountingChainSignatureIncludesLayoutAndForwardType(t *testing.T) {
	base := runningRule{
		RuleID:      60,
		SourcePort:  22022,
		TargetIP:    "203.0.113.10",
		TargetPort:  443,
		Protocol:    "tcp",
		ForwardType: "gost",
	}
	baseSignature := countingChainRuleSignature(base)
	if baseSignature == countingChainRuleSignature(runningRule{
		RuleID:      base.RuleID,
		SourcePort:  base.SourcePort,
		TargetIP:    base.TargetIP,
		TargetPort:  base.TargetPort,
		Protocol:    base.Protocol,
		ForwardType: "iptables",
	}) {
		t.Fatal("counting signature did not change when the forward type changed")
	}
	legacySignature := fmt.Sprintf("%d|%s|%d|%s", base.SourcePort, base.TargetIP, base.TargetPort, base.Protocol)
	if baseSignature == legacySignature {
		t.Fatal("counting signature still uses the pre-layout-version format")
	}
	changedTarget := base
	changedTarget.TargetIP = "198.51.100.20"
	changedTarget.TargetPort = 8443
	if baseSignature != countingChainRuleSignature(changedTarget) {
		t.Fatal("process counting signature changed with an unrelated DNS target change")
	}
	kernel := base
	kernel.ForwardType = "iptables"
	kernelChangedTarget := kernel
	kernelChangedTarget.TargetIP = "198.51.100.20"
	if countingChainRuleSignature(kernel) == countingChainRuleSignature(kernelChangedTarget) {
		t.Fatal("kernel counting signature ignored its DNAT target")
	}
}

func TestCountingRepairCacheDoesNotQueueAnUnchangedRule(t *testing.T) {
	rule := runningRule{
		RuleID:      70,
		SourcePort:  22022,
		TargetIP:    "203.0.113.10",
		TargetPort:  443,
		Protocol:    "tcp",
		ForwardType: "gost",
	}
	key := fmt.Sprint(rule.SourcePort)

	countingChainMu.Lock()
	previousSignatures := countingChainSignatures
	previousCheckedAt := countingChainCheckedAt
	previousPending := countingChainRepairPending
	previousQueue := countingChainRepairQueue
	countingChainSignatures = map[string]string{key: countingChainRuleSignature(rule)}
	countingChainCheckedAt = map[string]time.Time{key: time.Now()}
	countingChainRepairPending = map[string]bool{}
	countingChainRepairQueue = make(chan runningRule, 1)
	countingChainMu.Unlock()
	t.Cleanup(func() {
		countingChainMu.Lock()
		countingChainSignatures = previousSignatures
		countingChainCheckedAt = previousCheckedAt
		countingChainRepairPending = previousPending
		countingChainRepairQueue = previousQueue
		countingChainMu.Unlock()
	})

	ensureCountingChainsIfNeeded(rule)
	if got := len(countingChainRepairQueue); got != 0 {
		t.Fatalf("unchanged counting rule queued %d repair jobs", got)
	}
}
