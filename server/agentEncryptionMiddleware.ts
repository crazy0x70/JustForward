import { Request, Response, NextFunction } from "express";
import * as db from "./db";
import { decryptPayload, decryptPayloadWithCandidates, encryptPayload, isEncryptedEnvelope, rememberEncryptedEnvelope } from "./agentCrypto";
import {
  AGENT_AUTH_RESULT_ACCEPTED, AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_REJECTED,
  getCandidateAgentTokens, hasClocklessAgentAuth, hasSignedAgentAuthAttempt, hasVerifiedAgentAuthProof, resolveAgentTokenFromAuthorization,
} from "./agentAuth";
import { panelCryptoNowMs } from "./panelClock";
import { appendPanelLog } from "./_core/panelLogger";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";
import { databaseHealth } from "./databaseHealthState";

export const AGENT_TUNNEL_PATHS = new Set([
  "/api/agent/register", "/api/agent/heartbeat", "/api/agent/presence",
  "/api/agent/selftest-pull", "/api/agent/selftest-result",
  "/api/agent/looking-glass-result", "/api/agent/looking-glass-progress",
  "/api/agent/iperf3-result", "/api/agent/link-speed-claim", "/api/agent/link-speed-result",
  "/api/agent/traffic", "/api/agent/tcping",
  "/api/agent/protocol-block", "/api/agent/rule-status", "/api/agent/rule-status-batch",
]);

const AGENT_AUTH_FAILURE_LOG_INTERVAL_MS = 5 * 60 * 1000;
const AGENT_AUTH_FAILURE_CACHE_RETENTION_MS = 60 * 60 * 1000;
const AGENT_AUTH_FAILURE_CACHE_MAX = 2048;
const agentAuthFailureLogAt = new Map<string, number>();

setInterval(() => {
  const now = Date.now();
  pruneMapEntries(agentAuthFailureLogAt, (loggedAt) => now - loggedAt >= AGENT_AUTH_FAILURE_CACHE_RETENTION_MS);
}, 10 * 60 * 1000).unref?.();

const FAILURE_CATEGORIES: ReadonlyArray<readonly [string[], string]> = [
  [["timestamp out of window"], "timestamp-out-of-window"],
  [["mac verification failed"], "mac-verification-failed"],
  [["replay detected"], "replay-detected"],
  [["invalid agent auth proof"], "invalid-auth-proof"],
  [["invalid iv"], "invalid-envelope"],
  [["no token candidates"], "no-token-candidates"],
  [["unexpected token", "json"], "invalid-payload"],
];

function agentAuthFailureCategory(error: unknown) {
  const msg = String(error instanceof Error ? error.message : error || "").toLowerCase();
  return FAILURE_CATEGORIES.find(([markers]) => markers.some((m) => msg.includes(m)))?.[1] ?? "unauthorized";
}

function logAgentAuthRejection(req: Request, stage: string, error?: unknown) {
  const category = agentAuthFailureCategory(error);
  const method = String(req.method || "?").toUpperCase();
  const path = String(req.path || "/").replace(/[\r\n\t]+/g, " ").slice(0, 96);
  const key = `${method}:${path}:${stage}:${category}`;
  const now = Date.now();
  if (now - (agentAuthFailureLogAt.get(key) || 0) < AGENT_AUTH_FAILURE_LOG_INTERVAL_MS) return;
  setBoundedMapValue(agentAuthFailureLogAt, key, now, AGENT_AUTH_FAILURE_CACHE_MAX);
  appendPanelLog("warn", `[AgentAuth] rejected method=${method} path=${path} stage=${stage} reason=${category} signed=${hasSignedAgentAuthAttempt(req)} verified=${hasVerifiedAgentAuthProof(req)}`);
}

export const getAgentTunneledPath = (req: Request) => ((req as any).agentTunneledPath ? String((req as any).agentTunneledPath) : "");

export async function agentEncryptionMiddleware(req: Request, res: Response, next: NextFunction) {
  if ((req as any).agentToken) return next();
  if (!isEncryptedEnvelope(req.body)) {
    logAgentAuthRejection(req, "envelope", "Encrypted communication required");
    res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_REJECTED);
    res.status(401).json({ error: "Encrypted communication required", hint: "Please upgrade your Agent." });
    return;
  }

  const rawBodyInput: string | Buffer = Buffer.isBuffer((req as any).rawBodyBuffer) ? (req as any).rawBodyBuffer : JSON.stringify(req.body);
  const isSyncRequest = req.path === "/api/sync";
  const protocolNowMs = panelCryptoNowMs();
  let token: string | null = null;
  let payload: any = null;
  let authStage = "resolve-token";

  try {
    token = await resolveAgentTokenFromAuthorization(req, rawBodyInput, protocolNowMs);
    if (token) {
      if (hasVerifiedAgentAuthProof(req)) res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_ACCEPTED);
      authStage = "decrypt-authorized";
      payload = decryptPayload(req.body, token, { validateTimestamp: !hasClocklessAgentAuth(req), nowMs: protocolNowMs, skipEnvelopeValidation: true });
    } else if (hasSignedAgentAuthAttempt(req)) {
      authStage = "verify-proof";
      throw new Error("Invalid Agent auth proof");
    } else {
      let resolved;
      try {
        authStage = "decrypt-candidates";
        resolved = decryptPayloadWithCandidates(req.body, await getCandidateAgentTokens(), { nowMs: protocolNowMs, skipEnvelopeValidation: true });
      } catch {
        authStage = "refresh-token-candidates";
        resolved = decryptPayloadWithCandidates(req.body, await db.getAgentAuthTokenCandidates({ force: true }), { nowMs: protocolNowMs, skipEnvelopeValidation: true });
      }
      ({ token, payload } = resolved);
      rememberEncryptedEnvelope(req.body);
    }
  } catch (err: any) {
    if (databaseHealth.unavailable(err)) { next(err); return; }
    const message = String(err?.message || "Unauthorized");
    logAgentAuthRejection(req, authStage, message);
    res.setHeader(AGENT_AUTH_RESULT_HEADER, hasVerifiedAgentAuthProof(req) ? AGENT_AUTH_RESULT_ACCEPTED : AGENT_AUTH_RESULT_REJECTED);
    res.status(401).json({
      error: "Unauthorized",
      message,
      ...(message.toLowerCase().includes("mac verification failed") ? { hint: "Agent Token 与当前面板不匹配，或面板地址/反代指向了另一个 JustForward 实例。" } : {}),
    });
    return;
  }

  if (!token) {
    logAgentAuthRejection(req, "resolve-token", "No token candidates available");
    res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_REJECTED);
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_ACCEPTED);
    req.body = payload;
    (req as any).agentToken = token;
    (req as any).agentInstallationId = payload?.installationId;
    const rawTunnelPath = String(req.body?.path || "").trim();
    const tunneledPath = isSyncRequest && AGENT_TUNNEL_PATHS.has(rawTunnelPath) ? rawTunnelPath : "";
    if (isSyncRequest && !tunneledPath) { res.status(400).json({ error: "Invalid encrypted request" }); return; }
    if (tunneledPath) { (req as any).agentTunneledPath = tunneledPath; req.body = req.body?.payload ?? {}; }
  } catch (err: any) {
    logAgentAuthRejection(req, "payload", err);
    res.status(400).json({ error: "Decryption failed", message: err?.message });
    return;
  }

  const tokenForResp = token;
  res.setHeader("X-JustForward-Panel-Time", String(panelCryptoNowMs()));
  const originalJson = res.json.bind(res);
  res.json = (body?: any) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    return originalJson(encryptPayload(body, tokenForResp));
  };
  next();
}
