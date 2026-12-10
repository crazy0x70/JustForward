import * as db from "./db";
import { registerDatabaseCloseHook } from "./dbRuntime";
import { canUseForwardRuleResource, getLinkAccessScope, type LinkAccessScope } from "./linkAccessView";
import { planManualTunnelProbes, type ManualTunnelProbe } from "./tunnelManualProbe";
import { tunnelProbeMethod } from "./linkTestMessages";
import { queryLatestHistoryRows } from "./repositories/latencyHistoryRepository";
import { rowBool as dbBool } from "./repositories/repositoryUtils";
import { parseLatencyEpochMs, TUNNEL_RULE_LATENCY_FRESH_MS } from "./ruleLatency";
import { hostGeoForDisplay } from "./hostGeoDisplay";
import { hostAddressOptions, normalizeHostIp } from "../shared/hostAddresses";
import { linkProbeMethodForRule, normalizeLinkProbeMethod, type LinkProbeMethod } from "../shared/latencyProbe";

const MAX_CHAIN_DEPTH = 8;
const MAX_PATHS = 32;
const PERIODIC_CHAIN_CACHE_TTL_MS = 5_000;
const PERIODIC_CHAIN_CACHE_MAX = 1024;

export type RuleChainedRouteType = "tunnel" | "port" | "chain" | "group";
export type RuleChainedHopItem = { ruleId: number; ruleName: string; routeType: RuleChainedRouteType; sourcePort: number; targetIp: string; targetPort: number };
export type ChainedNodeMeta = { label?: string | null; emoji?: string | null; countryCode?: string | null; region?: string | null; address?: string | null };
export type ChainedNodeTooltipItem = { kind: "cross" | "same-virtual" | "same-dnat"; routeType: RuleChainedRouteType; ruleName: string; sourcePort: number; targetAddr: string; hostLabel?: string };
export type ChainedNodeTooltip = { title: string; lines: string[]; items?: ChainedNodeTooltipItem[] };
export type ChainedPlannedSegment = {
  from: string; to: string; fromHostId: number | null; toHostId: number | null;
  hopIndex: number | null; hopCount: number | null; fromMeta?: ChainedNodeMeta; toMeta?: ChainedNodeMeta; method?: LinkProbeMethod | null;
};
export type ChainedProbeRequest = {
  edgeKey: string; kind: "tunnel-hop" | "forward-via-tunnel"; dispatchHostId: number;
  fromHostId: number | null; toHostId: number | null; from: string; to: string;
  targetIp: string; targetPort: number; method: LinkProbeMethod;
  hopIndex: number; hopCount: number; hopLabel: string; routeLabel: string; pathKeys: string[];
  dnatPassthrough?: boolean; nextEdgeKeys?: string[]; preFailedError?: string | null;
  downstreamRuleId?: number | null; probeTunnelId?: number | null;
};
export type ChainedPeriodicLeg = { ruleId: number; childRuleIds: number[]; isDnatPassthrough: boolean };
export type ResolvedRuleChainedPlan = {
  isChained: boolean; chainItems: RuleChainedHopItem[]; finalTarget: string; finalTargetIp: string;
  sourceLabel: string; targetLabel: string; nodeMeta: Record<string, ChainedNodeMeta>;
  nodeTooltips: Record<string, ChainedNodeTooltip>; plannedSegments: ChainedPlannedSegment[];
  probes: ChainedProbeRequest[]; downstreamPeriodicLegs: ChainedPeriodicLeg[];
};
export type ViewerContext = { id: number; role: string } | null | undefined;

type CandidateRuleDescriptor = {
  rule: any; routeType: RuleChainedRouteType; sourcePort: number; isActive: boolean; entryHostIds: number[];
  domainTokens: string[]; group: any | null; entryGroup: any | null; tunnel: any | null; effectiveForwardType: string; runtimeRule: any | null;
};
type PathEdgeDraft = {
  kind: "tunnel-hop" | "forward-via-tunnel"; dispatchHostId: number; fromHostId: number | null; toHostId: number | null;
  from: string; to: string; targetIp: string; targetPort: number; method: LinkProbeMethod;
  dnatPassthrough?: boolean; preFailedError?: string | null; downstreamRuleId?: number | null; probeTunnelId?: number | null;
};
type CompletePathDraft = { key: string; edges: PathEdgeDraft[]; chainItems: RuleChainedHopItem[]; finalTarget: string; finalTargetIp: string; finalTargetLabel: string; periodicLegs: ChainedPeriodicLeg[] };
type TopologyContext = {
  hostById: Map<number, any>; hostTokensById: Map<number, Set<string>>; viewerVisibleHostIds: Set<number> | null;
  tunnelById: Map<number, any>; groupById: Map<number, any>;
  tunnelHopsById: Map<number, any[]>; tunnelExitsById: Map<number, any[]>; childRulesByTemplateId: Map<number, any[]>;
  candidates: CandidateRuleDescriptor[]; nodeMeta: Record<string, ChainedNodeMeta>; nodeTooltips: Record<string, ChainedNodeTooltip>;
};

const periodicChainCache = new Map<string, { expiresAt: number; value: { isChained: boolean; legs: ChainedPeriodicLeg[] } }>();
registerDatabaseCloseHook(() => periodicChainCache.clear());

const positiveId = (value: unknown): number => { const n = Number(value || 0); return Number.isInteger(n) && n > 0 ? n : 0; };

