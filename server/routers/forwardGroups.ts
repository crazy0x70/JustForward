import { z } from "zod";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import * as db from "../db";
import { registerDatabaseCloseHook } from "../dbRuntime";
import { createQueryCache } from "../queryCache";
import { displayQueries } from "../displayQueryCache";
import { latencyHistoryQueryCache } from "../ruleLatencyQueryCache";
import { latencyChartBucketSeconds } from "../../shared/latencyHistory";
import { latencyHistoryWindowInput, resolveLatencyHistoryWindow } from "../latencyHistoryWindow";
import {
  createForwardGroupFromInput,
  deleteForwardGroupWithImpact,
  getForwardGroupDeleteImpact,
  runForwardGroupChainSelfTest,
  updateForwardGroupFromInput,
} from "../services/forwardGroupService";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { EXIT_GROUP_STRATEGIES } from "../../shared/exitStrategy";
import { MAX_FORWARD_GROUP_MEMBERS } from "../../shared/forwardGroup";
import { portForwardToolPreflight } from "../portForwardToolPreflight";
import { appendPanelLog } from "../_core/panelLogger";
import { getLinkAccessScope, visibleForwardGroupMemberIds, type LinkAccessScope } from "../linkAccessView";
import { buildForwardGroupAvailabilitySummaryIndex, publicLinkAvailabilitySummary, type LinkAvailabilitySummaryIndex } from "../linkAvailabilitySummary";

const forwardGroupQueryCache = createQueryCache(300);
registerDatabaseCloseHook(() => forwardGroupQueryCache.clear());

const forwardTypeSchema = z.enum(["iptables", "nftables", "realm", "socat", "gost"]);
const memberSchema = z.object({
  memberType: z.enum(["host", "tunnel"]),
  hostId: z.number().nullable().optional(),
  tunnelId: z.number().nullable().optional(),
  connectHost: z.string().max(253).nullable().optional(),
  priority: z.number().int().min(0).optional(),
  isEnabled: z.boolean().optional(),
});

const baseSchema = z.object({
  name: z.string().min(1).max(128),
  remark: z.string().max(255).nullable().optional(),
  groupMode: z.literal("port").default("port"),
  exitStrategy: z.enum(EXIT_GROUP_STRATEGIES).optional().default("round_robin"),
  entryGroupId: z.null().optional(),
  groupType: z.literal("host").default("host"),
  protocol: z.enum(["tcp", "udp", "both"]).optional().default("both"),
  forwardType: forwardTypeSchema.optional().default("iptables"),
  proxyProtocolReceive: z.boolean().optional(),
  proxyProtocolSend: z.boolean().optional(),
  proxyProtocolExitReceive: z.boolean().optional(),
  proxyProtocolExitSend: z.boolean().optional(),
  proxyProtocolVersion: z.number().int().min(1).max(2).optional(),
  tcpFastOpen: z.boolean().optional(),
  zeroCopy: z.boolean().optional(),
  udpOverTcp: z.boolean().optional(),
  udpOverTcpPort: z.number().int().min(0).max(65535).nullable().optional(),
  failoverEnabled: z.boolean().optional(),
  failoverStrategy: z.enum(["fallback", "round_robin", "random", "ip_hash"]).optional(),
  failoverTargets: z.array(z.object({ targetIp: z.string().min(1).max(253), targetPort: z.number().int().min(1).max(65535) })).max(10).optional(),
  domain: z.string().max(255).nullable().optional(),
  recordType: z.enum(["A", "AAAA", "BOTH", "CNAME"]).default("A"),
  failoverSeconds: z.number().int().min(10).max(3600).default(60),
  recoverSeconds: z.number().int().min(10).max(3600).default(120),
  rateLimitMbps: z.number().int().min(0).max(1_000_000).optional().default(0),
  trafficMultiplier: z.number().int().min(1).max(5000).optional().default(100),
  portRangeStart: z.number().int().min(1).max(65535).nullable().optional(),
  portRangeEnd: z.number().int().min(1).max(65535).nullable().optional(),
  chinaHealthCheckEnabled: z.boolean().default(false),
  chinaHealthCheckTarget: z.string().max(253).nullable().optional(),
  autoFailback: z.boolean().default(false),
  isEnabled: z.boolean().default(true),
  members: z.array(memberSchema).min(1, "请至少选择 1 台入口主机").max(MAX_FORWARD_GROUP_MEMBERS, `端口转发最多支持 ${MAX_FORWARD_GROUP_MEMBERS} 台入口主机`),
});

