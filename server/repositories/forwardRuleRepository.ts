import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { forwardGroupMembers, forwardGroups, forwardRuleTunnelExits, forwardRules, InsertForwardRule, tunnels } from "../../drizzle/schema";
import { afterDatabaseCommit, executeRaw, getDatabaseKind, getDb, insertAndGetId, nowDate, queryRaw, withDatabaseTransaction } from "../dbRuntime";
import { boolLiteral, boolValue, inList, quoteIdentifier } from "../dbCompat";
import { describePortPolicy, isPortAllowedByPolicy, portPolicyFrom, portPolicyHasRestriction, type PortPolicySource } from "../portPolicy";
import { inChunks, rowBool, sqlBool, uniquePositiveIds } from "./repositoryUtils";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { recordConfigAuditEvent, shouldAuditConfigPatch } from "../configAudit";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { dashboardSummaries } from "../backgroundSummaryCache";

async function invalidateRuleDashboardSummaries(rule: any) {
  if (!rule) return;
  const ids = [Number(rule.userId || 0)];
  if (rule.forwardGroupRuleId) {
    const parent = await getForwardRuleById(Number(rule.forwardGroupRuleId));
    if (parent?.isForwardGroupTemplate && parent.forwardGroupId === rule.forwardGroupId) ids.push(Number(parent.userId));
  }
  await afterDatabaseCommit(() => dashboardSummaries.clear(ids.filter((id) => id > 0)));
}

export type ForwardRuleSortCategory = "local" | "tunnel" | "chain" | "group";
export type ForwardRuleListCategory = "all" | ForwardRuleSortCategory;
export type ForwardRuleResourceType = ForwardRuleSortCategory;

export type ForwardRuleListQuery = PageRequest & {
  ownerUserId?: number;
  searchVisibleHostIds?: number[];
  searchVisibleTunnelIds?: number[];
  searchVisibleForwardGroupIds?: number[];
  entryHostId?: number | null;
  resourceType?: ForwardRuleResourceType | null;
  resourceId?: number | null;
  category: ForwardRuleListCategory;
  search?: string;
};

type ForwardRuleFilterControls = {
  includeEntryHost?: boolean;
  includeResource?: boolean;
  includeSearch?: boolean;
  includeCategory?: boolean;
};

const col = (alias: string, column: string) => `${alias}.${quoteIdentifier(column)}`;
const normalizeIds = (values: unknown[] | undefined) => uniquePositiveIds((values || []).map((v) => Math.floor(Number(v))));
const escapeLikeToken = (value: string) => value.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_");

function forwardRuleCategoryFromRow(row: any): ForwardRuleSortCategory {
  const mode = String(row?.groupMode || "").toLowerCase();
  if (mode === "port") return "local";
  if (mode === "chain") return "chain";
  if (Number(row?.forwardGroupId || 0) > 0) return "group";
  return Number(row?.tunnelId || 0) > 0 ? "tunnel" : "local";
}

function forwardRuleCategorySql(r = "r", g = "g") {
  return `CASE WHEN ${col(g, "groupMode")} = 'port' THEN 'local' WHEN ${col(g, "groupMode")} = 'chain' THEN 'chain'
    WHEN ${col(r, "forwardGroupId")} IS NOT NULL AND ${col(r, "forwardGroupId")} <> 0 THEN 'group'
    WHEN ${col(r, "tunnelId")} IS NOT NULL AND ${col(r, "tunnelId")} <> 0 THEN 'tunnel' ELSE 'local' END`;
}

function forwardRuleListCategorySql() {
  return `CASE WHEN ${col("g", "groupMode")} = 'port' THEN 'local' WHEN ${col("g", "groupMode")} = 'chain' THEN 'chain'
    WHEN ${col("g", "id")} IS NOT NULL THEN 'group' WHEN COALESCE(${col("r", "tunnelId")}, 0) <> 0 THEN 'tunnel' ELSE 'local' END`;
}

async function forwardRuleCategoryForPayload(rule: Partial<InsertForwardRule>): Promise<ForwardRuleSortCategory> {
  const groupId = Number((rule as any).forwardGroupId || 0);
  if (groupId > 0) {
    const q = quoteIdentifier;
    const rows = await queryRaw<{ groupMode: string }>(`SELECT ${q("groupMode")} AS ${q("groupMode")} FROM ${q("forward_groups")} WHERE ${q("id")} = ? LIMIT 1`, [groupId]).catch(() => []);
    const mode = String(rows[0]?.groupMode || "").toLowerCase();
    return mode === "port" ? "local" : mode === "chain" ? "chain" : "group";
  }
  return Number((rule as any).tunnelId || 0) > 0 ? "tunnel" : "local";
}

