import * as db from "./db";
import { LATENCY_HISTORY_HOURS } from "../shared/latencyHistory";
import { pushAgentRefresh } from "./agentEvents";
import { invalidateAgentDesiredStateCache } from "./agentHeartbeatRoute";
import { clearTunnelRuntimeStatus } from "./tunnelRuntimeStatus";
import { reconcileRuleLimits } from "./ruleLimits";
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
import { runHistoryMaintenance } from "./historyMaintenance";
import { createNonOverlappingScheduledTask as createScheduledTask } from "./scheduledTask";
import { databaseHealth } from "./databaseHealthState";
import {
  SELF_TEST_TIMEOUT_SECONDS,
  selfTestTimeoutSeconds,
  selfTestSweepActivity,
  startSelfTestSweepTimer,
} from "./selfTestTiming";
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

function timeoutSecondsForForwardTest(test: TimedOutForwardTest) {
  return selfTestTimeoutSeconds(parseSelfTestMeta(test.requestMessage ?? test.message));
}

async function refreshUserRuleAgents(userId: number, reason: string) {
  const rules = await db.getForwardRulesForUserSync(userId);
  const hostIds = new Set<number>();
  const tunnelIds = new Set<number>();
  for (const rule of rules as any[]) {
    if (rule.hostId) hostIds.add(Number(rule.hostId));
    if (rule.tunnelId) tunnelIds.add(Number(rule.tunnelId));
  }
  for (const tunnelId of tunnelIds) {
    const tunnel = await db.getTunnelById(tunnelId);
    if (!tunnel) continue;
    await db.updateTunnel(tunnelId, { isRunning: false } as any);
    clearTunnelRuntimeStatus(tunnelId);
    const entryHostId = Number(tunnel.entryHostId);
    const exitHostId = Number(tunnel.exitHostId);
    if (Number.isFinite(entryHostId) && entryHostId > 0) hostIds.add(entryHostId);
    if (Number.isFinite(exitHostId) && exitHostId > 0) hostIds.add(exitHostId);
    const entryGroupId = Number((tunnel as any).entryGroupId || 0);
    if (entryGroupId > 0) {
      const group = await db.getForwardGroupById(entryGroupId) as any;
      for (const member of group?.members || []) {
        if (member?.memberType === "host" && member?.isEnabled !== false && Number(member.hostId) > 0) {
          hostIds.add(Number(member.hostId));
        }
      }
    }
    for (const hop of await db.getTunnelHops(tunnelId)) {
      if (Number((hop as any)?.hostId) > 0) hostIds.add(Number((hop as any).hostId));
    }
    for (const exitNode of await db.getTunnelExitNodes(tunnelId)) {
      if (Number((exitNode as any)?.hostId) > 0) hostIds.add(Number((exitNode as any).hostId));
    }
  }
  for (const hostId of hostIds) {
    if (hostId > 0) {
      invalidateAgentDesiredStateCache(hostId);
      pushAgentRefresh(hostId, reason, { urgent: true });
    }
  }
}

async function runMonthlyTrafficReset() {
  try {
    const now = new Date();
    const usersToReset = await db.getUsersForAutoReset(now);
    for (const user of usersToReset) {
      const resetDay = Math.min(28, Math.max(1, Math.floor(Number(user.trafficResetDay) || 1)));
      const boundary = billingMonthlyBoundary(now, resetDay);
      if (!await db.resetUserTrafficForCycle(user.id, boundary, now)) continue;
      const recovery = await db.recoverUserForwardAccessIfEligible(user.id);
      if (recovery.restored) {
        await refreshUserRuleAgents(user.id, "traffic-reset-forward-restored");
      }
      console.log(`[Scheduler] Auto-reset traffic for user ${user.id} (${user.username})`);
    }
    if (usersToReset.length > 0) {
      console.log(`[Scheduler] Monthly traffic reset: ${usersToReset.length} user(s) reset`);
    }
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
    if (expiredUsers.length > 0) {
      console.log(`[Scheduler] Expiration check: ${expiredUsers.length} user(s) expired`);
    }
  } catch (error) {
    console.error("[Scheduler] Expiration check error:", error);
  }
}

