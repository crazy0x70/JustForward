import { protectedProcedure, adminProcedure, router } from "../_core/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { nanoid } from "nanoid";
import * as db from "../db";
import { hostNetworkSpeed, hostNetworkSampleAgeMs } from "../../shared/hostNetworkSpeed";
import { hostNetworkLive } from "../hostNetworkLive";
import { appendPanelLog } from "../_core/panelLogger";
import { markHostMetricsWatching, pushAgentRefresh, pushAgentUpgrade } from "../agentEvents";
import { AGENT_RELEASE_REQUIRED_ASSETS } from "../agentAssets";
import { pushTunnelEndpointRefresh, requireHostAccess, requireHostsAccess } from "./helpers";
import { AGENT_VERSION, APP_VERSION, probePreferredReleaseSource, REPO_URL } from "../_core/systemRouter";
import { isReleaseSemver } from "../../shared/versions";
import { isAgentUpgradeTargetSatisfied, isAgentVersionAtLeast } from "../agentRouteUtils";
import { scheduleHostGeoRefresh } from "../hostGeo";
import { hostGeoForDisplay } from "../hostGeoDisplay";
import { normalizeHostCountryOverride } from "../../shared/hostCountry";
import { refreshHostAddressRuntime } from "../hostAddressRuntime";
import { clearTunnelRuntimeStatusForHost } from "../tunnelRuntimeStatus";
import { createQueryCache } from "../queryCache";
import { displayQueries } from "../displayQueryCache";
import { registerDatabaseCloseHook } from "../dbRuntime";
import { describePortPolicy, normalizePortAllowlist, portPolicyFrom, portPolicyHasRestriction } from "../portPolicy";
import { isValidHostOrIp as isValidNetworkHostOrIp } from "../networkAddress";
import { planAgentUpgradeWaves } from "../agentUpgradeRollout";
import { deleteHostWithImpact, getHostDeletionImpact, prepareHostDeletion } from "../hostDeletion";
import { normalizeHostIp, hostAddressOptions } from "../../shared/hostAddresses";
import { mergeAgentReportedAddress } from "../agentAddressState";
import { getAgentConnectionStats } from "../agentConnectionStats";
import { getAgentToolInventory } from "../agentToolInventory";
import { getConfiguredPanelUrl, resolvePanelUrl } from "../agentPanelUrl";
import { uniquePositiveIds } from "../repositories/repositoryUtils";
import { buildAgentInstallerCommand, CNB_REPO_URL, orderedReleaseSources, releaseDownloadCandidates, type ReleaseSourceId } from "../../shared/releaseSources";

const GITHUB_API_LIMIT_STATUSES = new Set([403, 429]);
const AGENT_RELEASE_CHECK_TIMEOUT_MS = 4_500;
const DEV_AGENT_UPGRADE_MSG = "当前面板为开发构建（dev），未绑定正式发布版本，请指定目标 Agent 版本或使用正式发布包";
const hostQueryCache = createQueryCache(500);
registerDatabaseCloseHook(() => hostQueryCache.clear());

const hostProtocolPolicyFields = ["blockHttp", "blockSocks", "blockTls"] as const;
const normalizeVersion = (v: string | null | undefined) => String(v || "").trim().replace(/^v/i, "");

function createPeriodicRunner(intervalMs: number, task: () => Promise<void>) {
  let lastAt = 0;
  let running = false;
  return () => {
    const now = Date.now();
    if (running || now - lastAt < intervalMs) return;
    running = true;
    lastAt = now;
    void task().finally(() => { running = false; });
  };
}

const scheduleStaleHostUpgradeCleanup = createPeriodicRunner(60_000, async () => {
  await db.clearStaleHostAgentUpgradeRequests().catch((error) => console.warn("[Hosts] Failed to clear stale Agent upgrade requests:", error));
});
const scheduleOrphanedAgentHostCleanup = createPeriodicRunner(60_000, async () => {
  await db.purgeOrphanedAgentHosts()
    .then((count) => { if (count > 0) console.info(`[Hosts] Purged orphaned Agent host records count=${count}`); })
    .catch((error) => console.warn("[Hosts] Failed to purge orphaned Agent hosts:", error instanceof Error ? error.message : String(error)));
});

async function refreshHostPolicyRuntime(hostId: number, reason: string) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return;
  const host = await db.getHostById(id).catch(() => null);
  await db.resetAgentRuntimeStateForHost(id);
  clearTunnelRuntimeStatusForHost(id);
  const tunnels = await db.getTunnelsByHost(id);
  appendPanelLog("info", `[Host] refresh runtime host=${id} name=${String(host?.name || `主机 #${id}`)} reason=${reason} tunnelCount=${tunnels.length}`);
  for (const tunnel of tunnels as any[]) await pushTunnelEndpointRefresh(tunnel, reason);
  pushAgentRefresh(id, reason);
}

