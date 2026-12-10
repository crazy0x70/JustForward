import { and, eq, inArray } from "drizzle-orm";
import { forwardGroupMembers, forwardGroups, forwardRules } from "../../drizzle/schema";
import { pushAgentRefresh } from "../agentEvents";
import { afterDatabaseCommit, getDb, nowDate } from "../dbRuntime";
import { keyedTaskDepth, trafficBillingUserLockKey, withKeyedTaskLock } from "../keyedTaskLock";
import { getForwardRulesForUserSync } from "./forwardRuleRepository";
import { runForwardGroupFailover, syncForwardGroupRules } from "./forwardGroupRepository";
import { getTunnelById, getTunnelExitNodes, getTunnelHops, updateTunnel } from "./tunnelRepository";
import { getUserById, type ForwardAccessPauseReason } from "./userRepository";

type RuntimeGroupState = { isEnabled: boolean; groupMode: string; entryGroupId: number | null };
export type UserForwardRuleRecoveryResult = { clearedRuleIds: number[]; enabledRuleIds: number[]; refreshedHostIds: number[] };

const queuedRecoveryUsers = new Set<number>();
const enabled = (v: unknown) => v === true || v === 1 || v === "1" || String(v).toLowerCase() === "true";
const normalizedPauseReason = (v: unknown): ForwardAccessPauseReason | null => (String(v || "").trim() || null) as ForwardAccessPauseReason | null;
const userAllowsRuleRecovery = (user: any) => !!user && enabled(user.accountEnabled) && enabled(user.canAddRules) && !normalizedPauseReason(user.forwardAccessPauseReason);
const addPositive = (set: Set<number>, value: unknown) => { const n = Number(value || 0); if (n > 0) set.add(n); };

async function runtimeGroupState(groupId: number, cache: Map<number, RuntimeGroupState | null>) {
  if (cache.has(groupId)) return cache.get(groupId) ?? null;
  const db = await getDb();
  if (!db || groupId <= 0) return null;
  const row = (await db.select({ isEnabled: forwardGroups.isEnabled, groupMode: forwardGroups.groupMode, entryGroupId: forwardGroups.entryGroupId })
    .from(forwardGroups).where(eq(forwardGroups.id, groupId)).limit(1))[0] as any;
  const state = row ? { isEnabled: enabled(row.isEnabled), groupMode: String(row.groupMode || "").toLowerCase(), entryGroupId: Number(row.entryGroupId || 0) || null } : null;
  cache.set(groupId, state);
  return state;
}

async function groupAllowsRuntime(groupId: number, cache: Map<number, RuntimeGroupState | null>, expectedMode?: "entry" | "exit"): Promise<boolean> {
  const group = await runtimeGroupState(groupId, cache);
  if (!group?.isEnabled || (expectedMode && group.groupMode !== expectedMode)) return false;
  return group.groupMode !== "chain" || !group.entryGroupId ? true : groupAllowsRuntime(group.entryGroupId, cache, "entry");
}

async function addEndpointGroupHostIds(groupId: number, expectedMode: "entry" | "exit", groupCache: Map<number, RuntimeGroupState | null>, hostIds: Set<number>) {
  const group = await runtimeGroupState(groupId, groupCache);
  const db = group?.isEnabled && group.groupMode === expectedMode ? await getDb() : null;
  if (!db) return;
  const members = await db.select({ hostId: forwardGroupMembers.hostId }).from(forwardGroupMembers)
    .where(and(eq(forwardGroupMembers.groupId, groupId), eq(forwardGroupMembers.memberType, "host"), eq(forwardGroupMembers.isEnabled, true)));
  for (const member of members as any[]) addPositive(hostIds, member.hostId);
}

async function ruleRuntimeControlState(rule: any, groupCache: Map<number, RuntimeGroupState | null>) {
  let blockedByGroup = enabled(rule.disabledByGroup);
  let blockedByTunnel = enabled(rule.disabledByTunnel);
  const groupId = Number(rule.forwardGroupId || 0);
  if (groupId > 0 && !(await groupAllowsRuntime(groupId, groupCache))) blockedByGroup = true;

  const tunnelId = Number(rule.tunnelId || 0);
  if (tunnelId > 0) {
    const tunnel = await getTunnelById(tunnelId) as any;
    if (!tunnel || !enabled(tunnel.isEnabled) || enabled(tunnel.disabledByGroup)) {
      blockedByTunnel = true;
    } else {
      const entryGroupId = Number(tunnel.entryGroupId || 0), exitGroupId = Number(tunnel.exitGroupId || 0);
      if (entryGroupId > 0 && !(await groupAllowsRuntime(entryGroupId, groupCache, "entry"))) blockedByTunnel = true;
      if (exitGroupId > 0 && !(await groupAllowsRuntime(exitGroupId, groupCache, "exit"))) blockedByTunnel = true;
    }
  }
  return { blockedByGroup, blockedByTunnel, canEnable: !blockedByGroup && !blockedByTunnel && !String(rule.protocolBlockReason || "").trim() };
}

export async function getUserForwardRuleIdsDisabledByAccess(userId: number) {
  const db = await getDb();
  if (!db || userId <= 0) return [];
  const rows = await db.select({ id: forwardRules.id }).from(forwardRules)
    .where(and(eq(forwardRules.userId, userId), eq(forwardRules.disabledByUser, true), eq(forwardRules.pendingDelete, false)));
  return rows.map((row: any) => Number(row.id || 0)).filter((id: number) => id > 0);
}

