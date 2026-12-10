import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import {
  tunnels,
  hosts,
  InsertTunnel,
  forwardRules,
  type ForwardRule,
  userTunnelPermissions,
  tunnelHops,
  tunnelExitNodes,
  forwardRuleTunnelExits,
  forwardGroupMembers,
  forwardGroups,
  tunnelLatencyStats,
  forwardTests,
  tcpingStats,
  forwardRuleTrafficCounters,
} from "../../drizzle/schema";
import { afterDatabaseCommit, afterDatabaseTransactionSettled, executeRaw, getDb, insertAndGetId, nowDate, queryRaw, withDatabaseTransaction } from "../dbRuntime";
import { dashboardSummaries } from "../backgroundSummaryCache";
import { displayQueries } from "../displayQueryCache";
import { boolValue, quoteIdentifier, sqlCountAll } from "../dbCompat";
import { combineHostPortPolicyWithRange, combinePortPolicies, isPortAllowedByPolicy, pickAvailablePort, portPolicyFrom } from "../portPolicy";
import { releaseHostPortReservations, reserveAvailableHostPort, reserveSpecificHostPort, type HostPortReservation } from "../portReservations";
import { isReverseTunnel } from "../../shared/tunnelDirection";
import { isForwardRuleProtocolTcpEnabled, isForwardRuleProtocolUdpEnabled, normalizeForwardRuleProtocol } from "../../shared/forwardTypes";
import { getHostExternallyOccupiedPorts, isHostPortExternallyOccupied } from "../hostOccupiedPorts";
import { getHostById } from "./hostRepository";
import { getForwardRulesByTunnel, getForwardRulesForAgent, updateForwardRule } from "./forwardRuleRepository";
import { inChunks, rowBool as databaseBool, sqlBool, sqlPlaceholders, uniquePositiveIds } from "./repositoryUtils";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { recordConfigAuditEvent, shouldAuditConfigPatch } from "../configAudit";
import { HOST_ONLINE_TTL_MS } from "../hostHeartbeatPolicy";
import { LINK_PROBE_FRESH_MS, LINK_PROBE_MAX_FUTURE_SKEW_MS } from "../../shared/linkProbePolicy";
import { pushAgentRefresh } from "../agentEvents";
import { clearLinkAccessScopeCache } from "../linkAccessView";
import { getTunnelExitNodes, getTunnelHops } from "./tunnelTopologyRepository";

const TUNNEL_ORDER = [asc(tunnels.sortOrder), desc(tunnels.createdAt), desc(tunnels.id)] as const;
const SHARED_GOST_LISTENER_MODES = ["tls", "wss", "tcp", "mtls", "mwss", "mtcp"];

const addValidPort = (target: Set<number>, value: unknown) => {
  const port = Number(value);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) target.add(port);
};
const normalizeExcludedRuleIds = (input?: number | number[]) => uniquePositiveIds(Array.isArray(input) ? input : [input]);
const notInIds = (column: any, ids: number[]) => (ids.length > 0 ? notInArray(column, ids) : undefined);
const activeRuleBaseConds = () => [eq(forwardRules.isForwardGroupTemplate, false), eq(forwardRules.isEnabled, true), eq(forwardRules.pendingDelete, false)];
const activeTunnelExitBaseConds = () => [notInArray(tunnels.mode, ["justforward", ...SHARED_GOST_LISTENER_MODES]), ...activeRuleBaseConds()];

function filterTunnelGostRules(rows: any[], includeDisabled = false) {
  return rows
    .filter((r) => r && !databaseBool(r.pendingDelete) && !databaseBool(r.isForwardGroupTemplate)
      && (includeDisabled || databaseBool(r.isEnabled)) && String(r.forwardType || "").trim().toLowerCase() === "gost")
    .sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
}

export const usesSharedGostTunnelListener = (tunnel: any) =>
  !isReverseTunnel(tunnel) && SHARED_GOST_LISTENER_MODES.includes(String(tunnel?.mode || "").trim().toLowerCase());
export const tunnelRuleNeedsExitPort = (tunnel: any) =>
  !isReverseTunnel(tunnel) && String(tunnel?.mode || "").trim().toLowerCase() !== "justforward";
export const usesSharedTunnelPrimaryListener = (tunnel: any) =>
  usesSharedGostTunnelListener(tunnel) || String(tunnel?.mode || "").trim().toLowerCase() === "nginx_stream";

export type TunnelListenerResourceKind = "primary" | "extra" | "hop";
export type TunnelListenerExemption = { tunnelId: number; port: number; kind?: TunnelListenerResourceKind; resourceId?: number };
type TunnelListenerExemptionInput = TunnelListenerExemption | TunnelListenerExemption[];

function normalizeTunnelListenerExemption(value: unknown): TunnelListenerExemption | undefined {
  if (!value || typeof value !== "object") return undefined;
  const c = value as any;
  const tunnelId = Number(c.tunnelId || 0), port = Number(c.port || 0), resourceId = Number(c.resourceId || 0);
  if (!Number.isInteger(tunnelId) || tunnelId <= 0 || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  const rawKind = String(c.kind || "primary").trim().toLowerCase();
  const kind: TunnelListenerResourceKind = rawKind === "extra" || rawKind === "hop" ? rawKind : "primary";
  if ((kind === "extra" || kind === "hop") && (!Number.isInteger(resourceId) || resourceId <= 0)) return undefined;
  return { tunnelId, port, kind, ...(Number.isInteger(resourceId) && resourceId > 0 ? { resourceId } : {}) };
}

function normalizeTunnelListenerExemptions(value: unknown): TunnelListenerExemption[] | undefined {
  if (Array.isArray(value)) return value.map(normalizeTunnelListenerExemption).filter((x): x is TunnelListenerExemption => !!x);
  const one = normalizeTunnelListenerExemption(value);
  return one ? [one] : undefined;
}

function matchesListenerExemption(
  exemptions: TunnelListenerExemption[] | undefined,
  kind: TunnelListenerResourceKind,
  tunnelId: unknown,
  resourceId: unknown,
  listenPort: unknown,
  candidatePort?: number,
) {
  return !!exemptions?.some((e) => e.kind === kind && Number(tunnelId) === Number(e.tunnelId)
    && (!e.resourceId || Number(resourceId) === Number(e.resourceId))
    && Number(listenPort) === Number(e.port)
    && (candidatePort === undefined || Number(listenPort) === Number(candidatePort)));
}

// ==================== Tunnel Queries ====================

export async function resolveTunnelEntryHostIds(tunnel: any, fallbackHostId = 0): Promise<number[]> {
  const primary = Math.floor(Number(tunnel?.entryHostId || fallbackHostId || 0));
  const primaryId = Number.isInteger(primary) && primary > 0 ? primary : 0;
  const entryGroupId = Math.floor(Number(tunnel?.entryGroupId || 0));
  if (Number.isInteger(entryGroupId) && entryGroupId > 0) {
    const db = await getDb();
    if (db) {
      const [group] = await db.select({ id: forwardGroups.id, isEnabled: forwardGroups.isEnabled }).from(forwardGroups).where(eq(forwardGroups.id, entryGroupId)).limit(1);
      if (group && databaseBool(group.isEnabled, true)) {
        const members = await db.select({ memberType: forwardGroupMembers.memberType, hostId: forwardGroupMembers.hostId, isEnabled: forwardGroupMembers.isEnabled })
          .from(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, entryGroupId))
          .orderBy(asc(forwardGroupMembers.priority), asc(forwardGroupMembers.id));
        const hostIds = uniquePositiveIds([
          ...(members as any[]).filter((m) => m.memberType === "host" && databaseBool(m.isEnabled, true)).map((m) => Math.floor(Number(m.hostId || 0))),
          ...(primaryId > 0 ? [primaryId] : []),
        ]);
        if (hostIds.length > 0) return hostIds;
      }
    }
  }
  return primaryId > 0 ? [primaryId] : [];
}

export async function getTunnels(userId?: number) {
  const db = await getDb();
  if (!db) return [];
  const q = db.select().from(tunnels);
  return (userId ? q.where(eq(tunnels.userId, userId)) : q).orderBy(...TUNNEL_ORDER);
}

export type TunnelListQuery = PageRequest & { ownerUserId?: number; allowedTunnelIds?: number[]; search?: string };

function tunnelListCondition(input: Omit<TunnelListQuery, keyof PageRequest>) {
  const conditions: any[] = [];
  if (Number(input.ownerUserId || 0) > 0) {
    conditions.push(eq(tunnels.connectionDirection, "forward"));
    const allowedIds = uniquePositiveIds(input.allowedTunnelIds);
    conditions.push(allowedIds.length > 0
      ? or(eq(tunnels.userId, Number(input.ownerUserId)), inArray(tunnels.id, allowedIds))
      : eq(tunnels.userId, Number(input.ownerUserId)));
  }
  for (const token of String(input.search || "").trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    const pattern = `%${token.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_")}%`;
    const like = (col: any) => sql`LOWER(COALESCE(${col}, '')) LIKE ${pattern} ESCAPE '!'`;
    const numeric = /^\d+$/.test(token) ? Number(token) : 0;
    const validInt32 = Number.isSafeInteger(numeric) && numeric > 0 && numeric <= 2_147_483_647;
    conditions.push(or(
      ...[
        tunnels.name, tunnels.mode, tunnels.protocolVersion, tunnels.v3Transport, tunnels.v3Host,
        tunnels.v3Path, tunnels.v3UserAgent, tunnels.v3ServerName, tunnels.networkType,
        tunnels.connectHost, tunnels.reverseConnectHost, tunnels.connectionDirection, tunnels.certDomain,
      ].map(like),
      ...(validInt32 ? [
        eq(tunnels.id, numeric),
        ...(numeric <= 65535 ? [eq(tunnels.listenPort, numeric), eq(tunnels.mimicPort, numeric), eq(tunnels.reverseListenPort, numeric)] : []),
      ] : []),
      sql`EXISTS (SELECT 1 FROM ${hosts} WHERE ${hosts.id} IN (${tunnels.entryHostId}, ${tunnels.exitHostId}) AND (${like(hosts.name)} OR ${like(hosts.ip)} OR ${like(hosts.ipv4)} OR ${like(hosts.ipv6)}))`,
      sql`EXISTS (SELECT 1 FROM ${tunnelHops} INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelHops.hostId} WHERE ${tunnelHops.tunnelId} = ${tunnels.id} AND (${like(hosts.name)} OR ${like(hosts.ip)} OR ${like(tunnelHops.connectHost)}))`,
      sql`EXISTS (SELECT 1 FROM ${tunnelExitNodes} INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelExitNodes.hostId} WHERE ${tunnelExitNodes.tunnelId} = ${tunnels.id} AND (${like(hosts.name)} OR ${like(hosts.ip)} OR ${like(tunnelExitNodes.connectHost)}))`,
      sql`EXISTS (SELECT 1 FROM ${forwardGroups} WHERE ${forwardGroups.id} IN (${tunnels.entryGroupId}, ${tunnels.exitGroupId}) AND (${like(forwardGroups.name)} OR ${like(forwardGroups.remark)}))`,
    ));
  }
  return conditions.length > 0 ? and(...conditions) : undefined;
}

