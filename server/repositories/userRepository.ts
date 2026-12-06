import { and, asc, desc, eq, inArray, lt, ne, or, sql } from "drizzle-orm";
import {
  users,
  authSessions,
  hosts,
  tunnels,
  tunnelHops,
  tunnelExitNodes,
  forwardRules,
  forwardRuleTunnelExits,
  forwardRuleTrafficCounters,
  userTrafficCounters,
  forwardGroups,
  forwardGroupMembers,
  forwardGroupEvents,
  forwardGroupLatencyStats,
  forwardTests,
  tcpingStats,
  userHostPermissions,
  userTunnelPermissions,
  userForwardGroupPermissions,
} from "../../drizzle/schema";
import {
  afterDatabaseCommit,
  executeRaw,
  getDatabaseKind,
  getDb,
  insertAndGetId,
  isDatabaseTransactionActive,
  nowDate,
  queryRaw,
  quoteDbIdentifier,
  rawAffectedRows,
  withDatabaseTransaction,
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
import {
  restoreUserForwardRulesAfterAccessRecovery,
  scheduleUserForwardRulesAfterAccessRecovery,
} from "./userForwardAccessRecovery";
import {
  AVATAR_DAILY_CHANGE_LIMIT,
  AVATAR_RANDOM_WINDOW_LIMIT,
  AVATAR_RANDOM_WINDOW_MS,
  migrateLegacyAvatarValue,
  normalizeAvatarValue,
  builtinAvatarForSeed,
  randomBuiltinAvatarValue,
} from "../../shared/avatar";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { billingCalendarParts, billingMonthStart } from "../../shared/billingTime";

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

// ==================== Helpers ====================

function positiveInt(value: unknown) {
  const num = Math.floor(Number(value) || 0);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function normalizeForwardAccessPauseReason(value: unknown): ForwardAccessPauseReason {
  const text = String(value || "").trim();
  if (text === "manual" || text === "traffic_limit" || text === "expired") return text;
  return null;
}

function isTrafficLimitExceeded(trafficUsed: unknown, trafficLimit: unknown) {
  const limit = positiveInt(trafficLimit);
  if (limit <= 0) return false;
  return Math.max(0, Number(trafficUsed) || 0) >= limit;
}

function isExpiredAt(value: unknown, nowMs = Date.now()) {
  if (!value) return false;
  const ts = value instanceof Date ? value.getTime() : new Date(value as any).getTime();
  return Number.isFinite(ts) && ts <= nowMs;
}

function manualLimitsFromUser(user: any) {
  const manualExpiresAt = user?.manualExpiresAt ? new Date(user.manualExpiresAt) : null;
  const validExpiresAt = manualExpiresAt && Number.isFinite(manualExpiresAt.getTime()) ? manualExpiresAt : null;
  return {
    canAddRules: Boolean(user?.manualCanAddRules),
    maxRules: positiveInt(user?.manualMaxRules),
    maxPorts: positiveInt(user?.manualMaxPorts),
    maxConnections: positiveInt(user?.manualMaxConnections),
    maxIPs: positiveInt(user?.manualMaxIPs),
    gostRateLimitIn: positiveInt(user?.manualGostRateLimitIn),
    gostRateLimitOut: positiveInt(user?.manualGostRateLimitOut),
    trafficLimit: positiveInt(user?.manualTrafficLimit),
    expiresAt: validExpiresAt,
  };
}

function withUserEntitlementLock<T>(userId: number, work: () => Promise<T>) {
  return withKeyedTaskLock(trafficBillingUserLockKey(userId), work);
}

// ==================== User Queries ====================

export async function getUserByUsername(username: string) {
  const db = await getDb();
  if (!db) return undefined;
  const r = await db.select().from(users).where(eq(users.username, username)).limit(1);
  if (r[0]) return r[0];

  const normalized = username.trim().toLowerCase();
  if (!normalized.includes("@")) return undefined;
  const matches = await db
    .select()
    .from(users)
    .where(sql`LOWER(${users.username}) = ${normalized} OR LOWER(${users.email}) = ${normalized}`)
    .limit(2);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function getUserById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const r = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return r[0];
}

export async function setUserSessionToken(
  userId: number,
  sessionKind: SessionKind,
  sessionToken: string | null,
  options: { touchUserUpdatedAt?: boolean } = {},
) {
  const db = await getDb();
  if (!db) return;
  const field = getSessionKindField(sessionKind);
  const patch: Record<string, unknown> = {};
  if (options.touchUserUpdatedAt !== false) {
    patch.updatedAt = nowDate();
  }
  patch[field] = sessionToken || null;
  await db.update(users).set(patch as any).where(eq(users.id, userId));
}

export async function clearUserSessionToken(userId: number, sessionKind: SessionKind) {
  await setUserSessionToken(userId, sessionKind, null);
}

export async function authenticateUser(username: string, password: string) {
  const user = await getUserByUsername(username);
  if (!user) {
    verifyPasswordAgainstDummy(password);
    return null;
  }
  if (!verifyPassword(password, user.password)) return null;
  const db = await getDb();
  if (db && (user as any).accountEnabled !== false) {
    await db.update(users).set({ lastSignedIn: nowDate(), updatedAt: nowDate() }).where(eq(users.id, user.id));
  }
  return user;
}

export async function changeUserPassword(userId: number, oldPassword: string, newPassword: string): Promise<boolean> {
  const user = await getUserById(userId);
  if (!user) return false;
  if (!verifyPassword(oldPassword, user.password)) return false;
  const passwordHash = hashPassword(newPassword);
  return withDatabaseTransaction(async () => {
    const txDb = await getDb();
    if (!txDb) return false;
    await revokeUserAuthSessions(userId, { reason: "password_changed" });
    await txDb.update(users).set({ password: passwordHash, mustChangePassword: false, updatedAt: nowDate() }).where(eq(users.id, userId));
    return true;
  });
}

export async function completeInitialPasswordChange(
  userId: number,
  input: { username?: string; newPassword: string },
) {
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
    if (!current.mustChangePassword) {
      throw new Error("当前账号无需执行首次修改默认密码");
    }

    const newPassword = String(input.newPassword || "");
    if (newPassword.length < 8) throw new Error("新密码至少 8 个字符");
    if (newPassword.length > 128) throw new Error("新密码最多 128 个字符");
    if (!newPassword.trim()) throw new Error("新密码不能为空白字符");
    if (newPassword === "JustForward" || verifyPassword(newPassword, current.password)) {
      throw new Error("新密码不能与初始默认密码相同");
    }

    const requestedUsername = String(input.username ?? "").trim();
    const nextUsername = requestedUsername || current.username;
    if (nextUsername.length < 1 || nextUsername.length > 64) {
      throw new Error("账号名长度应为 1-64 个字符");
    }
    if (/\s/.test(nextUsername)) {
      throw new Error("账号名不能包含空白字符");
    }
    if (nextUsername !== current.username) {
      const existing = await queryRaw<{ id: number }>(
        `SELECT ${q("id")} AS ${q("id")} FROM ${q("users")} WHERE LOWER(${q("username")}) = LOWER(?) AND ${q("id")} <> ? LIMIT 1`,
        [nextUsername, userId],
      );
      if (existing.length > 0) {
        throw new Error("用户名已存在");
      }
    }

    const nextName = (!current.name || current.name === current.username) ? nextUsername : current.name;
    const nextEmail = nextUsername.includes("@")
      ? nextUsername
      : (current.email === current.username ? null : current.email);

    await revokeUserAuthSessions(userId, { reason: "initial_password_changed" });
    await txDb.update(users).set({
      username: nextUsername,
      name: nextName,
      email: nextEmail,
      password: hashPassword(newPassword),
      mustChangePassword: false,
      updatedAt: nowDate(),
    }).where(eq(users.id, userId));

    const updated = await getUserById(userId);
    if (!updated) throw new Error("用户不存在");
    return updated;
  });
}

