import { eq } from "drizzle-orm";
import { forwardRuleTunnelExits, tunnels } from "../drizzle/schema";
import { boolValue, quoteIdentifier } from "./dbCompat";
import { executeRaw, getDb, nowDate, queryRaw, rawAffectedRows, withDatabaseTransaction } from "./dbRuntime";
import { recordConfigAuditEvent } from "./configAudit";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { getForwardRuleById, markOrphanedForwardGroupTemplatesPendingDelete, settlePendingForwardGroupTemplates } from "./repositories/forwardRuleRepository";
import { rowBool, uniquePositiveIds } from "./repositories/repositoryUtils";

const REPAIR_BATCH_SIZE = 200;

type ManagedChildIntegrityRow = Record<
  | "ruleId" | "hostId" | "userId" | "tunnelId" | "groupId" | "parentRuleId" | "memberId"
  | "pendingDelete" | "isTemplate" | "groupExists" | "parentExists" | "parentGroupId"
  | "parentIsTemplate" | "parentPendingDelete" | "memberExists" | "memberGroupId" | "topologyHostMatches",
  unknown
>;

type LegacyMemberRuleRow = Record<
  | "memberId" | "memberGroupId" | "memberHostId" | "memberType" | "memberTunnelId" | "ruleId"
  | "groupExists" | "groupName" | "groupUserId" | "groupForwardType" | "groupProtocol" | "groupSourcePort" | "groupTargetIp" | "groupTargetPort"
  | "tunnelExists" | "tunnelEntryHostId" | "ruleExists" | "ruleHostId" | "ruleName" | "ruleUserId"
  | "ruleForwardType" | "ruleProtocol" | "ruleGostMode" | "ruleTunnelId" | "ruleSourcePort" | "ruleTargetIp" | "ruleTargetPort"
  | "rulePendingDelete" | "ruleIsTemplate" | "ruleGroupId" | "ruleParentId" | "ruleMemberId",
  unknown
>;

export type ForwardGroupRuleIntegrityRepair = {
  orphanRules: number; legacyRules: number; legacyPointers: number; orphanTemplates: number;
};

const positiveId = (v: unknown) => { const id = Math.floor(Number(v || 0)); return Number.isInteger(id) && id > 0 ? id : 0; };
const normalizedText = (v: unknown) => String(v ?? "").trim();

function isActiveManagedChild(row: ManagedChildIntegrityRow | undefined): row is ManagedChildIntegrityRow {
  return !!row && !rowBool(row.pendingDelete) && !rowBool(row.isTemplate) && (row.parentRuleId != null || row.memberId != null);
}

function isValidManagedChild(row: ManagedChildIntegrityRow | undefined) {
  if (!isActiveManagedChild(row)) return false;
  const groupId = positiveId(row.groupId), parentRuleId = positiveId(row.parentRuleId), memberId = positiveId(row.memberId);
  return groupId > 0 && positiveId(row.groupExists) === groupId
    && parentRuleId > 0 && positiveId(row.parentExists) === parentRuleId
    && rowBool(row.parentIsTemplate) && !rowBool(row.parentPendingDelete) && positiveId(row.parentGroupId) === groupId
    && memberId > 0 && positiveId(row.memberExists) === memberId && positiveId(row.memberGroupId) === groupId
    && rowBool(row.topologyHostMatches);
}

