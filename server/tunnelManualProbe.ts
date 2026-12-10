import { randomUUID } from "node:crypto";
import { tunnels } from "../drizzle/schema";
import { eq, and } from "drizzle-orm";
import { quoteIdentifier as q, boolLiteral } from "./dbCompat";
import { executeRaw, queryRaw, getDb, getDatabaseKind, rawAffectedRows, withDatabaseTransaction, nowDate } from "./dbRuntime";
import { createForwardTest } from "./repositories/forwardTestRepository";
import { insertTunnelLatencyStat } from "./repositories/metricsRepository";
import {
  aggregateManualTunnelProbes, isProbeRowPending, isProbeRowSettled, parseJsonObject,
  probeRowOutcomeMessage, resolveSegmentProbeMethod, structuredLinkTestMessage, tunnelProbeMethod,
} from "./linkTestMessages";
import { selectTunnelDialAddress, selectTunnelHopDialAddress } from "./tunnelAddressSelection";
import { isTunnelRelayFailover, tunnelRelayCandidates } from "../shared/tunnelRelay";
import { normalizeExitGroupStrategy } from "../shared/exitStrategy";
import { isReverseTunnel } from "../shared/tunnelDirection";
import { selfTestSweepActivity, SELF_TEST_MAX_LIFETIME_SECONDS } from "./selfTestTiming";
import { appendPanelLog } from "./_core/panelLogger";

export { aggregateManualTunnelProbes };

export type ManualTunnelProbe = {
  fromHostId: number; toHostId: number; targetIp: string; targetPort: number;
  hopIndex: number; hopCount: number; routeLabel: string; hopLabel: string; pathKeys: string[];
};

const isEnabled = (v: unknown) => v === true || Number(v) === 1;
const lockClause = () => (getDatabaseKind() === "sqlite" ? "" : " FOR UPDATE");

export function planManualTunnelProbes(input: { tunnel: any; hops: any[]; exits: any[]; entryHostIds: number[]; hosts: Map<number, any> }) {
  const { tunnel, hosts } = input;
  if (isReverseTunnel(tunnel)) {
    const fromHostId = Number(tunnel.entryHostId), toHostId = Number(tunnel.exitHostId);
    const targetPort = Number(tunnel.mode === "tls" ? tunnel.reverseListenPort : tunnel.listenPort);
    return [{
      fromHostId, toHostId, targetIp: "127.0.0.1", targetPort, hopIndex: 0, hopCount: 1,
      hopLabel: `1/1 ${fromHostId}->${toHostId}`,
      routeLabel: `${hosts.get(fromHostId)?.name || fromHostId} -> ${hosts.get(toHostId)?.name || toHostId}`,
      pathKeys: ["reverse"],
    }];
  }
  const hops = input.hops.length >= 2 ? input.hops : [{ hostId: tunnel.entryHostId }, { hostId: tunnel.exitHostId, listenPort: tunnel.listenPort }];
  const paths: Array<{ key: string; nodes: any[] }> = [];
  for (const entryId of Array.from(new Set(input.entryHostIds))) {
    const entry = { hostId: entryId };
    if (isTunnelRelayFailover(tunnel, hops)) {
      tunnelRelayCandidates(hops).forEach((relay: any, i) => paths.push({ key: `entry-${entryId}-relay-${i + 1}`, nodes: [entry, relay, hops[hops.length - 1]] }));
    } else if (hops.length >= 3) {
      paths.push({ key: `entry-${entryId}`, nodes: [entry, ...hops.slice(1)] });
    } else {
      paths.push({ key: `entry-${entryId}-primary`, nodes: [entry, { hostId: tunnel.exitHostId, listenPort: tunnel.listenPort, connectHost: tunnel.connectHost }] });
      if (isEnabled(tunnel.loadBalanceEnabled) && normalizeExitGroupStrategy(tunnel.loadBalanceStrategy) !== "none") {
        input.exits.filter((n) => n.isEnabled == null || isEnabled(n.isEnabled))
          .forEach((exit, i) => paths.push({ key: `entry-${entryId}-exit-${i + 2}`, nodes: [entry, exit] }));
      }
    }
  }
  const edges = new Map<string, ManualTunnelProbe>();
  for (const path of paths) {
    for (let i = 0; i < path.nodes.length - 1; i++) {
      const fromHostId = Number(path.nodes[i].hostId);
      const next = path.nodes[i + 1];
      const toHostId = Number(next.hostId);
      const nextHost = hosts.get(toHostId);
      const targetIp = hops.length >= 3
        ? selectTunnelHopDialAddress(next, nextHost, tunnel)
        : selectTunnelDialAddress({ ...tunnel, connectHost: next.connectHost }, nextHost);
      const targetPort = Number(next.listenPort);
      if (!fromHostId || !toHostId || !targetIp || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
        throw new Error(`TUNNEL_HOP_TEST_TARGET_INVALID from=${fromHostId} to=${toHostId} target=${targetIp || "-"} port=${targetPort || "-"}`);
      }
      const key = `${fromHostId}:${toHostId}:${targetIp}:${targetPort}`;
      const previous = edges.get(key);
      if (previous) { previous.pathKeys.push(path.key); continue; }
      edges.set(key, {
        fromHostId, toHostId, targetIp, targetPort, hopIndex: i, hopCount: path.nodes.length - 1,
        hopLabel: `${i + 1}/${path.nodes.length - 1} ${fromHostId}->${toHostId}`,
        routeLabel: `${hosts.get(fromHostId)?.name || `主机${fromHostId}`} -> ${nextHost?.name || `主机${toHostId}`}`,
        pathKeys: [path.key],
      });
    }
  }
  if (!edges.size) throw new Error("隧道没有可测试的有效链路");
  return Array.from(edges.values()).sort((a, b) => a.hopIndex - b.hopIndex);
}

