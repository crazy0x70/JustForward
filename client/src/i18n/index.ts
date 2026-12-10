import { useSyncExternalStore } from "react";
import { browserLanguage, interpolate, LANGUAGE_STORAGE_KEY, parseLanguagePreference, resolveLanguage, type Language, type LanguagePreference } from "./language";

export { LANGUAGE_STORAGE_KEY, type Language, type LanguagePreference } from "./language";

let englishDict: Record<string, string> | null = null;
let englishLoadPromise: Promise<Record<string, string> | null> | null = null;

async function ensureEnglishDictionary(): Promise<Record<string, string> | null> {
  if (englishDict) return englishDict;
  if (!englishLoadPromise) {
    englishLoadPromise = import("./en.json")
      .then((mod) => {
        englishDict = (mod.default || mod) as Record<string, string>;
        return englishDict;
      })
      .catch(() => {
        englishLoadPromise = null;
        return null;
      });
  }
  return englishLoadPromise;
}

function getSafeStorage(kind: "localStorage" | "sessionStorage"): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return (globalThis as Record<string, unknown>)[kind] as Storage | undefined;
  } catch {
    return undefined;
  }
}

function readPreference(): LanguagePreference {
  try { return parseLanguagePreference(getSafeStorage("localStorage")?.getItem(LANGUAGE_STORAGE_KEY)); }
  catch { return "auto"; }
}
function getBrowserLanguages(): readonly string[] {
  return typeof window === "undefined" || typeof navigator === "undefined" ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];
}

let preference = readPreference();
let language: Language = resolveLanguage(preference, getBrowserLanguages());
let initializationVersion = 0;
let snapshotVersion = 0;
const languageListeners = new Set<() => void>();

function getSnapshotVersion() { return snapshotVersion; }
function emitLanguageChange() {
  snapshotVersion += 1;
  for (const listener of languageListeners) listener();
}

export function subscribeLanguage(listener: () => void) {
  languageListeners.add(listener);
  return () => { languageListeners.delete(listener); };
}

export function useLanguage(): Language {
  useSyncExternalStore(subscribeLanguage, getSnapshotVersion, getSnapshotVersion);
  return language;
}

export function getLanguage() { return language; }
export function getLanguagePreference() { return preference; }
export function getFormatLocale() { return language === "en" ? "en-US" : "zh-CN"; }

export function t(source: string, values?: readonly unknown[]): string {
  const translated = language === "en" && englishDict && Object.hasOwn(englishDict, source)
    ? englishDict[source]
    : source;
  return interpolate(translated, values);
}

export function setLanguagePreference(next: LanguagePreference): boolean {
  try {
    const local = getSafeStorage("localStorage");
    if (next === "auto") local?.removeItem(LANGUAGE_STORAGE_KEY);
    else local?.setItem(LANGUAGE_STORAGE_KEY, next);
    // If persistence is blocked, preserve the choice for this tab across reload.
    getSafeStorage("sessionStorage")?.removeItem(LANGUAGE_STORAGE_KEY);
  } catch {
    try { getSafeStorage("sessionStorage")?.setItem(LANGUAGE_STORAGE_KEY, next); }
    catch { return false; }
  }
  preference = next;
  return true;
}

export async function initializeLanguage(panelBase = "") {
  const version = ++initializationVersion;
  try {
    const temporary = getSafeStorage("sessionStorage")?.getItem(LANGUAGE_STORAGE_KEY);
    if (temporary) preference = parseLanguagePreference(temporary);
  } catch { /* storage may be disabled */ }
  let country: string | undefined;
  const browserLanguages = getBrowserLanguages();
  if (preference === "auto" && !browserLanguage(browserLanguages)) {
    try {
      // Local/Docker HTML already carries this public country hint for fallback
      // when browser languages include neither Chinese nor English.
      const inline = !panelBase && typeof document !== "undefined" ? document.getElementById?.("justforward-locale")?.textContent : null;
      const response = inline ? null : await fetch(`${panelBase}/api/locale`, { signal: AbortSignal.timeout(1500), credentials: "omit" });
      if (inline || response?.ok) {
        const hint = inline ? JSON.parse(inline) : await response!.json();
        if (typeof hint.country === "string") country = hint.country;
      }
    } catch { /* locale detection must not make the panel unavailable */ }
  }
  if (version !== initializationVersion) return;
  const resolvedLanguage: Language = resolveLanguage(preference, browserLanguages, country);
  const hadEnglishDict = englishDict !== null;
  let effectiveLanguage: Language = resolvedLanguage;
  if (resolvedLanguage === "en") {
    const loaded = await ensureEnglishDictionary();
    if (version !== initializationVersion) return;
    if (!loaded) effectiveLanguage = "zh-CN";
  }
  const changed = language !== effectiveLanguage || (effectiveLanguage === "en" && !hadEnglishDict);
  language = effectiveLanguage;
  if (typeof document !== "undefined" && document.documentElement) document.documentElement.lang = language;
  if (changed) emitLanguageChange();
}
