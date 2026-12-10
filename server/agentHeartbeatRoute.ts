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
import { FORWARD_TYPES, forwardRuleProtocols, isForwardProtocolEnabled, normalizeForwardRuleProtocol, normalizeForwardProtocolSettings, type ForwardType } from "@shared/forwardTypes";
import { isTunnelProtocolEnabled } from "./forwardProtocolSettings";
import { buildPortForwardSpec, gostRuntimeApiConfig, sanitizeStructuredAgentAction } from "./agentActionCommands";
import { clearHostTcpingRequest, hasHostTcpingRequest, isHostMetricsWatching, resolveAgentUninstallTombstoneByToken } from "./agentEvents";
import { claimPendingSelfTestsForAgent, hasAgentVersionChanged, isAgentUpgradeTargetSatisfied, tunnelSecretSeed } from "./agentRouteUtils";
import {
  agentHeartbeatGate, agentStableHeartbeatPlanCache, buildBusyAgentHeartbeatResponse,
  buildPresenceAgentHeartbeatResponse, selectAgentHeartbeatInterval, selectAgentTrafficReportInterval, shouldPersistAgentPresence,
} from "./agentHeartbeatGate";
import { getAgentHostFromRequest, getAgentPresenceHostFromRequest, getResolvedAgentToken } from "./agentAuth";
import { normalizeAgentText, normalizeNetworkInterface } from "./agentInputValidation";
import { mergeAgentReportedAddress } from "./agentAddressState";
import { updateAgentToolInventory } from "./agentToolInventory";
import { recordAgentConnectionStats } from "./agentConnectionStats";
import { getHostExternallyOccupiedPorts, pruneHostOccupiedPorts, updateHostOccupiedPorts } from "./hostOccupiedPorts";
import { hostNetworkLive } from "./hostNetworkLive";
import { handleHostAddressChanged, refreshAgentsAffectedByHostAddress } from "./hostAddressRuntime";
import { clearTunnelRuntimeStatusForHost } from "./tunnelRuntimeStatus";
import { recordAuthenticatedAgentActivity } from "./agentActivity";
import { observePresenceCapableHostActivity, registerPresenceCapableHost } from "./agentFastLiveness";
import { runAgentRuntimeRecovery } from "./agentRuntimeRecovery";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";
import { gostMuxKeepaliveMetadata, gostTunnelHandlerMetadata, planGostTunnelExitRelay, planGostTunnelRuleProtocol } from "./gostTunnelProtocol";
import { gostProxyProtocolMetadata, gostTunnelProxyProtocolPlan, planGuardAndBackendProxyProtocol, resolveRuleProxyProtocolOptions } from "./gostProxyProtocol";
import { formatRealmBalance, isRealmTunnelMode, planRealmTunnelTransport, realmTunnelSupportsUdp, renderRealmTunnelExitToml, type RealmTunnelExitEndpoint } from "./realmTunnelProtocol";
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
import { normalizeLinkProbeMethod, normalizeRuleLatencyProbeMethod, ruleLatencyProbeMethodForRule } from "@shared/latencyProbe";
import { exitGroupUsesMultipleExits } from "@shared/exitStrategy";
import { hostTrafficExcluded } from "../shared/hostTrafficPolicy";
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
const GOST_UDP_LISTENER_METADATA = { keepalive: true, ttl: "30s", readBufferSize: "8192", readQueueSize: "64", backlog: "128" } as const;
const AGENT_STATE_SECTION_NAMES = ["runningRules", "ruleLatencyProbes", "tunnelProbes", "forwardGroupProbes", "guardRules", "dnsWatch"] as const;
type AgentStateSectionName = (typeof AGENT_STATE_SECTION_NAMES)[number];
type AgentStateSignatures = Partial<Record<AgentStateSectionName, string>>;

const agentDesiredStateSendCache = new Map<number, { signature: string; sentAt: number }>();
const agentConfigRevisionByHost = new Map<number, number>();
const agentDnsCache = new Map<string, { ip: string; resolvedAt: number }>();
const hostMetricsLastInsertAt = new Map<number, number>();

export function buildGostRuleListener(protocol: "tcp" | "udp") {
  return protocol === "udp" ? { type: protocol, metadata: { ...GOST_UDP_LISTENER_METADATA } } : { type: protocol };
}

export function normalizeAgentRuntimeBoolean(value: unknown): unknown {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  return value;
}

function runtimeBool(value: unknown, fallback = false): boolean {
  const n = normalizeAgentRuntimeBoolean(value);
  return typeof n === "boolean" ? n : fallback;
}

const DESIRED_ACTION_OMITTED_KEYS = new Set(["issuedAt", "configRevision", "configHash", "forceRuntimeSync", "reportStatus"]);

function canonicalJsonString(value: any, omitObjectKeys?: ReadonlySet<string>): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const s = canonicalJsonString(item);
      return s === undefined ? { key: "", serialized: "null" } : { key: s, serialized: s };
    }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return `[${items.map((i) => i.serialized).join(",")}]`;
  }
  if (typeof value.toJSON === "function") return JSON.stringify(value);
  const parts: string[] = [];
  for (const key of Object.keys(value).sort()) {
    if (omitObjectKeys?.has(key)) continue;
    const s = canonicalJsonString(value[key]);
    if (s !== undefined) parts.push(`${JSON.stringify(key)}:${s}`);
  }
  return `{${parts.join(",")}}`;
}

function sha256Short(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 24);
}

export function stableStateSignature(value: any): string {
  return sha256Short(canonicalJsonString(value) ?? "null");
}

export function stableDesiredStateHash(actions: any[]): string {
  const items = (actions || [])
    .map((item) => canonicalJsonString(item || {}, DESIRED_ACTION_OMITTED_KEYS) ?? "{}")
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Short(`[${items.join(",")}]`);
}

export function invalidateAgentDesiredStateCache(hostId: number, _options: { preserveLocalRuntimeState?: boolean } = {}) {
  const id = Number(hostId);
  if (!Number.isInteger(id) || id <= 0) return;
  agentDesiredStateSendCache.delete(id);
  agentStableHeartbeatPlanCache.invalidate(id);
  agentHeartbeatGate.clear(id);
  setBoundedMapValue(agentConfigRevisionByHost, id, (agentConfigRevisionByHost.get(id) || 0) + 1, AGENT_HOST_CACHE_MAX);
}

export function pruneAgentHeartbeatCaches(now = Date.now()) {
  pruneMapEntries(agentDesiredStateSendCache, (e) => now - e.sentAt > 60 * 60 * 1000);
  pruneMapEntries(agentDnsCache, (e) => now - e.resolvedAt > 10 * 60 * 1000);
  pruneMapEntries(hostMetricsLastInsertAt, (ts) => now - ts > 60 * 60 * 1000);
  pruneHostOccupiedPorts(now);
}

const agentHeartbeatCacheTimer = setInterval(() => pruneAgentHeartbeatCaches(), 10 * 60 * 1000);
agentHeartbeatCacheTimer.unref?.();

