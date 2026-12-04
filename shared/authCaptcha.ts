export const LOCAL_CAPTCHA_KINDS = ["slider", "word_click", "rotate", "concat"] as const;
export type LocalCaptchaKind = (typeof LOCAL_CAPTCHA_KINDS)[number];

export const AUTH_CAPTCHA_PROVIDERS = ["random", ...LOCAL_CAPTCHA_KINDS] as const;
export type AuthCaptchaProvider = (typeof AUTH_CAPTCHA_PROVIDERS)[number];

export const AUTH_CAPTCHA_MODES = ["turnstile", "local"] as const;
export type AuthCaptchaMode = (typeof AUTH_CAPTCHA_MODES)[number];

export type PublicAuthCaptchaConfig = {
  enabled: boolean;
  mode: AuthCaptchaMode;
  provider: AuthCaptchaProvider;
  turnstileSiteKey: string;
};

/** Missing/invalid/legacy persisted settings fall back to random local challenge selection. */
export function normalizeAuthCaptchaProvider(value: unknown): AuthCaptchaProvider {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "slider") return "slider";
  if (normalized === "word_click" || normalized === "word_image_click") return "word_click";
  if (normalized === "rotate") return "rotate";
  if (normalized === "concat") return "concat";
  return "random";
}

export function normalizeAuthCaptchaMode(value: unknown): AuthCaptchaMode {
  return String(value ?? "").trim().toLowerCase() === "turnstile" ? "turnstile" : "local";
}
