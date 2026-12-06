import { and, asc, desc, eq, inArray, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import {
  agentInstallations,
  agentTrafficReports,
  forwardGroupMembers,
  forwardRuleTrafficCounters,
  forwardRuleTunnelExits,
  forwardRules,
  forwardTests,
  hostMetrics,
  hosts,
  hostTrafficCounters,
  InsertHost,
  operationsSourceStatus,
  probeCounterSnapshots,
  tcpingStats,
  trafficStats,
  trafficStatBuckets,
  tunnelExitNodes,
  tunnelHops,
  tunnels,
  userHostPermissions,
  users,
} from "../../drizzle/schema";
import {
  afterDatabaseCommit,
  executeRaw,
  getDb,
  insertAndGetId,
  nowDate,
  queryRaw,
  rawAffectedRows,
  refreshDatabasePoolSettings,
  withDatabaseTransaction,
} from "../dbRuntime";
import { boolValue, inList, quoteIdentifier, sqlCountAll } from "../dbCompat";
import { repairPortForwardRuleHostReferences } from "../portForwardRuleHosts";
import { sqlBool } from "./repositoryUtils";
import { repairForwardGroupRuleIntegrity } from "../forwardGroupRuleIntegrity";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { recordConfigAuditEvent, shouldAuditConfigPatch } from "../configAudit";
import { HOST_ONLINE_TTL_MS } from "../hostHeartbeatPolicy";
import { invalidateAgentAuthTokenCandidates } from "./tokenRepository";
import { getSetting, setSetting } from "./settingsRepository";
import {
  getConfirmedOfflineHostIds,
  isPresenceCapableHostConfirmedOffline,
  removePresenceCapableHost,
} from "../agentFastLiveness";
import { clearHostOccupiedPorts } from "../hostOccupiedPorts";
import { dashboardSummaries } from "../backgroundSummaryCache";
import { clearLinkAccessScopeCache } from "../linkAccessView";

// ==================== Host Queries ====================

export { HOST_ONLINE_TTL_MS };

export async function getHostManagementCounts() {
  const q = quoteIdentifier;
  const rows = await queryRaw<Record<string, unknown>>(`SELECT (SELECT COUNT(*) FROM ${q("hosts")}) AS ${q("hosts")}`);
  const row = rows[0];
  return {
    hosts: Math.max(0, Number(row?.hosts) || 0),
  };
}

export function isFreshHostHeartbeat(lastHeartbeat: unknown) {
  if (!lastHeartbeat) return false;
  const time = new Date(lastHeartbeat as any).getTime();
  return Number.isFinite(time) && Date.now() - time <= HOST_ONLINE_TTL_MS;
}

function withComputedOnline<T extends { id?: unknown; isOnline?: boolean; lastHeartbeat?: unknown }>(host: T): T {
  return {
    ...host,
    isOnline: !!host.isOnline
      && isFreshHostHeartbeat(host.lastHeartbeat)
      && !isPresenceCapableHostConfirmedOffline(host.id),
  };
}

export async function getHosts(userId?: number, allowedHostIds: number[] = []) {
  const db = await getDb();
  if (!db) return [];
  if (userId) {
    const ids = normalizeIds(allowedHostIds);
    const rows = await db.select().from(hosts).where(or(
      eq(hosts.userId, userId),
      ...(ids.length ? [inArray(hosts.id, ids)] : []),
    )).orderBy(asc(hosts.sortOrder), desc(hosts.createdAt), desc(hosts.id));
    return rows.map(withComputedOnline);
  }
  const rows = await db.select().from(hosts).orderBy(asc(hosts.sortOrder), desc(hosts.createdAt), desc(hosts.id));
  return rows.map(withComputedOnline);
}

export type HostListQuery = PageRequest & {
  ownerUserId?: number;
  allowedHostIds?: number[];
  sortUserId?: number;
  search?: string;
  category?: "offline";
  preferredHostIds?: number[];
};

const USER_HOST_DISPLAY_ORDER_PREFIX = "ui.hostOrder.user.";

function userHostDisplayOrderKey(userId: number) {
  return `${USER_HOST_DISPLAY_ORDER_PREFIX}${Math.max(0, Math.floor(Number(userId) || 0))}.v1`;
}

export function parseUserHostDisplayOrder(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return [] as number[];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [] as number[];
    return normalizeIds(parsed);
  } catch {
    return [] as number[];
  }
}

async function getUserHostDisplayOrder(userId: number | undefined) {
  const normalizedUserId = Math.max(0, Math.floor(Number(userId) || 0));
  if (!normalizedUserId) return [] as number[];
  return parseUserHostDisplayOrder(await getSetting(userHostDisplayOrderKey(normalizedUserId)));
}

function compareHostDefaultOrder(a: any, b: any) {
  const sortA = Math.max(0, Math.floor(Number(a?.sortOrder) || 0));
  const sortB = Math.max(0, Math.floor(Number(b?.sortOrder) || 0));
  if (sortA !== sortB) return sortA - sortB;
  const createdAtA = new Date(a?.createdAt || 0).getTime();
  const createdAtB = new Date(b?.createdAt || 0).getTime();
  if (Number.isFinite(createdAtA) && Number.isFinite(createdAtB) && createdAtA !== createdAtB) return createdAtB - createdAtA;
  return Number(b?.id || 0) - Number(a?.id || 0);
}

