/** Last-known visual state cache for forwarding rules (presentation-only, never replaces server authority). */
import { getLanguage, type Language } from "@/i18n";

export const RULE_STATUS_CACHE_VERSION = 1;
export const RULE_STATUS_CACHE_STORAGE_PREFIX = "justforward.rules.visualStatus.v1.";

export type RuleVisualStatusState = "disabled" | "running" | "pending" | "error";
export type RuleVisualStatusSnapshot = { state: RuleVisualStatusState; title: string; updatedAt: number };
export type RuleVisualStatusSnapshotInput = { state: RuleVisualStatusState; title?: unknown; updatedAt?: unknown };

const VALID_STATES = new Set<RuleVisualStatusState>(["disabled", "running", "pending", "error"]);
const MAX_TITLE_LENGTH = 512;
const MAX_CACHED_RULES = 2_000;

const SUPPORTED_LANGUAGES: readonly Language[] = ["zh-CN", "en"];
const memoryCacheByScope = new Map<string, Map<number, RuleVisualStatusSnapshot>>();
const storageLoadedScopes = new Set<string>();

const normalizeUserId = (v: unknown) => v == null ? null : (String(v).trim() || null);
const normalizeRuleId = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : 0; };
const scopeKeyFor = (userKey: string, language: Language) => `${language}:${userKey}`;
const storageKey = (userKey: string, language: Language) => `${RULE_STATUS_CACHE_STORAGE_PREFIX}${language}.${encodeURIComponent(userKey)}`;
const legacyStorageKey = (userKey: string) => `${RULE_STATUS_CACHE_STORAGE_PREFIX}${encodeURIComponent(userKey)}`;

function normalizeTimestamp(value: unknown, fallback = 0) {
  if (value instanceof Date) { const t = value.getTime(); return Number.isFinite(t) && t > 0 ? t : fallback; }
  if (typeof value === "number" && Number.isFinite(value)) return value <= 0 ? fallback : value < 1e12 ? value * 1000 : value;
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? num * 1000 : num;
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }
  return fallback;
}

export function normalizeRuleStatusSnapshot(value: unknown, fallbackUpdatedAt = 0): RuleVisualStatusSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const src = value as Record<string, unknown>;
  const state = String(src.state || "").trim().toLowerCase() as RuleVisualStatusState;
  const updatedAt = VALID_STATES.has(state) ? normalizeTimestamp(src.updatedAt, fallbackUpdatedAt) : 0;
  return updatedAt ? { state, title: String(src.title ?? "").slice(0, MAX_TITLE_LENGTH), updatedAt } : null;
}

function storageForClient(): Storage | null {
  if (typeof window === "undefined") return null;
  try { return window.localStorage || null; } catch { return null; }
}

function trimCache(cache: Map<number, RuleVisualStatusSnapshot>) {
  if (cache.size <= MAX_CACHED_RULES) return;
  const keep = Array.from(cache.entries()).sort(([, a], [, b]) => b.updatedAt - a.updatedAt).slice(0, MAX_CACHED_RULES);
  cache.clear();
  keep.forEach(([id, snap]) => cache.set(id, snap));
}

function getUserCache(userId: unknown, language: Language = getLanguage()) {
  const userKey = normalizeUserId(userId);
  if (!userKey) return { userKey: null, language, cache: null as Map<number, RuleVisualStatusSnapshot> | null };
  const scopeKey = scopeKeyFor(userKey, language);
  let cache = memoryCacheByScope.get(scopeKey);
  if (!cache) memoryCacheByScope.set(scopeKey, cache = new Map());
  if (!storageLoadedScopes.has(scopeKey)) {
    storageLoadedScopes.add(scopeKey);
    try {
      const storage = storageForClient();
      const raw = storage?.getItem(storageKey(userKey, language))
        ?? (language === "zh-CN" ? storage?.getItem(legacyStorageKey(userKey)) : null);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, any>;
        const entries = parsed?.entries && typeof parsed.entries === "object" ? parsed.entries : parsed;
        for (const [rawId, val] of Object.entries(entries || {})) {
          const ruleId = normalizeRuleId(rawId);
          const snap = normalizeRuleStatusSnapshot(val);
          const cur = ruleId ? cache.get(ruleId) : undefined;
          if (ruleId && snap && (!cur || snap.updatedAt > cur.updatedAt)) cache.set(ruleId, snap);
        }
        trimCache(cache);
      }
    } catch {}
  }
  return { userKey, language, cache };
}

