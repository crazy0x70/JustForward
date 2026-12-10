import { getFormatLocale, t as translateText } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
const LOG_LEVEL_CLASS: Record<string, string> = { error: "text-destructive", warn: "text-amber-600 dark:text-amber-400", info: "text-primary" };

const normalizeSummary = (s?: Partial<PanelLogSummary> | null): PanelLogSummary => ({
  all: Number(s?.all) || 0, info: Number(s?.info) || 0, warn: Number(s?.warn) || 0, error: Number(s?.error) || 0, log: Number(s?.log) || 0,
});

export default function PanelLogsSection() {
  const [panelLogLevel, setPanelLogLevel] = useState<PanelLogLevel>("all");
  const summaryRef = useRef<PanelLogSummary>(EMPTY_PANEL_LOG_SUMMARY);

  const { data: panelLogs, isLoading, isFetching, refetch } = trpc.system.panelLogs.useQuery(
    { level: panelLogLevel, all: true },
    { placeholderData: (prev) => prev, refetchInterval: adaptivePollingInterval(pollingInterval("log")) },
  );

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
    onSuccess: async () => { toast.success(translateText("日志已清空")); await refetch(); },
    onError: (err) => toast.error(err.message || translateText("清空日志失败")),
  });

  const entries = panelLogs?.logs || [];
  if (panelLogs?.summary) summaryRef.current = normalizeSummary(panelLogs.summary as Partial<PanelLogSummary>);
  const summary = summaryRef.current;
  const levelTabs = [
    { value: "all", label: translateText("全部"), count: summary.all },
    { value: "info", label: "Info", count: summary.info },
    { value: "warn", label: "Warn", count: summary.warn },
    { value: "error", label: "Error", count: summary.error },
    { value: "log", label: "Log", count: summary.log },
  ] as const;

  return (
    <div className="flex flex-col gap-4">
      <Card className="border-kumo-hairline bg-kumo-base">
        <CardHeader>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <CardTitle className="flex items-center gap-2 text-base">
              <FileTextIcon className="h-4 w-4 text-primary" />
              {translateText("面板日志")}
            </CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" className="h-9 text-sm" onClick={() => exportLogsMutation.mutate({ level: panelLogLevel })} disabled={exportLogsMutation.isPending}>
                <DownloadSimpleIcon className="h-4 w-4" />{translateText("导出日志")}
              </Button>
              <Button variant="outline" className="h-9 text-sm" onClick={() => refetch()} disabled={isFetching}>{translateText("刷新")}</Button>
              <Button variant="destructive" className="h-9 text-sm" onClick={() => clearLogsMutation.mutate()} disabled={clearLogsMutation.isPending}>{translateText("清空日志")}</Button>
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
          {isLoading ? (
            <DataSectionLoading label={translateText("正在加载面板日志")} minHeight="h-[28rem] max-h-[65vh]" />
          ) : (
            <div className="h-[28rem] max-h-[65vh] overflow-y-auto overflow-x-hidden rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 font-mono text-xs leading-relaxed">
              {entries.length === 0 ? (
                <div className="flex h-full items-center justify-center text-muted-foreground">{translateText("暂无日志")}</div>
              ) : (
                <div className="space-y-1">
                  {entries.map((entry: any) => (
                    <div key={entry.id} className="grid gap-2 [content-visibility:auto] [contain-intrinsic-size:auto_22px] sm:grid-cols-[150px_56px_1fr]">
                      <span className="text-muted-foreground">{new Date(entry.createdAt).toLocaleString(getFormatLocale())}</span>
                      <span className={LOG_LEVEL_CLASS[entry.level] ?? "text-muted-foreground"}>{String(entry.level).toUpperCase()}</span>
                      <span className="whitespace-pre-wrap break-words text-foreground/90">{entry.message}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {translateText("共 {0} 条日志", [panelLogs?.total ?? entries.length])}
              {isFetching && !isLoading ? translateText("，正在刷新") : ""}
            </span>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
