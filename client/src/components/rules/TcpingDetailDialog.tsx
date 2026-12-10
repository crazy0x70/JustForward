import { t as translateText, useLanguage } from "@/i18n";
import { useMotionEnabled } from "@/components/MotionPolicy";
import { useEffect, useMemo, useState } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip as RTooltip, XAxis, YAxis } from "recharts";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { LatencyChartDialogHeader } from "@/components/LatencyChartDialogHeader";
import { LatencyPeakCutToggle } from "@/components/LatencyPeakCutToggle";
import { buildChainedTopologyView, ChainedRouteBanner } from "@/components/rules/ChainedRouteBanner";
import { LinkTestProbeView, parseLinkTestMessage } from "@/components/LinkTestLatencySummary";
import {
  DEFAULT_LATENCY_TIME_RANGE_HOURS, latencyTimeRangeLabel, LatencyTimeRangeSelect,
  type LatencyTimeRangeHours,
} from "@/components/LatencyTimeRangeSelect";
import { LatencyStabilityStats } from "@/components/LatencyStabilityStats";
import { LatencyHistoryDayStrip, LatencyHistoryTodayButton, useLatencyHistoryDays } from "@/components/LatencyHistoryDays";
import { Skeleton } from "@/components/ui/skeleton";
import {
  applyLatencyPeakCut, clipLatencyForChart, getLatencyStabilityStats,
  getLatencyYAxisMax, getLatencyYAxisTicks, normalizeLatencyProbeCounts, shouldWaitForFreshLatencySeries,
} from "@/lib/latencyChart";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";

type TcpingChartPoint = {
  label: string; fullLabel: string; latency: number; chartLatency: number; isTimeout: boolean;
  probeCount?: number | null; probeSuccesses?: number | null;
  minLatencyMs?: number | null; maxLatencyMs?: number | null;
};
type TcpingSeriesDatum = {
  recordedAt: string | Date; latencyMs?: number | null; isTimeout?: boolean | null;
  probeCount?: number | null; probeSuccesses?: number | null;
  minLatencyMs?: number | null; maxLatencyMs?: number | null;
};

const tcpingAnimatedKeys = new Set<number>();