async function assertForwardGroupAccess(groupId: number, user: { id: number; role: string }, options: { allowNull?: boolean; silentUnauthorized?: boolean } = {}) {
  const group = await db.getForwardGroupById(groupId) as any;
  if (!group) {
    if (options.allowNull) return null;
    throw new Error("转发组不存在");
  }
  if (user.role !== "admin" && Number(group.userId) !== Number(user.id)) {
    const allowed = await db.checkUserForwardGroupPermission(user.id, groupId);
    if (!allowed) {
      if (options.silentUnauthorized) return null;
      throw new Error("无权访问此转发组");
    }
  }
  return group;
}

const attachForwardGroupAvailability = (groups: any[], availabilityIndex: LinkAvailabilitySummaryIndex, accessScope: LinkAccessScope | null) =>
  groups.map((group) => ({
    ...group,
    availability: publicLinkAvailabilitySummary(
      availabilityIndex.groupAvailabilityById.get(Number(group.id)),
      visibleForwardGroupMemberIds(group, accessScope),
    ),
  }));

async function hydrateGroupsWithSupporting(groups: any[], accessScope: LinkAccessScope | null, userId: number) {
  const itemIds = new Set(groups.map((g) => Number(g.id)));
  const relatedIds = Array.from(new Set(groups.map((g) => Number(g.entryGroupId || 0)).filter((id) => id > 0 && !itemIds.has(id))));
  const supportingRows = relatedIds.length > 0 ? await db.getForwardGroups(undefined, { includeRuntime: false, ids: relatedIds }) as any[] : [];
  const availabilityIndex = await buildForwardGroupAvailabilitySummaryIndex(groups, supportingRows);
  const hydrate = (rows: any[]) => {
    const withAvail = attachForwardGroupAvailability(rows, availabilityIndex, accessScope);
    return accessScope ? db.filterForwardGroupFieldsForUse(withAvail, accessScope, userId) : withAvail;
  };
  const visibleGroups = hydrate(groups);
  const visibleSupporting = hydrate(accessScope ? supportingRows.filter((g) => accessScope.groupIds.has(Number(g?.id || 0))) : supportingRows);
  return { visibleGroups, visibleSupporting, hasSupporting: supportingRows.length > 0 };
}

const withGroupLock = <T>(id: number, fn: () => Promise<T>) => withKeyedTaskLock(`forward-group:${id}`, fn);

