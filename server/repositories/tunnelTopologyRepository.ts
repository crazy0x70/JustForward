import { and, asc, eq, inArray } from "drizzle-orm";
import {
  tunnels,
  forwardRules,
  tunnelHops,
  tunnelExitNodes,
  InsertTunnelExitNode,
  forwardRuleTunnelExits,
  InsertForwardRuleTunnelExit,
} from "../../drizzle/schema";
import { executeRaw, getDatabaseKind, getDb, nowDate, withDatabaseTransaction } from "../dbRuntime";
import { quoteIdentifier } from "../dbCompat";
import { releaseHostPortReservations, type HostPortReservation } from "../portReservations";
import { getHostById } from "./hostRepository";
import { getForwardRulesByTunnel } from "./forwardRuleRepository";
import { rowBool as databaseBool, uniquePositiveIds } from "./repositoryUtils";
import { mapWithConcurrency } from "../asyncPool";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { normalizeExitGroupStrategy } from "../../shared/exitStrategy";
import { planExitGroupTunnelEndpoints, type ExitGroupTunnelMember } from "../tunnelExitStrategy";
import {
  getTunnelById,
  reserveTunnelExitPort,
  tunnelRuleNeedsExitPort,
  updateTunnel,
  usesSharedGostTunnelListener,
  usesSharedTunnelPrimaryListener,
} from "./tunnelRepository";

const isActiveGostRule = (r: any, defaultEnabled = false) =>
  !!r && !databaseBool(r.pendingDelete) && !databaseBool(r.isForwardGroupTemplate)
  && databaseBool(r.isEnabled, defaultEnabled) && String(r.forwardType || "").trim().toLowerCase() === "gost";

// ==================== Tunnel Hops & Exit Nodes ====================

export async function getTunnelHops(tunnelId: number) {
  const db = await getDb();
  return db ? db.select().from(tunnelHops).where(eq(tunnelHops.tunnelId, tunnelId)).orderBy(asc(tunnelHops.seq)) : [];
}

export async function getTunnelHopsByTunnelIds(tunnelIds: number[]) {
  const ids = uniquePositiveIds(tunnelIds);
  const db = ids.length > 0 ? await getDb() : null;
  return db ? db.select().from(tunnelHops).where(inArray(tunnelHops.tunnelId, ids)).orderBy(asc(tunnelHops.tunnelId), asc(tunnelHops.seq)) : [];
}

export async function getTunnelExitNodes(tunnelId: number) {
  const db = await getDb();
  return db ? db.select().from(tunnelExitNodes).where(eq(tunnelExitNodes.tunnelId, tunnelId)).orderBy(asc(tunnelExitNodes.seq)) : [];
}

export async function getTunnelExitNodesByTunnelIds(tunnelIds: number[]) {
  const ids = uniquePositiveIds(tunnelIds);
  const db = ids.length > 0 ? await getDb() : null;
  return db ? db.select().from(tunnelExitNodes).where(inArray(tunnelExitNodes.tunnelId, ids)).orderBy(asc(tunnelExitNodes.tunnelId), asc(tunnelExitNodes.seq)) : [];
}

export async function replaceTunnelExitNodes(tunnelId: number, nodes: Array<Omit<InsertTunnelExitNode, "id" | "tunnelId" | "createdAt" | "updatedAt">>) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    await db.delete(tunnelExitNodes).where(eq(tunnelExitNodes.tunnelId, tunnelId));
    for (const node of nodes) {
      await db.insert(tunnelExitNodes).values({
        tunnelId, seq: Number(node.seq), hostId: Number(node.hostId),
        listenPort: Number(node.listenPort), mimicPort: Number((node as any).mimicPort || 0),
        connectHost: node.connectHost ?? null, isEnabled: databaseBool(node.isEnabled, true),
      } as any);
    }
  });
}

