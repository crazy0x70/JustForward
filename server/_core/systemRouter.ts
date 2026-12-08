import type { Request } from "express";
import { TRPCError } from "@trpc/server";
import { router, publicProcedure, protectedProcedure, adminProcedure } from "./trpc";
import { updateMultiDeviceLoginSettingCache } from "./context";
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
  createPanelBackupEnvelope,
  decryptMigrationSnapshotBackup,
  exportMigrationSnapshot,
  getPanelDataSummary,
  importMigrationSnapshot,
  pruneMigrationSnapshotForPanelBackup,
  summarizeMigrationSnapshot,
} from "../migration";
import { resolveAuthCaptchaConfig, toPublicAuthCaptchaConfig } from "../authCaptchaConfig";
import { pushAgentRefresh, requestHostTcping } from "../agentEvents";
import { getConfiguredPanelUrl, normalizePanelUrl } from "../agentPanelUrl";
import {
  clearPanelUrlRollout,
  dismissPanelUrlRolloutAlert,
  getPanelUrlRolloutStatus,
  startPanelUrlRollout,
  type PanelUrlRolloutSummary,
} from "../agentPanelUrlRollout";
import { invalidateAgentDesiredStateCache } from "../agentHeartbeatRoute";
import { dashboardSummaries, operationsSummaries } from "../backgroundSummaryCache";
import { displayQueries } from "../displayQueryCache";
import { clearLinkAccessScopeCache } from "../linkAccessView";
import { clearAllHostOccupiedPorts } from "../hostOccupiedPorts";
import { invalidateAgentAuthTokenCandidates } from "../repositories/tokenRepository";
import {
  canManageListenPorts,
  getActiveDedicatedBackendPort,
  getBackendPortManagement,
  getPublicBackendPort,
  getPublicWebPort,
  getWebPortManagement,
  isDockerRuntime,
  syncBackendListener,
} from "../backendListener";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { canRunDockerSelfUpgrade, installDockerPanelOverlayFromRegistry } from "../dockerSelfUpgrade";
import type { DatabaseConfig } from "../dbRuntime";
import { defaultSqlitePath } from "../dbRuntime";
import {
  getDatabaseSwitchJob,
  getDatabaseSwitchStatus,
  startDatabaseSwitch,
  testDatabaseSwitchTarget,
} from "../databaseSwitch";
import {
  FORWARD_TYPES,
  TUNNEL_PROTOCOLS,
  normalizeForwardProtocolSettings,
} from "../../shared/forwardTypes";
import { isValidBrandLogoValue } from "../../shared/avatar";
import {
  AGENT_VERSION,
  APP_VERSION,
  isReleaseSemver,
} from "../../shared/versions";
import {
  applyGithubAccelerator,
  buildDockerComposePanelCommand,
  cnbDockerImageFromAccelerator,
  effectiveGithubAccelerator,
  githubDownloadCandidates,
  isCnbUrl,
  normalizeGithubAcceleratorUrl,
  panelUpdateGithubAccelerator,
  type GithubAcceleratorConfig,
  type GithubAcceleratorSettings,
} from "../../shared/githubAccelerator";

export {
  AGENT_VERSION,
  APP_VERSION,
} from "../../shared/versions";

export const REPO_URL = "https://github.com/crazy0x70/JustForward";
const UPGRADE_ASSETS_PENDING_EXIT_CODE = 12;
const DEFAULT_DOCKER_IMAGE = "ghcr.io/crazy0x70/justforward:latest";

const forwardProtocolSettingsSchema = z.object(
  Object.fromEntries(
    [...FORWARD_TYPES, ...TUNNEL_PROTOCOLS].map((key) => [key, z.boolean().optional()]),
  ) as Record<(typeof FORWARD_TYPES[number] | typeof TUNNEL_PROTOCOLS[number]), z.ZodOptional<z.ZodBoolean>>,
);

const panelLogLevelSchema = z.enum(["all", "log", "info", "warn", "error"]);
const logPageInputSchema = z.object({
  level: panelLogLevelSchema.default("all"),
  limit: z.number().int().min(1).max(500).default(200),
  offset: z.number().int().min(0).default(0),
  all: z.boolean().optional(),
});
const siteTitleSchema = z.string().trim().max(64);
const brandLogoSchema = z.string().max(150 * 1024);
const githubAcceleratorUrlSchema = z.string().trim().max(256);

const mysqlDatabaseConfigInput = z.object({
  host: z.string().trim().min(1, "请输入 MySQL 地址"),
  port: z.coerce.number().int().min(1).max(65535).default(3306),
  user: z.string().trim().min(1, "请输入 MySQL 用户名"),
  password: z.string().default(""),
  database: z.string().trim().min(1, "请输入数据库名"),
  ssl: z.boolean().default(false),
});
const postgresqlDatabaseConfigInput = z.object({
  host: z.string().trim().min(1, "请输入 PostgreSQL 地址"),
  port: z.coerce.number().int().min(1).max(65535).default(5432),
  user: z.string().trim().min(1, "请输入 PostgreSQL 用户名"),
  password: z.string().default(""),
  database: z.string().trim().min(1, "请输入数据库名"),
  ssl: z.boolean().default(false),
});
const databaseConfigInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sqlite"), sqlite: z.object({ path: z.string().trim().min(1).default(defaultSqlitePath()) }) }),
  z.object({ type: z.literal("mysql"), mysql: mysqlDatabaseConfigInput }),
  z.object({ type: z.literal("postgresql"), postgresql: postgresqlDatabaseConfigInput }),
]);

function maskSecretValue(value: string | null | undefined) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (text.length <= 8) return `${text.slice(0, 2)}${"*".repeat(Math.max(4, text.length - 2))}`;
  return `${text.slice(0, 4)}${"*".repeat(Math.min(12, Math.max(4, text.length - 8)))}${text.slice(-4)}`;
}

function isUpdateAutoCheckEnabled(all: Record<string, string | null | undefined>) {
  return all.updateAutoCheckEnabled !== "false";
}

function githubAcceleratorSettingsFromRecord(
  all: Record<string, string | null | undefined>,
) {
  return {
    enabled: all.githubAcceleratorEnabled === "true",
    url: all.githubAcceleratorUrl ?? "",
    panelUpdateEnabled: all.githubAcceleratorPanelUpdateEnabled !== "false",
  };
}

function panelUpdateAcceleratorFromRecord(all: Record<string, string | null | undefined>) {
  return panelUpdateGithubAccelerator(githubAcceleratorSettingsFromRecord(all));
}

async function readPanelUpdateAccelerator() {
  return panelUpdateAcceleratorFromRecord(await db.getAllSettings());
}

function panelManualUpgradeCommand(
  _accelerator?: GithubAcceleratorConfig | null,
) {
  return buildDockerComposePanelCommand();
}

type UpdateInfo = {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  currentAgentVersion: string;
  latestAgentVersion: string | null;
  hasAgentUpdate: boolean;
  releaseUrl: string | null;
  source: "release" | "tag" | "main" | null;
  publishedAt: string | null;
  checkedAt: string;
  deployable?: boolean;
  artifactVersion?: string | null;
  pendingReason?: string | null;
  error?: string;
};

type GithubReleaseInfo = {
  tag_name?: string;
  html_url?: string;
  published_at?: string;
  prerelease?: boolean;
  draft?: boolean;
  assets?: Array<{ name?: string; state?: string; size?: number }>;
};

type DeploymentInfo = {
  docker: boolean;
  dockerSocket: boolean;
  manualUpgradeCommand: string;
};

type UpgradeJob = {
  status: "idle" | "running" | "success" | "error" | "waiting_assets";
  mode: "upgrade" | null;
  startedAt: string | null;
  finishedAt: string | null;
  targetVersion: string | null;
  logs: string[];
  error: string | null;
};

let lastUpdateInfo: UpdateInfo | null = null;
let updateCheckInFlight: Promise<UpdateInfo> | null = null;
let upgradeJob: UpgradeJob = {
  status: "idle",
  mode: null,
  startedAt: null,
  finishedAt: null,
  targetVersion: null,
  logs: [],
  error: null,
};

function normalizeVersion(version: string | null | undefined) {
  return String(version || "").trim().replace(/^v/i, "");
}

