import { and, asc, desc, eq, isNull, notInArray, or } from "drizzle-orm";
import { forwardGroupMembers, forwardGroups } from "../../drizzle/schema";
import {
  normalizeForwardGroupRecordType,
  splitForwardGroupDdnsValues,
  type ForwardGroupRecordType,
} from "../../shared/forwardGroupDdns";
import { getDb, nowDate } from "../dbRuntime";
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
import { withKeyedTaskLock } from "../keyedTaskLock";
import { queryLatestHistoryRows } from "./latencyHistoryRepository";
import { getTrafficExcludedHostIds } from "../hostTrafficPolicy";
import {
  agentHealthSampleIsCurrent,
  dbBool,
  describeDdnsTarget,
  failoverAgentSelectionStillCurrent,
  firstAvailableResolvableMember,
  forwardGroupDdnsSelectionStillCurrent,
  forwardGroupFailoverDelayMs,
  forwardGroupRecoverDelayMs,
  freshForwardGroupRuleProbe,
  getForwardGroupById,
  getForwardGroupFailoverRuntime,
  groupModeOf,
  insertForwardGroupEvent,
  memberDdnsValue,
  recordTypeRequirementLabel,
  resolveMemberAgentLiveness,
  scheduleForwardGroupFailover,
  sortedMembers,
  syncForwardGroupRules,
  toDate,
  updateForwardGroupRuntimeIfChanged,
  type ForwardGroupFailoverOptions,
  type MemberAgentLiveness,
} from "./forwardGroupRepository";
import { uniquePositiveIds } from "./repositoryUtils";

const RULE_PROBE_FRESH_MS = FORWARD_GROUP_AGENT_HEALTH_FRESHNESS_TTL_MS;

type ForwardGroupRuleHealthSnapshot = {
  children: any[];
  enabledTemplateIds: Set<number>;
  probes: Map<number, any>;
};

const sameTime = (left: unknown, right: Date | null) => (toDate(left)?.getTime() ?? null) === (right?.getTime() ?? null);
const earliestFuture = (nowMs: number, ...values: Array<number | null | undefined>) =>
  values.filter((v): v is number => typeof v === "number" && v > nowMs).sort((a, b) => a - b)[0] ?? null;

