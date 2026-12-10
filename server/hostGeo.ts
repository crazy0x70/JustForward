import dns from "node:dns/promises";
import net from "node:net";
import * as db from "./db";
import { executeRaw, queryRaw } from "./dbRuntime";
import { quoteIdentifier } from "./dbCompat";
import { deleteExpiredHistoryRows } from "./repositories/historyRetention";
import { countryCodeToEmoji } from "./hostGeoDisplay";
import { isRestrictedIp } from "./ssrf";

const GEO_REQUEST_TIMEOUT_MS = 8000;
const ADDRESS_GEO_FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const ADDRESS_GEO_STALE_MS = 30 * 24 * 60 * 60 * 1000;
const ADDRESS_GEO_NEGATIVE_CACHE_MS = 30 * 60 * 1000;
const GEO_RATE_LIMIT_COOLDOWN_MS = 60 * 60 * 1000;
const GEO_PROVIDER = "ipapi.co";
const MAX_ADDRESS_GEO_CACHE_ENTRIES = 4096;

type AddressGeoCacheEntry = { freshUntil: number; expiresAt: number; value: AddressGeoLookupResult | null };

export type AddressGeoLookupResult = {
  address: string;
  resolvedAddress: string;
  geoCountryCode: string;
  geoCountryName: string | null;
  geoRegion: string | null;
  geoEmoji: string | null;
  geoLatitudeMicro: number | null;
  geoLongitudeMicro: number | null;
  geoUpdatedAt: Date;
};

const refreshingHostIds = new Set<number>();
const addressGeoCache = new Map<string, AddressGeoCacheEntry>();
const addressGeoInflight = new Map<string, Promise<AddressGeoLookupResult | null>>();
let geoRateLimitedUntil = 0;

const q = quoteIdentifier;
const epochSeconds = (value = new Date()) => Math.floor(value.getTime() / 1000);
const GEO_CACHE_COLUMNS = [
  "address", "resolvedAddress", "geoCountryCode", "geoCountryName", "geoRegion",
  "geoEmoji", "geoLatitudeMicro", "geoLongitudeMicro", "provider", "fetchedAt", "expiresAt",
] as const;

export function cachedAddressCountry(address: string): string | null {
  const key = address.replace(/^::ffff:/i, "").toLowerCase();
  if (!net.isIP(key)) return null;
  const cached = addressGeoCache.get(key);
  return cached && cached.expiresAt > Date.now() ? cached.value?.geoCountryCode ?? null : null;
}

function setAddressGeoCache(key: string, entry: AddressGeoCacheEntry) {
  addressGeoCache.delete(key);
  addressGeoCache.set(key, entry);
  while (addressGeoCache.size > MAX_ADDRESS_GEO_CACHE_ENTRIES) {
    const oldest = addressGeoCache.keys().next().value;
    if (!oldest) break;
    addressGeoCache.delete(oldest);
  }
}

function toTime(value: unknown) {
  if (!value) return 0;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  if (typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()))) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num < 1_000_000_000_000 ? num * 1000 : num;
  }
  const time = new Date(value as any).getTime();
  return Number.isFinite(time) ? time : 0;
}

function toCoordinateMicro(value: unknown) {
  if (value == null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 1_000_000) : null;
}

function rowDate(value: unknown) {
  if (value instanceof Date) return value;
  const num = Number(value || 0);
  if (Number.isFinite(num) && num > 0) return new Date(num * 1000);
  const parsed = new Date(value as any);
  return Number.isFinite(parsed.getTime()) ? parsed : new Date();
}

function cacheResultFromRow(row: any): AddressGeoLookupResult | null {
  const countryCode = String(row?.geoCountryCode || "").trim().toUpperCase();
  const resolvedAddress = String(row?.resolvedAddress || "").trim();
  const address = String(row?.address || resolvedAddress || "").trim();
  if (!countryCode || !resolvedAddress || !address) return null;
  return {
    address,
    resolvedAddress,
    geoCountryCode: countryCode,
    geoCountryName: String(row?.geoCountryName || "").trim() || null,
    geoRegion: String(row?.geoRegion || "").trim() || null,
    geoEmoji: String(row?.geoEmoji || "").trim() || countryCodeToEmoji(countryCode) || null,
    geoLatitudeMicro: row?.geoLatitudeMicro == null ? null : Number(row.geoLatitudeMicro),
    geoLongitudeMicro: row?.geoLongitudeMicro == null ? null : Number(row.geoLongitudeMicro),
    geoUpdatedAt: rowDate(row?.fetchedAt || row?.geoUpdatedAt),
  };
}

function isRefreshDue(host: any) {
  if ((!host?.geoCountryCode && !host?.geoCountryName && !host?.geoEmoji) || host?.geoLatitudeMicro == null || host?.geoLongitudeMicro == null) return true;
  const updatedAt = toTime(host?.geoUpdatedAt);
  return !updatedAt || Date.now() - updatedAt >= ADDRESS_GEO_FRESH_MS;
}

