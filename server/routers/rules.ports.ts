import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import { resolveRuleOperationOwner } from "../ruleOperationOwner";
import { MissingPortForwardToolError } from "../portForwardToolPreflight";
import * as db from "../db";
import { requireHostUseAccess, requireRuleAccess, requireTunnelUseOrTrafficBillingAccess } from "./helpers";
import { combineHostPortPolicyWithRange, combinePortPolicies, describePortPolicy, isPortAllowedByPolicy, pickAvailablePort, portPolicyErrorMessage, portPolicyFrom } from "../portPolicy";
import { reservedHostPorts } from "../portReservations";
import { isHostPortExternallyOccupied } from "../hostOccupiedPorts";

const randomPortInputSchema = z.object({
  userId: z.number().int().positive().optional(),
  hostId: z.number().optional(),
  tunnelId: z.number().nullable().optional(),
  forwardGroupId: z.number().optional(),
  excludeRuleId: z.number().optional(),
  excludePort: z.number().int().min(0).max(65535).optional(),
  protocol: z.enum(["tcp", "udp", "both"]).optional().default("both"),
});

async function requireForwardGroupPortAccess(ctx: { user: { id: number; role: string } }, forwardGroupId: number) {
  if (ctx.user.role !== "admin" && !(await db.checkUserForwardGroupPermission(ctx.user.id, forwardGroupId))) {
    throw new Error("无权使用该端口转发");
  }
}

async function resolveExcludeRuleIds(excludeRuleId?: number) {
  if (!excludeRuleId) return [];
  const children = (await db.getForwardGroupChildRulesForTemplate(excludeRuleId)) as any[];
  return [excludeRuleId, ...children.map((rule: any) => Number(rule.id))];
}

async function resolveHostOrTunnelPortScope(ctx: { user: { id: number; role: string } }, hostId: number, tunnelId?: number | null, loadEntryHosts = true) {
  const hostById = new Map<number, any>();
  if (tunnelId) {
    const { tunnel } = await requireTunnelUseOrTrafficBillingAccess(ctx, tunnelId);
    const checkHostIds = await db.resolveTunnelEntryHostIds(tunnel);
    if (!checkHostIds.includes(hostId)) throw new Error("隧道入口主机与规则主机不一致");
    const rangeStart = (tunnel as any).portRangeStart, rangeEnd = (tunnel as any).portRangeEnd;
    if (!loadEntryHosts && checkHostIds.length <= 1) return { checkHostIds, hostById, rangeStart, rangeEnd, policy: portPolicyFrom(null) };
    const entryHosts = await db.getHostsByIds(checkHostIds);
    for (const h of entryHosts) hostById.set(Number(h.id), h);
    const policy = combinePortPolicies(...entryHosts.map((h) => combineHostPortPolicyWithRange(h as any, rangeStart, rangeEnd)));
    return { checkHostIds, hostById, rangeStart, rangeEnd, policy };
  }
  const { host } = await requireHostUseAccess(ctx, hostId);
  hostById.set(hostId, host);
  return { checkHostIds: [hostId], hostById, rangeStart: undefined as number | null | undefined, rangeEnd: undefined as number | null | undefined, policy: portPolicyFrom(host as any) };
}