async function evaluateMemberHealth(member: any, group: any, snapshot: ForwardGroupRuleHealthSnapshot) {
  const db = await getDb();
  const now = nowDate();
  const nowMs = now.getTime();
  const agentLiveness = await resolveMemberAgentLiveness(member, nowMs);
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
  const trackExpiry = (ts: number) => {
    nextProbeExpiryAt = nextProbeExpiryAt === null ? ts : Math.min(nextProbeExpiryAt, ts);
  };

  if (agentLiveness.trafficExcluded) {
    message = "主机流量达到故障转移阈值，已暂停组调度";
    agentFailureFinal = true;
    observedFailureSince = now;
  } else if (!dbBool(member?.isEnabled)) {
    message = "Member disabled";
  } else if (childRules.length === 0) {
    message = "No forwarding rule is using this group yet";
  } else {
    const activeChildRules = childRules.filter((rule) => snapshot.enabledTemplateIds.has(Number(rule.forwardGroupRuleId || 0)));
    if (activeChildRules.length === 0) {
      message = "No enabled forwarding rule is using this group member";
    } else if (!agentLiveness.available) {
      observedFailureSince = agentLiveness.failureSince || now;
      message = "Member Agent offline";
    } else {
      healthy = true;
      allRuleHealthAgentFinal = true;
      const latencies: number[] = [];
      const pendingSync = getForwardGroupFailoverRuntime().pendingRuleSync;
      for (const rule of activeChildRules) {
        if (!dbBool(rule.isEnabled) || dbBool(rule.pendingDelete)) {
          healthy = false;
          ruleFailure = true;
          message = "Member rule disabled";
          break;
        }
        const ruleId = Number(rule.id);
        const latestStat = snapshot.probes.get(ruleId);
        const syncSince = pendingSync.get(ruleId);
        if (syncSince !== undefined) {
          const probeIsNew = (toDate(latestStat?.recordedAt)?.getTime() ?? 0) >= syncSince;
          const reportedFailure = !!rule.runtimeDiagnostic || (probeIsNew && String(latestStat?.healthStatus) === "unhealthy");
          if ((!dbBool(rule.isRunning) || !probeIsNew) && !reportedFailure) {
            healthy = false;
            allRuleHealthAgentFinal = false;
            const expiresAt = syncSince + RULE_PROBE_FRESH_MS;
            if (nowMs < expiresAt) {
              agentHealthPending = true;
              trackExpiry(expiresAt);
              message = "Waiting for Agent rule sync and health result";
              continue;
            }
            ruleFailure = true;
            observedFailureSince = new Date(expiresAt);
            message = "Agent rule sync confirmation expired";
            break;
          }
          pendingSync.delete(ruleId);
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
            observedFailureSince = new Date(recordedAt.getTime() + RULE_PROBE_FRESH_MS);
            message = "Agent health result expired";
            break;
          }
          const waitingSince = toDate(member.lastCheckedAt) || toDate(group.updatedAt) || toDate(group.createdAt) || now;
          const expiresAt = waitingSince.getTime() + RULE_PROBE_FRESH_MS;
          if (nowMs >= expiresAt) {
            agentFailureFinal = true;
            ruleFailure = true;
            observedFailureSince = new Date(expiresAt);
            message = "Agent health result missing for 5 minutes";
            break;
          }
          agentHealthPending = true;
          trackExpiry(expiresAt);
          message = "Waiting for Agent health result";
          continue;
        }
        const recordedAt = toDate(stat.recordedAt);
        if (recordedAt) trackExpiry(recordedAt.getTime() + RULE_PROBE_FRESH_MS);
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
        if (agentHealthStatus !== "healthy") {
          allRuleHealthAgentFinal = false;
          if (dbBool(stat.isTimeout)) {
            healthy = false;
            ruleFailure = true;
            message = "Latency probe timeout";
            break;
          }
        }
        if (stat.latencyMs !== undefined && stat.latencyMs !== null) latencies.push(Number(stat.latencyMs));
      }
      if (healthy && dbBool(group.chinaHealthCheckEnabled)) {
        const chinaStatus = agentHealthSampleIsCurrent(agentLiveness, member.chinaHealthCheckedAt)
          ? forwardGroupChinaHealthStateAt(member, nowMs)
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
  let failureSince = healthy || healthPending ? null : (toDate(member.failureSince) || observedFailureSince || now);
  if (failureSince && observedFailureSince && observedFailureSince.getTime() < failureSince.getTime()) {
    failureSince = observedFailureSince;
  }
  const healthySince = healthy ? (toDate(member.healthySince) || now) : null;
  const nextHealthStatus = healthy ? "healthy" : healthPending ? "unknown" : "unhealthy";
  const lastCheckedAt = toDate(member.lastCheckedAt);
  const healthStateChanged = String(member.healthStatus || "unknown") !== nextHealthStatus
    || !sameTime(member.failureSince, failureSince)
    || !sameTime(member.healthySince, healthySince);
  const healthSnapshotDue = agentLiveness.available && (!lastCheckedAt || nowMs - lastCheckedAt.getTime() >= 5 * 60 * 1000);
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

  const failedLongEnough = agentFailureFinal || (!!failureSince && Date.now() - failureSince.getTime() >= forwardGroupFailoverDelayMs(group));
  const recoveredLongEnough = (healthy && allRuleHealthAgentFinal) || (!!healthySince && Date.now() - healthySince.getTime() >= forwardGroupRecoverDelayMs(group));
  return {
    ...member, healthy, healthPending, chinaHealthPending, latencyMs, message,
    failureSince, healthySince, failedLongEnough, recoveredLongEnough,
    nextProbeExpiryAt, agentLivenessSignature: agentLiveness.signature,
  };
}

async function forwardGroupDdnsFallbackValue(group: any, recordType: ForwardGroupRecordType) {
  const previousValues = new Set(splitForwardGroupDdnsValues(String(group?.lastDdnsValue || "")));
  const candidates: Array<{ value: string; available: boolean }> = [];
  for (const member of sortedMembers(group, true) as any[]) {
    const value = await memberDdnsValue(member, recordType).catch(() => "");
    if (!value) continue;
    const liveness = await resolveMemberAgentLiveness(member);
    if (liveness.trafficExcluded) continue;
    // Retain history only via a current enabled member's address.
    if (splitForwardGroupDdnsValues(value).some((address) => previousValues.has(address))) return value;
    candidates.push({ value, available: liveness.available });
  }
  return candidates.find((candidate) => candidate.available)?.value || candidates[0]?.value || "";
}

async function preserveForwardGroupDdns(group: any, reason: string) {
  const db = await getDb();
  const groupId = Number(group.id);
  const recordType = normalizeForwardGroupRecordType(group.recordType);
  const stillCurrent = async () => {
    if (await forwardGroupDdnsSelectionStillCurrent(group)) return true;
    scheduleForwardGroupFailover([groupId]);
    return false;
  };
  if (!(await stillCurrent())) return;
  const quotaExcluded = await getTrafficExcludedHostIds();
  const enabledMembers = sortedMembers(group, true);
  const quotaBlocked = await Promise.all(enabledMembers.map(async (m: any) => (await resolveMemberAgentLiveness(m)).trafficExcluded));
  if (quotaExcluded.size > 0 && quotaBlocked.some(Boolean)) {
    const allowedValues = new Set<string>();
    for (const [index, member] of enabledMembers.entries()) {
      if (!quotaBlocked[index]) {
        for (const value of splitForwardGroupDdnsValues(await memberDdnsValue(member, recordType))) allowedValues.add(value);
      }
    }
    const retainedValues = String(group.lastDdnsValue || "").split(",").map((v) => v.trim()).filter((v) => v && allowedValues.has(v));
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
  await updateForwardGroupRuntimeIfChanged(db, group, {
    lastDdnsValue: retainedValue || null,
    lastStatus: "down",
    lastMessage: retainedValue
      ? `${reason}；保留最后一条解析 ${retainedValue}，系统 DDNS 未启用`
      : `${reason}；无法确定保底地址，未修改解析`,
  });
}

async function syncEntryGroupDdns(group: any) {
  const db = await getDb();
  const members = sortedMembers(group, true) as any[];
  const recordType = normalizeForwardGroupRecordType(group.recordType);
  const previousValue = String(group.lastDdnsValue || "").trim();
  const previousValues = new Set(previousValue.split(",").map((v) => v.trim()).filter(Boolean));
  const values: string[] = [];
  const excluded: string[] = [];
  const healthWindows: any[] = [];
  const initialHealthSnapshot = new Map<number, string>();
  const initialAgentLivenessSnapshot = new Map<number, string>();
  const agentLivenessByMemberId = new Map<number, MemberAgentLiveness>();
  const pendingHealthExpiryCandidates: number[] = [];
  let activeMemberId: number | null = null;
  const chinaHealthEnabled = dbBool(group.chinaHealthCheckEnabled);
  const nowMs = Date.now();
  const healthNow = new Date(nowMs);
  const failoverMs = forwardGroupFailoverDelayMs(group);
  const recoverMs = forwardGroupRecoverDelayMs(group);
  let pendingAgentHealth = false;
  let trafficExcludedMemberCount = 0;

  const includeMember = (member: any, value: string) => {
    for (const address of splitForwardGroupDdnsValues(value)) {
      if (!values.includes(address)) values.push(address);
    }
    if (!activeMemberId) activeMemberId = Number(member.id || 0) || null;
  };

  for (const member of members) {
    if (member.memberType !== "host") continue;
    const value = await memberDdnsValue(member, recordType).catch(() => "");
    if (!value) continue;
    const previouslyIncluded = splitForwardGroupDdnsValues(value).some((addr) => previousValues.has(addr));
    const liveness = await resolveMemberAgentLiveness(member, nowMs);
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
    initialHealthSnapshot.set(memberId, `${String(storedStatus || "unknown")}:${toDate(checkedAt)?.getTime() || 0}`);
    let observedFailureSince: Date | null = liveness.available ? null : (liveness.failureSince || healthNow);
    let healthStatus = !liveness.available
      ? "offline"
      : !agentHealthSampleIsCurrent(liveness, checkedAt)
        ? "pending"
        : chinaHealthEnabled
          ? forwardGroupChinaHealthStateAt(member, nowMs)
          : forwardGroupAgentHealthStateAt(member, nowMs);
    if (healthStatus === "pending" && (!toDate(checkedAt) || !agentHealthSampleIsCurrent(liveness, checkedAt))) {
      const waitingSince = liveness.lastOfflineAt
        ? new Date(liveness.lastOfflineAt)
        : toDate(member.updatedAt) || toDate(member.createdAt) || toDate(group.updatedAt) || toDate(group.createdAt) || healthNow;
      const expiresAt = waitingSince.getTime() + RULE_PROBE_FRESH_MS;
      if (nowMs >= expiresAt) {
        healthStatus = "stale";
        observedFailureSince = new Date(expiresAt);
      } else {
        pendingHealthExpiryCandidates.push(expiresAt);
      }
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
        const failureAt = observedAt.getTime() + (healthStatus === "stale" ? RULE_PROBE_FRESH_MS : 0);
        observedFailureSince = new Date(Math.min(nowMs, failureAt));
      }
    }
    const prevFailure = toDate(member.failureSince);
    const prevHealthy = toDate(member.healthySince);
    const wasUnhealthy = String(member.healthStatus || "unknown") === "unhealthy" || !!prevFailure;
    let failureSince: Date | null = null;
    let healthySince: Date | null = null;
    let failedLongEnough = false;
    let recoveredLongEnough = false;
    let include = false;
    if (healthy) {
      healthySince = prevHealthy || healthNow;
      recoveredLongEnough = nowMs - healthySince.getTime() >= recoverMs;
      include = previouslyIncluded || !wasUnhealthy || recoveredLongEnough;
    } else {
      failureSince = prevFailure || observedFailureSince || healthNow;
      if (observedFailureSince && observedFailureSince.getTime() < failureSince.getTime()) failureSince = observedFailureSince;
      failedLongEnough = nowMs - failureSince.getTime() >= failoverMs;
      include = previouslyIncluded && !failedLongEnough;
    }

    const nextHealthStatus = healthy ? "healthy" : "unhealthy";
    if (String(member.healthStatus || "unknown") !== nextHealthStatus
      || !sameTime(member.failureSince, failureSince)
      || !sameTime(member.healthySince, healthySince)) {
      await db.update(forwardGroupMembers).set({
        healthStatus: nextHealthStatus, failureSince, healthySince, updatedAt: healthNow,
      } as any).where(eq(forwardGroupMembers.id, member.id));
    }

    if (include) includeMember(member, value);
    else if (!excluded.includes(value)) excluded.push(value);
    healthWindows.push({ healthy, failureSince, healthySince, failedLongEnough, recoveredLongEnough });
    if (recordType === "CNAME" && include) break;
  }

  const healthWindowRecheckAt = nextForwardGroupHealthRecheckAt({ members: healthWindows, failoverMs, recoverMs, now: nowMs });
  const expiryEligibleMembers = members.filter((member: any) => {
    const liveness = agentLivenessByMemberId.get(Number(member.id));
    const checkedAt = chinaHealthEnabled ? member.chinaHealthCheckedAt : member.lastCheckedAt;
    return !!liveness?.available && agentHealthSampleIsCurrent(liveness, checkedAt);
  });
  const healthExpiryAt = chinaHealthEnabled
    ? nextForwardGroupChinaHealthExpiryAt({ enabled: true, members: expiryEligibleMembers, now: nowMs })
    : earliestFuture(nowMs, ...expiryEligibleMembers
      .filter((m: any) => forwardGroupAgentHealthStateAt(m, nowMs) === "healthy")
      .map((m: any) => (toDate(m.lastCheckedAt)?.getTime() || 0) + RULE_PROBE_FRESH_MS));
  getForwardGroupFailoverRuntime().forwardGroupHealthRechecks.replace(
    Number(group.id),
    earliestFuture(nowMs, healthWindowRecheckAt, healthExpiryAt, ...pendingHealthExpiryCandidates),
  );

  const agentSelectionStillCurrent = async () => {
    for (const member of members) {
      const initial = initialAgentLivenessSnapshot.get(Number(member.id));
      if (initial !== undefined && (await resolveMemberAgentLiveness(member)).signature !== initial) return false;
    }
    if (initialHealthSnapshot.size > 0) {
      const currentRows = await db.select({
        id: forwardGroupMembers.id,
        healthStatus: forwardGroupMembers.healthStatus,
        lastCheckedAt: forwardGroupMembers.lastCheckedAt,
        chinaHealthStatus: forwardGroupMembers.chinaHealthStatus,
        chinaHealthCheckedAt: forwardGroupMembers.chinaHealthCheckedAt,
      }).from(forwardGroupMembers).where(eq(forwardGroupMembers.groupId, Number(group.id)));
      let seen = 0;
      for (const member of currentRows as any[]) {
        const initial = initialHealthSnapshot.get(Number(member.id));
        if (initial === undefined) continue;
        seen += 1;
        const status = chinaHealthEnabled ? member.chinaHealthStatus : member.healthStatus;
        const checkedAt = chinaHealthEnabled ? member.chinaHealthCheckedAt : member.lastCheckedAt;
        if (`${String(status || "unknown")}:${toDate(checkedAt)?.getTime() || 0}` !== initial) return false;
      }
      if (seen !== initialHealthSnapshot.size) return false;
    }
    return true;
  };

  const joined = values.join(",");
  const excludedSuffix = excluded.length > 0 ? `；已临时剔除 ${excluded.length} 个不健康入口` : "";
  if (trafficExcludedMemberCount === 0 && pendingAgentHealth && (values.length === 0 || joined === previousValue)) {
    await updateForwardGroupRuntimeIfChanged(db, group, {
      lastStatus: "unknown",
      lastMessage: "等待 Agent 健康度检测结果；暂不变更现有 DDNS 解析",
    });
    return;
  }
  if (!String(group.domain || "").trim()) {
    await updateForwardGroupRuntimeIfChanged(db, group, { lastStatus: "error", lastMessage: "入口组需要指定入口域名。" });
    return;
  }
  if (!(await agentSelectionStillCurrent())) {
    scheduleForwardGroupFailover([Number(group.id)]);
    return;
  }
  if (values.length === 0) {
    const requirement = recordTypeRequirementLabel(recordType);
    const reason = excluded.length > 0 ? `入口组没有健康的${requirement}` : `入口组没有可用${requirement}`;
    if (group.ddnsAutoResolveEnabled === false) {
      await updateForwardGroupRuntimeIfChanged(db, group, {
        activeMemberId: null, lastStatus: "down", lastMessage: `${reason}；自动解析已关闭，请手动清理解析`,
      });
    } else {
      await preserveForwardGroupDdns(group, reason);
    }
    return;
  }
  const autoResolveOff = group.ddnsAutoResolveEnabled === false;
  const changed = await updateForwardGroupRuntimeIfChanged(db, group, {
    activeMemberId,
    lastDdnsValue: joined,
    lastStatus: "healthy",
    lastMessage: autoResolveOff
      ? `自动解析已关闭；请手动将 ${String(group.domain || "-")} 解析到 ${values.join(", ")}${excludedSuffix}`
      : `系统 DDNS 未启用；建议入口 ${values.join(", ")}${excludedSuffix}`,
  });
  if (changed) {
    await insertForwardGroupEvent(
      group.id,
      null,
      "ddns-skip",
      `${autoResolveOff ? "入口组自动解析已关闭" : "入口组 DDNS 未启用"}；domain=${String(group.domain || "-")} values=${joined}${excludedSuffix}`,
    );
  }
}

async function markExitGroupReady(group: any) {
  const excluded = await getTrafficExcludedHostIds();
  const members = (sortedMembers(group, true) as any[]).filter((member) => !excluded.has(Number(member.hostId)));
  await updateForwardGroupRuntimeIfChanged(await getDb(), group, {
    activeMemberId: Number(members[0]?.id || 0) || null,
    lastStatus: members.length > 0 ? "healthy" : "down",
    lastMessage: members.length > 0 ? "出口组已保存，可在隧道中作为出口组选择。" : "出口组没有可用主机，超量成员已暂停参与。",
  });
}

async function syncSingleForwardGroupDdns(group: any, member: any, value: string, beforeCommit?: () => boolean | Promise<boolean>) {
  if (beforeCommit && !(await beforeCommit())) return false;
  const memberId = Number(member?.id || 0) || null;
  const changed = await updateForwardGroupRuntimeIfChanged(await getDb(), group, {
    activeMemberId: memberId,
    lastDdnsValue: value,
    lastStatus: "healthy",
    lastMessage: `系统 DDNS 未启用；建议入口 ${value}`,
  });
  if (changed) {
    await insertForwardGroupEvent(group.id, memberId, "ddns-skip", `系统 DDNS 未启用，解析记录未更新；${describeDdnsTarget(group, value, "disabled")}`);
  }
}

async function runForwardGroupFailoverForGroup(group: any, options: ForwardGroupFailoverOptions = {}) {
  if (!dbBool(group?.isEnabled)) return;
  const mode = groupModeOf(group);
  if (mode === "chain" || mode === "port") return;
  if (mode === "entry") {
    await syncEntryGroupDdns(group);
    return;
  }
  if (mode === "exit") {
    await markExitGroupReady(group);
    return;
  }

  const db = await getDb();
  const groupId = Number(group.id);
  const recordType = normalizeForwardGroupRecordType(group.recordType);
  const members = sortedMembers(group) as any[];
  if (members.length === 0) return;
  const chinaHealthExpiryAt = nextForwardGroupChinaHealthExpiryAt({
    enabled: dbBool(group.chinaHealthCheckEnabled),
    members,
  });
  const templates = await getForwardGroupTemplateRules(groupId);
  if (templates.length === 0) {
    const {
      member: firstMember, value: firstValue, pendingChinaHealth, agentFailurePending, agentLivenessRecheckAt,
    } = await firstAvailableResolvableMember(members, group, recordType);
    getForwardGroupFailoverRuntime().forwardGroupHealthRechecks.replace(
      groupId,
      earliestFuture(Date.now(), chinaHealthExpiryAt, agentLivenessRecheckAt),
    );
    if (group.domain) {
      if (firstMember && firstValue && !agentFailurePending) {
        const committed = await syncSingleForwardGroupDdns(
          group, firstMember, firstValue,
          () => failoverAgentSelectionStillCurrent(group, null, firstMember),
        );
        if (committed === false) scheduleForwardGroupFailover([groupId]);
      } else if (agentFailurePending) {
        await updateForwardGroupRuntimeIfChanged(db, group, {
          lastStatus: "unknown", lastMessage: "活动 Agent 已离线，等待故障转移观察时间",
        });
      } else if (pendingChinaHealth) {
        await updateForwardGroupRuntimeIfChanged(db, group, {
          lastStatus: "unknown", lastMessage: "等待国内健康度检测结果；暂不变更现有 DDNS 解析",
        });
      } else {
        await preserveForwardGroupDdns(group, `没有在线且具备${recordTypeRequirementLabel(recordType)}的成员`);
      }
      return;
    }
    await updateForwardGroupRuntimeIfChanged(db, group, {
      activeMemberId: Number(firstMember?.id || 0) || null,
      lastDdnsValue: firstValue || null,
      lastStatus: agentFailurePending ? "unknown" : firstValue ? "healthy" : "unknown",
      lastMessage: "当前还没有转发规则使用这个组。",
    });
    return;
  }

  if (!options.skipRuleSync) await syncForwardGroupRules(groupId, { preserveRuntime: true });
  // Evaluate inside the group sync lock so half-published edits are not observed,
  // then release the lock before any downstream state updates.
  const evaluated = await withKeyedTaskLock(`forward-group-sync:${groupId}`, async () => {
    const currentTemplates = await getForwardGroupTemplateRules(groupId);
    const children = (await getForwardGroupChildRules(groupId) as any[]).filter((rule) => !dbBool(rule.pendingDelete));
    const enabledTemplateIds = new Set((currentTemplates as any[]).filter((r) => dbBool(r.isEnabled)).map((r) => Number(r.id)));
    const probeRuleIds = children.filter((r) => enabledTemplateIds.has(Number(r.forwardGroupRuleId))).map((r) => Number(r.id));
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
  const probeExpiryAt = earliestFuture(Date.now(), ...evaluated.map((m: any) => Number(m.nextProbeExpiryAt || 0)));
  const recheckCandidates = [healthWindowRecheckAt, chinaHealthExpiryAt, probeExpiryAt].filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
  getForwardGroupFailoverRuntime().forwardGroupHealthRechecks.replace(
    groupId,
    recheckCandidates.length > 0 ? Math.min(...recheckCandidates) : null,
  );

  if (!group.domain) {
    const anyHealthy = evaluated.some((m) => m.healthy);
    const anyPending = evaluated.some((m) => m.healthPending);
    await updateForwardGroupRuntimeIfChanged(db, group, {
      lastStatus: anyHealthy ? "healthy" : anyPending ? "unknown" : "down",
      lastMessage: anyPending ? "等待国内健康度检测结果；未配置 DDNS 域名，仅更新成员健康状态。" : "未配置 DDNS 域名，仅更新成员健康状态。",
    });
    return;
  }

  const active = evaluated.find((m) => Number(m.id) === Number(group.activeMemberId));
  const healthyMembers = evaluated
    .filter((m) => m.healthy)
    .sort((a, b) => (Number(a.priority) - Number(b.priority)) || (Number(a.id) - Number(b.id)));
  const firstHealthy = healthyMembers[0];
  const anyPending = evaluated.some((m) => m.healthPending);
  const publishedAddress = String(group.lastDdnsValue || "").trim();
  if ((active?.healthPending && publishedAddress) || (!active && !firstHealthy && anyPending)) {
    if (publishedAddress && await forwardGroupDdnsFallbackValue(group, recordType) !== publishedAddress) {
      await preserveForwardGroupDdns(group, "等待成员健康确认，旧解析地址已失效");
      return;
    }
    await updateForwardGroupRuntimeIfChanged(db, group, {
      lastStatus: "unknown", lastMessage: "等待国内健康度检测结果；暂不变更现有 DDNS 解析",
    });
    return;
  }

  const failbackCandidate = healthyMembers.find((m) => m.recoveredLongEnough);
  const shouldFailback = dbBool(group.autoFailback) && !!active && !!failbackCandidate && Number(failbackCandidate.priority) < Number(active.priority);
  const shouldFailover = !active || (!active.healthy && active.failedLongEnough);
  const next = options.forcePriority ? firstHealthy : shouldFailback ? failbackCandidate : shouldFailover ? firstHealthy : active;
  if (!next) {
    if (!(await failoverAgentSelectionStillCurrent(group, active, next))) {
      scheduleForwardGroupFailover([groupId]);
      return;
    }
    await preserveForwardGroupDdns(group, "没有可用于 DDNS 故障转移的健康成员");
    return;
  }

  const value = await memberDdnsValue(next, recordType);
  if (!value) {
    await insertForwardGroupEvent(groupId, next.id, "ddns-error", `健康成员没有可用${recordTypeRequirementLabel(recordType)}。`);
    return;
  }
  const committed = await syncSingleForwardGroupDdns(
    group, next, value,
    () => failoverAgentSelectionStillCurrent(group, active, next),
  );
  if (committed === false) scheduleForwardGroupFailover([groupId]);
}

export async function runForwardGroupFailoverByIds(groupIds: number[], options: ForwardGroupFailoverOptions = {}) {
  const ids = uniquePositiveIds(groupIds);
  if (ids.length === 0) return;
  const failures: Array<{ groupId: number; error: unknown }> = [];
  for (const groupId of ids) {
    try {
      await withKeyedTaskLock(`forward-group-failover:${groupId}`, async () => {
        const group = await getForwardGroupById(groupId);
        if (group) await runForwardGroupFailoverForGroup(group, options);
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
      or(isNull(forwardGroups.groupMode), notInArray(forwardGroups.groupMode, ["port", "chain", "exit"])),
    ))
    .orderBy(asc(forwardGroups.sortOrder), desc(forwardGroups.createdAt), desc(forwardGroups.id));
  await runForwardGroupFailoverByIds((groups as any[]).map((g) => Number(g.id || 0)), options);
}
