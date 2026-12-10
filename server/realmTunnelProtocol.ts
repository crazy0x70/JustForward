import crypto from "node:crypto";
import { isRealmTunnelProtocol, type RealmTunnelProtocol } from "../shared/forwardTypes";

const SAFE_DOMAIN_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,120}[A-Za-z0-9])?$/;
const DEFAULT_REALM_SNI_HOST = "www.bing.com";

export function isRealmTunnelMode(mode: unknown): mode is RealmTunnelProtocol {
  return isRealmTunnelProtocol(mode);
}

export function realmTunnelSupportsUdp(mode: unknown): boolean {
  return String(mode ?? "").trim().toLowerCase() === "realm_tcp";
}

export function sanitizeRealmTunnelDomain(domain: unknown): string {
  const cleaned = String(domain ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
  if (cleaned && SAFE_DOMAIN_PATTERN.test(cleaned)) {
    return cleaned.toLowerCase();
  }
  return DEFAULT_REALM_SNI_HOST;
}

export type RealmTunnelTransportPlan = {
  mode: RealmTunnelProtocol;
  sniHost: string;
  wsPath: string;
  entryRemoteTransport: string;
  exitListenTransport: string;
  supportsUdp: boolean;
};

export function planRealmTunnelTransport(
  tunnel: { id?: unknown; mode?: unknown; secret?: unknown; certDomain?: unknown },
  secretSeed: string,
): RealmTunnelTransportPlan {
  const rawMode = String(tunnel?.mode ?? "").trim().toLowerCase();
  const mode: RealmTunnelProtocol = isRealmTunnelProtocol(rawMode) ? rawMode : "realm_tls";
  const sniHost = sanitizeRealmTunnelDomain(tunnel?.certDomain);
  const digest = crypto
    .createHash("sha256")
    .update(`${secretSeed}:realm:${Number(tunnel?.id || 0)}`)
    .digest("hex")
    .slice(0, 12);
  const wsPath = `/jf-${digest}`;

  if (mode === "realm_tcp") {
    return {
      mode,
      sniHost,
      wsPath,
      entryRemoteTransport: "",
      exitListenTransport: "",
      supportsUdp: true,
    };
  }
  if (mode === "realm_ws") {
    const transport = `ws;host=${sniHost};path=${wsPath}`;
    return {
      mode,
      sniHost,
      wsPath,
      entryRemoteTransport: transport,
      exitListenTransport: transport,
      supportsUdp: false,
    };
  }
  if (mode === "realm_tls") {
    return {
      mode,
      sniHost,
      wsPath,
      entryRemoteTransport: `tls;sni=${sniHost};insecure`,
      exitListenTransport: `tls;servername=${sniHost}`,
      supportsUdp: false,
    };
  }
  return {
    mode: "realm_wss",
    sniHost,
    wsPath,
    entryRemoteTransport: `ws;host=${sniHost};path=${wsPath};tls;sni=${sniHost};insecure`,
    exitListenTransport: `ws;host=${sniHost};path=${wsPath};tls;servername=${sniHost}`,
    supportsUdp: false,
  };
}

export type RealmTunnelExitEndpoint = {
  listenPort: number;
  remoteAddr: string;
  extraRemotes?: string[];
  balance?: string;
  listenTransport?: string;
  useUdp?: boolean;
};

export function formatRealmBalance(strategy: unknown, totalRemotes: number): string {
  const count = Math.max(1, Math.floor(Number(totalRemotes) || 1));
  if (count <= 1) return "";
  const normalized = String(strategy || "round_robin").trim().toLowerCase();
  const weights = Array.from({ length: count }, () => "1").join(", ");
  if (normalized === "ip_hash" || normalized === "hash" || normalized === "iphash") {
    return `iphash: ${weights}`;
  }
  if (normalized === "fallback" || normalized === "fifo" || normalized === "ha" || normalized === "failover") {
    return `ha: ${weights}`;
  }
  return `roundrobin: ${weights}`;
}

export function renderRealmTunnelExitToml(endpoints: readonly RealmTunnelExitEndpoint[]): string {
  const hasFailover = endpoints.some((ep) =>
    (ep.extraRemotes || []).some((item) => String(item || "").trim().length > 0),
  );
  const lines = [
    "[log]",
    'level = "warn"',
    "",
    "[network]",
    "no_tcp = false",
    `use_udp = ${endpoints.some((ep) => ep.useUdp) ? "true" : "false"}`,
    "ipv6_only = false",
    "tcp_timeout = 5",
    "udp_timeout = 30",
    ...(hasFailover ? ["failover = true"] : []),
    "",
  ];

  const sorted = [...endpoints].sort((a, b) => a.listenPort - b.listenPort);
  for (const ep of sorted) {
    if (!Number.isInteger(ep.listenPort) || ep.listenPort < 1 || ep.listenPort > 65535) continue;
    const remote = String(ep.remoteAddr || "").trim();
    if (!remote) continue;
    lines.push("[[endpoints]]");
    lines.push(`listen = "[::0]:${ep.listenPort}"`);
    lines.push(`remote = ${JSON.stringify(remote)}`);
    const extras = (ep.extraRemotes || []).map((item) => String(item || "").trim()).filter(Boolean);
    if (extras.length > 0) {
      lines.push(`extra_remotes = [${extras.map((item) => JSON.stringify(item)).join(", ")}]`);
      const bal = String(ep.balance || "").trim() || formatRealmBalance("round_robin", 1 + extras.length);
      lines.push(`balance = ${JSON.stringify(bal)}`);
    }
    if (ep.listenTransport && ep.listenTransport.trim()) {
      lines.push(`listen_transport = ${JSON.stringify(ep.listenTransport.trim())}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
