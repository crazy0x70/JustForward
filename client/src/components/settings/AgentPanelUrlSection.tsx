import { useEffect, useRef } from "react";
import { t as translateText } from "@/i18n";
import { trpc } from "@/lib/trpc";
import { toast } from "@/lib/localizedToast";
import { isAuthenticationFailure } from "@/lib/queryPolicy";
import { assessPanelBackendUrl } from "@/lib/panelBackendUrlWarning";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge, type BadgeVariant } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ArrowsClockwiseIcon, CheckCircleIcon, SpinnerGapIcon, WarningIcon } from "@phosphor-icons/react";

type HostRolloutStatus = "testing" | "applied" | "failed" | "timeout" | "offline";

export interface AgentPanelUrlSectionProps {
  panelUrlInput: string;
  configuredPanelUrl: string;
  onPanelUrlInputChange: (value: string) => void;
  onSave: () => void;
  saving: boolean;
  startedRolloutId?: string | null;
}

const HOST_BADGES: Record<HostRolloutStatus, { label: string; variant: BadgeVariant; spinning?: boolean }> = {
  applied: { label: "已连通并更新", variant: "success" },
  testing: { label: "测试中", variant: "info", spinning: true },
  failed: { label: "无法连通", variant: "error" },
  timeout: { label: "测试超时", variant: "error" },
  offline: { label: "离线待同步", variant: "outline" },
};