export function orderHostsForUser<T extends { id?: unknown; sortOrder?: unknown; createdAt?: unknown }>(hostRows: T[], preferredHostIds: number[]) {
  const rank = new Map(normalizeIds(preferredHostIds).map((hostId, index) => [hostId, index]));
  return [...hostRows].sort((a, b) => {
    const rankA = rank.get(Number(a?.id));
    const rankB = rank.get(Number(b?.id));
    if (rankA !== undefined || rankB !== undefined) {
      if (rankA === undefined) return 1;
      if (rankB === undefined) return -1;
      if (rankA !== rankB) return rankA - rankB;
    }
    return compareHostDefaultOrder(a, b);
  });
}

function reorderHostWindow(currentIds: number[], orderedIds: number[], startIndex: number) {
  const requested = new Set(orderedIds);
  const remaining = currentIds.filter((hostId) => !requested.has(hostId));
  const insertionIndex = Math.min(remaining.length, Math.max(0, Math.floor(Number(startIndex) || 0)));
  return [
    ...remaining.slice(0, insertionIndex),
    ...orderedIds,
    ...remaining.slice(insertionIndex),
  ];
}

function preferredHostOrderExpression(preferredHostIds: number[]) {
  const ids = normalizeIds(preferredHostIds);
  if (ids.length === 0) return null;
  const cases = ids.map((hostId, index) => sql`WHEN ${hostId} THEN ${index}`);
  return sql<number>`CASE ${hosts.id} ${sql.join(cases, sql` `)} ELSE ${ids.length} END`;
}

function normalizeIds(values: unknown[] | undefined) {
  return Array.from(new Set((values || [])
    .map((value) => Math.floor(Number(value)))
    .filter((value) => Number.isInteger(value) && value > 0)));
}

function escapeLikeToken(value: string) {
  return value.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_");
}

function hostOnlineExpression() {
  const cutoffSeconds = Math.ceil((Date.now() - HOST_ONLINE_TTL_MS) / 1000);
  const offlineIds = getConfirmedOfflineHostIds();
  const presenceCondition = offlineIds.length ? sql`AND ${notInArray(hosts.id, offlineIds)}` : sql.empty();
  return sql<number>`CASE
    WHEN ${hosts.isOnline} = ${sqlBool(true)}
      AND ${hosts.lastHeartbeat} >= ${cutoffSeconds}
      ${presenceCondition}
    THEN 1 ELSE 0 END`;
}

function hostListCondition(input: Omit<HostListQuery, keyof PageRequest>, onlineExpression?: SQLWrapper) {
  const conditions: any[] = [];
  if (Number(input.ownerUserId || 0) > 0) {
    const allowedIds = normalizeIds(input.allowedHostIds);
    conditions.push(allowedIds.length > 0
      ? or(eq(hosts.userId, Number(input.ownerUserId)), inArray(hosts.id, allowedIds))
      : eq(hosts.userId, Number(input.ownerUserId)));
  }
  if (input.category === "offline") conditions.push(sql`${onlineExpression ?? hostOnlineExpression()} = 0`);
  const tokens = String(input.search || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const pattern = `%${escapeLikeToken(token)}%`;
    const textConditions = [
      hosts.name,
      hosts.ip,
      hosts.ipv4,
      hosts.ipv6,
      hosts.entryIp,
      hosts.tunnelEntryIp,
      hosts.osInfo,
      hosts.cpuInfo,
      hosts.agentVersion,
      hosts.hostType,
    ].map((column) => sql`LOWER(COALESCE(${column}, '')) LIKE ${pattern} ESCAPE '!'`);
    const numericId = /^\d+$/.test(token) ? Number(token) : 0;
    const validInt32Id = Number.isSafeInteger(numericId) && numericId > 0 && numericId <= 2_147_483_647;
    conditions.push(or(
      ...textConditions,
      ...(validInt32Id ? [eq(hosts.id, numericId)] : []),
    ));
  }
  return conditions.length > 0 ? and(...conditions) : undefined;
}

function hostListOrder(input: Omit<HostListQuery, keyof PageRequest>) {
  const preferredOrder = preferredHostOrderExpression(input.preferredHostIds || []);
  if (preferredOrder) {
    return [asc(preferredOrder), asc(hosts.sortOrder), desc(hosts.createdAt), desc(hosts.id)];
  }
  return [asc(hosts.sortOrder), desc(hosts.createdAt), desc(hosts.id)];
}

