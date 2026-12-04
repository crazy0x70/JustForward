import { t as translateText } from "@/i18n";
import type { PortEntryRuntimeSummary } from "@shared/portEntryDiagnostics";

export type OperationalStatusTone = "success" | "info" | "warning" | "danger" | "muted";

export type TunnelOperationalStatus = {
  state: "disabled" | "offline" | "unhealthy" | "degraded" | "healthy" | "online";
  label: string;
  tone: OperationalStatusTone;
  title: string;
};

export type PortForwardOperationalStatus = {
  state: "disabled" | "offline" | "error" | "listening" | "degraded" | "pending" | "idle" | "online";
  label: string;
  tone: OperationalStatusTone;
  title: string;
};

export function operationalBadgeClass(tone: OperationalStatusTone): string {
  switch (tone) {
    case "success":
    case "info":
    case "warning":
      return "border-kumo-line bg-kumo-recessed text-kumo-default";
    case "danger":
      return "border-destructive/35 bg-kumo-recessed text-destructive";
    case "muted":
    default:
      return "border-kumo-hairline bg-kumo-recessed text-muted-foreground";
  }
}

export function resolveTunnelOperationalStatus(input: {
  isEnabled: boolean;
  entryHosts: ReadonlyArray<{ isOnline?: boolean | null }>;
  exitHosts: ReadonlyArray<{ isOnline?: boolean | null }>;
  latestLatencyMs?: number | null;
  latestLatencyIsTimeout?: boolean | null;
  lastTestStatus?: string | null;
}): TunnelOperationalStatus {
  if (!input.isEnabled) {
    return {
      state: "disabled",
      label: translateText("已停用"),
      tone: "muted",
      title: translateText("隧道已停用，不会下发和转发流量"),
    };
  }

  const entryTotal = input.entryHosts.length;
  const exitTotal = input.exitHosts.length;
  const entryOnline = input.entryHosts.filter((h) => !!h?.isOnline).length;
  const exitOnline = input.exitHosts.filter((h) => !!h?.isOnline).length;

  if ((entryTotal > 0 && entryOnline === 0) && (exitTotal > 0 && exitOnline === 0)) {
    return {
      state: "offline",
      label: translateText("节点离线"),
      tone: "danger",
      title: translateText("入口与出口主机均离线"),
    };
  }
  if (entryTotal > 0 && entryOnline === 0) {
    return {
      state: "offline",
      label: translateText("入口离线"),
      tone: "danger",
      title: translateText("全部入口主机均离线"),
    };
  }
  if (exitTotal > 0 && exitOnline === 0) {
    return {
      state: "offline",
      label: translateText("出口离线"),
      tone: "danger",
      title: translateText("全部出口主机均离线"),
    };
  }

  const lastStatus = String(input.lastTestStatus || "").trim().toLowerCase();
  if (input.latestLatencyIsTimeout || lastStatus === "failed") {
    return {
      state: "unhealthy",
      label: translateText("探测超时"),
      tone: "danger",
      title: translateText("隧道已启用且节点在线，但最近一次连通探测失败或超时"),
    };
  }

  const partialEntry = entryTotal > 1 && entryOnline < entryTotal;
  const partialExit = exitTotal > 1 && exitOnline < exitTotal;
  if (partialEntry || partialExit) {
    return {
      state: "degraded",
      label: translateText("部分在线"),
      tone: "warning",
      title: translateText("部分入口或出口主机离线（入口 {0}/{1}，出口 {2}/{3}）", [entryOnline, entryTotal, exitOnline, exitTotal]),
    };
  }

  const latency = input.latestLatencyMs;
  if (typeof latency === "number" && Number.isFinite(latency) && latency >= 0) {
    return {
      state: "healthy",
      label: translateText("探测正常"),
      tone: "success",
      title: translateText("隧道已启用，节点在线且最近探测可达（{0}ms）", [Math.round(latency)]),
    };
  }

  return {
    state: "online",
    label: translateText("节点在线"),
    tone: "info",
    title: translateText("隧道已启用且节点在线，尚未执行连通探测"),
  };
}

export function resolvePortForwardOperationalStatus(input: {
  isEnabled: boolean;
  entryHosts: ReadonlyArray<{ isOnline?: boolean | null }>;
  entryRuntime?: PortEntryRuntimeSummary | null;
}): PortForwardOperationalStatus {
  if (!input.isEnabled) {
    return {
      state: "disabled",
      label: translateText("已停用"),
      tone: "muted",
      title: translateText("端口转发已停用"),
    };
  }

  const totalHosts = input.entryHosts.length;
  if (totalHosts === 0) {
    return {
      state: "offline",
      label: translateText("未绑定主机"),
      tone: "danger",
      title: translateText("未绑定入口主机"),
    };
  }

  const onlineHosts = input.entryHosts.filter((h) => !!h?.isOnline).length;
  if (onlineHosts === 0) {
    return {
      state: "offline",
      label: translateText("主机离线"),
      tone: "danger",
      title: translateText("全部入口主机均离线"),
    };
  }

  const runtime = input.entryRuntime;
  if (runtime && Array.isArray(runtime.nodes) && runtime.nodes.length > 0) {
    const hasErrors = runtime.nodes.some((node) => (node.runtimeErrors?.length || 0) > 0 || !!node.syncDiagnostic);
    const hasExpectedRules = runtime.nodes.some((node) => (node.expectedRuleCount || 0) > 0);
    if (hasErrors) {
      return {
        state: "error",
        label: translateText("同步异常"),
        tone: "danger",
        title: translateText("部分入口节点配置同步或监听失败，请查看节点详情"),
      };
    }
    if (hasExpectedRules) {
      if (runtime.expectedHostCount > 0 && runtime.runningHostCount >= runtime.expectedHostCount) {
        return {
          state: "listening",
          label: translateText("监听正常"),
          tone: "success",
          title: translateText("全部入口节点（{0}/{1}）均已确认规则监听", [runtime.runningHostCount, runtime.expectedHostCount]),
        };
      }
      if (runtime.runningHostCount > 0) {
        return {
          state: "degraded",
          label: translateText("部分监听"),
          tone: "warning",
          title: translateText("仅部分入口节点确认监听（{0}/{1}），请查看节点详情", [runtime.runningHostCount, runtime.expectedHostCount]),
        };
      }
      return {
        state: "pending",
        label: translateText("等待监听"),
        tone: "warning",
        title: translateText("规则已启用，等待入口节点 Agent 确认监听"),
      };
    }
    if (onlineHosts < totalHosts) {
      return {
        state: "degraded",
        label: translateText("部分在线"),
        tone: "warning",
        title: translateText("入口主机在线 {0}/{1}，当前暂无启用规则", [onlineHosts, totalHosts]),
      };
    }
    return {
      state: "idle",
      label: translateText("就绪（无规则）"),
      tone: "info",
      title: translateText("端口转发已启用且入口主机在线，当前暂无启用规则"),
    };
  }

  if (onlineHosts < totalHosts) {
    return {
      state: "degraded",
      label: translateText("部分在线"),
      tone: "warning",
      title: translateText("部分入口主机离线（{0}/{1} 在线）", [onlineHosts, totalHosts]),
    };
  }

  return {
    state: "online",
    label: translateText("节点在线"),
    tone: "info",
    title: translateText("端口转发已启用且入口主机在线"),
  };
}
