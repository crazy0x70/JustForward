import { eq } from "drizzle-orm";
import { users } from "../drizzle/schema";
import { MIGRATION_TABLES } from "./dbSchema";
import { executeRaw, getDb, insertAndGetId, nowDate, quoteDbIdentifier, withDatabaseTransaction } from "./dbRuntime";
import { getSetting, setSetting, setSettings } from "./repositories/settingsRepository";
import { getUserByUsername } from "./repositories/userRepository";
import { hashPassword } from "./password";
import { builtinAvatarForSeed } from "../shared/avatar";
import { AGENT_VERSION } from "../shared/versions";

export const DEV_PANEL_FLAG = "JUSTFORWARD_DEV_PANEL";
export const DEV_ADMIN_USERNAME = "dev.admin@justforward.local";
export const DEV_ADMIN_PASSWORD = "justforward-dev";

const DEV_SEED_VERSION_KEY = "devPanelSeedVersion";
const DEV_SEED_VERSION = "justforward-v1";

export function isDevPanelMode() {
  if (process.env.NODE_ENV === "production") return false;
  return process.env[DEV_PANEL_FLAG] === "1" || process.env[DEV_PANEL_FLAG] === "true";
}

function daysFromNow(days: number) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

async function clearDevData() {
  const preserved = new Set(["users", "system_settings"]);
  for (const table of [...MIGRATION_TABLES].reverse()) {
    if (preserved.has(table)) continue;
    await executeRaw(`DELETE FROM ${quoteDbIdentifier(table)}`);
  }
  await executeRaw(
    `DELETE FROM ${quoteDbIdentifier("users")} WHERE ${quoteDbIdentifier("username")} <> ?`,
    [DEV_ADMIN_USERNAME],
  );
}

async function ensureDevAdmin() {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const existing = await getUserByUsername(DEV_ADMIN_USERNAME);
  const patch = {
    username: DEV_ADMIN_USERNAME,
    password: hashPassword(DEV_ADMIN_PASSWORD),
    name: "Local Dev Admin",
    email: DEV_ADMIN_USERNAME,
    role: "admin",
    accountEnabled: true,
    canAddRules: true,
    manualCanAddRules: true,
    maxRules: 0,
    maxPorts: 0,
    maxConnections: 0,
    maxIPs: 0,
    manualMaxRules: 0,
    manualMaxPorts: 0,
    manualMaxConnections: 0,
    manualMaxIPs: 0,
    trafficLimit: 0,
    manualTrafficLimit: 0,
    updatedAt: nowDate(),
  };
  if (existing) {
    await db.update(users).set(patch).where(eq(users.id, existing.id));
    return existing.id;
  }
  return insertAndGetId("users", {
    ...patch,
    avatar: builtinAvatarForSeed("justforward-dev-admin"),
    createdAt: nowDate(),
    lastSignedIn: nowDate(),
  });
}

export async function seedDevPanelData() {
  if (!isDevPanelMode()) return;
  const currentVersion = await getSetting(DEV_SEED_VERSION_KEY);
  if (currentVersion === DEV_SEED_VERSION) return;

  await withDatabaseTransaction(async () => {
    await clearDevData();
    const adminId = await ensureDevAdmin();

    const userId = await insertAndGetId("users", {
      username: "edge.user@justforward.local",
      password: hashPassword("justforward-edge"),
      name: "Edge User",
      email: "edge.user@justforward.local",
      role: "user",
      accountEnabled: true,
      canAddRules: true,
      manualCanAddRules: true,
      maxRules: 12,
      maxPorts: 24,
      maxConnections: 4000,
      maxIPs: 24,
      manualMaxRules: 12,
      manualMaxPorts: 24,
      manualMaxConnections: 4000,
      manualMaxIPs: 24,
      trafficLimit: Math.round(420 * 1024 ** 3),
      trafficUsed: Math.round(64 * 1024 ** 3),
      manualTrafficLimit: Math.round(420 * 1024 ** 3),
      expiresAt: daysFromNow(30),
      manualExpiresAt: daysFromNow(30),
      trafficAutoReset: true,
      trafficResetDay: 1,
      avatar: builtinAvatarForSeed("dev-user-edge"),
      createdAt: nowDate(),
      updatedAt: nowDate(),
      lastSignedIn: nowDate(),
    });

    const now = nowDate();
    const entryHostId = await insertAndGetId("hosts", {
      name: "HK Entry 01",
      hostType: "master",
      ip: "192.0.2.21",
      ipv4: "192.0.2.21",
      entryIp: "hk-entry.dev.justforward.local",
      agentToken: "dev-token-hk-entry-01",
      osInfo: "Ubuntu 24.04 LTS",
      cpuInfo: "Intel Xeon Gold",
      memoryTotal: 8 * 1024 ** 3,
      agentVersion: AGENT_VERSION,
      isOnline: true,
      lastHeartbeat: now,
      portRangeStart: 10000,
      portRangeEnd: 29999,
      networkInterface: "eth0",
      sortOrder: 1,
      userId: adminId,
      createdAt: now,
      updatedAt: now,
    });

    const exitHostId = await insertAndGetId("hosts", {
      name: "JP Exit 02",
      hostType: "slave",
      ip: "198.51.100.22",
      ipv4: "198.51.100.22",
      entryIp: "jp-exit.dev.justforward.local",
      agentToken: "dev-token-jp-exit-02",
      osInfo: "Debian 12",
      cpuInfo: "AMD EPYC",
      memoryTotal: 16 * 1024 ** 3,
      agentVersion: AGENT_VERSION,
      isOnline: true,
      lastHeartbeat: now,
      portRangeStart: 10000,
      portRangeEnd: 29999,
      networkInterface: "eth0",
      sortOrder: 2,
      userId: adminId,
      createdAt: now,
      updatedAt: now,
    });

    const tunnelId = await insertAndGetId("tunnels", {
      userId: adminId,
      name: "HK -> JP TLS Tunnel",
      entryHostId,
      exitHostId,
      mode: "tls",
      secret: "dev-secret",
      listenPort: 24001,
      rateLimitMbps: 300,
      portRangeStart: 24000,
      portRangeEnd: 24999,
      networkType: "public",
      connectHost: "jp-exit.dev.justforward.local",
      isEnabled: true,
      isRunning: true,
      lastLatencyMs: 42,
      lastTestStatus: "success",
      lastTestMessage: "Healthy",
      lastTestAt: now,
      sortOrder: 0,
      createdAt: now,
      updatedAt: now,
    });

    await insertAndGetId("user_host_permissions", { userId, hostId: entryHostId, createdAt: now });
    await insertAndGetId("user_tunnel_permissions", { userId, tunnelId, createdAt: now });

    await setSettings({
      siteTitle: "JustForward",
      authCaptchaEnabled: "true",
      authCaptchaProvider: "random",
      allowPrivateRuleTargets: "false",
      sequentialPortAllocation: "true",
    });
    await setSetting(DEV_SEED_VERSION_KEY, DEV_SEED_VERSION);
  });
}
