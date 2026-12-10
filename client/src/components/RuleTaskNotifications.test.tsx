import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RuleTaskProgress } from "./RuleTaskNotifications";
import type { RuleTaskSnapshot } from "../../../shared/ruleTaskQueue";

const task: RuleTaskSnapshot = { id: "job", requestId: "request", title: "批量导入", state: "running", total: 10,
  completed: 4, succeeded: 3, failed: 1, skipped: 0, cancelled: 0, queuePosition: 0, createdAt: 1 };

test("progress shows processed/total, a percentage, separate failures and truthful terminal status", () => {
  const running = renderToStaticMarkup(<RuleTaskProgress task={task} onStop={() => {}} />);
  assert.match(running, /执行中 4 \/ 10/);
  assert.match(running, /40%/);
  assert.match(running, /成功 3 · 失败 1 · 跳过 0/);
  assert.match(running, /停止排队/);
  assert.match(running, /aria-valuenow="4"/);
  const success = renderToStaticMarkup(<RuleTaskProgress task={{ ...task, state: "completed", completed: 10, succeeded: 10, failed: 0, finishedAt: 2 }} />);
  assert.match(success, /执行成功 10 \/ 10/);
  assert.match(success, /100%/);
  assert.doesNotMatch(success, /停止排队/);
  const failed = renderToStaticMarkup(<RuleTaskProgress task={{
    ...task,
    state: "completed",
    completed: 10,
    succeeded: 5,
    failed: 5,
    finishedAt: 2,
    results: [
      { index: 0, status: "failed", error: "Port 8080 occupied" },
      { index: 1, status: "failed", error: "Port 8080 occupied" },
      { index: 2, status: "failed", error: "Target blocked" },
      { index: 3, status: "failed", error: "Host offline" },
      { index: 4, status: "failed", error: "Quota exceeded" },
    ],
  }} />);
  assert.match(failed, /部分执行失败/);
  assert.doesNotMatch(failed, /<span>执行成功/);
  assert.match(failed, /Port 8080 occupied \(×2\)/);
  assert.match(failed, /Target blocked/);
  assert.match(failed, /Host offline/);
  assert.match(failed, /其余 1 项失败原因未展开/);
  const stopped = renderToStaticMarkup(<RuleTaskProgress task={{ ...task, state: "cancelled", completed: 10, cancelled: 6, finishedAt: 2 }} />);
  assert.match(stopped, /已停止 4 \/ 10/);
  assert.match(stopped, /40%/);
  assert.match(stopped, /未执行 6/);
  const lost = renderToStaticMarkup(<RuleTaskProgress task={task} lost />);
  assert.match(lost, /任务状态待核对/);
  assert.match(lost, /不要重复提交/);
  assert.doesNotMatch(lost, /role="progressbar"/);
});

test("global notifications survive navigation and both batch dialogs can close after acceptance", () => {
  const app = readFileSync("client/src/App.tsx", "utf8");
  assert.equal((app.match(/<RuleTaskNotifications \/>/g) || []).length, 1);
  const rules = readFileSync("client/src/pages/Rules.tsx", "utf8");
  assert.match(rules, /copyActionPending \|\| ruleTaskEnqueued/);
  assert.match(rules, /disabled=\{importingRules && !ruleTaskEnqueued\}/);
  assert.match(rules, /submitRuleTask\(/);
  for (const title of ["批量复制", "批量编辑", "批量启用", "批量暂停", "批量重启", "批量删除", "批量导入"]) assert.ok(rules.includes(`"${title}"`));
});

test("mounted RuleTaskProgress updates live when language switches without parent re-render", async () => {
  const { Window } = await import("happy-dom");
  const { getLanguagePreference, initializeLanguage, setLanguagePreference } = await import("@/i18n");
  const previous = getLanguagePreference();
  const win = new Window({ url: "http://localhost/rules" });
  const prevGlobals = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (name: string, value: unknown) => {
    if (!prevGlobals.has(name)) prevGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  for (const name of ["window", "document", "location", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event"]) {
    setGlobal(name, (win as any)[name]);
  }
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => { root.render(<RuleTaskProgress task={task} onStop={() => {}} />); });
      assert.match(container.textContent || "", /执行中 4 \/ 10/);
      assert.match(container.textContent || "", /停止排队/);

      setLanguagePreference("en");
      await act(async () => { await initializeLanguage(); });
      assert.doesNotMatch(container.textContent || "", /执行中|停止排队|批量导入/);
      assert.match(container.textContent || "", /4 \/ 10/);
    } finally {
      await act(async () => { root.unmount(); });
    }
  } finally {
    await win.happyDOM.close();
    for (const [name, desc] of prevGlobals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else Reflect.deleteProperty(globalThis, name);
    }
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});
