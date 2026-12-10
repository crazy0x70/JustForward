import { eq, inArray } from "drizzle-orm";
import {
  forwardGroups, forwardGroupMembers, hosts, tunnelExitNodes, tunnelHops, tunnels,
  users, userForwardGroupPermissions, userHostPermissions, userTunnelPermissions,
} from "../drizzle/schema";
import { getDb, registerDatabaseCloseHook } from "./dbRuntime";
import { applyRuleLimitsForRuntime } from "./ruleLimits";
import { createQueryCache } from "./queryCache";
import { inChunks, rowBool, uniquePositiveIds } from "./repositories/repositoryUtils";

export type LinkAccessScope = {
  hostIds: Set<number>;
  tunnelIds: Set<number>;
  groupIds: Set<number>;
  useHostIds?: Set<number>;
  useTunnelIds?: Set<number>;
  useGroupIds?: Set<number>;
  groupHostIds?: Map<number, Set<number>>;
  groupTunnelIds?: Map<number, Set<number>>;
};

type LinkAccessClosureInput = {
  hostIds?: Iterable<unknown>; tunnelIds?: Iterable<unknown>; groupIds?: Iterable<unknown>;
  groups?: Iterable<any>; members?: Iterable<any>; tunnels?: Iterable<any>;
  tunnelHops?: Iterable<any>; tunnelExitNodes?: Iterable<any>;
};

const linkAccessQueryCache = createQueryCache(500);
const positiveId = (v: unknown) => { const id = Number(v || 0); return Number.isInteger(id) && id > 0 ? id : 0; };
const dbBool = (v: unknown, fallback = false) => (v === undefined || v === null || v === "" ? fallback : rowBool(v));

export function expandLinkAccessScope(input: LinkAccessClosureInput): LinkAccessScope {
  const toSet = (values?: Iterable<unknown>) => new Set(uniquePositiveIds(Array.from(values || [])));
  const hostIds = toSet(input.hostIds);
  const tunnelIds = toSet(input.tunnelIds);
  const groupIds = toSet(input.groupIds);
  const directTunnelIds = new Set(tunnelIds);
  const useHostIds = new Set(hostIds), useTunnelIds = new Set(tunnelIds), useGroupIds = new Set(groupIds);
  const groupHostIds = new Map<number, Set<number>>();
  const groupTunnelIds = new Map<number, Set<number>>();

  const groupsById = new Map<number, any>();
  for (const g of input.groups || []) { const id = positiveId(g?.id); if (id) groupsById.set(id, g); }
  const membersByGroupId = new Map<number, any[]>();
  for (const m of input.members || []) {
    const gid = positiveId(m?.groupId);
    if (!gid) continue;
    let list = membersByGroupId.get(gid);
    if (!list) { list = []; membersByGroupId.set(gid, list); }
    list.push(m);
  }
  const tunnelsById = new Map<number, any>();
  for (const t of input.tunnels || []) { const id = positiveId(t?.id); if (id) tunnelsById.set(id, t); }

  const tunnelHostIdsByTunnel = new Map<number, Set<number>>();
  const addTunnelHost = (tidVal: unknown, hidVal: unknown) => {
    const tid = positiveId(tidVal), hid = positiveId(hidVal);
    if (!tid || !hid) return;
    let set = tunnelHostIdsByTunnel.get(tid);
    if (!set) { set = new Set<number>(); tunnelHostIdsByTunnel.set(tid, set); }
    set.add(hid);
  };
  for (const t of tunnelsById.values()) { addTunnelHost(t.id, t.entryHostId); addTunnelHost(t.id, t.exitHostId); }
  for (const hop of input.tunnelHops || []) addTunnelHost(hop?.tunnelId, hop?.hostId);
  for (const exit of input.tunnelExitNodes || []) {
    if (exit?.isEnabled === undefined || dbBool(exit.isEnabled, true)) addTunnelHost(exit?.tunnelId, exit?.hostId);
  }

  const pendingGroups = Array.from(groupIds), pendingTunnels = Array.from(tunnelIds);
  const visitedGroups = new Set<number>(), visitedTunnels = new Set<number>();
  let gi = 0, ti = 0;
  while (gi < pendingGroups.length || ti < pendingTunnels.length) {
    while (gi < pendingGroups.length) {
      const groupId = positiveId(pendingGroups[gi++]);
      if (!groupId || visitedGroups.has(groupId)) continue;
      visitedGroups.add(groupId);
      const gHosts = groupHostIds.get(groupId) || new Set<number>();
      const gTunnels = groupTunnelIds.get(groupId) || new Set<number>();
      groupHostIds.set(groupId, gHosts);
      groupTunnelIds.set(groupId, gTunnels);
      const entryGroupId = positiveId(groupsById.get(groupId)?.entryGroupId);
      if (entryGroupId && !groupIds.has(entryGroupId)) { groupIds.add(entryGroupId); pendingGroups.push(entryGroupId); }
      for (const m of membersByGroupId.get(groupId) || []) {
        if (m?.isEnabled !== undefined && !dbBool(m.isEnabled, true)) continue;
        if (m?.memberType === "tunnel") {
          const tid = positiveId(m?.tunnelId);
          if (!tid || !tunnelsById.has(tid)) continue;
          gTunnels.add(tid);
          if (!visitedTunnels.has(tid)) pendingTunnels.push(tid);
          for (const hid of tunnelHostIdsByTunnel.get(tid) || []) gHosts.add(hid);
        } else {
          const hid = positiveId(m?.hostId);
          if (hid) gHosts.add(hid);
        }
      }
    }
    while (ti < pendingTunnels.length) {
      const tid = positiveId(pendingTunnels[ti++]);
      if (!tid || visitedTunnels.has(tid)) continue;
      visitedTunnels.add(tid);
      if (directTunnelIds.has(tid)) for (const hid of tunnelHostIdsByTunnel.get(tid) || []) hostIds.add(hid);
      const tunnel = tunnelsById.get(tid);
      for (const related of [tunnel?.entryGroupId, tunnel?.exitGroupId]) {
        const gid = positiveId(related);
        if (gid && !groupIds.has(gid)) { groupIds.add(gid); pendingGroups.push(gid); }
      }
    }
  }
  return { hostIds, tunnelIds, groupIds, useHostIds, useTunnelIds, useGroupIds, groupHostIds, groupTunnelIds };
}