export async function getHostsPage(input: HostListQuery) {
  const db = await getDb();
  if (!db) return { ...pageResult([], 0, input), scopeTotalItems: 0, onlineItems: 0, versionCounts: [], categoryCounts: { offline: 0 } };
  const preferredHostIds = await getUserHostDisplayOrder(input.sortUserId);
  const orderedInput = { ...input, preferredHostIds };
  const onlineExpression = hostOnlineExpression();
  const condition = hostListCondition(input, onlineExpression);
  const scopeCondition = hostListCondition({ ownerUserId: input.ownerUserId, allowedHostIds: input.allowedHostIds });
  const scopeQuery = db
    .select({
      totalItems: sql<number>`COUNT(*)`,
      onlineItems: sql<number>`COALESCE(SUM(${onlineExpression}), 0)`,
    })
    .from(hosts);
  const [scopeTotals] = scopeCondition ? await scopeQuery.where(scopeCondition) : await scopeQuery;
  let totals = scopeTotals;
  if (input.search?.trim() || input.category) {
    [totals] = await db.select({
      totalItems: sql<number>`COUNT(*)`,
      onlineItems: sql<number>`COALESCE(SUM(${onlineExpression}), 0)`,
    }).from(hosts).where(condition);
  }
  const totalItems = Number(totals?.totalItems || 0);
  const onlineItems = Number(totals?.onlineItems || 0);
  const scopeTotalItems = Number(scopeTotals?.totalItems || 0);
  const window = pageWindowForTotal(input, totalItems);
  const listQuery = db.select().from(hosts);
  const pageRows = condition
    ? await listQuery.where(condition).orderBy(...hostListOrder(orderedInput)).limit(window.pageSize).offset(window.offset)
    : await listQuery.orderBy(...hostListOrder(orderedInput)).limit(window.pageSize).offset(window.offset);
  const versionQuery = db
    .select({
      agentVersion: hosts.agentVersion,
      count: sql<number>`COUNT(*)`,
      onlineCount: sql<number>`COALESCE(SUM(${onlineExpression}), 0)`,
    })
    .from(hosts);
  const versionRows = condition
    ? await versionQuery.where(condition).groupBy(hosts.agentVersion)
    : await versionQuery.groupBy(hosts.agentVersion);
  const versionCounts = versionRows.flatMap((row: any) => {
    const count = Math.max(0, Number(row.count || 0));
    const onlineCount = Math.min(count, Math.max(0, Number(row.onlineCount || 0)));
    const offlineCount = count - onlineCount;
    return [
      ...(onlineCount > 0 ? [{ agentVersion: row.agentVersion || null, online: true, count: onlineCount }] : []),
      ...(offlineCount > 0 ? [{ agentVersion: row.agentVersion || null, online: false, count: offlineCount }] : []),
    ];
  });
  return {
    ...pageResult(pageRows.map(withComputedOnline), totalItems, window),
    scopeTotalItems,
    categoryCounts: {
      offline: Math.max(0, scopeTotalItems - Number(scopeTotals?.onlineItems || 0)),
    },
    onlineItems,
    versionCounts,
  };
}

export async function getHostSummaryScope(input: Omit<HostListQuery, keyof PageRequest>) {
  const db = await getDb();
  if (!db) return { hostIds: [] as number[], onlineHostIds: [] as number[], totalHosts: 0, onlineHosts: 0 };
  const onlineExpression = hostOnlineExpression();
  const condition = hostListCondition(input, onlineExpression);
  const aggregate = db
    .select({
      totalHosts: sql<number>`COUNT(*)`,
      onlineHosts: sql<number>`COALESCE(SUM(${onlineExpression}), 0)`,
    })
    .from(hosts);
  const idsQuery = db.select({ id: hosts.id, isOnline: hosts.isOnline, lastHeartbeat: hosts.lastHeartbeat }).from(hosts);
  const [totals, idRows] = await Promise.all([
    condition ? aggregate.where(condition) : aggregate,
    condition ? idsQuery.where(condition) : idsQuery,
  ]);
  return {
    hostIds: idRows.map((row: any) => Number(row.id)).filter((id: number) => id > 0),
    onlineHostIds: idRows.filter((row: any) => withComputedOnline(row).isOnline).map((row: any) => Number(row.id)),
    totalHosts: Number(totals[0]?.totalHosts || 0),
    onlineHosts: Number(totals[0]?.onlineHosts || 0),
  };
}

export async function getHostStatusRows(input: Omit<HostListQuery, keyof PageRequest> & { hostIds: number[] }) {
  const db = await getDb();
  if (!db) return [];
  const requestedIds = normalizeIds(input.hostIds);
  if (requestedIds.length === 0) return [];
  const scopeCondition = hostListCondition(input);
  const idCondition = inArray(hosts.id, requestedIds);
  const condition = scopeCondition ? and(scopeCondition, idCondition) : idCondition;
  const rows = await db
    .select({
      id: hosts.id,
      isOnline: hosts.isOnline,
      lastHeartbeat: hosts.lastHeartbeat,
      agentVersion: hosts.agentVersion,
      agentUpgradeRequested: hosts.agentUpgradeRequested,
      agentUpgradeTargetVersion: hosts.agentUpgradeTargetVersion,
      agentUpgradeRequestedAt: hosts.agentUpgradeRequestedAt,
      updatedAt: hosts.updatedAt,
    })
    .from(hosts)
    .where(condition);
  return rows.map(withComputedOnline);
}

export async function getHostUpgradeCandidates(input: Omit<HostListQuery, keyof PageRequest>) {
  const db = await getDb();
  if (!db) return [];
  const condition = hostListCondition(input);
  const query = db
    .select({
      id: hosts.id,
      isOnline: hosts.isOnline,
      lastHeartbeat: hosts.lastHeartbeat,
      agentVersion: hosts.agentVersion,
      agentUpgradeRequested: hosts.agentUpgradeRequested,
      agentUpgradeTargetVersion: hosts.agentUpgradeTargetVersion,
      agentUpgradeRequestedAt: hosts.agentUpgradeRequestedAt,
    })
    .from(hosts);
  const rows = condition ? await query.where(condition) : await query;
  return rows.map(withComputedOnline);
}

