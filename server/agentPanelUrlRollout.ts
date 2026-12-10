import crypto from "crypto";
import * as db from "./db";
import { appendPanelLog } from "./_core/panelLogger";
import { normalizePanelUrl } from "./agentPanelUrl";
import { pushAgentPanelUrl, pushAgentRefresh, type AgentPanelUrlPushPayload } from "./agentEvents";
import { registerDatabaseCloseHook } from "./dbRuntime";
import { hostAgentPanelUrlOverride } from "../shared/agentPanelUrl";

export type PanelUrlHostRolloutStatus = "testing" | "applied" | "failed" | "timeout" | "offline";
export type PanelUrlRolloutOverallStatus = "idle" | "running" | "success" | "warning" | "error";

export type PanelUrlRolloutHostState = {
  hostId: number; hostName: string; ip: string; wasOnline: boolean; status: PanelUrlHostRolloutStatus;
  previousPanelUrl: string; currentPanelUrl: string; verifiedAt: number | null; updatedAt: number; error: string | null;
};

export type PanelUrlRolloutCounts = {
  total: number; online: number; testing: number; applied: number; failed: number; timeout: number; offline: number;
};

export type PanelUrlRolloutSummary = {
  rolloutId: string | null; targetPanelUrl: string; previousPanelUrl: string; status: PanelUrlRolloutOverallStatus;
  hasAlert: boolean; dismissed: boolean; startedAt: number | null; finishedAt: number | null;
  counts: PanelUrlRolloutCounts; hosts: PanelUrlRolloutHostState[];
};

export type AgentPanelUrlUpdateDirective = { targetPanelUrl: string; rolloutId: string; issuedAt: number };

export type PanelUrlRolloutHostInput = {
  id: number; name?: string | null; ip?: string | null; isOnline?: boolean | null;
  lastHeartbeat?: unknown; agentPanelUrlEnabled?: boolean | number | string | null; agentPanelUrl?: string | null;
};

export type StartPanelUrlRolloutOptions = {
  targetPanelUrl: string; previousPanelUrl?: string; hosts?: PanelUrlRolloutHostInput[]; timeoutMs?: number;
  now?: () => number;
  pushPanelUrl?: (hostId: number, payload: AgentPanelUrlPushPayload) => boolean;
  pushRefresh?: (hostId: number, reason: string, options?: { urgent?: boolean }) => boolean;
  log?: (level: "log" | "info" | "warn" | "error", message: string) => void;
};

type ActivePanelUrlRollout = {
  rolloutId: string; targetPanelUrl: string; previousPanelUrl: string; startedAt: number; finishedAt: number | null;
  hasAlert: boolean; dismissed: boolean; timeoutMs: number; now: () => number;
  log: (level: "log" | "info" | "warn" | "error", message: string) => void;
  hosts: Map<number, PanelUrlRolloutHostState>; hostDeadlines: Map<number, number>;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
};

const DEFAULT_ROLLOUT_TIMEOUT_MS = 15_000;
const FAILURE_RETRY_BACKOFF_MS = 60_000;
const OFFLINE_HOST_REASON = "主机当前离线，恢复上线后将自动同步新地址";
const TIMEOUT_HOST_REASON = "通信测试超时：Agent 无法连通新连接地址，或 Agent 版本较旧不支持远程更新";

let activeRollout: ActivePanelUrlRollout | null = null;
const hostFailureBackoff = new Map<number, { targetPanelUrl: string; until: number }>();

const cleanText = (value: unknown) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s{2,}/g, " ").trim();
const safeLogText = (value: unknown, limit = 160) => cleanText(value).slice(0, limit) || "-";
const safeErrorText = (value: unknown, limit = 300) => { const c = cleanText(value); return c.length > limit ? `${c.slice(0, limit)}...` : c; };
const hostDisplayName = (host: { id: number; name?: string | null }) => String(host?.name || "").trim() || `Host #${host.id}`;
const createDriftRolloutId = (targetPanelUrl: string) => `drift-${crypto.createHash("sha256").update(targetPanelUrl).digest("hex").slice(0, 10)}`;
const rolloutMatches = (rollout: ActivePanelUrlRollout | null, rolloutId: string, target: string) =>
  Boolean(rollout && ((rolloutId && rollout.rolloutId === rolloutId) || (target && rollout.targetPanelUrl === target)));