async function settleTimedOutTunnelTests(timedOutTests: TimedOutForwardTest[], defaultTimeoutSeconds: number) {
  const settledTunnelIds = new Set<number>();
  const settledBatchIds = new Set<string>();

  const settleTunnel = async (tunnelId: number, message: string, logSuffix: string, timeoutSeconds: number) => {
    if (!Number.isFinite(tunnelId) || tunnelId <= 0 || settledTunnelIds.has(tunnelId)) return;
    settledTunnelIds.add(tunnelId);
    await db.updateTunnelTestResult(tunnelId, { status: "failed", latencyMs: null, message });
    await db.insertTunnelLatencyStat({ tunnelId, latencyMs: null, isTimeout: true }, { message });
    appendPanelLog("warn", `[TunnelTest] tunnel=${tunnelId} timeout after ${timeoutSeconds}s ${logSuffix}`);
  };

  const settleTunnelAggregate = async (
    aggregate: NonNullable<ReturnType<typeof recordTunnelHopTestResult>>,
    message: string,
    logSuffix: string,
  ) => {
    const tunnelId = Number(aggregate.tunnelId);
    if (!Number.isFinite(tunnelId) || tunnelId <= 0 || settledTunnelIds.has(tunnelId)) return;
    settledTunnelIds.add(tunnelId);
    if (aggregate.success) await db.updateTunnelRunningStatus(tunnelId, true);
    await db.updateTunnelTestResult(tunnelId, {
      status: aggregate.success ? "success" : "failed",
      latencyMs: aggregate.success ? aggregate.latencyMs : null,
      message,
    });
    await db.insertTunnelLatencyStat({
      tunnelId,
      latencyMs: aggregate.success ? aggregate.latencyMs : null,
      isTimeout: !aggregate.success,
    }, { message });
    appendPanelLog(
      aggregate.success ? "info" : "warn",
      `[TunnelTest] tunnel=${tunnelId} timeout aggregation success=${aggregate.success} ${logSuffix}`,
    );
  };

  for (const test of timedOutTests) {
    const timeoutSeconds = Number(test.timeoutSeconds) > 0
      ? Number(test.timeoutSeconds)
      : defaultTimeoutSeconds;
    const meta = parseSelfTestMeta(test.requestMessage ?? test.message);
    if (!meta) continue;
    if (test.batchId && settledBatchIds.has(test.batchId)) continue;
    if (test.batchId?.startsWith("rt-")) {
      settledBatchIds.add(test.batchId);
      await settleRuleTunnelProbeBatch(test.batchId);
      continue;
    }
    if (test.batchId?.startsWith("tp-")) {
      settledBatchIds.add(test.batchId);
      await settleManualTunnelProbeBatch(test.batchId);
      continue;
    }
    if (test.batchId?.startsWith("fc-")) {
      settledBatchIds.add(test.batchId);
      await settleForwardChainProbeBatch(test.batchId);
      continue;
    }

    if (meta.kind === "tunnel") {
      await settleTunnel(
        meta.tunnelId,
        `隧道链路自测超时：Agent 未在 ${timeoutSeconds} 秒内上报结果`,
        `test=${test.id} host=${test.hostId}`,
        timeoutSeconds,
      );
      continue;
    }

    if (meta.kind === "tunnel-hop") {
      const hopLabel = String((meta as any).hopLabel || "hop");
      const routeLabel = typeof (meta as any).routeLabel === "string" ? (meta as any).routeLabel : null;
      const groupKey = typeof (meta as any).groupKey === "string" ? (meta as any).groupKey : null;
      const groupLabel = typeof (meta as any).groupLabel === "string" ? (meta as any).groupLabel : null;
      const latencyMode = tunnelHopLatencyMode(meta as any);
      const modeText = tunnelHopModeText(latencyMode);
      const message = `${modeText.label}超时：${hopLabel} 未在 ${timeoutSeconds} 秒内上报结果`;
      const aggregate = recordTunnelHopTestResult(Number(test.id), {
        success: false,
        latencyMs: null,
        message,
        hopLabel,
        routeLabel,
        groupKey,
        groupLabel,
      }, {
        latencyMode,
        successPrefix: modeText.successPrefix,
        failurePrefix: modeText.failurePrefix,
        totalLabel: modeText.totalLabel,
      });
      if (aggregate) {
        const aggregateMessage = structuredLinkTestMessage({
          kind: modeText.kind,
          tunnelId: aggregate.tunnelId,
          message: aggregate.message,
          details: aggregate.details,
          totalLatencyMs: aggregate.latencyMs,
        });
        await settleTunnelAggregate(aggregate, aggregateMessage, `test=${test.id} aggregate=true`);
      } else {
        appendPanelLog("warn", `[TunnelTest] tunnel=${meta.tunnelId} branch timeout test=${test.id} host=${test.hostId} hop=${hopLabel}`);
      }
    }
  }
}

