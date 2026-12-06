import * as db from "./db";
import { registerDatabaseCloseHook } from "./dbRuntime";
import { canUseForwardRuleResource, getLinkAccessScope, type LinkAccessScope } from "./linkAccessView";
import { planManualTunnelProbes, type ManualTunnelProbe } from "./tunnelManualProbe";
import { tunnelProbeMethod } from "./linkTestMessages";
import { queryLatestHistoryRows } from "./repositories/latencyHistoryRepository";
import { TUNNEL_RULE_LATENCY_FRESH_MS } from "./ruleLatency";
import { hostGeoForDisplay } from "./hostGeoDisplay";
import { hostAddressOptions, normalizeHostIp } from "../shared/hostAddresses";
import { linkProbeMethodForRule, type LinkProbeMethod } from "../shared/latencyProbe";

const MAX_CHAIN_DEPTH = 8;
const MAX_PATHS = 32;
const PERIODIC_CHAIN_CACHE_TTL_MS = 5_000;
const PERIODIC_CHAIN_CACHE_MAX = 1024;

export type RuleChainedRouteType = "tunnel" | "port" | "chain" | "group";

export type RuleChainedHopItem = {
  ruleId: number;
  ruleName: string;
  routeType: RuleChainedRouteType;
  sourcePort: number;
  targetIp: string;
  targetPort: number;
};

export type ChainedNodeMeta = {
  label?: string | null;
  emoji?: string | null;
  countryCode?: string | null;
  region?: string | null;
  address?: string | null;
};

export type ChainedNodeTooltipItem = {
  kind: "cross" | "same-virtual" | "same-dnat";
  routeType: RuleChainedRouteType;
  ruleName: string;
  sourcePort: number;
  targetAddr: string;
  hostLabel?: string;
};

export type ChainedNodeTooltip = {
  title: string;
  lines: string[];
  items?: ChainedNodeTooltipItem[];
};

export type ChainedPlannedSegment = {
  from: string;
  to: string;
  fromHostId: number | null;
  toHostId: number | null;
  hopIndex: number | null;
  hopCount: number | null;
  fromMeta?: ChainedNodeMeta;
  toMeta?: ChainedNodeMeta;
  method?: LinkProbeMethod | null;
};

export type ChainedProbeRequest = {
  edgeKey: string;
  kind: "tunnel-hop" | "forward-via-tunnel";
  dispatchHostId: number;
  fromHostId: number | null;
  toHostId: number | null;
  from: string;
  to: string;
  targetIp: string;
  targetPort: number;
  method: LinkProbeMethod;
  hopIndex: number;
  hopCount: number;
  hopLabel: string;
  routeLabel: string;
  pathKeys: string[];
  dnatPassthrough?: boolean;
  nextEdgeKeys?: string[];
  preFailedError?: string | null;
  downstreamRuleId?: number | null;
  probeTunnelId?: number | null;
};

export type ChainedPeriodicLeg = {
  ruleId: number;
  childRuleIds: number[];
  isDnatPassthrough: boolean;
};

export type ResolvedRuleChainedPlan = {
  isChained: boolean;
  chainItems: RuleChainedHopItem[];
  finalTarget: string;
  finalTargetIp: string;
  sourceLabel: string;
  targetLabel: string;
  nodeMeta: Record<string, ChainedNodeMeta>;
  nodeTooltips: Record<string, ChainedNodeTooltip>;
  plannedSegments: ChainedPlannedSegment[];
  probes: ChainedProbeRequest[];
  downstreamPeriodicLegs: ChainedPeriodicLeg[];
};

export type ViewerContext = { id: number; role: string } | null | undefined;

type CandidateRuleDescriptor = {
  rule: any;
  routeType: RuleChainedRouteType;
  sourcePort: number;
  isActive: boolean;
  entryHostIds: number[];
  domainTokens: string[];
  group: any | null;
  entryGroup: any | null;
  tunnel: any | null;
  effectiveForwardType: string;
  runtimeRule: any | null;
};

type PathEdgeDraft = {
  kind: "tunnel-hop" | "forward-via-tunnel";
  dispatchHostId: number;
  fromHostId: number | null;
  toHostId: number | null;
  from: string;
  to: string;
  targetIp: string;
  targetPort: number;
  method: LinkProbeMethod;
  dnatPassthrough?: boolean;
  preFailedError?: string | null;
  downstreamRuleId?: number | null;
  probeTunnelId?: number | null;
};

type CompletePathDraft = {
  key: string;
  edges: PathEdgeDraft[];
  chainItems: RuleChainedHopItem[];
  finalTarget: string;
  finalTargetIp: string;
  finalTargetLabel: string;
  periodicLegs: ChainedPeriodicLeg[];
};

type TopologyContext = {
  hostById: Map<number, any>;
  hostTokensById: Map<number, Set<string>>;
  viewerVisibleHostIds: Set<number> | null;
  tunnelById: Map<number, any>;
  groupById: Map<number, any>;
  tunnelHopsById: Map<number, any[]>;
  tunnelExitsById: Map<number, any[]>;
  childRulesByTemplateId: Map<number, any[]>;
  candidates: CandidateRuleDescriptor[];
  nodeMeta: Record<string, ChainedNodeMeta>;
  nodeTooltips: Record<string, ChainedNodeTooltip>;
};

const periodicChainCache = new Map<string, { expiresAt: number; value: { isChained: boolean; legs: ChainedPeriodicLeg[] } }>();

registerDatabaseCloseHook(() => {
  periodicChainCache.clear();
});

export function clearRuleChainedTopologyCache() {
  periodicChainCache.clear();
}

function dbBool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  return value === true || value === 1 || value === "1" || String(value).trim().toLowerCase() === "true";
}

