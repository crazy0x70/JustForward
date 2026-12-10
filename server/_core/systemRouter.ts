import type { Request } from "express";
import { TRPCError } from "@trpc/server";
import { router, publicProcedure, protectedProcedure, adminProcedure } from "./trpc";
import { z } from "zod";
import { ADMIN_VISIT_CHECK_INTERVAL_MS } from "../../shared/visitChecks";
import { AUTH_CAPTCHA_PROVIDERS } from "../../shared/authCaptcha";
import * as db from "../db";
import { ENV } from "../env";
import { spawn } from "child_process";
import crypto from "crypto";
import fs from "fs";
import net from "net";
import path from "path";
import { clearPanelLogs, formatPanelLogsForExport, getPanelLogPage } from "./panelLogger";
import {
  createPanelBackupEnvelope, decryptMigrationSnapshotBackup, exportMigrationSnapshot, getPanelDataSummary,
  importMigrationSnapshot, pruneMigrationSnapshotForPanelBackup, summarizeMigrationSnapshot,
} from "../migration";
import { resolveAuthCaptchaConfig, toPublicAuthCaptchaConfig } from "../authCaptchaConfig";
import { pushAgentRefresh, requestHostTcping } from "../agentEvents";
import { getConfiguredPanelUrl, normalizePanelUrl } from "../agentPanelUrl";
import { clearPanelUrlRollout, dismissPanelUrlRolloutAlert, getPanelUrlRolloutStatus, startPanelUrlRollout, type PanelUrlRolloutSummary } from "../agentPanelUrlRollout";
import { invalidateAgentDesiredStateCache } from "../agentHeartbeatRoute";
import { dashboardSummaries, operationsSummaries } from "../backgroundSummaryCache";
import { displayQueries } from "../displayQueryCache";
import { clearLinkAccessScopeCache } from "../linkAccessView";
import { clearAllHostOccupiedPorts } from "../hostOccupiedPorts";
import { invalidateAgentAuthTokenCandidates } from "../repositories/tokenRepository";
import {
  canManageListenPorts, getActiveDedicatedBackendPort, getBackendPortManagement, getPublicBackendPort,
  getPublicWebPort, getWebPortManagement, isDockerRuntime, syncBackendListener,
} from "../backendListener";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { canRunDockerSelfUpgrade, installDockerPanelOverlayFromRegistry } from "../dockerSelfUpgrade";
import { defaultSqlitePath, type DatabaseConfig } from "../dbRuntime";
import { getDatabaseSwitchJob, getDatabaseSwitchStatus, startDatabaseSwitch, testDatabaseSwitchTarget } from "../databaseSwitch";
import { FORWARD_TYPES, TUNNEL_PROTOCOLS, normalizeForwardProtocolSettings } from "../../shared/forwardTypes";
import { isValidBrandLogoValue } from "../../shared/avatar";
import { AGENT_VERSION, APP_VERSION, isReleaseSemver } from "../../shared/versions";
import {
  buildDockerComposePanelCommand, CNB_REPO_URL, dockerImageCandidatesForVersion, GITHUB_REPO_URL,
  orderedReleaseSources, releaseDownloadCandidates, type ReleaseSourceId,
} from "../../shared/releaseSources";

export { AGENT_VERSION, APP_VERSION } from "../../shared/versions";

export const REPO_URL = GITHUB_REPO_URL;
const UPGRADE_ASSETS_PENDING_EXIT_CODE = 12;
const DEFAULT_DOCKER_IMAGE = "ghcr.io/crazy0x70/justforward:latest";

const forwardProtocolSettingsSchema = z.object(
  Object.fromEntries([...FORWARD_TYPES, ...TUNNEL_PROTOCOLS].map((key) => [key, z.boolean().optional()])) as Record<
    typeof FORWARD_TYPES[number] | typeof TUNNEL_PROTOCOLS[number],
    z.ZodOptional<z.ZodBoolean>
  >,
);
const panelLogLevelSchema = z.enum(["all", "log", "info", "warn", "error"]);
const logPageInputSchema = z.object({
  level: panelLogLevelSchema.default("all"),
  limit: z.number().int().min(1).max(500).default(200),
  offset: z.number().int().min(0).default(0),
  all: z.boolean().optional(),
});
const sqlDatabaseConfigInput = (label: string, defaultPort: number) => z.object({
  host: z.string().trim().min(1, `请输入 ${label} 地址`),
  port: z.coerce.number().int().min(1).max(65535).default(defaultPort),
  user: z.string().trim().min(1, `请输入 ${label} 用户名`),
  password: z.string().default(""),
  database: z.string().trim().min(1, "请输入数据库名"),
  ssl: z.boolean().default(false),
});
const databaseConfigInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sqlite"), sqlite: z.object({ path: z.string().trim().min(1).default(defaultSqlitePath()) }) }),
  z.object({ type: z.literal("mysql"), mysql: sqlDatabaseConfigInput("MySQL", 3306) }),
  z.object({ type: z.literal("postgresql"), postgresql: sqlDatabaseConfigInput("PostgreSQL", 5432) }),
]);

function maskSecretValue(value: string | null | undefined) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (text.length <= 8) return `${text.slice(0, 2)}${"*".repeat(Math.max(4, text.length - 2))}`;
  return `${text.slice(0, 4)}${"*".repeat(Math.min(12, Math.max(4, text.length - 8)))}${text.slice(-4)}`;
}

const isUpdateAutoCheckEnabled = (all: Record<string, string | null | undefined>) => all.updateAutoCheckEnabled !== "false";

function panelManualUpgradeCommand() {
  return buildDockerComposePanelCommand();
}

const GITHUB_API_FETCH_TIMEOUT_MS = 4_500;
const GITHUB_WEB_FETCH_TIMEOUT_MS = 5_000;
const GITHUB_ASSET_PROBE_TIMEOUT_MS = 4_000;
const REGISTRY_FETCH_TIMEOUT_MS = 6_000;
const RELEASE_SOURCE_PROBE_TTL_MS = 5 * 60 * 1000;
const RELEASE_SOURCE_PROBE_TIMEOUT_MS = 3_000;
const noCacheHeaders = (extra?: Record<string, string>) => ({
  "Cache-Control": "no-cache",
  "Pragma": "no-cache",
  "User-Agent": `JustForward/${APP_VERSION}`,
  ...extra,
});
const noCacheUrl = (url: string) => `${url}${url.includes("?") ? "&" : "?"}_=${Date.now()}`;
const normalizeVersion = (version: string | null | undefined) => String(version || "").trim().replace(/^v/i, "");

type UpdateInfo = {
  currentVersion: string; latestVersion: string | null; hasUpdate: boolean;
  currentAgentVersion: string; latestAgentVersion: string | null; hasAgentUpdate: boolean;
  releaseUrl: string | null; source: "release" | "tag" | "main" | null; mirror?: ReleaseSourceId;
  publishedAt: string | null; checkedAt: string; deployable?: boolean; artifactVersion?: string | null;
  pendingReason?: string | null; error?: string;
};
type GithubReleaseInfo = { tag_name?: string; html_url?: string; published_at?: string; prerelease?: boolean; draft?: boolean; assets?: Array<{ name?: string; state?: string; size?: number }> };
type UpgradeJob = { status: "idle" | "running" | "success" | "error" | "waiting_assets"; mode: "upgrade" | null; startedAt: string | null; finishedAt: string | null; targetVersion: string | null; logs: string[]; error: string | null };

let lastUpdateInfo: UpdateInfo | null = null;
let updateCheckInFlight: Promise<UpdateInfo> | null = null;
let cachedReleaseSourceProbe: { source: ReleaseSourceId; checkedAt: number } | null = null;
let upgradeJob: UpgradeJob = { status: "idle", mode: null, startedAt: null, finishedAt: null, targetVersion: null, logs: [], error: null };

