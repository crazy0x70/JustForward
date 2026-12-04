import { getSetting } from "./repositories/settingsRepository";
import {
  normalizeAuthCaptchaProvider,
  type AuthCaptchaMode,
  type AuthCaptchaProvider,
  type PublicAuthCaptchaConfig,
} from "../shared/authCaptcha";

export type AuthCaptchaRuntimeConfig = {
  enabled: boolean;
  mode: AuthCaptchaMode;
  provider: AuthCaptchaProvider;
  turnstileSiteKey: string;
  turnstileSecretKey: string;
};

export function resolveAuthCaptchaConfig(settings: {
  authCaptchaEnabled?: string | null;
  authCaptchaProvider?: string | null;
  authTurnstileSiteKey?: string | null;
  authTurnstileSecretKey?: string | null;
}): AuthCaptchaRuntimeConfig {
  const enabled = settings.authCaptchaEnabled !== "false";
  const provider = normalizeAuthCaptchaProvider(settings.authCaptchaProvider);
  const turnstileSiteKey = String(settings.authTurnstileSiteKey ?? "").trim();
  const turnstileSecretKey = String(settings.authTurnstileSecretKey ?? "").trim();
  const mode: AuthCaptchaMode = turnstileSiteKey && turnstileSecretKey ? "turnstile" : "local";
  return {
    enabled,
    mode,
    provider,
    turnstileSiteKey,
    turnstileSecretKey,
  };
}

export function toPublicAuthCaptchaConfig(config: AuthCaptchaRuntimeConfig): PublicAuthCaptchaConfig {
  return {
    enabled: config.enabled,
    mode: config.mode,
    provider: config.provider,
    turnstileSiteKey: config.mode === "turnstile" ? config.turnstileSiteKey : "",
  };
}

export async function getAuthCaptchaConfig(): Promise<AuthCaptchaRuntimeConfig> {
  const [authCaptchaEnabled, authCaptchaProvider, authTurnstileSiteKey, authTurnstileSecretKey] = await Promise.all([
    getSetting("authCaptchaEnabled"),
    getSetting("authCaptchaProvider"),
    getSetting("authTurnstileSiteKey"),
    getSetting("authTurnstileSecretKey"),
  ]);
  return resolveAuthCaptchaConfig({
    authCaptchaEnabled,
    authCaptchaProvider,
    authTurnstileSiteKey,
    authTurnstileSecretKey,
  });
}
