import {
  aggregateManualTunnelProbes,
  isProbeRowPending,
  parseJsonObject,
  probeRowOutcomeMessage,
  structuredLinkTestMessage,
} from "./linkTestMessages";

/** A batch owns its samples: a fast entry never completes a slower entry. */
export function buildRuleTunnelProbeResult(rows: any[]) {
  if (!rows.length) return undefined;
  const details = rows.map(row => {
    const request = parseJsonObject(row.requestMessage);
    const pending = isProbeRowPending(row);
    const success = row.status === "success" && Number(row.latencyMs) > 0;
    return {
      ...request, pending, success, latencyMs: success ? Number(row.latencyMs) : null,
      message: probeRowOutcomeMessage(row),
    };
  });
  const pending = details.some(detail => detail.pending);
  const summary = aggregateManualTunnelProbes(details);
  const completed = details.filter(detail => !detail.pending).length;
  const status = pending ? "running" : summary.success ? "success"
    : rows.some(row => row.status === "timeout") ? "timeout" : "failed";
  const last = rows[rows.length - 1];
  return {
    ...last, status, latencyMs: summary.latencyMs, listenOk: summary.success, targetReachable: summary.success, forwardOk: summary.success,
    message: structuredLinkTestMessage({ kind: "forward-via-tunnel", tunnelId: Number(details[0].tunnelId),
      message: pending ? `链路探测中：${completed}/${rows.length}` : summary.success
        ? `隧道整体链路测试成功（${summary.available}/${summary.total} 路可用）`
        : "隧道整体链路测试失败，请查看分段详情",
      details, totalLatencyMs: summary.latencyMs,
    }),
  };
}
