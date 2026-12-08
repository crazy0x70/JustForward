import { and, asc, desc, eq, isNull, notInArray, or } from "drizzle-orm";
import { forwardGroupMembers, forwardGroups, hosts } from "../../drizzle/schema";
import {
  normalizeForwardGroupRecordType,
  splitForwardGroupDdnsValues,
  type ForwardGroupRecordType,
} from "../../shared/forwardGroupDdns";
import { getDb, nowDate, registerDatabaseCloseHook } from "../dbRuntime";
import { getForwardGroupChildRules, getForwardGroupTemplateRules } from "./forwardRuleRepository";
import {
  ForwardGroupEvaluationBatchError,
  FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS,
  FORWARD_GROUP_CHINA_HEALTH_FRESHNESS_TTL_MS,
  forwardGroupAgentHealthStateAt,
  forwardGroupChinaHealthStateAt,
  nextForwardGroupChinaHealthExpiryAt,
  nextForwardGroupHealthRecheckAt,
} from "../forwardGroupHealthRecheck";
import { notifyForwardGroupSwitch } from "../forwardGroupSwitchNotifier";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { queryLatestHistoryRows } from "./latencyHistoryRepository";
import { setBoundedMapValue } from "../boundedCache";
import { getTrafficExcludedHostIds } from "../hostTrafficPolicy";
import {
  agentHealthSampleIsCurrent,
  dbBool,
  describeDdnsTarget,
  failoverAgentSelectionStillCurrent,
  firstAvailableResolvableMember,
  forwardGroupDdnsSelectionStillCurrent,
  forwardGroupFailoverDelayMs,
  forwardGroupMemberLabel,
  forwardGroupRecoverDelayMs,
  freshForwardGroupRuleProbe,
  getForwardGroupById,
  getForwardGroupFailoverRuntime,
  groupModeOf,
  groupSwitchNotifyEnabled,
  insertForwardGroupEvent,
  memberDdnsValue,
  normalizeHealthReason,
  recordTypeRequirementLabel,
  resolveMemberAgentLiveness,
  scheduleForwardGroupFailover,
  sortedMembers,
  switchNotifySuppressed,
  syncForwardGroupRules,
  toDate,
  updateForwardGroupRuntimeIfChanged,
  type ForwardGroupFailoverOptions,
  type MemberAgentLiveness,
} from "./forwardGroupRepository";

const forwardGroupRuleProbeFreshMs = FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS;
const exactDdnsReconciledGroups = new Map<number, string>();
const MAX_DDNS_RECONCILED_GROUPS = 2_000;

registerDatabaseCloseHook(() => {
  exactDdnsReconciledGroups.clear();
});

export function clearExactDdnsReconciliation(groupId: number) {
  exactDdnsReconciledGroups.delete(groupId);
}

async function getDdnsSettings() {
  return { enabled: false, provider: "disabled", ttl: 600 };
}

async function updateForwardGroupDdnsRecordValues(_input: any) {
  return { updated: false, skipped: true };
}

type ForwardGroupRuleHealthSnapshot = {
  children: any[];
  enabledTemplateIds: Set<number>;
  probes: Map<number, any>;
};

