import { t as translateText } from "@/i18n";
import { translateErrorNotificationText } from "@/i18n/messages";
import { useAuth } from "@/_core/hooks/useAuth";
import AutoAnimateContainer from "@/components/AutoAnimateContainer";
import ColumnResizeHandle from "@/components/ColumnResizeHandle";
import DashboardLayout from "@/components/DashboardLayout";
import DataSectionLoading from "@/components/DataSectionLoading";
import { HostMultiSelect } from "@/components/HostMultiSelect";
import HostViewSelect from "@/components/hosts/HostViewSelect";
import { LatencyRating } from "@/components/LatencyRating";
import { LINK_SECTIONS, LinkSectionTabs, type LinkSection } from "@/components/LinkSectionTabs";
import { LinkSpeedTestButton } from "@/components/LinkSpeedTest";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import { SortableDragHandle, SortableItem, SortableReorderContext, useSortableReorder } from "@/components/SortableDragHandle";
import { TunnelCardRoute } from "@/components/TunnelCardSummary";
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
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAutoFitTableColumns } from "@/hooks/useAutoFitTableColumns";
import { useLocalTableLayout } from "@/hooks/useLocalTableLayout";
import { useUrlTab } from "@/hooks/useUrlTab";
import { toast } from "@/lib/localizedToast";
import { visiblePollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";
import {
  formatEffectivePortRange,
  hostPrimaryIp,
  validatePortRangeInputs,
} from "@/lib/portRange";
import {
  formatTunnelTestToastMessage,
  getTunnelCardRouteSummary,
  isTunnelTestPendingResult,
  tunnelEndpointName,
} from "@/lib/tunnelDisplay";
import {
  operationalBadgeClass,
  resolveTunnelOperationalStatus,
} from "@/lib/operationalStatus";
import { cn } from "@/lib/utils";
import { ForwardGroupsContent } from "@/pages/ForwardGroups";
import {
  FORWARD_PROTOCOL_SHORT_LABELS,
  formatTunnelProtocolShort,
  getTunnelEngineByMode,
  GOST_TUNNEL_PROTOCOLS,
  isForwardProtocolEnabled,
  isRealmTunnelProtocol,
  normalizeForwardProtocolSettings,
  REALM_TUNNEL_PROTOCOLS,
  TUNNEL_PROTOCOLS,
  type TunnelEngine,
  type TunnelProtocol,
} from "@shared/forwardTypes";
import type { TableColumn } from "@shared/tableLayout";
import {
  formatTrafficMultiplier,
  trafficMultiplierFromInput,
  trafficMultiplierToInputValue,
} from "@shared/trafficMultiplier";
import {
  ArrowRightIcon,
  ArrowsClockwiseIcon,
  GaugeIcon,
  GraphIcon,
  HardDrivesIcon,
  InfoIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  PlusIcon,
  PulseIcon,
  SpinnerGapIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

type TunnelViewMode = "card" | "table";
type DeleteRuleAction = "migrate" | "delete";
type TunnelLoadBalanceStrategy = "round_robin" | "fallback" | "random" | "ip_hash";
type TunnelNetworkType = "public" | "private";
type TunnelTableColumnId = "name" | "route" | "protocol" | "portRange" | "latency" | "limits" | "status" | "actions";

const TUNNEL_TABLE_COLUMNS: readonly TableColumn<TunnelTableColumnId>[] = [
  { id: "name", label: "隧道名称", width: 180, min: 96, max: 1200 },
  { id: "route", label: "转发路径", width: 260, min: 120, max: 1200 },
  { id: "protocol", label: "转发协议", width: 200, min: 100, max: 1200 },
  { id: "portRange", label: "端口范围", width: 130, min: 88, max: 1200 },
  { id: "latency", label: "链路延迟", width: 112, min: 84, max: 1200 },
  { id: "limits", label: "限速 / 倍率", width: 136, min: 88, max: 1200 },
  { id: "status", label: "状态", width: 140, min: 84, max: 1200 },
  { id: "actions", label: "操作", width: 204, min: 120, max: 1200 },
];

const TUNNEL_LB_OPTIONS: Array<{ value: TunnelLoadBalanceStrategy; label: string }> = [
  { value: "round_robin", label: "轮询模式 - 依次轮换" },
  { value: "fallback", label: "主备模式 - 自上而下" },
  { value: "random", label: "随机模式 - 随机选择" },
  { value: "ip_hash", label: "哈希模式 - IP哈希" },
];

const TUNNEL_LB_SHORT_LABELS: Record<TunnelLoadBalanceStrategy, string> = {
  round_robin: "轮询",
  fallback: "主备",
  random: "随机",
  ip_hash: "IP哈希",
};

type TunnelForm = {
  name: string;
  mode: TunnelProtocol;
  certDomain: string;
  entryHostIds: number[];
  exitHostIds: number[];
  networkType: TunnelNetworkType;
  loadBalanceStrategy: TunnelLoadBalanceStrategy;
  portRangeStart: string;
  portRangeEnd: string;
  rateLimitMbps: string;
  trafficMultiplier: string;
};

const TUNNEL_VIEW_MODE_STORAGE_KEY = "justforward.tunnels.viewMode";
const TUNNEL_SECTION_STORAGE_KEY = "justforward.tunnels.section";
const PAGE_SIZE = 12;

function getStoredViewMode(): TunnelViewMode {
  if (typeof window === "undefined") return "card";
  try {
    return window.localStorage.getItem(TUNNEL_VIEW_MODE_STORAGE_KEY) === "table" ? "table" : "card";
  } catch {
    return "card";
  }
}

function storeViewMode(mode: TunnelViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TUNNEL_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage failures.
  }
}

function normalizeGostProtocol(value: unknown, fallback: TunnelProtocol = "tls"): TunnelProtocol {
  const lower = String(value || "").trim().toLowerCase() as TunnelProtocol;
  return (TUNNEL_PROTOCOLS as readonly string[]).includes(lower) ? lower : fallback;
}

function defaultTunnelForm(defaultProtocol: TunnelProtocol = "tls"): TunnelForm {
  return {
    name: "",
    mode: defaultProtocol,
    certDomain: "",
    entryHostIds: [],
    exitHostIds: [],
    networkType: "public",
    loadBalanceStrategy: "round_robin",
    portRangeStart: "",
    portRangeEnd: "",
    rateLimitMbps: "0",
    trafficMultiplier: "1",
  };
}

const PLACEHOLDER_TUNNEL_ADDRESSES = new Set(["", "unknown", "0.0.0.0", "::", "[::]", "[::0]", "::0"]);

function normalizeTunnelAddress(value: unknown): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed || PLACEHOLDER_TUNNEL_ADDRESSES.has(trimmed.toLowerCase())) return "";
  return trimmed;
}

function resolveExitHostPreviewAddress(host: any, networkType: TunnelNetworkType): {
  address: string;
  isPrivate: boolean;
  hasPrivateIp: boolean;
} {
  const privateIp = normalizeTunnelAddress(host?.tunnelEntryIp);
  const publicIp = [
    host?.entryIp,
    host?.preferredIpv4,
    host?.ipv4,
    host?.preferredIpv6,
    host?.ipv6,
    host?.ip,
  ]
    .map(normalizeTunnelAddress)
    .find(Boolean) || "";
  if (networkType === "private" && privateIp) {
    return { address: privateIp, isPrivate: true, hasPrivateIp: true };
  }
  if (publicIp) {
    return { address: publicIp, isPrivate: false, hasPrivateIp: Boolean(privateIp) };
  }
  if (privateIp) {
    return { address: privateIp, isPrivate: true, hasPrivateIp: true };
  }
  return { address: "-", isPrivate: false, hasPrivateIp: false };
}