async function nextForwardRuleSortOrder(userId: number, category: ForwardRuleSortCategory) {
  const q = quoteIdentifier;
  const rows = await queryRaw<{ nextSortOrder: number }>(
    `SELECT COALESCE(MAX(${col("r", "sortOrder")}), -1) + 1 AS ${q("nextSortOrder")}
       FROM ${q("forward_rules")} r LEFT JOIN ${q("forward_groups")} g ON ${col("g", "id")} = ${col("r", "forwardGroupId")}
      WHERE ${col("r", "userId")} = ? AND ${col("r", "pendingDelete")} = ? AND ${col("r", "forwardGroupRuleId")} IS NULL
        AND ${col("r", "id")} NOT IN (SELECT ${q("ruleId")} FROM ${q("forward_group_members")} WHERE ${q("ruleId")} IS NOT NULL)
        AND ${forwardRuleCategorySql("r", "g")} = ?`,
    [userId, boolValue(false), category],
  ).catch(() => []);
  const value = Number(rows[0]?.nextSortOrder || 0);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export async function getForwardRules(userId?: number, hostId?: number) {
  const db = await getDb();
  if (!db) return [];
  const conds: any[] = [
    sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    sql`COALESCE(${forwardRules.forwardGroupRuleId}, 0) = 0`,
    sql`${forwardRules.id} NOT IN (SELECT ${forwardGroupMembers.ruleId} FROM ${forwardGroupMembers} WHERE ${forwardGroupMembers.ruleId} IS NOT NULL)`,
  ];
  if (userId) conds.push(eq(forwardRules.userId, userId));
  if (hostId) conds.push(eq(forwardRules.hostId, hostId));
  return db.select().from(forwardRules).where(and(...conds)).orderBy(sql`${forwardRules.sortOrder} ASC`, desc(forwardRules.createdAt), desc(forwardRules.id));
}

function forwardRuleEntryHostSql() {
  const q = quoteIdentifier;
  return `COALESCE(
    CASE WHEN ${col("g", "id")} IS NOT NULL THEN (
      SELECT COALESCE(${col("gm_entry", "hostId")}, ${col("mt_entry", "entryHostId")})
        FROM ${q("forward_group_members")} gm_entry
        LEFT JOIN ${q("tunnels")} mt_entry ON ${col("mt_entry", "id")} = ${col("gm_entry", "tunnelId")}
       WHERE ${col("gm_entry", "groupId")} = ${col("g", "id")} AND ${col("gm_entry", "isEnabled")} = ${boolLiteral(true)}
         AND (COALESCE(${col("gm_entry", "hostId")}, 0) <> 0 OR COALESCE(${col("gm_entry", "tunnelId")}, 0) <> 0)
       ORDER BY ${col("gm_entry", "priority")} ASC, ${col("gm_entry", "id")} ASC LIMIT 1
    ) END,
    ${col("t", "entryHostId")}, ${col("r", "hostId")})`;
}

function forwardRuleEntryHostFilter(input: ForwardRuleListQuery, entryHostId: number) {
  if (input.searchVisibleHostIds === undefined && input.searchVisibleTunnelIds === undefined && input.searchVisibleForwardGroupIds === undefined) {
    return { sql: `${forwardRuleEntryHostSql()} = ?`, params: [entryHostId] };
  }
  const clauses: string[] = [];
  const params: any[] = [];
  const addVisibleRoot = (rootExpr: string, visibleIds: number[] | undefined, entryExpr: string, rootConds: string[]) => {
    const conds = [...rootConds];
    if (visibleIds !== undefined) {
      const ids = normalizeIds(visibleIds);
      if (ids.length === 0) return;
      const visible = inList(ids);
      conds.push(`${rootExpr} IN ${visible.sql}`);
      params.push(...visible.params);
    }
    conds.push(`${entryExpr} = ?`);
    params.push(entryHostId);
    clauses.push(`(${conds.join(" AND ")})`);
  };
  addVisibleRoot(col("r", "forwardGroupId"), input.searchVisibleForwardGroupIds, forwardRuleEntryHostSql(), [`COALESCE(${col("r", "forwardGroupId")}, 0) <> 0`, `${col("g", "id")} IS NOT NULL`]);
  addVisibleRoot(col("r", "tunnelId"), input.searchVisibleTunnelIds, col("t", "entryHostId"), [`COALESCE(${col("r", "forwardGroupId")}, 0) = 0`, `COALESCE(${col("r", "tunnelId")}, 0) <> 0`, `${col("t", "id")} IS NOT NULL`]);
  addVisibleRoot(col("r", "hostId"), input.searchVisibleHostIds, col("r", "hostId"), [`COALESCE(${col("r", "forwardGroupId")}, 0) = 0`, `COALESCE(${col("r", "tunnelId")}, 0) = 0`]);
  return { sql: clauses.length > 0 ? `(${clauses.join(" OR ")})` : "1 = 0", params };
}

function forwardRuleListFromSql() {
  const q = quoteIdentifier;
  return `FROM ${q("forward_rules")} r
LEFT JOIN ${q("forward_groups")} g ON ${col("g", "id")} = ${col("r", "forwardGroupId")}
LEFT JOIN ${q("tunnels")} t ON ${col("t", "id")} = ${col("r", "tunnelId")}
LEFT JOIN ${q("users")} u ON ${col("u", "id")} = ${col("r", "userId")}`;
}

function buildLikeDisjunction(groups: Array<[string, string[]]>, pattern: string) {
  const clauses: string[] = [];
  const params: any[] = [];
  for (const [alias, cols] of groups) {
    for (const c of cols) {
      clauses.push(`LOWER(COALESCE(${col(alias, c)}, '')) LIKE ? ESCAPE '!'`);
      params.push(pattern);
    }
  }
  return { clauses, params };
}

function pushScopedSearch(clauses: string[], params: any[], idExpr: string, visibleIds: number[] | undefined, scopedClauses: string[], scopedParams: any[]) {
  if (scopedClauses.length === 0) return;
  if (visibleIds === undefined) {
    clauses.push(`(${scopedClauses.join(" OR ")})`);
    params.push(...scopedParams);
    return;
  }
  const ids = normalizeIds(visibleIds);
  if (ids.length === 0) return;
  const visible = inList(ids);
  clauses.push(`(${idExpr} IN ${visible.sql} AND (${scopedClauses.join(" OR ")}))`);
  params.push(...visible.params, ...scopedParams);
}

function buildForwardRuleSqlFilter(input: ForwardRuleListQuery, controls: ForwardRuleFilterControls = {}) {
  const q = quoteIdentifier;
  const categorySql = forwardRuleListCategorySql();
  const conditions = [
    `COALESCE(${col("r", "pendingDelete")}, ${boolLiteral(false)}) = ${boolLiteral(false)}`,
    `COALESCE(${col("r", "forwardGroupRuleId")}, 0) = 0`,
    `NOT EXISTS (SELECT 1 FROM ${q("forward_group_members")} linked_member WHERE ${col("linked_member", "ruleId")} = ${col("r", "id")})`,
  ];
  const params: any[] = [];

  const ownerUserId = Math.floor(Number(input.ownerUserId || 0));
  if (ownerUserId > 0) { conditions.push(`${col("r", "userId")} = ?`); params.push(ownerUserId); }
  if (controls.includeEntryHost !== false && Number(input.entryHostId || 0) > 0) {
    const f = forwardRuleEntryHostFilter(input, Number(input.entryHostId));
    conditions.push(f.sql);
    params.push(...f.params);
  }

  const resourceId = Math.floor(Number(input.resourceId || 0));
  const resourceType = input.resourceType || null;
  if (controls.includeResource !== false && resourceType) {
    if (!["local", "tunnel", "chain", "group"].includes(resourceType)) {
      conditions.push("1 = 0");
    } else if (resourceId <= 0) {
      conditions.push(`${categorySql} = ?`);
      params.push(resourceType);
    } else if (resourceType === "tunnel") {
      conditions.push(`(${col("r", "tunnelId")} = ? AND COALESCE(${col("r", "forwardGroupId")}, 0) = 0)`);
      params.push(resourceId);
    } else {
      const mode = resourceType === "local" ? "port" : resourceType === "chain" ? "chain" : "failover";
      const gm = col("g", "groupMode");
      const modePred = mode === "failover" ? `(${gm} = 'failover' OR ${gm} IS NULL OR ${gm} NOT IN ('port', 'chain', 'entry', 'exit'))` : `${gm} = ?`;
      conditions.push(`(${col("r", "forwardGroupId")} = ? AND ${modePred})`);
      params.push(resourceId, ...(mode !== "failover" ? [mode] : []));
    }
  }

  const tokens = controls.includeSearch !== false ? String(input.search || "").trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
  for (const token of tokens) {
    const pattern = `%${escapeLikeToken(token)}%`;
    const base = buildLikeDisjunction([
      ["r", ["name", "forwardType", "protocol", "gostMode", "gostRelayHost", "targetIp", "protocolBlockReason", "failoverStrategy", "failoverTargets"]],
      ["u", ["username", "name", "email", "displayRemark"]],
    ], pattern);
    const tokenClauses = base.clauses;
    const tokenParams = base.params;

    const grp = buildLikeDisjunction([["g", ["name", "remark", "groupType", "groupMode", "forwardType", "domain", "recordType", "targetIp", "lastDdnsValue", "lastStatus", "lastMessage"]]], pattern);
    pushScopedSearch(tokenClauses, tokenParams, col("g", "id"), input.searchVisibleForwardGroupIds, grp.clauses, grp.params);

    const tun = buildLikeDisjunction([["t", ["name", "mode", "protocolVersion", "networkType", "connectHost", "certDomain"]]], pattern);
    pushScopedSearch(tokenClauses, tokenParams, col("t", "id"), input.searchVisibleTunnelIds, tun.clauses, tun.params);

    const eg = buildLikeDisjunction([["entry_group", ["name", "remark", "domain"]]], pattern);
    pushScopedSearch(tokenClauses, tokenParams, col("g", "id"), input.searchVisibleForwardGroupIds,
      [`EXISTS (SELECT 1 FROM ${q("forward_groups")} entry_group WHERE ${col("entry_group", "id")} = ${col("g", "entryGroupId")} AND (${eg.clauses.join(" OR ")}))`], eg.params);

    const dh = buildLikeDisjunction([["direct_host", ["name", "ip", "ipv4", "ipv6", "entryIp", "tunnelEntryIp"]]], pattern);
    const dhRouteClauses: string[] = [];
    const dhRouteParams: any[] = [];
    if (input.searchVisibleHostIds === undefined && input.searchVisibleTunnelIds === undefined) {
      dhRouteClauses.push(`${col("direct_host", "id")} IN (${col("r", "hostId")}, ${col("t", "entryHostId")}, ${col("t", "exitHostId")})`);
    } else {
      const hostIds = normalizeIds(input.searchVisibleHostIds);
      if (hostIds.length > 0) {
        const vh = inList(hostIds);
        dhRouteClauses.push(`(${col("g", "id")} IS NULL AND ${col("t", "id")} IS NULL AND ${col("r", "hostId")} IN ${vh.sql} AND ${col("direct_host", "id")} = ${col("r", "hostId")})`);
        dhRouteParams.push(...vh.params);
      }
      const tunnelIds = normalizeIds(input.searchVisibleTunnelIds);
      if (tunnelIds.length > 0) {
        const vt = inList(tunnelIds);
        dhRouteClauses.push(`(${col("t", "id")} IN ${vt.sql} AND ${col("direct_host", "id")} IN (${col("t", "entryHostId")}, ${col("t", "exitHostId")}))`);
        dhRouteParams.push(...vt.params);
      }
    }
    if (dhRouteClauses.length > 0) {
      tokenClauses.push(`EXISTS (SELECT 1 FROM ${q("hosts")} direct_host WHERE (${dhRouteClauses.join(" OR ")}) AND (${dh.clauses.join(" OR ")}))`);
      tokenParams.push(...dhRouteParams, ...dh.params);
    }

    const mem = buildLikeDisjunction([
      ["group_member", ["connectHost"]],
      ["member_host", ["name", "ip", "ipv4", "ipv6"]],
      ["member_tunnel", ["name", "mode", "connectHost"]],
      ["member_entry_host", ["name", "ip"]],
      ["member_exit_host", ["name", "ip"]],
    ], pattern);
    pushScopedSearch(tokenClauses, tokenParams, col("g", "id"), input.searchVisibleForwardGroupIds,
      [`EXISTS (SELECT 1 FROM ${q("forward_group_members")} group_member
        LEFT JOIN ${q("hosts")} member_host ON ${col("member_host", "id")} = ${col("group_member", "hostId")}
        LEFT JOIN ${q("tunnels")} member_tunnel ON ${col("member_tunnel", "id")} = ${col("group_member", "tunnelId")}
        LEFT JOIN ${q("hosts")} member_entry_host ON ${col("member_entry_host", "id")} = ${col("member_tunnel", "entryHostId")}
        LEFT JOIN ${q("hosts")} member_exit_host ON ${col("member_exit_host", "id")} = ${col("member_tunnel", "exitHostId")}
        WHERE ${col("group_member", "groupId")} = ${col("g", "id")} AND (${mem.clauses.join(" OR ")}))`], mem.params);

    const numeric = /^\d+$/.test(token) ? Number(token) : 0;
    if (Number.isSafeInteger(numeric) && numeric > 0 && numeric <= 2_147_483_647) {
      const isPort = numeric <= 65535;
      for (const c of ["id", "hostId", "userId", ...(isPort ? ["sourcePort", "targetPort", "gostRelayPort"] : []), "tunnelId", "forwardGroupId"]) {
        tokenClauses.push(`${col("r", c)} = ?`);
        tokenParams.push(numeric);
      }
      const gNum = ["id", ...(isPort ? ["sourcePort", "targetPort"] : [])].map((c) => `${col("g", c)} = ?`);
      pushScopedSearch(tokenClauses, tokenParams, col("g", "id"), input.searchVisibleForwardGroupIds, gNum, gNum.map(() => numeric));
      const tNum = ["id", ...(isPort ? ["listenPort", "mimicPort"] : [])].map((c) => `${col("t", c)} = ?`);
      pushScopedSearch(tokenClauses, tokenParams, col("t", "id"), input.searchVisibleTunnelIds, tNum, tNum.map(() => numeric));
    }

    for (const [category, labels] of [
      ["local", "端口转发 本地转发 local port"], ["tunnel", "隧道转发 tunnel"],
      ["chain", "转发链 端口转发链 chain"], ["group", "转发组 group"],
    ] as const) {
      if (labels.toLowerCase().includes(token)) { tokenClauses.push(`${categorySql} = ?`); tokenParams.push(category); }
    }
    conditions.push(`(${tokenClauses.join(" OR ")})`);
    params.push(...tokenParams);
  }

  if (controls.includeCategory !== false && input.category !== "all") {
    conditions.push(`${categorySql} = ?`);
    params.push(input.category);
  }
  return { fromSql: forwardRuleListFromSql(), whereSql: conditions.join("\n  AND "), params, categorySql };
}

export async function getForwardRulesByIds(ruleIds: number[]) {
  const db = await getDb();
  if (!db) return [];
  const rows: any[] = [];
  for (const chunk of inChunks(uniquePositiveIds(ruleIds), 400)) {
    rows.push(...await db.select().from(forwardRules).where(inArray(forwardRules.id, chunk)));
  }
  return rows;
}

export async function getForwardRuleTrafficContextsByIds(ruleIds: number[]) {
  const db = await getDb();
  const ids = uniquePositiveIds(ruleIds);
  if (!db || ids.length === 0) return [];
  const rows: any[] = [];
  for (const chunk of inChunks(ids, 400)) {
    rows.push(...await db.select({
      id: forwardRules.id, hostId: forwardRules.hostId, name: forwardRules.name, sourcePort: forwardRules.sourcePort,
      tunnelId: forwardRules.tunnelId, forwardGroupId: forwardRules.forwardGroupId,
      forwardGroupRuleId: forwardRules.forwardGroupRuleId, forwardGroupMemberId: forwardRules.forwardGroupMemberId,
      userId: forwardRules.userId, isEnabled: forwardRules.isEnabled, isRunning: forwardRules.isRunning,
      pendingDelete: forwardRules.pendingDelete, trafficLimit: forwardRules.trafficLimit, quotaUsedIn: forwardRules.quotaUsedIn,
      adminManaged: forwardRules.adminManaged, rateLimitMbps: forwardRules.rateLimitMbps, expiresAt: forwardRules.expiresAt,
      ruleLimitReason: forwardRules.ruleLimitReason,
      trafficTunnelId: tunnels.id, trafficTunnelEntryHostId: tunnels.entryHostId, trafficTunnelEntryGroupId: tunnels.entryGroupId,
      trafficTunnelExitHostId: tunnels.exitHostId, trafficTunnelMode: tunnels.mode, trafficTunnelMultiplier: tunnels.trafficMultiplier,
      trafficTunnelLoadBalanceEnabled: tunnels.loadBalanceEnabled, trafficTunnelLoadBalanceStrategy: tunnels.loadBalanceStrategy,
      trafficGroupId: forwardGroups.id, trafficGroupMode: forwardGroups.groupMode, trafficGroupMultiplier: forwardGroups.trafficMultiplier,
    }).from(forwardRules)
      .leftJoin(tunnels, eq(tunnels.id, forwardRules.tunnelId))
      .leftJoin(forwardGroups, eq(forwardGroups.id, forwardRules.forwardGroupId))
      .where(inArray(forwardRules.id, chunk)));
  }
  const groupIds = uniquePositiveIds(rows.map((r) => r.trafficGroupId));
  const parentRuleIds = uniquePositiveIds(rows.map((r) => r.forwardGroupRuleId));
  const parentByRuleId = new Map<number, { userId: number; groupId: number; isTemplate: boolean; name: string; sourcePort: number }>();
  for (const chunk of inChunks(parentRuleIds, 400)) {
    const parents = await db.select({
      id: forwardRules.id, userId: forwardRules.userId, name: forwardRules.name,
      sourcePort: forwardRules.sourcePort, groupId: forwardRules.forwardGroupId, isTemplate: forwardRules.isForwardGroupTemplate,
    }).from(forwardRules).where(inArray(forwardRules.id, chunk));
    for (const p of parents as any[]) {
      parentByRuleId.set(Number(p.id), { userId: Number(p.userId), name: String(p.name || ""), sourcePort: Number(p.sourcePort), groupId: Number(p.groupId || 0), isTemplate: rowBool(p.isTemplate) });
    }
  }
  const membersByGroupId = new Map<number, any[]>();
  for (const chunk of inChunks(groupIds, 400)) {
    const members = await db.select({
      id: forwardGroupMembers.id, groupId: forwardGroupMembers.groupId, hostId: forwardGroupMembers.hostId,
      isEnabled: forwardGroupMembers.isEnabled, priority: forwardGroupMembers.priority,
    }).from(forwardGroupMembers).where(and(inArray(forwardGroupMembers.groupId, chunk), eq(forwardGroupMembers.isEnabled, true)));
    for (const m of members as any[]) {
      const gid = Number(m.groupId || 0);
      const list = membersByGroupId.get(gid);
      if (list) list.push(m); else membersByGroupId.set(gid, [m]);
    }
  }
  for (const list of membersByGroupId.values()) list.sort((a, b) => Number(a.priority) - Number(b.priority));

  return rows.map((row) => {
    const parent = parentByRuleId.get(Number(row.forwardGroupRuleId || 0));
    const matchesParent = !!parent?.isTemplate && parent.groupId > 0 && parent.groupId === Number(row.forwardGroupId || 0);
    return {
      logicalRuleName: matchesParent ? parent.name : row.name,
      rule: {
        id: row.id, name: row.name, sourcePort: row.sourcePort, quotaSourcePort: matchesParent ? parent.sourcePort : row.sourcePort,
        hostId: row.hostId, tunnelId: row.tunnelId, forwardGroupId: row.forwardGroupId,
        forwardGroupRuleId: row.forwardGroupRuleId, forwardGroupMemberId: row.forwardGroupMemberId,
        userId: matchesParent ? parent.userId : Number(row.userId),
        isEnabled: row.isEnabled, isRunning: row.isRunning, pendingDelete: row.pendingDelete,
        trafficLimit: row.trafficLimit, quotaUsedIn: row.quotaUsedIn, adminManaged: row.adminManaged,
        rateLimitMbps: row.rateLimitMbps, expiresAt: row.expiresAt, ruleLimitReason: row.ruleLimitReason,
      },
      tunnel: Number(row.trafficTunnelId || 0) > 0 ? {
        id: row.trafficTunnelId, entryHostId: row.trafficTunnelEntryHostId, entryGroupId: row.trafficTunnelEntryGroupId,
        exitHostId: row.trafficTunnelExitHostId, mode: row.trafficTunnelMode, trafficMultiplier: row.trafficTunnelMultiplier,
        loadBalanceEnabled: row.trafficTunnelLoadBalanceEnabled, loadBalanceStrategy: row.trafficTunnelLoadBalanceStrategy,
      } : null,
      group: Number(row.trafficGroupId || 0) > 0 ? {
        id: row.trafficGroupId, groupMode: row.trafficGroupMode, trafficMultiplier: row.trafficGroupMultiplier,
        members: membersByGroupId.get(Number(row.trafficGroupId)) || [],
      } : null,
    };
  });
}

const emptyForwardRuleCategoryCounts = () => ({ all: 0, local: 0, tunnel: 0, chain: 0, group: 0 });

async function queryRuleTotals(filter: { fromSql: string; whereSql: string; params: any[] }) {
  const q = quoteIdentifier;
  const rows = await queryRaw<{ totalItems: number; activeItems: number }>(
    `SELECT COUNT(*) AS ${q("totalItems")}, COALESCE(SUM(CASE WHEN ${col("r", "isEnabled")} = ${boolLiteral(true)} THEN 1 ELSE 0 END), 0) AS ${q("activeItems")}\n${filter.fromSql}\nWHERE ${filter.whereSql}`,
    filter.params,
  );
  return { totalItems: Number(rows[0]?.totalItems || 0), activeItems: Number(rows[0]?.activeItems || 0) };
}

export async function getForwardRulesPage(input: ForwardRuleListQuery) {
  if (!await getDb()) return { ...pageResult([], 0, input), scopeTotalItems: 0, activeItems: 0, categoryCounts: emptyForwardRuleCategoryCounts() };
  const q = quoteIdentifier;
  const scopeFilter = buildForwardRuleSqlFilter(input, { includeEntryHost: false, includeSearch: false, includeCategory: false });
  const categoryFilter = buildForwardRuleSqlFilter(input, { includeCategory: false, includeResource: false });
  const filtered = buildForwardRuleSqlFilter(input);
  const [scopeRows, totals, categoryRows] = await Promise.all([
    queryRaw<{ totalItems: number }>(`SELECT COUNT(*) AS ${q("totalItems")}\n${scopeFilter.fromSql}\nWHERE ${scopeFilter.whereSql}`, scopeFilter.params),
    queryRuleTotals(filtered),
    queryRaw<{ category: string; count: number }>(
      `SELECT ${categoryFilter.categorySql} AS ${q("category")}, COUNT(*) AS ${q("count")}\n${categoryFilter.fromSql}\nWHERE ${categoryFilter.whereSql}\nGROUP BY ${categoryFilter.categorySql}`,
      categoryFilter.params,
    ),
  ]);
  const window = pageWindowForTotal(input, totals.totalItems);
  const categoryOrder = input.category === "all" ? `${filtered.categorySql} ASC, ` : "";
  const idRows = totals.totalItems > 0
    ? await queryRaw<{ id: number }>(
      `SELECT ${col("r", "id")} AS ${q("id")}\n${filtered.fromSql}\nWHERE ${filtered.whereSql}\nORDER BY ${categoryOrder}${col("r", "sortOrder")} ASC, ${col("r", "createdAt")} DESC, ${col("r", "id")} DESC\nLIMIT ? OFFSET ?`,
      [...filtered.params, window.pageSize, window.offset],
    )
    : [];
  const ids = idRows.map((r) => Number(r.id)).filter((id) => id > 0);
  const byId = new Map((await getForwardRulesByIds(ids)).map((r: any) => [Number(r.id), r]));
  const items = ids.map((id) => byId.get(id)).filter(Boolean);
  const categoryCounts = emptyForwardRuleCategoryCounts();
  for (const row of categoryRows) {
    const cat = String(row.category || "") as ForwardRuleSortCategory;
    if (cat in categoryCounts) categoryCounts[cat] = Number(row.count || 0);
  }
  categoryCounts.all = categoryCounts.local + categoryCounts.tunnel + categoryCounts.chain + categoryCounts.group;
  return { ...pageResult(items, totals.totalItems, window), scopeTotalItems: Number(scopeRows[0]?.totalItems || 0), activeItems: totals.activeItems, categoryCounts };
}

export async function getForwardRuleSummarySelection(input: ForwardRuleListQuery) {
  const filtered = buildForwardRuleSqlFilter(input);
  const [totals, idRows] = await Promise.all([
    queryRuleTotals(filtered),
    queryRaw<{ id: number }>(`SELECT ${col("r", "id")} AS ${quoteIdentifier("id")}\n${filtered.fromSql}\nWHERE ${filtered.whereSql}`, filtered.params),
  ]);
  return { ...totals, ruleIds: idRows.map((r) => Number(r.id)).filter((id) => id > 0) };
}

export async function getForwardRulesForUserSync(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(forwardRules).where(and(
    eq(forwardRules.userId, userId),
    sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(false)}`,
  )).orderBy(sql`${forwardRules.sortOrder} ASC`, desc(forwardRules.createdAt), desc(forwardRules.id));
}

export async function getForwardRulesForAgent(hostId?: number) {
  const db = await getDb();
  if (!db) return [];
  const conds: any[] = [
    sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    sql`(COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)} OR ${forwardRules.isRunning} = ${sqlBool(true)})`,
  ];
  if (hostId) {
    conds.push(sql`(${forwardRules.hostId} = ${hostId} OR ${forwardRules.tunnelId} IN (
      SELECT ${tunnels.id} FROM ${tunnels} WHERE ${tunnels.entryGroupId} IN (
        SELECT ${forwardGroups.id} FROM ${forwardGroups}
        INNER JOIN ${forwardGroupMembers} ON ${forwardGroupMembers.groupId} = ${forwardGroups.id}
        WHERE ${forwardGroups.groupMode} = 'entry' AND ${forwardGroups.isEnabled} = ${sqlBool(true)}
          AND ${forwardGroupMembers.memberType} = 'host' AND ${forwardGroupMembers.hostId} = ${hostId} AND ${forwardGroupMembers.isEnabled} = ${sqlBool(true)}
      )
    ))`);
  }
  return db.select().from(forwardRules).where(and(...conds)).orderBy(desc(forwardRules.createdAt));
}

export async function repairConflictingProtocolPortRules() {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(forwardRules).where(and(
    sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(false)}`,
    eq(forwardRules.isEnabled, true),
    sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
  )).orderBy(forwardRules.hostId, forwardRules.sourcePort, forwardRules.id);
  const byPort = new Map<string, any[]>();
  for (const row of rows as any[]) {
    const key = `${Number(row.hostId)}:${Number(row.sourcePort)}`;
    const items = byPort.get(key);
    if (items) items.push(row); else byPort.set(key, [row]);
  }
  const repaired: Array<{ keptRuleId: number; disabledRuleId: number; hostId: number; sourcePort: number }> = [];
  for (const items of byPort.values()) {
    if (items.length <= 1) continue;
    const [kept, ...duplicates] = items.sort((a, b) => Number(a.id) - Number(b.id));
    for (const dup of duplicates) {
      await db.update(forwardRules).set({
        isEnabled: false, isRunning: false,
        protocolBlockReason: `同一主机端口只能由一条规则管理；与规则 #${kept.id} 冲突，请合并为 TCP + UDP 后重新启用`,
        updatedAt: nowDate(),
      } as any).where(eq(forwardRules.id, Number(dup.id)));
      repaired.push({ keptRuleId: Number(kept.id), disabledRuleId: Number(dup.id), hostId: Number(dup.hostId), sourcePort: Number(dup.sourcePort) });
    }
  }
  return repaired;
}

