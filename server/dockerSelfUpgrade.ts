import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { APP_VERSION, isReleaseSemver } from "../shared/versions";
import { isDockerRuntime } from "./backendListener";

export const DEFAULT_PANEL_RUNTIME_ROOT = "/data/.panel-runtime";
const MAX_APP_LAYER_BYTES = 40 * 1024 * 1024;
const MAX_APP_LAYER_UNCOMPRESSED_BYTES = MAX_APP_LAYER_BYTES * 4;
const REGISTRY_FETCH_TIMEOUT_MS = 60_000;
const REQUIRED_BUNDLE_FILES = [
  "dist/index.js",
  "dist/reset-admin-password.js",
  "dist/migrate-legacy.js",
  "client/dist/index.html",
  "package.json",
] as const;

export type OciManifestLayer = {
  mediaType?: string;
  size?: number;
  digest: string;
};

export type OciImageConfig = {
  config?: {
    Labels?: Record<string, string>;
    Env?: string[];
  };
  container_config?: {
    Labels?: Record<string, string>;
  };
  history?: Array<{
    created_by?: string;
    empty_layer?: boolean;
  }>;
};

export type InstalledOverlayState = {
  version: string;
  agentVersion: string;
  releaseDir: string;
  imageRef: string;
  manifestDigest: string;
  installedAt: string;
};

export function getPanelRuntimeRoot(): string {
  const configured = String(process.env.JUSTFORWARD_PANEL_RUNTIME_DIR || "").trim();
  return configured || DEFAULT_PANEL_RUNTIME_ROOT;
}

export function canRunDockerSelfUpgrade(): boolean {
  return isDockerRuntime() || Boolean(String(process.env.JUSTFORWARD_PANEL_RUNTIME_DIR || "").trim());
}

function normalizeVersion(version: string | null | undefined): string {
  return String(version || "").trim().replace(/^v/i, "");
}

