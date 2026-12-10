import type { AgentForwardGroupLatencyResult, AgentHostProbeServiceResult, AgentTcpingResult, AgentTunnelTcpingResult } from "../shared/agentDtos";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";

export const AGENT_TCPING_STEADY_REPORT_MS = 5 * 60 * 1000;
export const AGENT_HEALTH_STEADY_REPORT_MS = 60 * 1000;
export const AGENT_TUNNEL_STEADY_REPORT_MS = 30 * 1000;
const AGENT_TCPING_GATE_STATE_TTL_MS = 30 * 60 * 1000;
const AGENT_TCPING_GATE_MAX_STATES = 20_000;
const AGENT_TCPING_GATE_PRUNE_INTERVAL_MS = 60 * 1000;

type ProbeKind = "rule" | "tunnel" | "forwardGroup";
type ProbeResult = AgentTcpingResult | AgentTunnelTcpingResult | AgentForwardGroupLatencyResult;
type GateState = { signature: string; latencyMs: number; acceptedAt: number; lastSeenAt: number; sequence: number };
type UnitLatency = { maxLatencyMs: number; hasTimeout: boolean };
type GateUpdate = GateState & { key: string; reports: ProbeResult[] };

export type AgentTcpingReportGateInput = {
  hostId: number;
  force?: boolean;
  gateRules?: boolean;
  results: AgentTcpingResult[];
  tunnels: AgentTunnelTcpingResult[];
  forwardGroups: AgentForwardGroupLatencyResult[];
  services: AgentHostProbeServiceResult[];
};

export type AgentTcpingReportGatePlan = {
  results: AgentTcpingResult[];
  tunnels: AgentTunnelTcpingResult[];
  forwardGroups: AgentForwardGroupLatencyResult[];
  services: AgentHostProbeServiceResult[];
  transitionRuleIds: Set<number>;
  commit: (acceptedReports?: Set<unknown>) => void;
};

const text = (v: unknown) => String(v ?? "").trim();
const integer = (v: unknown) => (Number.isInteger(Number(v)) ? Number(v) : 0);
const positiveLatencyMs = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

function isUnitLatencyRecovered(previousLatencyMs: number, current?: UnitLatency) {
  if (!current || current.hasTimeout || current.maxLatencyMs <= 0 || previousLatencyMs <= current.maxLatencyMs) return false;
  const drop = previousLatencyMs - current.maxLatencyMs;
  return (previousLatencyMs >= 50 && current.maxLatencyMs <= Math.floor(previousLatencyMs / 2) && drop >= 35)
    || (previousLatencyMs >= 100 && current.maxLatencyMs < 100 && drop >= 40);
}

function probeStateKey(kind: ProbeKind, report: ProbeResult) {
  const probeKey = text(report.probeKey);
  if (probeKey) return probeKey;
  const item = report as any;
  return [
    kind, integer(item.ruleId), integer(item.tunnelId), integer(item.groupId), integer(item.memberId),
    text(item.targetIp).toLowerCase(), integer(item.targetPort), text(item.method).toLowerCase(),
    integer(item.hopIndex), integer(item.hopCount), text(item.seriesKey).toLowerCase(),
  ].join(":");
}

function reportUnitKey(hostId: number, kind: ProbeKind, report: ProbeResult) {
  const item = report as any;
  if (kind === "rule") return `${hostId}:rule:${integer(item.ruleId)}`;
  if (kind === "tunnel") return `${hostId}:tunnel:${integer(item.tunnelId)}:${text(item.topologyKey)}`;
  return `${hostId}:forward-group:${integer(item.groupId)}:${text(item.topologyKey)}`;
}

const filterSelected = <T extends ProbeResult>(reports: T[], hostId: number, kind: ProbeKind, selected: Set<string>) =>
  reports.filter((report) => selected.has(reportUnitKey(hostId, kind, report)));

export class AgentTcpingReportGate {
  private readonly states = new Map<string, GateState>();
  private sequence = 0;
  private lastPrunedAt = 0;

  constructor(
    private readonly steadyReportMs = AGENT_TCPING_STEADY_REPORT_MS,
    private readonly stateTtlMs = AGENT_TCPING_GATE_STATE_TTL_MS,
    private readonly maxSize = AGENT_TCPING_GATE_MAX_STATES,
  ) {}

  clear() { this.states.clear(); this.lastPrunedAt = 0; }
  size() { return this.states.size; }

