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
  InsertTunnelExitNode,
  forwardRuleTunnelExits,
  InsertForwardRuleTunnelExit,
  forwardGroupMembers,
  forwardGroups,
  tunnelLatencyStats,
  forwardTests,
  tcpingStats,
  forwardRuleTrafficCounters,
} from "../../drizzle/schema";
import { afterDatabaseCommit, afterDatabaseTransactionSettled, executeRaw, getDatabaseKind, getDb, insertAndGetId, nowDate, queryRaw, withDatabaseTransaction } from "../dbRuntime";
import { dashboardSummaries } from "../backgroundSummaryCache";
import { displayQueries } from "../displayQueryCache";
import { boolValue, quoteIdentifier, sqlCountAll } from "../dbCompat";
import { combineHostPortPolicyWithRange, combinePortPolicies, isPortAllowedByPolicy, pickAvailablePort, portPolicyFrom } from "../portPolicy";
import { releaseHostPortReservations, reserveAvailableHostPort, reserveSpecificHostPort, type HostPortReservation } from "../portReservations";
import { isReverseTunnel } from "../../shared/tunnelDirection";
import {
  isForwardRuleProtocolTcpEnabled,
  isForwardRuleProtocolUdpEnabled,
  normalizeForwardRuleProtocol,
} from "../../shared/forwardTypes";
import {
  getHostExternallyOccupiedPorts,
  isHostPortExternallyOccupied,
} from "../hostOccupiedPorts";
import { getHostById } from "./hostRepository";
import { getForwardRulesByTunnel, getForwardRulesForAgent, updateForwardRule } from "./forwardRuleRepository";
import { sqlBool } from "./repositoryUtils";
import { mapWithConcurrency } from "../asyncPool";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { normalizeExitGroupStrategy } from "../../shared/exitStrategy";
import { recordConfigAuditEvent, shouldAuditConfigPatch } from "../configAudit";
import {
  planExitGroupTunnelEndpoints,
  type ExitGroupTunnelMember,
} from "../tunnelExitStrategy";
import { resolveRuleProxyProtocolOptions } from "../gostProxyProtocol";
import { HOST_ONLINE_TTL_MS } from "../hostHeartbeatPolicy";
import { LINK_PROBE_FRESH_MS, LINK_PROBE_MAX_FUTURE_SKEW_MS } from "../../shared/linkProbePolicy";
import { pushAgentRefresh } from "../agentEvents";
import { clearLinkAccessScopeCache } from "../linkAccessView";
import { getTunnelExitNodes, getTunnelHops } from "./tunnelTopologyRepository";

async function isSequentialPortAllocationEnabled(): Promise<boolean> {
  return true;
}

function databaseBool(value: unknown, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === true || value === 1) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

// GOST Relay carries the destination in each connection. Every rule can
// therefore share the tunnel endpoint. Nginx keeps its primary-rule convention.
const SHARED_GOST_LISTENER_MODES = ["tls", "wss", "tcp", "mtls", "mwss", "mtcp"];
export function usesSharedGostTunnelListener(tunnel: any) {
  return !isReverseTunnel(tunnel) && SHARED_GOST_LISTENER_MODES.includes(String(tunnel?.mode || "").trim().toLowerCase());
}

export function tunnelRuleNeedsExitPort(tunnel: any) {
  return !isReverseTunnel(tunnel) && String(tunnel?.mode || "").trim().toLowerCase() !== "justforward";
}
export function usesSharedTunnelPrimaryListener(tunnel: any) {
  return usesSharedGostTunnelListener(tunnel) || String(tunnel?.mode || "").trim().toLowerCase() === "nginx_stream";
}

/**
 * A port may be shared only with the exact tunnel resource that owns it.
 *
 * Historically the allocator accepted just `{ tunnelId, port }` and treated
 * every row belonging to that tunnel as self-owned.  That is unsafe for
 * multi-exit/multi-hop tunnels: an extra listener (or a hop) could then be
 * silently reused as the primary listener.  Keep the old shape compatible by
 * defaulting it to the primary tunnel row, while allowing callers that are
 * replacing an extra/hop row to identify that exact row.
 */
export type TunnelListenerResourceKind = "primary" | "extra" | "hop";

export type TunnelListenerExemption = {
  tunnelId: number;
  port: number;
  kind?: TunnelListenerResourceKind;
  resourceId?: number;
};

type TunnelListenerExemptionInput = TunnelListenerExemption | TunnelListenerExemption[];

function normalizeTunnelListenerExemption(value: unknown): TunnelListenerExemption | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as any;
  const tunnelId = Number(candidate.tunnelId || 0);
  const port = Number(candidate.port || 0);
  if (!Number.isInteger(tunnelId) || tunnelId <= 0 || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  const rawKind = String(candidate.kind || "primary").trim().toLowerCase();
  const kind: TunnelListenerResourceKind = rawKind === "extra" || rawKind === "hop" ? rawKind : "primary";
  const resourceId = Number(candidate.resourceId || 0);
  // Extra/hop rows have their own identities.  Requiring that identity keeps
  // a malformed or partially migrated descriptor from exempting every row of
  // the same kind that happens to use the same port.
  if ((kind === "extra" || kind === "hop") && (!Number.isInteger(resourceId) || resourceId <= 0)) return undefined;
  return {
    tunnelId,
    port,
    kind,
    ...(Number.isInteger(resourceId) && resourceId > 0 ? { resourceId } : {}),
  };
}

function normalizeTunnelListenerExemptions(value: unknown): TunnelListenerExemption[] | undefined {
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeTunnelListenerExemption(item))
      .filter((item): item is TunnelListenerExemption => !!item);
  }
  const normalized = normalizeTunnelListenerExemption(value);
  return normalized ? [normalized] : undefined;
}

// ==================== Tunnel Queries ====================

export async function resolveTunnelEntryHostIds(tunnel: any, fallbackHostId = 0): Promise<number[]> {
  const primary = Math.floor(Number(tunnel?.entryHostId || fallbackHostId || 0));
  const primaryId = Number.isInteger(primary) && primary > 0 ? primary : 0;
  const entryGroupId = Math.floor(Number(tunnel?.entryGroupId || 0));
  if (Number.isInteger(entryGroupId) && entryGroupId > 0) {
    const db = await getDb();
    if (db) {
      const [group] = await db
        .select({ id: forwardGroups.id, isEnabled: forwardGroups.isEnabled })
        .from(forwardGroups)
        .where(eq(forwardGroups.id, entryGroupId))
        .limit(1);
      if (group && databaseBool(group.isEnabled, true)) {
        const members = await db
          .select({
            memberType: forwardGroupMembers.memberType,
            hostId: forwardGroupMembers.hostId,
            isEnabled: forwardGroupMembers.isEnabled,
          })
          .from(forwardGroupMembers)
          .where(eq(forwardGroupMembers.groupId, entryGroupId))
          .orderBy(asc(forwardGroupMembers.priority), asc(forwardGroupMembers.id));
        const seen = new Set<number>();
        const out: number[] = [];
        for (const member of members) {
          if (member.memberType !== "host" || !databaseBool(member.isEnabled, true)) continue;
          const hid = Math.floor(Number(member.hostId || 0));
          if (Number.isInteger(hid) && hid > 0 && !seen.has(hid)) {
            seen.add(hid);
            out.push(hid);
          }
        }
        if (primaryId > 0 && !seen.has(primaryId)) {
          out.push(primaryId);
        }
        if (out.length > 0) return out;
      }
    }
  }
  return primaryId > 0 ? [primaryId] : [];
}

export async function getTunnels(userId?: number) {
  const db = await getDb();
  if (!db) return [];
  if (userId) return db.select().from(tunnels).where(eq(tunnels.userId, userId)).orderBy(asc(tunnels.sortOrder), desc(tunnels.createdAt), desc(tunnels.id));
  return db.select().from(tunnels).orderBy(asc(tunnels.sortOrder), desc(tunnels.createdAt), desc(tunnels.id));
}

export type TunnelListQuery = PageRequest & {
  ownerUserId?: number;
  allowedTunnelIds?: number[];
  search?: string;
};

function normalizeTunnelIds(values: unknown[] | undefined) {
  return Array.from(new Set((values || [])
    .map((value) => Math.floor(Number(value)))
    .filter((value) => Number.isInteger(value) && value > 0)));
}

function escapeTunnelSearchToken(value: string) {
  return value.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_");
}

