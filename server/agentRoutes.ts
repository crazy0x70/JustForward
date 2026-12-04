import { Router, Request, Response, NextFunction } from "express";
import * as db from "./db";
import { AGENT_VERSION } from "./_core/systemRouter";
import { isReleaseSemver } from "../shared/versions";
import { appendPanelLog } from "./_core/panelLogger";
import { generateInstallScript } from "./agentInstallScripts";
import {
  clearAgentUninstallTombstone,
  getAgentUninstallTombstoneTokens,
  hasAgentUninstallTombstones,
  registerAgentEventClient,
  resolveAgentUninstallTombstoneByFingerprint,
  resolveAgentUninstallTombstoneByToken,
  supersedeAgentEventClient,
  type AgentUninstallTombstoneInfo,
} from "./agentEvents";
import { agentInstallationGate, agentSupersededResponse, claimAgentInstallation, normalizeAgentInstallationId } from "./agentInstallation";
import { AGENT_TUNNEL_PATHS, agentEncryptionMiddleware, getAgentTunneledPath } from "./agentEncryptionMiddleware";
import { hasAgentVersionChanged, isAgentUpgradeTargetSatisfied, supportsAgentFeature } from "./agentRouteUtils";
import { resolvePanelUrl } from "./agentPanelUrl";
import {
  decryptPayload,
  decryptPayloadWithCandidates,
  encryptPayload,
  isEncryptedEnvelope,
  parseAgentAuthProof,
  rememberEncryptedEnvelope,
  verifyAgentAuthProofDetails,
  type EncryptedEnvelope,
} from "./agentCrypto";
import {
  AGENT_AUTH_RESULT_ACCEPTED,
  AGENT_AUTH_RESULT_HEADER,
  AGENT_AUTH_RESULT_REJECTED,
  getAgentAuthRequestPath,
  getResolvedAgentToken,
  hasClocklessAgentAuth,
  hasSignedAgentAuthAttempt,
  hasVerifiedAgentAuthProof,
  resolveAgentTokenFromAuthorization,
} from "./agentAuth";
import { normalizeAgentText } from "./agentInputValidation";
import { mergeAgentReportedAddress } from "./agentAddressState";
import { registerAgentStatusRoutes } from "./agentStatusRoutes";
import { registerAgentSelfTestRoutes } from "./agentSelfTestRoutes";
import { registerAgentReportRoutes } from "./agentReportRoutes";
import { invalidateAgentDesiredStateCache, registerAgentHeartbeatRoute } from "./agentHeartbeatRoute";
import { handleHostAddressChanged, refreshAgentsAffectedByHostAddress } from "./hostAddressRuntime";
import { clearTunnelRuntimeStatusForHost } from "./tunnelRuntimeStatus";
import { recordAuthenticatedAgentActivity } from "./agentActivity";
import { issueAgentAuthChallenges } from "./agentAuthChallenge";
import { panelCryptoNowMs } from "./panelClock";
import { runAgentRuntimeRecovery } from "./agentRuntimeRecovery";
import { observePresenceCapableHostActivity } from "./agentFastLiveness";
import { updateHostOccupiedPorts } from "./hostOccupiedPorts";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";

const agentRouter = Router();
const agentApiRouter = Router();
const VERBOSE_AGENT_EVENTS = /^(1|true|yes|on)$/i.test(String(process.env.JUSTFORWARD_VERBOSE_AGENT_EVENTS || ""));

const AGENT_FIREWALL_COUNTER_REFRESH_VERSION = "2.2.178";
const AGENT_PROTOCOL_GUARD_BACKEND_VERSION = "2.2.127";

agentRouter.use((req, res, next) => {
  res.setHeader("X-JustForward-Agent-Auth", "challenge-v2");
  next();
});

agentRouter.get("/api/agent/auth-challenge", (req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.json({ v: 2, challenges: issueAgentAuthChallenges(req.query.count) });
});