function compareVersions(a: string, b: string) {
  const split = (raw: string) => {
    const norm = normalizeVersion(raw);
    const idx = norm.indexOf("-");
    return { core: (idx >= 0 ? norm.slice(0, idx) : norm).split(".").map((x) => Number.parseInt(x, 10) || 0), pre: idx >= 0 ? norm.slice(idx + 1) : "" };
  };
  const va = split(a), vb = split(b);
  for (let i = 0; i < Math.max(va.core.length, vb.core.length); i++) {
    const diff = (va.core[i] || 0) - (vb.core[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (!va.pre && !vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  return va.pre.localeCompare(vb.pre, undefined, { numeric: true });
}

export async function probePreferredReleaseSource(options?: { force?: boolean }): Promise<ReleaseSourceId> {
  if (!options?.force && cachedReleaseSourceProbe && Date.now() - cachedReleaseSourceProbe.checkedAt < RELEASE_SOURCE_PROBE_TTL_MS) {
    return cachedReleaseSourceProbe.source;
  }
  const githubCtrl = new AbortController(), cnbCtrl = new AbortController();
  const probeLeg = async (source: ReleaseSourceId, url: string, init: RequestInit, own: AbortController, other: AbortController): Promise<ReleaseSourceId> => {
    const timer = setTimeout(() => own.abort(), RELEASE_SOURCE_PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...init, redirect: "manual", cache: "no-store", signal: own.signal });
      const ct = String(res.headers.get("content-type") || "").toLowerCase();
      void res.body?.cancel?.().catch(() => {});
      if (res.status < 200 || res.status >= 400) throw new Error(`${source} probe HTTP ${res.status}`);
      if (source === "cnb" && ct.includes("text/html")) throw new Error("cnb probe returned HTML");
      other.abort();
      return source;
    } finally { clearTimeout(timer); }
  };
  try {
    const winner = await Promise.any([
      probeLeg("github", `${REPO_URL}/releases/latest`, { method: "HEAD", headers: noCacheHeaders() }, githubCtrl, cnbCtrl),
      probeLeg("cnb", `${CNB_REPO_URL}/-/releases`, { method: "GET", headers: noCacheHeaders({ Accept: "application/json" }) }, cnbCtrl, githubCtrl),
    ]);
    cachedReleaseSourceProbe = { source: winner, checkedAt: Date.now() };
    return winner;
  } catch { return "github"; }
}

function githubRepoParts(repoUrl: string) {
  const match = repoUrl.match(/github\.com\/([^/]+)\/([^/#?]+)/i);
  if (!match) throw new Error("GitHub 仓库地址格式不正确");
  return { owner: match[1], repo: match[2].replace(/\.git$/i, "") };
}

async function fetchNoCache(url: string, options?: { timeoutMs?: number; accept?: string; appendNoCache?: boolean }) {
  const targetUrl = options?.appendNoCache === false ? url : noCacheUrl(url);
  const res = await fetch(targetUrl, {
    cache: "no-store",
    signal: AbortSignal.timeout(options?.timeoutMs ?? GITHUB_WEB_FETCH_TIMEOUT_MS),
    headers: noCacheHeaders(options?.accept ? { Accept: options.accept } : undefined),
  });
  if (!res.ok) throw new Error(`HTTP 请求失败：${res.status} ${res.statusText}`);
  return res;
}

const fetchJsonNoCache = <T>(url: string, options?: { timeoutMs?: number; accept?: string }) =>
  fetchNoCache(url, { ...options, accept: options?.accept || "application/vnd.github+json" }).then((r) => r.json() as Promise<T>);

async function fetchTextNoCache(url: string, validate?: (text: string) => boolean, options?: { timeoutMs?: number; accept?: string; appendNoCache?: boolean }) {
  const text = await (await fetchNoCache(url, options)).text();
  if (validate && !validate(text)) throw new Error("返回内容格式不正确");
  return text;
}

function decodeTag(raw: string) {
  try { return decodeURIComponent(raw).trim(); } catch { return raw.trim(); }
}

function extractReleaseTagFromUrl(value: string | null | undefined) {
  const match = String(value || "").trim().match(/\/releases\/tag\/([^/?#"'<\s]+)/i);
  return match?.[1] ? decodeTag(match[1]) : "";
}

function extractReleaseTagFromHtml(html: string, owner: string, repo: string) {
  const canonicalMatch = html.match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']+)["']/i)
    || html.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']canonical["']/i);
  const canonicalTag = extractReleaseTagFromUrl(canonicalMatch?.[1]);
  if (isReleaseSemver(canonicalTag)) return canonicalTag;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const match of html.matchAll(new RegExp(`/${esc(owner)}/${esc(repo)}/releases/tag/([^"'?#<\\s]+)`, "gi"))) {
    const tag = decodeTag(match[1] || "");
    if (isReleaseSemver(tag)) return tag;
  }
  return "";
}

function parseLatestReleaseFromAtom(xml: string, repoUrl: string): GithubReleaseInfo | null {
  const baseRepoUrl = repoUrl.replace(/\/+$/, "");
  let firstPreRelease: GithubReleaseInfo | null = null;
  for (const match of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const body = match[1] || "";
    const linkMatch = body.match(/<link\b[^>]*\bhref=["']([^"']*\/releases\/tag\/[^"']+)["']/i);
    let tag = extractReleaseTagFromUrl(linkMatch?.[1]);
    if (!tag) {
      const idMatch = body.match(/<id>\s*tag:github\.com,\d+:Repository\/\d+\/([^<\s]+)\s*<\/id>/i);
      if (idMatch?.[1]) tag = decodeTag(idMatch[1]);
    }
    if (!isReleaseSemver(tag)) continue;
    const normalized = normalizeVersion(tag);
    const updatedMatch = body.match(/<(?:updated|published)>([^<]+)<\/(?:updated|published)>/i);
    const release: GithubReleaseInfo = {
      tag_name: tag, html_url: `${baseRepoUrl}/releases/tag/${encodeURIComponent(tag)}`,
      published_at: updatedMatch?.[1]?.trim() || undefined, prerelease: normalized.includes("-"), draft: false,
    };
    if (!normalized.includes("-")) return release;
    if (!firstPreRelease) firstPreRelease = release;
  }
  return firstPreRelease;
}

async function fetchGithubLatestReleaseViaWeb(repoUrl: string, options?: { timeoutMs?: number }): Promise<GithubReleaseInfo | null> {
  const { owner, repo } = githubRepoParts(repoUrl);
  const baseRepoUrl = `https://github.com/${owner}/${repo}`;
  const timeoutMs = options?.timeoutMs ?? GITHUB_WEB_FETCH_TIMEOUT_MS;
  const makeWebRelease = (tag: string): GithubReleaseInfo => ({ tag_name: tag, html_url: `${baseRepoUrl}/releases/tag/${encodeURIComponent(tag)}`, draft: false });
  let lastError: unknown = null;
  try {
    const res = await fetch(`${baseRepoUrl}/releases/latest`, {
      redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(timeoutMs),
      headers: noCacheHeaders({ Accept: "text/html,application/xhtml+xml" }),
    });
    const locationTag = extractReleaseTagFromUrl(res.headers.get("location"));
    if (isReleaseSemver(locationTag)) { void res.body?.cancel?.().catch(() => {}); return makeWebRelease(locationTag); }
    const responseUrlTag = extractReleaseTagFromUrl(res.url);
    if (res.ok && isReleaseSemver(responseUrlTag)) { void res.body?.cancel?.().catch(() => {}); return makeWebRelease(responseUrlTag); }
    if (res.ok) {
      const htmlTag = extractReleaseTagFromHtml(await res.text(), owner, repo);
      if (isReleaseSemver(htmlTag)) return makeWebRelease(htmlTag);
    } else {
      void res.body?.cancel?.().catch(() => {});
      lastError = new Error(`GitHub Web Release 请求失败：${res.status} ${res.statusText}`);
    }
  } catch (error) { lastError = error; }

  try {
    const xml = await fetchTextNoCache(`${baseRepoUrl}/releases.atom`, (t) => /<entry\b/i.test(t), {
      timeoutMs, accept: "application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8", appendNoCache: false,
    });
    const atomRelease = parseLatestReleaseFromAtom(xml, baseRepoUrl);
    if (atomRelease) return atomRelease;
  } catch (error) { lastError = error; }

  if (lastError) throw lastError instanceof Error ? lastError : new Error("GitHub Web Release 请求失败");
  return null;
}

const releaseSemver = (release: GithubReleaseInfo) => { const v = normalizeVersion(release.tag_name || ""); return isReleaseSemver(v) ? v : ""; };
const releaseHasAgentBinaryAssets = (release?: GithubReleaseInfo | null) => Boolean(release && Array.isArray(release.assets)
  && release.assets.some((a) => ["justforward-agent-linux-amd64", "justforward-agent-linux-arm64"].includes(String(a?.name || "").trim())));
const isExistingReleaseAssetStatus = (status: number) => status === 200 || status === 206 || status === 302;

async function fetchReleaseAgentVersion(panelVersion: string, preferredSource?: ReleaseSourceId | null, release?: GithubReleaseInfo | null) {
  const normalized = normalizeVersion(panelVersion);
  if (!isReleaseSemver(normalized)) return "";
  if (releaseHasAgentBinaryAssets(release)) return normalized;
  if (release && Array.isArray(release.assets)) return "";
  const candidates = releaseDownloadCandidates(`${REPO_URL}/releases/download/v${normalized}/justforward-agent-linux-amd64`, preferredSource);
  for (const candidate of candidates) {
    let headStatus = 0;
    try {
      const headRes = await fetch(candidate, { method: "HEAD", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(GITHUB_ASSET_PROBE_TIMEOUT_MS), headers: noCacheHeaders() });
      headStatus = headRes.status;
      void headRes.body?.cancel?.().catch(() => {});
      if (isExistingReleaseAssetStatus(headStatus)) return normalized;
    } catch { /* Fall back to 1-byte Range GET below. */ }
    if (headStatus === 404) continue;
    try {
      const getRes = await fetch(candidate, { method: "GET", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(GITHUB_ASSET_PROBE_TIMEOUT_MS), headers: noCacheHeaders({ Range: "bytes=0-0" }) });
      void getRes.body?.cancel?.().catch(() => {});
      if (isExistingReleaseAssetStatus(getRes.status)) return normalized;
    } catch { /* Try next candidate. */ }
  }
  return "";
}

const dockerImageReference = () => String(process.env.JUSTFORWARD_IMAGE || DEFAULT_DOCKER_IMAGE).trim() || DEFAULT_DOCKER_IMAGE;

export function dockerImageReferenceForVersion(version: string) {
  const withoutDigest = (String(process.env.JUSTFORWARD_IMAGE || "").trim() || DEFAULT_DOCKER_IMAGE).replace(/^https?:\/\//i, "").trim().split("@")[0];
  const lastColon = withoutDigest.lastIndexOf(":");
  const baseImage = lastColon > withoutDigest.lastIndexOf("/") ? withoutDigest.slice(0, lastColon) : withoutDigest;
  return `${baseImage}:v${normalizeVersion(version)}`;
}

function parseDockerImageReference(image: string) {
  const value = image.replace(/^https?:\/\//i, "").split("@")[0];
  const slashIndex = value.indexOf("/");
  const registry = slashIndex > 0 ? value.slice(0, slashIndex) : "ghcr.io";
  const rest = slashIndex > 0 ? value.slice(slashIndex + 1) : value;
  const lastColon = rest.lastIndexOf(":");
  const hasTag = lastColon > rest.lastIndexOf("/");
  return { registry, repository: hasTag ? rest.slice(0, lastColon) : rest, tag: hasTag ? rest.slice(lastColon + 1) : "latest" };
}

function parseBearerChallenge(header: string | null) {
  if (!header || !/^Bearer\s+/i.test(header)) return null;
  const params: Record<string, string> = {};
  for (const match of header.matchAll(/(\w+)="([^"]*)"/g)) params[match[1]] = match[2];
  return params.realm ? params : null;
}

async function fetchRegistryJson<T>(url: string, accept: string, scope: string): Promise<T> {
  const headers = noCacheHeaders({ Accept: accept });
  let res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS), headers });
  if (res.status === 401) {
    const challenge = parseBearerChallenge(res.headers.get("www-authenticate"));
    if (challenge?.realm) {
      void res.body?.cancel?.().catch(() => {});
      const tokenUrl = new URL(challenge.realm);
      if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
      tokenUrl.searchParams.set("scope", challenge.scope || scope);
      const tokenRes = await fetch(tokenUrl, { cache: "no-store", signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS), headers: { "User-Agent": `JustForward/${APP_VERSION}` } });
      if (!tokenRes.ok) throw new Error(`Docker 镜像令牌请求失败：${tokenRes.status} ${tokenRes.statusText}`);
      const tokenData = await tokenRes.json() as { token?: string; access_token?: string };
      const token = tokenData.token || tokenData.access_token;
      if (!token) throw new Error("Docker 镜像令牌为空");
      res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS), headers: { ...headers, Authorization: `Bearer ${token}` } });
    }
  }
  if (!res.ok) throw new Error(`Docker 镜像信息请求失败：${res.status} ${res.statusText}`);
  return res.json() as Promise<T>;
}

