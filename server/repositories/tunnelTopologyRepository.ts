import { and, asc, eq, inArray, sql } from "drizzle-orm";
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

function databaseBool(value: unknown, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === true || value === 1) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

// ==================== Tunnel Hops (Multi-hop) ====================

export async function getTunnelHops(tunnelId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(tunnelHops).where(eq(tunnelHops.tunnelId, tunnelId)).orderBy(asc(tunnelHops.seq));
}

export async function getTunnelHopsByTunnelIds(tunnelIds: number[]) {
  const ids = Array.from(new Set(tunnelIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)));
  const db = await getDb();
  if (!db || ids.length === 0) return [];
  return db.select().from(tunnelHops).where(inArray(tunnelHops.tunnelId, ids)).orderBy(asc(tunnelHops.tunnelId), asc(tunnelHops.seq));
}

export async function getTunnelExitNodes(tunnelId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(tunnelExitNodes).where(eq(tunnelExitNodes.tunnelId, tunnelId)).orderBy(asc(tunnelExitNodes.seq));
}

export async function getTunnelExitNodesByTunnelIds(tunnelIds: number[]) {
  const ids = Array.from(new Set(tunnelIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)));
  const db = await getDb();
  if (!db || ids.length === 0) return [];
  return db.select().from(tunnelExitNodes).where(sql`${tunnelExitNodes.tunnelId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`).orderBy(asc(tunnelExitNodes.tunnelId), asc(tunnelExitNodes.seq));
}

export async function replaceTunnelExitNodes(tunnelId: number, nodes: Array<Omit<InsertTunnelExitNode, "id" | "tunnelId" | "createdAt" | "updatedAt">>) {
  return withDatabaseTransaction(async () => {
  const db = await getDb();
  if (!db) return;
  await db.delete(tunnelExitNodes).where(eq(tunnelExitNodes.tunnelId, tunnelId));
  for (const node of nodes) {
    await db.insert(tunnelExitNodes).values({
      tunnelId,
      seq: Number(node.seq),
      hostId: Number(node.hostId),
      listenPort: Number(node.listenPort),
      mimicPort: Number((node as any).mimicPort || 0),
      connectHost: node.connectHost ?? null,
      isEnabled: databaseBool(node.isEnabled, true),
    } as any);
  }
  });
}