function compareVersions(a: string, b: string) {
  const splitVer = (raw: string) => {
    const norm = normalizeVersion(raw);
    const dashIdx = norm.indexOf("-");
    const coreStr = dashIdx >= 0 ? norm.slice(0, dashIdx) : norm;
    const preStr = dashIdx >= 0 ? norm.slice(dashIdx + 1) : "";
    const core = coreStr.split(".").map((x) => Number.parseInt(x, 10) || 0);
    return { core, pre: preStr };
  };
  const va = splitVer(a);
  const vb = splitVer(b);
  const len = Math.max(va.core.length, vb.core.length);
  for (let i = 0; i < len; i++) {
    const diff = (va.core[i] || 0) - (vb.core[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (!va.pre && !vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  return va.pre.localeCompare(vb.pre, undefined, { numeric: true });
}

const GITHUB_API_FETCH_TIMEOUT_MS = 4_500;
const GITHUB_WEB_FETCH_TIMEOUT_MS = 5_000;
const GITHUB_ASSET_PROBE_TIMEOUT_MS = 4_000;
const REGISTRY_FETCH_TIMEOUT_MS = 6_000;

function githubRepoParts(repoUrl: string) {
  const match = repoUrl.match(/github\.com\/([^/]+)\/([^/#?]+)/i);
  if (!match) throw new Error("GitHub 仓库地址格式不正确");
  return { owner: match[1], repo: match[2].replace(/\.git$/i, "") };
}

function githubApiBase(repoUrl: string) {
  const { owner, repo } = githubRepoParts(repoUrl);
  return `https://api.github.com/repos/${owner}/${repo}`;
}

function noCacheUrl(url: string) {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}_=${Date.now()}`;
}

async function fetchGithubJson<T>(
  url: string,
  accelerator?: GithubAcceleratorConfig | null,
  options?: { acceleratedOnly?: boolean; timeoutMs?: number },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? GITHUB_WEB_FETCH_TIMEOUT_MS;
  const allCandidates = githubDownloadCandidates(url, accelerator);
  const candidates = options?.acceleratedOnly ? allCandidates.slice(0, 1) : allCandidates;
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      const acceptHeader = isCnbUrl(candidate) ? "application/json" : "application/vnd.github+json";
      const res = await fetch(noCacheUrl(candidate), {
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "Accept": acceptHeader,
          "Cache-Control": "no-cache",
          "Pragma": "no-cache",
          "User-Agent": `JustForward/${APP_VERSION}`,
        },
      });
      if (!res.ok) throw new Error(`GitHub API 请求失败：${res.status} ${res.statusText}`);
      return await res.json() as T;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("GitHub API 请求失败");
}

async function fetchTextNoCache(
  url: string,
  accelerator?: GithubAcceleratorConfig | null,
  validate?: (text: string) => boolean,
  options?: { acceleratedOnly?: boolean; timeoutMs?: number; accept?: string; appendNoCache?: boolean },
): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? GITHUB_WEB_FETCH_TIMEOUT_MS;
  const allCandidates = githubDownloadCandidates(url, accelerator);
  const candidates = options?.acceleratedOnly ? allCandidates.slice(0, 1) : allCandidates;
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      const targetUrl = options?.appendNoCache === false ? candidate : noCacheUrl(candidate);
      const res = await fetch(targetUrl, {
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          ...(options?.accept ? { Accept: options.accept } : {}),
          "Cache-Control": "no-cache",
          "Pragma": "no-cache",
          "User-Agent": `JustForward/${APP_VERSION}`,
        },
      });
      if (!res.ok) throw new Error(`HTTP 请求失败：${res.status} ${res.statusText}`);
      const text = await res.text();
      if (validate && !validate(text)) throw new Error("GitHub 返回内容格式不正确");
      return text;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("GitHub 文本请求失败");
}

function extractReleaseTagFromUrl(value: string | null | undefined) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const match = raw.match(/\/releases\/tag\/([^/?#"'<\s]+)/i);
  if (!match?.[1]) return "";
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return match[1].trim();
  }
}

function extractReleaseTagFromHtml(html: string, owner: string, repo: string) {
  const canonicalMatch = html.match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']+)["']/i)
    || html.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']canonical["']/i);
  const canonicalTag = extractReleaseTagFromUrl(canonicalMatch?.[1]);
  if (isReleaseSemver(canonicalTag)) return canonicalTag;
  const escapedOwner = owner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`/${escapedOwner}/${escapedRepo}/releases/tag/([^"'?#<\\s]+)`, "gi");
  for (const match of html.matchAll(pattern)) {
    let tag = match[1] || "";
    try {
      tag = decodeURIComponent(tag).trim();
    } catch {
      tag = tag.trim();
    }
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
      if (idMatch?.[1]) {
        try {
          tag = decodeURIComponent(idMatch[1]).trim();
        } catch {
          tag = idMatch[1].trim();
        }
      }
    }
    if (!isReleaseSemver(tag)) continue;
    const normalized = normalizeVersion(tag);
    const updatedMatch = body.match(/<(?:updated|published)>([^<]+)<\/(?:updated|published)>/i);
    const release: GithubReleaseInfo = {
      tag_name: tag,
      html_url: `${baseRepoUrl}/releases/tag/${encodeURIComponent(tag)}`,
      published_at: updatedMatch?.[1]?.trim() || undefined,
      prerelease: normalized.includes("-"),
      draft: false,
    };
    if (!normalized.includes("-")) return release;
    if (!firstPreRelease) firstPreRelease = release;
  }
  return firstPreRelease;
}

async function fetchGithubLatestReleaseViaWeb(
  repoUrl: string,
  accelerator?: GithubAcceleratorConfig | null,
  options?: { acceleratedOnly?: boolean; timeoutMs?: number },
): Promise<GithubReleaseInfo | null> {
  const { owner, repo } = githubRepoParts(repoUrl);
  const baseRepoUrl = `https://github.com/${owner}/${repo}`;
  const latestUrl = `${baseRepoUrl}/releases/latest`;
  const atomUrl = `${baseRepoUrl}/releases.atom`;
  const timeoutMs = options?.timeoutMs ?? GITHUB_WEB_FETCH_TIMEOUT_MS;
  const effective = effectiveGithubAccelerator(accelerator);
  const modes: Array<GithubAcceleratorConfig | null> = effective.enabled
    ? (options?.acceleratedOnly ? [effective] : [effective, null])
    : [null];

  let lastError: unknown = null;
  for (const mode of modes) {
    const latestCandidate = mode ? applyGithubAccelerator(latestUrl, mode) : latestUrl;
    try {
      const res = await fetch(latestCandidate, {
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "Accept": "text/html,application/xhtml+xml",
          "Cache-Control": "no-cache",
          "Pragma": "no-cache",
          "User-Agent": `JustForward/${APP_VERSION}`,
        },
      });
      const locationTag = extractReleaseTagFromUrl(res.headers.get("location"));
      if (isReleaseSemver(locationTag)) {
        void res.body?.cancel?.().catch(() => {});
        return {
          tag_name: locationTag,
          html_url: `${baseRepoUrl}/releases/tag/${encodeURIComponent(locationTag)}`,
          draft: false,
        };
      }
      const responseUrlTag = extractReleaseTagFromUrl(res.url);
      if (res.ok && isReleaseSemver(responseUrlTag)) {
        void res.body?.cancel?.().catch(() => {});
        return {
          tag_name: responseUrlTag,
          html_url: `${baseRepoUrl}/releases/tag/${encodeURIComponent(responseUrlTag)}`,
          draft: false,
        };
      }
      if (res.ok) {
        const html = await res.text();
        const htmlTag = extractReleaseTagFromHtml(html, owner, repo);
        if (isReleaseSemver(htmlTag)) {
          return {
            tag_name: htmlTag,
            html_url: `${baseRepoUrl}/releases/tag/${encodeURIComponent(htmlTag)}`,
            draft: false,
          };
        }
      } else {
        void res.body?.cancel?.().catch(() => {});
        lastError = new Error(`GitHub Web Release 请求失败：${res.status} ${res.statusText}`);
      }
    } catch (error) {
      lastError = error;
    }

    try {
      const xml = await fetchTextNoCache(
        atomUrl,
        mode,
        (text) => /<entry\b/i.test(text),
        {
          acceleratedOnly: !!mode,
          timeoutMs,
          accept: "application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
          appendNoCache: false,
        },
      );
      const atomRelease = parseLatestReleaseFromAtom(xml, baseRepoUrl);
      if (atomRelease) return atomRelease;
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    throw lastError instanceof Error ? lastError : new Error("GitHub Web Release 请求失败");
  }
  return null;
}

function releaseSemver(release: GithubReleaseInfo) {
  const version = normalizeVersion(release.tag_name || "");
  return isReleaseSemver(version) ? version : "";
}

function releaseHasAgentBinaryAssets(release?: GithubReleaseInfo | null) {
  if (!release || !Array.isArray(release.assets)) return false;
  return release.assets.some((asset) => {
    const name = String(asset?.name || "").trim();
    return name === "justforward-agent-linux-amd64" || name === "justforward-agent-linux-arm64";
  });
}

function isExistingReleaseAssetStatus(status: number) {
  return status === 200 || status === 206 || status === 302;
}

async function fetchReleaseAgentVersion(
  panelVersion: string,
  accelerator?: GithubAcceleratorConfig | null,
  release?: GithubReleaseInfo | null,
) {
  const normalized = normalizeVersion(panelVersion);
  if (!isReleaseSemver(normalized)) return "";
  if (releaseHasAgentBinaryAssets(release)) {
    return normalized;
  }
  if (release && Array.isArray(release.assets)) {
    return "";
  }
  const assetUrl = `${REPO_URL}/releases/download/v${normalized}/justforward-agent-linux-amd64`;
  const candidates = githubDownloadCandidates(assetUrl, accelerator);
  for (const candidate of candidates) {
    let headStatus = 0;
    try {
      const headRes = await fetch(candidate, {
        method: "HEAD",
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(GITHUB_ASSET_PROBE_TIMEOUT_MS),
        headers: {
          "Cache-Control": "no-cache",
          "Pragma": "no-cache",
          "User-Agent": `JustForward/${APP_VERSION}`,
        },
      });
      headStatus = headRes.status;
      void headRes.body?.cancel?.().catch(() => {});
      if (isExistingReleaseAssetStatus(headStatus)) return normalized;
    } catch {
      // Fall back to a 1-byte Range GET below in case HEAD is rejected or unsupported.
    }
    if (headStatus === 404) continue;
    try {
      const getRes = await fetch(candidate, {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(GITHUB_ASSET_PROBE_TIMEOUT_MS),
        headers: {
          "Range": "bytes=0-0",
          "Cache-Control": "no-cache",
          "Pragma": "no-cache",
          "User-Agent": `JustForward/${APP_VERSION}`,
        },
      });
      void getRes.body?.cancel?.().catch(() => {});
      if (isExistingReleaseAssetStatus(getRes.status)) return normalized;
    } catch {
      // Try the next candidate.
    }
  }
  return "";
}

function dockerImageReference() {
  return String(process.env.JUSTFORWARD_IMAGE || DEFAULT_DOCKER_IMAGE).trim() || DEFAULT_DOCKER_IMAGE;
}

export function dockerImageReferenceForVersion(version: string) {
  const configuredImage = String(process.env.JUSTFORWARD_IMAGE || "").trim();
  const rawImage = configuredImage || DEFAULT_DOCKER_IMAGE;
  const withoutScheme = rawImage.replace(/^https?:\/\//i, "").trim();
  const withoutDigest = withoutScheme.split("@")[0];
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  const baseImage = lastColon > lastSlash
    ? withoutDigest.slice(0, lastColon)
    : withoutDigest;
  return `${baseImage}:v${normalizeVersion(version)}`;
}

function resolveDockerImageForVersion(version: string, accelerator?: GithubAcceleratorConfig | null) {
  const configuredImage = String(process.env.JUSTFORWARD_IMAGE || "").trim();
  if (!configuredImage || configuredImage.startsWith("ghcr.io/")) {
    const cnbImage = cnbDockerImageFromAccelerator(accelerator);
    if (cnbImage) return `${cnbImage}:v${normalizeVersion(version)}`;
  }
  return dockerImageReferenceForVersion(version);
}

function parseDockerImageReference(image: string) {
  const value = image.replace(/^https?:\/\//i, "").split("@")[0];
  const slashIndex = value.indexOf("/");
  const registry = slashIndex > 0 ? value.slice(0, slashIndex) : "ghcr.io";
  const rest = slashIndex > 0 ? value.slice(slashIndex + 1) : value;
  const lastSlash = rest.lastIndexOf("/");
  const lastColon = rest.lastIndexOf(":");
  const hasTag = lastColon > lastSlash;
  return {
    registry,
    repository: hasTag ? rest.slice(0, lastColon) : rest,
    tag: hasTag ? rest.slice(lastColon + 1) : "latest",
  };
}

function parseBearerChallenge(header: string | null) {
  if (!header || !/^Bearer\s+/i.test(header)) return null;
  const params: Record<string, string> = {};
  for (const match of header.matchAll(/(\w+)="([^"]*)"/g)) {
    params[match[1]] = match[2];
  }
  return params.realm ? params : null;
}

async function fetchRegistryJson<T>(url: string, accept: string, scope: string): Promise<T> {
  const headers: Record<string, string> = {
    "Accept": accept,
    "Cache-Control": "no-cache",
    "Pragma": "no-cache",
    "User-Agent": `JustForward/${APP_VERSION}`,
  };
  let res = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS),
    headers,
  });
  if (res.status === 401) {
    const challenge = parseBearerChallenge(res.headers.get("www-authenticate"));
    if (challenge?.realm) {
      void res.body?.cancel?.().catch(() => {});
      const tokenUrl = new URL(challenge.realm);
      if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
      tokenUrl.searchParams.set("scope", challenge.scope || scope);
      const tokenRes = await fetch(tokenUrl, {
        cache: "no-store",
        signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS),
        headers: { "User-Agent": `JustForward/${APP_VERSION}` },
      });
      if (!tokenRes.ok) throw new Error(`Docker 镜像令牌请求失败：${tokenRes.status} ${tokenRes.statusText}`);
      const tokenData = await tokenRes.json() as { token?: string; access_token?: string };
      const token = tokenData.token || tokenData.access_token;
      if (!token) throw new Error("Docker 镜像令牌为空");
      res = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS),
        headers: { ...headers, Authorization: `Bearer ${token}` },
      });
    }
  }
  if (!res.ok) throw new Error(`Docker 镜像信息请求失败：${res.status} ${res.statusText}`);
  return res.json() as Promise<T>;
}

async function fetchDockerImageVersion(imageRef = dockerImageReference()): Promise<string | null> {
  const image = parseDockerImageReference(imageRef);
  const scope = `repository:${image.repository}:pull`;
  const base = `https://${image.registry}/v2/${image.repository}`;
  const manifestAccept = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");
  const manifest = await fetchRegistryJson<any>(`${base}/manifests/${encodeURIComponent(image.tag)}`, manifestAccept, scope);
  let imageManifest = manifest;
  if (Array.isArray(manifest.manifests)) {
    const selected =
      manifest.manifests.find((item: any) => item?.platform?.os === "linux" && item?.platform?.architecture === "amd64") ||
      manifest.manifests.find((item: any) => item?.platform?.os === "linux") ||
      manifest.manifests[0];
    const digest = selected?.digest;
    if (!digest) throw new Error("Docker manifest list 中未找到可用镜像 digest");
    imageManifest = await fetchRegistryJson<any>(`${base}/manifests/${digest}`, manifestAccept, scope);
  }
  const configDigest = imageManifest?.config?.digest;
  if (!configDigest) throw new Error("Docker 镜像配置 digest 为空");
  const config = await fetchRegistryJson<any>(
    `${base}/blobs/${configDigest}`,
    "application/vnd.oci.image.config.v1+json, application/vnd.docker.container.image.v1+json, application/json",
    scope,
  );
  const labels = config?.config?.Labels || config?.container_config?.Labels || {};
  const envList: string[] = Array.isArray(config?.config?.Env) ? config.config.Env : [];
  const envVersion = envList.find((item) => item.startsWith("JUSTFORWARD_IMAGE_VERSION="))?.split("=").slice(1).join("=");
  const labelVersion =
    labels["org.opencontainers.image.version"] ||
    labels["org.justforward.version"] ||
    labels["io.justforward.version"];
  const version = normalizeVersion(labelVersion || envVersion || "");
  return version || null;
}

async function ensureUpdateDeployable(info: UpdateInfo, accelerator?: GithubAcceleratorConfig | null): Promise<UpdateInfo> {
  if (!info.latestVersion || !info.hasUpdate) {
    return { ...info, deployable: info.hasUpdate || undefined };
  }
  const expected = normalizeVersion(info.latestVersion);
  try {
    const imageRef = resolveDockerImageForVersion(expected, accelerator);
    const imageVersion = await fetchDockerImageVersion(imageRef);
    const artifactVersion = imageVersion ? `v${normalizeVersion(imageVersion)}` : null;
    if (imageVersion && compareVersions(imageVersion, expected) >= 0) {
      return { ...info, deployable: true, artifactVersion, pendingReason: null };
    }
    return {
      ...info,
      deployable: false,
      artifactVersion,
      pendingReason: `已发现新版本 v${expected}，但 Docker 镜像 ${imageRef}${artifactVersion ? ` 当前仍是 ${artifactVersion}` : " 尚未构建完成"}。`,
    };
  } catch (error: any) {
    return {
      ...info,
      deployable: false,
      artifactVersion: null,
      pendingReason: `已发现新版本 v${expected}，但暂时无法确认 Docker 镜像是否构建完成：${error?.message || "未知错误"}`,
    };
  }
}

async function getPanelAssetsPendingReason(
  targetVersion: string,
  operationLabel = "升级",
  accelerator?: GithubAcceleratorConfig | null,
): Promise<string | null> {
  const expected = normalizeVersion(targetVersion);
  try {
    const imageRef = resolveDockerImageForVersion(expected, accelerator);
    const imageVersion = await fetchDockerImageVersion(imageRef);
    if (imageVersion && compareVersions(imageVersion, expected) >= 0) return null;
    const artifactVersion = imageVersion ? `v${normalizeVersion(imageVersion)}` : null;
    return `目标${operationLabel}版本 v${expected} 的 Docker 镜像 ${imageRef}${artifactVersion ? ` 当前仍是 ${artifactVersion}` : " 尚未构建完成"}，请稍后重试。`;
  } catch (error: any) {
    return `暂时无法确认目标${operationLabel}版本 v${expected} 的 Docker 镜像是否构建完成：${error?.message || "未知错误"}`;
  }
}

function makeUpdateInfo(
  latestVersion: string | null | undefined,
  source: UpdateInfo["source"],
  checkedAt: string,
  releaseUrl?: string | null,
  publishedAt?: string | null,
  latestAgentVersion?: string | null,
): UpdateInfo {
  const normalizedLatestVersion = normalizeVersion(latestVersion || "");
  const hasReleaseLatest = isReleaseSemver(normalizedLatestVersion);
  const normalizedAgentVersion = normalizeVersion(latestAgentVersion || "");
  const hasReleaseLatestAgent = isReleaseSemver(normalizedAgentVersion);
  return {
    currentVersion: APP_VERSION,
    latestVersion: latestVersion || null,
    hasUpdate: hasReleaseLatest && isReleaseSemver(APP_VERSION) && compareVersions(normalizedLatestVersion, APP_VERSION) > 0,
    currentAgentVersion: AGENT_VERSION,
    latestAgentVersion: hasReleaseLatestAgent ? normalizedAgentVersion : null,
    hasAgentUpdate: hasReleaseLatestAgent && isReleaseSemver(AGENT_VERSION) && compareVersions(normalizedAgentVersion, AGENT_VERSION) > 0,
    releaseUrl: releaseUrl || (latestVersion ? `${REPO_URL}/releases/tag/${latestVersion}` : null),
    source,
    publishedAt: publishedAt || null,
    checkedAt,
  };
}

async function withLatestAgentVersion(
  info: UpdateInfo,
  accelerator?: GithubAcceleratorConfig | null,
  release?: GithubReleaseInfo | null,
): Promise<UpdateInfo> {
  if (info.latestAgentVersion || !info.latestVersion) return info;
  try {
    const agentVersion = await fetchReleaseAgentVersion(info.latestVersion, accelerator, release);
    const normalized = normalizeVersion(agentVersion || "");
    const valid = isReleaseSemver(normalized);
    return {
      ...info,
      latestAgentVersion: valid ? normalized : null,
      hasAgentUpdate: valid && isReleaseSemver(AGENT_VERSION) && compareVersions(normalized, AGENT_VERSION) > 0,
    };
  } catch {
    return info;
  }
}

function buildReleaseUpdateCandidate(
  release: GithubReleaseInfo | null | undefined,
  checkedAt: string,
): { info: UpdateInfo; release: GithubReleaseInfo } | null {
  if (!release || release.draft) return null;
  const panelSemver = releaseSemver(release);
  if (!panelSemver) return null;
  const inferredAgentVersion = releaseHasAgentBinaryAssets(release) ? panelSemver : null;
  return {
    info: makeUpdateInfo(
      release.tag_name || `v${panelSemver}`,
      "release",
      checkedAt,
      release.html_url || null,
      release.published_at || null,
      inferredAgentVersion,
    ),
    release,
  };
}

async function fetchLatestUpdateInfo(): Promise<UpdateInfo> {
  const checkedAt = new Date().toISOString();
  const api = githubApiBase(REPO_URL);
  const accelerator = await readPanelUpdateAccelerator();
  const errors: string[] = [];

  const finalize = async (info: UpdateInfo, release?: GithubReleaseInfo | null) => {
    return ensureUpdateDeployable(await withLatestAgentVersion(info, accelerator, release), accelerator);
  };

  const tryApiLatestRelease = async (
    targetAccelerator: GithubAcceleratorConfig | null,
    options?: { acceleratedOnly?: boolean; timeoutMs?: number },
  ) => {
    try {
      const latest = await fetchGithubJson<GithubReleaseInfo | GithubReleaseInfo[]>(
        `${api}/releases/latest`,
        targetAccelerator,
        { acceleratedOnly: options?.acceleratedOnly, timeoutMs: options?.timeoutMs ?? GITHUB_API_FETCH_TIMEOUT_MS },
      );
      const selected = Array.isArray(latest)
        ? (latest.find((item) => !item?.draft && !item?.prerelease && !!releaseSemver(item))
          || latest.find((item) => !item?.draft && !!releaseSemver(item))
          || null)
        : latest;
      return buildReleaseUpdateCandidate(selected, checkedAt);
    } catch (releaseError: any) {
      errors.push(releaseError?.message || "GitHub Release 检查失败");
      return null;
    }
  };

  const tryWebLatestRelease = async (
    targetAccelerator: GithubAcceleratorConfig | null,
    options?: { acceleratedOnly?: boolean; timeoutMs?: number },
  ) => {
    try {
      const webRelease = await fetchGithubLatestReleaseViaWeb(REPO_URL, targetAccelerator, {
        acceleratedOnly: options?.acceleratedOnly,
        timeoutMs: options?.timeoutMs ?? GITHUB_WEB_FETCH_TIMEOUT_MS,
      });
      return buildReleaseUpdateCandidate(webRelease, checkedAt);
    } catch (webError: any) {
      errors.push(webError?.message || "GitHub Web Release 检查失败");
      return null;
    }
  };

  const tryApiReleaseList = async (
    targetAccelerator: GithubAcceleratorConfig | null,
    options?: { acceleratedOnly?: boolean; timeoutMs?: number },
  ) => {
    try {
      const releases = await fetchGithubJson<GithubReleaseInfo[]>(
        `${api}/releases?per_page=15`,
        targetAccelerator,
        { acceleratedOnly: options?.acceleratedOnly, timeoutMs: options?.timeoutMs ?? GITHUB_API_FETCH_TIMEOUT_MS },
      );
      const fallbackRelease = Array.isArray(releases)
        ? releases.find((item) => !item?.draft && !!releaseSemver(item))
        : null;
      return buildReleaseUpdateCandidate(fallbackRelease, checkedAt);
    } catch (listError: any) {
      errors.push(listError?.message || "GitHub Releases 列表检查失败");
      return null;
    }
  };

  if (accelerator.enabled) {
    const acceleratedApi = await tryApiLatestRelease(accelerator, {
      acceleratedOnly: true,
      timeoutMs: GITHUB_API_FETCH_TIMEOUT_MS,
    });
    if (acceleratedApi) return finalize(acceleratedApi.info, acceleratedApi.release);

    const acceleratedWeb = await tryWebLatestRelease(accelerator, {
      acceleratedOnly: true,
      timeoutMs: GITHUB_WEB_FETCH_TIMEOUT_MS,
    });
    if (acceleratedWeb) return finalize(acceleratedWeb.info, acceleratedWeb.release);
  }

  const directApi = await tryApiLatestRelease(null, { timeoutMs: GITHUB_API_FETCH_TIMEOUT_MS });
  if (directApi) return finalize(directApi.info, directApi.release);

  const directWeb = await tryWebLatestRelease(null, {
    timeoutMs: accelerator.enabled ? GITHUB_API_FETCH_TIMEOUT_MS : GITHUB_WEB_FETCH_TIMEOUT_MS,
  });
  if (directWeb) return finalize(directWeb.info, directWeb.release);

  const directList = await tryApiReleaseList(null, { timeoutMs: GITHUB_API_FETCH_TIMEOUT_MS });
  if (directList) return finalize(directList.info, directList.release);

  try {
    const tags = await fetchGithubJson<Array<{ name?: string }>>(
      `${api}/tags?per_page=50`,
      accelerator,
      { timeoutMs: GITHUB_API_FETCH_TIMEOUT_MS },
    );
    const versionTags = Array.isArray(tags)
      ? tags
          .map((t) => t.name)
          .filter((name): name is string => !!name && isReleaseSemver(name))
          .sort((a, b) => compareVersions(b, a))
      : [];
    const tagVersion = versionTags[0] || null;
    if (tagVersion) {
      return finalize(makeUpdateInfo(tagVersion, "tag", checkedAt), null);
    }
  } catch (tagError: any) {
    errors.push(tagError?.message || "GitHub Tag 检查失败");
  }

  return { ...makeUpdateInfo(null, null, checkedAt), error: errors[0] || "检查更新失败" };
}

async function getLatestUpdateInfoCached(force = false): Promise<UpdateInfo> {
  if (!force && !isUpdateAutoCheckEnabled({ updateAutoCheckEnabled: await db.getSetting("updateAutoCheckEnabled") })) {
    return lastUpdateInfo || makeUpdateInfo(null, null, new Date().toISOString());
  }
  if (!force && lastUpdateInfo) {
    const checkedAt = new Date(lastUpdateInfo.checkedAt).getTime();
    if (Number.isFinite(checkedAt) && Date.now() - checkedAt < ADMIN_VISIT_CHECK_INTERVAL_MS) {
      return lastUpdateInfo;
    }
  }
  if (!force && updateCheckInFlight) return updateCheckInFlight;
  const request = fetchLatestUpdateInfo().then((info) => {
    lastUpdateInfo = info;
    return info;
  });
  if (force) return request;
  updateCheckInFlight = request.finally(() => {
    updateCheckInFlight = null;
  });
  return updateCheckInFlight;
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

export function normalizeUpgradeCommand(command: string, _accelerator?: GithubAcceleratorConfig | null) {
  const trimmed = command.trim();
  if (!trimmed) return "";
  if (/^(?:bash|sh|\/bin\/bash|\/usr\/bin\/bash|\/bin\/sh|\/usr\/bin\/sh)\s+/i.test(trimmed)) return trimmed;
  if (/^(?:"[^"]+\.sh"|'[^']+\.sh'|\S+\.sh)(?:\s+.*)?$/i.test(trimmed)) return `/bin/bash ${trimmed}`;
  return trimmed;
}

function appendManualUpgradeHint(accelerator?: GithubAcceleratorConfig | null) {
  appendUpgradeLog("[JustForward] Automatic upgrade failed. Run the Docker Compose upgrade command in your deployment directory:");
  appendUpgradeLog(`[JustForward] ${panelManualUpgradeCommand(accelerator)}`);
}

function setUpgradeWaitingForAssets(targetVersion: string, reason: string) {
  upgradeJob = {
    status: "waiting_assets",
    mode: "upgrade",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    targetVersion,
    logs: [
      `[JustForward] Current version v${APP_VERSION}`,
      `[JustForward] Selected target ${targetVersion}`,
      "[JustForward] Release assets are still building.",
      `[JustForward] ${reason}`,
    ],
    error: reason,
  };
}

function isPanelUpgradeEnabled() {
  return Boolean(ENV.upgradeCommand.trim()) || canRunDockerSelfUpgrade();
}

export function getPanelUpgradeRuntimeStatus() {
  return {
    currentVersion: APP_VERSION,
    repoUrl: REPO_URL,
    update: lastUpdateInfo,
    job: upgradeJob,
    upgradeEnabled: isPanelUpgradeEnabled(),
    ...getDeploymentInfo(),
  };
}

export async function startPanelUpgradeTask(targetVersionInput?: string | null) {
  const accelerator = await readPanelUpdateAccelerator();
  const command = normalizeUpgradeCommand(ENV.upgradeCommand);
  const useDockerSelfUpgrade = !command && canRunDockerSelfUpgrade();
  if (!command && !useDockerSelfUpgrade) {
    throw new Error("当前环境未启用自动升级能力，请手动拉取新版本后重启服务");
  }
  if (upgradeJob.status === "running") {
    throw new Error("已有升级任务正在执行");
  }

  const requestedVersion = String(targetVersionInput || "").trim();
  let update = await fetchLatestUpdateInfo();
  if (update.error && lastUpdateInfo) update = lastUpdateInfo;
  lastUpdateInfo = update;
  const targetVersion =
    update.latestVersion && (!requestedVersion || compareVersions(update.latestVersion, requestedVersion) >= 0)
      ? update.latestVersion
      : requestedVersion;
  if (!targetVersion) throw new Error("No upgrade target version found");
  if (isReleaseSemver(APP_VERSION) && compareVersions(targetVersion, APP_VERSION) <= 0) {
    throw new Error("Already on the latest version");
  }
  if (update.latestVersion && isReleaseSemver(APP_VERSION) && compareVersions(update.latestVersion, APP_VERSION) > 0 && !update.hasUpdate) {
    const reason = update.pendingReason || "新版本发布资产尚未构建完成，请稍后重试。";
    setUpgradeWaitingForAssets(targetVersion, reason);
    return { success: false, targetVersion, pendingReason: reason };
  }
  const panelAccelerator = await readPanelUpdateAccelerator();
  const pendingReason = await getPanelAssetsPendingReason(targetVersion, "升级", panelAccelerator);
  if (pendingReason) {
    setUpgradeWaitingForAssets(targetVersion, pendingReason);
    return { success: false, targetVersion, pendingReason };
  }
  console.info(`[Upgrade] Starting panel upgrade current=v${APP_VERSION} target=${targetVersion} mode=${useDockerSelfUpgrade ? "docker-overlay" : "command"}`);

  upgradeJob = {
    status: "running",
    mode: "upgrade",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    targetVersion,
    logs: [
      `[JustForward] Current version v${APP_VERSION}`,
      `[JustForward] Selected upgrade target ${targetVersion}`,
      `[JustForward] Starting panel upgrade to ${targetVersion}`,
    ],
    error: null,
  };

  if (useDockerSelfUpgrade) {
    const imageRef = resolveDockerImageForVersion(targetVersion, panelAccelerator);
    void installDockerPanelOverlayFromRegistry({
      targetVersion,
      imageRef,
      onLog: (line) => appendUpgradeLog(line),
    }).then(() => {
      upgradeJob.status = "success";
      upgradeJob.finishedAt = new Date().toISOString();
      appendUpgradeLog("[JustForward] Panel upgrade completed. Restarting container into the new version.");
      const timer = setTimeout(() => {
        try {
          process.kill(process.pid, "SIGTERM");
        } catch {
          process.exit(0);
        }
      }, 800);
      timer.unref?.();
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      upgradeJob.status = "error";
      upgradeJob.error = message;
      upgradeJob.finishedAt = new Date().toISOString();
      appendUpgradeLog(`[JustForward] Upgrade failed: ${message}`);
      appendManualUpgradeHint(accelerator);
    });
    return { success: true, targetVersion };
  }

  const child = spawn(command, {
    shell: true,
    cwd: process.cwd(),
    env: {
      ...process.env,
      JUSTFORWARD_TARGET_VERSION: targetVersion,
      JUSTFORWARD_CURRENT_VERSION: APP_VERSION,
      JUSTFORWARD_REPO_URL: REPO_URL,
      JUSTFORWARD_GITHUB_ACCELERATOR_URL: accelerator.enabled ? accelerator.url : "",
    },
    windowsHide: true,
  });

  child.stdout?.on("data", (chunk) => appendUpgradeLog(String(chunk)));
  child.stderr?.on("data", (chunk) => appendUpgradeLog(String(chunk)));
  child.on("error", (err) => {
    upgradeJob.status = "error";
    upgradeJob.error = `${err.message}. Please run 'docker compose pull && docker compose up -d' manually.`;
    upgradeJob.finishedAt = new Date().toISOString();
    appendUpgradeLog(`[JustForward] Upgrade command failed to start: ${err.message}`);
    appendManualUpgradeHint(accelerator);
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
      appendManualUpgradeHint(accelerator);
    }
  });

  return { success: true, targetVersion };
}

function getDeploymentInfo(accelerator?: GithubAcceleratorConfig | null): DeploymentInfo {
  const docker = isDockerRuntime();
  return {
    docker,
    dockerSocket: fs.existsSync("/var/run/docker.sock"),
    manualUpgradeCommand: panelManualUpgradeCommand(accelerator),
  };
}

function parseForwardProtocolSettings(value: string | null | undefined) {
  if (!value) return null;
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizePort(value: unknown) {
  const port = Math.floor(Number(value));
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error("端口必须是 1-65535 的数字");
  }
  return port;
}

function webPortConfigPath() {
  return ENV.portConfigPath.trim() || path.resolve(process.cwd(), ".env");
}

function isTcpPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "0.0.0.0", () => {
      server.close(() => resolve(true));
    });
  });
}

