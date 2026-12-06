import crypto from "crypto";
import * as db from "./db";
import { appendPanelLog } from "./_core/panelLogger";
import { normalizePanelUrl } from "./agentPanelUrl";
import {
  pushAgentPanelUrl,
  pushAgentRefresh,
  type AgentPanelUrlPushPayload,
} from "./agentEvents";
import { registerDatabaseCloseHook } from "./dbRuntime";
import { hostAgentPanelUrlOverride } from "../shared/agentPanelUrl";

export type PanelUrlHostRolloutStatus = "testing" | "applied" | "failed" | "timeout" | "offline";
export type PanelUrlRolloutOverallStatus = "idle" | "running" | "success" | "warning" | "error";

export type PanelUrlRolloutHostState = {
  hostId: number;
  hostName: string;
  ip: string;
  wasOnline: boolean;
  status: PanelUrlHostRolloutStatus;
  previousPanelUrl: string;
  currentPanelUrl: string;
  verifiedAt: number | null;
  updatedAt: number;
  error: string | null;
};

export type PanelUrlRolloutCounts = {
  total: number;
  online: number;
  testing: number;
  applied: number;
  failed: number;
  timeout: number;
  offline: number;
};

export type PanelUrlRolloutSummary = {
  rolloutId: string | null;
  targetPanelUrl: string;
  previousPanelUrl: string;
  status: PanelUrlRolloutOverallStatus;
  hasAlert: boolean;
  dismissed: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  counts: PanelUrlRolloutCounts;
  hosts: PanelUrlRolloutHostState[];
};

export type AgentPanelUrlUpdateDirective = {
  targetPanelUrl: string;
  rolloutId: string;
  issuedAt: number;
};

export type PanelUrlRolloutHostInput = {
  id: number;
  name?: string | null;
  ip?: string | null;
  isOnline?: boolean | null;
  lastHeartbeat?: unknown;
  agentPanelUrlEnabled?: boolean | number | string | null;
  agentPanelUrl?: string | null;
};

export type StartPanelUrlRolloutOptions = {
  targetPanelUrl: string;
  previousPanelUrl?: string;
  hosts?: PanelUrlRolloutHostInput[];
  timeoutMs?: number;
  now?: () => number;
  pushPanelUrl?: (hostId: number, payload: AgentPanelUrlPushPayload) => boolean;
  pushRefresh?: (hostId: number, reason: string, options?: { urgent?: boolean }) => boolean;
  log?: (level: "log" | "info" | "warn" | "error", message: string) => void;
};

type ActivePanelUrlRollout = {
  rolloutId: string;
  targetPanelUrl: string;
  previousPanelUrl: string;
  startedAt: number;
  finishedAt: number | null;
  hasAlert: boolean;
  dismissed: boolean;
  timeoutMs: number;
  now: () => number;
  log: (level: "log" | "info" | "warn" | "error", message: string) => void;
  hosts: Map<number, PanelUrlRolloutHostState>;
  hostDeadlines: Map<number, number>;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
};

const DEFAULT_ROLLOUT_TIMEOUT_MS = 15_000;
const FAILURE_RETRY_BACKOFF_MS = 60_000;
const OFFLINE_HOST_REASON = "主机当前离线，恢复上线后将自动同步新地址";
const TIMEOUT_HOST_REASON = "通信测试超时：Agent 无法连通新连接地址，或 Agent 版本较旧不支持远程更新";

let activeRollout: ActivePanelUrlRollout | null = null;
const hostFailureBackoff = new Map<number, { targetPanelUrl: string; until: number }>();

function safeLogText(value: unknown, limit = 160): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, limit) || "-";
}

function safeErrorText(value: unknown, limit = 300): string {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}...` : cleaned;
}

function hostDisplayName(host: { id: number; name?: string | null }): string {
  const name = String(host?.name || "").trim();
  return name || `Host #${host.id}`;
}

function clearRolloutTimer(rollout: ActivePanelUrlRollout | null) {
  if (rollout?.deadlineTimer) {
    clearTimeout(rollout.deadlineTimer);
    rollout.deadlineTimer = null;
  }
}

