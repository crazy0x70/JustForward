import crypto from "crypto";
import { normalizeForwardRuleProtocol } from "@shared/forwardTypes";

export const GOST_MUX_KEEPALIVE_METADATA = {
  "mux.keepaliveInterval": "15s",
  "mux.keepaliveTimeout": "45s",
} as const;

export function isGostMuxTransport(mode: unknown): boolean {
  const normalized = String(mode || "").trim().toLowerCase();
  return normalized === "mtls" || normalized === "mwss" || normalized === "mtcp" || normalized === "mws";
}

export function gostMuxKeepaliveMetadata(mode: unknown): Record<string, string> | undefined {
  return isGostMuxTransport(mode) ? { ...GOST_MUX_KEEPALIVE_METADATA } : undefined;
}

export function gostTunnelHandlerMetadata(base?: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(base || {}),
    "chain.strict": true,
  };
}

type GostAuth = {
  username: string;
  password: string;
};

type GostComponent = {
  type: "forward" | "relay";
  auth?: GostAuth;
  metadata?: Record<string, unknown>;
};

function relayComponent(username: string, passwordSeed: string, mode?: unknown): GostComponent {
  return {
    type: "relay",
    auth: {
      username,
      password: crypto.createHash("sha256").update(passwordSeed).digest("hex"),
    },
    metadata: {
      nodelay: true,
      ...(gostMuxKeepaliveMetadata(mode) || {}),
    },
  };
}

export function planGostTunnelHopRelay(input: {
  tunnelId: number;
  secretSeed: string;
  mode?: unknown;
}): GostComponent {
  const tunnelId = Math.max(0, Math.trunc(Number(input.tunnelId) || 0));
  return relayComponent(
    `jf-hop-${tunnelId}`,
    `justforward-gost-hop-relay:v1|${String(input.secretSeed || "")}|${tunnelId}`,
    input.mode,
  );
}

export type GostTunnelRuleProtocolPlan = {
  protocol: "tcp" | "udp" | "both";
  entryNeedsTarget: boolean;
  chainConnector: GostComponent;
  exitHandler: GostComponent;
  exitTargetDialType: "tcp" | "udp" | null;
};

export function planGostTunnelExitRelay(input: {
  tunnelId: number;
  secretSeed: string;
  mode?: unknown;
}): GostComponent {
  const tunnelId = Math.max(0, Math.trunc(Number(input.tunnelId) || 0));
  return relayComponent(
    `jf-exit-${tunnelId}`,
    `justforward-gost-exit-relay:v1|${String(input.secretSeed || "")}|${tunnelId}`,
    input.mode,
  );
}

export function planGostTunnelRuleProtocol(input: {
  protocol: unknown;
  tunnelId: number;
  ruleId: number;
  secretSeed: string;
  mode?: unknown;
}): GostTunnelRuleProtocolPlan {
  const protocol = normalizeForwardRuleProtocol(input.protocol, "tcp");
  const tunnelId = Math.max(0, Math.trunc(Number(input.tunnelId) || 0));
  const component = planGostTunnelExitRelay({ tunnelId, secretSeed: input.secretSeed, mode: input.mode });

  return {
    protocol,
    entryNeedsTarget: true,
    chainConnector: component,
    exitHandler: component,
    exitTargetDialType: null,
  };
}
