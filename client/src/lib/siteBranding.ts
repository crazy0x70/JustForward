import { isValidBrandLogoValue } from "@shared/avatar";

const PREFIX = "justforward.branding.v1:";
const MAX_BYTES = 200_000;
export type SiteBranding = { siteTitle: string; siteLogoDataUrl: string };
export const defaultSiteBranding: SiteBranding = { siteTitle: "JustForward", siteLogoDataUrl: "" };

export function siteBrandingScope() {
  try {
    return window.location.origin.replace(/\/+$/, "");
  } catch { return ""; }
}

export function normalizeSiteBranding(input: { siteTitle?: unknown; siteName?: unknown; siteLogoDataUrl?: unknown }): SiteBranding {
  const logo = typeof input.siteLogoDataUrl === "string" ? input.siteLogoDataUrl.trim() : "";
  const rawTitle = typeof input.siteTitle === "string"
    ? input.siteTitle
    : typeof input.siteName === "string"
      ? input.siteName
      : "";
  return {
    siteTitle: rawTitle.trim().slice(0, 160) || "JustForward",
    siteLogoDataUrl: isValidBrandLogoValue(logo) ? logo : "",
  };
}

/** Public display fields only. This cache must never become an auth or permission snapshot. */
export function readSiteBranding(scope = siteBrandingScope(), allowLegacy = true): SiteBranding {
  if (!scope) return defaultSiteBranding;
  try {
    const raw = window.localStorage.getItem(PREFIX + scope);
    if (raw && raw.length <= MAX_BYTES) {
      const value = JSON.parse(raw);
      if (value?.version === 1 && value.scope === scope) return normalizeSiteBranding(value);
    }
    if (allowLegacy) return normalizeSiteBranding({
      siteTitle: window.localStorage.getItem("justforward.siteTitle"),
      siteLogoDataUrl: window.localStorage.getItem("justforward.siteLogoDataUrl"),
    });
  } catch { /* Storage denial or malformed values must not block startup. */ }
  return defaultSiteBranding;
}

export function saveSiteBranding(input: { siteTitle?: unknown; siteName?: unknown; siteLogoDataUrl?: unknown }, scope = siteBrandingScope()) {
  const value = normalizeSiteBranding(input);
  if (scope) try {
    window.localStorage.setItem(PREFIX + scope, JSON.stringify({ version: 1, scope, ...value }));
  } catch { /* Best-effort presentation only. */ }
  return value;
}