function scheduleNextDeadline(rollout: ActivePanelUrlRollout) {
  clearRolloutTimer(rollout);
  if (activeRollout !== rollout) return;
  let earliestDeadline = Number.POSITIVE_INFINITY;
  for (const [hostId, deadline] of rollout.hostDeadlines) {
    const entry = rollout.hosts.get(hostId);
    if (!entry || entry.status !== "testing") {
      rollout.hostDeadlines.delete(hostId);
      continue;
    }
    if (deadline < earliestDeadline) earliestDeadline = deadline;
  }
  if (!Number.isFinite(earliestDeadline)) return;
  const delayMs = Math.max(1, earliestDeadline - rollout.now());
  rollout.deadlineTimer = setTimeout(() => {
    rollout.deadlineTimer = null;
    expireOverdueRolloutHosts(rollout);
  }, delayMs);
  rollout.deadlineTimer.unref?.();
}

function expireOverdueRolloutHosts(rollout: ActivePanelUrlRollout) {
  if (activeRollout !== rollout) return;
  const now = rollout.now();
  let timedOutAny = false;
  for (const [hostId, deadline] of Array.from(rollout.hostDeadlines.entries())) {
    const entry = rollout.hosts.get(hostId);
    if (!entry || entry.status !== "testing") {
      rollout.hostDeadlines.delete(hostId);
      continue;
    }
    if (deadline > now) continue;
    rollout.hostDeadlines.delete(hostId);
    entry.status = "timeout";
    entry.error = TIMEOUT_HOST_REASON;
    entry.updatedAt = now;
    rollout.hasAlert = true;
    rollout.dismissed = false;
    timedOutAny = true;
    rollout.log(
      "error",
      `[PanelURL] rollout=${rollout.rolloutId} host=${entry.hostId} name=${safeLogText(entry.hostName, 96)} status=timeout target=${safeLogText(rollout.targetPanelUrl, 200)}`,
    );
  }
  reconcileRolloutCompletion(rollout, now);
  if (rollout.hostDeadlines.size > 0) {
    scheduleNextDeadline(rollout);
  } else if (timedOutAny && rollout.finishedAt === null) {
    rollout.finishedAt = now;
  }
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
    if (rollout.finishedAt === null) {
      rollout.finishedAt = now;
    }
  }
  if (!hasUnresolvedFailure && rollout.hasAlert) {
    rollout.hasAlert = false;
  }
}

function summarizeRollout(rollout: ActivePanelUrlRollout | null): PanelUrlRolloutSummary {
  if (!rollout) {
    return {
      rolloutId: null,
      targetPanelUrl: "",
      previousPanelUrl: "",
      status: "idle",
      hasAlert: false,
      dismissed: false,
      startedAt: null,
      finishedAt: null,
      counts: {
        total: 0,
        online: 0,
        testing: 0,
        applied: 0,
        failed: 0,
        timeout: 0,
        offline: 0,
      },
      hosts: [],
    };
  }

  const hosts = Array.from(rollout.hosts.values()).map((entry) => ({ ...entry }));
  const counts: PanelUrlRolloutCounts = {
    total: hosts.length,
    online: 0,
    testing: 0,
    applied: 0,
    failed: 0,
    timeout: 0,
    offline: 0,
  };
  for (const entry of hosts) {
    if (entry.wasOnline) counts.online += 1;
    counts[entry.status] += 1;
  }

  let status: PanelUrlRolloutOverallStatus = "success";
  if (counts.testing > 0) {
    status = "running";
  } else if (counts.failed > 0 || counts.timeout > 0) {
    status = "error";
  } else if (counts.offline > 0) {
    status = "warning";
  }

  return {
    rolloutId: rollout.rolloutId,
    targetPanelUrl: rollout.targetPanelUrl,
    previousPanelUrl: rollout.previousPanelUrl,
    status,
    hasAlert: rollout.hasAlert,
    dismissed: rollout.dismissed,
    startedAt: rollout.startedAt,
    finishedAt: rollout.finishedAt,
    counts,
    hosts,
  };
}

function createDriftRolloutId(targetPanelUrl: string): string {
  const hash = crypto.createHash("sha256").update(targetPanelUrl).digest("hex").slice(0, 10);
  return `drift-${hash}`;
}

export function clearPanelUrlRollout() {
  clearRolloutTimer(activeRollout);
  activeRollout = null;
  hostFailureBackoff.clear();
}

registerDatabaseCloseHook(() => {
  clearPanelUrlRollout();
});

