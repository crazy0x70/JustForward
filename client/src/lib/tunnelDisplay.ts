import { t as translateText } from "@/i18n";
import { normalizeExitGroupStrategy } from "@shared/exitStrategy";

const hostNameFrom = (hosts: any[] | undefined, id: number) => hosts?.find((h: any) => Number(h.id) === id)?.name;

export function tunnelEndpointName(tunnel: any | null | undefined, role: "entry" | "exit", hosts: any[] | undefined) {
  const hostId = Number(role === "entry" ? tunnel?.entryHostId : tunnel?.exitHostId);
  return hostNameFrom(hosts, hostId) || (role === "entry" ? tunnel?.entryHost : tunnel?.exitHost)?.name || translateText("主机 #{0}", [hostId]);
}

export function tunnelHopHostName(tunnel: any | null | undefined, hostId: number, hosts: any[] | undefined) {
  const id = Number(hostId);
  const fromList = hostNameFrom(hosts, id);
  const fromTunnel = Array.isArray(tunnel?.hopHosts) ? tunnel.hopHosts.find((h: any) => Number(h?.id) === id)?.name : null;
  if (fromList || fromTunnel) return fromList || fromTunnel;
  if (Number(tunnel?.entryHostId) === id) return tunnelEndpointName(tunnel, "entry", hosts);
  if (Number(tunnel?.exitHostId) === id) return tunnelEndpointName(tunnel, "exit", hosts);
  return translateText("主机 #{0}", [id]);
}

export function getTunnelLoadBalanceExitNames(tunnel: any | null | undefined, hosts: any[] | undefined) {
  if (normalizeExitGroupStrategy(tunnel?.loadBalanceStrategy) === "none" || !Array.isArray(tunnel?.loadBalanceExits)) return [];
  return Array.from(new Set(
    tunnel.loadBalanceExits
      .map((e: any) => Number(e?.hostId || 0))
      .filter((id: number) => id > 0)
      .map((id: number) => String(tunnelHopHostName(tunnel, id, hosts) || "").trim())
      .filter(Boolean),
  ));
}

export function getTunnelEntryNames(tunnel: any | null | undefined, hosts: any[] | undefined) {
  const names: string[] = [];
  if (Array.isArray(tunnel?.entryHosts) && tunnel.entryHosts.length > 0) {
    for (const host of tunnel.entryHosts) {
      const id = Number(host?.id || 0);
      const name = String((id > 0 ? hostNameFrom(hosts, id) : null) || host?.name || (id > 0 ? translateText("主机 #{0}", [id]) : "")).trim();
      if (name) names.push(name);
    }
  } else if (Array.isArray(tunnel?.entryHostIds) && tunnel.entryHostIds.length > 0) {
    for (const rawId of tunnel.entryHostIds) {
      const id = Number(rawId || 0);
      const name = id > 0 ? String(tunnelHopHostName(tunnel, id, hosts) || "").trim() : "";
      if (name) names.push(name);
    }
  }
  if (names.length === 0) {
    const primary = String(tunnelEndpointName(tunnel, "entry", hosts) || "").trim();
    if (primary) names.push(primary);
  }
  return Array.from(new Set(names));
}

export function getTunnelExitNames(tunnel: any | null | undefined, hosts: any[] | undefined) {
  const primaryExitId = Number(tunnel?.exitHostId || 0);
  const primaryName = primaryExitId > 0 ? tunnelHopHostName(tunnel, primaryExitId, hosts) : "";
  const extraFromHosts = Array.isArray(tunnel?.exitHosts)
    ? tunnel.exitHosts.map((h: any) => String((Number(h?.id || 0) > 0 ? hostNameFrom(hosts, Number(h.id)) : null) || h?.name || "").trim()).filter(Boolean)
    : [];
  return Array.from(new Set([String(primaryName || "").trim(), ...extraFromHosts, ...getTunnelLoadBalanceExitNames(tunnel, hosts)].filter(Boolean)));
}

export function getTunnelHopIds(tunnel: any | null | undefined) {
  const hopIds = Array.isArray(tunnel?.hopHostIds) ? tunnel.hopHostIds.map(Number).filter((id: number) => Number.isFinite(id) && id > 0) : [];
  return hopIds.length >= 2 ? hopIds : [Number(tunnel?.entryHostId || 0), Number(tunnel?.exitHostId || 0)].filter((id) => id > 0);
}

