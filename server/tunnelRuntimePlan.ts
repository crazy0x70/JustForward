import { exitGroupUsesMultipleExits } from "../shared/exitStrategy";

export type TunnelRuntimeFamily = "justforward" | "gost" | "realm" | "nginx";
export type TunnelRuntimeForwardType = "justforward-tunnel" | "gost-tunnel" | "realm-tunnel" | "nginx-tunnel-exit";
export type TunnelRuleRuntimeForwardType = "justforward" | "gost" | "realm" | "nginx-tunnel";
export type GostTunnelTransportType = "tls" | "wss" | "tcp" | "mtls" | "mwss" | "mtcp";
export type GostTunnelProbeListener = { tunnelId: number; mode: string; listenPort: number; name: string };
export type SharedRuntimeReconcileInput = { configChanged: boolean; serviceUnhealthy: boolean; bootstrap: boolean; desiredRelevant: boolean; reportedHasWork: boolean };
export type ManualTunnelTestRefreshMode = "none" | "coordinated" | "endpoint";
export type JustForwardV3CapabilityPlan = { supported: boolean; requiredHostIds: number[]; unsupportedHostIds: number[] };

type GostTunnelProbeInput = {
  id?: unknown; mode?: unknown; isEnabled?: unknown; protocolEnabled?: unknown;
  exitHostId?: unknown; listenPort?: unknown; loadBalanceEnabled?: unknown; loadBalanceStrategy?: unknown;
};
type GostTunnelProbeExitInput = { id?: unknown; seq?: unknown; hostId?: unknown; listenPort?: unknown; isEnabled?: unknown };

const GOST_TUNNEL_MODES: ReadonlySet<string> = new Set<GostTunnelTransportType>(["tls", "wss", "tcp", "mtls", "mwss", "mtcp"]);
const REALM_TUNNEL_MODES: ReadonlySet<string> = new Set(["realm_tls", "realm_wss", "realm_ws", "realm_tcp"]);
const EXIT_FORWARD_TYPE: Record<TunnelRuntimeFamily, TunnelRuntimeForwardType> = {
  justforward: "justforward-tunnel", nginx: "nginx-tunnel-exit", realm: "realm-tunnel", gost: "gost-tunnel",
};
const RULE_FORWARD_TYPE: Record<TunnelRuntimeFamily, TunnelRuleRuntimeForwardType> = {
  justforward: "justforward", nginx: "nginx-tunnel", realm: "realm", gost: "gost",
};

export function isPassiveJustForwardFirstHopMarker(input: {
  isFirstHop?: unknown; tunnelId?: unknown; port?: unknown;
  local?: { tunnelId?: unknown; port?: unknown; forwardType?: unknown; transportVersion?: unknown; ready?: unknown } | null;
}) {
  const { local } = input;
  const tunnelId = Number(input.tunnelId || 0), port = Number(input.port || 0);
  return !!input.isFirstHop && tunnelId > 0 && port > 0 && !!local
    && Number(local.tunnelId || 0) === tunnelId && Number(local.port || 0) === port
    && String(local.forwardType || "").trim().toLowerCase() === "justforward-tunnel"
    && local.ready === false && String(local.transportVersion || "").trim().toLowerCase() === "";
}

export function gostTunnelTransportType(mode: unknown): GostTunnelTransportType {
  const normalized = String(mode || "").trim().toLowerCase();
  return GOST_TUNNEL_MODES.has(normalized) ? normalized as GostTunnelTransportType : "tls";
}

export function tunnelRuntimeFamily(tunnel: any): TunnelRuntimeFamily | null {
  const mode = String(tunnel?.mode || "").trim().toLowerCase();
  if (mode === "justforward") return "justforward";
  if (mode === "nginx_stream") return "nginx";
  if (REALM_TUNNEL_MODES.has(mode)) return "realm";
  return GOST_TUNNEL_MODES.has(mode) ? "gost" : null;
}

export const tunnelExitRuntimeForwardType = (tunnel: any): TunnelRuntimeForwardType | null => {
  const family = tunnelRuntimeFamily(tunnel);
  return family ? EXIT_FORWARD_TYPE[family] : null;
};

export const tunnelHopRuntimeForwardType = (tunnel: any): Exclude<TunnelRuntimeForwardType, "nginx-tunnel-exit"> | null => {
  const family = tunnelRuntimeFamily(tunnel);
  return !family || family === "nginx" ? null : EXIT_FORWARD_TYPE[family] as Exclude<TunnelRuntimeForwardType, "nginx-tunnel-exit">;
};

export const tunnelRuleRuntimeForwardType = (tunnel: any): TunnelRuleRuntimeForwardType | null => {
  const family = tunnelRuntimeFamily(tunnel);
  return family ? RULE_FORWARD_TYPE[family] : null;
};

