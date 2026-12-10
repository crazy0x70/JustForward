import { and, eq, sql } from "drizzle-orm";
import { forwardGroups, forwardRules, hosts, tunnels } from "../../drizzle/schema";
import { getDb } from "../dbRuntime";
import { sqlCountAll } from "../dbCompat";
import { getTotalTraffic, getTrafficSummaryByRule } from "./metricsRepository";
import { clampPositiveInt, epochSeconds, sqlBool } from "./repositoryUtils";
import { resolveDashboardTrafficRuleIdentity } from "../dashboardTrafficIdentity";
import { HOST_ONLINE_TTL_MS } from "../hostHeartbeatPolicy";

type DashboardTrafficBreakdownItem = { id: number; name: string; bytesIn: number; bytesOut: number; totalBytes: number };
type TrafficSummaryItem = { ruleId: number; hostId: number; bytesIn: number; bytesOut: number; connections: number };
type RuleTrafficBucket = "tunnelRules" | "portRules" | "forwardGroupRules";
type RuleTrafficMeta = {
  trafficId: number;
  name: string;
  forwardType: string;
  tunnelId: number | null;
  forwardGroupId: number | null;
  forwardGroupRuleId: number | null;
  forwardGroupMemberId: number | null;
  forwardGroupMode: string | null;
  isForwardGroupTemplate: boolean;
};

const emptyTrafficBreakdown = () => ({
  tunnelRules: [] as DashboardTrafficBreakdownItem[],
  portRules: [] as DashboardTrafficBreakdownItem[],
  forwardGroupRules: [] as DashboardTrafficBreakdownItem[],
});

function addTraffic(map: Map<number, DashboardTrafficBreakdownItem>, id: number, name: string, bytesIn: number, bytesOut: number) {
  const totalBytes = bytesIn + bytesOut;
  if (!id || totalBytes <= 0) return;
  const prev = map.get(id);
  if (prev) { prev.bytesIn += bytesIn; prev.bytesOut += bytesOut; prev.totalBytes += totalBytes; return; }
  map.set(id, { id, name, bytesIn, bytesOut, totalBytes });
}

const sortTrafficItems = (map: Map<number, DashboardTrafficBreakdownItem>, limit: number) =>
  Array.from(map.values()).sort((a, b) => b.totalBytes - a.totalBytes).slice(0, limit);

function getRuleTrafficBucket(rule: RuleTrafficMeta | undefined): RuleTrafficBucket {
  if (rule?.isForwardGroupTemplate || rule?.forwardGroupId || rule?.forwardGroupRuleId || rule?.forwardGroupMemberId) {
    return rule?.forwardGroupMode === "port" ? "portRules" : "forwardGroupRules";
  }
  return rule?.tunnelId ? "tunnelRules" : "portRules";
}

function hostOnlineSelect() {
  const freshSince = epochSeconds(new Date(Date.now() - HOST_ONLINE_TTL_MS));
  return {
    totalHosts: sqlCountAll(),
    onlineHosts: sql<number>`COALESCE(SUM(CASE WHEN ${hosts.isOnline} = ${sqlBool(true)} AND ${hosts.lastHeartbeat} >= ${freshSince} THEN 1 ELSE 0 END), 0)`,
  };
}

export async function getDashboardStats(userId?: number, opts: { includeTraffic?: boolean } = {}) {
  const db = await getDb();
  if (!db) return { totalHosts: 0, onlineHosts: 0, totalRules: 0, activeRules: 0, totalTrafficIn: 0, totalTrafficOut: 0 };
  const ruleConditions = [eq(forwardRules.pendingDelete, false), sql`${forwardRules.forwardGroupRuleId} IS NULL`, ...(userId ? [eq(forwardRules.userId, userId)] : [])];
  const [hostRows, ruleRows, traffic] = await Promise.all([
    db.select(hostOnlineSelect()).from(hosts).where((userId ? eq(hosts.userId, userId) : undefined) as any),
    db.select({ totalRules: sqlCountAll(), activeRules: sql<number>`SUM(CASE WHEN ${forwardRules.isEnabled} = ${sqlBool(true)} THEN 1 ELSE 0 END)` }).from(forwardRules).where(and(...ruleConditions)),
    opts.includeTraffic === false ? Promise.resolve({ totalIn: 0, totalOut: 0 }) : getTotalTraffic(userId),
  ]);
  return {
    totalHosts: Number(hostRows[0]?.totalHosts) || 0,
    onlineHosts: Number(hostRows[0]?.onlineHosts) || 0,
    totalRules: Number(ruleRows[0]?.totalRules) || 0,
    activeRules: Number(ruleRows[0]?.activeRules) || 0,
    totalTrafficIn: traffic.totalIn,
    totalTrafficOut: traffic.totalOut,
  };
}

