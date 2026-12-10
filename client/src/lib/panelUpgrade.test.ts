import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import {
  getPanelChangelogUrl,
  isManualUpdateCheckPending,
  isPanelUpgradeStartPending,
  isTerminalFailedPanelUpgradeStatus,
  PANEL_UPGRADE_REFRESH_KEY,
  pickLatestUpdateInfo,
  readPanelUpgradeRefresh,
  setManualUpdateCheckPending,
  startPanelUpgradeRefresh,
} from "./panelUpgrade";
import { getLanguagePreference, initializeLanguage, setLanguagePreference, t } from "@/i18n";

test("builds direct changelog URLs from version tags or supplied release URLs", () => {
  const directUrl = "https://github.com/crazy0x70/JustForward/releases/tag/v2.3.275";
  const cnbUrl = "https://cnb.cool/crazy0x70/JustForward/-/releases/tag/v2.3.275";

  assert.equal(getPanelChangelogUrl("2.3.275"), directUrl);
  assert.equal(getPanelChangelogUrl("v2.3.275"), directUrl);
  assert.equal(getPanelChangelogUrl(null, cnbUrl), cnbUrl);
  assert.equal(getPanelChangelogUrl(), "https://github.com/crazy0x70/JustForward/releases");
});

test("pickLatestUpdateInfo selects newer checkedAt and manual pending state toggles cleanly", () => {
  const older = { latestVersion: "v0.0.6", checkedAt: "2026-12-09T01:00:00Z" };
  const newer = { latestVersion: "v0.0.7", checkedAt: "2026-12-09T02:00:00Z" };
  assert.equal(pickLatestUpdateInfo(older, newer), newer);
  assert.equal(pickLatestUpdateInfo(newer, older), newer);
  assert.equal(pickLatestUpdateInfo(older, null), older);
  assert.equal(pickLatestUpdateInfo(null, newer), newer);
  assert.equal(pickLatestUpdateInfo(null, null), null);

  assert.equal(isManualUpdateCheckPending(), false);
  setManualUpdateCheckPending(true);
  assert.equal(isManualUpdateCheckPending(), true);
  setManualUpdateCheckPending(false);
  assert.equal(isManualUpdateCheckPending(), false);
});

function refreshHarness(deadline = 9000, initialNow = 1000) {
  let now = initialNow;
  let refreshed = 0;
  let nextId = 0;
  const callbacks = new Map<number, () => void>();
  const countdown: number[] = [];
  const timers = {
    setInterval: (callback: () => void) => { callbacks.set(++nextId, callback); return nextId; },
    setTimeout: (callback: () => void) => { callbacks.set(++nextId, callback); return nextId; },
    clearInterval: (id: number) => { callbacks.delete(id); },
    clearTimeout: (id: number) => { callbacks.delete(id); },
  } as Pick<Window, "setInterval" | "clearInterval" | "setTimeout" | "clearTimeout">;
  const controller = startPanelUpgradeRefresh(deadline, {
    now: () => now, timers,
    onCountdown: seconds => countdown.push(seconds),
    onRefresh: () => { refreshed++; },
  });
  return { controller, callbacks, countdown, refreshed: () => refreshed, setNow: (value: number) => { now = value; } };
}

test("upgrade countdown uses elapsed wall time instead of counting timer ticks", () => {
  const h = refreshHarness();
  assert.deepEqual(h.countdown, [8]);
  h.setNow(4200);
  h.controller.check();
  assert.deepEqual(h.countdown, [8, 5]);
  assert.equal(h.refreshed(), 0);
  h.setNow(8999);
  h.controller.check();
  assert.equal(h.countdown.at(-1), 1);
  h.setNow(9000);
  h.controller.check();
  assert.equal(h.countdown.at(-1), 0);
  assert.equal(h.refreshed(), 1);
  assert.equal(h.callbacks.size, 0);
});

test("background timer or resume event refreshes once after a throttled/frozen deadline", () => {
  for (const resumeByEvent of [true, false]) {
    const h = refreshHarness();
    const staleCallbacks = [...h.callbacks.values()];
    h.setNow(75000);
    if (resumeByEvent) h.controller.check();
    else staleCallbacks[0]();
    for (const callback of staleCallbacks) callback();
    h.controller.check();
    assert.equal(h.refreshed(), 1);
    assert.deepEqual(h.countdown, [8, 0]);
  }
});

test("unmount cleanup stops callbacks; remount preserves the original deadline", () => {
  const h = refreshHarness();
  const callbacks = [...h.callbacks.values()];
  h.controller.dispose();
  h.setNow(9500);
  for (const callback of callbacks) callback();
  assert.equal(h.refreshed(), 0);
  assert.equal(h.callbacks.size, 0);
  const resumed = refreshHarness(9000, 9500);
  assert.deepEqual(resumed.countdown, [0]);
  assert.equal(resumed.refreshed(), 1);
});

