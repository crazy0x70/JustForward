import { and, asc, desc, eq, inArray, lt, ne, or, sql } from "drizzle-orm";
import {
  users, authSessions, hosts, tunnels, tunnelHops, tunnelExitNodes,
  forwardRules, forwardRuleTunnelExits, forwardRuleTrafficCounters, userTrafficCounters,
  forwardGroups, forwardGroupMembers, forwardGroupEvents, forwardGroupLatencyStats,
  forwardTests, tcpingStats, userHostPermissions, userTunnelPermissions, userForwardGroupPermissions,
} from "../../drizzle/schema";
import {
  afterDatabaseCommit, executeRaw, getDatabaseKind, getDb, insertAndGetId,
  isDatabaseTransactionActive, nowDate, queryRaw, quoteDbIdentifier,
  rawAffectedRows, withDatabaseTransaction,
} from "../dbRuntime";
import { pushAgentRefresh } from "../agentEvents";
import { dashboardSummaries, operationsSummaries } from "../backgroundSummaryCache";
import { displayQueries } from "../displayQueryCache";
import { clearLinkAccessScopeCache } from "../linkAccessView";
import { clearTunnelRuntimeStatus } from "../tunnelRuntimeStatus";
import { hashPassword, verifyPassword, verifyPasswordAgainstDummy } from "../password";
import { getSessionKindField, type SessionKind } from "../session";
import { revokeUserAuthSessions } from "./sessionRepository";
import { setBoundedMapValue } from "../boundedCache";
import { invalidateAgentAuthTokenCandidates } from "./tokenRepository";
import { getSetting, setSetting } from "./settingsRepository";
import { trafficBillingUserLockKey, withKeyedTaskLock } from "../keyedTaskLock";
import { restoreUserForwardRulesAfterAccessRecovery, scheduleUserForwardRulesAfterAccessRecovery } from "./userForwardAccessRecovery";
import {
  AVATAR_DAILY_CHANGE_LIMIT, AVATAR_RANDOM_WINDOW_LIMIT, AVATAR_RANDOM_WINDOW_MS,
  migrateLegacyAvatarValue, normalizeAvatarValue, builtinAvatarForSeed, randomBuiltinAvatarValue,
} from "../../shared/avatar";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { billingCalendarParts, billingMonthStart } from "../../shared/billingTime";
import { inChunks, sqlPlaceholders } from "./repositoryUtils";

export { restoreUserForwardRulesAfterAccessRecovery, scheduleUserForwardRulesAfterAccessRecovery } from "./userForwardAccessRecovery";

export type ForwardAccessPauseReason = "manual" | "traffic_limit" | "expired" | null;

export type ForwardAccessCheckResult = {
  allowed: boolean;
  restored: boolean;
  user: any | null;
  restoredRuleIds?: number[];
  reason?: ForwardAccessPauseReason | "not_found" | "no_access" | "account_disabled";
  message?: string;
};

const positiveInt = (value: unknown) => {
  const num = Math.floor(Number(value) || 0);
  return Number.isFinite(num) && num > 0 ? num : 0;
};

const normalizeForwardAccessPauseReason = (value: unknown): ForwardAccessPauseReason => {
  const text = String(value || "").trim();
  return text === "manual" || text === "traffic_limit" || text === "expired" ? text : null;
};

const isTrafficLimitExceeded = (trafficUsed: unknown, trafficLimit: unknown) => {
  const limit = positiveInt(trafficLimit);
  return limit > 0 && Math.max(0, Number(trafficUsed) || 0) >= limit;
};

const isExpiredAt = (value: unknown, nowMs = Date.now()) => {
  if (!value) return false;
  const ts = value instanceof Date ? value.getTime() : new Date(value as any).getTime();
  return Number.isFinite(ts) && ts <= nowMs;
};

function manualLimitsFromUser(user: any) {
  const manualExpiresAt = user?.manualExpiresAt ? new Date(user.manualExpiresAt) : null;
  return {
    canAddRules: Boolean(user?.manualCanAddRules),
    maxRules: positiveInt(user?.manualMaxRules),
    maxPorts: positiveInt(user?.manualMaxPorts),
    maxConnections: positiveInt(user?.manualMaxConnections),
    maxIPs: positiveInt(user?.manualMaxIPs),
    gostRateLimitIn: positiveInt(user?.manualGostRateLimitIn),
    gostRateLimitOut: positiveInt(user?.manualGostRateLimitOut),
    trafficLimit: positiveInt(user?.manualTrafficLimit),
    expiresAt: manualExpiresAt && Number.isFinite(manualExpiresAt.getTime()) ? manualExpiresAt : null,
  };
}

const withUserEntitlementLock = <T>(userId: number, work: () => Promise<T>) =>
  withKeyedTaskLock(trafficBillingUserLockKey(userId), work);

function userSearchCondition(rawSearch: string | undefined) {
  const search = (rawSearch || "").trim().slice(0, 128).toLowerCase();
  if (!search) return undefined;
  const pattern = `%${search.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_")}%`;
  const numericId = /^#?\d+$/.test(search) ? Number(search.replace(/^#/, "")) : 0;
  const validInt32Id = Number.isSafeInteger(numericId) && numericId > 0 && numericId <= 2_147_483_647;
  return or(
    ...[users.username, users.name, users.email, users.displayRemark].map(
      (col) => sql`LOWER(COALESCE(${col}, '')) LIKE ${pattern} ESCAPE '!'`,
    ),
    validInt32Id ? eq(users.id, numericId) : undefined,
  );
}

async function disableActiveRulesForUser(db: any, userId: number, now = nowDate()) {
  await db.update(forwardRules).set({ isEnabled: false, disabledByUser: true, updatedAt: now }).where(and(
    eq(forwardRules.userId, userId),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ));
}

async function stopTunnelsRunning(db: any, tunnelIds: number[]) {
  for (const chunk of inChunks(tunnelIds, 400)) {
    await db.update(tunnels).set({ isRunning: false, updatedAt: nowDate() } as any).where(inArray(tunnels.id, chunk));
  }
}

