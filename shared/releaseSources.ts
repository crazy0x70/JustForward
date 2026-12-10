export type ReleaseSourceId = "github" | "cnb";

export const DEFAULT_GITHUB_REPO_SLUG = "crazy0x70/JustForward";
export const GITHUB_REPO_URL = "https://github.com/crazy0x70/JustForward";
export const CNB_REPO_URL = "https://cnb.cool/crazy0x70/JustForward";
export const GHCR_DOCKER_IMAGE = "ghcr.io/crazy0x70/justforward";
export const CNB_DOCKER_IMAGE = "docker.cnb.cool/crazy0x70/justforward";
export const GITHUB_AGENT_INSTALLER_RAW_URL = "https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh";
export const CNB_AGENT_INSTALLER_RAW_URL = "https://cnb.cool/crazy0x70/JustForward/-/git/raw/main/scripts/install-agent.sh";

const TARGET_SLUG = DEFAULT_GITHUB_REPO_SLUG.toLowerCase();

export const isCnbHostname = (hostname: string) => {
  const host = String(hostname || "").trim().toLowerCase();
  return host === "cnb.cool" || host === "cnb.build";
};

export function isCnbUrl(value: unknown) {
  try {
    const parsed = new URL(String(value || ""));
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && isCnbHostname(parsed.hostname);
  } catch { return false; }
}

export function translateGithubUrlToCnb(sourceUrl: string): string | null {
  try {
    const parsed = new URL(String(sourceUrl || "").trim());
    const host = parsed.hostname.toLowerCase(), parts = parsed.pathname.split("/").filter(Boolean);
    if (host === "raw.githubusercontent.com" && parts.length >= 4 && `${parts[0]}/${parts[1]}`.toLowerCase() === TARGET_SLUG) {
      return `${CNB_REPO_URL}/-/git/raw/${parts.slice(2).join("/")}`;
    }
    if (host === "github.com" && parts.length >= 4 && `${parts[0]}/${parts[1].replace(/\.git$/i, "")}`.toLowerCase() === TARGET_SLUG) {
      if (parts[2] === "releases" && parts[3] === "download" && parts.length >= 6) return `${CNB_REPO_URL}/-/releases/download/${parts.slice(4).join("/")}`;
      if (parts[2] === "raw" && parts.length >= 5) return `${CNB_REPO_URL}/-/git/raw/${parts.slice(3).join("/")}`;
    }
    if (host === "api.github.com" && parts.length >= 4 && parts[0] === "repos" && `${parts[1]}/${parts[2]}`.toLowerCase() === TARGET_SLUG
      && parts[3] === "releases" && (parts.length === 4 || (parts.length === 5 && parts[4] === "latest"))) {
      return `${CNB_REPO_URL}/-/releases`;
    }
    return null;
  } catch { return null; }
}

export const orderedReleaseSources = (preferred?: ReleaseSourceId | null): ReleaseSourceId[] =>
  preferred === "cnb" ? ["cnb", "github"] : ["github", "cnb"];

export function releaseDownloadCandidates(githubUrl: string, preferred?: ReleaseSourceId | null): string[] {
  const sourceUrl = String(githubUrl || "").trim();
  if (!sourceUrl) return [];
  const cnbUrl = translateGithubUrlToCnb(sourceUrl);
  return !cnbUrl ? [sourceUrl] : preferred === "cnb" ? [cnbUrl, sourceUrl] : [sourceUrl, cnbUrl];
}

