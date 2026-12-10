import { eq } from "drizzle-orm";
import { users } from "../drizzle/schema";
import { hashPassword } from "./password";
import { connectDatabase, executeRaw, getDb, getDatabaseKind, insertAndGetId, nowDate, queryRaw, rawAffectedRows, refreshDatabasePoolSettings, withDatabaseTransaction } from "./dbRuntime";
import { ensureDatabaseSchema } from "./dbSchema";
import { boolLiteral, castInteger, quoteIdentifier } from "./dbCompat";
import { maintainCurrentPostgresqlDatabase } from "./postgresqlMaintenance";
import { maintainCurrentMysqlDatabase } from "./mysqlMaintenance";
import { randomBuiltinAvatarValue } from "../shared/avatar";
import { backfillManualEntitlementsFromEffectiveUsers, migrateLegacyUserAvatars } from "./repositories/userRepository";
import { ensureTrafficStatBucketsBackfilled, ensureUserTrafficCountersBackfilled } from "./repositories/metricsRepository";
import { getSetting, setSetting } from "./repositories/settingsRepository";
import { purgeSettledPendingForwardRuleDeletes, repairConflictingProtocolPortRules } from "./repositories/forwardRuleRepository";
import { isDevPanelMode, seedDevPanelData } from "./devPanel";
import { repairPortForwardRuleHostReferences } from "./portForwardRuleHosts";
import { backfillTunnelExitGroupReferences } from "./repositories/tunnelRepository";
import { repairForwardGroupRuleIntegrity } from "./forwardGroupRuleIntegrity";
import { databaseHealth, describeDatabaseError } from "./databaseHealthState";
import { withDatabaseMaintenanceBudget } from "./databaseNetworkGuard";

export { getDb, refreshDatabasePoolSettings, withDatabaseTransaction } from "./dbRuntime";
export * from "./repositories/userRepository";
export * from "./repositories/hostRepository";
export * from "./repositories/forwardRuleRepository";
export * from "./repositories/tunnelRepository";
export * from "./repositories/metricsRepository";
export * from "./repositories/probeCounterRepository";
export * from "./repositories/tokenRepository";
export * from "./forwardGroupRuleIntegrity";
export * from "./repositories/dashboardRepository";
export * from "./repositories/forwardTestRepository";
export * from "./repositories/permissionRepository";
export * from "./repositories/settingsRepository";
export * from "./repositories/forwardGroupRepository";

const q = quoteIdentifier;
const nowSec = () => String(Math.floor(Date.now() / 1000));

function summarizeDatabaseStartupError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = String((error as any)?.code || "");
  if (code === "ENOTFOUND" || /getaddrinfo ENOTFOUND/i.test(message)) {
    const host = String((error as any)?.hostname || "").trim() || message.match(/ENOTFOUND\s+([^\s]+)/i)?.[1] || "database host";
    return `cannot resolve database host ${host}; check the address from inside the panel container`;
  }
  return message;
}

async function runOnceMigration<T>(marker: string, fallback: T, work: () => Promise<T>): Promise<T> {
  if (await getSetting(marker)) return fallback;
  const result = await work();
  await setSetting(marker, nowSec());
  return result;
}

async function backfillTunnelProxyProtocolSplit() {
  if (await getSetting("proxy-protocol-split-v1")) return;
  if (!await getDb()) return;
  await executeRaw(`UPDATE ${q("forward_rules")} SET ${q("proxyProtocolExitReceive")} = ${boolLiteral(true)}, ${q("proxyProtocolExitSend")} = ${boolLiteral(true)} WHERE ${q("tunnelId")} IS NOT NULL AND ${q("proxyProtocolSend")} = ${boolLiteral(true)}`);
  await setSetting("proxy-protocol-split-v1", nowSec());
  console.log("[Database] Backfilled split PROXY Protocol settings for tunnel rules");
}

const dropRetiredRuleGroupTablesOnce = () => runOnceMigration("drop-retired-rule-groups-v1", undefined, async () => {
  await executeRaw(`DROP TABLE IF EXISTS ${q("rule_group_members")}`);
  await executeRaw(`DROP TABLE IF EXISTS ${q("rule_groups")}`);
});

const clearLegacyTrafficPaddingOnce = () => runOnceMigration("legacy-traffic-padding-disabled-v1", 0, async () => {
  const result = await executeRaw(
    `UPDATE ${q("tunnels")} SET ${q("trafficPaddingEnabled")} = ${boolLiteral(false)}, ${q("trafficPaddingRatio")} = 0, ${q("trafficPaddingMaxMbps")} = 0
      WHERE ${q("trafficPaddingEnabled")} = ${boolLiteral(true)} OR ${q("trafficPaddingRatio")} <> 0 OR ${q("trafficPaddingMaxMbps")} <> 0`,
  );
  return rawAffectedRows(result);
});

