import { useSyncExternalStore } from "react";

export const PANEL_UPGRADE_REFRESH_DELAY_SECONDS = 8;
export const PANEL_UPGRADE_REFRESH_DELAY_MS = PANEL_UPGRADE_REFRESH_DELAY_SECONDS * 1000;

export const PANEL_UPGRADE_REFRESH_KEY = "justforward.panel.upgradeRefresh";
export type PanelUpgradeRefresh = { jobKey: string; deadline: number; completed?: boolean };

export function readPanelUpgradeRefresh(storage: Pick<Storage, "getItem">): PanelUpgradeRefresh | null {
  try {
    const value = JSON.parse(storage.getItem(PANEL_UPGRADE_REFRESH_KEY) || "null");
    if (!value || typeof value.jobKey !== "string" || !value.jobKey || !Number.isFinite(value.deadline) || value.deadline <= 0) return null;
    return { jobKey: value.jobKey, deadline: value.deadline, completed: value.completed === true };
  } catch {
    return null;
  }
}

// Timers can be throttled in hidden tabs. Always derive the countdown from wall time,
// and expose check() so focus/pageshow/visibility events can catch up after a freeze.
export function startPanelUpgradeRefresh(
  deadline: number,
  options: {
    now: () => number;
    timers: Pick<Window, "setInterval" | "clearInterval" | "setTimeout" | "clearTimeout">;
    onCountdown: (seconds: number) => void;
    onRefresh: () => void;
  },
) {
  let stopped = false;
  let interval: number | undefined;
  let timeout: number | undefined;
  const dispose = () => {
    stopped = true;
    if (interval !== undefined) options.timers.clearInterval(interval);
    if (timeout !== undefined) options.timers.clearTimeout(timeout);
  };
  const check = () => {
    if (stopped) return;
    const remaining = Math.max(0, Math.ceil((deadline - options.now()) / 1000));
    options.onCountdown(remaining);
    if (remaining === 0) {
      dispose();
      options.onRefresh();
    }
  };
  interval = options.timers.setInterval(check, 1000);
  timeout = options.timers.setTimeout(check, Math.max(0, deadline - options.now()));
  check();
  return { check, dispose };
}

let manualUpdateCheckPending = false;
const manualUpdateCheckListeners = new Set<() => void>();

export function setManualUpdateCheckPending(pending: boolean) {
  const next = Boolean(pending);
  if (manualUpdateCheckPending === next) return;
  manualUpdateCheckPending = next;
  manualUpdateCheckListeners.forEach((listener) => listener());
}

export function isManualUpdateCheckPending() {
  return manualUpdateCheckPending;
}

function subscribeManualUpdateCheckPending(listener: () => void) {
  manualUpdateCheckListeners.add(listener);
  return () => {
    manualUpdateCheckListeners.delete(listener);
  };
}

export function useManualUpdateCheckPending() {
  return useSyncExternalStore(
    subscribeManualUpdateCheckPending,
    isManualUpdateCheckPending,
    isManualUpdateCheckPending,
  );
}

export function pickLatestUpdateInfo<T extends { checkedAt?: string | null }>(
  a: T | null | undefined,
  b: T | null | undefined,
): T | null {
  if (!a && !b) return null;
  if (!a) return b ?? null;
  if (!b) return a;
  const timeA = a.checkedAt ? Date.parse(a.checkedAt) : Number.NaN;
  const timeB = b.checkedAt ? Date.parse(b.checkedAt) : Number.NaN;
  if (Number.isFinite(timeA) && Number.isFinite(timeB)) {
    return timeB > timeA ? b : a;
  }
  if (Number.isFinite(timeB) && !Number.isFinite(timeA)) return b;
  return a;
}

const PANEL_RELEASES_URL = "https://github.com/crazy0x70/JustForward/releases";

export function getPanelChangelogUrl(
  version?: string | null,
  releaseUrl?: string | null,
) {
  if (releaseUrl) return releaseUrl;
  const normalizedVersion = String(version || "").trim();
  if (!normalizedVersion) return PANEL_RELEASES_URL;
  const tag = normalizedVersion.startsWith("v") ? normalizedVersion : `v${normalizedVersion}`;
  return `${PANEL_RELEASES_URL}/tag/${encodeURIComponent(tag)}`;
}

export function isPanelUpgradeStartPending(
  result: { success?: boolean | null; pendingReason?: string | null } | null | undefined,
): boolean {
  return Boolean(result?.pendingReason) || result?.success === false;
}

export function isTerminalFailedPanelUpgradeStatus(status: string | null | undefined): boolean {
  return status === "error" || status === "waiting_assets";
}

export function getPanelUpgradeProgress(
  job: any,
  t: (text: string) => string,
  labels?: { success?: string; runningFallback?: string; idle?: string },
) {
  const status = job?.status || "idle";
  const logs = Array.isArray(job?.logs) ? job.logs.join("\n") : "";
  const matched = (patterns: RegExp[]) => patterns.some((pattern) => pattern.test(logs));
  const steps = [
    { label: t("准备升级"), done: status !== "idle" && matched([/开始升级/i, /Starting panel/i, /start/i]) },
    { label: t("检查发布资产"), done: matched([/Release assets/i, /Checking release assets/i, /not available yet/i, /still building/i, /发布资产/i, /构建完成/i, /Docker image/i]) },
    { label: t("下载或拉取资产"), done: matched([/Pulling image/i, /Downloaded newer image/i, /Image is up to date/i, /load metadata/i, /load build context/i, /transferring context/i, /downloaded/i]) },
    { label: t("安装并重启"), done: matched([/Container .* (Creating|Created|Starting|Started|restarting)/i, /Container restarting/i, /docker compose up/i, /已启动/i, /recreate/i, /Restarting container/i]) },
  ];
  if (status === "success") {
    return { percent: 100, label: labels?.success || t("升级完成"), steps: steps.map((s) => ({ ...s, done: true, active: false })) };
  }
  if (status === "waiting_assets") {
    return { percent: 34, label: t("等待 GitHub Actions 构建发布资产"), steps: steps.map((s, i) => ({ ...s, done: i === 0, active: i === 1 })) };
  }
  if (status === "error" || status === "running") {
    const doneCount = steps.filter((s) => s.done).length;
    const activeIndex = Math.min(doneCount, steps.length - 1);
    const percent = status === "error" ? Math.max(10, doneCount * 22) : Math.min(92, Math.max(12, doneCount * 22 + 8));
    const label = status === "error" ? t("升级异常") : steps[activeIndex]?.label || labels?.runningFallback || t("正在升级");
    return { percent, label, steps: steps.map((s, i) => ({ ...s, active: i === activeIndex && !s.done })) };
  }
  return { percent: 0, label: labels?.idle || t("等待升级"), steps: steps.map((s) => ({ ...s, active: false })) };
}
