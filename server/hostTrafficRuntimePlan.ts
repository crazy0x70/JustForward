import { hostPolicyBool } from "../shared/hostTrafficPolicy";
import { isTunnelRelayFailover } from "../shared/tunnelRelay";

export function planTunnelTrafficParticipation(tunnel: any, hops: any[], exits: any[], entryIds: number[], excluded: ReadonlySet<number>) {
  const next = { ...tunnel }, groupedEntries = Number(tunnel.entryGroupId) > 0, groupedExits = Number(tunnel.exitGroupId) > 0 || hostPolicyBool(tunnel.loadBalanceEnabled);
  let nextHops = hops.map((h) => ({ ...h })), promotedExit: any = null;
  const entryHostIds = groupedEntries ? entryIds.filter((id) => !excluded.has(id)) : [...entryIds];
  let nextExits = exits.map((n) => ({ ...n, isEnabled: hostPolicyBool(n.isEnabled ?? true) && (!groupedExits || !excluded.has(Number(n.hostId))) }));
  if (groupedEntries && !entryHostIds.length) next.isEnabled = false;
  if (groupedEntries && excluded.has(Number(next.entryHostId)) && entryHostIds.length) {
    next.entryHostId = entryHostIds[0];
    if (nextHops.length) nextHops[0].hostId = next.entryHostId;
  }
  if (groupedExits && excluded.has(Number(next.exitHostId))) {
    promotedExit = nextExits.filter((n) => hostPolicyBool(n.isEnabled)).sort((a, b) => Number(a.seq) - Number(b.seq))[0] || null;
    if (!promotedExit) next.isEnabled = false;
    else {
      Object.assign(next, { exitHostId: promotedExit.hostId, listenPort: promotedExit.listenPort, mimicPort: promotedExit.mimicPort, connectHost: promotedExit.connectHost || null });
      nextExits = nextExits.filter((n) => Number(n.id) !== Number(promotedExit.id));
      if (nextHops.length >= 2) Object.assign(nextHops[nextHops.length - 1], { hostId: next.exitHostId, listenPort: next.listenPort, mimicPort: next.mimicPort, connectHost: next.connectHost });
    }
  }
  if (groupedEntries || groupedExits || isTunnelRelayFailover(tunnel, hops)) {
    const transit = nextHops.slice(1, -1);
    if (String(tunnel.relayMode) === "failover") {
      nextHops = nextHops.filter((h, i) => i === 0 || i === nextHops.length - 1 || !excluded.has(Number(h.hostId)));
      if (transit.length && nextHops.length === 2) next.isEnabled = false;
    } else if (transit.some((h) => excluded.has(Number(h.hostId)))) next.isEnabled = false;
  }
  return { tunnel: next, hops: nextHops, exits: nextExits, entryHostIds, promotedExit };
}

export const groupRuleTrafficBlocked = (rule: any, excluded: ReadonlySet<number>, chainHostIds: number[] = []) =>
  Number(rule.forwardGroupId) > 0 && !hostPolicyBool(rule.isForwardGroupTemplate) && (excluded.has(Number(rule.hostId)) || chainHostIds.some((id) => excluded.has(id)));
