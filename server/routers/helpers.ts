import { TRPCError } from "@trpc/server";
import * as db from "../db";
import { pushAgentRefresh, requestHostTcping } from "../agentEvents";
import { appendPanelLog } from "../_core/panelLogger";
import { clearTunnelRuntimeStatus } from "../tunnelRuntimeStatus";
import { tunnelLatencyProbeSourceHostIds } from "../tunnelLatencyDetails";
import { clearTunnelAutoHopLatencyState } from "../tunnelAutoLatencyState";
import { clearTunnelMultiEntryLatencyState } from "../tunnelMultiEntryLatencyState";

export function ensureAdminOrSelf(ctx: { user: { id: number; role: string } }, userId: number) {
  if (ctx.user.role !== "admin" && ctx.user.id !== userId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "无权访问该用户的数据" });
  }
}

export async function requireHostAccess(ctx: { user: { id: number; role: string } }, hostId: number) {
  const host = await db.getHostById(hostId);
  if (!host) throw new TRPCError({ code: "NOT_FOUND", message: "主机不存在" });
  if (ctx.user.role !== "admin" && host.userId !== ctx.user.id) {
    const hasPermission = await db.checkUserHostPermission(ctx.user.id, host.id);
    if (!hasPermission) throw new TRPCError({ code: "FORBIDDEN", message: "无权访问该主机" });
  }
  return host;
}

/** Same ownership/direct/active-plan checks as requireHostAccess, in batches.
 * Always read live permissions; physical metric caches must not cache access. */
export async function requireHostsAccess(ctx: { user: { id: number; role: string } }, hostIds: number[]) {
  const ids = Array.from(new Set(hostIds));
  if (!ids.length) return [];
  const hosts = await db.getHostsByIds(ids);
  const byId = new Map(hosts.map(host => [host.id, host]));
  for (const id of ids) if (!byId.has(id)) throw new TRPCError({ code: "NOT_FOUND", message: "主机不存在" });
  const shared = ctx.user.role === "admin" ? [] : hosts.filter(host => host.userId !== ctx.user.id);
  if (shared.length) {
    let allowed = new Set(await db.getUserAllowedHostIds(ctx.user.id));
    if (shared.some(host => !allowed.has(host.id))) {
      allowed = new Set(await db.getUserEffectiveAllowedHostIds(ctx.user.id));
    }
    if (shared.some(host => !allowed.has(host.id))) throw new TRPCError({ code: "FORBIDDEN", message: "无权访问该主机" });
  }
  return ids.map(id => byId.get(id)!);
}

export async function requireRuleAccess(ctx: { user: { id: number; role: string } }, ruleId: number) {
  const rule = await db.getForwardRuleById(ruleId);
  if (!rule) throw new TRPCError({ code: "NOT_FOUND", message: "规则不存在" });
  if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) {
    throw new TRPCError({ code: "FORBIDDEN", message: "无权访问该规则" });
  }
  return rule;
}

export async function requireTunnelAccess(ctx: { user: { id: number; role: string } }, tunnelId: number) {
  const tunnel = await db.getTunnelById(tunnelId);
  if (!tunnel) throw new TRPCError({ code: "NOT_FOUND", message: "隧道不存在" });
  if (ctx.user.role !== "admin" && tunnel.userId !== ctx.user.id) {
    throw new TRPCError({ code: "FORBIDDEN", message: "无权访问该隧道" });
  }
  return tunnel;
}

export async function requireTunnelUseAccess(ctx: { user: { id: number; role: string } }, tunnelId: number) {
  const tunnel = await db.getTunnelById(tunnelId);
  if (!tunnel) throw new TRPCError({ code: "NOT_FOUND", message: "隧道不存在" });
  if (ctx.user.role !== "admin" && tunnel.userId !== ctx.user.id) {
    const hasPermission = await db.checkUserTunnelPermission(ctx.user.id, tunnel.id);
    if (!hasPermission) throw new TRPCError({ code: "FORBIDDEN", message: "无权使用该隧道" });
  }
  return tunnel;
}

