import { normalizeExitGroupStrategy } from "./exitStrategy";
import { forwardGroupDdnsHostValue, normalizeForwardGroupRecordType } from "./forwardGroupDdns";
import { LINK_PROBE_FRESH_MS, LINK_PROBE_MAX_FUTURE_SKEW_MS } from "./linkProbePolicy";

export { LINK_PROBE_FRESH_MS } from "./linkProbePolicy";

export type LinkAvailabilityStatus = "disabled" | "available" | "degraded" | "pending" | "unavailable";
export type LinkAvailabilitySource = "probe" | "hosts" | "config";
export type LinkAvailabilityResult = {
  status: LinkAvailabilityStatus; available: boolean; source: LinkAvailabilitySource; message: string;
  usableHostIds: Set<number>; usableMemberIds: Set<number>;
};
type LinkAvailabilityTranslate = (template: string, args?: ReadonlyArray<string | number>) => string;
type AvailabilityNode = { id: number; available: boolean };
type AlternativeNodeSet = { label: string; nodes: AvailabilityNode[] };
type ProbeInput = { latestLatencyMs?: number | null; latestLatencyIsTimeout?: boolean; latestLatencyAt?: Date | string | number | null };
type AvailabilitySummaryInput = { status?: LinkAvailabilityStatus; available?: boolean; source?: LinkAvailabilitySource; message?: string; usableMemberIds?: unknown[] };

const defaultTranslate: LinkAvailabilityTranslate = (template, args) =>
  args ? template.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? "")) : template;

const timestampMillis = (value: unknown) => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value > 0 && value < 1_000_000_000_000 ? value * 1000 : value;
  const ts = new Date(String(value || "")).getTime();
  return Number.isFinite(ts) ? ts : 0;
};

export function resolveFreshLinkProbe(probe: ProbeInput | null | undefined, now = Date.now()): "available" | "unavailable" | null {
  if (!probe) return null;
  const recordedAt = timestampMillis(probe.latestLatencyAt);
  if (!(recordedAt > 0 && recordedAt <= now + LINK_PROBE_MAX_FUTURE_SKEW_MS && now - recordedAt <= LINK_PROBE_FRESH_MS)) return null;
  if (probe.latestLatencyIsTimeout) return "unavailable";
  const latency = Number(probe.latestLatencyMs);
  return probe.latestLatencyMs != null && Number.isFinite(latency) && latency >= 0 ? "available" : null;
}

const result = (status: LinkAvailabilityStatus, source: LinkAvailabilitySource, message: string, usableHostIds: Iterable<number> = []): LinkAvailabilityResult => ({
  status, available: status === "available" || status === "degraded", source, message,
  usableHostIds: new Set(Array.from(usableHostIds).filter((id) => Number.isFinite(id) && id > 0)),
  usableMemberIds: new Set<number>(),
});

function resultFromSummary(summary: AvailabilitySummaryInput | null | undefined) {
  if (!summary) return null;
  const statuses: LinkAvailabilityStatus[] = ["disabled", "available", "degraded", "pending", "unavailable"];
  const sources: LinkAvailabilitySource[] = ["probe", "hosts", "config"];
  if (!statuses.includes(summary.status as LinkAvailabilityStatus) || !sources.includes(summary.source as LinkAvailabilitySource)) return null;
  const status = summary.status as LinkAvailabilityStatus;
  const state = result(status, summary.source as LinkAvailabilitySource, String(summary.message || ""));
  state.available = summary.available === undefined ? (status === "available" || status === "degraded") : summary.available === true;
  for (const rawId of summary.usableMemberIds || []) { const id = Number(rawId); if (Number.isInteger(id) && id > 0) state.usableMemberIds.add(id); }
  return state;
}

