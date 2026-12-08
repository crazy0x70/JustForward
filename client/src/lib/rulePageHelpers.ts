import { t as translateText } from "@/i18n";
import {
  formatAddressWithPort,
  isValidRuleTargetHost as isValidTargetHost,
  splitRuleTargetLine as splitFailoverTargetLine,
} from "@/lib/ruleTargetAddress";
import { getTunnelHopIds, getTunnelRouteText } from "@/lib/tunnelDisplay";
import {
  FORWARD_TYPES,
  FORWARD_TYPE_LABELS,
  formatForwardRuleProtocol,
  type ForwardType,
} from "@shared/forwardTypes";

export type RuleProtocol = "tcp" | "udp" | "both";
export type RuleViewMode = "card" | "table";
export type RuleCardSize = "standard" | "compact";
export type RuleDisplayMode = RuleCardSize | "table";
export type RulePageSize = 12 | 24 | 36 | 48;
export type RuleGroupType = "local" | "tunnel" | "chain" | "group";
export type RuleGroupCollapsedState = Partial<Record<RuleGroupType, boolean>>;
export type RuleCategory = "all" | "local" | "tunnel" | "chain" | "group";
export type RuleCategoryCounts = Record<RuleCategory, number>;
export type RuleTransferScopeType = Exclude<RuleCategory, "all">;
export type RuleResourceFilter = "all" | `${RuleTransferScopeType}` | `${RuleTransferScopeType}:${number}`;

export type RuleEntryAddress = {
  label: string;
  value: string;
};

export type RuleFilterState = {
  filterUser: string;
  filterResource: RuleResourceFilter;
  ruleCategory: RuleCategory;
  searchQuery: string;
  isAdmin: boolean;
  userId?: number | null;
  hostById: Map<number, any>;
  tunnelById: Map<number, any>;
  userById: Map<number, any>;
  forwardGroupById: Map<number, any>;
  getRuleEntryHostId: (rule: any) => number;
  getHostEntryAddresses: (host: any | null | undefined) => RuleEntryAddress[];
  getRuleCategory: (rule: any, forwardGroupById: Map<number, any>) => Exclude<RuleCategory, "all">;
  getRuleForwardGroupKind: (rule: any, forwardGroupById: Map<number, any>) => "local" | "chain" | "group" | null;
  getForwardGroupKindLabel: (group: any | null | undefined) => string;
  normalizeForwardGroupModeForRule: (group: any | null | undefined) => "port" | "chain" | "entry" | "exit" | "failover";
  isForwardChainGroup: (group: any | null | undefined) => boolean;
};

export const RULE_CATEGORIES = ["all", "local", "tunnel"] as const;
export const RULE_VIEW_MODE_STORAGE_KEY = "justforward.rules.viewMode";
export const RULE_CARD_SIZE_STORAGE_KEY = "justforward.rules.cardSize";
export const RULE_PAGE_SIZE_STORAGE_KEY = "justforward.rules.pageSize";
export const RULE_GROUP_COLLAPSED_STORAGE_KEY = "justforward.rules.groupCollapsed";
export const RULE_CATEGORY_STORAGE_KEY = "justforward.rules.category";
export const RULE_FILTER_RESOURCE_STORAGE_KEY = "justforward.rules.filterResource";
export const EMPTY_RULE_CATEGORY_COUNTS: RuleCategoryCounts = { all: 0, local: 0, tunnel: 0, chain: 0, group: 0 };

const RULE_CATEGORY_COUNTS_CACHE_PREFIX = "justforward.rules.categoryCounts.v2.";
const VALID_RULE_PAGE_SIZES: readonly RulePageSize[] = [12, 24, 36, 48];
const RULE_TRANSFER_SCOPE_VALUES = new Set<string>(["tunnel", "local"]);

export const desktopRuleTypeLabels = {
  local: translateText("端口转发"),
  tunnel: translateText("隧道转发"),
  chain: translateText("端口转发"),
  group: translateText("端口转发"),
} as const;

export const ruleTypeDescriptions = {
  local: translateText("使用已保存端口转发"),
  tunnel: translateText("通过隧道出口转发"),
  chain: translateText("使用已保存端口转发"),
  group: translateText("使用已保存端口转发"),
} as const;

export function clearRuleTrafficStatCaches() {
  if (typeof window === "undefined") return;
  try {
    Object.keys(window.localStorage)
      .filter((key) => key.startsWith("justforward.stat.rules.traffic."))
      .forEach((key) => window.localStorage.removeItem(key));
  } catch {
    // Local UI cache only; ignore storage failures.
  }
}