export function planGostTunnelProbeListeners(
  hostIdValue: unknown,
  tunnels: readonly GostTunnelProbeInput[],
  exitNodesByTunnelId: ReadonlyMap<number, readonly GostTunnelProbeExitInput[]>,
  businessListenKeys: ReadonlySet<string>,
): GostTunnelProbeListener[] {
  const hostId = Number(hostIdValue);
  if (!Number.isFinite(hostId) || hostId <= 0) return [];
  const listeners: GostTunnelProbeListener[] = [];
  const plannedKeys = new Set<string>();
  const addListener = (tunnel: GostTunnelProbeInput, listenPortValue: unknown, name: string) => {
    const tunnelId = Number(tunnel.id), listenPort = Number(listenPortValue);
    if (!Number.isFinite(tunnelId) || tunnelId <= 0 || !Number.isInteger(listenPort) || listenPort <= 0 || listenPort > 65535) return;
    const key = `${hostId}:${listenPort}`;
    if (businessListenKeys.has(key) || plannedKeys.has(key)) return;
    plannedKeys.add(key);
    listeners.push({ tunnelId, mode: String(tunnel.mode || "tls").trim().toLowerCase() || "tls", listenPort, name });
  };

  for (const tunnel of tunnels || []) {
    const enabled = (v: unknown) => v === true || Number(v) === 1;
    const tunnelId = Number(tunnel?.id);
    if (!tunnel || !enabled(tunnel.isEnabled) || !enabled(tunnel.protocolEnabled) || tunnelRuntimeFamily(tunnel) !== "gost" || !Number.isFinite(tunnelId) || tunnelId <= 0) continue;
    if (Number(tunnel.exitHostId) === hostId) addListener(tunnel, tunnel.listenPort, `jf-tunnel-probe-${tunnelId}`);
    if (!enabled(tunnel.loadBalanceEnabled) || !exitGroupUsesMultipleExits(tunnel.loadBalanceStrategy)) continue;
    for (const exitNode of exitNodesByTunnelId.get(tunnelId) || []) {
      if (!exitNode || exitNode.isEnabled === false || Number(exitNode.isEnabled) === 0 || Number(exitNode.hostId) !== hostId) continue;
      const listenPort = Number(exitNode.listenPort);
      addListener(tunnel, listenPort, `jf-tunnel-probe-${tunnelId}-exit-${Number(exitNode.id) || Number(exitNode.seq) || listenPort}`);
    }
  }
  return listeners;
}

export function planManualTunnelTestRefresh(input: { isRunning?: unknown; hopHostCount?: unknown; loadBalanceEnabled?: unknown; extraExitCount?: unknown }): ManualTunnelTestRefreshMode {
  if (input.isRunning === true || Number(input.isRunning) === 1) return "none";
  const hopHostCount = Math.max(0, Math.floor(Number(input.hopHostCount) || 0));
  const extraExitCount = Math.max(0, Math.floor(Number(input.extraExitCount) || 0));
  const loadBalanceEnabled = input.loadBalanceEnabled === true || Number(input.loadBalanceEnabled) === 1;
  return hopHostCount >= 3 || (loadBalanceEnabled && extraExitCount > 0) ? "coordinated" : "endpoint";
}

const shouldReconcileSharedRuntime = (i: SharedRuntimeReconcileInput) =>
  i.configChanged || i.serviceUnhealthy || i.bootstrap || i.desiredRelevant || i.reportedHasWork;
export const shouldReconcileNginxRuntime = shouldReconcileSharedRuntime;
export const shouldReconcileGostRuntime = shouldReconcileSharedRuntime;

export const JUSTFORWARD_V3_RUNTIME_CAPABILITY = "justforward.v3";

export function hostSupportsJustForwardV3Runtime(capabilities: Iterable<unknown> | null | undefined) {
  for (const capability of capabilities || []) {
    if (String(capability || "").trim().toLowerCase() === JUSTFORWARD_V3_RUNTIME_CAPABILITY) return true;
  }
  return false;
}

export function planJustForwardV3Capability(input: { requiredHostIds: readonly unknown[]; hostCapabilitiesById: ReadonlyMap<number, readonly string[]> }): JustForwardV3CapabilityPlan {
  const requiredHostIds = Array.from(new Set(input.requiredHostIds.map((id) => Math.floor(Number(id))).filter((id) => Number.isInteger(id) && id > 0))).sort((a, b) => a - b);
  const unsupportedHostIds = requiredHostIds.filter((id) => !hostSupportsJustForwardV3Runtime(input.hostCapabilitiesById.get(id)));
  return { supported: requiredHostIds.length > 0 && unsupportedHostIds.length === 0, requiredHostIds, unsupportedHostIds };
}
