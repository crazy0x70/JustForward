import { getFormatLocale, t as translateText } from "@/i18n";
import { translateErrorNotificationText } from "@/i18n/messages";
import { useAuth } from "@/_core/hooks/useAuth";
import AnimatedStatValue from "@/components/AnimatedStatValue";
import AutoAnimateContainer from "@/components/AutoAnimateContainer";
import ColumnResizeHandle from "@/components/ColumnResizeHandle";
import DashboardLayout from "@/components/DashboardLayout";
import DatePickerInput, { formatDateInputValue, parseDateInputValue } from "@/components/DatePickerInput";
import { PersistentPagination, usePersistentPageRequest, useServerPagination } from "@/components/PersistentPagination";
import { AvatarPicker } from "@/components/AvatarPicker";
import { UserAvatar } from "@/components/UserAvatar";
import { migrateLegacyAvatarValue } from "@/lib/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { HelpDetails } from "@/components/ui/help-details";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { OptimisticSwitch, Switch } from "@/components/ui/switch";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import DataSectionLoading from "@/components/DataSectionLoading";
import { useAutoFitTableColumns } from "@/hooks/useAutoFitTableColumns";
import { useLocalTableLayout } from "@/hooks/useLocalTableLayout";
import { pollingInterval } from "@/lib/polling";
import { formatBytesInGB as formatBytes } from "@/lib/formatBytes";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { getTunnelRouteText } from "@/lib/tunnelDisplay";
import { buildUserRuleLimitBadges } from "@/lib/userRuleLimits";
import { trpc } from "@/lib/trpc";
import {
  ArrowCounterClockwiseIcon, ArrowLineDownIcon, ArrowLineUpIcon, ArrowsLeftRightIcon, CalendarDotsIcon, DatabaseIcon,
  DotsThreeIcon, GaugeIcon, HardDrivesIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, ShieldIcon, TrashIcon,
  UserIcon, UsersIcon, XCircleIcon,
} from "@phosphor-icons/react";
import { useState, useEffect, useRef, type CSSProperties, type ElementType } from "react";
import { toast } from "@/lib/localizedToast";
import { useLocation } from "wouter";
import { billingCalendarParts } from "@shared/billingTime";
import { FORWARD_TYPES } from "@shared/forwardTypes";
import type { TableColumn } from "@shared/tableLayout";

type UserTableColumnId = "id" | "user" | "traffic" | "expiresAt" | "forwardSwitch" | "ruleLimits" | "status" | "actions";

const USER_TABLE_COLUMNS: readonly TableColumn<UserTableColumnId>[] = [
  { id: "id", label: "ID", width: 56, min: 56, max: 300, autoMax: 84 },
  { id: "user", label: "用户", width: 180, min: 120, max: 1200, autoMax: 240 },
  { id: "traffic", label: "流量使用", width: 124, min: 112, max: 1200, autoMax: 200 },
  { id: "expiresAt", label: "到期时间", width: 100, min: 88, max: 1200, autoMax: 156 },
  { id: "forwardSwitch", label: "转发总开关", width: 144, min: 96, max: 1200, autoMax: 200 },
  { id: "ruleLimits", label: "规则限制", width: 112, min: 112, max: 1200, autoMax: 240 },
  { id: "status", label: "账户状态", width: 92, min: 80, max: 1200, autoMax: 128 },
  { id: "actions", label: "操作", width: 164, min: 108, max: 1200, autoMax: 196 },
];

const parsePositiveFloat = (value: string, scale = 1) => {
  const num = parseFloat(String(value).trim());
  return isNaN(num) || num <= 0 ? 0 : Math.floor(num * scale);
};
const formatSpeedMbps = (mbps: number | string | null | undefined) => {
  const num = Number(mbps);
  return !num || isNaN(num) || num <= 0 ? translateText("不限") : `${parseFloat(num.toFixed(2))} Mbps`;
};
const formatForwardRateLimit = (inMbps: unknown, outMbps: unknown) => {
  const speed = Math.max(0, Math.floor(Number(inMbps) || 0), Math.floor(Number(outMbps) || 0));
  return speed > 0 ? translateText("上下行 {0}", [formatSpeedMbps(speed)]) : translateText("不限");
};
const userLabel = (user: any) => user?.name || user?.username || `#${user?.id}`;
const currentBillingResetDay = () => Math.min(billingCalendarParts(new Date()).day, 28);
const getUserRowMetrics = (u: any) => {
  const limit = Number(u.trafficLimit) || 0;
  const used = Number(u.trafficUsed) || 0;
  return {
    limit, used,
    pct: limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0,
    isExpired: Boolean(u.expiresAt && new Date(u.expiresAt) <= new Date()),
    isOverLimit: limit > 0 && used >= limit,
    ruleLimitBadges: buildUserRuleLimitBadges(u, translateText, formatForwardRateLimit),
  };
};

function UserStatCard({ title, value, subtitle, icon: Icon, loading, cacheKey, fallbackValue, className }: {
  title: string; value: string | number; subtitle?: string; icon: ElementType; loading?: boolean; cacheKey: string; fallbackValue?: string | number; className?: string;
}) {
  return (
    <Card hoverable className={`group relative overflow-hidden border-kumo-hairline bg-kumo-base ${className || ""}`}>
      <CardContent className="relative p-3 sm:p-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-muted-foreground">{title}</p>
            <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </div>
          <AnimatedStatValue as="p" value={value} loading={loading} cacheKey={cacheKey} fallbackValue={fallbackValue} className="break-words text-xl font-bold leading-tight tracking-tight tabular-nums sm:text-2xl" />
          {subtitle && <AnimatedStatValue as="p" value={subtitle} loading={loading} cacheKey={`${cacheKey}.subtitle`} fallbackValue="" className="break-words text-xs text-muted-foreground/80" />}
        </div>
      </CardContent>
    </Card>
  );
}

const EMPTY_CREATE_FORM = { username: "", password: "", name: "", canAddRules: true };

