import crypto from "crypto";
import { isIP } from "net";
import { resolve4, resolve6 } from "dns/promises";
import { Router, Request, Response } from "express";
import * as db from "./db";
import { AGENT_VERSION } from "./_core/systemRouter";
import { isReleaseSemver } from "../shared/versions";
import { appendPanelLog } from "./_core/panelLogger";
import { isDatabaseBusyError } from "./databaseHealthState";
import { SERVICE_BUSY_MESSAGE } from "../shared/databaseHealth";
import {
  FORWARD_TYPES,
  forwardRuleProtocols,
  isForwardProtocolEnabled,
  normalizeForwardRuleProtocol,
  normalizeForwardProtocolSettings,
  type ForwardType,
} from "@shared/forwardTypes";
import { isTunnelProtocolEnabled } from "./forwardProtocolSettings";
import {
  buildPortForwardSpec,
  gostRuntimeApiConfig,
  sanitizeStructuredAgentAction,
} from "./agentActionCommands";
import {
  clearHostTcpingRequest,
  hasHostTcpingRequest,
  isHostMetricsWatching,
  resolveAgentUninstallTombstoneByToken,
} from "./agentEvents";
import {
  claimPendingSelfTestsForAgent,
  hasAgentVersionChanged,
  isAgentUpgradeTargetSatisfied,
  tunnelSecretSeed,
} from "./agentRouteUtils";
import {
  agentHeartbeatGate,
  agentStableHeartbeatPlanCache,
  buildBusyAgentHeartbeatResponse,
  buildPresenceAgentHeartbeatResponse,
  selectAgentHeartbeatInterval,
  selectAgentTrafficReportInterval,
  shouldPersistAgentPresence,
} from "./agentHeartbeatGate";
import { getAgentHostFromRequest, getAgentPresenceHostFromRequest, getResolvedAgentToken } from "./agentAuth";
import { normalizeAgentText, normalizeNetworkInterface } from "./agentInputValidation";
import { mergeAgentReportedAddress } from "./agentAddressState";
import { updateAgentToolInventory } from "./agentToolInventory";
import { recordAgentConnectionStats } from "./agentConnectionStats";
import {
  getHostExternallyOccupiedPorts,
  pruneHostOccupiedPorts,
  updateHostOccupiedPorts,
} from "./hostOccupiedPorts";
import { hostNetworkLive } from "./hostNetworkLive";
import { handleHostAddressChanged, refreshAgentsAffectedByHostAddress } from "./hostAddressRuntime";
import { clearTunnelRuntimeStatusForHost } from "./tunnelRuntimeStatus";
import { recordAuthenticatedAgentActivity } from "./agentActivity";
import { observePresenceCapableHostActivity, registerPresenceCapableHost } from "./agentFastLiveness";
import { runAgentRuntimeRecovery } from "./agentRuntimeRecovery";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";
import {
  gostMuxKeepaliveMetadata,
  gostTunnelHandlerMetadata,
  planGostTunnelExitRelay,
  planGostTunnelRuleProtocol,
} from "./gostTunnelProtocol";
import {
  gostProxyProtocolMetadata,
  gostTunnelProxyProtocolPlan,
  planGuardAndBackendProxyProtocol,
  resolveRuleProxyProtocolOptions,
} from "./gostProxyProtocol";
import {
  formatRealmBalance,
  isRealmTunnelMode,
  planRealmTunnelTransport,
  realmTunnelSupportsUdp,
  renderRealmTunnelExitToml,
  type RealmTunnelExitEndpoint,
} from "./realmTunnelProtocol";
import { gostTunnelTransportType } from "./tunnelRuntimePlan";
import { gostExitSelector, shouldUseFastTunnelFailover } from "./tunnelExitStrategy";
import { selectTunnelDialAddress } from "./tunnelAddressSelection";
import { buildTunnelRuleLatencyProbe } from "./ruleLatency";
import { gateForwardRulesForRuntime } from "./linkAccessView";
import { selectResolvedTargetIp } from "./dnsTargetResolution";
import { ipAccessLimitAction, ipAccessLimitSpecs } from "./ipAccessLimits";
import { connectionLimitAction, connectionLimitSpecs } from "./connectionLimits";
import { portAccessLimitAction, portAccessLimitSpecs } from "./portAccessLimits";
import { agentStatusOrderGuard, agentStatusOrderingKey } from "./agentStatusOrdering";
import { forwardGroupProbeTopologyKey, tunnelProbeTopologyKey } from "./probeTopology";
import { hasQueuedLookingGlassAgentTasks, takeLookingGlassAgentTasks } from "./lookingGlassAgentTasks";
import { hasQueuedIperf3AgentTasks, takeIperf3AgentTasks } from "./iperf3AgentTasks";
import { hasQueuedLinkSpeedTasks, recordLinkSpeedCapability, takeLinkSpeedTasks } from "./linkSpeedTasks";
import { normalizeLinkProbeMethod, normalizeRuleLatencyProbeMethod } from "@shared/latencyProbe";
import { exitGroupUsesMultipleExits } from "@shared/exitStrategy";
import { hostTrafficExcluded } from "../shared/hostTrafficPolicy";
import { normalizeGithubAcceleratorUrl } from "../shared/githubAccelerator";
import { isReverseTunnel } from "../shared/tunnelDirection";
import { evaluateAgentHeartbeatPanelUrl } from "./agentPanelUrlRollout";

const GOST_TUNNEL_MODES = new Set(["tls", "wss", "tcp", "mtls", "mwss", "mtcp"]);
const RUNTIME_CONFIG_DIR = "/etc/justforward/runtime";
const RUNTIME_CONFIG_PATH = `${RUNTIME_CONFIG_DIR}/gost.json`;
const TUNNEL_RUNTIME_CONFIG_PATH = `${RUNTIME_CONFIG_DIR}/tunnel-gost.json`;
const REALM_TUNNEL_EXIT_CONFIG_PATH = "/etc/justforward/realm/tunnel-exit.toml";
const GOST_SERVICE_NAME = "justforward-runtime";
const TUNNEL_RUNTIME_SERVICE_NAME = "justforward-tunnel-runtime";
const REALM_TUNNEL_EXIT_SERVICE_NAME = "justforward-realm-tunnel-exit";
const BYTES_PER_MEGABIT = 1_000_000 / 8;

const AGENT_HOST_CACHE_MAX = 4096;
const AGENT_DNS_CACHE_TTL_MS = 60_000;
const AGENT_DESIRED_STATE_RESEND_MS = 30_000;

const GOST_UDP_LISTENER_METADATA = {
  keepalive: true,
  ttl: "30s",
  readBufferSize: "8192",
  readQueueSize: "64",
  backlog: "128",
} as const;

const AGENT_STATE_SECTION_NAMES = [
  "runningRules",
  "ruleLatencyProbes",
  "tunnelProbes",
  "forwardGroupProbes",
  "guardRules",
  "dnsWatch",
] as const;
type AgentStateSectionName = (typeof AGENT_STATE_SECTION_NAMES)[number];
type AgentStateSignatures = Partial<Record<AgentStateSectionName, string>>;

const agentDesiredStateSendCache = new Map<number, { signature: string; sentAt: number }>();
const agentConfigRevisionByHost = new Map<number, number>();
const agentDnsCache = new Map<string, { ip: string; resolvedAt: number }>();
const hostMetricsLastInsertAt = new Map<number, number>();

export function buildGostRuleListener(protocol: "tcp" | "udp") {
  return protocol === "udp"
    ? { type: protocol, metadata: { ...GOST_UDP_LISTENER_METADATA } }
    : { type: protocol };
}

export function normalizeAgentRuntimeBoolean(value: unknown): unknown {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  return value;
}

function runtimeBool(value: unknown, fallback = false): boolean {
  const normalized = normalizeAgentRuntimeBoolean(value);
  return typeof normalized === "boolean" ? normalized : fallback;
}

const DESIRED_ACTION_OMITTED_KEYS = new Set([
  "issuedAt",
  "configRevision",
  "configHash",
  "forceRuntimeSync",
  "reportStatus",
]);

function canonicalJsonString(value: any, omitObjectKeys?: ReadonlySet<string>): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: Array<{ key: string; serialized: string }> = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const serialized = canonicalJsonString(value[i]);
      items[i] = serialized === undefined
        ? { key: "", serialized: "null" }
        : { key: serialized, serialized };
    }
    items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    let out = "[";
    for (let i = 0; i < items.length; i += 1) {
      if (i > 0) out += ",";
      out += items[i].serialized;
    }
    return `${out}]`;
  }
  if (typeof value.toJSON === "function") {
    return JSON.stringify(value);
  }
  const keys = Object.keys(value).sort();
  let out = "{";
  let first = true;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (omitObjectKeys?.has(key)) continue;
    const serialized = canonicalJsonString(value[key]);
    if (serialized === undefined) continue;
    if (!first) out += ",";
    first = false;
    out += `${JSON.stringify(key)}:${serialized}`;
  }
  return `${out}}`;
}

export function stableStateSignature(value: any): string {
  return crypto
    .createHash("sha256")
    .update(canonicalJsonString(value) ?? "null")
    .digest("hex")
    .slice(0, 24);
}

export function stableDesiredStateHash(actions: any[]): string {
  const list = actions || [];
  const items: Array<{ key: string; serialized: string }> = new Array(list.length);
  for (let i = 0; i < list.length; i += 1) {
    const serialized = canonicalJsonString(list[i] || {}, DESIRED_ACTION_OMITTED_KEYS) ?? "{}";
    items[i] = { key: serialized, serialized };
  }
  items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  let joined = "[";
  for (let i = 0; i < items.length; i += 1) {
    if (i > 0) joined += ",";
    joined += items[i].serialized;
  }
  joined += "]";
  return crypto
    .createHash("sha256")
    .update(joined)
    .digest("hex")
    .slice(0, 24);
}

export function invalidateAgentDesiredStateCache(
  hostId: number,
  _options: { preserveLocalRuntimeState?: boolean } = {},
) {
  const id = Number(hostId);
  if (!Number.isInteger(id) || id <= 0) return;
  agentDesiredStateSendCache.delete(id);
  agentStableHeartbeatPlanCache.invalidate(id);
  agentHeartbeatGate.clear(id);
  setBoundedMapValue(agentConfigRevisionByHost, id, (agentConfigRevisionByHost.get(id) || 0) + 1, AGENT_HOST_CACHE_MAX);
}

export function pruneAgentHeartbeatCaches(now = Date.now()) {
  pruneMapEntries(agentDesiredStateSendCache, (entry) => now - entry.sentAt > 60 * 60 * 1000);
  pruneMapEntries(agentDnsCache, (entry) => now - entry.resolvedAt > 10 * 60 * 1000);
  pruneMapEntries(hostMetricsLastInsertAt, (ts) => now - ts > 60 * 60 * 1000);
  pruneHostOccupiedPorts(now);
}

const agentHeartbeatCacheTimer = setInterval(() => pruneAgentHeartbeatCaches(), 10 * 60 * 1000);
agentHeartbeatCacheTimer.unref?.();