function isDefiniteLegacyManagedRule(row: LegacyMemberRuleRow | undefined) {
  if (!row) return false;
  const groupId = positiveId(row.memberGroupId), ruleId = positiveId(row.ruleId);
  if (
    groupId <= 0 || positiveId(row.groupExists) !== groupId || ruleId <= 0 || positiveId(row.ruleExists) !== ruleId
    || rowBool(row.rulePendingDelete) || rowBool(row.ruleIsTemplate)
    || positiveId(row.ruleGroupId) > 0 || positiveId(row.ruleParentId) > 0 || positiveId(row.ruleMemberId) > 0
    || positiveId(row.groupUserId) !== positiveId(row.ruleUserId)
    || normalizedText(row.ruleName) !== `[组] ${normalizedText(row.groupName)}`
    || normalizedText(row.ruleProtocol).toLowerCase() !== normalizedText(row.groupProtocol).toLowerCase()
    || Number(row.ruleSourcePort) !== Number(row.groupSourcePort)
    || normalizedText(row.ruleTargetIp) !== normalizedText(row.groupTargetIp)
    || Number(row.ruleTargetPort) !== Number(row.groupTargetPort)
    || normalizedText(row.ruleGostMode).toLowerCase() !== "direct"
  ) return false;
  const memberType = normalizedText(row.memberType).toLowerCase();
  if (memberType === "host") {
    return positiveId(row.memberHostId) > 0 && positiveId(row.ruleHostId) === positiveId(row.memberHostId)
      && positiveId(row.ruleTunnelId) === 0
      && normalizedText(row.ruleForwardType).toLowerCase() === normalizedText(row.groupForwardType).toLowerCase();
  }
  if (memberType === "tunnel") {
    const tunnelId = positiveId(row.memberTunnelId);
    return tunnelId > 0 && positiveId(row.tunnelExists) === tunnelId && positiveId(row.ruleTunnelId) === tunnelId
      && positiveId(row.ruleHostId) === positiveId(row.tunnelEntryHostId) && normalizedText(row.ruleForwardType).toLowerCase() === "gost";
  }
  return false;
}

async function withForwardGroupLocks<T>(groupIds: unknown[], work: () => Promise<T>): Promise<T> {
  const ids = uniquePositiveIds(groupIds).sort((a, b) => a - b);
  const run = (i: number): Promise<T> => (i >= ids.length ? work() : withKeyedTaskLock(`forward-group-sync:${ids[i]}`, () => run(i + 1)));
  return run(0);
}

async function managedChildIntegrity(ruleId: number) {
  const q = quoteIdentifier;
  const rows = await queryRaw<ManagedChildIntegrityRow>(
    `SELECT r.${q("id")} AS ${q("ruleId")}, r.${q("hostId")} AS ${q("hostId")}, r.${q("userId")} AS ${q("userId")},
      r.${q("tunnelId")} AS ${q("tunnelId")}, r.${q("forwardGroupId")} AS ${q("groupId")},
      r.${q("forwardGroupRuleId")} AS ${q("parentRuleId")}, r.${q("forwardGroupMemberId")} AS ${q("memberId")},
      r.${q("pendingDelete")} AS ${q("pendingDelete")}, r.${q("isForwardGroupTemplate")} AS ${q("isTemplate")},
      g.${q("id")} AS ${q("groupExists")}, p.${q("id")} AS ${q("parentExists")}, p.${q("forwardGroupId")} AS ${q("parentGroupId")},
      p.${q("isForwardGroupTemplate")} AS ${q("parentIsTemplate")}, p.${q("pendingDelete")} AS ${q("parentPendingDelete")},
      m.${q("id")} AS ${q("memberExists")}, m.${q("groupId")} AS ${q("memberGroupId")},
      CASE
        WHEN g.${q("groupMode")} IN ('entry', 'exit') THEN 0
        WHEN m.${q("memberType")} = 'host' AND m.${q("hostId")} = r.${q("hostId")}
          AND (g.${q("groupMode")} <> 'chain' OR m.${q("isEnabled")} = ?) AND COALESCE(r.${q("tunnelId")}, 0) = 0 THEN 1
        WHEN g.${q("groupMode")} <> 'chain' AND m.${q("memberType")} = 'tunnel' AND m.${q("tunnelId")} = r.${q("tunnelId")}
          AND EXISTS (SELECT 1 FROM ${q("tunnels")} t WHERE t.${q("id")} = m.${q("tunnelId")} AND t.${q("entryHostId")} = r.${q("hostId")}) THEN 1
        WHEN g.${q("groupMode")} = 'chain' AND COALESCE(r.${q("tunnelId")}, 0) = 0
          AND m.${q("id")} = (SELECT fm.${q("id")} FROM ${q("forward_group_members")} fm
            WHERE fm.${q("groupId")} = g.${q("id")} AND fm.${q("isEnabled")} = ? ORDER BY fm.${q("priority")}, fm.${q("id")} LIMIT 1)
          AND EXISTS (SELECT 1 FROM ${q("forward_groups")} eg
            INNER JOIN ${q("forward_group_members")} em ON em.${q("groupId")} = eg.${q("id")}
            WHERE eg.${q("id")} = g.${q("entryGroupId")} AND eg.${q("groupMode")} = 'entry'
              AND em.${q("memberType")} = 'host' AND em.${q("hostId")} = r.${q("hostId")} AND em.${q("isEnabled")} = ?) THEN 1
        ELSE 0
      END AS ${q("topologyHostMatches")}
     FROM ${q("forward_rules")} r
     LEFT JOIN ${q("forward_groups")} g ON g.${q("id")} = r.${q("forwardGroupId")}
     LEFT JOIN ${q("forward_rules")} p ON p.${q("id")} = r.${q("forwardGroupRuleId")}
     LEFT JOIN ${q("forward_group_members")} m ON m.${q("id")} = r.${q("forwardGroupMemberId")}
     WHERE r.${q("id")} = ? LIMIT 1`,
    [boolValue(true), boolValue(true), boolValue(true), ruleId],
  );
  return rows[0];
}

