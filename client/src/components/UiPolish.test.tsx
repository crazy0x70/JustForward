import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { httpLink } from "@trpc/client";
import superjson from "superjson";
import { Router } from "wouter";
import { ThemeProvider } from "@/contexts/ThemeContext";
import { trpc } from "@/lib/trpc";
import {
  clearRuleTrafficStatCaches,
  formatTrafficMultiplierInput,
  isTunnelRuleProtocolSupported,
  resolveAllowedForwardTypes,
  resolveEditRuleRouteState,
  resolveResetTrafficAffectedRuleIds,
  tunnelRuleForwardType,
} from "@/lib/rulePageHelpers";
import { isPanelUpgradeStartPending } from "@/lib/panelUpgrade";
import { getExpiryStatus } from "@/pages/Home";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConfirmDialogProvider } from "@/components/ui/confirm-dialog";
import DashboardLayout from "./DashboardLayout";
import PanelStartView from "./PanelStartView";
import HostCard from "./hosts/HostCard";
import OperationsPeriodSummary from "./OperationsPeriodSummary";
import HostViewSelect from "./hosts/HostViewSelect";
import OperationsRanking from "./OperationsRanking";
import { IconMorph, IconSwitch } from "./ui/icon-switch";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "@/i18n";

test("operations period describes the applied single day or range in both languages", async () => {
  const previous = getLanguagePreference();
  try {
    for (const language of ["zh-CN", "en"] as const) {
      setLanguagePreference(language);
      await initializeLanguage();
      const day = renderToStaticMarkup(<OperationsPeriodSummary from="2026-11-09" to="2026-11-09" />);
      const range = renderToStaticMarkup(<OperationsPeriodSummary from="2026-10-11" to="2026-11-09" />);
      assert.equal((day.match(/2026\/11\/09/g) || []).length, 1);
      assert.match(range, /2026\/10\/11 – 2026\/11\/09/);
      assert.doesNotMatch(day, /最近 30 天|Last 30 days/);
      if (language === "en") assert.doesNotMatch(day + range, /\p{Script=Han}/u);
      for (const value of ["card", "table"] as const) {
        const view = renderToStaticMarkup(<HostViewSelect value={value} onChange={() => {}} />);
        assert.match(view, /role="group"/);
        assert.doesNotMatch(view, /role="combobox"/);
        assert.equal((view.match(/<button\b/g) || []).length, 2);
        assert.equal((view.match(/aria-pressed="true"/g) || []).length, 1);
        assert.match(view, /aria-label="(?:视图|View)"/);
        assert.match(view, /h-4 w-4 shrink-0/);
        assert.doesNotMatch(view, /紧凑卡片|Compact cards/);
        if (language === "en") assert.doesNotMatch(view, /\p{Script=Han}/u);
      }
    }
  } finally { setLanguagePreference(previous); await initializeLanguage(); }
  const operations = readFileSync("client/src/pages/Operations.tsx", "utf8");
  assert.match(operations, /<OperationsPeriodSummary \{\.\.\.dates\} \/>/);
  assert.match(operations, /const scopedDates = \{ \.\.\.dates, userId: scopeUserId \}/);
  assert.match(operations, /实时状态，不随日期范围变化/);
  assert.doesNotMatch(operations, /中国来源分布|来源采集状态|OperationsChinaMap|OperationsSourceList/);
});

test("shared metrics and toolbars preserve readability without animating layout", () => {
  const css = readFileSync("client/src/index.css", "utf8");
  assert.match(css, /\.pearl-metric-label[^}]+font-size: 0?\.75rem/);
  assert.match(css, /\.pearl-metric-value[^}]+font-variant-numeric: tabular-nums/);
  assert.match(css, /\.pearl-toolbar :is\([^}]+height: 36px/);
  assert.match(css, /@media \(max-width: 767px\) and \(pointer: coarse\)[\s\S]+height: 44px/);
  const feedback = css.match(/--pearl-card-feedback-transition:([^;]+);/)?.[1];
  assert.ok(feedback);
  assert.doesNotMatch(feedback, /(?:min-)?height|width|margin/);
  const rules = readFileSync("client/src/pages/Rules.tsx", "utf8");
  const start = rules.indexOf("{/* 转发流量汇总 */}");
  const summary = rules.slice(start, rules.indexOf("{selectedRuleIds.length > 0 &&", start));
  assert.doesNotMatch(summary, /text-\[(?:8|9|10)px\]|gradient|stagger-card/);
  assert.equal((summary.match(/fallbackCacheKeys=/g) || []).length, 6);
  assert.equal((summary.match(/mirrorCacheKeys=/g) || []).length, 6);
  const hosts = readFileSync("client/src/pages/Hosts.tsx", "utf8");
  assert.match(hosts, /<HostViewSelect value=\{viewMode\} onChange=\{handleViewModeChange\}/);
});

