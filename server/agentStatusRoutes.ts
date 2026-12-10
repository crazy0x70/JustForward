import { Router, Request, Response } from "express";
import * as db from "./db";
import { appendPanelLog } from "./_core/panelLogger";
import { pushAgentRefresh, requestHostTcping } from "./agentEvents";
import * as hopRepo from "./repositories/tunnelRepository";
import { getTunnelRuntimeHostStatus, getTunnelRuntimeTopologyStatus, recordTunnelRuntimeHostStatus } from "./tunnelRuntimeStatus";
import { getAgentHostFromRequest } from "./agentAuth";
import { mapWithConcurrency } from "./asyncPool";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { agentStatusOrderGuard, agentStatusOrderingKey } from "./agentStatusOrdering";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";
import { isRealmTunnelProtocol } from "../shared/forwardTypes";
import { realmTunnelSupportsUdp } from "./realmTunnelProtocol";
import { AGENT_TUNNEL_PATHS } from "./agentEncryptionMiddleware";
import { recordPanelUrlStatus, recordPanelUrlVerification } from "./agentPanelUrlRollout";
import { uniquePositiveIds } from "./repositories/repositoryUtils";

AGENT_TUNNEL_PATHS.add("/api/agent/panel-url-verify");
AGENT_TUNNEL_PATHS.add("/api/agent/panel-url-status");

const STATUS_IMPORTANT_LOG_INTERVAL_MS = 5 * 60 * 1000;
const PROTOCOL_BLOCK_LOG_INTERVAL_MS = 30 * 60 * 1000;
const STATUS_LOG_CACHE_MAX_SIZE = 5000;
const AGENT_STATUS_BATCH_MAX_SIZE = 200;
const statusLogCache = new Map<string, { value: string; loggedAt: number }>();

setInterval(() => {
  const now = Date.now();
  pruneMapEntries(statusLogCache, (cached) => !Number.isFinite(cached.loggedAt) || now - cached.loggedAt >= 60 * 60 * 1000);
}, 10 * 60 * 1000).unref?.();

const isJustForwardTunnel = (tunnel: any) => String(tunnel?.mode || "").toLowerCase() === "justforward";
const safeStatusLogText = (value: unknown, limit = 96) =>
  String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, limit) || "-";

function shouldLogStatus(key: string, value: string, important = false, minIntervalMs = STATUS_IMPORTANT_LOG_INTERVAL_MS) {
  const now = Date.now();
  const cached = statusLogCache.get(key);
  if (cached == null || cached.value !== value) {
    setBoundedMapValue(statusLogCache, key, { value, loggedAt: now }, STATUS_LOG_CACHE_MAX_SIZE);
    return true;
  }
  if (important && now - cached.loggedAt >= minIntervalMs) {
    cached.loggedAt = now;
    return true;
  }
  return false;
}

function hostBlocksProtocol(host: any, protocol: string) {
  if (!host) return false;
  if (protocol === "http") return !!host.blockHttp;
  if (protocol === "socks") return !!host.blockSocks;
  if (protocol === "tls") return !!host.blockTls;
  return false;
}

async function updateDirectTunnelRunningStatus(tunnel: any, isRunning: boolean) {
  const tunnelId = Number(tunnel.id);
  const exitHostId = Number(tunnel.exitHostId);
  if (tunnelId > 0 && exitHostId > 0) recordTunnelRuntimeHostStatus(tunnelId, exitHostId, !!isRunning);
  await db.updateTunnelRunningStatus(tunnelId, !!isRunning);
  return !!isRunning;
}

function requestTunnelTcpingRefresh(hostIds: number[], reason: string) {
  for (const hostId of uniquePositiveIds(hostIds)) {
    requestHostTcping(hostId);
    pushAgentRefresh(hostId, reason);
  }
}

function getTunnelListenerPortsForHost(tunnel: any, hops: any[], extraExitNodes: any[], hostId: number) {
  const ports = new Set<number>();
  for (const item of [...(hops || []), ...(extraExitNodes || []).filter((n) => n?.isEnabled !== false)]) {
    if (Number(item?.hostId) === Number(hostId) && Number(item?.listenPort || 0) > 0) ports.add(Number(item.listenPort));
  }
  if (Number(tunnel?.exitHostId) === Number(hostId) && Number(tunnel?.listenPort || 0) > 0) ports.add(Number(tunnel.listenPort));
  return Array.from(ports).sort((a, b) => a - b);
}