function tunnelListCondition(input: Omit<TunnelListQuery, keyof PageRequest>) {
  const conditions: any[] = [];
  if (Number(input.ownerUserId || 0) > 0) {
    conditions.push(eq(tunnels.connectionDirection, "forward"));
    const allowedIds = normalizeTunnelIds(input.allowedTunnelIds);
    conditions.push(allowedIds.length > 0
      ? or(eq(tunnels.userId, Number(input.ownerUserId)), inArray(tunnels.id, allowedIds))
      : eq(tunnels.userId, Number(input.ownerUserId)));
  }
  const tokens = String(input.search || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const pattern = `%${escapeTunnelSearchToken(token)}%`;
    const numeric = /^\d+$/.test(token) ? Number(token) : 0;
    const validInt32 = Number.isSafeInteger(numeric) && numeric > 0 && numeric <= 2_147_483_647;
    const validPort = validInt32 && numeric <= 65535;
    conditions.push(or(
      ...[
        tunnels.name,
        tunnels.mode,
        tunnels.protocolVersion,
        tunnels.v3Transport,
        tunnels.v3Host,
        tunnels.v3Path,
        tunnels.v3UserAgent,
        tunnels.v3ServerName,
        tunnels.networkType,
        tunnels.connectHost,
        tunnels.reverseConnectHost,
        tunnels.connectionDirection,
        tunnels.certDomain,
      ].map((column) => sql`LOWER(COALESCE(${column}, '')) LIKE ${pattern} ESCAPE '!'`),
      ...(validInt32 ? [
        eq(tunnels.id, numeric),
        ...(validPort ? [
          eq(tunnels.listenPort, numeric),
          eq(tunnels.mimicPort, numeric),
          eq(tunnels.reverseListenPort, numeric),
        ] : []),
      ] : []),
      sql`EXISTS (
        SELECT 1 FROM ${hosts}
        WHERE ${hosts.id} IN (${tunnels.entryHostId}, ${tunnels.exitHostId})
          AND (
            LOWER(COALESCE(${hosts.name}, '')) LIKE ${pattern} ESCAPE '!'
            OR LOWER(COALESCE(${hosts.ip}, '')) LIKE ${pattern} ESCAPE '!'
            OR LOWER(COALESCE(${hosts.ipv4}, '')) LIKE ${pattern} ESCAPE '!'
            OR LOWER(COALESCE(${hosts.ipv6}, '')) LIKE ${pattern} ESCAPE '!'
          )
      )`,
      sql`EXISTS (
        SELECT 1
        FROM ${tunnelHops}
        INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelHops.hostId}
        WHERE ${tunnelHops.tunnelId} = ${tunnels.id}
          AND (
            LOWER(COALESCE(${hosts.name}, '')) LIKE ${pattern} ESCAPE '!'
            OR LOWER(COALESCE(${hosts.ip}, '')) LIKE ${pattern} ESCAPE '!'
            OR LOWER(COALESCE(${tunnelHops.connectHost}, '')) LIKE ${pattern} ESCAPE '!'
          )
      )`,
      sql`EXISTS (
        SELECT 1
        FROM ${tunnelExitNodes}
        INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelExitNodes.hostId}
        WHERE ${tunnelExitNodes.tunnelId} = ${tunnels.id}
          AND (
            LOWER(COALESCE(${hosts.name}, '')) LIKE ${pattern} ESCAPE '!'
            OR LOWER(COALESCE(${hosts.ip}, '')) LIKE ${pattern} ESCAPE '!'
            OR LOWER(COALESCE(${tunnelExitNodes.connectHost}, '')) LIKE ${pattern} ESCAPE '!'
          )
      )`,
      sql`EXISTS (
        SELECT 1 FROM ${forwardGroups}
        WHERE ${forwardGroups.id} IN (${tunnels.entryGroupId}, ${tunnels.exitGroupId})
          AND (
            LOWER(COALESCE(${forwardGroups.name}, '')) LIKE ${pattern} ESCAPE '!'
            OR LOWER(COALESCE(${forwardGroups.remark}, '')) LIKE ${pattern} ESCAPE '!'
          )
      )`,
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
  const freshProbe = sql`
    ${tunnels.lastTestAt} IS NOT NULL
    AND ${tunnels.lastTestAt} >= ${probeCutoffSeconds}
    AND ${tunnels.lastTestAt} <= ${probeFutureSeconds}
  `;
  const freshProbeAvailable = sql`
    ${freshProbe}
    AND LOWER(COALESCE(${tunnels.lastTestStatus}, '')) = 'success'
    AND ${tunnels.lastLatencyMs} IS NOT NULL
  `;
  const freshProbeUnavailable = sql`
    ${freshProbe}
    AND LOWER(COALESCE(${tunnels.lastTestStatus}, '')) = 'failed'
  `;
  const primaryEntryAvailable = sql`EXISTS (
    SELECT 1 FROM ${hosts}
    WHERE ${hosts.id} = ${tunnels.entryHostId}
      AND ${hosts.isOnline} = ${sqlBool(true)}
      AND ${hosts.lastHeartbeat} IS NOT NULL
      AND ${hosts.lastHeartbeat} >= ${cutoffSeconds}
  )`;
  const entryGroupAvailable = sql`EXISTS (
    SELECT 1 FROM ${forwardGroupMembers}
    INNER JOIN ${hosts} ON ${hosts.id} = ${forwardGroupMembers.hostId}
    WHERE ${forwardGroupMembers.groupId} = ${tunnels.entryGroupId}
      AND ${forwardGroupMembers.memberType} = 'host'
      AND ${forwardGroupMembers.isEnabled} = ${sqlBool(true)}
      AND ${hosts.isOnline} = ${sqlBool(true)}
      AND ${hosts.lastHeartbeat} IS NOT NULL
      AND ${hosts.lastHeartbeat} >= ${cutoffSeconds}
  )`;
  const primaryExitAvailable = sql`EXISTS (
    SELECT 1 FROM ${hosts}
    WHERE ${hosts.id} = ${tunnels.exitHostId}
      AND ${hosts.isOnline} = ${sqlBool(true)}
      AND ${hosts.lastHeartbeat} IS NOT NULL
      AND ${hosts.lastHeartbeat} >= ${cutoffSeconds}
  )`;
  const extraExitAvailable = sql`EXISTS (
    SELECT 1 FROM ${tunnelExitNodes}
    INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelExitNodes.hostId}
    WHERE ${tunnelExitNodes.tunnelId} = ${tunnels.id}
      AND ${tunnelExitNodes.isEnabled} = ${sqlBool(true)}
      AND ${hosts.isOnline} = ${sqlBool(true)}
      AND ${hosts.lastHeartbeat} IS NOT NULL
      AND ${hosts.lastHeartbeat} >= ${cutoffSeconds}
  )`;
  const relayHostsAvailable = sql`(
    NOT EXISTS (SELECT 1 FROM ${tunnelHops} WHERE ${tunnelHops.tunnelId} = ${tunnels.id})
    OR (
      LOWER(COALESCE(${tunnels.relayMode}, 'chain')) = 'failover'
      AND EXISTS (
        SELECT 1 FROM ${tunnelHops}
        INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelHops.hostId}
        WHERE ${tunnelHops.tunnelId} = ${tunnels.id}
          AND ${tunnelHops.seq} > 0
          AND ${tunnelHops.seq} < (SELECT COUNT(*) - 1 FROM ${tunnelHops} WHERE ${tunnelHops.tunnelId} = ${tunnels.id})
          AND ${hosts.isOnline} = ${sqlBool(true)}
          AND ${hosts.lastHeartbeat} IS NOT NULL
          AND ${hosts.lastHeartbeat} >= ${cutoffSeconds}
      )
    )
    OR (
      LOWER(COALESCE(${tunnels.relayMode}, 'chain')) <> 'failover'
      AND NOT EXISTS (
        SELECT 1 FROM ${tunnelHops}
        INNER JOIN ${hosts} ON ${hosts.id} = ${tunnelHops.hostId}
        WHERE ${tunnelHops.tunnelId} = ${tunnels.id}
          AND ${tunnelHops.seq} > 0
          AND ${tunnelHops.seq} < (SELECT COUNT(*) - 1 FROM ${tunnelHops} WHERE ${tunnelHops.tunnelId} = ${tunnels.id})
          AND (${hosts.isOnline} <> ${sqlBool(true)} OR ${hosts.lastHeartbeat} IS NULL OR ${hosts.lastHeartbeat} < ${cutoffSeconds})
      )
    )
  )`;
  const routeHostsAvailable = sql`(
    (${primaryEntryAvailable} OR (${tunnels.entryGroupId} IS NOT NULL AND ${entryGroupAvailable}))
    AND (
      ${primaryExitAvailable}
      OR (
        ${tunnels.loadBalanceEnabled} = ${sqlBool(true)}
        AND LOWER(COALESCE(${tunnels.loadBalanceStrategy}, 'none')) <> 'none'
        AND ${extraExitAvailable}
      )
    )
    AND ${relayHostsAvailable}
  )`;
  const availableExpression = sql<number>`CASE WHEN
    ${tunnels.isEnabled} = ${sqlBool(true)}
    AND (
      ${freshProbeAvailable}
      OR (
        NOT (${freshProbeUnavailable})
        AND ${routeHostsAvailable}
      )
    )
    THEN 1 ELSE 0 END`;
  const aggregate = db
    .select({
      totalItems: sql<number>`COUNT(*)`,
      enabledItems: sql<number>`COALESCE(SUM(CASE WHEN ${tunnels.isEnabled} = ${sqlBool(true)} THEN 1 ELSE 0 END), 0)`,
      availableItems: sql<number>`COALESCE(SUM(${availableExpression}), 0)`,
    })
    .from(tunnels);
  const [totals] = condition ? await aggregate.where(condition) : await aggregate;
  const totalItems = Number(totals?.totalItems || 0);
  const enabledItems = Number(totals?.enabledItems || 0);
  const availableItems = Number(totals?.availableItems || 0);
  const scopeCondition = tunnelListCondition({
    ownerUserId: input.ownerUserId,
    allowedTunnelIds: input.allowedTunnelIds,
  });
  let scopeTotalItems = totalItems;
  if (String(input.search || "").trim()) {
    const scopeQuery = db.select({ count: sql<number>`COUNT(*)` }).from(tunnels);
    const [scopeTotals] = scopeCondition ? await scopeQuery.where(scopeCondition) : await scopeQuery;
    scopeTotalItems = Number(scopeTotals?.count || 0);
  }
  const window = pageWindowForTotal(input, totalItems);
  const list = db.select().from(tunnels);
  const items = condition
    ? await list.where(condition).orderBy(asc(tunnels.sortOrder), desc(tunnels.createdAt), desc(tunnels.id)).limit(window.pageSize).offset(window.offset)
    : await list.orderBy(asc(tunnels.sortOrder), desc(tunnels.createdAt), desc(tunnels.id)).limit(window.pageSize).offset(window.offset);
  return {
    ...pageResult(items, totalItems, window),
    scopeTotalItems,
    enabledItems,
    availableItems,
  };
}

/** Lightweight tab count; uses exactly the same scope/search as the list. */
export async function getTunnelListCount(input: Omit<TunnelListQuery, keyof PageRequest>) {
  const db = await getDb();
  if (!db) return 0;
  const condition = tunnelListCondition(input);
  const query = db.select({ total: sql<number>`COUNT(*)` }).from(tunnels);
  const [row] = condition ? await query.where(condition) : await query;
  return Number(row?.total || 0);
}

export async function getTunnelOptionRows(ownerUserId?: number, allowedTunnelIds?: number[]) {
  const db = await getDb();
  if (!db) return [];
  const condition = tunnelListCondition({ ownerUserId, allowedTunnelIds });
  const list = db.select().from(tunnels);
  return condition
    ? list.where(condition).orderBy(asc(tunnels.sortOrder), desc(tunnels.createdAt), desc(tunnels.id))
    : list.orderBy(asc(tunnels.sortOrder), desc(tunnels.createdAt), desc(tunnels.id));
}

export async function getTunnelsByHost(hostId: number) {
  const db = await getDb();
  if (!db) return [];
  const direct = await db.select({ id: tunnels.id }).from(tunnels).where(
    sql`${tunnels.entryHostId} = ${hostId} OR ${tunnels.exitHostId} = ${hostId}`
  );
  const hopRows = await db.select({ tunnelId: tunnelHops.tunnelId }).from(tunnelHops).where(eq(tunnelHops.hostId, hostId));
  const extraExitRows = await db.select({ tunnelId: tunnelExitNodes.tunnelId }).from(tunnelExitNodes).where(eq(tunnelExitNodes.hostId, hostId));
  const entryGroupRows = await db.select({ id: tunnels.id }).from(tunnels).where(sql`
    ${tunnels.entryGroupId} IN (
      SELECT ${forwardGroups.id}
      FROM ${forwardGroups}
      INNER JOIN ${forwardGroupMembers} ON ${forwardGroupMembers.groupId} = ${forwardGroups.id}
      WHERE ${forwardGroups.groupMode} = 'entry'
        AND ${forwardGroups.isEnabled} = ${sqlBool(true)}
        AND ${forwardGroupMembers.memberType} = 'host'
        AND ${forwardGroupMembers.hostId} = ${hostId}
        AND ${forwardGroupMembers.isEnabled} = ${sqlBool(true)}
    )
  `);
  const ids = Array.from(new Set([
    ...direct.map((row: any) => Number(row.id)),
    ...hopRows.map((row: any) => Number(row.tunnelId)),
    ...extraExitRows.map((row: any) => Number(row.tunnelId)),
    ...entryGroupRows.map((row: any) => Number(row.id)),
  ].filter((id) => Number.isFinite(id) && id > 0)));
  if (ids.length === 0) return [];
  return db.select().from(tunnels).where(sql`${tunnels.id} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`).orderBy(asc(tunnels.sortOrder), desc(tunnels.createdAt), desc(tunnels.id));
}

export async function getTunnelById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const r = await db.select().from(tunnels).where(eq(tunnels.id, id)).limit(1);
  return r[0];
}

export async function getTunnelsByIds(tunnelIds: number[]) {
  const db = await getDb();
  if (!db) return [];
  const ids = Array.from(new Set(tunnelIds
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0)));
  const rows: any[] = [];
  for (let index = 0; index < ids.length; index += 400) {
    rows.push(...await db.select().from(tunnels).where(inArray(tunnels.id, ids.slice(index, index + 400))));
  }
  return rows;
}

export async function tunnelBelongsToForwardGroup(tunnelId: number) {
  const db = await getDb();
  if (!db) return false;
  const rows = await db.select({ id: forwardGroupMembers.id }).from(forwardGroupMembers)
    .where(eq(forwardGroupMembers.tunnelId, tunnelId)).limit(1);
  return rows.length > 0;
}

export async function backfillTunnelExitGroupReferences() {
  const db = await getDb();
  if (!db) return 0;
  const exitGroups = await db
    .select({ id: forwardGroups.id })
    .from(forwardGroups)
    .where(eq(forwardGroups.groupMode, "exit"));
  if (exitGroups.length === 0) return 0;

  const groupIds: number[] = exitGroups.map((group: any) => Number(group.id)).filter((id: number) => id > 0);
  const members = await db
    .select({
      groupId: forwardGroupMembers.groupId,
      hostId: forwardGroupMembers.hostId,
      priority: forwardGroupMembers.priority,
      isEnabled: forwardGroupMembers.isEnabled,
    })
    .from(forwardGroupMembers)
    .where(sql`${forwardGroupMembers.groupId} IN (${sql.join(groupIds.map((id: number) => sql`${id}`), sql`, `)})`);
  const groupIdsBySignature = new Map<string, number[]>();
  for (const group of exitGroups as any[]) {
    const signature = (members as any[])
      .filter((member) => Number(member.groupId) === Number(group.id) && databaseBool(member.isEnabled, true) && Number(member.hostId || 0) > 0)
      .sort((a, b) => Number(a.priority || 0) - Number(b.priority || 0))
      .map((member) => Number(member.hostId))
      .join(",");
    if (!signature) continue;
    const ids = groupIdsBySignature.get(signature) || [];
    ids.push(Number(group.id));
    groupIdsBySignature.set(signature, ids);
  }

  const legacyTunnels = await db
    .select({ id: tunnels.id, exitHostId: tunnels.exitHostId })
    .from(tunnels)
    .where(and(sql`${tunnels.exitGroupId} IS NULL`, eq(tunnels.connectionDirection, "forward")));
  let updated = 0;
  for (const tunnel of legacyTunnels as any[]) {
    const exitNodes = await getTunnelExitNodes(Number(tunnel.id));
    const signature = [
      Number(tunnel.exitHostId || 0),
      ...(exitNodes as any[])
        .filter((node) => databaseBool(node.isEnabled, true) && Number(node.hostId || 0) > 0)
        .sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
        .map((node) => Number(node.hostId)),
    ].filter((id) => id > 0).join(",");
    const matches = groupIdsBySignature.get(signature) || [];
    if (matches.length !== 1) continue;
    await db.update(tunnels).set({ exitGroupId: matches[0], updatedAt: nowDate() } as any).where(eq(tunnels.id, Number(tunnel.id)));
    updated += 1;
  }
  return updated;
}

export async function createTunnel(data: InsertTunnel) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const payload = { ...data } as any;
  if (payload.sortOrder === undefined) {
    payload.sortOrder = await nextTunnelSortOrder(Number(payload.userId || 0));
  }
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
  const where = userId > 0 ? ` WHERE ${q("userId")} = ?` : "";
  const params = userId > 0 ? [userId] : [];
  const rows = await queryRaw<{ nextSortOrder: number }>(
    `SELECT COALESCE(MAX(${q("sortOrder")}), -1) + 1 AS ${q("nextSortOrder")} FROM ${q("tunnels")}${where}`,
    params,
  ).catch(() => []);
  const value = Number(rows[0]?.nextSortOrder || 0);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export async function reorderTunnels(ids: number[], startIndex = 0) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const orderedIds = ids.map((id) => Math.floor(Number(id))).filter((id) => Number.isInteger(id) && id > 0);
  if (orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length) throw new Error("排序数据无效");
  const rows = await db.select({ id: tunnels.id }).from(tunnels).where(sql`${tunnels.id} IN (${sql.join(orderedIds.map((id) => sql`${id}`), sql`, `)})`);
  if (rows.length !== orderedIds.length) throw new Error("排序中包含不存在的隧道");
  const q = quoteIdentifier;
  const normalizedStartIndex = Math.max(0, Math.floor(Number(startIndex) || 0));
  await withDatabaseTransaction(async () => {
    for (const [index, id] of orderedIds.entries()) {
      await executeRaw(`UPDATE ${q("tunnels")} SET ${q("sortOrder")} = ? WHERE ${q("id")} = ?`, [normalizedStartIndex + index, id]);
    }
  });
}

