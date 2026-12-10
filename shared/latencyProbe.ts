import { normalizeForwardRuleProtocol } from "./forwardTypes";

export type LinkProbeMethod = "tcp" | "connect" | "ping";
export type RuleLatencyProbeMethod = "tcping" | "connect" | "ping";

export function isUdpOnlyProtocol(protocol: unknown) {
  return normalizeForwardRuleProtocol(protocol) === "udp";
}

export function linkProbeMethodForProtocol(protocol: unknown): LinkProbeMethod {
  return isUdpOnlyProtocol(protocol) ? "connect" : "tcp";
}

export function ruleLatencyProbeMethodForProtocol(protocol: unknown): RuleLatencyProbeMethod {
  return isUdpOnlyProtocol(protocol) ? "connect" : "tcping";
}

export function linkProbeMethodForRule(rule: any): LinkProbeMethod {
  return linkProbeMethodForProtocol(rule?.protocol);
}

export function ruleLatencyProbeMethodForRule(rule: any): RuleLatencyProbeMethod {
  return ruleLatencyProbeMethodForProtocol(rule?.protocol);
}

export function isRuleLatencyReportMethodCompatible(protocol: unknown, method: unknown) {
  const actual = String(method || "").trim().toLowerCase();
  if (isUdpOnlyProtocol(protocol)) return actual === "connect" || actual === "udp" || actual === "ping";
  return !actual || actual === "tcping" || actual === "tcp" || actual === "connect" || actual === "ping";
}

export function normalizeLinkProbeMethod(method: unknown): LinkProbeMethod {
  const normalized = String(method || "").trim().toLowerCase();
  if (normalized === "ping") return "ping";
  if (normalized === "connect" || normalized === "udp") return "connect";
  return "tcp";
}

export function normalizeRuleLatencyProbeMethod(method: unknown): RuleLatencyProbeMethod {
  const normalized = String(method || "").trim().toLowerCase();
  if (normalized === "ping") return "ping";
  if (normalized === "connect" || normalized === "udp") return "connect";
  return "tcping";
}
