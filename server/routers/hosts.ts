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
import { AGENT_VERSION, APP_VERSION, githubRepoParts, noCacheHeaders, probePreferredReleaseSource, REPO_URL } from "../_core/systemRouter";
import { isReleaseSemver } from "../../shared/versions";
import { isAgentUpgradeTargetSatisfied, isAgentVersionAtLeast, legacyAgentUpgradeCnbAccelerator, normalizeVersion } from "../agentRouteUtils";
import { scheduleHostGeoRefresh } from "../hostGeo";
import { hostGeoForDisplay } from "../hostGeoDisplay";
import { normalizeHostCountryOverride } from "../../shared/hostCountry";
import { refreshHostAddressRuntime } from "../hostAddressRuntime";
import { clearTunnelRuntimeStatusForHost } from "../tunnelRuntimeStatus";
import { createQueryCache } from "../queryCache";
import { displayQueries } from "../displayQueryCache";
import { registerDatabaseCloseHook } from "../dbRuntime";
import { describePortPolicy, normalizePortAllowlist, portPolicyFrom, portPolicyHasRestriction } from "../portPolicy";
import { isValidHostOrIp as isValidNetHost } from "../networkAddress";
import { planAgentUpgradeWaves } from "../agentUpgradeRollout";
import { deleteHostWithImpact, getHostDeletionImpact, prepareHostDeletion } from "../hostDeletion";
import { normalizeHostIp, hostAddressOptions } from "../../shared/hostAddresses";
import { mergeAgentReportedAddress } from "../agentAddressState";
import { getAgentConnectionStats } from "../agentConnectionStats";
import { getAgentToolInventory } from "../agentToolInventory";
import { getConfiguredPanelUrl, resolvePanelUrl } from "../agentPanelUrl";
import { uniquePositiveIds } from "../repositories/repositoryUtils";
import { buildAgentInstallerCommand, CNB_REPO_URL, orderedReleaseSources, releaseDownloadCandidates, type ReleaseSourceId } from "../../shared/releaseSources";