export async function syncTunnelExitGroupEndpoints(tunnelInput: any, members: ExitGroupTunnelMember[], strategyInput: unknown) {
  const tunnelId = Number(tunnelInput?.id || 0);
  if (tunnelId <= 0) return { tunnel: tunnelInput, changed: false, previousHostIds: [], nextHostIds: [] };
  return withKeyedTaskLock(`tunnel:${tunnelId}`, async () => {
    const currentTunnel = await getTunnelById(tunnelId) as any;
    const database = currentTunnel ? await getDb() : null;
    if (!currentTunnel || !database) return { tunnel: currentTunnel || tunnelInput, changed: false, previousHostIds: [], nextHostIds: [] };

    const [existingNodes, existingHops] = await Promise.all([getTunnelExitNodes(tunnelId), getTunnelHops(tunnelId)]);
    const mappedRules = String(currentTunnel.mode || "").toLowerCase() === "justforward"
      ? []
      : await database.select().from(forwardRules).where(and(eq(forwardRules.tunnelId, tunnelId), eq(forwardRules.pendingDelete, false)));
    const existingRuleExitMappings = await getForwardRuleTunnelExitsByRuleIds((mappedRules as any[]).map((r) => Number(r.id || 0)));

    const ruleExitPortsByHostId = new Map<number, Map<number, number>>();
    for (const rule of mappedRules as any[]) {
      const ports = new Map<number, number>();
      if (Number(currentTunnel.exitHostId || 0) > 0 && Number(rule.tunnelExitPort || 0) > 0) {
        ports.set(Number(currentTunnel.exitHostId), Number(rule.tunnelExitPort));
      }
      ruleExitPortsByHostId.set(Number(rule.id), ports);
    }
    for (const m of existingRuleExitMappings as any[]) {
      const ruleId = Number(m.ruleId || 0), hostId = Number(m.exitHostId || 0), port = Number(m.tunnelExitPort || 0);
      if (ruleId <= 0 || hostId <= 0 || port <= 0) continue;
      let ports = ruleExitPortsByHostId.get(ruleId);
      if (!ports) ruleExitPortsByHostId.set(ruleId, (ports = new Map()));
      if (!ports.has(hostId)) ports.set(hostId, port);
    }

    const existingEndpoints = [
      {
        hostId: Number(currentTunnel.exitHostId || 0),
        listenPort: Number(currentTunnel.listenPort || 0),
        mimicPort: Number(currentTunnel.mimicPort || 0),
        connectHost: String(currentTunnel.connectHost || "").trim() || null,
      },
      ...(existingNodes as any[]),
    ];
    const planned = planExitGroupTunnelEndpoints(members, existingEndpoints);
    if (planned.length === 0) throw new Error("Enabled exit group must contain at least one enabled host");

    const heldReservations: HostPortReservation[] = [];
    const activeManagedRuleIds = (mappedRules as any[]).filter((r) => isActiveGostRule(r)).map((r) => Number(r.id || 0)).filter((id) => id > 0).sort((a, b) => a - b);
    const primaryManagedRuleId = usesSharedTunnelPrimaryListener(currentTunnel) ? (activeManagedRuleIds[0] || 0) : 0;
    const listenerSharingRuleIds = primaryManagedRuleId > 0 ? [primaryManagedRuleId] : [];
    const currentPrimaryHostId = Number(currentTunnel.exitHostId || 0);

    try {
      for (const [endpointIndex, endpoint] of planned.entries()) {
        const host = await getHostById(endpoint.hostId) as any;
        if (!host) throw new Error(`Exit Agent ${endpoint.hostId} does not exist`);
        const existingExtra = (existingNodes as any[]).find((n) => Number(n?.hostId || 0) === Number(endpoint.hostId));
        const port = Number(endpoint.listenPort || 0);
        const primaryRef = port > 0 ? { tunnelId, port, kind: "primary" as const, resourceId: tunnelId } : undefined;
        const extraRef = existingExtra && Number(existingExtra.id || 0) > 0 && port > 0
          ? { tunnelId, port, kind: "extra" as const, resourceId: Number(existingExtra.id) }
          : undefined;
        const sameTunnelResource = endpointIndex === 0
          ? (extraRef ?? primaryRef)
          : (endpoint.hostId === currentPrimaryHostId ? primaryRef : extraRef);
        const reservation = await reserveTunnelExitPort({
          hostId: endpoint.hostId, preferredStart: host.portRangeStart, preferredEnd: host.portRangeEnd,
          currentPort: endpoint.listenPort, excludeRuleIds: listenerSharingRuleIds,
          allowSameTunnelListener: endpointIndex === 0, sameTunnelResource, excludeTunnelId: tunnelId, protocol: "both",
        });
        if (!reservation) throw new Error(`Exit Agent ${host.name || endpoint.hostId} has no available tunnel port`);
        heldReservations.push(reservation);
        endpoint.listenPort = reservation.port;
      }

      const primary = planned[0];
      const nextNodes = planned.slice(1).map((e, i) => ({
        seq: i + 1, hostId: e.hostId, listenPort: e.listenPort, mimicPort: e.mimicPort, connectHost: e.connectHost, isEnabled: true,
      }));
      const strategy = normalizeExitGroupStrategy(strategyInput);
      const primaryHost = await getHostById(primary.hostId) as any;
      const privateAddress = String(primaryHost?.tunnelEntryIp || "").trim();
      const networkType = primary.connectHost && privateAddress && primary.connectHost === privateAddress ? "private" : "public";
      const previousHostIds = existingEndpoints.map((e) => Number(e.hostId || 0)).filter((id) => id > 0);
      const nextHostIds = planned.map((e) => e.hostId);
      const previousSignature = JSON.stringify(existingEndpoints.map((e) => ({
        hostId: Number(e.hostId || 0), listenPort: Number(e.listenPort || 0),
        mimicPort: Number(e.mimicPort || 0), connectHost: String(e.connectHost || "").trim() || null,
      })));
      const endpointsChanged = previousSignature !== JSON.stringify(planned);
      const loadBalanceChanged = databaseBool(currentTunnel.loadBalanceEnabled) !== (nextNodes.length > 0);
      const changed = endpointsChanged || String(currentTunnel.loadBalanceStrategy || "") !== strategy || loadBalanceChanged;
      const tunnelPatch = {
        exitHostId: primary.hostId, listenPort: primary.listenPort, mimicPort: primary.mimicPort,
        connectHost: primary.connectHost, networkType, loadBalanceEnabled: nextNodes.length > 0,
        loadBalanceStrategy: strategy, ...(changed ? { isRunning: false } : {}),
      };
      await updateTunnel(tunnelId, tunnelPatch as any);

      if (endpointsChanged && (existingHops as any[]).length >= 2) {
        const nextHops = (existingHops as any[]).map((h) => ({
          hostId: Number(h.hostId), listenPort: Number(h.listenPort), mimicPort: Number(h.mimicPort || 0),
          connectHost: String(h.connectHost || "").trim() || null,
        }));
        nextHops[nextHops.length - 1] = { hostId: primary.hostId, listenPort: primary.listenPort, mimicPort: primary.mimicPort, connectHost: primary.connectHost };
        await createTunnelHops(tunnelId, nextHops);
      }
      if (endpointsChanged) await replaceTunnelExitNodes(tunnelId, nextNodes);
      const refreshedTunnel = { ...currentTunnel, ...tunnelPatch };

      if (endpointsChanged && mappedRules.length > 0) {
        releaseHostPortReservations(heldReservations);
        heldReservations.length = 0;
        await mapWithConcurrency(mappedRules as any[], 8, async (rule) => {
          const ruleId = Number(rule.id || 0);
          if (usesSharedGostTunnelListener(refreshedTunnel)) {
            await reconcileForwardRuleTunnelExits(rule, refreshedTunnel);
            return;
          }
          const preferredPorts = ruleExitPortsByHostId.get(ruleId) || new Map<number, number>();
          const sharedPrimaryPort = primaryManagedRuleId === ruleId ? Number(primary.listenPort || 0) : 0;
          let primaryReservation: HostPortReservation | null = null;
          try {
            primaryReservation = await reserveTunnelExitPort({
              hostId: primary.hostId, preferredStart: primaryHost?.portRangeStart, preferredEnd: primaryHost?.portRangeEnd,
              currentPort: sharedPrimaryPort || Number(preferredPorts.get(primary.hostId) || 0),
              excludeRuleIds: [ruleId], allowSameTunnelListener: primaryManagedRuleId === ruleId, excludeTunnelId: tunnelId,
            });
            if (!primaryReservation) throw new Error(`Exit Agent ${primaryHost?.name || primary.hostId} has no available rule port`);
            const primaryRulePort = primaryReservation.port;
            preferredPorts.set(primary.hostId, primaryRulePort);
            await database.update(forwardRules).set({ tunnelExitPort: primaryRulePort, isRunning: false, updatedAt: nowDate() } as any).where(eq(forwardRules.id, ruleId));
            await reconcileForwardRuleTunnelExits({ ...rule, tunnelExitPort: primaryRulePort, isRunning: false }, refreshedTunnel, preferredPorts);
          } finally {
            primaryReservation?.release();
          }
        });
      } else if (endpointsChanged || loadBalanceChanged) {
        await reconcileTunnelRuleExitMappings(tunnelId);
      }
      return { tunnel: refreshedTunnel, changed, previousHostIds, nextHostIds };
    } finally {
      releaseHostPortReservations(heldReservations);
    }
  });
}

