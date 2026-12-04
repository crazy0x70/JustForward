export type GostProxyProtocolMetadata = {
  proxyProtocol: "1" | "2";
};

export type GostTunnelProxyProtocolPlan = {
  entryListener?: GostProxyProtocolMetadata;
  entryHandler?: GostProxyProtocolMetadata;
};

export type GostTunnelProxyProtocolOptions = {
  entryReceive: boolean;
  entrySend: boolean;
  exitReceive?: boolean;
  exitSend?: boolean;
  version: unknown;
};

export type EffectiveTunnelProxyProtocolOptions = {
  entryReceive: boolean;
  entrySend: boolean;
  version: 1 | 2;
};

export type GuardAndBackendProxyProtocolPlan = {
  backendReceive: boolean;
  backendSend: boolean;
  guardReceive: boolean;
  guardSend: boolean;
  version: 1 | 2;
};

export type ResolvedRuleProxyProtocolOptions = {
  proxyProtocolReceive: boolean;
  proxyProtocolSend: boolean;
  proxyProtocolExitReceive: boolean;
  proxyProtocolExitSend: boolean;
  proxyProtocolVersion: 1 | 2;
};

const PROXY_PROTOCOL_TUNNEL_MODES = new Set([
  "justforward",
  "tls",
  "wss",
  "tcp",
  "mtls",
  "mwss",
  "mtcp",
  "realm_tcp",
  "realm_tls",
  "realm_ws",
  "realm_wss",
]);

export function isProxyProtocolTunnelMode(mode: unknown): boolean {
  return PROXY_PROTOCOL_TUNNEL_MODES.has(String(mode || "").trim().toLowerCase());
}

export function resolveRuleProxyProtocolOptions(rule: any, tunnel?: any | null): ResolvedRuleProxyProtocolOptions {
  const protocol = String(rule?.protocol || "").trim().toLowerCase();
  const tcpSupported = protocol === "tcp" || protocol === "both";
  const tunnelSupported = !tunnel || isProxyProtocolTunnelMode(tunnel?.mode);
  const enabled = tcpSupported && tunnelSupported;
  // Tunnel switches are the source of truth. Rule columns are only a
  // synchronized snapshot and may be stale after upgrading older panels.
  const source = tunnel || rule || {};
  return {
    proxyProtocolReceive: enabled && !!source.proxyProtocolReceive,
    proxyProtocolSend: enabled && !!source.proxyProtocolSend,
    proxyProtocolExitReceive: false,
    proxyProtocolExitSend: false,
    proxyProtocolVersion: enabled && Number(source.proxyProtocolVersion) === 2 ? 2 : 1,
  };
}

export function gostProxyProtocolMetadata(version: unknown): GostProxyProtocolMetadata {
  // GOST v3.2.6+ ignores JSON numbers here because metadata values decode as float64.
  return { proxyProtocol: Number(version) === 2 ? "2" : "1" };
}

export function effectiveTunnelProxyProtocolOptions(options: GostTunnelProxyProtocolOptions): EffectiveTunnelProxyProtocolOptions {
  return {
    entryReceive: options.entryReceive === true,
    entrySend: options.entrySend === true,
    version: Number(options.version) === 2 ? 2 : 1,
  };
}

export function gostTunnelProxyProtocolPlan(options: GostTunnelProxyProtocolOptions): GostTunnelProxyProtocolPlan {
  const effective = effectiveTunnelProxyProtocolOptions(options);
  return {
    entryListener: effective.entryReceive ? gostProxyProtocolMetadata(effective.version) : undefined,
    entryHandler: effective.entrySend ? gostProxyProtocolMetadata(effective.version) : undefined,
  };
}

export function planGuardAndBackendProxyProtocol(input: {
  useGuard: boolean;
  hasLocalBackend: boolean;
  receive: boolean;
  send: boolean;
  version: unknown;
}): GuardAndBackendProxyProtocolPlan {
  const version: 1 | 2 = Number(input.version) === 2 ? 2 : 1;
  const receive = input.receive === true;
  const send = input.send === true;
  if (!input.useGuard) {
    return {
      backendReceive: receive,
      backendSend: send,
      guardReceive: false,
      guardSend: false,
      version,
    };
  }
  if (!input.hasLocalBackend) {
    return {
      backendReceive: false,
      backendSend: false,
      guardReceive: receive,
      guardSend: send,
      version,
    };
  }
  // When Protocol Guard fronts a local GOST/Realm backend on 127.0.0.1:<guardBackendPort>:
  // - Inbound PROXY (receive=true) is parsed & stripped at Guard before byte-0 HTTP/SOCKS/TLS inspection.
  // - Outbound PROXY (send=true) is emitted by Guard to 127.0.0.1:<guardBackendPort> carrying the real
  //   client IP (or parsed inbound PROXY client IP), and the local backend accepts & re-emits it upstream.
  return {
    backendReceive: send,
    backendSend: send,
    guardReceive: receive,
    guardSend: send,
    version,
  };
}