export async function verifyUserPassword(userId: number, password: string) {
  const user = await getUserById(userId);
  if (!user) return false;
  return verifyPassword(password, user.password);
}

export async function updateUserProfile(userId: number, data: {
  name?: string;
  email?: string;
  displayRemark?: string | null;
  avatar?: string | null;
  ruleTableLayout?: string;
  hostTableLayout?: string;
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
    const user = await getUserById(userId);
    if (!user) return;
    const email = data.email!.trim().toLowerCase();
    const transactionDb = await getDb();
    await transactionDb!.update(users).set({
      ...data,
      email,
      updatedAt: nowDate(),
    }).where(eq(users.id, userId));
  });
}

export async function createUser(data: {
  username: string;
  password: string;
  name?: string;
  email?: string;
  role?: "user" | "admin";
  canAddRules?: boolean;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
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

export async function resetUserPassword(userId: number, newPassword: string) {
  const passwordHash = hashPassword(newPassword);
  await withDatabaseTransaction(async () => {
    const txDb = await getDb();
    if (!txDb) return;
    await revokeUserAuthSessions(userId, { reason: "password_reset" });
    await txDb.update(users).set({ password: passwordHash, mustChangePassword: false, updatedAt: nowDate() }).where(eq(users.id, userId));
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
    if (data.name !== undefined) {
      const name = String(data.name || "").trim();
      patch.name = name || username || current.username;
    }
    if (passwordHash) {
      await revokeUserAuthSessions(userId, { reason: "password_reset" });
      patch.password = passwordHash;
      patch.mustChangePassword = false;
    }
    if (data.avatar !== undefined) {
      patch.avatar = normalizeAvatarValue(data.avatar) || builtinAvatarForSeed(`user-${userId}`);
    }
    if (Object.keys(patch).length > 1) {
      await txDb.update(users).set(patch).where(eq(users.id, userId));
    }
  });
}

function avatarChangeDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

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
  const isSelfServiceLimited = options.countQuota && options.actorRole !== "admin" && current.role !== "admin";

  const patch: Record<string, unknown> = {
    avatar: normalized,
    updatedAt: nowDate(),
  };

  if (isSelfServiceLimited && normalized !== current.avatar) {
    const today = avatarChangeDayKey();
    const used = current.avatarChangeDay === today ? Number(current.avatarChangeCount || 0) : 0;
    if (used >= AVATAR_DAILY_CHANGE_LIMIT) {
      throw new Error(`头像每天最多修改 ${AVATAR_DAILY_CHANGE_LIMIT} 次`);
    }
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
    return {
      limit: AVATAR_RANDOM_WINDOW_LIMIT,
      remaining: AVATAR_RANDOM_WINDOW_LIMIT - 1,
      resetAt: new Date(now + AVATAR_RANDOM_WINDOW_MS),
    };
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
  const quota = await updateUserAvatarWithQuota(userId, avatar, options);
  return { avatar, quota, rateLimit };
}

export async function migrateLegacyUserAvatars() {
  const db = await getDb();
  if (!db) return 0;
  const rows = await db.select({ id: users.id, avatar: users.avatar }).from(users);
  let migrated = 0;
  for (const row of rows) {
    if (!String(row.avatar || "").startsWith("preset:")) continue;
    await db.update(users).set({ avatar: migrateLegacyAvatarValue(row.avatar, `user-${row.id}`), updatedAt: nowDate() }).where(eq(users.id, row.id));
    migrated += 1;
  }
  return migrated;
}

function usersForListQuery(db: any) {
  return db
    .select({
      id: users.id,
      username: users.username,
      name: users.name,
      email: users.email,
      displayRemark: users.displayRemark,
      avatar: users.avatar,
      avatarChangeDay: users.avatarChangeDay,
      avatarChangeCount: users.avatarChangeCount,
      role: users.role,
      accountEnabled: users.accountEnabled,
      canAddRules: users.canAddRules,
      forwardAccessPauseReason: users.forwardAccessPauseReason,
      maxRules: users.maxRules,
      maxPorts: users.maxPorts,
      maxConnections: users.maxConnections,
      maxIPs: users.maxIPs,
      manualCanAddRules: users.manualCanAddRules,
      manualMaxRules: users.manualMaxRules,
      manualMaxPorts: users.manualMaxPorts,
      manualMaxConnections: users.manualMaxConnections,
      manualMaxIPs: users.manualMaxIPs,
      manualGostRateLimitIn: users.manualGostRateLimitIn,
      manualGostRateLimitOut: users.manualGostRateLimitOut,
      manualTrafficLimit: users.manualTrafficLimit,
      manualExpiresAt: users.manualExpiresAt,
      allowedForwardTypes: users.allowedForwardTypes,
      trafficLimit: users.trafficLimit,
      trafficUsed: users.trafficUsed,
      gostRateLimitIn: users.gostRateLimitIn,
      gostRateLimitOut: users.gostRateLimitOut,
      expiresAt: users.expiresAt,
      trafficAutoReset: users.trafficAutoReset,
      trafficResetDay: users.trafficResetDay,
      lastTrafficReset: users.lastTrafficReset,
      createdAt: users.createdAt,
      lastSignedIn: users.lastSignedIn,
    })
    .from(users);
}

export async function getAllUsers() {
  const db = await getDb();
  if (!db) return [];
  return usersForListQuery(db).orderBy(desc(users.createdAt));
}

export async function getUserOptions() {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: users.id,
      username: users.username,
      name: users.name,
      email: users.email,
      avatar: users.avatar,
      role: users.role,
      accountEnabled: users.accountEnabled,
    })
    .from(users)
    .orderBy(desc(users.createdAt));
}