function legacyRateLimitMbpsExpr(column: string) {
  const col = q(column);
  const rounded = castInteger(`ROUND(${col} / 1048576.0)`);
  return `CASE WHEN ${col} >= 10240 THEN CASE WHEN ${rounded} < 1 THEN 1 ELSE ${rounded} END ELSE ${col} END`;
}

const backfillRateLimitsToMbps = () => runOnceMigration("rate-limit-mbps-v1", undefined, async () => {
  await executeRaw(`UPDATE ${q("users")} SET ${q("gostRateLimitIn")} = ${legacyRateLimitMbpsExpr("gostRateLimitIn")}, ${q("gostRateLimitOut")} = ${legacyRateLimitMbpsExpr("gostRateLimitOut")} WHERE ${q("gostRateLimitIn")} >= 10240 OR ${q("gostRateLimitOut")} >= 10240`);
  console.log("[Database] Backfilled tunnel rate limits from legacy byte-rate storage to Mbps values");
});

async function repairFractionalPorts() {
  if (getDatabaseKind() !== "sqlite") return;
  const repaired = await runOnceMigration("repair-fractional-ports-v1", 0, async () => {
    const targets: Array<[string, string[]]> = [
      ["forward_rules", ["sourcePort", "targetPort", "gostRelayPort", "tunnelExitPort", "udpOverTcpPort"]],
      ["tunnels", ["listenPort"]],
    ];
    let count = 0;
    for (const [table, columns] of targets) {
      for (const column of columns) {
        count += rawAffectedRows(await executeRaw(`UPDATE ${q(table)} SET ${q(column)} = CAST(${q(column)} AS INTEGER) WHERE typeof(${q(column)}) = 'real'`));
      }
    }
    return count;
  });
  if (repaired > 0) console.warn(`[Database] Truncated fractional port values to integers rows=${repaired}`);
}

const backfillLinkManagementSortOrder = () => runOnceMigration("link-management-sort-order-v1", undefined, async () => {
  const fillTableOrder = async (table: string, whereSql = "", params: any[] = []) => {
    const rows = await queryRaw<{ id: number }>(`SELECT ${q("id")} FROM ${q(table)}${whereSql} ORDER BY ${q("createdAt")} DESC, ${q("id")} DESC`, params);
    for (const [index, row] of rows.entries()) {
      await executeRaw(`UPDATE ${q(table)} SET ${q("sortOrder")} = ? WHERE ${q("id")} = ?`, [index, Number(row.id)]);
    }
  };
  await fillTableOrder("tunnels");
  await fillTableOrder("forward_groups", ` WHERE ${q("groupMode")} = ?`, ["port"]);
  console.log("[Database] Backfilled link management display order");
});

const backfillForwardRuleSortOrder = () => runOnceMigration("forward-rule-sort-order-v1", undefined, async () => {
  const categorySql = `CASE WHEN g.${q("groupMode")} = 'port' THEN 'local' WHEN r.${q("tunnelId")} IS NOT NULL AND r.${q("tunnelId")} <> 0 THEN 'tunnel' ELSE 'local' END`;
  const rows = await queryRaw<{ id: number; userId: number; category: string }>(
    `SELECT r.${q("id")} AS ${q("id")}, r.${q("userId")} AS ${q("userId")}, ${categorySql} AS ${q("category")}
       FROM ${q("forward_rules")} r LEFT JOIN ${q("forward_groups")} g ON g.${q("id")} = r.${q("forwardGroupId")}
      WHERE r.${q("pendingDelete")} = ${boolLiteral(false)} AND r.${q("forwardGroupRuleId")} IS NULL
        AND r.${q("id")} NOT IN (SELECT ${q("ruleId")} FROM ${q("forward_group_members")} WHERE ${q("ruleId")} IS NOT NULL)
      ORDER BY r.${q("userId")} ASC, ${categorySql} ASC, r.${q("createdAt")} DESC, r.${q("id")} DESC`,
  );
  const counters = new Map<string, number>();
  for (const row of rows) {
    const key = `${Number(row.userId || 0)}:${String(row.category || "local")}`;
    const index = counters.get(key) || 0;
    counters.set(key, index + 1);
    await executeRaw(`UPDATE ${q("forward_rules")} SET ${q("sortOrder")} = ? WHERE ${q("id")} = ?`, [index, Number(row.id)]);
  }
  console.log("[Database] Backfilled forward rule display order");
});

