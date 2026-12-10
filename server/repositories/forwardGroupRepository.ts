import { isIP } from "node:net";
import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import {
  forwardGroupEvents,
  forwardGroupLatencyStats,
  forwardGroupMembers,
  forwardGroups,
  forwardRules,
  hosts,
  tunnels,
  userForwardGroupPermissions,
  type InsertForwardGroup,
  type InsertForwardGroupMember,
} from "../../drizzle/schema";
import { pushAgentRefresh } from "../agentEvents";
import { getPresenceCapableHostLivenessSnapshot, isPresenceCapableHostConfirmedOffline } from "../agentFastLiveness";
import { invalidateAgentDesiredStateCache } from "../agentHeartbeatRoute";
import { appendPanelLog } from "../_core/panelLogger";
import { forwardGroupDdnsHostValue, normalizeForwardGroupRecordType, type ForwardGroupRecordType } from "../../shared/forwardGroupDdns";
import {
  afterDatabaseCommit,
  afterDatabaseTransactionSettled,
  executeRaw,
  getDb,
  insertAndGetId,
  isDatabaseTransactionActive,
  nowDate,
  queryRaw,
  registerDatabaseCloseHook,
  withDatabaseTransaction,
} from "../dbRuntime";
import { clearLinkAccessScopeCache } from "../linkAccessView";
import { displayQueries } from "../displayQueryCache";
import { dashboardSummaries } from "../backgroundSummaryCache";
import { inList, quoteIdentifier } from "../dbCompat";
import { pageResult, pageWindowForTotal, type PageRequest } from "../../shared/pagination";
import { deleteExpiredHistoryRows } from "./historyRetention";
import {
  createForwardRule,
  getForwardGroupChildRules,
  getForwardGroupChildRulesForMember,
  getForwardGroupChildRulesForTemplate,
  getForwardGroupTemplateRules,
  getForwardRuleById,
  getForwardRulesByTunnel,
  markForwardRulePendingDelete,
  updateForwardRule,
} from "./forwardRuleRepository";
import { getHostById, getHosts, getHostsByIds, HOST_ONLINE_TTL_MS, isFreshHostHeartbeat } from "./hostRepository";
import {
  disableForwardRulesByTunnel,
  ensureTunnelListenerPortPolicy,
  findAvailablePort,
  getTunnelById,
  getTunnelExitNodes,
  getTunnelHops,
  getTunnels,
  getTunnelsByIds,
  getUsedPortsOnHost,
  isPortUsedOnHost,
  reconcileForwardRuleTunnelExits,
  reserveTunnelExitPort,
  resetForwardRulesByTunnel,
  restoreForwardRulesByTunnel,
  syncTunnelExitGroupEndpoints,
  updateTunnel,
  usesSharedGostTunnelListener,
  usesSharedTunnelPrimaryListener,
} from "./tunnelRepository";
import { combineHostPortPolicyWithRange, combinePortPolicies, isPortAllowedByPolicy, portPolicyErrorMessage, portPolicyFrom, type PortPolicy } from "../portPolicy";
import { clearTunnelRuntimeStatus } from "../tunnelRuntimeStatus";
import { linkProbeMethodForProtocol, type LinkProbeMethod } from "@shared/latencyProbe";
import {
  ForwardGroupEvaluationQueue,
  ForwardGroupHealthRecheckScheduler,
  FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS,
  forwardGroupChinaHealthStateAt,
} from "../forwardGroupHealthRecheck";
import { withKeyedTaskLock } from "../keyedTaskLock";
import {
  releaseHostPortReservations,
  reserveAvailableHostPort,
  reserveSpecificHostPort,
  type HostPortReservation,
} from "../portReservations";
import { repairPortForwardRuleHostReferences } from "../portForwardRuleHosts";
import { summarizeForwardGroupRuntime } from "../forwardGroupRuntimeStatus";
import { summarizePortEntryRuntime } from "../portEntryRuntime";
import { nextPortEntrySyncDiagnostic } from "../../shared/portEntryDiagnostics";
import { missingPortForwardToolMessage, MissingPortForwardToolError, portForwardToolPreflight } from "../portForwardToolPreflight";
import { rowBool as dbBool, sqlBool, uniquePositiveIds } from "./repositoryUtils";
import { normalizeExitGroupStrategy } from "@shared/exitStrategy";
import { MAX_FORWARD_GROUP_MEMBERS, forwardGroupRouteMembers } from "../../shared/forwardGroup";
import { getLastAuthenticatedAgentActivity } from "../agentActivity";
import { setBoundedMapValue } from "../boundedCache";
import { buildForwardChainProbeResult } from "../forwardChainManualProbe";
import { isProxyProtocolTunnelMode } from "../gostProxyProtocol";
import { isHostPortExternallyOccupied } from "../hostOccupiedPorts";
import { assertNoDirectSelfForwardLoop } from "../directForwardLoop";
import { hostTrafficExcluded } from "../../shared/hostTrafficPolicy";
import { getTrafficExcludedHostIds } from "../hostTrafficPolicy";
import { planTunnelTrafficParticipation } from "../hostTrafficRuntimePlan";
import { isTunnelRelayFailover } from "../../shared/tunnelRelay";
import { runForwardGroupFailover, runForwardGroupFailoverByIds } from "./forwardGroupFailoverDdns";

export { dbBool };

export type ForwardGroupMemberInput = {
  memberType: "host" | "tunnel";
  hostId?: number | null;
  tunnelId?: number | null;
  connectHost?: string | null;
  priority?: number;
  isEnabled?: boolean;
};

type ForwardGroupRuleConfig = {
  sourcePort: number;
  protocol?: "tcp" | "udp" | "both" | string | null;
  excludeTemplateRuleId?: number | null;
};

type SyncForwardGroupRulesOptions = {
  validatePorts?: boolean;
  createMissing?: boolean;
  preserveRuntime?: boolean;
  deferRefresh?: boolean;
  templateRuleId?: number;
  preservePendingRuntime?: boolean;
};

type ForwardGroupSyncResources = {
  hosts: Map<number, Awaited<ReturnType<typeof getHostById>>>;
  tunnels: Map<number, any>;
  childByMemberTemplate?: Map<string, any>;
};

type ForwardGroupMode = "port" | "failover" | "chain" | "entry" | "exit";
export type ForwardGroupFailoverOptions = {
  forcePriority?: boolean;
  forceSync?: boolean;
  manual?: boolean;
  suppressSwitchNotify?: boolean;
  skipRuleSync?: boolean;
};

class PortEntryConfigurationError extends Error {}

const FORWARD_GROUP_ORDER = [asc(forwardGroups.sortOrder), desc(forwardGroups.createdAt), desc(forwardGroups.id)] as const;
const MAIN_BACKUP_GOST_MODES = new Set(["tls", "wss", "tcp", "mtls", "mwss", "mtcp"]);
const CHILD_NUMBER_KEYS = [
  "hostId", "sourcePort", "targetPort", "tunnelId", "tunnelExitPort", "forwardGroupId", "forwardGroupRuleId",
  "forwardGroupMemberId", "proxyProtocolVersion", "failoverSeconds", "recoverSeconds", "gostRelayPort", "udpOverTcpPort",
] as const;
const CHILD_STRING_KEYS = [
  "forwardType", "protocol", "gostMode", "gostRelayHost", "targetIp", "failoverStrategy", "failoverTargets", "protocolBlockReason",
] as const;
const CHILD_BOOL_KEYS = [
  "proxyProtocolReceive", "proxyProtocolSend", "proxyProtocolExitReceive", "proxyProtocolExitSend",
  "tcpFastOpen", "zeroCopy", "udpOverTcp", "failoverEnabled", "autoFailback",
  "isEnabled", "disabledByGroup", "disabledByTunnel", "disabledByUser", "isForwardGroupTemplate",
  "blockHttp", "blockSocks", "blockTls",
] as const;

const nullableNumber = (value: unknown) => {
  const num = Number(value || 0);
  return Number.isFinite(num) && num > 0 ? num : null;
};
const nullableString = (value: unknown) => String(value || "").trim() || null;
const normalizeRuntimeForwardType = (value: unknown, fallback = "iptables") => String(value || "").trim().toLowerCase() || fallback;
const normalizeRuleProtocol = (protocol: unknown): "tcp" | "udp" | "both" => {
  const text = String(protocol || "both").toLowerCase();
  return text === "tcp" || text === "udp" ? text : "both";
};
const isCollectionGroupMode = (mode: ForwardGroupMode) => mode === "entry" || mode === "exit";
const supportsChinaHealthMode = (mode: ForwardGroupMode) => mode === "failover" || mode === "entry";
const entryAddressForHost = (host: any) => String(host?.entryIp || host?.ipv4 || host?.ipv6 || host?.ip || "").trim();
const privateAddressForHost = (host: any) => String(host?.tunnelEntryIp || "").trim();
const ipv6AddressForConnectHost = (host: any) => String(host?.ipv6 || "").trim();
const hostDisplayLabel = (host: any, fallback = "") => String(host?.name || fallback || (Number(host?.id || 0) > 0 ? `主机${Number(host.id)}` : "")).trim();
const isSafeHostAddress = (value: string) => {
  const text = value.trim();
  return !!text && text.length <= 253 && !/[\s'"<>]/.test(text);
};
const normalizeIpCandidate = (value: unknown) => {
  const text = String(value || "").trim();
  return text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1).trim() : text;
};
const normalizeHostAddressKey = (value: unknown) => normalizeIpCandidate(value).toLowerCase();
const forwardChainListenerKey = (memberId: unknown, hostId: unknown) => `${Number(memberId || 0)}:${Number(hostId || 0)}`;
const clampedDelayMs = (raw: unknown, fallback: number) => {
  const seconds = Number(raw || fallback);
  return Math.max(10, Number.isFinite(seconds) ? seconds : fallback) * 1000;
};

async function loadForwardGroupSyncResources(members: any[]): Promise<ForwardGroupSyncResources> {
  const memberTunnels = await getTunnelsByIds(members.filter((m) => m.memberType === "tunnel").map((m) => Number(m.tunnelId)));
  const hostIds = [
    ...members.filter((m) => m.memberType === "host").map((m) => Number(m.hostId)),
    ...memberTunnels.flatMap((t) => [Number(t.entryHostId), Number(t.exitHostId)]),
  ];
  return {
    hosts: new Map((await getHostsByIds(hostIds)).map((h) => [Number(h.id), h])),
    tunnels: new Map(memberTunnels.map((t) => [Number(t.id), t])),
  };
}

function syncHostById(hostId: number, resources?: ForwardGroupSyncResources) {
  return resources ? resources.hosts.get(hostId) : getHostById(hostId);
}

function runtimeFieldEqual(current: unknown, next: unknown) {
  if (next === null) return current === null || current === undefined || current === "";
  if (typeof next === "number") return Number(current || 0) === next;
  if (typeof next === "boolean") return dbBool(current) === next;
  if (next instanceof Date) return toDate(current)?.getTime() === next.getTime();
  return String(current ?? "") === String(next ?? "");
}

export async function updateForwardGroupRuntimeIfChanged(db: any, group: any, patch: Record<string, unknown>) {
  if (Object.entries(patch).every(([key, value]) => runtimeFieldEqual(group?.[key], value))) return false;
  await db.update(forwardGroups).set({ ...patch, updatedAt: nowDate() }).where(eq(forwardGroups.id, group.id));
  Object.assign(group, patch);
  return true;
}

function managedChildControlState(templateRule: any, existing: any) {
  return {
    disabledByUser: dbBool(templateRule?.disabledByUser),
    disabledByTunnel: dbBool(templateRule?.disabledByTunnel) || dbBool(existing?.disabledByTunnel),
    protocolBlockReason: nullableString(templateRule?.protocolBlockReason) ?? nullableString(existing?.protocolBlockReason),
  };
}

function childRuleRuntimeConfigEqual(existing: any, payload: any) {
  return CHILD_NUMBER_KEYS.every((k) => nullableNumber(existing?.[k]) === nullableNumber(payload?.[k]))
    && CHILD_STRING_KEYS.every((k) => nullableString(existing?.[k]) === nullableString(payload?.[k]))
    && CHILD_BOOL_KEYS.every((k) => dbBool(existing?.[k]) === dbBool(payload?.[k]));
}

function canPreserveChildRuleRuntime(existing: any, payload: any, options: SyncForwardGroupRulesOptions, host?: any) {
  if (!options.preserveRuntime || dbBool(existing?.pendingDelete) || !childRuleRuntimeConfigEqual(existing, payload)) return false;
  if (options.preservePendingRuntime) return true;
  if (!dbBool(payload.isEnabled)) return !dbBool(existing.isRunning);
  return dbBool(existing.isRunning) || (!!host && (!dbBool(host.isOnline) || hostTrafficExcluded(host)));
}

async function syncPreservedChildRuleMetadata(existing: any, payload: any) {
  const patch: Record<string, unknown> = {};
  if (String(existing?.name || "") !== String(payload?.name || "")) patch.name = payload.name;
  if (Number(existing?.userId || 0) !== Number(payload?.userId || 0)) patch.userId = Number(payload.userId);
  if (dbBool(existing?.telegramErrorNotifyEnabled) !== dbBool(payload?.telegramErrorNotifyEnabled)) {
    patch.telegramErrorNotifyEnabled = dbBool(payload.telegramErrorNotifyEnabled);
  }
  if (Object.keys(patch).length > 0) await updateForwardRule(Number(existing.id), patch as any);
}

const forwardGroupEvaluationQueue = new ForwardGroupEvaluationQueue(
  (groupIds) => runForwardGroupFailoverByIds(groupIds, { skipRuleSync: true }),
  {
    debounceMs: 250,
    retryBaseMs: 1_000,
    retryMaxMs: 30_000,
    onError: (error, retryDelayMs) => {
      console.warn(`[ForwardGroup] queued health evaluation failed; retrying in ${retryDelayMs}ms: ${error instanceof Error ? error.message : String(error)}`);
    },
  },
);

export function scheduleForwardGroupFailover(groupIds: number[]) {
  return forwardGroupEvaluationQueue.enqueue(groupIds);
}

const forwardGroupHealthRechecks = new ForwardGroupHealthRecheckScheduler(
  (groupId) => { scheduleForwardGroupFailover([groupId]); },
  Date.now,
  setTimeout,
  clearTimeout,
  (error) => {
    console.warn(`[ForwardGroup] delayed health evaluation failed: ${error instanceof Error ? error.message : String(error)}`);
  },
);

const DEFAULT_CHINA_HEALTH_TARGET = "www.189.cn:80";
const lastDdnsEventByKey = new Map<string, string>();
const MAX_DDNS_EVENT_KEYS = 2_000;
const pendingRuleSync = new Map<number, number>();
const portEntryRetryLogs = new Map<number, number>();

registerDatabaseCloseHook(() => {
  lastDdnsEventByKey.clear();
  pendingRuleSync.clear();
  portEntryRetryLogs.clear();
});