async function fetchDockerImageVersion(imageRef = dockerImageReference()): Promise<string | null> {
  const image = parseDockerImageReference(imageRef);
  const scope = `repository:${image.repository}:pull`;
  const base = `https://${image.registry}/v2/${image.repository}`;
  const manifestAccept = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
  let imageManifest = await fetchRegistryJson<any>(`${base}/manifests/${encodeURIComponent(image.tag)}`, manifestAccept, scope);
  if (Array.isArray(imageManifest.manifests)) {
    const selected = imageManifest.manifests.find((i: any) => i?.platform?.os === "linux" && i?.platform?.architecture === "amd64")
      || imageManifest.manifests.find((i: any) => i?.platform?.os === "linux") || imageManifest.manifests[0];
    if (!selected?.digest) throw new Error("Docker manifest list 中未找到可用镜像 digest");
    imageManifest = await fetchRegistryJson<any>(`${base}/manifests/${selected.digest}`, manifestAccept, scope);
  }
  const configDigest = imageManifest?.config?.digest;
  if (!configDigest) throw new Error("Docker 镜像配置 digest 为空");
  const config = await fetchRegistryJson<any>(`${base}/blobs/${configDigest}`, "application/vnd.oci.image.config.v1+json, application/vnd.docker.container.image.v1+json, application/json", scope);
  const labels = config?.config?.Labels || config?.container_config?.Labels || {};
  const envList: string[] = Array.isArray(config?.config?.Env) ? config.config.Env : [];
  const envVersion = envList.find((i) => i.startsWith("JUSTFORWARD_IMAGE_VERSION="))?.split("=").slice(1).join("=");
  const labelVersion = labels["org.opencontainers.image.version"] || labels["org.justforward.version"] || labels["io.justforward.version"];
  return normalizeVersion(labelVersion || envVersion || "") || null;
}