function hostEntryAddress(host: any) {
  return String(host?.entryIp || host?.ipv4 || host?.ipv6 || host?.ip || "").trim();
}

function hostPrivateAddress(host: any) {
  return String(host?.tunnelEntryIp || "").trim();
}

function hostIpv6Address(host: any) {
  return String(host?.ipv6 || "").trim();
}

function nextStoredConnectHost(stored: unknown, currentHost: any, previousHost?: any) {
  const value = String(stored || "").trim();
  const currentPrivate = hostPrivateAddress(currentHost);
  const currentIpv6 = hostIpv6Address(currentHost);
  const previousPrivate = hostPrivateAddress(previousHost);
  const previousIpv6 = hostIpv6Address(previousHost);
  const previousPublic = hostEntryAddress(previousHost);
  if (previousPrivate && value === previousPrivate) return currentPrivate || null;
  if (previousIpv6 && value === previousIpv6) return currentIpv6 || null;
  if (previousPublic && value === previousPublic) return null;
  return undefined;
}

export async function syncTunnelsForHostAddress(hostId: number, previousHost?: any) {
  const db = await getDb();
  if (!db) return;
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return;
  const currentHost = await getHostById(id);
  if (!currentHost) return;
  const now = nowDate();

  const directTunnels = await getTunnelsByHost(id);
  for (const tunnel of directTunnels as any[]) {
    if (Number(tunnel.exitHostId || 0) !== id) continue;
    const stored = String(tunnel.connectHost || "").trim();
    const privateAddr = hostPrivateAddress(currentHost);
    const migrated = nextStoredConnectHost(stored, currentHost, previousHost);
    const legacyPrivate = String(tunnel.networkType || "public") === "private" && !stored;
    const nextConnectHost = migrated !== undefined
      ? migrated
      : legacyPrivate
        ? privateAddr || null
        : undefined;
    if (nextConnectHost !== undefined && (stored || null) !== nextConnectHost) {
      await db.update(tunnels).set({
        connectHost: nextConnectHost,
        networkType: nextConnectHost && privateAddr && nextConnectHost === privateAddr ? "private" : "public",
        isRunning: false,
        updatedAt: now,
      } as any).where(eq(tunnels.id, Number(tunnel.id)));
    }
  }

  const hopRows = await db.select().from(tunnelHops).where(eq(tunnelHops.hostId, id));
  for (const hop of hopRows as any[]) {
    const stored = String(hop.connectHost || "").trim();
    const nextConnectHost = nextStoredConnectHost(stored, currentHost, previousHost);
    if (nextConnectHost !== undefined && (stored || null) !== nextConnectHost) {
      await db.update(tunnelHops).set({
        connectHost: nextConnectHost,
      } as any).where(eq(tunnelHops.id, Number(hop.id)));
    }
  }

  const exitRows = await db.select().from(tunnelExitNodes).where(eq(tunnelExitNodes.hostId, id));
  for (const node of exitRows as any[]) {
    const stored = String(node.connectHost || "").trim();
    const nextConnectHost = nextStoredConnectHost(stored, currentHost, previousHost);
    if (nextConnectHost !== undefined && (stored || null) !== nextConnectHost) {
      await db.update(tunnelExitNodes).set({
        connectHost: nextConnectHost,
        updatedAt: now,
      } as any).where(eq(tunnelExitNodes.id, Number(node.id)));
    }
  }
}

export async function clearTunnelTestSnapshot(id: number, options: { clearHistory?: boolean } = {}) {
  const db = await getDb();
  if (!db) return;
  if (options.clearHistory) {
    // Measurements from a previous topology have different labels and are no
    // longer comparable (for example, an exit group changed to a direct exit).
    await db.delete(tunnelLatencyStats).where(eq(tunnelLatencyStats.tunnelId, id));
  }
  await db.update(tunnels).set({
    lastLatencyMs: null,
    lastTestStatus: null,
    lastTestMessage: null,
    lastTestAt: null,
    updatedAt: nowDate(),
  } as any).where(eq(tunnels.id, id));
}

export async function deleteTunnel(id: number) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return { deletedRuleCount: 0, affectedHostIds: [] as number[] };
    const before = await getTunnelById(id).catch(() => undefined);
    const associatedRules = await db
      .select({ id: forwardRules.id, userId: forwardRules.userId, hostId: forwardRules.hostId })
      .from(forwardRules)
      .where(eq(forwardRules.tunnelId, id));
    const baseRuleIds = Array.from(new Set(
      (associatedRules as any[])
        .map((row) => Number(row.id || 0))
        .filter((ruleId) => Number.isInteger(ruleId) && ruleId > 0),
    ));
    const ruleIdSet = new Set<number>(baseRuleIds);
    const affectedUserIdSet = new Set<number>(
      (associatedRules as any[])
        .map((row) => Number(row.userId || 0))
        .filter((userId) => Number.isInteger(userId) && userId > 0),
    );
    const affectedHostIdSet = new Set<number>(
      (associatedRules as any[])
        .map((row) => Number(row.hostId || 0))
        .filter((hostId) => Number.isInteger(hostId) && hostId > 0),
    );
    for (let index = 0; index < baseRuleIds.length; index += 400) {
      const chunk = baseRuleIds.slice(index, index + 400);
      const childRows = await db
        .select({ id: forwardRules.id, userId: forwardRules.userId, hostId: forwardRules.hostId })
        .from(forwardRules)
        .where(inArray(forwardRules.forwardGroupRuleId, chunk));
      for (const child of childRows as any[]) {
        const childRuleId = Number(child.id || 0);
        const childUserId = Number(child.userId || 0);
        const childHostId = Number(child.hostId || 0);
        if (Number.isInteger(childRuleId) && childRuleId > 0) ruleIdSet.add(childRuleId);
        if (Number.isInteger(childUserId) && childUserId > 0) affectedUserIdSet.add(childUserId);
        if (Number.isInteger(childHostId) && childHostId > 0) affectedHostIdSet.add(childHostId);
      }
    }
    const ruleIds = Array.from(ruleIdSet);
    const affectedUserIds = Array.from(affectedUserIdSet);
    for (let index = 0; index < ruleIds.length; index += 400) {
      const chunk = ruleIds.slice(index, index + 400);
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
    const tunnelMemberRows = await db
      .select({ id: forwardGroupMembers.id })
      .from(forwardGroupMembers)
      .where(eq(forwardGroupMembers.tunnelId, id));
    const tunnelMemberIds = Array.from(new Set(
      (tunnelMemberRows as any[])
        .map((row) => Number(row.id || 0))
        .filter((memberId) => Number.isInteger(memberId) && memberId > 0),
    ));
    for (let index = 0; index < tunnelMemberIds.length; index += 400) {
      const chunk = tunnelMemberIds.slice(index, index + 400);
      await db.update(forwardGroups).set({
        activeMemberId: null,
        updatedAt: nowDate(),
      } as any).where(inArray(forwardGroups.activeMemberId, chunk));
    }
    await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.tunnelId, id));
    await db.delete(tunnelExitNodes).where(eq(tunnelExitNodes.tunnelId, id));
    await db.delete(tunnelHops).where(eq(tunnelHops.tunnelId, id));
    await db.delete(tunnelLatencyStats).where(eq(tunnelLatencyStats.tunnelId, id));
    await db.delete(userTunnelPermissions).where(eq(userTunnelPermissions.tunnelId, id));
    await db.delete(forwardGroupMembers).where(eq(forwardGroupMembers.tunnelId, id));
    await db.delete(tunnels).where(eq(tunnels.id, id));
    if (before) {
      await recordConfigAuditEvent({
        resourceType: "tunnel",
        resourceId: id,
        hostId: Number((before as any).entryHostId || 0),
        action: "delete",
        before,
      });
    }
    await afterDatabaseCommit(() => {
      clearLinkAccessScopeCache();
      displayQueries.invalidate();
      if (affectedUserIds.length > 0) dashboardSummaries.clear(affectedUserIds);
      else dashboardSummaries.clear();
    });
    return { deletedRuleCount: ruleIds.length, affectedHostIds: Array.from(affectedHostIdSet) };
  });
}

export async function resetForwardRulesByTunnel(tunnelId: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(forwardRules).set({ isRunning: false, updatedAt: nowDate() }).where(and(
    eq(forwardRules.tunnelId, tunnelId), eq(forwardRules.pendingDelete, false),
  ));
}

function directTunnelEntryRules() {
  return and(
    inArray(forwardRules.forwardType, ["gost", "realm"]),
    eq(forwardRules.pendingDelete, false),
    eq(forwardRules.isForwardGroupTemplate, false),
    isNull(forwardRules.forwardGroupId),
    isNull(forwardRules.forwardGroupRuleId),
    isNull(forwardRules.forwardGroupMemberId),
    sql`NOT EXISTS (SELECT 1 FROM ${forwardGroupMembers} WHERE ${forwardGroupMembers.ruleId} = ${forwardRules.id})`,
  );
}

/** Matches rules bound directly to hostId or via a multi-entry tunnel entry group containing hostId. */
function forwardRuleEntryHostCondition(hostId: number) {
  return sql`(
    ${forwardRules.hostId} = ${hostId}
    OR ${forwardRules.tunnelId} IN (
      SELECT ${tunnels.id}
      FROM ${tunnels}
      WHERE ${tunnels.entryGroupId} IN (
        SELECT ${forwardGroups.id}
        FROM ${forwardGroups}
        INNER JOIN ${forwardGroupMembers} ON ${forwardGroupMembers.groupId} = ${forwardGroups.id}
        WHERE ${forwardGroups.groupMode} = 'entry'
          AND ${forwardGroups.isEnabled} = ${sqlBool(true)}
          AND ${forwardGroupMembers.memberType} = 'host'
          AND ${forwardGroupMembers.hostId} = ${hostId}
          AND ${forwardGroupMembers.isEnabled} = ${sqlBool(true)}
      )
    )
  )`;
}

/** Preserve logical rules when their tunnel moves to a different entry Agent. */
export async function syncTunnelRuleEntryHosts(tunnelId: number, formerHostId?: number) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    const tunnel = await getTunnelById(tunnelId);
    if (!db || !tunnel) return [];
    const entryHostId = Number(tunnel.entryHostId);
    const rules = await db.select().from(forwardRules).where(and(
      directTunnelEntryRules(),
      eq(forwardRules.tunnelId, tunnelId),
      ne(forwardRules.hostId, entryHostId),
      formerHostId === undefined ? undefined : eq(forwardRules.hostId, formerHostId),
      // An additional entry can still serve this tunnel through its entry group.
      sql`NOT EXISTS (
        SELECT 1 FROM ${forwardGroupMembers}
        INNER JOIN ${forwardGroups} ON ${forwardGroups.id} = ${forwardGroupMembers.groupId}
        WHERE ${forwardGroups.id} = ${tunnel.entryGroupId ?? 0}
          AND ${forwardGroups.groupMode} = 'entry'
          AND ${forwardGroupMembers.memberType} = 'host'
          AND ${forwardGroupMembers.hostId} = ${forwardRules.hostId}
      )`,
    )).orderBy(asc(forwardRules.id));
    if (!rules.length) return [];
    const entry = await getHostById(entryHostId);
    if (!entry) return [];
    const policy = portPolicyFrom(entry);
    const entryRules: ForwardRule[] = await getForwardRulesForAgent(entryHostId);
    const affectedHosts = new Set<number>();
    for (const rule of rules) {
      const port = Number(rule.sourcePort);
      const enabled = databaseBool(rule.isEnabled);
      const allowed = isPortAllowedByPolicy(port, policy);
      const overlapsEntryRule = enabled && entryRules.some(candidate => Number(candidate.id) !== Number(rule.id)
        && !databaseBool(candidate.pendingDelete) && databaseBool(candidate.isEnabled) && Number(candidate.sourcePort) === port);
      const reservation = allowed && !overlapsEntryRule && enabled ? await reserveSpecificHostPort({
        hostId: entryHostId,
        port,
        protocol: rule.protocol,
        isUsed: (candidate) => isPortUsedOnHost(entryHostId, candidate, Number(rule.id), rule.protocol),
      }) : null;
      if (!allowed || (enabled && !reservation)) {
        // A historical repair leaves conflicting rules visible in the deletion check.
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
    const affectedHosts = await withKeyedTaskLock(`tunnel:${tunnelId}`, () => syncTunnelRuleEntryHosts(tunnelId, hostId));
    for (const affectedHostId of affectedHosts) pushAgentRefresh(affectedHostId, "tunnel-rule-entry-host-repaired", { urgent: true });
  }
}