const isValidHostOrIp = (value: unknown) => isValidNetworkHostOrIp(value, { allowUnderscore: true, allowLooseIpLiteral: true });
const hostAddressSchema = z.string().trim().min(1).max(253).refine(isValidHostOrIp, "Invalid host or IP");
const optionalHostAddressSchema = z.string().trim().max(253).nullable().optional().refine((v) => !v || isValidHostOrIp(v), "Invalid host or IP");
const networkInterfaceSchema = z.string().trim().max(32).nullable().optional().refine((v) => !v || /^[a-zA-Z0-9_.:@-]+$/.test(v), "Invalid network interface");
const hostCountryOverrideSchema = z.string().max(32).transform(normalizeHostCountryOverride).refine((v): v is string => v !== null, "请输入有效的两位国家或地区代码").nullable().optional();
const hostFilterSchema = z.object({ search: z.string().trim().max(200).optional().default(""), category: z.enum(["offline"]).optional() });
const hostSharedMutationFields = {
  geoCountryCodeOverride: hostCountryOverrideSchema,
  networkInterface: networkInterfaceSchema,
  sortOrder: z.number().int().min(0).max(200).optional(),
  entryIp: optionalHostAddressSchema,
  tunnelEntryIp: optionalHostAddressSchema,
  portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
  portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
  portAllowlist: z.string().max(2000).nullable().optional(),
  blockHttp: z.boolean().optional(),
  blockSocks: z.boolean().optional(),
  blockTls: z.boolean().optional(),
};