export async function requireTrafficBillingAccessIfConfigured(
  _ctx: { user: { id: number; role: string } },
  _resourceType: "host" | "tunnel" | "forward_group",
  _resourceId: number,
) {
  return false;
}

export async function requireHostUseAccess(ctx: { user: { id: number; role: string } }, hostId: number) {
  const host = await db.getHostById(hostId);
  if (!host) throw new TRPCError({ code: "NOT_FOUND", message: "主机不存在" });
  if (ctx.user.role !== "admin" && host.userId !== ctx.user.id) {
    const hasPermission = await db.checkUserHostPermission(ctx.user.id, host.id);
    if (!hasPermission) throw new TRPCError({ code: "FORBIDDEN", message: "您没有使用该主机的权限，请联系管理员授权" });
  }
  return { host, isTrafficBillingResource: false };
}

export async function requireTunnelUseOrTrafficBillingAccess(ctx: { user: { id: number; role: string } }, tunnelId: number) {
  const tunnel = await db.getTunnelById(tunnelId);
  if (!tunnel) throw new TRPCError({ code: "NOT_FOUND", message: "隧道不存在" });
  if (ctx.user.role !== "admin" && tunnel.connectionDirection === "reverse") {
    throw new TRPCError({ code: "FORBIDDEN", message: "反向隧道仅管理员可用" });
  }
  if (ctx.user.role !== "admin" && tunnel.userId !== ctx.user.id) {
    const hasPermission = await db.checkUserTunnelPermission(ctx.user.id, tunnel.id);
    if (!hasPermission) throw new TRPCError({ code: "FORBIDDEN", message: "无权使用该隧道" });
  }
  return { tunnel, isTrafficBillingResource: false };
}