export function resolveLinkAvailability(input: {
  label: string; enabled: boolean; configurationValid?: boolean; configurationMessage?: string;
  probe?: ProbeInput | null; hostsLoaded: boolean; requiredNodes?: AvailabilityNode[]; alternativeNodeSets?: AlternativeNodeSet[];
}, now = Date.now(), tr: LinkAvailabilityTranslate = defaultTranslate): LinkAvailabilityResult {
  if (!input.enabled) return result("disabled", "config", tr("{0}已停用", [input.label]));
  if (input.configurationValid === false) return result("unavailable", "config", input.configurationMessage || tr("{0}配置不完整", [input.label]));
  const probe = resolveFreshLinkProbe(input.probe, now);
  if (probe === "available") return result("available", "probe", tr("最近一次独立探测可达（{0}ms）", [Math.round(Number(input.probe?.latestLatencyMs) || 0)]));
  if (probe === "unavailable") return result("unavailable", "probe", tr("最近一次独立探测不可达"));
  if (!input.hostsLoaded) return result("pending", "hosts", tr("等待主机状态同步"));

  const required = input.requiredNodes || [], alternatives = input.alternativeNodeSets || [];
  const usableHostIds = new Set<number>();
  required.filter((n) => n.available).forEach((n) => usableHostIds.add(n.id));
  alternatives.forEach((s) => s.nodes.filter((n) => n.available).forEach((n) => usableHostIds.add(n.id)));
  if (required.some((n) => !n.available)) return result("unavailable", "hosts", tr("{0}包含离线的必经主机", [input.label]), usableHostIds);

  let degraded = false;
  for (const set of alternatives) {
    if (!set.nodes.length) return result("unavailable", "config", tr("{0}没有已启用主机", [set.label]), usableHostIds);
    const online = set.nodes.filter((n) => n.available).length;
    if (online === 0) return result("unavailable", "hosts", tr("{0}主机均离线", [set.label]), usableHostIds);
    if (online < set.nodes.length) degraded = true;
  }
  return degraded
    ? result("degraded", "hosts", tr("{0}可用，部分备用主机离线", [input.label]), usableHostIds)
    : result("available", "hosts", tr("{0}包含的主机均在线", [input.label]), usableHostIds);
}

const normalizeGroupMode = (g: any): "port" | "chain" | "failover" | "entry" | "exit" => {
  const m = String(g?.groupMode || g?.mode || "failover").toLowerCase();
  return m === "port" || m === "chain" || m === "entry" || m === "exit" ? m : "failover";
};
const enabledMembers = (g: any) => (Array.isArray(g?.members) ? g.members : []).filter((m: any) => m?.isEnabled !== false);
const memberRecordAvailable = (g: any, m: any, hostById: Map<number, any>, tunnelById: Map<number, any>) => {
  const tunnel = Number(m?.tunnelId || 0) > 0 ? tunnelById.get(Number(m.tunnelId)) : null;
  return !!forwardGroupDdnsHostValue(hostById.get(Number(m?.hostId || tunnel?.entryHostId || 0)), normalizeForwardGroupRecordType(g?.recordType));
};
const uniquePositiveIds = (values: unknown[]) => Array.from(new Set<number>(values.map(Number).filter((id) => Number.isFinite(id) && id > 0)));
const tunnelRouteHostIds = (t: any): number[] => {
  const explicit = Array.isArray(t?.hopHostIds) ? uniquePositiveIds(t.hopHostIds) : [];
  if (explicit.length) return explicit;
  const embedded = Array.isArray(t?.hopHosts) ? uniquePositiveIds(t.hopHosts.map((h: any) => h?.id)) : [];
  return embedded.length ? embedded : uniquePositiveIds([t?.entryHostId, t?.exitHostId]);
};
const groupModeLabel = (mode: "entry" | "exit" | "failover", tr: LinkAvailabilityTranslate) =>
  tr(mode === "entry" ? "入口组" : mode === "exit" ? "出口组" : "转发组");
const memberNode = (m: any, hostById: Map<number, any>, tunnelAvail: Map<number, LinkAvailabilityResult>): AvailabilityNode | null => {
  const tid = Number(m?.tunnelId || 0);
  if (tid > 0) {
    const ts = tunnelAvail.get(tid);
    if (ts) return { id: tid, available: ts.available };
    return { id: tid, available: Number(m?.host?.id || 0) > 0 && m?.host?.isOnline === true };
  }
  const hid = Number(m?.hostId || 0);
  return hid > 0 ? { id: hid, available: hostById.get(hid)?.isOnline === true } : null;
};
const endpointHostMembers = (g: any, hostById: Map<number, any>, tunnelById: Map<number, any>) => {
  const hasDomain = !!String(g?.domain || "").trim();
  return enabledMembers(g).filter((m: any) => Number(m?.hostId || 0) > 0 && (normalizeGroupMode(g) !== "entry" || !hasDomain || memberRecordAvailable(g, m, hostById, tunnelById)));
};

