import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import AuthCaptchaSettingsFields from "@/components/AuthCaptchaSettingsFields";
import { normalizeAuthCaptchaProvider, type AuthCaptchaProvider } from "@shared/authCaptcha";
import { useAuth } from "@/_core/hooks/useAuth";
import DashboardLayout from "@/components/DashboardLayout";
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
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { OptimisticSwitch, Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SlidingTabsList } from "@/components/ui/sliding-tabs";
import DataSectionLoading from "@/components/DataSectionLoading";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval, isAuthenticationFailure } from "@/lib/queryPolicy";
import { assessPanelBackendUrl } from "@/lib/panelBackendUrlWarning";
import { trpc } from "@/lib/trpc";
import { PANEL_UPGRADE_REFRESH_DELAY_SECONDS } from "@/lib/panelUpgrade";
import { compressImageFile, imageDataUrlSize } from "@/lib/imageUpload";
import { downloadTextFile, type TextDownloadFile } from "@/lib/fileDownload";
import { cn } from "@/lib/utils";
import {
  FORWARD_PROTOCOL_LABELS,
  FORWARD_TYPES,
  TUNNEL_PROTOCOLS,
  normalizeForwardProtocolSettings,
  type ForwardProtocolSettings,
} from "@shared/forwardTypes";
import { normalizeGithubAcceleratorUrl } from "@shared/githubAccelerator";
import { formatVersionLabel } from "@shared/versions";
import {
  ArrowRightIcon,
  ArrowsClockwiseIcon,
  CheckCircleIcon,
  DatabaseIcon,
  DownloadSimpleIcon,
  FileTextIcon,
  GithubLogoIcon,
  GlobeIcon,
  ImageIcon,
  RocketLaunchIcon,
  ShieldCheckIcon,
  ShieldIcon,
  SlidersIcon,
  SpinnerGapIcon,
  UploadSimpleIcon,
  WarningIcon,
  WifiHighIcon,
} from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useMemo, useRef, useState, useEffect } from "react";
import { toast } from "@/lib/localizedToast";
import { translateErrorNotificationText } from "@/i18n/messages";
import { useLocation } from "wouter";
import { useUrlTab } from "@/hooks/useUrlTab";
import { BRAND_LOGO_MAX_BYTES } from "@shared/avatar";
import { JustForwardLogo } from "@/components/JustForwardLogo";

function getUpgradeProgress(job: any) {
  const status = job?.status || "idle";
  const logs = Array.isArray(job?.logs) ? job.logs.join("\n") : "";
  const matched = (patterns: RegExp[]) => patterns.some((pattern) => pattern.test(logs));
  const steps = [
    {
      label: translateText("准备升级"),
      done: status !== "idle" && matched([/开始升级/i, /Starting panel/i, /start/i]),
    },
    {
      label: translateText("检查发布资产"),
      done: matched([
        /Release assets/i,
        /Checking release assets/i,
        /not available yet/i,
        /still building/i,
        /发布资产/i,
        /构建完成/i,
        /Docker image/i,
      ]),
    },
    {
      label: translateText("下载或拉取资产"),
      done: matched([
        /Pulling image/i,
        /Downloaded newer image/i,
        /Image is up to date/i,
        /load metadata/i,
        /load build context/i,
        /transferring context/i,
        /downloaded/i,
      ]),
    },
    {
      label: translateText("安装并重启"),
      done: matched([/Container .* (Creating|Created|Starting|Started|restarting)/i, /Container restarting/i, /docker compose up/i, /已启动/i, /recreate/i, /Restarting container/i]),
    },
  ];

  if (status === "success") {
    return { percent: 100, label: translateText("升级完成"), steps: steps.map((step) => ({ ...step, done: true, active: false })) };
  }
  if (status === "waiting_assets") {
    return { percent: 34, label: translateText("等待 GitHub Actions 构建发布资产"), steps: steps.map((step, index) => ({ ...step, done: index === 0, active: index === 1 })) };
  }
  if (status === "error") {
    const doneCount = steps.filter((step) => step.done).length;
    const activeIndex = Math.min(doneCount, steps.length - 1);
    return { percent: Math.max(10, doneCount * 22), label: translateText("升级异常"), steps: steps.map((step, index) => ({ ...step, active: index === activeIndex && !step.done })) };
  }
  if (status === "running") {
    const doneCount = steps.filter((step) => step.done).length;
    const activeIndex = Math.min(doneCount, steps.length - 1);
    const activeStep = steps[activeIndex]?.label || translateText("等待服务重启");
    return { percent: Math.min(92, Math.max(12, doneCount * 22 + 8)), label: activeStep, steps: steps.map((step, index) => ({ ...step, active: index === activeIndex && !step.done })) };
  }
  return { percent: 0, label: translateText("等待升级"), steps: steps.map((step) => ({ ...step, active: false })) };
}

function formatDatabaseSwitchDuration(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return translateText("{0} 秒", [seconds]);
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return remainingSeconds > 0 ? translateText("{0} 分 {1} 秒", [minutes, remainingSeconds]) : translateText("{0} 分钟", [minutes]);
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? translateText("{0} 小时 {1} 分", [hours, remainingMinutes]) : translateText("{0} 小时", [hours]);
}

const defaultGithubAcceleratorUrl = "https://mirror.ghproxy.com";

function isValidWebPort(value: string) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

const directForwardProtocolKeys = [...FORWARD_TYPES] as const;
const tunnelForwardProtocolKeys = [...TUNNEL_PROTOCOLS];
const LOG_PAGE_SIZE = 200;
type PanelLogLevel = "all" | "info" | "warn" | "error" | "log";
type PanelLogSummary = Record<PanelLogLevel, number>;
const EMPTY_PANEL_LOG_SUMMARY: PanelLogSummary = { all: 0, info: 0, warn: 0, error: 0, log: 0 };

function normalizePanelLogSummary(summary?: Partial<PanelLogSummary> | null): PanelLogSummary {
  return {
    all: Number(summary?.all) || 0,
    info: Number(summary?.info) || 0,
    warn: Number(summary?.warn) || 0,
    error: Number(summary?.error) || 0,
    log: Number(summary?.log) || 0,
  };
}

const settingsTabs = ["system", "backup", "logs"] as const;
type SettingsTab = typeof settingsTabs[number];
const settingsTabItems = [
  { value: "system", label: translateText("系统配置"), icon: SlidersIcon },
  { value: "backup", label: translateText("备份恢复"), icon: DatabaseIcon },
  { value: "logs", label: translateText("面板日志"), icon: FileTextIcon },
] as const;

type DatabaseType = "sqlite" | "mysql" | "postgresql";
type BackupSummaryCache = {
  userCount: number;
  hostCount: number;
  ruleCount: number;
  tunnelCount: number;
  forwardGroupCount: number;
  hasExistingData: boolean;
  cachedAt?: number;
};
type BackupTaskProgress = {
  percent: number;
  step: string;
  detail: string;
  status: "running" | "success" | "error";
};

const backupSummaryCacheKey = "justforward.settings.backupSummary";
const zeroBackupSummary: BackupSummaryCache = {
  userCount: 0,
  hostCount: 0,
  ruleCount: 0,
  tunnelCount: 0,
  forwardGroupCount: 0,
  hasExistingData: false,
};

function normalizeBackupSummaryCache(value: any): BackupSummaryCache {
  return {
    userCount: Math.max(0, Number(value?.userCount || 0)),
    hostCount: Math.max(0, Number(value?.hostCount || 0)),
    ruleCount: Math.max(0, Number(value?.ruleCount || 0)),
    tunnelCount: Math.max(0, Number(value?.tunnelCount || 0)),
    forwardGroupCount: Math.max(0, Number(value?.forwardGroupCount || 0)),
    hasExistingData: !!value?.hasExistingData,
    cachedAt: Number(value?.cachedAt || 0) || undefined,
  };
}

function readBackupSummaryCache(): BackupSummaryCache | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(backupSummaryCacheKey);
    if (!raw) return null;
    return normalizeBackupSummaryCache(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeBackupSummaryCache(summary: BackupSummaryCache) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(backupSummaryCacheKey, JSON.stringify({ ...summary, cachedAt: Date.now() }));
  } catch {
    // Local cache is only a display optimization.
  }
}

function BackupTaskProgressView({ progress }: { progress: BackupTaskProgress | null }) {
  if (!progress) return null;
  return (
    <div className="rounded-lg border border-primary/15 bg-primary/5 p-4">
      <div className="flex items-center justify-between gap-3 text-sm">
        <div className="flex min-w-0 items-center gap-2">
          {progress.status === "running"
            ? <SpinnerGapIcon className="h-4 w-4 shrink-0 animate-spin text-primary" />
            : progress.status === "success"
              ? <CheckCircleIcon className="h-4 w-4 shrink-0 text-primary" />
              : <WarningIcon className="h-4 w-4 shrink-0 text-destructive" />}
          <span className="truncate font-medium">{progress.step}</span>
        </div>
        <span className="shrink-0 tabular-nums">{progress.percent}%</span>
      </div>
      <Progress value={progress.percent} className="mt-3" />
      <p className="mt-2 text-xs text-muted-foreground">{progress.detail}</p>
    </div>
  );
}

