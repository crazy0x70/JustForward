import { normalizeForwardRuleProtocol } from "@shared/forwardTypes";

export type PortForwardTool = "iptables" | "nftables" | "realm" | "socat" | "gost";

export type PortForwardSpec = {
  ruleId: number;
  tool: PortForwardTool;
  protocol: "tcp" | "udp" | "both";
  listenPort: number;
  targetHost: string;
  targetPort: number;
  extraRemotes?: string[];
  balance?: string;
  bindIp?: string;
  interfaceName?: string;
  proxyProtocolReceive?: boolean;
  proxyProtocolSend?: boolean;
  proxyProtocolVersion?: 1 | 2;
  rateLimitMbps?: number;
  tcpFastOpen?: boolean;
  zeroCopy?: boolean;
  listenTransport?: string;
  remoteTransport?: string;
};

export type CountingRuleMode = "none" | "kernel" | "process";

export const GOST_API_DIR = "/run/justforward-agent/gost-api";

export function countingRuleModeForForwardType(forwardType?: string): CountingRuleMode {
  const normalized = String(forwardType || "").trim().toLowerCase();
  if (normalized === "nftables") return "none";
  if (normalized === "iptables") return "kernel";
  return "process";
}

export function gostRuntimeApiConfig(service: string) {
  // Mount GOST API at root (`/config`), matching agent/gost_additive_sync.go and agent/gost_traffic.go.
  return {
    addr: `unix://${GOST_API_DIR}/${service}.sock`,
  };
}

function cleanTargetHost(value: unknown): string {
  const address = String(value || "").trim().replace(/^\[(.*)\]$/, "$1");
  if (address && (address.length > 253 || !/^[A-Za-z0-9_:][A-Za-z0-9_.:-]*$/.test(address))) {
    throw new Error("Invalid forwarding target address");
  }
  return address;
}

function cleanInterfaceName(value: unknown): string {
  const iface = String(value || "").trim();
  if (!iface) return "";
  if (iface.length > 15 || !/^[a-zA-Z0-9_.:-]+$/.test(iface)) return "";
  return iface;
}

function normalizePortForwardTool(value: unknown): PortForwardTool {
  const tool = String(value || "").trim().toLowerCase();
  if (tool === "iptables" || tool === "nftables" || tool === "realm" || tool === "socat" || tool === "gost") {
    return tool;
  }
  return "gost";
}

function cleanRealmTransport(value: unknown): string {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  if (trimmed.length > 256 || !/^[A-Za-z0-9._:/;=-]+$/.test(trimmed)) {
    throw new Error("Invalid realm transport specification");
  }
  return trimmed;
}

function cleanRealmBalance(value: unknown): string {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  if (trimmed.length > 256 || !/^[A-Za-z0-9_:,.\s-]+$/.test(trimmed)) {
    throw new Error("Invalid realm balance specification");
  }
  return trimmed;
}

function cleanExtraRemotes(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const item of values) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    if (trimmed.length > 265 || !/^[A-Za-z0-9_.:[\]-]+$/.test(trimmed)) {
      throw new Error("Invalid extra remote endpoint");
    }
    out.push(trimmed);
  }
  return out;
}

export function buildPortForwardSpec(input: {
  ruleId: number;
  tool: unknown;
  protocol?: unknown;
  listenPort: number;
  targetHost: unknown;
  targetPort: number;
  extraRemotes?: string[];
  balance?: unknown;
  bindIp?: unknown;
  interfaceName?: unknown;
  proxyProtocolReceive?: boolean;
  proxyProtocolSend?: boolean;
  proxyProtocolVersion?: number;
  rateLimitMbps?: number;
  tcpFastOpen?: boolean;
  zeroCopy?: boolean;
  listenTransport?: unknown;
  remoteTransport?: unknown;
}): PortForwardSpec {
  const listenPort = Math.max(0, Math.min(65535, Math.floor(Number(input.listenPort) || 0)));
  const targetPort = Math.max(0, Math.min(65535, Math.floor(Number(input.targetPort) || 0)));
  const rateLimitMbps = Math.max(0, Math.round(Number(input.rateLimitMbps) || 0));
  const proxyProtocolVersion = Number(input.proxyProtocolVersion) === 1 ? 1 : 2;
  const listenTransport = cleanRealmTransport(input.listenTransport);
  const remoteTransport = cleanRealmTransport(input.remoteTransport);
  const extraRemotes = cleanExtraRemotes(input.extraRemotes);
  const balance = extraRemotes.length > 0 ? cleanRealmBalance(input.balance) : "";
  const spec: PortForwardSpec = {
    ruleId: Math.max(0, Math.floor(Number(input.ruleId) || 0)),
    tool: normalizePortForwardTool(input.tool),
    protocol: normalizeForwardRuleProtocol(input.protocol, "both"),
    listenPort,
    targetHost: cleanTargetHost(input.targetHost),
    targetPort,
    ...(extraRemotes.length > 0 ? { extraRemotes } : {}),
    ...(balance ? { balance } : {}),
    bindIp: cleanTargetHost(input.bindIp || ""),
    interfaceName: cleanInterfaceName(input.interfaceName),
    proxyProtocolReceive: !!input.proxyProtocolReceive,
    proxyProtocolSend: !!input.proxyProtocolSend,
    proxyProtocolVersion,
    rateLimitMbps,
    tcpFastOpen: !!input.tcpFastOpen,
    zeroCopy: !!input.zeroCopy,
    ...(listenTransport ? { listenTransport } : {}),
    ...(remoteTransport ? { remoteTransport } : {}),
  };
  return spec;
}

const FORBIDDEN_ACTION_SHELL_KEYS = [
  "preCommands",
  "commands",
  "postCommands",
  "removalCommands",
  "removalToken",
  "rollbackCommands",
  "svcName",
  "svcNameExtra",
  "unit",
  "unitExtra",
  "validateCommand",
  "pluginId",
  "fxp",
  "wireGuard",
  "requiresMimicEnvironment",
] as const;

export function sanitizeStructuredAgentAction<T extends Record<string, any>>(action: T): T {
  const cleaned: Record<string, any> = { ...action };
  for (const key of FORBIDDEN_ACTION_SHELL_KEYS) {
    delete cleaned[key];
  }
  if (Array.isArray(cleaned.managedConfigs)) {
    cleaned.managedConfigs = cleaned.managedConfigs
      .filter((cfg: any) => cfg && typeof cfg.path === "string" && (
        cfg.path.startsWith("/etc/justforward/runtime/") || cfg.path.startsWith("/etc/justforward/realm/")
      ))
      .map((cfg: any) => {
        const { validateCommand: _drop, ...safeCfg } = cfg;
        return {
          ...safeCfg,
          mode: 0o600,
        };
      });
  }
  return cleaned as T;
}
