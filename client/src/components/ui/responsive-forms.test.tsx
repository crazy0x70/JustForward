import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RuleLimitsForm, newRuleLimitsForm } from "../rules/RuleLimitsForm";
import { HostMultiSelect } from "../HostMultiSelect";
import { Dialog, DialogHeader, DialogFooter } from "./dialog";
import { LatencyChartDialogHeader } from "../LatencyChartDialogHeader";

const source = (path: string) => readFileSync(`client/src/${path}`, "utf8").replace(/\r\n/g, "\n");
const section = (path: string, start: string, end: string) => {
  const text = source(path);
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${path}: section exists`);
  return text.slice(from, to);
};

test("short numbers stay paired while date/time fields wrap when their container is too narrow", () => {
  const html = renderToStaticMarkup(<RuleLimitsForm value={newRuleLimitsForm()} onChange={() => {}} />);
  assert.equal((html.match(/grid min-w-0 grid-cols-2 gap-3/g) || []).length, 1);
  assert.ok(html.includes("grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))]"));
  assert.equal((html.match(/type="number"/g) || []).length, 2);
  assert.equal((html.match(/type="time"/g) || []).length, 2);
});

test("rule names and source ports share balanced columns without a redundant protocol dropdown", () => {
  const rule = section("pages/Rules.tsx", '</RuleRouteTransition>\n            <div className="grid min-w-0 grid-cols-1', 'translateText("远程地址")');
  assert.match(rule, /sm:grid-cols-2/);
  for (const label of ["规则名称", "转发工具", "源端口"]) assert.ok(rule.includes(label));
  assert.doesNotMatch(rule, /translateText\("协议"\)/);
});

test("upgrade cards respond to their own width rather than the two-column page viewport", () => {
  const settings = source("pages/Settings.tsx");
  const upgrade = settings.slice(settings.indexOf('<Card className="@container/panel-upgrade'), settings.indexOf("{/* Web Port Confirm Dialog */}"));
  const versions = upgrade.slice(0, upgrade.indexOf("{updateInfo?.error"));
  assert.match(upgrade, /@container\/panel-upgrade min-w-0/);
  assert.match(versions, /@min-\[20rem\]\/panel-upgrade:grid-cols-2/);
  assert.match(versions, /@min-\[38rem\]\/panel-upgrade:grid-cols-/);
  assert.match(versions, /col-span-full flex min-w-0[\s\S]*@min-\[38rem\]\/panel-upgrade:col-span-1/);
  assert.doesNotMatch(versions, /\blg:grid-cols-/);
  assert.equal((versions.match(/mt-1 break-all font-mono text-sm/g) || []).length, 2);
  assert.match(versions, /immediateSwitchMutation\.mutateAsync/);
  assert.match(upgrade, /<Badge className="w-fit shrink-0 whitespace-nowrap">/);
  assert.equal((upgrade.match(/flex min-w-0 flex-\[1_1_14rem\] items-start gap-3/g) || []).length, 1);
  assert.match(upgrade, /<div className="flex flex-wrap gap-2">/);
  assert.doesNotMatch(upgrade.slice(upgrade.indexOf("<CardContent")), /sm:flex-row|sm:grid-cols-4/);
});

test("settings action headers do not turn a desktop flex basis into empty height on mobile", () => {
  const headers = [...source("pages/Settings.tsx").matchAll(
    /<CardHeader className="(responsive-actions[^"]*)">\s*<div className="([^"]*)">([\s\S]*?)<\/CardHeader>/g,
  )];
  assert.equal(headers.length, 1, "protocol settings has a responsive action header");
  assert.ok(headers.some((header) => header[3].includes('translateText("转发协议总开关")')));
  for (const [, headerClass, titleClass, content] of headers) {
    assert.match(headerClass, /\bspace-y-0\b/);
    assert.match(headerClass, /\bgap-3\b/);
    assert.match(headerClass, /\bsm:flex-row\b/);
    assert.match(titleClass, /\bsm:flex-1\b/);
    assert.match(titleClass, /\bsm:basis-40\b/);
    assert.doesNotMatch(titleClass, /(?:^|\s)(?:basis-\S+|flex-1|grow)(?=\s|$)/);
    assert.match(content, /className="w-full gap-2 sm:w-auto"/);
  }
});

test("long dialogs keep their actions visible and give their form body a shrinkable scroll region", () => {
  for (const Component of [DialogHeader, DialogFooter]) {
    assert.match(renderToStaticMarkup(<Component>Actions</Component>), /class="[^"]*shrink-0/);
  }
  const shared = source("components/ui/dialog.tsx");
  assert.match(shared, /dialog-panel pointer-events-auto grid min-h-0/);
  assert.match(shared, /auto-rows-max/);
  assert.match(shared, /overflow-x-hidden overflow-y-auto overscroll-contain/);
  for (const path of ["pages/Hosts.tsx", "pages/Users.tsx"]) {
    assert.doesNotMatch(source(path), /<DialogContent[^>]*className="[^"]*(?:max-h|\bh)-\[[^\]]*\dvh\]/, `${path}: dialog heights must account for mobile browser chrome`);
  }
});

test("dialogs shrink inside native safe areas without overriding panel height limits", () => {
  const shared = source("components/ui/dialog.tsx");
  assert.match(shared, /dialog-positioner[^\"]*flex flex-col items-center justify-center/);
  const css = source("index.css");
  assert.match(css, /\.dialog-positioner\s*\{[^}]*padding-top: max\(var\(--dialog-edge-gap\), var\(--justforward-safe-area-top\)\)/);
  assert.match(css, /\.dialog-positioner\s*\{[^}]*padding-bottom: max\(var\(--dialog-edge-gap\), var\(--justforward-safe-area-bottom\)\)/);
  assert.match(css, /\.dialog-positioner > \.dialog-panel\s*\{\s*flex-shrink: 1;\s*\}/);
});

test("latency headings and controls occupy separate rows in narrow panels", () => {
  const html = renderToStaticMarkup(<Dialog><LatencyChartDialogHeader title="服务延迟图表" description="主机最近 24H 服务探测延迟"><button>当天</button></LatencyChartDialogHeader></Dialog>);
  assert.match(html, /shrink-0/);
  assert.match(html, /@container\/latency-header/);
  assert.match(html, /@min-\[40rem\]\/latency-header:grid-cols-\[minmax\(0,1fr\)_auto\]/);
  assert.match(html, /data-latency-controls="true"[^>]*flex-wrap/);
  for (const path of ["components/rules/TcpingDetailDialog.tsx"]) {
    assert.match(source(path), /<LatencyChartDialogHeader/);
    assert.doesNotMatch(source(path), /flex flex-col gap-2 pr-9 sm:flex-row/);
  }
});

test("long forwarding editors reserve header and footer height and scroll only their body", () => {
  const rules = source("pages/Rules.tsx");
  assert.match(rules, /<DialogContent[^\n]*grid-rows-\[auto_minmax\(0,1fr\)_auto\]/, "pages/Rules.tsx");
  assert.match(rules, /className="[^\"]*min-h-0 (?:min-w-0 )?touch-pan-y[^\"]*overflow-y-auto[^\"]*overscroll-contain/, "pages/Rules.tsx");
  const users = section("pages/Users.tsx", '<Dialog open={showTrafficSettings}', '<Tabs defaultValue="permission"');
  assert.match(users, /<DialogHeader>/);
});

test("mobile dashboard pairs inbound/outbound cards cleanly", () => {
  const home = source("pages/Home.tsx");
  const traffic = section("pages/Home.tsx", 'title={translateText("入向流量")}', "{isAdmin ? (");
  assert.doesNotMatch(traffic, /col-span-2/);
  assert.match(home, /className=\{isAdmin \? undefined : "col-span-2 lg:col-span-1"\}/);
});

test("dialogs bound their single grid column track and HostMultiSelect truncates long unbreakable host names with tooltips", () => {
  const dialogSource = source("components/ui/dialog.tsx");
  assert.match(dialogSource, /dialog-panel pointer-events-auto grid min-h-0[^\n]*\bgrid-cols-1\b/);

  const longName = `Host-${"X".repeat(110)}`;
  const longFqdn = `very-long-unbreakable-domain-${"a".repeat(40)}.example.com`;
  const html = renderToStaticMarkup(
    <HostMultiSelect
      hosts={[{ id: 1, name: longName, ip: longFqdn, isOnline: true }]}
      value={[1]}
      onChange={() => {}}
      placeholder="请选择至少 1 台入口主机"
    />,
  );
  assert.match(html, new RegExp(`<span[^>]*class="[^"]*\\btruncate\\b[^"]*"[^>]*title="${longName}"[^>]*>${longName}</span>`));
  assert.match(html, /max-w-\[45%\]/);
  assert.match(html, new RegExp(`<span[^>]*class="[^"]*\\btruncate\\b[^"]*"[^>]*title="${longFqdn}"[^>]*>${longFqdn}</span>`));
});
