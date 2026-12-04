import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import { resolveRuleOperationOwner } from "../ruleOperationOwner";
import { MissingPortForwardToolError } from "../portForwardToolPreflight";
import * as db from "../db";
import {
  requireHostUseAccess,
  requireRuleAccess,
  requireTunnelUseOrTrafficBillingAccess,
} from "./helpers";
import {
  combineHostPortPolicyWithRange,
  combinePortPolicies,
  describePortPolicy,
  isPortAllowedByPolicy,
  pickAvailablePort,
  portPolicyErrorMessage,
  portPolicyFrom,
} from "../portPolicy";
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
  if (ctx.user.role === "admin") return;
  const hasPermission = await db.checkUserForwardGroupPermission(ctx.user.id, forwardGroupId);
  if (!hasPermission) throw new Error("无权使用该端口转发");
}

export const portsRulesRouter = router({
  effectivePortPolicy: protectedProcedure
    .input(z.object({
      userId: z.number().int().positive().optional(),
      hostId: z.number().int().positive().optional(),
      forwardGroupId: z.number().int().positive().optional(),
      tunnelId: z.number().int().positive().nullable().optional(),
    }).refine(
      (input) => !!input.hostId !== !!input.forwardGroupId,
      { message: "请选择一个主机、隧道或端口转发" },
    ))
    .query(async ({ input, ctx }) => {
      ctx = { ...ctx, user: await resolveRuleOperationOwner(ctx.user, input.userId) };
      let policy;
      if (input.forwardGroupId) {
        await requireForwardGroupPortAccess(ctx, input.forwardGroupId);
        policy = await db.getForwardGroupEntryPortPolicy(input.forwardGroupId);
      } else {
        const hostId = Number(input.hostId);
        if (input.tunnelId) {
          const { tunnel } = await requireTunnelUseOrTrafficBillingAccess(ctx, input.tunnelId);
          const entryHostIds = await db.resolveTunnelEntryHostIds(tunnel);
          if (!entryHostIds.includes(hostId)) throw new Error("隧道入口主机与规则主机不一致");
          const entryHosts = await db.getHostsByIds(entryHostIds);
          const policies = entryHosts.map((h) => combineHostPortPolicyWithRange(
            h as any,
            (tunnel as any).portRangeStart,
            (tunnel as any).portRangeEnd,
          ));
          policy = combinePortPolicies(...policies);
        } else {
          const { host } = await requireHostUseAccess(ctx, hostId);
          policy = portPolicyFrom(host as any);
        }
      }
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
    }).refine(
      (input) => !!input.hostId !== !!input.forwardGroupId,
      { message: "请选择一个主机、隧道或端口转发" },
    ))
    .query(async ({ input, ctx }): Promise<{ used: boolean; reason?: string; configurationError?: string }> => {
      ctx = { ...ctx, user: await resolveRuleOperationOwner(ctx.user, input.userId) };
      if (input.excludeRuleId) {
        await requireRuleAccess(ctx, input.excludeRuleId);
      }
      if (input.forwardGroupId) {
        if (ctx.user.role !== "admin") {
          await requireForwardGroupPortAccess(ctx, input.forwardGroupId);
        }
        try {
          await db.validateForwardGroupRuleConfig(input.forwardGroupId, {
            sourcePort: input.sourcePort,
            protocol: input.protocol,
            excludeTemplateRuleId: input.excludeRuleId,
          });
          return { used: false };
        } catch (error) {
          if (error instanceof MissingPortForwardToolError) {
            return { used: false, configurationError: error.message };
          }
          const reason = error instanceof Error ? error.message : "";
          return {
            used: true,
            ...(reason ? { reason } : {}),
          };
        }
      }

      const hostId = Number(input.hostId);
      let checkHostIds: number[] = [hostId];
      const hostById = new Map<number, any>();
      let policy = portPolicyFrom(null);
      if (input.tunnelId) {
        const { tunnel } = await requireTunnelUseOrTrafficBillingAccess(ctx, input.tunnelId);
        const entryHostIds = await db.resolveTunnelEntryHostIds(tunnel);
        if (!entryHostIds.includes(hostId)) throw new Error("隧道入口主机与规则主机不一致");
        checkHostIds = entryHostIds;
        const entryHosts = await db.getHostsByIds(entryHostIds);
        for (const h of entryHosts) hostById.set(Number(h.id), h);
        policy = combinePortPolicies(...entryHosts.map((h) => combineHostPortPolicyWithRange(
          h as any,
          (tunnel as any).portRangeStart,
          (tunnel as any).portRangeEnd,
        )));
      } else {
        const { host } = await requireHostUseAccess(ctx, hostId);
        hostById.set(hostId, host);
        policy = portPolicyFrom(host as any);
      }
      if (!isPortAllowedByPolicy(input.sourcePort, policy)) {
        return { used: true, reason: portPolicyErrorMessage(policy) };
      }
      const excludeRuleIds = input.excludeRuleId
        ? [
            input.excludeRuleId,
            ...((await db.getForwardGroupChildRulesForTemplate(input.excludeRuleId)) as any[]).map((rule: any) => Number(rule.id)),
          ]
        : [];
      for (const hid of checkHostIds) {
        const used = await db.isPortUsedOnHost(hid, input.sourcePort, excludeRuleIds, input.protocol, undefined, false);
        if (used) {
          const externallyOccupied = isHostPortExternallyOccupied(hid, input.sourcePort, input.protocol);
          if (checkHostIds.length > 1) {
            const h = hostById.get(hid);
            return {
              used: true,
              reason: externallyOccupied
                ? `入口主机 ${h?.name || `#${hid}`} 的端口 ${input.sourcePort} 已被主机上的其他服务或 Agent 占用`
                : `入口主机 ${h?.name || `#${hid}`} 的端口 ${input.sourcePort} 已被占用`,
            };
          }
          return externallyOccupied
            ? { used: true, reason: `端口 ${input.sourcePort} 已被主机上的其他服务或 Agent 占用` }
            : { used: true };
        }
      }
      return { used: false };
    }),
  randomPort: protectedProcedure
    .input(randomPortInputSchema)
    .query(async ({ input, ctx }) => {
      ctx = { ...ctx, user: await resolveRuleOperationOwner(ctx.user, input.userId) };
      if (input.excludeRuleId) {
        await requireRuleAccess(ctx, input.excludeRuleId);
      }
      const excludePorts = input.excludePort ? [input.excludePort] : undefined;
      if (input.forwardGroupId) {
        if (ctx.user.role !== "admin") {
          await requireForwardGroupPortAccess(ctx, input.forwardGroupId);
        }
        const port = await db.findAvailableForwardGroupPort(
          input.forwardGroupId,
          input.excludeRuleId,
          null,
          input.protocol,
          [],
          { sequential: false, preferExcludePorts: excludePorts },
        );
        if (!port) throw new Error("端口转发入口端口区间内已无可用端口");
        return { port };
      }
      if (!input.hostId) throw new Error("请选择主机");
      let rangeStart: number | null | undefined;
      let rangeEnd: number | null | undefined;
      let checkHostIds: number[] = [input.hostId];
      if (input.tunnelId) {
        const { tunnel } = await requireTunnelUseOrTrafficBillingAccess(ctx, input.tunnelId);
        const entryHostIds = await db.resolveTunnelEntryHostIds(tunnel);
        if (!entryHostIds.includes(input.hostId)) throw new Error("隧道入口主机与规则主机不一致");
        checkHostIds = entryHostIds;
        rangeStart = (tunnel as any).portRangeStart;
        rangeEnd = (tunnel as any).portRangeEnd;
      } else {
        await requireHostUseAccess(ctx, input.hostId);
      }
      const excludeRuleIds = input.excludeRuleId
        ? [
            input.excludeRuleId,
            ...((await db.getForwardGroupChildRulesForTemplate(input.excludeRuleId)) as any[]).map((rule: any) => Number(rule.id)),
          ]
        : [];
      if (checkHostIds.length <= 1) {
        const port = await db.findAvailablePort(
          input.hostId,
          rangeStart,
          rangeEnd,
          input.protocol,
          [],
          excludeRuleIds,
          [],
          { sequential: false, excludePorts },
        );
        if (!port) throw new Error("该主机端口区间内已无可用端口");
        return { port };
      }
      const entryHosts = await db.getHostsByIds(checkHostIds);
      const combinedPolicy = combinePortPolicies(
        ...entryHosts.map((h) => combineHostPortPolicyWithRange(h as any, rangeStart, rangeEnd)),
      );
      if (combinedPolicy.denyAll) {
        throw new Error("所有入口主机的共同端口区间内已无可用端口");
      }
      const usedSets = await Promise.all(
        checkHostIds.map((hid) => db.getUsedPortsOnHost(hid, excludeRuleIds, input.protocol, undefined, false)),
      );
      const unionUsed = new Set<number>();
      for (const usedSet of usedSets) {
        for (const port of usedSet) unionUsed.add(port);
      }
      for (const hid of checkHostIds) {
        for (const port of reservedHostPorts(hid, input.protocol)) unionUsed.add(port);
      }
      let picked: number | null = null;
      if (excludePorts?.length) {
        const usedWithExcluded = new Set(unionUsed);
        for (const port of excludePorts) usedWithExcluded.add(port);
        picked = pickAvailablePort(combinedPolicy, usedWithExcluded, { start: 10000, end: 65535 }, { sequential: false });
      }
      if (picked === null) {
        picked = pickAvailablePort(combinedPolicy, unionUsed, { start: 10000, end: 65535 }, { sequential: false });
      }
      if (!picked) throw new Error("所有入口主机的共同端口区间内已无可用端口");
      return { port: picked };
    }),
});