const userOptionFields = {
  id: users.id,
  username: users.username,
  name: users.name,
  email: users.email,
  displayRemark: users.displayRemark,
};
type UserSelectOption = Pick<typeof users.$inferSelect, "id" | "username" | "name" | "email" | "displayRemark">;

export async function getUserOptionsByIds(ids: number[]): Promise<UserSelectOption[]> {
  const db = await getDb();
  const uniqueIds = [...new Set(ids)].slice(0, 100);
  if (!db || !uniqueIds.length) return [];
  return db.select(userOptionFields).from(users).where(inArray(users.id, uniqueIds));
}

export async function getUserOptionsPage(input: { search?: string; cursor?: number; limit?: number; excludeUserId?: number }): Promise<{ items: UserSelectOption[]; nextCursor?: number }> {
  const db = await getDb();
  if (!db) return { items: [], nextCursor: undefined };
  const limit = Math.min(50, Math.max(1, Math.floor(input.limit || 20)));
  const conditions = [];
  if (input.cursor) conditions.push(lt(users.id, input.cursor));
  if (input.excludeUserId) conditions.push(ne(users.id, input.excludeUserId));
  const search = (input.search || "").trim().slice(0, 128).toLowerCase();
  if (search) {
    const pattern = `%${search.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_")}%`;
    const numericId = /^#?\d+$/.test(search) ? Number(search.replace(/^#/, "")) : 0;
    const validInt32Id = Number.isSafeInteger(numericId) && numericId > 0 && numericId <= 2_147_483_647;
    conditions.push(or(
      ...[users.username, users.name, users.email, users.displayRemark].map(column => sql`LOWER(COALESCE(${column}, '')) LIKE ${pattern} ESCAPE '!'`),
      validInt32Id ? eq(users.id, numericId) : undefined,
    )!);
  }
  const rows = await db.select(userOptionFields).from(users)
    .where(and(...conditions)).orderBy(desc(users.id)).limit(limit + 1);
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items[items.length - 1].id : undefined };
}

export async function getUserManagementCounts() {
  const db = await getDb();
  if (!db) return { totalUsers: 0, adminUsers: 0 };
  const userRows = await db.select({
    totalUsers: sql<number>`COUNT(*)`,
    adminUsers: sql<number>`COALESCE(SUM(CASE WHEN ${users.role} = 'admin' THEN 1 ELSE 0 END), 0)`,
  }).from(users);
  return {
    totalUsers: Number(userRows[0]?.totalUsers || 0),
    adminUsers: Number(userRows[0]?.adminUsers || 0),
  };
}

export async function getUsersPage(input: PageRequest & { search?: string }) {
  const db = await getDb();
  if (!db) return { ...pageResult([], 0, input), adminItems: 0 };
  const search = (input.search || "").trim().slice(0, 128).toLowerCase();
  let searchCondition;
  if (search) {
    const pattern = `%${search.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_")}%`;
    const numericId = /^#?\d+$/.test(search) ? Number(search.replace(/^#/, "")) : NaN;
    searchCondition = or(
      ...[users.username, users.name, users.email, users.displayRemark].map(column => sql`LOWER(COALESCE(${column}, '')) LIKE ${pattern} ESCAPE '!'`),
      Number.isSafeInteger(numericId) && numericId > 0 ? eq(users.id, numericId) : undefined,
    );
  }
  const [totalRows, adminRows] = await Promise.all([
    db.select({ count: sql<number>`COUNT(*)` }).from(users).where(searchCondition),
    db.select({
      count: sql<number>`COALESCE(SUM(CASE WHEN ${users.role} = 'admin' THEN 1 ELSE 0 END), 0)`,
    }).from(users).where(searchCondition),
  ]);
  const totalItems = Number(totalRows[0]?.count || 0);
  const adminItems = Number(adminRows[0]?.count || 0);
  const window = pageWindowForTotal(input, totalItems);
  const items = await usersForListQuery(db)
    .where(searchCondition)
    .orderBy(desc(users.createdAt))
    .limit(window.pageSize)
    .offset(window.offset);
  return {
    ...pageResult(items, totalItems, window),
    adminItems,
  };
}

