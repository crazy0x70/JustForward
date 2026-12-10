import net from "node:net";
import type { Request } from "express";

/**
 * Built-in Express `trust proxy` setting for standard local/Docker reverse
 * proxies (Nginx, Caddy, Traefik, 1Panel). Reverse proxy forwarding headers
 * are handled by the front-end reverse proxy rather than a custom env flag.
 */
export const DEFAULT_TRUST_PROXY = "loopback, linklocal, uniquelocal";

/**
 * Normalize a client IP / identifier for auth rate limiting and captcha binding.
 *
 * Accepts string, string[], or unknown; takes the first comma-separated trimmed
 * entry, strips leading `::ffff:` when the remainder is a valid IPv4 address,
 * lowercases the result, and falls back to `"unknown"` when empty.
 */
export function normalizeClientIp(value: unknown): string {
  const raw = Array.isArray(value) ? value[0] : value;
  const text = String(raw ?? "").split(",")[0]?.trim() || "";
  if (!text) return "unknown";
  const stripped = /^::ffff:/i.test(text) && net.isIPv4(text.slice(7)) ? text.slice(7) : text;
  return stripped.toLowerCase();
}

function normalizeCandidateIp(value: unknown): string {
  const ip = normalizeClientIp(value);
  return ip !== "unknown" && net.isIP(ip) ? ip : "";
}

function isPrivateOrLoopbackAddress(address: string | undefined | null): boolean {
  const ip = normalizeCandidateIp(address);
  if (!ip) return false;
  if (ip === "::1" || ip.startsWith("127.")) return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("169.254.")) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  const lower = ip.toLowerCase();
  return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
}

function settingAllowsPrivateFallback(setting: unknown): boolean {
  const items = Array.isArray(setting)
    ? setting
    : typeof setting === "string"
      ? setting.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean)
      : [];
  return items.some((item) => item === "loopback" || item === "linklocal" || item === "uniquelocal");
}

function settingExplicitlyMatchesIp(setting: unknown, remoteIp: string): boolean {
  if (!remoteIp) return false;
  const items = Array.isArray(setting)
    ? setting
    : typeof setting === "string"
      ? setting.split(",").map((item) => item.trim()).filter(Boolean)
      : [];
  return items.some((item) => normalizeCandidateIp(item) === remoteIp);
}

export function isProxyTrustedForRequest(req: Pick<Request, "app" | "ips" | "socket">): boolean {
  const setting = req.app?.get?.("trust proxy");
  if (setting === false || setting === 0) return false;
  const trustFn = req.app?.get?.("trust proxy fn");
  const remoteIp = normalizeCandidateIp(req.socket?.remoteAddress);
  if (typeof trustFn === "function") {
    return Boolean(remoteIp && trustFn(remoteIp, 0));
  }
  if (setting === true || (typeof setting === "number" && setting > 0)) return true;
  if (Array.isArray(req.ips) && req.ips.length > 0) return true;
  if (settingExplicitlyMatchesIp(setting, remoteIp)) return true;
  if (settingAllowsPrivateFallback(setting)) return isPrivateOrLoopbackAddress(remoteIp);
  return false;
}

/**
 * Extract the effective client IP for auth/rate-limiting/logging.
 * When a standard local/Docker reverse proxy is trusted:
 *   X-Real-IP -> req.ip -> socket.remoteAddress.
 * Otherwise: req.ip -> socket.remoteAddress.
 */
export function getClientIp(req: {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  ips?: string[];
  socket?: { remoteAddress?: string };
  app?: { get?: (key: string) => unknown };
}): string {
  if (isProxyTrustedForRequest(req as Pick<Request, "app" | "ips" | "socket">)) {
    const realIp = normalizeCandidateIp(req.headers?.["x-real-ip"]);
    if (realIp) return realIp;
  }
  const expressIp = normalizeCandidateIp(req.ip);
  if (expressIp) return expressIp;
  const remoteIp = normalizeCandidateIp(req.socket?.remoteAddress);
  if (remoteIp) return remoteIp;
  return req.ip || req.socket?.remoteAddress || "unknown";
}
