import { t as translateText } from "@/i18n";
import { formatBytes } from "@/lib/formatBytes";

export { formatBytes };

const AGENT_UPGRADE_TIMEOUT_MS = 10 * 60 * 1000;
const HOST_METRICS_CACHE_PREFIX = "justforward.hosts.metrics.";

function readJsonCache<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) as T : fallback;
  } catch { return fallback; }
}

function writeJsonCache(key: string, value: unknown) {
  if (typeof window === "undefined") return;
  try { window.localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

export function readCachedHostMetrics(hostId: number | string) {
  const metrics = readJsonCache<any[]>(`${HOST_METRICS_CACHE_PREFIX}${hostId}`, []);
  return Array.isArray(metrics) ? metrics : [];
}

export const writeCachedHostMetrics = (hostId: number | string, metrics: any[]) => writeJsonCache(`${HOST_METRICS_CACHE_PREFIX}${hostId}`, metrics.slice(0, 2));
export const metricUsageIndicatorClass = (isOnline: boolean) => (isOnline ? "bg-kumo-brand" : "bg-kumo-interact");

export function formatUptime(seconds: number | null | undefined): string {
  if (!seconds) return "-";
  const d = Math.floor(seconds / 86400), h = Math.floor((seconds % 86400) / 3600), m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return translateText("{0}天 {1}小时", [d, h]);
  if (h > 0) return translateText("{0}小时 {1}分", [h, m]);
  return translateText("{0}分钟", [m]);
}

export function formatHostPortRange(host: any): string {
  const allowlist = String(host?.portAllowlist || "").trim();
  const rangePart = host?.portRangeStart != null || host?.portRangeEnd != null ? `${host?.portRangeStart ?? 1}-${host?.portRangeEnd ?? 65535}` : "";
  if (rangePart && allowlist) return `${rangePart} (+${allowlist})`;
  return rangePart || allowlist || translateText("不限");
}

export function compareVersions(a: string | null | undefined, b: string | null | undefined) {
  const splitVer = (raw: string | null | undefined) => {
    const norm = String(raw || "").trim().replace(/^v/i, "");
    const dash = norm.indexOf("-");
    return { core: (dash >= 0 ? norm.slice(0, dash) : norm).split(".").map((x) => Number.parseInt(x, 10) || 0), pre: dash >= 0 ? norm.slice(dash + 1) : "" };
  };
  const va = splitVer(a), vb = splitVer(b);
  for (let i = 0; i < Math.max(va.core.length, vb.core.length); i++) {
    const diff = (va.core[i] || 0) - (vb.core[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (!va.pre && !vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  return va.pre.localeCompare(vb.pre, undefined, { numeric: true });
}

export const isAgentVersionBehind = (version: string | null | undefined, target: string | null | undefined) =>
  Boolean(version && target && compareVersions(version, target) < 0);

export function isAgentUpgradeTimedOut(host: any) {
  if (!host?.agentUpgradeRequested || !host.agentUpgradeRequestedAt) return false;
  const requestedAt = new Date(host.agentUpgradeRequestedAt).getTime();
  return Number.isFinite(requestedAt) && Date.now() - requestedAt > AGENT_UPGRADE_TIMEOUT_MS;
}

export function hostPrimaryAddressLines(host: any) {
  const entryIp = String(host?.entryIp || "").trim();
  if (entryIp) return [{ label: translateText("入口"), value: entryIp }];
  if (host?.ipv4) return [{ label: "IPv4", value: host.ipv4 }];
  const ip = String(host?.ip || "").trim();
  if (ip && ip !== "unknown" && !ip.includes(":")) return [{ label: "IP", value: host.ip }];
  if (host?.ipv6) return [{ label: "IPv6", value: host.ipv6 }];
  return [{ label: "IP", value: "-" }];
}

export function hostAddressText(host: any) {
  const parts = [host?.ipv4 ? `IPv4 ${host.ipv4}` : "", host?.ipv6 ? `IPv6 ${host.ipv6}` : ""].filter(Boolean);
  if (parts.length === 0 && host?.ip && host.ip !== "unknown") parts.push(`IP ${host.ip}`);
  return parts.join("  /  ") || "-";
}

export function hostPrimaryAddressText(host: any) {
  const entryIp = String(host?.entryIp || "").trim();
  return entryIp || hostPrimaryAddressLines(host).map((r) => `${r.label} ${r.value}`).join("  /  ") || "-";
}

export const hostRegionText = (host: any) => [host?.geoCountryName || host?.geoCountryCode, host?.geoRegion].map((v) => String(v || "").trim()).filter(Boolean).join(" / ");

export function HostRegionBadge({ host, compact = false }: { host: any; compact?: boolean }) {
  const countryCode = String(host?.geoCountryCode || "").trim().toLowerCase();
  const flagUrl = /^[a-z]{2}$/.test(countryCode) ? `https://flagcdn.com/24x18/${countryCode}.png` : "";
  const fallbackCode = countryCode.toUpperCase();
  const regionText = hostRegionText(host);
  const hasGeo = !!(flagUrl || regionText);
  return (
    <span className={`inline-flex min-w-0 max-w-full shrink items-center gap-1 text-muted-foreground ${hasGeo ? "" : "opacity-70"} ${compact ? "text-[11px]" : "text-xs"}`} title={hasGeo ? [fallbackCode, regionText].filter(Boolean).join(" ") : translateText("地区获取中")}>
      {flagUrl && (
        <>
          <img
            src={flagUrl}
            alt={fallbackCode}
            loading="lazy"
            referrerPolicy="no-referrer"
            className={`${compact ? "h-3 w-4" : "h-3.5 w-5"} shrink-0 rounded-[2px] object-cover`}
            onError={(e) => {
              e.currentTarget.style.display = "none";
              const fallback = e.currentTarget.nextElementSibling as HTMLElement | null;
              if (fallback) fallback.style.display = "inline";
            }}
          />
          <span className="hidden shrink-0 font-mono leading-none">{fallbackCode}</span>
        </>
      )}
      <span className="min-w-0 truncate">{regionText || translateText("地区获取中")}</span>
    </span>
  );
}
