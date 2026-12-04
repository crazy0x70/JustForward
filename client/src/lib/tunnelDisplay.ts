import { t as translateText } from "@/i18n";
import { normalizeExitGroupStrategy } from "@shared/exitStrategy";

export function tunnelEndpointName(tunnel: any | null | undefined, role: "entry" | "exit", hosts: any[] | undefined) {
  const hostId = Number(role === "entry" ? tunnel?.entryHostId : tunnel?.exitHostId);
  const fromList = hosts?.find((host: any) => Number(host.id) === hostId);
  const fromTunnel = role === "entry" ? tunnel?.entryHost : tunnel?.exitHost;
  return fromList?.name || fromTunnel?.name || translateText("主机 #{0}", [hostId]);
}

export function tunnelHopHostName(tunnel: any | null | undefined, hostId: number, hosts: any[] | undefined) {
  const id = Number(hostId);
  const fromList = hosts?.find((host: any) => Number(host.id) === id);
  const fromTunnel = Array.isArray(tunnel?.hopHosts)
    ? tunnel.hopHosts.find((host: any) => Number(host?.id) === id)
    : null;
  if (fromList?.name || fromTunnel?.name) return fromList?.name || fromTunnel?.name;
  if (Number(tunnel?.entryHostId) === id) return tunnelEndpointName(tunnel, "entry", hosts);
  if (Number(tunnel?.exitHostId) === id) return tunnelEndpointName(tunnel, "exit", hosts);
  return translateText("主机 #{0}", [id]);
}

export function getTunnelLoadBalanceExitNames(tunnel: any | null | undefined, hosts: any[] | undefined) {
  if (normalizeExitGroupStrategy(tunnel?.loadBalanceStrategy) === "none") return [];
  if (!Array.isArray(tunnel?.loadBalanceExits)) return [];
  const names = tunnel.loadBalanceExits
    .map((exit: any) => Number(exit?.hostId || 0))
    .filter((hostId: number) => hostId > 0)
    .map((hostId: number) => tunnelHopHostName(tunnel, hostId, hosts))
    .map((name: string) => String(name || "").trim())
    .filter(Boolean);
  return Array.from(new Set(names));
}

export function getTunnelEntryNames(tunnel: any | null | undefined, hosts: any[] | undefined) {
  const names: string[] = [];
  if (Array.isArray(tunnel?.entryHosts) && tunnel.entryHosts.length > 0) {
    for (const host of tunnel.entryHosts) {
      const id = Number(host?.id || 0);
      const fromList = id > 0 ? hosts?.find((item: any) => Number(item.id) === id) : null;
      const name = String(fromList?.name || host?.name || (id > 0 ? translateText("主机 #{0}", [id]) : "")).trim();
      if (name) names.push(name);
    }
  } else if (Array.isArray(tunnel?.entryHostIds) && tunnel.entryHostIds.length > 0) {
    for (const rawId of tunnel.entryHostIds) {
      const id = Number(rawId || 0);
      if (id <= 0) continue;
      const name = String(tunnelHopHostName(tunnel, id, hosts) || "").trim();
      if (name) names.push(name);
    }
  }
  if (names.length === 0) {
    const primaryName = String(tunnelEndpointName(tunnel, "entry", hosts) || "").trim();
    if (primaryName) names.push(primaryName);
  }
  return Array.from(new Set(names));
}

export function getTunnelExitNames(tunnel: any | null | undefined, hosts: any[] | undefined) {
  const primaryExitId = Number(tunnel?.exitHostId || 0);
  const primaryName = primaryExitId > 0 ? tunnelHopHostName(tunnel, primaryExitId, hosts) : "";
  const extraFromHosts = Array.isArray(tunnel?.exitHosts)
    ? tunnel.exitHosts
      .map((host: any) => {
        const id = Number(host?.id || 0);
        const fromList = id > 0 ? hosts?.find((item: any) => Number(item.id) === id) : null;
        return String(fromList?.name || host?.name || "").trim();
      })
      .filter(Boolean)
    : [];
  const names = [
    String(primaryName || "").trim(),
    ...extraFromHosts,
    ...getTunnelLoadBalanceExitNames(tunnel, hosts),
  ].filter(Boolean);
  return Array.from(new Set(names));
}

export function getTunnelHopIds(tunnel: any | null | undefined) {
  const hopIds = Array.isArray(tunnel?.hopHostIds)
    ? tunnel.hopHostIds.map((id: any) => Number(id)).filter((id: number) => Number.isFinite(id) && id > 0)
    : [];
  if (hopIds.length >= 2) return hopIds;
  return [Number(tunnel?.entryHostId || 0), Number(tunnel?.exitHostId || 0)].filter((id) => id > 0);
}

