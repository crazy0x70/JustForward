import dns from "dns";
import net from "net";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import * as db from "../db";
import { pushAgentRefresh } from "../agentEvents";
import { enqueueLookingGlassAgentTask, getLookingGlassAgentTaskStatus, hasActiveLookingGlassTask, type LookingGlassTaskStatus } from "../lookingGlassAgentTasks";
import { AUTO_IPERF3_SERVER_PORT, enqueueIperf3AgentTask, getIperf3Status, hasActiveIperf3Task, type Iperf3Status } from "../iperf3AgentTasks";
import { requireHostAccess } from "./helpers";
import { diagnoseNetwork } from "../networkDiagnostics";
import { isPortAllowedByPolicy, portPolicyErrorMessage, portPolicyFrom } from "../portPolicy";
import { isRestrictedIp } from "../ssrf";

const methodSchema = z.enum(["ping", "ping6", "traceroute", "traceroute6", "mtr", "mtr6", "tcp"]);
type LookingGlassMethod = z.infer<typeof methodSchema>;
const METHOD_LABELS: Partial<Record<LookingGlassMethod, string>> = { ping6: "Ping IPv6", traceroute6: "Traceroute IPv6", mtr6: "MTR IPv6" };

function getRequestIp(req: any) {
  const headerIp = String(req.headers?.["cf-connecting-ip"] || "").trim()
    || String(req.headers?.["x-real-ip"] || "").trim()
    || String(req.headers?.["x-forwarded-for"] || "").split(",")[0]?.trim();
  return (headerIp || String(req.ip || req.socket?.remoteAddress || "").trim() || "unknown").replace(/^::ffff:/, "");
}