export function localizePortPolicyRangeText(rangeText?: string | null): string {
  if (!rangeText) return "";
  if (rangeText === "不限制") return translateText("不限制");
  if (rangeText === "无可用端口") return translateText("无可用端口");
  return rangeText;
}

export function parseRuleResourceFilter(value: unknown): { type: RuleTransferScopeType | null; id: number | null } {
  const raw = String(value || "").trim();
  if (!raw || raw === "all") return { type: null, id: null };
  const [type, idText] = raw.split(":", 2);
  if (!RULE_TRANSFER_SCOPE_VALUES.has(type)) {
    return { type: null, id: null };
  }
  const id = idText ? Number(idText) : 0;
  return {
    type: type as RuleTransferScopeType,
    id: Number.isInteger(id) && id > 0 ? id : null,
  };
}

export function normalizeRuleResourceFilter(value: unknown): RuleResourceFilter {
  const parsed = parseRuleResourceFilter(value);
  if (!parsed.type) return "all";
  return parsed.id ? `${parsed.type}:${parsed.id}` : parsed.type;
}

export function normalizeRuleCategoryCounts(value: unknown): RuleCategoryCounts {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const count = (key: RuleCategory) => Math.max(0, Math.floor(Number(source[key]) || 0));
  const local = count("local");
  const tunnel = count("tunnel");
  const chain = count("chain");
  const group = count("group");
  return {
    all: Math.max(0, Math.floor(Number(source.all) || local + tunnel + chain + group)),
    local,
    tunnel,
    chain,
    group,
  };
}