export async function getTunnelsPage(input: TunnelListQuery) {
  const db = await getDb();
  if (!db) return { ...pageResult([], 0, input), scopeTotalItems: 0, enabledItems: 0, availableItems: 0 };
  const condition = tunnelListCondition(input);
  const cutoffSeconds = Math.floor((Date.now() - HOST_ONLINE_TTL_MS) / 1000);
  const probeCutoffSeconds = Math.floor((Date.now() - LINK_PROBE_FRESH_MS) / 1000);
  const probeFutureSeconds = Math.floor((Date.now() + LINK_PROBE_MAX_FUTURE_SKEW_MS) / 1000);
  const freshProbe = sql`${tunnels.lastTestAt} IS NOT NULL AND ${tunnels.lastTestAt} >= ${probeCutoffSeconds} AND ${tunnels.lastTestAt} <= ${probeFutureSeconds}`;
  const freshProbeAvailable = sql`${freshProbe} AND LOWER(COALESCE(${tunnels.lastTestStatus}, '')) = 'success' AND ${tunnels.lastLatencyMs} IS NOT NULL`;
  const freshProbeUnavailable = sql`${freshProbe} AND LOWER(COALESCE(${tunnels.lastTestStatus}, '')) = 'failed'`;
  const hostOnlineSql = sql`${hosts.isOnline} = ${sqlBool(true)} AND ${hosts.lastHeartbeat} IS NOT NULL AND ${hosts.lastHeartbeat} >= ${cutoffSeconds}`;
  const primaryEntryAvailable = sql`EXISTS (SELECT 1 FROM ${hosts} WHERE ${hosts.id} = ${tunnels.entryHostId} AND ${hostOnlineSql})`;
  const entryGroupAvailable = sql`EXISTS (SELECT 1 FROM ${forwardGroupMembers} INNER JOIN ${hosts} ON ${hosts.id} = ${forwardGroupMembers.hostId}
    WHERE ${forwardGroupMembers.groupId} = ${tunnels.entryGroupId} AND ${forwardGroupMembers.memberType} = 'host' AND ${forwardGroupMembers.isEnabled} = ${sqlBool(true)} AND ${hostOnlineSql})`;
  const primaryExitAvailable = sql`EXISTS (SELECT 1 FROM ${hosts} WHERE ${hosts.id} = ${tunnels.exitHostId} AND ${hostOnlineSql})`;
  const extraExitAvailable = sql`EXISTS (SELECT 1 FROM ${tunnelExitNodes} INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelExitNodes.hostId}
    WHERE ${tunnelExitNodes.tunnelId} = ${tunnels.id} AND ${tunnelExitNodes.isEnabled} = ${sqlBool(true)} AND ${hostOnlineSql})`;
  const relayHopFilter = sql`${tunnelHops.tunnelId} = ${tunnels.id} AND ${tunnelHops.seq} > 0 AND ${tunnelHops.seq} < (SELECT COUNT(*) - 1 FROM ${tunnelHops} WHERE ${tunnelHops.tunnelId} = ${tunnels.id})`;
  const relayHostsAvailable = sql`(
    NOT EXISTS (SELECT 1 FROM ${tunnelHops} WHERE ${tunnelHops.tunnelId} = ${tunnels.id})
    OR (LOWER(COALESCE(${tunnels.relayMode}, 'chain')) = 'failover' AND EXISTS (SELECT 1 FROM ${tunnelHops} INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelHops.hostId} WHERE ${relayHopFilter} AND ${hostOnlineSql}))
    OR (LOWER(COALESCE(${tunnels.relayMode}, 'chain')) <> 'failover' AND NOT EXISTS (SELECT 1 FROM ${tunnelHops} INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelHops.hostId} WHERE ${relayHopFilter} AND (${hosts.isOnline} <> ${sqlBool(true)} OR ${hosts.lastHeartbeat} IS NULL OR ${hosts.lastHeartbeat} < ${cutoffSeconds})))
  )`;
  const routeHostsAvailable = sql`((${primaryEntryAvailable} OR (${tunnels.entryGroupId} IS NOT NULL AND ${entryGroupAvailable}))
    AND (${primaryExitAvailable} OR (${tunnels.loadBalanceEnabled} = ${sqlBool(true)} AND LOWER(COALESCE(${tunnels.loadBalanceStrategy}, 'none')) <> 'none' AND ${extraExitAvailable}))
    AND ${relayHostsAvailable})`;
  const availableExpr = sql<number>`CASE WHEN ${tunnels.isEnabled} = ${sqlBool(true)} AND (${freshProbeAvailable} OR (NOT (${freshProbeUnavailable}) AND ${routeHostsAvailable})) THEN 1 ELSE 0 END`;

  const aggregate = db.select({
    totalItems: sql<number>`COUNT(*)`,
    enabledItems: sql<number>`COALESCE(SUM(CASE WHEN ${tunnels.isEnabled} = ${sqlBool(true)} THEN 1 ELSE 0 END), 0)`,
    availableItems: sql<number>`COALESCE(SUM(${availableExpr}), 0)`,
  }).from(tunnels);
  const [totals] = await (condition ? aggregate.where(condition) : aggregate);
  const totalItems = Number(totals?.totalItems || 0);
  let scopeTotalItems = totalItems;
  if (String(input.search || "").trim()) {
    const scopeCond = tunnelListCondition({ ownerUserId: input.ownerUserId, allowedTunnelIds: input.allowedTunnelIds });
    const scopeQuery = db.select({ count: sql<number>`COUNT(*)` }).from(tunnels);
    scopeTotalItems = Number((await (scopeCond ? scopeQuery.where(scopeCond) : scopeQuery))[0]?.count || 0);
  }
  const window = pageWindowForTotal(input, totalItems);
  const list = db.select().from(tunnels);
  const items = await (condition ? list.where(condition) : list).orderBy(...TUNNEL_ORDER).limit(window.pageSize).offset(window.offset);
  return { ...pageResult(items, totalItems, window), scopeTotalItems, enabledItems: Number(totals?.enabledItems || 0), availableItems: Number(totals?.availableItems || 0) };
}

export async function getTunnelListCount(input: Omit<TunnelListQuery, keyof PageRequest>) {
  const db = await getDb();
  if (!db) return 0;
  const condition = tunnelListCondition(input);
  const query = db.select({ total: sql<number>`COUNT(*)` }).from(tunnels);
  return Number((await (condition ? query.where(condition) : query))[0]?.total || 0);
}

export async function getTunnelOptionRows(ownerUserId?: number, allowedTunnelIds?: number[]) {
  const db = await getDb();
  if (!db) return [];
  const condition = tunnelListCondition({ ownerUserId, allowedTunnelIds });
  const list = db.select().from(tunnels);
  return (condition ? list.where(condition) : list).orderBy(...TUNNEL_ORDER);
}

function hostEntryGroupIdsSql(hostId: number) {
  return sql`SELECT ${forwardGroups.id} FROM ${forwardGroups} INNER JOIN ${forwardGroupMembers} ON ${forwardGroupMembers.groupId} = ${forwardGroups.id}
    WHERE ${forwardGroups.groupMode} = 'entry' AND ${forwardGroups.isEnabled} = ${sqlBool(true)}
      AND ${forwardGroupMembers.memberType} = 'host' AND ${forwardGroupMembers.hostId} = ${hostId} AND ${forwardGroupMembers.isEnabled} = ${sqlBool(true)}`;
}

export async function getTunnelsByHost(hostId: number) {
  const db = await getDb();
  if (!db) return [];
  const [direct, hopRows, extraExitRows, entryGroupRows] = await Promise.all([
    db.select({ id: tunnels.id }).from(tunnels).where(sql`${tunnels.entryHostId} = ${hostId} OR ${tunnels.exitHostId} = ${hostId}`),
    db.select({ tunnelId: tunnelHops.tunnelId }).from(tunnelHops).where(eq(tunnelHops.hostId, hostId)),
    db.select({ tunnelId: tunnelExitNodes.tunnelId }).from(tunnelExitNodes).where(eq(tunnelExitNodes.hostId, hostId)),
    db.select({ id: tunnels.id }).from(tunnels).where(sql`${tunnels.entryGroupId} IN (${hostEntryGroupIdsSql(hostId)})`),
  ]);
  const ids = uniquePositiveIds([
    ...(direct as any[]).map((r) => r.id),
    ...(hopRows as any[]).map((r) => r.tunnelId),
    ...(extraExitRows as any[]).map((r) => r.tunnelId),
    ...(entryGroupRows as any[]).map((r) => r.id),
  ]);
  return ids.length > 0 ? db.select().from(tunnels).where(inArray(tunnels.id, ids)).orderBy(...TUNNEL_ORDER) : [];
}

