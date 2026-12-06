import { and, eq, inArray, sql } from "drizzle-orm";
import {
  forwardRules,
  forwardGroups,
  hosts,
  tunnels,
  userForwardGroupPermissions,
  userHostPermissions,
  userTunnelPermissions,
} from "../../drizzle/schema";
import { afterDatabaseCommit, getDb, withDatabaseTransaction } from "../dbRuntime";
import { sqlCountAll, sqlCountDistinct } from "../dbCompat";
import { clearLinkAccessScopeCache } from "../linkAccessView";

let lastPermissionLookupWarningAt = 0;

function warnPermissionLookupFailure(error: unknown) {
  const now = Date.now();
  if (now - lastPermissionLookupWarningAt < 60_000) return;
  lastPermissionLookupWarningAt = now;
  console.warn("[Permissions] optional resource lookup failed; direct user-owned resources remain available:", error instanceof Error ? error.message : String(error));
}

// ==================== User-Host Permissions ====================

function compareTunnelDisplayOrder(a: any, b: any) {
  const sortA = Number(a?.sortOrder || 0);
  const sortB = Number(b?.sortOrder || 0);
  if (sortA !== sortB) return sortA - sortB;
  const createdA = Number(a?.createdAt || 0);
  const createdB = Number(b?.createdAt || 0);
  if (createdA !== createdB) return createdB - createdA;
  return Number(b?.id || 0) - Number(a?.id || 0);
}

/** 获取某用户被授权的主机ID列表（纯手动授权） */
export async function getUserAllowedHostIds(userId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ hostId: userHostPermissions.hostId }).from(userHostPermissions).where(eq(userHostPermissions.userId, userId));
  return rows.map((r: any) => Number(r.hostId)).filter((id: number) => Number.isFinite(id) && id > 0);
}

export async function getUserEffectiveAllowedHostIds(userId: number): Promise<number[]> {
  return getUserAllowedHostIds(userId);
}

export async function getUserAllowedHosts(userId: number) {
  const db = await getDb();
  if (!db) return [];
  const hostIds = await getUserEffectiveAllowedHostIds(userId);
  if (hostIds.length === 0) return [];
  const rows: any[] = [];
  for (let offset = 0; offset < hostIds.length; offset += 500) {
    rows.push(...await db.select().from(hosts).where(inArray(hosts.id, hostIds.slice(offset, offset + 500))));
  }
  return rows;
}

export async function setUserHostPermissions(userId: number, hostIds: number[]) {
  const uniqueIds = Array.from(new Set(hostIds.map(Number).filter((id) => Number.isFinite(id) && id > 0)));
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    await db.delete(userHostPermissions).where(eq(userHostPermissions.userId, userId));
    for (let offset = 0; offset < uniqueIds.length; offset += 400) {
      await db.insert(userHostPermissions).values(uniqueIds.slice(offset, offset + 400).map((hostId) => ({ userId, hostId })));
    }
    await afterDatabaseCommit(() => clearLinkAccessScopeCache());
  });
}

export async function getHostAllowedUserIds(hostId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ userId: userHostPermissions.userId }).from(userHostPermissions).where(eq(userHostPermissions.hostId, hostId));
  return rows.map((r: any) => r.userId);
}

export async function checkUserHostPermission(userId: number, hostId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const rows = await db.select().from(userHostPermissions).where(
    and(eq(userHostPermissions.userId, userId), eq(userHostPermissions.hostId, hostId)),
  ).limit(1);
  return rows.length > 0;
}

export async function deleteHostPermissions(hostId: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(userHostPermissions).where(eq(userHostPermissions.hostId, hostId));
  await afterDatabaseCommit(() => clearLinkAccessScopeCache());
}

export async function deleteUserPermissions(userId: number) {
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    await db.delete(userHostPermissions).where(eq(userHostPermissions.userId, userId));
    await db.delete(userTunnelPermissions).where(eq(userTunnelPermissions.userId, userId));
    await db.delete(userForwardGroupPermissions).where(eq(userForwardGroupPermissions.userId, userId));
    await afterDatabaseCommit(() => clearLinkAccessScopeCache());
  });
}

// ==================== User Rule/Port Count ====================

export async function getUserRuleCount(userId: number): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const r = await db.select({ count: sqlCountAll() }).from(forwardRules).where(and(
    eq(forwardRules.userId, userId),
    eq(forwardRules.pendingDelete, false),
    sql`${forwardRules.forwardGroupRuleId} IS NULL`,
  ));
  return Number(r[0]?.count) || 0;
}

export async function getUserPortCount(userId: number): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const r = await db.select({ count: sqlCountDistinct(forwardRules.sourcePort) }).from(forwardRules).where(and(
    eq(forwardRules.userId, userId),
    eq(forwardRules.pendingDelete, false),
    sql`${forwardRules.forwardGroupRuleId} IS NULL`,
  ));
  return Number(r[0]?.count) || 0;
}

export async function getAllUserHostPermissions(): Promise<Array<{ userId: number; hostId: number }>> {
  const db = await getDb();
  if (!db) return [];
  return db.select({ userId: userHostPermissions.userId, hostId: userHostPermissions.hostId }).from(userHostPermissions);
}