function normalizeAgentRevision(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

export type HostConfigRevisionContext = {
  floorRevision?: number; reportedReceivedRevision?: number; reportedReceivedHash?: string; reportedAppliedHash?: string;
};

export function nextHostConfigRevision(hostId: number, hash: string, context: HostConfigRevisionContext = {}): number {
  const current = agentConfigRevisionByHost.get(hostId) || 0;
  const reportedReceived = normalizeAgentRevision(context.reportedReceivedRevision);
  const floor = Math.max(current, normalizeAgentRevision(context.floorRevision), reportedReceived);
  const cached = agentDesiredStateSendCache.get(hostId);
  if (cached && cached.signature === hash && current > 0 && current >= floor) return current;

  const reportedReceivedHash = String(context.reportedReceivedHash || "").trim();
  const reportedAppliedHash = String(context.reportedAppliedHash || "").trim();
  if (floor > 0 && reportedReceived >= floor && reportedReceivedHash === hash && (!reportedAppliedHash || reportedAppliedHash === hash)) {
    setBoundedMapValue(agentConfigRevisionByHost, hostId, floor, AGENT_HOST_CACHE_MAX);
    return floor;
  }
  const next = Math.max(floor, 1) + 1;
  setBoundedMapValue(agentConfigRevisionByHost, hostId, next, AGENT_HOST_CACHE_MAX);
  return next;
}

function shouldSendDesiredState(hostId: number, hash: string, force: boolean, now: number): boolean {
  const cached = agentDesiredStateSendCache.get(hostId);
  if (force || !cached || cached.signature !== hash || now - cached.sentAt >= AGENT_DESIRED_STATE_RESEND_MS) {
    setBoundedMapValue(agentDesiredStateSendCache, hostId, { signature: hash, sentAt: now }, AGENT_HOST_CACHE_MAX);
    return true;
  }
  return false;
}

const cleanEndpointHost = (value: unknown) => String(value || "").trim().replace(/^\[(.*)\]$/, "$1");
const endpointHostPort = (host: unknown, port: unknown) => {
  const clean = cleanEndpointHost(host);
  const p = Math.max(0, Math.floor(Number(port) || 0));
  return isIP(clean) === 6 ? `[${clean}]:${p}` : `${clean}:${p}`;
};
const isGostTunnelMode = (tunnel: any) => !!tunnel && GOST_TUNNEL_MODES.has(String(tunnel.mode || "").trim().toLowerCase());
const isHostnameAddress = (value: string) => { const clean = cleanEndpointHost(value); return !!clean && isIP(clean) === 0; };

async function resolveTargetIpCached(ruleId: number, raw: string, force = false): Promise<string> {
  const clean = cleanEndpointHost(raw);
  if (!clean || isIP(clean) !== 0) return clean;
  const key = `${ruleId}:${clean}`;
  const now = Date.now();
  const cached = agentDnsCache.get(key);
  if (!force && cached && now - cached.resolvedAt < AGENT_DNS_CACHE_TTL_MS) return cached.ip;
  try {
    const [v4, v6] = await Promise.all([resolve4(clean).catch(() => [] as string[]), resolve6(clean).catch(() => [] as string[])]);
    const picked = selectResolvedTargetIp(clean, v4[0] || v6[0] || "", cached ? { raw: clean, ip: cached.ip } : undefined);
    if (picked) { setBoundedMapValue(agentDnsCache, key, { ip: picked, resolvedAt: now }, AGENT_HOST_CACHE_MAX); return picked; }
  } catch { /* Keep original hostname if DNS fails. */ }
  return cached?.ip || clean;
}

const normalizeRateLimitMbps = (value: unknown) => { const n = Number(value || 0); return Number.isFinite(n) && n > 0 ? Math.min(100_000, n) : 0; };
const mbpsToBytesPerSecond = (mbps: number) => Math.max(1024, Math.round(mbps * BYTES_PER_MEGABIT));

function buildAgentStateResponseSections(sections: Record<AgentStateSectionName, any[]>, rawClientSignatures: any) {
  const clientSignatures: AgentStateSignatures = {};
  if (rawClientSignatures && typeof rawClientSignatures === "object") {
    for (const name of AGENT_STATE_SECTION_NAMES) {
      const sig = typeof rawClientSignatures[name] === "string" ? rawClientSignatures[name].trim().slice(0, 64) : "";
      if (sig) clientSignatures[name] = sig;
    }
  }
  const signatures: Record<AgentStateSectionName, string> = {} as any;
  const payload: Partial<Record<AgentStateSectionName, any[]>> = {};
  for (const name of AGENT_STATE_SECTION_NAMES) {
    const sig = stableStateSignature(sections[name]);
    signatures[name] = sig;
    if (clientSignatures[name] !== sig) payload[name] = sections[name];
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

function mapGostSelectorStrategy(strategy: unknown): "fifo" | "round" | "rand" | "hash" {
  switch (String(strategy || "fallback").trim().toLowerCase()) {
    case "round_robin": case "round": return "round";
    case "random": case "rand": return "rand";
    case "ip_hash": case "hash": return "hash";
    default: return "fifo";
  }
}

function parseRuleExtraTargets(raw: unknown): Array<{ targetIp: string; targetPort: number }> {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item: any) => ({ targetIp: cleanEndpointHost(item?.targetIp), targetPort: Math.floor(Number(item?.targetPort || 0)) }))
      .filter((item) => item.targetIp && item.targetPort >= 1 && item.targetPort <= 65535);
  } catch { return []; }
}

