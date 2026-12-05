import { getFormatLocale, t as translateText } from "@/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { FORWARD_TYPES, FORWARD_TYPE_LABELS, type ForwardType } from "@shared/forwardTypes";
import { hostNetworkSpeed } from "@shared/hostNetworkSpeed";
import { formatVersionLabel } from "@shared/versions";
import {
  PulseIcon,
  ArrowDownIcon,
  ArrowsLeftRightIcon,
  ArrowUpIcon,
  ClockIcon,
  CpuIcon,
  DownloadSimpleIcon,
  MemoryIcon,
  PencilSimpleIcon,
  HardDrivesIcon,
  ShieldCheckIcon,
  TerminalWindowIcon,
} from "@phosphor-icons/react";
import {
  formatBytes,
  formatHostPortRange,
  formatUptime,
  isAgentUpgradeTimedOut,
  isAgentVersionBehind,
  metricUsageIndicatorClass,
} from "./hostDisplay";
import { InstallCommandBlocks } from "./HostInstallCommandDialog";

type HostAgentInfoDialogProps = {
  host: any | null;
  metrics?: any[] | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isAdmin: boolean;
  canUpgrade: boolean;
  latestAgentVersion?: string;
  onUpgrade?: (host: any) => void;
  onEdit?: (host: any) => void;
};

