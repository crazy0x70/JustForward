import * as db from "./db";
import { LATENCY_HISTORY_HOURS } from "../shared/latencyHistory";
import { reconcileRuleLimits } from "./ruleLimits";
import { refreshUserRuleAgents } from "./userAgentRefresh";
import { appendPanelLog } from "./_core/panelLogger";
import { parseSelfTestMeta } from "./agentRouteUtils";
import { recordTunnelHopTestResult } from "./tunnelHopTestState";
import { recoverManualTunnelProbeBatches, settleManualTunnelProbeBatch } from "./tunnelManualProbe";
import { recoverRuleTunnelProbeBatches, settleRuleTunnelProbeBatch } from "./ruleTunnelManualProbe";
import { recoverForwardChainProbeBatches, settleForwardChainProbeBatch } from "./forwardChainManualProbe";
import { clearRuleLatencyQueryCaches } from "./ruleLatencyQueryCache";
import { structuredLinkTestMessage, tunnelHopLatencyMode, tunnelHopModeText } from "./linkTestMessages";
import { cleanOldAddressGeoCache } from "./hostGeo";
import { cleanOperationsHistory } from "./repositories/operationsRepository";
import { cleanOldAuthSessions } from "./repositories/sessionRepository";
import { runHistoryMaintenance } from "./historyMaintenance";
import { createNonOverlappingScheduledTask as createScheduledTask } from "./scheduledTask";
import { databaseHealth } from "./databaseHealthState";
import { SELF_TEST_TIMEOUT_SECONDS, selfTestTimeoutSeconds, selfTestSweepActivity, startSelfTestSweepTimer } from "./selfTestTiming";
import { billingMonthlyBoundary, billingStartOfCalendarDay } from "@shared/billingTime";

type TimedOutForwardTest = {
  id: number;
  ruleId: number;
  hostId: number;
  message: string | null;
  requestMessage?: string | null;
  batchId?: string | null;
  timeoutSeconds?: number;
};

const BATCH_SETTLERS: ReadonlyArray<readonly [string, (batchId: string) => Promise<unknown>]> = [
  ["rt-", settleRuleTunnelProbeBatch],
  ["tp-", settleManualTunnelProbeBatch],
  ["fc-", settleForwardChainProbeBatch],
];

const recoverAllProbeBatches = async () => {
  await recoverManualTunnelProbeBatches();
  await recoverRuleTunnelProbeBatches();
  await recoverForwardChainProbeBatches();
};

const timeoutSecondsForForwardTest = (test: TimedOutForwardTest) => selfTestTimeoutSeconds(parseSelfTestMeta(test.requestMessage ?? test.message));

async function runMonthlyTrafficReset() {
  try {
    const now = new Date();
    const usersToReset = await db.getUsersForAutoReset(now);
    for (const user of usersToReset) {
      const resetDay = Math.min(28, Math.max(1, Math.floor(Number(user.trafficResetDay) || 1)));
      if (!await db.resetUserTrafficForCycle(user.id, billingMonthlyBoundary(now, resetDay), now)) continue;
      if ((await db.recoverUserForwardAccessIfEligible(user.id)).restored) {
        await refreshUserRuleAgents(user.id, "traffic-reset-forward-restored");
      }
      console.log(`[Scheduler] Auto-reset traffic for user ${user.id} (${user.username})`);
    }
    if (usersToReset.length > 0) console.log(`[Scheduler] Monthly traffic reset: ${usersToReset.length} user(s) reset`);
  } catch (error) {
    console.error("[Scheduler] Monthly traffic reset error:", error);
  }
}

async function runExpirationCheck() {
  try {
    const expiredUsers = await db.getExpiredUsers();
    for (const user of expiredUsers) {
      await db.setUserForwardAccess(user.id, false, "expired");
      await refreshUserRuleAgents(user.id, "user-expired");
      console.log(`[Scheduler] User ${user.id} (${user.username}) expired, disabled all rules`);
    }
    if (expiredUsers.length > 0) console.log(`[Scheduler] Expiration check: ${expiredUsers.length} user(s) expired`);
  } catch (error) {
    console.error("[Scheduler] Expiration check error:", error);
  }
}

