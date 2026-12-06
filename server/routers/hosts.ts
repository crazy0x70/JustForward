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
import { AGENT_VERSION, APP_VERSION, REPO_URL } from "../_core/systemRouter";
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
import {
  buildAgentInstallerCommand,
  effectiveGithubAccelerator,
  githubDownloadCandidates,
  type GithubAcceleratorConfig,
} from "../../shared/githubAccelerator";

const HOST_UPGRADE_CLEANUP_INTERVAL_MS = 60 * 1000;
const GITHUB_API_LIMIT_STATUSES = new Set([403, 429]);
const hostQueryCache = createQueryCache(500);
registerDatabaseCloseHook(() => hostQueryCache.clear());

let lastHostUpgradeCleanupAt = 0;
let hostUpgradeCleanupRunning = false;
const ORPHANED_AGENT_HOST_CLEANUP_INTERVAL_MS = 60 * 1000;
let lastOrphanedAgentHostCleanupAt = 0;
let orphanedAgentHostCleanupRunning = false;
const hostProtocolPolicyFields = ["blockHttp", "blockSocks", "blockTls"] as const;

async function refreshHostPolicyRuntime(hostId: number, reason: string) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return;
  const host = await db.getHostById(id).catch(() => null);
  await db.resetAgentRuntimeStateForHost(id);
  clearTunnelRuntimeStatusForHost(id);
  const tunnels = await db.getTunnelsByHost(id);
  appendPanelLog("info", `[Host] refresh runtime host=${id} name=${String(host?.name || `主机 #${id}`)} reason=${reason} tunnelCount=${tunnels.length}`);
  for (const tunnel of tunnels as any[]) {
    await pushTunnelEndpointRefresh(tunnel, reason);
  }
  pushAgentRefresh(id, reason);
}

const isValidHostOrIp = (value: unknown) => isValidNetworkHostOrIp(value, { allowUnderscore: true, allowLooseIpLiteral: true });

const hostAddressSchema = z.string().trim().min(1).max(253).refine(isValidHostOrIp, "Invalid host or IP");
const optionalHostAddressSchema = z.string().trim().max(253).nullable().optional().refine(
  (value) => !value || isValidHostOrIp(value),
  "Invalid host or IP",
);
const networkInterfaceSchema = z.string().trim().max(32).nullable().optional().refine(
  (value) => !value || /^[a-zA-Z0-9_.:@-]+$/.test(value),
  "Invalid network interface",
);
const hostSortOrderSchema = z.number().int().min(0).max(200).optional();
const hostCountryOverrideSchema = z.string().max(32).transform(normalizeHostCountryOverride)
  .refine((value): value is string => value !== null, "请输入有效的两位国家或地区代码").nullable().optional();

const pageRequestSchema = z.object({
  page: z.number().int().positive().default(1),
  pageSize: z.number().int().min(1).max(100).default(12),
});
const hostFilterSchema = z.object({
  search: z.string().trim().max(200).optional().default(""),
  category: z.enum(["offline"]).optional(),
});
const reorderIdsSchema = z.array(z.number().int().positive()).min(1).max(2000);

function normalizeVersion(version: string | null | undefined) {
  return String(version || "").trim().replace(/^v/i, "");
}

