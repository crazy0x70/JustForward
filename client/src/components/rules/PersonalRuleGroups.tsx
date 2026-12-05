import { useEffect, useRef, useState } from "react";
import { CaretDownIcon, FolderIcon, FolderOpenIcon, FolderPlusIcon, FoldersIcon, MagnifyingGlassIcon, PencilSimpleIcon, TrashIcon, XIcon } from "@phosphor-icons/react";
import { t } from "@/i18n";
import { trpc } from "@/lib/trpc";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { formatAddressWithPort } from "@/lib/ruleTargetAddress";
import { toast } from "@/lib/localizedToast";
import { cn } from "@/lib/utils";
import type { PersonalRuleGroup, PersonalRuleGroupCategory } from "@shared/ruleGroups";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { SortableDragHandle, SortableItem, SortableReorderContext, useOptimisticSortableOrder, useSortableReorder } from "@/components/SortableDragHandle";

const EMPTY_GROUPS: PersonalRuleGroup[] = [];
export const MAX_RULE_GROUP_BATCH_SELECTION = 500;

export function selectPageRuleIds(
  currentIds: readonly number[],
  pageRuleIds: readonly number[],
  max = MAX_RULE_GROUP_BATCH_SELECTION,
): { ids: number[]; capped: boolean } {
  const next = Array.from(new Set(currentIds.map(Number).filter(id => Number.isInteger(id) && id > 0)));
  const seen = new Set(next);
  let capped = false;
  for (const rawId of pageRuleIds) {
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    if (next.length >= max) {
      capped = true;
      break;
    }
    seen.add(id);
    next.push(id);
  }
  return { ids: next, capped };
}

export function deselectPageRuleIds(currentIds: readonly number[], pageRuleIds: readonly number[]): number[] {
  const toRemove = new Set(pageRuleIds.map(Number));
  return currentIds.filter(id => !toRemove.has(Number(id)));
}

export function applyEditorPageSelection(
  currentChanges: Record<number, boolean>,
  items: readonly { id: number; personalGroupIds?: number[] }[],
  groupId: number | null | undefined,
  selected: boolean,
  max = MAX_RULE_GROUP_BATCH_SELECTION,
): { changes: Record<number, boolean>; capped: boolean } {
  const next: Record<number, boolean> = { ...currentChanges };
  const pendingAdds: number[] = [];
  for (const rule of items) {
    const original = groupId ? !!rule.personalGroupIds?.includes(groupId) : false;
    if (selected === original) {
      delete next[rule.id];
    } else {
      pendingAdds.push(rule.id);
    }
  }
  let capped = false;
  for (const id of pendingAdds) {
    if (id in next) {
      next[id] = selected;
      continue;
    }
    if (Object.keys(next).length >= max) {
      capped = true;
      break;
    }
    next[id] = selected;
  }
  return { changes: next, capped };
}

function RuleGroupCategorySelect({
  value,
  onChange,
  disabled = false,
}: {
  value: PersonalRuleGroupCategory;
  onChange: (value: PersonalRuleGroupCategory) => void;
  disabled?: boolean;
}) {
  return (
    <Select value={value} onValueChange={next => onChange(next as PersonalRuleGroupCategory)} disabled={disabled}>
      <SelectTrigger aria-label={t("规则类型")} className="h-9 text-xs">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{t("全部规则")}</SelectItem>
        <SelectItem value="tunnel">{t("隧道转发")}</SelectItem>
        <SelectItem value="local">{t("端口转发")}</SelectItem>
        <SelectItem value="chain">{t("转发链")}</SelectItem>
        <SelectItem value="group">{t("转发组")}</SelectItem>
      </SelectContent>
    </Select>
  );
}

