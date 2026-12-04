export const AVATAR_MAX_BYTES = 50 * 1024;
export const AVATAR_MAX_DATA_URL_LENGTH = 90 * 1024;
export const BRAND_LOGO_MAX_BYTES = 100 * 1024;
export const BRAND_LOGO_MAX_DATA_URL_LENGTH = 150 * 1024;
export const AVATAAARS_PREFIX = "avataaars:";
export const MULTIAVATAR_PREFIX = "multiavatar:";
export const LEGACY_AVATAR_PRESET_PREFIX = "preset:";
export const AVATAR_DAILY_CHANGE_LIMIT = 3;
export const AVATAR_RANDOM_WINDOW_MS = 60 * 1000;
export const AVATAR_RANDOM_WINDOW_LIMIT = 10;

export const IDENTICON_AVATAR_PREFIX = "identicon:";
export const BUILTIN_AVATAR_PREFIX = "builtin:";

export const BUILTIN_AVATARS = [
  { id: "grid-01", name: "像素头像 #1", nameEn: "Identicon #1" },
  { id: "grid-02", name: "像素头像 #2", nameEn: "Identicon #2" },
  { id: "grid-03", name: "像素头像 #3", nameEn: "Identicon #3" },
  { id: "grid-04", name: "像素头像 #4", nameEn: "Identicon #4" },
  { id: "grid-05", name: "像素头像 #5", nameEn: "Identicon #5" },
  { id: "grid-06", name: "像素头像 #6", nameEn: "Identicon #6" },
  { id: "grid-07", name: "像素头像 #7", nameEn: "Identicon #7" },
  { id: "grid-08", name: "像素头像 #8", nameEn: "Identicon #8" },
  { id: "grid-09", name: "像素头像 #9", nameEn: "Identicon #9" },
  { id: "grid-10", name: "像素头像 #10", nameEn: "Identicon #10" },
  { id: "grid-11", name: "像素头像 #11", nameEn: "Identicon #11" },
  { id: "grid-12", name: "像素头像 #12", nameEn: "Identicon #12" },
  { id: "grid-13", name: "像素头像 #13", nameEn: "Identicon #13" },
  { id: "grid-14", name: "像素头像 #14", nameEn: "Identicon #14" },
  { id: "grid-15", name: "像素头像 #15", nameEn: "Identicon #15" },
  { id: "grid-16", name: "像素头像 #16", nameEn: "Identicon #16" },
  { id: "grid-17", name: "像素头像 #17", nameEn: "Identicon #17" },
  { id: "grid-18", name: "像素头像 #18", nameEn: "Identicon #18" },
  { id: "grid-19", name: "像素头像 #19", nameEn: "Identicon #19" },
  { id: "grid-20", name: "像素头像 #20", nameEn: "Identicon #20" },
] as const;

export type BuiltinAvatarId = typeof BUILTIN_AVATARS[number]["id"];

const IDENTICON_BG = "#f0f3f6";
const IDENTICON_PALETTE = [
  "#2563eb",
  "#0891b2",
  "#059669",
  "#16a34a",
  "#65a30d",
  "#d97706",
  "#ea580c",
  "#dc2626",
  "#e11d48",
  "#db2777",
  "#9333ea",
  "#4f46e5",
] as const;

const IDENTICON_RE = /^identicon:[a-zA-Z0-9_-]{1,64}$/;
const AVATAAARS_RE = /^avataaars:[a-z0-9_-]{1,80}$/i;
const MULTIAVATAR_RE = /^multiavatar:[a-z0-9_-]{1,80}$/i;
const LEGACY_PRESET_RE = /^preset:[a-z0-9_-]{1,80}$/i;
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif);base64,/i;