async function scheduleUserRefreshAfterCommit(
  hostIds: number[],
  tunnelIds: number[],
  reason: string,
  options: { clearAllCaches?: boolean; dashboardUserIds?: number[] } = {},
) {
  await afterDatabaseCommit(async () => {
    if (options.clearAllCaches) clearLinkAccessScopeCache();
    displayQueries.invalidate();
    if (options.dashboardUserIds) dashboardSummaries.clear(options.dashboardUserIds);
    else dashboardSummaries.clear();
    if (options.clearAllCaches) operationsSummaries.clear();
    for (const tid of tunnelIds) clearTunnelRuntimeStatus(tid);
    if (hostIds.length > 0) {
      const { invalidateAgentDesiredStateCache } = await import("../agentHeartbeatRoute");
      for (const hid of hostIds) {
        invalidateAgentDesiredStateCache(hid);
        pushAgentRefresh(hid, reason, { urgent: true });
      }
    }
  });
}

// ==================== User Queries ====================

export async function getUserByUsername(username: string) {
  const db = await getDb();
  if (!db) return undefined;
  const r = await db.select().from(users).where(eq(users.username, username)).limit(1);
  if (r[0]) return r[0];
  const normalized = username.trim().toLowerCase();
  if (!normalized.includes("@")) return undefined;
  const matches = await db.select().from(users)
    .where(sql`LOWER(${users.username}) = ${normalized} OR LOWER(${users.email}) = ${normalized}`)
    .limit(2);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function getUserById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  return (await db.select().from(users).where(eq(users.id, id)).limit(1))[0];
}

export async function setUserSessionToken(
  userId: number,
  sessionKind: SessionKind,
  sessionToken: string | null,
  options: { touchUserUpdatedAt?: boolean } = {},
) {
  const db = await getDb();
  if (!db) return;
  const patch: Record<string, unknown> = { [getSessionKindField(sessionKind)]: sessionToken || null };
  if (options.touchUserUpdatedAt !== false) patch.updatedAt = nowDate();
  await db.update(users).set(patch as any).where(eq(users.id, userId));
}

export const clearUserSessionToken = (userId: number, sessionKind: SessionKind) =>
  setUserSessionToken(userId, sessionKind, null);

export async function authenticateUser(username: string, password: string) {
  const user = await getUserByUsername(username);
  if (!user) {
    verifyPasswordAgainstDummy(password);
    return null;
  }
  if (!verifyPassword(password, user.password)) return null;
  const db = await getDb();
  if (db && (user as any).accountEnabled !== false) {
    const now = nowDate();
    await db.update(users).set({ lastSignedIn: now, updatedAt: now }).where(eq(users.id, user.id));
  }
  return user;
}

export async function changeUserPassword(userId: number, oldPassword: string, newPassword: string): Promise<boolean> {
  const user = await getUserById(userId);
  if (!user || !verifyPassword(oldPassword, user.password)) return false;
  const passwordHash = hashPassword(newPassword);
  return withDatabaseTransaction(async () => {
    const txDb = await getDb();
    if (!txDb) return false;
    await revokeUserAuthSessions(userId, { reason: "password_changed" });
    await txDb.update(users).set({ password: passwordHash, mustChangePassword: false, updatedAt: nowDate() }).where(eq(users.id, userId));
    return true;
  });
}

export async function completeInitialPasswordChange(userId: number, input: { username?: string; newPassword: string }) {
  if (!(await getDb())) throw new Error("Database not available");
  return withDatabaseTransaction(async () => {
    const txDb = await getDb();
    if (!txDb) throw new Error("Database not available");
    const q = quoteDbIdentifier;
    if (getDatabaseKind() !== "sqlite") {
      await queryRaw(`SELECT ${q("id")} FROM ${q("users")} WHERE ${q("id")} = ? FOR UPDATE`, [userId]);
    }
    const current = await getUserById(userId);
    if (!current) throw new Error("用户不存在");
    if (!current.mustChangePassword) throw new Error("当前账号无需执行首次修改默认密码");

    const newPassword = String(input.newPassword || "");
    if (newPassword.length < 8) throw new Error("新密码至少 8 个字符");
    if (newPassword.length > 128) throw new Error("新密码最多 128 个字符");
    if (!newPassword.trim()) throw new Error("新密码不能为空白字符");
    if (newPassword === "JustForward" || verifyPassword(newPassword, current.password)) {
      throw new Error("新密码不能与初始默认密码相同");
    }

    const nextUsername = String(input.username ?? "").trim() || current.username;
    if (nextUsername.length < 1 || nextUsername.length > 64) throw new Error("账号名长度应为 1-64 个字符");
    if (/\s/.test(nextUsername)) throw new Error("账号名不能包含空白字符");
    if (nextUsername !== current.username) {
      const existing = await queryRaw<{ id: number }>(
        `SELECT ${q("id")} AS ${q("id")} FROM ${q("users")} WHERE LOWER(${q("username")}) = LOWER(?) AND ${q("id")} <> ? LIMIT 1`,
        [nextUsername, userId],
      );
      if (existing.length > 0) throw new Error("用户名已存在");
    }

    const nextName = (!current.name || current.name === current.username) ? nextUsername : current.name;
    const nextEmail = nextUsername.includes("@") ? nextUsername : (current.email === current.username ? null : current.email);
    await revokeUserAuthSessions(userId, { reason: "initial_password_changed" });
    await txDb.update(users).set({
      username: nextUsername, name: nextName, email: nextEmail,
      password: hashPassword(newPassword), mustChangePassword: false, updatedAt: nowDate(),
    }).where(eq(users.id, userId));

    const updated = await getUserById(userId);
    if (!updated) throw new Error("用户不存在");
    return updated;
  });
}