const AGENT_STREAM_AUTH_LOG_INTERVAL_MS = 5 * 60 * 1000;
const agentStreamAuthLogCache = new Map<string, number>();
const agentStreamAuthLogCacheCleanupTimer = setInterval(() => {
  const now = Date.now();
  pruneMapEntries(agentStreamAuthLogCache, (loggedAt) => now - loggedAt >= 60 * 60 * 1000);
}, 10 * 60 * 1000);
agentStreamAuthLogCacheCleanupTimer.unref?.();

function agentErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error || "Unknown error");
}

function isAgentStreamAuthFailure(error: unknown, message = agentErrorMessage(error)) {
  if (error instanceof SyntaxError) return true;
  return /invalid agent auth proof|mac verification failed|request timestamp out of window|encrypted request replay detected|no token candidates available|invalid iv length/i.test(message);
}

function shouldLogAgentStreamAuthFailure(message: string) {
  const now = Date.now();
  const key = message.toLowerCase();
  const last = agentStreamAuthLogCache.get(key) || 0;
  if (now - last < AGENT_STREAM_AUTH_LOG_INTERVAL_MS) return false;
  setBoundedMapValue(agentStreamAuthLogCache, key, now, 2048);
  return true;
}

function extractRawDownloadToken(req: Request): string {
  const auth = String(req.header("authorization") || "").trim();
  const bearerMatch = auth.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch?.[1]) return bearerMatch[1].trim();
  const queryToken = req.query.token;
  if (typeof queryToken === "string" && queryToken.trim()) return queryToken.trim();
  return "";
}

async function authenticateAgentDownloadRequest(req: Request) {
  const token = extractRawDownloadToken(req);
  if (!token || token.length > 256) return null;
  const host = await db.getHostByAgentToken(token);
  if (!host) return null;
  return { host, token };
}

async function resetAgentRuntimeStateAfterReconnect(hostId: number, reason: string, force = false) {
  await runAgentRuntimeRecovery(hostId, { preserveReportedRuntime: false, force }, async () => {
    await db.resetAgentRuntimeStateForHost(hostId);
    clearTunnelRuntimeStatusForHost(hostId);
    invalidateAgentDesiredStateCache(hostId);
    await refreshAgentsAffectedByHostAddress(hostId, reason);
    appendPanelLog("info", `[AgentRecovery] host=${hostId} reason=${reason} runtime state marked for reapply`);
  });
}

function prepareAgentDesiredStateResync(hostId: number) {
  invalidateAgentDesiredStateCache(hostId);
}

function setAgentEventStreamHeaders(res: Response, connection: "keep-alive" | "close") {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("Connection", connection);
  res.setHeader("X-JustForward-Panel-Time", String(panelCryptoNowMs()));
}

function writeAgentUninstallStreamResponse(res: Response, token: string, reason = "host-deleted") {
  if (res.destroyed || res.writableEnded) return;
  res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_ACCEPTED);
  res.status(200);
  setAgentEventStreamHeaders(res, "close");
  res.end(
    `event: message\ndata: ${JSON.stringify(
      encryptPayload({ type: "agent-uninstall", data: { requested: true, reason } }, token),
    )}\n\n`,
  );
}

function buildTombstonedAgentPostResponse(path: string, tombstone: AgentUninstallTombstoneInfo) {
  if (path === "/api/agent/register") {
    return {
      success: true,
      hostId: tombstone.hostId,
      message: "Host registered",
    };
  }
  if (path === "/api/agent/presence") {
    return {
      success: true,
      presence: false,
      presenceSupported: false,
      agentUninstall: {
        requested: true,
        reason: tombstone.reason,
      },
    };
  }
  return {
    success: true,
    actions: [],
    selfTests: [],
    nextInterval: 300,
    requestLocalState: false,
    compactReports: true,
    presenceSupported: false,
    agentUninstall: {
      requested: true,
      reason: tombstone.reason,
    },
  };
}