export function getPanelUrlRolloutStatus(): PanelUrlRolloutSummary {
  if (activeRollout && activeRollout.hostDeadlines.size > 0) {
    expireOverdueRolloutHosts(activeRollout);
  }
  return summarizeRollout(activeRollout);
}

export function dismissPanelUrlRolloutAlert(rolloutId?: string): PanelUrlRolloutSummary {
  if (activeRollout && (!rolloutId || activeRollout.rolloutId === rolloutId)) {
    activeRollout.dismissed = true;
  }
  return summarizeRollout(activeRollout);
}

export async function startPanelUrlRollout(
  options: StartPanelUrlRolloutOptions,
): Promise<PanelUrlRolloutSummary> {
  const targetPanelUrl = normalizePanelUrl(options.targetPanelUrl);
  if (!targetPanelUrl) {
    throw new Error("Agent 连接地址必须是有效的 http:// 或 https:// 地址");
  }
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
    rolloutId,
    targetPanelUrl,
    previousPanelUrl,
    startedAt: now,
    finishedAt: null,
    hasAlert: false,
    dismissed: false,
    timeoutMs,
    now: nowFn,
    log: logFn,
    hosts: new Map(),
    hostDeadlines: new Map(),
    deadlineTimer: null,
  };

  for (const host of allHosts) {
    const hostId = Number(host?.id || 0);
    if (!Number.isInteger(hostId) || hostId <= 0) continue;
    // Hosts with an explicit per-host panel URL override stay isolated from global rollouts.
    if (hostAgentPanelUrlOverride(host)) continue;

    const wasOnline = Boolean(host.isOnline);
    const entry: PanelUrlRolloutHostState = {
      hostId,
      hostName: hostDisplayName({ id: hostId, name: host.name }),
      ip: String(host.ip || "").trim(),
      wasOnline,
      status: wasOnline ? "testing" : "offline",
      previousPanelUrl,
      currentPanelUrl: previousPanelUrl,
      verifiedAt: null,
      updatedAt: now,
      error: wasOnline ? null : OFFLINE_HOST_REASON,
    };
    rollout.hosts.set(hostId, entry);
    hostFailureBackoff.delete(hostId);

    if (wasOnline) {
      rollout.hostDeadlines.set(hostId, now + timeoutMs);
      pushPanelUrlFn(hostId, {
        targetPanelUrl,
        rolloutId,
        issuedAt: now,
      });
      pushRefreshFn(hostId, "panel-url-updated", { urgent: true });
    }
  }

  activeRollout = rollout;
  if (rollout.hostDeadlines.size > 0) {
    scheduleNextDeadline(rollout);
  } else {
    rollout.finishedAt = now;
  }

  logFn(
    "info",
    `[PanelURL] rollout=${rolloutId} started target=${safeLogText(targetPanelUrl, 200)} eligible=${rollout.hosts.size} online=${rollout.hostDeadlines.size}`,
  );
  return summarizeRollout(rollout);
}

export function recordPanelUrlVerification(input: {
  host: { id: number; name?: string | null; ip?: string | null };
  rolloutId?: string;
  targetPanelUrl?: string;
  previousPanelUrl?: string;
  now?: number;
}) {
  const hostId = Number(input.host?.id || 0);
  const now = input.now ?? (activeRollout?.now() ?? Date.now());
  const normalizedTarget = normalizePanelUrl(input.targetPanelUrl || "");
  const normalizedPrev = normalizePanelUrl(input.previousPanelUrl || "");
  const rolloutId = String(input.rolloutId || "").trim();

  if (
    activeRollout
    && hostId > 0
    && (
      (rolloutId && activeRollout.rolloutId === rolloutId)
      || (normalizedTarget && activeRollout.targetPanelUrl === normalizedTarget)
    )
  ) {
    let entry = activeRollout.hosts.get(hostId);
    if (!entry) {
      entry = {
        hostId,
        hostName: hostDisplayName({ id: hostId, name: input.host.name }),
        ip: String(input.host.ip || "").trim(),
        wasOnline: true,
        status: "testing",
        previousPanelUrl: normalizedPrev || activeRollout.previousPanelUrl,
        currentPanelUrl: normalizedPrev || activeRollout.previousPanelUrl,
        verifiedAt: now,
        updatedAt: now,
        error: null,
      };
      activeRollout.hosts.set(hostId, entry);
    } else {
      if (entry.status === "offline" || !entry.wasOnline) {
        entry.wasOnline = true;
        if (entry.status === "offline") {
          entry.status = "testing";
          entry.error = null;
          activeRollout.finishedAt = null;
          activeRollout.hostDeadlines.set(hostId, now + activeRollout.timeoutMs);
          scheduleNextDeadline(activeRollout);
        }
      }
      entry.verifiedAt = now;
      entry.updatedAt = now;
      if (normalizedPrev && !entry.previousPanelUrl) {
        entry.previousPanelUrl = normalizedPrev;
      }
    }
    activeRollout.log(
      "info",
      `[PanelURL] rollout=${activeRollout.rolloutId} host=${hostId} name=${safeLogText(entry.hostName, 96)} verified target=${safeLogText(normalizedTarget || activeRollout.targetPanelUrl, 200)}`,
    );
  }

  return {
    success: true,
    hostId,
    verifiedPanelUrl: normalizedTarget || String(input.targetPanelUrl || "").trim(),
  };
}