const getTunnelExtraExitHostIdsFromNodes = (rows: any[]) =>
  uniquePositiveIds((rows || []).filter((r: any) => r?.isEnabled !== false).map((r: any) => r.hostId));

async function getTunnelEntryHostIds(tunnel: any) {
  const ids = [tunnel?.entryHostId];
  const entryGroupId = Number(tunnel?.entryGroupId || 0);
  if (entryGroupId > 0) {
    const entryGroup = await db.getForwardGroupById(entryGroupId) as any;
    if (entryGroup?.isEnabled && String(entryGroup.groupMode || "") === "entry") {
      for (const m of entryGroup.members || []) {
        if (m && m.isEnabled !== false && m.memberType === "host") ids.push(m.hostId);
      }
    }
  }
  return uniquePositiveIds(ids);
}

async function syncAggregateTunnelRuntime(
  tunnel: any,
  hostId: number,
  isRunning: boolean,
  entryHostIds: number[],
  hopHostIds: number[],
  extraExitHostIds: number[],
) {
  const tunnelId = Number(tunnel.id);
  return withKeyedTaskLock(`tunnel-runtime-status:${tunnelId}`, async () => {
    recordTunnelRuntimeHostStatus(tunnelId, hostId, !!isRunning);
    const topology = getTunnelRuntimeTopologyStatus(tunnelId, {
      entryHostIds,
      hopHostIds,
      primaryExitHostId: Number(tunnel.exitHostId),
      extraExitHostIds,
      relayMode: String((tunnel as any).relayMode || "chain"),
      loadBalanceEnabled: !!(tunnel as any).loadBalanceEnabled,
      loadBalanceStrategy: String((tunnel as any).loadBalanceStrategy || "none"),
    });
    await db.updateTunnelRunningStatus(tunnelId, topology.running);
    return { topology, nextRunning: topology.running };
  });
}

type AgentStatusApplyResult = { status: number; body: Record<string, any> };