export function buildLinkAvailabilityIndex(
  input: { hosts?: any[]; tunnels?: any[]; groups?: any[]; isTunnelSupported?: (tunnel: any) => boolean; now?: number },
  tr: LinkAvailabilityTranslate = defaultTranslate,
) {
  const hostsLoaded = Array.isArray(input.hosts), tunnels = input.tunnels || [], now = input.now ?? Date.now();
  const hostById = new Map<number, any>(), groupById = new Map<number, any>();
  const addHost = (host: any, preferExisting = true) => {
    const id = Number(host?.id || 0);
    if (id <= 0) return;
    const existing = hostById.get(id);
    hostById.set(id, preferExisting && existing ? { ...host, ...existing } : { ...existing, ...host });
  };
  for (const h of input.hosts || []) addHost(h, false);
  for (const t of tunnels) {
    for (const h of [...(Array.isArray(t?.hopHosts) ? t.hopHosts : []), ...(Array.isArray(t?.entryHosts) ? t.entryHosts : []), ...(Array.isArray(t?.exitHosts) ? t.exitHosts : []), t?.entryHost, t?.exitHost, ...(Array.isArray(t?.loadBalanceExits) ? t.loadBalanceExits.map((e: any) => e?.host) : [])]) addHost(h);
    for (const g of [t?.entryGroup, t?.exitGroup]) {
      if (Number(g?.id || 0) > 0) groupById.set(Number(g.id), g);
      for (const m of Array.isArray(g?.members) ? g.members : []) addHost(m?.host);
    }
  }
  for (const g of input.groups || []) {
    groupById.set(Number(g.id), g);
    for (const m of Array.isArray(g?.members) ? g.members : []) addHost(m?.host);
  }
  const groups = Array.from(groupById.values());
  const tunnelById = new Map<number, any>(tunnels.map((t: any) => [Number(t.id), t]));
  const tunnelAvailabilityById = new Map<number, LinkAvailabilityResult>();
  const groupAvailabilityById = new Map<number, LinkAvailabilityResult>();
  const hostNode = (id: number): AvailabilityNode => ({ id, available: hostById.get(id)?.isOnline === true });

  for (const tunnel of tunnels) {
    const routeHostIds = tunnelRouteHostIds(tunnel), requiredHostIds = new Set<number>(routeHostIds);
    const alternativeNodeSets: AlternativeNodeSet[] = [];
    const entryGroupId = Number(tunnel?.entryGroupId || 0), exitGroupId = Number(tunnel?.exitGroupId || 0);
    const entryGroup = entryGroupId > 0 ? groupById.get(entryGroupId) : null, exitGroup = exitGroupId > 0 ? groupById.get(exitGroupId) : null;
    let configurationValid = routeHostIds.length >= 2, configurationMessage = tr("隧道至少需要入口和出口主机");

    if (String(tunnel?.relayMode || "").toLowerCase() === "failover" && routeHostIds.length >= 4) {
      const relayIds = routeHostIds.slice(1, -1);
      relayIds.forEach((id) => requiredHostIds.delete(id));
      alternativeNodeSets.push({ label: tr("中转"), nodes: relayIds.map(hostNode) });
    }
    const multiEntryIds = Array.isArray(tunnel?.entryHostIds) ? uniquePositiveIds(tunnel.entryHostIds) : [];
    if (entryGroupId > 0 && !entryGroup) {
      if (multiEntryIds.length > 0) {
        if (routeHostIds.length) requiredHostIds.delete(routeHostIds[0]);
        alternativeNodeSets.push({ label: tr("多入口"), nodes: multiEntryIds.map(hostNode) });
      } else { configurationValid = false; configurationMessage = tr("关联入口组不存在"); }
    } else if (entryGroup) {
      const isInternal = String(entryGroup.name || "").startsWith("__tunnel_entry_");
      if (!entryGroup.isEnabled || normalizeGroupMode(entryGroup) !== "entry" || (!isInternal && !String(entryGroup.domain || "").trim())) {
        configurationValid = false; configurationMessage = tr("关联入口组配置不可用");
      }
      if (routeHostIds.length) requiredHostIds.delete(routeHostIds[0]);
      alternativeNodeSets.push({ label: tr(isInternal ? "多入口" : "入口组"), nodes: endpointHostMembers(entryGroup, hostById, tunnelById).map((m: any) => hostNode(Number(m.hostId))) });
    } else if (multiEntryIds.length > 1) {
      if (routeHostIds.length) requiredHostIds.delete(routeHostIds[0]);
      alternativeNodeSets.push({ label: tr("多入口"), nodes: multiEntryIds.map(hostNode) });
    }

    if (exitGroupId > 0 && !exitGroup) {
      configurationValid = false; configurationMessage = tr("关联出口组不存在");
    } else if (exitGroup) {
      const groupMembers = endpointHostMembers(exitGroup, hostById, tunnelById);
      const members = normalizeExitGroupStrategy(exitGroup.exitStrategy) === "none" ? groupMembers.slice(0, 1) : groupMembers;
      if (!exitGroup.isEnabled || normalizeGroupMode(exitGroup) !== "exit") { configurationValid = false; configurationMessage = tr("关联出口组配置不可用"); }
      if (routeHostIds.length) requiredHostIds.delete(routeHostIds[routeHostIds.length - 1]);
      alternativeNodeSets.push({ label: tr("出口组"), nodes: members.map((m: any) => hostNode(Number(m.hostId))) });
    } else if (tunnel?.loadBalanceEnabled && normalizeExitGroupStrategy(tunnel?.loadBalanceStrategy) !== "none") {
      const exitIds = uniquePositiveIds([
        routeHostIds[routeHostIds.length - 1] || tunnel?.exitHostId || 0,
        ...(Array.isArray(tunnel?.loadBalanceExits) ? tunnel.loadBalanceExits.filter((i: any) => i?.isEnabled !== false).map((i: any) => i?.hostId || i?.host?.id || 0) : []),
      ]);
      exitIds.forEach((id) => requiredHostIds.delete(id));
      alternativeNodeSets.push({ label: tr("多出口"), nodes: exitIds.map(hostNode) });
    }

    tunnelAvailabilityById.set(Number(tunnel.id), resolveLinkAvailability({
      label: tr("隧道"), enabled: tunnel?.isEnabled !== false && input.isTunnelSupported?.(tunnel) !== false,
      configurationValid, configurationMessage, probe: tunnel, hostsLoaded,
      requiredNodes: Array.from(requiredHostIds).map(hostNode), alternativeNodeSets,
    }, now, tr));
  }

  for (const group of groups) {
    const mode = normalizeGroupMode(group), members = enabledMembers(group);
    const memberNodes = new Map<number, AvailabilityNode>();
    for (const m of members) { const n = memberNode(m, hostById, tunnelAvailabilityById); if (n) memberNodes.set(Number(m.id), n); }
    let eligibleMemberIds = new Set<number>(members.map((m: any) => Number(m.id)));
    let healthSelectedMemberIds: Set<number> | null = null;
    let state: LinkAvailabilityResult;

    if (mode === "chain") {
      const entryGroupId = Number(group?.entryGroupId || 0), entryGroup = entryGroupId > 0 ? groupById.get(entryGroupId) : null;
      const configurationValid = members.length >= (entryGroupId > 0 ? 1 : 2) && memberNodes.size === members.length
        && (entryGroupId <= 0 || !!entryGroup) && (!entryGroup || (entryGroup.isEnabled !== false && normalizeGroupMode(entryGroup) === "entry" && !!String(entryGroup.domain || "").trim()));
      state = resolveLinkAvailability({
        label: tr("转发链"), enabled: group?.isEnabled !== false, configurationValid,
        configurationMessage: entryGroupId > 0 && !entryGroup ? tr("关联入口组不存在") : entryGroup ? tr("转发链至少需要一个链路成员及可用入口组") : tr("转发链至少需要两个链路成员"),
        probe: group, hostsLoaded, requiredNodes: Array.from(memberNodes.values()),
        alternativeNodeSets: entryGroup ? [{ label: tr("入口组"), nodes: endpointHostMembers(entryGroup, hostById, tunnelById).map((m: any) => hostNode(Number(m.hostId))) }] : [],
      }, now, tr);
    } else if (mode === "port") {
      const entryGroupId = Number(group?.entryGroupId || 0), entryGroup = entryGroupId > 0 ? groupById.get(entryGroupId) : null, parallel = entryGroupId > 0;
      const nodes = Array.from(memberNodes.values());
      state = resolveLinkAvailability({
        label: tr("端口转发"), enabled: group?.isEnabled !== false,
        configurationValid: parallel ? members.length > 0 && memberNodes.size === members.length && !!entryGroup && entryGroup.isEnabled !== false && normalizeGroupMode(entryGroup) === "entry" : members.length === 1 && memberNodes.size === 1,
        configurationMessage: parallel ? tr("端口转发需要配置单台主机或有效入口组") : tr("端口转发需要一台所属主机"),
        hostsLoaded, requiredNodes: parallel ? [] : nodes, alternativeNodeSets: parallel ? [{ label: tr("入口组"), nodes }] : [],
      }, now, tr);
    } else {
      const modeLabel = groupModeLabel(mode, tr);
      let candidates = members, configurationValid = members.length > 0, configurationMessage = tr("{0}没有已启用成员", [modeLabel]);
      if ((mode === "entry" || mode === "failover") && !String(group?.domain || "").trim()) {
        configurationValid = false; configurationMessage = mode === "entry" ? tr("入口组需要指定入口域名") : tr("转发组需要指定 DDNS 域名");
      }
      if (mode === "entry" || mode === "failover") {
        candidates = candidates.filter((m: any) => memberRecordAvailable(group, m, hostById, tunnelById));
        if (members.length > 0 && candidates.length === 0) { configurationValid = false; configurationMessage = tr("{0} 记录缺少可用成员地址", [String(group?.recordType || "A").toUpperCase()]); }
      }
      if (mode === "exit" && normalizeExitGroupStrategy(group?.exitStrategy) === "none") candidates = candidates.slice(0, 1);
      if (String(group?.lastStatus || "").toLowerCase() === "error") { configurationValid = false; configurationMessage = String(group?.lastMessage || tr("DDNS 同步异常")); }
      if (group?.chinaHealthCheckEnabled) {
        const statusOf = (m: any) => String(m?.chinaHealthStatus || "unknown").toLowerCase();
        const healthy = candidates.filter((m: any) => statusOf(m) === "healthy");
        const pending = candidates.some((m: any) => !["healthy", "unhealthy"].includes(statusOf(m)));
        if (healthy.length > 0) { candidates = healthy; if (mode === "entry") healthSelectedMemberIds = new Set(healthy.map((m: any) => Number(m.id))); }
        else if (pending && configurationValid && group?.isEnabled !== false) { groupAvailabilityById.set(Number(group.id), result("pending", "probe", tr("等待入口健康度检测结果"))); continue; }
        else if (configurationValid) { configurationValid = false; configurationMessage = tr("入口健康度检测未通过"); }
      }
      eligibleMemberIds = new Set<number>(candidates.map((m: any) => Number(m.id)));
      const candidateNodes = candidates.map((m: any) => ({ id: Number(m.id), node: memberNodes.get(Number(m.id)) }))
        .filter((item: any) => !!item.node)
        .map((item: any) => ({ ...item.node, available: healthSelectedMemberIds ? healthSelectedMemberIds.has(item.id) : !!item.node.available }));
      state = resolveLinkAvailability({
        label: modeLabel, enabled: group?.isEnabled !== false, configurationValid: configurationValid && candidateNodes.length > 0,
        configurationMessage, hostsLoaded, alternativeNodeSets: [{ label: modeLabel, nodes: candidateNodes }],
      }, now, tr);
    }

    if (state.source === "probe" && state.available) eligibleMemberIds.forEach((id) => state.usableMemberIds.add(id));
    else if (healthSelectedMemberIds && state.available) healthSelectedMemberIds.forEach((id) => state.usableMemberIds.add(id));
    else members.forEach((m: any) => { const id = Number(m.id); if (eligibleMemberIds.has(id) && memberNodes.get(id)?.available) state.usableMemberIds.add(id); });
    groupAvailabilityById.set(Number(group.id), state);
  }

  for (const tunnel of tunnels) {
    if (input.isTunnelSupported?.(tunnel) === false) continue;
    const s = resultFromSummary(tunnel?.availability);
    if (s) tunnelAvailabilityById.set(Number(tunnel.id), s);
  }
  for (const group of groups) {
    const s = resultFromSummary(group?.availability);
    if (s) groupAvailabilityById.set(Number(group.id), s);
  }
  return { tunnelAvailabilityById, groupAvailabilityById };
}