export function normalizeChinaHealthTarget(raw: unknown) {
  const source = String(raw || "").trim() || DEFAULT_CHINA_HEALTH_TARGET;
  const withoutScheme = source.replace(/^tcp:\/\//i, "").replace(/：/g, ":").trim();
  let host = withoutScheme;
  let port = 80;

  const bracketMatch = withoutScheme.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketMatch) {
    host = bracketMatch[1];
    port = bracketMatch[2] ? Number(bracketMatch[2]) : 80;
  } else {
    const lastColon = withoutScheme.lastIndexOf(":");
    if (lastColon > 0) {
      const maybeHost = withoutScheme.slice(0, lastColon).trim();
      const maybePortText = withoutScheme.slice(lastColon + 1);
      const maybePort = Number(maybePortText);
      const singleColon = withoutScheme.indexOf(":") === lastColon;
      if ((singleColon || isIP(maybeHost) === 6) && /^\d+$/.test(maybePortText) && Number.isInteger(maybePort) && maybePort >= 1 && maybePort <= 65535) {
        host = maybeHost;
        port = maybePort;
      }
    }
  }

  host = normalizeIpCandidate(host).trim();
  if (host.includes(":") && isIP(host) !== 6) throw new Error("China health IPv6 target format is invalid");
  if (!host || host.length > 253 || /[\s'"<>/]/.test(host)) throw new Error("China health target format is invalid");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("China health target port must be 1-65535");
  return { host, port, text: `${isIP(host) === 6 ? `[${host}]` : host}:${port}` };
}

export function toDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return new Date(n > 10_000_000_000 ? n : n * 1000);
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export const forwardGroupFailoverDelayMs = (group: any) => clampedDelayMs(group?.failoverSeconds, 60);
export const forwardGroupRecoverDelayMs = (group: any) => clampedDelayMs(group?.recoverSeconds, 120);
export const getForwardGroupFailoverRuntime = () => ({ forwardGroupHealthRechecks, pendingRuleSync });

export async function markForwardGroupRulesSyncPending(ruleIds: number[]) {
  await afterDatabaseCommit(() => {
    const since = Math.floor(Date.now() / 1000) * 1000;
    for (const id of ruleIds) setBoundedMapValue(pendingRuleSync, id, since, 20_000);
  });
}

export function freshForwardGroupRuleProbe(stat: any, now: Date) {
  const recordedAt = toDate(stat?.recordedAt);
  if (!recordedAt) return null;
  const age = now.getTime() - recordedAt.getTime();
  return age < -60_000 || age > FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS ? null : stat;
}

export type MemberAgentLiveness = {
  hostId: number;
  available: boolean;
  trafficExcluded: boolean;
  failureSince: Date | null;
  lastOfflineAt: number | null;
  signature: string;
};

export async function resolveMemberAgentLiveness(member: any, nowMs = Date.now()): Promise<MemberAgentLiveness> {
  const hostId = await memberEntryHostId(member).catch(() => 0);
  const host = hostId > 0 ? await getHostById(hostId).catch(() => null) : null;
  let trafficExcluded = hostTrafficExcluded(host);
  if (member.memberType === "tunnel") {
    const tunnel = await getTunnelById(Number(member.tunnelId));
    if (tunnel) {
      const [hops, exits, excluded] = await Promise.all([
        getTunnelHops(Number(tunnel.id)),
        getTunnelExitNodes(Number(tunnel.id)),
        getTrafficExcludedHostIds(),
      ]);
      const plan = planTunnelTrafficParticipation(tunnel, hops, exits, [Number(tunnel.entryHostId)], excluded);
      trafficExcluded ||= !dbBool(plan.tunnel.isEnabled) && dbBool(tunnel.isEnabled);
      if (!Number(tunnel.exitGroupId) && !dbBool(tunnel.loadBalanceEnabled)) trafficExcluded ||= excluded.has(Number(tunnel.exitHostId));
      if (!isTunnelRelayFailover(tunnel, hops)) trafficExcluded ||= hops.slice(1, -1).some((hop: any) => excluded.has(Number(hop.hostId)));
    }
  }
  const fastState = hostId > 0 ? getPresenceCapableHostLivenessSnapshot(hostId) : null;
  const authenticatedAt = hostId > 0 ? getLastAuthenticatedAgentActivity(hostId) || 0 : 0;
  const heartbeatAt = toDate((host as any)?.lastHeartbeat)?.getTime() || 0;
  const lastSeenAt = fastState ? Number(fastState.lastSeenAt || 0) : Math.max(authenticatedAt, heartbeatAt);
  const legacyActivityRecently = lastSeenAt > 0 && nowMs - Math.min(lastSeenAt, nowMs) <= HOST_ONLINE_TTL_MS;
  const lifecycleAt = toDate((host as any)?.createdAt)?.getTime() || toDate((host as any)?.updatedAt)?.getTime() || nowMs;
  const confirmedOffline = fastState?.confirmedOffline === true;
  const available = !!host && !trafficExcluded && (fastState ? !confirmedOffline : legacyActivityRecently);
  const failureAt = lastSeenAt > 0 ? Math.min(lastSeenAt, nowMs) : Math.min(lifecycleAt, nowMs);
  const lastOfflineAt = Number(fastState?.lastOfflineAt || 0) || null;
  return {
    hostId,
    available,
    trafficExcluded,
    failureSince: available ? null : new Date(failureAt),
    lastOfflineAt,
    signature: [hostId, available ? 1 : 0, trafficExcluded ? 1 : 0, confirmedOffline ? 1 : 0, Number(fastState?.transitionEpoch || 0), lastOfflineAt || 0].join(":"),
  };
}

export function agentHealthSampleIsCurrent(liveness: MemberAgentLiveness, sampleAt: unknown) {
  return !liveness.lastOfflineAt || (toDate(sampleAt)?.getTime() || 0) > liveness.lastOfflineAt;
}

async function memberAgentSelectionStillCurrent(member: any) {
  return !member?.agentLivenessSignature || (await resolveMemberAgentLiveness(member)).signature === String(member.agentLivenessSignature);
}

async function forwardChainTargetLabel(template: any) {
  const targetIp = String(template?.targetIp || "").trim();
  const targetPort = Number(template?.targetPort || 0);
  const key = normalizeHostAddressKey(targetIp);
  const targetHost = key
    ? ((await getHosts().catch(() => [] as any[])) as any[]).find((host) =>
      [host?.entryIp, host?.ipv4, host?.ipv6, host?.ip, host?.tunnelEntryIp].map(normalizeHostAddressKey).includes(key))
    : null;
  return hostDisplayLabel(targetHost) || String(template?.name || "").trim() || (targetIp && targetPort > 0 ? `目标 ${targetIp}:${targetPort}` : "目标");
}

export function recordTypeRequirementLabel(recordType: ForwardGroupRecordType) {
  return recordType === "BOTH" ? "IPv4 或 IPv6" : recordType === "AAAA" ? "IPv6" : recordType === "CNAME" ? "入口域名或 DDNS 域名" : "IPv4";
}

export function groupModeOf(group: any): ForwardGroupMode {
  const mode = String(group?.groupMode || "failover");
  return mode === "port" || mode === "chain" || mode === "entry" || mode === "exit" ? mode : "failover";
}

function assertPortGroupMembers(groupType: unknown, members: Array<{ memberType?: string }>) {
  if (members.length < 1 || members.length > MAX_FORWARD_GROUP_MEMBERS) throw new Error(`端口转发需要配置 1-${MAX_FORWARD_GROUP_MEMBERS} 台主机`);
  if (String(groupType || "host") !== "host" || members.some((m) => m.memberType !== "host")) throw new Error("端口转发仅支持主机成员");
}

function assertChainMemberCount(count: number, hasExternalEntry: boolean, enabledOnly: boolean) {
  const min = hasExternalEntry ? 1 : 2;
  if (count < min || count > MAX_FORWARD_GROUP_MEMBERS) {
    throw new Error(`Port forwarding chain requires ${min}-${MAX_FORWARD_GROUP_MEMBERS}${enabledOnly ? " enabled" : ""} hosts`);
  }
}

function validateForwardGroupModeMembers(groupMode: ForwardGroupMode, groupType: string, members: ForwardGroupMemberInput[], options: { externalEntry?: boolean } = {}) {
  if (groupMode === "port") {
    assertPortGroupMembers(groupType, members);
  } else if (groupMode === "chain") {
    assertChainMemberCount(members.length, !!options.externalEntry, false);
    if (groupType !== "host" || members.some((m) => m.memberType !== "host")) throw new Error("Port forwarding chain only supports host members");
  } else if (isCollectionGroupMode(groupMode)) {
    const label = groupMode === "entry" ? "入口组" : "出口组";
    if (members.length < 1 || members.length > MAX_FORWARD_GROUP_MEMBERS) throw new Error(`${label}需要配置 1-${MAX_FORWARD_GROUP_MEMBERS} 台主机`);
    if (groupType !== "host" || members.some((m) => m.memberType !== "host")) throw new Error(`${label}仅支持主机成员`);
  }
}

function normalizeStoredChainConnectHost(rawConnectHost: string | null | undefined, host: any) {
  const raw = String(rawConnectHost || "").trim();
  if (!raw) return null;
  if (!isSafeHostAddress(raw)) throw new Error("Chain host connect address is invalid");
  const publicAddr = entryAddressForHost(host);
  const privateAddr = privateAddressForHost(host);
  const ipv6Addr = ipv6AddressForConnectHost(host);
  if (privateAddr && raw === privateAddr) return privateAddr;
  if (ipv6Addr && raw === ipv6Addr) return ipv6Addr;
  if ((publicAddr && raw === publicAddr) || (!privateAddr && !ipv6Addr)) return null;
  throw new Error("Chain host connect address must use entry address, configured private IP or IPv6");
}

function resolveChainConnectHost(member: any, host: any) {
  const stored = String(member?.connectHost || "").trim();
  const privateAddr = privateAddressForHost(host);
  const ipv6Addr = ipv6AddressForConnectHost(host);
  if (stored && privateAddr && stored === privateAddr) return privateAddr;
  if (stored && ipv6Addr && stored === ipv6Addr) return ipv6Addr;
  return entryAddressForHost(host) || stored;
}

async function normalizeForwardGroupMemberInput(
  groupMode: ForwardGroupMode,
  member: ForwardGroupMemberInput,
  index: number,
  options: { externalEntry?: boolean } = {},
): Promise<ForwardGroupMemberInput> {
  if (groupMode === "port") {
    return { ...member, memberType: "host", tunnelId: null, connectHost: null, isEnabled: options.externalEntry ? dbBool(member.isEnabled, true) : true };
  }
  if ((groupMode === "exit" || groupMode === "chain") && member.memberType === "host" && member.hostId) {
    const host = await getHostById(Number(member.hostId));
    if (!host) throw new Error("Host does not exist");
    if (groupMode === "exit") {
      const requested = String(member.connectHost || "").trim();
      const privateAddr = privateAddressForHost(host);
      const ipv6Addr = ipv6AddressForConnectHost(host);
      const connectHost = requested && privateAddr && requested === privateAddr
        ? privateAddr
        : requested && ipv6Addr && requested === ipv6Addr ? ipv6Addr : null;
      return { ...member, connectHost };
    }
    return { ...member, connectHost: index === 0 && !options.externalEntry ? null : normalizeStoredChainConnectHost(member.connectHost ?? null, host) };
  }
  return { ...member, connectHost: null };
}

export function sortedMembers(group: any, enabledOnly = false) {
  const members = [...((group as any)?.members || [])].sort((a, b) => Number(a.priority) - Number(b.priority));
  return enabledOnly ? members.filter((m: any) => dbBool(m?.isEnabled)) : members;
}

async function chainEntryMembers(group: any, includeDisabledGroup = false) {
  const entryGroupId = Number((group as any)?.entryGroupId || 0);
  if (!entryGroupId) return [] as any[];
  const entryGroup = await getForwardGroupById(entryGroupId) as any;
  if (!entryGroup || groupModeOf(entryGroup) !== "entry" || (!includeDisabledGroup && !dbBool(entryGroup.isEnabled))) return [] as any[];
  return sortedMembers(entryGroup, true).filter((m: any) => m.memberType === "host");
}

async function dependentChainGroupIds(entryGroupId: number) {
  const id = Number(entryGroupId || 0);
  const db = id > 0 ? await getDb() : null;
  if (!db) return [] as number[];
  const rows = await db.select({ id: forwardGroups.id }).from(forwardGroups).where(and(
    inArray(forwardGroups.groupMode, ["chain", "port"]),
    eq(forwardGroups.entryGroupId, id),
  ));
  return uniquePositiveIds((rows as any[]).map((r) => r.id));
}

async function syncChainsUsingEntryGroup(entryGroupId: number, options: SyncForwardGroupRulesOptions = {}) {
  for (const chainGroupId of await dependentChainGroupIds(entryGroupId)) {
    await syncForwardGroupRules(chainGroupId, { preserveRuntime: true, ...options });
  }
}

async function groupHostIds(groupId: unknown) {
  const id = Number(groupId || 0);
  if (!Number.isFinite(id) || id <= 0) return [] as number[];
  const group = await getForwardGroupById(id) as any;
  return group ? uniquePositiveIds(sortedMembers(group).filter((m: any) => m?.memberType === "host").map((m: any) => m.hostId)) : [];
}

async function refreshControlledTunnelRuntime(tunnel: any, reason: string, options: { resetRules?: boolean; extraHostIds?: number[] } = {}) {
  const tunnelId = Number(tunnel?.id || 0);
  if (!Number.isFinite(tunnelId) || tunnelId <= 0) return;
  clearTunnelRuntimeStatus(tunnelId);
  await updateTunnel(tunnelId, { isRunning: false } as any);
  if (options.resetRules) await resetForwardRulesByTunnel(tunnelId);
  const [entryIds, exitIds, hops, extraExits] = await Promise.all([
    groupHostIds(tunnel?.entryGroupId),
    groupHostIds(tunnel?.exitGroupId),
    getTunnelHops(tunnelId).catch(() => []),
    getTunnelExitNodes(tunnelId).catch(() => []),
  ]);
  const hostIds = uniquePositiveIds([
    ...(options.extraHostIds || []),
    tunnel?.entryHostId,
    tunnel?.exitHostId,
    ...entryIds,
    ...exitIds,
    ...(hops as any[]).map((h) => h?.hostId),
    ...(extraExits as any[]).map((n) => n?.hostId),
  ]);
  for (const hostId of hostIds) pushAgentRefresh(hostId, `${reason}-tunnel-${tunnelId}`, { urgent: true });
}

async function refreshTunnelsUsingForwardGroup(groupId: number, groupMode: "entry" | "exit", reason: string, previousHostIds: number[] = []) {
  const id = Number(groupId);
  if (!Number.isFinite(id) || id <= 0) return;
  const referenceKey = groupMode === "entry" ? "entryGroupId" : "exitGroupId";
  const affectedTunnels = ((await getTunnels()) as any[]).filter((t) => Number(t?.[referenceKey] || 0) === id);
  if (affectedTunnels.length === 0) return;
  const referencedHostIds = uniquePositiveIds([...previousHostIds, ...(await groupHostIds(id))]);
  const group = groupMode === "exit" ? await getForwardGroupById(id) as any : null;
  const exitStrategy = groupMode === "exit" ? normalizeExitGroupStrategy(group?.exitStrategy) : null;
  const exitMembers = group ? sortedMembers(group) : [];
  const hasEnabledExit = exitMembers.some((m: any) => m?.memberType === "host" && dbBool(m?.isEnabled));

  for (const tunnel of affectedTunnels) {
    if (exitStrategy && group && hasEnabledExit) {
      Object.assign(tunnel, (await syncTunnelExitGroupEndpoints(tunnel, exitMembers, exitStrategy)).tunnel);
    } else if (exitStrategy && dbBool(group?.isEnabled)) {
      throw new Error("Enabled exit group must contain at least one enabled host");
    }
    await refreshControlledTunnelRuntime(tunnel, reason, { resetRules: true, extraHostIds: referencedHostIds });
  }
}

export async function refreshForwardGroupReferences(
  groupId: number,
  options: { reason?: string; previousHostIds?: number[]; syncDependentChains?: boolean } = {},
) {
  const id = Number(groupId);
  const mode = groupModeOf(await getForwardGroupById(id));
  if (mode !== "entry" && mode !== "exit") return;
  if (mode === "entry" && options.syncDependentChains !== false) await syncChainsUsingEntryGroup(id);
  await refreshTunnelsUsingForwardGroup(id, mode, options.reason || `${mode}-group-updated`, options.previousHostIds || []);
}

export function describeDdnsTarget(group: any, value: string, provider?: string) {
  return `${provider ? `provider=${provider}` : "provider=disabled"} domain=${String(group.domain || "-")} type=${String(group.recordType || "A")} value=${value}`;
}

function groupRowsByNumberKey<T>(rows: T[], keyOf: (row: T) => number) {
  const map = new Map<number, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

async function loadTunnelEntryHostMap(db: any, members: any[]) {
  const tunnelIds = uniquePositiveIds(members.filter((m) => m?.memberType === "tunnel").map((m) => m?.tunnelId));
  if (tunnelIds.length === 0) return new Map<number, number>();
  const rows = await db.select({ id: tunnels.id, entryHostId: tunnels.entryHostId }).from(tunnels).where(inArray(tunnels.id, tunnelIds));
  return new Map<number, number>((rows as any[]).map((t) => [Number(t.id), Number(t.entryHostId || 0)]));
}

async function loadForwardGroupRuleRows(db: any, ids: number[], includeChildren: boolean) {
  const [templateRules, childRules] = await Promise.all([
    db.select({
      id: forwardRules.id, userId: forwardRules.userId, forwardGroupId: forwardRules.forwardGroupId,
      isEnabled: forwardRules.isEnabled, pendingDelete: forwardRules.pendingDelete,
      name: forwardRules.name, sourcePort: forwardRules.sourcePort,
    }).from(forwardRules).where(and(
      inArray(forwardRules.forwardGroupId, ids),
      eq(forwardRules.isForwardGroupTemplate, true),
      eq(forwardRules.pendingDelete, false),
    )),
    includeChildren ? db.select({
      id: forwardRules.id, hostId: forwardRules.hostId, forwardGroupId: forwardRules.forwardGroupId,
      forwardGroupRuleId: forwardRules.forwardGroupRuleId, forwardGroupMemberId: forwardRules.forwardGroupMemberId,
      isEnabled: forwardRules.isEnabled, isRunning: forwardRules.isRunning,
      pendingDelete: forwardRules.pendingDelete, runtimeDiagnostic: forwardRules.runtimeDiagnostic,
    }).from(forwardRules).where(and(
      inArray(forwardRules.forwardGroupId, ids),
      eq(forwardRules.isForwardGroupTemplate, false),
      isNotNull(forwardRules.forwardGroupRuleId),
      eq(forwardRules.pendingDelete, false),
    )) : Promise.resolve([]),
  ]);
  return { templateRules: templateRules as any[], childRules: childRules as any[] };
}

function projectRuntimeFields(group: any, groupMembers: any[], groupTemplates: any[], groupChildren: any[], entryMembers?: any[]) {
  const templateOwnerById = new Map<number, number>(groupTemplates.map((r: any) => [Number(r.id), Number(r.userId || 0)]));
  const runtime = summarizeForwardGroupRuntime({
    group, members: groupMembers, ...(entryMembers ? { entryMembers } : {}),
    templateRules: groupTemplates, childRules: groupChildren,
  });
  return {
    runtimeStatus: runtime.status,
    runtimeExpectedRuleCount: runtime.expectedRuleCount,
    runtimeConfiguredRuleCount: runtime.configuredRuleCount,
    runtimeRunningRuleCount: runtime.runningRuleCount,
    runtimeFailedRuleCount: runtime.failedRuleCount,
    ruleRuntimeStatuses: runtime.ruleStatuses.map((status) => ({ ...status, userId: templateOwnerById.get(Number(status.templateRuleId)) ?? 0 })),
  };
}

export async function getForwardGroups(userId?: number, options: { includeRuntime?: boolean; ids?: number[] } = {}) {
  const db = await getDb();
  if (!db) return [];
  const conditions: any[] = [];
  if (userId) conditions.push(eq(forwardGroups.userId, userId));
  if (options.ids !== undefined) {
    const ids = uniquePositiveIds(options.ids);
    if (ids.length === 0) return [];
    conditions.push(inArray(forwardGroups.id, ids));
  }
  const baseQuery = db.select().from(forwardGroups);
  const groupRows = await (conditions.length > 0 ? baseQuery.where(and(...conditions)) : baseQuery).orderBy(...FORWARD_GROUP_ORDER);
  if (groupRows.length === 0) return [];
  const ids = (groupRows as any[]).map((g) => Number(g.id));
  const relatedGroupIds = uniquePositiveIds([
    ...ids,
    ...(options.includeRuntime ? (groupRows as any[]).map((g) => g.entryGroupId) : []),
  ]);
  const [members, { templateRules, childRules }] = await Promise.all([
    db.select().from(forwardGroupMembers).where(inArray(forwardGroupMembers.groupId, relatedGroupIds)).orderBy(asc(forwardGroupMembers.priority)),
    loadForwardGroupRuleRows(db, ids, !!options.includeRuntime),
  ]);
  const dependencyIds = relatedGroupIds.filter((id) => !ids.includes(id));
  const dependencies = dependencyIds.length
    ? await db.select({ id: forwardGroups.id, isEnabled: forwardGroups.isEnabled }).from(forwardGroups).where(inArray(forwardGroups.id, dependencyIds))
    : [];
  const dependencyEnabledById = new Map([...groupRows, ...dependencies].map((g: any) => [Number(g.id), dbBool(g.isEnabled)]));
  const q = quoteIdentifier;
  const latencyRows = await queryRaw<any>(
    `SELECT s.${q("groupId")}, s.${q("latencyMs")}, s.${q("isTimeout")}, s.${q("recordedAt")}
     FROM ${q("forward_group_latency_stats")} s
     INNER JOIN (
       SELECT ${q("groupId")}, MAX(${q("recordedAt")}) AS ${q("recordedAt")}
       FROM ${q("forward_group_latency_stats")} WHERE ${q("groupId")} IN ${inList(ids).sql} GROUP BY ${q("groupId")}
     ) latest ON latest.${q("groupId")} = s.${q("groupId")} AND latest.${q("recordedAt")} = s.${q("recordedAt")}`,
    ids,
  ).catch(() => []);
  const latestLatencyByGroup = new Map<number, any>((latencyRows as any[]).map((row) => [Number(row.groupId), row]));
  const groupById = new Map((groupRows as any[]).map((g) => [Number(g.id), g]));
  const hydratedMembers = (await hydrateForwardGroupMemberEntryAddresses(members as any[], { includePortRange: true })).map((member: any) => ({
    ...member,
    ddnsValue: forwardGroupDdnsHostValue(member.host, normalizeForwardGroupRecordType(groupById.get(Number(member.groupId))?.recordType)),
  }));
  const membersByGroupId = groupRowsByNumberKey(hydratedMembers, (m: any) => Number(m.groupId || 0));
  const templatesByGroupId = groupRowsByNumberKey(templateRules, (r: any) => Number(r.forwardGroupId || 0));
  const childrenByGroupId = groupRowsByNumberKey(childRules, (r: any) => Number(r.forwardGroupId || 0));

  return (groupRows as any[]).map((group) => {
    const groupId = Number(group.id);
    const latestLatency = latestLatencyByGroup.get(groupId);
    const groupMembers = membersByGroupId.get(groupId) || [];
    const entryMembers = Number(group.entryGroupId || 0) > 0 ? membersByGroupId.get(Number(group.entryGroupId)) || [] : [];
    const groupTemplates = templatesByGroupId.get(groupId) || [];
    const groupChildren = childrenByGroupId.get(groupId) || [];
    const entryRuntime = options.includeRuntime && groupModeOf(group) === "port"
      ? summarizePortEntryRuntime({
        group, members: groupMembers, templates: groupTemplates, children: groupChildren,
        dependencyEnabled: Number(group.entryGroupId) > 0 ? dependencyEnabledById.get(Number(group.entryGroupId)) === true : true,
      })
      : null;
    return {
      ...group,
      groupMode: groupModeOf(group),
      templateRuleCount: groupTemplates.length,
      ...(options.includeRuntime ? projectRuntimeFields(group, groupMembers, groupTemplates, groupChildren, entryMembers) : {}),
      ...(entryRuntime ? { entryRuntime } : {}),
      latestLatencyMs: latestLatency?.latencyMs != null ? Number(latestLatency.latencyMs) : null,
      latestLatencyIsTimeout: dbBool(latestLatency?.isTimeout),
      latestLatencyAt: latestLatency?.recordedAt ?? null,
      members: groupMembers,
    };
  });
}

export type ForwardGroupListQuery = PageRequest & {
  allowedGroupIds?: number[];
  groupMode: ForwardGroupMode;
  search?: string;
};

function forwardGroupListCondition(input: { allowedGroupIds?: number[]; groupMode?: ForwardGroupMode; search?: string }) {
  const conditions: any[] = [];
  if (input.allowedGroupIds !== undefined) {
    const allowedIds = uniquePositiveIds(input.allowedGroupIds.map((v) => Math.floor(Number(v))));
    conditions.push(allowedIds.length > 0 ? inArray(forwardGroups.id, allowedIds) : eq(forwardGroups.id, -1));
  }
  if (input.groupMode) {
    conditions.push(input.groupMode === "failover"
      ? or(isNull(forwardGroups.groupMode), notInArray(forwardGroups.groupMode, ["port", "chain", "entry", "exit"]))
      : eq(forwardGroups.groupMode, input.groupMode));
  }
  const q = quoteIdentifier;
  for (const token of String(input.search || "").trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    const pattern = `%${token.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_")}%`;
    const like = (col: any) => sql`LOWER(COALESCE(${col}, '')) LIKE ${pattern} ESCAPE '!'`;
    const numeric = /^\d+$/.test(token) ? Number(token) : 0;
    const validInt32 = Number.isSafeInteger(numeric) && numeric > 0 && numeric <= 2_147_483_647;
    const entryAlias = "entry_group_search";
    conditions.push(or(
      ...[
        forwardGroups.name, forwardGroups.remark, forwardGroups.groupType, forwardGroups.groupMode,
        forwardGroups.forwardType, forwardGroups.domain, forwardGroups.recordType, forwardGroups.targetIp,
        forwardGroups.lastDdnsValue, forwardGroups.lastStatus, forwardGroups.lastMessage,
      ].map(like),
      ...(validInt32 ? [
        eq(forwardGroups.id, numeric),
        ...(numeric <= 65535 ? [eq(forwardGroups.sourcePort, numeric), eq(forwardGroups.targetPort, numeric)] : []),
      ] : []),
      sql`EXISTS (SELECT 1 FROM ${forwardGroupMembers} INNER JOIN ${hosts} ON ${hosts.id} = ${forwardGroupMembers.hostId}
        WHERE ${forwardGroupMembers.groupId} = ${forwardGroups.id}
          AND (${like(hosts.name)} OR ${like(hosts.ip)} OR ${like(hosts.ipv4)} OR ${like(hosts.ipv6)} OR ${like(forwardGroupMembers.connectHost)}))`,
      sql`EXISTS (SELECT 1 FROM ${forwardGroupMembers} INNER JOIN ${tunnels} ON ${tunnels.id} = ${forwardGroupMembers.tunnelId}
        WHERE ${forwardGroupMembers.groupId} = ${forwardGroups.id}
          AND (${like(tunnels.name)} OR ${like(tunnels.mode)} OR ${like(tunnels.connectHost)} OR ${like(forwardGroupMembers.connectHost)}))`,
      sql`EXISTS (SELECT 1 FROM ${sql.raw(q("forward_groups"))} ${sql.raw(entryAlias)}
        WHERE ${sql.raw(`${entryAlias}.${q("id")}`)} = ${forwardGroups.entryGroupId}
          AND (${like(sql.raw(`${entryAlias}.${q("name")}`))} OR ${like(sql.raw(`${entryAlias}.${q("remark")}`))}))`,
    ));
  }
  return conditions.length > 0 ? and(...conditions) : undefined;
}

export async function getForwardGroupModeCounts(input: { allowedGroupIds?: number[]; search?: string }) {
  const counts = { port: 0, chain: 0, failover: 0, entry: 0, exit: 0 };
  const db = await getDb();
  if (!db) return counts;
  const mode = sql<string>`CASE WHEN ${forwardGroups.groupMode} IN ('port', 'chain', 'entry', 'exit') THEN ${forwardGroups.groupMode} ELSE 'failover' END`;
  const condition = forwardGroupListCondition(input);
  const query = db.select({ mode, total: sql<number>`COUNT(*)` }).from(forwardGroups);
  const rows = await (condition ? query.where(condition) : query).groupBy(mode);
  for (const row of rows) {
    if (Object.hasOwn(counts, row.mode)) counts[row.mode as keyof typeof counts] = Number(row.total || 0);
  }
  return counts;
}

export async function getForwardGroupsPage(input: ForwardGroupListQuery) {
  const db = await getDb();
  if (!db) return { ...pageResult([], 0, input), scopeTotalItems: 0, enabledItems: 0 };
  const condition = forwardGroupListCondition(input);
  const aggregate = db.select({
    totalItems: sql<number>`COUNT(*)`,
    enabledItems: sql<number>`COALESCE(SUM(CASE WHEN ${forwardGroups.isEnabled} = ${sqlBool(true)} THEN 1 ELSE 0 END), 0)`,
  }).from(forwardGroups);
  const [totals] = await (condition ? aggregate.where(condition) : aggregate);
  const totalItems = Number(totals?.totalItems || 0);
  const enabledItems = Number(totals?.enabledItems || 0);
  let scopeTotalItems = totalItems;
  if (String(input.search || "").trim()) {
    const scopeCondition = forwardGroupListCondition({ allowedGroupIds: input.allowedGroupIds, groupMode: input.groupMode });
    const scopeQuery = db.select({ count: sql<number>`COUNT(*)` }).from(forwardGroups);
    const [scopeTotals] = await (scopeCondition ? scopeQuery.where(scopeCondition) : scopeQuery);
    scopeTotalItems = Number(scopeTotals?.count || 0);
  }
  const window = pageWindowForTotal(input, totalItems);
  const idQuery = db.select({ id: forwardGroups.id }).from(forwardGroups);
  const idRows = await (condition ? idQuery.where(condition) : idQuery).orderBy(...FORWARD_GROUP_ORDER).limit(window.pageSize).offset(window.offset);
  const ids = (idRows as any[]).map((r) => Number(r.id));
  const hydrated = ids.length > 0 ? await getForwardGroups(undefined, { includeRuntime: true, ids }) : [];
  const byId = new Map((hydrated as any[]).map((g) => [Number(g.id), g]));
  return { ...pageResult(ids.map((id) => byId.get(id)).filter(Boolean), totalItems, window), scopeTotalItems, enabledItems };
}

export async function getForwardGroupOptions(allowedGroupIds?: number[]) {
  const db = await getDb();
  if (!db) return [];
  const condition = forwardGroupListCondition({ allowedGroupIds, groupMode: "port" });
  const query = db.select().from(forwardGroups);
  const rows = await (condition ? query.where(condition) : query).orderBy(...FORWARD_GROUP_ORDER);
  if (rows.length === 0) return [];
  const ids = (rows as any[]).map((g) => Number(g.id));
  const [members, { templateRules, childRules }] = await Promise.all([
    db.select().from(forwardGroupMembers).where(inArray(forwardGroupMembers.groupId, ids)).orderBy(asc(forwardGroupMembers.priority), asc(forwardGroupMembers.id)),
    loadForwardGroupRuleRows(db, ids, true),
  ]);
  const hydratedMembers = await hydrateForwardGroupMemberEntryAddresses(members as any[]);
  const membersByGroupId = groupRowsByNumberKey(hydratedMembers, (m: any) => Number(m.groupId));
  const templatesByGroupId = groupRowsByNumberKey(templateRules, (r: any) => Number(r.forwardGroupId || 0));
  const childrenByGroupId = groupRowsByNumberKey(childRules, (r: any) => Number(r.forwardGroupId || 0));
  return (rows as any[]).map((group) => {
    const groupId = Number(group.id);
    const groupMembers = membersByGroupId.get(groupId) || [];
    const groupTemplates = templatesByGroupId.get(groupId) || [];
    return {
      ...group,
      groupMode: groupModeOf(group),
      templateRuleCount: groupTemplates.length,
      ...projectRuntimeFields(group, groupMembers, groupTemplates, childrenByGroupId.get(groupId) || []),
      members: groupMembers,
    };
  });
}

export async function getForwardGroupById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const group = (await db.select().from(forwardGroups).where(eq(forwardGroups.id, id)).limit(1))[0];
  if (!group) return undefined;
  const members = await db.select().from(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, id)).orderBy(asc(forwardGroupMembers.priority));
  const recordType = normalizeForwardGroupRecordType(group.recordType);
  const hydratedMembers = (await hydrateForwardGroupMemberEntryAddresses(members as any[])).map(({ host, ...member }: any) => ({
    ...member,
    ddnsValue: host ? forwardGroupDdnsHostValue(host, recordType) : "",
  }));
  return { ...group, groupMode: groupModeOf(group), members: hydratedMembers };
}

export async function getForwardGroupEvents(groupId: number, limit = 50) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(forwardGroupEvents).where(eq(forwardGroupEvents.groupId, groupId)).orderBy(desc(forwardGroupEvents.createdAt)).limit(limit);
}