async function applyAgentRuleStatus(host: any, payload: any): Promise<AgentStatusApplyResult> {
  const { ruleId, tunnelId, statusType, isRunning } = payload || {};
  const rawMessage = typeof payload?.message === "string" ? payload.message.trim() : "";
  const message = rawMessage.length > 300 ? `${rawMessage.slice(0, 300)}...` : rawMessage;
  const logMessage = safeStatusLogText(message, 300);
  const msgSuffix = logMessage !== "-" ? ` message=${logMessage}` : "";
  const hostLogText = `host=${host.id} name=${safeStatusLogText(host.name)}`;
  const statusOrderKey = agentStatusOrderingKey(host.id, payload || {});
  if (!agentStatusOrderGuard.accept(statusOrderKey, payload?.issuedAt)) {
    if (shouldLogStatus(`${statusOrderKey}:stale-epoch`, `issuedAt=${Number(payload?.issuedAt || 0)}`)) {
      appendPanelLog("info", `[AgentStatus] ignored stale result ${hostLogText} key=${statusOrderKey} issuedAt=${Number(payload?.issuedAt || 0)}`);
    }
    return { status: 200, body: { success: true, ignored: true, stale: true } };
  }

  if (statusType === "runtime") {
    const runtimeType = String(payload?.forwardType || "runtime").trim() || "runtime";
    if (shouldLogStatus(`runtime:${runtimeType}:${host.id}`, `running=${!!isRunning}`, !isRunning || !!message)) {
      appendPanelLog(!!isRunning ? "info" : "warn", `[Runtime] status type=${safeStatusLogText(runtimeType, 64)} ${hostLogText} running=${!!isRunning}${msgSuffix}`);
    }
    if (runtimeType === "gost-runtime-sync" || runtimeType === "realm-tunnel-sync") {
      try {
        const isRealmSync = runtimeType === "realm-tunnel-sync";
        for (const tunnel of await db.getTunnelsByHost(Number(host.id)) as any[]) {
          if (!tunnel?.isEnabled || isRealmTunnelProtocol(tunnel?.mode) !== isRealmSync) continue;
          const tid = Number(tunnel.id);
          const extraExitHostIds = getTunnelExtraExitHostIdsFromNodes(await hopRepo.getTunnelExitNodes(tid));
          if (Number(tunnel?.exitHostId || 0) !== Number(host.id) && !extraExitHostIds.includes(Number(host.id))) continue;
          const entryHostIds = await getTunnelEntryHostIds(tunnel);
          const usesMultiExit = !!tunnel.loadBalanceEnabled && String(tunnel.loadBalanceStrategy || "").toLowerCase() !== "none" && extraExitHostIds.length > 0;
          const nextRunning = usesMultiExit
            ? (await syncAggregateTunnelRuntime(
              tunnel, Number(host.id), !!isRunning, entryHostIds,
              uniquePositiveIds(((await hopRepo.getTunnelHops(tid)) || []).map((h: any) => h.hostId)), extraExitHostIds,
            )).nextRunning
            : await updateDirectTunnelRunningStatus(tunnel, !!isRunning);
          if (nextRunning || isRunning) requestTunnelTcpingRefresh(entryHostIds, nextRunning ? "tunnel-tcping-refresh" : "tunnel-runtime-probe-refresh");
        }
      } catch (err: any) {
        appendPanelLog("warn", `[Runtime] failed to sync tunnel running status type=${runtimeType} ${hostLogText}: ${safeStatusLogText(err?.message || err, 200)}`);
      }
    }
    if (runtimeType.startsWith("plugin-") && runtimeType.endsWith("-sync")) {
      pushAgentRefresh(Number(host.id), `${runtimeType}-${isRunning ? "complete" : "failed"}`, { urgent: true });
    }
    return { status: 200, body: { success: true } };
  }

  if (statusType === "tunnel") {
    if (typeof tunnelId !== "number") return { status: 400, body: { error: "tunnelId is required" } };
    const tunnel = await db.getTunnelById(tunnelId);
    const [hops, extraExitNodes, tunnelEntryHostIds] = tunnel
      ? await Promise.all([hopRepo.getTunnelHops(Number(tunnel.id)), hopRepo.getTunnelExitNodes(Number(tunnel.id)), getTunnelEntryHostIds(tunnel)])
      : [[], [], []];
    const extraExitHostIds = getTunnelExtraExitHostIdsFromNodes(extraExitNodes || []);
    const hopHostIds = uniquePositiveIds((hops || []).map((h: any) => h.hostId));
    const isExtraExit = extraExitHostIds.includes(Number(host.id));
    if (!tunnel || (!tunnelEntryHostIds.includes(Number(host.id)) && Number(tunnel.exitHostId) !== Number(host.id) && !hopHostIds.includes(Number(host.id)) && !isExtraExit)) {
      return { status: 404, body: { error: "tunnel not found" } };
    }
    const reportedPort = Number(payload?.sourcePort || 0);
    const expectedPorts = getTunnelListenerPortsForHost(tunnel, hops || [], extraExitNodes || [], Number(host.id));
    if (reportedPort > 0 && expectedPorts.length > 0 && !expectedPorts.includes(reportedPort)) {
      const expectedText = expectedPorts.join(",");
      if (shouldLogStatus(`tunnel:${tunnelId}:stale-port:${host.id}`, `reported=${reportedPort}:expected=${expectedText}`)) {
        appendPanelLog("info", `[Tunnel] status ignored stale listener tunnel=${tunnelId} name=${safeStatusLogText((tunnel as any)?.name)} ${hostLogText} reportedPort=${reportedPort} expectedPorts=${expectedText}`);
      }
      return { status: 200, body: { success: true, ignored: true, stale: true } };
    }
    const usesExitCandidates = !!(tunnel as any).loadBalanceEnabled && String((tunnel as any).loadBalanceStrategy || "").toLowerCase() !== "none";
    if (hopHostIds.length >= 3 || isExtraExit || (usesExitCandidates && Number(tunnel.exitHostId) === Number(host.id))) {
      const { topology, nextRunning } = await syncAggregateTunnelRuntime(tunnel, host.id, !!isRunning, tunnelEntryHostIds, hopHostIds, extraExitHostIds);
      if (isRunning) requestTunnelTcpingRefresh(tunnelEntryHostIds, nextRunning ? "tunnel-tcping-refresh" : "tunnel-runtime-probe-refresh");
      if (!nextRunning && isRunning) {
        for (const hostId of topology.missingHostIds) {
          if (Number(hostId) !== Number(host.id) && getTunnelRuntimeHostStatus(tunnelId, hostId) !== true) pushAgentRefresh(hostId, "tunnel-runtime-sync");
        }
      }
      if (shouldLogStatus(`tunnel:${tunnelId}:host:${host.id}`, `running=${!!isRunning}:effective=${nextRunning}:ready=${topology.readyCount}/${topology.hostCount}`, !nextRunning || !!message)) {
        appendPanelLog(nextRunning ? "info" : "warn", `[Tunnel] status tunnel=${tunnelId} name=${safeStatusLogText((tunnel as any)?.name)} ${isExtraExit ? "extraExit=" : ""}${hostLogText} running=${!!isRunning} effective=${nextRunning} ready=${topology.readyCount}/${topology.hostCount}${msgSuffix}`);
      }
      return { status: 200, body: { success: true } };
    }
    if (isJustForwardTunnel(tunnel) && Number(tunnel.exitHostId) !== Number(host.id) && !isExtraExit) {
      if (shouldLogStatus(`tunnel:${tunnelId}:ignored:${host.id}`, `running=${!!isRunning}`, !!message)) {
        appendPanelLog("info", `[Tunnel] status ignored non-exit JustForward tunnel=${tunnelId} name=${safeStatusLogText((tunnel as any)?.name)} ${hostLogText} running=${!!isRunning}${msgSuffix}`);
      }
      return { status: 200, body: { success: true, ignored: true } };
    }
    const nextRunning = await updateDirectTunnelRunningStatus(tunnel, !!isRunning);
    if (nextRunning) requestTunnelTcpingRefresh(tunnelEntryHostIds, "tunnel-tcping-refresh");
    if (shouldLogStatus(`tunnel:${tunnelId}:direct:${host.id}`, `running=${!!isRunning}:effective=${nextRunning}`, !nextRunning || !!message)) {
      appendPanelLog(nextRunning ? "info" : "warn", `[Tunnel] status tunnel=${tunnelId} name=${safeStatusLogText((tunnel as any)?.name)} ${hostLogText} running=${!!isRunning} effective=${nextRunning}${msgSuffix}`);
    }
    return { status: 200, body: { success: true } };
  }

  if (typeof ruleId !== "number") return { status: 400, body: { error: "ruleId is required" } };
  const rule = await db.getForwardRuleById(ruleId);
  if (!rule) return { status: 404, body: { error: "rule not found" } };
  let ruleTunnel: any = null;
  let ruleTunnelEntryHostIds: number[] = [];
  let allowed = Number((rule as any).hostId) === Number(host.id);
  if ((rule as any).tunnelId) {
    ruleTunnel = await db.getTunnelById(Number((rule as any).tunnelId));
    if (ruleTunnel) {
      ruleTunnelEntryHostIds = await getTunnelEntryHostIds(ruleTunnel);
      const extraExitHostIds = getTunnelExtraExitHostIdsFromNodes(await hopRepo.getTunnelExitNodes(Number(ruleTunnel.id)));
      allowed = allowed || ruleTunnelEntryHostIds.includes(Number(host.id)) || Number(ruleTunnel.exitHostId) === Number(host.id) || extraExitHostIds.includes(Number(host.id));
    }
  }
  if (!allowed) return { status: 403, body: { error: "forbidden" } };

  const ruleName = safeStatusLogText((rule as any).name);
  const currentRuleTunnelId = Number((rule as any).tunnelId || 0);
  const reportedRuleTunnelId = Number(tunnelId || 0);
  if (currentRuleTunnelId !== reportedRuleTunnelId && (currentRuleTunnelId > 0 || reportedRuleTunnelId > 0)) {
    if (shouldLogStatus(`rule:${ruleId}:stale-tunnel:${host.id}`, `reported=${reportedRuleTunnelId}:current=${currentRuleTunnelId}`, true)) {
      appendPanelLog("info", `[Rule] status ignored stale tunnel rule=${ruleId} name=${ruleName} reportedTunnel=${reportedRuleTunnelId || "-"} currentTunnel=${currentRuleTunnelId || "-"} ${hostLogText} running=${!!isRunning}${msgSuffix}`);
    }
    return { status: 200, body: { success: true, ignored: true } };
  }

  const ignoreStale = (key: string, sig: string, logLine: string): AgentStatusApplyResult => {
    if (shouldLogStatus(`rule:${ruleId}:${key}:${host.id}`, sig)) appendPanelLog("info", logLine);
    return { status: 200, body: { success: true, ignored: true, stale: true } };
  };

  const reportedRulePort = Number(payload?.sourcePort || 0);
  const currentRulePort = Number((rule as any).sourcePort || 0);
  if (reportedRulePort > 0 && currentRulePort > 0 && reportedRulePort !== currentRulePort) {
    return ignoreStale("stale-port", `reported=${reportedRulePort}:current=${currentRulePort}`,
      `[Rule] status ignored stale listener rule=${ruleId} name=${ruleName} ${hostLogText} reportedPort=${reportedRulePort} currentPort=${currentRulePort}`);
  }

  const isRealmRuleTunnel = !!ruleTunnel && isRealmTunnelProtocol(ruleTunnel.mode);
  const reportedProtocol = String(payload?.protocol || "").trim().toLowerCase();
  const currentProtocol = String((rule as any).protocol || "").trim().toLowerCase();
  const expectedProto = isRealmRuleTunnel && !realmTunnelSupportsUdp(ruleTunnel.mode) && currentProtocol === "both" ? "tcp" : currentProtocol;
  if (reportedProtocol && currentProtocol && reportedProtocol !== currentProtocol && reportedProtocol !== expectedProto) {
    return ignoreStale("stale-protocol", `reported=${reportedProtocol}:current=${currentProtocol}`,
      `[Rule] status ignored stale protocol rule=${ruleId} name=${ruleName} ${hostLogText} reportedProtocol=${reportedProtocol} currentProtocol=${currentProtocol}`);
  }

  const reportedTargetPort = Number(payload?.targetPort || 0);
  const currentTargetPort = Number((rule as any).targetPort || 0);
  let targetPortMatches = !reportedTargetPort || !currentTargetPort || reportedTargetPort === currentTargetPort;
  if (!targetPortMatches && isRealmRuleTunnel) {
    const primaryExitPort = Number((rule as any).tunnelExitPort || 0);
    targetPortMatches = (primaryExitPort > 0 && reportedTargetPort === primaryExitPort)
      || (await db.getForwardRuleTunnelExitsByRuleIds([ruleId]) as any[]).some((m) => Number(m?.tunnelExitPort || 0) === reportedTargetPort);
  }
  if (!targetPortMatches) {
    return ignoreStale("stale-target-port", `reported=${reportedTargetPort}:current=${currentTargetPort}`,
      `[Rule] status ignored stale target rule=${ruleId} name=${ruleName} ${hostLogText} reportedTargetPort=${reportedTargetPort} currentTargetPort=${currentTargetPort}`);
  }

  const wasRunning = !!(rule as any).isRunning;
  const now = Date.now();
  const failures = Number(payload?.consecutiveFailures);
  const retryAt = Number(payload?.retryNotBefore);
  const consecutiveFailures = Number.isSafeInteger(failures) && failures > 0 ? Math.min(failures, 1_000_000) : null;
  const retryNotBefore = Number.isSafeInteger(retryAt) && retryAt > now - 24 * 60 * 60_000 && retryAt <= now + 5 * 60_000 ? retryAt : null;
  const runtimeDiagnostic = Number((rule as any).forwardGroupRuleId) > 0 && !currentRuleTunnelId
    ? (isRunning ? null : JSON.stringify({ message: message || "Agent did not report an error reason", reportedAt: now, consecutiveFailures, retryNotBefore }))
    : undefined;
  await db.updateRuleRunningStatus(ruleId, !!isRunning, runtimeDiagnostic);
  if (ruleTunnel && ruleTunnelEntryHostIds.includes(Number(host.id))) {
    recordTunnelRuntimeHostStatus(Number(ruleTunnel.id), Number(host.id), !!isRunning);
  }
  if (!!isRunning && ruleTunnel && isJustForwardTunnel(ruleTunnel) && Number((rule as any).tunnelId) > 0) {
    const hops = await hopRepo.getTunnelHops(Number(ruleTunnel.id));
    if (!Array.isArray(hops) || hops.length < 3) await db.updateTunnelRunningStatus(Number(ruleTunnel.id), true);
  }
  if (shouldLogStatus(`rule:${ruleId}:host:${host.id}`, `running=${!!isRunning}`, !isRunning || !!message)) {
    const retryLog = !isRunning
      ? `${consecutiveFailures ? ` consecutiveFailures=${consecutiveFailures}` : ""}${retryNotBefore ? ` retryNotBefore=${new Date(retryNotBefore).toISOString()}` : ""}`
      : (wasRunning ? "" : " transition=recovered-or-started");
    appendPanelLog(
      !!isRunning ? "info" : "warn",
      `[Rule] status rule=${ruleId} name=${ruleName} tunnel=${Number((rule as any).tunnelId || tunnelId || 0) || "-"} ${hostLogText} port=${currentRulePort || "-"} type=${safeStatusLogText((rule as any).forwardType, 32)} proto=${safeStatusLogText((rule as any).protocol, 32)} target=${safeStatusLogText((rule as any).targetIp)}:${currentTargetPort || "-"} running=${!!isRunning}${retryLog}${msgSuffix}`,
    );
  }
  return { status: 200, body: { success: true } };
}