async function evaluateMemberHealth(member: any, group: any, snapshot: ForwardGroupRuleHealthSnapshot) {
  const db = await getDb();
  const now = nowDate();
  const agentLiveness = await resolveMemberAgentLiveness(member, now.getTime());
  const childRules = snapshot.children.filter((rule) => Number(rule.forwardGroupMemberId) === Number(member.id) && !dbBool(rule.pendingDelete));
  let healthy = false;
  let chinaHealthPending = false;
  let latencyMs: number | null = null;
  let message = "";
  let observedFailureSince: Date | null = null;
  let agentHealthPending = false;
  let agentFailureFinal = false;
  let allRuleHealthAgentFinal = false;
  let nextProbeExpiryAt: number | null = null;
  let ruleFailure = false;

  if (agentLiveness.trafficExcluded) {
    message = "主机流量达到故障转移阈值，已暂停组调度";
    agentFailureFinal = true;
    observedFailureSince = now;
  } else if (!dbBool(member?.isEnabled)) {
    message = "Member disabled";
  } else if (childRules.length === 0) {
    message = "No forwarding rule is using this group yet";
  } else {
    const activeChildRules = (childRules as any[])
      .filter((rule: any) => snapshot.enabledTemplateIds.has(Number(rule.forwardGroupRuleId || 0)));

    if (activeChildRules.length === 0) {
      message = "No enabled forwarding rule is using this group member";
    } else if (!agentLiveness.available) {
      observedFailureSince = agentLiveness.failureSince || now;
      message = "Member Agent offline";
    } else {
      healthy = true;
      allRuleHealthAgentFinal = true;
      const latencies: number[] = [];
      for (const rule of activeChildRules as any[]) {
        if (!dbBool(rule.isEnabled) || dbBool(rule.pendingDelete)) {
          healthy = false;
          ruleFailure = true;
          message = "Member rule disabled";
          break;
        }
        const latestStat = snapshot.probes.get(Number(rule.id));
        const syncSince = getForwardGroupFailoverRuntime().pendingRuleSync.get(Number(rule.id));
        if (syncSince !== undefined) {
          const probeIsNew = (toDate(latestStat?.recordedAt)?.getTime() ?? 0) >= syncSince;
          const reportedFailure = !!rule.runtimeDiagnostic
            || (probeIsNew && String(latestStat?.healthStatus) === "unhealthy");
          if ((!dbBool(rule.isRunning) || !probeIsNew) && !reportedFailure) {
            healthy = false;
            allRuleHealthAgentFinal = false;
            const expiresAt = syncSince + forwardGroupRuleProbeFreshMs;
            if (now.getTime() < expiresAt) {
              agentHealthPending = true;
              nextProbeExpiryAt = nextProbeExpiryAt === null ? expiresAt : Math.min(nextProbeExpiryAt, expiresAt);
              message = "Waiting for Agent rule sync and health result";
              continue;
            }
            ruleFailure = true;
            observedFailureSince = new Date(expiresAt);
            message = "Agent rule sync confirmation expired";
            break;
          }
          getForwardGroupFailoverRuntime().pendingRuleSync.delete(Number(rule.id));
        }
        if (!dbBool(rule.isRunning)) {
          healthy = false;
          ruleFailure = true;
          message = "Member rule not running yet";
          break;
        }
        if (!agentHealthSampleIsCurrent(agentLiveness, latestStat?.recordedAt)) {
          healthy = false;
          allRuleHealthAgentFinal = false;
          agentHealthPending = true;
          message = "Waiting for Agent health result after reconnect";
          continue;
        }
        const stat = freshForwardGroupRuleProbe(latestStat, now);
        if (!stat) {
          healthy = false;
          allRuleHealthAgentFinal = false;
          const recordedAt = toDate(latestStat?.recordedAt);
          if (recordedAt) {
            agentFailureFinal = true;
            ruleFailure = true;
            observedFailureSince = new Date(recordedAt.getTime() + forwardGroupRuleProbeFreshMs);
            message = "Agent health result expired";
          } else {
            const waitingSince = toDate(member.lastCheckedAt) || toDate(group.updatedAt) || toDate(group.createdAt) || now;
            const expiresAt = waitingSince.getTime() + forwardGroupRuleProbeFreshMs;
            if (now.getTime() >= expiresAt) {
              agentFailureFinal = true;
              ruleFailure = true;
              observedFailureSince = new Date(expiresAt);
              message = "Agent health result missing for 5 minutes";
            } else {
              agentHealthPending = true;
              nextProbeExpiryAt = nextProbeExpiryAt === null ? expiresAt : Math.min(nextProbeExpiryAt, expiresAt);
              message = "Waiting for Agent health result";
            }
          }
          if (ruleFailure) break;
          continue;
        }
        const recordedAt = toDate(stat.recordedAt);
        if (recordedAt) {
          const expiresAt = recordedAt.getTime() + forwardGroupRuleProbeFreshMs;
          nextProbeExpiryAt = nextProbeExpiryAt === null ? expiresAt : Math.min(nextProbeExpiryAt, expiresAt);
        }
        const agentHealthStatus = String(stat.healthStatus || "").trim().toLowerCase();
        if (agentHealthStatus === "unknown") {
          healthy = false;
          allRuleHealthAgentFinal = false;
          agentHealthPending = true;
          message = "Waiting for Agent health decision";
          continue;
        }
        if (agentHealthStatus === "unhealthy") {
          healthy = false;
          agentFailureFinal = true;
          ruleFailure = true;
          message = "Agent health check failed";
          break;
        }
        if (agentHealthStatus !== "healthy") allRuleHealthAgentFinal = false;
        if (agentHealthStatus !== "healthy" && dbBool(stat.isTimeout)) {
          healthy = false;
          ruleFailure = true;
          message = "Latency probe timeout";
          break;
        }
        if (stat && typeof stat.latencyMs !== "undefined" && stat.latencyMs !== null) {
          latencies.push(Number(stat.latencyMs));
        }
      }
      if (healthy && dbBool(group.chinaHealthCheckEnabled)) {
        const chinaStatus = agentHealthSampleIsCurrent(agentLiveness, member.chinaHealthCheckedAt)
          ? forwardGroupChinaHealthStateAt(member, now.getTime())
          : "pending";
        if (chinaStatus === "unhealthy") {
          healthy = false;
          message = "国内健康度检测超时";
        } else if (chinaStatus === "stale") {
          healthy = false;
          message = "国内健康度检测数据已过期";
          const checkedAt = toDate(member.chinaHealthCheckedAt);
          if (checkedAt) observedFailureSince = new Date(checkedAt.getTime() + FORWARD_GROUP_CHINA_HEALTH_FRESHNESS_TTL_MS);
        } else if (chinaStatus !== "healthy") {
          healthy = false;
          chinaHealthPending = true;
          message = "等待国内健康度检测数据";
        } else if (typeof member.chinaHealthLatencyMs === "number") {
          latencies.push(Number(member.chinaHealthLatencyMs));
        }
      }
      if (healthy) {
        latencyMs = latencies.length > 0 ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length) : null;
        message = latencies.length > 0 ? "Latency probe normal" : "Rule is running, waiting for latency probe data";
      }
    }
  }

  const healthPending = !ruleFailure && (agentHealthPending || chinaHealthPending);
  const prevFailure = toDate(member.failureSince);
  const prevHealthy = toDate(member.healthySince);
  let failureSince = healthy || healthPending ? null : (prevFailure || observedFailureSince || now);
  if (failureSince && observedFailureSince && observedFailureSince.getTime() < failureSince.getTime()) {
    failureSince = observedFailureSince;
  }
  const healthySince = healthy ? (prevHealthy || now) : null;
  const nextHealthStatus = healthy ? "healthy" : healthPending ? "unknown" : "unhealthy";
  const sameTime = (left: unknown, right: Date | null) => {
    const leftTime = toDate(left)?.getTime() ?? null;
    const rightTime = right?.getTime() ?? null;
    return leftTime === rightTime;
  };
  const lastCheckedAt = toDate(member.lastCheckedAt);
  const healthStateChanged = String(member.healthStatus || "unknown") !== nextHealthStatus
    || !sameTime(member.failureSince, failureSince)
    || !sameTime(member.healthySince, healthySince);
  const healthSnapshotDue = agentLiveness.available
    && (!lastCheckedAt || now.getTime() - lastCheckedAt.getTime() >= 5 * 60 * 1000);
  if (healthStateChanged || healthSnapshotDue) {
    await db.update(forwardGroupMembers).set({
      healthStatus: nextHealthStatus,
      lastLatencyMs: latencyMs,
      failureSince,
      healthySince,
      ...(agentLiveness.available ? { lastCheckedAt: now } : {}),
      updatedAt: now,
    } as any).where(eq(forwardGroupMembers.id, member.id));
  }

  const failedLongEnough = agentFailureFinal
    || (!!failureSince && Date.now() - failureSince.getTime() >= forwardGroupFailoverDelayMs(group));
  const recoveredLongEnough = (healthy && allRuleHealthAgentFinal)
    || (!!healthySince && Date.now() - healthySince.getTime() >= forwardGroupRecoverDelayMs(group));
  return {
    ...member,
    healthy,
    healthPending,
    chinaHealthPending,
    latencyMs,
    message,
    failureSince,
    healthySince,
    failedLongEnough,
    recoveredLongEnough,
    nextProbeExpiryAt,
    agentLivenessSignature: agentLiveness.signature,
  };
}

function exactDdnsSignature(group: any, value: string) {
  return [
    String(group?.domain || "").trim().toLowerCase(),
    normalizeForwardGroupRecordType(group?.recordType),
    value,
  ].join("|");
}

function exactDdnsReconciliationDue(group: any, value: string) {
  const groupId = Number(group?.id || 0);
  return exactDdnsReconciledGroups.get(groupId) !== exactDdnsSignature(group, value);
}