async function refreshRetiredRuleEndpoints(rule: any, reason: string) {
  const { pushAgentRefresh } = await import("./agentEvents");
  const hostId = positiveId(rule?.hostId);
  if (hostId > 0) pushAgentRefresh(hostId, reason, { urgent: true });
  const tunnelId = positiveId(rule?.tunnelId);
  const db = tunnelId > 0 ? await getDb() : null;
  if (!db) return;
  const [tunnel] = await db.select({ entryHostId: tunnels.entryHostId, exitHostId: tunnels.exitHostId })
    .from(tunnels).where(eq(tunnels.id, tunnelId)).limit(1);
  for (const endpointHostId of uniquePositiveIds([tunnel?.entryHostId, tunnel?.exitHostId])) {
    pushAgentRefresh(endpointHostId, `${reason}-tunnel`, { urgent: true });
  }
}

async function retireRuleIf(ruleId: number, stillManagedAndInvalid: () => Promise<boolean>, source: string) {
  return withKeyedTaskLock(`rule:${ruleId}`, async () => {
    const preview = await getForwardRuleById(ruleId);
    if (!preview || rowBool((preview as any).pendingDelete) || !(await stillManagedAndInvalid())) return false;
    let before: any = null;
    let claimed = false;
    await withDatabaseTransaction(async () => {
      const current = await getForwardRuleById(ruleId);
      if (!current || rowBool((current as any).pendingDelete) || !(await stillManagedAndInvalid())) return;
      before = current;
      const q = quoteIdentifier;
      const result = await executeRaw(
        `UPDATE ${q("forward_rules")} SET ${q("isEnabled")} = ?, ${q("isRunning")} = ?, ${q("pendingDelete")} = ?, ${q("updatedAt")} = ?
         WHERE ${q("id")} = ? AND ${q("pendingDelete")} = ? AND ${q("updatedAt")} = ?`,
        [boolValue(false), boolValue(true), boolValue(true), nowDate(), ruleId, boolValue(false), (current as any).updatedAt],
      );
      if (rawAffectedRows(result) <= 0) return;
      const db = await getDb();
      if (!db) return;
      await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, ruleId));
      claimed = true;
    });
    if (!claimed || !before) return false;
    await recordConfigAuditEvent({ resourceType: "forward_rule", resourceId: ruleId, hostId: positiveId(before.hostId) || null, action: "delete", before, source });
    await refreshRetiredRuleEndpoints(before, source);
    return true;
  });
}

