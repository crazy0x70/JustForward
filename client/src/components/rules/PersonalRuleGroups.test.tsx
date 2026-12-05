import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RuleGroupBulkApplyButton,
  RuleGroupBulkPagination,
  RuleGroupBulkToolbar,
  applyEditorPageSelection,
  deselectPageRuleIds,
  selectPageRuleIds,
} from "./PersonalRuleGroups";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "@/i18n";

type Editor = Parameters<typeof RuleGroupBulkApplyButton>[0]["editor"];
function editor(overrides: Partial<Editor> = {}): Editor {
  return {
    ids: [1, 2, 3], canApply: true, isPending: false, apply: async () => {},
    page: 1, setPage: () => {}, query: { data: { page: 1, totalPages: 3 }, isFetching: false },
    ...overrides,
  } as Editor;
}

test("group Apply renders independently in the footer with count and disabled state", () => {
  const active = renderToStaticMarkup(<RuleGroupBulkApplyButton editor={editor()} />);
  assert.match(active, /应用到 3 条规则/);
  assert.match(active, /type="button"/);
  assert.doesNotMatch(active, /disabled=""/);
  for (const ids of [[], [1, 2]]) {
    const disabled = renderToStaticMarkup(<RuleGroupBulkApplyButton editor={editor({ ids, canApply: false })} />);
    assert.match(disabled, /disabled=""/);
  }
});

test("group footer pagination disables page changes while fetching or saving", () => {
  const ready = renderToStaticMarkup(<RuleGroupBulkPagination editor={editor()} />);
  assert.equal((ready.match(/disabled=""/g) || []).length, 1);
  assert.match(ready, /1 \/ 3/);
  for (const state of [editor({ isPending: true }), editor({ query: { data: { page: 1, totalPages: 3 }, isFetching: true } as Editor["query"] })]) {
    const html = renderToStaticMarkup(<RuleGroupBulkPagination editor={state} />);
    assert.equal((html.match(/disabled=""/g) || []).length, 2);
  }
  const last = renderToStaticMarkup(<RuleGroupBulkPagination editor={editor({ page: 3, query: { data: { page: 3, totalPages: 3 }, isFetching: false } as Editor["query"] })} />);
  assert.equal((last.match(/disabled=""/g) || []).length, 1);
  assert.match(last, /3 \/ 3/);
});

test("page selection helpers preserve cross-page picks, deduplicate and enforce selection caps", () => {
  const added = selectPageRuleIds([1, 2], [2, 3, 4], 5);
  assert.deepEqual(added, { ids: [1, 2, 3, 4], capped: false });

  const capped = selectPageRuleIds([1, 2, 3], [3, 4, 5, 6], 4);
  assert.deepEqual(capped, { ids: [1, 2, 3, 4], capped: true });

  const deselected = deselectPageRuleIds([1, 2, 3, 4], [2, 4]);
  assert.deepEqual(deselected, [1, 3]);
});

test("group editor page selection tracks minimal membership deltas and enforces delta limits", () => {
  const items = [
    { id: 10, personalGroupIds: [7] },
    { id: 11, personalGroupIds: [] },
    { id: 12, personalGroupIds: [8] },
  ];
  const selectAll = applyEditorPageSelection({ 10: false, 99: true }, items, 7, true, 500);
  assert.deepEqual(selectAll, { changes: { 99: true, 11: true, 12: true }, capped: false });

  const deselectAll = applyEditorPageSelection({ 11: true, 99: true }, items, 7, false, 500);
  assert.deepEqual(deselectAll, { changes: { 99: true, 10: false }, capped: false });

  const capped = applyEditorPageSelection({ 10: false, 99: true }, items, 7, true, 2);
  assert.deepEqual(capped, { changes: { 99: true, 11: true }, capped: true });
});

test("bulk selection toolbar renders Chinese and English labels with accurate disabled states", async () => {
  const active = renderToStaticMarkup(
    <RuleGroupBulkToolbar
      canSelectPage
      canDeselectPage
      canClear
      onSelectPage={() => {}}
      onDeselectPage={() => {}}
      onClear={() => {}}
      summary="已选 4 条"
    />,
  );
  assert.match(active, /全选本页/);
  assert.match(active, /取消本页/);
  assert.match(active, /清空已选/);
  assert.match(active, /已选 4 条/);
  assert.doesNotMatch(active, /disabled=""/);

  const editorToolbar = renderToStaticMarkup(
    <RuleGroupBulkToolbar
      loading
      canSelectPage
      canDeselectPage
      onSelectPage={() => {}}
      onDeselectPage={() => {}}
    />,
  );
  assert.doesNotMatch(editorToolbar, /清空已选/);
  assert.equal((editorToolbar.match(/disabled=""/g) || []).length, 2);

  const previous = getLanguagePreference();
  try {
    setLanguagePreference("en");
    await initializeLanguage();
    const english = renderToStaticMarkup(
      <RuleGroupBulkToolbar
        canSelectPage
        canDeselectPage
        canClear
        onSelectPage={() => {}}
        onDeselectPage={() => {}}
        onClear={() => {}}
        summary="4 selected"
      />,
    );
    assert.match(english, /Select page/);
    assert.match(english, /Deselect page/);
    assert.match(english, /Clear selected/);
    assert.doesNotMatch(english, /\p{Script=Han}/u);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("QuickRuleGroupDialog, RuleGroupBar and group editors expose bulk grouping workflows", () => {
  const source = readFileSync(new URL("./PersonalRuleGroups.tsx", import.meta.url), "utf8");
  const quickStart = source.indexOf("export function QuickRuleGroupDialog(");
  assert.ok(quickStart > 0);
  const quick = source.slice(quickStart);
  assert.match(quick, /将为已选的 \{0\} 条规则设置分组/);
  assert.match(quick, /trpc\.rules\.moveToPersonalGroups\.useMutation/);
  assert.match(quick, /assignMode === "replace" && !\(await confirm\(/);
  assert.match(quick, /<RuleGroupMultiSelect /);

  const barStart = source.indexOf("export function RuleGroupBar(");
  const bar = source.slice(barStart, source.indexOf("export function useRuleGroupBulkEditor", barStart));
  assert.match(bar, /onOpenBulkAssign\?: \(\) => void/);
  assert.match(bar, /批量分组/);

  const editorDialogStart = source.indexOf("function RuleGroupEditorDialog(");
  const editorDialog = source.slice(editorDialogStart, source.indexOf("export function RuleGroupManagerDialog", editorDialogStart));
  assert.match(editorDialog, /<RuleGroupCategorySelect /);
  assert.match(editorDialog, /<RuleGroupBulkToolbar/);
});
