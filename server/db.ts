/**
 * Database entrypoint.
 *
 * JustForward uses the configured SQLite, MySQL, or PostgreSQL database as the
 * source of truth and reuses existing users during normal startup.
 */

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

// ==================== Initialization ====================

function summarizeDatabaseStartupError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = String((error as any)?.code || "");
  const hostname = String((error as any)?.hostname || "").trim();
  if (code === "ENOTFOUND" || /getaddrinfo ENOTFOUND/i.test(message)) {
    const hostMatch = message.match(/ENOTFOUND\s+([^\s]+)/i);
    const host = hostname || hostMatch?.[1] || "database host";
    return `cannot resolve database host ${host}; check the address from inside the panel container`;
  }
  return message;
}

async function backfillTunnelProxyProtocolSplit() {
  const marker = "proxy-protocol-split-v1";
  if (await getSetting(marker)) return;
  const db = await getDb();
  if (!db) return;
  const q = quoteIdentifier;
  await executeRaw(
    `UPDATE ${q("forward_rules")}
       SET ${q("proxyProtocolExitReceive")} = ${boolLiteral(true)},
           ${q("proxyProtocolExitSend")} = ${boolLiteral(true)}
     WHERE ${q("tunnelId")} IS NOT NULL
       AND ${q("proxyProtocolSend")} = ${boolLiteral(true)}`,
  );
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  console.log("[Database] Backfilled split PROXY Protocol settings for tunnel rules");
}

async function dropRetiredRuleGroupTablesOnce() {
  const marker = "drop-retired-rule-groups-v1";
  if (await getSetting(marker)) return;
  const q = quoteIdentifier;
  await executeRaw(`DROP TABLE IF EXISTS ${q("rule_group_members")}`);
  await executeRaw(`DROP TABLE IF EXISTS ${q("rule_groups")}`);
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
}

async function clearLegacyTrafficPaddingOnce() {
  const marker = "legacy-traffic-padding-disabled-v1";
  if (await getSetting(marker)) return 0;
  const q = quoteIdentifier;
  const result = await executeRaw(
    `UPDATE ${q("tunnels")}
        SET ${q("trafficPaddingEnabled")} = ${boolLiteral(false)},
            ${q("trafficPaddingRatio")} = 0,
            ${q("trafficPaddingMaxMbps")} = 0
      WHERE ${q("trafficPaddingEnabled")} = ${boolLiteral(true)}
         OR ${q("trafficPaddingRatio")} <> 0
         OR ${q("trafficPaddingMaxMbps")} <> 0`,
  );
  const cleared = rawAffectedRows(result);
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  return cleared;
}

function legacyRateLimitMbpsExpr(column: string) {
  const q = quoteIdentifier;
  const col = q(column);
  const rounded = castInteger(`ROUND(${col} / 1048576.0)`);
  return `CASE WHEN ${col} >= 10240 THEN CASE WHEN ${rounded} < 1 THEN 1 ELSE ${rounded} END ELSE ${col} END`;
}

async function backfillRateLimitsToMbps() {
  const marker = "rate-limit-mbps-v1";
  if (await getSetting(marker)) return;
  const q = quoteIdentifier;
  await executeRaw(
    `UPDATE ${q("users")}
        SET ${q("gostRateLimitIn")} = ${legacyRateLimitMbpsExpr("gostRateLimitIn")},
            ${q("gostRateLimitOut")} = ${legacyRateLimitMbpsExpr("gostRateLimitOut")}
      WHERE ${q("gostRateLimitIn")} >= 10240 OR ${q("gostRateLimitOut")} >= 10240`,
  );
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  console.log("[Database] Backfilled tunnel rate limits from legacy byte-rate storage to Mbps values");
}