export async function getForwardRuleById(id: number) {
  const db = await getDb();
  return db ? (await db.select().from(forwardRules).where(eq(forwardRules.id, id)).limit(1))[0] : undefined;
}

export async function getForwardRulesByTunnel(tunnelId: number) {
  const db = await getDb();
  return db ? db.select().from(forwardRules).where(eq(forwardRules.tunnelId, tunnelId)).orderBy(desc(forwardRules.createdAt)) : [];
}

export async function getForwardGroupTemplateRules(groupId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(forwardRules).where(and(
    eq(forwardRules.forwardGroupId, groupId),
    sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(true)}`,
    sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
  )).orderBy(desc(forwardRules.createdAt));
}

export async function getForwardGroupChildRules(groupId: number) {
  const db = await getDb();
  return db ? db.select().from(forwardRules).where(and(eq(forwardRules.forwardGroupId, groupId), sql`${forwardRules.forwardGroupRuleId} IS NOT NULL`)).orderBy(desc(forwardRules.createdAt)) : [];
}

export async function getForwardGroupChildRulesForTemplate(templateRuleId: number) {
  const db = await getDb();
  return db ? db.select().from(forwardRules).where(eq(forwardRules.forwardGroupRuleId, templateRuleId)).orderBy(desc(forwardRules.createdAt)) : [];
}

export async function getForwardGroupChildRulesForMember(memberId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(forwardRules).where(and(
    eq(forwardRules.forwardGroupMemberId, memberId),
    sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
  )).orderBy(desc(forwardRules.createdAt));
}

const FORWARD_RULE_PORT_FIELDS = ["sourcePort", "targetPort", "gostRelayPort", "tunnelExitPort", "udpOverTcpPort"] as const;

export function assertIntegerForwardRulePorts(data: Record<string, unknown>) {
  for (const field of FORWARD_RULE_PORT_FIELDS) {
    const value = data[field];
    if (value === undefined || value === null) continue;
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`端口必须是 0-65535 之间的整数：${field}`);
  }
}

export async function createForwardRule(rule: InsertForwardRule) {
  if (!await getDb()) throw new Error("Database not available");
  const payload = { ...(rule as any) };
  assertIntegerForwardRulePorts(payload);
  if (payload.sortOrder === undefined && !payload.forwardGroupRuleId && !payload.forwardGroupMemberId) {
    payload.sortOrder = await nextForwardRuleSortOrder(Number(payload.userId || 0), await forwardRuleCategoryForPayload(payload));
  }
  const id = await withDatabaseTransaction(() => insertAndGetId("forward_rules", payload));
  const created = await getForwardRuleById(id).catch(() => undefined);
  await invalidateRuleDashboardSummaries(created);
  await recordConfigAuditEvent({ resourceType: "forward_rule", resourceId: id, hostId: Number((created as any)?.hostId || 0), action: "create", after: created });
  return id;
}

export async function reorderForwardRules(category: ForwardRuleSortCategory, ids: number[], userId?: number, startIndex = 0) {
  if (!await getDb()) throw new Error("Database not available");
  const orderedIds = ids.map((id) => Math.floor(Number(id))).filter((id) => Number.isInteger(id) && id > 0);
  if (orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length) throw new Error("排序数据无效");
  const idList = inList(orderedIds);
  const q = quoteIdentifier;
  const rows = await queryRaw<any>(
    `SELECT ${col("r", "id")} AS ${q("id")}, ${col("r", "userId")} AS ${q("userId")}, ${col("r", "tunnelId")} AS ${q("tunnelId")},
            ${col("r", "forwardGroupId")} AS ${q("forwardGroupId")}, ${col("g", "groupMode")} AS ${q("groupMode")}
       FROM ${q("forward_rules")} r LEFT JOIN ${q("forward_groups")} g ON ${col("g", "id")} = ${col("r", "forwardGroupId")}
      WHERE ${col("r", "id")} IN ${idList.sql} AND ${col("r", "pendingDelete")} = ? AND ${col("r", "forwardGroupRuleId")} IS NULL
        AND ${col("r", "id")} NOT IN (SELECT ${q("ruleId")} FROM ${q("forward_group_members")} WHERE ${q("ruleId")} IS NOT NULL)
        ${userId ? `AND ${col("r", "userId")} = ?` : ""}`,
    [...idList.params, boolValue(false), ...(userId ? [userId] : [])],
  );
  if (rows.length !== orderedIds.length) throw new Error("排序中包含不存在或无权访问的规则");
  if (rows.some((row: any) => forwardRuleCategoryFromRow(row) !== category)) throw new Error("排序规则类型不一致");
  const base = Math.max(0, Math.floor(Number(startIndex) || 0));
  await withDatabaseTransaction(async () => {
    for (const [index, id] of orderedIds.entries()) {
      await executeRaw(`UPDATE ${q("forward_rules")} SET ${q("sortOrder")} = ? WHERE ${q("id")} = ?`, [base + index, id]);
    }
  });
}

export async function updateForwardRule(id: number, data: Partial<InsertForwardRule>) {
  if (!await getDb()) return;
  assertIntegerForwardRulePorts(data as Record<string, unknown>);
  const audit = shouldAuditConfigPatch(data as any);
  const before = audit ? await getForwardRuleById(id).catch(() => undefined) : undefined;
  const save = async () => (await getDb())!.update(forwardRules).set({ ...data, updatedAt: nowDate() }).where(eq(forwardRules.id, id));
  const stockKeys = ["userId", "hostId", "tunnelId", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "pendingDelete"] as const;
  if (stockKeys.some((key) => Object.hasOwn(data, key))) {
    await withDatabaseTransaction(async () => {
      const expected = await getForwardRuleById(id);
      if (!expected) return;
      const q = quoteIdentifier;
      const [current] = await queryRaw<any>(`SELECT * FROM ${q("forward_rules")} WHERE ${q("id")} = ?${getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE"}`, [id]);
      if (!current || stockKeys.some((key) => Number(current[key] || 0) !== Number((expected as any)[key] || 0))) throw new Error("规则已变更，请刷新后重试");
      return save();
    });
  } else {
    await save();
  }
  if (audit && before) {
    const after = await getForwardRuleById(id).catch(() => undefined);
    await invalidateRuleDashboardSummaries(before);
    await invalidateRuleDashboardSummaries(after);
    await recordConfigAuditEvent({ resourceType: "forward_rule", resourceId: id, hostId: Number((after as any)?.hostId || (before as any)?.hostId || 0), action: "update", before, after });
  }
}

