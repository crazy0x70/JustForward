import { normalizeForwardRuleProtocol } from "@shared/forwardTypes";
import { isRuleLatencyReportMethodCompatible, ruleLatencyProbeMethodForRule } from "@shared/latencyProbe";

export const TUNNEL_RULE_LATENCY_FRESH_MS = 5 * 60 * 1000;
const TUNNEL_RULE_LATENCY_CLOCK_SKEW_MS = 60 * 1000;
const TUNNEL_RULE_LATENCY_UPDATE_GRACE_MS = 1000;

type TunnelRuleLatencyReport = { targetPort?: unknown; method?: unknown; topologyKey?: unknown };
export type RuleForwardGroupHealthSpec = { groupId: number; memberId: number; failoverSeconds: number; recoverSeconds: number };

const normalizedTarget = (v: unknown) => String(v || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
const validId = (v: unknown) => { const id = Number(v || 0); return Number.isInteger(id) && id > 0 ? id : 0; };
const validPort = (v: unknown) => { const p = Number(v || 0); return Number.isInteger(p) && p > 0 && p <= 65535 ? p : 0; };

function validLatency(value: unknown) {
  if (value === null || value === undefined || typeof value === "boolean" || (typeof value === "string" && value.trim() === "")) return null;
  const latency = Number(value);
  return Number.isFinite(latency) && latency >= 0 ? latency : null;
}

export function parseLatencyEpochMs(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  const text = typeof value === "number" ? "" : String(value).trim();
  if (typeof value !== "number" && !text) return 0;
  const numeric = typeof value === "number" ? value : Number(text);
  if (typeof value === "number" || Number.isFinite(numeric)) {
    return Number.isFinite(numeric) && numeric > 0 ? (numeric < 1_000_000_000_000 ? numeric * 1000 : numeric) : 0;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

const epochMs = parseLatencyEpochMs;

export function canReuseRecentTunnelLatencySample(input: { sample: any; tunnel: any; nowMs?: number; maxAgeMs?: number }) {
  const { sample, tunnel } = input;
  if (!sample || sample.isTimeout === true || validLatency(sample.latencyMs) === null) return false;
  const recordedAtMs = epochMs(sample.recordedAt);
  if (!recordedAtMs) return false;
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const maxAgeMs = Number.isFinite(input.maxAgeMs) ? Math.max(0, Number(input.maxAgeMs)) : TUNNEL_RULE_LATENCY_FRESH_MS;
  if (recordedAtMs > nowMs + TUNNEL_RULE_LATENCY_CLOCK_SKEW_MS || nowMs - recordedAtMs > maxAgeMs) return false;
  if (String(tunnel?.lastTestStatus || "").trim().toLowerCase() !== "success") return false;
  const invalidatedAtMs = Math.max(epochMs(tunnel?.updatedAt), epochMs(tunnel?.lastTestAt));
  return !(invalidatedAtMs > 0 && recordedAtMs + TUNNEL_RULE_LATENCY_UPDATE_GRACE_MS < invalidatedAtMs);
}

export function tunnelRuleLatencyTopologyKey(rule: any, tunnel: any, targetIp: unknown = rule?.targetIp, probeHostId: unknown = tunnel?.exitHostId) {
  return ["rule-latency-v1", validId(rule?.id), validId(tunnel?.id), validId(probeHostId) || validId(tunnel?.exitHostId), normalizedTarget(targetIp), validPort(rule?.targetPort), normalizeForwardRuleProtocol(rule?.protocol)].join(":");
}

function allowedTunnelProbeExitHostIds(tunnel: any, allowedExitHostIds?: unknown[]): Set<number> {
  return new Set([tunnel?.exitHostId, ...(allowedExitHostIds || [])].map(validId).filter((id) => id > 0));
}

export function buildTunnelRuleLatencyProbe(input: {
  hostId: unknown; rule: any; tunnel: any; targetIp?: unknown; allowedExitHostIds?: unknown[]; forwardGroupHealth?: RuleForwardGroupHealthSpec;
}) {
  const hostId = validId(input.hostId), ruleId = validId(input.rule?.id), tunnelId = validId(input.tunnel?.id);
  const targetIp = String(input.targetIp ?? input.rule?.targetIp ?? "").trim();
  const targetPort = validPort(input.rule?.targetPort);
  if (!hostId || !ruleId || !tunnelId || !allowedTunnelProbeExitHostIds(input.tunnel, input.allowedExitHostIds).has(hostId) || !targetIp || !targetPort) return null;
  const topologyKey = tunnelRuleLatencyTopologyKey(input.rule, input.tunnel, input.rule?.targetIp ?? targetIp, hostId);
  return {
    ruleId, tunnelId, targetIp, targetPort, method: ruleLatencyProbeMethodForRule(input.rule), probeKey: topologyKey, topologyKey,
    ...(input.forwardGroupHealth ? { forwardGroupHealth: input.forwardGroupHealth } : {}),
  };
}

export function validateTunnelRuleLatencyReport(input: { hostId: unknown; rule: any; tunnel: any; report: TunnelRuleLatencyReport; allowedExitHostIds?: unknown[] }) {
  const hostId = validId(input.hostId);
  if (!hostId || !allowedTunnelProbeExitHostIds(input.tunnel, input.allowedExitHostIds).has(hostId)) return false;
  if (validId(input.rule?.tunnelId) !== validId(input.tunnel?.id) || input.tunnel?.isEnabled === false || input.rule?.isEnabled === false || input.rule?.pendingDelete) return false;
  const reportTargetPort = Number(input.report?.targetPort || 0);
  if (reportTargetPort > 0 && reportTargetPort !== validPort(input.rule?.targetPort)) return false;
  if (!isRuleLatencyReportMethodCompatible(input.rule?.protocol, input.report?.method)) return false;
  const topologyKey = String(input.report?.topologyKey || "").trim();
  return !topologyKey || topologyKey === tunnelRuleLatencyTopologyKey(input.rule, input.tunnel, input.rule?.targetIp, hostId);
}

export function combineTunnelRuleLatencySample(input: {
  targetLatencyMs: unknown; targetIsTimeout: boolean; tunnelLatencyMs?: unknown; tunnelIsTimeout?: boolean;
  tunnelRecordedAt?: Date | string | number | null; nowMs?: number;
}) {
  const targetLatencyMs = validLatency(input.targetLatencyMs);
  if (input.targetIsTimeout || targetLatencyMs === null) return { latencyMs: null, isTimeout: true } as const;
  const recordedAtMs = input.tunnelRecordedAt == null ? 0 : epochMs(input.tunnelRecordedAt);
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  if (!Number.isFinite(recordedAtMs) || recordedAtMs <= 0 || nowMs - recordedAtMs > TUNNEL_RULE_LATENCY_FRESH_MS) return null;
  if (input.tunnelIsTimeout) return { latencyMs: null, isTimeout: true } as const;
  const tunnelLatencyMs = validLatency(input.tunnelLatencyMs);
  return tunnelLatencyMs === null ? null : { latencyMs: Math.round((targetLatencyMs + tunnelLatencyMs) * 10) / 10, isTimeout: false } as const;
}

export const tunnelRuleLatencySampleSucceeded = (targetSucceeded: boolean, combined: { latencyMs: number | null; isTimeout: boolean } | null | undefined) =>
  !!targetSucceeded && !!combined && !combined.isTimeout && validLatency(combined.latencyMs) !== null;
