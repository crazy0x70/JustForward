import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { applyMotionPreference, areAnimationsEnabled, canAnimate } from "@/lib/motionPreference";

test("UI animations stay force-enabled regardless of legacy user preference values", () => {
  assert.equal(areAnimationsEnabled(undefined), true);
  assert.equal(areAnimationsEnabled(null), true);
  assert.equal(areAnimationsEnabled({}), true);
  assert.equal(areAnimationsEnabled({ animationsEnabled: null }), true);
  assert.equal(areAnimationsEnabled({ animationsEnabled: false }), true);
  assert.equal(areAnimationsEnabled({ animationsEnabled: true }), true);
  assert.equal(existsSync("client/src/components/AnimationPreferencesCard.tsx"), false);

  const removed: string[] = [];
  const root = { removeAttribute(name: string) { removed.push(name); } } as unknown as HTMLElement;
  applyMotionPreference(root);
  assert.deepEqual(removed, ["data-justforward-motion-disabled"]);
});

test("forced-on UI animations still pause on hidden tabs and respect OS reduced motion", () => {
  for (const enabled of [false, true]) {
    for (const hidden of [false, true]) {
      for (const reduced of [false, true]) {
        assert.equal(canAnimate(enabled, hidden, reduced), enabled && !hidden && !reduced);
      }
    }
  }
});

test("all shared motion implementations consume useMotionEnabled and keep drag transforms intact", () => {
  const files = [
    "AutoAnimateContainer.tsx",
    "PearlSidebarContent.tsx",
    "AnimatedStatValue.tsx",
    "ui/content-transition.tsx",
    "ui/sliding-tabs.tsx",
    "rules/TcpingDetailDialog.tsx",
  ];
  for (const file of files) {
    assert.match(readFileSync(`client/src/components/${file}`, "utf8"), /useMotionEnabled\(\)/, file);
  }
  const css = readFileSync("client/src/index.css", "utf8");
  assert.doesNotMatch(css, /data-justforward-motion-disabled/);
  const reduced = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
  assert.doesNotMatch(reduced, /transform:\s*none\s*!important/);
  const sortable = readFileSync("client/src/components/SortableDragHandle.tsx", "utf8");
  assert.match(sortable, /transform: moving \? CSS\.Translate\.toString\(transform\)/);

  const dashboard = readFileSync("client/src/components/DashboardLayout.tsx", "utf8");
  assert.match(dashboard, /displayUpgradeJob\?\.status === "running" && "justforward-icon-spin"/);
});
