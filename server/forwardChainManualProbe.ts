import { executeRaw, getDatabaseKind, nowDate, queryRaw, rawAffectedRows, withDatabaseTransaction } from "./dbRuntime";
import { boolLiteral, quoteIdentifier as q } from "./dbCompat";
import { parseSelfTestMeta } from "./agentRouteUtils";
import { aggregateHopTestResults, type HopTestLatencyMode, type HopTestResult } from "./hopTestState";
import { structuredLinkTestMessage } from "./linkTestMessages";
import { normalizeLinkProbeMethod } from "../shared/latencyProbe";
import { insertForwardGroupLatencyStat } from "./repositories/metricsRepository";
import { clearRuleLatencyQueryCaches } from "./ruleLatencyQueryCache";
import { selfTestSweepActivity } from "./selfTestTiming";
import { appendPanelLog } from "./_core/panelLogger";

export type ForwardChainBatchDetail = HopTestResult & {
  pending?: boolean;
};

export function buildForwardChainProbeResult(rows: any[]) {
  if (!rows.length) return undefined;
  const settledSummaryRow = rows.find((row) => {
    if (typeof row?.message !== "string" || !row.message.includes("forward-chain-hop-summary")) return false;
    try {
      const parsed = JSON.parse(row.message);
      return parsed && typeof parsed === "object" && parsed.kind === "forward-chain-hop-summary";
    } catch {
      return false;
    }
  });
  if (settledSummaryRow) {
    return settledSummaryRow;
  }

  let groupId = 0;
  let latencyMode: HopTestLatencyMode = "sum";
  const details: ForwardChainBatchDetail[] = rows.map((row, index) => {
    const request = parseSelfTestMeta(row?.requestMessage ?? row?.message) as any;
    if (!groupId && Number(request?.groupId || 0) > 0) {
      groupId = Number(request.groupId);
    }
    if (request?.latencyMode === "multi-source-remaining-path") {
      latencyMode = "multi-source-remaining-path";
    } else if (request?.latencyMode === "remaining-path" && latencyMode === "sum") {
      latencyMode = "remaining-path";
    }
    const pending = row.status === "pending" || row.status === "running";
    const success = row.status === "success" && Number(row.latencyMs) > 0;
    const rawMessage = row.message === row.requestMessage ? null : (row.message ?? null);
    return {
      success,
      pending,
      latencyMs: success ? Number(row.latencyMs) : null,
      message: pending
        ? null
        : row.status === "timeout"
          ? "探测超时：未在截止时间内收到 Agent 结果"
          : rawMessage,
      hopLabel: String(request?.hopLabel || `hop-${index + 1}`),
      routeLabel: typeof request?.routeLabel === "string" ? request.routeLabel : null,
      method: normalizeLinkProbeMethod(request?.method),
    };
  });

  const last = rows[rows.length - 1];
  const pending = details.some((detail) => detail.pending);
  if (pending) {
    const completed = details.filter((detail) => !detail.pending).length;
    return {
      ...last,
      status: "running" as const,
      listenOk: false,
      targetReachable: false,
      forwardOk: false,
      latencyMs: null,
      message: structuredLinkTestMessage({
        kind: "forward-chain-hop-summary",
        groupId,
        message: `转发链逐跳探测中：${completed}/${rows.length}`,
        details,
        totalLatencyMs: null,
      }),
    };
  }

  const aggregate = aggregateHopTestResults(
    groupId,
    details.map(({ pending: _pending, ...detail }) => detail),
    {
      successPrefix: "转发链逐跳测试成功",
      failurePrefix: "转发链逐跳测试失败",
      latencyMode,
    },
  );
  const status = aggregate.success
    ? "success" as const
    : rows.some((row) => row.status === "timeout")
      ? "timeout" as const
      : "failed" as const;
  return {
    ...last,
    status,
    listenOk: aggregate.success,
    targetReachable: aggregate.success,
    forwardOk: aggregate.success,
    latencyMs: aggregate.success ? aggregate.latencyMs : null,
    message: structuredLinkTestMessage({
      kind: "forward-chain-hop-summary",
      groupId,
      message: aggregate.message,
      details: aggregate.details,
      totalLatencyMs: aggregate.latencyMs,
    }),
  };
}

