import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpLink } from "@trpc/client";
import superjson from "superjson";
import { PulseIcon } from "@phosphor-icons/react";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "../../i18n";
import { trpc } from "../../lib/trpc";
import { TooltipProvider } from "../ui/tooltip";
import { HostTrafficSummaryCard, HostListFlowPair, HostTableNameCell } from "../../pages/Hosts";
import { HostAgentTrafficCards } from "./HostAgentInfoDialog";
import HostCard from "./HostCard";
import { HostDeleteUninstallControl, resolveHostDeletePayload } from "./HostDeleteDialog";
import { formatBytesInGB } from "../../lib/formatBytes";
import { formatBytes, formatHostPortRange, metricUsageIndicatorClass } from "./hostDisplay";

test("metricUsageIndicatorClass uses Kumo brand blue when online and neutral when offline", () => {
  assert.equal(metricUsageIndicatorClass(true), "bg-kumo-brand");
  assert.equal(metricUsageIndicatorClass(false), "bg-kumo-interact");
  assert.doesNotMatch(metricUsageIndicatorClass(true), /emerald|amber|red/);
});

test("formatBytes clamps values at the largest supported unit", () => {
  assert.equal(formatBytes(1024 ** 5), "1 PB");
  assert.equal(formatBytes(1024 ** 6), "1024 PB");
});

test("formatBytes handles non-finite and sub-byte values, and formatBytesInGB formats quotas", () => {
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), "0 B");
  assert.equal(formatBytes(Number.NaN), "0 B");
  assert.equal(formatBytes(0.4), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytesInGB(0), "0 GB");
  assert.equal(formatBytesInGB(Number.NaN), "0 GB");
  assert.equal(formatBytesInGB(1.5 * 1024 ** 3), "1.5 GB");
});

test("formatHostPortRange formats range, allowlist, and unrestricted hosts", () => {
  assert.equal(formatHostPortRange({ portRangeStart: 10000, portRangeEnd: 20000 }), "10000-20000");
  assert.equal(formatHostPortRange({ portRangeStart: 10000, portRangeEnd: 20000, portAllowlist: "443,8443" }), "10000-20000 (+443,8443)");
  assert.equal(formatHostPortRange({ portAllowlist: "443" }), "443");
  assert.equal(formatHostPortRange({}), "不限");
});

test("resolveHostDeletePayload enables remote Agent uninstall only for online hosts with toggle checked", () => {
  assert.deepEqual(
    resolveHostDeletePayload({
      hostId: 7,
      online: true,
      offlineCleanup: false,
      confirmOfflineCleanup: false,
      uninstallRemoteAgent: true,
    }),
    { id: 7, confirmOfflineCleanup: false, uninstallAgent: true },
  );
  assert.deepEqual(
    resolveHostDeletePayload({
      hostId: 7,
      online: true,
      offlineCleanup: false,
      confirmOfflineCleanup: false,
      uninstallRemoteAgent: false,
    }),
    { id: 7, confirmOfflineCleanup: false, uninstallAgent: false },
  );
  assert.deepEqual(
    resolveHostDeletePayload({
      hostId: 8,
      online: false,
      offlineCleanup: true,
      confirmOfflineCleanup: true,
      uninstallRemoteAgent: true,
    }),
    { id: 8, confirmOfflineCleanup: true, uninstallAgent: false },
  );
});