export async function queueManualTunnelProbeBatch(tunnel: any, probes: ManualTunnelProbe[]) {
  if (!probes.length) throw new Error("隧道没有可测试的有效链路");
  const probeMethod = tunnelProbeMethod(tunnel);
  const batchId = `tp-${randomUUID()}`;
  const message = JSON.stringify({
    ...parseJsonObject(structuredLinkTestMessage({
      kind: "tunnel-hop-pending", tunnelId: tunnel.id, message: `隧道逐段探测中：${probes.length} 段`, totalLatencyMs: null,
      details: probes.map((probe) => ({ ...probe, success: false, pending: true, latencyMs: null, method: probeMethod })),
    })),
    batchId,
    deadlineAt: Date.now() + SELF_TEST_MAX_LIFETIME_SECONDS * 1000,
  });
  return withDatabaseTransaction(async () => {
    const db = await getDb();
    if (!db) throw new Error("DB not available");
    const [current] = await queryRaw<any>(`SELECT ${q("lastTestStatus")}, ${q("lastTestMessage")} FROM ${q("tunnels")} WHERE ${q("id")} = ?${lockClause()}`, [Number(tunnel.id)]);
    if (!current) throw new Error("隧道不存在");
    const pending = parseJsonObject(current.lastTestMessage);
    const sameProbes = Array.isArray(pending.details) && pending.details.length === probes.length
      && probes.every((p) => pending.details.some((d: any) =>
        d.fromHostId === p.fromHostId && d.toHostId === p.toHostId && d.targetIp === p.targetIp && d.targetPort === p.targetPort
        && resolveSegmentProbeMethod(d.method, "tcp") === probeMethod && JSON.stringify(d.pathKeys) === JSON.stringify(p.pathKeys),
      ));
    if (["pending", "running"].includes(current.lastTestStatus) && pending.deadlineAt > Date.now() && String(pending.batchId || "").startsWith("tp-") && sameProbes) {
      selfTestSweepActivity.markActive();
      return { success: false, pending: true, latencyMs: null, message: current.lastTestMessage as string, batchId: pending.batchId as string };
    }
    for (const probe of probes) {
      await createForwardTest({
        ruleId: 0, userId: Number(tunnel.userId), hostId: probe.fromHostId, batchId,
        message: JSON.stringify({ ...probe, kind: "tunnel-hop", tunnelId: Number(tunnel.id), batchId, method: probeMethod }),
      });
    }
    await db.update(tunnels).set({ lastTestStatus: "pending", lastTestMessage: message, lastTestAt: nowDate() }).where(eq(tunnels.id, Number(tunnel.id)));
    selfTestSweepActivity.markActive();
    return { success: false, pending: true, latencyMs: null, message, batchId };
  });
}

