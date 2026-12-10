import { and, eq, inArray, sql } from "drizzle-orm";
import {
  forwardRules,
  forwardGroups,
  hosts,
  userForwardGroupPermissions,
  userHostPermissions,
  userTunnelPermissions,
} from "../../drizzle/schema";
import { afterDatabaseCommit, getDb, withDatabaseTransaction } from "../dbRuntime";
import { sqlCountAll, sqlCountDistinct } from "../dbCompat";
import { clearLinkAccessScopeCache } from "../linkAccessView";
import { inChunks, uniquePositiveIds } from "./repositoryUtils";

let lastPermissionLookupWarningAt = 0;

function warnPermissionLookupFailure(error: unknown) {
  const now = Date.now();
  if (now - lastPermissionLookupWarningAt < 60_000) return;
  lastPermissionLookupWarningAt = now;
  console.warn("[Permissions] optional resource lookup failed; direct user-owned resources remain available:", error instanceof Error ? error.message : String(error));
}

async function listUserPermissionIds(table: any, userIdCol: any, resourceCol: any, userId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ resourceId: resourceCol }).from(table).where(eq(userIdCol, userId));
  return rows.map((r: any) => Number(r.resourceId)).filter((id: number) => Number.isFinite(id) && id > 0);
}

async function replaceUserPermissions(table: any, userIdCol: any, resourceKey: string, userId: number, ids: number[]) {
  const uniqueIds = uniquePositiveIds(ids);
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    await db.delete(table).where(eq(userIdCol, userId));
    for (const chunk of inChunks(uniqueIds, 400)) {
      await db.insert(table).values(chunk.map((id) => ({ userId, [resourceKey]: id })));
    }
    await afterDatabaseCommit(() => clearLinkAccessScopeCache());
  });
}

async function hasUserPermission(table: any, userIdCol: any, resourceCol: any, userId: number, resourceId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const rows = await db.select().from(table).where(and(eq(userIdCol, userId), eq(resourceCol, resourceId))).limit(1);
  return rows.length > 0;
}

// ==================== User-Host Permissions ====================

/** 获取某用户被授权的主机ID列表（纯手动授权） */
export async function getUserAllowedHostIds(userId: number): Promise<number[]> {
  return listUserPermissionIds(userHostPermissions, userHostPermissions.userId, userHostPermissions.hostId, userId);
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
  for (const chunk of inChunks(hostIds, 500)) {
    rows.push(...await db.select().from(hosts).where(inArray(hosts.id, chunk)));
  }
  return rows;
}

export async function setUserHostPermissions(userId: number, hostIds: number[]) {
  return replaceUserPermissions(userHostPermissions, userHostPermissions.userId, "hostId", userId, hostIds);
}

export async function checkUserHostPermission(userId: number, hostId: number): Promise<boolean> {
  return hasUserPermission(userHostPermissions, userHostPermissions.userId, userHostPermissions.hostId, userId, hostId);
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

async function countUserDirectRules(userId: number, countExpr: any): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const r = await db.select({ count: countExpr }).from(forwardRules).where(and(
    eq(forwardRules.userId, userId),
    eq(forwardRules.pendingDelete, false),
    sql`${forwardRules.forwardGroupRuleId} IS NULL`,
  ));
  return Number(r[0]?.count) || 0;
}

export function getUserRuleCount(userId: number): Promise<number> {
  return countUserDirectRules(userId, sqlCountAll());
}

export function getUserPortCount(userId: number): Promise<number> {
  return countUserDirectRules(userId, sqlCountDistinct(forwardRules.sourcePort));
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
  return listUserPermissionIds(userTunnelPermissions, userTunnelPermissions.userId, userTunnelPermissions.tunnelId, userId);
}

export async function getUserEffectiveAllowedTunnelIds(userId: number): Promise<number[]> {
  return getUserAllowedTunnelIds(userId);
}

export async function getUserManualAllowedForwardGroupIds(userId: number): Promise<number[]> {
  return listUserPermissionIds(userForwardGroupPermissions, userForwardGroupPermissions.userId, userForwardGroupPermissions.forwardGroupId, userId);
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
  return Array.from(new Set([...ownedRows.map((row: any) => Number(row.id)), ...manualRows]));
}

export async function setUserForwardGroupPermissions(userId: number, forwardGroupIds: number[]) {
  return replaceUserPermissions(userForwardGroupPermissions, userForwardGroupPermissions.userId, "forwardGroupId", userId, forwardGroupIds);
}

export async function checkUserForwardGroupPermission(userId: number, forwardGroupId: number): Promise<boolean> {
  return (await getUserAllowedForwardGroupIds(userId)).includes(Number(forwardGroupId));
}

export async function setUserTunnelPermissions(userId: number, tunnelIds: number[]) {
  return replaceUserPermissions(userTunnelPermissions, userTunnelPermissions.userId, "tunnelId", userId, tunnelIds);
}

export async function checkUserTunnelPermission(userId: number, tunnelId: number): Promise<boolean> {
  return hasUserPermission(userTunnelPermissions, userTunnelPermissions.userId, userTunnelPermissions.tunnelId, userId, tunnelId);
}
