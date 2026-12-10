import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RULE_TABLE_COLUMNS, defaultRuleTableLayout, normalizeRuleTableLayout, ruleTableColumns } from "@shared/ruleTableLayout";
import { HOST_TABLE_COLUMNS, defaultHostTableLayout, hostTableColumns } from "@shared/hostTableLayout";
import ListSettings, { ListSettingsContent } from "./ListSettings";
import ColumnResizeHandle from "./ColumnResizeHandle";
import { RuleUsageSummary } from "./rules/RuleUsageSummary";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";
import {
  AUTO_FIT_BREATHING_PX,
  clampAutoFitWidth,
  measureTableAutoFitWidths,
  mergeAutoFitWidths,
  resolveEffectiveColumns,
} from "@/hooks/useAutoFitTableColumns";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "@/i18n";

test("wide resource lists opt into the shared floating scrollbar without global table drag handlers", () => {
  for (const name of ["Hosts", "Rules"]) {
    assert.match(readFileSync(`client/src/pages/${name}.tsx`, "utf8"), /<Table floatingScrollbar[\s>]/);
  }
  const source = readFileSync("client/src/components/FloatingTableScrollbar.tsx", "utf8");
  assert.match(source, /role="scrollbar"/);
  assert.match(source, /aria-orientation="horizontal"/);
  assert.match(source, /setPointerCapture\(event.pointerId\)/);
  assert.match(source, /onPointerCancel=/);
  assert.match(source, /onLostPointerCapture=/);
  assert.match(source, /resize.disconnect\(\)/);
  assert.match(source, /intersection.disconnect\(\)/);
  assert.match(source, /cancelAnimationFrame\(frame\)/);
  assert.doesNotMatch(source, /addEventListener\("(?:mousemove|pointermove|mousedown|pointerdown)"/);
});

test("settings offer checkboxes, visible drag handles and required columns without pixel labels", () => {
  const layout = normalizeRuleTableLayout({ ...defaultRuleTableLayout(), hidden: ["daily"] });
  const html = renderToStaticMarkup(<ListSettingsContent layout={layout} columns={ruleTableColumns(layout, false, true)} onChange={() => {}} onReset={() => {}} />);
  assert.match(html, /列表设置/);
  assert.doesNotMatch(html, /勾选显示列，拖动调整顺序/);
  assert.match(html, /恢复默认/);
  assert.match(html, /拖动排序/);
  assert.equal((html.match(/type="checkbox"/g) || []).length, RULE_TABLE_COLUMNS.filter(column => !("adminOnly" in column)).length);
  assert.equal((html.match(/data-kumo-component="Checkbox"/g) || []).length, RULE_TABLE_COLUMNS.filter(column => !("adminOnly" in column)).length);
  assert.equal((html.match(/<input[^>]*\sdisabled=""/g) || []).length, 2);
  assert.match(html, /此列必须保留/);
  assert.doesNotMatch(html, />\s*\d+px\s*<|>用户</);
});

test("column resize handles provide labels, bounds and keyboard focus", () => {
  const column = ruleTableColumns(defaultRuleTableLayout(), true).find(item => item.id === "entry")!;
  const html = renderToStaticMarkup(<ColumnResizeHandle column={column} onResize={() => {}} onReset={() => {}} />);
  assert.match(html, /role="separator"/);
  assert.match(html, /tabindex="0"/);
  assert.match(html, /aria-valuenow="340"/);
  assert.match(html, /aria-valuemin="140"/);
  assert.match(html, /aria-valuemax="1200"/);
  assert.match(html, /调整转发入口列宽/);
});

test("list settings use a labeled icon trigger in a permanent table gutter, not a page action", () => {
  const layout = defaultRuleTableLayout();
  const html = renderToStaticMarkup(<ListSettings layout={layout} columns={ruleTableColumns(layout, false, true)} onChange={() => {}} onReset={() => {}} />);
  assert.match(html, /<button[^>]*aria-label="列表设置"[^>]*title="列表设置"/);
  assert.match(html, /aria-haspopup="dialog"/);
  assert.doesNotMatch(html, />列表设置<|pearl-button-outline/);
  const source = readFileSync("client/src/pages/Rules.tsx", "utf8");
  assert.equal((source.match(/<ListSettings /g) || []).length, 1);
  const header = source.slice(source.indexOf("<TableHeader>"), source.indexOf("</TableHeader>"));
  assert.match(header, /sticky left-0/);
  assert.match(header, /<ListSettings /);
  assert.match(source, /<col className="w-\[44px\]" \/>/);
});

test("settings and resize labels support English", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("en"); await initializeLanguage();
    const layout = defaultRuleTableLayout(), columns = ruleTableColumns(layout, true, true);
    const html = renderToStaticMarkup(<><ListSettingsContent layout={layout} columns={columns} onChange={() => {}} onReset={() => {}} /><ColumnResizeHandle column={columns[0]} onResize={() => {}} onReset={() => {}} /></>);
    assert.match(html, /List settings/);
    assert.doesNotMatch(html, /Select columns and drag to reorder/);
    assert.doesNotMatch(html, /\p{Script=Han}/u);
  } finally { setLanguagePreference(previous); await initializeLanguage(); }
});

