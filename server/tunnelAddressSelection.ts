const INVALID_PLACEHOLDER_ADDRESSES = new Set([
  "",
  "unknown",
  "0.0.0.0",
  "::",
  "[::]",
  "[::0]",
  "::0",
]);

function normalizeAddress(value: unknown) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  if (INVALID_PLACEHOLDER_ADDRESSES.has(trimmed.toLowerCase())) return "";
  return trimmed;
}

export function defaultTunnelHostAddress(host: any) {
  for (const candidate of [
    host?.entryIp,
    host?.preferredIpv4,
    host?.ipv4,
    host?.preferredIpv6,
    host?.ipv6,
    host?.ip,
    host?.tunnelEntryIp,
  ]) {
    const normalized = normalizeAddress(candidate);
    if (normalized) return normalized;
  }
  return "";
}

function privateTunnelHostAddress(host: any) {
  return normalizeAddress(host?.tunnelEntryIp);
}

export function selectTunnelDialAddress(tunnel: any, exitHost: any) {
  const configured = normalizeAddress(tunnel?.connectHost);
  if (configured) return configured;
  if (String(tunnel?.networkType || "").toLowerCase() === "private") {
    const privateAddress = privateTunnelHostAddress(exitHost);
    if (privateAddress) return privateAddress;
  }
  return defaultTunnelHostAddress(exitHost);
}

export function selectTunnelHopDialAddress(hop: any, hopHost: any, tunnel?: any) {
  const configured = normalizeAddress(hop?.connectHost);
  if (configured) return configured;
  if (String(tunnel?.networkType || "").toLowerCase() === "private") {
    const privateAddress = privateTunnelHostAddress(hopHost);
    if (privateAddress) return privateAddress;
  }
  return defaultTunnelHostAddress(hopHost);
}

export function selectEntryGroupTunnelTestAddress(tunnel: any, nextHop: any, nextHost: any) {
  return nextHop
    ? selectTunnelHopDialAddress(nextHop, nextHost, tunnel) || selectTunnelDialAddress(tunnel, nextHost)
    : selectTunnelDialAddress(tunnel, nextHost);
}
