export type PanelBackendUrlAssessment =
  | { level: "ok"; hostname: string }
  | { level: "private"; hostname: string }
  | { level: "loopback"; hostname: string }
  | { level: "missing"; hostname: "" };

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, "");
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isIpv4Loopback(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    return false;
  }
  return Number(parts[0]) === 127;
}

function isIpv4PrivateOrLocal(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    return false;
  }
  const [a, b] = parts.map(Number);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function isIpv6LoopbackOrUnspecified(host: string): boolean {
  const clean = host.split("%", 1)[0];
  return clean === "::1"
    || clean === "::"
    || clean === "0:0:0:0:0:0:0:1"
    || clean === "0:0:0:0:0:0:0:0"
    || clean.startsWith("::ffff:127.")
    || clean === "::ffff:0.0.0.0";
}

function isIpv6PrivateOrLinkLocal(host: string): boolean {
  const clean = host.split("%", 1)[0];
  if (!clean.includes(":")) return false;
  if (/^fe[89ab][0-9a-f]:/i.test(clean)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(clean)) return true;
  if (clean.startsWith("::ffff:")) {
    return isIpv4PrivateOrLocal(clean.slice("::ffff:".length));
  }
  return false;
}

/**
 * Check whether the resolved panel backend URL used in Agent install commands
 * is reachable from remote Linux hosts.
 */
export function assessPanelBackendUrl(rawUrl: string | null | undefined): PanelBackendUrlAssessment {
  const value = String(rawUrl || "").trim();
  if (!value) return { level: "missing", hostname: "" };
  let hostname = "";
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { level: "missing", hostname: "" };
    }
    hostname = normalizeHostname(parsed.hostname);
  } catch {
    return { level: "missing", hostname: "" };
  }
  if (!hostname) return { level: "missing", hostname: "" };

  if (
    hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname === "0.0.0.0"
    || isIpv4Loopback(hostname)
    || isIpv6LoopbackOrUnspecified(hostname)
  ) {
    return { level: "loopback", hostname };
  }

  if (isIpv4PrivateOrLocal(hostname) || isIpv6PrivateOrLinkLocal(hostname)) {
    return { level: "private", hostname };
  }

  return { level: "ok", hostname };
}
