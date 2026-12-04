import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HelpDetails } from "./help-details";
import { CardTitle } from "./card";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "./dialog";
import { LinkSectionTabs } from "../LinkSectionTabs";
import { PersistentPagination, type PersistentPaginationState } from "../PersistentPagination";
import { RuleLimitsForm, newRuleLimitsForm } from "../rules/RuleLimitsForm";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "@/i18n";
import { JustForwardLogo } from "../JustForwardLogo";

test("speed unit suffixes stay compact and opt out of browser translation", () => {
  for (const name of ["ForwardGroups", "Users"]) {
    const source = readFileSync(`client/src/pages/${name}.tsx`, "utf8");
    assert.match(source, /Mbps/);
    assert.doesNotMatch(source, /每秒兆比特|兆比特数/);
  }
});

test("brand logo renders only one icon or uploaded image", () => {
  for (const src of [undefined, "data:image/png;base64,dGVzdA=="]) {
    const html = renderToStaticMarkup(<JustForwardLogo size={36} alt="JustForward" src={src} />);
    assert.equal((html.match(/<(?:img|svg)\b/g) || []).length, 1);
    if (src) assert.ok(html.includes(src));
    else assert.match(html, /<svg\b/);
  }
});

test("sidebar navigation stays focused without legacy tickets, announcements or profile routes", () => {
  const layout = readFileSync("client/src/components/DashboardLayout.tsx", "utf8");
  assert.doesNotMatch(layout, /ticketMenuItems|\/tickets|announcementsMenuItem|\/announcements|profileMenuItem|\/profile/);
  assert.match(layout, /const allMenuItems = \[\.\.\.primaryMenuItems, \.\.\.managementMenuItems\]/);
  assert.match(layout, /data-user-menu-trigger/);
  const topbarActions = layout.match(/<div className="pearl-topbar-actions">([\s\S]*?)<\/div>/)?.[1] || "";
  assert.match(topbarActions, /<LanguageSelector\s*\/>/);
  assert.match(topbarActions, /<ThemeSwitcher\s*\/>/);
  assert.doesNotMatch(topbarActions, /user\?\.name|user\?\.username|accountDisplayName/);
  assert.doesNotMatch(layout, /glass-surface/);
  assert.match(layout, /账号信息/);
  assert.match(layout, /修改密码/);
  assert.doesNotMatch(layout, /头像与账号/);
  assert.doesNotMatch(layout, /translateText\("密码修改"\)/);
  assert.match(layout, /退出登录/);
  assert.doesNotMatch(layout, /twoFactor|qrcode/);
});

test("secondary help is native, collapsed, touch/keyboard accessible and retains full content", () => {
  const html = renderToStaticMarkup(<HelpDetails><p>Detailed guidance</p><a href="/guide">Read more</a></HelpDetails>);
  assert.match(html, /<details class="pearl-disclosure pearl-help/);
  assert.doesNotMatch(html, /<details[^>]*\bopen|aria-hidden="true"[^>]*>Detailed/);
  assert.match(html, /<summary/);
  assert.match(html, /使用说明/);
  assert.match(html, /Detailed guidance/);
  assert.match(html, /href="\/guide"/);
  assert.doesNotMatch(html, /<button|role="tooltip"|line-clamp/);
});

test("card and dialog typography stay readable without forced desktop enlargement or clipping", () => {
  const title = renderToStaticMarkup(<CardTitle className="text-base">Long English resource title</CardTitle>);
  assert.match(title, /text-base/);
  assert.doesNotMatch(title, /text-2xl|sm:text-xl|truncate|line-clamp/);
  const html = renderToStaticMarkup(<Dialog><DialogHeader><DialogTitle>Settings</DialogTitle><DialogDescription>Important risk warning</DialogDescription></DialogHeader></Dialog>);
  assert.match(html, /text-left/);
  assert.match(html, /leading-relaxed/);
  assert.match(html, /Important risk warning/);
  assert.doesNotMatch(html, /line-clamp/);
});

test("short pagination retains visible range, total, mobile page state and navigation", () => {
  const pagination: PersistentPaginationState<never> = {
    currentPage: 2, totalPages: 5, totalItems: 100, pageSize: 20,
    startItem: 21, endItem: 40, items: [], setPage() {}, nextPage() {}, previousPage() {},
  };
  const html = renderToStaticMarkup(<PersistentPagination pagination={pagination} itemName="rules" />);
  assert.match(html, /21–40 \/ 100 rules/);
  assert.match(html, /aria-label="第 2 页，共 5 页"/);
  assert.match(html, /上一页/);
  assert.match(html, /下一页/);
});

test("English help and link selectors update without reloading module-level labels", async () => {
  const previous = getLanguagePreference();
  try {
    const render = () => renderToStaticMarkup(<><HelpDetails><p>Help content</p></HelpDetails><LinkSectionTabs activeSection="ports" onSectionChange={() => {}} /></>);
    setLanguagePreference("zh-CN"); await initializeLanguage();
    assert.match(render(), /端口转发/);
    setLanguagePreference("en"); await initializeLanguage();
    const html = render();
    assert.match(html, />Help</);
    assert.doesNotMatch(html, /[\u4e00-\u9fff]/);
    assert.match(html, /aria-selected="true"/);
  } finally { setLanguagePreference(previous); await initializeLanguage(); }
});

test("quota guidance stays available without changing the editable policy", () => {
  const html = renderToStaticMarkup(<RuleLimitsForm value={{ ...newRuleLimitsForm(), speed: "15", quota: "20" }} onChange={() => {}} />);
  assert.match(html, /0 或留空不限，与账户限额同时生效/);
  assert.match(html, /value="15"/);
  assert.match(html, /value="20"/);
  assert.match(html, /修改日期不会清零已用流量/);
  assert.equal((html.match(/<details/g) || []).length, 2);
  assert.doesNotMatch(html, /<details[^>]*\bopen/);
});

test("destructive and security warnings are preserved; no global CSS hides descriptions", () => {
  const tunnels = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  const groups = readFileSync("client/src/pages/ForwardGroups.tsx", "utf8");
  const forcePasswordChange = readFileSync("client/src/components/ForcePasswordChange.tsx", "utf8");
  assert.match(tunnels, /此操作不可撤销/);
  assert.match(groups, /关联规则/);
  assert.match(forcePasswordChange, /首次登录必须修改初始密码/);
  const css = readFileSync("client/src/index.css", "utf8");
  assert.doesNotMatch(css, /\.pearl-page-header\s+p\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.pearl-page-header\s*\{[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s);
});

test("semantic badge variants stay defined for light and dark palettes", () => {
  const badge = readFileSync("client/src/components/ui/badge.tsx", "utf8");
  assert.match(badge, /bg-primary text-primary-foreground/);
  assert.match(badge, /bg-secondary text-secondary-foreground/);
});
