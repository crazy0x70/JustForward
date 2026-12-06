import { z } from "zod";
import { nanoid } from "nanoid";
import jwt from "jsonwebtoken";
import { ACCOUNT_DISABLED_ERR_MSG, COOKIE_NAME, SESSION_REPLACED_ERR_MSG } from "../../shared/const";
import { TRPCError } from "@trpc/server";
import { getSessionCookieOptions } from "../_core/cookies";
import { authenticatedProcedure, publicProcedure, protectedProcedure, router } from "../_core/trpc";
import { ENV } from "../env";
import * as db from "../db";
import { getSessionKindField, isSessionLeaseActive, parseSessionLease, resolveRequestedSessionKind, SESSION_TOKEN_TTL_MS, SESSION_TOKEN_TTL_SECONDS, stripSessionSensitiveFields, type SessionKind } from "../session";
import { revokeAuthSession } from "../repositories/sessionRepository";
import { createLoginAuthSession } from "../loginSessionService";
import { authCaptcha, CaptchaRefreshRateLimitError } from "../authCaptcha";
import { getAuthCaptchaConfig, toPublicAuthCaptchaConfig } from "../authCaptchaConfig";
import { getClientIp } from "../trustProxy";
import {
  authRateLimitState,
  clearAuthAccountFailures,
  recordPasswordFailure,
} from "../authRateLimit";
import { normalizeRuleTableLayout, ruleTableLayoutSchema } from "../../shared/ruleTableLayout";
import { normalizeHostTableLayout, hostTableLayoutSchema } from "../../shared/hostTableLayout";

const DISPLAY_NAME_MAX_LENGTH = 24;

function recordPasswordFail(ip: string, username: string) {
  recordPasswordFailure(ip, username);
  authCaptcha.recordLoginFailure(ip, username);
}

function loginRateLimitState(ip: string, username: string) {
  return authRateLimitState(ip, username);
}

function clearLoginFail(ip: string, username: string) {
  clearAuthAccountFailures(ip, username);
  authCaptcha.clearLoginCaptchaRequirement(ip, username);
}

function maskIdentifier(value?: string | null) {
  const text = String(value || "").trim();
  if (!text) return "unknown";
  const [name, domain] = text.split("@");
  if (domain) {
    const visible = name.length <= 2 ? `${name[0] || "*"}*` : `${name.slice(0, 2)}***`;
    return `${visible}@${domain}`;
  }
  if (text.length <= 3) return `${text[0] || "*"}***`;
  return `${text.slice(0, 2)}***${text.slice(-1)}`;
}

function getRequestIp(ctx: { req: any }) {
  return getClientIp(ctx.req);
}

export async function issueLoginSession(ctx: any, user: any, sessionKind: SessionKind, mobile?: boolean) {
  if (user?.accountEnabled === false) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: ACCOUNT_DISABLED_ERR_MSG });
  }
  const sid = nanoid(24);
  await createLoginAuthSession({
    userId: user.id,
    sid,
    kind: sessionKind,
    expiresAt: new Date(Date.now() + SESSION_TOKEN_TTL_MS),
  });
  const token = jwt.sign({ userId: user.id, sid, kind: sessionKind }, ENV.cookieSecret, { expiresIn: SESSION_TOKEN_TTL_SECONDS });
  ctx.res.cookie(COOKIE_NAME, token, getSessionCookieOptions(ctx.req));
  return { ...stripSessionSensitiveFields(user), mobileToken: mobile ? token : null };
}

export async function createLoginSession(ctx: any, user: any, mobile?: boolean) {
  const sessionKind = resolveRequestedSessionKind(ctx.req, mobile);
  return issueLoginSession(ctx, user, sessionKind, mobile);
}

function sanitizeUser(user: any) {
  return stripSessionSensitiveFields(user);
}