async function probeDockerImageCandidates(expectedVersion: string, preferredSource?: ReleaseSourceId | null) {
  const expected = normalizeVersion(expectedVersion);
  const candidates = dockerImageCandidatesForVersion(expected, preferredSource, process.env.JUSTFORWARD_IMAGE);
  let lastMismatch: { imageRef: string; artifactVersion: string | null } | null = null;
  let lastError: any = null;
  for (const imageRef of candidates) {
    try {
      const imageVersion = await fetchDockerImageVersion(imageRef);
      const artifactVersion = imageVersion ? `v${normalizeVersion(imageVersion)}` : null;
      if (imageVersion && compareVersions(imageVersion, expected) >= 0) return { ready: true as const, artifactVersion, expected };
      if (!lastMismatch) lastMismatch = { imageRef, artifactVersion };
    } catch (error: any) { lastError = error; }
  }
  return { ready: false as const, expected, lastMismatch, lastError };
}

async function ensureUpdateDeployable(info: UpdateInfo, preferredSource?: ReleaseSourceId | null): Promise<UpdateInfo> {
  if (!info.latestVersion || !info.hasUpdate) return { ...info, deployable: info.hasUpdate || undefined };
  const probe = await probeDockerImageCandidates(info.latestVersion, info.mirror || preferredSource);
  if (probe.ready) return { ...info, deployable: true, artifactVersion: probe.artifactVersion, pendingReason: null };
  if (probe.lastMismatch) {
    return {
      ...info, deployable: false, artifactVersion: probe.lastMismatch.artifactVersion,
      pendingReason: `已发现新版本 v${probe.expected}，但 Docker 镜像 ${probe.lastMismatch.imageRef}${probe.lastMismatch.artifactVersion ? ` 当前仍是 ${probe.lastMismatch.artifactVersion}` : " 尚未构建完成"}。`,
    };
  }
  return { ...info, deployable: false, artifactVersion: null, pendingReason: `已发现新版本 v${probe.expected}，但暂时无法确认 Docker 镜像是否构建完成：${probe.lastError?.message || "未知错误"}` };
}

async function getPanelAssetsPendingReason(targetVersion: string, operationLabel = "升级", preferredSource?: ReleaseSourceId | null): Promise<string | null> {
  const probe = await probeDockerImageCandidates(targetVersion, preferredSource);
  if (probe.ready) return null;
  if (probe.lastMismatch) {
    return `目标${operationLabel}版本 v${probe.expected} 的 Docker 镜像 ${probe.lastMismatch.imageRef}${probe.lastMismatch.artifactVersion ? ` 当前仍是 ${probe.lastMismatch.artifactVersion}` : " 尚未构建完成"}，请稍后重试。`;
  }
  return `暂时无法确认目标${operationLabel}版本 v${probe.expected} 的 Docker 镜像是否构建完成：${probe.lastError?.message || "未知错误"}`;
}

function makeUpdateInfo(
  latestVersion: string | null | undefined, source: UpdateInfo["source"], checkedAt: string,
  releaseUrl?: string | null, publishedAt?: string | null, latestAgentVersion?: string | null, mirror?: ReleaseSourceId,
): UpdateInfo {
  const normLatest = normalizeVersion(latestVersion || "");
  const normAgent = normalizeVersion(latestAgentVersion || "");
  const hasReleaseAgent = isReleaseSemver(normAgent);
  return {
    currentVersion: APP_VERSION, latestVersion: latestVersion || null,
    hasUpdate: isReleaseSemver(normLatest) && isReleaseSemver(APP_VERSION) && compareVersions(normLatest, APP_VERSION) > 0,
    currentAgentVersion: AGENT_VERSION, latestAgentVersion: hasReleaseAgent ? normAgent : null,
    hasAgentUpdate: hasReleaseAgent && isReleaseSemver(AGENT_VERSION) && compareVersions(normAgent, AGENT_VERSION) > 0,
    releaseUrl: releaseUrl || (latestVersion ? `${REPO_URL}/releases/tag/${latestVersion}` : null),
    source, ...(mirror ? { mirror } : {}), publishedAt: publishedAt || null, checkedAt,
  };
}

async function withLatestAgentVersion(info: UpdateInfo, preferredSource?: ReleaseSourceId | null, release?: GithubReleaseInfo | null): Promise<UpdateInfo> {
  if (info.latestAgentVersion || !info.latestVersion) return info;
  try {
    const normalized = normalizeVersion(await fetchReleaseAgentVersion(info.latestVersion, preferredSource, release) || "");
    const valid = isReleaseSemver(normalized);
    return { ...info, latestAgentVersion: valid ? normalized : null, hasAgentUpdate: valid && isReleaseSemver(AGENT_VERSION) && compareVersions(normalized, AGENT_VERSION) > 0 };
  } catch { return info; }
}

function buildReleaseUpdateCandidate(release: GithubReleaseInfo | null | undefined, checkedAt: string, mirror?: ReleaseSourceId) {
  if (!release || release.draft) return null;
  const panelSemver = releaseSemver(release);
  if (!panelSemver) return null;
  const tag = release.tag_name || `v${panelSemver}`;
  const defaultReleaseUrl = mirror === "cnb" ? `${CNB_REPO_URL}/-/releases/tag/${encodeURIComponent(tag)}` : `${REPO_URL}/releases/tag/${encodeURIComponent(tag)}`;
  return {
    info: makeUpdateInfo(tag, "release", checkedAt, release.html_url || defaultReleaseUrl, release.published_at || null, releaseHasAgentBinaryAssets(release) ? panelSemver : null, mirror),
    release,
  };
}

async function fetchLatestUpdateInfo(options?: { forceProbe?: boolean }): Promise<UpdateInfo> {
  const checkedAt = new Date().toISOString();
  const { owner, repo } = githubRepoParts(REPO_URL);
  const api = `https://api.github.com/repos/${owner}/${repo}`;
  const preferredSource = await probePreferredReleaseSource({ force: options?.forceProbe });
  const errors: string[] = [];

  const finalize = async (info: UpdateInfo, release?: GithubReleaseInfo | null) => {
    const mirror = info.mirror || preferredSource;
    return ensureUpdateDeployable(await withLatestAgentVersion(info, mirror, release), mirror);
  };
  const tryRelease = async (fn: () => Promise<GithubReleaseInfo | null | undefined>, mirror: ReleaseSourceId, fallbackErr: string) => {
    try { return buildReleaseUpdateCandidate(await fn(), checkedAt, mirror); }
    catch (err: any) { errors.push(err?.message || fallbackErr); return null; }
  };

  for (const source of orderedReleaseSources(preferredSource)) {
    if (source === "cnb") {
      const cnb = await tryRelease(async () => {
        const list = await fetchJsonNoCache<GithubReleaseInfo[]>(`${CNB_REPO_URL}/-/releases`, { timeoutMs: GITHUB_API_FETCH_TIMEOUT_MS, accept: "application/json" });
        return Array.isArray(list) ? (list.find((i) => !i?.draft && !i?.prerelease && !!releaseSemver(i)) || list.find((i) => !i?.draft && !!releaseSemver(i)) || null) : null;
      }, "cnb", "CNB Release 检查失败");
      if (cnb) return finalize(cnb.info, cnb.release);
      continue;
    }
    for (const attempt of [
      () => tryRelease(() => fetchJsonNoCache<GithubReleaseInfo>(`${api}/releases/latest`, { timeoutMs: GITHUB_API_FETCH_TIMEOUT_MS }), "github", "GitHub Release 检查失败"),
      () => tryRelease(() => fetchGithubLatestReleaseViaWeb(REPO_URL, { timeoutMs: GITHUB_WEB_FETCH_TIMEOUT_MS }), "github", "GitHub Web Release 检查失败"),
      () => tryRelease(async () => {
        const list = await fetchJsonNoCache<GithubReleaseInfo[]>(`${api}/releases?per_page=15`, { timeoutMs: GITHUB_API_FETCH_TIMEOUT_MS });
        return Array.isArray(list) ? list.find((i) => !i?.draft && !!releaseSemver(i)) : null;
      }, "github", "GitHub Releases 列表检查失败"),
    ]) {
      const candidate = await attempt();
      if (candidate) return finalize(candidate.info, candidate.release);
    }
  }

  try {
    const tags = await fetchJsonNoCache<Array<{ name?: string }>>(`${api}/tags?per_page=50`, { timeoutMs: GITHUB_API_FETCH_TIMEOUT_MS });
    const tagVersion = (Array.isArray(tags) ? tags.map((t) => t.name).filter((n): n is string => !!n && isReleaseSemver(n)).sort((a, b) => compareVersions(b, a)) : [])[0] || null;
    if (tagVersion) return finalize(makeUpdateInfo(tagVersion, "tag", checkedAt, null, null, null, "github"), null);
  } catch (tagError: any) { errors.push(tagError?.message || "GitHub Tag 检查失败"); }

  return { ...makeUpdateInfo(null, null, checkedAt), error: errors[0] || "检查更新失败" };
}