export async function updateUserProfile(userId: number, data: {
  name?: string; email?: string; displayRemark?: string | null; avatar?: string | null;
  ruleTableLayout?: string; hostTableLayout?: string;
}) {
  const db = await getDb();
  if (!db) return;
  if (data.email === undefined) {
    await db.update(users).set({ ...data, updatedAt: nowDate() }).where(eq(users.id, userId));
    return;
  }
  await withDatabaseTransaction(async () => {
    if (getDatabaseKind() !== "sqlite") {
      const q = quoteDbIdentifier;
      await queryRaw(`SELECT ${q("id")} FROM ${q("users")} WHERE ${q("id")} = ? FOR UPDATE`, [userId]);
    }
    if (!(await getUserById(userId))) return;
    await (await getDb())!.update(users)
      .set({ ...data, email: data.email!.trim().toLowerCase(), updatedAt: nowDate() })
      .where(eq(users.id, userId));
  });
}

export async function createUser(data: {
  username: string; password: string; name?: string; email?: string; role?: "user" | "admin"; canAddRules?: boolean;
}) {
  if (!(await getDb())) throw new Error("Database not available");
  const canAdd = Boolean(data.canAddRules);
  return insertAndGetId("users", {
    username: data.username,
    password: hashPassword(data.password),
    name: data.name ?? data.username,
    email: data.email ?? null,
    avatar: randomBuiltinAvatarValue(),
    role: data.role ?? "user",
    accountEnabled: true,
    canAddRules: canAdd,
    manualCanAddRules: canAdd,
  });
}

export async function updateUserAccount(userId: number, data: { username?: string; name?: string | null; password?: string; avatar?: string | null }) {
  const password = data.password?.trim();
  const passwordHash = password ? hashPassword(password) : null;
  await withDatabaseTransaction(async () => {
    const txDb = await getDb();
    if (!txDb) return;
    const current = await getUserById(userId);
    if (!current) throw new Error("用户不存在");
    const patch: Record<string, unknown> = { updatedAt: nowDate() };
    const username = data.username?.trim();
    if (username && username !== current.username) {
      patch.username = username;
      if (!current.email || current.email === current.username) patch.email = username;
    }
    if (data.name !== undefined) patch.name = String(data.name || "").trim() || username || current.username;
    if (passwordHash) {
      await revokeUserAuthSessions(userId, { reason: "password_reset" });
      patch.password = passwordHash;
      patch.mustChangePassword = false;
    }
    if (data.avatar !== undefined) patch.avatar = normalizeAvatarValue(data.avatar) || builtinAvatarForSeed(`user-${userId}`);
    if (Object.keys(patch).length > 1) await txDb.update(users).set(patch).where(eq(users.id, userId));
  });
}

const avatarChangeDayKey = (date = new Date()) => date.toISOString().slice(0, 10);

export async function getUserAvatarQuota(userId: number) {
  const user = await getUserById(userId);
  const today = avatarChangeDayKey();
  const isAdmin = user?.role === "admin";
  const used = !isAdmin && user?.avatarChangeDay === today ? Number(user?.avatarChangeCount || 0) : 0;
  return {
    limit: AVATAR_DAILY_CHANGE_LIMIT,
    used,
    remaining: isAdmin ? AVATAR_DAILY_CHANGE_LIMIT : Math.max(0, AVATAR_DAILY_CHANGE_LIMIT - used),
    day: today,
    unlimited: isAdmin,
  };
}

export async function updateUserAvatarWithQuota(userId: number, avatar: string, options: { actorRole?: string; countQuota?: boolean } = {}) {
  const db = await getDb();
  if (!db) return getUserAvatarQuota(userId);
  const normalized = normalizeAvatarValue(avatar) || builtinAvatarForSeed(`user-${userId}`);
  const current = await getUserById(userId);
  if (!current) throw new Error("用户不存在");
  const patch: Record<string, unknown> = { avatar: normalized, updatedAt: nowDate() };
  if (options.countQuota && options.actorRole !== "admin" && current.role !== "admin" && normalized !== current.avatar) {
    const today = avatarChangeDayKey();
    const used = current.avatarChangeDay === today ? Number(current.avatarChangeCount || 0) : 0;
    if (used >= AVATAR_DAILY_CHANGE_LIMIT) throw new Error(`头像每天最多修改 ${AVATAR_DAILY_CHANGE_LIMIT} 次`);
    patch.avatarChangeDay = today;
    patch.avatarChangeCount = used + 1;
  }
  await db.update(users).set(patch).where(eq(users.id, userId));
  return getUserAvatarQuota(userId);
}

const randomAvatarWindows = new Map<number, { windowStart: number; count: number }>();
const MAX_RANDOM_AVATAR_WINDOWS = 10_000;

export function checkAvatarRandomRateLimit(userId: number) {
  const now = Date.now();
  const current = randomAvatarWindows.get(userId);
  if (!current || now - current.windowStart >= AVATAR_RANDOM_WINDOW_MS) {
    setBoundedMapValue(randomAvatarWindows, userId, { windowStart: now, count: 1 }, MAX_RANDOM_AVATAR_WINDOWS);
    return { limit: AVATAR_RANDOM_WINDOW_LIMIT, remaining: AVATAR_RANDOM_WINDOW_LIMIT - 1, resetAt: new Date(now + AVATAR_RANDOM_WINDOW_MS) };
  }
  if (current.count >= AVATAR_RANDOM_WINDOW_LIMIT) {
    const retryAfterSeconds = Math.max(1, Math.ceil((AVATAR_RANDOM_WINDOW_MS - (now - current.windowStart)) / 1000));
    throw new Error(`随机头像生成过于频繁，请 ${retryAfterSeconds} 秒后再试`);
  }
  current.count += 1;
  setBoundedMapValue(randomAvatarWindows, userId, current, MAX_RANDOM_AVATAR_WINDOWS);
  return {
    limit: AVATAR_RANDOM_WINDOW_LIMIT,
    remaining: Math.max(0, AVATAR_RANDOM_WINDOW_LIMIT - current.count),
    resetAt: new Date(current.windowStart + AVATAR_RANDOM_WINDOW_MS),
  };
}