export function RuleGroupBulkToolbar({
  disabled = false,
  loading = false,
  canSelectPage,
  canDeselectPage,
  canClear = false,
  onSelectPage,
  onDeselectPage,
  onClear,
  summary,
}: {
  disabled?: boolean;
  loading?: boolean;
  canSelectPage: boolean;
  canDeselectPage: boolean;
  canClear?: boolean;
  onSelectPage: () => void;
  onDeselectPage: () => void;
  onClear?: () => void;
  summary?: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={disabled || loading || !canSelectPage} onClick={onSelectPage}>{t("全选本页")}</Button>
        <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={disabled || loading || !canDeselectPage} onClick={onDeselectPage}>{t("取消本页")}</Button>
        {onClear && <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" disabled={disabled || !canClear} onClick={onClear}>{t("清空已选")}</Button>}
      </div>
      {summary && <span className="text-xs tabular-nums text-muted-foreground">{summary}</span>}
    </div>
  );
}

export function useRefreshPersonalRuleGroups() {
  const utils = trpc.useUtils();
  return async () => {
    await Promise.all([utils.rules.personalGroups.invalidate(), utils.rules.list.invalidate(), utils.rules.listPage.invalidate(), utils.rules.listSummary.invalidate()]);
  };
}

function RuleGroupEditorDialog({ group, onClose }: { group: PersonalRuleGroup | null; onClose: () => void }) {
  const [name, setName] = useState(group?.name || "");
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<PersonalRuleGroupCategory>("all");
  const [page, setPage] = useState(1);
  const [changes, setChanges] = useState<Record<number, boolean>>({});
  const refresh = useRefreshPersonalRuleGroups();
  const query = trpc.rules.listPage.useQuery({ scope: "self", page, pageSize: 20, category, search }, { staleTime: 10_000, refetchOnWindowFocus: false });
  const save = trpc.rules.savePersonalGroup.useMutation({
    onSuccess: async () => { await refresh(); toast.success(t("分组已更新")); onClose(); },
    onError: error => toast.error(error.message),
  });
  const items = (query.data?.items || []) as (Record<string, any> & { id: number; name: string; personalGroupIds?: number[] })[];
  const changeCount = Object.keys(changes).length;
  const allPageSelected = items.length > 0 && items.every(rule => changes[rule.id] ?? (group ? !!rule.personalGroupIds?.includes(group.id) : false));
  const somePageSelected = items.some(rule => changes[rule.id] ?? (group ? !!rule.personalGroupIds?.includes(group.id) : false));
  const applyPageSelection = (selected: boolean) => {
    const result = applyEditorPageSelection(changes, items, group?.id, selected);
    setChanges(result.changes);
    if (result.capped) toast.info(t("每次最多调整 500 条规则"));
  };
  const submit = () => save.mutate({
    id: group?.id, name: name.trim(),
    addRuleIds: Object.entries(changes).filter(([, selected]) => selected).map(([id]) => Number(id)),
    removeRuleIds: Object.entries(changes).filter(([, selected]) => !selected).map(([id]) => Number(id)),
  });
  return <Dialog open onOpenChange={open => !open && !save.isPending && onClose()}>
    <DialogContent className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader className="shrink-0"><DialogTitle>{t(group ? "编辑分组" : "新增分组")}</DialogTitle><DialogDescription>{t("勾选加入，取消勾选移出，不影响其他分组。")}</DialogDescription></DialogHeader>
      <div className="-mx-1 min-h-0 flex-1 space-y-3 overflow-y-auto px-1 py-0.5">
        <div className="space-y-2"><Label htmlFor="rule-group-editor-name">{t("分组名")}</Label><Input id="rule-group-editor-name" autoFocus value={name} disabled={save.isPending} maxLength={64} onChange={event => setName(event.target.value)} /></div>
        <div className="grid min-w-0 gap-2 sm:grid-cols-[9rem_minmax(0,1fr)]">
          <RuleGroupCategorySelect value={category} onChange={next => { setCategory(next); setPage(1); }} disabled={save.isPending} />
          <div className="relative min-w-0"><MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input aria-label={t("搜索规则")} placeholder={t("搜索规则")} value={search} className="pl-9" disabled={save.isPending} onChange={event => { setSearch(event.target.value); setPage(1); }} /></div>
        </div>
        <RuleGroupBulkToolbar
          disabled={save.isPending}
          loading={query.isFetching}
          canSelectPage={items.length > 0 && !allPageSelected}
          canDeselectPage={somePageSelected}
          onSelectPage={() => applyPageSelection(true)}
          onDeselectPage={() => applyPageSelection(false)}
          summary={changeCount > 0 ? t("已变更 {0} 条", [changeCount]) : undefined}
        />
        <div className="max-h-[38dvh] space-y-1 overflow-y-auto rounded-lg border p-2">
          {items.map(rule => {
            const original = group ? !!rule.personalGroupIds?.includes(group.id) : false;
            const selected = changes[rule.id] ?? original;
            return <label key={rule.id} className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm hover:bg-kumo-tint">
              <Checkbox aria-label={rule.name} checked={selected} disabled={save.isPending || (!(rule.id in changes) && changeCount >= 500)} onCheckedChange={checked => setChanges(current => {
                const next = { ...current };
                if (checked === original) delete next[rule.id]; else next[rule.id] = checked;
                return next;
              })} />
              <span className="min-w-0 flex-1"><span className="block truncate">{rule.name}</span><span className="block truncate text-xs text-muted-foreground">{formatAddressWithPort(rule.targetIp, rule.targetPort)}</span></span><span className="text-xs tabular-nums text-muted-foreground">#{rule.id}</span>
            </label>;
          })}
          {query.isLoading && <p className="p-3 text-center text-sm text-muted-foreground">{t("加载中...")}</p>}
          {query.isError && <Button type="button" variant="ghost" onClick={() => query.refetch()}>{t("重试")}</Button>}
          {!query.isLoading && !query.isError && !items.length && <p className="p-3 text-center text-sm text-muted-foreground">{t("暂无规则")}</p>}
        </div>
        <div className="flex items-center justify-between gap-2"><Button type="button" variant="outline" size="sm" disabled={save.isPending || page <= 1 || query.isFetching} onClick={() => setPage(Math.max(1, (query.data?.page ?? page) - 1))}>{t("上一页")}</Button><span className="text-xs tabular-nums text-muted-foreground">{query.data?.page ?? page} / {query.data?.totalPages ?? 1}</span><Button type="button" variant="outline" size="sm" disabled={save.isPending || !query.data || page >= query.data.totalPages || query.isFetching} onClick={() => setPage((query.data?.page ?? page) + 1)}>{t("下一页")}</Button></div>
      </div>
      <DialogFooter className="shrink-0"><Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>{t("取消")}</Button><Button type="button" disabled={save.isPending || !name.trim()} onClick={submit}>{t("保存")}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function RuleGroupManagerDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const query = trpc.rules.personalGroups.useQuery(undefined, { enabled: open });
  const groups = query.data?.groups || EMPTY_GROUPS;
  const refresh = useRefreshPersonalRuleGroups();
  const confirm = useConfirmDialog();
  const [editing, setEditing] = useState<PersonalRuleGroup | null | undefined>();
  useEffect(() => { if (!open) setEditing(undefined); }, [open]);
  const remove = trpc.rules.deletePersonalGroup.useMutation({ onSuccess: refresh, onError: error => toast.error(error.message) });
  const reorder = trpc.rules.reorderPersonalGroups.useMutation({ onError: error => toast.error(error.message) });
  const pending = remove.isPending || reorder.isPending;
  const order = useOptimisticSortableOrder({ items: groups, getId: group => Number(group.id) });
  const sortable = useSortableReorder({ items: order.items, getId: group => Number(group.id), disabled: pending || groups.length < 2,
    onReorder: next => {
      const request = order.begin(next);
      reorder.mutate({ ids: next.map(group => Number(group.id)) }, { onError: () => order.release(request), onSettled: () => order.resync(request, refresh) });
    },
  });
  return <Dialog open={open} onOpenChange={value => !pending && editing === undefined && onOpenChange(value)}>
    <DialogContent className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-lg">
      <DialogHeader className="shrink-0"><DialogTitle>{t("管理分组")}</DialogTitle><DialogDescription>{t("仅整理自己的规则，不影响转发和授权。")}</DialogDescription></DialogHeader>
      <Button type="button" variant="outline" className="shrink-0 self-end gap-2" disabled={pending} onClick={() => setEditing(null)}><FolderPlusIcon className="size-4" />{t("新增分组")}</Button>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
        {query.isError && <Button variant="outline" onClick={() => query.refetch()}>{t("重试")}</Button>}
        {!query.isLoading && !groups.length && <p className="py-6 text-center text-sm text-muted-foreground">{t("暂无分组")}</p>}
        <SortableReorderContext sortable={sortable} ids={order.items.map(group => Number(group.id))} strategy="vertical" restrictToList>
          {order.items.map(group => <SortableItem key={group.id} id={Number(group.id)} disabled={sortable.disabled}>
            {({ itemProps, handleProps, isDragging }) => <div {...itemProps} className={cn("flex items-center gap-2 rounded-lg border bg-background p-2.5", isDragging && "opacity-60")}>
              <SortableDragHandle dragHandleProps={handleProps} visible busy={pending} />
              <span className="min-w-0 flex-1 truncate text-sm" title={group.name}>{group.name}</span><Badge variant="secondary">{group.count}</Badge>
              <Button type="button" variant="ghost" size="icon" disabled={pending} title={t("编辑分组")} aria-label={t("编辑分组")} onClick={() => setEditing(group)}><PencilSimpleIcon className="size-4" /></Button>
              <Button variant="ghost" size="icon" disabled={pending} aria-label={t("删除分组")} onClick={async () => {
                if (await confirm({ title: t("删除分组"), description: t("仅移除分组及其归属关系，规则和其他分组会保留。"), confirmText: t("删除"), tone: "destructive" })) {
                  remove.mutate({ id: group.id });
                }
              }}><TrashIcon className="size-4 text-destructive" /></Button>
            </div>}
          </SortableItem>)}
        </SortableReorderContext>
      </div>
      <DialogFooter className="shrink-0"><Button variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>{t("关闭")}</Button></DialogFooter>
    </DialogContent>
    {editing !== undefined && <RuleGroupEditorDialog key={editing?.id ?? "new"} group={editing} onClose={() => setEditing(undefined)} />}
  </Dialog>;
}

export function RuleGroupMultiSelect({ value, onChange, disabled = false }: { value: number[]; onChange: (ids: number[]) => void; disabled?: boolean }) {
  const valueRef = useRef(value);
  valueRef.current = value;
  const query = trpc.rules.personalGroups.useQuery();
  const groups = query.data?.groups || EMPTY_GROUPS;
  const refresh = useRefreshPersonalRuleGroups();
  const [search, setSearch] = useState("");
  const [manager, setManager] = useState(false);
  const [open, setOpen] = useState(false);
  const save = trpc.rules.savePersonalGroup.useMutation({ onSuccess: async result => { await refresh(); onChange([...new Set([...valueRef.current, result.id])]); setSearch(""); }, onError: error => toast.error(error.message) });
  // Only prune removed groups after a successful response, never while loading.
  useEffect(() => {
    if (!query.data) return;
    const allowed = new Set(query.data.groups.map(group => Number(group.id)));
    const next = value.filter(id => allowed.has(id));
    if (next.length !== value.length) onChange(next);
  }, [query.data, value, onChange]);
  const selected = groups.filter(group => value.includes(group.id));
  return <div className="space-y-2">
    <div className="flex min-h-5 items-center justify-between gap-2">
      <Label>{t("规则分组")}</Label>
      <button
        type="button"
        disabled={disabled}
        onClick={() => setManager(true)}
        className="text-xs font-medium text-primary transition-colors hover:underline disabled:pointer-events-none disabled:opacity-50"
      >
        {t("管理分组")}
      </button>
    </div>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled || query.isLoading}
          className="flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-lg bg-kumo-control px-3 py-1.5 text-left text-sm text-kumo-default ring-1 ring-kumo-line transition-shadow duration-150 hover:ring-kumo-interact focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/45 data-[popup-open]:ring-2 data-[popup-open]:ring-kumo-brand/45 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span className={cn("min-w-0 truncate", selected.length === 0 && "text-kumo-placeholder")}>
            {selected.length ? t("已选 {0} 个分组", [selected.length]) : t("选择分组（可多选）")}
          </span>
          <CaretDownIcon className="h-4 w-4 shrink-0 text-kumo-subtle opacity-70" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="action-menu-content max-h-[var(--available-height)] w-[min(22rem,calc(100vw-3rem))] overflow-y-auto rounded-lg p-2" align="start">
        <Input autoFocus value={search} maxLength={64} onChange={event => setSearch(event.target.value)} placeholder={t("搜索或新增分组")} className="mb-2" />
        <div className="max-h-52 space-y-1 overflow-y-auto">
          {groups.filter(group => group.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())).map(group => <label key={group.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-2 text-sm hover:bg-kumo-tint"><Checkbox aria-label={group.name} disabled={disabled} checked={value.includes(group.id)} onCheckedChange={checked => onChange(checked ? [...new Set([...value, group.id])] : value.filter(id => id !== group.id))} /><span className="min-w-0 flex-1 truncate">{group.name}</span><span className="text-xs text-muted-foreground">{group.count}</span></label>)}
        </div>
        {!!search.trim() && !groups.some(group => group.name.toLocaleLowerCase() === search.trim().toLocaleLowerCase()) && <Button type="button" variant="ghost" className="mt-1 w-full justify-start" disabled={save.isPending || groups.length >= 100} onClick={() => save.mutate({ name: search.trim() })}><FolderPlusIcon className="size-4" />{t("新增分组")}</Button>}
        {query.isError && <Button variant="ghost" onClick={() => query.refetch()}>{t("重试")}</Button>}
      </PopoverContent>
    </Popover>
    {selected.length > 0 && <div className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">{selected.map(group => <Badge key={group.id} variant="secondary" className="max-w-full gap-1"><span className="truncate">{group.name}</span><button type="button" disabled={disabled} aria-label={t("移出分组")} onClick={() => onChange(value.filter(id => id !== group.id))}><XIcon className="size-3" /></button></Badge>)}</div>}
    <RuleGroupManagerDialog open={manager} onOpenChange={setManager} />
  </div>;
}

export function RuleGroupBar({
  value,
  onChange,
  category = "all",
  onOpenBulkAssign,
}: {
  value: number | null;
  onChange: (id: number | null) => void;
  category?: PersonalRuleGroupCategory;
  onOpenBulkAssign?: () => void;
}) {
  const query = trpc.rules.personalGroups.useQuery({ category }, { staleTime: 10_000, refetchInterval: adaptivePollingInterval(pollingInterval("normal")) });
  const [manager, setManager] = useState(false);
  useEffect(() => {
    // "Ungrouped" is a built-in filter, not a row in the custom group list.
    if (!query.data || value === null || value === 0) return;
    const selected = query.data.groups.find(group => group.id === value);
    if (!selected || Number(selected.count || 0) <= 0) onChange(null);
  }, [query.data, value, onChange]);
  const options = [{ id: null, name: t("全部"), count: query.data?.total }, ...(query.data?.groups || []), { id: 0, name: t("未分组"), count: query.data?.ungrouped }];
  return <div className="flex min-w-0 items-center gap-2 rounded-lg border border-kumo-hairline bg-kumo-base p-2.5">
    <div className="flex min-w-0 flex-1 gap-2 overflow-x-auto py-0.5">{options.map(group => {
      const active = value === group.id;
      const Icon = group.id === 0 ? FolderIcon : FoldersIcon;
      return <button key={group.id ?? "all"} type="button" aria-pressed={active} title={group.name} className={cn("inline-flex h-9 max-w-56 shrink-0 items-center gap-2 rounded-md border px-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", active ? "border-chart-1/35 bg-chart-1/10 text-chart-1 shadow-sm" : "border-kumo-hairline bg-kumo-base text-muted-foreground hover:bg-kumo-tint hover:text-foreground")} onClick={() => onChange(group.id)}><Icon className="size-3.5 shrink-0" /><span className="truncate">{group.name}</span><span className={cn("rounded px-1.5 py-0.5 text-[11px] tabular-nums", active ? "bg-chart-1/15 text-chart-1" : "bg-kumo-recessed text-muted-foreground")}>{group.count ?? "–"}</span></button>;
    })}</div>
    {onOpenBulkAssign && (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-9 shrink-0 gap-1.5 border-kumo-hairline bg-kumo-base px-3 text-xs text-foreground"
        onClick={onOpenBulkAssign}
      >
        <FoldersIcon className="size-4" />
        <span>{t("批量分组")}</span>
      </Button>
    )}
    <Button type="button" variant="outline" size="icon" className="size-9 shrink-0 border-kumo-hairline bg-kumo-base text-muted-foreground" title={t("管理分组")} aria-label={t("管理分组")} onClick={() => setManager(true)}><FolderOpenIcon className="size-4" /></Button>
    <RuleGroupManagerDialog open={manager} onOpenChange={setManager} />
  </div>;
}

export function useRuleGroupBulkEditor({ enabled }: { enabled: boolean }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [category, updateCategory] = useState<PersonalRuleGroupCategory>("all");
  const [ids, setIds] = useState<number[]>([]);
  const [groupIds, updateGroupIds] = useState<number[]>([]);
  const [mode, updateMode] = useState<"replace" | "add" | "remove">("add");
  const setCategory = (next: PersonalRuleGroupCategory) => {
    updateCategory(next);
    setPage(1);
  };
  const setGroupIds = (next: number[]) => {
    updateGroupIds(next);
    setPage(1);
    setIds([]);
  };
  const setMode = (next: typeof mode) => {
    updateMode(next);
    setPage(1);
    setIds([]);
  };
  const refresh = useRefreshPersonalRuleGroups();
  const confirm = useConfirmDialog();
  const query = trpc.rules.listPage.useQuery({
    scope: "self", page, pageSize: 20, category, search,
    personalGroupChange: mode === "replace" ? undefined : { mode, groupIds },
  }, { enabled, staleTime: 10_000, refetchOnWindowFocus: false });
  const move = trpc.rules.moveToPersonalGroups.useMutation({ onSuccess: async () => { setIds([]); await refresh(); toast.success(t("分组已更新")); }, onError: error => toast.error(error.message) });
  useEffect(() => {
    if (enabled) return;
    setPage(1);
    setSearch("");
    updateCategory("all");
    setIds([]);
    updateGroupIds([]);
    updateMode("add");
  }, [enabled]);
  const items = (query.data?.items || []) as any[];
  const canApply = enabled && ids.length > 0 && !move.isPending && (mode === "replace" || groupIds.length > 0);
  const apply = async () => {
    if (!canApply) return;
    if (mode === "replace" && !(await confirm({ title: t("替换分组"), description: t("所选规则原有的分组归属将被替换。"), confirmText: t("继续") }))) return;
    move.mutate({ ids, groupIds, mode });
  };
  return { page, setPage, search, setSearch, category, setCategory, ids, setIds, groupIds, setGroupIds, mode, setMode, query, items, isPending: move.isPending, canApply, apply };
}

type RuleGroupBulkEditorState = ReturnType<typeof useRuleGroupBulkEditor>;

export function RuleGroupBulkEditor({ editor }: { editor: RuleGroupBulkEditorState }) {
  const { search, setSearch, category, setCategory, setPage, ids, setIds, groupIds, setGroupIds, mode, setMode, query, items, isPending } = editor;
  const pageIds = items.map(rule => Number(rule.id)).filter(id => Number.isInteger(id) && id > 0);
  const allPageSelected = pageIds.length > 0 && pageIds.every(id => ids.includes(id));
  const somePageSelected = pageIds.some(id => ids.includes(id));
  const handleSelectPage = () => {
    const result = selectPageRuleIds(ids, pageIds);
    setIds(result.ids);
    if (result.capped) toast.info(t("单次最多选择 500 条规则"));
  };
  const handleDeselectPage = () => {
    setIds(current => deselectPageRuleIds(current, pageIds));
  };
  return <div className="space-y-3">
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_8rem] items-start gap-2">
      <RuleGroupMultiSelect value={groupIds} onChange={setGroupIds} disabled={isPending} />
      <div className="min-w-0 space-y-2">
        <div className="flex min-h-5 items-center"><Label>{t("操作")}</Label></div>
        <Select value={mode} onValueChange={value => setMode(value as typeof mode)} disabled={isPending}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="add">{t("加入分组")}</SelectItem><SelectItem value="remove">{t("移出分组")}</SelectItem><SelectItem value="replace">{t("替换分组")}</SelectItem></SelectContent></Select>
      </div>
    </div>
    <div className="grid min-w-0 gap-2 sm:grid-cols-[9rem_minmax(0,1fr)]">
      <RuleGroupCategorySelect value={category} onChange={setCategory} disabled={isPending} />
      <div className="relative min-w-0"><MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input value={search} disabled={isPending} onChange={event => { setSearch(event.target.value); setPage(1); }} placeholder={t("搜索规则")} className="pl-9" /></div>
    </div>
    <RuleGroupBulkToolbar
      disabled={isPending}
      loading={query.isFetching}
      canSelectPage={pageIds.length > 0 && !allPageSelected}
      canDeselectPage={somePageSelected}
      canClear={ids.length > 0}
      onSelectPage={handleSelectPage}
      onDeselectPage={handleDeselectPage}
      onClear={() => setIds([])}
      summary={t("已选 {0} 条", [ids.length])}
    />
    <div aria-busy={query.isFetching} className="min-h-48 space-y-1 rounded-lg border p-2">
      {items.map(rule => <label key={rule.id} className="flex cursor-pointer items-center gap-2 rounded p-2 text-sm hover:bg-kumo-tint"><Checkbox aria-label={rule.name} disabled={isPending || (!ids.includes(rule.id) && ids.length >= 500)} checked={ids.includes(rule.id)} onCheckedChange={checked => setIds(current => checked ? [...new Set([...current, rule.id])] : current.filter(id => id !== rule.id))} /><span className="min-w-0 flex-1 truncate">{rule.name}</span><span className="text-xs text-muted-foreground">#{rule.id}</span></label>)}
      {query.isLoading && <p className="p-2 text-sm text-muted-foreground">{t("加载中...")}</p>}
      {query.isError && <Button variant="ghost" onClick={() => query.refetch()}>{t("重试")}</Button>}
      {!query.isLoading && !query.isError && !items.length && <p className="p-2 text-sm text-muted-foreground">{mode !== "replace" && !groupIds.length ? t("请先选择分组") : t("没有匹配的转发规则")}</p>}
    </div>
  </div>;
}

export function RuleGroupBulkPagination({ editor }: { editor: RuleGroupBulkEditorState }) {
  const { page, setPage, query, isPending } = editor;
  const currentPage = query.data?.page ?? page;
  return <div className="flex items-center gap-2">
    <Button type="button" variant="outline" size="sm" disabled={isPending || currentPage <= 1 || query.isFetching} onClick={() => setPage(currentPage - 1)}>{t("上一页")}</Button>
    <span className="text-xs tabular-nums">{currentPage} / {query.data?.totalPages ?? 1}</span>
    <Button type="button" variant="outline" size="sm" disabled={isPending || !query.data || currentPage >= query.data.totalPages || query.isFetching} onClick={() => setPage(currentPage + 1)}>{t("下一页")}</Button>
  </div>;
}

export function RuleGroupBulkApplyButton({ editor }: { editor: RuleGroupBulkEditorState }) {
  return <Button type="button" disabled={!editor.canApply} onClick={editor.apply}>{t("应用到 {0} 条规则", [editor.ids.length])}</Button>;
}

export function QuickRuleGroupDialog({
  open,
  onOpenChange,
  ruleIds,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ruleIds: number[];
  onSuccess?: () => void;
}) {
  const [targetGroupIds, setTargetGroupIds] = useState<number[]>([]);
  const [assignMode, setAssignMode] = useState<"add" | "remove" | "replace">("add");
  const refresh = useRefreshPersonalRuleGroups();
  const confirm = useConfirmDialog();
  const normalizedIds = Array.from(
    new Set(ruleIds.map(Number).filter(id => Number.isInteger(id) && id > 0)),
  ).slice(0, MAX_RULE_GROUP_BATCH_SELECTION);
  useEffect(() => {
    if (open) return;
    setTargetGroupIds([]);
    setAssignMode("add");
  }, [open]);
  const move = trpc.rules.moveToPersonalGroups.useMutation({
    onSuccess: async () => {
      await refresh();
      toast.success(t("分组已更新"));
      onOpenChange(false);
      onSuccess?.();
    },
    onError: error => toast.error(error.message),
  });
  const canSubmit = open && normalizedIds.length > 0 && !move.isPending && (assignMode === "replace" || targetGroupIds.length > 0);
  const submit = async () => {
    if (!canSubmit) return;
    if (assignMode === "replace" && !(await confirm({ title: t("替换分组"), description: t("所选规则原有的分组归属将被替换。"), confirmText: t("继续") }))) return;
    move.mutate({ ids: normalizedIds, groupIds: targetGroupIds, mode: assignMode });
  };
  return (
    <Dialog open={open} onOpenChange={value => !move.isPending && onOpenChange(value)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("批量设置分组")}</DialogTitle>
          <DialogDescription>{t("将为已选的 {0} 条规则设置分组", [normalizedIds.length])}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-1">
          <div className="space-y-2">
            <Label htmlFor="quick-rule-group-mode">{t("操作方式")}</Label>
            <Select value={assignMode} onValueChange={value => setAssignMode(value as typeof assignMode)} disabled={move.isPending}>
              <SelectTrigger id="quick-rule-group-mode">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="add">{t("加入分组")}</SelectItem>
                <SelectItem value="remove">{t("移出分组")}</SelectItem>
                <SelectItem value="replace">{t("替换分组")}</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs leading-5 text-muted-foreground">
              {assignMode === "add"
                ? t("保留规则原有分组，并额外加入到所选分组。")
                : assignMode === "remove"
                  ? t("仅从所选分组中移出，不影响其他分组。")
                  : t("清空所选规则原有分组并替换为当前选中的分组；不选任何分组时将移至未分组。")}
            </p>
          </div>
          <RuleGroupMultiSelect value={targetGroupIds} onChange={setTargetGroupIds} disabled={move.isPending} />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={move.isPending} onClick={() => onOpenChange(false)}>{t("取消")}</Button>
          <Button type="button" disabled={!canSubmit} onClick={submit}>{t("应用到 {0} 条规则", [normalizedIds.length])}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