export async function resetForwardRulesForUserSync(userId: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(forwardRules).set({ isRunning: false, updatedAt: nowDate() }).where(and(
    eq(forwardRules.userId, userId), eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false), eq(forwardRules.isForwardGroupTemplate, false),
  ));
}

export async function deleteForwardRule(id: number) {
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    const before = await getForwardRuleById(id).catch(() => undefined);
    await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, id));
    await db.update(forwardRules).set({ isEnabled: false, isRunning: false, pendingDelete: true, updatedAt: nowDate() }).where(eq(forwardRules.id, id));
    await invalidateRuleDashboardSummaries(before);
    if (before) await recordConfigAuditEvent({ resourceType: "forward_rule", resourceId: id, hostId: Number((before as any).hostId || 0), action: "delete", before });
  });
}

export async function markForwardRulePendingDelete(id: number) {
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    const before = await getForwardRuleById(id).catch(() => undefined);
    await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, id));
    await db.update(forwardRules).set({
      isEnabled: false,
      isRunning: sql`CASE WHEN COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(true)} THEN ${sqlBool(false)} ELSE ${sqlBool(true)} END`,
      pendingDelete: true,
      updatedAt: nowDate(),
    }).where(and(eq(forwardRules.id, id), eq(forwardRules.pendingDelete, false)));
    await invalidateRuleDashboardSummaries(before);
  });
}