function stripDockerImageTagAndDigest(imageRef: string) {
  const clean = String(imageRef || "").trim().replace(/^https?:\/\//i, "").trim().split("@")[0] || "";
  const lastColon = clean.lastIndexOf(":");
  return lastColon > clean.lastIndexOf("/") ? clean.slice(0, lastColon) : clean;
}

export function isOfficialJustForwardDockerImage(imageRef?: string | null) {
  const trimmed = String(imageRef || "").trim();
  if (!trimmed) return true;
  const base = stripDockerImageTagAndDigest(trimmed).toLowerCase();
  return base === GHCR_DOCKER_IMAGE || base === CNB_DOCKER_IMAGE;
}

export function dockerImageCandidatesForVersion(version: string, preferred?: ReleaseSourceId | null, configuredImage?: string | null): string[] {
  const normalized = String(version || "").trim().replace(/^v/i, ""), rawImage = String(configuredImage || "").trim();
  if (rawImage && !isOfficialJustForwardDockerImage(rawImage)) return [`${stripDockerImageTagAndDigest(rawImage)}:v${normalized}`];
  const ghcr = `${GHCR_DOCKER_IMAGE}:v${normalized}`, cnb = `${CNB_DOCKER_IMAGE}:v${normalized}`;
  const preferCnb = preferred === "cnb" || (!preferred && !!rawImage && stripDockerImageTagAndDigest(rawImage).toLowerCase() === CNB_DOCKER_IMAGE);
  return preferCnb ? [cnb, ghcr] : [ghcr, cnb];
}

export const shellSingleQuote = (value: unknown) => `'${String(value ?? "").replace(/'/g, `'\\''`)}'`;

export function buildDockerComposePanelCommand(options?: { targetVersion?: string | null }) {
  const normalized = String(options?.targetVersion || "").trim().replace(/^v/i, "");
  if (!normalized || !/^[0-9A-Za-z._-]+$/.test(normalized)) return "docker compose pull && docker compose up -d";
  return `sed -i.bak -E 's#(image:[[:space:]]*[^:@[:space:]]+)(:[^[:space:]]+)?#\\1:v${normalized}#' docker-compose.yml && rm -f docker-compose.yml.bak && docker compose pull && docker compose up -d`;
}

export function buildAgentInstallerCommand(options: { action: "install" | "uninstall"; panelUrl?: string; token?: string }) {
  const args: string[] = [];
  if (options.action === "uninstall") args.push("--uninstall");
  if (options.panelUrl) args.push("--panel", shellSingleQuote(options.panelUrl));
  if (options.action !== "uninstall" && options.token) args.push("--token", shellSingleQuote(options.token));
  const bootstrap = [
    `g=${GITHUB_AGENT_INSTALLER_RAW_URL}`, `c=${CNB_AGENT_INSTALLER_RAW_URL}`,
    'd(){ x=$(curl -fsSL --connect-timeout 4 --max-time 30 "$1" 2>/dev/null) || return 1; case "$x" in "#!/bin/sh"*) printf "%s\\n" "$x";; *) return 1;; esac; }',
    'td=$(mktemp -d 2>/dev/null || mktemp -d -t jf)',
    '(curl -fsSI -o /dev/null --connect-timeout 2 --max-time 3 "$g" 2>/dev/null && printf github >"$td/g" && ln "$td/g" "$td/w" 2>/dev/null; : >"$td/dg") & p1=$!',
    '(curl -fsSI -o /dev/null --connect-timeout 2 --max-time 3 "$c" 2>/dev/null && printf cnb >"$td/c" && ln "$td/c" "$td/w" 2>/dev/null; : >"$td/dc") & p2=$!',
    'i=0; while [ "$i" -lt 35 ] && [ ! -s "$td/w" ] && { [ ! -f "$td/dg" ] || [ ! -f "$td/dc" ]; }; do sleep 0.1 2>/dev/null || { sleep 1; i=$((i+9)); }; i=$((i+1)); done',
    'w=$(cat "$td/w" 2>/dev/null || true); kill "$p1" "$p2" 2>/dev/null || true; wait "$p1" 2>/dev/null || true; wait "$p2" 2>/dev/null || true; rm -rf "$td" 2>/dev/null || true',
    'if [ "$w" = cnb ]; then u1=$c; r1=cnb; u2=$g; r2=github; else u1=$g; r1=github; u2=$c; r2=cnb; fi',
    '{ { s=$(d "$u1") && r=$r1; } || { s=$(d "$u2") && r=$r2; }; } && printf "%s\\n" "$s" | JUSTFORWARD_RELEASE_SOURCE="$r" sh -s -- "$@"',
  ].join("; ");
  return `sh -c '${bootstrap}' _${args.length ? ` ${args.join(" ")}` : ""}`;
}