test("host lists reuse the same settings, required columns and accessible resize handles", () => {
  const layout = defaultHostTableLayout();
  const columns = hostTableColumns(layout, true);
  const html = renderToStaticMarkup(<ListSettingsContent layout={layout} columns={columns} onChange={() => {}} onReset={() => {}} />);
  assert.equal((html.match(/type="checkbox"/g) || []).length, HOST_TABLE_COLUMNS.length);
  assert.equal((html.match(/data-kumo-component="Checkbox"/g) || []).length, HOST_TABLE_COLUMNS.length);
  assert.equal((html.match(/<input[^>]*\sdisabled=""/g) || []).length, 2);
  assert.match(html, /设备名称/);
  assert.match(html, /主地址/);
  assert.match(html, /Agent 版本/);
  for (const column of columns) {
    const handle = renderToStaticMarkup(<ColumnResizeHandle column={column} onResize={() => {}} onReset={() => {}} />);
    assert.match(handle, new RegExp(`aria-valuenow="${column.width}"`));
  }
});

test("list settings use available popover height and scroll only the options between fixed controls", () => {
  const source = readFileSync("client/src/components/ListSettings.tsx", "utf8");
  assert.match(source, /max-h-\[min\(36rem,var\(--available-height,calc\(100dvh-1\.5rem\)\)\)\]/);
  assert.match(source, /flex-col overflow-hidden/);
  assert.match(source, /data-list-settings-options="" className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain"/);
  assert.match(source, /className="shrink-0 px-1 pb-2"/);
  assert.match(source, /className="mt-2 shrink-0 border-t pt-2"/);
  assert.doesNotMatch(source, /60svh/);
});

test("host settings translate every column without Chinese fallback in English", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("en"); await initializeLanguage();
    const layout = defaultHostTableLayout();
    const html = renderToStaticMarkup(<ListSettingsContent layout={layout} columns={hostTableColumns(layout, true)} onChange={() => {}} onReset={() => {}} />);
    assert.match(html, /Primary address/);
    assert.match(html, /Agent version/);
    assert.doesNotMatch(html, /\p{Script=Han}/u);
  } finally { setLanguagePreference(previous); await initializeLanguage(); }
});