export async function updateForwardRuleRuntimeOptionsByTunnel(tunnelId: number, data: Partial<InsertTunnel>) {
  const db = await getDb();
  if (!db) return 0;
  const storedTunnel = await getTunnelById(tunnelId) as any;
  if (!storedTunnel) return 0;
  const tunnel = { ...storedTunnel } as any;
  for (const [key, value] of Object.entries(data || {})) {
    if (value !== undefined) tunnel[key] = value;
  }
  const mode = String(tunnel.mode || "").toLowerCase();
  const justforward = mode === "justforward";
  const rules = await db
    .select({
      id: forwardRules.id,
      protocol: forwardRules.protocol,
      proxyProtocolReceive: forwardRules.proxyProtocolReceive,
      proxyProtocolSend: forwardRules.proxyProtocolSend,
      proxyProtocolExitReceive: forwardRules.proxyProtocolExitReceive,
      proxyProtocolExitSend: forwardRules.proxyProtocolExitSend,
      proxyProtocolVersion: forwardRules.proxyProtocolVersion,
      tcpFastOpen: forwardRules.tcpFastOpen,
      zeroCopy: forwardRules.zeroCopy,
      udpOverTcp: forwardRules.udpOverTcp,
      udpOverTcpPort: forwardRules.udpOverTcpPort,
    })
    .from(forwardRules)
    .where(and(eq(forwardRules.tunnelId, tunnelId), eq(forwardRules.pendingDelete, false)));
  let changedCount = 0;
  for (const rule of rules as any[]) {
    const protocol = String(rule.protocol || "both");
    const tcpSupported = protocol === "tcp" || protocol === "both";
    const udpSupported = protocol === "udp" || protocol === "both";
    const proxyOptions = resolveRuleProxyProtocolOptions(rule, tunnel);
    const desired = {
      ...proxyOptions,
      tcpFastOpen: justforward && tcpSupported && databaseBool(tunnel.tcpFastOpen),
      zeroCopy: false,
      udpOverTcp: justforward && udpSupported && databaseBool(tunnel.udpOverTcp),
      udpOverTcpPort: null,
    };
    const changed = (
      databaseBool(rule.proxyProtocolReceive) !== desired.proxyProtocolReceive
      || databaseBool(rule.proxyProtocolSend) !== desired.proxyProtocolSend
      || databaseBool(rule.proxyProtocolExitReceive) !== desired.proxyProtocolExitReceive
      || databaseBool(rule.proxyProtocolExitSend) !== desired.proxyProtocolExitSend
      || Number(rule.proxyProtocolVersion || 1) !== desired.proxyProtocolVersion
      || databaseBool(rule.tcpFastOpen) !== desired.tcpFastOpen
      || databaseBool(rule.zeroCopy) !== desired.zeroCopy
      || databaseBool(rule.udpOverTcp) !== desired.udpOverTcp
      || rule.udpOverTcpPort != null
    );
    if (!changed) continue;
    await db.update(forwardRules).set({
      ...desired,
      isRunning: false,
      updatedAt: nowDate(),
    } as any).where(eq(forwardRules.id, Number(rule.id)));
    changedCount += 1;
  }
  return changedCount;
}

export async function resetAgentRuntimeStateForHost(hostId: number) {
  const id = Number(hostId);
  if (!Number.isFinite(id) || id <= 0) return;
  const db = await getDb();
  if (!db) return;
  const now = Math.floor(Date.now() / 1000);

  await executeRaw(
    `UPDATE ${quoteIdentifier("tunnels")}
     SET ${quoteIdentifier("isRunning")} = ?, ${quoteIdentifier("updatedAt")} = ?
     WHERE ${quoteIdentifier("isRunning")} = ?
       AND (
         ${quoteIdentifier("entryHostId")} = ?
         OR ${quoteIdentifier("exitHostId")} = ?
         OR ${quoteIdentifier("id")} IN (
           SELECT ${quoteIdentifier("tunnelId")}
           FROM ${quoteIdentifier("tunnel_hops")}
           WHERE ${quoteIdentifier("hostId")} = ?
         )
         OR ${quoteIdentifier("id")} IN (
           SELECT ${quoteIdentifier("tunnelId")}
           FROM ${quoteIdentifier("tunnel_exit_nodes")}
           WHERE ${quoteIdentifier("hostId")} = ?
         )
         OR ${quoteIdentifier("entryGroupId")} IN (
           SELECT g.${quoteIdentifier("id")}
           FROM ${quoteIdentifier("forward_groups")} g
           INNER JOIN ${quoteIdentifier("forward_group_members")} m ON m.${quoteIdentifier("groupId")} = g.${quoteIdentifier("id")}
           WHERE g.${quoteIdentifier("groupMode")} = ?
             AND g.${quoteIdentifier("isEnabled")} = ?
             AND m.${quoteIdentifier("memberType")} = ?
             AND m.${quoteIdentifier("hostId")} = ?
             AND m.${quoteIdentifier("isEnabled")} = ?
         )
       )`,
    [boolValue(false), now, boolValue(true), id, id, id, id, "entry", boolValue(true), "host", id, boolValue(true)],
  );

  await executeRaw(
    `UPDATE ${quoteIdentifier("forward_rules")}
     SET ${quoteIdentifier("isRunning")} = ?, ${quoteIdentifier("updatedAt")} = ?
     WHERE ${quoteIdentifier("isRunning")} = ?
       AND (
         ${quoteIdentifier("hostId")} = ?
         OR ${quoteIdentifier("tunnelId")} IN (
           SELECT ${quoteIdentifier("id")}
           FROM ${quoteIdentifier("tunnels")}
           WHERE ${quoteIdentifier("entryHostId")} = ?
             OR ${quoteIdentifier("exitHostId")} = ?
             OR ${quoteIdentifier("id")} IN (
               SELECT ${quoteIdentifier("tunnelId")}
               FROM ${quoteIdentifier("tunnel_hops")}
               WHERE ${quoteIdentifier("hostId")} = ?
             )
             OR ${quoteIdentifier("id")} IN (
               SELECT ${quoteIdentifier("tunnelId")}
               FROM ${quoteIdentifier("tunnel_exit_nodes")}
               WHERE ${quoteIdentifier("hostId")} = ?
             )
             OR ${quoteIdentifier("entryGroupId")} IN (
               SELECT g.${quoteIdentifier("id")}
               FROM ${quoteIdentifier("forward_groups")} g
               INNER JOIN ${quoteIdentifier("forward_group_members")} m ON m.${quoteIdentifier("groupId")} = g.${quoteIdentifier("id")}
               WHERE g.${quoteIdentifier("groupMode")} = ?
                 AND g.${quoteIdentifier("isEnabled")} = ?
                 AND m.${quoteIdentifier("memberType")} = ?
                 AND m.${quoteIdentifier("hostId")} = ?
                 AND m.${quoteIdentifier("isEnabled")} = ?
             )
         )
       )`,
    [boolValue(false), now, boolValue(true), id, id, id, id, id, "entry", boolValue(true), "host", id, boolValue(true)],
  );
}

export async function disableForwardRulesByTunnel(tunnelId: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(forwardRules).set({
    isEnabled: false,
    isRunning: false,
    disabledByTunnel: true,
    updatedAt: nowDate(),
  }).where(and(
    eq(forwardRules.tunnelId, tunnelId),
    eq(forwardRules.pendingDelete, false),
    or(
      eq(forwardRules.isEnabled, true),
      eq(forwardRules.disabledByGroup, true),
      eq(forwardRules.disabledByTunnel, true),
    ),
  ));
}

async function isForwardGroupRuntimeEnabled(groupId: number) {
  const db = await getDb();
  if (!db || groupId <= 0) return true;
  const group = (await db.select({
    isEnabled: forwardGroups.isEnabled,
    groupMode: forwardGroups.groupMode,
    entryGroupId: forwardGroups.entryGroupId,
  }).from(forwardGroups).where(eq(forwardGroups.id, groupId)).limit(1))[0] as any;
  if (!group || !databaseBool(group.isEnabled)) return false;
  if (String(group.groupMode || "") !== "chain" || Number(group.entryGroupId || 0) <= 0) return true;
  const entryGroup = (await db.select({
    isEnabled: forwardGroups.isEnabled,
    groupMode: forwardGroups.groupMode,
  }).from(forwardGroups).where(eq(forwardGroups.id, Number(group.entryGroupId))).limit(1))[0] as any;
  return databaseBool(entryGroup?.isEnabled) && String(entryGroup.groupMode || "") === "entry";
}

async function canRestoreForwardRuleAfterTunnel(rule: any) {
  if (databaseBool(rule.disabledByUser) || databaseBool(rule.disabledByGroup) || String(rule.protocolBlockReason || "").trim()) return false;
  const groupId = Number(rule.forwardGroupId || 0);
  if (groupId > 0 && !(await isForwardGroupRuntimeEnabled(groupId))) return false;

  const db = await getDb();
  if (!db) return false;
  const templateId = Number(rule.forwardGroupRuleId || 0);
  if (templateId > 0) {
    const template = (await db.select({
      isEnabled: forwardRules.isEnabled,
      pendingDelete: forwardRules.pendingDelete,
      disabledByGroup: forwardRules.disabledByGroup,
      disabledByUser: forwardRules.disabledByUser,
      protocolBlockReason: forwardRules.protocolBlockReason,
    }).from(forwardRules).where(eq(forwardRules.id, templateId)).limit(1))[0] as any;
    if (
      !template
      || databaseBool(template.pendingDelete)
      || !databaseBool(template.isEnabled)
      || databaseBool(template.disabledByGroup)
      || databaseBool(template.disabledByUser)
      || String(template.protocolBlockReason || "").trim()
    ) return false;
  }

  const memberId = Number(rule.forwardGroupMemberId || 0);
  if (memberId > 0) {
    const member = (await db.select({ isEnabled: forwardGroupMembers.isEnabled })
      .from(forwardGroupMembers)
      .where(eq(forwardGroupMembers.id, memberId))
      .limit(1))[0] as any;
    if (!databaseBool(member?.isEnabled)) return false;
  }
  return true;
}

export async function restoreForwardRulesByTunnel(tunnelId: number) {
  const db = await getDb();
  if (!db) return;
  const rules = await db.select().from(forwardRules).where(and(
    eq(forwardRules.tunnelId, tunnelId),
    eq(forwardRules.pendingDelete, false),
    or(
      eq(forwardRules.disabledByTunnel, true),
      and(
        sql`${forwardRules.forwardGroupRuleId} IS NOT NULL`,
        eq(forwardRules.isEnabled, false),
      ),
    ),
  ));
  for (const rule of rules as any[]) {
    const isEnabled = await canRestoreForwardRuleAfterTunnel(rule);
    await db.update(forwardRules).set({
      isEnabled,
      disabledByTunnel: false,
      isRunning: false,
      updatedAt: nowDate(),
    }).where(eq(forwardRules.id, Number(rule.id)));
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
  const excludedIds = Array.from(new Set(excludeRuleIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)));
  const excludeRulesSql = excludedIds.length > 0
    ? sql`${forwardRules.id} NOT IN (${sql.join(excludedIds.map((id) => sql`${id}`), sql`, `)})`
    : undefined;
  const excludeMappingsSql = excludedIds.length > 0
    ? sql`${forwardRuleTunnelExits.ruleId} NOT IN (${sql.join(excludedIds.map((id) => sql`${id}`), sql`, `)})`
    : undefined;
  const host = await getHostById(exitHostId) as any;
  // Exit ports must always satisfy the host's NAT policy.  The optional
  // preferred range (normally supplied by a tunnel) is an additional
  // restriction, not a replacement for the host policy.  In particular,
  // legacy rows may contain 0 for an unset range; passing that value through
  // used to turn a restricted host into an unrestricted 20k-65k allocation.
  const policy = combineHostPortPolicyWithRange(host, preferredStart, preferredEnd);
  const usedRuleConds: any[] = [
    forwardRuleEntryHostCondition(exitHostId),
    eq(forwardRules.isForwardGroupTemplate, false),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ];
  if (excludeRulesSql) usedRuleConds.push(excludeRulesSql);
  const usedExitConds: any[] = [
    eq(tunnels.exitHostId, exitHostId),
    notInArray(tunnels.mode, ["justforward", ...SHARED_GOST_LISTENER_MODES]),
    eq(forwardRules.isForwardGroupTemplate, false),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ];
  if (excludeRulesSql) usedExitConds.push(excludeRulesSql);
  const usedMappedExitConds: any[] = [
    eq(forwardRuleTunnelExits.exitHostId, exitHostId),
    notInArray(tunnels.mode, ["justforward", ...SHARED_GOST_LISTENER_MODES]),
  ];
  if (excludeMappingsSql) usedMappedExitConds.push(excludeMappingsSql);
  const [
    usedRulePorts,
    usedTunnelPorts,
    usedTunnelMimicPorts,
    usedReversePorts,
    usedExtraTunnelPorts,
    usedExtraTunnelMimicPorts,
    usedHopPorts,
    usedHopMimicPorts,
    usedExitPorts,
    usedMappedExitPorts,
  ] = await Promise.all([
    db.select({ port: forwardRules.sourcePort }).from(forwardRules).where(and(...usedRuleConds)),
    db.select({ port: tunnels.listenPort }).from(tunnels).where(eq(tunnels.exitHostId, exitHostId)),
    db.select({ port: tunnels.mimicPort }).from(tunnels).where(eq(tunnels.exitHostId, exitHostId)),
    db.select({ port: tunnels.reverseListenPort }).from(tunnels)
      .where(and(eq(tunnels.entryHostId, exitHostId), eq(tunnels.connectionDirection, "reverse"))),
    db.select({ port: tunnelExitNodes.listenPort }).from(tunnelExitNodes).where(eq(tunnelExitNodes.hostId, exitHostId)),
    db.select({ port: tunnelExitNodes.mimicPort }).from(tunnelExitNodes).where(eq(tunnelExitNodes.hostId, exitHostId)),
    db.select({ port: tunnelHops.listenPort }).from(tunnelHops).where(eq(tunnelHops.hostId, exitHostId)),
    db.select({ port: tunnelHops.mimicPort }).from(tunnelHops).where(eq(tunnelHops.hostId, exitHostId)),
    db.select({ port: forwardRules.tunnelExitPort })
      .from(forwardRules)
      .innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
      .where(and(...usedExitConds)),
    db.select({ port: forwardRuleTunnelExits.tunnelExitPort })
      .from(forwardRuleTunnelExits)
      .innerJoin(forwardRules, eq(forwardRuleTunnelExits.ruleId, forwardRules.id))
      .innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
      .where(and(...usedMappedExitConds)),
  ]);
  const used = new Set<number>();
  reservedPorts.forEach((port) => {
    const n = Number(port);
    if (Number.isInteger(n) && n > 0) used.add(n);
  });
  usedRulePorts.forEach((r: any) => used.add(Number(r.port)));
  usedTunnelPorts.forEach((r: any) => used.add(Number(r.port)));
  usedTunnelMimicPorts.forEach((r: any) => used.add(Number(r.port)));
  usedReversePorts.forEach((r: any) => used.add(Number(r.port)));
  usedExtraTunnelPorts.forEach((r: any) => used.add(Number(r.port)));
  usedExtraTunnelMimicPorts.forEach((r: any) => used.add(Number(r.port)));
  usedHopPorts.forEach((r: any) => used.add(Number(r.port)));
  usedHopMimicPorts.forEach((r: any) => used.add(Number(r.port)));
  usedExitPorts.forEach((r: any) => {
    if (r.port != null) used.add(Number(r.port));
  });
  usedMappedExitPorts.forEach((r: any) => {
    if (r.port != null) used.add(Number(r.port));
  });
  await appendExternallyOccupiedPortsOnHost(db, used, {
    hostId: exitHostId,
    excludedRuleIds: excludedIds,
    excludedTunnelId: sameTunnelResource !== undefined ? 0 : Number(excludeTunnelId || 0),
    excludeRuleExitPorts: true,
    listenerExemptions: sameTunnelResource === undefined
      ? undefined
      : normalizeTunnelListenerExemptions(sameTunnelResource),
    protocol,
  });
  return pickAvailablePort(policy, used, { start: 20000, end: 65535 }, { sequential: await isSequentialPortAllocationEnabled() });
}