function normalizeTarget(target: string) {
  const value = target.trim();
  if (!value || value.length > 253) throw new Error("请输入有效的目标地址");
  if (/[\s'"`<>|;&$\\]/.test(value)) throw new Error("目标地址包含不支持的字符");
  return value.replace(/^\[|\]$/g, "");
}

async function resolvePublicTarget(target: string, method: LookingGlassMethod) {
  const family = method.endsWith("6") ? 6 : method === "tcp" ? 0 : 4;
  const literalFamily = net.isIP(target);
  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = literalFamily ? [{ address: target, family: literalFamily }] : await dns.promises.lookup(target, { all: true, family, verbatim: true });
  } catch (error: any) {
    if (method.endsWith("6")) throw new Error(`目标 ${target} 没有可用 IPv6 地址，无法执行 IPv6 网络测试`);
    throw new Error(`目标 ${target} 无法解析：${error?.message || "DNS 查询失败"}`);
  }
  if (resolved.length === 0) throw new Error("目标无法解析");
  const invalid = resolved.find((entry) => isRestrictedIp(entry.address, false));
  if (invalid) throw new Error(`目标解析到内网或保留地址，已拒绝执行：${invalid.address}`);
  const preferred = resolved.find((entry) => family === 0 || entry.family === family) || resolved[0];
  return { host: target, address: preferred.address, family: preferred.family, addresses: resolved.map((entry) => entry.address) };
}

function stripHostFromUrlOrAddr(raw: string, stripPlainPort = false) {
  let value = raw.replace(/^https?:\/\//i, "").split(/[/?#]/)[0].trim();
  if (value.startsWith("[") && value.includes("]")) value = value.slice(1, value.indexOf("]"));
  else if (stripPlainPort && !net.isIP(value) && value.includes(":")) value = value.split(":")[0];
  return value;
}

function normalizeAgentPublicAddress(host: any) {
  const raw = String(host?.ipv4 || host?.ipv6 || host?.ip || host?.entryIp || "").trim();
  const value = raw && raw.toLowerCase() !== "unknown" ? stripHostFromUrlOrAddr(raw, true) : "";
  if (!value || value.toLowerCase() === "unknown") throw new Error("该主机缺少可用于 iperf3 测试的公网地址");
  return value;
}

function hostHasIpv6(host: any) {
  return [host?.ipv6, host?.ip, host?.entryIp, host?.tunnelEntryIp]
    .map((v) => String(v || "").trim()).filter(Boolean)
    .some((v) => net.isIP(stripHostFromUrlOrAddr(v)) === 6);
}

const decorateStatus = (status: LookingGlassTaskStatus, host: any) => ({
  ...status,
  sourceHostId: Number(host.id),
  sourceHostName: String(host.name || `Host #${host.id}`),
});

function decorateIperf3Status(status: Iperf3Status, host: any) {
  const address = normalizeAgentPublicAddress(host);
  const port = Number(status.port || AUTO_IPERF3_SERVER_PORT);
  return {
    ...status,
    port,
    hostId: Number(host.id),
    hostName: String(host.name || `Host #${host.id}`),
    hostAddress: address,
    commands: { upload: port > 0 ? `iperf3 -c ${address} -p ${port}` : "", download: port > 0 ? `iperf3 -c ${address} -p ${port} -R` : "" },
  };
}

export const lookingGlassRouter = router({
  diagnose: adminProcedure
    .input(z.object({ hostId: z.number().int().positive().optional(), ruleId: z.number().int().positive().optional() }).strict().refine((i) => Number(!!i.hostId) + Number(!!i.ruleId) === 1, "请选择一台主机或一条规则"))
    .query(({ ctx, input }) => diagnoseNetwork(ctx.user, input)),
  hosts: adminProcedure.query(() => db.getHostOptions()),
  clientInfo: adminProcedure.query(({ ctx }) => ({ ip: getRequestIp(ctx.req) })),

  start: adminProcedure
    .input(z.object({ method: methodSchema, target: z.string().min(1).max(253), port: z.number().int().min(1).max(65535).optional(), hostId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const target = normalizeTarget(input.target);
      const host = await requireHostAccess(ctx, input.hostId);
      if (!(host as any).isOnline) throw new Error("所选主机当前离线，无法执行网络测试");
      if (hasActiveIperf3Task(input.hostId)) throw new Error("该测试主机已有 iperf3 服务端测试正在执行，请停止或等待结束后再开始新的网络测试");
      if (input.method.endsWith("6") && !hostHasIpv6(host)) {
        throw new Error(`测试主机「${(host as any).name || `Host #${input.hostId}`}」未检测到 IPv6 地址，无法执行 ${METHOD_LABELS[input.method] ?? input.method} 测试`);
      }
      const resolved = await resolvePublicTarget(target, input.method);
      const { task, status } = enqueueLookingGlassAgentTask(input.hostId, {
        method: input.method,
        target,
        resolvedAddress: resolved.address,
        resolvedAddresses: resolved.addresses,
        family: resolved.family,
        ...(input.method === "tcp" ? { port: input.port || 443 } : {}),
      });
      pushAgentRefresh(input.hostId, "looking-glass");
      return decorateStatus({ ...status, taskId: task.taskId }, host);
    }),

  status: adminProcedure
    .input(z.object({ hostId: z.number().int().positive(), taskId: z.string().min(8).max(128) }))
    .query(async ({ input, ctx }) => {
      const host = await requireHostAccess(ctx, input.hostId);
      const status = getLookingGlassAgentTaskStatus(input.hostId, input.taskId);
      if (!status) throw new TRPCError({ code: "NOT_FOUND", message: "网络测试任务不存在或已过期" });
      return decorateStatus(status, host);
    }),

  iperf3Start: adminProcedure
    .input(z.object({ hostId: z.number().int().positive(), port: z.number().int().min(1).max(65535).optional() }))
    .mutation(async ({ input, ctx }) => {
      const host = await requireHostAccess(ctx, input.hostId) as any;
      if (!String(host?.agentToken || "")) throw new Error("该主机未绑定 Agent，无法启动 iperf3 服务端");
      if (!host?.isOnline) throw new Error("所选主机当前离线，无法启动 iperf3 服务端");
      if (hasActiveLookingGlassTask(input.hostId)) throw new Error("该测试主机已有网络测试正在执行，请等待完成后再启动 iperf3 服务端");
      normalizeAgentPublicAddress(host);
      const policy = portPolicyFrom(host);
      let port = input.port;
      if (port !== undefined) {
        if (!isPortAllowedByPolicy(port, policy)) throw new Error(portPolicyErrorMessage(policy, "iperf3 端口"));
        if (await db.isPortUsedOnHost(input.hostId, port, undefined, "both")) throw new Error(`端口 ${port} 已被占用，请更换其他端口`);
      } else {
        const allocated = await db.findAvailablePort(input.hostId, null, null, "both", [], [], [], { sequential: false });
        if (!allocated) throw new Error("该主机允许端口区间内已无可用于 iperf3 的端口");
        port = allocated;
      }
      const { status } = enqueueIperf3AgentTask(input.hostId, { op: "start", port });
      pushAgentRefresh(input.hostId, "iperf3-start");
      return decorateIperf3Status(status, host);
    }),

  iperf3Stop: adminProcedure
    .input(z.object({ hostId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const host = await requireHostAccess(ctx, input.hostId) as any;
      if (!String(host?.agentToken || "")) throw new Error("该主机未绑定 Agent，无法停止 iperf3 服务端");
      const { status } = enqueueIperf3AgentTask(input.hostId, { op: "stop", port: getIperf3Status(input.hostId).port || AUTO_IPERF3_SERVER_PORT });
      pushAgentRefresh(input.hostId, "iperf3-stop");
      return decorateIperf3Status(status, host);
    }),

  iperf3Status: adminProcedure
    .input(z.object({ hostId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => decorateIperf3Status(getIperf3Status(input.hostId), await requireHostAccess(ctx, input.hostId))),
});