export async function getTunnelById(id: number) {
  const db = await getDb();
  return db ? (await db.select().from(tunnels).where(eq(tunnels.id, id)).limit(1))[0] : undefined;
}

export async function getTunnelsByIds(tunnelIds: number[]) {
  const db = await getDb();
  if (!db) return [];
  const rows: any[] = [];
  for (const chunk of inChunks(uniquePositiveIds(tunnelIds), 400)) {
    rows.push(...await db.select().from(tunnels).where(inArray(tunnels.id, chunk)));
  }
  return rows;
}

export async function backfillTunnelExitGroupReferences() {
  const db = await getDb();
  if (!db) return 0;
  const exitGroups = await db.select({ id: forwardGroups.id }).from(forwardGroups).where(eq(forwardGroups.groupMode, "exit"));
  const groupIds = uniquePositiveIds((exitGroups as any[]).map((g) => g.id));
  if (groupIds.length === 0) return 0;
  const members = await db.select({
    groupId: forwardGroupMembers.groupId, hostId: forwardGroupMembers.hostId, priority: forwardGroupMembers.priority, isEnabled: forwardGroupMembers.isEnabled,
  }).from(forwardGroupMembers).where(inArray(forwardGroupMembers.groupId, groupIds));
  const groupIdsBySignature = new Map<string, number[]>();
  for (const gid of groupIds) {
    const sig = (members as any[])
      .filter((m) => Number(m.groupId) === gid && databaseBool(m.isEnabled, true) && Number(m.hostId || 0) > 0)
      .sort((a, b) => Number(a.priority || 0) - Number(b.priority || 0))
      .map((m) => Number(m.hostId)).join(",");
    if (!sig) continue;
    const list = groupIdsBySignature.get(sig);
    if (list) list.push(gid); else groupIdsBySignature.set(sig, [gid]);
  }
  const legacyTunnels = await db.select({ id: tunnels.id, exitHostId: tunnels.exitHostId }).from(tunnels)
    .where(and(isNull(tunnels.exitGroupId), eq(tunnels.connectionDirection, "forward")));
  let updated = 0;
  for (const tunnel of legacyTunnels as any[]) {
    const exitNodes = await getTunnelExitNodes(Number(tunnel.id));
    const sig = [
      Number(tunnel.exitHostId || 0),
      ...(exitNodes as any[]).filter((n) => databaseBool(n.isEnabled, true) && Number(n.hostId || 0) > 0)
        .sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0)).map((n) => Number(n.hostId)),
    ].filter((id) => id > 0).join(",");
    const matches = groupIdsBySignature.get(sig) || [];
    if (matches.length !== 1) continue;
    await db.update(tunnels).set({ exitGroupId: matches[0], updatedAt: nowDate() } as any).where(eq(tunnels.id, Number(tunnel.id)));
    updated += 1;
  }
  return updated;
}

export async function createTunnel(data: InsertTunnel) {
  if (!await getDb()) throw new Error("Database not available");
  const payload = { ...data } as any;
  if (payload.sortOrder === undefined) payload.sortOrder = await nextTunnelSortOrder(Number(payload.userId || 0));
  const id = await insertAndGetId("tunnels", payload);
  const created = await getTunnelById(id).catch(() => undefined);
  await recordConfigAuditEvent({ resourceType: "tunnel", resourceId: id, hostId: Number((created as any)?.entryHostId || 0), action: "create", after: created });
  return id;
}

export async function updateTunnel(id: number, data: Partial<InsertTunnel>) {
  const db = await getDb();
  if (!db) return;
  const audit = shouldAuditConfigPatch(data as any);
  const before = audit ? await getTunnelById(id).catch(() => undefined) : undefined;
  await db.update(tunnels).set({ ...data, updatedAt: nowDate() }).where(eq(tunnels.id, id));
  if (audit && before) {
    const after = await getTunnelById(id).catch(() => undefined);
    await recordConfigAuditEvent({ resourceType: "tunnel", resourceId: id, hostId: Number((after as any)?.entryHostId || (before as any).entryHostId || 0), action: "update", before, after });
  }
}

async function nextTunnelSortOrder(userId: number) {
  const q = quoteIdentifier;
  const rows = await queryRaw<{ nextSortOrder: number }>(
    `SELECT COALESCE(MAX(${q("sortOrder")}), -1) + 1 AS ${q("nextSortOrder")} FROM ${q("tunnels")}${userId > 0 ? ` WHERE ${q("userId")} = ?` : ""}`,
    userId > 0 ? [userId] : [],
  ).catch(() => []);
  const value = Number(rows[0]?.nextSortOrder || 0);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export async function reorderTunnels(ids: number[], startIndex = 0) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const orderedIds = ids.map((id) => Math.floor(Number(id))).filter((id) => Number.isInteger(id) && id > 0);
  if (orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length) throw new Error("排序数据无效");
  if ((await db.select({ id: tunnels.id }).from(tunnels).where(inArray(tunnels.id, orderedIds))).length !== orderedIds.length) {
    throw new Error("排序中包含不存在的隧道");
  }
  const q = quoteIdentifier;
  const base = Math.max(0, Math.floor(Number(startIndex) || 0));
  await withDatabaseTransaction(async () => {
    for (const [index, id] of orderedIds.entries()) {
      await executeRaw(`UPDATE ${q("tunnels")} SET ${q("sortOrder")} = ? WHERE ${q("id")} = ?`, [base + index, id]);
    }
  });
}

function nextStoredConnectHost(stored: unknown, currentHost: any, previousHost?: any) {
  const value = String(stored || "").trim();
  const prevPrivate = String(previousHost?.tunnelEntryIp || "").trim();
  const prevIpv6 = String(previousHost?.ipv6 || "").trim();
  const prevPublic = String(previousHost?.entryIp || previousHost?.ipv4 || previousHost?.ipv6 || previousHost?.ip || "").trim();
  if (prevPrivate && value === prevPrivate) return String(currentHost?.tunnelEntryIp || "").trim() || null;
  if (prevIpv6 && value === prevIpv6) return String(currentHost?.ipv6 || "").trim() || null;
  if (prevPublic && value === prevPublic) return null;
  return undefined;
}

export async function syncTunnelsForHostAddress(hostId: number, previousHost?: any) {
  const db = await getDb();
  const id = Number(hostId);
  const currentHost = db && Number.isFinite(id) && id > 0 ? await getHostById(id) : null;
  if (!db || !currentHost) return;
  const now = nowDate();
  const privateAddr = String(currentHost?.tunnelEntryIp || "").trim();

  for (const tunnel of (await getTunnelsByHost(id)) as any[]) {
    if (Number(tunnel.exitHostId || 0) !== id) continue;
    const stored = String(tunnel.connectHost || "").trim();
    const migrated = nextStoredConnectHost(stored, currentHost, previousHost);
    const nextConnectHost = migrated !== undefined ? migrated : (String(tunnel.networkType || "public") === "private" && !stored ? (privateAddr || null) : undefined);
    if (nextConnectHost !== undefined && (stored || null) !== nextConnectHost) {
      await db.update(tunnels).set({
        connectHost: nextConnectHost,
        networkType: nextConnectHost && privateAddr && nextConnectHost === privateAddr ? "private" : "public",
        isRunning: false, updatedAt: now,
      } as any).where(eq(tunnels.id, Number(tunnel.id)));
    }
  }
  for (const [table, hostCol, idCol, withUpdatedAt] of [
    [tunnelHops, tunnelHops.hostId, tunnelHops.id, false],
    [tunnelExitNodes, tunnelExitNodes.hostId, tunnelExitNodes.id, true],
  ] as const) {
    for (const row of (await db.select().from(table).where(eq(hostCol, id))) as any[]) {
      const stored = String(row.connectHost || "").trim();
      const next = nextStoredConnectHost(stored, currentHost, previousHost);
      if (next !== undefined && (stored || null) !== next) {
        await db.update(table).set(withUpdatedAt ? { connectHost: next, updatedAt: now } : { connectHost: next }).where(eq(idCol, Number(row.id)));
      }
    }
  }
}

export async function clearTunnelTestSnapshot(id: number, options: { clearHistory?: boolean } = {}) {
  const db = await getDb();
  if (!db) return;
  if (options.clearHistory) await db.delete(tunnelLatencyStats).where(eq(tunnelLatencyStats.tunnelId, id));
  await db.update(tunnels).set({ lastLatencyMs: null, lastTestStatus: null, lastTestMessage: null, lastTestAt: null, updatedAt: nowDate() } as any).where(eq(tunnels.id, id));
}

