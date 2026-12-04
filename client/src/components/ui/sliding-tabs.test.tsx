import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PaperPlaneTiltIcon } from "@phosphor-icons/react";
import { SlidingTabsList, shouldUseCompactTabs, tabScrollTarget } from "./sliding-tabs";
import { Tabs, TabsList, TabsTrigger } from "./tabs";
import { DialogFooter } from "./dialog";
import { Button } from "./button";

test("sliding tabs reserve intrinsic translated label, icon and badge widths", () => {
  const html = renderToStaticMarkup(<Tabs value="notifications">
    <SlidingTabsList activeValue="notifications" onValueChange={() => {}} ariaLabel="Settings" items={[
      { value: "system", label: "System Configuration" },
      { value: "notifications", label: "Notification Channels", icon: PaperPlaneTiltIcon, badge: 1234 },
      { value: "backup", label: "Backup & Restore" },
    ]} />
  </Tabs>);
  assert.match(html, /repeat\(3, minmax\(max-content, auto\)\)/);
  assert.match(html, /width:max-content/);
  assert.match(html, /max-w-full overflow-x-auto/);
  assert.match(html, /Notification Channels/);
  assert.match(html, /1234/);
  assert.match(html, /min-w-max whitespace-nowrap/);
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>[\s\S]*Notification Channels/);
  assert.doesNotMatch(html, /minmax\(0, 1fr\)|truncate/);
});

test("narrow section navigation folds only when its actual labels overflow", () => {
  assert.equal(shouldUseCompactTabs(320, 740), true, "phone with six sections");
  assert.equal(shouldUseCompactTabs(553, 740), true, "narrow desktop window");
  assert.equal(shouldUseCompactTabs(620, 660), true, "dialog in a wide viewport");
  assert.equal(shouldUseCompactTabs(320, 280), false, "two fitting sections stay one-tap");
  assert.equal(shouldUseCompactTabs(767, 900), true);
  assert.equal(shouldUseCompactTabs(768, 900), false, "desktop retains its scrollable tabs");
  assert.equal(shouldUseCompactTabs(320, 320.5), false, "ignore subpixel rounding");
  assert.equal(shouldUseCompactTabs(0, 740), false, "hidden/unmeasured container");
});

test("all section switchers use their existing controlled change handlers", () => {
  const bindings: Record<string, readonly string[]> = {
    Settings: ["handleTabChange"],
    Rules: ["handleRuleCategoryChange", "setRouteMode"],
  };
  for (const [page, handlers] of Object.entries(bindings)) {
    const source = readFileSync(`client/src/pages/${page}.tsx`, "utf8");
    const lists = source.match(/<SlidingTabsList\b[\s\S]*?\/>/g) || [];
    assert.equal(lists.length, handlers.length, page);
    for (const [index, handler] of handlers.entries()) {
      assert.ok(lists[index].includes(`onValueChange={${handler}}`), `${page}: ${handler}`);
      assert.match(lists[index], /ariaLabel=/);
    }
  }
  const tunnels = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  assert.match(tunnels, /<LinkSectionTabs[\s\S]*?activeSection=\{activeSection\}[\s\S]*?onSectionChange=\{setActiveSection\}/);
  const linkTabs = readFileSync("client/src/components/LinkSectionTabs.tsx", "utf8");
  assert.match(linkTabs, /onValueChange=\{onSectionChange\}/);
  assert.match(linkTabs, /ariaLabel=\{t\("隧道管理"\)\}/);
  const component = readFileSync("client/src/components/ui/sliding-tabs.tsx", "utf8");
  assert.match(component, /aria-hidden=\{compact \|\| undefined\} inert=\{compact \|\| undefined\}/);
  assert.match(component, /shouldUseCompactTabs\(container.clientWidth, list.offsetWidth\)/);
  assert.match(component, /textValue=\{item.label\} disabled=\{item.disabled\}/);
  assert.match(component, /\[role="tab"\]\[aria-selected="true"\]/);
  assert.doesNotMatch(component, /--radix-select-content-available-height|data-state="active"/);
});

test("link management shows both tunnel and port category counts, including zero, without opening a category", async () => {
  const { LinkSectionTabs, LINK_SECTIONS } = await import("../LinkSectionTabs");
  const counts = { tunnels: 24, ports: 0 };
  const html = renderToStaticMarkup(
    <LinkSectionTabs counts={counts} activeSection="tunnels" onSectionChange={() => {}} />,
  );
  const tabs = html.match(/<button[^>]*role="tab"[\s\S]*?<\/button>/g) || [];
  assert.equal(tabs.length, LINK_SECTIONS.length);
  for (const key of LINK_SECTIONS) {
    const tab: string | undefined = tabs[LINK_SECTIONS.indexOf(key)];
    assert.ok(tab, key);
    assert.match(tab, new RegExp(`>${counts[key]}</span>`), key);
  }
  assert.equal((html.match(/text-\[11px\][^"]*tabular-nums/g) || []).length, 2);
  const pending = renderToStaticMarkup(
    <LinkSectionTabs activeSection="tunnels" onSectionChange={() => {}} />,
  );
  assert.doesNotMatch(pending, /text-\[11px\]/, "do not display fabricated zeroes before counts are loaded");
});

test("standard tabs wrap long labels and dialog actions may grow without shrinking icons", () => {
  const html = renderToStaticMarkup(<>
    <Tabs value="a"><TabsList className="grid grid-cols-2"><TabsTrigger value="a">Long translated action</TabsTrigger></TabsList></Tabs>
    <DialogFooter><Button><PaperPlaneTiltIcon />Save Notification Settings</Button></DialogFooter>
  </>);
  assert.match(html, /min-h-10 shrink-0 flex-wrap/);
  assert.match(html, /whitespace-normal text-center/);
  assert.match(html, /responsive-actions/);
  assert.match(html, /sm:flex-wrap/);
  assert.match(html, /\[&amp;_svg\]:shrink-0/);
});

test("tab roots can shrink inside dialog grids with Kumo Base UI tab semantics", () => {
  const html = renderToStaticMarkup(<Tabs defaultValue="a" orientation="vertical" className="space-y-4" id="dialog-tabs">
    <TabsList><TabsTrigger value="a">Section</TabsTrigger></TabsList>
  </Tabs>);
  assert.match(html, /class="min-w-0 space-y-4"/);
  assert.match(html, /id="dialog-tabs"/);
  assert.match(html, /data-orientation="vertical"/);
  assert.match(html, /aria-selected="true"/);
});

test("tab scrolling only reveals clipped labels and clamps to the local scroller", () => {
  assert.equal(tabScrollTarget(0, 300, 900, 30, 120), 0, "visible labels stay still");
  assert.equal(tabScrollTarget(0, 300, 900, 300, 160), 160, "reveal right edge");
  assert.equal(tabScrollTarget(300, 300, 900, 180, 120), 180, "reveal left edge");
  assert.equal(tabScrollTarget(0, 300, 900, 150, 420), 150, "oversized label starts at its left edge");
  assert.equal(tabScrollTarget(0, 300, 250, 50, 200), 0, "no overflow");
  assert.equal(tabScrollTarget(0, 300, 900, 820, 100), 600, "clamp at right end");
  assert.equal(tabScrollTarget(0, 300, 900, -10, 100), 0, "clamp at left end");
});