async function authenticateDeletedAgentTombstone(
  req: Request,
  options: {
    bodyText?: string;
    challengeBodyText?: string;
    envelope?: EncryptedEnvelope | null;
    nowMs?: number;
  } = {},
): Promise<{ tombstone: AgentUninstallTombstoneInfo; payload: any } | null> {
  const nowMs = options.nowMs ?? panelCryptoNowMs();
  if (!hasAgentUninstallTombstones(nowMs)) return null;

  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ")) {
    const credential = authHeader.substring(7).trim();
    if (!credential) return null;
    if (credential.startsWith("v1.") || credential.startsWith("v2.")) {
      const proof = parseAgentAuthProof(credential);
      if (!proof) return null;
      const tombstone = resolveAgentUninstallTombstoneByFingerprint(proof.fingerprint, nowMs);
      if (!tombstone) return null;
      if (Boolean(await db.getHostAgentIdentityByToken(tombstone.token))) {
        clearAgentUninstallTombstone(tombstone.token);
        return null;
      }
      const verified = verifyAgentAuthProofDetails({
        raw: credential,
        candidateTokens: [tombstone.token],
        method: req.method,
        path: getAgentAuthRequestPath(req),
        bodyText: proof.version === "v2" ? (options.challengeBodyText ?? options.bodyText ?? "") : (options.bodyText ?? ""),
        nowMs,
      });
      if (!verified) return null;
      const payload = options.envelope
        ? decryptPayload(options.envelope, tombstone.token, {
          validateTimestamp: verified.version !== "v2",
          nowMs,
        })
        : null;
      (req as any).agentAuthVersion = verified.version;
      return { tombstone, payload };
    }

    const tombstone = resolveAgentUninstallTombstoneByToken(credential, nowMs);
    if (!tombstone) return null;
    if (Boolean(await db.getHostAgentIdentityByToken(tombstone.token))) {
      clearAgentUninstallTombstone(tombstone.token);
      return null;
    }
    const payload = options.envelope
      ? decryptPayload(options.envelope, tombstone.token, { validateTimestamp: true, nowMs })
      : null;
    return { tombstone, payload };
  }

  if (!options.envelope) return null;
  const tombstoneTokens = getAgentUninstallTombstoneTokens(nowMs);
  if (tombstoneTokens.length === 0) return null;
  const resolved = decryptPayloadWithCandidates(options.envelope, tombstoneTokens, { nowMs });
  if (Boolean(await db.getHostAgentIdentityByToken(resolved.token))) {
    clearAgentUninstallTombstone(resolved.token);
    return null;
  }
  const tombstone = resolveAgentUninstallTombstoneByToken(resolved.token, nowMs);
  if (!tombstone) return null;
  rememberEncryptedEnvelope(options.envelope);
  return { tombstone, payload: resolved.payload };
}

async function agentEncryptionWithTombstoneFallback(req: Request, res: Response, next: NextFunction) {
  if (!(req as any).agentToken && isEncryptedEnvelope(req.body) && hasAgentUninstallTombstones()) {
    try {
      const protocolNowMs = panelCryptoNowMs();
      const rawBodyText = JSON.stringify(req.body);
      const matched = await authenticateDeletedAgentTombstone(req, {
        bodyText: rawBodyText,
        challengeBodyText: rawBodyText,
        envelope: req.body,
        nowMs: protocolNowMs,
      });
      if (matched) {
        const requestPath = getAgentAuthRequestPath(req);
        const isSyncRequest = requestPath === "/api/sync";
        const logicalPath = isSyncRequest ? String(matched.payload?.path || "").trim() : requestPath;
        if (isSyncRequest && !AGENT_TUNNEL_PATHS.has(logicalPath)) {
          res.status(400).json({ error: "Invalid encrypted request" });
          return;
        }
        res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_ACCEPTED);
        res.setHeader("X-JustForward-Panel-Time", String(panelCryptoNowMs()));
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.json(encryptPayload(buildTombstonedAgentPostResponse(logicalPath, matched.tombstone), matched.tombstone.token));
        return;
      }
    } catch {
      // Fall through to standard authentication/decryption rejection handling.
    }
  }
  return agentEncryptionMiddleware(req, res, next);
}