export async function settlePendingForwardGroupTemplates(hostId?: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(forwardRules).set({ isRunning: false, updatedAt: nowDate() }).where(and(
    eq(forwardRules.isForwardGroupTemplate, true), eq(forwardRules.pendingDelete, true), eq(forwardRules.isRunning, true),
    ...(hostId ? [eq(forwardRules.hostId, hostId)] : []),
  ));
}

export async function finalizeForwardRuleDelete(id: number) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    const before = await getForwardRuleById(id);
    if (!before?.pendingDelete) return;
    const q = quoteIdentifier;
    const retained = await queryRaw<{ id: number }>(
      `SELECT ${col("child", "id")} AS ${q("id")} FROM ${q("forward_rules")} child
       JOIN ${q("forward_rules")} parent ON ${col("parent", "id")} = ${col("child", "forwardGroupRuleId")}
       JOIN ${q("forward_groups")} g ON ${col("g", "id")} = ${col("child", "forwardGroupId")}
       WHERE ${col("child", "id")} = ? AND ${col("parent", "pendingDelete")} = ${boolLiteral(false)}
         AND ${col("parent", "isForwardGroupTemplate")} = ${boolLiteral(true)}
         AND ${col("parent", "forwardGroupId")} = ${col("g", "id")} AND ${col("g", "groupMode")} = 'port' LIMIT 1`,
      [id],
    );
    if (retained.length) {
      await db.update(forwardRules).set({ isRunning: false, updatedAt: nowDate() }).where(eq(forwardRules.id, id));
      return;
    }
    await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, id));
    await executeRaw(`DELETE FROM ${q("resource_traffic_baselines")} WHERE ${q("ruleId")} = ?`, [id]);
    await db.update(forwardGroupMembers).set({ ruleId: null, updatedAt: nowDate() } as any).where(eq(forwardGroupMembers.ruleId, id));
    await db.delete(forwardRules).where(and(eq(forwardRules.id, id), eq(forwardRules.pendingDelete, true)));
  });
}