async function repairOrphanManagedChildren(hostId?: number) {
  const q = quoteIdentifier;
  const scopedHostId = positiveId(hostId);
  const hostSql = scopedHostId > 0 ? ` AND (r.${q("hostId")} = ? OR p.${q("hostId")} = ?)` : "";
  let repaired = 0, afterId = 0;
  while (true) {
    const rows = await queryRaw<ManagedChildIntegrityRow>(
      `SELECT r.${q("id")} AS ${q("ruleId")}, r.${q("hostId")} AS ${q("hostId")}, r.${q("forwardGroupId")} AS ${q("groupId")},
        r.${q("forwardGroupRuleId")} AS ${q("parentRuleId")}, r.${q("forwardGroupMemberId")} AS ${q("memberId")}, p.${q("forwardGroupId")} AS ${q("parentGroupId")}
       FROM ${q("forward_rules")} r LEFT JOIN ${q("forward_rules")} p ON p.${q("id")} = r.${q("forwardGroupRuleId")}
       WHERE r.${q("id")} > ? AND r.${q("pendingDelete")} = ? AND r.${q("isForwardGroupTemplate")} = ?
         AND (r.${q("forwardGroupRuleId")} IS NOT NULL OR r.${q("forwardGroupMemberId")} IS NOT NULL)${hostSql}
       ORDER BY r.${q("id")} ASC LIMIT ${REPAIR_BATCH_SIZE}`,
      [afterId, boolValue(false), boolValue(false), ...(scopedHostId > 0 ? [scopedHostId, scopedHostId] : [])],
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      const ruleId = positiveId(row.ruleId);
      afterId = Math.max(afterId, ruleId);
      if (ruleId <= 0) continue;
      const retired = await withForwardGroupLocks([row.groupId, row.parentGroupId], () => retireRuleIf(
        ruleId,
        async () => { const cur = await managedChildIntegrity(ruleId); return isActiveManagedChild(cur) && !isValidManagedChild(cur); },
        "forward-group-integrity-repair",
      ));
      if (retired) repaired += 1;
    }
    if (rows.length < REPAIR_BATCH_SIZE) break;
  }
  return repaired;
}

async function legacyMemberRuleCandidates(afterId: number, hostId?: number) {
  const q = quoteIdentifier;
  const scopedHostId = positiveId(hostId);
  const hostSql = scopedHostId > 0 ? ` AND (m.${q("hostId")} = ? OR r.${q("hostId")} = ?)` : "";
  const params = [afterId, ...(scopedHostId > 0 ? [scopedHostId, scopedHostId] : [])];
  const probe = await queryRaw<{ memberId: unknown }>(
    `SELECT m.${q("id")} AS ${q("memberId")} FROM ${q("forward_group_members")} m
     LEFT JOIN ${q("forward_rules")} r ON r.${q("id")} = m.${q("ruleId")}
     WHERE m.${q("id")} > ? AND m.${q("ruleId")} IS NOT NULL${hostSql} ORDER BY m.${q("id")} ASC LIMIT 1`,
    params,
  );
  if (probe.length === 0) return [];
  return queryRaw<LegacyMemberRuleRow>(
    `SELECT m.${q("id")} AS ${q("memberId")}, m.${q("groupId")} AS ${q("memberGroupId")}, m.${q("hostId")} AS ${q("memberHostId")},
      m.${q("memberType")} AS ${q("memberType")}, m.${q("tunnelId")} AS ${q("memberTunnelId")}, m.${q("ruleId")} AS ${q("ruleId")},
      g.${q("id")} AS ${q("groupExists")}, g.${q("name")} AS ${q("groupName")}, g.${q("userId")} AS ${q("groupUserId")},
      g.${q("forwardType")} AS ${q("groupForwardType")}, g.${q("protocol")} AS ${q("groupProtocol")},
      g.${q("sourcePort")} AS ${q("groupSourcePort")}, g.${q("targetIp")} AS ${q("groupTargetIp")}, g.${q("targetPort")} AS ${q("groupTargetPort")},
      t.${q("id")} AS ${q("tunnelExists")}, t.${q("entryHostId")} AS ${q("tunnelEntryHostId")},
      r.${q("id")} AS ${q("ruleExists")}, r.${q("hostId")} AS ${q("ruleHostId")}, r.${q("name")} AS ${q("ruleName")},
      r.${q("userId")} AS ${q("ruleUserId")}, r.${q("forwardType")} AS ${q("ruleForwardType")}, r.${q("protocol")} AS ${q("ruleProtocol")},
      r.${q("gostMode")} AS ${q("ruleGostMode")}, r.${q("tunnelId")} AS ${q("ruleTunnelId")}, r.${q("sourcePort")} AS ${q("ruleSourcePort")},
      r.${q("targetIp")} AS ${q("ruleTargetIp")}, r.${q("targetPort")} AS ${q("ruleTargetPort")}, r.${q("pendingDelete")} AS ${q("rulePendingDelete")},
      r.${q("isForwardGroupTemplate")} AS ${q("ruleIsTemplate")}, r.${q("forwardGroupId")} AS ${q("ruleGroupId")},
      r.${q("forwardGroupRuleId")} AS ${q("ruleParentId")}, r.${q("forwardGroupMemberId")} AS ${q("ruleMemberId")}
     FROM ${q("forward_group_members")} m
     LEFT JOIN ${q("forward_groups")} g ON g.${q("id")} = m.${q("groupId")}
     LEFT JOIN ${q("tunnels")} t ON t.${q("id")} = m.${q("tunnelId")}
     LEFT JOIN ${q("forward_rules")} r ON r.${q("id")} = m.${q("ruleId")}
     WHERE m.${q("id")} > ? AND m.${q("ruleId")} IS NOT NULL${hostSql} ORDER BY m.${q("id")} ASC LIMIT ${REPAIR_BATCH_SIZE}`,
    params,
  );
}

