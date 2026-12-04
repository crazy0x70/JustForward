import { exitGroupUsesMultipleExits } from "../shared/exitStrategy";

export type TunnelRuntimeFamily = "justforward" | "gost" | "realm" | "nginx";
export type TunnelRuntimeForwardType = "justforward-tunnel" | "gost-tunnel" | "realm-tunnel" | "nginx-tunnel-exit";
export type TunnelRuleRuntimeForwardType = "justforward" | "gost" | "realm" | "nginx-tunnel";
export type GostTunnelTransportType = "tls" | "wss" | "tcp" | "mtls" | "mwss" | "mtcp";

/**
 * A multi-hop JustForward entry host does not own a tunnel FXP listener. Its
 * entry rule owns that process, while the tunnel action only persists a
 * bookkeeping marker so the panel can track the hop. The Agent therefore
 * reports this marker as not-ready even though that is the expected state.
 */
export function isPassiveJustForwardFirstHopMarker(input: {
  isFirstHop?: unknown;
  tunnelId?: unknown;
  port?: unknown;
  local?: {
    tunnelId?: unknown;
    port?: unknown;
    forwardType?: unknown;
    transportVersion?: unknown;
    ready?: unknown;
  } | null;
}) {
  const local = input.local;
  const tunnelId = Number(input.tunnelId || 0);
  const port = Number(input.port || 0);
  const localTunnelId = Number(local?.tunnelId || 0);
  const localPort = Number(local?.port || 0);
  const forwardType = String(local?.forwardType || "").trim().toLowerCase();
  const transportVersion = String(local?.transportVersion || "").trim().toLowerCase();
  return !!input.isFirstHop
    && tunnelId > 0
    && port > 0
    && !!local
    && localTunnelId === tunnelId
    && localPort === port
    && forwardType === "justforward-tunnel"
    && local.ready === false
    && transportVersion === "";
}

const GOST_TUNNEL_MODES: ReadonlySet<string> = new Set<GostTunnelTransportType>([
  "tls",
  "wss",
  "tcp",
  "mtls",
  "mwss",
  "mtcp",
]);

export type GostTunnelProbeListener = {
  tunnelId: number;
  mode: string;
  listenPort: number;
  name: string;
};

type GostTunnelProbeInput = {
  id?: unknown;
  mode?: unknown;
  isEnabled?: unknown;
  protocolEnabled?: unknown;
  exitHostId?: unknown;
  listenPort?: unknown;
  loadBalanceEnabled?: unknown;
  loadBalanceStrategy?: unknown;
};

type GostTunnelProbeExitInput = {
  id?: unknown;
  seq?: unknown;
  hostId?: unknown;
  listenPort?: unknown;
  isEnabled?: unknown;
};

export function gostTunnelTransportType(mode: unknown): GostTunnelTransportType {
  const normalized = String(mode || "").trim().toLowerCase();
  return GOST_TUNNEL_MODES.has(normalized)
    ? normalized as GostTunnelTransportType
    : "tls";
}

const REALM_TUNNEL_MODES: ReadonlySet<string> = new Set([
  "realm_tls",
  "realm_wss",
  "realm_ws",
  "realm_tcp",
]);

export function tunnelRuntimeFamily(tunnel: any): TunnelRuntimeFamily | null {
  const mode = String(tunnel?.mode || "").trim().toLowerCase();
  if (mode === "justforward") return "justforward";
  if (mode === "nginx_stream") return "nginx";
  if (REALM_TUNNEL_MODES.has(mode)) return "realm";
  if (GOST_TUNNEL_MODES.has(mode)) return "gost";
  return null;
}

export function tunnelExitRuntimeForwardType(tunnel: any): TunnelRuntimeForwardType | null {
  const family = tunnelRuntimeFamily(tunnel);
  if (family === "justforward") return "justforward-tunnel";
  if (family === "nginx") return "nginx-tunnel-exit";
  if (family === "realm") return "realm-tunnel";
  return family === "gost" ? "gost-tunnel" : null;
}

export function tunnelHopRuntimeForwardType(tunnel: any): Exclude<TunnelRuntimeForwardType, "nginx-tunnel-exit"> | null {
  const family = tunnelRuntimeFamily(tunnel);
  if (family === "nginx") return null;
  if (family === "justforward") return "justforward-tunnel";
  if (family === "realm") return "realm-tunnel";
  return family === "gost" ? "gost-tunnel" : null;
}

