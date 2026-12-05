import type {
  AgentForwardGroupLatencyResult,
  AgentHostProbeServiceResult,
  AgentTcpingResult,
  AgentTunnelTcpingResult,
} from "../shared/agentDtos";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";

export const AGENT_TCPING_STEADY_REPORT_MS = 5 * 60 * 1000;
export const AGENT_HEALTH_STEADY_REPORT_MS = 60 * 1000;
// Shorter than the Agent's one-minute tunnel refresh so jitter or a forced
// report cannot push a regular sample into another reporting cycle.
export const AGENT_TUNNEL_STEADY_REPORT_MS = 30 * 1000;
const AGENT_TCPING_GATE_STATE_TTL_MS = 30 * 60 * 1000;
const AGENT_TCPING_GATE_MAX_STATES = 20_000;
const AGENT_TCPING_GATE_PRUNE_INTERVAL_MS = 60 * 1000;

type ProbeResult = AgentTcpingResult | AgentTunnelTcpingResult | AgentForwardGroupLatencyResult;

type GateState = {
  signature: string;
  latencyMs: number;
  acceptedAt: number;
  lastSeenAt: number;
  sequence: number;
};

type UnitLatency = {
  maxLatencyMs: number;
  hasTimeout: boolean;
};

type GateUpdate = GateState & {
  key: string;
  reports: ProbeResult[];
};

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

function text(value: unknown) {
  return String(value ?? "").trim();
}

function integer(value: unknown) {
  const number = Number(value);
  return Number.isInteger(number) ? number : 0;
}