test("HostDeleteUninstallControl renders bilingual online switch states and offline manual --uninstall note", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("en");
    await initializeLanguage();

    const onlineEnabledHtml = renderToStaticMarkup(
      React.createElement(HostDeleteUninstallControl, {
        online: true,
        offlineCleanup: false,
        uninstallRemoteAgent: true,
        onUninstallRemoteAgentChange: () => {},
      }),
    );
    assert.match(onlineEnabledHtml, /Also thoroughly uninstall Agent on remote host/);
    assert.match(onlineEnabledHtml, /system service/);
    assert.match(onlineEnabledHtml, /coexisting panel instances/);
    assert.doesNotMatch(onlineEnabledHtml, /\p{Script=Han}/u);

    const onlineDisabledHtml = renderToStaticMarkup(
      React.createElement(HostDeleteUninstallControl, {
        online: true,
        offlineCleanup: false,
        uninstallRemoteAgent: false,
        onUninstallRemoteAgentChange: () => {},
      }),
    );
    assert.match(onlineDisabledHtml, /Remote uninstall disabled/);
    assert.doesNotMatch(onlineDisabledHtml, /\p{Script=Han}/u);

    const offlineIdleHtml = renderToStaticMarkup(
      React.createElement(HostDeleteUninstallControl, {
        online: false,
        offlineCleanup: false,
        uninstallRemoteAgent: true,
        onUninstallRemoteAgentChange: () => {},
      }),
    );
    assert.match(offlineIdleHtml, /--uninstall/);
    assert.doesNotMatch(offlineIdleHtml, /\p{Script=Han}/u);

    const offlineWithCleanupWarningHtml = renderToStaticMarkup(
      React.createElement(HostDeleteUninstallControl, {
        online: false,
        offlineCleanup: true,
        uninstallRemoteAgent: true,
        onUninstallRemoteAgentChange: () => {},
      }),
    );
    assert.equal(offlineWithCleanupWarningHtml, "");

    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const zhHtml = renderToStaticMarkup(
      React.createElement(HostDeleteUninstallControl, {
        online: true,
        offlineCleanup: false,
        uninstallRemoteAgent: true,
        onUninstallRemoteAgentChange: () => {},
      }),
    );
    assert.match(zhHtml, /同时彻底卸载远端主机上的 Agent/);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("HostCard renders 入向 / 出向 labels and aligned directional icons in zh-CN and en", async () => {
  const previous = getLanguagePreference();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = trpc.createClient({
    links: [httpLink({ url: "http://unused.test/api/trpc", transformer: superjson })],
  });

  const sampleHost = {
    id: 42,
    name: "edge-node-01",
    ip: "203.0.113.10",
    ipv4: "203.0.113.10",
    isOnline: true,
    agentVersion: "1.4.2",
    osInfo: "Ubuntu 24.04",
    memoryTotal: 8 * 1024 ** 3,
    portRangeStart: 10000,
    portRangeEnd: 20000,
  };
  const sampleMetrics = [
    {
      cpuUsage: 24,
      memoryUsage: 51,
      memoryUsed: 4 * 1024 ** 3,
      networkIn: 1024 ** 3 * 12,
      networkOut: 1024 ** 3 * 5,
      networkInRate: 1024 * 512,
      networkOutRate: 1024 * 256,
      uptime: 86400,
    },
  ];

  const renderCard = () => {
    const card = React.createElement(HostCard, {
      host: sampleHost,
      metrics: sampleMetrics,
      isAdmin: true,
      canUpgrade: false,
      refreshInterval: false,
      onEdit: () => {},
      onDelete: () => {},
      onUpgrade: () => {},
    });
    const tooltipTree = React.createElement(TooltipProvider, { children: card });
    const queryTree = React.createElement(QueryClientProvider, { client: queryClient, children: tooltipTree });
    return renderToStaticMarkup(
      React.createElement(trpc.Provider, { client, queryClient, children: queryTree }),
    );
  };

  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const zhHtml = renderCard();
    assert.match(zhHtml, /实时速率/);
    assert.match(zhHtml, /累计流量/);
    assert.equal((zhHtml.match(/>入向<\/span>/g) || []).length, 2);
    assert.equal((zhHtml.match(/>出向<\/span>/g) || []).length, 2);
    assert.equal((zhHtml.match(/text-chart-1/g) || []).length, 2);
    assert.equal((zhHtml.match(/text-chart-2/g) || []).length, 2);
    assert.match(zhHtml, /text-\[11px\] text-muted-foreground/);
    assert.match(zhHtml, /text-right font-medium tabular-nums/);
    assert.match(zhHtml, /12 GB/);
    assert.match(zhHtml, /5 GB/);

    const selectableHtml = renderToStaticMarkup(
      React.createElement(trpc.Provider, {
        client,
        queryClient,
        children: React.createElement(QueryClientProvider, {
          client: queryClient,
          children: React.createElement(TooltipProvider, {
            children: React.createElement(HostCard, {
              host: sampleHost,
              metrics: sampleMetrics,
              isAdmin: true,
              canUpgrade: false,
              refreshInterval: false,
              onSelect: () => {},
              onInstallCommand: () => {},
              onEdit: () => {},
              onDelete: () => {},
              onUpgrade: () => {},
              dragHandle: React.createElement("button", { type: "button", "aria-label": "拖动排序" }, "drag"),
            }),
          }),
        }),
      }),
    );
    assert.doesNotMatch(selectableHtml, /data-theme-host-card="true"[^>]*role="button"|role="button"[^>]*data-theme-host-card="true"/, "HostCard shell must not nest interactive buttons inside role=button");
    assert.match(selectableHtml, /<button[^>]*type="button"[^>]*title="edge-node-01"[^>]*>edge-node-01<\/button>/, "HostCard exposes a non-nested keyboard button for card inspection");
    assert.match(selectableHtml, /role="progressbar"[^>]*aria-label="CPU"/);
    assert.match(selectableHtml, /role="progressbar"[^>]*aria-label="内存"/);

    setLanguagePreference("en");
    await initializeLanguage();
    const enHtml = renderCard();
    assert.match(enHtml, /Live Speed/);
    assert.match(enHtml, /Total Traffic/);
    assert.equal((enHtml.match(/>Inbound<\/span>/g) || []).length, 2);
    assert.equal((enHtml.match(/>Outbound<\/span>/g) || []).length, 2);
    assert.equal((enHtml.match(/text-chart-1/g) || []).length, 2);
    assert.equal((enHtml.match(/text-chart-2/g) || []).length, 2);
    assert.doesNotMatch(enHtml, /\p{Script=Han}/u);
  } finally {
    queryClient.clear();
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("HostTrafficSummaryCard, HostListFlowPair, and HostAgentTrafficCards keep inbound/outbound layout consistent in zh-CN and en", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();

    const summaryZh = renderToStaticMarkup(
      React.createElement(HostTrafficSummaryCard, {
        title: "全网实时速率",
        inValue: "12.5 MB/s",
        outValue: "8.2 MB/s",
        icon: PulseIcon,
        cacheKey: "test.hosts.speed",
        animated: false,
      }),
    );
    assert.match(summaryZh, /h-full p-4/);
    assert.match(summaryZh, /grid-cols-2 gap-3 divide-x divide-kumo-hairline/);
    assert.match(summaryZh, /bg-chart-1\/12 text-chart-1/);
    assert.match(summaryZh, /bg-chart-2\/12 text-chart-2/);
    assert.match(summaryZh, />入向<\/span>/);
    assert.match(summaryZh, />出向<\/span>/);

    const flowPairHtml = renderToStaticMarkup(
      React.createElement(HostListFlowPair, {
        inValue: "1.02 GB",
        outValue: "837.91 MB",
        inTitle: "Inbound: 1.02 GB",
        outTitle: "Outbound: 837.91 MB",
      }),
    );
    assert.match(flowPairHtml, /w-\[7\.25rem\] max-w-full flex-col gap-1/);
    assert.match(flowPairHtml, /text-chart-1/);
    assert.match(flowPairHtml, /text-chart-2/);
    assert.match(flowPairHtml, /1\.02 GB/);
    assert.match(flowPairHtml, /837\.91 MB/);

    const dialogTrafficZh = renderToStaticMarkup(
      React.createElement(HostAgentTrafficCards, {
        speedIn: "512 KB/s",
        speedOut: "256 KB/s",
        totalIn: "12 GB",
        totalOut: "5 GB",
      }),
    );
    assert.equal((dialogTrafficZh.match(/>入向<\/span>/g) || []).length, 2);
    assert.equal((dialogTrafficZh.match(/>出向<\/span>/g) || []).length, 2);
    assert.doesNotMatch(dialogTrafficZh, />下行<|>上行</);
    assert.equal((dialogTrafficZh.match(/text-chart-1/g) || []).length, 2);
    assert.equal((dialogTrafficZh.match(/text-chart-2/g) || []).length, 2);

    setLanguagePreference("en");
    await initializeLanguage();

    const summaryEn = renderToStaticMarkup(
      React.createElement(HostTrafficSummaryCard, {
        title: "Network Live Speed",
        inValue: "12.5 MB/s",
        outValue: "8.2 MB/s",
        icon: PulseIcon,
        cacheKey: "test.hosts.speed",
        animated: false,
      }),
    );
    assert.match(summaryEn, />Inbound<\/span>/);
    assert.match(summaryEn, />Outbound<\/span>/);
    assert.doesNotMatch(summaryEn, /\p{Script=Han}/u);

    const dialogTrafficEn = renderToStaticMarkup(
      React.createElement(HostAgentTrafficCards, {
        speedIn: "512 KB/s",
        speedOut: "256 KB/s",
        totalIn: "12 GB",
        totalOut: "5 GB",
      }),
    );
    assert.equal((dialogTrafficEn.match(/>Inbound<\/span>/g) || []).length, 2);
    assert.equal((dialogTrafficEn.match(/>Outbound<\/span>/g) || []).length, 2);
    assert.doesNotMatch(dialogTrafficEn, /\p{Script=Han}/u);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("HostTableNameCell left-aligns host names with a balanced icon badge and online/offline styling", () => {
  const onlineHtml = renderToStaticMarkup(
    React.createElement(HostTableNameCell, {
      host: { id: 1, name: "HK-BGP-01", isOnline: true },
    }),
  );
  assert.match(onlineHtml, /justify-start/);
  assert.match(onlineHtml, /text-left/);
  assert.match(onlineHtml, /flex-1 truncate/);
  assert.match(onlineHtml, /pearl-icon-badge/);
  assert.match(onlineHtml, /text-primary/);
  assert.match(onlineHtml, /title="HK-BGP-01"/);
  assert.match(onlineHtml, />HK-BGP-01<\/span>/);
  assert.doesNotMatch(onlineHtml, /justify-center/);

  const offlineHtml = renderToStaticMarkup(
    React.createElement(HostTableNameCell, {
      host: { id: 2, name: "US-LAX-Backup", isOnline: false },
    }),
  );
  assert.match(offlineHtml, /text-kumo-subtle opacity-60/);
  assert.match(offlineHtml, /title="US-LAX-Backup"/);
  assert.doesNotMatch(offlineHtml, /justify-center/);
});