async function getLatestUpdateInfoCached(force = false): Promise<UpdateInfo> {
  if (!force && !isUpdateAutoCheckEnabled({ updateAutoCheckEnabled: await db.getSetting("updateAutoCheckEnabled") })) {
    return lastUpdateInfo || makeUpdateInfo(null, null, new Date().toISOString());
  }
  if (!force && lastUpdateInfo) {
    const checkedAt = new Date(lastUpdateInfo.checkedAt).getTime();
    if (Number.isFinite(checkedAt) && Date.now() - checkedAt < ADMIN_VISIT_CHECK_INTERVAL_MS) return lastUpdateInfo;
  }
  if (!force && updateCheckInFlight) return updateCheckInFlight;
  console.info(`[Update] Checking latest version${force ? " (force)" : ""}`);
  const tracked = fetchLatestUpdateInfo({ forceProbe: force }).then((info) => { lastUpdateInfo = info; return info; })
    .finally(() => { if (updateCheckInFlight === tracked) updateCheckInFlight = null; });
  updateCheckInFlight = tracked;
  return tracked;
}

export async function checkPanelUpdateTask(force = false): Promise<UpdateInfo> {
  return getLatestUpdateInfoCached(!!force);
}

function appendUpgradeLog(line: string) {
  const text = line.trimEnd();
  if (!text) return;
  upgradeJob.logs.push(text);
  if (upgradeJob.logs.length > 300) upgradeJob.logs = upgradeJob.logs.slice(-300);
}

export function normalizeUpgradeCommand(command: string) {
  const trimmed = command.trim();
  if (!trimmed) return "";
  if (/^(?:bash|sh|\/bin\/bash|\/usr\/bin\/bash|\/bin\/sh|\/usr\/bin\/sh)\s+/i.test(trimmed)) return trimmed;
  if (/^(?:"[^"]+\.sh"|'[^']+\.sh'|\S+\.sh)(?:\s+.*)?$/i.test(trimmed)) return `/bin/bash ${trimmed}`;
  return trimmed;
}

function appendManualUpgradeHint() {
  appendUpgradeLog("[JustForward] Automatic upgrade failed. Run the Docker Compose upgrade command in your deployment directory:");
  appendUpgradeLog(`[JustForward] ${panelManualUpgradeCommand()}`);
}

function setUpgradeWaitingForAssets(targetVersion: string, reason: string) {
  const now = new Date().toISOString();
  upgradeJob = {
    status: "waiting_assets", mode: "upgrade", startedAt: now, finishedAt: now, targetVersion,
    logs: [`[JustForward] Current version v${APP_VERSION}`, `[JustForward] Selected target ${targetVersion}`, "[JustForward] Release assets are still building.", `[JustForward] ${reason}`],
    error: reason,
  };
}

const isPanelUpgradeEnabled = () => Boolean(ENV.upgradeCommand.trim()) || canRunDockerSelfUpgrade();

export async function startPanelUpgradeTask(targetVersionInput?: string | null) {
  return withKeyedTaskLock("panel-upgrade-start", async () => {
    const command = normalizeUpgradeCommand(ENV.upgradeCommand);
    const useDockerSelfUpgrade = !command && canRunDockerSelfUpgrade();
    if (!command && !useDockerSelfUpgrade) throw new Error("当前环境未启用自动升级能力，请手动拉取新版本后重启服务");
    if (upgradeJob.status === "running") throw new Error("已有升级任务正在执行");

    const requestedVersion = String(targetVersionInput || "").trim();
    let update = await fetchLatestUpdateInfo({ forceProbe: true });
    if (update.error && lastUpdateInfo) update = lastUpdateInfo;
    lastUpdateInfo = update;
    const targetVersion = update.latestVersion && (!requestedVersion || compareVersions(update.latestVersion, requestedVersion) >= 0)
      ? update.latestVersion : requestedVersion;
    if (!targetVersion) throw new Error("No upgrade target version found");
    if (isReleaseSemver(APP_VERSION) && compareVersions(targetVersion, APP_VERSION) <= 0) throw new Error("Already on the latest version");
    if (update.latestVersion && isReleaseSemver(APP_VERSION) && compareVersions(update.latestVersion, APP_VERSION) > 0 && !update.hasUpdate) {
      const reason = update.pendingReason || "新版本发布资产尚未构建完成，请稍后重试。";
      setUpgradeWaitingForAssets(targetVersion, reason);
      return { success: false, targetVersion, pendingReason: reason };
    }
    const preferredSource = update.mirror || await probePreferredReleaseSource();
    const pendingReason = await getPanelAssetsPendingReason(targetVersion, "升级", preferredSource);
    if (pendingReason) { setUpgradeWaitingForAssets(targetVersion, pendingReason); return { success: false, targetVersion, pendingReason }; }
    console.info(`[Upgrade] Starting panel upgrade current=v${APP_VERSION} target=${targetVersion} mode=${useDockerSelfUpgrade ? "docker-overlay" : "command"}`);

    upgradeJob = {
      status: "running", mode: "upgrade", startedAt: new Date().toISOString(), finishedAt: null, targetVersion, error: null,
      logs: [`[JustForward] Current version v${APP_VERSION}`, `[JustForward] Selected upgrade target ${targetVersion}`, `[JustForward] Starting panel upgrade to ${targetVersion}`],
    };

    if (useDockerSelfUpgrade) {
      const imageCandidates = dockerImageCandidatesForVersion(targetVersion, preferredSource, process.env.JUSTFORWARD_IMAGE);
      void (async () => {
        let lastErr: unknown = null;
        for (let idx = 0; idx < imageCandidates.length; idx += 1) {
          try {
            await installDockerPanelOverlayFromRegistry({ targetVersion, imageRef: imageCandidates[idx], onLog: appendUpgradeLog });
            lastErr = null;
            break;
          } catch (err: unknown) {
            lastErr = err;
            if (idx + 1 < imageCandidates.length) {
              appendUpgradeLog(`[JustForward] Pull from ${imageCandidates[idx]} failed (${err instanceof Error ? err.message : String(err)}); falling back to ${imageCandidates[idx + 1]}`);
            }
          }
        }
        if (lastErr) throw lastErr;
      })().then(() => {
        upgradeJob.status = "success";
        upgradeJob.finishedAt = new Date().toISOString();
        appendUpgradeLog("[JustForward] Panel upgrade completed. Restarting container into the new version.");
        const timer = setTimeout(() => { try { process.kill(process.pid, "SIGTERM"); } catch { process.exit(0); } }, 800);
        timer.unref?.();
      }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        upgradeJob.status = "error";
        upgradeJob.error = message;
        upgradeJob.finishedAt = new Date().toISOString();
        appendUpgradeLog(`[JustForward] Upgrade failed: ${message}`);
        appendManualUpgradeHint();
      });
      return { success: true, targetVersion };
    }

    const child = spawn(command, {
      shell: true, cwd: process.cwd(), windowsHide: true,
      env: { ...process.env, JUSTFORWARD_TARGET_VERSION: targetVersion, JUSTFORWARD_CURRENT_VERSION: APP_VERSION, JUSTFORWARD_REPO_URL: REPO_URL },
    });
    child.stdout?.on("data", (c) => appendUpgradeLog(String(c)));
    child.stderr?.on("data", (c) => appendUpgradeLog(String(c)));
    child.on("error", (err) => {
      upgradeJob.status = "error";
      upgradeJob.error = `${err.message}. Please run 'docker compose pull && docker compose up -d' manually.`;
      upgradeJob.finishedAt = new Date().toISOString();
      appendUpgradeLog(`[JustForward] Upgrade command failed to start: ${err.message}`);
      appendManualUpgradeHint();
    });
    child.on("close", (code) => {
      upgradeJob.finishedAt = new Date().toISOString();
      if (code === 0) {
        upgradeJob.status = "success";
        appendUpgradeLog("[JustForward] Panel upgrade command completed. The service may be restarting.");
      } else if (code === UPGRADE_ASSETS_PENDING_EXIT_CODE) {
        const reason = `v${normalizeVersion(targetVersion)} 的发布资产仍在构建或上传中，请稍后重新检查更新。`;
        upgradeJob.status = "waiting_assets";
        upgradeJob.error = reason;
        appendUpgradeLog(`[JustForward] ${reason}`);
      } else {
        upgradeJob.status = "error";
        upgradeJob.error = `Upgrade command exited with code ${code}. Please run 'docker compose pull && docker compose up -d' manually.`;
        appendUpgradeLog(`[JustForward] Upgrade failed, exit code: ${code}`);
        appendManualUpgradeHint();
      }
    });
    return { success: true, targetVersion };
  });
}

