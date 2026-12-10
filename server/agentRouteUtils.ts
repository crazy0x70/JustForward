import crypto from "crypto";
import { isSelfTestMeta, type SelfTestMeta } from "../shared/agentDtos";
import { isUdpOnlyProtocol, linkProbeMethodForRule, normalizeLinkProbeMethod } from "../shared/latencyProbe";

export const AGENT_PLUGIN_TASK_VERSION = "0.0.0";
export const AGENT_PANEL_MIGRATION_VERSION = "0.0.0";
export const JUSTFORWARD_BASE_AGENT_VERSION = "0.0.0";

export const normalizeVersion = (version: string | null | undefined) => String(version || "").trim().replace(/^v/i, "");

export function compareVersions(a: string | null | undefined, b: string | null | undefined) {
  const splitVer = (raw: string | null | undefined) => {
    const norm = normalizeVersion(raw);
    const dash = norm.indexOf("-");
    return {
      core: (dash >= 0 ? norm.slice(0, dash) : norm).split(".").map((x) => Number.parseInt(x, 10) || 0),
      pre: dash >= 0 ? norm.slice(dash + 1) : "",
    };
  };
  const va = splitVer(a), vb = splitVer(b);
  for (let i = 0; i < Math.max(va.core.length, vb.core.length); i++) {
    const diff = (va.core[i] || 0) - (vb.core[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (!va.pre && !vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  return va.pre.localeCompare(vb.pre, undefined, { numeric: true });
}

export const isAgentVersionAtLeast = (version: string | null | undefined, target: string | null | undefined) =>
  Boolean(version && target && compareVersions(version, target) >= 0);

export function supportsAgentFeature(version: string | null | undefined, legacyForwardxMinVersion: string, justForwardMinVersion = JUSTFORWARD_BASE_AGENT_VERSION) {
  const normalized = normalizeVersion(version);
  if (!normalized) return false;
  if (normalized.toLowerCase() === "dev") return true;
  const major = Number.parseInt(normalized.split(".")[0] || "", 10);
  if (!Number.isFinite(major)) return false;
  return compareVersions(normalized, major === 2 ? legacyForwardxMinVersion : justForwardMinVersion) >= 0;
}

export function isAgentUpgradeTargetSatisfied(version: string | null | undefined, target: string | null | undefined, currentSupportedVersion?: string | null) {
  const nv = normalizeVersion(version), nt = normalizeVersion(target);
  if (!nv || !nt) return false;
  if (currentSupportedVersion && compareVersions(nt, currentSupportedVersion) < 0) return nv === nt;
  return compareVersions(nv, nt) >= 0;
}

export const isAgentVersionBehind = (version: string | null | undefined, target: string | null | undefined) =>
  Boolean(version && target && compareVersions(version, target) < 0);

export function hasAgentVersionChanged(previousVersion: string | null | undefined, reportedVersion: string | null | undefined) {
  const reported = normalizeVersion(reportedVersion);
  return Boolean(reported && reported !== normalizeVersion(previousVersion));
}

export const tunnelSecretSeed = (tunnel: any) =>
  tunnel?.secret
    ? String(tunnel.secret)
    : crypto.createHash("sha256").update(`justforward-tunnel:${tunnel?.id}:${tunnel?.entryHostId}:${tunnel?.exitHostId}`).digest("hex");

export function parseSelfTestMeta(message: unknown): SelfTestMeta | null {
  if (typeof message !== "string" || !message.trim().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(message);
    return isSelfTestMeta(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const agentInteger = (value: unknown, fallback = 0) => (Number.isSafeInteger(Number(value)) ? Number(value) : fallback);

export function buildTunnelAgentSelfTestPayload(test: { id?: unknown }, meta: SelfTestMeta | null) {
  if (meta?.kind !== "tunnel" && meta?.kind !== "tunnel-hop") return null;
  const method = normalizeLinkProbeMethod(meta.method || "tcp");
  return {
    testId: agentInteger(test?.id), kind: meta.kind, tunnelId: agentInteger(meta.tunnelId), ruleId: 0,
    forwardType: "gost-tunnel", protocol: method, method, sourcePort: 0,
    targetIp: meta.targetIp, targetPort: agentInteger(meta.targetPort), wireGuardPeerId: meta.wireGuardPeerId,
  };
}

export function buildForwardChainAgentSelfTestPayload(test: { id?: unknown; ruleId?: unknown }, meta: SelfTestMeta | null) {
  if (meta?.kind !== "forward-chain") return null;
  const method = normalizeLinkProbeMethod(meta.method);
  return {
    testId: agentInteger(test?.id), kind: meta.runtimeDependent === false ? "forward-chain-target" : "forward-chain",
    groupId: agentInteger(meta.groupId), ruleId: agentInteger(test?.ruleId), forwardType: "forward-chain",
    protocol: method, method, sourcePort: agentInteger(meta.entrySourcePort),
    targetIp: meta.targetIp || meta.entryIp, targetPort: agentInteger(meta.targetPort || meta.entrySourcePort),
  };
}

export function buildMetaAgentSelfTestPayload(test: { id?: unknown; ruleId?: unknown }, meta: SelfTestMeta | null) {
  const tunnelPayload = buildTunnelAgentSelfTestPayload(test, meta);
  if (tunnelPayload) return tunnelPayload;
  if (meta?.kind === "forward-group") {
    const method = normalizeLinkProbeMethod(meta.method);
    return {
      testId: agentInteger(test.id), ruleId: agentInteger(meta.runtimeRuleId), forwardType: meta.forwardType,
      protocol: method, method, sourcePort: agentInteger(meta.sourcePort), targetIp: meta.targetIp, targetPort: agentInteger(meta.targetPort),
    };
  }
  if (meta?.kind === "forward-via-tunnel" || meta?.kind === "forward-via-tunnel-entry") {
    const entryProbe = meta.kind === "forward-via-tunnel-entry";
    const method = normalizeLinkProbeMethod(meta.method);
    return {
      testId: agentInteger(test?.id), kind: meta.kind, tunnelId: agentInteger(meta.tunnelId), ruleId: agentInteger(test?.ruleId),
      forwardType: "gost-tunnel", protocol: method, method,
      sourcePort: entryProbe ? agentInteger(meta.entrySourcePort) : 0,
      targetIp: entryProbe ? meta.entryIp : meta.targetIp,
      targetPort: agentInteger(entryProbe ? meta.entrySourcePort : meta.targetPort),
    };
  }
  return buildForwardChainAgentSelfTestPayload(test, meta);
}

export function buildRuleAgentSelfTestPayload(test: { id?: unknown; ruleId?: unknown }, rule: any, targetIp = rule?.targetIp) {
  const method = linkProbeMethodForRule(rule);
  return {
    testId: agentInteger(test?.id), ruleId: agentInteger(rule?.id ?? test?.ruleId), forwardType: String(rule?.forwardType || ""),
    protocol: isUdpOnlyProtocol(rule?.protocol) ? "udp" : method, method,
    sourcePort: agentInteger(rule?.sourcePort), targetIp: String(targetIp || ""), targetPort: agentInteger(rule?.targetPort),
  };
}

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
    let payload: any = buildMetaAgentSelfTestPayload(test, parseSelfTestMeta(test?.requestMessage ?? test?.message));
    if (!payload) {
      const ruleId = Number(test?.ruleId);
      const rule = Number.isInteger(ruleId) && ruleId > 0 ? await input.resolveRule(ruleId) : null;
      if (!rule) continue;
      payload = buildRuleAgentSelfTestPayload(test, rule, input.resolveTargetIp ? await input.resolveTargetIp(rule) : rule.targetIp);
    }
    if (payload && await input.markRunning(testId)) selfTests.push(payload);
  }
  return selfTests;
}
