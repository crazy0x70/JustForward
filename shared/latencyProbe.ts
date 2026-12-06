import { normalizeForwardRuleProtocol } from "./forwardTypes";

export type LinkProbeMethod = "tcp" | "ping";
export type RuleLatencyProbeMethod = "tcping" | "ping";

export function isUdpOnlyProtocol(protocol: unknown) {
  return normalizeForwardRuleProtocol(protocol) === "udp";
}

export function linkProbeMethodForProtocol(_protocol: unknown): LinkProbeMethod {
  return "ping";
}

export function ruleLatencyProbeMethodForProtocol(_protocol: unknown): RuleLatencyProbeMethod {
  return "ping";
}

export function linkProbeMethodForRule(rule: any): LinkProbeMethod {
  return linkProbeMethodForProtocol(rule?.protocol);
}

export function ruleLatencyProbeMethodForRule(rule: any): RuleLatencyProbeMethod {
  return ruleLatencyProbeMethodForProtocol(rule?.protocol);
}

export function isRuleLatencyReportMethodCompatible(protocol: unknown, method: unknown) {
  const actual = String(method || "").trim().toLowerCase();
  if (isUdpOnlyProtocol(protocol)) return actual === "ping";
  return !actual || actual === "ping" || actual === "tcping";
}

export function normalizeLinkProbeMethod(method: unknown): LinkProbeMethod {
  return String(method || "").trim().toLowerCase() === "ping" ? "ping" : "tcp";
}

export function normalizeRuleLatencyProbeMethod(method: unknown): RuleLatencyProbeMethod {
  const normalized = String(method || "").trim().toLowerCase();
  return normalized === "tcp" || normalized === "tcping" ? "tcping" : "ping";
}