/** Card overview only; full member names and route details belong in the dialog. */
export function getTunnelCardRouteSummary(tunnel: any, hosts: any[] | undefined, entryGroupName?: string | null, exitGroupName?: string | null) {
  const hops = getTunnelHopIds(tunnel);
  const entries = getTunnelEntryNames(tunnel, hosts);
  const entry = String(entryGroupName || "").trim() || (entries.length > 1
    ? translateText("{0} 个入口", [entries.length])
    : tunnelEndpointName(tunnel, "entry", hosts));
  const exits = getTunnelExitNames(tunnel, hosts);
  const exit = String(exitGroupName || "").trim() || (exits.length > 1
    ? translateText("{0} 个出口", [exits.length])
    : tunnelEndpointName(tunnel, "exit", hosts));
  return [entry, ...(hops.length > 2 ? [translateText("{0} 个中转", [hops.length - 2])] : []), exit].join(" → ");
}

export function getTunnelRouteText(
  tunnel: any | null | undefined,
  hosts: any[] | undefined,
  exitGroupName?: string | null,
) {
  const hopNames = getTunnelHopIds(tunnel)
    .map((hostId: number) => tunnelHopHostName(tunnel, hostId, hosts))
    .map((name: string) => String(name || "").trim())
    .filter(Boolean);
  if (hopNames.length === 0) return "-";
  const entryNames = getTunnelEntryNames(tunnel, hosts);
  if (entryNames.length > 1) {
    hopNames[0] = entryNames.join(" / ");
  }
  const normalizedExitGroupName = String(exitGroupName || "").trim();
  if (normalizedExitGroupName) {
    hopNames[hopNames.length - 1] = normalizedExitGroupName;
    const exitNames = getTunnelExitNames(tunnel, hosts);
    const routeText = String(tunnel?.relayMode || "").toLowerCase() === "failover" && hopNames.length >= 4
      ? translateText("{0} -> 中转：{1} -> {2}", [hopNames[0], hopNames.slice(1, -1).join(" / "), hopNames[hopNames.length - 1]])
      : hopNames.join(" -> ");
    return exitNames.length > 0 ? translateText("{0}；出口：{1}", [routeText, exitNames.join(" / ")]) : routeText;
  }
  const routeText = String(tunnel?.relayMode || "").toLowerCase() === "failover" && hopNames.length >= 4
    ? translateText("{0} -> 中转：{1} -> {2}", [hopNames[0], hopNames.slice(1, -1).join(" / "), hopNames[hopNames.length - 1]])
    : hopNames.join(" -> ");
  const extraExitNames = getTunnelLoadBalanceExitNames(tunnel, hosts)
    .filter((name) => !hopNames.includes(name));
  if (extraExitNames.length > 0) {
    return translateText("{0}；出口：{1}", [routeText, getTunnelExitNames(tunnel, hosts).join(" / ")]);
  }
  return routeText;
}

export function tunnelTestIndicatesTimeout(input: {
  status?: unknown;
  details?: Array<{ success?: unknown; pending?: unknown; message?: unknown; latencyMs?: unknown }>;
  latestLatencyIsTimeout?: unknown;
}) {
  const status = String(input.status || "").toLowerCase();
  if (status === "success") return false;
  if (status === "failed") return true;
  if (status === "pending" || status === "running") return false;

  const details = (input.details || []).filter((detail) => (
    detail.pending
    || detail.success
    || detail.message
    || (typeof detail.latencyMs === "number" && Number.isFinite(detail.latencyMs))
  ));
  if (details.some((detail) => detail.pending)) return false;
  if (details.length > 0) return !details.some((detail) => detail.success === true);
  return input.latestLatencyIsTimeout === true;
}

export function isTunnelTestPendingResult(input: {
  success?: unknown;
  pending?: unknown;
  status?: unknown;
  message?: unknown;
} | null | undefined): boolean {
  if (!input) return false;
  if (input.pending === true) return true;
  const status = String(input.status || "").trim().toLowerCase();
  if (status === "pending" || status === "running") return true;
  const raw = typeof input.message === "string" ? input.message.trim() : "";
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as any;
      if (parsed && typeof parsed === "object") {
        if (parsed.kind === "tunnel-hop-pending") return true;
        if (Array.isArray(parsed.details) && parsed.details.length > 0 && parsed.details.some((d: any) => d?.pending === true)) {
          return true;
        }
      }
    } catch {
      // Ignore malformed JSON.
    }
  }
  return false;
}

export function formatTunnelTestToastMessage(rawMessage: unknown, fallback: string): string {
  const raw = typeof rawMessage === "string" ? rawMessage.trim() : "";
  if (!raw) return fallback;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as any;
      if (parsed && typeof parsed === "object") {
        const text = typeof parsed.message === "string"
          ? parsed.message.trim()
          : typeof parsed.error === "string"
            ? parsed.error.trim()
            : typeof parsed.reason === "string"
              ? parsed.reason.trim()
              : "";
        if (text && !text.startsWith("{") && !text.startsWith("TUNNEL_TEST_TARGET_INVALID") && !text.startsWith("TUNNEL_HOP_TEST_TARGET_INVALID")) {
          return text;
        }
        return fallback;
      }
    } catch {
      return fallback;
    }
  }
  if (raw.startsWith("TUNNEL_TEST_TARGET_INVALID") || raw.startsWith("TUNNEL_HOP_TEST_TARGET_INVALID")) {
    return fallback;
  }
  return raw;
}