async function openAgentEventStream(input: {
  res: Response;
  token: string;
  agentVersion?: string | null;
  installationId?: unknown;
}) {
  const release = await agentInstallationGate.acquire(input.token);
  try {
    return await openOwnedAgentEventStream(input);
  } finally {
    release();
  }
}

async function openOwnedAgentEventStream(input: {
  res: Response;
  token: string;
  agentVersion?: string | null;
  installationId?: unknown;
}) {
  const { res, token } = input;
  const host = await db.getHostByAgentToken(token, normalizeAgentInstallationId(input.installationId) || undefined);
  if (!host) {
    const tombstone = resolveAgentUninstallTombstoneByToken(token);
    if (tombstone) {
      writeAgentUninstallStreamResponse(res, tombstone.token, tombstone.reason);
      return;
    }
    res.status(401).json({ error: "Invalid token" });
    return;
  }
  const agentVersion = normalizeAgentText(input.agentVersion, 64);
  if ((host as any).agentInstallationId && (host as any).agentInstallationId !== normalizeAgentInstallationId(input.installationId)) {
    res.status(200);
    setAgentEventStreamHeaders(res, "close");
    res.end(`event: message\ndata: ${JSON.stringify(encryptPayload({ type: "agent-superseded", data: agentSupersededResponse }, token))}\n\n`);
    return;
  }
  const agentVersionChanged = hasAgentVersionChanged((host as any).agentVersion, agentVersion);
  const wasOnline = !!host.isOnline && db.isFreshHostHeartbeat(host.lastHeartbeat);
  recordAuthenticatedAgentActivity(host.id);
  observePresenceCapableHostActivity(host.id);
  if (agentVersion) {
    const upgradedFirewallCounterAgent = supportsAgentFeature(agentVersion, AGENT_FIREWALL_COUNTER_REFRESH_VERSION)
      && !supportsAgentFeature((host as any).agentVersion, AGENT_FIREWALL_COUNTER_REFRESH_VERSION);
    const upgradedProtocolGuardBackendAgent = supportsAgentFeature(agentVersion, AGENT_PROTOCOL_GUARD_BACKEND_VERSION)
      && !supportsAgentFeature((host as any).agentVersion, AGENT_PROTOCOL_GUARD_BACKEND_VERSION);
    await db.updateHostHeartbeat(host.id, { agentVersion } as any);
    if (agentVersionChanged) {
      prepareAgentDesiredStateResync(host.id);
      appendPanelLog(
        "info",
        `[AgentUpgrade] host=${host.id} version=${String((host as any).agentVersion || "-")} -> ${agentVersion}; desired state marked for resync`,
      );
    }
    if (upgradedFirewallCounterAgent) {
      await resetAgentRuntimeStateAfterReconnect(host.id, "agent-firewall-counter-upgrade");
    }
    if (upgradedProtocolGuardBackendAgent) {
      await resetAgentRuntimeStateAfterReconnect(host.id, "agent-protocol-guard-backend-upgrade");
    }
    const defaultTargetVersion = isReleaseSemver(AGENT_VERSION) ? AGENT_VERSION : "";
    const requestedTargetVersion = (host as any).agentUpgradeTargetVersion || defaultTargetVersion;
    const agentUpgradeCompleted = (host as any).agentUpgradeRequested
      && !!requestedTargetVersion
      && isAgentUpgradeTargetSatisfied(agentVersion, requestedTargetVersion, defaultTargetVersion || undefined);
    if (agentUpgradeCompleted) {
      await db.clearHostAgentUpgradeRequest(host.id);
    }
    if (!wasOnline) {
      await resetAgentRuntimeStateAfterReconnect(host.id, "agent-reconnected");
    }
  }

  if (res.destroyed || res.writableEnded) return;
  res.status(200);
  setAgentEventStreamHeaders(res, "keep-alive");
  res.flushHeaders?.();

  res.socket?.setKeepAlive?.(true, 30_000);
  res.socket?.setNoDelay?.(true);

  const eventStream = registerAgentEventClient(host.id, token, res, { heartbeatIntervalMs: 25_000 });
  if (VERBOSE_AGENT_EVENTS) {
    console.info(`[AgentEvent] host=${host.id} connected${agentVersion ? ` version=${agentVersion}` : ""}`);
    eventStream.onClose(() => console.info(`[AgentEvent] host=${host.id} disconnected`));
  }
  eventStream.writeEvent("ready", { success: true });
}

