import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { assertNoDirectSelfForwardLoop } from "../directForwardLoop";
import { ruleLimitInputShape, ruleLimitPatch, hasRuleLimitInput, validateRuleLimitInput, validateRuleRateLimitTargets } from "./ruleLimitInput";
import { assertRuleWritable, isAdminManagedRule } from "../../shared/ruleLimits";
import { reconcileRuleLimits } from "../ruleLimits";
import * as db from "../db";
import { pushAgentRefresh } from "../agentEvents";
import { forwardTypeSchema } from "./schemas";
import { pushTunnelEndpointRefresh, requireHostUseAccess, requireTunnelUseOrTrafficBillingAccess } from "./helpers";
import { requireRuleProtocolEnabled } from "../forwardProtocolSettings";
import { combineHostPortPolicyWithRange, combinePortPolicies, isPortAllowedByPolicy, pickAvailablePort, portPolicyErrorMessage, portPolicyFrom } from "../portPolicy";
import { assertSafeOutboundHost } from "../ssrf";
import {
  releaseHostPortReservations,
  reserveAvailableHostPort,
  reserveSpecificHostPort,
  reservedHostPorts,
  tryReserveHostPort,
  type HostPortReservation,
} from "../portReservations";
import { ensureTunnelListenerPortPolicy, reserveTunnelExitPort, tunnelRuleNeedsExitPort, usesSharedGostTunnelListener, usesSharedTunnelPrimaryListener } from "../repositories/tunnelRepository";
import { rowBool as dbBool, uniquePositiveIds } from "../repositories/repositoryUtils";
import { isRealmTunnelMode, realmTunnelSupportsUdp } from "../realmTunnelProtocol";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { mapWithConcurrency } from "../asyncPool";
import { reserveRuleCreateQuota, type RuleQuotaReservation } from "../ruleQuotaReservations";
import { resolveRuleOperationOwner } from "../ruleOperationOwner";

const targetHostSchema = z.string().min(1).max(253).refine(
  (v) => /^[a-zA-Z0-9]([a-zA-Z0-9\-_.]*[a-zA-Z0-9])?$|^[a-fA-F0-9:.]+$/.test(v.trim()),
  "请输入有效的 IP 地址或域名",
);
const protocolSchema = z.enum(["tcp", "udp", "both"]);
const failoverTargetSchema = z.object({
  targetIp: z.string().max(253).optional().default(""),
  targetPort: z.number().int().min(0).max(65535).optional().default(0),
});
const strictFailoverTargetSchema = z.object({
  targetIp: targetHostSchema,
  targetPort: z.number().int().min(1).max(65535),
});
const failoverStrategySchema = z.enum(["fallback", "round_robin", "random", "ip_hash"]);
const MAX_FAILOVER_TARGETS = 20;
const MAIN_BACKUP_TUNNEL_MODES = new Set(["tls", "wss", "tcp", "mtls", "mwss", "mtcp", "realm_tls", "realm_wss", "realm_ws", "realm_tcp"]);
const isMainBackupGostTunnelMode = (mode: unknown) => MAIN_BACKUP_TUNNEL_MODES.has(String(mode || "").toLowerCase());

const ENABLE_CLEAR_FLAGS = { disabledByUser: false, disabledByTunnel: false, disabledByGroup: false, protocolBlockReason: null } as const;
const DIRECT_GOST_RESET_FIELDS = { gostMode: "direct", gostRelayHost: null, gostRelayPort: null } as const;
const NO_PROTOCOL_BLOCKS = { blockHttp: false, blockSocks: false, blockTls: false } as const;
const NO_GROUP_FIELDS = { forwardGroupId: null, forwardGroupRuleId: null, forwardGroupMemberId: null, isForwardGroupTemplate: false } as const;
const FAILOVER_INPUT_KEYS = ["failoverEnabled", "failoverStrategy", "failoverTargets", "failoverSeconds", "recoverSeconds", "autoFailback"] as const;
const PROXY_PROTOCOL_INPUT_KEYS = ["proxyProtocolReceive", "proxyProtocolSend", "proxyProtocolExitReceive", "proxyProtocolExitSend", "proxyProtocolVersion"] as const;
const TRANSPORT_TUNING_INPUT_KEYS = ["tcpFastOpen", "zeroCopy", "udpOverTcp", "udpOverTcpPort"] as const;
const TEMPLATE_WATCHED_FIELDS = ["rateLimitMbps", "sourcePort", "targetIp", "targetPort", "forwardType", "protocol", ...PROXY_PROTOCOL_INPUT_KEYS, ...TRANSPORT_TUNING_INPUT_KEYS, ...FAILOVER_INPUT_KEYS] as const;
const DIRECT_WATCHED_FIELDS = ["rateLimitMbps", "sourcePort", "targetIp", "targetPort", "forwardType", "protocol", "gostMode", "gostRelayHost", "gostRelayPort", "tunnelId", "tunnelExitPort", "hostId", ...PROXY_PROTOCOL_INPUT_KEYS, ...TRANSPORT_TUNING_INPUT_KEYS, ...FAILOVER_INPUT_KEYS] as const;
const FAILOVER_HOT_FIELDS = new Set(["targetIp", "targetPort", "failoverStrategy", "failoverTargets", "failoverSeconds", "recoverSeconds", "autoFailback"]);

const failoverInputShape = {
  failoverEnabled: z.boolean().optional(),
  failoverStrategy: failoverStrategySchema.optional(),
  failoverTargets: z.array(failoverTargetSchema).max(MAX_FAILOVER_TARGETS).optional(),
  failoverSeconds: z.number().int().min(10).max(3600).optional(),
  recoverSeconds: z.number().int().min(10).max(3600).optional(),
  autoFailback: z.boolean().optional(),
} as const;

const proxyProtocolInputShape = {
  proxyProtocolReceive: z.boolean().optional(),
  proxyProtocolSend: z.boolean().optional(),
  proxyProtocolExitReceive: z.boolean().optional(),
  proxyProtocolExitSend: z.boolean().optional(),
  proxyProtocolVersion: z.union([z.literal(1), z.literal(2)]).optional(),
} as const;

const transportTuningInputShape = {
  tcpFastOpen: z.boolean().optional(),
  zeroCopy: z.boolean().optional(),
  udpOverTcp: z.boolean().optional(),
  udpOverTcpPort: z.number().int().min(0).max(65535).nullable().optional(),
} as const;

const commonRuleOptionalShape = {
  hostId: z.number().optional(),
  gostRelayHost: z.string().max(128).nullable().optional(),
  gostRelayPort: z.number().int().min(1).max(65535).nullable().optional(),
  tunnelId: z.number().nullable().optional(),
  forwardGroupId: z.number().nullable().optional(),
  blockHttp: z.boolean().optional(),
  blockSocks: z.boolean().optional(),
  blockTls: z.boolean().optional(),
  ...failoverInputShape,
  ...proxyProtocolInputShape,
  ...transportTuningInputShape,
} as const;

const mergeDefined = (base: Record<string, any>, patch: Record<string, any>) => {
  const result: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) result[k] = v;
  return result;
};
const hasAnyDefinedKey = (obj: Record<string, unknown>, keys: readonly string[]) => keys.some((k) => obj[k] !== undefined);
const stripProtocolBlocks = (obj: Record<string, any>) => { delete obj.blockHttp; delete obj.blockSocks; delete obj.blockTls; };

function resolveEffectiveTunnelProtocol<T extends string>(tunnel: any | null | undefined, protocol: T): T | "tcp" {
  if (tunnel && isRealmTunnelMode(tunnel.mode) && !realmTunnelSupportsUdp(tunnel.mode)) {
    if (protocol === "udp") throw new Error("Realm TLS/WS/WSS 加密隧道仅支持 TCP 协议（如需转发 UDP 请选择 Realm TCP 或 GOST 隧道）");
    return "tcp";
  }
  return protocol;
}

function resolveDirectRouteSelection(rule: any, input: { forwardType?: string; tunnelId?: number | null }) {
  const existingTunnelId = Number(rule?.tunnelId || 0);
  const rawNextForwardType = input.forwardType ?? rule.forwardType;
  const preserveLegacyRealmTunnel = rawNextForwardType === "realm" && input.forwardType === undefined && existingTunnelId > 0;
  const nextForwardType = preserveLegacyRealmTunnel ? "gost" : rawNextForwardType;
  const nextTunnelId = nextForwardType === "gost" ? (input.tunnelId !== undefined ? input.tunnelId : rule.tunnelId) : null;
  return { nextForwardType, nextTunnelId: Number(nextTunnelId || 0) || null };
}

async function stopAndRefreshTunnel(tunnelId: number, reason: string, tunnel?: any, options?: { urgent?: boolean }) {
  const targetTunnel = tunnel ?? await db.getTunnelById(tunnelId);
  await db.updateTunnel(tunnelId, { isRunning: false } as any);
  if (targetTunnel) await pushTunnelEndpointRefresh(targetTunnel, reason, options);
  return targetTunnel;
}

async function requireOwnedEditableRule(actor: { id: number; role: string }, ruleId: number, groupChildMessage: string) {
  const rule = await db.getForwardRuleById(ruleId);
  if (!rule || dbBool((rule as any).pendingDelete)) throw new TRPCError({ code: "NOT_FOUND", message: "规则不存在或已删除" });
  if (actor.role !== "admin" && rule.userId !== actor.id) throw new TRPCError({ code: "FORBIDDEN", message: "无权操作此规则" });
  assertRuleWritable(actor, rule);
  if ((rule as any).forwardGroupRuleId) throw new Error(groupChildMessage);
  return rule;
}

async function requireNonAdminActiveOwner(userId: number, allowTrafficBillingRecovery: boolean, expiredMessage: string) {
  const owner = await requireForwardAccessReady(userId, { allowTrafficBillingRecovery });
  if (owner?.expiresAt && new Date(owner.expiresAt) <= new Date()) throw new Error(expiredMessage);
  return owner;
}

async function assertForwardGroupAccessAndExpiry(ctx: { user: { id: number; role: string } }, groupId: number, checkEnabled: boolean, expiredMessage: string) {
  if (ctx.user.role === "admin") return;
  const access = await requireForwardGroupUseAccess(ctx, groupId);
  if (checkEnabled) await requireNonAdminActiveOwner(ctx.user.id, !!access.isTrafficBillingResource, expiredMessage);
}

async function assertNoForwardGroupSelfForwardLoop(groupId: number, sourcePort: number, targetIp: string, targetPort: number) {
  for (const entryHostId of await db.getForwardGroupRuleEntryHostIds(groupId)) {
    assertNoDirectSelfForwardLoop({ host: await db.getHostById(entryHostId), sourcePort, targetIp, targetPort, tunnelId: null });
  }
}

async function reserveQuotaIfNonAdmin(actor: { id: number; role: string }, currentUser: any) {
  if (actor.role === "admin") return null;
  return reserveRuleCreateQuota({
    userId: actor.id,
    maxRules: Number(currentUser?.maxRules || 0),
    maxPorts: Number(currentUser?.maxPorts || 0),
    getRuleCount: () => db.getUserRuleCount(actor.id),
    getPortCount: () => db.getUserPortCount(actor.id),
  });
}