function pickLookupAddress(host: any) {
  return [host?.ipv4, host?.ipv6, host?.ip, host?.entryIp]
    .map((v) => String(v || "").trim())
    .find((v) => v && v.toLowerCase() !== "unknown") || "";
}

function normalizeLookupAddress(value: string) {
  const trimmed = String(value || "").trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1).trim() : trimmed;
}

function cacheNegativeGeo(cacheKey: string) {
  const expires = Date.now() + ADDRESS_GEO_NEGATIVE_CACHE_MS;
  setAddressGeoCache(cacheKey, { freshUntil: expires, expiresAt: expires, value: null });
}

function isPrivateAddress(address: string) {
  const normalized = normalizeLookupAddress(address);
  return net.isIP(normalized.split("%")[0]) !== 0 && isRestrictedIp(normalized, false);
}

async function resolveLookupAddress(address: string) {
  const normalized = normalizeLookupAddress(address);
  if (net.isIP(normalized) !== 0) return normalized;
  const results = await dns.lookup(normalized, { all: true, family: 0, verbatim: false });
  return (results.find((r) => !isPrivateAddress(r.address)) || results[0])?.address || normalized;
}

async function fetchHostGeo(address: string) {
  if (geoRateLimitedUntil > Date.now()) {
    throw new Error(`ipapi.co rate limited until ${new Date(geoRateLimitedUntil).toISOString()}`);
  }
  const res = await fetch(`https://ipapi.co/${encodeURIComponent(address)}/json/`, {
    cache: "no-store",
    headers: { Accept: "application/json", "User-Agent": "JustForward" },
    signal: AbortSignal.timeout(GEO_REQUEST_TIMEOUT_MS),
  });
  if (res.status === 429) {
    geoRateLimitedUntil = Date.now() + GEO_RATE_LIMIT_COOLDOWN_MS;
    throw new Error("ipapi.co 429 rate limited");
  }
  if (!res.ok) throw new Error(`ipapi.co ${res.status}`);
  const data = await res.json() as any;
  const countryCode = String(data.country_code || "").trim().toUpperCase();
  if (!countryCode || data.error) throw new Error(String(data.reason || data.error || "ipapi.co empty response"));
  return {
    geoCountryCode: countryCode,
    geoCountryName: String(data.country_name || "").trim() || null,
    geoRegion: String(data.region || "").trim() || null,
    geoEmoji: String(data.emoji || "").trim() || countryCodeToEmoji(countryCode) || null,
    geoLatitudeMicro: toCoordinateMicro(data.latitude),
    geoLongitudeMicro: toCoordinateMicro(data.longitude),
    geoUpdatedAt: new Date(),
  };
}

function cacheEntryFromRow(row: any): AddressGeoCacheEntry | null {
  const value = cacheResultFromRow(row);
  if (!value) return null;
  const fetchedAt = toTime(row?.fetchedAt);
  const expiresAt = Number(row?.expiresAt || 0);
  return {
    freshUntil: fetchedAt > 0 ? fetchedAt + ADDRESS_GEO_FRESH_MS : Date.now(),
    expiresAt: expiresAt > 0 ? expiresAt * 1000 : Date.now() + ADDRESS_GEO_STALE_MS,
    value,
  };
}

async function readPersistentGeoCacheEntry(cacheKey: string) {
  const rows = await queryRaw<any>(
    `SELECT ${GEO_CACHE_COLUMNS.filter((c) => c !== "provider").map(q).join(", ")} FROM ${q("ip_geo_cache")} WHERE ${q("address")} = ? AND ${q("expiresAt")} > ? LIMIT 1`,
    [cacheKey, epochSeconds()],
  ).catch(() => []);
  const entry = cacheEntryFromRow(rows[0]);
  if (entry) setAddressGeoCache(cacheKey, entry);
  return entry;
}

async function writePersistentGeoCache(cacheKey: string, value: AddressGeoLookupResult) {
  const table = q("ip_geo_cache");
  await executeRaw(`DELETE FROM ${table} WHERE ${q("address")} = ?`, [cacheKey]).catch(() => undefined);
  await executeRaw(
    `INSERT INTO ${table} (${GEO_CACHE_COLUMNS.map(q).join(", ")}) VALUES (${GEO_CACHE_COLUMNS.map(() => "?").join(", ")})`,
    [
      cacheKey, value.resolvedAddress, value.geoCountryCode, value.geoCountryName, value.geoRegion,
      value.geoEmoji, value.geoLatitudeMicro, value.geoLongitudeMicro, GEO_PROVIDER,
      epochSeconds(), Math.floor((Date.now() + ADDRESS_GEO_STALE_MS) / 1000),
    ],
  ).catch(() => undefined);
}