const backfillTunnelExitGroups = () => runOnceMigration("tunnel-exit-group-reference-v1", undefined, async () => {
  const count = await backfillTunnelExitGroupReferences();
  if (count > 0) console.log(`[Database] Backfilled tunnel exit group references count=${count}`);
});
const repairPortForwardRuleHostReferencesOnce = () => runOnceMigration("port-forward-rule-host-reference-repair-v1", [] as any[], repairPortForwardRuleHostReferences);
const migrateLegacyUserAvatarsOnce = () => runOnceMigration("legacy-user-avatar-preset-migration-v1", 0, migrateLegacyUserAvatars);

export const clearLegacyTunnelRuleLatencyHistoryOnce = () => runOnceMigration("tunnel-rule-exit-latency-v1", 0, async () =>
  rawAffectedRows(await executeRaw(`DELETE FROM ${q("tcping_stats")} WHERE ${q("ruleId")} IN (SELECT ${q("id")} FROM ${q("forward_rules")} WHERE ${q("tunnelId")} IS NOT NULL AND ${q("tunnelId")} <> 0)`)),
);

export const initDatabase = () => withDatabaseMaintenanceBudget(() => initializeDatabaseWithBudget());

async function initializeDatabaseWithBudget() {
  const initializationStartedAt = Date.now();
  const runStep = async <T>(name: string, work: () => Promise<T> | T) => {
    const startedAt = Date.now();
    const pendingWarning = setInterval(() => {
      console.warn(`[Database] initialization step pending step=${name} durationMs=${Date.now() - startedAt}; check database load, locks and permissions`);
    }, 30_000);
    pendingWarning.unref();
    try {
      return await work();
    } catch (error) {
      console.error(`[Database] initialization step failed step=${name} code=${describeDatabaseError(error, true)?.code || "INITIALIZATION_FAILED"}`);
      throw error;
    } finally {
      clearInterval(pendingWarning);
      const durationMs = Date.now() - startedAt;
      if (durationMs >= 2_000) console.warn(`[Database] initialization step slow step=${name} durationMs=${durationMs}`);
    }
  };
  const runOptional = (name: string, skipLabel: string, work: () => Promise<unknown>) =>
    runStep(name, () => work().catch((error) => console.warn(`${skipLabel}:`, error instanceof Error ? error.message : String(error))));

  try {
    const db = await runStep("connect", () => connectDatabase());
    const kind = getDatabaseKind();
    if (!db || !kind) {
      databaseHealth.notConfigured();
      console.warn("[Database] Not configured. Open the panel to complete setup.");
      return { configured: false, ready: false, hasAdmin: false } as const;
    }

    await runStep("schema", () => ensureDatabaseSchema());
    const optionalSteps: Array<[string, string, () => Promise<unknown>]> = [
      ["drop-retired-rule-groups", "[Database] Retired rule group table cleanup skipped", dropRetiredRuleGroupTablesOnce],
      ["clear-legacy-traffic-padding", "[Database] Legacy traffic padding cleanup skipped", async () => {
        const count = await clearLegacyTrafficPaddingOnce();
        if (count > 0) console.log(`[Database] Cleared legacy traffic padding settings count=${count}`);
      }],
      ["refresh-pool-settings", "[Database] Automatic pool sizing skipped", refreshDatabasePoolSettings],
      ["clear-legacy-latency", "[Database] Legacy tunnel rule latency cleanup skipped", async () => {
        const count = await clearLegacyTunnelRuleLatencyHistoryOnce();
        if (count > 0) console.log(`[Database] Cleared legacy tunnel rule latency samples count=${count}`);
      }],
      ["repair-rule-hosts", "[Database] Port-forward rule host repair skipped", async () => {
        const repairs = await repairPortForwardRuleHostReferencesOnce();
        if (repairs.length > 0) console.log(`[Database] Repaired stale port-forward rule hosts count=${repairs.length}`);
      }],
      ["repair-port-conflicts", "[Database] Same-port rule conflict repair skipped", async () => {
        const repairs = await repairConflictingProtocolPortRules();
        if (repairs.length > 0) console.warn(`[Database] Disabled conflicting same-port rules count=${repairs.length}`);
      }],
      ["repair-forward-groups", "[Database] Forward-group rule integrity repair skipped", async () => {
        const r = await repairForwardGroupRuleIntegrity();
        if (r.orphanRules + r.legacyRules + r.legacyPointers + r.orphanTemplates > 0) {
          console.warn(`[Database] Repaired historical forward-group rule references orphanRules=${r.orphanRules} legacyRules=${r.legacyRules} legacyPointers=${r.legacyPointers} orphanTemplates=${r.orphanTemplates}`);
        }
      }],
      ["purge-pending-rules", "[Database] Pending forward rule purge skipped", async () => {
        const count = await purgeSettledPendingForwardRuleDeletes();
        if (count > 0) console.log(`[Database] Purged settled pending forward rules count=${count}`);
      }],
      ["backfill-proxy-protocol", "[Database] PROXY Protocol split backfill skipped", backfillTunnelProxyProtocolSplit],
      ["backfill-rate-limits", "[Database] Rate limit unit backfill skipped", backfillRateLimitsToMbps],
      ["backfill-link-order", "[Database] Link management sort order backfill skipped", backfillLinkManagementSortOrder],
      ["repair-fractional-ports", "[Database] Fractional port repair skipped", repairFractionalPorts],
      ["backfill-rule-order", "[Database] Forward rule sort order backfill skipped", backfillForwardRuleSortOrder],
      ["backfill-tunnel-exit-groups", "[Database] Tunnel exit group reference backfill skipped", backfillTunnelExitGroups],
      ["backfill-traffic-buckets", "[TrafficSummary] Startup bucket backfill skipped", ensureTrafficStatBucketsBackfilled],
      ["backfill-traffic-counters", "[TrafficCounter] Startup cumulative counter backfill skipped", ensureUserTrafficCountersBackfilled],
      ["backfill-manual-entitlements", "[Database] Manual entitlement backfill skipped", backfillManualEntitlementsFromEffectiveUsers],
      ["seed-dev-panel", "[DevPanel] Seed data skipped", seedDevPanelData],
      ["postgres-health-check", "[PostgreSQL] Startup health check skipped", maintainCurrentPostgresqlDatabase],
      ["mysql-health-check", "[MySQL] Startup health check skipped", maintainCurrentMysqlDatabase],
    ];
    for (const [name, label, work] of optionalSteps) await runOptional(name, label, work);

    const migratedAvatars = await runStep("migrate-avatars", migrateLegacyUserAvatarsOnce);
    if (migratedAvatars > 0) console.log(`[Database] Migrated legacy preset avatars count=${migratedAvatars}`);
    const seededDefaultAdmin = await runStep("seed-default-admin", ensureDefaultAdminUser);
    if (seededDefaultAdmin) console.log(`[Database] Seeded default administrator account (${DEFAULT_ADMIN_USERNAME}); password change required on first login`);
    const hasAdmin = await runStep("check-admin", hasAdminUser);
    console.log(`[Database] Initialization complete (${kind}, ${hasAdmin ? "admin exists" : "no admin yet"}) durationMs=${Date.now() - initializationStartedAt}`);
    databaseHealth.healthy();
    return { configured: true, ready: true, hasAdmin, kind } as const;
  } catch (error) {
    databaseHealth.unavailable(error, true);
    const message = summarizeDatabaseStartupError(error);
    console.error(`[Database] Initialization failed after ${Date.now() - initializationStartedAt}ms: ${message}`);
    return { configured: true, ready: false, hasAdmin: false, error: message } as const;
  }
}