function compactHostOption(host: any) {
  return {
    id: host?.id,
    userId: host?.userId,
    name: host?.name,
    ip: host?.ip,
    ipv4: host?.ipv4,
    ipv6: host?.ipv6,
    entryIp: host?.entryIp,
    tunnelEntryIp: host?.tunnelEntryIp,
    hostType: host?.hostType,
    isOnline: host?.isOnline,
    lastHeartbeat: host?.lastHeartbeat,
    agentVersion: host?.agentVersion,
    portRangeStart: host?.portRangeStart,
    portRangeEnd: host?.portRangeEnd,
    portAllowlist: host?.portAllowlist,
    blockHttp: host?.blockHttp,
    blockSocks: host?.blockSocks,
    blockTls: host?.blockTls,
    geoCountryCodeOverride: host?.geoCountryCodeOverride,
    geoCountryCode: host?.geoCountryCode,
    geoCountryName: host?.geoCountryName,
    geoRegion: host?.geoRegion,
    geoEmoji: host?.geoEmoji,
    geoLatitudeMicro: host?.geoLatitudeMicro,
    geoLongitudeMicro: host?.geoLongitudeMicro,
    geoUpdatedAt: host?.geoUpdatedAt,
  };
}

function normalizeRawHostDate(value: unknown) {
  if (value === null || value === undefined || value === "") return value ?? null;
  if (value instanceof Date) return value;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    return new Date(numeric < 100_000_000_000 ? numeric * 1000 : numeric);
  }
  const parsed = new Date(String(value));
  return Number.isFinite(parsed.getTime()) ? parsed : value;
}

function normalizeRawHostRow(row: Record<string, any>): Record<string, any> {
  return {
    ...row,
    lastHeartbeat: normalizeRawHostDate(row.lastHeartbeat),
    createdAt: normalizeRawHostDate(row.createdAt),
    updatedAt: normalizeRawHostDate(row.updatedAt),
    geoUpdatedAt: normalizeRawHostDate(row.geoUpdatedAt),
  };
}

export async function getHostOptions(ownerUserId?: number, allowedHostIds?: number[], sortUserId?: number) {
  const db = await getDb();
  if (!db) return [];
  const condition = hostListCondition({ ownerUserId, allowedHostIds });

  try {
    const preferredHostIds = await getUserHostDisplayOrder(sortUserId);
    const query = db
      .select({
        id: hosts.id,
        userId: hosts.userId,
        name: hosts.name,
        ip: hosts.ip,
        ipv4: hosts.ipv4,
        ipv6: hosts.ipv6,
        entryIp: hosts.entryIp,
        tunnelEntryIp: hosts.tunnelEntryIp,
        hostType: hosts.hostType,
        isOnline: hosts.isOnline,
        lastHeartbeat: hosts.lastHeartbeat,
        agentVersion: hosts.agentVersion,
        portRangeStart: hosts.portRangeStart,
        portRangeEnd: hosts.portRangeEnd,
        portAllowlist: hosts.portAllowlist,
        blockHttp: hosts.blockHttp,
        blockSocks: hosts.blockSocks,
        blockTls: hosts.blockTls,
        geoCountryCodeOverride: hosts.geoCountryCodeOverride,
        geoCountryCode: hosts.geoCountryCode,
        geoCountryName: hosts.geoCountryName,
        geoRegion: hosts.geoRegion,
        geoEmoji: hosts.geoEmoji,
        geoLatitudeMicro: hosts.geoLatitudeMicro,
        geoLongitudeMicro: hosts.geoLongitudeMicro,
        geoUpdatedAt: hosts.geoUpdatedAt,
      })
      .from(hosts);
    const rows = condition
      ? await query.where(condition).orderBy(...hostListOrder({ ownerUserId, allowedHostIds, sortUserId, preferredHostIds }))
      : await query.orderBy(...hostListOrder({ ownerUserId, allowedHostIds, sortUserId, preferredHostIds }));
    return rows.map(withComputedOnline).map(compactHostOption);
  } catch (error) {
    console.warn(
      `[Hosts] compact options query failed; using compatibility fallback owner=${Number(ownerUserId || 0) || "all"}`,
      error instanceof Error ? error.message : String(error),
    );
    const ids = normalizeIds(allowedHostIds);
    const scoped = Number(ownerUserId || 0) > 0;
    const fallbackRows: Array<Record<string, any>> = await queryRaw<Record<string, any>>(
      `SELECT * FROM ${quoteIdentifier("hosts")}${scoped ? ` WHERE (${quoteIdentifier("userId")} = ?${ids.length ? ` OR ${quoteIdentifier("id")} IN (${ids.map(() => "?").join(",")})` : ""})` : ""}`,
      scoped ? [Number(ownerUserId), ...ids] : [],
    );
    const allowed = new Set((allowedHostIds || [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0));
    const visibleRows = fallbackRows
      .map((row) => normalizeRawHostRow(row))
      .filter((row) => Number(ownerUserId || 0) <= 0
        || Number(row.userId) === Number(ownerUserId)
        || allowed.has(Number(row.id)))
      .map(withComputedOnline);
    const preferredHostIds = await getUserHostDisplayOrder(sortUserId).catch(() => [] as number[]);
    const orderedRows = orderHostsForUser(visibleRows, preferredHostIds);
    return orderedRows.map(compactHostOption);
  }
}

export async function orderVisibleHostsForUser<T extends { id?: unknown; sortOrder?: unknown; createdAt?: unknown }>(hostRows: T[], userId: number) {
  return orderHostsForUser(hostRows, await getUserHostDisplayOrder(userId));
}

export async function getHostById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const r = await db.select().from(hosts).where(eq(hosts.id, id)).limit(1);
  return r[0] ? withComputedOnline(r[0]) : undefined;
}

export async function getHostsByIds(hostIds: number[]) {
  const db = await getDb();
  if (!db) return [];
  const ids = normalizeIds(hostIds);
  const rows: Array<typeof hosts.$inferSelect> = [];
  for (let index = 0; index < ids.length; index += 400) {
    rows.push(...await db.select().from(hosts).where(inArray(hosts.id, ids.slice(index, index + 400))));
  }
  return rows.map(withComputedOnline);
}