function registerHostPostRoute(agentRouter: Router, path: string, label: string, handler: (host: any, req: Request, res: Response) => Promise<void>) {
  agentRouter.post(path, async (req: Request, res: Response) => {
    try {
      const host = await getAgentHostFromRequest(req);
      if (!host) { res.status(401).json({ error: "Invalid token" }); return; }
      await handler(host, req, res);
    } catch (error) {
      console.error(`[${label}] Error:`, error);
      res.status(500).json({ error: "Internal server error" });
    }
  });
}

export function registerAgentStatusRoutes(agentRouter: Router) {
  registerHostPostRoute(agentRouter, "/api/agent/protocol-block", "Agent Protocol Block", async (host, req, res) => {
    const ruleId = Number(req.body?.ruleId);
    const tunnelId = Number(req.body?.tunnelId || 0);
    const protocol = String(req.body?.protocol || "").toLowerCase();
    const sourcePort = Number(req.body?.sourcePort || 0);
    if (!ruleId || !["http", "socks", "tls"].includes(protocol)) {
      res.status(400).json({ error: "ruleId and protocol are required" });
      return;
    }
    const rule = await db.getForwardRuleById(ruleId);
    if (!rule) {
      appendPanelLog("info", `[ProtocolBlock] ignored missing rule=${ruleId} tunnel=${tunnelId || "-"} host=${host.id} protocol=${protocol}`);
      res.json({ success: true, ignored: true });
      return;
    }
    const tunnel = tunnelId ? await db.getTunnelById(tunnelId) : ((rule as any).tunnelId ? await db.getTunnelById((rule as any).tunnelId) : null);
    const isTunnelEntryHost = tunnel ? (await getTunnelEntryHostIds(tunnel)).includes(Number(host.id)) : false;
    const entryHostId = tunnel ? (isTunnelEntryHost ? Number(host.id) : Number((tunnel as any).entryHostId)) : Number((rule as any).hostId);
    const entryHost = entryHostId === Number(host.id) ? host : await db.getHostById(entryHostId);
    const policyAllowsBlock = hostBlocksProtocol(entryHost, protocol) || hostBlocksProtocol(tunnel, protocol);
    const allowed = policyAllowsBlock && (tunnel
      ? Number((rule as any).tunnelId) === Number((tunnel as any).id) && (isTunnelEntryHost || Number((tunnel as any).exitHostId) === Number(host.id))
      : Number((rule as any).hostId) === Number(host.id));
    if (!allowed) { res.status(403).json({ error: "forbidden" }); return; }

    const port = sourcePort || (rule as any).sourcePort;
    if (shouldLogStatus(`protocol-block:${ruleId}:${host.id}:${protocol}`, `port=${port}`, true, PROTOCOL_BLOCK_LOG_INTERVAL_MS)) {
      appendPanelLog("warn", `[ProtocolBlock] connection rejected rule=${ruleId} tunnel=${tunnel ? (tunnel as any).id : "-"} host=${host.id} port=${port} protocol=${protocol} ruleKeptEnabled=true`);
    }
    res.json({ success: true, connectionRejected: true, ruleKeptEnabled: true });
  });

  registerHostPostRoute(agentRouter, "/api/agent/rule-status-batch", "Agent Rule Status Batch", async (host, req, res) => {
    const startedAt = Date.now();
    const statuses = Array.isArray(req.body?.statuses) ? req.body.statuses : [];
    if (statuses.length === 0 || statuses.length > AGENT_STATUS_BATCH_MAX_SIZE) {
      res.status(400).json({ error: `statuses must contain 1-${AGENT_STATUS_BATCH_MAX_SIZE} items` });
      return;
    }
    const outcomes = await mapWithConcurrency(statuses, 16, async (payload, index) => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return { index, result: { status: 400, body: { error: "invalid status payload" } } as AgentStatusApplyResult };
      }
      const p = payload as Record<string, any>;
      return { index, result: await withKeyedTaskLock(agentStatusOrderingKey(host.id, p), () => applyAgentRuleStatus(host, p)) };
    });
    let accepted = 0, ignored = 0;
    const rejected: Array<{ index: number; status: number; error: string }> = [];
    for (const { index, result } of outcomes) {
      if (result.status >= 400) rejected.push({ index, status: result.status, error: String(result.body?.error || "status rejected") });
      else { accepted += 1; if (result.body?.ignored) ignored += 1; }
    }
    if ((ignored > 0 || rejected.length > 0) && shouldLogStatus(`batch:${host.id}`, "ignored-or-rejected", true, STATUS_IMPORTANT_LOG_INTERVAL_MS)) {
      appendPanelLog(rejected.length > 0 ? "warn" : "info", `[AgentStatusBatch] host=${host.id} received=${statuses.length} accepted=${accepted} ignored=${ignored} rejected=${rejected.length} duration=${Math.max(0, Date.now() - startedAt)}ms`);
    }
    res.json({ success: true, accepted, ignored, rejected });
  });

  registerHostPostRoute(agentRouter, "/api/agent/rule-status", "Agent Rule Status", async (host, req, res) => {
    const statusPayload = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, any> : {};
    const result = await withKeyedTaskLock(agentStatusOrderingKey(host.id, statusPayload), () => applyAgentRuleStatus(host, statusPayload));
    res.status(result.status).json(result.body);
  });

  registerHostPostRoute(agentRouter, "/api/agent/panel-url-verify", "Agent Panel URL Verify", async (host, req, res) => {
    res.json(recordPanelUrlVerification({
      host,
      rolloutId: typeof req.body?.rolloutId === "string" ? req.body.rolloutId : "",
      targetPanelUrl: typeof req.body?.targetPanelUrl === "string" ? req.body.targetPanelUrl : "",
      previousPanelUrl: typeof req.body?.previousPanelUrl === "string" ? req.body.previousPanelUrl : "",
    }));
  });

  registerHostPostRoute(agentRouter, "/api/agent/panel-url-status", "Agent Panel URL Status", async (host, req, res) => {
    const status = String(req.body?.status || "").trim().toLowerCase();
    if (status !== "applied" && status !== "failed") {
      res.status(400).json({ error: "status must be applied or failed" });
      return;
    }
    res.json(recordPanelUrlStatus({
      host, status,
      rolloutId: typeof req.body?.rolloutId === "string" ? req.body.rolloutId : "",
      targetPanelUrl: typeof req.body?.targetPanelUrl === "string" ? req.body.targetPanelUrl : "",
      currentPanelUrl: typeof req.body?.currentPanelUrl === "string" ? req.body.currentPanelUrl : "",
      error: typeof req.body?.error === "string" ? req.body.error : "",
    }));
  });
}