function rememberExactDdnsReconciliation(group: any, value: string) {
  setBoundedMapValue(exactDdnsReconciledGroups, Number(group?.id || 0), exactDdnsSignature(group, value), MAX_DDNS_RECONCILED_GROUPS);
}

async function forwardGroupDdnsFallbackValue(group: any, recordType: ForwardGroupRecordType) {
  const previousValues = new Set(splitForwardGroupDdnsValues(String(group?.lastDdnsValue || "")));
  const candidates: Array<{value: string; available: boolean}> = [];
  for (const member of sortedMembers(group, true) as any[]) {
    const value = await memberDdnsValue(member, recordType).catch(() => "");
    if (!value) continue;
    const liveness = await resolveMemberAgentLiveness(member);
    if (liveness.trafficExcluded) continue;
    // History is not a candidate list: it may refer to a removed member or a
    // host's former IP. Retain it only via a current enabled member's address.
    if (splitForwardGroupDdnsValues(value).some(address => previousValues.has(address))) return value;
    candidates.push({value, available:liveness.available});
  }
  return candidates.find(candidate => candidate.available)?.value || candidates[0]?.value || "";
}

async function preserveForwardGroupDdns(
  group: any,
  ddnsSettings: any,
  options: ForwardGroupFailoverOptions,
  reason: string,
) {
  const db = await getDb();
  const groupId = Number(group.id);
  const domain = String(group.domain || "").trim();
  const recordType = normalizeForwardGroupRecordType(group.recordType);
  const stillCurrent = async () => {
    if (await forwardGroupDdnsSelectionStillCurrent(group)) return true;
    scheduleForwardGroupFailover([groupId]);
    return false;
  };
  if (!(await stillCurrent())) return;
  const quotaExcluded = await getTrafficExcludedHostIds();
  const enabledMembers = sortedMembers(group, true);
  const quotaBlocked = [];
  for (const member of enabledMembers) quotaBlocked.push((await resolveMemberAgentLiveness(member)).trafficExcluded);
  if (quotaExcluded.size > 0 && quotaBlocked.some(Boolean)) {
    // Preserve only addresses belonging to non-quota-blocked members. Ordinary
    // health failures may keep their last DNS address; exhausted hosts may not.
    const allowedValues = new Set<string>();
    for (const [index, member] of enabledMembers.entries()) {
      if (!quotaBlocked[index]) {
        for (const value of splitForwardGroupDdnsValues(await memberDdnsValue(member, recordType))) allowedValues.add(value);
      }
    }
    const retainedValues = String(group.lastDdnsValue || "").split(",").map((value) => value.trim()).filter((value) => value && allowedValues.has(value));
    if (!(await stillCurrent())) return;
    if (ddnsSettings.enabled && ddnsSettings.provider !== "disabled" && group.ddnsAutoResolveEnabled !== false) {
      await updateForwardGroupDdnsRecordValues({ groupId, domain, recordType, values: retainedValues, ttl: Number(ddnsSettings.ttl || 600) });
    }
    if (!(await stillCurrent())) return;
    await updateForwardGroupRuntimeIfChanged(db, group, {
      activeMemberId: null,
      lastDdnsValue: retainedValues.join(",") || null,
      lastStatus: "down",
      lastMessage: retainedValues.length ? `${reason}；保留未超量入口，等待恢复` : "没有可用成员，超量主机已暂停参与；等待流量重置或关闭流量故障转移",
    });
    return;
  }
  const retainedValue = await forwardGroupDdnsFallbackValue(group, recordType);
  if (!(await stillCurrent())) return;
  const shouldReconcile = !!options.forceSync
    || (!!retainedValue && exactDdnsReconciliationDue(group, retainedValue));

  if (!ddnsSettings.enabled || ddnsSettings.provider === "disabled") {
    await updateForwardGroupRuntimeIfChanged(db, group, {
      lastDdnsValue: retainedValue || null,
      lastStatus: "down",
      lastMessage: retainedValue
        ? `${reason}；保留最后一条解析 ${retainedValue}，系统 DDNS 未启用`
        : `${reason}；无法确定保底地址，未修改解析`,
    });
    return;
  }

  if (!retainedValue) {
    // No current member owns the old address. Keeping it at the provider would
    // leave a retired host serving the group's domain indefinitely.
    if (group.ddnsAutoResolveEnabled !== false && String(group.lastDdnsValue || "").trim()) {
      await updateForwardGroupDdnsRecordValues({groupId,domain,recordType,values:[],ttl:Number(ddnsSettings.ttl || 600)});
      if (!(await stillCurrent())) return;
    }
    await updateForwardGroupRuntimeIfChanged(db, group, {
      activeMemberId: null,
      lastDdnsValue: null,
      lastStatus: "down",
      lastMessage: group.ddnsAutoResolveEnabled === false
        ? `${reason}；当前成员没有可用地址，自动解析已关闭`
        : `${reason}；当前成员没有可用地址，已清理失效解析`,
    });
    return;
  }

  if (!shouldReconcile) {
    await updateForwardGroupRuntimeIfChanged(db, group, {
      lastDdnsValue: retainedValue,
      lastStatus: "down",
      lastMessage: `${reason}；继续保留解析 ${retainedValue}，等待成员恢复`,
    });
    return;
  }

  try {
    await updateForwardGroupDdnsRecordValues({
      groupId,
      domain,
      recordType,
      values: [retainedValue],
      ttl: Number(ddnsSettings.ttl || 600),
    });
    if (!(await stillCurrent())) return;
    rememberExactDdnsReconciliation(group, retainedValue);
    await db.update(forwardGroups).set({
      lastDdnsValue: retainedValue,
      lastDdnsAt: nowDate(),
      lastFailoverAt: nowDate(),
      lastStatus: "down",
      lastMessage: `${reason}；已保留一条解析 ${retainedValue}，等待成员恢复`,
      updatedAt: nowDate(),
    }).where(eq(forwardGroups.id, groupId));
    await insertForwardGroupEvent(groupId, Number(group.activeMemberId || 0) || null, "ddns-hold", `没有健康成员，保留一条 DDNS 解析；domain=${domain} type=${recordType} value=${retainedValue}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.update(forwardGroups).set({
      activeMemberId: null,
      lastStatus: "error",
      lastMessage: `${reason}；保留服务商解析失败：${message}`,
      updatedAt: nowDate(),
    }).where(eq(forwardGroups.id, groupId));
    await insertForwardGroupEvent(groupId, null, "ddns-error", `保留 DDNS 解析失败：${message}；domain=${domain} type=${recordType} value=${retainedValue}`);
    throw error;
  }
}

async function syncEntryGroupDdns(group: any, ddnsSettings: any, options: ForwardGroupFailoverOptions = {}) {
  const db = await getDb();
  const members = sortedMembers(group, true) as any[];
  const recordType = normalizeForwardGroupRecordType(group.recordType);
  const forceSync = !!options.forceSync;
  const previousValue = String(group.lastDdnsValue || "").trim();
  const previousValues = new Set(previousValue.split(",").map((value) => value.trim()).filter(Boolean));
  const values: string[] = [];
  const includedMemberIds = new Set<number>();
  const excluded: string[] = [];
  const healthWindows: any[] = [];
  const initialHealthSnapshot = new Map<number, string>();
  const initialAgentLivenessSnapshot = new Map<number, string>();
  const agentLivenessByMemberId = new Map<number, MemberAgentLiveness>();
  const pendingHealthExpiryCandidates: number[] = [];
  let activeMemberId: number | null = null;
  const chinaHealthEnabled = dbBool(group.chinaHealthCheckEnabled);
  const chinaHealthNow = Date.now();
  const healthNow = new Date(chinaHealthNow);
  const failoverMs = forwardGroupFailoverDelayMs(group);
  const recoverMs = forwardGroupRecoverDelayMs(group);
  let pendingAgentHealth = false;
  let trafficExcludedMemberCount = 0;
  const includeMember = (member: any, value: string) => {
    for (const address of splitForwardGroupDdnsValues(value)) {
      if (!values.includes(address)) values.push(address);
    }
    includedMemberIds.add(Number(member.id));
    if (!activeMemberId) activeMemberId = Number(member.id || 0) || null;
  };
  for (const member of members) {
    if (member.memberType !== "host") continue;
    const value = await memberDdnsValue(member, recordType).catch(() => "");
    if (!value) continue;
    const previouslyIncluded = splitForwardGroupDdnsValues(value).some(address => previousValues.has(address));
    const liveness = await resolveMemberAgentLiveness(member, chinaHealthNow);
    const memberId = Number(member.id);
    initialAgentLivenessSnapshot.set(memberId, liveness.signature);
    agentLivenessByMemberId.set(memberId, liveness);
    if (liveness.trafficExcluded) {
      trafficExcludedMemberCount += 1;
      if (!excluded.includes(value)) excluded.push(value);
      continue;
    }
    const checkedAt = chinaHealthEnabled ? member.chinaHealthCheckedAt : member.lastCheckedAt;
    const storedStatus = chinaHealthEnabled ? member.chinaHealthStatus : member.healthStatus;
    initialHealthSnapshot.set(
      memberId,
      `${String(storedStatus || "unknown")}:${toDate(checkedAt)?.getTime() || 0}`,
    );
    let observedFailureSince: Date | null = null;
    let healthStatus = !liveness.available
      ? "offline"
      : !agentHealthSampleIsCurrent(liveness, checkedAt)
        ? "pending"
        : chinaHealthEnabled
          ? forwardGroupChinaHealthStateAt(member, chinaHealthNow)
          : forwardGroupAgentHealthStateAt(member, chinaHealthNow);
    if (!liveness.available) observedFailureSince = liveness.failureSince || healthNow;
    if (healthStatus === "pending" && (!toDate(checkedAt) || !agentHealthSampleIsCurrent(liveness, checkedAt))) {
      const waitingSince = liveness.lastOfflineAt
        ? new Date(liveness.lastOfflineAt)
        : toDate(member.updatedAt) || toDate(member.createdAt) || toDate(group.updatedAt) || toDate(group.createdAt) || new Date(chinaHealthNow);
      const expiresAt = waitingSince.getTime() + FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS;
      if (chinaHealthNow >= expiresAt) {
        healthStatus = "stale";
        observedFailureSince = new Date(expiresAt);
      }
      else pendingHealthExpiryCandidates.push(expiresAt);
    }
    if (healthStatus === "pending") {
      pendingAgentHealth = true;
      if (previouslyIncluded) includeMember(member, value);
      if (recordType === "CNAME" && previouslyIncluded) break;
      continue;
    }

    const healthy = healthStatus === "healthy";
    if (!healthy && !observedFailureSince) {
      const observedAt = toDate(checkedAt);
      if (observedAt) {
        const failureAt = healthStatus === "stale"
          ? observedAt.getTime() + FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS
          : observedAt.getTime();
        observedFailureSince = new Date(Math.min(chinaHealthNow, failureAt));
      }
    }
    const previousFailureSince = toDate(member.failureSince);
    const previousHealthySince = toDate(member.healthySince);
    const wasUnhealthy = String(member.healthStatus || "unknown") === "unhealthy" || !!previousFailureSince;
    let failureSince: Date | null = null;
    let healthySince: Date | null = null;
    let failedLongEnough = false;
    let recoveredLongEnough = false;
    let include = false;
    if (healthy) {
      healthySince = previousHealthySince || healthNow;
      recoveredLongEnough = chinaHealthNow - healthySince.getTime() >= recoverMs;
      const recoveryRequired = !previouslyIncluded && wasUnhealthy;
      include = previouslyIncluded || !recoveryRequired || recoveredLongEnough;
    } else {
      failureSince = previousFailureSince || observedFailureSince || healthNow;
      if (observedFailureSince && observedFailureSince.getTime() < failureSince.getTime()) {
        failureSince = observedFailureSince;
      }
      failedLongEnough = chinaHealthNow - failureSince.getTime() >= failoverMs;
      include = previouslyIncluded && !failedLongEnough;
    }

    const sameTime = (left: unknown, right: Date | null) => (toDate(left)?.getTime() ?? null) === (right?.getTime() ?? null);
    const nextHealthStatus = healthy ? "healthy" : "unhealthy";
    if (
      String(member.healthStatus || "unknown") !== nextHealthStatus
      || !sameTime(member.failureSince, failureSince)
      || !sameTime(member.healthySince, healthySince)
    ) {
      await db.update(forwardGroupMembers).set({
        healthStatus: nextHealthStatus,
        failureSince,
        healthySince,
        updatedAt: healthNow,
      } as any).where(eq(forwardGroupMembers.id, member.id));
    }

    if (include) includeMember(member, value);
    else if (!excluded.includes(value)) excluded.push(value);
    healthWindows.push({
      healthy,
      failureSince,
      healthySince,
      failedLongEnough,
      recoveredLongEnough,
    });
    if (recordType === "CNAME" && include) break;
  }
  const healthWindowRecheckAt = nextForwardGroupHealthRecheckAt({
    members: healthWindows,
    failoverMs,
    recoverMs,
    now: chinaHealthNow,
  });
  const expiryEligibleMembers = members.filter((member: any) => {
    const liveness = agentLivenessByMemberId.get(Number(member.id));
    const checkedAt = chinaHealthEnabled ? member.chinaHealthCheckedAt : member.lastCheckedAt;
    return !!liveness?.available && agentHealthSampleIsCurrent(liveness, checkedAt);
  });
  const healthExpiryAt = chinaHealthEnabled
    ? nextForwardGroupChinaHealthExpiryAt({ enabled: true, members: expiryEligibleMembers, now: chinaHealthNow })
    : expiryEligibleMembers
      .filter((member: any) => forwardGroupAgentHealthStateAt(member, chinaHealthNow) === "healthy")
      .map((member: any) => (toDate(member.lastCheckedAt)?.getTime() || 0) + FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS)
      .filter((value: number) => value > chinaHealthNow)
      .sort((left: number, right: number) => left - right)[0] ?? null;
  const pendingHealthExpiryAt = pendingHealthExpiryCandidates
    .filter((value) => value > chinaHealthNow)
    .sort((left, right) => left - right)[0] ?? null;
  const nextHealthRecheckAt = [healthWindowRecheckAt, healthExpiryAt, pendingHealthExpiryAt]
    .filter((value): value is number => typeof value === "number" && value > chinaHealthNow)
    .sort((left, right) => left - right)[0] ?? null;
  getForwardGroupFailoverRuntime().forwardGroupHealthRechecks.replace(Number(group.id), nextHealthRecheckAt);
  const agentSelectionStillCurrent = async () => {
    for (const member of members) {
      const initial = initialAgentLivenessSnapshot.get(Number(member.id));
      if (initial === undefined) continue;
      const current = await resolveMemberAgentLiveness(member);
      if (current.signature !== initial) return false;
    }
    if (initialHealthSnapshot.size > 0) {
      const currentRows = await db.select({
        id: forwardGroupMembers.id,
        healthStatus: forwardGroupMembers.healthStatus,
        lastCheckedAt: forwardGroupMembers.lastCheckedAt,
        chinaHealthStatus: forwardGroupMembers.chinaHealthStatus,
        chinaHealthCheckedAt: forwardGroupMembers.chinaHealthCheckedAt,
      }).from(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, Number(group.id)));
      const seen = new Set<number>();
      for (const member of currentRows as any[]) {
        const memberId = Number(member.id);
        const initial = initialHealthSnapshot.get(memberId);
        if (initial === undefined) continue;
        seen.add(memberId);
        const currentStatus = chinaHealthEnabled ? member.chinaHealthStatus : member.healthStatus;
        const currentCheckedAt = chinaHealthEnabled ? member.chinaHealthCheckedAt : member.lastCheckedAt;
        const current = `${String(currentStatus || "unknown")}:${toDate(currentCheckedAt)?.getTime() || 0}`;
        if (current !== initial) return false;
      }
      if (seen.size !== initialHealthSnapshot.size) return false;
    }
    return true;
  };
  const retryChangedAgentSelection = () => {
    scheduleForwardGroupFailover([Number(group.id)]);
  };
  const joined = values.join(",");
  const excludedSuffix = excluded.length > 0 ? `；已临时剔除 ${excluded.length} 个不健康入口` : "";
  const addedValues = values.filter((value) => !previousValues.has(value));
  const nextValues = new Set(values);
  const removedValues = Array.from(previousValues).filter((value) => !nextValues.has(value));

  // A newly enabled health check starts with unknown member states.  Keep the
  // current provider record intact until at least one probe result arrives;
  // once results exist, only healthy members are emitted above.
  if (trafficExcludedMemberCount === 0 && pendingAgentHealth && (values.length === 0 || joined === previousValue)) {
    await updateForwardGroupRuntimeIfChanged(db, group, {
      lastStatus: "unknown",
      lastMessage: "等待 Agent 健康度检测结果；暂不变更现有 DDNS 解析",
    });
    return;
  }

  if (!String(group.domain || "").trim()) {
    await updateForwardGroupRuntimeIfChanged(db, group, {
      lastStatus: "error",
      lastMessage: "入口组需要指定入口域名。",
    });
    return;
  }
  if (!(await agentSelectionStillCurrent())) {
    retryChangedAgentSelection();
    return;
  }
  if (values.length === 0) {
    const requirement = recordTypeRequirementLabel(recordType);
    const reason = excluded.length > 0 ? `入口组没有健康的${requirement}` : `入口组没有可用${requirement}`;
    if (group.ddnsAutoResolveEnabled === false) {
      await updateForwardGroupRuntimeIfChanged(db, group, {
        activeMemberId: null,
        lastStatus: "down",
        lastMessage: `${reason}；自动解析已关闭，请手动清理解析`,
      });
    } else {
      await preserveForwardGroupDdns(group, ddnsSettings, options, reason);
    }
    return;
  }

  if (group.ddnsAutoResolveEnabled === false) {
    const changed = await updateForwardGroupRuntimeIfChanged(db, group, {
      activeMemberId,
      lastDdnsValue: joined,
      lastStatus: "healthy",
      lastMessage: `自动解析已关闭；请手动将 ${String(group.domain || "-")} 解析到 ${values.join(", ")}${excludedSuffix}`,
    });
    if (changed) await insertForwardGroupEvent(group.id, null, "ddns-skip", `入口组自动解析已关闭；domain=${String(group.domain || "-")} values=${joined}${excludedSuffix}`);
    return;
  }
  if (!ddnsSettings.enabled || ddnsSettings.provider === "disabled") {
    const changed = await updateForwardGroupRuntimeIfChanged(db, group, {
      activeMemberId,
      lastDdnsValue: joined,
      lastStatus: "healthy",
      lastMessage: `系统 DDNS 未启用；建议入口 ${values.join(", ")}${excludedSuffix}`,
    });
    if (changed) await insertForwardGroupEvent(group.id, null, "ddns-skip", `入口组 DDNS 未启用；domain=${String(group.domain || "-")} values=${joined}${excludedSuffix}`);
    return;
  }

  if (!forceSync && String(group.lastDdnsValue || "") === joined && !exactDdnsReconciliationDue(group, joined)) {
    await updateForwardGroupRuntimeIfChanged(db, group, {
      lastStatus: "healthy",
      lastMessage: `入口组 DDNS 已是最新；${includedMemberIds.size} 个入口${excludedSuffix}`,
    });
    return;
  }

  if (!(await agentSelectionStillCurrent())) {
    retryChangedAgentSelection();
    return;
  }
  try {
    await updateForwardGroupDdnsRecordValues({
      groupId: Number(group.id),
      domain: String(group.domain || ""),
      recordType,
      values,
      ttl: Number(ddnsSettings.ttl || 600),
    });
    if (!(await agentSelectionStillCurrent())) {
      retryChangedAgentSelection();
      return;
    }
    rememberExactDdnsReconciliation(group, joined);
    await db.update(forwardGroups).set({
      activeMemberId,
      lastDdnsValue: joined,
      lastDdnsAt: nowDate(),
      lastFailoverAt: nowDate(),
      lastStatus: "healthy",
      lastMessage: `入口组 DDNS 已同步 ${includedMemberIds.size} 个入口${excludedSuffix}`,
      updatedAt: nowDate(),
    }).where(eq(forwardGroups.id, group.id));
    await insertForwardGroupEvent(group.id, null, "ddns-update", `入口组 DDNS 已同步；domain=${String(group.domain || "-")} values=${joined}${excludedSuffix}${forceSync ? " force=true" : ""}`);
    if (groupSwitchNotifyEnabled(group) && !switchNotifySuppressed(options) && previousValue && previousValue !== joined) {
      void notifyForwardGroupSwitch({
        groupId: Number(group.id),
        groupName: String(group.name || "入口组"),
        groupMode: "entry",
        domain: String(group.domain || ""),
        recordType,
        fromLabel: "原入口集合",
        fromValue: previousValue,
        toLabel: `${includedMemberIds.size} 个健康入口`,
        toValue: joined,
        reason: removedValues.length > 0 && addedValues.length === 0
          ? "入口异常达到故障观察时间，已自动剔除"
          : addedValues.length > 0 && removedValues.length === 0
            ? "入口恢复达到稳定观察时间，已自动恢复"
            : "入口可用列表变化，已自动同步解析",
        detail: `新增 ${addedValues.length} 条解析；剔除 ${removedValues.length} 条解析；当前健康入口 ${includedMemberIds.size} 个`,
      }).catch((error) => {
        console.warn(`[ForwardGroup] switch notify failed group=${group.id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.update(forwardGroups).set({
      lastStatus: "error",
      lastMessage: message,
      updatedAt: nowDate(),
    }).where(eq(forwardGroups.id, group.id));
    await insertForwardGroupEvent(group.id, null, "ddns-error", `入口组 DDNS 更新失败；${message}；domain=${String(group.domain || "-")} values=${joined}`);
    throw error;
  }
}

async function markExitGroupReady(group: any) {
  const db = await getDb();
  const excluded = await getTrafficExcludedHostIds();
  const members = (sortedMembers(group, true) as any[]).filter((member) => !excluded.has(Number(member.hostId)));
  await updateForwardGroupRuntimeIfChanged(db, group, {
    activeMemberId: Number(members[0]?.id || 0) || null,
    lastStatus: members.length > 0 ? "healthy" : "down",
    lastMessage: members.length > 0 ? "出口组已保存，可在隧道中作为出口组选择。" : "出口组没有可用主机，超量成员已暂停参与。",
  });
}

async function syncSingleForwardGroupDdns(
  group: any,
  member: any,
  value: string,
  ddnsSettings: any,
  options: {
    forceSync?: boolean;
    eventType?: string;
    successMessage?: string;
    currentMessage?: string;
    suppressSwitchNotify?: boolean;
    switchReason?: string;
    switchDetail?: string;
    previousMember?: any | null;
    beforeCommit?: () => boolean | Promise<boolean>;
  } = {},
) {
  const db = await getDb();
  const recordType = normalizeForwardGroupRecordType(group.recordType);
  const detail = describeDdnsTarget(group, value, ddnsSettings.provider);
  const memberId = Number(member?.id || 0) || null;
  const forceSync = !!options.forceSync;
  const eventType = options.eventType || "failover";
  const successMessage = options.successMessage || "DDNS 已切换";
  const currentMessage = options.currentMessage || "DDNS 已是最新，解析记录已指向选中入口";
  const previousMemberId = Number(group.activeMemberId || 0);
  const previousValue = String(group.lastDdnsValue || "").trim();

  if (options.beforeCommit && !(await options.beforeCommit())) return false;

  if (!ddnsSettings.enabled || ddnsSettings.provider === "disabled") {
    const changed = await updateForwardGroupRuntimeIfChanged(db, group, {
      activeMemberId: memberId,
      lastDdnsValue: value,
      lastStatus: "healthy",
      lastMessage: `系统 DDNS 未启用；建议入口 ${value}`,
    });
    if (changed) await insertForwardGroupEvent(group.id, memberId, "ddns-skip", `系统 DDNS 未启用，解析记录未更新；${detail}`);
    return;
  }

  if (
    !forceSync
    && Number(group.activeMemberId) === Number(memberId)
    && String(group.lastDdnsValue || "") === value
    && !exactDdnsReconciliationDue(group, value)
  ) {
    const changed = await updateForwardGroupRuntimeIfChanged(db, group, {
      lastStatus: "healthy",
      lastMessage: `当前入口 ${value}`,
    });
    if (changed) await insertForwardGroupEvent(group.id, memberId, "ddns-current", `${currentMessage}；${detail}`);
    return;
  }

  try {
    await insertForwardGroupEvent(group.id, memberId, "ddns-update", `Starting DDNS update; ${detail}${forceSync ? " force=true" : ""}`);
    await updateForwardGroupDdnsRecordValues({
      groupId: Number(group.id),
      domain: String(group.domain || ""),
      recordType,
      values: [value],
      ttl: Number(ddnsSettings.ttl || 600),
    });
    if (options.beforeCommit && !(await options.beforeCommit())) return false;
    rememberExactDdnsReconciliation(group, value);
    await db.update(forwardGroups).set({
      activeMemberId: memberId,
      lastDdnsValue: value,
      lastDdnsAt: nowDate(),
      lastFailoverAt: nowDate(),
      lastStatus: "healthy",
      lastMessage: `${successMessage}到 ${value}`,
      updatedAt: nowDate(),
    }).where(eq(forwardGroups.id, group.id));
    await insertForwardGroupEvent(group.id, memberId, eventType, `${successMessage}；${detail}`);
    if (groupSwitchNotifyEnabled(group) && !options.suppressSwitchNotify && previousMemberId > 0 && Number(previousMemberId) !== Number(memberId)) {
      const [fromLabel, toLabel] = await Promise.all([
        forwardGroupMemberLabel(options.previousMember, previousMemberId),
        forwardGroupMemberLabel(member, memberId),
      ]);
      void notifyForwardGroupSwitch({
        groupId: Number(group.id),
        groupName: String(group.name || "转发组"),
        groupMode: "failover",
        domain: String(group.domain || ""),
        recordType,
        fromLabel,
        fromValue: previousValue,
        toLabel,
        toValue: value,
        reason: options.switchReason || "入口不可用，已自动切换到健康成员",
        detail: options.switchDetail || "",
      }).catch((error) => {
        console.warn(`[ForwardGroup] switch notify failed group=${group.id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.update(forwardGroups).set({
      lastStatus: "error",
      lastMessage: message,
      updatedAt: nowDate(),
    }).where(eq(forwardGroups.id, group.id));
    await insertForwardGroupEvent(group.id, memberId, "ddns-error", `DDNS 更新失败；${message}；${detail}`);
    throw error;
  }
}

type ForwardGroupFailoverContext = {
  ddnsSettings: any;
  hostById: Map<number, any>;
};

async function runForwardGroupFailoverForGroups(
  groups: any[],
  options: ForwardGroupFailoverOptions = {},
  context?: ForwardGroupFailoverContext,
) {
  const db = await getDb();
  const ddnsSettings = context?.ddnsSettings ?? await getDdnsSettings();
  for (const group of groups as any[]) {
    if (!dbBool(group?.isEnabled)) continue;
    const mode = groupModeOf(group);
    if (mode === "chain" || mode === "port") continue;
    if (mode === "entry") {
      await syncEntryGroupDdns(group, ddnsSettings, options);
      continue;
    }
    if (mode === "exit") {
      await markExitGroupReady(group);
      continue;
    }
    const recordType = normalizeForwardGroupRecordType(group.recordType);
    const members = [...(group.members || [])].sort((a, b) => Number(a.priority) - Number(b.priority));
    if (members.length === 0) continue;
    const chinaHealthExpiryAt = nextForwardGroupChinaHealthExpiryAt({
      enabled: dbBool(group.chinaHealthCheckEnabled),
      members,
    });
    const templates = await getForwardGroupTemplateRules(Number(group.id));
    if (templates.length === 0) {
      const {
        member: firstMember,
        value: firstValue,
        pendingChinaHealth,
        agentFailurePending,
        agentLivenessRecheckAt,
      } = await firstAvailableResolvableMember(members, group, recordType);
      const nextNoTemplateRecheckAt = [chinaHealthExpiryAt, agentLivenessRecheckAt]
        .filter((value): value is number => typeof value === "number" && value > Date.now())
        .sort((left, right) => left - right)[0] ?? null;
      getForwardGroupFailoverRuntime().forwardGroupHealthRechecks.replace(Number(group.id), nextNoTemplateRecheckAt);
      if (group.domain) {
        if (firstMember && firstValue && !agentFailurePending) {
          const committed = await syncSingleForwardGroupDdns(group, firstMember, firstValue, ddnsSettings, {
            forceSync: !!options.forceSync,
            eventType: options.forcePriority ? "failover" : "ddns-update",
            successMessage: "DDNS 已切换",
            currentMessage: "DDNS 已是最新，解析记录已指向选中入口",
            suppressSwitchNotify: true,
            beforeCommit: () => failoverAgentSelectionStillCurrent(group, null, firstMember),
          });
          if (committed === false) scheduleForwardGroupFailover([Number(group.id)]);
        } else if (agentFailurePending) {
          await updateForwardGroupRuntimeIfChanged(db, group, {
            lastStatus: "unknown",
            lastMessage: "活动 Agent 已离线，等待故障转移观察时间",
          });
        } else if (pendingChinaHealth) {
          await updateForwardGroupRuntimeIfChanged(db, group, {
            lastStatus: "unknown",
            lastMessage: "等待国内健康度检测结果；暂不变更现有 DDNS 解析",
          });
        } else {
          await preserveForwardGroupDdns(group, ddnsSettings, options, `没有在线且具备${recordTypeRequirementLabel(recordType)}的成员`);
        }
        continue;
      }
      await updateForwardGroupRuntimeIfChanged(db, group, {
        activeMemberId: Number(firstMember?.id || 0) || null,
        lastDdnsValue: firstValue || null,
        lastStatus: agentFailurePending ? "unknown" : firstValue ? "healthy" : "unknown",
        lastMessage: group.domain
          ? `当前还没有转发规则使用这个组；${firstValue ? `建议入口 ${firstValue}` : `没有可用${recordTypeRequirementLabel(recordType)}。`}`
          : "当前还没有转发规则使用这个组。",
      });
      continue;
    }

    if (!options.skipRuleSync) await syncForwardGroupRules(Number(group.id), { preserveRuntime: true });
    // Do not evaluate a half-published template or consume its pending marker
    // using a snapshot taken before the edit. Release before any DDNS I/O.
    const evaluated = await withKeyedTaskLock(`forward-group-sync:${Number(group.id)}`, async () => {
      const currentTemplates = await getForwardGroupTemplateRules(Number(group.id));
      const children = (await getForwardGroupChildRules(Number(group.id)) as any[])
        .filter((rule) => !dbBool(rule.pendingDelete));
      const enabledTemplateIds = new Set((currentTemplates as any[]).filter((rule) => dbBool(rule.isEnabled)).map((rule) => Number(rule.id)));
      const probeRuleIds = children.filter((rule) => enabledTemplateIds.has(Number(rule.forwardGroupRuleId))).map((rule) => Number(rule.id));
      const probes = new Map((await queryLatestHistoryRows("tcping_stats", "ruleId", probeRuleIds, { orderByTime: true }))
        .map((row) => [Number(row.ruleId), row]));
      const results = [];
      for (const member of members) results.push(await evaluateMemberHealth(member, group, { children, enabledTemplateIds, probes }));
      return results;
    });

    const healthWindowRecheckAt = nextForwardGroupHealthRecheckAt({
      members: evaluated,
      failoverMs: forwardGroupFailoverDelayMs(group),
      recoverMs: forwardGroupRecoverDelayMs(group),
    });
    const healthRecheckAt = healthWindowRecheckAt && chinaHealthExpiryAt
      ? Math.min(healthWindowRecheckAt, chinaHealthExpiryAt)
      : healthWindowRecheckAt ?? chinaHealthExpiryAt;
    const probeExpiryAt = evaluated
      .map((member: any) => Number(member.nextProbeExpiryAt || 0))
      .filter((value: number) => value > Date.now())
      .sort((left: number, right: number) => left - right)[0] ?? null;
    getForwardGroupFailoverRuntime().forwardGroupHealthRechecks.replace(Number(group.id), healthRecheckAt && probeExpiryAt
      ? Math.min(healthRecheckAt, probeExpiryAt)
      : healthRecheckAt ?? probeExpiryAt);

    if (!group.domain) {
      const anyHealthy = evaluated.some((member) => member.healthy);
      const anyPending = evaluated.some((member) => member.healthPending);
      await updateForwardGroupRuntimeIfChanged(db, group, {
        lastStatus: anyHealthy ? "healthy" : anyPending ? "unknown" : "down",
        lastMessage: anyPending
          ? "等待国内健康度检测结果；未配置 DDNS 域名，仅更新成员健康状态。"
          : "未配置 DDNS 域名，仅更新成员健康状态。",
      });
      continue;
    }

    const active = evaluated.find((m) => Number(m.id) === Number(group.activeMemberId));
    // `members` is normally loaded in priority order, but keep the selection
    // explicit here. A failover may pass through several members; when a
    // higher-priority member recovers, it must win over the currently active
    // lower-priority member regardless of how the evaluation array was built.
    const healthyMembers = evaluated
      .filter((member) => member.healthy)
      .sort((left, right) => {
        const priorityDelta = Number(left.priority) - Number(right.priority);
        return priorityDelta || Number(left.id) - Number(right.id);
      });
    const firstHealthy = healthyMembers[0];
    const anyPending = evaluated.some((member) => member.healthPending);
    const publishedAddress = String(group.lastDdnsValue || "").trim();
    if ((active?.healthPending && publishedAddress) || (!active && !firstHealthy && anyPending)) {
      // A pending probe can delay selection, but an address retired by a
      // topology or IP change must be reconciled immediately.
      if (publishedAddress && await forwardGroupDdnsFallbackValue(group, recordType) !== publishedAddress) {
        await preserveForwardGroupDdns(group, ddnsSettings, { ...options, forceSync: true }, "等待成员健康确认，旧解析地址已失效");
        continue;
      }
      await updateForwardGroupRuntimeIfChanged(db, group, {
        lastStatus: "unknown",
        lastMessage: "等待国内健康度检测结果；暂不变更现有 DDNS 解析",
      });
      continue;
    }
    const failbackCandidate = healthyMembers.find((member) => member.recoveredLongEnough);
    const shouldFailback = dbBool(group.autoFailback)
      && !!active
      && !!failbackCandidate
      && Number(failbackCandidate.priority) < Number(active.priority);
    const shouldFailover = !active || (!!active && !active.healthy && active.failedLongEnough);
    let next = active;
    let switchReason = "";
    let switchDetail = "";
    if (options.forcePriority) next = firstHealthy;
    else if (shouldFailback) {
      next = failbackCandidate;
      switchReason = "高优先级入口恢复，已自动回切";
      switchDetail = `恢复稳定时间已达到 ${Number(group.recoverSeconds || 120)} 秒`;
    } else if (shouldFailover) {
      next = firstHealthy;
      switchReason = active
        ? `${normalizeHealthReason(active.message)}导致切换`
        : "当前没有可用活动入口，已自动选择健康成员";
      switchDetail = active
        ? `原入口异常持续已达到 ${Number(group.failoverSeconds || 60)} 秒；检测结果：${normalizeHealthReason(active.message)}`
        : "未记录活动成员或活动成员已不存在";
    }

    if (!next) {
      if (!(await failoverAgentSelectionStillCurrent(group, active, next))) {
        scheduleForwardGroupFailover([Number(group.id)]);
        continue;
      }
      await preserveForwardGroupDdns(group, ddnsSettings, options, "没有可用于 DDNS 故障转移的健康成员");
      continue;
    }

    const value = await memberDdnsValue(next, recordType);
    if (!value) {
      const requirement = recordTypeRequirementLabel(recordType);
      await insertForwardGroupEvent(group.id, next.id, "ddns-error", `健康成员没有可用${requirement}。`);
      continue;
    }

    const committed = await syncSingleForwardGroupDdns(group, next, value, ddnsSettings, {
      forceSync: !!options.forceSync,
      eventType: "failover",
      successMessage: "DDNS 已切换",
      currentMessage: "DDNS 已是最新，解析记录已指向选中入口",
      suppressSwitchNotify: switchNotifySuppressed(options) || Number(group.activeMemberId || 0) === Number(next.id || 0),
      switchReason,
      switchDetail,
      previousMember: active || null,
      beforeCommit: () => failoverAgentSelectionStillCurrent(group, active, next),
    });
    if (committed === false) scheduleForwardGroupFailover([Number(group.id)]);
  }
}

export async function runForwardGroupFailoverByIds(groupIds: number[], options: ForwardGroupFailoverOptions = {}) {
  const ids = Array.from(new Set(groupIds
    .map((value) => Number(value || 0))
    .filter((value) => Number.isInteger(value) && value > 0)));
  if (ids.length === 0) return;

  const ddnsSettings = await getDdnsSettings();
  const failures: Array<{ groupId: number; error: unknown }> = [];
  for (const groupId of ids) {
    try {
      await withKeyedTaskLock(`forward-group-failover:${groupId}`, async () => {
        const group = await getForwardGroupById(groupId);
        if (!group) return;
        const context: ForwardGroupFailoverContext = {
          ddnsSettings,
          hostById: new Map(),
        };
        await runForwardGroupFailoverForGroups([group], options, context);
      });
    } catch (error) {
      failures.push({ groupId, error });
    }
  }
  if (failures.length > 0) throw new ForwardGroupEvaluationBatchError(failures);
}

export async function runForwardGroupFailover(groupId: number, options: ForwardGroupFailoverOptions = {}) {
  await runForwardGroupFailoverByIds([groupId], options);
}

export async function runForwardGroupFailoverSweep(options: ForwardGroupFailoverOptions = {}) {
  const db = await getDb();
  if (!db) return;
  const groups = await db
    .select({ id: forwardGroups.id })
    .from(forwardGroups)
    .where(and(
      eq(forwardGroups.isEnabled, true),
      or(
        isNull(forwardGroups.groupMode),
        notInArray(forwardGroups.groupMode, ["port", "chain", "exit"]),
      ),
    ))
    .orderBy(asc(forwardGroups.sortOrder), desc(forwardGroups.createdAt), desc(forwardGroups.id));
  await runForwardGroupFailoverByIds((groups as any[]).map((group: any) => Number(group.id || 0)), options);
}