function formatDateTime(value: unknown): string {
  if (!value) return "-";
  const date = value instanceof Date ? value : new Date(value as string | number);
  if (Number.isNaN(date.getTime())) return "-";
  try {
    return new Intl.DateTimeFormat(getFormatLocale(), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function formatNetworkSpeed(value: number | null) {
  if (value === null) return "--/s";
  return `${formatBytes(value).replace(" ", "\u00a0")}/s`;
}

function metricBytesOrNull(value: unknown) {
  if (value === null || value === undefined) return null;
  const bytes = Number(value);
  return Number.isFinite(bytes) ? Math.max(0, bytes) : null;
}

export function HostAgentTrafficCards({
  speedIn,
  speedOut,
  totalIn,
  totalOut,
}: {
  speedIn: string;
  speedOut: string;
  totalIn: string;
  totalOut: string;
}) {
  return (
    <>
      <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
        <div className="mb-2 flex items-center gap-1.5 text-xs text-kumo-subtle">
          <PulseIcon className="h-3.5 w-3.5 shrink-0" />
          <span>{translateText("实时上下行速率")}</span>
        </div>
        <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 rounded bg-kumo-base px-2 py-1.5 ring-1 ring-kumo-hairline">
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-kumo-subtle">
              <ArrowDownIcon className="h-3 w-3 shrink-0 text-chart-1" weight="bold" aria-hidden="true" />
              <span>{translateText("入向")}</span>
            </span>
            <span className="ml-auto min-w-0 max-w-full truncate text-right font-mono font-medium tabular-nums" title={speedIn}>{speedIn}</span>
          </div>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 rounded bg-kumo-base px-2 py-1.5 ring-1 ring-kumo-hairline">
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-kumo-subtle">
              <ArrowUpIcon className="h-3 w-3 shrink-0 text-chart-2" weight="bold" aria-hidden="true" />
              <span>{translateText("出向")}</span>
            </span>
            <span className="ml-auto min-w-0 max-w-full truncate text-right font-mono font-medium tabular-nums" title={speedOut}>{speedOut}</span>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
        <div className="mb-2 flex items-center gap-1.5 text-xs text-kumo-subtle">
          <ArrowsLeftRightIcon className="h-3.5 w-3.5 shrink-0" />
          <span>{translateText("累计上下行流量")}</span>
        </div>
        <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 rounded bg-kumo-base px-2 py-1.5 ring-1 ring-kumo-hairline">
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-kumo-subtle">
              <ArrowDownIcon className="h-3 w-3 shrink-0 text-chart-1" weight="bold" aria-hidden="true" />
              <span>{translateText("入向")}</span>
            </span>
            <span className="ml-auto min-w-0 max-w-full truncate text-right font-mono font-medium tabular-nums" title={totalIn}>{totalIn}</span>
          </div>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5 rounded bg-kumo-base px-2 py-1.5 ring-1 ring-kumo-hairline">
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-kumo-subtle">
              <ArrowUpIcon className="h-3 w-3 shrink-0 text-chart-2" weight="bold" aria-hidden="true" />
              <span>{translateText("出向")}</span>
            </span>
            <span className="ml-auto min-w-0 max-w-full truncate text-right font-mono font-medium tabular-nums" title={totalOut}>{totalOut}</span>
          </div>
        </div>
      </div>
    </>
  );
}

export default function HostAgentInfoDialog({
  host,
  metrics,
  open,
  onOpenChange,
  isAdmin,
  canUpgrade,
  latestAgentVersion,
  onUpgrade,
  onEdit,
}: HostAgentInfoDialogProps) {
  if (!host) return null;

  const isOnline = !!host.isOnline;
  const latestMetric = metrics?.[0] ?? null;
  const previousMetric = metrics?.[1] ?? null;
  const cpuUsage = Number(latestMetric?.cpuUsage ?? 0);
  const memoryUsage = Number(latestMetric?.memoryUsage ?? 0);
  const memoryUsed = latestMetric?.memoryUsed == null ? null : Number(latestMetric.memoryUsed);
  const memoryTotal = host.memoryTotal == null ? null : Number(host.memoryTotal);
  const networkSpeed = hostNetworkSpeed(latestMetric, previousMetric, { isOnline });
  const totalNetworkIn = metricBytesOrNull(latestMetric?.networkIn);
  const totalNetworkOut = metricBytesOrNull(latestMetric?.networkOut);
  const agentNeedsUpdate = isAgentVersionBehind(host.agentVersion, latestAgentVersion);
  const agentUpgradeTimedOut = isAgentUpgradeTimedOut(host);
  const forwardTools = (host.forwardTools || {}) as Partial<Record<ForwardType, boolean>>;

  const blockedProtocols = [
    host.blockHttp ? "HTTP" : null,
    host.blockSocks ? "SOCKS" : null,
    host.blockTls ? "TLS" : null,
  ].filter(Boolean) as string[];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <DialogTitle className="flex items-center gap-2 text-lg">
              <HardDrivesIcon className="h-4 w-4 text-primary" />
              <span>{translateText("Agent 节点信息")}</span>
              <span className="text-muted-foreground">·</span>
              <span className="break-all">{host.name}</span>
            </DialogTitle>
            <div className="flex items-center gap-1.5">
              <Badge
                variant="outline"
                className={isOnline
                  ? "border-kumo-line bg-kumo-recessed text-kumo-default"
                  : "border-destructive/35 bg-kumo-recessed text-destructive"}
              >
                <span className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${isOnline ? "bg-emerald-500" : "bg-destructive"}`} />
                {isOnline ? translateText("在线") : translateText("离线")}
              </Badge>
              <Badge variant="outline" className="font-mono text-xs">
                {formatVersionLabel(host.agentVersion) || translateText("未上报")}
              </Badge>
              {agentNeedsUpdate && (
                <Badge variant="outline" className="border-kumo-line bg-kumo-recessed text-kumo-default">
                  {translateText("有新版本")}
                </Badge>
              )}
              {host.agentUpgradeRequested && (
                <Badge variant="outline" className={agentUpgradeTimedOut ? "border-destructive/35 bg-kumo-recessed text-destructive" : "border-kumo-line bg-kumo-recessed text-kumo-default"}>
                  {agentUpgradeTimedOut ? translateText("升级失败") : translateText("升级中")}
                </Badge>
              )}
            </div>
          </div>
          <DialogDescription className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            <span className="inline-flex items-center gap-1">
              <ClockIcon className="h-3.5 w-3.5" />
              {translateText("最近心跳")}: {formatDateTime(host.lastHeartbeat)}
            </span>
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Metrics Row: CPU, Memory, Speed, Cumulative Traffic */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-2 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 text-kumo-subtle">
                  <CpuIcon className="h-3.5 w-3.5" />
                  CPU
                </span>
                <span className="font-semibold tabular-nums">{latestMetric ? `${cpuUsage}%` : "-"}</span>
              </div>
              <Progress value={latestMetric ? cpuUsage : 0} className="h-2" indicatorClassName={metricUsageIndicatorClass(isOnline)} />
              <p className="truncate text-[11px] text-kumo-subtle" title={host.cpuInfo || ""}>
                {host.cpuInfo || translateText("未上报 CPU 型号")}
              </p>
            </div>

            <div className="space-y-2 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 text-kumo-subtle">
                  <MemoryIcon className="h-3.5 w-3.5" />
                  {translateText("内存")}
                </span>
                <span className="font-semibold tabular-nums">
                  {latestMetric
                    ? memoryUsed !== null && memoryTotal
                      ? `${formatBytes(memoryUsed)} / ${formatBytes(memoryTotal)} (${memoryUsage}%)`
                      : `${memoryUsage}%`
                    : "-"}
                </span>
              </div>
              <Progress value={latestMetric ? memoryUsage : 0} className="h-2" indicatorClassName={metricUsageIndicatorClass(isOnline)} />
              <div className="flex items-center justify-between text-[11px] text-kumo-subtle">
                <span>{translateText("开机时间")}</span>
                <span className="font-medium text-kumo-default tabular-nums">{formatUptime(latestMetric?.uptime)}</span>
              </div>
            </div>

            <HostAgentTrafficCards
              speedIn={formatNetworkSpeed(networkSpeed.in)}
              speedOut={formatNetworkSpeed(networkSpeed.out)}
              totalIn={totalNetworkIn === null ? "--" : formatBytes(totalNetworkIn)}
              totalOut={totalNetworkOut === null ? "--" : formatBytes(totalNetworkOut)}
            />
          </div>

          {/* Node Network & System Specs */}
          <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
            <h4 className="mb-2.5 text-xs font-semibold text-kumo-subtle">
              {translateText("节点网络与基础信息")}
            </h4>
            <dl className="grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
              <div className="flex items-center justify-between gap-2 border-b border-kumo-hairline pb-1.5">
                <dt className="shrink-0 text-kumo-subtle">{translateText("系统 / 架构")}</dt>
                <dd className="min-w-0 truncate text-right font-medium" title={host.osInfo || ""}>{host.osInfo || "-"}</dd>
              </div>
              <div className="flex items-center justify-between gap-2 border-b border-kumo-hairline pb-1.5">
                <dt className="shrink-0 text-kumo-subtle">{translateText("入口 IP / 域名")}</dt>
                <dd className="min-w-0 truncate text-right font-mono">{host.entryIp || host.ipv4 || host.ip || "-"}</dd>
              </div>
              <div className="flex items-center justify-between gap-2 border-b border-kumo-hairline pb-1.5">
                <dt className="shrink-0 text-kumo-subtle">{translateText("检测 IPv4")}</dt>
                <dd className="min-w-0 truncate text-right font-mono">{host.ipv4 || (host.ip && host.ip !== "unknown" && !String(host.ip).includes(":") ? host.ip : "-")}</dd>
              </div>
              <div className="flex items-center justify-between gap-2 border-b border-kumo-hairline pb-1.5">
                <dt className="shrink-0 text-kumo-subtle">{translateText("检测 IPv6")}</dt>
                <dd className="min-w-0 truncate text-right font-mono">{host.ipv6 || "-"}</dd>
              </div>
              <div className="flex items-center justify-between gap-2 border-b border-kumo-hairline pb-1.5">
                <dt className="shrink-0 text-kumo-subtle">{translateText("内网 / 隧道地址")}</dt>
                <dd className="min-w-0 truncate text-right font-mono">{host.tunnelEntryIp || "-"}</dd>
              </div>
              <div className="flex items-center justify-between gap-2 border-b border-kumo-hairline pb-1.5">
                <dt className="shrink-0 text-kumo-subtle">{translateText("端口范围")}</dt>
                <dd className="min-w-0 truncate text-right font-mono">{formatHostPortRange(host)}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="shrink-0 text-kumo-subtle">{translateText("网卡名称")}</dt>
                <dd className="min-w-0 truncate text-right font-mono">{host.networkInterface || translateText("自动检测")}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="shrink-0 text-kumo-subtle">{translateText("协议屏蔽")}</dt>
                <dd className="min-w-0 truncate text-right">
                  {blockedProtocols.length > 0 ? blockedProtocols.join(" / ") : translateText("未启用")}
                </dd>
              </div>
            </dl>
          </div>

          {/* Detected Forwarding Tools */}
          <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
            <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-kumo-subtle">
              <ShieldCheckIcon className="h-3.5 w-3.5" />
              <span>{translateText("已检测转发工具")}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {FORWARD_TYPES.map((tool) => {
                const status = forwardTools[tool];
                const badgeClass = status === true
                  ? "border-emerald-500/35 bg-kumo-success-tint text-kumo-success"
                  : status === false
                    ? "border-kumo-hairline bg-kumo-tint text-kumo-subtle line-through"
                    : "border-kumo-hairline bg-kumo-base text-kumo-subtle";
                const statusLabel = status === true
                  ? translateText("可用")
                  : status === false
                    ? translateText("未安装")
                    : translateText("待检测");
                return (
                  <Badge key={tool} variant="outline" className={`gap-1.5 font-mono text-xs ${badgeClass}`}>
                    <span>{FORWARD_TYPE_LABELS[tool]}</span>
                    <span className="font-sans text-[10px] opacity-80">{statusLabel}</span>
                  </Badge>
                );
              })}
            </div>
          </div>

          {/* Agent Install & Uninstall Commands (Admin Only) */}
          {isAdmin && (
            <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
              <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-kumo-subtle">
                <TerminalWindowIcon className="h-3.5 w-3.5" />
                <span>{translateText("Agent 安装与卸载命令")}</span>
              </div>
              <InstallCommandBlocks hostId={host.id} enabled={open && isAdmin} onNavigateSettings={() => onOpenChange(false)} />
            </div>
          )}
        </div>

        <DialogFooter className="flex-wrap gap-2">
          {isAdmin && onEdit && (
            <Button type="button" variant="outline" onClick={() => { onOpenChange(false); onEdit(host); }}>
              <PencilSimpleIcon className="h-3.5 w-3.5" />
              {translateText("编辑主机")}
            </Button>
          )}
          {isAdmin && onUpgrade && (
            <Button
              type="button"
              variant="outline"
              disabled={!canUpgrade || !isOnline}
              onClick={() => onUpgrade(host)}
            >
              <DownloadSimpleIcon className="h-3.5 w-3.5" />
              {translateText("升级 Agent")}
            </Button>
          )}
          <Button type="button" onClick={() => onOpenChange(false)}>
            {translateText("关闭")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