async function repairFractionalPorts() {
  if (getDatabaseKind() !== "sqlite") return;
  const marker = "repair-fractional-ports-v1";
  if (await getSetting(marker)) return;
  const q = quoteIdentifier;
  const targets: Array<[string, string[]]> = [
    ["forward_rules", ["sourcePort", "targetPort", "gostRelayPort", "tunnelExitPort", "udpOverTcpPort"]],
    ["tunnels", ["listenPort"]],
  ];
  let repaired = 0;
  for (const [table, columns] of targets) {
    for (const column of columns) {
      const result = await executeRaw(
        `UPDATE ${q(table)} SET ${q(column)} = CAST(${q(column)} AS INTEGER) WHERE typeof(${q(column)}) = 'real'`,
      );
      repaired += rawAffectedRows(result);
    }
  }
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  if (repaired > 0) console.warn(`[Database] Truncated fractional port values to integers rows=${repaired}`);
}

async function backfillLinkManagementSortOrder() {
  const marker = "link-management-sort-order-v1";
  if (await getSetting(marker)) return;
  const q = quoteIdentifier;
  const fillTableOrder = async (table: string, whereSql = "", params: any[] = []) => {
    const rows = await queryRaw<{ id: number }>(
      `SELECT ${q("id")} FROM ${q(table)}${whereSql} ORDER BY ${q("createdAt")} DESC, ${q("id")} DESC`,
      params,
    );
    for (const [index, row] of rows.entries()) {
      await executeRaw(`UPDATE ${q(table)} SET ${q("sortOrder")} = ? WHERE ${q("id")} = ?`, [index, Number(row.id)]);
    }
  };
  await fillTableOrder("tunnels");
  await fillTableOrder("forward_groups", ` WHERE ${q("groupMode")} = ?`, ["port"]);
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  console.log("[Database] Backfilled link management display order");
}

async function backfillForwardRuleSortOrder() {
  const marker = "forward-rule-sort-order-v1";
  if (await getSetting(marker)) return;
  const q = quoteIdentifier;
  const categorySql = `CASE
    WHEN g.${q("groupMode")} = 'port' THEN 'local'
    WHEN r.${q("tunnelId")} IS NOT NULL AND r.${q("tunnelId")} <> 0 THEN 'tunnel'
    ELSE 'local'
  END`;
  const rows = await queryRaw<{ id: number; userId: number; category: string }>(
    `SELECT
        r.${q("id")} AS ${q("id")},
        r.${q("userId")} AS ${q("userId")},
        ${categorySql} AS ${q("category")}
       FROM ${q("forward_rules")} r
       LEFT JOIN ${q("forward_groups")} g ON g.${q("id")} = r.${q("forwardGroupId")}
      WHERE r.${q("pendingDelete")} = ${boolLiteral(false)}
        AND r.${q("forwardGroupRuleId")} IS NULL
        AND r.${q("id")} NOT IN (
          SELECT ${q("ruleId")} FROM ${q("forward_group_members")} WHERE ${q("ruleId")} IS NOT NULL
        )
      ORDER BY r.${q("userId")} ASC, ${categorySql} ASC, r.${q("createdAt")} DESC, r.${q("id")} DESC`,
  );
  const counters = new Map<string, number>();
  for (const row of rows) {
    const key = `${Number(row.userId || 0)}:${String(row.category || "local")}`;
    const index = counters.get(key) || 0;
    counters.set(key, index + 1);
    await executeRaw(`UPDATE ${q("forward_rules")} SET ${q("sortOrder")} = ? WHERE ${q("id")} = ?`, [index, Number(row.id)]);
  }
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  console.log("[Database] Backfilled forward rule display order");
}

async function backfillTunnelExitGroups() {
  const marker = "tunnel-exit-group-reference-v1";
  if (await getSetting(marker)) return;
  const count = await backfillTunnelExitGroupReferences();
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  if (count > 0) console.log(`[Database] Backfilled tunnel exit group references count=${count}`);
}

async function repairPortForwardRuleHostReferencesOnce() {
  const marker = "port-forward-rule-host-reference-repair-v1";
  if (await getSetting(marker)) return [];
  const repairs = await repairPortForwardRuleHostReferences();
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  return repairs;
}

async function migrateLegacyUserAvatarsOnce() {
  const marker = "legacy-user-avatar-preset-migration-v1";
  if (await getSetting(marker)) return 0;
  const migrated = await migrateLegacyUserAvatars();
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  return migrated;
}

