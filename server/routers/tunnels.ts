import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import crypto from "crypto";
import * as db from "../db";
import { afterDatabaseCommit, afterDatabaseTransactionSettled, registerDatabaseCloseHook } from "../dbRuntime";
import { appendPanelLog } from "../_core/panelLogger";
import { pushAgentRefresh } from "../agentEvents";
import { invalidateAgentDesiredStateCache } from "../agentHeartbeatRoute";
import { pushTunnelEndpointRefresh } from "./helpers";
import { requireTunnelProtocolEnabled } from "../forwardProtocolSettings";
import * as hopRepo from "../repositories/tunnelRepository";
import { planManualTunnelProbes, queueManualTunnelProbeBatch } from "../tunnelManualProbe";
import { clearTunnelRuntimeStatus } from "../tunnelRuntimeStatus";
import { clearTunnelAutoHopLatencyState } from "../tunnelAutoLatencyState";
import { clearTunnelMultiEntryLatencyState } from "../tunnelMultiEntryLatencyState";
import { createQueryCache } from "../queryCache";
import { displayQueries } from "../displayQueryCache";
import { hostGeoForDisplay } from "../hostGeoDisplay";
import { latencyHistoryQueryCache } from "../ruleLatencyQueryCache";
import { latencyChartBucketSeconds } from "../../shared/latencyHistory";
import { latencyHistoryWindowInput, resolveLatencyHistoryWindow } from "../latencyHistoryWindow";
import { combineHostPortPolicyWithRange, combinePortPolicies, describePortPolicy, isPortAllowedByPolicy, normalizePortRange, portPolicyFrom } from "../portPolicy";
import { normalizeTrafficMultiplier } from "../../shared/trafficMultiplier";
import {
  releaseHostPortReservations,
  tryReserveHostPort,
  type HostPortReservation,
} from "../portReservations";
import { isHostPortExternallyOccupied } from "../hostOccupiedPorts";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { clearReverseTunnelConnection, getReverseTunnelConnectionStatus } from "../reverseTunnelStatus";
import { defaultTunnelHostAddress, selectTunnelDialAddress } from "../tunnelAddressSelection";
import { filterTunnelFieldsForUser, getLinkAccessScope, type LinkAccessScope } from "../linkAccessView";
import {
  buildLinkAvailabilitySummaryIndex,
  publicLinkAvailabilitySummary,
  type LinkAvailabilitySummaryIndex,
} from "../linkAvailabilitySummary";
import { TUNNEL_PROTOCOLS } from "@shared/forwardTypes";
import { exitGroupUsesMultipleExits } from "../../shared/exitStrategy";
import { isRealmTunnelMode, realmTunnelSupportsUdp, sanitizeRealmTunnelDomain } from "../realmTunnelProtocol";

const tunnelNetworkTypeSchema = z.enum(["public", "private"]);
const tunnelModeSchema = z.enum(TUNNEL_PROTOCOLS);
const tunnelLoadBalanceStrategySchema = z.enum(["round_robin", "fallback", "random", "ip_hash"]);
const proxyProtocolVersionSchema = z.union([z.literal(1), z.literal(2)]);
const tunnelQueryCache = createQueryCache(300);
registerDatabaseCloseHook(() => tunnelQueryCache.clear());

function assertNoUnsupportedMultiHopTunnel(hopHostIds?: number[]) {
  if (Array.isArray(hopHostIds) && hopHostIds.length > 2) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "多跳中转隧道已停用，请改用转发链",
    });
  }
}

function assertNoUnsupportedExitProxyProtocol(input: {
  proxyProtocolExitReceive?: boolean;
  proxyProtocolExitSend?: boolean;
}) {
  if (input.proxyProtocolExitReceive === true || input.proxyProtocolExitSend === true) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "隧道出口独立 PROXY Protocol 已不支持，请使用入口或转发端 PROXY Protocol 配置",
    });
  }
}

function normalizeUniqueHostIds(ids?: number[] | null, fallbackSingle?: number | null): number[] {
  const raw = Array.isArray(ids) && ids.length > 0
    ? ids
    : (fallbackSingle && Number(fallbackSingle) > 0 ? [Number(fallbackSingle)] : []);
  const seen = new Set<number>();
  const out: number[] = [];
  for (const value of raw) {
    const num = Math.floor(Number(value || 0));
    if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      out.push(num);
    }
  }
  return out;
}

async function syncInternalTunnelEntryGroup(
  tunnelId: number,
  existingEntryGroupId: number | null | undefined,
  entryHostIds: number[],
  userId: number,
): Promise<number | null> {
  const prevId = Number(existingEntryGroupId || 0);
  if (entryHostIds.length <= 1) {
    if (prevId > 0) {
      const prevGroup = await db.getForwardGroupById(prevId) as any;
      if (prevGroup && String(prevGroup.groupMode || "") === "entry" && String(prevGroup.name || "").startsWith("__tunnel_entry_")) {
        await db.deleteForwardGroup(prevId);
      }
    }
    return null;
  }
  const members = entryHostIds.map((hostId, index) => ({
    memberType: "host" as const,
    hostId,
    tunnelId: null,
    connectHost: null,
    priority: index,
    isEnabled: true,
  }));
  if (prevId > 0) {
    const prevGroup = await db.getForwardGroupById(prevId) as any;
    if (prevGroup && String(prevGroup.groupMode || "") === "entry") {
      await db.replaceForwardGroupMembers(prevId, members as any, { skipSync: true, deferRefresh: true });
      return prevId;
    }
  }
  const createdId = await db.createForwardGroup({
    name: `__tunnel_entry_${tunnelId}`,
    remark: "Internal multi-entry hosts for tunnel",
    groupMode: "entry",
    groupType: "host",
    domain: `tunnel-${tunnelId}.entry.internal`,
    recordType: "A",
    forwardType: "gost",
    protocol: "both",
    sourcePort: 1,
    targetIp: "0.0.0.0",
    targetPort: 1,
    ddnsAutoResolveEnabled: false,
    chinaHealthCheckEnabled: false,
    autoFailback: false,
    isEnabled: true,
    userId,
  } as any, members as any);
  return createdId;
}

async function cleanupInternalTunnelEntryGroup(entryGroupId: number | null | undefined) {
  const id = Number(entryGroupId || 0);
  if (id <= 0) return;
  const group = await db.getForwardGroupById(id) as any;
  if (group && String(group.groupMode || "") === "entry" && String(group.name || "").startsWith("__tunnel_entry_")) {
    await db.deleteForwardGroup(id);
  }
}

function dbBool(value: unknown, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === true || value === 1) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