export function readCachedRuleCategoryCounts(cacheKey: string): RuleCategoryCounts | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`${RULE_CATEGORY_COUNTS_CACHE_PREFIX}${cacheKey}`);
    return raw ? normalizeRuleCategoryCounts(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function writeCachedRuleCategoryCounts(cacheKey: string, counts: RuleCategoryCounts) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${RULE_CATEGORY_COUNTS_CACHE_PREFIX}${cacheKey}`, JSON.stringify(counts));
  } catch {
    // Local UI cache only; ignore storage failures.
  }
}

export function ruleCategoryCountsEqual(a: RuleCategoryCounts, b: RuleCategoryCounts) {
  return RULE_CATEGORIES.every((category) => a[category] === b[category]);
}

export function getStoredRuleViewMode(): RuleViewMode {
  if (typeof window === "undefined") return "card";
  try {
    const value = window.localStorage.getItem(RULE_VIEW_MODE_STORAGE_KEY);
    return value === "table" ? value : "card";
  } catch {
    return "card";
  }
}

export function storeRuleViewMode(viewMode: RuleViewMode) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RULE_VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

export function getStoredRuleCardSize(): RuleCardSize {
  return "standard";
}

export function storeRuleCardSize(cardSize: RuleCardSize) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RULE_CARD_SIZE_STORAGE_KEY, cardSize);
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

export function getStoredRulePageSize(fallback: RulePageSize = 12): RulePageSize {
  if (typeof window === "undefined") return fallback;
  try {
    const value = Number(window.localStorage.getItem(RULE_PAGE_SIZE_STORAGE_KEY)) as RulePageSize;
    return VALID_RULE_PAGE_SIZES.includes(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

export function storeRulePageSize(pageSize: RulePageSize) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RULE_PAGE_SIZE_STORAGE_KEY, String(pageSize));
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

export function getStoredRuleGroupCollapsed(): RuleGroupCollapsedState {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(RULE_GROUP_COLLAPSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const next: RuleGroupCollapsedState = {};
    (["local", "tunnel", "chain", "group"] as RuleGroupType[]).forEach((type) => {
      if (typeof parsed[type] === "boolean") next[type] = parsed[type];
    });
    return next;
  } catch {
    return {};
  }
}

export function storeRuleGroupCollapsed(state: RuleGroupCollapsedState) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RULE_GROUP_COLLAPSED_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

export function getStoredString(key: string, fallback: string) {
  if (typeof window === "undefined") return fallback;
  try {
    const value = window.localStorage.getItem(key);
    return value || fallback;
  } catch {
    return fallback;
  }
}

export function storeString(key: string, value: string) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage failures so the page still works in restricted browsers.
  }
}

export function ruleFilterStorageKey(key: string, user: { id?: number; role?: string } | null | undefined) {
  const identity = user?.id ? `${String(user.role || "user")}-${Number(user.id)}` : "guest";
  return `${key}.${identity}`;
}

export function isValidPort(port: number, allowZero = false) {
  return Number.isInteger(port) && port >= (allowZero ? 0 : 1) && port <= 65535;
}

export function normalizeRuleProtocol(value: unknown): RuleProtocol {
  return value === "tcp" || value === "udp" || value === "both" ? value : "both";
}

export function normalizeRuleForwardType(value: unknown): ForwardType {
  return FORWARD_TYPES.includes(value as ForwardType) ? (value as ForwardType) : "iptables";
}

export function normalizePositiveRuleNumber(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function sanitizeRuleTransferFilePart(value: string) {
  return value
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "rules";
}

export function parseRuleFailoverTargets(raw: unknown) {
  if (!raw) return [];
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((target: any) => ({
        targetIp: String(target?.targetIp || "").trim(),
        targetPort: Number(target?.targetPort || 0),
      }))
      .filter((target) => target.targetIp && isValidPort(target.targetPort))
      .slice(0, 20);
  } catch {
    return [];
  }
}

export function formatFailoverTargetsText(raw: unknown) {
  return parseRuleFailoverTargets(raw)
    .map((target) => `${target.targetIp.includes(":") ? `[${target.targetIp}]` : target.targetIp}:${target.targetPort}`)
    .join("\n");
}

export function parseRemoteAddressesInput(text: string): {
  targets: Array<{ targetIp: string; targetPort: number }>;
  error?: string;
} {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return { targets: [] };
  if (lines.length > 21) return { targets: [], error: translateText("远程地址最多支持 21 个（1 个主地址 + 20 个扩展地址）") };
  const targets: Array<{ targetIp: string; targetPort: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const parsed = splitFailoverTargetLine(lines[index]);
    if (!parsed) continue;
    if ("error" in parsed) return { targets: [], error: translateText("第 {0} 行：{1}", [index + 1, parsed.error]) };
    const targetIp = parsed.targetIp;
    const targetPort = parsed.targetPort;
    if (!isValidTargetHost(targetIp)) {
      return { targets: [], error: translateText("第 {0} 行：地址格式不正确", [index + 1]) };
    }
    if (!isValidPort(targetPort)) {
      return { targets: [], error: translateText("第 {0} 行：端口必须在 1-65535 之间", [index + 1]) };
    }
    targets.push({ targetIp, targetPort });
  }
  return { targets };
}

export function formatRuleRemoteAddressesText(targetIp: unknown, targetPort: unknown, failoverTargetsRaw: unknown): string {
  const lines: string[] = [];
  const primaryIp = String(targetIp || "").trim();
  const primaryPort = Number(targetPort || 0);
  if (primaryIp && primaryPort > 0) {
    lines.push(`${primaryIp.includes(":") ? `[${primaryIp}]` : primaryIp}:${primaryPort}`);
  }
  for (const extra of parseRuleFailoverTargets(failoverTargetsRaw)) {
    lines.push(`${extra.targetIp.includes(":") ? `[${extra.targetIp}]` : extra.targetIp}:${extra.targetPort}`);
  }
  return lines.join("\n");
}

function addRuleSearchPart(parts: string[], value: unknown) {
  const text = String(value ?? "").trim();
  if (text) parts.push(text);
}

function addRuleSearchPort(parts: string[], port: unknown, label: string) {
  const text = String(port ?? "").trim();
  if (!text || text === "0") return;
  addRuleSearchPart(parts, text);
  addRuleSearchPart(parts, `${label}${text}`);
  addRuleSearchPart(parts, `:${text}`);
}

function addRuleSearchHostParts(parts: string[], host: any | null | undefined, filters: RuleFilterState, port?: number | string) {
  if (!host) return;
  addRuleSearchPart(parts, host.name);
  addRuleSearchPart(parts, host.displayRemark);
  addRuleSearchPart(parts, host.remark);
  addRuleSearchPart(parts, host.description);
  addRuleSearchPart(parts, host.hostname);
  addRuleSearchPart(parts, host.ip);
  addRuleSearchPart(parts, host.ipv4);
  addRuleSearchPart(parts, host.ipv6);
  addRuleSearchPart(parts, host.entryIp);
  addRuleSearchPart(parts, host.tunnelEntryIp);
  addRuleSearchPart(parts, host.ddnsDomain);
  addRuleSearchPart(parts, host.geoCountryName);
  addRuleSearchPart(parts, host.geoRegion);
  filters.getHostEntryAddresses(host).forEach((entry) => {
    addRuleSearchPart(parts, entry.label);
    addRuleSearchPart(parts, entry.value);
    if (port !== undefined) addRuleSearchPart(parts, formatAddressWithPort(entry.value, port));
  });
}

function addRuleSearchUserParts(parts: string[], owner: any | null | undefined) {
  if (!owner) return;
  addRuleSearchPart(parts, owner.name);
  addRuleSearchPart(parts, owner.username);
  addRuleSearchPart(parts, owner.displayRemark);
  addRuleSearchPart(parts, owner.email);
  addRuleSearchPart(parts, owner.id ? `用户 #${owner.id}` : "");
}