export async function reserveLocalTunnelExitPort(hostId: number, current?: any) {
  const protocol = "both";
  const host = await getHostById(hostId) as any;
  const policy = portPolicyFrom(host);
  const sameEndpoint = Number(current?.exitHostId) === hostId;
  const currentPort = sameEndpoint ? Number(current.listenPort || 0) : 0;
  if (currentPort > 0 && isPortAllowedByPolicy(currentPort, policy)) {
    const reservation = await reserveSpecificHostPort({
      hostId, port: currentPort, protocol,
      isUsed: (port) => isPortUsedOnHost(hostId, port, undefined, protocol, Number(current.id)),
    });
    if (reservation) return reservation;
  }
  return reserveAvailableHostPort({
    hostId, protocol,
    findPort: async (processReservedPorts) => {
      const used = await getUsedPortsOnHost(hostId, undefined, protocol);
      for (const port of processReservedPorts) used.add(port);
      return pickAvailablePort(policy, used, { start: 20000, end: 65535 }, { sequential: await isSequentialPortAllocationEnabled() });
    },
    isUsed: (port) => isPortUsedOnHost(hostId, port, undefined, protocol),
  });
}

/**
 * Reserve a tunnel exit port while enforcing the destination Agent's port
 * policy.  Existing tunnel rows are deliberately treated as a preference:
 * an out-of-policy value (for example a stale high port after moving to a
 * NAT-only host) is discarded and replaced with a valid allocation.
 */
export async function reserveTunnelExitPort(options: {
  hostId: number;
  preferredStart?: number | null;
  preferredEnd?: number | null;
  currentPort?: unknown;
  reservedPorts?: number[];
  excludeRuleIds?: number | number[];
  /**
   * A primary tunnel rule may intentionally reuse the listener owned by the
   * same tunnel.  This must be opt-in: secondary rules and extra-exit
   * mappings must treat that listener as occupied, otherwise a stale mapping
   * can silently bind on top of the tunnel service.
  */
  allowSameTunnelListener?: boolean;
  /**
   * Optional precise resource to exempt while replacing an existing row.
   * `allowSameTunnelListener` remains as a backwards-compatible shorthand
   * for the primary tunnel listener.
   */
  sameTunnelResource?: TunnelListenerExemptionInput;
  excludeTunnelId?: number;
  protocol?: unknown;
}): Promise<HostPortReservation | null> {
  const hostId = Number(options.hostId || 0);
  if (!Number.isInteger(hostId) || hostId <= 0) return null;
  const host = await getHostById(hostId) as any;
  if (!host) return null;
  const preferredStart = options.preferredStart;
  const preferredEnd = options.preferredEnd;
  const hasPreferredRange = Number.isInteger(Number(preferredStart))
    && Number.isInteger(Number(preferredEnd))
    && Number(preferredStart) >= 1
    && Number(preferredEnd) <= 65535
    && Number(preferredStart) <= Number(preferredEnd);
  const policy = combineHostPortPolicyWithRange(host, preferredStart, preferredEnd);
  const protocol = options.protocol ?? "both";
  const currentPort = Number(options.currentPort || 0);
  const reservedPorts = Array.isArray(options.reservedPorts) ? options.reservedPorts : [];
  const excludeRuleIds = options.excludeRuleIds;
  // When a caller is repairing/reusing a tunnel listener, exempt only that
  // exact listener row.  Excluding the whole tunnel would also hide its
  // other listeners/mimic ports and can create a same-tunnel collision.
  const sameTunnelListener = options.sameTunnelResource !== undefined
    ? normalizeTunnelListenerExemptions(options.sameTunnelResource)
    : (options.allowSameTunnelListener
      && Number(options.excludeTunnelId || 0) > 0
      && currentPort > 0
      ? [{ tunnelId: Number(options.excludeTunnelId), port: currentPort, kind: "primary" as const }]
      : undefined);
  const explicitlyReserved = new Set(reservedPorts
    .map((port) => Number(port))
    .filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535));
  const isUsed = (port: number) => isPortUsedOnHost(
    hostId,
    port,
    excludeRuleIds,
    protocol,
    // A tunnel id by itself is not a sufficient ownership identity when a
    // tunnel has multiple listeners (primary, extra exits and hops).  The
    // generic allocator therefore never applies the legacy "exclude the
    // whole tunnel" shortcut.  Reuse is allowed only through the precise
    // `sameTunnelResource` descriptor above; callers that need a same-tunnel
    // exemption must provide that descriptor explicitly.
    undefined,
    true,
    sameTunnelListener,
  );

  // Reuse a stored port only when it still belongs to the effective policy.
  // An invalid old value is intentionally not returned as a hard conflict;
  // callers can transparently repair it by taking the allocation path below.
  if (currentPort > 0
    && !explicitlyReserved.has(currentPort)
    && isPortAllowedByPolicy(currentPort, policy)) {
    const preserved = await reserveSpecificHostPort({
      hostId,
      port: currentPort,
      protocol,
      isUsed,
    });
    if (preserved) return preserved;
  }

  return reserveAvailableHostPort({
    hostId,
    protocol,
    findPort: (processReservedPorts) => findAvailableTunnelExitPort(
      hostId,
      hasPreferredRange ? Number(preferredStart) : undefined,
      hasPreferredRange ? Number(preferredEnd) : undefined,
      [...reservedPorts, ...processReservedPorts],
      Array.isArray(excludeRuleIds) ? excludeRuleIds : excludeRuleIds == null ? [] : [Number(excludeRuleIds)],
      protocol,
      sameTunnelListener,
    ),
    isUsed,
  });
}

/**
 * Reserve a tunnel's shared listener port while treating the tunnel's own
 * rows as self-owned.  This is useful when repairing legacy data after an
 * Agent NAT policy changes: a stale listener is only a preference, and a new
 * in-policy port can be selected without making the caller manually duplicate
 * the rule/mapping exclusion logic.
 */
export async function reserveTunnelListenerPort(
  tunnelInput: any,
  options: {
    hostId?: number;
    currentPort?: unknown;
    reservedPorts?: number[];
    excludeRuleIds?: number | number[];
    protocol?: unknown;
  } = {},
): Promise<HostPortReservation | null> {
  const tunnelId = Number(tunnelInput?.id || 0);
  const hostId = Number(options.hostId || tunnelInput?.exitHostId || 0);
  if (!Number.isInteger(hostId) || hostId <= 0) return null;
  let excludeRuleIds = options.excludeRuleIds;
  if (excludeRuleIds == null && tunnelId > 0) {
    const db = await getDb();
    if (db) {
      // Nginx's first active rule can share its listener; other Nginx rules
      // still reserve independent ports. GOST rule exit fields are endpoint
      // references and are excluded from occupancy queries altogether.
      const rows = await db.select({
        id: forwardRules.id,
        isEnabled: forwardRules.isEnabled,
        pendingDelete: forwardRules.pendingDelete,
        isForwardGroupTemplate: forwardRules.isForwardGroupTemplate,
        forwardType: forwardRules.forwardType,
      })
        .from(forwardRules)
        .where(eq(forwardRules.tunnelId, tunnelId));
      const primaryId = (rows as any[])
        .filter((row) => (
          !databaseBool(row.pendingDelete)
          && !databaseBool(row.isForwardGroupTemplate)
          && databaseBool(row.isEnabled)
          && String(row.forwardType || "").trim().toLowerCase() === "gost"
        ))
        .map((row) => Number(row.id || 0))
        .filter((id) => Number.isInteger(id) && id > 0)
        .sort((left, right) => left - right)[0];
      excludeRuleIds = primaryId ? [primaryId] : [];
    }
  }
  const host = await getHostById(hostId) as any;
  const listenerPort = Number(options.currentPort ?? tunnelInput?.listenPort ?? 0);
  let sameTunnelResource: TunnelListenerExemptionInput | undefined;
  if (tunnelId > 0 && listenerPort > 0) {
    const resources: TunnelListenerExemption[] = [{
      tunnelId,
      port: listenerPort,
      kind: "primary",
      resourceId: tunnelId,
    }];
    // A multi-hop tunnel persists the final hop as a mirror of the primary
    // listener. Exempt that exact hop row as well; exempting the whole
    // tunnel would incorrectly hide unrelated extra/hop listeners.
    const finalHop = (await getTunnelHops(tunnelId))
      .filter((hop: any) => Number(hop?.hostId || 0) === hostId)
      .sort((left: any, right: any) => Number(right?.seq || 0) - Number(left?.seq || 0))[0];
    if (finalHop
      && Number(finalHop.listenPort || 0) === listenerPort
      && Number(finalHop.id || 0) > 0) {
      resources.push({
        tunnelId,
        port: listenerPort,
        kind: "hop",
        resourceId: Number(finalHop.id),
      });
    }
    sameTunnelResource = resources;
  }
  return reserveTunnelExitPort({
    hostId,
    preferredStart: host?.portRangeStart,
    preferredEnd: host?.portRangeEnd,
    currentPort: listenerPort,
    reservedPorts: options.reservedPorts,
    excludeRuleIds,
    // The listener belongs to this tunnel.  Without this opt-in the generic
    // exit-port helper sees the tunnel's own listen row as a conflict and
    // reallocates a new port on every update that omits listenPort.
    allowSameTunnelListener: true,
    sameTunnelResource,
    excludeTunnelId: tunnelId > 0 ? tunnelId : undefined,
    protocol: options.protocol ?? "both",
  });
}

/**
 * Ensure a persisted tunnel listener still belongs to the destination Agent's
 * effective port policy.  Tunnel rows can outlive a NAT range change (and
 * older releases could save a high, unrestricted port).  Callers that create
 * a rule must repair the tunnel row first; changing only the rule's
 * `tunnelExitPort` would leave an nginx-stream listener on the old port while
 * the rule points at the new one.
 *
 * The returned reservation is intentionally kept by the caller until its
 * related rule/tunnel write has completed.  This closes the small race in
 * which another concurrent allocator could claim the repaired listener.
 */