function fnv1a32(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function renderIdenticonSvg(seed: string): string {
  const normalized = String(seed || "justforward").trim() || "justforward";
  const colorHash = fnv1a32(normalized);
  const gridHash = fnv1a32(`${normalized}#grid`);
  const fg = IDENTICON_PALETTE[colorHash % IDENTICON_PALETTE.length];

  const half: boolean[][] = Array.from({ length: 5 }, (_, row) =>
    Array.from({ length: 3 }, (_, col) => {
      const bitIndex = row * 3 + col;
      return ((gridHash >>> bitIndex) & 1) === 1;
    }),
  );

  const countLit = () => {
    let total = 0;
    for (let row = 0; row < 5; row += 1) {
      if (half[row][0]) total += 2;
      if (half[row][1]) total += 2;
      if (half[row][2]) total += 1;
    }
    return total;
  };

  const fallbackCells: readonly [number, number][] = [
    [1, 1],
    [2, 2],
    [3, 1],
    [2, 0],
    [0, 2],
  ];
  for (const [row, col] of fallbackCells) {
    if (countLit() >= 4) break;
    half[row][col] = true;
  }

  const rects: string[] = [];
  for (let row = 0; row < 5; row += 1) {
    for (let col = 0; col < 5; col += 1) {
      const mirrorCol = col < 3 ? col : 4 - col;
      if (half[row][mirrorCol]) {
        rects.push(`<rect x="${5 + col * 10}" y="${5 + row * 10}" width="10" height="10"/>`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60" shape-rendering="crispEdges"><rect width="60" height="60" fill="${IDENTICON_BG}"/><g fill="${fg}">${rects.join("")}</g></svg>`;
}

export function identiconDataUrl(seed: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(renderIdenticonSvg(seed))}`;
}

export function identiconAvatarValue(seed: string) {
  const clean = normalizeSeed(seed).slice(0, 64) || "justforward";
  return `${IDENTICON_AVATAR_PREFIX}${clean}`;
}

export function isIdenticonAvatarValue(value?: string | null) {
  return IDENTICON_RE.test(String(value || "").trim());
}

export function builtinAvatarValue(id: BuiltinAvatarId) {
  return `${BUILTIN_AVATAR_PREFIX}${id}`;
}

function isPresetBuiltinAvatarValue(value?: string | null) {
  const text = String(value || "").trim();
  return BUILTIN_AVATARS.some((avatar) => builtinAvatarValue(avatar.id) === text);
}

export function isBuiltinAvatarValue(value?: string | null) {
  const text = String(value || "").trim();
  return isIdenticonAvatarValue(text) || isPresetBuiltinAvatarValue(text);
}

// Map old generated avatars deterministically without rewriting user records.
export function builtinAvatarForSeed(seed: string | number) {
  const hash = fnv1a32(String(seed));
  return builtinAvatarValue(BUILTIN_AVATARS[hash % BUILTIN_AVATARS.length].id);
}

function randomHex10(): string {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(5);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  let out = "";
  for (let i = 0; i < 10; i += 1) {
    out += Math.floor(Math.random() * 16).toString(16);
  }
  return out;
}

export function randomBuiltinAvatarValue(exclude?: string | null) {
  let candidate = `${IDENTICON_AVATAR_PREFIX}${randomHex10()}`;
  while (candidate === exclude) {
    candidate = `${IDENTICON_AVATAR_PREFIX}${randomHex10()}`;
  }
  return candidate;
}

export function builtinAvatarPath(value?: string | null, fallback?: string | number | null) {
  const text = String(value || "").trim();
  if (isIdenticonAvatarValue(text)) {
    return identiconDataUrl(text.slice(IDENTICON_AVATAR_PREFIX.length));
  }
  const normalized = isPresetBuiltinAvatarValue(text)
    ? text
    : builtinAvatarForSeed(avatarSeedFromValue(text, fallback));
  return identiconDataUrl(normalized.slice(BUILTIN_AVATAR_PREFIX.length));
}

function normalizeSeed(seed: string) {
  return String(seed || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function isAvataaarsValue(value?: string | null) {
  return AVATAAARS_RE.test(String(value || ""));
}

export function isMultiavatarValue(value?: string | null) {
  return MULTIAVATAR_RE.test(String(value || ""));
}

export function isLegacyAvatarPreset(value?: string | null) {
  return LEGACY_PRESET_RE.test(String(value || ""));
}

export function migrateLegacyAvatarValue(value?: string | null, fallback?: string | number | null) {
  const text = String(value || "").trim();
  if (isBuiltinAvatarValue(text) || (IMAGE_DATA_URL_RE.test(text) && isValidAvatarValue(text))) return text;
  return builtinAvatarForSeed(avatarSeedFromValue(text, fallback));
}

export function avatarSeedFromValue(value?: string | null, fallback?: string | number | null) {
  const text = String(value || "").trim();
  if (isIdenticonAvatarValue(text)) return text.slice(IDENTICON_AVATAR_PREFIX.length);
  if (isPresetBuiltinAvatarValue(text)) return text.slice(BUILTIN_AVATAR_PREFIX.length);
  if (isAvataaarsValue(text)) return text.slice(AVATAAARS_PREFIX.length);
  if (isMultiavatarValue(text)) return text.slice(MULTIAVATAR_PREFIX.length);
  if (isLegacyAvatarPreset(text)) return text.slice(LEGACY_AVATAR_PRESET_PREFIX.length);
  return normalizeSeed(String(fallback || "justforward")) || "justforward";
}

export const multiavatarSeedFromValue = avatarSeedFromValue;

export function getAvatarDataUrlByteLength(value: string) {
  const text = String(value || "");
  const marker = ";base64,";
  const markerIndex = text.indexOf(marker);
  if (markerIndex < 0) return new TextEncoder().encode(text).length;
  const base64 = text.slice(markerIndex + marker.length).replace(/\s/g, "");
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

export function isValidAvatarValue(value?: string | null) {
  const text = String(value || "").trim();
  if (!text) return false;
  if (isBuiltinAvatarValue(text)) return true;
  if (isAvataaarsValue(text)) return true;
  if (isMultiavatarValue(text)) return true;
  if (isLegacyAvatarPreset(text)) return true;
  if (text.length > AVATAR_MAX_DATA_URL_LENGTH) return false;
  if (!IMAGE_DATA_URL_RE.test(text)) return false;
  return getAvatarDataUrlByteLength(text) <= AVATAR_MAX_BYTES;
}

export function normalizeAvatarValue(value?: string | null) {
  const text = String(value || "").trim();
  return isValidAvatarValue(text) ? text : null;
}

export function isValidBrandLogoValue(value?: string | null) {
  const text = String(value || "").trim();
  if (!text) return true;
  if (text.length > BRAND_LOGO_MAX_DATA_URL_LENGTH) return false;
  if (!IMAGE_DATA_URL_RE.test(text)) return false;
  return getAvatarDataUrlByteLength(text) <= BRAND_LOGO_MAX_BYTES;
}