export async function settleManualTunnelProbeBatch(batchId: string) {
  if (!batchId?.startsWith("tp-")) return false;
  return withDatabaseTransaction(async () => {
    const rows = await queryRaw<any>(`SELECT * FROM ${q("forward_tests")} WHERE ${q("batchId")} = ? ORDER BY ${q("id")}${lockClause()}`, [batchId]);
    if (!rows.length || rows.every(isProbeRowSettled)) return false;
    const tunnelId = Number(parseJsonObject(rows[0].requestMessage).tunnelId);
    if (!Number.isInteger(tunnelId) || tunnelId <= 0) return false;
    const db = await getDb();
    if (!db) throw new Error("DB not available");
    const [tunnel] = await db.select().from(tunnels).where(eq(tunnels.id, tunnelId)).limit(1);
    const pending = parseJsonObject(tunnel?.lastTestMessage);
    const fallbackMethod = tunnelProbeMethod(tunnel);
    const details = rows.map((row) => {
      const request = parseJsonObject(row.requestMessage);
      const success = row.status === "success" && Number(row.latencyMs) > 0;
      return { ...request, success, latencyMs: success ? Number(row.latencyMs) : null, pending: isProbeRowPending(row), method: resolveSegmentProbeMethod(request.method, fallbackMethod), message: probeRowOutcomeMessage(row) };
    });
    if (!rows.every((row) => !isProbeRowPending(row))) {
      if (tunnel && pending.batchId === batchId) {
        await db.update(tunnels).set({ lastTestMessage: JSON.stringify({ ...pending, details }) })
          .where(and(eq(tunnels.id, tunnelId), eq(tunnels.lastTestMessage, tunnel.lastTestMessage!)));
      }
      return false;
    }
    const claimed = await executeRaw(`UPDATE ${q("forward_tests")} SET ${q("batchSettled")} = ${boolLiteral(true)} WHERE ${q("batchId")} = ? AND ${q("batchSettled")} = ${boolLiteral(false)}`, [batchId]);
    if (!rawAffectedRows(claimed) || !tunnel || pending.batchId !== batchId) return false;
    const summary = aggregateManualTunnelProbes(details);
    const message = structuredLinkTestMessage({
      kind: "tunnel-hop-summary", tunnelId, details, totalLatencyMs: summary.latencyMs,
      message: summary.success ? `隧道逐段探测成功，总延迟 ${summary.latencyMs}ms（${summary.available}/${summary.total} 路可用）` : "隧道逐段探测失败：没有完整可用路径，请查看失败分段详情",
    });
    const published = await executeRaw(
      `UPDATE ${q("tunnels")} SET ${q("lastTestStatus")} = ?, ${q("lastTestMessage")} = ?, ${q("lastLatencyMs")} = ?, ${q("lastTestAt")} = ? WHERE ${q("id")} = ? AND ${q("lastTestMessage")} = ?`,
      [summary.success ? "success" : "failed", message, summary.latencyMs, nowDate(), tunnelId, tunnel.lastTestMessage],
    );
    if (!rawAffectedRows(published)) return false;
    await insertTunnelLatencyStat({ tunnelId, latencyMs: summary.latencyMs, isTimeout: !summary.success }, { updateTunnel: false });
    for (const d of details) {
      await insertTunnelLatencyStat({
        tunnelId, latencyMs: d.latencyMs, isTimeout: !d.success, seriesKey: `hop-${d.fromHostId}-${d.toHostId}`,
        seriesLabel: d.routeLabel, fromHostId: d.fromHostId, toHostId: d.toHostId, hopIndex: d.hopIndex, hopCount: d.hopCount,
      }, { updateTunnel: false });
    }
    appendPanelLog(summary.success ? "info" : "warn", `[TunnelTest] completed tunnel=${tunnelId} batch=${batchId} segments=${rows.length} paths=${summary.available}/${summary.total} latency=${summary.latencyMs ?? "-"}ms`);
    return true;
  });
}

export async function recoverUnsettledProbeBatches(prefix: "tp-" | "rt-" | "fc-", settle: (batchId: string) => Promise<boolean>) {
  const batches = await queryRaw<{ batchId: string }>(
    `SELECT ${q("batchId")} FROM ${q("forward_tests")} WHERE ${q("batchSettled")} = ${boolLiteral(false)} AND ${q("batchId")} LIKE ?
     GROUP BY ${q("batchId")} HAVING SUM(CASE WHEN ${q("status")} IN ('pending', 'running') THEN 1 ELSE 0 END) = 0 LIMIT 100`,
    [`${prefix}%`],
  );
  for (const { batchId } of batches) await settle(batchId);
  if (batches.length === 100) selfTestSweepActivity.markActive();
}

export async function recoverManualTunnelProbeBatches() {
  await recoverUnsettledProbeBatches("tp-", settleManualTunnelProbeBatch);
  const cutoff = Math.floor(Date.now() / 1000) - SELF_TEST_MAX_LIFETIME_SECONDS;
  const candidates = await queryRaw<any>(`SELECT ${q("id")}, ${q("lastTestAt")}, ${q("lastTestMessage")} FROM ${q("tunnels")} WHERE ${q("lastTestStatus")} IN ('pending', 'running') OR ${q("lastTestMessage")} LIKE '%"kind":"tunnel-hop-pending"%'`);
  if (candidates.length) selfTestSweepActivity.markActive();
  for (const row of candidates) {
    const old = parseJsonObject(row.lastTestMessage);
    if (String(old.batchId || "").startsWith("tp-")) continue;
    const started = Date.parse(old.generatedAt || "") / 1000;
    if ((Number.isFinite(started) ? started : Number(row.lastTestAt)) >= cutoff) continue;
    const message = structuredLinkTestMessage({
      kind: "tunnel-hop-summary", tunnelId: Number(row.id), message: "探测超时或任务状态已失效，请重新发起探测",
      details: (old.details || []).map((d: any) => (d.pending ? { ...d, pending: false, success: false, latencyMs: null, message: "未收到探测结果" } : d)),
    });
    await executeRaw(`UPDATE ${q("tunnels")} SET ${q("lastTestStatus")} = 'failed', ${q("lastLatencyMs")} = NULL, ${q("lastTestMessage")} = ? WHERE ${q("id")} = ? AND ${q("lastTestMessage")} = ?`, [message, row.id, row.lastTestMessage]);
  }
}