export async function cleanOldForwardGroupEvents(retainHours = 72) {
  await deleteExpiredHistoryRows("forward_group_events", "createdAt", Math.floor((Date.now() - retainHours * 3600 * 1000) / 1000));
}

async function withForwardChainTargetLabel(test: any, template: any) {
  if (!test?.message || !template) return test;
  const targetIp = String(template?.targetIp || "").trim();
  const targetPort = Number(template?.targetPort || 0);
  if (!targetIp || targetPort <= 0) return test;
  const targetLabel = await forwardChainTargetLabel(template);
  const oldTarget = `目标 ${targetIp}:${targetPort}`;
  if (!targetLabel || targetLabel === oldTarget || !String(test.message).includes(oldTarget)) return test;
  try {
    const parsed = JSON.parse(String(test.message));
    if (Array.isArray(parsed?.details)) {
      parsed.details = parsed.details.map((d: any) => ({
        ...d,
        routeLabel: typeof d?.routeLabel === "string" ? d.routeLabel.replace(oldTarget, targetLabel) : d?.routeLabel,
        hopLabel: typeof d?.hopLabel === "string" ? d.hopLabel.replace(oldTarget, targetLabel) : d?.hopLabel,
      }));
      if (typeof parsed.message === "string") parsed.message = parsed.message.replaceAll(oldTarget, targetLabel);
      return { ...test, message: JSON.stringify(parsed) };
    }
  } catch { /* plain text fallback */ }
  return { ...test, message: String(test.message).replaceAll(oldTarget, targetLabel) };
}

export async function getLatestForwardGroupTest(groupId: number, options: { includeActive?: boolean } = {}) {
  const templates = await getForwardGroupTemplateRules(groupId) as any[];
  const templateIds = uniquePositiveIds(templates.map((r) => r.id));
  const q = quoteIdentifier;
  const table = q("forward_tests");
  const normalizedGroupId = Number(groupId);
  const needle1 = `%"groupId":${normalizedGroupId},%`;
  const needle2 = `%"groupId":${normalizedGroupId}}%`;
  const ruleFilter = templateIds.length > 0 ? `${q("ruleId")} IN ${inList(templateIds).sql} OR ` : "";
  const filterSql = `(${ruleFilter}${q("message")} LIKE ? OR ${q("message")} LIKE ? OR ${q("requestMessage")} LIKE ? OR ${q("requestMessage")} LIKE ?)`;
  const filterArgs: any[] = [...templateIds, needle1, needle2, needle1, needle2];
  const template = templates[0] || null;
  const materialize = async (row: any) => {
    if (!row) return undefined;
    const batchId = String(row.batchId || "");
    if (batchId.startsWith("fc-")) {
      const batchRows = await queryRaw<any>(`SELECT * FROM ${table} WHERE ${q("batchId")} = ? ORDER BY ${q("id")} ASC`, [batchId]);
      const aggregated = buildForwardChainProbeResult(batchRows);
      if (aggregated) return withForwardChainTargetLabel(aggregated, template);
    }
    return withForwardChainTargetLabel(row, template);
  };
  if (options.includeActive !== false) {
    const pendingRows = await queryRaw<any>(
      `SELECT * FROM ${table} WHERE ${filterSql} AND ${q("status")} IN ('pending', 'running') ORDER BY ${q("updatedAt")} DESC, ${q("createdAt")} DESC, ${q("id")} DESC LIMIT 1`,
      filterArgs,
    );
    if (pendingRows[0]) return materialize(pendingRows[0]);
  }
  const rows = await queryRaw<any>(
    `SELECT * FROM ${table} WHERE ${filterSql} AND ${q("status")} IN ('success', 'failed', 'timeout')
     ORDER BY ${q("updatedAt")} DESC, CASE WHEN ${q("message")} LIKE '%forward-chain-hop-summary%' THEN 0 ELSE 1 END, ${q("createdAt")} DESC, ${q("id")} DESC LIMIT 10`,
    filterArgs,
  );
  const seenBatches = new Set<string>();
  for (const row of rows) {
    const batchId = String(row.batchId || "");
    if (batchId.startsWith("fc-")) {
      if (seenBatches.has(batchId)) continue;
      seenBatches.add(batchId);
    }
    const result = await materialize(row);
    if (!result || (options.includeActive === false && result.status === "running")) continue;
    return result;
  }
  return undefined;
}

export async function getForwardGroupPrimaryTemplateRule(groupId: number) {
  return ((await getForwardGroupTemplateRules(groupId)) as any[]).find((row) => dbBool(row?.isEnabled, true)) || null;
}

export type ForwardGroupChainProbe = {
  groupId: number;
  fromHostId: number;
  targetIp: string;
  targetPort: number;
  method: LinkProbeMethod;
  hopIndex: number;
  hopCount: number;
  hopLabel: string;
  routeLabel: string;
  runtimeDependent: boolean;
};

type ForwardGroupChainProbeOptions = {
  includeFinalTarget?: boolean;
  templateRule?: any;
  method?: LinkProbeMethod;
  sourcePort?: number;
  listenerPorts?: ReadonlyMap<string, number>;
};

export type ForwardGroupChinaHealthProbe = {
  groupId: number;
  memberId: number;
  fromHostId: number;
  targetIp: string;
  targetPort: number;
  method: "tcp";
  probeType: "china";
  failoverSeconds: number;
  recoverSeconds: number;
};

export type ForwardGroupEntryHealthProbe = {
  groupId: number;
  memberId: number;
  fromHostId: number;
  targetIp: "";
  targetPort: 0;
  method: "self";
  probeType: "entry";
  failoverSeconds: number;
  recoverSeconds: number;
};

export type ForwardGroupProbeTopologyForHost = {
  chainGroups: Array<{ groupId: number; probes: ForwardGroupChainProbe[] }>;
  chinaHealthProbes: ForwardGroupChinaHealthProbe[];
  entryHealthProbes: ForwardGroupEntryHealthProbe[];
};

const forwardChainListenerPort = (listenerPorts: ReadonlyMap<string, number> | undefined, member: any, fallback: number) => {
  const port = Number(listenerPorts?.get(forwardChainListenerKey(member?.id, member?.hostId)) || 0);
  return port > 0 ? port : fallback;
};

async function buildForwardGroupChainProbes(
  groupId: number,
  group: any,
  entryMembers: any[],
  hostById: Map<number, any>,
  options: ForwardGroupChainProbeOptions = {},
) {
  const template = options.templateRule as any;
  const members = sortedMembers(group, true) as any[];
  const hasExternalEntry = entryMembers.length > 0;
  if (members.length < (hasExternalEntry ? 1 : 2)) return [] as ForwardGroupChainProbe[];

  const probes: ForwardGroupChainProbe[] = [];
  const sourcePort = Number(options.sourcePort ?? template?.sourcePort ?? 0);
  const hopProbeMethod: LinkProbeMethod = options.method || (template ? linkProbeMethodForProtocol(template?.protocol) : "connect");
  const hasFinalTarget = !!options.includeFinalTarget && !!template && !!String(template.targetIp || "").trim() && Number(template.targetPort || 0) > 0;
  const hopCount = (hasExternalEntry ? 1 : 0) + Math.max(0, members.length - 1) + (hasFinalTarget ? 1 : 0);
  let hopIndex = 0;

  const pushHopProbe = (fromHostId: number, toHostId: number, targetIp: string, listenerPort: number) => {
    const method: LinkProbeMethod = listenerPort <= 0 && hopProbeMethod === "tcp" ? "connect" : hopProbeMethod;
    const targetPort = listenerPort <= 0 || method === "ping" ? 0 : listenerPort;
    probes.push({
      groupId, fromHostId, targetIp, targetPort, method, hopIndex, hopCount,
      hopLabel: `${hopIndex + 1}/${hopCount} ${fromHostId}->${toHostId}`,
      routeLabel: `${String(hostById.get(fromHostId)?.name || `主机${fromHostId}`)} -> ${String(hostById.get(toHostId)?.name || `主机${toHostId}`)}`,
      runtimeDependent: true,
    });
  };

  if (hasExternalEntry) {
    const firstMember = members[0];
    const firstHostId = Number(firstMember.hostId || 0);
    const targetIp = resolveChainConnectHost(firstMember, hostById.get(firstHostId));
    const firstPort = forwardChainListenerPort(options.listenerPorts, firstMember, sourcePort);
    if (targetIp) {
      for (const entryMember of entryMembers) {
        const entryHostId = Number(entryMember.hostId || 0);
        if (entryHostId) pushHopProbe(entryHostId, firstHostId, targetIp, firstPort);
      }
    }
    hopIndex += 1;
  }
  for (let i = 0; i < members.length - 1; i++) {
    const currentHostId = Number(members[i].hostId || 0);
    const next = members[i + 1];
    const nextHostId = Number(next.hostId || 0);
    const targetIp = resolveChainConnectHost(next, hostById.get(nextHostId));
    if (!currentHostId || !targetIp) continue;
    pushHopProbe(currentHostId, nextHostId, targetIp, forwardChainListenerPort(options.listenerPorts, next, sourcePort));
    hopIndex += 1;
  }
  if (hasFinalTarget) {
    const lastHostId = Number(members[members.length - 1].hostId || 0);
    const targetIp = String(template.targetIp || "").trim();
    const targetPort = Number(template.targetPort || 0);
    if (lastHostId > 0 && targetIp && targetPort > 0) {
      const finalMethod = linkProbeMethodForProtocol(template?.protocol);
      probes.push({
        groupId, fromHostId: lastHostId, targetIp,
        targetPort: finalMethod === "ping" ? 0 : targetPort,
        method: finalMethod, hopIndex, hopCount,
        hopLabel: `${hopIndex + 1}/${hopCount} ${lastHostId}->target`,
        routeLabel: `${hostDisplayLabel(hostById.get(lastHostId), `主机${lastHostId}`)} -> ${await forwardChainTargetLabel(template)}`,
        runtimeDependent: false,
      });
    }
  }
  return probes;
}

export async function getForwardGroupChainProbes(groupId: number, options: ForwardGroupChainProbeOptions = {}) {
  const group = await getForwardGroupById(groupId) as any;
  if (!group || groupModeOf(group) !== "chain") return [] as ForwardGroupChainProbe[];
  const template = options.templateRule || await getForwardGroupPrimaryTemplateRule(groupId) as any;
  const members = sortedMembers(group, true) as any[];
  const entryMembers = await chainEntryMembers(group);
  const listenerPorts = new Map<string, number>();
  if (Number(template?.id || 0) > 0) {
    for (const child of (await getForwardGroupChildRulesForTemplate(Number(template.id))) as any[]) {
      if (dbBool(child?.pendingDelete) || (!options.templateRule && !dbBool(child?.isEnabled, true))) continue;
      const key = forwardChainListenerKey(child?.forwardGroupMemberId, child?.hostId);
      const port = Number(child?.sourcePort || 0);
      if (port > 0 && !listenerPorts.has(key)) listenerPorts.set(key, port);
    }
  }
  const hostIds = uniquePositiveIds([...entryMembers, ...members].map((m) => m.hostId));
  const hostById = new Map((await getHostsByIds(hostIds)).map((h) => [Number(h.id), h]));
  return buildForwardGroupChainProbes(groupId, group, entryMembers, hostById, { ...options, templateRule: template, listenerPorts });
}

