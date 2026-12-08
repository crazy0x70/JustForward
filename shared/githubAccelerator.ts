export type GithubAcceleratorConfig = {
  enabled?: boolean;
  url?: string | null;
};

export type GithubAcceleratorSettings = GithubAcceleratorConfig & {
  panelUpdateEnabled?: boolean;
};

export type EffectiveGithubAccelerator = {
  enabled: boolean;
  url: string;
};

export const DEFAULT_GITHUB_REPO_SLUG = "crazy0x70/JustForward";
export const CNB_REPO_URL = "https://cnb.cool/crazy0x70/JustForward";
export const CNB_DOCKER_IMAGE = "docker.cnb.cool/crazy0x70/justforward";

export const AGENT_INSTALLER_RAW_URL =
  "https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh";

export function normalizeGithubAcceleratorUrl(value: unknown) {
  const url = String(value || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s]+$/i.test(url)) return "";
  try {
    const parsed = new URL(url);
    if (parsed.search || parsed.hash) return "";
    return url;
  } catch {
    return "";
  }
}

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

export function parseCnbAcceleratorTarget(value: unknown): { origin: string; hostname: string; slug: string; repoBase: string } | null {
  const normalized = normalizeGithubAcceleratorUrl(value);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    if (!isCnbHostname(parsed.hostname)) return null;
    const rawPath = parsed.pathname.split("/-/")[0] || "";
    const segments = rawPath.split("/").filter(Boolean);
    let slug = "";
    if (segments.length === 0) {
      slug = DEFAULT_GITHUB_REPO_SLUG;
    } else if (segments.length >= 2) {
      const repo = segments[1].replace(/\.git$/i, "");
      if (!segments[0] || !repo) return null;
      slug = `${segments[0]}/${repo}`;
    } else {
      return null;
    }
    return {
      origin: parsed.origin,
      hostname: parsed.hostname.toLowerCase(),
      slug,
      repoBase: `${parsed.origin}/${slug}`,
    };
  } catch {
    return null;
  }
}

export function cnbDockerImageFromAccelerator(config?: GithubAcceleratorConfig | null): string | null {
  const accelerator = effectiveGithubAccelerator(config);
  if (!accelerator.enabled) return null;
  const target = parseCnbAcceleratorTarget(accelerator.url);
  if (!target) return null;
  return `docker.${target.hostname}/${target.slug.toLowerCase()}`;
}

export function isGithubDownloadUrl(value: unknown) {
  try {
    const url = new URL(String(value || ""));
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const hostname = url.hostname.toLowerCase();
    return hostname === "github.com"
      || hostname.endsWith(".github.com")
      || hostname === "raw.githubusercontent.com"
      || hostname.endsWith(".githubusercontent.com");
  } catch {
    return false;
  }
}

export function effectiveGithubAccelerator(config?: GithubAcceleratorConfig | null): EffectiveGithubAccelerator {
  const url = normalizeGithubAcceleratorUrl(config?.url);
  return { enabled: !!config?.enabled && !!url, url };
}

export function panelUpdateGithubAccelerator(settings?: GithubAcceleratorSettings | null) {
  return effectiveGithubAccelerator({
    enabled: !!settings?.enabled && !!settings?.panelUpdateEnabled,
    url: settings?.url,
  });
}

function translateGithubUrlToCnb(sourceUrl: string, cnbTarget: { slug: string; repoBase: string }): string | null {
  try {
    const parsed = new URL(sourceUrl);
    const host = parsed.hostname.toLowerCase();
    const parts = parsed.pathname.split("/").filter(Boolean);
    const targetSlugLower = cnbTarget.slug.toLowerCase();

    if (host === "raw.githubusercontent.com" && parts.length >= 4) {
      const slug = `${parts[0]}/${parts[1]}`.toLowerCase();
      if (slug !== targetSlugLower) return null;
      return `${cnbTarget.repoBase}/-/git/raw/${parts.slice(2).join("/")}`;
    }

    if (host === "github.com" && parts.length >= 4) {
      const slug = `${parts[0]}/${parts[1].replace(/\.git$/i, "")}`.toLowerCase();
      if (slug !== targetSlugLower) return null;
      if (parts[2] === "releases" && parts[3] === "download" && parts.length >= 6) {
        return `${cnbTarget.repoBase}/-/releases/download/${parts.slice(4).join("/")}`;
      }
      if (parts[2] === "raw" && parts.length >= 5) {
        return `${cnbTarget.repoBase}/-/git/raw/${parts.slice(3).join("/")}`;
      }
      return null;
    }

    if (host === "api.github.com" && parts.length >= 4 && parts[0] === "repos") {
      const slug = `${parts[1]}/${parts[2]}`.toLowerCase();
      if (slug !== targetSlugLower) return null;
      if (parts[3] === "releases" && (parts.length === 4 || (parts.length === 5 && parts[4] === "latest"))) {
        return `${cnbTarget.repoBase}/-/releases`;
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

export function applyGithubAccelerator(value: string, config?: GithubAcceleratorConfig | null) {
  const sourceUrl = String(value || "").trim();
  const accelerator = effectiveGithubAccelerator(config);
  if (!accelerator.enabled || !isGithubDownloadUrl(sourceUrl)) return sourceUrl;
  if (sourceUrl === accelerator.url || sourceUrl.startsWith(`${accelerator.url}/`)) return sourceUrl;
  const cnbTarget = parseCnbAcceleratorTarget(accelerator.url);
  if (cnbTarget) {
    return translateGithubUrlToCnb(sourceUrl, cnbTarget) || sourceUrl;
  }
  return `${accelerator.url}/${sourceUrl}`;
}

export function githubDownloadCandidates(value: string, config?: GithubAcceleratorConfig | null) {
  const sourceUrl = String(value || "").trim();
  const acceleratedUrl = applyGithubAccelerator(sourceUrl, config);
  return acceleratedUrl && acceleratedUrl !== sourceUrl
    ? [acceleratedUrl, sourceUrl]
    : [sourceUrl];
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
  accelerator?: GithubAcceleratorConfig | null;
}) {
  const accelerator = effectiveGithubAccelerator(options.accelerator);
  const scriptUrl = applyGithubAccelerator(AGENT_INSTALLER_RAW_URL, accelerator);
  const panelArg = options.panelUrl ? ` --panel ${shellSingleQuote(options.panelUrl)}` : "";
  if (options.action === "uninstall") {
    return `curl -fsSL ${shellSingleQuote(scriptUrl)} | sh -s -- --uninstall${panelArg}`;
  }
  const tokenArg = options.token ? ` --token ${shellSingleQuote(options.token)}` : "";
  const acceleratorArg = accelerator.enabled
    ? ` --github-accelerator ${shellSingleQuote(accelerator.url)}`
    : "";
  return `curl -fsSL ${shellSingleQuote(scriptUrl)} | sh -s --${panelArg}${tokenArg}${acceleratorArg}`;
}