async function legacyMemberRuleIntegrity(memberId: number, ruleId: number) {
  return (await legacyMemberRuleCandidates(Math.max(0, memberId - 1)))
    .find((row) => positiveId(row.memberId) === memberId && Number(row.ruleId) === ruleId);
}

async function repairLegacyMemberRuleReferences(hostId?: number) {
  const q = quoteIdentifier;
  let rules = 0, pointers = 0, afterId = 0;
  while (true) {
    const rows = await legacyMemberRuleCandidates(afterId, hostId);
    if (rows.length === 0) break;
    for (const row of rows) {
      const memberId = positiveId(row.memberId);
      const storedRuleId = Math.trunc(Number(row.ruleId));
      const ruleId = positiveId(storedRuleId);
      afterId = Math.max(afterId, memberId);
      if (memberId <= 0 || !Number.isFinite(storedRuleId)) continue;
      if (ruleId > 0 && isDefiniteLegacyManagedRule(await legacyMemberRuleIntegrity(memberId, storedRuleId))) {
        if (await retireRuleIf(ruleId, async () => isDefiniteLegacyManagedRule(await legacyMemberRuleIntegrity(memberId, storedRuleId)), "legacy-forward-group-member-repair")) {
          rules += 1;
        }
      }
      const cleared = await executeRaw(
        `UPDATE ${q("forward_group_members")} SET ${q("ruleId")} = NULL, ${q("updatedAt")} = ? WHERE ${q("id")} = ? AND ${q("ruleId")} = ?`,
        [nowDate(), memberId, storedRuleId],
      );
      if (rawAffectedRows(cleared) > 0) pointers += 1;
    }
    if (rows.length < REPAIR_BATCH_SIZE) break;
  }
  return { rules, pointers };
}

export async function repairForwardGroupRuleIntegrity(hostId?: number): Promise<ForwardGroupRuleIntegrityRepair> {
  const orphanRules = await repairOrphanManagedChildren(hostId);
  const legacy = await repairLegacyMemberRuleReferences(hostId);
  const orphanTemplates = await markOrphanedForwardGroupTemplatesPendingDelete(positiveId(hostId) || undefined);
  await settlePendingForwardGroupTemplates(positiveId(hostId) || undefined);
  return { orphanRules, legacyRules: legacy.rules, legacyPointers: legacy.pointers, orphanTemplates };
}