function formatBytes(bytes: number) {
  const value = Number(bytes || 0);
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.max(0, value)} B`;
}

function SettingsContent() {
  const { user } = useAuth();
  const [, setLocation] = useLocation();
  const [activeTab, handleTabChange] = useUrlTab<SettingsTab>({
    values: settingsTabs,
    defaultValue: "system",
    queryKey: "tab",
  });

  useEffect(() => {
    if (user && user.role !== "admin") {
      setLocation("/");
    }
  }, [user, setLocation]);

  const { data: systemSettings } = trpc.system.adminSettings.useQuery(undefined, {
    enabled: user?.role === "admin",
  });
  const panelUrl = (() => {
    const explicit = systemSettings?.panelPublicUrl?.trim();
    if (explicit) return explicit;
    if (typeof window === "undefined") return "";
    const configuredBackendPort = Number(systemSettings?.backendPort || 0);
    const configuredWebPort = Number(systemSettings?.webPort || 0);
    if (
      window.location.protocol === "http:"
      && configuredBackendPort >= 1
      && configuredBackendPort <= 65535
      && configuredBackendPort !== configuredWebPort
    ) {
      try {
        const url = new URL(window.location.origin);
        const isDefault = url.protocol === "http:" && configuredBackendPort === 80;
        url.port = isDefault ? "" : String(configuredBackendPort);
        return url.origin;
      } catch {
        return window.location.origin;
      }
    }
    return window.location.origin;
  })();

  if (user?.role !== "admin") return null;

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight">{translateText("系统设置")}</h1>
        </div>
      </div>

      <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-4">
        <SlidingTabsList
          items={settingsTabItems}
          activeValue={activeTab}
          onValueChange={handleTabChange}
          ariaLabel={translateText("系统设置")}
          minItemWidthRem={7.5}
        />

        <TabsContent value="system" className="space-y-4">
          <SystemInfoSection />
          <PersonalizationSettingsSection />
        </TabsContent>

        <TabsContent value="backup" className="space-y-4">
          <BackupRestoreSection panelUrl={panelUrl} />
        </TabsContent>

        <TabsContent value="logs" className="space-y-4">
          <PanelLogsSection />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function PanelLogsSection() {
  const [panelLogLevel, setPanelLogLevel] = useState<PanelLogLevel>("all");
  const [exportLevel, setExportLevel] = useState<PanelLogLevel>("all");
  const [panelLogOffset, setPanelLogOffset] = useState(0);
  const panelLogSummaryRef = useRef<PanelLogSummary>(EMPTY_PANEL_LOG_SUMMARY);

  const { data: panelLogs, isLoading: panelLogsLoading, isFetching: panelLogsFetching, refetch: refetchPanelLogs } = trpc.system.panelLogs.useQuery({
    level: panelLogLevel,
    limit: LOG_PAGE_SIZE,
    offset: panelLogOffset,
  }, {
    placeholderData: (previousData) => previousData,
    refetchInterval: adaptivePollingInterval(pollingInterval("log")),
  });

  const exportLogsMutation = trpc.system.exportPanelLogs.useMutation({
    onSuccess: (data) => {
      try {
        downloadTextFile(data.filename, data.content, data.mimeType || "text/plain;charset=utf-8");
        toast.success(translateText("已导出 {0} 条日志", [data.count]));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : translateText("日志已生成，但浏览器保存文件失败"));
      }
    },
    onError: (err) => toast.error(err.message || translateText("导出日志失败")),
  });

  const clearLogsMutation = trpc.system.clearPanelLogs.useMutation({
    onSuccess: async () => {
      toast.success(translateText("日志已清空"));
      setPanelLogOffset(0);
      await refetchPanelLogs();
    },
    onError: (err) => toast.error(err.message || translateText("清空日志失败")),
  });

  const logLevelClass = (level: string) => {
    if (level === "error") return "text-destructive";
    if (level === "warn") return "text-amber-600 dark:text-amber-400";
    if (level === "info") return "text-primary";
    return "text-muted-foreground";
  };

  const panelLogEntries = panelLogs?.logs || [];
  const resetPanelLogs = (level: PanelLogLevel) => {
    setPanelLogLevel(level);
    setPanelLogOffset(0);
  };
  const refreshPanelLogs = () => {
    if (panelLogOffset === 0) {
      refetchPanelLogs();
      return;
    }
    setPanelLogOffset(0);
  };
  const panelLogStart = panelLogEntries.length > 0 ? (panelLogs?.offset || 0) + 1 : 0;
  const panelLogEnd = (panelLogs?.offset || 0) + panelLogEntries.length;
  if (panelLogs?.summary) {
    panelLogSummaryRef.current = normalizePanelLogSummary(panelLogs.summary as Partial<PanelLogSummary>);
  }
  const summary = panelLogSummaryRef.current;
  const levelTabs = [
    { value: "all", label: translateText("全部"), count: summary.all || 0 },
    { value: "info", label: "Info", count: summary.info || 0 },
    { value: "warn", label: "Warn", count: summary.warn || 0 },
    { value: "error", label: "Error", count: summary.error || 0 },
    { value: "log", label: "Log", count: summary.log || 0 },
  ] as const;

  return (
    <div className="flex flex-col gap-4">
      <Card className="border-kumo-hairline bg-kumo-base">
        <CardHeader>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                <FileTextIcon className="h-4 w-4 text-primary" />
                {translateText("面板日志")}
              </CardTitle>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="flex items-center gap-2">
                <Select value={exportLevel} onValueChange={(value) => setExportLevel(value as typeof exportLevel)}>
                  <SelectTrigger className="h-9 w-28">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {levelTabs.map((tab) => (
                      <SelectItem key={tab.value} value={tab.value}>{tab.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => exportLogsMutation.mutate({ level: exportLevel })}
                  disabled={exportLogsMutation.isPending}
                >
                  <DownloadSimpleIcon className="h-3.5 w-3.5" />
                  {translateText("导出日志")}
                </Button>
              </div>
              <Button variant="outline" size="sm" onClick={refreshPanelLogs} disabled={panelLogsFetching}>
                {translateText("刷新")}
              </Button>
              <Button variant="destructive" size="sm" onClick={() => clearLogsMutation.mutate()} disabled={clearLogsMutation.isPending}>
                {translateText("清空日志")}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <Tabs value={panelLogLevel} onValueChange={(v) => resetPanelLogs(v as typeof panelLogLevel)} className="space-y-3">
            <TabsList className="grid h-auto w-full grid-cols-2 bg-muted/50 sm:grid-cols-5">
              {levelTabs.map((tab) => (
                <TabsTrigger key={tab.value} value={tab.value} className="min-w-0 gap-1.5 text-xs">
                  {tab.label}
                  <span className="rounded bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">{tab.count}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {panelLogsLoading ? (
            <DataSectionLoading label={translateText("正在加载面板日志")} minHeight="h-80" />
          ) : (
            <div className="h-80 overflow-y-auto overflow-x-hidden rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 font-mono text-xs leading-relaxed">
              {panelLogEntries.length === 0 ? (
                <div className="flex h-full items-center justify-center text-muted-foreground">{translateText("暂无日志")}</div>
              ) : (
                <div className="space-y-1">
                  {panelLogEntries.map((entry: any) => (
                    <div key={entry.id} className="grid gap-2 sm:grid-cols-[150px_56px_1fr]">
                      <span className="text-muted-foreground">{new Date(entry.createdAt).toLocaleString(getFormatLocale())}</span>
                      <span className={logLevelClass(entry.level)}>{String(entry.level).toUpperCase()}</span>
                      <span className="whitespace-pre-wrap break-words text-foreground/90">{entry.message}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="mt-3 flex flex-col gap-2 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
            <span>
              {translateText("当前显示 ")}{panelLogStart}-{panelLogEnd} / {panelLogs?.total || 0}{translateText(" 条")}
              {panelLogsFetching && !panelLogsLoading ? translateText("，正在刷新") : ""}
            </span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPanelLogOffset(Math.max(0, panelLogOffset - LOG_PAGE_SIZE))}
                disabled={panelLogsFetching || panelLogOffset <= 0}
              >
                {translateText("较新")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPanelLogOffset(panelLogs?.nextOffset || 0)}
                disabled={panelLogsFetching || !panelLogs?.hasMore}
              >
                {translateText("更早")}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function BackupRestoreSection({ panelUrl }: { panelUrl: string }) {
  const utils = trpc.useUtils();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const defaultSqlitePath = "/data/justforward.db";

  const [backupPassword, setBackupPassword] = useState("");
  const [backupPasswordConfirm, setBackupPasswordConfirm] = useState("");
  const [importPassword, setImportPassword] = useState("");
  const [importContent, setImportContent] = useState("");
  const [importFilename, setImportFilename] = useState("");
  const [importFileEncrypted, setImportFileEncrypted] = useState<boolean | null>(null);
  const [showImportConfirm, setShowImportConfirm] = useState(false);
  const [exportProgress, setExportProgress] = useState<BackupTaskProgress | null>(null);
  const [pendingBackupDownload, setPendingBackupDownload] = useState<TextDownloadFile | null>(null);
  const [backupSaveCooldown, setBackupSaveCooldown] = useState(false);
  const backupSaveCooldownTimerRef = useRef<number | null>(null);
  const exportStageTimerRef = useRef<number | null>(null);
  const importStageTimerRef = useRef<number | null>(null);
  const [importProgress, setImportProgress] = useState<BackupTaskProgress | null>(null);

  const [databaseSwitchType, setDatabaseSwitchType] = useState<DatabaseType>("sqlite");
  const [databaseSwitchMysql, setDatabaseSwitchMysql] = useState({
    host: "127.0.0.1",
    port: 3306,
    user: "justforward",
    password: "",
    database: "justforward",
    ssl: false,
  });
  const [databaseSwitchPostgresql, setDatabaseSwitchPostgresql] = useState({
    host: "127.0.0.1",
    port: 5432,
    user: "justforward",
    password: "",
    database: "justforward",
    ssl: false,
  });
  const [databaseSwitchSqlitePath, setDatabaseSwitchSqlitePath] = useState(defaultSqlitePath);
  const [testedDatabaseSwitchKey, setTestedDatabaseSwitchKey] = useState("");
  const [databaseSwitchValidationError, setDatabaseSwitchValidationError] = useState("");
  const [databaseSwitchJobId, setDatabaseSwitchJobId] = useState<string | null>(null);
  const [reportedDatabaseSwitchJobId, setReportedDatabaseSwitchJobId] = useState<string | null>(null);
  const [showDatabaseSwitchConfirm, setShowDatabaseSwitchConfirm] = useState(false);
  const [cachedBackupSummary, setCachedBackupSummary] = useState<BackupSummaryCache | null>(() => readBackupSummaryCache());

  const { data: databaseSwitchStatus } = trpc.system.databaseSwitchStatus.useQuery(undefined, {
    refetchInterval: adaptivePollingInterval(pollingInterval("normal")),
  });
  const { data: backupSummary } = trpc.system.backupSummary.useQuery(undefined, {
    staleTime: 60_000,
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  const { data: databaseSwitchJob } = trpc.system.databaseSwitchJob.useQuery(
    { jobId: databaseSwitchJobId || "" },
    {
      enabled: !!databaseSwitchJobId,
      refetchInterval: (query) => {
        const status = query.state.data?.status;
        if (status === "success" || status === "failed") return false;
        return adaptivePollingInterval(1200)(query);
      },
    },
  );

  const actualDefaultSqlitePath = databaseSwitchStatus?.defaultSqlitePath || defaultSqlitePath;
  const databaseSwitchConfig = useMemo(
    () =>
      databaseSwitchType === "mysql"
        ? { type: "mysql" as const, mysql: databaseSwitchMysql }
        : databaseSwitchType === "postgresql"
          ? { type: "postgresql" as const, postgresql: databaseSwitchPostgresql }
          : { type: "sqlite" as const, sqlite: { path: databaseSwitchSqlitePath || actualDefaultSqlitePath } },
    [actualDefaultSqlitePath, databaseSwitchMysql, databaseSwitchPostgresql, databaseSwitchSqlitePath, databaseSwitchType],
  );
  const databaseSwitchConfigKey = useMemo(() => JSON.stringify(databaseSwitchConfig), [databaseSwitchConfig]);
  const databaseSwitchExternal = databaseSwitchType === "postgresql" ? databaseSwitchPostgresql : databaseSwitchMysql;
  const setDatabaseSwitchExternal = databaseSwitchType === "postgresql" ? setDatabaseSwitchPostgresql : setDatabaseSwitchMysql;
  const databaseSwitchExternalDefaultPort = databaseSwitchType === "postgresql" ? 5432 : 3306;
  const isDatabaseSwitchTested = testedDatabaseSwitchKey === databaseSwitchConfigKey;
  const databaseSwitchRunning = databaseSwitchJob?.status === "pending" || databaseSwitchJob?.status === "running";
  const databaseSwitchFailed = databaseSwitchJob?.status === "failed";
  const databaseSwitchSucceeded = databaseSwitchJob?.status === "success";
  const databaseSwitchElapsed = databaseSwitchJob
    ? formatDatabaseSwitchDuration((databaseSwitchJob.finishedAt || Date.now()) - databaseSwitchJob.startedAt)
    : translateText("0 秒");
  const databaseSwitchUpdatedAgo = databaseSwitchJob
    ? formatDatabaseSwitchDuration(Date.now() - (databaseSwitchJob.updatedAt || databaseSwitchJob.startedAt))
    : translateText("0 秒");

  useEffect(() => {
    if (!backupSummary) return;
    const nextSummary = normalizeBackupSummaryCache(backupSummary);
    setCachedBackupSummary(nextSummary);
    writeBackupSummaryCache(nextSummary);
  }, [backupSummary]);

  useEffect(() => {
    const activeJob = databaseSwitchStatus?.activeJob;
    if (!databaseSwitchJobId && activeJob?.id) {
      setDatabaseSwitchJobId(activeJob.id);
    }
  }, [databaseSwitchJobId, databaseSwitchStatus?.activeJob]);

  useEffect(() => {
    if (!databaseSwitchStatus?.defaultSqlitePath) return;
    setDatabaseSwitchSqlitePath((current) => (
      !current || current === defaultSqlitePath ? databaseSwitchStatus.defaultSqlitePath : current
    ));
  }, [databaseSwitchStatus?.defaultSqlitePath]);

  useEffect(() => {
    if (!databaseSwitchJob || reportedDatabaseSwitchJobId === databaseSwitchJob.id) return;
    if (databaseSwitchJob.status === "success") {
      toast.success(databaseSwitchJob.message || translateText("数据库切换完成"));
      utils.system.backupSummary.invalidate();
      utils.system.databaseSwitchStatus.invalidate();
      setReportedDatabaseSwitchJobId(databaseSwitchJob.id);
      if (databaseSwitchJob.restartRequired) {
        window.setTimeout(() => window.location.reload(), 3000);
      }
    }
    if (databaseSwitchJob.status === "failed") {
      toast.error(databaseSwitchJob.error || translateText("数据库切换失败"));
      setReportedDatabaseSwitchJobId(databaseSwitchJob.id);
    }
  }, [databaseSwitchJob, reportedDatabaseSwitchJobId, utils.system.backupSummary, utils.system.databaseSwitchStatus]);

  const finishExportProgress = (next: BackupTaskProgress) => {
    setExportProgress(next);
  };
  const finishImportProgress = (next: BackupTaskProgress) => {
    setImportProgress(next);
  };

  const startBackupSaveCooldown = () => {
    setBackupSaveCooldown(true);
    if (backupSaveCooldownTimerRef.current !== null) {
      window.clearTimeout(backupSaveCooldownTimerRef.current);
    }
    backupSaveCooldownTimerRef.current = window.setTimeout(() => {
      backupSaveCooldownTimerRef.current = null;
      setBackupSaveCooldown(false);
    }, 1500);
  };

  useEffect(() => () => {
    if (backupSaveCooldownTimerRef.current !== null) {
      window.clearTimeout(backupSaveCooldownTimerRef.current);
    }
    if (exportStageTimerRef.current !== null) {
      window.clearTimeout(exportStageTimerRef.current);
    }
    if (importStageTimerRef.current !== null) {
      window.clearTimeout(importStageTimerRef.current);
    }
  }, []);

  const exportBackupMutation = trpc.system.exportPanelBackup.useMutation({
    onSuccess: (data) => {
      const backupFile: TextDownloadFile = {
        filename: data.filename,
        content: data.content,
        mimeType: data.mimeType || "application/json;charset=utf-8",
      };
      setExportProgress({
        percent: 92,
        step: translateText("正在准备下载文件"),
        detail: translateText("备份文件 {0} 已生成，浏览器即将保存。", [data.filename]),
        status: "running",
      });
      setBackupPassword("");
      setBackupPasswordConfirm("");
      setPendingBackupDownload(backupFile);
      startBackupSaveCooldown();
      try {
        downloadTextFile(backupFile.filename, backupFile.content, backupFile.mimeType);
        finishExportProgress({
          percent: 100,
          step: translateText("备份文件已生成"),
          detail: translateText("已请求浏览器保存；若浏览器没有开始下载，可点击“再次保存已生成备份”。"),
          status: "success",
        });
        toast.success(translateText("备份文件已生成"));
      } catch {
        finishExportProgress({
          percent: 100,
          step: translateText("备份已生成，浏览器保存失败"),
          detail: translateText("无需重新导出，请点击“再次保存已生成备份”重试。"),
          status: "error",
        });
        toast.error(translateText("备份已生成，但浏览器未能保存文件，请点击重新保存"));
      }
    },
    onError: (err) => {
      finishExportProgress({
        percent: 100,
        step: translateText("备份生成失败"),
        detail: err.message || translateText("服务器生成备份失败"),
        status: "error",
      });
      toast.error(err.message || translateText("服务器生成备份失败"));
    },
  });

  const importBackupMutation = trpc.system.importPanelBackup.useMutation({
    onSuccess: async (result: any) => {
      const insertedRows = Number(result.insertedRows || 0);
      const updatedRows = Number(result.updatedRows || 0);
      const reusedRows = Number(result.reusedRows || 0);
      const skippedRows = Number(result.skippedRows || 0);
      setImportProgress({
        percent: 88,
        step: translateText("正在刷新面板数据"),
        detail: translateText("备份已导入，正在更新当前页面的数据概览。"),
        status: "running",
      });
      setShowImportConfirm(false);
      setImportPassword("");
      setImportContent("");
      setImportFilename("");
      setImportFileEncrypted(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      await utils.invalidate();
      finishImportProgress({
        percent: 100,
        step: result.alreadyImported
          ? translateText("已阻止重复导入")
          : result.partial
            ? translateText("备份已部分恢复")
            : result.mode === "incremental"
              ? translateText("增量导入完成")
              : translateText("备份恢复完成"),
        detail: result.alreadyImported
          ? translateText("该备份文件已经导入过，本次未再次写入数据。")
          : translateText("可用数据已导入：新增 {0} 条，更新 {1} 条，复用 {2} 条，跳过 {3} 条。", [insertedRows, updatedRows, reusedRows, skippedRows]),
        status: "success",
      });
      if (result.alreadyImported) {
        toast.warning(translateText("该备份已经导入过，已阻止重复写入"));
      } else if (result.partial) {
        toast.warning(result.warnings?.[0] || translateText("备份已部分恢复，跳过 {0} 条；其余数据已经导入", [skippedRows]));
      } else {
        toast.success(result.mode === "incremental" ? translateText("增量导入完成，当前面板数据已保留") : translateText("备份恢复完成"));
      }
    },
    onError: (err) => {
      finishImportProgress({
        percent: 100,
        step: translateText("备份恢复失败"),
        detail: err.message || translateText("恢复备份失败"),
        status: "error",
      });
      toast.error(err.message || translateText("恢复备份失败"));
    },
  });

  useEffect(() => {
    if (!exportBackupMutation.isPending) return;
    const timer = window.setInterval(() => {
      setExportProgress((current) => {
        if (!current || current.status !== "running") return current;
        const nextPercent = Math.min(86, current.percent + (current.percent < 70 ? 3 : 1));
        return {
          percent: nextPercent,
          step: nextPercent >= 78 ? translateText("等待服务器完成导出") : current.step,
          detail: nextPercent >= 78 ? translateText("数据量较大时导出会多花一些时间，请保持当前页面打开。") : current.detail,
          status: "running",
        };
      });
    }, 1800);
    return () => window.clearInterval(timer);
  }, [exportBackupMutation.isPending]);

  useEffect(() => {
    if (!importBackupMutation.isPending) return;
    const timer = window.setInterval(() => {
      setImportProgress((current) => {
        if (!current || current.status !== "running") return current;
        const nextPercent = Math.min(84, current.percent + (current.percent < 65 ? 3 : 1));
        return {
          percent: nextPercent,
          step: nextPercent >= 74 ? translateText("等待服务器完成恢复") : current.step,
          detail: nextPercent >= 74 ? translateText("备份文件较大时恢复会多花一些时间，请不要关闭页面。") : current.detail,
          status: "running",
        };
      });
    }, 1800);
    return () => window.clearInterval(timer);
  }, [importBackupMutation.isPending]);

  const testDatabaseSwitchMutation = trpc.system.testDatabaseSwitchTarget.useMutation({
    onSuccess: (data, variables) => {
      setTestedDatabaseSwitchKey(JSON.stringify(variables));
      setDatabaseSwitchValidationError("");
      toast.success(data.message || translateText("目标数据库连接及写入权限测试通过"));
    },
    onError: (err) => {
      setTestedDatabaseSwitchKey("");
      const message = err.message || translateText("目标数据库连接或迁移写入权限验证失败");
      setDatabaseSwitchValidationError(message);
      toast.error(message);
    },
  });

  useEffect(() => {
    setDatabaseSwitchValidationError("");
  }, [databaseSwitchConfigKey]);

  const startDatabaseSwitchMutation = trpc.system.startDatabaseSwitch.useMutation({
    onSuccess: (job) => {
      setDatabaseSwitchJobId(job.id);
      setReportedDatabaseSwitchJobId(null);
      setShowDatabaseSwitchConfirm(false);
      toast.success(translateText("数据库迁移切换任务已开始"));
    },
    onError: (err) => toast.error(err.message || translateText("启动数据库切换失败")),
  });

  const displayBackupSummary = backupSummary
    ? normalizeBackupSummaryCache(backupSummary)
    : cachedBackupSummary || zeroBackupSummary;
  const backupSummaryReady = !!backupSummary;
  const hasExistingData = !!displayBackupSummary.hasExistingData;

  const handleExportBackup = () => {
    const trimmedPassword = backupPassword;
    const trimmedConfirm = backupPasswordConfirm;
    const isEncryptedExport = trimmedPassword.length > 0 || trimmedConfirm.length > 0;
    if (isEncryptedExport) {
      if (trimmedPassword.length < 8) {
        toast.error(translateText("备份密码至少需要 8 位"));
        return;
      }
      if (trimmedPassword !== trimmedConfirm) {
        toast.error(translateText("两次输入的备份密码不一致"));
        return;
      }
    }
    setExportProgress({
      percent: 12,
      step: translateText("正在读取面板数据"),
      detail: translateText("正在整理用户、主机、规则、隧道和系统配置。"),
      status: "running",
    });
    if (exportStageTimerRef.current !== null) {
      window.clearTimeout(exportStageTimerRef.current);
    }
    exportStageTimerRef.current = window.setTimeout(() => {
      exportStageTimerRef.current = null;
      setExportProgress((current) => current?.status === "running"
        ? {
            percent: 62,
            step: isEncryptedExport ? translateText("正在加密备份内容") : translateText("正在生成无密码备份"),
            detail: isEncryptedExport
              ? translateText("备份文件会使用当前输入的密码加密保存。")
              : translateText("正在生成标准 JSON 格式备份文件。"),
            status: "running",
          }
        : current);
    }, 800);
    exportBackupMutation.mutate({ password: isEncryptedExport ? trimmedPassword : "" });
  };

  const handleRetryBackupDownload = () => {
    if (!pendingBackupDownload || backupSaveCooldown) return;
    startBackupSaveCooldown();
    try {
      downloadTextFile(
        pendingBackupDownload.filename,
        pendingBackupDownload.content,
        pendingBackupDownload.mimeType,
      );
      finishExportProgress({
        percent: 100,
        step: translateText("已再次请求浏览器保存"),
        detail: translateText("若下载仍未开始，请检查当前浏览器对该站点的下载权限。"),
        status: "success",
      });
      toast.success(translateText("已再次请求浏览器保存备份文件"));
    } catch {
      finishExportProgress({
        percent: 100,
        step: translateText("浏览器保存失败"),
        detail: translateText("请检查当前浏览器的下载权限后再次重试。"),
        status: "error",
      });
      toast.error(translateText("当前浏览器未能保存文件，请检查该站点的下载权限"));
    }
  };

  const handleBackupFileChange = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 50 * 1024 * 1024) {
      toast.error(translateText("备份文件过大"));
      return;
    }
    const text = await file.text();
    setImportContent(text);
    setImportFilename(file.name);
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && parsed.encrypted === false) {
        setImportFileEncrypted(false);
      } else {
        setImportFileEncrypted(true);
      }
    } catch {
      setImportFileEncrypted(true);
    }
  };

  const openImportConfirm = () => {
    if (!backupSummaryReady) {
      toast.info(translateText("正在读取当前面板数据，请稍后再恢复"));
      return;
    }
    if (!importContent) {
      toast.error(translateText("请选择备份文件"));
      return;
    }
    if (importFileEncrypted !== false && !importPassword) {
      toast.error(translateText("该备份已加密，请输入备份密码"));
      return;
    }
    setShowImportConfirm(true);
  };

  const confirmImportBackup = () => {
    setImportProgress({
      percent: 15,
      step: translateText("正在读取备份文件"),
      detail: importFilename ? translateText("正在处理 {0}。", [importFilename]) : translateText("正在处理已选择的备份文件。"),
      status: "running",
    });
    if (importStageTimerRef.current !== null) {
      window.clearTimeout(importStageTimerRef.current);
    }
    importStageTimerRef.current = window.setTimeout(() => {
      importStageTimerRef.current = null;
      setImportProgress((current) => current?.status === "running"
        ? {
            percent: 48,
            step: importFileEncrypted === false ? translateText("正在校验备份结构") : translateText("正在解密备份内容"),
            detail: translateText("正在准备恢复主机、规则、隧道和系统配置。"),
            status: "running",
          }
        : current);
    }, 700);
    importBackupMutation.mutate({
      content: importContent,
      password: importFileEncrypted === false ? "" : importPassword,
      targetPanelUrl: panelUrl || undefined,
      confirmed: true,
    });
  };

  const handleTestDatabaseSwitch = () => {
    setTestedDatabaseSwitchKey("");
    setDatabaseSwitchValidationError("");
    testDatabaseSwitchMutation.mutate(databaseSwitchConfig);
  };

  const openDatabaseSwitchConfirm = () => {
    if (databaseSwitchStatus?.blockedReason) {
      toast.error(databaseSwitchStatus.blockedReason);
      return;
    }
    if (!backupSummaryReady) {
      toast.info(translateText("正在读取当前面板数据，请稍后再切换"));
      return;
    }
    if (!isDatabaseSwitchTested) {
      toast.error(translateText("请先验证目标数据库连接和写入权限，通过后才能开始切换"));
      return;
    }
    if (databaseSwitchRunning || startDatabaseSwitchMutation.isPending) {
      toast.info(translateText("已有数据库切换任务正在执行"));
      return;
    }
    setShowDatabaseSwitchConfirm(true);
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {[
          { label: translateText("当前用户"), value: displayBackupSummary.userCount },
          { label: translateText("当前主机"), value: displayBackupSummary.hostCount },
          { label: translateText("当前规则"), value: displayBackupSummary.ruleCount },
          { label: translateText("当前隧道"), value: displayBackupSummary.tunnelCount },
          { label: translateText("端口转发"), value: displayBackupSummary.forwardGroupCount },
        ].map((item) => (
          <Card key={item.label} className="border-kumo-hairline bg-kumo-base">
            <CardContent className="min-h-[80px] p-4">
              <p className="text-xs text-muted-foreground">{item.label}</p>
              <div className="mt-1 flex h-7 items-center">
                <p className="text-xl font-semibold leading-7">{item.value ?? 0}</p>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <DownloadSimpleIcon className="h-4 w-4 text-primary" />
              {translateText("备份导出")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>{translateText("备份密码（选填）")}</Label>
                <Input
                  type="password"
                  value={backupPassword}
                  onChange={(e) => setBackupPassword(e.target.value)}
                  placeholder={translateText("留空不加密；加密需至少 8 位")}
                />
              </div>
              <div className="space-y-2">
                <Label>{translateText("确认备份密码（选填）")}</Label>
                <Input
                  type="password"
                  value={backupPasswordConfirm}
                  onChange={(e) => setBackupPasswordConfirm(e.target.value)}
                  placeholder={translateText("留空不加密")}
                />
              </div>
            </div>
            <BackupTaskProgressView progress={exportProgress} />
            <div className="flex flex-wrap gap-2">
              <Button className="gap-2" onClick={handleExportBackup} disabled={exportBackupMutation.isPending}>
                {exportBackupMutation.isPending ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : <DownloadSimpleIcon className="h-4 w-4" />}
                {exportBackupMutation.isPending ? translateText("正在导出...") : translateText("导出备份")}
              </Button>
              {pendingBackupDownload && (
                <Button variant="outline" className="gap-2" onClick={handleRetryBackupDownload} disabled={backupSaveCooldown}>
                  {backupSaveCooldown ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : <DownloadSimpleIcon className="h-4 w-4" />}
                  {backupSaveCooldown ? translateText("请稍候...") : translateText("再次保存已生成备份")}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>

        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <UploadSimpleIcon className="h-4 w-4 text-primary" />
              {translateText("备份恢复")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-2">
              <Label>{translateText("备份文件")}</Label>
              <Input
                ref={fileInputRef}
                type="file"
                accept=".jfbak,application/json"
                onChange={(e) => handleBackupFileChange(e.target.files?.[0])}
              />
              {importFilename && (
                <p className="text-xs text-muted-foreground">{translateText("已选择：")}{importFilename}</p>
              )}
            </div>
            {importFileEncrypted === false ? (
              <Alert>
                <CheckCircleIcon className="h-4 w-4 text-emerald-500" />
                <AlertTitle>{translateText("无密码备份")}</AlertTitle>
                <AlertDescription>{translateText("该备份未设置密码，无需输入密码即可直接恢复")}</AlertDescription>
              </Alert>
            ) : (
              <div className="space-y-2">
                <Label>{translateText("备份密码")}</Label>
                <Input
                  type="password"
                  value={importPassword}
                  onChange={(e) => setImportPassword(e.target.value)}
                  placeholder={translateText("加密备份需输入密码")}
                />
              </div>
            )}
            <BackupTaskProgressView progress={importProgress} />
            <Button className="gap-2" onClick={openImportConfirm} disabled={importBackupMutation.isPending}>
              {importBackupMutation.isPending ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : <UploadSimpleIcon className="h-4 w-4" />}
              {importBackupMutation.isPending ? translateText("正在恢复...") : translateText("恢复备份")}
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card className="border-kumo-hairline bg-kumo-base">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <DatabaseIcon className="h-4 w-4 text-primary" />
            {translateText("数据库在线切换")}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            {(["sqlite", "mysql", "postgresql"] as DatabaseType[]).map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => {
                  setDatabaseSwitchType(type);
                  setTestedDatabaseSwitchKey("");
                }}
                className={`rounded-lg border p-3 text-left transition-[border-color,background-color,box-shadow] duration-150 ${
                  databaseSwitchType === type
                    ? "border-primary/50 bg-primary/10"
                    : "border-kumo-hairline bg-kumo-recessed hover:border-primary/30"
                }`}
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-semibold">
                    {type === "sqlite" ? "SQLite" : type === "mysql" ? "MySQL" : "PostgreSQL"}
                  </span>
                  {databaseSwitchType === type && <CheckCircleIcon className="h-4 w-4 text-primary" />}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {type === "sqlite" ? translateText("本地数据文件") : type === "mysql" ? translateText("外部 MySQL 数据库") : translateText("外部 PostgreSQL 数据库")}
                </p>
              </button>
            ))}
          </div>

          <Alert className="border-primary/20 bg-primary/5 text-primary">
            <DatabaseIcon className="h-4 w-4" />
            <AlertTitle>{translateText("数据库版本要求")}</AlertTitle>
            <AlertDescription>{translateText("SQLite 无需额外服务；MySQL 需要 8.0.13 或更高版本；PostgreSQL 建议使用 12 或更高版本。")}</AlertDescription>
          </Alert>

          <div className="grid gap-4 rounded-lg border border-kumo-hairline bg-kumo-recessed p-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-sm font-medium">
                  {translateText("当前数据库：")}
                  {databaseSwitchStatus?.currentType
                    ? databaseSwitchStatus.currentType === "sqlite"
                      ? "SQLite"
                      : databaseSwitchStatus.currentType === "mysql"
                        ? "MySQL"
                        : "PostgreSQL"
                    : translateText("未识别")}
                </p>
                <p className="text-xs text-muted-foreground">{translateText("目标数据库需要为空库；迁移完成后面板会自动重启或刷新连接。")}</p>
              </div>
              <Badge variant={isDatabaseSwitchTested ? "default" : "outline"} className="w-fit">
                {isDatabaseSwitchTested ? translateText("连接与写入已验证") : translateText("等待测试")}
              </Badge>
            </div>

            {databaseSwitchStatus?.blockedReason && (
              <Alert variant="destructive">
                <WarningIcon className="h-4 w-4" />
                <AlertTitle>{translateText("当前环境暂不支持面板内切换")}</AlertTitle>
                <AlertDescription>{databaseSwitchStatus.blockedReason}</AlertDescription>
              </Alert>
            )}

            {databaseSwitchType === "sqlite" ? (
              <div className="space-y-2">
                <Label>{translateText("SQLite 数据文件")}</Label>
                <Input
                  value={databaseSwitchSqlitePath}
                  onChange={(e) => {
                    setDatabaseSwitchSqlitePath(e.target.value);
                    setTestedDatabaseSwitchKey("");
                  }}
                  placeholder={actualDefaultSqlitePath}
                />
              </div>
            ) : (
              <div className="grid gap-4">
                <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_5.5rem] gap-3 sm:grid-cols-[minmax(0,1fr)_120px]">
                  <div className="min-w-0 space-y-2">
                    <Label>{translateText("地址")}</Label>
                    <Input
                      value={databaseSwitchExternal.host}
                      onChange={(e) => {
                        setDatabaseSwitchExternal({ ...databaseSwitchExternal, host: e.target.value });
                        setTestedDatabaseSwitchKey("");
                      }}
                      placeholder="127.0.0.1"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label>{translateText("端口")}</Label>
                    <Input
                      type="number"
                      min={1}
                      max={65535}
                      value={databaseSwitchExternal.port}
                      onChange={(e) => {
                        setDatabaseSwitchExternal({
                          ...databaseSwitchExternal,
                          port: Number(e.target.value || databaseSwitchExternalDefaultPort),
                        });
                        setTestedDatabaseSwitchKey("");
                      }}
                    />
                  </div>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label>{translateText("数据库名")}</Label>
                    <Input
                      value={databaseSwitchExternal.database}
                      onChange={(e) => {
                        setDatabaseSwitchExternal({ ...databaseSwitchExternal, database: e.target.value });
                        setTestedDatabaseSwitchKey("");
                      }}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label>{translateText("用户名")}</Label>
                    <Input
                      value={databaseSwitchExternal.user}
                      onChange={(e) => {
                        setDatabaseSwitchExternal({ ...databaseSwitchExternal, user: e.target.value });
                        setTestedDatabaseSwitchKey("");
                      }}
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label>{translateText("密码")}</Label>
                  <Input
                    type="password"
                    value={databaseSwitchExternal.password}
                    onChange={(e) => {
                      setDatabaseSwitchExternal({ ...databaseSwitchExternal, password: e.target.value });
                      setTestedDatabaseSwitchKey("");
                    }}
                  />
                </div>
                <div className="flex items-center justify-between rounded-md border border-kumo-hairline bg-kumo-base p-3">
                  <p className="text-sm font-medium">{translateText("启用 SSL")}</p>
                  <Switch
                    checked={databaseSwitchExternal.ssl}
                    onCheckedChange={(ssl) => {
                      setDatabaseSwitchExternal({ ...databaseSwitchExternal, ssl });
                      setTestedDatabaseSwitchKey("");
                    }}
                  />
                </div>
              </div>
            )}

            {databaseSwitchValidationError && (
              <Alert variant="destructive">
                <WarningIcon className="h-4 w-4" />
                <AlertTitle>{translateText("目标数据库验证失败，迁移未启动")}</AlertTitle>
                <AlertDescription className="space-y-2">
                  <p className="whitespace-pre-wrap break-words">{databaseSwitchValidationError}</p>
                </AlertDescription>
              </Alert>
            )}

            {databaseSwitchJob && (
              <div className={cn(
                "rounded-lg border p-4",
                databaseSwitchFailed
                  ? "border-destructive/35 bg-destructive/5"
                  : databaseSwitchSucceeded
                    ? "border-emerald-500/30 bg-emerald-500/5"
                    : "border-primary/15 bg-primary/5",
              )}>
                <div className="flex items-start justify-between gap-4">
                  <div className="flex min-w-0 items-start gap-2.5">
                    {databaseSwitchFailed ? (
                      <WarningIcon className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                    ) : databaseSwitchSucceeded ? (
                      <CheckCircleIcon className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                    ) : databaseSwitchRunning ? (
                      <SpinnerGapIcon className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-primary" />
                    ) : (
                      <DatabaseIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{databaseSwitchJob.step}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {databaseSwitchJob.sourceType || translateText("未识别")} → {databaseSwitchJob.targetType || databaseSwitchConfig.type}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Badge variant={databaseSwitchFailed ? "destructive" : databaseSwitchSucceeded ? "default" : databaseSwitchRunning ? "secondary" : "outline"}>
                      {databaseSwitchFailed ? translateText("已失败") : databaseSwitchSucceeded ? translateText("已完成") : databaseSwitchRunning ? translateText("执行中") : translateText("等待中")}
                    </Badge>
                    <span className="text-sm tabular-nums">{databaseSwitchJob.progress}%</span>
                  </div>
                </div>
                <Progress
                  value={databaseSwitchJob.progress}
                  className="mt-3 h-2"
                  indicatorClassName={databaseSwitchFailed ? "bg-kumo-danger" : undefined}
                />
                <div className="mt-2 space-y-1.5 text-xs text-muted-foreground">
                  <p>{databaseSwitchJob.detail || databaseSwitchJob.error || databaseSwitchJob.message || translateText("数据库迁移切换正在执行，请不要重复提交。")}</p>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
                    <span>{translateText("耗时：")}{databaseSwitchElapsed}</span>
                    {databaseSwitchRunning && <span>{translateText("最后进度更新：")}{databaseSwitchUpdatedAgo}{translateText("前")}</span>}
                  </div>
                </div>
              </div>
            )}

            <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
              <Button
                variant="outline"
                onClick={handleTestDatabaseSwitch}
                disabled={testDatabaseSwitchMutation.isPending || databaseSwitchRunning || !!databaseSwitchStatus?.blockedReason}
              >
                {testDatabaseSwitchMutation.isPending ? translateText("验证中...") : translateText("验证连接与权限")}
              </Button>
              <Button
                className="gap-2"
                onClick={openDatabaseSwitchConfirm}
                disabled={!isDatabaseSwitchTested || databaseSwitchRunning || startDatabaseSwitchMutation.isPending || !!databaseSwitchStatus?.blockedReason}
              >
                <ArrowRightIcon className="h-4 w-4" />
                {translateText("开始迁移切换")}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      <Dialog open={showImportConfirm} onOpenChange={setShowImportConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <WarningIcon className="h-5 w-5 text-amber-500" />
              {translateText("确认恢复备份")}
            </DialogTitle>
            <DialogDescription>{translateText("恢复后会将备份内的主机、规则、隧道和系统配置导入当前面板。")}</DialogDescription>
          </DialogHeader>
          <Alert>
            <ShieldCheckIcon className="h-4 w-4" />
            <AlertTitle>{hasExistingData ? translateText("将执行增量恢复") : translateText("将执行完整恢复")}</AlertTitle>
            <AlertDescription>
              {hasExistingData
                ? translateText("当前面板已有数据会被保留，备份内数据会增量追加；重复数据会尽量复用现有记录。")
                : translateText("当前面板没有业务数据，恢复后会保留当前管理员账户，并以备份数据作为当前面板数据。")}
            </AlertDescription>
          </Alert>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowImportConfirm(false)} disabled={importBackupMutation.isPending}>{translateText("取消")}</Button>
            <Button onClick={confirmImportBackup} disabled={importBackupMutation.isPending}>
              {importBackupMutation.isPending ? translateText("正在恢复...") : translateText("确认恢复")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showDatabaseSwitchConfirm} onOpenChange={setShowDatabaseSwitchConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <WarningIcon className="h-5 w-5 text-amber-500" />
              {translateText("确认切换数据库")}
            </DialogTitle>
            <DialogDescription>{translateText("面板会把当前数据迁移到目标数据库，完成后自动重启或刷新连接。")}</DialogDescription>
          </DialogHeader>
          <Alert>
            <ShieldCheckIcon className="h-4 w-4" />
            <AlertTitle>{translateText("请确认目标数据库为空库")}</AlertTitle>
            <AlertDescription>{translateText("迁移会保留当前数据 ID；如果目标数据库已有业务数据，后端会阻止切换以避免覆盖或混合数据。")}</AlertDescription>
          </Alert>
          <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-sm">
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">{translateText("当前数据库")}</span>
              <code>{databaseSwitchStatus?.currentType || "-"}</code>
            </div>
            <div className="mt-2 flex items-center justify-between gap-3">
              <span className="text-muted-foreground">{translateText("目标数据库")}</span>
              <code>{databaseSwitchConfig.type}</code>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowDatabaseSwitchConfirm(false)} disabled={startDatabaseSwitchMutation.isPending}>
              {translateText("取消")}
            </Button>
            <Button
              onClick={() => startDatabaseSwitchMutation.mutate({ target: databaseSwitchConfig, confirmed: true })}
              disabled={startDatabaseSwitchMutation.isPending || !isDatabaseSwitchTested}
            >
              {translateText("确认切换")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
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
      await Promise.all([
        utils.system.adminSettings.invalidate(),
        utils.system.getSettings.invalidate(),
        utils.system.publicInfo.invalidate(),
      ]);
      toast.success(key === "logo" ? translateText("Logo 已保存") : translateText("网站标题已保存"));
    },
    onError: (err) => {
      toast.error(err.message || translateText("保存失败"));
    },
    onSettled: () => {
      savingSectionRef.current = null;
      setSavingSection(null);
    },
  });

  const personalizationSaving = updateSettingsMutation.isPending;
  const isSavingPersonalization = (key: PersonalizationSaveKey) => savingSection === key && personalizationSaving;
  const savePersonalizationSection = (
    key: PersonalizationSaveKey,
    payload: Parameters<typeof updateSettingsMutation.mutate>[0],
  ) => {
    if (personalizationSaving) return;
    savingSectionRef.current = key;
    setSavingSection(key);
    updateSettingsMutation.mutate(payload);
  };

  const handleLogoUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      setCompressingLogo(true);
      const result = await compressImageFile(file, {
        maxBytes: BRAND_LOGO_MAX_BYTES,
        maxSide: 512,
        preferredType: file.type === "image/png" ? "image/png" : "image/webp",
        minQuality: 0.55,
      });
      setSiteLogoDataUrl(result.dataUrl);
      toast.success(translateText("Logo 已处理为 {0}", [formatBytes(result.size)]));
    } catch (err: any) {
      toast.error(err?.message || translateText("Logo 上传失败"));
    } finally {
      setCompressingLogo(false);
      if (logoInputRef.current) logoInputRef.current.value = "";
    }
  };

  const handleSaveTitle = () => {
    savePersonalizationSection("title", { siteTitle: siteTitleInput.trim().slice(0, 64) });
  };

  const handleSaveLogo = () => {
    if (siteLogoDataUrl && imageDataUrlSize(siteLogoDataUrl) > BRAND_LOGO_MAX_BYTES) {
      toast.error(translateText("Logo 超过 100KB，请重新上传"));
      return;
    }
    savePersonalizationSection("logo", { siteLogoDataUrl });
  };

  if (isLoading) {
    return null;
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <GlobeIcon className="h-4 w-4 text-primary" />
              {translateText("网站标题")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                value={siteTitleInput}
                onChange={(event) => setSiteTitleInput(event.target.value.slice(0, 64))}
                placeholder="JustForward"
                className="flex-1"
              />
              <Button type="button" onClick={handleSaveTitle} disabled={isSavingPersonalization("title")} className="gap-2">
                {isSavingPersonalization("title") && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}
                {translateText("保存")}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <ImageIcon className="h-4 w-4 text-primary" />
              Logo
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center gap-4">
              <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-recessed">
                {siteLogoDataUrl ? (
                  <img src={siteLogoDataUrl} alt={translateText("Logo 预览")} className="h-full w-full object-contain p-2" />
                ) : (
                  <JustForwardLogo size={48} alt={translateText("默认 Logo")} />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap gap-2">
                  <input
                    ref={logoInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(event) => handleLogoUpload(event.target.files?.[0])}
                  />
                  <Button type="button" variant="outline" onClick={() => logoInputRef.current?.click()} disabled={compressingLogo || isSavingPersonalization("logo")}>
                    {compressingLogo ? <SpinnerGapIcon className="h-4 w-4 animate-spin" /> : <UploadSimpleIcon className="h-4 w-4" />}
                    {translateText("上传 Logo")}
                  </Button>
                  <Button type="button" variant="outline" onClick={() => setSiteLogoDataUrl("")} disabled={!siteLogoDataUrl || compressingLogo || isSavingPersonalization("logo")}>
                    <ArrowsClockwiseIcon className="h-4 w-4" />
                    {translateText("还原默认")}
                  </Button>
                  <Button type="button" onClick={handleSaveLogo} disabled={compressingLogo || isSavingPersonalization("logo")} className="gap-2">
                    {isSavingPersonalization("logo") && <SpinnerGapIcon className="h-4 w-4 animate-spin" />}
                    {translateText("保存 Logo")}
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

type SystemSettingsSaveKey =
  | "panelUrl"
  | "authCaptcha"
  | "agentInstall";

function SystemInfoSection() {
  const utils = trpc.useUtils();
  const { data: settings, isLoading } = trpc.system.adminSettings.useQuery();
  const { data: upgradeStatus, refetch: refetchUpgradeStatus } = trpc.system.upgradeStatus.useQuery(
    undefined,
    {
      refetchInterval: (query) => {
        if (isAuthenticationFailure(query.state.error)) return false;
        const status = (query.state.data as any)?.job?.status;
        return status === "running" || status === "waiting_assets" ? pollingInterval("fast") : false;
      },
      refetchIntervalInBackground: true,
      refetchOnReconnect: true,
    },
  );

  const [panelUrlInput, setPanelUrlInput] = useState("");
  const [backendPortInput, setBackendPortInput] = useState("");
  const [webPortInput, setWebPortInput] = useState("");
  const [showWebPortConfirm, setShowWebPortConfirm] = useState(false);
  const [webPortCountdown, setWebPortCountdown] = useState(5);

  const [authCaptchaEnabled, setAuthCaptchaEnabled] = useState(true);
  const [authCaptchaProvider, setAuthCaptchaProvider] = useState<AuthCaptchaProvider>("random");
  const [authTurnstileSiteKey, setAuthTurnstileSiteKey] = useState("");
  const [authTurnstileSecretKey, setAuthTurnstileSecretKey] = useState("");
  const [authTurnstileSecretKeyConfigured, setAuthTurnstileSecretKeyConfigured] = useState(false);
  const [authTurnstileSecretKeyMasked, setAuthTurnstileSecretKeyMasked] = useState("");
  const [clearAuthTurnstileSecretKey, setClearAuthTurnstileSecretKey] = useState(false);

  const [lookingGlassUserEnabled, setLookingGlassUserEnabled] = useState(true);
  const [allowPrivateRuleTargets, setAllowPrivateRuleTargets] = useState(false);
  const [forwardProtocols, setForwardProtocols] = useState<ForwardProtocolSettings>(() => normalizeForwardProtocolSettings());
  const [githubAcceleratorEnabled, setGithubAcceleratorEnabled] = useState(false);
  const [githubAcceleratorPanelUpdateEnabled, setGithubAcceleratorPanelUpdateEnabled] = useState(false);
  const [githubAcceleratorUrlInput, setGithubAcceleratorUrlInput] = useState(defaultGithubAcceleratorUrl);
  const [allowMultiDeviceLogin, setAllowMultiDeviceLogin] = useState(false);
  const [updateAutoCheckEnabled, setUpdateAutoCheckEnabled] = useState(true);

  const [showForwardProtocolDialog, setShowForwardProtocolDialog] = useState(false);
  const [savingSetting, setSavingSetting] = useState<SystemSettingsSaveKey | null>(null);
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
    setAuthCaptchaEnabled(s.authCaptchaEnabled ?? true);
    setAuthCaptchaProvider(normalizeAuthCaptchaProvider(s.authCaptchaProvider));
    setAuthTurnstileSiteKey(String(s.authTurnstileSiteKey || ""));
    setAuthTurnstileSecretKey("");
    setAuthTurnstileSecretKeyConfigured(Boolean(s.authTurnstileSecretKeyConfigured));
    setAuthTurnstileSecretKeyMasked(String(s.authTurnstileSecretKeyMasked || ""));
    setClearAuthTurnstileSecretKey(false);
    setLookingGlassUserEnabled(s.lookingGlassUserEnabled ?? true);
    setAllowPrivateRuleTargets(s.allowPrivateRuleTargets === true || s.allowPrivateRuleTargets === "true");
    setAllowMultiDeviceLogin(!!s.allowMultiDeviceLogin);
    setUpdateAutoCheckEnabled(s.upgrade?.autoCheckEnabled !== false);
    setForwardProtocols(normalizeForwardProtocolSettings(s.forwardProtocols));
    setGithubAcceleratorEnabled(!!s.githubAccelerator?.enabled);
    setGithubAcceleratorPanelUpdateEnabled(!!s.githubAccelerator?.panelUpdateEnabled);
    setGithubAcceleratorUrlInput(s.githubAccelerator?.url || "");
  }, [settings]);

  useEffect(() => {
    if (!showWebPortConfirm) return;
    setWebPortCountdown(5);
    const timer = window.setInterval(() => {
      setWebPortCountdown((value) => {
        if (value <= 1) {
          window.clearInterval(timer);
          return 0;
        }
        return value - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [showWebPortConfirm]);

  useEffect(() => {
    const status = upgradeStatus?.job?.status;
    if (!status || status === "idle") return;
    const previous = previousUpgradeStatus.current;
    if (previous === "running" && status === "success") {
      toast.success(translateText("面板升级成功，{0} 秒后自动刷新", [PANEL_UPGRADE_REFRESH_DELAY_SECONDS]));
    }
    if (previous === "running" && status === "waiting_assets") {
      toast.info(upgradeStatus?.job?.error || translateText("发布资产仍在构建中，请稍后重试"));
    }
    if (previous === "running" && status === "error") {
      toast.error(upgradeStatus?.job?.error || translateText("面板升级失败"));
    }
    previousUpgradeStatus.current = status;
  }, [upgradeStatus?.job?.status, upgradeStatus?.job?.error]);

  const updateSettingsMutation = trpc.system.updateSettings.useMutation({
    onSuccess: () => {
      utils.system.adminSettings.invalidate();
      utils.system.getSettings.invalidate();
      void utils.system.upgradeStatus.invalidate();
      toast.success(translateText("面板设置已保存"));
      void utils.system.publicInfo.invalidate();
    },
    onError: (err) => toast.error(err.message || translateText("保存失败")),
    onSettled: () => setSavingSetting(null),
  });

  const immediateSwitchMutation = trpc.system.updateSettings.useMutation();

  const updateWebPortMutation = trpc.system.updateWebPort.useMutation({
    onSuccess: (result) => {
      utils.system.adminSettings.invalidate();
      utils.system.getSettings.invalidate();
      if (result.restartScheduled) {
        toast.success(translateText("Web 端口已修改为 {0}，服务正在重启", [result.port]));
      } else {
        toast.info(translateText("Web 端口未变化"));
      }
      setShowWebPortConfirm(false);
    },
    onError: (err) => toast.error(err.message || translateText("修改 Web 端口失败")),
  });

  const updateBackendPortMutation = trpc.system.updateBackendPort.useMutation({
    onSuccess: (result) => {
      utils.system.adminSettings.invalidate();
      utils.system.getSettings.invalidate();
      if (!result.port) {
        toast.success(translateText("已恢复与 Web 服务共用监听端口"));
      } else if (result.sharedWithWebPort) {
        toast.success(translateText("面板后端监听端口已保存为 {0}（当前与 Web 端口共用）", [result.port]));
      } else {
        toast.success(translateText("面板后端监听端口已更新为 {0}", [result.port]));
      }
    },
    onError: (err) => toast.error(err.message || translateText("保存失败")),
  });

  const saveSystemSettings = (
    key: SystemSettingsSaveKey,
    payload: Parameters<typeof updateSettingsMutation.mutate>[0],
    options?: Parameters<typeof updateSettingsMutation.mutate>[1],
  ) => {
    setSavingSetting(key);
    updateSettingsMutation.mutate(payload, options);
  };

  const isSavingSetting = (key: SystemSettingsSaveKey) => (
    savingSetting === key && updateSettingsMutation.isPending
  );

  const webPortManagement = settings?.webPortManagement;
  const webPortDisplay = Number(settings?.webPort || webPortManagement?.publicPort || 54321);
  const isDockerWebPort = !!webPortManagement?.docker;
  const webPortChangeDisabled = !settings?.webPortManagement?.enabled || updateWebPortMutation.isPending;

  const backendPortManagement = settings?.backendPortManagement;
  const backendPortDisplay = Number(settings?.backendPort || backendPortManagement?.publicPort || 0);
  const isDockerBackendPort = !!backendPortManagement?.docker;
  const backendPortChangeDisabled = !settings?.backendPortManagement?.enabled || updateBackendPortMutation.isPending;

  const handleSavePanelUrl = () => {
    const v = panelUrlInput.trim();
    if (v && !/^https?:\/\//i.test(v)) {
      toast.error(translateText("面板后端地址必须以 http:// 或 https:// 开头"));
      return;
    }
    saveSystemSettings("panelUrl", { panelPublicUrl: v });
  };

  const handleSaveBackendPort = () => {
    if (!settings?.backendPortManagement?.enabled) {
      toast.info(translateText("当前环境不支持在后台修改后端端口。"));
      return;
    }
    const trimmed = backendPortInput.trim();
    if (!trimmed) {
      if (backendPortDisplay === 0) {
        toast.info(translateText("面板后端监听端口未变化"));
        return;
      }
      updateBackendPortMutation.mutate({ port: null });
      return;
    }
    if (!isValidWebPort(trimmed)) {
      toast.error(translateText("请输入有效的后端监听端口（1-65535），或留空共用 Web 端口"));
      return;
    }
    const port = Math.floor(Number(trimmed));
    if (port === backendPortDisplay) {
      toast.info(translateText("面板后端监听端口未变化"));
      return;
    }
    updateBackendPortMutation.mutate({ port });
  };

  const openWebPortConfirm = () => {
    if (!settings?.webPortManagement?.enabled) {
      toast.info(translateText("当前环境不支持在后台修改 Web 端口。"));
      return;
    }
    const port = Math.floor(Number(webPortInput));
    if (!isValidWebPort(webPortInput)) {
      toast.error(translateText("端口必须是 1-65535 的数字"));
      return;
    }
    if (port === webPortDisplay) {
      toast.info(translateText("端口未变化"));
      return;
    }
    setShowWebPortConfirm(true);
  };

  const confirmWebPortChange = () => {
    if (!isValidWebPort(webPortInput)) {
      toast.error(translateText("端口必须是 1-65535 的数字"));
      return;
    }
    updateWebPortMutation.mutate({ port: Math.floor(Number(webPortInput)), confirmed: true });
  };

  const handleSaveTurnstileKeys = () => {
    const payload: Record<string, unknown> = {
      authTurnstileSiteKey: authTurnstileSiteKey.trim(),
    };
    if (authTurnstileSecretKey.trim()) {
      payload.authTurnstileSecretKey = authTurnstileSecretKey.trim();
    } else if (clearAuthTurnstileSecretKey) {
      payload.clearAuthTurnstileSecretKey = true;
    }
    saveSystemSettings("authCaptcha", payload as any);
  };

  const handleAuthCaptchaProviderChange = (provider: AuthCaptchaProvider) => {
    const previous = authCaptchaProvider;
    setAuthCaptchaProvider(provider);
    immediateSwitchMutation.mutate(
      { authCaptchaProvider: provider },
      {
        onSuccess: () => {
          utils.system.adminSettings.invalidate();
          utils.system.getSettings.invalidate();
          utils.system.publicInfo.invalidate();
          toast.success(translateText("面板设置已保存"));
        },
        onError: (err) => {
          setAuthCaptchaProvider(previous);
          toast.error(err.message || translateText("保存失败"));
        },
      },
    );
  };

  const openForwardProtocolDialog = () => {
    setForwardProtocols(normalizeForwardProtocolSettings(settings?.forwardProtocols));
    setShowForwardProtocolDialog(true);
  };

  const closeForwardProtocolDialog = () => {
    setShowForwardProtocolDialog(false);
  };

  const handleSaveGithubAcceleratorUrl = () => {
    const normalizedUrl = githubAcceleratorUrlInput.trim()
      ? normalizeGithubAcceleratorUrl(githubAcceleratorUrlInput.trim())
      : "";
    if (githubAcceleratorUrlInput.trim() && !normalizedUrl) {
      toast.error(translateText("GitHub 加速地址必须以 http:// 或 https:// 开头"));
      return;
    }
    saveSystemSettings("agentInstall", {
      githubAccelerator: {
        url: normalizedUrl,
      },
    });
  };

  const startUpgradeMutation = trpc.system.startUpgrade.useMutation({
    onSuccess: async (result) => {
      if (result?.pendingReason) {
        toast.info(result.pendingReason);
      } else {
        toast.success(translateText("升级任务已启动"));
      }
      await refetchUpgradeStatus();
    },
    onError: (err) => toast.error(err.message || translateText("启动升级失败")),
  });

  const handleCheckUpdate = async () => {
    const now = Date.now();
    const cooldownMs = 60 * 1000;
    const waitMs = cooldownMs - (now - lastPanelUpdateCheck.current);
    if (waitMs > 0) {
      toast.info(translateText("请 {0} 秒后重试", [Math.ceil(waitMs / 1000)]));
      return;
    }
    try {
      setCheckingUpdate(true);
      lastPanelUpdateCheck.current = now;
      await utils.system.checkUpdate.fetch({ force: true });
      await refetchUpgradeStatus();
      toast.success(translateText("版本检查完成"));
    } catch (err: any) {
      toast.error(err?.message || translateText("检查更新失败"));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const updateInfo = upgradeStatus?.update;
  const upgradeEnabled = !!upgradeStatus?.upgradeEnabled;
  const canStartPanelUpgrade = upgradeEnabled && !!updateInfo?.hasUpdate && !updateInfo?.pendingReason;
  const isUpgradeRunning = upgradeStatus?.job.status === "running";
  const upgradeProgress = getUpgradeProgress(upgradeStatus?.job);
  const upgradeErrorLogs = (upgradeStatus?.job?.logs || []).slice(-80).join("\n");
  const directProtocolEnabledCount = directForwardProtocolKeys.filter((key) => forwardProtocols[key]).length;
  const tunnelProtocolEnabledCount = tunnelForwardProtocolKeys.filter((key) => forwardProtocols[key]).length;
  const totalProtocolEnabledCount = directProtocolEnabledCount + tunnelProtocolEnabledCount;
  const totalProtocolCount = directForwardProtocolKeys.length + tunnelForwardProtocolKeys.length;

  if (isLoading) {
    return <DataSectionLoading label={translateText("正在加载系统设置")} minHeight="min-h-[220px]" />;
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        {/* 5.1 网络测试：即时保存开关，无保存按钮 */}
        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <WifiHighIcon className="h-4 w-4 text-primary" />
              {translateText("网络测试")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
              <p className="min-w-0 text-sm font-medium">{translateText("普通用户可见网络测试")}</p>
              <OptimisticSwitch
                className="shrink-0"
                aria-label={translateText("普通用户可见网络测试")}
                checked={lookingGlassUserEnabled}
                onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ lookingGlassUserEnabled: checked })}
                onToggleSuccess={(checked) => {
                  setLookingGlassUserEnabled(checked);
                  utils.system.adminSettings.invalidate();
                  utils.system.getSettings.invalidate();
                  utils.system.publicInfo.invalidate();
                  toast.success(translateText("普通用户网络测试已{0}", [checked ? translateText("开启") : translateText("关闭")]));
                }}
                onToggleError={(error) => toast.error(error instanceof Error ? error.message : translateText("保存网络测试设置失败"))}
              />
            </div>
          </CardContent>
        </Card>

        {/* 转发协议总开关 + 转发策略开关 */}
        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader className="responsive-actions space-y-0 gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1.5 sm:flex-1 sm:basis-40">
              <CardTitle className="flex items-center gap-2 text-base">
                <ShieldCheckIcon className="h-4 w-4 text-primary" />
                {translateText("转发协议总开关")}
              </CardTitle>
            </div>
            <Button variant="outline" className="w-full gap-2 sm:w-auto" onClick={openForwardProtocolDialog}>
              <SlidersIcon className="h-4 w-4" />
              {translateText("管理协议开关")}
            </Button>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <p className="text-xs text-muted-foreground">{translateText("全部协议")}</p>
                <p className="mt-1 text-lg font-semibold">{totalProtocolEnabledCount} / {totalProtocolCount}</p>
              </div>
              <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <p className="text-xs text-muted-foreground">{translateText("端口转发")}</p>
                <p className="mt-1 text-lg font-semibold">{directProtocolEnabledCount} / {directForwardProtocolKeys.length}</p>
              </div>
              <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <p className="text-xs text-muted-foreground">{translateText("隧道协议")}</p>
                <p className="mt-1 text-lg font-semibold">{tunnelProtocolEnabledCount} / {tunnelForwardProtocolKeys.length}</p>
              </div>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
              <p className="min-w-0 text-sm font-medium">{translateText("允许普通用户转发到本地/内网地址")}</p>
              <OptimisticSwitch
                className="shrink-0"
                aria-label={translateText("允许普通用户转发到本地/内网地址")}
                checked={allowPrivateRuleTargets}
                onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ allowPrivateRuleTargets: checked } as any)}
                onToggleSuccess={(checked) => {
                  setAllowPrivateRuleTargets(checked);
                  utils.system.adminSettings.invalidate();
                  utils.system.getSettings.invalidate();
                  toast.success(translateText("内网转发限制已更新"));
                }}
                onToggleError={(error) => toast.error(error instanceof Error ? error.message : translateText("保存失败"))}
              />
            </div>
          </CardContent>
        </Card>
      </div>

      <div className={cn("grid gap-4", !isDockerWebPort && "xl:grid-cols-2")}>
        {/* 5.10 面板后端地址 */}
        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <GlobeIcon className="h-4 w-4 text-primary" />
              {translateText("面板后端地址")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="settings-panel-public-url">{translateText("后端访问地址")}</Label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id="settings-panel-public-url"
                  placeholder={translateText("例如：https://agent.example.com 或 http://1.2.3.4:54322")}
                  value={panelUrlInput}
                  onChange={(e) => setPanelUrlInput(e.target.value)}
                  className="flex-1"
                />
                <Button onClick={handleSavePanelUrl} disabled={isSavingSetting("panelUrl")}>
                  {translateText("保存")}
                </Button>
              </div>
              {assessPanelBackendUrl(panelUrlInput.trim() || (typeof window !== "undefined" ? window.location.origin : "")).level === "loopback" && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-kumo-line bg-kumo-recessed p-2.5 text-xs text-kumo-default">
                  <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  <p className="font-medium">
                    {translateText("当前检测到回环地址，远程 Linux 节点无法通过 localhost/127.0.0.1 连接面板，请填写公网 IP 或域名。")}
                  </p>
                </div>
              )}
            </div>

            {!isDockerBackendPort && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="settings-backend-port">{translateText("后端监听端口")}</Label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      id="settings-backend-port"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={65535}
                      placeholder={translateText("留空则共用 Web 端口（{0}）", [webPortDisplay])}
                      value={backendPortInput}
                      onChange={(e) => setBackendPortInput(e.target.value.replace(/\D/g, "").slice(0, 5))}
                      disabled={!settings?.backendPortManagement?.enabled}
                      className="flex-1"
                    />
                    <Button
                      onClick={handleSaveBackendPort}
                      disabled={backendPortChangeDisabled}
                    >
                      {translateText("保存端口")}
                    </Button>
                  </div>
                </div>

                {!settings?.backendPortManagement?.enabled && backendPortDisplay > 0 && (
                  <Alert>
                    <WarningIcon className="h-4 w-4" />
                    <AlertTitle>{translateText("当前环境不支持后台修改端口")}</AlertTitle>
                    <AlertDescription>
                      {translateText("请在服务环境变量或启动脚本中修改监听端口。")}
                    </AlertDescription>
                  </Alert>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* Web 服务监听端口（Docker 部署由端口映射管理，不显示此项） */}
        {!isDockerWebPort && (
          <Card className="border-kumo-hairline bg-kumo-base">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <WifiHighIcon className="h-4 w-4 text-primary" />
                {translateText("Web 服务监听端口")}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="settings-web-port">{translateText("前端监听端口")}</Label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    id="settings-web-port"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={65535}
                    value={webPortInput}
                    onChange={(e) => setWebPortInput(e.target.value.replace(/\D/g, "").slice(0, 5))}
                    disabled={!settings?.webPortManagement?.enabled}
                    className="flex-1"
                  />
                  <Button
                    onClick={openWebPortConfirm}
                    disabled={webPortChangeDisabled}
                  >
                    {translateText("修改端口")}
                  </Button>
                </div>
              </div>
              {!settings?.webPortManagement?.enabled && (
                <Alert>
                  <WarningIcon className="h-4 w-4" />
                  <AlertTitle>{translateText("当前环境不支持后台修改端口")}</AlertTitle>
                  <AlertDescription>
                    {translateText("请在服务环境变量或启动脚本中修改监听端口。")}
                  </AlertDescription>
                </Alert>
              )}
            </CardContent>
          </Card>
        )}
      </div>

      {/* 5.8 登录人机验证 */}
      <Card className="border-kumo-hairline bg-kumo-base">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <ShieldIcon className="h-4 w-4 shrink-0 text-primary" />
            {translateText("登录人机验证")}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <AuthCaptchaSettingsFields
            enabled={authCaptchaEnabled}
            provider={authCaptchaProvider}
            turnstileSiteKey={authTurnstileSiteKey}
            turnstileSecretKey={authTurnstileSecretKey}
            turnstileSecretKeyConfigured={authTurnstileSecretKeyConfigured}
            turnstileSecretKeyMasked={authTurnstileSecretKeyMasked}
            clearTurnstileSecretKey={clearAuthTurnstileSecretKey}
            onEnabledChange={setAuthCaptchaEnabled}
            onEnabledChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ authCaptchaEnabled: checked })}
            onEnabledSuccess={(checked) => {
              setAuthCaptchaEnabled(checked);
              utils.system.adminSettings.invalidate();
              utils.system.getSettings.invalidate();
              utils.system.publicInfo.invalidate();
              toast.success(translateText("面板设置已保存"));
            }}
            onEnabledError={(error) => toast.error(error instanceof Error ? error.message : translateText("保存失败"))}
            onProviderChange={handleAuthCaptchaProviderChange}
            onTurnstileSiteKeyChange={setAuthTurnstileSiteKey}
            onTurnstileSecretKeyChange={(value) => {
              setAuthTurnstileSecretKey(value);
              if (value) setClearAuthTurnstileSecretKey(false);
            }}
            onClearTurnstileSecretKey={() => {
              setAuthTurnstileSecretKey("");
              setClearAuthTurnstileSecretKey(true);
            }}
            onSaveTurnstile={handleSaveTurnstileKeys}
            savingTurnstile={isSavingSetting("authCaptcha")}
          />
        </CardContent>
      </Card>

      {/* 登录会话配置 */}
      <Card className="border-kumo-hairline bg-kumo-base">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <ShieldCheckIcon className="h-4 w-4 text-primary" />
            {translateText("登录会话配置")}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
            <p className="min-w-0 text-sm font-medium">{translateText("允许多设备在线")}</p>
            <OptimisticSwitch
              className="shrink-0"
              aria-label={translateText("允许多设备在线")}
              checked={allowMultiDeviceLogin}
              onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ allowMultiDeviceLogin: checked })}
              onToggleSuccess={(checked) => {
                setAllowMultiDeviceLogin(checked);
                utils.system.adminSettings.invalidate();
                utils.system.getSettings.invalidate();
                utils.system.publicInfo.invalidate();
                toast.success(translateText("面板设置已保存"));
              }}
              onToggleError={(error) => toast.error(error instanceof Error ? error.message : translateText("保存失败"))}
            />
          </div>
        </CardContent>
      </Card>

      {/* 版本升级 & GitHub 下载加速 */}
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Card className="@container/panel-upgrade min-w-0 border-kumo-hairline bg-kumo-base">
          <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1.5">
              <CardTitle className="flex items-center gap-2 text-base">
                <RocketLaunchIcon className="h-4 w-4 text-primary" />
                {translateText("版本升级")}
              </CardTitle>
            </div>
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
                  className="shrink-0"
                  aria-label={translateText("自动检查更新")}
                  checked={updateAutoCheckEnabled}
                  onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ updateAutoCheckEnabled: checked })}
                  onToggleSuccess={(checked) => {
                    setUpdateAutoCheckEnabled(checked);
                    utils.system.adminSettings.invalidate();
                    utils.system.getSettings.invalidate();
                    utils.system.publicInfo.invalidate();
                    toast.success(translateText("自动检查更新已{0}", [checked ? translateText("开启") : translateText("关闭")]));
                  }}
                  onToggleError={(error) => toast.error(error instanceof Error ? error.message : translateText("自动检查更新失败"))}
                />
              </div>
            </div>

            {updateInfo?.error && (
              <Alert variant="destructive">
                <WarningIcon className="h-4 w-4" />
                <AlertTitle>{translateText("检查更新失败")}</AlertTitle>
                <AlertDescription>{translateErrorNotificationText(updateInfo.error)}</AlertDescription>
              </Alert>
            )}

            {updateInfo?.hasUpdate && (
              <div className="rounded-xl border border-primary/30 bg-primary/10 p-4 shadow-sm">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-[1_1_14rem] items-start gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                      <RocketLaunchIcon className="h-5 w-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-semibold text-primary">{translateText("发现新版本 ")}{updateInfo.latestVersion}</p>
                      <p className="mt-1 break-words text-xs text-muted-foreground">
                        {translateText("来源：")}{updateInfo.source === "release" ? "GitHub Release" : updateInfo.source === "tag" ? "GitHub Tag" : "GitHub"}
                        {updateInfo.publishedAt ? translateText("，发布时间：{0}", [new Date(updateInfo.publishedAt).toLocaleString(getFormatLocale())]) : ""}
                      </p>
                    </div>
                  </div>
                  <Badge className="w-fit shrink-0 whitespace-nowrap">{translateText("可升级")}</Badge>
                </div>
              </div>
            )}

            {updateInfo && !updateInfo.error && updateInfo.pendingReason && (
              <Alert>
                <WarningIcon className="h-4 w-4" />
                <AlertTitle>{translateText("发布资产构建中")}</AlertTitle>
                <AlertDescription>{updateInfo.pendingReason}</AlertDescription>
              </Alert>
            )}

            {updateInfo && !updateInfo.error && !updateInfo.pendingReason && !updateInfo.hasUpdate && (
              <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-sm text-muted-foreground">
                {translateText("当前已是最新版本，上次检查时间：")}{new Date(updateInfo.checkedAt).toLocaleString(getFormatLocale())}
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={handleCheckUpdate} disabled={checkingUpdate || isUpgradeRunning} className="gap-2">
                <ArrowsClockwiseIcon className={`h-4 w-4 ${checkingUpdate ? "justforward-icon-spin" : ""}`} />
                {translateText("检查更新")}
              </Button>
              <Button
                onClick={() => {
                  if (!updateInfo?.latestVersion) {
                    toast.error(translateText("请先检查更新"));
                    return;
                  }
                  setShowUpgradeConfirm(true);
                }}
                disabled={!canStartPanelUpgrade || isUpgradeRunning || startUpgradeMutation.isPending}
                className="gap-2"
              >
                <RocketLaunchIcon className="h-4 w-4" />
                {isUpgradeRunning ? translateText("升级中...") : translateText("升级")}
              </Button>
            </div>

            {upgradeStatus?.job && upgradeStatus.job.status !== "idle" && (
              <div className="rounded-xl border border-kumo-hairline bg-kumo-recessed p-4">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>{upgradeProgress.label}</span>
                  <span>{upgradeProgress.percent}%</span>
                </div>
                <Progress value={upgradeProgress.percent} className="mt-2 h-2" />
                {upgradeStatus.job.status === "error" && (
                  <div className="mt-3 space-y-2">
                    {upgradeStatus.job.error && <p className="text-xs font-medium text-destructive">{upgradeStatus.job.error}</p>}
                    <pre className="max-h-52 overflow-auto rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs leading-relaxed text-destructive">
                      {upgradeErrorLogs || translateText("暂无异常日志")}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="border-kumo-hairline bg-kumo-base">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <GithubLogoIcon className="h-4 w-4 text-primary" />
              {translateText("GitHub 下载加速")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <p className="min-w-0 text-sm font-medium">{translateText("启用 GitHub 加速地址")}</p>
                <OptimisticSwitch
                  className="shrink-0"
                  aria-label={translateText("启用 GitHub 加速地址")}
                  checked={githubAcceleratorEnabled}
                  onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ githubAccelerator: { enabled: checked } })}
                  onToggleSuccess={(checked) => {
                    setGithubAcceleratorEnabled(checked);
                    utils.system.adminSettings.invalidate();
                    utils.system.getSettings.invalidate();
                    void utils.system.upgradeStatus.invalidate();
                    toast.success(translateText("面板设置已保存"));
                  }}
                  onToggleError={(error) => toast.error(error instanceof Error ? error.message : translateText("保存失败"))}
                />
              </div>
              <div className="flex items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <p className="min-w-0 text-sm font-medium">{translateText("面板更新使用加速站")}</p>
                <OptimisticSwitch
                  className="shrink-0"
                  aria-label={translateText("面板更新使用加速站")}
                  checked={githubAcceleratorPanelUpdateEnabled}
                  onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ githubAccelerator: { panelUpdateEnabled: checked } })}
                  onToggleSuccess={(checked) => {
                    setGithubAcceleratorPanelUpdateEnabled(checked);
                    utils.system.adminSettings.invalidate();
                    utils.system.getSettings.invalidate();
                    void utils.system.upgradeStatus.invalidate();
                    toast.success(translateText("面板设置已保存"));
                  }}
                  onToggleError={(error) => toast.error(error instanceof Error ? error.message : translateText("保存失败"))}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>{translateText("GitHub 加速地址")}</Label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  value={githubAcceleratorUrlInput}
                  onChange={(e) => setGithubAcceleratorUrlInput(e.target.value)}
                  placeholder={defaultGithubAcceleratorUrl}
                  className="flex-1 font-mono"
                />
                <Button onClick={handleSaveGithubAcceleratorUrl} disabled={isSavingSetting("agentInstall")}>
                  {translateText("保存")}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Web Port Confirm Dialog */}
      <Dialog open={showWebPortConfirm} onOpenChange={setShowWebPortConfirm}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <WarningIcon className="h-5 w-5 text-amber-500" />
              {translateText("确认修改 Web 端口")}
            </DialogTitle>
            <DialogDescription>
              {translateText("将 Web 监听端口从 {0} 修改为 {1}，保存后服务会自动重启。", [webPortDisplay, webPortInput])}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowWebPortConfirm(false)} disabled={updateWebPortMutation.isPending}>{translateText("取消")}</Button>
            <Button onClick={confirmWebPortChange} disabled={webPortCountdown > 0 || updateWebPortMutation.isPending}>
              {webPortCountdown > 0 ? translateText("确认修改（{0}s）", [webPortCountdown]) : translateText("确认并重启")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Forward Protocol Dialog */}
      <Dialog
        open={showForwardProtocolDialog}
        onOpenChange={(open) => {
          if (open) openForwardProtocolDialog();
          else closeForwardProtocolDialog();
        }}
      >
        <DialogContent className="flex max-h-[calc(100svh-1.5rem)] w-[calc(100vw-0.75rem)] max-w-[42rem] flex-col gap-3 overflow-hidden p-3 sm:max-h-[92svh] sm:w-full sm:max-w-3xl sm:p-6">
          <DialogHeader className="shrink-0 pr-8">
            <DialogTitle className="flex items-center gap-2">
              <ShieldCheckIcon className="h-5 w-5 text-primary" />
              {translateText("转发协议总开关")}
            </DialogTitle>
          </DialogHeader>
          <div className="-mx-1 min-h-0 overflow-y-auto overscroll-contain px-1 pb-1">
            <div className="grid gap-3 min-[360px]:grid-cols-2">
              <div className="space-y-2 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <p className="text-sm font-medium">{translateText("端口转发")}</p>
                <div className="flex flex-col gap-2">
                  {directForwardProtocolKeys.map((key) => (
                    <div key={key} className="flex min-h-10 items-center justify-between gap-2 rounded-md border border-kumo-hairline bg-kumo-base px-3 py-2">
                      <span className="min-w-0 truncate text-sm">{FORWARD_PROTOCOL_LABELS[key]}</span>
                      <OptimisticSwitch
                        className="shrink-0"
                        aria-label={FORWARD_PROTOCOL_LABELS[key]}
                        checked={forwardProtocols[key]}
                        onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ forwardProtocols: { [key]: checked } as any })}
                        onToggleSuccess={(checked) => {
                          setForwardProtocols((current) => ({ ...current, [key]: checked }));
                          utils.system.adminSettings.invalidate();
                          utils.system.getSettings.invalidate();
                        }}
                        onToggleError={(error) => toast.error(error instanceof Error ? error.message : translateText("保存失败"))}
                      />
                    </div>
                  ))}
                </div>
              </div>
              <div className="space-y-2 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <p className="text-sm font-medium">{translateText("隧道协议")}</p>
                <div className="flex flex-col gap-2">
                  {tunnelForwardProtocolKeys.map((key) => (
                    <div key={key} className="flex min-h-10 items-center justify-between gap-2 rounded-md border border-kumo-hairline bg-kumo-base px-3 py-2">
                      <span className="min-w-0 truncate text-sm">{FORWARD_PROTOCOL_LABELS[key]}</span>
                      <OptimisticSwitch
                        className="shrink-0"
                        aria-label={FORWARD_PROTOCOL_LABELS[key]}
                        checked={forwardProtocols[key]}
                        onCheckedChangeAsync={(checked) => immediateSwitchMutation.mutateAsync({ forwardProtocols: { [key]: checked } as any })}
                        onToggleSuccess={(checked) => {
                          setForwardProtocols((current) => ({ ...current, [key]: checked }));
                          utils.system.adminSettings.invalidate();
                          utils.system.getSettings.invalidate();
                        }}
                        onToggleError={(error) => toast.error(error instanceof Error ? error.message : translateText("保存失败"))}
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
          <DialogFooter className="shrink-0 gap-2 border-t border-kumo-hairline pt-3 sm:border-0 sm:pt-0">
            <Button variant="outline" onClick={closeForwardProtocolDialog}>{translateText("关闭")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Upgrade Confirm Dialog */}
      <Dialog open={showUpgradeConfirm} onOpenChange={setShowUpgradeConfirm}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RocketLaunchIcon className="h-5 w-5 text-primary" />
              {translateText("确认升级并重启")}
            </DialogTitle>
            <DialogDescription>{translateText("即将升级到 {0}。", [formatVersionLabel(updateInfo?.latestVersion) || "-"])}</DialogDescription>
          </DialogHeader>
          <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">{translateText("当前版本")}</span>
              <code>{formatVersionLabel(upgradeStatus?.currentVersion || settings?.version) || "-"}</code>
            </div>
            <div className="mt-2 flex items-center justify-between">
              <span className="text-muted-foreground">{translateText("目标版本")}</span>
              <code>{formatVersionLabel(updateInfo?.latestVersion) || "-"}</code>
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setShowUpgradeConfirm(false)}>{translateText("取消")}</Button>
            <Button
              className="gap-2"
              disabled={startUpgradeMutation.isPending || isUpgradeRunning}
              onClick={() => {
                if (!updateInfo?.latestVersion) return;
                setShowUpgradeConfirm(false);
                startUpgradeMutation.mutate({ targetVersion: updateInfo.latestVersion });
              }}
            >
              <RocketLaunchIcon className="h-4 w-4" />
              {translateText("确认升级")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function Settings() {
  return (
    <DashboardLayout>
      <SettingsContent />
    </DashboardLayout>
  );
}