export async function deleteTunnel(id: number) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return { deletedRuleCount: 0, affectedHostIds: [] as number[] };
    const before = await getTunnelById(id).catch(() => undefined);
    const associatedRules = await db.select({ id: forwardRules.id, userId: forwardRules.userId, hostId: forwardRules.hostId }).from(forwardRules).where(eq(forwardRules.tunnelId, id)) as any[];
    const ruleIdSet = new Set(uniquePositiveIds(associatedRules.map((r) => r.id)));
    const affectedUserIdSet = new Set(uniquePositiveIds(associatedRules.map((r) => r.userId)));
    const affectedHostIdSet = new Set(uniquePositiveIds(associatedRules.map((r) => r.hostId)));
    for (const chunk of inChunks(Array.from(ruleIdSet), 400)) {
      const children = await db.select({ id: forwardRules.id, userId: forwardRules.userId, hostId: forwardRules.hostId }).from(forwardRules).where(inArray(forwardRules.forwardGroupRuleId, chunk)) as any[];
      for (const c of children) {
        for (const [val, set] of [[c.id, ruleIdSet], [c.userId, affectedUserIdSet], [c.hostId, affectedHostIdSet]] as const) {
          const n = Number(val || 0);
          if (Number.isInteger(n) && n > 0) set.add(n);
        }
      }
    }
    const ruleIds = Array.from(ruleIdSet);
    const affectedUserIds = Array.from(affectedUserIdSet);
    for (const chunk of inChunks(ruleIds, 400)) {
      await db.delete(forwardRuleTunnelExits).where(inArray(forwardRuleTunnelExits.ruleId, chunk));
      await executeRaw(`DELETE FROM ${quoteIdentifier("resource_traffic_baselines")} WHERE ${quoteIdentifier("ruleId")} IN (${sqlPlaceholders(chunk.length)})`, chunk);
      await db.update(forwardGroupMembers).set({ ruleId: null, updatedAt: nowDate() } as any).where(inArray(forwardGroupMembers.ruleId, chunk));
      await db.delete(forwardTests).where(inArray(forwardTests.ruleId, chunk));
      await db.delete(tcpingStats).where(inArray(tcpingStats.ruleId, chunk));
      await db.delete(forwardRuleTrafficCounters).where(inArray(forwardRuleTrafficCounters.ruleId, chunk));
      await db.delete(forwardRules).where(inArray(forwardRules.id, chunk));
    }
    const tunnelMembers = await db.select({ id: forwardGroupMembers.id }).from(forwardGroupMembers).where(eq(forwardGroupMembers.tunnelId, id)) as any[];
    for (const chunk of inChunks(uniquePositiveIds(tunnelMembers.map((r) => r.id)), 400)) {
      await db.update(forwardGroups).set({ activeMemberId: null, updatedAt: nowDate() } as any).where(inArray(forwardGroups.activeMemberId, chunk));
    }
    await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.tunnelId, id));
    await db.delete(tunnelExitNodes).where(eq(tunnelExitNodes.tunnelId, id));
    await db.delete(tunnelHops).where(eq(tunnelHops.tunnelId, id));
    await db.delete(tunnelLatencyStats).where(eq(tunnelLatencyStats.tunnelId, id));
    await db.delete(userTunnelPermissions).where(eq(userTunnelPermissions.tunnelId, id));
    await db.delete(forwardGroupMembers).where(eq(forwardGroupMembers.tunnelId, id));
    await db.delete(tunnels).where(eq(tunnels.id, id));
    if (before) {
      await recordConfigAuditEvent({ resourceType: "tunnel", resourceId: id, hostId: Number((before as any).entryHostId || 0), action: "delete", before });
    }
    await afterDatabaseCommit(() => {
      clearLinkAccessScopeCache();
      displayQueries.invalidate();
      if (affectedUserIds.length > 0) dashboardSummaries.clear(affectedUserIds); else dashboardSummaries.clear();
    });
    return { deletedRuleCount: ruleIds.length, affectedHostIds: Array.from(affectedHostIdSet) };
  });
}

export async function resetForwardRulesByTunnel(tunnelId: number) {
  const db = await getDb();
  if (db) await db.update(forwardRules).set({ isRunning: false, updatedAt: nowDate() }).where(and(eq(forwardRules.tunnelId, tunnelId), eq(forwardRules.pendingDelete, false)));
}

const directTunnelEntryRules = () => and(
  inArray(forwardRules.forwardType, ["gost", "realm"]),
  eq(forwardRules.pendingDelete, false),
  eq(forwardRules.isForwardGroupTemplate, false),
  isNull(forwardRules.forwardGroupId),
  isNull(forwardRules.forwardGroupRuleId),
  isNull(forwardRules.forwardGroupMemberId),
  sql`NOT EXISTS (SELECT 1 FROM ${forwardGroupMembers} WHERE ${forwardGroupMembers.ruleId} = ${forwardRules.id})`,
);

const forwardRuleEntryHostCondition = (hostId: number) =>
  sql`(${forwardRules.hostId} = ${hostId} OR ${forwardRules.tunnelId} IN (SELECT ${tunnels.id} FROM ${tunnels} WHERE ${tunnels.entryGroupId} IN (${hostEntryGroupIdsSql(hostId)})))`;

export async function syncTunnelRuleEntryHosts(tunnelId: number, formerHostId?: number) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    const tunnel = await getTunnelById(tunnelId);
    if (!db || !tunnel) return [];
    const entryHostId = Number(tunnel.entryHostId);
    const rules = await db.select().from(forwardRules).where(and(
      directTunnelEntryRules(), eq(forwardRules.tunnelId, tunnelId), ne(forwardRules.hostId, entryHostId),
      formerHostId === undefined ? undefined : eq(forwardRules.hostId, formerHostId),
      sql`NOT EXISTS (SELECT 1 FROM ${forwardGroupMembers} INNER JOIN ${forwardGroups} ON ${forwardGroups.id} = ${forwardGroupMembers.groupId}
        WHERE ${forwardGroups.id} = ${tunnel.entryGroupId ?? 0} AND ${forwardGroups.groupMode} = 'entry' AND ${forwardGroupMembers.memberType} = 'host' AND ${forwardGroupMembers.hostId} = ${forwardRules.hostId})`,
    )).orderBy(asc(forwardRules.id));
    if (!rules.length) return [];
    const entry = await getHostById(entryHostId);
    if (!entry) return [];
    const policy = portPolicyFrom(entry);
    const entryRules: ForwardRule[] = await getForwardRulesForAgent(entryHostId);
    const affectedHosts = new Set<number>();
    for (const rule of rules) {
      const port = Number(rule.sourcePort), enabled = databaseBool(rule.isEnabled), allowed = isPortAllowedByPolicy(port, policy);
      const overlaps = enabled && entryRules.some((c) => Number(c.id) !== Number(rule.id) && !databaseBool(c.pendingDelete) && databaseBool(c.isEnabled) && Number(c.sourcePort) === port);
      const reservation = allowed && !overlaps && enabled
        ? await reserveSpecificHostPort({ hostId: entryHostId, port, protocol: rule.protocol, isUsed: (c) => isPortUsedOnHost(entryHostId, c, Number(rule.id), rule.protocol) })
        : null;
      if (!allowed || (enabled && !reservation)) {
        if (formerHostId !== undefined) continue;
        throw new Error(`无法迁移转发规则 ${rule.name} (#${rule.id})：新入口 ${entry.name} 的端口 ${port} 不可用`);
      }
      if (reservation) await afterDatabaseTransactionSettled(() => reservation.release());
      await updateForwardRule(Number(rule.id), { hostId: entryHostId, isRunning: false });
      affectedHosts.add(Number(rule.hostId));
      affectedHosts.add(entryHostId);
    }
    return Array.from(affectedHosts);
  });
}

export async function repairTunnelRuleEntryHostsForHost(hostId: number) {
  const db = await getDb();
  if (!db) return;
  const rows = await db.selectDistinct({ id: tunnels.id }).from(forwardRules)
    .innerJoin(tunnels, eq(tunnels.id, forwardRules.tunnelId))
    .where(and(directTunnelEntryRules(), eq(forwardRules.hostId, hostId), ne(tunnels.entryHostId, hostId)));
  for (const row of rows) {
    const tunnelId = Number(row.id);
    for (const affectedHostId of await withKeyedTaskLock(`tunnel:${tunnelId}`, () => syncTunnelRuleEntryHosts(tunnelId, hostId))) {
      pushAgentRefresh(affectedHostId, "tunnel-rule-entry-host-repaired", { urgent: true });
    }
  }
}

export async function resetAgentRuntimeStateForHost(hostId: number) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0 || !await getDb()) return;
  const now = Math.floor(Date.now() / 1000);
  const q = quoteIdentifier;
  const tunnelHostWhere = `${q("entryHostId")} = ? OR ${q("exitHostId")} = ?
    OR ${q("id")} IN (SELECT ${q("tunnelId")} FROM ${q("tunnel_hops")} WHERE ${q("hostId")} = ?)
    OR ${q("id")} IN (SELECT ${q("tunnelId")} FROM ${q("tunnel_exit_nodes")} WHERE ${q("hostId")} = ?)
    OR ${q("entryGroupId")} IN (SELECT g.${q("id")} FROM ${q("forward_groups")} g INNER JOIN ${q("forward_group_members")} m ON m.${q("groupId")} = g.${q("id")}
      WHERE g.${q("groupMode")} = ? AND g.${q("isEnabled")} = ? AND m.${q("memberType")} = ? AND m.${q("hostId")} = ? AND m.${q("isEnabled")} = ?)`;
  const params = [id, id, id, id, "entry", boolValue(true), "host", id, boolValue(true)];
  await executeRaw(`UPDATE ${q("tunnels")} SET ${q("isRunning")} = ?, ${q("updatedAt")} = ? WHERE ${q("isRunning")} = ? AND (${tunnelHostWhere})`, [boolValue(false), now, boolValue(true), ...params]);
  await executeRaw(
    `UPDATE ${q("forward_rules")} SET ${q("isRunning")} = ?, ${q("updatedAt")} = ? WHERE ${q("isRunning")} = ? AND (${q("hostId")} = ? OR ${q("tunnelId")} IN (SELECT ${q("id")} FROM ${q("tunnels")} WHERE ${tunnelHostWhere}))`,
    [boolValue(false), now, boolValue(true), id, ...params],
  );
}

export async function disableForwardRulesByTunnel(tunnelId: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(forwardRules).set({ isEnabled: false, isRunning: false, disabledByTunnel: true, updatedAt: nowDate() }).where(and(
    eq(forwardRules.tunnelId, tunnelId), eq(forwardRules.pendingDelete, false),
    or(eq(forwardRules.isEnabled, true), eq(forwardRules.disabledByGroup, true), eq(forwardRules.disabledByTunnel, true)),
  ));
}

