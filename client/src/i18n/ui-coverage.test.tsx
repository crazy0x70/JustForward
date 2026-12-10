import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { getLanguagePreference, initializeLanguage, setLanguagePreference, t } from "./index";

const hasChinese = (value: string) => /\p{Script=Han}/u.test(value);

test("LanguageSelector switches zh-CN <-> en live without reload, preserves sibling input state, and updates previously static labels", async () => {
  const { Window } = await import("happy-dom");
  const previous = getLanguagePreference();
  const win = new Window({ url: "http://localhost/login" });
  const prevGlobals = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (name: string, value: unknown) => {
    if (!prevGlobals.has(name)) prevGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  for (const name of [
    "window", "document", "location", "history", "navigator", "localStorage", "sessionStorage",
    "HTMLElement", "Element", "Node", "MutationObserver",
    "Event", "CustomEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "FocusEvent", "NodeFilter",
  ]) {
    setGlobal(name, (win as any)[name]);
  }
  setGlobal("getComputedStyle", win.getComputedStyle.bind(win));
  setGlobal("addEventListener", win.addEventListener.bind(win));
  setGlobal("removeEventListener", win.removeEventListener.bind(win));
  setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
  setGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  setGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  setGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  let reloadCalls = 0;
  Object.defineProperty(win.location, "reload", {
    configurable: true,
    value: () => { reloadCalls += 1; },
  });

  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();

    // Import modules while in zh-CN to prove previously module-frozen labels re-evaluate dynamically in en.
    const { useLanguage } = await import("./index");
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { getQueryKey } = await import("@trpc/react-query");
    const { httpLink } = await import("@trpc/client");
    const { default: superjson } = await import("superjson");
    const { Router } = await import("wouter");
    const { trpc } = await import("@/lib/trpc");
    const { ThemeProvider } = await import("@/contexts/ThemeContext");
    const { TooltipProvider } = await import("@/components/ui/tooltip");
    const { ConfirmDialogProvider } = await import("@/components/ui/confirm-dialog");
    const { default: LanguageSelector } = await import("@/components/LanguageSelector");
    const { default: AnimatedStatValue } = await import("@/components/AnimatedStatValue");
    const { default: DashboardLayout } = await import("@/components/DashboardLayout");
    const { default: LookingGlass } = await import("@/pages/LookingGlass");
    const { default: Settings } = await import("@/pages/Settings");
    const { default: Rules } = await import("@/pages/Rules");
    const { getDesktopRuleTypeLabels, getRuleTypeDescriptions } = await import("@/lib/rulePageHelpers");

    function LiveFormHarness() {
      const lang = useLanguage();
      return (
        <div>
          <LanguageSelector />
          <input id="draft-field" defaultValue="" />
          <span data-testid="live-label">{t("转发规则")}</span>
          <AnimatedStatValue value={lang === "en" ? "10 rules" : "10 条规则"} cacheKey="r8-stat" />
        </div>
      );
    }

    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => { root.render(<LiveFormHarness />); });
      const input = container.querySelector("#draft-field") as unknown as HTMLInputElement;
      input.value = "unsaved-captcha-1234";
      assert.equal(container.querySelector('[data-testid="live-label"]')?.textContent, "转发规则");
      assert.equal(win.document.documentElement.lang, "zh-CN");

      // Open LanguageSelector dropdown and select English.
      const trigger = container.querySelector("[data-language-selector]") as unknown as HTMLButtonElement;
      await act(async () => { trigger.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      const enItem = (Array.from(win.document.querySelectorAll('[role="menuitemradio"]')) as unknown as HTMLElement[])
        .find((el) => (el.textContent || "").includes("English"));
      assert.ok(enItem, "Expected English menu item");
      await act(async () => { enItem.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      assert.equal(reloadCalls, 0, "LanguageSelector must switch live without window.location.reload()");
      assert.equal(win.document.documentElement.lang, "en");
      assert.equal(container.querySelector('[data-testid="live-label"]')?.textContent, "Forwarding Rules");
      assert.equal(input.value, "unsaved-captcha-1234", "Sibling input state must survive live language switch");
      assert.equal(win.localStorage.getItem("justforward.stat.en.r8-stat"), "10 rules");
      assert.equal(win.localStorage.getItem("justforward.stat.zh-CN.r8-stat"), "10 条规则");

      // Switch back to 简体中文 without reload and confirm input still intact.
      await act(async () => { trigger.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      const zhItem = (Array.from(win.document.querySelectorAll('[role="menuitemradio"]')) as unknown as HTMLElement[])
        .find((el) => (el.textContent || "").includes("简体中文"));
      assert.ok(zhItem, "Expected 简体中文 menu item");
      await act(async () => { zhItem.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

      assert.equal(reloadCalls, 0);
      assert.equal(win.document.documentElement.lang, "zh-CN");
      assert.equal(container.querySelector('[data-testid="live-label"]')?.textContent, "转发规则");
      assert.equal(input.value, "unsaved-captcha-1234");
    } finally {
      await act(async () => { root.unmount(); });
    }

    // Verify all previously module-frozen UI surfaces react to runtime switch zh-CN -> en without re-import.
    setLanguagePreference("en");
    await initializeLanguage();

    assert.equal(hasChinese(JSON.stringify(getDesktopRuleTypeLabels())), false);
    assert.equal(hasChinese(JSON.stringify(getRuleTypeDescriptions())), false);

    const adminUser = { id: 1, username: "admin", name: "Admin", role: "admin", avatar: null, canAddRules: true };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: 0 } } });
    try {
      qc.setQueryData(getQueryKey(trpc.auth.me, undefined, "query"), adminUser);
      qc.setQueryData(getQueryKey(trpc.system.publicInfo, undefined, "query"), { siteTitle: "JustForward", siteLogoDataUrl: null });
      qc.setQueryData(getQueryKey(trpc.system.getSettings, undefined, "query"), { updateAutoCheckEnabled: false });
      qc.setQueryData(getQueryKey(trpc.system.adminSettings, undefined, "query"), { panelPublicUrl: "http://localhost", webPort: 3000, backendPort: 3000 });
      qc.setQueryData(getQueryKey(trpc.hosts.options, undefined, "query"), [{ id: 1, name: "HK-1", ip: "198.51.100.1", isOnline: true }]);
      qc.setQueryData(getQueryKey(trpc.tunnels.options, undefined, "query"), []);
      qc.setQueryData(getQueryKey(trpc.forwardGroups.options, undefined, "query"), []);
      const client = trpc.createClient({ links: [httpLink({ url: "http://unused.test/api/trpc", transformer: superjson })] });
      const wrap = (path: string, node: React.ReactNode) => renderToStaticMarkup(
        <trpc.Provider client={client} queryClient={qc}>
          <QueryClientProvider client={qc}>
            <ThemeProvider defaultTheme="light">
              <TooltipProvider>
                <ConfirmDialogProvider>
                  <Router ssrPath={path}>{node}</Router>
                </ConfirmDialogProvider>
              </TooltipProvider>
            </ThemeProvider>
          </QueryClientProvider>
        </trpc.Provider>,
      );

      const dashHtml = wrap("/", <DashboardLayout><div>body</div></DashboardLayout>);
      assert.match(dashHtml, /Dashboard/);
      assert.match(dashHtml, /Forwarding Rules/);
      assert.match(dashHtml, /Operations/);
      assert.match(dashHtml, /Settings/);
      assert.doesNotMatch(dashHtml, /仪表盘|转发规则|系统设置|运维看板/);

      const lgHtml = wrap("/looking-glass", <LookingGlass />);
      assert.match(lgHtml, /iperf3 server/);
      assert.doesNotMatch(lgHtml, /测试 IPv4 ICMP|iperf3 服务端/);

      const settingsHtml = wrap("/settings", <Settings />);
      assert.match(settingsHtml, /Backup &amp; Restore/);
      assert.match(settingsHtml, /Logs/);
      assert.doesNotMatch(settingsHtml, /系统配置|备份恢复|面板日志/);

      const rulesHtml = wrap("/rules", <Rules />);
      assert.match(rulesHtml, /Tunnel Forwarding/);
      assert.match(rulesHtml, /Port Forwarding/);
      assert.doesNotMatch(rulesHtml, /隧道转发|端口转发/);

      // Live mounted <Rules /> must update memoized ruleCategoryItems tabs on zh-CN -> en switch without remount.
      setLanguagePreference("zh-CN");
      await initializeLanguage();
      const rulesContainer = win.document.createElement("div");
      win.document.body.appendChild(rulesContainer);
      const rulesRoot = createRoot(rulesContainer as unknown as Element);
      try {
        await act(async () => {
          rulesRoot.render(
            <trpc.Provider client={client} queryClient={qc}>
              <QueryClientProvider client={qc}>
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
        const tabText = () => Array.from(rulesContainer.querySelectorAll('[role="tab"]')).map((el) => (el.textContent || "").trim()).join(" | ");
        assert.match(tabText(), /全部/);
        assert.match(tabText(), /隧道转发/);
        assert.match(tabText(), /端口转发/);

        setLanguagePreference("en");
        await act(async () => { await initializeLanguage(); });
        assert.match(tabText(), /All/);
        assert.match(tabText(), /Tunnel Forwarding/);
        assert.match(tabText(), /Port Forwarding/);
        assert.doesNotMatch(tabText(), /全部|隧道转发|端口转发/);
      } finally {
        await act(async () => { rulesRoot.unmount(); });
        rulesContainer.remove();
      }
    } finally {
      qc.clear();
    }
  } finally {
    await win.happyDOM.close();
    for (const [name, desc] of prevGlobals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else Reflect.deleteProperty(globalThis, name);
    }
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("English network result states and operational status labels contain no Chinese", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("en");
    await initializeLanguage();
    const { ResultOutput, Iperf3Output, buildPendingOutput, formatExecutionDuration } = await import("../pages/LookingGlass");
    const { LatencyRating } = await import("../components/LatencyRating");
    const { LatencyStabilityStats } = await import("../components/LatencyStabilityStats");
    const { getLatencyStabilityStats } = await import("../lib/latencyChart");
    const { resolveTunnelOperationalStatus, resolvePortForwardOperationalStatus } = await import("../lib/operationalStatus");
    const { splitRuleTargetLine } = await import("../lib/ruleTargetAddress");
    const output = renderToStaticMarkup(<>
      <ResultOutput result={null} liveOutput="" state="idle" />
      <Iperf3Output loading={false} onCopy={() => {}} />
      <LatencyRating isTimeout />
      <LatencyStabilityStats stats={getLatencyStabilityStats([])} />
    </>);
    assert.equal(hasChinese(output), false);
    assert.match(output, /Network Test Results/);
    assert.match(output, /Select a host, test type and target/);
    const completed = { taskId: "summary", target: "example.com", resolvedAddress: "192.0.2.1", resolvedAddresses: ["192.0.2.1"], exitCode: 0, timedOut: false, durationMs: 5227, startedAt: "2026-10-19T00:00:00Z", finishedAt: "2026-10-19T00:00:05Z" };
    const ping = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "ping", output: "4 packets transmitted, 4 received, 0% packet loss\nrtt min/avg/max/mdev = 1.00/2.00/3.00/0.50 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(ping), false);
    assert.match(ping, /Avg 2\.00 ms/);
    assert.match(ping, /Duration 5\.2 s/);
    assert.match(ping, /Total command execution duration \(not network latency\)/);
    assert.match(ping, /Latency standard deviation/);
    const tcp = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "tcp", port: 443, durationMs: 12, output: "TCP 192.0.2.1:443 connected\nLatency: 3 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(tcp), false);
    assert.match(tcp, /Latency 3 ms/);
    assert.match(tcp, /Duration 12 ms/);
    const tcpFromAgentOutput = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "tcp", port: 443, durationMs: 12, output: "TCP 192.0.2.1:443 连接成功\n连接延迟: 3 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(tcpFromAgentOutput.replace(/<pre[\s\S]*?<\/pre>/, "")), false);
    assert.match(tcpFromAgentOutput, /Latency 3 ms/);
    assert.match(tcpFromAgentOutput, /Duration 12 ms/);
    assert.equal(formatExecutionDuration(0), "1 ms");
    assert.equal(formatExecutionDuration(12), "12 ms");
    assert.equal(formatExecutionDuration(5227), "5.2 s");
    const tcpFailed = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "tcp", port: 443, exitCode: 1, durationMs: 10002, output: "TCP 192.0.2.1:443 connection timeout\nTime: 10002 ms" }} liveOutput="" state="warning" />);
    assert.equal(hasChinese(tcpFailed), false);
    assert.doesNotMatch(tcpFailed, /Latency \d/);
    assert.match(tcpFailed, /Duration 10\.0 s/);
    assert.match(tcpFailed, /Packet Loss Rate 100%/);
    const route = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "traceroute", durationMs: 100, output: "1 * * *\n2 192.0.2.1 10.0 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(route), false);
    assert.match(route, /Duration 100 ms/);
    assert.match(route, /Silent or timed-out intermediate hops/);
    assert.equal(hasChinese(buildPendingOutput("tcp", "Test Host", "example.com", "443")), false);
    assert.match(buildPendingOutput("tcp", "Test Host", "example.com", "443"), /Target port: 443/);
    for (const status of [
      resolveTunnelOperationalStatus({ isEnabled: false, entryHosts: [{ isOnline: true }], exitHosts: [{ isOnline: true }] }),
      resolveTunnelOperationalStatus({ isEnabled: true, entryHosts: [{ isOnline: false }], exitHosts: [{ isOnline: true }] }),
      resolveTunnelOperationalStatus({ isEnabled: true, entryHosts: [{ isOnline: true }], exitHosts: [{ isOnline: true }], latestLatencyMs: 25 }),
      resolveTunnelOperationalStatus({ isEnabled: true, entryHosts: [{ isOnline: true }], exitHosts: [{ isOnline: true }], latestLatencyIsTimeout: true }),
      resolvePortForwardOperationalStatus({
        isEnabled: true,
        entryHosts: [{ isOnline: true }],
        entryRuntime: {
          expectedHostCount: 1,
          runningHostCount: 1,
          nodes: [{ memberId: 1, hostId: 1, hostName: "HK-1", status: "running", online: true, expectedRuleCount: 1, runningRuleCount: 1, configuredRuleCount: 1, runtimeErrors: [], syncDiagnostic: null }],
        },
      }),
      resolvePortForwardOperationalStatus({
        isEnabled: true,
        entryHosts: [{ isOnline: true }],
        entryRuntime: {
          expectedHostCount: 1,
          runningHostCount: 0,
          nodes: [{ memberId: 1, hostId: 1, hostName: "HK-1", status: "degraded", online: true, expectedRuleCount: 1, runningRuleCount: 0, configuredRuleCount: 1, runtimeErrors: [{ ruleId: 1, runtimeRuleId: 101, message: "port in use" }], syncDiagnostic: null }],
        },
      }),
    ]) {
      assert.equal(hasChinese(status.label), false, status.label);
      assert.equal(hasChinese(status.title), false, status.title);
    }
    const ipv6Err = splitRuleTargetLine("2001:db8::1:443");
    assert.ok(ipv6Err && "error" in ipv6Err && !hasChinese(ipv6Err.error));
    const { hostDisplayName, targetGeoNodeMeta } = await import("../lib/linkTestNodeMeta");
    const { portEntryProbeHosts } = await import("../lib/portEntryProbePlan");
    const { LinkTestProbeView } = await import("../components/LinkTestLatencySummary");
    assert.equal(hostDisplayName({ id: 42, name: "" }), "Host #42");
    assert.equal(targetGeoNodeMeta("", "", null).label, "Target");
    assert.deepEqual(
      portEntryProbeHosts({ groupMode: "port", members: [{ memberType: "host", isEnabled: true, hostId: 7, priority: 1 }] }, []).map(item => item.label),
      ["Host #7"],
    );
    const probeFallbackMarkup = renderToStaticMarkup(
      <LinkTestProbeView
        parsed={{ message: "", details: [], totalLatencyMs: null }}
        isSuccess={false}
        isTesting={false}
      />,
    );
    assert.equal(hasChinese(probeFallbackMarkup), false, probeFallbackMarkup);
    // Substitutions and raw diagnostic text must not rewrite user-provided data.
    const raw = "用户自定义主机 <&> {1}";
    assert.equal(t("测试主机: {0}", [raw]), `Test host: ${raw}`);
    assert.match(renderToStaticMarkup(<ResultOutput result={null} liveOutput={raw} state="running" />), /用户自定义主机/);
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    assert.match(renderToStaticMarkup(<ResultOutput result={null} liveOutput="" state="idle" />), /网络测试结果/);
    const pingZh = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "ping", output: "4 packets transmitted, 4 received, 0% packet loss\nrtt min/avg/max/mdev = 1.00/2.00/3.00/0.50 ms" }} liveOutput="" state="success" />);
    assert.match(pingZh, /平均 2\.00 ms/);
    assert.match(pingZh, /耗时 5\.2 s/);
    assert.match(pingZh, /测试命令总运行耗时（非网络延迟）/);
    const tcpZh = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "tcp", port: 443, durationMs: 12, output: "TCP 192.0.2.1:443 连接成功\n连接延迟: 3 ms" }} liveOutput="" state="success" />);
    assert.match(tcpZh, /延迟 3 ms/);
    assert.match(tcpZh, /耗时 12 ms/);
    assert.match(buildPendingOutput("tcp", "测试机器", "example.com", "443"), /目标端口: 443/);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});
