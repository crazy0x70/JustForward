import { t as translateText } from "@/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Progress } from "@/components/ui/progress";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";
import {
  PulseIcon,
  ArrowDownIcon,
  ArrowsLeftRightIcon,
  ArrowUpIcon,
  ClockIcon,
  CpuIcon,
  DownloadSimpleIcon,
  MemoryIcon,
  MonitorIcon,
  DotsThreeIcon,
  GraphIcon,
  PencilSimpleIcon,
  TerminalWindowIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { hostNetworkSpeed, stampHostNetworkMetrics } from "@shared/hostNetworkSpeed";
import { formatVersionLabel } from "@shared/versions";
import {
  formatBytes,
  formatHostPortRange,
  formatUptime,
  hostPrimaryAddressText,
  isAgentUpgradeTimedOut,
  isAgentVersionBehind,
  metricUsageIndicatorClass,
  readCachedHostMetrics,
  writeCachedHostMetrics,
} from "./hostDisplay";

function formatNetworkSpeed(value: number | null) {
  if (value === null) return "--/s";
  const formatted = formatBytes(value);
  return `${formatted.replace(" ", "\u00a0")}/s`;
}

function metricBytesOrNull(value: unknown) {
  if (value === null || value === undefined) return null;
  const bytes = Number(value);
  return Number.isFinite(bytes) ? Math.max(0, bytes) : null;
}

function formatOptionalBytes(value: number | null) {
  return value === null ? "--" : formatBytes(value);
}

function compactHostOsInfo(value: unknown) {
  return String(value || "")
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "-";
}

type HostCardProps = {
  host: any;
  onSelect?: (host: any) => void;
  onInstallCommand?: (host: any) => void;
  onEdit: (host: any) => void;
  onDelete: (id: number) => void;
  onUpgrade: (host: any) => void;
  metrics?: any[] | null;
  canUpgrade: boolean;
  isAdmin?: boolean;
  latestAgentVersion?: string;
  refreshInterval: number | false;
  compact?: boolean;
  dragHandle?: ReactNode;
  sortableClassName?: string;
};

type HostActionButtonsProps = Pick<
  HostCardProps,
  "host" | "onInstallCommand" | "onEdit" | "onDelete" | "onUpgrade" | "canUpgrade" | "isAdmin"
> & {
  className?: string;
  buttonClassName?: string;
};

export function HostActionButtons({
  host,
  onInstallCommand,
  onEdit,
  onDelete,
  onUpgrade,
  canUpgrade,
  isAdmin = true,
  className = "flex shrink-0 items-center justify-end gap-1",
  buttonClassName = "h-7 w-7",
}: HostActionButtonsProps) {
  const isOnline = !!host.isOnline;
  const agentUpgradeTimedOut = isAgentUpgradeTimedOut(host);
  const upgradeTitle = !isOnline
    ? translateText("主机离线，无法下发升级任务")
    : agentUpgradeTimedOut
      ? translateText("升级超时，可重新下发")
      : translateText("升级 Agent");

  if (!isAdmin) return null;

  return (
    <div
      data-theme-part="host-actions"
      className={className}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {onInstallCommand && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={buttonClassName}
          title={translateText("安装命令")}
          aria-label={translateText("安装命令")}
          onClick={(e) => {
            e.stopPropagation();
            onInstallCommand(host);
          }}
        >
          <TerminalWindowIcon className="h-3.5 w-3.5" />
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={buttonClassName}
        title={translateText("编辑主机")}
        aria-label={translateText("编辑主机")}
        onClick={(e) => {
          e.stopPropagation();
          onEdit(host);
        }}
      >
        <PencilSimpleIcon className="h-3.5 w-3.5" />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={buttonClassName}
            title={translateText("更多操作")}
            aria-label={translateText("更多操作")}
            onClick={(e) => e.stopPropagation()}
          >
            <DotsThreeIcon className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-40 min-w-40" onClick={(e) => e.stopPropagation()}>
          <DropdownMenuItem
            disabled={!canUpgrade || !isOnline}
            title={upgradeTitle}
            onSelect={() => onUpgrade(host)}
          >
            <DownloadSimpleIcon />
            <span>{translateText("升级 Agent")}</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => onDelete(host.id)}
          >
            <TrashIcon />
            <span>{translateText("删除主机")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export default function HostCard({
  host,
  onSelect,
  onInstallCommand,
  onEdit,
  onDelete,
  onUpgrade,
  metrics: externalMetrics,
  canUpgrade,
  isAdmin = true,
  latestAgentVersion,
  refreshInterval,
  compact = false,
  dragHandle,
  sortableClassName,
}: HostCardProps) {
  const hasExternalMetrics = externalMetrics !== undefined;
  const { data: queriedMetricResponse, dataUpdatedAt: metricReceivedAt } = trpc.hosts.metrics.useQuery(
    { hostId: host.id, limit: 2, live: !!refreshInterval },
    { enabled: !hasExternalMetrics, refetchInterval: hasExternalMetrics ? false : adaptivePollingInterval(refreshInterval ?? false) }
  );
  const queriedMetrics = useMemo(
    () => queriedMetricResponse ? stampHostNetworkMetrics(queriedMetricResponse, metricReceivedAt) : undefined,
    [queriedMetricResponse, metricReceivedAt],
  );
  const metrics = hasExternalMetrics ? externalMetrics : queriedMetrics;
  const cachedMetrics = useMemo(() => readCachedHostMetrics(host.id), [host.id]);
  const displayMetrics = metrics === undefined || metrics === null || metrics.length === 0 ? cachedMetrics : metrics;
  const latestMetric = displayMetrics?.[0];
  const previousMetric = displayMetrics?.[1];

  const memoryUsed = latestMetric?.memoryUsed == null ? null : Number(latestMetric.memoryUsed);
  const memoryTotal = host.memoryTotal == null ? null : Number(host.memoryTotal);
  const cpuUsage = Number(latestMetric?.cpuUsage ?? 0);
  const memoryUsage = Number(latestMetric?.memoryUsage ?? 0);

  const networkSpeed = hostNetworkSpeed(latestMetric, previousMetric, { isOnline: !!host.isOnline });
  const systemNetworkIn = metricBytesOrNull(latestMetric?.networkIn);
  const systemNetworkOut = metricBytesOrNull(latestMetric?.networkOut);
  const currentTrafficInLabel = formatNetworkSpeed(networkSpeed.in);
  const currentTrafficOutLabel = formatNetworkSpeed(networkSpeed.out);
  const systemTrafficInLabel = formatOptionalBytes(systemNetworkIn);
  const systemTrafficOutLabel = formatOptionalBytes(systemNetworkOut);

  const hostName = String(host.name || "-").trim() || "-";
  const osInfoText = compactHostOsInfo(host.osInfo);
  const portRangeText = formatHostPortRange(host);
  const agentNeedsUpdate = isAgentVersionBehind(host.agentVersion, latestAgentVersion);
  const agentUpgradeTimedOut = isAgentUpgradeTimedOut(host);
  const isOnline = !!host.isOnline;

  const trafficPanelClass = isOnline
    ? "border-kumo-hairline bg-kumo-recessed"
    : "border-kumo-hairline bg-kumo-recessed/70";

  useEffect(() => {
    if (!metrics?.length) return;
    writeCachedHostMetrics(host.id, metrics);
  }, [host.id, metrics]);

  const renderTrafficRow = (direction: "in" | "out", value: string) => {
    const isInbound = direction === "in";
    const Icon = isInbound ? ArrowDownIcon : ArrowUpIcon;
    const label = isInbound ? translateText("入向") : translateText("出向");
    return (
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-1.5 gap-y-0.5 text-xs">
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
          <Icon
            aria-hidden="true"
            className={cn("h-3 w-3 shrink-0", isInbound ? "text-chart-1" : "text-chart-2")}
            weight="bold"
          />
          <span>{label}</span>
        </span>
        <span className="ml-auto min-w-0 max-w-full truncate text-right font-medium tabular-nums" title={value}>{value}</span>
      </div>
    );
  };

  const renderTrafficSplitBox = () => (
    <div className={`pearl-readout rounded-lg border p-2.5 ${trafficPanelClass}`}>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] divide-x divide-kumo-hairline">
        <div className="min-w-0 pr-2.5">
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <PulseIcon className="h-3 w-3 shrink-0" />
            <span className="min-w-0 truncate">{translateText("实时速率")}</span>
          </div>
          <div className={compact ? "mt-1.5 space-y-1" : "mt-2 space-y-1.5"}>
            {renderTrafficRow("in", currentTrafficInLabel)}
            {renderTrafficRow("out", currentTrafficOutLabel)}
          </div>
        </div>
        <div className="min-w-0 pl-2.5">
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <ArrowsLeftRightIcon className="h-3 w-3 shrink-0" />
            <span className="min-w-0 truncate">{translateText("累计流量")}</span>
          </div>
          <div className={compact ? "mt-1.5 space-y-1" : "mt-2 space-y-1.5"}>
            {renderTrafficRow("in", systemTrafficInLabel)}
            {renderTrafficRow("out", systemTrafficOutLabel)}
          </div>
        </div>
      </div>
    </div>
  );

  const handleCardClick = () => {
    onSelect?.(host);
  };

  return (
    <Card
      interactive={!!onSelect || isOnline}
      role={onSelect ? "button" : undefined}
      tabIndex={onSelect ? 0 : undefined}
      onClick={onSelect ? handleCardClick : undefined}
      onKeyDown={onSelect ? (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleCardClick();
        }
      } : undefined}
      data-theme-host-card="true"
      data-theme-host-status={isOnline ? "online" : "offline"}
      data-theme-card-mode={compact ? "compact" : "standard"}
      className={cn(
        "host-card-shell transition-[border-color,background-color,box-shadow,opacity] duration-200",
        compact ? "min-h-[210px]" : "min-h-[296px]",
        onSelect && "cursor-pointer",
        dragHandle && "group/sortable",
        sortableClassName,
        isOnline
          ? "border-kumo-hairline bg-kumo-base hover:border-kumo-line"
          : "border-kumo-hairline bg-kumo-recessed/45 opacity-90 shadow-none hover:border-kumo-line",
      )}
    >
      <CardHeader className={compact ? "px-3.5 pb-2.5 pt-3.5" : "pb-3"}>
        <div className="flex min-w-0 items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <span className={cn("pearl-icon-badge mt-0.5 h-8 w-8 shrink-0", isOnline ? "text-primary" : "text-muted-foreground opacity-60")}>
              <MonitorIcon className="h-4 w-4" />
            </span>
            {dragHandle && (
              <span className="mt-0.5" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                {dragHandle}
              </span>
            )}
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className={cn(
                    "h-2 w-2 shrink-0 rounded-full",
                    isOnline ? "bg-emerald-500" : "bg-destructive/80",
                  )}
                  title={isOnline ? translateText("在线") : translateText("离线")}
                />
                <span className="min-w-0 truncate text-sm font-semibold leading-5 text-kumo-strong" title={hostName}>
                  {hostName}
                </span>
              </div>
              <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-kumo-subtle">
                <span className="shrink-0 rounded-md border border-kumo-hairline bg-kumo-recessed px-1.5 py-0.5 font-mono text-[11px] font-normal leading-none text-kumo-subtle">
                  {formatVersionLabel(host.agentVersion) || translateText("未上报")}
                </span>
                {agentNeedsUpdate && (
                  <Badge variant="outline" className="shrink-0 border-kumo-line bg-kumo-recessed px-1.5 py-0 text-[11px] text-kumo-default">
                    {translateText("新版")}
                  </Badge>
                )}
                {!compact && osInfoText && osInfoText !== "-" && (
                  <span className="min-w-0 truncate" title={host.osInfo || ""}>
                    {osInfoText}
                  </span>
                )}
              </div>
              {host.agentUpgradeRequested && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  <Badge variant="outline" className={`shrink-0 px-1.5 py-0 text-[11px] ${agentUpgradeTimedOut ? "border-destructive/30 text-destructive" : "border-primary/25 text-primary"}`}>
                    {agentUpgradeTimedOut ? translateText("升级失败") : translateText("升级中")}
                  </Badge>
                </div>
              )}
            </div>
          </div>
          <HostActionButtons
            host={host}
            onInstallCommand={onInstallCommand}
            onEdit={onEdit}
            onDelete={onDelete}
            onUpgrade={onUpgrade}
            canUpgrade={canUpgrade}
            isAdmin={isAdmin}
          />
        </div>
      </CardHeader>

      <CardContent
        data-theme-part="host-card"
        className={cn(
          "host-card-mode-content",
          compact ? "host-card-mode-content-compact space-y-2.5 px-3.5 pb-3.5" : "host-card-mode-content-standard space-y-3",
          !isOnline && "text-muted-foreground",
        )}
      >
        <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-kumo-hairline bg-kumo-recessed px-3 py-2 text-xs">
          <p className="min-w-0 truncate font-mono text-xs leading-5" title={hostPrimaryAddressText(host)}>
            <span className="mr-1.5 font-sans text-kumo-subtle">{translateText("入口")}</span>
            <span className="text-kumo-default">{hostPrimaryAddressText(host)}</span>
          </p>
          <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-kumo-subtle" title={translateText("端口范围")}>
            <GraphIcon className="h-3 w-3 shrink-0" />
            {portRangeText}
          </span>
        </div>

        {latestMetric ? (
          compact ? (
            <div className="space-y-2.5">
              <div className={`rounded-lg border px-3 py-2 ${trafficPanelClass} space-y-1.5 text-xs`}>
                <div className="grid min-w-0 grid-cols-[18px_minmax(0,1fr)_42px] items-center gap-2">
                  <CpuIcon className="h-3.5 w-3.5 shrink-0 text-kumo-subtle" />
                  <Progress value={cpuUsage} className="h-2" indicatorClassName={metricUsageIndicatorClass(isOnline)} />
                  <span className="shrink-0 text-right font-semibold leading-none tabular-nums">{cpuUsage}%</span>
                </div>
                <div className="grid min-w-0 grid-cols-[18px_minmax(0,1fr)_42px] items-center gap-2">
                  <MemoryIcon className="h-3.5 w-3.5 shrink-0 text-kumo-subtle" />
                  <Progress value={memoryUsage} className="h-2" indicatorClassName={metricUsageIndicatorClass(isOnline)} />
                  <span className="shrink-0 text-right font-semibold leading-none tabular-nums">{memoryUsage}%</span>
                </div>
              </div>
              {renderTrafficSplitBox()}
              <div className="flex items-center justify-between text-xs text-kumo-subtle">
                <span className="inline-flex items-center gap-1.5">
                  <ClockIcon className="h-3 w-3" />
                  {translateText("运行")}
                </span>
                <span className="font-medium text-kumo-default tabular-nums">{formatUptime(latestMetric.uptime)}</span>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1.5 text-kumo-subtle">
                    <CpuIcon className="h-3.5 w-3.5" /> CPU
                  </span>
                  <span className="font-medium text-kumo-default tabular-nums">{cpuUsage}%</span>
                </div>
                <Progress value={cpuUsage} className="h-2" indicatorClassName={metricUsageIndicatorClass(isOnline)} />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1.5 text-kumo-subtle">
                    <MemoryIcon className="h-3.5 w-3.5" /> {translateText("内存")}
                  </span>
                  <span className="max-w-[70%] truncate text-right font-medium text-kumo-default tabular-nums">
                    {memoryUsed !== null && memoryTotal
                      ? `${formatBytes(memoryUsed)} / ${formatBytes(memoryTotal)} (${memoryUsage}%)`
                      : `${memoryUsage}%`}
                  </span>
                </div>
                <Progress value={memoryUsage} className="h-2" indicatorClassName={metricUsageIndicatorClass(isOnline)} />
              </div>

              {renderTrafficSplitBox()}

              <div className="flex items-center justify-between pt-0.5 text-xs text-kumo-subtle">
                <span className="inline-flex items-center gap-1.5">
                  <ClockIcon className="h-3.5 w-3.5" />
                  {translateText("开机时间")}
                </span>
                <span className="font-medium text-kumo-default tabular-nums">{formatUptime(latestMetric.uptime)}</span>
              </div>
            </div>
          )
        ) : (
          <div className={cn("rounded-lg border border-dashed border-kumo-hairline bg-kumo-recessed/50 text-center text-kumo-subtle", compact ? "py-3" : "py-5")}>
            <p className="text-xs">{translateText("暂无监控数据，点击查看 Agent 安装命令")}</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
