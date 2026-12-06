import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MAX_RULE_BATCH_SELECTION,
  deselectPageRuleIds,
  ruleBatchCanAdvance,
  ruleBatchModeAvailable,
  ruleBatchModes,
  ruleBatchStages,
  selectPageRuleIds,
} from "./ruleBatchFlow";

const ready = { busy: false, selectedRules: 3, selectedTargets: 2 };

test("batch modes cover rule management operations", () => {
  assert.deepEqual(ruleBatchModes(), ["operate", "copy", "edit"]);
});

test("batch mode defaults and dropdown options respect rule availability", () => {
  const empty = { hasRules: false };
  const existing = { hasRules: true };
  const firstMode = (access: typeof empty) =>
    ruleBatchModes().find((mode) => ruleBatchModeAvailable(mode, access));
  assert.equal(firstMode(empty), undefined);
  assert.equal(firstMode(existing), "operate");
  for (const mode of ["operate", "copy", "edit"] as const) {
    assert.equal(ruleBatchModeAvailable(mode, empty), false);
    assert.equal(ruleBatchModeAvailable(mode, existing), true);
  }
});

test("batch modes have compact single-column workflows", () => {
  assert.deepEqual(ruleBatchStages("copy"), ["selectRules", "configureTarget", "confirm"]);
  assert.deepEqual(ruleBatchStages("edit"), ["selectRules", "editRules"]);
  assert.deepEqual(ruleBatchStages("operate"), ["operate"]);
  assert.equal(ruleBatchCanAdvance("operate", 1, ready), false);
});

test("copy and edit require rules, copy requires targets before confirmation, and busy workflows never advance", () => {
  assert.equal(ruleBatchCanAdvance("copy", 1, { ...ready, selectedTargets: 0 }), true);
  assert.equal(ruleBatchCanAdvance("copy", 1, { ...ready, selectedRules: 0 }), false);
  assert.equal(ruleBatchCanAdvance("copy", 2, { ...ready, selectedTargets: 0 }), false);
  assert.equal(ruleBatchCanAdvance("copy", 2, { ...ready, selectedRules: 0 }), false);
  assert.equal(ruleBatchCanAdvance("copy", 2, ready), true);
  assert.equal(ruleBatchCanAdvance("copy", 3, ready), false);
  assert.equal(ruleBatchCanAdvance("edit", 1, { ...ready, selectedTargets: 0 }), true);
  assert.equal(ruleBatchCanAdvance("edit", 1, { ...ready, selectedRules: 0 }), false);
  for (const mode of ["copy", "edit"] as const) {
    assert.equal(ruleBatchCanAdvance(mode, 1, { ...ready, busy: true }), false);
    assert.equal(ruleBatchCanAdvance(mode, 0, ready), false);
  }
});

test("page rule selection helpers deduplicate, enforce selection cap, and deselect current page only", () => {
  assert.equal(MAX_RULE_BATCH_SELECTION, 500);
  assert.deepEqual(selectPageRuleIds([1, 2, 1, -3, 0], [2, 3, 4, 3]), { ids: [1, 2, 3, 4], capped: false });
  assert.deepEqual(selectPageRuleIds([1, 2], [2, 3, 4], 3), { ids: [1, 2, 3], capped: true });
  assert.deepEqual(deselectPageRuleIds([1, 2, 3, 4], [2, 4, 9]), [1, 3]);
});

test("batch dialog keeps a compact fixed shell, removes split layouts and duplicate transfer tabs", () => {
  const source = readFileSync(new URL("../pages/Rules.tsx", import.meta.url), "utf8");
  const start = source.indexOf('<Dialog open={showCopyDialog}');
  const batch = source.slice(start, source.indexOf('<Dialog open={!!resetTrafficTarget}', start));
  assert.match(batch, /grid-rows-\[auto_minmax\(0,1fr\)_auto\].*sm:max-w-\[640px\]/);
  assert.match(batch, /ref=\{copyBodyRef\}.*min-h-0 touch-pan-y.*overflow-y-auto overscroll-contain/);
  assert.doesNotMatch(batch, /lg:grid-cols|md:grid-cols|<ArrowRight /);
  assert.doesNotMatch(batch, /左侧|右侧|copySelectedRules\.map/);
  assert.doesNotMatch(batch, /isBatchImportMode|isBatchExportMode|batchCategories/);
  assert.match(batch, /batchStep === 1 &&/);
  assert.match(batch, /batchStep === 2 &&/);
  assert.match(batch, /batchIsFinalStep && isBatchCopyMode/);
  const footer = batch.slice(batch.indexOf("<DialogFooter"));
  for (const operation of ["enable", "pause", "restart"]) assert.ok(footer.includes(`handleBatchRuleOperation("${operation}")`));
  assert.ok(footer.includes("handleBatchDeleteRules"));
  assert.ok(footer.includes("!batchCanAdvance"));
});