const getDeploymentInfo = () => ({ docker: isDockerRuntime(), dockerSocket: fs.existsSync("/var/run/docker.sock"), manualUpgradeCommand: panelManualUpgradeCommand() });
const parseForwardProtocolSettings = (value: string | null | undefined) => { if (!value) return null; try { return JSON.parse(value) as Record<string, unknown>; } catch { return null; } };
function normalizePort(value: unknown) {
  const port = Math.floor(Number(value));
  if (!Number.isFinite(port) || port < 1 || port > 65535) throw new Error("端口必须是 1-65535 的数字");
  return port;
}
const webPortConfigPath = () => ENV.portConfigPath.trim() || path.resolve(process.cwd(), ".env");
const isTcpPortAvailable = (port: number) => new Promise<boolean>((resolve) => {
  const server = net.createServer();
  server.once("error", () => resolve(false));
  server.listen(port, "0.0.0.0", () => server.close(() => resolve(true)));
});

async function updateEnvFileValue(filePath: string, key: string, value: string | null) {
  const text = await fs.promises.readFile(filePath, "utf8").catch(() => "");
  const lines = text ? text.split(/\r?\n/) : [];
  if (value === null) {
    const filtered = lines.filter((line) => !line.startsWith(`${key}=`));
    const content = filtered.filter((line, i) => line || i < filtered.length - 1).join("\n");
    await fs.promises.writeFile(filePath, content ? `${content}\n` : "", "utf8");
    return;
  }
  let replaced = false;
  const nextLines = lines.map((line) => (line.startsWith(`${key}=`) ? (replaced = true, `${key}=${value}`) : line));
  if (!replaced) nextLines.push(`${key}=${value}`);
  await fs.promises.writeFile(filePath, `${nextLines.filter((line, i) => line || i < nextLines.length - 1).join("\n")}\n`, "utf8");
}

function buildMemberSystemSettings(all: Record<string, string | null>) {
  const captcha = resolveAuthCaptchaConfig(all);
  const siteName = all.siteTitle || "JustForward";
  return {
    repoUrl: REPO_URL, version: APP_VERSION, agentVersion: AGENT_VERSION, siteName, siteTitle: siteName,
    siteLogoDataUrl: all.siteLogoDataUrl || "", authCaptcha: toPublicAuthCaptchaConfig(captcha),
    authCaptchaEnabled: captcha.enabled, authCaptchaMode: captcha.mode, authCaptchaProvider: captcha.provider,
    authTurnstileSiteKey: captcha.turnstileSiteKey,
    forwardProtocols: normalizeForwardProtocolSettings(parseForwardProtocolSettings(all.forwardProtocols)),
    agentEncryption: "aes-256-ctr+hmac-sha256",
  };
}

function buildAdminSystemSettings(all: Record<string, string | null>, req?: Request) {
  const captcha = resolveAuthCaptchaConfig(all);
  const deploymentInfo = getDeploymentInfo();
  const dbType = all.databaseType || (all.postgresqlConfigured === "true" ? "postgresql" : all.mysqlConfigured === "true" ? "mysql" : "sqlite");
  return {
    ...buildMemberSystemSettings(all),
    panelPublicUrl: all.panelPublicUrl ?? "",
    webPort: getPublicWebPort(req), webPortManagement: getWebPortManagement({ req }),
    backendPort: getPublicBackendPort(), backendPortManagement: getBackendPortManagement({ req }),
    authTurnstileSecretKeyConfigured: Boolean(captcha.turnstileSecretKey),
    authTurnstileSecretKeyMasked: maskSecretValue(captcha.turnstileSecretKey),
    allowPrivateRuleTargets: all.allowPrivateRuleTargets === "true",
    sequentialPortAllocation: true,
    updateAutoCheckEnabled: isUpdateAutoCheckEnabled(all),
    database: {
      type: dbType, configured: all.databaseConfigured === "true" || all.mysqlConfigured === "true" || all.postgresqlConfigured === "true",
      mysqlHost: all.mysqlHost ?? "", mysqlDatabase: all.mysqlDatabase ?? "",
      postgresqlHost: all.postgresqlHost ?? "", postgresqlDatabase: all.postgresqlDatabase ?? "",
      sqlitePath: all.sqlitePath ?? "",
    },
    mysql: { configured: all.mysqlConfigured === "true", host: all.mysqlHost ?? "", database: all.mysqlDatabase ?? "" },
    postgresql: { configured: all.postgresqlConfigured === "true", host: all.postgresqlHost ?? "", database: all.postgresqlDatabase ?? "" },
    upgrade: {
      enabled: !!ENV.upgradeCommand.trim(), docker: deploymentInfo.docker, dockerSocket: deploymentInfo.dockerSocket,
      commandConfigured: !!ENV.upgradeCommand.trim(), manualUpgradeCommand: deploymentInfo.manualUpgradeCommand,
      autoCheckEnabled: isUpdateAutoCheckEnabled(all),
    },
  };
}