export async function updateUserAvatarRandomWithQuota(userId: number, options: { actorRole?: string; countQuota?: boolean } = {}) {
  const rateLimit = checkAvatarRandomRateLimit(userId);
  const current = await getUserById(userId);
  const avatar = randomBuiltinAvatarValue(migrateLegacyAvatarValue(current?.avatar, `user-${userId}`));
  return { avatar, quota: await updateUserAvatarWithQuota(userId, avatar, options), rateLimit };
}

export async function migrateLegacyUserAvatars() {
  const db = await getDb();
  if (!db) return 0;
  let migrated = 0;
  for (const row of await db.select({ id: users.id, avatar: users.avatar }).from(users)) {
    if (!String(row.avatar || "").startsWith("preset:")) continue;
    await db.update(users).set({ avatar: migrateLegacyAvatarValue(row.avatar, `user-${row.id}`), updatedAt: nowDate() }).where(eq(users.id, row.id));
    migrated += 1;
  }
  return migrated;
}

const userListFields = {
  id: users.id, username: users.username, name: users.name, email: users.email,
  displayRemark: users.displayRemark, avatar: users.avatar, avatarChangeDay: users.avatarChangeDay,
  avatarChangeCount: users.avatarChangeCount, role: users.role, accountEnabled: users.accountEnabled,
  canAddRules: users.canAddRules, forwardAccessPauseReason: users.forwardAccessPauseReason,
  maxRules: users.maxRules, maxPorts: users.maxPorts, maxConnections: users.maxConnections, maxIPs: users.maxIPs,
  manualCanAddRules: users.manualCanAddRules, manualMaxRules: users.manualMaxRules, manualMaxPorts: users.manualMaxPorts,
  manualMaxConnections: users.manualMaxConnections, manualMaxIPs: users.manualMaxIPs,
  manualGostRateLimitIn: users.manualGostRateLimitIn, manualGostRateLimitOut: users.manualGostRateLimitOut,
  manualTrafficLimit: users.manualTrafficLimit, manualExpiresAt: users.manualExpiresAt,
  allowedForwardTypes: users.allowedForwardTypes, trafficLimit: users.trafficLimit, trafficUsed: users.trafficUsed,
  gostRateLimitIn: users.gostRateLimitIn, gostRateLimitOut: users.gostRateLimitOut, expiresAt: users.expiresAt,
  trafficAutoReset: users.trafficAutoReset, trafficResetDay: users.trafficResetDay,
  lastTrafficReset: users.lastTrafficReset, createdAt: users.createdAt, lastSignedIn: users.lastSignedIn,
};

export async function getAllUsers() {
  const db = await getDb();
  return db ? db.select(userListFields).from(users).orderBy(desc(users.createdAt)) : [];
}

export async function getUserOptions() {
  const db = await getDb();
  if (!db) return [];
  return db.select({
    id: users.id, username: users.username, name: users.name, email: users.email,
    avatar: users.avatar, role: users.role, accountEnabled: users.accountEnabled,
  }).from(users).orderBy(desc(users.createdAt));
}

const userOptionFields = {
  id: users.id, username: users.username, name: users.name, email: users.email, displayRemark: users.displayRemark,
};
type UserSelectOption = Pick<typeof users.$inferSelect, "id" | "username" | "name" | "email" | "displayRemark">;

export async function getUserOptionsByIds(ids: number[]): Promise<UserSelectOption[]> {
  const db = await getDb();
  const uniqueIds = [...new Set(ids)].slice(0, 100);
  return db && uniqueIds.length ? db.select(userOptionFields).from(users).where(inArray(users.id, uniqueIds)) : [];
}

export async function getUserOptionsPage(input: { search?: string; cursor?: number; limit?: number; excludeUserId?: number }): Promise<{ items: UserSelectOption[]; nextCursor?: number }> {
  const db = await getDb();
  if (!db) return { items: [], nextCursor: undefined };
  const limit = Math.min(50, Math.max(1, Math.floor(input.limit || 20)));
  const conditions = [
    input.cursor ? lt(users.id, input.cursor) : undefined,
    input.excludeUserId ? ne(users.id, input.excludeUserId) : undefined,
    userSearchCondition(input.search),
  ].filter(Boolean) as any[];
  const rows = await db.select(userOptionFields).from(users).where(and(...conditions)).orderBy(desc(users.id)).limit(limit + 1);
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items[items.length - 1].id : undefined };
}

export async function getUserManagementCounts() {
  const db = await getDb();
  if (!db) return { totalUsers: 0, adminUsers: 0 };
  const [row] = await db.select({
    totalUsers: sql<number>`COUNT(*)`,
    adminUsers: sql<number>`COALESCE(SUM(CASE WHEN ${users.role} = 'admin' THEN 1 ELSE 0 END), 0)`,
  }).from(users);
  return { totalUsers: Number(row?.totalUsers || 0), adminUsers: Number(row?.adminUsers || 0) };
}

export async function getUsersPage(input: PageRequest & { search?: string }) {
  const db = await getDb();
  if (!db) return { ...pageResult([], 0, input), adminItems: 0 };
  const searchCondition = userSearchCondition(input.search);
  const [counts] = await db.select({
    totalItems: sql<number>`COUNT(*)`,
    adminItems: sql<number>`COALESCE(SUM(CASE WHEN ${users.role} = 'admin' THEN 1 ELSE 0 END), 0)`,
  }).from(users).where(searchCondition);
  const totalItems = Number(counts?.totalItems || 0);
  const window = pageWindowForTotal(input, totalItems);
  const items = await db.select(userListFields).from(users)
    .where(searchCondition).orderBy(desc(users.createdAt)).limit(window.pageSize).offset(window.offset);
  return { ...pageResult(items, totalItems, window), adminItems: Number(counts?.adminItems || 0) };
}

export async function updateUserRole(userId: number, role: "user" | "admin") {
  const db = await getDb();
  if (!db) return;
  await db.update(users).set({ role, updatedAt: nowDate() }).where(eq(users.id, userId));
  invalidateAgentAuthTokenCandidates();
}

