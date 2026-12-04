declare const __JUSTFORWARD_APP_VERSION__: string | undefined;
declare const __JUSTFORWARD_AGENT_VERSION__: string | undefined;

const RELEASE_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function normalizeVersionValue(value: string | null | undefined): string {
  return String(value ?? "").trim().replace(/^v/i, "").trim();
}

export function formatVersionLabel(version: string | null | undefined): string {
  const normalized = normalizeVersionValue(version);
  if (!normalized) return "";
  return /^\d/.test(normalized) ? `v${normalized}` : normalized;
}

export function isReleaseSemver(value: string | null | undefined): boolean {
  const normalized = normalizeVersionValue(value);
  return RELEASE_SEMVER_PATTERN.test(normalized)
    && !normalized.includes("..")
    && normalized !== "0.0.0-dev";
}

function readRuntimeEnv(key: string): string {
  if (typeof process === "undefined" || !process?.env) return "";
  return normalizeVersionValue(process.env[key]);
}

const BUILD_APP_VERSION =
  typeof __JUSTFORWARD_APP_VERSION__ === "string"
    ? normalizeVersionValue(__JUSTFORWARD_APP_VERSION__)
    : "";

const BUILD_AGENT_VERSION =
  typeof __JUSTFORWARD_AGENT_VERSION__ === "string"
    ? normalizeVersionValue(__JUSTFORWARD_AGENT_VERSION__)
    : "";

export const APP_VERSION: string =
  readRuntimeEnv("JUSTFORWARD_APP_VERSION")
  || readRuntimeEnv("JUSTFORWARD_VERSION")
  || readRuntimeEnv("JUSTFORWARD_IMAGE_VERSION")
  || BUILD_APP_VERSION
  || "dev";

export const AGENT_VERSION: string =
  readRuntimeEnv("JUSTFORWARD_AGENT_VERSION")
  || BUILD_AGENT_VERSION
  || APP_VERSION;

export const PANEL_AGENT_COMPATIBILITY_LIMIT = 5;
export const PANEL_AGENT_COMPATIBILITY: ReadonlyArray<{
  readonly panelVersion: string;
  readonly agentVersion: string;
}> = isReleaseSemver(APP_VERSION) && isReleaseSemver(AGENT_VERSION)
  ? [{ panelVersion: APP_VERSION, agentVersion: AGENT_VERSION }]
  : [];