export async function settleForwardChainProbeBatch(batchId: string) {
  if (!batchId?.startsWith("fc-")) return false;
  return withDatabaseTransaction(async () => {
    const lock = getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE";
    const rows = await queryRaw<any>(
      `SELECT * FROM ${q("forward_tests")} WHERE ${q("batchId")} = ? ORDER BY ${q("id")}${lock}`,
      [batchId],
    );
    if (!rows.length || rows.every((row) => row.batchSettled === true || Number(row.batchSettled) === 1)) {
      return false;
    }
    if (rows.some((row) => row.status === "pending" || row.status === "running")) {
      return false;
    }
    const result = buildForwardChainProbeResult(rows);
    if (!result || result.status === "running") return false;

    const claimed = await executeRaw(
      `UPDATE ${q("forward_tests")} SET ${q("batchSettled")} = ${boolLiteral(true)}
        WHERE ${q("batchId")} = ? AND ${q("batchSettled")} = ${boolLiteral(false)}`,
      [batchId],
    );
    if (!rawAffectedRows(claimed)) return false;

    const summaryRowId = Number(result.id || rows[rows.length - 1]?.id || 0);
    if (summaryRowId > 0) {
      await executeRaw(
        `UPDATE ${q("forward_tests")}
            SET ${q("status")} = ?,
                ${q("listenOk")} = ?,
                ${q("targetReachable")} = ?,
                ${q("forwardOk")} = ?,
                ${q("latencyMs")} = ?,
                ${q("message")} = ?,
                ${q("updatedAt")} = ?
          WHERE ${q("id")} = ?`,
        [
          result.status,
          !!result.listenOk,
          !!result.targetReachable,
          !!result.forwardOk,
          result.latencyMs ?? null,
          result.message ?? null,
          nowDate(),
          summaryRowId,
        ],
      );
    }

    const firstMeta = parseSelfTestMeta(rows[0]?.requestMessage ?? rows[0]?.message) as any;
    const groupId = Number(firstMeta?.groupId || 0);
    const ruleId = Number(result.ruleId || 0);
    const success = result.status === "success";
    if (groupId > 0) {
      await insertForwardGroupLatencyStat({
        groupId,
        latencyMs: success ? (result.latencyMs ?? null) : null,
        isTimeout: !success,
      });
    }
    if (ruleId > 0) {
      clearRuleLatencyQueryCaches();
    }
    const missingHosts = [...new Set(rows.filter((row) => row.status === "timeout").map((row) => row.hostId))];
    appendPanelLog(
      success && !missingHosts.length ? "info" : "warn",
      `[SelfTest] forward-chain group=${groupId || "-"} rule=${ruleId || "-"} batch=${batchId} completed segments=${rows.length} status=${result.status} latency=${result.latencyMs ?? "-"}ms unreportedHosts=${missingHosts.join(",") || "-"}`,
    );
    return true;
  });
}

export async function recoverForwardChainProbeBatches() {
  const batches = await queryRaw<{ batchId: string }>(
    `SELECT ${q("batchId")} FROM ${q("forward_tests")}
      WHERE ${q("batchSettled")} = ${boolLiteral(false)} AND ${q("batchId")} LIKE 'fc-%'
      GROUP BY ${q("batchId")}
     HAVING SUM(CASE WHEN ${q("status")} IN ('pending', 'running') THEN 1 ELSE 0 END) = 0
      LIMIT 100`,
  );
  for (const { batchId } of batches) {
    await settleForwardChainProbeBatch(batchId);
  }
  if (batches.length === 100) selfTestSweepActivity.markActive();
}