async function updateEnvFileValue(filePath: string, key: string, value: string | null) {
  const text = await fs.promises.readFile(filePath, "utf8").catch(() => "");
  const lines = text ? text.split(/\r?\n/) : [];
  if (value === null) {
    const filtered = lines.filter((line) => !line.startsWith(`${key}=`));
    const content = filtered.filter((line, index) => line || index < filtered.length - 1).join("\n");
    await fs.promises.writeFile(filePath, content ? `${content}\n` : "", "utf8");
    return;
  }
  let replaced = false;
  const nextLines = lines.map((line) => {
    if (line.startsWith(`${key}=`)) {
      replaced = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!replaced) nextLines.push(`${key}=${value}`);
  await fs.promises.writeFile(filePath, `${nextLines.filter((line, index) => line || index < nextLines.length - 1).join("\n")}\n`, "utf8");
}

function schedulePanelRestart(reason = "settings change") {
  setTimeout(() => {
    console.info(`[Settings] exiting process for service restart after ${reason}`);
    process.exit(0);
  }, 800);
}

function databaseSettingsSummary(all: Record<string, string | null>, exposeDetails = true) {
  const type = all.databaseType || (all.postgresqlConfigured === "true" ? "postgresql" : all.mysqlConfigured === "true" ? "mysql" : "sqlite");
  const configured = all.databaseConfigured === "true" || all.mysqlConfigured === "true" || all.postgresqlConfigured === "true";
  if (!exposeDetails) {
    return {
      type: "sqlite",
      configured: false,
      mysqlHost: "",
      mysqlDatabase: "",
      postgresqlHost: "",
      postgresqlDatabase: "",
      sqlitePath: "",
    };
  }
  return {
    type,
    configured,
    mysqlHost: all.mysqlHost ?? "",
    mysqlDatabase: all.mysqlDatabase ?? "",
    postgresqlHost: all.postgresqlHost ?? "",
    postgresqlDatabase: all.postgresqlDatabase ?? "",
    sqlitePath: all.sqlitePath ?? "",
  };
}

function buildMemberSystemSettings(all: Record<string, string | null>) {
  const captcha = resolveAuthCaptchaConfig(all);
  const publicCaptcha = toPublicAuthCaptchaConfig(captcha);
  const siteName = all.siteTitle || "JustForward";
  return {
    repoUrl: REPO_URL,
    version: APP_VERSION,
    agentVersion: AGENT_VERSION,
    siteName,
    siteTitle: siteName,
    siteLogoDataUrl: all.siteLogoDataUrl || "",
    authCaptcha: publicCaptcha,
    authCaptchaEnabled: captcha.enabled,
    authCaptchaMode: captcha.mode,
    authCaptchaProvider: captcha.provider,
    authTurnstileSiteKey: captcha.turnstileSiteKey,
    lookingGlassUserEnabled: all.lookingGlassUserEnabled !== "false",
    allowMultiDeviceLogin: all.allowMultiDeviceLogin === "true",
    forwardProtocols: normalizeForwardProtocolSettings(
      parseForwardProtocolSettings(all.forwardProtocols),
    ),
    agentEncryption: "aes-256-ctr+hmac-sha256",
  };
}

function buildAdminSystemSettings(all: Record<string, string | null>, req?: Request) {
  const base = buildMemberSystemSettings(all);
  const captcha = resolveAuthCaptchaConfig(all);
  const deploymentInfo = getDeploymentInfo(panelUpdateAcceleratorFromRecord(all));
  return {
    ...base,
    panelPublicUrl: all.panelPublicUrl ?? "",
    webPort: getPublicWebPort(req),
    webPortManagement: getWebPortManagement({ req }),
    backendPort: getPublicBackendPort(),
    backendPortManagement: getBackendPortManagement({ req }),
    authTurnstileSecretKeyConfigured: Boolean(captcha.turnstileSecretKey),
    authTurnstileSecretKeyMasked: maskSecretValue(captcha.turnstileSecretKey),
    allowPrivateRuleTargets: all.allowPrivateRuleTargets === "true",
    sequentialPortAllocation: true,
    githubAccelerator: githubAcceleratorSettingsFromRecord(all),
    updateAutoCheckEnabled: isUpdateAutoCheckEnabled(all),
    database: databaseSettingsSummary(all),
    mysql: {
      configured: all.mysqlConfigured === "true",
      host: all.mysqlHost ?? "",
      database: all.mysqlDatabase ?? "",
    },
    postgresql: {
      configured: all.postgresqlConfigured === "true",
      host: all.postgresqlHost ?? "",
      database: all.postgresqlDatabase ?? "",
    },
    upgrade: {
      enabled: !!ENV.upgradeCommand.trim(),
      docker: deploymentInfo.docker,
      dockerSocket: deploymentInfo.dockerSocket,
      commandConfigured: !!ENV.upgradeCommand.trim(),
      manualUpgradeCommand: deploymentInfo.manualUpgradeCommand,
      autoCheckEnabled: isUpdateAutoCheckEnabled(all),
    },
  };
}

export const systemRouter = router({
  health: publicProcedure.query(() => {
    return { status: "ok", timestamp: new Date().toISOString() };
  }),

  /**
   * Unauthenticated public info strictly limited to login branding and
   * human-verification parameters (Req 5.15).
   */
  publicInfo: publicProcedure.query(async () => {
    const all = await db.getAllSettings();
    const captcha = resolveAuthCaptchaConfig(all);
    return {
      siteName: all.siteTitle || "JustForward",
      siteLogoDataUrl: all.siteLogoDataUrl || "",
      authCaptcha: toPublicAuthCaptchaConfig(captcha),
    };
  }),

  /** Requires authentication (Req 5.15). Admins receive full configuration. */
  getSettings: protectedProcedure.query(async ({ ctx }) => {
    const all = await db.getAllSettings();
    if (ctx.user.role !== "admin") return buildMemberSystemSettings(all);
    return buildAdminSystemSettings(all, ctx.req);
  }),

  /** Admin-only full configuration projection. */
  adminSettings: adminProcedure.query(async ({ ctx }) => {
    const all = await db.getAllSettings();
    return buildAdminSystemSettings(all, ctx.req);
  }),

  /** 管理员更新系统设置 */
  updateSettings: adminProcedure
    .input(
      z.object({
        panelPublicUrl: z.string().max(256).optional(),
        siteTitle: siteTitleSchema.optional(),
        siteLogoDataUrl: brandLogoSchema.optional(),
        authCaptchaEnabled: z.boolean().optional(),
        authCaptchaProvider: z.enum(AUTH_CAPTCHA_PROVIDERS).optional(),
        authTurnstileSiteKey: z.string().trim().max(256).optional(),
        authTurnstileSecretKey: z.string().trim().max(256).optional(),
        clearAuthTurnstileSecretKey: z.boolean().optional(),
        lookingGlassUserEnabled: z.boolean().optional(),
        allowMultiDeviceLogin: z.boolean().optional(),
        updateAutoCheckEnabled: z.boolean().optional(),
        allowPrivateRuleTargets: z.boolean().optional(),
        sequentialPortAllocation: z.boolean().optional(),
        forwardProtocols: forwardProtocolSettingsSchema.optional(),
        githubAccelerator: z.object({
          enabled: z.boolean().optional(),
          url: githubAcceleratorUrlSchema.optional(),
          panelUpdateEnabled: z.boolean().optional(),
        }).optional(),
      }),
    )
    .mutation(async ({ input }) => {
      let panelUrlRollout: PanelUrlRolloutSummary | undefined;
      if (input.panelPublicUrl !== undefined) {
        const v = input.panelPublicUrl.trim();
        if (v && !/^https?:\/\//i.test(v)) {
          throw new Error("面板后端地址必须以 http:// 或 https:// 开头");
        }
        const normalized = v ? normalizePanelUrl(v) : "";
        if (v && !normalized) {
          throw new Error("Agent 连接地址格式无效，请填写不包含账号、查询参数或锚点的 http:// 或 https:// 地址");
        }
        const previousPanelUrl = await getConfiguredPanelUrl();
        await db.setSetting("panelPublicUrl", normalized || null);
        console.info(`[Settings] panelPublicUrl ${normalized ? "updated" : "cleared"}`);
        if (normalized && normalized !== previousPanelUrl) {
          panelUrlRollout = await startPanelUrlRollout({
            targetPanelUrl: normalized,
            previousPanelUrl,
          });
        } else if (!normalized) {
          clearPanelUrlRollout();
        }
      }
      if (input.siteTitle !== undefined) {
        const title = input.siteTitle.trim();
        await db.setSetting("siteTitle", title || null);
        console.info(`[Settings] site title ${title ? "updated" : "cleared"}`);
      }
      if (input.siteLogoDataUrl !== undefined) {
        const logo = input.siteLogoDataUrl.trim();
        if (!isValidBrandLogoValue(logo)) {
          throw new Error("Logo 格式不支持或超过 100KB");
        }
        await db.setSetting("siteLogoDataUrl", logo || null);
        console.info(`[Settings] site logo ${logo ? "updated" : "cleared"}`);
      }
      if (input.authCaptchaEnabled !== undefined) {
        await db.setSetting("authCaptchaEnabled", input.authCaptchaEnabled ? "true" : "false");
        console.info(`[Settings] authentication captcha ${input.authCaptchaEnabled ? "enabled" : "disabled"}`);
      }
      if (input.authCaptchaProvider !== undefined) {
        await db.setSetting("authCaptchaProvider", input.authCaptchaProvider);
        console.info(`[Settings] authentication captcha provider=${input.authCaptchaProvider}`);
      }
      if (input.authTurnstileSiteKey !== undefined) {
        await db.setSetting("authTurnstileSiteKey", input.authTurnstileSiteKey.trim() || null);
        console.info(`[Settings] turnstile site key ${input.authTurnstileSiteKey.trim() ? "updated" : "cleared"}`);
      }
      if (input.clearAuthTurnstileSecretKey) {
        await db.setSetting("authTurnstileSecretKey", null);
        console.info("[Settings] turnstile secret key cleared");
      } else if (input.authTurnstileSecretKey !== undefined && input.authTurnstileSecretKey.trim()) {
        await db.setSetting("authTurnstileSecretKey", input.authTurnstileSecretKey.trim());
        console.info("[Settings] turnstile secret key updated");
      }
      if (input.lookingGlassUserEnabled !== undefined) {
        await db.setSetting("lookingGlassUserEnabled", input.lookingGlassUserEnabled ? "true" : "false");
        console.info(`[Settings] network test for users ${input.lookingGlassUserEnabled ? "enabled" : "disabled"}`);
      }
      if (input.allowMultiDeviceLogin !== undefined) {
        await db.setSetting("allowMultiDeviceLogin", input.allowMultiDeviceLogin ? "true" : "false");
        updateMultiDeviceLoginSettingCache(input.allowMultiDeviceLogin);
        console.info(`[Settings] multi-device login ${input.allowMultiDeviceLogin ? "enabled" : "disabled"}`);
      }
      if (input.updateAutoCheckEnabled !== undefined) {
        await db.setSetting("updateAutoCheckEnabled", input.updateAutoCheckEnabled ? "true" : "false");
        console.info(`[Settings] update auto check ${input.updateAutoCheckEnabled ? "enabled" : "disabled"}`);
      }
      if (input.allowPrivateRuleTargets !== undefined) {
        await db.setSetting("allowPrivateRuleTargets", input.allowPrivateRuleTargets ? "true" : "false");
        console.info(`[Settings] allowPrivateRuleTargets=${input.allowPrivateRuleTargets}`);
      }
      if (input.forwardProtocols !== undefined) {
        await withKeyedTaskLock("system-settings:forwardProtocols", async () => {
          const current = normalizeForwardProtocolSettings(parseForwardProtocolSettings(await db.getSetting("forwardProtocols")));
          const patch = Object.fromEntries(Object.entries(input.forwardProtocols!).filter(([, value]) => value !== undefined));
          await db.setSetting("forwardProtocols", JSON.stringify(normalizeForwardProtocolSettings({ ...current, ...patch })));
        });
        const hosts = await db.getHosts();
        for (const host of hosts as any[]) {
          pushAgentRefresh(host.id, "forward-protocol-settings-updated");
        }
        console.info("[Settings] forward protocol switches updated");
      }
      if (input.githubAccelerator) {
        const next: Record<string, string | null> = {};
        if (input.githubAccelerator.enabled !== undefined) {
          next.githubAcceleratorEnabled = input.githubAccelerator.enabled ? "true" : "false";
        }
        if (input.githubAccelerator.url !== undefined) {
          const inputUrl = input.githubAccelerator.url.trim();
          const normalizedUrl = normalizeGithubAcceleratorUrl(inputUrl);
          if (inputUrl && !normalizedUrl) {
            throw new Error("GitHub 加速地址必须是 HTTP(S) 基础地址，且不能包含查询参数或锚点");
          }
          next.githubAcceleratorUrl = normalizedUrl || null;
        }
        if (input.githubAccelerator.panelUpdateEnabled !== undefined) {
          next.githubAcceleratorPanelUpdateEnabled = input.githubAccelerator.panelUpdateEnabled ? "true" : "false";
        }
        await db.setSettings(next);
        lastUpdateInfo = null;
        updateCheckInFlight = null;
        console.info("[Settings] GitHub accelerator settings updated");
      }
      return {
        success: true,
        ...(panelUrlRollout ? { panelUrlRollout } : {}),
      };
    }),

  updateWebPort: adminProcedure
    .input(z.object({ port: z.number().int().min(1).max(65535), confirmed: z.literal(true) }))
    .mutation(async ({ input }) => {
      if (!canManageListenPorts()) {
        if (isDockerRuntime()) {
          throw new Error("Docker 部署的 Web 端口由宿主机 docker-compose.yml 的 ports 映射管理（容器内固定 54321），面板内不支持修改。");
        }
        throw new Error("当前环境不支持在后台修改 Web 端口，请在服务环境变量或启动脚本中修改。");
      }
      const port = normalizePort(input.port);
      const currentPort = normalizePort(ENV.port || 54321);
      if (port === currentPort) return { success: true, port, restartScheduled: false };
      if (getActiveDedicatedBackendPort() === port) {
        throw new Error(`端口 ${port} 当前正作为独立面板后端监听端口运行，如需共用同一端口请先清空后端监听端口`);
      }
      if (!(await isTcpPortAvailable(port))) {
        throw new Error(`端口 ${port} 已被占用，请更换端口`);
      }
      await updateEnvFileValue(webPortConfigPath(), "PORT", String(port));
      await db.setSetting("webPort", String(port));
      console.info(`[Settings] web port updated ${currentPort} -> ${port}; scheduling service restart`);
      schedulePanelRestart("web port change");
      return { success: true, port, restartScheduled: true };
    }),

  updateBackendPort: adminProcedure
    .input(z.object({ port: z.number().int().min(1).max(65535).nullable() }))
    .mutation(async ({ input }) => {
      if (!canManageListenPorts()) {
        if (isDockerRuntime()) {
          throw new Error("Docker 部署的后端端口由宿主机 docker-compose.yml 的 ports 映射管理（容器内固定 Web 54321 / Agent 专用 54322），面板内不支持修改。");
        }
        throw new Error("当前环境不支持在后台修改后端监听端口，请在服务环境变量或启动脚本中修改。");
      }
      const nextPort = input.port === null ? null : normalizePort(input.port);
      const result = await syncBackendListener(nextPort);
      await updateEnvFileValue(webPortConfigPath(), "BACKEND_PORT", nextPort ? String(nextPort) : null);
      await db.setSetting("backendPort", nextPort ? String(nextPort) : null);
      console.info(
        `[Settings] backend port updated -> ${nextPort ? String(nextPort) : "shared"}`
          + ` (sharedWithWebPort=${result.sharedWithWebPort})`,
      );
      return {
        success: true,
        port: result.configuredPort,
        sharedWithWebPort: result.sharedWithWebPort,
      };
    }),

  panelUrlRolloutStatus: adminProcedure.query(() => {
    return getPanelUrlRolloutStatus();
  }),

  triggerPanelUrlRollout: adminProcedure.mutation(async () => {
    const configured = await getConfiguredPanelUrl();
    if (!configured) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "请先保存有效的 Agent 连接地址" });
    }
    return startPanelUrlRollout({
      targetPanelUrl: configured,
      previousPanelUrl: configured,
    });
  }),

  dismissPanelUrlRolloutAlert: adminProcedure
    .input(z.object({ rolloutId: z.string().min(1).max(128).optional() }).optional())
    .mutation(({ input }) => {
      return dismissPanelUrlRolloutAlert(input?.rolloutId);
    }),

  backupSummary: adminProcedure.query(async () => {
    return getPanelDataSummary();
  }),

  exportPanelBackup: adminProcedure
    .input(z.object({
      password: z.string().max(256).optional().default(""),
    }).optional().default({ password: "" }))
    .mutation(async ({ input }) => {
      const password = String(input?.password || "");
      if (password && password.length < 8) {
        throw new Error("备份密码至少需要 8 位");
      }
      const settings = await db.getAllSettings();
      const snapshot = await exportMigrationSnapshot(settings.panelPublicUrl || undefined);
      const backupSnapshot = pruneMigrationSnapshotForPanelBackup(snapshot);
      const backup = createPanelBackupEnvelope(backupSnapshot, password);
      const timestamp = new Date(snapshot.exportedAt).toISOString().slice(0, 19).replace(/[:T]/g, "-");
      console.info(`[Backup] Exported panel backup encrypted=${backup.encrypted} users=${backupSnapshot.tables.users?.length || 0} hosts=${backupSnapshot.tables.hosts?.length || 0}`);
      return {
        filename: `justforward-backup-v${APP_VERSION}-${timestamp}.jfbak`,
        mimeType: "application/json;charset=utf-8",
        content: JSON.stringify(backup, null, 2),
        encrypted: backup.encrypted,
        summary: summarizeMigrationSnapshot(backupSnapshot),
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
      try {
        snapshot = decryptMigrationSnapshotBackup(input.content, input.password);
      } catch (error) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: error instanceof Error ? error.message : "备份文件解析失败",
        });
      }
      const fingerprint = crypto.createHash("sha256").update(input.content, "utf8").digest("hex");
      const [previousFingerprint, previousResultRaw] = await Promise.all([
        db.getSetting("lastPanelBackupImportFingerprint"),
        db.getSetting("lastPanelBackupImportResult"),
      ]);
      if (previousFingerprint === fingerprint && previousResultRaw) {
        try {
          const previousResult = JSON.parse(previousResultRaw);
          if (previousResult?.success === true) {
            console.warn(`[Backup] Ignored duplicate backup import fingerprint=${fingerprint.slice(0, 12)}`);
            return { ...previousResult, alreadyImported: true };
          }
        } catch {
          // An invalid cached summary must not block a legitimate restore.
        }
      }

      const importedHostIds = new Set<number>();
      const result = await importMigrationSnapshot(snapshot, {
        targetPanelUrl: input.targetPanelUrl || undefined,
        onImportedIds: (ids) => {
          Object.values(ids.hosts || {}).forEach((id) => {
            const hostId = Number(id);
            if (Number.isInteger(hostId) && hostId > 0) importedHostIds.add(hostId);
          });
        },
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
      result.agentValidation = {
        requestedHosts: importedHostIds.size,
        reachedHosts,
        pendingHosts: Math.max(0, importedHostIds.size - reachedHosts),
      };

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

  databaseSwitchStatus: adminProcedure.query(() => {
    return getDatabaseSwitchStatus();
  }),

  testDatabaseSwitchTarget: adminProcedure
    .input(databaseConfigInput)
    .mutation(async ({ input }) => {
      return testDatabaseSwitchTarget(input as DatabaseConfig);
    }),

  startDatabaseSwitch: adminProcedure
    .input(z.object({
      target: databaseConfigInput,
      confirmed: z.literal(true),
    }))
    .mutation(({ input }) => {
      return startDatabaseSwitch(input.target as DatabaseConfig);
    }),

  databaseSwitchJob: adminProcedure
    .input(z.object({ jobId: z.string().min(1) }))
    .query(({ input }) => getDatabaseSwitchJob(input.jobId)),

  checkUpdate: adminProcedure
    .input(z.object({ force: z.boolean().optional() }).optional())
    .query(async ({ input }) => {
      const force = !!input?.force;
      console.info(`[Update] Checking latest version${force ? " (force)" : ""}`);
      return checkPanelUpdateTask(force);
    }),

  upgradeStatus: adminProcedure.query(async () => {
    const all = await db.getAllSettings();
    const githubAccelerator = githubAcceleratorSettingsFromRecord(all);
    const deploymentInfo = getDeploymentInfo(panelUpdateGithubAccelerator(githubAccelerator));
    return {
      currentVersion: APP_VERSION,
      currentAgentVersion: AGENT_VERSION,
      repoUrl: REPO_URL,
      update: lastUpdateInfo,
      job: upgradeJob,
      upgradeEnabled: isPanelUpgradeEnabled(),
      autoCheckEnabled: isUpdateAutoCheckEnabled(all),
      githubAccelerator,
      ...deploymentInfo,
    };
  }),

  panelLogs: adminProcedure
    .input(logPageInputSchema.optional())
    .query(async ({ input }) => {
      const page = await getPanelLogPage({
        level: input?.level || "all",
        limit: input?.limit,
        offset: input?.offset,
        all: input?.all,
      });
      return {
        ...page,
        checkedAt: new Date().toISOString(),
      };
    }),

  exportPanelLogs: adminProcedure
    .input(z.object({ level: panelLogLevelSchema.default("all") }).optional())
    .mutation(async ({ input }) => {
      const level = input?.level || "all";
      const exported = await formatPanelLogsForExport(level, {
        "App Version": APP_VERSION,
        "Agent Version": AGENT_VERSION,
        "Repository": REPO_URL,
      });
      const timestamp = exported.generatedAt.replace(/[:.]/g, "-");
      console.info(`[PanelLogs] Exported panel logs level=${level} count=${exported.count}`);
      return {
        filename: `justforward-panel-logs-${level}-${timestamp}.txt`,
        mimeType: "text/plain;charset=utf-8",
        content: exported.content,
        count: exported.count,
      };
    }),

  clearPanelLogs: adminProcedure.mutation(async () => {
    await clearPanelLogs();
    console.info("[PanelLogs] Cleared panel logs");
    return { success: true };
  }),

  startUpgrade: adminProcedure
    .input(z.object({ targetVersion: z.string().min(1).max(64).optional() }).optional())
    .mutation(async ({ input }) => {
      return startPanelUpgradeTask(input?.targetVersion);
    }),
});
