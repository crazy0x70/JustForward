export type HopTestResult = {
  success: boolean;
  latencyMs: number | null;
  message: string | null;
  hopLabel: string;
  routeLabel?: string | null;
  method?: "tcp" | "ping" | string | null;
  groupKey?: string | null;
  groupLabel?: string | null;
};

type HopTestBatch = { ownerId: number; expected: number; createdAt: number; byTestId: Map<number, HopTestResult | null> };
export type HopTestAggregate = { ownerId: number; success: boolean; latencyMs: number | null; message: string; details: HopTestResult[] };
export type HopTestLatencyMode = "sum" | "max" | "multi-source" | "remaining-path" | "multi-source-remaining-path";
type HopTestOptions = {
  successPrefix: string;
  failurePrefix: string;
  totalLabel?: string;
  latencyMode?: HopTestLatencyMode;
  successMode?: "all" | "any" | "multi-source";
};

const batches = new Map<string, HopTestBatch>();
const testToBatch = new Map<number, string>();
const BATCH_TTL_MS = 10 * 60 * 1000;
const MAX_HOP_TEST_BATCHES = 4096;

function deleteBatch(batchId: string) {
  const batch = batches.get(batchId);
  if (!batch) return;
  for (const testId of batch.byTestId.keys()) testToBatch.delete(testId);
  batches.delete(batchId);
}

function cleanupExpiredBatches() {
  const now = Date.now();
  for (const [batchId, batch] of batches.entries()) {
    if (now - batch.createdAt > BATCH_TTL_MS) deleteBatch(batchId);
  }
  while (batches.size >= MAX_HOP_TEST_BATCHES) {
    const oldest = batches.keys().next().value;
    if (oldest === undefined) break;
    deleteBatch(oldest);
  }
}