export async function updateUserRole(userId: number, role: "user" | "admin") {
  const db = await getDb();
  if (!db) return;
  await db.update(users).set({ role, updatedAt: nowDate() }).where(eq(users.id, userId));
  invalidateAgentAuthTokenCandidates();
}

async function collectUserForwardRefreshEndpoints(userId: number) {
  const db = await getDb();
  if (!db) {
    return { ruleIds: [] as number[], hostIds: [] as number[], tunnelIds: [] as number[] };
  }
  const userRules = await db
    .select({
      id: forwardRules.id,
      hostId: forwardRules.hostId,
      tunnelId: forwardRules.tunnelId,
      forwardGroupId: forwardRules.forwardGroupId,
    })
    .from(forwardRules)
    .where(eq(forwardRules.userId, userId));

  const ruleIdSet = new Set<number>();
  const hostIdSet = new Set<number>();
  const tunnelIdSet = new Set<number>();
  const groupIdSet = new Set<number>();

  for (const row of userRules as any[]) {
    const rid = Number(row.id || 0);
    const hid = Number(row.hostId || 0);
    const tid = Number(row.tunnelId || 0);
    const gid = Number(row.forwardGroupId || 0);
    if (rid > 0) ruleIdSet.add(rid);
    if (hid > 0) hostIdSet.add(hid);
    if (tid > 0) tunnelIdSet.add(tid);
    if (gid > 0) groupIdSet.add(gid);
  }

  const baseRuleIds = Array.from(ruleIdSet);
  for (let index = 0; index < baseRuleIds.length; index += 400) {
    const chunk = baseRuleIds.slice(index, index + 400);
    const childRows = await db
      .select({
        id: forwardRules.id,
        hostId: forwardRules.hostId,
        tunnelId: forwardRules.tunnelId,
        forwardGroupId: forwardRules.forwardGroupId,
      })
      .from(forwardRules)
      .where(inArray(forwardRules.forwardGroupRuleId, chunk));
    for (const child of childRows as any[]) {
      const rid = Number(child.id || 0);
      const hid = Number(child.hostId || 0);
      const tid = Number(child.tunnelId || 0);
      const gid = Number(child.forwardGroupId || 0);
      if (rid > 0) ruleIdSet.add(rid);
      if (hid > 0) hostIdSet.add(hid);
      if (tid > 0) tunnelIdSet.add(tid);
      if (gid > 0) groupIdSet.add(gid);
    }
  }

  const allRuleIds = Array.from(ruleIdSet);
  for (let index = 0; index < allRuleIds.length; index += 400) {
    const chunk = allRuleIds.slice(index, index + 400);
    const exitRows = await db
      .select({ exitHostId: forwardRuleTunnelExits.exitHostId, tunnelId: forwardRuleTunnelExits.tunnelId })
      .from(forwardRuleTunnelExits)
      .where(inArray(forwardRuleTunnelExits.ruleId, chunk));
    for (const exitRow of exitRows as any[]) {
      const hid = Number(exitRow.exitHostId || 0);
      const tid = Number(exitRow.tunnelId || 0);
      if (hid > 0) hostIdSet.add(hid);
      if (tid > 0) tunnelIdSet.add(tid);
    }
  }

  const ownedGroups = await db
    .select({ id: forwardGroups.id, entryGroupId: forwardGroups.entryGroupId })
    .from(forwardGroups)
    .where(eq(forwardGroups.userId, userId));
  for (const g of ownedGroups as any[]) {
    const gid = Number(g.id || 0);
    const egid = Number(g.entryGroupId || 0);
    if (gid > 0) groupIdSet.add(gid);
    if (egid > 0) groupIdSet.add(egid);
  }

  const initialGroupIds = Array.from(groupIdSet);
  for (let index = 0; index < initialGroupIds.length; index += 400) {
    const chunk = initialGroupIds.slice(index, index + 400);
    const groupRows = await db
      .select({ id: forwardGroups.id, entryGroupId: forwardGroups.entryGroupId })
      .from(forwardGroups)
      .where(inArray(forwardGroups.id, chunk));
    for (const g of groupRows as any[]) {
      const egid = Number(g.entryGroupId || 0);
      if (egid > 0) groupIdSet.add(egid);
    }
  }

  const allGroupIds = Array.from(groupIdSet);
  for (let index = 0; index < allGroupIds.length; index += 400) {
    const chunk = allGroupIds.slice(index, index + 400);
    const members = await db
      .select({ hostId: forwardGroupMembers.hostId, tunnelId: forwardGroupMembers.tunnelId })
      .from(forwardGroupMembers)
      .where(inArray(forwardGroupMembers.groupId, chunk));
    for (const member of members as any[]) {
      const hid = Number(member.hostId || 0);
      const tid = Number(member.tunnelId || 0);
      if (hid > 0) hostIdSet.add(hid);
      if (tid > 0) tunnelIdSet.add(tid);
    }
  }

  const endpointGroupIds = new Set<number>();
  const allTunnelIds = Array.from(tunnelIdSet);
  for (let index = 0; index < allTunnelIds.length; index += 400) {
    const chunk = allTunnelIds.slice(index, index + 400);
    const [tunnelRows, hopRows, extraExitRows] = await Promise.all([
      db.select({
        entryHostId: tunnels.entryHostId,
        exitHostId: tunnels.exitHostId,
        entryGroupId: tunnels.entryGroupId,
        exitGroupId: tunnels.exitGroupId,
      }).from(tunnels).where(inArray(tunnels.id, chunk)),
      db.select({ hostId: tunnelHops.hostId }).from(tunnelHops).where(inArray(tunnelHops.tunnelId, chunk)),
      db.select({ hostId: tunnelExitNodes.hostId }).from(tunnelExitNodes).where(inArray(tunnelExitNodes.tunnelId, chunk)),
    ]);
    for (const t of tunnelRows as any[]) {
      const eh = Number(t.entryHostId || 0);
      const xh = Number(t.exitHostId || 0);
      const eg = Number(t.entryGroupId || 0);
      const xg = Number(t.exitGroupId || 0);
      if (eh > 0) hostIdSet.add(eh);
      if (xh > 0) hostIdSet.add(xh);
      if (eg > 0) endpointGroupIds.add(eg);
      if (xg > 0) endpointGroupIds.add(xg);
    }
    for (const hop of hopRows as any[]) {
      const hid = Number(hop.hostId || 0);
      if (hid > 0) hostIdSet.add(hid);
    }
    for (const exitNode of extraExitRows as any[]) {
      const hid = Number(exitNode.hostId || 0);
      if (hid > 0) hostIdSet.add(hid);
    }
  }

  const endpointGroupList = Array.from(endpointGroupIds);
  for (let index = 0; index < endpointGroupList.length; index += 400) {
    const chunk = endpointGroupList.slice(index, index + 400);
    const members = await db
      .select({ hostId: forwardGroupMembers.hostId })
      .from(forwardGroupMembers)
      .where(and(
        inArray(forwardGroupMembers.groupId, chunk),
        eq(forwardGroupMembers.memberType, "host"),
      ));
    for (const m of members as any[]) {
      const hid = Number(m.hostId || 0);
      if (hid > 0) hostIdSet.add(hid);
    }
  }

  return {
    ruleIds: allRuleIds,
    hostIds: Array.from(hostIdSet),
    tunnelIds: allTunnelIds,
  };
}