export async function syncTunnelExitGroupEndpoints(
  tunnelInput: any,
  members: ExitGroupTunnelMember[],
  strategyInput: unknown,
) {
  const tunnelId = Number(tunnelInput?.id || 0);
  if (tunnelId <= 0) return { tunnel: tunnelInput, changed: false, previousHostIds: [], nextHostIds: [] };
  return withKeyedTaskLock(`tunnel:${tunnelId}`, async () => {
    const currentTunnel = await getTunnelById(tunnelId) as any;
    if (!currentTunnel) return { tunnel: tunnelInput, changed: false, previousHostIds: [], nextHostIds: [] };

    const [existingNodes, existingHops] = await Promise.all([
      getTunnelExitNodes(tunnelId),
      getTunnelHops(tunnelId),
    ]);
    const database = await getDb();
    if (!database) return { tunnel: currentTunnel, changed: false, previousHostIds: [], nextHostIds: [] };
    const mappedRules = String(currentTunnel.mode || "").toLowerCase() === "justforward"
      ? []
      : await database.select().from(forwardRules).where(and(
        eq(forwardRules.tunnelId, tunnelId),
        eq(forwardRules.pendingDelete, false),
      ));
    const existingRuleExitMappings = await getForwardRuleTunnelExitsByRuleIds(
      (mappedRules as any[]).map((rule) => Number(rule.id || 0)),
    );
    const ruleExitPortsByHostId = new Map<number, Map<number, number>>();
    for (const rule of mappedRules as any[]) {
      const portsByHostId = new Map<number, number>();
      const primaryPort = Number(rule.tunnelExitPort || 0);
      if (Number(currentTunnel.exitHostId || 0) > 0 && primaryPort > 0) {
        portsByHostId.set(Number(currentTunnel.exitHostId), primaryPort);
      }
      ruleExitPortsByHostId.set(Number(rule.id), portsByHostId);
    }
    for (const mapping of existingRuleExitMappings as any[]) {
      const ruleId = Number(mapping.ruleId || 0);
      const hostId = Number(mapping.exitHostId || 0);
      const port = Number(mapping.tunnelExitPort || 0);
      if (ruleId <= 0 || hostId <= 0 || port <= 0) continue;
      const portsByHostId = ruleExitPortsByHostId.get(ruleId) || new Map<number, number>();
      if (!portsByHostId.has(hostId)) portsByHostId.set(hostId, port);
      ruleExitPortsByHostId.set(ruleId, portsByHostId);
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
    // The Agent's lowest-id active GOST rule owns the shared tunnel listener.
    // Do not exclude every rule in the tunnel here: secondary GOST rules use
    // independent exit ports, and hiding them could cause a collision.
    const activeManagedRuleIds = (mappedRules as any[])
      .filter((rule) => (
        rule
        && !databaseBool(rule.pendingDelete)
        && !databaseBool(rule.isForwardGroupTemplate)
        && databaseBool(rule.isEnabled)
        && String(rule.forwardType || "").trim().toLowerCase() === "gost"
      ))
      .map((rule) => Number(rule.id || 0))
      .filter((id) => Number.isInteger(id) && id > 0)
      .sort((left, right) => left - right);
    const primaryManagedRuleId = usesSharedTunnelPrimaryListener(currentTunnel)
      ? (activeManagedRuleIds[0] || 0)
      : 0;
    const listenerSharingRuleIds = primaryManagedRuleId > 0 ? [primaryManagedRuleId] : [];
    try {
      for (let endpointIndex = 0; endpointIndex < planned.length; endpointIndex += 1) {
        const endpoint = planned[endpointIndex];
        const host = await getHostById(endpoint.hostId) as any;
        if (!host) throw new Error(`Exit Agent ${endpoint.hostId} does not exist`);
        const existingExtraNode = (existingNodes as any[]).find(
          (node) => Number(node?.hostId || 0) === Number(endpoint.hostId),
        );
        const existingEndpointPort = Number(endpoint.listenPort || 0);
        // The primary endpoint belongs to the tunnel row.  Extra endpoints
        // are separate tunnel_exit_nodes rows and may preserve only their own
        // exact row while it is being replaced.  Never let an extra/hop row
        // be hidden merely because it shares this tunnel id.
        const currentPrimaryHostId = Number(currentTunnel.exitHostId || 0);
        const sameTunnelResource = endpointIndex === 0
          ? (existingExtraNode && Number(existingExtraNode.id || 0) > 0 && existingEndpointPort > 0
            // An extra endpoint can be promoted to primary. It is about to be
            // removed/replaced, so its exact row may transfer the listener.
            ? {
              tunnelId: tunnelId,
              port: existingEndpointPort,
              kind: "extra" as const,
              resourceId: Number(existingExtraNode.id),
            }
            : (existingEndpointPort > 0
              ? { tunnelId: tunnelId, port: existingEndpointPort, kind: "primary" as const, resourceId: tunnelId }
              : undefined))
          : (endpoint.hostId === currentPrimaryHostId && existingEndpointPort > 0
            // Conversely, when the old primary is demoted to an extra
            // endpoint, its listener can transfer to the new extra row.
            ? { tunnelId: tunnelId, port: existingEndpointPort, kind: "primary" as const, resourceId: tunnelId }
            : (existingExtraNode && Number(existingExtraNode.id || 0) > 0 && existingEndpointPort > 0
              ? {
                tunnelId: tunnelId,
                port: existingEndpointPort,
                kind: "extra" as const,
                resourceId: Number(existingExtraNode.id),
              }
              : undefined));
        // Existing endpoint listeners are preferences, not an exemption from
        // the current Agent NAT policy.  Revalidate them on every group sync
        // so a host range change repairs stale high ports automatically.
        const reservation = await reserveTunnelExitPort({
          hostId: endpoint.hostId,
          preferredStart: host.portRangeStart,
          preferredEnd: host.portRangeEnd,
          currentPort: endpoint.listenPort,
          excludeRuleIds: listenerSharingRuleIds,
          allowSameTunnelListener: endpointIndex === 0,
          sameTunnelResource,
          excludeTunnelId: tunnelId,
          protocol: "both",
        });
        if (!reservation) throw new Error(`Exit Agent ${host.name || endpoint.hostId} has no available tunnel port`);
        heldReservations.push(reservation);
        endpoint.listenPort = reservation.port;
      }

      const primary = planned[0];
      const nextNodes = planned.slice(1).map((endpoint, index) => ({
        seq: index + 1,
        hostId: endpoint.hostId,
        listenPort: endpoint.listenPort,
        mimicPort: endpoint.mimicPort,
        connectHost: endpoint.connectHost,
        isEnabled: true,
      }));
      const strategy = normalizeExitGroupStrategy(strategyInput);
      const primaryHost = await getHostById(primary.hostId) as any;
      const privateAddress = String(primaryHost?.tunnelEntryIp || "").trim();
      const networkType = primary.connectHost && privateAddress && primary.connectHost === privateAddress ? "private" : "public";
      const previousHostIds = existingEndpoints
        .map((endpoint) => Number(endpoint.hostId || 0))
        .filter((hostId) => hostId > 0);
      const nextHostIds = planned.map((endpoint) => endpoint.hostId);
      const previousSignature = JSON.stringify(existingEndpoints.map((endpoint) => ({
        hostId: Number(endpoint.hostId || 0),
        listenPort: Number(endpoint.listenPort || 0),
        mimicPort: Number(endpoint.mimicPort || 0),
        connectHost: String(endpoint.connectHost || "").trim() || null,
      })));
      const nextSignature = JSON.stringify(planned);
      const endpointsChanged = previousSignature !== nextSignature;
      // Database adapters may return boolean columns as strings (notably
      // SQLite/JSON-backed legacy rows).  `!!"0"` is true, so normalize the
      // persisted value before deciding whether the runtime state changed.
      const loadBalanceChanged = databaseBool(currentTunnel.loadBalanceEnabled) !== (nextNodes.length > 0);
      const changed = endpointsChanged
        || String(currentTunnel.loadBalanceStrategy || "") !== strategy
        || loadBalanceChanged;

      await updateTunnel(tunnelId, {
        exitHostId: primary.hostId,
        listenPort: primary.listenPort,
        mimicPort: primary.mimicPort,
        connectHost: primary.connectHost,
        networkType,
        loadBalanceEnabled: nextNodes.length > 0,
        loadBalanceStrategy: strategy,
        ...(changed ? { isRunning: false } : {}),
      } as any);

      if (endpointsChanged && (existingHops as any[]).length >= 2) {
        const nextHops = (existingHops as any[]).map((hop) => ({
          hostId: Number(hop.hostId),
          listenPort: Number(hop.listenPort),
          mimicPort: Number(hop.mimicPort || 0),
          connectHost: String(hop.connectHost || "").trim() || null,
        }));
        nextHops[nextHops.length - 1] = {
          hostId: primary.hostId,
          listenPort: primary.listenPort,
          mimicPort: primary.mimicPort,
          connectHost: primary.connectHost,
        };
        await createTunnelHops(tunnelId, nextHops);
      }

      if (endpointsChanged) await replaceTunnelExitNodes(tunnelId, nextNodes);
      let refreshedTunnel = { ...currentTunnel,
        exitHostId: primary.hostId,
        listenPort: primary.listenPort,
        mimicPort: primary.mimicPort,
        connectHost: primary.connectHost,
        networkType,
        loadBalanceEnabled: nextNodes.length > 0,
        loadBalanceStrategy: strategy,
        ...(changed ? { isRunning: false } : {}),
      };
      if (endpointsChanged && mappedRules.length > 0) {
        // Endpoint reservations protect allocation while the tunnel and its
        // exit-node rows are being written.  Release them before allocating
        // rule-level exit ports: rules in this tunnel are allowed to reuse
        // the endpoint listener (especially the primary nginx/GOST rule),
        // and keeping the reservation would make reserveTunnelExitPort see
        // its own listener as an external conflict and move the rule to a
        // different port.  The persisted tunnel rows now provide the normal
        // conflict check for concurrent callers.
        releaseHostPortReservations(heldReservations);
        heldReservations.length = 0;
        await mapWithConcurrency(mappedRules as any[], 8, async (rule) => {
          const ruleId = Number(rule.id || 0);
          if (usesSharedGostTunnelListener(refreshedTunnel)) {
            await reconcileForwardRuleTunnelExits(rule, refreshedTunnel);
            return;
          }
          const preferredPorts = ruleExitPortsByHostId.get(ruleId) || new Map<number, number>();
          // The primary managed rule shares the tunnel listener. When an exit
          // group changes its primary host, prefer the newly planned listener
          // instead of allocating a second arbitrary port.
          const sharedPrimaryPort = primaryManagedRuleId === ruleId ? Number(primary.listenPort || 0) : 0;
          let primaryRulePort = sharedPrimaryPort || Number(preferredPorts.get(primary.hostId) || 0);
          let primaryReservation: HostPortReservation | null = null;
          try {
            primaryReservation = await reserveTunnelExitPort({
              hostId: primary.hostId,
              preferredStart: primaryHost?.portRangeStart,
              preferredEnd: primaryHost?.portRangeEnd,
              currentPort: primaryRulePort,
              excludeRuleIds: [ruleId],
              allowSameTunnelListener: primaryManagedRuleId === ruleId,
              excludeTunnelId: tunnelId,
            });
            if (!primaryReservation) throw new Error(`Exit Agent ${primaryHost?.name || primary.hostId} has no available rule port`);
            primaryRulePort = primaryReservation.port;
            preferredPorts.set(primary.hostId, primaryRulePort);
            await database.update(forwardRules).set({
              tunnelExitPort: primaryRulePort,
              isRunning: false,
              updatedAt: nowDate(),
            } as any).where(eq(forwardRules.id, ruleId));
            await reconcileForwardRuleTunnelExits(
              { ...rule, tunnelExitPort: primaryRulePort, isRunning: false },
              refreshedTunnel,
              preferredPorts,
            );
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
  if (!db) return;
  await db.delete(tunnelExitNodes).where(eq(tunnelExitNodes.tunnelId, tunnelId));
}

export async function getTunnelExitEndpoints(tunnel: any) {
  const primary = {
    seq: 0,
    exitNodeId: 0,
    hostId: Number(tunnel?.exitHostId || 0),
    listenPort: Number(tunnel?.listenPort || 0),
    mimicPort: Number(tunnel?.mimicPort || 0),
    connectHost: String(tunnel?.connectHost || "").trim() || null,
    primary: true,
    isEnabled: true,
  };
  const extras = await getTunnelExitNodes(Number(tunnel?.id || 0));
  return [
    primary,
    ...extras.map((node: any) => ({
      seq: Number(node.seq),
      exitNodeId: Number(node.id),
      hostId: Number(node.hostId),
      listenPort: Number(node.listenPort),
      mimicPort: Number(node.mimicPort || 0),
      connectHost: String(node.connectHost || "").trim() || null,
      primary: false,
      isEnabled: databaseBool(node.isEnabled, true),
    })),
  ].filter((endpoint) => endpoint.hostId > 0 && endpoint.listenPort > 0 && endpoint.isEnabled);
}

export async function getForwardRuleTunnelExits(ruleId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, ruleId)).orderBy(asc(forwardRuleTunnelExits.exitSeq));
}

export async function getForwardRuleTunnelExitsByRuleIds(ruleIds: number[]) {
  const ids = Array.from(new Set(ruleIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)));
  const db = await getDb();
  if (!db || ids.length === 0) return [];
  return db.select().from(forwardRuleTunnelExits).where(sql`${forwardRuleTunnelExits.ruleId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`).orderBy(asc(forwardRuleTunnelExits.ruleId), asc(forwardRuleTunnelExits.exitSeq));
}

export async function clearForwardRuleTunnelExits(ruleId: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, ruleId));
}

export async function clearForwardRuleTunnelExitsByTunnel(tunnelId: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.tunnelId, tunnelId));
}

export async function replaceForwardRuleTunnelExits(ruleId: number, rows: Array<Omit<InsertForwardRuleTunnelExit, "id" | "ruleId" | "createdAt" | "updatedAt">>) {
  await withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) return;
    await db.delete(forwardRuleTunnelExits).where(eq(forwardRuleTunnelExits.ruleId, ruleId));
    for (const row of rows) {
      await upsertForwardRuleTunnelExit({
        ruleId,
        tunnelId: Number(row.tunnelId),
        exitNodeId: Number(row.exitNodeId),
        exitSeq: Number(row.exitSeq),
        exitHostId: Number(row.exitHostId),
        tunnelExitPort: Number(row.tunnelExitPort),
      });
    }
  });
}

