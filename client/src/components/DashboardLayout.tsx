import { t as translateText } from "@/i18n";
import { useAuth } from "@/_core/hooks/useAuth";
import LanguageSelector from "@/components/LanguageSelector";
import ThemeSwitcher from "@/components/ThemeSwitcher";
import PearlSidebarContent from "@/components/PearlSidebarContent";
import { Progress } from "@/components/ui/progress";
import { IconMorph } from "@/components/ui/icon-switch";
import { Sidebar, SidebarFooter, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar, SidebarGroup, SidebarGroupLabel } from "@/components/ui/sidebar";
import { useTheme } from "@/contexts/ThemeContext";
import {
  SquaresFourIcon, SidebarSimpleIcon, HardDrivesIcon, ArrowsLeftRightIcon, UsersIcon, GearSixIcon, KeyIcon,
  SignOutIcon, UserCircleIcon, RocketLaunchIcon, PathIcon, LightningIcon, CheckCircleIcon, WarningIcon,
  SpinnerGapIcon, ArrowsClockwiseIcon, GlobeHemisphereWestIcon, BellSlashIcon, CaretUpDownIcon, type Icon,
} from "@phosphor-icons/react";
import { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { prefetchRoute } from "@/lib/routeModules";
import { useLocation } from "wouter";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { trpc } from "@/lib/trpc";
import { toast } from "@/lib/localizedToast";
import { isAuthenticationFailure } from "@/lib/queryPolicy";
import { usePageVisible } from "@/hooks/usePageVisible";
import { cn } from "@/lib/utils";
import {
  getPanelUpgradeProgress, isPanelUpgradeStartPending, isTerminalFailedPanelUpgradeStatus,
  PANEL_UPGRADE_REFRESH_DELAY_MS, PANEL_UPGRADE_REFRESH_KEY, pickLatestUpdateInfo,
  readPanelUpgradeRefresh, startPanelUpgradeRefresh, useManualUpdateCheckPending, type PanelUpgradeRefresh,
} from "@/lib/panelUpgrade";
import { migrateLegacyAvatarValue } from "@/lib/avatar";
import { AvatarPicker } from "@/components/AvatarPicker";
import { UserAvatar } from "@/components/UserAvatar";
import { ADMIN_VISIT_CHECK_INTERVAL_MS } from "@shared/visitChecks";
import { formatVersionLabel } from "@shared/versions";
import { JustForwardLogo } from "@/components/JustForwardLogo";
import PanelStartView from "./PanelStartView";
import { readSiteBranding } from "@/lib/siteBranding";
import { readSidebarPresentation, saveSidebarPresentation } from "@/lib/sidebarPresentation";
import { pendingPageTitle, SidebarPresentation } from "./SidebarPresentation";

const DISPLAY_NAME_MAX_LENGTH = 24;
type SidebarNavItem = { icon: Icon; label: string; path: string };
type PanelUpgradeSession = { targetVersion: string; startedAt: number };

const PANEL_UPGRADE_SESSION_KEY = "justforward.panel.upgrade";
const PANEL_UPGRADE_NOTICE_DISMISSED_KEY = "justforward.panel.upgrade.dismissedVersion";
const PANEL_UPGRADE_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

const normalizePanelVersion = (v: string | null | undefined) => String(v || "").trim().replace(/^v/i, "");

function comparePanelVersions(a: string | null | undefined, b: string | null | undefined) {
  const split = (raw: string | null | undefined) => {
    const n = normalizePanelVersion(raw), i = n.indexOf("-");
    return { core: (i >= 0 ? n.slice(0, i) : n).split(".").map((x) => Number.parseInt(x, 10) || 0), pre: i >= 0 && n.slice(i + 1) ? n.slice(i + 1).split(".") : [] };
  };
  const va = split(a), vb = split(b);
  for (let i = 0; i < Math.max(va.core.length, vb.core.length); i++) {
    const d = (va.core[i] || 0) - (vb.core[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (!va.pre.length && !vb.pre.length) return 0;
  if (!va.pre.length) return 1;
  if (!vb.pre.length) return -1;
  for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
    const l = va.pre[i], r = vb.pre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const ln = /^\d+$/.test(l) ? Number(l) : null, rn = /^\d+$/.test(r) ? Number(r) : null;
    return (ln !== null && rn !== null ? ln > rn : l > r) ? 1 : -1;
  }
  return 0;
}

const clearPanelUpgradeSession = () => { if (typeof window !== "undefined") try { window.sessionStorage.removeItem(PANEL_UPGRADE_SESSION_KEY); } catch {} };
const readDismissedPanelUpgradeNoticeVersion = () => {
  if (typeof window === "undefined") return "";
  try { return normalizePanelVersion(window.localStorage.getItem(PANEL_UPGRADE_NOTICE_DISMISSED_KEY)); } catch { return ""; }
};
function readPanelUpgradeSession(): PanelUpgradeSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(PANEL_UPGRADE_SESSION_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw), startedAt = Number(v?.startedAt);
    if (!v?.targetVersion || !Number.isFinite(startedAt) || Date.now() - startedAt > PANEL_UPGRADE_SESSION_TTL_MS) { clearPanelUpgradeSession(); return null; }
    return { targetVersion: String(v.targetVersion), startedAt };
  } catch { clearPanelUpgradeSession(); return null; }
}

const getLayoutUpgradeProgress = (job: any) => getPanelUpgradeProgress(job, translateText, {
  success: translateText("升级完成，正在等待面板恢复"), runningFallback: translateText("正在升级"), idle: translateText("等待确认升级"),
});

function bindPageResume(handler: () => void) {
  window.addEventListener("focus", handler);
  window.addEventListener("pageshow", handler);
  document.addEventListener("visibilitychange", handler);
  return () => {
    window.removeEventListener("focus", handler);
    window.removeEventListener("pageshow", handler);
    document.removeEventListener("visibilitychange", handler);
  };
}

const DashboardShellContext = createContext(false);

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const hasShell = useContext(DashboardShellContext);
  return hasShell ? <>{children}</> : <DashboardShell>{children}</DashboardShell>;
}

function DashboardShell({ children }: { children: React.ReactNode }) {
  const { loading, user } = useAuth();
  if (loading) return <PanelStartView />;
  if (!user) {
    if (typeof window !== "undefined" && window.location.pathname !== "/login") window.location.href = "/login";
    return null;
  }
  return (
    <DashboardShellContext.Provider value={true}>
      <SidebarProvider data-theme-part="shell" className="pearl-shell">
        <DashboardLayoutContent>{children}</DashboardLayoutContent>
      </SidebarProvider>
    </DashboardShellContext.Provider>
  );
}

