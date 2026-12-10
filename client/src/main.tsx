import { trpc } from "@/lib/trpc";
import { ACCOUNT_DISABLED_ERR_MSG, SESSION_REPLACED_ERR_MSG, UNAUTHED_ERR_MSG } from "@shared/const";
import { DATABASE_UNAVAILABLE_MESSAGE } from "@shared/databaseHealth";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpBatchLink, httpLink, splitLink, TRPCClientError } from "@trpc/client";
import { createTRPCQueryUtils } from "@trpc/react-query";
import { createRoot } from "react-dom/client";
import superjson from "superjson";
import { initializeLanguage } from "./i18n";
import "./index.css";
import { installDashboardCache } from "./lib/dashboardCache";
import { fetchManualProbe, MANUAL_PROBE_QUERY_PATHS } from "./lib/manualProbe";
import { shouldRetryQuery } from "./lib/queryPolicy";
import { readSiteBranding, saveSiteBranding } from "./lib/siteBranding";

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: shouldRetryQuery, staleTime: 5_000, gcTime: 30 * 60_000 } },
});
const dashboardCache = installDashboardCache(queryClient, () => window.location.origin);

const redirectOnUnauth = (error: unknown) => {
  if (!(error instanceof TRPCClientError) || typeof window === "undefined") return;
  const msg = error.message;
  if (msg !== UNAUTHED_ERR_MSG && msg !== ACCOUNT_DISABLED_ERR_MSG && msg !== SESSION_REPLACED_ERR_MSG) return;
  dashboardCache.clear();
  window.sessionStorage.setItem("justforward.loginNotice", msg === UNAUTHED_ERR_MSG ? "登录状态已失效，请重新登录" : msg);
  void queryClient.cancelQueries();
  queryClient.clear();
  if (window.location.pathname !== "/login") window.location.href = "/login";
};
const handleApiError = (tag: string, error: unknown) => {
  if (error instanceof TRPCClientError && error.message === DATABASE_UNAVAILABLE_MESSAGE) { void queryClient.invalidateQueries({ queryKey: ["database-health"] }); return; }
  redirectOnUnauth(error);
  console.error(tag, error);
};
queryClient.getQueryCache().subscribe((e) => { if (e.type === "updated" && e.action.type === "error") handleApiError("[API Query Error]", e.query.state.error); });
queryClient.getMutationCache().subscribe((e) => {
  if (e.type === "updated" && e.action.type === "success" && JSON.stringify(e.mutation.options.mutationKey?.[0]) === JSON.stringify(["auth", "logout"])) dashboardCache.clear();
  if (e.type === "updated" && e.action.type === "error") handleApiError("[API Mutation Error]", e.mutation.state.error);
});

const criticalPaths = new Set(["auth.me", "system.publicInfo", "dashboard.stats", "dashboard.trafficTotals", "dashboard.trafficSeries", "dashboard.trafficBreakdown", "dashboard.userTraffic"]);
const trpcFetch = (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, { ...(init ?? {}), credentials: "include" });
const trpcClient = trpc.createClient({
  links: [splitLink({
    condition: (op) => MANUAL_PROBE_QUERY_PATHS.has(op.path),
    true: httpLink({ url: "/api/trpc", transformer: superjson, fetch: (i, init) => fetchManualProbe(trpcFetch, i, init) }),
    false: splitLink({
      condition: (op) => op.type === "query" && criticalPaths.has(op.path),
      true: httpLink({ url: "/api/trpc", transformer: superjson, fetch: trpcFetch }),
      false: httpBatchLink({ url: "/api/trpc", transformer: superjson, fetch: trpcFetch }),
    }),
  })],
});

async function bootstrap() {
  document.title = readSiteBranding().siteTitle;
  const api = createTRPCQueryUtils({ queryClient, client: trpcClient });
  void api.system.publicInfo.fetch().then((info) => { document.title = saveSiteBranding(info).siteTitle; }).catch(() => {});
  void api.auth.me.fetch().then((user) => {
    if (!user || user.mustChangePassword || window.location.pathname !== "/") return;
    void api.dashboard.stats.prefetch(); void api.dashboard.trafficTotals.prefetch();
    void api.dashboard.trafficSeries.prefetch({ hours: 24, bucketMinutes: 60 }); void api.dashboard.trafficBreakdown.prefetch({ hours: 24, limit: 30 });
  }).catch(() => {});
  await initializeLanguage("");
  const { default: App } = await import("./App");
  createRoot(document.getElementById("root")!).render(<trpc.Provider client={trpcClient} queryClient={queryClient}><QueryClientProvider client={queryClient}><App /></QueryClientProvider></trpc.Provider>);
}
void bootstrap();
