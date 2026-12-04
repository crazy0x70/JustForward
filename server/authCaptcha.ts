import { createHash, randomInt } from "node:crypto";
import { nanoid } from "nanoid";
import { setBoundedMapValue } from "./boundedCache";
import { normalizeClientIp } from "./trustProxy";
import type { AuthCaptchaRuntimeConfig } from "./authCaptchaConfig";
import {
  LOCAL_CAPTCHA_KINDS,
  type AuthCaptchaProvider,
  type LocalCaptchaKind,
} from "../shared/authCaptcha";
import {
  LOCAL_CONCAT_TOLERANCE_PX,
  LOCAL_ROTATE_TOLERANCE_DEG,
  LOCAL_SLIDER_TOLERANCE_PX,
  LOCAL_WORD_CLICK_TOLERANCE_PX,
  generateConcatCaptcha,
  generateRotateCaptcha,
  generateSliderCaptcha,
  generateWordClickCaptcha,
} from "./localCaptchaGenerator";

export type { LocalCaptchaKind };

export const LOGIN_CAPTCHA_FAILURE_THRESHOLD = 0;
export const LOGIN_CAPTCHA_REQUIREMENT_TTL_MS = 15 * 60 * 1000;
export const CAPTCHA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const CAPTCHA_REFRESH_WINDOW_MS = 60 * 1000;
export const CAPTCHA_REFRESH_MAX_PER_WINDOW = 10;
export const TURNSTILE_REPLAY_TTL_MS = 10 * 60 * 1000;
export const TURNSTILE_VERIFY_TIMEOUT_MS = 5_000;
export const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const CAPTCHA_MAX_CHALLENGES = 5_000;
const TURNSTILE_MAX_REPLAY_KEYS = 10_000;
const CAPTCHA_MAX_RATE_LIMIT_KEYS = 50_000;

export type CaptchaPurpose = "login" | "register";
export type ClickPoint = { x: number; y: number };

type TurnstileFetcher = (url: string, init: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export type CaptchaVerifyInput = {
  turnstileToken?: string;
  captchaId?: string;
  captchaType?: LocalCaptchaKind;
  sliderValue?: number;
  clickPoints?: ClickPoint[];
};

type StoredLocalChallenge =
  | { kind: "slider"; targetX: number; expiresAt: number; ip: string; purpose: CaptchaPurpose }
  | { kind: "word_click"; targets: Array<{ char: string; x: number; y: number }>; expiresAt: number; ip: string; purpose: CaptchaPurpose }
  | { kind: "rotate"; targetAngle: number; expiresAt: number; ip: string; purpose: CaptchaPurpose }
  | { kind: "concat"; targetX: number; expiresAt: number; ip: string; purpose: CaptchaPurpose };

interface FailureEntry {
  count: number;
  lastFailureAt: number;
}

interface CaptchaServiceOptions {
  challengeTtlMs?: number;
  requirementTtlMs?: number;
  failureThreshold?: number;
  refreshWindowMs?: number;
  refreshMaxPerWindow?: number;
  maxChallenges?: number;
  maxRateLimitKeys?: number;
  turnstileReplayTtlMs?: number;
  maxTurnstileReplayKeys?: number;
  turnstileFetcher?: TurnstileFetcher;
}

export class CaptchaRefreshRateLimitError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super("CAPTCHA_REFRESH_RATE_LIMITED");
    this.name = "CaptchaRefreshRateLimitError";
  }
}

