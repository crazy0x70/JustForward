import { t as translateText } from "@/i18n";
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
import { Switch } from "@/components/ui/switch";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";
import { downloadTextFile, type TextDownloadFile } from "@/lib/fileDownload";
import { cn } from "@/lib/utils";
import {
  ArrowRightIcon,
  CheckCircleIcon,
  DatabaseIcon,
  DownloadSimpleIcon,
  ShieldCheckIcon,
  SpinnerGapIcon,
  UploadSimpleIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useMemo, useRef, useState, useEffect } from "react";
import { toast } from "@/lib/localizedToast";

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

export default function BackupRestoreSection({ panelUrl }: { panelUrl: string }) {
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