export async function pushTunnelEndpointRefresh(
  tunnel: any,
  reason: string,
  options?: { urgent?: boolean; forceTcping?: boolean; refreshMode?: "runtime" | "probe" },
) {
  // A measurement request must not invalidate a healthy runtime and schedule
  // redundant applies ahead of the very probe it is waiting for. Configuration
  // refreshes retain the existing invalidation path by default.
  const probeOnly = options?.refreshMode === "probe";
  const forceTcping = probeOnly || options?.forceTcping === true;
  if (tunnel?.id && !probeOnly) clearTunnelRuntimeStatus(Number(tunnel.id));
  const hopRows = tunnel?.id ? await db.getTunnelHops(Number(tunnel.id)) : [];
  const extraExitRows = tunnel?.id ? await db.getTunnelExitNodes(Number(tunnel.id)) : [];
  const hopHostIds = Array.isArray(hopRows)
    ? hopRows.map((hop: any) => Number(hop.hostId)).filter((id: number) => Number.isFinite(id) && id > 0)
    : [];
  const extraExitHostIds = Array.isArray(extraExitRows)
    ? extraExitRows.map((exit: any) => Number(exit.hostId)).filter((id: number) => Number.isFinite(id) && id > 0)
    : [];
  let entryHostIds = [Number(tunnel?.entryHostId)].filter((id) => Number.isFinite(id) && id > 0);
  const entryGroupId = Number(tunnel?.entryGroupId || 0);
  if (entryGroupId > 0) {
    const entryGroup = await db.getForwardGroupById(entryGroupId) as any;
    const groupHostIds = entryGroup && entryGroup.isEnabled && String(entryGroup.groupMode || "") === "entry"
      ? (entryGroup.members || [])
        .filter((member: any) => member?.isEnabled !== false && member.memberType === "host")
        .map((member: any) => Number(member.hostId))
        .filter((id: number) => Number.isFinite(id) && id > 0)
      : [];
    if (groupHostIds.length > 0) entryHostIds = Array.from(new Set([...entryHostIds, ...groupHostIds]));
  }
  const hostIds = [
    ...(hopHostIds.length >= 3
    ? [...entryHostIds, ...hopHostIds]
    : [...entryHostIds, Number(tunnel.exitHostId)].filter((id) => Number.isFinite(id) && id > 0)),
    ...extraExitHostIds,
  ];
  const uniqueHostIds = Array.from(new Set(hostIds));
  const tcpingHostIds = forceTcping
    ? tunnelLatencyProbeSourceHostIds(entryHostIds, hopRows)
    : [];
  if (forceTcping) {
    clearTunnelAutoHopLatencyState(Number(tunnel?.id));
    clearTunnelMultiEntryLatencyState(Number(tunnel?.id));
  }
  for (const hostId of tcpingHostIds) requestHostTcping(hostId);
  const tunnelName = String(tunnel?.name || `隧道 #${tunnel?.id || "-"}`).trim();
  const pushed = uniqueHostIds.map((hostId) => ({
    hostId,
    pushed: pushAgentRefresh(hostId, `${reason}-host-${hostId}`, { urgent: options?.urgent === true }),
  }));
  const allPushed = pushed.every((item) => item.pushed);
  appendPanelLog(
    allPushed ? "info" : "warn",
    `[Tunnel] refresh tunnel=${tunnel.id} name=${tunnelName} reason=${reason} refreshMode=${probeOnly ? "probe" : "runtime"} urgent=${options?.urgent === true} forceTcping=${forceTcping} tcpingHosts=${tcpingHostIds.join(",") || "-"} entry=${Number(tunnel?.entryHostId || 0) || "-"} exit=${Number(tunnel?.exitHostId || 0) || "-"} loadBalance=${!!tunnel?.loadBalanceEnabled} hops=${hopHostIds.join("->") || "-"} extraExits=${extraExitHostIds.join(",") || "-"} hosts=${pushed.map((item) => `${item.hostId}:${item.pushed}`).join(",") || "-"}`,
  );
  const entryHostIdSet = new Set(entryHostIds);
  return {
    entryPushed: pushed.some((item) => entryHostIdSet.has(item.hostId) && item.pushed),
    exitPushed: pushed.some((item) => item.hostId === Number(tunnel.exitHostId) && item.pushed),
    hostPushed: pushed,
  };
}

export async function refreshUserForwardEndpoints(
  userId: number,
  reason: string,
  options: { urgent?: boolean; preserveOrdinaryRuntime?: boolean } = {},
) {
  const rules = [...await db.getForwardRulesForUserSync(userId)] as any[];
  if (options.preserveOrdinaryRuntime) {
    // Ordinary per-IP limits have their own firewall reconciliation. Only
    // existing tunnel implementations still require a runtime refresh.
    await db.markForwardRulesNotRunning(rules.filter(rule => rule.tunnelId).map(rule => Number(rule.id)));
  } else {
    await db.resetForwardRulesForUserSync(userId);
  }
  const hostIds = new Set<number>();
  const tunnelIds = new Set<number>();
  for (const rule of rules as any[]) {
    hostIds.add(Number(rule.hostId));
    if (rule.tunnelId) tunnelIds.add(Number(rule.tunnelId));
  }
  for (const hostId of hostIds) {
    if (hostId > 0) pushAgentRefresh(hostId, reason, { urgent: options.urgent === true });
  }
  for (const tunnelId of tunnelIds) {
    const tunnel = await db.getTunnelById(tunnelId);
    if (!tunnel) continue;
    await db.updateTunnel(tunnelId, { isRunning: false } as any);
    await pushTunnelEndpointRefresh(tunnel, reason, { urgent: options.urgent === true });
  }
}

export function maskToken(token: string) {
  if (!token) return "";
  if (token.length <= 12) return `${token.slice(0, 4)}...`;
  return `${token.slice(0, 8)}...${token.slice(-4)}`;
}