test("batch header uses a guarded operation dropdown without duplicate transfer categories", () => {
  const source = readFileSync(new URL("../pages/Rules.tsx", import.meta.url), "utf8");
  const start = source.indexOf('<Dialog open={showCopyDialog}');
  const header = source.slice(start, source.indexOf('</DialogHeader>', start));
  assert.doesNotMatch(header, /sm:grid-cols-3|batchCategories/);
  assert.match(header, /<Select value=\{copyManageMode\}.*switchCopyManageMode.*disabled=\{copyActionPending\}/);
  assert.match(header, /htmlFor="batch-manage-operation"/);
  assert.match(header, /ruleBatchModes\(\)\.map/);
  assert.match(header, /disabled=\{!ruleBatchModeAvailable\(mode, batchAccess\)\}/);
});

test("toolbar exposes direct flux-panel import and export dialogs without tunnel listenPort leaks", () => {
  const source = readFileSync(new URL("../pages/Rules.tsx", import.meta.url), "utf8");
  assert.match(source, /onClick=\{openImportDialog\}/);
  assert.match(source, /onClick=\{openExportDialog\}/);
  assert.match(source, /disabled=\{transferSourceRules\.length === 0 && ruleScopeTotal === 0\}/);
  assert.match(source, /importScopeType !== "tunnel" \|\| importTunnelEntryHostId > 0/);
  assert.match(source, /serializeFluxRuleTransferText/);
  assert.match(source, /parseFluxRuleTransferText/);
  assert.doesNotMatch(source, /selectedTunnel\.listenPort|selectedBatchEditTunnel\.listenPort/);
});

test("rules table centers headers, exposes autofit hooks, avoids crushing entry chips and supports direct selection batch bar", () => {
  const source = readFileSync(new URL("../pages/Rules.tsx", import.meta.url), "utf8");
  const tableStart = source.indexOf("<Table floatingScrollbar");
  const table = source.slice(tableStart, source.indexOf("</Table>", tableStart));
  assert.match(table, /<col className="w-\[44px\]" \/>/);
  assert.match(table, /<col className="w-\[36px\]" \/>/);
  assert.match(table, /data-autofit-col=\{column\.id\}/);
  assert.match(table, /data-col-id=\{column\.id\} className="relative overflow-hidden whitespace-nowrap px-3\.5 text-center"/);
  assert.doesNotMatch(table, /column\.id === "actions" && "text-right"/);
  assert.match(table, /aria-label=\{translateText\("全选当前页"\)\}/);
  assert.match(table, /colSpan=\{tableLayout\.columns\.length \+ 2\}/);

  const entryStart = source.indexOf("const renderTableTransferEntry =");
  const entry = source.slice(entryStart, source.indexOf("const renderTableTransferExit =", entryStart));
  assert.match(entry, /flex-wrap/);
  assert.doesNotMatch(entry, /overflow-hidden/);

  assert.match(source, /已选 \{0\} 条规则/);
  assert.match(source, /全选筛选结果 \(\{0\}\)/);
  assert.match(source, /translateText\("清空选择"\)/);
  assert.match(source, /handleSelectedRuleOperation\("enable"\)/);
  assert.match(source, /handleSelectedRuleOperation\("pause"\)/);
  assert.match(source, /handleSelectedRuleOperation\("restart"\)/);
  assert.match(source, /handleSelectedDeleteRules/);
  assert.match(source, /const writableSelectedRuleIds = useMemo/);
  assert.match(source, /selectedRuleIds\.filter\(\(id\) => !adminManagedRuleIdSet\.has\(id\)\)/);
  assert.match(source, /disabled=\{inlineBatchWorking \|\| selectingAllFiltered \|\| copyActionPending \|\| writableSelectedRuleIds\.length === 0\}/);
  assert.match(source, /selectAllFilteredRequestRef\.current \+= 1;[\s\S]*?\}, \[rulePageFilterKey\]\);/);
  assert.match(source, /disabled=\{selectablePagedRuleIds\.length === 0 \|\| inlineBatchWorking \|\| selectingAllFiltered \|\| copyActionPending\}/);
});
