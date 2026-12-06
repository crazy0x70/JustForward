import assert from "node:assert/strict";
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
import { TooltipProvider } from "@/components/ui/tooltip";
import DashboardLayout from "./DashboardLayout";
import HostCard from "./hosts/HostCard";
import OperationsPeriodSummary from "./OperationsPeriodSummary";
import HostViewSelect from "./hosts/HostViewSelect";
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
      lookingGlassUserEnabled: false,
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
