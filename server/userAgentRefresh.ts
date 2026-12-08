import * as db from "./db";
import { afterDatabaseCommit } from "./dbRuntime";
import { pushAgentRefresh } from "./agentEvents";
import { invalidateAgentDesiredStateCache } from "./agentHeartbeatRoute";
import { clearTunnelRuntimeStatus } from "./tunnelRuntimeStatus";

export async function resolveEnabledTunnelEntryHostIds(tunnel: any): Promise<Set<number>> {
  const ids = new Set<number>();
  const primary = Number(tunnel?.entryHostId || 0);
  if (Number.isFinite(primary) && primary > 0) ids.add(primary);
  const entryGroupId = Number(tunnel?.entryGroupId || 0);
  if (entryGroupId > 0) {
    const group = await db.getForwardGroupById(entryGroupId) as any;
    if (group?.isEnabled && String(group.groupMode || "") === "entry") {
      for (const member of group.members || []) {
        const hostId = member?.isEnabled !== false && member?.memberType === "host"
          ? Number(member.hostId || 0)
          : 0;
        if (hostId > 0) ids.add(hostId);
      }
    }
  }
  return ids;
}

export async function refreshUserRuleAgents(userId: number, reason: string) {
  const rules = await db.getForwardRulesForUserSync(userId);
  const hostIds = new Set<number>();
  const tunnelIds = new Set<number>();
  for (const rule of rules as any[]) {
    if (rule.hostId) hostIds.add(Number(rule.hostId));
    if (rule.tunnelId) tunnelIds.add(Number(rule.tunnelId));
  }
  for (const tunnelId of tunnelIds) {
    const tunnel = await db.getTunnelById(tunnelId);
    if (!tunnel) continue;
    await db.updateTunnel(tunnelId, { isRunning: false } as any);
    for (const entryHostId of await resolveEnabledTunnelEntryHostIds(tunnel)) hostIds.add(entryHostId);
    if (Number(tunnel.exitHostId) > 0) hostIds.add(Number(tunnel.exitHostId));
    for (const hop of await db.getTunnelHops(tunnelId)) {
      if (Number((hop as any)?.hostId) > 0) hostIds.add(Number((hop as any).hostId));
    }
    for (const exitNode of await db.getTunnelExitNodes(tunnelId)) {
      if (Number((exitNode as any)?.hostId) > 0) hostIds.add(Number((exitNode as any).hostId));
    }
  }
  await afterDatabaseCommit(() => {
    for (const tunnelId of tunnelIds) clearTunnelRuntimeStatus(tunnelId);
    for (const hostId of hostIds) {
      if (hostId > 0) {
        invalidateAgentDesiredStateCache(hostId);
        pushAgentRefresh(hostId, reason, { urgent: true });
      }
    }
  });
}