export async function clearLegacyTunnelRuleLatencyHistoryOnce() {
  const marker = "tunnel-rule-exit-latency-v1";
  if (await getSetting(marker)) return 0;
  const q = quoteIdentifier;
  const result = await executeRaw(
    `DELETE FROM ${q("tcping_stats")}
      WHERE ${q("ruleId")} IN (
        SELECT ${q("id")}
          FROM ${q("forward_rules")}
         WHERE ${q("tunnelId")} IS NOT NULL
           AND ${q("tunnelId")} <> 0
      )`,
  );
  const deleted = rawAffectedRows(result);
  await setSetting(marker, String(Math.floor(Date.now() / 1000)));
  return deleted;
}

export async function initDatabase() {
  return withDatabaseMaintenanceBudget(() => initializeDatabaseWithBudget());
}

async function initializeDatabaseWithBudget() {
  const initializationStartedAt = Date.now();
  const runInitializationStep = async <T>(name: string, work: () => Promise<T> | T) => {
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
      if (durationMs >= 2_000) {
        console.warn(`[Database] initialization step slow step=${name} durationMs=${durationMs}`);
      }
    }
  };
  try {
    const db = await runInitializationStep("connect", () => connectDatabase());
    const kind = getDatabaseKind();
    if (!db || !kind) {
      databaseHealth.notConfigured();
      console.warn("[Database] Not configured. Open the panel to complete setup.");
      return { configured: false, ready: false, hasAdmin: false } as const;
    }

    await runInitializationStep("schema", () => ensureDatabaseSchema());
    await runInitializationStep("drop-retired-rule-groups", () => dropRetiredRuleGroupTablesOnce().catch((error) => {
      console.warn("[Database] Retired rule group table cleanup skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("clear-legacy-traffic-padding", () => clearLegacyTrafficPaddingOnce().then((count) => {
      if (count > 0) console.log(`[Database] Cleared legacy traffic padding settings count=${count}`);
    }).catch((error) => {
      console.warn("[Database] Legacy traffic padding cleanup skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("refresh-pool-settings", () => refreshDatabasePoolSettings().catch((error) => {
      console.warn("[Database] Automatic pool sizing skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("clear-legacy-latency", () => clearLegacyTunnelRuleLatencyHistoryOnce().then((count) => {
      if (count > 0) console.log(`[Database] Cleared legacy tunnel rule latency samples count=${count}`);
    }).catch((error) => {
      console.warn("[Database] Legacy tunnel rule latency cleanup skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("repair-rule-hosts", () => repairPortForwardRuleHostReferencesOnce().then((repairs) => {
      if (repairs.length > 0) console.log(`[Database] Repaired stale port-forward rule hosts count=${repairs.length}`);
    }).catch((error) => {
      console.warn("[Database] Port-forward rule host repair skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("repair-port-conflicts", () => repairConflictingProtocolPortRules().then((repairs) => {
      if (repairs.length > 0) console.warn(`[Database] Disabled conflicting same-port rules count=${repairs.length}`);
    }).catch((error) => {
      console.warn("[Database] Same-port rule conflict repair skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("repair-forward-groups", () => repairForwardGroupRuleIntegrity().then((repair) => {
      const total = repair.orphanRules + repair.legacyRules + repair.legacyPointers + repair.orphanTemplates;
      if (total > 0) {
        console.warn(
          `[Database] Repaired historical forward-group rule references orphanRules=${repair.orphanRules}`
          + ` legacyRules=${repair.legacyRules} legacyPointers=${repair.legacyPointers}`
          + ` orphanTemplates=${repair.orphanTemplates}`,
        );
      }
    }).catch((error) => {
      console.warn("[Database] Forward-group rule integrity repair skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("purge-pending-rules", () => purgeSettledPendingForwardRuleDeletes().then((count) => {
      if (count > 0) console.log(`[Database] Purged settled pending forward rules count=${count}`);
    }).catch((error) => {
      console.warn("[Database] Pending forward rule purge skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("backfill-proxy-protocol", () => backfillTunnelProxyProtocolSplit().catch((error) => {
      console.warn("[Database] PROXY Protocol split backfill skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("backfill-rate-limits", () => backfillRateLimitsToMbps().catch((error) => {
      console.warn("[Database] Rate limit unit backfill skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("backfill-link-order", () => backfillLinkManagementSortOrder().catch((error) => {
      console.warn("[Database] Link management sort order backfill skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("repair-fractional-ports", () => repairFractionalPorts().catch((error) => {
      console.warn("[Database] Fractional port repair skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("backfill-rule-order", () => backfillForwardRuleSortOrder().catch((error) => {
      console.warn("[Database] Forward rule sort order backfill skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("backfill-tunnel-exit-groups", () => backfillTunnelExitGroups().catch((error) => {
      console.warn("[Database] Tunnel exit group reference backfill skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("backfill-traffic-buckets", () => ensureTrafficStatBucketsBackfilled().catch((error) => {
      console.warn("[TrafficSummary] Startup bucket backfill skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("backfill-traffic-counters", () => ensureUserTrafficCountersBackfilled().catch((error) => {
      console.warn("[TrafficCounter] Startup cumulative counter backfill skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("backfill-manual-entitlements", () => backfillManualEntitlementsFromEffectiveUsers().catch((error) => {
      console.warn("[Database] Manual entitlement backfill skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("seed-dev-panel", () => seedDevPanelData().catch((error) => {
      console.warn("[DevPanel] Seed data skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("postgres-health-check", () => maintainCurrentPostgresqlDatabase().catch((error) => {
      console.warn("[PostgreSQL] Startup health check skipped:", error instanceof Error ? error.message : String(error));
    }));
    await runInitializationStep("mysql-health-check", () => maintainCurrentMysqlDatabase().catch((error) => {
      console.warn("[MySQL] Startup health check skipped:", error instanceof Error ? error.message : String(error));
    }));
    const migratedAvatars = await runInitializationStep("migrate-avatars", () => migrateLegacyUserAvatarsOnce());
    if (migratedAvatars > 0) {
      console.log(`[Database] Migrated legacy preset avatars count=${migratedAvatars}`);
    }
    const seededDefaultAdmin = await runInitializationStep("seed-default-admin", () => ensureDefaultAdminUser());
    if (seededDefaultAdmin) {
      console.log(`[Database] Seeded default administrator account (${DEFAULT_ADMIN_USERNAME}); password change required on first login`);
    }
    const hasAdmin = await runInitializationStep("check-admin", () => hasAdminUser());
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

export async function ensureConfiguredDatabase() {
  const db = await getDb();
  if (!db || !getDatabaseKind()) return false;
  await ensureDatabaseSchema();
  return true;
}

export const DEFAULT_ADMIN_USERNAME = "JustForward";
export const DEFAULT_ADMIN_PASSWORD = "JustForward";

export async function hasAdminUser() {
  const db = await getDb();
  if (!db) return false;
  const rows = await db.select({ id: users.id }).from(users).where(eq(users.role, "admin")).limit(1);
  return rows.length > 0;
}

async function lockDefaultAdminInit() {
  const kind = getDatabaseKind();
  if (!kind || kind === "sqlite") return;
  const table = quoteIdentifier("system_settings");
  const key = quoteIdentifier("key");
  const value = quoteIdentifier("value");
  const updatedAt = quoteIdentifier("updatedAt");
  const now = Math.floor(Date.now() / 1000);
  if (kind === "postgresql") {
    await executeRaw(
      `INSERT INTO ${table} (${key}, ${value}, ${updatedAt}) VALUES (?, ?, ?) ON CONFLICT (${key}) DO NOTHING`,
      ["setupAdminInitLock", "1", now],
    );
  } else {
    await executeRaw(
      `INSERT IGNORE INTO ${table} (${key}, ${value}, ${updatedAt}) VALUES (?, ?, ?)`,
      ["setupAdminInitLock", "1", now],
    );
  }
  await queryRaw(`SELECT ${key} FROM ${table} WHERE ${key} = ? FOR UPDATE`, ["setupAdminInitLock"]);
}

export async function ensureDefaultAdminUser(): Promise<boolean> {
  if (isDevPanelMode()) return false;
  const db = await getDb();
  if (!db) return false;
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