async function upsertForwardRuleTunnelExit(row: Omit<InsertForwardRuleTunnelExit, "id" | "createdAt" | "updatedAt">) {
  const now = Math.floor(Date.now() / 1000);
  const values = [
    Number(row.ruleId),
    Number(row.tunnelId),
    Number(row.exitNodeId),
    Number(row.exitSeq),
    Number(row.exitHostId),
    Number(row.tunnelExitPort),
    now,
    now,
  ];
  const q = quoteIdentifier;
  const table = q("forward_rule_tunnel_exits");
  const columns = [q("ruleId"), q("tunnelId"), q("exitNodeId"), q("exitSeq"), q("exitHostId"), q("tunnelExitPort"), q("createdAt"), q("updatedAt")].join(", ");
  const kind = getDatabaseKind();
  if (kind === "sqlite" || kind === "postgresql") {
    await executeRaw(
      `INSERT INTO ${table} (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (${q("ruleId")}, ${q("exitNodeId")}) DO UPDATE SET
         ${q("tunnelId")} = excluded.${q("tunnelId")},
         ${q("exitSeq")} = excluded.${q("exitSeq")},
         ${q("exitHostId")} = excluded.${q("exitHostId")},
         ${q("tunnelExitPort")} = excluded.${q("tunnelExitPort")},
         ${q("updatedAt")} = excluded.${q("updatedAt")}`,
      values,
    );
    return;
  }
  await executeRaw(
    `INSERT INTO ${table} (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       ${q("tunnelId")} = VALUES(${q("tunnelId")}),
       ${q("exitSeq")} = VALUES(${q("exitSeq")}),
       ${q("exitHostId")} = VALUES(${q("exitHostId")}),
       ${q("tunnelExitPort")} = VALUES(${q("tunnelExitPort")}),
       ${q("updatedAt")} = VALUES(${q("updatedAt")})`,
    values,
  );
}