export async function clearTunnelExitNodes(tunnelId: number) {
  const db = await getDb();
  if (db) await db.delete(tunnelExitNodes).where(eq(tunnelExitNodes.tunnelId, tunnelId));
}

export async function getTunnelExitEndpoints(tunnel: any) {
  const primary = {
    seq: 0, exitNodeId: 0, hostId: Number(tunnel?.exitHostId || 0),
    listenPort: Number(tunnel?.listenPort || 0), mimicPort: Number(tunnel?.mimicPort || 0),
    connectHost: String(tunnel?.connectHost || "").trim() || null, primary: true, isEnabled: true,
  };
  const extras = await getTunnelExitNodes(Number(tunnel?.id || 0));
  return [
    primary,
    ...extras.map((n: any) => ({
      seq: Number(n.seq), exitNodeId: Number(n.id), hostId: Number(n.hostId),
      listenPort: Number(n.listenPort), mimicPort: Number(n.mimicPort || 0),
      connectHost: String(n.connectHost || "").trim() || null, primary: false, isEnabled: databaseBool(n.isEnabled, true),
    })),
  ].filter((e) => e.hostId > 0 && e.listenPort > 0 && e.isEnabled);
}

export async function getForwardRuleTunnelExits(ruleId: number) {
  const db = await getDb();
  return db ? db.select().from(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, ruleId)).orderBy(asc(forwardRuleTunnelExits.exitSeq)) : [];
}