export const portsRulesRouter = router({
  effectivePortPolicy: protectedProcedure
    .input(z.object({
      userId: z.number().int().positive().optional(),
      hostId: z.number().int().positive().optional(),
      forwardGroupId: z.number().int().positive().optional(),
      tunnelId: z.number().int().positive().nullable().optional(),
    }).refine((i) => !!i.hostId !== !!i.forwardGroupId, { message: "请选择一个主机、隧道或端口转发" }))
    .query(async ({ input, ctx }) => {
      ctx = { ...ctx, user: await resolveRuleOperationOwner(ctx.user, input.userId) };
      if (input.forwardGroupId) {
        await requireForwardGroupPortAccess(ctx, input.forwardGroupId);
        return { rangeText: describePortPolicy(await db.getForwardGroupEntryPortPolicy(input.forwardGroupId)) };
      }
      const { policy } = await resolveHostOrTunnelPortScope(ctx, Number(input.hostId), input.tunnelId);
      return { rangeText: describePortPolicy(policy) };
    }),

  checkPort: protectedProcedure
    .input(z.object({
      userId: z.number().int().positive().optional(),
      hostId: z.number().int().positive().optional(),
      forwardGroupId: z.number().int().positive().optional(),
      tunnelId: z.number().nullable().optional(),
      sourcePort: z.number().int().min(1).max(65535),
      excludeRuleId: z.number().optional(),
      protocol: z.enum(["tcp", "udp", "both"]).optional().default("both"),
    }).refine((i) => !!i.hostId !== !!i.forwardGroupId, { message: "请选择一个主机、隧道或端口转发" }))
    .query(async ({ input, ctx }): Promise<{ used: boolean; reason?: string; configurationError?: string }> => {
      ctx = { ...ctx, user: await resolveRuleOperationOwner(ctx.user, input.userId) };
      if (input.excludeRuleId) await requireRuleAccess(ctx, input.excludeRuleId);
      if (input.forwardGroupId) {
        await requireForwardGroupPortAccess(ctx, input.forwardGroupId);
        try {
          await db.validateForwardGroupRuleConfig(input.forwardGroupId, { sourcePort: input.sourcePort, protocol: input.protocol, excludeTemplateRuleId: input.excludeRuleId });
          return { used: false };
        } catch (error) {
          if (error instanceof MissingPortForwardToolError) return { used: false, configurationError: error.message };
          const reason = error instanceof Error ? error.message : "";
          return { used: true, ...(reason ? { reason } : {}) };
        }
      }

      const { checkHostIds, hostById, policy } = await resolveHostOrTunnelPortScope(ctx, Number(input.hostId), input.tunnelId);
      if (!isPortAllowedByPolicy(input.sourcePort, policy)) return { used: true, reason: portPolicyErrorMessage(policy) };
      const excludeRuleIds = await resolveExcludeRuleIds(input.excludeRuleId);
      for (const hid of checkHostIds) {
        if (!(await db.isPortUsedOnHost(hid, input.sourcePort, excludeRuleIds, input.protocol, undefined, false))) continue;
        const ext = isHostPortExternallyOccupied(hid, input.sourcePort, input.protocol);
        if (checkHostIds.length > 1) {
          const name = hostById.get(hid)?.name || `#${hid}`;
          return { used: true, reason: `入口主机 ${name} 的端口 ${input.sourcePort} 已被${ext ? "主机上的其他服务或 Agent " : ""}占用` };
        }
        return ext ? { used: true, reason: `端口 ${input.sourcePort} 已被主机上的其他服务或 Agent 占用` } : { used: true };
      }
      return { used: false };
    }),

  randomPort: protectedProcedure
    .input(randomPortInputSchema)
    .query(async ({ input, ctx }) => {
      ctx = { ...ctx, user: await resolveRuleOperationOwner(ctx.user, input.userId) };
      if (input.excludeRuleId) await requireRuleAccess(ctx, input.excludeRuleId);
      const excludePorts = input.excludePort ? [input.excludePort] : undefined;
      if (input.forwardGroupId) {
        await requireForwardGroupPortAccess(ctx, input.forwardGroupId);
        const port = await db.findAvailableForwardGroupPort(input.forwardGroupId, input.excludeRuleId, null, input.protocol, [], { sequential: false, preferExcludePorts: excludePorts });
        if (!port) throw new Error("端口转发入口端口区间内已无可用端口");
        return { port };
      }
      if (!input.hostId) throw new Error("请选择主机");
      const { checkHostIds, rangeStart, rangeEnd, policy } = await resolveHostOrTunnelPortScope(ctx, input.hostId, input.tunnelId, false);
      const excludeRuleIds = await resolveExcludeRuleIds(input.excludeRuleId);
      if (checkHostIds.length <= 1) {
        const port = await db.findAvailablePort(input.hostId, rangeStart, rangeEnd, input.protocol, [], excludeRuleIds, [], { sequential: false, excludePorts });
        if (!port) throw new Error("该主机端口区间内已无可用端口");
        return { port };
      }
      if (policy.denyAll) throw new Error("所有入口主机的共同端口区间内已无可用端口");
      const usedSets = await Promise.all(checkHostIds.map((hid) => db.getUsedPortsOnHost(hid, excludeRuleIds, input.protocol, undefined, false)));
      const unionUsed = new Set<number>();
      for (const s of usedSets) for (const p of s) unionUsed.add(p);
      for (const hid of checkHostIds) for (const p of reservedHostPorts(hid, input.protocol)) unionUsed.add(p);
      const picked = (excludePorts?.length ? pickAvailablePort(policy, new Set([...unionUsed, ...excludePorts]), { start: 10000, end: 65535 }, { sequential: false }) : null)
        ?? pickAvailablePort(policy, unionUsed, { start: 10000, end: 65535 }, { sequential: false });
      if (!picked) throw new Error("所有入口主机的共同端口区间内已无可用端口");
      return { port: picked };
    }),
});