function normalizeUsername(username: string) {
  return String(username || "").trim().toLowerCase();
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function angularDelta(actualDeg: number, targetDeg: number): number {
  const diff = (((actualDeg - targetDeg) % 360) + 540) % 360 - 180;
  return Math.abs(diff);
}

export class AuthCaptchaService {
  private readonly challenges = new Map<string, StoredLocalChallenge>();
  private readonly turnstileReplayCache = new Map<string, number>();
  private readonly loginFailures = new Map<string, FailureEntry>();
  private readonly refreshTimestamps = new Map<string, number[]>();
  private readonly challengeTtlMs: number;
  private readonly requirementTtlMs: number;
  private readonly failureThreshold: number;
  private readonly refreshWindowMs: number;
  private readonly refreshMaxPerWindow: number;
  private readonly maxChallenges: number;
  private readonly maxRateLimitKeys: number;
  private readonly turnstileReplayTtlMs: number;
  private readonly maxTurnstileReplayKeys: number;
  private readonly turnstileFetcher: TurnstileFetcher;

  constructor(options: CaptchaServiceOptions = {}) {
    this.challengeTtlMs = options.challengeTtlMs ?? CAPTCHA_CHALLENGE_TTL_MS;
    this.requirementTtlMs = options.requirementTtlMs ?? LOGIN_CAPTCHA_REQUIREMENT_TTL_MS;
    this.failureThreshold = options.failureThreshold ?? LOGIN_CAPTCHA_FAILURE_THRESHOLD;
    this.refreshWindowMs = options.refreshWindowMs ?? CAPTCHA_REFRESH_WINDOW_MS;
    this.refreshMaxPerWindow = options.refreshMaxPerWindow ?? CAPTCHA_REFRESH_MAX_PER_WINDOW;
    this.maxChallenges = options.maxChallenges ?? CAPTCHA_MAX_CHALLENGES;
    this.maxRateLimitKeys = options.maxRateLimitKeys ?? CAPTCHA_MAX_RATE_LIMIT_KEYS;
    this.turnstileReplayTtlMs = options.turnstileReplayTtlMs ?? TURNSTILE_REPLAY_TTL_MS;
    this.maxTurnstileReplayKeys = options.maxTurnstileReplayKeys ?? TURNSTILE_MAX_REPLAY_KEYS;
    this.turnstileFetcher = options.turnstileFetcher ?? ((url, init) => fetch(url, init));
  }

  private loginKey(ip: string, username: string) {
    return `${normalizeClientIp(ip)}:${normalizeUsername(username)}`;
  }

  private consumeRefreshSlot(ip: string, now: number) {
    const key = normalizeClientIp(ip);
    const cutoff = now - this.refreshWindowMs;
    const active = (this.refreshTimestamps.get(key) || []).filter((timestamp) => timestamp > cutoff);
    if (active.length >= this.refreshMaxPerWindow) {
      const retryAfterMs = active[0] + this.refreshWindowMs - now;
      setBoundedMapValue(this.refreshTimestamps, key, active, this.maxRateLimitKeys);
      throw new CaptchaRefreshRateLimitError(Math.max(1, Math.ceil(retryAfterMs / 1000)));
    }
    active.push(now);
    setBoundedMapValue(this.refreshTimestamps, key, active, this.maxRateLimitKeys);
  }

  private pruneChallengeMap(now: number) {
    if (this.challenges.size < this.maxChallenges) return;
    for (const [id, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) this.challenges.delete(id);
    }
    while (this.challenges.size >= this.maxChallenges) {
      const oldestId = this.challenges.keys().next().value;
      if (!oldestId) break;
      this.challenges.delete(oldestId);
    }
  }

  private pruneTurnstileReplayCache(now: number) {
    for (const [hash, expiresAt] of this.turnstileReplayCache) {
      if (expiresAt <= now) this.turnstileReplayCache.delete(hash);
    }
  }

  pickRandomLocalKind(): LocalCaptchaKind {
    return LOCAL_CAPTCHA_KINDS[randomInt(LOCAL_CAPTCHA_KINDS.length)];
  }

  createLocalChallenge(
    provider: AuthCaptchaProvider,
    ip: string,
    purpose: CaptchaPurpose,
    requestedType?: LocalCaptchaKind,
    now = Date.now(),
  ) {
    let kind: LocalCaptchaKind;
    if (provider === "random") {
      kind = requestedType ?? this.pickRandomLocalKind();
    } else {
      if (requestedType && requestedType !== provider) {
        throw new Error("CAPTCHA_PROVIDER_MISMATCH");
      }
      kind = provider;
    }

    this.consumeRefreshSlot(ip, now);
    this.pruneChallengeMap(now);
    const captchaId = nanoid(20);
    const expiresAt = now + this.challengeTtlMs;
    const expiresInSeconds = Math.floor(this.challengeTtlMs / 1000);
    const normalizedIp = normalizeClientIp(ip);

    if (kind === "slider") {
      const generated = generateSliderCaptcha();
      this.challenges.set(captchaId, {
        kind: "slider",
        targetX: generated.targetX,
        expiresAt,
        ip: normalizedIp,
        purpose,
      });
      return {
        kind: "slider" as const,
        captchaId,
        width: generated.width,
        height: generated.height,
        pieceWidth: generated.pieceWidth,
        maxSlideX: generated.maxSlideX,
        bgDataUrl: generated.bgDataUrl,
        pieceDataUrl: generated.pieceDataUrl,
        expiresInSeconds,
      };
    }

    if (kind === "word_click") {
      const generated = generateWordClickCaptcha();
      this.challenges.set(captchaId, {
        kind: "word_click",
        targets: generated.targets,
        expiresAt,
        ip: normalizedIp,
        purpose,
      });
      return {
        kind: "word_click" as const,
        captchaId,
        width: generated.width,
        height: generated.height,
        promptChars: generated.promptChars,
        bgDataUrl: generated.bgDataUrl,
        expiresInSeconds,
      };
    }

    if (kind === "rotate") {
      const generated = generateRotateCaptcha();
      this.challenges.set(captchaId, {
        kind: "rotate",
        targetAngle: generated.targetAngle,
        expiresAt,
        ip: normalizedIp,
        purpose,
      });
      return {
        kind: "rotate" as const,
        captchaId,
        size: generated.size,
        initialAngle: generated.initialAngle,
        imageDataUrl: generated.imageDataUrl,
        expiresInSeconds,
      };
    }

    const generated = generateConcatCaptcha();
    this.challenges.set(captchaId, {
      kind: "concat",
      targetX: generated.targetX,
      expiresAt,
      ip: normalizedIp,
      purpose,
    });
    return {
      kind: "concat" as const,
      captchaId,
      width: generated.width,
      height: generated.height,
      splitY: generated.splitY,
      maxSlideX: generated.maxSlideX,
      bgDataUrl: generated.bgDataUrl,
      topDataUrl: generated.topDataUrl,
      expiresInSeconds,
    };
  }

  verifyLocalChallenge(
    provider: AuthCaptchaProvider,
    input: CaptchaVerifyInput,
    ip: string,
    purpose: CaptchaPurpose,
    now = Date.now(),
  ): boolean {
    const captchaId = String(input.captchaId || "").trim();
    if (!captchaId) return false;
    const challenge = this.challenges.get(captchaId);
    if (!challenge) return false;
    this.challenges.delete(captchaId);

    if (challenge.expiresAt <= now) return false;
    if (challenge.ip !== normalizeClientIp(ip)) return false;
    if (challenge.purpose !== purpose) return false;
    if (provider !== "random" && challenge.kind !== provider) return false;
    if (input.captchaType && input.captchaType !== challenge.kind) return false;

    if (challenge.kind === "slider") {
      if (typeof input.sliderValue !== "number" || !Number.isFinite(input.sliderValue)) return false;
      return Math.abs(input.sliderValue - challenge.targetX) <= LOCAL_SLIDER_TOLERANCE_PX;
    }

    if (challenge.kind === "concat") {
      if (typeof input.sliderValue !== "number" || !Number.isFinite(input.sliderValue)) return false;
      return Math.abs(input.sliderValue - challenge.targetX) <= LOCAL_CONCAT_TOLERANCE_PX;
    }

    if (challenge.kind === "rotate") {
      if (typeof input.sliderValue !== "number" || !Number.isFinite(input.sliderValue)) return false;
      return angularDelta(input.sliderValue, challenge.targetAngle) <= LOCAL_ROTATE_TOLERANCE_DEG;
    }

    const points = input.clickPoints;
    if (!Array.isArray(points) || points.length !== challenge.targets.length) return false;
    for (let i = 0; i < challenge.targets.length; i++) {
      const target = challenge.targets[i];
      const pt = points[i];
      if (!pt || typeof pt.x !== "number" || typeof pt.y !== "number" || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
        return false;
      }
      const dist = Math.hypot(pt.x - target.x, pt.y - target.y);
      if (dist > LOCAL_WORD_CLICK_TOLERANCE_PX) return false;
    }
    return true;
  }

  async verifyTurnstileToken(
    secretKey: string,
    token: string,
    now = Date.now(),
  ): Promise<boolean> {
    const trimmedSecret = String(secretKey || "").trim();
    const trimmedToken = String(token || "").trim();
    if (!trimmedSecret || !trimmedToken || trimmedToken.length > 2048) return false;

    this.pruneTurnstileReplayCache(now);
    const tokenDigest = hashToken(trimmedToken);
    const existingExpiry = this.turnstileReplayCache.get(tokenDigest);
    if (existingExpiry && existingExpiry > now) {
      return false;
    }
    setBoundedMapValue(
      this.turnstileReplayCache,
      tokenDigest,
      now + this.turnstileReplayTtlMs,
      this.maxTurnstileReplayKeys,
    );

    try {
      const body = new URLSearchParams({
        secret: trimmedSecret,
        response: trimmedToken,
      });
      const response = await this.turnstileFetcher(TURNSTILE_SITEVERIFY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(TURNSTILE_VERIFY_TIMEOUT_MS),
      });
      if (!response.ok) return false;
      const payload = (await response.json()) as { success?: unknown } | null;
      return payload?.success === true;
    } catch (error) {
      console.warn(`[Auth] Turnstile verification failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  hasAnyResponsePayload(input: CaptchaVerifyInput): boolean {
    return Boolean(
      input.turnstileToken
      || input.captchaId
      || input.sliderValue !== undefined
      || (Array.isArray(input.clickPoints) && input.clickPoints.length > 0),
    );
  }

  verifyResponse(
    policy: AuthCaptchaProvider | Pick<AuthCaptchaRuntimeConfig, "mode" | "provider" | "turnstileSecretKey">,
    input: CaptchaVerifyInput,
    ip: string,
    purpose: CaptchaPurpose,
    now = Date.now(),
  ): Promise<boolean> {
    const mode = typeof policy === "string" ? "local" : policy.mode;
    const provider = typeof policy === "string" ? policy : policy.provider;
    const secretKey = typeof policy === "string" ? "" : policy.turnstileSecretKey;

    const hasTurnstile = Boolean(input.turnstileToken);
    const hasLocal = Boolean(input.captchaId || input.sliderValue !== undefined || (input.clickPoints && input.clickPoints.length > 0));

    if (mode === "turnstile") {
      if (!hasTurnstile || hasLocal) return Promise.resolve(false);
      return this.verifyTurnstileToken(secretKey, input.turnstileToken!, now);
    }

    if (hasTurnstile || !hasLocal) return Promise.resolve(false);
    return Promise.resolve(this.verifyLocalChallenge(provider, input, ip, purpose, now));
  }

  recordLoginFailure(ip: string, username: string, now = Date.now()) {
    const key = this.loginKey(ip, username);
    const entry = this.loginFailures.get(key);
    if (!entry || now - entry.lastFailureAt >= this.requirementTtlMs) {
      setBoundedMapValue(this.loginFailures, key, { count: 1, lastFailureAt: now }, this.maxRateLimitKeys);
      return;
    }
    entry.count += 1;
    entry.lastFailureAt = now;
    setBoundedMapValue(this.loginFailures, key, entry, this.maxRateLimitKeys);
  }

  requiresLoginCaptcha(ip: string, username: string, now = Date.now()) {
    if (this.failureThreshold <= 0) return true;
    const key = this.loginKey(ip, username);
    const entry = this.loginFailures.get(key);
    if (!entry) return false;
    if (now - entry.lastFailureAt >= this.requirementTtlMs) {
      this.loginFailures.delete(key);
      return false;
    }
    return entry.count >= this.failureThreshold;
  }

  clearLoginCaptchaRequirement(ip: string, username: string) {
    this.loginFailures.delete(this.loginKey(ip, username));
  }

  pruneExpired(now = Date.now()) {
    for (const [id, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) this.challenges.delete(id);
    }
    this.pruneTurnstileReplayCache(now);
    for (const [key, entry] of this.loginFailures) {
      if (now - entry.lastFailureAt >= this.requirementTtlMs) this.loginFailures.delete(key);
    }
    const cutoff = now - this.refreshWindowMs;
    for (const [key, timestamps] of this.refreshTimestamps) {
      const active = timestamps.filter((timestamp) => timestamp > cutoff);
      if (active.length > 0) this.refreshTimestamps.set(key, active);
      else this.refreshTimestamps.delete(key);
    }
  }

  /** Test-only helper to inspect stored answer for deterministic integration tests. */
  peekChallengeForTest(captchaId: string): StoredLocalChallenge | undefined {
    return this.challenges.get(captchaId);
  }

  stateSizesForTest() {
    return {
      challenges: this.challenges.size,
      loginFailures: this.loginFailures.size,
      refreshTimestamps: this.refreshTimestamps.size,
      turnstileReplayCache: this.turnstileReplayCache.size,
    };
  }

  clearForTest() {
    this.challenges.clear();
    this.loginFailures.clear();
    this.refreshTimestamps.clear();
    this.turnstileReplayCache.clear();
  }
}

export const authCaptcha = new AuthCaptchaService();

const authCaptchaCleanupTimer = setInterval(() => authCaptcha.pruneExpired(), 5 * 60 * 1000);
authCaptchaCleanupTimer.unref?.();