export async function getForwardRuleTunnelExitsByRuleIds(ruleIds: number[]) {
  const ids = uniquePositiveIds(ruleIds);
  const db = ids.length > 0 ? await getDb() : null;
  return db ? db.select().from(forwardRuleTunnelExits).where(inArray(forwardRuleTunnelExits.ruleId, ids)).orderBy(asc(forwardRuleTunnelExits.ruleId), asc(forwardRuleTunnelExits.exitSeq)) : [];
}

export async function clearForwardRuleTunnelExits(ruleId: number) {
  const db = await getDb();
  if (db) await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, ruleId));
}

export async function clearForwardRuleTunnelExitsByTunnel(tunnelId: number) {
  const db = await getDb();
  if (db) await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.tunnelId, tunnelId));
}

export async function replaceForwardRuleTunnelExits(ruleId: number, rows: Array<Omit<InsertForwardRuleTunnelExit, "id" | "ruleId" | "createdAt" | "updatedAt">>) {
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, ruleId));
    const now = Math.floor(Date.now() / 1000);
    const q = quoteIdentifier;
    const isMysql = getDatabaseKind() === "mysql";
    const cols = ["ruleId", "tunnelId", "exitNodeId", "exitSeq", "exitHostId", "tunnelExitPort", "createdAt", "updatedAt"];
    const updateCols = ["tunnelId", "exitSeq", "exitHostId", "tunnelExitPort", "updatedAt"];
    const suffix = isMysql
      ? `ON DUPLICATE KEY UPDATE ${updateCols.map((c) => `${q(c)} = VALUES(${q(c)})`).join(", ")}`
      : `ON CONFLICT (${q("ruleId")}, ${q("exitNodeId")}) DO UPDATE SET ${updateCols.map((c) => `${q(c)} = excluded.${q(c)}`).join(", ")}`;
    const sqlStmt = `INSERT INTO ${q("forward_rule_tunnel_exits")} (${cols.map(q).join(", ")}) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ${suffix}`;
    for (const row of rows) {
      await executeRaw(sqlStmt, [ruleId, Number(row.tunnelId), Number(row.exitNodeId), Number(row.exitSeq), Number(row.exitHostId), Number(row.tunnelExitPort), now, now]);
    }
  });
}

