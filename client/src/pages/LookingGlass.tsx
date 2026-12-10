import { getFormatLocale, t as translateText, useLanguage } from "@/i18n";
import DashboardLayout from "@/components/DashboardLayout";
import HostStatusLabel from "@/components/HostStatusLabel";
import { getLatencyRating, LatencyRating } from "@/components/LatencyRating";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { HelpDetails } from "@/components/ui/help-details";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { copyTextToClipboard } from "@/lib/clipboard";
import { getHostPortPolicyView, isPortInHostPolicy } from "@/lib/portRange";
import { adaptivePollingInterval } from "@/lib/queryPolicy";
import { trpc } from "@/lib/trpc";
import NetworkDiagnostics from "@/components/NetworkDiagnostics";
import { getNetworkTestHeadlineLatencyMs, networkTestSummary } from "@shared/networkTestSummary";
import { cn } from "@/lib/utils";
import { PulseIcon, WarningIcon, CheckCircleIcon, ClockIcon, CopyIcon, GaugeIcon, SpinnerGapIcon, BroadcastIcon, PathIcon, TerminalWindowIcon, WifiHighIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState, type ElementType } from "react";
import { toast } from "@/lib/localizedToast";

type Method = "ping" | "ping6" | "traceroute" | "traceroute6" | "mtr" | "mtr6" | "tcp" | "iperf3";
type NetworkMethod = Exclude<Method, "iperf3">;
type RunState = "idle" | "queued" | "running" | "success" | "warning" | "error";
type Iperf3State = "idle" | "queued" | "starting" | "running" | "stopping" | "stopped" | "error";
type LookingGlassResult = {
  taskId: string; status?: "queued" | "running" | "success" | "error" | "timeout"; method: NetworkMethod; target: string; port?: number;
  sourceHostId?: number; sourceHostName?: string; resolvedAddress: string; resolvedAddresses: string[]; output: string;
  exitCode: number | null; timedOut: boolean; durationMs: number; startedAt: string | Date; finishedAt: string | Date; clientIp?: string; error?: string;
};
type Iperf3Status = {
  taskId?: string; state: Iperf3State; port: number; output: string; pid?: number | null; startedAt?: string; updatedAt: string;
  error?: string; hostId: number; hostName: string; hostAddress: string; commands: { upload: string; download: string };
};

const getMethods = (): Array<{ value: Method; label: string; description: string; icon: ElementType }> => [
  { value: "ping", label: "Ping IPv4", description: translateText("测试 IPv4 ICMP 连通性和往返延迟"), icon: WifiHighIcon },
  { value: "ping6", label: "Ping IPv6", description: translateText("测试 IPv6 ICMP 连通性和往返延迟"), icon: WifiHighIcon },
  { value: "traceroute", label: "Traceroute IPv4", description: translateText("查看 IPv4 公网路由路径"), icon: PathIcon },
  { value: "traceroute6", label: "Traceroute IPv6", description: translateText("查看 IPv6 公网路由路径"), icon: PathIcon },
  { value: "mtr", label: "MTR IPv4", description: translateText("连续检测 IPv4 路由质量和丢包情况"), icon: PulseIcon },
  { value: "mtr6", label: "MTR IPv6", description: translateText("连续检测 IPv6 路由质量和丢包情况"), icon: PulseIcon },
  { value: "tcp", label: "TCPing", description: translateText("测试目标 TCP 端口连接延迟"), icon: BroadcastIcon },
  { value: "iperf3", label: translateText("iperf3 服务端"), description: translateText("在选中 Agent 上启动 iperf3 服务端并展示客户端命令"), icon: GaugeIcon },
];
const examples = ["1.1.1.1", "8.8.8.8", "github.com", "cloudflare.com"];
const IPERF3_STATE_LABELS: Record<Iperf3State, string> = { idle: "等待", queued: "排队中", starting: "启动中", running: "运行中", stopping: "停止中", stopped: "已停止", error: "异常" };