function githubRepoParts(repoUrl: string) {
  const match = repoUrl.match(/github\.com\/([^/]+)\/([^/#?]+)/i);
  if (!match) throw new Error("GitHub 仓库地址格式不正确");
  return { owner: match[1], repo: match[2].replace(/\.git$/i, "") };
}

async function cancelFetchBody(res: Awaited<ReturnType<typeof fetch>> | null | undefined) {
  try { await res?.body?.cancel(); } catch { /* ignore */ }
}

async function releaseAssetExistsViaDownloadUrl(tag: string, assetName: string, preferredSource?: ReleaseSourceId | null) {
  const { owner, repo } = githubRepoParts(REPO_URL);
  const directUrl = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
  const headers = { "Cache-Control": "no-cache", Pragma: "no-cache", "User-Agent": `JustForward/${APP_VERSION}` };
  for (const candidateUrl of releaseDownloadCandidates(directUrl, preferredSource)) {
    try {
      let res = await fetch(`${candidateUrl}?_=${Date.now()}`, { cache: "no-store", method: "HEAD", redirect: "follow", headers, signal: AbortSignal.timeout(AGENT_RELEASE_CHECK_TIMEOUT_MS) });
      if (res.status === 405) {
        await cancelFetchBody(res);
        res = await fetch(`${candidateUrl}?_=${Date.now()}`, { cache: "no-store", method: "GET", redirect: "follow", headers: { ...headers, Range: "bytes=0-0" }, signal: AbortSignal.timeout(AGENT_RELEASE_CHECK_TIMEOUT_MS) });
      }
      const ok = res.ok;
      await cancelFetchBody(res);
      if (ok) return true;
    } catch { /* Try next candidate. */ }
  }
  return false;
}

export async function assertAgentReleaseAssetsReady(agentVersion: string, releaseVersion = APP_VERSION) {
  const normalizedAgentVersion = normalizeVersion(agentVersion);
  const effectiveReleaseVersion = isReleaseSemver(releaseVersion) ? normalizeVersion(releaseVersion) : normalizedAgentVersion;
  if (!isReleaseSemver(effectiveReleaseVersion)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: DEV_AGENT_UPGRADE_MSG });
  const requiredAssets = [...AGENT_RELEASE_REQUIRED_ASSETS];
  const tag = `v${effectiveReleaseVersion}`;
  const { owner, repo } = githubRepoParts(REPO_URL);
  const preferredSource = await probePreferredReleaseSource();

  const findMissingAssets = (assetsList: Array<{ name?: string; state?: string; size?: number }>) => {
    const assets = new Map(assetsList.map((a) => [a.name || "", a]));
    return requiredAssets.filter((name) => {
      const a = assets.get(name);
      return !a || (a.state && a.state !== "uploaded") || Number(a.size || 0) <= 0;
    });
  };

  let lastRes: Awaited<ReturnType<typeof fetch>> | null = null;
  let apiFetchError: unknown = null;
  let incompleteMissing: string[] | null = null;
  let sawRateLimit = false;
  let sawApiError = false;
  let firstApiErrorReason = "";
  let allNotFound = true, sawNotFound = false;

  for (const source of orderedReleaseSources(preferredSource)) {
    try {
      const apiUrl = source === "cnb"
        ? `${CNB_REPO_URL}/-/releases?_=${Date.now()}`
        : `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}?_=${Date.now()}`;
      const candidateRes = await fetch(apiUrl, {
        cache: "no-store",
        headers: { Accept: source === "cnb" ? "application/json" : "application/vnd.github+json", "Cache-Control": "no-cache", Pragma: "no-cache", "User-Agent": `JustForward/${APP_VERSION}` },
        signal: AbortSignal.timeout(AGENT_RELEASE_CHECK_TIMEOUT_MS),
      });
      lastRes = candidateRes;
      if (candidateRes.ok) {
        try {
          const parsed = await candidateRes.json() as any;
          const matched = source === "cnb"
            ? (Array.isArray(parsed) ? parsed.find((i: any) => String(i?.tag_name || "").trim() === tag && !i?.draft) || null : null)
            : (parsed && typeof parsed === "object" && Array.isArray(parsed.assets) ? parsed : null);
          if (matched && Array.isArray(matched.assets)) {
            allNotFound = false;
            const missing = findMissingAssets(matched.assets);
            if (missing.length === 0) return;
            if (!incompleteMissing) incompleteMissing = missing;
            continue;
          }
          if (source === "cnb" && Array.isArray(parsed)) { sawNotFound = true; continue; }
        } catch { /* fall back */ }
        allNotFound = false;
        sawApiError = true;
        if (!firstApiErrorReason) firstApiErrorReason = `${candidateRes.status} ${candidateRes.statusText}`;
        continue;
      }
      await cancelFetchBody(candidateRes);
      if (candidateRes.status === 404) {
        sawNotFound = true;
      } else {
        allNotFound = false;
        if (GITHUB_API_LIMIT_STATUSES.has(candidateRes.status)) sawRateLimit = true;
        else sawApiError = true;
        if (!firstApiErrorReason) firstApiErrorReason = `${candidateRes.status} ${candidateRes.statusText}`;
      }
    } catch (error) {
      apiFetchError = error;
      allNotFound = false;
      sawApiError = true;
      if (!firstApiErrorReason && error instanceof Error) firstApiErrorReason = error.message;
    }
  }

  if (allNotFound && sawNotFound) {
    throw new Error(`Agent v${normalizedAgentVersion} 所需的 Release ${tag} 尚未生成，可能仍在构建中，请稍后再试`);
  }

  if (sawRateLimit || sawApiError || !lastRes) {
    const missingByUrl: string[] = [];
    for (const name of requiredAssets) if (!await releaseAssetExistsViaDownloadUrl(tag, name, preferredSource)) missingByUrl.push(name);
    if (!missingByUrl.length) return;
    if (incompleteMissing) {
      throw new Error(`Agent v${normalizedAgentVersion} 所需的 Release ${tag} 资产还未构建完成，请稍后再试：${incompleteMissing.join(", ")}`);
    }
    if (sawRateLimit) {
      throw new Error(`Release API 已限流，且无法通过下载直链确认 Release ${tag} 的 Agent 资产，请稍后再试：${missingByUrl.join(", ")}`);
    }
    const reason = firstApiErrorReason || (apiFetchError instanceof Error ? apiFetchError.message : (lastRes ? `${lastRes.status} ${lastRes.statusText}` : "Release API 不可达"));
    throw new Error(`无法验证 Release ${tag} 的 Agent 资产（${reason}），且无法通过下载直链确认：${missingByUrl.join(", ")}`);
  }

  if (incompleteMissing) {
    throw new Error(`Agent v${normalizedAgentVersion} 所需的 Release ${tag} 资产还未构建完成，请稍后再试：${incompleteMissing.join(", ")}`);
  }
  throw new Error(`无法验证 Release ${tag} 的 Agent 资产：${firstApiErrorReason || (lastRes ? `${lastRes.status} ${lastRes.statusText}` : "Release API 不可达")}`);
}

async function clearCompletedHostAgentUpgradeRequests<T extends any[]>(hostRows: T): Promise<T> {
  const completedIds: number[] = [];
  const defaultTargetVersion = isReleaseSemver(AGENT_VERSION) ? AGENT_VERSION : "";
  const cleanedRows = hostRows.map((host: any) => {
    const targetVersion = host.agentUpgradeTargetVersion || defaultTargetVersion;
    if (host.agentUpgradeRequested && host.agentVersion && targetVersion && isAgentUpgradeTargetSatisfied(host.agentVersion, targetVersion, defaultTargetVersion || undefined)) {
      completedIds.push(Number(host.id));
      return { ...host, agentUpgradeRequested: false, agentUpgradeTargetVersion: null, agentUpgradeReleaseVersion: null };
    }
    return host;
  }) as T;
  await Promise.all(completedIds.map((id) => db.clearHostAgentUpgradeRequest(id)));
  return cleanedRows;
}

async function visibleHostQueryScope(user: { id: number; role: string }) {
  if (user.role === "admin") return {} as { ownerUserId?: number; allowedHostIds?: number[]; sortUserId?: number };
  return { ownerUserId: user.id, allowedHostIds: await db.getUserEffectiveAllowedHostIds(user.id), sortUserId: user.id };
}

async function getVisibleHostsForUser(user: { id: number; role: string }, options: { scheduleGeoRefresh?: boolean } = {}): Promise<any[]> {
  const shouldScheduleGeoRefresh = options.scheduleGeoRefresh !== false;
  if (user.role === "admin") {
    const hosts = await clearCompletedHostAgentUpgradeRequests(await db.getHosts());
    if (shouldScheduleGeoRefresh) scheduleHostGeoRefresh(hosts);
    return hosts;
  }
  const visibleHosts = await clearCompletedHostAgentUpgradeRequests(await db.getHosts(user.id, await db.getUserEffectiveAllowedHostIds(user.id)));
  if (shouldScheduleGeoRefresh) scheduleHostGeoRefresh(visibleHosts);
  return db.orderVisibleHostsForUser(visibleHosts, user.id);
}

function compactHostForList(host: any, isAdmin = false) {
  const { agentToken, geoCountryCodeOverride, ...rest } = hostGeoForDisplay(host || {});
  return { ...rest, ...(isAdmin ? { geoCountryCodeOverride } : {}), connectionStats: getAgentConnectionStats(Number(host?.id)), forwardTools: getAgentToolInventory(Number(host?.id)) };
}

function compactHostStatus(host: any) {
  return {
    id: Number(host?.id || 0), isOnline: !!host?.isOnline, lastHeartbeat: host?.lastHeartbeat || null,
    connectionStats: getAgentConnectionStats(Number(host?.id)), forwardTools: getAgentToolInventory(Number(host?.id)),
    agentVersion: host?.agentVersion || null, agentUpgradeRequested: !!host?.agentUpgradeRequested,
    agentUpgradeTargetVersion: host?.agentUpgradeTargetVersion || null, agentUpgradeRequestedAt: host?.agentUpgradeRequestedAt || null, updatedAt: host?.updatedAt || null,
  };
}

function compactHostMetricSummary(row: any, isOnline = true) {
  const speed = hostNetworkSpeed(row, undefined, { isOnline });
  return {
    hostId: Number(row?.hostId || 0), cpuUsage: row?.cpuUsage ?? null, memoryUsage: row?.memoryUsage ?? null, memoryUsed: row?.memoryUsed ?? null,
    networkSpeedIn: speed.in == null ? null : Math.round(speed.in), networkSpeedOut: speed.out == null ? null : Math.round(speed.out),
    networkIn: row?.networkIn == null ? null : Math.max(0, Number(row.networkIn) || 0),
    networkOut: row?.networkOut == null ? null : Math.max(0, Number(row.networkOut) || 0),
    networkSampleAgeMs: hostNetworkSampleAgeMs(row), networkRecordedAt: row?.networkRecordedAt || null,
    uptime: row?.uptime ?? null, recordedAt: row?.recordedAt || null,
  };
}

const compactHostTrafficSummary = (row: any) => ({
  hostId: Number(row?.hostId || 0), bytesIn: Math.max(0, Number(row?.bytesIn) || 0), bytesOut: Math.max(0, Number(row?.bytesOut) || 0),
});

async function requireExistingHost(id: number) {
  const host = await db.getHostById(id);
  if (!host) throw new Error("主机不存在");
  return host;
}

function resolveUpgradeVersions(targetVersionInput?: string | null) {
  const targetVersion = normalizeVersion(targetVersionInput || AGENT_VERSION);
  if (!isReleaseSemver(targetVersion)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: DEV_AGENT_UPGRADE_MSG });
  const releaseVersion = targetVersionInput ? targetVersion : (isReleaseSemver(APP_VERSION) ? normalizeVersion(APP_VERSION) : targetVersion);
  return { targetVersion, releaseVersion };
}

function validatePortRangePair(start: number | null | undefined, end: number | null | undefined) {
  if ((start != null) !== (end != null)) throw new Error("请同时填写端口区间的起始和结束值，或同时留空");
  if (start != null && end != null && start > end) throw new Error("端口区间起始值不能大于结束值");
}

export const hostsRouter = router({
  managementCounts: adminProcedure.query(() => db.getHostManagementCounts()),
  list: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.user.role === "admin") { scheduleStaleHostUpgradeCleanup(); scheduleOrphanedAgentHostCleanup(); }
    return (await getVisibleHostsForUser(ctx.user)).map((h) => compactHostForList(h, ctx.user.role === "admin"));
  }),
  options: protectedProcedure.query(async ({ ctx }) => {
    const scope = await visibleHostQueryScope(ctx.user);
    try {
      const hosts = await db.getHostOptions(scope.ownerUserId, scope.allowedHostIds, scope.sortUserId) as any[];
      scheduleHostGeoRefresh(hosts);
      return hosts.map((host) => { const { geoCountryCodeOverride, ...display } = hostGeoForDisplay(host); return display; });
    } catch (error) {
      console.warn(`[Hosts] options projection failed user=${ctx.user.id}; falling back to list query:`, error instanceof Error ? error.message : String(error));
      const visible = await getVisibleHostsForUser(ctx.user, { scheduleGeoRefresh: false });
      scheduleHostGeoRefresh(visible);
      return visible.map((h) => compactHostForList(h));
    }
  }),
  listPage: protectedProcedure
    .input(z.object({ page: z.number().int().positive().default(1), pageSize: z.number().int().min(1).max(100).default(12) }).merge(hostFilterSchema))
    .query(async ({ input, ctx }) => {
      if (ctx.user.role === "admin") { scheduleStaleHostUpgradeCleanup(); scheduleOrphanedAgentHostCleanup(); }
      const pageQuery = { ...input, ...(await visibleHostQueryScope(ctx.user)) };
      const pageData = await displayQueries.get(ctx.user, "hosts.page", pageQuery, () => db.getHostsPage(pageQuery), { ttlMs: 2000, staleMs: 0 });
      const items = await clearCompletedHostAgentUpgradeRequests(pageData.items as any[]);
      scheduleHostGeoRefresh(items);
      let outdatedItems = 0, onlineOutdatedItems = 0, offlineUpgradeableItems = 0;
      if (isReleaseSemver(AGENT_VERSION)) {
        for (const row of pageData.versionCounts as any[]) {
          if (!row?.agentVersion || isAgentVersionAtLeast(row.agentVersion, AGENT_VERSION)) continue;
          const count = Math.max(0, Number(row.count || 0));
          outdatedItems += count;
          if (row.online) onlineOutdatedItems += count;
          else offlineUpgradeableItems += count;
        }
      }
      return {
        ...pageData, items: items.map((h) => compactHostForList(h, ctx.user.role === "admin")),
        versionCounts: undefined, outdatedItems, onlineOutdatedItems, offlineUpgradeableItems,
      };
    }),
  upgradeCandidates: adminProcedure.input(hostFilterSchema).query(async ({ input }) => {
    scheduleStaleHostUpgradeCleanup();
    if (!isReleaseSemver(AGENT_VERSION)) return { ids: [], totalItems: 0, offlineItems: 0 };
    const outdated = (await db.getHostUpgradeCandidates(input) as any[]).filter((h) => !!h.agentVersion && !isAgentVersionAtLeast(h.agentVersion, AGENT_VERSION));
    const candidates = outdated.filter((h) => {
      if (!h.isOnline) return false;
      const requestedAt = h.agentUpgradeRequestedAt ? new Date(h.agentUpgradeRequestedAt).getTime() : 0;
      return !h.agentUpgradeRequested || (requestedAt > 0 && Date.now() - requestedAt > 10 * 60 * 1000);
    });
    return { ids: candidates.map((h) => Number(h.id)), totalItems: candidates.length, offlineItems: outdated.filter((h) => !h.isOnline).length };
  }),
  statusSummary: protectedProcedure
    .input(z.object({ hostIds: z.array(z.number().int().positive()).max(100).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const requestedIds = uniquePositiveIds(input?.hostIds || []).sort((a, b) => a - b);
      if (!requestedIds.length) return [];
      const query = { ...(await visibleHostQueryScope(ctx.user)), hostIds: requestedIds };
      return (await displayQueries.get(ctx.user, "hosts.status", query, () => db.getHostStatusRows(query))).map(compactHostStatus).filter((h: ReturnType<typeof compactHostStatus>) => h.id > 0);
    }),
  summary: protectedProcedure.input(hostFilterSchema.optional()).query(({ input, ctx }) => displayQueries.get(ctx.user, "hosts.summary", input, async () => {
    const summaryScope = await db.getHostSummaryScope({ ...(await visibleHostQueryScope(ctx.user)), ...input });
    const [metricSnapshots, trafficRows] = await Promise.all([
      db.getLatestHostMetricSnapshots(summaryScope.onlineHostIds),
      db.getHostTrafficSummary(summaryScope.hostIds),
    ]);
    const instantTraffic = db.summarizeHostInstantTraffic(metricSnapshots);
    let totalTrafficIn = 0, totalTrafficOut = 0;
    for (const row of trafficRows as any[]) {
      totalTrafficIn += Math.max(0, Number(row?.bytesIn) || 0);
      totalTrafficOut += Math.max(0, Number(row?.bytesOut) || 0);
    }
    return {
      totalHosts: summaryScope.totalHosts, onlineHosts: summaryScope.onlineHosts,
      currentTrafficIn: instantTraffic.currentTrafficIn, currentTrafficOut: instantTraffic.currentTrafficOut,
      currentTrafficTotal: instantTraffic.currentTrafficTotal, measuredHosts: instantTraffic.measuredHosts,
      totalTrafficIn, totalTrafficOut, totalTraffic: totalTrafficIn + totalTrafficOut,
    };
  })),
  listAll: adminProcedure.query(async () => {
    const hosts = await clearCompletedHostAgentUpgradeRequests(await db.getHosts());
    scheduleHostGeoRefresh(hosts);
    return hosts.map((h: any) => compactHostForList(h, true));
  }),
  getById: protectedProcedure.input(z.object({ id: z.number() })).query(async ({ input, ctx }) => {
    const host = await db.getHostById(input.id);
    if (!host) return null;
    if (ctx.user.role !== "admin" && host.userId !== ctx.user.id && !(await db.checkUserHostPermission(ctx.user.id, host.id))) return null;
    return compactHostForList(host, ctx.user.role === "admin");
  }),
  getInstallCommand: adminProcedure.input(z.object({ hostId: z.number().int().positive() })).query(async ({ input, ctx }) => {
    const host = await db.getHostById(input.hostId);
    if (!host) throw new TRPCError({ code: "NOT_FOUND", message: "主机不存在" });
    let token = String((host as any).agentToken || "").trim();
    if (!token) { token = nanoid(32); await db.updateHost(input.hostId, { agentToken: token } as any); }
    const panelBackendUrl = (ctx.req ? await resolvePanelUrl(ctx.req) : await getConfiguredPanelUrl()).replace(/\/+$/, "");
    if (!panelBackendUrl) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "无法解析面板地址，请先在系统设置中配置面板后端地址" });
    return {
      installCommand: buildAgentInstallerCommand({ action: "install", panelUrl: panelBackendUrl, token }),
      uninstallCommand: buildAgentInstallerCommand({ action: "uninstall", panelUrl: panelBackendUrl }),
      panelBackendUrl,
    };
  }),
  create: adminProcedure
    .input(z.object({ name: z.string().min(1).max(128), ip: hostAddressSchema, hostType: z.enum(["master", "slave"]).default("slave"), ...hostSharedMutationFields }))
    .mutation(async ({ input, ctx }) => {
      validatePortRangePair(input.portRangeStart, input.portRangeEnd);
      const agentToken = nanoid(32);
      const id = await db.createHost({
        name: input.name, ip: input.ip, geoCountryCodeOverride: input.geoCountryCodeOverride ?? null, hostType: input.hostType,
        agentToken, networkInterface: input.networkInterface || null, sortOrder: input.sortOrder ?? 0,
        entryIp: input.entryIp || null, tunnelEntryIp: input.tunnelEntryIp || null,
        portRangeStart: input.portRangeStart ?? null, portRangeEnd: input.portRangeEnd ?? null,
        portAllowlist: normalizePortAllowlist(input.portAllowlist) || null,
        blockHttp: !!input.blockHttp, blockSocks: !!input.blockSocks, blockTls: !!input.blockTls, userId: ctx.user.id,
      } as any);
      return { id, agentToken };
    }),
  reorder: protectedProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(2000), startIndex: z.number().int().min(0).max(1_000_000).optional().default(0) }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.role === "admin") await db.reorderHosts(input.ids, undefined, input.startIndex);
      else await db.reorderVisibleHostsForUser(input.ids, ctx.user.id, (await visibleHostQueryScope(ctx.user)).allowedHostIds, input.startIndex);
      return { success: true };
    }),
  update: adminProcedure
    .input(z.object({
      id: z.number(), name: z.string().min(1).max(128).optional(), ip: hostAddressSchema.optional(),
      preferredIpv4: z.string().trim().max(45).nullable().optional(), preferredIpv6: z.string().trim().max(45).nullable().optional(),
      hostType: z.enum(["master", "slave"]).optional(), ...hostSharedMutationFields,
    }))
    .mutation(async ({ input, ctx }) => {
      const host = await requireExistingHost(input.id);
      const pStart = input.portRangeStart !== undefined ? input.portRangeStart : (host as any).portRangeStart;
      const pEnd = input.portRangeEnd !== undefined ? input.portRangeEnd : (host as any).portRangeEnd;
      if (input.portRangeStart !== undefined || input.portRangeEnd !== undefined) validatePortRangePair(pStart, pEnd);
      else if (pStart != null && pEnd != null && pStart > pEnd) throw new Error("端口区间起始值不能大于结束值");
      const nextPortAllowlist = input.portAllowlist !== undefined ? normalizePortAllowlist(input.portAllowlist) : String((host as any).portAllowlist || "");
      const { id, ...data } = input;
      if (data.preferredIpv4 !== undefined || data.preferredIpv6 !== undefined) {
        for (const [field, family] of [["preferredIpv4", "ipv4"], ["preferredIpv6", "ipv6"]] as const) {
          if (data[field] === undefined) continue;
          const value = data[field] ? normalizeHostIp(data[field], family) : null;
          if (data[field] && (!value || (!hostAddressOptions(host, family).includes(value) && value !== (host as any)[field]))) {
            throw new Error("主 IP 必须从该主机已检测到的对应地址中选择");
          }
          data[field] = value;
        }
        Object.assign(data, mergeAgentReportedAddress({ ipv4: host.ipv4, ipv6: host.ipv6 }, { ...host, ...data }));
      }
      if (data.networkInterface !== undefined) data.networkInterface = data.networkInterface || null;
      if (data.sortOrder !== undefined) data.sortOrder = Math.min(200, Math.max(0, Math.floor(Number(data.sortOrder) || 0)));
      if (data.entryIp !== undefined) data.entryIp = data.entryIp || null;
      if (data.tunnelEntryIp !== undefined) data.tunnelEntryIp = data.tunnelEntryIp || null;
      if (data.portAllowlist !== undefined) data.portAllowlist = nextPortAllowlist || null;

      const protocolPolicyChanged = hostProtocolPolicyFields.some((k) => (data as any)[k] !== undefined && !!(data as any)[k] !== !!(host as any)[k]);
      const portRangeChanged = ["portRangeStart", "portRangeEnd"].some((k) => (data as any)[k] !== undefined && Number((data as any)[k] ?? 0) !== Number((host as any)[k] ?? 0))
        || (data.portAllowlist !== undefined && nextPortAllowlist !== String((host as any).portAllowlist || ""));
      const entryChanged = ["entryIp", "tunnelEntryIp", "ip", "ipv4", "ipv6"].some((k) => (data as any)[k] !== undefined && String((data as any)[k] || "") !== String((host as any)[k] || ""));
      if (entryChanged) Object.assign(data as any, { geoCountryCode: null, geoCountryName: null, geoRegion: null, geoEmoji: null, geoLatitudeMicro: null, geoLongitudeMicro: null, geoUpdatedAt: null });

      await db.updateHost(id, data as any);
      if (data.geoCountryCodeOverride !== undefined && data.geoCountryCodeOverride !== host.geoCountryCodeOverride) displayQueries.invalidate(ctx.user);
      if (entryChanged) {
        await refreshHostAddressRuntime(id, host, "host-address-updated");
        await db.runForwardGroupsForHostAddressChange(id, "host-address-updated");
      }
      if (portRangeChanged) {
        const policySource = { portRangeStart: pStart, portRangeEnd: pEnd, portAllowlist: nextPortAllowlist };
        const nextPolicy = portPolicyFrom(policySource);
        const disabledCount = await db.disableForwardRulesOutsideHostPortRange(
          id, policySource,
          portPolicyHasRestriction(nextPolicy) ? `入口端口不在当前主机允许范围 ${describePortPolicy(nextPolicy)} 内，请修改端口后再启用。` : "主机端口限制已变更，请确认端口后再启用。",
        );
        if (disabledCount > 0) console.info(`[HostPolicy] disabled out-of-range rules host=${id} count=${disabledCount} range=${pStart ?? "-"}-${pEnd ?? "-"}`);
        await refreshHostPolicyRuntime(id, "host-port-policy-updated");
      }
      if (protocolPolicyChanged) await refreshHostPolicyRuntime(id, "host-protocol-policy-updated");
      return { success: true };
    }),
  prepareDelete: adminProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ input }) => { await requireExistingHost(input.id); return prepareHostDeletion(input.id); }),
  deleteImpact: adminProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({ input }) => { await requireExistingHost(input.id); return getHostDeletionImpact(input.id); }),
  delete: adminProcedure
    .input(z.object({ id: z.number().int().positive(), confirmOfflineCleanup: z.boolean().optional(), uninstallAgent: z.boolean().optional().default(true) }))
    .mutation(async ({ input }) => {
      await requireExistingHost(input.id);
      const result = await deleteHostWithImpact(input.id, input.confirmOfflineCleanup, input.uninstallAgent);
      hostQueryCache.clear((key) => key.endsWith(`:${input.id}`) || key.includes(`:${input.id}:`));
      return result;
    }),
  metrics: protectedProcedure
    .input(z.object({ hostId: z.number(), limit: z.number().int().min(1).max(1440).default(60), live: z.boolean().optional() }))
    .query(async ({ input, ctx }) => {
      await requireHostAccess(ctx, input.hostId);
      const rows = input.live ? await db.getLatestHostMetrics(input.hostId, input.limit) : await hostQueryCache.get(
        `metrics:${ctx.user.id}:${input.hostId}:${input.limit}`, { ttlMs: 10_000, staleMs: 60_000 }, () => db.getLatestHostMetrics(input.hostId, input.limit),
      );
      return rows.map((row: any, index: number) => {
        const metric = index === 0 && input.limit <= 2 ? hostNetworkLive.merge(row) : row;
        return { ...metric, networkSampleAgeMs: hostNetworkSampleAgeMs(metric) };
      });
    }),
  latestMetricsSummary: protectedProcedure
    .input(z.object({ hostIds: z.array(z.number()).max(500).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const hostIds = uniquePositiveIds(input?.hostIds || []);
      if (!hostIds.length) return [];
      await requireHostsAccess(ctx, hostIds);
      const [rows, statuses] = await Promise.all([displayQueries.metrics("hosts.metrics", hostIds, () => db.getLatestHostMetricRows(hostIds)), db.getHostStatusRows({ hostIds })]);
      const onlineHostIds = new Set(statuses.filter((h: { isOnline?: boolean }) => h.isOnline).map((h: { id: number }) => Number(h.id)));
      return (rows as any[]).map((row) => compactHostMetricSummary(row, onlineHostIds.has(Number(row.hostId)))).filter((row) => row.hostId > 0);
    }),
  traffic: protectedProcedure.input(z.object({ hostId: z.number() })).query(async ({ input, ctx }) => { await requireHostAccess(ctx, input.hostId); return db.getHostTraffic(input.hostId); }),
  trafficSummary: protectedProcedure
    .input(z.object({ hostIds: z.array(z.number()).max(500).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const hostIds = uniquePositiveIds(input?.hostIds || []);
      if (ctx.user.role !== "admin" && !hostIds.length) return [];
      const scopeIds = ctx.user.role !== "admin" || hostIds.length > 0 ? hostIds : undefined;
      if (scopeIds) await requireHostsAccess(ctx, scopeIds);
      const rows = await displayQueries.metrics("hosts.traffic", scopeIds, () => db.getHostTrafficSummary(scopeIds));
      return (rows as any[]).map(compactHostTrafficSummary).filter((row) => row.hostId > 0);
    }),
  watchMetrics: protectedProcedure.input(z.object({ hostIds: z.array(z.number()).max(200) })).mutation(async ({ input, ctx }) => {
    await requireHostsAccess(ctx, input.hostIds);
    const allowed = Array.from(new Set(input.hostIds));
    for (const hostId of markHostMetricsWatching(allowed)) pushAgentRefresh(hostId, "metrics-watch");
    return { success: true, count: allowed.length };
  }),
  requestAgentUpgrade: adminProcedure
    .input(z.object({ hostId: z.number(), targetVersion: z.string().max(64).nullable().optional() }))
    .mutation(async ({ input }) => {
      const host = await requireExistingHost(input.hostId);
      const { targetVersion, releaseVersion } = resolveUpgradeVersions(input.targetVersion);
      if (!(host as any).isOnline) return { success: true, pushed: false, alreadyLatest: false, skippedOffline: true };
      const currentVersion = normalizeVersion((host as any).agentVersion);
      if (currentVersion && isAgentVersionAtLeast(currentVersion, targetVersion)) return { success: true, pushed: false, alreadyLatest: true };
      appendPanelLog("info", `[AgentUpgrade] request host=${host.id} name=${host.name} current=${currentVersion || "-"} target=${targetVersion}`);
      await assertAgentReleaseAssetsReady(targetVersion, releaseVersion);
      await db.requestHostAgentUpgrade(input.hostId, targetVersion, releaseVersion);
      return { success: true, pushed: pushAgentUpgrade(input.hostId, targetVersion, releaseVersion) };
    }),
  requestAgentUpgradeMany: adminProcedure
    .input(z.object({ hostIds: z.array(z.number()).min(1).max(500), targetVersion: z.string().max(64).nullable().optional() }))
    .mutation(async ({ input }) => {
      const { targetVersion, releaseVersion } = resolveUpgradeVersions(input.targetVersion);
      let requested = 0, pushed = 0, skippedLatest = 0, skippedOffline = 0, scheduled = 0;
      const missing: number[] = [];
      const onlineHosts: any[] = [];
      for (const hostId of uniquePositiveIds(input.hostIds)) {
        const host = await db.getHostById(hostId);
        if (!host) missing.push(hostId);
        else if (!(host as any).isOnline) skippedOffline += 1;
        else onlineHosts.push(host);
      }
      if (onlineHosts.length > 0) await assertAgentReleaseAssetsReady(targetVersion, releaseVersion);
      const upgradeHosts = onlineHosts.filter((host) => {
        const cur = normalizeVersion((host as any).agentVersion);
        if (cur && isAgentVersionAtLeast(cur, targetVersion)) { skippedLatest += 1; return false; }
        return true;
      });
      for (const { host, wave, delayMs, requestedAt } of planAgentUpgradeWaves(upgradeHosts)) {
        appendPanelLog("info", `[AgentUpgrade] request host=${host.id} name=${host.name} current=${normalizeVersion((host as any).agentVersion) || "-"} target=${targetVersion} batch=true wave=${wave + 1} delayMs=${delayMs}`);
        await db.requestHostAgentUpgrade(host.id, targetVersion, releaseVersion, requestedAt);
        requested += 1;
        if (delayMs === 0) {
          if (pushAgentUpgrade(host.id, targetVersion, releaseVersion)) pushed += 1;
        } else {
          scheduled += 1;
          const timer = setTimeout(() => {
            void db.getHostById(Number(host.id)).then((cur: any) => {
              if (cur?.agentUpgradeRequested && normalizeVersion(cur.agentUpgradeTargetVersion) === targetVersion) {
                pushAgentUpgrade(host.id, targetVersion, cur.agentUpgradeReleaseVersion || releaseVersion);
              }
            }).catch((error) => console.warn(`[AgentUpgrade] scheduled push failed host=${host.id}: ${error instanceof Error ? error.message : String(error)}`));
          }, delayMs);
          timer.unref?.();
        }
      }
      return { success: true, requested, pushed, scheduled, missing, skippedLatest, skippedOffline };
    }),
});