export async function purgeSettledPendingForwardRuleDeletes() {
  const db = await getDb();
  if (!db) return 0;
  await settlePendingForwardGroupTemplates();
  const q = quoteIdentifier;
  const rows = await db.select({ id: forwardRules.id }).from(forwardRules).where(and(
    eq(forwardRules.pendingDelete, true),
    eq(forwardRules.isRunning, false),
    sql.raw(`NOT EXISTS (SELECT 1 FROM ${q("forward_rules")} parent
      JOIN ${q("forward_groups")} g ON ${col("g", "id")} = ${col("parent", "forwardGroupId")}
      WHERE ${col("parent", "id")} = ${q("forward_rules")}.${q("forwardGroupRuleId")}
        AND ${col("parent", "pendingDelete")} = ${boolLiteral(false)}
        AND ${col("parent", "isForwardGroupTemplate")} = ${boolLiteral(true)}
        AND ${col("g", "id")} = ${q("forward_rules")}.${q("forwardGroupId")}
        AND ${col("g", "groupMode")} = 'port')`),
  ));
  let count = 0;
  for (const id of uniquePositiveIds((rows as any[]).map((r) => r?.id))) {
    await finalizeForwardRuleDelete(id);
    count += 1;
  }
  return count;
}

export async function markOrphanedForwardGroupTemplatesPendingDelete(hostId?: number) {
  const db = await getDb();
  if (!db) return 0;
  const templates = await db.select({ id: forwardRules.id }).from(forwardRules).where(and(
    eq(forwardRules.isForwardGroupTemplate, true),
    eq(forwardRules.pendingDelete, false),
    sql`(${forwardRules.forwardGroupId} IS NULL OR NOT EXISTS (SELECT 1 FROM ${forwardGroups} WHERE ${forwardGroups.id} = ${forwardRules.forwardGroupId}))`,
    ...(hostId ? [eq(forwardRules.hostId, hostId)] : []),
  ));
  let count = 0;
  for (const id of uniquePositiveIds((templates as any[]).map((t) => t.id))) {
    await withKeyedTaskLock(`rule:${id}`, async () => {
      const current = (await db.select({
        id: forwardRules.id, forwardGroupId: forwardRules.forwardGroupId,
        isForwardGroupTemplate: forwardRules.isForwardGroupTemplate, pendingDelete: forwardRules.pendingDelete,
      }).from(forwardRules).where(eq(forwardRules.id, id)).limit(1))[0] as any;
      if (!current || boolValue(current.pendingDelete) || !boolValue(current.isForwardGroupTemplate)) return;
      const gid = Number(current.forwardGroupId || 0);
      if (gid > 0 && (await db.select({ id: forwardGroups.id }).from(forwardGroups).where(eq(forwardGroups.id, gid)).limit(1)).length > 0) return;
      const children = await db.select({ id: forwardRules.id, pendingDelete: forwardRules.pendingDelete }).from(forwardRules).where(eq(forwardRules.forwardGroupRuleId, id));
      if ((children as any[]).some((c) => !boolValue(c.pendingDelete))) return;
      await deleteForwardRule(id);
      count += 1;
    });
  }
  return count;
}