export const forwardGroupsRouter = router({
  toolPreflight: adminProcedure
    .input(z.object({ hostIds: z.array(z.number().int().positive()).max(MAX_FORWARD_GROUP_MEMBERS).default([]), forwardType: forwardTypeSchema }))
    .query(async ({ input }) => {
      const hosts = (await Promise.all(Array.from(new Set<number>(input.hostIds)).map((id) => db.getHostById(id)))).filter(Boolean);
      return portForwardToolPreflight(hosts, input.forwardType);
    }),

  list: protectedProcedure.query(async ({ ctx }) => {
    const [allGroups, accessScope] = await Promise.all([db.getForwardGroups(undefined, { includeRuntime: true }) as Promise<any[]>, getLinkAccessScope(ctx.user)]);
    const groups = allGroups.filter((group: any) => String(group.groupMode || "") === "port");
    const availabilityIndex = await buildForwardGroupAvailabilitySummaryIndex(groups);
    if (!accessScope) return attachForwardGroupAvailability(groups, availabilityIndex, null);
    const visibleGroupIds = accessScope.useGroupIds || accessScope.groupIds;
    const visible = groups.filter((group: any) => visibleGroupIds.has(Number(group.id)));
    return db.filterForwardGroupFieldsForUse(attachForwardGroupAvailability(visible, availabilityIndex, accessScope), accessScope, ctx.user.id);
  }),

  options: protectedProcedure.query(async ({ ctx }) => {
    const accessScope = await getLinkAccessScope(ctx.user);
    const allowedGroupIds = accessScope ? Array.from(accessScope.useGroupIds || accessScope.groupIds) : undefined;
    const groups = await db.getForwardGroupOptions(allowedGroupIds) as any[];
    const { visibleGroups, visibleSupporting, hasSupporting } = await hydrateGroupsWithSupporting(groups, accessScope, ctx.user.id);
    if (!accessScope || !hasSupporting) return visibleGroups;
    const supportingById = new Map(visibleSupporting.map((g: any) => [Number(g.id), g]));
    return visibleGroups.map((g: any) => {
      const entryGroup = Number(g?.entryGroupId || 0) > 0 ? supportingById.get(Number(g.entryGroupId)) : null;
      return entryGroup ? { ...g, entryGroup } : g;
    });
  }),

  listPage: protectedProcedure
    .input(z.object({
      page: z.number().int().positive().default(1),
      pageSize: z.number().int().min(1).max(100).default(12),
      groupMode: z.literal("port").default("port"),
      search: z.string().trim().max(200).optional().default(""),
    }))
    .query(async ({ input, ctx }) => {
      const accessScope = await getLinkAccessScope(ctx.user);
      const allowedGroupIds = accessScope ? Array.from(accessScope.useGroupIds || accessScope.groupIds) : undefined;
      const result = await db.getForwardGroupsPage({ ...input, allowedGroupIds });
      const { visibleGroups, visibleSupporting } = await hydrateGroupsWithSupporting(result.items as any[], accessScope, ctx.user.id);
      const visibleIds = visibleGroups.map((g: any) => Number(g.id)).sort((a, b) => a - b);
      const trafficByGroupId = await displayQueries.get(
        ctx.user, "groups.traffic", [visibleIds, Math.floor((Date.now() + 8 * 3600000) / 86400000)],
        () => db.getForwardGroupTrafficSummaries(visibleIds, ctx.user.role === "admin" ? undefined : ctx.user.id),
      );
      return {
        ...result,
        items: visibleGroups.map((g: any) => ({ ...g, trafficSummary: trafficByGroupId.get(Number(g.id)) })),
        relatedGroups: visibleSupporting,
      };
    }),

  reorderGroups: adminProcedure
    .input(z.object({ groupMode: z.literal("port").default("port"), ids: z.array(z.number().int().positive()).min(1), startIndex: z.number().int().min(0).max(1_000_000).optional().default(0) }))
    .mutation(async ({ input }) => {
      await db.reorderForwardGroups(input.groupMode, input.ids, input.startIndex);
      return { success: true };
    }),

  probeStatistics: protectedProcedure
    .input(z.object({ groupId: z.number().int().positive(), ...latencyHistoryWindowInput }))
    .query(async ({ input, ctx }) => {
      const group = await assertForwardGroupAccess(input.groupId, ctx.user);
      if (String(group.groupMode || "failover") !== "chain") throw new Error("仅转发链支持链路探测统计");
      const window = resolveLatencyHistoryWindow(input);
      return (window.longHistory ? latencyHistoryQueryCache : forwardGroupQueryCache).get(
        `groupProbeStatistics:${ctx.user.id}:${input.groupId}:${window.cacheKey}`, window.cacheOptions,
        () => db.getProbeCounterStatistics("forwardGroup", input.groupId, window.since, window.until),
      );
    }),

  latencySeries: protectedProcedure
    .input(z.object({ groupId: z.number(), ...latencyHistoryWindowInput }))
    .query(async ({ input, ctx }) => {
      const group = await assertForwardGroupAccess(input.groupId, ctx.user);
      if (String(group.groupMode || "failover") !== "chain") throw new Error("仅转发链支持链路延迟图表");
      const window = resolveLatencyHistoryWindow(input);
      const rows = await (window.longHistory ? latencyHistoryQueryCache : forwardGroupQueryCache).get(
        `groupLatencySeries:${ctx.user.id}:${input.groupId}:${window.cacheKey}`, window.cacheOptions,
        () => db.getForwardGroupLatencySeries(input.groupId, { ...window, bucketSeconds: latencyChartBucketSeconds(window.hours) }),
      );
      return ctx.user.role === "admin" ? rows : (rows as any[]).map(({ seriesLabel: _seriesLabel, ...row }) => row);
    }),

  latestTest: protectedProcedure
    .input(z.object({ groupId: z.number(), includeActive: z.boolean().optional().default(true) }))
    .query(async ({ input, ctx }) => {
      const group = await assertForwardGroupAccess(input.groupId, ctx.user, { allowNull: true, silentUnauthorized: true });
      return group ? (await db.getLatestForwardGroupTest(input.groupId, { includeActive: input.includeActive })) || null : null;
    }),

  test: adminProcedure
    .input(z.object({ groupId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const group = await assertForwardGroupAccess(input.groupId, ctx.user);
      if (String(group.groupMode || "failover") !== "chain") throw new Error("仅转发链支持链路自测");
      return runForwardGroupChainSelfTest(input.groupId);
    }),

  events: adminProcedure
    .input(z.object({ groupId: z.number(), limit: z.number().int().min(1).max(200).default(50) }))
    .query(({ input }) => db.getForwardGroupEvents(input.groupId, input.limit)),

  create: adminProcedure.input(baseSchema).mutation(async ({ input, ctx }) => ({ id: await createForwardGroupFromInput(input, ctx.user.id) })),

  update: adminProcedure
    .input(baseSchema.extend({ id: z.number() }))
    .mutation(({ input }) => withGroupLock(input.id, async () => {
      const group = await updateForwardGroupFromInput(input.id, input);
      forwardGroupQueryCache.clear();
      return { success: true, group };
    })),

  updateFields: adminProcedure
    .input(baseSchema.partial().extend({ id: z.number().int().positive() }).strict())
    .mutation(({ input }) => withGroupLock(input.id, async () => {
      const existing = await db.getForwardGroupById(input.id) as any;
      if (!existing) throw new Error("转发资源不存在");
      const current = Object.fromEntries(Object.keys(baseSchema.shape).filter((k) => existing[k] !== undefined && existing[k] !== null).map((k) => [k, existing[k]]));
      if (typeof current.failoverTargets === "string") current.failoverTargets = JSON.parse(current.failoverTargets);
      const group = await updateForwardGroupFromInput(input.id, baseSchema.parse({ ...current, ...input }));
      forwardGroupQueryCache.clear();
      return { success: true, group };
    })),

  toggle: adminProcedure
    .input(z.object({ id: z.number().int().positive(), isEnabled: z.boolean() }))
    .mutation(({ input }) => withGroupLock(input.id, () => db.setForwardGroupEnabled(input.id, input.isEnabled))),

  deleteImpact: adminProcedure.input(z.object({ id: z.number() })).query(async ({ input }) => {
    if (!await db.getForwardGroupById(input.id)) throw new Error("转发组不存在");
    return getForwardGroupDeleteImpact(input.id);
  }),

  delete: adminProcedure
    .input(z.object({ id: z.number(), confirmRules: z.boolean().optional() }))
    .mutation(({ input }) => withGroupLock(input.id, async () => {
      const result = await deleteForwardGroupWithImpact(input.id, input.confirmRules);
      forwardGroupQueryCache.clear();
      return result;
    })),

  reorder: adminProcedure
    .input(z.object({ groupId: z.number(), memberIds: z.array(z.number()).min(1) }))
    .mutation(({ input }) => withGroupLock(input.groupId, async () => {
      await db.reorderForwardGroupMembers(input.groupId, input.memberIds);
      await db.runForwardGroupFailover(input.groupId, { forcePriority: true, forceSync: true });
      return { success: true };
    })),

  resetTraffic: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(({ input, ctx }) => withGroupLock(input.id, async () => {
      const result = await db.resetPortForwardResourceTraffic(input.id);
      appendPanelLog("info", `[ResourceTraffic] reset group=${input.id} actor=${ctx.user.id} rules=${result.ruleCount} scope=display-only`);
      return result;
    })),

  sync: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(({ input }) => withGroupLock(input.id, async () => {
      await db.syncForwardGroupRules(input.id);
      await db.runForwardGroupFailover(input.id, { forcePriority: true, forceSync: true });
      return { success: true };
    })),

  runFailover: adminProcedure.mutation(async () => {
    await db.runForwardGroupFailoverSweep({ manual: true });
    return { success: true };
  }),
});
