import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "../../i18n";
import { HostDeleteUninstallControl, resolveHostDeletePayload } from "./HostDeleteDialog";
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

test("formatBytes handles non-finite values", () => {
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), "0 B");
  assert.equal(formatBytes(Number.NaN), "0 B");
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
