import crypto from "node:crypto";
import path from "node:path";
import type { Request, Response, CookieOptions } from "express";
import { COOKIE_NAME, TEN_DAYS_MS } from "../../shared/const";
import { ENV } from "../env";
import { isProxyTrustedForRequest } from "../trustProxy";

type CookieRequest = Partial<Pick<Request, "headers" | "protocol" | "secure" | "app" | "ips" | "socket" | "cookies">> & {
  get?: (name: string) => string | undefined;
};

function firstHeaderValue(value: unknown): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw ?? "").split(",")[0]?.trim() || "";
}

function normalizeAuthorityHost(rawHost: string, isHttps: boolean): string {
  const host = rawHost.trim().toLowerCase();
  if (!host || /[\s/?#\\@]/.test(host)) return "";
  if (isHttps && host.endsWith(":443")) {
    return host.slice(0, -4);
  }
  if (!isHttps && host.endsWith(":80")) {
    return host.slice(0, -3);
  }
  return host;
}

export function resolveCookieAuthority(req?: CookieRequest): string {
  const trustedProxy = Boolean(req && isProxyTrustedForRequest(req as Pick<Request, "app" | "ips" | "socket">));
  const forwardedProto = trustedProxy ? firstHeaderValue(req?.headers?.["x-forwarded-proto"]).toLowerCase() : "";
  const isHttps = req?.secure === true || req?.protocol === "https" || forwardedProto === "https";

  let rawHost = "";
  if (trustedProxy) {
    const forwardedHost = firstHeaderValue(req?.headers?.["x-forwarded-host"]);
    if (forwardedHost) {
      const hasPort = /^\[[^\]]+\]:\d+$/.test(forwardedHost) || /^[^:]+:\d+$/.test(forwardedHost);
      const forwardedPort = firstHeaderValue(req?.headers?.["x-forwarded-port"]);
      const validPort = /^\d{1,5}$/.test(forwardedPort) && Number(forwardedPort) >= 1 && Number(forwardedPort) <= 65535
        ? forwardedPort
        : "";
      const isDefaultPort = (isHttps && validPort === "443") || (!isHttps && validPort === "80");
      rawHost = !hasPort && validPort && !isDefaultPort ? `${forwardedHost}:${validPort}` : forwardedHost;
    }
  }
  if (!rawHost) {
    rawHost = firstHeaderValue(req?.headers?.host) || (typeof req?.get === "function" ? firstHeaderValue(req.get("host")) : "");
  }

  const normalized = normalizeAuthorityHost(rawHost, isHttps);
  return normalized || `local:${ENV.port || 54321}`;
}

export function getSessionCookieName(req?: CookieRequest): string {
  const dataScope = path.resolve(String(ENV.databaseConfigPath || ENV.sqlitePath || process.cwd()));
  const authority = resolveCookieAuthority(req);
  const hash = crypto
    .createHmac("sha256", ENV.cookieSecret || "justforward-session")
    .update(`${dataScope}|${authority}`)
    .digest("hex")
    .slice(0, 12);
  return `${COOKIE_NAME}_${hash}`;
}

export function resolveRequestSessionCookie(req?: CookieRequest): { token: string; cookieName: string; isLegacy: boolean } | null {
  const cookies = req?.cookies;
  if (!cookies || typeof cookies !== "object") return null;

  const scopedName = getSessionCookieName(req);
  const scopedToken = cookies[scopedName];
  if (typeof scopedToken === "string" && scopedToken.trim()) {
    return { token: scopedToken.trim(), cookieName: scopedName, isLegacy: false };
  }

  const legacyToken = cookies[COOKIE_NAME];
  if (typeof legacyToken === "string" && legacyToken.trim()) {
    return { token: legacyToken.trim(), cookieName: COOKIE_NAME, isLegacy: true };
  }

  return null;
}

export function getSessionCookieOptions(req: Request): CookieOptions {
  // `req.secure`/`req.protocol` already apply Express's configured trust proxy
  // policy. Never trust a client-supplied X-Forwarded-Proto header directly.
  const isSecure = req.secure === true || req.protocol === "https";
  return {
    httpOnly: true,
    secure: isSecure,
    sameSite: "lax",
    maxAge: TEN_DAYS_MS,
    path: "/",
  };
}

export function setSessionCookie(res: Pick<Response, "cookie">, req: Request, token: string): string {
  const scopedName = getSessionCookieName(req);
  res.cookie(scopedName, token, getSessionCookieOptions(req));
  return scopedName;
}

export function clearRequestSessionCookie(res: Pick<Response, "clearCookie">, req: Request, cookieName?: string): void {
  res.clearCookie(cookieName || getSessionCookieName(req), { ...getSessionCookieOptions(req), maxAge: -1 });
}
