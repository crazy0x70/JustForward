import { and, desc, eq } from "drizzle-orm";
import { hosts, users } from "../../drizzle/schema";
import { getDb } from "../dbRuntime";

// ==================== Agent Token Auth Cache (hosts.agentToken only) ====================

export const AGENT_AUTH_TOKEN_CACHE_TTL_MS = 60_000;
type AgentAuthHostIdentity = { id: number; name: string; agentInstallationId: string };
type AgentAuthTokenSnapshot = {
  tokens: string[];
  tokenSet: Set<string>;
  hostIdentityByToken: Map<string, AgentAuthHostIdentity>;
};

let agentAuthTokenCache: (AgentAuthTokenSnapshot & { expiresAt: number; loadedAt: number }) | null = null;
let agentAuthTokenLoad: Promise<AgentAuthTokenSnapshot> | null = null;
let agentAuthTokenGeneration = 0;

export function invalidateAgentAuthTokenCandidates() {
  agentAuthTokenGeneration += 1;
  agentAuthTokenCache = null;
  agentAuthTokenLoad = null;
}

async function loadAgentAuthTokenCandidates(): Promise<AgentAuthTokenSnapshot> {
  const db = await getDb();
  if (!db) {
    return {
      tokens: [],
      tokenSet: new Set<string>(),
      hostIdentityByToken: new Map<string, AgentAuthHostIdentity>(),
    };
  }
  const trustedIssuer = and(eq(users.role, "admin"), eq(users.accountEnabled, true));
  const hostRows = await db
    .select({
      id: hosts.id,
      name: hosts.name,
      token: hosts.agentToken,
      agentInstallationId: hosts.agentInstallationId,
    })
    .from(hosts)
    .innerJoin(users, eq(hosts.userId, users.id))
    .where(trustedIssuer);

  const tokens: string[] = Array.from(new Set<string>(
    hostRows.map((row: any) => String(row.token || "").trim()).filter(Boolean),
  ));
  const hostIdentityByToken = new Map<string, AgentAuthHostIdentity>();
  for (const row of hostRows as any[]) {
    const token = String(row?.token || "").trim();
    const id = Number(row?.id || 0);
    if (!token || !Number.isInteger(id) || id <= 0) continue;
    hostIdentityByToken.set(token, {
      id,
      name: String(row?.name || ""),
      agentInstallationId: String(row?.agentInstallationId || ""),
    });
  }
  return { tokens, tokenSet: new Set<string>(tokens), hostIdentityByToken };
}

async function getAgentAuthTokenSnapshot(options: { force?: boolean } = {}) {
  const now = Date.now();
  if (agentAuthTokenCache && agentAuthTokenCache.expiresAt > now && (!options.force || now - agentAuthTokenCache.loadedAt < 1000)) {
    return agentAuthTokenCache;
  }
  if (agentAuthTokenLoad) return agentAuthTokenLoad;
  const loadGeneration = agentAuthTokenGeneration;
  const load = loadAgentAuthTokenCandidates().then((snapshot) => {
    if (loadGeneration === agentAuthTokenGeneration) {
      agentAuthTokenCache = { loadedAt: Date.now(), expiresAt: Date.now() + AGENT_AUTH_TOKEN_CACHE_TTL_MS, ...snapshot };
    }
    return snapshot;
  });
  agentAuthTokenLoad = load;
  try {
    return await load;
  } finally {
    if (agentAuthTokenLoad === load) agentAuthTokenLoad = null;
  }
}

export async function getAgentAuthTokenCandidates(options: { force?: boolean } = {}) {
  return (await getAgentAuthTokenSnapshot(options)).tokens;
}

export async function isKnownAgentAuthToken(token: string, options: { force?: boolean } = {}) {
  return (await getAgentAuthTokenSnapshot(options)).tokenSet.has(token);
}

export async function getAgentAuthHostIdentity(
  tokenValue: unknown,
  options: { force?: boolean; installationId?: string } = {},
) {
  const token = String(tokenValue || "").trim();
  if (!token) return undefined;
  if (options.installationId) {
    const db = await getDb();
    if (!db) return undefined;
    const trustedIssuer = and(eq(users.role, "admin"), eq(users.accountEnabled, true));
    const exact = await db
      .select({
        id: hosts.id,
        name: hosts.name,
        agentInstallationId: hosts.agentInstallationId,
      })
      .from(hosts)
      .innerJoin(users, eq(hosts.userId, users.id))
      .where(and(eq(hosts.agentToken, token), eq(hosts.agentInstallationId, options.installationId), trustedIssuer))
      .orderBy(desc(hosts.id))
      .limit(1);
    let host = exact[0];
    if (!host) {
      const fallback = await db
        .select({
          id: hosts.id,
          name: hosts.name,
          agentInstallationId: hosts.agentInstallationId,
        })
        .from(hosts)
        .innerJoin(users, eq(hosts.userId, users.id))
        .where(and(eq(hosts.agentToken, token), trustedIssuer))
        .orderBy(desc(hosts.id))
        .limit(1);
      host = fallback[0];
    }
    return host?.id
      ? { id: Number(host.id), name: String(host.name || ""), agentInstallationId: String(host.agentInstallationId || "") }
      : undefined;
  }
  return (await getAgentAuthTokenSnapshot(options)).hostIdentityByToken.get(token);
}