function githubRepoParts(repoUrl: string) {
  const match = repoUrl.match(/github\.com\/([^/]+)\/([^/#?]+)/i);
  if (!match) throw new Error("GitHub 仓库地址格式不正确");
  return { owner: match[1], repo: match[2].replace(/\.git$/i, "") };
}

async function readConfiguredAgentGithubAccelerator() {
  const settings = await db.getAllSettings();
  return effectiveGithubAccelerator({
    enabled: settings.githubAcceleratorEnabled === "true",
    url: settings.githubAcceleratorUrl || "",
  });
}

async function releaseAssetExistsViaDownloadUrl(
  tag: string,
  assetName: string,
  accelerator?: GithubAcceleratorConfig | null,
) {
  const { owner, repo } = githubRepoParts(REPO_URL);
  const directUrl = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
  const headers = {
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "User-Agent": `JustForward/${APP_VERSION}`,
  };
  const candidates = githubDownloadCandidates(directUrl, accelerator);
  for (const candidateUrl of candidates) {
    try {
      let res = await fetch(`${candidateUrl}?_=${Date.now()}`, {
        cache: "no-store",
        method: "HEAD",
        redirect: "follow",
        headers,
      });
      if (res.status === 405) {
        res = await fetch(`${candidateUrl}?_=${Date.now()}`, {
          cache: "no-store",
          method: "GET",
          redirect: "follow",
          headers: {
            ...headers,
            Range: "bytes=0-0",
          },
        });
      }
      if (res.ok) return true;
    } catch {
      // Try next download candidate (direct GitHub fallback).
    }
  }
  return false;
}

async function assertAgentReleaseAssetsReady(
  agentVersion: string,
  releaseVersion = APP_VERSION,
  accelerator?: GithubAcceleratorConfig | null,
) {
  const normalizedAgentVersion = normalizeVersion(agentVersion);
  const effectiveReleaseVersion = isReleaseSemver(releaseVersion)
    ? normalizeVersion(releaseVersion)
    : normalizedAgentVersion;
  if (!isReleaseSemver(effectiveReleaseVersion)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "当前面板为开发构建（dev），未绑定正式发布版本，请指定目标 Agent 版本或使用正式发布包",
    });
  }
  const requiredAssets = [...AGENT_RELEASE_REQUIRED_ASSETS];
  const tag = `v${effectiveReleaseVersion}`;
  const { owner, repo } = githubRepoParts(REPO_URL);
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`;

  let res: Awaited<ReturnType<typeof fetch>> | null = null;
  let apiFetchError: unknown = null;
  let release: { assets?: Array<{ name?: string; state?: string; size?: number }> } | null = null;

  const apiCandidates = githubDownloadCandidates(apiUrl, accelerator);
  for (let index = 0; index < apiCandidates.length; index += 1) {
    res = null;
    try {
      const candidateRes = await fetch(`${apiCandidates[index]}?_=${Date.now()}`, {
        cache: "no-store",
        headers: {
          Accept: "application/vnd.github+json",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          "User-Agent": `JustForward/${APP_VERSION}`,
        },
      });
      res = candidateRes;
      if (candidateRes.ok) {
        try {
          const parsed = await candidateRes.json() as { assets?: Array<{ name?: string; state?: string; size?: number }> };
          if (parsed && typeof parsed === "object" && Array.isArray(parsed.assets)) {
            release = parsed;
            break;
          }
        } catch {
          // Non-JSON response (e.g. HTML error page from accelerator); fall back to next candidate.
        }
        continue;
      }
      if (candidateRes.status === 404 && index === apiCandidates.length - 1) {
        break;
      }
    } catch (error) {
      apiFetchError = error;
    }
  }

  if (release) {
    const assets = new Map((release.assets || []).map((asset) => [asset.name || "", asset]));
    const missing = requiredAssets.filter((name) => {
      const asset = assets.get(name);
      return !asset || asset.state !== "uploaded" || Number(asset.size || 0) <= 0;
    });
    if (missing.length > 0) {
      throw new Error(`Agent v${normalizedAgentVersion} 所需的 Release ${tag} 资产还未构建完成，请稍后再试：${missing.join(", ")}`);
    }
    return;
  }

  if (res?.status === 404) {
    throw new Error(`Agent v${normalizedAgentVersion} 所需的 Release ${tag} 尚未生成，可能仍在构建中，请稍后再试`);
  }

  if (!res || GITHUB_API_LIMIT_STATUSES.has(res.status) || res.ok) {
    const missingByUrl: string[] = [];
    for (const name of requiredAssets) {
      if (!await releaseAssetExistsViaDownloadUrl(tag, name, accelerator)) missingByUrl.push(name);
    }
    if (missingByUrl.length === 0) return;
    if (res && GITHUB_API_LIMIT_STATUSES.has(res.status)) {
      throw new Error(`GitHub API 已限流，且无法通过下载直链确认 Release ${tag} 的 Agent 资产，请稍后再试：${missingByUrl.join(", ")}`);
    }
    const reason = apiFetchError instanceof Error
      ? apiFetchError.message
      : (res ? `${res.status} ${res.statusText}` : "GitHub API 不可达");
    throw new Error(`无法验证 Release ${tag} 的 Agent 资产（${reason}），且无法通过下载直链确认：${missingByUrl.join(", ")}`);
  }

  throw new Error(`无法验证 Release ${tag} 的 Agent 资产：${res.status} ${res.statusText}`);
}

async function clearCompletedHostAgentUpgradeRequests<T extends any[]>(hostRows: T): Promise<T> {
  const completedIds: number[] = [];
  const defaultTargetVersion = isReleaseSemver(AGENT_VERSION) ? AGENT_VERSION : "";
  const cleanedRows = hostRows.map((host: any) => {
    const targetVersion = host.agentUpgradeTargetVersion || defaultTargetVersion;
    if (
      host.agentUpgradeRequested
      && host.agentVersion
      && targetVersion
      && isAgentUpgradeTargetSatisfied(host.agentVersion, targetVersion, defaultTargetVersion || undefined)
    ) {
      completedIds.push(Number(host.id));
      return {
        ...host,
        agentUpgradeRequested: false,
        agentUpgradeTargetVersion: null,
        agentUpgradeReleaseVersion: null,
      };
    }
    return host;
  }) as T;
  await Promise.all(completedIds.map((id) => db.clearHostAgentUpgradeRequest(id)));
  return cleanedRows;
}

async function getHostsWithUpgradeStateCleanup(userId?: number) {
  return clearCompletedHostAgentUpgradeRequests(await db.getHosts(userId));
}

async function visibleHostQueryScope(user: { id: number; role: string }) {
  if (user.role === "admin") return {} as { ownerUserId?: number; allowedHostIds?: number[]; sortUserId?: number };
  const allowedHostIds = await db.getUserEffectiveAllowedHostIds(user.id);
  return {
    ownerUserId: user.id,
    allowedHostIds,
    sortUserId: user.id,
  };
}

async function getVisibleHostsForUser(user: { id: number; role: string }, options: { scheduleGeoRefresh?: boolean } = {}): Promise<any[]> {
  const shouldScheduleGeoRefresh = options.scheduleGeoRefresh !== false;
  const isAdmin = user.role === "admin";
  if (isAdmin) {
    const hosts = await getHostsWithUpgradeStateCleanup();
    if (shouldScheduleGeoRefresh) scheduleHostGeoRefresh(hosts);
    return hosts;
  }
  const allowedHostIds = await db.getUserEffectiveAllowedHostIds(user.id);
  const visibleHosts = await clearCompletedHostAgentUpgradeRequests(
    await db.getHosts(user.id, allowedHostIds),
  );
  if (shouldScheduleGeoRefresh) scheduleHostGeoRefresh(visibleHosts);
  return db.orderVisibleHostsForUser(visibleHosts, user.id);
}

function compactHostForList(host: any, isAdmin = false) {
  const { agentToken, geoCountryCodeOverride, ...rest } = hostGeoForDisplay(host || {});
  return {
    ...rest,
    ...(isAdmin ? { geoCountryCodeOverride } : {}),
    connectionStats: getAgentConnectionStats(Number(host?.id)),
    forwardTools: getAgentToolInventory(Number(host?.id)),
  };
}

function compactHostStatus(host: any) {
  return {
    id: Number(host?.id || 0),
    isOnline: !!host?.isOnline,
    lastHeartbeat: host?.lastHeartbeat || null,
    connectionStats: getAgentConnectionStats(Number(host?.id)),
    forwardTools: getAgentToolInventory(Number(host?.id)),
    agentVersion: host?.agentVersion || null,
    agentUpgradeRequested: !!host?.agentUpgradeRequested,
    agentUpgradeTargetVersion: host?.agentUpgradeTargetVersion || null,
    agentUpgradeRequestedAt: host?.agentUpgradeRequestedAt || null,
    updatedAt: host?.updatedAt || null,
  };
}

function compactHostMetricSummary(row: any, isOnline = true) {
  const speed = hostNetworkSpeed(row, undefined, { isOnline });
  return {
    hostId: Number(row?.hostId || 0),
    cpuUsage: row?.cpuUsage ?? null,
    memoryUsage: row?.memoryUsage ?? null,
    memoryUsed: row?.memoryUsed ?? null,
    networkSpeedIn: speed.in == null ? null : Math.round(speed.in),
    networkSpeedOut: speed.out == null ? null : Math.round(speed.out),
    networkIn: row?.networkIn == null ? null : Math.max(0, Number(row.networkIn) || 0),
    networkOut: row?.networkOut == null ? null : Math.max(0, Number(row.networkOut) || 0),
    networkSampleAgeMs: hostNetworkSampleAgeMs(row),
    networkRecordedAt: row?.networkRecordedAt || null,
    uptime: row?.uptime ?? null,
    recordedAt: row?.recordedAt || null,
  };
}

function compactHostTrafficSummary(row: any) {
  return {
    hostId: Number(row?.hostId || 0),
    bytesIn: Math.max(0, Number(row?.bytesIn) || 0),
    bytesOut: Math.max(0, Number(row?.bytesOut) || 0),
  };
}

function scheduleStaleHostUpgradeCleanup() {
  const now = Date.now();
  if (hostUpgradeCleanupRunning || now - lastHostUpgradeCleanupAt < HOST_UPGRADE_CLEANUP_INTERVAL_MS) return;
  hostUpgradeCleanupRunning = true;
  lastHostUpgradeCleanupAt = now;
  void db.clearStaleHostAgentUpgradeRequests()
    .catch((error) => {
      console.warn("[Hosts] Failed to clear stale Agent upgrade requests:", error);
    })
    .finally(() => {
      hostUpgradeCleanupRunning = false;
    });
}

function scheduleOrphanedAgentHostCleanup() {
  const now = Date.now();
  if (orphanedAgentHostCleanupRunning || now - lastOrphanedAgentHostCleanupAt < ORPHANED_AGENT_HOST_CLEANUP_INTERVAL_MS) return;
  orphanedAgentHostCleanupRunning = true;
  lastOrphanedAgentHostCleanupAt = now;
  void db.purgeOrphanedAgentHosts()
    .then((count) => {
      if (count > 0) console.info(`[Hosts] Purged orphaned Agent host records count=${count}`);
    })
    .catch((error) => {
      console.warn("[Hosts] Failed to purge orphaned Agent hosts:", error instanceof Error ? error.message : String(error));
    })
    .finally(() => {
      orphanedAgentHostCleanupRunning = false;
    });
}

export const hostsRouter = router({
  managementCounts: adminProcedure.query(async () => {
    return db.getHostManagementCounts();
  }),
  list: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.user.role === "admin") {
      scheduleStaleHostUpgradeCleanup();
      scheduleOrphanedAgentHostCleanup();
    }
    const hosts = await getVisibleHostsForUser(ctx.user);
    return hosts.map((host) => compactHostForList(host, ctx.user.role === "admin"));
  }),
  options: protectedProcedure.query(async ({ ctx }) => {
    const scope = await visibleHostQueryScope(ctx.user);
    let hosts: any[];
    try {
      hosts = await db.getHostOptions(scope.ownerUserId, scope.allowedHostIds, scope.sortUserId) as any[];
    } catch (error) {
      console.warn(
        `[Hosts] options projection failed user=${ctx.user.id}; falling back to list query:`,
        error instanceof Error ? error.message : String(error),
      );
      const visible = await getVisibleHostsForUser(ctx.user, { scheduleGeoRefresh: false });
      scheduleHostGeoRefresh(visible);
      return visible.map((host) => compactHostForList(host));
    }
    scheduleHostGeoRefresh(hosts);
    return hosts.map((host) => {
      const { geoCountryCodeOverride, ...display } = hostGeoForDisplay(host);
      return display;
    });
  }),
  listPage: protectedProcedure
    .input(pageRequestSchema.merge(hostFilterSchema))
    .query(async ({ input, ctx }) => {
      if (ctx.user.role === "admin") {
        scheduleStaleHostUpgradeCleanup();
        scheduleOrphanedAgentHostCleanup();
      }
      const scope = await visibleHostQueryScope(ctx.user);
      const pageQuery = { ...input, ...scope };
      const pageData = await displayQueries.get(
        ctx.user,
        "hosts.page",
        pageQuery,
        () => db.getHostsPage(pageQuery),
        { ttlMs: 2000, staleMs: 0 },
      );
      const items = await clearCompletedHostAgentUpgradeRequests(pageData.items as any[]);
      scheduleHostGeoRefresh(items);
      let outdatedItems = 0;
      let onlineOutdatedItems = 0;
      let offlineUpgradeableItems = 0;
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
        ...pageData,
        items: items.map((host) => compactHostForList(host, ctx.user.role === "admin")),
        versionCounts: undefined,
        outdatedItems,
        onlineOutdatedItems,
        offlineUpgradeableItems,
      };
    }),
  upgradeCandidates: adminProcedure
    .input(hostFilterSchema)
    .query(async ({ input }) => {
      scheduleStaleHostUpgradeCleanup();
      if (!isReleaseSemver(AGENT_VERSION)) {
        return {
          ids: [],
          totalItems: 0,
          offlineItems: 0,
        };
      }
      const hosts = await db.getHostUpgradeCandidates(input) as any[];
      const outdated = hosts.filter((host: any) => (
        !!host.agentVersion && !isAgentVersionAtLeast(host.agentVersion, AGENT_VERSION)
      ));
      const candidates = outdated.filter((host: any) => {
        if (!host.isOnline) return false;
        const requestedAt = host.agentUpgradeRequestedAt ? new Date(host.agentUpgradeRequestedAt).getTime() : 0;
        const timedOut = !!host.agentUpgradeRequested && requestedAt > 0 && Date.now() - requestedAt > 10 * 60 * 1000;
        return !host.agentUpgradeRequested || timedOut;
      });
      return {
        ids: candidates.map((host: any) => Number(host.id)),
        totalItems: candidates.length,
        offlineItems: outdated.filter((host: any) => !host.isOnline).length,
      };
    }),
  statusSummary: protectedProcedure
    .input(z.object({ hostIds: z.array(z.number().int().positive()).max(100).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const requestedIds = Array.from(new Set((input?.hostIds || []).map(Number).filter((id) => id > 0)));
      if (requestedIds.length === 0) return [];
      const scope = await visibleHostQueryScope(ctx.user);
      const query = { ...scope, hostIds: requestedIds.sort((a, b) => a - b) };
      const hosts = await displayQueries.get(ctx.user, "hosts.status", query, () => db.getHostStatusRows(query));
      return hosts
        .map(compactHostStatus)
        .filter((host: ReturnType<typeof compactHostStatus>) => host.id > 0);
    }),
  summary: protectedProcedure
    .input(hostFilterSchema.optional())
    .query(async ({ input, ctx }) => displayQueries.get(
      ctx.user,
      "hosts.summary",
      input,
      async () => {
        const scope = await visibleHostQueryScope(ctx.user);
        const summaryScope = await db.getHostSummaryScope({ ...scope, ...input });
        const hostIds = summaryScope.hostIds;
        const [metricSnapshots, trafficRows] = await Promise.all([
          db.getLatestHostMetricSnapshots(summaryScope.onlineHostIds),
          db.getHostTrafficSummary(hostIds),
        ]);
        const instantTraffic = db.summarizeHostInstantTraffic(metricSnapshots);
        let totalTrafficIn = 0;
        let totalTrafficOut = 0;
        for (const row of trafficRows as any[]) {
          totalTrafficIn += Math.max(0, Number(row?.bytesIn) || 0);
          totalTrafficOut += Math.max(0, Number(row?.bytesOut) || 0);
        }
        return {
          totalHosts: summaryScope.totalHosts,
          onlineHosts: summaryScope.onlineHosts,
          currentTrafficIn: instantTraffic.currentTrafficIn,
          currentTrafficOut: instantTraffic.currentTrafficOut,
          currentTrafficTotal: instantTraffic.currentTrafficTotal,
          measuredHosts: instantTraffic.measuredHosts,
          totalTrafficIn,
          totalTrafficOut,
          totalTraffic: totalTrafficIn + totalTrafficOut,
        };
      },
    )),
  listAll: adminProcedure.query(async () => {
    const hosts = await getHostsWithUpgradeStateCleanup();
    scheduleHostGeoRefresh(hosts);
    return hosts.map((host: any) => compactHostForList(host, true));
  }),
  getById: protectedProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input, ctx }) => {
      const host = await db.getHostById(input.id);
      if (!host) return null;
      if (ctx.user.role !== "admin") {
        if (host.userId !== ctx.user.id) {
          const hasPermission = await db.checkUserHostPermission(ctx.user.id, host.id);
          if (!hasPermission) return null;
        }
      }
      return compactHostForList(host, ctx.user.role === "admin");
    }),
  getInstallCommand: adminProcedure
    .input(z.object({ hostId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const host = await db.getHostById(input.hostId);
      if (!host) throw new TRPCError({ code: "NOT_FOUND", message: "主机不存在" });
      let token = String((host as any).agentToken || "").trim();
      if (!token) {
        token = nanoid(32);
        await db.updateHost(input.hostId, { agentToken: token } as any);
      }
      const panelBackendUrl = (ctx.req ? await resolvePanelUrl(ctx.req) : await getConfiguredPanelUrl()).replace(/\/+$/, "");
      if (!panelBackendUrl) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "无法解析面板地址，请先在系统设置中配置面板后端地址" });
      }
      const settings = await db.getAllSettings();
      const accelerator = {
        enabled: settings.githubAcceleratorEnabled === "true",
        url: settings.githubAcceleratorUrl || "",
      };
      const installCommand = buildAgentInstallerCommand({
        action: "install",
        panelUrl: panelBackendUrl,
        token,
        accelerator,
      });
      const uninstallCommand = buildAgentInstallerCommand({
        action: "uninstall",
        panelUrl: panelBackendUrl,
        accelerator,
      });
      return {
        installCommand,
        uninstallCommand,
        panelBackendUrl,
      };
    }),
  create: adminProcedure
    .input(z.object({
      name: z.string().min(1).max(128),
      ip: hostAddressSchema,
      geoCountryCodeOverride: hostCountryOverrideSchema,
      hostType: z.enum(["master", "slave"]).default("slave"),
      networkInterface: networkInterfaceSchema,
      sortOrder: hostSortOrderSchema,
      entryIp: optionalHostAddressSchema,
      tunnelEntryIp: optionalHostAddressSchema,
      portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
      portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
      portAllowlist: z.string().max(2000).nullable().optional(),
      blockHttp: z.boolean().optional(),
      blockSocks: z.boolean().optional(),
      blockTls: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      if ((input.portRangeStart != null && input.portRangeEnd == null) || (input.portRangeStart == null && input.portRangeEnd != null)) {
        throw new Error("请同时填写端口区间的起始和结束值，或同时留空");
      }
      if (input.portRangeStart != null && input.portRangeEnd != null && input.portRangeStart > input.portRangeEnd) {
        throw new Error("端口区间起始值不能大于结束值");
      }
      const agentToken = nanoid(32);
      const id = await db.createHost({
        name: input.name,
        ip: input.ip,
        geoCountryCodeOverride: input.geoCountryCodeOverride ?? null,
        hostType: input.hostType,
        agentToken,
        networkInterface: input.networkInterface || null,
        sortOrder: input.sortOrder ?? 0,
        entryIp: input.entryIp || null,
        tunnelEntryIp: input.tunnelEntryIp || null,
        portRangeStart: input.portRangeStart ?? null,
        portRangeEnd: input.portRangeEnd ?? null,
        portAllowlist: normalizePortAllowlist(input.portAllowlist) || null,
        blockHttp: !!input.blockHttp,
        blockSocks: !!input.blockSocks,
        blockTls: !!input.blockTls,
        userId: ctx.user.id,
      } as any);
      return { id, agentToken };
    }),
  reorder: protectedProcedure
    .input(z.object({
      ids: reorderIdsSchema,
      startIndex: z.number().int().min(0).max(1_000_000).optional().default(0),
    }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.role === "admin") {
        await db.reorderHosts(input.ids, undefined, input.startIndex);
      } else {
        const scope = await visibleHostQueryScope(ctx.user);
        await db.reorderVisibleHostsForUser(input.ids, ctx.user.id, scope.allowedHostIds, input.startIndex);
      }
      return { success: true };
    }),
  update: adminProcedure
    .input(z.object({
      id: z.number(),
      name: z.string().min(1).max(128).optional(),
      ip: hostAddressSchema.optional(),
      geoCountryCodeOverride: hostCountryOverrideSchema,
      preferredIpv4: z.string().trim().max(45).nullable().optional(),
      preferredIpv6: z.string().trim().max(45).nullable().optional(),
      hostType: z.enum(["master", "slave"]).optional(),
      networkInterface: networkInterfaceSchema,
      sortOrder: hostSortOrderSchema,
      entryIp: optionalHostAddressSchema,
      tunnelEntryIp: optionalHostAddressSchema,
      portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
      portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
      portAllowlist: z.string().max(2000).nullable().optional(),
      blockHttp: z.boolean().optional(),
      blockSocks: z.boolean().optional(),
      blockTls: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const host = await db.getHostById(input.id);
      if (!host) throw new Error("主机不存在");
      const pStart = input.portRangeStart !== undefined ? input.portRangeStart : (host as any).portRangeStart;
      const pEnd = input.portRangeEnd !== undefined ? input.portRangeEnd : (host as any).portRangeEnd;
      if ((input.portRangeStart !== undefined || input.portRangeEnd !== undefined) && ((pStart != null && pEnd == null) || (pStart == null && pEnd != null))) {
        throw new Error("请同时填写端口区间的起始和结束值，或同时留空");
      }
      if (pStart != null && pEnd != null && pStart > pEnd) {
        throw new Error("端口区间起始值不能大于结束值");
      }
      const nextPortAllowlist = input.portAllowlist !== undefined
        ? normalizePortAllowlist(input.portAllowlist)
        : String((host as any).portAllowlist || "");
      const { id, ...data } = input;
      const primarySelectionChanged = data.preferredIpv4 !== undefined || data.preferredIpv6 !== undefined;
      if (primarySelectionChanged) {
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
      if ((data as any).sortOrder !== undefined) (data as any).sortOrder = Math.min(200, Math.max(0, Math.floor(Number((data as any).sortOrder) || 0)));
      if (data.entryIp !== undefined) data.entryIp = data.entryIp || null;
      if (data.tunnelEntryIp !== undefined) data.tunnelEntryIp = data.tunnelEntryIp || null;
      if ((data as any).portAllowlist !== undefined) (data as any).portAllowlist = nextPortAllowlist || null;

      const protocolPolicyChanged = hostProtocolPolicyFields.some((key) =>
        (data as any)[key] !== undefined && !!(data as any)[key] !== !!(host as any)[key],
      );
      const portRangeChanged = ["portRangeStart", "portRangeEnd"].some((key) =>
        (data as any)[key] !== undefined && Number((data as any)[key] ?? 0) !== Number((host as any)[key] ?? 0),
      ) || ((data as any).portAllowlist !== undefined && nextPortAllowlist !== String((host as any).portAllowlist || ""));
      const entryChanged = ["entryIp", "tunnelEntryIp", "ip", "ipv4", "ipv6"].some((key) =>
        (data as any)[key] !== undefined && String((data as any)[key] || "") !== String((host as any)[key] || ""),
      );
      if (entryChanged) {
        Object.assign(data as any, {
          geoCountryCode: null,
          geoCountryName: null,
          geoRegion: null,
          geoEmoji: null,
          geoLatitudeMicro: null,
          geoLongitudeMicro: null,
          geoUpdatedAt: null,
        });
      }
      await db.updateHost(id, data as any);
      if (data.geoCountryCodeOverride !== undefined && data.geoCountryCodeOverride !== host.geoCountryCodeOverride) {
        displayQueries.invalidate(ctx.user);
      }
      if (entryChanged) {
        await refreshHostAddressRuntime(id, host, "host-address-updated");
        await db.runForwardGroupsForHostAddressChange(id, "host-address-updated");
      }
      if (portRangeChanged) {
        const nextPolicy = portPolicyFrom({
          portRangeStart: pStart,
          portRangeEnd: pEnd,
          portAllowlist: nextPortAllowlist,
        });
        const policyText = describePortPolicy(nextPolicy);
        const disabledCount = await db.disableForwardRulesOutsideHostPortRange(
          id,
          {
            portRangeStart: pStart,
            portRangeEnd: pEnd,
            portAllowlist: nextPortAllowlist,
          },
          portPolicyHasRestriction(nextPolicy)
            ? `入口端口不在当前主机允许范围 ${policyText} 内，请修改端口后再启用。`
            : "主机端口限制已变更，请确认端口后再启用。",
        );
        if (disabledCount > 0) {
          console.info(`[HostPolicy] disabled out-of-range rules host=${id} count=${disabledCount} range=${pStart ?? "-"}-${pEnd ?? "-"}`);
        }
        await refreshHostPolicyRuntime(id, "host-port-policy-updated");
      }
      if (protocolPolicyChanged) {
        await refreshHostPolicyRuntime(id, "host-protocol-policy-updated");
      }
      return { success: true };
    }),
  prepareDelete: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const host = await db.getHostById(input.id);
      if (!host) throw new Error("主机不存在");
      return prepareHostDeletion(input.id);
    }),
  deleteImpact: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input }) => {
      const host = await db.getHostById(input.id);
      if (!host) throw new Error("主机不存在");
      return getHostDeletionImpact(input.id);
    }),
  delete: adminProcedure
    .input(z.object({
      id: z.number().int().positive(),
      confirmOfflineCleanup: z.boolean().optional(),
      uninstallAgent: z.boolean().optional().default(true),
    }))
    .mutation(async ({ input }) => {
      const host = await db.getHostById(input.id);
      if (!host) throw new Error("主机不存在");
      const result = await deleteHostWithImpact(input.id, input.confirmOfflineCleanup, input.uninstallAgent);
      hostQueryCache.clear((key) => key.endsWith(`:${input.id}`) || key.includes(`:${input.id}:`));
      return result;
    }),
  metrics: protectedProcedure
    .input(z.object({ hostId: z.number(), limit: z.number().int().min(1).max(1440).default(60), live: z.boolean().optional() }))
    .query(async ({ input, ctx }) => {
      await requireHostAccess(ctx, input.hostId);
      const rows = input.live ? await db.getLatestHostMetrics(input.hostId, input.limit) : await hostQueryCache.get(
        `metrics:${ctx.user.id}:${input.hostId}:${input.limit}`,
        { ttlMs: 10_000, staleMs: 60_000 },
        () => db.getLatestHostMetrics(input.hostId, input.limit),
      );
      return rows.map((row: any, index: number) => {
        const metric = index === 0 && input.limit <= 2 ? hostNetworkLive.merge(row) : row;
        return { ...metric, networkSampleAgeMs: hostNetworkSampleAgeMs(metric) };
      });
    }),
  latestMetricsSummary: protectedProcedure
    .input(z.object({ hostIds: z.array(z.number()).max(500).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const hostIds = Array.from(new Set((input?.hostIds || [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)));
      if (hostIds.length === 0) return [];
      await requireHostsAccess(ctx, hostIds);
      const [rows, statuses] = await Promise.all([
        displayQueries.metrics("hosts.metrics", hostIds, () => db.getLatestHostMetricRows(hostIds)),
        db.getHostStatusRows({ hostIds }),
      ]);
      const onlineHostIds = new Set(statuses.filter((host: { isOnline?: boolean }) => host.isOnline).map((host: { id: number }) => Number(host.id)));
      return (rows as any[]).map((row) => compactHostMetricSummary(row, onlineHostIds.has(Number(row.hostId)))).filter((row) => row.hostId > 0);
    }),
  traffic: protectedProcedure
    .input(z.object({ hostId: z.number() }))
    .query(async ({ input, ctx }) => {
      await requireHostAccess(ctx, input.hostId);
      return db.getHostTraffic(input.hostId);
    }),
  trafficSummary: protectedProcedure
    .input(z.object({ hostIds: z.array(z.number()).max(500).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const hostIds = Array.from(new Set((input?.hostIds || [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)));
      if (ctx.user.role !== "admin" && hostIds.length === 0) return [];
      if (ctx.user.role !== "admin" || hostIds.length > 0) {
        await requireHostsAccess(ctx, hostIds);
        const rows = await displayQueries.metrics("hosts.traffic", hostIds, () => db.getHostTrafficSummary(hostIds));
        return (rows as any[]).map(compactHostTrafficSummary).filter((row) => row.hostId > 0);
      }
      const rows = await displayQueries.metrics("hosts.traffic", undefined, () => db.getHostTrafficSummary());
      return (rows as any[]).map(compactHostTrafficSummary).filter((row) => row.hostId > 0);
    }),
  watchMetrics: protectedProcedure
    .input(z.object({ hostIds: z.array(z.number()).max(200) }))
    .mutation(async ({ input, ctx }) => {
      await requireHostsAccess(ctx, input.hostIds);
      const allowed = Array.from(new Set(input.hostIds));
      const newlyWatched = markHostMetricsWatching(allowed);
      for (const hostId of newlyWatched) pushAgentRefresh(hostId, "metrics-watch");
      return { success: true, count: allowed.length };
    }),
  requestAgentUpgrade: adminProcedure
    .input(z.object({ hostId: z.number(), targetVersion: z.string().max(64).nullable().optional() }))
    .mutation(async ({ input }) => {
      const host = await db.getHostById(input.hostId);
      if (!host) throw new Error("主机不存在");
      const targetVersion = normalizeVersion(input.targetVersion || AGENT_VERSION);
      if (!isReleaseSemver(targetVersion)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "当前面板为开发构建（dev），未绑定正式发布版本，请指定目标 Agent 版本或使用正式发布包",
        });
      }
      if (!(host as any).isOnline) {
        return { success: true, pushed: false, alreadyLatest: false, skippedOffline: true };
      }
      const currentVersion = normalizeVersion((host as any).agentVersion);
      if (currentVersion && isAgentVersionAtLeast(currentVersion, targetVersion)) {
        return { success: true, pushed: false, alreadyLatest: true };
      }
      const releaseVersion = input.targetVersion
        ? targetVersion
        : (isReleaseSemver(APP_VERSION) ? normalizeVersion(APP_VERSION) : targetVersion);
      const accelerator = await readConfiguredAgentGithubAccelerator();
      const acceleratorUrl = accelerator.enabled ? accelerator.url : null;
      appendPanelLog("info", `[AgentUpgrade] request host=${host.id} name=${host.name} current=${currentVersion || "-"} target=${targetVersion}`);
      await assertAgentReleaseAssetsReady(targetVersion, releaseVersion, accelerator);
      await db.requestHostAgentUpgrade(input.hostId, targetVersion, releaseVersion);
      const pushed = pushAgentUpgrade(input.hostId, targetVersion, releaseVersion, acceleratorUrl);
      return { success: true, pushed };
    }),
  requestAgentUpgradeMany: adminProcedure
    .input(z.object({ hostIds: z.array(z.number()).min(1).max(500), targetVersion: z.string().max(64).nullable().optional() }))
    .mutation(async ({ input }) => {
      const targetVersion = normalizeVersion(input.targetVersion || AGENT_VERSION);
      if (!isReleaseSemver(targetVersion)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "当前面板为开发构建（dev），未绑定正式发布版本，请指定目标 Agent 版本或使用正式发布包",
        });
      }
      let requested = 0;
      let pushed = 0;
      let skippedLatest = 0;
      let skippedOffline = 0;
      let scheduled = 0;
      const missing: number[] = [];
      const uniqueHostIds = Array.from(new Set(input.hostIds.map((id) => Number(id)).filter((id) => id > 0)));
      const onlineHosts: any[] = [];
      for (const hostId of uniqueHostIds) {
        const host = await db.getHostById(hostId);
        if (!host) {
          missing.push(hostId);
          continue;
        }
        if (!(host as any).isOnline) {
          skippedOffline += 1;
          continue;
        }
        onlineHosts.push(host);
      }
      const releaseVersion = input.targetVersion
        ? targetVersion
        : (isReleaseSemver(APP_VERSION) ? normalizeVersion(APP_VERSION) : targetVersion);
      const accelerator = onlineHosts.length > 0 ? await readConfiguredAgentGithubAccelerator() : { enabled: false, url: "" };
      const acceleratorUrl = accelerator.enabled ? accelerator.url : null;
      if (onlineHosts.length > 0) {
        await assertAgentReleaseAssetsReady(targetVersion, releaseVersion, accelerator);
      }
      const upgradeHosts = onlineHosts.filter((host) => {
        const currentVersion = normalizeVersion((host as any).agentVersion);
        if (currentVersion && isAgentVersionAtLeast(currentVersion, targetVersion)) {
          skippedLatest += 1;
          return false;
        }
        return true;
      });
      for (const rollout of planAgentUpgradeWaves(upgradeHosts)) {
        const { host, wave, delayMs, requestedAt } = rollout;
        const currentVersion = normalizeVersion((host as any).agentVersion);
        appendPanelLog("info", `[AgentUpgrade] request host=${host.id} name=${host.name} current=${currentVersion || "-"} target=${targetVersion} batch=true wave=${wave + 1} delayMs=${delayMs}`);
        await db.requestHostAgentUpgrade(host.id, targetVersion, releaseVersion, requestedAt);
        requested += 1;
        if (delayMs === 0) {
          if (pushAgentUpgrade(host.id, targetVersion, releaseVersion, acceleratorUrl)) pushed += 1;
        } else {
          scheduled += 1;
          const timer = setTimeout(() => {
            void db.getHostById(Number(host.id)).then(async (currentHost: any) => {
              if (!currentHost?.agentUpgradeRequested) return;
              if (normalizeVersion(currentHost.agentUpgradeTargetVersion) !== targetVersion) return;
              const currentAccelerator = await readConfiguredAgentGithubAccelerator().catch(() => accelerator);
              pushAgentUpgrade(
                host.id,
                targetVersion,
                currentHost.agentUpgradeReleaseVersion || releaseVersion,
                currentAccelerator.enabled ? currentAccelerator.url : null,
              );
            }).catch((error) => {
              console.warn(`[AgentUpgrade] scheduled push failed host=${host.id}: ${error instanceof Error ? error.message : String(error)}`);
            });
          }, delayMs);
          timer.unref?.();
        }
      }
      return { success: true, requested, pushed, scheduled, missing, skippedLatest, skippedOffline };
    }),
});