async function collectUserForwardRefreshEndpoints(userId: number) {
  const db = await getDb();
  if (!db) return { ruleIds: [] as number[], hostIds: [] as number[], tunnelIds: [] as number[] };
  const addId = (set: Set<number>, v: unknown) => { const n = Number(v || 0); if (n > 0) set.add(n); };
  const ruleIds = new Set<number>();
  const hostIds = new Set<number>();
  const tunnelIds = new Set<number>();
  const groupIds = new Set<number>();
  const ruleCols = { id: forwardRules.id, hostId: forwardRules.hostId, tunnelId: forwardRules.tunnelId, forwardGroupId: forwardRules.forwardGroupId };
  const collectRuleRow = (r: any) => { addId(ruleIds, r.id); addId(hostIds, r.hostId); addId(tunnelIds, r.tunnelId); addId(groupIds, r.forwardGroupId); };

  for (const r of await db.select(ruleCols).from(forwardRules).where(eq(forwardRules.userId, userId))) collectRuleRow(r);
  for (const chunk of inChunks(Array.from(ruleIds), 400)) {
    for (const child of await db.select(ruleCols).from(forwardRules).where(inArray(forwardRules.forwardGroupRuleId, chunk))) collectRuleRow(child);
  }
  const allRuleIds = Array.from(ruleIds);
  for (const chunk of inChunks(allRuleIds, 400)) {
    const exitRows = await db.select({ exitHostId: forwardRuleTunnelExits.exitHostId, tunnelId: forwardRuleTunnelExits.tunnelId })
      .from(forwardRuleTunnelExits).where(inArray(forwardRuleTunnelExits.ruleId, chunk));
    for (const r of exitRows) { addId(hostIds, r.exitHostId); addId(tunnelIds, r.tunnelId); }
  }
  for (const g of await db.select({ id: forwardGroups.id, entryGroupId: forwardGroups.entryGroupId }).from(forwardGroups).where(eq(forwardGroups.userId, userId))) {
    addId(groupIds, g.id); addId(groupIds, g.entryGroupId);
  }
  for (const chunk of inChunks(Array.from(groupIds), 400)) {
    for (const g of await db.select({ entryGroupId: forwardGroups.entryGroupId }).from(forwardGroups).where(inArray(forwardGroups.id, chunk))) {
      addId(groupIds, g.entryGroupId);
    }
  }
  for (const chunk of inChunks(Array.from(groupIds), 400)) {
    const members = await db.select({ hostId: forwardGroupMembers.hostId, tunnelId: forwardGroupMembers.tunnelId })
      .from(forwardGroupMembers).where(inArray(forwardGroupMembers.groupId, chunk));
    for (const m of members) { addId(hostIds, m.hostId); addId(tunnelIds, m.tunnelId); }
  }
  const endpointGroupIds = new Set<number>();
  const allTunnelIds = Array.from(tunnelIds);
  for (const chunk of inChunks(allTunnelIds, 400)) {
    const [tunnelRows, hopRows, extraExitRows] = await Promise.all([
      db.select({ entryHostId: tunnels.entryHostId, exitHostId: tunnels.exitHostId, entryGroupId: tunnels.entryGroupId, exitGroupId: tunnels.exitGroupId })
        .from(tunnels).where(inArray(tunnels.id, chunk)),
      db.select({ hostId: tunnelHops.hostId }).from(tunnelHops).where(inArray(tunnelHops.tunnelId, chunk)),
      db.select({ hostId: tunnelExitNodes.hostId }).from(tunnelExitNodes).where(inArray(tunnelExitNodes.tunnelId, chunk)),
    ]);
    for (const t of tunnelRows) {
      addId(hostIds, t.entryHostId); addId(hostIds, t.exitHostId);
      addId(endpointGroupIds, t.entryGroupId); addId(endpointGroupIds, t.exitGroupId);
    }
    for (const r of [...hopRows, ...extraExitRows]) addId(hostIds, r.hostId);
  }
  for (const chunk of inChunks(Array.from(endpointGroupIds), 400)) {
    const members = await db.select({ hostId: forwardGroupMembers.hostId }).from(forwardGroupMembers)
      .where(and(inArray(forwardGroupMembers.groupId, chunk), eq(forwardGroupMembers.memberType, "host")));
    for (const m of members) addId(hostIds, m.hostId);
  }
  return { ruleIds: allRuleIds, hostIds: Array.from(hostIds), tunnelIds: allTunnelIds };
}

