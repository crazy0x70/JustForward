import { getFormatLocale, t as translateText } from "@/i18n";
import AuthCaptchaSettingsFields from "@/components/AuthCaptchaSettingsFields";
import AgentPanelUrlSection from "@/components/settings/AgentPanelUrlSection";
import BackupRestoreSection from "@/components/settings/BackupRestoreSection";
import PanelLogsSection from "@/components/settings/PanelLogsSection";
import { formatBytes } from "@/lib/formatBytes";
import { normalizeAuthCaptchaProvider, type AuthCaptchaProvider } from "@shared/authCaptcha";
import { useAuth } from "@/_core/hooks/useAuth";
import DashboardLayout from "@/components/DashboardLayout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { OptimisticSwitch } from "@/components/ui/switch";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { SlidingTabsList } from "@/components/ui/sliding-tabs";
import DataSectionLoading from "@/components/DataSectionLoading";
import { pollingInterval } from "@/lib/polling";
import { isAuthenticationFailure } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";
import { getPanelUpgradeProgress, PANEL_UPGRADE_REFRESH_DELAY_SECONDS, pickLatestUpdateInfo, setManualUpdateCheckPending } from "@/lib/panelUpgrade";
import { compressImageFile, imageDataUrlSize } from "@/lib/imageUpload";
import { cn } from "@/lib/utils";
import { FORWARD_PROTOCOL_LABELS, FORWARD_TYPES, TUNNEL_PROTOCOLS, normalizeForwardProtocolSettings, type ForwardProtocolSettings } from "@shared/forwardTypes";
import { formatVersionLabel } from "@shared/versions";
import {
  ArrowsClockwiseIcon, DatabaseIcon, FileTextIcon, GlobeIcon, ImageIcon, RocketLaunchIcon, ShieldCheckIcon,
  ShieldIcon, SlidersIcon, SpinnerGapIcon, UploadSimpleIcon, WarningIcon, WifiHighIcon,
} from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useRef, useState, useEffect } from "react";
import { toast } from "@/lib/localizedToast";
import { translateErrorNotificationText } from "@/i18n/messages";
import { useLocation } from "wouter";
import { useUrlTab } from "@/hooks/useUrlTab";
import { BRAND_LOGO_MAX_BYTES } from "@shared/avatar";
import { JustForwardLogo } from "@/components/JustForwardLogo";

const getUpgradeProgress = (job: any) => getPanelUpgradeProgress(job, translateText, {
  success: translateText("升级完成"), runningFallback: translateText("等待服务重启"), idle: translateText("等待升级"),
});
const isValidWebPort = (value: string) => { const n = Number(value); return Number.isInteger(n) && n >= 1 && n <= 65535; };
const directForwardProtocolKeys = [...FORWARD_TYPES] as const;
const tunnelForwardProtocolKeys = [...TUNNEL_PROTOCOLS];
const settingsTabs = ["system", "backup", "logs"] as const;
type SettingsTab = typeof settingsTabs[number];

function SettingsContent() {
  const { user } = useAuth();
  const [, setLocation] = useLocation();
  const [activeTab, handleTabChange] = useUrlTab<SettingsTab>({ values: settingsTabs, defaultValue: "system", queryKey: "tab" });
  const settingsTabItems = [
    { value: "system", label: translateText("系统配置"), icon: SlidersIcon },
    { value: "backup", label: translateText("备份恢复"), icon: DatabaseIcon },
    { value: "logs", label: translateText("面板日志"), icon: FileTextIcon },
  ] as const;
  useEffect(() => { if (user && user.role !== "admin") setLocation("/"); }, [user, setLocation]);

  const { data: systemSettings } = trpc.system.adminSettings.useQuery(undefined, { enabled: user?.role === "admin" });
  const panelUrl = (() => {
    const explicit = systemSettings?.panelPublicUrl?.trim();
    if (explicit) return explicit;
    if (typeof window === "undefined") return "";
    const bPort = Number(systemSettings?.backendPort || 0), wPort = Number(systemSettings?.webPort || 0);
    if (window.location.protocol === "http:" && bPort >= 1 && bPort <= 65535 && bPort !== wPort) {
      try { const u = new URL(window.location.origin); u.port = u.protocol === "http:" && bPort === 80 ? "" : String(bPort); return u.origin; } catch { return window.location.origin; }
    }
    return window.location.origin;
  })();

  if (user?.role !== "admin") return null;

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div><h1 className="text-xl sm:text-2xl font-bold tracking-tight">{translateText("系统设置")}</h1></div>
      </div>
      <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-4">
        <SlidingTabsList items={settingsTabItems} activeValue={activeTab} onValueChange={handleTabChange} ariaLabel={translateText("系统设置")} minItemWidthRem={7.5} />
        <TabsContent value="system" className="space-y-4"><SystemInfoSection /><PersonalizationSettingsSection /></TabsContent>
        <TabsContent value="backup" className="space-y-4"><BackupRestoreSection panelUrl={panelUrl} /></TabsContent>
        <TabsContent value="logs" className="space-y-4"><PanelLogsSection /></TabsContent>
      </Tabs>
    </div>
  );
}