function normalizeLoadBalanceStrategy(value: unknown): TunnelLoadBalanceStrategy {
  const v = String(value || "").trim().toLowerCase();
  if (v === "fallback" || v === "random" || v === "ip_hash" || v === "round_robin") return v;
  return "round_robin";
}

function TunnelsContent() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const utils = trpc.useUtils();

  const [activeSection, setActiveSection] = useUrlTab<LinkSection>({
    values: LINK_SECTIONS,
    defaultValue: "tunnels",
    queryKey: "tab",
    storageKey: TUNNEL_SECTION_STORAGE_KEY,
  });

  const [viewMode, setViewMode] = useState<TunnelViewMode>(() => getStoredViewMode());
  const handleViewModeChange = (mode: TunnelViewMode) => {
    setViewMode(mode);
    storeViewMode(mode);
  };

  const [searchQuery, setSearchQuery] = useState("");
  const normalizedSearch = searchQuery.trim();
  const pageRequest = usePersistentPageRequest("justforward.tunnels.page");
  const prevSearchRef = useRef(normalizedSearch);
  useEffect(() => {
    if (prevSearchRef.current === normalizedSearch) return;
    prevSearchRef.current = normalizedSearch;
    pageRequest.setPage(1);
  }, [normalizedSearch, pageRequest.setPage]);

  const [portCreateRequestKey, setPortCreateRequestKey] = useState(0);

  // Settings & hosts
  const { data: systemSettings } = trpc.system.getSettings.useQuery();
  const protocolSettings = useMemo(
    () => normalizeForwardProtocolSettings(systemSettings?.forwardProtocols),
    [systemSettings?.forwardProtocols],
  );
  const enabledProtocols = useMemo(
    () => TUNNEL_PROTOCOLS.filter((proto) => isForwardProtocolEnabled(protocolSettings, proto)),
    [protocolSettings],
  );
  const defaultProtocol: TunnelProtocol = enabledProtocols[0] ?? "tls";

  const { data: hosts = [] } = trpc.hosts.options.useQuery(undefined, { enabled: isAdmin, staleTime: 25_000 });
  const hostById = useMemo(() => {
    const map = new Map<number, any>();
    for (const h of hosts as any[]) map.set(Number(h.id), h);
    return map;
  }, [hosts]);

  const refreshInterval = visiblePollingInterval("slow", true);

  const sectionCountsQuery = trpc.tunnels.sectionCounts.useQuery(
    { search: searchQuery },
    {
      refetchInterval: adaptivePollingInterval(refreshInterval),
      staleTime: 20_000,
    }
  );

  const tunnelPageQuery = trpc.tunnels.listPage.useQuery(
    {
      search: searchQuery,
      page: pageRequest.page,
      pageSize: PAGE_SIZE,
    },
    {
      enabled: activeSection === "tunnels",
      refetchInterval: adaptivePollingInterval(refreshInterval),
      refetchOnWindowFocus: true,
      staleTime: 20_000,
      placeholderData: (prev) => prev,
    }
  );

  // Dialog state
  const [showDialog, setShowDialog] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [networkTypeTouched, setNetworkTypeTouched] = useState(false);
  const [form, setForm] = useState<TunnelForm>(() => defaultTunnelForm(defaultProtocol));

  // Delete + migration modal state
  const [deletingTunnel, setDeletingTunnel] = useState<any | null>(null);
  const [deleteRuleAction, setDeleteRuleAction] = useState<DeleteRuleAction>("migrate");
  const [migrateToTunnelId, setMigrateToTunnelId] = useState<string>("");
  const deleteRuleActionUserSelectedRef = useRef(false);

  const deleteImpactQuery = trpc.tunnels.deleteImpact.useQuery(
    { id: Number(deletingTunnel?.id || 0) },
    { enabled: isAdmin && !!deletingTunnel?.id, staleTime: 0 }
  );

  const migrationTargetOptionsQuery = trpc.tunnels.options.useQuery(undefined, {
    enabled: isAdmin && !!deletingTunnel?.id,
    staleTime: 10_000,
  });

  const migrationTargets = useMemo(() => {
    if (!deletingTunnel?.id) return [];
    return ((migrationTargetOptionsQuery.data || []) as any[])
      .filter((t) => Number(t.id) !== Number(deletingTunnel.id) && t.isEnabled !== false);
  }, [deletingTunnel?.id, migrationTargetOptionsQuery.data]);

  useEffect(() => {
    deleteRuleActionUserSelectedRef.current = false;
  }, [deletingTunnel?.id]);

  useEffect(() => {
    if (!deletingTunnel) {
      deleteRuleActionUserSelectedRef.current = false;
      setDeleteRuleAction("migrate");
      setMigrateToTunnelId("");
      return;
    }
    if (migrationTargetOptionsQuery.isLoading) {
      return;
    }
    if (migrationTargets.length === 0) {
      setDeleteRuleAction("delete");
      setMigrateToTunnelId("");
    } else {
      if (!deleteRuleActionUserSelectedRef.current) {
        setDeleteRuleAction("migrate");
      }
      if (!migrateToTunnelId || !migrationTargets.some((t) => String(t.id) === migrateToTunnelId)) {
        setMigrateToTunnelId(String(migrationTargets[0].id));
      }
    }
  }, [deletingTunnel, migrationTargetOptionsQuery.isLoading, migrationTargets, migrateToTunnelId]);

  const invalidateAll = () => {
    void utils.tunnels.listPage.invalidate();
    void utils.tunnels.list.invalidate();
    void utils.tunnels.options.invalidate();
    void utils.tunnels.sectionCounts.invalidate();
    void utils.rules.list.invalidate();
    void utils.rules.listPage.invalidate();
  };

  const createMutation = trpc.tunnels.create.useMutation({
    onSuccess: () => {
      invalidateAll();
      setShowDialog(false);
      setEditingId(null);
      setNetworkTypeTouched(false);
      setForm(defaultTunnelForm(defaultProtocol));
      toast.success(translateText("隧道已创建"));
    },
    onError: (err) => toast.error(err.message || translateText("创建隧道失败")),
  });

  const updateMutation = trpc.tunnels.update.useMutation({
    onSuccess: () => {
      invalidateAll();
      setShowDialog(false);
      setEditingId(null);
      setNetworkTypeTouched(false);
      setForm(defaultTunnelForm(defaultProtocol));
      toast.success(translateText("隧道已更新"));
    },
    onError: (err) => toast.error(err.message || translateText("更新隧道失败")),
  });

  const toggleMutation = trpc.tunnels.update.useMutation({
    onSuccess: () => {
      invalidateAll();
      toast.success(translateText("隧道状态已更新"));
    },
    onError: (err) => toast.error(err.message || translateText("更新状态失败")),
  });

  const deleteMutation = trpc.tunnels.delete.useMutation({
    onSuccess: (_data, variables) => {
      invalidateAll();
      const migrated = Boolean(variables.migrateToTunnelId);
      setDeletingTunnel(null);
      toast.success(migrated ? translateText("关联规则已迁移，隧道已删除") : translateText("隧道已删除"));
    },
    onError: (err) => toast.error(err.message || translateText("删除隧道失败")),
  });

  const [testingId, setTestingId] = useState<number | null>(null);
  const testPollRunRef = useRef(0);
  useEffect(() => () => {
    testPollRunRef.current += 1;
  }, []);

  const pollTunnelTestResult = async (tunnelId: number, runId: number) => {
    const maxAttempts = 35;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await new Promise((resolve) => window.setTimeout(resolve, 400));
      if (testPollRunRef.current !== runId) return;
      try {
        const row: any = await utils.tunnels.getById.fetch({ id: tunnelId }, { staleTime: 0 });
        if (testPollRunRef.current !== runId) return;
        if (row && !isTunnelTestPendingResult({ status: row.lastTestStatus, message: row.lastTestMessage })) {
          invalidateAll();
          setTestingId(null);
          if (row.lastTestStatus === "success" || (row.lastTestStatus !== "failed" && row.latestLatencyMs != null && !row.latestLatencyIsTimeout)) {
            toast.success(
              formatTunnelTestToastMessage(
                row.lastTestMessage,
                row.latestLatencyMs != null
                  ? translateText("隧道连通性正常（{0}ms）", [Math.round(Number(row.latestLatencyMs))])
                  : translateText("隧道连通性测试成功"),
              ),
            );
          } else {
            toast.error(formatTunnelTestToastMessage(row.lastTestMessage, translateText("隧道连通性测试失败")));
          }
          return;
        }
      } catch {
        // Retry until polling budget is exhausted.
      }
    }
    if (testPollRunRef.current !== runId) return;
    invalidateAll();
    setTestingId(null);
    toast.info(translateText("隧道测试已下发，请稍候查看延迟结果"));
  };

  const testMutation = trpc.tunnels.test.useMutation({
    onSuccess: (result: any, variables) => {
      void utils.tunnels.listPage.invalidate();
      if (isTunnelTestPendingResult(result)) {
        const runId = ++testPollRunRef.current;
        void pollTunnelTestResult(Number(variables.id), runId);
        return;
      }
      invalidateAll();
      setTestingId((prev) => (prev === Number(variables.id) ? null : prev));
      if (result?.success === false || result?.status === "failed") {
        toast.error(formatTunnelTestToastMessage(result?.message, translateText("隧道连通性测试失败")));
      } else {
        toast.success(formatTunnelTestToastMessage(result?.message, translateText("隧道连通性测试成功")));
      }
    },
    onError: (err, variables) => {
      setTestingId((prev) => (prev === Number(variables.id) ? null : prev));
      toast.error(formatTunnelTestToastMessage(err?.message, translateText("隧道测试失败")));
    },
  });

  const [optimisticOrder, setOptimisticOrder] = useState<number[] | null>(null);
  const reorderReqRef = useRef(0);
  const reorderMutation = trpc.tunnels.reorder.useMutation({
    onError: (err) => toast.error(err.message || translateText("排序保存失败")),
  });

  const items = useMemo<any[]>(() => {
    const raw = (tunnelPageQuery.data?.items || []) as any[];
    if (!optimisticOrder) return raw;
    const rank = new Map(optimisticOrder.map((id, idx) => [id, idx]));
    if (raw.length !== rank.size || raw.some((t) => !rank.has(Number(t.id)))) return raw;
    return [...raw].sort((a, b) => Number(rank.get(Number(a.id))) - Number(rank.get(Number(b.id))));
  }, [tunnelPageQuery.data?.items, optimisticOrder]);

  const totalItems = Number(tunnelPageQuery.data?.totalItems || 0);
  const pagination = useServerPagination(items, totalItems, pageRequest, {
    pageSize: PAGE_SIZE,
    isReady: !tunnelPageQuery.isLoading,
  });

  const sortingEnabled = isAdmin && !normalizedSearch && items.length > 1;
  const tunnelTableRef = useRef<HTMLTableElement | null>(null);
  const tunnelLayout = useLocalTableLayout("justforward.tunnels.tableLayout", TUNNEL_TABLE_COLUMNS);
  const visibleTunnelColumns = useMemo(
    () => (isAdmin ? tunnelLayout.columns : tunnelLayout.columns.filter((col) => col.id !== "actions")),
    [isAdmin, tunnelLayout.columns],
  );
  const effectiveTunnelColumns = useAutoFitTableColumns({
    tableRef: tunnelTableRef,
    columns: visibleTunnelColumns,
    userWidths: tunnelLayout.widths,
    deps: [activeSection, viewMode, items, sortingEnabled, isAdmin, hosts],
  });
  const sortable = useSortableReorder({
    items,
    getId: (t: any) => Number(t.id),
    disabled: !sortingEnabled || tunnelPageQuery.isPlaceholderData || reorderMutation.isPending,
    onReorder: (nextItems) => {
      const ids = nextItems.map((t: any) => Number(t.id)).filter((id) => Number.isInteger(id) && id > 0);
      const startIndex = (pagination.currentPage - 1) * pagination.pageSize;
      const reqId = ++reorderReqRef.current;
      setOptimisticOrder(ids);
      reorderMutation.mutate(
        { ids, startIndex },
        {
          onError: () => {
            if (reorderReqRef.current === reqId) setOptimisticOrder(null);
          },
          onSettled: async () => {
            await utils.tunnels.listPage.invalidate();
            if (reorderReqRef.current === reqId) setOptimisticOrder(null);
          },
        }
      );
    },
  });

  const openCreateTunnel = () => {
    setEditingId(null);
    setNetworkTypeTouched(false);
    setForm(defaultTunnelForm(defaultProtocol));
    setShowDialog(true);
  };

  const openEditTunnel = (tunnel: any) => {
    setEditingId(Number(tunnel.id));
    setNetworkTypeTouched(true);
    const entryHostIds: number[] = Array.isArray(tunnel.entryHostIds) && tunnel.entryHostIds.length > 0
      ? tunnel.entryHostIds.map((id: any) => Number(id)).filter((id: number) => id > 0)
      : (tunnel.entryHostId ? [Number(tunnel.entryHostId)] : []);
    const exitHostIds: number[] = Array.isArray(tunnel.exitHostIds) && tunnel.exitHostIds.length > 0
      ? tunnel.exitHostIds.map((id: any) => Number(id)).filter((id: number) => id > 0)
      : (tunnel.exitHostId ? [Number(tunnel.exitHostId)] : []);
    setForm({
      name: tunnel.name || "",
      mode: normalizeGostProtocol(tunnel.mode, defaultProtocol),
      certDomain: tunnel.certDomain || "",
      entryHostIds,
      exitHostIds,
      networkType: tunnel.networkType === "private" ? "private" : "public",
      loadBalanceStrategy: normalizeLoadBalanceStrategy(tunnel.loadBalanceStrategy),
      portRangeStart: tunnel.portRangeStart != null ? String(tunnel.portRangeStart) : "",
      portRangeEnd: tunnel.portRangeEnd != null ? String(tunnel.portRangeEnd) : "",
      rateLimitMbps: String(Number(tunnel.rateLimitMbps || 0)),
      trafficMultiplier: String(trafficMultiplierToInputValue(tunnel.trafficMultiplier)).replace(/\.?0+$/, "") || "1",
    });
    setShowDialog(true);
  };

  const handleSubmit = () => {
    const name = form.name.trim();
    const entryHostIds = Array.from(new Set(form.entryHostIds.filter((id) => Number.isInteger(id) && id > 0)));
    const exitHostIds = Array.from(new Set(form.exitHostIds.filter((id) => Number.isInteger(id) && id > 0)));

    if (!name || entryHostIds.length === 0 || exitHostIds.length === 0) {
      toast.error(translateText("请填写隧道名称，并至少选择 1 台入口主机和 1 台出口主机"));
      return;
    }
    const entrySet = new Set(entryHostIds);
    if (exitHostIds.some((id) => entrySet.has(id))) {
      toast.error(translateText("入口主机和出口主机不能重叠"));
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
      mode: form.mode,
      certDomain: isRealmTunnelProtocol(form.mode) && form.mode !== "realm_tcp"
        ? (form.certDomain.trim() || null)
        : null,
      entryHostId: entryHostIds[0],
      exitHostId: exitHostIds[0],
      entryHostIds,
      exitHostIds,
      networkType: form.networkType,
      loadBalanceStrategy: form.loadBalanceStrategy,
      hopHostIds: [entryHostIds[0], exitHostIds[0]],
      entryGroupId: null,
      exitGroupId: null,
      portRangeStart,
      portRangeEnd,
      rateLimitMbps,
      trafficMultiplier,
      proxyProtocolReceive: false,
      proxyProtocolSend: false,
      proxyProtocolExitReceive: false,
      proxyProtocolExitSend: false,
      proxyProtocolVersion: 2 as const,
      blockHttp: false,
      blockSocks: false,
      blockTls: false,
    };

    if (editingId) {
      updateMutation.mutate({ id: editingId, ...payload });
    } else {
      createMutation.mutate(payload);
    }
  };

  const handleConfirmDelete = () => {
    if (!deletingTunnel) return;
    const ruleCount = Number(deleteImpactQuery.data?.forwardRuleCount || 0);
    if (ruleCount > 0 && deleteRuleAction === "migrate") {
      const targetId = Number(migrateToTunnelId);
      if (!Number.isInteger(targetId) || targetId <= 0) {
        toast.error(translateText("请选择要迁移规则的目标隧道"));
        return;
      }
      deleteMutation.mutate({ id: Number(deletingTunnel.id), migrateToTunnelId: targetId });
      return;
    }
    deleteMutation.mutate({
      id: Number(deletingTunnel.id),
      confirmRules: ruleCount > 0,
    });
  };

  const isSaving = createMutation.isPending || updateMutation.isPending;
  const forwardRuleCount = Number(deleteImpactQuery.data?.forwardRuleCount || 0);

  const renderTunnelActions = (tunnel: any, options: { includeSwitch?: boolean; centered?: boolean } = {}) => {
    if (!isAdmin) return null;
    const includeSwitch = options.includeSwitch !== false;
    return (
      <div className={cn("flex shrink-0 items-center gap-1", options.centered ? "justify-center" : "justify-end")}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          title={translateText("链路延迟")}
          aria-label={translateText("链路延迟")}
          disabled={testingId === Number(tunnel.id)}
          onClick={() => {
            testPollRunRef.current += 1;
            setTestingId(Number(tunnel.id));
            testMutation.mutate({ id: Number(tunnel.id) });
          }}
        >
          {testingId === Number(tunnel.id) ? <SpinnerGapIcon className="h-3.5 w-3.5 animate-spin" /> : <PulseIcon className="h-3.5 w-3.5" />}
        </Button>
        <LinkSpeedTestButton resourceType="tunnel" resourceId={tunnel.id} name={tunnel.name} />
        {includeSwitch && (
          <Switch
            checked={tunnel.isEnabled !== false}
            disabled={toggleMutation.isPending}
            onCheckedChange={(checked) => toggleMutation.mutate({ id: Number(tunnel.id), isEnabled: checked })}
            aria-label={tunnel.isEnabled !== false ? translateText("停用") : translateText("启用")}
          />
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          title={translateText("编辑隧道")}
          aria-label={translateText("编辑隧道")}
          onClick={() => openEditTunnel(tunnel)}
        >
          <PencilSimpleIcon className="h-3.5 w-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-kumo-subtle hover:bg-kumo-danger-tint hover:text-kumo-danger"
          title={translateText("删除隧道")}
          aria-label={translateText("删除隧道")}
          onClick={() => setDeletingTunnel(tunnel)}
        >
          <TrashIcon className="h-3.5 w-3.5" />
        </Button>
      </div>
    );
  };

  const selectedEntryHostIdSet = useMemo(() => new Set(form.entryHostIds), [form.entryHostIds]);
  const selectedExitHostIdSet = useMemo(() => new Set(form.exitHostIds), [form.exitHostIds]);
  const selectedExitPreviews = useMemo(
    () =>
      form.exitHostIds
        .map((id) => {
          const host = hostById.get(id);
          if (!host) return null;
          const resolved = resolveExitHostPreviewAddress(host, form.networkType);
          return {
            id,
            name: String(host.name || `#${id}`),
            ...resolved,
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null),
    [form.exitHostIds, form.networkType, hostById],
  );

  const tunnelLatencyTooltip = translateText(
    "入口主机至出口主机的链路延迟；规则链路延迟 = 隧道链路延迟 + 出口至目标链路延迟；内网互通节点可在编辑隧道中选择「内网优先」",
  );

  const renderLatencyLabel = (label: string) => (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className="inline-flex items-center justify-center gap-1 min-w-0 max-w-full cursor-help rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          aria-label={tunnelLatencyTooltip}
        >
          <span className="truncate">{label}</span>
          <InfoIcon className="h-3.5 w-3.5 shrink-0 opacity-75" aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-72 text-xs leading-relaxed">
        {tunnelLatencyTooltip}
      </TooltipContent>
    </Tooltip>
  );

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold sm:text-2xl">{translateText("隧道管理")}</h1>
          <p className="mt-1 text-xs text-muted-foreground">
            {isAdmin
              ? (activeSection === "tunnels"
                ? translateText("管理入口主机与出口主机之间的 GOST / Realm 转发隧道")
                : translateText("管理端口转发入口主机与转发工具"))
              : (activeSection === "tunnels"
                ? translateText("查看管理员为您分配的可用隧道转发")
                : translateText("查看管理员为您分配的可用端口转发"))}
          </p>
        </div>

        <div className="responsive-actions pearl-toolbar flex flex-wrap items-center gap-2 sm:justify-end">
          <HostViewSelect value={viewMode} onChange={handleViewModeChange} />
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            onClick={() => {
              void sectionCountsQuery.refetch();
              if (activeSection === "tunnels") void tunnelPageQuery.refetch();
              else void utils.forwardGroups.listPage.invalidate();
            }}
          >
            <ArrowsClockwiseIcon className="h-3.5 w-3.5" />
            <span>{translateText("刷新")}</span>
          </Button>
          {isAdmin && (
            <Button
              size="sm"
              className="gap-1.5"
              onClick={() => {
                if (activeSection === "tunnels") openCreateTunnel();
                else setPortCreateRequestKey((v) => v + 1);
              }}
            >
              <PlusIcon className="h-4 w-4" />
              <span>{activeSection === "tunnels" ? translateText("新建隧道转发") : translateText("新建端口转发")}</span>
            </Button>
          )}
        </div>
      </div>

      {/* 2-Tab Bar: 隧道转发 & 端口转发 + Search */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <LinkSectionTabs
          activeSection={activeSection}
          onSectionChange={setActiveSection}
          counts={{
            tunnels: sectionCountsQuery.data?.tunnels,
            ports: sectionCountsQuery.data?.ports,
          }}
        />
        <div className="relative w-full sm:w-64">
          <MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={activeSection === "tunnels" ? translateText("搜索隧道名称 / 主机 / 协议") : translateText("搜索端口转发名称 / 主机 / 工具")}
            className="h-9 pl-9 text-sm"
          />
        </div>
      </div>

      {/* Section Content */}
      {activeSection === "ports" ? (
        <ForwardGroupsContent
          mode="port"
          embedded
          viewMode={viewMode}
          onViewModeChange={handleViewModeChange}
          hideHeaderActions
          createRequestKey={portCreateRequestKey}
          searchQuery={searchQuery}
        />
      ) : tunnelPageQuery.isLoading && items.length === 0 ? (
        <DataSectionLoading label={translateText("正在加载隧道转发列表...")} />
      ) : tunnelPageQuery.isError ? (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <p className="text-sm font-medium text-destructive">{tunnelPageQuery.error?.message || translateText("加载隧道列表失败")}</p>
            <Button variant="outline" size="sm" onClick={() => void tunnelPageQuery.refetch()}>{translateText("重试")}</Button>
          </CardContent>
        </Card>
      ) : items.length === 0 ? (
        <Card className="border-dashed border-kumo-line bg-kumo-recessed/60">
          <CardContent className="flex flex-col items-center justify-center gap-3 py-14 text-center">
            <GraphIcon className="h-10 w-10 text-muted-foreground/50" />
            <div className="space-y-1">
              <p className="text-sm font-medium">{normalizedSearch ? translateText("没有匹配的隧道") : translateText("暂无隧道转发")}</p>
              <p className="text-xs text-muted-foreground">
                {normalizedSearch
                  ? translateText("请尝试更换搜索关键字")
                  : isAdmin
                    ? translateText("选择入口主机与出口主机即可建立 GOST / Realm 转发隧道")
                    : translateText("管理员暂未为您分配可用的隧道转发")}
              </p>
            </div>
            {isAdmin && !normalizedSearch && (
              <Button size="sm" className="mt-1 gap-1.5" onClick={openCreateTunnel}>
                <PlusIcon className="h-4 w-4" />
                {translateText("新建隧道转发")}
              </Button>
            )}
          </CardContent>
        </Card>
      ) : viewMode === "table" ? (
          <Table floatingScrollbar ref={tunnelTableRef} className="table-fixed" style={{
            ...Object.fromEntries(effectiveTunnelColumns.map((col) => [`--list-col-${col.id}`, `${col.width}px`])),
            width: `max(100%, calc(${[...(sortingEnabled ? ["32px"] : []), ...effectiveTunnelColumns.map((col) => `var(--list-col-${col.id})`)].join(" + ")}))`,
          } as CSSProperties}>
            <colgroup>
              {sortingEnabled && <col className="w-8" />}
              {effectiveTunnelColumns.map((col) => (
                <col
                  key={col.id}
                  data-autofit-col={col.id}
                  style={{ width: col.id === effectiveTunnelColumns.at(-1)?.id ? undefined : `var(--list-col-${col.id})` }}
                />
              ))}
            </colgroup>
            <TableHeader>
              <TableRow>
                {sortingEnabled && <TableHead className="w-8 px-1" />}
                {effectiveTunnelColumns.map((col) => (
                  <TableHead
                    key={col.id}
                    data-col-id={col.id}
                    className="relative overflow-hidden whitespace-nowrap select-none"
                  >
                    {col.id === "latency" ? (
                      <div className="flex min-w-0 items-center justify-center">
                        {renderLatencyLabel(translateText(col.label))}
                      </div>
                    ) : (
                      <span className="block truncate" title={translateText(col.label)}>{translateText(col.label)}</span>
                    )}
                    <ColumnResizeHandle
                      column={col}
                      onResize={(width) => tunnelLayout.setColumnWidth(col.id, width)}
                      onReset={() => tunnelLayout.resetColumnWidth(col.id)}
                    />
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <SortableReorderContext sortable={sortable} strategy="vertical">
              <TableBody>
                {items.map((tunnel) => {
                  const entryHostsList: any[] = Array.isArray(tunnel.entryHosts) && tunnel.entryHosts.length > 0
                    ? tunnel.entryHosts
                    : [hostById.get(Number(tunnel.entryHostId)) || tunnel.entryHost].filter(Boolean);
                  const exitHostsList: any[] = Array.isArray(tunnel.exitHosts) && tunnel.exitHosts.length > 0
                    ? tunnel.exitHosts
                    : [hostById.get(Number(tunnel.exitHostId)) || tunnel.exitHost].filter(Boolean);
                  const entryHost = entryHostsList[0];
                  const exitHost = exitHostsList[0];
                  const entryLabel = entryHost?.name || tunnelEndpointName(tunnel, "entry", hosts as any[]);
                  const exitLabel = exitHost?.name || tunnelEndpointName(tunnel, "exit", hosts as any[]);
                  const routeTitle = `${entryLabel}${entryHostsList.length > 1 ? ` +${entryHostsList.length - 1}` : ""} → ${exitLabel}${exitHostsList.length > 1 ? ` +${exitHostsList.length - 1}` : ""}`;
                  const proto = normalizeGostProtocol(tunnel.mode);
                  const engineLabel = getTunnelEngineByMode(proto) === "realm" ? "Realm" : "GOST";
                  const shortProtoLabel = formatTunnelProtocolShort(proto);
                  const portRangeText = formatEffectivePortRange(tunnel, entryHostsList);
                  const limitsText = `${Number(tunnel.rateLimitMbps || 0) > 0 ? `${tunnel.rateLimitMbps} Mbps` : translateText("不限速")} · ${formatTrafficMultiplier(tunnel.trafficMultiplier)}`;
                  const hasEffectivePrivateDialAddress = Array.isArray(tunnel.effectiveDialAddresses) && tunnel.effectiveDialAddresses.some((d: any) => d?.isPrivate);
                  const opStatus = resolveTunnelOperationalStatus({
                    isEnabled: tunnel.isEnabled !== false,
                    entryHosts: entryHostsList,
                    exitHosts: exitHostsList,
                    latestLatencyMs: tunnel.latestLatencyMs,
                    latestLatencyIsTimeout: !!tunnel.latestLatencyIsTimeout,
                    lastTestStatus: tunnel.lastTestStatus,
                  });
                  return (
                    <SortableItem key={tunnel.id} id={Number(tunnel.id)} itemKind="row" disabled={!sortingEnabled}>
                      {({ itemProps, handleProps, isDragging }) => (
                        <TableRow {...itemProps} className={cn("group/sortable", isDragging && "opacity-60")}>
                          {sortingEnabled && (
                            <TableCell className="w-8 px-1">
                              <SortableDragHandle dragHandleProps={handleProps} />
                            </TableCell>
                          )}
                          <TableCell className="overflow-hidden font-medium">
                            <div className="min-w-0 truncate whitespace-nowrap" title={tunnel.name}>{tunnel.name}</div>
                          </TableCell>
                          <TableCell className="overflow-hidden">
                            <div className="flex min-w-0 items-center justify-center gap-1.5 whitespace-nowrap text-xs" title={routeTitle}>
                              <span className="inline-flex min-w-0 items-center gap-1">
                                <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", entryHostsList.some((h) => h?.isOnline) ? "bg-emerald-500" : "bg-destructive")} />
                                <span className="min-w-0 truncate">{entryLabel}</span>
                                {entryHostsList.length > 1 && (
                                  <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[10px] font-normal">+{entryHostsList.length - 1}</Badge>
                                )}
                              </span>
                              <ArrowRightIcon className="h-3 w-3 shrink-0 text-muted-foreground" />
                              <span className="inline-flex min-w-0 items-center gap-1">
                                <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", exitHostsList.some((h) => h?.isOnline) ? "bg-emerald-500" : "bg-destructive")} />
                                <span className="min-w-0 truncate">{exitLabel}</span>
                                {exitHostsList.length > 1 && (
                                  <Badge variant="secondary" className="h-4 shrink-0 px-1 text-[10px] font-normal">+{exitHostsList.length - 1}</Badge>
                                )}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="overflow-hidden">
                            <div className="flex min-w-0 items-center justify-center gap-1.5 overflow-hidden whitespace-nowrap">
                              <Badge variant="secondary" className="shrink-0 text-[11px] font-medium">{engineLabel}</Badge>
                              <Badge variant="outline" className="shrink-0 font-mono text-xs">{shortProtoLabel}</Badge>
                              <Badge variant="outline" className="shrink-0 text-[11px] font-normal">
                                {translateText(TUNNEL_LB_SHORT_LABELS[normalizeLoadBalanceStrategy(tunnel.loadBalanceStrategy)])}
                              </Badge>
                              {hasEffectivePrivateDialAddress && (
                                <Badge variant="outline" className="shrink-0 border-emerald-500/35 bg-emerald-500/10 text-[11px] font-normal text-emerald-700 dark:text-emerald-400">
                                  {translateText("内网优先")}
                                </Badge>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="overflow-hidden font-mono text-xs text-muted-foreground tabular-nums">
                            <span className="block min-w-0 truncate whitespace-nowrap" title={portRangeText}>{portRangeText}</span>
                          </TableCell>
                          <TableCell className="overflow-hidden text-center">
                            <div className="flex min-w-0 items-center justify-center whitespace-nowrap">
                              <LatencyRating
                                latencyMs={tunnel.latestLatencyMs}
                                isTimeout={!!tunnel.latestLatencyIsTimeout}
                                emptyText={translateText("未测试")}
                                timeoutText={translateText("超时")}
                                icon="none"
                              />
                            </div>
                          </TableCell>
                          <TableCell className="overflow-hidden text-xs text-muted-foreground tabular-nums">
                            <span className="block min-w-0 truncate whitespace-nowrap" title={limitsText}>{limitsText}</span>
                          </TableCell>
                          <TableCell className="overflow-hidden">
                            <div className="flex min-w-0 items-center justify-center gap-1.5 overflow-hidden whitespace-nowrap" title={opStatus.title}>
                              {tunnel.isEnabled !== false && (
                                <Badge variant="outline" className="shrink-0 border-emerald-500/35 text-emerald-600 dark:text-emerald-400">
                                  {translateText("已启用")}
                                </Badge>
                              )}
                              <Badge variant="outline" className={cn("shrink-0", operationalBadgeClass(opStatus.tone))}>
                                {opStatus.label}
                              </Badge>
                            </div>
                          </TableCell>
                          {isAdmin && <TableCell className="overflow-hidden whitespace-nowrap">{renderTunnelActions(tunnel, { centered: true })}</TableCell>}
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
            {items.map((tunnel) => {
              const entryHostsList: any[] = Array.isArray(tunnel.entryHosts) && tunnel.entryHosts.length > 0
                ? tunnel.entryHosts
                : [hostById.get(Number(tunnel.entryHostId)) || tunnel.entryHost].filter(Boolean);
              const exitHostsList: any[] = Array.isArray(tunnel.exitHosts) && tunnel.exitHosts.length > 0
                ? tunnel.exitHosts
                : [hostById.get(Number(tunnel.exitHostId)) || tunnel.exitHost].filter(Boolean);
              const proto = normalizeGostProtocol(tunnel.mode);
              const engineLabel = getTunnelEngineByMode(proto) === "realm" ? "Realm" : "GOST";
              const shortProtoLabel = formatTunnelProtocolShort(proto);
              const modeLabel = `${engineLabel} · ${shortProtoLabel}`;
              const portRangeText = formatEffectivePortRange(tunnel, entryHostsList);
              const routeSummary = getTunnelCardRouteSummary(tunnel, hosts as any[]);
              const entrySummaryText = entryHostsList.length > 1
                ? `${entryHostsList[0]?.name || "-"} +${entryHostsList.length - 1}`
                : (entryHostsList[0]?.name || tunnelEndpointName(tunnel, "entry", hosts as any[]));
              const exitSummaryText = exitHostsList.length > 1
                ? `${exitHostsList[0]?.name || "-"} +${exitHostsList.length - 1}`
                : (exitHostsList[0]?.name || tunnelEndpointName(tunnel, "exit", hosts as any[]));
              const cardRouteSummary = (entryHostsList.length > 1 || exitHostsList.length > 1)
                ? `${entrySummaryText} → ${exitSummaryText}`
                : routeSummary;
              const opStatus = resolveTunnelOperationalStatus({
                isEnabled: tunnel.isEnabled !== false,
                entryHosts: entryHostsList,
                exitHosts: exitHostsList,
                latestLatencyMs: tunnel.latestLatencyMs,
                latestLatencyIsTimeout: !!tunnel.latestLatencyIsTimeout,
                lastTestStatus: tunnel.lastTestStatus,
              });
              const effectiveDialByHostId = new Map<number, { address: string; isPrivate: boolean }>(
                (Array.isArray(tunnel.effectiveDialAddresses) ? tunnel.effectiveDialAddresses : [])
                  .filter((entry: any) => Number(entry?.hostId || 0) > 0 && entry?.address)
                  .map((entry: any) => [
                    Number(entry.hostId),
                    { address: String(entry.address), isPrivate: !!entry.isPrivate },
                  ]),
              );
              return (
                <SortableItem key={tunnel.id} id={Number(tunnel.id)} disabled={!sortingEnabled}>
                  {({ itemProps, handleProps, isDragging }) => (
                    <div {...itemProps}>
                      <Card interactive className={cn("group/sortable h-full border-kumo-hairline bg-kumo-base transition-colors hover:border-kumo-line", isDragging && "opacity-60 ring-2 ring-primary/40")}>
                        <CardHeader className="pb-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="pearl-icon-badge h-7 w-7 text-primary">
                                <GraphIcon className="h-3.5 w-3.5" />
                              </span>
                              {sortingEnabled && <SortableDragHandle dragHandleProps={handleProps} />}
                              <div className="min-w-0">
                                <CardTitle className="truncate text-sm font-semibold" title={tunnel.name}>{tunnel.name}</CardTitle>
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground" title={opStatus.title}>
                                  {tunnel.isEnabled !== false && (
                                    <span className="text-emerald-600 dark:text-emerald-400">
                                      {translateText("已启用")}
                                    </span>
                                  )}
                                  <Badge variant="outline" className={cn("h-4 rounded px-1.5 text-[10px] font-medium", operationalBadgeClass(opStatus.tone))}>
                                    {opStatus.label}
                                  </Badge>
                                </div>
                              </div>
                            </div>
                            {isAdmin && (
                              <Switch
                                checked={tunnel.isEnabled !== false}
                                disabled={toggleMutation.isPending}
                                onCheckedChange={(checked) => toggleMutation.mutate({ id: Number(tunnel.id), isEnabled: checked })}
                                aria-label={tunnel.isEnabled !== false ? translateText("停用") : translateText("启用")}
                                className="mt-0.5 shrink-0"
                              />
                            )}
                          </div>
                        </CardHeader>

                        <CardContent className="space-y-3 text-xs">
                          <TunnelCardRoute summary={cardRouteSummary} name={tunnel.name} mode={modeLabel}>
                            <div className="space-y-2.5 text-xs">
                              <div className="space-y-1.5 rounded-md border border-kumo-hairline bg-kumo-recessed p-3">
                                <span className="text-muted-foreground">{translateText("入口主机")} ({entryHostsList.length})</span>
                                <div className="space-y-1">
                                  {entryHostsList.map((eh: any) => (
                                    <div key={eh.id} className="flex items-center justify-between gap-2 font-medium">
                                      <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                                        <HardDrivesIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                        <span className="truncate">{eh.name}</span>
                                      </span>
                                      <span className="shrink-0 font-mono text-muted-foreground">{hostPrimaryIp(eh)}</span>
                                    </div>
                                  ))}
                                </div>
                              </div>
                              <div className="space-y-1.5 rounded-md border border-kumo-hairline bg-kumo-recessed p-3">
                                <span className="text-muted-foreground">{translateText("出口主机")} ({exitHostsList.length})</span>
                                <div className="space-y-1">
                                  {exitHostsList.map((xh: any) => (
                                    <div key={xh.id} className="flex items-center justify-between gap-2 font-medium">
                                      <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                                        <HardDrivesIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                        <span className="truncate">{xh.name}</span>
                                      </span>
                                      <span className="shrink-0 font-mono text-muted-foreground">
                                        {effectiveDialByHostId.get(Number(xh.id))?.address || hostPrimaryIp(xh)}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              </div>
                              <div className="flex items-center justify-between rounded-md border border-kumo-hairline bg-kumo-recessed p-3">
                                <span className="text-muted-foreground">{translateText("端口范围")}</span>
                                <span className="font-mono font-medium tabular-nums">{portRangeText}</span>
                              </div>
                            </div>
                          </TunnelCardRoute>

                          <div className="flex items-center justify-between text-xs">
                            <span className="text-muted-foreground">{translateText("端口范围")}</span>
                            <span className="font-mono tabular-nums text-foreground">{portRangeText}</span>
                          </div>

                          <div className="flex items-center justify-between text-xs">
                            {renderLatencyLabel(translateText("链路延迟"))}
                            <LatencyRating
                              latencyMs={tunnel.latestLatencyMs}
                              isTimeout={!!tunnel.latestLatencyIsTimeout}
                              emptyText={translateText("未测试")}
                              timeoutText={translateText("超时")}
                              icon="none"
                            />
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="secondary" className="h-5 rounded px-1.5 font-normal">
                              <GaugeIcon className="h-3 w-3" />
                              {Number(tunnel.rateLimitMbps || 0) > 0 ? `${tunnel.rateLimitMbps} Mbps` : translateText("不限速")}
                            </Badge>
                            <Badge variant="secondary" className="h-5 rounded px-1.5 font-normal">
                              {translateText("倍率 ")}{formatTrafficMultiplier(tunnel.trafficMultiplier)}
                            </Badge>
                            <Badge variant="outline" className="h-5 rounded px-1.5 text-[11px] font-normal">
                              {translateText(TUNNEL_LB_SHORT_LABELS[normalizeLoadBalanceStrategy(tunnel.loadBalanceStrategy)])}
                            </Badge>
                            {Array.isArray(tunnel.effectiveDialAddresses) && tunnel.effectiveDialAddresses.some((d: any) => d?.isPrivate) && (
                              <Badge variant="outline" className="h-5 rounded border-emerald-500/35 bg-emerald-500/10 px-1.5 text-[11px] font-normal text-emerald-700 dark:text-emerald-400">
                                {translateText("内网优先")}
                              </Badge>
                            )}
                          </div>

                          {isAdmin && (
                            <div className="flex items-center justify-end border-t border-kumo-hairline pt-2">
                              {renderTunnelActions(tunnel, { includeSwitch: false })}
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

      {activeSection === "tunnels" && (
        <PersistentPagination pagination={pagination} itemName={translateText("条")} />
      )}

      {/* Create / Edit Tunnel Dialog (GOST & Realm + Multi-Entry / Multi-Exit Host Select) */}
      {isAdmin && (
      <Dialog
        open={showDialog}
        onOpenChange={(open) => {
          setShowDialog(open);
          if (!open) {
            setEditingId(null);
            setNetworkTypeTouched(false);
          }
        }}
      >
        <DialogContent className="max-h-[88svh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{editingId ? translateText("编辑隧道转发") : translateText("新建隧道转发")}</DialogTitle>
          </DialogHeader>

          <div className="space-y-4 py-1">
            <div className="space-y-2">
              <Label>{translateText("隧道名称")}</Label>
              <Input
                placeholder={translateText("例如: 沪港 TLS 专线")}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-2">
                <Label>{translateText("隧道引擎")}</Label>
                <Select
                  value={getTunnelEngineByMode(form.mode)}
                  onValueChange={(value) => {
                    const engine = value as TunnelEngine;
                    const candidates = engine === "realm" ? REALM_TUNNEL_PROTOCOLS : GOST_TUNNEL_PROTOCOLS;
                    const firstEnabled = candidates.find((p) => isForwardProtocolEnabled(protocolSettings, p)) ?? candidates[0];
                    setForm({ ...form, mode: firstEnabled });
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="gost">GOST</SelectItem>
                    <SelectItem value="realm">Realm</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label>{translateText("转发协议")}</Label>
                <Select
                  value={form.mode}
                  onValueChange={(value) => setForm({ ...form, mode: value as TunnelProtocol })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(getTunnelEngineByMode(form.mode) === "realm" ? REALM_TUNNEL_PROTOCOLS : GOST_TUNNEL_PROTOCOLS).map((proto) => {
                      const disabled = !isForwardProtocolEnabled(protocolSettings, proto);
                      return (
                        <SelectItem key={proto} value={proto} disabled={disabled}>
                          {FORWARD_PROTOCOL_SHORT_LABELS[proto]}{disabled ? ` (${translateText("系统已禁用")})` : ""}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label>{translateText("负载策略")}</Label>
                <Select
                  value={form.loadBalanceStrategy}
                  onValueChange={(value) => setForm({ ...form, loadBalanceStrategy: normalizeLoadBalanceStrategy(value) })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {TUNNEL_LB_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value} textValue={translateText(TUNNEL_LB_SHORT_LABELS[opt.value])}>
                        {translateText(opt.label)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {isRealmTunnelProtocol(form.mode) && form.mode !== "realm_tcp" && (
              <div className="space-y-2">
                <div className="flex min-h-5 items-center justify-between gap-2">
                  <Label>{translateText("伪装域名 (SNI / Host)")}</Label>
                  <span className="text-xs text-muted-foreground">{translateText("可选，默认 www.bing.com")}</span>
                </div>
                <Input
                  placeholder="www.bing.com"
                  value={form.certDomain}
                  onChange={(e) => setForm({ ...form, certDomain: e.target.value })}
                />
              </div>
            )}

            <div className="space-y-2">
              <Label>{translateText("入口主机（可多选）")}</Label>
              <HostMultiSelect
                hosts={hosts as any[]}
                value={form.entryHostIds}
                onChange={(nextIds) => {
                  const nextSet = new Set(nextIds);
                  setForm((prev) => {
                    const nextExitHostIds = prev.exitHostIds.filter((id) => !nextSet.has(id));
                    let nextNetworkType = prev.networkType;
                    if (!editingId && !networkTypeTouched) {
                      const hasPrivateExit = nextExitHostIds.some((id) => Boolean(normalizeTunnelAddress(hostById.get(id)?.tunnelEntryIp)));
                      nextNetworkType = hasPrivateExit ? "private" : "public";
                    }
                    return {
                      ...prev,
                      entryHostIds: nextIds,
                      exitHostIds: nextExitHostIds,
                      networkType: nextNetworkType,
                    };
                  });
                }}
                disabledHostIds={selectedExitHostIdSet}
                disabledReason={translateText("已选为出口")}
                placeholder={translateText("请选择至少 1 台入口主机")}
              />
            </div>

            <div className="space-y-2">
              <Label>{translateText("出口主机（可多选）")}</Label>
              <HostMultiSelect
                hosts={hosts as any[]}
                value={form.exitHostIds}
                onChange={(nextIds) => {
                  setForm((prev) => {
                    let nextNetworkType = prev.networkType;
                    if (!editingId && !networkTypeTouched) {
                      const hasPrivateExit = nextIds.some((id) => Boolean(normalizeTunnelAddress(hostById.get(id)?.tunnelEntryIp)));
                      nextNetworkType = hasPrivateExit ? "private" : "public";
                    }
                    return { ...prev, exitHostIds: nextIds, networkType: nextNetworkType };
                  });
                }}
                disabledHostIds={selectedEntryHostIdSet}
                disabledReason={translateText("已选为入口")}
                placeholder={translateText("请选择至少 1 台出口主机")}
              />
            </div>

            {(selectedExitPreviews.some((item) => item.hasPrivateIp) || form.networkType === "private") && (
              <div className="space-y-2">
                <div className="flex min-h-5 flex-wrap items-center justify-between gap-2">
                  <Label>{translateText("连接地址")}</Label>
                  <span className="text-xs text-muted-foreground">
                    {form.networkType === "private"
                      ? translateText("优先使用出口主机的专用内网/隧道地址，未配置时回退默认入口地址")
                      : translateText("使用出口主机的默认入口地址建立隧道")}
                  </span>
                </div>
                <Select
                  value={form.networkType}
                  onValueChange={(value) => {
                    setNetworkTypeTouched(true);
                    setForm((prev) => ({ ...prev, networkType: value === "private" ? "private" : "public" }));
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="public">{translateText("默认入口地址")}</SelectItem>
                    <SelectItem value="private">{translateText("专用内网地址优先")}</SelectItem>
                  </SelectContent>
                </Select>
                {selectedExitPreviews.length > 0 && (
                  <div className="space-y-1.5 rounded-md border border-kumo-hairline bg-kumo-recessed/70 px-3 py-2 text-xs">
                    {selectedExitPreviews.map((item) => (
                      <div key={item.id} className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium text-foreground">{item.name}</span>
                        <span
                          className={cn(
                            "shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px]",
                            item.isPrivate
                              ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                              : "border border-kumo-hairline bg-kumo-base text-muted-foreground",
                          )}
                        >
                          {item.isPrivate
                            ? translateText("内网: {0}", [item.address])
                            : translateText("入口: {0}", [item.address])}
                        </span>
                      </div>
                    ))}
                    {form.networkType === "private" && selectedExitPreviews.some((item) => !item.hasPrivateIp) && (
                      <p className="text-[11px] text-amber-600 dark:text-amber-400">
                        {translateText("部分出口主机未配置专用内网地址，将自动回退使用默认入口地址。")}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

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
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setShowDialog(false)} disabled={isSaving}>
              {translateText("取消")}
            </Button>
            <Button onClick={handleSubmit} disabled={isSaving}>
              {isSaving && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}
              {editingId ? translateText("保存") : translateText("创建隧道")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}

      {/* Delete Tunnel Modal with Inline Rule Migration */}
      {isAdmin && (
      <Dialog open={!!deletingTunnel} onOpenChange={(open) => { if (!open && !deleteMutation.isPending) setDeletingTunnel(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{translateText("删除隧道")}{deletingTunnel ? ` · ${deletingTunnel.name}` : ""}</DialogTitle>
            <DialogDescription>
              {translateText("删除前将检查此隧道上的关联转发规则，支持直接迁移至其他隧道或一并删除。")}
            </DialogDescription>
          </DialogHeader>

          {deleteImpactQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
              <SpinnerGapIcon className="h-4 w-4 animate-spin" />
              <span>{translateText("正在检查关联规则...")}</span>
            </div>
          ) : deleteImpactQuery.isError ? (
            <div role="alert" className="space-y-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
              <p className="break-words">
                {translateErrorNotificationText(deleteImpactQuery.error?.message || "获取隧道关联规则失败，请重试")}
              </p>
              <Button type="button" size="sm" variant="outline" disabled={deleteImpactQuery.isFetching} onClick={() => void deleteImpactQuery.refetch()}>
                {translateText("重新检查")}
              </Button>
            </div>
          ) : forwardRuleCount > 0 ? (
            <div className="space-y-3 text-sm">
              <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-amber-500">
                {translateText("当前隧道关联了 {0} 条转发规则，请选择处理方式：", [forwardRuleCount])}
              </p>

              <div className="space-y-2">
                <label
                  className={cn(
                    "flex cursor-pointer items-start gap-2.5 rounded-md border p-3 transition-colors",
                    deleteRuleAction === "migrate" ? "border-primary bg-primary/5" : "border-kumo-hairline bg-kumo-recessed",
                    !migrationTargetOptionsQuery.isLoading && migrationTargets.length === 0 && "cursor-not-allowed opacity-55",
                  )}
                >
                  <input
                    type="radio"
                    name="tunnel-delete-rule-action"
                    checked={deleteRuleAction === "migrate"}
                    disabled={!migrationTargetOptionsQuery.isLoading && migrationTargets.length === 0}
                    onChange={() => {
                      deleteRuleActionUserSelectedRef.current = true;
                      setDeleteRuleAction("migrate");
                    }}
                    className="mt-1"
                  />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="font-medium">{translateText("将关联规则迁移至其他隧道")}</div>
                    <p className="text-xs text-muted-foreground">
                      {migrationTargetOptionsQuery.isLoading
                        ? translateText("读取中...")
                        : migrationTargets.length > 0
                          ? translateText("保留入口端口，自动在目标隧道重新分配出口端口并同步下发。")
                          : translateText("当前没有其他可用的启用隧道，无法迁移。")}
                    </p>
                    {deleteRuleAction === "migrate" && migrationTargets.length > 0 && (
                      <Select value={migrateToTunnelId} onValueChange={setMigrateToTunnelId}>
                        <SelectTrigger className="h-8 text-xs">
                          <SelectValue placeholder={translateText("选择目标隧道")} />
                        </SelectTrigger>
                        <SelectContent>
                          {migrationTargets.map((target) => (
                            <SelectItem key={target.id} value={String(target.id)}>
                              {target.name} ({getTunnelCardRouteSummary(target, hosts as any[])})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </div>
                </label>

                <label
                  className={cn(
                    "flex cursor-pointer items-start gap-2.5 rounded-md border p-3 transition-colors",
                    deleteRuleAction === "delete" ? "border-destructive bg-destructive/5" : "border-kumo-hairline bg-kumo-recessed",
                  )}
                >
                  <input
                    type="radio"
                    name="tunnel-delete-rule-action"
                    checked={deleteRuleAction === "delete"}
                    onChange={() => {
                      deleteRuleActionUserSelectedRef.current = true;
                      setDeleteRuleAction("delete");
                    }}
                    className="mt-1"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="font-medium text-destructive">{translateText("连同关联规则一并删除")}</div>
                    <p className="text-xs text-muted-foreground">
                      {translateText("删除该隧道及其名下全部 {0} 条转发规则，此操作不可撤销。", [forwardRuleCount])}
                    </p>
                  </div>
                </label>
              </div>
            </div>
          ) : (
            <p className="text-sm">{translateText("该隧道当前没有关联转发规则，确定要删除吗？")}</p>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setDeletingTunnel(null)} disabled={deleteMutation.isPending}>
              {translateText("取消")}
            </Button>
            <Button
              variant={forwardRuleCount > 0 && deleteRuleAction === "migrate" ? "default" : "destructive"}
              disabled={
                deleteMutation.isPending
                || deleteImpactQuery.isFetching
                || deleteImpactQuery.isError
                || !deleteImpactQuery.data
                || (forwardRuleCount > 0 && deleteRuleAction === "migrate" && (migrationTargetOptionsQuery.isLoading || !migrateToTunnelId))
              }
              onClick={handleConfirmDelete}
            >
              {deleteMutation.isPending && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}
              {forwardRuleCount > 0 && deleteRuleAction === "migrate"
                ? translateText("迁移规则并删除隧道")
                : translateText("确认删除")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}
    </div>
  );
}

export default function Tunnels() {
  return (
    <DashboardLayout>
      <TunnelsContent />
    </DashboardLayout>
  );
}