function parseDockerImageRef(image: string) {
  const trimmed = image.trim();
  const explicitHttp = /^http:\/\//i.test(trimmed);
  const value = trimmed.replace(/^https?:\/\//i, "").split("@")[0];
  const slashIndex = value.indexOf("/");
  const registry = slashIndex > 0 ? value.slice(0, slashIndex) : "ghcr.io";
  const rest = slashIndex > 0 ? value.slice(slashIndex + 1) : value;
  const lastSlash = rest.lastIndexOf("/");
  const lastColon = rest.lastIndexOf(":");
  const hasTag = lastColon > lastSlash;
  return {
    protocol: explicitHttp ? "http" : "https",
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

async function fetchRegistryBuffer(
  url: string,
  accept: string,
  scope: string,
  fetchImpl: typeof fetch,
): Promise<Buffer> {
  const headers: Record<string, string> = {
    Accept: accept,
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "User-Agent": `JustForward/${APP_VERSION}`,
  };
  let res = await fetchImpl(url, {
    cache: "no-store",
    headers,
    signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS),
  });
  if (res.status === 401) {
    const challenge = parseBearerChallenge(res.headers.get("www-authenticate"));
    await res.body?.cancel?.().catch(() => {});
    if (challenge?.realm) {
      const tokenUrl = new URL(challenge.realm);
      if (tokenUrl.protocol !== "https:" && tokenUrl.protocol !== "http:") {
        throw new Error(`Docker 镜像认证地址协议不受支持：${tokenUrl.protocol}`);
      }
      if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
      tokenUrl.searchParams.set("scope", challenge.scope || scope);
      const tokenRes = await fetchImpl(tokenUrl, {
        cache: "no-store",
        headers: { "User-Agent": `JustForward/${APP_VERSION}` },
        signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS),
      });
      if (!tokenRes.ok) throw new Error(`Docker 镜像令牌请求失败：${tokenRes.status} ${tokenRes.statusText}`);
      const tokenData = await tokenRes.json() as { token?: string; access_token?: string };
      const token = tokenData.token || tokenData.access_token;
      if (!token) throw new Error("Docker 镜像令牌为空");
      res = await fetchImpl(url, {
        cache: "no-store",
        headers: { ...headers, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS),
      });
    }
  }
  if (!res.ok) throw new Error(`Docker 镜像资源拉取失败：${res.status} ${res.statusText}`);
  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

function assertSha256Digest(buffer: Buffer, expectedDigest: string, label: string) {
  const expected = String(expectedDigest || "").trim().toLowerCase();
  if (!expected.startsWith("sha256:")) {
    throw new Error(`${label} 缺少受支持的 sha256 校验摘要：${expectedDigest || "empty"}`);
  }
  const actual = `sha256:${crypto.createHash("sha256").update(buffer).digest("hex")}`;
  if (actual !== expected) {
    throw new Error(`${label} SHA-256 校验失败：期望 ${expected}，实际 ${actual}`);
  }
}

export function selectOciAppLayers(
  layers: OciManifestLayer[],
  config: OciImageConfig,
): OciManifestLayer[] {
  const nonEmptyHistory = Array.isArray(config.history)
    ? config.history.filter((entry) => !entry?.empty_layer)
    : [];

  if (nonEmptyHistory.length === layers.length && layers.length > 0) {
    const selected: OciManifestLayer[] = [];
    for (let i = 0; i < layers.length; i += 1) {
      const cmd = String(nonEmptyHistory[i]?.created_by || "");
      if (/\bCOPY\b.*\s(?:\.\/|\/app(?:\/|$))/i.test(cmd) && !/docker-entrypoint\.sh/i.test(cmd)) {
        selected.push(layers[i]);
      }
    }
    if (selected.length > 0) return selected;
  }

  // Fallback when a mirror rewrites history: pick layers after the large Node/base layers.
  let startIndex = 0;
  for (let i = 0; i < layers.length; i += 1) {
    if ((layers[i]?.size ?? 0) > MAX_APP_LAYER_BYTES) {
      startIndex = i + 1;
    }
  }
  const fallback = layers.slice(startIndex).filter((layer) => (layer.size ?? 0) <= MAX_APP_LAYER_BYTES);
  if (fallback.length > 0) return fallback;
  throw new Error("未能从目标镜像清单中识别面板应用层");
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero >= 0 ? zero : length).toString("utf8");
}

function readTarOctal(buf: Buffer, start: number, length: number): number {
  const first = buf[start];
  // Support GNU base-256 binary size encoding for completeness.
  if ((first & 0x80) !== 0) {
    let value = 0;
    for (let i = start + 1; i < start + length; i += 1) {
      value = value * 256 + buf[i];
    }
    return value;
  }
  const text = readTarString(buf, start, length).trim();
  if (!text) return 0;
  const parsed = Number.parseInt(text, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid tar octal number: ${text}`);
  }
  return parsed;
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const len = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0 || offset + len > data.length) break;
    const record = data.subarray(space + 1, offset + len).toString("utf8").replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) {
      result[record.slice(0, eq)] = record.slice(eq + 1);
    }
    offset += len;
  }
  return result;
}

function normalizeAppTarEntryPath(rawPath: string): string | null {
  const unix = rawPath.replace(/\\/g, "/");
  if (unix.includes("\0")) {
    throw new Error(`Tar entry contains null byte: ${rawPath}`);
  }
  const withoutLeadingDot = unix.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (!withoutLeadingDot || withoutLeadingDot === "app" || withoutLeadingDot === "app/") {
    return null;
  }
  if (!withoutLeadingDot.startsWith("app/")) {
    return null;
  }
  const relative = withoutLeadingDot.slice("app/".length).replace(/\/+$/, "");
  if (!relative) return null;
  const segments = relative.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.includes(":")) {
      throw new Error(`Unsafe tar entry path rejected: ${rawPath}`);
    }
  }
  return segments.join("/");
}

export function extractOciAppLayerTarGz(compressed: Buffer, destDir: string): number {
  const tar = zlib.gunzipSync(compressed, { maxOutputLength: MAX_APP_LAYER_UNCOMPRESSED_BYTES });
  const resolvedRoot = path.resolve(destDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });

  let offset = 0;
  let extractedFiles = 0;
  let paxOverrides: Record<string, string> = {};
  let gnuLongName: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }
    offset += 512;

    const namePart = readTarString(header, 0, 100);
    const prefixPart = readTarString(header, 345, 155);
    const typeFlag = String.fromCharCode(header[156]);
    const headerSize = readTarOctal(header, 124, 12);
    const paxSize = paxOverrides.size ? Number.parseInt(paxOverrides.size, 10) : NaN;
    const size = Number.isFinite(paxSize) && paxSize >= 0 ? paxSize : headerSize;
    const mode = readTarOctal(header, 100, 8) & 0o777;

    if (offset + size > tar.length) {
      throw new Error("Truncated tar entry payload");
    }
    const payload = tar.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    if (typeFlag === "x") {
      paxOverrides = { ...paxOverrides, ...parsePaxRecords(payload) };
      continue;
    }
    if (typeFlag === "g") {
      // Global PAX headers apply to metadata only; ignore safely.
      continue;
    }
    if (typeFlag === "L") {
      gnuLongName = payload.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const rawName = paxOverrides.path || gnuLongName || (prefixPart ? `${prefixPart}/${namePart}` : namePart);
    paxOverrides = {};
    gnuLongName = null;

    const normalized = normalizeAppTarEntryPath(rawName);
    if (!normalized) {
      continue;
    }

    // Reject symlinks, hardlinks, FIFOs, devices, etc. inside the app overlay.
    if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5") {
      throw new Error(`Unsupported tar entry type (${typeFlag}) for ${rawName}`);
    }

    const targetPath = path.resolve(resolvedRoot, normalized);
    if (targetPath !== resolvedRoot && !targetPath.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`Tar entry escapes destination directory: ${rawName}`);
    }

    if (typeFlag === "5") {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, payload, { mode: mode || 0o644 });
    extractedFiles += 1;
  }

  return extractedFiles;
}

export async function installDockerPanelOverlayFromRegistry(options: {
  targetVersion: string;
  imageRef: string;
  arch?: string;
  runtimeRoot?: string;
  fetchImpl?: typeof fetch;
  onLog?: (message: string) => void;
}): Promise<InstalledOverlayState> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.onLog ?? (() => {});
  const normalizedTarget = normalizeVersion(options.targetVersion);
  if (!isReleaseSemver(normalizedTarget)) {
    throw new Error(`目标版本号格式无效：${options.targetVersion}`);
  }

  const runtimeRoot = path.resolve(options.runtimeRoot || getPanelRuntimeRoot());
  const image = parseDockerImageRef(options.imageRef);
  const scope = `repository:${image.repository}:pull`;
  const base = `${image.protocol}://${image.registry}/v2/${image.repository}`;
  const manifestAccept = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");

  log(`[JustForward] Checking release assets for ${options.imageRef}...`);
  const topBuf = await fetchRegistryBuffer(`${base}/manifests/${encodeURIComponent(image.tag)}`, manifestAccept, scope, fetchImpl);
  let manifest = JSON.parse(topBuf.toString("utf8")) as any;
  let manifestDigest = `sha256:${crypto.createHash("sha256").update(topBuf).digest("hex")}`;

  const wantedArch = (options.arch || process.arch) === "arm64" ? "arm64" : "amd64";
  if (Array.isArray(manifest.manifests)) {
    const selected =
      manifest.manifests.find((item: any) => item?.platform?.os === "linux" && item?.platform?.architecture === wantedArch) ||
      manifest.manifests.find((item: any) => item?.platform?.os === "linux" && item?.platform?.architecture === "amd64") ||
      manifest.manifests.find((item: any) => item?.platform?.os === "linux") ||
      manifest.manifests[0];
    if (!selected?.digest) {
      throw new Error("Docker 镜像清单中未找到可用的 Linux 平台摘要");
    }
    manifestDigest = String(selected.digest);
    const platBuf = await fetchRegistryBuffer(`${base}/manifests/${encodeURIComponent(manifestDigest)}`, manifestAccept, scope, fetchImpl);
    assertSha256Digest(platBuf, manifestDigest, "平台镜像清单");
    manifest = JSON.parse(platBuf.toString("utf8"));
  }

  const configDigest = String(manifest?.config?.digest || "");
  if (!configDigest) throw new Error("Docker 镜像缺少 config digest");
  const configBuf = await fetchRegistryBuffer(
    `${base}/blobs/${encodeURIComponent(configDigest)}`,
    "application/vnd.oci.image.config.v1+json, application/vnd.docker.container.image.v1+json, application/json",
    scope,
    fetchImpl,
  );
  assertSha256Digest(configBuf, configDigest, "镜像配置");
  const config = JSON.parse(configBuf.toString("utf8")) as OciImageConfig;

  const labels = config.config?.Labels || config.container_config?.Labels || {};
  const envList = Array.isArray(config.config?.Env) ? config.config.Env : [];
  const envValue = (name: string) => {
    const prefix = `${name}=`;
    const found = envList.find((item) => item.startsWith(prefix));
    return found ? found.slice(prefix.length) : "";
  };
  const imageVersion = normalizeVersion(
    labels["org.opencontainers.image.version"] ||
    labels["org.justforward.version"] ||
    labels["io.justforward.version"] ||
    envValue("JUSTFORWARD_IMAGE_VERSION") ||
    envValue("JUSTFORWARD_VERSION"),
  );
  if (!imageVersion || imageVersion !== normalizedTarget) {
    throw new Error(`镜像版本校验不匹配：期望 v${normalizedTarget}，实际 ${imageVersion ? `v${imageVersion}` : "未知"}`);
  }
  const agentVersion = normalizeVersion(envValue("JUSTFORWARD_AGENT_VERSION")) || normalizedTarget;

  const layers: OciManifestLayer[] = Array.isArray(manifest?.layers) ? manifest.layers : [];
  const appLayers = selectOciAppLayers(layers, config);
  log(`[JustForward] Pulling image layers (${appLayers.length} app layers)...`);

  const releasesRoot = path.join(runtimeRoot, "releases");
  fs.mkdirSync(releasesRoot, { recursive: true });
  const stagingDir = path.join(runtimeRoot, `staging-${normalizedTarget}-${crypto.randomBytes(6).toString("hex")}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    let totalFiles = 0;
    for (const layer of appLayers) {
      const layerBuf = await fetchRegistryBuffer(
        `${base}/blobs/${encodeURIComponent(layer.digest)}`,
        "application/octet-stream",
        scope,
        fetchImpl,
      );
      if (layerBuf.length > MAX_APP_LAYER_BYTES) {
        throw new Error(`镜像应用层体积超限：${layerBuf.length} 字节（上限 ${MAX_APP_LAYER_BYTES} 字节）`);
      }
      assertSha256Digest(layerBuf, layer.digest, `镜像应用层 ${layer.digest.slice(0, 19)}`);
      totalFiles += extractOciAppLayerTarGz(layerBuf, stagingDir);
    }

    for (const requiredFile of REQUIRED_BUNDLE_FILES) {
      const fullPath = path.join(stagingDir, requiredFile);
      if (!fs.existsSync(fullPath) || fs.statSync(fullPath).size <= 0) {
        throw new Error(`升级包完整性校验失败，缺少文件：${requiredFile}`);
      }
    }

    const releaseDir = path.join(releasesRoot, `v${normalizedTarget}`);
    const installedAt = new Date().toISOString();
    const state: InstalledOverlayState = {
      version: normalizedTarget,
      agentVersion,
      releaseDir,
      imageRef: options.imageRef,
      manifestDigest,
      installedAt,
    };
    fs.writeFileSync(path.join(stagingDir, "release.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");

    fs.rmSync(releaseDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, releaseDir);

    const currentPointerPath = path.join(runtimeRoot, "current.json");
    const tmpPointerPath = `${currentPointerPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPointerPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPointerPath, currentPointerPath);

    // Clean up older release versions and any stale staging directories.
    for (const entry of fs.readdirSync(releasesRoot, { withFileTypes: true })) {
      if (entry.name !== `v${normalizedTarget}`) {
        fs.rmSync(path.join(releasesRoot, entry.name), { recursive: true, force: true });
      }
    }
    for (const entry of fs.readdirSync(runtimeRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith("staging-")) {
        fs.rmSync(path.join(runtimeRoot, entry.name), { recursive: true, force: true });
      }
    }

    log(`[JustForward] Downloaded newer image bundle (${totalFiles} files verified).`);
    log(`[JustForward] Container restarting into v${normalizedTarget}...`);
    return state;
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}