function persistUserCache(userKey: string, cache: Map<number, RuleVisualStatusSnapshot>, language: Language = getLanguage()) {
  trimCache(cache);
  const storage = storageForClient();
  if (!storage) return;
  const entries: Record<string, RuleVisualStatusSnapshot> = {};
  cache.forEach((snap, id) => { entries[String(id)] = { ...snap }; });
  try {
    storage.setItem(storageKey(userKey, language), JSON.stringify({ version: RULE_STATUS_CACHE_VERSION, entries }));
    if (language === "zh-CN") storage.removeItem(legacyStorageKey(userKey));
  } catch {}
}

export function readRuleStatusSnapshot(userId: unknown, ruleId: unknown): RuleVisualStatusSnapshot | null {
  const id = normalizeRuleId(ruleId);
  const snap = id ? getUserCache(userId).cache?.get(id) : undefined;
  return snap ? { ...snap } : null;
}

export function readRuleStatusSnapshots(userId: unknown, ruleIds?: Iterable<number>): Map<number, RuleVisualStatusSnapshot> {
  const { cache } = getUserCache(userId);
  const result = new Map<number, RuleVisualStatusSnapshot>();
  if (!cache) return result;
  if (ruleIds === undefined) {
    cache.forEach((snap, id) => result.set(id, { ...snap }));
    return result;
  }
  for (const rawId of ruleIds) {
    const id = normalizeRuleId(rawId);
    const snap = id ? cache.get(id) : undefined;
    if (snap) result.set(id, { ...snap });
  }
  return result;
}

export function writeRuleStatusSnapshots(
  userId: unknown,
  snapshots: ReadonlyMap<number, RuleVisualStatusSnapshotInput> | Iterable<readonly [number, RuleVisualStatusSnapshotInput]>,
): number {
  const { userKey, language, cache } = getUserCache(userId);
  if (!userKey || !cache) return 0;
  let written = 0;
  const entries = snapshots instanceof Map ? snapshots.entries() : snapshots;
  for (const [rawId, input] of entries) {
    const ruleId = normalizeRuleId(rawId);
    if (!ruleId || !input) continue;
    const now = Date.now();
    const snap = normalizeRuleStatusSnapshot({ ...input, updatedAt: input.updatedAt ?? now }, now);
    const cur = snap ? cache.get(ruleId) : undefined;
    if (!snap || (cur && cur.updatedAt > snap.updatedAt)) continue;
    cache.set(ruleId, snap);
    written += 1;
  }
  if (written > 0) persistUserCache(userKey, cache, language);
  return written;
}

export function writeRuleStatusSnapshot(userId: unknown, ruleId: unknown, input: RuleVisualStatusSnapshotInput): boolean {
  const id = normalizeRuleId(ruleId);
  return id > 0 && writeRuleStatusSnapshots(userId, [[id, input]]) > 0;
}

export function clearRuleStatusSnapshots(userId: unknown, ruleIds?: Iterable<number>): number {
  const userKey = normalizeUserId(userId);
  if (!userKey) return 0;
  const storage = storageForClient();
  const removeStorage = (language: Language) => {
    try {
      storage?.removeItem(storageKey(userKey, language));
      if (language === "zh-CN") storage?.removeItem(legacyStorageKey(userKey));
    } catch {}
  };
  if (ruleIds === undefined) {
    let removed = 0;
    for (const language of SUPPORTED_LANGUAGES) {
      const scopeKey = scopeKeyFor(userKey, language);
      removed += memoryCacheByScope.get(scopeKey)?.size || 0;
      memoryCacheByScope.delete(scopeKey);
      storageLoadedScopes.delete(scopeKey);
      removeStorage(language);
    }
    return removed;
  }
  const targetIds = Array.from(ruleIds, normalizeRuleId).filter((id) => id > 0);
  const removedIds = new Set<number>();
  for (const language of SUPPORTED_LANGUAGES) {
    const { cache } = getUserCache(userKey, language);
    if (!cache) continue;
    let changed = false;
    for (const id of targetIds) {
      if (cache.delete(id)) {
        removedIds.add(id);
        changed = true;
      }
    }
    const scopeKey = scopeKeyFor(userKey, language);
    if (cache.size === 0) {
      memoryCacheByScope.delete(scopeKey);
      if (changed) removeStorage(language);
    } else if (changed) {
      persistUserCache(userKey, cache, language);
    }
  }
  return removedIds.size;
}
