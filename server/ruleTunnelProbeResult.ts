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
  const rawDetails = rows.map(row => {
    const request = parseJsonObject(row.requestMessage);
    const pending = isProbeRowPending(row);
    const success = row.status === "success" && Number(row.latencyMs) > 0;
    const rawLatencyMs = success ? Number(row.latencyMs) : null;
    return {
      ...request,
      ...(Object.prototype.hasOwnProperty.call(request, "fromHostId") ? { fromHostId: request.fromHostId } : {}),
      pending,
      success,
      latencyMs: rawLatencyMs,
      rawLatencyMs,
      message: probeRowOutcomeMessage(row),
    };
  });

  // For chained kernel DNAT hops (iptables/nftables), the bridge TCP probe passes
  // through DNAT to the downstream target. Use order-independent DAG memoization
  // so variable-length multi-path batches still isolate per-hop latency cleanly.
  const details = rawDetails.map((detail) => ({ ...detail }));
  const detailByEdgeKey = new Map<string, (typeof details)[number]>();
  for (const detail of details) {
    const edgeKey = typeof detail.edgeKey === "string" ? detail.edgeKey : "";
    if (edgeKey && !detailByEdgeKey.has(edgeKey)) {
      detailByEdgeKey.set(edgeKey, detail);
    }
  }
  const cumulativeByEdgeKey = new Map<string, number | null>();
  const getCumulativeRaw = (edgeKey: string, visiting: Set<string>): number | null => {
    if (!edgeKey) return null;
    if (cumulativeByEdgeKey.has(edgeKey)) return cumulativeByEdgeKey.get(edgeKey) ?? null;
    if (visiting.has(edgeKey)) return null;
    const detail = detailByEdgeKey.get(edgeKey);
    if (!detail) return null;
    const rawLatency = typeof detail.rawLatencyMs === "number" && Number.isFinite(detail.rawLatencyMs)
      ? detail.rawLatencyMs
      : null;
    if (!detail.success || rawLatency === null) {
      cumulativeByEdgeKey.set(edgeKey, null);
      return null;
    }
    visiting.add(edgeKey);
    if (detail.dnatPassthrough === true && Array.isArray(detail.nextEdgeKeys) && detail.nextEdgeKeys.length > 0) {
      const downstreamCumulative = detail.nextEdgeKeys
        .map((key: unknown) => (typeof key === "string" ? getCumulativeRaw(key, visiting) : null))
        .filter((value: number | null): value is number => typeof value === "number" && Number.isFinite(value));
      if (downstreamCumulative.length > 0) {
        detail.latencyMs = Math.max(0, rawLatency - Math.max(...downstreamCumulative));
      }
    }
    visiting.delete(edgeKey);
    cumulativeByEdgeKey.set(edgeKey, rawLatency);
    return rawLatency;
  };
  for (const detail of details) {
    const edgeKey = typeof detail.edgeKey === "string" ? detail.edgeKey : "";
    if (edgeKey) getCumulativeRaw(edgeKey, new Set());
    delete (detail as any).rawLatencyMs;
  }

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