export function getTunnelCardRouteSummary(tunnel: any, hosts: any[] | undefined, entryGroupName?: string | null, exitGroupName?: string | null) {
  const hops = getTunnelHopIds(tunnel);
  const entries = getTunnelEntryNames(tunnel, hosts);
  const entry = String(entryGroupName || "").trim() || (entries.length > 1 ? translateText("{0} 个入口", [entries.length]) : tunnelEndpointName(tunnel, "entry", hosts));
  const exits = getTunnelExitNames(tunnel, hosts);
  const exit = String(exitGroupName || "").trim() || (exits.length > 1 ? translateText("{0} 个出口", [exits.length]) : tunnelEndpointName(tunnel, "exit", hosts));
  return [entry, ...(hops.length > 2 ? [translateText("{0} 个中转", [hops.length - 2])] : []), exit].join(" → ");
}

export function getTunnelRouteText(tunnel: any | null | undefined, hosts: any[] | undefined, exitGroupName?: string | null) {
  const hopNames = getTunnelHopIds(tunnel).map((id: number) => String(tunnelHopHostName(tunnel, id, hosts) || "").trim()).filter(Boolean);
  if (hopNames.length === 0) return "-";
  const entryNames = getTunnelEntryNames(tunnel, hosts);
  if (entryNames.length > 1) hopNames[0] = entryNames.join(" / ");
  const normalizedExitGroupName = String(exitGroupName || "").trim();
  if (normalizedExitGroupName) hopNames[hopNames.length - 1] = normalizedExitGroupName;

  const routeText = String(tunnel?.relayMode || "").toLowerCase() === "failover" && hopNames.length >= 4
    ? translateText("{0} -> 中转：{1} -> {2}", [hopNames[0], hopNames.slice(1, -1).join(" / "), hopNames[hopNames.length - 1]])
    : hopNames.join(" -> ");
  const exitNames = getTunnelExitNames(tunnel, hosts);
  if (normalizedExitGroupName) {
    return exitNames.length > 0 ? translateText("{0}；出口：{1}", [routeText, exitNames.join(" / ")]) : routeText;
  }
  const hasExtraExits = getTunnelLoadBalanceExitNames(tunnel, hosts).some((name) => !hopNames.includes(name));
  return hasExtraExits ? translateText("{0}；出口：{1}", [routeText, exitNames.join(" / ")]) : routeText;
}

export function tunnelTestIndicatesTimeout(input: {
  status?: unknown;
  details?: Array<{ success?: unknown; pending?: unknown; message?: unknown; latencyMs?: unknown }>;
  latestLatencyIsTimeout?: unknown;
}) {
  const status = String(input.status || "").toLowerCase();
  if (status === "success" || status === "pending" || status === "running") return false;
  if (status === "failed") return true;
  const details = (input.details || []).filter((d) => d.pending || d.success || d.message || (typeof d.latencyMs === "number" && Number.isFinite(d.latencyMs)));
  if (details.some((d) => d.pending)) return false;
  if (details.length > 0) return !details.some((d) => d.success === true);
  return input.latestLatencyIsTimeout === true;
}

export function isTunnelTestPendingResult(input: { success?: unknown; pending?: unknown; status?: unknown; message?: unknown } | null | undefined): boolean {
  if (!input) return false;
  if (input.pending === true) return true;
  const status = String(input.status || "").trim().toLowerCase();
  if (status === "pending" || status === "running") return true;
  const raw = typeof input.message === "string" ? input.message.trim() : "";
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as any;
      if (parsed && typeof parsed === "object") {
        return parsed.kind === "tunnel-hop-pending" || (Array.isArray(parsed.details) && parsed.details.some((d: any) => d?.pending === true));
      }
    } catch {}
  }
  return false;
}

const isInternalTargetErr = (s: string) => s.startsWith("TUNNEL_TEST_TARGET_INVALID") || s.startsWith("TUNNEL_HOP_TEST_TARGET_INVALID");

export function formatTunnelTestToastMessage(rawMessage: unknown, fallback: string): string {
  const raw = typeof rawMessage === "string" ? rawMessage.trim() : "";
  if (!raw) return fallback;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as any;
      if (parsed && typeof parsed === "object") {
        const text = [parsed.message, parsed.error, parsed.reason].find((v) => typeof v === "string")?.trim() || "";
        return text && !text.startsWith("{") && !isInternalTargetErr(text) ? text : fallback;
      }
    } catch {
      return fallback;
    }
  }
  return isInternalTargetErr(raw) ? fallback : raw;
}