export async function deleteUser(userId: number) {
  try {
    return await withDatabaseTransaction(async () => {
      const db = await getDb();
      if (!db) return { deletedRuleCount: 0, refreshedHostIds: [] as number[] };
      const { ruleIds, hostIds, tunnelIds } = await collectUserForwardRefreshEndpoints(userId);
      const remainingAdmins = await db.select({ id: users.id }).from(users)
        .where(and(eq(users.role, "admin"), ne(users.id, userId))).orderBy(asc(users.id)).limit(1);
      const fallbackAdminId = Number(remainingAdmins[0]?.id || 0) || null;

      await db.delete(authSessions).where(eq(authSessions.userId, userId));
      await db.delete(userHostPermissions).where(eq(userHostPermissions.userId, userId));
      await db.delete(userTunnelPermissions).where(eq(userTunnelPermissions.userId, userId));
      await db.delete(userForwardGroupPermissions).where(eq(userForwardGroupPermissions.userId, userId));

      for (const chunk of inChunks(ruleIds, 400)) {
        await db.delete(forwardRuleTunnelExits).where(inArray(forwardRuleTunnelExits.ruleId, chunk));
        await executeRaw(
          `DELETE FROM ${quoteDbIdentifier("resource_traffic_baselines")} WHERE ${quoteDbIdentifier("ruleId")} IN (${sqlPlaceholders(chunk.length)})`,
          chunk,
        );
        await db.update(forwardGroupMembers).set({ ruleId: null, updatedAt: nowDate() } as any).where(inArray(forwardGroupMembers.ruleId, chunk));
        await db.delete(forwardTests).where(inArray(forwardTests.ruleId, chunk));
        await db.delete(tcpingStats).where(inArray(tcpingStats.ruleId, chunk));
        await db.delete(forwardRuleTrafficCounters).where(inArray(forwardRuleTrafficCounters.ruleId, chunk));
        await db.delete(forwardRules).where(inArray(forwardRules.id, chunk));
      }

      await db.delete(forwardTests).where(eq(forwardTests.userId, userId));
      await db.delete(forwardRuleTrafficCounters).where(eq(forwardRuleTrafficCounters.userId, userId));
      await db.delete(userTrafficCounters).where(eq(userTrafficCounters.userId, userId));

      for (const group of await db.select({ id: forwardGroups.id }).from(forwardGroups).where(eq(forwardGroups.userId, userId))) {
        const gid = Number(group.id || 0);
        if (gid <= 0) continue;
        const [ruleRef, tunnelRef, groupRef] = await Promise.all([
          db.select({ id: forwardRules.id }).from(forwardRules).where(eq(forwardRules.forwardGroupId, gid)).limit(1),
          db.select({ id: tunnels.id }).from(tunnels).where(or(eq(tunnels.entryGroupId, gid), eq(tunnels.exitGroupId, gid))).limit(1),
          db.select({ id: forwardGroups.id }).from(forwardGroups).where(and(eq(forwardGroups.entryGroupId, gid), ne(forwardGroups.id, gid))).limit(1),
        ]);
        const referenced = ruleRef.length > 0 || tunnelRef.length > 0 || groupRef.length > 0;
        if (referenced && fallbackAdminId) {
          await db.update(forwardGroups).set({ userId: fallbackAdminId, updatedAt: nowDate() } as any).where(eq(forwardGroups.id, gid));
        } else if (!referenced) {
          await db.delete(forwardGroupEvents).where(eq(forwardGroupEvents.groupId, gid));
          await db.delete(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, gid));
          await db.delete(userForwardGroupPermissions).where(eq(userForwardGroupPermissions.forwardGroupId, gid));
          await db.delete(forwardGroupLatencyStats).where(eq(forwardGroupLatencyStats.groupId, gid));
          await executeRaw(`DELETE FROM ${quoteDbIdentifier("resource_traffic_baselines")} WHERE ${quoteDbIdentifier("groupId")} = ?`, [gid]);
          await db.delete(forwardGroups).where(eq(forwardGroups.id, gid));
        }
      }

      if (fallbackAdminId) {
        await db.update(hosts).set({ userId: fallbackAdminId, updatedAt: nowDate() } as any).where(eq(hosts.userId, userId));
        await db.update(tunnels).set({ userId: fallbackAdminId, updatedAt: nowDate() } as any).where(eq(tunnels.userId, userId));
      }
      await stopTunnelsRunning(db, tunnelIds);
      await db.delete(users).where(eq(users.id, userId));
      await scheduleUserRefreshAfterCommit(hostIds, tunnelIds, "user-deleted", { clearAllCaches: true });
      return { deletedRuleCount: ruleIds.length, refreshedHostIds: hostIds };
    });
  } finally {
    invalidateAgentAuthTokenCandidates();
  }
}

export async function updateUserTrafficSettings(userId: number, data: {
  trafficLimit?: number; gostRateLimitIn?: number; gostRateLimitOut?: number; expiresAt?: Date | null;
  trafficAutoReset?: boolean; trafficResetDay?: number; canAddRules?: boolean;
  forwardAccessPauseReason?: ForwardAccessPauseReason; maxRules?: number; maxPorts?: number;
  maxConnections?: number; maxIPs?: number; manualCanAddRules?: boolean; manualMaxRules?: number;
  manualMaxPorts?: number; manualMaxConnections?: number; manualMaxIPs?: number;
  manualGostRateLimitIn?: number; manualGostRateLimitOut?: number; manualTrafficLimit?: number;
  manualExpiresAt?: Date | null; allowedForwardTypes?: string | null; displayRemark?: string | null;
}) {
  const db = await getDb();
  if (!db) return;
  await db.update(users).set({ ...data, updatedAt: nowDate() } as any).where(eq(users.id, userId));
}

export async function setUserForwardAccess(userId: number, enabled: boolean, reason?: ForwardAccessPauseReason) {
  const db = await getDb();
  if (!db) return;
  const now = nowDate();
  await db.update(users).set({
    canAddRules: enabled,
    forwardAccessPauseReason: enabled ? null : (reason ?? "manual"),
    updatedAt: now,
  }).where(eq(users.id, userId));
  if (!enabled) await disableActiveRulesForUser(db, userId, now);
}

// ==================== Pure-Manual Entitlements & Forward Access ====================

async function syncUserManualEntitlementsUnlocked(userId: number, options: { deferRuleRecovery?: boolean } = {}) {
  const user = await getUserById(userId) as any;
  if (!user) {
    return {
      canAddRules: false, maxRules: 0, maxPorts: 0, maxConnections: 0, maxIPs: 0,
      gostRateLimitIn: 0, gostRateLimitOut: 0, trafficLimit: 0, expiresAt: null as Date | null,
      forwardAccessPauseReason: null as ForwardAccessPauseReason,
      restoredRuleIds: [] as number[], disabledRuleCount: 0, refreshedHostIds: [] as number[],
    };
  }

  const wasCanAddRules = Boolean(user.canAddRules);
  const manual = manualLimitsFromUser(user);
  const pauseReason = normalizeForwardAccessPauseReason(user.forwardAccessPauseReason);
  const manualPaused = pauseReason === "manual";
  const expired = manual.canAddRules && isExpiredAt(manual.expiresAt);
  const trafficExceeded = manual.canAddRules && isTrafficLimitExceeded(user.trafficUsed, manual.trafficLimit);
  const effectiveCanAddRules = manual.canAddRules && !manualPaused && !expired && !trafficExceeded;
  const nextPauseReason: ForwardAccessPauseReason = effectiveCanAddRules
    ? null
    : (manualPaused ? "manual" : expired ? "expired" : trafficExceeded ? "traffic_limit" : pauseReason);

  const nextLimits = { ...manual, canAddRules: effectiveCanAddRules, forwardAccessPauseReason: nextPauseReason };
  await updateUserTrafficSettings(userId, nextLimits);

  let restoredRuleIds: number[] = [];
  let disabledRuleCount = 0;
  let refreshedHostIds: number[] = [];
  if (!nextLimits.canAddRules) {
    disabledRuleCount = await disableAllUserRules(userId);
    if (wasCanAddRules || disabledRuleCount > 0) {
      const { hostIds, tunnelIds } = await collectUserForwardRefreshEndpoints(userId);
      refreshedHostIds = hostIds;
      const db = await getDb();
      if (db && tunnelIds.length > 0) await stopTunnelsRunning(db, tunnelIds);
      await scheduleUserRefreshAfterCommit(hostIds, tunnelIds, "user-forward-access-disabled", { dashboardUserIds: [userId] });
    }
  } else if (!options.deferRuleRecovery && user.accountEnabled !== false) {
    const recovery = await scheduleUserForwardRulesAfterAccessRecovery(userId);
    restoredRuleIds = recovery?.enabledRuleIds ?? [];
    refreshedHostIds = recovery?.refreshedHostIds ?? [];
  }
  return { ...nextLimits, restoredRuleIds, disabledRuleCount, refreshedHostIds };
}

