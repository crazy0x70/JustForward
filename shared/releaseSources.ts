export type ReleaseSourceId = "github" | "cnb";

export const DEFAULT_GITHUB_REPO_SLUG = "crazy0x70/JustForward";
export const GITHUB_REPO_URL = "https://github.com/crazy0x70/JustForward";
export const CNB_REPO_URL = "https://cnb.cool/crazy0x70/JustForward";
export const GHCR_DOCKER_IMAGE = "ghcr.io/crazy0x70/justforward";
export const CNB_DOCKER_IMAGE = "docker.cnb.cool/crazy0x70/justforward";

export const GITHUB_AGENT_INSTALLER_RAW_URL =
  "https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh";
export const CNB_AGENT_INSTALLER_RAW_URL =
  "https://cnb.cool/crazy0x70/JustForward/-/git/raw/main/scripts/install-agent.sh";

const TARGET_SLUG_LOWER = DEFAULT_GITHUB_REPO_SLUG.toLowerCase();

export function isCnbHostname(hostname: string) {
  const host = String(hostname || "").trim().toLowerCase();
  return host === "cnb.cool" || host === "cnb.build";
}

export function isCnbUrl(value: unknown) {
  try {
    const parsed = new URL(String(value || ""));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return isCnbHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function translateGithubUrlToCnb(sourceUrl: string): string | null {
  try {
    const parsed = new URL(String(sourceUrl || "").trim());
    const host = parsed.hostname.toLowerCase();
    const parts = parsed.pathname.split("/").filter(Boolean);

    if (host === "raw.githubusercontent.com" && parts.length >= 4) {
      const slug = `${parts[0]}/${parts[1]}`.toLowerCase();
      if (slug !== TARGET_SLUG_LOWER) return null;
      return `${CNB_REPO_URL}/-/git/raw/${parts.slice(2).join("/")}`;
    }

    if (host === "github.com" && parts.length >= 4) {
      const slug = `${parts[0]}/${parts[1].replace(/\.git$/i, "")}`.toLowerCase();
      if (slug !== TARGET_SLUG_LOWER) return null;
      if (parts[2] === "releases" && parts[3] === "download" && parts.length >= 6) {
        return `${CNB_REPO_URL}/-/releases/download/${parts.slice(4).join("/")}`;
      }
      if (parts[2] === "raw" && parts.length >= 5) {
        return `${CNB_REPO_URL}/-/git/raw/${parts.slice(3).join("/")}`;
      }
      return null;
    }

    if (host === "api.github.com" && parts.length >= 4 && parts[0] === "repos") {
      const slug = `${parts[1]}/${parts[2]}`.toLowerCase();
      if (slug !== TARGET_SLUG_LOWER) return null;
      if (parts[3] === "releases" && (parts.length === 4 || (parts.length === 5 && parts[4] === "latest"))) {
        return `${CNB_REPO_URL}/-/releases`;
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

export function orderedReleaseSources(preferred?: ReleaseSourceId | null): ReleaseSourceId[] {
  return preferred === "cnb" ? ["cnb", "github"] : ["github", "cnb"];
}

export function releaseDownloadCandidates(githubUrl: string, preferred?: ReleaseSourceId | null): string[] {
  const sourceUrl = String(githubUrl || "").trim();
  if (!sourceUrl) return [];
  const cnbUrl = translateGithubUrlToCnb(sourceUrl);
  if (!cnbUrl) return [sourceUrl];
  return preferred === "cnb" ? [cnbUrl, sourceUrl] : [sourceUrl, cnbUrl];
}

function stripDockerImageTagAndDigest(imageRef: string) {
  const withoutScheme = String(imageRef || "").trim().replace(/^https?:\/\//i, "").trim();
  const withoutDigest = withoutScheme.split("@")[0] || "";
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  return lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
}

export function isOfficialJustForwardDockerImage(imageRef?: string | null) {
  const trimmed = String(imageRef || "").trim();
  if (!trimmed) return true;
  const base = stripDockerImageTagAndDigest(trimmed).toLowerCase();
  return base === GHCR_DOCKER_IMAGE || base === CNB_DOCKER_IMAGE;
}

export function dockerImageCandidatesForVersion(
  version: string,
  preferred?: ReleaseSourceId | null,
  configuredImage?: string | null,
): string[] {
  const normalized = String(version || "").trim().replace(/^v/i, "");
  const rawImage = String(configuredImage || "").trim();
  if (rawImage && !isOfficialJustForwardDockerImage(rawImage)) {
    return [`${stripDockerImageTagAndDigest(rawImage)}:v${normalized}`];
  }
  const ghcr = `${GHCR_DOCKER_IMAGE}:v${normalized}`;
  const cnb = `${CNB_DOCKER_IMAGE}:v${normalized}`;
  const preferCnb = preferred === "cnb"
    || (!preferred && rawImage && stripDockerImageTagAndDigest(rawImage).toLowerCase() === CNB_DOCKER_IMAGE);
  return preferCnb ? [cnb, ghcr] : [ghcr, cnb];
}

export function shellSingleQuote(value: unknown) {
  return `'${String(value ?? "").replace(/'/g, `'\\''`)}'`;
}

export function buildDockerComposePanelCommand(options?: {
  targetVersion?: string | null;
}) {
  const normalized = String(options?.targetVersion || "").trim().replace(/^v/i, "");
  if (!normalized || !/^[0-9A-Za-z._-]+$/.test(normalized)) {
    return "docker compose pull && docker compose up -d";
  }
  return `sed -i.bak -E 's#(image:[[:space:]]*[^:@[:space:]]+)(:[^[:space:]]+)?#\\1:v${normalized}#' docker-compose.yml && rm -f docker-compose.yml.bak && docker compose pull && docker compose up -d`;
}

export function buildAgentInstallerCommand(options: {
  action: "install" | "uninstall";
  panelUrl?: string;
  token?: string;
}) {
  const args: string[] = [];
  if (options.action === "uninstall") {
    args.push("--uninstall");
    if (options.panelUrl) {
      args.push("--panel", shellSingleQuote(options.panelUrl));
    }
  } else {
    if (options.panelUrl) {
      args.push("--panel", shellSingleQuote(options.panelUrl));
    }
    if (options.token) {
      args.push("--token", shellSingleQuote(options.token));
    }
  }
  const bootstrap = [
    `g=${GITHUB_AGENT_INSTALLER_RAW_URL}`,
    `c=${CNB_AGENT_INSTALLER_RAW_URL}`,
    'p(){ t=$(LC_ALL=C curl -fsSI -o /dev/null -w "%{time_total}" --connect-timeout 2 --max-time 3 "$1" 2>/dev/null) && printf "%s" "$t" || printf 999; }',
    'tg=$(p "$g")',
    'tc=$(p "$c")',
    'if LC_ALL=C awk "BEGIN{exit !(($tc+0) < ($tg+0))}" 2>/dev/null; then u1=$c; u2=$g; else u1=$g; u2=$c; fi',
    '{ s=$(curl -fsSL "$u1") || s=$(curl -fsSL "$u2"); } && printf "%s\\n" "$s" | sh -s -- "$@"',
  ].join("; ");
  const argSuffix = args.length > 0 ? ` ${args.join(" ")}` : "";
  return `sh -c '${bootstrap}' _${argSuffix}`;
}