export async function createHost(host: InsertHost) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const id = await insertAndGetId("hosts", host as any);
  invalidateAgentAuthTokenCandidates();
  const created = await getHostById(id).catch(() => undefined);
  await recordConfigAuditEvent({ resourceType: "host", resourceId: id, hostId: id, action: "create", after: created });
  await afterDatabaseCommit(() => dashboardSummaries.clear());
  await refreshDatabasePoolSettings().catch(() => undefined);
  return id;
}

export async function updateHost(id: number, data: Partial<InsertHost>) {
  const db = await getDb();
  if (!db) return;
  const audit = shouldAuditConfigPatch(data as any);
  const before = audit ? await getHostById(id).catch(() => undefined) : undefined;
  await db.update(hosts).set({ ...data, updatedAt: nowDate() }).where(eq(hosts.id, id));
  if (Object.prototype.hasOwnProperty.call(data, "agentToken") || Object.prototype.hasOwnProperty.call(data, "name")) {
    invalidateAgentAuthTokenCandidates();
  }
  if (audit && before) {
    const after = await getHostById(id).catch(() => undefined);
    await recordConfigAuditEvent({ resourceType: "host", resourceId: id, hostId: id, action: "update", before, after });
  }
}

export async function reorderHosts(ids: number[], userId?: number, startIndex = 0) {
  const orderedIds = Array.from(ids)
    .map((id) => Math.floor(Number(id)))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length) throw new Error("排序数据无效");
  const q = quoteIdentifier;
  const params: any[] = [];
  let userWhere = "";
  if (userId) {
    userWhere = ` WHERE ${q("userId")} = ?`;
    params.push(userId);
  }
  const rows = await queryRaw<{ id: number; sortOrder: number }>(
    `SELECT ${q("id")}, ${q("sortOrder")} FROM ${q("hosts")}${userWhere}
      ORDER BY ${q("sortOrder")} ASC, ${q("createdAt")} DESC, ${q("id")} DESC`,
    params,
  );
  const visibleIds = rows.map((row) => Number(row.id));
  const visibleSet = new Set(visibleIds);
  if (orderedIds.some((hostId) => !visibleSet.has(hostId))) throw new Error("排序中包含无权操作或不存在的主机");
  const nextIds = reorderHostWindow(visibleIds, orderedIds, startIndex);
  const previousOrder = new Map(rows.map((row) => [Number(row.id), Number(row.sortOrder)]));
  const now = Math.floor(Date.now() / 1000);
  await withDatabaseTransaction(async () => {
    for (const [index, id] of nextIds.entries()) {
      if (previousOrder.get(id) === index) continue;
      await executeRaw(`UPDATE ${q("hosts")} SET ${q("sortOrder")} = ?, ${q("updatedAt")} = ? WHERE ${q("id")} = ?`, [index, now, id]);
    }
  });
}

export async function reorderVisibleHostsForUser(ids: number[], userId: number, allowedHostIds: number[] = [], startIndex = 0) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const normalizedUserId = Math.max(0, Math.floor(Number(userId) || 0));
  const orderedIds = normalizeIds(ids);
  if (!normalizedUserId || orderedIds.length === 0 || orderedIds.length !== ids.length) throw new Error("排序数据无效");
  const allowedIds = normalizeIds(allowedHostIds);
  const condition = allowedIds.length > 0
    ? or(eq(hosts.userId, normalizedUserId), inArray(hosts.id, allowedIds))
    : eq(hosts.userId, normalizedUserId);
  const rows = await db.select({
    id: hosts.id,
    sortOrder: hosts.sortOrder,
    createdAt: hosts.createdAt,
  }).from(hosts).where(condition);
  const preferredHostIds = await getUserHostDisplayOrder(normalizedUserId);
  const currentIds = orderHostsForUser(rows, preferredHostIds).map((host) => Number(host.id));
  const visibleSet = new Set(currentIds);
  if (orderedIds.some((hostId) => !visibleSet.has(hostId))) throw new Error("排序中包含无权操作或不存在的主机");
  const nextIds = reorderHostWindow(currentIds, orderedIds, startIndex);
  await setSetting(userHostDisplayOrderKey(normalizedUserId), JSON.stringify(nextIds));
}