export function normalizeAddressToken(value: unknown): string {
  const raw = String(value || "").trim().replace(/^tcp:\/\//i, "").replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase();
  return raw ? (normalizeHostIp(raw, "ipv6") || normalizeHostIp(raw, "ipv4") || raw) : "";
}

export function isLoopbackAddressToken(token: string): boolean {
  if (!token) return false;
  if (["localhost", "ip6-localhost", "::1", "0:0:0:0:0:0:0:1", "127.0.0.1"].includes(token)) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(token) && token.startsWith("127.");
}

function formatAddressWithPort(address: string, port: number): string {
  const clean = String(address || "").trim().replace(/^\[|\]$/g, "");
  if (!clean) return port > 0 ? `:${port}` : "";
  const formattedHost = clean.includes(":") ? `[${clean}]` : clean;
  return port > 0 ? `${formattedHost}:${port}` : formattedHost;
}

function protocolsOverlap(upstream: unknown, candidate: unknown): boolean {
  const a = String(upstream || "both").trim().toLowerCase();
  const b = String(candidate || "both").trim().toLowerCase();
  return !a || a === "both" || !b || b === "both" || a === b;
}

const hostDisplayLabel = (host: any | null | undefined, hostId?: number) => {
  const id = positiveId(host?.id ?? hostId);
  return String(host?.name || (id > 0 ? `主机 #${id}` : "")).trim() || "节点";
};
const normalizeCountryCode = (value: unknown) => { const c = String(value || "").trim().toUpperCase(); return /^[A-Z]{2}$/.test(c) ? c : ""; };
const countryCodeToEmoji = (countryCode: unknown) => { const c = normalizeCountryCode(countryCode); return c ? String.fromCodePoint(...[...c].map((ch) => 127397 + ch.charCodeAt(0))) : ""; };
const safeHostAddresses = (host: any | null | undefined) => host ? Array.from(new Set([host.entryIp, host.ipv4, host.ipv6, host.ip, host.tunnelEntryIp].map((v) => String(v || "").trim()).filter(Boolean))) : [];

function buildSafeHostNodeMeta(host: any | null | undefined, fallbackLabel?: string): ChainedNodeMeta | undefined {
  const label = host ? hostDisplayLabel(host) : String(fallbackLabel || "").trim();
  if (!label) return undefined;
  const countryCode = normalizeCountryCode(host?.geoCountryCodeOverride || host?.geoCountryCode);
  const region = [host?.geoCountryName || countryCode, host?.geoRegion].map((v) => String(v || "").trim()).filter(Boolean).join(" / ");
  return {
    label, emoji: String(host?.geoEmoji || "").trim() || countryCodeToEmoji(countryCode) || null,
    countryCode: countryCode || null, region: region || null, address: safeHostAddresses(host).join(" / ") || null,
  };
}

function addMetaAliases(target: Record<string, ChainedNodeMeta>, aliases: Array<unknown>, meta: ChainedNodeMeta | undefined) {
  if (!meta) return;
  for (const raw of [...aliases, meta.label]) {
    const text = String(raw || "").trim();
    if (!text) continue;
    target[text] = meta;
    target[text.toLowerCase()] = meta;
  }
}

function recordHostMeta(target: Record<string, ChainedNodeMeta>, host: any | null | undefined, hostId?: number) {
  const id = positiveId(host?.id ?? hostId);
  const meta = buildSafeHostNodeMeta(host, id > 0 ? `主机 #${id}` : undefined);
  if (meta) addMetaAliases(target, [id > 0 ? String(id) : "", id > 0 ? `主机 #${id}` : "", id > 0 ? `主机${id}` : "", ...safeHostAddresses(host)], meta);
  return meta;
}

function addTooltipLine(tooltips: Record<string, ChainedNodeTooltip>, label: string, title: string, line: string, item?: ChainedNodeTooltipItem) {
  const key = String(label || "").trim();
  if (!key || !line) return;
  const existing = tooltips[key];
  if (!existing) { tooltips[key] = { title, lines: [line], ...(item ? { items: [item] } : {}) }; return; }
  if (!existing.lines.includes(line)) {
    existing.lines.push(line);
    if (item) (existing.items ||= []).push(item);
  }
}

function addTokenList(tokens: Set<string>, values: Iterable<unknown>) {
  for (const value of values) {
    const token = normalizeAddressToken(value);
    if (token) tokens.add(token);
  }
}

function collectHostAddressTokens(host: any | null | undefined): Set<string> {
  const tokens = new Set<string>();
  if (!host) return tokens;
  addTokenList(tokens, [host.ip, ...hostAddressOptions(host, "ipv4"), ...hostAddressOptions(host, "ipv6"), host.entryIp, host.tunnelEntryIp, host.ddnsDomain]);
  addTokenList(tokens, String(host.lastDdnsValue || "").split(/[,\s]+/));
  return tokens;
}

function collectGroupDomainTokens(group: any | null | undefined, entryGroup?: any | null): string[] {
  const tokens = new Set<string>();
  addTokenList(tokens, [group?.domain, entryGroup?.domain]);
  for (const source of [group?.lastDdnsValue, entryGroup?.lastDdnsValue]) addTokenList(tokens, String(source || "").split(/[,\s]+/));
  return Array.from(tokens);
}

function enabledHostMemberIds(group: any | null | undefined): number[] {
  if (!group || !Array.isArray(group.members)) return [];
  const seen = new Set<number>();
  const ids: number[] = [];
  for (const member of [...group.members].sort((a, b) => Number(a?.priority || 0) - Number(b?.priority || 0))) {
    if (member?.memberType !== "host" || (member?.isEnabled != null && !dbBool(member.isEnabled, true))) continue;
    const hostId = positiveId(member?.hostId);
    if (hostId > 0 && !seen.has(hostId)) { seen.add(hostId); ids.push(hostId); }
  }
  return ids;
}

function resolveTunnelEntryHostIds(tunnel: any, groupById: Map<number, any>): number[] {
  if (!tunnel) return [];
  const entryGroup = positiveId(tunnel.entryGroupId) > 0 ? groupById.get(positiveId(tunnel.entryGroupId)) : null;
  if (entryGroup && dbBool(entryGroup.isEnabled, true) && String(entryGroup.groupMode || "") === "entry") {
    const ids = enabledHostMemberIds(entryGroup);
    if (ids.length > 0) return ids;
  }
  const primary = positiveId(tunnel.entryHostId);
  return primary > 0 ? [primary] : [];
}

function isRuleEnabledActive(rule: any, group?: any | null, tunnel?: any | null): boolean {
  return !!rule && !dbBool(rule.pendingDelete) && dbBool(rule.isEnabled, true)
    && !dbBool(rule.disabledByTunnel) && !dbBool(rule.disabledByGroup) && !dbBool(rule.disabledByUser)
    && (!group || dbBool(group.isEnabled, true)) && (!tunnel || dbBool(tunnel.isEnabled, true));
}

const isDnatForwardType = (ft: unknown) => ["iptables", "nftables"].includes(String(ft || "").trim().toLowerCase());
const ROUTE_TYPE_LABELS: Record<RuleChainedRouteType, string> = { tunnel: "隧道转发", chain: "转发链", group: "转发组", port: "端口转发" };
const ruleRouteTypeLabel = (rt: RuleChainedRouteType) => ROUTE_TYPE_LABELS[rt];

async function cachedRows(map: Map<number, any[]>, id: number, loader: () => Promise<any>): Promise<any[]> {
  let rows = map.get(id);
  if (!rows) { rows = (await loader().catch(() => [])) as any[]; map.set(id, rows); }
  return rows;
}

function buildTunnelPathSequences(tunnel: any, probes: ManualTunnelProbe[], hostById: Map<number, any>) {
  const hopMethod = tunnelProbeMethod(tunnel);
  const pathKeysOrder: string[] = [];
  const probesByPath = new Map<string, ManualTunnelProbe[]>();
  for (const probe of probes) {
    for (const pathKey of probe.pathKeys || ["default"]) {
      const list = probesByPath.get(pathKey);
      if (list) list.push(probe);
      else { probesByPath.set(pathKey, [probe]); pathKeysOrder.push(pathKey); }
    }
  }
  const sequences: Array<{ key: string; exitHostId: number; edges: PathEdgeDraft[] }> = [];
  for (const pathKey of pathKeysOrder) {
    const ordered = [...(probesByPath.get(pathKey) || [])].sort((a, b) => a.hopIndex - b.hopIndex);
    if (!ordered.length) continue;
    const edges: PathEdgeDraft[] = ordered.map((probe) => ({
      kind: "tunnel-hop", dispatchHostId: probe.fromHostId, fromHostId: probe.fromHostId, toHostId: probe.toHostId,
      from: hostDisplayLabel(hostById.get(probe.fromHostId), probe.fromHostId),
      to: hostDisplayLabel(hostById.get(probe.toHostId), probe.toHostId),
      targetIp: probe.targetIp, targetPort: probe.targetPort, method: hopMethod, probeTunnelId: Number(tunnel.id),
    }));
    sequences.push({ key: pathKey, exitHostId: Number(ordered[ordered.length - 1].toHostId), edges });
  }
  return sequences;
}

async function buildTopologyContext(viewer: ViewerContext): Promise<TopologyContext> {
  const isAdmin = !viewer || viewer.role === "admin";
  const scope: LinkAccessScope | null = isAdmin ? null : await getLinkAccessScope(viewer);
  const [rawRules, hostRows, tunnelRows, groupRows] = await Promise.all([
    db.getForwardRules(isAdmin ? undefined : viewer.id), db.getHosts(), db.getTunnels(), db.getForwardGroups(),
  ]);
  const visibleRules = isAdmin
    ? (rawRules as any[])
    : (rawRules as any[]).filter((rule) => Number(rule?.userId) === Number(viewer.id) && canUseForwardRuleResource(rule, scope!));

  const hostById = new Map<number, any>();
  const hostTokensById = new Map<number, Set<string>>();
  for (const rawHost of hostRows as any[]) {
    const id = positiveId(rawHost?.id);
    if (id <= 0) continue;
    const host = hostGeoForDisplay(rawHost);
    hostById.set(id, host);
    hostTokensById.set(id, collectHostAddressTokens(host));
  }
  let viewerVisibleHostIds: Set<number> | null = null;
  if (!isAdmin && scope) {
    viewerVisibleHostIds = new Set<number>(scope.hostIds);
    for (const groupHosts of scope.groupHostIds?.values() || []) for (const hid of groupHosts) viewerVisibleHostIds.add(hid);
  }
  const indexById = (rows: any[]) => new Map<number, any>(rows.map((r) => [positiveId(r?.id), r]).filter(([id]) => id > 0) as Array<[number, any]>);
  const tunnelById = indexById(tunnelRows as any[]);
  const groupById = indexById(groupRows as any[]);

  const candidates: CandidateRuleDescriptor[] = [];
  for (const rule of visibleRules) {
    const sourcePort = Number(rule?.sourcePort || 0);
    if (!Number.isInteger(sourcePort) || sourcePort <= 0 || sourcePort > 65535) continue;

    if (dbBool(rule?.isForwardGroupTemplate) && positiveId(rule?.forwardGroupId) > 0) {
      const group = groupById.get(positiveId(rule.forwardGroupId)) || null;
      if (!group) continue;
      const mode = String(group.groupMode || "failover").trim().toLowerCase();
      const entryGroup = positiveId(group.entryGroupId) > 0 ? groupById.get(positiveId(group.entryGroupId)) || null : null;
      const groupForwardType = String(group.forwardType || rule.forwardType || "").trim().toLowerCase();

      if (mode === "port" || mode === "chain") {
        const memberIds = enabledHostMemberIds(group);
        const externalEntryIds = mode === "chain" && entryGroup && dbBool(entryGroup.isEnabled, true) && String(entryGroup.groupMode || "") === "entry"
          ? enabledHostMemberIds(entryGroup) : [];
        const entryHostIds = mode === "chain" ? (externalEntryIds.length > 0 ? externalEntryIds : memberIds.slice(0, 1)) : memberIds;
        if (!entryHostIds.length || !memberIds.length) continue;
        candidates.push({
          rule, routeType: mode, sourcePort, isActive: isRuleEnabledActive(rule, group),
          entryHostIds, domainTokens: collectGroupDomainTokens(group, entryGroup),
          group, entryGroup, tunnel: null, effectiveForwardType: groupForwardType, runtimeRule: null,
        });
      } else if (mode === "failover") {
        const runtimeRule = (await db.getForwardGroupRuleForSelfTest(rule, group).catch(() => null))?.rule || null;
        const activeTunnelId = positiveId(runtimeRule?.tunnelId);
        if (activeTunnelId > 0) {
          const tunnel = tunnelById.get(activeTunnelId) || null;
          if (!tunnel) continue;
          const tunnelEntryGroup = positiveId(tunnel.entryGroupId) > 0 ? groupById.get(positiveId(tunnel.entryGroupId)) || null : null;
          candidates.push({
            rule, routeType: "group", sourcePort, isActive: isRuleEnabledActive(rule, group, tunnel),
            entryHostIds: resolveTunnelEntryHostIds(tunnel, groupById), domainTokens: collectGroupDomainTokens(group, tunnelEntryGroup),
            group, entryGroup: tunnelEntryGroup, tunnel, effectiveForwardType: "gost-tunnel", runtimeRule,
          });
        } else {
          const fallbackMember = Array.isArray(group.members) ? group.members.find((m: any) => m?.isEnabled !== false && positiveId(m?.hostId) > 0) : null;
          const hostId = positiveId(runtimeRule?.hostId ?? fallbackMember?.hostId ?? rule.hostId);
          if (hostId <= 0) continue;
          candidates.push({
            rule, routeType: "group", sourcePort, isActive: isRuleEnabledActive(rule, group),
            entryHostIds: [hostId], domainTokens: collectGroupDomainTokens(group, entryGroup),
            group, entryGroup, tunnel: null, effectiveForwardType: String(runtimeRule?.forwardType || groupForwardType).trim().toLowerCase(), runtimeRule,
          });
        }
      }
      continue;
    }

    const tunnelId = positiveId(rule?.tunnelId);
    if (tunnelId > 0) {
      const tunnel = tunnelById.get(tunnelId) || null;
      if (!tunnel) continue;
      const entryGroup = positiveId(tunnel.entryGroupId) > 0 ? groupById.get(positiveId(tunnel.entryGroupId)) || null : null;
      const entryHostIds = resolveTunnelEntryHostIds(tunnel, groupById);
      if (!entryHostIds.length) continue;
      candidates.push({
        rule, routeType: "tunnel", sourcePort, isActive: isRuleEnabledActive(rule, null, tunnel),
        entryHostIds, domainTokens: collectGroupDomainTokens(null, entryGroup),
        group: null, entryGroup, tunnel, effectiveForwardType: "gost-tunnel", runtimeRule: rule,
      });
      continue;
    }

    const hostId = positiveId(rule?.hostId);
    if (hostId > 0) {
      candidates.push({
        rule, routeType: "port", sourcePort, isActive: isRuleEnabledActive(rule),
        entryHostIds: [hostId], domainTokens: [], group: null, entryGroup: null, tunnel: null,
        effectiveForwardType: String(rule.forwardType || "").trim().toLowerCase(), runtimeRule: rule,
      });
    }
  }

  candidates.sort((a, b) => (a.isActive !== b.isActive ? (a.isActive ? -1 : 1) : Number(a.rule.id) - Number(b.rule.id)));
  return {
    hostById, hostTokensById, viewerVisibleHostIds, tunnelById, groupById,
    tunnelHopsById: new Map(), tunnelExitsById: new Map(), childRulesByTemplateId: new Map(),
    candidates, nodeMeta: {}, nodeTooltips: {},
  };
}

function matchDownstreamRule(
  ctx: TopologyContext, fromHostId: number, targetIp: unknown, targetPort: unknown, upstreamProtocol: unknown, visitedRuleIds: Set<number>,
): { descriptor: CandidateRuleDescriptor; matchedEntryHostIds: number[]; matchedViaDomain: boolean } | null {
  const port = Number(targetPort || 0);
  const token = normalizeAddressToken(targetIp);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) return null;
  const loopback = isLoopbackAddressToken(token);
  for (const descriptor of ctx.candidates) {
    const candidateId = positiveId(descriptor.rule?.id);
    if (candidateId <= 0 || visitedRuleIds.has(candidateId) || descriptor.sourcePort !== port || !protocolsOverlap(upstreamProtocol, descriptor.rule?.protocol)) continue;
    if (loopback) {
      if (fromHostId > 0 && descriptor.entryHostIds.includes(fromHostId)) return { descriptor, matchedEntryHostIds: [fromHostId], matchedViaDomain: false };
      continue;
    }
    const hostMatchedIds = descriptor.entryHostIds.filter((hostId) => ctx.hostTokensById.get(hostId)?.has(token));
    if (hostMatchedIds.length > 0) return { descriptor, matchedEntryHostIds: hostMatchedIds, matchedViaDomain: false };
    if (descriptor.domainTokens.includes(token)) return { descriptor, matchedEntryHostIds: descriptor.entryHostIds, matchedViaDomain: true };
  }
  return null;
}