async function setRuleTunnelExitPort(rule: any, ruleId: number, tunnelExitPort: number | null) {
  const db = await getDb();
  if (db) await db.update(forwardRules).set({ tunnelExitPort, isRunning: false, updatedAt: nowDate() } as any).where(eq(forwardRules.id, ruleId));
  rule.tunnelExitPort = tunnelExitPort;
  rule.isRunning = false;
}

export async function reconcileForwardRuleTunnelExits(rule: any, tunnel: any, preferredPortsByHostId: ReadonlyMap<number, number> = new Map()) {
  const ruleId = Number(rule?.id || 0), tunnelId = Number(tunnel?.id || rule?.tunnelId || 0);
  if (!ruleId || !tunnelId) return [];
  return withKeyedTaskLock(`rule-tunnel-exits:${ruleId}`, async () => {
    if (usesSharedGostTunnelListener(tunnel)) {
      const listenPort = Number(tunnel.listenPort || 0);
      if (listenPort <= 0) throw new Error("隧道缺少有效的出口中继端口");
      if (Number(rule.tunnelExitPort || 0) !== listenPort) await setRuleTunnelExitPort(rule, ruleId, listenPort);
      const endpoints = databaseBool(tunnel.loadBalanceEnabled) ? (await getTunnelExitEndpoints(tunnel)).filter((e) => !e.primary) : [];
      const nextRows = endpoints.map((e) => ({
        tunnelId, exitNodeId: Number(e.exitNodeId), exitSeq: Number(e.seq), exitHostId: Number(e.hostId), tunnelExitPort: Number(e.listenPort),
      }));
      const sig = (rows: any[]) => JSON.stringify(rows.map((r) => [Number(r.exitNodeId), Number(r.exitSeq), Number(r.exitHostId), Number(r.tunnelExitPort)]).sort((a, b) => a[0] - b[0]));
      if (sig(await getForwardRuleTunnelExits(ruleId)) !== sig(nextRows)) await replaceForwardRuleTunnelExits(ruleId, nextRows);
      return nextRows;
    }

    if (usesSharedTunnelPrimaryListener(tunnel)) {
      const candidates = ((await getForwardRulesByTunnel(tunnelId)) as any[]).filter((c) => isActiveGostRule(c));
      if (!candidates.some((c) => Number(c.id) === ruleId) && isActiveGostRule({ ...rule, forwardType: rule?.forwardType || "gost" }, true)) {
        candidates.push(rule);
      }
      const primaryRule = candidates.filter((c) => Number(c?.id || 0) > 0).sort((a, b) => Number(a.id) - Number(b.id))[0];
      const endpointListenPort = Number((tunnel as any)?.listenPort || 0);
      if (primaryRule && Number(primaryRule.id) === ruleId && endpointListenPort > 0 && Number(rule?.tunnelExitPort || 0) !== endpointListenPort) {
        await setRuleTunnelExitPort(rule, ruleId, endpointListenPort);
      }
    }

    if (!tunnelRuleNeedsExitPort(tunnel)) {
      if (Number(rule?.tunnelExitPort || 0) > 0) await setRuleTunnelExitPort(rule, ruleId, null);
      await clearForwardRuleTunnelExits(ruleId);
      return [];
    }

    const endpoints = (await getTunnelExitEndpoints(tunnel)).filter((e) => !e.primary);
    if (!databaseBool((tunnel as any).loadBalanceEnabled) || endpoints.length === 0) {
      await clearForwardRuleTunnelExits(ruleId);
      return [];
    }

    const existing = await getForwardRuleTunnelExits(ruleId) as any[];
    const existingByNodeId = new Map(existing.map((r) => [Number(r.exitNodeId), r]));
    const existingByHostId = new Map(existing.map((r) => [Number(r.exitHostId), r]));
    const existingBySeq = new Map(existing.map((r) => [Number(r.exitSeq), r]));
    const reservedPortsByHostId = new Map<number, number[]>();
    const reservedFor = (hostId: number) => {
      const ports = reservedPortsByHostId.get(hostId) || [];
      reservedPortsByHostId.set(hostId, ports);
      return ports;
    };
    const heldReservations: HostPortReservation[] = [];
    const nextRows: Array<Omit<InsertForwardRuleTunnelExit, "id" | "ruleId" | "createdAt" | "updatedAt">> = [];
    try {
      for (const endpoint of endpoints) {
        const hostId = Number(endpoint.hostId);
        const seqMatch = existingBySeq.get(Number(endpoint.seq));
        const existingRow = existingByNodeId.get(Number(endpoint.exitNodeId)) || existingByHostId.get(hostId) || (Number(seqMatch?.exitHostId) === hostId ? seqMatch : undefined);
        const exitHost = await getHostById(hostId) as any;
        const hostPorts = reservedFor(hostId);
        const res = await reserveTunnelExitPort({
          hostId, preferredStart: exitHost?.portRangeStart, preferredEnd: exitHost?.portRangeEnd,
          currentPort: Number(existingRow?.tunnelExitPort || preferredPortsByHostId.get(hostId) || 0),
          reservedPorts: hostPorts, excludeRuleIds: [ruleId], excludeTunnelId: tunnelId,
        });
        if (!res) throw new Error("出口 Agent 已无可用隧道端口");
        heldReservations.push(res);
        if (!hostPorts.includes(res.port)) hostPorts.push(res.port);
        nextRows.push({ tunnelId, exitNodeId: Number(endpoint.exitNodeId), exitSeq: Number(endpoint.seq), exitHostId: hostId, tunnelExitPort: res.port } as any);
      }
      await replaceForwardRuleTunnelExits(ruleId, nextRows);
      return nextRows;
    } finally {
      releaseHostPortReservations(heldReservations);
    }
  });
}