function formatTcpingTime(dateStr: string | Date): string {
  const d = new Date(dateStr);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function TcpingTooltipContent({ active, payload, label }: any) {
  const data = active ? payload?.[0]?.payload : null;
  if (!data) return null;
  const latency = Number(data.latency || 0);
  const counts = normalizeLatencyProbeCounts(data);
  const latencyCls = latency < 50 ? "text-emerald-500" : latency < 100 ? "text-chart-3" : latency < 200 ? "text-amber-500" : "text-destructive";
  return (
    <div className="pointer-events-none rounded-lg border px-3 py-2 text-kumo-default shadow-md" style={{ backgroundColor: "var(--color-kumo-overlay)", borderColor: "var(--color-kumo-line)" }}>
      <p className="mb-1 text-xs text-muted-foreground">{data.fullLabel || label}</p>
      {counts.isTimeout
        ? <p className="text-sm font-semibold text-destructive">{translateText("超时")}</p>
        : latency > 0
          ? <p className="text-sm font-semibold tabular-nums"><span className={latencyCls}>{latency}ms</span></p>
          : <p className="text-sm text-muted-foreground">{translateText("无数据")}</p>}
      {counts.probeCount > 1 && counts.probeSuccesses < counts.probeCount && (
        <p className="mt-1 text-xs text-muted-foreground">
          {translateText("本轮探测失败 {0}/{1}（{2}%）", [
            counts.probeCount - counts.probeSuccesses, counts.probeCount,
            ((counts.probeCount - counts.probeSuccesses) / counts.probeCount * 100).toFixed(0),
          ])}
        </p>
      )}
    </div>
  );
}

function TcpingDetailDialog({ ruleId, ruleName, isForwardChain = false, open, onOpenChange }: {
  ruleId: number; ruleName: string; isForwardChain?: boolean; open: boolean; onOpenChange: (v: boolean) => void;
}) {
  const [peakCutEnabled, setPeakCutEnabled] = useState(false);
  const [timeRangeHours, setTimeRangeHours] = useState<LatencyTimeRangeHours>(DEFAULT_LATENCY_TIME_RANGE_HOURS);
  const history = useLatencyHistoryDays(timeRangeHours, open, pollingInterval("slow", open));
  const seriesRefetchInterval = adaptivePollingInterval(history.refetchInterval);
  const seriesQueryOpts = { enabled: open, refetchInterval: seriesRefetchInterval, refetchOnMount: "always" as const, refetchOnWindowFocus: false };
  const { data: counterStatistics } = trpc.rules.probeStatistics.useQuery({ ruleId, ...history.input }, seriesQueryOpts);
  const { data, isLoading, isFetching, isFetchedAfterMount } = trpc.rules.tcpingSeries.useQuery({ ruleId, ...history.input }, seriesQueryOpts);
  const daily = trpc.rules.tcpingSeries.useQuery({ ruleId, ...history.summaryInput }, {
    enabled: open, staleTime: 60_000, refetchInterval: adaptivePollingInterval(open ? 300_000 : false), refetchOnWindowFocus: false,
  });
  const { data: linkTopology } = trpc.rules.linkTopology.useQuery({ ruleId }, { enabled: open, staleTime: 10_000, refetchOnMount: "always", refetchOnWindowFocus: false });
  const isChainedTopology = !!linkTopology?.isChained && Array.isArray(linkTopology.plannedSegments) && linkTopology.plannedSegments.length > 0;
  const { data: latestChainedTest } = trpc.rules.latestTest.useQuery(
    { ruleId, includeActive: false },
    { enabled: open && isChainedTopology, staleTime: 10_000, refetchOnMount: "always", refetchInterval: seriesRefetchInterval, refetchOnWindowFocus: false },
  );
  const chainedFinalTargetIp = isChainedTopology ? String(linkTopology?.finalTargetIp || "").trim() : "";
  const { data: chainedTargetGeoRows } = trpc.rules.targetGeoBatch.useQuery(
    { targets: chainedFinalTargetIp ? [chainedFinalTargetIp] : [] },
    { enabled: open && isChainedTopology && !!chainedFinalTargetIp, staleTime: 24 * 60 * 60 * 1000, refetchOnWindowFocus: false },
  );

  const language = useLanguage();
  const chained = useMemo(() => buildChainedTopologyView(linkTopology, chainedTargetGeoRows), [chainedTargetGeoRows, language, linkTopology]);
  const parsedChainedTest = useMemo(() => parseLinkTestMessage(latestChainedTest?.message), [latestChainedTest?.message]);

  const rawSeriesData = data as TcpingSeriesDatum[] | undefined;
  const waitForFreshSeries = shouldWaitForFreshLatencySeries({ open, isFetching, isFetchedAfterMount, series: rawSeriesData });
  const seriesData = waitForFreshSeries ? undefined : rawSeriesData;
  const rangedSeriesData = useMemo(() => history.filter(seriesData), [seriesData, timeRangeHours, history.selectedDay]);
  const showInitialLoading = (isLoading || waitForFreshSeries) && !seriesData;

  const rawChartData = useMemo<TcpingChartPoint[]>(() => rangedSeriesData.map((d: TcpingSeriesDatum) => {
    const counts = normalizeLatencyProbeCounts(d);
    const latency = Number(d.latencyMs) || 0;
    const label = formatTcpingTime(d.recordedAt);
    return {
      label, fullLabel: label,
      latency: counts.isTimeout ? 0 : latency,
      chartLatency: counts.isTimeout ? 0 : clipLatencyForChart(latency),
      isTimeout: counts.isTimeout, probeCount: counts.probeCount, probeSuccesses: counts.probeSuccesses,
      minLatencyMs: d.minLatencyMs, maxLatencyMs: d.maxLatencyMs,
    };
  }), [rangedSeriesData]);

  const chartData = useMemo<TcpingChartPoint[]>(() => (
    peakCutEnabled
      ? applyLatencyPeakCut(rawChartData, [{ dataKey: "latency", timeoutKey: "isTimeout" }, { dataKey: "chartLatency", timeoutKey: "isTimeout" }]) as TcpingChartPoint[]
      : rawChartData
  ), [peakCutEnabled, rawChartData]);

  const yMax = useMemo(() => chartData.length ? getLatencyYAxisMax(Math.max(...chartData.map((d) => d.chartLatency)), 120) : 120, [chartData]);
  const yTicks = useMemo(() => getLatencyYAxisTicks(yMax), [yMax]);
  const tcpingStats = useMemo(() => getLatencyStabilityStats(rawChartData, counterStatistics ?? null), [rawChartData, counterStatistics, language]);
  const motionEnabled = useMotionEnabled();
  const shouldAnimateChart = motionEnabled && open && chartData.length > 0 && !tcpingAnimatedKeys.has(ruleId);
  useEffect(() => { if (shouldAnimateChart) tcpingAnimatedKeys.add(ruleId); }, [shouldAnimateChart, ruleId]);

  const axisStyle = { tick: { fontSize: 9, fill: "var(--text-color-kumo-subtle)" }, axisLine: { stroke: "var(--color-kumo-hairline)" }, tickLine: { stroke: "var(--color-kumo-hairline)" } };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[96svh] w-[calc(100vw-0.75rem)] max-w-[95vw] flex-col gap-3 overflow-hidden p-3 sm:max-w-3xl sm:p-6">
        <LatencyChartDialogHeader
          title={<>{translateText("链路延迟")} - {ruleName}</>}
          description={history.selectedDay
            ? translateText("{0} 链路延迟与探测统计。", [history.label])
            : isForwardChain
              ? translateText("最近 {0} 链路延迟与逐跳探测统计。", [latencyTimeRangeLabel(timeRangeHours)])
              : translateText("最近 {0} 链路延迟与探测统计。", [latencyTimeRangeLabel(timeRangeHours)])}
        >
          <LatencyTimeRangeSelect value={timeRangeHours} daySelected={!!history.selectedDay} onChange={(hours) => { setTimeRangeHours(hours); history.setSelectedDay(null); }} />
          <LatencyHistoryTodayButton onClick={history.today} />
          <LatencyPeakCutToggle id={`tcping-peak-cut-${ruleId}`} checked={peakCutEnabled} onCheckedChange={setPeakCutEnabled} className="shrink-0" />
        </LatencyChartDialogHeader>
        <div className="-mx-1 min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-1 py-0.5">
          {chained.isChained && linkTopology && (
            <div className="space-y-2">
              <ChainedRouteBanner items={linkTopology.chainItems} finalTarget={linkTopology.finalTarget} />
              <div className="rounded-lg border border-border/60 bg-muted/15 px-3 py-2">
                <LinkTestProbeView
                  parsed={parsedChainedTest}
                  fallbackLatencyMs={typeof latestChainedTest?.latencyMs === "number" && latestChainedTest.latencyMs > 0 ? latestChainedTest.latencyMs : null}
                  isSuccess={latestChainedTest?.status === "success"}
                  isTesting={latestChainedTest?.status === "pending" || latestChainedTest?.status === "running"}
                  sourceLabel={linkTopology.sourceLabel} targetLabel={linkTopology.targetLabel}
                  nodeMeta={chained.nodeMeta} nodeTooltips={chained.nodeTooltips} plannedSegments={chained.plannedSegments}
                  ignorePlannedResultsWhenDetailsPresent compactFrom={3} mobileStacked wrapDesktopRows
                />
              </div>
            </div>
          )}
          <div className="h-[42svh] min-h-[220px] w-full sm:h-72">
            {showInitialLoading ? (
              <Skeleton className="h-full w-full" />
            ) : chartData.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{translateText("暂无链路延迟数据")}</div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData} margin={{ top: 8, right: 10, left: -8, bottom: 0 }}>
                  <defs>
                    <linearGradient id="tcpingGradientRule" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--color-chart-2)" stopOpacity={0.3} />
                      <stop offset="95%" stopColor="var(--color-chart-2)" stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-kumo-hairline)" />
                  <XAxis dataKey="label" {...axisStyle} minTickGap={48} interval="preserveStartEnd" />
                  <YAxis {...axisStyle} tickFormatter={(v) => `${v}ms`} width={44} domain={[0, yMax]} allowDecimals={false} ticks={yTicks} />
                  <RTooltip content={<TcpingTooltipContent />} cursor={{ stroke: "var(--color-kumo-line)", strokeDasharray: "3 3" }} offset={12} wrapperStyle={{ pointerEvents: "none" }} />
                  <Area
                    type="monotone" dataKey="chartLatency" name={translateText("链路延迟")}
                    stroke="var(--color-chart-2)" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round"
                    fill="url(#tcpingGradientRule)" dot={false}
                    activeDot={{ r: 4, fill: "var(--color-chart-2)", stroke: "var(--color-kumo-base)", strokeWidth: 2 }}
                    isAnimationActive={shouldAnimateChart} animationDuration={shouldAnimateChart ? 500 : 0}
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
          <LatencyHistoryDayStrip days={history.days} selectedDay={history.selectedDay} onSelect={history.setSelectedDay} samples={daily.data} loading={daily.isLoading} error={daily.isError} />
          <LatencyStabilityStats
            stats={tcpingStats}
            sampleLabel={isForwardChain ? translateText("逐跳探测次数") : translateText("实际探测次数")}
            failureLabel={isForwardChain ? translateText("逐跳探测失败率") : translateText("链路探测丢包率")}
            counterStatistics={counterStatistics ?? null}
            description={isForwardChain
              ? translateText("按每一跳的实际探测统计，不等于端到端的业务丢包。旧版 Agent 的探测不计入。")
              : translateText("统计对当前目标的实际探测，不代表业务丢包，也不反映隧道路径是否健康。之前的数据不补算。")}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}

export { TcpingDetailDialog };