test("dashboard topbar shows only language and theme controls while SidebarFooter retains account identity", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(getQueryKey(trpc.auth.me, undefined, "query"), {
      id: 1,
      username: "ops_admin",
      name: "Ops Admin",
      role: "admin",
      avatar: null,
    });
    queryClient.setQueryData(getQueryKey(trpc.system.publicInfo, undefined, "query"), {
      siteTitle: "JustForward",
      siteLogoDataUrl: null,
    });
    queryClient.setQueryData(getQueryKey(trpc.system.getSettings, undefined, "query"), {
      updateAutoCheckEnabled: false,
    });
    const client = trpc.createClient({ links: [httpLink({ url: "http://unused.test/api/trpc", transformer: superjson })] });

    const html = renderToStaticMarkup(
      <trpc.Provider client={client} queryClient={queryClient}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider defaultTheme="light">
            <TooltipProvider>
              <Router ssrPath="/">
                <DashboardLayout>
                  <p>Workspace body</p>
                </DashboardLayout>
              </Router>
            </TooltipProvider>
          </ThemeProvider>
        </QueryClientProvider>
      </trpc.Provider>,
    );

    const topbarActionsMatch = html.match(/<div class="pearl-topbar-actions">([\s\S]*?)<\/div><\/header>/);
    assert.ok(topbarActionsMatch, "expected .pearl-topbar-actions inside desktop header");
    const topbarActionsHtml = topbarActionsMatch[1];
    assert.match(topbarActionsHtml, /data-language-selector/);
    assert.match(topbarActionsHtml, /data-theme-switcher/);
    assert.doesNotMatch(topbarActionsHtml, /Ops Admin|ops_admin/);

    const userMenuTriggerMatch = html.match(/<button[^>]*data-user-menu-trigger=""[\s\S]*?<\/button>/);
    assert.ok(userMenuTriggerMatch, "expected data-user-menu-trigger in SidebarFooter");
    assert.match(userMenuTriggerMatch[0], /Ops Admin/);
    assert.doesNotMatch(html, /glass-surface/);

    queryClient.clear();
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("host card and panel version surfaces format dev without v prefix and semver with single v prefix", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = trpc.createClient({ links: [httpLink({ url: "http://unused.test/api/trpc", transformer: superjson })] });

    const renderHost = (agentVersion: string | null) => renderToStaticMarkup(
      <trpc.Provider client={client} queryClient={queryClient}>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <HostCard
              host={{
                id: 1,
                name: "ubuntu-agent-1",
                ip: "192.168.139.220",
                isOnline: true,
                agentVersion,
              }}
              isAdmin={true}
              canUpgrade={false}
              refreshInterval={false}
              onSelect={() => {}}
              onInstallCommand={() => {}}
              onEdit={() => {}}
              onDelete={() => {}}
              onUpgrade={() => {}}
            />
          </TooltipProvider>
        </QueryClientProvider>
      </trpc.Provider>,
    );

    const devHostHtml = renderHost("dev");
    assert.match(devHostHtml, />dev<\/span>/);
    assert.doesNotMatch(devHostHtml, /vdev/i);

    const semverHostHtml = renderHost("1.2.3");
    assert.match(semverHostHtml, />v1\.2\.3<\/span>/);

    const prefixedSemverHtml = renderHost("v0.1.0-rc.1");
    assert.match(prefixedSemverHtml, />v0\.1\.0-rc\.1<\/span>/);
    assert.doesNotMatch(prefixedSemverHtml, /vv0\.1\.0-rc\.1/);

    const emptyHostHtml = renderHost("");
    assert.match(emptyHostHtml, /未上报/);

    for (const file of [
      "client/src/components/DashboardLayout.tsx",
      "client/src/components/LoginLayout.tsx",
      "client/src/components/hosts/HostCard.tsx",
      "client/src/components/hosts/HostAgentInfoDialog.tsx",
      "client/src/pages/Hosts.tsx",
      "client/src/pages/Settings.tsx",
    ]) {
      const src = readFileSync(file, "utf8");
      assert.match(src, /formatVersionLabel/, file);
      assert.doesNotMatch(src, /`v\$\{[^}]*[Vv]ersion/, file);
    }

    queryClient.clear();
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("UI polish enforces transform-driven progress bars, filter: blur(3px) icon transitions, and CSS gap hit-area bridges", () => {
  const rankingHtml = renderToStaticMarkup(
    <OperationsRanking title="Top Hosts" rows={[{ id: 1, name: "HK-1", bytesIn: 250, bytesOut: 250 }, { id: 2, name: "US-1", bytesIn: 500, bytesOut: 500 }]} />,
  );
  assert.match(rankingHtml, /translateX\(-50%\)/);
  assert.match(rankingHtml, /translateX\(-0%\)/);
  assert.doesNotMatch(rankingHtml, /style="width:/);

  const switchHtml = renderToStaticMarkup(
    <IconSwitch active={true} activeIcon={<svg data-icon="moon" />} inactiveIcon={<svg data-icon="sun" />} />,
  );
  assert.match(switchHtml, /pearl-icon-switch/);
  assert.match(switchHtml, /data-active="false"[^>]*><svg data-icon="sun"/);
  assert.match(switchHtml, /data-active="true"[^>]*><svg data-icon="moon"/);

  const morphHtml = renderToStaticMarkup(
    <IconMorph activeKey="done" items={[{ key: "running", icon: <svg data-icon="spin" /> }, { key: "done", icon: <svg data-icon="check" /> }]} />,
  );
  assert.match(morphHtml, /data-active="false"[^>]*><svg data-icon="spin"/);
  assert.match(morphHtml, /data-active="true"[^>]*><svg data-icon="check"/);

  const css = readFileSync("client/src/index.css", "utf8");
  assert.match(css, /\.pearl-icon-switch-slot\[data-active="false"\][^}]*filter:\s*blur\(3px\)/);
  assert.match(css, /\[data-sidebar="menu"\]\s*>\s*\[data-sidebar="menu-item"\]:not\(:first-child\)\s*>\s*\[data-sidebar="menu-button"\]::before/);
  assert.match(css, /\[data-hit-gap-col\]\s*>\s*\.action-menu-item:not\(:first-child\)::before/);
  assert.match(css, /\.pearl-select-list\s*>\s*\.pearl-select-item:not\(:first-child\)::before/);
  assert.match(css, /\.pearl-tabs-list\s*>\s*\[role="tab"\]:not\(:first-of-type\)::before/);
  assert.match(css, /\[data-history-day-strip="true"\]\s*>\s*button:not\(:first-child\)::before/);
  assert.match(css, /\[data-hit-gap-row\]\s*>\s*button:not\(:first-child\)::before/);

  const sidebarSrc = readFileSync("client/src/components/ui/sidebar.tsx", "utf8");
  const menuBtnBlock = sidebarSrc.slice(sidebarSrc.indexOf("const sidebarMenuButtonVariants"), sidebarSrc.indexOf("const SidebarMenuButton"));
  assert.doesNotMatch(menuBtnBlock, /\boverflow-hidden\b/, "SidebarMenuButton must not clip ::before gap hit-area bridge");

  const daySelectorSrc = readFileSync("client/src/components/HistoryDaySelector.tsx", "utf8");
  const dayBtnLine = daySelectorSrc.match(/<button type="button" data-history-day=[\s\S]*?style=\{item\.partial/)?.[0] || "";
  assert.doesNotMatch(dayBtnLine, /\boverflow-hidden\b/, "HistoryDaySelector button must not clip ::before gap hit-area bridge");
});

test("personalization save buttons keep their labels and block duplicate section submissions", () => {
  const settings = readFileSync("client/src/pages/Settings.tsx", "utf8");
  const logoButton = settings.match(/<Button\s+type="button"\s+onClick=\{handleSaveLogo\}[\s\S]*?<\/Button>/)?.[0] || "";
  assert.match(logoButton, /disabled=\{compressingLogo \|\| isSavingPersonalization\("logo"\)\}/);
  assert.match(logoButton, /translateText\("保存 Logo"\)/);
  assert.doesNotMatch(logoButton, /\? translateText|保存中/);
  assert.match(settings, /if \(personalizationSaving\) return;/);
});

test("Settings removes session/network-test user switches, BackupRestore aligns inputs symmetrically, and sidebar hides network test from regular users", async () => {
  const settingsSrc = readFileSync("client/src/pages/Settings.tsx", "utf8");
  assert.doesNotMatch(settingsSrc, /登录会话配置|允许多设备在线|普通用户可见网络测试/);

  const backupSrc = readFileSync("client/src/components/settings/BackupRestoreSection.tsx", "utf8");
  const exportCard = backupSrc.slice(backupSrc.indexOf('translateText("备份导出")'), backupSrc.indexOf('translateText("备份恢复")'));
  const restoreCard = backupSrc.slice(backupSrc.indexOf('translateText("备份恢复")'), backupSrc.indexOf('translateText("数据库在线切换")'));
  assert.match(exportCard, /<div className="grid gap-3 sm:grid-cols-2">[\s\S]*备份密码（选填）[\s\S]*确认备份密码（选填）/);
  assert.match(restoreCard, /<div className="grid gap-3 sm:grid-cols-2">[\s\S]*备份文件[\s\S]*备份密码/);

  const previous = getLanguagePreference();
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const renderSidebarForRole = (role: "admin" | "user") => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queryClient.setQueryData(getQueryKey(trpc.auth.me, undefined, "query"), {
        id: role === "admin" ? 1 : 2,
        username: role === "admin" ? "ops_admin" : "normal_user",
        name: role === "admin" ? "Ops Admin" : "Normal User",
        role,
        avatar: null,
      });
      queryClient.setQueryData(getQueryKey(trpc.system.publicInfo, undefined, "query"), {
        siteTitle: "JustForward",
        siteLogoDataUrl: null,
      });
      queryClient.setQueryData(getQueryKey(trpc.system.getSettings, undefined, "query"), {
        updateAutoCheckEnabled: false,
      });
      const client = trpc.createClient({ links: [httpLink({ url: "http://unused.test/api/trpc", transformer: superjson })] });
      const html = renderToStaticMarkup(
        <trpc.Provider client={client} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider defaultTheme="light">
              <TooltipProvider>
                <Router ssrPath="/">
                  <DashboardLayout>
                    <p>Body</p>
                  </DashboardLayout>
                </Router>
              </TooltipProvider>
            </ThemeProvider>
          </QueryClientProvider>
        </trpc.Provider>,
      );
      queryClient.clear();
      return html;
    };

    assert.match(renderSidebarForRole("admin"), /网络测试/);
    assert.doesNotMatch(renderSidebarForRole("user"), /网络测试/);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("Rules helpers enforce tunnel forwardType='gost', empty allowedForwardTypes='', and exact 10x-50x multiplier inputs", () => {
  // Defect #1: Realm and GOST tunnels must always send forwardType: "gost" to backend.
  for (const mode of ["tls", "wss", "ws", "tcp", "realm_tls", "realm_wss", "realm_ws", "realm_tcp", undefined, null]) {
    assert.equal(tunnelRuleForwardType({ mode }), "gost");
  }
  const rulesSrc = readFileSync("client/src/pages/Rules.tsx", "utf8");
  assert.doesNotMatch(rulesSrc, /function tunnelRuleForwardType\(/);
  assert.match(rulesSrc, /tunnelRuleForwardType\(/);
  assert.match(rulesSrc, /resolveAllowedForwardTypes\(/);

  // Defect #6: allowedForwardTypes: "" means none allowed, distinct from null/undefined (all allowed).
  assert.equal(resolveAllowedForwardTypes({ role: "admin", allowedForwardTypes: "" }).length, 5);
  assert.equal(resolveAllowedForwardTypes({ role: "user", allowedForwardTypes: null }).length, 5);
  assert.equal(resolveAllowedForwardTypes({ role: "user", allowedForwardTypes: undefined }).length, 5);
  assert.deepEqual(resolveAllowedForwardTypes({ role: "user", allowedForwardTypes: "" }), []);
  assert.deepEqual(resolveAllowedForwardTypes({ role: "user", allowedForwardTypes: "   " }), []);
  assert.deepEqual(resolveAllowedForwardTypes({ role: "user", allowedForwardTypes: ",,," }), []);
  assert.deepEqual(resolveAllowedForwardTypes({ role: "user", allowedForwardTypes: "unknown" }), []);
  assert.deepEqual(resolveAllowedForwardTypes({ role: "user", allowedForwardTypes: "realm, gost" }), ["realm", "gost"]);

  // Defect #3: 10x..50x multipliers must not be divided by 10 when opening edit dialogs.
  const cases: Array<[number, string]> = [
    [1, "0.01"],
    [10, "0.1"],
    [100, "1"],
    [150, "1.5"],
    [1000, "10"],
    [1050, "10.5"],
    [1005, "10.05"],
    [2000, "20"],
    [3000, "30"],
    [4000, "40"],
    [5000, "50"],
  ];
  for (const [stored, expected] of cases) {
    assert.equal(formatTrafficMultiplierInput(stored), expected, `stored=${stored}`);
  }
  for (const file of ["client/src/pages/ForwardGroups.tsx", "client/src/pages/Tunnels.tsx"]) {
    const src = readFileSync(file, "utf8");
    assert.match(src, /formatTrafficMultiplierInput\(/, file);
    assert.doesNotMatch(src, /String\(trafficMultiplierToInputValue\(/, file);
  }
});

test("Users permission dialog, Tunnels test lock, BackupRestore file reset, and .cnb.yml prerelease split guard regressions", () => {
  // Defect #2: Users.tsx clears trafficUserId on close, resyncs on reopen, invalidates permission caches, blocks Save on error, and awaits Promise.all.
  const usersSrc = readFileSync("client/src/pages/Users.tsx", "utf8");
  assert.match(usersSrc, /const closeTrafficSettings = \(\) => \{\s*setShowTrafficSettings\(false\);\s*setTrafficUserId\(null\);\s*\};/);
  assert.match(usersSrc, /\[showTrafficSettings, trafficUserId, userHostPerms\]/);
  assert.match(usersSrc, /\[showTrafficSettings, trafficUserId, userForwardGroupPerms\]/);
  assert.match(usersSrc, /\[showTrafficSettings, trafficUserId, userTunnelPerms\]/);
  assert.match(usersSrc, /utils\.users\.getHostPermissions\.invalidate\(\{\s*userId:\s*variables\.userId\s*\}\)/);
  assert.match(usersSrc, /utils\.users\.getForwardGroupPermissions\.invalidate\(\{\s*userId:\s*variables\.userId\s*\}\)/);
  assert.match(usersSrc, /utils\.users\.getTunnelPermissions\.invalidate\(\{\s*userId:\s*variables\.userId\s*\}\)/);
  assert.match(usersSrc, /await Promise\.all\(\[/);
  assert.match(usersSrc, /permissionDataError/);

  // Defect #9: Tunnels.tsx serializes tunnel connectivity tests and guards callbacks with a captured runId.
  const tunnelsSrc = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  assert.match(tunnelsSrc, /disabled=\{testingId !== null \|\| testMutation\.isPending\}/);
  assert.match(tunnelsSrc, /const runId = \+\+testPollRunRef\.current;/);
  assert.match(tunnelsSrc, /if \(testPollRunRef\.current !== runId\) return;/);

  // Defect #12: BackupRestoreSection resets stale backup state when cleared or rejected (> 50MB).
  const backupSrc = readFileSync("client/src/components/settings/BackupRestoreSection.tsx", "utf8");
  assert.match(backupSrc, /if \(!file\) \{\s*resetImportBackupFile\(false\);\s*return;\s*\}/);
  assert.match(backupSrc, /file\.size > 50 \* 1024 \* 1024\)\s*\{\s*resetImportBackupFile\(true\);/);
  assert.match(backupSrc, /fileInputRef\.current\.value = ""/);

  // Defect #4: .cnb.yml splits stable vs prerelease git:release stages accurately.
  const cnbYml = readFileSync(".cnb.yml", "utf8");
  assert.match(cnbYml, /name:\s*create-cnb-release-stable[\s\S]*?preRelease:\s*false[\s\S]*?latest:\s*true/);
  assert.match(cnbYml, /name:\s*create-cnb-release-prerelease[\s\S]*?preRelease:\s*true[\s\S]*?latest:\s*false/);
  const ifBlocks = Array.from(cnbYml.matchAll(/name:\s*(create-cnb-release-(?:stable|prerelease))\n\s+if:\s*\|\n((?:\s{12}[^\n]*\n)+)/g));
  assert.equal(ifBlocks.length, 2);
  const runIf = (script: string, tag: string) => {
    try {
      execFileSync("/bin/sh", ["-c", script], { env: { ...process.env, CNB_BRANCH: tag }, stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  };
  const stableScript = ifBlocks.find((m) => m[1] === "create-cnb-release-stable")![2];
  const prereleaseScript = ifBlocks.find((m) => m[1] === "create-cnb-release-prerelease")![2];
  assert.equal(runIf(stableScript, "v1.2.3"), true);
  assert.equal(runIf(prereleaseScript, "v1.2.3"), false);
  assert.equal(runIf(stableScript, "v1.2.3-rc.1"), false);
  assert.equal(runIf(prereleaseScript, "v1.2.3-rc.1"), true);
});

test("DashboardLayout and PanelStartView render a single <main> landmark and avoid idle spin animations", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();

    // Defect #13: PanelStartView must render exactly one <main> and keep <header> outside <main>.
    const startHtml = renderToStaticMarkup(<PanelStartView />);
    assert.equal((startHtml.match(/<main\b/g) || []).length, 1, "PanelStartView must not nest <main> landmarks");
    assert.doesNotMatch(startHtml, /<main\b[\s\S]*<header\b/, "PanelStartView <header> must sit outside <main>");

    const renderDashboard = (jobStatus: "idle" | "running") => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queryClient.setQueryData(getQueryKey(trpc.auth.me, undefined, "query"), {
        id: 1,
        username: "ops_admin",
        name: "Ops Admin",
        role: "admin",
        avatar: null,
      });
      queryClient.setQueryData(getQueryKey(trpc.system.publicInfo, undefined, "query"), {
        siteTitle: "JustForward",
        siteLogoDataUrl: null,
      });
      queryClient.setQueryData(getQueryKey(trpc.system.getSettings, undefined, "query"), {
        updateAutoCheckEnabled: false,
      });
      queryClient.setQueryData(getQueryKey(trpc.system.upgradeStatus, undefined, "query"), {
        currentVersion: "1.0.0",
        upgradeEnabled: true,
        update: {
          currentVersion: "1.0.0",
          latestVersion: "1.1.0",
          hasUpdate: true,
          checkedAt: "2026-12-09T00:00:00Z",
        },
        job: {
          status: jobStatus,
          startedAt: jobStatus === "running" ? "2026-12-09T00:00:00Z" : null,
          finishedAt: null,
          targetVersion: jobStatus === "running" ? "1.1.0" : "",
          logs: [],
          error: null,
        },
      });
      const client = trpc.createClient({ links: [httpLink({ url: "http://unused.test/api/trpc", transformer: superjson })] });
      const html = renderToStaticMarkup(
        <trpc.Provider client={client} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider defaultTheme="light">
              <TooltipProvider>
                <Router ssrPath="/">
                  <DashboardLayout>
                    <p>Body</p>
                  </DashboardLayout>
                </Router>
              </TooltipProvider>
            </ThemeProvider>
          </QueryClientProvider>
        </trpc.Provider>,
      );
      queryClient.clear();
      return html;
    };

    const idleHtml = renderDashboard("idle");
    assert.equal((idleHtml.match(/<main\b/g) || []).length, 1, "DashboardLayout must not nest <main> landmarks");
    assert.doesNotMatch(idleHtml, /<main\b[\s\S]*<header\b/, "DashboardLayout <header> must sit outside <main>");
    // Defect #11: idle update notice must not run justforward-icon-spin on the hidden running slot.
    assert.doesNotMatch(idleHtml, /justforward-icon-spin/);

    const runningHtml = renderDashboard("running");
    assert.match(runningHtml, /justforward-icon-spin/);

    // Defect #5: pending start response must not be treated as a started upgrade.
    assert.equal(isPanelUpgradeStartPending({ success: false, pendingReason: "Building" }), true);
    assert.equal(isPanelUpgradeStartPending({ success: true }), false);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("Round 2 regressions: Rules helpers, Home expiry status, and LookingGlass busy lock", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();

    // R2 #1, #6, #7, #8: Rules.tsx source contracts.
    const rulesSrc = readFileSync("client/src/pages/Rules.tsx", "utf8");
    assert.match(rulesSrc, /Boolean\(t\?\.isEnabled\) && isProtocolEnabled\(getTunnelProtocolKey\(t\)\)/);
    assert.match(rulesSrc, /const reusableSelectedTunnel = selectedTunnel[\s\S]*?supportedTunnels\.some\(/);
    assert.match(rulesSrc, /const reusableSelectedGroup = selectedForwardGroup[\s\S]*?nextGroups\.some\(/);
    assert.match(rulesSrc, /if \(rulePermissionLoading \|\| !hostsFetched \|\| !forwardGroupsFetched \|\| !systemSettingsFetched\) return;/);
    assert.match(rulesSrc, /const batchAccess = \{ hasRules: transferSourceRules\.length > 0 \|\| ruleScopeTotal > 0 \};/);
    assert.match(rulesSrc, /setStableRuleListSummary\(null\)/);
    assert.match(rulesSrc, /utils\.rules\.listSummary\.invalidate\(\)/);
    assert.match(rulesSrc, /utils\.rules\.listPage\.invalidate\(\)/);
    assert.match(rulesSrc, /utils\.rules\.list\.invalidate\(\)/);
    assert.match(rulesSrc, /utils\.rules\.tcpingSeries\.invalidate\(\)/);

    // R2 #2: isTunnelRuleProtocolSupported does not falsely mark tunnel rules unsupported when tunnel is absent from tunnels.options.
    const getTunnelKey = (tunnel: any) => tunnel?.mode ?? null;
    const isEnabled = (key: string | null | undefined) => key === "tls" || key === "iptables";
    assert.equal(
      isTunnelRuleProtocolSupported({ forwardType: "gost", tunnelId: 99 }, undefined, getTunnelKey, isEnabled),
      true,
      "unloaded tunnels.options must not flash unsupported",
    );
    assert.equal(
      isTunnelRuleProtocolSupported({ forwardType: "gost", tunnelId: 99 }, [{ id: 1, mode: "tls" }], getTunnelKey, isEnabled),
      true,
      "tunnel absent from tunnels.options (e.g. admin-managed rule) must stay supported",
    );
    assert.equal(
      isTunnelRuleProtocolSupported({ forwardType: "gost", tunnelId: 2 }, [{ id: 2, mode: "realm_tls" }], getTunnelKey, isEnabled),
      false,
      "resolved tunnel with disabled protocol must still be flagged unsupported",
    );
    assert.equal(
      isTunnelRuleProtocolSupported({ forwardType: "gost", tunnelId: 1 }, [{ id: 1, mode: "tls" }], getTunnelKey, isEnabled),
      true,
    );
    assert.equal(
      isTunnelRuleProtocolSupported({ forwardType: "socat", tunnelId: null }, [{ id: 1, mode: "tls" }], getTunnelKey, isEnabled),
      false,
    );

    // R2 #4: resolveEditRuleRouteState keeps missing/revoked forwardGroup rules in routeMode="local", never dead "group".
    assert.deepEqual(
      resolveEditRuleRouteState({ forwardGroupId: 42, forwardType: "iptables", resourceAccessAllowed: true }, null, true),
      { routeMode: "local", forwardGroupId: null },
    );
    assert.deepEqual(
      resolveEditRuleRouteState({ forwardGroupId: 42, forwardType: "iptables", resourceAccessAllowed: false }, null, false),
      { routeMode: "local", forwardGroupId: null },
    );
    assert.deepEqual(
      resolveEditRuleRouteState({ forwardGroupId: 42, forwardType: "iptables", resourceAccessAllowed: true }, null, false),
      { routeMode: "local", forwardGroupId: 42 },
    );
    assert.deepEqual(
      resolveEditRuleRouteState({ forwardGroupId: 42, forwardType: "iptables" }, { groupMode: "port" }, true),
      { routeMode: "local", forwardGroupId: 42 },
    );
    assert.deepEqual(
      resolveEditRuleRouteState({ forwardGroupId: null, forwardType: "gost", tunnelId: 7 }, null, true),
      { routeMode: "tunnel", forwardGroupId: null },
    );

    // R2 #6: resolveResetTrafficAffectedRuleIds handles scope="all" via response clearedRuleIds/requestedRuleIds and visible fallback.
    assert.deepEqual(
      resolveResetTrafficAffectedRuleIds({ clearedRuleIds: [11, 12], requestedRuleIds: [11, 12, 13] }, { scope: "all" }, [1]),
      [11, 12],
    );
    assert.deepEqual(
      resolveResetTrafficAffectedRuleIds({ clearedRuleIds: [], requestedRuleIds: [21, 22] }, { scope: "all" }, [1]),
      [21, 22],
    );
    assert.deepEqual(
      resolveResetTrafficAffectedRuleIds(undefined, { scope: "all" }, [31, 32]),
      [31, 32],
    );
    assert.deepEqual(
      resolveResetTrafficAffectedRuleIds(undefined, { scope: "rule", ruleId: 9 }, [31]),
      [9],
    );

    // R2 #9: Home.tsx getExpiryStatus classifies any expiry <= now (including within last 24h) as 已到期 / danger.
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    assert.deepEqual(getExpiryStatus(null, now), { label: "永久有效", tone: "normal" });
    assert.deepEqual(getExpiryStatus("not-a-date", now), { label: "永久有效", tone: "normal" });
    assert.deepEqual(getExpiryStatus(new Date(now - 2 * 86_400_000), now), { label: "已到期", tone: "danger" });
    assert.deepEqual(getExpiryStatus(new Date(now - 3600_000), now), { label: "已到期", tone: "danger" });
    assert.deepEqual(getExpiryStatus(new Date(now - 1), now), { label: "已到期", tone: "danger" });
    assert.deepEqual(getExpiryStatus(new Date(now), now), { label: "已到期", tone: "danger" });
    assert.deepEqual(getExpiryStatus(new Date(now + 1), now), { label: "今日到期", tone: "warning" });
    assert.deepEqual(getExpiryStatus(new Date(now + 12 * 3600_000), now), { label: "今日到期", tone: "warning" });
    assert.deepEqual(getExpiryStatus(new Date(now + 86_400_000), now), { label: "剩余 1 天", tone: "warning" });
    assert.deepEqual(getExpiryStatus(new Date(now + 7 * 86_400_000), now), { label: "剩余 7 天", tone: "warning" });
    assert.deepEqual(getExpiryStatus(new Date(now + 8 * 86_400_000), now), { label: "剩余 8 天", tone: "normal" });

    // R2 #10: LookingGlass networkBusy tracks activeTaskId continuously and disables history buttons while busy.
    const lgSrc = readFileSync("client/src/pages/LookingGlass.tsx", "utf8");
    assert.match(lgSrc, /const networkBusy = runState === "queued" \|\| runState === "running" \|\| !!activeTaskId;/);
    assert.match(lgSrc, /disabled=\{networkBusy \|\| mutation\.isPending\}/);
    assert.match(lgSrc, /if \(networkBusy \|\| mutation\.isPending\) return;/);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("Rules and Users render translated query error recovery cards and Retry triggers refetch", async () => {
  const previous = getLanguagePreference();
  try {
    const [{ default: Rules }, { default: Users }, { Window }, { createRoot }, { act }] = await Promise.all([
      import("@/pages/Rules"),
      import("@/pages/Users"),
      import("happy-dom"),
      import("react-dom/client"),
      import("react"),
    ]);

    const runCase = async (language: "zh-CN" | "en", routePath: "/rules" | "/users", procName: string, emptyPattern: RegExp, node: React.ReactElement) => {
      setLanguagePreference(language);
      await initializeLanguage();
      const win = new Window({ url: `http://localhost${routePath}` });
      const prevGlobals = new Map<string, PropertyDescriptor | undefined>();
      const setGlobal = (name: string, value: unknown) => {
        if (!prevGlobals.has(name)) prevGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
      };
      setGlobal("window", win);
      setGlobal("document", win.document);
      setGlobal("location", win.location);
      setGlobal("history", win.history);
      setGlobal("navigator", win.navigator);
      setGlobal("getComputedStyle", win.getComputedStyle.bind(win));
      setGlobal("addEventListener", win.addEventListener.bind(win));
      setGlobal("removeEventListener", win.removeEventListener.bind(win));
      setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
      setGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
      setGlobal("HTMLElement", win.HTMLElement);
      setGlobal("Element", win.Element);
      setGlobal("Node", win.Node);
      setGlobal("MutationObserver", win.MutationObserver);
      setGlobal("Event", win.Event);
      setGlobal("CustomEvent", win.CustomEvent);
      setGlobal("KeyboardEvent", win.KeyboardEvent);
      setGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
      setGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
      setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

      const adminUser = {
        id: 1, username: "ops_admin", name: "Ops Admin", role: "admin", avatar: null, canAddRules: true,
      };
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queryClient.setQueryData(getQueryKey(trpc.auth.me, undefined, "query"), adminUser);
      queryClient.setQueryData(getQueryKey(trpc.system.publicInfo, undefined, "query"), {
        siteTitle: "JustForward", siteLogoDataUrl: null,
      });

      let pageFetchCount = 0;
      const client = trpc.createClient({
        links: [httpLink({
          url: "http://unused.test/api/trpc",
          transformer: superjson,
          fetch: async (input) => {
            const url = String(input);
            if (url.includes("auth.me")) {
              return new Response(JSON.stringify({ result: { data: superjson.serialize(adminUser) } }), {
                status: 200, headers: { "content-type": "application/json" },
              });
            }
            if (url.includes(procName)) {
              pageFetchCount += 1;
              throw new TypeError("Failed to fetch");
            }
            return new Response(JSON.stringify({ result: { data: superjson.serialize([]) } }), {
              status: 200, headers: { "content-type": "application/json" },
            });
          },
        })],
      });

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <trpc.Provider client={client} queryClient={queryClient}>
              <QueryClientProvider client={queryClient}>
                <ThemeProvider defaultTheme="light">
                  <TooltipProvider>
                    <ConfirmDialogProvider>
                      <Router ssrPath={routePath}>{node}</Router>
                    </ConfirmDialogProvider>
                  </TooltipProvider>
                </ThemeProvider>
              </QueryClientProvider>
            </trpc.Provider>,
          );
        });
        await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

        const expectedErr = language === "zh-CN"
          ? /网络请求失败，请检查连接后重试。/
          : /The network request failed\. Check your connection and try again\./;
        const retryLabel = language === "zh-CN" ? "重试" : "Retry";

        const alertEl = container.querySelector('[role="alert"]');
        assert.ok(alertEl, `${language} ${routePath} error card should expose role="alert"`);
        assert.match(alertEl.textContent || "", expectedErr, `${language} ${routePath} error card should render translated error`);
        if (language === "en") assert.doesNotMatch(alertEl.textContent || "", /\p{Script=Han}/u);
        assert.doesNotMatch(container.textContent || "", emptyPattern, `${language} ${routePath} error must not fall through to empty state`);

        const retryBtn = Array.from(alertEl.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === retryLabel) as HTMLButtonElement | undefined;
        assert.ok(retryBtn, `${language} ${routePath} error card should render ${retryLabel} button`);
        const beforeClicks = pageFetchCount;
        assert.ok(beforeClicks >= 1);
        await act(async () => {
          retryBtn.click();
          await new Promise((r) => setTimeout(r, 20));
        });
        assert.ok(pageFetchCount > beforeClicks, `${language} ${routePath} clicking ${retryLabel} must refetch ${procName}`);
      } finally {
        await act(async () => { root.unmount(); });
        queryClient.clear();
        await win.happyDOM.close();
        for (const [name, desc] of prevGlobals) {
          if (desc) Object.defineProperty(globalThis, name, desc);
          else Reflect.deleteProperty(globalThis, name);
        }
      }
    };

    for (const language of ["zh-CN", "en"] as const) {
      await runCase(language, "/rules", "rules.listPage", /暂无转发规则|No forwarding rules yet/, <Rules />);
      await runCase(language, "/users", "users.listPage", /暂无其他用户|No other users/, <Users />);
    }
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("LookingGlass shows offline host warning and blocks starting tests on an offline host", async () => {
  const previous = getLanguagePreference();
  try {
    const { default: LookingGlass } = await import("@/pages/LookingGlass");
    const { Window } = await import("happy-dom");
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");

    for (const language of ["zh-CN", "en"] as const) {
      setLanguagePreference(language);
      await initializeLanguage();
      const win = new Window({ url: "http://localhost/looking-glass" });
      const prevGlobals = new Map<string, PropertyDescriptor | undefined>();
      const setGlobal = (name: string, value: unknown) => {
        if (!prevGlobals.has(name)) prevGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
      };
      setGlobal("window", win);
      setGlobal("document", win.document);
      setGlobal("location", win.location);
      setGlobal("history", win.history);
      setGlobal("navigator", win.navigator);
      setGlobal("getComputedStyle", win.getComputedStyle.bind(win));
      setGlobal("addEventListener", win.addEventListener.bind(win));
      setGlobal("removeEventListener", win.removeEventListener.bind(win));
      setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
      setGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
      setGlobal("HTMLElement", win.HTMLElement);
      setGlobal("Element", win.Element);
      setGlobal("Node", win.Node);
      setGlobal("MutationObserver", win.MutationObserver);
      setGlobal("Event", win.Event);
      setGlobal("CustomEvent", win.CustomEvent);
      setGlobal("KeyboardEvent", win.KeyboardEvent);
      setGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
      setGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
      setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      queryClient.setQueryData(getQueryKey(trpc.auth.me, undefined, "query"), {
        id: 1, username: "ops_admin", name: "Ops Admin", role: "admin", avatar: null,
      });
      queryClient.setQueryData(getQueryKey(trpc.system.publicInfo, undefined, "query"), {
        siteTitle: "JustForward", siteLogoDataUrl: null,
      });
      queryClient.setQueryData(getQueryKey(trpc.lookingGlass.hosts, undefined, "query"), [
        { id: 7, name: "HK-Entry-01", ip: "203.0.113.10", isOnline: false },
      ]);
      queryClient.setQueryData(getQueryKey(trpc.lookingGlass.clientInfo, undefined, "query"), { ip: "198.51.100.2" });
      queryClient.setQueryData(getQueryKey(trpc.lookingGlass.iperf3Status, { hostId: 7 }, "query"), {
        state: "idle", port: 0, output: "", updatedAt: new Date().toISOString(), hostId: 7, hostName: "HK-Entry-01", hostAddress: "203.0.113.10",
        commands: { upload: "", download: "" },
      });

      const startedCalls: string[] = [];
      const client = trpc.createClient({
        links: [httpLink({
          url: "http://unused.test/api/trpc",
          transformer: superjson,
          fetch: async (input) => {
            startedCalls.push(String(input));
            return new Response(JSON.stringify({ result: { data: superjson.serialize(null) } }), { status: 200, headers: { "content-type": "application/json" } });
          },
        })],
      });

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <trpc.Provider client={client} queryClient={queryClient}>
              <QueryClientProvider client={queryClient}>
                <ThemeProvider defaultTheme="light">
                  <TooltipProvider>
                    <Router ssrPath="/looking-glass">
                      <LookingGlass />
                    </Router>
                  </TooltipProvider>
                </ThemeProvider>
              </QueryClientProvider>
            </trpc.Provider>,
          );
        });
        await act(async () => { await new Promise((r) => setTimeout(r, 10)); });

        // Click the 1.1.1.1 preset chip so React target state is non-empty — button must STILL remain disabled because host #7 is offline.
        const targetInput = container.querySelector("#looking-glass-target") as HTMLInputElement | null;
        assert.ok(targetInput, "expected target input");
        const exampleBtn = Array.from(container.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === "1.1.1.1") as HTMLButtonElement | undefined;
        assert.ok(exampleBtn, "expected 1.1.1.1 preset button");
        await act(async () => { exampleBtn.click(); });
        assert.equal(targetInput.value, "1.1.1.1", "preset button must populate target state");

        const alertEl = container.querySelector('[role="alert"]');
        assert.ok(alertEl, `${language} LookingGlass should render an inline offline alert`);
        const alertText = alertEl.textContent || "";
        if (language === "zh-CN") {
          assert.match(alertText, /离线/);
        } else {
          assert.match(alertText, /offline/i);
          assert.doesNotMatch(alertText, /\p{Script=Han}/u);
        }

        const startBtnText = language === "zh-CN" ? "开始测试" : "Start Test";
        const startBtn = Array.from(container.querySelectorAll("button")).find((b) => (b.textContent || "").includes(startBtnText)) as HTMLButtonElement | undefined;
        assert.ok(startBtn, `expected ${startBtnText} button`);
        assert.equal(startBtn.disabled, true, `${language} Start Test button must be disabled when selected host is offline`);

        // Pressing Enter in the target input must also NOT queue a lookingGlass.start mutation.
        const reactPropsKey = Object.keys(targetInput).find((k) => k.startsWith("__reactProps$"));
        assert.ok(reactPropsKey, "expected React props on target input");
        await act(async () => {
          (targetInput as any)[reactPropsKey].onKeyDown?.({ key: "Enter" });
          await new Promise((r) => setTimeout(r, 15));
        });
        assert.equal(startedCalls.some((u) => u.includes("lookingGlass.start")), false, "Enter key must not start test on offline host");

        // Read-only NetworkDiagnostics ("开始检查" / "Run checks") remains available for inspecting offline hosts.
        const diagBtnText = language === "zh-CN" ? "开始检查" : "Run checks";
        const diagBtn = Array.from(container.querySelectorAll("button")).find((b) => (b.textContent || "").includes(diagBtnText)) as HTMLButtonElement | undefined;
        assert.ok(diagBtn, `expected ${diagBtnText} button`);
        assert.equal(diagBtn.disabled, false, "read-only NetworkDiagnostics should stay enabled for offline hosts");
      } finally {
        await act(async () => { root.unmount(); });
        queryClient.clear();
        await win.happyDOM.close();
        for (const [name, desc] of prevGlobals) {
          if (desc) Object.defineProperty(globalThis, name, desc);
          else Reflect.deleteProperty(globalThis, name);
        }
      }
    }
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("PanelLogsSection renders a single segmented log-level filter without a duplicate combobox", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const { default: PanelLogsSection } = await import("@/components/settings/PanelLogsSection");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(getQueryKey(trpc.system.panelLogs, { level: "all", all: true }, "query"), {
      logs: [{ id: 1, level: "info", message: "ready", createdAt: "2026-12-10T00:00:00Z" }],
      total: 1,
      summary: { all: 1, info: 1, warn: 0, error: 0, log: 0 },
      checkedAt: "2026-12-10T00:00:00Z",
    });
    const client = trpc.createClient({ links: [httpLink({ url: "http://unused.test/api/trpc", transformer: superjson })] });
    const html = renderToStaticMarkup(
      <trpc.Provider client={client} queryClient={queryClient}>
        <QueryClientProvider client={queryClient}>
          <PanelLogsSection />
        </QueryClientProvider>
      </trpc.Provider>,
    );
    assert.doesNotMatch(html, /role="combobox"|<select\b/, "PanelLogsSection must not render a duplicate log-level select/combobox");
    assert.equal((html.match(/role="tablist"/g) || []).length, 1, "PanelLogsSection must keep its single segmented tablist");
    assert.equal((html.match(/role="tab"/g) || []).length, 5, "PanelLogsSection should expose all 5 log level tabs");
    assert.match(html, /导出日志/);
    queryClient.clear();
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("Rules empty state gives fresh Admins onboarding CTAs while preserving RBAC for regular users, and probe actions use distinct labels", async () => {
  const previous = getLanguagePreference();
  try {
    const [{ default: Rules }, { Window }, { createRoot }, { act }] = await Promise.all([
      import("@/pages/Rules"),
      import("happy-dom"),
      import("react-dom/client"),
      import("react"),
    ]);

    const mountRules = async (opts: {
      language: "zh-CN" | "en";
      role: "admin" | "user";
      rulesItems?: any[];
    }) => {
      setLanguagePreference(opts.language);
      await initializeLanguage();
      const win = new Window({ url: "http://localhost/rules" });
      const prevGlobals = new Map<string, PropertyDescriptor | undefined>();
      const setGlobal = (name: string, value: unknown) => {
        if (!prevGlobals.has(name)) prevGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
      };
      setGlobal("window", win);
      setGlobal("document", win.document);
      setGlobal("location", win.location);
      setGlobal("history", win.history);
      setGlobal("navigator", win.navigator);
      setGlobal("getComputedStyle", win.getComputedStyle.bind(win));
      setGlobal("addEventListener", win.addEventListener.bind(win));
      setGlobal("removeEventListener", win.removeEventListener.bind(win));
      setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
      setGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
      setGlobal("HTMLElement", win.HTMLElement);
      setGlobal("Element", win.Element);
      setGlobal("Node", win.Node);
      setGlobal("MutationObserver", win.MutationObserver);
      setGlobal("Event", win.Event);
      setGlobal("CustomEvent", win.CustomEvent);
      setGlobal("KeyboardEvent", win.KeyboardEvent);
      setGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
      setGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
      setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

      const userObj = {
        id: opts.role === "admin" ? 1 : 2,
        username: opts.role === "admin" ? "ops_admin" : "plain_user",
        name: opts.role === "admin" ? "Ops Admin" : "Plain User",
        role: opts.role,
        avatar: null,
        canAddRules: opts.role === "admin",
      };
      const items = opts.rulesItems || [];
      const pagePayload = {
        items,
        totalItems: items.length,
        activeItems: items.filter((r) => r.isEnabled).length,
        scopeTotalItems: items.length,
        page: 1,
        pageSize: 12,
        totalPages: 1,
        categoryCounts: { all: items.length, local: items.length, tunnel: 0, chain: 0, group: 0 },
      };
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      queryClient.setQueryData(getQueryKey(trpc.auth.me, undefined, "query"), userObj);
      queryClient.setQueryData(getQueryKey(trpc.system.publicInfo, undefined, "query"), { siteTitle: "JustForward", siteLogoDataUrl: null });
      queryClient.setQueryData(getQueryKey(trpc.hosts.options, undefined, "query"), items.length ? [{ id: 1, name: "HK-01", ip: "198.51.100.1", isOnline: true }] : []);
      queryClient.setQueryData(getQueryKey(trpc.tunnels.options, undefined, "query"), []);
      queryClient.setQueryData(getQueryKey(trpc.forwardGroups.options, undefined, "query"), []);

      const client = trpc.createClient({
        links: [httpLink({
          url: "http://unused.test/api/trpc",
          transformer: superjson,
          fetch: async (input) => {
            const url = String(input);
            const data = url.includes("auth.me") ? userObj
              : url.includes("rules.listPage") ? pagePayload
              : [];
            return new Response(JSON.stringify({ result: { data: superjson.serialize(data) } }), {
              status: 200, headers: { "content-type": "application/json" },
            });
          },
        })],
      });

      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <trpc.Provider client={client} queryClient={queryClient}>
              <QueryClientProvider client={queryClient}>
                <ThemeProvider defaultTheme="light">
                  <TooltipProvider>
                    <ConfirmDialogProvider>
                      <Router ssrPath="/rules"><Rules /></Router>
                    </ConfirmDialogProvider>
                  </TooltipProvider>
                </ThemeProvider>
              </QueryClientProvider>
            </trpc.Provider>,
          );
        });
        await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
        const mainText = container.querySelector("main")?.textContent || "";
        const mainButtons = Array.from(container.querySelectorAll("main button"));
        const emptyCardText = container.querySelector("[data-content-transition]")?.textContent || "";
        return { mainText, emptyCardText, mainButtons, win };
      } finally {
        await act(async () => { root.unmount(); });
        queryClient.clear();
        await win.happyDOM.close();
        for (const [name, desc] of prevGlobals) {
          if (desc) Object.defineProperty(globalThis, name, desc);
          else Reflect.deleteProperty(globalThis, name);
        }
      }
    };

    // 1. Fresh Admin with 0 resources gets onboarding copy + /hosts & /tunnels CTAs (zh-CN & en).
    for (const language of ["zh-CN", "en"] as const) {
      const adminView = await mountRules({ language, role: "admin" });
      assert.doesNotMatch(adminView.mainText, /当前账号没有可用的转发资源|This account has no available forwarding resources/);
      const hostBtnLabel = language === "zh-CN" ? "添加主机" : "Add Host";
      const tunnelBtnLabel = language === "zh-CN" ? "隧道管理" : "Tunnels";
      assert.ok(adminView.mainButtons.some((b) => (b.textContent || "").includes(hostBtnLabel)), `${language} Admin empty state must render ${hostBtnLabel} CTA`);
      assert.ok(adminView.mainButtons.some((b) => (b.textContent || "").includes(tunnelBtnLabel)), `${language} Admin empty state must render ${tunnelBtnLabel} CTA`);
      if (language === "en") assert.doesNotMatch(adminView.emptyCardText, /\p{Script=Han}/u);

      // 2. Non-admin with 0 resources keeps permission-style empty state with ZERO admin navigation CTAs.
      const userView = await mountRules({ language, role: "user" });
      const expectedUserMsg = language === "zh-CN" ? /当前账号没有可用的转发资源/ : /This account has no available forwarding resources/;
      assert.match(userView.mainText, expectedUserMsg);
      assert.equal(userView.mainButtons.some((b) => (b.textContent || "").includes(hostBtnLabel)), false, "Non-admin must NOT see Add Host CTA");
      assert.equal(userView.mainButtons.some((b) => (b.textContent || "").includes(tunnelBtnLabel)), false, "Non-admin must NOT see Tunnels CTA");
    }

    // 3. Adjacent probe icon buttons expose unmistakably distinct aria-labels in zh-CN and en.
    const sampleRule = {
      id: 11, userId: 1, hostId: 1, name: "R5-Rule", forwardType: "gost", protocol: "tcp",
      sourcePort: 18080, targetIp: "1.1.1.1", targetPort: 443, isEnabled: true, isRunning: true,
    };
    for (const language of ["zh-CN", "en"] as const) {
      const populated = await mountRules({ language, role: "admin", rulesItems: [sampleRule] });
      const labels = populated.mainButtons.map((b) => b.getAttribute("aria-label") || "");
      const historyLabel = language === "zh-CN" ? "查看链路延迟历史" : "View link latency history";
      const probeLabel = language === "zh-CN" ? "检测链路延迟" : "Test Link Latency";
      assert.ok(labels.includes(historyLabel), `${language} expected history button aria-label "${historyLabel}", got: ${labels.filter(Boolean).join(", ")}`);
      assert.ok(labels.includes(probeLabel), `${language} expected live probe button aria-label "${probeLabel}", got: ${labels.filter(Boolean).join(", ")}`);
    }

    // 4. Desktop English truncation guards on /rules page-size trigger & /tunnels search bar.
    const rulesSrc = readFileSync("client/src/pages/Rules.tsx", "utf8");
    assert.match(rulesSrc, /SelectTrigger[^>]*aria-label=\{translateText\("每页数量"\)\}[^>]*sm:w-auto/);
    const tunnelsSrc = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
    assert.match(tunnelsSrc, /className="relative w-full sm:w-80"/);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("clearRuleTrafficStatCaches removes both language-prefixed and legacy rule traffic stat keys", () => {
  const store = new Map<string, string>([
    ["justforward.stat.zh-CN.rules.traffic.total", "1.2 GB"],
    ["justforward.stat.en.rules.traffic.daily", "200 MB"],
    ["justforward.stat.rules.traffic.legacy", "50 MB"],
    ["justforward.stat.en.dashboard.total", "keep-me"],
  ]);
  const storageProxy = new Proxy(
    {
      removeItem(key: string) { store.delete(key); },
    },
    {
      ownKeys() { return Array.from(store.keys()); },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === "string" && store.has(prop)) {
          return { enumerable: true, configurable: true, value: store.get(prop) };
        }
        return undefined;
      },
    },
  );
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { localStorage: storageProxy } });
  try {
    clearRuleTrafficStatCaches();
    assert.equal(store.has("justforward.stat.zh-CN.rules.traffic.total"), false);
    assert.equal(store.has("justforward.stat.en.rules.traffic.daily"), false);
    assert.equal(store.has("justforward.stat.rules.traffic.legacy"), false);
    assert.equal(store.get("justforward.stat.en.dashboard.total"), "keep-me");
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