export async function deleteHost(id: number) {
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    const before = await getHostById(id);
    await repairPortForwardRuleHostReferences();
    const hostRuleCondition = and(eq(forwardRules.hostId, id), or(
      eq(forwardRules.isForwardGroupTemplate, false),
      eq(forwardRules.pendingDelete, true),
    ));
    const doomedRuleRows = await db
      .select({ id: forwardRules.id })
      .from(forwardRules)
      .where(hostRuleCondition);
    const doomedRuleIds = Array.from(new Set(
      (doomedRuleRows as any[])
        .map((row) => Number(row.id || 0))
        .filter((ruleId) => Number.isInteger(ruleId) && ruleId > 0),
    ));
    for (let index = 0; index < doomedRuleIds.length; index += 400) {
      const chunk = doomedRuleIds.slice(index, index + 400);
      await db.delete(forwardRuleTunnelExits).where(inArray(forwardRuleTunnelExits.ruleId, chunk));
      await executeRaw(
        `DELETE FROM ${quoteIdentifier("resource_traffic_baselines")} WHERE ${quoteIdentifier("ruleId")} IN (${chunk.map(() => "?").join(", ")})`,
        chunk,
      );
      await db.update(forwardGroupMembers).set({
        ruleId: null,
        updatedAt: nowDate(),
      } as any).where(inArray(forwardGroupMembers.ruleId, chunk));
      await db.delete(forwardTests).where(inArray(forwardTests.ruleId, chunk));
      await db.delete(tcpingStats).where(inArray(tcpingStats.ruleId, chunk));
      await db.delete(forwardRuleTrafficCounters).where(inArray(forwardRuleTrafficCounters.ruleId, chunk));
      await db.delete(forwardRules).where(inArray(forwardRules.id, chunk));
    }
    await executeRaw(
      `DELETE FROM ${quoteIdentifier("resource_traffic_baselines")} WHERE ${quoteIdentifier("hostId")} = ?`,
      [id],
    );
    await db.delete(forwardTests).where(eq(forwardTests.hostId, id));
    await db.delete(tcpingStats).where(eq(tcpingStats.hostId, id));
    await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.exitHostId, id));
    await db.delete(forwardRuleTrafficCounters).where(eq(forwardRuleTrafficCounters.hostId, id));
    await db.delete(agentTrafficReports).where(eq(agentTrafficReports.hostId, id));
    await db.delete(probeCounterSnapshots).where(eq(probeCounterSnapshots.hostId, id));
    await db.delete(operationsSourceStatus).where(eq(operationsSourceStatus.hostId, id));
    await db.delete(userHostPermissions).where(eq(userHostPermissions.hostId, id));
    await db.delete(hostMetrics).where(eq(hostMetrics.hostId, id));
    await db.delete(hostTrafficCounters).where(eq(hostTrafficCounters.hostId, id));
    await db.delete(trafficStats).where(eq(trafficStats.hostId, id));
    await db.delete(trafficStatBuckets).where(eq(trafficStatBuckets.hostId, id));
    await db.delete(agentInstallations).where(eq(agentInstallations.hostId, id));
    await db.delete(hosts).where(eq(hosts.id, id));
    if (before) await recordConfigAuditEvent({ resourceType: "host", resourceId: id, hostId: id, action: "delete", before });
    await afterDatabaseCommit(async () => {
      removePresenceCapableHost(id);
      clearHostOccupiedPorts(id);
      invalidateAgentAuthTokenCandidates();
      clearLinkAccessScopeCache();
      dashboardSummaries.clear();
      await refreshDatabasePoolSettings().catch(() => undefined);
    });
  });
}

async function hostHasLiveReferences(hostId: number) {
  const db = await getDb();
  if (!db) return true;
  const [ruleBlockers, forwardGroupRows, tunnelRows, tunnelHopRows, tunnelExitRows] = await Promise.all([
    getHostRuleDeleteBlockers(hostId),
    db.select({ count: sqlCountAll() }).from(forwardGroupMembers).where(and(
      eq(forwardGroupMembers.memberType, "host"),
      eq(forwardGroupMembers.hostId, hostId),
    )),
    db.select({ count: sqlCountAll() }).from(tunnels).where(sql`${tunnels.entryHostId} = ${hostId} OR ${tunnels.exitHostId} = ${hostId}`),
    db.select({ count: sqlCountAll() }).from(tunnelHops).where(eq(tunnelHops.hostId, hostId)),
    db.select({ count: sqlCountAll() }).from(tunnelExitNodes).where(eq(tunnelExitNodes.hostId, hostId)),
  ]);
  return ruleBlockers.ruleCount > 0
    || ruleBlockers.managedRuleCount > 0
    || Number(forwardGroupRows[0]?.count) > 0
    || Number(tunnelRows[0]?.count) > 0
    || Number(tunnelHopRows[0]?.count) > 0
    || Number(tunnelExitRows[0]?.count) > 0;
}

export async function deleteHostIfUnreferenced(hostId: number) {
  const id = Number(hostId || 0);
  if (!Number.isInteger(id) || id <= 0) return false;
  if (await hostHasLiveReferences(id)) return false;
  await deleteHost(id);
  return true;
}

export async function purgeOrphanedAgentHosts() {
  const db = await getDb();
  if (!db) return 0;
  const rows = await db.select({ id: hosts.id }).from(hosts).where(sql`
    (${hosts.agentToken} IS NULL OR ${hosts.agentToken} = '')
    AND ${hosts.agentVersion} IS NOT NULL
  `);
  let removed = 0;
  for (const row of rows as any[]) {
    if (await deleteHostIfUnreferenced(Number(row.id || 0))) removed += 1;
  }
  return removed;
}

export async function updateHostHeartbeat(id: number, metrics?: Partial<InsertHost>) {
  const db = await getDb();
  if (!db) return;
  const now = nowDate();
  await db.update(hosts).set({ isOnline: true, lastHeartbeat: now, updatedAt: now, ...(metrics ?? {}) }).where(eq(hosts.id, id));
}

export async function touchHostHeartbeat(id: number) {
  const db = await getDb();
  if (!db) return;
  const now = nowDate();
  await db.update(hosts).set({ isOnline: true, lastHeartbeat: now, updatedAt: now }).where(eq(hosts.id, id));
}

export async function getStaleOnlineHosts(timeoutMs = HOST_ONLINE_TTL_MS) {
  const db = await getDb();
  if (!db) return [];
  const cutoffSec = Math.floor((Date.now() - timeoutMs) / 1000);
  return db.select().from(hosts).where(sql`
    ${hosts.isOnline} = ${sqlBool(true)}
    AND ${hosts.lastHeartbeat} IS NOT NULL
    AND ${hosts.lastHeartbeat} < ${cutoffSec}
  `);
}

