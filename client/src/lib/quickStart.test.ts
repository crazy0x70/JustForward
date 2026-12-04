import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { evaluateQuickStart } from "./quickStart";

test("evaluateQuickStart tracks each onboarding item independently and marks allDone only when all 3 steps finish", () => {
  assert.deepEqual(
    evaluateQuickStart({ totalHosts: 0, onlineHosts: 0, totalTunnels: 0, totalForwardGroups: 0, totalRules: 0 }),
    { hostsDone: false, linksDone: false, rulesDone: false, completedCount: 0, allDone: false },
  );

  assert.deepEqual(
    evaluateQuickStart({ totalHosts: 1, onlineHosts: 1, totalTunnels: 0, totalForwardGroups: 0, totalRules: 0 }),
    { hostsDone: true, linksDone: false, rulesDone: false, completedCount: 1, allDone: false },
  );

  assert.deepEqual(
    evaluateQuickStart({ totalHosts: 1, onlineHosts: 1, totalTunnels: 1, totalForwardGroups: 0, totalRules: 0 }),
    { hostsDone: true, linksDone: true, rulesDone: false, completedCount: 2, allDone: false },
  );

  assert.deepEqual(
    evaluateQuickStart({ totalHosts: 1, onlineHosts: 1, totalTunnels: 0, totalForwardGroups: 1, totalRules: 2 }),
    { hostsDone: true, linksDone: true, rulesDone: true, completedCount: 3, allDone: true },
  );
});

test("Home.tsx renders Quick Start checked badges and hides Quick Start when all items are completed", () => {
  const homeSrc = fs.readFileSync(path.join(process.cwd(), "client/src/pages/Home.tsx"), "utf8");
  assert.match(homeSrc, /trpc\.dashboard\.quickStart\.useQuery/);
  assert.match(homeSrc, /!quickStartState\.allDone/);
  assert.match(homeSrc, /translateText\("已完成"\)/);
  assert.doesNotMatch(homeSrc, /key:\s*"tunnels",\s*done:\s*false/);
});

test("Settings.tsx and DashboardLayout.tsx hide Docker port controls/alerts and remove rollback & upgrade-command UI", () => {
  const settingsSrc = fs.readFileSync(path.join(process.cwd(), "client/src/pages/Settings.tsx"), "utf8");
  const layoutSrc = fs.readFileSync(path.join(process.cwd(), "client/src/components/DashboardLayout.tsx"), "utf8");

  for (const [name, src] of [
    ["Settings.tsx", settingsSrc],
    ["DashboardLayout.tsx", layoutSrc],
  ] as const) {
    assert.doesNotMatch(src, /Docker 部署端口由映射管理/, `${name}: must not display Docker port mapping notice`);
    assert.doesNotMatch(src, /Docker 部署请使用一键升级脚本/, `${name}: must not display Docker upgrade script notice`);
    assert.doesNotMatch(src, /查看升级命令/, `${name}: must not display view upgrade command button`);
    assert.doesNotMatch(src, /版本回退/, `${name}: must not display rollback button or dialog`);
  }

  assert.match(settingsSrc, /\{!isDockerBackendPort && \(/);
  assert.match(settingsSrc, /\{!isDockerWebPort && \(/);
  assert.match(settingsSrc, /translateText\("检查更新"\)/);
  assert.match(settingsSrc, /translateText\("升级"\)/);
});