export async function deleteUser(userId: number) {
  try {
    return await withDatabaseTransaction(async () => {
      const db = await getDb();
      if (!db) {
        return { deletedRuleCount: 0, refreshedHostIds: [] as number[] };
      }
      const { ruleIds, hostIds, tunnelIds } = await collectUserForwardRefreshEndpoints(userId);
      const remainingAdmins = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, "admin"), ne(users.id, userId)))
        .orderBy(asc(users.id))
        .limit(1);
      const fallbackAdminId = Number(remainingAdmins[0]?.id || 0) || null;

      await db.delete(authSessions).where(eq(authSessions.userId, userId));
      await db.delete(userHostPermissions).where(eq(userHostPermissions.userId, userId));
      await db.delete(userTunnelPermissions).where(eq(userTunnelPermissions.userId, userId));
      await db.delete(userForwardGroupPermissions).where(eq(userForwardGroupPermissions.userId, userId));

      for (let index = 0; index < ruleIds.length; index += 400) {
        const chunk = ruleIds.slice(index, index + 400);
        await db.delete(forwardRuleTunnelExits).where(inArray(forwardRuleTunnelExits.ruleId, chunk));
        await executeRaw(
          `DELETE FROM ${quoteDbIdentifier("resource_traffic_baselines")} WHERE ${quoteDbIdentifier("ruleId")} IN (${chunk.map(() => "?").join(", ")})`,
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

      await db.delete(forwardTests).where(eq(forwardTests.userId, userId));
      await db.delete(forwardRuleTrafficCounters).where(eq(forwardRuleTrafficCounters.userId, userId));
      await db.delete(userTrafficCounters).where(eq(userTrafficCounters.userId, userId));

      const ownedGroups = await db
        .select({ id: forwardGroups.id })
        .from(forwardGroups)
        .where(eq(forwardGroups.userId, userId));
      for (const group of ownedGroups as any[]) {
        const gid = Number(group.id || 0);
        if (gid <= 0) continue;
        const [ruleRef, tunnelRef, groupRef] = await Promise.all([
          db.select({ id: forwardRules.id }).from(forwardRules).where(eq(forwardRules.forwardGroupId, gid)).limit(1),
          db.select({ id: tunnels.id }).from(tunnels).where(or(eq(tunnels.entryGroupId, gid), eq(tunnels.exitGroupId, gid))).limit(1),
          db.select({ id: forwardGroups.id }).from(forwardGroups).where(and(eq(forwardGroups.entryGroupId, gid), ne(forwardGroups.id, gid))).limit(1),
        ]);
        if ((ruleRef.length > 0 || tunnelRef.length > 0 || groupRef.length > 0) && fallbackAdminId) {
          await db.update(forwardGroups).set({ userId: fallbackAdminId, updatedAt: nowDate() } as any).where(eq(forwardGroups.id, gid));
        } else if (ruleRef.length === 0 && tunnelRef.length === 0 && groupRef.length === 0) {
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

      for (let index = 0; index < tunnelIds.length; index += 400) {
        const chunk = tunnelIds.slice(index, index + 400);
        await db.update(tunnels).set({ isRunning: false, updatedAt: nowDate() } as any).where(inArray(tunnels.id, chunk));
      }

      await db.delete(users).where(eq(users.id, userId));

      await afterDatabaseCommit(async () => {
        clearLinkAccessScopeCache();
        displayQueries.invalidate();
        dashboardSummaries.clear();
        operationsSummaries.clear();
        for (const tid of tunnelIds) clearTunnelRuntimeStatus(tid);
        if (hostIds.length > 0) {
          const { invalidateAgentDesiredStateCache } = await import("../agentHeartbeatRoute");
          for (const hid of hostIds) {
            invalidateAgentDesiredStateCache(hid);
            pushAgentRefresh(hid, "user-deleted", { urgent: true });
          }
        }
      });

      return { deletedRuleCount: ruleIds.length, refreshedHostIds: hostIds };
    });
  } finally {
    invalidateAgentAuthTokenCandidates();
  }
}

/** 更新用户流量管理设置（管理员操作） */
export async function updateUserTrafficSettings(userId: number, data: {
  trafficLimit?: number;
  gostRateLimitIn?: number;
  gostRateLimitOut?: number;
  expiresAt?: Date | null;
  trafficAutoReset?: boolean;
  trafficResetDay?: number;
  canAddRules?: boolean;
  forwardAccessPauseReason?: ForwardAccessPauseReason;
  maxRules?: number;
  maxPorts?: number;
  maxConnections?: number;
  maxIPs?: number;
  manualCanAddRules?: boolean;
  manualMaxRules?: number;
  manualMaxPorts?: number;
  manualMaxConnections?: number;
  manualMaxIPs?: number;
  manualGostRateLimitIn?: number;
  manualGostRateLimitOut?: number;
  manualTrafficLimit?: number;
  manualExpiresAt?: Date | null;
  allowedForwardTypes?: string | null;
  displayRemark?: string | null;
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
  if (!enabled) {
    await db.update(forwardRules).set({
      isEnabled: false,
      disabledByUser: true,
      updatedAt: now,
    }).where(and(
      eq(forwardRules.userId, userId),
      eq(forwardRules.isEnabled, true),
      eq(forwardRules.pendingDelete, false),
    ));
  }
}

// ==================== Pure-Manual Entitlements & Forward Access ====================

async function syncUserManualEntitlementsUnlocked(
  userId: number,
  options: { deferRuleRecovery?: boolean } = {},
) {
  const user = await getUserById(userId) as any;
  if (!user) {
    return {
      canAddRules: false,
      maxRules: 0,
      maxPorts: 0,
      maxConnections: 0,
      maxIPs: 0,
      gostRateLimitIn: 0,
      gostRateLimitOut: 0,
      trafficLimit: 0,
      expiresAt: null as Date | null,
      forwardAccessPauseReason: null as ForwardAccessPauseReason,
      restoredRuleIds: [] as number[],
      disabledRuleCount: 0,
      refreshedHostIds: [] as number[],
    };
  }

  const wasCanAddRules = Boolean(user.canAddRules);
  const manual = manualLimitsFromUser(user);
  const pauseReason = normalizeForwardAccessPauseReason(user.forwardAccessPauseReason);
  const manualPaused = pauseReason === "manual";
  const expired = manual.canAddRules && isExpiredAt(manual.expiresAt);
  const trafficExceeded = manual.canAddRules && isTrafficLimitExceeded(user.trafficUsed, manual.trafficLimit);
  const effectiveCanAddRules = manual.canAddRules && !manualPaused && !expired && !trafficExceeded;

  let nextPauseReason: ForwardAccessPauseReason = null;
  if (!effectiveCanAddRules) {
    if (manualPaused) nextPauseReason = "manual";
    else if (expired) nextPauseReason = "expired";
    else if (trafficExceeded) nextPauseReason = "traffic_limit";
    else nextPauseReason = pauseReason;
  }

  const nextLimits = {
    ...manual,
    canAddRules: effectiveCanAddRules,
    forwardAccessPauseReason: nextPauseReason,
  };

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
      if (db && tunnelIds.length > 0) {
        for (let index = 0; index < tunnelIds.length; index += 400) {
          const chunk = tunnelIds.slice(index, index + 400);
          await db.update(tunnels).set({ isRunning: false, updatedAt: nowDate() } as any).where(inArray(tunnels.id, chunk));
        }
      }
      await afterDatabaseCommit(async () => {
        displayQueries.invalidate();
        dashboardSummaries.clear([userId]);
        for (const tid of tunnelIds) clearTunnelRuntimeStatus(tid);
        if (hostIds.length > 0) {
          const { invalidateAgentDesiredStateCache } = await import("../agentHeartbeatRoute");
          for (const hid of hostIds) {
            invalidateAgentDesiredStateCache(hid);
            pushAgentRefresh(hid, "user-forward-access-disabled", { urgent: true });
          }
        }
      });
    }
  } else if (!options.deferRuleRecovery && user.accountEnabled !== false) {
    const recovery = await scheduleUserForwardRulesAfterAccessRecovery(userId);
    restoredRuleIds = recovery?.enabledRuleIds ?? [];
    refreshedHostIds = recovery?.refreshedHostIds ?? [];
  }
  return { ...nextLimits, restoredRuleIds, disabledRuleCount, refreshedHostIds };
}

