import crypto from "crypto";
import { isSelfTestMeta, type SelfTestMeta } from "../shared/agentDtos";
import { isUdpOnlyProtocol, linkProbeMethodForRule, normalizeLinkProbeMethod } from "../shared/latencyProbe";

export const AGENT_PLUGIN_TASK_VERSION = "0.0.0";
export const AGENT_PANEL_MIGRATION_VERSION = "0.0.0";
export const JUSTFORWARD_BASE_AGENT_VERSION = "0.0.0";

export function normalizeVersion(version: string | null | undefined) {
  return String(version || "").trim().replace(/^v/i, "");
}

export function compareVersions(a: string | null | undefined, b: string | null | undefined) {
  const splitVer = (raw: string | null | undefined) => {
    const norm = normalizeVersion(raw);
    const dashIdx = norm.indexOf("-");
    const coreStr = dashIdx >= 0 ? norm.slice(0, dashIdx) : norm;
    const preStr = dashIdx >= 0 ? norm.slice(dashIdx + 1) : "";
    const core = coreStr.split(".").map((x) => Number.parseInt(x, 10) || 0);
    return { core, pre: preStr };
  };
  const va = splitVer(a);
  const vb = splitVer(b);
  const len = Math.max(va.core.length, vb.core.length);
  for (let i = 0; i < len; i++) {
    const diff = (va.core[i] || 0) - (vb.core[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (!va.pre && !vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  return va.pre.localeCompare(vb.pre, undefined, { numeric: true });
}

export function isAgentVersionAtLeast(version: string | null | undefined, target: string | null | undefined) {
  if (!version || !target) return false;
  return compareVersions(version, target) >= 0;
}

/**
 * Feature-gate check compatible with both native JustForward releases (dev, 0.x, 1.x, 3.x+)
 * and legacy Forwardx 2.x Agents (2.2.xxx / 2.3.xxx). All JustForward Agents at or above
 * `justForwardMinVersion` already ship every legacy 2.2.x capability.
 */
export function supportsAgentFeature(
  version: string | null | undefined,
  legacyForwardxMinVersion: string,
  justForwardMinVersion = JUSTFORWARD_BASE_AGENT_VERSION,
) {
  const normalized = normalizeVersion(version);
  if (!normalized) return false;
  if (normalized.toLowerCase() === "dev") return true;
  const major = Number.parseInt(normalized.split(".")[0] || "", 10);
  if (!Number.isFinite(major)) return false;
  if (major === 2) {
    return compareVersions(normalized, legacyForwardxMinVersion) >= 0;
  }
  return compareVersions(normalized, justForwardMinVersion) >= 0;
}

export function isAgentUpgradeTargetSatisfied(
  version: string | null | undefined,
  target: string | null | undefined,
  currentSupportedVersion?: string | null,
) {
  if (!version || !target) return false;
  const normalizedVersion = normalizeVersion(version);
  const normalizedTarget = normalizeVersion(target);
  if (!normalizedVersion || !normalizedTarget) return false;
  if (currentSupportedVersion && compareVersions(normalizedTarget, currentSupportedVersion) < 0) {
    return normalizedVersion === normalizedTarget;
  }
  return compareVersions(normalizedVersion, normalizedTarget) >= 0;
}

export function isAgentVersionBehind(version: string | null | undefined, target: string | null | undefined) {
  if (!version || !target) return false;
  return compareVersions(version, target) < 0;
}

export function hasAgentVersionChanged(
  previousVersion: string | null | undefined,
  reportedVersion: string | null | undefined,
) {
  const reported = normalizeVersion(reportedVersion);
  if (!reported) return false;
  return reported !== normalizeVersion(previousVersion);
}

export function tunnelSecretSeed(tunnel: any) {
  if (tunnel?.secret) return String(tunnel.secret);
  return crypto
    .createHash("sha256")
    .update(`justforward-tunnel:${tunnel?.id}:${tunnel?.entryHostId}:${tunnel?.exitHostId}`)
    .digest("hex");
}

export function parseSelfTestMeta(message: unknown): SelfTestMeta | null {
  if (typeof message !== "string" || !message.trim().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(message);
    return isSelfTestMeta(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function agentInteger(value: unknown, fallback = 0) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

export function buildTunnelAgentSelfTestPayload(test: { id?: unknown }, meta: SelfTestMeta | null) {
  if (meta?.kind !== "tunnel" && meta?.kind !== "tunnel-hop") return null;
  const method = normalizeLinkProbeMethod(meta.method || "ping");
  return {
    testId: agentInteger(test?.id),
    kind: meta.kind,
    tunnelId: agentInteger(meta.tunnelId),
    ruleId: 0,
    forwardType: "gost-tunnel",
    protocol: method,
    method,
    sourcePort: 0,
    targetIp: meta.targetIp,
    targetPort: agentInteger(meta.targetPort),
    wireGuardPeerId: meta.wireGuardPeerId,
  };
}

export function buildForwardChainAgentSelfTestPayload(
  test: { id?: unknown; ruleId?: unknown },
  meta: SelfTestMeta | null,
) {
  if (meta?.kind !== "forward-chain") return null;
  const method = normalizeLinkProbeMethod(meta.method);
  return {
    testId: agentInteger(test?.id),
    kind: meta.runtimeDependent === false ? "forward-chain-target" : "forward-chain",
    groupId: agentInteger(meta.groupId),
    ruleId: agentInteger(test?.ruleId),
    forwardType: "forward-chain",
    protocol: method,
    method,
    sourcePort: agentInteger(meta.entrySourcePort),
    targetIp: meta.targetIp || meta.entryIp,
    targetPort: agentInteger(meta.targetPort || meta.entrySourcePort),
  };
}

export function buildMetaAgentSelfTestPayload(
  test: { id?: unknown; ruleId?: unknown },
  meta: SelfTestMeta | null,
) {
  const tunnelPayload = buildTunnelAgentSelfTestPayload(test, meta);
  if (tunnelPayload) return tunnelPayload;

  if (meta?.kind === "forward-group") {
    const method = normalizeLinkProbeMethod(meta.method);
    return {
      testId: agentInteger(test.id),
      ruleId: agentInteger(meta.runtimeRuleId),
      forwardType: meta.forwardType,
      protocol: method,
      method,
      sourcePort: agentInteger(meta.sourcePort),
      targetIp: meta.targetIp,
      targetPort: agentInteger(meta.targetPort),
    };
  }

  if (meta?.kind === "forward-via-tunnel" || meta?.kind === "forward-via-tunnel-entry") {
    const entryProbe = meta.kind === "forward-via-tunnel-entry";
    const method = normalizeLinkProbeMethod(meta.method);
    return {
      testId: agentInteger(test?.id),
      kind: meta.kind,
      tunnelId: agentInteger(meta.tunnelId),
      ruleId: agentInteger(test?.ruleId),
      forwardType: "gost-tunnel",
      protocol: method,
      method,
      sourcePort: entryProbe ? agentInteger(meta.entrySourcePort) : 0,
      targetIp: entryProbe ? meta.entryIp : meta.targetIp,
      targetPort: entryProbe ? agentInteger(meta.entrySourcePort) : agentInteger(meta.targetPort),
    };
  }

  return buildForwardChainAgentSelfTestPayload(test, meta);
}

export function buildRuleAgentSelfTestPayload(
  test: { id?: unknown; ruleId?: unknown },
  rule: any,
  targetIp = rule?.targetIp,
) {
  const method = linkProbeMethodForRule(rule);
  return {
    testId: agentInteger(test?.id),
    ruleId: agentInteger(rule?.id ?? test?.ruleId),
    forwardType: String(rule?.forwardType || ""),
    // Preserve explicit "udp" protocol so Agent ping failures only attach the
    // UDP-port disclaimer for UDP-only rules, while still letting pre-method
    // Agents run ICMP ping for both UDP and non-UDP rules.
    protocol: isUdpOnlyProtocol(rule?.protocol) ? "udp" : method,
    method,
    sourcePort: agentInteger(rule?.sourcePort),
    targetIp: String(targetIp || ""),
    targetPort: agentInteger(rule?.targetPort),
  };
}

/**
 * Resolve payloads before marking tests running so orphaned rows whose rule
 * was already deleted are never claimed into a permanent running state.
 */
export async function claimPendingSelfTestsForAgent(input: {
  pendingTests: any[];
  markRunning: (testId: number) => Promise<boolean>;
  resolveRule: (ruleId: number) => Promise<any>;
  resolveTargetIp?: (rule: any) => Promise<unknown>;
}) {
  const selfTests: any[] = [];
  for (const test of input.pendingTests || []) {
    const testId = Number(test?.id);
    if (!Number.isInteger(testId) || testId <= 0) continue;
    const meta = parseSelfTestMeta(test?.requestMessage ?? test?.message);
    let payload: any = buildMetaAgentSelfTestPayload(test, meta);
    if (!payload) {
      const ruleId = Number(test?.ruleId);
      if (!Number.isInteger(ruleId) || ruleId <= 0) continue;
      const rule = await input.resolveRule(ruleId);
      if (!rule) continue;
      const targetIp = input.resolveTargetIp ? await input.resolveTargetIp(rule) : rule.targetIp;
      payload = buildRuleAgentSelfTestPayload(test, rule, targetIp);
    }
    if (payload && await input.markRunning(testId)) {
      selfTests.push(payload);
    }
  }
  return selfTests;
}
