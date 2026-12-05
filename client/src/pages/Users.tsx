import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogFooter,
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { OptimisticSwitch, Switch } from "@/components/ui/switch";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import DataSectionLoading from "@/components/DataSectionLoading";
import { useAutoFitTableColumns } from "@/hooks/useAutoFitTableColumns";
import { useLocalTableLayout } from "@/hooks/useLocalTableLayout";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { getTunnelRouteText } from "@/lib/tunnelDisplay";
import { buildUserRuleLimitBadges } from "@/lib/userRuleLimits";
import { trpc } from "@/lib/trpc";
import {
  ArrowCounterClockwiseIcon,
  ArrowLineDownIcon,
  ArrowLineUpIcon,
  ArrowsLeftRightIcon,
  CalendarDotsIcon,
  DatabaseIcon,
  DotsThreeIcon,
  GaugeIcon,
  HardDrivesIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  PlusIcon,
  ShieldIcon,
  TrashIcon,
  UserIcon,
  UsersIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import { useState, useEffect, useRef, type CSSProperties, type ElementType } from "react";
import { toast } from "@/lib/localizedToast";
import { useLocation } from "wouter";
import { billingCalendarParts } from "@shared/billingTime";
import { FORWARD_TYPES } from "@shared/forwardTypes";
import type { TableColumn } from "@shared/tableLayout";

type UserTableColumnId = "id" | "user" | "traffic" | "expiresAt" | "forwardSwitch" | "ruleLimits" | "status" | "actions";

const USER_TABLE_COLUMNS: readonly TableColumn<UserTableColumnId>[] = [
  { id: "id", label: "ID", width: 68, min: 56, max: 300 },
  { id: "user", label: "用户", width: 220, min: 120, max: 1200 },
  { id: "traffic", label: "流量使用", width: 196, min: 112, max: 1200 },
  { id: "expiresAt", label: "到期时间", width: 128, min: 88, max: 1200 },
  { id: "forwardSwitch", label: "转发总开关", width: 156, min: 96, max: 1200 },
  { id: "ruleLimits", label: "规则限制", width: 220, min: 112, max: 1200 },
  { id: "status", label: "账户状态", width: 108, min: 80, max: 1200 },
  { id: "actions", label: "操作", width: 176, min: 108, max: 1200 },
];

function formatBytes(bytes: number | string | null | undefined): string {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "0 GB";
  const gigabytes = num / (1024 ** 3);
  return `${parseFloat(gigabytes.toFixed(2))} GB`;
}

function parseTrafficInputGB(value: string): number {
  const num = parseFloat(String(value).trim());
  if (isNaN(num) || num <= 0) return 0;
  return Math.floor(num * 1024 * 1024 * 1024);
}

function parseSpeedInputMbps(value: string): number {
  const num = parseFloat(String(value).trim());
  if (isNaN(num) || num <= 0) return 0;
  return Math.floor(num);
}

function formatSpeedMbps(mbps: number | string | null | undefined): string {
  const num = Number(mbps);
  if (!num || isNaN(num) || num <= 0) return translateText("不限");
  return `${parseFloat(num.toFixed(2))} Mbps`;
}

function formatForwardRateLimit(inMbps: unknown, outMbps: unknown): string {
  const speed = Math.max(0, Math.floor(Number(inMbps) || 0), Math.floor(Number(outMbps) || 0));
  return speed > 0 ? translateText("上下行 {0}", [formatSpeedMbps(speed)]) : translateText("不限");
}

function userLabel(user: any) {
  return user?.name || user?.username || `#${user?.id}`;
}

function currentBillingResetDay() {
  return Math.min(billingCalendarParts(new Date()).day, 28);
}

function UserStatCard({
  title,
  value,
  subtitle,
  icon: Icon,
  loading,
  cacheKey,
  fallbackValue,
  className,
}: {
  title: string;
  value: string | number;
  subtitle?: string;
  icon: ElementType;
  loading?: boolean;
  cacheKey: string;
  fallbackValue?: string | number;
  className?: string;
}) {
  return (
    <Card hoverable className={`group relative overflow-hidden border-kumo-hairline bg-kumo-base ${className || ""}`}>
      <CardContent className="relative p-3 sm:p-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-muted-foreground">{title}</p>
            <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </div>
          <AnimatedStatValue
            as="p"
            value={value}
            loading={loading}
            cacheKey={cacheKey}
            fallbackValue={fallbackValue}
            className="break-words text-xl font-bold leading-tight tracking-tight tabular-nums sm:text-2xl"
          />
          {subtitle && (
            <AnimatedStatValue
              as="p"
              value={subtitle}
              loading={loading}
              cacheKey={`${cacheKey}.subtitle`}
              fallbackValue=""
              className="break-words text-xs text-muted-foreground/80"
            />
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function UsersContent() {
  const { user: currentUser } = useAuth();
  const [, setLocation] = useLocation();
  const utils = trpc.useUtils();

  // Create user dialog
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [newUsername, setNewUsername] = useState("");
  const [newUserPassword, setNewUserPassword] = useState("");
  const [newUserName, setNewUserName] = useState("");
  const [newCanAddRules, setNewCanAddRules] = useState(true);

  // Account info / reset password dialog
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [resetUserId, setResetUserId] = useState<number | null>(null);
  const [resetUserName, setResetUserName] = useState("");
  const [resetUsernameInput, setResetUsernameInput] = useState("");
  const [resetDisplayNameInput, setResetDisplayNameInput] = useState("");
  const [resetNewPassword, setResetNewPassword] = useState("");
  const [resetAvatarInput, setResetAvatarInput] = useState("");

  // Confirm dialogs
  const [showResetTraffic, setShowResetTraffic] = useState(false);
  const [resetTrafficUserId, setResetTrafficUserId] = useState<number | null>(null);
  const [resetTrafficUserName, setResetTrafficUserName] = useState("");
  const [deleteUserId, setDeleteUserId] = useState<number | null>(null);
  const [deleteUserName, setDeleteUserName] = useState("");
  const [showDeleteUser, setShowDeleteUser] = useState(false);

  // Traffic & permission settings dialog
  const [showTrafficSettings, setShowTrafficSettings] = useState(false);
  const [trafficUserId, setTrafficUserId] = useState<number | null>(null);
  const [trafficUserName, setTrafficUserName] = useState("");
  const [trafficDisplayRemark, setTrafficDisplayRemark] = useState("");
  const [trafficLimitInput, setTrafficLimitInput] = useState("");
  const [gostRateLimitInInput, setGostRateLimitInInput] = useState("");
  const [expiresAtInput, setExpiresAtInput] = useState("");
  const [trafficAutoReset, setTrafficAutoReset] = useState(false);
  const [trafficResetDay, setTrafficResetDay] = useState(1);
  const [maxRules, setMaxRules] = useState(0);
  const [maxPorts, setMaxPorts] = useState(0);
  const [maxConnections, setMaxConnections] = useState(0);
  const [maxIPs, setMaxIPs] = useState(0);
  const [allowIptables, setAllowIptables] = useState(true);
  const [allowNftables, setAllowNftables] = useState(true);
  const [allowRealm, setAllowRealm] = useState(true);
  const [allowSocat, setAllowSocat] = useState(true);
  const [allowGost, setAllowGost] = useState(true);

  // Manual permissions: Host (Looking Glass), Port Forwards, Tunnels
  const [allowedHostIds, setAllowedHostIds] = useState<number[]>([]);
  const [allowedForwardGroupIds, setAllowedForwardGroupIds] = useState<number[]>([]);
  const [allowedTunnelIds, setAllowedTunnelIds] = useState<number[]>([]);
  const [addAllowedHostId, setAddAllowedHostId] = useState("");
  const [addAllowedPortForwardId, setAddAllowedPortForwardId] = useState("");
  const [addAllowedTunnelId, setAddAllowedTunnelId] = useState("");

  const { data: allHosts } = trpc.hosts.options.useQuery(undefined, { enabled: showTrafficSettings });
  const { data: allTunnels } = trpc.tunnels.options.useQuery(undefined, { enabled: showTrafficSettings });
  const { data: allForwardGroups } = trpc.forwardGroups.options.useQuery(undefined, { enabled: showTrafficSettings });
  const { data: userHostPerms, isLoading: userHostPermsLoading } = trpc.users.getHostPermissions.useQuery(
    { userId: trafficUserId! },
    { enabled: showTrafficSettings && !!trafficUserId },
  );
  const { data: userForwardGroupPerms, isLoading: userForwardGroupPermsLoading } = trpc.users.getForwardGroupPermissions.useQuery(
    { userId: trafficUserId! },
    { enabled: showTrafficSettings && !!trafficUserId },
  );
  const { data: userTunnelPerms, isLoading: userTunnelPermsLoading } = trpc.users.getTunnelPermissions.useQuery(
    { userId: trafficUserId! },
    { enabled: showTrafficSettings && !!trafficUserId },
  );
  const permissionDataLoading = showTrafficSettings && !!trafficUserId && (
    userHostPermsLoading || userForwardGroupPermsLoading || userTunnelPermsLoading
  );

  const { data: userSummary, isLoading: summaryLoading } = trpc.users.summary.useQuery(undefined, {
    enabled: currentUser?.role === "admin",
    refetchInterval: adaptivePollingInterval(pollingInterval("slow")),
    placeholderData: (previousData) => previousData,
  });

  const updateForwardGroupPermsMutation = trpc.users.setForwardGroupPermissions.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
    },
    onError: (err) => toast.error(err.message || translateText("更新端口转发授权失败")),
  });
  const updateHostPermsMutation = trpc.users.setHostPermissions.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
    },
    onError: (err) => toast.error(err.message || translateText("更新主机授权失败")),
  });
  const updateTunnelPermsMutation = trpc.users.setTunnelPermissions.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
    },
    onError: (err) => toast.error(err.message || translateText("更新隧道权限失败")),
  });

  useEffect(() => {
    if (userHostPerms) setAllowedHostIds([...userHostPerms]);
  }, [userHostPerms]);

  useEffect(() => {
    if (userForwardGroupPerms) setAllowedForwardGroupIds([...userForwardGroupPerms]);
  }, [userForwardGroupPerms]);

  useEffect(() => {
    if (userTunnelPerms) setAllowedTunnelIds([...userTunnelPerms]);
  }, [userTunnelPerms]);

  useEffect(() => {
    if (currentUser && currentUser.role !== "admin") {
      setLocation("/");
    }
  }, [currentUser, setLocation]);

  const userPageRequest = usePersistentPageRequest("justforward.users.page");
  const [userSearch, setUserSearch] = useState("");
  const userPageInput = { page: userPageRequest.page, pageSize: 12, search: userSearch } as const;
  const userPageQuery = trpc.users.listPage.useQuery(userPageInput, {
    enabled: currentUser?.role === "admin",
    placeholderData: (previousData) => previousData,
  });
  const users = userPageQuery.data?.items;
  const isLoading = userPageQuery.isLoading;

  const userPagination = useServerPagination(users || [], Number(userPageQuery.data?.totalItems || 0), userPageRequest, {
    isReady: !isLoading && !!userPageQuery.data,
  });
  const pagedUsers = userPagination.items;
  const adminCount = Number((userSummary as any)?.adminCount ?? (users || []).filter((u: any) => u.role === "admin").length);
  const userTableRef = useRef<HTMLTableElement | null>(null);
  const userLayout = useLocalTableLayout("justforward.users.tableLayout", USER_TABLE_COLUMNS);
  const effectiveUserColumns = useAutoFitTableColumns({
    tableRef: userTableRef,
    columns: userLayout.columns,
    userWidths: userLayout.widths,
    deps: [isLoading, pagedUsers, currentUser?.id],
  });

  const patchCachedUser = (userId: number, patch: Record<string, unknown>) => {
    const current = utils.users.listPage.getData(userPageInput);
    if (!current) return;
    utils.users.listPage.setData(userPageInput, {
      ...current,
      items: current.items.map((user: any) => (Number(user.id) === Number(userId) ? { ...user, ...patch } : user)),
    });
  };

  const createUserMutation = trpc.users.create.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
      utils.users.summary.invalidate();
      toast.success(translateText("用户创建成功"));
      setShowCreateUser(false);
      setNewUsername("");
      setNewUserPassword("");
      setNewUserName("");
      setNewCanAddRules(true);
    },
    onError: (err) => toast.error(err.message || translateText("创建用户失败")),
  });

  const resetPasswordMutation = trpc.users.resetPassword.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
      toast.success(translateText("账户信息已更新"));
      setShowResetPassword(false);
      setResetUsernameInput("");
      setResetNewPassword("");
      setResetAvatarInput("");
    },
    onError: (err) => toast.error(err.message || translateText("更新账户信息失败")),
  });

  const deleteMutation = trpc.users.delete.useMutation({
    onSuccess: () => {
      utils.users.list.invalidate();
      utils.users.options.invalidate();
      utils.users.listPage.invalidate();
      utils.users.summary.invalidate();
      toast.success(translateText("用户已删除"));
      setShowDeleteUser(false);
      setDeleteUserId(null);
      setDeleteUserName("");
    },
    onError: (err) => toast.error(err.message || translateText("删除用户失败")),
  });

  const updateTrafficMutation = trpc.users.updateTrafficSettings.useMutation({
    onSuccess: (_, variables) => {
      patchCachedUser(variables.userId, {
        displayRemark: variables.displayRemark,
        manualTrafficLimit: variables.trafficLimit,
        trafficLimit: variables.trafficLimit,
        manualGostRateLimitIn: variables.gostRateLimitIn,
        manualGostRateLimitOut: variables.gostRateLimitOut,
        gostRateLimitIn: variables.gostRateLimitIn,
        gostRateLimitOut: variables.gostRateLimitOut,
        manualExpiresAt: variables.expiresAt ? parseDateInputValue(variables.expiresAt) : null,
        expiresAt: variables.expiresAt ? parseDateInputValue(variables.expiresAt) : null,
        trafficAutoReset: variables.trafficAutoReset,
        trafficResetDay: variables.trafficResetDay,
        manualMaxRules: variables.maxRules,
        maxRules: variables.maxRules,
        manualMaxPorts: variables.maxPorts,
        maxPorts: variables.maxPorts,
        manualMaxConnections: variables.maxConnections,
        maxConnections: variables.maxConnections,
        manualMaxIPs: variables.maxIPs,
        maxIPs: variables.maxIPs,
        allowedForwardTypes: variables.allowedForwardTypes,
      });
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      toast.success(translateText("流量与权限设置已更新"));
      setShowTrafficSettings(false);
    },
    onError: (err) => toast.error(err.message || translateText("更新流量设置失败")),
  });

  const resetTrafficMutation = trpc.users.resetTraffic.useMutation({
    onSuccess: (_, variables) => {
      patchCachedUser(variables.userId, { trafficUsed: 0 });
      utils.users.list.invalidate();
      utils.users.listPage.invalidate();
      toast.success(translateText("流量统计已重置"));
      setShowResetTraffic(false);
      setResetTrafficUserId(null);
      setResetTrafficUserName("");
    },
    onError: (err) => toast.error(err.message || translateText("重置流量失败")),
  });

  const updateForwardAccessMutation = trpc.users.setForwardAccess.useMutation({
    onMutate: async (variables) => {
      await utils.users.listPage.cancel(userPageInput);
      const previousUsers = utils.users.listPage.getData(userPageInput);
      patchCachedUser(variables.userId, {
        canAddRules: variables.enabled,
        manualCanAddRules: variables.enabled,
      });
      return { previousUsers };
    },
    onSuccess: (_, variables) => {
      patchCachedUser(variables.userId, {
        canAddRules: variables.enabled,
        manualCanAddRules: variables.enabled,
      });
      utils.rules.list.invalidate();
      toast.success(variables.enabled ? translateText("用户转发已开启") : translateText("用户转发已关闭"));
    },
    onError: (err, _variables, context) => {
      if (context?.previousUsers) utils.users.listPage.setData(userPageInput, context.previousUsers);
      toast.error(err.message || translateText("更新转发权限失败"));
    },
    onSettled: async () => {
      await Promise.all([
        utils.users.list.invalidate(),
        utils.users.listPage.invalidate(),
        utils.rules.list.invalidate(),
        utils.rules.listPage.invalidate(),
      ]);
    },
  });

  const updateAccountEnabledMutation = trpc.users.setAccountEnabled.useMutation({
    onMutate: async (variables) => {
      await utils.users.listPage.cancel(userPageInput);
      const previousUsers = utils.users.listPage.getData(userPageInput);
      patchCachedUser(variables.userId, { accountEnabled: variables.enabled });
      return { previousUsers };
    },
    onSuccess: (_, variables) => {
      patchCachedUser(variables.userId, { accountEnabled: variables.enabled });
      utils.rules.list.invalidate();
      toast.success(variables.enabled ? translateText("账户已启用") : translateText("账户已禁用，已有规则已失效"));
    },
    onError: (err, _variables, context) => {
      if (context?.previousUsers) utils.users.listPage.setData(userPageInput, context.previousUsers);
      toast.error(err.message || translateText("更新账户状态失败"));
    },
    onSettled: async () => {
      await Promise.all([
        utils.users.list.invalidate(),
        utils.users.listPage.invalidate(),
        utils.rules.list.invalidate(),
        utils.rules.listPage.invalidate(),
      ]);
    },
  });

  if (currentUser?.role !== "admin") return null;

  const handleCreateUser = () => {
    if (!newUsername.trim()) {
      toast.error(translateText("请输入用户名"));
      return;
    }
    if (newUserName.trim().length > 24) {
      toast.error(translateText("显示名称最多 24 个字符"));
      return;
    }
    if (newUserPassword.length < 8) {
      toast.error(translateText("密码至少8个字符"));
      return;
    }
    createUserMutation.mutate({
      username: newUsername.trim(),
      password: newUserPassword,
      name: newUserName.trim() || undefined,
      canAddRules: newCanAddRules,
    });
  };

  const handleResetPassword = () => {
    if (!resetUserId) return;
    const username = resetUsernameInput.trim();
    const password = resetNewPassword.trim();
    if (!username) {
      toast.error(translateText("请输入账号"));
      return;
    }
    if (resetDisplayNameInput.trim().length > 24) {
      toast.error(translateText("显示名称最多 24 个字符"));
      return;
    }
    if (password && password.length < 8) {
      toast.error(translateText("密码至少8个字符"));
      return;
    }
    resetPasswordMutation.mutate({
      userId: resetUserId,
      username,
      name: resetDisplayNameInput.trim() || null,
      avatar: resetAvatarInput || migrateLegacyAvatarValue("", `user-${resetUserId}`),
      newPassword: password || undefined,
    });
  };

  const handleResetTraffic = () => {
    if (!resetTrafficUserId) return;
    resetTrafficMutation.mutate({ userId: resetTrafficUserId });
  };

  const openResetTrafficDialog = (u: any) => {
    setResetTrafficUserId(u.id);
    setResetTrafficUserName(userLabel(u));
    setShowResetTraffic(true);
  };

  const openAccountDialog = (u: any) => {
    setResetUserId(u.id);
    setResetUserName(userLabel(u));
    setResetUsernameInput(u.username || "");
    setResetDisplayNameInput(u.name || u.username || "");
    setResetNewPassword("");
    setResetAvatarInput(migrateLegacyAvatarValue(u.avatar, `user-${u.id}`));
    setShowResetPassword(true);
  };

  const confirmDeleteUser = (u: any) => {
    if (u.id === currentUser?.id) return;
    setDeleteUserId(u.id);
    setDeleteUserName(userLabel(u));
    setShowDeleteUser(true);
  };

  const handleDeleteUser = () => {
    if (!deleteUserId) return;
    deleteMutation.mutate({ userId: deleteUserId });
  };

  const openTrafficSettings = (u: any) => {
    if (u.role === "admin") {
      toast.info(translateText("管理员默认拥有全部权限，且不受流量/资源限制"));
      return;
    }
    setTrafficUserId(u.id);
    setTrafficUserName(userLabel(u));
    setTrafficDisplayRemark(String(u.displayRemark || ""));
    const limitBytes = Number(u.manualTrafficLimit ?? u.trafficLimit) || 0;
    if (limitBytes > 0) {
      const gb = limitBytes / (1024 * 1024 * 1024);
      setTrafficLimitInput(parseFloat(gb.toFixed(2)).toString());
    } else {
      setTrafficLimitInput("0");
    }
    setExpiresAtInput(formatDateInputValue(u.manualExpiresAt ?? u.expiresAt));
    setTrafficAutoReset(!!u.trafficAutoReset);
    setTrafficResetDay(u.trafficResetDay || 1);
    const gostIn = Number(u.manualGostRateLimitIn ?? u.gostRateLimitIn) || 0;
    const gostOut = Number(u.manualGostRateLimitOut ?? u.gostRateLimitOut) || 0;
    const unifiedRateLimit = Math.max(gostIn, gostOut);
    setGostRateLimitInInput(unifiedRateLimit > 0 ? String(unifiedRateLimit) : "0");
    setMaxRules(u.manualMaxRules ?? u.maxRules ?? 0);
    setMaxPorts(u.manualMaxPorts ?? u.maxPorts ?? 0);
    setMaxConnections(u.manualMaxConnections ?? u.maxConnections ?? 0);
    setMaxIPs(u.manualMaxIPs ?? u.maxIPs ?? 0);

    const allowedRaw = (u.allowedForwardTypes as string | null) || "";
    if (u.allowedForwardTypes === null || u.allowedForwardTypes === undefined) {
      setAllowIptables(true); setAllowNftables(true); setAllowRealm(true); setAllowSocat(true); setAllowGost(true);
    } else {
      const set = new Set(allowedRaw.split(",").map((s: string) => s.trim()));
      setAllowIptables(set.has("iptables"));
      setAllowNftables(set.has("nftables"));
      setAllowRealm(set.has("realm"));
      setAllowSocat(set.has("socat"));
      setAllowGost(set.has("gost"));
    }
    setAllowedForwardGroupIds([]);
    setAllowedHostIds([]);
    setAllowedTunnelIds([]);
    setAddAllowedPortForwardId("");
    setAddAllowedTunnelId("");
    setAddAllowedHostId("");
    setShowTrafficSettings(true);
  };

  const handleSaveTrafficSettings = () => {
    if (!trafficUserId) return;
    const limitBytes = parseTrafficInputGB(trafficLimitInput);
    const allowed: string[] = [];
    if (allowIptables) allowed.push("iptables");
    if (allowNftables) allowed.push("nftables");
    if (allowRealm) allowed.push("realm");
    if (allowSocat) allowed.push("socat");
    if (allowGost) allowed.push("gost");
    const allowedForwardTypes = allowed.length === FORWARD_TYPES.length ? null : allowed.join(",");
    const unifiedRateLimit = parseSpeedInputMbps(gostRateLimitInInput);
    const displayRemark = trafficDisplayRemark.trim().slice(0, 24);
    const expiresAt = expiresAtInput.trim() || null;

    updateTrafficMutation.mutate({
      userId: trafficUserId,
      displayRemark: displayRemark || null,
      trafficLimit: limitBytes,
      gostRateLimitIn: unifiedRateLimit,
      gostRateLimitOut: unifiedRateLimit,
      expiresAt,
      trafficAutoReset,
      trafficResetDay,
      maxRules,
      maxPorts,
      maxConnections,
      maxIPs,
      allowedForwardTypes,
    });
    updateHostPermsMutation.mutate({
      userId: trafficUserId,
      hostIds: allowedHostIds,
    });
    updateForwardGroupPermsMutation.mutate({
      userId: trafficUserId,
      forwardGroupIds: allowedForwardGroupIds,
    });
    updateTunnelPermsMutation.mutate({
      userId: trafficUserId,
      tunnelIds: allowedTunnelIds,
    });
  };

  const addForwardGroupPermission = (value: string) => {
    const forwardGroupId = Number(value);
    if (!Number.isFinite(forwardGroupId)) return;
    setAllowedForwardGroupIds(prev => (prev.includes(forwardGroupId) ? prev : [...prev, forwardGroupId]));
    setAddAllowedPortForwardId("");
  };

  const addHostPermission = (value: string) => {
    const hostId = Number(value);
    if (!Number.isFinite(hostId)) return;
    setAllowedHostIds(prev => (prev.includes(hostId) ? prev : [...prev, hostId]));
    setAddAllowedHostId("");
  };

  const addTunnelPermission = (value: string) => {
    const tunnelId = Number(value);
    if (!Number.isFinite(tunnelId)) return;
    setAllowedTunnelIds(prev => (prev.includes(tunnelId) ? prev : [...prev, tunnelId]));
    setAddAllowedTunnelId("");
  };

  const tunnelRouteText = (tunnel: any) => getTunnelRouteText(tunnel, allHosts);
  const portForwardGroups = (allForwardGroups || []).filter((group: any) => String(group?.groupMode || "port") === "port");
  const selectedAllowedPortForwards = portForwardGroups.filter((group: any) => allowedForwardGroupIds.includes(Number(group.id)));
  const availableAllowedPortForwards = portForwardGroups.filter((group: any) => !allowedForwardGroupIds.includes(Number(group.id)));
  const selectedAllowedHosts = (allHosts || []).filter((host: any) => allowedHostIds.includes(Number(host.id)));
  const availableAllowedHosts = (allHosts || []).filter((host: any) => !allowedHostIds.includes(Number(host.id)));
  const selectedAllowedTunnels = (allTunnels || []).filter((t: any) => allowedTunnelIds.includes(Number(t.id)));
  const availableAllowedTunnels = (allTunnels || []).filter((t: any) => !allowedTunnelIds.includes(Number(t.id)));

  const renderAccountEnabledControl = (u: any, compact = false) => {
    const enabled = u.accountEnabled !== false;
    const isSelf = u.id === currentUser?.id;
    const title = isSelf
      ? translateText("不能停用当前登录账号")
      : translateText("{0}账号 {1}", [enabled ? translateText("停用") : translateText("启用"), u.username || ""]);
    return (
      <div
        className={
          compact
            ? "flex min-w-0 items-center justify-between gap-2 rounded-md border border-kumo-hairline bg-kumo-recessed px-3 py-2"
            : "flex items-center justify-center"
        }
      >
        {compact && <span className="min-w-0 truncate text-xs text-muted-foreground">{translateText("账户")}</span>}
        <OptimisticSwitch
          checked={enabled}
          disabled={isSelf}
          onCheckedChangeAsync={(checked) => updateAccountEnabledMutation.mutateAsync({ userId: u.id, enabled: checked })}
          className="shrink-0"
          title={title}
          aria-label={title}
        />
      </div>
    );
  };

  const renderUserMoreMenu = (u: any, triggerClassName = "h-8 px-2") => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className={triggerClassName} title={translateText("更多操作")}>
          <DotsThreeIcon className="h-4 w-4" />
          <span className="text-xs">{translateText("更多")}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem onSelect={() => openAccountDialog(u)}>
          <UserIcon />
          <span>{translateText("账户信息")}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => openResetTrafficDialog(u)}>
          <ArrowCounterClockwiseIcon />
          <span>{translateText("重置流量统计")}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={u.id === currentUser?.id}
          onSelect={() => confirmDeleteUser(u)}
          variant="destructive"
        >
          <TrashIcon />
          <span>{translateText("删除用户")}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className="space-y-6">
      <div className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight">{translateText("用户管理")}</h1>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => setShowCreateUser(true)}>
            <PlusIcon className="h-4 w-4" />
            {translateText("添加用户")}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <UserStatCard
          title={translateText("用户总数")}
          value={userSummary?.totalUsers ?? userPageQuery.data?.totalItems ?? 0}
          subtitle={translateText("{0} 个管理员", [adminCount])}
          icon={UsersIcon}
          loading={summaryLoading || isLoading}
          cacheKey="users.summary.totalUsers"
          fallbackValue={0}
        />
        <UserStatCard
          title={translateText("转发规则")}
          value={userSummary?.totalRules ?? 0}
          subtitle={translateText("{0} 条已启用", [userSummary?.activeRules ?? 0])}
          icon={ArrowsLeftRightIcon}
          loading={summaryLoading}
          cacheKey="users.summary.totalRules"
          fallbackValue={0}
        />
        <UserStatCard
          title={translateText("入向流量")}
          value={formatBytes(userSummary?.totalTrafficIn ?? 0)}
          subtitle={translateText("所有用户累计入向")}
          icon={ArrowLineDownIcon}
          loading={summaryLoading}
          cacheKey="users.summary.totalTrafficIn"
          fallbackValue="0 B"
          className="col-span-2 sm:col-span-1"
        />
        <UserStatCard
          title={translateText("出向流量")}
          value={formatBytes(userSummary?.totalTrafficOut ?? 0)}
          subtitle={translateText("所有用户累计出向")}
          icon={ArrowLineUpIcon}
          loading={summaryLoading}
          cacheKey="users.summary.totalTrafficOut"
          fallbackValue="0 B"
          className="col-span-2 sm:col-span-1"
        />
      </div>

      {isLoading && (
        <DataSectionLoading className="sm:hidden" label={translateText("正在加载用户数据")} minHeight="min-h-[220px]" />
      )}

      <div className="flex flex-col gap-2 rounded-lg border border-kumo-hairline bg-kumo-base p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-sm">
          <MagnifyingGlassIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={userSearch}
            onChange={(event) => {
              setUserSearch(event.target.value);
              userPageRequest.setPage(1);
            }}
            placeholder={translateText("搜索用户名 / 姓名 / 备注 / ID")}
            aria-label={translateText("搜索用户")}
            className="h-9 pl-8 pr-8 text-sm"
          />
          {userSearch && (
            <button
              type="button"
              aria-label={translateText("清空搜索")}
              className="absolute right-2 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => {
                setUserSearch("");
                userPageRequest.setPage(1);
              }}
            >
              <XCircleIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {Number(userPageQuery.data?.totalItems || 0)} / {Number(userSummary?.totalUsers ?? userPageQuery.data?.totalItems ?? 0)} {translateText("个用户")}
        </span>
      </div>

      {/* Mobile Cards */}
      {!isLoading && users && users.length > 0 && (
        <AutoAnimateContainer className="space-y-3 sm:hidden">
          {pagedUsers.map((u: any) => {
            const limit = Number(u.trafficLimit) || 0;
            const used = Number(u.trafficUsed) || 0;
            const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
            const isExpired = u.expiresAt && new Date(u.expiresAt) <= new Date();
            const isOverLimit = limit > 0 && used >= limit;
            const speedLimit = Math.max(Number(u.gostRateLimitIn) || 0, Number(u.gostRateLimitOut) || 0);

            return (
              <div key={u.id} className="rounded-lg border border-kumo-hairline bg-kumo-base p-3">
                <div className="flex items-start gap-3">
                  <UserAvatar user={u} className="h-10 w-10 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="min-w-0 max-w-full truncate text-sm font-semibold">{u.username || translateText("未命名")}</p>
                      <Badge variant={u.role === "admin" ? "default" : "outline"} className="h-5 px-1.5 text-[11px]">
                        {u.role === "admin" ? translateText("管理员") : translateText("普通用户")}
                      </Badge>
                      {u.id === currentUser?.id && (
                        <Badge variant="outline" className="h-5 px-1.5 text-[11px] text-primary">{translateText("当前")}</Badge>
                      )}
                      {u.accountEnabled === false && (
                        <Badge variant="destructive" className="h-5 px-1.5 text-[11px]">{translateText("账户禁用")}</Badge>
                      )}
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground">
                      #{u.id}{u.displayRemark ? ` · ${u.displayRemark}` : ""}
                    </p>
                  </div>
                </div>

                <div className="mt-3 grid gap-2">
                  <div className="rounded-md border border-kumo-hairline bg-kumo-recessed p-3">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="shrink-0 text-muted-foreground">{translateText("流量额度")}</span>
                      <span className="min-w-0 truncate text-right tabular-nums">
                        {formatBytes(used)} / {limit > 0 ? formatBytes(limit) : translateText("不限")}
                      </span>
                    </div>
                    {limit > 0 && (
                      <Progress value={pct} className="mt-2 h-1.5" indicatorClassName={isOverLimit ? "bg-kumo-danger" : undefined} />
                    )}
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {isOverLimit && <Badge variant="destructive" className="h-5 px-1.5 text-[11px]">{translateText("超额")}</Badge>}
                      {u.trafficAutoReset && (
                        <Badge variant="outline" className="h-5 px-1.5 text-[11px]">{translateText("每月")}{u.trafficResetDay || 1}{translateText("日重置")}</Badge>
                      )}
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

                  {(() => {
                    const ruleLimitBadges = buildUserRuleLimitBadges(u, translateText, formatForwardRateLimit);
                    if (ruleLimitBadges.length === 0) {
                      return (
                        <div className="text-xs text-muted-foreground">
                          {translateText("规则限制: ")}{translateText("无限制")}
                        </div>
                      );
                    }
                    return (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        {ruleLimitBadges.map((label) => (
                          <span key={label} className="inline-flex h-6 items-center whitespace-nowrap rounded-md border border-kumo-hairline bg-kumo-recessed px-2">{label}</span>
                        ))}
                      </div>
                    );
                  })()}

                  <div className="flex h-10 items-center justify-between rounded-md border border-kumo-hairline bg-kumo-recessed px-3">
                    <span className="text-xs text-muted-foreground">{translateText("转发总开关")}</span>
                    <OptimisticSwitch
                      checked={u.role === "admin" || !!u.canAddRules}
                      disabled={u.role === "admin"}
                      onCheckedChangeAsync={(checked) => updateForwardAccessMutation.mutateAsync({ userId: u.id, enabled: checked })}
                    />
                  </div>

                  <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 pt-1">
                    {renderAccountEnabledControl(u, true)}
                    <Button variant="outline" size="sm" className="h-9 px-2 text-xs" onClick={() => openTrafficSettings(u)}>
                      <PencilSimpleIcon className="h-3.5 w-3.5" />
                      {translateText("编辑")}
                    </Button>
                    {renderUserMoreMenu(u, "h-9 justify-center gap-1 rounded-md border border-kumo-hairline px-2 text-xs")}
                  </div>
                </div>
              </div>
            );
          })}
        </AutoAnimateContainer>
      )}

      {/* Desktop Table */}
      <Card className="hidden overflow-hidden sm:block">
        <CardContent className="p-0">
          {isLoading ? (
            <div className="p-4">
              <DataSectionLoading label={translateText("正在加载用户数据")} />
            </div>
          ) : users && users.length > 0 ? (
            <Table floatingScrollbar ref={userTableRef} className="table-fixed" style={{
              ...Object.fromEntries(effectiveUserColumns.map((col) => [`--list-col-${col.id}`, `${col.width}px`])),
              width: `max(100%, calc(${effectiveUserColumns.map((col) => `var(--list-col-${col.id})`).join(" + ")}))`,
            } as CSSProperties}>
              <colgroup>
                {effectiveUserColumns.map((col) => (
                  <col
                    key={col.id}
                    data-autofit-col={col.id}
                    style={{ width: col.id === effectiveUserColumns.at(-1)?.id ? undefined : `var(--list-col-${col.id})` }}
                  />
                ))}
              </colgroup>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  {effectiveUserColumns.map((col) => (
                    <TableHead
                      key={col.id}
                      data-col-id={col.id}
                      className="relative overflow-hidden whitespace-nowrap select-none"
                    >
                      <span className="block truncate" title={translateText(col.label)}>{translateText(col.label)}</span>
                      <ColumnResizeHandle
                        column={col}
                        onResize={(width) => userLayout.setColumnWidth(col.id, width)}
                        onReset={() => userLayout.resetColumnWidth(col.id)}
                      />
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <AutoAnimateContainer as={TableBody}>
                {pagedUsers.map((u: any) => {
                  const limit = Number(u.trafficLimit) || 0;
                  const used = Number(u.trafficUsed) || 0;
                  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
                  const isExpired = u.expiresAt && new Date(u.expiresAt) <= new Date();
                  const isOverLimit = limit > 0 && used >= limit;

                  return (
                    <TableRow key={u.id}>
                      <TableCell className="overflow-hidden text-center whitespace-nowrap">
                        <span className="text-xs text-muted-foreground font-mono">#{u.id}</span>
                      </TableCell>
                      <TableCell className="overflow-hidden py-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <UserAvatar user={u} className="h-8 w-8 shrink-0" />
                          <div className="min-w-0 py-0.5">
                            <p className="truncate whitespace-nowrap text-sm font-medium leading-5" title={u.username || translateText("未命名")}>{u.username || translateText("未命名")}</p>
                            <div className="mt-1.5 flex min-w-0 items-center gap-1 whitespace-nowrap">
                              <Badge variant={u.role === "admin" ? "default" : "outline"} className="h-5 w-fit shrink-0 px-1.5 text-[11px] leading-4">
                                {u.role === "admin" ? translateText("管理员") : translateText("普通用户")}
                              </Badge>
                              {u.accountEnabled === false && (
                                <Badge variant="destructive" className="h-5 w-fit shrink-0 px-1.5 text-[11px]">{translateText("账户禁用")}</Badge>
                              )}
                              {u.id === currentUser?.id && (
                                <span className="shrink-0 text-[11px] font-medium leading-4 text-primary">{translateText("当前登录")}</span>
                              )}
                            </div>
                            {u.displayRemark && (
                              <p className="mt-0.5 truncate whitespace-nowrap text-xs text-muted-foreground" title={u.displayRemark}>{u.displayRemark}</p>
                            )}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="overflow-hidden">
                        <div className="min-w-0 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1">
                              {isOverLimit && (
                                <Badge variant="destructive" className="h-3.5 shrink-0 px-1 py-0 text-[11px]">{translateText("超额")}</Badge>
                              )}
                              <span className="truncate whitespace-nowrap text-xs tabular-nums">
                                {formatBytes(used)} / {limit > 0 ? formatBytes(limit) : translateText("不限")}
                              </span>
                            </div>
                          </div>
                          {limit > 0 && (
                            <Progress value={pct} className="h-1.5" indicatorClassName={isOverLimit ? "bg-kumo-danger" : undefined} />
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="overflow-hidden">
                        <div className="flex min-w-0 flex-col items-start gap-1">
                          {u.expiresAt ? (
                            <>
                              <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
                                <CalendarDotsIcon className="h-3 w-3 shrink-0 text-muted-foreground" />
                                <span className={`truncate text-xs ${isExpired ? "text-destructive" : "text-muted-foreground"}`}>
                                  {new Date(u.expiresAt).toLocaleDateString(getFormatLocale())}
                                </span>
                              </div>
                              {isExpired && (
                                <Badge variant="destructive" className="h-4 px-1.5 py-0 text-[11px]">{translateText("已到期")}</Badge>
                              )}
                            </>
                          ) : (
                            <span className="whitespace-nowrap text-xs text-muted-foreground">{translateText("不限")}</span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="overflow-hidden text-center">
                        <div className="mx-auto flex min-w-0 max-w-full flex-col items-center gap-1">
                          <div className="flex items-center justify-center gap-2 whitespace-nowrap">
                            <OptimisticSwitch
                              checked={u.role === "admin" || !!u.canAddRules}
                              disabled={u.role === "admin"}
                              onCheckedChangeAsync={(checked) => updateForwardAccessMutation.mutateAsync({ userId: u.id, enabled: checked })}
                              className="shrink-0"
                            />
                            {u.canAddRules || u.role === "admin" ? (
                              <Badge variant="outline" className="h-5 w-fit shrink-0 whitespace-nowrap border-chart-2/30 px-2 py-0 text-[11px] text-chart-2">{translateText("转发启用")}</Badge>
                            ) : (
                              <Badge variant="outline" className="h-5 w-fit shrink-0 whitespace-nowrap border-muted-foreground/30 px-2 py-0 text-[11px] text-muted-foreground">{translateText("转发停用")}</Badge>
                            )}
                          </div>
                          {u.trafficAutoReset && (
                            <span className="whitespace-nowrap text-center text-[11px] text-muted-foreground">{translateText("每月")}{u.trafficResetDay || 1}{translateText("日重置")}</span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="overflow-hidden">
                        {(() => {
                          const ruleLimitBadges = buildUserRuleLimitBadges(u, translateText, formatForwardRateLimit);
                          if (ruleLimitBadges.length === 0) {
                            return <span className="whitespace-nowrap text-xs text-muted-foreground">{translateText("无限制")}</span>;
                          }
                          return (
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] leading-none text-muted-foreground">
                              {ruleLimitBadges.map((label) => (
                                <span key={label} className="inline-flex h-6 items-center whitespace-nowrap rounded-md border border-kumo-hairline bg-kumo-recessed px-2.5">{label}</span>
                              ))}
                            </div>
                          );
                        })()}
                      </TableCell>
                      <TableCell className="overflow-hidden text-center">
                        <div className="flex justify-center">
                          {renderAccountEnabledControl(u)}
                        </div>
                      </TableCell>
                      <TableCell className="overflow-hidden text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 gap-1 px-2 text-xs"
                            title={translateText("流量与权限")}
                            onClick={() => openTrafficSettings(u)}
                          >
                            <PencilSimpleIcon className="h-3.5 w-3.5" />
                            {translateText("编辑")}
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
              <div className="h-16 w-16 rounded-2xl bg-muted/30 flex items-center justify-center mb-4">
                <UsersIcon className="h-8 w-8 opacity-40" />
              </div>
              <p className="text-lg font-medium">{userSearch.trim() ? translateText("没有匹配用户") : translateText("暂无其他用户")}</p>
              <p className="text-sm mt-1 text-muted-foreground/80">{userSearch.trim() ? translateText("请调整搜索条件") : translateText("点击\"添加用户\"按钮创建新用户")}</p>
            </div>
          )}
        </CardContent>
      </Card>

      {!isLoading && users && users.length > 0 && (
        <PersistentPagination pagination={userPagination} itemName={translateText("个用户")} />
      )}

      {/* Create User Dialog */}
      <Dialog open={showCreateUser} onOpenChange={setShowCreateUser}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{translateText("添加用户")}</DialogTitle>
            <DialogDescription>{translateText("创建新的普通用户账号，创建后可在权限设置中分配流量与资源。")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="create-username">{translateText("用户名")}</Label>
              <Input
                id="create-username"
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                placeholder={translateText("请输入登录用户名")}
                autoFocus
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="create-password">{translateText("密码")}</Label>
              <Input
                id="create-password"
                type="password"
                value={newUserPassword}
                onChange={(e) => setNewUserPassword(e.target.value)}
                placeholder={translateText("至少 8 个字符")}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="create-name">{translateText("显示名称（可选）")}</Label>
              <Input
                id="create-name"
                value={newUserName}
                onChange={(e) => setNewUserName(e.target.value)}
                maxLength={24}
                placeholder={translateText("留空默认使用用户名")}
              />
            </div>
            <div className="space-y-2">
              <Label>{translateText("转发总开关")}</Label>
              <div className="flex items-center justify-between rounded-lg border border-border/40 p-3">
                <div className="min-w-0 pr-3">
                  <p className="text-xs text-muted-foreground">{translateText("关闭后不能创建或启用规则。")}</p>
                </div>
                <Switch checked={newCanAddRules} onCheckedChange={setNewCanAddRules} />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCreateUser(false)}>{translateText("取消")}</Button>
            <Button onClick={handleCreateUser} disabled={createUserMutation.isPending}>
              {createUserMutation.isPending ? translateText("创建中...") : translateText("创建用户")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Account Dialog */}
      <Dialog open={showResetPassword} onOpenChange={setShowResetPassword}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("账户信息")}</DialogTitle>
          <DialogDescription>{translateText("修改 \"")}{resetUserName}{translateText("\" 的账号信息。")}</DialogDescription>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="reset-username">{translateText("账号")}</Label>
              <Input
                id="reset-username"
                value={resetUsernameInput}
                onChange={(e) => setResetUsernameInput(e.target.value)}
                placeholder={translateText("请输入账号")}
                autoFocus
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="reset-display-name">{translateText("显示名称")}</Label>
              <Input
                id="reset-display-name"
                value={resetDisplayNameInput}
                onChange={(e) => setResetDisplayNameInput(e.target.value)}
                placeholder={translateText("请输入显示名称")}
                maxLength={24}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="reset-password">{translateText("新密码")}</Label>
              <Input
                id="reset-password"
                type="password"
                value={resetNewPassword}
                onChange={(e) => setResetNewPassword(e.target.value)}
                placeholder={translateText("留空不修改密码")}
              />
            </div>
            <div className="space-y-2">
              <Label>{translateText("用户头像")}</Label>
              <AvatarPicker
                value={resetAvatarInput}
                onChange={setResetAvatarInput}
                fallback={resetUserId || resetUsernameInput}
                disabled={resetPasswordMutation.isPending}
                onError={(message) => toast.error(message)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowResetPassword(false)}>{translateText("取消")}</Button>
            <Button onClick={handleResetPassword} disabled={resetPasswordMutation.isPending}>
              {resetPasswordMutation.isPending ? translateText("保存中...") : translateText("保存")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reset Traffic Dialog */}
      <Dialog open={showResetTraffic} onOpenChange={setShowResetTraffic}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("重置流量统计")}</DialogTitle>
          <DialogDescription>{translateText("确认清零 \"")}{resetTrafficUserName}{translateText("\" 当前周期的已用流量统计？")}</DialogDescription>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowResetTraffic(false)} disabled={resetTrafficMutation.isPending}>
              {translateText("取消")}
            </Button>
            <Button onClick={handleResetTraffic} disabled={resetTrafficMutation.isPending}>
              {resetTrafficMutation.isPending ? translateText("重置中...") : translateText("确认重置")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete User Dialog */}
      <Dialog open={showDeleteUser} onOpenChange={setShowDeleteUser}>
        <DialogContent className="sm:max-w-md">
          <DialogTitle>{translateText("删除用户")}</DialogTitle>
          <DialogDescription>{translateText("确认删除用户 \"")}{deleteUserName}{translateText("\"？该操作不可撤销。")}</DialogDescription>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowDeleteUser(false)} disabled={deleteMutation.isPending}>
              {translateText("取消")}
            </Button>
            <Button variant="destructive" onClick={handleDeleteUser} disabled={deleteMutation.isPending}>
              {deleteMutation.isPending ? translateText("删除中...") : translateText("确认删除")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Traffic & Permission Settings Dialog */}
      <Dialog open={showTrafficSettings} onOpenChange={setShowTrafficSettings}>
        <DialogContent className="sm:max-w-lg max-h-[90svh] flex flex-col">
          <DialogHeader>
            <DialogTitle>{translateText("流量与权限设置")}</DialogTitle>
            <DialogDescription>{translateText("配置 \"")}{trafficUserName}{translateText("\" 的配额、限速与转发资源授权。")}</DialogDescription>
          </DialogHeader>
          <Tabs defaultValue="permission" className="flex-1 min-h-0 flex flex-col">
            <div className="shrink-0 min-w-0 overflow-x-auto pb-1">
              <TabsList className="w-max min-w-full flex-nowrap [&>[role=tab]]:shrink-0 [&>[role=tab]]:whitespace-nowrap">
                <TabsTrigger value="permission" className="gap-1.5">
                  <ShieldIcon className="h-3.5 w-3.5" />
                  <span>{translateText("权限")}</span>
                </TabsTrigger>
                <TabsTrigger value="traffic" className="gap-1.5">
                  <DatabaseIcon className="h-3.5 w-3.5" />
                  <span>{translateText("流量")}</span>
                </TabsTrigger>
                <TabsTrigger value="hosts" className="gap-1.5">
                  <HardDrivesIcon className="h-3.5 w-3.5" />
                  <span>{translateText("授权")}</span>
                </TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="permission" className="-mx-1 mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto px-1 py-0.5">
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2 space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <Label>{translateText("用户备注")}</Label>
                    <span className="text-xs text-muted-foreground">{trafficDisplayRemark.trim().length}/24</span>
                  </div>
                  <Input
                    value={trafficDisplayRemark}
                    maxLength={24}
                    onChange={(e) => setTrafficDisplayRemark(e.target.value.slice(0, 24))}
                    placeholder={translateText("可选，留空则不显示")}
                  />
                </div>
                <div className="space-y-2">
                  <Label>{translateText("最大规则数")}</Label>
                  <Input
                    type="number"
                    value={maxRules || ""}
                    onChange={(e) => setMaxRules(parseInt(e.target.value) || 0)}
                    placeholder={translateText("0=不限制")}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("0 或留空表示不限制")}</p>
                </div>
                <div className="space-y-2">
                  <Label>{translateText("最大端口数")}</Label>
                  <Input
                    type="number"
                    value={maxPorts || ""}
                    onChange={(e) => setMaxPorts(parseInt(e.target.value) || 0)}
                    placeholder={translateText("0=不限制")}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("0 或留空表示不限制")}</p>
                </div>
                <div className="space-y-2">
                  <Label>{translateText("最大连接数")}</Label>
                  <Input
                    type="number"
                    min={0}
                    value={maxConnections || ""}
                    onChange={(e) => setMaxConnections(parseInt(e.target.value) || 0)}
                    placeholder={translateText("0=不限制")}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("按主机或隧道聚合。")}</p>
                </div>
                <div className="space-y-2">
                  <Label>{translateText("IP 限制")}</Label>
                  <Input
                    type="number"
                    min={0}
                    value={maxIPs || ""}
                    onChange={(e) => setMaxIPs(parseInt(e.target.value) || 0)}
                    placeholder={translateText("0=不限制")}
                  />
                  <p className="text-xs text-muted-foreground">{translateText("同时在线来源 IP 数，0 为不限。")}</p>
                  <HelpDetails title={translateText("限制范围")}>
                    <p>{translateText("持续至少 5 秒且双向累计流量达到 512 字节后计入，短时扫描不占名额。")}</p>
                  </HelpDetails>
                </div>
              </div>
              <Separator />
              <div className="space-y-2">
                <Label className="text-sm font-medium">{translateText("允许使用的转发方式")}</Label>
                <p className="text-xs text-muted-foreground">{translateText("全部关闭则禁止转发。")}</p>
                <div className="grid grid-cols-[repeat(auto-fit,minmax(132px,1fr))] gap-2">
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">iptables</span>
                    <Switch className="shrink-0" checked={allowIptables} onCheckedChange={setAllowIptables} />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">nftables</span>
                    <Switch className="shrink-0" checked={allowNftables} onCheckedChange={setAllowNftables} />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">realm</span>
                    <Switch className="shrink-0" checked={allowRealm} onCheckedChange={setAllowRealm} />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">socat</span>
                    <Switch className="shrink-0" checked={allowSocat} onCheckedChange={setAllowSocat} />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed px-3 py-2.5">
                    <span className="min-w-0 truncate text-xs font-medium">gost</span>
                    <Switch className="shrink-0" checked={allowGost} onCheckedChange={setAllowGost} />
                  </div>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="traffic" className="-mx-1 mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto px-1 py-0.5">
              <div className="space-y-2">
                <Label className="flex items-center gap-1.5 text-sm">
                  <DatabaseIcon className="h-3.5 w-3.5" />
                  {translateText("流量限额")}
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step="0.01"
                    value={trafficLimitInput}
                    onChange={(e) => setTrafficLimitInput(e.target.value)}
                    placeholder="0"
                    className="flex-1"
                  />
                  <span className="text-sm text-muted-foreground select-none">GB</span>
                </div>
                <p className="text-xs text-muted-foreground">{translateText("单位 GB，0 表示不限。")}</p>
              </div>

              <Separator />

              <div className="space-y-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <div className="space-y-1">
                  <Label className="flex items-center gap-1.5 text-sm">
                    <GaugeIcon className="h-3.5 w-3.5" />
                    {translateText("转发限速")}
                  </Label>
                  <p className="text-xs text-muted-foreground">{translateText("对端口转发和隧道入口的上下行同时生效。")}</p>
                </div>
                <div className="space-y-2">
                  <Label className="text-xs">{translateText("最大速度")}</Label>
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={1000000}
                      step="1"
                      value={gostRateLimitInInput}
                      onChange={(e) => setGostRateLimitInInput(e.target.value)}
                      placeholder="0"
                    />
                    <span translate="no" className="notranslate text-xs text-muted-foreground select-none whitespace-nowrap">Mbps</span>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{translateText("填 0 表示不限速。保存后会同时限制入站和出站。")}</p>
              </div>

              <Separator />

              <div className="space-y-2">
                <Label className="flex items-center gap-1.5 text-sm">
                  <CalendarDotsIcon className="h-3.5 w-3.5" />
                  {translateText("到期日期")}
                </Label>
                <DatePickerInput
                  value={expiresAtInput}
                  onChange={setExpiresAtInput}
                  placeholder={translateText("永久有效")}
                />
                <p className="text-xs text-muted-foreground">{translateText("留空表示永久有效。")}</p>
              </div>

              <Separator />

              <div className="space-y-2">
                <div className="flex items-center justify-between rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                  <div className="min-w-0 pr-3">
                    <p className="text-sm font-medium flex items-center gap-1.5">
                      <ArrowCounterClockwiseIcon className="h-3.5 w-3.5" />
                      {translateText("启用月度自动重置")}
                    </p>
                    <p className="text-xs text-muted-foreground">{translateText("每月自动清零已用流量。")}</p>
                  </div>
                  <Switch
                    checked={trafficAutoReset}
                    onCheckedChange={(checked) => {
                      setTrafficAutoReset(checked);
                      if (checked) setTrafficResetDay(currentBillingResetDay());
                    }}
                  />
                </div>
                {trafficAutoReset && (
                  <div className="space-y-2 pt-1">
                    <Label>{translateText("重置日期（每月第几天）")}</Label>
                    <Select value={String(trafficResetDay)} onValueChange={(v) => setTrafficResetDay(parseInt(v))}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                          <SelectItem key={d} value={String(d)}>
                            {translateText("每月 ")}{d}{translateText(" 日")}{d === currentBillingResetDay() ? translateText("（今日）") : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            </TabsContent>

            <TabsContent value="hosts" className="-mx-1 mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto px-1 py-0.5">
              <p className="text-xs text-muted-foreground">{translateText("按需为用户授权可用的端口转发、隧道转发与网络测试主机。")}</p>

              {/* 端口转发授权 */}
              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("端口转发授权")}</Label>
                  <Badge variant="outline" className="text-[11px]">{selectedAllowedPortForwards.length}{translateText(" 条")}</Badge>
                </div>
                <Select value={addAllowedPortForwardId} onValueChange={addForwardGroupPermission} disabled={!availableAllowedPortForwards.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableAllowedPortForwards.length ? translateText("选择要授权的端口转发") : translateText("暂无可添加端口转发")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableAllowedPortForwards.map((group: any) => (
                      <SelectItem key={group.id} value={String(group.id)}>
                        {group.name} · {String(group.forwardType || "-")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedAllowedPortForwards.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedAllowedPortForwards.map((group: any) => (
                      <div key={group.id} className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-sm font-medium truncate">{group.name}</span>
                          <span className="text-[11px] text-muted-foreground font-mono truncate">{String(group.forwardType || "-")}</span>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setAllowedForwardGroupIds(prev => prev.filter(id => id !== Number(group.id)))}
                        >
                          <TrashIcon className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-kumo-line px-3 py-2 text-xs text-muted-foreground">{translateText("暂未授权端口转发，可从上方选择添加。")}</p>
                )}
              </div>

              <Separator />

              {/* 隧道转发授权 */}
              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("隧道转发授权")}</Label>
                  <Badge variant="outline" className="text-[11px]">{allowedTunnelIds.length}{translateText(" 条")}</Badge>
                </div>
                <Select value={addAllowedTunnelId} onValueChange={addTunnelPermission} disabled={!availableAllowedTunnels.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableAllowedTunnels.length ? translateText("选择要授权的隧道") : translateText("暂无可添加隧道")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableAllowedTunnels.map((t: any) => (
                      <SelectItem key={t.id} value={String(t.id)}>
                        {t.name} · {tunnelRouteText(t)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedAllowedTunnels.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedAllowedTunnels.map((t: any) => (
                      <div key={t.id} className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium truncate">{t.name}</span>
                            <Badge variant="outline" className="text-[11px] px-1.5 py-0">{String(t.mode || "tls")}</Badge>
                          </div>
                          <p className="text-[11px] text-muted-foreground truncate">
                            {tunnelRouteText(t)}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setAllowedTunnelIds(prev => prev.filter(id => id !== Number(t.id)))}
                        >
                          <TrashIcon className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-kumo-line px-3 py-2 text-xs text-muted-foreground">{translateText("暂未授权隧道，可从上方选择添加。")}</p>
                )}
              </div>

              <Separator />

              {/* 主机授权（网络测试） */}
              <div className="space-y-2">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Label className="text-sm font-medium">{translateText("主机授权（网络测试）")}</Label>
                  <Badge variant="outline" className="text-[11px]">{allowedHostIds.length}{translateText(" 台")}</Badge>
                </div>
                <p className="text-xs text-muted-foreground">{translateText("授权后该用户可在网络测试中对所选主机执行诊断。")}</p>
                <Select value={addAllowedHostId} onValueChange={addHostPermission} disabled={!availableAllowedHosts.length}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue placeholder={availableAllowedHosts.length ? translateText("选择要授权的主机") : translateText("暂无可添加主机")} />
                  </SelectTrigger>
                  <SelectContent>
                    {availableAllowedHosts.map((host: any) => (
                      <SelectItem key={host.id} value={String(host.id)} textValue={String(host.name || host.ip || translateText("主机 #{0}", [host.id]))}>
                        {String(host.name || host.ip || translateText("主机 #{0}", [host.id]))}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedAllowedHosts.length > 0 ? (
                  <AutoAnimateContainer className="space-y-2">
                    {selectedAllowedHosts.map((host: any) => (
                      <div key={host.id} className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                        <span className="min-w-0 truncate text-sm font-medium">{String(host.name || host.ip || translateText("主机 #{0}", [host.id]))}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 shrink-0"
                          title={translateText("移除授权")}
                          onClick={() => setAllowedHostIds(prev => prev.filter(id => id !== Number(host.id)))}
                        >
                          <TrashIcon className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </AutoAnimateContainer>
                ) : (
                  <p className="rounded-lg border border-dashed border-kumo-line px-3 py-2 text-xs text-muted-foreground">{translateText("暂未额外授权主机。")}</p>
                )}
              </div>
            </TabsContent>
          </Tabs>
          <DialogFooter className="shrink-0">
            <Button variant="outline" onClick={() => setShowTrafficSettings(false)}>{translateText("取消")}</Button>
            <Button onClick={handleSaveTrafficSettings} disabled={updateTrafficMutation.isPending || permissionDataLoading}>
              {updateTrafficMutation.isPending ? translateText("保存中...") : permissionDataLoading ? translateText("权限加载中...") : translateText("保存设置")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function Users() {
  return (
    <DashboardLayout>
      <UsersContent />
    </DashboardLayout>
  );
}