/**
 * Update a user's manual quota/entitlement settings and immediately reconcile
 * their effective limits (pure-manual: effective limits == manual* limits).
 */
export async function updateUserManualEntitlements(userId: number, data: {
  manualTrafficLimit?: number;
  manualGostRateLimitIn?: number;
  manualGostRateLimitOut?: number;
  manualExpiresAt?: Date | null;
  manualCanAddRules?: boolean;
  manualMaxRules?: number;
  manualMaxPorts?: number;
  manualMaxConnections?: number;
  manualMaxIPs?: number;
  allowedForwardTypes?: string | null;
  displayRemark?: string | null;
  trafficAutoReset?: boolean;
  trafficResetDay?: number;
  forwardAccessPauseReason?: ForwardAccessPauseReason;
}) {
  return withUserEntitlementLock(userId, () => withDatabaseTransaction(async () => {
    await updateUserTrafficSettings(userId, data);
    return syncUserManualEntitlementsUnlocked(userId);
  }));
}

async function recoverUserForwardAccessIfEligibleUnlocked(userId: number): Promise<ForwardAccessCheckResult> {
  const user = await getUserById(userId) as any;
  if (!user) {
    return { allowed: false, restored: false, user: null, reason: "not_found", message: "用户不存在" };
  }
  if (user.role === "admin") {
    return { allowed: true, restored: false, user };
  }
  if (user.accountEnabled === false) {
    return {
      allowed: false,
      restored: false,
      user,
      reason: "account_disabled",
      message: "账户已禁用，无法启用规则",
    };
  }

  const pauseReason = normalizeForwardAccessPauseReason(user.forwardAccessPauseReason);
  if (pauseReason === "manual") {
    return {
      allowed: false,
      restored: false,
      user,
      reason: "manual",
      message: "转发权限已由管理员暂停，请联系管理员开启",
    };
  }

  const manual = manualLimitsFromUser(user);
  if (!manual.canAddRules) {
    if (user.canAddRules) {
      await setUserForwardAccess(userId, false, pauseReason ?? "manual");
    }
    return {
      allowed: false,
      restored: false,
      user: await getUserById(userId) ?? user,
      reason: "no_access",
      message: "当前账户没有转发权限，请联系管理员开启",
    };
  }

  if (isExpiredAt(manual.expiresAt)) {
    if (user.canAddRules || pauseReason !== "expired") {
      await setUserForwardAccess(userId, false, "expired");
    }
    return {
      allowed: false,
      restored: false,
      user: await getUserById(userId) ?? user,
      reason: "expired",
      message: "账户已到期，请联系管理员续期后再启用规则",
    };
  }

  if (isTrafficLimitExceeded(user.trafficUsed, manual.trafficLimit)) {
    if (user.canAddRules || pauseReason !== "traffic_limit") {
      await setUserForwardAccess(userId, false, "traffic_limit");
    }
    return {
      allowed: false,
      restored: false,
      user: await getUserById(userId) ?? user,
      reason: "traffic_limit",
      message: "流量配额已用完，请等待下个周期重置或联系管理员调整配额",
    };
  }

  const restored = !user.canAddRules || !!pauseReason;
  await updateUserTrafficSettings(userId, {
    ...manual,
    canAddRules: true,
    forwardAccessPauseReason: null,
  });
  const scheduled = await scheduleUserForwardRulesAfterAccessRecovery(userId);
  const restoredRuleIds = scheduled?.enabledRuleIds ?? [];
  return {
    allowed: true,
    restored: restored || restoredRuleIds.length > 0,
    restoredRuleIds,
    user: await getUserById(userId) ?? user,
  };
}