function findHostByAddressToken(ctx: TopologyContext, targetIp: unknown): any | null {
  const token = normalizeAddressToken(targetIp);
  if (!token || isLoopbackAddressToken(token)) return null;
  for (const [hostId, tokens] of ctx.hostTokensById.entries()) {
    if (ctx.viewerVisibleHostIds !== null && !ctx.viewerVisibleHostIds.has(hostId)) continue;
    if (tokens.has(token)) return ctx.hostById.get(hostId) || null;
  }
  return null;
}

const buildEdgeKey = (e: PathEdgeDraft) => [e.kind, e.dispatchHostId, e.fromHostId ?? e.from, e.toHostId ?? e.to, e.targetIp, e.targetPort, e.method, e.preFailedError || ""].join("|");
const toHopItem = (rule: any, routeType: RuleChainedRouteType): RuleChainedHopItem => ({
  ruleId: Number(rule.id), ruleName: String(rule.name || `规则 #${rule.id}`), routeType,
  sourcePort: Number(rule.sourcePort || 0), targetIp: String(rule.targetIp || "").trim(), targetPort: Number(rule.targetPort || 0),
});
const emptyUnchainedPlan = (): ResolvedRuleChainedPlan => ({
  isChained: false, chainItems: [], finalTarget: "", finalTargetIp: "", sourceLabel: "", targetLabel: "",
  nodeMeta: {}, nodeTooltips: {}, plannedSegments: [], probes: [], downstreamPeriodicLegs: [],
});

