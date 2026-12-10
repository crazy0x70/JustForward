export const LEGACY_COMPAT_MIGRATION_ID = "legacy-compat-v1";
export type LegacyMigrationDatabaseKind = "sqlite" | "mysql" | "postgresql";
export interface LegacyMigrationDatabase {
  kind: LegacyMigrationDatabaseKind;
  query<T extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  execute(sql: string, params?: unknown[]): Promise<number>;
  transaction<T>(work: () => Promise<T>): Promise<T>;
}

export const LEGACY_SESSION_FIELDS = ["browserSessionToken", "mobileSessionToken", "telegramSessionToken"] as const;
type LegacySessionField = (typeof LEGACY_SESSION_FIELDS)[number];

export type ForwardProtocolsMigration = {
  state: "missing" | "unchanged" | "pending" | "invalid";
  hasLegacyKey: boolean;
  hasCurrentKey: boolean;
  migratedValue: string | null;
  error: string | null;
};

export type LegacyMigrationReport = {
  migrationId: string;
  databaseKind: LegacyMigrationDatabaseKind;
  markerPresent: boolean;
  markerValue: string | null;
  legacyTunnelModes: number;
  forwardProtocols: ForwardProtocolsMigration;
  legacySessionValues: number;
  legacySessionUsers: number;
  currentSessionValues: number;
  pendingChanges: number;
  warnings: string[];
};

export type LegacyMigrationApplyResult = {
  before: LegacyMigrationReport;
  after: LegacyMigrationReport;
  applied: { tunnelModes: number; forwardProtocols: number; sessionValues: number };
};

type SessionRow = Record<LegacySessionField, unknown> & { id: unknown };
type PendingSessionUpdate = { id: unknown; field: LegacySessionField; value: string };
type InspectionDetail = {
  report: LegacyMigrationReport;
  markerExists: boolean;
  forwardProtocolsSettingExists: boolean;
  pendingSessionUpdates: PendingSessionUpdate[];
};