async function loadLinkAccessScope(userId: number): Promise<LinkAccessScope> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [ownedHosts, ownedTunnels, ownedGroups, hostPerms, tunnelPerms, groupPerms] = await Promise.all([
    db.select({ id: hosts.id }).from(hosts).where(eq(hosts.userId, userId)),
    db.select({ id: tunnels.id }).from(tunnels).where(eq(tunnels.userId, userId)),
    db.select({ id: forwardGroups.id }).from(forwardGroups).where(eq(forwardGroups.userId, userId)),
    db.select({ id: userHostPermissions.hostId }).from(userHostPermissions).where(eq(userHostPermissions.userId, userId)),
    db.select({ id: userTunnelPermissions.tunnelId }).from(userTunnelPermissions).where(eq(userTunnelPermissions.userId, userId)),
    db.select({ id: userForwardGroupPermissions.forwardGroupId }).from(userForwardGroupPermissions).where(eq(userForwardGroupPermissions.userId, userId)),
  ]);
  const pendingGroups = new Set(uniquePositiveIds([...ownedGroups, ...groupPerms].map((r: any) => r.id)));
  const pendingTunnels = new Set(uniquePositiveIds([...ownedTunnels, ...tunnelPerms].map((r: any) => r.id)));
  const seenGroups = new Set<number>(), seenTunnels = new Set<number>(), reverseTunnelIds = new Set<number>();
  const topologyGroups: any[] = [], topologyMembers: any[] = [], topologyTunnels: any[] = [];
  const inBatches = async (ids: number[], load: (batch: number[]) => PromiseLike<any[]>) => {
    const rows: any[] = [];
    for (const chunk of inChunks(ids, 300)) rows.push(...await load(chunk));
    return rows;
  };
  while (pendingGroups.size || pendingTunnels.size) {
    const groupIds = [...pendingGroups].filter((id) => !seenGroups.has(id));
    const tunnelIds = [...pendingTunnels].filter((id) => !seenTunnels.has(id));
    pendingGroups.clear(); pendingTunnels.clear();
    groupIds.forEach((id) => seenGroups.add(id));
    tunnelIds.forEach((id) => seenTunnels.add(id));
    const [groupRows, memberRows, tunnelRows] = await Promise.all([
      inBatches(groupIds, (b) => db.select({ id: forwardGroups.id, entryGroupId: forwardGroups.entryGroupId }).from(forwardGroups).where(inArray(forwardGroups.id, b))),
      inBatches(groupIds, (b) => db.select({ groupId: forwardGroupMembers.groupId, memberType: forwardGroupMembers.memberType, hostId: forwardGroupMembers.hostId, tunnelId: forwardGroupMembers.tunnelId, isEnabled: forwardGroupMembers.isEnabled }).from(forwardGroupMembers).where(inArray(forwardGroupMembers.groupId, b))),
      inBatches(tunnelIds, (b) => db.select({ id: tunnels.id, entryHostId: tunnels.entryHostId, exitHostId: tunnels.exitHostId, entryGroupId: tunnels.entryGroupId, exitGroupId: tunnels.exitGroupId, connectionDirection: tunnels.connectionDirection }).from(tunnels).where(inArray(tunnels.id, b))),
    ]);
    const forwardTunnels = tunnelRows.filter((r) => (r.connectionDirection === "reverse" ? (reverseTunnelIds.add(Number(r.id)), false) : true));
    topologyGroups.push(...groupRows); topologyMembers.push(...memberRows); topologyTunnels.push(...forwardTunnels);
    for (const r of groupRows) { const id = positiveId(r.entryGroupId); if (id && !seenGroups.has(id)) pendingGroups.add(id); }
    for (const r of memberRows) {
      const id = r.memberType === "tunnel" && dbBool(r.isEnabled, true) ? positiveId(r.tunnelId) : 0;
      if (id && !seenTunnels.has(id)) pendingTunnels.add(id);
    }
    for (const r of forwardTunnels) for (const v of [r.entryGroupId, r.exitGroupId]) {
      const id = positiveId(v);
      if (id && !seenGroups.has(id)) pendingGroups.add(id);
    }
  }
  const [topologyHops, topologyExits] = await Promise.all([
    inBatches([...seenTunnels], (b) => db.select({ tunnelId: tunnelHops.tunnelId, hostId: tunnelHops.hostId }).from(tunnelHops).where(inArray(tunnelHops.tunnelId, b))),
    inBatches([...seenTunnels], (b) => db.select({ tunnelId: tunnelExitNodes.tunnelId, hostId: tunnelExitNodes.hostId, isEnabled: tunnelExitNodes.isEnabled }).from(tunnelExitNodes).where(inArray(tunnelExitNodes.tunnelId, b))),
  ]);
  return expandLinkAccessScope({
    hostIds: [...ownedHosts, ...hostPerms].map((r: any) => r.id),
    tunnelIds: [...ownedTunnels, ...tunnelPerms].map((r: any) => r.id).filter((id) => !reverseTunnelIds.has(Number(id))),
    groupIds: [...ownedGroups, ...groupPerms].map((r: any) => r.id),
    groups: topologyGroups, members: topologyMembers, tunnels: topologyTunnels,
    tunnelHops: topologyHops, tunnelExitNodes: topologyExits,
  });
}