export function createHopTestBatch(prefix: string, ownerId: number) {
  cleanupExpiredBatches();
  const safePrefix = String(prefix || "hb").replace(/[^a-z0-9_-]/gi, "").slice(0, 16) || "hb";
  const batchId = `${safePrefix}-${ownerId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  batches.set(batchId, { ownerId, expected: 0, createdAt: Date.now(), byTestId: new Map() });
  return batchId;
}

export function registerHopTest(batchId: string, testId: number) {
  const batch = batches.get(batchId);
  if (!batch) return;
  batch.expected += 1;
  batch.byTestId.set(testId, null);
  testToBatch.set(testId, batchId);
}

const cleanRouteNodeLabel = (value: unknown) => String(value || "").replace(/^第\s*\d+\s*跳\s*/, "").replace(/\s+/g, " ").trim();

function parseRouteEndpoints(detail: HopTestResult, index: number) {
  const arrowParts = String(detail.routeLabel || "").replace(/\s+/g, " ").trim().split(/\s*(?:->|→)\s*/).filter(Boolean);
  if (arrowParts.length >= 2) return { from: cleanRouteNodeLabel(arrowParts[0]), to: cleanRouteNodeLabel(arrowParts.slice(1).join(" -> ")) };
  const hopMatch = String(detail.hopLabel || "").replace(/\s+/g, " ").trim().match(/(?:(?:入口|出口)\s*)?(?:\d+\s*\/\s*\d+\s*)?(.+?)\s*->\s*(.+)$/);
  if (hopMatch) return { from: cleanRouteNodeLabel(hopMatch[1]), to: cleanRouteNodeLabel(hopMatch[2]) };
  return { from: index === 0 ? "入口" : `节点 ${index + 1}`, to: `节点 ${index + 2}` };
}

function multiSourceInitialIndexes(details: HopTestResult[]) {
  if (details.length < 2) return null;
  const firstTarget = parseRouteEndpoints(details[0], 0).to;
  if (!firstTarget) return null;
  const initialIndexes: number[] = [];
  for (let i = 0; i < details.length; i += 1) {
    if (details[i].groupKey || parseRouteEndpoints(details[i], i).to !== firstTarget) break;
    initialIndexes.push(i);
  }
  const uniqueSources = new Set(initialIndexes.map((i) => parseRouteEndpoints(details[i], i).from).filter(Boolean));
  return initialIndexes.length >= 2 && uniqueSources.size >= 2 ? initialIndexes : null;
}

function multiSourceAggregateSuccess(details: HopTestResult[]) {
  const initial = multiSourceInitialIndexes(details);
  if (!initial) return details.every((d) => d.success);
  return initial.some((i) => details[i].success) && details.slice(initial.length).every((d) => d.success);
}

function multiSourceAdjustedLatency(details: HopTestResult[], latencies: number[]) {
  const initial = multiSourceInitialIndexes(details);
  if (!initial) return null;
  return Math.max(...initial.map((i) => latencies[i] || 0)) + latencies.slice(initial.length).reduce((sum, v) => sum + v, 0);
}

function remainingPathSegmentDetails(details: HopTestResult[], multiSource: boolean) {
  const initial = multiSource ? multiSourceInitialIndexes(details) : null;
  if (details.length < 2 || (multiSource && !initial)) return details;
  const sharedStart = initial?.length || 0;
  const hasLatency = (d: HopTestResult) => d.success && Number.isFinite(Number(d.latencyMs));
  const measurable = multiSource
    ? initial!.some((i) => hasLatency(details[i])) && details.slice(sharedStart).every(hasLatency)
    : details.every(hasLatency);
  if (!measurable) return details;

  const cumulative = details.map((d) => Math.max(0, Number(d.latencyMs) || 0));
  const firstSharedLatency = sharedStart < cumulative.length ? cumulative[sharedStart] : 0;
  return details.map((detail, i) => ({
    ...detail,
    latencyMs: !detail.success
      ? null
      : initial?.includes(i) ? Math.max(0, cumulative[i] - firstSharedLatency)
      : i === details.length - 1 ? cumulative[i]
      : Math.max(0, cumulative[i] - cumulative[i + 1]),
  }));
}

function remainingPathTotal(details: HopTestResult[], multiSource: boolean) {
  const initial = multiSource ? multiSourceInitialIndexes(details) : null;
  const candidates = initial ? initial.map((i) => details[i]).filter((d) => d?.success) : details.slice(0, 1);
  return candidates.reduce((max, d) => Math.max(max, Number(d?.latencyMs) || 0), 0);
}

export function recordHopTestResult(testId: number, result: HopTestResult, options: HopTestOptions): HopTestAggregate | null {
  const batchId = testToBatch.get(testId);
  if (!batchId) return null;
  const batch = batches.get(batchId);
  if (!batch) { testToBatch.delete(testId); return null; }
  if (!batch.byTestId.has(testId)) return null;
  batch.byTestId.set(testId, result);
  testToBatch.delete(testId);

  const values = Array.from(batch.byTestId.values());
  if (!values.every((v) => v !== null)) return null;
  batches.delete(batchId);
  if (batches.size > MAX_HOP_TEST_BATCHES / 2) cleanupExpiredBatches();
  return aggregateHopTestResults(batch.ownerId, values as HopTestResult[], options);
}

export function aggregateHopTestResults(ownerId: number, rawDetails: HopTestResult[], options: HopTestOptions): HopTestAggregate {
  const multiSourceRemainingPath = options.latencyMode === "multi-source-remaining-path";
  const mode = multiSourceRemainingPath ? "multi-source" : options.successMode;
  const isSuccess = (list: HopTestResult[]) =>
    mode === "any" ? list.some((v) => v.success) : mode === "multi-source" ? multiSourceAggregateSuccess(list) : list.every((v) => v.success);

  const details = isSuccess(rawDetails) && (options.latencyMode === "remaining-path" || multiSourceRemainingPath)
    ? remainingPathSegmentDetails(rawDetails, multiSourceRemainingPath)
    : rawDetails;
  const successfulDetails = details.filter((v) => v.success);
  const verifiedSuccess = isSuccess(details);
  const latencyDetails = mode === "any" ? successfulDetails : details;
  const latencies = latencyDetails.map((v) => Number(v.latencyMs) || 0);
  const sumLatencies = latencies.reduce((sum, v) => sum + v, 0);
  const totalLatency = !verifiedSuccess ? null
    : options.latencyMode === "max" ? latencies.reduce((max, v) => Math.max(max, v), 0)
    : options.latencyMode === "multi-source" ? multiSourceAdjustedLatency(latencyDetails, latencies) ?? sumLatencies
    : options.latencyMode === "remaining-path" || multiSourceRemainingPath ? remainingPathTotal(rawDetails, multiSourceRemainingPath)
    : sumLatencies;

  const detailLines = details.map((v) => {
    const route = String(v.routeLabel || v.hopLabel || "未知链路").trim();
    const latency = v.success && v.latencyMs !== null ? ` ${v.latencyMs}ms` : "";
    const suffix = !v.success && v.message ? `：${v.message}` : "";
    return `${route} ${v.success ? "成功" : "失败"}${latency}${suffix}`;
  });
  const multiSourceEntries = mode === "multi-source" ? multiSourceInitialIndexes(details) : null;
  const availability = multiSourceEntries
    ? `${multiSourceEntries.filter((i) => details[i].success).length}/${multiSourceEntries.length} 个入口可用`
    : successfulDetails.length === details.length ? `${details.length} 跳` : `${successfulDetails.length}/${details.length} 路可用`;
  const message = verifiedSuccess
    ? `${options.successPrefix}，${options.totalLabel || "总延迟"} ${totalLatency}ms（${availability}）`
    : `${options.failurePrefix}：${detailLines.join("；")}`;

  return { ownerId, success: verifiedSuccess, latencyMs: totalLatency, message, details };
}