async function canRestoreForwardRuleAfterTunnel(db: any, rule: any) {
  if (databaseBool(rule.disabledByUser) || databaseBool(rule.disabledByGroup) || String(rule.protocolBlockReason || "").trim()) return false;
  const groupId = Number(rule.forwardGroupId || 0);
  if (groupId > 0) {
    const g = (await db.select({ isEnabled: forwardGroups.isEnabled, groupMode: forwardGroups.groupMode, entryGroupId: forwardGroups.entryGroupId }).from(forwardGroups).where(eq(forwardGroups.id, groupId)).limit(1))[0] as any;
    if (!g || !databaseBool(g.isEnabled)) return false;
    if (String(g.groupMode || "") === "chain" && Number(g.entryGroupId || 0) > 0) {
      const eg = (await db.select({ isEnabled: forwardGroups.isEnabled, groupMode: forwardGroups.groupMode }).from(forwardGroups).where(eq(forwardGroups.id, Number(g.entryGroupId))).limit(1))[0] as any;
      if (!databaseBool(eg?.isEnabled) || String(eg.groupMode || "") !== "entry") return false;
    }
  }
  const templateId = Number(rule.forwardGroupRuleId || 0);
  if (templateId > 0) {
    const t = (await db.select({
      isEnabled: forwardRules.isEnabled, pendingDelete: forwardRules.pendingDelete,
      disabledByGroup: forwardRules.disabledByGroup, disabledByUser: forwardRules.disabledByUser, protocolBlockReason: forwardRules.protocolBlockReason,
    }).from(forwardRules).where(eq(forwardRules.id, templateId)).limit(1))[0] as any;
    if (!t || databaseBool(t.pendingDelete) || !databaseBool(t.isEnabled) || databaseBool(t.disabledByGroup) || databaseBool(t.disabledByUser) || String(t.protocolBlockReason || "").trim()) return false;
  }
  const memberId = Number(rule.forwardGroupMemberId || 0);
  if (memberId > 0) {
    const m = (await db.select({ isEnabled: forwardGroupMembers.isEnabled }).from(forwardGroupMembers).where(eq(forwardGroupMembers.id, memberId)).limit(1))[0] as any;
    if (!databaseBool(m?.isEnabled)) return false;
  }
  return true;
}

export async function restoreForwardRulesByTunnel(tunnelId: number) {
  const db = await getDb();
  if (!db) return;
  const rules = await db.select().from(forwardRules).where(and(
    eq(forwardRules.tunnelId, tunnelId), eq(forwardRules.pendingDelete, false),
    or(eq(forwardRules.disabledByTunnel, true), and(sql`${forwardRules.forwardGroupRuleId} IS NOT NULL`, eq(forwardRules.isEnabled, false))),
  ));
  for (const rule of rules as any[]) {
    await db.update(forwardRules).set({ isEnabled: await canRestoreForwardRuleAfterTunnel(db, rule), disabledByTunnel: false, isRunning: false, updatedAt: nowDate() })
      .where(eq(forwardRules.id, Number(rule.id)));
  }
}

export async function findAvailableTunnelExitPort(
  exitHostId: number,
  preferredStart?: number | null,
  preferredEnd?: number | null,
  reservedPorts: number[] = [],
  excludeRuleIds: number[] = [],
  protocol: unknown = "both",
  sameTunnelResource?: TunnelListenerExemptionInput,
  excludeTunnelId?: number,
): Promise<number | null> {
  const db = await getDb();
  if (!db) return null;
  const policy = combineHostPortPolicyWithRange((await getHostById(exitHostId)) as any, preferredStart, preferredEnd);
  const used = await queryUsedPortsOnHost(db, {
    hostId: exitHostId,
    excludedRuleIds: uniquePositiveIds(excludeRuleIds),
    dbExcludedTunnelId: 0,
    externalExcludedTunnelId: sameTunnelResource !== undefined ? 0 : Number(excludeTunnelId || 0),
    excludeRuleExitPorts: true,
    listenerExemptions: sameTunnelResource === undefined ? undefined : normalizeTunnelListenerExemptions(sameTunnelResource),
    protocol,
    reservedPorts,
  });
  return pickAvailablePort(policy, used, { start: 20000, end: 65535 }, { sequential: true });
}

export async function reserveLocalTunnelExitPort(hostId: number, current?: any) {
  const protocol = "both";
  const policy = portPolicyFrom((await getHostById(hostId)) as any);
  const currentPort = Number(current?.exitHostId) === hostId ? Number(current.listenPort || 0) : 0;
  if (currentPort > 0 && isPortAllowedByPolicy(currentPort, policy)) {
    const res = await reserveSpecificHostPort({ hostId, port: currentPort, protocol, isUsed: (p) => isPortUsedOnHost(hostId, p, undefined, protocol, Number(current.id)) });
    if (res) return res;
  }
  return reserveAvailableHostPort({
    hostId, protocol,
    findPort: async (processReserved) => {
      const used = await getUsedPortsOnHost(hostId, undefined, protocol);
      for (const p of processReserved) used.add(p);
      return pickAvailablePort(policy, used, { start: 20000, end: 65535 }, { sequential: true });
    },
    isUsed: (p) => isPortUsedOnHost(hostId, p, undefined, protocol),
  });
}

export async function reserveTunnelExitPort(options: {
  hostId: number; preferredStart?: number | null; preferredEnd?: number | null; currentPort?: unknown;
  reservedPorts?: number[]; excludeRuleIds?: number | number[]; allowSameTunnelListener?: boolean;
  sameTunnelResource?: TunnelListenerExemptionInput; excludeTunnelId?: number; protocol?: unknown;
}): Promise<HostPortReservation | null> {
  const hostId = Number(options.hostId || 0);
  const host = Number.isInteger(hostId) && hostId > 0 ? await getHostById(hostId) as any : null;
  if (!host) return null;
  const { preferredStart, preferredEnd } = options;
  const hasRange = Number.isInteger(Number(preferredStart)) && Number.isInteger(Number(preferredEnd))
    && Number(preferredStart) >= 1 && Number(preferredEnd) <= 65535 && Number(preferredStart) <= Number(preferredEnd);
  const policy = combineHostPortPolicyWithRange(host, preferredStart, preferredEnd);
  const protocol = options.protocol ?? "both";
  const currentPort = Number(options.currentPort || 0);
  const reservedPorts = Array.isArray(options.reservedPorts) ? options.reservedPorts : [];
  const sameTunnelListener = options.sameTunnelResource !== undefined
    ? normalizeTunnelListenerExemptions(options.sameTunnelResource)
    : (options.allowSameTunnelListener && Number(options.excludeTunnelId || 0) > 0 && currentPort > 0
      ? [{ tunnelId: Number(options.excludeTunnelId), port: currentPort, kind: "primary" as const }]
      : undefined);
  const explicitlyReserved = new Set(reservedPorts.map(Number).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535));
  const isUsed = (port: number) => isPortUsedOnHost(hostId, port, options.excludeRuleIds, protocol, undefined, true, sameTunnelListener);

  if (currentPort > 0 && !explicitlyReserved.has(currentPort) && isPortAllowedByPolicy(currentPort, policy)) {
    const preserved = await reserveSpecificHostPort({ hostId, port: currentPort, protocol, isUsed });
    if (preserved) return preserved;
  }
  return reserveAvailableHostPort({
    hostId, protocol, isUsed,
    findPort: (processReserved) => findAvailableTunnelExitPort(
      hostId, hasRange ? Number(preferredStart) : undefined, hasRange ? Number(preferredEnd) : undefined,
      [...reservedPorts, ...processReserved], normalizeExcludedRuleIds(options.excludeRuleIds), protocol, sameTunnelListener,
    ),
  });
}

export async function reserveTunnelListenerPort(
  tunnelInput: any,
  options: { hostId?: number; currentPort?: unknown; reservedPorts?: number[]; excludeRuleIds?: number | number[]; protocol?: unknown } = {},
): Promise<HostPortReservation | null> {
  const tunnelId = Number(tunnelInput?.id || 0);
  const hostId = Number(options.hostId || tunnelInput?.exitHostId || 0);
  if (!Number.isInteger(hostId) || hostId <= 0) return null;
  let excludeRuleIds = options.excludeRuleIds;
  if (excludeRuleIds == null && tunnelId > 0) {
    const db = await getDb();
    if (db) {
      const rows = await db.select({
        id: forwardRules.id, isEnabled: forwardRules.isEnabled, pendingDelete: forwardRules.pendingDelete,
        isForwardGroupTemplate: forwardRules.isForwardGroupTemplate, forwardType: forwardRules.forwardType,
      }).from(forwardRules).where(eq(forwardRules.tunnelId, tunnelId));
      const primaryId = Number(filterTunnelGostRules(rows as any[])[0]?.id || 0);
      excludeRuleIds = primaryId > 0 ? [primaryId] : [];
    }
  }
  const host = await getHostById(hostId) as any;
  const listenerPort = Number(options.currentPort ?? tunnelInput?.listenPort ?? 0);
  let sameTunnelResource: TunnelListenerExemptionInput | undefined;
  if (tunnelId > 0 && listenerPort > 0) {
    const resources: TunnelListenerExemption[] = [{ tunnelId, port: listenerPort, kind: "primary", resourceId: tunnelId }];
    const finalHop = (await getTunnelHops(tunnelId)).filter((h: any) => Number(h?.hostId || 0) === hostId).sort((a: any, b: any) => Number(b?.seq || 0) - Number(a?.seq || 0))[0];
    if (finalHop && Number(finalHop.listenPort || 0) === listenerPort && Number(finalHop.id || 0) > 0) {
      resources.push({ tunnelId, port: listenerPort, kind: "hop", resourceId: Number(finalHop.id) });
    }
    sameTunnelResource = resources;
  }
  return reserveTunnelExitPort({
    hostId, preferredStart: host?.portRangeStart, preferredEnd: host?.portRangeEnd,
    currentPort: listenerPort, reservedPorts: options.reservedPorts, excludeRuleIds,
    allowSameTunnelListener: true, sameTunnelResource,
    excludeTunnelId: tunnelId > 0 ? tunnelId : undefined, protocol: options.protocol ?? "both",
  });
}