export function getLinkAccessScope(user: { id: number; role: string }): Promise<LinkAccessScope | null> {
  if (user.role === "admin") return Promise.resolve(null);
  return linkAccessQueryCache.get(`user:${Number(user.id)}`, { ttlMs: 1_000, staleMs: 0 }, () => loadLinkAccessScope(Number(user.id)));
}

export const clearLinkAccessScopeCache = () => { linkAccessQueryCache.clear(); };
registerDatabaseCloseHook(clearLinkAccessScopeCache);

export function canUseForwardRuleResource(rule: any, scope: LinkAccessScope | null) {
  if (!scope) return true;
  const groupId = positiveId(rule?.forwardGroupId);
  if (groupId > 0) return (scope.useGroupIds || scope.groupIds).has(groupId);
  const tunnelId = positiveId(rule?.tunnelId);
  if (tunnelId > 0) return (scope.useTunnelIds || scope.tunnelIds).has(tunnelId);
  const hostId = positiveId(rule?.hostId);
  return hostId > 0 && (scope.useHostIds || scope.hostIds).has(hostId);
}

export async function gateForwardRulesForRuntime<T extends Record<string, any>>(rules: T[]): Promise<T[]> {
  rules = await applyRuleLimitsForRuntime(rules);
  const userIds = uniquePositiveIds(rules.map((r) => r?.userId));
  if (userIds.length === 0) return rules;
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const userRows = await db.select({ id: users.id, role: users.role }).from(users).where(inArray(users.id, userIds));
  const roleByUserId = new Map((userRows as any[]).map((u) => [positiveId(u?.id), String(u?.role || "user")] as const));
  const scopeByUserId = new Map(await Promise.all(userIds.map(async (uid) => {
    const role = roleByUserId.get(uid);
    return [uid, role ? await getLinkAccessScope({ id: uid, role }) : undefined] as const;
  })));
  return rules.map((rule) => {
    const scope = scopeByUserId.get(positiveId(rule?.userId));
    return scope !== undefined && canUseForwardRuleResource(rule, scope) ? rule : { ...rule, isEnabled: false, resourceAccessDenied: true };
  });
}