export async function recoverUserForwardAccessIfEligible(
  userId: number,
  _options?: Record<string, unknown>,
): Promise<ForwardAccessCheckResult> {
  const result = await withUserEntitlementLock(userId, () =>
    withDatabaseTransaction(() => recoverUserForwardAccessIfEligibleUnlocked(userId)),
  );
  if (!isDatabaseTransactionActive() && result.allowed) {
    const recovery = await withUserEntitlementLock(
      userId,
      () => restoreUserForwardRulesAfterAccessRecovery(userId),
    );
    if (recovery.enabledRuleIds.length > 0) {
      return {
        ...result,
        restored: true,
        restoredRuleIds: Array.from(new Set([
          ...(result.restoredRuleIds || []),
          ...recovery.enabledRuleIds,
        ])),
      };
    }
  }
  return result;
}

export async function ensureUserForwardAccessReady(
  userId: number,
  options?: Record<string, unknown>,
): Promise<ForwardAccessCheckResult> {
  return recoverUserForwardAccessIfEligible(userId, options);
}

/**
 * One-time backfill for legacy databases upgraded from JustForward: ensure every
 * non-admin user's `manual*` columns mirror their effective quota columns.
 */
export async function backfillManualEntitlementsFromEffectiveUsers() {
  const marker = "manual-entitlements-backfill-v1";
  if (await getSetting(marker)) return;
  const allUsers = await getAllUsers();
  for (const user of allUsers as any[]) {
    if (user.role === "admin") continue;
    const manualCanAddRules = Boolean(user.manualCanAddRules || user.canAddRules);
    const manualExpiresAt = user.manualExpiresAt
      ? new Date(user.manualExpiresAt)
      : (user.expiresAt ? new Date(user.expiresAt) : null);
    await updateUserTrafficSettings(Number(user.id), {
      manualCanAddRules,
      manualMaxRules: positiveInt(user.manualMaxRules || user.maxRules),
      manualMaxPorts: positiveInt(user.manualMaxPorts || user.maxPorts),
      manualMaxConnections: positiveInt(user.manualMaxConnections || user.maxConnections),
      manualMaxIPs: positiveInt(user.manualMaxIPs || user.maxIPs),
      manualGostRateLimitIn: positiveInt(user.manualGostRateLimitIn || user.gostRateLimitIn),
      manualGostRateLimitOut: positiveInt(user.manualGostRateLimitOut || user.gostRateLimitOut),
      manualTrafficLimit: positiveInt(user.manualTrafficLimit || user.trafficLimit),
      manualExpiresAt,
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
      if (!enabled) {
        await revokeUserAuthSessions(userId, { reason: "account_disabled" });
      }
      await db.update(users).set({
        accountEnabled: enabled,
        updatedAt: now,
      }).where(eq(users.id, userId));
      if (!enabled) {
        await db.update(forwardRules).set({
          isEnabled: false,
          disabledByUser: true,
          updatedAt: now,
        }).where(and(
          eq(forwardRules.userId, userId),
          eq(forwardRules.isEnabled, true),
          eq(forwardRules.pendingDelete, false),
        ));
      }
    });
  } finally {
    invalidateAgentAuthTokenCandidates();
  }
}

/** 手动重置用户流量 */
export async function resetUserTraffic(userId: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(users).set({
    trafficUsed: 0,
    lastTrafficReset: nowDate(),
    updatedAt: nowDate(),
  }).where(eq(users.id, userId));
}