export async function ensureTunnelListenerPortPolicy(
  tunnelInput: any,
  options: {
    hostId?: number;
    currentPort?: unknown;
    excludeRuleIds?: number | number[];
    protocol?: unknown;
    syncSharedPrimaryRule?: boolean;
  } = {},
): Promise<{
  tunnel: any;
  port: number;
  changed: boolean;
  reservation: HostPortReservation;
} | null> {
  const tunnelId = Number(tunnelInput?.id || 0);
  if (!Number.isInteger(tunnelId) || tunnelId <= 0) return null;
  const currentTunnel = await getTunnelById(tunnelId) || tunnelInput;
  const hostId = Number(options.hostId || currentTunnel?.exitHostId || 0);
  if (!Number.isInteger(hostId) || hostId <= 0) return null;
  const currentPort = Number(options.currentPort ?? currentTunnel?.listenPort ?? 0);
  const reservation = await reserveTunnelListenerPort(currentTunnel, {
    hostId,
    currentPort,
    excludeRuleIds: options.excludeRuleIds,
    protocol: options.protocol ?? "both",
  });
  if (!reservation) return null;

  const nextPort = Number(reservation.port);
  const changed = nextPort !== currentPort
    || Number(currentTunnel?.exitHostId || 0) !== hostId;
  const syncSharedPrimaryRule = options.syncSharedPrimaryRule ?? usesSharedTunnelPrimaryListener(currentTunnel);
  try {
    if (changed) {
      await updateTunnel(tunnelId, {
        listenPort: nextPort,
        // A listener repair invalidates the previous runtime state.  The
        // normal refresh path will reapply the tunnel and its rules.
        isRunning: false,
      } as any);
      await syncTunnelListenerPortReferences(tunnelId, nextPort, {
        syncSharedPrimaryRule,
        hostId,
      });
    }
    // Keep the object consumed by the current request in sync with the row we
    // just repaired; otherwise the subsequent rule allocation would still
    // use the stale listener value.
    tunnelInput.listenPort = nextPort;
    if (Number(tunnelInput.exitHostId || 0) === hostId) tunnelInput.exitHostId = hostId;
    return {
      tunnel: tunnelInput,
      port: nextPort,
      changed,
      reservation,
    };
  } catch (error) {
    reservation.release();
    throw error;
  }
}

/**
 * Keep the persisted references that share a tunnel listener in sync after a
 * listener repair. The final multi-hop row always follows the tunnel
 * listener. The Agent also uses the listener for the lowest-id active GOST
 * rule (for every GOST transport, plus nginx_stream), so that primary rule
 * must follow it as well.
 */
export async function syncTunnelListenerPortReferences(
  tunnelIdValue: number,
  listenPortValue: number,
  options: { syncSharedPrimaryRule?: boolean; hostId?: number } = {},
) {
  const tunnelId = Number(tunnelIdValue || 0);
  const listenPort = Number(listenPortValue || 0);
  const db = await getDb();
  if (!db || !Number.isInteger(tunnelId) || tunnelId <= 0 || !Number.isInteger(listenPort) || listenPort <= 0) return;

  const hops = await db.select({ id: tunnelHops.id, seq: tunnelHops.seq, hostId: tunnelHops.hostId })
    .from(tunnelHops)
    .where(eq(tunnelHops.tunnelId, tunnelId))
    .orderBy(desc(tunnelHops.seq));
  const finalHop = hops[0];
  if (finalHop && (!options.hostId || Number(finalHop.hostId) === Number(options.hostId))) {
    await db.update(tunnelHops).set({ listenPort } as any)
      .where(eq(tunnelHops.id, Number(finalHop.id)));
  }

  if (!options.syncSharedPrimaryRule) return;
  const rules = await db.select({
    id: forwardRules.id,
    isEnabled: forwardRules.isEnabled,
    pendingDelete: forwardRules.pendingDelete,
    isForwardGroupTemplate: forwardRules.isForwardGroupTemplate,
    forwardType: forwardRules.forwardType,
  }).from(forwardRules).where(eq(forwardRules.tunnelId, tunnelId));
  const tunnel = await getTunnelById(tunnelId);
  const sharedGost = usesSharedGostTunnelListener(tunnel);
  const eligible = (rules as any[])
    .filter((rule) => !databaseBool(rule.pendingDelete)
      && !databaseBool(rule.isForwardGroupTemplate)
      && (sharedGost || databaseBool(rule.isEnabled))
      && String(rule.forwardType || "").trim().toLowerCase() === "gost")
    .sort((left, right) => Number(left.id) - Number(right.id));
  for (const rule of sharedGost ? eligible : eligible.slice(0, 1)) {
    await db.update(forwardRules).set({
      tunnelExitPort: listenPort, isRunning: false, updatedAt: nowDate(),
    } as any).where(eq(forwardRules.id, Number(rule.id)));
  }
}

/**
 * Revalidate the primary exit-port fields after a tunnel endpoint changes.
 *
 * `tunnelExitPort` is persisted on the entry rule, but it is a listener on
 * the tunnel's exit Agent.  Moving a tunnel to another Agent (or repairing
 * its listener after a NAT policy change) therefore makes the old value only
 * a preference.  Keep disabled, pending-delete and template rows untouched;
 * they are not part of the Agent data plane and rotating them can create
 * surprising conflicts when they are restored later.
 *
 * Every GOST rule follows the shared tunnel endpoint. Nginx Stream keeps its
 * first-rule listener and independent secondary ports. Extra endpoint mappings
 * are reconciled separately.
 */