  plan(input: AgentTcpingReportGateInput, now = Date.now()): AgentTcpingReportGatePlan {
    const hostId = integer(input.hostId);
    const units = new Map<string, string[]>();
    const unitLatencies = new Map<string, UnitLatency>();
    const unitReports = new Map<string, ProbeResult[]>();
    const tunnelUnits = new Set<string>();
    const healthUnits = new Set<string>();

    const ingest = (kind: ProbeKind, reports: ProbeResult[]) => {
      for (const report of reports) {
        const key = reportUnitKey(hostId, kind, report);
        const item = report as any;
        const probeCount = Number.isInteger(Number(item.probeCount)) ? Number(item.probeCount) : 1;
        const probeSuccesses = Number.isInteger(Number(item.probeSuccesses)) ? Number(item.probeSuccesses) : (item.isTimeout ? 0 : probeCount);
        const state = `${probeStateKey(kind, report)}=${!!report.isTimeout}:${text(item.healthStatus)}:${probeCount}/${probeSuccesses}`;
        const values = units.get(key) || [];
        values.push(state);
        units.set(key, values);

        const list = unitReports.get(key) || [];
        list.push(report);
        unitReports.set(key, list);

        const latencyInfo = unitLatencies.get(key) || { maxLatencyMs: 0, hasTimeout: false };
        if (report.isTimeout) latencyInfo.hasTimeout = true;
        else latencyInfo.maxLatencyMs = Math.max(latencyInfo.maxLatencyMs, positiveLatencyMs(item.latencyMs));
        unitLatencies.set(key, latencyInfo);

        if (kind === "tunnel") tunnelUnits.add(key);
        else if (text(item.healthStatus)) healthUnits.add(key);
      }
    };

    if (input.gateRules !== false) ingest("rule", input.results);
    ingest("tunnel", input.tunnels);
    ingest("forwardGroup", input.forwardGroups);

    if (now - this.lastPrunedAt >= AGENT_TCPING_GATE_PRUNE_INTERVAL_MS && this.states.size > 0) {
      this.lastPrunedAt = now;
      pruneMapEntries(this.states, (state) => now - state.lastSeenAt > this.stateTtlMs);
    }

    const selected = new Set<string>();
    const transitions = new Set<string>();
    const updates: GateUpdate[] = [];
    for (const [key, values] of units.entries()) {
      const signature = [...values].sort().join("|");
      const previous = this.states.get(key);
      const expired = previous && now - previous.lastSeenAt > this.stateTtlMs;
      if (expired) this.states.delete(key);
      const activePrevious = expired ? undefined : previous;
      if (activePrevious) activePrevious.lastSeenAt = now;
      const transition = !activePrevious || activePrevious.signature !== signature;
      const unitLatency = unitLatencies.get(key);
      const latencyRecovered = !!activePrevious && isUnitLatencyRecovered(activePrevious.latencyMs, unitLatency);
      const steadyReportMs = tunnelUnits.has(key)
        ? Math.min(this.steadyReportMs, AGENT_TUNNEL_STEADY_REPORT_MS)
        : healthUnits.has(key) ? Math.min(this.steadyReportMs, AGENT_HEALTH_STEADY_REPORT_MS) : this.steadyReportMs;
      if (!input.force && !transition && !latencyRecovered && now - activePrevious.acceptedAt < steadyReportMs) continue;
      const sequence = ++this.sequence;
      selected.add(key);
      if (transition || input.force) transitions.add(key);
      updates.push({ key, signature, latencyMs: unitLatency?.maxLatencyMs ?? 0, acceptedAt: now, lastSeenAt: now, sequence, reports: unitReports.get(key) || [] });
    }

    const results = input.gateRules === false ? [...input.results] : filterSelected(input.results, hostId, "rule", selected);
    const transitionRuleIds = new Set(
      results.filter((r) => transitions.has(reportUnitKey(hostId, "rule", r))).map((r) => integer(r.ruleId)).filter((id) => id > 0),
    );
    let committed = false;

    return {
      results,
      tunnels: filterSelected(input.tunnels, hostId, "tunnel", selected),
      forwardGroups: filterSelected(input.forwardGroups, hostId, "forwardGroup", selected),
      services: [...input.services],
      transitionRuleIds,
      commit: (acceptedReports?: Set<unknown>) => {
        if (committed) return;
        committed = true;
        for (const u of updates) {
          if (acceptedReports && !u.reports.some((r) => acceptedReports.has(r))) continue;
          const current = this.states.get(u.key);
          if (!current || current.sequence < u.sequence) {
            setBoundedMapValue(this.states, u.key, {
              signature: u.signature, latencyMs: u.latencyMs, acceptedAt: u.acceptedAt, lastSeenAt: u.lastSeenAt, sequence: u.sequence,
            }, this.maxSize);
          }
        }
      },
    };
  }
}

export const agentTcpingReportGate = new AgentTcpingReportGate();