function quoteIdentifier(kind: LegacyMigrationDatabaseKind, identifier: string) {
  return kind === "mysql" ? `\`${identifier.replaceAll("`", "``")}\`` : `"${identifier.replace(/"/g, '""')}"`;
}

function countValue(value: unknown) {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export function isCurrentSessionLeaseValue(value: unknown) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return !!String(parsed?.sid ?? "").trim() && Number.isFinite(Number(parsed?.activeAt)) && Number(parsed?.activeAt) > 0;
  } catch {
    return false;
  }
}

export function migrateLegacyForwardProtocolsValue(rawValue: string | null | undefined): ForwardProtocolsMigration {
  const raw = String(rawValue ?? "").trim();
  const base = { hasLegacyKey: false, hasCurrentKey: false, migratedValue: null, error: null };
  if (!raw) return { ...base, state: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...base, state: "invalid", error: "forwardProtocols is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...base, state: "invalid", error: "forwardProtocols must be a JSON object" };
  }
  const settings = parsed as Record<string, unknown>;
  const hasLegacyKey = Object.prototype.hasOwnProperty.call(settings, "nginx_tls");
  const hasCurrentKey = Object.prototype.hasOwnProperty.call(settings, "nginx_stream");
  if (!hasLegacyKey) return { state: "unchanged", hasLegacyKey, hasCurrentKey, migratedValue: raw, error: null };
  const migrated = { ...settings };
  if (!hasCurrentKey) migrated.nginx_stream = migrated.nginx_tls;
  delete migrated.nginx_tls;
  return { state: "pending", hasLegacyKey, hasCurrentKey, migratedValue: JSON.stringify(migrated), error: null };
}

async function inspectDetail(db: LegacyMigrationDatabase): Promise<InspectionDetail> {
  const q = (id: string) => quoteIdentifier(db.kind, id);
  const readSetting = (key: string) => db.query<{ value: unknown }>(`SELECT ${q("value")} AS value FROM ${q("system_settings")} WHERE ${q("key")} = ?`, [key]);

  const legacyTunnelModes = countValue((await db.query<{ count: unknown }>(`SELECT COUNT(*) AS count FROM ${q("tunnels")} WHERE LOWER(TRIM(${q("mode")})) = ?`, ["nginx_tls"]))[0]?.count);
  const settingRows = await readSetting("forwardProtocols");
  const forwardProtocolsSettingExists = settingRows.length > 0;
  const forwardProtocols = migrateLegacyForwardProtocolsValue(forwardProtocolsSettingExists ? String(settingRows[0]?.value ?? "") : null);
  const markerRows = await readSetting(LEGACY_COMPAT_MIGRATION_ID);
  const markerExists = markerRows.length > 0;
  const markerValue = markerExists ? String(markerRows[0]?.value ?? "") : null;

  const sessionRows = await db.query<SessionRow>(
    `SELECT ${[q("id"), ...LEGACY_SESSION_FIELDS.map(q)].join(", ")} FROM ${q("users")} WHERE ${LEGACY_SESSION_FIELDS.map((f) => `COALESCE(${q(f)}, '') <> ''`).join(" OR ")}`,
  );
  const pendingSessionUpdates: PendingSessionUpdate[] = [];
  const legacySessionUserIds = new Set<unknown>();
  let currentSessionValues = 0;
  for (const row of sessionRows) {
    for (const field of LEGACY_SESSION_FIELDS) {
      const rawValue = String(row[field] ?? "");
      if (!rawValue.trim()) continue;
      if (isCurrentSessionLeaseValue(rawValue.trim())) currentSessionValues += 1;
      else { pendingSessionUpdates.push({ id: row.id, field, value: rawValue }); legacySessionUserIds.add(row.id); }
    }
  }

  const warnings = forwardProtocols.state === "invalid" && forwardProtocols.error
    ? [`${forwardProtocols.error}; repair or remove this setting before applying the migration`]
    : [];
  return {
    markerExists,
    forwardProtocolsSettingExists,
    pendingSessionUpdates,
    report: {
      migrationId: LEGACY_COMPAT_MIGRATION_ID,
      databaseKind: db.kind,
      markerPresent: markerExists,
      markerValue,
      legacyTunnelModes,
      forwardProtocols,
      legacySessionValues: pendingSessionUpdates.length,
      legacySessionUsers: legacySessionUserIds.size,
      currentSessionValues,
      pendingChanges: legacyTunnelModes + (forwardProtocols.state === "pending" ? 1 : 0) + pendingSessionUpdates.length,
      warnings,
    },
  };
}

export const inspectLegacyCompatibility = async (db: LegacyMigrationDatabase) => (await inspectDetail(db)).report;

export async function applyLegacyCompatibilityMigration(db: LegacyMigrationDatabase, completedAt = new Date()): Promise<LegacyMigrationApplyResult> {
  const q = (id: string) => quoteIdentifier(db.kind, id);
  const nowEpoch = Math.floor(completedAt.getTime() / 1000);
  const appliedResult = await db.transaction(async () => {
    const detail = await inspectDetail(db);
    if (detail.report.forwardProtocols.state === "invalid") {
      throw new Error(detail.report.forwardProtocols.error || "forwardProtocols cannot be migrated");
    }
    const tunnelModes = detail.report.legacyTunnelModes > 0
      ? await db.execute(`UPDATE ${q("tunnels")} SET ${q("mode")} = ?, ${q("updatedAt")} = ? WHERE LOWER(TRIM(${q("mode")})) = ?`, ["nginx_stream", nowEpoch, "nginx_tls"])
      : 0;
    const forwardProtocols = detail.report.forwardProtocols.state === "pending" && detail.forwardProtocolsSettingExists
      ? await db.execute(`UPDATE ${q("system_settings")} SET ${q("value")} = ?, ${q("updatedAt")} = ? WHERE ${q("key")} = ?`, [detail.report.forwardProtocols.migratedValue, nowEpoch, "forwardProtocols"])
      : 0;
    let sessionValues = 0;
    for (const u of detail.pendingSessionUpdates) {
      sessionValues += await db.execute(`UPDATE ${q("users")} SET ${q(u.field)} = NULL WHERE ${q("id")} = ? AND ${q(u.field)} = ?`, [u.id, u.value]);
    }

    const applied = { tunnelModes, forwardProtocols, sessionValues };
    const markerValue = JSON.stringify({ migrationId: LEGACY_COMPAT_MIGRATION_ID, completedAt: completedAt.toISOString(), databaseKind: db.kind, applied });
    if (detail.markerExists) {
      await db.execute(`UPDATE ${q("system_settings")} SET ${q("value")} = ?, ${q("updatedAt")} = ? WHERE ${q("key")} = ?`, [markerValue, nowEpoch, LEGACY_COMPAT_MIGRATION_ID]);
    } else {
      await db.execute(`INSERT INTO ${q("system_settings")} (${q("key")}, ${q("value")}, ${q("updatedAt")}) VALUES (?, ?, ?)`, [LEGACY_COMPAT_MIGRATION_ID, markerValue, nowEpoch]);
    }
    return { before: detail.report, applied };
  });
  return { ...appliedResult, after: await inspectLegacyCompatibility(db) };
}