const DEV_AGENT_UPGRADE_MSG = "当前面板为开发构建（dev），未绑定正式发布版本，请指定目标 Agent 版本或使用正式发布包";
const hostQueryCache = createQueryCache(500);
registerDatabaseCloseHook(() => hostQueryCache.clear());
const periodicRunner = (ms: number, task: () => Promise<void>) => { let last = 0, busy = false; return () => { const now = Date.now(); if (busy || now - last < ms) return; busy = true; last = now; void task().finally(() => { busy = false; }); }; };
const cleanupStaleUpgrades = periodicRunner(60_000, async () => { await db.clearStaleHostAgentUpgradeRequests().catch((e) => console.warn("[Hosts] Failed to clear stale Agent upgrade requests:", e)); });
const cleanupOrphanHosts = periodicRunner(60_000, async () => { await db.purgeOrphanedAgentHosts().then((n) => { if (n > 0) console.info(`[Hosts] Purged orphaned Agent host records count=${n}`); }).catch((e) => console.warn("[Hosts] Failed to purge orphaned Agent hosts:", e instanceof Error ? e.message : String(e))); });
async function refreshHostPolicyRuntime(hostId: number, reason: string) {
  const id = Number(hostId); if (!Number.isFinite(id) || id <= 0) return;
  const host = await db.getHostById(id).catch(() => null);
  await db.resetAgentRuntimeStateForHost(id); clearTunnelRuntimeStatusForHost(id);
  const tunnels = await db.getTunnelsByHost(id);
  appendPanelLog("info", `[Host] refresh runtime host=${id} name=${String(host?.name || `主机 #${id}`)} reason=${reason} tunnelCount=${tunnels.length}`);
  for (const t of tunnels as any[]) await pushTunnelEndpointRefresh(t, reason);
  pushAgentRefresh(id, reason);
}
const isValidHostOrIp = (v: unknown) => isValidNetHost(v, { allowUnderscore: true, allowLooseIpLiteral: true });
const hostAddressSchema = z.string().trim().min(1).max(253).refine(isValidHostOrIp, "Invalid host or IP");
const optionalHostAddressSchema = z.string().trim().max(253).nullable().optional().refine((v) => !v || isValidHostOrIp(v), "Invalid host or IP");
const hostFilterSchema = z.object({ search: z.string().trim().max(200).optional().default(""), category: z.enum(["offline"]).optional() });
const hostSharedFields = {
  geoCountryCodeOverride: z.string().max(32).transform(normalizeHostCountryOverride).refine((v): v is string => v !== null, "请输入有效的两位国家或地区代码").nullable().optional(),
  networkInterface: z.string().trim().max(32).nullable().optional().refine((v) => !v || /^[a-zA-Z0-9_.:@-]+$/.test(v), "Invalid network interface"),
  sortOrder: z.number().int().min(0).max(200).optional(), entryIp: optionalHostAddressSchema, tunnelEntryIp: optionalHostAddressSchema,
  portRangeStart: z.number().int().min(1).max(65535).nullable().optional(), portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
  portAllowlist: z.string().max(2000).nullable().optional(), blockHttp: z.boolean().optional(), blockSocks: z.boolean().optional(), blockTls: z.boolean().optional(),
};
const cancelBody = async (res: Response | null | undefined) => { try { await res?.body?.cancel(); } catch {} };
async function releaseAssetExists(tag: string, name: string, preferred?: ReleaseSourceId | null) {
  const { owner, repo } = githubRepoParts(REPO_URL), direct = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`, headers = noCacheHeaders();
  for (const url of releaseDownloadCandidates(direct, preferred)) {
    try {
      let res = await fetch(`${url}?_=${Date.now()}`, { cache: "no-store", method: "HEAD", redirect: "follow", headers, signal: AbortSignal.timeout(4_500) });
      if (res.status === 405) { await cancelBody(res); res = await fetch(`${url}?_=${Date.now()}`, { cache: "no-store", method: "GET", redirect: "follow", headers: { ...headers, Range: "bytes=0-0" }, signal: AbortSignal.timeout(4_500) }); }
      const ok = res.ok; await cancelBody(res); if (ok) return true;
    } catch {}
  }
  return false;
}
export async function assertAgentReleaseAssetsReady(agentVersion: string, releaseVersion = APP_VERSION) {
  const normAgent = normalizeVersion(agentVersion), effRel = isReleaseSemver(releaseVersion) ? normalizeVersion(releaseVersion) : normAgent;
  if (!isReleaseSemver(effRel)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: DEV_AGENT_UPGRADE_MSG });
  const required = [...AGENT_RELEASE_REQUIRED_ASSETS], tag = `v${effRel}`, { owner, repo } = githubRepoParts(REPO_URL), preferred = await probePreferredReleaseSource();
  let lastRes: Response | null = null, apiErr: unknown = null, incomplete: string[] | null = null, sawRateLimit = false, sawApiErr = false, firstErr = "", all404 = true, saw404 = false;
  for (const source of orderedReleaseSources(preferred)) {
    try {
      const apiUrl = source === "cnb" ? `${CNB_REPO_URL}/-/releases?_=${Date.now()}` : `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}?_=${Date.now()}`;
      const res = await fetch(apiUrl, { cache: "no-store", headers: noCacheHeaders({ Accept: source === "cnb" ? "application/json" : "application/vnd.github+json" }), signal: AbortSignal.timeout(4_500) });
      lastRes = res;
      if (res.ok) {
        try {
          const parsed = await res.json() as any, matched = source === "cnb" ? (Array.isArray(parsed) ? parsed.find((i: any) => String(i?.tag_name || "").trim() === tag && !i?.draft) || null : null) : (parsed && typeof parsed === "object" && Array.isArray(parsed.assets) ? parsed : null);
          if (matched && Array.isArray(matched.assets)) {
            all404 = false;
            const byName = new Map<string, any>(matched.assets.map((a: any) => [a.name || "", a])), missing = required.filter((n) => { const a = byName.get(n); return !a || (a.state && a.state !== "uploaded") || Number(a.size || 0) <= 0; });
            if (!missing.length) return;
            incomplete ??= missing; continue;
          }
          if (source === "cnb" && Array.isArray(parsed)) { saw404 = true; continue; }
        } catch {}
        all404 = false; sawApiErr = true; firstErr ||= `${res.status} ${res.statusText}`; continue;
      }
      await cancelBody(res);
      if (res.status === 404) saw404 = true;
      else { all404 = false; if (res.status === 403 || res.status === 429) sawRateLimit = true; else sawApiErr = true; firstErr ||= `${res.status} ${res.statusText}`; }
    } catch (err) { apiErr = err; all404 = false; sawApiErr = true; if (!firstErr && err instanceof Error) firstErr = err.message; }
  }
  if (all404 && saw404) throw new Error(`Agent v${normAgent} 所需的 Release ${tag} 尚未生成，可能仍在构建中，请稍后再试`);
  if (sawRateLimit || sawApiErr || !lastRes) {
    const missingByUrl: string[] = [];
    for (const name of required) if (!await releaseAssetExists(tag, name, preferred)) missingByUrl.push(name);
    if (!missingByUrl.length) return;
    if (incomplete) throw new Error(`Agent v${normAgent} 所需的 Release ${tag} 资产还未构建完成，请稍后再试：${incomplete.join(", ")}`);
    if (sawRateLimit) throw new Error(`Release API 已限流，且无法通过下载直链确认 Release ${tag} 的 Agent 资产，请稍后再试：${missingByUrl.join(", ")}`);
    throw new Error(`无法验证 Release ${tag} 的 Agent 资产（${firstErr || (apiErr instanceof Error ? apiErr.message : (lastRes ? `${lastRes.status} ${lastRes.statusText}` : "Release API 不可达"))}），且无法通过下载直链确认：${missingByUrl.join(", ")}`);
  }
  if (incomplete) throw new Error(`Agent v${normAgent} 所需的 Release ${tag} 资产还未构建完成，请稍后再试：${incomplete.join(", ")}`);
  throw new Error(`无法验证 Release ${tag} 的 Agent 资产：${firstErr || (lastRes ? `${lastRes.status} ${lastRes.statusText}` : "Release API 不可达")}`);
}
async function clearCompletedUpgrades<T extends any[]>(rows: T): Promise<T> {
  const doneIds: number[] = [], defTarget = isReleaseSemver(AGENT_VERSION) ? AGENT_VERSION : "";
  const cleaned = rows.map((h: any) => { const target = h.agentUpgradeTargetVersion || defTarget; if (h.agentUpgradeRequested && h.agentVersion && target && isAgentUpgradeTargetSatisfied(h.agentVersion, target, defTarget || undefined)) { doneIds.push(Number(h.id)); return { ...h, agentUpgradeRequested: false, agentUpgradeTargetVersion: null, agentUpgradeReleaseVersion: null }; } return h; }) as T;
  await Promise.all(doneIds.map((id) => db.clearHostAgentUpgradeRequest(id)));
  return cleaned;
}
const visibleHostScope = async (user: { id: number; role: string }) => user.role === "admin" ? ({} as { ownerUserId?: number; allowedHostIds?: number[]; sortUserId?: number }) : { ownerUserId: user.id, allowedHostIds: await db.getUserEffectiveAllowedHostIds(user.id), sortUserId: user.id };
async function getVisibleHostsForUser(user: { id: number; role: string }, scheduleGeo = true): Promise<any[]> {
  const rows = await clearCompletedUpgrades(user.role === "admin" ? await db.getHosts() : await db.getHosts(user.id, await db.getUserEffectiveAllowedHostIds(user.id)));
  if (scheduleGeo) scheduleHostGeoRefresh(rows);
  return user.role === "admin" ? rows : db.orderVisibleHostsForUser(rows, user.id);
}
const compactHost = (h: any, isAdmin = false) => { const { agentToken, geoCountryCodeOverride, ...rest } = hostGeoForDisplay(h || {}); return { ...rest, ...(isAdmin ? { geoCountryCodeOverride } : {}), connectionStats: getAgentConnectionStats(Number(h?.id)), forwardTools: getAgentToolInventory(Number(h?.id)) }; };
const compactStatus = (h: any) => ({ id: Number(h?.id || 0), isOnline: !!h?.isOnline, lastHeartbeat: h?.lastHeartbeat || null, connectionStats: getAgentConnectionStats(Number(h?.id)), forwardTools: getAgentToolInventory(Number(h?.id)), agentVersion: h?.agentVersion || null, agentUpgradeRequested: !!h?.agentUpgradeRequested, agentUpgradeTargetVersion: h?.agentUpgradeTargetVersion || null, agentUpgradeRequestedAt: h?.agentUpgradeRequestedAt || null, updatedAt: h?.updatedAt || null });
const compactMetric = (row: any, isOnline = true) => { const sp = hostNetworkSpeed(row, undefined, { isOnline }); return { hostId: Number(row?.hostId || 0), cpuUsage: row?.cpuUsage ?? null, memoryUsage: row?.memoryUsage ?? null, memoryUsed: row?.memoryUsed ?? null, networkSpeedIn: sp.in == null ? null : Math.round(sp.in), networkSpeedOut: sp.out == null ? null : Math.round(sp.out), networkIn: row?.networkIn == null ? null : Math.max(0, Number(row.networkIn) || 0), networkOut: row?.networkOut == null ? null : Math.max(0, Number(row.networkOut) || 0), networkSampleAgeMs: hostNetworkSampleAgeMs(row), networkRecordedAt: row?.networkRecordedAt || null, uptime: row?.uptime ?? null, recordedAt: row?.recordedAt || null }; };
const requireHost = async (id: number) => { const h = await db.getHostById(id); if (!h) throw new Error("主机不存在"); return h; };
const resolveUpgradeVersions = (targetIn?: string | null) => { const targetVersion = normalizeVersion(targetIn || AGENT_VERSION); if (!isReleaseSemver(targetVersion)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: DEV_AGENT_UPGRADE_MSG }); return { targetVersion, releaseVersion: targetIn ? targetVersion : (isReleaseSemver(APP_VERSION) ? normalizeVersion(APP_VERSION) : targetVersion) }; };
const validatePortRangePair = (s: number | null | undefined, e: number | null | undefined) => { if ((s != null) !== (e != null)) throw new Error("请同时填写端口区间的起始和结束值，或同时留空"); if (s != null && e != null && s > e) throw new Error("端口区间起始值不能大于结束值"); };

export const hostsRouter = router({
  managementCounts: adminProcedure.query(() => db.getHostManagementCounts()),
  list: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.user.role === "admin") { cleanupStaleUpgrades(); cleanupOrphanHosts(); }
    return (await getVisibleHostsForUser(ctx.user)).map((h) => compactHost(h, ctx.user.role === "admin"));
  }),
  options: protectedProcedure.query(async ({ ctx }) => {
    const scope = await visibleHostScope(ctx.user);
    try {
      const hosts = await db.getHostOptions(scope.ownerUserId, scope.allowedHostIds, scope.sortUserId) as any[];
      scheduleHostGeoRefresh(hosts);
      return hosts.map((h) => { const { geoCountryCodeOverride, ...display } = hostGeoForDisplay(h); return display; });
    } catch (err) {
      console.warn(`[Hosts] options projection failed user=${ctx.user.id}; falling back to list query:`, err instanceof Error ? err.message : String(err));
      const visible = await getVisibleHostsForUser(ctx.user, false); scheduleHostGeoRefresh(visible);
      return visible.map((h) => compactHost(h));
    }
  }),
  listPage: protectedProcedure.input(z.object({ page: z.number().int().positive().default(1), pageSize: z.number().int().min(1).max(100).default(12) }).merge(hostFilterSchema)).query(async ({ input, ctx }) => {
    if (ctx.user.role === "admin") { cleanupStaleUpgrades(); cleanupOrphanHosts(); }
    const pageQuery = { ...input, ...(await visibleHostScope(ctx.user)) }, pageData = await displayQueries.get(ctx.user, "hosts.page", pageQuery, () => db.getHostsPage(pageQuery), { ttlMs: 2000, staleMs: 0 });
    const items = await clearCompletedUpgrades(pageData.items as any[]); scheduleHostGeoRefresh(items);
    let outdatedItems = 0, onlineOutdatedItems = 0, offlineUpgradeableItems = 0;
    if (isReleaseSemver(AGENT_VERSION)) for (const row of pageData.versionCounts as any[]) {
      if (!row?.agentVersion || isAgentVersionAtLeast(row.agentVersion, AGENT_VERSION)) continue;
      const c = Math.max(0, Number(row.count || 0)); outdatedItems += c; if (row.online) onlineOutdatedItems += c; else offlineUpgradeableItems += c;
    }
    return { ...pageData, items: items.map((h) => compactHost(h, ctx.user.role === "admin")), versionCounts: undefined, outdatedItems, onlineOutdatedItems, offlineUpgradeableItems };
  }),
  upgradeCandidates: adminProcedure.input(hostFilterSchema).query(async ({ input }) => {
    cleanupStaleUpgrades();
    if (!isReleaseSemver(AGENT_VERSION)) return { ids: [], totalItems: 0, offlineItems: 0 };
    const outdated = (await db.getHostUpgradeCandidates(input) as any[]).filter((h) => !!h.agentVersion && !isAgentVersionAtLeast(h.agentVersion, AGENT_VERSION));
    const candidates = outdated.filter((h) => h.isOnline && (!h.agentUpgradeRequested || (h.agentUpgradeRequestedAt && Date.now() - new Date(h.agentUpgradeRequestedAt).getTime() > 600_000)));
    return { ids: candidates.map((h) => Number(h.id)), totalItems: candidates.length, offlineItems: outdated.filter((h) => !h.isOnline).length };
  }),
  statusSummary: protectedProcedure.input(z.object({ hostIds: z.array(z.number().int().positive()).max(100).optional() }).optional()).query(async ({ input, ctx }) => {
    const requestedIds = uniquePositiveIds(input?.hostIds || []).sort((a, b) => a - b); if (!requestedIds.length) return [];
    const query = { ...(await visibleHostScope(ctx.user)), hostIds: requestedIds };
    return (await displayQueries.get(ctx.user, "hosts.status", query, () => db.getHostStatusRows(query))).map(compactStatus).filter((h: ReturnType<typeof compactStatus>) => h.id > 0);
  }),
  summary: protectedProcedure.input(hostFilterSchema.optional()).query(({ input, ctx }) => displayQueries.get(ctx.user, "hosts.summary", input, async () => {
    const scope = await db.getHostSummaryScope({ ...(await visibleHostScope(ctx.user)), ...input }), [snaps, trafficRows] = await Promise.all([db.getLatestHostMetricSnapshots(scope.onlineHostIds), db.getHostTrafficSummary(scope.hostIds)]);
    const instant = db.summarizeHostInstantTraffic(snaps);
    let totalTrafficIn = 0, totalTrafficOut = 0;
    for (const r of trafficRows as any[]) { totalTrafficIn += Math.max(0, Number(r?.bytesIn) || 0); totalTrafficOut += Math.max(0, Number(r?.bytesOut) || 0); }
    return { totalHosts: scope.totalHosts, onlineHosts: scope.onlineHosts, currentTrafficIn: instant.currentTrafficIn, currentTrafficOut: instant.currentTrafficOut, currentTrafficTotal: instant.currentTrafficTotal, measuredHosts: instant.measuredHosts, totalTrafficIn, totalTrafficOut, totalTraffic: totalTrafficIn + totalTrafficOut };
  })),
  listAll: adminProcedure.query(async () => { const hosts = await clearCompletedUpgrades(await db.getHosts()); scheduleHostGeoRefresh(hosts); return hosts.map((h: any) => compactHost(h, true)); }),
  getById: protectedProcedure.input(z.object({ id: z.number() })).query(async ({ input, ctx }) => {
    const host = await db.getHostById(input.id);
    if (!host || (ctx.user.role !== "admin" && host.userId !== ctx.user.id && !(await db.checkUserHostPermission(ctx.user.id, host.id)))) return null;
    return compactHost(host, ctx.user.role === "admin");
  }),
  getInstallCommand: adminProcedure.input(z.object({ hostId: z.number().int().positive() })).query(async ({ input, ctx }) => {
    const host = await db.getHostById(input.hostId); if (!host) throw new TRPCError({ code: "NOT_FOUND", message: "主机不存在" });
    let token = String((host as any).agentToken || "").trim(); if (!token) { token = nanoid(32); await db.updateHost(input.hostId, { agentToken: token } as any); }
    const panelBackendUrl = (ctx.req ? await resolvePanelUrl(ctx.req) : await getConfiguredPanelUrl()).replace(/\/+$/, "");
    if (!panelBackendUrl) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "无法解析面板地址，请先在系统设置中配置面板后端地址" });
    return { installCommand: buildAgentInstallerCommand({ action: "install", panelUrl: panelBackendUrl, token }), uninstallCommand: buildAgentInstallerCommand({ action: "uninstall", panelUrl: panelBackendUrl }), panelBackendUrl };
  }),
  create: adminProcedure.input(z.object({ name: z.string().min(1).max(128), ip: hostAddressSchema, hostType: z.enum(["master", "slave"]).default("slave"), ...hostSharedFields })).mutation(async ({ input, ctx }) => {
    validatePortRangePair(input.portRangeStart, input.portRangeEnd);
    const agentToken = nanoid(32), id = await db.createHost({ name: input.name, ip: input.ip, geoCountryCodeOverride: input.geoCountryCodeOverride ?? null, hostType: input.hostType, agentToken, networkInterface: input.networkInterface || null, sortOrder: input.sortOrder ?? 0, entryIp: input.entryIp || null, tunnelEntryIp: input.tunnelEntryIp || null, portRangeStart: input.portRangeStart ?? null, portRangeEnd: input.portRangeEnd ?? null, portAllowlist: normalizePortAllowlist(input.portAllowlist) || null, blockHttp: !!input.blockHttp, blockSocks: !!input.blockSocks, blockTls: !!input.blockTls, userId: ctx.user.id } as any);
    return { id, agentToken };
  }),
  reorder: protectedProcedure.input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(2000), startIndex: z.number().int().min(0).max(1_000_000).optional().default(0) })).mutation(async ({ input, ctx }) => {
    if (ctx.user.role === "admin") await db.reorderHosts(input.ids, undefined, input.startIndex); else await db.reorderVisibleHostsForUser(input.ids, ctx.user.id, (await visibleHostScope(ctx.user)).allowedHostIds, input.startIndex);
    return { success: true };
  }),
  update: adminProcedure.input(z.object({ id: z.number(), name: z.string().min(1).max(128).optional(), ip: hostAddressSchema.optional(), preferredIpv4: z.string().trim().max(45).nullable().optional(), preferredIpv6: z.string().trim().max(45).nullable().optional(), hostType: z.enum(["master", "slave"]).optional(), ...hostSharedFields })).mutation(async ({ input, ctx }) => {
    const host = await requireHost(input.id), pStart = input.portRangeStart !== undefined ? input.portRangeStart : (host as any).portRangeStart, pEnd = input.portRangeEnd !== undefined ? input.portRangeEnd : (host as any).portRangeEnd;
    if (input.portRangeStart !== undefined || input.portRangeEnd !== undefined) validatePortRangePair(pStart, pEnd); else if (pStart != null && pEnd != null && pStart > pEnd) throw new Error("端口区间起始值不能大于结束值");
    const nextAllow = input.portAllowlist !== undefined ? normalizePortAllowlist(input.portAllowlist) : String((host as any).portAllowlist || ""), { id, ...data } = input;
    if (data.preferredIpv4 !== undefined || data.preferredIpv6 !== undefined) {
      for (const [f, fam] of [["preferredIpv4", "ipv4"], ["preferredIpv6", "ipv6"]] as const) {
        if (data[f] === undefined) continue;
        const val = data[f] ? normalizeHostIp(data[f], fam) : null;
        if (data[f] && (!val || (!hostAddressOptions(host, fam).includes(val) && val !== (host as any)[f]))) throw new Error("主 IP 必须从该主机已检测到的对应地址中选择");
        data[f] = val;
      }
      Object.assign(data, mergeAgentReportedAddress({ ipv4: host.ipv4, ipv6: host.ipv6 }, { ...host, ...data }));
    }
    if (data.networkInterface !== undefined) data.networkInterface = data.networkInterface || null;
    if (data.sortOrder !== undefined) data.sortOrder = Math.min(200, Math.max(0, Math.floor(Number(data.sortOrder) || 0)));
    if (data.entryIp !== undefined) data.entryIp = data.entryIp || null; if (data.tunnelEntryIp !== undefined) data.tunnelEntryIp = data.tunnelEntryIp || null; if (data.portAllowlist !== undefined) data.portAllowlist = nextAllow || null;
    const protoChanged = (["blockHttp", "blockSocks", "blockTls"] as const).some((k) => (data as any)[k] !== undefined && !!(data as any)[k] !== !!(host as any)[k]);
    const portChanged = (["portRangeStart", "portRangeEnd"] as const).some((k) => (data as any)[k] !== undefined && Number((data as any)[k] ?? 0) !== Number((host as any)[k] ?? 0)) || (data.portAllowlist !== undefined && nextAllow !== String((host as any).portAllowlist || ""));
    const entryChanged = ["entryIp", "tunnelEntryIp", "ip", "ipv4", "ipv6"].some((k) => (data as any)[k] !== undefined && String((data as any)[k] || "") !== String((host as any)[k] || ""));
    if (entryChanged) Object.assign(data as any, { geoCountryCode: null, geoCountryName: null, geoRegion: null, geoEmoji: null, geoLatitudeMicro: null, geoLongitudeMicro: null, geoUpdatedAt: null });
    await db.updateHost(id, data as any);
    if (data.geoCountryCodeOverride !== undefined && data.geoCountryCodeOverride !== host.geoCountryCodeOverride) displayQueries.invalidate(ctx.user);
    if (entryChanged) { await refreshHostAddressRuntime(id, host, "host-address-updated"); await db.runForwardGroupsForHostAddressChange(id, "host-address-updated"); }
    if (portChanged) {
      const src = { portRangeStart: pStart, portRangeEnd: pEnd, portAllowlist: nextAllow }, policy = portPolicyFrom(src);
      const disabled = await db.disableForwardRulesOutsideHostPortRange(id, src, portPolicyHasRestriction(policy) ? `入口端口不在当前主机允许范围 ${describePortPolicy(policy)} 内，请修改端口后再启用。` : "主机端口限制已变更，请确认端口后再启用。");
      if (disabled > 0) console.info(`[HostPolicy] disabled out-of-range rules host=${id} count=${disabled} range=${pStart ?? "-"}-${pEnd ?? "-"}`);
      await refreshHostPolicyRuntime(id, "host-port-policy-updated");
    }
    if (protoChanged) await refreshHostPolicyRuntime(id, "host-protocol-policy-updated");
    return { success: true };
  }),
  prepareDelete: adminProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ input }) => { await requireHost(input.id); return prepareHostDeletion(input.id); }),
  deleteImpact: adminProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({ input }) => { await requireHost(input.id); return getHostDeletionImpact(input.id); }),
  delete: adminProcedure.input(z.object({ id: z.number().int().positive(), confirmOfflineCleanup: z.boolean().optional(), uninstallAgent: z.boolean().optional().default(true) })).mutation(async ({ input }) => {
    await requireHost(input.id);
    const res = await deleteHostWithImpact(input.id, input.confirmOfflineCleanup, input.uninstallAgent);
    hostQueryCache.clear((k) => k.endsWith(`:${input.id}`) || k.includes(`:${input.id}:`));
    return res;
  }),
  metrics: protectedProcedure.input(z.object({ hostId: z.number(), limit: z.number().int().min(1).max(1440).default(60), live: z.boolean().optional() })).query(async ({ input, ctx }) => {
    await requireHostAccess(ctx, input.hostId);
    const rows = input.live ? await db.getLatestHostMetrics(input.hostId, input.limit) : await hostQueryCache.get(`metrics:${ctx.user.id}:${input.hostId}:${input.limit}`, { ttlMs: 10_000, staleMs: 60_000 }, () => db.getLatestHostMetrics(input.hostId, input.limit));
    return rows.map((row: any, idx: number) => { const m = idx === 0 && input.limit <= 2 ? hostNetworkLive.merge(row) : row; return { ...m, networkSampleAgeMs: hostNetworkSampleAgeMs(m) }; });
  }),
  latestMetricsSummary: protectedProcedure.input(z.object({ hostIds: z.array(z.number()).max(500).optional() }).optional()).query(async ({ input, ctx }) => {
    const hostIds = uniquePositiveIds(input?.hostIds || []); if (!hostIds.length) return [];
    await requireHostsAccess(ctx, hostIds);
    const [rows, statuses] = await Promise.all([displayQueries.metrics("hosts.metrics", hostIds, () => db.getLatestHostMetricRows(hostIds)), db.getHostStatusRows({ hostIds })]);
    const onlineIds = new Set(statuses.filter((h: { isOnline?: boolean }) => h.isOnline).map((h: { id: number }) => Number(h.id)));
    return (rows as any[]).map((r) => compactMetric(r, onlineIds.has(Number(r.hostId)))).filter((r) => r.hostId > 0);
  }),
  traffic: protectedProcedure.input(z.object({ hostId: z.number() })).query(async ({ input, ctx }) => { await requireHostAccess(ctx, input.hostId); return db.getHostTraffic(input.hostId); }),
  trafficSummary: protectedProcedure.input(z.object({ hostIds: z.array(z.number()).max(500).optional() }).optional()).query(async ({ input, ctx }) => {
    const hostIds = uniquePositiveIds(input?.hostIds || []); if (ctx.user.role !== "admin" && !hostIds.length) return [];
    const scopeIds = ctx.user.role !== "admin" || hostIds.length > 0 ? hostIds : undefined;
    if (scopeIds) await requireHostsAccess(ctx, scopeIds);
    return ((await displayQueries.metrics("hosts.traffic", scopeIds, () => db.getHostTrafficSummary(scopeIds))) as any[]).map((r) => ({ hostId: Number(r?.hostId || 0), bytesIn: Math.max(0, Number(r?.bytesIn) || 0), bytesOut: Math.max(0, Number(r?.bytesOut) || 0) })).filter((r) => r.hostId > 0);
  }),
  watchMetrics: protectedProcedure.input(z.object({ hostIds: z.array(z.number()).max(200) })).mutation(async ({ input, ctx }) => {
    await requireHostsAccess(ctx, input.hostIds); const allowed = Array.from(new Set(input.hostIds));
    for (const hid of markHostMetricsWatching(allowed)) pushAgentRefresh(hid, "metrics-watch");
    return { success: true, count: allowed.length };
  }),
  requestAgentUpgrade: adminProcedure.input(z.object({ hostId: z.number(), targetVersion: z.string().max(64).nullable().optional() })).mutation(async ({ input }) => {
    const host = await requireHost(input.hostId), { targetVersion, releaseVersion } = resolveUpgradeVersions(input.targetVersion), cur = normalizeVersion((host as any).agentVersion);
    if (!(host as any).isOnline) return { success: true, pushed: false, alreadyLatest: false, skippedOffline: true };
    if (cur && isAgentVersionAtLeast(cur, targetVersion)) return { success: true, pushed: false, alreadyLatest: true };
    appendPanelLog("info", `[AgentUpgrade] request host=${host.id} name=${host.name} current=${cur || "-"} target=${targetVersion}`);
    await assertAgentReleaseAssetsReady(targetVersion, releaseVersion); await db.requestHostAgentUpgrade(input.hostId, targetVersion, releaseVersion);
    return { success: true, pushed: pushAgentUpgrade(input.hostId, targetVersion, releaseVersion, legacyAgentUpgradeCnbAccelerator(host as any, CNB_REPO_URL)) };
  }),
  requestAgentUpgradeMany: adminProcedure.input(z.object({ hostIds: z.array(z.number()).min(1).max(500), targetVersion: z.string().max(64).nullable().optional() })).mutation(async ({ input }) => {
    const { targetVersion, releaseVersion } = resolveUpgradeVersions(input.targetVersion), missing: number[] = [], onlineHosts: any[] = [];
    let requested = 0, pushed = 0, skippedLatest = 0, skippedOffline = 0, scheduled = 0;
    for (const hid of uniquePositiveIds(input.hostIds)) { const h = await db.getHostById(hid); if (!h) missing.push(hid); else if (!(h as any).isOnline) skippedOffline += 1; else onlineHosts.push(h); }
    if (onlineHosts.length > 0) await assertAgentReleaseAssetsReady(targetVersion, releaseVersion);
    const upgradeHosts = onlineHosts.filter((h) => { const cur = normalizeVersion((h as any).agentVersion); if (cur && isAgentVersionAtLeast(cur, targetVersion)) { skippedLatest += 1; return false; } return true; });
    for (const { host, wave, delayMs, requestedAt } of planAgentUpgradeWaves(upgradeHosts)) {
      appendPanelLog("info", `[AgentUpgrade] request host=${host.id} name=${host.name} current=${normalizeVersion((host as any).agentVersion) || "-"} target=${targetVersion} batch=true wave=${wave + 1} delayMs=${delayMs}`);
      await db.requestHostAgentUpgrade(host.id, targetVersion, releaseVersion, requestedAt); requested += 1;
      if (delayMs === 0) { if (pushAgentUpgrade(host.id, targetVersion, releaseVersion, legacyAgentUpgradeCnbAccelerator(host as any, CNB_REPO_URL))) pushed += 1; }
      else { scheduled += 1; setTimeout(() => { void db.getHostById(Number(host.id)).then((cur: any) => { if (cur?.agentUpgradeRequested && normalizeVersion(cur.agentUpgradeTargetVersion) === targetVersion) pushAgentUpgrade(host.id, targetVersion, cur.agentUpgradeReleaseVersion || releaseVersion, legacyAgentUpgradeCnbAccelerator(cur, CNB_REPO_URL)); }).catch((e) => console.warn(`[AgentUpgrade] scheduled push failed host=${host.id}: ${e instanceof Error ? e.message : String(e)}`)); }, delayMs).unref?.(); }
    }
    return { success: true, requested, pushed, scheduled, missing, skippedLatest, skippedOffline };
  }),
});