export async function toggleForwardRule(id: number, isEnabled: boolean) {
  const db = await getDb();
  if (!db) return;
  const before = await getForwardRuleById(id).catch(() => undefined);
  await db.update(forwardRules).set({
    isEnabled, disabledByTunnel: false, disabledByGroup: false, disabledByUser: false,
    ...(isEnabled ? { isRunning: false, protocolBlockReason: null } : {}),
    updatedAt: nowDate(),
  } as any).where(eq(forwardRules.id, id));
  if (before) {
    const after = await getForwardRuleById(id).catch(() => undefined);
    await invalidateRuleDashboardSummaries(before);
    await invalidateRuleDashboardSummaries(after);
    await recordConfigAuditEvent({ resourceType: "forward_rule", resourceId: id, hostId: Number((after as any)?.hostId || (before as any).hostId || 0), action: "update", before, after });
  }
}

export async function updateRuleRunningStatus(id: number, isRunning: boolean, runtimeDiagnostic?: string | null) {
  const db = await getDb();
  if (!db) return;
  const rule = await getForwardRuleById(id);
  if (rule && (rule as any).pendingDelete && !isRunning) {
    await finalizeForwardRuleDelete(id);
    return;
  }
  await db.update(forwardRules).set({ isRunning, ...(runtimeDiagnostic !== undefined ? { runtimeDiagnostic } : {}), updatedAt: nowDate() }).where(eq(forwardRules.id, id));
}