export async function reconcileTunnelRulePrimaryExitPorts(
  tunnelInput: any,
  options: {
    hostId?: number;
    listenPort?: number;
    /**
     * Reservations held by the surrounding tunnel update. The primary
     * managed GOST/Nginx rule may reuse the tunnel listener reservation;
     * all other rules must treat those ports as occupied while they are
     * allocated.  Reservations acquired by this helper are released here,
     * while caller-owned reservations remain held until its transaction ends.
     */
    reservations?: readonly HostPortReservation[];
  } = {},
) {
  const tunnelId = Number(tunnelInput?.id || 0);
  if (!Number.isInteger(tunnelId) || tunnelId <= 0) return { processed: 0, changed: 0 };
  const tunnel = await getTunnelById(tunnelId) || tunnelInput;
  if (!tunnel || !tunnelRuleNeedsExitPort(tunnel)) return { processed: 0, changed: 0 };
  const hostId = Number(options.hostId || tunnel?.exitHostId || 0);
  const listenPort = Number(options.listenPort ?? tunnel?.listenPort ?? 0);
  if (!Number.isInteger(hostId) || hostId <= 0) return { processed: 0, changed: 0 };
  const host = await getHostById(hostId) as any;
  if (!host) return { processed: 0, changed: 0 };
  const rules = (await getForwardRulesByTunnel(tunnelId) as any[])
    .filter((rule) => (
      rule
      && !databaseBool(rule.pendingDelete)
      && !databaseBool(rule.isForwardGroupTemplate)
      && databaseBool(rule.isEnabled)
      && String(rule.forwardType || "").trim().toLowerCase() === "gost"
    ))
    .sort((left, right) => Number(left.id || 0) - Number(right.id || 0));
  if (rules.length === 0) return { processed: 0, changed: 0 };

  if (usesSharedGostTunnelListener(tunnel)) {
    if (listenPort <= 0) throw new Error("隧道缺少有效的出口中继端口");
    let changed = 0;
    const database = await getDb();
    for (const rule of rules) {
      if (Number(rule.tunnelExitPort || 0) === listenPort) continue;
      await database!.update(forwardRules).set({
        tunnelExitPort: listenPort, isRunning: false, updatedAt: nowDate(),
      } as any).where(eq(forwardRules.id, Number(rule.id)));
      changed++;
    }
    return { processed: rules.length, changed };
  }

  const activeRuleIds = rules.map((rule) => Number(rule.id || 0)).filter((id) => id > 0);
  const sharedPrimaryId = usesSharedTunnelPrimaryListener(tunnel) ? activeRuleIds[0] || 0 : 0;
  const reservedPorts: number[] = [];
  const heldReservations: HostPortReservation[] = [];
  const callerReservations = Array.isArray(options.reservations)
    ? options.reservations
    : [];
  // Keep ports acquired by the enclosing tunnel update visible to the
  // allocator even though they are not persisted until the transaction is
  // committed.  This prevents a secondary rule from selecting a newly
  // allocated listener/extra endpoint.
  for (const reservation of callerReservations) {
    if (Number(reservation?.hostId) !== hostId) continue;
    const port = Number(reservation?.port || 0);
    if (Number.isInteger(port) && port >= 1 && port <= 65535 && !reservedPorts.includes(port)) {
      reservedPorts.push(port);
    }
  }
  let changed = 0;
  const db = await getDb();
  if (!db) return { processed: 0, changed: 0 };

  try {
    for (const rule of rules) {
      const ruleId = Number(rule.id || 0);
      if (!Number.isInteger(ruleId) || ruleId <= 0) continue;
      const isSharedPrimary = sharedPrimaryId > 0 && ruleId === sharedPrimaryId;
      const previousPort = Number(rule.tunnelExitPort || 0);
      const preferredPort = isSharedPrimary ? listenPort : previousPort;
      if (isSharedPrimary && preferredPort <= 0) {
        throw new Error("隧道缺少有效的出口中继端口");
      }

      // A tunnel update may already hold the listener reservation. Reusing it
      // for the shared primary avoids a false "port busy" result and keeps the
      // reservation alive until the enclosing transaction has written every
      // related row.  Only the exact listener port is reusable; extra/hop
      // reservations must remain conflicts for rule-level allocations.
      const callerListenerReservation = isSharedPrimary
        ? callerReservations.find((reservation) => (
          Number(reservation?.hostId) === hostId
          && Number(reservation?.port) === preferredPort
        ))
        : undefined;
      let reservation: HostPortReservation | null = callerListenerReservation || null;
      if (!reservation) {
        reservation = await reserveTunnelExitPort({
          hostId,
          preferredStart: host.portRangeStart,
          preferredEnd: host.portRangeEnd,
          currentPort: preferredPort,
          reservedPorts,
          excludeRuleIds: activeRuleIds,
          // Only the shared primary may share the tunnel listener. The exact
          // resource descriptor prevents an extra/hop listener in the same
          // tunnel from being mistaken for the primary socket.
          ...(isSharedPrimary
            ? {
              sameTunnelResource: {
                tunnelId,
                port: preferredPort,
                kind: "primary" as const,
                resourceId: tunnelId,
              },
              allowSameTunnelListener: true,
            }
            : {}),
          excludeTunnelId: tunnelId,
          protocol: "both",
        });
      }
      if (!reservation) {
        throw new Error(`出口 Agent ${host.name || hostId} 已无可用隧道端口`);
      }
      if (!callerListenerReservation) heldReservations.push(reservation);
      const nextPort = Number(reservation.port);
      if (!reservedPorts.includes(nextPort)) reservedPorts.push(nextPort);

      // For shared primary runtimes the tunnel listener is authoritative. Never accept
      // a fallback allocation here: that would make the rule point at a port
      // where the tunnel runtime is not listening.
      if (isSharedPrimary && nextPort !== preferredPort) {
        throw new Error(`隧道监听端口 ${preferredPort} 无法复用`);
      }
      if (nextPort === previousPort) continue;
      await db.update(forwardRules).set({
        tunnelExitPort: nextPort,
        isRunning: false,
        updatedAt: nowDate(),
      } as any).where(eq(forwardRules.id, ruleId));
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
  const rows = await db.select({ id: tunnels.id }).from(tunnels).where(and(
    eq(tunnels.exitHostId, exitHostId),
    sql`(${tunnels.listenPort} = ${listenPort} OR ${tunnels.mimicPort} = ${listenPort})`,
  ));
  const extraRows = await db.select({ tunnelId: tunnelExitNodes.tunnelId }).from(tunnelExitNodes).where(and(
    eq(tunnelExitNodes.hostId, exitHostId),
    sql`(${tunnelExitNodes.listenPort} = ${listenPort} OR ${tunnelExitNodes.mimicPort} = ${listenPort})`,
  ));
  const hopRows = await db.select({ tunnelId: tunnelHops.tunnelId }).from(tunnelHops).where(and(
    eq(tunnelHops.hostId, exitHostId),
    sql`(${tunnelHops.listenPort} = ${listenPort} OR ${tunnelHops.mimicPort} = ${listenPort})`,
  ));
  const reverseRows = await db.select({ id: tunnels.id }).from(tunnels).where(and(
    eq(tunnels.entryHostId, exitHostId), eq(tunnels.reverseListenPort, listenPort), eq(tunnels.connectionDirection, "reverse"),
  ));
  if (
    [...rows, ...reverseRows].some((row: any) => Number(row.id) !== Number(excludeTunnelId))
    || extraRows.some((row: any) => row.tunnelId !== excludeTunnelId)
    || hopRows.some((row: any) => row.tunnelId !== excludeTunnelId)
  ) {
    return true;
  }
  return isPortExternallyBlockedOnHost(db, {
    hostId: exitHostId,
    port: listenPort,
    excludedRuleIds: [],
    excludedTunnelId: Number(excludeTunnelId || 0),
    excludeRuleExitPorts: true,
    protocol: "both",
  });
}

export async function updateTunnelRunningStatus(id: number, isRunning: boolean) {
  const db = await getDb();
  if (!db) return;
  await db.update(tunnels).set({ isRunning, updatedAt: nowDate() }).where(eq(tunnels.id, id));
}

export async function updateTunnelTestResult(id: number, data: {
  status: string;
  latencyMs?: number | null;
  message?: string | null;
}) {
  const db = await getDb();
  if (!db) return;
  const updates: any = {
    lastTestStatus: data.status,
    lastTestMessage: data.message ?? null,
    lastTestAt: nowDate(),
    updatedAt: nowDate(),
  };
  if (data.status !== "pending" && data.status !== "running") {
    updates.lastLatencyMs = data.latencyMs ?? null;
  }
  await db.update(tunnels).set(updates).where(eq(tunnels.id, id));
}

function protocolConflictCondition(_protocol: unknown) {
  // Agent runtime state and cleanup are keyed by listen port. Treat a port as
  // one rule identity even when the operating system could bind TCP and UDP
  // separately, otherwise the two rules overwrite each other's local state.
  return null;
}

type SelfOwnedHostPorts = {
  tcp: Set<number>;
  udp: Set<number>;
};

async function collectSelfOwnedPortsOnHost(
  db: any,
  options: {
    hostId: number;
    excludedRuleIds: number[];
    excludedTunnelId: number;
    excludeRuleExitPorts: boolean;
    listenerExemptions?: TunnelListenerExemption[];
    candidatePort?: number;
  },
): Promise<SelfOwnedHostPorts> {
  const tcp = new Set<number>();
  const udp = new Set<number>();
  const {
    hostId,
    excludedRuleIds,
    excludedTunnelId,
    excludeRuleExitPorts,
    listenerExemptions,
    candidatePort,
  } = options;
  const addBoth = (value: unknown) => {
    const port = Number(value);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      tcp.add(port);
      udp.add(port);
    }
  };
  const hasRuleExclusions = excludedRuleIds.length > 0;
  const hasTunnelExclusions = listenerExemptions !== undefined
    ? listenerExemptions.length > 0
    : excludedTunnelId > 0;
  if (!hasRuleExclusions && !hasTunnelExclusions) {
    return { tcp, udp };
  }

  if (hasRuleExclusions) {
    const ruleMatchCond = or(
      inArray(forwardRules.id, excludedRuleIds),
      inArray(forwardRules.forwardGroupRuleId, excludedRuleIds),
    );
    const ownRuleConds: any[] = [
      forwardRuleEntryHostCondition(hostId),
      eq(forwardRules.isForwardGroupTemplate, false),
      eq(forwardRules.isEnabled, true),
      eq(forwardRules.pendingDelete, false),
      ruleMatchCond,
    ];
    if (candidatePort !== undefined) {
      ownRuleConds.push(eq(forwardRules.sourcePort, candidatePort));
    }
    const ownRules = await db
      .select({ port: forwardRules.sourcePort, protocol: forwardRules.protocol })
      .from(forwardRules)
      .where(and(...ownRuleConds));
    for (const row of ownRules as any[]) {
      const port = Number(row.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (isForwardRuleProtocolTcpEnabled(row.protocol, "both")) tcp.add(port);
      if (isForwardRuleProtocolUdpEnabled(row.protocol, "both")) udp.add(port);
    }

    if (excludeRuleExitPorts) {
      const ownPrimaryExitConds: any[] = [
        eq(tunnels.exitHostId, hostId),
        eq(tunnels.isEnabled, true),
        notInArray(tunnels.mode, ["justforward", ...SHARED_GOST_LISTENER_MODES]),
        eq(forwardRules.isForwardGroupTemplate, false),
        eq(forwardRules.isEnabled, true),
        eq(forwardRules.pendingDelete, false),
        ruleMatchCond,
      ];
      if (candidatePort !== undefined) {
        ownPrimaryExitConds.push(eq(forwardRules.tunnelExitPort, candidatePort));
      }
      const ownMappedExitConds: any[] = [
        eq(forwardRuleTunnelExits.exitHostId, hostId),
        eq(tunnels.isEnabled, true),
        notInArray(tunnels.mode, ["justforward", ...SHARED_GOST_LISTENER_MODES]),
        eq(forwardRules.isForwardGroupTemplate, false),
        eq(forwardRules.isEnabled, true),
        eq(forwardRules.pendingDelete, false),
        ruleMatchCond,
      ];
      if (candidatePort !== undefined) {
        ownMappedExitConds.push(eq(forwardRuleTunnelExits.tunnelExitPort, candidatePort));
      }
      const [ownPrimaryExits, ownMappedExits] = await Promise.all([
        db
          .select({ port: forwardRules.tunnelExitPort })
          .from(forwardRules)
          .innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
          .where(and(...ownPrimaryExitConds)),
        db
          .select({ port: forwardRuleTunnelExits.tunnelExitPort })
          .from(forwardRuleTunnelExits)
          .innerJoin(forwardRules, eq(forwardRuleTunnelExits.ruleId, forwardRules.id))
          .innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
          .where(and(...ownMappedExitConds)),
      ]);
      for (const row of ownPrimaryExits as any[]) addBoth(row.port);
      for (const row of ownMappedExits as any[]) addBoth(row.port);
    }
  }

  if (listenerExemptions !== undefined) {
    if (listenerExemptions.length > 0) {
      const exemptionTunnelIds = Array.from(
        new Set(listenerExemptions.map((item) => Number(item.tunnelId)).filter((id) => id > 0)),
      );
      if (exemptionTunnelIds.length > 0) {
        const [ownTunnels, ownExtras, ownHops] = await Promise.all([
          db
            .select({ id: tunnels.id, listenPort: tunnels.listenPort })
            .from(tunnels)
            .where(and(
              eq(tunnels.exitHostId, hostId),
              eq(tunnels.isEnabled, true),
              inArray(tunnels.id, exemptionTunnelIds),
            )),
          db
            .select({ id: tunnelExitNodes.id, tunnelId: tunnelExitNodes.tunnelId, listenPort: tunnelExitNodes.listenPort })
            .from(tunnelExitNodes)
            .innerJoin(tunnels, eq(tunnelExitNodes.tunnelId, tunnels.id))
            .where(and(
              eq(tunnelExitNodes.hostId, hostId),
              eq(tunnelExitNodes.isEnabled, true),
              eq(tunnels.isEnabled, true),
              inArray(tunnelExitNodes.tunnelId, exemptionTunnelIds),
            )),
          db
            .select({ id: tunnelHops.id, tunnelId: tunnelHops.tunnelId, listenPort: tunnelHops.listenPort })
            .from(tunnelHops)
            .innerJoin(tunnels, eq(tunnelHops.tunnelId, tunnels.id))
            .where(and(
              eq(tunnelHops.hostId, hostId),
              eq(tunnels.isEnabled, true),
              inArray(tunnelHops.tunnelId, exemptionTunnelIds),
            )),
        ]);
        for (const row of ownTunnels as any[]) {
          if (listenerExemptions.some((exemption) => (
            exemption.kind === "primary"
            && Number(row.id) === Number(exemption.tunnelId)
            && (!exemption.resourceId || Number(row.id) === Number(exemption.resourceId))
            && Number(row.listenPort) === Number(exemption.port)
          ))) {
            addBoth(row.listenPort);
          }
        }
        for (const row of ownExtras as any[]) {
          if (listenerExemptions.some((exemption) => (
            exemption.kind === "extra"
            && Number(row.tunnelId) === Number(exemption.tunnelId)
            && (!exemption.resourceId || Number(row.id) === Number(exemption.resourceId))
            && Number(row.listenPort) === Number(exemption.port)
          ))) {
            addBoth(row.listenPort);
          }
        }
        for (const row of ownHops as any[]) {
          if (listenerExemptions.some((exemption) => (
            exemption.kind === "hop"
            && Number(row.tunnelId) === Number(exemption.tunnelId)
            && (!exemption.resourceId || Number(row.id) === Number(exemption.resourceId))
            && Number(row.listenPort) === Number(exemption.port)
          ))) {
            addBoth(row.listenPort);
          }
        }
      }
    }
  } else if (excludedTunnelId > 0) {
    const [ownTunnels, ownExtras, ownHops, ownReverse] = await Promise.all([
      db
        .select({ listenPort: tunnels.listenPort, mimicPort: tunnels.mimicPort })
        .from(tunnels)
        .where(and(
          eq(tunnels.exitHostId, hostId),
          eq(tunnels.isEnabled, true),
          eq(tunnels.id, excludedTunnelId),
        )),
      db
        .select({ listenPort: tunnelExitNodes.listenPort, mimicPort: tunnelExitNodes.mimicPort })
        .from(tunnelExitNodes)
        .innerJoin(tunnels, eq(tunnelExitNodes.tunnelId, tunnels.id))
        .where(and(
          eq(tunnelExitNodes.hostId, hostId),
          eq(tunnelExitNodes.isEnabled, true),
          eq(tunnels.isEnabled, true),
          eq(tunnelExitNodes.tunnelId, excludedTunnelId),
        )),
      db
        .select({ listenPort: tunnelHops.listenPort, mimicPort: tunnelHops.mimicPort })
        .from(tunnelHops)
        .innerJoin(tunnels, eq(tunnelHops.tunnelId, tunnels.id))
        .where(and(
          eq(tunnelHops.hostId, hostId),
          eq(tunnels.isEnabled, true),
          eq(tunnelHops.tunnelId, excludedTunnelId),
        )),
      db
        .select({ port: tunnels.reverseListenPort })
        .from(tunnels)
        .where(and(
          eq(tunnels.entryHostId, hostId),
          eq(tunnels.isEnabled, true),
          eq(tunnels.id, excludedTunnelId),
          eq(tunnels.connectionDirection, "reverse"),
        )),
    ]);
    for (const row of ownTunnels as any[]) {
      addBoth(row.listenPort);
      addBoth(row.mimicPort);
    }
    for (const row of ownExtras as any[]) {
      addBoth(row.listenPort);
      addBoth(row.mimicPort);
    }
    for (const row of ownHops as any[]) {
      addBoth(row.listenPort);
      addBoth(row.mimicPort);
    }
    for (const row of ownReverse as any[]) {
      addBoth(row.port);
    }
  }

  return { tcp, udp };
}

async function appendExternallyOccupiedPortsOnHost(
  db: any,
  targetSet: Set<number>,
  options: {
    hostId: number;
    excludedRuleIds: number[];
    excludedTunnelId: number;
    excludeRuleExitPorts: boolean;
    listenerExemptions?: TunnelListenerExemption[];
    protocol?: unknown;
  },
) {
  const normalizedProto = normalizeForwardRuleProtocol(options.protocol, "both");
  const externalTcp = normalizedProto !== "udp"
    ? getHostExternallyOccupiedPorts(options.hostId, "tcp")
    : new Set<number>();
  const externalUdp = normalizedProto !== "tcp"
    ? getHostExternallyOccupiedPorts(options.hostId, "udp")
    : new Set<number>();
  if (externalTcp.size === 0 && externalUdp.size === 0) return;

  const hasExclusions = options.excludedRuleIds.length > 0
    || (options.listenerExemptions !== undefined
      ? options.listenerExemptions.length > 0
      : options.excludedTunnelId > 0);
  if (!hasExclusions) {
    for (const port of externalTcp) targetSet.add(port);
    for (const port of externalUdp) targetSet.add(port);
    return;
  }

  const selfOwned = await collectSelfOwnedPortsOnHost(db, options);
  for (const port of externalTcp) {
    if (!selfOwned.tcp.has(port)) targetSet.add(port);
  }
  for (const port of externalUdp) {
    if (!selfOwned.udp.has(port)) targetSet.add(port);
  }
}

async function isPortExternallyBlockedOnHost(
  db: any,
  options: {
    hostId: number;
    port: number;
    excludedRuleIds: number[];
    excludedTunnelId: number;
    excludeRuleExitPorts: boolean;
    listenerExemptions?: TunnelListenerExemption[];
    protocol?: unknown;
  },
): Promise<boolean> {
  if (!isHostPortExternallyOccupied(options.hostId, options.port, options.protocol)) {
    return false;
  }
  const hasExclusions = options.excludedRuleIds.length > 0
    || (options.listenerExemptions !== undefined
      ? options.listenerExemptions.length > 0
      : options.excludedTunnelId > 0);
  if (!hasExclusions) return true;

  const selfOwned = await collectSelfOwnedPortsOnHost(db, {
    ...options,
    candidatePort: options.port,
  });
  const normalizedProto = normalizeForwardRuleProtocol(options.protocol, "both");
  const tcpBlocked = normalizedProto !== "udp"
    && isHostPortExternallyOccupied(options.hostId, options.port, "tcp")
    && !selfOwned.tcp.has(options.port);
  const udpBlocked = normalizedProto !== "tcp"
    && isHostPortExternallyOccupied(options.hostId, options.port, "udp")
    && !selfOwned.udp.has(options.port);
  return tcpBlocked || udpBlocked;
}

export async function getUsedPortsOnHost(
  hostId: number,
  excludeRuleId?: number | number[],
  protocol?: unknown,
  excludeTunnelId?: number,
  excludeRuleExitPorts = true,
): Promise<Set<number>> {
  const db = await getDb();
  if (!db) return new Set();
  const excludedIds = Array.from(new Set(
    (Array.isArray(excludeRuleId) ? excludeRuleId : [excludeRuleId])
      .map((id) => Number(id || 0))
      .filter((id) => Number.isInteger(id) && id > 0),
  ));
  const excludedTunnelId = Number(excludeTunnelId || 0);
  const excludeRulesSql = excludedIds.length > 0
    ? sql`${forwardRules.id} NOT IN (${sql.join(excludedIds.map((id) => sql`${id}`), sql`, `)})`
    : undefined;
  const excludeMappingsSql = excludedIds.length > 0
    ? sql`${forwardRuleTunnelExits.ruleId} NOT IN (${sql.join(excludedIds.map((id) => sql`${id}`), sql`, `)})`
    : undefined;
  const protocolCond = protocolConflictCondition(protocol);

  const usedRuleConds: any[] = [
    forwardRuleEntryHostCondition(hostId),
    eq(forwardRules.isForwardGroupTemplate, false),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ];
  if (excludeRulesSql) usedRuleConds.push(excludeRulesSql);
  if (protocolCond) usedRuleConds.push(protocolCond);

  const usedPrimaryExitConds: any[] = [
    eq(tunnels.exitHostId, hostId),
    notInArray(tunnels.mode, ["justforward", ...SHARED_GOST_LISTENER_MODES]),
    eq(forwardRules.isForwardGroupTemplate, false),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ];
  if (excludeRuleExitPorts && excludeRulesSql) usedPrimaryExitConds.push(excludeRulesSql);
  if (protocolCond) usedPrimaryExitConds.push(protocolCond);

  const usedExitConds: any[] = [
    eq(forwardRuleTunnelExits.exitHostId, hostId),
    notInArray(tunnels.mode, ["justforward", ...SHARED_GOST_LISTENER_MODES]),
  ];
  if (excludeRuleExitPorts && excludeMappingsSql) usedExitConds.push(excludeMappingsSql);
  if (protocolCond) usedExitConds.push(protocolCond);

  const [
    usedRules,
    usedPrimaryExits,
    usedMappedExits,
    usedTunnels,
    usedExtraTunnelNodes,
    usedHops,
    usedReverseListeners,
  ] = await Promise.all([
    db.select({ port: forwardRules.sourcePort }).from(forwardRules).where(and(...usedRuleConds)),
    db.select({ port: forwardRules.tunnelExitPort })
      .from(forwardRules)
      .innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
      .where(and(...usedPrimaryExitConds)),
    db.select({ port: forwardRuleTunnelExits.tunnelExitPort })
      .from(forwardRuleTunnelExits)
      .innerJoin(forwardRules, eq(forwardRuleTunnelExits.ruleId, forwardRules.id))
      .innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
      .where(and(...usedExitConds)),
    db.select({ id: tunnels.id, listenPort: tunnels.listenPort, mimicPort: tunnels.mimicPort })
      .from(tunnels)
      .where(eq(tunnels.exitHostId, hostId)),
    db.select({ tunnelId: tunnelExitNodes.tunnelId, listenPort: tunnelExitNodes.listenPort, mimicPort: tunnelExitNodes.mimicPort })
      .from(tunnelExitNodes)
      .where(eq(tunnelExitNodes.hostId, hostId)),
    db.select({ tunnelId: tunnelHops.tunnelId, listenPort: tunnelHops.listenPort, mimicPort: tunnelHops.mimicPort })
      .from(tunnelHops)
      .where(eq(tunnelHops.hostId, hostId)),
    db.select({ id: tunnels.id, port: tunnels.reverseListenPort }).from(tunnels)
      .where(and(eq(tunnels.entryHostId, hostId), eq(tunnels.connectionDirection, "reverse"))),
  ]);

  const used = new Set<number>();
  const addPort = (value: unknown) => {
    const port = Number(value);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) used.add(port);
  };
  usedRules.forEach((row: any) => addPort(row.port));
  usedPrimaryExits.forEach((row: any) => addPort(row.port));
  usedMappedExits.forEach((row: any) => addPort(row.port));
  usedReverseListeners.forEach((row: any) => {
    if (Number(row.id) !== excludedTunnelId) addPort(row.port);
  });
  usedTunnels.forEach((row: any) => {
    if (Number(row.id) === excludedTunnelId) return;
    addPort(row.listenPort);
    addPort(row.mimicPort);
  });
  usedExtraTunnelNodes.forEach((row: any) => {
    if (Number(row.tunnelId) === excludedTunnelId) return;
    addPort(row.listenPort);
    addPort(row.mimicPort);
  });
  usedHops.forEach((row: any) => {
    if (Number(row.tunnelId) === excludedTunnelId) return;
    addPort(row.listenPort);
    addPort(row.mimicPort);
  });
  await appendExternallyOccupiedPortsOnHost(db, used, {
    hostId,
    excludedRuleIds: excludedIds,
    excludedTunnelId,
    excludeRuleExitPorts,
    protocol,
  });
  return used;
}

/** 检查某主机上的某端口是否已被占用 */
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
  const excludedIds = Array.from(new Set(
    (Array.isArray(excludeRuleId) ? excludeRuleId : [excludeRuleId])
      .map((id) => Number(id || 0))
      .filter((id) => Number.isInteger(id) && id > 0),
  ));
  const excludedTunnelId = Number(excludeTunnelId || 0);
  const listenerExemptions = allowTunnelListener === undefined
    ? undefined
    : normalizeTunnelListenerExemptions(allowTunnelListener);
  const conds: any[] = [
    forwardRuleEntryHostCondition(hostId),
    eq(forwardRules.sourcePort, sourcePort),
    eq(forwardRules.isForwardGroupTemplate, false),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ];
  const protocolCond = protocolConflictCondition(protocol);
  if (protocolCond) conds.push(protocolCond);
  if (excludedIds.length > 0) {
    conds.push(sql`${forwardRules.id} NOT IN (${sql.join(excludedIds.map((id) => sql`${id}`), sql`, `)})`);
  }
  const r = await db.select({ count: sqlCountAll() }).from(forwardRules).where(and(...conds));
  if ((Number(r[0]?.count) || 0) > 0) return true;
  const reverseListeners = await db.select({ id: tunnels.id }).from(tunnels).where(and(
    eq(tunnels.entryHostId, hostId), eq(tunnels.reverseListenPort, sourcePort), eq(tunnels.connectionDirection, "reverse"),
  ));
  if (reverseListeners.some((row: any) => Number(row.id) !== excludedTunnelId)) return true;
  const primaryExitConds: any[] = [
    eq(tunnels.exitHostId, hostId),
    notInArray(tunnels.mode, ["justforward", ...SHARED_GOST_LISTENER_MODES]),
    eq(forwardRules.tunnelExitPort, sourcePort),
    eq(forwardRules.isForwardGroupTemplate, false),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ];
  if (excludeRuleExitPorts && excludedIds.length > 0) {
    primaryExitConds.push(sql`${forwardRules.id} NOT IN (${sql.join(excludedIds.map((id) => sql`${id}`), sql`, `)})`);
  }
  if (protocolCond) primaryExitConds.push(protocolCond);
  const primaryExitRows = await db.select({ count: sqlCountAll() })
    .from(forwardRules)
    .innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
    .where(and(...primaryExitConds));
  if ((Number(primaryExitRows[0]?.count) || 0) > 0) return true;
  const exitConds: any[] = [
    eq(forwardRuleTunnelExits.exitHostId, hostId),
    notInArray(tunnels.mode, ["justforward", ...SHARED_GOST_LISTENER_MODES]),
    eq(forwardRuleTunnelExits.tunnelExitPort, sourcePort),
  ];
  if (excludeRuleExitPorts && excludedIds.length > 0) {
    exitConds.push(sql`${forwardRuleTunnelExits.ruleId} NOT IN (${sql.join(excludedIds.map((id) => sql`${id}`), sql`, `)})`);
  }
  if (protocolCond) exitConds.push(protocolCond);
  const exitRows = await db.select({ count: sqlCountAll() })
    .from(forwardRuleTunnelExits)
    .innerJoin(forwardRules, eq(forwardRuleTunnelExits.ruleId, forwardRules.id))
    .innerJoin(tunnels, eq(forwardRules.tunnelId, tunnels.id))
    .where(and(...exitConds));
  if ((Number(exitRows[0]?.count) || 0) > 0) return true;
  const tunnelRows = await db.select({ id: tunnels.id, listenPort: tunnels.listenPort, mimicPort: tunnels.mimicPort }).from(tunnels).where(and(
    eq(tunnels.exitHostId, hostId),
    sql`(${tunnels.listenPort} = ${sourcePort} OR ${tunnels.mimicPort} = ${sourcePort})`,
  ));
  if (tunnelRows.some((row: any) => {
    const sameTunnel = excludedTunnelId > 0 && Number(row.id) === excludedTunnelId;
    const sameListener = listenerExemptions?.some((exemption) => (
      exemption.kind === "primary"
      && Number(row.id) === Number(exemption.tunnelId)
      && (!exemption.resourceId || Number(row.id) === Number(exemption.resourceId))
      && Number(row.listenPort) === Number(exemption.port)
      && Number(row.listenPort) === Number(sourcePort)
    ));
    if (listenerExemptions !== undefined) return !sameListener;
    // Without a precise exemption, preserve the legacy excludeTunnelId
    // behaviour used by mimic reconciliation (all rows in the current tunnel
    // are self-owned). Callers reserving a listener should pass an exemption
    // so that extra/hop rows are not accidentally ignored.
    return !sameTunnel;
  })) return true;
  const extraRows = await db.select({ id: tunnelExitNodes.id, tunnelId: tunnelExitNodes.tunnelId, listenPort: tunnelExitNodes.listenPort, mimicPort: tunnelExitNodes.mimicPort }).from(tunnelExitNodes).where(and(
    eq(tunnelExitNodes.hostId, hostId),
    sql`(${tunnelExitNodes.listenPort} = ${sourcePort} OR ${tunnelExitNodes.mimicPort} = ${sourcePort})`,
  ));
  if (extraRows.some((row: any) => {
    const sameTunnel = excludedTunnelId > 0 && Number(row.tunnelId) === excludedTunnelId;
    const sameListener = listenerExemptions?.some((exemption) => (
      exemption.kind === "extra"
      && Number(row.tunnelId) === Number(exemption.tunnelId)
      && (!exemption.resourceId || Number(row.id) === Number(exemption.resourceId))
      && Number(row.listenPort) === Number(exemption.port)
      && Number(row.listenPort) === Number(sourcePort)
    ));
    if (listenerExemptions !== undefined) return !sameListener;
    return !sameTunnel;
  })) return true;
  const hopRows = await db.select({ id: tunnelHops.id, tunnelId: tunnelHops.tunnelId, listenPort: tunnelHops.listenPort, mimicPort: tunnelHops.mimicPort }).from(tunnelHops).where(and(
    eq(tunnelHops.hostId, hostId),
    sql`(${tunnelHops.listenPort} = ${sourcePort} OR ${tunnelHops.mimicPort} = ${sourcePort})`,
  ));
  if (hopRows.some((row: any) => {
    const sameTunnel = excludedTunnelId > 0 && Number(row.tunnelId) === excludedTunnelId;
    const sameListener = listenerExemptions?.some((exemption) => (
      exemption.kind === "hop"
      && Number(row.tunnelId) === Number(exemption.tunnelId)
      && (!exemption.resourceId || Number(row.id) === Number(exemption.resourceId))
      && Number(row.listenPort) === Number(exemption.port)
      && Number(row.listenPort) === Number(sourcePort)
    ));
    if (listenerExemptions !== undefined) return !sameListener;
    return !sameTunnel;
  })) return true;
  return isPortExternallyBlockedOnHost(db, {
    hostId,
    port: sourcePort,
    excludedRuleIds: excludedIds,
    excludedTunnelId,
    excludeRuleExitPorts,
    listenerExemptions,
    protocol,
  });
}