function addRuleSearchTunnelParts(parts: string[], tunnel: any | null | undefined, filters: RuleFilterState) {
  if (!tunnel) return;
  addRuleSearchPart(parts, tunnel.name);
  addRuleSearchPart(parts, tunnel.mode);
  addRuleSearchPart(parts, tunnel.id ? `隧道 #${tunnel.id}` : "");
  try {
    addRuleSearchPart(parts, getTunnelRouteText(tunnel, Array.from(filters.hostById.values())));
  } catch {
    // Ignore route text failures; individual hop names are still indexed below.
  }
  getTunnelHopIds(tunnel).forEach((hostId: number) => {
    addRuleSearchHostParts(parts, filters.hostById.get(Number(hostId)), filters, undefined);
  });
}

function addRuleSearchForwardGroupParts(parts: string[], group: any | null | undefined, filters: RuleFilterState, port?: number | string) {
  if (!group) return;
  addRuleSearchPart(parts, group.name);
  addRuleSearchPart(parts, group.domain);
  addRuleSearchPart(parts, group.remark);
  addRuleSearchPart(parts, group.displayRemark);
  addRuleSearchPart(parts, group.description);
  addRuleSearchPart(parts, group.id ? `${filters.getForwardGroupKindLabel(group)} #${group.id}` : "");
  addRuleSearchPart(parts, filters.getForwardGroupKindLabel(group));
  addRuleSearchPart(parts, desktopRuleTypeLabels[filters.getRuleForwardGroupKind({ forwardGroupId: group.id }, filters.forwardGroupById) || "group"]);
  if (group.domain && port !== undefined) addRuleSearchPart(parts, formatAddressWithPort(group.domain, port));

  const entryGroup = (filters.isForwardChainGroup(group) || filters.normalizeForwardGroupModeForRule(group) === "port") && Number(group.entryGroupId || 0) > 0
    ? filters.forwardGroupById.get(Number(group.entryGroupId))
    : null;
  if (entryGroup) addRuleSearchForwardGroupParts(parts, entryGroup, filters, port);

  (group.members || []).forEach((member: any) => {
    addRuleSearchPart(parts, member.entryAddress);
    addRuleSearchPart(parts, member.connectHost);
    if (member.entryAddress && port !== undefined) addRuleSearchPart(parts, formatAddressWithPort(member.entryAddress, port));
    if (Number(member.hostId || 0) > 0) addRuleSearchHostParts(parts, filters.hostById.get(Number(member.hostId)), filters, port);
    if (Number(member.tunnelId || 0) > 0) addRuleSearchTunnelParts(parts, filters.tunnelById.get(Number(member.tunnelId)), filters);
  });
}

type RuleSearchCacheEntry = {
  hostById: Map<number, any>;
  tunnelById: Map<number, any>;
  forwardGroupById: Map<number, any>;
  userById: Map<number, any>;
  updatedAt: unknown;
  text: string;
};

const ruleSearchTextCache = new WeakMap<object, RuleSearchCacheEntry>();

