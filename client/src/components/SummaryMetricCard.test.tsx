import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { ArrowLineDownIcon } from "@phosphor-icons/react";
import { SummaryMetricCard } from "./SummaryMetricCard";

test("overview metrics prioritize static figures, quiet icons and opt-in hover", () => {
  for (const direction of [undefined, "inbound", "outbound"] as const) {
    const html = renderToStaticMarkup(<SummaryMetricCard title="Traffic" value="36.26 GiB" hint="Selected range" icon={ArrowLineDownIcon} direction={direction} />);
    assert.match(html, /pearl-metric-icon/);
    assert.match(html, /h-4 w-4/);
    if (direction) assert.match(html, new RegExp(`data-direction="${direction}"`));
    assert.match(html, /pearl-hover-card/);
    assert.match(html, /36\.26 GiB/);
    assert.match(html, /Selected range/);
    assert.match(html, /pearl-metric-value/);
    assert.doesNotMatch(html, /gradient|text-white|stagger-card|justforward-stat-value|role="button"|backdrop-blur|hoverable=/);
  }
  const compact = renderToStaticMarkup(<SummaryMetricCard title="Balance" value="¥12" icon={ArrowLineDownIcon} compact />);
  assert.match(compact, /data-compact="true"/);
});

test("operations overview shares overview cards, with color reserved for traffic direction", () => {
  const overview = readFileSync("client/src/pages/Operations.tsx", "utf8");
  assert.match(overview, /<SummaryMetricCard/);
  assert.doesNotMatch(overview, /tone:\s*"(?:sky|emerald|violet|amber)"/);
  assert.match(overview, /direction: "inbound"/);
  assert.match(overview, /direction: "outbound"/);
  assert.doesNotMatch(overview, /size-8 text-primary\/60/);
});

test("overview hover treatments are covered without moving sortable tunnel cards", () => {
  const checks = [
    ["client/src/pages/Home.tsx", /<Card enterIndex=\{index\} interactive hoverable/],
    ["client/src/components/LatencyStabilityStats.tsx", /pearl-hover-card latency-stat-card/],
  ] as const;
  for (const [file, pattern] of checks) {
    const source = readFileSync(file, "utf8");
    assert.match(source, pattern);
  }
  for (const file of ["Hosts", "Users", "Rules"]) {
    assert.match(readFileSync(`client/src/pages/${file}.tsx`, "utf8"), /<Card hoverable(?: disableEnterAnimation)? className=/);
  }
  const tunnels = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  assert.doesNotMatch(tunnels, /<Card[^>]*hoverable/);
});

test("Operations defaults user filter to all fleet users and still allows narrowing to self", async () => {
  const { Window } = await import("happy-dom");
  const { getLanguagePreference, initializeLanguage, setLanguagePreference } = await import("@/i18n");
  const previous = getLanguagePreference();
  const win = new Window({ url: "http://localhost/operations" });
  const prevGlobals = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (name: string, value: unknown) => {
    if (!prevGlobals.has(name)) prevGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  for (const name of [
    "window", "document", "location", "history", "navigator",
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

  const requestedUserIds: Array<unknown> = [];
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const { getQueryKey } = await import("@trpc/react-query");
    const { httpLink } = await import("@trpc/client");
    const { default: superjson } = await import("superjson");
    const { Router } = await import("wouter");
    const { trpc } = await import("@/lib/trpc");
    const { ThemeProvider } = await import("@/contexts/ThemeContext");
    const { TooltipProvider } = await import("@/components/ui/tooltip");
    const { ConfirmDialogProvider } = await import("@/components/ui/confirm-dialog");
    const { default: OperationsPage } = await import("@/pages/Operations");

    const adminUser = { id: 1, username: "admin", name: "Admin", role: "admin", avatar: null };
    queryClient.setQueryData(getQueryKey(trpc.auth.me, undefined, "query"), adminUser);
    queryClient.setQueryData(getQueryKey(trpc.system.publicInfo, undefined, "query"), { siteTitle: "JustForward", siteLogoDataUrl: null });
    queryClient.setQueryData(getQueryKey(trpc.system.getSettings, undefined, "query"), { updateAutoCheckEnabled: false });

    const client = trpc.createClient({
      links: [httpLink({
        url: "http://unused.test/api/trpc",
        transformer: superjson,
        fetch: async (input) => {
          const parsedUrl = new URL(String(input));
          const rawInput = parsedUrl.searchParams.get("input");
          const decoded = rawInput ? superjson.deserialize<any>(JSON.parse(rawInput)) : undefined;
          let data: unknown = [];
          if (parsedUrl.pathname.includes("operations.overview")) {
            requestedUserIds.push(decoded?.userId);
            const current = decoded?.userId === "all"
              ? [{ isOnline: 1, count: 2 }, { isOnline: 0, count: 1 }]
              : [{ isOnline: 0, count: 1 }];
            data = { trend: [], current, users: [], hosts: [], rules: [], resources: [], since: null };
          } else if (parsedUrl.pathname.includes("users.optionsPage")) {
            data = { items: [], nextCursor: null };
          } else if (parsedUrl.pathname.includes("auth.me")) {
            data = adminUser;
          }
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
                    <Router ssrPath="/operations"><OperationsPage /></Router>
                  </ConfirmDialogProvider>
                </TooltipProvider>
              </ThemeProvider>
            </QueryClientProvider>
          </trpc.Provider>,
        );
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

      assert.equal(requestedUserIds[0], "all", `Expected initial operations.overview userId to be "all", got ${JSON.stringify(requestedUserIds)}`);
      const trigger = container.querySelector("#operations-user") as unknown as HTMLButtonElement | null;
      assert.ok(trigger, "Expected #operations-user combobox trigger");
      assert.match(trigger.textContent || "", /所有用户/);
      assert.match(container.querySelector("main")?.textContent || "", /2\/3/);

      // Narrowing back to "self" ("管理员") remains interactive and re-queries with userId: "self".
      await act(async () => { trigger.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      const options = Array.from(win.document.querySelectorAll('[role="option"]')) as unknown as HTMLButtonElement[];
      const selfOption = options.find((el) => (el.textContent || "").includes("管理员"));
      assert.ok(selfOption, `Expected 管理员 option in UserSelect popover (disabled=${trigger.disabled}, expanded=${trigger.getAttribute("aria-expanded")}, options=${options.length})`);
      await act(async () => { selfOption.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

      assert.equal(requestedUserIds[requestedUserIds.length - 1], "self");
      assert.match(trigger.textContent || "", /管理员/);
      assert.match(container.querySelector("main")?.textContent || "", /0\/1/);
    } finally {
      await act(async () => { root.unmount(); });
    }
  } finally {
    queryClient.clear();
    await win.happyDOM.close();
    for (const [name, desc] of prevGlobals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else Reflect.deleteProperty(globalThis, name);
    }
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});