const allowedHost = (scope: LinkAccessScope, hostId: unknown) => { const id = Number(hostId || 0); return id > 0 && scope.hostIds.has(id); };

function filterTunnelEndpointHost(host: any) {
  if (!host) return null;
  return {
    id: host.id, name: host.name, ip: host.ip, ipv4: host.ipv4, ipv6: host.ipv6,
    entryIp: host.entryIp, tunnelEntryIp: host.tunnelEntryIp,
    ddnsEnabled: !!host.ddnsEnabled, ddnsDomain: host.ddnsDomain ?? null,
    ddnsIpVersion: host.ddnsIpVersion ?? "ipv4", ddnsRecordType: host.ddnsRecordType ?? "A",
    geoCountryCode: host.geoCountryCode ?? null, geoCountryName: host.geoCountryName ?? null,
    geoRegion: host.geoRegion ?? null, geoEmoji: host.geoEmoji ?? null,
    isOnline: !!host.isOnline, lastHeartbeat: host.lastHeartbeat ?? null,
    portRangeStart: host.portRangeStart ?? null, portRangeEnd: host.portRangeEnd ?? null,
  };
}

function filterTunnelEndpointGroup(group: any, scope: LinkAccessScope) {
  const groupId = positiveId(group?.id);
  if (!groupId || !scope.groupIds.has(groupId)) return null;
  const visibleMemberIds = new Set(visibleForwardGroupMemberIds(group, scope));
  const groupHostIds = scope.groupHostIds?.get(groupId);
  return {
    id: group.id, name: group.name, groupMode: group.groupMode, exitStrategy: group.exitStrategy,
    domain: group.domain ?? null, recordType: group.recordType ?? "A", isEnabled: group.isEnabled !== false,
    lastStatus: group.lastStatus ?? null, chinaHealthCheckEnabled: !!group.chinaHealthCheckEnabled,
    members: (Array.isArray(group.members) ? group.members : [])
      .filter((m: any) => visibleMemberIds.has(Number(m?.id || 0)))
      .map((m: any) => {
        const hid = Number(m?.host?.id || m?.hostId || 0);
        return {
          id: m.id, groupId: m.groupId, memberType: m.memberType, hostId: m.hostId ?? null, tunnelId: m.tunnelId ?? null,
          priority: Number(m.priority || 0), isEnabled: m.isEnabled !== false, chinaHealthStatus: m.chinaHealthStatus ?? null,
          host: hid > 0 && (allowedHost(scope, hid) || !!groupHostIds?.has(hid)) ? filterTunnelEndpointHost(m.host) : null,
        };
      }),
  };
}

