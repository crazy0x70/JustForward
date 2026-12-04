import * as db from "../db";
import { appendPanelLog } from "../_core/panelLogger";
import { pushAgentRefresh } from "../agentEvents";
import { invalidateAgentDesiredStateCache } from "../agentHeartbeatRoute";
import { randomUUID } from "node:crypto";
import { normalizeTrafficMultiplier } from "../../shared/trafficMultiplier";
import { FORWARD_TYPES, normalizeForwardRuleProtocol, type ForwardRuleProtocol, type ForwardType } from "../../shared/forwardTypes";
import { type ExitGroupStrategy } from "../../shared/exitStrategy";
import { portForwardToolPreflight, missingPortForwardToolMessage } from "../portForwardToolPreflight";
import { MAX_FORWARD_GROUP_MEMBERS } from "../../shared/forwardGroup";
import { combinePortPolicies, describePortPolicy, isPortAllowedByPolicy, normalizePortRange, portPolicyFrom } from "../portPolicy";

export type ForwardGroupMode = "port";
export type ForwardGroupType = "host" | "tunnel";

export type ForwardGroupMemberRequest = {
  memberType: ForwardGroupType;
  hostId?: number | null;
  tunnelId?: number | null;
  connectHost?: string | null;
  priority?: number;
  isEnabled?: boolean;
};

export type ForwardGroupInput = {
  name: string;
  remark?: string | null;
  groupMode?: ForwardGroupMode;
  exitStrategy?: ExitGroupStrategy;
  entryGroupId?: number | null;
  groupType: ForwardGroupType;
  protocol?: ForwardRuleProtocol;
  forwardType?: ForwardType;
  proxyProtocolReceive?: boolean;
  proxyProtocolSend?: boolean;
  proxyProtocolExitReceive?: boolean;
  proxyProtocolExitSend?: boolean;
  proxyProtocolVersion?: number;
  tcpFastOpen?: boolean;
  zeroCopy?: boolean;
  udpOverTcp?: boolean;
  udpOverTcpPort?: number | null;
  failoverEnabled?: boolean;
  failoverStrategy?: "fallback" | "round_robin" | "random" | "ip_hash";
  failoverTargets?: Array<{ targetIp?: string; targetPort?: number }>;
  domain?: string | null;
  recordType?: "A" | "AAAA" | "BOTH" | "CNAME";
  failoverSeconds: number;
  recoverSeconds: number;
  rateLimitMbps?: number;
  trafficMultiplier?: number;
  portRangeStart?: number | null;
  portRangeEnd?: number | null;
  chinaHealthCheckEnabled?: boolean;
  chinaHealthCheckTarget?: string | null;
  telegramSwitchNotifyEnabled?: boolean;
  ddnsAutoResolveEnabled?: boolean;
  autoFailback: boolean;
  isEnabled: boolean;
  members: ForwardGroupMemberRequest[];
};

export function normalizeForwardGroupMembers(
  groupMode: ForwardGroupMode,
  _groupType: ForwardGroupType,
  members: ForwardGroupMemberRequest[],
  _options: { externalEntry?: boolean } = {},
) {
  if (groupMode !== "port") {
    throw new Error("仅支持端口转发模式");
  }
  if (!Array.isArray(members) || members.length < 1 || members.length > MAX_FORWARD_GROUP_MEMBERS) {
    throw new Error(`端口转发需要选择 1-${MAX_FORWARD_GROUP_MEMBERS} 台入口主机`);
  }
  const seen = new Set<number>();
  const normalized: Array<{
    memberType: "host";
    hostId: number;
    tunnelId: null;
    connectHost: null;
    priority: number;
    isEnabled: boolean;
  }> = [];
  for (const member of members) {
    if (member.memberType !== "host") {
      throw new Error("端口转发仅支持选择主机");
    }
    const hostId = Number(member.hostId || 0);
    if (!Number.isInteger(hostId) || hostId <= 0) {
      throw new Error("请选择有效的入口主机");
    }
    if (seen.has(hostId)) continue;
    seen.add(hostId);
    normalized.push({
      memberType: "host" as const,
      hostId,
      tunnelId: null,
      connectHost: null,
      priority: normalized.length,
      isEnabled: true,
    });
  }
  if (normalized.length === 0) {
    throw new Error("请至少选择 1 台入口主机");
  }
  return normalized;
}