async function acquireRuleTunnelExitPort(
  tunnel: any,
  options: { ruleId: number; isEnabled: boolean; currentPort?: number; excludeRuleIds?: number[]; noListenerMsg?: string; noPortMsg?: string },
): Promise<{ port: number; reservation: HostPortReservation }> {
  const exit = await db.getHostById(tunnel.exitHostId);
  const sharedPrimary = usesSharedTunnelPrimaryListener(tunnel);
  const listenerRepair = sharedPrimary ? await ensureTunnelListenerPortPolicy(tunnel, { hostId: Number(tunnel.exitHostId), syncSharedPrimaryRule: true }) : null;
  if (sharedPrimary && !listenerRepair) throw new Error(options.noListenerMsg || "出口 Agent 已无可用隧道监听端口");
  let reservation: HostPortReservation | null = listenerRepair?.reservation ?? null;
  try {
    const sharedListenPort = await preferredSharedTunnelListenPort(tunnel, options.ruleId, options.isEnabled);
    if (!(listenerRepair?.reservation && Number(sharedListenPort || 0) === listenerRepair.port)) {
      reservation?.release();
      reservation = null;
    }
    if (!reservation) {
      reservation = await reserveTunnelExitPort({
        hostId: Number(tunnel.exitHostId),
        preferredStart: (exit as any)?.portRangeStart,
        preferredEnd: (exit as any)?.portRangeEnd,
        currentPort: sharedListenPort ?? (options.currentPort || 0),
        excludeRuleIds: options.excludeRuleIds,
        allowSameTunnelListener: Number(sharedListenPort || 0) > 0,
        excludeTunnelId: Number(tunnel.id),
        protocol: "both",
      });
    }
    if (!reservation) throw new Error(options.noPortMsg || "出口 Agent 已无可用隧道端口");
    return { port: reservation.port, reservation };
  } catch (error) {
    reservation?.release();
    throw error;
  }
}

async function reserveForwardGroupEntryPort(
  groupId: number,
  protocol: string,
  options: { requestedPort?: number; excludeTemplateRuleId?: number; excludeRuleIds?: number[] } = {},
): Promise<{ port: number; reservations: HostPortReservation[] }> {
  const entryHostIds = await db.getForwardGroupRuleEntryHostIds(groupId);
  const reserveOnAll = async (port: number) => {
    const reservations: HostPortReservation[] = [];
    try {
      for (const entryHostId of entryHostIds) {
        const res = await reserveSpecificHostPort({
          hostId: entryHostId, port, protocol,
          isUsed: (c) => options.excludeRuleIds
            ? db.isPortUsedOnHost(entryHostId, c, options.excludeRuleIds, protocol, undefined, false)
            : db.isPortUsedOnHost(entryHostId, c, undefined, protocol),
        });
        if (!res) { releaseHostPortReservations(reservations); return null; }
        reservations.push(res);
      }
      return reservations;
    } catch (error) {
      releaseHostPortReservations(reservations);
      throw error;
    }
  };
  const requestedPort = Number(options.requestedPort || 0);
  if (requestedPort > 0) {
    const reservations = await reserveOnAll(requestedPort);
    if (!reservations) throw new Error(`入口 Agent 端口 ${requestedPort} 已被占用或正在分配`);
    return { port: requestedPort, reservations };
  }
  const unavailable = new Set(entryHostIds.flatMap((hostId) => reservedHostPorts(hostId, protocol)));
  for (let attempt = 0; attempt < 256; attempt += 1) {
    const candidate = await db.findAvailableForwardGroupPort(groupId, options.excludeTemplateRuleId, null, protocol, unavailable);
    if (!candidate) break;
    unavailable.add(candidate);
    const reservations = await reserveOnAll(candidate);
    if (reservations) return { port: candidate, reservations };
  }
  throw new Error("转发组入口端口区间内已无可用端口");
}

async function reserveRandomEntryPortForHosts(options: {
  hostId: number; entryHostIds: number[]; entryHosts?: any[]; rangeStart?: number | null; rangeEnd?: number | null;
  protocol: string; excludeRuleIds?: number[]; excludeRuleExitPorts?: boolean; maxAttempts?: number;
  singleErrMsg: string; multiErrMsg: string;
}): Promise<{ port: number; reservations: HostPortReservation[] }> {
  if (options.entryHostIds.length <= 1) {
    const reservation = await reserveAvailableHostPort({
      hostId: options.hostId,
      protocol: options.protocol,
      findPort: (reservedPorts) => db.findAvailablePort(options.hostId, options.rangeStart, options.rangeEnd, options.protocol, reservedPorts, options.excludeRuleIds || [], []),
      isUsed: (port) => options.excludeRuleExitPorts === false
        ? db.isPortUsedOnHost(options.hostId, port, options.excludeRuleIds, options.protocol, undefined, false)
        : db.isPortUsedOnHost(options.hostId, port, options.excludeRuleIds, options.protocol),
      maxAttempts: options.maxAttempts,
    });
    if (!reservation) throw new Error(options.singleErrMsg);
    return { port: reservation.port, reservations: [reservation] };
  }
  const entryHosts = options.entryHosts ?? await db.getHostsByIds(options.entryHostIds);
  const combinedPolicy = combinePortPolicies(...entryHosts.map((host) => combineHostPortPolicyWithRange(host as any, options.rangeStart, options.rangeEnd)));
  if (combinedPolicy.denyAll) throw new Error(options.multiErrMsg);
  const excludeRuleIds = options.excludeRuleIds || [];
  const usedSets = await Promise.all(options.entryHostIds.map((hid) => db.getUsedPortsOnHost(hid, excludeRuleIds, options.protocol, undefined, false)));
  const baseUsed = new Set<number>();
  for (const s of usedSets) for (const p of s) baseUsed.add(p);
  const attempted = new Set<number>();
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const unavailable = new Set<number>([...baseUsed, ...attempted, ...options.entryHostIds.flatMap((hid) => reservedHostPorts(hid, options.protocol))]);
    const candidate = pickAvailablePort(combinedPolicy, unavailable, { start: 10000, end: 65535 }, { sequential: false });
    if (!candidate) break;
    attempted.add(candidate);
    const candidateRes: HostPortReservation[] = [];
    let ok = true;
    try {
      for (const hid of options.entryHostIds) {
        const res = await reserveSpecificHostPort({
          hostId: hid, port: candidate, protocol: options.protocol,
          isUsed: (p) => db.isPortUsedOnHost(hid, p, excludeRuleIds, options.protocol, undefined, false),
        });
        if (!res) { ok = false; break; }
        candidateRes.push(res);
      }
    } catch (error) {
      releaseHostPortReservations(candidateRes);
      throw error;
    }
    if (ok) return { port: candidate, reservations: candidateRes };
    releaseHostPortReservations(candidateRes);
  }
  throw new Error(options.multiErrMsg);
}

function assertNoUnsupportedExitProxyProtocol(input: { proxyProtocolExitReceive?: boolean; proxyProtocolExitSend?: boolean }) {
  if (input.proxyProtocolExitReceive === true || input.proxyProtocolExitSend === true) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "隧道出口独立 PROXY Protocol 已不支持，请使用入口或转发端 PROXY Protocol 配置" });
  }
}

async function assertRuleTargetAllowedForActor(actor: { role: string }, targetIp: string | null | undefined, failoverTargets?: Array<{ targetIp?: string; targetPort?: number }>) {
  if (actor.role === "admin" || (await db.getSetting("allowPrivateRuleTargets")) === "true") return;
  try {
    if (targetIp && String(targetIp).trim()) await assertSafeOutboundHost(String(targetIp).trim(), { allowPrivate: false, purpose: "转发目标地址" });
    for (const item of failoverTargets || []) {
      const host = String(item?.targetIp || "").trim();
      if (host) await assertSafeOutboundHost(host, { allowPrivate: false, purpose: "备选转发目标地址" });
    }
  } catch (error) {
    throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "不允许转发到内网或保留目标地址" });
  }
}

type FailoverInput = {
  failoverEnabled?: boolean;
  failoverStrategy?: z.infer<typeof failoverStrategySchema>;
  failoverTargets?: Array<{ targetIp?: string; targetPort?: number }>;
  failoverSeconds?: number;
  recoverSeconds?: number;
  autoFailback?: boolean;
};

function parseFailoverTargets(raw: unknown) {
  if (!raw || typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((t) => ({ targetIp: String(t?.targetIp || "").trim(), targetPort: Number(t?.targetPort) }))
      .filter((t) => t.targetIp && t.targetPort >= 1 && t.targetPort <= 65535)
      .slice(0, MAX_FAILOVER_TARGETS);
  } catch {
    return [];
  }
}

export function normalizeFailoverInput(input: FailoverInput, _protocol?: string | null) {
  const enabled = !!input.failoverEnabled;
  const targets: Array<{ targetIp: string; targetPort: number }> = [];
  if (enabled) {
    for (const target of input.failoverTargets || []) {
      const targetIp = String(target.targetIp || "").trim();
      const targetPort = Number(target.targetPort || 0);
      if (!targetIp && !targetPort) continue;
      if (!targetIp || !targetPort) throw new Error("远程地址需要同时填写地址和端口");
      const parsed = strictFailoverTargetSchema.safeParse({ targetIp, targetPort });
      if (!parsed.success) throw new Error("远程地址或端口格式不正确");
      targets.push(parsed.data);
      if (targets.length >= MAX_FAILOVER_TARGETS) break;
    }
  }
  if (enabled && targets.length === 0) throw new Error("多地址负载模式至少需要配置 2 个远程地址");
  return {
    failoverEnabled: enabled,
    failoverStrategy: input.failoverStrategy || "fallback",
    failoverTargets: enabled ? JSON.stringify(targets) : null,
    failoverSeconds: input.failoverSeconds ?? 60,
    recoverSeconds: input.recoverSeconds ?? 120,
    autoFailback: input.autoFailback ?? true,
  };
}

export function normalizeProxyProtocolInput(
  input: { proxyProtocolReceive?: boolean; proxyProtocolSend?: boolean; proxyProtocolExitReceive?: boolean; proxyProtocolExitSend?: boolean; proxyProtocolVersion?: number; failoverEnabled?: boolean },
  protocol?: string | null,
  forwardType?: string | null,
  isForwardChain?: boolean,
  options?: { clearUnsupported?: boolean; tunnelRoute?: boolean },
) {
  const clearUnsupported = options?.clearUnsupported ?? false;
  const protocolSupported = !protocol || protocol === "tcp" || protocol === "both";
  const forwardTypeSupported = forwardType === "gost" || forwardType === "realm";
  const canBase = !isForwardChain && protocolSupported;
  const receive = canBase && forwardTypeSupported && dbBool(input.proxyProtocolReceive);
  const send = canBase && forwardTypeSupported && dbBool(input.proxyProtocolSend);
  const canExit = canBase && !!options?.tunnelRoute && forwardType === "gost";
  const exitReceive = canExit && dbBool(input.proxyProtocolExitReceive);
  const exitSend = canExit && dbBool(input.proxyProtocolExitSend);
  const emptyProxy = { proxyProtocolReceive: false, proxyProtocolSend: false, proxyProtocolExitReceive: false, proxyProtocolExitSend: false, proxyProtocolVersion: 1 };
  const requestedAny = dbBool(input.proxyProtocolReceive) || dbBool(input.proxyProtocolSend) || dbBool(input.proxyProtocolExitReceive) || dbBool(input.proxyProtocolExitSend);
  if (!receive && !send && !exitReceive && !exitSend) {
    if (clearUnsupported || !requestedAny) return emptyProxy;
    if (protocol && protocol !== "tcp" && protocol !== "both") throw new Error("PROXY Protocol 仅支持 TCP 协议");
    if (!forwardTypeSupported) throw new Error("PROXY Protocol 仅支持 GOST 端口转发、GOST 隧道和自定义加密隧道");
    return emptyProxy;
  }
  return { proxyProtocolReceive: receive, proxyProtocolSend: send, proxyProtocolExitReceive: exitReceive, proxyProtocolExitSend: exitSend, proxyProtocolVersion: Number(input.proxyProtocolVersion) === 2 ? 2 : 1 };
}