export async function markHostsOffline(hostIds: number[]) {
  const ids = Array.from(new Set(hostIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)));
  if (ids.length === 0) return 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const idList = inList(ids);
  await executeRaw(
    `UPDATE ${quoteIdentifier("hosts")}
     SET ${quoteIdentifier("isOnline")} = ?,
         ${quoteIdentifier("updatedAt")} = ?
     WHERE ${quoteIdentifier("id")} IN ${idList.sql}`,
    [boolValue(false), nowSec, ...idList.params],
  );
  return ids.length;
}

export async function markStaleHostsOffline(hostIds: number[], timeoutMs = HOST_ONLINE_TTL_MS) {
  const ids = Array.from(new Set(hostIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)));
  if (ids.length === 0) return [] as number[];
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoffSec = Math.floor((Date.now() - timeoutMs) / 1000);
  const transitioned: number[] = [];
  for (const id of ids) {
    const result = await executeRaw(
      `UPDATE ${quoteIdentifier("hosts")}
       SET ${quoteIdentifier("isOnline")} = ?,
           ${quoteIdentifier("updatedAt")} = ?
       WHERE ${quoteIdentifier("id")} = ?
         AND ${quoteIdentifier("isOnline")} = ?
         AND ${quoteIdentifier("lastHeartbeat")} IS NOT NULL
         AND ${quoteIdentifier("lastHeartbeat")} < ?`,
      [boolValue(false), nowSec, id, boolValue(true), cutoffSec],
    );
    if (rawAffectedRows(result) > 0) transitioned.push(id);
  }
  return transitioned;
}

export async function markHostOffline(hostId: number) {
  return markHostsOffline([hostId]);
}

export async function requestHostAgentUpgrade(
  hostId: number,
  targetVersion: string | null,
  releaseVersion?: string | null,
  requestedAt?: Date | null,
) {
  const db = await getDb();
  if (!db) return;
  await db.update(hosts).set({
    agentUpgradeRequested: true,
    agentUpgradeTargetVersion: targetVersion,
    agentUpgradeReleaseVersion: releaseVersion || null,
    agentUpgradeRequestedAt: requestedAt || nowDate(),
    updatedAt: nowDate(),
  }).where(eq(hosts.id, hostId));
}

export async function clearHostAgentUpgradeRequest(hostId: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(hosts).set({
    agentUpgradeRequested: false,
    agentUpgradeTargetVersion: null,
    agentUpgradeReleaseVersion: null,
    updatedAt: nowDate(),
  }).where(eq(hosts.id, hostId));
}

export async function clearStaleHostAgentUpgradeRequests(timeoutMs = 10 * 60 * 1000) {
  const db = await getDb();
  if (!db) return;
  const cutoffSec = Math.floor((Date.now() - timeoutMs) / 1000);
  const nowSec = Math.floor(Date.now() / 1000);
  await executeRaw(
    `UPDATE ${quoteIdentifier("hosts")}
     SET ${quoteIdentifier("agentUpgradeRequested")} = ?,
         ${quoteIdentifier("agentUpgradeTargetVersion")} = NULL,
         ${quoteIdentifier("agentUpgradeReleaseVersion")} = NULL,
         ${quoteIdentifier("updatedAt")} = ?
     WHERE ${quoteIdentifier("agentUpgradeRequested")} = ?
       AND ${quoteIdentifier("agentUpgradeRequestedAt")} IS NOT NULL
       AND ${quoteIdentifier("agentUpgradeRequestedAt")} < ?`,
    [boolValue(false), nowSec, boolValue(true), cutoffSec],
  );
}

// Compatibility no-ops for legacy scheduler callers.
export async function getHostsForTrafficAutoReset(_now = new Date()) {
  return [] as any[];
}

export async function markHostTrafficReset(_hostId: number) {
  return;
}

export async function extendDueHostBillingPeriods(_now = new Date()) {
  return 0;
}

export async function getHostByAgentToken(token: string, installationId?: string) {
  const db = await getDb();
  if (!db) return undefined;
  const trustedIssuer = and(eq(users.role, "admin"), eq(users.accountEnabled, true));
  const condition = installationId
    ? and(eq(hosts.agentToken, token), eq(hosts.agentInstallationId, installationId), trustedIssuer)
    : and(eq(hosts.agentToken, token), trustedIssuer);
  const r = await db
    .select({ host: hosts })
    .from(hosts)
    .innerJoin(users, eq(hosts.userId, users.id))
    .where(condition)
    .orderBy(desc(hosts.id))
    .limit(1);
  if (r[0]?.host || !installationId) return r[0]?.host;
  const current = await db
    .select({ host: hosts })
    .from(hosts)
    .innerJoin(users, eq(hosts.userId, users.id))
    .where(and(eq(hosts.agentToken, token), trustedIssuer))
    .orderBy(desc(hosts.id))
    .limit(1);
  return current[0]?.host;
}

export async function getHostByAgentInstallation(token: string, installationId: string) {
  const db = await getDb();
  if (!db || !installationId) return undefined;
  const rows = await db.select().from(hosts)
    .where(and(eq(hosts.agentToken, token), eq(hosts.agentInstallationId, installationId)))
    .orderBy(desc(hosts.id))
    .limit(1);
  return rows[0];
}

export async function getHostsByAgentToken(token: string) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(hosts).where(eq(hosts.agentToken, token)).orderBy(asc(hosts.id));
}