export async function cleanOldAddressGeoCache() {
  const cutoff = epochSeconds(new Date(Date.now() - ADDRESS_GEO_STALE_MS));
  await deleteExpiredHistoryRows("ip_geo_cache", "expiresAt", cutoff + 1);
}

async function lookupAddressGeoUncached(normalized: string, cacheKey: string): Promise<AddressGeoLookupResult | null> {
  const staleEntry = await readPersistentGeoCacheEntry(cacheKey);
  if (staleEntry && staleEntry.freshUntil > Date.now()) return staleEntry.value;
  if (staleEntry?.value && staleEntry.expiresAt > Date.now() && geoRateLimitedUntil > Date.now()) return staleEntry.value;

  const resolvedAddress = await resolveLookupAddress(normalized);
  if (!resolvedAddress || isPrivateAddress(resolvedAddress)) { cacheNegativeGeo(cacheKey); return null; }

  const resolvedKey = resolvedAddress.toLowerCase();
  if (resolvedKey !== cacheKey) {
    const resolvedEntry = await readPersistentGeoCacheEntry(resolvedKey);
    if (resolvedEntry && resolvedEntry.freshUntil > Date.now() && resolvedEntry.value) {
      const value = { ...resolvedEntry.value, address: normalized, resolvedAddress };
      setAddressGeoCache(cacheKey, { ...resolvedEntry, value });
      await writePersistentGeoCache(cacheKey, value);
      return value;
    }
  }

  let geo: Awaited<ReturnType<typeof fetchHostGeo>>;
  try {
    geo = await fetchHostGeo(resolvedAddress);
  } catch (error) {
    if (staleEntry?.value) return staleEntry.value;
    if (resolvedKey !== cacheKey) {
      const resolvedStale = await readPersistentGeoCacheEntry(resolvedKey);
      if (resolvedStale?.value) return { ...resolvedStale.value, address: normalized, resolvedAddress };
    }
    throw error;
  }
  if (geo.geoLatitudeMicro == null || geo.geoLongitudeMicro == null) {
    if (staleEntry?.value) return staleEntry.value;
    cacheNegativeGeo(cacheKey);
    return null;
  }
  const value = { address: normalized, resolvedAddress, ...geo };
  setAddressGeoCache(cacheKey, { freshUntil: Date.now() + ADDRESS_GEO_FRESH_MS, expiresAt: Date.now() + ADDRESS_GEO_STALE_MS, value });
  await writePersistentGeoCache(cacheKey, value);
  if (resolvedKey !== cacheKey) await writePersistentGeoCache(resolvedKey, { ...value, address: resolvedAddress });
  return value;
}

async function refreshHostGeo(host: any) {
  const hostId = Number(host?.id) || 0;
  if (!hostId || refreshingHostIds.has(hostId) || !isRefreshDue(host)) return;
  refreshingHostIds.add(hostId);
  try {
    const address = pickLookupAddress(host);
    const geo = address ? await lookupAddressGeo(address) : null;
    if (!geo) return;
    await db.updateHost(hostId, {
      geoCountryCode: geo.geoCountryCode,
      geoCountryName: geo.geoCountryName,
      geoRegion: geo.geoRegion,
      geoEmoji: geo.geoEmoji,
      geoLatitudeMicro: geo.geoLatitudeMicro,
      geoLongitudeMicro: geo.geoLongitudeMicro,
      geoUpdatedAt: geo.geoUpdatedAt,
    } as any);
  } catch (error: any) {
    console.warn(`[HostGeo] refresh failed host=${hostId}:`, error?.message || error);
  } finally {
    refreshingHostIds.delete(hostId);
  }
}

export async function lookupAddressGeo(address: string): Promise<AddressGeoLookupResult | null> {
  const normalized = normalizeLookupAddress(address);
  if (!normalized) return null;
  const cacheKey = normalized.toLowerCase();
  const cached = addressGeoCache.get(cacheKey);
  const now = Date.now();
  if (cached && cached.expiresAt > now && (cached.freshUntil > now || (cached.value && geoRateLimitedUntil > now))) return cached.value;
  const inflight = addressGeoInflight.get(cacheKey);
  if (inflight) return inflight;

  const promise = lookupAddressGeoUncached(normalized, cacheKey)
    .catch((error: any) => {
      const fallback = addressGeoCache.get(cacheKey);
      if (fallback?.value && fallback.expiresAt > Date.now()) return fallback.value;
      cacheNegativeGeo(cacheKey);
      console.warn(`[HostGeo] lookup failed address=${normalized}:`, error?.message || error);
      return null;
    })
    .finally(() => { addressGeoInflight.delete(cacheKey); });
  addressGeoInflight.set(cacheKey, promise);
  return promise;
}

export function scheduleHostGeoRefresh(hostRows: any[]) {
  for (const host of hostRows.filter(isRefreshDue)) void refreshHostGeo(host);
}
