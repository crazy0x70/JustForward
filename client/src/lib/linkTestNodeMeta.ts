import { normalizeCountryCode } from "@/lib/countryFeatures";
import { t as translateText } from "../i18n";

export type LinkTestNodeMeta = {
  label?: string | null;
  emoji?: string | null;
  countryCode?: string | null;
  region?: string | null;
  address?: string | null;
};

export function countryCodeToEmoji(countryCode: unknown) {
  const code = normalizeCountryCode(countryCode);
  return code ? String.fromCodePoint(...[...code].map((char) => 127397 + char.charCodeAt(0))) : "";
}

export const normalizeLinkTestNodeKey = (value: unknown) =>
  String(value || "").replace(/^第\s*\d+\s*跳\s*/i, "").replace(/^\d+\s*\/\s*\d+\s*/, "").trim().toLowerCase();

export function hostDisplayName(host: any | null | undefined) {
  const id = Number(host?.id || 0);
  return String(host?.name || (id > 0 ? translateText("主机 #{0}", [id]) : "")).trim();
}

export const hostAddressCandidates = (host: any | null | undefined) =>
  [host?.entryIp, host?.ipv4, host?.ipv6, host?.ip, host?.tunnelEntryIp].map((v) => String(v || "").trim()).filter(Boolean);

export const hostRegionText = (host: any | null | undefined) =>
  [host?.geoCountryName || host?.geoCountryCode, host?.geoRegion].map((v) => String(v || "").trim()).filter(Boolean).join(" / ");

export function hostNodeMeta(host: any | null | undefined, fallbackLabel?: string): LinkTestNodeMeta | undefined {
  const label = hostDisplayName(host) || String(fallbackLabel || "").trim();
  if (!label) return undefined;
  return {
    label,
    emoji: String(host?.geoEmoji || "").trim() || countryCodeToEmoji(host?.geoCountryCode) || null,
    countryCode: normalizeCountryCode(host?.geoCountryCode) || null,
    region: hostRegionText(host) || null,
    address: hostAddressCandidates(host).join(" / ") || null,
  };
}

export function targetGeoNodeMeta(
  label: string,
  address: string,
  geo: { geoCountryCode?: string | null; geoCountryName?: string | null; geoRegion?: string | null; geoEmoji?: string | null; resolvedAddress?: string | null } | null | undefined,
): LinkTestNodeMeta {
  const resolvedAddress = String(geo?.resolvedAddress || "").trim();
  return {
    label: String(label || address || translateText("目标")).trim(),
    emoji: String(geo?.geoEmoji || "").trim() || countryCodeToEmoji(geo?.geoCountryCode) || null,
    countryCode: normalizeCountryCode(geo?.geoCountryCode) || null,
    region: hostRegionText(geo) || null,
    address: [address, resolvedAddress && resolvedAddress !== address ? resolvedAddress : ""].filter(Boolean).join(" / ") || null,
  };
}

export function addNodeMetaAliases(metaMap: Record<string, LinkTestNodeMeta | undefined>, aliases: Array<unknown>, meta: LinkTestNodeMeta | undefined) {
  if (!meta) return;
  const keys = new Set<string>();
  for (const raw of [...aliases, meta.label]) {
    const text = String(raw || "").trim();
    if (!text) continue;
    keys.add(text);
    const normalized = normalizeLinkTestNodeKey(text);
    if (normalized) keys.add(normalized);
  }
  keys.forEach((key) => { if (key) metaMap[key] = meta; });
}

export function addHostNodeMeta(metaMap: Record<string, LinkTestNodeMeta | undefined>, host: any | null | undefined, aliases: Array<unknown> = []) {
  const meta = hostNodeMeta(host);
  if (!meta) return;
  const id = host?.id;
  addNodeMetaAliases(metaMap, [
    ...(id ? [`主机 #${id}`, translateText("主机 #{0}", [id]), `主机${id}`, String(id)] : []),
    ...hostAddressCandidates(host),
    ...aliases,
  ], meta);
}

export function addTunnelHostNodeMeta(metaMap: Record<string, LinkTestNodeMeta | undefined>, tunnel: any | null | undefined, hosts: any[] | undefined) {
  const hostById = new Map<number, any>((hosts || []).map((host) => [Number(host.id), host]));
  if (!tunnel) return hostById;
  const members = [...(tunnel.entryGroup?.members || []), ...(tunnel.exitGroup?.members || [])];
  const extraExits = Array.isArray(tunnel.loadBalanceExits) ? tunnel.loadBalanceExits : [];
  const summaries = [
    ...(tunnel.hopHosts || []), tunnel.entryHost, tunnel.exitHost,
    ...(tunnel.loadBalanceExitHosts || []), ...extraExits.map((e: any) => e?.host), ...members.map((m: any) => m?.host),
  ];
  for (const summary of summaries) {
    const id = Number(summary?.id || 0);
    if (id <= 0) continue;
    const full = hostById.get(id);
    const merged = { ...summary, ...full };
    for (const field of ["geoCountryCode", "geoCountryName", "geoRegion", "geoEmoji"]) {
      merged[field] = String(full?.[field] || "").trim() || summary[field] || null;
    }
    hostById.set(id, merged);
  }
  const endpointIds = new Set<number>([
    Number(tunnel.entryHostId), Number(tunnel.exitHostId),
    ...(tunnel.hopHostIds || []), ...(tunnel.hops || []).map((h: any) => h.hostId),
    ...summaries.map((h: any) => Number(h?.id)), ...extraExits.map((e: any) => Number(e?.hostId)), ...members.map((m: any) => Number(m?.hostId)),
  ]);
  endpointIds.forEach((id) => { if (id > 0) addHostNodeMeta(metaMap, hostById.get(id)); });
  return hostById;
}

export function findHostByAddress(hosts: any[] | undefined, address: unknown) {
  const key = normalizeLinkTestNodeKey(String(address || "").replace(/^\[/, "").replace(/\]$/, ""));
  if (!key) return null;
  return (hosts || []).find((host: any) => hostAddressCandidates(host).some((c) => normalizeLinkTestNodeKey(c) === key)) || null;
}