function clearRolloutTimer(rollout: ActivePanelUrlRollout | null) {
  if (rollout?.deadlineTimer) { clearTimeout(rollout.deadlineTimer); rollout.deadlineTimer = null; }
}

function armHostDeadline(rollout: ActivePanelUrlRollout, hostId: number, now: number) {
  rollout.finishedAt = null;
  rollout.hostDeadlines.set(hostId, now + rollout.timeoutMs);
  scheduleNextDeadline(rollout);
}

function scheduleNextDeadline(rollout: ActivePanelUrlRollout) {
  clearRolloutTimer(rollout);
  if (activeRollout !== rollout) return;
  let earliest = Number.POSITIVE_INFINITY;
  for (const [hostId, deadline] of rollout.hostDeadlines) {
    if (rollout.hosts.get(hostId)?.status !== "testing") { rollout.hostDeadlines.delete(hostId); continue; }
    if (deadline < earliest) earliest = deadline;
  }
  if (!Number.isFinite(earliest)) return;
  rollout.deadlineTimer = setTimeout(() => {
    rollout.deadlineTimer = null;
    expireOverdueRolloutHosts(rollout);
  }, Math.max(1, earliest - rollout.now()));
  rollout.deadlineTimer.unref?.();
}

function expireOverdueRolloutHosts(rollout: ActivePanelUrlRollout) {
  if (activeRollout !== rollout) return;
  const now = rollout.now();
  let timedOutAny = false;
  for (const [hostId, deadline] of Array.from(rollout.hostDeadlines.entries())) {
    const entry = rollout.hosts.get(hostId);
    if (!entry || entry.status !== "testing") { rollout.hostDeadlines.delete(hostId); continue; }
    if (deadline > now) continue;
    rollout.hostDeadlines.delete(hostId);
    Object.assign(entry, { status: "timeout", error: TIMEOUT_HOST_REASON, updatedAt: now });
    rollout.hasAlert = true;
    rollout.dismissed = false;
    timedOutAny = true;
    rollout.log("error", `[PanelURL] rollout=${rollout.rolloutId} host=${entry.hostId} name=${safeLogText(entry.hostName, 96)} status=timeout target=${safeLogText(rollout.targetPanelUrl, 200)}`);
  }
  reconcileRolloutCompletion(rollout, now);
  if (rollout.hostDeadlines.size > 0) scheduleNextDeadline(rollout);
  else if (timedOutAny && rollout.finishedAt === null) rollout.finishedAt = now;
}

function reconcileRolloutCompletion(rollout: ActivePanelUrlRollout, now: number) {
  let hasTesting = false;
  let hasUnresolvedFailure = false;
  for (const entry of rollout.hosts.values()) {
    if (entry.status === "testing") hasTesting = true;
    if (entry.status === "failed" || entry.status === "timeout") hasUnresolvedFailure = true;
  }
  if (!hasTesting) {
    clearRolloutTimer(rollout);
    rollout.hostDeadlines.clear();
    if (rollout.finishedAt === null) rollout.finishedAt = now;
  }
  if (!hasUnresolvedFailure && rollout.hasAlert) rollout.hasAlert = false;
}

function summarizeRollout(rollout: ActivePanelUrlRollout | null): PanelUrlRolloutSummary {
  const counts: PanelUrlRolloutCounts = { total: 0, online: 0, testing: 0, applied: 0, failed: 0, timeout: 0, offline: 0 };
  if (!rollout) {
    return { rolloutId: null, targetPanelUrl: "", previousPanelUrl: "", status: "idle", hasAlert: false, dismissed: false, startedAt: null, finishedAt: null, counts, hosts: [] };
  }
  const hosts = Array.from(rollout.hosts.values(), (entry) => ({ ...entry }));
  counts.total = hosts.length;
  for (const entry of hosts) {
    if (entry.wasOnline) counts.online += 1;
    counts[entry.status] += 1;
  }
  const status: PanelUrlRolloutOverallStatus = counts.testing > 0 ? "running" : (counts.failed > 0 || counts.timeout > 0) ? "error" : counts.offline > 0 ? "warning" : "success";
  return {
    rolloutId: rollout.rolloutId, targetPanelUrl: rollout.targetPanelUrl, previousPanelUrl: rollout.previousPanelUrl,
    status, hasAlert: rollout.hasAlert, dismissed: rollout.dismissed, startedAt: rollout.startedAt, finishedAt: rollout.finishedAt,
    counts, hosts,
  };
}