function assertTunnelEntryPortRangeCompatible(
  entryHostIds: number[],
  hostById: Map<number, any>,
  portRangeStart: number | null | undefined,
  portRangeEnd: number | null | undefined,
) {
  const entryPolicies = entryHostIds.map((hid) => {
    const eh = hostById.get(hid);
    const policy = combineHostPortPolicyWithRange(eh, portRangeStart, portRangeEnd);
    if (policy.denyAll) {
      throw new Error(`端口范围 ${portRangeStart}-${portRangeEnd} 与入口主机「${eh?.name || `#${hid}`}」允许端口无交集`);
    }
    return policy;
  });
  const combined = combinePortPolicies(...entryPolicies);
  if (combined.denyAll) {
    throw new Error(
      portRangeStart != null && portRangeEnd != null
        ? `端口范围 ${portRangeStart}-${portRangeEnd} 与所选入口主机的共同允许端口无交集`
        : "所选入口主机之间没有共同可用的端口区间",
    );
  }
  return combined;
}

async function attachTunnelEndpointHosts(tunnels: any[], options: { includeLatencySeries?: boolean } = {}) {
  const tunnelIds = tunnels.map((tunnel) => Number(tunnel.id)).filter((id) => id > 0);
  const entryGroupIds = Array.from(new Set(
    tunnels.map((tunnel) => Number(tunnel.entryGroupId || 0)).filter((id) => id > 0),
  ));
  const [extraExitRows, entryGroupRows, latestLatencyByTunnel, latestLatencySeriesByTunnel] = await Promise.all([
    hopRepo.getTunnelExitNodesByTunnelIds(tunnelIds),
    entryGroupIds.length > 0
      ? db.getForwardGroups(undefined, { includeRuntime: false, ids: entryGroupIds }) as Promise<any[]>
      : Promise.resolve([] as any[]),
    db.getLatestTunnelLatencies(tunnelIds),
    options.includeLatencySeries === false
      ? Promise.resolve(new Map<number, any[]>())
      : db.getLatestTunnelLatencySeries(tunnelIds),
  ]);

  const extraExitsByTunnel = new Map<number, any[]>();
  for (const row of extraExitRows as any[]) {
    const tid = Number(row.tunnelId || 0);
    if (!extraExitsByTunnel.has(tid)) extraExitsByTunnel.set(tid, []);
    extraExitsByTunnel.get(tid)!.push(row);
  }
  const entryGroupById = new Map<number, any>();
  for (const group of entryGroupRows as any[]) {
    entryGroupById.set(Number(group.id), group);
  }

  const hostIds = new Set<number>();
  for (const tunnel of tunnels) {
    const entryHostId = Number(tunnel.entryHostId || 0);
    const exitHostId = Number(tunnel.exitHostId || 0);
    if (entryHostId > 0) hostIds.add(entryHostId);
    if (exitHostId > 0) hostIds.add(exitHostId);
    const entryGroup = entryGroupById.get(Number(tunnel.entryGroupId || 0));
    if (Array.isArray(entryGroup?.members)) {
      for (const member of entryGroup.members) {
        const hid = Number(member?.hostId || 0);
        if (hid > 0) hostIds.add(hid);
      }
    }
    for (const extra of extraExitsByTunnel.get(Number(tunnel.id)) || []) {
      const hid = Number(extra?.hostId || 0);
      if (hid > 0) hostIds.add(hid);
    }
  }

  const hostRows = hostIds.size > 0 ? await db.getHostsByIds(Array.from(hostIds)) : [];
  const hostMap = new Map<number, any>();
  for (const host of hostRows as any[]) {
    hostMap.set(Number(host.id), hostGeoForDisplay(host));
  }

  const hostSummary = (host: any) => host ? {
    id: host.id,
    name: host.name,
    ip: host.ip,
    ipv4: (host as any).ipv4,
    ipv6: (host as any).ipv6,
    entryIp: (host as any).entryIp,
    tunnelEntryIp: (host as any).tunnelEntryIp,
    geoCountryCode: host.geoCountryCode ?? null,
    geoCountryName: host.geoCountryName ?? null,
    geoRegion: host.geoRegion ?? null,
    geoEmoji: host.geoEmoji ?? null,
    isOnline: !!(host as any).isOnline,
    lastHeartbeat: (host as any).lastHeartbeat ?? null,
    portRangeStart: (host as any).portRangeStart,
    portRangeEnd: (host as any).portRangeEnd,
    portAllowlist: (host as any).portAllowlist,
  } : null;

  return tunnels.map((tunnel) => {
    const tid = Number(tunnel.id);
    const latestLatency = latestLatencyByTunnel.get(tid);
    const latestLatencySeries = latestLatencySeriesByTunnel.get(tid) || [];
    const fallbackLatency = typeof (tunnel as any).lastLatencyMs === "number" && Number.isFinite((tunnel as any).lastLatencyMs)
      ? Number((tunnel as any).lastLatencyMs)
      : null;
    const fallbackTimeout = !latestLatency && (tunnel as any).lastTestStatus === "failed" && fallbackLatency === null;

    const entryGroup = entryGroupById.get(Number(tunnel.entryGroupId || 0));
    const entryGroupMemberIds = Array.isArray(entryGroup?.members)
      ? entryGroup.members
        .filter((m: any) => m?.memberType === "host" && dbBool(m?.isEnabled, true) && Number(m?.hostId || 0) > 0)
        .map((m: any) => Number(m.hostId))
      : [];
    const entryHostIds = normalizeUniqueHostIds(entryGroupMemberIds, Number(tunnel.entryHostId || 0));
    const entryHosts = entryHostIds.map((hid) => hostSummary(hostMap.get(hid))).filter(Boolean);
    const entryHost = entryHosts[0] || hostSummary(hostMap.get(Number(tunnel.entryHostId || 0)));

    const extraExits = (extraExitsByTunnel.get(tid) || [])
      .filter((node: any) => dbBool(node?.isEnabled, true) && Number(node?.hostId || 0) > 0)
      .sort((a: any, b: any) => Number(a?.seq || 0) - Number(b?.seq || 0))
      .map((node: any) => ({
        id: Number(node.id),
        seq: Number(node.seq),
        hostId: Number(node.hostId),
        listenPort: Number(node.listenPort || 0),
        connectHost: node.connectHost ?? null,
        isEnabled: true,
        host: hostSummary(hostMap.get(Number(node.hostId))),
      }));
    const exitHostIds = normalizeUniqueHostIds(
      [Number(tunnel.exitHostId || 0), ...extraExits.map((node) => node.hostId)],
      Number(tunnel.exitHostId || 0),
    );
    const exitHosts = exitHostIds.map((hid) => hostSummary(hostMap.get(hid))).filter(Boolean);
    const exitHost = exitHosts[0] || hostSummary(hostMap.get(Number(tunnel.exitHostId || 0)));

    const effectiveDialAddresses: Array<{
      hostId: number;
      hostName: string;
      address: string;
      isPrivate: boolean;
      primary: boolean;
    }> = [];
    const primaryExitId = Number(tunnel.exitHostId || 0);
    const primaryExitRaw = hostMap.get(primaryExitId);
    if (primaryExitRaw) {
      const address = selectTunnelDialAddress(tunnel, primaryExitRaw);
      if (address) {
        const privateIp = String((primaryExitRaw as any).tunnelEntryIp || "").trim();
        effectiveDialAddresses.push({
          hostId: Number(primaryExitRaw.id),
          hostName: String(primaryExitRaw.name || ""),
          address,
          isPrivate: Boolean(privateIp && address === privateIp),
          primary: true,
        });
      }
    }
    const multiExitActive = dbBool(tunnel.loadBalanceEnabled)
      && exitGroupUsesMultipleExits(tunnel.loadBalanceStrategy);
    if (multiExitActive) {
      const seenExitHostIds = new Set<number>(primaryExitId > 0 ? [primaryExitId] : []);
      for (const extra of extraExits) {
        if (seenExitHostIds.has(extra.hostId)) continue;
        seenExitHostIds.add(extra.hostId);
        const extraRaw = hostMap.get(extra.hostId);
        if (!extraRaw) continue;
        const address = selectTunnelDialAddress({ ...tunnel, connectHost: extra.connectHost }, extraRaw);
        if (!address) continue;
        const privateIp = String((extraRaw as any).tunnelEntryIp || "").trim();
        effectiveDialAddresses.push({
          hostId: extra.hostId,
          hostName: String(extraRaw.name || ""),
          address,
          isPrivate: Boolean(privateIp && address === privateIp),
          primary: false,
        });
      }
    }

    return {
      ...tunnel,
      latestLatencyMs: latestLatency
        ? (latestLatency.isTimeout ? null : latestLatency.latencyMs)
        : fallbackLatency,
      latestLatencyIsTimeout: latestLatency ? latestLatency.isTimeout : fallbackTimeout,
      latestLatencyAt: latestLatency?.recordedAt ?? (tunnel as any).lastTestAt ?? null,
      latestLatencySeries,
      hopHostIds: [Number(tunnel.entryHostId || 0), Number(tunnel.exitHostId || 0)].filter((id) => id > 0),
      hopConnectHosts: [null, tunnel.connectHost || null],
      hopHosts: [entryHost, exitHost].filter(Boolean),
      entryHostIds,
      entryHosts,
      exitHostIds,
      exitHosts,
      effectiveDialAddresses,
      loadBalanceExits: extraExits,
      entryHost,
      exitHost,
      entryGroup: entryGroup
        ? {
          ...entryGroup,
          members: (entryGroup.members || []).map((m: any) => ({
            ...m,
            host: hostSummary(hostMap.get(Number(m?.hostId || 0))),
          })),
        }
        : null,
      exitGroup: null,
    };
  });
}

async function getTunnelDeleteImpact(tunnelId: number) {
  const rules = ((await db.getForwardRulesByTunnel(tunnelId)) as any[])
    .filter((rule) => !dbBool(rule?.pendingDelete));
  return {
    forwardRuleCount: rules.length,
    forwardRules: rules.slice(0, 8).map((rule) => ({
      id: Number(rule.id),
      name: String(rule.name || `规则 #${rule.id}`),
      sourcePort: Number(rule.sourcePort || 0),
      targetIp: String(rule.targetIp || ""),
      targetPort: Number(rule.targetPort || 0),
    })),
  };
}

function visibleTunnelQueryScope(
  user: { id: number; role: string },
  accessScope: LinkAccessScope | null,
) {
  if (user.role === "admin") return {} as { ownerUserId?: number; allowedTunnelIds?: number[] };
  return {
    ownerUserId: user.id,
    allowedTunnelIds: Array.from(accessScope?.useTunnelIds || accessScope?.tunnelIds || []),
  };
}

async function canAccessTunnelRecord(tunnel: any, user: { id: number; role: string }) {
  if (user.role === "admin") return true;
  if (String(tunnel?.connectionDirection || "forward") === "reverse") return false;
  if (Number(tunnel?.userId) === Number(user.id)) return true;
  const accessScope = await getLinkAccessScope(user);
  return !!(accessScope?.useTunnelIds || accessScope?.tunnelIds)?.has(Number(tunnel?.id));
}

function compactTunnelForUse(tunnel: any) {
  const { certPem, certKeyPem, secret, ...rest } = tunnel || {};
  return rest;
}

function attachTunnelAvailability(tunnels: any[], availabilityIndex: LinkAvailabilitySummaryIndex) {
  return tunnels.map(({ reverseCertPem, reverseKeyPem, ...tunnel }) => ({
    ...tunnel,
    reverseConnectionStatus: getReverseTunnelConnectionStatus(tunnel),
    availability: publicLinkAvailabilitySummary(
      availabilityIndex.tunnelAvailabilityById.get(Number(tunnel.id)),
    ),
  }));
}

function availabilityIndexForHydratedTunnels(tunnels: any[]) {
  return buildLinkAvailabilitySummaryIndex({ tunnels, groups: [] });
}

function tunnelForUser(tunnel: any, accessScope: LinkAccessScope | null, compact = false) {
  if (accessScope) return filterTunnelFieldsForUser(tunnel, accessScope);
  return compact ? compactTunnelForUse(tunnel) : tunnel;
}

export const tunnelsRouter = router({
  sectionCounts: protectedProcedure
    .input(z.object({ search: z.string().trim().max(200).optional().default("") }))
    .query(async ({ input, ctx }) => {
      const accessScope = await getLinkAccessScope(ctx.user);
      const scope = visibleTunnelQueryScope(ctx.user, accessScope);
      const [tunnelCount, groups] = await Promise.all([
        db.getTunnelListCount({ ...scope, search: input.search }),
        db.getForwardGroupModeCounts({
          allowedGroupIds: accessScope ? Array.from(accessScope.useGroupIds || accessScope.groupIds) : undefined,
          search: input.search,
        }),
      ]);
      return { tunnels: tunnelCount, ports: groups.port };
    }),
  list: protectedProcedure.query(async ({ ctx }) => {
    const accessScope = await getLinkAccessScope(ctx.user);
    const scope = visibleTunnelQueryScope(ctx.user, accessScope);
    const tunnels = await db.getTunnelOptionRows(scope.ownerUserId, scope.allowedTunnelIds);
    const hydrated = await attachTunnelEndpointHosts(tunnels as any[]);
    const availabilityIndex = availabilityIndexForHydratedTunnels(hydrated);
    return attachTunnelAvailability(hydrated, availabilityIndex)
      .map((tunnel) => tunnelForUser(tunnel, accessScope));
  }),
  options: protectedProcedure.query(async ({ ctx }) => {
    const accessScope = await getLinkAccessScope(ctx.user);
    const scope = visibleTunnelQueryScope(ctx.user, accessScope);
    const tunnelRows = await db.getTunnelOptionRows(scope.ownerUserId, scope.allowedTunnelIds);
    const usableTunnelIds = accessScope?.useTunnelIds || accessScope?.tunnelIds;
    const tunnels = usableTunnelIds
      ? (tunnelRows as any[]).filter((tunnel) => usableTunnelIds.has(Number(tunnel.id)))
      : tunnelRows;
    const hydrated = await attachTunnelEndpointHosts(tunnels as any[], { includeLatencySeries: false });
    const availabilityIndex = availabilityIndexForHydratedTunnels(hydrated);
    return attachTunnelAvailability(hydrated, availabilityIndex)
      .map((tunnel) => tunnelForUser(tunnel, accessScope, true));
  }),
  listPage: protectedProcedure
    .input(z.object({
      page: z.number().int().positive().default(1),
      pageSize: z.number().int().min(1).max(100).default(12),
      search: z.string().trim().max(200).optional().default(""),
    }))
    .query(async ({ input, ctx }) => {
      const accessScope = await getLinkAccessScope(ctx.user);
      const scope = visibleTunnelQueryScope(ctx.user, accessScope);
      const pageData = await db.getTunnelsPage({ ...input, ...scope });
      const hydratedItems = await attachTunnelEndpointHosts(pageData.items as any[]);
      const availabilityIndex = availabilityIndexForHydratedTunnels(hydratedItems);
      const visibleItems = attachTunnelAvailability(hydratedItems, availabilityIndex)
        .map((tunnel) => tunnelForUser(tunnel, accessScope));
      const visibleIds = visibleItems.map((tunnel: any) => Number(tunnel.id)).sort((a, b) => a - b);
      const trafficByTunnelId = await displayQueries.get(
        ctx.user,
        "tunnels.traffic",
        [visibleIds, Math.floor((Date.now() + 8 * 3600000) / 86400000)],
        () => db.getTunnelTrafficSummaries(visibleIds, ctx.user.role === "admin" ? undefined : ctx.user.id),
      );
      const items = visibleItems.map((tunnel: any) => ({
        ...tunnel,
        trafficSummary: trafficByTunnelId.get(Number(tunnel.id)),
      }));
      return {
        ...pageData,
        items,
        relatedGroups: [],
      };
    }),
  getById: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const tunnel = await db.getTunnelById(input.id);
      if (!tunnel || !(await canAccessTunnelRecord(tunnel, ctx.user))) return null;
      const [hydratedRows, accessScope] = await Promise.all([
        attachTunnelEndpointHosts([tunnel]),
        getLinkAccessScope(ctx.user),
      ]);
      const availabilityIndex = availabilityIndexForHydratedTunnels(hydratedRows);
      const hydrated = attachTunnelAvailability(hydratedRows, availabilityIndex)[0] || null;
      return hydrated ? tunnelForUser(hydrated, accessScope) : null;
    }),
  listAll: adminProcedure.query(async () => {
    const hydrated = await attachTunnelEndpointHosts(await db.getTunnels() as any[]);
    const availabilityIndex = availabilityIndexForHydratedTunnels(hydrated);
    return attachTunnelAvailability(hydrated, availabilityIndex);
  }),
  reorder: adminProcedure
    .input(z.object({
      ids: z.array(z.number().int().positive()).min(1),
      startIndex: z.number().int().min(0).max(1_000_000).optional().default(0),
    }))
    .mutation(async ({ input }) => {
      await db.reorderTunnels(input.ids, input.startIndex);
      return { success: true };
    }),
  probeStatistics: protectedProcedure
    .input(z.object({ tunnelId: z.number().int().positive(), ...latencyHistoryWindowInput }))
    .query(async ({ input, ctx }) => {
      const tunnel = await db.getTunnelById(input.tunnelId);
      if (!tunnel) throw new Error("Tunnel not found");
      if (!(await canAccessTunnelRecord(tunnel, ctx.user))) throw new Error("No permission to view this tunnel");
      const window = resolveLatencyHistoryWindow(input);
      return (window.longHistory ? latencyHistoryQueryCache : tunnelQueryCache).get(
        `tunnelProbeStatistics:${ctx.user.id}:${input.tunnelId}:${window.cacheKey}`,
        window.cacheOptions,
        () => db.getProbeCounterStatistics("tunnel", input.tunnelId, window.since, window.until),
      );
    }),
  latencySeries: protectedProcedure
    .input(z.object({
      tunnelId: z.number(),
      ...latencyHistoryWindowInput,
    }))
    .query(async ({ input, ctx }) => {
      const tunnel = await db.getTunnelById(input.tunnelId);
      if (!tunnel) throw new Error("Tunnel not found");
      if (!(await canAccessTunnelRecord(tunnel, ctx.user))) {
        throw new Error("No permission to view this tunnel");
      }
      const window = resolveLatencyHistoryWindow(input);
      const rows = await (window.longHistory ? latencyHistoryQueryCache : tunnelQueryCache).get(
        `tunnelLatencySeries:${ctx.user.id}:${input.tunnelId}:${window.cacheKey}`,
        window.cacheOptions,
        () => db.getTunnelLatencySeries(input.tunnelId, { ...window, bucketSeconds: latencyChartBucketSeconds(window.hours) }),
      );
      if (ctx.user.role === "admin") return rows;
      return (rows as any[]).map(({ seriesLabel: _seriesLabel, ...row }) => row);
    }),
  create: adminProcedure
    .input(z.object({
      name: z.string().trim().min(1).max(128),
      entryGroupId: z.null().optional(),
      exitGroupId: z.null().optional(),
      entryHostId: z.number().int().positive().optional(),
      exitHostId: z.number().int().positive().optional(),
      entryHostIds: z.array(z.number().int().positive()).min(1).max(32).optional(),
      exitHostIds: z.array(z.number().int().positive()).min(1).max(32).optional(),
      loadBalanceStrategy: tunnelLoadBalanceStrategySchema.optional().default("round_robin"),
      mode: tunnelModeSchema.default("tls"),
      rateLimitMbps: z.number().int().min(0).max(1_000_000).optional().default(0),
      trafficMultiplier: z.number().int().min(1).max(5000).optional().default(100),
      portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
      portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
      networkType: tunnelNetworkTypeSchema.optional().default("public"),
      certDomain: z.string().trim().max(128).nullable().optional(),
      proxyProtocolReceive: z.boolean().optional().default(false),
      proxyProtocolSend: z.boolean().optional().default(false),
      proxyProtocolExitReceive: z.boolean().optional().default(false),
      proxyProtocolExitSend: z.boolean().optional().default(false),
      proxyProtocolVersion: proxyProtocolVersionSchema.optional().default(1),
      tcpFastOpen: z.boolean().optional().default(false),
      blockHttp: z.boolean().optional().default(false),
      blockSocks: z.boolean().optional().default(false),
      blockTls: z.boolean().optional().default(false),
      hopHostIds: z.array(z.number().int().positive()).optional(),
    }))
    .mutation(async ({ input, ctx }) => db.withDatabaseTransaction(async () => {
      assertNoUnsupportedExitProxyProtocol(input);
      assertNoUnsupportedMultiHopTunnel(input.hopHostIds);
      const heldReservations: HostPortReservation[] = [];
      await afterDatabaseTransactionSettled(() => {
        releaseHostPortReservations(heldReservations);
      });
      {
        const entryHostIds = normalizeUniqueHostIds(input.entryHostIds, input.entryHostId);
        const exitHostIds = normalizeUniqueHostIds(input.exitHostIds, input.exitHostId);
        if (entryHostIds.length === 0) throw new Error("请至少选择 1 台入口主机");
        if (exitHostIds.length === 0) throw new Error("请至少选择 1 台出口主机");
        const entrySet = new Set(entryHostIds);
        if (exitHostIds.some((hid) => entrySet.has(hid))) {
          throw new Error("入口主机和出口主机不能重叠");
        }
        const primaryEntryHostId = entryHostIds[0];
        const primaryExitHostId = exitHostIds[0];
        const { portRangeStart, portRangeEnd } = normalizePortRange(input.portRangeStart, input.portRangeEnd);

        const allHostIds = Array.from(new Set([...entryHostIds, ...exitHostIds]));
        const hostRows = await db.getHostsByIds(allHostIds);
        const hostById = new Map<number, any>((hostRows as any[]).map((h) => [Number(h.id), h]));
        for (const hid of entryHostIds) {
          if (!hostById.has(hid)) throw new Error("所选入口主机不存在");
        }
        for (const hid of exitHostIds) {
          if (!hostById.has(hid)) throw new Error("所选出口主机不存在");
        }
        const primaryExitHost = hostById.get(primaryExitHostId);
        assertTunnelEntryPortRangeCompatible(entryHostIds, hostById, portRangeStart, portRangeEnd);

        for (const hid of exitHostIds) {
          const h = hostById.get(hid);
          if (!defaultTunnelHostAddress(h)) {
            throw new Error(`出口主机「${h?.name || `#${hid}`}」缺少可用连接地址，请先接入 Agent 或在主机监控配置入口 IP`);
          }
        }

        await requireTunnelProtocolEnabled({ mode: input.mode });

        const connectHost = null;
        const reservation = await hopRepo.reserveTunnelExitPort({
          hostId: primaryExitHostId,
          preferredStart: (primaryExitHost as any).portRangeStart,
          preferredEnd: (primaryExitHost as any).portRangeEnd,
          protocol: "both",
        });
        if (!reservation) throw new Error(`出口主机「${primaryExitHost?.name || `#${primaryExitHostId}`}」已无可用隧道端口`);
        heldReservations.push(reservation);
        const listenPort = reservation.port;

        const extraExitNodes: Array<{
          seq: number;
          hostId: number;
          listenPort: number;
          mimicPort: number;
          connectHost: string | null;
          isEnabled: boolean;
        }> = [];
        for (let idx = 1; idx < exitHostIds.length; idx++) {
          const extraHostId = exitHostIds[idx];
          const extraHost = hostById.get(extraHostId);
          const extraRes = await hopRepo.reserveTunnelExitPort({
            hostId: extraHostId,
            preferredStart: (extraHost as any)?.portRangeStart,
            preferredEnd: (extraHost as any)?.portRangeEnd,
            protocol: "both",
          });
          if (!extraRes) throw new Error(`出口主机「${extraHost?.name || `#${extraHostId}`}」已无可用隧道端口`);
          heldReservations.push(extraRes);
          extraExitNodes.push({
            seq: idx,
            hostId: extraHostId,
            listenPort: extraRes.port,
            mimicPort: 0,
            connectHost: null,
            isEnabled: true,
          });
        }

        const secret = crypto.randomBytes(24).toString("hex");
        const loadBalanceEnabled = extraExitNodes.length > 0;
        const loadBalanceStrategy = input.loadBalanceStrategy || "round_robin";
        const id = await db.createTunnel({
          name: input.name,
          entryGroupId: null,
          exitGroupId: null,
          entryHostId: primaryEntryHostId,
          exitHostId: primaryExitHostId,
          mode: input.mode,
          relayMode: "chain",
          protocolVersion: "v1",
          connectionDirection: "forward",
          reverseConnectHost: null,
          reverseListenPort: 0,
          listenPort,
          mimicPort: 0,
          rateLimitMbps: Math.max(0, Math.floor(Number(input.rateLimitMbps) || 0)),
          trafficMultiplier: normalizeTrafficMultiplier(input.trafficMultiplier),
          portRangeStart,
          portRangeEnd,
          networkType: input.networkType,
          connectHost,
          certDomain: input.certDomain ? sanitizeRealmTunnelDomain(input.certDomain) : null,
          secret,
          proxyProtocolReceive: !!input.proxyProtocolReceive,
          proxyProtocolSend: !!input.proxyProtocolSend,
          proxyProtocolExitReceive: !!input.proxyProtocolExitReceive,
          proxyProtocolExitSend: !!input.proxyProtocolExitSend,
          proxyProtocolVersion: input.proxyProtocolVersion === 2 ? 2 : 1,
          tcpFastOpen: !!input.tcpFastOpen,
          udpOverTcp: false,
          blockHttp: !!input.blockHttp,
          blockSocks: !!input.blockSocks,
          blockTls: !!input.blockTls,
          loadBalanceEnabled,
          loadBalanceStrategy,
          isEnabled: true,
          isRunning: false,
          userId: ctx.user.id,
        } as any);

        const entryGroupId = await syncInternalTunnelEntryGroup(id, null, entryHostIds, ctx.user.id);
        if (entryGroupId) {
          await db.updateTunnel(id, { entryGroupId } as any);
        }
        if (extraExitNodes.length > 0) {
          await hopRepo.replaceTunnelExitNodes(id, extraExitNodes);
        }

        await hopRepo.createTunnelHops(id, [
          { hostId: primaryEntryHostId, listenPort: 0, connectHost: null },
          { hostId: primaryExitHostId, listenPort, connectHost },
        ]);

        await afterDatabaseCommit(async () => {
          for (const hostId of allHostIds) {
            invalidateAgentDesiredStateCache(hostId);
            pushAgentRefresh(hostId, "tunnel-created", { urgent: true });
          }
        });

        return { id, listenPort };
      }
    })),
  update: adminProcedure
    .input(z.object({
      id: z.number().int().positive(),
      name: z.string().trim().min(1).max(128).optional(),
      entryGroupId: z.null().optional(),
      exitGroupId: z.null().optional(),
      entryHostId: z.number().int().positive().optional(),
      exitHostId: z.number().int().positive().optional(),
      entryHostIds: z.array(z.number().int().positive()).min(1).max(32).optional(),
      exitHostIds: z.array(z.number().int().positive()).min(1).max(32).optional(),
      loadBalanceStrategy: tunnelLoadBalanceStrategySchema.optional(),
      mode: tunnelModeSchema.optional(),
      rateLimitMbps: z.number().int().min(0).max(1_000_000).optional(),
      trafficMultiplier: z.number().int().min(1).max(5000).optional(),
      portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
      portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
      networkType: tunnelNetworkTypeSchema.optional(),
      certDomain: z.string().trim().max(128).nullable().optional(),
      proxyProtocolReceive: z.boolean().optional(),
      proxyProtocolSend: z.boolean().optional(),
      proxyProtocolExitReceive: z.boolean().optional(),
      proxyProtocolExitSend: z.boolean().optional(),
      proxyProtocolVersion: proxyProtocolVersionSchema.optional(),
      tcpFastOpen: z.boolean().optional(),
      blockHttp: z.boolean().optional(),
      blockSocks: z.boolean().optional(),
      blockTls: z.boolean().optional(),
      isEnabled: z.boolean().optional(),
      hopHostIds: z.array(z.number().int().positive()).optional(),
    }))
    .mutation(async ({ input, ctx }) => withKeyedTaskLock(`tunnel:${input.id}`, () => db.withDatabaseTransaction(async () => {
      assertNoUnsupportedExitProxyProtocol(input);
      assertNoUnsupportedMultiHopTunnel(input.hopHostIds);
      const heldReservations: HostPortReservation[] = [];
      await afterDatabaseTransactionSettled(() => {
        releaseHostPortReservations(heldReservations);
      });
      {
        const current = await db.getTunnelById(input.id) as any;
        if (!current) throw new Error("隧道不存在");

        const [prevEntryHostIds, prevExtraExits] = await Promise.all([
          hopRepo.resolveTunnelEntryHostIds(current),
          hopRepo.getTunnelExitNodes(input.id),
        ]);
        const prevExitHostIds = normalizeUniqueHostIds(
          [Number(current.exitHostId || 0), ...(prevExtraExits as any[]).map((n) => Number(n.hostId || 0))],
          Number(current.exitHostId || 0),
        );

        const nextEntryHostIds = input.entryHostIds
          ? normalizeUniqueHostIds(input.entryHostIds)
          : input.entryHostId
            ? [input.entryHostId]
            : prevEntryHostIds;
        const nextExitHostIds = input.exitHostIds
          ? normalizeUniqueHostIds(input.exitHostIds)
          : input.exitHostId
            ? [input.exitHostId]
            : prevExitHostIds;

        if (nextEntryHostIds.length === 0) throw new Error("请至少选择 1 台入口主机");
        if (nextExitHostIds.length === 0) throw new Error("请至少选择 1 台出口主机");
        const nextEntrySet = new Set(nextEntryHostIds);
        if (nextExitHostIds.some((hid) => nextEntrySet.has(hid))) {
          throw new Error("入口主机和出口主机不能重叠");
        }

        const nextEntryHostId = nextEntryHostIds[0];
        const nextExitHostId = nextExitHostIds[0];
        const { portRangeStart: nextPortRangeStart, portRangeEnd: nextPortRangeEnd } = normalizePortRange(
          input.portRangeStart !== undefined ? input.portRangeStart : current.portRangeStart,
          input.portRangeEnd !== undefined ? input.portRangeEnd : current.portRangeEnd,
        );

        const nextAllHostIds = Array.from(new Set([...nextEntryHostIds, ...nextExitHostIds]));
        const hostRows = await db.getHostsByIds(nextAllHostIds);
        const hostById = new Map<number, any>((hostRows as any[]).map((h) => [Number(h.id), h]));
        for (const hid of nextEntryHostIds) {
          if (!hostById.has(hid)) throw new Error("所选入口主机不存在");
        }
        for (const hid of nextExitHostIds) {
          if (!hostById.has(hid)) throw new Error("所选出口主机不存在");
        }
        const exitHost = hostById.get(nextExitHostId);
        assertTunnelEntryPortRangeCompatible(nextEntryHostIds, hostById, nextPortRangeStart, nextPortRangeEnd);

        const nextMode = input.mode ?? (TUNNEL_PROTOCOLS.includes(current.mode) ? current.mode : "tls");
        await requireTunnelProtocolEnabled({ mode: nextMode });

        const nextConnectHost = null;

        for (const hid of nextExitHostIds) {
          const h = hostById.get(hid);
          if (!defaultTunnelHostAddress(h)) {
            throw new Error(`出口主机「${h?.name || `#${hid}`}」缺少可用连接地址，请先接入 Agent 或在主机监控配置入口 IP`);
          }
        }

        const prevExitPortByHost = new Map<number, number>();
        if (Number(current.exitHostId || 0) > 0 && Number(current.listenPort || 0) > 0) {
          prevExitPortByHost.set(Number(current.exitHostId), Number(current.listenPort));
        }
        for (const node of prevExtraExits as any[]) {
          const hid = Number(node.hostId || 0);
          const port = Number(node.listenPort || 0);
          if (hid > 0 && port > 0 && !prevExitPortByHost.has(hid)) {
            prevExitPortByHost.set(hid, port);
          }
        }

        const exitHostChanged = nextExitHostId !== Number(current.exitHostId);
        const currentPort = Number(current.listenPort || 0);
        const exitPolicy = portPolicyFrom(exitHost);
        const prevHops = await db.getTunnelHops(input.id);
        const prevExtraExitByHostId = new Map<number, any>();
        for (const node of prevExtraExits as any[]) {
          const hid = Number(node.hostId || 0);
          if (hid > 0 && !prevExtraExitByHostId.has(hid)) prevExtraExitByHostId.set(hid, node);
        }
        const sameTunnelResourceForExit = (hostId: number, port: number) => {
          if (port <= 0) return undefined;
          if (Number(current.exitHostId) === hostId && Number(current.listenPort || 0) === port) {
            const resources: Array<{ kind: "primary" | "extra" | "hop"; tunnelId: number; resourceId?: number; port: number }> = [
              { kind: "primary", tunnelId: input.id, resourceId: input.id, port },
            ];
            const finalHop = (prevHops as any[])
              .filter((hop: any) => Number(hop?.hostId || 0) === hostId)
              .sort((left: any, right: any) => Number(right?.seq || 0) - Number(left?.seq || 0))[0];
            if (finalHop && Number(finalHop.listenPort || 0) === port && Number(finalHop.id || 0) > 0) {
              resources.push({ kind: "hop", tunnelId: input.id, resourceId: Number(finalHop.id), port });
            }
            return resources;
          }
          const extraNode = prevExtraExitByHostId.get(hostId);
          if (extraNode && Number(extraNode.listenPort || 0) === port) {
            return { kind: "extra" as const, tunnelId: input.id, resourceId: Number(extraNode.id || 0) || undefined, port };
          }
          return undefined;
        };
        const preservedPrimaryPort = prevExitPortByHost.get(nextExitHostId) || 0;
        const primaryReservation = await hopRepo.reserveTunnelExitPort({
          hostId: nextExitHostId,
          preferredStart: (exitHost as any).portRangeStart,
          preferredEnd: (exitHost as any).portRangeEnd,
          currentPort: preservedPrimaryPort,
          sameTunnelResource: sameTunnelResourceForExit(nextExitHostId, preservedPrimaryPort),
          protocol: "both",
        });
        if (!primaryReservation) throw new Error(`出口主机「${exitHost?.name || `#${nextExitHostId}`}」已无可用隧道端口`);
        heldReservations.push(primaryReservation);
        const nextListenPort = primaryReservation.port;

        const nextExtraExitNodes: Array<{
          seq: number;
          hostId: number;
          listenPort: number;
          mimicPort: number;
          connectHost: string | null;
          isEnabled: boolean;
        }> = [];
        for (let idx = 1; idx < nextExitHostIds.length; idx++) {
          const extraHostId = nextExitHostIds[idx];
          const extraHost = hostById.get(extraHostId);
          const preservedPort = prevExitPortByHost.get(extraHostId) || 0;
          const extraRes = await hopRepo.reserveTunnelExitPort({
            hostId: extraHostId,
            preferredStart: (extraHost as any)?.portRangeStart,
            preferredEnd: (extraHost as any)?.portRangeEnd,
            currentPort: preservedPort,
            sameTunnelResource: sameTunnelResourceForExit(extraHostId, preservedPort),
            protocol: "both",
          });
          if (!extraRes) throw new Error(`出口主机「${extraHost?.name || `#${extraHostId}`}」已无可用隧道端口`);
          heldReservations.push(extraRes);
          const extraPort = extraRes.port;
          nextExtraExitNodes.push({
            seq: idx,
            hostId: extraHostId,
            listenPort: extraPort,
            mimicPort: 0,
            connectHost: null,
            isEnabled: true,
          });
        }

        const nextCertDomain = input.certDomain !== undefined
          ? (input.certDomain ? sanitizeRealmTunnelDomain(input.certDomain) : null)
          : (current.certDomain ?? null);
        const nextLoadBalanceEnabled = nextExtraExitNodes.length > 0;
        const nextLoadBalanceStrategy = input.loadBalanceStrategy ?? (current.loadBalanceStrategy || "round_robin");

        const nextRateLimitMbps = input.rateLimitMbps !== undefined
          ? Math.max(0, Math.floor(Number(input.rateLimitMbps) || 0))
          : Math.max(0, Math.floor(Number(current.rateLimitMbps || 0)));
        const nextIsEnabled = input.isEnabled !== undefined ? input.isEnabled : dbBool(current.isEnabled, true);
        const currentNetworkType = String(current.networkType || "public") === "private" ? "private" : "public";
        const nextNetworkType = input.networkType ?? currentNetworkType;
        const networkTypeChanged = nextNetworkType !== currentNetworkType;

        const entryHostsChanged = JSON.stringify(prevEntryHostIds) !== JSON.stringify(nextEntryHostIds);
        const exitHostsChanged = JSON.stringify(prevExitHostIds) !== JSON.stringify(nextExitHostIds);
        const portRangeChanged = (current.portRangeStart ?? null) !== (nextPortRangeStart ?? null)
          || (current.portRangeEnd ?? null) !== (nextPortRangeEnd ?? null);
        const keyChanged = entryHostsChanged
          || exitHostsChanged
          || nextMode !== current.mode
          || nextListenPort !== currentPort
          || nextConnectHost !== (current.connectHost ?? null)
          || networkTypeChanged
          || nextCertDomain !== (current.certDomain ?? null)
          || nextLoadBalanceEnabled !== dbBool(current.loadBalanceEnabled)
          || nextLoadBalanceStrategy !== String(current.loadBalanceStrategy || "round_robin")
          || nextRateLimitMbps !== Math.max(0, Math.floor(Number(current.rateLimitMbps || 0)))
          || nextIsEnabled !== dbBool(current.isEnabled, true);

        const rules = ((await db.getForwardRulesByTunnel(input.id)) as any[]).filter((r) => !dbBool(r.pendingDelete));
        const nextModeDisallowsUdp = isRealmTunnelMode(nextMode) && !realmTunnelSupportsUdp(nextMode);
        if (nextModeDisallowsUdp) {
          const udpOnlyRule = rules.find((r) => String(r.protocol || "").trim().toLowerCase() === "udp");
          if (udpOnlyRule) {
            throw new Error(`规则「${udpOnlyRule.name || `#${udpOnlyRule.id}`}」为纯 UDP 协议，请先修改协议后再切换到 Realm TLS/WS/WSS 隧道`);
          }
        }
        const tunnelRuleIds = rules.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
        if (entryHostsChanged || portRangeChanged) {
          const addedEntryHostSet = new Set(nextEntryHostIds.filter((hid) => !prevEntryHostIds.includes(hid)));
          for (const checkHostId of nextEntryHostIds) {
            const checkHost = hostById.get(checkHostId);
            const entryPolicy = combineHostPortPolicyWithRange(
              checkHost,
              nextPortRangeStart,
              nextPortRangeEnd,
            );
            for (const rule of rules) {
              const sourcePort = Number(rule.sourcePort || 0);
              if (sourcePort <= 0) continue;
              if (!isPortAllowedByPolicy(sourcePort, entryPolicy)) {
                throw new Error(
                  `规则「${rule.name || `#${rule.id}`}」的入口端口 ${sourcePort} 不在更新后的允许范围（${describePortPolicy(entryPolicy)}）内`,
                );
              }
              if (addedEntryHostSet.has(checkHostId)) {
                const conflict = await db.isPortUsedOnHost(
                  checkHostId,
                  sourcePort,
                  tunnelRuleIds,
                  String(rule.protocol || "both"),
                  undefined,
                  false,
                );
                if (conflict) {
                  throw new Error(`规则 ${rule.name || `#${rule.id}`} 的入口端口 ${sourcePort} 在入口主机「${checkHost?.name || `#${checkHostId}`}」已被占用`);
                }
              }
            }
          }
        }

        const nextEntryGroupId = await syncInternalTunnelEntryGroup(
          input.id,
          current.entryGroupId,
          nextEntryHostIds,
          Number(current.userId || ctx.user.id),
        );

        const patch: Record<string, any> = {
          ...(input.name !== undefined ? { name: input.name } : {}),
          entryGroupId: nextEntryGroupId,
          exitGroupId: null,
          entryHostId: nextEntryHostId,
          exitHostId: nextExitHostId,
          mode: nextMode,
          listenPort: nextListenPort,
          connectHost: nextConnectHost,
          networkType: nextNetworkType,
          loadBalanceEnabled: nextLoadBalanceEnabled,
          loadBalanceStrategy: nextLoadBalanceStrategy,
          ...(input.certDomain !== undefined ? { certDomain: nextCertDomain } : {}),
          ...(networkTypeChanged ? {
            lastLatencyMs: null,
            lastTestStatus: null,
            lastTestMessage: null,
            lastTestAt: null,
          } : {}),
          ...(input.rateLimitMbps !== undefined ? { rateLimitMbps: Math.max(0, Math.floor(Number(input.rateLimitMbps) || 0)) } : {}),
          ...(input.trafficMultiplier !== undefined ? { trafficMultiplier: normalizeTrafficMultiplier(input.trafficMultiplier) } : {}),
          ...(input.portRangeStart !== undefined ? { portRangeStart: input.portRangeStart } : {}),
          ...(input.portRangeEnd !== undefined ? { portRangeEnd: input.portRangeEnd } : {}),
          ...(input.proxyProtocolReceive !== undefined ? { proxyProtocolReceive: input.proxyProtocolReceive } : {}),
          ...(input.proxyProtocolSend !== undefined ? { proxyProtocolSend: input.proxyProtocolSend } : {}),
          ...(input.proxyProtocolExitReceive !== undefined ? { proxyProtocolExitReceive: input.proxyProtocolExitReceive } : {}),
          ...(input.proxyProtocolExitSend !== undefined ? { proxyProtocolExitSend: input.proxyProtocolExitSend } : {}),
          ...(input.proxyProtocolVersion !== undefined ? { proxyProtocolVersion: input.proxyProtocolVersion } : {}),
          ...(input.tcpFastOpen !== undefined ? { tcpFastOpen: input.tcpFastOpen } : {}),
          ...(input.blockHttp !== undefined ? { blockHttp: input.blockHttp } : {}),
          ...(input.blockSocks !== undefined ? { blockSocks: input.blockSocks } : {}),
          ...(input.blockTls !== undefined ? { blockTls: input.blockTls } : {}),
          ...(input.isEnabled !== undefined ? { isEnabled: input.isEnabled } : {}),
          ...(keyChanged ? { isRunning: false } : {}),
        };

        await db.updateTunnel(input.id, patch as any);
        if (nextExtraExitNodes.length > 0) {
          await hopRepo.replaceTunnelExitNodes(input.id, nextExtraExitNodes);
        } else {
          await hopRepo.clearTunnelExitNodes(input.id);
        }
        await hopRepo.createTunnelHops(input.id, [
          { hostId: nextEntryHostId, listenPort: 0, connectHost: null },
          { hostId: nextExitHostId, listenPort: nextListenPort, connectHost: nextConnectHost },
        ]);

        // Keep forwardType="gost" for all tunnel-backed rules (GOST and Realm alike) so
        // category SQL, directTunnelEntryRules, and rules.crud.update never detach Realm tunnel rules.
        const realmRuleExitOutOfPolicy = isRealmTunnelMode(nextMode) && rules.some((rule) => {
          const existingRuleExitPort = Number(rule.tunnelExitPort || 0);
          return existingRuleExitPort <= 0
            || existingRuleExitPort === nextListenPort
            || !isPortAllowedByPolicy(existingRuleExitPort, exitPolicy);
        });
        const tunnelReenabled = !dbBool(current.isEnabled, true) && nextIsEnabled;
        if (entryHostsChanged || exitHostsChanged || nextListenPort !== currentPort || nextMode !== current.mode || realmRuleExitOutOfPolicy || (tunnelReenabled && isRealmTunnelMode(nextMode))) {
          for (const rule of rules) {
            let ruleExitPort = nextListenPort;
            if (isRealmTunnelMode(nextMode)) {
              const existingRuleExitPort = Number(rule.tunnelExitPort || 0);
              const externallyBlockedOnReenable = tunnelReenabled
                && existingRuleExitPort > 0
                && isHostPortExternallyOccupied(nextExitHostId, existingRuleExitPort, "both");
              const preserveExisting = !exitHostChanged
                && existingRuleExitPort > 0
                && existingRuleExitPort !== nextListenPort
                && !externallyBlockedOnReenable;
              const candidateCurrentPort = preserveExisting ? existingRuleExitPort : 0;
              const ruleRes = await hopRepo.reserveTunnelExitPort({
                hostId: nextExitHostId,
                preferredStart: (exitHost as any).portRangeStart,
                preferredEnd: (exitHost as any).portRangeEnd,
                currentPort: candidateCurrentPort,
                reservedPorts: externallyBlockedOnReenable ? [existingRuleExitPort] : undefined,
                excludeRuleIds: [Number(rule.id)],
                excludeTunnelId: undefined,
                protocol: "both",
              });
              if (!ruleRes) throw new Error("出口主机已无可用 Realm 隧道规则端口");
              heldReservations.push(ruleRes);
              ruleExitPort = ruleRes.port;
            }
            const nextRuleProto = nextModeDisallowsUdp && String(rule.protocol || "").trim().toLowerCase() !== "tcp"
              ? "tcp"
              : undefined;
            await db.updateForwardRule(Number(rule.id), {
              hostId: nextEntryHostId,
              forwardType: "gost",
              ...(nextRuleProto ? { protocol: nextRuleProto } : {}),
              tunnelExitPort: ruleExitPort,
              isRunning: false,
            } as any);
          }
          if (nextExtraExitNodes.length > 0 && rules.length > 0) {
            if (tunnelReenabled && isRealmTunnelMode(nextMode)) {
              // Drop previously disabled tunnel's extra exit mappings before reconciling
              // so externally occupied ports are reallocated cleanly instead of treated as self-owned.
              await hopRepo.clearForwardRuleTunnelExitsByTunnel(input.id);
            }
            await hopRepo.reconcileTunnelRuleExitMappings(input.id);
          } else if (nextExtraExitNodes.length === 0) {
            await hopRepo.clearForwardRuleTunnelExitsByTunnel(input.id);
          }
        }

        const affectedHostIds = Array.from(new Set([
          ...prevEntryHostIds,
          ...prevExitHostIds,
          ...nextEntryHostIds,
          ...nextExitHostIds,
          ...rules.map((r) => Number(r.hostId || 0)),
        ].filter((id) => Number.isInteger(id) && id > 0)));

        await afterDatabaseCommit(async () => {
          clearTunnelRuntimeStatus(input.id);
          if (keyChanged) {
            clearTunnelAutoHopLatencyState(input.id);
            clearTunnelMultiEntryLatencyState(input.id);
          }
          tunnelQueryCache.clear();
          for (const hostId of affectedHostIds) {
            invalidateAgentDesiredStateCache(hostId);
            pushAgentRefresh(hostId, "tunnel-updated", { urgent: true });
          }
        });

        const updated = await db.getTunnelById(input.id);
        const hydrated = updated ? (await attachTunnelEndpointHosts([updated]))[0] : null;
        const accessScope = await getLinkAccessScope(ctx.user);
        const tunnelWithAvailability = hydrated
          ? attachTunnelAvailability([hydrated], availabilityIndexForHydratedTunnels([hydrated]))[0]
          : null;
        return {
          success: true,
          reset: keyChanged,
          syncedRuleCount: keyChanged ? rules.length : 0,
          tunnel: tunnelWithAvailability ? tunnelForUser(tunnelWithAvailability, accessScope) : null,
        };
      }
    }))),
  deleteImpact: adminProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input }) => {
      const tunnel = await db.getTunnelById(input.id);
      if (!tunnel) throw new Error("隧道不存在");
      return getTunnelDeleteImpact(input.id);
    }),
  delete: adminProcedure
    .input(z.object({
      id: z.number().int().positive(),
      confirmRules: z.boolean().optional(),
      migrateToTunnelId: z.number().int().positive().optional(),
    }))
    .mutation(async ({ input }) => withKeyedTaskLock(`tunnel:${input.id}`, async () => {
      const tunnel = await db.getTunnelById(input.id) as any;
      if (!tunnel) throw new Error("隧道不存在");
      const impact = await getTunnelDeleteImpact(input.id);

      // Inline tunnel delete rule migration
      if (input.migrateToTunnelId !== undefined) {
        if (input.migrateToTunnelId === input.id) {
          throw new Error("目标迁移隧道不能是当前要删除的隧道");
        }
        const targetTunnel = await db.getTunnelById(input.migrateToTunnelId) as any;
        if (!targetTunnel) throw new Error("目标迁移隧道不存在");
        if (!dbBool(targetTunnel.isEnabled, true)) throw new Error("目标迁移隧道已停用，请先启用后再迁移");

        const [sourceEntryHostIds, targetEntryHostIds, targetExtraExits, sourceExtraExits, sourceHops, targetHops] = await Promise.all([
          hopRepo.resolveTunnelEntryHostIds(tunnel),
          hopRepo.resolveTunnelEntryHostIds(targetTunnel),
          hopRepo.getTunnelExitNodes(Number(targetTunnel.id)),
          hopRepo.getTunnelExitNodes(Number(tunnel.id)),
          db.getTunnelHops(input.id),
          db.getTunnelHops(Number(targetTunnel.id)),
        ]);
        const targetEntryHostId = targetEntryHostIds[0] || Number(targetTunnel.entryHostId);
        const targetExitHostId = Number(targetTunnel.exitHostId);
        const targetListenPort = Number(targetTunnel.listenPort || 0);
        const targetEntryHosts = await db.getHostsByIds(targetEntryHostIds);
        const targetEntryHostById = new Map<number, any>((targetEntryHosts as any[]).map((h) => [Number(h.id), h]));
        if (!targetEntryHostById.has(targetEntryHostId)) throw new Error("目标隧道的入口主机不存在");

        const rulesToMigrate = ((await db.getForwardRulesByTunnel(input.id)) as any[])
          .filter((rule) => !dbBool(rule.pendingDelete));

        const migratingIds = new Set(rulesToMigrate.map((rule) => Number(rule.id)));
        const migratingIdList = Array.from(migratingIds);
        const seenEntryPorts = new Set<number>();

        for (const rule of rulesToMigrate) {
          const port = Number(rule.sourcePort || 0);
          if (seenEntryPorts.has(port)) {
            throw new Error(`迁移规则中存在重复入口端口 ${port}`);
          }
          seenEntryPorts.add(port);
          for (const checkHostId of targetEntryHostIds) {
            const checkHost = targetEntryHostById.get(checkHostId);
            const combinedPolicy = combineHostPortPolicyWithRange(
              checkHost,
              targetTunnel.portRangeStart,
              targetTunnel.portRangeEnd,
            );
            if (!isPortAllowedByPolicy(port, combinedPolicy)) {
              throw new Error(`规则「${rule.name}」的入口端口 ${port} 不在目标隧道入口主机允许范围内`);
            }
          }
        }

        const targetIsRealm = isRealmTunnelMode(targetTunnel.mode);
        const targetDisallowsUdp = targetIsRealm && !realmTunnelSupportsUdp(targetTunnel.mode);
        if (targetDisallowsUdp) {
          const udpOnlyRule = rulesToMigrate.find((r) => String(r.protocol || "").trim().toLowerCase() === "udp");
          if (udpOnlyRule) {
            throw new Error(`规则「${udpOnlyRule.name}」为纯 UDP 协议，无法迁移到 Realm TLS/WS/WSS 隧道`);
          }
        }
        const targetExitHost = await db.getHostById(targetExitHostId);

        // Reassign rules atomically before deleting the old tunnel, holding
        // both entry-host and exit-host port reservations until tx settles.
        await db.withDatabaseTransaction(async () => {
          const held: HostPortReservation[] = [];
          await afterDatabaseTransactionSettled(() => {
            releaseHostPortReservations(held);
          });
          const reservedEntryKeys = new Set<string>();
          for (const rule of rulesToMigrate) {
            if (rule.isEnabled === false || Number(rule.isEnabled) === 0) continue;
            const port = Number(rule.sourcePort || 0);
            const proto = String(rule.protocol || "both");
            for (const checkHostId of targetEntryHostIds) {
              const key = `${checkHostId}:${port}`;
              if (!reservedEntryKeys.has(key)) {
                const entryRes = tryReserveHostPort(checkHostId, port, proto);
                if (!entryRes) {
                  throw new Error(`目标隧道入口主机的端口 ${port} 已被占用，无法迁移规则「${rule.name}」`);
                }
                held.push(entryRes);
                reservedEntryKeys.add(key);
              }
              const conflict = await db.isPortUsedOnHost(
                checkHostId,
                port,
                migratingIdList,
                proto,
                input.id,
              );
              if (conflict) {
                throw new Error(`目标隧道入口主机的端口 ${port} 已被占用，无法迁移规则「${rule.name}」`);
              }
            }
          }
          // 1. Detach migrating rules onto targetTunnel first so deleting the old tunnel
          //    never deletes reassigned rules, then delete input.id inside this transaction
          //    so its listeners/mappings are freed before allocating Realm exit ports.
          for (const rule of rulesToMigrate) {
            await db.updateForwardRule(Number(rule.id), {
              tunnelId: targetTunnel.id,
              hostId: targetEntryHostId,
              forwardType: "gost",
              ...(targetDisallowsUdp && String(rule.protocol || "").trim().toLowerCase() !== "tcp" ? { protocol: "tcp" } : {}),
              tunnelExitPort: targetListenPort,
              isRunning: false,
            } as any);
          }
          await hopRepo.clearForwardRuleTunnelExitsByTunnel(input.id);
          await db.deleteTunnel(input.id);
          if (targetIsRealm) {
            for (const rule of rulesToMigrate) {
              const res = await hopRepo.reserveTunnelExitPort({
                hostId: targetExitHostId,
                preferredStart: (targetExitHost as any)?.portRangeStart,
                preferredEnd: (targetExitHost as any)?.portRangeEnd,
                excludeRuleIds: migratingIdList,
                protocol: "both",
              });
              if (!res) throw new Error("目标隧道出口主机已无可用 Realm 规则端口");
              held.push(res);
              await db.updateForwardRule(Number(rule.id), {
                tunnelExitPort: res.port,
              } as any);
            }
          }
          if ((targetExtraExits as any[]).length > 0 && rulesToMigrate.length > 0) {
            await hopRepo.reconcileTunnelRuleExitMappings(Number(targetTunnel.id));
          }
          await cleanupInternalTunnelEntryGroup(tunnel.entryGroupId);
        });

        clearTunnelRuntimeStatus(input.id);
        clearTunnelAutoHopLatencyState(input.id);
        clearTunnelMultiEntryLatencyState(input.id);
        clearReverseTunnelConnection(input.id);
        clearTunnelRuntimeStatus(targetTunnel.id);
        displayQueries.invalidate();
        tunnelQueryCache.clear();

        const refreshHosts = Array.from(new Set([
          ...sourceEntryHostIds,
          Number(tunnel.entryHostId),
          Number(tunnel.exitHostId),
          ...(sourceHops as any[]).map((h) => Number(h.hostId || 0)),
          ...(sourceExtraExits as any[]).map((n) => Number(n.hostId || 0)),
          ...targetEntryHostIds,
          Number(targetTunnel.entryHostId),
          targetExitHostId,
          ...(targetHops as any[]).map((h) => Number(h.hostId || 0)),
          ...(targetExtraExits as any[]).map((n) => Number(n.hostId || 0)),
        ].filter((hostId) => Number.isInteger(hostId) && hostId > 0)));
        for (const hostId of refreshHosts) {
          invalidateAgentDesiredStateCache(hostId);
          pushAgentRefresh(hostId, "tunnel-delete-migrated", { urgent: true });
        }
        appendPanelLog(
          "info",
          `[Tunnel] deleted tunnel=${input.id} migratedRules=${rulesToMigrate.length} targetTunnel=${targetTunnel.id}`,
        );
        return { success: true, migratedRuleCount: rulesToMigrate.length };
      }

      if (impact.forwardRuleCount > 0 && !input.confirmRules) {
        throw new Error(`此隧道仍有关联转发规则 ${impact.forwardRuleCount} 条，请选择迁移目标隧道或确认连同规则一并删除`);
      }
      const [sourceEntryHostIds, sourceHops, sourceExtraExits, associatedRules] = await Promise.all([
        hopRepo.resolveTunnelEntryHostIds(tunnel),
        db.getTunnelHops(input.id),
        hopRepo.getTunnelExitNodes(input.id),
        db.getForwardRulesByTunnel(input.id),
      ]);
      const refreshHosts = Array.from(new Set([
        ...sourceEntryHostIds,
        Number(tunnel.entryHostId),
        Number(tunnel.exitHostId),
        ...(sourceHops as any[]).map((hop) => Number(hop.hostId || 0)),
        ...(sourceExtraExits as any[]).map((node) => Number(node.hostId || 0)),
        ...(associatedRules as any[]).map((rule) => Number(rule.hostId || 0)),
      ].filter((hostId) => Number.isInteger(hostId) && hostId > 0)));

      let deletedTunnelResult: { deletedRuleCount?: number; affectedHostIds?: number[] } | undefined;
      await db.withDatabaseTransaction(async () => {
        deletedTunnelResult = await db.deleteTunnel(input.id);
        await cleanupInternalTunnelEntryGroup(tunnel.entryGroupId);
      });

      const finalRefreshHosts = Array.from(new Set([
        ...refreshHosts,
        ...(deletedTunnelResult?.affectedHostIds || []),
      ].filter((hostId) => Number.isInteger(hostId) && hostId > 0)));

      clearTunnelRuntimeStatus(input.id);
      clearTunnelAutoHopLatencyState(input.id);
      clearTunnelMultiEntryLatencyState(input.id);
      clearReverseTunnelConnection(input.id);
      displayQueries.invalidate();
      tunnelQueryCache.clear();
      for (const hostId of finalRefreshHosts) {
        invalidateAgentDesiredStateCache(hostId);
        pushAgentRefresh(hostId, "tunnel-deleted", { urgent: true });
      }
      appendPanelLog(
        "info",
        `[Tunnel] deleted tunnel=${input.id} deletedRules=${impact.forwardRuleCount}`,
      );
      return { success: true, migratedRuleCount: 0 };
    })),
  test: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => withKeyedTaskLock(`tunnel:${input.id}`, async () => {
      const tunnel = await db.getTunnelById(input.id);
      if (!tunnel) throw new Error("Tunnel not found");
      await requireTunnelProtocolEnabled(tunnel);
      const [entryHostIds, extraExitNodes, tunnelHops] = await Promise.all([
        hopRepo.resolveTunnelEntryHostIds(tunnel),
        hopRepo.getTunnelExitNodes(Number(tunnel.id)),
        db.getTunnelHops(tunnel.id),
      ]);
      const allHostIds = Array.from(new Set([
        ...entryHostIds,
        Number(tunnel.exitHostId),
        ...(extraExitNodes as any[]).map((n) => Number(n.hostId || 0)),
        ...(tunnelHops as any[]).map((h) => Number(h.hostId || 0)),
      ].filter((id) => id > 0)));
      const hostRows = await db.getHostsByIds(allHostIds);
      const hostMap = new Map<number, any>((hostRows as any[]).map((h) => [Number(h.id), h]));
      const entry = hostMap.get(entryHostIds[0] || Number(tunnel.entryHostId));
      const exit = hostMap.get(Number(tunnel.exitHostId));
      if (!entry) throw new Error("Entry Agent not found");
      if (!exit) throw new Error("Exit Agent not found");

      const target = selectTunnelDialAddress(tunnel, exit);
      let targetPort = Number(tunnel.listenPort) || 0;
      if (targetPort <= 0) {
        const reservation = await hopRepo.reserveTunnelExitPort({
          hostId: Number(tunnel.exitHostId),
          preferredStart: (exit as any).portRangeStart,
          preferredEnd: (exit as any).portRangeEnd,
          currentPort: 0,
          protocol: "both",
        });
        if (reservation) {
          try {
            targetPort = reservation.port;
            await db.updateTunnel(tunnel.id, { listenPort: targetPort, isRunning: false } as any);
            await pushTunnelEndpointRefresh(tunnel as any, "tunnel-test-port-repair");
          } finally {
            reservation.release();
          }
        }
      }
      if (!target || !targetPort) {
        const message = `TUNNEL_TEST_TARGET_INVALID target=${target || "-"} port=${targetPort || "-"}`;
        await db.updateTunnelTestResult(tunnel.id, { status: "failed", latencyMs: null, message });
        await db.insertTunnelLatencyStat({ tunnelId: tunnel.id, latencyMs: null, isTimeout: true }, { message });
        return { success: false, latencyMs: null, message };
      }
      const probes = planManualTunnelProbes({
        tunnel: { ...tunnel, listenPort: targetPort },
        hops: tunnelHops as any[],
        exits: (extraExitNodes as any[]).filter((n) => dbBool(n.isEnabled, true)),
        entryHostIds,
        hosts: hostMap,
      });
      const queued = await queueManualTunnelProbeBatch(tunnel, probes);
      for (const hostId of new Set(probes.map((probe) => probe.fromHostId))) {
        pushAgentRefresh(hostId, "tunnel-selftest", { urgent: true });
      }
      return queued;
    })),
});