export const DEFAULT_ADMIN_USERNAME = "JustForward";
export const DEFAULT_ADMIN_PASSWORD = "JustForward";

export async function hasAdminUser() {
  const db = await getDb();
  if (!db) return false;
  return (await db.select({ id: users.id }).from(users).where(eq(users.role, "admin")).limit(1)).length > 0;
}

async function lockDefaultAdminInit() {
  const kind = getDatabaseKind();
  if (!kind || kind === "sqlite") return;
  const table = q("system_settings"), key = q("key"), value = q("value"), updatedAt = q("updatedAt");
  const sql = kind === "postgresql"
    ? `INSERT INTO ${table} (${key}, ${value}, ${updatedAt}) VALUES (?, ?, ?) ON CONFLICT (${key}) DO NOTHING`
    : `INSERT IGNORE INTO ${table} (${key}, ${value}, ${updatedAt}) VALUES (?, ?, ?)`;
  await executeRaw(sql, ["setupAdminInitLock", "1", Math.floor(Date.now() / 1000)]);
  await queryRaw(`SELECT ${key} FROM ${table} WHERE ${key} = ? FOR UPDATE`, ["setupAdminInitLock"]);
}

export async function ensureDefaultAdminUser(): Promise<boolean> {
  if (isDevPanelMode() || !await getDb()) return false;
  return withDatabaseTransaction(async () => {
    await lockDefaultAdminInit();
    if (await hasAdminUser()) return false;
    await insertAndGetId("users", {
      username: DEFAULT_ADMIN_USERNAME,
      password: hashPassword(DEFAULT_ADMIN_PASSWORD),
      name: DEFAULT_ADMIN_USERNAME,
      email: null,
      avatar: randomBuiltinAvatarValue(),
      role: "admin",
      accountEnabled: true,
      mustChangePassword: true,
      canAddRules: true,
      manualCanAddRules: true,
      createdAt: nowDate(),
      updatedAt: nowDate(),
      lastSignedIn: nowDate(),
    });
    return true;
  });
}
