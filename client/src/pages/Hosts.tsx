import { Empty } from "@cloudflare/kumo/components/empty";
import { t as translateText } from "@/i18n";
import { useAuth } from "@/_core/hooks/useAuth";
import AnimatedStatValue from "@/components/AnimatedStatValue";
import AutoAnimateContainer from "@/components/AutoAnimateContainer";
import ColumnResizeHandle from "@/components/ColumnResizeHandle";
import DashboardLayout from "@/components/DashboardLayout";
import DataSectionLoading from "@/components/DataSectionLoading";
import HostAddressSelectors from "@/components/hosts/HostAddressSelectors";
import HostAgentInfoDialog from "@/components/hosts/HostAgentInfoDialog";
import HostCard, { HostActionButtons } from "@/components/hosts/HostCard";
import HostDeleteDialog from "@/components/hosts/HostDeleteDialog";
import HostInstallCommandDialog from "@/components/hosts/HostInstallCommandDialog";
import HostViewSelect, { type HostViewMode } from "@/components/hosts/HostViewSelect";
import { compareVersions, formatBytes, formatUptime, hostPrimaryAddressText, isAgentUpgradeTimedOut, isAgentVersionBehind, metricUsageIndicatorClass } from "@/components/hosts/hostDisplay";
import ListSettings from "@/components/ListSettings";
import { MetricReadout } from "@/components/MetricReadout";
import { MobileFilterToggle, mobileFilterPanelClass } from "@/components/MobileFilterToggle";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import { SortableDragHandle, SortableItem, SortableReorderContext, useSortableReorder } from "@/components/SortableDragHandle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAutoFitTableColumns } from "@/hooks/useAutoFitTableColumns";
import { useHostTableLayout } from "@/hooks/useHostTableLayout";
import { usePageVisible } from "@/hooks/usePageVisible";
import { toast } from "@/lib/localizedToast";
import { visiblePollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { normalizeHostCountryOverride } from "@shared/hostCountry";
import { hostNetworkSpeed, stampHostNetworkMetrics } from "@shared/hostNetworkSpeed";
import type { HostTableColumnId } from "@shared/hostTableLayout";
import { formatVersionLabel } from "@shared/versions";
import {
  PulseIcon, WarningIcon, ArrowDownIcon, ArrowsLeftRightIcon, ArrowUpIcon, CheckCircleIcon, CpuIcon, DownloadSimpleIcon,
  SpinnerGapIcon, MemoryIcon, PlusIcon, ArrowsClockwiseIcon, MagnifyingGlassIcon, HardDrivesIcon, XCircleIcon, type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

type HostPageSize = 12 | 24 | 36 | 48;
type HostStatusFilter = "all" | "online" | "offline";

const HOST_VIEW_MODE_STORAGE_KEY = "justforward.hosts.viewMode";
const HOST_PAGE_SIZE_STORAGE_KEY = "justforward.hosts.pageSize";
const HOST_PAGE_SIZE_OPTIONS: HostPageSize[] = [12, 24, 36, 48];

function getStoredHostViewMode(): HostViewMode {
  if (typeof window === "undefined") return "card";
  try { return window.localStorage.getItem(HOST_VIEW_MODE_STORAGE_KEY) === "table" ? "table" : "card"; } catch { return "card"; }
}
function storeHostViewMode(viewMode: HostViewMode) {
  if (typeof window === "undefined") return;
  try { window.localStorage.setItem(HOST_VIEW_MODE_STORAGE_KEY, viewMode); } catch {}
}
function getStoredHostPageSize(fallback: HostPageSize = 12): HostPageSize {
  if (typeof window === "undefined") return fallback;
  try {
    const value = Number(window.localStorage.getItem(HOST_PAGE_SIZE_STORAGE_KEY)) as HostPageSize;
    return HOST_PAGE_SIZE_OPTIONS.includes(value) ? value : fallback;
  } catch { return fallback; }
}
function storeHostPageSize(pageSize: HostPageSize) {
  if (typeof window === "undefined") return;
  try { window.localStorage.setItem(HOST_PAGE_SIZE_STORAGE_KEY, String(pageSize)); } catch {}
}

function parseCustomPortsInput(value: string) {
  const text = String(value || "").trim();
  if (!text) return { ports: [] as number[], invalid: [] as string[], normalized: "" };
  const invalid: string[] = [], ports: number[] = [];
  for (const token of text.split(",").map((i) => i.trim())) {
    const port = Number(token);
    if (!token || !/^\d+$/.test(token) || !Number.isInteger(port) || port < 1 || port > 65535) invalid.push(token || translateText("空值"));
    else ports.push(port);
  }
  const normalizedPorts = Array.from(new Set(ports)).sort((a, b) => a - b);
  return { ports: normalizedPorts, invalid, normalized: normalizedPorts.join(",") };
}

function hostMatchesTextFilter(host: any, query: string) {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const haystack = [host?.id, host?.name, host?.ip, host?.ipv4, host?.ipv6, host?.entryIp, host?.tunnelEntryIp, host?.osInfo, host?.cpuInfo, host?.agentVersion]
    .map((v) => String(v || "").toLowerCase()).join(" ");
  return tokens.every((t) => haystack.includes(t));
}

const formatOptionalBytesPerSecond = (value: number | null) => value === null ? "--/s" : `${formatBytes(value).replace(" ", "\u00a0")}/s`;
function formatMetricSizeDetail(used: unknown, total: unknown) {
  if (used == null || total == null) return undefined;
  const u = Number(used), t = Number(total);
  return Number.isFinite(u) && Number.isFinite(t) && t > 0 ? `${formatBytes(u)} / ${formatBytes(t)}` : undefined;
}

type HostFormData = {
  name: string; ip: string; entryIp: string; tunnelEntryIp: string; networkInterface: string;
  preferredIpv4: string; preferredIpv6: string; countryOverrideEnabled: boolean; countryOverrideCode: string;
  portRangeStart: number | null; portRangeEnd: number | null; portAllowlist: string;
  blockHttp: boolean; blockSocks: boolean; blockTls: boolean;
};
const defaultFormData: HostFormData = {
  name: "", ip: "", entryIp: "", tunnelEntryIp: "", networkInterface: "", preferredIpv4: "", preferredIpv6: "",
  countryOverrideEnabled: false, countryOverrideCode: "", portRangeStart: null, portRangeEnd: null, portAllowlist: "",
  blockHttp: false, blockSocks: false, blockTls: false,
};

export function HostTableNameCell({ host }: { host: any }) {
  const isOnline = !!host?.isOnline, hostName = String(host?.name || "").trim() || "-";
  return (
    <div className="flex w-full min-w-0 items-center justify-start gap-2.5 text-left">
      <span className={cn("pearl-icon-badge h-7 w-7 shrink-0 rounded-lg", isOnline ? "text-primary" : "text-kumo-subtle opacity-60")}>
        <HardDrivesIcon className="h-3.5 w-3.5" />
      </span>
      <span className="min-w-0 flex-1 truncate text-left text-sm font-semibold leading-5 text-kumo-strong" title={hostName}>{hostName}</span>
    </div>
  );
}

function HostListStatusBadge({ host }: { host: any }) {
  const isOnline = !!host.isOnline;
  return (
    <span className={cn("mx-auto inline-flex items-center justify-center gap-1.5 whitespace-nowrap text-xs font-medium", isOnline ? "text-emerald-500" : "text-destructive")}>
      <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", isOnline ? "bg-emerald-500" : "bg-destructive")} />
      {isOnline ? translateText("在线") : translateText("离线")}
    </span>
  );
}

function HostListResourceRow({ icon: Icon, label, value, detail, isOnline }: { icon: PhosphorIcon; label: string; value: unknown; detail?: string; isOnline: boolean }) {
  const percent = value == null ? null : Math.min(100, Math.max(0, Number(value) || 0));
  return (
    <div className="mx-auto w-full max-w-[8.25rem] min-w-0 space-y-1 text-left" title={detail ? `${label}: ${detail}` : undefined}>
      <div className="flex items-center justify-between gap-1 text-[11px] tabular-nums">
        <span className="inline-flex items-center gap-1 text-muted-foreground"><Icon className="h-3 w-3 shrink-0" /></span>
        <span className="font-medium">{percent === null ? "--" : `${percent}%`}</span>
      </div>
      <Progress value={percent ?? 0} aria-label={label} className="h-2" indicatorClassName={metricUsageIndicatorClass(isOnline)} />
    </div>
  );
}

export function HostListFlowPair({ inValue, outValue, inTitle, outTitle }: { inValue: string; outValue: string; inTitle?: string; outTitle?: string }) {
  return (
    <div className="mx-auto flex w-[7.25rem] max-w-full flex-col gap-1 text-xs tabular-nums">
      {([
        { key: "in", Icon: ArrowDownIcon, color: "text-chart-1", value: inValue, title: inTitle },
        { key: "out", Icon: ArrowUpIcon, color: "text-chart-2", value: outValue, title: outTitle },
      ]).map(({ key, Icon, color, value, title }) => (
        <div key={key} className="flex min-w-0 items-center justify-between gap-1.5" title={title}>
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground"><Icon className={`h-3 w-3 shrink-0 ${color}`} weight="bold" aria-hidden="true" /></span>
          <span className="min-w-0 truncate text-right font-medium tabular-nums" title={title}>{value}</span>
        </div>
      ))}
    </div>
  );
}

export function HostTrafficSummaryCard({ title, inValue, outValue, icon: Icon, loading, cacheKey, animated = true }: {
  title: string; inValue: string; outValue: string; icon: PhosphorIcon; loading?: boolean; cacheKey: string; animated?: boolean;
}) {
  const valueClass = "mt-1.5 block truncate text-lg font-semibold leading-tight tracking-tight tabular-nums sm:text-xl";
  return (
    <Card hoverable disableEnterAnimation className="h-full border-kumo-hairline">
      <CardContent className="h-full p-4">
        <div className="pearl-metric-heading">
          <p className="pearl-metric-label">{title}</p>
          <span aria-hidden="true" className="pearl-metric-icon"><Icon className="h-4 w-4" /></span>
        </div>
        <div className="mt-2.5 grid grid-cols-2 gap-3 divide-x divide-kumo-hairline">
          {([
            { key: "in", label: translateText("入向"), value: inValue, Icon: ArrowDownIcon, badge: "bg-chart-1/12 text-chart-1", col: "" },
            { key: "out", label: translateText("出向"), value: outValue, Icon: ArrowUpIcon, badge: "bg-chart-2/12 text-chart-2", col: "pl-3" },
          ]).map(({ key, label, value, Icon: DirIcon, badge, col }) => (
            <div key={key} className={cn("min-w-0", col)}>
              <div className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <span className={cn("inline-flex h-4 w-4 shrink-0 items-center justify-center rounded", badge)}><DirIcon aria-hidden="true" className="h-3 w-3" weight="bold" /></span>
                <span>{label}</span>
              </div>
              {animated ? <AnimatedStatValue as="p" value={value} loading={loading} cacheKey={`${cacheKey}.${key}`} fallbackValue="0 B" className={valueClass} title={value} /> : <p className={valueClass} title={value}>{value}</p>}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function HostsContent() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const tableLayout = useHostTableLayout(user);
  useEffect(() => {
    if (typeof window === "undefined" || !user?.id || !user?.hostTableLayout) return;
    const key = `justforward.hosts.versionColumnDefaultMigrated.v1:${user.id}`;
    try { if (window.localStorage.getItem(key) === "1") return; window.localStorage.setItem(key, "1"); } catch { return; }
    if (tableLayout.layout.hidden.includes("version") && tableLayout.layout.hidden.includes("uptime")) {
      tableLayout.setLayout({ ...tableLayout.layout, hidden: tableLayout.layout.hidden.filter((id) => id !== "version") });
    }
  }, [tableLayout.layout, tableLayout.setLayout, user?.hostTableLayout, user?.id]);
  const hostTableRef = useRef<HTMLTableElement | null>(null);
  const utils = trpc.useUtils();
  const pageVisible = usePageVisible();

  const [viewMode, setViewMode] = useState<HostViewMode>(() => getStoredHostViewMode());
  const [statusFilter, setStatusFilter] = useState<HostStatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [hostPageSize, setHostPageSize] = useState<HostPageSize>(() => getStoredHostPageSize());
  const hostPageRequest = usePersistentPageRequest("justforward.hosts.page");

  const [showDialog, setShowDialog] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<HostFormData>(defaultFormData);
  const [deletingHostId, setDeletingHostId] = useState<number | null>(null);
  const [upgradeHost, setUpgradeHost] = useState<any>(null);
  const [bulkUpgradeDialogOpen, setBulkUpgradeDialogOpen] = useState(false);
  const [checkingAgentUpdate, setCheckingAgentUpdate] = useState(false);
  const lastAgentUpdateCheck = useRef(0);
  const upgradingHosts = useRef<Map<number, string | null>>(new Map());
  const [installCmdHost, setInstallCmdHost] = useState<{ id: number; name: string } | null>(null);
  const [agentInfoHostId, setAgentInfoHostId] = useState<number | null>(null);

  const normalizedSearchQuery = searchQuery.trim(), isTextFiltered = normalizedSearchQuery.length > 0;
  const hostFilterKey = `${statusFilter}:${normalizedSearchQuery}`;
  const previousFilterKey = useRef(hostFilterKey);
  useEffect(() => {
    if (previousFilterKey.current === hostFilterKey) return;
    previousFilterKey.current = hostFilterKey; hostPageRequest.setPage(1);
  }, [hostFilterKey, hostPageRequest.setPage]);

  const handleHostPageSizeChange = (value: string) => {
    const nextPageSize = Number(value) as HostPageSize;
    if (!HOST_PAGE_SIZE_OPTIONS.includes(nextPageSize) || nextPageSize === hostPageSize) return;
    hostPageRequest.setPage(1);
    setHostPageSize(nextPageSize);
    storeHostPageSize(nextPageSize);
  };
  const handleViewModeChange = (mode: HostViewMode) => { setViewMode(mode); storeHostViewMode(mode); };

  const hostListRefreshInterval = visiblePollingInterval(statusFilter === "offline" ? "fast" : "slow", pageVisible);
  const hostLiveRefreshInterval = visiblePollingInterval("live", pageVisible);
  const serverCategory = statusFilter === "offline" ? ("offline" as const) : undefined;
  const hostPageQuery = trpc.hosts.listPage.useQuery(
    { search: searchQuery, category: serverCategory, page: hostPageRequest.page, pageSize: hostPageSize },
    { enabled: statusFilter !== "online", refetchInterval: adaptivePollingInterval(hostListRefreshInterval), refetchOnWindowFocus: true, staleTime: 25_000, placeholderData: (p) => p },
  );
  const onlineListQuery = trpc.hosts.list.useQuery(undefined, {
    enabled: statusFilter === "online", refetchInterval: adaptivePollingInterval(hostListRefreshInterval), refetchOnWindowFocus: true, staleTime: 20_000,
  });
  const { data: systemSettings } = trpc.system.getSettings.useQuery();
  const latestAgentVersion = systemSettings?.agentVersion || "";
  const { data: hostSummary } = trpc.hosts.summary.useQuery(undefined, { refetchInterval: adaptivePollingInterval(hostLiveRefreshInterval), refetchOnWindowFocus: false });

  const filteredOnlineHosts = useMemo(() => statusFilter === "online" ? ((onlineListQuery.data || []) as any[]).filter((h) => !!h.isOnline && hostMatchesTextFilter(h, normalizedSearchQuery)) : [], [normalizedSearchQuery, onlineListQuery.data, statusFilter]);
  const rawPageHosts = useMemo<any[]>(() => statusFilter === "online" ? filteredOnlineHosts.slice((hostPageRequest.page - 1) * hostPageSize, hostPageRequest.page * hostPageSize) : ((hostPageQuery.data?.items || []) as any[]), [filteredOnlineHosts, hostPageQuery.data?.items, hostPageRequest.page, hostPageSize, statusFilter]);
  const hostPagination = useServerPagination(rawPageHosts, statusFilter === "online" ? filteredOnlineHosts.length : Number(hostPageQuery.data?.totalItems || 0), hostPageRequest, {
    pageSize: hostPageSize, isReady: statusFilter === "online" ? !onlineListQuery.isLoading : !hostPageQuery.isLoading,
  });
  const currentPageHostIds = useMemo(() => rawPageHosts.map((h: any) => Number(h.id)).filter((id: number) => Number.isInteger(id) && id > 0).sort((a, b) => a - b), [rawPageHosts]);

  const { data: hostStatusRows = [] } = trpc.hosts.statusSummary.useQuery({ hostIds: currentPageHostIds }, {
    enabled: !!hostLiveRefreshInterval && currentPageHostIds.length > 0 && statusFilter !== "offline",
    refetchInterval: adaptivePollingInterval(hostLiveRefreshInterval), refetchOnWindowFocus: false, placeholderData: (p: any) => p,
  });
  const hostStatusById = useMemo(() => new Map<number, any>((hostStatusRows as any[]).filter((r) => Number.isInteger(Number(r?.id)) && Number(r?.id) > 0).map((r) => [Number(r.id), r])), [hostStatusRows]);

  const [optimisticHostOrder, setOptimisticHostOrder] = useState<number[] | null>(null);
  const reorderRequestIdRef = useRef(0);
  const reorderHostsMutation = trpc.hosts.reorder.useMutation({ onError: (err) => toast.error(err.message || translateText("排序保存失败")) });
  const displayHosts = useMemo<any[]>(() => {
    const merged = rawPageHosts.map((h: any) => { const s = statusFilter === "offline" ? undefined : hostStatusById.get(Number(h?.id)); return s ? { ...h, ...s } : h; });
    if (!optimisticHostOrder) return merged;
    const rank = new Map(optimisticHostOrder.map((id, idx) => [id, idx]));
    if (merged.length !== rank.size || merged.some((h: any) => !rank.has(Number(h.id)))) return merged;
    return [...merged].sort((a: any, b: any) => Number(rank.get(Number(a.id))) - Number(rank.get(Number(b.id))));
  }, [hostStatusById, optimisticHostOrder, rawPageHosts, statusFilter]);

  const watchMetricsMutation = trpc.hosts.watchMetrics.useMutation();
  const pagedHostIdKey = currentPageHostIds.join(",");
  useEffect(() => {
    if (!hostLiveRefreshInterval || !currentPageHostIds.length) return;
    watchMetricsMutation.mutate({ hostIds: currentPageHostIds });
    const timer = window.setInterval(() => watchMetricsMutation.mutate({ hostIds: currentPageHostIds }), hostLiveRefreshInterval);
    return () => window.clearInterval(timer);
  }, [hostLiveRefreshInterval, pagedHostIdKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const liveMetricsQueryOpts = { enabled: !!hostLiveRefreshInterval && currentPageHostIds.length > 0, refetchInterval: adaptivePollingInterval(hostLiveRefreshInterval) };
  const { data: hostTrafficRows = [] } = trpc.hosts.trafficSummary.useQuery({ hostIds: currentPageHostIds }, liveMetricsQueryOpts);
  const hostTrafficById = useMemo(() => new Map<number, any>((hostTrafficRows as any[]).map((r) => [Number(r.hostId), r])), [hostTrafficRows]);
  const { data: hostLatestMetricResponse = [], dataUpdatedAt: hostMetricReceivedAt } = trpc.hosts.latestMetricsSummary.useQuery({ hostIds: currentPageHostIds }, liveMetricsQueryOpts);
  const hostLatestMetricRows = useMemo(() => stampHostNetworkMetrics(hostLatestMetricResponse, hostMetricReceivedAt), [hostLatestMetricResponse, hostMetricReceivedAt]);
  const hostLatestMetricById = useMemo(() => new Map<number, any>((hostLatestMetricRows as any[]).map((r) => [Number(r.hostId), r])), [hostLatestMetricRows]);
  const hostLatestMetricSeriesById = useMemo(() => new Map<number, any[]>((hostLatestMetricRows as any[]).map((r) => [Number(r.hostId), [r]])), [hostLatestMetricRows]);

  const agentInfoHost = useMemo(() => (agentInfoHostId ? displayHosts.find((h) => Number(h.id) === agentInfoHostId) || null : null), [agentInfoHostId, displayHosts]);
  const { data: modalMetricsResponse, dataUpdatedAt: modalMetricsUpdatedAt } = trpc.hosts.metrics.useQuery({ hostId: agentInfoHostId || 0, limit: 2, live: true }, { enabled: !!agentInfoHostId, refetchInterval: adaptivePollingInterval(hostLiveRefreshInterval) });
  const modalMetrics = useMemo(() => (
    modalMetricsResponse?.length ? stampHostNetworkMetrics(modalMetricsResponse, modalMetricsUpdatedAt) : agentInfoHostId ? (hostLatestMetricSeriesById.get(agentInfoHostId) ?? null) : null
  ), [agentInfoHostId, hostLatestMetricSeriesById, modalMetricsResponse, modalMetricsUpdatedAt]);

  const invalidateHostQueries = useCallback(() => {
    void utils.hosts.list.invalidate(); void utils.hosts.options.invalidate(); void utils.hosts.listPage.invalidate(); void utils.hosts.summary.invalidate();
  }, [utils.hosts]);
  const resetForm = () => { setForm(defaultFormData); setEditingId(null); };
  const pendingCreatedHostName = useRef<string>("");
  const createMutation = trpc.hosts.create.useMutation({
    onSuccess: (created) => {
      invalidateHostQueries(); setShowDialog(false); const createdName = pendingCreatedHostName.current; resetForm();
      toast.success(translateText("主机添加成功"));
      if (created?.id) setInstallCmdHost({ id: created.id, name: createdName });
    },
    onError: (err) => toast.error(err.message || translateText("添加失败")),
  });
  const updateMutation = trpc.hosts.update.useMutation({
    onSuccess: () => { invalidateHostQueries(); void utils.hosts.getById.invalidate(); setShowDialog(false); resetForm(); toast.success(translateText("主机更新成功")); },
    onError: (err) => toast.error(err.message || translateText("更新失败")),
  });
  const deleteMutation = trpc.hosts.delete.useMutation({
    onSettled: () => { void utils.hosts.deleteImpact.invalidate(); },
    onSuccess: (data) => {
      setDeletingHostId(null); if (agentInfoHostId === deletingHostId) setAgentInfoHostId(null); invalidateHostQueries();
      toast.success(data?.uninstallAgent ? translateText("主机已删除，已下发远端 Agent 卸载指令") : translateText("主机已删除"));
    },
    onError: (err) => toast.error(err.message || translateText("删除失败")),
  });
  const upgradeAgentMutation = trpc.hosts.requestAgentUpgrade.useMutation({
    onSuccess: (data) => {
      invalidateHostQueries(); setUpgradeHost(null);
      if ((data as any)?.skippedOffline) { toast.info(translateText("主机离线，已跳过升级任务")); return; }
      if ((data as any)?.alreadyLatest) { toast.info(translateText("该 Agent 已经是最新版本")); return; }
      toast.success(data?.pushed ? translateText("Agent 升级任务已推送，正在升级") : translateText("Agent 升级任务已记录，等待 Agent 回连后执行"));
    },
    onError: (err) => toast.error(err.message || translateText("下发升级任务失败")),
  });
  const upgradeAgentsMutation = trpc.hosts.requestAgentUpgradeMany.useMutation({
    onSuccess: (data) => {
      invalidateHostQueries(); void utils.hosts.upgradeCandidates.invalidate(); setBulkUpgradeDialogOpen(false);
      const skippedLatest = (data as any)?.skippedLatest || 0, skippedOffline = (data as any)?.skippedOffline || 0, scheduled = (data as any)?.scheduled || 0;
      toast.success(translateText("已安排 {0} 台 Agent 滚动升级，首批推送 {1} 台{2}{3}{4}", [
        data?.requested || 0, data?.pushed || 0,
        scheduled ? translateText("，等待后续批次 {0} 台", [scheduled]) : "",
        skippedLatest ? translateText("，跳过 {0} 台最新版本", [skippedLatest]) : "",
        skippedOffline ? translateText("，跳过 {0} 台离线主机", [skippedOffline]) : "",
      ]));
    },
    onError: (err) => toast.error(err.message || translateText("批量下发升级任务失败")),
  });

  useEffect(() => {
    if (!displayHosts.length) return;
    const tracked = upgradingHosts.current, currentIds = new Set<number>();
    for (const host of displayHosts as any[]) {
      currentIds.add(host.id);
      if (host.agentUpgradeRequested) { tracked.set(host.id, host.agentUpgradeTargetVersion || latestAgentVersion || null); continue; }
      if (tracked.delete(host.id)) toast.success(translateText("{0} Agent 升级成功，当前版本 {1}", [host.name, formatVersionLabel(host.agentVersion) || translateText("已上报")]));
    }
    for (const hostId of Array.from(tracked.keys())) if (!currentIds.has(hostId)) tracked.delete(hostId);
  }, [displayHosts, latestAgentVersion]);

  const openCreate = () => { resetForm(); setShowDialog(true); };
  const openEdit = (host: any) => {
    setForm({
      name: host.name || "", ip: host.ip || "", entryIp: host.entryIp || "", tunnelEntryIp: host.tunnelEntryIp || "",
      networkInterface: host.networkInterface || "", preferredIpv4: host.preferredIpv4 || "", preferredIpv6: host.preferredIpv6 || "",
      countryOverrideEnabled: !!host.geoCountryCodeOverride, countryOverrideCode: host.geoCountryCodeOverride || "",
      portRangeStart: host.portRangeStart ?? null, portRangeEnd: host.portRangeEnd ?? null, portAllowlist: host.portAllowlist || "",
      blockHttp: !!host.blockHttp, blockSocks: !!host.blockSocks, blockTls: !!host.blockTls,
    });
    setEditingId(host.id); setShowDialog(true);
  };

  const handleSubmit = () => {
    const name = (form.name || "").trim(), entry = (form.entryIp || "").trim(), tunnelEntry = (form.tunnelEntryIp || "").trim();
    const countryOverride = form.countryOverrideEnabled ? normalizeHostCountryOverride(form.countryOverrideCode) : null;
    const ps = form.portRangeStart, pe = form.portRangeEnd, customPorts = parseCustomPortsInput(form.portAllowlist);
    const err = !name ? translateText("请输入主机名称")
      : name.length > 128 ? translateText("主机名称不能超过 128 个字符")
      : entry.length > 253 ? translateText("入口 IP / 域名不能超过 253 个字符")
      : tunnelEntry.length > 128 ? translateText("内网地址不能超过 128 个字符")
      : isAdmin && form.countryOverrideEnabled && !countryOverride ? translateText("请输入有效的两位国家或地区代码")
      : (ps != null) !== (pe != null) ? translateText("请同时填写端口区间的起始和结束值，或同时留空")
      : ps != null && pe != null && (ps < 1 || ps > 65535 || pe < 1 || pe > 65535) ? translateText("端口区间必须在 1-65535 之间")
      : ps != null && pe != null && ps > pe ? translateText("端口区间起始值不能大于结束值")
      : customPorts.invalid.length > 0 ? translateText("自定义端口只能填写 1-65535 的整数，多个端口请使用英文逗号分隔") : null;
    if (err) { toast.error(err); return; }
    const ni = (form.networkInterface || "").trim();
    const sharedPayload = {
      name, portRangeStart: ps ?? null, portRangeEnd: pe ?? null, portAllowlist: customPorts.normalized || null,
      ...(isAdmin ? { blockHttp: form.blockHttp, blockSocks: form.blockSocks, blockTls: form.blockTls } : {}),
    };
    if (editingId) {
      updateMutation.mutate({
        id: editingId, ...sharedPayload, entryIp: entry || null, tunnelEntryIp: tunnelEntry || null, networkInterface: ni || null,
        preferredIpv4: form.preferredIpv4 || null, preferredIpv6: form.preferredIpv6 || null, geoCountryCodeOverride: isAdmin ? countryOverride : undefined,
      });
    } else {
      pendingCreatedHostName.current = name;
      createMutation.mutate({
        ...sharedPayload, ip: (form.ip || entry || "unknown").trim(),
        entryIp: entry || undefined, tunnelEntryIp: tunnelEntry || undefined, networkInterface: ni || undefined, geoCountryCodeOverride: countryOverride,
      });
    }
  };

  const isAgentLatest = (host: any) => !!latestAgentVersion && !!host?.agentVersion && compareVersions(host.agentVersion, latestAgentVersion) >= 0;
  const requestAgentUpgrade = (host: any) => {
    if (!host?.isOnline) { toast.info(translateText("主机离线，无法下发升级任务")); return; }
    if (isAgentLatest(host)) { toast.info(translateText("该 Agent 已经是最新版本")); return; }
    setUpgradeHost(host);
  };
  const confirmAgentUpgrade = () => {
    if (!upgradeHost) return;
    if (isAgentLatest(upgradeHost)) { toast.info(translateText("该 Agent 已经是最新版本")); setUpgradeHost(null); return; }
    upgradeAgentMutation.mutate({ hostId: upgradeHost.id, targetVersion: latestAgentVersion || null });
  };

  const bulkUpgradeCandidateQuery = trpc.hosts.upgradeCandidates.useQuery({ search: searchQuery, category: serverCategory }, { enabled: bulkUpgradeDialogOpen, staleTime: 5_000, refetchOnWindowFocus: false });
  const bulkUpgradeableHostIds = (bulkUpgradeCandidateQuery.data?.ids || []) as number[];
  const offlineUpgradeableHostCount = Number(bulkUpgradeCandidateQuery.data?.offlineItems || 0);
  const confirmAllAgentUpgrades = () => {
    if (!bulkUpgradeableHostIds.length) { toast.info(translateText("暂无需要升级的 Agent")); setBulkUpgradeDialogOpen(false); return; }
    upgradeAgentsMutation.mutate({ hostIds: bulkUpgradeableHostIds, targetVersion: latestAgentVersion || null });
  };
  const handleCheckAgentUpdate = async () => {
    const now = Date.now(), waitMs = 30_000 - (now - lastAgentUpdateCheck.current);
    if (waitMs > 0) { toast.info(translateText("请 {0} 秒后重试", [Math.ceil(waitMs / 1000)])); return; }
    try {
      setCheckingAgentUpdate(true); lastAgentUpdateCheck.current = now;
      await utils.system.getSettings.invalidate();
      const [latestHosts, latestSettings] = await Promise.all([utils.hosts.list.fetch(), utils.system.getSettings.fetch()]);
      const count = latestHosts.filter((h: any) => isAgentVersionBehind(h.agentVersion, latestSettings?.agentVersion || "")).length;
      toast.success(count > 0 ? translateText("发现 {0} 台 Agent 有新版本", [count]) : translateText("Agent 版本检查完成，暂无新版本"));
    } catch (err: any) { toast.error(err?.message || translateText("检查 Agent 更新失败")); }
    finally { setCheckingAgentUpdate(false); }
  };

  const hostSortingEnabled = statusFilter === "all" && !isTextFiltered && displayHosts.length > 1;
  const hostSortable = useSortableReorder({
    items: displayHosts, getId: (h: any) => Number(h.id),
    disabled: !hostSortingEnabled || hostPageQuery.isPlaceholderData || reorderHostsMutation.isPending,
    onReorder: (nextHosts) => {
      const hostIds = nextHosts.map((h: any) => Number(h.id)).filter((id) => Number.isInteger(id) && id > 0);
      const startIndex = (hostPagination.currentPage - 1) * hostPagination.pageSize;
      const reqId = ++reorderRequestIdRef.current;
      setOptimisticHostOrder(hostIds);
      reorderHostsMutation.mutate({ ids: hostIds, startIndex }, {
        onError: () => { if (reorderRequestIdRef.current === reqId) setOptimisticHostOrder(null); },
        onSettled: async () => { await utils.hosts.listPage.invalidate(); if (reorderRequestIdRef.current === reqId) setOptimisticHostOrder(null); },
      });
    },
  });

  const scopeTotalCount = Number(hostSummary?.totalHosts ?? hostPageQuery.data?.scopeTotalItems ?? 0);
  const onlineTotalCount = Number(hostSummary?.onlineHosts ?? hostPageQuery.data?.onlineItems ?? 0);
  const offlineTotalCount = Math.max(0, Number(hostPageQuery.data?.categoryCounts?.offline ?? (scopeTotalCount - onlineTotalCount)));
  const updateCount = Number(hostPageQuery.data?.outdatedItems || 0), onlineOutdatedCount = Number(hostPageQuery.data?.onlineOutdatedItems || 0);

  const activeQuery = statusFilter === "online" ? onlineListQuery : hostPageQuery;
  const { isLoading, isError, error } = activeQuery;
  const refetch = () => activeQuery.refetch();
  const isInitialLoadingWithoutCache = isLoading && displayHosts.length === 0;
  const customPortInputState = useMemo(() => parseCustomPortsInput(form.portAllowlist), [form.portAllowlist]);
  const isPending = createMutation.isPending || updateMutation.isPending;
  const hostCardListMotionKey = [viewMode, normalizedSearchQuery || "all", statusFilter, hostPagination.currentPage, hostPageSize].join(":");

  const effectiveColumns = useAutoFitTableColumns({
    tableRef: hostTableRef, columns: tableLayout.columns, userWidths: tableLayout.layout.widths,
    deps: [viewMode, isError, isInitialLoadingWithoutCache, displayHosts, hostSortingEnabled, isAdmin, latestAgentVersion, hostLatestMetricById.size, hostTrafficById.size],
  });

  const renderHostTableCell = (host: any, column: HostTableColumnId) => {
    const metric = hostLatestMetricById.get(host.id);
    switch (column) {
      case "name": return <HostTableNameCell host={host} />;
      case "status": return <HostListStatusBadge host={host} />;
      case "address": return <span className="block truncate font-mono text-xs text-muted-foreground" title={hostPrimaryAddressText(host)}>{hostPrimaryAddressText(host)}</span>;
      case "version": {
        const timedOut = isAgentUpgradeTimedOut(host);
        return (
          <div className="flex min-w-0 items-center justify-center gap-1 whitespace-nowrap">
            <span className="truncate font-mono text-xs text-muted-foreground">{formatVersionLabel(host.agentVersion) || "—"}</span>
            {host.agentUpgradeRequested ? (
              <Badge variant="outline" className={cn("shrink-0 whitespace-nowrap px-1 py-0 text-[11px]", timedOut ? "border-destructive/30 text-destructive" : "border-primary/25 text-primary")}>{timedOut ? translateText("升级失败") : translateText("升级中")}</Badge>
            ) : isAgentVersionBehind(host.agentVersion, latestAgentVersion) ? (
              <Badge variant="outline" className="shrink-0 whitespace-nowrap border-amber-500/30 px-1 py-0 text-[11px] text-amber-500">{translateText("新版本")}</Badge>
            ) : null}
          </div>
        );
      }
      case "uptime": return <span className="block truncate text-xs tabular-nums text-muted-foreground">{metric?.uptime == null ? "--" : formatUptime(metric.uptime)}</span>;
      case "cpu": return <HostListResourceRow icon={CpuIcon} label="CPU" value={metric?.cpuUsage} detail={host.cpuInfo ? String(host.cpuInfo) : undefined} isOnline={!!host.isOnline} />;
      case "memory": return <HostListResourceRow icon={MemoryIcon} label={translateText("内存")} value={metric?.memoryUsage} detail={formatMetricSizeDetail(metric?.memoryUsed, host.memoryTotal)} isOnline={!!host.isOnline} />;
      case "total": {
        const traffic = hostTrafficById.get(host.id);
        const inText = formatBytes(metric?.networkIn != null ? Number(metric.networkIn) : Number(traffic?.bytesIn || 0));
        const outText = formatBytes(metric?.networkOut != null ? Number(metric.networkOut) : Number(traffic?.bytesOut || 0));
        return <HostListFlowPair inValue={inText} outValue={outText} inTitle={translateText("累计入向：{0}", [inText])} outTitle={translateText("累计出向：{0}", [outText])} />;
      }
      case "network": {
        const speed = hostNetworkSpeed(metric, undefined, { isOnline: !!host.isOnline });
        return <HostListFlowPair inValue={formatOptionalBytesPerSecond(speed.in)} outValue={formatOptionalBytesPerSecond(speed.out)} inTitle={translateText("实时入向")} outTitle={translateText("实时出向")} />;
      }
      case "actions": return <HostActionButtons host={host} onInstallCommand={isAdmin ? (h) => setInstallCmdHost({ id: h.id, name: h.name }) : undefined} onEdit={openEdit} onDelete={setDeletingHostId} onUpgrade={requestAgentUpgrade} canUpgrade={isAdmin} isAdmin={isAdmin} className="flex items-center justify-center gap-0.5" buttonClassName="h-8 w-8" />;
    }
  };

  const renderHostCard = (host: any, options: { dragHandle?: any; sortableClassName?: string; compact?: boolean } = {}) => (
    <HostCard key={host.id} host={host} onSelect={(h) => setAgentInfoHostId(Number(h.id))} onInstallCommand={isAdmin ? (h) => setInstallCmdHost({ id: h.id, name: h.name }) : undefined}
      onEdit={openEdit} onDelete={setDeletingHostId} onUpgrade={requestAgentUpgrade} canUpgrade={isAdmin} isAdmin={isAdmin}
      metrics={hostLatestMetricSeriesById.get(host.id) ?? null} latestAgentVersion={latestAgentVersion} refreshInterval={hostLiveRefreshInterval}
      compact={options.compact ?? false} dragHandle={options.dragHandle} sortableClassName={options.sortableClassName} />
  );
  const filterChipClass = (active: boolean) => cn(
    "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors",
    active ? "border-primary/35 bg-primary/10 text-primary" : "border-kumo-hairline bg-kumo-base text-kumo-subtle hover:border-kumo-line hover:bg-kumo-tint hover:text-kumo-default",
  );
  const renderUpgradeSummaryDialog = (opts: {
    open: boolean; onOpenChange: (o: boolean) => void; title: string; description: string;
    rows: Array<{ label: string; value: string; mono?: boolean }>;
    pending: boolean; confirmDisabled: boolean; cancelDisabled?: boolean; onConfirm: () => void;
  }) => (
    <Dialog open={opts.open} onOpenChange={opts.onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><DownloadSimpleIcon className="h-5 w-5 text-primary" />{opts.title}</DialogTitle>
          <DialogDescription>{opts.description}</DialogDescription>
        </DialogHeader>
        {opts.rows.length > 0 && (
          <div className="space-y-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-sm">
            {opts.rows.map((row) => (
              <div key={row.label} className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">{row.label}</span>
                <span className={row.mono ? "font-mono" : "font-medium"}>{row.value}</span>
              </div>
            ))}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => opts.onOpenChange(false)} disabled={opts.cancelDisabled}>{translateText("取消")}</Button>
          <Button className="gap-2" disabled={opts.confirmDisabled} onClick={opts.onConfirm}>
            {opts.pending ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : <DownloadSimpleIcon className="h-4 w-4" />}
            {opts.pending ? translateText("下发中...") : translateText("确认升级")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  return (
    <div data-theme-part="hosts" className="space-y-4">
      <div data-theme-part="hosts-toolbar" className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold sm:text-2xl">{translateText("主机监控")}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <HardDrivesIcon className="h-3 w-3 text-chart-2" />
              <AnimatedStatValue value={translateText("{0} / {1} 在线", [onlineTotalCount, scopeTotalCount])} loading={isInitialLoadingWithoutCache} cacheKey="hosts.header.online" fallbackValue={translateText("0 / 0 在线")} />
            </span>
            {updateCount > 0 && <span className="inline-flex items-center gap-1.5 text-amber-500"><WarningIcon className="h-3 w-3" />{updateCount}{translateText(" 台发现新版本")}</span>}
          </div>
        </div>
        <div className="responsive-actions pearl-toolbar flex flex-wrap items-center gap-2 sm:justify-end">
          {isAdmin && onlineOutdatedCount > 0 && (
            <Button variant="outline" size="sm" className="gap-1.5 border-amber-500/35 text-amber-500 hover:bg-amber-500/10" onClick={() => setBulkUpgradeDialogOpen(true)}>
              <DownloadSimpleIcon className="h-3.5 w-3.5" /><span>{translateText("一键升级")} ({onlineOutdatedCount})</span>
            </Button>
          )}
          {isAdmin && (
            <Button variant="outline" size="sm" className="gap-1.5" disabled={checkingAgentUpdate} onClick={() => void handleCheckAgentUpdate()}>
              <ArrowsClockwiseIcon className={cn("h-3.5 w-3.5", checkingAgentUpdate && "animate-spin")} /><span>{translateText("检查更新")}</span>
            </Button>
          )}
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => void refetch()}><ArrowsClockwiseIcon className="h-3.5 w-3.5" /><span>{translateText("刷新")}</span></Button>
          {isAdmin && <Button size="sm" className="gap-1.5" onClick={openCreate}><PlusIcon className="h-4 w-4" /><span>{translateText("添加主机")}</span></Button>}
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-3">
        <Card hoverable disableEnterAnimation className="h-full border-kumo-hairline">
          <CardContent className="h-full p-4">
            <MetricReadout title={translateText("节点在线状态")} icon={HardDrivesIcon}
              value={<AnimatedStatValue as="span" value={`${onlineTotalCount} / ${scopeTotalCount}`} loading={isInitialLoadingWithoutCache} cacheKey="hosts.summary.online" fallbackValue="0 / 0" className="block truncate" />}
              hint={translateText("离线 {0} 台", [offlineTotalCount])} />
          </CardContent>
        </Card>
        <HostTrafficSummaryCard title={translateText("全网实时速率")} icon={PulseIcon} inValue={formatOptionalBytesPerSecond(hostSummary?.currentTrafficIn ?? 0)} outValue={formatOptionalBytesPerSecond(hostSummary?.currentTrafficOut ?? 0)} loading={isInitialLoadingWithoutCache} cacheKey="hosts.summary.speed" />
        <HostTrafficSummaryCard title={translateText("全网累计流量")} icon={ArrowsLeftRightIcon} inValue={formatBytes(hostSummary?.totalTrafficIn ?? 0)} outValue={formatBytes(hostSummary?.totalTrafficOut ?? 0)} loading={isInitialLoadingWithoutCache} cacheKey="hosts.summary.total" animated={false} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {([
              { id: "all" as const, Icon: HardDrivesIcon, iconClass: "", label: translateText("全部"), count: scopeTotalCount },
              { id: "online" as const, Icon: CheckCircleIcon, iconClass: "text-emerald-500", label: translateText("在线"), count: onlineTotalCount },
              { id: "offline" as const, Icon: XCircleIcon, iconClass: "text-destructive", label: translateText("离线"), count: offlineTotalCount },
            ]).map(({ id, Icon: ChipIcon, iconClass, label, count }) => (
              <button key={id} type="button" aria-pressed={statusFilter === id} className={filterChipClass(statusFilter === id)} onClick={() => setStatusFilter(id)}>
                <ChipIcon className={cn("h-3.5 w-3.5", iconClass)} /><span>{label}</span>
                <span className="rounded bg-background/70 px-1.5 py-0.5 text-[11px] tabular-nums">{count}</span>
              </button>
            ))}
          </div>
          <div className="relative min-w-[210px] flex-1 sm:w-[260px] sm:flex-none">
            <MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder={translateText("搜索主机名称 / IP / 系统 / Agent 版本")} className="h-9 pl-9 text-sm" />
          </div>
          <div className={mobileFilterPanelClass(mobileFiltersOpen)}>
            <Select value={String(hostPageSize)} onValueChange={handleHostPageSizeChange}>
              <SelectTrigger aria-label={translateText("每页数量")} className="h-9 w-full shrink-0 whitespace-nowrap text-xs sm:w-[116px]"><SelectValue /></SelectTrigger>
              <SelectContent>{HOST_PAGE_SIZE_OPTIONS.map((size) => <SelectItem key={size} value={String(size)}>{translateText("{0} 台/页", [size])}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <MobileFilterToggle open={mobileFiltersOpen} onOpenChange={setMobileFiltersOpen} activeCount={isTextFiltered ? 1 : 0} />
          <HostViewSelect value={viewMode} onChange={handleViewModeChange} />
          {viewMode === "table" && <ListSettings variant="toolbar" columns={tableLayout.allColumns} layout={tableLayout.layout} onChange={tableLayout.setLayout} onReset={tableLayout.reset} />}
        </div>
      </div>

      {isError ? (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <p className="text-sm font-medium text-destructive">{error?.message || translateText("加载主机列表失败")}</p>
            <Button variant="outline" size="sm" onClick={() => void refetch()}>{translateText("重试")}</Button>
          </CardContent>
        </Card>
      ) : isInitialLoadingWithoutCache ? (
        <DataSectionLoading label={translateText("正在加载节点监控数据...")} />
      ) : displayHosts.length === 0 ? (
        <Card className="border-dashed border-kumo-line bg-kumo-recessed/50">
          <CardContent className="py-10">
            <Empty icon={<HardDrivesIcon className="h-10 w-10 text-kumo-subtle/70" />}
              title={isTextFiltered || statusFilter !== "all" ? translateText("没有匹配的主机节点") : translateText("暂无主机节点")}
              description={isTextFiltered || statusFilter !== "all" ? translateText("请调整筛选条件或清空搜索关键字") : translateText("点击右上角“添加主机”，创建后即可获取专属一键安装命令")}
              contents={isAdmin && !isTextFiltered && statusFilter === "all" ? <Button size="sm" className="gap-1.5" onClick={openCreate}><PlusIcon className="h-4 w-4" />{translateText("添加主机")}</Button> : undefined} />
          </CardContent>
        </Card>
      ) : viewMode === "table" ? (
        <Table floatingScrollbar ref={hostTableRef} className="table-fixed" style={{
          ...Object.fromEntries(effectiveColumns.map((col) => [`--list-col-${col.id}`, `${col.width}px`])),
          width: `max(100%, calc(${[...(hostSortingEnabled ? ["40px"] : []), ...effectiveColumns.map((col) => `var(--list-col-${col.id})`)].join(" + ")}))`,
        } as CSSProperties}>
          <colgroup>
            {hostSortingEnabled && <col className="w-[40px]" />}
            {effectiveColumns.map((col) => <col key={col.id} data-autofit-col={col.id} style={{ width: col.id === effectiveColumns.at(-1)?.id ? undefined : `var(--list-col-${col.id})` }} />)}
          </colgroup>
          <TableHeader>
            <TableRow>
              {hostSortingEnabled && <TableHead className="w-[40px] !pl-2 !pr-1" />}
              {effectiveColumns.map((col) => (
                <TableHead key={col.id} data-col-id={col.id} className="relative overflow-hidden whitespace-nowrap select-none">
                  <span className="block truncate" title={translateText(col.label)}>{translateText(col.label)}</span>
                  <ColumnResizeHandle column={col}
                    onResize={(width) => tableLayout.setLayout({ ...tableLayout.layout, widths: { ...tableLayout.layout.widths, [col.id]: width } })}
                    onReset={() => { const nextWidths = { ...tableLayout.layout.widths }; delete nextWidths[col.id]; tableLayout.setLayout({ ...tableLayout.layout, widths: nextWidths }); }} />
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <SortableReorderContext sortable={hostSortable} strategy="vertical">
            <TableBody>
              {displayHosts.map((host: any) => (
                <SortableItem key={host.id} id={Number(host.id)} itemKind="row" disabled={!hostSortingEnabled}>
                  {({ itemProps, handleProps, isDragging }) => (
                    <TableRow {...itemProps} onClick={() => setAgentInfoHostId(Number(host.id))} className={cn("group/sortable cursor-pointer transition-colors hover:bg-kumo-tint", isDragging && "opacity-60")}>
                      {hostSortingEnabled && <TableCell className="w-[40px] !pl-2 !pr-1" onClick={(e) => e.stopPropagation()}><SortableDragHandle dragHandleProps={handleProps} className="mx-auto h-7 w-7" /></TableCell>}
                      {effectiveColumns.map((col) => (
                        <TableCell key={col.id} className={cn("overflow-hidden py-2.5", col.id === "name" ? "px-4 text-left" : "text-center")} onClick={col.id === "actions" ? (e) => e.stopPropagation() : undefined}>
                          {renderHostTableCell(host, col.id)}
                        </TableCell>
                      ))}
                    </TableRow>
                  )}
                </SortableItem>
              ))}
            </TableBody>
          </SortableReorderContext>
        </Table>
      ) : (
        <SortableReorderContext sortable={hostSortable}>
          <AutoAnimateContainer key={hostCardListMotionKey} className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {displayHosts.map((host: any) => (
              <SortableItem key={host.id} id={Number(host.id)} disabled={!hostSortingEnabled}>
                {({ itemProps, handleProps, isDragging }) => (
                  <div {...itemProps}>{renderHostCard(host, { compact: false, sortableClassName: isDragging ? "opacity-60 ring-2 ring-primary/40" : undefined, dragHandle: hostSortingEnabled ? <SortableDragHandle dragHandleProps={handleProps} /> : undefined })}</div>
                )}
              </SortableItem>
            ))}
          </AutoAnimateContainer>
        </SortableReorderContext>
      )}

      <PersistentPagination pagination={hostPagination} itemName={translateText("台")} />

      <HostAgentInfoDialog host={agentInfoHost} metrics={modalMetrics} open={!!agentInfoHost} onOpenChange={(o) => { if (!o) setAgentInfoHostId(null); }} isAdmin={isAdmin} canUpgrade={isAdmin} latestAgentVersion={latestAgentVersion} onUpgrade={requestAgentUpgrade} onEdit={openEdit} />
      <HostInstallCommandDialog open={!!installCmdHost} hostId={installCmdHost?.id ?? null} hostName={installCmdHost?.name ?? null} onOpenChange={(o) => { if (!o) setInstallCmdHost(null); }} />
      {deletingHostId !== null && <HostDeleteDialog hostId={deletingHostId} onClose={() => setDeletingHostId(null)} onDelete={({ id, confirmOfflineCleanup, uninstallAgent }) => deleteMutation.mutate({ id, confirmOfflineCleanup, uninstallAgent })} pending={deleteMutation.isPending} />}

      {renderUpgradeSummaryDialog({
        open: !!upgradeHost, onOpenChange: (o) => !o && setUpgradeHost(null),
        title: translateText("升级 Agent"), description: translateText("通过 Agent 下发升级任务。"),
        rows: upgradeHost ? [
          { label: translateText("主机"), value: upgradeHost.name },
          { label: translateText("当前 Agent"), value: formatVersionLabel(upgradeHost.agentVersion) || translateText("未上报"), mono: true },
          { label: translateText("目标版本"), value: formatVersionLabel(latestAgentVersion) || "-", mono: true },
        ] : [],
        pending: upgradeAgentMutation.isPending, confirmDisabled: !upgradeHost || upgradeAgentMutation.isPending, onConfirm: confirmAgentUpgrade,
      })}
      {renderUpgradeSummaryDialog({
        open: bulkUpgradeDialogOpen, onOpenChange: setBulkUpgradeDialogOpen,
        title: translateText("一键升级 Agent"), description: translateText("点击确认后将向所有在线且可升级的 Agent 下发升级任务。"),
        rows: [
          { label: translateText("升级数量"), value: `${bulkUpgradeableHostIds.length}${translateText(" 台")}` },
          ...(offlineUpgradeableHostCount > 0 ? [{ label: translateText("已跳过离线主机"), value: `${offlineUpgradeableHostCount}${translateText(" 台")}` }] : []),
          { label: translateText("目标版本"), value: formatVersionLabel(latestAgentVersion) || "-", mono: true },
        ],
        pending: upgradeAgentsMutation.isPending, confirmDisabled: bulkUpgradeCandidateQuery.isLoading || bulkUpgradeableHostIds.length === 0 || upgradeAgentsMutation.isPending,
        cancelDisabled: upgradeAgentsMutation.isPending, onConfirm: confirmAllAgentUpgrades,
      })}

      <Dialog open={showDialog} onOpenChange={(open) => { setShowDialog(open); if (!open) resetForm(); }}>
        <DialogContent className="max-h-[88svh] overflow-y-auto sm:max-w-[40rem]">
          <DialogHeader>
            <DialogTitle>{editingId ? translateText("编辑主机") : translateText("添加主机")}</DialogTitle>
            <DialogDescription>{editingId ? translateText("配置转发节点的基础连接、端口范围和协议屏蔽策略。") : translateText("创建节点后将自动生成专属 Agent 一键安装命令。")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-1">
            <section className="space-y-3.5">
              <div className="grid min-w-0 gap-3.5 sm:grid-cols-2">
                <div className="min-w-0 space-y-2">
                  <Label className="text-sm">{translateText("主机名称")}</Label>
                  <Input placeholder={translateText("例如: 香港节点-01")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                </div>
                <div className="min-w-0 space-y-2">
                  <Label className="text-sm">{translateText("入口 IP / 域名")}</Label>
                  <Input placeholder={translateText("例如: example.com 或 1.2.3.4")} value={form.entryIp} onChange={(e) => setForm({ ...form, entryIp: e.target.value })} />
                </div>
              </div>
              {editingId && <HostAddressSelectors host={displayHosts.find((h: any) => h.id === editingId)} preferredIpv4={form.preferredIpv4} preferredIpv6={form.preferredIpv6} onChange={(field, value) => setForm((prev) => ({ ...prev, [field]: value }))} />}
              <div className="grid min-w-0 gap-3.5 sm:grid-cols-2">
                <div className="min-w-0 space-y-2">
                  <Label className="text-sm">{translateText("内网地址 ")}<span className="text-xs text-muted-foreground">{translateText("可选")}</span></Label>
                  <Input placeholder={translateText("10.0.0.8 或 node-a.internal")} value={form.tunnelEntryIp} onChange={(e) => setForm({ ...form, tunnelEntryIp: e.target.value })} />
                </div>
                <div className="min-w-0 space-y-2">
                  <Label className="text-sm">{translateText("网卡名称 ")}<span className="text-xs text-muted-foreground">{translateText("可选")}</span></Label>
                  <Input placeholder="eth0, ens33, bond0" value={form.networkInterface} onChange={(e) => setForm({ ...form, networkInterface: e.target.value })} />
                </div>
              </div>
            </section>
            <section className="space-y-3.5 border-t border-kumo-hairline pt-3.5">
              <div className="flex items-center justify-between gap-3">
                <Label className="text-sm font-semibold">{translateText("端口限制")}</Label>
                <span className="text-xs text-muted-foreground">{translateText("留空不限")}</span>
              </div>
              <div className="grid grid-cols-2 gap-3.5">
                {([
                  ["portRangeStart", translateText("起始端口"), translateText("例如: 10000")],
                  ["portRangeEnd", translateText("结束端口"), translateText("例如: 20000")],
                ] as const).map(([field, label, placeholder]) => (
                  <div key={field} className="space-y-2">
                    <Label className="text-xs text-muted-foreground">{label}</Label>
                    <Input type="number" min={1} max={65535} step={1} placeholder={placeholder} value={form[field] ?? ""}
                      onChange={(e) => { const v = e.target.value ? parseInt(e.target.value, 10) : null; setForm({ ...form, [field]: Number.isFinite(v) ? v : null }); }} />
                  </div>
                ))}
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <Label className="text-xs text-muted-foreground">{translateText("自定义端口白名单")}</Label>
                  {customPortInputState.invalid.length === 0 && customPortInputState.ports.length > 0 && <span className="text-xs text-muted-foreground">{customPortInputState.ports.length}{translateText(" 个")}</span>}
                </div>
                <Input placeholder={translateText("例如: 80,443,8443")} value={form.portAllowlist} onChange={(e) => setForm({ ...form, portAllowlist: e.target.value })} className={cn(customPortInputState.invalid.length > 0 && "border-destructive focus-visible:ring-destructive")} />
                {customPortInputState.invalid.length > 0 && <p className="text-xs text-destructive">{translateText("自定义端口只能填写 1-65535 的整数，多个端口请使用英文逗号分隔")}</p>}
              </div>
              {form.portRangeStart != null && form.portRangeEnd != null && form.portRangeStart > form.portRangeEnd && <p className="text-xs text-destructive">{translateText("起始端口不能大于结束端口")}</p>}
            </section>
            {isAdmin && (
              <section className="space-y-3 border-t border-kumo-hairline pt-3.5">
                <div className="flex items-center justify-between gap-3">
                  <Label className="text-sm font-semibold">{translateText("协议屏蔽")}</Label>
                  <span className="text-xs text-kumo-subtle">{translateText("访问策略")}</span>
                </div>
                <p className="rounded-md border border-kumo-hairline bg-kumo-recessed px-3 py-2 text-xs leading-relaxed text-kumo-subtle">{translateText("命中的连接会被拒绝，规则仍保持运行。支持 Realm、GOST 和 Socat；不支持 iptables/nftables。")}</p>
                <div className="grid gap-2 sm:grid-cols-3">
                  {([["blockHttp", "HTTP"], ["blockSocks", "SOCKS"], ["blockTls", "TLS"]] as const).map(([field, label]) => (
                    <label key={field} className="flex min-w-0 items-center justify-between gap-3 rounded-md border border-kumo-hairline bg-kumo-recessed px-2.5 py-2">
                      <span className="min-w-0 truncate text-sm font-medium">{label}</span>
                      <Switch className="shrink-0" checked={form[field]} onCheckedChange={(checked) => setForm({ ...form, [field]: checked })} />
                    </label>
                  ))}
                </div>
              </section>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => { setShowDialog(false); resetForm(); }} disabled={isPending}>{translateText("取消")}</Button>
            <Button onClick={handleSubmit} disabled={isPending}>{isPending && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}{editingId ? translateText("保存") : translateText("创建并获取安装命令")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function Hosts() {
  return <DashboardLayout><HostsContent /></DashboardLayout>;
}