export const authRouter = router({
  me: publicProcedure.query(({ ctx }) => {
    if (!ctx.user) {
      if (ctx.authFailureReason === "session_replaced" || ctx.authFailureReason === "account_disabled") {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: ctx.authFailureReason === "session_replaced" ? SESSION_REPLACED_ERR_MSG : ACCOUNT_DISABLED_ERR_MSG,
        });
      }
      return null;
    }
    if ((ctx.user as any).accountEnabled === false) {
      ctx.res.clearCookie(COOKIE_NAME, { ...getSessionCookieOptions(ctx.req), maxAge: -1 });
      throw new TRPCError({ code: "UNAUTHORIZED", message: ACCOUNT_DISABLED_ERR_MSG });
    }
    return sanitizeUser(ctx.user);
  }),

  createCaptcha: publicProcedure
    .input(z.object({
      purpose: z.enum(["login"]).default("login"),
      type: z.enum(["slider", "word_click", "rotate", "concat"]).optional(),
    }).optional())
    .mutation(async ({ input, ctx }) => {
      const config = await getAuthCaptchaConfig();
      if (!config.enabled || config.mode !== "local") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "验证码方式已更改，请刷新页面" });
      }
      ctx.res.setHeader?.("Cache-Control", "no-store");
      try {
        return authCaptcha.createLocalChallenge(
          config.provider,
          getRequestIp(ctx),
          input?.purpose ?? "login",
          input?.type,
        );
      } catch (error) {
        if (error instanceof CaptchaRefreshRateLimitError) {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: `CAPTCHA_REFRESH_RATE_LIMITED:${error.retryAfterSeconds}`,
          });
        }
        if (error instanceof Error && error.message === "CAPTCHA_PROVIDER_MISMATCH") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "验证码方式已更改，请刷新页面" });
        }
        throw error;
      }
    }),

  needsCaptcha: publicProcedure
    .input(z.object({ username: z.string().optional().default("") }).optional())
    .query(async ({ input, ctx }) => {
      const ip = getRequestIp(ctx);
      const config = await getAuthCaptchaConfig();
      const publicConfig = toPublicAuthCaptchaConfig(config);
      return {
        ...publicConfig,
        required: config.enabled && authCaptcha.requiresLoginCaptcha(ip, input?.username ?? ""),
      };
    }),

  login: publicProcedure
    .input(z.object({
      username: z.string().min(1, "请输入用户名"),
      password: z.string().min(1, "请输入密码"),
      turnstileToken: z.string().trim().min(1).max(2048).optional(),
      captchaId: z.string().trim().min(1).max(64).optional(),
      captchaType: z.enum(["slider", "word_click", "rotate", "concat"]).optional(),
      sliderValue: z.number().finite().optional(),
      clickPoints: z.array(z.object({ x: z.number().finite(), y: z.number().finite() })).max(6).optional(),
      mobile: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const ip = getRequestIp(ctx);
      const limited = loginRateLimitState(ip, input.username);
      if (limited.limited) {
        console.warn(`[Auth] Login rate limited username=${maskIdentifier(input.username)} ip=${ip} retryAfter=${limited.retryAfterSeconds}s`);
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `LOGIN_RATE_LIMITED:${Math.ceil(limited.retryAfterSeconds / 60)}`,
        });
      }

      const captcha = await getAuthCaptchaConfig();
      const useCaptcha = captcha.enabled;
      let captchaVerified = false;
      if (useCaptcha && authCaptcha.requiresLoginCaptcha(ip, input.username)) {
        if (!authCaptcha.hasAnyResponsePayload(input)) {
          console.warn(`[Auth] Login requires captcha username=${maskIdentifier(input.username)} ip=${ip}`);
          throw new TRPCError({ code: "BAD_REQUEST", message: "CAPTCHA_REQUIRED" });
        }
        const captchaValid = await authCaptcha.verifyResponse(captcha, input, ip, "login");
        if (!captchaValid) {
          recordPasswordFail(ip, input.username);
          console.warn(`[Auth] Login captcha failed username=${maskIdentifier(input.username)} ip=${ip}`);
          throw new TRPCError({ code: "BAD_REQUEST", message: "CAPTCHA_INVALID" });
        }
        captchaVerified = true;
      }

      const user = await db.authenticateUser(input.username, input.password);
      if (!user) {
        recordPasswordFail(ip, input.username);
        console.warn(`[Auth] Login failed username=${maskIdentifier(input.username)} ip=${ip}`);
        if (useCaptcha && !captchaVerified && authCaptcha.requiresLoginCaptcha(ip, input.username)) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: "CAPTCHA_REQUIRED_AFTER_FAIL" });
        }
        throw new TRPCError({ code: "UNAUTHORIZED", message: "用户名或密码错误" });
      }
      if ((user as any).accountEnabled === false) {
        console.warn(`[Auth] Login rejected disabled userId=${user.id} username=${maskIdentifier(user.username)} ip=${ip}`);
        throw new TRPCError({ code: "UNAUTHORIZED", message: ACCOUNT_DISABLED_ERR_MSG });
      }

      const canonicalLimit = authRateLimitState(ip, user.username);
      if (canonicalLimit.limited) {
        console.warn(`[Auth] Login rate limited userId=${user.id} ip=${ip} retryAfter=${canonicalLimit.retryAfterSeconds}s`);
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: `LOGIN_RATE_LIMITED:${Math.ceil(canonicalLimit.retryAfterSeconds / 60)}`,
        });
      }

      clearLoginFail(ip, input.username);
      if (input.username !== user.username) {
        clearLoginFail(ip, user.username);
      }
      console.info(`[Auth] Login success userId=${user.id} username=${maskIdentifier(user.username)} ip=${ip}`);
      return createLoginSession(ctx, user, input.mobile);
    }),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    const cookieOptions = getSessionCookieOptions(ctx.req);
    ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
    if (ctx.user && ctx.authSession?.sid) {
      await revokeAuthSession(ctx.user.id, ctx.authSession.sid, ctx.authSession.kind, "logout");
      const field = getSessionKindField(ctx.authSession.kind);
      const lease = parseSessionLease(String((ctx.user as any)[field] || ""));
      if (!lease || lease.sid === ctx.authSession.sid || !isSessionLeaseActive(lease)) {
        await db.clearUserSessionToken(ctx.user.id, ctx.authSession.kind);
      }
    }
    if (ctx.user) {
      console.info(`[Auth] Logout userId=${ctx.user.id} username=${maskIdentifier(ctx.user.username)} ip=${getRequestIp(ctx)}`);
    }
    return { success: true } as const;
  }),

  completeInitialPassword: authenticatedProcedure
    .input(z.object({
      username: z.string().trim().max(64).optional(),
      newPassword: z.string().min(8, "新密码至少 8 个字符").max(128, "新密码最多 128 个字符"),
    }))
    .mutation(async ({ input, ctx }) => {
      try {
        const updated = await db.completeInitialPasswordChange(ctx.user.id, input);
        console.info(`[Auth] Initial password updated userId=${updated.id} username=${maskIdentifier(updated.username)}`);
        return createLoginSession(ctx, updated);
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        const message = error instanceof Error ? error.message : "密码修改失败";
        throw new TRPCError({ code: "BAD_REQUEST", message });
      }
    }),

  changePassword: protectedProcedure
    .input(z.object({
      oldPassword: z.string().min(1, "请输入当前密码"),
      newPassword: z.string().min(8, "新密码至少 8 个字符").max(128, "新密码最多 128 个字符"),
    }))
    .mutation(async ({ input, ctx }) => {
      const success = await db.changeUserPassword(ctx.user.id, input.oldPassword, input.newPassword);
      if (!success) {
        console.warn(`[Auth] Change password failed userId=${ctx.user.id}`);
        throw new TRPCError({ code: "BAD_REQUEST", message: "当前密码错误" });
      }
      if (typeof ctx.res?.cookie === "function") {
        const refreshed = await db.getUserById(ctx.user.id);
        if (refreshed && (refreshed as any).accountEnabled !== false) {
          const kind = ctx.authSession?.kind || resolveRequestedSessionKind(ctx.req);
          await issueLoginSession(ctx, refreshed, kind);
        }
      }
      console.info(`[Auth] Password changed userId=${ctx.user.id}`);
      return { success: true };
    }),

  updateRuleTableLayout: protectedProcedure
    .input(z.object({ accountId: z.number().int().positive(), layout: ruleTableLayoutSchema }).strict())
    .mutation(async ({ input, ctx }) => {
      if (input.accountId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
      await db.updateUserProfile(ctx.user.id, { ruleTableLayout: JSON.stringify(normalizeRuleTableLayout(input.layout)) });
      return { success: true };
    }),

  updateHostTableLayout: protectedProcedure
    .input(z.object({ accountId: z.number().int().positive(), layout: hostTableLayoutSchema }).strict())
    .mutation(async ({ input, ctx }) => {
      if (input.accountId !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
      await db.updateUserProfile(ctx.user.id, { hostTableLayout: JSON.stringify(normalizeHostTableLayout(input.layout)) });
      return { success: true };
    }),

  updateProfile: protectedProcedure
    .input(z.object({
      name: z.string().trim().min(1).max(DISPLAY_NAME_MAX_LENGTH).optional(),
      email: z.string().email().max(320).optional(),
      displayRemark: z.string().trim().max(24).nullable().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      await db.updateUserProfile(ctx.user.id, {
        ...input,
        name: input.name === undefined ? undefined : input.name.trim(),
        displayRemark: input.displayRemark === undefined ? undefined : input.displayRemark?.trim() || null,
      });
      console.info(`[Auth] Profile updated userId=${ctx.user.id}`);
      return { success: true };
    }),
});