export const systemRouter = router({
  health: publicProcedure.query(() => ({ status: "ok", timestamp: new Date().toISOString() })),
  publicInfo: publicProcedure.query(async () => {
    const all = await db.getAllSettings();
    return { siteName: all.siteTitle || "JustForward", siteLogoDataUrl: all.siteLogoDataUrl || "", authCaptcha: toPublicAuthCaptchaConfig(resolveAuthCaptchaConfig(all)) };
  }),
  getSettings: protectedProcedure.query(async ({ ctx }) => {
    const all = await db.getAllSettings();
    return ctx.user.role === "admin" ? buildAdminSystemSettings(all, ctx.req) : buildMemberSystemSettings(all);
  }),
  adminSettings: adminProcedure.query(async ({ ctx }) => buildAdminSystemSettings(await db.getAllSettings(), ctx.req)),
  updateSettings: adminProcedure
    .input(z.object({
      panelPublicUrl: z.string().max(256).optional(),
      siteTitle: z.string().trim().max(64).optional(),
      siteLogoDataUrl: z.string().max(150 * 1024).optional(),
      authCaptchaEnabled: z.boolean().optional(),
      authCaptchaProvider: z.enum(AUTH_CAPTCHA_PROVIDERS).optional(),
      authTurnstileSiteKey: z.string().trim().max(256).optional(),
      authTurnstileSecretKey: z.string().trim().max(256).optional(),
      clearAuthTurnstileSecretKey: z.boolean().optional(),
      updateAutoCheckEnabled: z.boolean().optional(),
      allowPrivateRuleTargets: z.boolean().optional(),
      sequentialPortAllocation: z.boolean().optional(),
      forwardProtocols: forwardProtocolSettingsSchema.optional(),
    }))
    .mutation(async ({ input }) => {
      let panelUrlRollout: PanelUrlRolloutSummary | undefined;
      if (input.panelPublicUrl !== undefined) {
        const v = input.panelPublicUrl.trim();
        if (v && !/^https?:\/\//i.test(v)) throw new Error("面板后端地址必须以 http:// 或 https:// 开头");
        const normalized = v ? normalizePanelUrl(v) : "";
        if (v && !normalized) throw new Error("Agent 连接地址格式无效，请填写不包含账号、查询参数或锚点的 http:// 或 https:// 地址");
        const previousPanelUrl = await getConfiguredPanelUrl();
        await db.setSetting("panelPublicUrl", normalized || null);
        console.info(`[Settings] panelPublicUrl ${normalized ? "updated" : "cleared"}`);
        if (normalized && normalized !== previousPanelUrl) panelUrlRollout = await startPanelUrlRollout({ targetPanelUrl: normalized, previousPanelUrl });
        else if (!normalized) clearPanelUrlRollout();
      }
      if (input.siteTitle !== undefined) {
        const title = input.siteTitle.trim();
        await db.setSetting("siteTitle", title || null);
        console.info(`[Settings] site title ${title ? "updated" : "cleared"}`);
      }
      if (input.siteLogoDataUrl !== undefined) {
        const logo = input.siteLogoDataUrl.trim();
        if (!isValidBrandLogoValue(logo)) throw new Error("Logo 格式不支持或超过 100KB");
        await db.setSetting("siteLogoDataUrl", logo || null);
        console.info(`[Settings] site logo ${logo ? "updated" : "cleared"}`);
      }
      const boolSettings: Array<[keyof typeof input, string, string]> = [
        ["authCaptchaEnabled", "authCaptchaEnabled", "authentication captcha"],
        ["updateAutoCheckEnabled", "updateAutoCheckEnabled", "update auto check"],
        ["allowPrivateRuleTargets", "allowPrivateRuleTargets", "allowPrivateRuleTargets"],
      ];
      for (const [key, settingKey, label] of boolSettings) {
        if (input[key] !== undefined) {
          await db.setSetting(settingKey, input[key] ? "true" : "false");
          console.info(`[Settings] ${label}${key === "allowPrivateRuleTargets" ? `=${input[key]}` : input[key] ? " enabled" : " disabled"}`);
        }
      }
      if (input.authCaptchaProvider !== undefined) {
        await db.setSetting("authCaptchaProvider", input.authCaptchaProvider);
        console.info(`[Settings] authentication captcha provider=${input.authCaptchaProvider}`);
      }
      if (input.authTurnstileSiteKey !== undefined) {
        const keyVal = input.authTurnstileSiteKey.trim();
        await db.setSetting("authTurnstileSiteKey", keyVal || null);
        console.info(`[Settings] turnstile site key ${keyVal ? "updated" : "cleared"}`);
      }
      if (input.clearAuthTurnstileSecretKey) {
        await db.setSetting("authTurnstileSecretKey", null);
        console.info("[Settings] turnstile secret key cleared");
      } else if (input.authTurnstileSecretKey !== undefined && input.authTurnstileSecretKey.trim()) {
        await db.setSetting("authTurnstileSecretKey", input.authTurnstileSecretKey.trim());
        console.info("[Settings] turnstile secret key updated");
      }
      if (input.forwardProtocols !== undefined) {
        await withKeyedTaskLock("system-settings:forwardProtocols", async () => {
          const current = normalizeForwardProtocolSettings(parseForwardProtocolSettings(await db.getSetting("forwardProtocols")));
          const patch = Object.fromEntries(Object.entries(input.forwardProtocols!).filter(([, value]) => value !== undefined));
          await db.setSetting("forwardProtocols", JSON.stringify(normalizeForwardProtocolSettings({ ...current, ...patch })));
        });
        for (const host of await db.getHosts() as any[]) pushAgentRefresh(host.id, "forward-protocol-settings-updated");
        console.info("[Settings] forward protocol switches updated");
      }
      return { success: true, ...(panelUrlRollout ? { panelUrlRollout } : {}) };
    }),
  updateWebPort: adminProcedure
    .input(z.object({ port: z.number().int().min(1).max(65535), confirmed: z.literal(true) }))
    .mutation(async ({ input }) => {
      if (!canManageListenPorts()) {
        throw new Error(isDockerRuntime()
          ? "Docker 部署的 Web 端口由宿主机 docker-compose.yml 的 ports 映射管理（容器内固定 54321），面板内不支持修改。"
          : "当前环境不支持在后台修改 Web 端口，请在服务环境变量或启动脚本中修改。");
      }
      const port = normalizePort(input.port);
      const currentPort = normalizePort(ENV.port || 54321);
      if (port === currentPort) return { success: true, port, restartScheduled: false };
      if (getActiveDedicatedBackendPort() === port) throw new Error(`端口 ${port} 当前正作为独立面板后端监听端口运行，如需共用同一端口请先清空后端监听端口`);
      if (!(await isTcpPortAvailable(port))) throw new Error(`端口 ${port} 已被占用，请更换端口`);
      await updateEnvFileValue(webPortConfigPath(), "PORT", String(port));
      await db.setSetting("webPort", String(port));
      console.info(`[Settings] web port updated ${currentPort} -> ${port}; scheduling service restart`);
      setTimeout(() => { console.info("[Settings] exiting process for service restart after web port change"); process.exit(0); }, 800);
      return { success: true, port, restartScheduled: true };
    }),
  updateBackendPort: adminProcedure
    .input(z.object({ port: z.number().int().min(1).max(65535).nullable() }))
    .mutation(async ({ input }) => {
      if (!canManageListenPorts()) {
        throw new Error(isDockerRuntime()
          ? "Docker 部署的后端端口由宿主机 docker-compose.yml 的 ports 映射管理（容器内固定 Web 54321 / Agent 专用 54322），面板内不支持修改。"
          : "当前环境不支持在后台修改后端监听端口，请在服务环境变量或启动脚本中修改。");
      }
      const nextPort = input.port === null ? null : normalizePort(input.port);
      const result = await syncBackendListener(nextPort);
      await updateEnvFileValue(webPortConfigPath(), "BACKEND_PORT", nextPort ? String(nextPort) : null);
      await db.setSetting("backendPort", nextPort ? String(nextPort) : null);
      console.info(`[Settings] backend port updated -> ${nextPort ? String(nextPort) : "shared"} (sharedWithWebPort=${result.sharedWithWebPort})`);
      return { success: true, port: result.configuredPort, sharedWithWebPort: result.sharedWithWebPort };
    }),
  panelUrlRolloutStatus: adminProcedure.query(() => getPanelUrlRolloutStatus()),
  triggerPanelUrlRollout: adminProcedure.mutation(async () => {
    const configured = await getConfiguredPanelUrl();
    if (!configured) throw new TRPCError({ code: "BAD_REQUEST", message: "请先保存有效的 Agent 连接地址" });
    return startPanelUrlRollout({ targetPanelUrl: configured, previousPanelUrl: configured });
  }),
  dismissPanelUrlRolloutAlert: adminProcedure
    .input(z.object({ rolloutId: z.string().min(1).max(128).optional() }).optional())
    .mutation(({ input }) => dismissPanelUrlRolloutAlert(input?.rolloutId)),
  backupSummary: adminProcedure.query(() => getPanelDataSummary()),
  exportPanelBackup: adminProcedure
    .input(z.object({ password: z.string().max(256).optional().default("") }).optional().default({ password: "" }))
    .mutation(async ({ input }) => {
      const password = String(input?.password || "");
      if (password && password.length < 8) throw new Error("备份密码至少需要 8 位");
      const settings = await db.getAllSettings();
      const snapshot = await exportMigrationSnapshot(settings.panelPublicUrl || undefined);
      const backupSnapshot = pruneMigrationSnapshotForPanelBackup(snapshot);
      const backup = createPanelBackupEnvelope(backupSnapshot, password);
      const timestamp = new Date(snapshot.exportedAt).toISOString().slice(0, 19).replace(/[:T]/g, "-");
      console.info(`[Backup] Exported panel backup encrypted=${backup.encrypted} users=${backupSnapshot.tables.users?.length || 0} hosts=${backupSnapshot.tables.hosts?.length || 0}`);
      return {
        filename: `justforward-backup-v${APP_VERSION}-${timestamp}.jfbak`, mimeType: "application/json;charset=utf-8",
        content: JSON.stringify(backup, null, 2), encrypted: backup.encrypted, summary: summarizeMigrationSnapshot(backupSnapshot),
      };
    }),
  importPanelBackup: adminProcedure
    .input(z.object({
      content: z.string().min(1, "请选择备份文件").max(50 * 1024 * 1024, "备份文件过大"),
      password: z.string().max(256).optional().default(""),
      targetPanelUrl: z.string().trim().max(256).optional(),
      confirmed: z.literal(true),
    }))
    .mutation(async ({ input }) => withKeyedTaskLock("panel-backup-import", async () => {
      let snapshot;
      try { snapshot = decryptMigrationSnapshotBackup(input.content, input.password); }
      catch (error) { throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "备份文件解析失败" }); }
      const fingerprint = crypto.createHash("sha256").update(input.content, "utf8").digest("hex");
      const [previousFingerprint, previousResultRaw] = await Promise.all([
        db.getSetting("lastPanelBackupImportFingerprint"), db.getSetting("lastPanelBackupImportResult"),
      ]);
      if (previousFingerprint === fingerprint && previousResultRaw) {
        try {
          const prev = JSON.parse(previousResultRaw);
          if (prev?.success === true) {
            console.warn(`[Backup] Ignored duplicate backup import fingerprint=${fingerprint.slice(0, 12)}`);
            return { ...prev, alreadyImported: true };
          }
        } catch { /* Ignore invalid cached summary. */ }
      }
      const importedHostIds = new Set<number>();
      const result = await importMigrationSnapshot(snapshot, {
        targetPanelUrl: input.targetPanelUrl || undefined,
        onImportedIds: (ids) => Object.values(ids.hosts || {}).forEach((id) => { const n = Number(id); if (Number.isInteger(n) && n > 0) importedHostIds.add(n); }),
      });
      invalidateAgentAuthTokenCandidates();
      clearAllHostOccupiedPorts();
      clearLinkAccessScopeCache();
      displayQueries.invalidate();
      dashboardSummaries.clear();
      operationsSummaries.clear();
      let reachedHosts = 0;
      for (const hostId of importedHostIds) {
        invalidateAgentDesiredStateCache(hostId);
        requestHostTcping(hostId);
        if (pushAgentRefresh(hostId, "backup-restored-validation", { urgent: true })) reachedHosts += 1;
      }
      result.agentValidation = { requestedHosts: importedHostIds.size, reachedHosts, pendingHosts: Math.max(0, importedHostIds.size - reachedHosts) };
      try {
        await db.setSetting("lastPanelBackupImportResult", JSON.stringify(result));
        await db.setSetting("lastPanelBackupImportFingerprint", fingerprint);
      } catch (error) {
        const message = `备份防重复标记保存失败：${error instanceof Error ? error.message : String(error)}`;
        result.partial = true;
        result.warnings.push(message);
        console.warn(`[Backup] ${message}`);
      }
      console.info(`[Backup] Imported panel backup mode=${result.mode} hosts=${result.hostCount} inserted=${result.insertedRows} reused=${result.reusedRows} skipped=${result.skippedRows} partial=${result.partial}`);
      return result;
    })),
  databaseSwitchStatus: adminProcedure.query(() => getDatabaseSwitchStatus()),
  testDatabaseSwitchTarget: adminProcedure.input(databaseConfigInput).mutation(({ input }) => testDatabaseSwitchTarget(input as DatabaseConfig)),
  startDatabaseSwitch: adminProcedure.input(z.object({ target: databaseConfigInput, confirmed: z.literal(true) })).mutation(({ input }) => startDatabaseSwitch(input.target as DatabaseConfig)),
  databaseSwitchJob: adminProcedure.input(z.object({ jobId: z.string().min(1) })).query(({ input }) => getDatabaseSwitchJob(input.jobId)),
  checkUpdate: adminProcedure.input(z.object({ force: z.boolean().optional() }).optional()).query(async ({ input }) => (
    checkPanelUpdateTask(!!input?.force)
  )),
  upgradeStatus: adminProcedure.query(async () => ({
    currentVersion: APP_VERSION, currentAgentVersion: AGENT_VERSION, repoUrl: REPO_URL,
    update: lastUpdateInfo, job: upgradeJob, upgradeEnabled: isPanelUpgradeEnabled(),
    autoCheckEnabled: isUpdateAutoCheckEnabled(await db.getAllSettings()), ...getDeploymentInfo(),
  })),
  panelLogs: adminProcedure.input(logPageInputSchema.optional()).query(async ({ input }) => ({
    ...(await getPanelLogPage({ level: input?.level || "all", limit: input?.limit, offset: input?.offset, all: input?.all })),
    checkedAt: new Date().toISOString(),
  })),
  exportPanelLogs: adminProcedure.input(z.object({ level: panelLogLevelSchema.default("all") }).optional()).mutation(async ({ input }) => {
    const level = input?.level || "all";
    const exported = await formatPanelLogsForExport(level, { "App Version": APP_VERSION, "Agent Version": AGENT_VERSION, "Repository": REPO_URL });
    console.info(`[PanelLogs] Exported panel logs level=${level} count=${exported.count}`);
    return {
      filename: `justforward-panel-logs-${level}-${exported.generatedAt.replace(/[:.]/g, "-")}.txt`,
      mimeType: "text/plain;charset=utf-8", content: exported.content, count: exported.count,
    };
  }),
  clearPanelLogs: adminProcedure.mutation(async () => { await clearPanelLogs(); console.info("[PanelLogs] Cleared panel logs"); return { success: true }; }),
  startUpgrade: adminProcedure.input(z.object({ targetVersion: z.string().min(1).max(64).optional() }).optional()).mutation(({ input }) => startPanelUpgradeTask(input?.targetVersion)),
});