function DashboardLayoutContent({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const [location, setLocation] = useLocation();
  const { state, toggleSidebar, isMobile, openMobile, setOpenMobile } = useSidebar();
  const openMobileRef = useRef(openMobile);
  const mobileHeaderRef = useRef<HTMLDivElement | null>(null);
  const isDesktopCollapsed = !isMobile && state === "collapsed";
  const isAdmin = user?.role === "admin";
  const routePrefetchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelRoutePrefetch = () => clearTimeout(routePrefetchTimer.current);
  useEffect(() => () => clearTimeout(routePrefetchTimer.current), []);
  const warmRoute = (path: string, delayed = false) => {
    cancelRoutePrefetch();
    if (delayed) routePrefetchTimer.current = setTimeout(() => prefetchRoute(path, user?.role), 120);
    else prefetchRoute(path, user?.role);
  };
  const utils = trpc.useUtils();
  const { resolvedTheme } = useTheme();
  const [deferBackgroundQueries, setDeferBackgroundQueries] = useState(true);
  useEffect(() => { const t = window.setTimeout(() => setDeferBackgroundQueries(false), 1200); return () => window.clearTimeout(t); }, []);

  const { data: publicInfo, isFetched: publicInfoFetched } = trpc.system.publicInfo.useQuery(undefined, { enabled: !!user, refetchOnWindowFocus: false, retry: false });
  const { data: systemSettings, isFetched: systemSettingsFetched } = trpc.system.getSettings.useQuery(undefined, { enabled: !!user, refetchOnWindowFocus: false, retry: false });
  const updateAutoCheckReady = !isAdmin || !!systemSettings;
  const updateAutoCheckEnabled = (systemSettings as any)?.updateAutoCheckEnabled !== false && (systemSettings as any)?.updateAutoCheckEnabled !== "false";
  const pageVisible = usePageVisible();
  const { data: updateInfo } = trpc.system.checkUpdate.useQuery(undefined, {
    enabled: isAdmin && pageVisible && !deferBackgroundQueries && updateAutoCheckReady && updateAutoCheckEnabled,
    refetchInterval: false, refetchOnWindowFocus: true, refetchOnReconnect: false, retry: false, staleTime: ADMIN_VISIT_CHECK_INTERVAL_MS,
  });
  useEffect(() => {
    if (isAdmin && pageVisible && !deferBackgroundQueries && updateAutoCheckReady && updateAutoCheckEnabled) {
      void utils.system.checkUpdate.fetch(undefined, { staleTime: ADMIN_VISIT_CHECK_INTERVAL_MS, retry: false }).catch(() => {});
    }
  }, [location, isAdmin, user?.id, pageVisible, deferBackgroundQueries, updateAutoCheckReady, updateAutoCheckEnabled, utils]);

  const [cachedBranding] = useState(() => readSiteBranding());
  const siteTitle = publicInfo ? String((publicInfo as any)?.siteName || (publicInfo as any)?.siteTitle || "").trim() || "JustForward" : cachedBranding.siteTitle;
  const defaultLogoSrc = resolvedTheme === "dark" ? "/logo-dark.png" : "/logo-light.png";
  const logoSrc = publicInfo?.siteLogoDataUrl || (publicInfo ? defaultLogoSrc : cachedBranding.siteLogoDataUrl);
  const [displayLogoSrc, setDisplayLogoSrc] = useState(logoSrc);
  const [logoLoadFailed, setLogoLoadFailed] = useState(false);
  const logoMark = logoLoadFailed ? (
    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground"><LightningIcon className="h-4 w-4" /></div>
  ) : displayLogoSrc && displayLogoSrc !== "/logo-dark.png" && displayLogoSrc !== "/logo-light.png" ? (
    <img src={displayLogoSrc} alt={siteTitle} className="h-7 w-7 shrink-0 object-contain" onError={() => setLogoLoadFailed(true)} />
  ) : <JustForwardLogo size={28} alt={siteTitle} />;

  const [showUpgradeDialog, setShowUpgradeDialog] = useState(false);
  const [upgradeRefresh, setUpgradeRefresh] = useState<PanelUpgradeRefresh | null>(() => {
    try { const saved = readPanelUpgradeRefresh(window.sessionStorage); return saved?.completed ? null : saved; } catch { return null; }
  });
  const upgradeRefreshScheduled = upgradeRefresh !== null;
  const [upgradeRefreshCountdown, setUpgradeRefreshCountdown] = useState<number | null>(null);
  const [backgroundUpgrade, setBackgroundUpgrade] = useState<PanelUpgradeSession | null>(() => readPanelUpgradeSession());
  const [dismissedPanelUpgradeNoticeVersion, setDismissedPanelUpgradeNoticeVersion] = useState(() => readDismissedPanelUpgradeNoticeVersion());

  const { data: upgradeStatus, refetch: refetchUpgradeStatus } = trpc.system.upgradeStatus.useQuery(undefined, {
    enabled: isAdmin,
    refetchInterval: (q) => (isAuthenticationFailure(q.state.error) ? false : ((q.state.data as any)?.job?.status === "running" || backgroundUpgrade ? 2000 : false)),
    refetchOnWindowFocus: false, refetchIntervalInBackground: true, refetchOnReconnect: true, retry: false,
  });
  const { data: panelUrlRollout } = trpc.system.panelUrlRolloutStatus.useQuery(undefined, {
    enabled: isAdmin,
    refetchInterval: (q) => (isAuthenticationFailure(q.state.error) ? false : q.state.data?.status === "running" ? 2000 : (q.state.data?.hasAlert && !q.state.data?.dismissed ? 30_000 : false)),
    refetchOnWindowFocus: true, retry: false,
  });
  const dismissPanelUrlAlertMutation = trpc.system.dismissPanelUrlRolloutAlert.useMutation({
    onSuccess: () => { void utils.system.panelUrlRolloutStatus.invalidate(); },
    onError: (e) => toast.error(e.message || translateText("操作失败")),
  });

  const startUpgradeMutation = trpc.system.startUpgrade.useMutation({
    onSuccess: (data) => {
      if (isPanelUpgradeStartPending(data)) {
        clearPanelUpgradeSession(); setBackgroundUpgrade(null);
        toast.info(data?.pendingReason || translateText("发布资产仍在构建中，请稍后重试"));
        void refetchUpgradeStatus(); return;
      }
      const targetVersion = data?.targetVersion || upgradeTargetVersion || "";
      if (targetVersion) {
        const next: PanelUpgradeSession = { targetVersion, startedAt: Date.now() };
        utils.system.upgradeStatus.setData(undefined, (prev) => prev ? {
          ...prev, job: { ...prev.job, status: "running", startedAt: new Date(next.startedAt).toISOString(), finishedAt: null, targetVersion, error: null, logs: ["[JustForward] Starting upgrade in background"] },
        } : prev);
        setBackgroundUpgrade(next);
        try { window.sessionStorage.setItem(PANEL_UPGRADE_SESSION_KEY, JSON.stringify(next)); } catch {}
      }
      setShowUpgradeDialog(false);
      toast.success(translateText("升级任务已在后台执行"));
      void refetchUpgradeStatus();
    },
    onError: (e) => toast.error(e.message || translateText("启动升级失败")),
  });

  const scheduleUpgradeRefresh = useCallback((jobKey: string) => {
    clearPanelUpgradeSession();
    if (upgradeRefresh) return;
    const next = { jobKey, deadline: Date.now() + PANEL_UPGRADE_REFRESH_DELAY_MS };
    try {
      const saved = readPanelUpgradeRefresh(window.sessionStorage);
      if (saved?.jobKey === jobKey && saved.completed) return;
      window.sessionStorage.setItem(PANEL_UPGRADE_REFRESH_KEY, JSON.stringify(next));
    } catch {}
    setUpgradeRefresh(next);
  }, [upgradeRefresh]);

  useEffect(() => {
    if (!isAdmin || !upgradeRefresh) return;
    const refresh = startPanelUpgradeRefresh(upgradeRefresh.deadline, {
      now: Date.now, timers: window, onCountdown: setUpgradeRefreshCountdown,
      onRefresh: () => {
        try { window.sessionStorage.setItem(PANEL_UPGRADE_REFRESH_KEY, JSON.stringify({ ...upgradeRefresh, completed: true })); } catch {}
        window.location.reload();
      },
    });
    window.addEventListener("focus", refresh.check);
    window.addEventListener("pageshow", refresh.check);
    document.addEventListener("visibilitychange", refresh.check);
    return () => {
      refresh.dispose();
      window.removeEventListener("focus", refresh.check);
      window.removeEventListener("pageshow", refresh.check);
      document.removeEventListener("visibilitychange", refresh.check);
    };
  }, [isAdmin, upgradeRefresh]);

  useEffect(() => {
    if (!isAdmin || !backgroundUpgrade || upgradeRefreshScheduled) return;
    return bindPageResume(() => { void refetchUpgradeStatus(); });
  }, [isAdmin, backgroundUpgrade, upgradeRefreshScheduled, refetchUpgradeStatus]);

  useEffect(() => {
    setLogoLoadFailed(false);
    if (!logoSrc) { setDisplayLogoSrc(""); return; }
    if (logoSrc === displayLogoSrc) return;
    let disposed = false;
    const image = new window.Image();
    image.onload = () => { if (!disposed) setDisplayLogoSrc(logoSrc); };
    image.onerror = () => { if (!disposed && !displayLogoSrc) setLogoLoadFailed(true); };
    image.src = logoSrc;
    return () => { disposed = true; };
  }, [displayLogoSrc, logoSrc]);

  useEffect(() => { if (typeof document !== "undefined") document.title = siteTitle; }, [siteTitle]);

  useEffect(() => {
    if (upgradeStatus?.job?.status !== "running" || backgroundUpgrade || !upgradeStatus.job.targetVersion) return;
    const next: PanelUpgradeSession = {
      targetVersion: upgradeStatus.job.targetVersion,
      startedAt: upgradeStatus.job.startedAt ? new Date(upgradeStatus.job.startedAt).getTime() : Date.now(),
    };
    setBackgroundUpgrade(next);
    try { window.sessionStorage.setItem(PANEL_UPGRADE_SESSION_KEY, JSON.stringify(next)); } catch {}
  }, [backgroundUpgrade, upgradeStatus?.job?.startedAt, upgradeStatus?.job?.status, upgradeStatus?.job?.targetVersion]);

  useEffect(() => {
    if (upgradeStatus?.job?.status === "success") scheduleUpgradeRefresh(JSON.stringify(["upgrade", upgradeStatus.job.targetVersion, upgradeStatus.job.startedAt]));
  }, [scheduleUpgradeRefresh, upgradeStatus?.job]);

  useEffect(() => {
    if (!backgroundUpgrade?.targetVersion || upgradeStatus?.job?.status === "running") return;
    if (isTerminalFailedPanelUpgradeStatus(upgradeStatus?.job?.status)) { clearPanelUpgradeSession(); setBackgroundUpgrade(null); return; }
    if (!upgradeStatus?.currentVersion) return;
    if (Date.now() - backgroundUpgrade.startedAt > PANEL_UPGRADE_SESSION_TTL_MS) { clearPanelUpgradeSession(); setBackgroundUpgrade(null); return; }
    if (comparePanelVersions(upgradeStatus.currentVersion, backgroundUpgrade.targetVersion) < 0) return;
    clearPanelUpgradeSession(); setBackgroundUpgrade(null);
    scheduleUpgradeRefresh(JSON.stringify(upgradeStatus.job?.startedAt
      ? ["upgrade", upgradeStatus.job.targetVersion, upgradeStatus.job.startedAt]
      : ["upgrade", backgroundUpgrade.targetVersion, backgroundUpgrade.startedAt]));
  }, [backgroundUpgrade?.startedAt, backgroundUpgrade?.targetVersion, scheduleUpgradeRefresh, upgradeStatus?.currentVersion, upgradeStatus?.job?.status]);

  const [showAccountDialog, setShowAccountDialog] = useState(false);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [avatarDraft, setAvatarDraft] = useState("");
  const [displayNameDraft, setDisplayNameDraft] = useState("");
  const [passwordForm, setPasswordForm] = useState({ old: "", next: "", confirm: "" });

  const { data: avatarQuota } = trpc.users.avatarQuota.useQuery(undefined, { enabled: !!user && showAccountDialog, refetchOnWindowFocus: false, retry: false });
  const invalidateAvatarAndUser = () => { utils.auth.me.invalidate(); utils.users.list.invalidate(); utils.users.avatarQuota.invalidate(); };
  const updateProfileMutation = trpc.auth.updateProfile.useMutation({
    onSuccess: () => { utils.auth.me.invalidate(); utils.users.list.invalidate(); toast.success(translateText("显示名称已更新")); },
    onError: (e) => toast.error(e.message || translateText("显示名称更新失败")),
  });
  const changePasswordMutation = trpc.auth.changePassword.useMutation({
    onSuccess: () => { toast.success(translateText("密码修改成功")); setShowChangePassword(false); setPasswordForm({ old: "", next: "", confirm: "" }); },
    onError: (e) => toast.error(e.message || translateText("密码修改失败")),
  });
  const updateAvatarMutation = trpc.users.updateAvatar.useMutation({
    onSuccess: (d) => { invalidateAvatarAndUser(); toast.success(d.quota?.unlimited ? translateText("头像已更新") : translateText("头像已更新，今日剩余 {0} 次", [d.quota?.remaining ?? 0])); },
    onError: (e) => toast.error(e.message || translateText("头像更新失败")),
  });
  const randomAvatarMutation = trpc.users.randomAvatar.useMutation({
    onSuccess: (d) => { setAvatarDraft(d.avatar); invalidateAvatarAndUser(); toast.success(d.quota?.unlimited ? translateText("头像已随机更新") : translateText("头像已随机更新，今日剩余 {0} 次", [d.quota?.remaining ?? 0])); },
    onError: (e) => toast.error(e.message || translateText("随机头像失败")),
  });

  const avatarQuotaRemaining = avatarQuota?.remaining ?? 3;
  const avatarQuotaUnlimited = !!avatarQuota?.unlimited || user?.role === "admin";
  const avatarQuotaExhausted = !avatarQuotaUnlimited && avatarQuotaRemaining <= 0;
  const avatarBusy = updateAvatarMutation.isPending || randomAvatarMutation.isPending;

  const closeMobileNavigation = () => { if (isMobile) setOpenMobile(false); };
  const openAccountDialog = () => {
    closeMobileNavigation();
    if (user) { setAvatarDraft(migrateLegacyAvatarValue((user as any).avatar, `user-${user.id}`)); setDisplayNameDraft(String(user.name || user.username || "")); }
    setShowAccountDialog(true);
  };
  const openChangePasswordDialog = () => { closeMobileNavigation(); setPasswordForm({ old: "", next: "", confirm: "" }); setShowChangePassword(true); };
  const handleSaveDisplayName = () => {
    const nextName = displayNameDraft.trim();
    if (!nextName) { toast.error(translateText("显示名称不能为空")); return; }
    if (nextName.length > DISPLAY_NAME_MAX_LENGTH) { toast.error(translateText("显示名称最多 {0} 个字符", [DISPLAY_NAME_MAX_LENGTH])); return; }
    if (nextName === String(user?.name || user?.username || "")) { toast.info(translateText("显示名称没有变化")); return; }
    updateProfileMutation.mutate({ name: nextName });
  };
  const handleSaveAvatar = () => {
    if (!avatarDraft) { toast.error(translateText("请选择头像")); return; }
    if (avatarQuotaExhausted) { toast.error(translateText("今日头像修改次数已用完")); return; }
    updateAvatarMutation.mutate({ avatar: avatarDraft });
  };
  const handleChangePassword = () => {
    if (!passwordForm.old) { toast.error(translateText("请输入当前密码")); return; }
    if (passwordForm.next.length < 8) { toast.error(translateText("新密码至少8个字符")); return; }
    if (passwordForm.next !== passwordForm.confirm) { toast.error(translateText("两次输入的新密码不一致")); return; }
    changePasswordMutation.mutate({ oldPassword: passwordForm.old, newPassword: passwordForm.next });
  };

  const accountDisplayName = String(user?.name || "").trim() || String(user?.username || "").trim() || translateText("账号");
  const mainMenuItems: SidebarNavItem[] = [
    { icon: SquaresFourIcon, label: translateText("仪表盘"), path: "/" },
    { icon: HardDrivesIcon, label: translateText("主机监控"), path: "/hosts" },
    { icon: PathIcon, label: translateText("隧道管理"), path: "/tunnels" },
    { icon: ArrowsLeftRightIcon, label: translateText("转发规则"), path: "/rules" },
  ];
  const adminMenuItems: SidebarNavItem[] = [
    { icon: SquaresFourIcon, label: translateText("运维看板"), path: "/operations" },
    { icon: UsersIcon, label: translateText("用户管理"), path: "/users" },
    { icon: GlobeHemisphereWestIcon, label: translateText("网络测试"), path: "/looking-glass" },
    { icon: GearSixIcon, label: translateText("系统设置"), path: "/settings" },
  ];
  const primaryMenuItems: SidebarNavItem[] = isAdmin ? mainMenuItems : mainMenuItems.filter((item) => item.path !== "/hosts");
  const managementMenuItems: SidebarNavItem[] = isAdmin ? adminMenuItems : [];
  const allMenuItems = [...primaryMenuItems, ...managementMenuItems];

  const [cachedSidebar] = useState(() => readSidebarPresentation(`${user?.id}:${user?.role}`));
  const sidebarReady = publicInfoFetched && systemSettingsFetched;
  const pendingSidebar = !sidebarReady && cachedSidebar.length > 0 ? cachedSidebar : null;
  const sidebarPresentationJson = JSON.stringify([
    { label: translateText("主菜单"), items: primaryMenuItems },
    { label: translateText("管理"), items: managementMenuItems },
  ].map((g) => ({ label: g.label, items: g.items.map((item) => ({ path: item.path, label: item.label })) })));
  useEffect(() => {
    if (sidebarReady && publicInfo && user) saveSidebarPresentation(`${user.id}:${user.role}`, JSON.parse(sidebarPresentationJson));
  }, [sidebarReady, !!publicInfo, user?.id, user?.role, sidebarPresentationJson]);

  const currentPath = location.split("?")[0] || "/";
  const activeMenuItem = allMenuItems.find((item) => item.path === currentPath);
  const showPanelUrlRolloutAlert = isAdmin && Boolean(panelUrlRollout?.hasAlert) && !panelUrlRollout?.dismissed;
  const failedPanelUrlHosts = useMemo(() => (panelUrlRollout?.hosts || []).filter((h) => h.status === "failed" || h.status === "timeout"), [panelUrlRollout?.hosts]);
  const failedPanelUrlPreviewNames = failedPanelUrlHosts.slice(0, 3).map((h) => h.hostName || `#${h.hostId}`).join("、");
  const upgradeJob = upgradeStatus?.job;
  const displayUpgradeJob = useMemo(() => {
    if (upgradeRefreshScheduled) {
      return {
        status: "success", startedAt: upgradeJob?.startedAt || (backgroundUpgrade?.startedAt ? new Date(backgroundUpgrade.startedAt).toISOString() : null),
        finishedAt: upgradeJob?.finishedAt || new Date().toISOString(),
        targetVersion: upgradeJob?.targetVersion || backgroundUpgrade?.targetVersion || upgradeStatus?.currentVersion || "",
        logs: upgradeJob?.logs || ["[JustForward] Upgrade completed; browser refresh scheduled"], error: null, mode: "upgrade" as const,
      };
    }
    if (upgradeJob?.status && upgradeJob.status !== "idle") return upgradeJob;
    if (!backgroundUpgrade) return upgradeJob;
    return { status: "running", startedAt: new Date(backgroundUpgrade.startedAt).toISOString(), finishedAt: null, targetVersion: backgroundUpgrade.targetVersion, logs: ["[JustForward] Starting upgrade in background"], error: null, mode: "upgrade" as const };
  }, [backgroundUpgrade, upgradeJob, upgradeRefreshScheduled, upgradeStatus?.currentVersion]);

  const manualUpdateCheckPending = useManualUpdateCheckPending();
  const effectiveUpdateInfo = pickLatestUpdateInfo(updateInfo, upgradeStatus?.update);
  const upgradeProgress = getLayoutUpgradeProgress(displayUpgradeJob);
  const isPanelVersionTaskVisible = !!displayUpgradeJob?.status && displayUpgradeJob.status !== "idle";
  const upgradeTargetVersion = isPanelVersionTaskVisible ? (displayUpgradeJob?.targetVersion || "") : (effectiveUpdateInfo?.latestVersion || "");
  const normalizedUpgradeTargetVersion = normalizePanelVersion(upgradeTargetVersion);
  const isPanelUpdateNoticeDismissed = !!normalizedUpgradeTargetVersion && dismissedPanelUpgradeNoticeVersion === normalizedUpgradeTargetVersion;
  const upgradeEnabled = !!upgradeStatus?.upgradeEnabled;
  const upgradeRefreshText = upgradeRefreshCountdown !== null
    ? (upgradeRefreshCountdown > 0 ? translateText("{0} 秒后自动刷新", [upgradeRefreshCountdown]) : translateText("正在刷新页面"))
    : translateText("系统恢复后将自动刷新");
  const hasPanelUpdate = isAdmin && !manualUpdateCheckPending && Boolean(effectiveUpdateInfo?.hasUpdate && upgradeTargetVersion);
  const showUpgradeNotice = isAdmin && ((hasPanelUpdate && !isPanelUpdateNoticeDismissed) || ["running", "success", "waiting_assets", "error"].includes(String(displayUpgradeJob?.status || "")));
  const canDismissPanelUpdateNotice = hasPanelUpdate && !isPanelVersionTaskVisible && !!normalizedUpgradeTargetVersion;
  const dismissPanelUpdateNotice = () => {
    if (!canDismissPanelUpdateNotice) return;
    setDismissedPanelUpgradeNoticeVersion(normalizedUpgradeTargetVersion);
    try { window.localStorage.setItem(PANEL_UPGRADE_NOTICE_DISMISSED_KEY, normalizedUpgradeTargetVersion); } catch {}
    setShowUpgradeDialog(false);
    toast.success(translateText("v{0} 不再在左下角提醒", [normalizedUpgradeTargetVersion]));
  };
  const navigateFromSidebar = (path: string) => {
    closeMobileNavigation();
    if (path === currentPath) return;
    warmRoute(path); setLocation(path);
  };
  const renderSidebarItems = (items: SidebarNavItem[]) => items.map((item) => {
    const isActive = currentPath === item.path;
    return (
      <SidebarMenuItem key={item.path}>
        <SidebarMenuButton
          isActive={isActive} aria-current={isActive ? "page" : undefined}
          onClick={() => navigateFromSidebar(item.path)} onPointerEnter={() => warmRoute(item.path, true)}
          onPointerLeave={cancelRoutePrefetch} onFocus={() => warmRoute(item.path)} onBlur={cancelRoutePrefetch} onPointerDown={() => warmRoute(item.path)}
          tooltip={item.label} className={cn("h-10 font-normal mobile-sidebar-menu-button", isDesktopCollapsed && "justify-center")}
        >
          <item.icon className={cn("sidebar-nav-icon h-4 w-4", isDesktopCollapsed && "h-[18px] w-[18px]")} />
          <span className={cn(isDesktopCollapsed && "sr-only")}>{item.label}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  });

  useEffect(() => { openMobileRef.current = openMobile; }, [openMobile]);
  useEffect(() => {
    const root = document.documentElement;
    if (!isMobile) { root.style.removeProperty("--justforward-mobile-header-offset"); return; }
    const header = mobileHeaderRef.current;
    if (!header) return;
    let frame = 0;
    const sync = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const h = Math.ceil(header.getBoundingClientRect().height || 0);
        const safeTop = Number.parseFloat(getComputedStyle(root).getPropertyValue("--justforward-safe-area-top")) || 0;
        root.style.setProperty("--justforward-mobile-header-offset", `${Math.max(h, 56 + safeTop)}px`);
      });
    };
    sync();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    observer?.observe(header);
    const vv = window.visualViewport;
    window.addEventListener("resize", sync); window.addEventListener("orientationchange", sync);
    vv?.addEventListener("resize", sync); vv?.addEventListener("scroll", sync);
    return () => {
      window.cancelAnimationFrame(frame); observer?.disconnect();
      window.removeEventListener("resize", sync); window.removeEventListener("orientationchange", sync);
      vv?.removeEventListener("resize", sync); vv?.removeEventListener("scroll", sync);
      root.style.removeProperty("--justforward-mobile-header-offset");
    };
  }, [isMobile]);

  const upgradeJobStatus = displayUpgradeJob?.status;
  const formattedTarget = formatVersionLabel(upgradeTargetVersion) || upgradeTargetVersion;
  const upgradeNotice = upgradeJobStatus === "running"
    ? { key: "running", heading: translateText("正在升级"), subtitle: upgradeProgress.label, title: upgradeProgress.label }
    : upgradeJobStatus === "success"
      ? { key: "success", heading: translateText("升级完成，正在重启"), subtitle: upgradeRefreshText, title: upgradeRefreshText }
      : upgradeJobStatus === "waiting_assets"
        ? { key: "waiting_assets", heading: translateText("发布资产构建中"), subtitle: displayUpgradeJob?.error || translateText("请稍后重新检查更新"), title: translateText("发布资产构建中") }
        : upgradeJobStatus === "error"
          ? { key: "error", heading: translateText("升级失败"), subtitle: displayUpgradeJob?.error || translateText("点击查看详情"), title: translateText("升级失败") }
          : { key: "available", heading: translateText("发现新版本"), subtitle: translateText("可升级到 {0}", [formattedTarget]), title: translateText("发现新版本 {0}", [formattedTarget]) };

  return (
    <>
      <Sidebar data-theme-part="sidebar" side="left" collapsible="icon" className="pearl-sidebar border-r border-kumo-hairline">
        <SidebarHeader className="h-16 md:h-[var(--pearl-header-height)] justify-center mobile-sidebar-header">
          <div className={cn("flex w-full items-center gap-3", isDesktopCollapsed ? "justify-center px-0" : "px-2")}>
            {!isDesktopCollapsed ? (
              <div className="flex items-center justify-between flex-1 min-w-0">
                <div className="flex items-center gap-2 min-w-0">{logoMark}<span className="font-bold tracking-tight truncate text-base">{siteTitle}</span></div>
                <div className="flex items-center gap-1">
                  <button type="button" onClick={toggleSidebar} className="h-8 w-8 flex items-center justify-center hover:bg-accent rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring shrink-0" aria-label={translateText("收起侧边栏")}>
                    <SidebarSimpleIcon className="h-4 w-4 text-muted-foreground" />
                  </button>
                </div>
              </div>
            ) : (
              <button type="button" onClick={toggleSidebar} className="collapsed-sidebar-logo-button flex h-9 w-9 items-center justify-center rounded-lg transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={translateText("展开侧边栏")} title={siteTitle}>
                {logoMark}
              </button>
            )}
          </div>
        </SidebarHeader>

        <PearlSidebarContent activeKey={currentPath} scrollKey={`${user?.id}:${user?.role}`} className="gap-1 pb-2 mobile-sidebar-content">
          {pendingSidebar ? <SidebarPresentation groups={pendingSidebar} path={currentPath} /> : (
            <>
              {primaryMenuItems.length > 0 && (
                <SidebarGroup className="pb-2 mobile-sidebar-group">
                  <SidebarGroupLabel className="px-2 text-[11px] font-medium text-kumo-subtle">{translateText("主菜单")}</SidebarGroupLabel>
                  <SidebarMenu className={cn("py-1 mobile-sidebar-menu", isDesktopCollapsed ? "items-center px-0" : "px-2")}>{renderSidebarItems(primaryMenuItems)}</SidebarMenu>
                </SidebarGroup>
              )}
              {managementMenuItems.length > 0 && (
                <SidebarGroup className="mt-1 shrink-0 border-t border-kumo-hairline pt-2 mobile-sidebar-group mobile-sidebar-admin-group">
                  <SidebarGroupLabel className="px-2 text-[11px] font-medium text-kumo-subtle">{translateText("管理")}</SidebarGroupLabel>
                  <SidebarMenu className={cn("py-1 mobile-sidebar-menu", isDesktopCollapsed ? "items-center px-0" : "px-2")}>{renderSidebarItems(managementMenuItems)}</SidebarMenu>
                </SidebarGroup>
              )}
            </>
          )}
        </PearlSidebarContent>

        <SidebarFooter className={cn("mobile-sidebar-footer", isDesktopCollapsed ? "items-center p-1.5" : "p-3")}>
          {showUpgradeNotice && (
            <button type="button" onClick={() => { setShowUpgradeDialog(true); refetchUpgradeStatus(); }} className="w-full rounded-lg border border-primary/20 bg-primary/10 px-3 py-2.5 text-left text-primary transition-colors hover:bg-primary/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:h-9 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0 group-data-[collapsible=icon]:py-0" title={upgradeNotice.title}>
              <div className="flex items-center gap-2">
                <IconMorph className="shrink-0" activeKey={upgradeNotice.key} items={[
                  { key: "running", icon: <SpinnerGapIcon className={cn("h-4 w-4", displayUpgradeJob?.status === "running" && "justforward-icon-spin")} /> },
                  { key: "success", icon: <CheckCircleIcon className="h-4 w-4 text-emerald-600 dark:text-emerald-400" /> },
                  { key: "waiting_assets", icon: <ArrowsClockwiseIcon className="h-4 w-4 text-amber-500" /> },
                  { key: "error", icon: <WarningIcon className="h-4 w-4 text-destructive" /> },
                  { key: "available", icon: <RocketLaunchIcon className="h-4 w-4" /> },
                ]} />
                <div className="min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
                  <p className="truncate text-xs font-semibold">{upgradeNotice.heading}</p>
                  <p className="mt-1 truncate text-[11px] text-primary/75">{upgradeNotice.subtitle}</p>
                  {(upgradeJobStatus === "running" || upgradeJobStatus === "waiting_assets") && (
                    <div className="mt-2 space-y-2">
                      <Progress value={upgradeProgress.percent} className="h-1" />
                      <div className="space-y-1">
                        {upgradeProgress.steps.map((step) => (
                          <div key={step.label} className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-primary/75">
                            {step.done ? <CheckCircleIcon className="h-3 w-3 shrink-0 text-emerald-500" /> : step.active ? <SpinnerGapIcon className="justforward-icon-spin h-3 w-3 shrink-0" /> : <span className="h-3 w-3 shrink-0 rounded-full border border-primary/25" />}
                            <span className="truncate">{step.label}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </button>
          )}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button type="button" data-user-menu-trigger="" className="flex w-full items-center gap-2.5 rounded-lg border border-kumo-hairline bg-kumo-base px-2.5 py-2 text-left transition-colors hover:border-kumo-line hover:bg-kumo-tint focus:outline-none focus-visible:ring-2 focus-visible:ring-ring group-data-[collapsible=icon]:h-10 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:border-0 group-data-[collapsible=icon]:bg-transparent group-data-[collapsible=icon]:px-0" title={accountDisplayName}>
                <UserAvatar user={user as any} decorative className="h-8 w-8 shrink-0" />
                <div className="min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
                  <p className="truncate text-sm font-medium leading-tight text-kumo-strong">{accountDisplayName}</p>
                  <p className="mt-0.5 truncate text-[11px] leading-4 text-kumo-subtle">{isAdmin ? translateText("管理员") : translateText("用户")}</p>
                </div>
                <CaretUpDownIcon className="h-3.5 w-3.5 shrink-0 text-kumo-subtle group-data-[collapsible=icon]:hidden" aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side={isDesktopCollapsed ? "right" : "top"} align="start" sideOffset={8} className="min-w-52">
              <DropdownMenuItem onSelect={openAccountDialog}><UserCircleIcon className="h-4 w-4" /><span>{translateText("账号信息")}</span></DropdownMenuItem>
              <DropdownMenuItem onSelect={openChangePasswordDialog}><KeyIcon className="h-4 w-4" /><span>{translateText("修改密码")}</span></DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => { closeMobileNavigation(); void logout(); }}><SignOutIcon className="h-4 w-4" /><span>{translateText("退出登录")}</span></DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarFooter>
      </Sidebar>

      <SidebarInset data-theme-part="workspace" className="pearl-workspace">
        {!isMobile ? (
          <header data-theme-part="header" className="pearl-topbar">
            <div className="pearl-topbar-crumb">
              <span className="text-muted-foreground">{siteTitle}</span>
              <span className="text-muted-foreground/50" aria-hidden="true">/</span>
              <span className="font-medium">{pendingSidebar ? pendingPageTitle(currentPath, pendingSidebar) : activeMenuItem?.label ?? pendingPageTitle(currentPath)}</span>
            </div>
            <div className="pearl-topbar-actions"><LanguageSelector /><ThemeSwitcher /></div>
          </header>
        ) : (
          <div ref={mobileHeaderRef} data-mobile-header="true" className="fixed inset-x-0 top-0 z-40 flex min-h-14 items-center justify-between border-b border-kumo-hairline bg-kumo-base px-3 text-kumo-default md:sticky">
            <div className="flex items-center gap-2">
              <SidebarTrigger className="h-9 w-9 rounded-lg bg-kumo-base" />
              <span className="tracking-tight text-foreground">{activeMenuItem?.label ?? siteTitle}</span>
            </div>
            <div className="flex items-center gap-1.5"><LanguageSelector /><ThemeSwitcher /></div>
          </div>
        )}
        <main data-theme-part="content" data-mobile-main="true" className="min-w-0 flex-1 px-3.5 pb-6 pt-4 sm:px-6 sm:py-6 lg:px-8">
          <div className="mx-auto w-full max-w-[1600px] min-w-0">
            {showPanelUrlRolloutAlert && panelUrlRollout && (
              <Alert variant="destructive" className="mb-4">
                <WarningIcon className="h-4 w-4" />
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <AlertTitle>{translateText("Agent 连接地址通信告警")}</AlertTitle>
                    <AlertDescription className="break-words text-xs sm:text-sm">
                      {failedPanelUrlHosts.length > 3
                        ? translateText("{0} 等 {1} 台主机的 Agent 无法连通新的 Agent 连接地址（{2}），请检查网络或面板地址配置。", [failedPanelUrlPreviewNames, failedPanelUrlHosts.length, panelUrlRollout.targetPanelUrl])
                        : failedPanelUrlHosts.length > 0
                          ? translateText("{0}（共 {1} 台主机）的 Agent 无法连通新的 Agent 连接地址（{2}），请检查网络或面板地址配置。", [failedPanelUrlPreviewNames, failedPanelUrlHosts.length, panelUrlRollout.targetPanelUrl])
                          : translateText("部分主机的 Agent 无法连通新的 Agent 连接地址（{0}），请检查网络或面板地址配置。", [panelUrlRollout.targetPanelUrl])}
                    </AlertDescription>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button type="button" size="sm" variant="outline" onClick={() => navigateFromSidebar("/settings")}>{translateText("前往设置")}</Button>
                    <Button type="button" size="sm" variant="ghost" disabled={dismissPanelUrlAlertMutation.isPending} onClick={() => dismissPanelUrlAlertMutation.mutate({ rolloutId: panelUrlRollout.rolloutId || undefined })}>{translateText("忽略告警")}</Button>
                  </div>
                </div>
              </Alert>
            )}
          </div>
          <div key={location} className="route-content-enter mx-auto w-full max-w-[1600px] min-w-0">{children}</div>
        </main>
      </SidebarInset>

      <Dialog open={showUpgradeDialog} onOpenChange={setShowUpgradeDialog}>
        <DialogContent className="w-[calc(100vw-2rem)] max-w-[560px] overflow-x-hidden sm:max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><RocketLaunchIcon className="h-5 w-5 text-primary" />{translateText("发现新版本")}</DialogTitle>
            <DialogDescription>{translateText("后台升级，完成后自动重启。")}</DialogDescription>
          </DialogHeader>
          <div className="min-w-0 space-y-4 overflow-x-hidden py-2">
            <div className="grid gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-sm sm:grid-cols-2">
              <div className="min-w-0"><p className="text-xs text-muted-foreground">{translateText("当前版本")}</p><p className="mt-1 break-all font-mono">{formatVersionLabel(upgradeStatus?.currentVersion || effectiveUpdateInfo?.currentVersion) || "-"}</p></div>
              <div className="min-w-0"><p className="text-xs text-muted-foreground">{translateText("目标版本")}</p><p className="mt-1 break-all font-mono">{formatVersionLabel(upgradeTargetVersion) || "-"}</p></div>
            </div>
            {["running", "success", "waiting_assets", "error"].includes(String(upgradeJobStatus || "")) && (
              <div className="space-y-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span className="font-medium">{upgradeProgress.label}</span>
                  <span className="text-xs text-muted-foreground">{upgradeProgress.percent}%</span>
                </div>
                <Progress value={upgradeProgress.percent} className="h-2" />
                <div className="grid min-w-0 gap-2 sm:grid-cols-2">
                  {upgradeProgress.steps.map((step) => (
                    <div key={step.label} className="flex min-w-0 items-center gap-2 text-xs">
                      {step.done ? <CheckCircleIcon className="h-3.5 w-3.5 shrink-0 text-emerald-500" /> : step.active ? <SpinnerGapIcon className="justforward-icon-spin h-3.5 w-3.5 shrink-0 text-primary" /> : <span className="h-3.5 w-3.5 shrink-0 rounded-full border border-border" />}
                      <span className={step.done || step.active ? "truncate text-foreground" : "truncate text-muted-foreground"}>{step.label}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {(upgradeJobStatus === "waiting_assets" || (!isPanelVersionTaskVisible && Boolean(effectiveUpdateInfo?.pendingReason))) && (
              <div className="rounded-lg border border-kumo-line bg-kumo-recessed p-3 text-sm text-kumo-default">
                <div className="flex items-center gap-2 font-semibold"><ArrowsClockwiseIcon className="h-4 w-4 shrink-0 text-muted-foreground" />{translateText("发布资产构建中")}</div>
                <p className="mt-2 break-words text-xs leading-5 text-muted-foreground">{(upgradeJobStatus === "waiting_assets" ? displayUpgradeJob?.error : effectiveUpdateInfo?.pendingReason) || translateText("GitHub Actions 正在生成 Docker 镜像，请稍后重新检查更新。")}</p>
              </div>
            )}
            {upgradeJobStatus === "error" && (
              <div className="rounded-lg border border-destructive/35 bg-kumo-recessed p-3 text-sm text-destructive">
                <div className="flex items-center gap-2 font-semibold"><WarningIcon className="h-4 w-4 shrink-0" />{translateText("升级失败")}</div>
                <p className="mt-1 text-xs">{displayUpgradeJob?.error || translateText("升级任务执行失败，请到系统设置查看日志。")}</p>
              </div>
            )}
            {upgradeJobStatus === "success" && (
              <div className="flex items-start gap-2 rounded-lg border border-kumo-line bg-kumo-recessed p-3 text-sm text-kumo-default">
                <CheckCircleIcon className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span className="font-medium">{translateText("升级任务已完成，面板正在重启。{0}。", [upgradeRefreshText])}</span>
              </div>
            )}
          </div>
          <DialogFooter className="gap-2">
            {canDismissPanelUpdateNotice && <Button className="w-full gap-2 sm:w-auto" variant="outline" onClick={dismissPanelUpdateNotice}><BellSlashIcon className="h-4 w-4" />{translateText("不再提醒")}</Button>}
            <Button className="w-full sm:w-auto" variant="outline" onClick={() => setShowUpgradeDialog(false)}>{upgradeJobStatus === "running" ? translateText("后台执行") : translateText("取消")}</Button>
            <Button className="w-full gap-2 sm:w-auto" disabled={!upgradeTargetVersion || !upgradeEnabled || (!isPanelVersionTaskVisible && Boolean(effectiveUpdateInfo?.pendingReason)) || upgradeJobStatus === "running" || upgradeJobStatus === "success" || startUpgradeMutation.isPending} onClick={() => upgradeTargetVersion && startUpgradeMutation.mutate({ targetVersion: upgradeTargetVersion })}>
              {startUpgradeMutation.isPending || upgradeJobStatus === "running" ? <SpinnerGapIcon className="justforward-icon-spin h-4 w-4" /> : <RocketLaunchIcon className="h-4 w-4" />}
              {upgradeJobStatus === "running" ? translateText("升级中...") : translateText("升级")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showChangePassword} onOpenChange={setShowChangePassword}>
        <DialogContent className="w-[calc(100vw-1.5rem)] sm:max-w-md">
          <DialogHeader><DialogTitle className="flex items-center gap-2"><KeyIcon className="h-4 w-4 text-primary" />{translateText("修改密码")}</DialogTitle></DialogHeader>
          <div className="space-y-4 py-1">
            {([
              { id: "old-password", key: "old", label: translateText("当前密码"), placeholder: translateText("请输入当前密码") },
              { id: "new-password", key: "next", label: translateText("新密码"), placeholder: translateText("至少 8 个字符") },
              { id: "confirm-password", key: "confirm", label: translateText("确认新密码"), placeholder: translateText("再次输入新密码") },
            ] as const).map((f) => (
              <div key={f.id} className="space-y-2">
                <Label htmlFor={f.id}>{f.label}</Label>
                <Input id={f.id} type="password" value={passwordForm[f.key]} onChange={(e) => setPasswordForm((p) => ({ ...p, [f.key]: e.target.value }))} placeholder={f.placeholder} />
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowChangePassword(false)}>{translateText("取消")}</Button>
            <Button onClick={handleChangePassword} disabled={changePasswordMutation.isPending}>{changePasswordMutation.isPending ? translateText("修改中...") : translateText("确认修改")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showAccountDialog} onOpenChange={setShowAccountDialog}>
        <DialogContent className="grid max-h-[min(90svh,calc(100svh-1.5rem))] w-[calc(100vw-1.5rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-4 overflow-hidden p-4 sm:max-h-[min(90svh,calc(100svh-3rem))] sm:w-full sm:max-w-xl sm:p-6">
          <DialogHeader><DialogTitle className="flex items-center gap-2"><UserCircleIcon className="h-4 w-4 text-primary" />{translateText("账号信息")}</DialogTitle></DialogHeader>
          <div className="-mx-4 min-h-0 space-y-4 overflow-y-auto overscroll-contain px-4 py-1 sm:-mx-6 sm:px-6">
            <div className={`grid gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-sm ${avatarQuotaUnlimited ? "sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]" : "sm:grid-cols-[minmax(0,0.7fr)_minmax(0,1.15fr)_minmax(96px,0.45fr)]"}`}>
              <div className="flex min-w-0 flex-col justify-center">
                <p className="text-xs text-muted-foreground">{translateText("账号")}</p>
                <p className="mt-2 truncate text-sm font-medium">{user?.username || "-"}</p>
              </div>
              <div className="min-w-0 space-y-2">
                <Label htmlFor="account-display-name" className="text-xs text-muted-foreground">{translateText("显示名称")}</Label>
                <div className="flex items-center gap-2">
                  <Input id="account-display-name" value={displayNameDraft} onChange={(e) => setDisplayNameDraft(e.target.value)} maxLength={DISPLAY_NAME_MAX_LENGTH} placeholder={user?.username || translateText("请输入显示名称")} className="h-9 min-w-0 flex-1" />
                  <Button type="button" size="sm" className="h-9 shrink-0" onClick={handleSaveDisplayName} disabled={updateProfileMutation.isPending}>{updateProfileMutation.isPending ? translateText("保存中...") : translateText("保存")}</Button>
                </div>
              </div>
              {!avatarQuotaUnlimited && (
                <div className="flex min-w-0 flex-col justify-center">
                  <p className="text-xs text-muted-foreground">{translateText("今日剩余")}</p>
                  <p className="mt-1.5 truncate text-sm font-medium">{avatarQuotaRemaining} / {avatarQuota?.limit ?? 3}{translateText(" 次")}</p>
                </div>
              )}
            </div>
            <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
              <AvatarPicker value={avatarDraft} onChange={setAvatarDraft} fallback={user?.id || user?.username} disabled={avatarBusy || avatarQuotaExhausted} randomDisabled={avatarQuotaExhausted} randomLoading={randomAvatarMutation.isPending} onRandom={() => randomAvatarMutation.mutate()} onError={(msg) => toast.error(msg)} controlsClassName="items-center" previewClassName="h-14 w-14" gridClassName="grid-cols-5 sm:grid-cols-6" />
            </div>
            {avatarQuotaExhausted && <div className="rounded-lg border border-primary/20 bg-primary/5 p-3 text-sm text-primary">{translateText("今日头像修改次数已用完，明天可继续修改。")}</div>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowAccountDialog(false)} disabled={avatarBusy}>{translateText("关闭")}</Button>
            <Button onClick={handleSaveAvatar} disabled={avatarBusy || avatarQuotaExhausted}>{updateAvatarMutation.isPending ? translateText("保存中...") : translateText("保存头像")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