async function settleTimedOutTunnelTests(timedOutTests: TimedOutForwardTest[], defaultTimeoutSeconds: number) {
  const settledTunnelIds = new Set<number>();
  const settledBatchIds = new Set<string>();

  const commitTunnelTimeout = async (tunnelId: number, success: boolean, latencyMs: number | null, message: string, level: "info" | "warn", logLine: string) => {
    if (!Number.isFinite(tunnelId) || tunnelId <= 0 || settledTunnelIds.has(tunnelId)) return;
    settledTunnelIds.add(tunnelId);
    if (success) await db.updateTunnelRunningStatus(tunnelId, true);
    await db.updateTunnelTestResult(tunnelId, { status: success ? "success" : "failed", latencyMs: success ? latencyMs : null, message });
    await db.insertTunnelLatencyStat({ tunnelId, latencyMs: success ? latencyMs : null, isTimeout: !success }, { message });
    appendPanelLog(level, logLine);
  };

  for (const test of timedOutTests) {
    const timeoutSeconds = Number(test.timeoutSeconds) > 0 ? Number(test.timeoutSeconds) : defaultTimeoutSeconds;
    const meta = parseSelfTestMeta(test.requestMessage ?? test.message);
    if (!meta) continue;
    if (test.batchId) {
      if (settledBatchIds.has(test.batchId)) continue;
      const batchEntry = BATCH_SETTLERS.find(([prefix]) => test.batchId!.startsWith(prefix));
      if (batchEntry) { settledBatchIds.add(test.batchId); await batchEntry[1](test.batchId); continue; }
    }
    if (meta.kind === "tunnel") {
      await commitTunnelTimeout(
        meta.tunnelId, false, null,
        `隧道链路自测超时：Agent 未在 ${timeoutSeconds} 秒内上报结果`,
        "warn", `[TunnelTest] tunnel=${meta.tunnelId} timeout after ${timeoutSeconds}s test=${test.id} host=${test.hostId}`,
      );
      continue;
    }
    if (meta.kind === "tunnel-hop") {
      const m = meta as any;
      const hopLabel = String(m.hopLabel || "hop");
      const latencyMode = tunnelHopLatencyMode(m);
      const modeText = tunnelHopModeText(latencyMode);
      const aggregate = recordTunnelHopTestResult(Number(test.id), {
        success: false,
        latencyMs: null,
        message: `${modeText.label}超时：${hopLabel} 未在 ${timeoutSeconds} 秒内上报结果`,
        hopLabel,
        routeLabel: typeof m.routeLabel === "string" ? m.routeLabel : null,
        groupKey: typeof m.groupKey === "string" ? m.groupKey : null,
        groupLabel: typeof m.groupLabel === "string" ? m.groupLabel : null,
      }, { latencyMode, successPrefix: modeText.successPrefix, failurePrefix: modeText.failurePrefix, totalLabel: modeText.totalLabel });
      if (aggregate) {
        const tunnelId = Number(aggregate.tunnelId);
        const aggregateMessage = structuredLinkTestMessage({
          kind: modeText.kind, tunnelId, message: aggregate.message, details: aggregate.details, totalLatencyMs: aggregate.latencyMs,
        });
        await commitTunnelTimeout(
          tunnelId, aggregate.success, aggregate.latencyMs, aggregateMessage,
          aggregate.success ? "info" : "warn",
          `[TunnelTest] tunnel=${tunnelId} timeout aggregation success=${aggregate.success} test=${test.id} aggregate=true`,
        );
      } else {
        appendPanelLog("warn", `[TunnelTest] tunnel=${meta.tunnelId} branch timeout test=${test.id} host=${test.hostId} hop=${hopLabel}`);
      }
    }
  }
}

async function runSelfTestTimeoutSweep() {
  if (!selfTestSweepActivity.shouldSweep()) return;
  try {
    const timedOutTests = await db.timeoutStaleForwardTests(SELF_TEST_TIMEOUT_SECONDS, timeoutSecondsForForwardTest);
    if (timedOutTests.length > 0) {
      await settleTimedOutTunnelTests(timedOutTests, SELF_TEST_TIMEOUT_SECONDS);
      for (const test of timedOutTests) {
        const meta = parseSelfTestMeta(test.requestMessage ?? test.message);
        if (test.batchId && BATCH_SETTLERS.some(([prefix]) => test.batchId!.startsWith(prefix))) continue;
        if (meta?.kind === "tunnel" || meta?.kind === "tunnel-hop") continue;
        if (!meta || meta.kind === "forward-via-tunnel") {
          await db.insertTcpingStat({ ruleId: Number(test.ruleId), hostId: Number(test.hostId), latencyMs: null, isTimeout: true });
          clearRuleLatencyQueryCaches();
        }
        const targetPart = meta && "tunnelId" in meta && typeof meta.tunnelId === "number" ? ` tunnel=${meta.tunnelId}` : "";
        const timeoutSeconds = Number(test.timeoutSeconds) > 0 ? Number(test.timeoutSeconds) : SELF_TEST_TIMEOUT_SECONDS;
        appendPanelLog("warn", `[SelfTest] rule=${test.ruleId}${targetPart} host=${test.hostId} timeout after ${timeoutSeconds}s test=${test.id}`);
      }
      console.log(`[Scheduler] Self-test timeout sweep: ${timedOutTests.length} test(s) marked as timeout`);
    }
    await recoverAllProbeBatches();
  } catch (error) {
    console.error("[Scheduler] Self-test timeout sweep error:", error);
  }
}