function UsersContent() {
  const { user: currentUser } = useAuth();
  const [, setLocation] = useLocation();
  const utils = trpc.useUtils();

  const [showCreateUser, setShowCreateUser] = useState(false);
  const [createForm, setCreateForm] = useState(EMPTY_CREATE_FORM);
  const [accountEdit, setAccountEdit] = useState<{ userId: number; label: string; username: string; displayName: string; password: string; avatar: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ open: boolean; kind: "resetTraffic" | "delete"; userId: number; userName: string } | null>(null);
  const closeConfirmAction = () => setConfirmAction((prev) => (prev ? { ...prev, open: false } : null));

  const [showTrafficSettings, setShowTrafficSettings] = useState(false);
  const [trafficUserId, setTrafficUserId] = useState<number | null>(null);
  const [trafficUserName, setTrafficUserName] = useState("");
  const [trafficForm, setTrafficForm] = useState({
    displayRemark: "", trafficLimitInput: "", gostRateLimitInInput: "", expiresAtInput: "",
    trafficAutoReset: false, trafficResetDay: 1, maxRules: 0, maxPorts: 0, maxConnections: 0, maxIPs: 0,
  });
  const [allowedTypeSet, setAllowedTypeSet] = useState<Set<string>>(() => new Set(FORWARD_TYPES));
  const [allowedHostIds, setAllowedHostIds] = useState<number[]>([]);
  const [allowedForwardGroupIds, setAllowedForwardGroupIds] = useState<number[]>([]);
  const [allowedTunnelIds, setAllowedTunnelIds] = useState<number[]>([]);
  const [permSelects, setPermSelects] = useState({ host: "", port: "", tunnel: "" });
  const [savingTrafficSettings, setSavingTrafficSettings] = useState(false);

  const { data: allHosts } = trpc.hosts.options.useQuery(undefined, { enabled: showTrafficSettings });
  const { data: allTunnels } = trpc.tunnels.options.useQuery(undefined, { enabled: showTrafficSettings });
  const { data: allForwardGroups } = trpc.forwardGroups.options.useQuery(undefined, { enabled: showTrafficSettings });
  const permQueryOpts = { enabled: showTrafficSettings && !!trafficUserId, refetchOnWindowFocus: false } as const;
  const { data: userHostPerms, isLoading: userHostPermsLoading, isError: userHostPermsError, refetch: refetchUserHostPerms } = trpc.users.getHostPermissions.useQuery({ userId: trafficUserId! }, permQueryOpts);
  const { data: userForwardGroupPerms, isLoading: userForwardGroupPermsLoading, isError: userForwardGroupPermsError, refetch: refetchUserForwardGroupPerms } = trpc.users.getForwardGroupPermissions.useQuery({ userId: trafficUserId! }, permQueryOpts);
  const { data: userTunnelPerms, isLoading: userTunnelPermsLoading, isError: userTunnelPermsError, refetch: refetchUserTunnelPerms } = trpc.users.getTunnelPermissions.useQuery({ userId: trafficUserId! }, permQueryOpts);

  const permissionDataLoading = showTrafficSettings && !!trafficUserId && (userHostPermsLoading || userForwardGroupPermsLoading || userTunnelPermsLoading);
  const permissionDataError = showTrafficSettings && !!trafficUserId && (userHostPermsError || userForwardGroupPermsError || userTunnelPermsError);
  const permissionDataReady = showTrafficSettings && !!trafficUserId && !permissionDataError && userHostPerms !== undefined && userForwardGroupPerms !== undefined && userTunnelPerms !== undefined;

  const closeTrafficSettings = () => { setShowTrafficSettings(false); setTrafficUserId(null); };
  const handleTrafficDialogOpenChange = (open: boolean) => { if (open) setShowTrafficSettings(true); else if (!savingTrafficSettings) closeTrafficSettings(); };
  const retryPermissionQueries = () => {
    if (userHostPermsError) void refetchUserHostPerms();
    if (userForwardGroupPermsError) void refetchUserForwardGroupPerms();
    if (userTunnelPermsError) void refetchUserTunnelPerms();
  };

  const { data: userSummary, isLoading: summaryLoading } = trpc.users.summary.useQuery(undefined, {
    enabled: currentUser?.role === "admin", refetchInterval: adaptivePollingInterval(pollingInterval("slow")), placeholderData: (p) => p,
  });

  const invalidateUserLists = (opts?: { options?: boolean; summary?: boolean; rules?: boolean }) => Promise.all([
    utils.users.list.invalidate(), utils.users.listPage.invalidate(),
    ...(opts?.options ? [utils.users.options.invalidate()] : []),
    ...(opts?.summary ? [utils.users.summary.invalidate()] : []),
    ...(opts?.rules ? [utils.rules.list.invalidate(), utils.rules.listPage.invalidate()] : []),
  ]);

  const updateForwardGroupPermsMutation = trpc.users.setForwardGroupPermissions.useMutation({
    onSuccess: (_, variables) => {
      utils.users.getForwardGroupPermissions.setData({ userId: variables.userId }, [...variables.forwardGroupIds]);
      void utils.users.getForwardGroupPermissions.invalidate({ userId: variables.userId });
      void invalidateUserLists({ options: true });
    },
    onError: (err) => toast.error(err.message || translateText("更新端口转发授权失败")),
  });
  const updateHostPermsMutation = trpc.users.setHostPermissions.useMutation({
    onSuccess: (_, variables) => {
      utils.users.getHostPermissions.setData({ userId: variables.userId }, [...variables.hostIds]);
      void utils.users.getHostPermissions.invalidate({ userId: variables.userId });
      void invalidateUserLists({ options: true });
    },
    onError: (err) => toast.error(err.message || translateText("更新主机授权失败")),
  });
  const updateTunnelPermsMutation = trpc.users.setTunnelPermissions.useMutation({
    onSuccess: (_, variables) => {
      utils.users.getTunnelPermissions.setData({ userId: variables.userId }, [...variables.tunnelIds]);
      void utils.users.getTunnelPermissions.invalidate({ userId: variables.userId });
      void invalidateUserLists({ options: true });
    },
    onError: (err) => toast.error(err.message || translateText("更新隧道权限失败")),
  });

  useEffect(() => { if (showTrafficSettings && trafficUserId && userHostPerms) setAllowedHostIds([...userHostPerms]); }, [showTrafficSettings, trafficUserId, userHostPerms]);
  useEffect(() => { if (showTrafficSettings && trafficUserId && userForwardGroupPerms) setAllowedForwardGroupIds([...userForwardGroupPerms]); }, [showTrafficSettings, trafficUserId, userForwardGroupPerms]);
  useEffect(() => { if (showTrafficSettings && trafficUserId && userTunnelPerms) setAllowedTunnelIds([...userTunnelPerms]); }, [showTrafficSettings, trafficUserId, userTunnelPerms]);
  useEffect(() => { if (currentUser && currentUser.role !== "admin") setLocation("/"); }, [currentUser, setLocation]);

  const userPageRequest = usePersistentPageRequest("justforward.users.page");
  const [userSearch, setUserSearch] = useState("");
  const userPageInput = { page: userPageRequest.page, pageSize: 12, search: userSearch } as const;
  const userPageQuery = trpc.users.listPage.useQuery(userPageInput, { enabled: currentUser?.role === "admin", placeholderData: (p) => p });
  const users = userPageQuery.data?.items;
  const isLoading = userPageQuery.isLoading;
  const userPagination = useServerPagination(users || [], Number(userPageQuery.data?.totalItems || 0), userPageRequest, { isReady: !isLoading && !!userPageQuery.data });
  const pagedUsers = userPagination.items;
  const adminCount = Number((userSummary as any)?.adminCount ?? (users || []).filter((u: any) => u.role === "admin").length);
  const userTableRef = useRef<HTMLTableElement | null>(null);
  const userLayout = useLocalTableLayout("justforward.users.tableLayout", USER_TABLE_COLUMNS);
  const effectiveUserColumns = useAutoFitTableColumns({
    tableRef: userTableRef, columns: userLayout.columns, userWidths: userLayout.widths, deps: [isLoading, pagedUsers, currentUser?.id],
  });

  const patchCachedUser = (userId: number, patch: Record<string, unknown>) => {
    const current = utils.users.listPage.getData(userPageInput);
    if (!current) return;
    utils.users.listPage.setData(userPageInput, {
      ...current,
      items: current.items.map((u: any) => (Number(u.id) === Number(userId) ? { ...u, ...patch } : u)),
    });
  };

  const createUserMutation = trpc.users.create.useMutation({
    onSuccess: () => {
      void invalidateUserLists({ options: true, summary: true });
      toast.success(translateText("用户创建成功"));
      setShowCreateUser(false); setCreateForm(EMPTY_CREATE_FORM);
    },
    onError: (err) => toast.error(err.message || translateText("创建用户失败")),
  });
  const resetPasswordMutation = trpc.users.resetPassword.useMutation({
    onSuccess: () => {
      void invalidateUserLists({ options: true });
      toast.success(translateText("账户信息已更新"));
      setAccountEdit(null);
    },
    onError: (err) => toast.error(err.message || translateText("更新账户信息失败")),
  });
  const deleteMutation = trpc.users.delete.useMutation({
    onSuccess: () => {
      void invalidateUserLists({ options: true, summary: true });
      toast.success(translateText("用户已删除"));
      closeConfirmAction();
    },
    onError: (err) => toast.error(err.message || translateText("删除用户失败")),
  });
  const updateTrafficMutation = trpc.users.updateTrafficSettings.useMutation({
    onSuccess: (_, v) => {
      const expiresAt = v.expiresAt ? parseDateInputValue(v.expiresAt) : null;
      patchCachedUser(v.userId, {
        displayRemark: v.displayRemark,
        manualTrafficLimit: v.trafficLimit, trafficLimit: v.trafficLimit,
        manualGostRateLimitIn: v.gostRateLimitIn, gostRateLimitIn: v.gostRateLimitIn,
        manualGostRateLimitOut: v.gostRateLimitOut, gostRateLimitOut: v.gostRateLimitOut,
        manualExpiresAt: expiresAt, expiresAt,
        trafficAutoReset: v.trafficAutoReset, trafficResetDay: v.trafficResetDay,
        manualMaxRules: v.maxRules, maxRules: v.maxRules,
        manualMaxPorts: v.maxPorts, maxPorts: v.maxPorts,
        manualMaxConnections: v.maxConnections, maxConnections: v.maxConnections,
        manualMaxIPs: v.maxIPs, maxIPs: v.maxIPs,
        allowedForwardTypes: v.allowedForwardTypes,
      });
      void invalidateUserLists();
    },
    onError: (err) => toast.error(err.message || translateText("更新流量设置失败")),
  });
  const resetTrafficMutation = trpc.users.resetTraffic.useMutation({
    onSuccess: (_, v) => {
      patchCachedUser(v.userId, { trafficUsed: 0 });
      void invalidateUserLists();
      toast.success(translateText("流量统计已重置"));
      closeConfirmAction();
    },
    onError: (err) => toast.error(err.message || translateText("重置流量失败")),
  });

  const optimisticToggleOptions = (buildPatch: (enabled: boolean) => Record<string, unknown>, enabledMsg: string, disabledMsg: string, errorMsg: string) => ({
    onMutate: async (v: { userId: number; enabled: boolean }) => {
      await utils.users.listPage.cancel(userPageInput);
      const previousUsers = utils.users.listPage.getData(userPageInput);
      patchCachedUser(v.userId, buildPatch(v.enabled));
      return { previousUsers };
    },
    onSuccess: (_: unknown, v: { userId: number; enabled: boolean }) => {
      patchCachedUser(v.userId, buildPatch(v.enabled));
      void utils.rules.list.invalidate();
      toast.success(v.enabled ? enabledMsg : disabledMsg);
    },
    onError: (err: { message?: string }, _v: unknown, context?: { previousUsers?: any }) => {
      if (context?.previousUsers) utils.users.listPage.setData(userPageInput, context.previousUsers);
      toast.error(err.message || errorMsg);
    },
    onSettled: () => invalidateUserLists({ rules: true }),
  });
  const updateForwardAccessMutation = trpc.users.setForwardAccess.useMutation(
    optimisticToggleOptions((enabled) => ({ canAddRules: enabled, manualCanAddRules: enabled }), translateText("用户转发已开启"), translateText("用户转发已关闭"), translateText("更新转发权限失败")),
  );
  const updateAccountEnabledMutation = trpc.users.setAccountEnabled.useMutation(
    optimisticToggleOptions((enabled) => ({ accountEnabled: enabled }), translateText("账户已启用"), translateText("账户已禁用，已有规则已失效"), translateText("更新账户状态失败")),
  );

  if (currentUser?.role !== "admin") return null;

  const handleCreateUser = () => {
    if (!createForm.username.trim()) { toast.error(translateText("请输入用户名")); return; }
    if (createForm.name.trim().length > 24) { toast.error(translateText("显示名称最多 24 个字符")); return; }
    if (createForm.password.length < 8) { toast.error(translateText("密码至少8个字符")); return; }
    createUserMutation.mutate({ username: createForm.username.trim(), password: createForm.password, name: createForm.name.trim() || undefined, canAddRules: createForm.canAddRules });
  };
  const handleResetPassword = () => {
    if (!accountEdit) return;
    const username = accountEdit.username.trim(), password = accountEdit.password.trim();
    if (!username) { toast.error(translateText("请输入账号")); return; }
    if (accountEdit.displayName.trim().length > 24) { toast.error(translateText("显示名称最多 24 个字符")); return; }
    if (password && password.length < 8) { toast.error(translateText("密码至少8个字符")); return; }
    resetPasswordMutation.mutate({
      userId: accountEdit.userId, username, name: accountEdit.displayName.trim() || null,
      avatar: accountEdit.avatar || migrateLegacyAvatarValue("", `user-${accountEdit.userId}`), newPassword: password || undefined,
    });
  };
  const openAccountDialog = (u: any) => setAccountEdit({
    userId: u.id, label: userLabel(u), username: u.username || "", displayName: u.name || u.username || "",
    password: "", avatar: migrateLegacyAvatarValue(u.avatar, `user-${u.id}`),
  });
  const openTrafficSettings = (u: any) => {
    if (u.role === "admin") { toast.info(translateText("管理员默认拥有全部权限，且不受流量/资源限制")); return; }
    const limitBytes = Number(u.manualTrafficLimit ?? u.trafficLimit) || 0;
    const unifiedRateLimit = Math.max(Number(u.manualGostRateLimitIn ?? u.gostRateLimitIn) || 0, Number(u.manualGostRateLimitOut ?? u.gostRateLimitOut) || 0);
    setTrafficUserId(u.id); setTrafficUserName(userLabel(u));
    setTrafficForm({
      displayRemark: String(u.displayRemark || ""),
      trafficLimitInput: limitBytes > 0 ? parseFloat((limitBytes / (1024 * 1024 * 1024)).toFixed(2)).toString() : "0",
      gostRateLimitInInput: unifiedRateLimit > 0 ? String(unifiedRateLimit) : "0",
      expiresAtInput: formatDateInputValue(u.manualExpiresAt ?? u.expiresAt),
      trafficAutoReset: !!u.trafficAutoReset, trafficResetDay: u.trafficResetDay || 1,
      maxRules: u.manualMaxRules ?? u.maxRules ?? 0, maxPorts: u.manualMaxPorts ?? u.maxPorts ?? 0,
      maxConnections: u.manualMaxConnections ?? u.maxConnections ?? 0, maxIPs: u.manualMaxIPs ?? u.maxIPs ?? 0,
    });
    const allowedRaw = u.allowedForwardTypes as string | null | undefined;
    setAllowedTypeSet(allowedRaw == null ? new Set(FORWARD_TYPES) : new Set(allowedRaw.split(",").map((s: string) => s.trim()).filter(Boolean)));
    setAllowedForwardGroupIds([]); setAllowedHostIds([]); setAllowedTunnelIds([]);
    setPermSelects({ host: "", port: "", tunnel: "" });
    setShowTrafficSettings(true);
  };

  const handleSaveTrafficSettings = async () => {
    if (!trafficUserId || savingTrafficSettings || permissionDataLoading || permissionDataError || !permissionDataReady) return;
    const targetUserId = trafficUserId;
    const allowed = FORWARD_TYPES.filter((type) => allowedTypeSet.has(type));
    const unifiedRateLimit = parsePositiveFloat(trafficForm.gostRateLimitInInput);
    setSavingTrafficSettings(true);
    try {
      await Promise.all([
        updateTrafficMutation.mutateAsync({
          userId: targetUserId,
          displayRemark: trafficForm.displayRemark.trim().slice(0, 24) || null,
          trafficLimit: parsePositiveFloat(trafficForm.trafficLimitInput, 1024 * 1024 * 1024),
          gostRateLimitIn: unifiedRateLimit, gostRateLimitOut: unifiedRateLimit,
          expiresAt: trafficForm.expiresAtInput.trim() || null,
          trafficAutoReset: trafficForm.trafficAutoReset, trafficResetDay: trafficForm.trafficResetDay,
          maxRules: trafficForm.maxRules, maxPorts: trafficForm.maxPorts, maxConnections: trafficForm.maxConnections, maxIPs: trafficForm.maxIPs,
          allowedForwardTypes: allowed.length === FORWARD_TYPES.length ? null : allowed.join(","),
        }),
        updateHostPermsMutation.mutateAsync({ userId: targetUserId, hostIds: allowedHostIds }),
        updateForwardGroupPermsMutation.mutateAsync({ userId: targetUserId, forwardGroupIds: allowedForwardGroupIds }),
        updateTunnelPermsMutation.mutateAsync({ userId: targetUserId, tunnelIds: allowedTunnelIds }),
      ]);
      toast.success(translateText("流量与权限设置已更新"));
      closeTrafficSettings();
    } catch {
      // Individual mutation onError callbacks already report the failure.
    } finally {
      setSavingTrafficSettings(false);
    }
  };

  const addPermissionId = (value: string, setIds: (updater: (prev: number[]) => number[]) => void, key: keyof typeof permSelects) => {
    const id = Number(value);
    if (!Number.isFinite(id)) return;
    setIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setPermSelects((prev) => ({ ...prev, [key]: "" }));
  };

  const tunnelRouteText = (tunnel: any) => getTunnelRouteText(tunnel, allHosts);
  const portForwardGroups = (allForwardGroups || []).filter((g: any) => String(g?.groupMode || "port") === "port");
  const partitionByIds = <T extends { id: any }>(items: T[], ids: number[]) => [
    items.filter((i) => ids.includes(Number(i.id))),
    items.filter((i) => !ids.includes(Number(i.id))),
  ] as const;
  const [selectedAllowedPortForwards, availableAllowedPortForwards] = partitionByIds(portForwardGroups, allowedForwardGroupIds);
  const [selectedAllowedHosts, availableAllowedHosts] = partitionByIds(allHosts || [], allowedHostIds);
  const [selectedAllowedTunnels, availableAllowedTunnels] = partitionByIds(allTunnels || [], allowedTunnelIds);

  const renderAccountEnabledControl = (u: any, compact = false) => {
    const enabled = u.accountEnabled !== false, isSelf = u.id === currentUser?.id;
    const title = isSelf ? translateText("不能停用当前登录账号") : translateText("{0}账号 {1}", [enabled ? translateText("停用") : translateText("启用"), u.username || ""]);
    return (
      <div className={compact ? "flex min-w-0 items-center justify-between gap-2 rounded-md border border-kumo-hairline bg-kumo-recessed px-3 py-2" : "flex items-center justify-center"}>
        {compact && <span className="min-w-0 truncate text-xs text-muted-foreground">{translateText("账户")}</span>}
        <OptimisticSwitch checked={enabled} disabled={isSelf} onCheckedChangeAsync={(checked) => updateAccountEnabledMutation.mutateAsync({ userId: u.id, enabled: checked })} className="shrink-0" title={title} aria-label={title} />
      </div>
    );
  };

  const renderUserMoreMenu = (u: any, triggerClassName = "h-8 px-2") => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className={triggerClassName} title={translateText("更多操作")}>
          <DotsThreeIcon className="h-4 w-4" /><span className="text-xs">{translateText("更多")}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem onSelect={() => openAccountDialog(u)}><UserIcon /><span>{translateText("账户信息")}</span></DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setConfirmAction({ open: true, kind: "resetTraffic", userId: u.id, userName: userLabel(u) })}><ArrowCounterClockwiseIcon /><span>{translateText("重置流量统计")}</span></DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={u.id === currentUser?.id} onSelect={() => { if (u.id !== currentUser?.id) setConfirmAction({ open: true, kind: "delete", userId: u.id, userName: userLabel(u) }); }} variant="destructive">
          <TrashIcon /><span>{translateText("删除用户")}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const confirmPending = confirmAction?.kind === "delete" ? deleteMutation.isPending : resetTrafficMutation.isPending;

  return (
    <div className="space-y-6">
      <div className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0"><h1 className="text-xl sm:text-2xl font-bold tracking-tight">{translateText("用户管理")}</h1></div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => setShowCreateUser(true)}><PlusIcon className="h-4 w-4" />{translateText("添加用户")}</Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        {[
          { title: translateText("用户总数"), value: userSummary?.totalUsers ?? userPageQuery.data?.totalItems ?? 0, subtitle: translateText("{0} 个管理员", [adminCount]), icon: UsersIcon, loading: summaryLoading || isLoading, cacheKey: "users.summary.totalUsers", fallbackValue: 0 },
          { title: translateText("转发规则"), value: userSummary?.totalRules ?? 0, subtitle: translateText("{0} 条已启用", [userSummary?.activeRules ?? 0]), icon: ArrowsLeftRightIcon, loading: summaryLoading, cacheKey: "users.summary.totalRules", fallbackValue: 0 },
          { title: translateText("入向流量"), value: formatBytes(userSummary?.totalTrafficIn ?? 0), subtitle: translateText("所有用户累计入向"), icon: ArrowLineDownIcon, loading: summaryLoading, cacheKey: "users.summary.totalTrafficIn", fallbackValue: "0 B", className: "col-span-2 sm:col-span-1" },
          { title: translateText("出向流量"), value: formatBytes(userSummary?.totalTrafficOut ?? 0), subtitle: translateText("所有用户累计出向"), icon: ArrowLineUpIcon, loading: summaryLoading, cacheKey: "users.summary.totalTrafficOut", fallbackValue: "0 B", className: "col-span-2 sm:col-span-1" },
        ].map((card) => <UserStatCard key={card.cacheKey} {...card} />)}
      </div>

      {isLoading && <DataSectionLoading className="sm:hidden" label={translateText("正在加载用户数据")} minHeight="min-h-[220px]" />}

      <div className="flex flex-col gap-2 rounded-lg border border-kumo-hairline bg-kumo-base p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-sm">
          <MagnifyingGlassIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={userSearch} onChange={(e) => { setUserSearch(e.target.value); userPageRequest.setPage(1); }} placeholder={translateText("搜索用户名 / 姓名 / 备注 / ID")} aria-label={translateText("搜索用户")} className="h-9 pl-8 pr-8 text-sm" />
          {userSearch && (
            <button type="button" aria-label={translateText("清空搜索")} className="absolute right-2 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" onClick={() => { setUserSearch(""); userPageRequest.setPage(1); }}>
              <XCircleIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {Number(userPageQuery.data?.totalItems || 0)} / {Number(userSummary?.totalUsers ?? userPageQuery.data?.totalItems ?? 0)} {translateText("个用户")}
        </span>
      </div>

      {userPageQuery.isError ? (
        <Card role="alert" className="border-destructive/40 bg-destructive/5">
          <CardContent className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <p className="text-sm font-medium text-destructive">{translateErrorNotificationText(userPageQuery.error?.message || "加载用户列表失败")}</p>
            <Button variant="outline" size="sm" onClick={() => void userPageQuery.refetch()}>{translateText("重试")}</Button>
          </CardContent>
        </Card>
      ) : (
        <>
      {!isLoading && users && users.length > 0 && (
        <AutoAnimateContainer className="space-y-3 sm:hidden">
          {pagedUsers.map((u: any) => {
            const { limit, used, pct, isExpired, isOverLimit, ruleLimitBadges } = getUserRowMetrics(u);
            return (
              <div key={u.id} className="rounded-lg border border-kumo-hairline bg-kumo-base p-3">
                <div className="flex items-start gap-3">
                  <UserAvatar user={u} className="h-10 w-10 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="min-w-0 max-w-full truncate text-sm font-semibold">{u.username || translateText("未命名")}</p>
                      <Badge variant={u.role === "admin" ? "default" : "outline"} className="h-5 px-1.5 text-[11px]">{u.role === "admin" ? translateText("管理员") : translateText("普通用户")}</Badge>
                      {u.id === currentUser?.id && <Badge variant="outline" className="h-5 px-1.5 text-[11px] text-primary">{translateText("当前")}</Badge>}
                      {u.accountEnabled === false && <Badge variant="destructive" className="h-5 px-1.5 text-[11px]">{translateText("账户禁用")}</Badge>}
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground">#{u.id}{u.displayRemark ? ` · ${u.displayRemark}` : ""}</p>
                  </div>
                </div>

                <div className="mt-3 grid gap-2">
                  <div className="rounded-md border border-kumo-hairline bg-kumo-recessed p-3">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="shrink-0 text-muted-foreground">{translateText("流量额度")}</span>
                      <span className="min-w-0 truncate text-right tabular-nums">{formatBytes(used)} / {limit > 0 ? formatBytes(limit) : translateText("不限")}</span>
                    </div>
                    {limit > 0 && <Progress value={pct} aria-label={translateText("流量额度")} className="mt-2 h-1.5" indicatorClassName={isOverLimit ? "bg-kumo-danger" : undefined} />}
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {isOverLimit && <Badge variant="destructive" className="h-5 px-1.5 text-[11px]">{translateText("超额")}</Badge>}
                      {u.trafficAutoReset && <Badge variant="outline" className="h-5 px-1.5 text-[11px]">{translateText("每月")}{u.trafficResetDay || 1}{translateText("日重置")}</Badge>}
                    </div>
                  </div>

                  <div className="min-w-0 rounded-md border border-kumo-hairline bg-kumo-recessed p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-muted-foreground">{translateText("到期时间")}</p>
                      {isExpired && <Badge variant="destructive" className="h-5 shrink-0 px-1.5 text-[11px]">{translateText("已到期")}</Badge>}
                    </div>
                    <p className={`mt-1 truncate font-medium ${isExpired ? "text-destructive" : ""}`}>
                      {u.expiresAt ? new Date(u.expiresAt).toLocaleDateString(getFormatLocale()) : translateText("永久")}
                    </p>
                  </div>

                  {ruleLimitBadges.length === 0 ? (
                    <div className="text-xs text-muted-foreground">{translateText("规则限制: ")}{translateText("无限制")}</div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      {ruleLimitBadges.map((label) => <span key={label} className="inline-flex h-6 items-center whitespace-nowrap rounded-md border border-kumo-hairline bg-kumo-recessed px-2">{label}</span>)}
                    </div>
                  )}

                  <div className="flex h-10 items-center justify-between rounded-md border border-kumo-hairline bg-kumo-recessed px-3">
                    <span className="text-xs text-muted-foreground">{translateText("转发总开关")}</span>
                    <OptimisticSwitch checked={u.role === "admin" || !!u.canAddRules} disabled={u.role === "admin"} onCheckedChangeAsync={(checked) => updateForwardAccessMutation.mutateAsync({ userId: u.id, enabled: checked })} aria-label={translateText("转发总开关")} />
                  </div>

                  <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 pt-1">
                    {renderAccountEnabledControl(u, true)}
                    <Button variant="outline" size="sm" className="h-9 px-2 text-xs" onClick={() => openTrafficSettings(u)}><PencilSimpleIcon className="h-3.5 w-3.5" />{translateText("编辑")}</Button>
                    {renderUserMoreMenu(u, "h-9 justify-center gap-1 rounded-md border border-kumo-hairline px-2 text-xs")}
                  </div>
                </div>
              </div>
            );
          })}
        </AutoAnimateContainer>
      )}

      <Card className="hidden overflow-hidden sm:block">
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-4"><DataSectionLoading label={translateText("正在加载用户数据")} /></div>
          ) : users && users.length > 0 ? (
            <Table floatingScrollbar ref={userTableRef} className="table-fixed" style={{
              ...Object.fromEntries(effectiveUserColumns.map((col) => [`--list-col-${col.id}`, `${col.width}px`])),
              width: `max(100%, calc(${effectiveUserColumns.map((col) => `var(--list-col-${col.id})`).join(" + ")}))`,
            } as CSSProperties}>
              <colgroup>
                {effectiveUserColumns.map((col) => (
                  <col key={col.id} data-autofit-col={col.id} style={{ width: col.id === effectiveUserColumns.at(-1)?.id ? undefined : `var(--list-col-${col.id})` }} />
                ))}
              </colgroup>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  {effectiveUserColumns.map((col) => (
                    <TableHead key={col.id} data-col-id={col.id} className="relative overflow-hidden whitespace-nowrap select-none">
                      <span className="block truncate" title={translateText(col.label)}>{translateText(col.label)}</span>
                      <ColumnResizeHandle column={col} onResize={(width) => userLayout.setColumnWidth(col.id, width)} onReset={() => userLayout.resetColumnWidth(col.id)} />
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <AutoAnimateContainer as={TableBody}>
                {pagedUsers.map((u: any) => {
                  const { limit, used, pct, isExpired, isOverLimit, ruleLimitBadges } = getUserRowMetrics(u);
                  return (
                    <TableRow key={u.id}>
                      <TableCell className="overflow-hidden text-center whitespace-nowrap"><span className="text-xs text-muted-foreground font-mono">#{u.id}</span></TableCell>
                      <TableCell className="overflow-hidden py-3">
                        <div className="mx-auto inline-flex max-w-full min-w-0 items-center gap-2.5 text-left">
                          <UserAvatar user={u} className="h-8 w-8 shrink-0" />
                          <div className="min-w-0 py-0.5">
                            <p className="truncate whitespace-nowrap text-sm font-medium leading-5" title={u.username || translateText("未命名")}>{u.username || translateText("未命名")}</p>
                            <div className="mt-1.5 flex min-w-0 items-center gap-1 whitespace-nowrap">
                              <Badge variant={u.role === "admin" ? "default" : "outline"} className="h-5 w-fit shrink-0 px-1.5 text-[11px] leading-4">{u.role === "admin" ? translateText("管理员") : translateText("普通用户")}</Badge>
                              {u.accountEnabled === false && <Badge variant="destructive" className="h-5 w-fit shrink-0 px-1.5 text-[11px]">{translateText("账户禁用")}</Badge>}
                              {u.id === currentUser?.id && <span className="shrink-0 text-[11px] font-medium leading-4 text-primary">{translateText("当前登录")}</span>}
                            </div>
                            {u.displayRemark && <p className="mt-0.5 truncate whitespace-nowrap text-xs text-muted-foreground" title={u.displayRemark}>{u.displayRemark}</p>}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="overflow-hidden">
                        <div className="mx-auto min-w-0 max-w-[13rem] space-y-2">
                          <div className="flex items-center justify-center gap-2">
                            <div className="flex min-w-0 items-center justify-center gap-1">
                              {isOverLimit && <Badge variant="destructive" className="h-3.5 shrink-0 px-1 py-0 text-[11px]">{translateText("超额")}</Badge>}
                              <span className="truncate whitespace-nowrap text-xs tabular-nums">{formatBytes(used)} / {limit > 0 ? formatBytes(limit) : translateText("不限")}</span>
                            </div>
                          </div>
                          {limit > 0 && <Progress value={pct} aria-label={translateText("流量使用")} className="h-1.5" indicatorClassName={isOverLimit ? "bg-kumo-danger" : undefined} />}
                        </div>
                      </TableCell>
                      <TableCell className="overflow-hidden">
                        <div className="flex min-w-0 flex-col items-center gap-1">
                          {u.expiresAt ? (
                            <>
                              <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
                                <CalendarDotsIcon className="h-3 w-3 shrink-0 text-muted-foreground" />
                                <span className={`truncate text-xs ${isExpired ? "text-destructive" : "text-muted-foreground"}`}>{new Date(u.expiresAt).toLocaleDateString(getFormatLocale())}</span>
                              </div>
                              {isExpired && <Badge variant="destructive" className="h-4 px-1.5 py-0 text-[11px]">{translateText("已到期")}</Badge>}
                            </>
                          ) : <span className="whitespace-nowrap text-xs text-muted-foreground">{translateText("不限")}</span>}
                        </div>
                      </TableCell>
                      <TableCell className="overflow-hidden text-center">
                        <div className="mx-auto flex min-w-0 max-w-full flex-col items-center gap-1">
                          <div className="flex items-center justify-center gap-2 whitespace-nowrap">
                            <OptimisticSwitch checked={u.role === "admin" || !!u.canAddRules} disabled={u.role === "admin"} onCheckedChangeAsync={(checked) => updateForwardAccessMutation.mutateAsync({ userId: u.id, enabled: checked })} className="shrink-0" aria-label={translateText("转发总开关")} />
                            <Badge variant="outline" className={u.canAddRules || u.role === "admin" ? "h-5 w-fit shrink-0 whitespace-nowrap border-chart-2/30 px-2 py-0 text-[11px] text-chart-2" : "h-5 w-fit shrink-0 whitespace-nowrap border-muted-foreground/30 px-2 py-0 text-[11px] text-muted-foreground"}>
                              {u.canAddRules || u.role === "admin" ? translateText("转发启用") : translateText("转发停用")}
                            </Badge>
                          </div>
                          {u.trafficAutoReset && <span className="whitespace-nowrap text-center text-[11px] text-muted-foreground">{translateText("每月")}{u.trafficResetDay || 1}{translateText("日重置")}</span>}
                        </div>
                      </TableCell>
                      <TableCell className="overflow-hidden">
                        {ruleLimitBadges.length === 0 ? (
                          <span className="whitespace-nowrap text-xs text-muted-foreground">{translateText("无限制")}</span>
                        ) : (
                          <div className="flex min-w-0 flex-wrap items-center justify-center gap-1.5 text-[11px] leading-none text-muted-foreground">
                            {ruleLimitBadges.map((label) => <span key={label} className="inline-flex h-6 items-center whitespace-nowrap rounded-md border border-kumo-hairline bg-kumo-recessed px-2.5">{label}</span>)}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="overflow-hidden text-center"><div className="flex justify-center">{renderAccountEnabledControl(u)}</div></TableCell>
                      <TableCell className="overflow-hidden whitespace-nowrap">
                        <div className="flex items-center justify-center gap-2">
                          <Button variant="outline" size="sm" className="h-8 gap-1 px-2 text-xs" title={translateText("流量与权限")} onClick={() => openTrafficSettings(u)}>
                            <PencilSimpleIcon className="h-3.5 w-3.5" />{translateText("编辑")}
                          </Button>
                          {renderUserMoreMenu(u, "h-8 gap-1 rounded-md border border-kumo-hairline px-2 text-xs")}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </AutoAnimateContainer>
            </Table>
          ) : (
            <div className="flex flex-col items-center justify-center py-20 text-muted-foreground">
              <div className="h-16 w-16 rounded-2xl bg-muted/30 flex items-center justify-center mb-4"><UsersIcon className="h-8 w-8 opacity-40" /></div>
              <p className="text-lg font-medium">{userSearch.trim() ? translateText("没有匹配用户") : translateText("暂无其他用户")}</p>
              <p className="text-sm mt-1 text-muted-foreground/80">{userSearch.trim() ? translateText("请调整搜索条件") : translateText("点击\"添加用户\"按钮创建新用户")}</p>
            </div>
          )}
        </CardContent>
      </Card>

      {!isLoading && users && users.length > 0 && <PersistentPagination pagination={userPagination} itemName={translateText("个用户")} />}
        </>
      )}

      <Dialog open={showCreateUser} onOpenChange={setShowCreateUser}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{translateText("添加用户")}</DialogTitle>
            <DialogDescription>{translateText("创建新的普通用户账号，创建后可在权限设置中分配流量与资源。")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="create-username">{translateText("用户名")}</Label>
              <Input id="create-username" value={createForm.username} onChange={(e) => setCreateForm((p) => ({ ...p, username: e.target.value }))} placeholder={translateText("请输入登录用户名")} autoFocus />
            </div>
            <div className="space-y-2">
              <Label htmlFor="create-password">{translateText("密码")}</Label>
              <Input id="create-password" type="password" value={createForm.password} onChange={(e) => setCreateForm((p) => ({ ...p, password: e.target.value }))} placeholder={translateText("至少 8 个字符")} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="create-name">{translateText("显示名称（可选）")}</Label>
              <Input id="create-name" value={createForm.name} onChange={(e) => setCreateForm((p) => ({ ...p, name: e.target.value }))} maxLength={24} placeholder={translateText("留空默认使用用户名")} />
            </div>
            <div className="space-y-2">
              <Label>{translateText("转发总开关")}</Label>
              <div className="flex items-center justify-between rounded-lg border border-border/40 p-3">
                <div className="min-w-0 pr-3"><p className="text-xs text-muted-foreground">{translateText("关闭后不能创建或启用规则。")}</p></div>
                <Switch checked={createForm.canAddRules} onCheckedChange={(v) => setCreateForm((p) => ({ ...p, canAddRules: v }))} />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCreateUser(false)}>{translateText("取消")}</Button>
            <Button onClick={handleCreateUser} disabled={createUserMutation.isPending}>{createUserMutation.isPending ? translateText("创建中...") : translateText("创建用户")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!accountEdit} onOpenChange={(open) => { if (!open) setAccountEdit(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("账户信息")}</DialogTitle>
          <DialogDescription>{translateText("修改 \"")}{accountEdit?.label}{translateText("\" 的账号信息。")}</DialogDescription>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="reset-username">{translateText("账号")}</Label>
              <Input id="reset-username" value={accountEdit?.username || ""} onChange={(e) => setAccountEdit((p) => p && { ...p, username: e.target.value })} placeholder={translateText("请输入账号")} autoFocus />
            </div>
            <div className="space-y-2">
              <Label htmlFor="reset-display-name">{translateText("显示名称")}</Label>
              <Input id="reset-display-name" value={accountEdit?.displayName || ""} onChange={(e) => setAccountEdit((p) => p && { ...p, displayName: e.target.value })} placeholder={translateText("请输入显示名称")} maxLength={24} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="reset-password">{translateText("新密码")}</Label>
              <Input id="reset-password" type="password" value={accountEdit?.password || ""} onChange={(e) => setAccountEdit((p) => p && { ...p, password: e.target.value })} placeholder={translateText("留空不修改密码")} />
            </div>
            <div className="space-y-2">
              <Label>{translateText("用户头像")}</Label>
              <AvatarPicker value={accountEdit?.avatar || ""} onChange={(v) => setAccountEdit((p) => p && { ...p, avatar: v })} fallback={accountEdit?.userId || accountEdit?.username || ""} disabled={resetPasswordMutation.isPending} onError={(msg) => toast.error(msg)} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAccountEdit(null)}>{translateText("取消")}</Button>
            <Button onClick={handleResetPassword} disabled={resetPasswordMutation.isPending}>{resetPasswordMutation.isPending ? translateText("保存中...") : translateText("保存")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!confirmAction?.open} onOpenChange={(open) => { if (!open) closeConfirmAction(); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{confirmAction?.kind === "delete" ? translateText("删除用户") : translateText("重置流量统计")}</DialogTitle>
            <DialogDescription>
              {confirmAction?.kind === "delete"
                ? <>{translateText("确认删除用户 \"")}{confirmAction.userName}{translateText("\"？该操作不可撤销。")}</>
                : <>{translateText("确认清零 \"")}{confirmAction?.userName}{translateText("\" 当前周期的已用流量统计？")}</>}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={closeConfirmAction} disabled={confirmPending}>{translateText("取消")}</Button>
            <Button
              variant={confirmAction?.kind === "delete" ? "destructive" : "default"}
              disabled={confirmPending}
              onClick={() => {
                if (!confirmAction) return;
                if (confirmAction.kind === "delete") deleteMutation.mutate({ userId: confirmAction.userId });
                else resetTrafficMutation.mutate({ userId: confirmAction.userId });
              }}
            >
              {confirmAction?.kind === "delete"
                ? (deleteMutation.isPending ? translateText("删除中...") : translateText("确认删除"))
                : (resetTrafficMutation.isPending ? translateText("重置中...") : translateText("确认重置"))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showTrafficSettings} onOpenChange={handleTrafficDialogOpenChange}>
        <DialogContent className="sm:max-w-lg max-h-[90svh] flex flex-col">
          <DialogHeader>
            <DialogTitle>{translateText("流量与权限设置")}</DialogTitle>
            <DialogDescription>{translateText("配置 \"")}{trafficUserName}{translateText("\" 的配额、限速与转发资源授权。")}</DialogDescription>
          </DialogHeader>
          {permissionDataError && (
            <div className="flex shrink-0 items-start justify-between gap-3 rounded-lg border border-destructive/35 bg-destructive/5 px-3 py-2.5 text-xs text-destructive">
              <div className="flex items-start gap-2"><XCircleIcon className="mt-0.5 h-4 w-4 shrink-0" /><span>{translateText("读取用户授权配置失败，为避免覆盖现有授权已禁止保存，请重试。")}</span></div>
              <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2.5 text-xs" onClick={retryPermissionQueries}>{translateText("重试")}</Button>
            </div>
          )}
          <Tabs defaultValue="permission" className="flex-1 min-h-0 flex flex-col">
            <div className="shrink-0 min-w-0 overflow-x-auto pb-1">
              <TabsList className="w-max min-w-full flex-nowrap [&>[role=tab]]:shrink-0 [&>[role=tab]]:whitespace-nowrap">
                <TabsTrigger value="permission" className="gap-1.5"><ShieldIcon className="h-3.5 w-3.5" /><span>{translateText("权限")}</span></TabsTrigger>
                <TabsTrigger value="traffic" className="gap-1.5"><DatabaseIcon className="h-3.5 w-3.5" /><span>{translateText("流量")}</span></TabsTrigger>
                <TabsTrigger value="hosts" className="gap-1.5"><HardDrivesIcon className="h-3.5 w-3.5" /><span>{translateText("授权")}</span></TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="permission" className="-mx-1 mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto px-1 py-0.5">
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2 space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <Label>{translateText("用户备注")}</Label>
                    <span className="text-xs text-muted-foreground">{trafficForm.displayRemark.trim().length}/24</span>
                  </div>
                  <Input value={trafficForm.displayRemark} maxLength={24} onChange={(e) => setTrafficForm((p) => ({ ...p, displayRemark: e.target.value.slice(0, 24) }))} placeholder={translateText("可选，留空则不显示")} />
                </div>
                {([
                  { key: "maxRules", label: translateText("最大规则数"), help: translateText("0 或留空表示不限制") },
                  { key: "maxPorts", label: translateText("最大端口数"), help: translateText("0 或留空表示不限制") },
                  { key: "maxConnections", label: translateText("最大连接数"), help: translateText("按主机或隧道聚合。"), min: 0 },
                  { key: "maxIPs", label: translateText("IP 限制"), help: translateText("同时在线来源 IP 数，0 为不限。"), min: 0, extra: <HelpDetails title={translateText("限制范围")}><p>{translateText("持续至少 5 秒且双向累计流量达到 512 字节后计入，短时扫描不占名额。")}</p></HelpDetails> },
                ] as const).map((field) => (
                  <div key={field.key} className="space-y-2">
                    <Label>{field.label}</Label>
                    <Input type="number" min={"min" in field ? field.min : undefined} value={trafficForm[field.key] || ""} onChange={(e) => setTrafficForm((p) => ({ ...p, [field.key]: parseInt(e.target.value) || 0 }))} placeholder={translateText("0=不限制")} />
                    <p className="text-xs text-muted-foreground">{field.help}</p>
                    {"extra" in field && field.extra}
                  </div>
                ))}
              </div>
              <Separator />
              <div className="space-y-2">
                <Label className="text-sm font-medium">{translateText("允许使用的转发方式")}</Label>
                <p className="text-xs text-muted-foreground">{translateText("全部关闭则禁止转发。")}</p>
                <div className="grid grid-cols-[repeat(auto-fit,minmax(132px,1fr))] gap-2">
                  {FORWARD_TYPES.map((type) => (
                    <div key={type} className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed px-3 py-2.5">
                      <span className="min-w-0 truncate text-xs font-medium">{type}</span>
                      <Switch className="shrink-0" checked={allowedTypeSet.has(type)} onCheckedChange={(checked) => setAllowedTypeSet((prev) => { const next = new Set(prev); if (checked) next.add(type); else next.delete(type); return next; })} />
                    </div>
                  ))}
                </div>
              </div>
            </TabsContent>

            <TabsContent value="traffic" className="-mx-1 mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto px-1 py-0.5">
              <div className="space-y-2">
                <Label className="flex items-center gap-1.5 text-sm"><DatabaseIcon className="h-3.5 w-3.5" />{translateText("流量限额")}</Label>
                <div className="flex items-center gap-2">
                  <Input type="number" inputMode="decimal" min={0} step="0.01" value={trafficForm.trafficLimitInput} onChange={(e) => setTrafficForm((p) => ({ ...p, trafficLimitInput: e.target.value }))} placeholder="0" className="flex-1" />
                  <span className="text-sm text-muted-foreground select-none">GB</span>
                </div>
                <p className="text-xs text-muted-foreground">{translateText("单位 GB，0 表示不限。")}</p>
              </div>
              <Separator />
              <div className="space-y-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <div className="space-y-1">
                  <Label className="flex items-center gap-1.5 text-sm"><GaugeIcon className="h-3.5 w-3.5" />{translateText("转发限速")}</Label>
                  <p className="text-xs text-muted-foreground">{translateText("对端口转发和隧道入口的上下行同时生效。")}</p>
                </div>
                <div className="space-y-2">
                  <Label className="text-xs">{translateText("最大速度")}</Label>
                  <div className="flex items-center gap-2">
                    <Input type="number" inputMode="decimal" min={0} max={1000000} step="1" value={trafficForm.gostRateLimitInInput} onChange={(e) => setTrafficForm((p) => ({ ...p, gostRateLimitInInput: e.target.value }))} placeholder="0" />
                    <span translate="no" className="notranslate text-xs text-muted-foreground select-none whitespace-nowrap">Mbps</span>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{translateText("填 0 表示不限速。保存后会同时限制入站和出站。")}</p>
              </div>
              <Separator />
              <div className="space-y-2">
                <Label className="flex items-center gap-1.5 text-sm"><CalendarDotsIcon className="h-3.5 w-3.5" />{translateText("到期日期")}</Label>
                <DatePickerInput value={trafficForm.expiresAtInput} onChange={(v) => setTrafficForm((p) => ({ ...p, expiresAtInput: v }))} placeholder={translateText("永久有效")} />
                <p className="text-xs text-muted-foreground">{translateText("留空表示永久有效。")}</p>
              </div>
              <Separator />
              <div className="space-y-2">
                <div className="flex items-center justify-between rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                  <div className="min-w-0 pr-3">
                    <p className="text-sm font-medium flex items-center gap-1.5"><ArrowCounterClockwiseIcon className="h-3.5 w-3.5" />{translateText("启用月度自动重置")}</p>
                    <p className="text-xs text-muted-foreground">{translateText("每月自动清零已用流量。")}</p>
                  </div>
                  <Switch checked={trafficForm.trafficAutoReset} onCheckedChange={(checked) => setTrafficForm((p) => ({ ...p, trafficAutoReset: checked, trafficResetDay: checked ? currentBillingResetDay() : p.trafficResetDay }))} />
                </div>
                {trafficForm.trafficAutoReset && (
                  <div className="space-y-2 pt-1">
                    <Label>{translateText("重置日期（每月第几天）")}</Label>
                    <Select value={String(trafficForm.trafficResetDay)} onValueChange={(v) => setTrafficForm((p) => ({ ...p, trafficResetDay: parseInt(v) }))}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                          <SelectItem key={d} value={String(d)}>{translateText("每月 ")}{d}{translateText(" 日")}{d === currentBillingResetDay() ? translateText("（今日）") : ""}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            </TabsContent>

            <TabsContent value="hosts" className="-mx-1 mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto px-1 py-0.5">
              <p className="text-xs text-muted-foreground">{translateText("按需为用户授权可用的端口转发、隧道转发与直连主机。")}</p>
              {([
                {
                  key: "ports", title: translateText("端口转发授权"), badge: `${selectedAllowedPortForwards.length}${translateText(" 条")}`,
                  value: permSelects.port, onAdd: (v: string) => addPermissionId(v, setAllowedForwardGroupIds, "port"),
                  onRemove: (id: number) => setAllowedForwardGroupIds((p) => p.filter((x) => x !== id)),
                  available: availableAllowedPortForwards, selected: selectedAllowedPortForwards,
                  placeholder: availableAllowedPortForwards.length ? translateText("选择要授权的端口转发") : translateText("暂无可添加端口转发"),
                  emptyText: translateText("暂未授权端口转发，可从上方选择添加。"),
                  optionLabel: (g: any) => `${g.name} · ${String(g.forwardType || "-")}`,
                  renderItem: (g: any) => <div className="flex items-center gap-2 min-w-0"><span className="text-sm font-medium truncate">{g.name}</span><span className="text-[11px] text-muted-foreground font-mono truncate">{String(g.forwardType || "-")}</span></div>,
                },
                {
                  key: "tunnels", title: translateText("隧道转发授权"), badge: `${allowedTunnelIds.length}${translateText(" 条")}`,
                  value: permSelects.tunnel, onAdd: (v: string) => addPermissionId(v, setAllowedTunnelIds, "tunnel"),
                  onRemove: (id: number) => setAllowedTunnelIds((p) => p.filter((x) => x !== id)),
                  available: availableAllowedTunnels, selected: selectedAllowedTunnels,
                  placeholder: availableAllowedTunnels.length ? translateText("选择要授权的隧道") : translateText("暂无可添加隧道"),
                  emptyText: translateText("暂未授权隧道，可从上方选择添加。"),
                  optionLabel: (t: any) => `${t.name} · ${tunnelRouteText(t)}`,
                  renderItem: (t: any) => <div className="min-w-0"><div className="flex items-center gap-2"><span className="text-sm font-medium truncate">{t.name}</span><Badge variant="outline" className="text-[11px] px-1.5 py-0">{String(t.mode || "tls")}</Badge></div><p className="text-[11px] text-muted-foreground truncate">{tunnelRouteText(t)}</p></div>,
                },
                {
                  key: "hosts", title: translateText("主机授权"), description: translateText("授权后该用户可在转发规则中使用所选主机创建直连转发。"), badge: `${allowedHostIds.length}${translateText(" 台")}`,
                  value: permSelects.host, onAdd: (v: string) => addPermissionId(v, setAllowedHostIds, "host"),
                  onRemove: (id: number) => setAllowedHostIds((p) => p.filter((x) => x !== id)),
                  available: availableAllowedHosts, selected: selectedAllowedHosts,
                  placeholder: availableAllowedHosts.length ? translateText("选择要授权的主机") : translateText("暂无可添加主机"),
                  emptyText: translateText("暂未额外授权主机。"),
                  optionLabel: (h: any) => String(h.name || h.ip || translateText("主机 #{0}", [h.id])),
                  renderItem: (h: any) => <span className="min-w-0 truncate text-sm font-medium">{String(h.name || h.ip || translateText("主机 #{0}", [h.id]))}</span>,
                },
              ]).map((section, idx) => (
                <div key={section.key} className="space-y-4">
                  {idx > 0 && <Separator />}
                  <div className="space-y-2">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <Label className="text-sm font-medium">{section.title}</Label>
                      <Badge variant="outline" className="text-[11px]">{section.badge}</Badge>
                    </div>
                    {section.description && <p className="text-xs text-muted-foreground">{section.description}</p>}
                    <Select value={section.value} onValueChange={section.onAdd} disabled={!section.available.length}>
                      <SelectTrigger className="h-9 w-full"><SelectValue placeholder={section.placeholder} /></SelectTrigger>
                      <SelectContent>
                        {section.available.map((item: any) => { const label = section.optionLabel(item); return <SelectItem key={item.id} value={String(item.id)} textValue={label}>{label}</SelectItem>; })}
                      </SelectContent>
                    </Select>
                    {section.selected.length > 0 ? (
                      <AutoAnimateContainer className="space-y-2">
                        {section.selected.map((item: any) => (
                          <div key={item.id} className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                            {section.renderItem(item)}
                            <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0" title={translateText("移除授权")} onClick={() => section.onRemove(Number(item.id))}><TrashIcon className="h-3.5 w-3.5" /></Button>
                          </div>
                        ))}
                      </AutoAnimateContainer>
                    ) : <p className="rounded-lg border border-dashed border-kumo-line px-3 py-2 text-xs text-muted-foreground">{section.emptyText}</p>}
                  </div>
                </div>
              ))}
            </TabsContent>
          </Tabs>
          <DialogFooter className="shrink-0">
            <Button variant="outline" onClick={closeTrafficSettings} disabled={savingTrafficSettings}>{translateText("取消")}</Button>
            <Button onClick={() => void handleSaveTrafficSettings()} disabled={savingTrafficSettings || permissionDataLoading || permissionDataError || !permissionDataReady}>
              {savingTrafficSettings ? translateText("保存中...") : permissionDataLoading ? translateText("权限加载中...") : permissionDataError ? translateText("权限加载失败") : translateText("保存设置")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function Users() {
  return <DashboardLayout><UsersContent /></DashboardLayout>;
}
