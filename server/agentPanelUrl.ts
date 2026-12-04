import type { Request } from "express";
import * as db from "./db";
import { ENV } from "./env";
import { getPublicBackendPort, getPublicWebPort } from "./backendListener";

function firstHeaderValue(value: unknown) {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw || "").split(",")[0].trim();
}

export function normalizePanelUrl(value: string) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return "";
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

export async function getConfiguredPanelUrl(): Promise<string> {
  const configured = normalizePanelUrl((await db.getSetting("panelPublicUrl")) || "");
  return configured && /^https?:\/\//i.test(configured) ? configured : "";
}

function forwardedProto(req: Request) {
  const proto = firstHeaderValue(req.headers["x-forwarded-proto"]).toLowerCase();
  if (proto === "http" || proto === "https") return proto;
  return req.protocol === "https" ? "https" : "http";
}

function forwardedHost(req: Request) {
  const host = firstHeaderValue(req.headers["x-forwarded-host"]) || req.get("host") || "";
  if (!host || /[\s/?#\\@]/.test(host)) return "";
  return host;
}

function forwardedPrefix(req: Request) {
  const prefix = firstHeaderValue(req.headers["x-forwarded-prefix"]);
  if (!prefix || prefix === "/") return "";
  if (!prefix.startsWith("/") || /[?#\\\s]/.test(prefix)) return "";
  try {
    const segments = decodeURIComponent(prefix).split("/");
    if (segments.some((segment) => segment === "." || segment === "..")) return "";
  } catch {
    return "";
  }
  return prefix.replace(/\/+$/, "");
}

export function resolveRequestPanelUrl(req: Request, configuredPanelUrl = "", backendPortOverride = 0): string {
  const configured = normalizePanelUrl(configuredPanelUrl);
  if (configured) return configured;

  const proto = forwardedProto(req);
  const host = forwardedHost(req);
  if (!host) return "";

  const forwardedPort = firstHeaderValue(req.headers["x-forwarded-port"]);
  const validForwardedPort = /^\d{1,5}$/.test(forwardedPort) && Number(forwardedPort) > 0 && Number(forwardedPort) <= 65535
    ? forwardedPort
    : "";
  const hasPort = /^\[[^\]]+\]:\d+$/.test(host) || /^[^:]+:\d+$/.test(host);
  const defaultPort = (proto === "https" && validForwardedPort === "443") || (proto === "http" && validForwardedPort === "80");
  const hostWithPort = !hasPort && validForwardedPort && !defaultPort ? `${host}:${validForwardedPort}` : host;
  try {
    const url = new URL(`${proto}://${hostWithPort}`);
    url.pathname = forwardedPrefix(req) || "/";
    if (Number.isInteger(backendPortOverride) && backendPortOverride >= 1 && backendPortOverride <= 65535) {
      const isOverrideDefault = (url.protocol === "http:" && backendPortOverride === 80)
        || (url.protocol === "https:" && backendPortOverride === 443);
      url.port = isOverrideDefault ? "" : String(backendPortOverride);
    }
    return normalizePanelUrl(url.toString());
  } catch {
    return "";
  }
}

function isReverseProxiedOrHttpsRequest(req: Request): boolean {
  if (forwardedProto(req) === "https") return true;
  return Boolean(
    firstHeaderValue(req.headers["x-forwarded-proto"])
    || firstHeaderValue(req.headers["x-forwarded-host"])
    || firstHeaderValue(req.headers["x-forwarded-port"]),
  );
}

export function resolvePanelUrlFromRequest(req: Request, configuredPanelUrl = ""): string {
  const configured = normalizePanelUrl(configuredPanelUrl);
  if (configured) return configured;
  const publicBackendPort = getPublicBackendPort();
  const publicWebPort = getPublicWebPort(req);
  const proxiedOrHttps = isReverseProxiedOrHttpsRequest(req);
  const shouldOverridePort = !proxiedOrHttps || ENV.publicBackendPort > 0;
  const overridePort = shouldOverridePort && publicBackendPort > 0 && publicBackendPort !== publicWebPort
    ? publicBackendPort
    : 0;
  return resolveRequestPanelUrl(req, "", overridePort);
}

export async function resolvePanelUrl(req: Request, _host?: unknown): Promise<string> {
  return resolvePanelUrlFromRequest(req, await getConfiguredPanelUrl());
}

export async function resolveAgentAdvertisedPanelUrl(_host?: unknown): Promise<string> {
  return getConfiguredPanelUrl();
}