function normalizeAgentRevision(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

export type HostConfigRevisionContext = {
  floorRevision?: number;
  reportedReceivedRevision?: number;
  reportedReceivedHash?: string;
  reportedAppliedHash?: string;
};

export function nextHostConfigRevision(
  hostId: number,
  hash: string,
  context: HostConfigRevisionContext = {},
): number {
  const current = agentConfigRevisionByHost.get(hostId) || 0;
  const floor = Math.max(
    current,
    normalizeAgentRevision(context.floorRevision),
    normalizeAgentRevision(context.reportedReceivedRevision),
  );
  const cached = agentDesiredStateSendCache.get(hostId);

  // Fast path: desired state hash is unchanged and our revision already meets or exceeds
  // everything persisted in DB and reported by the Agent.
  if (cached && cached.signature === hash && current > 0 && current >= floor) {
    return current;
  }

  // If the Panel restarted (empty in-memory cache/revision) and the Agent already holds
  // this exact desired state hash at `floor`, adopt `floor` so the Agent accepts it
  // instead of rejecting a lower reset counter as stale.
  const reportedReceived = normalizeAgentRevision(context.reportedReceivedRevision);
  const reportedReceivedHash = String(context.reportedReceivedHash || "").trim();
  const reportedAppliedHash = String(context.reportedAppliedHash || "").trim();
  const agentAlreadyMatchesHash = floor > 0
    && reportedReceived >= floor
    && reportedReceivedHash === hash
    && (reportedAppliedHash === "" || reportedAppliedHash === hash);
  if (agentAlreadyMatchesHash) {
    setBoundedMapValue(agentConfigRevisionByHost, hostId, floor, AGENT_HOST_CACHE_MAX);
    return floor;
  }

  // Otherwise advance strictly past both our in-memory revision and any revision previously
  // observed by the Agent or database, guaranteeing monotonic progress across restarts.
  const next = Math.max(floor, 1) + 1;
  setBoundedMapValue(agentConfigRevisionByHost, hostId, next, AGENT_HOST_CACHE_MAX);
  return next;
}

function shouldSendDesiredState(hostId: number, hash: string, force: boolean, now: number): boolean {
  if (force) {
    setBoundedMapValue(agentDesiredStateSendCache, hostId, { signature: hash, sentAt: now }, AGENT_HOST_CACHE_MAX);
    return true;
  }
  const cached = agentDesiredStateSendCache.get(hostId);
  if (!cached || cached.signature !== hash || now - cached.sentAt >= AGENT_DESIRED_STATE_RESEND_MS) {
    setBoundedMapValue(agentDesiredStateSendCache, hostId, { signature: hash, sentAt: now }, AGENT_HOST_CACHE_MAX);
    return true;
  }
  return false;
}

function cleanEndpointHost(value: unknown): string {
  return String(value || "").trim().replace(/^\[(.*)\]$/, "$1");
}

function isIpv6Literal(value: unknown): boolean {
  const host = cleanEndpointHost(value);
  return isIP(host) === 6;
}

function endpointHostPort(host: unknown, port: unknown): string {
  const clean = cleanEndpointHost(host);
  const p = Math.max(0, Math.floor(Number(port) || 0));
  return isIpv6Literal(clean) ? `[${clean}]:${p}` : `${clean}:${p}`;
}

function isGostTunnelMode(tunnel: any): boolean {
  return !!tunnel && GOST_TUNNEL_MODES.has(String(tunnel.mode || "").trim().toLowerCase());
}

function isHostnameAddress(value: string): boolean {
  const clean = cleanEndpointHost(value);
  return !!clean && isIP(clean) === 0;
}

async function resolveTargetIpCached(ruleId: number, raw: string, force = false): Promise<string> {
  const clean = cleanEndpointHost(raw);
  if (!clean || isIP(clean) !== 0) return clean;
  const key = `${ruleId}:${clean}`;
  const now = Date.now();
  const cached = agentDnsCache.get(key);
  if (!force && cached && now - cached.resolvedAt < AGENT_DNS_CACHE_TTL_MS) {
    return cached.ip;
  }
  try {
    const [v4, v6] = await Promise.all([
      resolve4(clean).catch(() => [] as string[]),
      resolve6(clean).catch(() => [] as string[]),
    ]);
    const picked = selectResolvedTargetIp(clean, v4[0] || v6[0] || "", cached ? { raw: clean, ip: cached.ip } : undefined);
    if (picked) {
      setBoundedMapValue(agentDnsCache, key, { ip: picked, resolvedAt: now }, AGENT_HOST_CACHE_MAX);
      return picked;
    }
  } catch {
    // Keep original hostname if DNS resolution temporarily fails.
  }
  return cached?.ip || clean;
}

function normalizeRateLimitMbps(value: unknown): number {
  const n = Number(value || 0);
  return Number.isFinite(n) && n > 0 ? Math.min(100_000, n) : 0;
}

function mbpsToBytesPerSecond(mbps: number): number {
  return Math.max(1024, Math.round(mbps * BYTES_PER_MEGABIT));
}

function normalizeAgentStateSignatures(input: any): AgentStateSignatures {
  const out: AgentStateSignatures = {};
  if (!input || typeof input !== "object") return out;
  for (const name of AGENT_STATE_SECTION_NAMES) {
    const sig = typeof input[name] === "string" ? input[name].trim().slice(0, 64) : "";
    if (sig) out[name] = sig;
  }
  return out;
}

function buildAgentStateResponseSections(
  sections: Record<AgentStateSectionName, any[]>,
  clientSignatures: AgentStateSignatures,
) {
  const signatures: Record<AgentStateSectionName, string> = {} as any;
  const payload: Partial<Record<AgentStateSectionName, any[]>> = {};
  for (const name of AGENT_STATE_SECTION_NAMES) {
    const sig = stableStateSignature(sections[name]);
    signatures[name] = sig;
    if (clientSignatures[name] !== sig) {
      payload[name] = sections[name];
    }
  }
  return { signatures, payload };
}

function respondAgentDatabaseBusy(error: unknown, res: Response): boolean {
  if (!isDatabaseBusyError(error)) return false;
  res.status(503).setHeader("Retry-After", "5");
  res.json({ success: false, error: SERVICE_BUSY_MESSAGE });
  return true;
}

export async function resetAgentRuntimeStateForRecovery(hostId: number, reason: string, force = false) {
  await runAgentRuntimeRecovery(hostId, { preserveReportedRuntime: false, force }, async () => {
    await db.resetAgentRuntimeStateForHost(hostId);
    clearTunnelRuntimeStatusForHost(hostId);
    invalidateAgentDesiredStateCache(hostId);
    await refreshAgentsAffectedByHostAddress(hostId, reason);
    appendPanelLog("info", `[AgentRecovery] host=${hostId} reason=${reason}`);
  });
}

function tunnelForwardProtos(protocol: unknown): Array<"tcp" | "udp"> {
  return forwardRuleProtocols(protocol, "both");
}

function mapGostSelectorStrategy(strategy: unknown): "fifo" | "round" | "rand" | "hash" {
  switch (String(strategy || "fallback").trim().toLowerCase()) {
    case "round_robin":
    case "round":
      return "round";
    case "random":
    case "rand":
      return "rand";
    case "ip_hash":
    case "hash":
      return "hash";
    case "fallback":
    case "fifo":
    default:
      return "fifo";
  }
}

function parseRuleExtraTargets(raw: unknown): Array<{ targetIp: string; targetPort: number }> {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item: any) => ({
        targetIp: cleanEndpointHost(item?.targetIp),
        targetPort: Math.floor(Number(item?.targetPort || 0)),
      }))
      .filter((item) => item.targetIp && item.targetPort >= 1 && item.targetPort <= 65535);
  } catch {
    return [];
  }
}

