import { normalizeLinkProbeMethod, type LinkProbeMethod } from "../shared/latencyProbe";
import { isReverseTunnel } from "../shared/tunnelDirection";

export type TunnelHopLatencyMode = "sum" | "max" | "multi-source";

export const PROBE_TIMEOUT_MESSAGE = "探测超时：未在截止时间内收到 Agent 结果";

export function parseJsonObject(value: unknown): any {
  if (typeof value !== "string" || !value.trim().startsWith("{")) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function isProbeRowPending(row: { status?: unknown } | null | undefined) {
  return row?.status === "pending" || row?.status === "running";
}

export function isProbeRowSettled(row: { batchSettled?: unknown } | null | undefined) {
  const value = row?.batchSettled;
  return value === true || Number(value) === 1 || String(value || "").trim().toLowerCase() === "true";
}

export function probeRowOutcomeMessage(row: {
  status?: unknown;
  message?: unknown;
  requestMessage?: unknown;
}): string | null {
  if (isProbeRowPending(row)) return null;
  if (row.status === "timeout") return PROBE_TIMEOUT_MESSAGE;
  if (row.message === row.requestMessage) return null;
  return typeof row.message === "string" ? row.message : null;
}

export function tunnelProbeMethod(tunnel: any): LinkProbeMethod {
  return isReverseTunnel(tunnel) ? "tcp" : "ping";
}

export function cleanTunnelSeriesKey(value: unknown, fallback = "") {
  const key = String(value || fallback).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return (key || fallback).slice(0, 64);
}

export function cleanTunnelSeriesLabel(value: unknown, fallback: string) {
  const label = String(value || fallback).trim().replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ");
  return (label || fallback).slice(0, 96);
}

export function aggregateManualTunnelProbes(details: any[]) {
  const paths = new Map<string, any[]>();
  for (const detail of details) {
    for (const key of detail.pathKeys || []) {
      const rows = paths.get(key) || [];
      rows.push(detail);
      paths.set(key, rows);
    }
  }
  const successful = Array.from(paths.values()).filter((rows) => rows.length > 0 && rows.every((row) => row.success));
  return {
    success: successful.length > 0,
    latencyMs: successful.length
      ? Math.max(...successful.map((rows) => rows.reduce((sum, row) => sum + Number(row.latencyMs || 0), 0)))
      : null,
    available: successful.length,
    total: paths.size,
  };
}

export function resolveSegmentProbeMethod(requestMethod: unknown, fallback: LinkProbeMethod = "ping"): LinkProbeMethod {
  return requestMethod ? normalizeLinkProbeMethod(requestMethod) : fallback;
}

export function structuredLinkTestMessage(input: {
  kind: string;
  message: string;
  details?: any[];
  totalLatencyMs?: number | null;
  groupId?: number | null;
  tunnelId?: number | null;
  tunnelProbeTimedOut?: boolean;
}) {
  return JSON.stringify({
    kind: input.kind,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.tunnelId ? { tunnelId: input.tunnelId } : {}),
    ...(input.tunnelProbeTimedOut ? { tunnelProbeTimedOut: true } : {}),
    generatedAt: new Date().toISOString(),
    message: input.message,
    details: input.details || [],
    totalLatencyMs: input.totalLatencyMs ?? null,
  });
}

export function tunnelHopLatencyMode(meta: any): TunnelHopLatencyMode {
  const value = String(meta?.latencyMode || "");
  return value === "max" || value === "multi-source" ? value : "sum";
}

export function tunnelHopModeText(latencyMode: TunnelHopLatencyMode) {
  if (latencyMode === "max") {
    return {
      kind: "tunnel-load-balance-summary",
      label: "多出口负载探测",
      successPrefix: "多出口负载探测成功",
      failurePrefix: "多出口负载探测失败",
      totalLabel: "最大延迟",
      seriesLabel: "最大延迟",
    };
  }
  if (latencyMode === "multi-source") {
    return {
      kind: "tunnel-entry-group-summary",
      label: "多入口隧道探测",
      successPrefix: "多入口隧道探测成功",
      failurePrefix: "多入口隧道探测失败",
      totalLabel: "总延迟",
      seriesLabel: "总延迟",
    };
  }
  return {
    kind: "tunnel-hop-summary",
    label: "多级隧道逐跳测试",
    successPrefix: "多级隧道逐跳测试成功",
    failurePrefix: "多级隧道逐跳测试失败",
    totalLabel: undefined,
    seriesLabel: "总延迟",
  };
}