export async function ensureTunnelListenerPortPolicy(
  tunnelInput: any,
  options: { hostId?: number; currentPort?: unknown; excludeRuleIds?: number | number[]; protocol?: unknown; syncSharedPrimaryRule?: boolean } = {},
): Promise<{ tunnel: any; port: number; changed: boolean; reservation: HostPortReservation } | null> {
  const tunnelId = Number(tunnelInput?.id || 0);
  if (!Number.isInteger(tunnelId) || tunnelId <= 0) return null;
  const currentTunnel = await getTunnelById(tunnelId) || tunnelInput;
  const hostId = Number(options.hostId || currentTunnel?.exitHostId || 0);
  if (!Number.isInteger(hostId) || hostId <= 0) return null;
  const currentPort = Number(options.currentPort ?? currentTunnel?.listenPort ?? 0);
  const reservation = await reserveTunnelListenerPort(currentTunnel, { hostId, currentPort, excludeRuleIds: options.excludeRuleIds, protocol: options.protocol ?? "both" });
  if (!reservation) return null;
  const nextPort = Number(reservation.port);
  const changed = nextPort !== currentPort || Number(currentTunnel?.exitHostId || 0) !== hostId;
  try {
    if (changed) {
      await updateTunnel(tunnelId, { listenPort: nextPort, isRunning: false } as any);
      await syncTunnelListenerPortReferences(tunnelId, nextPort, { syncSharedPrimaryRule: options.syncSharedPrimaryRule ?? usesSharedTunnelPrimaryListener(currentTunnel), hostId });
    }
    tunnelInput.listenPort = nextPort;
    if (Number(tunnelInput.exitHostId || 0) === hostId) tunnelInput.exitHostId = hostId;
    return { tunnel: tunnelInput, port: nextPort, changed, reservation };
  } catch (error) {
    reservation.release();
    throw error;
  }
}

export async function syncTunnelListenerPortReferences(
  tunnelIdValue: number,
  listenPortValue: number,
  options: { syncSharedPrimaryRule?: boolean; hostId?: number } = {},
) {
  const tunnelId = Number(tunnelIdValue || 0), listenPort = Number(listenPortValue || 0);
  const db = Number.isInteger(tunnelId) && tunnelId > 0 && Number.isInteger(listenPort) && listenPort > 0 ? await getDb() : null;
  if (!db) return;
  const finalHop = (await db.select({ id: tunnelHops.id, seq: tunnelHops.seq, hostId: tunnelHops.hostId }).from(tunnelHops).where(eq(tunnelHops.tunnelId, tunnelId)).orderBy(desc(tunnelHops.seq)))[0];
  if (finalHop && (!options.hostId || Number(finalHop.hostId) === Number(options.hostId))) {
    await db.update(tunnelHops).set({ listenPort } as any).where(eq(tunnelHops.id, Number(finalHop.id)));
  }
  if (!options.syncSharedPrimaryRule) return;
  const rules = await db.select({
    id: forwardRules.id, isEnabled: forwardRules.isEnabled, pendingDelete: forwardRules.pendingDelete,
    isForwardGroupTemplate: forwardRules.isForwardGroupTemplate, forwardType: forwardRules.forwardType,
  }).from(forwardRules).where(eq(forwardRules.tunnelId, tunnelId));
  const sharedGost = usesSharedGostTunnelListener(await getTunnelById(tunnelId));
  const eligible = filterTunnelGostRules(rules as any[], sharedGost);
  for (const rule of sharedGost ? eligible : eligible.slice(0, 1)) {
    await db.update(forwardRules).set({ tunnelExitPort: listenPort, isRunning: false, updatedAt: nowDate() } as any).where(eq(forwardRules.id, Number(rule.id)));
  }
}

export async function reconcileTunnelRulePrimaryExitPorts(
  tunnelInput: any,
  options: { hostId?: number; listenPort?: number; reservations?: readonly HostPortReservation[] } = {},
) {
  const tunnelId = Number(tunnelInput?.id || 0);
  if (!Number.isInteger(tunnelId) || tunnelId <= 0) return { processed: 0, changed: 0 };
  const tunnel = await getTunnelById(tunnelId) || tunnelInput;
  if (!tunnel || !tunnelRuleNeedsExitPort(tunnel)) return { processed: 0, changed: 0 };
  const hostId = Number(options.hostId || tunnel?.exitHostId || 0);
  const listenPort = Number(options.listenPort ?? tunnel?.listenPort ?? 0);
  const host = Number.isInteger(hostId) && hostId > 0 ? await getHostById(hostId) as any : null;
  if (!host) return { processed: 0, changed: 0 };
  const rules = filterTunnelGostRules(await getForwardRulesByTunnel(tunnelId) as any[]);
  if (rules.length === 0) return { processed: 0, changed: 0 };
  const db = await getDb();
  if (!db) return { processed: 0, changed: 0 };

  if (usesSharedGostTunnelListener(tunnel)) {
    if (listenPort <= 0) throw new Error("隧道缺少有效的出口中继端口");
    let changed = 0;
    for (const rule of rules) {
      if (Number(rule.tunnelExitPort || 0) === listenPort) continue;
      await db.update(forwardRules).set({ tunnelExitPort: listenPort, isRunning: false, updatedAt: nowDate() } as any).where(eq(forwardRules.id, Number(rule.id)));
      changed += 1;
    }
    return { processed: rules.length, changed };
  }

  const activeRuleIds = uniquePositiveIds(rules.map((r) => r.id));
  const sharedPrimaryId = usesSharedTunnelPrimaryListener(tunnel) ? activeRuleIds[0] || 0 : 0;
  const callerReservations = Array.isArray(options.reservations) ? options.reservations : [];
  const reservedPorts: number[] = [];
  for (const r of callerReservations) {
    const p = Number(r?.port || 0);
    if (Number(r?.hostId) === hostId && Number.isInteger(p) && p >= 1 && p <= 65535 && !reservedPorts.includes(p)) reservedPorts.push(p);
  }
  const heldReservations: HostPortReservation[] = [];
  let changed = 0;
  try {
    for (const rule of rules) {
      const ruleId = Number(rule.id || 0);
      if (!Number.isInteger(ruleId) || ruleId <= 0) continue;
      const isSharedPrimary = sharedPrimaryId > 0 && ruleId === sharedPrimaryId;
      const previousPort = Number(rule.tunnelExitPort || 0);
      const preferredPort = isSharedPrimary ? listenPort : previousPort;
      if (isSharedPrimary && preferredPort <= 0) throw new Error("隧道缺少有效的出口中继端口");
      const callerRes = isSharedPrimary ? callerReservations.find((r) => Number(r?.hostId) === hostId && Number(r?.port) === preferredPort) : undefined;
      let reservation = callerRes ?? await reserveTunnelExitPort({
        hostId, preferredStart: host.portRangeStart, preferredEnd: host.portRangeEnd,
        currentPort: preferredPort, reservedPorts, excludeRuleIds: activeRuleIds,
        ...(isSharedPrimary ? { sameTunnelResource: { tunnelId, port: preferredPort, kind: "primary" as const, resourceId: tunnelId }, allowSameTunnelListener: true } : {}),
        excludeTunnelId: tunnelId, protocol: "both",
      });
      if (!reservation) throw new Error(`出口 Agent ${host.name || hostId} 已无可用隧道端口`);
      if (!callerRes) heldReservations.push(reservation);
      const nextPort = Number(reservation.port);
      if (!reservedPorts.includes(nextPort)) reservedPorts.push(nextPort);
      if (isSharedPrimary && nextPort !== preferredPort) throw new Error(`隧道监听端口 ${preferredPort} 无法复用`);
      if (nextPort === previousPort) continue;
      await db.update(forwardRules).set({ tunnelExitPort: nextPort, isRunning: false, updatedAt: nowDate() } as any).where(eq(forwardRules.id, ruleId));
      changed += 1;
    }
    return { processed: rules.length, changed };
  } finally {
    releaseHostPortReservations(heldReservations);
  }
}

export async function isTunnelListenPortUsed(exitHostId: number, listenPort: number, excludeTunnelId?: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const [rows, extraRows, hopRows, reverseRows] = await Promise.all([
    db.select({ id: tunnels.id }).from(tunnels).where(and(eq(tunnels.exitHostId, exitHostId), sql`(${tunnels.listenPort} = ${listenPort} OR ${tunnels.mimicPort} = ${listenPort})`)),
    db.select({ tunnelId: tunnelExitNodes.tunnelId }).from(tunnelExitNodes).where(and(eq(tunnelExitNodes.hostId, exitHostId), sql`(${tunnelExitNodes.listenPort} = ${listenPort} OR ${tunnelExitNodes.mimicPort} = ${listenPort})`)),
    db.select({ tunnelId: tunnelHops.tunnelId }).from(tunnelHops).where(and(eq(tunnelHops.hostId, exitHostId), sql`(${tunnelHops.listenPort} = ${listenPort} OR ${tunnelHops.mimicPort} = ${listenPort})`)),
    db.select({ id: tunnels.id }).from(tunnels).where(and(eq(tunnels.entryHostId, exitHostId), eq(tunnels.reverseListenPort, listenPort), eq(tunnels.connectionDirection, "reverse"))),
  ]);
  if ([...rows, ...reverseRows].some((r: any) => Number(r.id) !== Number(excludeTunnelId))
    || [...extraRows, ...hopRows].some((r: any) => r.tunnelId !== excludeTunnelId)) return true;
  return isPortExternallyBlockedOnHost(db, { hostId: exitHostId, port: listenPort, excludedRuleIds: [], excludedTunnelId: Number(excludeTunnelId || 0), excludeRuleExitPorts: true, protocol: "both" });
}

export async function updateTunnelRunningStatus(id: number, isRunning: boolean) {
  const db = await getDb();
  if (db) await db.update(tunnels).set({ isRunning, updatedAt: nowDate() }).where(eq(tunnels.id, id));
}

export async function updateTunnelTestResult(id: number, data: { status: string; latencyMs?: number | null; message?: string | null }) {
  const db = await getDb();
  if (!db) return;
  const now = nowDate();
  await db.update(tunnels).set({
    lastTestStatus: data.status, lastTestMessage: data.message ?? null, lastTestAt: now, updatedAt: now,
    ...(data.status !== "pending" && data.status !== "running" ? { lastLatencyMs: data.latencyMs ?? null } : {}),
  } as any).where(eq(tunnels.id, id));
}