export default function AgentPanelUrlSection({
  panelUrlInput, configuredPanelUrl, onPanelUrlInputChange, onSave, saving, startedRolloutId = null,
}: AgentPanelUrlSectionProps) {
  const utils = trpc.useUtils();
  const prevConfiguredRef = useRef(configuredPanelUrl);
  const trackRef = useRef({ lastStarted: null as string | null, sawRunning: null as string | null, pendingToast: null as string | null, toastedKey: null as string | null });

  const { data: rolloutStatus } = trpc.system.panelUrlRolloutStatus.useQuery(undefined, {
    refetchInterval: (q) => (isAuthenticationFailure(q.state.error) ? false : q.state.data?.status === "running" ? 1500 : false),
    refetchOnWindowFocus: true,
    retry: false,
  });

  const triggerRolloutMutation = trpc.system.triggerPanelUrlRollout.useMutation({
    onSuccess: (nextStatus) => {
      trackRef.current.pendingToast = nextStatus.rolloutId;
      trackRef.current.toastedKey = null;
      utils.system.panelUrlRolloutStatus.setData(undefined, nextStatus);
      void utils.system.panelUrlRolloutStatus.invalidate();
      toast.info(translateText("已重新下发 Agent 连接地址并开始通信测试"));
    },
    onError: (err) => toast.error(err.message || translateText("下发失败")),
  });

  useEffect(() => {
    if (prevConfiguredRef.current !== configuredPanelUrl) {
      prevConfiguredRef.current = configuredPanelUrl;
      void utils.system.panelUrlRolloutStatus.invalidate();
    }
  }, [configuredPanelUrl, utils]);

  useEffect(() => {
    const t = trackRef.current;
    if (startedRolloutId && startedRolloutId !== t.lastStarted) {
      t.lastStarted = startedRolloutId;
      t.pendingToast = startedRolloutId;
      t.toastedKey = null;
    }
    const rolloutId = rolloutStatus?.rolloutId;
    const status = rolloutStatus?.status;
    if (!rolloutId || !status || status === "idle") return;
    if (status === "running") { t.sawRunning = rolloutId; return; }

    const toastKey = `${rolloutId}:${status}`;
    if ((t.sawRunning !== rolloutId && t.pendingToast !== rolloutId) || t.toastedKey === toastKey) return;
    t.toastedKey = toastKey;
    if (t.pendingToast === rolloutId) t.pendingToast = null;
    if (t.sawRunning === rolloutId) t.sawRunning = null;

    const failed = (rolloutStatus.counts?.failed ?? 0) + (rolloutStatus.counts?.timeout ?? 0);
    const applied = rolloutStatus.counts?.applied ?? 0;
    const offline = rolloutStatus.counts?.offline ?? 0;
    const online = rolloutStatus.counts?.online ?? 0;
    if (failed > 0) toast.error(translateText("有 {0} 台主机的 Agent 无法连通新的连接地址，请及时检查", [failed]));
    else if (applied > 0) toast.success(translateText("所有在线主机的 Agent 已更新连接地址并通过通信测试（{0} 台）", [applied]));
    else if (offline > 0 && online === 0) toast.info(translateText("当前无在线主机，{0} 台离线主机恢复上线后将自动同步新地址", [offline]));
  }, [rolloutStatus, startedRolloutId]);

  const isRolloutRunning = rolloutStatus?.status === "running";
  const failedCount = (rolloutStatus?.counts?.failed ?? 0) + (rolloutStatus?.counts?.timeout ?? 0);
  const appliedCount = rolloutStatus?.counts?.applied ?? 0;
  const onlineCount = rolloutStatus?.counts?.online ?? 0;
  const offlineCount = rolloutStatus?.counts?.offline ?? 0;
  const showRolloutPanel = Boolean(rolloutStatus && rolloutStatus.status !== "idle" && rolloutStatus.rolloutId);
  const testing = isRolloutRunning || triggerRolloutMutation.isPending;
  const loopbackAssessment = assessPanelBackendUrl(panelUrlInput.trim() || (typeof window !== "undefined" ? window.location.origin : ""));

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Label htmlFor="settings-panel-public-url">{translateText("Agent 连接地址")}</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            id="settings-panel-public-url"
            placeholder={translateText("例如：https://agent.example.com 或 http://1.2.3.4:54322")}
            value={panelUrlInput}
            onChange={(e) => onPanelUrlInputChange(e.target.value)}
            className="flex-1"
          />
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button onClick={onSave} disabled={saving}>{translateText("保存")}</Button>
            {configuredPanelUrl.trim().length > 0 && (
              <Button type="button" variant="outline" onClick={() => triggerRolloutMutation.mutate()} disabled={saving || testing} className="gap-1.5">
                {testing ? <SpinnerGapIcon className="justforward-icon-spin h-4 w-4" /> : <ArrowsClockwiseIcon className="h-4 w-4" />}
                {testing ? translateText("测试中...") : translateText("重新下发并测试")}
              </Button>
            )}
          </div>
        </div>
        {loopbackAssessment.level === "loopback" && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-kumo-line bg-kumo-recessed p-2.5 text-xs text-kumo-default">
            <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <p className="font-medium">{translateText("当前检测到回环地址，远程 Linux 节点无法通过 localhost/127.0.0.1 连接面板，请填写公网 IP 或域名。")}</p>
          </div>
        )}
      </div>

      {showRolloutPanel && rolloutStatus && (
        <div className="space-y-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
          {failedCount > 0 && (
            <Alert variant="destructive">
              <WarningIcon className="h-4 w-4" />
              <AlertTitle>{translateText("Agent 连接地址通信测试告警")}</AlertTitle>
              <AlertDescription>
                {translateText("有 {0} 台主机的 Agent 无法连通 {1}，已自动保留原连接地址以防失联。请检查域名解析、防火墙或反向代理配置后重试。", [failedCount, rolloutStatus.targetPanelUrl])}
              </AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-kumo-strong">
                {isRolloutRunning ? <SpinnerGapIcon className="justforward-icon-spin h-3.5 w-3.5 text-primary" />
                  : failedCount > 0 ? <WarningIcon className="h-3.5 w-3.5 text-destructive" />
                    : <CheckCircleIcon className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />}
                <span>{translateText("Agent 地址下发与通信测试")}</span>
              </div>
              <p className="break-all font-mono text-[11px] text-kumo-subtle">{translateText("目标地址：{0}", [rolloutStatus.targetPanelUrl])}</p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums">
              {onlineCount > 0 && (
                <Badge variant={appliedCount === onlineCount && failedCount === 0 ? "success" : "secondary"}>
                  {translateText("已更新 {0}/{1}", [appliedCount, onlineCount])}
                </Badge>
              )}
              {failedCount > 0 && <Badge variant="error">{translateText("异常 {0}", [failedCount])}</Badge>}
              {offlineCount > 0 && <Badge variant="outline">{translateText("离线 {0}", [offlineCount])}</Badge>}
            </div>
          </div>

          {rolloutStatus.hosts.length === 0 ? (
            <p className="text-xs text-kumo-subtle">{translateText("当前没有需要同步的主机（已跳过独立配置连接地址的主机）")}</p>
          ) : (
            <div className="max-h-60 divide-y divide-kumo-hairline overflow-y-auto rounded-md border border-kumo-hairline bg-kumo-base">
              {rolloutStatus.hosts.map((host) => {
                const badge = HOST_BADGES[host.status as HostRolloutStatus] ?? HOST_BADGES.offline;
                const isFailure = host.status === "failed" || host.status === "timeout";
                return (
                  <div key={host.hostId} className="space-y-1 px-3 py-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="truncate font-medium text-kumo-strong">{host.hostName}</span>
                        {host.ip && <span className="truncate font-mono text-[11px] text-kumo-subtle">{host.ip}</span>}
                      </div>
                      <Badge variant={badge.variant} className="shrink-0 gap-1">
                        {badge.spinning && <SpinnerGapIcon className="justforward-icon-spin h-3 w-3" />}
                        {translateText(badge.label)}
                      </Badge>
                    </div>
                    {host.error && (
                      <p className={`break-words text-[11px] ${isFailure ? "text-destructive" : "text-kumo-subtle"}`}>{translateText(host.error)}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