test("refresh session persists both deadlines and completed job identity without accepting corrupt data", () => {
  const storage = (raw: string | null) => ({ getItem: (key: string) => { assert.equal(key, PANEL_UPGRADE_REFRESH_KEY); return raw; } });
  const pending = { jobKey: "upgrade:2.3.285:1000", deadline: 9000 };
  assert.deepEqual(readPanelUpgradeRefresh(storage(JSON.stringify(pending))), { ...pending, completed: false });
  assert.deepEqual(readPanelUpgradeRefresh(storage(JSON.stringify({ ...pending, completed: true }))), { ...pending, completed: true });
  for (const raw of [null, "not json", "{}", "null", '{"jobKey":"x","deadline":"9000"}', '{"jobKey":"","deadline":9000}']) {
    assert.equal(readPanelUpgradeRefresh(storage(raw)), null);
  }
});

test("upgrade status observers allow background polling and the layout handles resume events", () => {
  for (const file of ["client/src/components/DashboardLayout.tsx", "client/src/pages/Settings.tsx"]) {
    const source = readFileSync(file, "utf8");
    const query = source.slice(source.indexOf("trpc.system.upgradeStatus.useQuery"));
    assert.match(query.slice(0, 650), /refetchIntervalInBackground: true/);
  }
  const layout = readFileSync("client/src/components/DashboardLayout.tsx", "utf8");
  for (const event of ["focus", "pageshow", "visibilitychange"]) {
    assert.ok(layout.includes(`addEventListener("${event}", refresh.check)`));
    assert.ok(layout.includes(`removeEventListener("${event}", refresh.check)`));
  }
  assert.doesNotMatch(layout, /setUpgradeRefreshCountdown\(\(value\)/);
  assert.match(layout, /const upgradeEnabled = !!upgradeStatus\?\.upgradeEnabled;/);
  assert.doesNotMatch(layout, /useDockerUpgradeScript|isPanelRollbackTask/);
  assert.doesNotMatch(layout, /upgradeStatus\?\.upgradeEnabled === false/);
  assert.match(layout, /isPanelUpgradeStartPending\(data\)/);
  assert.match(layout, /!isPanelVersionTaskVisible && Boolean\(effectiveUpdateInfo\?\.pendingReason\)/);
  assert.match(layout, /isTerminalFailedPanelUpgradeStatus\(upgradeStatus\?\.job\?\.status\)/);
  assert.match(layout, /utils\.system\.upgradeStatus\.setData\(undefined,/);
});

test("isPanelUpgradeStartPending and isTerminalFailedPanelUpgradeStatus detect pending and failed states", () => {
  assert.equal(isPanelUpgradeStartPending({ success: false, pendingReason: "Docker image still building" }), true);
  assert.equal(isPanelUpgradeStartPending({ success: false }), true);
  assert.equal(isPanelUpgradeStartPending({ success: true, pendingReason: "Waiting for assets" }), true);
  assert.equal(isPanelUpgradeStartPending({ success: true, pendingReason: null }), false);
  assert.equal(isPanelUpgradeStartPending({ success: true }), false);
  assert.equal(isPanelUpgradeStartPending(null), false);

  assert.equal(isTerminalFailedPanelUpgradeStatus("error"), true);
  assert.equal(isTerminalFailedPanelUpgradeStatus("waiting_assets"), true);
  assert.equal(isTerminalFailedPanelUpgradeStatus("running"), false);
  assert.equal(isTerminalFailedPanelUpgradeStatus("success"), false);
  assert.equal(isTerminalFailedPanelUpgradeStatus("idle"), false);
  assert.equal(isTerminalFailedPanelUpgradeStatus(undefined), false);
});

test("English panel upgrade dialog copy interpolates cleanly without Chinese or stray punctuation", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("en");
    await initializeLanguage();
    const rendered = [
      t("GitHub Actions 正在生成 Docker 镜像，请稍后重新检查更新。"),
      t("升级失败"),
      t("升级任务执行失败，请到系统设置查看日志。"),
      t("升级任务已完成，面板正在重启。{0}。", [t("{0} 秒后自动刷新", [8])]),
    ];
    assert.equal(rendered[0], "GitHub Actions is still building the Docker image. Please check for updates again later.");
    assert.equal(rendered[1], "Upgrade Failed");
    assert.equal(rendered[2], "Upgrade failed. Check the logs in System Settings.");
    assert.equal(rendered[3], "Upgrade completed. The panel is restarting. Refreshing in 8s.");
    for (const line of rendered) {
      assert.doesNotMatch(line, /\p{Script=Han}|。/u, line);
    }
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});