type HostPortExclusionOptions = {
  hostId: number; excludedRuleIds: number[]; excludedTunnelId: number;
  excludeRuleExitPorts: boolean; listenerExemptions?: TunnelListenerExemption[]; protocol?: unknown;
};

const hasHostPortExclusions = (o: Pick<HostPortExclusionOptions, "excludedRuleIds" | "excludedTunnelId" | "listenerExemptions">) =>
  o.excludedRuleIds.length > 0 || (o.listenerExemptions !== undefined ? o.listenerExemptions.length > 0 : o.excludedTunnelId > 0);

async function collectSelfOwnedPortsOnHost(db: any, options: HostPortExclusionOptions & { candidatePort?: number }) {
  const tcp = new Set<number>(), udp = new Set<number>();
  const addBoth = (v: unknown) => { addValidPort(tcp, v); addValidPort(udp, v); };
  if (!hasHostPortExclusions(options)) return { tcp, udp };
  const { hostId, excludedRuleIds, excludedTunnelId, excludeRuleExitPorts, listenerExemptions, candidatePort } = options;

  if (excludedRuleIds.length > 0) {
    const ruleMatchCond = or(inArray(forwardRules.id, excludedRuleIds), inArray(forwardRules.forwardGroupRuleId, excludedRuleIds));
    const ownRules = await db.select({ port: forwardRules.sourcePort, protocol: forwardRules.protocol }).from(forwardRules).where(and(
      forwardRuleEntryHostCondition(hostId), ...activeRuleBaseConds(), ruleMatchCond,
      candidatePort !== undefined ? eq(forwardRules.sourcePort, candidatePort) : undefined,
    ));
    for (const row of ownRules as any[]) {
      if (isForwardRuleProtocolTcpEnabled(row.protocol, "both")) addValidPort(tcp, row.port);
      if (isForwardRuleProtocolUdpEnabled(row.protocol, "both")) addValidPort(udp, row.port);
    }
    if (excludeRuleExitPorts) {
      const [ownPrimaryExits, ownMappedExits] = await Promise.all([
        db.select({ port: forwardRules.tunnelExitPort }).from(forwardRules).innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
          .where(and(eq(tunnels.exitHostId, hostId), eq(tunnels.isEnabled, true), ...activeTunnelExitBaseConds(), ruleMatchCond, candidatePort !== undefined ? eq(forwardRules.tunnelExitPort, candidatePort) : undefined)),
        db.select({ port: forwardRuleTunnelExits.tunnelExitPort }).from(forwardRuleTunnelExits)
          .innerJoin(forwardRules, eq(forwardRuleTunnelExits.ruleId, forwardRules.id)).innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
          .where(and(eq(forwardRuleTunnelExits.exitHostId, hostId), eq(tunnels.isEnabled, true), ...activeTunnelExitBaseConds(), ruleMatchCond, candidatePort !== undefined ? eq(forwardRuleTunnelExits.tunnelExitPort, candidatePort) : undefined)),
      ]);
      for (const row of [...ownPrimaryExits, ...ownMappedExits] as any[]) addBoth(row.port);
    }
  }

  if (listenerExemptions !== undefined) {
    const tids = uniquePositiveIds(listenerExemptions.map((i) => i.tunnelId));
    if (tids.length > 0) {
      const [ownTunnels, ownExtras, ownHops] = await Promise.all([
        db.select({ id: tunnels.id, listenPort: tunnels.listenPort }).from(tunnels).where(and(eq(tunnels.exitHostId, hostId), eq(tunnels.isEnabled, true), inArray(tunnels.id, tids))),
        db.select({ id: tunnelExitNodes.id, tunnelId: tunnelExitNodes.tunnelId, listenPort: tunnelExitNodes.listenPort }).from(tunnelExitNodes)
          .innerJoin(tunnels, eq(tunnelExitNodes.tunnelId, tunnels.id)).where(and(eq(tunnelExitNodes.hostId, hostId), eq(tunnelExitNodes.isEnabled, true), eq(tunnels.isEnabled, true), inArray(tunnelExitNodes.tunnelId, tids))),
        db.select({ id: tunnelHops.id, tunnelId: tunnelHops.tunnelId, listenPort: tunnelHops.listenPort }).from(tunnelHops)
          .innerJoin(tunnels, eq(tunnelHops.tunnelId, tunnels.id)).where(and(eq(tunnelHops.hostId, hostId), eq(tunnels.isEnabled, true), inArray(tunnelHops.tunnelId, tids))),
      ]);
      for (const r of ownTunnels as any[]) if (matchesListenerExemption(listenerExemptions, "primary", r.id, r.id, r.listenPort)) addBoth(r.listenPort);
      for (const r of ownExtras as any[]) if (matchesListenerExemption(listenerExemptions, "extra", r.tunnelId, r.id, r.listenPort)) addBoth(r.listenPort);
      for (const r of ownHops as any[]) if (matchesListenerExemption(listenerExemptions, "hop", r.tunnelId, r.id, r.listenPort)) addBoth(r.listenPort);
    }
  } else if (excludedTunnelId > 0) {
    const [ownTunnels, ownExtras, ownHops, ownReverse] = await Promise.all([
      db.select({ listenPort: tunnels.listenPort, mimicPort: tunnels.mimicPort }).from(tunnels).where(and(eq(tunnels.exitHostId, hostId), eq(tunnels.isEnabled, true), eq(tunnels.id, excludedTunnelId))),
      db.select({ listenPort: tunnelExitNodes.listenPort, mimicPort: tunnelExitNodes.mimicPort }).from(tunnelExitNodes)
        .innerJoin(tunnels, eq(tunnelExitNodes.tunnelId, tunnels.id)).where(and(eq(tunnelExitNodes.hostId, hostId), eq(tunnelExitNodes.isEnabled, true), eq(tunnels.isEnabled, true), eq(tunnelExitNodes.tunnelId, excludedTunnelId))),
      db.select({ listenPort: tunnelHops.listenPort, mimicPort: tunnelHops.mimicPort }).from(tunnelHops)
        .innerJoin(tunnels, eq(tunnelHops.tunnelId, tunnels.id)).where(and(eq(tunnelHops.hostId, hostId), eq(tunnels.isEnabled, true), eq(tunnelHops.tunnelId, excludedTunnelId))),
      db.select({ port: tunnels.reverseListenPort }).from(tunnels).where(and(eq(tunnels.entryHostId, hostId), eq(tunnels.isEnabled, true), eq(tunnels.id, excludedTunnelId), eq(tunnels.connectionDirection, "reverse"))),
    ]);
    for (const r of [...ownTunnels, ...ownExtras, ...ownHops] as any[]) { addBoth(r.listenPort); addBoth(r.mimicPort); }
    for (const r of ownReverse as any[]) addBoth(r.port);
  }
  return { tcp, udp };
}

async function appendExternallyOccupiedPortsOnHost(db: any, targetSet: Set<number>, options: HostPortExclusionOptions) {
  const proto = normalizeForwardRuleProtocol(options.protocol, "both");
  const extTcp = proto !== "udp" ? getHostExternallyOccupiedPorts(options.hostId, "tcp") : new Set<number>();
  const extUdp = proto !== "tcp" ? getHostExternallyOccupiedPorts(options.hostId, "udp") : new Set<number>();
  if (extTcp.size === 0 && extUdp.size === 0) return;
  const selfOwned = hasHostPortExclusions(options) ? await collectSelfOwnedPortsOnHost(db, options) : null;
  for (const p of extTcp) if (!selfOwned?.tcp.has(p)) targetSet.add(p);
  for (const p of extUdp) if (!selfOwned?.udp.has(p)) targetSet.add(p);
}

async function isPortExternallyBlockedOnHost(db: any, options: HostPortExclusionOptions & { port: number }): Promise<boolean> {
  if (!isHostPortExternallyOccupied(options.hostId, options.port, options.protocol)) return false;
  if (!hasHostPortExclusions(options)) return true;
  const selfOwned = await collectSelfOwnedPortsOnHost(db, { ...options, candidatePort: options.port });
  const proto = normalizeForwardRuleProtocol(options.protocol, "both");
  return (proto !== "udp" && isHostPortExternallyOccupied(options.hostId, options.port, "tcp") && !selfOwned.tcp.has(options.port))
    || (proto !== "tcp" && isHostPortExternallyOccupied(options.hostId, options.port, "udp") && !selfOwned.udp.has(options.port));
}