export function recordPanelUrlStatus(input: {
  host: { id: number; name?: string | null; ip?: string | null };
  rolloutId?: string;
  status: "applied" | "failed";
  targetPanelUrl?: string;
  currentPanelUrl?: string;
  error?: string;
  now?: number;
  log?: (level: "log" | "info" | "warn" | "error", message: string) => void;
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
    if (hostId > 0 && backoffTarget) {
      hostFailureBackoff.set(hostId, {
        targetPanelUrl: backoffTarget,
        until: now + FAILURE_RETRY_BACKOFF_MS,
      });
    }
    logFn(
      "error",
      `[PanelURL] rollout=${safeLogText(rolloutId || activeRollout?.rolloutId || "-", 64)} host=${hostId} name=${safeLogText(hostName, 96)} status=failed target=${safeLogText(backoffTarget || input.targetPanelUrl, 200)} current=${safeLogText(normalizedCurrent || input.currentPanelUrl, 200)} error=${safeLogText(errorText || "unknown", 240)}`,
    );
  } else {
    if (hostId > 0) hostFailureBackoff.delete(hostId);
    logFn(
      "info",
      `[PanelURL] rollout=${safeLogText(rolloutId || activeRollout?.rolloutId || "-", 64)} host=${hostId} name=${safeLogText(hostName, 96)} status=applied target=${safeLogText(normalizedTarget || normalizedCurrent || activeRollout?.targetPanelUrl, 200)}`,
    );
  }

  let rollout = activeRollout;
  const matchesActive = Boolean(
    rollout
    && (
      (rolloutId && rollout.rolloutId === rolloutId)
      || (normalizedTarget && rollout.targetPanelUrl === normalizedTarget)
    ),
  );

  // If a drift-guard update failed after a panel restart (no in-memory rollout),
  // surface a rollout record so admins still receive the failure alert banner.
  if (!matchesActive && input.status === "failed" && normalizedTarget && hostId > 0 && !rollout) {
    rollout = {
      rolloutId: rolloutId || createDriftRolloutId(normalizedTarget),
      targetPanelUrl: normalizedTarget,
      previousPanelUrl: normalizedCurrent,
      startedAt: now,
      finishedAt: now,
      hasAlert: true,
      dismissed: false,
      timeoutMs: DEFAULT_ROLLOUT_TIMEOUT_MS,
      now: Date.now,
      log: logFn,
      hosts: new Map(),
      hostDeadlines: new Map(),
      deadlineTimer: null,
    };
    activeRollout = rollout;
  }

  if (rollout && hostId > 0 && (matchesActive || rollout === activeRollout)) {
    const targetMatchesRollout =
      (rolloutId && rollout.rolloutId === rolloutId)
      || (normalizedTarget && rollout.targetPanelUrl === normalizedTarget);
    if (targetMatchesRollout) {
      let entry = rollout.hosts.get(hostId);
      const wasAlreadyFailed = Boolean(entry && (entry.status === "failed" || entry.status === "timeout"));
      if (!entry) {
        entry = {
          hostId,
          hostName,
          ip: String(input.host?.ip || "").trim(),
          wasOnline: true,
          status: input.status,
          previousPanelUrl: normalizedCurrent || rollout.previousPanelUrl,
          currentPanelUrl: normalizedCurrent || (input.status === "applied" ? rollout.targetPanelUrl : rollout.previousPanelUrl),
          verifiedAt: input.status === "applied" ? now : null,
          updatedAt: now,
          error: input.status === "failed" ? (errorText || "无法连通新的连接地址") : null,
        };
        rollout.hosts.set(hostId, entry);
      } else {
        entry.hostName = hostName;
        if (input.host?.ip) entry.ip = String(input.host.ip).trim();
        if (entry.status === "offline" || !entry.wasOnline) {
          entry.wasOnline = true;
        }
        entry.status = input.status;
        entry.updatedAt = now;
        if (input.status === "applied") {
          entry.currentPanelUrl = normalizedCurrent || normalizedTarget || rollout.targetPanelUrl;
          entry.verifiedAt = entry.verifiedAt ?? now;
          entry.error = null;
        } else {
          if (normalizedCurrent) entry.currentPanelUrl = normalizedCurrent;
          entry.error = errorText || "无法连通新的连接地址";
        }
      }
      rollout.hostDeadlines.delete(hostId);
      if (input.status === "failed") {
        rollout.hasAlert = true;
        if (!wasAlreadyFailed) {
          rollout.dismissed = false;
        }
      }
      reconcileRolloutCompletion(rollout, now);
      if (rollout.hostDeadlines.size > 0) {
        scheduleNextDeadline(rollout);
      }
    }
  }

  return { success: true };
}