async function runSelfTestTimeoutSweep() {
  if (!selfTestSweepActivity.shouldSweep()) return;
  try {
    const timedOutTests = await db.timeoutStaleForwardTests(
      SELF_TEST_TIMEOUT_SECONDS,
      timeoutSecondsForForwardTest,
    );
    if (timedOutTests.length > 0) {
      await settleTimedOutTunnelTests(timedOutTests, SELF_TEST_TIMEOUT_SECONDS);
      for (const test of timedOutTests) {
        const meta = parseSelfTestMeta(test.requestMessage ?? test.message);
        if (test.batchId?.startsWith("tp-") || test.batchId?.startsWith("rt-") || test.batchId?.startsWith("fc-")) continue;
        if (meta?.kind === "tunnel" || meta?.kind === "tunnel-hop") continue;
        if (!meta || meta.kind === "forward-via-tunnel") {
          await db.insertTcpingStat({
            ruleId: Number(test.ruleId),
            hostId: Number(test.hostId),
            latencyMs: null,
            isTimeout: true,
          });
          clearRuleLatencyQueryCaches();
        }
        const targetPart = meta && "tunnelId" in meta && typeof meta.tunnelId === "number"
          ? ` tunnel=${meta.tunnelId}`
          : "";
        const timeoutSeconds = Number(test.timeoutSeconds) > 0
          ? Number(test.timeoutSeconds)
          : SELF_TEST_TIMEOUT_SECONDS;
        appendPanelLog("warn", `[SelfTest] rule=${test.ruleId}${targetPart} host=${test.hostId} timeout after ${timeoutSeconds}s test=${test.id}`);
      }
      console.log(`[Scheduler] Self-test timeout sweep: ${timedOutTests.length} test(s) marked as timeout`);
    }
    await recoverManualTunnelProbeBatches();
    await recoverRuleTunnelProbeBatches();
    await recoverForwardChainProbeBatches();
  } catch (error) {
    console.error("[Scheduler] Self-test timeout sweep error:", error);
  }
}

async function recoverPendingSelfTestSweep() {
  try {
    await recoverManualTunnelProbeBatches();
    await recoverRuleTunnelProbeBatches();
    await recoverForwardChainProbeBatches();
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
    ["reminder-markers", () => db.cleanOldReminderMarkers()],
  ], { shouldContinue: () => databaseHealth.snapshot().state !== "unavailable" });
}

export function startScheduler() {
  const createNonOverlappingScheduledTask: typeof createScheduledTask = (name, task, options = {}) => createScheduledTask(name, task, {
    ...options,
    shouldRun: () => databaseHealth.snapshot().state !== "unavailable",
  });

  const monthlyTrafficReset = createNonOverlappingScheduledTask("monthly traffic reset", async () => {
    await runMonthlyTrafficReset();
  });
  const expirationCheck = createNonOverlappingScheduledTask("account expiration", async () => {
    await runExpirationCheck();
  });
  const selfTestTimeoutSweep = createNonOverlappingScheduledTask("self-test timeout sweep", async () => {
    await runSelfTestTimeoutSweep();
  });
  const historyCleanup = createNonOverlappingScheduledTask("history cleanup", async () => {
    await runTcpingCleanup();
  }, { slowTaskMs: 15_000 });
  const ruleLimitSweep = createNonOverlappingScheduledTask("rule quota and expiration", async () => {
    await reconcileRuleLimits();
  });
  const databasePoolSizing = createNonOverlappingScheduledTask("database pool sizing", async () => {
    await db.refreshDatabasePoolSettings();
  });

  const repeatAfter = (task: () => Promise<boolean>, intervalMs: number, delayMs: number) => {
    const startTimer = setTimeout(() => {
      void task();
      const intervalTimer = setInterval(() => { void task(); }, intervalMs);
      intervalTimer.unref?.();
    }, delayMs);
    startTimer.unref?.();
  };

  const runAtBillingMidnight = (task: () => Promise<boolean>) => {
    const scheduleNext = () => {
      const now = Date.now();
      const nextMidnight = billingStartOfCalendarDay(now).getTime() + 24 * 60 * 60 * 1000 + 1_000;
      const timer = setTimeout(async () => {
        await task();
        scheduleNext();
      }, Math.max(1_000, nextMidnight - now));
      timer.unref?.();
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