export async function updateUserManualEntitlements(userId: number, data: {
  manualTrafficLimit?: number; manualGostRateLimitIn?: number; manualGostRateLimitOut?: number;
  manualExpiresAt?: Date | null; manualCanAddRules?: boolean; manualMaxRules?: number;
  manualMaxPorts?: number; manualMaxConnections?: number; manualMaxIPs?: number;
  allowedForwardTypes?: string | null; displayRemark?: string | null;
  trafficAutoReset?: boolean; trafficResetDay?: number; forwardAccessPauseReason?: ForwardAccessPauseReason;
}) {
  return withUserEntitlementLock(userId, () => withDatabaseTransaction(async () => {
    await updateUserTrafficSettings(userId, data);
    return syncUserManualEntitlementsUnlocked(userId);
  }));
}

async function recoverUserForwardAccessIfEligibleUnlocked(userId: number): Promise<ForwardAccessCheckResult> {
  const user = await getUserById(userId) as any;
  if (!user) return { allowed: false, restored: false, user: null, reason: "not_found", message: "用户不存在" };
  if (user.role === "admin") return { allowed: true, restored: false, user };
  if (user.accountEnabled === false) {
    return { allowed: false, restored: false, user, reason: "account_disabled", message: "账户已禁用，无法启用规则" };
  }
  const pauseReason = normalizeForwardAccessPauseReason(user.forwardAccessPauseReason);
  if (pauseReason === "manual") {
    return { allowed: false, restored: false, user, reason: "manual", message: "转发权限已由管理员暂停，请联系管理员开启" };
  }
  const manual = manualLimitsFromUser(user);
  const denyWithPause = async (
    shouldPause: boolean,
    pauseArg: ForwardAccessPauseReason,
    reason: NonNullable<ForwardAccessCheckResult["reason"]>,
    message: string,
  ): Promise<ForwardAccessCheckResult> => {
    if (shouldPause) await setUserForwardAccess(userId, false, pauseArg);
    return { allowed: false, restored: false, user: await getUserById(userId) ?? user, reason, message };
  };
  if (!manual.canAddRules) {
    return denyWithPause(Boolean(user.canAddRules), pauseReason ?? "manual", "no_access", "当前账户没有转发权限，请联系管理员开启");
  }
  if (isExpiredAt(manual.expiresAt)) {
    return denyWithPause(Boolean(user.canAddRules) || pauseReason !== "expired", "expired", "expired", "账户已到期，请联系管理员续期后再启用规则");
  }
  if (isTrafficLimitExceeded(user.trafficUsed, manual.trafficLimit)) {
    return denyWithPause(Boolean(user.canAddRules) || pauseReason !== "traffic_limit", "traffic_limit", "traffic_limit", "流量配额已用完，请等待下个周期重置或联系管理员调整配额");
  }

  const restored = !user.canAddRules || !!pauseReason;
  await updateUserTrafficSettings(userId, { ...manual, canAddRules: true, forwardAccessPauseReason: null });
  const restoredRuleIds = (await scheduleUserForwardRulesAfterAccessRecovery(userId))?.enabledRuleIds ?? [];
  return {
    allowed: true,
    restored: restored || restoredRuleIds.length > 0,
    restoredRuleIds,
    user: await getUserById(userId) ?? user,
  };
}

export async function recoverUserForwardAccessIfEligible(userId: number, _options?: Record<string, unknown>): Promise<ForwardAccessCheckResult> {
  const result = await withUserEntitlementLock(userId, () =>
    withDatabaseTransaction(() => recoverUserForwardAccessIfEligibleUnlocked(userId)),
  );
  if (!isDatabaseTransactionActive() && result.allowed) {
    const recovery = await withUserEntitlementLock(userId, () => restoreUserForwardRulesAfterAccessRecovery(userId));
    if (recovery.enabledRuleIds.length > 0) {
      return {
        ...result,
        restored: true,
        restoredRuleIds: Array.from(new Set([...(result.restoredRuleIds || []), ...recovery.enabledRuleIds])),
      };
    }
  }
  return result;
}

export const ensureUserForwardAccessReady = (userId: number, options?: Record<string, unknown>) =>
  recoverUserForwardAccessIfEligible(userId, options);