type PersonalizationSaveKey = "title" | "logo";

function PersonalizationSettingsSection() {
  const utils = trpc.useUtils();
  const { data: settings, isLoading } = trpc.system.adminSettings.useQuery();
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const savingSectionRef = useRef<PersonalizationSaveKey | null>(null);
  const [siteTitleInput, setSiteTitleInput] = useState("JustForward");
  const [siteLogoDataUrl, setSiteLogoDataUrl] = useState("");
  const [savingSection, setSavingSection] = useState<PersonalizationSaveKey | null>(null);
  const [compressingLogo, setCompressingLogo] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setSiteTitleInput((settings as any).siteTitle || (settings as any).siteName || "JustForward");
    setSiteLogoDataUrl(settings.siteLogoDataUrl || "");
  }, [settings]);

  const updateSettingsMutation = trpc.system.updateSettings.useMutation({
    onSuccess: async () => {
      const key = savingSectionRef.current;
      await Promise.all([utils.system.adminSettings.invalidate(), utils.system.getSettings.invalidate(), utils.system.publicInfo.invalidate()]);
      toast.success(key === "logo" ? translateText("Logo 已保存") : translateText("网站标题已保存"));
    },
    onError: (err) => toast.error(err.message || translateText("保存失败")),
    onSettled: () => { savingSectionRef.current = null; setSavingSection(null); },
  });

  const personalizationSaving = updateSettingsMutation.isPending;
  const isSavingPersonalization = (key: PersonalizationSaveKey) => savingSection === key && personalizationSaving;
  const savePersonalizationSection = (key: PersonalizationSaveKey, payload: Parameters<typeof updateSettingsMutation.mutate>[0]) => {
    if (personalizationSaving) return;
    savingSectionRef.current = key; setSavingSection(key);
    updateSettingsMutation.mutate(payload);
  };
  const handleLogoUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      setCompressingLogo(true);
      const res = await compressImageFile(file, { maxBytes: BRAND_LOGO_MAX_BYTES, maxSide: 512, preferredType: file.type === "image/png" ? "image/png" : "image/webp", minQuality: 0.55 });
      setSiteLogoDataUrl(res.dataUrl);
      toast.success(translateText("Logo 已处理为 {0}", [formatBytes(res.size)]));
    } catch (err: any) { toast.error(err?.message || translateText("Logo 上传失败")); }
    finally { setCompressingLogo(false); if (logoInputRef.current) logoInputRef.current.value = ""; }
  };
  const handleSaveLogo = () => {
    if (siteLogoDataUrl && imageDataUrlSize(siteLogoDataUrl) > BRAND_LOGO_MAX_BYTES) { toast.error(translateText("Logo 超过 100KB，请重新上传")); return; }
    savePersonalizationSection("logo", { siteLogoDataUrl });
  };

  if (isLoading) return null;
  return (
    <div className="space-y-4">
      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader><CardTitle className="flex items-center gap-2 text-base"><GlobeIcon className="h-4 w-4 text-primary" />{translateText("网站标题")}</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input value={siteTitleInput} onChange={(e) => setSiteTitleInput(e.target.value.slice(0, 64))} placeholder="JustForward" className="flex-1" />
              <Button type="button" onClick={() => savePersonalizationSection("title", { siteTitle: siteTitleInput.trim().slice(0, 64) })} disabled={isSavingPersonalization("title")} className="gap-2">
                {isSavingPersonalization("title") && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}{translateText("保存")}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader><CardTitle className="flex items-center gap-2 text-base"><ImageIcon className="h-4 w-4 text-primary" />Logo</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center gap-4">
              <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-recessed">
                {siteLogoDataUrl ? <img src={siteLogoDataUrl} alt={translateText("Logo 预览")} className="h-full w-full object-contain p-2" /> : <JustForwardLogo size={48} alt={translateText("默认 Logo")} />}
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap gap-2">
                  <input ref={logoInputRef} type="file" accept="image/*" className="hidden" onChange={(e) => handleLogoUpload(e.target.files?.[0])} />
                  <Button type="button" variant="outline" onClick={() => logoInputRef.current?.click()} disabled={compressingLogo || isSavingPersonalization("logo")}>
                    {compressingLogo ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : <UploadSimpleIcon className="h-4 w-4" />}{translateText("上传 Logo")}
                  </Button>
                  <Button type="button" variant="outline" onClick={() => setSiteLogoDataUrl("")} disabled={!siteLogoDataUrl || compressingLogo || isSavingPersonalization("logo")}>
                    <ArrowsClockwiseIcon className="h-4 w-4" />{translateText("还原默认")}
                  </Button>
                  <Button type="button" onClick={handleSaveLogo} disabled={compressingLogo || isSavingPersonalization("logo")} className="gap-2">
                    {isSavingPersonalization("logo") && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}{translateText("保存 Logo")}
                  </Button>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

type SystemSettingsSaveKey = "panelUrl" | "authCaptcha";

function SystemInfoSection() {
  const utils = trpc.useUtils();
  const { data: settings, isLoading } = trpc.system.adminSettings.useQuery();
  const { data: cachedCheckUpdate } = trpc.system.checkUpdate.useQuery(undefined, { enabled: false });
  const { data: upgradeStatus, refetch: refetchUpgradeStatus } = trpc.system.upgradeStatus.useQuery(undefined, {
    refetchInterval: (q) => (isAuthenticationFailure(q.state.error) ? false : ["running", "waiting_assets"].includes(String((q.state.data as any)?.job?.status || "")) ? pollingInterval("fast") : false),
    refetchIntervalInBackground: true, refetchOnReconnect: true,
  });

  const [panelUrlInput, setPanelUrlInput] = useState("");
  const [backendPortInput, setBackendPortInput] = useState("");
  const [webPortInput, setWebPortInput] = useState("");
  const [showWebPortConfirm, setShowWebPortConfirm] = useState(false);
  const [webPortCountdown, setWebPortCountdown] = useState(5);

  const [captcha, setCaptcha] = useState({
    enabled: true, provider: "random" as AuthCaptchaProvider, siteKey: "", secretKey: "",
    secretConfigured: false, secretMasked: "", clearSecret: false,
  });
  const [allowPrivateRuleTargets, setAllowPrivateRuleTargets] = useState(false);
  const [forwardProtocols, setForwardProtocols] = useState<ForwardProtocolSettings>(() => normalizeForwardProtocolSettings());
  const [updateAutoCheckEnabled, setUpdateAutoCheckEnabled] = useState(true);
  const [showForwardProtocolDialog, setShowForwardProtocolDialog] = useState(false);
  const [savingSetting, setSavingSetting] = useState<SystemSettingsSaveKey | null>(null);
  const [lastStartedPanelUrlRolloutId, setLastStartedPanelUrlRolloutId] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [showUpgradeConfirm, setShowUpgradeConfirm] = useState(false);

  const previousUpgradeStatus = useRef<string | null>(null);
  const lastPanelUpdateCheck = useRef(0);

  useEffect(() => {
    if (!settings) return;
    const s = settings as any;
    setPanelUrlInput(s.panelPublicUrl || "");
    setBackendPortInput(Number(s.backendPort || 0) > 0 ? String(s.backendPort) : "");
    setWebPortInput(String(s.webPort || 54321));
    setCaptcha({
      enabled: s.authCaptchaEnabled ?? true, provider: normalizeAuthCaptchaProvider(s.authCaptchaProvider),
      siteKey: String(s.authTurnstileSiteKey || ""), secretKey: "",
      secretConfigured: Boolean(s.authTurnstileSecretKeyConfigured), secretMasked: String(s.authTurnstileSecretKeyMasked || ""), clearSecret: false,
    });
    setAllowPrivateRuleTargets(s.allowPrivateRuleTargets === true || s.allowPrivateRuleTargets === "true");
    setUpdateAutoCheckEnabled(s.upgrade?.autoCheckEnabled !== false);
    setForwardProtocols(normalizeForwardProtocolSettings(s.forwardProtocols));
  }, [settings]);

  useEffect(() => {
    if (!showWebPortConfirm) return;
    setWebPortCountdown(5);
    const timer = window.setInterval(() => setWebPortCountdown((v) => (v <= 1 ? (window.clearInterval(timer), 0) : v - 1)), 1000);
    return () => window.clearInterval(timer);
  }, [showWebPortConfirm]);

  useEffect(() => {
    const status = upgradeStatus?.job?.status;
    if (!status || status === "idle") return;
    if (previousUpgradeStatus.current === "running") {
      if (status === "success") toast.success(translateText("面板升级成功，{0} 秒后自动刷新", [PANEL_UPGRADE_REFRESH_DELAY_SECONDS]));
      else if (status === "waiting_assets") toast.info(upgradeStatus?.job?.error || translateText("发布资产仍在构建中，请稍后重试"));
      else if (status === "error") toast.error(upgradeStatus?.job?.error || translateText("面板升级失败"));
    }
    previousUpgradeStatus.current = status;
  }, [upgradeStatus?.job?.status, upgradeStatus?.job?.error]);

  const invalidateSystemSettings = (includePublic = false) => {
    void utils.system.adminSettings.invalidate();
    void utils.system.getSettings.invalidate();
    if (includePublic) void utils.system.publicInfo.invalidate();
  };
  const portNotSupportedAlert = (
    <Alert><WarningIcon className="h-4 w-4" /><AlertTitle>{translateText("当前环境不支持后台修改端口")}</AlertTitle><AlertDescription>{translateText("请在服务环境变量或启动脚本中修改监听端口。")}</AlertDescription></Alert>
  );

  const updateSettingsMutation = trpc.system.updateSettings.useMutation({
    onSuccess: (result, variables) => {
      invalidateSystemSettings(true);
      void utils.system.upgradeStatus.invalidate();
      if (variables?.panelPublicUrl !== undefined) {
        if (result?.panelUrlRollout) { utils.system.panelUrlRolloutStatus.setData(undefined, result.panelUrlRollout); setLastStartedPanelUrlRolloutId(result.panelUrlRollout.rolloutId); }
        else void utils.system.panelUrlRolloutStatus.invalidate();
      }
      toast.success(translateText("面板设置已保存"));
    },
    onError: (err) => toast.error(err.message || translateText("保存失败")),
    onSettled: () => setSavingSetting(null),
  });
  const immediateSwitchMutation = trpc.system.updateSettings.useMutation();
  const updateWebPortMutation = trpc.system.updateWebPort.useMutation({
    onSuccess: (r) => {
      invalidateSystemSettings();
      if (r.restartScheduled) toast.success(translateText("Web 端口已修改为 {0}，服务正在重启", [r.port]));
      else toast.info(translateText("Web 端口未变化"));
      setShowWebPortConfirm(false);
    },
    onError: (e) => toast.error(e.message || translateText("修改 Web 端口失败")),
  });
  const updateBackendPortMutation = trpc.system.updateBackendPort.useMutation({
    onSuccess: (r) => {
      invalidateSystemSettings();
      toast.success(!r.port ? translateText("已恢复与 Web 服务共用监听端口") : r.sharedWithWebPort ? translateText("面板后端监听端口已保存为 {0}（当前与 Web 端口共用）", [r.port]) : translateText("面板后端监听端口已更新为 {0}", [r.port]));
    },
    onError: (e) => toast.error(e.message || translateText("保存失败")),
  });
  const startUpgradeMutation = trpc.system.startUpgrade.useMutation({
    onSuccess: async (r) => {
      if (r?.pendingReason) toast.info(r.pendingReason); else toast.success(translateText("升级任务已启动"));
      await refetchUpgradeStatus();
    },
    onError: (e) => toast.error(e.message || translateText("启动升级失败")),
  });

  const saveSystemSettings = (key: SystemSettingsSaveKey, payload: Parameters<typeof updateSettingsMutation.mutate>[0]) => { setSavingSetting(key); updateSettingsMutation.mutate(payload); };
  const isSavingSetting = (key: SystemSettingsSaveKey) => savingSetting === key && updateSettingsMutation.isPending;

  const webPortDisplay = Number(settings?.webPort || settings?.webPortManagement?.publicPort || 54321);
  const isDockerWebPort = !!settings?.webPortManagement?.docker;
  const backendPortDisplay = Number(settings?.backendPort || settings?.backendPortManagement?.publicPort || 0);
  const isDockerBackendPort = !!settings?.backendPortManagement?.docker;

  const handleSavePanelUrl = () => {
    const v = panelUrlInput.trim();
    if (v && !/^https?:\/\//i.test(v)) { toast.error(translateText("面板后端地址必须以 http:// 或 https:// 开头")); return; }
    saveSystemSettings("panelUrl", { panelPublicUrl: v });
  };
  const handleSaveBackendPort = () => {
    if (!settings?.backendPortManagement?.enabled) { toast.info(translateText("当前环境不支持在后台修改后端端口。")); return; }
    const trimmed = backendPortInput.trim();
    if (!trimmed) { if (backendPortDisplay === 0) toast.info(translateText("面板后端监听端口未变化")); else updateBackendPortMutation.mutate({ port: null }); return; }
    if (!isValidWebPort(trimmed)) { toast.error(translateText("请输入有效的后端监听端口（1-65535），或留空共用 Web 端口")); return; }
    const port = Math.floor(Number(trimmed));
    if (port === backendPortDisplay) { toast.info(translateText("面板后端监听端口未变化")); return; }
    updateBackendPortMutation.mutate({ port });
  };
  const openWebPortConfirm = () => {
    if (!settings?.webPortManagement?.enabled) { toast.info(translateText("当前环境不支持在后台修改 Web 端口。")); return; }
    if (!isValidWebPort(webPortInput)) { toast.error(translateText("端口必须是 1-65535 的数字")); return; }
    if (Math.floor(Number(webPortInput)) === webPortDisplay) { toast.info(translateText("端口未变化")); return; }
    setShowWebPortConfirm(true);
  };
  const confirmWebPortChange = () => {
    if (!isValidWebPort(webPortInput)) { toast.error(translateText("端口必须是 1-65535 的数字")); return; }
    updateWebPortMutation.mutate({ port: Math.floor(Number(webPortInput)), confirmed: true });
  };
  const handleSaveTurnstileKeys = () => {
    const payload: Record<string, unknown> = { authTurnstileSiteKey: captcha.siteKey.trim() };
    if (captcha.secretKey.trim()) payload.authTurnstileSecretKey = captcha.secretKey.trim();
    else if (captcha.clearSecret) payload.clearAuthTurnstileSecretKey = true;
    saveSystemSettings("authCaptcha", payload as any);
  };
  const handleAuthCaptchaProviderChange = (provider: AuthCaptchaProvider) => {
    const prev = captcha.provider;
    setCaptcha((c) => ({ ...c, provider }));
    immediateSwitchMutation.mutate({ authCaptchaProvider: provider }, {
      onSuccess: () => { invalidateSystemSettings(true); toast.success(translateText("面板设置已保存")); },
      onError: (e) => { setCaptcha((c) => ({ ...c, provider: prev })); toast.error(e.message || translateText("保存失败")); },
    });
  };
  const handleCheckUpdate = async () => {
    const now = Date.now(), waitMs = 60_000 - (now - lastPanelUpdateCheck.current);
    if (waitMs > 0) { toast.info(translateText("请 {0} 秒后重试", [Math.ceil(waitMs / 1000)])); return; }
    try {
      setCheckingUpdate(true); setManualUpdateCheckPending(true); lastPanelUpdateCheck.current = now;
      await utils.system.checkUpdate.cancel(undefined);
      const fresh = await utils.system.checkUpdate.fetch({ force: true });
      utils.system.checkUpdate.setData(undefined, fresh);
      utils.system.upgradeStatus.setData(undefined, (prev) => (prev ? { ...prev, update: fresh } : prev));
      void refetchUpgradeStatus();
      if (fresh?.error) toast.error(translateErrorNotificationText(fresh.error));
      else if (fresh?.hasUpdate) toast.success(translateText("版本检查完成"));
      else if (fresh?.pendingReason) toast.info(fresh.pendingReason);
      else toast.info(translateText("版本检查完成"));
    } catch (err: any) { toast.error(err?.message || translateText("检查更新失败")); }
    finally { setManualUpdateCheckPending(false); setCheckingUpdate(false); }
  };

  const updateInfo = pickLatestUpdateInfo(cachedCheckUpdate, upgradeStatus?.update);
  const canStartPanelUpgrade = !!upgradeStatus?.upgradeEnabled && !!updateInfo?.hasUpdate && !updateInfo?.pendingReason;
  const isUpgradeRunning = upgradeStatus?.job.status === "running";
  const upgradeProgress = getUpgradeProgress(upgradeStatus?.job);
  const upgradeErrorLogs = (upgradeStatus?.job?.logs || []).slice(-80).join("\n");
  const directEnabledCount = directForwardProtocolKeys.filter((k) => forwardProtocols[k]).length;
  const tunnelEnabledCount = tunnelForwardProtocolKeys.filter((k) => forwardProtocols[k]).length;

  if (isLoading) return <DataSectionLoading label={translateText("正在加载系统设置")} minHeight="min-h-[220px]" />;

  return (
    <div className="space-y-4">
      <Card className="border-kumo-hairline bg-kumo-base">
        <CardHeader className="responsive-actions space-y-0 gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1.5 sm:flex-1 sm:basis-40">
            <CardTitle className="flex items-center gap-2 text-base"><ShieldCheckIcon className="h-4 w-4 text-primary" />{translateText("转发协议总开关")}</CardTitle>
          </div>
          <Button variant="outline" className="w-full gap-2 sm:w-auto" onClick={() => { setForwardProtocols(normalizeForwardProtocolSettings(settings?.forwardProtocols)); setShowForwardProtocolDialog(true); }}>
            <SlidersIcon className="h-4 w-4" />{translateText("管理协议开关")}
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            {([
              [translateText("全部协议"), directEnabledCount + tunnelEnabledCount, directForwardProtocolKeys.length + tunnelForwardProtocolKeys.length],
              [translateText("端口转发"), directEnabledCount, directForwardProtocolKeys.length],
              [translateText("隧道协议"), tunnelEnabledCount, tunnelForwardProtocolKeys.length],
            ] as const).map(([label, enabledCount, totalCount]) => (
              <div key={label} className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="mt-1 text-lg font-semibold">{enabledCount} / {totalCount}</p>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
            <p className="min-w-0 text-sm font-medium">{translateText("允许普通用户转发到本地/内网地址")}</p>
            <OptimisticSwitch
              className="shrink-0" aria-label={translateText("允许普通用户转发到本地/内网地址")} checked={allowPrivateRuleTargets}
              onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ allowPrivateRuleTargets: checked } as any)}
              onToggleSuccess={(checked) => { setAllowPrivateRuleTargets(checked); invalidateSystemSettings(); toast.success(translateText("内网转发限制已更新")); }}
              onToggleError={(err) => toast.error(err instanceof Error ? err.message : translateText("保存失败"))}
            />
          </div>
        </CardContent>
      </Card>

      <div className={cn("grid gap-4", !isDockerWebPort && "xl:grid-cols-2")}>
        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader><CardTitle className="flex items-center gap-2 text-base"><GlobeIcon className="h-4 w-4 text-primary" />{translateText("面板后端地址")}</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <AgentPanelUrlSection panelUrlInput={panelUrlInput} configuredPanelUrl={String((settings as any)?.panelPublicUrl || "")} onPanelUrlInputChange={setPanelUrlInput} onSave={handleSavePanelUrl} saving={isSavingSetting("panelUrl")} startedRolloutId={lastStartedPanelUrlRolloutId} />
            {!isDockerBackendPort && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="settings-backend-port">{translateText("后端监听端口")}</Label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input id="settings-backend-port" type="number" inputMode="numeric" min={1} max={65535} placeholder={translateText("留空则共用 Web 端口（{0}）", [webPortDisplay])} value={backendPortInput} onChange={(e) => setBackendPortInput(e.target.value.replace(/\D/g, "").slice(0, 5))} disabled={!settings?.backendPortManagement?.enabled} className="flex-1" />
                    <Button onClick={handleSaveBackendPort} disabled={!settings?.backendPortManagement?.enabled || updateBackendPortMutation.isPending}>{translateText("保存端口")}</Button>
                  </div>
                </div>
                {!settings?.backendPortManagement?.enabled && backendPortDisplay > 0 && portNotSupportedAlert}
              </>
            )}
          </CardContent>
        </Card>

        {!isDockerWebPort && (
          <Card className="border-kumo-hairline bg-kumo-base">
            <CardHeader><CardTitle className="flex items-center gap-2 text-base"><WifiHighIcon className="h-4 w-4 text-primary" />{translateText("Web 服务监听端口")}</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="settings-web-port">{translateText("前端监听端口")}</Label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input id="settings-web-port" type="number" inputMode="numeric" min={1} max={65535} value={webPortInput} onChange={(e) => setWebPortInput(e.target.value.replace(/\D/g, "").slice(0, 5))} disabled={!settings?.webPortManagement?.enabled} className="flex-1" />
                  <Button onClick={openWebPortConfirm} disabled={!settings?.webPortManagement?.enabled || updateWebPortMutation.isPending}>{translateText("修改端口")}</Button>
                </div>
              </div>
              {!settings?.webPortManagement?.enabled && portNotSupportedAlert}
            </CardContent>
          </Card>
        )}
      </div>

      <Card className="border-kumo-hairline bg-kumo-base">
        <CardHeader><CardTitle className="flex items-center gap-2 text-base"><ShieldIcon className="h-4 w-4 shrink-0 text-primary" />{translateText("登录人机验证")}</CardTitle></CardHeader>
        <CardContent>
          <AuthCaptchaSettingsFields
            enabled={captcha.enabled} provider={captcha.provider} turnstileSiteKey={captcha.siteKey} turnstileSecretKey={captcha.secretKey}
            turnstileSecretKeyConfigured={captcha.secretConfigured} turnstileSecretKeyMasked={captcha.secretMasked} clearTurnstileSecretKey={captcha.clearSecret}
            onEnabledChange={(v) => setCaptcha((c) => ({ ...c, enabled: v }))}
            onEnabledChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ authCaptchaEnabled: checked })}
            onEnabledSuccess={(checked) => { setCaptcha((c) => ({ ...c, enabled: checked })); invalidateSystemSettings(true); toast.success(translateText("面板设置已保存")); }}
            onEnabledError={(err) => toast.error(err instanceof Error ? err.message : translateText("保存失败"))}
            onProviderChange={handleAuthCaptchaProviderChange}
            onTurnstileSiteKeyChange={(v) => setCaptcha((c) => ({ ...c, siteKey: v }))}
            onTurnstileSecretKeyChange={(v) => setCaptcha((c) => ({ ...c, secretKey: v, clearSecret: v ? false : c.clearSecret }))}
            onClearTurnstileSecretKey={() => setCaptcha((c) => ({ ...c, secretKey: "", clearSecret: true }))}
            onSaveTurnstile={handleSaveTurnstileKeys} savingTurnstile={isSavingSetting("authCaptcha")}
          />
        </CardContent>
      </Card>

      <Card className="@container/panel-upgrade min-w-0 border-kumo-hairline bg-kumo-base">
        <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5"><CardTitle className="flex items-center gap-2 text-base"><RocketLaunchIcon className="h-4 w-4 text-primary" />{translateText("版本升级")}</CardTitle></div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid min-w-0 gap-3 @min-[20rem]/panel-upgrade:grid-cols-2 @min-[38rem]/panel-upgrade:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(14rem,1.2fr)]">
            <div className="min-w-0 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
              <p className="text-xs text-muted-foreground">{translateText("当前面板版本")}</p>
              <p className="mt-1 break-all font-mono text-sm">{formatVersionLabel(upgradeStatus?.currentVersion || settings?.version) || "-"}</p>
            </div>
            <div className="min-w-0 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
              <p className="text-xs text-muted-foreground">{translateText("当前 Agent 目标版本")}</p>
              <p className="mt-1 break-all font-mono text-sm">{formatVersionLabel(upgradeStatus?.currentAgentVersion || settings?.agentVersion) || "-"}</p>
            </div>
            <div className="col-span-full flex min-w-0 items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 @min-[38rem]/panel-upgrade:col-span-1">
              <p className="min-w-0 text-sm font-medium">{translateText("自动检查更新")}</p>
              <OptimisticSwitch
                className="shrink-0" aria-label={translateText("自动检查更新")} checked={updateAutoCheckEnabled}
                onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ updateAutoCheckEnabled: checked })}
                onToggleSuccess={(checked) => { setUpdateAutoCheckEnabled(checked); invalidateSystemSettings(true); toast.success(translateText("自动检查更新已{0}", [checked ? translateText("开启") : translateText("关闭")])); }}
                onToggleError={(err) => toast.error(err instanceof Error ? err.message : translateText("自动检查更新失败"))}
              />
            </div>
          </div>

          {updateInfo?.error && (
            <Alert variant="destructive"><WarningIcon className="h-4 w-4" /><AlertTitle>{translateText("检查更新失败")}</AlertTitle><AlertDescription>{translateErrorNotificationText(updateInfo.error)}</AlertDescription></Alert>
          )}

          {updateInfo?.hasUpdate && (
            <div className="rounded-xl border border-primary/30 bg-primary/10 p-4 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-[1_1_14rem] items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground"><RocketLaunchIcon className="h-5 w-5" /></div>
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm font-semibold text-primary">{translateText("发现新版本 ")}{updateInfo.latestVersion}</p>
                    <p className="mt-1 break-words text-xs text-muted-foreground">
                      {translateText("来源：")}
                      {(updateInfo as any)?.mirror === "cnb" ? (updateInfo.source === "release" ? "CNB Release" : "CNB") : (updateInfo.source === "release" ? "GitHub Release" : updateInfo.source === "tag" ? "GitHub Tag" : "GitHub")}
                      {updateInfo.publishedAt ? translateText("，发布时间：{0}", [new Date(updateInfo.publishedAt).toLocaleString(getFormatLocale())]) : ""}
                    </p>
                  </div>
                </div>
                <Badge className="w-fit shrink-0 whitespace-nowrap">{translateText("可升级")}</Badge>
              </div>
            </div>
          )}

          {updateInfo && !updateInfo.error && updateInfo.pendingReason && (
            <Alert><WarningIcon className="h-4 w-4" /><AlertTitle>{translateText("发布资产构建中")}</AlertTitle><AlertDescription>{updateInfo.pendingReason}</AlertDescription></Alert>
          )}

          {updateInfo && !updateInfo.error && !updateInfo.pendingReason && !updateInfo.hasUpdate && (
            <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-sm text-muted-foreground">
              {translateText("当前已是最新版本，上次检查时间：")}{new Date(updateInfo.checkedAt).toLocaleString(getFormatLocale())}
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={handleCheckUpdate} disabled={checkingUpdate || isUpgradeRunning} className="gap-2">
              <ArrowsClockwiseIcon className={`h-4 w-4 ${checkingUpdate ? "justforward-icon-spin" : ""}`} />{translateText("检查更新")}
            </Button>
            <Button onClick={() => { if (!updateInfo?.latestVersion) toast.error(translateText("请先检查更新")); else setShowUpgradeConfirm(true); }} disabled={!canStartPanelUpgrade || isUpgradeRunning || startUpgradeMutation.isPending} className="gap-2">
              <RocketLaunchIcon className="h-4 w-4" />{isUpgradeRunning ? translateText("升级中...") : translateText("升级")}
            </Button>
          </div>

          {upgradeStatus?.job && upgradeStatus.job.status !== "idle" && (
            <div className="rounded-xl border border-kumo-hairline bg-kumo-recessed p-4">
              <div className="flex items-center justify-between text-xs text-muted-foreground"><span>{upgradeProgress.label}</span><span>{upgradeProgress.percent}%</span></div>
              <Progress value={upgradeProgress.percent} className="mt-2 h-2" />
              {upgradeStatus.job.status === "error" && (
                <div className="mt-3 space-y-2">
                  {upgradeStatus.job.error && <p className="text-xs font-medium text-destructive">{upgradeStatus.job.error}</p>}
                  <pre className="max-h-52 overflow-auto rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs leading-relaxed text-destructive">{upgradeErrorLogs || translateText("暂无异常日志")}</pre>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Web Port Confirm Dialog */}
      <Dialog open={showWebPortConfirm} onOpenChange={setShowWebPortConfirm}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><WarningIcon className="h-5 w-5 text-amber-500" />{translateText("确认修改 Web 端口")}</DialogTitle>
            <DialogDescription>{translateText("将 Web 监听端口从 {0} 修改为 {1}，保存后服务会自动重启。", [webPortDisplay, webPortInput])}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowWebPortConfirm(false)} disabled={updateWebPortMutation.isPending}>{translateText("取消")}</Button>
            <Button onClick={confirmWebPortChange} disabled={webPortCountdown > 0 || updateWebPortMutation.isPending}>
              {webPortCountdown > 0 ? translateText("确认修改（{0}s）", [webPortCountdown]) : translateText("确认并重启")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showForwardProtocolDialog} onOpenChange={(open) => { if (open) setForwardProtocols(normalizeForwardProtocolSettings(settings?.forwardProtocols)); setShowForwardProtocolDialog(open); }}>
        <DialogContent className="flex max-h-[calc(100svh-1.5rem)] w-[calc(100vw-0.75rem)] max-w-[42rem] flex-col gap-3 overflow-hidden p-3 sm:max-h-[92svh] sm:w-full sm:max-w-3xl sm:p-6">
          <DialogHeader className="shrink-0 pr-8"><DialogTitle className="flex items-center gap-2"><ShieldCheckIcon className="h-5 w-5 text-primary" />{translateText("转发协议总开关")}</DialogTitle></DialogHeader>
          <div className="-mx-1 min-h-0 overflow-y-auto overscroll-contain px-1 pb-1">
            <div className="grid gap-3 min-[360px]:grid-cols-2">
              {([
                { title: translateText("端口转发"), keys: directForwardProtocolKeys },
                { title: translateText("隧道协议"), keys: tunnelForwardProtocolKeys },
              ]).map((group) => (
                <div key={group.title} className="space-y-2 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                  <p className="text-sm font-medium">{group.title}</p>
                  <div className="flex flex-col gap-2">
                    {group.keys.map((key) => (
                      <div key={key} className="flex min-h-10 items-center justify-between gap-2 rounded-md border border-kumo-hairline bg-kumo-base px-3 py-2">
                        <span className="min-w-0 truncate text-sm">{FORWARD_PROTOCOL_LABELS[key]}</span>
                        <OptimisticSwitch
                          className="shrink-0" aria-label={FORWARD_PROTOCOL_LABELS[key]} checked={forwardProtocols[key]}
                          onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ forwardProtocols: { [key]: checked } as any })}
                          onToggleSuccess={(checked) => { setForwardProtocols((c) => ({ ...c, [key]: checked })); invalidateSystemSettings(); }}
                          onToggleError={(err) => toast.error(err instanceof Error ? err.message : translateText("保存失败"))}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <DialogFooter className="shrink-0 gap-2 border-t border-kumo-hairline pt-3 sm:border-0 sm:pt-0">
            <Button variant="outline" onClick={() => setShowForwardProtocolDialog(false)}>{translateText("关闭")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showUpgradeConfirm} onOpenChange={setShowUpgradeConfirm}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><RocketLaunchIcon className="h-5 w-5 text-primary" />{translateText("确认升级并重启")}</DialogTitle>
            <DialogDescription>{translateText("即将升级到 {0}。", [formatVersionLabel(updateInfo?.latestVersion) || "-"])}</DialogDescription>
          </DialogHeader>
          <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-sm">
            <div className="flex items-center justify-between"><span className="text-muted-foreground">{translateText("当前版本")}</span><code>{formatVersionLabel(upgradeStatus?.currentVersion || settings?.version) || "-"}</code></div>
            <div className="mt-2 flex items-center justify-between"><span className="text-muted-foreground">{translateText("目标版本")}</span><code>{formatVersionLabel(updateInfo?.latestVersion) || "-"}</code></div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setShowUpgradeConfirm(false)}>{translateText("取消")}</Button>
            <Button className="gap-2" disabled={startUpgradeMutation.isPending || isUpgradeRunning} onClick={() => { if (!updateInfo?.latestVersion) return; setShowUpgradeConfirm(false); startUpgradeMutation.mutate({ targetVersion: updateInfo.latestVersion }); }}>
              <RocketLaunchIcon className="h-4 w-4" />{translateText("确认升级")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function Settings() {
  return <DashboardLayout><SettingsContent /></DashboardLayout>;
}
