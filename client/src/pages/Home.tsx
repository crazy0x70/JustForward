import { getFormatLocale } from "@/i18n";
import { t as translateText } from "@/i18n";
import { cn } from "@/lib/utils";
import { useAuth } from "@/_core/hooks/useAuth";
import AnimatedStatValue, { StatValuePersistenceContext } from "@/components/AnimatedStatValue";
import { useMotionEnabled } from "@/components/MotionPolicy";
import DashboardLayout from "@/components/DashboardLayout";
import { MetricReadout } from "@/components/MetricReadout";
import PanelStartView from "@/components/PanelStartView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { pollingInterval } from "@/lib/polling";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { evaluateQuickStart } from "@/lib/quickStart";
import { trpc } from "@/lib/trpc";
import {
  PulseIcon,
  ArrowLineDownIcon,
  ArrowRightIcon,
  ArrowsLeftRightIcon,
  ArrowLineUpIcon,
  ChartBarIcon,
  CheckCircleIcon,
  InfoIcon,
  HardDrivesIcon,
  PathIcon,
  ShieldIcon,
  WifiHighIcon,
  LightningIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "@/lib/localizedToast";
import { Redirect, useLocation } from "wouter";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip as RTooltip,
  XAxis,
  YAxis,
} from "recharts";

const LOGIN_WELCOME_TOAST_KEY = "justforward.loginWelcome";
const TRAFFIC_PIE_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-4)", "var(--chart-5)", "var(--chart-3)", "#14b8a6", "#ec4899", "#f97316", "#64748b", "#a3a3a3"];
const DASHBOARD_RULE_ACTIVE_COLOR = "var(--chart-1)";
const TRAFFIC_PIE_MAX_SEGMENTS = 5;

type TrafficPieDatum = {
  id: number | string;
  name: string;
  value: number;
  color: string;
  percent: number;
};

function formatBytes(bytes: number | string | null | undefined): string {
  const num = Number(bytes);
  if (!num || Number.isNaN(num)) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log(Math.abs(num)) / Math.log(1024)));
  return `${parseFloat((num / 1024 ** index).toFixed(index === 0 ? 0 : 2))} ${units[index]}`;
}

function formatQuotaBytes(bytes: number | string | null | undefined): string {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "0 GB";
  return `${parseFloat((num / (1024 ** 3)).toFixed(2))} GB`;
}