export async function getForwardGroupProbeTopologyForHost(hostId: number): Promise<ForwardGroupProbeTopologyForHost> {
  const empty: ForwardGroupProbeTopologyForHost = { chainGroups: [], chinaHealthProbes: [], entryHealthProbes: [] };
  const currentHostId = Number(hostId || 0);
  const db = Number.isInteger(currentHostId) && currentHostId > 0 ? await getDb() : null;
  if (!db) return empty;

  const groupRows = await db.select({
    id: forwardGroups.id, groupMode: forwardGroups.groupMode, entryGroupId: forwardGroups.entryGroupId,
    chinaHealthCheckEnabled: forwardGroups.chinaHealthCheckEnabled, chinaHealthCheckTarget: forwardGroups.chinaHealthCheckTarget,
    failoverSeconds: forwardGroups.failoverSeconds, recoverSeconds: forwardGroups.recoverSeconds, isEnabled: forwardGroups.isEnabled,
  }).from(forwardGroups).where(and(
    eq(forwardGroups.isEnabled, true),
    or(
      eq(forwardGroups.groupMode, "chain"),
      eq(forwardGroups.groupMode, "entry"),
      and(eq(forwardGroups.chinaHealthCheckEnabled, true), or(isNull(forwardGroups.groupMode), notInArray(forwardGroups.groupMode, ["port", "chain", "exit"]))),
    ),
  )).orderBy(...FORWARD_GROUP_ORDER);
  if (groupRows.length === 0) return empty;

  const groupIds = (groupRows as any[]).map((g) => Number(g.id));
  const memberRows = await db.select().from(forwardGroupMembers)
    .where(inArray(forwardGroupMembers.groupId, groupIds))
    .orderBy(asc(forwardGroupMembers.groupId), asc(forwardGroupMembers.priority));
  const tunnelEntryHostById = await loadTunnelEntryHostMap(db, memberRows as any[]);
  const hostIds = uniquePositiveIds([...(memberRows as any[]).map((m) => m?.hostId), ...tunnelEntryHostById.values()]);
  const hostRows = hostIds.length > 0
    ? await db.select({
      id: hosts.id, name: hosts.name, entryIp: hosts.entryIp,
      tunnelEntryIp: hosts.tunnelEntryIp, ipv4: hosts.ipv4, ipv6: hosts.ipv6, ip: hosts.ip,
    }).from(hosts).where(inArray(hosts.id, hostIds))
    : [];
  const hostById = new Map<number, any>((hostRows as any[]).map((h) => [Number(h.id), h]));
  const membersByGroupId = groupRowsByNumberKey(memberRows as any[], (m) => Number(m.groupId || 0));
  const groups = (groupRows as any[]).map((g) => ({ ...g, groupMode: groupModeOf(g), members: membersByGroupId.get(Number(g.id)) || [] }));
  const groupById = new Map(groups.map((g) => [Number(g.id), g]));

  const chainGroupIds = uniquePositiveIds(groups.filter((g) => g.groupMode === "chain").map((g) => g.id));
  const primaryTemplateByGroupId = new Map<number, any>();
  const listenerPortsByTemplateId = new Map<number, Map<string, number>>();
  if (chainGroupIds.length > 0) {
    const templateRows = await db.select({
      id: forwardRules.id, forwardGroupId: forwardRules.forwardGroupId, protocol: forwardRules.protocol,
      sourcePort: forwardRules.sourcePort, targetIp: forwardRules.targetIp, targetPort: forwardRules.targetPort,
    }).from(forwardRules).where(and(
      inArray(forwardRules.forwardGroupId, chainGroupIds),
      sql`COALESCE(${forwardRules.isForwardGroupTemplate}, ${sqlBool(false)}) = ${sqlBool(true)}`,
      sql`COALESCE(${forwardRules.pendingDelete}, ${sqlBool(false)}) = ${sqlBool(false)}`,
      sql`COALESCE(${forwardRules.isEnabled}, ${sqlBool(true)}) = ${sqlBool(true)}`,
    )).orderBy(desc(forwardRules.createdAt));
    for (const row of templateRows as any[]) {
      const gid = Number(row?.forwardGroupId || 0);
      if (gid > 0 && !primaryTemplateByGroupId.has(gid)) primaryTemplateByGroupId.set(gid, row);
    }
    const primaryTemplateIds = uniquePositiveIds(Array.from(primaryTemplateByGroupId.values()).map((r) => r?.id));
    if (primaryTemplateIds.length > 0) {
      const childRows = await db.select({
        forwardGroupRuleId: forwardRules.forwardGroupRuleId, forwardGroupMemberId: forwardRules.forwardGroupMemberId,
        hostId: forwardRules.hostId, sourcePort: forwardRules.sourcePort, isEnabled: forwardRules.isEnabled, pendingDelete: forwardRules.pendingDelete,
      }).from(forwardRules).where(inArray(forwardRules.forwardGroupRuleId, primaryTemplateIds)).orderBy(desc(forwardRules.createdAt));
      for (const child of childRows as any[]) {
        if (dbBool(child?.pendingDelete) || !dbBool(child?.isEnabled, true)) continue;
        const tplId = Number(child?.forwardGroupRuleId || 0);
        const port = Number(child?.sourcePort || 0);
        if (tplId <= 0 || port <= 0) continue;
        let ports = listenerPortsByTemplateId.get(tplId);
        if (!ports) listenerPortsByTemplateId.set(tplId, (ports = new Map()));
        const key = forwardChainListenerKey(child?.forwardGroupMemberId, child?.hostId);
        if (!ports.has(key)) ports.set(key, port);
      }
    }
  }

  const chainGroups: ForwardGroupProbeTopologyForHost["chainGroups"] = [];
  const chinaHealthProbes: ForwardGroupChinaHealthProbe[] = [];
  const entryHealthProbes: ForwardGroupEntryHealthProbe[] = [];
  for (const group of groups) {
    const mode = group.groupMode;
    const failoverSeconds = Math.max(10, Number(group.failoverSeconds || 60));
    const recoverSeconds = Math.max(10, Number(group.recoverSeconds || 120));
    if (mode === "chain") {
      const entryGroup = groupById.get(Number(group.entryGroupId || 0));
      const entryMembers = entryGroup && entryGroup.groupMode === "entry" && dbBool(entryGroup.isEnabled)
        ? sortedMembers(entryGroup, true).filter((m: any) => m.memberType === "host")
        : [];
      const template = primaryTemplateByGroupId.get(Number(group.id)) || null;
      const probes = await buildForwardGroupChainProbes(Number(group.id), group, entryMembers, hostById, {
        templateRule: template,
        listenerPorts: template ? listenerPortsByTemplateId.get(Number(template.id)) : undefined,
      });
      if (probes.some((p) => Number(p.fromHostId) === currentHostId)) chainGroups.push({ groupId: Number(group.id), probes });
      continue;
    }
    if (mode === "entry" && !dbBool(group.chinaHealthCheckEnabled)) {
      for (const member of sortedMembers(group, true) as any[]) {
        if (member.memberType === "host" && Number(member.hostId || 0) === currentHostId) {
          entryHealthProbes.push({
            groupId: Number(group.id), memberId: Number(member.id), fromHostId: currentHostId,
            targetIp: "", targetPort: 0, method: "self", probeType: "entry", failoverSeconds, recoverSeconds,
          });
        }
      }
      continue;
    }
    if (!supportsChinaHealthMode(mode) || !dbBool(group.chinaHealthCheckEnabled)) continue;
    let target;
    try {
      target = normalizeChinaHealthTarget(group.chinaHealthCheckTarget);
    } catch (error) {
      appendPanelLog("warn", `[ForwardGroup] china health target invalid group=${group.id} target=${String(group.chinaHealthCheckTarget || "-")}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const member of sortedMembers(group, true) as any[]) {
      const entryHostId = member.memberType === "host" ? Number(member.hostId || 0) : tunnelEntryHostById.get(Number(member.tunnelId || 0)) || 0;
      if (entryHostId === currentHostId) {
        chinaHealthProbes.push({
          groupId: Number(group.id), memberId: Number(member.id), fromHostId: entryHostId,
          targetIp: target.host, targetPort: target.port, method: "tcp", probeType: "china", failoverSeconds, recoverSeconds,
        });
      }
    }
  }
  return { chainGroups, chinaHealthProbes, entryHealthProbes };
}

export async function getForwardGroupChinaHealthProbesForHost(hostId: number) {
  return (await getForwardGroupProbeTopologyForHost(hostId)).chinaHealthProbes;
}

function healthDecisionWindowPatch(status: string | null | undefined, group: any, now: Date) {
  if (status === "unhealthy") return { failureSince: new Date(now.getTime() - forwardGroupFailoverDelayMs(group)), healthySince: null };
  if (status === "healthy") return { failureSince: null, healthySince: new Date(now.getTime() - forwardGroupRecoverDelayMs(group)) };
  return {};
}

export async function updateForwardGroupMemberChinaHealth(input: {
  groupId: number;
  memberId: number;
  hostId: number;
  latencyMs: number | null;
  isTimeout: boolean;
  healthStatus?: "unknown" | "healthy" | "unhealthy";
}) {
  const group = await getForwardGroupById(Number(input.groupId)) as any;
  if (!group || !dbBool(group.chinaHealthCheckEnabled) || !supportsChinaHealthMode(groupModeOf(group))) return false;
  const member = (group.members || []).find((item: any) => Number(item.id) === Number(input.memberId));
  if (!member || Number(await memberEntryHostId(member)) !== Number(input.hostId)) return false;
  const agentDecision = input.healthStatus === "healthy" || input.healthStatus === "unhealthy" || input.healthStatus === "unknown"
    ? input.healthStatus : null;
  const nextStatus = agentDecision || (input.isTimeout ? "unhealthy" : "healthy");
  const decisionNow = nowDate();
  await (await getDb()).update(forwardGroupMembers).set({
    chinaHealthStatus: nextStatus,
    chinaHealthLatencyMs: nextStatus === "healthy" ? input.latencyMs : null,
    chinaHealthCheckedAt: decisionNow,
    ...healthDecisionWindowPatch(agentDecision, group, decisionNow),
    updatedAt: decisionNow,
  } as any).where(eq(forwardGroupMembers.id, Number(input.memberId)));
  scheduleForwardGroupFailover([Number(input.groupId)]);
  return true;
}

export async function insertForwardGroupEvent(groupId: number, memberId: number | null, type: string, message: string) {
  if (type.startsWith("ddns-")) {
    const truncated = message.slice(0, 500);
    const key = `${groupId}:${memberId ?? "-"}:${type}`;
    if (lastDdnsEventByKey.get(key) === truncated) return;
    setBoundedMapValue(lastDdnsEventByKey, key, truncated, MAX_DDNS_EVENT_KEYS);
    message = truncated;
  }
  const level = type.includes("error") ? "error" : type.includes("skip") ? "warn" : "info";
  appendPanelLog(level, `[DDNS] group=${groupId} member=${memberId ?? "-"} type=${type} ${message}`);
  await insertAndGetId("forward_group_events", { groupId, memberId, type, message: message.slice(0, 500), createdAt: nowDate() });
}

async function hydrateForwardGroupMemberEntryAddresses(members: any[], options: { includePortRange?: boolean } = {}) {
  if (members.length === 0) return [];
  const db = await getDb();
  if (!db) return members;
  const tunnelEntryHostById = await loadTunnelEntryHostMap(db, members);
  const memberHostId = (m: any) => m?.memberType === "host" ? Number(m?.hostId || 0) : tunnelEntryHostById.get(Number(m?.tunnelId || 0)) || 0;
  const hostIds = uniquePositiveIds(members.map(memberHostId));
  const hostRows = hostIds.length > 0
    ? await db.select({
      id: hosts.id, name: hosts.name, entryIp: hosts.entryIp, ipv4: hosts.ipv4, ipv6: hosts.ipv6, ip: hosts.ip,
      tunnelEntryIp: hosts.tunnelEntryIp, ddnsEnabled: hosts.ddnsEnabled, ddnsDomain: hosts.ddnsDomain,
      isOnline: hosts.isOnline, trafficFailoverEnabled: hosts.trafficFailoverEnabled,
      trafficFailoverExcluded: hosts.trafficFailoverExcluded, trafficLimit: hosts.trafficLimit, lastHeartbeat: hosts.lastHeartbeat,
      ...(options.includePortRange ? { portRangeStart: hosts.portRangeStart, portRangeEnd: hosts.portRangeEnd } : {}),
    }).from(hosts).where(inArray(hosts.id, hostIds))
    : [];
  const hostById = new Map((hostRows as any[]).map((h) => [Number(h.id), h]));
  return members.map((member) => {
    const hostId = memberHostId(member);
    const host = hostById.get(hostId);
    return {
      ...member,
      entryAddress: entryAddressForHost(host),
      host: host ? {
        ...host,
        isOnline: !!host.isOnline && isFreshHostHeartbeat(host.lastHeartbeat) && !isPresenceCapableHostConfirmedOffline(hostId),
      } : null,
    };
  });
}

export async function memberDdnsValue(member: any, recordType: ForwardGroupRecordType) {
  const hostId = await memberEntryHostId(member);
  return hostId > 0 ? forwardGroupDdnsHostValue(await getHostById(hostId), recordType) : "";
}

function forwardGroupDdnsSelectionSignature(group: any) {
  return JSON.stringify([
    groupModeOf(group), dbBool(group?.isEnabled), String(group?.domain || ""),
    normalizeForwardGroupRecordType(group?.recordType), Number(group?.activeMemberId || 0), group?.ddnsAutoResolveEnabled,
    (group?.members || []).map((m: any) => [
      Number(m.id), m.memberType, Number(m.hostId || 0), Number(m.tunnelId || 0), dbBool(m.isEnabled), Number(m.priority || 0),
    ]).sort((a: any[], b: any[]) => Number(a[0]) - Number(b[0])),
  ]);
}

export async function forwardGroupDdnsSelectionStillCurrent(group: any) {
  const latest = await getForwardGroupById(Number(group?.id || 0)).catch(() => null);
  return !!latest && forwardGroupDdnsSelectionSignature(latest) === forwardGroupDdnsSelectionSignature(group);
}

export async function failoverAgentSelectionStillCurrent(group: any, active: any, next: any) {
  const latest = await getForwardGroupById(Number(group?.id || 0)).catch(() => null) as any;
  if (!latest || forwardGroupDdnsSelectionSignature(latest) !== forwardGroupDdnsSelectionSignature(group)) return false;
  const enabledMemberIds = new Set((latest.members || []).filter((m: any) => dbBool(m?.isEnabled)).map((m: any) => Number(m.id || 0)));
  if ((active && !enabledMemberIds.has(Number(active.id || 0))) || (next && !enabledMemberIds.has(Number(next.id || 0)))) return false;
  if (active && !(await memberAgentSelectionStillCurrent(active))) return false;
  if (next && !(await memberAgentSelectionStillCurrent(next))) return false;
  if (next && Number(next.id || 0) !== Number(active?.id || 0) && !(await resolveMemberAgentLiveness(next)).available) return false;
  return true;
}

export async function updateForwardGroupMemberAgentHealth(input: {
  groupId: number;
  memberId: number;
  hostId: number;
  healthStatus: "unknown" | "healthy" | "unhealthy";
}) {
  const group = await getForwardGroupById(Number(input.groupId)) as any;
  if (!group || groupModeOf(group) !== "entry" || dbBool(group.chinaHealthCheckEnabled)) return false;
  const member = (group.members || []).find((item: any) => Number(item.id) === Number(input.memberId));
  if (!member || member.memberType !== "host" || Number(member.hostId || 0) !== Number(input.hostId)) return false;
  const checkedAt = nowDate();
  await (await getDb()).update(forwardGroupMembers).set({
    healthStatus: input.healthStatus,
    lastCheckedAt: checkedAt,
    ...healthDecisionWindowPatch(input.healthStatus, group, checkedAt),
    updatedAt: checkedAt,
  } as any).where(eq(forwardGroupMembers.id, Number(input.memberId)));
  scheduleForwardGroupFailover([Number(input.groupId)]);
  return true;
}

export async function firstAvailableResolvableMember(members: any[], group: any, recordType: ForwardGroupRecordType) {
  const chinaHealthEnabled = dbBool(group?.chinaHealthCheckEnabled);
  const now = Date.now();
  const failoverMs = forwardGroupFailoverDelayMs(group);
  const activeMemberId = Number(group?.activeMemberId || 0);
  let pendingChinaHealth = false;
  for (const member of members) {
    if (!dbBool(member?.isEnabled, true)) continue;
    const value = await memberDdnsValue(member, recordType).catch(() => "");
    if (!value) continue;
    const liveness = await resolveMemberAgentLiveness(member, now);
    if (liveness.trafficExcluded) continue;
    if (!liveness.available) {
      const failoverAt = (liveness.failureSince?.getTime() || now) + failoverMs;
      if (Number(member.id || 0) === activeMemberId && now < failoverAt) {
        return {
          member: { ...member, agentLivenessSignature: liveness.signature },
          value, pendingChinaHealth, agentFailurePending: true, agentLivenessRecheckAt: failoverAt,
        };
      }
      continue;
    }
    if (chinaHealthEnabled) {
      const state = agentHealthSampleIsCurrent(liveness, member.chinaHealthCheckedAt) ? forwardGroupChinaHealthStateAt(member, now) : "pending";
      if (state === "pending") { pendingChinaHealth = true; continue; }
      if (state !== "healthy") continue;
    }
    return {
      member: { ...member, agentLivenessSignature: liveness.signature },
      value, pendingChinaHealth, agentFailurePending: false, agentLivenessRecheckAt: null,
    };
  }
  return { member: null, value: "", pendingChinaHealth, agentFailurePending: false, agentLivenessRecheckAt: null };
}

export async function validateForwardGroupRecordMembers(group: any, members: ForwardGroupMemberInput[] | any[]) {
  const mode = groupModeOf(group);
  if (mode !== "failover" && mode !== "entry") return;
  const recordType = normalizeForwardGroupRecordType((group as any)?.recordType);
  const missing: string[] = [];
  for (const member of members || []) {
    if (!dbBool(member?.isEnabled, true)) continue;
    if (await memberDdnsValue(member, recordType).catch(() => "")) continue;
    const entity = member.memberType === "host"
      ? await getHostById(Number(member.hostId)).catch(() => null)
      : await getTunnelById(Number(member.tunnelId)).catch(() => null);
    missing.push(String((entity as any)?.name || (member.memberType === "host" ? `主机 #${member.hostId}` : `隧道 #${member.tunnelId}`)));
  }
  if (missing.length > 0) {
    throw new Error(`${mode === "entry" ? "入口组" : "转发组"}使用 ${recordType} 记录时，所有启用成员都需要配置${recordTypeRequirementLabel(recordType)}：${missing.slice(0, 5).join("、")}`);
  }
}

async function targetHostIdForMember(member: ForwardGroupMemberInput) {
  if (member.memberType === "host") {
    if (!member.hostId) throw new Error("Forward group member host is required");
    const host = await getHostById(Number(member.hostId));
    if (!host) throw new Error("Host does not exist");
    return Number(host.id);
  }
  if (!member.tunnelId) throw new Error("Forward group member tunnel is required");
  const tunnel = await getTunnelById(Number(member.tunnelId));
  if (!tunnel) throw new Error("Tunnel does not exist");
  if (tunnel.connectionDirection === "reverse") throw new Error("反向隧道暂不支持加入转发组");
  return Number(tunnel.entryHostId);
}

async function memberEntryHostId(member: any, resources?: ForwardGroupSyncResources) {
  if (member.memberType === "host") return Number(member.hostId || 0);
  if (member.memberType !== "tunnel") return 0;
  const tunnel = resources ? resources.tunnels.get(Number(member.tunnelId)) : await getTunnelById(Number(member.tunnelId));
  return Number(tunnel?.entryHostId || 0);
}

export async function getForwardGroupDefaultHostId(groupId: number) {
  const group = await getForwardGroupById(groupId);
  if (!group) throw new Error("Forward group does not exist");
  return defaultHostIdForGroup(group);
}

export async function getForwardGroupRuleForSelfTest(template: any, group: any) {
  if (!group || !dbBool(group.isEnabled)) throw new Error("转发组不存在或已停用");
  if (!["port", "failover"].includes(groupModeOf(group))) throw new Error("此转发组不支持单入口链路测试");
  const members = forwardGroupRouteMembers(group);
  const activeMemberId = Number(group.activeMemberId || 0);
  const candidates = activeMemberId > 0 ? members.filter((m) => Number(m.id) === activeMemberId) : group.domain ? [] : members;
  const children = await getForwardGroupChildRulesForTemplate(Number(template.id)) as any[];
  for (const member of candidates) {
    const liveness = await resolveMemberAgentLiveness(member);
    if (!liveness.available) continue;
    const tunnelId = member.memberType === "tunnel" ? Number(member.tunnelId || 0) : 0;
    const child = children.find((r) => !dbBool(r.pendingDelete) && dbBool(r.isEnabled)
      && Number(r.forwardGroupId) === Number(group.id) && Number(r.forwardGroupMemberId) === Number(member.id)
      && Number(r.hostId) === liveness.hostId && Number(r.tunnelId || 0) === tunnelId);
    if (child) return { rule: child, memberId: Number(member.id), groupId: Number(group.id) };
  }
  throw new Error("转发组当前没有可测试的活动入口，请等待故障切换完成后重试");
}

async function defaultHostIdForGroup(group: any, metadataOnly = false) {
  const groupMode = groupModeOf(group);
  if (isCollectionGroupMode(groupMode)) throw new Error("Entry/exit groups cannot be used directly as forwarding rules");
  const members = sortedMembers(group);
  const ordered = [
    ...(groupMode === "chain" ? await chainEntryMembers(group, metadataOnly) : []),
    ...members.filter((m: any) => dbBool(m?.isEnabled)),
    ...members,
  ];
  for (const member of ordered) {
    const hostId = await memberEntryHostId(member);
    if (hostId) return hostId;
  }
  if (metadataOnly) return 0;
  throw new Error("Forward group has no valid entry agent");
}

async function syncTemplateHostReferences(group: any, templates: any[]) {
  if (templates.length === 0) return;
  const groupId = Number(group.id);
  const hostId = await defaultHostIdForGroup(group, true);
  if (!hostId) return;
  const desiredForwardType = groupModeOf(group) === "port" ? normalizeRuntimeForwardType((group as any)?.forwardType) : null;
  const changed = templates.filter((r) => Number(r.hostId) !== hostId || (desiredForwardType !== null && normalizeRuntimeForwardType(r.forwardType) !== desiredForwardType));
  if (changed.length === 0) return;
  const patch: Record<string, unknown> = { hostId, updatedAt: nowDate(), ...(desiredForwardType !== null ? { forwardType: desiredForwardType } : {}) };
  await (await getDb()).update(forwardRules).set(patch as any).where(and(
    inArray(forwardRules.id, changed.map((r) => Number(r.id))),
    eq(forwardRules.forwardGroupId, groupId),
    eq(forwardRules.isForwardGroupTemplate, true),
    eq(forwardRules.pendingDelete, false),
  ));
  for (const rule of changed) {
    rule.hostId = hostId;
    if (desiredForwardType !== null) rule.forwardType = desiredForwardType;
  }
  appendPanelLog("info", `[ForwardGroup] template references synchronized group=${groupId} host=${hostId}${desiredForwardType ? ` forwardType=${desiredForwardType}` : ""} count=${changed.length}`);
}

export async function repairForwardGroupTemplateHostReferencesForHost(hostId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const rows = await db.selectDistinct({ groupId: forwardRules.forwardGroupId }).from(forwardRules).where(and(
    eq(forwardRules.hostId, hostId), eq(forwardRules.isForwardGroupTemplate, true),
    eq(forwardRules.pendingDelete, false), isNotNull(forwardRules.forwardGroupId),
  ));
  for (const row of rows) {
    const groupId = Number(row.groupId);
    await withKeyedTaskLock(`forward-group-sync:${groupId}`, async () => {
      const group = await getForwardGroupById(groupId);
      if (group && !isCollectionGroupMode(groupModeOf(group))) {
        await syncTemplateHostReferences(group, await getForwardGroupTemplateRules(groupId) as any[]);
      }
    });
  }
}

export async function getForwardGroupRuleEntryHostIds(groupId: number) {
  const group = await getForwardGroupById(groupId);
  if (!group) throw new Error("Forward group does not exist");
  const members = sortedMembers(group);
  const groupMode = groupModeOf(group);
  const chainEntries = groupMode === "chain" ? await chainEntryMembers(group) : [];
  const portMembers = groupMode === "chain"
    ? (chainEntries.length > 0 ? chainEntries : members.filter((m: any) => dbBool(m?.isEnabled)).slice(0, 1))
    : members;
  const hostIds = await Promise.all(portMembers.filter((m: any) => dbBool(m?.isEnabled, true)).map((m: any) => memberEntryHostId(m)));
  return uniquePositiveIds(hostIds).sort((a, b) => a - b);
}

async function existingChildRule(templateRuleId: number, memberId: number, hostId?: number | null) {
  const conds: any[] = [
    eq(forwardRules.forwardGroupRuleId, templateRuleId),
    eq(forwardRules.forwardGroupMemberId, memberId),
    eq(forwardRules.pendingDelete, false),
  ];
  if (hostId) conds.push(eq(forwardRules.hostId, Number(hostId)));
  return (await (await getDb()).select().from(forwardRules).where(and(...conds)).limit(1))[0];
}

const isPortUsedOnHostForGroupChild = (hostId: number, sourcePort: number, ignoreRuleIds: number[], protocol?: unknown) =>
  isPortUsedOnHost(hostId, sourcePort, ignoreRuleIds, protocol, undefined, false);

async function entryPortPolicyForMember(member: any, resources?: ForwardGroupSyncResources): Promise<{ hostId: number; policy: PortPolicy }> {
  if (member.memberType === "tunnel") {
    const tunnel = resources ? resources.tunnels.get(Number(member.tunnelId)) : await getTunnelById(Number(member.tunnelId));
    if (!tunnel) throw new Error("Tunnel does not exist");
    const entryHost = await syncHostById(Number((tunnel as any).entryHostId || 0), resources);
    if (!entryHost) throw new Error("Tunnel entry host does not exist");
    return {
      hostId: Number((tunnel as any).entryHostId || 0),
      policy: combineHostPortPolicyWithRange(entryHost as any, (tunnel as any).portRangeStart, (tunnel as any).portRangeEnd),
    };
  }
  const host = await syncHostById(Number(member.hostId), resources);
  if (!host) throw new Error("Host does not exist");
  return { hostId: Number(host.id || 0), policy: portPolicyFrom(host as any) };
}

function intersectPolicyWithGroupRange(policy: PortPolicy, group: any): PortPolicy {
  return group ? combinePortPolicies(policy, portPolicyFrom({ portRangeStart: group.portRangeStart, portRangeEnd: group.portRangeEnd })) : policy;
}

async function assertEntryPortAllowed(member: any, sourcePort: number, resources?: ForwardGroupSyncResources, group?: any) {
  const policy = intersectPolicyWithGroupRange((await entryPortPolicyForMember(member, resources)).policy, group);
  if (!isPortAllowedByPolicy(sourcePort, policy)) throw new PortEntryConfigurationError(portPolicyErrorMessage(policy, "入口端口"));
}

function candidatePortsForGroup(policy: PortPolicy) {
  if (policy.denyAll) return [];
  const ports: number[] = [];
  const seen = new Set<number>();
  const addRange = (start: number, end: number) => {
    for (let p = start; p <= end; p++) if (!seen.has(p)) { seen.add(p); ports.push(p); }
  };
  const restricted = (policy.rangeStart !== null && policy.rangeEnd !== null) || (policy.ranges?.length || 0) > 0 || policy.allowlist.length > 0;
  if (!restricted) {
    addRange(10000, 65535);
    return ports;
  }
  if (policy.rangeStart !== null && policy.rangeEnd !== null) addRange(policy.rangeStart, policy.rangeEnd);
  for (const range of policy.ranges || []) addRange(range.start, range.end);
  for (const port of policy.allowlist) if (!seen.has(port)) { seen.add(port); ports.push(port); }
  return ports.filter((port) => isPortAllowedByPolicy(port, policy));
}

async function resolveGroupForPortAllocation(groupId: number) {
  const group = await getForwardGroupById(groupId);
  if (!group) throw new Error("Forward group does not exist");
  const members = sortedMembers(group, true);
  if (members.length === 0) throw new Error("Forward group has no enabled members");
  const groupMode = groupModeOf(group);
  if (isCollectionGroupMode(groupMode)) throw new Error("Entry/exit groups cannot be used directly as forwarding rules");
  const entryMembers = groupMode === "chain" ? await chainEntryMembers(group) : [];
  if (groupMode === "chain" && (members.length < (entryMembers.length > 0 ? 1 : 2) || members.length > MAX_FORWARD_GROUP_MEMBERS)) {
    throw new Error(entryMembers.length > 0 ? `Port forwarding chain requires 1-${MAX_FORWARD_GROUP_MEMBERS} enabled hosts` : "Port forwarding chain requires at least two enabled hosts");
  }
  const targetMembers = groupMode === "chain" ? (entryMembers.length > 0 ? entryMembers : members.slice(0, 1)) : members;
  return { group, members, groupMode, entryMembers, targetMembers };
}

async function throwGroupPortUsedError(hostId: number, sourcePort: number, protocol?: unknown): Promise<never> {
  if (isHostPortExternallyOccupied(hostId, sourcePort, protocol)) {
    const entryHost = await getHostById(hostId);
    throw new Error(`入口主机 ${(entryHost as any)?.name || `#${hostId}`} 的端口 ${sourcePort} 已被主机上的其他服务或 Agent 占用`);
  }
  throw new Error(`Entry agent port ${sourcePort} is already used`);
}

export async function getForwardGroupEntryPortPolicy(groupId: number): Promise<PortPolicy> {
  const { group, targetMembers } = await resolveGroupForPortAllocation(groupId);
  let policy = portPolicyFrom(null);
  for (const member of targetMembers) {
    const entry = await entryPortPolicyForMember(member);
    if (!entry.hostId) throw new Error("Forward group member has no valid entry agent");
    policy = combinePortPolicies(policy, entry.policy);
  }
  return intersectPolicyWithGroupRange(policy, group);
}

export async function findAvailableForwardGroupPort(
  groupId: number,
  excludeTemplateRuleId?: number | null,
  allowedRange?: { start: number; end: number; ranges?: Array<{ start: number; end: number }> } | null,
  protocol?: unknown,
  unavailablePorts: Iterable<number> = [],
  options?: { sequential?: boolean; preferExcludePorts?: Iterable<number> },
) {
  const { group, members, groupMode, entryMembers, targetMembers } = await resolveGroupForPortAllocation(groupId);
  const excludedChildRuleIds = excludeTemplateRuleId
    ? uniquePositiveIds((await getForwardGroupChildRulesForTemplate(Number(excludeTemplateRuleId))).map((r: any) => r.id))
    : [];
  const entries: Array<{ hostId: number; ignoreRuleIds: number[] }> = [];
  let policy = portPolicyFrom(null);

  for (const member of targetMembers) {
    const entry = await entryPortPolicyForMember(member);
    if (!entry.hostId) throw new Error("Forward group member has no valid entry agent");
    const childMemberId = groupMode === "chain" && entryMembers.length > 0 ? Number(members[0]?.id || 0) : Number(member.id);
    const existing = excludeTemplateRuleId ? await existingChildRule(Number(excludeTemplateRuleId), childMemberId, entry.hostId) : null;
    entries.push({
      hostId: entry.hostId,
      ignoreRuleIds: [Number(excludeTemplateRuleId || 0), ...excludedChildRuleIds, Number(existing?.id || 0)].filter(Boolean),
    });
    policy = combinePortPolicies(policy, entry.policy);
  }
  policy = intersectPolicyWithGroupRange(policy, group);
  if (allowedRange) {
    policy = combinePortPolicies(policy, portPolicyFrom(
      allowedRange.ranges?.length ? { portRanges: allowedRange.ranges } : { portRangeStart: allowedRange.start, portRangeEnd: allowedRange.end },
    ));
  }
  const candidates = candidatePortsForGroup(policy);
  if (candidates.length === 0) return null;

  const usedPortSets = await Promise.all(entries.map((e) => getUsedPortsOnHost(e.hostId, e.ignoreRuleIds, protocol, undefined, false)));
  const unavailable = new Set(uniquePositiveIds(unavailablePorts));
  const preferredExcluded = new Set(uniquePositiveIds(options?.preferExcludePorts));
  const dbConn = await getDb();
  if (dbConn) {
    const entryHostIds = uniquePositiveIds(entries.map((e) => e.hostId));
    const ignoreSet = new Set(uniquePositiveIds([...entries.flatMap((e) => e.ignoreRuleIds), excludeTemplateRuleId]));
    const disabledRows = await dbConn.select({
      id: forwardRules.id, forwardGroupRuleId: forwardRules.forwardGroupRuleId, port: forwardRules.sourcePort,
    }).from(forwardRules).where(and(
      eq(forwardRules.isEnabled, false),
      eq(forwardRules.pendingDelete, false),
      entryHostIds.length > 0 ? or(eq(forwardRules.forwardGroupId, groupId), inArray(forwardRules.hostId, entryHostIds)) : eq(forwardRules.forwardGroupId, groupId),
    ));
    for (const row of disabledRows as any[]) {
      const rid = Number(row.id || 0);
      const tplId = Number(row.forwardGroupRuleId || 0);
      const port = Number(row.port);
      if (!ignoreSet.has(rid) && !(tplId > 0 && ignoreSet.has(tplId)) && Number.isInteger(port) && port > 0 && port <= 65535) {
        preferredExcluded.add(port);
      }
    }
  }

  const isAvailable = (port: number, skipPreferred = false) =>
    !unavailable.has(port) && (!skipPreferred || !preferredExcluded.has(port)) && usedPortSets.every((s) => !s.has(port));
  const pickPort = (skipPreferred: boolean, tryRandom: boolean) => {
    if (tryRandom) {
      for (let i = 0; i < Math.min(120, candidates.length); i++) {
        const port = candidates[Math.floor(Math.random() * candidates.length)];
        if (isAvailable(port, skipPreferred)) return port;
      }
    }
    return candidates.find((port) => isAvailable(port, skipPreferred)) ?? null;
  };
  const tryRandom = !(options?.sequential ?? true);
  return (preferredExcluded.size > 0 ? pickPort(true, tryRandom) : null) ?? pickPort(false, tryRandom);
}

export async function validateForwardGroupRuleConfig(groupId: number, config: ForwardGroupRuleConfig) {
  const group = await getForwardGroupById(groupId);
  if (!group) throw new Error("Forward group does not exist");
  if (!(await forwardGroupRuntimeDependenciesEnabled(group))) throw new Error("转发资源未启用或关联入口组已停用");
  const sourcePort = Number(config.sourcePort || 0);
  const protocol = normalizeRuleProtocol(config.protocol);
  if (!Number.isInteger(sourcePort) || sourcePort < 1 || sourcePort > 65535) throw new Error("Forward group entry port must be 1-65535");
  const members = sortedMembers(group);
  if (members.length === 0) throw new Error("Forward group has no members");
  const groupMode = groupModeOf(group);
  if (isCollectionGroupMode(groupMode)) throw new Error("Entry/exit groups cannot be used directly as forwarding rules");
  if (groupMode === "port") assertPortGroupMembers(group.groupType, members);

  const enabledMembers = members.filter((m: any) => dbBool(m?.isEnabled));
  const chainEntries = groupMode === "chain" ? await chainEntryMembers(group) : [];
  if (groupMode === "chain") {
    const hasExternalEntry = chainEntries.length > 0;
    if (String((group as any).groupType || "host") !== "host") throw new Error("Port forwarding chain only supports host members");
    assertChainMemberCount(enabledMembers.length, hasExternalEntry, true);
    for (const [index, member] of enabledMembers.entries()) {
      if (member.memberType !== "host") throw new Error("Port forwarding chain only supports host members");
      const host = await getHostById(Number(member.hostId));
      if (!host) throw new Error("Host does not exist");
      if (index === 0 && !hasExternalEntry) {
        if (!entryAddressForHost(host)) throw new Error("Port forwarding chain entry host has no entry address");
      } else if (!resolveChainConnectHost(member, host)) {
        throw new Error("Port forwarding chain host has no usable connect address");
      }
    }
    const chainHostIds = new Set(enabledMembers.map((m: any) => Number(m.hostId || 0)));
    for (const entryMember of chainEntries) {
      const host = await getHostById(Number(entryMember.hostId));
      if (!host || !entryAddressForHost(host)) throw new Error("Entry group host has no entry address");
      if (chainHostIds.has(Number(entryMember.hostId || 0))) throw new Error("Entry group host cannot also be used inside the port forwarding chain");
    }
  }

  const portCheckMembers = groupMode === "chain" ? (chainEntries.length > 0 ? chainEntries : enabledMembers.slice(0, 1)) : members;
  const firstChainMember = groupMode === "chain" ? enabledMembers[0] || null : null;
  const excludedChildRuleIds = config.excludeTemplateRuleId
    ? uniquePositiveIds((await getForwardGroupChildRulesForTemplate(Number(config.excludeTemplateRuleId))).map((r: any) => r.id))
    : [];
  const portEntryHosts: any[] = [];
  for (const member of portCheckMembers) {
    if (!dbBool(member?.isEnabled)) continue;
    const hostId = await memberEntryHostId(member);
    if (!hostId) throw new Error("Forward group member has no valid entry agent");
    await assertEntryPortAllowed(member, sourcePort, undefined, group);
    if (groupMode === "port") {
      const host = await getHostById(hostId);
      if (host) portEntryHosts.push(host);
    }
    const childMemberId = groupMode === "chain" && chainEntries.length > 0 && firstChainMember ? Number(firstChainMember.id) : Number(member.id);
    const existing = config.excludeTemplateRuleId ? await existingChildRule(Number(config.excludeTemplateRuleId), childMemberId, hostId) : null;
    const used = await isPortUsedOnHostForGroupChild(
      hostId, sourcePort, [Number(config.excludeTemplateRuleId || 0), ...excludedChildRuleIds, Number(existing?.id || 0)].filter(Boolean), protocol,
    );
    if (used) await throwGroupPortUsedError(hostId, sourcePort, protocol);
  }
  const toolMessage = missingPortForwardToolMessage(portForwardToolPreflight(portEntryHosts, group.forwardType), group.forwardType);
  if (toolMessage) throw new MissingPortForwardToolError(toolMessage);
  return group;
}

export function filterForwardGroupFieldsForUse(
  groups: any[],
  accessScope?: {
    hostIds: ReadonlySet<number>;
    tunnelIds: ReadonlySet<number>;
    groupHostIds?: ReadonlyMap<number, ReadonlySet<number>>;
    groupTunnelIds?: ReadonlyMap<number, ReadonlySet<number>>;
  },
  callerUserId?: number,
) {
  const scopedUserId = Math.floor(Number(callerUserId || 0));
  const projectGroupRuntime = (group: any) => {
    if (!Array.isArray(group.ruleRuntimeStatuses)) {
      return {
        templateRuleCount: group.templateRuleCount !== undefined ? 0 : undefined,
        runtimeStatus: group.runtimeStatus,
        runtimeExpectedRuleCount: group.runtimeExpectedRuleCount,
        runtimeConfiguredRuleCount: group.runtimeConfiguredRuleCount,
        runtimeRunningRuleCount: group.runtimeRunningRuleCount,
        runtimeFailedRuleCount: group.runtimeFailedRuleCount,
        ruleRuntimeStatuses: undefined,
      };
    }
    const scopedRuleStatuses = scopedUserId > 0
      ? group.ruleRuntimeStatuses.filter((item: any) => Number(item?.userId || 0) === scopedUserId).map(({ userId: _u, ...s }: any) => s)
      : [];
    const groupDisabled = !dbBool(group.isEnabled, true);
    const active = scopedRuleStatuses.filter((s: any) => s.status !== "disabled");
    const sum = (list: any[], key: string) => list.reduce((acc, s) => acc + Number(s[key] || 0), 0);
    const runtimeConfiguredRuleCount = sum(groupDisabled || active.length === 0 ? scopedRuleStatuses : active, "configuredRuleCount");
    if (groupDisabled || active.length === 0) {
      return {
        templateRuleCount: scopedRuleStatuses.length,
        runtimeStatus: (groupDisabled ? "disabled" : "idle") as "disabled" | "idle",
        runtimeExpectedRuleCount: 0, runtimeConfiguredRuleCount,
        runtimeRunningRuleCount: 0, runtimeFailedRuleCount: 0,
        ruleRuntimeStatuses: scopedRuleStatuses,
      };
    }
    const runtimeExpectedRuleCount = sum(active, "expectedRuleCount");
    const runtimeRunningRuleCount = sum(active, "runningRuleCount");
    return {
      templateRuleCount: scopedRuleStatuses.length,
      runtimeStatus: (runtimeExpectedRuleCount > 0 && active.every((i: any) => i.status === "running")
        ? "running" : runtimeRunningRuleCount > 0 ? "degraded" : "pending") as "running" | "degraded" | "pending",
      runtimeExpectedRuleCount,
      runtimeConfiguredRuleCount,
      runtimeRunningRuleCount,
      runtimeFailedRuleCount: Math.max(0, runtimeExpectedRuleCount - runtimeRunningRuleCount),
      ruleRuntimeStatuses: scopedRuleStatuses,
    };
  };
  const memberVisible = (group: any, member: any) => {
    if (!accessScope) return true;
    const gid = Number(group?.id || 0);
    const gh = accessScope.groupHostIds?.get(gid);
    const gt = accessScope.groupTunnelIds?.get(gid);
    const isTunnel = member?.memberType === "tunnel";
    return (gh || gt)
      ? !!(isTunnel ? gt?.has(Number(member.tunnelId || 0)) : gh?.has(Number(member.hostId || 0)))
      : (isTunnel ? accessScope.tunnelIds.has(Number(member.tunnelId || 0)) : accessScope.hostIds.has(Number(member.hostId || 0)));
  };
  const memberHostVisible = (group: any, member: any) => {
    if (!accessScope) return true;
    const hostId = Number(member?.host?.id || member?.hostId || 0);
    return accessScope.hostIds.has(hostId) || !!accessScope.groupHostIds?.get(Number(group?.id || 0))?.has(hostId);
  };
  return groups.map((group: any) => ({
    id: group.id, name: group.name, remark: group.remark || null, groupType: group.groupType,
    groupMode: groupModeOf(group), exitStrategy: normalizeExitGroupStrategy(group.exitStrategy),
    entryGroupId: group.entryGroupId ?? null, forwardType: group.forwardType, domain: group.domain, recordType: group.recordType,
    rateLimitMbps: Math.max(0, Math.floor(Number(group.rateLimitMbps || 0))), trafficMultiplier: group.trafficMultiplier,
    portRangeStart: group.portRangeStart ?? null, portRangeEnd: group.portRangeEnd ?? null,
    failoverSeconds: group.failoverSeconds, recoverSeconds: group.recoverSeconds,
    chinaHealthCheckEnabled: dbBool(group.chinaHealthCheckEnabled), chinaHealthCheckTarget: group.chinaHealthCheckTarget || null,
    telegramSwitchNotifyEnabled: !!group.telegramSwitchNotifyEnabled, ddnsAutoResolveEnabled: group.ddnsAutoResolveEnabled !== false,
    autoFailback: group.autoFailback, isEnabled: dbBool(group.isEnabled, true),
    lastStatus: group.lastStatus, lastDdnsValue: group.lastDdnsValue, lastFailoverAt: group.lastFailoverAt, lastRecoverAt: group.lastRecoverAt,
    ...projectGroupRuntime(group),
    availability: group.availability ?? null,
    members: (group.members || []).filter((m: any) => memberVisible(group, m)).map((m: any) => {
      const hostVisible = memberHostVisible(group, m);
      return {
        id: m.id, groupId: m.groupId, memberType: m.memberType, hostId: m.hostId ?? null, tunnelId: m.tunnelId ?? null,
        connectHost: hostVisible ? m.connectHost ?? null : null, entryAddress: hostVisible ? m.entryAddress ?? null : null,
        healthStatus: m.healthStatus, lastLatencyMs: m.lastLatencyMs,
        chinaHealthStatus: m.chinaHealthStatus, chinaHealthLatencyMs: m.chinaHealthLatencyMs, chinaHealthCheckedAt: m.chinaHealthCheckedAt,
        priority: m.priority, isEnabled: dbBool(m.isEnabled, true),
        host: m.host && hostVisible ? {
          id: m.host.id, name: m.host.name, ip: m.host.ip, ipv4: m.host.ipv4, ipv6: m.host.ipv6,
          entryIp: m.host.entryIp, tunnelEntryIp: m.host.tunnelEntryIp, ddnsEnabled: m.host.ddnsEnabled, ddnsDomain: m.host.ddnsDomain,
          isOnline: !!m.host.isOnline, lastHeartbeat: m.host.lastHeartbeat ?? null,
          ...(m.host.portRangeStart !== undefined ? { portRangeStart: m.host.portRangeStart ?? null } : {}),
          ...(m.host.portRangeEnd !== undefined ? { portRangeEnd: m.host.portRangeEnd ?? null } : {}),
        } : null,
      };
    }),
  }));
}

async function refreshRuleEndpoints(rule: any, reason: string) {
  if (!rule) return;
  const hostId = Number(rule.hostId);
  const tunnel = (rule as any).tunnelId ? await getTunnelById(Number((rule as any).tunnelId)) : null;
  const entryHostId = Number(tunnel?.entryHostId || 0);
  const exitHostId = Number(tunnel?.exitHostId || 0);
  await afterDatabaseCommit(() => {
    const push = (id: number, tag: string) => {
      invalidateAgentDesiredStateCache(id);
      pushAgentRefresh(id, tag, { urgent: true });
    };
    push(hostId, reason);
    if (entryHostId > 0) push(entryHostId, `${reason}-entry`);
    if (exitHostId > 0) push(exitHostId, `${reason}-exit`);
  });
}

async function refreshForwardChainRuntime(groupId: number, reason: string) {
  const group = await getForwardGroupById(groupId);
  if (!group || groupModeOf(group) !== "chain") return;
  const memberHostIds = await Promise.all((sortedMembers(group, true) as any[]).map((m) => memberEntryHostId(m).catch(() => 0)));
  const hostIds = uniquePositiveIds([
    ...(await chainEntryMembers(group)).map((m: any) => m?.hostId),
    ...memberHostIds,
    ...((await getForwardGroupChildRules(groupId)) as any[]).map((r) => r?.hostId),
  ]);
  for (const hostId of hostIds) {
    invalidateAgentDesiredStateCache(hostId);
    pushAgentRefresh(hostId, `${reason}-chain-${groupId}`, { urgent: true });
  }
  if (hostIds.length > 0) appendPanelLog("info", `[ForwardChain] refresh group=${groupId} reason=${reason} hosts=${hostIds.join(",")}`);
}

async function forwardGroupRuntimeDependenciesEnabled(group: any) {
  if (!dbBool(group?.isEnabled)) return false;
  const mode = groupModeOf(group);
  const entryGroupId = Number(group?.entryGroupId || 0);
  if ((mode !== "chain" && mode !== "port") || entryGroupId <= 0) return true;
  const entryGroup = await getForwardGroupById(entryGroupId) as any;
  return dbBool(entryGroup?.isEnabled) && groupModeOf(entryGroup) === "entry";
}

async function refreshControlledForwardRules(rules: any[], reason: string) {
  const nonTemplates = rules.filter((r) => !r?.isForwardGroupTemplate);
  const hostIds = uniquePositiveIds(nonTemplates.map((r) => r?.hostId));
  const tunnelIds = uniquePositiveIds(nonTemplates.map((r) => r?.tunnelId));
  await afterDatabaseCommit(async () => {
    for (const hostId of hostIds) pushAgentRefresh(hostId, reason, { urgent: true });
    for (const tunnelId of tunnelIds) {
      const tunnel = await getTunnelById(tunnelId);
      if (tunnel) await refreshControlledTunnelRuntime(tunnel, reason);
    }
  });
}

export async function refreshForwardGroupRuntime(groupId: number, reason = "forward-group-runtime-updated") {
  const rules = ((await getForwardGroupChildRules(Number(groupId))) as any[]).filter((r) => !dbBool(r?.pendingDelete));
  await refreshControlledForwardRules(rules, reason);
  return rules.length;
}

async function disableForwardRulesByGroupIds(groupIds: number[], reason: string) {
  const ids = uniquePositiveIds(groupIds);
  const db = ids.length > 0 ? await getDb() : null;
  if (!db) return 0;
  const rules = await db.select().from(forwardRules).where(and(inArray(forwardRules.forwardGroupId, ids), eq(forwardRules.pendingDelete, false)));
  const controlled = (rules as any[]).filter((r) => dbBool(r.isEnabled) || dbBool(r.disabledByTunnel) || dbBool(r.disabledByGroup));
  const controlledIds = uniquePositiveIds(controlled.map((r) => r.id));
  if (controlledIds.length > 0) {
    await db.update(forwardRules).set({ isEnabled: false, isRunning: false, disabledByGroup: true, updatedAt: nowDate() } as any)
      .where(inArray(forwardRules.id, controlledIds));
    await refreshControlledForwardRules(controlled, reason);
  }
  return controlledIds.length;
}

async function restoreForwardRulesByGroupId(groupId: number, reason: string) {
  const group = await getForwardGroupById(groupId) as any;
  if (!group || !(await forwardGroupRuntimeDependenciesEnabled(group))) return 0;
  const db = await getDb();
  if (!db) return 0;
  const rules = await db.select().from(forwardRules).where(and(
    eq(forwardRules.forwardGroupId, groupId), eq(forwardRules.disabledByGroup, true), eq(forwardRules.pendingDelete, false),
  ));
  for (const rule of rules as any[]) {
    const canEnableTemplate = dbBool(rule.isForwardGroupTemplate)
      && !dbBool(rule.disabledByTunnel) && !dbBool(rule.disabledByUser) && !String(rule.protocolBlockReason || "").trim();
    await db.update(forwardRules).set({ isEnabled: canEnableTemplate, isRunning: false, disabledByGroup: false, updatedAt: nowDate() } as any)
      .where(eq(forwardRules.id, Number(rule.id)));
  }
  await syncForwardGroupRules(groupId);
  await refreshControlledForwardRules(rules as any[], reason);
  return rules.length;
}

async function tunnelGroupDependenciesEnabled(tunnel: any) {
  for (const [id, mode] of [[Number(tunnel?.entryGroupId || 0), "entry"], [Number(tunnel?.exitGroupId || 0), "exit"]] as const) {
    if (id <= 0) continue;
    const group = await getForwardGroupById(id) as any;
    if (!dbBool(group?.isEnabled) || groupModeOf(group) !== mode) return false;
  }
  return true;
}

async function setTunnelsEnabledByGroup(groupId: number, groupMode: "entry" | "exit", isEnabled: boolean) {
  const db = await getDb();
  if (!db) return 0;
  const rows = await db.select().from(tunnels).where(groupMode === "entry" ? eq(tunnels.entryGroupId, groupId) : eq(tunnels.exitGroupId, groupId));
  let changed = 0;
  for (const row of rows as any[]) {
    const tunnelId = Number(row.id || 0);
    if (tunnelId <= 0) continue;
    await withKeyedTaskLock(`tunnel:${tunnelId}`, async () => {
      const tunnel = await getTunnelById(tunnelId) as any;
      if (!tunnel) return;
      if (!isEnabled && !dbBool(tunnel.isEnabled) && !dbBool(tunnel.disabledByGroup)) return;
      if (isEnabled && (!dbBool(tunnel.disabledByGroup) || !(await tunnelGroupDependenciesEnabled(tunnel)))) return;
      const patch = { isEnabled, isRunning: false, disabledByGroup: !isEnabled };
      await updateTunnel(tunnelId, patch as any);
      if (isEnabled) await restoreForwardRulesByTunnel(tunnelId);
      else await disableForwardRulesByTunnel(tunnelId);
      await refreshControlledTunnelRuntime({ ...tunnel, ...patch }, `${groupMode}-group-${isEnabled ? "enabled" : "disabled"}`, { resetRules: true });
      changed += 1;
    });
  }
  return changed;
}

export async function setForwardGroupEnabled(groupId: number, isEnabled: boolean) {
  const group = await getForwardGroupById(groupId) as any;
  if (!group) throw new Error("转发资源不存在");
  const mode = groupModeOf(group);
  const wasEnabled = dbBool(group.isEnabled);
  if (isEnabled && mode === "exit" && !sortedMembers(group, true).some((m: any) => m?.memberType === "host")) {
    throw new Error("Enabled exit group must contain at least one enabled host");
  }
  if (isEnabled && (mode === "chain" || mode === "port") && Number(group.entryGroupId || 0) > 0) {
    const entryGroup = await getForwardGroupById(Number(group.entryGroupId)) as any;
    if (!dbBool(entryGroup?.isEnabled) || groupModeOf(entryGroup) !== "entry") throw new Error("关联入口组未启用，请先开启入口组");
  }
  const ruleGroupIds = mode === "entry" ? await dependentChainGroupIds(groupId) : isCollectionGroupMode(mode) ? [] : [groupId];
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(forwardGroups).set({ isEnabled, updatedAt: nowDate() } as any).where(eq(forwardGroups.id, groupId));

  let affectedRules = 0;
  let affectedTunnels = 0;
  const disableAll = async (reason: string) => {
    affectedRules = await disableForwardRulesByGroupIds(ruleGroupIds, reason);
    for (const id of ruleGroupIds) await syncForwardGroupRules(id);
    if (mode === "entry" || mode === "exit") affectedTunnels = await setTunnelsEnabledByGroup(groupId, mode, false);
  };
  try {
    if (!isEnabled) {
      await disableAll(`${mode}-group-disabled`);
    } else {
      for (const id of ruleGroupIds) affectedRules += await restoreForwardRulesByGroupId(id, `${mode}-group-enabled`);
      if (mode === "entry" || mode === "exit") affectedTunnels = await setTunnelsEnabledByGroup(groupId, mode, true);
      if (mode === "failover" || mode === "entry" || mode === "exit") await runForwardGroupFailover(groupId, { manual: true, forceSync: true });
    }
  } catch (error) {
    if (isEnabled && !wasEnabled) {
      try {
        await db.update(forwardGroups).set({ isEnabled: false, updatedAt: nowDate() } as any).where(eq(forwardGroups.id, groupId));
        await disableAll(`${mode}-group-enable-rollback`);
      } catch (rollbackError) {
        appendPanelLog("warn", `[ForwardGroup] enable rollback failed group=${groupId}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
    }
    throw error;
  }
  await insertForwardGroupEvent(groupId, null, isEnabled ? "enabled" : "disabled", isEnabled ? "链路资源已启用。" : "链路资源已停用，关联规则已受控关闭。");
  return { success: true, affectedRules, affectedTunnels };
}

async function preferredSharedTunnelListenPortForChild(tunnel: any, ruleId: number, enabled: boolean) {
  if (!usesSharedTunnelPrimaryListener(tunnel)) return null;
  const tunnelId = Number(tunnel?.id || 0);
  const listenPort = Number(tunnel?.listenPort || 0);
  if (tunnelId <= 0 || listenPort <= 0 || (!usesSharedGostTunnelListener(tunnel) && !dbBool(enabled, true))) return null;
  if (usesSharedGostTunnelListener(tunnel)) return listenPort;
  const activeIds = uniquePositiveIds(((await getForwardRulesByTunnel(tunnelId)) as any[])
    .filter((c) => c && !dbBool(c.isForwardGroupTemplate) && !dbBool(c.pendingDelete) && dbBool(c.isEnabled)
      && String(c.forwardType || "").trim().toLowerCase() === "gost" && Number(c.id || 0) !== Number(ruleId || 0))
    .map((c) => c.id));
  const candidateId = Number(ruleId || 0);
  if (candidateId <= 0) return activeIds.length === 0 ? listenPort : null;
  return Math.min(...activeIds, candidateId) === candidateId ? listenPort : null;
}

function baseManagedChildRulePayload(group: any, templateRule: any, member: any, existing: any) {
  const { disabledByUser, disabledByTunnel, protocolBlockReason } = managedChildControlState(templateRule, existing);
  return {
    gostMode: "direct", gostRelayHost: null, gostRelayPort: null,
    tunnelId: null as number | null, tunnelExitPort: null as number | null,
    forwardGroupId: Number(group.id), forwardGroupRuleId: Number(templateRule.id),
    forwardGroupMemberId: Number(member.id), isForwardGroupTemplate: false,
    telegramErrorNotifyEnabled: dbBool((templateRule as any).telegramErrorNotifyEnabled),
    blockHttp: false, blockSocks: false, blockTls: false,
    proxyProtocolExitReceive: false, proxyProtocolExitSend: false,
    tcpFastOpen: false, zeroCopy: false, udpOverTcp: false, udpOverTcpPort: null,
    failoverEnabled: false, failoverStrategy: "fallback", failoverTargets: null as any,
    failoverSeconds: 60, recoverSeconds: 120, autoFailback: true,
    isEnabled: !disabledByUser && !disabledByTunnel && !protocolBlockReason,
    disabledByGroup: false, disabledByTunnel, disabledByUser, protocolBlockReason,
    isRunning: false, pendingDelete: false, userId: Number(templateRule.userId),
  };
}

function runtimeKeyEqual(key: string, left: unknown, right: unknown) {
  if (key === "forwardType") return normalizeRuntimeForwardType(left) === normalizeRuntimeForwardType(right);
  if (key.startsWith("proxyProtocol") && key !== "proxyProtocolVersion") return dbBool(left) === dbBool(right);
  return nullableNumber(left) === nullableNumber(right);
}

async function disableExistingChildRule(existing: any, reason: string, deferRefresh = false) {
  if (existing && (dbBool(existing.isEnabled) || dbBool(existing.isRunning))) {
    await updateForwardRule(Number(existing.id), { isEnabled: false, isRunning: false } as any);
    if (!deferRefresh) await refreshRuleEndpoints(existing, reason);
  }
}

async function ensureMemberRuleForTemplate(group: any, templateRule: any, member: any, options: SyncForwardGroupRulesOptions = {}, resources?: ForwardGroupSyncResources) {
  const existing = resources?.childByMemberTemplate
    ? resources.childByMemberTemplate.get(`${Number(templateRule.id)}:${Number(member.id)}`)
    : await existingChildRule(Number(templateRule.id), Number(member.id));
  const enabled = dbBool(group?.isEnabled) && dbBool(templateRule?.isEnabled) && dbBool(member?.isEnabled);
  if (!enabled) {
    await disableExistingChildRule(existing, "forward-group-child-disabled");
    return null;
  }

  const hostId = await memberEntryHostId(member, resources);
  if (!hostId) throw new Error("Forward group member has no valid entry agent");
  await assertEntryPortAllowed(member, Number(templateRule.sourcePort), resources, group);
  const groupMode = groupModeOf(group);
  const sameListener = groupMode === "failover" && existing && dbBool(existing.isEnabled)
    && Number(existing.hostId) === hostId && Number(existing.sourcePort) === Number(templateRule.sourcePort)
    && String(existing.protocol) === String(templateRule.protocol);
  if (!sameListener && await isPortUsedOnHostForGroupChild(hostId, Number(templateRule.sourcePort), [Number(templateRule.id), Number(existing?.id || 0)].filter(Boolean), templateRule.protocol)) {
    throw new PortEntryConfigurationError(`Entry agent port ${templateRule.sourcePort} is already used`);
  }
  if (groupMode === "port" && Number(group.entryGroupId || 0) > 0) {
    const host = await syncHostById(hostId, resources);
    const toolMessage = host ? missingPortForwardToolMessage(portForwardToolPreflight([host], group.forwardType), group.forwardType) : null;
    if (toolMessage) throw new PortEntryConfigurationError(toolMessage);
    try {
      assertNoDirectSelfForwardLoop({ host, sourcePort: Number(templateRule.sourcePort), targetIp: templateRule.targetIp, targetPort: Number(templateRule.targetPort) });
    } catch (error) {
      throw new PortEntryConfigurationError(error instanceof Error ? error.message : String(error));
    }
  }

  let tunnelExitPortReservation: HostPortReservation | null = null;
  try {
    let tunnelId: number | null = null;
    let tunnelExitPort: number | null = null;
    let tunnel: any = null;
    if (member.memberType === "tunnel") {
      tunnelId = Number(member.tunnelId);
      tunnel = await getTunnelById(tunnelId);
      if (!tunnel) throw new Error("Tunnel does not exist");
      if (!dbBool(tunnel.isEnabled)) {
        await disableExistingChildRule(existing, "forward-group-tunnel-disabled");
        return null;
      }
      const exit = await syncHostById(Number(tunnel.exitHostId), resources);
      const excludeRuleIds = [Number(templateRule.id), Number(existing?.id || 0)].filter(Boolean);
      const sharedPrimary = usesSharedTunnelPrimaryListener(tunnel);
      const listenerRepair = sharedPrimary
        ? await ensureTunnelListenerPortPolicy(tunnel, { hostId: Number(tunnel.exitHostId), syncSharedPrimaryRule: true })
        : null;
      if (sharedPrimary && !listenerRepair) throw new Error("Tunnel exit agent has no available listener port");
      const sharedListenPort = await preferredSharedTunnelListenPortForChild(tunnel, Number(existing?.id || 0), enabled);
      if (listenerRepair?.reservation && Number(sharedListenPort || 0) === listenerRepair.port) {
        tunnelExitPortReservation = listenerRepair.reservation;
      } else {
        listenerRepair?.reservation.release();
      }
      if (!tunnelExitPortReservation) {
        tunnelExitPortReservation = await reserveTunnelExitPort({
          hostId: Number(tunnel.exitHostId),
          preferredStart: (exit as any)?.portRangeStart,
          preferredEnd: (exit as any)?.portRangeEnd,
          currentPort: sharedListenPort ?? Number(existing?.tunnelExitPort || 0),
          excludeRuleIds,
          allowSameTunnelListener: Number(sharedListenPort || 0) > 0,
          excludeTunnelId: Number(tunnel.id),
          protocol: "both",
        });
      }
      if (!tunnelExitPortReservation) throw new Error("Tunnel exit agent has no available port");
      tunnelExitPort = tunnelExitPortReservation.port;
    }

    const protocol = String(templateRule.protocol || "both");
    const tcpSupported = protocol === "tcp" || protocol === "both";
    const udpSupported = protocol === "udp" || protocol === "both";
    const groupForwardType = String((group as any)?.forwardType || "").trim().toLowerCase();
    const preferGroupRuntime = groupMode === "port"
      || (groupMode === "failover" && dbBool((group as any)?.failoverRuntimeInheritanceEnabled) && (groupForwardType === "gost" || groupForwardType === "realm"));
    const directSource = preferGroupRuntime ? group : templateRule;
    const directForwardType = normalizeRuntimeForwardType((directSource as any).forwardType);
    const directProxy = tcpSupported && (directForwardType === "gost" || directForwardType === "realm");
    const templateFailover = dbBool((templateRule as any).failoverEnabled) && tcpSupported;
    const isTunnel = member.memberType === "tunnel";
    const tunnelMode = String(tunnel?.mode || "").toLowerCase();
    const childFailover = templateFailover && (isTunnel ? MAIN_BACKUP_GOST_MODES.has(tunnelMode) : (directForwardType === "gost" || directForwardType === "realm"));
    const tunnelProxy = isTunnel && !!tunnel && isProxyProtocolTunnelMode(tunnelMode);
    const tunnelJustForward = isTunnel && tunnelMode === "justforward";
    const payload: any = {
      ...baseManagedChildRulePayload(group, templateRule, member, existing),
      hostId,
      name: `[Group:${group.name}] ${templateRule.name}`,
      forwardType: isTunnel ? "gost" : directForwardType,
      protocol, tunnelId, tunnelExitPort,
      sourcePort: Number(templateRule.sourcePort), targetIp: templateRule.targetIp, targetPort: Number(templateRule.targetPort),
      proxyProtocolReceive: isTunnel ? tunnelProxy && tcpSupported && dbBool(tunnel.proxyProtocolReceive) : directProxy && dbBool((directSource as any).proxyProtocolReceive),
      proxyProtocolSend: isTunnel ? tunnelProxy && tcpSupported && dbBool(tunnel.proxyProtocolSend) : directProxy && dbBool((directSource as any).proxyProtocolSend),
      proxyProtocolExitReceive: isTunnel ? tunnelProxy && tcpSupported && dbBool(tunnel.proxyProtocolExitReceive) : false,
      proxyProtocolExitSend: isTunnel ? tunnelProxy && tcpSupported && dbBool(tunnel.proxyProtocolExitSend) : false,
      proxyProtocolVersion: (isTunnel ? tunnelProxy && Number(tunnel.proxyProtocolVersion) === 2 : directProxy && Number((directSource as any).proxyProtocolVersion) === 2) ? 2 : 1,
      tcpFastOpen: isTunnel && tunnelJustForward && tcpSupported && dbBool(tunnel.tcpFastOpen),
      udpOverTcp: isTunnel && tunnelJustForward && udpSupported && dbBool(tunnel.udpOverTcp),
      failoverEnabled: childFailover,
      failoverStrategy: (templateRule as any).failoverStrategy || "fallback",
      failoverTargets: childFailover ? (templateRule as any).failoverTargets || null : null,
      failoverSeconds: Number((templateRule as any).failoverSeconds || 60),
      recoverSeconds: Number((templateRule as any).recoverSeconds || 120),
      autoFailback: dbBool((templateRule as any).autoFailback, true),
    };

    if (existing && groupMode === "failover" && !dbBool((group as any)?.failoverRuntimeInheritanceEnabled)) {
      for (const key of ["forwardType", "proxyProtocolReceive", "proxyProtocolSend", "proxyProtocolVersion"]) {
        if (runtimeKeyEqual(key, existing?.[key], (group as any)?.[key]) && !runtimeKeyEqual(key, (group as any)?.[key], templateRule?.[key])) {
          payload[key] = existing[key];
        }
      }
    }

    let ruleId: number;
    if (existing) {
      if (canPreserveChildRuleRuntime(existing, payload, options, await syncHostById(hostId, resources))) {
        await syncPreservedChildRuleMetadata(existing, payload);
        return Number(existing.id);
      }
      ruleId = Number(existing.id);
      await updateForwardRule(ruleId, { ...payload, runtimeDiagnostic: null });
    } else {
      ruleId = await createForwardRule(payload);
    }
    if (groupMode === "failover") await markForwardGroupRulesSyncPending([ruleId]);
    const ruleRecord = existing ? { ...existing, ...payload, id: ruleId } : { ...payload, id: ruleId };
    if (isTunnel) {
      const resolvedTunnel = await getTunnelById(Number(tunnelId || 0));
      tunnelExitPortReservation?.release();
      tunnelExitPortReservation = null;
      if (resolvedTunnel) await reconcileForwardRuleTunnelExits(ruleRecord, resolvedTunnel);
    }
    await refreshRuleEndpoints(ruleRecord, existing ? "forward-group-child-updated" : "forward-group-child-created");
    return ruleId;
  } finally {
    tunnelExitPortReservation?.release();
  }
}

async function reserveChainMemberListenerPort(
  templateRule: any,
  member: any,
  hostId: number,
  options: Pick<SyncForwardGroupRulesOptions, "createMissing"> = {},
  resources?: ForwardGroupSyncResources,
) {
  const existing = await existingChildRule(Number(templateRule.id), Number(member.id), hostId);
  if (!dbBool(templateRule?.isEnabled) || (!existing && options.createMissing === false)) return null;
  const entry = await entryPortPolicyForMember(member, resources);
  if (entry.hostId !== hostId) throw new Error("Port forwarding chain member host changed during allocation");
  const ignoreRuleIds = [Number(templateRule.id), Number(existing?.id || 0)].filter(Boolean);
  const protocol = normalizeRuleProtocol(templateRule.protocol);
  const preferredPort = Number(existing?.sourcePort || 0);
  const isUsed = (port: number) => isPortUsedOnHost(hostId, port, ignoreRuleIds, protocol, undefined, false);

  if (preferredPort > 0 && isPortAllowedByPolicy(preferredPort, entry.policy)) {
    const preserved = await reserveSpecificHostPort({ hostId, port: preferredPort, protocol, isUsed });
    if (preserved) return preserved;
  }
  const reservation = await reserveAvailableHostPort({
    hostId, protocol, isUsed,
    findPort: (reservedPorts) => findAvailablePort(hostId, null, null, protocol, reservedPorts),
  });
  if (!reservation) throw new Error(`转发链成员主机 ${hostId} 的端口区间内已无可用监听端口`);
  return reservation;
}

async function ensureChainRuleForTemplate(
  group: any,
  templateRule: any,
  member: any,
  nextMember: any | null,
  index: number,
  total: number,
  options: SyncForwardGroupRulesOptions = {},
  overrides: {
    sourceMember?: any | null;
    sourceHost?: any | null;
    sourcePort?: number | null;
    targetIp?: string | null;
    targetPort?: number | null;
    namePrefix?: string;
    isEntryHop?: boolean;
  } = {},
  resources?: ForwardGroupSyncResources,
) {
  const sourceMember = overrides.sourceMember || member;
  if (sourceMember.memberType !== "host") throw new Error("Port forwarding chain only supports host members");
  const sourceHostId = Number(overrides.sourceHost?.id || sourceMember.hostId || 0);
  const existing = await existingChildRule(Number(templateRule.id), Number(member.id), sourceHostId);
  if (!existing && options.createMissing === false) return null;
  const enabled = dbBool(group?.isEnabled) && dbBool(templateRule?.isEnabled) && dbBool(member?.isEnabled) && dbBool(sourceMember?.isEnabled);
  if (!enabled) {
    await disableExistingChildRule(existing, "forward-chain-child-disabled", !!options.deferRefresh);
    return null;
  }
  if (member.memberType !== "host") throw new Error("Port forwarding chain only supports host members");
  const hostId = sourceHostId || await memberEntryHostId(sourceMember, resources);
  if (!hostId) throw new Error("Port forwarding chain member has no valid entry agent");
  const sourcePort = Number(overrides.sourcePort || templateRule.sourcePort);
  if (options.validatePorts !== false) {
    await assertEntryPortAllowed(sourceMember, sourcePort, resources, group);
    if (await isPortUsedOnHostForGroupChild(hostId, sourcePort, [Number(templateRule.id), Number(existing?.id || 0)].filter(Boolean), templateRule.protocol)) {
      await throwGroupPortUsedError(hostId, sourcePort, templateRule.protocol);
    }
  }

  let targetIp = String(templateRule.targetIp || "").trim();
  let targetPort = Number(templateRule.targetPort);
  if (overrides.targetIp) {
    targetIp = String(overrides.targetIp).trim();
    targetPort = Number(overrides.targetPort || templateRule.sourcePort);
  } else if (nextMember) {
    if (nextMember.memberType !== "host") throw new Error("Port forwarding chain only supports host members");
    targetIp = resolveChainConnectHost(nextMember, await syncHostById(Number(nextMember.hostId), resources));
    targetPort = Number(overrides.targetPort || templateRule.sourcePort);
    if (!targetIp) throw new Error("Next chain host has no usable connect address");
  }

  const chainForwardType = normalizeRuntimeForwardType((group as any).forwardType || templateRule.forwardType);
  const protocol = String(templateRule.protocol || "both");
  const proxySupported = (protocol === "tcp" || protocol === "both") && (chainForwardType === "gost" || chainForwardType === "realm");
  const isEntryHop = overrides.isEntryHop ?? index === 0;
  const groupProxySend = dbBool((group as any).proxyProtocolSend);
  const payload: any = {
    ...baseManagedChildRulePayload(group, templateRule, member, existing),
    hostId,
    name: `[Chain:${group.name}] ${overrides.namePrefix || `${index + 1}/${total}`} ${templateRule.name}`,
    forwardType: chainForwardType, protocol, sourcePort, targetIp, targetPort,
    proxyProtocolReceive: proxySupported && (isEntryHop ? dbBool((group as any).proxyProtocolReceive) : groupProxySend),
    proxyProtocolSend: proxySupported && groupProxySend,
    proxyProtocolVersion: proxySupported && Number((group as any).proxyProtocolVersion) === 2 ? 2 : 1,
  };

  if (existing) {
    if (canPreserveChildRuleRuntime(existing, payload, options, await syncHostById(hostId, resources))) {
      await syncPreservedChildRuleMetadata(existing, payload);
      return Number(existing.id);
    }
    await updateForwardRule(Number(existing.id), payload);
    if (!options.deferRefresh) await refreshRuleEndpoints({ ...existing, ...payload, id: existing.id }, "forward-chain-child-updated");
    return Number(existing.id);
  }
  const ruleId = await createForwardRule(payload);
  if (!options.deferRefresh) await refreshRuleEndpoints({ ...payload, id: ruleId }, "forward-chain-child-created");
  return ruleId;
}

async function removeManagedRule(ruleId: number, options: Pick<SyncForwardGroupRulesOptions, "deferRefresh"> = {}) {
  const rule = await getForwardRuleById(ruleId);
  if (!rule || dbBool(rule.pendingDelete)) return;
  await markForwardRulePendingDelete(Number(rule.id));
  if (options.deferRefresh) {
    await afterDatabaseCommit(() => refreshRuleEndpoints(rule, "forward-group-child-deleted"));
  } else {
    await refreshRuleEndpoints(rule, "forward-group-child-deleted");
  }
}

async function syncForwardGroupRulesUnlocked(groupId: number, options: SyncForwardGroupRulesOptions = {}) {
  let group = await getForwardGroupById(groupId);
  if (!group) return;
  const db = await getDb();
  if (groupModeOf(group) === "port" && Number(group.entryGroupId || 0) > 0) {
    const entry = await getForwardGroupById(Number(group.entryGroupId));
    if (!entry || groupModeOf(entry) !== "entry" || Number(entry.userId) !== Number(group.userId)) {
      throw new Error("入口组不存在或无权使用该入口组");
    }
    const desired = sortedMembers(entry).map((m: any) => ({
      memberType: "host" as const, hostId: Number(m.hostId), priority: Number(m.priority), isEnabled: dbBool(m.isEnabled),
    }));
    const sig = (list: any[]) => JSON.stringify(list.map((m) => [Number(m.hostId), Number(m.priority), dbBool(m.isEnabled)]));
    if (sig(sortedMembers(group)) !== sig(desired)) {
      await replaceForwardGroupMembers(groupId, desired, { skipSync: true, deferRefresh: true });
      group = (await getForwardGroupById(groupId))!;
    }
    options = { ...options, preserveRuntime: true };
  }

  const members = sortedMembers(group) as any[];
  const groupMode = groupModeOf(group);
  if ((groupMode === "failover" || groupMode === "port") && options.preserveRuntime) options = { ...options, preservePendingRuntime: true };
  const preserveRuntime = !!options.preserveRuntime;
  const activeChainMembers = groupMode === "chain" ? members.filter((m) => dbBool(m?.isEnabled)) : members;

  if (groupMode === "port") {
    assertPortGroupMembers(group.groupType, members);
    await repairPortForwardRuleHostReferences(groupId);
  }

  const allTemplates = await getForwardGroupTemplateRules(groupId) as any[];
  const scoped = groupMode === "failover" && Number(options.templateRuleId) > 0;
  const templates = scoped ? allTemplates.filter((r) => Number(r.id) === Number(options.templateRuleId)) : allTemplates;
  if (scoped && templates.length === 0) return;

  if (isCollectionGroupMode(groupMode)) {
    for (const child of (await getForwardGroupChildRules(groupId)) as any[]) await removeManagedRule(Number(child.id));
    for (const template of templates) await markForwardRulePendingDelete(Number(template.id));
    for (const member of members) {
      if (member.ruleId) {
        await removeManagedRule(Number(member.ruleId));
        await db.update(forwardGroupMembers).set({ ruleId: null, updatedAt: nowDate() } as any).where(eq(forwardGroupMembers.id, member.id));
      }
    }
    return;
  }

  await syncTemplateHostReferences(group, templates);
  const runtimeDependenciesEnabled = await forwardGroupRuntimeDependenciesEnabled(group);
  const hasEnabledTemplates = allTemplates.some((t) => dbBool(t?.isEnabled));
  const activeChainEntryMembers = groupMode === "chain" ? await chainEntryMembers(group) : [];
  const topologyChainEntryMembers = groupMode === "chain" ? await chainEntryMembers(group, true) : [];
  const resources = await loadForwardGroupSyncResources([...members, ...topologyChainEntryMembers]);
  const scopedChildren = groupMode === "failover"
    ? (scoped ? await getForwardGroupChildRulesForTemplate(Number(options.templateRuleId)) : await getForwardGroupChildRules(groupId))
    : null;

  if (runtimeDependenciesEnabled && hasEnabledTemplates && groupMode === "chain" && activeChainEntryMembers.length > 0) {
    const chainHostIds = new Set(activeChainMembers.map((m) => Number(m.hostId || 0)));
    for (const entryMember of activeChainEntryMembers) {
      const entryHostId = await memberEntryHostId(entryMember, resources);
      if (entryHostId > 0 && chainHostIds.has(entryHostId)) throw new Error("Entry group host cannot also be used inside the port forwarding chain");
    }
  }

  const liveMemberIds = new Set((groupMode === "chain" ? activeChainMembers : members).map((m) => Number(m.id)));
  const liveTemplateIds = new Set(templates.map((r) => Number(r.id)));

  if (groupMode === "chain") {
    const liveChildKeys = new Set<string>();
    const firstChainMember = activeChainMembers[0] || null;
    for (const template of templates) {
      if (firstChainMember && topologyChainEntryMembers.length > 0) {
        for (const entryMember of topologyChainEntryMembers) {
          const entryHostId = await memberEntryHostId(entryMember, resources);
          if (entryHostId > 0) liveChildKeys.add(`${Number(template.id)}:${Number(firstChainMember.id)}:${entryHostId}`);
        }
      }
      for (const member of activeChainMembers) {
        const hostId = await memberEntryHostId(member, resources);
        if (hostId > 0) liveChildKeys.add(`${Number(template.id)}:${Number(member.id)}:${hostId}`);
      }
    }
    for (const child of (await getForwardGroupChildRules(groupId)) as any[]) {
      const key = `${Number(child.forwardGroupRuleId)}:${Number(child.forwardGroupMemberId)}:${Number(child.hostId)}`;
      if (!liveMemberIds.has(Number(child.forwardGroupMemberId)) || !liveTemplateIds.has(Number(child.forwardGroupRuleId)) || !liveChildKeys.has(key)) {
        await removeManagedRule(Number(child.id), options);
      }
    }
  } else {
    const expectedHosts = new Map(await Promise.all(members.map(async (m) => [Number(m.id), await memberEntryHostId(m, resources)] as const)));
    const expectedTunnels = new Map(members.map((m) => [Number(m.id), m.memberType === "tunnel" ? Number(m.tunnelId || 0) : 0]));
    const isLiveChild = (c: any) => liveMemberIds.has(Number(c.forwardGroupMemberId)) && liveTemplateIds.has(Number(c.forwardGroupRuleId))
      && expectedHosts.get(Number(c.forwardGroupMemberId)) === Number(c.hostId)
      && expectedTunnels.get(Number(c.forwardGroupMemberId)) === Number(c.tunnelId || 0);
    const childRules = (scopedChildren ?? await getForwardGroupChildRules(groupId)) as any[];
    for (const child of childRules) {
      if (!isLiveChild(child)) await removeManagedRule(Number(child.id), options);
    }
    if (scopedChildren) {
      resources.childByMemberTemplate = new Map(childRules
        .filter((c) => !dbBool(c.pendingDelete) && isLiveChild(c))
        .map((c) => [`${Number(c.forwardGroupRuleId)}:${Number(c.forwardGroupMemberId)}`, c]));
    }
  }

  for (const member of members) {
    if (member.ruleId) {
      await removeManagedRule(Number(member.ruleId), options);
      await db.update(forwardGroupMembers).set({ ruleId: null, updatedAt: nowDate() } as any).where(eq(forwardGroupMembers.id, member.id));
    }
  }

  if (!runtimeDependenciesEnabled || !hasEnabledTemplates) {
    if (groupMode === "port" && Number(group.entryGroupId)) {
      for (const member of members) {
        if (member.syncDiagnostic) await db.update(forwardGroupMembers).set({ syncDiagnostic: null }).where(eq(forwardGroupMembers.id, Number(member.id)));
      }
      if (String(group.lastMessage || "").startsWith("[PortEntrySync]")) {
        await db.update(forwardGroups).set({ lastMessage: null }).where(eq(forwardGroups.id, groupId));
      }
    }
    const activeChildren = ((await getForwardGroupChildRules(groupId)) as any[]).filter((r) => !dbBool(r?.pendingDelete) && (dbBool(r.isEnabled) || dbBool(r.isRunning)));
    const childIds = uniquePositiveIds(activeChildren.map((r) => r.id));
    if (childIds.length > 0) {
      await db.update(forwardRules).set({ isEnabled: false, isRunning: false, updatedAt: nowDate() } as any).where(inArray(forwardRules.id, childIds));
      if (!options.deferRefresh) await refreshControlledForwardRules(activeChildren, "forward-group-runtime-disabled");
    }
    const runningTemplateIds = uniquePositiveIds(templates.filter((t) => dbBool(t.isRunning)).map((t) => t.id));
    if (runningTemplateIds.length > 0) {
      await db.update(forwardRules).set({ isRunning: false, updatedAt: nowDate() } as any).where(inArray(forwardRules.id, runningTemplateIds));
    }
    return;
  }

  const markStopped = async (ruleId: number | null) => {
    if (ruleId && !preserveRuntime) await db.update(forwardRules).set({ isRunning: false, updatedAt: nowDate() }).where(eq(forwardRules.id, ruleId));
  };
  const portEntryFailures: string[] = [];
  const portEntryFailuresByMember = new Map<number, Array<{ ruleId: number; message: string }>>();

  for (const template of templates) {
    if (groupMode === "chain") {
      const entryMembers = activeChainEntryMembers;
      assertChainMemberCount(activeChainMembers.length, entryMembers.length > 0, true);
      if (options.createMissing === false) {
        const existingListeners = await Promise.all(activeChainMembers.map(async (m) => {
          const hostId = await memberEntryHostId(m, resources);
          return hostId > 0 ? existingChildRule(Number(template.id), Number(m.id), hostId) : null;
        }));
        if (existingListeners.some((l) => !l)) continue;
      }
      const chainPortReservations: HostPortReservation[] = [];
      try {
        const chainSourcePorts: number[] = [];
        for (const [index, member] of activeChainMembers.entries()) {
          if (index === 0 && entryMembers.length === 0) {
            chainSourcePorts.push(Number(template.sourcePort));
            continue;
          }
          const hostId = await memberEntryHostId(member, resources);
          if (!hostId) throw new Error("Port forwarding chain member has no valid entry agent");
          const reservation = await reserveChainMemberListenerPort(template, member, hostId, options, resources);
          if (reservation) chainPortReservations.push(reservation);
          chainSourcePorts.push(reservation?.port || Number(template.sourcePort));
        }
        for (let i = activeChainMembers.length - 1; i >= 0; i--) {
          const nextMember = activeChainMembers[i + 1] || null;
          await markStopped(await ensureChainRuleForTemplate(group, template, activeChainMembers[i], nextMember, i, activeChainMembers.length, options, {
            sourcePort: chainSourcePorts[i],
            targetPort: nextMember ? chainSourcePorts[i + 1] : null,
            isEntryHop: entryMembers.length === 0 && i === 0,
          }, resources));
        }
        if (entryMembers.length > 0) {
          const firstMember = activeChainMembers[0];
          const targetIp = resolveChainConnectHost(firstMember, await syncHostById(Number(firstMember.hostId), resources));
          if (!targetIp) throw new Error("First chain host has no usable connect address");
          for (const [entryIndex, entryMember] of entryMembers.entries()) {
            const entryHostId = await memberEntryHostId(entryMember, resources);
            if (activeChainMembers.some((m) => Number(m.hostId || 0) === entryHostId)) {
              throw new Error("Entry group host cannot also be used inside the port forwarding chain");
            }
            await markStopped(await ensureChainRuleForTemplate(group, template, firstMember, null, entryIndex, entryMembers.length, options, {
              sourceMember: entryMember,
              sourceHost: await syncHostById(entryHostId, resources),
              sourcePort: Number(template.sourcePort),
              targetIp,
              targetPort: chainSourcePorts[0],
              namePrefix: `entry ${entryIndex + 1}/${entryMembers.length}`,
              isEntryHop: true,
            }, resources));
          }
        }
      } finally {
        await afterDatabaseTransactionSettled(() => releaseHostPortReservations(chainPortReservations));
      }
    } else {
      for (const member of members) {
        try {
          await markStopped(await ensureMemberRuleForTemplate(group, template, member, options, resources));
        } catch (error) {
          if (groupMode !== "port" || !Number(group.entryGroupId) || !(error instanceof PortEntryConfigurationError)) throw error;
          portEntryFailures.push(`rule=${template.id} host=${member.hostId}: ${error.message}`);
          const errors = portEntryFailuresByMember.get(Number(member.id)) || [];
          errors.push({ ruleId: Number(template.id), message: error.message });
          portEntryFailuresByMember.set(Number(member.id), errors);
        }
      }
    }
    await markStopped(Number(template.id));
  }

  if (groupMode === "port" && Number(group.entryGroupId)) {
    for (const member of members) {
      const diagnostic = nextPortEntrySyncDiagnostic(member.syncDiagnostic, portEntryFailuresByMember.get(Number(member.id)) || [], Date.now());
      if (diagnostic || member.syncDiagnostic) {
        await db.update(forwardGroupMembers).set({ syncDiagnostic: diagnostic ? JSON.stringify(diagnostic) : null }).where(eq(forwardGroupMembers.id, Number(member.id)));
      }
    }
    const message = portEntryFailures.length ? `[PortEntrySync] ${portEntryFailures.slice(0, 10).join("; ").slice(0, 1800)}; retry=60s` : null;
    if (message !== (group.lastMessage || null)) {
      await db.update(forwardGroups).set({ lastMessage: message, updatedAt: nowDate() }).where(eq(forwardGroups.id, groupId));
      await afterDatabaseCommit(() => appendPanelLog(
        message ? "warn" : "info",
        message ? `[PortEntrySync] group=${groupId} failures=${portEntryFailures.length} ${message}` : `[PortEntrySync] group=${groupId} synchronized`,
      ));
    }
    await afterDatabaseCommit(() => {
      const lastLogAt = portEntryRetryLogs.get(groupId) || 0;
      if (portEntryFailures.length && Date.now() - lastLogAt >= 15 * 60_000) {
        portEntryRetryLogs.set(groupId, Date.now());
        appendPanelLog("warn", `[PortEntryRetry] group=${groupId} pendingHosts=${portEntryFailuresByMember.size} failedRules=${portEntryFailures.length} retryNotBefore=${new Date(Date.now() + 60_000).toISOString()} healthyListenersPreserved=true; inspect node details for attempts and reasons`);
      } else if (!portEntryFailures.length) {
        portEntryRetryLogs.delete(groupId);
      }
    });
  }

  if (!preserveRuntime) {
    for (const member of members) {
      if (member.memberType === "tunnel" && member.tunnelId && await getTunnelById(Number(member.tunnelId))) {
        await updateTunnel(Number(member.tunnelId), { isRunning: false } as any);
      }
    }
  }
}

async function syncForwardGroupRulesWithLockHeld(groupId: number, options: SyncForwardGroupRulesOptions = {}) {
  const group = await getForwardGroupById(groupId);
  if (!group) return;
  const mode = groupModeOf(group);
  if (mode === "port") {
    await withDatabaseTransaction(() => syncForwardGroupRulesUnlocked(groupId, { preserveRuntime: true, ...options }));
  } else if (mode !== "chain") {
    await syncForwardGroupRulesUnlocked(groupId, options);
  } else {
    await withDatabaseTransaction(async () => {
      await syncForwardGroupRulesUnlocked(groupId, { ...options, deferRefresh: true });
      await afterDatabaseCommit(() => refreshForwardChainRuntime(groupId, "forward-chain-synced"));
    });
  }
}

export async function withForwardGroupSyncTransaction<T>(
  groupId: number,
  work: () => Promise<T>,
  options: SyncForwardGroupRulesOptions | ((result: T) => SyncForwardGroupRulesOptions) = {},
): Promise<T> {
  if (isDatabaseTransactionActive()) throw new Error("Forward group sync transaction must start before a database transaction");
  return withKeyedTaskLock(`forward-group-sync:${groupId}`, () => withDatabaseTransaction(async () => {
    const result = await work();
    await syncForwardGroupRulesWithLockHeld(groupId, typeof options === "function" ? options(result) : options);
    return result;
  }));
}

export async function syncForwardGroupRules(groupId: number, options: SyncForwardGroupRulesOptions = {}) {
  if (isDatabaseTransactionActive()) throw new Error("Forward group sync lock must be acquired before starting a database transaction");
  return withKeyedTaskLock(`forward-group-sync:${groupId}`, () => syncForwardGroupRulesWithLockHeld(groupId, options));
}

export async function syncForwardGroupTemplateRule(templateRuleId: number) {
  const template = await getForwardRuleById(templateRuleId);
  if (template && (template as any).forwardGroupId) {
    await syncForwardGroupRules(Number((template as any).forwardGroupId), { preserveRuntime: true, templateRuleId });
  }
}

async function insertForwardGroupMemberRow(groupId: number, member: ForwardGroupMemberInput, index: number) {
  await insertAndGetId("forward_group_members", {
    groupId,
    memberType: member.memberType,
    hostId: member.memberType === "host" ? member.hostId : null,
    tunnelId: member.memberType === "tunnel" ? member.tunnelId : null,
    connectHost: member.connectHost ?? null,
    priority: member.priority ?? index,
    isEnabled: dbBool(member.isEnabled, true),
    createdAt: nowDate(),
    updatedAt: nowDate(),
  });
}

export async function createForwardGroup(data: InsertForwardGroup, members: ForwardGroupMemberInput[]) {
  if (members.length === 0) throw new Error("转发组至少需要一个成员");
  const groupMode = groupModeOf(data);
  const externalEntry = (groupMode === "chain" || groupMode === "port") && Number((data as any).entryGroupId || 0) > 0;
  validateForwardGroupModeMembers(groupMode, String((data as any).groupType || "host"), members, { externalEntry });
  if (groupMode === "entry" && !String((data as any).domain || "").trim()) throw new Error("入口组需要指定入口域名");
  for (const member of members) await targetHostIdForMember(member);
  const normalizedMembers = await Promise.all(members.map((m, i) => normalizeForwardGroupMemberInput(groupMode, m, i, { externalEntry })));
  await validateForwardGroupRecordMembers({ ...data, groupMode }, normalizedMembers as any);
  const sortOrder = (data as any).sortOrder === undefined
    ? await nextForwardGroupSortOrder(Number((data as any).userId || 0), groupMode)
    : Math.max(0, Math.floor(Number((data as any).sortOrder) || 0));
  return withDatabaseTransaction(async () => {
    const id = await insertAndGetId("forward_groups", {
      ...data,
      failoverRuntimeInheritanceEnabled: (data as any).failoverRuntimeInheritanceEnabled ?? true,
      groupMode, sortOrder,
      forwardType: (data as any).forwardType || "iptables",
      sourcePort: Number((data as any).sourcePort || 1),
      protocol: (data as any).protocol || "both",
      targetIp: (data as any).targetIp || "0.0.0.0",
      targetPort: Number((data as any).targetPort || 1),
      createdAt: nowDate(), updatedAt: nowDate(),
    } as any);
    for (const [index, member] of normalizedMembers.entries()) await insertForwardGroupMemberRow(id, member, index);
    const createdMsg = groupMode === "chain"
      ? "Port forwarding chain created; rules will generate hop routes when this chain is selected."
      : groupMode === "entry"
        ? "入口组已创建；开启自动解析后会把入口主机同步到同一个入口域名。"
        : groupMode === "exit"
          ? "出口组已创建；可在隧道中作为出口组选择。"
          : "Forward group created; use it from forwarding rules to generate member routes.";
    await insertForwardGroupEvent(id, null, "created", createdMsg);
    return id;
  });
}

async function nextForwardGroupSortOrder(userId: number, groupMode: ForwardGroupMode) {
  const q = quoteIdentifier;
  const params: any[] = [groupMode, ...(userId > 0 ? [userId] : [])];
  const where = ` WHERE ${q("groupMode")} = ?${userId > 0 ? ` AND ${q("userId")} = ?` : ""}`;
  const rows = await queryRaw<{ nextSortOrder: number }>(
    `SELECT COALESCE(MAX(${q("sortOrder")}), -1) + 1 AS ${q("nextSortOrder")} FROM ${q("forward_groups")}${where}`,
    params,
  ).catch(() => []);
  const value = Number(rows[0]?.nextSortOrder || 0);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export async function reorderForwardGroups(groupMode: ForwardGroupMode, ids: number[], startIndex = 0) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const mode = groupModeOf({ groupMode });
  const orderedIds = ids.map((id) => Math.floor(Number(id))).filter((id) => Number.isInteger(id) && id > 0);
  if (orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length) throw new Error("排序数据无效");
  const rows = await db.select({ id: forwardGroups.id, groupMode: forwardGroups.groupMode }).from(forwardGroups).where(inArray(forwardGroups.id, orderedIds));
  if (rows.length !== orderedIds.length) throw new Error("排序中包含不存在的转发项目");
  if ((rows as any[]).some((row) => groupModeOf(row) !== mode)) throw new Error("排序项目类型不一致");
  const q = quoteIdentifier;
  const base = Math.max(0, Math.floor(Number(startIndex) || 0));
  await withDatabaseTransaction(async () => {
    for (const [index, id] of orderedIds.entries()) {
      await executeRaw(`UPDATE ${q("forward_groups")} SET ${q("sortOrder")} = ? WHERE ${q("id")} = ?`, [base + index, id]);
    }
  });
}

export async function updateForwardGroup(id: number, data: Partial<InsertForwardGroup>, options: { skipSync?: boolean } = {}) {
  await (await getDb()).update(forwardGroups).set({ ...data, updatedAt: nowDate() }).where(eq(forwardGroups.id, id));
  if (!options.skipSync) {
    await syncForwardGroupRules(id);
    if (isCollectionGroupMode(groupModeOf(await getForwardGroupById(id)))) await refreshForwardGroupReferences(id);
  }
}

export async function replaceForwardGroupMembers(
  groupId: number,
  members: ForwardGroupMemberInput[],
  options: { skipSync?: boolean; deferRefresh?: boolean } = {},
) {
  if (members.length === 0) throw new Error("转发组至少需要一个成员");
  const group = await getForwardGroupById(groupId);
  const groupMode = groupModeOf(group);
  const externalEntry = (groupMode === "chain" || groupMode === "port") && Number((group as any)?.entryGroupId || 0) > 0;
  validateForwardGroupModeMembers(groupMode, String((group as any)?.groupType || "host"), members, { externalEntry });
  const normalizedMembers = await Promise.all(members.map((m, i) => normalizeForwardGroupMemberInput(groupMode, m, i, { externalEntry })));
  await validateForwardGroupRecordMembers(group, normalizedMembers as any);
  for (const member of normalizedMembers) await targetHostIdForMember(member);

  const memberKey = (m: any) => `${m.memberType}:${m.memberType === "host" ? Number(m.hostId) : Number(m.tunnelId)}`;
  const previousHostIds = await withDatabaseTransaction(async () => {
    const db = await getDb();
    const existing = await db.select().from(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, groupId)) as any[];
    const prevHostIds = uniquePositiveIds(existing.filter((m) => m.memberType === "host").map((m) => m.hostId));
    const keepKeys = new Set(normalizedMembers.map(memberKey));

    for (const old of existing) {
      if (!keepKeys.has(memberKey(old))) {
        for (const rule of (await getForwardGroupChildRulesForMember(Number(old.id))) as any[]) await removeManagedRule(Number(rule.id), options);
        if (old.ruleId) await removeManagedRule(Number(old.ruleId), options);
        await db.delete(forwardGroupMembers).where(eq(forwardGroupMembers.id, old.id));
      }
    }

    const currentByKey = new Map(((await db.select().from(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, groupId))) as any[]).map((r) => [memberKey(r), r]));
    for (const [index, member] of normalizedMembers.entries()) {
      const found = currentByKey.get(memberKey(member));
      if (found) {
        const payload: Partial<InsertForwardGroupMember> = {
          priority: member.priority ?? index,
          isEnabled: dbBool(member.isEnabled, true),
          connectHost: member.connectHost ?? null,
          updatedAt: nowDate(),
        } as any;
        await db.update(forwardGroupMembers).set(payload).where(eq(forwardGroupMembers.id, found.id));
      } else {
        await insertForwardGroupMemberRow(groupId, member, index);
      }
    }

    const activeMemberId = Number((group as any)?.activeMemberId || 0);
    if (activeMemberId > 0) {
      const remaining = await db.select({ id: forwardGroupMembers.id, isEnabled: forwardGroupMembers.isEnabled })
        .from(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, groupId));
      if (!(remaining as any[]).some((m) => Number(m.id) === activeMemberId && dbBool(m.isEnabled))) {
        await db.update(forwardGroups).set({ activeMemberId: null, updatedAt: nowDate() }).where(and(
          eq(forwardGroups.id, groupId), eq(forwardGroups.activeMemberId, activeMemberId),
        ));
      }
    }
    return prevHostIds;
  });

  if (options.skipSync) return;
  if (isCollectionGroupMode(groupMode)) {
    await runForwardGroupFailover(groupId, { forceSync: true, manual: true });
    await refreshForwardGroupReferences(groupId, { reason: `${groupMode}-group-members-updated`, previousHostIds });
  } else {
    await syncForwardGroupRules(groupId, { preserveRuntime: true });
  }
}

export async function deleteForwardGroup(id: number) {
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    if ((await db.select({ id: forwardGroups.id }).from(forwardGroups).where(eq(forwardGroups.entryGroupId, id))).length) {
      throw new Error("入口组仍被端口转发或转发链引用，请先修改或删除关联转发组");
    }
    if ((await db.select({ id: tunnels.id }).from(tunnels).where(or(eq(tunnels.entryGroupId, id), eq(tunnels.exitGroupId, id)))).length) {
      throw new Error("转发组仍被隧道引用，请先修改或删除关联隧道");
    }
    for (const rule of (await getForwardGroupChildRules(id)) as any[]) await removeManagedRule(Number(rule.id));
    for (const template of (await getForwardGroupTemplateRules(id)) as any[]) await markForwardRulePendingDelete(Number(template?.id || 0));
    for (const member of (await db.select().from(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, id))) as any[]) {
      if (member.ruleId) await removeManagedRule(Number(member.ruleId));
    }
    await db.delete(forwardGroupEvents).where(eq(forwardGroupEvents.groupId, id));
    await db.delete(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, id));
    await db.delete(userForwardGroupPermissions).where(eq(userForwardGroupPermissions.forwardGroupId, id));
    await db.delete(forwardGroupLatencyStats).where(eq(forwardGroupLatencyStats.groupId, id));
    await executeRaw(`DELETE FROM ${quoteIdentifier("resource_traffic_baselines")} WHERE ${quoteIdentifier("groupId")} = ?`, [id]);
    await db.delete(forwardGroups).where(eq(forwardGroups.id, id));
    await afterDatabaseCommit(() => {
      forwardGroupHealthRechecks.replace(id, null);
      portEntryRetryLogs.delete(id);
      clearLinkAccessScopeCache();
      displayQueries.invalidate();
      dashboardSummaries.clear();
    });
  });
}

export async function reorderForwardGroupMembers(groupId: number, memberIds: number[]) {
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    for (const [index, memberId] of memberIds.entries()) {
      await db.update(forwardGroupMembers).set({ priority: index, updatedAt: nowDate() }).where(and(
        eq(forwardGroupMembers.groupId, groupId), eq(forwardGroupMembers.id, memberId),
      ));
    }
    await insertForwardGroupEvent(groupId, null, "reorder", "Member priority updated.");
  });
}

export async function syncForwardChainsForHost(hostId: number, previousHost?: any) {
  const db = await getDb();
  if (!db) return;
  const currentHost = await getHostById(hostId);
  const rows = await db.select({ groupId: forwardGroupMembers.groupId }).from(forwardGroupMembers).where(and(
    eq(forwardGroupMembers.memberType, "host"), eq(forwardGroupMembers.hostId, hostId),
  ));
  for (const groupId of uniquePositiveIds((rows as any[]).map((r) => r.groupId))) {
    const group = await getForwardGroupById(groupId);
    const mode = groupModeOf(group);
    if (mode === "entry") await runForwardGroupFailover(groupId);
    if (mode !== "chain") continue;
    const hasExternalEntry = (await chainEntryMembers(group)).length > 0;
    const currentPrivate = privateAddressForHost(currentHost);
    const currentIpv6 = ipv6AddressForConnectHost(currentHost);
    const previousPublic = entryAddressForHost(previousHost);
    const previousPrivate = privateAddressForHost(previousHost);
    const previousIpv6 = ipv6AddressForConnectHost(previousHost);
    for (const [index, member] of (sortedMembers(group) as any[]).entries()) {
      if (Number(member.hostId || 0) !== Number(hostId)) continue;
      const stored = String(member.connectHost || "").trim();
      const nextConnectHost = (index === 0 && !hasExternalEntry) ? null
        : previousPrivate && stored === previousPrivate ? (currentPrivate || null)
        : previousIpv6 && stored === previousIpv6 ? (currentIpv6 || null)
        : previousPublic && stored === previousPublic ? null
        : undefined;
      if (nextConnectHost !== undefined && (stored || null) !== nextConnectHost) {
        await db.update(forwardGroupMembers).set({ connectHost: nextConnectHost, updatedAt: nowDate() } as any).where(eq(forwardGroupMembers.id, member.id));
      }
    }
    await syncForwardGroupRules(groupId, { validatePorts: false, createMissing: false });
  }
}

async function activeForwardGroupIdsForHost(hostId: number) {
  const id = Number(hostId || 0);
  const db = Number.isInteger(id) && id > 0 ? await getDb() : null;
  if (!db) return [];
  const [directRows, tunnelRows] = await Promise.all([
    db.select({ groupId: forwardGroupMembers.groupId }).from(forwardGroupMembers).where(and(
      eq(forwardGroupMembers.memberType, "host"), eq(forwardGroupMembers.hostId, id), eq(forwardGroupMembers.isEnabled, true),
    )),
    db.select({ groupId: forwardGroupMembers.groupId }).from(forwardGroupMembers)
      .innerJoin(tunnels, eq(forwardGroupMembers.tunnelId, tunnels.id))
      .where(and(eq(forwardGroupMembers.memberType, "tunnel"), eq(tunnels.entryHostId, id), eq(forwardGroupMembers.isEnabled, true))),
  ]);
  const groupIds = uniquePositiveIds([...(directRows as any[]), ...(tunnelRows as any[])].map((r) => r.groupId));
  if (groupIds.length === 0) return [];
  const groupRows = await db.select({ id: forwardGroups.id, groupMode: forwardGroups.groupMode, isEnabled: forwardGroups.isEnabled })
    .from(forwardGroups).where(inArray(forwardGroups.id, groupIds));
  return (groupRows as any[])
    .filter((g) => dbBool(g?.isEnabled) && supportsChinaHealthMode(groupModeOf(g)))
    .map((g) => Number(g.id || 0));
}

export async function runForwardGroupsForHostAddressChange(hostId: number, reason = "host-address-changed") {
  const id = Number(hostId || 0);
  const activeGroupIds = await activeForwardGroupIdsForHost(id);
  if (activeGroupIds.length === 0) return 0;
  appendPanelLog("info", `[HostAddress] host=${id} refreshing ${activeGroupIds.length} DDNS group(s) reason=${reason}`);
  await runForwardGroupFailoverByIds(activeGroupIds, { forceSync: true, suppressSwitchNotify: true });
  return activeGroupIds.length;
}

export { runForwardGroupFailover, runForwardGroupFailoverSweep } from "./forwardGroupFailoverDdns";