async function recoverPendingSelfTestSweep() {
  try {
    await recoverAllProbeBatches();
    if (await db.hasActiveForwardTests()) selfTestSweepActivity.markActive();
  } catch (error) {
    console.error("[Scheduler] Self-test recovery check error:", error);
    selfTestSweepActivity.markActive();
  }
}

async function runTcpingCleanup() {
  await runHistoryMaintenance([
    ["host-metrics", () => db.cleanOldHostMetrics(72)],
    ["traffic-stats", () => db.cleanOldTrafficStats(72)],
    ["traffic-buckets", () => db.cleanOldTrafficStatBuckets(72)],
    ["tcping", () => db.cleanOldTcpingStats(LATENCY_HISTORY_HOURS)],
    ["tunnel-latency", () => db.cleanOldTunnelLatencyStats(LATENCY_HISTORY_HOURS)],
    ["forward-tests", () => db.cleanOldForwardTests(72)],
    ["forward-group-events", () => db.cleanOldForwardGroupEvents(72)],
    ["address-geo", cleanOldAddressGeoCache],
    ["operations", cleanOperationsHistory],
    ["auth-sessions", () => cleanOldAuthSessions()],
    ["reminder-markers", () => db.cleanOldReminderMarkers()],
  ], { shouldContinue: () => databaseHealth.snapshot().state !== "unavailable" });
}

export function startScheduler() {
  const schedule = (name: string, task: () => Promise<unknown>, options: Parameters<typeof createScheduledTask>[2] = {}) =>
    createScheduledTask(name, async () => { await task(); }, { ...options, shouldRun: () => databaseHealth.snapshot().state !== "unavailable" });

  const monthlyTrafficReset = schedule("monthly traffic reset", runMonthlyTrafficReset);
  const expirationCheck = schedule("account expiration", runExpirationCheck);
  const selfTestTimeoutSweep = schedule("self-test timeout sweep", runSelfTestTimeoutSweep);
  const historyCleanup = schedule("history cleanup", runTcpingCleanup, { slowTaskMs: 15_000 });
  const ruleLimitSweep = schedule("rule quota and expiration", reconcileRuleLimits);
  const databasePoolSizing = schedule("database pool sizing", () => db.refreshDatabasePoolSettings());

  const repeatAfter = (task: () => Promise<boolean>, intervalMs: number, delayMs: number) => {
    setTimeout(() => {
      void task();
      setInterval(() => { void task(); }, intervalMs).unref?.();
    }, delayMs).unref?.();
  };

  const runAtBillingMidnight = (task: () => Promise<boolean>) => {
    const scheduleNext = () => {
      const now = Date.now();
      const nextMidnight = billingStartOfCalendarDay(now).getTime() + 24 * 60 * 60 * 1000 + 1_000;
      setTimeout(async () => { await task(); scheduleNext(); }, Math.max(1_000, nextMidnight - now)).unref?.();
    };
    scheduleNext();
  };

  repeatAfter(ruleLimitSweep, 30_000, 7_000);
  startSelfTestSweepTimer(async () => { await selfTestTimeoutSweep(); });
  void recoverPendingSelfTestSweep();
  repeatAfter(expirationCheck, 60 * 60 * 1000, 16_000);
  repeatAfter(monthlyTrafficReset, 60 * 60 * 1000, 20_000);
  runAtBillingMidnight(monthlyTrafficReset);
  repeatAfter(databasePoolSizing, 5 * 60 * 1000, 25_000);
  repeatAfter(historyCleanup, 5 * 60_000, 2 * 60_000);
  console.log("[Scheduler] Scheduled tasks started with overlap guards and staggered startup");
}