function memberPrioritySignature(members: ForwardGroupMemberRequest[]) {
  return members
    .map((member, index) => ({
      key: `${member.memberType}:${member.memberType === "host" ? Number(member.hostId || 0) : Number(member.tunnelId || 0)}`,
      enabled: member.isEnabled !== false,
      priority: Number(member.priority ?? index),
    }))
    .sort((a, b) => a.priority - b.priority)
    .map((member) => `${member.key}:${member.enabled ? 1 : 0}`)
    .join("|");
}

function memberRuntimeSignature(members: ForwardGroupMemberRequest[]) {
  return members
    .map((member, index) => ({
      key: `${member.memberType}:${member.memberType === "host" ? Number(member.hostId || 0) : Number(member.tunnelId || 0)}`,
      enabled: member.isEnabled !== false && Number(member.isEnabled as any) !== 0,
      priority: Number(member.priority ?? index),
      connectHost: String(member.connectHost || "").trim(),
    }))
    .sort((a, b) => a.priority - b.priority)
    .map((member) => `${member.key}:${member.enabled ? 1 : 0}:${member.connectHost}`)
    .join("|");
}

async function normalizeForwardGroupInput(input: ForwardGroupInput, userId?: number) {
  const rawMode = String(input.groupMode || "port");
  if (rawMode !== "port") {
    throw new Error("仅支持端口转发模式，不支持转发链/转发组/入口组/出口组");
  }
  if (input.entryGroupId) {
    throw new Error("端口转发不支持入口组，请直接选择入口主机");
  }
  const groupMode: ForwardGroupMode = "port";
  const groupType: ForwardGroupType = "host";
  const members = normalizeForwardGroupMembers(groupMode, groupType, input.members);
  const { portRangeStart, portRangeEnd } = normalizePortRange(input.portRangeStart, input.portRangeEnd);
  const protocol = normalizeForwardRuleProtocol(input.protocol, "both");
  const validForwardType = !input.forwardType || (FORWARD_TYPES as readonly string[]).includes(input.forwardType);
  if (!validForwardType) {
    throw new Error("不支持的转发方式，仅支持 iptables、nftables、realm、socat、gost");
  }
  const forwardType: ForwardType = (input.forwardType as ForwardType | undefined) || "iptables";
  const selectedHosts = await Promise.all(members.map((m) => db.getHostById(Number(m.hostId))));
  if (selectedHosts.some((host) => !host)) throw new Error("所选入口主机不存在");
  const validHosts = selectedHosts.filter(Boolean) as any[];
  const groupRangePolicy = portPolicyFrom({ portRangeStart, portRangeEnd });
  const entryPolicies = validHosts.map((host) => {
    const intersected = combinePortPolicies(portPolicyFrom(host), groupRangePolicy);
    if (intersected.denyAll) {
      throw new Error(`端口范围 ${portRangeStart}-${portRangeEnd} 与入口主机「${host?.name || `#${host?.id}`}」允许端口无交集`);
    }
    return intersected;
  });
  const effectivePolicy = combinePortPolicies(...entryPolicies);
  if (effectivePolicy.denyAll) {
    throw new Error(
      portRangeStart != null && portRangeEnd != null
        ? `端口范围 ${portRangeStart}-${portRangeEnd} 与所选入口主机的共同允许端口无交集`
        : "所选入口主机之间没有共同可用的端口区间",
    );
  }
  if (input.isEnabled !== false) {
    const message = missingPortForwardToolMessage(portForwardToolPreflight(validHosts, forwardType), forwardType);
    if (message) throw new Error(message);
  }
  const runtimeProxyProtocolSupported = protocol !== "udp" && (forwardType === "gost" || forwardType === "realm");
  const commonData = {
    name: input.name,
    remark: input.remark?.trim() || null,
    groupMode,
    exitStrategy: "round_robin" as const,
    entryGroupId: null,
    groupType,
    protocol,
    forwardType,
    failoverRuntimeInheritanceEnabled: true,
    proxyProtocolReceive: runtimeProxyProtocolSupported && !!input.proxyProtocolReceive,
    proxyProtocolSend: runtimeProxyProtocolSupported && !!input.proxyProtocolSend,
    proxyProtocolExitReceive: false,
    proxyProtocolExitSend: false,
    proxyProtocolVersion: runtimeProxyProtocolSupported && Number(input.proxyProtocolVersion) === 2 ? 2 : 1,
    tcpFastOpen: false,
    zeroCopy: false,
    udpOverTcp: false,
    udpOverTcpPort: null,
    failoverEnabled: false,
    failoverStrategy: "fallback",
    failoverTargets: null,
    domain: null,
    recordType: "A" as const,
    rateLimitMbps: Math.max(0, Math.floor(Number(input.rateLimitMbps) || 0)),
    trafficMultiplier: normalizeTrafficMultiplier(input.trafficMultiplier),
    portRangeStart,
    portRangeEnd,
    failoverSeconds: input.failoverSeconds,
    recoverSeconds: input.recoverSeconds,
    chinaHealthCheckEnabled: false,
    chinaHealthCheckTarget: null,
    telegramSwitchNotifyEnabled: false,
    ddnsAutoResolveEnabled: false,
    autoFailback: false,
    isEnabled: input.isEnabled,
  };
  return {
    data: {
      ...commonData,
      ...(userId ? { userId } : {}),
    },
    createData: {
      ...commonData,
      sourcePort: 1,
      protocol,
      targetIp: "0.0.0.0",
      targetPort: 1,
      userId,
    },
    members,
    effectivePolicy,
  };
}
export async function createForwardGroupFromInput(input: ForwardGroupInput, userId: number) {
  const normalized = await normalizeForwardGroupInput(input, userId);
  const id = await db.createForwardGroup(normalized.createData as any, normalized.members as any);
  await db.syncForwardGroupRules(id);
  return id;
}

export async function updateForwardGroupFromInput(id: number, input: ForwardGroupInput) {
  const existing = await db.getForwardGroupById(id) as any;
  if (!existing) throw new Error("转发资源不存在");
  const normalized = await normalizeForwardGroupInput(input, Number(existing.userId));
  const desiredEnabled = !!normalized.data.isEnabled;
  const enabledChanged = !!existing.isEnabled !== desiredEnabled;
  const memberPriorityChanged = memberPrioritySignature((existing?.members || []) as ForwardGroupMemberRequest[])
    !== memberPrioritySignature(normalized.members as ForwardGroupMemberRequest[]);
  const membersChanged = memberRuntimeSignature((existing?.members || []) as ForwardGroupMemberRequest[])
    !== memberRuntimeSignature(normalized.members as ForwardGroupMemberRequest[]);
  const portRangeChanged = (existing?.portRangeStart ?? null) !== (normalized.data.portRangeStart ?? null)
    || (existing?.portRangeEnd ?? null) !== (normalized.data.portRangeEnd ?? null);
  if (portRangeChanged || membersChanged) {
    const templateRules = ((await db.getForwardGroupTemplateRules(id)) as any[])
      .filter((rule) => !rule?.pendingDelete && Number(rule?.pendingDelete || 0) !== 1);
    for (const rule of templateRules) {
      const sourcePort = Number(rule.sourcePort || 0);
      if (sourcePort <= 0) continue;
      if (!isPortAllowedByPolicy(sourcePort, normalized.effectivePolicy)) {
        throw new Error(
          `规则「${rule.name || `#${rule.id}`}」的入口端口 ${sourcePort} 不在更新后的允许范围（${describePortPolicy(normalized.effectivePolicy)}）内`,
        );
      }
    }
  }
  const rateLimitChanged = Number(existing?.rateLimitMbps || 0) !== Number(normalized.data.rateLimitMbps || 0);
  const previousHostIds = ((existing?.members || []) as ForwardGroupMemberRequest[])
    .filter((member) => member.memberType === "host")
    .map((member) => Number(member.hostId || 0))
    .filter((hostId) => Number.isFinite(hostId) && hostId > 0);
  const nextHostIds = normalized.members
    .map((member) => Number(member.hostId || 0))
    .filter((hostId) => Number.isFinite(hostId) && hostId > 0);
  const affectedHostIds = Array.from(new Set([...previousHostIds, ...nextHostIds]));
  const notifyAffectedHosts = (reason: string) => {
    for (const hostId of affectedHostIds) {
      invalidateAgentDesiredStateCache(hostId);
      pushAgentRefresh(hostId, reason, { urgent: true });
    }
  };
  const persistConfiguration = async (options: { deferRefresh?: boolean; skipMemberSync?: boolean } = {}) => {
    await db.updateForwardGroup(id, {
      ...normalized.data,
      isEnabled: enabledChanged ? !!existing.isEnabled : desiredEnabled,
    } as any, { skipSync: true });
    if (membersChanged) {
      await db.replaceForwardGroupMembers(id, normalized.members as any, {
        skipSync: enabledChanged || options.skipMemberSync,
        deferRefresh: options.deferRefresh,
      });
    }
  };
  if (!enabledChanged) {
    await db.withForwardGroupSyncTransaction(
      id,
      () => persistConfiguration({ deferRefresh: true, skipMemberSync: true }),
      { preserveRuntime: true },
    );
    if (rateLimitChanged) {
      await db.refreshForwardGroupRuntime(id, "forward-group-rate-limit-updated");
    }
    notifyAffectedHosts("port-forward-updated");
    return db.getForwardGroupById(id);
  }
  await persistConfiguration();
  if (enabledChanged) {
    await db.setForwardGroupEnabled(id, desiredEnabled);
    if (membersChanged) {
      await db.refreshForwardGroupReferences(id, {
        reason: "port-group-members-and-state-updated",
        previousHostIds,
      });
    }
    notifyAffectedHosts("port-forward-state-updated");
    return db.getForwardGroupById(id);
  }
  if (!membersChanged) await db.syncForwardGroupRules(id, { preserveRuntime: true });
  if (rateLimitChanged) {
    await db.refreshForwardGroupRuntime(id, "forward-group-rate-limit-updated");
  }
  notifyAffectedHosts("port-forward-updated");
  return db.getForwardGroupById(id);
}

export async function getForwardGroupDeleteImpact(groupId: number) {
  const templateRules = ((await db.getForwardGroupTemplateRules(groupId)) as any[])
    .filter((rule) => !rule.pendingDelete);
  const childRules = ((await db.getForwardGroupChildRules(groupId)) as any[])
    .filter((rule) => !rule.pendingDelete);
  return {
    templateRuleCount: templateRules.length,
    childRuleCount: childRules.length,
    forwardRuleCount: templateRules.length + childRules.length,
    forwardRules: [...templateRules, ...childRules].slice(0, 8).map((rule) => ({
      id: Number(rule.id),
      name: String(rule.name || `规则 #${rule.id}`),
      sourcePort: Number(rule.sourcePort || 0),
      targetIp: String(rule.targetIp || ""),
      targetPort: Number(rule.targetPort || 0),
      managed: !rule.isForwardGroupTemplate,
    })),
  };
}

export async function deleteForwardGroupWithImpact(id: number, confirmRules?: boolean) {
  const group = await db.getForwardGroupById(id);
  if (!group) throw new Error("转发组不存在");
  const impact = await getForwardGroupDeleteImpact(id);
  if (impact.forwardRuleCount > 0 && !confirmRules) {
    throw new Error(`此转发组仍有关联转发规则 ${impact.forwardRuleCount} 条，请确认后再删除`);
  }
  await db.deleteForwardGroup(id);
  return { success: true };
}

export async function runForwardGroupChainSelfTest(groupId: number) {
  const group = await db.getForwardGroupById(groupId) as any;
  if (!group) throw new Error("转发链不存在");
  if (String(group.groupMode || "failover") !== "chain") throw new Error("仅转发链支持链路自测");

  const probes = await db.getForwardGroupChainProbes(groupId, { includeFinalTarget: false, method: "ping" });
  if (probes.length === 0) throw new Error("转发链没有可测试的有效链路");

  const batchId = `fc-${randomUUID()}`;
  const testHostIds = new Set<number>();
  let queued = 0;
  await db.withDatabaseTransaction(async () => {
    for (const probe of probes) {
      const message = JSON.stringify({
        kind: "forward-chain",
        groupId,
        entryIp: probe.targetIp,
        entrySourcePort: probe.targetPort,
        targetIp: probe.targetIp,
        targetPort: probe.targetPort,
        method: probe.method,
        hopLabel: probe.hopLabel,
        routeLabel: probe.routeLabel,
        batchId,
        runtimeDependent: probe.runtimeDependent,
      });
      await db.createForwardTest({
        ruleId: 0,
        hostId: probe.fromHostId,
        userId: Number(group.userId),
        status: "pending",
        listenOk: false,
        targetReachable: false,
        forwardOk: false,
        requestMessage: message,
        message: null,
        batchId,
      } as any);
      testHostIds.add(probe.fromHostId);
      queued += 1;
    }
  });
  appendPanelLog("info", `[SelfTest] forward-chain=${groupId} batch=${batchId} queued segments=${queued} sourceHosts=${testHostIds.size}`);
  for (const hostId of testHostIds) {
    pushAgentRefresh(hostId, "forward-chain-selftest", { urgent: true });
  }
  return { success: false, pending: true, queued };
}