// 为所有 /api/agent/* POST 接口启用加密中间件（GET install.sh 使用 Token 鉴权）
agentRouter.use("/api/agent", (req, res, next) => {
  if (req.method !== "POST") return next();
  return agentEncryptionWithTombstoneFallback(req, res, next);
});

agentRouter.post("/api/sync", agentEncryptionWithTombstoneFallback, (req: Request, res: Response, next) => {
  const tunneledPath = getAgentTunneledPath(req);
  if (!tunneledPath) {
    res.status(400).json({ error: "Invalid encrypted request" });
    return;
  }
  req.url = tunneledPath;
  (agentApiRouter as any).handle(req, res, next);
});

agentApiRouter.use(async (req, res, next) => {
  const token = getResolvedAgentToken(req);
  if (!token) { next(); return; }
  const registering = req.path === "/api/agent/register";
  const release = await agentInstallationGate.acquire(token, registering);
  if (res.destroyed || res.writableEnded) { release(); return; }
  res.once("finish", release);
  res.once("close", release);
  try {
    if (!registering) {
      const host = await db.getAgentAuthHostIdentity(token, { installationId: normalizeAgentInstallationId((req as any).agentInstallationId) || undefined });
      if (host?.agentInstallationId && host.agentInstallationId !== normalizeAgentInstallationId((req as any).agentInstallationId)) {
        res.json(agentSupersededResponse);
        return;
      }
    }
    next();
  } catch (error) { release(); next(error); }
});