export function evaluateAgentHeartbeatPanelUrl(input: {
  host: PanelUrlRolloutHostInput;
  reportedPanelUrl: unknown;
  configuredPanelUrl: unknown;
  now?: number;
}): AgentPanelUrlUpdateDirective | null {
  const configured = normalizePanelUrl(String(input.configuredPanelUrl || ""));
  if (!configured) return null;
  if (hostAgentPanelUrlOverride(input.host)) return null;

  const reported = normalizePanelUrl(String(input.reportedPanelUrl || ""));
  if (!reported) return null;

  const hostId = Number(input.host?.id || 0);
  if (!Number.isInteger(hostId) || hostId <= 0) return null;
  const now = input.now ?? (activeRollout?.now() ?? Date.now());

  if (reported === configured) {
    hostFailureBackoff.delete(hostId);
    if (activeRollout && activeRollout.targetPanelUrl === configured) {
      const entry = activeRollout.hosts.get(hostId);
      if (
        entry
        && (
          entry.status === "testing"
          || entry.status === "offline"
          || entry.status === "timeout"
          || entry.status === "failed"
        )
      ) {
        if (entry.status === "offline" || !entry.wasOnline) {
          entry.wasOnline = true;
        }
        entry.status = "applied";
        entry.currentPanelUrl = reported;
        entry.verifiedAt = entry.verifiedAt ?? now;
        entry.updatedAt = now;
        entry.error = null;
        activeRollout.hostDeadlines.delete(hostId);
        reconcileRolloutCompletion(activeRollout, now);
        if (activeRollout.hostDeadlines.size > 0) {
          scheduleNextDeadline(activeRollout);
        }
      }
    }
    return null;
  }

  const backoff = hostFailureBackoff.get(hostId);
  if (backoff && backoff.targetPanelUrl === configured && now < backoff.until) {
    return null;
  }
  if (backoff && now >= backoff.until) {
    hostFailureBackoff.delete(hostId);
  }

  let rolloutId = createDriftRolloutId(configured);
  let issuedAt = now;

  if (activeRollout && activeRollout.targetPanelUrl === configured) {
    rolloutId = activeRollout.rolloutId;
    issuedAt = activeRollout.startedAt;
    const entry = activeRollout.hosts.get(hostId);
    if (entry && entry.status === "offline") {
      entry.status = "testing";
      entry.wasOnline = true;
      entry.previousPanelUrl = entry.previousPanelUrl || reported;
      entry.currentPanelUrl = reported;
      entry.updatedAt = now;
      entry.error = null;
      activeRollout.finishedAt = null;
      activeRollout.hostDeadlines.set(hostId, now + activeRollout.timeoutMs);
      scheduleNextDeadline(activeRollout);
    }
  }

  return {
    targetPanelUrl: configured,
    rolloutId,
    issuedAt,
  };
}