export async function backfillManualEntitlementsFromEffectiveUsers() {
  const marker = "manual-entitlements-backfill-v1";
  if (await getSetting(marker)) return;
  for (const user of await getAllUsers() as any[]) {
    if (user.role === "admin") continue;
    await updateUserTrafficSettings(Number(user.id), {
      manualCanAddRules: Boolean(user.manualCanAddRules || user.canAddRules),
      manualMaxRules: positiveInt(user.manualMaxRules || user.maxRules),
      manualMaxPorts: positiveInt(user.manualMaxPorts || user.maxPorts),
      manualMaxConnections: positiveInt(user.manualMaxConnections || user.maxConnections),
      manualMaxIPs: positiveInt(user.manualMaxIPs || user.maxIPs),
      manualGostRateLimitIn: positiveInt(user.manualGostRateLimitIn || user.gostRateLimitIn),
      manualGostRateLimitOut: positiveInt(user.manualGostRateLimitOut || user.gostRateLimitOut),
      manualTrafficLimit: positiveInt(user.manualTrafficLimit || user.trafficLimit),
      manualExpiresAt: user.manualExpiresAt ? new Date(user.manualExpiresAt) : (user.expiresAt ? new Date(user.expiresAt) : null),
    });
  }
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
}

export async function setUserAccountEnabled(userId: number, enabled: boolean) {
  try {
    return await withDatabaseTransaction(async () => {
      const db = await getDb();
      if (!db) return;
      const now = nowDate();
      if (!enabled) await revokeUserAuthSessions(userId, { reason: "account_disabled" });
      await db.update(users).set({ accountEnabled: enabled, updatedAt: now }).where(eq(users.id, userId));
      if (!enabled) await disableActiveRulesForUser(db, userId, now);
    });
  } finally {
    invalidateAgentAuthTokenCandidates();
  }
}

export async function resetUserTraffic(userId: number) {
  const db = await getDb();
  if (!db) return;
  const now = nowDate();
  await db.update(users).set({ trafficUsed: 0, lastTrafficReset: now, updatedAt: now }).where(eq(users.id, userId));
}

export async function resetUserTrafficForCycle(userId: number, boundary: Date, resetAt = nowDate()) {
  const boundarySec = Math.floor(boundary.getTime() / 1000);
  const resetSec = Math.floor(resetAt.getTime() / 1000);
  if (!Number.isFinite(boundarySec) || !Number.isFinite(resetSec)) return false;
  const q = quoteDbIdentifier;
  const result = await executeRaw(
    `UPDATE ${q("users")} SET ${q("trafficUsed")} = 0, ${q("lastTrafficReset")} = ?, ${q("lastAutoTrafficReset")} = ?, ${q("updatedAt")} = ?
     WHERE ${q("id")} = ? AND (${q("lastAutoTrafficReset")} IS NULL OR ${q("lastAutoTrafficReset")} < ?)`,
    [resetSec, resetSec, resetSec, userId, boundarySec],
  );
  return rawAffectedRows(result) > 0;
}

export async function resetUserTrafficAndBillingUsage(userId: number) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    if (!(await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1))[0]) {
      throw new Error("用户不存在");
    }
    const now = nowDate();
    await db.update(users).set({ trafficUsed: 0, lastTrafficReset: now, updatedAt: now }).where(eq(users.id, userId));
  });
}

export async function addUserTraffic(userId: number, bytes: number) {
  const db = await getDb();
  if (!db) return undefined;
  const update = db.update(users).set({ trafficUsed: sql`${users.trafficUsed} + ${bytes}`, updatedAt: nowDate() }).where(eq(users.id, userId));
  if (getDatabaseKind() === "mysql") {
    await update;
    return getUserById(userId);
  }
  return (await update.returning())[0];
}

export async function addUsersTrafficBatch(entries: Iterable<readonly [number, number]>) {
  const deltas = new Map<number, number>();
  for (const [id, bytes] of entries) {
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(bytes) || bytes <= 0) continue;
    deltas.set(id, (deltas.get(id) || 0) + bytes);
  }
  const selection = { id: users.id, trafficLimit: users.trafficLimit, trafficUsed: users.trafficUsed, expiresAt: users.expiresAt };
  const result: Array<{ id: number; trafficLimit: number; trafficUsed: number; expiresAt: Date | null }> = [];
  const values = [...deltas].sort((a, b) => a[0] - b[0]);
  if (!values.length) return result;
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return result;
    for (const batch of inChunks(values, 64)) {
      const ids = batch.map(([id]) => id);
      const cases = sql.join(batch.map(([id, bytes]) => getDatabaseKind() === "postgresql"
        ? sql`WHEN ${id} THEN CAST(${bytes} AS bigint)` : sql`WHEN ${id} THEN ${bytes}`), sql` `);
      const update = db.update(users).set({
        trafficUsed: sql`${users.trafficUsed} + CASE ${users.id} ${cases} ELSE 0 END`,
        updatedAt: nowDate(),
      }).where(inArray(users.id, ids));
      if (getDatabaseKind() === "mysql") {
        await update;
        result.push(...await db.select(selection).from(users).where(inArray(users.id, ids)));
      } else {
        result.push(...await update.returning(selection));
      }
    }
    return result;
  });
}

export async function getUsersForAutoReset(reference = nowDate()) {
  const db = await getDb();
  if (!db) return [];
  const { day } = billingCalendarParts(reference);
  const monthStartSec = Math.floor(billingMonthStart(reference).getTime() / 1000);
  return db.select().from(users).where(and(
    eq(users.trafficAutoReset, true),
    sql`${users.trafficResetDay} <= ${day}`,
    sql`(${users.lastAutoTrafficReset} IS NULL OR ${users.lastAutoTrafficReset} < ${monthStartSec})`,
  ));
}

export async function getExpiredUsers() {
  const db = await getDb();
  if (!db) return [];
  const nowSec = Math.floor(Date.now() / 1000);
  return db.select().from(users).where(and(
    sql`${users.expiresAt} IS NOT NULL`,
    sql`${users.expiresAt} <= ${nowSec}`,
    eq(users.canAddRules, true),
  ));
}

export async function disableAllUserRules(userId: number) {
  const db = await getDb();
  if (!db) return 0;
  const activeRows = await db.select({ id: forwardRules.id }).from(forwardRules).where(and(
    eq(forwardRules.userId, userId),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ));
  if (activeRows.length === 0) return 0;
  await disableActiveRulesForUser(db, userId);
  return activeRows.length;
}
