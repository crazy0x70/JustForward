import { t as translateText } from "@/i18n";
import { translateErrorNotificationText } from "@/i18n/messages";
import { useAuth } from "@/_core/hooks/useAuth";
import AutoAnimateContainer from "@/components/AutoAnimateContainer";
import ColumnResizeHandle from "@/components/ColumnResizeHandle";
import DataSectionLoading from "@/components/DataSectionLoading";
import { ForwardGroupMembers } from "@/components/ForwardGroupMembers";
import { HostMultiSelect } from "@/components/HostMultiSelect";
import HostViewSelect from "@/components/hosts/HostViewSelect";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import { PortEntryRuntimeSummary } from "@/components/PortEntryRuntimeSummary";
import { SortableDragHandle, SortableItem, SortableReorderContext, useSortableReorder } from "@/components/SortableDragHandle";
import { operationalBadgeClass, resolvePortForwardOperationalStatus } from "@/lib/operationalStatus";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  formatEffectivePortRange,
  hostPrimaryIp,
  validatePortRangeInputs,
} from "@/lib/portRange";
import { useAutoFitTableColumns } from "@/hooks/useAutoFitTableColumns";
import { useLocalTableLayout } from "@/hooks/useLocalTableLayout";
import { toast } from "@/lib/localizedToast";
import { visiblePollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import {
  FORWARD_TYPES,
  FORWARD_TYPE_LABELS,
  isForwardProtocolEnabled,
  normalizeForwardProtocolSettings,
  type ForwardType,
} from "@shared/forwardTypes";
import type { TableColumn } from "@shared/tableLayout";
import {
  formatTrafficMultiplier,
  trafficMultiplierFromInput,
  trafficMultiplierToInputValue,
} from "@shared/trafficMultiplier";
import {
  ArrowsClockwiseIcon,
  ArrowsLeftRightIcon,
  GaugeIcon,
  HardDrivesIcon,
  PencilSimpleIcon,
  PlusIcon,
  SpinnerGapIcon,
  TrashIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

type ForwardGroupViewMode = "card" | "table";
type ForwardGroupTableColumnId = "name" | "entryHost" | "tool" | "portRange" | "limits" | "status" | "actions";

const FORWARD_GROUP_TABLE_COLUMNS: readonly TableColumn<ForwardGroupTableColumnId>[] = [
  { id: "name", label: "名称", width: 180, min: 96, max: 1200 },
  { id: "entryHost", label: "入口主机", width: 240, min: 112, max: 1200 },
  { id: "tool", label: "转发工具", width: 108, min: 80, max: 1200 },
  { id: "portRange", label: "端口范围", width: 130, min: 88, max: 1200 },
  { id: "limits", label: "限速 / 倍率", width: 136, min: 88, max: 1200 },
  { id: "status", label: "状态", width: 140, min: 84, max: 1200 },
  { id: "actions", label: "操作", width: 132, min: 96, max: 1200 },
];

type ForwardGroupsContentProps = {
  mode?: "port";
  embedded?: boolean;
  viewMode?: ForwardGroupViewMode;
  onViewModeChange?: (viewMode: ForwardGroupViewMode) => void;
  hideHeaderActions?: boolean;
  createRequestKey?: number;
  editRequest?: { id: number; requestKey: number } | null;
  onEditRequestConsumed?: () => void;
  searchQuery?: string;
};

type PortForwardForm = {
  name: string;
  remark: string;
  hostIds: number[];
  forwardType: ForwardType;
  portRangeStart: string;
  portRangeEnd: string;
  rateLimitMbps: string;
  trafficMultiplier: string;
  isEnabled: boolean;
};

const VIEW_MODE_STORAGE_KEY = "justforward.portForwards.viewMode";
const PAGE_SIZE = 12;

function getStoredViewMode(): ForwardGroupViewMode {
  if (typeof window === "undefined") return "card";
  try {
    return window.localStorage.getItem(VIEW_MODE_STORAGE_KEY) === "table" ? "table" : "card";
  } catch {
    return "card";
  }
}

function storeViewMode(viewMode: ForwardGroupViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage failures.
  }
}

function defaultForm(defaultTool: ForwardType = "realm"): PortForwardForm {
  return {
    name: "",
    remark: "",
    hostIds: [],
    forwardType: defaultTool,
    portRangeStart: "",
    portRangeEnd: "",
    rateLimitMbps: "0",
    trafficMultiplier: "1",
    isEnabled: true,
  };
}

export function ForwardGroupsContent({
  embedded = false,
  viewMode: controlledViewMode,
  onViewModeChange,
  hideHeaderActions = false,
  createRequestKey,
  editRequest,
  onEditRequestConsumed,
  searchQuery = "",
}: ForwardGroupsContentProps) {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const utils = trpc.useUtils();

  const [internalViewMode, setInternalViewMode] = useState<ForwardGroupViewMode>(() => getStoredViewMode());
  const viewMode = controlledViewMode ?? internalViewMode;
  const setViewMode = (next: ForwardGroupViewMode) => {
    setInternalViewMode(next);
    storeViewMode(next);
    onViewModeChange?.(next);
  };

  const normalizedSearch = searchQuery.trim();
  const pageRequest = usePersistentPageRequest("justforward.portForwards.page");
  const prevSearchRef = useRef(normalizedSearch);
  useEffect(() => {
    if (prevSearchRef.current === normalizedSearch) return;
    prevSearchRef.current = normalizedSearch;
    pageRequest.setPage(1);
  }, [normalizedSearch, pageRequest.setPage]);

  const { data: systemSettings } = trpc.system.getSettings.useQuery();
  const protocolSettings = useMemo(
    () => normalizeForwardProtocolSettings(systemSettings?.forwardProtocols),
    [systemSettings?.forwardProtocols],
  );
  const enabledForwardTypes = useMemo(
    () => FORWARD_TYPES.filter((tool) => isForwardProtocolEnabled(protocolSettings, tool)),
    [protocolSettings],
  );
  const fallbackTool: ForwardType = enabledForwardTypes[0] ?? "realm";

  const { data: hosts = [] } = trpc.hosts.options.useQuery(undefined, { enabled: isAdmin, staleTime: 25_000 });
  const hostById = useMemo(() => {
    const map = new Map<number, any>();
    for (const h of hosts as any[]) map.set(Number(h.id), h);
    return map;
  }, [hosts]);

  const getEntryHosts = (group: any) => {
    if (!Array.isArray(group?.members)) return [];
    return group.members
      .filter((m: any) => Number(m?.hostId || 0) > 0)
      .map((m: any) => hostById.get(Number(m.hostId)) || m.host)
      .filter(Boolean);
  };

  const hasPendingPortForward = (groups: unknown): boolean => (
    Array.isArray(groups) && groups.some((group: any) => (
      group?.isEnabled !== false
      && resolvePortForwardOperationalStatus({
        isEnabled: group?.isEnabled !== false,
        entryHosts: getEntryHosts(group),
        entryRuntime: group?.entryRuntime,
      })?.state === "pending"
    ))
  );

  const [hasPendingGroup, setHasPendingGroup] = useState(false);
  const fastRefreshInterval = adaptivePollingInterval(visiblePollingInterval("fast", true));
  const slowRefreshInterval = adaptivePollingInterval(visiblePollingInterval("slow", true));
  const groupPageQuery = trpc.forwardGroups.listPage.useQuery(
    {
      groupMode: "port",
      search: searchQuery,
      page: pageRequest.page,
      pageSize: PAGE_SIZE,
    },
    {
      refetchInterval: (query) => (
        hasPendingPortForward((query.state.data as any)?.items)
          ? fastRefreshInterval(query)
          : slowRefreshInterval(query)
      ),
      refetchOnWindowFocus: true,
      staleTime: hasPendingGroup ? 2_000 : 20_000,
      placeholderData: (prev) => prev,
    }
  );

  const anyGroupPending = useMemo(
    () => hasPendingPortForward(groupPageQuery.data?.items),
    [groupPageQuery.data?.items, hostById],
  );
  useEffect(() => {
    setHasPendingGroup(anyGroupPending);
  }, [anyGroupPending]);

  const [showDialog, setShowDialog] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<PortForwardForm>(() => defaultForm(fallbackTool));
  const [deletingGroup, setDeletingGroup] = useState<any | null>(null);

  const toolPreflight = trpc.forwardGroups.toolPreflight.useQuery(
    {
      hostIds: form.hostIds,
      forwardType: form.forwardType,
    },
    {
      enabled: showDialog && isAdmin && form.hostIds.length > 0,
      staleTime: 10_000,
      retry: false,
    }
  );

  const deleteImpactQuery = trpc.forwardGroups.deleteImpact.useQuery(
    { id: Number(deletingGroup?.id || 0) },
    { enabled: isAdmin && !!deletingGroup?.id, staleTime: 0 }
  );

  const invalidateAll = () => {
    void utils.forwardGroups.listPage.invalidate();
    void utils.forwardGroups.list.invalidate();
    void utils.forwardGroups.options.invalidate();
    void utils.tunnels.sectionCounts.invalidate();
  };

  const createMutation = trpc.forwardGroups.create.useMutation({
    onSuccess: () => {
      invalidateAll();
      setShowDialog(false);
      setEditingId(null);
      setForm(defaultForm(fallbackTool));
      toast.success(translateText("端口转发已创建"));
    },
    onError: (err) => toast.error(err.message || translateText("创建失败")),
  });

  const updateMutation = trpc.forwardGroups.update.useMutation({
    onSuccess: () => {
      invalidateAll();
      setShowDialog(false);
      setEditingId(null);
      setForm(defaultForm(fallbackTool));
      toast.success(translateText("端口转发已更新"));
    },
    onError: (err) => toast.error(err.message || translateText("更新失败")),
  });

  const toggleMutation = trpc.forwardGroups.toggle.useMutation({
    onSuccess: () => {
      invalidateAll();
      toast.success(translateText("状态已更新"));
    },
    onError: (err) => toast.error(err.message || translateText("切换状态失败")),
  });

  const deleteMutation = trpc.forwardGroups.delete.useMutation({
    onSuccess: () => {
      invalidateAll();
      setDeletingGroup(null);
      toast.success(translateText("端口转发已删除"));
    },
    onError: (err) => toast.error(err.message || translateText("删除失败")),
  });

  const [optimisticOrder, setOptimisticOrder] = useState<number[] | null>(null);
  const reorderReqRef = useRef(0);
  const reorderMutation = trpc.forwardGroups.reorderGroups.useMutation({
    onError: (err) => toast.error(err.message || translateText("排序保存失败")),
  });

  const openCreate = () => {
    setEditingId(null);
    setForm(defaultForm(fallbackTool));
    setShowDialog(true);
  };

  const openEdit = (group: any) => {
    const memberHostIds: number[] = Array.isArray(group.members)
      ? Array.from(new Set<number>(
        group.members
          .map((m: any) => Number(m?.hostId || 0))
          .filter((id: number) => Number.isInteger(id) && id > 0),
      ))
      : [];
    const rawTool = String(group.forwardType || fallbackTool).toLowerCase() as ForwardType;
    const tool = (FORWARD_TYPES as readonly string[]).includes(rawTool) ? rawTool : fallbackTool;
    setEditingId(Number(group.id));
    setForm({
      name: group.name || "",
      remark: group.remark || "",
      hostIds: memberHostIds,
      forwardType: tool,
      portRangeStart: group.portRangeStart != null ? String(group.portRangeStart) : "",
      portRangeEnd: group.portRangeEnd != null ? String(group.portRangeEnd) : "",
      rateLimitMbps: String(Number(group.rateLimitMbps || 0)),
      trafficMultiplier: String(trafficMultiplierToInputValue(group.trafficMultiplier)).replace(/\.?0+$/, "") || "1",
      isEnabled: group.isEnabled !== false,
    });
    setShowDialog(true);
  };

  const lastCreateReqRef = useRef<number | undefined>(createRequestKey);
  useEffect(() => {
    if (!isAdmin) return;
    if (createRequestKey && createRequestKey !== lastCreateReqRef.current) {
      lastCreateReqRef.current = createRequestKey;
      openCreate();
    }
  }, [createRequestKey, isAdmin]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = useMemo<any[]>(() => {
    const raw = (groupPageQuery.data?.items || []) as any[];
    if (!optimisticOrder) return raw;
    const rank = new Map(optimisticOrder.map((id, idx) => [id, idx]));
    if (raw.length !== rank.size || raw.some((g) => !rank.has(Number(g.id)))) return raw;
    return [...raw].sort((a, b) => Number(rank.get(Number(a.id))) - Number(rank.get(Number(b.id))));
  }, [groupPageQuery.data?.items, optimisticOrder]);

  useEffect(() => {
    if (!isAdmin || !editRequest?.id) return;
    const target = items.find((g) => Number(g.id) === editRequest.id);
    if (target) {
      openEdit(target);
      onEditRequestConsumed?.();
    }
  }, [editRequest, items, isAdmin]); // eslint-disable-line react-hooks/exhaustive-deps

  const totalItems = Number(groupPageQuery.data?.totalItems || 0);
  const pagination = useServerPagination(items, totalItems, pageRequest, {
    pageSize: PAGE_SIZE,
    isReady: !groupPageQuery.isLoading,
  });

  const sortingEnabled = isAdmin && !normalizedSearch && items.length > 1;
  const groupTableRef = useRef<HTMLTableElement | null>(null);
  const groupLayout = useLocalTableLayout("justforward.forwardGroups.tableLayout", FORWARD_GROUP_TABLE_COLUMNS);
  const visibleGroupColumns = useMemo(
    () => (isAdmin ? groupLayout.columns : groupLayout.columns.filter((col) => col.id !== "actions")),
    [isAdmin, groupLayout.columns],
  );
  const effectiveGroupColumns = useAutoFitTableColumns({
    tableRef: groupTableRef,
    columns: visibleGroupColumns,
    userWidths: groupLayout.widths,
    deps: [viewMode, items, sortingEnabled, isAdmin, hosts],
  });
  const sortable = useSortableReorder({
    items,
    getId: (group: any) => Number(group.id),
    disabled: !sortingEnabled || groupPageQuery.isPlaceholderData || reorderMutation.isPending,
    onReorder: (nextItems) => {
      const ids = nextItems.map((g: any) => Number(g.id)).filter((id) => Number.isInteger(id) && id > 0);
      const startIndex = (pagination.currentPage - 1) * pagination.pageSize;
      const reqId = ++reorderReqRef.current;
      setOptimisticOrder(ids);
      reorderMutation.mutate(
        { groupMode: "port", ids, startIndex },
        {
          onError: () => {
            if (reorderReqRef.current === reqId) setOptimisticOrder(null);
          },
          onSettled: async () => {
            await utils.forwardGroups.listPage.invalidate();
            if (reorderReqRef.current === reqId) setOptimisticOrder(null);
          },
        }
      );
    },
  });

  const handleSubmit = () => {
    const name = form.name.trim();
    const hostIds = Array.from(new Set(form.hostIds.filter((id) => Number.isInteger(id) && id > 0)));
    if (!name) {
      toast.error(translateText("请填写端口转发名称"));
      return;
    }
    if (hostIds.length === 0) {
      toast.error(translateText("请至少选择 1 台入口主机"));
      return;
    }
    const portRange = validatePortRangeInputs(form.portRangeStart, form.portRangeEnd);
    if (!portRange.ok) {
      toast.error(portRange.error);
      return;
    }
    const { start: portRangeStart, end: portRangeEnd } = portRange;
    const rateLimitMbps = Math.max(0, Math.floor(Number(form.rateLimitMbps || 0)));
    if (!Number.isFinite(rateLimitMbps) || rateLimitMbps > 1_000_000) {
      toast.error(translateText("限速必须在 0-1000000 Mbps 之间"));
      return;
    }
    const multInput = Number(form.trafficMultiplier);
    if (!Number.isFinite(multInput) || multInput < 0.01 || multInput > 50) {
      toast.error(translateText("流量倍率必须在 0.01 到 50 之间"));
      return;
    }
    const trafficMultiplier = trafficMultiplierFromInput(multInput);

    const payload = {
      name,
      remark: form.remark.trim() || null,
      groupMode: "port" as const,
      groupType: "host" as const,
      entryGroupId: null,
      protocol: "both" as const,
      forwardType: form.forwardType,
      portRangeStart,
      portRangeEnd,
      rateLimitMbps,
      trafficMultiplier,
      proxyProtocolReceive: false,
      proxyProtocolSend: false,
      proxyProtocolVersion: 2 as const,
      isEnabled: form.isEnabled,
      members: hostIds.map((hostId, index) => ({
        memberType: "host" as const,
        hostId,
        priority: index,
        isEnabled: true,
      })),
    };

    if (editingId) {
      updateMutation.mutate({ id: editingId, ...payload });
    } else {
      createMutation.mutate(payload);
    }
  };

  const isSaving = createMutation.isPending || updateMutation.isPending;

  const renderActions = (group: any, options: { includeSwitch?: boolean; centered?: boolean } = {}) => {
    if (!isAdmin) return null;
    const includeSwitch = options.includeSwitch !== false;
    return (
      <div className={cn("flex shrink-0 items-center gap-1", options.centered ? "justify-center" : "justify-end")}>
        {includeSwitch && (
          <Switch
            checked={group.isEnabled !== false}
            disabled={toggleMutation.isPending}
            onCheckedChange={(checked) => toggleMutation.mutate({ id: Number(group.id), isEnabled: checked })}
            aria-label={group.isEnabled !== false ? translateText("停用") : translateText("启用")}
          />
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          title={translateText("编辑")}
          aria-label={translateText("编辑")}
          onClick={() => openEdit(group)}
        >
          <PencilSimpleIcon className="h-3.5 w-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-kumo-subtle hover:bg-kumo-danger-tint hover:text-kumo-danger"
          title={translateText("删除")}
          aria-label={translateText("删除")}
          onClick={() => setDeletingGroup(group)}
        >
          <TrashIcon className="h-3.5 w-3.5" />
        </Button>
      </div>
    );
  };

  const preflightWarnings = (toolPreflight.data as any)?.warnings as string[] | undefined;

  return (
    <div className="space-y-4">
      {!embedded && !hideHeaderActions && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold sm:text-2xl">{translateText("端口转发")}</h1>
            <p className="mt-1 text-xs text-muted-foreground">
              {isAdmin
                ? translateText("配置单机直连端口转发节点与转发工具")
                : translateText("查看管理员为您分配的可用端口转发")}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <HostViewSelect value={viewMode} onChange={setViewMode} />
            <Button variant="outline" size="sm" onClick={() => void groupPageQuery.refetch()}>
              <ArrowsClockwiseIcon className="h-3.5 w-3.5" />
              {translateText("刷新")}
            </Button>
            {isAdmin && (
              <Button size="sm" onClick={openCreate}>
                <PlusIcon className="h-4 w-4" />
                {translateText("新建端口转发")}
              </Button>
            )}
          </div>
        </div>
      )}

      {groupPageQuery.isLoading && items.length === 0 ? (
        <DataSectionLoading label={translateText("正在加载端口转发配置...")} />
      ) : groupPageQuery.isError ? (
        <Card role="alert" className="border-destructive/40 bg-destructive/5">
          <CardContent className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <p className="text-sm font-medium text-destructive">{groupPageQuery.error?.message || translateText("加载失败")}</p>
            <Button variant="outline" size="sm" onClick={() => void groupPageQuery.refetch()}>{translateText("重试")}</Button>
          </CardContent>
        </Card>
      ) : items.length === 0 ? (
        <Card className="border-dashed border-kumo-line bg-kumo-recessed/60">
          <CardContent className="flex flex-col items-center justify-center gap-3 py-14 text-center">
            <ArrowsLeftRightIcon className="h-10 w-10 text-muted-foreground/50" />
            <div className="space-y-1">
              <p className="text-sm font-medium">{normalizedSearch ? translateText("没有匹配的端口转发") : translateText("暂无端口转发")}</p>
              <p className="text-xs text-muted-foreground">
                {normalizedSearch
                  ? translateText("请尝试更换搜索关键字")
                  : isAdmin
                    ? translateText("创建端口转发后，可在转发规则中将其作为单机直连入口使用")
                    : translateText("管理员暂未为您分配可用的端口转发")}
              </p>
            </div>
            {isAdmin && !normalizedSearch && (
              <Button size="sm" className="mt-1 gap-1.5" onClick={openCreate}>
                <PlusIcon className="h-4 w-4" />
                {translateText("新建端口转发")}
              </Button>
            )}
          </CardContent>
        </Card>
      ) : viewMode === "table" ? (
          <Table floatingScrollbar ref={groupTableRef} className="table-fixed" style={{
            ...Object.fromEntries(effectiveGroupColumns.map((col) => [`--list-col-${col.id}`, `${col.width}px`])),
            width: `max(100%, calc(${[...(sortingEnabled ? ["32px"] : []), ...effectiveGroupColumns.map((col) => `var(--list-col-${col.id})`)].join(" + ")}))`,
          } as CSSProperties}>
            <colgroup>
              {sortingEnabled && <col className="w-8" />}
              {effectiveGroupColumns.map((col) => (
                <col
                  key={col.id}
                  data-autofit-col={col.id}
                  style={{ width: col.id === effectiveGroupColumns.at(-1)?.id ? undefined : `var(--list-col-${col.id})` }}
                />
              ))}
            </colgroup>
            <TableHeader>
              <TableRow>
                {sortingEnabled && <TableHead className="w-8 px-1" />}
                {effectiveGroupColumns.map((col) => (
                  <TableHead
                    key={col.id}
                    data-col-id={col.id}
                    className="relative overflow-hidden whitespace-nowrap select-none"
                  >
                    <span className="block truncate" title={translateText(col.label)}>{translateText(col.label)}</span>
                    <ColumnResizeHandle
                      column={col}
                      onResize={(width) => groupLayout.setColumnWidth(col.id, width)}
                      onReset={() => groupLayout.resetColumnWidth(col.id)}
                    />
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <SortableReorderContext sortable={sortable} strategy="vertical">
              <TableBody>
                {items.map((group) => {
                  const entryHostsList = getEntryHosts(group);
                  const primaryHost = entryHostsList[0] || null;
                  const tool = String(group.forwardType || "realm");
                  const portRangeText = formatEffectivePortRange(group, entryHostsList);
                  const limitsText = `${Number(group.rateLimitMbps || 0) > 0 ? `${group.rateLimitMbps} Mbps` : translateText("不限速")} · ${formatTrafficMultiplier(group.trafficMultiplier)}`;
                  const entryHostLabel = primaryHost?.name || translateText("未绑定主机");
                  const entryHostTitle = primaryHost && entryHostsList.length === 1
                    ? `${entryHostLabel} (${hostPrimaryIp(primaryHost)})`
                    : entryHostsList.length > 1
                      ? `${entryHostLabel} +${entryHostsList.length - 1}`
                      : entryHostLabel;
                  return (
                    <SortableItem key={group.id} id={Number(group.id)} itemKind="row" disabled={!sortingEnabled}>
                      {({ itemProps, handleProps, isDragging }) => (
                        <TableRow {...itemProps} className={cn("group/sortable", isDragging && "opacity-60")}>
                          {sortingEnabled && (
                            <TableCell className="w-8 px-1">
                              <SortableDragHandle dragHandleProps={handleProps} />
                            </TableCell>
                          )}
                          <TableCell className="overflow-hidden font-medium">
                            <div className="min-w-0">
                              <div className="truncate whitespace-nowrap" title={group.name}>{group.name}</div>
                              {group.remark && <p className="truncate whitespace-nowrap text-xs text-muted-foreground" title={group.remark}>{group.remark}</p>}
                            </div>
                          </TableCell>
                          <TableCell className="overflow-hidden">
                            <div className="flex min-w-0 items-center justify-center gap-1.5 whitespace-nowrap text-xs" title={entryHostTitle}>
                              <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", entryHostsList.some((h: any) => h?.isOnline) ? "bg-emerald-500" : "bg-destructive")} />
                              <span className="min-w-0 truncate font-medium">{entryHostLabel}</span>
                              {primaryHost && entryHostsList.length === 1 && (
                                <span className="shrink-0 font-mono text-muted-foreground">({hostPrimaryIp(primaryHost)})</span>
                              )}
                              {entryHostsList.length > 1 && (
                                <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px] font-normal">
                                  +{entryHostsList.length - 1}
                                </Badge>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="overflow-hidden text-center whitespace-nowrap">
                            <Badge variant="outline" className="font-mono text-xs">{tool}</Badge>
                          </TableCell>
                          <TableCell className="overflow-hidden font-mono text-xs text-muted-foreground tabular-nums">
                            <span className="block min-w-0 truncate whitespace-nowrap" title={portRangeText}>{portRangeText}</span>
                          </TableCell>
                          <TableCell className="overflow-hidden text-xs text-muted-foreground tabular-nums">
                            <span className="block min-w-0 truncate whitespace-nowrap" title={limitsText}>{limitsText}</span>
                          </TableCell>
                          <TableCell className="overflow-hidden">
                            {(() => {
                              const opStatus = resolvePortForwardOperationalStatus({
                                isEnabled: group.isEnabled !== false,
                                entryHosts: entryHostsList,
                                entryRuntime: group.entryRuntime,
                              });
                              return (
                                <div className="flex min-w-0 items-center justify-center gap-1.5 overflow-hidden whitespace-nowrap" title={opStatus.title}>
                                  {group.isEnabled !== false && (
                                    <Badge variant="outline" className="shrink-0 border-emerald-500/35 text-emerald-600 dark:text-emerald-400">
                                      {translateText("已启用")}
                                    </Badge>
                                  )}
                                  <Badge variant="outline" className={cn("shrink-0", operationalBadgeClass(opStatus.tone))}>
                                    {opStatus.label}
                                  </Badge>
                                </div>
                              );
                            })()}
                          </TableCell>
                          {isAdmin && <TableCell className="overflow-hidden whitespace-nowrap">{renderActions(group, { centered: true })}</TableCell>}
                        </TableRow>
                      )}
                    </SortableItem>
                  );
                })}
              </TableBody>
            </SortableReorderContext>
          </Table>
      ) : (
        <SortableReorderContext sortable={sortable}>
          <AutoAnimateContainer className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {items.map((group) => {
              const entryHostsList = getEntryHosts(group);
              const tool = String(group.forwardType || "realm");
              const portRangeText = formatEffectivePortRange(group, entryHostsList);
              const members = entryHostsList.map((host: any) => ({
                id: host.id,
                label: `${host.name} (${hostPrimaryIp(host)})`,
                active: !!host.isOnline,
                icon: <HardDrivesIcon className="h-3 w-3 shrink-0" />,
              }));
              const opStatus = resolvePortForwardOperationalStatus({
                isEnabled: group.isEnabled !== false,
                entryHosts: entryHostsList,
                entryRuntime: group.entryRuntime,
              });
              return (
                <SortableItem key={group.id} id={Number(group.id)} disabled={!sortingEnabled}>
                  {({ itemProps, handleProps, isDragging }) => (
                    <div {...itemProps}>
                      <Card interactive className={cn("group/sortable h-full border-kumo-hairline bg-kumo-base transition-colors hover:border-kumo-line", isDragging && "opacity-60 ring-2 ring-primary/40")}>
                        <CardHeader className="pb-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="pearl-icon-badge h-7 w-7 text-primary">
                                <ArrowsLeftRightIcon className="h-3.5 w-3.5" />
                              </span>
                              {sortingEnabled && <SortableDragHandle dragHandleProps={handleProps} />}
                              <div className="min-w-0">
                                <CardTitle className="truncate text-sm font-semibold" title={group.name}>{group.name}</CardTitle>
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground" title={opStatus.title}>
                                  {group.isEnabled !== false && (
                                    <span className="text-emerald-600 dark:text-emerald-400">
                                      {translateText("已启用")}
                                    </span>
                                  )}
                                  <Badge variant="outline" className={cn("h-4 rounded px-1.5 text-[10px] font-medium", operationalBadgeClass(opStatus.tone))}>
                                    {opStatus.label}
                                  </Badge>
                                </div>
                                {group.remark && <p className="mt-0.5 truncate text-xs text-muted-foreground">{group.remark}</p>}
                              </div>
                            </div>
                            {isAdmin && (
                              <Switch
                                checked={group.isEnabled !== false}
                                disabled={toggleMutation.isPending}
                                onCheckedChange={(checked) => toggleMutation.mutate({ id: Number(group.id), isEnabled: checked })}
                                aria-label={group.isEnabled !== false ? translateText("停用") : translateText("启用")}
                                className="mt-0.5 shrink-0"
                              />
                            )}
                          </div>
                        </CardHeader>
                        <CardContent className="space-y-3 text-xs">
                          <ForwardGroupMembers title={translateText("入口主机")} members={members}>
                            <p className="text-[11px] text-muted-foreground">{translateText("出口：同入口主机 / 规则直连目标")}</p>
                            {group.entryRuntime && <PortEntryRuntimeSummary summary={group.entryRuntime} resourceName={group.name} />}
                          </ForwardGroupMembers>

                          <div className="flex items-center justify-between text-xs">
                            <span className="text-muted-foreground">{translateText("端口范围")}</span>
                            <span className="font-mono tabular-nums text-foreground">{portRangeText}</span>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline" className="font-mono text-[11px]">{tool}</Badge>
                            <Badge variant="secondary" className="h-5 rounded px-1.5 font-normal">
                              <GaugeIcon className="h-3 w-3" />
                              {Number(group.rateLimitMbps || 0) > 0 ? `${group.rateLimitMbps} Mbps` : translateText("不限速")}
                            </Badge>
                            <Badge variant="secondary" className="h-5 rounded px-1.5 font-normal">
                              {translateText("倍率 ")}{formatTrafficMultiplier(group.trafficMultiplier)}
                            </Badge>
                          </div>

                          {isAdmin && (
                            <div className="flex items-center justify-end border-t border-kumo-hairline pt-2">
                              {renderActions(group, { includeSwitch: false })}
                            </div>
                          )}
                        </CardContent>
                      </Card>
                    </div>
                  )}
                </SortableItem>
              );
            })}
          </AutoAnimateContainer>
        </SortableReorderContext>
      )}

      <PersistentPagination pagination={pagination} itemName={translateText("项")} />

      {/* Create / Edit Port Forward Dialog */}
      {isAdmin && (
      <Dialog open={showDialog} onOpenChange={(open) => { setShowDialog(open); if (!open) setEditingId(null); }}>
        <DialogContent className="max-h-[88svh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{editingId ? translateText("编辑端口转发") : translateText("新建端口转发")}</DialogTitle>
            <DialogDescription>
              {translateText("支持选择一台或多台入口主机直连目标地址的端口转发，创建后可在转发规则中使用。")}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-1">
            <div className="space-y-2">
              <Label>{translateText("名称")}</Label>
              <Input
                placeholder={translateText("例如: 香港 BGP 直连转发")}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label>{translateText("入口主机（可多选）")}</Label>
              <HostMultiSelect
                hosts={hosts as any[]}
                value={form.hostIds}
                onChange={(nextIds) => setForm({ ...form, hostIds: nextIds })}
                placeholder={translateText("请选择至少 1 台入口主机")}
              />
            </div>

            <div className="space-y-2">
              <Label>{translateText("转发工具")}</Label>
              <Select
                value={form.forwardType}
                onValueChange={(value) => setForm({ ...form, forwardType: value as ForwardType })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FORWARD_TYPES.map((tool) => {
                    const disabled = !isForwardProtocolEnabled(protocolSettings, tool);
                    return (
                      <SelectItem key={tool} value={tool} disabled={disabled}>
                        {FORWARD_TYPE_LABELS[tool]}{disabled ? ` (${translateText("系统已禁用")})` : ""}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              {preflightWarnings && preflightWarnings.length > 0 && (
                <div role="alert" data-testid="port-forward-tool-preflight" className="flex items-start gap-2 rounded-md border border-kumo-line bg-kumo-recessed p-3 text-xs text-kumo-default">
                  <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div className="space-y-0.5 font-medium">
                    {preflightWarnings.map((w, idx) => <p key={idx}>{w}</p>)}
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex min-h-5 items-center justify-between gap-2">
                <Label>{translateText("端口限制")}</Label>
                <span className="text-xs text-muted-foreground">{translateText("留空不限")}</span>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{translateText("起始端口")}</Label>
                  <Input
                    type="number"
                    min={1}
                    max={65535}
                    step={1}
                    placeholder={translateText("不限制（跟随入口主机）")}
                    value={form.portRangeStart}
                    onChange={(e) => setForm({ ...form, portRangeStart: e.target.value })}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{translateText("结束端口")}</Label>
                  <Input
                    type="number"
                    min={1}
                    max={65535}
                    step={1}
                    placeholder={translateText("不限制（跟随入口主机）")}
                    value={form.portRangeEnd}
                    onChange={(e) => setForm({ ...form, portRangeEnd: e.target.value })}
                  />
                </div>
              </div>
              {form.portRangeStart.trim() && form.portRangeEnd.trim() && Number(form.portRangeStart) > Number(form.portRangeEnd) && (
                <p className="text-xs text-destructive">{translateText("起始端口不能大于结束端口")}</p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label>{translateText("限速 (Mbps)")}</Label>
                <Input
                  type="number"
                  min={0}
                  max={1000000}
                  value={form.rateLimitMbps}
                  onChange={(e) => setForm({ ...form, rateLimitMbps: e.target.value })}
                  placeholder="0"
                />
                <p className="text-[11px] text-muted-foreground">{translateText("0 表示不限速")}</p>
              </div>
              <div className="space-y-2">
                <Label>{translateText("流量倍率")}</Label>
                <Input
                  type="number"
                  step="0.01"
                  min={0.01}
                  max={50}
                  value={form.trafficMultiplier}
                  onChange={(e) => setForm({ ...form, trafficMultiplier: e.target.value })}
                  placeholder="1"
                />
                <p className="text-[11px] text-muted-foreground">{translateText("1 = 1x 原速统计")}</p>
              </div>
            </div>

            <div className="space-y-2">
              <Label>{translateText("备注")} <span className="text-xs text-muted-foreground">{translateText("可选")}</span></Label>
              <Input
                placeholder={translateText("可选说明")}
                value={form.remark}
                onChange={(e) => setForm({ ...form, remark: e.target.value })}
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setShowDialog(false)} disabled={isSaving}>
              {translateText("取消")}
            </Button>
            <Button onClick={handleSubmit} disabled={isSaving}>
              {isSaving && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}
              {editingId ? translateText("保存") : translateText("创建")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}

      {/* Delete Port Forward Dialog */}
      {isAdmin && (
      <Dialog open={!!deletingGroup} onOpenChange={(open) => { if (!open && !deleteMutation.isPending) setDeletingGroup(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{translateText("删除端口转发")}{deletingGroup ? ` · ${deletingGroup.name}` : ""}</DialogTitle>
            <DialogDescription>
              {translateText("删除前将检查是否有关联转发规则。")}
            </DialogDescription>
          </DialogHeader>
          {deleteImpactQuery.isLoading ? (
            <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
              <SpinnerGapIcon className="h-4 w-4 animate-spin" />
              <span>{translateText("正在检查关联规则...")}</span>
            </div>
          ) : deleteImpactQuery.isError ? (
            <div role="alert" className="space-y-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
              <p className="break-words">
                {translateErrorNotificationText(deleteImpactQuery.error?.message || "获取端口转发关联规则失败，请重试")}
              </p>
              <Button type="button" size="sm" variant="outline" disabled={deleteImpactQuery.isFetching} onClick={() => void deleteImpactQuery.refetch()}>
                {translateText("重新检查")}
              </Button>
            </div>
          ) : (
            <div className="space-y-2 text-sm">
              {Number(deleteImpactQuery.data?.forwardRuleCount || 0) > 0 ? (
                <div role="alert" className="flex items-start gap-2 rounded-md border border-kumo-line bg-kumo-recessed p-3 text-kumo-default">
                  <WarningIcon className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <p className="font-medium">
                    {translateText("当前端口转发关联了 {0} 条转发规则，确认删除将一并移除这些关联规则。", [deleteImpactQuery.data?.forwardRuleCount])}
                  </p>
                </div>
              ) : (
                <p>{translateText("确定要删除该端口转发配置吗？此操作不可撤销。")}</p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeletingGroup(null)} disabled={deleteMutation.isPending}>
              {translateText("取消")}
            </Button>
            <Button
              variant="destructive"
              disabled={deleteMutation.isPending || deleteImpactQuery.isFetching || deleteImpactQuery.isError || !deleteImpactQuery.data}
              onClick={() => deletingGroup && deleteMutation.mutate({
                id: Number(deletingGroup.id),
                confirmRules: Number(deleteImpactQuery.data?.forwardRuleCount || 0) > 0,
              })}
            >
              {deleteMutation.isPending && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}
              {translateText("确认删除")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}
    </div>
  );
}