function formatTrafficTime(value: string | Date): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hour}:${minute}`;
}

function formatDate(value: string | Date | null | undefined): string {
  if (!value) return translateText("永久有效");
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? translateText("永久有效") : date.toLocaleDateString(getFormatLocale());
}

function getExpiryStatus(value: string | Date | null | undefined) {
  if (!value) return { label: translateText("永久有效"), tone: "normal" as const };
  const expiry = new Date(value).getTime();
  if (Number.isNaN(expiry)) return { label: translateText("永久有效"), tone: "normal" as const };
  const diffDays = Math.ceil((expiry - Date.now()) / 86_400_000);
  if (diffDays < 0) return { label: translateText("已到期"), tone: "danger" as const };
  if (diffDays <= 7) return { label: diffDays === 0 ? translateText("今日到期") : translateText("剩余 {0} 天", [diffDays]), tone: "warning" as const };
  return { label: translateText("剩余 {0} 天", [diffDays]), tone: "normal" as const };
}

export function DashboardStatCard({
  title,
  value,
  subtitle,
  icon: Icon,
  loading,
  cacheKey,
  fallbackValue,
  className,
  index = 0,
  direction,
}: {
  title: string;
  value: string | number;
  subtitle?: string;
  icon: React.ElementType;
  loading?: boolean;
  cacheKey: string;
  fallbackValue?: string | number;
  className?: string;
  index?: number;
  direction?: "inbound" | "outbound";
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <Card enterIndex={index} interactive hoverable disableEnterAnimation className="pearl-stat h-full border-kumo-hairline">
        <CardContent className="p-4">
          <MetricReadout
            title={title}
            icon={Icon}
            direction={direction}
            value={
              <AnimatedStatValue
                as="p"
                value={value}
                loading={loading}
                cacheKey={cacheKey}
                fallbackValue={fallbackValue}
                className="[overflow-wrap:anywhere]"
              />
            }
            hint={subtitle && (
              <AnimatedStatValue
                as="p"
                value={subtitle}
                loading={loading}
                cacheKey={`${cacheKey}.subtitle`}
                fallbackValue=""
                className="break-words"
              />
            )}
          />
        </CardContent>
      </Card>
    </div>
  );
}

function CircularProgress({ value, color }: { value: number; color: string }) {
  const size = 78;
  const strokeWidth = 6;
  const radius = (size - strokeWidth) / 2;
  const circumference = radius * 2 * Math.PI;
  const offset = circumference - (Math.min(value, 100) / 100) * circumference;

  return (
    <div className="relative inline-flex items-center justify-center">
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="currentColor" strokeWidth={strokeWidth} className="text-kumo-fill" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          className="transition-[stroke-dashoffset] duration-300 ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none"
        />
      </svg>
      <span className="absolute text-sm font-bold tabular-nums">{Math.round(value)}%</span>
    </div>
  );
}

function FixedColorProgress({ value, color, className = "" }: { value: number; color: string; className?: string }) {
  const normalized = Math.max(0, Math.min(100, Number(value) || 0));
  return (
    <div className={`relative h-4 w-full overflow-hidden rounded-full bg-secondary ${className}`}>
      <div className="h-full w-full origin-left rounded-full transition-transform duration-300 ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none" style={{ transform: `scaleX(${normalized / 100})`, backgroundColor: color }} />
    </div>
  );
}

function TrafficTooltipContent({ active, payload, label }: any) {
  if (!active || !payload?.length) return null;
  const data = payload[0]?.payload;
  if (!data) return null;
  return (
    <div
      className="rounded-lg border px-3 py-2 shadow-md"
      style={{
        backgroundColor: "var(--color-kumo-overlay)",
        borderColor: "var(--color-kumo-line)",
        color: "var(--text-color-kumo-default)",
      }}
    >
      <p className="mb-1.5 text-xs" style={{ color: "var(--text-color-kumo-subtle)" }}>{data.fullLabel || label}</p>
      <div className="space-y-1">
        <p className="flex items-center gap-1.5 text-xs tabular-nums">
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: "var(--traffic-in)" }} />
          <span className="text-muted-foreground">{translateText("入向")}</span>
          <span className="ml-auto font-semibold">{formatBytes(data.bytesIn)}</span>
        </p>
        <p className="flex items-center gap-1.5 text-xs tabular-nums">
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: "var(--traffic-out)" }} />
          <span className="text-muted-foreground">{translateText("出向")}</span>
          <span className="ml-auto font-semibold">{formatBytes(data.bytesOut)}</span>
        </p>
      </div>
    </div>
  );
}

function PieTooltipContent({ active, payload }: any) {
  if (!active || !payload?.length) return null;
  const item = payload[0]?.payload;
  if (!item) return null;
  return (
    <div
      className="rounded-lg border px-3 py-2 shadow-md"
      style={{
        backgroundColor: "var(--color-kumo-overlay)",
        borderColor: "var(--color-kumo-line)",
        color: "var(--text-color-kumo-default)",
      }}
    >
      <div className="flex items-center gap-2">
        <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: item.color }} />
        <p className="max-w-52 truncate text-xs font-medium">{item.name}</p>
      </div>
      <div className="mt-1.5 flex items-center gap-3 text-xs tabular-nums" style={{ color: "var(--text-color-kumo-subtle)" }}>
        <span>{formatBytes(item.value)}</span>
        <span>{item.percent}%</span>
      </div>
    </div>
  );
}

function TrafficPieLoadingState() {
  return (
    <div className="grid gap-3 sm:grid-cols-[170px_minmax(0,1fr)] lg:grid-cols-1 2xl:grid-cols-[170px_minmax(0,1fr)]">
      <div className="flex h-44 min-w-0 items-center justify-center">
        <div className="relative flex h-32 w-32 items-center justify-center">
          <div className="absolute inset-0 rounded-full border-[18px] border-muted/70" />
          <div className="absolute inset-0 animate-spin rounded-full border-[18px] border-transparent border-r-blue-600/30 border-t-blue-600/80" />
          <div className="absolute inset-7 rounded-full bg-card/90 shadow-inner" />
          <div className="relative space-y-2 text-center">
            <Skeleton className="mx-auto h-4 w-16" />
            <Skeleton className="mx-auto h-2.5 w-8" />
          </div>
        </div>
      </div>
      <div className="space-y-2 py-1 text-xs">
        {[0, 1, 2].map((item) => (
          <div key={item} className="grid grid-cols-[minmax(0,1fr)_4.75rem_3rem] items-center gap-2 border-t border-border/50 py-1.5 first:border-t-0">
            <div className="flex min-w-0 items-center gap-2">
              <Skeleton className="h-2.5 w-2.5 shrink-0 rounded-full" />
              <Skeleton className="h-3 w-5 shrink-0" />
              <Skeleton className="h-3 min-w-0 flex-1" />
            </div>
            <Skeleton className="ml-auto h-3 w-16" />
            <Skeleton className="ml-auto h-3 w-9" />
          </div>
        ))}
      </div>
    </div>
  );
}

function TrafficPieSection({
  title,
  data,
  loading,
  wide = false,
}: {
  title: string;
  data: Array<{ id: number; name: string; value: number }>;
  loading: boolean;
  wide?: boolean;
}) {
  const [hasAnimated, setHasAnimated] = useState(false);
  const chartData = useMemo<TrafficPieDatum[]>(() => {
    const normalized = data
      .map((item) => ({ ...item, value: Number(item.value) || 0 }))
      .filter((item) => item.value > 0)
      .sort((a, b) => b.value - a.value);
    const visible = normalized.slice(0, TRAFFIC_PIE_MAX_SEGMENTS);
    const rest = normalized.slice(TRAFFIC_PIE_MAX_SEGMENTS);
    const merged = rest.length > 0
      ? [...visible, { id: "other", name: translateText("其他"), value: rest.reduce((sum, item) => sum + item.value, 0) }]
      : visible;
    const sum = merged.reduce((acc, item) => acc + item.value, 0);
    return merged.map((item, index) => ({
      id: item.id,
      name: item.name,
      value: item.value,
      color: TRAFFIC_PIE_COLORS[index % TRAFFIC_PIE_COLORS.length],
      percent: sum > 0 ? Number(((item.value / sum) * 100).toFixed(1)) : 0,
    }));
  }, [data]);
  const total = chartData.reduce((sum, item) => sum + item.value, 0);
  const motionEnabled = useMotionEnabled();
  const shouldAnimate = motionEnabled && chartData.length > 0 && total > 0 && !hasAnimated;

  return (
    <section aria-label={title} className="min-w-0 p-4 sm:p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
          <ChartBarIcon className="h-4 w-4" />
          {title}
        </h3>
        <span className="text-[11px] text-muted-foreground/70">{translateText("近 24H")}</span>
      </div>
      {loading && chartData.length === 0 ? (
        <TrafficPieLoadingState />
      ) : chartData.length === 0 || total <= 0 ? (
        <div className="flex h-44 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-kumo-hairline bg-kumo-recessed/50 text-sm text-muted-foreground">
          <ChartBarIcon className="h-5 w-5 text-muted-foreground/50" />
          {translateText("暂无流量数据")}
        </div>
      ) : (
        <div className={cn("grid gap-3", wide
          ? "sm:grid-cols-[220px_minmax(0,1fr)] sm:items-center sm:gap-x-6 xl:grid-cols-[260px_minmax(0,1fr)]"
          : "sm:grid-cols-[170px_minmax(0,1fr)] lg:grid-cols-1 2xl:grid-cols-[170px_minmax(0,1fr)]")}>
          <div className={cn("h-44 min-w-0", wide && "sm:h-56")}>
            <ResponsiveContainer width="100%" height="100%">
              <PieChart margin={{ top: 4, right: 4, bottom: 4, left: 4 }}>
                <Pie
                  data={chartData}
                  dataKey="value"
                  nameKey="name"
                  cx="50%"
                  cy="50%"
                  startAngle={90}
                  endAngle={-270}
                  innerRadius="60%"
                  outerRadius="80%"
                  paddingAngle={2}
                  minAngle={3}
                  cornerRadius={6}
                  label={false}
                  labelLine={false}
                  isAnimationActive={shouldAnimate}
                  animationBegin={shouldAnimate ? 80 : 0}
                  animationDuration={shouldAnimate ? 900 : 0}
                  animationEasing="ease-out"
                  onAnimationEnd={() => setHasAnimated(true)}
                >
                  {chartData.map((item) => (
                    <Cell key={item.id} fill={item.color} stroke="transparent" strokeWidth={0} />
                  ))}
                </Pie>
                <text x="50%" y="46%" textAnchor="middle" dominantBaseline="central" className="fill-foreground text-sm font-semibold tabular-nums">
                  {formatBytes(total)}
                </text>
                <text x="50%" y="59%" textAnchor="middle" dominantBaseline="central" className="fill-muted-foreground text-[11px]">{translateText("合计")}</text>
                <RTooltip content={<PieTooltipContent />} wrapperStyle={{ pointerEvents: "none" }} />
              </PieChart>
            </ResponsiveContainer>
          </div>
          <div className={cn("max-h-44 min-w-0 overflow-y-auto text-xs", wide && "sm:max-h-56")}>
            {chartData.map((item, index) => (
              <div
                key={item.id}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(4.75rem,max-content)_3rem] items-center gap-2 border-t border-border/50 py-1.5 first:border-t-0"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
                  <span className="w-5 shrink-0 text-[11px] font-semibold text-muted-foreground">#{index + 1}</span>
                  <span className="min-w-0 truncate font-medium" title={item.name}>{item.name}</span>
                </div>
                <div className="whitespace-nowrap text-right text-muted-foreground tabular-nums">
                  {formatBytes(item.value)}
                </div>
                <div className="whitespace-nowrap text-right font-semibold tabular-nums">
                  {item.percent}%
                </div>
                <div aria-hidden="true" className="pearl-share-track col-span-3 h-1 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full w-full origin-left rounded-full transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
                    style={{
                      transform: `scaleX(${Math.max(0, Math.min(100, item.percent)) / 100})`,
                      backgroundColor: item.color,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

type TrafficSectionData = Array<{ id: number; name: string; value: number }>;

function hasTrafficData(data: TrafficSectionData) {
  return data.some((item) => Number(item.value) > 0);
}

export function DashboardTrafficOverview({ tunnelData, portData, loading }: {
  tunnelData: TrafficSectionData;
  portData: TrafficSectionData;
  groupData?: TrafficSectionData;
  loading: boolean;
}) {
  const sections = [
    { key: "tunnel", title: translateText("隧道流量"), data: tunnelData },
    { key: "port", title: translateText("端口转发流量"), data: portData },
  ];
  const visibleSections = loading ? sections : sections.filter((section) => hasTrafficData(section.data));
  const emptySections = loading ? [] : sections.filter((section) => !hasTrafficData(section.data));
  const columns = visibleSections.length >= 2 ? "lg:grid-cols-2 lg:divide-x lg:divide-y-0" : "lg:grid-cols-1";

  return (
    <Card className="border-kumo-hairline">
      {!loading && emptySections.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-kumo-hairline px-4 py-3 text-xs sm:px-5">
          <span className="shrink-0 font-medium text-muted-foreground">{translateText("暂无数据")}</span>
          {emptySections.map((section) => (
            <span key={section.key} className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md bg-kumo-recessed px-2 py-1 text-muted-foreground">
              <span className="truncate">{section.title}</span>
              <span className="shrink-0 text-muted-foreground/70">{translateText("暂无")}</span>
            </span>
          ))}
        </div>
      )}
      <div className={`grid min-w-0 divide-y divide-kumo-hairline ${columns}`}>
        {visibleSections.map((section) => (
          <TrafficPieSection
            key={section.key}
            title={section.title}
            data={section.data}
            loading={loading}
            wide={visibleSections.length === 1 && !loading}
          />
        ))}
      </div>
    </Card>
  );
}

export function DashboardStatusOverview({ isAdmin, loading, onlineHosts, totalHosts, activeRules, totalRules }: {
  isAdmin: boolean;
  loading: boolean;
  onlineHosts: number;
  totalHosts: number;
  activeRules: number;
  totalRules: number;
}) {
  const onlineRate = totalHosts > 0 ? Math.round((onlineHosts / totalHosts) * 100) : 0;
  const activeRate = totalRules > 0 ? Math.round((activeRules / totalRules) * 100) : 0;
  return (
    <Card className="border-kumo-hairline">
      <div className={`grid min-w-0 divide-y divide-kumo-hairline lg:divide-x lg:divide-y-0 ${isAdmin ? "lg:grid-cols-3" : "lg:grid-cols-2"}`}>
        {isAdmin && (
          <section aria-label={translateText("主机在线率")} className="min-w-0 p-4 sm:p-5">
            <h3 className="mb-4 flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <WifiHighIcon className="h-4 w-4" />
              {translateText("主机在线率")}
            </h3>
            <div className="flex items-center gap-5">
              {loading ? <Skeleton className="h-20 w-20 rounded-full" /> : <CircularProgress value={onlineRate} color="var(--chart-2)" />}
              <div className="space-y-2 text-sm tabular-nums">
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  {translateText("在线 ")}{onlineHosts}
                </div>
                <div className="flex items-center gap-2 text-muted-foreground">
                  <span className="h-2 w-2 rounded-full bg-muted-foreground/30" />
                  {translateText("离线 ")}{totalHosts - onlineHosts}
                </div>
              </div>
            </div>
          </section>
        )}
        <section aria-label={translateText("规则启用率")} className="min-w-0 p-4 sm:p-5">
          <h3 className="mb-4 flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <LightningIcon className="h-4 w-4" />
            {translateText("规则启用率")}
          </h3>
          <div className="flex items-center gap-5">
            {loading ? <Skeleton className="h-20 w-20 rounded-full" /> : <CircularProgress value={activeRate} color={DASHBOARD_RULE_ACTIVE_COLOR} />}
            <div className="space-y-2 text-sm tabular-nums">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: DASHBOARD_RULE_ACTIVE_COLOR }} />
                {translateText("已启用 ")}{activeRules}
              </div>
              <div className="flex items-center gap-2 text-muted-foreground">
                <span className="h-2 w-2 rounded-full bg-muted-foreground/30" />
                {translateText("停用 ")}{totalRules - activeRules}
              </div>
            </div>
          </div>
        </section>
        <section aria-label={translateText("系统概览")} className="min-w-0 p-4 sm:p-5">
          <h3 className="mb-4 flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <PulseIcon className="h-4 w-4" />
            {translateText("系统概览")}
          </h3>
          <div className="flex min-h-20 flex-col justify-center gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm text-muted-foreground">{translateText("用户角色")}</span>
              <Badge variant="secondary" className="px-2 py-0.5 text-[11px]">
                {isAdmin ? <><ShieldIcon className="h-3 w-3" />{translateText("管理员")}</> : translateText("普通用户")}
              </Badge>
            </div>
          </div>
        </section>
      </div>
    </Card>
  );
}

function DashboardContent() {
  const motionEnabled = useMotionEnabled();
  const { user } = useAuth();
  const [, setLocation] = useLocation();
  const isAdmin = user?.role === "admin";
  const { data: stats, isLoading, isError: statsError, dataUpdatedAt: statsAt } = trpc.dashboard.stats.useQuery(undefined, { refetchInterval: adaptivePollingInterval(pollingInterval("normal")), placeholderData: (previousData) => previousData });
  const { data: quickStartStats } = trpc.dashboard.quickStart.useQuery(undefined, {
    enabled: isAdmin,
    refetchOnMount: "always",
    refetchInterval: adaptivePollingInterval(pollingInterval("normal")),
  });
  const quickStartState = useMemo(() => evaluateQuickStart(quickStartStats), [quickStartStats]);
  const { data: trafficTotals, isLoading: trafficTotalsLoading, isError: totalsError, dataUpdatedAt: totalsAt } = trpc.dashboard.trafficTotals.useQuery(undefined, {
    refetchInterval: adaptivePollingInterval(pollingInterval("normal")),
    staleTime: 5000,
    placeholderData: (previousData) => previousData,
  });
  const { data: userTraffic = [], isLoading: userTrafficLoading } = trpc.dashboard.userTraffic.useQuery(undefined, { refetchInterval: adaptivePollingInterval(pollingInterval("slow")), placeholderData: (previousData) => previousData });
  const { data: trafficBreakdown, isLoading: breakdownLoading, isError: breakdownError, dataUpdatedAt: breakdownAt } = trpc.dashboard.trafficBreakdown.useQuery(
    { hours: 24, limit: 30 },
    { refetchInterval: adaptivePollingInterval(pollingInterval("slow")), staleTime: 25000, placeholderData: (previousData) => previousData },
  );
  const { data: trafficSeries, isLoading: trendLoading, isError: trendError, dataUpdatedAt: trendAt } = trpc.dashboard.trafficSeries.useQuery(
    { hours: 24, bucketMinutes: 60 },
    { refetchInterval: adaptivePollingInterval(pollingInterval("slow")), staleTime: 25000, placeholderData: (previousData) => previousData },
  );

  const chartData = useMemo(
    () =>
      (trafficSeries || []).map((point: any) => ({
        label: formatTrafficTime(point.bucket),
        fullLabel: formatTrafficTime(point.bucket),
        bytesIn: Number(point.bytesIn) || 0,
        bytesOut: Number(point.bytesOut) || 0,
      })),
    [trafficSeries],
  );

  const currentUserTraffic = useMemo(() => {
    return userTraffic.find((item: any) => Number(item.id) === Number(user?.id)) || user;
  }, [userTraffic, user]);

  const [cachedTrafficBreakdown, setCachedTrafficBreakdown] = useState<typeof trafficBreakdown | null>(null);
  useEffect(() => {
    if (trafficBreakdown) setCachedTrafficBreakdown(trafficBreakdown);
  }, [trafficBreakdown]);
  const visibleTrafficBreakdown = trafficBreakdown || cachedTrafficBreakdown;

  const trafficLimit = Number((currentUserTraffic as any)?.trafficLimit) || 0;
  const trafficUsed = Number((currentUserTraffic as any)?.trafficUsed) || 0;
  const trafficPercent = trafficLimit > 0 ? Math.min(100, Math.round((trafficUsed / trafficLimit) * 100)) : 0;
  const accountTrafficLoading = userTrafficLoading && !currentUserTraffic;
  const dashboardRefreshFailed = statsError || totalsError || breakdownError || trendError;
  const dashboardUpdatedAt = Math.min(...[statsAt, totalsAt, breakdownAt, trendAt].filter(at => at > 0));
  const accountCacheScope = user?.id ? String(user.id) : "current";
  const accountExpiresAt = (currentUserTraffic as any)?.expiresAt ?? null;
  const canForward = isAdmin || !!(currentUserTraffic as any)?.canAddRules;
  const canForwardText = canForward ? translateText("转发已启用") : translateText("转发已停用");
  const expiry = canForward ? getExpiryStatus(accountExpiresAt) : { label: "---", tone: "normal" as const };
  const quotaExpiryText = canForward ? formatDate(accountExpiresAt) : "---";
  const quotaProgressText = trafficLimit > 0
    ? `${formatQuotaBytes(trafficUsed)} / ${formatQuotaBytes(trafficLimit)} (${trafficPercent}%)`
    : translateText("{0} / 不限", [formatQuotaBytes(trafficUsed)]);
  const quotaProgressValue = trafficLimit > 0 ? trafficPercent : 0;

  const tunnelRuleTrafficData = useMemo(
    () => (visibleTrafficBreakdown?.tunnelRules || []).map((item: any) => ({ id: Number(item.id), name: item.name, value: Number(item.totalBytes) || 0 })),
    [visibleTrafficBreakdown?.tunnelRules],
  );
  const portRuleTrafficData = useMemo(
    () => (visibleTrafficBreakdown?.portRules || []).map((item: any) => ({ id: Number(item.id), name: item.name, value: Number(item.totalBytes) || 0 })),
    [visibleTrafficBreakdown?.portRules],
  );

  return (
    <div className="space-y-6">
      <div className="pearl-page-header">
        <div>
          <h1 className="text-xl font-semibold sm:text-2xl">{translateText("仪表盘")}</h1>
          <p className="mt-1 text-xs text-muted-foreground" title={stats?.summaryUpdatedAt ? translateText("上次更新：{0}", [new Date(stats.summaryUpdatedAt).toLocaleString(getFormatLocale())]) : undefined}>
            {translateText("流量与节点统计约每分钟更新")}
          </p>
        </div>
        {dashboardRefreshFailed && (
          <div className="flex flex-wrap items-center gap-3">
            <Badge
              variant="outline"
              title={Number.isFinite(dashboardUpdatedAt) ? translateText("上次更新：{0}", [new Date(dashboardUpdatedAt).toLocaleString(getFormatLocale())]) : undefined}
              className="max-w-full gap-1.5 whitespace-normal border-kumo-line bg-kumo-recessed px-3 py-1.5 text-kumo-default"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" aria-hidden="true" />
              {translateText("部分数据更新失败，保留上次结果")}
            </Badge>
          </div>
        )}
      </div>

      {isAdmin && quickStartStats && !quickStartState.allDone && (
        <Card className="border-kumo-line bg-kumo-base">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm font-semibold">
              <LightningIcon className="h-4 w-4 text-primary" />
              {translateText("快速开始")}
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-3">
            {[
              {
                key: "hosts",
                done: quickStartState.hostsDone,
                icon: HardDrivesIcon,
                title: translateText("1. 添加 Linux 主机"),
                desc: quickStartState.hostsDone
                  ? translateText("已接入 {0} 台主机（{1} 台在线）", [quickStartStats.totalHosts, quickStartStats.onlineHosts])
                  : translateText("添加入口或出口服务器并执行 Agent 一键安装命令。"),
                action: translateText("前往主机监控"),
                path: "/hosts",
              },
              {
                key: "tunnels",
                done: quickStartState.linksDone,
                icon: PathIcon,
                title: translateText("2. 配置隧道或端口转发"),
                desc: quickStartState.linksDone
                  ? translateText("已配置 {0} 条隧道、{1} 个端口转发入口", [quickStartStats.totalTunnels, quickStartStats.totalForwardGroups])
                  : translateText("在主机之间建立 GOST / Realm 加密隧道，或创建端口转发入口。"),
                action: translateText("前往隧道管理"),
                path: "/tunnels",
              },
              {
                key: "rules",
                done: quickStartState.rulesDone,
                icon: ArrowsLeftRightIcon,
                title: translateText("3. 创建转发规则"),
                desc: quickStartState.rulesDone
                  ? translateText("已创建 {0} 条转发规则", [quickStartStats.totalRules])
                  : translateText("为业务服务分配入口端口并配置目标地址，支持单条与批量管理。"),
                action: translateText("前往转发规则"),
                path: "/rules",
              },
            ].map((step) => {
              const Icon = step.icon;
              return (
                <div
                  key={step.key}
                  className={cn(
                    "flex flex-col justify-between gap-3 rounded-lg border p-3.5",
                    step.done
                      ? "border-emerald-500/30 bg-kumo-recessed"
                      : "border-kumo-hairline bg-kumo-recessed",
                  )}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-sm font-medium">
                        <Icon className={cn("h-4 w-4 shrink-0", step.done ? "text-emerald-600 dark:text-emerald-400" : "text-primary")} />
                        {step.title}
                      </span>
                      {step.done && (
                        <Badge variant="outline" className="h-5 shrink-0 gap-1 border-emerald-500/30 bg-emerald-500/10 px-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                          <CheckCircleIcon className="h-3.5 w-3.5 shrink-0" />
                          {translateText("已完成")}
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs leading-5 text-muted-foreground">{step.desc}</p>
                  </div>
                  <div>
                    <Button
                      type="button"
                      size="sm"
                      variant={step.done ? "outline" : "default"}
                      className="gap-1.5"
                      onClick={() => setLocation(step.path)}
                    >
                      {step.action}
                      <ArrowRightIcon className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      <div className={`grid grid-cols-2 gap-3 sm:gap-4 ${isAdmin ? "lg:grid-cols-4" : "lg:grid-cols-3"}`}>
        {isAdmin && (
          <DashboardStatCard
            title={translateText("主机总数")}
            value={stats?.totalHosts ?? 0}
            subtitle={translateText("{0} 台在线", [stats?.onlineHosts ?? 0])}
            icon={HardDrivesIcon}
            loading={isLoading || !stats}
            cacheKey="home.stats.totalHosts"
            fallbackValue="—"
            index={0}
          />
        )}
        <DashboardStatCard
          title={translateText("转发规则")}
          value={stats?.totalRules ?? 0}
          subtitle={translateText("{0} 条已启用", [stats?.activeRules ?? 0])}
          icon={ArrowsLeftRightIcon}
          loading={isLoading || !stats}
          cacheKey="home.stats.totalRules"
          fallbackValue="—"
          className={isAdmin ? undefined : "col-span-2 lg:col-span-1"}
          index={isAdmin ? 1 : 0}
        />
        <DashboardStatCard
          title={translateText("入向流量")}
          direction="inbound"
          value={formatBytes(trafficTotals?.totalTrafficIn ?? 0)}
          subtitle={translateText("累计入向")}
          icon={ArrowLineDownIcon}
          loading={trafficTotalsLoading || !trafficTotals}
          cacheKey="home.stats.totalTrafficIn"
          fallbackValue="—"
          index={isAdmin ? 2 : 1}
        />
        <DashboardStatCard
          title={translateText("出向流量")}
          direction="outbound"
          value={formatBytes(trafficTotals?.totalTrafficOut ?? 0)}
          subtitle={translateText("累计出向")}
          icon={ArrowLineUpIcon}
          loading={trafficTotalsLoading || !trafficTotals}
          cacheKey="home.stats.totalTrafficOut"
          fallbackValue="—"
          index={isAdmin ? 3 : 2}
        />
      </div>

      {isAdmin ? (
        <Card className="relative overflow-hidden border-border/60 bg-card">
          <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-primary/40 to-transparent" />
          <CardHeader className="pb-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
                <ShieldIcon className="h-4 w-4" />
                {translateText("我的账户")}
              </CardTitle>
              <Badge variant="outline" className="w-fit self-start border-emerald-500/30 text-emerald-600">
                {translateText("管理员权限")}
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <PulseIcon className="h-3 w-3" />
                  {translateText("我的已用流量")}
                </p>
                <AnimatedStatValue
                  as="p"
                  value={formatBytes(trafficUsed)}
                  loading={accountTrafficLoading}
                  cacheKey={`home.account.${accountCacheScope}.trafficUsed`}
                  fallbackValue="0 B"
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
                <p className="mt-1 text-[11px] text-muted-foreground">{translateText("按当前登录账号统计")}</p>
              </div>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <ShieldIcon className="h-3 w-3" />
                  {translateText("权限状态")}
                </p>
                <p className="mt-1 text-xl font-semibold">{translateText("管理员")}</p>
                <p className="mt-1 text-[11px] text-muted-foreground">{translateText("无配额与主机权限限制")}</p>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : (
        <Card className="relative overflow-hidden border-border/60 bg-card">
          <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-primary/40 to-transparent" />
          <CardHeader className="pb-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
                <ShieldIcon className="h-4 w-4" />
                {translateText("我的账户状态")}
              </CardTitle>
              <div className="flex flex-wrap gap-2">
                <Badge variant={canForward ? "outline" : "destructive"} className={canForward ? "border-emerald-500/30 text-emerald-600" : ""}>
                  {canForwardText}
                </Badge>
                <Badge variant={expiry.tone === "danger" ? "destructive" : "outline"} className={expiry.tone === "warning" ? "border-amber-500/40 text-amber-600" : ""}>
                  {expiry.label}
                </Badge>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="text-xs text-muted-foreground">{translateText("流量额度")}</p>
                <AnimatedStatValue
                  as="p"
                  value={quotaProgressText}
                  loading={accountTrafficLoading}
                  cacheKey={`home.account.${accountCacheScope}.planProgress`}
                  fallbackValue="---"
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
              </div>
              <div className="pearl-hover-card rounded-lg border border-border/50 bg-background/35 p-3">
                <p className="text-xs text-muted-foreground">{translateText("到期时间")}</p>
                <AnimatedStatValue
                  as="p"
                  value={quotaExpiryText}
                  loading={accountTrafficLoading}
                  cacheKey={`home.account.${accountCacheScope}.planExpiry`}
                  fallbackValue="---"
                  className="mt-1 text-xl font-semibold tabular-nums"
                />
              </div>
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span>{translateText("流量额度使用进度")}</span>
                <span className="tabular-nums">{quotaProgressText}</span>
              </div>
              <Progress value={quotaProgressValue} className="h-2" />
              {(currentUserTraffic as any)?.trafficAutoReset && (
                <p className="text-[11px] text-muted-foreground/70">
                  {translateText("每月 {0} 日自动重置流量。", [(currentUserTraffic as any).trafficResetDay || 1])}
                </p>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      <Card variant="featured" className="border-border/40">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between">
            <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <ChartBarIcon className="h-4 w-4" />
              {translateText("近 24H 流量展示")}
              <span className="text-xs font-normal text-muted-foreground/80">{translateText("每小时汇总")}</span>
            </CardTitle>
            <div className="flex items-center gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <span className="h-0.5 w-4 rounded-full" style={{ backgroundColor: "var(--traffic-in)" }} />
                {translateText("入向")}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="h-0 w-4 border-t-2 border-dashed" style={{ borderColor: "var(--traffic-out)" }} />
                {translateText("出向")}
              </span>
            </div>
          </div>
          <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground/80">
            <InfoIcon className="h-3 w-3" />
            {translateText("每小时汇总一次可见规则流量。")}
          </p>
        </CardHeader>
        <CardContent>
          <div className="h-52 w-full sm:h-64">
            {trendLoading && !trafficSeries ? (
              <Skeleton className="h-full w-full" />
            ) : chartData.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{translateText("暂无流量数据")}</div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="trafficInGradient" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--traffic-in)" stopOpacity={0.3} />
                      <stop offset="95%" stopColor="var(--traffic-in)" stopOpacity={0.02} />
                    </linearGradient>
                    <linearGradient id="trafficOutGradient" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--traffic-out)" stopOpacity={0.18} />
                      <stop offset="95%" stopColor="var(--traffic-out)" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} strokeDasharray="3 5" stroke="var(--color-kumo-hairline)" />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 11, fill: "var(--text-color-kumo-subtle)" }}
                    axisLine={{ stroke: "var(--color-kumo-hairline)" }}
                    tickLine={false}
                    minTickGap={60}
                    interval="preserveStartEnd"
                  />
                  <YAxis
                    tick={{ fontSize: 11, fill: "var(--text-color-kumo-subtle)" }}
                    axisLine={{ stroke: "var(--color-kumo-hairline)" }}
                    tickLine={false}
                    tickFormatter={(value) => formatBytes(value).replace(" ", "\u00A0")}
                    width={68}
                    domain={[0, (dataMax: number) => Math.max(1024, Math.ceil((dataMax || 0) * 1.2))]}
                    allowDecimals={false}
                  />
                  <RTooltip content={<TrafficTooltipContent />} cursor={{ stroke: "var(--color-kumo-line)", strokeDasharray: "3 3" }} />
                  <Area isAnimationActive={motionEnabled} animationDuration={600} type="monotone" dataKey="bytesIn" name={translateText("入向")} stroke="var(--traffic-in)" strokeWidth={2} fill="url(#trafficInGradient)" dot={false} />
                  <Area isAnimationActive={motionEnabled} animationDuration={600} type="monotone" dataKey="bytesOut" name={translateText("出向")} stroke="var(--traffic-out)" strokeWidth={2} strokeDasharray="6 4" fill="url(#trafficOutGradient)" dot={false} />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </CardContent>
      </Card>

      <DashboardTrafficOverview tunnelData={tunnelRuleTrafficData} portData={portRuleTrafficData} loading={breakdownLoading} />
      <DashboardStatusOverview
        isAdmin={isAdmin}
        loading={isLoading}
        onlineHosts={stats?.onlineHosts ?? 0}
        totalHosts={stats?.totalHosts ?? 0}
        activeRules={stats?.activeRules ?? 0}
        totalRules={stats?.totalRules ?? 0}
      />
    </div>
  );
}

export default function Home() {
  const { user, loading } = useAuth();

  useEffect(() => {
    if (!user || typeof window === "undefined") return;
    const welcomeName = window.sessionStorage.getItem(LOGIN_WELCOME_TOAST_KEY);
    if (!welcomeName) return;
    window.sessionStorage.removeItem(LOGIN_WELCOME_TOAST_KEY);
    toast.success(translateText("欢迎回来！{0} 用户", [welcomeName]));
  }, [user?.id]);

  if (loading) return <PanelStartView />;

  if (!user) {
    return <Redirect to="/login" />;
  }

  return (
    <DashboardLayout>
      <StatValuePersistenceContext.Provider value={false}>
        <DashboardContent />
      </StatValuePersistenceContext.Provider>
    </DashboardLayout>
  );
}