export function clearPanelUrlRollout() {
  clearRolloutTimer(activeRollout);
  activeRollout = null;
  hostFailureBackoff.clear();
}
registerDatabaseCloseHook(clearPanelUrlRollout);

export function getPanelUrlRolloutStatus(): PanelUrlRolloutSummary {
  if (activeRollout && activeRollout.hostDeadlines.size > 0) expireOverdueRolloutHosts(activeRollout);
  return summarizeRollout(activeRollout);
}

export function dismissPanelUrlRolloutAlert(rolloutId?: string): PanelUrlRolloutSummary {
  if (activeRollout && (!rolloutId || activeRollout.rolloutId === rolloutId)) activeRollout.dismissed = true;
  return summarizeRollout(activeRollout);
}

export async function startPanelUrlRollout(options: StartPanelUrlRolloutOptions): Promise<PanelUrlRolloutSummary> {
  const targetPanelUrl = normalizePanelUrl(options.targetPanelUrl);
  if (!targetPanelUrl) throw new Error("Agent 连接地址必须是有效的 http:// 或 https:// 地址");
  const previousPanelUrl = normalizePanelUrl(options.previousPanelUrl || "");
  const nowFn = options.now ?? Date.now;
  const now = nowFn();
  const timeoutMs = Math.max(100, Math.floor(Number(options.timeoutMs ?? DEFAULT_ROLLOUT_TIMEOUT_MS)));
  const pushPanelUrlFn = options.pushPanelUrl ?? pushAgentPanelUrl;
  const pushRefreshFn = options.pushRefresh ?? pushAgentRefresh;
  const logFn = options.log ?? appendPanelLog;

  clearRolloutTimer(activeRollout);
  const allHosts = options.hosts ?? ((await db.getHosts()) as PanelUrlRolloutHostInput[]);
  const rolloutId = `purl-${now.toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const rollout: ActivePanelUrlRollout = {
    rolloutId, targetPanelUrl, previousPanelUrl, startedAt: now, finishedAt: null,
    hasAlert: false, dismissed: false, timeoutMs, now: nowFn, log: logFn,
    hosts: new Map(), hostDeadlines: new Map(), deadlineTimer: null,
  };

  for (const host of allHosts) {
    const hostId = Number(host?.id || 0);
    if (!Number.isInteger(hostId) || hostId <= 0 || hostAgentPanelUrlOverride(host)) continue;
    const wasOnline = Boolean(host.isOnline);
    rollout.hosts.set(hostId, {
      hostId, hostName: hostDisplayName({ id: hostId, name: host.name }), ip: String(host.ip || "").trim(),
      wasOnline, status: wasOnline ? "testing" : "offline",
      previousPanelUrl, currentPanelUrl: previousPanelUrl,
      verifiedAt: null, updatedAt: now, error: wasOnline ? null : OFFLINE_HOST_REASON,
    });
    hostFailureBackoff.delete(hostId);
    if (wasOnline) {
      rollout.hostDeadlines.set(hostId, now + timeoutMs);
      pushPanelUrlFn(hostId, { targetPanelUrl, rolloutId, issuedAt: now });
      pushRefreshFn(hostId, "panel-url-updated", { urgent: true });
    }
  }

  activeRollout = rollout;
  if (rollout.hostDeadlines.size > 0) scheduleNextDeadline(rollout);
  else rollout.finishedAt = now;
  logFn("info", `[PanelURL] rollout=${rolloutId} started target=${safeLogText(targetPanelUrl, 200)} eligible=${rollout.hosts.size} online=${rollout.hostDeadlines.size}`);
  return summarizeRollout(rollout);
}

export function recordPanelUrlVerification(input: {
  host: { id: number; name?: string | null; ip?: string | null };
  rolloutId?: string; targetPanelUrl?: string; previousPanelUrl?: string; now?: number;
}) {
  const hostId = Number(input.host?.id || 0);
  const now = input.now ?? (activeRollout?.now() ?? Date.now());
  const normalizedTarget = normalizePanelUrl(input.targetPanelUrl || "");
  const normalizedPrev = normalizePanelUrl(input.previousPanelUrl || "");
  const rolloutId = String(input.rolloutId || "").trim();

  if (hostId > 0 && rolloutMatches(activeRollout, rolloutId, normalizedTarget)) {
    const rollout = activeRollout!;
    let entry = rollout.hosts.get(hostId);
    if (!entry) {
      const prev = normalizedPrev || rollout.previousPanelUrl;
      entry = {
        hostId, hostName: hostDisplayName({ id: hostId, name: input.host.name }), ip: String(input.host.ip || "").trim(),
        wasOnline: true, status: "testing", previousPanelUrl: prev, currentPanelUrl: prev,
        verifiedAt: now, updatedAt: now, error: null,
      };
      rollout.hosts.set(hostId, entry);
      armHostDeadline(rollout, hostId, now);
    } else {
      if (entry.status === "offline" || !entry.wasOnline) {
        entry.wasOnline = true;
        if (entry.status === "offline") {
          entry.status = "testing";
          entry.error = null;
          armHostDeadline(rollout, hostId, now);
        }
      }
      entry.verifiedAt = now;
      entry.updatedAt = now;
      if (normalizedPrev && !entry.previousPanelUrl) entry.previousPanelUrl = normalizedPrev;
    }
    rollout.log("info", `[PanelURL] rollout=${rollout.rolloutId} host=${hostId} name=${safeLogText(entry.hostName, 96)} verified target=${safeLogText(normalizedTarget || rollout.targetPanelUrl, 200)}`);
  }

  return { success: true, hostId, verifiedPanelUrl: normalizedTarget || String(input.targetPanelUrl || "").trim() };
}

export function recordPanelUrlStatus(input: {
  host: { id: number; name?: string | null; ip?: string | null };
  rolloutId?: string; status: "applied" | "failed"; targetPanelUrl?: string; currentPanelUrl?: string; error?: string;
  now?: number; log?: (level: "log" | "info" | "warn" | "error", message: string) => void;
}) {
  const hostId = Number(input.host?.id || 0);
  const now = input.now ?? (activeRollout?.now() ?? Date.now());
  const rolloutId = String(input.rolloutId || "").trim();
  const normalizedTarget = normalizePanelUrl(input.targetPanelUrl || "");
  const normalizedCurrent = normalizePanelUrl(input.currentPanelUrl || "");
  const errorText = safeErrorText(input.error);
  const hostName = hostDisplayName({ id: hostId, name: input.host?.name });
  const logFn = input.log ?? activeRollout?.log ?? appendPanelLog;

  if (input.status === "failed") {
    const backoffTarget = normalizedTarget || activeRollout?.targetPanelUrl || "";
    if (hostId > 0 && backoffTarget) hostFailureBackoff.set(hostId, { targetPanelUrl: backoffTarget, until: now + FAILURE_RETRY_BACKOFF_MS });
    logFn("error", `[PanelURL] rollout=${safeLogText(rolloutId || activeRollout?.rolloutId || "-", 64)} host=${hostId} name=${safeLogText(hostName, 96)} status=failed target=${safeLogText(backoffTarget || input.targetPanelUrl, 200)} current=${safeLogText(normalizedCurrent || input.currentPanelUrl, 200)} error=${safeLogText(errorText || "unknown", 240)}`);
  } else {
    if (hostId > 0) hostFailureBackoff.delete(hostId);
    logFn("info", `[PanelURL] rollout=${safeLogText(rolloutId || activeRollout?.rolloutId || "-", 64)} host=${hostId} name=${safeLogText(hostName, 96)} status=applied target=${safeLogText(normalizedTarget || normalizedCurrent || activeRollout?.targetPanelUrl, 200)}`);
  }

  let rollout = activeRollout;
  if (!rollout && input.status === "failed" && normalizedTarget && hostId > 0) {
    rollout = {
      rolloutId: rolloutId || createDriftRolloutId(normalizedTarget),
      targetPanelUrl: normalizedTarget, previousPanelUrl: normalizedCurrent,
      startedAt: now, finishedAt: now, hasAlert: true, dismissed: false, timeoutMs: DEFAULT_ROLLOUT_TIMEOUT_MS,
      now: Date.now, log: logFn, hosts: new Map(), hostDeadlines: new Map(), deadlineTimer: null,
    };
    activeRollout = rollout;
  }

  if (hostId > 0 && rolloutMatches(rollout, rolloutId, normalizedTarget)) {
    const targetRollout = rollout!;
    const existing = targetRollout.hosts.get(hostId);
    const wasAlreadyFailed = Boolean(existing && (existing.status === "failed" || existing.status === "timeout"));
    if (!existing) {
      targetRollout.hosts.set(hostId, {
        hostId, hostName, ip: String(input.host?.ip || "").trim(), wasOnline: true, status: input.status,
        previousPanelUrl: normalizedCurrent || targetRollout.previousPanelUrl,
        currentPanelUrl: normalizedCurrent || (input.status === "applied" ? targetRollout.targetPanelUrl : targetRollout.previousPanelUrl),
        verifiedAt: input.status === "applied" ? now : null, updatedAt: now,
        error: input.status === "failed" ? (errorText || "无法连通新的连接地址") : null,
      });
    } else {
      existing.hostName = hostName;
      if (input.host?.ip) existing.ip = String(input.host.ip).trim();
      if (existing.status === "offline" || !existing.wasOnline) existing.wasOnline = true;
      existing.status = input.status;
      existing.updatedAt = now;
      if (input.status === "applied") {
        existing.currentPanelUrl = normalizedCurrent || normalizedTarget || targetRollout.targetPanelUrl;
        existing.verifiedAt = existing.verifiedAt ?? now;
        existing.error = null;
      } else {
        if (normalizedCurrent) existing.currentPanelUrl = normalizedCurrent;
        existing.error = errorText || "无法连通新的连接地址";
      }
    }
    targetRollout.hostDeadlines.delete(hostId);
    if (input.status === "failed") {
      targetRollout.hasAlert = true;
      if (!wasAlreadyFailed) targetRollout.dismissed = false;
    }
    reconcileRolloutCompletion(targetRollout, now);
    if (targetRollout.hostDeadlines.size > 0) scheduleNextDeadline(targetRollout);
  }
  return { success: true };
}

export function evaluateAgentHeartbeatPanelUrl(input: {
  host: PanelUrlRolloutHostInput; reportedPanelUrl: unknown; configuredPanelUrl: unknown; now?: number;
}): AgentPanelUrlUpdateDirective | null {
  const configured = normalizePanelUrl(String(input.configuredPanelUrl || ""));
  if (!configured || hostAgentPanelUrlOverride(input.host)) return null;
  const reported = normalizePanelUrl(String(input.reportedPanelUrl || ""));
  const hostId = Number(input.host?.id || 0);
  if (!reported || !Number.isInteger(hostId) || hostId <= 0) return null;
  const now = input.now ?? (activeRollout?.now() ?? Date.now());

  if (reported === configured) {
    hostFailureBackoff.delete(hostId);
    if (activeRollout?.targetPanelUrl === configured) {
      const entry = activeRollout.hosts.get(hostId);
      if (entry && entry.status !== "applied") {
        if (entry.status === "offline" || !entry.wasOnline) entry.wasOnline = true;
        Object.assign(entry, { status: "applied", currentPanelUrl: reported, verifiedAt: entry.verifiedAt ?? now, updatedAt: now, error: null });
        activeRollout.hostDeadlines.delete(hostId);
        reconcileRolloutCompletion(activeRollout, now);
        if (activeRollout.hostDeadlines.size > 0) scheduleNextDeadline(activeRollout);
      }
    }
    return null;
  }

  const backoff = hostFailureBackoff.get(hostId);
  if (backoff) {
    if (backoff.targetPanelUrl === configured && now < backoff.until) return null;
    if (now >= backoff.until) hostFailureBackoff.delete(hostId);
  }

  let rolloutId = createDriftRolloutId(configured);
  let issuedAt = now;
  if (activeRollout?.targetPanelUrl === configured) {
    rolloutId = activeRollout.rolloutId;
    issuedAt = activeRollout.startedAt;
    const entry = activeRollout.hosts.get(hostId);
    if (entry?.status === "offline") {
      Object.assign(entry, {
        status: "testing", wasOnline: true, previousPanelUrl: entry.previousPanelUrl || reported,
        currentPanelUrl: reported, updatedAt: now, error: null,
      });
      armHostDeadline(activeRollout, hostId, now);
    }
  }
  return { targetPanelUrl: configured, rolloutId, issuedAt };
}