function positiveLatencyMs(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function isUnitLatencyRecovered(previousLatencyMs: number, current?: UnitLatency) {
  if (!current || current.hasTimeout || current.maxLatencyMs <= 0 || previousLatencyMs <= current.maxLatencyMs) {
    return false;
  }
  const drop = previousLatencyMs - current.maxLatencyMs;
  if (previousLatencyMs >= 50 && current.maxLatencyMs <= Math.floor(previousLatencyMs / 2) && drop >= 35) {
    return true;
  }
  return previousLatencyMs >= 100 && current.maxLatencyMs < 100 && drop >= 40;
}

function probeStateKey(kind: "rule" | "tunnel" | "forwardGroup", report: ProbeResult) {
  const probeKey = text(report.probeKey);
  if (probeKey) return probeKey;
  const item = report as any;
  return [
    kind,
    integer(item.ruleId),
    integer(item.tunnelId),
    integer(item.groupId),
    integer(item.memberId),
    text(item.targetIp).toLowerCase(),
    integer(item.targetPort),
    text(item.method).toLowerCase(),
    integer(item.hopIndex),
    integer(item.hopCount),
    text(item.seriesKey).toLowerCase(),
  ].join(":");
}

function reportUnitKey(hostId: number, kind: "rule" | "tunnel" | "forwardGroup", report: ProbeResult) {
  const item = report as any;
  if (kind === "rule") return `${hostId}:rule:${integer(item.ruleId)}`;
  if (kind === "tunnel") return `${hostId}:tunnel:${integer(item.tunnelId)}:${text(item.topologyKey)}`;
  return `${hostId}:forward-group:${integer(item.groupId)}:${text(item.topologyKey)}`;
}

function addUnits(
  units: Map<string, string[]>,
  unitLatencies: Map<string, UnitLatency>,
  hostId: number,
  kind: "rule" | "tunnel" | "forwardGroup",
  reports: ProbeResult[],
) {
  for (const report of reports) {
    const key = reportUnitKey(hostId, kind, report);
    // Packet counters are part of the report state. A ping can remain
    // reachable while changing from (for example) 4/5 to 5/5 replies; if
    // they were omitted here the steady-state gate would suppress that
    // change for five minutes and the chart would show stale loss data.
    const item = report as any;
    const probeCount = Number.isInteger(Number(item.probeCount)) ? Number(item.probeCount) : 1;
    const probeSuccesses = Number.isInteger(Number(item.probeSuccesses))
      ? Number(item.probeSuccesses)
      : (item.isTimeout ? 0 : probeCount);
    const state = `${probeStateKey(kind, report)}=${!!report.isTimeout}:${text(item.healthStatus)}:${probeCount}/${probeSuccesses}`;
    const values = units.get(key) || [];
    values.push(state);
    units.set(key, values);
    const latencyInfo = unitLatencies.get(key) || { maxLatencyMs: 0, hasTimeout: false };
    if (report.isTimeout) {
      latencyInfo.hasTimeout = true;
    } else {
      const latency = positiveLatencyMs(item.latencyMs);
      if (latency > latencyInfo.maxLatencyMs) latencyInfo.maxLatencyMs = latency;
    }
    unitLatencies.set(key, latencyInfo);
  }
}

function signaturesFor(units: Map<string, string[]>) {
  return new Map(Array.from(units.entries()).map(([key, values]) => [key, [...values].sort().join("|")]));
}

function filterSelected<T extends ProbeResult>(
  reports: T[],
  hostId: number,
  kind: "rule" | "tunnel" | "forwardGroup",
  selected: Set<string>,
) {
  return reports.filter((report) => selected.has(reportUnitKey(hostId, kind, report)));
}

export class AgentTcpingReportGate {
  private readonly states = new Map<string, GateState>();
  private sequence = 0;
  private lastPrunedAt = 0;

  constructor(
    private readonly steadyReportMs = AGENT_TCPING_STEADY_REPORT_MS,
    private readonly stateTtlMs = AGENT_TCPING_GATE_STATE_TTL_MS,
    private readonly maxSize = AGENT_TCPING_GATE_MAX_STATES,
  ) {}

  clear() {
    this.states.clear();
    this.lastPrunedAt = 0;
  }

  size() {
    return this.states.size;
  }

  plan(input: AgentTcpingReportGateInput, now = Date.now()): AgentTcpingReportGatePlan {
    const hostId = integer(input.hostId);
    const units = new Map<string, string[]>();
    const unitLatencies = new Map<string, UnitLatency>();
    const unitReports = new Map<string, ProbeResult[]>();
    const trackUnitReports = (kind: "rule" | "tunnel" | "forwardGroup", reports: ProbeResult[]) => {
      for (const report of reports) {
        const key = reportUnitKey(hostId, kind, report);
        const list = unitReports.get(key) || [];
        list.push(report);
        unitReports.set(key, list);
      }
    };
    if (input.gateRules !== false) {
      addUnits(units, unitLatencies, hostId, "rule", input.results);
      trackUnitReports("rule", input.results);
    }
    addUnits(units, unitLatencies, hostId, "tunnel", input.tunnels);
    trackUnitReports("tunnel", input.tunnels);
    addUnits(units, unitLatencies, hostId, "forwardGroup", input.forwardGroups);
    trackUnitReports("forwardGroup", input.forwardGroups);
    const signatures = signaturesFor(units);
    const tunnelUnits = new Set(input.tunnels.map(report => reportUnitKey(hostId, "tunnel", report)));
    const healthUnits = new Set<string>();
    for (const [kind, reports] of [["rule", input.results], ["forwardGroup", input.forwardGroups]] as const) {
      for (const report of reports) {
        if (text((report as any).healthStatus)) healthUnits.add(reportUnitKey(hostId, kind, report));
      }
    }
    const selected = new Set<string>();
    const transitions = new Set<string>();
    const updates: GateUpdate[] = [];

    if (now - this.lastPrunedAt >= AGENT_TCPING_GATE_PRUNE_INTERVAL_MS && this.states.size > 0) {
      this.lastPrunedAt = now;
      pruneMapEntries(this.states, (state) => now - state.lastSeenAt > this.stateTtlMs);
    }

    for (const [key, signature] of signatures.entries()) {
      const previous = this.states.get(key);
      const expired = previous && now - previous.lastSeenAt > this.stateTtlMs;
      if (expired) {
        this.states.delete(key);
      }
      const activePrevious = expired ? undefined : previous;
      if (activePrevious) activePrevious.lastSeenAt = now;
      const transition = !activePrevious || activePrevious.signature !== signature;
      const unitLatency = unitLatencies.get(key);
      const latencyRecovered = !!activePrevious && isUnitLatencyRecovered(activePrevious.latencyMs, unitLatency);
      const steadyReportMs = tunnelUnits.has(key)
        ? Math.min(this.steadyReportMs, AGENT_TUNNEL_STEADY_REPORT_MS)
        : healthUnits.has(key)
        ? Math.min(this.steadyReportMs, AGENT_HEALTH_STEADY_REPORT_MS)
        : this.steadyReportMs;
      if (!input.force && !transition && !latencyRecovered && now - activePrevious.acceptedAt < steadyReportMs) continue;
      const sequence = ++this.sequence;
      selected.add(key);
      if (transition || input.force) transitions.add(key);
      updates.push({
        key,
        signature,
        latencyMs: unitLatency?.maxLatencyMs ?? 0,
        acceptedAt: now,
        lastSeenAt: now,
        sequence,
        reports: unitReports.get(key) || [],
      });
    }

    const results = input.gateRules === false
      ? [...input.results]
      : filterSelected(input.results, hostId, "rule", selected);
    const transitionRuleIds = new Set(results
      .filter((report) => transitions.has(reportUnitKey(hostId, "rule", report)))
      .map((report) => integer(report.ruleId))
      .filter((ruleId) => ruleId > 0));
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
        for (const update of updates) {
          if (acceptedReports && !update.reports.some((r) => acceptedReports.has(r))) {
            continue;
          }
          const current = this.states.get(update.key);
          if (!current || current.sequence < update.sequence) {
            setBoundedMapValue(
              this.states,
              update.key,
              {
                signature: update.signature,
                latencyMs: update.latencyMs,
                acceptedAt: update.acceptedAt,
                lastSeenAt: update.lastSeenAt,
                sequence: update.sequence,
              },
              this.maxSize,
            );
          }
        }
      },
    };
  }
}

export const agentTcpingReportGate = new AgentTcpingReportGate();