function positiveId(value: unknown): number {
  const n = Number(value || 0);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

export function normalizeAddressToken(value: unknown): string {
  const raw = String(value || "")
    .trim()
    .replace(/^tcp:\/\//i, "")
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "")
    .toLowerCase();
  if (!raw) return "";
  return normalizeHostIp(raw, "ipv6") || normalizeHostIp(raw, "ipv4") || raw;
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
  if (!a || a === "both" || !b || b === "both") return true;
  if (a === b) return true;
  return false;
}

function hostDisplayLabel(host: any | null | undefined, hostId?: number): string {
  const id = positiveId(host?.id ?? hostId);
  return String(host?.name || (id > 0 ? `主机 #${id}` : "")).trim() || "节点";
}

function normalizeCountryCode(value: unknown): string {
  const code = String(value || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : "";
}

function countryCodeToEmoji(countryCode: unknown): string {
  const code = normalizeCountryCode(countryCode);
  if (!code) return "";
  return String.fromCodePoint(...[...code].map((char) => 127397 + char.charCodeAt(0)));
}

function safeHostAddresses(host: any | null | undefined): string[] {
  if (!host) return [];
  return Array.from(new Set(
    [host.entryIp, host.ipv4, host.ipv6, host.ip, host.tunnelEntryIp]
      .map((value) => String(value || "").trim())
      .filter(Boolean),
  ));
}

function buildSafeHostNodeMeta(host: any | null | undefined, fallbackLabel?: string): ChainedNodeMeta | undefined {
  const label = host ? hostDisplayLabel(host) : String(fallbackLabel || "").trim();
  if (!label) return undefined;
  const countryCode = normalizeCountryCode(host?.geoCountryCodeOverride || host?.geoCountryCode);
  const region = [host?.geoCountryName || countryCode, host?.geoRegion]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(" / ");
  return {
    label,
    emoji: String(host?.geoEmoji || "").trim() || countryCodeToEmoji(countryCode) || null,
    countryCode: countryCode || null,
    region: region || null,
    address: safeHostAddresses(host).join(" / ") || null,
  };
}

function addMetaAliases(
  target: Record<string, ChainedNodeMeta>,
  aliases: Array<unknown>,
  meta: ChainedNodeMeta | undefined,
) {
  if (!meta) return;
  const keys = new Set<string>();
  for (const alias of aliases) {
    const text = String(alias || "").trim();
    if (!text) continue;
    keys.add(text);
    keys.add(text.toLowerCase());
  }
  const label = String(meta.label || "").trim();
  if (label) {
    keys.add(label);
    keys.add(label.toLowerCase());
  }
  for (const key of keys) {
    if (key) target[key] = meta;
  }
}

function recordHostMeta(
  target: Record<string, ChainedNodeMeta>,
  host: any | null | undefined,
  hostId?: number,
) {
  const id = positiveId(host?.id ?? hostId);
  const meta = buildSafeHostNodeMeta(host, id > 0 ? `主机 #${id}` : undefined);
  if (!meta) return meta;
  addMetaAliases(target, [
    id > 0 ? String(id) : "",
    id > 0 ? `主机 #${id}` : "",
    id > 0 ? `主机${id}` : "",
    ...safeHostAddresses(host),
  ], meta);
  return meta;
}

function addTooltipLine(
  tooltips: Record<string, ChainedNodeTooltip>,
  label: string,
  title: string,
  line: string,
  item?: ChainedNodeTooltipItem,
) {
  const key = String(label || "").trim();
  if (!key || !line) return;
  const existing = tooltips[key];
  if (!existing) {
    tooltips[key] = { title, lines: [line], ...(item ? { items: [item] } : {}) };
    return;
  }
  if (!existing.lines.includes(line)) {
    existing.lines.push(line);
    if (item) {
      if (!existing.items) existing.items = [];
      existing.items.push(item);
    }
  }
}

function collectHostAddressTokens(host: any | null | undefined): Set<string> {
  const tokens = new Set<string>();
  if (!host) return tokens;
  const rawValues: unknown[] = [
    host.ip,
    ...hostAddressOptions(host, "ipv4"),
    ...hostAddressOptions(host, "ipv6"),
    host.entryIp,
    host.tunnelEntryIp,
    host.ddnsDomain,
  ];
  for (const value of rawValues) {
    const token = normalizeAddressToken(value);
    if (token) tokens.add(token);
  }
  for (const piece of String(host.lastDdnsValue || "").split(/[,\s]+/)) {
    const token = normalizeAddressToken(piece);
    if (token) tokens.add(token);
  }
  return tokens;
}

function collectGroupDomainTokens(group: any | null | undefined, entryGroup?: any | null): string[] {
  const tokens = new Set<string>();
  for (const raw of [group?.domain, entryGroup?.domain]) {
    const token = normalizeAddressToken(raw);
    if (token) tokens.add(token);
  }
  for (const source of [group?.lastDdnsValue, entryGroup?.lastDdnsValue]) {
    for (const piece of String(source || "").split(/[,\s]+/)) {
      const token = normalizeAddressToken(piece);
      if (token) tokens.add(token);
    }
  }
  return Array.from(tokens);
}

function enabledHostMemberIds(group: any | null | undefined): number[] {
  if (!group || !Array.isArray(group.members)) return [];
  const seen = new Set<number>();
  const sorted = [...group.members].sort((a, b) => Number(a?.priority || 0) - Number(b?.priority || 0));
  const ids: number[] = [];
  for (const member of sorted) {
    if (member?.memberType !== "host") continue;
    if (member?.isEnabled != null && !dbBool(member.isEnabled, true)) continue;
    const hostId = positiveId(member?.hostId);
    if (hostId > 0 && !seen.has(hostId)) {
      seen.add(hostId);
      ids.push(hostId);
    }
  }
  return ids;
}

function resolveTunnelEntryHostIds(tunnel: any, groupById: Map<number, any>): number[] {
  if (!tunnel) return [];
  const entryGroupId = positiveId(tunnel.entryGroupId);
  const entryGroup = entryGroupId > 0 ? groupById.get(entryGroupId) : null;
  if (entryGroup && dbBool(entryGroup.isEnabled, true) && String(entryGroup.groupMode || "") === "entry") {
    const ids = enabledHostMemberIds(entryGroup);
    if (ids.length > 0) return ids;
  }
  const primary = positiveId(tunnel.entryHostId);
  return primary > 0 ? [primary] : [];
}

function isRuleEnabledActive(rule: any, group?: any | null, tunnel?: any | null): boolean {
  if (!rule || dbBool(rule.pendingDelete)) return false;
  if (!dbBool(rule.isEnabled, true)) return false;
  if (dbBool(rule.disabledByTunnel) || dbBool(rule.disabledByGroup) || dbBool(rule.disabledByUser)) return false;
  if (group && !dbBool(group.isEnabled, true)) return false;
  if (tunnel && !dbBool(tunnel.isEnabled, true)) return false;
  return true;
}

function isDnatForwardType(forwardType: unknown): boolean {
  const normalized = String(forwardType || "").trim().toLowerCase();
  return normalized === "iptables" || normalized === "nftables";
}

function ruleRouteTypeLabel(routeType: RuleChainedRouteType): string {
  if (routeType === "tunnel") return "隧道转发";
  if (routeType === "chain") return "转发链";
  if (routeType === "group") return "转发组";
  return "端口转发";
}

async function getTunnelHopsCached(ctx: TopologyContext, tunnelId: number): Promise<any[]> {
  let rows = ctx.tunnelHopsById.get(tunnelId);
  if (!rows) {
    rows = (await db.getTunnelHops(tunnelId).catch(() => [])) as any[];
    ctx.tunnelHopsById.set(tunnelId, rows);
  }
  return rows;
}

async function getTunnelExitsCached(ctx: TopologyContext, tunnelId: number): Promise<any[]> {
  let rows = ctx.tunnelExitsById.get(tunnelId);
  if (!rows) {
    rows = (await db.getTunnelExitNodes(tunnelId).catch(() => [])) as any[];
    ctx.tunnelExitsById.set(tunnelId, rows);
  }
  return rows;
}

async function getChildRulesCached(ctx: TopologyContext, templateRuleId: number): Promise<any[]> {
  let rows = ctx.childRulesByTemplateId.get(templateRuleId);
  if (!rows) {
    rows = (await db.getForwardGroupChildRulesForTemplate(templateRuleId).catch(() => [])) as any[];
    ctx.childRulesByTemplateId.set(templateRuleId, rows);
  }
  return rows;
}

function buildTunnelPathSequences(
  tunnel: any,
  probes: ManualTunnelProbe[],
  hostById: Map<number, any>,
): Array<{ key: string; exitHostId: number; edges: PathEdgeDraft[] }> {
  const hopMethod = tunnelProbeMethod(tunnel);
  const pathKeysOrder: string[] = [];
  const probesByPath = new Map<string, ManualTunnelProbe[]>();
  for (const probe of probes) {
    for (const pathKey of probe.pathKeys || ["default"]) {
      if (!probesByPath.has(pathKey)) {
        probesByPath.set(pathKey, []);
        pathKeysOrder.push(pathKey);
      }
      probesByPath.get(pathKey)!.push(probe);
    }
  }
  const sequences: Array<{ key: string; exitHostId: number; edges: PathEdgeDraft[] }> = [];
  for (const pathKey of pathKeysOrder) {
    const ordered = [...(probesByPath.get(pathKey) || [])].sort((a, b) => a.hopIndex - b.hopIndex);
    if (!ordered.length) continue;
    const edges: PathEdgeDraft[] = ordered.map((probe) => {
      const fromHost = hostById.get(probe.fromHostId);
      const toHost = hostById.get(probe.toHostId);
      return {
        kind: "tunnel-hop",
        dispatchHostId: probe.fromHostId,
        fromHostId: probe.fromHostId,
        toHostId: probe.toHostId,
        from: hostDisplayLabel(fromHost, probe.fromHostId),
        to: hostDisplayLabel(toHost, probe.toHostId),
        targetIp: probe.targetIp,
        targetPort: probe.targetPort,
        method: hopMethod,
        probeTunnelId: Number(tunnel.id),
      };
    });
    const lastHop = ordered[ordered.length - 1];
    sequences.push({
      key: pathKey,
      exitHostId: Number(lastHop.toHostId),
      edges,
    });
  }
  return sequences;
}

async function buildTopologyContext(viewer: ViewerContext): Promise<TopologyContext> {
  const isAdmin = !viewer || viewer.role === "admin";
  const scope: LinkAccessScope | null = isAdmin ? null : await getLinkAccessScope(viewer);
  const [rawRules, hostRows, tunnelRows, groupRows] = await Promise.all([
    db.getForwardRules(isAdmin ? undefined : viewer.id),
    db.getHosts(),
    db.getTunnels(),
    db.getForwardGroups(),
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
    if (scope.groupHostIds) {
      for (const groupHosts of scope.groupHostIds.values()) {
        for (const hid of groupHosts) viewerVisibleHostIds.add(hid);
      }
    }
  }

  const tunnelById = new Map<number, any>();
  for (const tunnel of tunnelRows as any[]) {
    const id = positiveId(tunnel?.id);
    if (id > 0) tunnelById.set(id, tunnel);
  }

  const groupById = new Map<number, any>();
  for (const group of groupRows as any[]) {
    const id = positiveId(group?.id);
    if (id > 0) groupById.set(id, group);
  }

  const candidates: CandidateRuleDescriptor[] = [];
  for (const rule of visibleRules) {
    const sourcePort = Number(rule?.sourcePort || 0);
    if (!Number.isInteger(sourcePort) || sourcePort <= 0 || sourcePort > 65535) continue;

    const isTemplate = dbBool(rule?.isForwardGroupTemplate) && positiveId(rule?.forwardGroupId) > 0;
    if (isTemplate) {
      const group = groupById.get(positiveId(rule.forwardGroupId)) || null;
      if (!group) continue;
      const mode = String(group.groupMode || "failover").trim().toLowerCase();
      const entryGroupId = positiveId(group.entryGroupId);
      const entryGroup = entryGroupId > 0 ? groupById.get(entryGroupId) || null : null;

      if (mode === "port") {
        const entryHostIds = enabledHostMemberIds(group);
        if (!entryHostIds.length) continue;
        candidates.push({
          rule,
          routeType: "port",
          sourcePort,
          isActive: isRuleEnabledActive(rule, group),
          entryHostIds,
          domainTokens: collectGroupDomainTokens(group, entryGroup),
          group,
          entryGroup,
          tunnel: null,
          effectiveForwardType: String(group.forwardType || rule.forwardType || "").trim().toLowerCase(),
          runtimeRule: null,
        });
        continue;
      }

      if (mode === "chain") {
        const chainHostIds = enabledHostMemberIds(group);
        const externalEntryIds = entryGroup && dbBool(entryGroup.isEnabled, true) && String(entryGroup.groupMode || "") === "entry"
          ? enabledHostMemberIds(entryGroup)
          : [];
        const entryHostIds = externalEntryIds.length > 0 ? externalEntryIds : chainHostIds.slice(0, 1);
        if (!entryHostIds.length || !chainHostIds.length) continue;
        candidates.push({
          rule,
          routeType: "chain",
          sourcePort,
          isActive: isRuleEnabledActive(rule, group),
          entryHostIds,
          domainTokens: collectGroupDomainTokens(group, entryGroup),
          group,
          entryGroup,
          tunnel: null,
          effectiveForwardType: String(group.forwardType || rule.forwardType || "").trim().toLowerCase(),
          runtimeRule: null,
        });
        continue;
      }

      if (mode === "failover") {
        let runtimeRule: any = null;
        try {
          const selected = await db.getForwardGroupRuleForSelfTest(rule, group);
          runtimeRule = selected?.rule || null;
        } catch {
          runtimeRule = null;
        }
        const activeTunnelId = positiveId(runtimeRule?.tunnelId);
        if (activeTunnelId > 0) {
          const tunnel = tunnelById.get(activeTunnelId) || null;
          if (!tunnel) continue;
          const tunnelEntryGroup = positiveId(tunnel.entryGroupId) > 0 ? groupById.get(positiveId(tunnel.entryGroupId)) || null : null;
          const entryHostIds = resolveTunnelEntryHostIds(tunnel, groupById);
          candidates.push({
            rule,
            routeType: "group",
            sourcePort,
            isActive: isRuleEnabledActive(rule, group, tunnel),
            entryHostIds,
            domainTokens: collectGroupDomainTokens(group, tunnelEntryGroup),
            group,
            entryGroup: tunnelEntryGroup,
            tunnel,
            effectiveForwardType: "gost-tunnel",
            runtimeRule,
          });
        } else {
          const fallbackMember = Array.isArray(group.members)
            ? group.members.find((m: any) => m?.isEnabled !== false && positiveId(m?.hostId) > 0)
            : null;
          const hostId = positiveId(runtimeRule?.hostId ?? fallbackMember?.hostId ?? rule.hostId);
          if (hostId <= 0) continue;
          candidates.push({
            rule,
            routeType: "group",
            sourcePort,
            isActive: isRuleEnabledActive(rule, group),
            entryHostIds: [hostId],
            domainTokens: collectGroupDomainTokens(group, entryGroup),
            group,
            entryGroup,
            tunnel: null,
            effectiveForwardType: String(runtimeRule?.forwardType || group.forwardType || rule.forwardType || "").trim().toLowerCase(),
            runtimeRule,
          });
        }
        continue;
      }
      continue;
    }

    const tunnelId = positiveId(rule?.tunnelId);
    if (tunnelId > 0) {
      const tunnel = tunnelById.get(tunnelId) || null;
      if (!tunnel) continue;
      const entryGroupId = positiveId(tunnel.entryGroupId);
      const entryGroup = entryGroupId > 0 ? groupById.get(entryGroupId) || null : null;
      const entryHostIds = resolveTunnelEntryHostIds(tunnel, groupById);
      if (!entryHostIds.length) continue;
      candidates.push({
        rule,
        routeType: "tunnel",
        sourcePort,
        isActive: isRuleEnabledActive(rule, null, tunnel),
        entryHostIds,
        domainTokens: collectGroupDomainTokens(null, entryGroup),
        group: null,
        entryGroup,
        tunnel,
        effectiveForwardType: "gost-tunnel",
        runtimeRule: rule,
      });
      continue;
    }

    const hostId = positiveId(rule?.hostId);
    if (hostId > 0) {
      candidates.push({
        rule,
        routeType: "port",
        sourcePort,
        isActive: isRuleEnabledActive(rule),
        entryHostIds: [hostId],
        domainTokens: [],
        group: null,
        entryGroup: null,
        tunnel: null,
        effectiveForwardType: String(rule.forwardType || "").trim().toLowerCase(),
        runtimeRule: rule,
      });
    }
  }

  // Prefer enabled active rules first, then deterministic id ascending.
  candidates.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return Number(a.rule.id) - Number(b.rule.id);
  });

  return {
    hostById,
    hostTokensById,
    viewerVisibleHostIds,
    tunnelById,
    groupById,
    tunnelHopsById: new Map(),
    tunnelExitsById: new Map(),
    childRulesByTemplateId: new Map(),
    candidates,
    nodeMeta: {},
    nodeTooltips: {},
  };
}

function matchDownstreamRule(
  ctx: TopologyContext,
  fromHostId: number,
  targetIp: unknown,
  targetPort: unknown,
  upstreamProtocol: unknown,
  visitedRuleIds: Set<number>,
): { descriptor: CandidateRuleDescriptor; matchedEntryHostIds: number[]; matchedViaDomain: boolean } | null {
  const port = Number(targetPort || 0);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const token = normalizeAddressToken(targetIp);
  if (!token) return null;
  const loopback = isLoopbackAddressToken(token);

  for (const descriptor of ctx.candidates) {
    const candidateId = positiveId(descriptor.rule?.id);
    if (candidateId <= 0 || visitedRuleIds.has(candidateId)) continue;
    if (descriptor.sourcePort !== port) continue;
    if (!protocolsOverlap(upstreamProtocol, descriptor.rule?.protocol)) continue;

    if (loopback) {
      if (fromHostId > 0 && descriptor.entryHostIds.includes(fromHostId)) {
        return { descriptor, matchedEntryHostIds: [fromHostId], matchedViaDomain: false };
      }
      continue;
    }

    const hostMatchedIds = descriptor.entryHostIds.filter((hostId) => ctx.hostTokensById.get(hostId)?.has(token));
    if (hostMatchedIds.length > 0) {
      return { descriptor, matchedEntryHostIds: hostMatchedIds, matchedViaDomain: false };
    }

    if (descriptor.domainTokens.includes(token)) {
      return { descriptor, matchedEntryHostIds: descriptor.entryHostIds, matchedViaDomain: true };
    }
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

function buildEdgeKey(edge: PathEdgeDraft): string {
  return [
    edge.kind,
    edge.dispatchHostId,
    edge.fromHostId ?? edge.from,
    edge.toHostId ?? edge.to,
    edge.targetIp,
    edge.targetPort,
    edge.method,
    edge.preFailedError || "",
  ].join("|");
}

function toHopItem(rule: any, routeType: RuleChainedRouteType): RuleChainedHopItem {
  return {
    ruleId: Number(rule.id),
    ruleName: String(rule.name || `规则 #${rule.id}`),
    routeType,
    sourcePort: Number(rule.sourcePort || 0),
    targetIp: String(rule.targetIp || "").trim(),
    targetPort: Number(rule.targetPort || 0),
  };
}

function emptyUnchainedPlan(): ResolvedRuleChainedPlan {
  return {
    isChained: false,
    chainItems: [],
    finalTarget: "",
    finalTargetIp: "",
    sourceLabel: "",
    targetLabel: "",
    nodeMeta: {},
    nodeTooltips: {},
    plannedSegments: [],
    probes: [],
    downstreamPeriodicLegs: [],
  };
}

export async function resolveRuleChainedPlan(
  rootRule: any,
  viewer: ViewerContext,
  options: { runtimeRule?: any } = {},
): Promise<ResolvedRuleChainedPlan> {
  if (!rootRule) return emptyUnchainedPlan();

  let runtimeRule = options.runtimeRule || rootRule;
  if (!positiveId(runtimeRule?.tunnelId) && dbBool(rootRule?.isForwardGroupTemplate) && positiveId(rootRule?.forwardGroupId) > 0) {
    const group = await db.getForwardGroupById(positiveId(rootRule.forwardGroupId)).catch(() => null) as any;
    if (group && String(group.groupMode || "failover") === "failover") {
      try {
        const selected = await db.getForwardGroupRuleForSelfTest(rootRule, group);
        if (selected?.rule) runtimeRule = selected.rule;
      } catch {
        return emptyUnchainedPlan();
      }
    }
  }

  const rootTunnelId = positiveId(runtimeRule?.tunnelId);
  if (rootTunnelId <= 0) return emptyUnchainedPlan();

  const ctx = await buildTopologyContext(viewer);
  const rootTunnel = ctx.tunnelById.get(rootTunnelId) || await db.getTunnelById(rootTunnelId).catch(() => null);
  if (!rootTunnel) return emptyUnchainedPlan();

  const rootEntryHostIds = resolveTunnelEntryHostIds(rootTunnel, ctx.groupById);
  const [rootHops, rootExits] = await Promise.all([
    getTunnelHopsCached(ctx, rootTunnelId),
    getTunnelExitsCached(ctx, rootTunnelId),
  ]);

  let rootTunnelProbes: ManualTunnelProbe[];
  try {
    rootTunnelProbes = planManualTunnelProbes({
      tunnel: rootTunnel,
      hops: rootHops,
      exits: rootExits,
      entryHostIds: rootEntryHostIds,
      hosts: ctx.hostById,
    });
  } catch {
    return emptyUnchainedPlan();
  }

  const rootSequences = buildTunnelPathSequences(rootTunnel, rootTunnelProbes, ctx.hostById);
  if (!rootSequences.length) return emptyUnchainedPlan();

  const rootRouteType: RuleChainedRouteType = positiveId(rootRule.forwardGroupId) > 0 ? "group" : "tunnel";
  const rootHopItem = toHopItem(rootRule, rootRouteType);

  const completePaths: CompletePathDraft[] = [];
  let matchedAnyDownstream = false;
  let pathCounter = 0;

  const pushCompletePath = (draft: Omit<CompletePathDraft, "key">) => {
    if (completePaths.length >= MAX_PATHS) return;
    pathCounter += 1;
    completePaths.push({
      key: `cp-${pathCounter}`,
      ...draft,
    });
  };

  const expandFromTail = async (state: {
    currentHostId: number;
    currentNodeLabel: string;
    currentUiFromHostId: number | null;
    currentRule: any;
    edges: PathEdgeDraft[];
    chainItems: RuleChainedHopItem[];
    visitedRuleIds: Set<number>;
    periodicLegs: ChainedPeriodicLeg[];
    collectPeriodicLegs: boolean;
    depth: number;
  }): Promise<void> => {
    if (completePaths.length >= MAX_PATHS) return;

    const targetIp = String(state.currentRule?.targetIp || "").trim().replace(/^\[(.*)\]$/, "$1");
    const targetPort = Number(state.currentRule?.targetPort || 0);
    const currentMethod = linkProbeMethodForRule(state.currentRule);

    const matched = state.depth < MAX_CHAIN_DEPTH
      ? matchDownstreamRule(
          ctx,
          state.currentHostId,
          targetIp,
          targetPort,
          state.currentRule?.protocol,
          state.visitedRuleIds,
        )
      : null;

    if (!matched) {
      const targetHost = findHostByAddressToken(ctx, targetIp);
      const targetAddr = formatAddressWithPort(targetIp, targetPort);
      const targetLabel = targetHost
        ? hostDisplayLabel(targetHost)
        : targetAddr
          ? `目标 ${targetAddr}`
          : "目标";

      if (targetHost) {
        recordHostMeta(ctx.nodeMeta, targetHost);
      } else {
        const finalMeta: ChainedNodeMeta = {
          label: targetLabel,
          address: targetAddr || targetIp || null,
        };
        addMetaAliases(ctx.nodeMeta, [targetLabel, targetAddr, targetIp, `目标 ${targetAddr}`], finalMeta);
      }

      const finalEdge: PathEdgeDraft = {
        kind: "forward-via-tunnel",
        dispatchHostId: state.currentHostId,
        fromHostId: state.currentUiFromHostId,
        toHostId: targetHost ? Number(targetHost.id) : null,
        from: state.currentNodeLabel,
        to: targetLabel,
        targetIp,
        targetPort,
        method: currentMethod,
        probeTunnelId: rootTunnelId,
      };
      pushCompletePath({
        edges: [...state.edges, finalEdge],
        chainItems: state.chainItems,
        finalTarget: targetAddr || targetIp,
        finalTargetIp: targetIp,
        finalTargetLabel: targetLabel,
        periodicLegs: state.periodicLegs,
      });
      return;
    }

    matchedAnyDownstream = true;
    const { descriptor, matchedEntryHostIds } = matched;
    const downstreamRule = descriptor.rule;
    const downstreamRuleId = Number(downstreamRule.id);
    const downstreamItem = toHopItem(downstreamRule, descriptor.routeType);
    const nextChainItems = [...state.chainItems, downstreamItem];
    const nextVisited = new Set(state.visitedRuleIds);
    nextVisited.add(downstreamRuleId);
    const downstreamMethod = linkProbeMethodForRule(downstreamRule);
    const downstreamTargetAddr = formatAddressWithPort(
      String(downstreamRule.targetIp || "").trim(),
      Number(downstreamRule.targetPort || 0),
    );

    // Case C: Another Tunnel Forward (standalone tunnel or tunnel-backed failover group)
    if (descriptor.tunnel) {
      const nextTunnel = descriptor.tunnel;
      const nextTunnelId = Number(nextTunnel.id);
      const [nextHops, nextExits] = await Promise.all([
        getTunnelHopsCached(ctx, nextTunnelId),
        getTunnelExitsCached(ctx, nextTunnelId),
      ]);
      const disabledError = !descriptor.isActive ? "下游隧道转发规则已停用" : null;
      let tunnelProbes: ManualTunnelProbe[] = [];
      try {
        tunnelProbes = planManualTunnelProbes({
          tunnel: nextTunnel,
          hops: nextHops,
          exits: nextExits,
          entryHostIds: matchedEntryHostIds,
          hosts: ctx.hostById,
        });
      } catch {
        tunnelProbes = [];
      }
      const tunnelSeqs = buildTunnelPathSequences(nextTunnel, tunnelProbes, ctx.hostById);
      if (!tunnelSeqs.length) {
        // Fallback: terminate at matched entry host if tunnel hops are invalid
        const entryHostId = matchedEntryHostIds[0];
        const entryHost = ctx.hostById.get(entryHostId);
        const entryLabel = hostDisplayLabel(entryHost, entryHostId);
        recordHostMeta(ctx.nodeMeta, entryHost, entryHostId);
        const edge: PathEdgeDraft = {
          kind: "forward-via-tunnel",
          dispatchHostId: state.currentHostId,
          fromHostId: state.currentUiFromHostId,
          toHostId: entryHostId,
          from: state.currentNodeLabel,
          to: entryLabel,
          targetIp,
          targetPort,
          method: currentMethod,
          preFailedError: disabledError || "下游隧道没有可测试的有效链路",
          downstreamRuleId,
          probeTunnelId: rootTunnelId,
        };
        pushCompletePath({
          edges: [...state.edges, edge],
          chainItems: nextChainItems,
          finalTarget: downstreamTargetAddr,
          finalTargetIp: String(downstreamRule.targetIp || "").trim(),
          finalTargetLabel: entryLabel,
          periodicLegs: [...state.periodicLegs, { ruleId: downstreamRuleId, childRuleIds: [], isDnatPassthrough: false }],
        });
        return;
      }

      for (const seq of tunnelSeqs) {
        if (completePaths.length >= MAX_PATHS) break;
        const firstEntryHostId = Number(seq.edges[0].fromHostId || matchedEntryHostIds[0]);
        const entryHost = ctx.hostById.get(firstEntryHostId);
        const entryLabel = hostDisplayLabel(entryHost, firstEntryHostId);
        recordHostMeta(ctx.nodeMeta, entryHost, firstEntryHostId);
        addTooltipLine(
          ctx.nodeTooltips,
          entryLabel,
          entryLabel,
          `${ruleRouteTypeLabel(descriptor.routeType)}：${downstreamItem.ruleName} (:${downstreamItem.sourcePort} → ${downstreamTargetAddr})`,
          {
            kind: "cross",
            routeType: descriptor.routeType,
            ruleName: downstreamItem.ruleName,
            sourcePort: downstreamItem.sourcePort,
            targetAddr: downstreamTargetAddr,
          },
        );

        const nextEdges = [...state.edges];
        if (state.currentHostId !== firstEntryHostId) {
          nextEdges.push({
            kind: "forward-via-tunnel",
            dispatchHostId: state.currentHostId,
            fromHostId: state.currentUiFromHostId,
            toHostId: firstEntryHostId,
            from: state.currentNodeLabel,
            to: entryLabel,
            targetIp,
            targetPort,
            method: currentMethod,
            preFailedError: disabledError,
            downstreamRuleId,
            probeTunnelId: rootTunnelId,
          });
        }

        for (const hopEdge of seq.edges) {
          const toHost = hopEdge.toHostId ? ctx.hostById.get(hopEdge.toHostId) : null;
          if (toHost) recordHostMeta(ctx.nodeMeta, toHost, hopEdge.toHostId || undefined);
          nextEdges.push({
            ...hopEdge,
            preFailedError: disabledError,
            downstreamRuleId,
          });
        }

        const exitHost = ctx.hostById.get(seq.exitHostId);
        const exitLabel = hostDisplayLabel(exitHost, seq.exitHostId);
        recordHostMeta(ctx.nodeMeta, exitHost, seq.exitHostId);

        await expandFromTail({
          currentHostId: seq.exitHostId,
          currentNodeLabel: exitLabel,
          currentUiFromHostId: seq.exitHostId,
          currentRule: downstreamRule,
          edges: nextEdges,
          chainItems: nextChainItems,
          visitedRuleIds: nextVisited,
          periodicLegs: state.collectPeriodicLegs
            ? [...state.periodicLegs, { ruleId: downstreamRuleId, childRuleIds: [], isDnatPassthrough: false }]
            : state.periodicLegs,
          collectPeriodicLegs: false,
          depth: state.depth + 1,
        });
      }
      return;
    }

    // Case B: Forward Chain (`groupMode === "chain"`)
    if (descriptor.routeType === "chain" && descriptor.group) {
      const group = descriptor.group;
      const chainProbes = await db.getForwardGroupChainProbes(Number(group.id), {
        includeFinalTarget: false,
        templateRule: downstreamRule,
      }).catch(() => [] as any[]);
      const disabledError = !descriptor.isActive ? "下游端口转发规则已停用" : null;
      const isDnat = isDnatForwardType(descriptor.effectiveForwardType) && currentMethod === "tcp" && downstreamMethod === "tcp";
      const childRules = await getChildRulesCached(ctx, downstreamRuleId);
      const activeChildIds = childRules
        .filter((child: any) => !dbBool(child?.pendingDelete) && dbBool(child?.isEnabled, true))
        .map((child: any) => Number(child.id));

      for (const entryHostId of matchedEntryHostIds) {
        if (completePaths.length >= MAX_PATHS) break;
        const entryHost = ctx.hostById.get(entryHostId);
        const entryLabel = hostDisplayLabel(entryHost, entryHostId);
        recordHostMeta(ctx.nodeMeta, entryHost, entryHostId);
        addTooltipLine(
          ctx.nodeTooltips,
          entryLabel,
          entryLabel,
          `转发链：${downstreamItem.ruleName} (:${downstreamItem.sourcePort} → ${downstreamTargetAddr})`,
          {
            kind: "cross",
            routeType: "chain",
            ruleName: downstreamItem.ruleName,
            sourcePort: downstreamItem.sourcePort,
            targetAddr: downstreamTargetAddr,
          },
        );

        const nextEdges = [...state.edges];
        let tailHostId = entryHostId;
        let tailLabel = entryLabel;
        let tailUiHostId: number | null = entryHostId;

        if (state.currentHostId !== entryHostId) {
          nextEdges.push({
            kind: "forward-via-tunnel",
            dispatchHostId: state.currentHostId,
            fromHostId: state.currentUiFromHostId,
            toHostId: entryHostId,
            from: state.currentNodeLabel,
            to: entryLabel,
            targetIp,
            targetPort,
            method: currentMethod,
            dnatPassthrough: isDnat,
            preFailedError: disabledError,
            downstreamRuleId,
            probeTunnelId: rootTunnelId,
          });
        }

        // Filter chain probes starting at entryHostId and walking forward
        const chainEdges: PathEdgeDraft[] = [];
        for (const probe of chainProbes) {
          const pFrom = positiveId(probe.fromHostId);
          // Match toHostId from hopLabel "1/2 3->4"
          const matchEdge = String(probe.hopLabel || "").match(/(\d+)\s*->\s*(\d+)/);
          const pTo = matchEdge ? positiveId(matchEdge[2]) : 0;
          if (pFrom <= 0 || pTo <= 0) continue;
          if (probe.hopIndex === 0 && pFrom !== entryHostId && matchedEntryHostIds.includes(pFrom)) continue;
          const pFromHost = ctx.hostById.get(pFrom);
          const pToHost = ctx.hostById.get(pTo);
          recordHostMeta(ctx.nodeMeta, pFromHost, pFrom);
          recordHostMeta(ctx.nodeMeta, pToHost, pTo);
          chainEdges.push({
            kind: "forward-via-tunnel",
            dispatchHostId: pFrom,
            fromHostId: pFrom,
            toHostId: pTo,
            from: hostDisplayLabel(pFromHost, pFrom),
            to: hostDisplayLabel(pToHost, pTo),
            targetIp: String(probe.targetIp || ""),
            targetPort: Number(probe.targetPort || 0),
            method: probe.method === "ping" ? "ping" : "tcp",
            dnatPassthrough: isDnat,
            preFailedError: disabledError,
            downstreamRuleId,
            probeTunnelId: rootTunnelId,
          });
          tailHostId = pTo;
          tailLabel = hostDisplayLabel(pToHost, pTo);
          tailUiHostId = pTo;
        }
        nextEdges.push(...chainEdges);

        await expandFromTail({
          currentHostId: tailHostId,
          currentNodeLabel: tailLabel,
          currentUiFromHostId: tailUiHostId,
          currentRule: downstreamRule,
          edges: nextEdges,
          chainItems: nextChainItems,
          visitedRuleIds: nextVisited,
          periodicLegs: state.collectPeriodicLegs
            ? [...state.periodicLegs, { ruleId: downstreamRuleId, childRuleIds: activeChildIds, isDnatPassthrough: isDnat && state.currentHostId !== entryHostId }]
            : state.periodicLegs,
          collectPeriodicLegs: state.collectPeriodicLegs,
          depth: state.depth + 1,
        });
      }
      return;
    }

    // Case A: Port Forward (`groupMode === "port"`, direct host port forward, or host-backed failover group)
    const isPortGroup = descriptor.group && String(descriptor.group.groupMode || "") === "port";
    const childRules = isPortGroup ? await getChildRulesCached(ctx, downstreamRuleId) : [];

    for (const entryHostId of matchedEntryHostIds) {
      if (completePaths.length >= MAX_PATHS) break;
      const entryHost = ctx.hostById.get(entryHostId);
      const entryLabel = hostDisplayLabel(entryHost, entryHostId);
      recordHostMeta(ctx.nodeMeta, entryHost, entryHostId);

      let preFailedError: string | null = !descriptor.isActive ? "下游端口转发规则已停用" : null;
      let matchedChildId = 0;
      if (!preFailedError && isPortGroup) {
        const child = childRules.find((row: any) => (
          Number(row?.hostId) === entryHostId
          && !dbBool(row?.pendingDelete)
          && dbBool(row?.isEnabled, true)
        ));
        if (!child) {
          preFailedError = "下游端口转发规则尚未同步";
        } else {
          matchedChildId = Number(child.id);
        }
      }

      const isDnat = isDnatForwardType(descriptor.effectiveForwardType)
        && currentMethod === "tcp"
        && downstreamMethod === "tcp";
      const childIdsForPeriodic = matchedChildId > 0
        ? [matchedChildId]
        : descriptor.runtimeRule && Number(descriptor.runtimeRule.id) !== downstreamRuleId
          ? [Number(descriptor.runtimeRule.id)]
          : [];

      if (state.currentHostId !== entryHostId) {
        // Cross-host port forward
        addTooltipLine(
          ctx.nodeTooltips,
          entryLabel,
          entryLabel,
          `${ruleRouteTypeLabel(descriptor.routeType)}：${downstreamItem.ruleName} (:${downstreamItem.sourcePort} → ${downstreamTargetAddr})`,
          {
            kind: "cross",
            routeType: descriptor.routeType,
            ruleName: downstreamItem.ruleName,
            sourcePort: downstreamItem.sourcePort,
            targetAddr: downstreamTargetAddr,
          },
        );

        const bridgeEdge: PathEdgeDraft = {
          kind: "forward-via-tunnel",
          dispatchHostId: state.currentHostId,
          fromHostId: state.currentUiFromHostId,
          toHostId: entryHostId,
          from: state.currentNodeLabel,
          to: entryLabel,
          targetIp,
          targetPort,
          method: currentMethod,
          dnatPassthrough: isDnat,
          preFailedError,
          downstreamRuleId,
          probeTunnelId: rootTunnelId,
        };

        await expandFromTail({
          currentHostId: entryHostId,
          currentNodeLabel: entryLabel,
          currentUiFromHostId: entryHostId,
          currentRule: downstreamRule,
          edges: [...state.edges, bridgeEdge],
          chainItems: nextChainItems,
          visitedRuleIds: nextVisited,
          periodicLegs: state.collectPeriodicLegs
            ? [...state.periodicLegs, { ruleId: downstreamRuleId, childRuleIds: childIdsForPeriodic, isDnatPassthrough: isDnat }]
            : state.periodicLegs,
          collectPeriodicLegs: state.collectPeriodicLegs,
          depth: state.depth + 1,
        });
      } else {
        // Same-host port forward (e.g., tunnel exits on Host 2 and targets 127.0.0.1:20002 or Host2_IP:20002)
        const baseHostMeta = buildSafeHostNodeMeta(entryHost, entryLabel);
        const virtualLabel = `${downstreamItem.ruleName} (:${downstreamItem.sourcePort})`;

        if (!isDnat) {
          const virtualMeta: ChainedNodeMeta = {
            ...(baseHostMeta || {}),
            label: virtualLabel,
            address: formatAddressWithPort(targetIp, downstreamItem.sourcePort),
          };
          addMetaAliases(ctx.nodeMeta, [virtualLabel], virtualMeta);
          addTooltipLine(
            ctx.nodeTooltips,
            virtualLabel,
            downstreamItem.ruleName,
            `${entryLabel} · ${ruleRouteTypeLabel(descriptor.routeType)} :${downstreamItem.sourcePort} → ${downstreamTargetAddr}`,
            {
              kind: "same-virtual",
              routeType: descriptor.routeType,
              ruleName: downstreamItem.ruleName,
              sourcePort: downstreamItem.sourcePort,
              targetAddr: downstreamTargetAddr,
              hostLabel: entryLabel,
            },
          );

          const localHandoffEdge: PathEdgeDraft = {
            kind: "forward-via-tunnel",
            dispatchHostId: state.currentHostId,
            fromHostId: state.currentUiFromHostId,
            toHostId: null,
            from: state.currentNodeLabel,
            to: virtualLabel,
            targetIp,
            targetPort,
            method: currentMethod,
            preFailedError,
            downstreamRuleId,
            probeTunnelId: rootTunnelId,
          };

          // CRITICAL: uiFromHostId is null for the outgoing edge from virtualLabel so
          // LinkTestProbeView keys both sides of virtualLabel by label instead of collapsing
          // back to `host:${entryHostId}`. SQL forward_tests.hostId still uses dispatchHostId = entryHostId.
          await expandFromTail({
            currentHostId: entryHostId,
            currentNodeLabel: virtualLabel,
            currentUiFromHostId: null,
            currentRule: downstreamRule,
            edges: [...state.edges, localHandoffEdge],
            chainItems: nextChainItems,
            visitedRuleIds: nextVisited,
            periodicLegs: state.collectPeriodicLegs
              ? [...state.periodicLegs, { ruleId: downstreamRuleId, childRuleIds: childIdsForPeriodic, isDnatPassthrough: false }]
              : state.periodicLegs,
            collectPeriodicLegs: state.collectPeriodicLegs,
            depth: state.depth + 1,
          });
        } else {
          // Kernel DNAT PREROUTING cannot self-dial from local OUTPUT; record in chainItems and probe onward from entryHostId.
          addTooltipLine(
            ctx.nodeTooltips,
            state.currentNodeLabel,
            state.currentNodeLabel,
            `本机串联 ${ruleRouteTypeLabel(descriptor.routeType)}：${downstreamItem.ruleName} (:${downstreamItem.sourcePort} → ${downstreamTargetAddr})`,
            {
              kind: "same-dnat",
              routeType: descriptor.routeType,
              ruleName: downstreamItem.ruleName,
              sourcePort: downstreamItem.sourcePort,
              targetAddr: downstreamTargetAddr,
            },
          );
          await expandFromTail({
            currentHostId: entryHostId,
            currentNodeLabel: state.currentNodeLabel,
            currentUiFromHostId: state.currentUiFromHostId,
            currentRule: downstreamRule,
            edges: [...state.edges],
            chainItems: nextChainItems,
            visitedRuleIds: nextVisited,
            periodicLegs: state.collectPeriodicLegs
              ? [...state.periodicLegs, { ruleId: downstreamRuleId, childRuleIds: childIdsForPeriodic, isDnatPassthrough: false }]
              : state.periodicLegs,
            collectPeriodicLegs: state.collectPeriodicLegs,
            depth: state.depth + 1,
          });
        }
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

    const visited = new Set<number>([Number(rootRule.id)]);
    await expandFromTail({
      currentHostId: rootSeq.exitHostId,
      currentNodeLabel: exitLabel,
      currentUiFromHostId: rootSeq.exitHostId,
      currentRule: rootRule,
      edges: [...rootSeq.edges],
      chainItems: [rootHopItem],
      visitedRuleIds: visited,
      periodicLegs: [],
      collectPeriodicLegs: true,
      depth: 0,
    });
  }

  if (!matchedAnyDownstream || !completePaths.length) {
    return emptyUnchainedPlan();
  }

  // Deduplicate edges across paths while unioning pathKeys and nextEdgeKeys (for DNAT subtraction).
  const edgeMap = new Map<string, {
    draft: PathEdgeDraft;
    hopIndex: number;
    hopCount: number;
    pathKeys: Set<string>;
    nextEdgeKeys: Set<string>;
    order: number;
  }>();
  let insertOrder = 0;

  for (const path of completePaths) {
    const hopCount = path.edges.length;
    const keysInPath = path.edges.map((edge) => buildEdgeKey(edge));
    for (let index = 0; index < path.edges.length; index += 1) {
      const edge = path.edges[index];
      const key = keysInPath[index];
      let record = edgeMap.get(key);
      if (!record) {
        record = {
          draft: edge,
          hopIndex: index,
          hopCount,
          pathKeys: new Set<string>(),
          nextEdgeKeys: new Set<string>(),
          order: insertOrder++,
        };
        edgeMap.set(key, record);
      }
      record.pathKeys.add(path.key);
      if (edge.dnatPassthrough && index + 1 < keysInPath.length) {
        record.nextEdgeKeys.add(keysInPath[index + 1]);
      }
    }
  }

  // Sort by hopIndex ascending, then insertion order so converged entry edges (hopIndex=0) come first.
  const orderedRecords = Array.from(edgeMap.values()).sort((a, b) => {
    if (a.hopIndex !== b.hopIndex) return a.hopIndex - b.hopIndex;
    return a.order - b.order;
  });

  const probes: ChainedProbeRequest[] = orderedRecords.map((record) => {
    const { draft, hopIndex, hopCount } = record;
    const key = buildEdgeKey(draft);
    const fromIdPart = draft.fromHostId ?? "rule";
    const toIdPart = draft.toHostId ?? "target";
    return {
      edgeKey: key,
      kind: draft.kind,
      dispatchHostId: draft.dispatchHostId,
      fromHostId: draft.fromHostId,
      toHostId: draft.toHostId,
      from: draft.from,
      to: draft.to,
      targetIp: draft.targetIp,
      targetPort: draft.targetPort,
      method: draft.method,
      hopIndex,
      hopCount,
      hopLabel: `${hopIndex + 1}/${hopCount} ${fromIdPart}->${toIdPart}`,
      routeLabel: `${draft.from} -> ${draft.to}`,
      pathKeys: Array.from(record.pathKeys),
      ...(draft.dnatPassthrough ? { dnatPassthrough: true, nextEdgeKeys: Array.from(record.nextEdgeKeys) } : {}),
      ...(draft.preFailedError ? { preFailedError: draft.preFailedError } : {}),
      ...(draft.downstreamRuleId ? { downstreamRuleId: draft.downstreamRuleId } : {}),
      ...(draft.probeTunnelId ? { probeTunnelId: draft.probeTunnelId } : {}),
    };
  });

  const plannedSegments: ChainedPlannedSegment[] = probes.map((probe) => ({
    from: probe.from,
    to: probe.to,
    fromHostId: probe.fromHostId,
    toHostId: probe.toHostId,
    hopIndex: probe.hopIndex,
    hopCount: probe.hopCount,
    fromMeta: (probe.fromHostId ? ctx.nodeMeta[String(probe.fromHostId)] : undefined) || ctx.nodeMeta[probe.from] || ctx.nodeMeta[probe.from.toLowerCase()],
    toMeta: (probe.toHostId ? ctx.nodeMeta[String(probe.toHostId)] : undefined) || ctx.nodeMeta[probe.to] || ctx.nodeMeta[probe.to.toLowerCase()],
    method: probe.method,
  }));

  const primaryPath = completePaths[0];
  const uniqueSources = Array.from(new Set(
    probes.filter((probe) => probe.hopIndex === 0).map((probe) => probe.from).filter(Boolean),
  ));

  // Deduplicate downstream periodic legs across paths.
  const periodicLegByRuleId = new Map<number, ChainedPeriodicLeg>();
  for (const path of completePaths) {
    for (const leg of path.periodicLegs) {
      const existing = periodicLegByRuleId.get(leg.ruleId);
      if (!existing) {
        periodicLegByRuleId.set(leg.ruleId, {
          ruleId: leg.ruleId,
          childRuleIds: [...leg.childRuleIds],
          isDnatPassthrough: leg.isDnatPassthrough,
        });
      } else {
        existing.childRuleIds = Array.from(new Set([...existing.childRuleIds, ...leg.childRuleIds]));
        existing.isDnatPassthrough = existing.isDnatPassthrough && leg.isDnatPassthrough;
      }
    }
  }

  return {
    isChained: true,
    chainItems: primaryPath.chainItems,
    finalTarget: primaryPath.finalTarget,
    finalTargetIp: primaryPath.finalTargetIp,
    sourceLabel: uniqueSources.join(" / ") || primaryPath.edges[0]?.from || "",
    targetLabel: primaryPath.finalTargetLabel,
    nodeMeta: ctx.nodeMeta,
    nodeTooltips: ctx.nodeTooltips,
    plannedSegments,
    probes,
    downstreamPeriodicLegs: Array.from(periodicLegByRuleId.values()),
  };
}

function sampleEpochMs(value: unknown): number {
  if (value == null || value === "") return 0;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  if (typeof value === "number") return value < 1_000_000_000_000 ? value * 1000 : value;
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) return num < 1_000_000_000_000 ? num * 1000 : num;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Resolve fresh downstream tcping latency for periodic `/api/agent/tcping` aggregation
 * when a tunnel rule targets another panel rule (port forward or tunnel forward).
 * Uses a 5s TTL topology cache so batch telemetry ingestion stays lightweight.
 */
export async function resolveChainedPeriodicDownstreamLatency(
  rule: any,
  nowMs = Date.now(),
): Promise<{ latencyMs: number | null; isTimeout: boolean } | null> {
  const ruleId = positiveId(rule?.id);
  const tunnelId = positiveId(rule?.tunnelId);
  if (ruleId <= 0 || tunnelId <= 0) return null;

  const cacheKey = `${ruleId}:${tunnelId}:${String(rule.targetIp || "").trim().toLowerCase()}:${Number(rule.targetPort || 0)}`;
  let cached = periodicChainCache.get(cacheKey);
  if (!cached || cached.expiresAt <= nowMs) {
    const owner = positiveId(rule?.userId) > 0 ? await db.getUserById(positiveId(rule.userId)).catch(() => null) : null;
    const viewer: ViewerContext = owner
      ? { id: Number(owner.id), role: String(owner.role || "user") }
      : { id: Number(rule.userId || 0), role: "user" };
    const plan = await resolveRuleChainedPlan(rule, viewer).catch(() => emptyUnchainedPlan());
    if (periodicChainCache.size >= PERIODIC_CHAIN_CACHE_MAX) periodicChainCache.clear();
    cached = {
      expiresAt: nowMs + PERIODIC_CHAIN_CACHE_TTL_MS,
      value: { isChained: plan.isChained, legs: plan.downstreamPeriodicLegs },
    };
    periodicChainCache.set(cacheKey, cached);
  }

  if (!cached.value.isChained) return null;
  const nonDnatLegs = cached.value.legs.filter((leg) => !leg.isDnatPassthrough);
  if (!nonDnatLegs.length) return null;

  const lookupIds = Array.from(new Set(
    nonDnatLegs.flatMap((leg) => [leg.ruleId, ...leg.childRuleIds]).filter((id) => id > 0),
  ));
  if (!lookupIds.length) return null;

  const latestRows = await queryLatestHistoryRows("tcping_stats", "ruleId", lookupIds, { orderByTime: true }).catch(() => [] as any[]);
  const latestByRuleId = new Map<number, any>();
  for (const row of latestRows) {
    const id = positiveId(row?.ruleId);
    if (id > 0) latestByRuleId.set(id, row);
  }

  let extraLatencyMs = 0;
  let hasAnyFreshSample = false;
  for (const leg of nonDnatLegs) {
    const candidates = [leg.ruleId, ...leg.childRuleIds]
      .map((id) => latestByRuleId.get(id))
      .filter(Boolean)
      .filter((row) => {
        const recordedAtMs = sampleEpochMs(row.recordedAt);
        return recordedAtMs > 0 && nowMs - recordedAtMs <= TUNNEL_RULE_LATENCY_FRESH_MS;
      });
    if (!candidates.length) continue;
    hasAnyFreshSample = true;
    candidates.sort((a, b) => sampleEpochMs(b.recordedAt) - sampleEpochMs(a.recordedAt));
    const fresh = candidates[0];
    if (dbBool(fresh.isTimeout) || fresh.latencyMs === null || fresh.latencyMs === undefined) {
      return { latencyMs: null, isTimeout: true };
    }
    const latency = Number(fresh.latencyMs);
    if (Number.isFinite(latency) && latency >= 0) {
      extraLatencyMs += latency;
    }
  }

  if (!hasAnyFreshSample) return null;
  return { latencyMs: Math.round(extraLatencyMs), isTimeout: false };
}