const methodMeta = (method: Method) => {
  const list = getMethods();
  return list.find((i) => i.value === method) || list[0];
};
const formatDateTime = (value: string | Date | undefined) => {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString(getFormatLocale(), { hour12: false });
};
const resultOk = (r?: LookingGlassResult | null) => !!r && !r.timedOut && r.exitCode === 0;
export const formatExecutionDuration = (ms: number): string => !Number.isFinite(ms) || ms <= 0 ? "1 ms" : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.max(1, Math.round(ms))} ms`;
const formatPrimaryLatencyValue = (ms: number, method: NetworkMethod) => method === "tcp" ? (Number.isInteger(ms) ? String(ms) : ms.toFixed(1)) : ms.toFixed(2);
const iperf3StateLabel = (state?: Iperf3State) => translateText(IPERF3_STATE_LABELS[state || "idle"]);

export function buildPendingOutput(method: NetworkMethod, hostName: string, target: string, port?: string) {
  const lines = [
    `[${new Date().toLocaleTimeString(getFormatLocale(), { hour12: false })}] ${translateText("已创建网络测试任务")}`,
    translateText("测试主机: {0}", [hostName || "-"]), translateText("测试类型: {0}", [methodMeta(method).label]), translateText("目标地址: {0}", [target || "-"]),
  ];
  if (method === "tcp") lines.push(translateText("目标端口: {0}", [port || "443"]));
  lines.push(translateText("等待 Agent 拉取任务并执行..."));
  return lines.join("\n");
}

export function ResultOutput({ result, liveOutput, state }: { result: LookingGlassResult | null; liveOutput: string; state: RunState }) {
  const isRunning = state === "queued" || state === "running";
  const summary = !isRunning && result ? networkTestSummary(result.method, result.output) : null;
  const ok = resultOk(result);
  const title = result ? methodMeta(result.method).label : translateText("网络测试结果");
  const output = result?.output || liveOutput || translateText("选择主机、测试类型和目标后开始执行。");
  const statusLabel = isRunning ? translateText("执行中") : result ? (ok ? translateText("完成") : result.timedOut ? translateText("超时") : translateText("异常")) : translateText("等待");

  return (
    <Card className="flex h-[480px] min-w-0 flex-col overflow-hidden border-kumo-hairline bg-kumo-base sm:h-[520px] xl:h-[560px]">
      <CardHeader className="shrink-0 border-b border-kumo-hairline bg-kumo-recessed px-4 py-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <CardTitle className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
            {isRunning ? <SpinnerGapIcon className="justforward-icon-spin h-4 w-4 shrink-0 text-primary" /> : result ? (ok ? <CheckCircleIcon className="h-4 w-4 shrink-0 text-emerald-500" /> : <WarningIcon className="h-4 w-4 shrink-0 text-amber-500" />) : <TerminalWindowIcon className="h-4 w-4 shrink-0 text-primary" />}
            <span className="truncate">{title}</span>
            <Badge variant={ok && !isRunning ? "success" : "outline"} className="shrink-0">{statusLabel}</Badge>
            {summary?.avgMs !== undefined && ok && !isRunning && result && (
              <Badge variant="outline" className={cn("shrink-0 border-current/25 bg-current/5 font-mono tabular-nums", getLatencyRating(summary.avgMs).className)}>
                {result.method === "tcp" ? translateText("延迟 {0} ms", [formatPrimaryLatencyValue(summary.avgMs, result.method)]) : translateText("平均 {0} ms", [formatPrimaryLatencyValue(summary.avgMs, result.method)])}
              </Badge>
            )}
          </CardTitle>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {result && (
              <>
                <span className="flex items-center gap-1 tabular-nums text-muted-foreground" title={translateText("测试命令总运行耗时（非网络延迟）")}>
                  <ClockIcon className="h-3.5 w-3.5" />{translateText("耗时 {0}", [formatExecutionDuration(result.durationMs)])}
                </span>
                <span className="max-w-32 truncate">{result.sourceHostName || translateText("Agent 主机")}</span>
                <span className="max-w-40 truncate font-mono">{result.resolvedAddress}</span>
              </>
            )}
            <Button variant="outline" size="sm" className="h-8 gap-1.5" disabled={!output.trim()} onClick={async () => { if (await copyTextToClipboard(output)) toast.success(translateText("输出已复制")); else toast.error(translateText("复制失败")); }}>
              <CopyIcon className="h-3.5 w-3.5" />{translateText("复制")}
            </Button>
          </div>
        </div>
      </CardHeader>
      {summary && (summary.lossPercent !== undefined || summary.avgMs !== undefined || summary.hops.length > 0) && (
        <div className="max-h-40 shrink-0 overflow-auto border-b px-4 py-2 text-xs">
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {summary.lossPercent !== undefined && <span>{translateText("丢包率")} {summary.lossPercent}%</span>}
            {summary.avgMs !== undefined && <span>{translateText("平均延迟")} {summary.avgMs.toFixed(2)} ms</span>}
            {summary.maxMs !== undefined && <span>{translateText("最大延迟")} {summary.maxMs.toFixed(2)} ms</span>}
            {summary.jitterMs !== undefined && <span>{translateText("延迟标准差")} {summary.jitterMs.toFixed(2)} ms</span>}
          </div>
          {summary.hops.length > 0 && (
            <>
              <ol className="mt-2 flex flex-wrap gap-2">
                {summary.hops.map((h) => (
                  <li key={h.hop} className="rounded-md border border-kumo-hairline bg-kumo-recessed px-2.5 py-1">
                    <span className="font-medium">#{h.hop}</span> <span className="font-mono">{h.address}</span> · {h.timedOut ? translateText("超时") : h.avgMs !== undefined ? `${h.avgMs.toFixed(1)} ms` : "—"}{h.lossPercent !== undefined && ` · ${h.lossPercent}%`}
                  </li>
                ))}
              </ol>
              <p className="mt-1 text-muted-foreground">{translateText("中间跳超时或不回应不代表目标业务丢包，请结合末跳和 TCP 测试判断。")}</p>
            </>
          )}
        </div>
      )}
      <CardContent className="min-h-0 flex-1 p-0"><pre className="pearl-console h-full min-h-0 overflow-auto px-4 py-4 font-mono text-xs leading-6">{output}</pre></CardContent>
    </Card>
  );
}

export function Iperf3Output({ status, loading, onCopy }: { status?: Iperf3Status; loading: boolean; onCopy: (text: string) => void }) {
  const state = status?.state || "idle";
  const isBusy = state === "queued" || state === "starting" || state === "stopping", isRunning = state === "running";
  const output = status?.output || translateText("选择测试主机后点击开始测试，Agent 会启动 iperf3 服务端。");
  return (
    <Card className="flex h-[560px] min-w-0 flex-col overflow-hidden border-kumo-hairline bg-kumo-base sm:h-[600px] xl:h-[640px]">
      <CardHeader className="shrink-0 border-b border-kumo-hairline bg-kumo-recessed px-4 py-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <CardTitle className="flex min-w-0 items-center gap-2 text-sm">
            {loading || isBusy ? <SpinnerGapIcon className="justforward-icon-spin h-4 w-4 text-primary" /> : isRunning ? <CheckCircleIcon className="h-4 w-4 text-emerald-500" /> : state === "error" ? <WarningIcon className="h-4 w-4 text-amber-500" /> : <GaugeIcon className="h-4 w-4 text-primary" />}
            <span className="truncate">{translateText("iperf3 服务端")}</span>
            <Badge variant={isRunning ? "success" : "outline"}>{iperf3StateLabel(state)}</Badge>
          </CardTitle>
          <Button variant="outline" size="sm" className="h-8 gap-1.5" disabled={!output.trim()} onClick={() => onCopy(output)}><CopyIcon className="h-3.5 w-3.5" />{translateText("复制状态")}</Button>
        </div>
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden p-4">
        <div className="grid shrink-0 gap-3 md:grid-cols-3">
          {([[translateText("测试主机"), status?.hostName || "-", "truncate font-medium"], [translateText("监听地址"), status?.hostAddress || "-", "break-all font-mono"], [translateText("监听端口"), status?.port ? status.port : translateText("启动后自动分配"), "font-mono"]] as const).map(([label, val, cls]) => (
            <div key={label} className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3"><p className="text-xs text-kumo-subtle">{label}</p><p className={cn("mt-1 text-sm", cls)}>{val}</p></div>
          ))}
        </div>
        <div className="shrink-0 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
          <p className="text-sm font-medium">{translateText("客户端运行指令")}</p>
          <p className="mt-1 text-xs text-kumo-subtle">{translateText("服务端无人使用 3 分钟后会自动停止；客户端测试产生输出时会刷新空闲计时。")}</p>
          <div className="mt-3 space-y-2">
            {([[status?.commands?.upload, translateText("启动后显示上传测试命令")], [status?.commands?.download, translateText("启动后显示下载测试命令")]] as const).map(([cmd, fb], i) => (
              <div key={i} className="flex flex-col gap-2 rounded-lg border border-kumo-hairline bg-kumo-base p-3 sm:flex-row sm:items-center sm:justify-between">
                <code className="break-all font-mono text-xs">{cmd || fb}</code>
                <Button size="sm" variant="outline" className="h-8 shrink-0 gap-1.5" disabled={!cmd} onClick={() => cmd && onCopy(cmd)}><CopyIcon className="h-3.5 w-3.5" />{translateText("复制")}</Button>
              </div>
            ))}
          </div>
        </div>
        {status?.error && <p className="shrink-0 text-xs text-destructive">{status.error}</p>}
        <pre className="pearl-console min-h-0 flex-1 overflow-auto rounded-lg border border-kumo-hairline px-4 py-3 font-mono text-xs leading-6">{output}</pre>
      </CardContent>
    </Card>
  );
}

export default function LookingGlass() {
  const language = useLanguage();
  const utils = trpc.useUtils();
  const [method, setMethod] = useState<Method>("ping");
  const [target, setTarget] = useState("");
  const [port, setPort] = useState("443");
  const [iperf3Port, setIperf3Port] = useState("");
  const [hostId, setHostId] = useState("");
  const [activeTaskId, setActiveTaskId] = useState("");
  const [activeTaskHostId, setActiveTaskHostId] = useState(0);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [runTick, setRunTick] = useState(0);
  const [latestResult, setLatestResult] = useState<LookingGlassResult | null>(null);
  const [history, setHistory] = useState<LookingGlassResult[]>([]);
  const [runState, setRunState] = useState<RunState>("idle");
  const [liveOutput, setLiveOutput] = useState("");
  const completedTaskIdsRef = useRef<Set<string>>(new Set());

  const { data: hosts } = trpc.lookingGlass.hosts.useQuery(undefined, { staleTime: 60000, refetchOnWindowFocus: false });
  const availableHosts = useMemo(() => hosts || [], [hosts]);
  const selectedHost = availableHosts.find((h: any) => String(h.id) === hostId) as any;
  const selectedHostPortPolicy = useMemo(() => getHostPortPolicyView(selectedHost), [selectedHost?.portAllowlist, selectedHost?.portRangeEnd, selectedHost?.portRangeStart]);
  const clientInfo = trpc.lookingGlass.clientInfo.useQuery(undefined, { staleTime: 60_000, refetchOnWindowFocus: false });
  const iperf3Status = trpc.lookingGlass.iperf3Status.useQuery({ hostId: Number(hostId) }, {
    enabled: Number(hostId) > 0, refetchOnWindowFocus: false, retry: false,
    refetchInterval: (q) => {
      const s = (q.state.data as Iperf3Status | undefined)?.state;
      return adaptivePollingInterval(s === "queued" || s === "starting" || s === "stopping" ? 1000 : s === "running" ? 5000 : false)(q);
    },
  });
  const taskStatusHostId = activeTaskHostId || Number(hostId);
  const taskStatus = trpc.lookingGlass.status.useQuery({ hostId: taskStatusHostId, taskId: activeTaskId }, {
    enabled: taskStatusHostId > 0 && !!activeTaskId, refetchOnWindowFocus: false, retry: false,
    refetchInterval: (q) => adaptivePollingInterval((q.state.data as any)?.status === "queued" || (q.state.data as any)?.status === "running" ? 1000 : false)(q),
  });

  const selected = methodMeta(method), Icon = selected.icon;
  const currentIperf3 = iperf3Status.data as Iperf3Status | undefined;
  const iperf3State = currentIperf3?.state || "idle";
  const networkBusy = runState === "queued" || runState === "running" || !!activeTaskId;
  const iperf3Busy = iperf3State === "queued" || iperf3State === "starting" || iperf3State === "stopping";
  const iperf3Running = iperf3State === "running";
  const isIperf3Method = method === "iperf3";
  const selectedHostOffline = selectedHost?.isOnline === false;
  const canSubmit = Number(hostId) > 0 && !selectedHostOffline && (isIperf3Method || target.trim().length > 0);
  const resolvedAddresses = useMemo(() => latestResult?.resolvedAddresses || [], [latestResult?.resolvedAddresses]);
  const runningOutput = useMemo(() => {
    if ((runState !== "queued" && runState !== "running") || !runStartedAt) return liveOutput;
    return `${liveOutput}\n${translateText("运行时间: {0}s", [Math.max(0, Math.floor((Date.now() - runStartedAt) / 1000))])}`;
  }, [language, liveOutput, runStartedAt, runState, runTick]);

  const mutation = trpc.lookingGlass.start.useMutation({
    onMutate: () => { setRunState("queued"); setLatestResult(null); setActiveTaskId(""); },
    onSuccess: (res) => {
      const next = res as LookingGlassResult;
      setActiveTaskId(next.taskId);
      setLiveOutput(next.output || translateText("任务已创建，等待 Agent 拉取执行..."));
      setRunState(next.status === "running" ? "running" : "queued");
    },
    onError: (e) => {
      setRunState("error"); setRunStartedAt(null);
      setLiveOutput((v) => `${v}\n${translateText("执行失败: {0}", [e.message || translateText("测试失败")])}`);
      toast.error(e.message || translateText("测试失败"));
    },
  });
  const iperf3MutationOptions = (okMsg: string, errMsg: string) => ({
    onSuccess: (res: unknown, v: { hostId: number }) => {
      utils.lookingGlass.iperf3Status.setData({ hostId: v.hostId }, res as Iperf3Status);
      utils.lookingGlass.iperf3Status.invalidate({ hostId: v.hostId });
      toast.success(translateText(okMsg));
    },
    onError: (e: { message?: string }) => toast.error(e.message || translateText(errMsg)),
  });
  const iperf3Start = trpc.lookingGlass.iperf3Start.useMutation(iperf3MutationOptions("iperf3 服务端启动任务已下发", "iperf3 服务端启动失败"));
  const iperf3Stop = trpc.lookingGlass.iperf3Stop.useMutation(iperf3MutationOptions("iperf3 服务端停止任务已下发", "iperf3 服务端停止失败"));

  useEffect(() => {
    const status = taskStatus.data as LookingGlassResult | undefined;
    if (!status) return;
    setLiveOutput(status.output || "");
    if (status.status === "queued" || status.status === "running") { setRunState(status.status); return; }
    const completed = { ...status, clientIp: clientInfo.data?.ip || status.clientIp };
    setLatestResult(completed);
    const already = completedTaskIdsRef.current.has(status.taskId);
    if (!already) { completedTaskIdsRef.current.add(status.taskId); setHistory((items) => [completed, ...items].slice(0, 4)); }
    setRunState(resultOk(status) ? "success" : "warning"); setRunStartedAt(null);
    if (!already) {
      if (status.status === "success") toast.success(translateText("网络测试完成"));
      else if (status.status === "timeout") toast.warning(translateText("网络测试超时"));
      else toast.warning(status.error || translateText("测试返回异常状态"));
    }
    setActiveTaskId(""); setActiveTaskHostId(0);
  }, [clientInfo.data?.ip, taskStatus.data]);

  useEffect(() => {
    if (!taskStatus.error || !activeTaskId) return;
    setRunState("error"); setRunStartedAt(null);
    setLiveOutput((v) => `${v}\n${translateText("状态查询失败: {0}", [taskStatus.error.message])}`);
    toast.error(taskStatus.error.message || translateText("状态查询失败"));
    setActiveTaskId(""); setActiveTaskHostId(0);
  }, [activeTaskId, taskStatus.error]);
  useEffect(() => { if (!hostId && availableHosts.length > 0) setHostId(String((availableHosts[0] as any).id)); }, [availableHosts, hostId]);
  useEffect(() => {
    if (runState !== "queued" && runState !== "running") return;
    const timer = window.setInterval(() => setRunTick((v) => v + 1), 1000);
    return () => window.clearInterval(timer);
  }, [runState]);

  const copyText = async (text: string) => { if (await copyTextToClipboard(text)) toast.success(translateText("已复制")); else toast.error(translateText("复制失败")); };

  const runTest = () => {
    if (!Number(hostId)) { toast.error(translateText("请选择测试主机")); return; }
    if (selectedHostOffline) { toast.warning(translateText("所选主机当前离线，无法执行网络测试")); return; }
    if (networkBusy) { toast.warning(translateText("当前已有网络测试正在执行")); return; }
    if (isIperf3Method) {
      if (iperf3Busy || iperf3Start.isPending || iperf3Stop.isPending) { toast.warning(translateText("iperf3 服务端任务正在处理中")); return; }
      if (iperf3Running) { iperf3Stop.mutate({ hostId: Number(hostId) }); return; }
      const trimmed = iperf3Port.trim(), numericPort = trimmed ? Number(trimmed) : undefined;
      if (numericPort !== undefined && (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535)) { toast.error(translateText("请输入 1-65535 的监听端口，或留空自动分配")); return; }
      if (numericPort !== undefined && !isPortInHostPolicy(numericPort, selectedHostPortPolicy)) { toast.error(translateText("监听端口必须在允许范围内：{0}", [selectedHostPortPolicy.rangeText!])); return; }
      iperf3Start.mutate({ hostId: Number(hostId), ...(numericPort ? { port: numericPort } : {}) });
      return;
    }
    if (iperf3Running || iperf3Busy) { toast.warning(translateText("请先等待或停止当前 iperf3 服务端测试")); return; }
    if (!target.trim()) { toast.error(translateText("请输入目标地址")); return; }
    const numericPort = Number(port);
    if (method === "tcp" && (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535)) { toast.error(translateText("请输入 1-65535 的端口")); return; }
    const networkMethod = method as NetworkMethod;
    setRunState("queued"); setRunStartedAt(Date.now()); setLatestResult(null); setActiveTaskId(""); setActiveTaskHostId(Number(hostId));
    setLiveOutput(buildPendingOutput(networkMethod, selectedHost?.name || "", target.trim(), port));
    mutation.mutate({ method: networkMethod, target: target.trim(), hostId: Number(hostId), ...(networkMethod === "tcp" ? { port: numericPort } : {}) });
  };

  const submitDisabled = !canSubmit || mutation.isPending || iperf3Start.isPending || iperf3Stop.isPending || networkBusy || iperf3Busy || (!isIperf3Method && iperf3Running);
  const submitLabel = isIperf3Method
    ? (iperf3Running ? translateText("停止 iperf3 服务端") : iperf3Busy || iperf3Start.isPending ? translateText("iperf3 处理中...") : translateText("启动 iperf3 服务端"))
    : (mutation.isPending || networkBusy ? translateText("测试中...") : translateText("开始测试"));

  return (
    <DashboardLayout>
      <div className="space-y-5">
        <div className="pearl-page-header flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <h1 className="min-w-0 text-xl font-bold tracking-tight sm:text-2xl">{translateText("网络测试")}</h1>
        </div>

        <HelpDetails>
          <p>{translateText("从已添加的 Agent 主机发起 Ping、Traceroute、MTR、TCPing，或临时启动 iperf3 服务端进行直连测试。")}</p>
          <p>{translateText("同一时间只允许执行一个测试。普通网络测试会拒绝内网、环回、链路本地或保留地址；iperf3 服务端空闲 3 分钟后会自动停止。")}</p>
        </HelpDetails>

        <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,420px)_1fr]">
          <Card className="border-kumo-hairline bg-kumo-base">
            <CardHeader className="pb-3"><CardTitle className="flex items-center gap-2 text-base"><Icon className="h-5 w-5 text-primary" />{translateText("测试配置")}</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="looking-glass-host">{translateText("测试主机")}</Label>
                <Select value={hostId} onValueChange={setHostId}>
                  <SelectTrigger id="looking-glass-host"><SelectValue placeholder={translateText("选择 Agent 主机")} /></SelectTrigger>
                  <SelectContent>
                    {availableHosts.map((host: any) => (
                      <SelectItem key={host.id} value={String(host.id)} showIndicator={false}>
                        <HostStatusLabel host={host} label={<>{host.name}{host.isOnline === false ? translateText(" / 离线") : ""}</>} />
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {availableHosts.length === 0 && <p className="text-xs text-kumo-subtle">{translateText("暂无可用主机，请先添加并连接 Agent。")}</p>}
                {selectedHostOffline && (
                  <div role="alert" className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                    <WarningIcon className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{translateText("所选主机当前离线，无法执行网络测试，请等待 Agent 恢复上线或切换在线主机。")}</span>
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="looking-glass-method">{translateText("测试类型")}</Label>
                <Select value={method} onValueChange={(v) => setMethod(v as Method)}>
                  <SelectTrigger id="looking-glass-method"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {getMethods().map((item) => {
                      const ItemIcon = item.icon;
                      return <SelectItem key={item.value} value={item.value} showIndicator={false}><span className="flex items-center gap-2"><ItemIcon className="h-4 w-4 text-primary" />{item.label}</span></SelectItem>;
                    })}
                  </SelectContent>
                </Select>
                <p className="text-xs text-kumo-subtle">{selected.description}</p>
              </div>

              {!isIperf3Method && (
                <div className="space-y-2">
                  <Label htmlFor="looking-glass-target">{translateText("目标地址")}</Label>
                  <Input id="looking-glass-target" value={target} onChange={(e) => setTarget(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") runTest(); }} placeholder={translateText("example.com 或 1.1.1.1")} spellCheck={false} className="font-mono" />
                  <div className="flex flex-wrap gap-2">
                    {examples.map((ex) => <button key={ex} type="button" onClick={() => setTarget(ex)} className="rounded-full border border-kumo-hairline bg-kumo-recessed px-2.5 py-1 text-xs text-kumo-subtle transition-colors hover:border-primary/40 hover:bg-kumo-tint hover:text-primary">{ex}</button>)}
                  </div>
                </div>
              )}

              {method === "tcp" && (
                <div className="space-y-2">
                  <Label htmlFor="looking-glass-port">{translateText("目标端口")}</Label>
                  <Input id="looking-glass-port" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, "").slice(0, 5))} onKeyDown={(e) => { if (e.key === "Enter") runTest(); }} inputMode="numeric" placeholder="443" className="h-9 font-mono tabular-nums" />
                  <div className="flex flex-wrap gap-1.5">
                    {[{ value: "443", label: "443 HTTPS" }, { value: "80", label: "80 HTTP" }, { value: "22", label: "22 SSH" }, { value: "53", label: "53 DNS" }, { value: "8443", label: "8443" }].map((p) => (
                      <button key={p.value} type="button" onClick={() => setPort(p.value)} className={cn("rounded-md border px-2 py-1 font-mono text-xs tabular-nums transition-colors", port === p.value ? "border-primary/40 bg-primary/10 text-primary" : "border-kumo-hairline bg-kumo-recessed text-kumo-subtle hover:border-kumo-line hover:text-kumo-strong")}>{p.label}</button>
                    ))}
                  </div>
                </div>
              )}

              {isIperf3Method && (
                <div className="space-y-2">
                  <div className="flex min-h-5 items-center justify-between gap-2">
                    <Label htmlFor="looking-glass-iperf3-port">{translateText("监听端口")}</Label>
                    {selectedHostPortPolicy.rangeText && <span className="font-mono text-xs tabular-nums text-muted-foreground">{translateText("允许端口范围: {0}", [selectedHostPortPolicy.rangeText])}</span>}
                  </div>
                  <Input id="looking-glass-iperf3-port" value={iperf3Port} onChange={(e) => setIperf3Port(e.target.value.replace(/\D/g, "").slice(0, 5))} onKeyDown={(e) => { if (e.key === "Enter") runTest(); }} inputMode="numeric" placeholder={selectedHostPortPolicy.rangeText ? translateText("留空自动分配（{0}）", [selectedHostPortPolicy.rangeText]) : translateText("留空自动分配")} />
                  <p className="text-xs text-muted-foreground">
                    {selectedHostPortPolicy.rangeText ? translateText("留空时将在允许端口范围 {0} 内自动分配；也可填写该范围内的固定监听端口。", [selectedHostPortPolicy.rangeText]) : translateText("留空时 Agent 会自动选择可用端口；如需匹配防火墙放行规则，可填写固定监听端口。")}
                  </p>
                </div>
              )}

              <Button className="w-full gap-2" onClick={runTest} disabled={submitDisabled}>
                {mutation.isPending || networkBusy || iperf3Start.isPending || iperf3Stop.isPending || iperf3Busy ? <SpinnerGapIcon className="justforward-icon-spin h-4 w-4" /> : isIperf3Method ? <GaugeIcon className="h-4 w-4" /> : <TerminalWindowIcon className="h-4 w-4" />}
                {submitLabel}
              </Button>

              {!isIperf3Method && iperf3Running && <p className="text-xs text-amber-600 dark:text-amber-300">{translateText("当前 iperf3 服务端正在运行，请先切换到 iperf3 服务端并停止后再执行其他测试。")}</p>}

              <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                <p className="text-xs font-medium text-kumo-subtle">{translateText("当前访问 IP")}</p>
                <p className="mt-1 break-all font-mono text-sm">{clientInfo.data?.ip || translateText("正在获取...")}</p>
              </div>

              {latestResult && !isIperf3Method && (
                <div className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
                  <p className="text-xs font-medium text-kumo-subtle">{translateText("最近解析")}</p>
                  <p className="mt-1 font-mono text-sm">{latestResult.resolvedAddress}</p>
                  {resolvedAddresses.length > 1 && <p className="mt-1 break-all font-mono text-[11px] text-kumo-subtle">{resolvedAddresses.join(", ")}</p>}
                </div>
              )}
            </CardContent>
          </Card>

          {isIperf3Method ? (
            <Iperf3Output status={currentIperf3} loading={iperf3Status.isFetching || iperf3Start.isPending || iperf3Stop.isPending} onCopy={copyText} />
          ) : (
            <ResultOutput result={latestResult} liveOutput={runningOutput} state={runState} />
          )}
        </div>

        {history.length > 0 && (
          <Card className="border-kumo-hairline bg-kumo-base">
            <CardHeader className="pb-2"><CardTitle className="text-base">{translateText("最近测试")}</CardTitle></CardHeader>
            <CardContent className="grid gap-2 md:grid-cols-2 xl:grid-cols-4">
              {history.map((item, idx) => {
                const ItemIcon = methodMeta(item.method).icon, ok = resultOk(item);
                const itemSummary = networkTestSummary(item.method, item.output);
                const headlineLatency = getNetworkTestHeadlineLatencyMs(item.method, item.output);
                return (
                  <button
                    key={`${item.startedAt}-${idx}`} type="button" disabled={networkBusy || mutation.isPending}
                    onClick={() => { if (networkBusy || mutation.isPending) return; setLatestResult(item); setMethod(item.method); setRunState(ok ? "success" : "warning"); }}
                    className="rounded-lg border border-kumo-hairline bg-kumo-recessed p-3 text-left transition-colors hover:border-kumo-line hover:bg-kumo-tint disabled:pointer-events-none disabled:opacity-50"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-2 text-sm font-medium"><ItemIcon className="h-4 w-4 shrink-0 text-primary" /><span className="truncate">{item.target}{item.port ? `:${item.port}` : ""}</span></span>
                      {headlineLatency !== null && ok ? <LatencyRating latencyMs={Math.round(headlineLatency * 10) / 10} icon="none" className="shrink-0" />
                        : !ok ? <Badge variant="outline" className="shrink-0">{item.timedOut ? translateText("超时") : translateText("异常")}</Badge>
                        : itemSummary.hops.length > 0 ? <Badge variant="secondary" className="shrink-0 tabular-nums">{translateText("{0} 跳", [itemSummary.hops.length])}</Badge>
                        : <Badge variant="secondary" className="shrink-0">{translateText("完成")}</Badge>}
                    </div>
                    <p className="mt-2 truncate font-mono text-xs text-muted-foreground">{item.resolvedAddress}</p>
                    <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                      <span className="truncate">{item.sourceHostName || translateText("Agent 主机")}</span><span aria-hidden="true">/</span>
                      <span>{formatDateTime(item.startedAt)}</span><span aria-hidden="true">·</span>
                      <span className="tabular-nums" title={translateText("测试命令总运行耗时（非网络延迟）")}>{translateText("耗时 {0}", [formatExecutionDuration(item.durationMs)])}</span>
                    </p>
                    <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{translateText("访问 IP: ")}{item.clientIp || clientInfo.data?.ip || "-"}</p>
                  </button>
                );
              })}
            </CardContent>
          </Card>
        )}
        <NetworkDiagnostics hostId={Number(hostId)} />
      </div>
    </DashboardLayout>
  );
}
