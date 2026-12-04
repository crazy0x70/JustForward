import { normalizeForwardRuleProtocol, type ForwardRuleProtocol } from "../shared/forwardTypes";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";

export const HOST_OCCUPIED_PORTS_TTL_MS = 15 * 60_000;
export const MAX_HOST_OCCUPIED_PORTS_PER_PROTOCOL = 8_192;

const MAX_TRACKED_HOSTS = 5_000;
const MAX_RAW_INPUT_SCAN = 65_536;
const PRUNE_INTERVAL_MS = 60_000;

export type HostOccupiedPortsInput = {
  tcp?: unknown;
  udp?: unknown;
};

export type HostOccupiedPortsSnapshot = {
  tcp: number[];
  udp: number[];
  updatedAt: number;
};

type StoredHostOccupiedPorts = {
  tcp: number[];
  udp: number[];
  tcpSet: Set<number>;
  udpSet: Set<number>;
  updatedAt: number;
};

const snapshots = new Map<number, StoredHostOccupiedPorts>();
let lastPrunedAt = 0;

function normalizeHostId(value: unknown): number {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

function normalizePort(value: unknown): number {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= 65_535 ? value : 0;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return 0;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? parsed : 0;
  }
  return 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function sanitizeOccupiedPortList(
  raw: unknown,
  maxPorts = MAX_HOST_OCCUPIED_PORTS_PER_PROTOCOL,
): number[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const cap = Math.max(0, Math.floor(Number(maxPorts) || 0));
  if (cap === 0) return [];
  const limit = Math.min(raw.length, MAX_RAW_INPUT_SCAN);
  const unique = new Set<number>();
  for (let i = 0; i < limit; i += 1) {
    const port = normalizePort(raw[i]);
    if (port > 0) unique.add(port);
  }
  if (unique.size === 0) return [];
  return Array.from(unique)
    .sort((a, b) => a - b)
    .slice(0, cap);
}

export function normalizeOccupiedPortProtocol(protocol: unknown): ForwardRuleProtocol {
  return normalizeForwardRuleProtocol(protocol, "both");
}

export function pruneHostOccupiedPorts(
  now = Date.now(),
  ttlMs = HOST_OCCUPIED_PORTS_TTL_MS,
): number {
  const effectiveTtl = Math.max(1, Number(ttlMs) || HOST_OCCUPIED_PORTS_TTL_MS);
  return pruneMapEntries(snapshots, (entry) => now - entry.updatedAt >= effectiveTtl);
}

function getFreshEntry(
  hostIdValue: unknown,
  now = Date.now(),
  ttlMs = HOST_OCCUPIED_PORTS_TTL_MS,
): StoredHostOccupiedPorts | null {
  const hostId = normalizeHostId(hostIdValue);
  if (!hostId) return null;
  const entry = snapshots.get(hostId);
  if (!entry) return null;
  const effectiveTtl = Math.max(1, Number(ttlMs) || HOST_OCCUPIED_PORTS_TTL_MS);
  if (now - entry.updatedAt >= effectiveTtl) {
    snapshots.delete(hostId);
    return null;
  }
  return entry;
}

/**
 * Update a host's external occupied-port snapshot reported by the Agent.
 *
 * When `raw` is `undefined` or not a plain object, existing state is preserved
 * unchanged so partial/legacy payloads do not wipe recent listener data.
 */
export function updateHostOccupiedPorts(
  hostIdValue: unknown,
  raw: unknown,
  now = Date.now(),
): HostOccupiedPortsSnapshot | null {
  const hostId = normalizeHostId(hostIdValue);
  if (!hostId || !isPlainObject(raw)) return null;
  if (now - lastPrunedAt >= PRUNE_INTERVAL_MS) {
    pruneHostOccupiedPorts(now);
    lastPrunedAt = now;
  }
  const tcp = sanitizeOccupiedPortList(raw.tcp);
  const udp = sanitizeOccupiedPortList(raw.udp);
  const stored: StoredHostOccupiedPorts = {
    tcp,
    udp,
    tcpSet: new Set(tcp),
    udpSet: new Set(udp),
    updatedAt: now,
  };
  setBoundedMapValue(snapshots, hostId, stored, MAX_TRACKED_HOSTS);
  return {
    tcp: [...tcp],
    udp: [...udp],
    updatedAt: now,
  };
}

export function getHostOccupiedPortsSnapshot(
  hostIdValue: unknown,
  now = Date.now(),
  ttlMs = HOST_OCCUPIED_PORTS_TTL_MS,
): HostOccupiedPortsSnapshot | null {
  const entry = getFreshEntry(hostIdValue, now, ttlMs);
  if (!entry) return null;
  return {
    tcp: [...entry.tcp],
    udp: [...entry.udp],
    updatedAt: entry.updatedAt,
  };
}

export function getHostExternallyOccupiedPorts(
  hostIdValue: unknown,
  protocol?: unknown,
  now = Date.now(),
  ttlMs = HOST_OCCUPIED_PORTS_TTL_MS,
): Set<number> {
  const entry = getFreshEntry(hostIdValue, now, ttlMs);
  if (!entry) return new Set();
  const normalized = normalizeOccupiedPortProtocol(protocol);
  if (normalized === "tcp") return new Set(entry.tcp);
  if (normalized === "udp") return new Set(entry.udp);
  const combined = new Set<number>(entry.tcp);
  for (const port of entry.udp) combined.add(port);
  return combined;
}

export function isHostPortExternallyOccupied(
  hostIdValue: unknown,
  portValue: unknown,
  protocol?: unknown,
  now = Date.now(),
  ttlMs = HOST_OCCUPIED_PORTS_TTL_MS,
): boolean {
  const port = normalizePort(portValue);
  if (!port) return false;
  const entry = getFreshEntry(hostIdValue, now, ttlMs);
  if (!entry) return false;
  const normalized = normalizeOccupiedPortProtocol(protocol);
  if (normalized === "tcp") return entry.tcpSet.has(port);
  if (normalized === "udp") return entry.udpSet.has(port);
  return entry.tcpSet.has(port) || entry.udpSet.has(port);
}

export function clearHostOccupiedPorts(hostIdValue: unknown): boolean {
  const hostId = normalizeHostId(hostIdValue);
  if (!hostId) return false;
  return snapshots.delete(hostId);
}

export function clearAllHostOccupiedPorts(): void {
  snapshots.clear();
  lastPrunedAt = 0;
}

export const resetHostOccupiedPortsForTest = clearAllHostOccupiedPorts;
