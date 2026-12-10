import type { Request, Response } from "express";
import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import jwt from "jsonwebtoken";
import { COOKIE_NAME } from "../../shared/const";
import type { User } from "../../drizzle/schema";
import { ENV } from "../env";
import * as db from "../db";
import { clearRequestSessionCookie, getSessionCookieName, resolveRequestSessionCookie } from "./cookies";
import {
  encodeSessionLease, getSessionKindField, hasOtherUserSessionLease,
  normalizeSessionKind, parseSessionLease, shouldRefreshSessionLease, type SessionKind,
} from "../session";
import { DEV_ADMIN_USERNAME, isDevPanelMode } from "../devPanel";
import { getAuthSessionIdentity, revokeAuthSession, touchAuthSession } from "../repositories/sessionRepository";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { TRPCError } from "@trpc/server";
import { databaseHealth, describeDatabaseError, isDatabaseBusyError } from "../databaseHealthState";
import { DATABASE_UNAVAILABLE_MESSAGE, SERVICE_BUSY_MESSAGE } from "../../shared/databaseHealth";
import { isDatabaseGuardRequestError } from "../databaseNetworkGuard";
import { createRequestWorkPool } from "../requestWorkPool";

export interface AuthSession {
  kind: SessionKind;
  sid: string | null;
  token: string;
  legacy: boolean;
  source: "cookie" | "bearer";
  cookieName?: string | null;
}

export interface TrpcContext {
  req: Request;
  res: Response;
  user: User | null;
  authSession: AuthSession | null;
  authFailureReason: "session_replaced" | "account_disabled" | null;
}

type TokenSource = "cookie" | "bearer";
type FailureReason = TrpcContext["authFailureReason"];
type ResolveSessionResult =
  | { user: User; authSession: AuthSession; failureReason?: never }
  | { user: null; authSession: null; failureReason: FailureReason };

const authReads = createRequestWorkPool({ concurrency: 8, maxQueued: 256, queueTimeoutMs: 2000 });
const failResult = (failureReason: FailureReason = null): ResolveSessionResult => ({ user: null, authSession: null, failureReason });

function getRequestToken(req: Request): { token: string; source: TokenSource | null; cookieName: string | null; isLegacyCookie: boolean } {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.substring(7).trim() : "";
  if (bearerToken) return { token: bearerToken, source: "bearer", cookieName: null, isLegacyCookie: false };
  const matched = resolveRequestSessionCookie(req);
  return matched
    ? { token: matched.token, source: "cookie", cookieName: matched.cookieName, isLegacyCookie: matched.isLegacy }
    : { token: "", source: null, cookieName: null, isLegacyCookie: false };
}

function normalizeSessionPayload(payload: unknown) {
  if (!payload || typeof payload !== "object") return null;
  const data = payload as Record<string, any>;
  const userId = Number(data.userId);
  if (!Number.isFinite(userId) || userId <= 0) return null;
  return {
    userId,
    sid: String(data.sid || "").trim() || null,
    kind: normalizeSessionKind(data.kind, "browser"),
    scope: typeof data.scope === "string" && data.scope.trim() ? data.scope.trim() : null,
  };
}

async function claimSessionLease(user: User, sessionKind: SessionKind, sid: string) {
  if (hasOtherUserSessionLease(user as any, sid)) return false;
  const field = getSessionKindField(sessionKind);
  if (!shouldRefreshSessionLease(parseSessionLease(String((user as any)[field] || "")), sid)) return true;

  return withKeyedTaskLock(`auth-session-lease:${user.id}`, async () => {
    const latestUser = await db.getUserById(user.id);
    if (!latestUser || hasOtherUserSessionLease(latestUser as any, sid)) return false;
    if (shouldRefreshSessionLease(parseSessionLease(String((latestUser as any)[field] || "")), sid)) {
      await db.setUserSessionToken(user.id, sessionKind, encodeSessionLease(sid), { touchUserUpdatedAt: false });
    }
    return true;
  });
}

