import { t as translateText } from "@/i18n";

export type PortRange = {
  start: number;
  end: number;
};

export type PortRangeValidationResult =
  | { ok: true; start: number | null; end: number | null }
  | { ok: false; error: string };

export type HostPortPolicyView = {
  range: PortRange | null;
  allowlist: number[];
  restricted: boolean;
  rangeText: string | null;
};

export function hostPrimaryIp(host: any): string {
  const entry = String(host?.entryIp || "").trim();
  if (entry) return entry;
  const ipv4 = String(host?.ipv4 || "").trim();
  if (ipv4) return ipv4;
  const ip = String(host?.ip || "").trim();
  if (ip && ip !== "unknown") return ip;
  const ipv6 = String(host?.ipv6 || "").trim();
  return ipv6 || "-";
}

export function parseValidPortRange(startRaw: unknown, endRaw: unknown): PortRange | null {
  if (startRaw == null || startRaw === "" || endRaw == null || endRaw === "") return null;
  const start = Number(startRaw);
  const end = Number(endRaw);
  if (
    Number.isInteger(start) && Number.isInteger(end) &&
    start >= 1 && start <= 65535 &&
    end >= 1 && end <= 65535 &&
    start <= end
  ) {
    return { start, end };
  }
  return null;
}

export function parsePortAllowlist(raw: unknown): number[] {
  return Array.from(
    new Set(
      String(raw || "")
        .split(",")
        .map((item) => Number(item.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535),
    ),
  ).sort((a, b) => a - b);
}

export function formatEffectivePortRange(resource: any, entryHosts: any[]): string {
  const own = parseValidPortRange(resource?.portRangeStart, resource?.portRangeEnd);
  const hostRanges = entryHosts
    .map((h) => parseValidPortRange(h?.portRangeStart, h?.portRangeEnd))
    .filter((r): r is PortRange => r !== null);
  const allRanges = own ? [own, ...hostRanges] : hostRanges;
  if (allRanges.length === 0) return translateText("不限制");
  const start = Math.max(...allRanges.map((r) => r.start));
  const end = Math.min(...allRanges.map((r) => r.end));
  if (start <= end) return `${start}-${end}`;
  if (own) return `${own.start}-${own.end}`;
  return Array.from(new Set(hostRanges.map((r) => `${r.start}-${r.end}`))).join(" / ");
}

export function validatePortRangeInputs(startText: string, endText: string): PortRangeValidationResult {
  const rawStart = startText.trim();
  const rawEnd = endText.trim();
  if (!rawStart && !rawEnd) return { ok: true, start: null, end: null };
  if (!rawStart || !rawEnd) {
    return { ok: false, error: translateText("请同时填写端口区间的起始和结束值，或同时留空") };
  }
  if (!/^\d+$/.test(rawStart) || !/^\d+$/.test(rawEnd)) {
    return { ok: false, error: translateText("端口区间必须在 1-65535 之间") };
  }
  const start = Number(rawStart);
  const end = Number(rawEnd);
  if (
    !Number.isInteger(start) || start < 1 || start > 65535 ||
    !Number.isInteger(end) || end < 1 || end > 65535
  ) {
    return { ok: false, error: translateText("端口区间必须在 1-65535 之间") };
  }
  if (start > end) {
    return { ok: false, error: translateText("端口区间起始值不能大于结束值") };
  }
  return { ok: true, start, end };
}

export function getHostPortPolicyView(host: any): HostPortPolicyView {
  const range = parseValidPortRange(host?.portRangeStart, host?.portRangeEnd);
  const allowlist = parsePortAllowlist(host?.portAllowlist);
  const parts: string[] = [];
  if (range) parts.push(`${range.start}-${range.end}`);
  if (allowlist.length > 0) parts.push(allowlist.join(","));
  return {
    range,
    allowlist,
    restricted: parts.length > 0,
    rangeText: parts.length > 0 ? parts.join(" + ") : null,
  };
}

export function isPortInHostPolicy(port: number, policy: HostPortPolicyView): boolean {
  if (!policy.restricted) return true;
  const inRange = policy.range !== null && port >= policy.range.start && port <= policy.range.end;
  return inRange || policy.allowlist.includes(port);
}