export async function getAllUserTunnelPermissions(): Promise<Array<{ userId: number; tunnelId: number }>> {
  const db = await getDb();
  if (!db) return [];
  return db.select({ userId: userTunnelPermissions.userId, tunnelId: userTunnelPermissions.tunnelId }).from(userTunnelPermissions);
}

export async function getUserAllowedTunnelIds(userId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ tunnelId: userTunnelPermissions.tunnelId }).from(userTunnelPermissions).where(eq(userTunnelPermissions.userId, userId));
  return rows.map((r: any) => Number(r.tunnelId)).filter((id: number) => Number.isFinite(id) && id > 0);
}

export async function getUserEffectiveAllowedTunnelIds(userId: number): Promise<number[]> {
  return getUserAllowedTunnelIds(userId);
}

export async function getUserManualAllowedForwardGroupIds(userId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ forwardGroupId: userForwardGroupPermissions.forwardGroupId }).from(userForwardGroupPermissions).where(eq(userForwardGroupPermissions.userId, userId));
  return rows.map((r: any) => Number(r.forwardGroupId)).filter((id: number) => Number.isFinite(id) && id > 0);
}

export async function getUserAllowedForwardGroupIds(userId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const [ownedRows, manualRows] = await Promise.all([
    db.select({ id: forwardGroups.id }).from(forwardGroups).where(eq(forwardGroups.userId, userId)).catch((error: unknown) => {
      warnPermissionLookupFailure(error);
      return [];
    }),
    getUserManualAllowedForwardGroupIds(userId).catch((error) => {
      warnPermissionLookupFailure(error);
      return [];
    }),
  ]);
  return Array.from(new Set([
    ...ownedRows.map((row: any) => Number(row.id)),
    ...manualRows,
  ]));
}

export async function setUserForwardGroupPermissions(userId: number, forwardGroupIds: number[]) {
  const uniqueIds = Array.from(new Set(forwardGroupIds.map(Number).filter((id) => Number.isFinite(id) && id > 0)));
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    await db.delete(userForwardGroupPermissions).where(eq(userForwardGroupPermissions.userId, userId));
    for (let offset = 0; offset < uniqueIds.length; offset += 400) {
      await db.insert(userForwardGroupPermissions).values(uniqueIds.slice(offset, offset + 400).map((forwardGroupId) => ({ userId, forwardGroupId })));
    }
    await afterDatabaseCommit(() => clearLinkAccessScopeCache());
  });
}

export async function checkUserForwardGroupPermission(userId: number, forwardGroupId: number): Promise<boolean> {
  const allowedIds = await getUserAllowedForwardGroupIds(userId);
  return allowedIds.includes(Number(forwardGroupId));
}

export async function deleteForwardGroupPermissions(forwardGroupId: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(userForwardGroupPermissions).where(eq(userForwardGroupPermissions.forwardGroupId, forwardGroupId));
  await afterDatabaseCommit(() => clearLinkAccessScopeCache());
}

export async function getTunnelsForUser(userId: number) {
  const db = await getDb();
  if (!db) return [];
  const owned = await db.select().from(tunnels).where(eq(tunnels.userId, userId));
  const allowedTunnelIds = await getUserEffectiveAllowedTunnelIds(userId);
  if (allowedTunnelIds.length === 0) return owned.sort(compareTunnelDisplayOrder);
  const merged = new Map<number, any>();
  for (const tunnel of owned) merged.set(tunnel.id, tunnel);
  for (let offset = 0; offset < allowedTunnelIds.length; offset += 500) {
    const allowed = await db.select().from(tunnels).where(inArray(tunnels.id, allowedTunnelIds.slice(offset, offset + 500)));
    for (const tunnel of allowed) merged.set(tunnel.id, tunnel);
  }
  return Array.from(merged.values()).sort(compareTunnelDisplayOrder);
}

export async function setUserTunnelPermissions(userId: number, tunnelIds: number[]) {
  const uniqueIds = Array.from(new Set(tunnelIds.map(Number).filter((id) => Number.isFinite(id) && id > 0)));
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    await db.delete(userTunnelPermissions).where(eq(userTunnelPermissions.userId, userId));
    for (let offset = 0; offset < uniqueIds.length; offset += 400) {
      await db.insert(userTunnelPermissions).values(uniqueIds.slice(offset, offset + 400).map((tunnelId) => ({ userId, tunnelId })));
    }
    await afterDatabaseCommit(() => clearLinkAccessScopeCache());
  });
}

export async function checkUserTunnelPermission(userId: number, tunnelId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const rows = await db.select().from(userTunnelPermissions).where(
    and(eq(userTunnelPermissions.userId, userId), eq(userTunnelPermissions.tunnelId, tunnelId)),
  ).limit(1);
  return rows.length > 0;
}

export async function deleteTunnelPermissions(tunnelId: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(userTunnelPermissions).where(eq(userTunnelPermissions.tunnelId, tunnelId));
  await afterDatabaseCommit(() => clearLinkAccessScopeCache());
}