async function resolveRuleTargetEndpoints(
  ruleId: number, rule: any, forceReconcile: boolean,
  dnsWatches: Map<string, { host: string; scope: string; refId?: number }>, watchDns: boolean,
): Promise<Array<{ rawIp: string; resolvedIp: string; port: number; addr: string }>> {
  const candidates: Array<{ targetIp: string; targetPort: number }> = [];
  const primaryIp = cleanEndpointHost(rule?.targetIp);
  const primaryPort = Math.floor(Number(rule?.targetPort || 0));
  if (primaryIp && primaryPort >= 1 && primaryPort <= 65535) candidates.push({ targetIp: primaryIp, targetPort: primaryPort });
  if (runtimeBool(rule?.failoverEnabled)) candidates.push(...parseRuleExtraTargets(rule?.failoverTargets));
  const seen = new Set<string>();
  const resolved: Array<{ rawIp: string; resolvedIp: string; port: number; addr: string }> = [];
  for (const item of candidates) {
    const key = `${item.targetIp}:${item.targetPort}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (watchDns && isHostnameAddress(item.targetIp)) dnsWatches.set(`rule:${ruleId}:${item.targetIp}`, { host: item.targetIp, scope: "rule", refId: ruleId });
    const ip = (await resolveTargetIpCached(ruleId, item.targetIp, forceReconcile)) || item.targetIp;
    resolved.push({ rawIp: item.targetIp, resolvedIp: ip, port: item.targetPort, addr: endpointHostPort(ip, item.targetPort) });
  }
  return resolved;
}

function pickEffectiveRateLimitMbps(rule: any, tunnel: any, group: any, user: any): { inMbps: number; outMbps: number } {
  const minPos = (vals: number[]) => { const pos = vals.filter((v) => v > 0); return pos.length > 0 ? Math.min(...pos) : 0; };
  const shared = [normalizeRateLimitMbps(tunnel?.rateLimitMbps), normalizeRateLimitMbps(group?.rateLimitMbps)];
  return {
    inMbps: minPos([normalizeRateLimitMbps(rule?.rateLimitIn) || normalizeRateLimitMbps(rule?.rateLimitMbps), ...shared, normalizeRateLimitMbps(user?.gostRateLimitIn)]),
    outMbps: minPos([normalizeRateLimitMbps(rule?.rateLimitOut) || normalizeRateLimitMbps(rule?.rateLimitMbps), ...shared, normalizeRateLimitMbps(user?.gostRateLimitOut)]),
  };
}

function effectiveScalarRateLimitMbps(limits: { inMbps: number; outMbps: number }): number {
  return Math.round(limits.inMbps > 0 && limits.outMbps > 0 ? Math.min(limits.inMbps, limits.outMbps) : Math.max(limits.inMbps, limits.outMbps));
}

function buildGostDirectionalLimiterLimits(limits: { inMbps: number; outMbps: number }): string[] {
  return [`$ ${limits.inMbps > 0 ? mbpsToBytesPerSecond(limits.inMbps) : 0}B ${limits.outMbps > 0 ? mbpsToBytesPerSecond(limits.outMbps) : 0}B`];
}

const GUARD_BACKEND_PORT_BASE = 40_000;
const GUARD_BACKEND_PORT_SPAN = 20_000;

export function allocateGuardBackendPort(ruleId: number, reservedPorts: Set<number>): number {
  const startOffset = ((Math.max(1, Math.floor(ruleId)) * 2_654_435_761) >>> 0) % GUARD_BACKEND_PORT_SPAN;
  for (let i = 0; i < GUARD_BACKEND_PORT_SPAN; i += 1) {
    const candidate = GUARD_BACKEND_PORT_BASE + ((startOffset + i) % GUARD_BACKEND_PORT_SPAN);
    if (!reservedPorts.has(candidate)) { reservedPorts.add(candidate); return candidate; }
  }
  return GUARD_BACKEND_PORT_BASE + startOffset;
}

function buildForwardGroupHealthSpec(rule: any, group: any) {
  if (!rule || !group || String(group.groupMode || "") !== "failover" || !runtimeBool(group.isEnabled) || runtimeBool(group.chinaHealthCheckEnabled)) return undefined;
  const groupId = Number(group.id || rule.forwardGroupId || 0);
  const memberId = Number(rule.forwardGroupMemberId || 0);
  if (groupId <= 0 || memberId <= 0) return undefined;
  return { groupId, memberId, failoverSeconds: Math.max(10, Math.floor(Number(group.failoverSeconds || 60))), recoverSeconds: Math.max(10, Math.floor(Number(group.recoverSeconds || 120))) };
}

function activeTunnelExitEndpoints<T extends { hostId: number; primary: boolean }>(tunnel: any, allExits: T[]): T[] {
  return runtimeBool(tunnel?.loadBalanceEnabled) && exitGroupUsesMultipleExits(tunnel?.loadBalanceStrategy) ? allExits : allExits.slice(0, 1);
}

function buildGuardRulePayload(input: {
  ruleId: number; tunnelId: number; sourcePort: number; targetIp: string; targetPort: number;
  backendPort: number; backendForwardType: string; protocol: string;
  blockHttp: boolean; blockSocks: boolean; blockTls: boolean;
  proxyProtocolReceive?: boolean; proxyProtocolSend?: boolean; proxyProtocolVersion?: number;
  limits: { inMbps: number; outMbps: number };
}) {
  const applyGuardRateLimit = input.backendForwardType !== "gost";
  const limitIn = applyGuardRateLimit && input.limits.inMbps > 0 ? mbpsToBytesPerSecond(input.limits.inMbps) : 0;
  const limitOut = applyGuardRateLimit && input.limits.outMbps > 0 ? mbpsToBytesPerSecond(input.limits.outMbps) : 0;
  return {
    ruleId: input.ruleId, tunnelId: input.tunnelId, listenPort: input.sourcePort, sourcePort: input.sourcePort, bindAddress: "",
    targetIp: input.targetIp, targetPort: input.targetPort, backendPort: input.backendPort, backendForwardType: input.backendForwardType,
    protocol: input.protocol,
    policy: { blockHttp: input.blockHttp, blockSocks: input.blockSocks, blockTls: input.blockTls },
    blockHttp: input.blockHttp, blockSocks: input.blockSocks, blockTls: input.blockTls,
    proxyProtocolReceive: !!input.proxyProtocolReceive, proxyProtocolSend: !!input.proxyProtocolSend,
    proxyProtocolVersion: Number(input.proxyProtocolVersion) === 1 ? 1 : 2,
    limitIn, limitOut, rateLimitScope: limitIn > 0 || limitOut > 0 ? `rule:${input.ruleId}` : "",
  };
}

function buildGostForwarderConfig(ruleId: number, proto: "tcp" | "udp", targets: Array<{ addr: string }>, failoverStrategy: unknown) {
  return {
    ...(targets.length > 1 ? { selector: { strategy: mapGostSelectorStrategy(failoverStrategy || "fallback"), maxFails: 1, failTimeout: "15s" } } : {}),
    nodes: targets.map((target, idx) => ({
      name: idx === 0 ? `target-${ruleId}` : `target-${ruleId}-${idx}`,
      addr: target.addr, connector: { type: proto }, dialer: { type: proto },
    })),
  };
}

function groupRowsByPositiveKey<T>(rows: T[], getKey: (row: T) => unknown, filter?: (row: T) => boolean) {
  const map = new Map<number, T[]>();
  for (const row of rows) {
    if (filter && !filter(row)) continue;
    const key = Number(getKey(row) || 0);
    if (key <= 0) continue;
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

function managedConfigEntry(path: string, content: string, format: "json" | "toml", serviceName: string) {
  return { path, contentBase64: Buffer.from(content, "utf8").toString("base64"), format, mode: 0o600, serviceName };
}

export function registerAgentHeartbeatRoute(agentRouter: Router) {
  agentRouter.post("/api/agent/presence", async (req: Request, res: Response) => {
    try {
      const host = await getAgentPresenceHostFromRequest(req);
      if (!host) {
        const tombstone = resolveAgentUninstallTombstoneByToken(getResolvedAgentToken(req));
        if (tombstone) {
          res.json({ success: true, presence: false, presenceSupported: false, agentUninstall: { requested: true, reason: tombstone.reason } });
          return;
        }
        res.status(401).json({ error: "Invalid token" });
        return;
      }
      const wasOnline = !!host.isOnline && db.isFreshHostHeartbeat((host as any).lastHeartbeat);
      recordAuthenticatedAgentActivity(host.id);
      registerPresenceCapableHost(host.id);
      hostNetworkLive.record(Number(host.id), req.body?.networkSample, normalizeAgentText(req.body?.agentBootId, 128));
      if (shouldPersistAgentPresence({ wasOnline, lastHeartbeat: (host as any).lastHeartbeat })) await db.touchHostHeartbeat(host.id);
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
            success: true, actions: [], selfTests: [], nextInterval: 300, requestLocalState: false,
            compactReports: true, presenceSupported: false, agentUninstall: { requested: true, reason: tombstone.reason },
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
      if (req.body?.occupiedPorts !== undefined) updateHostOccupiedPorts(logHostId, req.body.occupiedPorts);
      if (req.body?.linkSpeedSupported !== undefined) recordLinkSpeedCapability(logHostId, req.body.linkSpeedSupported);

      const compactMetrics = Array.isArray(req.body?.m) ? req.body.m : [];
      const metric = (key: string, idx: number) => req.body?.[key] ?? compactMetrics[idx];
      const [cpuUsage, memoryUsage, memoryUsed, memoryTotal, networkIn, networkOut, uptime] = [
        metric("cpuUsage", 0), metric("memoryUsage", 1), metric("memoryUsed", 2), metric("memoryTotal", 3),
        metric("networkIn", 7), metric("networkOut", 8), metric("uptime", 12),
      ];
      hostNetworkLive.record(logHostId, { networkIn, networkOut, uptime }, normalizeAgentText(req.body?.agentBootId, 128));

      const busyHeartbeat = runtimeBool(req.body?.busy);
      const forceReconcile = runtimeBool(req.body?.forceReconcile);
      const metricsWatching = isHostMetricsWatching(logHostId);

      if (busyHeartbeat) {
        await db.touchHostHeartbeat(logHostId);
        res.json(buildBusyAgentHeartbeatResponse({
          requestLocalState: false, metricsWatching,
          trafficReportInterval: selectAgentTrafficReportInterval({ metricsWatching, strictAccounting: false }),
        }));
        return;
      }

      releaseGate = agentHeartbeatGate.tryAcquire(logHostId, { force: forceReconcile });
      if (!releaseGate) {
        await db.touchHostHeartbeat(logHostId);
        if (!wasOnline) void resetAgentRuntimeStateForRecovery(logHostId, "agent-reconnected-heartbeat-coalesced").catch(() => undefined);
        res.json({ success: true, actions: [], selfTests: [], nextInterval: 5, requestLocalState: false, compactReports: true, presenceSupported: true, reconciliationCoalesced: true });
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
      const addressChanged = (["ip", "ipv4", "ipv6"] as const).some((k) => String((reportedAddress as any)[k] || "") !== String((host as any)[k] || ""));
      const hostPatch: Record<string, any> = {
        ...reportedAddress,
        ...(reportedOsInfo ? { osInfo: reportedOsInfo } : {}),
        ...(reportedCpuInfo ? { cpuInfo: reportedCpuInfo } : {}),
        ...(Number(memoryTotal) > 0 ? { memoryTotal: Number(memoryTotal) } : {}),
        ...(reportedAgentVersion ? { agentVersion: reportedAgentVersion } : {}),
        ...(reportedReceivedRevision > 0 && reportedReceivedRevision !== dbReceivedRevision ? { agentLastReceivedRevision: reportedReceivedRevision } : {}),
        ...(reportedAppliedRevision > 0 && reportedAppliedRevision !== dbAppliedRevision ? { agentLastAppliedRevision: reportedAppliedRevision } : {}),
        ...(reportedReceivedHash && reportedReceivedHash !== String((host as any).agentLastReceivedHash || "") ? { agentLastReceivedHash: reportedReceivedHash } : {}),
        ...(reportedAppliedHash && reportedAppliedHash !== String((host as any).agentLastAppliedHash || "") ? { agentLastAppliedHash: reportedAppliedHash } : {}),
        ...(addressChanged ? { geoCountryCode: null, geoCountryName: null, geoRegion: null, geoEmoji: null, geoLatitudeMicro: null, geoLongitudeMicro: null, geoUpdatedAt: null } : {}),
      };
      await db.updateHostHeartbeat(logHostId, hostPatch as any);
      if (addressChanged) await handleHostAddressChanged(logHostId, { ...host, ...reportedAddress }, host, "agent-heartbeat-address-changed");
      if (!wasOnline) await resetAgentRuntimeStateForRecovery(logHostId, "agent-reconnected");
      if (hasAgentVersionChanged((host as any).agentVersion, reportedAgentVersion) && reportedAgentVersion) invalidateAgentDesiredStateCache(logHostId);

      const now = Date.now();
      if (now - (hostMetricsLastInsertAt.get(logHostId) || 0) >= (metricsWatching ? 5_000 : 30_000) && (cpuUsage !== undefined || memoryUsage !== undefined || networkIn !== undefined)) {
        setBoundedMapValue(hostMetricsLastInsertAt, logHostId, now, AGENT_HOST_CACHE_MAX);
        await db.insertHostMetric({
          hostId: logHostId,
          cpuUsage: cpuUsage != null ? Number(cpuUsage) : null, memoryUsage: memoryUsage != null ? Number(memoryUsage) : null,
          memoryUsed: memoryUsed != null ? Number(memoryUsed) : null,
          networkIn: networkIn != null ? Math.max(0, Number(networkIn) || 0) : null,
          networkOut: networkOut != null ? Math.max(0, Number(networkOut) || 0) : null,
          uptime: uptime != null ? Math.max(0, Math.floor(Number(uptime) || 0)) : null,
        } as any).catch((err) => console.warn(`[AgentMetrics] insert failed host=${logHostId}:`, err instanceof Error ? err.message : String(err)));
      }

      // 2. Agent upgrade check
      const effectiveAgentVersion = reportedAgentVersion || String((host as any).agentVersion || "");
      let agentUpgrade: { targetVersion: string; releaseVersion: string | null } | null = null;
      if ((host as any).agentUpgradeRequested) {
        const defaultTargetVersion = isReleaseSemver(AGENT_VERSION) ? AGENT_VERSION : "";
        const targetVersion = String((host as any).agentUpgradeTargetVersion || defaultTargetVersion);
        if (!targetVersion || (effectiveAgentVersion && isAgentUpgradeTargetSatisfied(effectiveAgentVersion, targetVersion, defaultTargetVersion || undefined))) {
          await db.clearHostAgentUpgradeRequest(logHostId);
        } else {
          agentUpgrade = { targetVersion, releaseVersion: (host as any).agentUpgradeReleaseVersion || null };
        }
      }

      // 3. Load forwarding state for this host
      const [hostRulesRaw, hostTunnels, allSettings, pendingTests, forwardGroupProbeTopology] = await Promise.all([
        db.getForwardRulesForAgent(logHostId), db.getTunnelsByHost(logHostId), db.getAllSettings(),
        db.getPendingForwardTestsByHost(logHostId),
        db.getForwardGroupProbeTopologyForHost(logHostId).catch(() => ({ chainGroups: [], chinaHealthProbes: [], entryHealthProbes: [] })),
      ]);
      const forwardProtocolSettings = normalizeForwardProtocolSettings(allSettings);
      const tunnelById = new Map<number, any>((hostTunnels as any[]).map((t) => [Number(t.id), t]));
      const hostTunnelIds = (hostTunnels as any[]).map((t) => Number(t.id)).filter((id) => id > 0);
      const entryGroupIds = Array.from(new Set((hostTunnels as any[]).map((t) => Number(t.entryGroupId || 0)).filter((id) => id > 0)));
      const [tunnelExtraExitRows, tunnelHopRows, entryGroupRows] = await Promise.all([
        hostTunnelIds.length > 0 ? db.getTunnelExitNodesByTunnelIds(hostTunnelIds) : Promise.resolve([] as any[]),
        hostTunnelIds.length > 0 ? db.getTunnelHopsByTunnelIds(hostTunnelIds) : Promise.resolve([] as any[]),
        entryGroupIds.length > 0 ? db.getForwardGroups(undefined, { includeRuntime: false, ids: entryGroupIds }) as Promise<any[]> : Promise.resolve([] as any[]),
      ]);

      const entryGroupById = new Map<number, any>((entryGroupRows as any[]).map((g) => [Number(g.id), g]));
      const rawExtraExitsByTunnelId = groupRowsByPositiveKey(tunnelExtraExitRows as any[], (n) => n.tunnelId);
      const extraExitsByTunnelId = groupRowsByPositiveKey(tunnelExtraExitRows as any[], (n) => n.tunnelId, (n) => runtimeBool(n?.isEnabled, true));
      const tunnelHopsByTunnelId = groupRowsByPositiveKey(tunnelHopRows as any[], (h) => h.tunnelId);

      const tunnelEntryHostIdsByTunnelId = new Map<number, number[]>();
      const tunnelExitEndpointsByTunnelId = new Map<number, Array<{ hostId: number; listenPort: number; connectHost: string | null; primary: boolean; exitNodeId: number }>>();
      const peerHostIds = new Set<number>();

      for (const tunnel of hostTunnels as any[]) {
        const tid = Number(tunnel.id);
        const primaryEntry = Number(tunnel.entryHostId || 0);
        const entryGroup = entryGroupById.get(Number(tunnel.entryGroupId || 0));
        const groupEntryIds = entryGroup && runtimeBool(entryGroup.isEnabled) && String(entryGroup.groupMode || "") === "entry" && Array.isArray(entryGroup.members)
          ? entryGroup.members.filter((m: any) => m?.memberType === "host" && runtimeBool(m?.isEnabled, true) && Number(m?.hostId || 0) > 0).map((m: any) => Number(m.hostId))
          : [];
        const entryIds = Array.from(new Set([...groupEntryIds, ...(primaryEntry > 0 ? [primaryEntry] : [])]));
        tunnelEntryHostIdsByTunnelId.set(tid, entryIds);
        entryIds.forEach((hid) => peerHostIds.add(hid));

        const exits: Array<{ hostId: number; listenPort: number; connectHost: string | null; primary: boolean; exitNodeId: number }> = [];
        if (Number(tunnel.exitHostId || 0) > 0) {
          exits.push({ hostId: Number(tunnel.exitHostId), listenPort: Number(tunnel.listenPort || 0), connectHost: tunnel.connectHost ?? null, primary: true, exitNodeId: 0 });
          peerHostIds.add(Number(tunnel.exitHostId));
        }
        for (const node of extraExitsByTunnelId.get(tid) || []) {
          const hid = Number(node.hostId || 0);
          if (hid <= 0) continue;
          exits.push({ hostId: hid, listenPort: Number(node.listenPort || 0), connectHost: node.connectHost ?? null, primary: false, exitNodeId: Number(node.id || 0) });
          peerHostIds.add(hid);
        }
        tunnelExitEndpointsByTunnelId.set(tid, exits);
      }

      const hostById = new Map<number, any>((peerHostIds.size > 0 ? await db.getHostsByIds(Array.from(peerHostIds)) as any[] : []).map((h) => [Number(h.id), h]));
      hostById.set(logHostId, { ...host, ...hostPatch });

      const groupIds = Array.from(new Set((hostRulesRaw as any[]).map((r) => Number(r.forwardGroupId || 0)).filter((id) => id > 0)));
      const groupsById = new Map<number, any>();
      const loadMissingGroups = async (ids: number[]) => {
        const missing = ids.filter((gid) => gid > 0 && !groupsById.has(gid));
        if (!missing.length) return;
        for (const g of await Promise.all(missing.map((gid) => db.getForwardGroupById(gid).catch(() => null)))) {
          if (g) groupsById.set(Number((g as any).id), g);
        }
      };
      await loadMissingGroups(groupIds);

      const gatedRules = await gateForwardRulesForRuntime(hostRulesRaw as any[]);
      const realmRuleIds = gatedRules.filter((r: any) => Number(r.tunnelId || 0) > 0 && isRealmTunnelMode(tunnelById.get(Number(r.tunnelId))?.mode)).map((r: any) => Number(r.id));
      const ruleExitMappingsByRuleId = groupRowsByPositiveKey(
        realmRuleIds.length > 0 ? await db.getForwardRuleTunnelExitsByRuleIds(realmRuleIds) as any[] : [],
        (m) => m.ruleId,
      );

      const ownerIds = Array.from(new Set(gatedRules.map((r) => Number(r.userId || 0)).filter((id) => id > 0)));
      const ownerById = new Map<number, any>();
      await Promise.all(ownerIds.map(async (uid) => { const u = await db.getUserById(uid).catch(() => null); if (u) ownerById.set(uid, u); }));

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
      const [blockHttp, blockSocks, blockTls] = [runtimeBool((host as any).blockHttp), runtimeBool((host as any).blockSocks), runtimeBool((host as any).blockTls)];
      const localHostTrafficExcluded = hostTrafficExcluded(hostById.get(logHostId));
      const emittedRuleLatencyProbeIds = new Set<number>();
      const reservedLocalPorts = new Set<number>(getHostExternallyOccupiedPorts(logHostId, "both"));
      for (const rule of gatedRules as any[]) { const sp = Number(rule?.sourcePort || 0); if (sp > 0) reservedLocalPorts.add(sp); }
      for (const tunnel of hostTunnels as any[]) {
        if (isReverseTunnel(tunnel)) continue;
        for (const ep of tunnelExitEndpointsByTunnelId.get(Number(tunnel.id)) || []) if (ep.hostId === logHostId && ep.listenPort > 0) reservedLocalPorts.add(ep.listenPort);
      }

      const addGostLimiter = (ruleId: number, limits: { inMbps: number; outMbps: number }) => {
        if (limits.inMbps <= 0 && limits.outMbps <= 0) return undefined;
        const name = `limiter-rule-${ruleId}`;
        gostLimiters.push({ name, limits: buildGostDirectionalLimiterLimits(limits) });
        return name;
      };
      const emitTunnelRuleProbe = (rule: any, tunnel: any, group: any, allowedExitHostIds: number[], targetIp?: string) => {
        const rid = Number(rule.id || 0);
        if (rid <= 0 || emittedRuleLatencyProbeIds.has(rid)) return;
        const probe = buildTunnelRuleLatencyProbe({ hostId: logHostId, rule, tunnel, ...(targetIp !== undefined ? { targetIp } : {}), allowedExitHostIds, forwardGroupHealth: buildForwardGroupHealthSpec(rule, group) });
        if (probe) { emittedRuleLatencyProbeIds.add(rid); ruleLatencyProbes.push(probe); }
      };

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

        const targetEndpoints = await resolveRuleTargetEndpoints(ruleId, rule, forceReconcile, dnsWatches, isRuleEnabled);
        const rawTargetIp = cleanEndpointHost(rule.targetIp);
        const resolvedTargetIp = targetEndpoints[0]?.resolvedIp || (rawTargetIp ? await resolveTargetIpCached(ruleId, rawTargetIp, forceReconcile) : "");
        const effectiveTargetIp = resolvedTargetIp || rawTargetIp;
        const forwardTargets = targetEndpoints.length > 0
          ? targetEndpoints
          : [{ rawIp: rawTargetIp, resolvedIp: effectiveTargetIp, port: targetPort, addr: endpointHostPort(effectiveTargetIp, targetPort) }];

        // 4A. Tunnel-backed rule (GOST or Realm)
        if (tunnelId > 0) {
          const isRealmTunnel = !!tunnel && isRealmTunnelMode(tunnel.mode);
          const isGostTunnel = !!tunnel && isGostTunnelMode(tunnel);
          const tunnelEntryIds = tunnelEntryHostIdsByTunnelId.get(tunnelId) || (tunnel ? [Number(tunnel.entryHostId || 0)] : []);
          const tunnelReady = !!tunnel && !isReverseTunnel(tunnel) && runtimeBool(tunnel.isEnabled) && (isGostTunnel || isRealmTunnel)
            && isTunnelProtocolEnabled(forwardProtocolSettings, tunnel) && tunnelEntryIds.includes(logHostId)
            && !(Number(tunnel?.entryGroupId || 0) > 0 && localHostTrafficExcluded);

          if (!isRuleEnabled || !tunnelReady) {
            if (isPendingDelete || runtimeBool(rule.isRunning)) {
              const realmEffectiveProto = isRealmTunnel && !realmTunnelSupportsUdp(tunnel?.mode) ? "tcp" : protocol;
              const realmUseGuard = isRealmTunnel && (blockHttp || runtimeBool(tunnel?.blockHttp) || blockSocks || runtimeBool(tunnel?.blockSocks) || blockTls || runtimeBool(tunnel?.blockTls)) && realmEffectiveProto !== "udp";
              rawActions.push({
                op: "remove", ruleId, tunnelId, forwardType: isRealmTunnel ? "realm" : "gost", protocol, sourcePort,
                targetIp: effectiveTargetIp, targetPort,
                ...(isRealmTunnel ? {
                  portForward: buildPortForwardSpec({
                    ruleId, tool: "realm", protocol: realmEffectiveProto,
                    listenPort: realmUseGuard ? allocateGuardBackendPort(ruleId, new Set(reservedLocalPorts)) : sourcePort,
                    targetHost: effectiveTargetIp || "127.0.0.1", targetPort: targetPort || 1,
                  }),
                } : {}),
              });
            }
            continue;
          }

          const rawTunnelExits = activeTunnelExitEndpoints(tunnel, tunnelExitEndpointsByTunnelId.get(tunnelId) || []);
          const filterExcludedExits = Number(tunnel?.exitGroupId || 0) > 0 || (runtimeBool(tunnel?.loadBalanceEnabled) && exitGroupUsesMultipleExits(tunnel?.loadBalanceStrategy));
          const tunnelExits = filterExcludedExits ? rawTunnelExits.filter((ep) => !hostTrafficExcluded(hostById.get(ep.hostId))) : rawTunnelExits;

          const proxyOpts = resolveRuleProxyProtocolOptions(rule, tunnel);
          const limits = pickEffectiveRateLimitMbps(rule, tunnel, group, owner);
          const ruleIface = normalizeNetworkInterface(rule.networkInterface || "") || hostIface;
          const ruleBlockHttp = blockHttp || runtimeBool(tunnel?.blockHttp);
          const ruleBlockSocks = blockSocks || runtimeBool(tunnel?.blockSocks);
          const ruleBlockTls = blockTls || runtimeBool(tunnel?.blockTls);

          if (isRealmTunnel) {
            const mappedPortByExitHost = new Map<number, number>();
            for (const m of ruleExitMappingsByRuleId.get(ruleId) || []) {
              const hid = Number(m.exitHostId || 0);
              const port = Number(m.tunnelExitPort || 0);
              if (hid > 0 && port > 0) mappedPortByExitHost.set(hid, port);
            }
            const resolvedExitDials: Array<{ addr: string; port: number }> = [];
            for (const ep of tunnelExits) {
              const epAddr = selectTunnelDialAddress(ep.primary ? tunnel : { ...tunnel, connectHost: ep.connectHost }, hostById.get(ep.hostId));
              const epPort = ep.primary ? Number(rule.tunnelExitPort || 0) : Number(mappedPortByExitHost.get(ep.hostId) || 0);
              if (!epAddr || epPort <= 0) continue;
              if (isHostnameAddress(epAddr)) dnsWatches.set(`tunnel:${tunnelId}:${epAddr}`, { host: epAddr, scope: "tunnel", refId: tunnelId });
              resolvedExitDials.push({ addr: epAddr, port: epPort });
            }
            if (!resolvedExitDials.length) continue;
            const primaryExitDial = resolvedExitDials[0];
            const extraExitRemotes = resolvedExitDials.slice(1).map((d) => endpointHostPort(d.addr, d.port));
            const transportPlan = planRealmTunnelTransport(tunnel, tunnelSecretSeed(tunnel));
            const effectiveProto = realmTunnelSupportsUdp(tunnel.mode) ? protocol : "tcp";
            const useGuard = (ruleBlockHttp || ruleBlockSocks || ruleBlockTls) && effectiveProto !== "udp";
            const guardBackendPort = useGuard ? allocateGuardBackendPort(ruleId, reservedLocalPorts) : 0;
            const guardProxyPlan = planGuardAndBackendProxyProtocol({ useGuard, hasLocalBackend: useGuard, receive: proxyOpts.proxyProtocolReceive, send: proxyOpts.proxyProtocolSend, version: proxyOpts.proxyProtocolVersion });

            rawActions.push({
              op: "apply", ruleId, tunnelId, forwardType: "realm", protocol: effectiveProto, sourcePort,
              targetIp: primaryExitDial.addr, targetPort: primaryExitDial.port, networkInterface: ruleIface || undefined,
              portForward: buildPortForwardSpec({
                ruleId, tool: "realm", protocol: effectiveProto, listenPort: useGuard ? guardBackendPort : sourcePort, bindIp: useGuard ? "127.0.0.1" : "",
                targetHost: primaryExitDial.addr, targetPort: primaryExitDial.port,
                ...(extraExitRemotes.length > 0 ? { extraRemotes: extraExitRemotes, balance: formatRealmBalance(tunnel.loadBalanceStrategy, resolvedExitDials.length) } : {}),
                interfaceName: ruleIface, proxyProtocolReceive: guardProxyPlan.backendReceive, proxyProtocolSend: guardProxyPlan.backendSend,
                proxyProtocolVersion: guardProxyPlan.version, rateLimitMbps: effectiveScalarRateLimitMbps(limits), remoteTransport: transportPlan.entryRemoteTransport,
              }),
              ...(runtimeBool(rule.isRunning) ? {} : { reportStatus: true }),
            });
            activeRulesForLimits.push(rule);
            runningRules.push({ ruleId, tunnelId, sourcePort, targetIp: effectiveTargetIp, targetPort, protocol: effectiveProto, forwardType: useGuard ? "guard" : "realm" });
            if (useGuard) {
              guardRules.push(buildGuardRulePayload({
                ruleId, tunnelId, sourcePort, targetIp: "127.0.0.1", targetPort: guardBackendPort, backendPort: guardBackendPort,
                backendForwardType: "realm", protocol: effectiveProto, blockHttp: ruleBlockHttp, blockSocks: ruleBlockSocks, blockTls: ruleBlockTls,
                proxyProtocolReceive: guardProxyPlan.guardReceive, proxyProtocolSend: guardProxyPlan.guardSend, proxyProtocolVersion: guardProxyPlan.version, limits,
              }));
            }
            emitTunnelRuleProbe(rule, tunnel, group, rawTunnelExits.map((ep) => ep.hostId), rawTargetIp || resolvedTargetIp);
            continue;
          }

          const mode = gostTunnelTransportType(tunnel.mode);
          const muxKeepalive = gostMuxKeepaliveMetadata(mode);
          const protocolPlan = planGostTunnelRuleProtocol({ protocol, tunnelId, ruleId, secretSeed: tunnelSecretSeed(tunnel), mode });
          const chainExitNodes: any[] = [];
          for (const [epIdx, ep] of tunnelExits.entries()) {
            const epAddr = selectTunnelDialAddress(ep.primary ? tunnel : { ...tunnel, connectHost: ep.connectHost }, hostById.get(ep.hostId));
            const epPort = Number(ep.listenPort || 0);
            if (!epAddr || epPort <= 0) continue;
            if (isHostnameAddress(epAddr)) dnsWatches.set(`tunnel:${tunnelId}:${epAddr}`, { host: epAddr, scope: "tunnel", refId: tunnelId });
            chainExitNodes.push({ name: `exit-${ruleId}-${epIdx}`, addr: endpointHostPort(epAddr, epPort), connector: protocolPlan.chainConnector, dialer: { type: mode, ...(muxKeepalive ? { metadata: muxKeepalive } : {}) } });
          }
          if (!chainExitNodes.length) continue;

          const useGuard = (ruleBlockHttp || ruleBlockSocks || ruleBlockTls) && protocol !== "udp";
          const guardBackendPort = useGuard ? allocateGuardBackendPort(ruleId, reservedLocalPorts) : 0;
          const guardProxyPlan = planGuardAndBackendProxyProtocol({ useGuard, hasLocalBackend: useGuard, receive: proxyOpts.proxyProtocolReceive, send: proxyOpts.proxyProtocolSend, version: proxyOpts.proxyProtocolVersion });
          const tunnelProxyPlan = gostTunnelProxyProtocolPlan({
            entryReceive: guardProxyPlan.backendReceive, entrySend: guardProxyPlan.backendSend,
            exitReceive: proxyOpts.proxyProtocolExitReceive, exitSend: proxyOpts.proxyProtocolExitSend, version: guardProxyPlan.version,
          });
          const limiterName = addGostLimiter(ruleId, limits);
          const chainName = `chain-tunnel-${ruleId}`;
          gostChains.push({
            name: chainName,
            hops: [{ name: `hop-tunnel-${ruleId}`, ...(chainExitNodes.length > 1 ? { selector: gostExitSelector(tunnel.loadBalanceStrategy || "round_robin") } : {}), nodes: chainExitNodes }],
          });

          const gostListenAddr = useGuard ? `127.0.0.1:${guardBackendPort}` : `:${sourcePort}`;
          const routeRetries = Math.max(chainExitNodes.length - 1, forwardTargets.length - 1);
          const fastFailover = shouldUseFastTunnelFailover(chainExitNodes.length) || forwardTargets.length > 1;
          for (const proto of forwardRuleProtocols(protocol, "both")) {
            gostServices.push({
              name: `jf-${ruleId}-${proto}`, addr: gostListenAddr,
              handler: { type: proto, chain: chainName, ...(routeRetries > 0 ? { retries: routeRetries } : {}), metadata: gostTunnelHandlerMetadata(proto === "tcp" ? tunnelProxyPlan.entryHandler : undefined) },
              listener: buildGostRuleListener(proto),
              forwarder: buildGostForwarderConfig(ruleId, proto, forwardTargets, rule.failoverStrategy),
              metadata: { ...(proto === "tcp" && tunnelProxyPlan.entryListener ? tunnelProxyPlan.entryListener : {}), ...(fastFailover ? { dialTimeout: "3s" } : {}), enableStats: true, "observer.resetTraffic": false },
              ...(limiterName ? { limiter: limiterName } : {}),
            });
          }

          rawActions.push({
            op: "apply", ruleId, tunnelId, forwardType: "gost", protocol, sourcePort,
            targetIp: effectiveTargetIp, targetPort, networkInterface: ruleIface || undefined,
            portForward: buildPortForwardSpec({
              ruleId, tool: "gost", protocol, listenPort: useGuard ? guardBackendPort : sourcePort, bindIp: useGuard ? "127.0.0.1" : "",
              targetHost: effectiveTargetIp, targetPort, interfaceName: ruleIface,
              proxyProtocolReceive: guardProxyPlan.backendReceive, proxyProtocolSend: guardProxyPlan.backendSend,
              proxyProtocolVersion: guardProxyPlan.version, rateLimitMbps: effectiveScalarRateLimitMbps(limits),
            }),
            ...(runtimeBool(rule.isRunning) ? {} : { reportStatus: true }),
          });
          activeRulesForLimits.push(rule);
          runningRules.push({ ruleId, tunnelId, sourcePort, targetIp: effectiveTargetIp, targetPort, protocol, forwardType: useGuard ? "guard" : "gost" });
          if (useGuard) {
            guardRules.push(buildGuardRulePayload({
              ruleId, tunnelId, sourcePort, targetIp: "127.0.0.1", targetPort: guardBackendPort, backendPort: guardBackendPort,
              backendForwardType: "gost", protocol, blockHttp: ruleBlockHttp, blockSocks: ruleBlockSocks, blockTls: ruleBlockTls,
              proxyProtocolReceive: guardProxyPlan.guardReceive, proxyProtocolSend: guardProxyPlan.guardSend, proxyProtocolVersion: guardProxyPlan.version, limits,
            }));
          }
          emitTunnelRuleProbe(rule, tunnel, group, rawTunnelExits.map((ep) => ep.hostId), rawTargetIp || resolvedTargetIp);
          continue;
        }

        // 4B. Port-forward rule (iptables / nftables / realm / socat / gost)
        const forwardType: ForwardType = (FORWARD_TYPES as readonly string[]).includes(String(rule.forwardType || "")) ? (rule.forwardType as ForwardType) : "gost";
        const protocolAllowed = isForwardProtocolEnabled(forwardProtocolSettings, forwardType);
        const ruleIface = normalizeNetworkInterface(rule.networkInterface || "") || hostIface;
        const limits = pickEffectiveRateLimitMbps(rule, null, group, owner);
        const proxyOpts = resolveRuleProxyProtocolOptions(rule, null);
        const extraRuleRemotes = forwardType === "realm" && forwardTargets.length > 1 ? forwardTargets.slice(1).map((t) => t.addr) : [];
        const useDirectGuard = (blockHttp || blockSocks || blockTls) && protocol !== "udp";
        const isProcessBackend = forwardType === "gost" || forwardType === "realm" || forwardType === "socat";
        const willApplyDirectRule = isRuleEnabled && protocolAllowed && !(Number(rule.forwardGroupId || 0) > 0 && !rule.isForwardGroupTemplate && localHostTrafficExcluded);
        const directGuardBackendPort = useDirectGuard && isProcessBackend && (willApplyDirectRule || isPendingDelete || runtimeBool(rule.isRunning))
          ? allocateGuardBackendPort(ruleId, willApplyDirectRule ? reservedLocalPorts : new Set(reservedLocalPorts))
          : 0;
        const directGuardProxyPlan = planGuardAndBackendProxyProtocol({
          useGuard: useDirectGuard, hasLocalBackend: (forwardType === "gost" || forwardType === "realm") && directGuardBackendPort > 0,
          receive: proxyOpts.proxyProtocolReceive, send: proxyOpts.proxyProtocolSend, version: proxyOpts.proxyProtocolVersion,
        });
        const portSpec = buildPortForwardSpec({
          ruleId, tool: forwardType, protocol, listenPort: directGuardBackendPort > 0 ? directGuardBackendPort : sourcePort,
          targetHost: effectiveTargetIp, targetPort,
          ...(extraRuleRemotes.length > 0 ? { extraRemotes: extraRuleRemotes, balance: formatRealmBalance(rule.failoverStrategy || "fallback", forwardTargets.length) } : {}),
          bindIp: directGuardBackendPort > 0 ? "127.0.0.1" : "", interfaceName: ruleIface,
          proxyProtocolReceive: directGuardProxyPlan.backendReceive, proxyProtocolSend: directGuardProxyPlan.backendSend,
          proxyProtocolVersion: directGuardProxyPlan.version, rateLimitMbps: effectiveScalarRateLimitMbps(limits),
          tcpFastOpen: runtimeBool(rule.tcpFastOpen), zeroCopy: runtimeBool(rule.zeroCopy),
        });

        if (!willApplyDirectRule) {
          if (isPendingDelete || runtimeBool(rule.isRunning)) {
            rawActions.push({ op: "remove", ruleId, forwardType, protocol, sourcePort, targetIp: effectiveTargetIp, targetPort, networkInterface: ruleIface || undefined, portForward: portSpec });
          }
          continue;
        }

        if (forwardType === "gost") {
          const limiterName = addGostLimiter(ruleId, limits);
          const directTargetRetries = forwardTargets.length > 1 ? forwardTargets.length - 1 : 0;
          const gostDirectAddr = directGuardBackendPort > 0 ? `127.0.0.1:${directGuardBackendPort}` : `:${sourcePort}`;
          for (const proto of forwardRuleProtocols(protocol, "both")) {
            const handlerMetadata = proto === "tcp" && directGuardProxyPlan.backendSend ? gostProxyProtocolMetadata(directGuardProxyPlan.version) : undefined;
            gostServices.push({
              name: `jf-${ruleId}-${proto}`, addr: gostDirectAddr,
              handler: { type: proto, ...(directTargetRetries > 0 ? { retries: directTargetRetries } : {}), ...(handlerMetadata ? { metadata: handlerMetadata } : {}) },
              listener: buildGostRuleListener(proto),
              forwarder: buildGostForwarderConfig(ruleId, proto, forwardTargets, rule.failoverStrategy),
              metadata: { ...(proto === "tcp" && directGuardProxyPlan.backendReceive ? gostProxyProtocolMetadata(directGuardProxyPlan.version) : {}), ...(directTargetRetries > 0 ? { dialTimeout: "3s" } : {}), enableStats: true, "observer.resetTraffic": false },
              ...(limiterName ? { limiter: limiterName } : {}),
            });
          }
        }

        const directGroupHealth = buildForwardGroupHealthSpec(rule, group);
        const directGuardOwnsPort = useDirectGuard && !isProcessBackend;
        rawActions.push({
          op: "apply", ruleId, forwardType: directGuardOwnsPort ? "guard" : forwardType, protocol, sourcePort,
          targetIp: effectiveTargetIp, targetPort, networkInterface: ruleIface || undefined,
          portForward: directGuardOwnsPort ? undefined : portSpec,
          ...(runtimeBool(rule.isRunning) ? {} : { reportStatus: true }),
        });
        activeRulesForLimits.push(rule);
        runningRules.push({ ruleId, sourcePort, targetIp: effectiveTargetIp, targetPort, protocol, forwardType: useDirectGuard ? "guard" : forwardType, ...(directGroupHealth ? { forwardGroupHealth: directGroupHealth } : {}) });
        ruleLatencyProbes.push({
          ruleId, targetIp: effectiveTargetIp, targetPort,
          method: normalizeRuleLatencyProbeMethod(rule.latencyProbeMethod || ruleLatencyProbeMethodForRule(rule)),
          ...(directGroupHealth ? { forwardGroupHealth: directGroupHealth } : {}),
        });
        if (useDirectGuard) {
          guardRules.push(buildGuardRulePayload({
            ruleId, tunnelId: 0, sourcePort,
            targetIp: directGuardBackendPort > 0 ? "127.0.0.1" : effectiveTargetIp,
            targetPort: directGuardBackendPort > 0 ? directGuardBackendPort : targetPort,
            backendPort: directGuardBackendPort, backendForwardType: directGuardBackendPort > 0 ? forwardType : "",
            protocol, blockHttp, blockSocks, blockTls,
            proxyProtocolReceive: directGuardProxyPlan.guardReceive, proxyProtocolSend: directGuardProxyPlan.guardSend, proxyProtocolVersion: directGuardProxyPlan.version, limits,
          }));
        }
      }

      // 5. Shared GOST & Realm exit relay listeners for tunnels where this host is any exit endpoint
      const realmExitEndpoints: RealmTunnelExitEndpoint[] = [];
      const emitTunnelLatencyProbes = (tunnel: any, tunnelExits: Array<{ hostId: number; listenPort: number; connectHost: string | null; primary: boolean }>, topologyKey: string) => {
        const multiExit = runtimeBool(tunnel.loadBalanceEnabled) && exitGroupUsesMultipleExits(tunnel.loadBalanceStrategy) && tunnelExits.length > 1;
        for (const [idx, ep] of (multiExit ? tunnelExits : tunnelExits.slice(0, 1)).entries()) {
          const exitHost = hostById.get(ep.hostId);
          const exitAddr = selectTunnelDialAddress(ep.primary ? tunnel : { ...tunnel, connectHost: ep.connectHost }, exitHost);
          if (!exitAddr || ep.listenPort <= 0) continue;
          const probeMethod = normalizeLinkProbeMethod(tunnel.probeMethod || "tcp");
          tunnelProbes.push({
            tunnelId: Number(tunnel.id), targetIp: exitAddr, targetPort: ep.listenPort, protocol: probeMethod, method: probeMethod,
            ...(multiExit ? { seriesKey: ep.primary ? "primary" : `exit-${idx + 1}`, seriesLabel: ep.primary ? "主出口" : String(exitHost?.name || `出口 ${idx + 1}`) } : {}),
            topologyKey,
          });
        }
      };
      const electTunnelRuleProbeExitHostId = (tunnel: any, activeExits: Array<{ hostId: number; primary: boolean }>): number => {
        const isAvailable = (hid: number) => { const h = hostById.get(hid); return !!h && !hostTrafficExcluded(h) && runtimeBool(h.isOnline) && db.isFreshHostHeartbeat(h.lastHeartbeat); };
        const primary = activeExits.find((ep) => ep.primary);
        if (primary && isAvailable(primary.hostId)) return primary.hostId;
        return activeExits.find((ep) => isAvailable(ep.hostId))?.hostId ?? Number(tunnel?.exitHostId || 0);
      };
      const emitExitHostRuleLatencyProbes = async (tunnel: any, activeExits: Array<{ hostId: number; primary: boolean }>, gatedExitRules: any[]) => {
        if (electTunnelRuleProbeExitHostId(tunnel, activeExits) !== logHostId) return;
        await loadMissingGroups(Array.from(new Set(gatedExitRules.map((r) => Number(r?.forwardGroupId || 0)))));
        const allowedExitHostIds = activeExits.map((ep) => ep.hostId);
        for (const exitRule of gatedExitRules) {
          if (exitRule.isForwardGroupTemplate || !runtimeBool(exitRule.isEnabled) || runtimeBool(exitRule.pendingDelete)) continue;
          const exitGroup = Number(exitRule.forwardGroupId || 0) > 0 ? groupsById.get(Number(exitRule.forwardGroupId)) : null;
          emitTunnelRuleProbe(exitRule, tunnel, exitGroup, allowedExitHostIds);
        }
      };

      for (const tunnel of hostTunnels as any[]) {
        if (isReverseTunnel(tunnel) || !runtimeBool(tunnel.isEnabled) || !isTunnelProtocolEnabled(forwardProtocolSettings, tunnel)) continue;
        const tunnelId = Number(tunnel.id);
        const tunnelEntryIds = tunnelEntryHostIdsByTunnelId.get(tunnelId) || [Number(tunnel.entryHostId || 0)];
        const tunnelExits = activeTunnelExitEndpoints(tunnel, tunnelExitEndpointsByTunnelId.get(tunnelId) || []);
        const localExits = tunnelExits.filter((ep) => ep.hostId === logHostId);
        const isEntryHere = tunnelEntryIds.includes(logHostId);
        const topologyKey = tunnelProbeTopologyKey(tunnel, tunnelHopsByTunnelId.get(tunnelId) || [], rawExtraExitsByTunnelId.get(tunnelId) || []);

        if (isGostTunnelMode(tunnel)) {
          const mode = gostTunnelTransportType(tunnel.mode);
          const muxKeepalive = gostMuxKeepaliveMetadata(mode);
          for (const localEp of localExits) {
            if (localEp.listenPort <= 0) continue;
            tunnelGostServices.push({
              name: `jf-tunnel-exit-${tunnelId}-${localEp.listenPort}`, addr: `:${localEp.listenPort}`,
              handler: planGostTunnelExitRelay({ tunnelId, secretSeed: tunnelSecretSeed(tunnel), mode }),
              listener: { type: mode, ...(muxKeepalive ? { metadata: muxKeepalive } : {}) },
            });
          }
          if (electTunnelRuleProbeExitHostId(tunnel, tunnelExits) === logHostId) {
            await emitExitHostRuleLatencyProbes(tunnel, tunnelExits, await gateForwardRulesForRuntime(await db.getForwardRulesByTunnel(tunnelId) as any[]));
          }
          if (isEntryHere && tunnelExits.length > 0) emitTunnelLatencyProbes(tunnel, tunnelExits, topologyKey);
          continue;
        }

        if (isRealmTunnelMode(tunnel.mode)) {
          const transportPlan = planRealmTunnelTransport(tunnel, tunnelSecretSeed(tunnel));
          if (localExits.length > 0) {
            for (const localEp of localExits) {
              if (localEp.listenPort > 0) {
                realmExitEndpoints.push({ listenPort: localEp.listenPort, remoteAddr: "127.0.0.1:9", listenTransport: transportPlan.exitListenTransport, useUdp: transportPlan.supportsUdp });
              }
            }
            const gatedExitRules = await gateForwardRulesForRuntime(await db.getForwardRulesByTunnel(tunnelId) as any[]);
            await emitExitHostRuleLatencyProbes(tunnel, tunnelExits, gatedExitRules);
            const exitRuleIds = gatedExitRules.map((r: any) => Number(r.id)).filter((id: number) => id > 0);
            const exitMappingByRuleHost = new Map<string, number>(
              (exitRuleIds.length > 0 ? await db.getForwardRuleTunnelExitsByRuleIds(exitRuleIds) as any[] : [])
                .map((m) => [`${Number(m.ruleId)}:${Number(m.exitHostId)}`, Number(m.tunnelExitPort || 0)]),
            );
            for (const exitRule of gatedExitRules as any[]) {
              if (exitRule.isForwardGroupTemplate || !runtimeBool(exitRule.isEnabled) || runtimeBool(exitRule.pendingDelete)) continue;
              const resolvedExitTargets = await resolveRuleTargetEndpoints(Number(exitRule.id), exitRule, forceReconcile, dnsWatches, true);
              if (!resolvedExitTargets.length) continue;
              const extraExitTargets = resolvedExitTargets.slice(1).map((t) => t.addr);
              for (const localEp of localExits) {
                const exitRelayPort = localEp.primary ? Number(exitRule.tunnelExitPort || 0) : Number(exitMappingByRuleHost.get(`${Number(exitRule.id)}:${logHostId}`) || 0);
                if (exitRelayPort <= 0 || exitRelayPort === localEp.listenPort) continue;
                realmExitEndpoints.push({
                  listenPort: exitRelayPort, remoteAddr: resolvedExitTargets[0].addr,
                  ...(extraExitTargets.length > 0 ? { extraRemotes: extraExitTargets, balance: formatRealmBalance(exitRule.failoverStrategy || "fallback", resolvedExitTargets.length) } : {}),
                  listenTransport: transportPlan.exitListenTransport,
                  useUdp: transportPlan.supportsUdp && normalizeForwardRuleProtocol(exitRule.protocol, "tcp") !== "tcp",
                });
              }
            }
          }
          if (isEntryHere && tunnelExits.length > 0) emitTunnelLatencyProbes(tunnel, tunnelExits, topologyKey);
        }
      }

      // 6. Emit structured GOST & Realm tunnel exit runtime sync via managedConfigs
      const gostRuntimeSyncAction = {
        op: "apply", statusType: "runtime", ruleId: 0, forwardType: "gost-runtime-sync", reportStatus: true, forceRuntimeSync: false,
        managedConfigs: [
          managedConfigEntry(RUNTIME_CONFIG_PATH, JSON.stringify({ services: gostServices, chains: gostChains, limiters: gostLimiters, api: gostRuntimeApiConfig(GOST_SERVICE_NAME) }, null, 2), "json", GOST_SERVICE_NAME),
          managedConfigEntry(TUNNEL_RUNTIME_CONFIG_PATH, JSON.stringify({ services: tunnelGostServices, api: gostRuntimeApiConfig(TUNNEL_RUNTIME_SERVICE_NAME) }, null, 2), "json", TUNNEL_RUNTIME_SERVICE_NAME),
        ],
      };
      const realmTunnelSyncAction = {
        op: "apply", statusType: "runtime", ruleId: 0, forwardType: "realm-tunnel-sync", reportStatus: true, forceRuntimeSync: false,
        managedConfigs: [managedConfigEntry(REALM_TUNNEL_EXIT_CONFIG_PATH, renderRealmTunnelExitToml(realmExitEndpoints), "toml", REALM_TUNNEL_EXIT_SERVICE_NAME)],
      };
      if (realmExitEndpoints.length === 0 && tunnelGostServices.length > 0) rawActions.push(realmTunnelSyncAction, gostRuntimeSyncAction);
      else rawActions.push(gostRuntimeSyncAction, realmTunnelSyncAction);

      // 7. Structured access / IP / connection limits
      const ipLimits = ipAccessLimitSpecs(activeRulesForLimits, (uid) => ({ maxIPs: Number(ownerById.get(uid)?.maxIPs || 0) }));
      const limitAct = runtimeBool(req.body?.portAccessLimitsSupported) && !runtimeBool(req.body?.ipAccessLimitsSupported)
        ? portAccessLimitAction(portAccessLimitSpecs(activeRulesForLimits, (uid) => ({ maxIPs: Number(ownerById.get(uid)?.maxIPs || 0), maxConnections: Number(ownerById.get(uid)?.maxConnections || 0) })), true)
        : ipAccessLimitAction(ipLimits, true);
      if (limitAct) rawActions.push(limitAct);
      const connLimitAct = connectionLimitAction(connectionLimitSpecs(activeRulesForLimits, (uid) => ({ maxConnections: Number(ownerById.get(uid)?.maxConnections || 0) })), true);
      if (connLimitAct) rawActions.push(connLimitAct);

      // 8. Sanitize & version desiredState actions
      const responseIssuedAt = Date.now();
      const sanitizedActions = rawActions.map((action) => sanitizeStructuredAgentAction(action));
      const desiredStateHash = stableDesiredStateHash(sanitizedActions);
      const configRevision = nextHostConfigRevision(logHostId, desiredStateHash, { floorRevision: revisionFloor, reportedReceivedRevision, reportedReceivedHash, reportedAppliedHash });
      const orderedActions = sanitizedActions.map((action) => ({ ...action, issuedAt: responseIssuedAt, configRevision, configHash: desiredStateHash }));

      // 9. Self-tests & interactive tasks
      const selfTests = await claimPendingSelfTestsForAgent({
        pendingTests: pendingTests as any[],
        markRunning: (testId) => db.markForwardTestRunning(testId),
        resolveRule: async (ruleId) => gatedRules.find((r: any) => Number(r.id) === ruleId) || await db.getForwardRuleById(ruleId),
      });
      const lookingGlassTests = takeLookingGlassAgentTasks(logHostId);
      const iperf3Tasks = takeIperf3AgentTasks(logHostId);
      const linkSpeedTasks = takeLinkSpeedTasks(logHostId);
      const tcpingRequested = hasHostTcpingRequest(logHostId);
      if (tcpingRequested) clearHostTcpingRequest(logHostId);

      const hasInteractiveTasks = !!(lookingGlassTests.length || iperf3Tasks.length || linkSpeedTasks.length || selfTests.length || tcpingRequested
        || hasQueuedLookingGlassAgentTasks(logHostId) || hasQueuedIperf3AgentTasks(logHostId) || hasQueuedLinkSpeedTasks(logHostId));
      const previousSentSignature = agentDesiredStateSendCache.get(logHostId)?.signature;
      const sendDesiredState = shouldSendDesiredState(logHostId, desiredStateHash, forceReconcile, responseIssuedAt);
      if (sendDesiredState && previousSentSignature !== desiredStateHash) {
        for (const action of orderedActions) agentStatusOrderGuard.expect(agentStatusOrderingKey(logHostId, action), action.issuedAt, responseIssuedAt);
      }

      const desiredState = sendDesiredState ? { version: 1, issuedAt: responseIssuedAt, configRevision, configHash: desiredStateHash, actions: orderedActions } : undefined;
      const forwardGroupProbes: any[] = [];
      for (const chain of (forwardGroupProbeTopology as any)?.chainGroups || []) {
        const chainTopologyKey = forwardGroupProbeTopologyKey(Number(chain.groupId), chain.probes || []);
        for (const probe of chain.probes || []) {
          if (Number(probe.fromHostId) !== logHostId) continue;
          const chainMethod = normalizeLinkProbeMethod(probe.method || "tcp");
          forwardGroupProbes.push({
            groupId: Number(chain.groupId), memberId: 0, probeType: "chain",
            targetIp: String(probe.targetIp || ""), targetPort: Number(probe.targetPort || 0), method: chainMethod,
            hopIndex: Number(probe.hopIndex || 0), hopCount: Math.max(1, Number(probe.hopCount || 1)),
            probeKey: `group-chain:${Number(chain.groupId)}:${Number(probe.hopIndex || 0)}:${String(probe.targetIp || "")}:${Number(probe.targetPort || 0)}:${chainMethod}`,
            topologyKey: chainTopologyKey,
          });
        }
      }
      for (const probe of (forwardGroupProbeTopology as any)?.chinaHealthProbes || []) {
        forwardGroupProbes.push({
          groupId: Number(probe.groupId), memberId: Number(probe.memberId || 0), probeType: "china",
          targetIp: String(probe.targetIp || ""), targetPort: Number(probe.targetPort || 0), method: "tcp", hopIndex: 0, hopCount: 1,
          failoverSeconds: Number(probe.failoverSeconds || 60), recoverSeconds: Number(probe.recoverSeconds || 120),
          probeKey: `group-china:${Number(probe.groupId)}:${Number(probe.memberId || 0)}:${String(probe.targetIp || "")}:${Number(probe.targetPort || 0)}`,
        });
      }
      for (const probe of (forwardGroupProbeTopology as any)?.entryHealthProbes || []) {
        forwardGroupProbes.push({
          groupId: Number(probe.groupId), memberId: Number(probe.memberId || 0), probeType: "entry",
          targetIp: "", targetPort: 0, method: "self", hopIndex: 0, hopCount: 1,
          failoverSeconds: Number(probe.failoverSeconds || 60), recoverSeconds: Number(probe.recoverSeconds || 120),
          probeKey: `group-entry:${Number(probe.groupId)}:${Number(probe.memberId || 0)}`,
        });
      }

      const stateSections = buildAgentStateResponseSections({ runningRules, ruleLatencyProbes, tunnelProbes, forwardGroupProbes, guardRules, dnsWatch: Array.from(dnsWatches.values()) }, req.body?.stateSignatures);
      const panelUrlUpdate = evaluateAgentHeartbeatPanelUrl({ host, reportedPanelUrl: req.body?.panelUrl, configuredPanelUrl: allSettings.panelPublicUrl || "" });

      res.json({
        success: true, actions: [], desiredState, selfTests,
        ...stateSections.payload, stateSignatures: stateSections.signatures,
        lookingGlassTests, iperf3Tasks, linkSpeedTasks, agentUpgrade, forceTcping: tcpingRequested,
        nextInterval: selectAgentHeartbeatInterval({ requestLocalState: false, hasInteractiveTasks, metricsWatching }),
        requestLocalState: false, compactReports: true, presenceSupported: true,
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