export async function markForwardRulesNotRunning(ids: number[]) {
  const db = await getDb();
  const ruleIds = uniquePositiveIds(ids);
  if (!db || ruleIds.length === 0) return 0;
  const updatedAt = nowDate();
  for (const chunk of inChunks(ruleIds, 400)) {
    await db.update(forwardRules).set({ isRunning: false, updatedAt }).where(inArray(forwardRules.id, chunk));
  }
  return ruleIds.length;
}

export async function disableForwardRulesOutsideHostPortRange(hostId: number, policySource?: PortPolicySource | null, reason?: string) {
  const id = Number(hostId);
  const policy = portPolicyFrom(policySource);
  if (!Number.isFinite(id) || id <= 0 || !portPolicyHasRestriction(policy)) return 0;
  const affected = (await getForwardRulesForAgent(id)).filter((r: any) => Number(r?.sourcePort || 0) > 0 && !isPortAllowedByPolicy(Number(r.sourcePort), policy));
  const ids = uniquePositiveIds(affected.map((r: any) => r.id));
  if (ids.length === 0) return 0;
  const message = String(reason || `入口端口不在当前主机允许范围 ${describePortPolicy(policy)} 内，请修改端口后再启用。`).slice(0, 300);
  const now = Math.floor(Date.now() / 1000);
  const q = quoteIdentifier;
  for (const chunk of inChunks(ids, 400)) {
    await executeRaw(
      `UPDATE ${q("forward_rules")} SET ${q("isEnabled")} = ?, ${q("isRunning")} = ?, ${q("protocolBlockReason")} = ?, ${q("updatedAt")} = ? WHERE ${q("id")} IN ${inList(chunk).sql}`,
      [boolValue(false), boolValue(false), message, now, ...chunk],
    );
  }
  return affected.length;
}