test("host headers and rows share their configured columns and keep the name cell short", () => {
  const source = readFileSync("client/src/pages/Hosts.tsx", "utf8");
  assert.match(source, /useAutoFitTableColumns\(\{[\s\S]*?columns:\s*tableLayout\.columns/);
  assert.match(source, /effectiveColumns\.map\(\(col\) => \(\s*<TableHead/s);
  assert.match(source, /effectiveColumns\.map\(\(col\) => \(\s*<TableCell/s);
  assert.match(source, /<ListSettings[\s\S]*?columns=\{tableLayout\.allColumns\}/);
  assert.match(source, /<ColumnResizeHandle[\s\S]*?column=\{col\}/);
  const tableStart = source.indexOf("<Table floatingScrollbar");
  const table = source.slice(tableStart, source.indexOf("</Table>", tableStart));
  assert.doesNotMatch(table, /min-w-\[1340px\]|w-\[320px\]|HostListResourceBundle/);
  const name = source.slice(source.indexOf('case "name":'), source.indexOf('case "status":'));
  assert.doesNotMatch(name, /<HostRegionBadge|<HostLoad|<HostListStatusBadge/);
  assert.match(table, /col\.id === "name" \? "px-4 text-left" : "text-center"/);
  for (const id of ["address", "version", "uptime", "cpu", "memory", "total", "network", "actions"]) assert.ok(source.includes(`case "${id}":`), id);
  assert.doesNotMatch(table, /host-table-frozen-left|host-table-frozen-right|sticky right-0|left-\[44px\]/);
});

test("table quotas use a single truncated summary while full details remain available", () => {
  const rule = { adminManaged: true, trafficLimit: 4096, quotaUsedIn: 1024, quotaUsedOut: 512 };
  const compact = renderToStaticMarkup(<RuleUsageSummary rule={rule} compact />);
  assert.match(compact, /已用 1.50 KiB/);
  assert.match(compact, /truncate/);
  assert.doesNotMatch(compact, /progressbar|管理员自定义规则|剩余/);
  const full = renderToStaticMarkup(<RuleUsageSummary rule={rule} />);
  assert.match(full, /progressbar/); assert.match(full, /管理员自定义规则/); assert.match(full, /剩余/);
  assert.match(renderToStaticMarkup(<RuleUsageSummary rule={{ ...rule, ruleLimitReason: "expired" }} compact />), /规则已到期/);
  assert.equal(renderToStaticMarkup(<RuleUsageSummary rule={{}} compact />), "");
});

test("card quotas use an accessible popover icon without inline details or extra rows", () => {
  const rule = { adminManaged: true, trafficLimit: 4096, quotaUsedIn: 1024, quotaUsedOut: 512 };
  const html = renderToStaticMarkup(<RuleUsageSummary rule={rule} iconOnly />);
  assert.match(html, /<button[^>]*type="button"[^>]*aria-label="规则额度"/);
  assert.match(html, /aria-haspopup="dialog"/);
  assert.match(html, /inline-flex h-4 w-4 shrink-0/);
  assert.doesNotMatch(html, /progressbar|管理员自定义规则|剩余|已用/);
  const blocked = renderToStaticMarkup(<RuleUsageSummary rule={{ ...rule, ruleLimitReason: "expired" }} iconOnly />);
  assert.match(blocked, /text-destructive/);
  assert.equal(renderToStaticMarkup(<RuleUsageSummary rule={{}} iconOnly />), "");
  const source = readFileSync("client/src/pages/Rules.tsx", "utf8");
  assert.match(source, /case "total": return renderTableRuleTotalTraffic\(rule\);/);
  assert.match(source, /case "quota": return isAdminManagedRule\(rule\) \? <RuleUsageSummary[^>]* compact \/>/);
  const cards = source.slice(source.indexOf("const renderRuleCard ="), source.indexOf("return (\n    <div className=\"space-y-6\">", source.indexOf("const renderRuleCard =")));
  assert.equal((cards.match(/<RuleUsageSummary[^>]* iconOnly \/>/g) || []).length, 2);
  assert.doesNotMatch(cards, /<RuleUsageSummary[^>]*get\(rule.id\)\} \/>/);
});

test("compact rule cards keep addresses on one line with complete hover text and unchanged copying", () => {
  const source = readFileSync("client/src/pages/Rules.tsx", "utf8");
  const transfer = source.slice(source.indexOf("const renderTransfer ="), source.indexOf("const renderTableTransferEntry ="));
  assert.match(transfer, /const inlineEndpoints = effectiveRuleCardSize === "compact"/);
  assert.match(transfer, /const panelClass = inlineEndpoints\s*\? "pearl-readout flex min-w-0 items-start/);
  const styleDefinitions = transfer.slice(transfer.indexOf("    const labelClass ="), transfer.indexOf("    return ("));
  const resolveStyle = new Function("cn", "inlineEndpoints", "compact", `${styleDefinitions}\nreturn { labelClass, valueClass };`);
  const cn = (...classes: string[]) => classes.join(" ");
  const inline = resolveStyle(cn, true, true);
  assert.match(inline.labelClass, /shrink-0 whitespace-nowrap/);
  assert.match(inline.valueClass, /min-w-0.*flex-1 truncate/);
  assert.match(inline.valueClass, /text-\[11px\]/);
  for (const compact of [true, false]) {
    const stacked = resolveStyle(cn, false, compact);
    assert.match(stacked.labelClass, /mb-1 flex items-center gap-1/);
    assert.match(stacked.valueClass, /min-w-0.*break-all/);
    assert.match(stacked.valueClass, compact ? /text-\[11px\]/ : /text-xs/);
  }
  assert.equal((transfer.match(/<div className=\{panelClass\}>/g) || []).length, 2);
  for (const label of ["入口", "出口"]) {
    assert.ok(transfer.includes(`<div className={labelClass}>{translateText("${label}")}</div>`));
  }
  assert.doesNotMatch(transfer, /line-clamp|RuleEntryAddresses/);
  assert.match(transfer, /title=\{inlineEndpoints \? entry.text : undefined\}/);
  assert.match(transfer, /onClick=\{\(\) => entry\.copyable && copyEntryAddress\(rule, entry\.value\)\}/);
  assert.match(transfer, /disabled=\{!entry\.copyable\}/);
  assert.match(transfer, /title=\{targetAddress\}/);
  assert.match(transfer, /inlineEndpoints \? "py-0\.5" : "bg-muted\/35 py-1"/);
});

test("table headers, cells and grouped row spans share the same configured column list", () => {
  const source = readFileSync("client/src/pages/Rules.tsx", "utf8");
  assert.match(source, /useAutoFitTableColumns\(\{[\s\S]*?columns:\s*tableLayout\.columns/);
  assert.match(source, /effectiveRuleColumns\.map\(column => <TableCell/);
  assert.match(source, /effectiveRuleColumns\.map\(column => <TableHead/);
  assert.match(source, /effectiveRuleColumns\.map\(column => <col /);
  assert.match(source, /colSpan=\{tableLayout\.columns\.length \+ 2\}/);
  const handle = readFileSync("client/src/components/ColumnResizeHandle.tsx", "utf8");
  const move = handle.slice(handle.indexOf("onPointerMove="), handle.indexOf("onPointerUp="));
  assert.doesNotMatch(move, /onResize\(/);
  assert.match(move, /style\.setProperty/);
  assert.match(handle, /onPointerCancel=\{cancel\} onLostPointerCapture=\{cancel\}/);
});

test("host and rule tables fill their containers while only the last visible column absorbs spare width", () => {
  const rulesSource = readFileSync("client/src/pages/Rules.tsx", "utf8");
  assert.match(rulesSource, /<Table floatingScrollbar ref=\{ruleTableRef\} className="table-fixed"/);
  assert.ok(rulesSource.includes('width: `max(100%, calc(${["44px", "36px",'), "Rules");
  assert.ok(rulesSource.includes('width: column.id === effectiveRuleColumns.at(-1)?.id ? undefined : `var(--list-col-${column.id})`'), "Rules");
  assert.match(rulesSource, /<col className="w-\[44px\]" \/>/);
  assert.match(rulesSource, /<col className="w-\[36px\]" \/>/);
  assert.match(rulesSource, /data-autofit-col=\{column\.id\}/);
  assert.match(rulesSource, /data-col-id=\{column\.id\}/);
  const hostsSource = readFileSync("client/src/pages/Hosts.tsx", "utf8");
  assert.match(hostsSource, /<Table floatingScrollbar ref=\{hostTableRef\} className="table-fixed"/);
  assert.ok(hostsSource.includes('width: `max(100%, calc('), "Hosts");
  assert.ok(hostsSource.includes('width: col.id === effectiveColumns.at(-1)?.id ? undefined : `var(--list-col-${col.id})`'), "Hosts");
  assert.match(hostsSource, /`--list-col-\$\{col\.id\}`/);
  assert.match(hostsSource, /data-autofit-col=\{col\.id\}/);
  assert.match(hostsSource, /data-col-id=\{col\.id\}/);
  const handle = readFileSync("client/src/components/ColumnResizeHandle.tsx", "utf8");
  assert.match(handle, /closest\("th"\)\?\.getBoundingClientRect\(\)\.width/);
  assert.match(handle, /current\.renderedWidth \+ event\.clientX - current\.startX/);
});

test("table column headers and body cells default to center alignment without left/right overrides", () => {
  const html = renderToStaticMarkup(
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>名称</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow>
          <TableCell>示例</TableCell>
        </TableRow>
      </TableBody>
    </Table>,
  );
  const thClass = html.match(/<th\b[^>]*class="([^"]+)"/)?.[1] ?? "";
  assert.match(thClass, /(?:^|\s)text-center(?:\s|$)/);
  assert.doesNotMatch(thClass, /(?:^|\s)text-left(?:\s|$)/);
  const tdClass = html.match(/<td\b[^>]*class="([^"]+)"/)?.[1] ?? "";
  assert.match(tdClass, /(?:^|\s)text-center(?:\s|$)/);
  assert.doesNotMatch(tdClass, /(?:^|\s)text-left(?:\s|$)/);

  for (const name of ["Hosts", "Rules", "Tunnels", "ForwardGroups", "Users"]) {
    const source = readFileSync(`client/src/pages/${name}.tsx`, "utf8");
    const headerStart = source.indexOf("<TableHeader>");
    const headerEnd = source.indexOf("</TableHeader>", headerStart);
    assert.ok(headerStart !== -1 && headerEnd !== -1, `${name} TableHeader`);
    const header = source.slice(headerStart, headerEnd);
    assert.doesNotMatch(header, /\btext-left\b|\btext-right\b/, `${name} TableHeader should stay center-aligned`);
    const tableStart = source.indexOf("<Table floatingScrollbar");
    const tableEnd = source.indexOf("</Table>", tableStart);
    assert.ok(tableStart !== -1 && tableEnd !== -1, `${name} Table`);
    const tableMarkup = source.slice(tableStart, tableEnd);
    assert.doesNotMatch(tableMarkup, /<TableCell[^>]*\btext-right\b/, `${name} TableCell should stay center-aligned`);
  }

  const rulesSource = readFileSync("client/src/pages/Rules.tsx", "utf8");
  assert.match(rulesSource, /case "status": return <div className="flex justify-center">\{renderRuleTableStatus\(rule\)\}<\/div>;/);
  assert.match(rulesSource, /renderRuleTableStatus[\s\S]*translateText\("在线"\)[\s\S]*translateText\("检测中"\)[\s\S]*translateText\("离线"\)/);
  assert.doesNotMatch(rulesSource, /const renderRuleTableRow[\s\S]*column\.id === "actions" && "text-right"/);

  const tunnelsSource = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  assert.match(tunnelsSource, /inline-flex items-center justify-center gap-1/);
});

test("Tunnels, ForwardGroups, and Users tables support floating scrollbars, auto-fit, and column resizing", () => {
  for (const [name, constName] of [
    ["Tunnels", "TUNNEL_TABLE_COLUMNS"],
    ["ForwardGroups", "FORWARD_GROUP_TABLE_COLUMNS"],
    ["Users", "USER_TABLE_COLUMNS"],
  ] as const) {
    const source = readFileSync(`client/src/pages/${name}.tsx`, "utf8");
    assert.ok(source.includes(constName), `${name} defines ${constName}`);
    assert.match(source, /<Table floatingScrollbar[\s>]/, `${name} floatingScrollbar`);
    assert.match(source, /className="table-fixed"/, `${name} table-fixed`);
    assert.match(source, /useLocalTableLayout\(/, `${name} useLocalTableLayout`);
    assert.match(source, /useAutoFitTableColumns\(/, `${name} useAutoFitTableColumns`);
    assert.match(source, /data-autofit-col=\{col\.id\}/, `${name} col data-autofit-col`);
    assert.match(source, /data-col-id=\{col\.id\}/, `${name} th data-col-id`);
    assert.match(source, /<ColumnResizeHandle/, `${name} ColumnResizeHandle`);
    assert.ok(source.includes('width: `max(100%, calc('), `${name} max(100%, calc(...))`);
    assert.ok(source.includes('? undefined : `var(--list-col-${col.id})`'), `${name} last column spare width`);
  }

  const usersSource = readFileSync("client/src/pages/Users.tsx", "utf8");
  const usersTableStart = usersSource.indexOf("<Table floatingScrollbar");
  const usersTable = usersSource.slice(usersTableStart, usersSource.indexOf("</Table>", usersTableStart));
  assert.doesNotMatch(usersTable, /hidden\s+(?:md|lg):table-cell|md:table-cell|lg:table-cell/);

  const tunnelsSource = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  assert.match(tunnelsSource, /selectedExitPreviews\.some\(\(item\) => item\.hasPrivateIp\) \|\| form\.networkType === "private"/);
  assert.match(tunnelsSource, /translateText\("默认入口地址"\)/);
  assert.match(tunnelsSource, /translateText\("专用内网地址优先"\)/);
  assert.match(tunnelsSource, /translateText\("入口: \{0\}"/);
  assert.doesNotMatch(tunnelsSource, /translateText\("公网地址"\)|translateText\("公网: \{0\}"/);
  assert.match(tunnelsSource, /Array\.isArray\(tunnel\.effectiveDialAddresses\) && tunnel\.effectiveDialAddresses\.some\(\(d: any\) => d\?\.isPrivate\)/);
});

test("useAutoFitTableColumns clamps widths, preserves defaults, ignores jitter, and respects user overrides", () => {
  const columns = [
    { id: "name", label: "名称", width: 180, min: 96, max: 1200 },
    { id: "route", label: "转发路径", width: 260, min: 120, max: 1200 },
    { id: "status", label: "状态", width: 120, min: 72, max: 300 },
  ];

  assert.equal(AUTO_FIT_BREATHING_PX, 16);
  assert.equal(clampAutoFitWidth(0, columns[0]), 180);
  assert.equal(clampAutoFitWidth(NaN, columns[0]), 180);
  assert.equal(clampAutoFitWidth(100, columns[0]), 180);
  assert.equal(clampAutoFitWidth(200.2, columns[0]), 217);
  assert.equal(clampAutoFitWidth(1500, columns[0]), 1200);
  assert.equal(clampAutoFitWidth(400, columns[2]), 300);

  const initial: Record<string, number> = {};
  assert.strictEqual(mergeAutoFitWidths(initial, { name: 182 }, columns), initial);
  const updated = mergeAutoFitWidths(initial, { name: 240, route: 380 }, columns);
  assert.deepEqual(updated, { name: 240, route: 380 });
  assert.strictEqual(mergeAutoFitWidths(updated, { name: 241, route: 379 }, columns), updated);
  assert.deepEqual(mergeAutoFitWidths(updated, { route: 380 }, columns), { route: 380 });

  const resolved = resolveEffectiveColumns(columns, { name: 110 }, { name: 400, route: 420 });
  assert.equal(resolved[0].width, 110);
  assert.equal(resolved[1].width, 420);
  assert.equal(resolved[2].width, 120);

  const clampedUser = resolveEffectiveColumns(columns, { name: 40, status: 500 }, {});
  assert.equal(clampedUser[0].width, 96);
  assert.equal(clampedUser[2].width, 300);

  // Verify synchronous DOM measurement mutates and immediately restores styles/attributes.
  const colName = { dataset: { autofitCol: "name" }, style: { width: "var(--list-col-name)" } };
  const colRoute = { dataset: { autofitCol: "route" }, style: { width: "var(--list-col-route)" } };
  const colStatus = { dataset: { autofitCol: "status" }, style: { width: "" } };
  let observedDuringMeasure: {
    autofitMeasure?: string;
    tableLayout: string;
    width: string;
    nameColWidth: string;
    routeColWidth: string;
    statusColWidth: string;
  } | null = null;
  const fakeTable = {
    dataset: {} as Record<string, string | undefined>,
    style: { tableLayout: "fixed", width: "max(100%, calc(var(--list-col-name) + var(--list-col-route) + var(--list-col-status)))" },
    querySelectorAll(selector: string) {
      return selector === "col[data-autofit-col]" ? [colName, colRoute, colStatus] : [];
    },
    querySelector(selector: string) {
      if (selector === 'th[data-col-id="route"]') {
        observedDuringMeasure = {
          autofitMeasure: fakeTable.dataset.autofitMeasure,
          tableLayout: fakeTable.style.tableLayout,
          width: fakeTable.style.width,
          nameColWidth: colName.style.width,
          routeColWidth: colRoute.style.width,
          statusColWidth: colStatus.style.width,
        };
        return { getBoundingClientRect: () => ({ width: 320.3 }) };
      }
      if (selector === 'th[data-col-id="status"]') {
        return { getBoundingClientRect: () => ({ width: 90 }) };
      }
      return null;
    },
  } as unknown as HTMLTableElement;

  const measured = measureTableAutoFitWidths(fakeTable, columns, { name: 150 });
  assert.deepEqual(observedDuringMeasure, {
    autofitMeasure: "1",
    tableLayout: "auto",
    width: "max-content",
    nameColWidth: "150px",
    routeColWidth: "auto",
    statusColWidth: "auto",
  });
  assert.deepEqual(measured, { route: 337, status: 120 });
  assert.equal(fakeTable.dataset.autofitMeasure, undefined);
  assert.equal(fakeTable.style.tableLayout, "fixed");
  assert.equal(fakeTable.style.width, "max(100%, calc(var(--list-col-name) + var(--list-col-route) + var(--list-col-status)))");
  assert.equal(colName.style.width, "var(--list-col-name)");
  assert.equal(colRoute.style.width, "var(--list-col-route)");
  assert.equal(colStatus.style.width, "");

  const hookSource = readFileSync("client/src/hooks/useAutoFitTableColumns.ts", "utf8");
  assert.match(hookSource, /new ResizeObserver\(/);
  assert.match(hookSource, /observer\.disconnect\(\)/);
  const cssSource = readFileSync("client/src/index.css", "utf8");
  assert.match(cssSource, /\.pearl-table\[data-autofit-measure="1"\] td \*[\s\S]*?flex-wrap:\s*nowrap !important;/);

  const rulesSource = readFileSync("client/src/pages/Rules.tsx", "utf8");
  assert.match(rulesSource, /useAutoFitTableColumns\(\{[\s\S]*?isLoading[\s\S]*?ruleStatusSnapshotReady[\s\S]*?hasCachedRuleStatus[\s\S]*?effectiveViewMode[\s\S]*?users[\s\S]*?totalTrafficByRule\.size[\s\S]*?dailyTrafficByRule\.size[\s\S]*?stableProbeByRule\.size/);
  const usersSource = readFileSync("client/src/pages/Users.tsx", "utf8");
  assert.match(usersSource, /useAutoFitTableColumns\(\{[\s\S]*?deps:\s*\[isLoading,\s*pagedUsers/);
  const hostsSource = readFileSync("client/src/pages/Hosts.tsx", "utf8");
  assert.match(hostsSource, /useAutoFitTableColumns\(\{[\s\S]*?isError[\s\S]*?isInitialLoadingWithoutCache/);
});

test("auto-fit column bounds prevent long unbreakable values from blowing out host, rule, tunnel, port-forward, and user tables while preserving manual resize max", () => {
  const hostNameCol = HOST_TABLE_COLUMNS.find((col) => col.id === "name")!;
  const ruleNameCol = RULE_TABLE_COLUMNS.find((col) => col.id === "name")!;
  const ruleRouteCol = RULE_TABLE_COLUMNS.find((col) => col.id === "route")!;

  assert.ok(clampAutoFitWidth(1030, hostNameCol) <= 320, `host name auto-fit width must be bounded, got ${clampAutoFitWidth(1030, hostNameCol)}`);
  assert.ok(clampAutoFitWidth(1030, ruleNameCol) <= 320, `rule name auto-fit width must be bounded, got ${clampAutoFitWidth(1030, ruleNameCol)}`);
  assert.ok(clampAutoFitWidth(1030, ruleRouteCol) <= 360, `rule route auto-fit width must be bounded, got ${clampAutoFitWidth(1030, ruleRouteCol)}`);

  // Manual user overrides still respect column.max (1200) even when auto-fit is capped by autoMax.
  const hostCols = hostTableColumns(defaultHostTableLayout());
  const resolvedWithAuto = resolveEffectiveColumns(hostCols, {}, { name: 1046 });
  assert.ok(resolvedWithAuto.find((col) => col.id === "name")!.width <= 320);
  const resolvedWithUser = resolveEffectiveColumns(hostCols, { name: 900 }, { name: 1046 });
  assert.equal(resolvedWithUser.find((col) => col.id === "name")!.width, 900);

  // Every Host and Rule table column keeps its effective auto-fit ceiling within [width, min(max, 420)].
  for (const col of [...HOST_TABLE_COLUMNS, ...RULE_TABLE_COLUMNS]) {
    const autoMax = (col as { autoMax?: number }).autoMax;
    const effectiveMax = autoMax !== undefined ? Math.min(col.max, autoMax) : col.max;
    assert.ok(effectiveMax >= col.width && effectiveMax <= col.max, `${col.id} effective auto-fit max ${effectiveMax} within [${col.width}, ${col.max}]`);
    assert.ok(effectiveMax <= 420, `${col.id} effective auto-fit max ${effectiveMax} prevents runaway expansion`);
    assert.equal(clampAutoFitWidth(1500, col), effectiveMax, `${col.id} clamps extreme content to ${effectiveMax}`);
  }
});

test("Users desktop table default columns fit within the 1440x900 desktop scroll viewport with bounded auto-fit", () => {
  const usersSource = readFileSync("client/src/pages/Users.tsx", "utf8");
  const userColsBlock = usersSource.slice(usersSource.indexOf("const USER_TABLE_COLUMNS"), usersSource.indexOf("];", usersSource.indexOf("const USER_TABLE_COLUMNS")));
  const userCols = [...userColsBlock.matchAll(/\{\s*id:\s*"([^"]+)"[^}]*width:\s*(\d+)[^}]*min:\s*(\d+)[^}]*max:\s*(\d+)(?:[^}]*autoMax:\s*(\d+))?/g)]
    .map((m) => ({ id: m[1], width: Number(m[2]), min: Number(m[3]), max: Number(m[4]), autoMax: m[5] ? Number(m[5]) : undefined }));
  assert.equal(userCols.length, 8, "all 8 Users columns parsed");
  const defaultTotalWidth = userCols.reduce((sum, col) => sum + col.width, 0);
  assert.ok(defaultTotalWidth <= 1100, `Users default total width (${defaultTotalWidth}px) must fit comfortably inside 1123px desktop viewport`);
  for (const col of userCols) {
    assert.ok(col.autoMax !== undefined && col.autoMax >= col.width && col.autoMax <= col.max && col.autoMax <= 300, `Users column ${col.id} autoMax bounded`);
  }
});
