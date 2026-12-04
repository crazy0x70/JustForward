export const FORWARD_TYPES = ["iptables", "nftables", "realm", "socat", "gost"] as const;

export type ForwardType = (typeof FORWARD_TYPES)[number];
export type ForwardRuleProtocol = "tcp" | "udp" | "both";

export const FORWARD_TYPE_LABELS: Record<ForwardType, string> = {
  iptables: "iptables",
  nftables: "nftables",
  realm: "realm",
  socat: "socat",
  gost: "gost",
};

export const FORWARD_RULE_PROTOCOL_LABELS: Record<ForwardRuleProtocol, string> = {
  tcp: "TCP",
  udp: "UDP",
  both: "TCP + UDP",
};

export function normalizeForwardRuleProtocol(protocol: unknown, fallback: ForwardRuleProtocol = "tcp"): ForwardRuleProtocol {
  const raw = String(protocol ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "tcp" || raw === "udp" || raw === "both") return raw;
  const compact = raw.replace(/[\s_+\/-]+/g, "");
  if (compact === "tcpudp" || compact === "udptcp" || compact === "tcpandudp" || compact === "udpandtcp") return "both";
  return fallback;
}

export function forwardRuleProtocols(protocol: unknown, fallback: ForwardRuleProtocol = "tcp"): Array<"tcp" | "udp"> {
  const normalized = normalizeForwardRuleProtocol(protocol, fallback);
  if (normalized === "udp") return ["udp"];
  if (normalized === "both") return ["tcp", "udp"];
  return ["tcp"];
}

export function isForwardRuleProtocolTcpEnabled(protocol: unknown, fallback: ForwardRuleProtocol = "tcp") {
  return normalizeForwardRuleProtocol(protocol, fallback) !== "udp";
}

export function isForwardRuleProtocolUdpEnabled(protocol: unknown, fallback: ForwardRuleProtocol = "tcp") {
  return normalizeForwardRuleProtocol(protocol, fallback) !== "tcp";
}

export function formatForwardRuleProtocol(protocol: string | null | undefined) {
  if (protocol == null || String(protocol).trim() === "") return "-";
  return FORWARD_RULE_PROTOCOL_LABELS[normalizeForwardRuleProtocol(protocol)];
}

export const TUNNEL_ENGINES = ["gost", "realm"] as const;
export type TunnelEngine = (typeof TUNNEL_ENGINES)[number];

export const GOST_TUNNEL_PROTOCOLS = ["tls", "wss", "tcp", "mtls", "mwss", "mtcp"] as const;
export type GostTunnelProtocol = (typeof GOST_TUNNEL_PROTOCOLS)[number];

export const REALM_TUNNEL_PROTOCOLS = ["realm_tls", "realm_wss", "realm_ws", "realm_tcp"] as const;
export type RealmTunnelProtocol = (typeof REALM_TUNNEL_PROTOCOLS)[number];

export const TUNNEL_PROTOCOLS = [...GOST_TUNNEL_PROTOCOLS, ...REALM_TUNNEL_PROTOCOLS] as const;

export type TunnelProtocol = (typeof TUNNEL_PROTOCOLS)[number];

export function isRealmTunnelProtocol(mode: unknown): mode is RealmTunnelProtocol {
  const normalized = String(mode ?? "").trim().toLowerCase();
  return (REALM_TUNNEL_PROTOCOLS as readonly string[]).includes(normalized);
}

export function getTunnelEngineByMode(mode: unknown): TunnelEngine {
  return isRealmTunnelProtocol(mode) ? "realm" : "gost";
}

export const FORWARD_PROTOCOLS = Array.from(new Set([...FORWARD_TYPES, ...TUNNEL_PROTOCOLS])) as Array<ForwardType | TunnelProtocol>;

export type ForwardProtocolKey = ForwardType | TunnelProtocol;

export type ForwardProtocolSettings = Record<ForwardProtocolKey, boolean>;

export const FORWARD_PROTOCOL_LABELS: Record<ForwardProtocolKey, string> = {
  iptables: "iptables",
  nftables: "nftables",
  realm: "realm",
  socat: "socat",
  gost: "gost",
  tls: "GOST · TLS",
  wss: "GOST · WSS",
  tcp: "GOST · TCP",
  mtls: "GOST · MTLS",
  mwss: "GOST · MWSS",
  mtcp: "GOST · MTCP",
  realm_tls: "Realm · TLS",
  realm_wss: "Realm · WSS",
  realm_ws: "Realm · WS",
  realm_tcp: "Realm · TCP",
};

export const FORWARD_PROTOCOL_SHORT_LABELS: Record<TunnelProtocol, string> = {
  tls: "TLS",
  wss: "WSS",
  tcp: "TCP",
  mtls: "MTLS",
  mwss: "MWSS",
  mtcp: "MTCP",
  realm_tls: "TLS",
  realm_wss: "WSS",
  realm_ws: "WS",
  realm_tcp: "TCP",
};

export function formatTunnelProtocolShort(mode: unknown): string {
  const key = String(mode ?? "").trim().toLowerCase() as TunnelProtocol;
  return FORWARD_PROTOCOL_SHORT_LABELS[key] || String(mode || "-").toUpperCase();
}

export const DEFAULT_FORWARD_PROTOCOL_SETTINGS: ForwardProtocolSettings = {
  iptables: true,
  nftables: true,
  realm: true,
  socat: true,
  gost: true,
  tls: true,
  wss: true,
  tcp: true,
  mtls: true,
  mwss: true,
  mtcp: true,
  realm_tls: true,
  realm_wss: true,
  realm_ws: true,
  realm_tcp: true,
};

export function normalizeForwardProtocolSettings(input?: Partial<Record<string, unknown>> | null): ForwardProtocolSettings {
  const out: ForwardProtocolSettings = { ...DEFAULT_FORWARD_PROTOCOL_SETTINGS };
  if (!input) return out;
  for (const key of FORWARD_PROTOCOLS) {
    const value = input[key];
    if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string") out[key] = value === "true";
  }
  return out;
}

export function isForwardProtocolEnabled(settings: Partial<Record<string, unknown>> | null | undefined, key: ForwardProtocolKey) {
  return normalizeForwardProtocolSettings(settings)[key] !== false;
}