export async function getHostAgentIdentityByToken(token: string, installationId?: string) {
  const db = await getDb();
  if (!db) return undefined;
  const condition = installationId
    ? and(eq(hosts.agentToken, token), eq(hosts.agentInstallationId, installationId))
    : eq(hosts.agentToken, token);
  const rows = await db.select({ id: hosts.id, name: hosts.name })
    .from(hosts)
    .where(condition)
    .orderBy(desc(hosts.id))
    .limit(1);
  if (rows[0] || !installationId) return rows[0];
  const current = await db.select({ id: hosts.id, name: hosts.name })
    .from(hosts)
    .where(eq(hosts.agentToken, token))
    .orderBy(desc(hosts.id))
    .limit(1);
  return current[0];
}

export async function getHostAgentPresenceById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select({
    id: hosts.id,
    name: hosts.name,
    ip: hosts.ip,
    ipv4: hosts.ipv4,
    ipv6: hosts.ipv6,
    isOnline: hosts.isOnline,
    lastHeartbeat: hosts.lastHeartbeat,
  })
    .from(hosts)
    .where(eq(hosts.id, id))
    .limit(1);
  return rows[0];
}

export async function getHostRuleDeleteBlockers(hostId: number) {
  const db = await getDb();
  if (!db) return {
    ruleCount: 0,
    ruleOwners: [],
    managedRuleCount: 0,
    managedRuleOwners: [],
    pendingCleanupCount: 0,
  };
  await repairPortForwardRuleHostReferences();
  await repairForwardGroupRuleIntegrity(hostId);
  const managedRuleSql = sql`
    ${forwardRules.forwardGroupId} IS NOT NULL
    OR ${forwardRules.forwardGroupRuleId} IS NOT NULL
    OR ${forwardRules.forwardGroupMemberId} IS NOT NULL
    OR ${forwardRules.isForwardGroupTemplate} = ${sqlBool(true)}
    OR ${forwardRules.id} IN (SELECT ${forwardGroupMembers.ruleId} FROM ${forwardGroupMembers} WHERE ${forwardGroupMembers.ruleId} IS NOT NULL)
  `;
  const [ruleOwnerRows, managedOwnerRows, pendingRows] = await Promise.all([
    db.select({
      userId: forwardRules.userId,
      username: users.username,
      name: users.name,
      count: sqlCountAll(),
    })
      .from(forwardRules)
      .leftJoin(users, eq(users.id, forwardRules.userId))
      .where(sql`
        ${forwardRules.hostId} = ${hostId}
        AND ${forwardRules.pendingDelete} = ${sqlBool(false)}
        AND NOT (${managedRuleSql})
      `)
      .groupBy(forwardRules.userId, users.username, users.name),
    db.select({
      userId: forwardRules.userId,
      username: users.username,
      name: users.name,
      count: sqlCountAll(),
    })
      .from(forwardRules)
      .leftJoin(users, eq(users.id, forwardRules.userId))
      .where(sql`
        ${forwardRules.hostId} = ${hostId}
        AND ${forwardRules.pendingDelete} = ${sqlBool(false)}
        AND (${managedRuleSql})
      `)
      .groupBy(forwardRules.userId, users.username, users.name),
    db.select({ count: sqlCountAll() }).from(forwardRules).where(sql`
      ${forwardRules.hostId} = ${hostId}
      AND ${forwardRules.pendingDelete} = ${sqlBool(true)}
      AND ${forwardRules.isRunning} = ${sqlBool(true)}
      AND ${forwardRules.isForwardGroupTemplate} = ${sqlBool(false)}
    `),
  ]);
  const normalizeOwners = (rows: any[]) => rows
    .map((row: any) => ({
      userId: Number(row.userId) || 0,
      username: String(row.username || "").trim() || null,
      name: String(row.name || "").trim() || null,
      ruleCount: Number(row.count) || 0,
    }))
    .filter((owner) => owner.ruleCount > 0)
    .sort((a, b) => b.ruleCount - a.ruleCount || a.userId - b.userId);
  const ruleOwners = normalizeOwners(ruleOwnerRows as any[]);
  const managedRuleOwners = normalizeOwners(managedOwnerRows as any[]);
  return {
    ruleCount: ruleOwners.reduce((total, owner) => total + owner.ruleCount, 0),
    ruleOwners,
    managedRuleCount: managedRuleOwners.reduce((total, owner) => total + owner.ruleCount, 0),
    managedRuleOwners,
    pendingCleanupCount: Number(pendingRows[0]?.count) || 0,
  };
}

export async function releaseHostPendingRuleCleanup(hostId: number) {
  const db = await getDb();
  if (!db) return 0;
  const rows = await db.select({ count: sqlCountAll() }).from(forwardRules).where(sql`
    ${forwardRules.hostId} = ${hostId}
    AND ${forwardRules.pendingDelete} = ${sqlBool(true)}
    AND ${forwardRules.isRunning} = ${sqlBool(true)}
  `);
  const count = Number(rows[0]?.count) || 0;
  if (count <= 0) return 0;
  await db.update(forwardRules).set({
    isEnabled: false,
    isRunning: false,
    updatedAt: nowDate(),
  }).where(sql`
    ${forwardRules.hostId} = ${hostId}
    AND ${forwardRules.pendingDelete} = ${sqlBool(true)}
    AND ${forwardRules.isRunning} = ${sqlBool(true)}
  `);
  return count;
}

export async function getHostRuleCount(hostId: number): Promise<number> {
  const blockers = await getHostRuleDeleteBlockers(hostId);
  return blockers.ruleCount + blockers.managedRuleCount + blockers.pendingCleanupCount;
}