async function resolveRuleTargetEndpoints(
  ruleId: number,
  rule: any,
  forceReconcile: boolean,
  dnsWatches: Map<string, { host: string; scope: string; refId?: number }>,
  watchDns: boolean,
): Promise<Array<{ rawIp: string; resolvedIp: string; port: number; addr: string }>> {
  const candidates: Array<{ targetIp: string; targetPort: number }> = [];
  const primaryIp = cleanEndpointHost(rule?.targetIp);
  const primaryPort = Math.floor(Number(rule?.targetPort || 0));
  if (primaryIp && primaryPort >= 1 && primaryPort <= 65535) {
    candidates.push({ targetIp: primaryIp, targetPort: primaryPort });
  }
  if (runtimeBool(rule?.failoverEnabled)) {
    for (const extra of parseRuleExtraTargets(rule?.failoverTargets)) {
      candidates.push(extra);
    }
  }
  const seen = new Set<string>();
  const resolved: Array<{ rawIp: string; resolvedIp: string; port: number; addr: string }> = [];
  for (const item of candidates) {
    const key = `${item.targetIp}:${item.targetPort}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (watchDns && isHostnameAddress(item.targetIp)) {
      dnsWatches.set(`rule:${ruleId}:${item.targetIp}`, { host: item.targetIp, scope: "rule", refId: ruleId });
    }
    const ip = await resolveTargetIpCached(ruleId, item.targetIp, forceReconcile);
    resolved.push({
      rawIp: item.targetIp,
      resolvedIp: ip || item.targetIp,
      port: item.targetPort,
      addr: endpointHostPort(ip || item.targetIp, item.targetPort),
    });
  }
  return resolved;
}

function pickEffectiveRateLimitMbps(rule: any, tunnel: any, group: any, user: any): { inMbps: number; outMbps: number } {
  const ruleIn = normalizeRateLimitMbps(rule?.rateLimitIn) || normalizeRateLimitMbps(rule?.rateLimitMbps);
  const ruleOut = normalizeRateLimitMbps(rule?.rateLimitOut) || normalizeRateLimitMbps(rule?.rateLimitMbps);
  const candidatesIn = [
    ruleIn,
    normalizeRateLimitMbps(tunnel?.rateLimitMbps),
    normalizeRateLimitMbps(group?.rateLimitMbps),
    normalizeRateLimitMbps(user?.gostRateLimitIn),
  ].filter((v) => v > 0);
  const candidatesOut = [
    ruleOut,
    normalizeRateLimitMbps(tunnel?.rateLimitMbps),
    normalizeRateLimitMbps(group?.rateLimitMbps),
    normalizeRateLimitMbps(user?.gostRateLimitOut),
  ].filter((v) => v > 0);
  return {
    inMbps: candidatesIn.length > 0 ? Math.min(...candidatesIn) : 0,
    outMbps: candidatesOut.length > 0 ? Math.min(...candidatesOut) : 0,
  };
}

function effectiveScalarRateLimitMbps(limits: { inMbps: number; outMbps: number }): number {
  if (limits.inMbps > 0 && limits.outMbps > 0) {
    return Math.round(Math.min(limits.inMbps, limits.outMbps));
  }
  return Math.round(Math.max(limits.inMbps, limits.outMbps));
}

function buildGostDirectionalLimiterLimits(limits: { inMbps: number; outMbps: number }): string[] {
  const inBytes = limits.inMbps > 0 ? mbpsToBytesPerSecond(limits.inMbps) : 0;
  const outBytes = limits.outMbps > 0 ? mbpsToBytesPerSecond(limits.outMbps) : 0;
  return [`$ ${inBytes}B ${outBytes}B`];
}

const GUARD_BACKEND_PORT_BASE = 40_000;
const GUARD_BACKEND_PORT_SPAN = 20_000;

export function allocateGuardBackendPort(ruleId: number, reservedPorts: Set<number>): number {
  const startOffset = ((Math.max(1, Math.floor(ruleId)) * 2_654_435_761) >>> 0) % GUARD_BACKEND_PORT_SPAN;
  for (let i = 0; i < GUARD_BACKEND_PORT_SPAN; i += 1) {
    const candidate = GUARD_BACKEND_PORT_BASE + ((startOffset + i) % GUARD_BACKEND_PORT_SPAN);
    if (!reservedPorts.has(candidate)) {
      reservedPorts.add(candidate);
      return candidate;
    }
  }
  return GUARD_BACKEND_PORT_BASE + startOffset;
}

function buildForwardGroupHealthSpec(rule: any, group: any) {
  if (!rule || !group) return undefined;
  if (String(group.groupMode || "") !== "failover") return undefined;
  if (!runtimeBool(group.isEnabled)) return undefined;
  if (runtimeBool(group.chinaHealthCheckEnabled)) return undefined;
  const groupId = Number(group.id || rule.forwardGroupId || 0);
  const memberId = Number(rule.forwardGroupMemberId || 0);
  if (groupId <= 0 || memberId <= 0) return undefined;
  return {
    groupId,
    memberId,
    failoverSeconds: Math.max(10, Math.floor(Number(group.failoverSeconds || 60))),
    recoverSeconds: Math.max(10, Math.floor(Number(group.recoverSeconds || 120))),
  };
}

function activeTunnelExitEndpoints<T extends { hostId: number; primary: boolean }>(
  tunnel: any,
  allExits: T[],
): T[] {
  const multiExit = runtimeBool(tunnel?.loadBalanceEnabled)
    && exitGroupUsesMultipleExits(tunnel?.loadBalanceStrategy);
  return multiExit ? allExits : allExits.slice(0, 1);
}

function buildGuardRulePayload(input: {
  ruleId: number;
  tunnelId: number;
  sourcePort: number;
  targetIp: string;
  targetPort: number;
  backendPort: number;
  backendForwardType: string;
  protocol: string;
  blockHttp: boolean;
  blockSocks: boolean;
  blockTls: boolean;
  proxyProtocolReceive?: boolean;
  proxyProtocolSend?: boolean;
  proxyProtocolVersion?: number;
  limits: { inMbps: number; outMbps: number };
}) {
  const applyGuardRateLimit = input.backendForwardType !== "gost";
  const limitIn = applyGuardRateLimit && input.limits.inMbps > 0 ? mbpsToBytesPerSecond(input.limits.inMbps) : 0;
  const limitOut = applyGuardRateLimit && input.limits.outMbps > 0 ? mbpsToBytesPerSecond(input.limits.outMbps) : 0;
  return {
    ruleId: input.ruleId,
    tunnelId: input.tunnelId,
    listenPort: input.sourcePort,
    sourcePort: input.sourcePort,
    bindAddress: "",
    targetIp: input.targetIp,
    targetPort: input.targetPort,
    backendPort: input.backendPort,
    backendForwardType: input.backendForwardType,
    protocol: input.protocol,
    policy: {
      blockHttp: input.blockHttp,
      blockSocks: input.blockSocks,
      blockTls: input.blockTls,
    },
    blockHttp: input.blockHttp,
    blockSocks: input.blockSocks,
    blockTls: input.blockTls,
    proxyProtocolReceive: !!input.proxyProtocolReceive,
    proxyProtocolSend: !!input.proxyProtocolSend,
    proxyProtocolVersion: Number(input.proxyProtocolVersion) === 1 ? 1 : 2,
    limitIn,
    limitOut,
    rateLimitScope: limitIn > 0 || limitOut > 0 ? `rule:${input.ruleId}` : "",
  };
}

export function registerAgentHeartbeatRoute(agentRouter: Router) {
  agentRouter.post("/api/agent/presence", async (req: Request, res: Response) => {
    try {
      const host = await getAgentPresenceHostFromRequest(req);
      if (!host) {
        const tombstone = resolveAgentUninstallTombstoneByToken(getResolvedAgentToken(req));
        if (tombstone) {
          res.json({
            success: true,
            presence: false,
            presenceSupported: false,
            agentUninstall: {
              requested: true,
              reason: tombstone.reason,
            },
          });
          return;
        }
        res.status(401).json({ error: "Invalid token" });
        return;
      }
      const wasOnline = !!host.isOnline && db.isFreshHostHeartbeat((host as any).lastHeartbeat);
      recordAuthenticatedAgentActivity(host.id);
      registerPresenceCapableHost(host.id);
      hostNetworkLive.record(Number(host.id), req.body?.networkSample, normalizeAgentText(req.body?.agentBootId, 128));
      if (shouldPersistAgentPresence({ wasOnline, lastHeartbeat: (host as any).lastHeartbeat })) {
        await db.touchHostHeartbeat(host.id);
      }
      if (!wasOnline) {
        void resetAgentRuntimeStateForRecovery(host.id, "agent-reconnected-presence").catch((error) => {
          console.warn(`[AgentRecovery] Presence recovery failed host=${host.id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      res.json(buildPresenceAgentHeartbeatResponse({ metricsWatching: isHostMetricsWatching(host.id) }));
    } catch (error) {
      if (respondAgentDatabaseBusy(error, res)) return;
      console.error("[Agent Presence] Error:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  agentRouter.post("/api/agent/heartbeat", async (req: Request, res: Response) => {
    let logHostId = 0;
    let releaseGate: (() => void) | null = null;
    try {
      const host = await getAgentHostFromRequest(req, { recordActivity: false });
      if (!host) {
        const tombstone = resolveAgentUninstallTombstoneByToken(getResolvedAgentToken(req));
        if (tombstone) {
          res.json({
            success: true,
            actions: [],
            selfTests: [],
            nextInterval: 300,
            requestLocalState: false,
            compactReports: true,
            presenceSupported: false,
            agentUninstall: {
              requested: true,
              reason: tombstone.reason,
            },
          });
          return;
        }
        res.status(401).json({ error: "Invalid token" });
        return;
      }
      logHostId = Number(host.id);
      const wasOnline = !!host.isOnline && db.isFreshHostHeartbeat((host as any).lastHeartbeat);
      recordAuthenticatedAgentActivity(logHostId);
      observePresenceCapableHostActivity(logHostId);

      updateAgentToolInventory(logHostId, req.body?.forwardTools, req.body?.forwardToolsCheckedAt);
      recordAgentConnectionStats(logHostId, req.body?.connectionStats);
      if (req.body?.occupiedPorts !== undefined) {
        updateHostOccupiedPorts(logHostId, req.body.occupiedPorts);
      }
      if (req.body?.linkSpeedSupported !== undefined) {
        recordLinkSpeedCapability(logHostId, req.body.linkSpeedSupported);
      }

      const compactMetrics = Array.isArray(req.body?.m) ? req.body.m : [];
      const heartbeatMetric = (key: string, index: number) => req.body?.[key] ?? compactMetrics[index];
      const cpuUsage = heartbeatMetric("cpuUsage", 0);
      const memoryUsage = heartbeatMetric("memoryUsage", 1);
      const memoryUsed = heartbeatMetric("memoryUsed", 2);
      const memoryTotal = heartbeatMetric("memoryTotal", 3);
      const networkIn = heartbeatMetric("networkIn", 7);
      const networkOut = heartbeatMetric("networkOut", 8);
      const uptime = heartbeatMetric("uptime", 12);

      hostNetworkLive.record(logHostId, { networkIn, networkOut, uptime }, normalizeAgentText(req.body?.agentBootId, 128));

      const busyHeartbeat = req.body?.busy === true || String(req.body?.busy || "").toLowerCase() === "true";
      const forceReconcile = req.body?.forceReconcile === true || String(req.body?.forceReconcile || "").toLowerCase() === "true";
      const metricsWatching = isHostMetricsWatching(logHostId);

      if (busyHeartbeat) {
        await db.touchHostHeartbeat(logHostId);
        res.json(buildBusyAgentHeartbeatResponse({
          requestLocalState: false,
          metricsWatching,
          trafficReportInterval: selectAgentTrafficReportInterval({ metricsWatching, strictAccounting: false }),
        }));
        return;
      }

      releaseGate = agentHeartbeatGate.tryAcquire(logHostId, { force: forceReconcile });
      if (!releaseGate) {
        await db.touchHostHeartbeat(logHostId);
        if (!wasOnline) {
          void resetAgentRuntimeStateForRecovery(logHostId, "agent-reconnected-heartbeat-coalesced").catch(() => undefined);
        }
        res.json({
          success: true,
          actions: [],
          selfTests: [],
          nextInterval: 5,
          requestLocalState: false,
          compactReports: true,
          presenceSupported: true,
          reconciliationCoalesced: true,
        });
        return;
      }

      // 1. Update host metadata & lightweight metrics
      const reportedOsInfo = normalizeAgentText(req.body?.osInfo, 256);
      const reportedCpuInfo = normalizeAgentText(req.body?.cpuInfo, 256);
      const reportedAgentVersion = normalizeAgentText(req.body?.agentVersion, 64);
      const reportedReceivedRevision = normalizeAgentRevision(req.body?.agentLastReceivedRevision);
      const reportedAppliedRevision = normalizeAgentRevision(req.body?.agentLastAppliedRevision);
      const reportedReceivedHash = normalizeAgentText(req.body?.agentLastReceivedHash, 128) || "";
      const reportedAppliedHash = normalizeAgentText(req.body?.agentLastAppliedHash, 128) || "";
      const dbReceivedRevision = normalizeAgentRevision((host as any).agentLastReceivedRevision);
      const dbAppliedRevision = normalizeAgentRevision((host as any).agentLastAppliedRevision);
      const revisionFloor = Math.max(dbReceivedRevision, dbAppliedRevision, reportedReceivedRevision, reportedAppliedRevision);
      const reportedAddress = mergeAgentReportedAddress(req.body, host);
      const addressChanged = (["ip", "ipv4", "ipv6"] as const).some(
        (key) => String((reportedAddress as any)[key] || "") !== String((host as any)[key] || ""),
      );
      const hostPatch: Record<string, any> = {
        ...reportedAddress,
        ...(reportedOsInfo ? { osInfo: reportedOsInfo } : {}),
        ...(reportedCpuInfo ? { cpuInfo: reportedCpuInfo } : {}),
        ...(Number(memoryTotal) > 0 ? { memoryTotal: Number(memoryTotal) } : {}),
        ...(reportedAgentVersion ? { agentVersion: reportedAgentVersion } : {}),
        ...(reportedReceivedRevision > 0 && reportedReceivedRevision !== dbReceivedRevision
          ? { agentLastReceivedRevision: reportedReceivedRevision }
          : {}),
        ...(reportedAppliedRevision > 0 && reportedAppliedRevision !== dbAppliedRevision
          ? { agentLastAppliedRevision: reportedAppliedRevision }
          : {}),
        ...(reportedReceivedHash && reportedReceivedHash !== String((host as any).agentLastReceivedHash || "")
          ? { agentLastReceivedHash: reportedReceivedHash }
          : {}),
        ...(reportedAppliedHash && reportedAppliedHash !== String((host as any).agentLastAppliedHash || "")
          ? { agentLastAppliedHash: reportedAppliedHash }
          : {}),
      };
      if (addressChanged) {
        Object.assign(hostPatch, {
          geoCountryCode: null,
          geoCountryName: null,
          geoRegion: null,
          geoEmoji: null,
          geoLatitudeMicro: null,
          geoLongitudeMicro: null,
          geoUpdatedAt: null,
        });
      }
      await db.updateHostHeartbeat(logHostId, hostPatch as any);

      if (addressChanged) {
        await handleHostAddressChanged(logHostId, { ...host, ...reportedAddress }, host, "agent-heartbeat-address-changed");
      }
      if (!wasOnline) {
        await resetAgentRuntimeStateForRecovery(logHostId, "agent-reconnected");
      }

      const versionChanged = hasAgentVersionChanged((host as any).agentVersion, reportedAgentVersion);
      if (versionChanged && reportedAgentVersion) {
        invalidateAgentDesiredStateCache(logHostId);
      }

      // Persist lightweight forwarding node metrics (throttled to ~30s unless watched)
      const now = Date.now();
      const lastMetricAt = hostMetricsLastInsertAt.get(logHostId) || 0;
      const metricIntervalMs = metricsWatching ? 5_000 : 30_000;
      if (now - lastMetricAt >= metricIntervalMs && (cpuUsage !== undefined || memoryUsage !== undefined || networkIn !== undefined)) {
        setBoundedMapValue(hostMetricsLastInsertAt, logHostId, now, AGENT_HOST_CACHE_MAX);
        await db.insertHostMetric({
          hostId: logHostId,
          cpuUsage: cpuUsage != null ? Number(cpuUsage) : null,
          memoryUsage: memoryUsage != null ? Number(memoryUsage) : null,
          memoryUsed: memoryUsed != null ? Number(memoryUsed) : null,
          networkIn: networkIn != null ? Math.max(0, Number(networkIn) || 0) : null,
          networkOut: networkOut != null ? Math.max(0, Number(networkOut) || 0) : null,
          uptime: uptime != null ? Math.max(0, Math.floor(Number(uptime) || 0)) : null,
        } as any).catch((err) => {
          console.warn(`[AgentMetrics] insert failed host=${logHostId}:`, err instanceof Error ? err.message : String(err));
        });
      }

      // 2. Agent upgrade check (NEVER emit panelUrl!)
      const effectiveAgentVersion = reportedAgentVersion || String((host as any).agentVersion || "");
      let agentUpgrade: { targetVersion: string; releaseVersion: string | null; githubAccelerator?: string } | null = null;
      if ((host as any).agentUpgradeRequested) {
        const defaultTargetVersion = isReleaseSemver(AGENT_VERSION) ? AGENT_VERSION : "";
        const targetVersion = String((host as any).agentUpgradeTargetVersion || defaultTargetVersion);
        if (
          !targetVersion
          || (effectiveAgentVersion && isAgentUpgradeTargetSatisfied(effectiveAgentVersion, targetVersion, defaultTargetVersion || undefined))
        ) {
          await db.clearHostAgentUpgradeRequest(logHostId);
        } else {
          agentUpgrade = {
            targetVersion,
            releaseVersion: (host as any).agentUpgradeReleaseVersion || null,
          };
        }
      }

      // 3. Load forwarding state for this host
      const [hostRulesRaw, hostTunnels, allSettings, pendingTests, forwardGroupProbeTopology] = await Promise.all([
        db.getForwardRulesForAgent(logHostId),
        db.getTunnelsByHost(logHostId),
        db.getAllSettings(),
        db.getPendingForwardTestsByHost(logHostId),
        db.getForwardGroupProbeTopologyForHost(logHostId).catch(() => ({
          chainGroups: [],
          chinaHealthProbes: [],
          entryHealthProbes: [],
        })),
      ]);
      if (agentUpgrade && allSettings.githubAcceleratorEnabled === "true") {
        const normalizedAccelerator = normalizeGithubAcceleratorUrl(allSettings.githubAcceleratorUrl);
        if (normalizedAccelerator) {
          agentUpgrade.githubAccelerator = normalizedAccelerator;
        }
      }
      const forwardProtocolSettings = normalizeForwardProtocolSettings(allSettings);
      const tunnelById = new Map<number, any>((hostTunnels as any[]).map((t) => [Number(t.id), t]));

      // Load multi-entry & multi-exit topology and peer hosts in batch
      const hostTunnelIds = (hostTunnels as any[]).map((t) => Number(t.id)).filter((id) => id > 0);
      const entryGroupIds = Array.from(new Set(
        (hostTunnels as any[]).map((t) => Number(t.entryGroupId || 0)).filter((id) => id > 0),
      ));
      const [tunnelExtraExitRows, tunnelHopRows, entryGroupRows] = await Promise.all([
        hostTunnelIds.length > 0 ? db.getTunnelExitNodesByTunnelIds(hostTunnelIds) : Promise.resolve([] as any[]),
        hostTunnelIds.length > 0 ? db.getTunnelHopsByTunnelIds(hostTunnelIds) : Promise.resolve([] as any[]),
        entryGroupIds.length > 0
          ? db.getForwardGroups(undefined, { includeRuntime: false, ids: entryGroupIds }) as Promise<any[]>
          : Promise.resolve([] as any[]),
      ]);

      const entryGroupById = new Map<number, any>((entryGroupRows as any[]).map((g) => [Number(g.id), g]));
      const rawExtraExitsByTunnelId = new Map<number, any[]>();
      const extraExitsByTunnelId = new Map<number, any[]>();
      for (const node of tunnelExtraExitRows as any[]) {
        const tid = Number(node.tunnelId || 0);
        if (!rawExtraExitsByTunnelId.has(tid)) rawExtraExitsByTunnelId.set(tid, []);
        rawExtraExitsByTunnelId.get(tid)!.push(node);
        if (!runtimeBool(node?.isEnabled, true)) continue;
        if (!extraExitsByTunnelId.has(tid)) extraExitsByTunnelId.set(tid, []);
        extraExitsByTunnelId.get(tid)!.push(node);
      }
      const tunnelHopsByTunnelId = new Map<number, any[]>();
      for (const hop of tunnelHopRows as any[]) {
        const tid = Number(hop.tunnelId || 0);
        if (!tunnelHopsByTunnelId.has(tid)) tunnelHopsByTunnelId.set(tid, []);
        tunnelHopsByTunnelId.get(tid)!.push(hop);
      }

      const tunnelEntryHostIdsByTunnelId = new Map<number, number[]>();
      const tunnelExitEndpointsByTunnelId = new Map<number, Array<{
        hostId: number;
        listenPort: number;
        connectHost: string | null;
        primary: boolean;
        exitNodeId: number;
      }>>();
      const peerHostIds = new Set<number>();

      for (const tunnel of hostTunnels as any[]) {
        const tid = Number(tunnel.id);
        const primaryEntry = Number(tunnel.entryHostId || 0);
        const entryGroup = entryGroupById.get(Number(tunnel.entryGroupId || 0));
        const groupEntryIds = Array.isArray(entryGroup?.members)
          ? entryGroup.members
            .filter((m: any) => m?.memberType === "host" && runtimeBool(m?.isEnabled, true) && Number(m?.hostId || 0) > 0)
            .map((m: any) => Number(m.hostId))
          : [];
        const entryIds = Array.from(new Set([
          ...(groupEntryIds.length > 0 ? groupEntryIds : []),
          ...(primaryEntry > 0 ? [primaryEntry] : []),
        ]));
        tunnelEntryHostIdsByTunnelId.set(tid, entryIds);
        for (const hid of entryIds) peerHostIds.add(hid);

        const exits: Array<{
          hostId: number;
          listenPort: number;
          connectHost: string | null;
          primary: boolean;
          exitNodeId: number;
        }> = [];
        if (Number(tunnel.exitHostId || 0) > 0) {
          exits.push({
            hostId: Number(tunnel.exitHostId),
            listenPort: Number(tunnel.listenPort || 0),
            connectHost: tunnel.connectHost ?? null,
            primary: true,
            exitNodeId: 0,
          });
          peerHostIds.add(Number(tunnel.exitHostId));
        }
        for (const node of extraExitsByTunnelId.get(tid) || []) {
          const hid = Number(node.hostId || 0);
          if (hid <= 0) continue;
          exits.push({
            hostId: hid,
            listenPort: Number(node.listenPort || 0),
            connectHost: node.connectHost ?? null,
            primary: false,
            exitNodeId: Number(node.id || 0),
          });
          peerHostIds.add(hid);
        }
        tunnelExitEndpointsByTunnelId.set(tid, exits);
      }

      const peerHosts = peerHostIds.size > 0 ? await db.getHostsByIds(Array.from(peerHostIds)) : [];
      const hostById = new Map<number, any>((peerHosts as any[]).map((h) => [Number(h.id), h]));
      hostById.set(logHostId, { ...host, ...hostPatch });

      // Load forward groups referenced by rules in parallel
      const groupIds = Array.from(new Set((hostRulesRaw as any[]).map((r) => Number(r.forwardGroupId || 0)).filter((id) => id > 0)));
      const groupsById = new Map<number, any>();
      if (groupIds.length > 0) {
        const fetchedGroups = await Promise.all(groupIds.map((gid) => db.getForwardGroupById(gid).catch(() => null)));
        for (const g of fetchedGroups) {
          if (g) groupsById.set(Number((g as any).id), g);
        }
      }

      // Gate rules against user quotas / account enabled status
      const gatedRules = await gateForwardRulesForRuntime(hostRulesRaw as any[]);

      // Load per-rule multi-exit port mappings for Realm tunnels in batch
      const realmRuleIds = gatedRules
        .filter((r: any) => Number(r.tunnelId || 0) > 0 && isRealmTunnelMode(tunnelById.get(Number(r.tunnelId))?.mode))
        .map((r: any) => Number(r.id));
      const ruleExitMappings = realmRuleIds.length > 0
        ? await db.getForwardRuleTunnelExitsByRuleIds(realmRuleIds)
        : [];
      const ruleExitMappingsByRuleId = new Map<number, any[]>();
      for (const m of ruleExitMappings as any[]) {
        const rid = Number(m.ruleId || 0);
        if (!ruleExitMappingsByRuleId.has(rid)) ruleExitMappingsByRuleId.set(rid, []);
        ruleExitMappingsByRuleId.get(rid)!.push(m);
      }

      // Load rule owners for user-level rate/IP/connection limits
      const ownerIds = Array.from(new Set(gatedRules.map((r) => Number(r.userId || 0)).filter((id) => id > 0)));
      const ownerById = new Map<number, any>();
      await Promise.all(ownerIds.map(async (uid) => {
        const u = await db.getUserById(uid).catch(() => null);
        if (u) ownerById.set(uid, u);
      }));

      const rawActions: any[] = [];
      const gostServices: any[] = [];
      const gostChains: any[] = [];
      const gostLimiters: any[] = [];
      const tunnelGostServices: any[] = [];
      const runningRules: any[] = [];
      const ruleLatencyProbes: any[] = [];
      const tunnelProbes: any[] = [];
      const dnsWatches = new Map<string, { host: string; scope: string; refId?: number }>();
      const guardRules: any[] = [];

      const activeRulesForLimits: any[] = [];
      const hostIface = normalizeNetworkInterface((host as any).networkInterface || "");

      const blockHttp = runtimeBool((host as any).blockHttp);
      const blockSocks = runtimeBool((host as any).blockSocks);
      const blockTls = runtimeBool((host as any).blockTls);
      const localHostTrafficExcluded = hostTrafficExcluded(hostById.get(logHostId));
      const emittedRuleLatencyProbeIds = new Set<number>();
      const reservedLocalPorts = new Set<number>(getHostExternallyOccupiedPorts(logHostId, "both"));
      for (const rule of gatedRules as any[]) {
        const sp = Number(rule?.sourcePort || 0);
        if (sp > 0) reservedLocalPorts.add(sp);
      }
      for (const tunnel of hostTunnels as any[]) {
        if (isReverseTunnel(tunnel)) continue;
        const tid = Number(tunnel.id);
        for (const ep of tunnelExitEndpointsByTunnelId.get(tid) || []) {
          if (ep.hostId === logHostId && ep.listenPort > 0) reservedLocalPorts.add(ep.listenPort);
        }
      }

      // 4. Process rules assigned to this host
      for (const rule of gatedRules as any[]) {
        if (rule.isForwardGroupTemplate) continue;
        const ruleId = Number(rule.id);
        const sourcePort = Number(rule.sourcePort || 0);
        const targetPort = Number(rule.targetPort || 0);
        const protocol = normalizeForwardRuleProtocol(rule.protocol, "both");
        const tunnelId = Number(rule.tunnelId || 0);
        const tunnel = tunnelId > 0 ? tunnelById.get(tunnelId) : null;
        const group = Number(rule.forwardGroupId || 0) > 0 ? groupsById.get(Number(rule.forwardGroupId)) : null;
        const owner = ownerById.get(Number(rule.userId || 0));

        const isPendingDelete = runtimeBool(rule.pendingDelete);
        const isRuleEnabled = runtimeBool(rule.isEnabled) && !isPendingDelete;

        const targetEndpoints = await resolveRuleTargetEndpoints(
          ruleId,
          rule,
          forceReconcile,
          dnsWatches,
          isRuleEnabled,
        );
        const rawTargetIp = cleanEndpointHost(rule.targetIp);
        const resolvedTargetIp = targetEndpoints[0]?.resolvedIp || (rawTargetIp ? await resolveTargetIpCached(ruleId, rawTargetIp, forceReconcile) : "");

        // 4A. Tunnel-backed rule (GOST or Realm)
        if (tunnelId > 0) {
          const isRealmTunnel = !!tunnel && isRealmTunnelMode(tunnel.mode);
          const isGostTunnel = !!tunnel && isGostTunnelMode(tunnel);
          const tunnelEntryIds = tunnelEntryHostIdsByTunnelId.get(tunnelId) || (tunnel ? [Number(tunnel.entryHostId || 0)] : []);
          const tunnelEntryTrafficExcluded = Number(tunnel?.entryGroupId || 0) > 0 && localHostTrafficExcluded;
          const tunnelReady = !!tunnel
            && !isReverseTunnel(tunnel)
            && runtimeBool(tunnel.isEnabled)
            && (isGostTunnel || isRealmTunnel)
            && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)
            && tunnelEntryIds.includes(logHostId)
            && !tunnelEntryTrafficExcluded;

          if (!isRuleEnabled || !tunnelReady) {
            if (isPendingDelete || runtimeBool(rule.isRunning)) {
              const removeForwardType = isRealmTunnel ? "realm" : "gost";
              const realmEffectiveProto = isRealmTunnel && !realmTunnelSupportsUdp(tunnel?.mode) ? "tcp" : protocol;
              const realmUseGuard = isRealmTunnel
                && (blockHttp || runtimeBool(tunnel?.blockHttp) || blockSocks || runtimeBool(tunnel?.blockSocks) || blockTls || runtimeBool(tunnel?.blockTls))
                && realmEffectiveProto !== "udp";
              const realmRemoveListenPort = realmUseGuard
                ? allocateGuardBackendPort(ruleId, new Set(reservedLocalPorts))
                : sourcePort;
              rawActions.push({
                op: "remove",
                ruleId,
                tunnelId,
                forwardType: removeForwardType,
                protocol,
                sourcePort,
                targetIp: resolvedTargetIp || rawTargetIp,
                targetPort,
                ...(isRealmTunnel
                  ? {
                      portForward: buildPortForwardSpec({
                        ruleId,
                        tool: "realm",
                        protocol: realmEffectiveProto,
                        listenPort: realmRemoveListenPort,
                        targetHost: resolvedTargetIp || rawTargetIp || "127.0.0.1",
                        targetPort: targetPort || 1,
                      }),
                    }
                  : {}),
              });
            }
            continue;
          }

          const rawTunnelExitsAll = tunnelExitEndpointsByTunnelId.get(tunnelId) || [];
          const rawTunnelExits = activeTunnelExitEndpoints(tunnel, rawTunnelExitsAll);
          const tunnelMultiExitEnabled = runtimeBool(tunnel?.loadBalanceEnabled)
            && exitGroupUsesMultipleExits(tunnel?.loadBalanceStrategy);
          const filterExcludedExits = Number(tunnel?.exitGroupId || 0) > 0 || tunnelMultiExitEnabled;
          const tunnelExits = filterExcludedExits
            ? rawTunnelExits.filter((ep) => !hostTrafficExcluded(hostById.get(ep.hostId)))
            : rawTunnelExits;

          if (isRealmTunnel) {
            const extraMappings = ruleExitMappingsByRuleId.get(ruleId) || [];
            const mappedPortByExitHost = new Map<number, number>();
            for (const m of extraMappings) {
              const hid = Number(m.exitHostId || 0);
              const port = Number(m.tunnelExitPort || 0);
              if (hid > 0 && port > 0) mappedPortByExitHost.set(hid, port);
            }
            const resolvedExitDials: Array<{ addr: string; port: number }> = [];
            for (const ep of tunnelExits) {
              const epHost = hostById.get(ep.hostId);
              const epAddr = selectTunnelDialAddress(
                ep.primary ? tunnel : { ...tunnel, connectHost: ep.connectHost },
                epHost,
              );
              const epPort = ep.primary
                ? Number(rule.tunnelExitPort || 0)
                : Number(mappedPortByExitHost.get(ep.hostId) || 0);
              if (!epAddr || epPort <= 0) continue;
              if (isHostnameAddress(epAddr)) {
                dnsWatches.set(`tunnel:${tunnelId}:${epAddr}`, { host: epAddr, scope: "tunnel", refId: tunnelId });
              }
              resolvedExitDials.push({ addr: epAddr, port: epPort });
            }
            if (resolvedExitDials.length === 0) continue;
            const primaryExitDial = resolvedExitDials[0];
            const extraExitRemotes = resolvedExitDials.slice(1).map((d) => endpointHostPort(d.addr, d.port));

            const secretSeed = tunnelSecretSeed(tunnel);
            const transportPlan = planRealmTunnelTransport(tunnel, secretSeed);
            const effectiveProto = realmTunnelSupportsUdp(tunnel.mode) ? protocol : "tcp";
            const proxyOpts = resolveRuleProxyProtocolOptions(rule, tunnel);
            const limits = pickEffectiveRateLimitMbps(rule, tunnel, group, owner);
            const ruleIface = normalizeNetworkInterface(rule.networkInterface || "") || hostIface;
            const ruleBlockHttp = blockHttp || runtimeBool(tunnel?.blockHttp);
            const ruleBlockSocks = blockSocks || runtimeBool(tunnel?.blockSocks);
            const ruleBlockTls = blockTls || runtimeBool(tunnel?.blockTls);
            const useGuard = (ruleBlockHttp || ruleBlockSocks || ruleBlockTls) && effectiveProto !== "udp";
            const guardBackendPort = useGuard ? allocateGuardBackendPort(ruleId, reservedLocalPorts) : 0;
            const realmGuardProxyPlan = planGuardAndBackendProxyProtocol({
              useGuard,
              hasLocalBackend: useGuard,
              receive: proxyOpts.proxyProtocolReceive,
              send: proxyOpts.proxyProtocolSend,
              version: proxyOpts.proxyProtocolVersion,
            });
            const realmPortSpec = buildPortForwardSpec({
              ruleId,
              tool: "realm",
              protocol: effectiveProto,
              listenPort: useGuard ? guardBackendPort : sourcePort,
              bindIp: useGuard ? "127.0.0.1" : "",
              targetHost: primaryExitDial.addr,
              targetPort: primaryExitDial.port,
              ...(extraExitRemotes.length > 0
                ? {
                    extraRemotes: extraExitRemotes,
                    balance: formatRealmBalance(tunnel.loadBalanceStrategy, resolvedExitDials.length),
                  }
                : {}),
              interfaceName: ruleIface,
              proxyProtocolReceive: realmGuardProxyPlan.backendReceive,
              proxyProtocolSend: realmGuardProxyPlan.backendSend,
              proxyProtocolVersion: realmGuardProxyPlan.version,
              rateLimitMbps: effectiveScalarRateLimitMbps(limits),
              remoteTransport: transportPlan.entryRemoteTransport,
            });

            rawActions.push({
              op: "apply",
              ruleId,
              tunnelId,
              forwardType: "realm",
              protocol: effectiveProto,
              sourcePort,
              targetIp: primaryExitDial.addr,
              targetPort: primaryExitDial.port,
              networkInterface: ruleIface || undefined,
              portForward: realmPortSpec,
              ...(runtimeBool(rule.isRunning) ? {} : { reportStatus: true }),
            });

            activeRulesForLimits.push(rule);
            runningRules.push({
              ruleId,
              tunnelId,
              sourcePort,
              targetIp: resolvedTargetIp || rawTargetIp,
              targetPort,
              protocol: effectiveProto,
              forwardType: useGuard ? "guard" : "realm",
            });

            if (useGuard) {
              guardRules.push(buildGuardRulePayload({
                ruleId,
                tunnelId,
                sourcePort,
                targetIp: "127.0.0.1",
                targetPort: guardBackendPort,
                backendPort: guardBackendPort,
                backendForwardType: "realm",
                protocol: effectiveProto,
                blockHttp: ruleBlockHttp,
                blockSocks: ruleBlockSocks,
                blockTls: ruleBlockTls,
                proxyProtocolReceive: realmGuardProxyPlan.guardReceive,
                proxyProtocolSend: realmGuardProxyPlan.guardSend,
                proxyProtocolVersion: realmGuardProxyPlan.version,
                limits,
              }));
            }

            const probe = buildTunnelRuleLatencyProbe({
              hostId: logHostId,
              rule,
              tunnel,
              targetIp: rawTargetIp || resolvedTargetIp,
              allowedExitHostIds: rawTunnelExits.map((ep) => ep.hostId),
              forwardGroupHealth: buildForwardGroupHealthSpec(rule, group),
            });
            if (probe && !emittedRuleLatencyProbeIds.has(ruleId)) {
              emittedRuleLatencyProbeIds.add(ruleId);
              ruleLatencyProbes.push(probe);
            }

            continue;
          }

          const mode = gostTunnelTransportType(tunnel.mode);
          const muxKeepalive = gostMuxKeepaliveMetadata(mode);
          const secretSeed = tunnelSecretSeed(tunnel);
          const protocolPlan = planGostTunnelRuleProtocol({
            protocol,
            tunnelId,
            ruleId,
            secretSeed,
            mode,
          });
          const chainExitNodes: any[] = [];
          for (const [epIdx, ep] of tunnelExits.entries()) {
            const epHost = hostById.get(ep.hostId);
            const epAddr = selectTunnelDialAddress(
              ep.primary ? tunnel : { ...tunnel, connectHost: ep.connectHost },
              epHost,
            );
            const epPort = Number(ep.listenPort || 0);
            if (!epAddr || epPort <= 0) continue;
            if (isHostnameAddress(epAddr)) {
              dnsWatches.set(`tunnel:${tunnelId}:${epAddr}`, { host: epAddr, scope: "tunnel", refId: tunnelId });
            }
            chainExitNodes.push({
              name: `exit-${ruleId}-${epIdx}`,
              addr: endpointHostPort(epAddr, epPort),
              connector: protocolPlan.chainConnector,
              dialer: {
                type: mode,
                ...(muxKeepalive ? { metadata: muxKeepalive } : {}),
              },
            });
          }
          if (chainExitNodes.length === 0) continue;

          const proxyOpts = resolveRuleProxyProtocolOptions(rule, tunnel);
          const ruleBlockHttp = blockHttp || runtimeBool(tunnel?.blockHttp);
          const ruleBlockSocks = blockSocks || runtimeBool(tunnel?.blockSocks);
          const ruleBlockTls = blockTls || runtimeBool(tunnel?.blockTls);
          const useGuard = (ruleBlockHttp || ruleBlockSocks || ruleBlockTls) && protocol !== "udp";
          const guardBackendPort = useGuard ? allocateGuardBackendPort(ruleId, reservedLocalPorts) : 0;
          const gostTunnelGuardProxyPlan = planGuardAndBackendProxyProtocol({
            useGuard,
            hasLocalBackend: useGuard,
            receive: proxyOpts.proxyProtocolReceive,
            send: proxyOpts.proxyProtocolSend,
            version: proxyOpts.proxyProtocolVersion,
          });
          const tunnelProxyPlan = gostTunnelProxyProtocolPlan({
            entryReceive: gostTunnelGuardProxyPlan.backendReceive,
            entrySend: gostTunnelGuardProxyPlan.backendSend,
            exitReceive: proxyOpts.proxyProtocolExitReceive,
            exitSend: proxyOpts.proxyProtocolExitSend,
            version: gostTunnelGuardProxyPlan.version,
          });

          const limits = pickEffectiveRateLimitMbps(rule, tunnel, group, owner);
          let limiterName: string | undefined;
          if (limits.inMbps > 0 || limits.outMbps > 0) {
            limiterName = `limiter-rule-${ruleId}`;
            gostLimiters.push({
              name: limiterName,
              limits: buildGostDirectionalLimiterLimits(limits),
            });
          }

          const chainName = `chain-tunnel-${ruleId}`;
          gostChains.push({
            name: chainName,
            hops: [{
              name: `hop-tunnel-${ruleId}`,
              ...(chainExitNodes.length > 1
                ? {
                    selector: gostExitSelector(tunnel.loadBalanceStrategy || "round_robin"),
                  }
                : {}),
              nodes: chainExitNodes,
            }],
          });

          const forwardTargets = targetEndpoints.length > 0
            ? targetEndpoints
            : [{ rawIp: rawTargetIp, resolvedIp: resolvedTargetIp || rawTargetIp, port: targetPort, addr: endpointHostPort(resolvedTargetIp || rawTargetIp, targetPort) }];
          const gostListenAddr = useGuard ? `127.0.0.1:${guardBackendPort}` : `:${sourcePort}`;
          const routeRetries = Math.max(chainExitNodes.length - 1, forwardTargets.length - 1);
          const fastFailover = shouldUseFastTunnelFailover(chainExitNodes.length) || forwardTargets.length > 1;
          for (const proto of tunnelForwardProtos(protocol)) {
            const handlerMetadata = gostTunnelHandlerMetadata(
              proto === "tcp" ? tunnelProxyPlan.entryHandler : undefined,
            );
            const serviceMetadata: Record<string, unknown> = {
              ...(proto === "tcp" && tunnelProxyPlan.entryListener ? tunnelProxyPlan.entryListener : {}),
              ...(fastFailover ? { dialTimeout: "3s" } : {}),
              enableStats: true,
              "observer.resetTraffic": false,
            };
            const svc: any = {
              name: `jf-${ruleId}-${proto}`,
              addr: gostListenAddr,
              handler: {
                type: proto,
                chain: chainName,
                ...(routeRetries > 0 ? { retries: routeRetries } : {}),
                metadata: handlerMetadata,
              },
              listener: buildGostRuleListener(proto),
              forwarder: {
                ...(forwardTargets.length > 1
                  ? {
                      selector: {
                        strategy: mapGostSelectorStrategy(rule.failoverStrategy || "fallback"),
                        maxFails: 1,
                        failTimeout: "15s",
                      },
                    }
                  : {}),
                nodes: forwardTargets.map((target, idx) => ({
                  name: idx === 0 ? `target-${ruleId}` : `target-${ruleId}-${idx}`,
                  addr: target.addr,
                  connector: { type: proto },
                  dialer: { type: proto },
                })),
              },
              metadata: serviceMetadata,
              ...(limiterName ? { limiter: limiterName } : {}),
            };
            gostServices.push(svc);
          }

          const ruleIface = normalizeNetworkInterface(rule.networkInterface || "") || hostIface;
          rawActions.push({
            op: "apply",
            ruleId,
            tunnelId,
            forwardType: "gost",
            protocol,
            sourcePort,
            targetIp: resolvedTargetIp || rawTargetIp,
            targetPort,
            networkInterface: ruleIface || undefined,
            portForward: buildPortForwardSpec({
              ruleId,
              tool: "gost",
              protocol,
              listenPort: useGuard ? guardBackendPort : sourcePort,
              bindIp: useGuard ? "127.0.0.1" : "",
              targetHost: resolvedTargetIp || rawTargetIp,
              targetPort,
              interfaceName: ruleIface,
              proxyProtocolReceive: gostTunnelGuardProxyPlan.backendReceive,
              proxyProtocolSend: gostTunnelGuardProxyPlan.backendSend,
              proxyProtocolVersion: gostTunnelGuardProxyPlan.version,
              rateLimitMbps: effectiveScalarRateLimitMbps(limits),
            }),
            ...(runtimeBool(rule.isRunning) ? {} : { reportStatus: true }),
          });

          activeRulesForLimits.push(rule);
          runningRules.push({
            ruleId,
            tunnelId,
            sourcePort,
            targetIp: resolvedTargetIp || rawTargetIp,
            targetPort,
            protocol,
            forwardType: useGuard ? "guard" : "gost",
          });

          if (useGuard) {
            guardRules.push(buildGuardRulePayload({
              ruleId,
              tunnelId,
              sourcePort,
              targetIp: "127.0.0.1",
              targetPort: guardBackendPort,
              backendPort: guardBackendPort,
              backendForwardType: "gost",
              protocol,
              blockHttp: ruleBlockHttp,
              blockSocks: ruleBlockSocks,
              blockTls: ruleBlockTls,
              proxyProtocolReceive: gostTunnelGuardProxyPlan.guardReceive,
              proxyProtocolSend: gostTunnelGuardProxyPlan.guardSend,
              proxyProtocolVersion: gostTunnelGuardProxyPlan.version,
              limits,
            }));
          }

          const probe = buildTunnelRuleLatencyProbe({
            hostId: logHostId,
            rule,
            tunnel,
            targetIp: rawTargetIp || resolvedTargetIp,
            allowedExitHostIds: rawTunnelExits.map((ep) => ep.hostId),
            forwardGroupHealth: buildForwardGroupHealthSpec(rule, group),
          });
          if (probe && !emittedRuleLatencyProbeIds.has(ruleId)) {
            emittedRuleLatencyProbeIds.add(ruleId);
            ruleLatencyProbes.push(probe);
          }

          continue;
        }

        // 4B. Port-forward rule (iptables / nftables / realm / socat / gost)
        const forwardType: ForwardType = (FORWARD_TYPES as readonly string[]).includes(String(rule.forwardType || ""))
          ? (rule.forwardType as ForwardType)
          : "gost";
        const protocolAllowed = isForwardProtocolEnabled(forwardProtocolSettings, forwardType);
        const ruleIface = normalizeNetworkInterface(rule.networkInterface || "") || hostIface;
        const limits = pickEffectiveRateLimitMbps(rule, null, group, owner);
        const proxyOpts = resolveRuleProxyProtocolOptions(rule, null);
        const forwardTargets = targetEndpoints.length > 0
          ? targetEndpoints
          : [{ rawIp: rawTargetIp, resolvedIp: resolvedTargetIp || rawTargetIp, port: targetPort, addr: endpointHostPort(resolvedTargetIp || rawTargetIp, targetPort) }];
        const extraRuleRemotes = forwardType === "realm" && forwardTargets.length > 1
          ? forwardTargets.slice(1).map((target) => target.addr)
          : [];
        const useDirectGuard = (blockHttp || blockSocks || blockTls) && protocol !== "udp";
        const isProcessBackend = forwardType === "gost" || forwardType === "realm" || forwardType === "socat";
        const groupRuleBlockedByTraffic = Number(rule.forwardGroupId || 0) > 0
          && !rule.isForwardGroupTemplate
          && localHostTrafficExcluded;
        const willApplyDirectRule = isRuleEnabled && protocolAllowed && !groupRuleBlockedByTraffic;
        const directGuardBackendPort = useDirectGuard && isProcessBackend && (willApplyDirectRule || isPendingDelete || runtimeBool(rule.isRunning))
          ? allocateGuardBackendPort(ruleId, willApplyDirectRule ? reservedLocalPorts : new Set(reservedLocalPorts))
          : 0;
        const directGuardProxyPlan = planGuardAndBackendProxyProtocol({
          useGuard: useDirectGuard,
          hasLocalBackend: (forwardType === "gost" || forwardType === "realm") && directGuardBackendPort > 0,
          receive: proxyOpts.proxyProtocolReceive,
          send: proxyOpts.proxyProtocolSend,
          version: proxyOpts.proxyProtocolVersion,
        });

        const portSpec = buildPortForwardSpec({
          ruleId,
          tool: forwardType,
          protocol,
          listenPort: directGuardBackendPort > 0 ? directGuardBackendPort : sourcePort,
          targetHost: resolvedTargetIp || rawTargetIp,
          targetPort,
          ...(extraRuleRemotes.length > 0
            ? {
                extraRemotes: extraRuleRemotes,
                balance: formatRealmBalance(rule.failoverStrategy, forwardTargets.length),
              }
            : {}),
          bindIp: directGuardBackendPort > 0 ? "127.0.0.1" : "",
          interfaceName: ruleIface,
          proxyProtocolReceive: directGuardProxyPlan.backendReceive,
          proxyProtocolSend: directGuardProxyPlan.backendSend,
          proxyProtocolVersion: directGuardProxyPlan.version,
          rateLimitMbps: effectiveScalarRateLimitMbps(limits),
          tcpFastOpen: runtimeBool(rule.tcpFastOpen),
          zeroCopy: runtimeBool(rule.zeroCopy),
        });

        if (!willApplyDirectRule) {
          if (isPendingDelete || runtimeBool(rule.isRunning)) {
            rawActions.push({
              op: "remove",
              ruleId,
              forwardType,
              protocol,
              sourcePort,
              targetIp: resolvedTargetIp || rawTargetIp,
              targetPort,
              networkInterface: ruleIface || undefined,
              portForward: portSpec,
            });
          }
          continue;
        }

        if (forwardType === "gost") {
          let limiterName: string | undefined;
          if (limits.inMbps > 0 || limits.outMbps > 0) {
            limiterName = `limiter-rule-${ruleId}`;
            gostLimiters.push({
              name: limiterName,
              limits: buildGostDirectionalLimiterLimits(limits),
            });
          }
          const directTargetRetries = forwardTargets.length > 1 ? forwardTargets.length - 1 : 0;
          const gostDirectAddr = directGuardBackendPort > 0 ? `127.0.0.1:${directGuardBackendPort}` : `:${sourcePort}`;
          for (const proto of forwardRuleProtocols(protocol, "both")) {
            const handlerMetadata = proto === "tcp" && directGuardProxyPlan.backendSend
              ? gostProxyProtocolMetadata(directGuardProxyPlan.version)
              : undefined;
            const serviceMetadata: Record<string, unknown> = {
              ...(proto === "tcp" && directGuardProxyPlan.backendReceive ? gostProxyProtocolMetadata(directGuardProxyPlan.version) : {}),
              ...(directTargetRetries > 0 ? { dialTimeout: "3s" } : {}),
              enableStats: true,
              "observer.resetTraffic": false,
            };
            gostServices.push({
              name: `jf-${ruleId}-${proto}`,
              addr: gostDirectAddr,
              handler: {
                type: proto,
                ...(directTargetRetries > 0 ? { retries: directTargetRetries } : {}),
                ...(handlerMetadata ? { metadata: handlerMetadata } : {}),
              },
              listener: buildGostRuleListener(proto),
              forwarder: {
                ...(forwardTargets.length > 1
                  ? {
                      selector: {
                        strategy: mapGostSelectorStrategy(rule.failoverStrategy || "fallback"),
                        maxFails: 1,
                        failTimeout: "15s",
                      },
                    }
                  : {}),
                nodes: forwardTargets.map((target, idx) => ({
                  name: idx === 0 ? `target-${ruleId}` : `target-${ruleId}-${idx}`,
                  addr: target.addr,
                  connector: { type: proto },
                  dialer: { type: proto },
                })),
              },
              metadata: serviceMetadata,
              ...(limiterName ? { limiter: limiterName } : {}),
            });
          }
        }

        const directGroupHealth = buildForwardGroupHealthSpec(rule, group);
        const directGuardOwnsPort = useDirectGuard && !isProcessBackend;
        rawActions.push({
          op: "apply",
          ruleId,
          forwardType: directGuardOwnsPort ? "guard" : forwardType,
          protocol,
          sourcePort,
          targetIp: resolvedTargetIp || rawTargetIp,
          targetPort,
          networkInterface: ruleIface || undefined,
          portForward: directGuardOwnsPort ? undefined : portSpec,
          ...(runtimeBool(rule.isRunning) ? {} : { reportStatus: true }),
        });

        activeRulesForLimits.push(rule);
        runningRules.push({
          ruleId,
          sourcePort,
          targetIp: resolvedTargetIp || rawTargetIp,
          targetPort,
          protocol,
          forwardType: useDirectGuard ? "guard" : forwardType,
          ...(directGroupHealth ? { forwardGroupHealth: directGroupHealth } : {}),
        });
        ruleLatencyProbes.push({
          ruleId,
          targetIp: resolvedTargetIp || rawTargetIp,
          targetPort,
          method: normalizeRuleLatencyProbeMethod(rule.latencyProbeMethod || "ping"),
          ...(directGroupHealth ? { forwardGroupHealth: directGroupHealth } : {}),
        });
        if (useDirectGuard) {
          guardRules.push(buildGuardRulePayload({
            ruleId,
            tunnelId: 0,
            sourcePort,
            targetIp: directGuardBackendPort > 0 ? "127.0.0.1" : (resolvedTargetIp || rawTargetIp),
            targetPort: directGuardBackendPort > 0 ? directGuardBackendPort : targetPort,
            backendPort: directGuardBackendPort,
            backendForwardType: directGuardBackendPort > 0 ? forwardType : "",
            protocol,
            blockHttp,
            blockSocks,
            blockTls,
            proxyProtocolReceive: directGuardProxyPlan.guardReceive,
            proxyProtocolSend: directGuardProxyPlan.guardSend,
            proxyProtocolVersion: directGuardProxyPlan.version,
            limits,
          }));
        }
      }

      // 5. Shared GOST & Realm exit relay listeners for tunnels where this host is any exit endpoint
      const realmExitEndpoints: RealmTunnelExitEndpoint[] = [];
      const emitTunnelLatencyProbes = (
        tunnel: any,
        tunnelExits: Array<{ hostId: number; listenPort: number; connectHost: string | null; primary: boolean; exitNodeId: number }>,
        topologyKey: string,
      ) => {
        const tunnelId = Number(tunnel.id);
        const multiExit = runtimeBool(tunnel.loadBalanceEnabled)
          && exitGroupUsesMultipleExits(tunnel.loadBalanceStrategy)
          && tunnelExits.length > 1;
        const targets = multiExit ? tunnelExits : tunnelExits.slice(0, 1);
        for (const [idx, ep] of targets.entries()) {
          const exitHost = hostById.get(ep.hostId);
          const exitAddr = selectTunnelDialAddress(
            ep.primary ? tunnel : { ...tunnel, connectHost: ep.connectHost },
            exitHost,
          );
          if (!exitAddr || ep.listenPort <= 0) continue;
          const probeMethod = normalizeLinkProbeMethod(tunnel.probeMethod || "ping");
          tunnelProbes.push({
            tunnelId,
            targetIp: exitAddr,
            targetPort: ep.listenPort,
            protocol: probeMethod,
            method: probeMethod,
            ...(multiExit
              ? {
                  seriesKey: ep.primary ? "primary" : `exit-${idx + 1}`,
                  seriesLabel: ep.primary ? "主出口" : String(exitHost?.name || `出口 ${idx + 1}`),
                }
              : {}),
            topologyKey,
          });
        }
      };

      const electTunnelRuleProbeExitHostId = (
        tunnel: any,
        activeExits: Array<{ hostId: number; primary: boolean }>,
      ): number => {
        const isAvailableExit = (hostId: number) => {
          const exitHost = hostById.get(hostId);
          if (!exitHost) return false;
          if (hostTrafficExcluded(exitHost)) return false;
          return runtimeBool(exitHost.isOnline) && db.isFreshHostHeartbeat(exitHost.lastHeartbeat);
        };
        const primaryExit = activeExits.find((ep) => ep.primary);
        if (primaryExit && isAvailableExit(primaryExit.hostId)) {
          return primaryExit.hostId;
        }
        const firstAvailable = activeExits.find((ep) => isAvailableExit(ep.hostId));
        if (firstAvailable) {
          return firstAvailable.hostId;
        }
        return Number(tunnel?.exitHostId || 0);
      };

      const emitExitHostRuleLatencyProbes = async (
        tunnel: any,
        activeExits: Array<{ hostId: number; primary: boolean }>,
        gatedExitRules: any[],
      ) => {
        if (electTunnelRuleProbeExitHostId(tunnel, activeExits) !== logHostId) return;
        const missingGroupIds = Array.from(new Set(
          gatedExitRules
            .map((exitRule) => Number(exitRule?.forwardGroupId || 0))
            .filter((gid) => gid > 0 && !groupsById.has(gid)),
        ));
        if (missingGroupIds.length > 0) {
          const fetched = await Promise.all(missingGroupIds.map((gid) => db.getForwardGroupById(gid).catch(() => null)));
          for (const g of fetched) {
            if (g) groupsById.set(Number((g as any).id), g);
          }
        }
        const allowedExitHostIds = activeExits.map((ep) => ep.hostId);
        for (const exitRule of gatedExitRules) {
          if (exitRule.isForwardGroupTemplate) continue;
          if (!runtimeBool(exitRule.isEnabled) || runtimeBool(exitRule.pendingDelete)) continue;
          const exitRuleId = Number(exitRule.id || 0);
          if (exitRuleId <= 0 || emittedRuleLatencyProbeIds.has(exitRuleId)) continue;
          const exitGroup = Number(exitRule.forwardGroupId || 0) > 0
            ? groupsById.get(Number(exitRule.forwardGroupId))
            : null;
          const probe = buildTunnelRuleLatencyProbe({
            hostId: logHostId,
            rule: exitRule,
            tunnel,
            allowedExitHostIds,
            forwardGroupHealth: buildForwardGroupHealthSpec(exitRule, exitGroup),
          });
          if (probe) {
            emittedRuleLatencyProbeIds.add(exitRuleId);
            ruleLatencyProbes.push(probe);
          }
        }
      };

      for (const tunnel of hostTunnels as any[]) {
        if (isReverseTunnel(tunnel)) continue;
        if (!runtimeBool(tunnel.isEnabled)) continue;
        if (!isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) continue;
        const tunnelId = Number(tunnel.id);
        const tunnelEntryIds = tunnelEntryHostIdsByTunnelId.get(tunnelId) || [Number(tunnel.entryHostId || 0)];
        const tunnelExits = activeTunnelExitEndpoints(tunnel, tunnelExitEndpointsByTunnelId.get(tunnelId) || []);
        const localExits = tunnelExits.filter((ep) => ep.hostId === logHostId);
        const isEntryHere = tunnelEntryIds.includes(logHostId);
        const electedRuleProbeExitHostId = electTunnelRuleProbeExitHostId(tunnel, tunnelExits);
        const topologyKey = tunnelProbeTopologyKey(
          tunnel,
          tunnelHopsByTunnelId.get(tunnelId) || [],
          rawExtraExitsByTunnelId.get(tunnelId) || [],
        );

        if (isGostTunnelMode(tunnel)) {
          const mode = gostTunnelTransportType(tunnel.mode);
          const muxKeepalive = gostMuxKeepaliveMetadata(mode);

          for (const localEp of localExits) {
            if (localEp.listenPort <= 0) continue;
            tunnelGostServices.push({
              name: `jf-tunnel-exit-${tunnelId}-${localEp.listenPort}`,
              addr: `:${localEp.listenPort}`,
              handler: planGostTunnelExitRelay({
                tunnelId,
                secretSeed: tunnelSecretSeed(tunnel),
                mode,
              }),
              listener: {
                type: mode,
                ...(muxKeepalive ? { metadata: muxKeepalive } : {}),
              },
            });
          }

          if (electedRuleProbeExitHostId === logHostId) {
            const exitTunnelRules = await db.getForwardRulesByTunnel(tunnelId);
            const gatedExitRules = await gateForwardRulesForRuntime(exitTunnelRules as any[]);
            await emitExitHostRuleLatencyProbes(tunnel, tunnelExits, gatedExitRules as any[]);
          }

          if (isEntryHere && tunnelExits.length > 0) {
            emitTunnelLatencyProbes(tunnel, tunnelExits, topologyKey);
          }
          continue;
        }

        if (isRealmTunnelMode(tunnel.mode)) {
          const transportPlan = planRealmTunnelTransport(tunnel, tunnelSecretSeed(tunnel));

          if (localExits.length > 0) {
            for (const localEp of localExits) {
              if (localEp.listenPort > 0) {
                realmExitEndpoints.push({
                  listenPort: localEp.listenPort,
                  remoteAddr: "127.0.0.1:9",
                  listenTransport: transportPlan.exitListenTransport,
                  useUdp: transportPlan.supportsUdp,
                });
              }
            }
            const exitTunnelRules = await db.getForwardRulesByTunnel(tunnelId);
            const gatedExitRules = await gateForwardRulesForRuntime(exitTunnelRules as any[]);
            await emitExitHostRuleLatencyProbes(tunnel, tunnelExits, gatedExitRules as any[]);
            const exitRuleIds = gatedExitRules.map((r: any) => Number(r.id)).filter((id: number) => id > 0);
            const exitRuleMappings = exitRuleIds.length > 0
              ? await db.getForwardRuleTunnelExitsByRuleIds(exitRuleIds)
              : [];
            const exitMappingByRuleHost = new Map<string, number>();
            for (const m of exitRuleMappings as any[]) {
              exitMappingByRuleHost.set(`${Number(m.ruleId)}:${Number(m.exitHostId)}`, Number(m.tunnelExitPort || 0));
            }
            for (const exitRule of gatedExitRules as any[]) {
              if (exitRule.isForwardGroupTemplate) continue;
              if (!runtimeBool(exitRule.isEnabled) || runtimeBool(exitRule.pendingDelete)) continue;
              const resolvedExitTargets = await resolveRuleTargetEndpoints(
                Number(exitRule.id),
                exitRule,
                forceReconcile,
                dnsWatches,
                true,
              );
              if (resolvedExitTargets.length === 0) continue;
              const primaryExitTarget = resolvedExitTargets[0];
              const extraExitTargets = resolvedExitTargets.slice(1).map((t) => t.addr);
              for (const localEp of localExits) {
                const exitRelayPort = localEp.primary
                  ? Number(exitRule.tunnelExitPort || 0)
                  : Number(exitMappingByRuleHost.get(`${Number(exitRule.id)}:${logHostId}`) || 0);
                if (exitRelayPort <= 0 || exitRelayPort === localEp.listenPort) continue;
                realmExitEndpoints.push({
                  listenPort: exitRelayPort,
                  remoteAddr: primaryExitTarget.addr,
                  ...(extraExitTargets.length > 0
                    ? {
                        extraRemotes: extraExitTargets,
                        balance: formatRealmBalance(exitRule.failoverStrategy, resolvedExitTargets.length),
                      }
                    : {}),
                  listenTransport: transportPlan.exitListenTransport,
                  useUdp: transportPlan.supportsUdp && normalizeForwardRuleProtocol(exitRule.protocol, "tcp") !== "tcp",
                });
              }
            }
          }

          if (isEntryHere && tunnelExits.length > 0) {
            emitTunnelLatencyProbes(tunnel, tunnelExits, topologyKey);
          }
        }
      }

      // 6. Emit structured GOST & Realm tunnel exit runtime sync via managedConfigs (zero shell commands!)
      const gostManagedConfigs: any[] = [
        {
          path: RUNTIME_CONFIG_PATH,
          contentBase64: Buffer.from(
            JSON.stringify(
              {
                services: gostServices,
                chains: gostChains,
                limiters: gostLimiters,
                api: gostRuntimeApiConfig(GOST_SERVICE_NAME),
              },
              null,
              2,
            ),
            "utf8",
          ).toString("base64"),
          format: "json",
          mode: 0o600,
          serviceName: GOST_SERVICE_NAME,
        },
        {
          path: TUNNEL_RUNTIME_CONFIG_PATH,
          contentBase64: Buffer.from(
            JSON.stringify(
              {
                services: tunnelGostServices,
                api: gostRuntimeApiConfig(TUNNEL_RUNTIME_SERVICE_NAME),
              },
              null,
              2,
            ),
            "utf8",
          ).toString("base64"),
          format: "json",
          mode: 0o600,
          serviceName: TUNNEL_RUNTIME_SERVICE_NAME,
        },
      ];

      const gostRuntimeSyncAction = {
        op: "apply",
        statusType: "runtime",
        ruleId: 0,
        forwardType: "gost-runtime-sync",
        reportStatus: true,
        managedConfigs: gostManagedConfigs,
        // Never echo `forceReconcile` into `forceRuntimeSync`: Agents send `forceReconcile: true`
        // after every completed action via wakeHeartbeat(), and `forceRuntimeSync: true` forces
        // desiredActionRecordConsistent() to return false, creating a 500-req/s infinite sync loop.
        // Agents already detect real config changes via action signature and real drift via runtimeActionReady().
        forceRuntimeSync: false,
      };

      const realmTunnelSyncAction = {
        op: "apply",
        statusType: "runtime",
        ruleId: 0,
        forwardType: "realm-tunnel-sync",
        reportStatus: true,
        managedConfigs: [
          {
            path: REALM_TUNNEL_EXIT_CONFIG_PATH,
            contentBase64: Buffer.from(renderRealmTunnelExitToml(realmExitEndpoints), "utf8").toString("base64"),
            format: "toml",
            mode: 0o600,
            serviceName: REALM_TUNNEL_EXIT_SERVICE_NAME,
          },
        ],
        forceRuntimeSync: false,
      };

      if (realmExitEndpoints.length === 0 && tunnelGostServices.length > 0) {
        rawActions.push(realmTunnelSyncAction, gostRuntimeSyncAction);
      } else {
        rawActions.push(gostRuntimeSyncAction, realmTunnelSyncAction);
      }

      // 7. Structured access / IP / connection limits (zero shell commands)
      const portLimits = portAccessLimitSpecs(activeRulesForLimits, (uid) => ({
        maxIPs: Number(ownerById.get(uid)?.maxIPs || 0),
        maxConnections: Number(ownerById.get(uid)?.maxConnections || 0),
      }));
      const portLimitAct = portAccessLimitAction(portLimits, true);
      if (portLimitAct) rawActions.push(portLimitAct);

      const ipLimits = ipAccessLimitSpecs(activeRulesForLimits, (uid) => ({ maxIPs: Number(ownerById.get(uid)?.maxIPs || 0) }));
      const ipLimitAct = ipAccessLimitAction(ipLimits, true);
      if (ipLimitAct) rawActions.push(ipLimitAct);

      const connLimits = connectionLimitSpecs(activeRulesForLimits, (uid) => ({ maxConnections: Number(ownerById.get(uid)?.maxConnections || 0) }));
      const connLimitAct = connectionLimitAction(connLimits, true);
      if (connLimitAct) rawActions.push(connLimitAct);

      // 8. Sanitize EVERY action to guarantee zero shell fields
      const responseIssuedAt = Date.now();
      const sanitizedActions = rawActions.map((action) => sanitizeStructuredAgentAction(action));
      const desiredStateHash = stableDesiredStateHash(sanitizedActions);
      const configRevision = nextHostConfigRevision(logHostId, desiredStateHash, {
        floorRevision: revisionFloor,
        reportedReceivedRevision,
        reportedReceivedHash,
        reportedAppliedHash,
      });
      const orderedActions = sanitizedActions.map((action) => ({
        ...action,
        issuedAt: responseIssuedAt,
        configRevision,
        configHash: desiredStateHash,
      }));

      // 9. Self-tests & interactive tasks
      const selfTests = await claimPendingSelfTestsForAgent({
        pendingTests: pendingTests as any[],
        markRunning: (testId) => db.markForwardTestRunning(testId),
        resolveRule: async (ruleId) => (
          gatedRules.find((r: any) => Number(r.id) === ruleId)
          || await db.getForwardRuleById(ruleId)
        ),
      });

      const lookingGlassTests = takeLookingGlassAgentTasks(logHostId);
      const iperf3Tasks = takeIperf3AgentTasks(logHostId);
      const linkSpeedTasks = takeLinkSpeedTasks(logHostId);

      const tcpingRequested = hasHostTcpingRequest(logHostId);
      if (tcpingRequested) clearHostTcpingRequest(logHostId);

      const hasInteractiveTasks = lookingGlassTests.length > 0
        || iperf3Tasks.length > 0
        || linkSpeedTasks.length > 0
        || selfTests.length > 0
        || tcpingRequested
        || hasQueuedLookingGlassAgentTasks(logHostId)
        || hasQueuedIperf3AgentTasks(logHostId)
        || hasQueuedLinkSpeedTasks(logHostId);

      const previousSentSignature = agentDesiredStateSendCache.get(logHostId)?.signature;
      const sendDesiredState = shouldSendDesiredState(logHostId, desiredStateHash, forceReconcile, responseIssuedAt);
      if (sendDesiredState && previousSentSignature !== desiredStateHash) {
        for (const action of orderedActions) {
          agentStatusOrderGuard.expect(
            agentStatusOrderingKey(logHostId, action),
            action.issuedAt,
            responseIssuedAt,
          );
        }
      }

      const desiredState = sendDesiredState
        ? {
            version: 1,
            issuedAt: responseIssuedAt,
            configRevision,
            configHash: desiredStateHash,
            actions: orderedActions,
          }
        : undefined;

      const forwardGroupProbes: any[] = [];
      for (const chain of (forwardGroupProbeTopology as any)?.chainGroups || []) {
        const chainTopologyKey = forwardGroupProbeTopologyKey(Number(chain.groupId), chain.probes || []);
        for (const probe of chain.probes || []) {
          if (Number(probe.fromHostId) !== logHostId) continue;
          forwardGroupProbes.push({
            groupId: Number(chain.groupId),
            memberId: 0,
            probeType: "chain",
            targetIp: String(probe.targetIp || ""),
            targetPort: Number(probe.targetPort || 0),
            method: normalizeLinkProbeMethod(probe.method || "ping"),
            hopIndex: Number(probe.hopIndex || 0),
            hopCount: Math.max(1, Number(probe.hopCount || 1)),
            probeKey: `group-chain:${Number(chain.groupId)}:${Number(probe.hopIndex || 0)}:${String(probe.targetIp || "")}:${Number(probe.targetPort || 0)}`,
            topologyKey: chainTopologyKey,
          });
        }
      }
      for (const probe of (forwardGroupProbeTopology as any)?.chinaHealthProbes || []) {
        forwardGroupProbes.push({
          groupId: Number(probe.groupId),
          memberId: Number(probe.memberId || 0),
          probeType: "china",
          targetIp: String(probe.targetIp || ""),
          targetPort: Number(probe.targetPort || 0),
          method: "tcp",
          hopIndex: 0,
          hopCount: 1,
          failoverSeconds: Number(probe.failoverSeconds || 60),
          recoverSeconds: Number(probe.recoverSeconds || 120),
          probeKey: `group-china:${Number(probe.groupId)}:${Number(probe.memberId || 0)}:${String(probe.targetIp || "")}:${Number(probe.targetPort || 0)}`,
        });
      }
      for (const probe of (forwardGroupProbeTopology as any)?.entryHealthProbes || []) {
        forwardGroupProbes.push({
          groupId: Number(probe.groupId),
          memberId: Number(probe.memberId || 0),
          probeType: "entry",
          targetIp: "",
          targetPort: 0,
          method: "self",
          hopIndex: 0,
          hopCount: 1,
          failoverSeconds: Number(probe.failoverSeconds || 60),
          recoverSeconds: Number(probe.recoverSeconds || 120),
          probeKey: `group-entry:${Number(probe.groupId)}:${Number(probe.memberId || 0)}`,
        });
      }

      const clientSignatures = normalizeAgentStateSignatures(req.body?.stateSignatures);
      const stateSections = buildAgentStateResponseSections(
        {
          runningRules,
          ruleLatencyProbes,
          tunnelProbes,
          forwardGroupProbes,
          guardRules,
          dnsWatch: Array.from(dnsWatches.values()),
        },
        clientSignatures,
      );

      const nextInterval = selectAgentHeartbeatInterval({
        requestLocalState: false,
        hasInteractiveTasks,
        metricsWatching,
      });

      const panelUrlUpdate = evaluateAgentHeartbeatPanelUrl({
        host,
        reportedPanelUrl: req.body?.panelUrl,
        configuredPanelUrl: allSettings.panelPublicUrl || "",
      });

      res.json({
        success: true,
        actions: [],
        desiredState,
        selfTests,
        ...stateSections.payload,
        stateSignatures: stateSections.signatures,
        lookingGlassTests,
        iperf3Tasks,
        linkSpeedTasks,
        agentUpgrade,
        forceTcping: tcpingRequested,
        nextInterval,
        requestLocalState: false,
        compactReports: true,
        presenceSupported: true,
        metricsOnly: metricsWatching && !hasInteractiveTasks && !desiredState,
        ...(metricsWatching ? { trafficReportInterval: 10 } : {}),
        ...(panelUrlUpdate ? { panelUrlUpdate } : {}),
      });
    } catch (error) {
      if (respondAgentDatabaseBusy(error, res)) return;
      console.error(`[Agent Heartbeat] Error host=${logHostId || "-"}:`, error);
      res.status(500).json({ error: "Internal server error" });
    } finally {
      releaseGate?.();
    }
  });
}