/** 在主机端口区间内找一个未被占用的可用端口 */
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
  const host = await getHostById(hostId) as any;
  const subscriptionPolicy = allowedRanges.length > 0
    ? portPolicyFrom({ portRanges: allowedRanges })
    : null;
  // Preserve host allowlist ports when the explicit range is simply the
  // host's own configured range; a narrower tunnel range remains restrictive.
  let policy = combineHostPortPolicyWithRange(host, rangeStart, rangeEnd);
  if (subscriptionPolicy) {
    policy = combinePortPolicies(policy, subscriptionPolicy);
  }
  const usedPorts = await getUsedPortsOnHost(hostId, excludeRuleIds, protocol, undefined, false);
  for (const reservedPort of reservedPorts) {
    const port = Number(reservedPort);
    if (Number.isInteger(port) && port > 0 && port <= 65535) usedPorts.add(port);
  }
  const sequential = options?.sequential ?? (await isSequentialPortAllocationEnabled());
  const excludedIds = Array.from(new Set(
    (Array.isArray(excludeRuleIds) ? excludeRuleIds : [excludeRuleIds])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0),
  ));
  const disabledRuleConds: any[] = [
    forwardRuleEntryHostCondition(hostId),
    eq(forwardRules.isEnabled, false),
    eq(forwardRules.pendingDelete, false),
  ];
  if (excludedIds.length > 0) {
    disabledRuleConds.push(sql`${forwardRules.id} NOT IN (${sql.join(excludedIds.map((id) => sql`${id}`), sql`, `)})`);
  }
  const protocolCond = protocolConflictCondition(protocol);
  if (protocolCond) disabledRuleConds.push(protocolCond);
  const disabledRuleRows = await db
    .select({ port: forwardRules.sourcePort })
    .from(forwardRules)
    .where(and(...disabledRuleConds));
  const preferredExcludedSet = new Set<number>();
  for (const row of disabledRuleRows as any[]) {
    const port = Number(row.port);
    if (Number.isInteger(port) && port > 0 && port <= 65535) preferredExcludedSet.add(port);
  }
  if (options?.excludePorts) {
    for (const rawPort of options.excludePorts) {
      const port = Number(rawPort);
      if (Number.isInteger(port) && port > 0 && port <= 65535) preferredExcludedSet.add(port);
    }
  }
  const preferredExcluded = Array.from(preferredExcludedSet);
  if (preferredExcluded.length > 0) {
    const usedWithExcluded = new Set(usedPorts);
    for (const port of preferredExcluded) usedWithExcluded.add(port);
    const picked = pickAvailablePort(policy, usedWithExcluded, { start: 10000, end: 65535 }, { sequential });
    if (picked !== null) return picked;
  }
  return pickAvailablePort(policy, usedPorts, { start: 10000, end: 65535 }, { sequential });
}

// Tunnel hop & exit-node topology operations live in ./tunnelTopologyRepository.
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