export function filterTunnelFieldsForUser(tunnel: any, scope: LinkAccessScope) {
  const {
    certPem, certKeyPem, secret, reverseCertPem, reverseKeyPem, entryGroup, exitGroup,
    lastTestMessage, latestLatencySeries, effectiveDialAddresses, ...rest
  } = tunnel || {};
  const rawHopIds = Array.isArray(rest.hopHostIds) ? rest.hopHostIds : [];
  const rawHopConnectHosts = Array.isArray(rest.hopConnectHosts) ? rest.hopConnectHosts : [];
  const visibleHopIndexes = rawHopIds.map((hid: unknown, i: number) => (allowedHost(scope, hid) ? i : -1)).filter((i: number) => i >= 0);
  const entryHostVisible = allowedHost(scope, rest.entryHostId);
  const exitHostVisible = allowedHost(scope, rest.exitHostId);
  const visibleEntryGroup = filterTunnelEndpointGroup(entryGroup, scope);
  const entryGroupHostIds = scope.groupHostIds?.get(Number(rest.entryGroupId || 0));
  const entryHostAllowed = (hid: unknown) => { const id = positiveId(hid); return id > 0 && (allowedHost(scope, id) || !!entryGroupHostIds?.has(id)); };
  const filterHosts = (arr: any, pred: (hid: unknown) => boolean) =>
    arr.filter((h: any) => pred(h?.id)).map(filterTunnelEndpointHost).filter(Boolean);

  return {
    ...rest,
    entryHostId: entryHostVisible ? rest.entryHostId : null,
    exitHostId: exitHostVisible ? rest.exitHostId : null,
    entryGroupId: scope.groupIds.has(Number(rest.entryGroupId || 0)) ? rest.entryGroupId : null,
    exitGroupId: scope.groupIds.has(Number(rest.exitGroupId || 0)) ? rest.exitGroupId : null,
    connectHost: exitHostVisible ? rest.connectHost ?? null : null,
    entryHost: entryHostVisible ? filterTunnelEndpointHost(rest.entryHost) : null,
    exitHost: exitHostVisible ? filterTunnelEndpointHost(rest.exitHost) : null,
    ...(Array.isArray(rest.entryHostIds) ? { entryHostIds: rest.entryHostIds.map(Number).filter(entryHostAllowed) } : {}),
    ...(Array.isArray(rest.entryHosts) ? { entryHosts: filterHosts(rest.entryHosts, entryHostAllowed) } : {}),
    ...(Array.isArray(rest.exitHostIds) ? { exitHostIds: rest.exitHostIds.map(Number).filter((id: number) => allowedHost(scope, id)) } : {}),
    ...(Array.isArray(rest.exitHosts) ? { exitHosts: filterHosts(rest.exitHosts, (id) => allowedHost(scope, id)) } : {}),
    ...(Array.isArray(effectiveDialAddresses) ? { effectiveDialAddresses: effectiveDialAddresses.filter((e: any) => allowedHost(scope, e?.hostId)) } : {}),
    ...(visibleEntryGroup ? { entryGroup: visibleEntryGroup } : {}),
    hopHostIds: visibleHopIndexes.map((i: number) => Number(rawHopIds[i])),
    hopConnectHosts: visibleHopIndexes.map((i: number) => rawHopConnectHosts[i] ?? null),
    hopHosts: filterHosts(Array.isArray(rest.hopHosts) ? rest.hopHosts : [], (id) => allowedHost(scope, id)),
    loadBalanceExits: (Array.isArray(rest.loadBalanceExits) ? rest.loadBalanceExits : [])
      .filter((e: any) => allowedHost(scope, e?.hostId))
      .map((e: any) => ({ ...e, host: allowedHost(scope, e?.hostId) ? filterTunnelEndpointHost(e?.host) : null })),
  };
}

export function visibleForwardGroupMemberIds(group: any, scope: LinkAccessScope | null) {
  const members = Array.isArray(group?.members) ? group.members : [];
  if (!scope) return members.map((m: any) => Number(m.id));
  const groupId = positiveId(group?.id);
  const groupHostIds = scope.groupHostIds?.get(groupId);
  const groupTunnelIds = scope.groupTunnelIds?.get(groupId);
  const allowedHosts = groupHostIds || groupTunnelIds ? groupHostIds : scope.hostIds;
  const allowedTunnels = groupHostIds || groupTunnelIds ? groupTunnelIds : scope.tunnelIds;
  return members
    .filter((m: any) => m?.memberType === "tunnel" ? !!allowedTunnels?.has(Number(m.tunnelId || 0)) : !!allowedHosts?.has(Number(m.hostId || 0)))
    .map((m: any) => Number(m.id));
}