agentRouter.get("/api/stream", async (req: Request, res: Response) => {
  try {
    const protocolNowMs = panelCryptoNowMs();
    const rawEnvelope = String(req.query.e || "");
    const envelope = rawEnvelope ? JSON.parse(rawEnvelope) : null;
    if (!isEncryptedEnvelope(envelope)) {
      res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_REJECTED);
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    let proofToken: string | null = null;
    let proofError: unknown = null;
    try {
      proofToken = await resolveAgentTokenFromAuthorization(req, "", protocolNowMs, rawEnvelope);
    } catch (err) {
      proofError = err;
    }
    let token: string;
    let payload: any;
    if (proofToken) {
      token = proofToken;
      if (hasVerifiedAgentAuthProof(req)) {
        res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_ACCEPTED);
      }
      payload = decryptPayload(envelope, token, {
        validateTimestamp: !hasClocklessAgentAuth(req),
        nowMs: protocolNowMs,
      });
    } else if (proofError || hasSignedAgentAuthAttempt(req)) {
      const tombstoned = await authenticateDeletedAgentTombstone(req, {
        bodyText: "",
        challengeBodyText: rawEnvelope,
        envelope,
        nowMs: protocolNowMs,
      });
      if (tombstoned) {
        writeAgentUninstallStreamResponse(res, tombstoned.tombstone.token, tombstoned.tombstone.reason);
        return;
      }
      throw proofError || new Error("Invalid Agent auth proof");
    } else {
      let resolved: { token: string; payload: any } | null = null;
      let candidateError: unknown = null;
      try {
        resolved = decryptPayloadWithCandidates(envelope, await db.getAgentAuthTokenCandidates(), { nowMs: protocolNowMs });
      } catch {
        try {
          resolved = decryptPayloadWithCandidates(envelope, await db.getAgentAuthTokenCandidates({ force: true }), { nowMs: protocolNowMs });
        } catch (err) {
          candidateError = err;
        }
      }
      if (!resolved) {
        const tombstoned = await authenticateDeletedAgentTombstone(req, {
          bodyText: "",
          challengeBodyText: rawEnvelope,
          envelope,
          nowMs: protocolNowMs,
        });
        if (tombstoned) {
          writeAgentUninstallStreamResponse(res, tombstoned.tombstone.token, tombstoned.tombstone.reason);
          return;
        }
        throw candidateError || new Error("No token candidates available");
      }
      token = resolved.token;
      payload = resolved.payload;
      rememberEncryptedEnvelope(envelope);
    }
    res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_ACCEPTED);
    await openAgentEventStream({
      res,
      token,
      agentVersion: payload?.agentVersion,
      installationId: payload?.installationId,
    });
  } catch (error) {
    const message = agentErrorMessage(error);
    if (isAgentStreamAuthFailure(error, message)) {
      const proofVerified = hasVerifiedAgentAuthProof(req);
      if (shouldLogAgentStreamAuthFailure(message)) {
        appendPanelLog(
          "warn",
          proofVerified
            ? "[Agent Stream] rejected stream envelope after verified Agent proof: " + message
            : "[Agent Stream] rejected encrypted stream request: " + message,
        );
      }
      res.setHeader(
        AGENT_AUTH_RESULT_HEADER,
        proofVerified ? AGENT_AUTH_RESULT_ACCEPTED : AGENT_AUTH_RESULT_REJECTED,
      );
      res.status(401).json({ error: "Unauthorized", message });
      return;
    }
    console.error("[Agent Stream] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

agentRouter.get("/api/agent/events", async (req: Request, res: Response) => {
  try {
    const protocolNowMs = panelCryptoNowMs();
    let token: string | null = null;
    try {
      token = await resolveAgentTokenFromAuthorization(req, "", protocolNowMs);
    } catch {
      token = null;
    }
    if (!token) {
      const tombstoned = await authenticateDeletedAgentTombstone(req, {
        bodyText: "",
        challengeBodyText: "",
        nowMs: protocolNowMs,
      });
      if (tombstoned) {
        writeAgentUninstallStreamResponse(res, tombstoned.tombstone.token, tombstoned.tombstone.reason);
        return;
      }
      res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_REJECTED);
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    res.setHeader(AGENT_AUTH_RESULT_HEADER, AGENT_AUTH_RESULT_ACCEPTED);
    await openAgentEventStream({ res, token, agentVersion: req.header("X-Agent-Version"), installationId: req.header("X-Agent-Installation") });
  } catch (error) {
    console.error("[Agent Events] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Agent 注册接口：直接通过 hosts.agentToken 校验并更新节点元数据
agentApiRouter.post("/api/agent/register", async (req: Request, res: Response) => {
  try {
    const { token, osInfo, cpuInfo, memoryTotal, agentVersion } = req.body;
    if (!token) {
      res.status(400).json({ error: "Token is required" });
      return;
    }

    if (token !== getResolvedAgentToken(req)) {
      res.status(403).json({ error: "Registration token does not match authenticated token" });
      return;
    }
    const rawInstallationId = (req as any).agentInstallationId ?? req.body.installationId;
    const installationId = normalizeAgentInstallationId(rawInstallationId);
    if (rawInstallationId && !installationId) {
      res.status(400).json({ error: "Invalid Agent installation identity" });
      return;
    }

    const existingHost = await db.getHostByAgentToken(token);
    if (!existingHost) {
      const tombstone = resolveAgentUninstallTombstoneByToken(token);
      if (tombstone) {
        res.json({ success: true, hostId: tombstone.hostId, message: "Host registered" });
        return;
      }
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    clearAgentUninstallTombstone(token);

    const claim = await claimAgentInstallation(existingHost.id, installationId);
    if (!claim.accepted) {
      res.json(agentSupersededResponse);
      return;
    }
    if (claim.changed) supersedeAgentEventClient(existingHost.id);
    if (req.body?.occupiedPorts !== undefined) {
      updateHostOccupiedPorts(existingHost.id, req.body.occupiedPorts);
    }

    const nextOsInfo = normalizeAgentText(osInfo, 256);
    const nextCpuInfo = normalizeAgentText(cpuInfo, 256);
    const nextAgentVersion = normalizeAgentText(agentVersion, 64);
    const reportedAddress = mergeAgentReportedAddress(req.body, existingHost);
    const entryChanged = [
      ["ip", reportedAddress.ip],
      ["ipv4", reportedAddress.ipv4],
      ["ipv6", reportedAddress.ipv6],
    ].some(([key, value]) => String(value || "") !== String((existingHost as any)[key as string] || ""));

    await db.updateHost(existingHost.id, {
      ...reportedAddress,
      ...(entryChanged ? {
        geoCountryCode: null,
        geoCountryName: null,
        geoRegion: null,
        geoEmoji: null,
        geoLatitudeMicro: null,
        geoLongitudeMicro: null,
        geoUpdatedAt: null,
      } : {}),
      osInfo: nextOsInfo || existingHost.osInfo,
      cpuInfo: nextCpuInfo || existingHost.cpuInfo,
      memoryTotal: memoryTotal || existingHost.memoryTotal,
      agentVersion: nextAgentVersion || (existingHost as any).agentVersion,
      isOnline: true,
      lastHeartbeat: new Date(),
    });

    if (entryChanged) {
      await handleHostAddressChanged(
        existingHost.id,
        { ...existingHost, ...reportedAddress },
        existingHost,
        "agent-address-changed",
      );
    }

    await resetAgentRuntimeStateAfterReconnect(
      existingHost.id,
      claim.changed ? "agent-installation-replaced" : "agent-registered",
      true,
    );
    prepareAgentDesiredStateResync(existingHost.id);
    res.json({ success: true, hostId: existingHost.id, message: "Host registered" });
  } catch (error) {
    console.error("[Agent Register] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Agent 心跳、状态、自检、上报接口
registerAgentHeartbeatRoute(agentApiRouter);
registerAgentStatusRoutes(agentApiRouter);
registerAgentSelfTestRoutes(agentApiRouter);
registerAgentReportRoutes(agentApiRouter);

agentRouter.use(agentApiRouter);

// 受保护的 Agent 安装脚本接口：默认禁用从面板安装 Agent（需显式设置 JUSTFORWARD_ALLOW_PANEL_AGENT_INSTALL=true）
agentRouter.get("/api/agent/install.sh", async (req: Request, res: Response) => {
  try {
    if (String(process.env.JUSTFORWARD_ALLOW_PANEL_AGENT_INSTALL || "").trim().toLowerCase() !== "true") {
      res.status(403).setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.send("Agent installation from panel is disabled by default.\n");
      return;
    }
    const auth = await authenticateAgentDownloadRequest(req);
    if (!auth) {
      res.status(401).setHeader("Content-Type", "text/plain; charset=utf-8");
      res.send("Unauthorized\n");
      return;
    }
    const panelUrl = await resolvePanelUrl(req);
    const settings = await db.getAllSettings();
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(generateInstallScript(panelUrl, {
      githubAcceleratorEnabled: settings.githubAcceleratorEnabled === "true",
      githubAcceleratorUrl: settings.githubAcceleratorUrl || "",
      defaultToken: auth.token,
    }));
  } catch (error) {
    console.warn(`[Agent] install script unavailable: ${error instanceof Error ? error.message : String(error)}`);
    if (res.headersSent) { res.end(); return; }
    res.status(503);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Retry-After", "10");
    res.send("echo 'JustForward panel is temporarily unavailable. Please retry in a moment.' >&2\nexit 1\n");
  }
});

export { agentRouter };