/** Reset once for a concrete traffic-cycle boundary, including across panel instances. */
export async function resetUserTrafficForCycle(userId: number, boundary: Date, resetAt = nowDate()) {
  const boundarySec = Math.floor(boundary.getTime() / 1000);
  const resetSec = Math.floor(resetAt.getTime() / 1000);
  if (!Number.isFinite(boundarySec) || !Number.isFinite(resetSec)) return false;
  const q = quoteDbIdentifier;
  const result = await executeRaw(
    `UPDATE ${q("users")}
     SET ${q("trafficUsed")} = 0,
         ${q("lastTrafficReset")} = ?,
         ${q("lastAutoTrafficReset")} = ?,
         ${q("updatedAt")} = ?
     WHERE ${q("id")} = ?
       AND (${q("lastAutoTrafficReset")} IS NULL OR ${q("lastAutoTrafficReset")} < ?)`,
    [resetSec, resetSec, resetSec, userId, boundarySec],
  );
  return rawAffectedRows(result) > 0;
}

/** Pure-manual traffic reset wrapper kept for callers of resetUserTrafficAndBillingUsage. */
export async function resetUserTrafficAndBillingUsage(userId: number) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    const rows = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
    if (!rows[0]) throw new Error("用户不存在");
    const now = nowDate();
    await db.update(users).set({
      trafficUsed: 0,
      lastTrafficReset: now,
      updatedAt: now,
    }).where(eq(users.id, userId));
  });
}

/** 累加用户已用流量 */
export async function addUserTraffic(userId: number, bytes: number) {
  const db = await getDb();
  if (!db) return undefined;
  const update = db.update(users).set({
    trafficUsed: sql`${users.trafficUsed} + ${bytes}`,
    updatedAt: nowDate(),
  }).where(eq(users.id, userId));
  if (getDatabaseKind() === "mysql") {
    await update;
    return getUserById(userId);
  }
  const rows = await update.returning();
  return rows[0];
}

/** Called with the accounting users locked; returns only live quota fields. */
export async function addUsersTrafficBatch(entries: Iterable<readonly [number, number]>) {
  const deltas = new Map<number, number>();
  for (const [id, bytes] of entries) {
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(bytes) || bytes <= 0) continue;
    deltas.set(id, (deltas.get(id) || 0) + bytes);
  }
  const selection = { id: users.id, trafficLimit: users.trafficLimit, trafficUsed: users.trafficUsed, expiresAt: users.expiresAt };
  type QuotaUser = { id: number; trafficLimit: number; trafficUsed: number; expiresAt: Date | null };
  const result: QuotaUser[] = [];
  const values = [...deltas].sort((left, right) => left[0] - right[0]);
  if (!values.length) return result;
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return result;
    for (let offset = 0; offset < values.length; offset += 64) {
      const batch = values.slice(offset, offset + 64);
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

/** 获取所有需要月度自动重置的用户 */
export async function getUsersForAutoReset(reference = nowDate()) {
  const db = await getDb();
  if (!db) return [];
  const { day } = billingCalendarParts(reference);
  const monthStart = billingMonthStart(reference);
  const monthStartSec = Math.floor(monthStart.getTime() / 1000);
  return db.select().from(users).where(and(
    eq(users.trafficAutoReset, true),
    sql`${users.trafficResetDay} <= ${day}`,
    sql`(${users.lastAutoTrafficReset} IS NULL OR ${users.lastAutoTrafficReset} < ${monthStartSec})`,
  ));
}

/** 获取所有已到期的用户 */
export async function getExpiredUsers() {
  const db = await getDb();
  if (!db) return [];
  const nowSec = Math.floor(Date.now() / 1000);
  return db.select().from(users).where(
    and(
      sql`${users.expiresAt} IS NOT NULL`,
      sql`${users.expiresAt} <= ${nowSec}`,
      eq(users.canAddRules, true),
    ),
  );
}

/** 禁用某用户的所有转发规则（到期/超额时调用） */
export async function disableAllUserRules(userId: number) {
  const db = await getDb();
  if (!db) return 0;
  const activeRows = await db
    .select({ id: forwardRules.id })
    .from(forwardRules)
    .where(and(
      eq(forwardRules.userId, userId),
      eq(forwardRules.isEnabled, true),
      eq(forwardRules.pendingDelete, false),
    ));
  if (activeRows.length === 0) return 0;
  await db.update(forwardRules).set({
    isEnabled: false,
    disabledByUser: true,
    updatedAt: nowDate(),
  }).where(and(
    eq(forwardRules.userId, userId),
    eq(forwardRules.isEnabled, true),
    eq(forwardRules.pendingDelete, false),
  ));
  return activeRows.length;
}

/** 获取用户流量汇总信息（用于仪表盘展示） */
export async function getUserTrafficSummaries() {
  const db = await getDb();
  if (!db) return [];
  return db.select({
    id: users.id,
    username: users.username,
    name: users.name,
    email: users.email,
    displayRemark: users.displayRemark,
    avatar: users.avatar,
    role: users.role,
    accountEnabled: users.accountEnabled,
    trafficLimit: users.trafficLimit,
    trafficUsed: users.trafficUsed,
    canAddRules: users.canAddRules,
    forwardAccessPauseReason: users.forwardAccessPauseReason,
    manualCanAddRules: users.manualCanAddRules,
    manualMaxRules: users.manualMaxRules,
    manualMaxPorts: users.manualMaxPorts,
    manualMaxConnections: users.manualMaxConnections,
    manualMaxIPs: users.manualMaxIPs,
    manualGostRateLimitIn: users.manualGostRateLimitIn,
    manualGostRateLimitOut: users.manualGostRateLimitOut,
    manualTrafficLimit: users.manualTrafficLimit,
    manualExpiresAt: users.manualExpiresAt,
    gostRateLimitIn: users.gostRateLimitIn,
    gostRateLimitOut: users.gostRateLimitOut,
    expiresAt: users.expiresAt,
    trafficAutoReset: users.trafficAutoReset,
    trafficResetDay: users.trafficResetDay,
    maxConnections: users.maxConnections,
    maxIPs: users.maxIPs,
  }).from(users).orderBy(desc(users.trafficUsed));
}