export async function restoreUserForwardRulesAfterAccessRecovery(userId: number): Promise<UserForwardRuleRecoveryResult> {
  const empty: UserForwardRuleRecoveryResult = { clearedRuleIds: [], enabledRuleIds: [], refreshedHostIds: [] };
  const db = await getDb();
  if (!db || userId <= 0 || !userAllowsRuleRecovery(await getUserById(userId))) return empty;

  const pausedFilter = and(eq(forwardRules.userId, userId), eq(forwardRules.disabledByUser, true), eq(forwardRules.pendingDelete, false));
  const pausedRules = await db.select().from(forwardRules).where(pausedFilter) as any[];
  if (pausedRules.length === 0) return empty;

  const clearedRuleIds = pausedRules.map((rule) => Number(rule.id)).filter((id) => id > 0);
  const rollbackIfRevoked = async () => {
    if (userAllowsRuleRecovery(await getUserById(userId))) return false;
    const rollbackNow = nowDate();
    for (let offset = 0; offset < clearedRuleIds.length; offset += 400) {
      await db.update(forwardRules)
        .set({ isEnabled: false, isRunning: false, disabledByUser: true, updatedAt: rollbackNow } as any)
        .where(inArray(forwardRules.id, clearedRuleIds.slice(offset, offset + 400)));
    }
    return true;
  };

  await db.update(forwardRules).set({ disabledByUser: false, isRunning: false, updatedAt: nowDate() } as any).where(pausedFilter);

  const groupCache = new Map<number, RuntimeGroupState | null>();
  const enabledRuleIds: number[] = [];
  const affectedGroupIds = new Set<number>();
  for (const rule of pausedRules) {
    addPositive(affectedGroupIds, rule.forwardGroupId);
    const control = await ruleRuntimeControlState(rule, groupCache);
    if (control.blockedByGroup || control.blockedByTunnel) {
      await db.update(forwardRules).set({
        isEnabled: false, isRunning: false, disabledByGroup: control.blockedByGroup, disabledByTunnel: control.blockedByTunnel, updatedAt: nowDate(),
      } as any).where(eq(forwardRules.id, Number(rule.id)));
    }
    if (Number(rule.forwardGroupRuleId || 0) > 0 || !control.canEnable) continue;
    await db.update(forwardRules).set({ isEnabled: true, isRunning: false, updatedAt: nowDate() } as any)
      .where(and(eq(forwardRules.id, Number(rule.id)), eq(forwardRules.pendingDelete, false), eq(forwardRules.disabledByUser, false)));
    enabledRuleIds.push(Number(rule.id));
  }

  if (await rollbackIfRevoked()) return empty;
  for (const groupId of affectedGroupIds) {
    try {
      await syncForwardGroupRules(groupId);
      await runForwardGroupFailover(groupId);
    } catch (error) {
      console.warn(`[ForwardAccess] group restore sync failed user=${userId} group=${groupId}:`, error instanceof Error ? error.message : String(error));
    }
  }
  if (await rollbackIfRevoked()) return empty;

  const affectedRuleIds = new Set(clearedRuleIds);
  const runtimeRules = (await getForwardRulesForUserSync(userId) as any[]).filter((rule) =>
    enabled(rule.isEnabled) && (affectedRuleIds.has(Number(rule.id)) || affectedGroupIds.has(Number(rule.forwardGroupId || 0))),
  );
  const hostIds = new Set<number>();
  const tunnelIds = new Set<number>();
  for (const rule of runtimeRules) { addPositive(hostIds, rule.hostId); addPositive(tunnelIds, rule.tunnelId); }
  for (const tunnelId of tunnelIds) {
    const tunnel = await getTunnelById(tunnelId) as any;
    if (!tunnel) continue;
    await updateTunnel(tunnelId, { isRunning: false } as any);
    addPositive(hostIds, tunnel.entryHostId);
    addPositive(hostIds, tunnel.exitHostId);
    for (const hop of await getTunnelHops(tunnelId) as any[]) addPositive(hostIds, hop.hostId);
    for (const exit of await getTunnelExitNodes(tunnelId) as any[]) addPositive(hostIds, exit.hostId);
    await addEndpointGroupHostIds(Number(tunnel.entryGroupId || 0), "entry", groupCache, hostIds);
    await addEndpointGroupHostIds(Number(tunnel.exitGroupId || 0), "exit", groupCache, hostIds);
  }
  for (const hostId of hostIds) pushAgentRefresh(hostId, "user-forward-access-restored", { urgent: true });
  return { clearedRuleIds, enabledRuleIds, refreshedHostIds: Array.from(hostIds) };
}

export async function scheduleUserForwardRulesAfterAccessRecovery(userId: number): Promise<UserForwardRuleRecoveryResult | null> {
  let result: UserForwardRuleRecoveryResult | null = null;
  const run = async () => {
    try {
      return await restoreUserForwardRulesAfterAccessRecovery(userId);
    } catch (error) {
      console.warn(`[ForwardAccess] rule restore failed user=${userId}:`, error instanceof Error ? error.message : String(error));
      return null;
    }
  };
  await afterDatabaseCommit(async () => {
    const lockKey = trafficBillingUserLockKey(userId);
    if (keyedTaskDepth(lockKey) === 0) { result = await run(); return; }
    if (queuedRecoveryUsers.has(userId)) return;
    queuedRecoveryUsers.add(userId);
    void withKeyedTaskLock(lockKey, run).finally(() => queuedRecoveryUsers.delete(userId));
  });
  return result as UserForwardRuleRecoveryResult | null;
}
