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

export function applyGithubAccelerator(value: string, config?: GithubAcceleratorConfig | null) {
  const sourceUrl = String(value || "").trim();
  const accelerator = effectiveGithubAccelerator(config);
  if (!accelerator.enabled || !isGithubDownloadUrl(sourceUrl)) return sourceUrl;
  if (sourceUrl === accelerator.url || sourceUrl.startsWith(`${accelerator.url}/`)) return sourceUrl;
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