export function normalizeTransportTuningInput(
  input: { tcpFastOpen?: boolean; zeroCopy?: boolean; udpOverTcp?: boolean; udpOverTcpPort?: number | null },
  protocol?: string | null,
  forwardType?: string | null,
  isForwardChain?: boolean,
  options?: { clearUnsupported?: boolean; tunnelRoute?: boolean; justforwardTunnel?: boolean },
) {
  const clearUnsupported = options?.clearUnsupported ?? false;
  const tcpSupported = !protocol || protocol === "tcp" || protocol === "both";
  const udpSupported = protocol === "udp" || protocol === "both";
  const canJustForward = !isForwardChain && forwardType === "gost" && !!options?.tunnelRoute && !!options?.justforwardTunnel;
  const fastOpenSupported = canJustForward && tcpSupported;
  const udpOverTcpSupported = canJustForward && udpSupported;
  const tcpFastOpen = fastOpenSupported && dbBool(input.tcpFastOpen);
  const udpOverTcp = udpOverTcpSupported && dbBool(input.udpOverTcp);
  if (dbBool(input.udpOverTcp) && !udpOverTcpSupported && !clearUnsupported) {
    if (!udpSupported) throw new Error("UDP 混淆仅支持 UDP 或 TCP+UDP 规则");
    throw new Error("UDP 混淆仅支持 JustForward 自定义加密隧道的 UDP/TCP+UDP 规则");
  }
  if (!tcpFastOpen && !udpOverTcp && !clearUnsupported) {
    if ((dbBool(input.tcpFastOpen) || dbBool(input.zeroCopy)) && !tcpSupported) throw new Error("TCP Fast Open 和 zero-copy 仅支持 TCP 协议");
    if (dbBool(input.tcpFastOpen) && !fastOpenSupported) throw new Error("当前转发方式不支持 TCP Fast Open");
    if (dbBool(input.zeroCopy)) throw new Error("当前转发方式不支持 zero-copy");
  }
  return { tcpFastOpen, zeroCopy: false, udpOverTcp, udpOverTcpPort: null };
}

function tunnelRuntimeOptionInput(tunnel: any | null | undefined) {
  if (!tunnel) return {};
  return {
    proxyProtocolReceive: dbBool(tunnel.proxyProtocolReceive),
    proxyProtocolSend: dbBool(tunnel.proxyProtocolSend),
    proxyProtocolExitReceive: dbBool(tunnel.proxyProtocolExitReceive),
    proxyProtocolExitSend: dbBool(tunnel.proxyProtocolExitSend),
    proxyProtocolVersion: Number(tunnel.proxyProtocolVersion) === 2 ? 2 : 1,
    tcpFastOpen: dbBool(tunnel.tcpFastOpen),
    zeroCopy: false,
    udpOverTcp: dbBool(tunnel.udpOverTcp),
    udpOverTcpPort: null,
  };
}

async function preferredSharedTunnelListenPort(tunnel: any, ruleId = 0, enabled = true) {
  if (!usesSharedTunnelPrimaryListener(tunnel)) return null;
  const tunnelId = Number(tunnel?.id || 0), listenPort = Number(tunnel?.listenPort || 0);
  if (tunnelId <= 0 || listenPort <= 0 || (!usesSharedGostTunnelListener(tunnel) && !dbBool(enabled, true))) return null;
  if (usesSharedGostTunnelListener(tunnel)) return listenPort;
  const activeIds = uniquePositiveIds(((await db.getForwardRulesByTunnel(tunnelId)) as any[])
    .filter((c) => c && !dbBool(c.isForwardGroupTemplate) && !dbBool(c.pendingDelete) && dbBool(c.isEnabled)
      && String(c.forwardType || "").trim().toLowerCase() === "gost" && (!ruleId || Number(c.id) !== ruleId))
    .map((c) => c.id));
  if (ruleId > 0) return Math.min(...activeIds, ruleId) === ruleId ? listenPort : null;
  return activeIds.length === 0 ? listenPort : null;
}

function lockedForwardTypeForGroup(group: any, fallback: unknown = "iptables") {
  if (String(group?.groupMode || "failover") !== "chain" && String(group?.groupType || "host") === "tunnel") return "gost";
  const parsed = forwardTypeSchema.safeParse(String(group?.forwardType || fallback || ""));
  return parsed.success ? parsed.data : "iptables";
}

async function forwardGroupTunnelMembersSupportMainBackup(group: any) {
  const tunnelMembers = (Array.isArray(group?.members) ? group.members : []).filter((m: any) => dbBool(m?.isEnabled, true) && Number(m?.tunnelId || 0) > 0);
  if (tunnelMembers.length === 0) return false;
  for (const member of tunnelMembers) {
    if (!isMainBackupGostTunnelMode((await db.getTunnelById(Number(member.tunnelId)) as any)?.mode)) return false;
  }
  return true;
}

function isFailoverHotUpdate(input: Record<string, unknown>, rule: any, nextHostId: number, nextTunnelId: number | null) {
  const watched = [
    "sourcePort", "targetIp", "targetPort", "forwardType", "protocol", "gostMode", "gostRelayHost", "gostRelayPort",
    "tunnelId", "tunnelExitPort", "hostId", ...FAILOVER_INPUT_KEYS,
  ];
  const changed = watched.filter((f) => input[f] !== undefined && input[f] !== rule?.[f]);
  if (changed.length === 0 || !dbBool(rule?.isEnabled) || !dbBool(rule?.isRunning) || !dbBool(rule?.failoverEnabled)) return false;
  if (input.failoverEnabled === false || String(input.forwardType ?? rule.forwardType) !== "gost" || String(input.protocol ?? rule.protocol) !== "tcp") return false;
  return Number(nextHostId) === Number(rule.hostId) && Number(nextTunnelId || 0) === Number(rule.tunnelId || 0) && changed.every((f) => FAILOVER_HOT_FIELDS.has(f));
}

export function requireMainBackupAllowed(options: {
  enabled?: boolean; protocol?: string | null; forwardType?: string | null; tunnelId?: number | null;
  tunnelMode?: string | null; isTunnelRoute?: boolean; isPortForwardGroup?: boolean; isAdmin: boolean;
}) {
  if (!options.enabled) return;
  if (!!options.isTunnelRoute || Number(options.tunnelId || 0) > 0) {
    if (options.tunnelMode !== undefined && !isMainBackupGostTunnelMode(options.tunnelMode)) throw new Error("当前隧道协议不支持多远程地址负载");
    return;
  }
  if (options.forwardType !== "gost" && options.forwardType !== "realm") {
    throw new Error("iptables / nftables / socat 仅支持单个远程地址，多地址负载请使用隧道转发或 GOST / Realm 端口转发");
  }
}

async function requireForwardAccessReady(userId: number, _options?: { allowTrafficBillingRecovery?: boolean }) {
  const check = await db.ensureUserForwardAccessReady(userId);
  if (!check.allowed) throw new Error(check.message || "转发权限已暂停，请联系管理员");
  return check.user || await db.getUserById(userId);
}

function requireForwardTypeAllowedForActor(actor: { role: string; allowedForwardTypes?: string | null }, forwardType: string) {
  if (actor.role === "admin" || actor.allowedForwardTypes == null) return;
  const allowed = new Set(actor.allowedForwardTypes.split(",").map((v) => v.trim()).filter(Boolean));
  if (!allowed.has(forwardType)) throw new Error(`您没有使用 ${forwardType} 转发方式的权限，请联系管理员`);
}

async function prepareDirectRuleRouteForActor(
  actor: { id: number; role: string; allowedForwardTypes?: string | null },
  input: { forwardType: string; tunnelId?: number | null; hostId?: number | null },
) {
  requireForwardTypeAllowedForActor(actor, input.forwardType);
  if (input.tunnelId && input.forwardType !== "gost") throw new Error("隧道转发必须使用已创建的隧道协议，请先创建隧道后再选择使用。");
  const tunnelId = input.forwardType === "gost" ? Number(input.tunnelId || 0) || null : null;
  const actorContext = { user: actor };
  let hostId = Number(input.hostId || 0);
  let selectedTunnelForRule: any = null;
  let isTrafficBillingRule = false;
  if (tunnelId) {
    const access = await requireTunnelUseOrTrafficBillingAccess(actorContext, tunnelId);
    selectedTunnelForRule = access.tunnel;
    isTrafficBillingRule = !!access.isTrafficBillingResource;
    if (!dbBool(selectedTunnelForRule.isEnabled)) throw new Error("所选隧道已停用");
    const entryHostId = Number(selectedTunnelForRule.entryHostId || 0);
    if (hostId > 0 && hostId !== entryHostId) throw new Error("所选隧道的入口 Agent 必须与规则所属主机一致");
    hostId = entryHostId;
  } else {
    if (!hostId) throw new Error("请选择所属主机");
    await requireHostUseAccess(actorContext, hostId);
  }
  const currentUser = actor.role !== "admin"
    ? await requireNonAdminActiveOwner(actor.id, false, "您的账户已到期，无法添加或启用规则")
    : await db.getUserById(actor.id);
  return { currentUser, hostId, tunnelId, selectedTunnelForRule, isTrafficBillingRule };
}

async function requireForwardGroupUseAccess(ctx: { user: { id: number; role: string } }, forwardGroupId: number) {
  if (ctx.user.role === "admin") return { isTrafficBillingResource: false };
  if (!await db.getForwardGroupById(forwardGroupId)) throw new Error("端口转发不存在");
  if (!await db.checkUserForwardGroupPermission(ctx.user.id, forwardGroupId)) throw new Error("无权使用该端口转发");
  return { isTrafficBillingResource: false };
}