export async function resolveRuleChainedPlan(rootRule: any, viewer: ViewerContext, options: { runtimeRule?: any } = {}): Promise<ResolvedRuleChainedPlan> {
  if (!rootRule) return emptyUnchainedPlan();
  let runtimeRule = options.runtimeRule || rootRule;
  if (!positiveId(runtimeRule?.tunnelId) && dbBool(rootRule?.isForwardGroupTemplate) && positiveId(rootRule?.forwardGroupId) > 0) {
    const group = await db.getForwardGroupById(positiveId(rootRule.forwardGroupId)).catch(() => null) as any;
    if (group && String(group.groupMode || "failover") === "failover") {
      try {
        const selected = await db.getForwardGroupRuleForSelfTest(rootRule, group);
        if (selected?.rule) runtimeRule = selected.rule;
      } catch { return emptyUnchainedPlan(); }
    }
  }
  const rootTunnelId = positiveId(runtimeRule?.tunnelId);
  if (rootTunnelId <= 0) return emptyUnchainedPlan();

  const ctx = await buildTopologyContext(viewer);
  const rootTunnel = ctx.tunnelById.get(rootTunnelId) || await db.getTunnelById(rootTunnelId).catch(() => null);
  if (!rootTunnel) return emptyUnchainedPlan();

  const rootEntryHostIds = resolveTunnelEntryHostIds(rootTunnel, ctx.groupById);
  const [rootHops, rootExits] = await Promise.all([
    cachedRows(ctx.tunnelHopsById, rootTunnelId, () => db.getTunnelHops(rootTunnelId)),
    cachedRows(ctx.tunnelExitsById, rootTunnelId, () => db.getTunnelExitNodes(rootTunnelId)),
  ]);
  let rootTunnelProbes: ManualTunnelProbe[];
  try { rootTunnelProbes = planManualTunnelProbes({ tunnel: rootTunnel, hops: rootHops, exits: rootExits, entryHostIds: rootEntryHostIds, hosts: ctx.hostById }); }
  catch { return emptyUnchainedPlan(); }

  const rootSequences = buildTunnelPathSequences(rootTunnel, rootTunnelProbes, ctx.hostById);
  if (!rootSequences.length) return emptyUnchainedPlan();

  const rootHopItem = toHopItem(rootRule, positiveId(rootRule.forwardGroupId) > 0 ? "group" : "tunnel");
  const completePaths: CompletePathDraft[] = [];
  let matchedAnyDownstream = false;
  let pathCounter = 0;

  const pushCompletePath = (draft: Omit<CompletePathDraft, "key">) => {
    if (completePaths.length >= MAX_PATHS) return;
    completePaths.push({ key: `cp-${++pathCounter}`, ...draft });
  };
  const addCrossTooltip = (entryLabel: string, routeType: RuleChainedRouteType, item: RuleChainedHopItem, targetAddr: string) => {
    addTooltipLine(ctx.nodeTooltips, entryLabel, entryLabel, `${ruleRouteTypeLabel(routeType)}：${item.ruleName} (:${item.sourcePort} → ${targetAddr})`, {
      kind: "cross", routeType, ruleName: item.ruleName, sourcePort: item.sourcePort, targetAddr,
    });
  };

  type ExpandState = {
    currentHostId: number; currentNodeLabel: string; currentUiFromHostId: number | null; currentRule: any;
    edges: PathEdgeDraft[]; chainItems: RuleChainedHopItem[]; visitedRuleIds: Set<number>;
    periodicLegs: ChainedPeriodicLeg[]; collectPeriodicLegs: boolean; depth: number;
  };

  const expandFromTail = async (state: ExpandState): Promise<void> => {
    if (completePaths.length >= MAX_PATHS) return;
    const targetIp = String(state.currentRule?.targetIp || "").trim().replace(/^\[(.*)\]$/, "$1");
    const targetPort = Number(state.currentRule?.targetPort || 0);
    const currentMethod = linkProbeMethodForRule(state.currentRule);
    const matched = state.depth < MAX_CHAIN_DEPTH
      ? matchDownstreamRule(ctx, state.currentHostId, targetIp, targetPort, state.currentRule?.protocol, state.visitedRuleIds) : null;

    const makeForwardEdge = (to: string, toHostId: number | null, extra?: Partial<PathEdgeDraft>): PathEdgeDraft => ({
      kind: "forward-via-tunnel", dispatchHostId: state.currentHostId, fromHostId: state.currentUiFromHostId,
      toHostId, from: state.currentNodeLabel, to, targetIp, targetPort, method: currentMethod, probeTunnelId: rootTunnelId, ...extra,
    });

    if (!matched) {
      const targetHost = findHostByAddressToken(ctx, targetIp);
      const targetAddr = formatAddressWithPort(targetIp, targetPort);
      const targetLabel = targetHost ? hostDisplayLabel(targetHost) : targetAddr ? `目标 ${targetAddr}` : "目标";
      if (targetHost) recordHostMeta(ctx.nodeMeta, targetHost);
      else addMetaAliases(ctx.nodeMeta, [targetLabel, targetAddr, targetIp, `目标 ${targetAddr}`], { label: targetLabel, address: targetAddr || targetIp || null });
      pushCompletePath({
        edges: [...state.edges, makeForwardEdge(targetLabel, targetHost ? Number(targetHost.id) : null)],
        chainItems: state.chainItems, finalTarget: targetAddr || targetIp, finalTargetIp: targetIp,
        finalTargetLabel: targetLabel, periodicLegs: state.periodicLegs,
      });
      return;
    }

    matchedAnyDownstream = true;
    const { descriptor, matchedEntryHostIds } = matched;
    const downstreamRule = descriptor.rule;
    const downstreamRuleId = Number(downstreamRule.id);
    const downstreamItem = toHopItem(downstreamRule, descriptor.routeType);
    const nextChainItems = [...state.chainItems, downstreamItem];
    const nextVisited = new Set(state.visitedRuleIds).add(downstreamRuleId);
    const downstreamMethod = linkProbeMethodForRule(downstreamRule);
    const downstreamTargetAddr = formatAddressWithPort(String(downstreamRule.targetIp || "").trim(), Number(downstreamRule.targetPort || 0));
    const nextPeriodic = (leg: ChainedPeriodicLeg) => (state.collectPeriodicLegs ? [...state.periodicLegs, leg] : state.periodicLegs);

    // Case C: Another Tunnel Forward
    if (descriptor.tunnel) {
      const nextTunnel = descriptor.tunnel;
      const nextTunnelId = Number(nextTunnel.id);
      const [nextHops, nextExits] = await Promise.all([
        cachedRows(ctx.tunnelHopsById, nextTunnelId, () => db.getTunnelHops(nextTunnelId)),
        cachedRows(ctx.tunnelExitsById, nextTunnelId, () => db.getTunnelExitNodes(nextTunnelId)),
      ]);
      const disabledError = !descriptor.isActive ? "下游隧道转发规则已停用" : null;
      let tunnelProbes: ManualTunnelProbe[] = [];
      try { tunnelProbes = planManualTunnelProbes({ tunnel: nextTunnel, hops: nextHops, exits: nextExits, entryHostIds: matchedEntryHostIds, hosts: ctx.hostById }); }
      catch { tunnelProbes = []; }
      const tunnelSeqs = buildTunnelPathSequences(nextTunnel, tunnelProbes, ctx.hostById);
      if (!tunnelSeqs.length) {
        const entryHostId = matchedEntryHostIds[0];
        const entryHost = ctx.hostById.get(entryHostId);
        const entryLabel = hostDisplayLabel(entryHost, entryHostId);
        recordHostMeta(ctx.nodeMeta, entryHost, entryHostId);
        pushCompletePath({
          edges: [...state.edges, makeForwardEdge(entryLabel, entryHostId, { preFailedError: disabledError || "下游隧道没有可测试的有效链路", downstreamRuleId })],
          chainItems: nextChainItems, finalTarget: downstreamTargetAddr, finalTargetIp: String(downstreamRule.targetIp || "").trim(),
          finalTargetLabel: entryLabel, periodicLegs: [...state.periodicLegs, { ruleId: downstreamRuleId, childRuleIds: [], isDnatPassthrough: false }],
        });
        return;
      }

      for (const seq of tunnelSeqs) {
        if (completePaths.length >= MAX_PATHS) break;
        const firstEntryHostId = Number(seq.edges[0].fromHostId || matchedEntryHostIds[0]);
        const entryHost = ctx.hostById.get(firstEntryHostId);
        const entryLabel = hostDisplayLabel(entryHost, firstEntryHostId);
        recordHostMeta(ctx.nodeMeta, entryHost, firstEntryHostId);
        addCrossTooltip(entryLabel, descriptor.routeType, downstreamItem, downstreamTargetAddr);

        const nextEdges = [...state.edges];
        if (state.currentHostId !== firstEntryHostId) nextEdges.push(makeForwardEdge(entryLabel, firstEntryHostId, { preFailedError: disabledError, downstreamRuleId }));
        for (const hopEdge of seq.edges) {
          const toHost = hopEdge.toHostId ? ctx.hostById.get(hopEdge.toHostId) : null;
          if (toHost) recordHostMeta(ctx.nodeMeta, toHost, hopEdge.toHostId || undefined);
          nextEdges.push({ ...hopEdge, preFailedError: disabledError, downstreamRuleId });
        }
        const exitHost = ctx.hostById.get(seq.exitHostId);
        const exitLabel = hostDisplayLabel(exitHost, seq.exitHostId);
        recordHostMeta(ctx.nodeMeta, exitHost, seq.exitHostId);
        await expandFromTail({
          currentHostId: seq.exitHostId, currentNodeLabel: exitLabel, currentUiFromHostId: seq.exitHostId,
          currentRule: downstreamRule, edges: nextEdges, chainItems: nextChainItems, visitedRuleIds: nextVisited,
          periodicLegs: nextPeriodic({ ruleId: downstreamRuleId, childRuleIds: [], isDnatPassthrough: false }),
          collectPeriodicLegs: false, depth: state.depth + 1,
        });
      }
      return;
    }

    // Case B: Forward Chain (`groupMode === "chain"`)
    if (descriptor.routeType === "chain" && descriptor.group) {
      const chainProbes = await db.getForwardGroupChainProbes(Number(descriptor.group.id), { includeFinalTarget: false, templateRule: downstreamRule }).catch(() => [] as any[]);
      const disabledError = !descriptor.isActive ? "下游端口转发规则已停用" : null;
      const isDnat = isDnatForwardType(descriptor.effectiveForwardType) && currentMethod === "tcp" && downstreamMethod === "tcp";
      const childRules = await cachedRows(ctx.childRulesByTemplateId, downstreamRuleId, () => db.getForwardGroupChildRulesForTemplate(downstreamRuleId));
      const activeChildIds = childRules.filter((c: any) => !dbBool(c?.pendingDelete) && dbBool(c?.isEnabled, true)).map((c: any) => Number(c.id));

      for (const entryHostId of matchedEntryHostIds) {
        if (completePaths.length >= MAX_PATHS) break;
        const entryHost = ctx.hostById.get(entryHostId);
        const entryLabel = hostDisplayLabel(entryHost, entryHostId);
        recordHostMeta(ctx.nodeMeta, entryHost, entryHostId);
        addCrossTooltip(entryLabel, "chain", downstreamItem, downstreamTargetAddr);

        const nextEdges = [...state.edges];
        let tailHostId = entryHostId, tailLabel = entryLabel, tailUiHostId: number | null = entryHostId;
        if (state.currentHostId !== entryHostId) {
          nextEdges.push(makeForwardEdge(entryLabel, entryHostId, { dnatPassthrough: isDnat, preFailedError: disabledError, downstreamRuleId }));
        }
        for (const probe of chainProbes) {
          const pFrom = positiveId(probe.fromHostId);
          const matchEdge = String(probe.hopLabel || "").match(/(\d+)\s*->\s*(\d+)/);
          const pTo = matchEdge ? positiveId(matchEdge[2]) : 0;
          if (pFrom <= 0 || pTo <= 0 || (probe.hopIndex === 0 && pFrom !== entryHostId)) continue;
          const pFromHost = ctx.hostById.get(pFrom), pToHost = ctx.hostById.get(pTo);
          recordHostMeta(ctx.nodeMeta, pFromHost, pFrom);
          recordHostMeta(ctx.nodeMeta, pToHost, pTo);
          nextEdges.push({
            kind: "forward-via-tunnel", dispatchHostId: pFrom, fromHostId: pFrom, toHostId: pTo,
            from: hostDisplayLabel(pFromHost, pFrom), to: hostDisplayLabel(pToHost, pTo),
            targetIp: String(probe.targetIp || ""), targetPort: Number(probe.targetPort || 0),
            method: normalizeLinkProbeMethod(probe.method), dnatPassthrough: isDnat,
            preFailedError: disabledError, downstreamRuleId, probeTunnelId: rootTunnelId,
          });
          tailHostId = pTo;
          tailLabel = hostDisplayLabel(pToHost, pTo);
          tailUiHostId = pTo;
        }
        await expandFromTail({
          currentHostId: tailHostId, currentNodeLabel: tailLabel, currentUiFromHostId: tailUiHostId,
          currentRule: downstreamRule, edges: nextEdges, chainItems: nextChainItems, visitedRuleIds: nextVisited,
          periodicLegs: nextPeriodic({ ruleId: downstreamRuleId, childRuleIds: activeChildIds, isDnatPassthrough: isDnat && state.currentHostId !== entryHostId }),
          collectPeriodicLegs: state.collectPeriodicLegs, depth: state.depth + 1,
        });
      }
      return;
    }

    // Case A: Port Forward
    const isPortGroup = descriptor.group && String(descriptor.group.groupMode || "") === "port";
    const childRules = isPortGroup ? await cachedRows(ctx.childRulesByTemplateId, downstreamRuleId, () => db.getForwardGroupChildRulesForTemplate(downstreamRuleId)) : [];

    for (const entryHostId of matchedEntryHostIds) {
      if (completePaths.length >= MAX_PATHS) break;
      const entryHost = ctx.hostById.get(entryHostId);
      const entryLabel = hostDisplayLabel(entryHost, entryHostId);
      recordHostMeta(ctx.nodeMeta, entryHost, entryHostId);

      let preFailedError: string | null = !descriptor.isActive ? "下游端口转发规则已停用" : null;
      let matchedChildId = 0;
      if (!preFailedError && isPortGroup) {
        const child = childRules.find((r: any) => Number(r?.hostId) === entryHostId && !dbBool(r?.pendingDelete) && dbBool(r?.isEnabled, true));
        if (!child) preFailedError = "下游端口转发规则尚未同步";
        else matchedChildId = Number(child.id);
      }
      const isDnat = isDnatForwardType(descriptor.effectiveForwardType) && currentMethod === "tcp" && downstreamMethod === "tcp";
      const childIdsForPeriodic = matchedChildId > 0 ? [matchedChildId]
        : descriptor.runtimeRule && Number(descriptor.runtimeRule.id) !== downstreamRuleId ? [Number(descriptor.runtimeRule.id)] : [];

      if (state.currentHostId !== entryHostId) {
        addCrossTooltip(entryLabel, descriptor.routeType, downstreamItem, downstreamTargetAddr);
        await expandFromTail({
          currentHostId: entryHostId, currentNodeLabel: entryLabel, currentUiFromHostId: entryHostId,
          currentRule: downstreamRule,
          edges: [...state.edges, makeForwardEdge(entryLabel, entryHostId, { dnatPassthrough: isDnat, preFailedError, downstreamRuleId })],
          chainItems: nextChainItems, visitedRuleIds: nextVisited,
          periodicLegs: nextPeriodic({ ruleId: downstreamRuleId, childRuleIds: childIdsForPeriodic, isDnatPassthrough: isDnat }),
          collectPeriodicLegs: state.collectPeriodicLegs, depth: state.depth + 1,
        });
      } else if (!isDnat) {
        const virtualLabel = `${downstreamItem.ruleName} (:${downstreamItem.sourcePort})`;
        addMetaAliases(ctx.nodeMeta, [virtualLabel], { ...(buildSafeHostNodeMeta(entryHost, entryLabel) || {}), label: virtualLabel, address: formatAddressWithPort(targetIp, downstreamItem.sourcePort) });
        addTooltipLine(ctx.nodeTooltips, virtualLabel, downstreamItem.ruleName, `${entryLabel} · ${ruleRouteTypeLabel(descriptor.routeType)} :${downstreamItem.sourcePort} → ${downstreamTargetAddr}`, {
          kind: "same-virtual", routeType: descriptor.routeType, ruleName: downstreamItem.ruleName, sourcePort: downstreamItem.sourcePort, targetAddr: downstreamTargetAddr, hostLabel: entryLabel,
        });
        await expandFromTail({
          currentHostId: entryHostId, currentNodeLabel: virtualLabel, currentUiFromHostId: null,
          currentRule: downstreamRule, edges: [...state.edges, makeForwardEdge(virtualLabel, null, { preFailedError, downstreamRuleId })],
          chainItems: nextChainItems, visitedRuleIds: nextVisited,
          periodicLegs: nextPeriodic({ ruleId: downstreamRuleId, childRuleIds: childIdsForPeriodic, isDnatPassthrough: false }),
          collectPeriodicLegs: state.collectPeriodicLegs, depth: state.depth + 1,
        });
      } else {
        addTooltipLine(ctx.nodeTooltips, state.currentNodeLabel, state.currentNodeLabel, `本机串联 ${ruleRouteTypeLabel(descriptor.routeType)}：${downstreamItem.ruleName} (:${downstreamItem.sourcePort} → ${downstreamTargetAddr})`, {
          kind: "same-dnat", routeType: descriptor.routeType, ruleName: downstreamItem.ruleName, sourcePort: downstreamItem.sourcePort, targetAddr: downstreamTargetAddr,
        });
        await expandFromTail({
          currentHostId: entryHostId, currentNodeLabel: state.currentNodeLabel, currentUiFromHostId: state.currentUiFromHostId,
          currentRule: downstreamRule, edges: [...state.edges], chainItems: nextChainItems, visitedRuleIds: nextVisited,
          periodicLegs: nextPeriodic({ ruleId: downstreamRuleId, childRuleIds: childIdsForPeriodic, isDnatPassthrough: false }),
          collectPeriodicLegs: state.collectPeriodicLegs, depth: state.depth + 1,
        });
      }
    }
  };

  for (const rootSeq of rootSequences) {
    if (completePaths.length >= MAX_PATHS) break;
    for (const edge of rootSeq.edges) {
      if (edge.fromHostId) recordHostMeta(ctx.nodeMeta, ctx.hostById.get(edge.fromHostId), edge.fromHostId);
      if (edge.toHostId) recordHostMeta(ctx.nodeMeta, ctx.hostById.get(edge.toHostId), edge.toHostId);
    }
    const exitHost = ctx.hostById.get(rootSeq.exitHostId);
    const exitLabel = hostDisplayLabel(exitHost, rootSeq.exitHostId);
    recordHostMeta(ctx.nodeMeta, exitHost, rootSeq.exitHostId);
    await expandFromTail({
      currentHostId: rootSeq.exitHostId, currentNodeLabel: exitLabel, currentUiFromHostId: rootSeq.exitHostId,
      currentRule: rootRule, edges: [...rootSeq.edges], chainItems: [rootHopItem],
      visitedRuleIds: new Set<number>([Number(rootRule.id)]), periodicLegs: [], collectPeriodicLegs: true, depth: 0,
    });
  }

  if (!matchedAnyDownstream || !completePaths.length) return emptyUnchainedPlan();

  const edgeMap = new Map<string, { draft: PathEdgeDraft; hopIndex: number; hopCount: number; pathKeys: Set<string>; nextEdgeKeys: Set<string>; order: number }>();
  let insertOrder = 0;
  for (const path of completePaths) {
    const keysInPath = path.edges.map(buildEdgeKey);
    for (let index = 0; index < path.edges.length; index += 1) {
      const edge = path.edges[index];
      const key = keysInPath[index];
      let record = edgeMap.get(key);
      if (!record) {
        record = { draft: edge, hopIndex: index, hopCount: path.edges.length, pathKeys: new Set(), nextEdgeKeys: new Set(), order: insertOrder++ };
        edgeMap.set(key, record);
      }
      record.pathKeys.add(path.key);
      if (edge.dnatPassthrough && index + 1 < keysInPath.length) record.nextEdgeKeys.add(keysInPath[index + 1]);
    }
  }

  const orderedRecords = Array.from(edgeMap.values()).sort((a, b) => a.hopIndex - b.hopIndex || a.order - b.order);
  const probes: ChainedProbeRequest[] = orderedRecords.map(({ draft, hopIndex, hopCount, pathKeys, nextEdgeKeys }) => ({
    edgeKey: buildEdgeKey(draft), kind: draft.kind, dispatchHostId: draft.dispatchHostId,
    fromHostId: draft.fromHostId, toHostId: draft.toHostId, from: draft.from, to: draft.to,
    targetIp: draft.targetIp, targetPort: draft.targetPort, method: draft.method,
    hopIndex, hopCount, hopLabel: `${hopIndex + 1}/${hopCount} ${draft.fromHostId ?? "rule"}->${draft.toHostId ?? "target"}`,
    routeLabel: `${draft.from} -> ${draft.to}`, pathKeys: Array.from(pathKeys),
    ...(draft.dnatPassthrough ? { dnatPassthrough: true, nextEdgeKeys: Array.from(nextEdgeKeys) } : {}),
    ...(draft.preFailedError ? { preFailedError: draft.preFailedError } : {}),
    ...(draft.downstreamRuleId ? { downstreamRuleId: draft.downstreamRuleId } : {}),
    ...(draft.probeTunnelId ? { probeTunnelId: draft.probeTunnelId } : {}),
  }));
  const lookupMeta = (hostId: number | null, label: string) => (hostId ? ctx.nodeMeta[String(hostId)] : undefined) || ctx.nodeMeta[label] || ctx.nodeMeta[label.toLowerCase()];
  const plannedSegments: ChainedPlannedSegment[] = probes.map((p) => ({
    from: p.from, to: p.to, fromHostId: p.fromHostId, toHostId: p.toHostId, hopIndex: p.hopIndex, hopCount: p.hopCount,
    fromMeta: lookupMeta(p.fromHostId, p.from), toMeta: lookupMeta(p.toHostId, p.to), method: p.method,
  }));

  const primaryPath = completePaths[0];
  const uniqueSources = Array.from(new Set(probes.filter((p) => p.hopIndex === 0).map((p) => p.from).filter(Boolean)));
  const periodicLegByRuleId = new Map<number, ChainedPeriodicLeg>();
  for (const path of completePaths) {
    for (const leg of path.periodicLegs) {
      const existing = periodicLegByRuleId.get(leg.ruleId);
      if (!existing) periodicLegByRuleId.set(leg.ruleId, { ruleId: leg.ruleId, childRuleIds: [...leg.childRuleIds], isDnatPassthrough: leg.isDnatPassthrough });
      else {
        existing.childRuleIds = Array.from(new Set([...existing.childRuleIds, ...leg.childRuleIds]));
        existing.isDnatPassthrough = existing.isDnatPassthrough && leg.isDnatPassthrough;
      }
    }
  }

  return {
    isChained: true, chainItems: primaryPath.chainItems, finalTarget: primaryPath.finalTarget, finalTargetIp: primaryPath.finalTargetIp,
    sourceLabel: uniqueSources.join(" / ") || primaryPath.edges[0]?.from || "", targetLabel: primaryPath.finalTargetLabel,
    nodeMeta: ctx.nodeMeta, nodeTooltips: ctx.nodeTooltips, plannedSegments, probes,
    downstreamPeriodicLegs: Array.from(periodicLegByRuleId.values()),
  };
}