export async function reconcileForwardRuleTunnelExits(
  rule: any,
  tunnel: any,
  preferredPortsByHostId: ReadonlyMap<number, number> = new Map(),
) {
  const ruleId = Number(rule?.id || 0);
  const tunnelId = Number(tunnel?.id || rule?.tunnelId || 0);
  if (!ruleId || !tunnelId) return [];
  return withKeyedTaskLock(`rule-tunnel-exits:${ruleId}`, async () => {
  if (usesSharedGostTunnelListener(tunnel)) {
    const listenPort = Number(tunnel.listenPort || 0);
    if (listenPort <= 0) throw new Error("隧道缺少有效的出口中继端口");
    if (Number(rule.tunnelExitPort || 0) !== listenPort) {
      const database = await getDb();
      if (database) await database.update(forwardRules).set({
        tunnelExitPort: listenPort, isRunning: false, updatedAt: nowDate(),
      } as any).where(eq(forwardRules.id, ruleId));
      rule.tunnelExitPort = listenPort;
      rule.isRunning = false;
    }
    const endpoints = databaseBool(tunnel.loadBalanceEnabled)
      ? (await getTunnelExitEndpoints(tunnel)).filter((endpoint) => !endpoint.primary) : [];
    const nextRows = endpoints.map((endpoint) => ({
      tunnelId, exitNodeId: Number(endpoint.exitNodeId), exitSeq: Number(endpoint.seq),
      exitHostId: Number(endpoint.hostId), tunnelExitPort: Number(endpoint.listenPort),
    }));
    const existing = await getForwardRuleTunnelExits(ruleId);
    const key = (rows: any[]) => JSON.stringify(rows.map((row) => [
      Number(row.exitNodeId), Number(row.exitSeq), Number(row.exitHostId), Number(row.tunnelExitPort),
    ]).sort((a, b) => a[0] - b[0]));
    if (key(existing) !== key(nextRows)) await replaceForwardRuleTunnelExits(ruleId, nextRows);
    return nextRows;
  }
  /*
   * Nginx Stream's lowest-id active rule is its primary route, so its
   * bookkeeping port must always follow the tunnel endpoint's listenPort.
   * Reconcile it here as well as secondary mappings so every call site shares
   * the same invariant.
   *
   * Values read from SQLite/MySQL are not guaranteed to have the same boolean
   * representation. Do not use a double-negation for active-rule selection:
   * strings such as "0" are truthy in JavaScript and would steal the primary
   * slot from a disabled rule.
   */
  if (usesSharedTunnelPrimaryListener(tunnel)) {
    const tunnelRules = await getForwardRulesByTunnel(tunnelId);
    const candidates = (tunnelRules as any[])
      .filter((candidate) => (
        candidate
        && !databaseBool(candidate.pendingDelete)
        && !databaseBool(candidate.isForwardGroupTemplate)
        && databaseBool(candidate.isEnabled)
        && String(candidate.forwardType || "").trim().toLowerCase() === "gost"
      ));
    // Include a freshly-created rule if a replica/read pool has not exposed
    // it yet, as long as its supplied runtime fields identify an active GOST.
    if (!candidates.some((candidate) => Number(candidate.id) === ruleId)
      && !databaseBool(rule?.pendingDelete)
      && !databaseBool(rule?.isForwardGroupTemplate)
      && databaseBool(rule?.isEnabled, true)
      && String(rule?.forwardType || "gost").trim().toLowerCase() === "gost") {
      candidates.push(rule);
    }
    const primaryRule = candidates
      .filter((candidate) => Number(candidate?.id || 0) > 0)
      .sort((left, right) => Number(left.id) - Number(right.id))[0];
    if (primaryRule && Number(primaryRule.id) === ruleId) {
      const endpointListenPort = Number((tunnel as any)?.listenPort || 0);
      if (endpointListenPort > 0 && Number(rule?.tunnelExitPort || 0) !== endpointListenPort) {
        const db = await getDb();
        if (db) {
          await db.update(forwardRules).set({
            tunnelExitPort: endpointListenPort,
            // Force the normal runtime refresh after repairing stale data.
            isRunning: false,
            updatedAt: nowDate(),
          } as any).where(eq(forwardRules.id, ruleId));
        }
        // Callers consume this object later in the same heartbeat.
        rule.tunnelExitPort = endpointListenPort;
        rule.isRunning = false;
      }
    }
  }
  if (!tunnelRuleNeedsExitPort(tunnel)) {
    // Clear legacy fields for transports without per-rule exit listeners.
    if (Number(rule?.tunnelExitPort || 0) > 0) {
      const db = await getDb();
      if (db) {
        await db.update(forwardRules).set({
          tunnelExitPort: null,
          isRunning: false,
          updatedAt: nowDate(),
        } as any).where(eq(forwardRules.id, ruleId));
      }
      rule.tunnelExitPort = null;
      rule.isRunning = false;
    }
    await clearForwardRuleTunnelExits(ruleId);
    return [];
  }
  const endpoints = (await getTunnelExitEndpoints(tunnel)).filter((endpoint) => !endpoint.primary);
  if (!databaseBool((tunnel as any).loadBalanceEnabled) || endpoints.length === 0) {
    await clearForwardRuleTunnelExits(ruleId);
    return [];
  }
  const existing = await getForwardRuleTunnelExits(ruleId);
  const existingByNodeId = new Map<number, any>();
  const existingByHostId = new Map<number, any>();
  const existingBySeq = new Map<number, any>();
  // Port numbers only conflict on the same Agent. Keeping one global list
  // would incorrectly make e.g. port 22600 on exit A block port 22600 on
  // independent exit B, and can report "no available port" when each host
  // has a single identical NAT slot.
  const reservedPortsByHostId = new Map<number, number[]>();
  const reservedPortsForHost = (hostId: number) => {
    const id = Number(hostId || 0);
    const ports = reservedPortsByHostId.get(id) || [];
    reservedPortsByHostId.set(id, ports);
    return ports;
  };
  const heldReservations: HostPortReservation[] = [];
  for (const row of existing as any[]) {
    existingByNodeId.set(Number(row.exitNodeId), row);
    existingByHostId.set(Number(row.exitHostId), row);
    existingBySeq.set(Number(row.exitSeq), row);
  }
  const nextRows: Array<Omit<InsertForwardRuleTunnelExit, "id" | "ruleId" | "createdAt" | "updatedAt">> = [];
  try {
  for (const endpoint of endpoints) {
    const nodeMatch = existingByNodeId.get(Number(endpoint.exitNodeId));
    const hostMatch = existingByHostId.get(Number(endpoint.hostId));
    const sequenceMatch = existingBySeq.get(Number(endpoint.seq));
    const existingRow = nodeMatch
      || hostMatch
      || (Number(sequenceMatch?.exitHostId) === Number(endpoint.hostId) ? sequenceMatch : undefined);
    const exitHost = await getHostById(Number(endpoint.hostId)) as any;
    const tunnelExitPortReservation = await reserveTunnelExitPort({
      hostId: Number(endpoint.hostId),
      preferredStart: exitHost?.portRangeStart,
      preferredEnd: exitHost?.portRangeEnd,
      currentPort: Number(existingRow?.tunnelExitPort || preferredPortsByHostId.get(Number(endpoint.hostId)) || 0),
      reservedPorts: reservedPortsForHost(Number(endpoint.hostId)),
      excludeRuleIds: [ruleId],
      excludeTunnelId: tunnelId,
    });
    if (!tunnelExitPortReservation) throw new Error("出口 Agent 已无可用隧道端口");
    heldReservations.push(tunnelExitPortReservation);
    const tunnelExitPort = tunnelExitPortReservation.port;
    const hostReservedPorts = reservedPortsForHost(Number(endpoint.hostId));
    if (!hostReservedPorts.includes(tunnelExitPort)) hostReservedPorts.push(tunnelExitPort);
    nextRows.push({
      tunnelId,
      exitNodeId: Number(endpoint.exitNodeId),
      exitSeq: Number(endpoint.seq),
      exitHostId: Number(endpoint.hostId),
      tunnelExitPort,
    } as any);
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
  if (!db) return;
  const tunnel = await getTunnelById(tunnelId);
  if (!tunnel) return;
  const rules = await db.select().from(forwardRules).where(and(
    eq(forwardRules.tunnelId, tunnelId),
    eq(forwardRules.pendingDelete, false),
  ));
  await mapWithConcurrency(rules as any[], 12, (rule) => reconcileForwardRuleTunnelExits(rule, tunnel));
}

export async function createTunnelHops(tunnelId: number, hops: { hostId: number; listenPort: number; mimicPort?: number; connectHost?: string | null }[]) {
  return withDatabaseTransaction(async () => {
  const db = await getDb();
  if (!db || hops.length === 0) return;
  // Delete existing hops first
  await db.delete(tunnelHops).where(eq(tunnelHops.tunnelId, tunnelId));
  // Insert new hops
  for (let i = 0; i < hops.length; i++) {
    await db.insert(tunnelHops).values({
      tunnelId,
      seq: i,
      hostId: hops[i].hostId,
      listenPort: hops[i].listenPort,
      mimicPort: Number(hops[i].mimicPort || 0),
      connectHost: hops[i].connectHost ?? null,
    });
  }
  });
}

export async function deleteTunnelHops(tunnelId: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(tunnelHops).where(eq(tunnelHops.tunnelId, tunnelId));
}

export async function getTunnelsByHopHost(hostId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select({ tunnelId: tunnelHops.tunnelId }).from(tunnelHops).where(eq(tunnelHops.hostId, hostId));
  const ids = Array.from(new Set(rows.map((r: any) => r.tunnelId)));
  if (ids.length === 0) return [];
  return db.select().from(tunnels).where(sql`${tunnels.id} IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)})`);
}