async function queryUsedPortsOnHost(db: any, options: {
  hostId: number; excludedRuleIds: number[]; dbExcludedTunnelId: number; externalExcludedTunnelId: number;
  excludeRuleExitPorts: boolean; listenerExemptions?: TunnelListenerExemption[]; protocol?: unknown; reservedPorts?: number[];
}): Promise<Set<number>> {
  const { hostId, excludedRuleIds, dbExcludedTunnelId, excludeRuleExitPorts } = options;
  const excludeRulesCond = notInIds(forwardRules.id, excludedRuleIds);
  const excludeMappingsCond = notInIds(forwardRuleTunnelExits.ruleId, excludedRuleIds);
  const [usedRules, usedPrimaryExits, usedMappedExits, usedTunnels, usedExtras, usedHops, usedReverse] = await Promise.all([
    db.select({ port: forwardRules.sourcePort }).from(forwardRules).where(and(forwardRuleEntryHostCondition(hostId), ...activeRuleBaseConds(), excludeRulesCond)),
    db.select({ port: forwardRules.tunnelExitPort }).from(forwardRules).innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
      .where(and(eq(tunnels.exitHostId, hostId), ...activeTunnelExitBaseConds(), excludeRuleExitPorts ? excludeRulesCond : undefined)),
    db.select({ port: forwardRuleTunnelExits.tunnelExitPort }).from(forwardRuleTunnelExits)
      .innerJoin(forwardRules, eq(forwardRuleTunnelExits.ruleId, forwardRules.id)).innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
      .where(and(eq(forwardRuleTunnelExits.exitHostId, hostId), ...activeTunnelExitBaseConds(), excludeRuleExitPorts ? excludeMappingsCond : undefined)),
    db.select({ id: tunnels.id, listenPort: tunnels.listenPort, mimicPort: tunnels.mimicPort }).from(tunnels).where(eq(tunnels.exitHostId, hostId)),
    db.select({ tunnelId: tunnelExitNodes.tunnelId, listenPort: tunnelExitNodes.listenPort, mimicPort: tunnelExitNodes.mimicPort }).from(tunnelExitNodes).where(eq(tunnelExitNodes.hostId, hostId)),
    db.select({ tunnelId: tunnelHops.tunnelId, listenPort: tunnelHops.listenPort, mimicPort: tunnelHops.mimicPort }).from(tunnelHops).where(eq(tunnelHops.hostId, hostId)),
    db.select({ id: tunnels.id, port: tunnels.reverseListenPort }).from(tunnels).where(and(eq(tunnels.entryHostId, hostId), eq(tunnels.connectionDirection, "reverse"))),
  ]);
  const used = new Set<number>();
  for (const p of options.reservedPorts || []) addValidPort(used, p);
  for (const r of [...usedRules, ...usedPrimaryExits, ...usedMappedExits] as any[]) addValidPort(used, r.port);
  for (const r of usedReverse as any[]) if (dbExcludedTunnelId <= 0 || Number(r.id) !== dbExcludedTunnelId) addValidPort(used, r.port);
  for (const [rows, idKey] of [[usedTunnels, "id"], [usedExtras, "tunnelId"], [usedHops, "tunnelId"]] as const) {
    for (const r of rows as any[]) {
      if (dbExcludedTunnelId > 0 && Number(r[idKey]) === dbExcludedTunnelId) continue;
      addValidPort(used, r.listenPort);
      addValidPort(used, r.mimicPort);
    }
  }
  await appendExternallyOccupiedPortsOnHost(db, used, {
    hostId, excludedRuleIds, excludedTunnelId: options.externalExcludedTunnelId,
    excludeRuleExitPorts, listenerExemptions: options.listenerExemptions, protocol: options.protocol,
  });
  return used;
}

export async function getUsedPortsOnHost(hostId: number, excludeRuleId?: number | number[], protocol?: unknown, excludeTunnelId?: number, excludeRuleExitPorts = true): Promise<Set<number>> {
  const db = await getDb();
  if (!db) return new Set();
  const tid = Number(excludeTunnelId || 0);
  return queryUsedPortsOnHost(db, { hostId, excludedRuleIds: normalizeExcludedRuleIds(excludeRuleId), dbExcludedTunnelId: tid, externalExcludedTunnelId: tid, excludeRuleExitPorts, protocol });
}

export async function isPortUsedOnHost(
  hostId: number,
  sourcePort: number,
  excludeRuleId?: number | number[],
  protocol?: unknown,
  excludeTunnelId?: number,
  excludeRuleExitPorts = true,
  allowTunnelListener?: TunnelListenerExemptionInput,
): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const excludedIds = normalizeExcludedRuleIds(excludeRuleId);
  const excludedTunnelId = Number(excludeTunnelId || 0);
  const listenerExemptions = allowTunnelListener === undefined ? undefined : normalizeTunnelListenerExemptions(allowTunnelListener);
  const excludeRulesCond = notInIds(forwardRules.id, excludedIds);
  const excludeMappingsCond = notInIds(forwardRuleTunnelExits.ruleId, excludedIds);
  const rowBlocksPort = (kind: TunnelListenerResourceKind, row: any, tid: unknown) =>
    listenerExemptions !== undefined
      ? !matchesListenerExemption(listenerExemptions, kind, tid, row.id, row.listenPort, sourcePort)
      : !(excludedTunnelId > 0 && Number(tid) === excludedTunnelId);

  const [r, reverseListeners, primaryExitRows, exitRows, tunnelRows, extraRows, hopRows] = await Promise.all([
    db.select({ count: sqlCountAll() }).from(forwardRules).where(and(forwardRuleEntryHostCondition(hostId), eq(forwardRules.sourcePort, sourcePort), ...activeRuleBaseConds(), excludeRulesCond)),
    db.select({ id: tunnels.id }).from(tunnels).where(and(eq(tunnels.entryHostId, hostId), eq(tunnels.reverseListenPort, sourcePort), eq(tunnels.connectionDirection, "reverse"))),
    db.select({ count: sqlCountAll() }).from(forwardRules).innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
      .where(and(eq(tunnels.exitHostId, hostId), eq(forwardRules.tunnelExitPort, sourcePort), ...activeTunnelExitBaseConds(), excludeRuleExitPorts ? excludeRulesCond : undefined)),
    db.select({ count: sqlCountAll() }).from(forwardRuleTunnelExits)
      .innerJoin(forwardRules, eq(forwardRuleTunnelExits.ruleId, forwardRules.id)).innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
      .where(and(eq(forwardRuleTunnelExits.exitHostId, hostId), eq(forwardRuleTunnelExits.tunnelExitPort, sourcePort), ...activeTunnelExitBaseConds(), excludeRuleExitPorts ? excludeMappingsCond : undefined)),
    db.select({ id: tunnels.id, listenPort: tunnels.listenPort, mimicPort: tunnels.mimicPort }).from(tunnels)
      .where(and(eq(tunnels.exitHostId, hostId), sql`(${tunnels.listenPort} = ${sourcePort} OR ${tunnels.mimicPort} = ${sourcePort})`)),
    db.select({ id: tunnelExitNodes.id, tunnelId: tunnelExitNodes.tunnelId, listenPort: tunnelExitNodes.listenPort, mimicPort: tunnelExitNodes.mimicPort }).from(tunnelExitNodes)
      .where(and(eq(tunnelExitNodes.hostId, hostId), sql`(${tunnelExitNodes.listenPort} = ${sourcePort} OR ${tunnelExitNodes.mimicPort} = ${sourcePort})`)),
    db.select({ id: tunnelHops.id, tunnelId: tunnelHops.tunnelId, listenPort: tunnelHops.listenPort, mimicPort: tunnelHops.mimicPort }).from(tunnelHops)
      .where(and(eq(tunnelHops.hostId, hostId), sql`(${tunnelHops.listenPort} = ${sourcePort} OR ${tunnelHops.mimicPort} = ${sourcePort})`)),
  ]);
  if ((Number(r[0]?.count) || 0) > 0 || (Number(primaryExitRows[0]?.count) || 0) > 0 || (Number(exitRows[0]?.count) || 0) > 0
    || (reverseListeners as any[]).some((row) => Number(row.id) !== excludedTunnelId)
    || (tunnelRows as any[]).some((row) => rowBlocksPort("primary", row, row.id))
    || (extraRows as any[]).some((row) => rowBlocksPort("extra", row, row.tunnelId))
    || (hopRows as any[]).some((row) => rowBlocksPort("hop", row, row.tunnelId))) return true;

  return isPortExternallyBlockedOnHost(db, { hostId, port: sourcePort, excludedRuleIds: excludedIds, excludedTunnelId, excludeRuleExitPorts, listenerExemptions, protocol });
}

export async function findAvailablePort(
  hostId: number,
  rangeStart?: number | null,
  rangeEnd?: number | null,
  protocol?: unknown,
  reservedPorts: number[] = [],
  excludeRuleIds: number | number[] = [],
  allowedRanges: Array<{ start: number; end: number }> = [],
  options?: { sequential?: boolean; excludePorts?: Iterable<number> },
): Promise<number | null> {
  const db = await getDb();
  if (!db) return null;
  let policy = combineHostPortPolicyWithRange((await getHostById(hostId)) as any, rangeStart, rangeEnd);
  if (allowedRanges.length > 0) policy = combinePortPolicies(policy, portPolicyFrom({ portRanges: allowedRanges }));
  const usedPorts = await getUsedPortsOnHost(hostId, excludeRuleIds, protocol, undefined, false);
  for (const p of reservedPorts) addValidPort(usedPorts, p);
  const sequential = options?.sequential ?? true;
  const disabledRuleRows = await db.select({ port: forwardRules.sourcePort }).from(forwardRules).where(and(
    forwardRuleEntryHostCondition(hostId), eq(forwardRules.isEnabled, false), eq(forwardRules.pendingDelete, false),
    notInIds(forwardRules.id, normalizeExcludedRuleIds(excludeRuleIds)),
  ));
  const preferredExcluded = new Set<number>();
  for (const r of disabledRuleRows as any[]) addValidPort(preferredExcluded, r.port);
  for (const p of options?.excludePorts || []) addValidPort(preferredExcluded, p);
  if (preferredExcluded.size > 0) {
    const picked = pickAvailablePort(policy, new Set([...usedPorts, ...preferredExcluded]), { start: 10000, end: 65535 }, { sequential });
    if (picked !== null) return picked;
  }
  return pickAvailablePort(policy, usedPorts, { start: 10000, end: 65535 }, { sequential });
}

export {
  getTunnelHops,
  getTunnelHopsByTunnelIds,
  getTunnelExitNodes,
  getTunnelExitNodesByTunnelIds,
  replaceTunnelExitNodes,
  syncTunnelExitGroupEndpoints,
  clearTunnelExitNodes,
  getTunnelExitEndpoints,
  getForwardRuleTunnelExits,
  getForwardRuleTunnelExitsByRuleIds,
  clearForwardRuleTunnelExits,
  clearForwardRuleTunnelExitsByTunnel,
  replaceForwardRuleTunnelExits,
  reconcileForwardRuleTunnelExits,
  reconcileTunnelRuleExitMappings,
  createTunnelHops,
  deleteTunnelHops,
  getTunnelsByHopHost,
} from "./tunnelTopologyRepository";