async function assertRulePortWithinEntryPolicy(options: { hostId: number; sourcePort: number; tunnelId?: number | null; tunnel?: any }) {
  const port = Number(options.sourcePort || 0);
  if (!port) return;
  if (Number(options.tunnelId || 0) > 0) {
    const tunnel = options.tunnel || await db.getTunnelById(Number(options.tunnelId));
    const entryHosts = await db.getHostsByIds(await db.resolveTunnelEntryHostIds(tunnel, options.hostId));
    for (const entryHost of entryHosts as any[]) {
      const policy = combineHostPortPolicyWithRange(entryHost, (tunnel as any)?.portRangeStart, (tunnel as any)?.portRangeEnd);
      if (!isPortAllowedByPolicy(port, policy)) throw new Error(portPolicyErrorMessage(policy, `入口主机「${entryHost?.name || `#${entryHost?.id}`}」入口端口`));
    }
    return;
  }
  const policy = portPolicyFrom((await db.getHostById(Number(options.hostId))) as any);
  if (!isPortAllowedByPolicy(port, policy)) throw new Error(portPolicyErrorMessage(policy, "源端口"));
}

async function refreshPendingTemplateChildren(childRules: any[], reason: string) {
  for (const tunnelId of uniquePositiveIds(childRules.map((c) => c?.tunnelId))) {
    const tunnel = await db.getTunnelById(tunnelId);
    if (tunnel) await pushTunnelEndpointRefresh(tunnel, reason);
  }
  for (const hostId of uniquePositiveIds(childRules.map((c) => c?.hostId))) pushAgentRefresh(hostId, reason);
}

async function markTemplateChildrenPendingDelete(templateRuleId: number, reason: string, options: { deferRefresh?: boolean } = {}) {
  const childRules = await db.getForwardGroupChildRulesForTemplate(templateRuleId) as any[];
  for (const child of childRules) {
    await db.markForwardRulePendingDelete(Number(child.id));
    if (Number(child.tunnelId || 0) > 0) await db.updateTunnel(Number(child.tunnelId), { isRunning: false } as any);
  }
  if (!options.deferRefresh) await refreshPendingTemplateChildren(childRules, reason);
  return childRules;
}

export async function deleteForwardRuleForActor(actor: { id: number; role: string }, ruleId: number, options: { reasonPrefix?: string } = {}) {
  return withKeyedTaskLock(`rule:${ruleId}`, async () => {
    const rule = await requireOwnedEditableRule(actor, ruleId, "转发组成员规则由系统维护，不能直接删除");
    const reasonPrefix = String(options.reasonPrefix || "forward-rule").trim() || "forward-rule";
    if ((rule as any).isForwardGroupTemplate) {
      const childRules = await db.getForwardGroupChildRulesForTemplate(ruleId) as any[];
      for (const child of childRules) {
        await db.markForwardRulePendingDelete(Number(child.id));
        if (Number(child.tunnelId || 0) > 0) await stopAndRefreshTunnel(Number(child.tunnelId), `${reasonPrefix}-group-deleted`);
        pushAgentRefresh(Number(child.hostId), `${reasonPrefix}-group-deleted`);
      }
      await db.markForwardRulePendingDelete(Number(rule.id));
      await db.runForwardGroupFailover(Number((rule as any).forwardGroupId || 0));
      await db.finalizeForwardRuleDelete(ruleId);
      return { success: true, rule, childRules, chargedCents: 0, balanceAfterCents: null };
    }
    await db.markForwardRulePendingDelete(Number(rule.id));
    if ((rule as any).tunnelId) await stopAndRefreshTunnel((rule as any).tunnelId, `${reasonPrefix}-deleted`);
    pushAgentRefresh(rule.hostId, `${reasonPrefix}-deleted`);
    return { success: true, rule, childRules: [] as any[], chargedCents: 0, balanceAfterCents: null };
  });
}

export async function toggleForwardRuleForActor(
  actor: { id: number; role: string },
  ruleId: number,
  isEnabled: boolean,
  options: { reasonPrefix?: string; restartOnly?: boolean } = {},
) {
  return withKeyedTaskLock(`rule:${ruleId}`, async () => {
    const sourcePortReservations: HostPortReservation[] = [];
    try {
      const rule = await requireOwnedEditableRule(actor, ruleId, "转发组成员规则由系统维护，不能直接开关");
      if (options.restartOnly && !dbBool(rule.isEnabled)) return { success: true, rule, skipped: true };
      if ((rule as any).isForwardGroupTemplate) {
        const groupId = Number((rule as any).forwardGroupId || 0);
        if (isEnabled) {
          if (!groupId) throw new Error("转发组不存在");
          await assertForwardGroupAccessAndExpiry({ user: actor }, groupId, true, "账户已到期，请联系管理员后再启用规则");
          const group = await db.validateForwardGroupRuleConfig(groupId, { sourcePort: rule.sourcePort, protocol: (rule as any).protocol, excludeTemplateRuleId: rule.id });
          const isChain = (group as any).groupMode === "chain";
          const groupIsTunnel = !isChain && (group as any).groupType === "tunnel";
          const supportsFailover = groupIsTunnel ? await forwardGroupTunnelMembersSupportMainBackup(group) : true;
          requireMainBackupAllowed({
            enabled: isChain || (groupIsTunnel && !supportsFailover) ? false : (rule as any).failoverEnabled,
            protocol: (rule as any).protocol,
            forwardType: groupIsTunnel ? "gost" : (rule as any).forwardType,
            isTunnelRoute: groupIsTunnel,
            isPortForwardGroup: (group as any).groupMode === "port",
            isAdmin: actor.role === "admin",
          });
        }
        await db.withForwardGroupSyncTransaction(
          groupId,
          () => isEnabled ? db.updateForwardRule(ruleId, { isEnabled: true, isRunning: false, ...ENABLE_CLEAR_FLAGS } as any) : db.toggleForwardRule(ruleId, false),
          { preserveRuntime: true, templateRuleId: ruleId },
        );
        if (options.restartOnly) {
          const children = await db.getForwardGroupChildRulesForTemplate(ruleId) as any[];
          const childIds = children.filter((c) => dbBool(c.isEnabled) && !dbBool(c.pendingDelete)).map((c) => Number(c.id));
          await db.markForwardGroupRulesSyncPending(childIds);
          await db.markForwardRulesNotRunning(childIds);
          await refreshPendingTemplateChildren(children, "forward-rule-restarted");
        }
        await db.runForwardGroupFailover(groupId, { skipRuleSync: true });
        return { success: true, rule };
      }

      if (isEnabled) await requireRuleProtocolEnabled(rule);
      const reasonPrefix = String(options.reasonPrefix || "forward-rule").trim() || "forward-rule";
      const toggleTunnel = (rule as any).tunnelId ? await db.getTunnelById((rule as any).tunnelId) : null;
      if (isEnabled) {
        requireMainBackupAllowed({
          enabled: (rule as any).failoverEnabled, protocol: (rule as any).protocol, forwardType: (rule as any).forwardType,
          tunnelId: (rule as any).tunnelId, tunnelMode: toggleTunnel?.mode, isAdmin: actor.role === "admin",
        });
        await assertRulePortWithinEntryPolicy({ hostId: Number(rule.hostId), sourcePort: Number(rule.sourcePort), tunnelId: Number((rule as any).tunnelId || 0) || null });
        if (actor.role !== "admin") {
          const activeTunnelId = Number((rule as any).tunnelId || 0);
          const resourceAccess = activeTunnelId
            ? await requireTunnelUseOrTrafficBillingAccess({ user: actor }, activeTunnelId)
            : await requireHostUseAccess({ user: actor }, rule.hostId);
          await requireNonAdminActiveOwner(actor.id, !!resourceAccess.isTrafficBillingResource, "账户已到期，请联系管理员后再启用规则");
        }
        const entryHostIds = toggleTunnel ? await db.resolveTunnelEntryHostIds(toggleTunnel, Number(rule.hostId)) : [Number(rule.hostId)];
        for (const entryHostId of entryHostIds) {
          const res = await reserveSpecificHostPort({
            hostId: entryHostId, port: Number(rule.sourcePort), protocol: (rule as any).protocol,
            isUsed: (port) => db.isPortUsedOnHost(entryHostId, port, Number(rule.id), (rule as any).protocol, undefined, false),
          });
          if (!res) throw new Error(`端口 ${rule.sourcePort} 已被占用，请更换端口后再启用`);
          sourcePortReservations.push(res);
        }
        await db.updateForwardRule(ruleId, { isEnabled: true, isRunning: false, ...ENABLE_CLEAR_FLAGS } as any);
      } else {
        await db.toggleForwardRule(ruleId, false);
      }
      if (toggleTunnel) await stopAndRefreshTunnel((rule as any).tunnelId, `${reasonPrefix}-toggled`, toggleTunnel);
      pushAgentRefresh(Number(rule.hostId), `${reasonPrefix}-${isEnabled ? "enabled" : "disabled"}`);
      return { success: true, rule };
    } finally {
      releaseHostPortReservations(sourcePortReservations);
    }
  });
}

export async function createDirectForwardRuleForActor(
  actor: { id: number; role: string; allowedForwardTypes?: string | null },
  input: any,
  options: { reasonPrefix?: string } = {},
) {
  assertNoUnsupportedExitProxyProtocol(input);
  await assertRuleTargetAllowedForActor(actor, input.targetIp, input.failoverTargets);
  const { currentUser, hostId, tunnelId, selectedTunnelForRule, isTrafficBillingRule } = await prepareDirectRuleRouteForActor(actor, input);
  requireMainBackupAllowed({
    enabled: input.failoverEnabled, protocol: input.protocol, forwardType: input.forwardType,
    tunnelId, tunnelMode: selectedTunnelForRule?.mode, isAdmin: actor.role === "admin",
  });
  await requireRuleProtocolEnabled({ forwardType: input.forwardType, tunnelId }, selectedTunnelForRule);
  if (!isTrafficBillingRule && Number((currentUser as any)?.trafficLimit || 0) > 0 && Number((currentUser as any)?.trafficUsed || 0) >= Number((currentUser as any)?.trafficLimit || 0)) {
    throw new Error("您的流量已用完，无法添加规则");
  }
  const host = await db.getHostById(hostId);
  if (!host) throw new Error("主机不存在");
  const entryHostIds = selectedTunnelForRule ? await db.resolveTunnelEntryHostIds(selectedTunnelForRule, hostId) : [hostId];
  const entryHosts = entryHostIds.length > 1 ? await db.getHostsByIds(entryHostIds) : [host];
  const entryHostById = new Map<number, any>((entryHosts as any[]).map((h) => [Number(h.id), h]));

  let sourcePort = Number(input.sourcePort || 0);
  const entryPortReservations: HostPortReservation[] = [];
  let tunnelExitPortReservation: HostPortReservation | null = null;
  let quotaReservation: RuleQuotaReservation | null = null;
  try {
    if (sourcePort === 0) {
      const allocated = await reserveRandomEntryPortForHosts({
        hostId, entryHostIds, entryHosts,
        rangeStart: selectedTunnelForRule ? (selectedTunnelForRule as any).portRangeStart : null,
        rangeEnd: selectedTunnelForRule ? (selectedTunnelForRule as any).portRangeEnd : null,
        protocol: input.protocol,
        singleErrMsg: "该主机端口区间内已无可用端口",
        multiErrMsg: "所有入口主机共同端口区间内已无可用端口",
      });
      entryPortReservations.push(...allocated.reservations);
      sourcePort = allocated.port;
    } else {
      await assertRulePortWithinEntryPolicy({ hostId, sourcePort, tunnelId, tunnel: selectedTunnelForRule });
      for (const ehid of entryHostIds) {
        const res = tryReserveHostPort(ehid, sourcePort, input.protocol);
        if (!res) throw new Error(`端口 ${sourcePort} 正在被其他请求分配，请稍后重试`);
        entryPortReservations.push(res);
        if (await db.isPortUsedOnHost(ehid, sourcePort, undefined, input.protocol)) {
          throw new Error(`端口 ${sourcePort} 在入口主机「${entryHostById.get(ehid)?.name || `#${ehid}`}」已被其他规则占用`);
        }
      }
    }

    quotaReservation = await reserveQuotaIfNonAdmin(actor, currentUser);
    let tunnelExitPort: number | null = null;
    assertNoDirectSelfForwardLoop({ host, sourcePort, targetIp: input.targetIp, targetPort: input.targetPort, tunnelId });
    if (tunnelId) {
      if (!dbBool(selectedTunnelForRule.isEnabled)) throw new Error("所选隧道已停用");
      if (Number(selectedTunnelForRule.entryHostId) !== hostId) throw new Error("所选隧道的入口 Agent 必须与规则所属主机一致");
      resolveEffectiveTunnelProtocol(selectedTunnelForRule, input.protocol);
      if (tunnelRuleNeedsExitPort(selectedTunnelForRule)) {
        const exitAlloc = await acquireRuleTunnelExitPort(selectedTunnelForRule, { ruleId: 0, isEnabled: input.isEnabled !== false });
        tunnelExitPortReservation = exitAlloc.reservation;
        tunnelExitPort = exitAlloc.port;
      }
    }
    const runtimeForwardType = tunnelId && selectedTunnelForRule ? (isRealmTunnelMode(selectedTunnelForRule.mode) ? "realm" : "gost") : input.forwardType;
    const effectiveProtocol = resolveEffectiveTunnelProtocol(tunnelId ? selectedTunnelForRule : null, input.protocol);
    const runtimeOptionInput = tunnelId ? tunnelRuntimeOptionInput(selectedTunnelForRule) : input;
    const id = await db.createForwardRule({
      ...input,
      forwardType: tunnelId ? "gost" : input.forwardType,
      protocol: effectiveProtocol,
      ...normalizeFailoverInput(input, effectiveProtocol),
      ...normalizeProxyProtocolInput(runtimeOptionInput, effectiveProtocol, runtimeForwardType, false, { tunnelRoute: !!tunnelId, clearUnsupported: !!tunnelId }),
      ...normalizeTransportTuningInput(runtimeOptionInput, effectiveProtocol, runtimeForwardType, false, {
        tunnelRoute: !!tunnelId, justforwardTunnel: String(selectedTunnelForRule?.mode || "").toLowerCase() === "justforward", clearUnsupported: !!tunnelId,
      }),
      telegramErrorNotifyEnabled: !!input.telegramErrorNotifyEnabled,
      ...NO_PROTOCOL_BLOCKS,
      sourcePort, hostId,
      targetIp: String(input.targetIp || "").trim(),
      ...DIRECT_GOST_RESET_FIELDS,
      tunnelId, tunnelExitPort,
      userId: actor.id,
    });
    await quotaReservation?.release();
    quotaReservation = null;
    if (tunnelId) {
      const tunnel = await db.getTunnelById(tunnelId);
      tunnelExitPortReservation?.release();
      tunnelExitPortReservation = null;
      if (tunnel) await db.reconcileForwardRuleTunnelExits({ ...input, id, hostId, tunnelExitPort, sourcePort, tunnelId }, tunnel);
      await stopAndRefreshTunnel(tunnelId, `${options.reasonPrefix || "forward-rule"}-created`, tunnel);
    } else {
      pushAgentRefresh(hostId, `${options.reasonPrefix || "forward-rule"}-created`);
    }
    return { id, sourcePort };
  } finally {
    await quotaReservation?.release();
    tunnelExitPortReservation?.release();
    releaseHostPortReservations(entryPortReservations);
  }
}

export const crudRulesRouter = router({
  create: protectedProcedure
    .input(z.object({
      ...ruleLimitInputShape,
      ...commonRuleOptionalShape,
      userId: z.number().int().positive().optional(),
      name: z.string().min(1).max(128),
      forwardType: forwardTypeSchema.default("iptables"),
      protocol: protocolSchema.default("both"),
      gostMode: z.enum(["direct"]).default("direct"),
      sourcePort: z.number().int().min(0).max(65535),
      targetIp: targetHostSchema,
      targetPort: z.number().int().min(1).max(65535),
      isEnabled: z.boolean().optional().default(true),
      telegramErrorNotifyEnabled: z.boolean().optional().default(false),
    }))
    .use(async ({ input, next }) => {
      const result = await next();
      if (result.ok && (hasRuleLimitInput(input) || (input as any).adminManaged)) await reconcileRuleLimits([Number((result.data as any).id)], true);
      return result;
    })
    .mutation(async ({ input, ctx }) => {
      assertNoUnsupportedExitProxyProtocol(input);
      validateRuleLimitInput(ctx.user.role, input);
      await validateRuleRateLimitTargets(input);
      if (ctx.user.role === "admin" && (hasRuleLimitInput(input) || (input.userId && input.userId !== ctx.user.id))) {
        Object.assign(input, { adminManaged: true });
      }
      ctx = { ...ctx, user: await resolveRuleOperationOwner(ctx.user, input.userId) };
      await assertRuleTargetAllowedForActor(ctx.user, input.targetIp, input.failoverTargets);
      if (!input.forwardGroupId) return createDirectForwardRuleForActor(ctx.user, input);

      const forwardGroupId = Number(input.forwardGroupId);
      return withKeyedTaskLock(`forward-group:${forwardGroupId}`, async () => {
        const groupReservations: HostPortReservation[] = [];
        let quotaReservation: RuleQuotaReservation | null = null;
        try {
          await assertForwardGroupAccessAndExpiry(ctx, forwardGroupId, true, "您的账户已到期，无法添加规则");
          const currentUser = await db.getUserById(ctx.user.id);
          const portAlloc = await reserveForwardGroupEntryPort(forwardGroupId, input.protocol, { requestedPort: input.sourcePort });
          const sourcePort = portAlloc.port;
          groupReservations.push(...portAlloc.reservations);
          const group = await db.validateForwardGroupRuleConfig(forwardGroupId, { sourcePort, protocol: input.protocol });
          const isForwardChain = (group as any).groupMode === "chain";
          const isPortGroup = (group as any).groupMode === "port";
          const hostId = await db.getForwardGroupDefaultHostId(forwardGroupId);
          const forwardType = lockedForwardTypeForGroup(group, input.forwardType);
          requireForwardTypeAllowedForActor(ctx.user, forwardType);
          const groupIsTunnel = !isForwardChain && (group as any).groupType === "tunnel";
          if (!isForwardChain && !groupIsTunnel) await assertNoForwardGroupSelfForwardLoop(forwardGroupId, sourcePort, input.targetIp, input.targetPort);
          const groupTunnelSupportsFailover = groupIsTunnel ? await forwardGroupTunnelMembersSupportMainBackup(group) : true;
          const createFailoverEnabled = !isForwardChain && (forwardType === "gost" || forwardType === "realm") && (!groupIsTunnel || groupTunnelSupportsFailover)
            ? input.failoverEnabled : false;
          requireMainBackupAllowed({
            enabled: createFailoverEnabled, protocol: input.protocol, forwardType,
            isTunnelRoute: groupIsTunnel, isPortForwardGroup: isPortGroup, isAdmin: ctx.user.role === "admin",
          });
          quotaReservation = await reserveQuotaIfNonAdmin(ctx.user, currentUser);
          await requireRuleProtocolEnabled({ forwardType, tunnelId: null });
          const id = await db.withForwardGroupSyncTransaction(
            forwardGroupId,
            () => db.createForwardRule({
              ...ruleLimitPatch(input),
              hostId, name: input.name, forwardType, protocol: input.protocol,
              ...DIRECT_GOST_RESET_FIELDS, tunnelId: null, tunnelExitPort: null,
              forwardGroupId, forwardGroupRuleId: null, forwardGroupMemberId: null, isForwardGroupTemplate: true,
              sourcePort, targetIp: String(input.targetIp || "").trim(), targetPort: input.targetPort,
              isEnabled: input.isEnabled, telegramErrorNotifyEnabled: !!input.telegramErrorNotifyEnabled,
              ...NO_PROTOCOL_BLOCKS,
              ...normalizeProxyProtocolInput(input, input.protocol, forwardType, isForwardChain, { tunnelRoute: groupIsTunnel, clearUnsupported: true }),
              ...normalizeTransportTuningInput(input, input.protocol, forwardType, isForwardChain, { tunnelRoute: groupIsTunnel, justforwardTunnel: false, clearUnsupported: true }),
              ...normalizeFailoverInput({ ...input, failoverEnabled: createFailoverEnabled, failoverTargets: createFailoverEnabled ? input.failoverTargets : [] }, input.protocol),
              isRunning: false, userId: ctx.user.id,
            } as any),
            (templateRuleId) => ({ preserveRuntime: true, templateRuleId }),
          );
          await quotaReservation?.release();
          quotaReservation = null;
          await db.runForwardGroupFailover(forwardGroupId, { skipRuleSync: true });
          return { id, sourcePort };
        } finally {
          await quotaReservation?.release();
          releaseHostPortReservations(groupReservations);
        }
      });
    }),
  update: protectedProcedure
    .input(z.object({
      ...ruleLimitInputShape,
      ...commonRuleOptionalShape,
      id: z.number(),
      name: z.string().min(1).max(128).optional(),
      forwardType: forwardTypeSchema.optional(),
      protocol: protocolSchema.optional(),
      gostMode: z.enum(["direct"]).optional(),
      tunnelExitPort: z.number().int().min(1).max(65535).nullable().optional(),
      sourcePort: z.number().int().min(0).max(65535).optional(),
      targetIp: targetHostSchema.optional(),
      targetPort: z.number().int().min(1).max(65535).optional(),
      telegramErrorNotifyEnabled: z.boolean().optional(),
      isEnabled: z.boolean().optional(),
    }))
    .use(async ({ input, next }) => {
      const result = await next();
      if (result.ok && hasRuleLimitInput(input)) await reconcileRuleLimits([input.id], true);
      return result;
    })
    .mutation(async ({ input, ctx }) => withKeyedTaskLock(`rule:${input.id}`, async () => {
      assertNoUnsupportedExitProxyProtocol(input);
      await assertRuleTargetAllowedForActor(ctx.user, input.targetIp, input.failoverTargets);
      const heldReservations: HostPortReservation[] = [];
      let tunnelExitPortReservationForUpdate: HostPortReservation | null = null;
      let tunnelExitPortReservationForConversion: HostPortReservation | null = null;

      const reserveRulePort = async (hostId: number, port: number, protocol: "tcp" | "udp" | "both", excludeRuleIds: number | number[]) => {
        const existing = heldReservations.find((r) => r.hostId === Number(hostId) && r.port === Number(port) && r.protocol === protocol);
        if (existing) return existing;
        const res = await reserveSpecificHostPort({
          hostId, port, protocol,
          isUsed: (candidate) => db.isPortUsedOnHost(hostId, candidate, excludeRuleIds, protocol, undefined, false),
        });
        if (res) heldReservations.push(res);
        return res;
      };
      const reserveRulePortAcrossHosts = async (hostIds: number[], port: number, protocol: "tcp" | "udp" | "both", excludeRuleIds: number | number[]) => {
        const reservations: HostPortReservation[] = [];
        for (const hid of uniquePositiveIds(hostIds)) {
          const res = await reserveRulePort(hid, port, protocol, excludeRuleIds);
          if (!res) return null;
          reservations.push(res);
        }
        return reservations;
      };
      const reserveForwardGroupEntryPorts = async (groupId: number, port: number, protocol: "tcp" | "udp" | "both", excludeRuleIds: number[]) => {
        const outcomes = await Promise.allSettled((await db.getForwardGroupRuleEntryHostIds(groupId)).map((hid) => reserveRulePort(hid, port, protocol, excludeRuleIds)));
        const failed = outcomes.find((o): o is PromiseRejectedResult => o.status === "rejected");
        if (failed) throw failed.reason;
        if (outcomes.some((o) => o.status === "fulfilled" && !o.value)) {
          throw new Error(`Port ${port} is already used or being allocated on a forward-group entry host`);
        }
      };

      try {
        const rule = await db.getForwardRuleById(input.id);
        if (!rule || dbBool((rule as any).pendingDelete)) throw new TRPCError({ code: "NOT_FOUND", message: "规则不存在或已删除" });
        validateRuleLimitInput(ctx.user.role, input, rule);
        if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN", message: "无权操作此规则" });
        assertRuleWritable(ctx.user, rule);
        if (ctx.user.role === "admin" && (isAdminManagedRule(rule) || hasRuleLimitInput(input))) Object.assign(input, { adminManaged: true });
        await validateRuleRateLimitTargets({ ...rule, ...input });
        if ((rule as any).forwardGroupRuleId) throw new Error("转发组成员规则由系统维护，不能直接修改");

        if (input.sourcePort === 0) {
          const nextProtocol = input.protocol ?? (rule as any).protocol;
          const childRules = (rule as any).isForwardGroupTemplate ? await db.getForwardGroupChildRulesForTemplate(Number(rule.id)) : [];
          const excludeRuleIds = uniquePositiveIds([rule.id, ...(childRules as any[]).map((c) => c.id)]);
          const nextForwardGroupId = input.forwardGroupId !== undefined ? Number(input.forwardGroupId || 0) : ((rule as any).isForwardGroupTemplate ? Number((rule as any).forwardGroupId || 0) : 0);
          if (nextForwardGroupId > 0) {
            if (ctx.user.role !== "admin") await requireForwardGroupUseAccess(ctx, nextForwardGroupId);
            const alloc = await reserveForwardGroupEntryPort(nextForwardGroupId, nextProtocol, { excludeTemplateRuleId: Number(rule.id), excludeRuleIds });
            heldReservations.push(...alloc.reservations);
            input.sourcePort = alloc.port;
          } else {
            const { nextTunnelId } = resolveDirectRouteSelection(rule, input);
            let nextHostId = Number(input.hostId ?? (rule as any).hostId);
            let entryHostIds = [nextHostId];
            let rangeStart: number | null | undefined, rangeEnd: number | null | undefined;
            if (nextTunnelId) {
              const { tunnel } = await requireTunnelUseOrTrafficBillingAccess(ctx, nextTunnelId);
              nextHostId = Number((tunnel as any).entryHostId || 0);
              entryHostIds = await db.resolveTunnelEntryHostIds(tunnel, nextHostId);
              rangeStart = (tunnel as any).portRangeStart;
              rangeEnd = (tunnel as any).portRangeEnd;
            } else {
              await requireHostUseAccess(ctx, nextHostId);
            }
            const allocated = await reserveRandomEntryPortForHosts({
              hostId: nextHostId, entryHostIds, rangeStart, rangeEnd, protocol: nextProtocol,
              excludeRuleIds, excludeRuleExitPorts: false, maxAttempts: 256,
              singleErrMsg: "入口 Agent 端口区间内已无可用端口",
              multiErrMsg: "隧道所有入口主机端口区间内已无共同可用端口",
            });
            heldReservations.push(...allocated.reservations);
            input.sourcePort = allocated.port;
          }
        }

        if ((rule as any).isForwardGroupTemplate) {
          const groupId = Number((rule as any).forwardGroupId || 0);
          if (input.forwardGroupId === null) {
            if (!groupId) throw new Error("Forward group does not exist");
            const childRules = await db.getForwardGroupChildRulesForTemplate(input.id);
            const excludeRuleIds = uniquePositiveIds([rule.id, ...(childRules as any[]).map((c) => c.id)]);
            const nextForwardType = input.forwardType ?? (rule as any).forwardType;
            const requestedTunnelId = nextForwardType === "gost" ? Number(input.tunnelId !== undefined ? input.tunnelId : (rule as any).tunnelId) || null : null;
            const route = await prepareDirectRuleRouteForActor(
              { id: ctx.user.id, role: ctx.user.role, allowedForwardTypes: (ctx.user as any).allowedForwardTypes },
              { forwardType: nextForwardType, tunnelId: requestedTunnelId, hostId: input.hostId !== undefined ? Number(input.hostId) : (requestedTunnelId ? null : Number((rule as any).hostId)) },
            );
            const { tunnelId: nextTunnelId, selectedTunnelForRule, hostId: nextHostId } = route;
            const nextProtocol = resolveEffectiveTunnelProtocol(nextTunnelId ? selectedTunnelForRule : null, input.protocol ?? (rule as any).protocol);
            const nextSourcePort = Number(input.sourcePort ?? (rule as any).sourcePort);
            requireMainBackupAllowed({ enabled: false, protocol: nextProtocol, forwardType: nextForwardType, tunnelId: nextTunnelId, isAdmin: ctx.user.role === "admin" });
            await requireRuleProtocolEnabled({ ...rule, forwardType: nextForwardType, tunnelId: nextTunnelId }, selectedTunnelForRule);
            await assertRulePortWithinEntryPolicy({ hostId: nextHostId, sourcePort: nextSourcePort, tunnelId: nextTunnelId, tunnel: selectedTunnelForRule });
            const conversionEntryHostIds = selectedTunnelForRule ? await db.resolveTunnelEntryHostIds(selectedTunnelForRule, nextHostId) : [nextHostId];
            if (!await reserveRulePortAcrossHosts(conversionEntryHostIds, nextSourcePort, nextProtocol, excludeRuleIds)) {
              throw new Error(`Port ${nextSourcePort} is already used or being allocated`);
            }
            if (!nextTunnelId) {
              assertNoDirectSelfForwardLoop({
                host: await db.getHostById(nextHostId), sourcePort: nextSourcePort,
                targetIp: input.targetIp ?? (rule as any).targetIp, targetPort: Number(input.targetPort ?? (rule as any).targetPort), tunnelId: null,
              });
            }
            let tunnelExitPort: number | null = null;
            if (nextTunnelId && tunnelRuleNeedsExitPort(selectedTunnelForRule)) {
              const exitAlloc = await acquireRuleTunnelExitPort(selectedTunnelForRule, {
                ruleId: Number(rule.id),
                isEnabled: input.isEnabled !== undefined ? dbBool(input.isEnabled) : dbBool((rule as any).isEnabled),
                currentPort: Number((rule as any).tunnelExitPort || 0),
                excludeRuleIds,
                noListenerMsg: "Tunnel exit agent has no available listener port",
                noPortMsg: "Tunnel exit agent has no available port",
              });
              tunnelExitPortReservationForConversion = exitAlloc.reservation;
              tunnelExitPort = exitAlloc.port;
            }
            const runtimeFwd = nextTunnelId && selectedTunnelForRule ? (isRealmTunnelMode(selectedTunnelForRule.mode) ? "realm" : "gost") : nextForwardType;
            const optInput = nextTunnelId ? tunnelRuntimeOptionInput(selectedTunnelForRule) : {};
            const data: any = {
              ...ruleLimitPatch(input),
              name: input.name ?? (rule as any).name, hostId: nextHostId, forwardType: nextForwardType, protocol: nextProtocol,
              ...DIRECT_GOST_RESET_FIELDS, tunnelId: nextTunnelId, tunnelExitPort, ...NO_GROUP_FIELDS,
              sourcePort: nextSourcePort, targetIp: String(input.targetIp ?? (rule as any).targetIp ?? "").trim(),
              targetPort: Number(input.targetPort ?? (rule as any).targetPort),
              telegramErrorNotifyEnabled: input.telegramErrorNotifyEnabled ?? (rule as any).telegramErrorNotifyEnabled,
              ...NO_PROTOCOL_BLOCKS,
              ...normalizeProxyProtocolInput(optInput, nextProtocol, runtimeFwd, false, { clearUnsupported: true, tunnelRoute: !!nextTunnelId }),
              ...normalizeTransportTuningInput(optInput, nextProtocol, runtimeFwd, false, {
                clearUnsupported: true, tunnelRoute: !!nextTunnelId, justforwardTunnel: String(selectedTunnelForRule?.mode || "").toLowerCase() === "justforward",
              }),
              ...normalizeFailoverInput({ failoverEnabled: false, failoverTargets: [] }, nextProtocol),
              isEnabled: input.isEnabled !== undefined ? dbBool(input.isEnabled) : dbBool((rule as any).isEnabled),
              isRunning: false, pendingDelete: false,
            };
            if (dbBool(data.isEnabled)) Object.assign(data, ENABLE_CLEAR_FLAGS);
            await db.updateForwardRule(input.id, data);
            tunnelExitPortReservationForConversion?.release();
            tunnelExitPortReservationForConversion = null;
            if (nextTunnelId && selectedTunnelForRule) {
              await db.reconcileForwardRuleTunnelExits({ ...rule, ...data, id: input.id, tunnelId: nextTunnelId, tunnelExitPort }, selectedTunnelForRule);
              await db.updateTunnel(nextTunnelId, { isRunning: false } as any);
            } else {
              await db.clearForwardRuleTunnelExits(input.id);
            }
            const retiredChildren = await markTemplateChildrenPendingDelete(input.id, "forward-group-rule-converted", { deferRefresh: true });
            await refreshPendingTemplateChildren(retiredChildren, "forward-group-rule-converted");
            if (nextTunnelId && selectedTunnelForRule) await pushTunnelEndpointRefresh(selectedTunnelForRule, "forward-group-rule-converted");
            else pushAgentRefresh(nextHostId, "forward-group-rule-converted");
            await db.runForwardGroupFailover(groupId);
            return { success: true, reset: true, sourcePort: nextSourcePort };
          }

          if (!groupId) throw new Error("转发组不存在");
          const activeGroupId = input.forwardGroupId === undefined ? groupId : Number(input.forwardGroupId || 0);
          if (!activeGroupId) throw new Error("转发组不存在");
          const groupChanged = activeGroupId !== groupId;
          const nextEnabled = input.isEnabled !== undefined ? dbBool(input.isEnabled) : dbBool((rule as any).isEnabled);
          await assertForwardGroupAccessAndExpiry(ctx, activeGroupId, nextEnabled, "套餐已到期，请续费后再启用规则");
          const group = await db.validateForwardGroupRuleConfig(activeGroupId, {
            sourcePort: input.sourcePort ?? rule.sourcePort, protocol: input.protocol ?? (rule as any).protocol, excludeTemplateRuleId: rule.id,
          });
          const isForwardChain = (group as any).groupMode === "chain";
          const isPortGroup = (group as any).groupMode === "port";
          const nextForwardType = lockedForwardTypeForGroup(group, input.forwardType ?? (rule as any).forwardType);
          if (groupChanged || String(nextForwardType) !== String((rule as any).forwardType)) requireForwardTypeAllowedForActor(ctx.user, nextForwardType);
          const nextProtocol = input.protocol ?? (rule as any).protocol;
          const childRules = await db.getForwardGroupChildRulesForTemplate(input.id);
          await reserveForwardGroupEntryPorts(activeGroupId, Number(input.sourcePort ?? (rule as any).sourcePort), nextProtocol, uniquePositiveIds([rule.id, ...(childRules as any[]).map((c) => c.id)]));
          const groupIsTunnel = !isForwardChain && (group as any).groupType === "tunnel";
          const groupTunnelSupportsFailover = groupIsTunnel ? await forwardGroupTunnelMembersSupportMainBackup(group) : true;
          const groupSupportsFailover = !isForwardChain && (nextForwardType === "gost" || nextForwardType === "realm") && (!groupIsTunnel || groupTunnelSupportsFailover);
          const nextMainBackupEnabled = groupChanged ? false : (groupSupportsFailover ? input.failoverEnabled ?? (rule as any).failoverEnabled : false);
          requireMainBackupAllowed({
            enabled: nextMainBackupEnabled, protocol: nextProtocol, forwardType: nextForwardType,
            isTunnelRoute: groupIsTunnel, isPortForwardGroup: isPortGroup, isAdmin: ctx.user.role === "admin",
          });
          await requireRuleProtocolEnabled({ ...rule, forwardType: nextForwardType, tunnelId: null });
          const activeHostId = await db.getForwardGroupDefaultHostId(activeGroupId);
          if (!isForwardChain && !groupIsTunnel) {
            await assertNoForwardGroupSelfForwardLoop(activeGroupId, Number(input.sourcePort ?? (rule as any).sourcePort), input.targetIp ?? (rule as any).targetIp, Number(input.targetPort ?? (rule as any).targetPort));
          }
          const optSource = groupChanged ? {} : { ...rule, ...input };
          const data: any = {
            ...input,
            ...(groupChanged || isForwardChain || isPortGroup || !nextMainBackupEnabled || hasAnyDefinedKey(input, FAILOVER_INPUT_KEYS)
              ? normalizeFailoverInput({
                failoverEnabled: nextMainBackupEnabled,
                failoverStrategy: groupChanged ? "fallback" : input.failoverStrategy ?? (rule as any).failoverStrategy ?? "fallback",
                failoverTargets: nextMainBackupEnabled && !groupChanged ? (input.failoverTargets ?? parseFailoverTargets((rule as any).failoverTargets)) : [],
                failoverSeconds: groupChanged ? 60 : input.failoverSeconds ?? (rule as any).failoverSeconds,
                recoverSeconds: groupChanged ? 120 : input.recoverSeconds ?? (rule as any).recoverSeconds,
                autoFailback: groupChanged ? true : input.autoFailback ?? (rule as any).autoFailback,
              }, nextProtocol)
              : {}),
            ...(input.targetIp !== undefined ? { targetIp: String(input.targetIp).trim() } : {}),
            forwardType: nextForwardType,
            ...normalizeProxyProtocolInput(optSource, nextProtocol, nextForwardType, isForwardChain, { clearUnsupported: true, tunnelRoute: groupIsTunnel }),
            ...normalizeTransportTuningInput(optSource, nextProtocol, nextForwardType, isForwardChain, { clearUnsupported: true, tunnelRoute: groupIsTunnel, justforwardTunnel: false }),
            ...DIRECT_GOST_RESET_FIELDS, tunnelId: null, tunnelExitPort: null,
            hostId: activeHostId, forwardGroupId: activeGroupId, forwardGroupRuleId: null, forwardGroupMemberId: null, isForwardGroupTemplate: true,
          };
          delete data.id;
          stripProtocolBlocks(data);
          const keyFieldChanged = TEMPLATE_WATCHED_FIELDS.some((f) => data[f] !== undefined && data[f] !== (rule as any)[f]);
          if (dbBool(data.isEnabled)) Object.assign(data, ENABLE_CLEAR_FLAGS);
          if (keyFieldChanged || groupChanged || data.isEnabled !== undefined) data.isRunning = false;
          if (!groupChanged) {
            await db.withForwardGroupSyncTransaction(activeGroupId, () => db.updateForwardRule(input.id, data), { preserveRuntime: true, templateRuleId: input.id });
          } else {
            await markTemplateChildrenPendingDelete(input.id, "forward-group-rule-route-changed");
            await db.updateForwardRule(input.id, data);
            await db.syncForwardGroupRules(groupId, { preserveRuntime: true });
            await db.runForwardGroupFailover(groupId, { skipRuleSync: true });
            await db.syncForwardGroupTemplateRule(input.id);
          }
          await db.runForwardGroupFailover(activeGroupId, { skipRuleSync: true });
          return { success: true, reset: keyFieldChanged || groupChanged, sourcePort: Number(data.sourcePort ?? rule.sourcePort) };
        }

        if (input.forwardGroupId !== undefined && input.forwardGroupId !== null) {
          const groupId = Number(input.forwardGroupId);
          const sourcePort = Number(input.sourcePort ?? (rule as any).sourcePort);
          if (!groupId) throw new Error("请选择转发链或转发组");
          const nextEnabled = input.isEnabled !== undefined ? dbBool(input.isEnabled) : dbBool((rule as any).isEnabled);
          await assertForwardGroupAccessAndExpiry(ctx, groupId, nextEnabled, "套餐已到期，请续费后再启用规则");
          const group = await db.validateForwardGroupRuleConfig(groupId, { sourcePort, protocol: input.protocol ?? (rule as any).protocol, excludeTemplateRuleId: rule.id });
          const isForwardChain = (group as any).groupMode === "chain";
          const groupIsTunnel = !isForwardChain && (group as any).groupType === "tunnel";
          const nextForwardType = lockedForwardTypeForGroup(group, input.forwardType ?? (rule as any).forwardType);
          requireForwardTypeAllowedForActor(ctx.user, nextForwardType);
          const nextProtocol = input.protocol ?? (rule as any).protocol;
          await reserveForwardGroupEntryPorts(groupId, sourcePort, nextProtocol, [Number(rule.id)]);
          requireMainBackupAllowed({ enabled: false, protocol: nextProtocol, forwardType: nextForwardType, isTunnelRoute: groupIsTunnel, isAdmin: ctx.user.role === "admin" });
          await requireRuleProtocolEnabled({ ...rule, forwardType: nextForwardType, tunnelId: null });
          const hostId = await db.getForwardGroupDefaultHostId(groupId);
          if (!isForwardChain && !groupIsTunnel) {
            await assertNoForwardGroupSelfForwardLoop(groupId, sourcePort, input.targetIp ?? (rule as any).targetIp, Number(input.targetPort ?? (rule as any).targetPort));
          }
          const data: any = {
            name: input.name ?? (rule as any).name, ...ruleLimitPatch(input), hostId, forwardType: nextForwardType, protocol: nextProtocol,
            ...DIRECT_GOST_RESET_FIELDS, tunnelId: null, tunnelExitPort: null,
            forwardGroupId: groupId, forwardGroupRuleId: null, forwardGroupMemberId: null, isForwardGroupTemplate: true,
            sourcePort, targetIp: String(input.targetIp ?? (rule as any).targetIp ?? "").trim(), targetPort: Number(input.targetPort ?? (rule as any).targetPort),
            telegramErrorNotifyEnabled: input.telegramErrorNotifyEnabled ?? (rule as any).telegramErrorNotifyEnabled,
            ...NO_PROTOCOL_BLOCKS,
            ...normalizeProxyProtocolInput({}, nextProtocol, nextForwardType, isForwardChain, { clearUnsupported: true, tunnelRoute: groupIsTunnel }),
            ...normalizeTransportTuningInput({}, nextProtocol, nextForwardType, isForwardChain, { clearUnsupported: true, tunnelRoute: groupIsTunnel, justforwardTunnel: false }),
            ...normalizeFailoverInput({ failoverEnabled: false, failoverTargets: [] }, nextProtocol),
            isEnabled: nextEnabled, isRunning: false, pendingDelete: false,
          };
          if (dbBool(data.isEnabled)) Object.assign(data, ENABLE_CLEAR_FLAGS);
          await db.updateForwardRule(input.id, data);
          await db.clearForwardRuleTunnelExits(input.id);
          if ((rule as any).tunnelId) await stopAndRefreshTunnel((rule as any).tunnelId, "forward-rule-route-changed");
          else if (Number((rule as any).hostId || 0) > 0) pushAgentRefresh(Number((rule as any).hostId), "forward-rule-route-changed");
          await db.syncForwardGroupTemplateRule(input.id);
          await db.runForwardGroupFailover(groupId, { skipRuleSync: true });
          return { success: true, reset: true, sourcePort };
        }

        const { nextForwardType: nextForwardTypeForRule, nextTunnelId: nextTunnelIdForRule } = resolveDirectRouteSelection(rule, input);
        let selectedTunnelForRule: any = null;
        let nextHostIdForRule = Number(input.hostId ?? rule.hostId);
        if (nextTunnelIdForRule) {
          const access = await requireTunnelUseOrTrafficBillingAccess(ctx, nextTunnelIdForRule);
          selectedTunnelForRule = access.tunnel;
          if (!dbBool(selectedTunnelForRule.isEnabled)) throw new Error("Selected tunnel is disabled");
          nextHostIdForRule = Number(selectedTunnelForRule.entryHostId);
          if (ctx.user.role !== "admin" && String(selectedTunnelForRule.mode).toLowerCase() === "justforward") {
            const owner = await requireForwardAccessReady(ctx.user.id, { allowTrafficBillingRecovery: !!access.isTrafficBillingResource });
            if (!(owner as any)?.canAddRules) throw new Error("No permission to use custom encrypted tunnels");
          }
        }
        const routeChanged = String(nextForwardTypeForRule) !== String((rule as any).forwardType) || Number(nextTunnelIdForRule || 0) !== Number((rule as any).tunnelId || 0);
        if (routeChanged || Number(nextHostIdForRule) !== Number((rule as any).hostId)) requireForwardTypeAllowedForActor(ctx.user, nextForwardTypeForRule);
        await requireRuleProtocolEnabled({ ...rule, forwardType: nextForwardTypeForRule, tunnelId: nextTunnelIdForRule }, selectedTunnelForRule);
        const requestedMainBackup = input.failoverEnabled ?? (rule as any).failoverEnabled;
        const nextProtocolForRule = input.protocol ?? (rule as any).protocol;
        const nextMainBackupEnabled = !routeChanged && (nextProtocolForRule === "tcp" || nextProtocolForRule === "both") && (nextForwardTypeForRule === "gost" || nextForwardTypeForRule === "realm")
          ? requestedMainBackup : false;
        requireMainBackupAllowed({
          enabled: nextMainBackupEnabled, protocol: nextProtocolForRule, forwardType: nextForwardTypeForRule,
          tunnelId: nextTunnelIdForRule, tunnelMode: selectedTunnelForRule?.mode, isAdmin: ctx.user.role === "admin",
        });
        const nextRuleEnabled = input.isEnabled !== undefined ? dbBool(input.isEnabled) : dbBool((rule as any).isEnabled);
        if (!nextTunnelIdForRule) await requireHostUseAccess(ctx, nextHostIdForRule);
        if (nextRuleEnabled && ctx.user.role !== "admin") {
          const resourceAccess = nextTunnelIdForRule
            ? await requireTunnelUseOrTrafficBillingAccess(ctx, nextTunnelIdForRule)
            : await requireHostUseAccess(ctx, nextHostIdForRule);
          await requireNonAdminActiveOwner(ctx.user.id, !!resourceAccess.isTrafficBillingResource, "套餐已到期，请续费后再启用规则");
        }

        const nextSourcePortForRule = input.sourcePort ?? rule.sourcePort;
        if (!nextTunnelIdForRule) {
          assertNoDirectSelfForwardLoop({
            host: await db.getHostById(nextHostIdForRule), sourcePort: nextSourcePortForRule,
            targetIp: input.targetIp ?? (rule as any).targetIp, targetPort: Number(input.targetPort ?? (rule as any).targetPort), tunnelId: null,
          });
        }
        const entryHostIdsForRule = selectedTunnelForRule ? await db.resolveTunnelEntryHostIds(selectedTunnelForRule, nextHostIdForRule) : [nextHostIdForRule];
        const shouldCheckSourcePort = input.sourcePort !== undefined || input.protocol !== undefined
          || Number(nextHostIdForRule) !== Number(rule.hostId) || Number(nextTunnelIdForRule || 0) !== Number((rule as any).tunnelId || 0);
        if (shouldCheckSourcePort) {
          await assertRulePortWithinEntryPolicy({ hostId: nextHostIdForRule, sourcePort: nextSourcePortForRule, tunnelId: nextTunnelIdForRule, tunnel: selectedTunnelForRule });
          if (!await reserveRulePortAcrossHosts(entryHostIdsForRule, nextSourcePortForRule, nextProtocolForRule, rule.id)) {
            throw new Error(`端口 ${nextSourcePortForRule} 已被其他规则占用`);
          }
        }

        const { id, ...data } = input as any;
        stripProtocolBlocks(data);
        data.hostId = nextHostIdForRule;
        if (nextTunnelIdForRule && (data.forwardType ?? rule.forwardType) !== "gost") data.forwardType = "gost";
        if (input.targetIp !== undefined) data.targetIp = String(input.targetIp).trim();
        if (hasAnyDefinedKey(input, FAILOVER_INPUT_KEYS) || routeChanged || nextMainBackupEnabled !== requestedMainBackup) {
          Object.assign(data, normalizeFailoverInput({
            failoverEnabled: nextMainBackupEnabled,
            failoverStrategy: routeChanged ? "fallback" : input.failoverStrategy ?? (rule as any).failoverStrategy ?? "fallback",
            failoverTargets: nextMainBackupEnabled && !routeChanged ? (input.failoverTargets ?? parseFailoverTargets((rule as any).failoverTargets)) : [],
            failoverSeconds: routeChanged ? 60 : input.failoverSeconds ?? (rule as any).failoverSeconds,
            recoverSeconds: routeChanged ? 120 : input.recoverSeconds ?? (rule as any).recoverSeconds,
            autoFailback: routeChanged ? true : input.autoFailback ?? (rule as any).autoFailback,
          }, nextProtocolForRule));
        }
        const runtimeSource = routeChanged ? {} : nextTunnelIdForRule && selectedTunnelForRule ? tunnelRuntimeOptionInput(selectedTunnelForRule) : mergeDefined(rule as any, input as any);
        if (hasAnyDefinedKey(input, [...PROXY_PROTOCOL_INPUT_KEYS, ...TRANSPORT_TUNING_INPUT_KEYS]) || input.protocol !== undefined || input.forwardType !== undefined || input.failoverEnabled !== undefined || routeChanged) {
          Object.assign(data, normalizeProxyProtocolInput({ ...runtimeSource, failoverEnabled: nextMainBackupEnabled }, nextProtocolForRule, nextForwardTypeForRule, false, { clearUnsupported: true, tunnelRoute: !!nextTunnelIdForRule }));
        }
        if (hasAnyDefinedKey(input, TRANSPORT_TUNING_INPUT_KEYS) || input.protocol !== undefined || input.forwardType !== undefined || routeChanged) {
          Object.assign(data, normalizeTransportTuningInput(runtimeSource, nextProtocolForRule, nextForwardTypeForRule, false, {
            clearUnsupported: true, tunnelRoute: !!nextTunnelIdForRule, justforwardTunnel: String(selectedTunnelForRule?.mode || "").toLowerCase() === "justforward",
          }));
        }
        Object.assign(data, DIRECT_GOST_RESET_FIELDS);
        if ((data.forwardType ?? rule.forwardType) !== "gost") {
          data.tunnelId = null;
          data.tunnelExitPort = null;
          if ((data.forwardType ?? rule.forwardType) !== "realm") { data.proxyProtocolReceive = false; data.proxyProtocolSend = false; }
          data.proxyProtocolExitReceive = false;
          data.proxyProtocolExitSend = false;
          if (!data.proxyProtocolReceive && !data.proxyProtocolSend) data.proxyProtocolVersion = 1;
        } else {
          const nextTunnelId = data.tunnelId !== undefined ? data.tunnelId : (rule as any).tunnelId;
          if (nextTunnelId) {
            const tunnel = selectedTunnelForRule ?? (await requireTunnelUseOrTrafficBillingAccess(ctx, nextTunnelId)).tunnel;
            if (!dbBool(tunnel.isEnabled)) throw new Error("所选隧道已停用");
            if (Number(tunnel.entryHostId) !== Number(nextHostIdForRule)) throw new Error("所选隧道的入口 Agent 必须与规则所属主机一致");
            const resolvedProto = resolveEffectiveTunnelProtocol(tunnel, data.protocol ?? (rule as any).protocol);
            if (resolvedProto !== (data.protocol ?? (rule as any).protocol)) data.protocol = resolvedProto;
            const sameTunnel = Number(nextTunnelId) === Number((rule as any).tunnelId || 0);
            const existingExitPort = Number((rule as any).tunnelExitPort || 0);
            if (!tunnelRuleNeedsExitPort(tunnel)) {
              data.tunnelExitPort = null;
            } else if (!nextRuleEnabled && sameTunnel && !routeChanged && existingExitPort > 0) {
              data.tunnelExitPort = existingExitPort;
            } else {
              const exitAlloc = await acquireRuleTunnelExitPort(tunnel, {
                ruleId: Number(rule.id), isEnabled: nextRuleEnabled, currentPort: sameTunnel ? existingExitPort : 0, excludeRuleIds: [Number(rule.id)],
              });
              tunnelExitPortReservationForUpdate = exitAlloc.reservation;
              data.tunnelExitPort = exitAlloc.port;
            }
          } else {
            data.tunnelExitPort = null;
          }
        }
        if (dbBool(data.isEnabled)) {
          const sourcePort = Number(data.sourcePort ?? rule.sourcePort);
          await assertRulePortWithinEntryPolicy({ hostId: nextHostIdForRule, sourcePort, tunnelId: nextTunnelIdForRule, tunnel: selectedTunnelForRule });
          if (!await reserveRulePortAcrossHosts(entryHostIdsForRule, sourcePort, nextProtocolForRule, rule.id)) {
            throw new Error(`端口 ${sourcePort} 已被占用，请更换端口后再启用`);
          }
          Object.assign(data, ENABLE_CLEAR_FLAGS);
        }
        const keyFieldChanged = DIRECT_WATCHED_FIELDS.some((f) => data[f] !== undefined && data[f] !== (rule as any)[f]);
        const failoverHotUpdate = keyFieldChanged && isFailoverHotUpdate(data, rule, nextHostIdForRule, nextTunnelIdForRule);
        const oldHostId = Number(rule.hostId);
        if (keyFieldChanged && !failoverHotUpdate) data.isRunning = false;
        await db.updateForwardRule(id, data);
        tunnelExitPortReservationForUpdate?.release();
        tunnelExitPortReservationForUpdate = null;
        if ((data.forwardType ?? rule.forwardType) === "gost" && Number(nextTunnelIdForRule || 0) > 0) {
          const activeTunnelId = Number(nextTunnelIdForRule);
          const tunnel = selectedTunnelForRule ?? await db.getTunnelById(activeTunnelId);
          if (tunnel) await db.reconcileForwardRuleTunnelExits({ ...rule, ...data, id, tunnelId: activeTunnelId, tunnelExitPort: data.tunnelExitPort ?? (rule as any).tunnelExitPort }, tunnel);
        } else {
          await db.clearForwardRuleTunnelExits(id);
        }
        if (keyFieldChanged) {
          if (!failoverHotUpdate) {
            for (const tid of uniquePositiveIds([rule.tunnelId, nextTunnelIdForRule])) {
              await stopAndRefreshTunnel(tid, "forward-rule-updated", undefined, { urgent: true });
            }
          }
          if (oldHostId !== Number(nextHostIdForRule)) {
            pushAgentRefresh(oldHostId, "forward-rule-updated-old-host", { urgent: true });
            pushAgentRefresh(Number(nextHostIdForRule), "forward-rule-updated-new-host", { urgent: true });
          } else if (!nextTunnelIdForRule) {
            pushAgentRefresh(Number(nextHostIdForRule), "forward-rule-updated", { urgent: true });
          } else if (failoverHotUpdate) {
            const tunnel = await db.getTunnelById(nextTunnelIdForRule);
            if (tunnel) await pushTunnelEndpointRefresh(tunnel, "forward-rule-failover-hot-update");
            else pushAgentRefresh(Number(nextHostIdForRule), "forward-rule-failover-hot-update");
          }
        }
        return { success: true, reset: keyFieldChanged && !failoverHotUpdate, hotUpdated: failoverHotUpdate, sourcePort: Number(data.sourcePort ?? rule.sourcePort) };
      } finally {
        tunnelExitPortReservationForUpdate?.release();
        tunnelExitPortReservationForConversion?.release();
        releaseHostPortReservations(heldReservations);
      }
    })),
  delete: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(({ input, ctx }) => deleteForwardRuleForActor(ctx.user, input.id)),
  deleteBatch: protectedProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(500) }))
    .mutation(async ({ input, ctx }) => {
      const ids = Array.from(new Set(input.ids.map(Number)));
      const results = await mapWithConcurrency(ids, 8, async (id) => {
        try {
          await deleteForwardRuleForActor(ctx.user, id, { reasonPrefix: "batch-forward-rule" });
          return { id, success: true as const };
        } catch (error) {
          return { id, success: false as const, error: error instanceof Error ? error.message : String(error || "删除失败") };
        }
      });
      const deletedIds = results.filter((item) => item.success).map((item) => item.id);
      const failures = results.filter((item): item is Extract<typeof item, { success: false }> => !item.success);
      return { success: failures.length === 0, requested: ids.length, deletedIds, failures };
    }),
  toggle: protectedProcedure
    .input(z.object({ id: z.number(), isEnabled: z.boolean() }))
    .mutation(({ input, ctx }) => toggleForwardRuleForActor(ctx.user, input.id, input.isEnabled)),
  restart: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(({ input, ctx }) => toggleForwardRuleForActor(ctx.user, input.id, true, { restartOnly: true, reasonPrefix: "forward-rule-restart" })),
});