async function resolveSessionFromToken(
  req: Request, res: Response, token: string, source: TokenSource, cookieName: string | null, isLegacyCookie: boolean,
): Promise<ResolveSessionResult> {
  if (!ENV.cookieSecret) return failResult();
  let payload: unknown;
  try {
    payload = jwt.verify(token, ENV.cookieSecret);
  } catch (error) {
    if (source === "cookie") {
      if (!isLegacyCookie) clearRequestSessionCookie(res, req, cookieName || undefined);
      else if ((error as Error)?.message !== "invalid signature") clearRequestSessionCookie(res, req, COOKIE_NAME);
    }
    return failResult();
  }
  try {
    const normalized = normalizeSessionPayload(payload);
    if (!normalized) return failResult();
    const expectedScope = getSessionCookieName(req);
    if (source === "cookie" && normalized.scope && normalized.scope !== expectedScope) {
      if (!isLegacyCookie && cookieName === expectedScope) clearRequestSessionCookie(res, req, cookieName);
      return failResult();
    }
    if (!normalized.sid) {
      if (source === "cookie") clearRequestSessionCookie(res, req, cookieName || undefined);
      return failResult("session_replaced");
    }

    const identity = await authReads.run(() => getAuthSessionIdentity(normalized.userId, normalized.sid!, normalized.kind));
    const found = identity?.user;
    if (!found) return failResult();
    if ((found as any).accountEnabled === false) {
      clearRequestSessionCookie(res, req, cookieName || undefined);
      return failResult("account_disabled");
    }

    const sessionKind = normalized.kind;
    const activeSession = identity?.session;
    if (!activeSession) {
      if (source === "cookie") clearRequestSessionCookie(res, req, cookieName || undefined);
      return failResult("session_replaced");
    }
    if (!(await claimSessionLease(found, sessionKind, normalized.sid))) {
      await revokeAuthSession(found.id, normalized.sid, sessionKind, "lease_replaced").catch((error) => {
        console.warn(`[Auth] conflicting session cleanup failed userId=${found.id} kind=${sessionKind}: ${error instanceof Error ? error.message : String(error)}`);
      });
      if (source === "cookie") clearRequestSessionCookie(res, req, cookieName || undefined);
      return failResult("session_replaced");
    }
    await touchAuthSession(found.id, normalized.sid, sessionKind, activeSession).catch((error) => {
      console.warn(`[Auth] session touch failed userId=${found.id} kind=${sessionKind}: ${error instanceof Error ? error.message : String(error)}`);
    });

    return {
      user: found,
      authSession: { kind: sessionKind, sid: normalized.sid, token, legacy: false, source, cookieName: source === "cookie" ? (cookieName || expectedScope) : null },
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (isDatabaseBusyError(error) || isDatabaseGuardRequestError(error)) {
      throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: SERVICE_BUSY_MESSAGE, cause: error });
    }
    if (describeDatabaseError(error) || databaseHealth.snapshot().state === "unavailable") {
      databaseHealth.unavailable(error);
      throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: DATABASE_UNAVAILABLE_MESSAGE });
    }
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "登录验证暂时失败，请稍后重试", cause: error });
  }
}

export async function createContext({ req, res }: CreateExpressContextOptions): Promise<TrpcContext> {
  if (databaseHealth.snapshot().state === "unavailable") {
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: DATABASE_UNAVAILABLE_MESSAGE });
  }
  if (isDevPanelMode()) {
    const devUser = await db.getUserByUsername(DEV_ADMIN_USERNAME).catch(() => null);
    if (devUser) {
      return {
        req, res, user: devUser, authFailureReason: null,
        authSession: { kind: "browser", sid: "dev-panel", token: "dev-panel", legacy: false, source: "cookie", cookieName: getSessionCookieName(req) },
      };
    }
  }
  const session = getRequestToken(req);
  if (!session.token) return { req, res, user: null, authSession: null, authFailureReason: null };
  const resolved = await resolveSessionFromToken(req, res, session.token, session.source || "cookie", session.cookieName, session.isLegacyCookie);
  return resolved.user
    ? { req, res, user: resolved.user, authSession: resolved.authSession, authFailureReason: null }
    : { req, res, user: null, authSession: null, authFailureReason: resolved.failureReason ?? null };
}