export async function resolveChainedPeriodicDownstreamLatency(rule: any, nowMs = Date.now()): Promise<{ latencyMs: number | null; isTimeout: boolean } | null> {
  const ruleId = positiveId(rule?.id), tunnelId = positiveId(rule?.tunnelId);
  if (ruleId <= 0 || tunnelId <= 0) return null;

  const cacheKey = `${ruleId}:${tunnelId}:${String(rule.targetIp || "").trim().toLowerCase()}:${Number(rule.targetPort || 0)}`;
  let cached = periodicChainCache.get(cacheKey);
  if (!cached || cached.expiresAt <= nowMs) {
    const owner = positiveId(rule?.userId) > 0 ? await db.getUserById(positiveId(rule.userId)).catch(() => null) : null;
    const viewer: ViewerContext = owner ? { id: Number(owner.id), role: String(owner.role || "user") } : { id: Number(rule.userId || 0), role: "user" };
    const plan = await resolveRuleChainedPlan(rule, viewer).catch(() => emptyUnchainedPlan());
    if (periodicChainCache.size >= PERIODIC_CHAIN_CACHE_MAX) periodicChainCache.clear();
    cached = { expiresAt: nowMs + PERIODIC_CHAIN_CACHE_TTL_MS, value: { isChained: plan.isChained, legs: plan.downstreamPeriodicLegs } };
    periodicChainCache.set(cacheKey, cached);
  }
  if (!cached.value.isChained) return null;
  const nonDnatLegs = cached.value.legs.filter((leg) => !leg.isDnatPassthrough);
  const lookupIds = Array.from(new Set(nonDnatLegs.flatMap((leg) => [leg.ruleId, ...leg.childRuleIds]).filter((id) => id > 0)));
  if (!lookupIds.length) return null;

  const latestRows = await queryLatestHistoryRows("tcping_stats", "ruleId", lookupIds, { orderByTime: true }).catch(() => [] as any[]);
  const latestByRuleId = new Map<number, any>(latestRows.map((row) => [positiveId(row?.ruleId), row]).filter(([id]) => id > 0) as Array<[number, any]>);

  let extraLatencyMs = 0;
  let hasAnyFreshSample = false;
  for (const leg of nonDnatLegs) {
    const candidates = [leg.ruleId, ...leg.childRuleIds]
      .map((id) => latestByRuleId.get(id))
      .filter((row) => { const ts = row ? parseLatencyEpochMs(row.recordedAt) : 0; return ts > 0 && nowMs - ts <= TUNNEL_RULE_LATENCY_FRESH_MS; })
      .sort((a, b) => parseLatencyEpochMs(b.recordedAt) - parseLatencyEpochMs(a.recordedAt));
    if (!candidates.length) continue;
    hasAnyFreshSample = true;
    const fresh = candidates[0];
    if (dbBool(fresh.isTimeout) || fresh.latencyMs == null) return { latencyMs: null, isTimeout: true };
    const latency = Number(fresh.latencyMs);
    if (Number.isFinite(latency) && latency >= 0) extraLatencyMs += latency;
  }
  return hasAnyFreshSample ? { latencyMs: Math.round(extraLatencyMs), isTimeout: false } : null;
}