export function tunnelRuleRuntimeForwardType(tunnel: any): TunnelRuleRuntimeForwardType | null {
  const family = tunnelRuntimeFamily(tunnel);
  if (family === "justforward") return "justforward";
  if (family === "nginx") return "nginx-tunnel";
  if (family === "realm") return "realm";
  return family === "gost" ? "gost" : null;
}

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
    const tunnelId = Number(tunnel.id);
    const listenPort = Number(listenPortValue);
    if (!Number.isFinite(tunnelId) || tunnelId <= 0 || !Number.isInteger(listenPort) || listenPort <= 0 || listenPort > 65535) return;
    const listenKey = `${hostId}:${listenPort}`;
    if (businessListenKeys.has(listenKey) || plannedKeys.has(listenKey)) return;
    plannedKeys.add(listenKey);
    listeners.push({
      tunnelId,
      mode: String(tunnel.mode || "tls").trim().toLowerCase() || "tls",
      listenPort,
      name,
    });
  };

  for (const tunnel of tunnels || []) {
    const tunnelEnabled = tunnel?.isEnabled === true || Number(tunnel?.isEnabled) === 1;
    const protocolEnabled = tunnel?.protocolEnabled === true || Number(tunnel?.protocolEnabled) === 1;
    if (!tunnel || !tunnelEnabled || !protocolEnabled || tunnelRuntimeFamily(tunnel) !== "gost") continue;
    const tunnelId = Number(tunnel.id);
    if (!Number.isFinite(tunnelId) || tunnelId <= 0) continue;
    if (Number(tunnel.exitHostId) === hostId) {
      addListener(tunnel, tunnel.listenPort, `jf-tunnel-probe-${tunnelId}`);
    }
    if (tunnel.loadBalanceEnabled !== true && Number(tunnel.loadBalanceEnabled) !== 1) continue;
    if (!exitGroupUsesMultipleExits(tunnel.loadBalanceStrategy)) continue;
    for (const exitNode of exitNodesByTunnelId.get(tunnelId) || []) {
      if (!exitNode || exitNode.isEnabled === false || Number(exitNode.isEnabled) === 0 || Number(exitNode.hostId) !== hostId) continue;
      const listenPort = Number(exitNode.listenPort);
      const exitKey = Number(exitNode.id) || Number(exitNode.seq) || listenPort;
      addListener(tunnel, listenPort, `jf-tunnel-probe-${tunnelId}-exit-${exitKey}`);
    }
  }
  return listeners;
}

export type SharedRuntimeReconcileInput = {
  configChanged: boolean;
  serviceUnhealthy: boolean;
  bootstrap: boolean;
  desiredRelevant: boolean;
  reportedHasWork: boolean;
};

export type ManualTunnelTestRefreshMode = "none" | "coordinated" | "endpoint";

export function planManualTunnelTestRefresh(input: {
  isRunning?: unknown;
  hopHostCount?: unknown;
  loadBalanceEnabled?: unknown;
  extraExitCount?: unknown;
}): ManualTunnelTestRefreshMode {
  const isRunning = input.isRunning === true || Number(input.isRunning) === 1;
  if (isRunning) return "none";
  const hopHostCount = Math.max(0, Math.floor(Number(input.hopHostCount) || 0));
  const extraExitCount = Math.max(0, Math.floor(Number(input.extraExitCount) || 0));
  const loadBalanceEnabled = input.loadBalanceEnabled === true || Number(input.loadBalanceEnabled) === 1;
  return hopHostCount >= 3 || (loadBalanceEnabled && extraExitCount > 0)
    ? "coordinated"
    : "endpoint";
}

function shouldReconcileSharedRuntime(input: SharedRuntimeReconcileInput) {
  return input.configChanged
    || input.serviceUnhealthy
    || input.bootstrap
    || input.desiredRelevant
    || input.reportedHasWork;
}

export function shouldReconcileNginxRuntime(input: SharedRuntimeReconcileInput) {
  return shouldReconcileSharedRuntime(input);
}

export function shouldReconcileGostRuntime(input: SharedRuntimeReconcileInput) {
  return shouldReconcileSharedRuntime(input);
}

/**
 * V3 FXP transport requires a runtime that understands the extra outer
 * transport options on both ends of the link. The panel does not receive a
 * runtime capability list from Agents yet, so these helpers are deliberately
 * pure: the caller must supply the capability set that an Agent reported for a
 * host. Do not assume V3 support from a host id, an Agent version, or any
 * other local guess until such a reported source exists.
 */
export const JUSTFORWARD_V3_RUNTIME_CAPABILITY = "justforward.v3";

export function hostSupportsJustForwardV3Runtime(capabilities: Iterable<unknown> | null | undefined) {
  for (const capability of capabilities || []) {
    if (String(capability || "").trim().toLowerCase() === JUSTFORWARD_V3_RUNTIME_CAPABILITY) return true;
  }
  return false;
}

export type JustForwardV3CapabilityPlan = {
  supported: boolean;
  requiredHostIds: number[];
  unsupportedHostIds: number[];
};

export function planJustForwardV3Capability(input: {
  requiredHostIds: readonly unknown[];
  hostCapabilitiesById: ReadonlyMap<number, readonly string[]>;
}): JustForwardV3CapabilityPlan {
  const requiredHostIds = Array.from(new Set(input.requiredHostIds
    .map((hostId) => Math.floor(Number(hostId)))
    .filter((hostId) => Number.isInteger(hostId) && hostId > 0)))
    .sort((left, right) => left - right);
  const unsupportedHostIds = requiredHostIds.filter((hostId) => (
    !hostSupportsJustForwardV3Runtime(input.hostCapabilitiesById.get(hostId))
  ));
  return {
    // An empty required-host list means support is unknown, not granted.
    supported: requiredHostIds.length > 0 && unsupportedHostIds.length === 0,
    requiredHostIds,
    unsupportedHostIds,
  };
}