export async function getAdminQuickStartStats() {
  const db = await getDb();
  if (!db) return { totalHosts: 0, onlineHosts: 0, totalTunnels: 0, totalForwardGroups: 0, totalRules: 0 };
  const [hostRows, tunnelRows, groupRows, ruleRows] = await Promise.all([
    db.select(hostOnlineSelect()).from(hosts),
    db.select({ totalTunnels: sqlCountAll() }).from(tunnels),
    db.select({ totalForwardGroups: sqlCountAll() }).from(forwardGroups),
    db.select({ totalRules: sqlCountAll() }).from(forwardRules).where(and(eq(forwardRules.pendingDelete, false), sql`${forwardRules.forwardGroupRuleId} IS NULL`)),
  ]);
  return {
    totalHosts: Number(hostRows[0]?.totalHosts) || 0,
    onlineHosts: Number(hostRows[0]?.onlineHosts) || 0,
    totalTunnels: Number(tunnelRows[0]?.totalTunnels) || 0,
    totalForwardGroups: Number(groupRows[0]?.totalForwardGroups) || 0,
    totalRules: Number(ruleRows[0]?.totalRules) || 0,
  };
}

async function queryByIdChunks<T>(ids: number[], run: (chunk: number[]) => Promise<T[]>) {
  const rows: T[] = [];
  for (let offset = 0; offset < ids.length; offset += 400) rows.push(...await run(ids.slice(offset, offset + 400)));
  return rows;
}

export async function getDashboardTrafficBreakdown(opts: { userId?: number; since?: Date; limit?: number } = {}) {
  const db = await getDb();
  if (!db) return emptyTrafficBreakdown();
  const limit = clampPositiveInt(opts.limit, 30, 100);
  const since = opts.since ?? new Date(Date.now() - 24 * 60 * 60 * 1000);
  const summaries = await getTrafficSummaryByRule({ userId: opts.userId, since, includeLatency: false }) as TrafficSummaryItem[];
  if (summaries.length === 0) return emptyTrafficBreakdown();

  const inClause = (chunk: number[]) => sql`${forwardRules.id} IN (${sql.join(chunk.map((id) => sql`${id}`), sql`, `)})`;
  const ruleIds = Array.from(new Set(summaries.map((item) => Number(item.ruleId)).filter(Boolean)));
  const ruleRows = await queryByIdChunks(ruleIds, (chunk) => db.select({
    id: forwardRules.id,
    name: forwardRules.name,
    forwardType: forwardRules.forwardType,
    tunnelId: forwardRules.tunnelId,
    forwardGroupId: forwardRules.forwardGroupId,
    forwardGroupRuleId: forwardRules.forwardGroupRuleId,
    forwardGroupMemberId: forwardRules.forwardGroupMemberId,
    forwardGroupMode: forwardGroups.groupMode,
    isForwardGroupTemplate: forwardRules.isForwardGroupTemplate,
  }).from(forwardRules).leftJoin(forwardGroups, eq(forwardGroups.id, forwardRules.forwardGroupId)).where(inClause(chunk)));

  const templateRuleIds = Array.from(new Set(ruleRows.map((row: any) => Number(row.forwardGroupRuleId || 0)).filter((id) => Number.isInteger(id) && id > 0)));
  const templateRows = await queryByIdChunks(templateRuleIds, (chunk) =>
    db.select({ id: forwardRules.id, name: forwardRules.name }).from(forwardRules).where(inClause(chunk)),
  );
  const templateNames = new Map<number, string>(templateRows.map((row: any) => [Number(row.id), String(row.name || "").trim()]));

  const ruleMeta = new Map<number, RuleTrafficMeta>();
  for (const row of ruleRows as any[]) {
    const identity = resolveDashboardTrafficRuleIdentity(row.id, row, templateNames);
    ruleMeta.set(Number(row.id), {
      trafficId: identity.id,
      name: identity.name,
      forwardType: String(row.forwardType || ""),
      tunnelId: row.tunnelId ? Number(row.tunnelId) : null,
      forwardGroupId: row.forwardGroupId ? Number(row.forwardGroupId) : null,
      forwardGroupRuleId: row.forwardGroupRuleId ? Number(row.forwardGroupRuleId) : null,
      forwardGroupMemberId: row.forwardGroupMemberId ? Number(row.forwardGroupMemberId) : null,
      forwardGroupMode: row.forwardGroupMode ? String(row.forwardGroupMode) : null,
      isForwardGroupTemplate: !!row.isForwardGroupTemplate,
    });
  }

  const totalsByBucket: Record<RuleTrafficBucket, Map<number, DashboardTrafficBreakdownItem>> = {
    tunnelRules: new Map(),
    portRules: new Map(),
    forwardGroupRules: new Map(),
  };
  for (const item of summaries) {
    const ruleId = Number(item.ruleId);
    const rule = ruleMeta.get(ruleId);
    addTraffic(totalsByBucket[getRuleTrafficBucket(rule)], rule?.trafficId || ruleId, rule?.name || `规则 #${ruleId}`, Number(item.bytesIn) || 0, Number(item.bytesOut) || 0);
  }
  return {
    tunnelRules: sortTrafficItems(totalsByBucket.tunnelRules, limit),
    portRules: sortTrafficItems(totalsByBucket.portRules, limit),
    forwardGroupRules: sortTrafficItems(totalsByBucket.forwardGroupRules, limit),
  };
}
