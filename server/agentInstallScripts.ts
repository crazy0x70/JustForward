import fs from "node:fs";
import { AGENT_VERSION, isReleaseSemver } from "../shared/versions";
import { JUSTFORWARD_RUNTIME_VERSION } from "../shared/runtimeBuild";

declare const __JUSTFORWARD_INSTALL_AGENT_SH__: string | undefined;

const DEFAULTS_START_MARKER = "# --- BEGIN JUSTFORWARD PANEL DEFAULTS ---";
const DEFAULTS_END_MARKER = "# --- END JUSTFORWARD PANEL DEFAULTS ---";

let cachedTemplate: string | null = null;

function loadCanonicalInstallScriptTemplate(): string {
  if (typeof __JUSTFORWARD_INSTALL_AGENT_SH__ === "string" && __JUSTFORWARD_INSTALL_AGENT_SH__.length > 0) {
    return __JUSTFORWARD_INSTALL_AGENT_SH__;
  }
  if (cachedTemplate === null) {
    cachedTemplate = fs
      .readFileSync(new URL("../scripts/install-agent.sh", import.meta.url), "utf8")
      .replace(/\r\n/g, "\n");
  }
  return cachedTemplate;
}

function normalizeReleaseVersion(version: string | null | undefined) {
  return String(version || "").trim().replace(/^v/i, "").trim();
}

function getPreviousReleaseVersion(version: string) {
  const normalized = normalizeReleaseVersion(version);
  const match = normalized.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return "";
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(patch) || patch <= 0) return "";
  return `${match[1]}.${match[2]}.${patch - 1}`;
}

export type AgentInstallScriptOptions = {
  githubAcceleratorEnabled?: boolean;
  githubAcceleratorUrl?: string | null;
  defaultToken?: string | null;
  releaseVersion?: string | null;
};

function shellQuote(value: string) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * 基于唯一规范脚本 `scripts/install-agent.sh` 生成带面板默认配置的 JustForward Go Agent
 * 一键安装/升级/卸载脚本（纯 POSIX /bin/sh 兼容，支持 Alpine/OpenRC、systemd、SysV 及容器无 init 回退；
 * 生产环境由 esbuild 编译期内联，无需在运行时镜像中携带 `scripts/` 目录）。
 */
export function generateInstallScript(defaultPanelUrl: string, options: AgentInstallScriptOptions = {}): string {
  const candidateReleaseVersion = normalizeReleaseVersion(
    options.releaseVersion !== undefined ? options.releaseVersion : AGENT_VERSION,
  );
  const defaultReleaseVersion = isReleaseSemver(candidateReleaseVersion) ? candidateReleaseVersion : "";
  const fallbackReleaseVersion = defaultReleaseVersion ? getPreviousReleaseVersion(defaultReleaseVersion) : "";
  const defaultGithubAcceleratorUrl = String(options.githubAcceleratorUrl || "").trim().replace(/\/+$/, "");
  const defaultGithubAcceleratorEnabled = !!options.githubAcceleratorEnabled && !!defaultGithubAcceleratorUrl;
  const defaultToken = String(options.defaultToken || "").trim();

  const template = loadCanonicalInstallScriptTemplate();
  const startIdx = template.indexOf(DEFAULTS_START_MARKER);
  const endIdx = startIdx >= 0 ? template.indexOf(DEFAULTS_END_MARKER, startIdx) : -1;
  if (startIdx < 0 || endIdx < 0) {
    throw new Error("Canonical scripts/install-agent.sh is missing panel defaults markers");
  }

  const defaultsBlock = [
    DEFAULTS_START_MARKER,
    `PANEL_URL_DEFAULT=${shellQuote(defaultPanelUrl)}`,
    `TOKEN_DEFAULT=${shellQuote(defaultToken)}`,
    `RELEASE_VERSION="\${JUSTFORWARD_AGENT_RELEASE_VERSION:-${defaultReleaseVersion}}"`,
    ...(defaultReleaseVersion
      ? [
        fallbackReleaseVersion
          ? `FALLBACK_RELEASE_VERSION="\${FALLBACK_RELEASE_VERSION:-${fallbackReleaseVersion}}"`
          : 'FALLBACK_RELEASE_VERSION="${FALLBACK_RELEASE_VERSION:-}"',
      ]
      : []),
    `GITHUB_ACCELERATOR_DEFAULT_ENABLED="${defaultGithubAcceleratorEnabled ? "true" : "false"}"`,
    `GITHUB_ACCELERATOR_DEFAULT_URL=${shellQuote(defaultGithubAcceleratorUrl)}`,
    `RUNTIME_VERSION="\${JUSTFORWARD_RUNTIME_VERSION:-${JUSTFORWARD_RUNTIME_VERSION}}"`,
    DEFAULTS_END_MARKER,
  ].join("\n");

  return (
    template.slice(0, startIdx)
    + defaultsBlock
    + template.slice(endIdx + DEFAULTS_END_MARKER.length)
  );
}