export function buildRuleSearchText(rule: any, filters: RuleFilterState): string {
  const cacheable = rule !== null && typeof rule === "object";
  if (cacheable) {
    const cached = ruleSearchTextCache.get(rule);
    if (
      cached &&
      cached.hostById === filters.hostById &&
      cached.tunnelById === filters.tunnelById &&
      cached.forwardGroupById === filters.forwardGroupById &&
      cached.userById === filters.userById &&
      cached.updatedAt === rule?.updatedAt
    ) {
      return cached.text;
    }
  }

  const parts: string[] = [];
  const sourcePort = Number(rule?.sourcePort || 0);
  const targetPort = Number(rule?.targetPort || 0);
  const targetIp = String(rule?.targetIp || "").trim();
  const category = filters.getRuleCategory(rule, filters.forwardGroupById);
  const group = rule?.forwardGroupId ? filters.forwardGroupById.get(Number(rule.forwardGroupId)) : null;
  const tunnel = rule?.tunnelId ? filters.tunnelById.get(Number(rule.tunnelId)) : null;
  const entryHostId = filters.getRuleEntryHostId(rule);

  addRuleSearchPart(parts, rule?.name);
  addRuleSearchPart(parts, rule?.id ? `规则 #${rule.id}` : "");
  addRuleSearchPart(parts, desktopRuleTypeLabels[category]);
  addRuleSearchPart(parts, ruleTypeDescriptions[category]);
  addRuleSearchPart(parts, rule?.forwardType);
  addRuleSearchPart(parts, FORWARD_TYPE_LABELS[rule?.forwardType as ForwardType]);
  addRuleSearchPart(parts, formatForwardRuleProtocol(rule?.protocol));
  addRuleSearchPart(parts, rule?.protocol);
  addRuleSearchPort(parts, sourcePort, "入口端口");
  addRuleSearchPort(parts, targetPort, "目标端口");
  addRuleSearchPart(parts, targetIp);
  if (targetIp && targetPort > 0) addRuleSearchPart(parts, formatAddressWithPort(targetIp, targetPort));
  if (sourcePort > 0 && targetIp && targetPort > 0) addRuleSearchPart(parts, `${sourcePort}->${formatAddressWithPort(targetIp, targetPort)}`);

  const storedHostId = Number(rule?.hostId || 0);
  if (!entryHostId || entryHostId === storedHostId) {
    addRuleSearchHostParts(parts, filters.hostById.get(storedHostId), filters, sourcePort);
  } else {
    addRuleSearchHostParts(parts, filters.hostById.get(entryHostId), filters, sourcePort);
  }
  addRuleSearchTunnelParts(parts, tunnel, filters);
  addRuleSearchForwardGroupParts(parts, group, filters, sourcePort);
  addRuleSearchUserParts(parts, filters.userById.get(Number(rule?.userId || 0)));

  parseRuleFailoverTargets(rule?.failoverTargets).forEach((target) => {
    addRuleSearchPart(parts, target.targetIp);
    addRuleSearchPort(parts, target.targetPort, "备用端口");
    if (target.targetIp && target.targetPort > 0) addRuleSearchPart(parts, formatAddressWithPort(target.targetIp, target.targetPort));
  });

  const text = parts.join("\n").toLowerCase();
  if (cacheable) {
    ruleSearchTextCache.set(rule, {
      hostById: filters.hostById,
      tunnelById: filters.tunnelById,
      forwardGroupById: filters.forwardGroupById,
      userById: filters.userById,
      updatedAt: rule?.updatedAt,
      text,
    });
  }
  return text;
}

export function isRuleSearchMatch(rule: any, filters: RuleFilterState): boolean {
  const tokens = String(filters.searchQuery || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const searchText = buildRuleSearchText(rule, filters);
  return tokens.every((token) => searchText.includes(token));
}

export function isForwardRuleVisibleByFilters(rule: any, filters: RuleFilterState): boolean {
  if (filters.isAdmin) {
    if (filters.filterUser === "self" && Number(rule.userId) !== Number(filters.userId)) {
      return false;
    }
    if (filters.filterUser !== "all" && filters.filterUser !== "self" && Number(rule.userId) !== Number(filters.filterUser)) {
      return false;
    }
  }
  const resourceFilter = parseRuleResourceFilter(filters.filterResource);
  if (resourceFilter.type) {
    const group = rule?.forwardGroupId ? filters.forwardGroupById.get(Number(rule.forwardGroupId)) : null;
    const resourceType = filters.getRuleCategory(rule, filters.forwardGroupById);
    if (resourceType !== resourceFilter.type) return false;
    if (resourceFilter.id) {
      const resourceId = resourceType === "tunnel"
        ? Number(rule?.tunnelId || 0)
        : Number(rule?.forwardGroupId || 0);
      if (resourceId !== resourceFilter.id || (resourceType !== "tunnel" && !group)) return false;
    }
  }
  if (filters.ruleCategory !== "all") {
    if (filters.getRuleCategory(rule, filters.forwardGroupById) !== filters.ruleCategory) return false;
  }
  if (!isRuleSearchMatch(rule, filters)) return false;
  return true;
}
