import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import DataSectionLoading from "@/components/DataSectionLoading";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";
import { downloadTextFile } from "@/lib/fileDownload";
import { DownloadSimpleIcon, FileTextIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { toast } from "@/lib/localizedToast";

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

export default function PanelLogsSection() {
  const [panelLogLevel, setPanelLogLevel] = useState<PanelLogLevel>("all");
  const [exportLevel, setExportLevel] = useState<PanelLogLevel>("all");
  const panelLogSummaryRef = useRef<PanelLogSummary>(EMPTY_PANEL_LOG_SUMMARY);

  const { data: panelLogs, isLoading: panelLogsLoading, isFetching: panelLogsFetching, refetch: refetchPanelLogs } = trpc.system.panelLogs.useQuery({
    level: panelLogLevel,
    all: true,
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
            <div className="flex flex-wrap items-center gap-2">
              <Select value={exportLevel} onValueChange={(value) => setExportLevel(value as PanelLogLevel)}>
                <SelectTrigger className="h-9 w-32 text-sm">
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
                className="h-9 text-sm"
                onClick={() => exportLogsMutation.mutate({ level: exportLevel })}
                disabled={exportLogsMutation.isPending}
              >
                <DownloadSimpleIcon className="h-4 w-4" />
                {translateText("导出日志")}
              </Button>
              <Button
                variant="outline"
                className="h-9 text-sm"
                onClick={() => refetchPanelLogs()}
                disabled={panelLogsFetching}
              >
                {translateText("刷新")}
              </Button>
              <Button
                variant="destructive"
                className="h-9 text-sm"
                onClick={() => clearLogsMutation.mutate()}
                disabled={clearLogsMutation.isPending}
              >
                {translateText("清空日志")}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <Tabs value={panelLogLevel} onValueChange={(v) => setPanelLogLevel(v as PanelLogLevel)}>
            <TabsList className="grid h-auto w-full grid-cols-2 gap-1 bg-muted/50 p-1 sm:grid-cols-5">
              {levelTabs.map((tab) => (
                <TabsTrigger key={tab.value} value={tab.value} className="min-w-0 gap-1.5 text-xs">
                  {tab.label}
                  <span className="rounded bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">{tab.count}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {panelLogsLoading ? (
            <DataSectionLoading label={translateText("正在加载面板日志")} minHeight="h-[28rem] max-h-[65vh]" />
          ) : (
            <div className="h-[28rem] max-h-[65vh] overflow-y-auto overflow-x-hidden rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 font-mono text-xs leading-relaxed">
              {panelLogEntries.length === 0 ? (
                <div className="flex h-full items-center justify-center text-muted-foreground">{translateText("暂无日志")}</div>
              ) : (
                <div className="space-y-1">
                  {panelLogEntries.map((entry: any) => (
                    <div
                      key={entry.id}
                      className="grid gap-2 [content-visibility:auto] [contain-intrinsic-size:auto_22px] sm:grid-cols-[150px_56px_1fr]"
                    >
                      <span className="text-muted-foreground">{new Date(entry.createdAt).toLocaleString(getFormatLocale())}</span>
                      <span className={logLevelClass(entry.level)}>{String(entry.level).toUpperCase()}</span>
                      <span className="whitespace-pre-wrap break-words text-foreground/90">{entry.message}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {translateText("共 {0} 条日志", [panelLogs?.total ?? panelLogEntries.length])}
              {panelLogsFetching && !panelLogsLoading ? translateText("，正在刷新") : ""}
            </span>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