export async function reconcileTunnelRuleExitMappings(tunnelId: number) {
  const db = await getDb();
  const tunnel = db ? await getTunnelById(tunnelId) : null;
  if (!db || !tunnel) return;
  const rules = await db.select().from(forwardRules).where(and(eq(forwardRules.tunnelId, tunnelId), eq(forwardRules.pendingDelete, false)));
  await mapWithConcurrency(rules as any[], 12, (rule) => reconcileForwardRuleTunnelExits(rule, tunnel));
}

export async function createTunnelHops(tunnelId: number, hops: { hostId: number; listenPort: number; mimicPort?: number; connectHost?: string | null }[]) {
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db || hops.length === 0) return;
    await db.delete(tunnelHops).where(eq(tunnelHops.tunnelId, tunnelId));
    for (const [seq, hop] of hops.entries()) {
      await db.insert(tunnelHops).values({
        tunnelId, seq, hostId: hop.hostId, listenPort: hop.listenPort,
        mimicPort: Number(hop.mimicPort || 0), connectHost: hop.connectHost ?? null,
      });
    }
  });
}

export async function deleteTunnelHops(tunnelId: number) {
  const db = await getDb();
  if (db) await db.delete(tunnelHops).where(eq(tunnelHops.tunnelId, tunnelId));
}

export async function getTunnelsByHopHost(hostId: number) {
  const db = await getDb();
  if (!db) return [];
  const ids = uniquePositiveIds(((await db.select({ tunnelId: tunnelHops.tunnelId }).from(tunnelHops).where(eq(tunnelHops.hostId, hostId))) as any[]).map((r) => r.tunnelId));
  return ids.length > 0 ? db.select().from(tunnels).where(inArray(tunnels.id, ids)) : [];
}
