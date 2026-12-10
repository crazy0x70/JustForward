import { t as translateText, useLanguage } from "@/i18n";
import { translateErrorNotificationText } from "@/i18n/messages";
import { LatencyRating } from "@/components/LatencyRating";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { countryCodeToEmoji, type LinkTestNodeMeta } from "@/lib/linkTestNodeMeta";
import { cn } from "@/lib/utils";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { SpinnerGapIcon } from "@phosphor-icons/react";

type ProbeHopMeta = {
  message?: string | null; method?: string | null; groupKey?: string | null; groupLabel?: string | null;
  fromHostId?: number | null; toHostId?: number | null; hopIndex?: number | null; hopCount?: number | null;
};
export type LinkTestDetail = ProbeHopMeta & {
  success: boolean; latencyMs: number | null; hopLabel?: string | null; routeLabel?: string | null; pending?: boolean | null;
};
export type ParsedLinkTestMessage = {
  kind?: string; message: string; details: LinkTestDetail[]; totalLatencyMs: number | null; tunnelProbeTimedOut?: boolean;
};
type ProbeSegment = ProbeHopMeta & {
  from: string; to: string; fromMeta?: LinkTestNodeMeta; toMeta?: LinkTestNodeMeta;
  success: boolean; latencyMs: number | null; pending?: boolean; idle?: boolean; latencyLabel?: string | null;
};
export type LinkTestPlannedSegment = ProbeHopMeta & {
  from: string; to: string; fromMeta?: LinkTestNodeMeta; toMeta?: LinkTestNodeMeta;
  success?: boolean; latencyMs?: number | null; pending?: boolean | null;
};
export type LinkTestEndpointIds = { fromHostId: number | null; toHostId: number | null; hopIndex: number | null; hopCount: number | null };

const parseIntBound = (value: unknown, min: number) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : null;
};
const positiveInteger = (v: unknown) => parseIntBound(v, 1);
const nonNegativeInteger = (v: unknown) => parseIntBound(v, 0);
const strOrNull = (v: unknown) => (typeof v === "string" ? v : null);
const hasUsableLatencyValue = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const hasLatencyValue = (detail: LinkTestDetail) => hasUsableLatencyValue(detail.latencyMs);
const isTimeoutMessage = (msg: unknown) => /(?:超时|timeout)/i.test(String(msg || ""));

export function parseLinkTestMessage(raw: unknown): ParsedLinkTestMessage {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { message: "", details: [], totalLatencyMs: null };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      const source = parsed as any;
      const details: LinkTestDetail[] = Array.isArray(source.details) ? source.details.map((item: any) => ({
        success: !!item?.success, latencyMs: typeof item?.latencyMs === "number" ? item.latencyMs : null,
        message: strOrNull(item?.message), hopLabel: strOrNull(item?.hopLabel), routeLabel: strOrNull(item?.routeLabel),
        method: strOrNull(item?.method), pending: item?.pending === true,
        groupKey: strOrNull(item?.groupKey), groupLabel: strOrNull(item?.groupLabel),
        fromHostId: positiveInteger(item?.fromHostId), toHostId: positiveInteger(item?.toHostId),
        hopIndex: nonNegativeInteger(item?.hopIndex), hopCount: positiveInteger(item?.hopCount),
      })) : [];
      return {
        kind: typeof source.kind === "string" ? source.kind : undefined,
        message: strOrNull(source.message) ?? strOrNull(source.error) ?? strOrNull(source.reason) ?? "",
        details,
        totalLatencyMs: typeof source.totalLatencyMs === "number" ? source.totalLatencyMs : null,
        tunnelProbeTimedOut: source.tunnelProbeTimedOut === true,
      };
    }
  } catch { /* Plain text legacy results */ }
  return { message: text, details: [], totalLatencyMs: null };
}

export const hasPendingLinkTestDetails = (parsed: ParsedLinkTestMessage | null | undefined) => (parsed?.details || []).some((d) => d.pending === true);
export const formatLinkTestRoute = (detail: LinkTestDetail) => String(detail.routeLabel || detail.hopLabel || "链路").trim().replace(/^第\s*\d+\s*跳\s*/, "");

function TestingSpinnerLabel({ text }: { text: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <SpinnerGapIcon aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" />
      {translateText(text)}
    </span>
  );
}

const PROBE_TONE_CLASSES = {
  testing: { line: "bg-primary/70", text: "text-primary", badge: "border-primary/20 text-primary" },
  idle: { line: "bg-border", text: "text-muted-foreground", badge: "border-border/70 text-muted-foreground" },
  ok: { line: "bg-emerald-500/70", text: "text-emerald-600 dark:text-emerald-400", badge: "border-emerald-500/20 text-emerald-600 dark:text-emerald-400" },
  failed: { line: "bg-destructive/70", text: "text-destructive", badge: "border-destructive/20 text-destructive" },
} as const;

function currentTotalBacksPlannedResult(parsed: ParsedLinkTestMessage, plannedSegments: LinkTestPlannedSegment[]) {
  const details = parsed.details || [];
  if (parsed.kind !== "forward-via-tunnel" || !hasUsableLatencyValue(parsed.totalLatencyMs) || !details.length
    || details.some((d) => d.pending || !d.success || !hasUsableLatencyValue(d.latencyMs))) return -1;
  const candidates = plannedSegments
    .map((segment, index) => ({ segment, index }))
    .filter(({ segment }) => segment.success === true && hasUsableLatencyValue(segment.latencyMs) && segment.pending !== true);
  if (candidates.length !== 1) return -1;
  const detailTotal = details.reduce((sum, d) => sum + Number(d.latencyMs), 0);
  return Math.abs(detailTotal + Number(candidates[0].segment.latencyMs) - Number(parsed.totalLatencyMs)) <= 0.11 ? candidates[0].index : -1;
}

function formatLatencyMs(value: number | null | undefined) {
  if (!hasUsableLatencyValue(value)) return "--";
  const rounded = Math.round(Number(value) * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} ms`;
}

export function shortNodeLabel(value: string, maxLength = 14) {
  const text = String(value || "").trim() || "-";
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  if (maxLength <= 4) return `${chars.slice(0, Math.max(1, maxLength - 1)).join("")}…`;
  const budget = maxLength - 1;
  const maxTail = Math.min(7, Math.max(2, budget - 3));
  const suffixMatch = text.match(/(?:[A-Za-z0-9]{1,6}[-_#]\d{1,4}|[-_#:]\s*[A-Za-z0-9]{1,6})$/);
  let tailLength = Math.min(maxTail, Math.min(6, Math.max(5, Math.floor(budget * 0.45))));
  if (suffixMatch) {
    const matchedLen = Array.from(suffixMatch[0].trim()).length;
    if (matchedLen >= 2 && matchedLen <= maxTail) tailLength = matchedLen >= 3 ? matchedLen : Math.max(matchedLen, Math.min(5, maxTail));
  }
  const headLength = Math.max(2, budget - tailLength);
  tailLength = Math.max(1, budget - headLength);
  const head = chars.slice(0, headLength).join("").trimEnd();
  return `${head || chars.slice(0, 1).join("")}…${chars.slice(chars.length - tailLength).join("").trimStart()}`;
}

const cleanNodeLabel = (v: string) => String(v || "").replace(/^第\s*\d+\s*跳\s*/i, "").replace(/^\d+\s*\/\s*\d+\s*/, "").trim();
const normalizeEndpointLabel = (v: string) => cleanNodeLabel(v).replace(/\s+/g, " ").trim().toLowerCase();
const isSelfLoopEndpoint = (from: string, to: string) => { const f = normalizeEndpointLabel(from); return !!f && f === normalizeEndpointLabel(to); };
const withNodeLabel = (meta: LinkTestNodeMeta | undefined, fallback: string) => String(meta?.label || "").trim() || fallback;
const uniqueLabels = (values: string[]) => Array.from(new Set(values.map((v) => String(v || "").trim()).filter(Boolean)));

function endpointMatchKeys(label: string, meta?: LinkTestNodeMeta) {
  const keys = new Set<string>();
  for (const raw of [label, cleanNodeLabel(label), meta?.label, ...String(meta?.address || "").split(/\s*\/\s*/)]) {
    const text = String(raw || "").trim();
    if (!text) continue;
    for (const c of [text, text.replace(/^目标\s+/i, "").trim(), text.replace(/^\[/, "").replace(/\]$/, "").trim()]) {
      const key = normalizeEndpointLabel(c);
      if (key) keys.add(key);
    }
  }
  return keys;
}

function endpointLabelsMatch(lLabel: string, lMeta: LinkTestNodeMeta | undefined, rLabel: string, rMeta: LinkTestNodeMeta | undefined) {
  const lKeys = endpointMatchKeys(lLabel, lMeta), rKeys = endpointMatchKeys(rLabel, rMeta);
  if (!lKeys.size || !rKeys.size) return false;
  const lKey = normalizeEndpointLabel(lMeta?.label || lLabel), rKey = normalizeEndpointLabel(rMeta?.label || rLabel);
  return (!!lKey && lKey === rKey) || Array.from(lKeys).some((k) => rKeys.has(k));
}

function parseRouteEndpoints(detail: LinkTestDetail, index: number) {
  const route = formatLinkTestRoute(detail).replace(/\s+/g, " ").trim();
  const arrowParts = route.split(/\s*(?:->|→|=>|至|到)\s*/).map((s) => s.trim()).filter(Boolean);
  if (arrowParts.length >= 2) return { from: cleanNodeLabel(arrowParts[0]), to: arrowParts.slice(1).map(cleanNodeLabel).join(" -> ") };
  const hopMatch = String(detail.hopLabel || "").replace(/\s+/g, " ").trim().match(/(?:(?:入口|出口)\s*)?(?:\d+\s*\/\s*\d+\s*)?(.+?)\s*->\s*(.+)$/);
  if (hopMatch) return { from: cleanNodeLabel(hopMatch[1]), to: cleanNodeLabel(hopMatch[2]) };
  return {
    from: index === 0 ? translateText("入口") : translateText("节点 {0}", [index + 1]),
    to: route && route !== "链路" ? route : translateText("节点 {0}", [index + 2]),
  };
}

export function getLinkTestDetailEndpointIds(detail: LinkTestDetail): LinkTestEndpointIds {
  let fromHostId = positiveInteger(detail.fromHostId), toHostId = positiveInteger(detail.toHostId);
  let hopIndex = nonNegativeInteger(detail.hopIndex), hopCount = positiveInteger(detail.hopCount);
  for (const label of [detail.hopLabel, detail.routeLabel].map((v) => String(v || "").replace(/\s+/g, " ").trim()).filter(Boolean)) {
    if (hopIndex === null || hopCount === null) {
      const m = label.match(/^(\d+)\s*\/\s*(\d+)(?:\s|$)/);
      if (m) { hopIndex = Number(m[1]) - 1; hopCount = Number(m[2]); }
    }
    if (fromHostId !== null && toHostId !== null) continue;
    const e = label.match(/(?:^|\s)(\d+)\s*->\s*(\d+)(?:\s|$)/);
    if (e) {
      if (fromHostId === null) fromHostId = positiveInteger(e[1]);
      if (toHostId === null) toHostId = positiveInteger(e[2]);
    }
  }
  return { fromHostId, toHostId, hopIndex, hopCount };
}

function lookupNodeMeta(meta: Record<string, LinkTestNodeMeta | undefined> | undefined, label: string) {
  if (!meta) return undefined;
  const clean = cleanNodeLabel(label), alias = clean.replace(/^目标\s+/i, "").trim();
  return meta[label] || meta[clean] || meta[clean.toLowerCase()] || meta[alias] || meta[alias.toLowerCase()];
}

function lookupNodeTooltipContent(tooltips: Record<string, ReactNode> | undefined, label: string, meta?: LinkTestNodeMeta) {
  if (!tooltips) return null;
  const mLabel = String(meta?.label || "");
  for (const c of [label, cleanNodeLabel(label), normalizeEndpointLabel(label), mLabel, cleanNodeLabel(mLabel), normalizeEndpointLabel(mLabel)]) {
    const key = String(c || "").trim();
    if (key && tooltips[key]) return tooltips[key];
  }
  return null;
}

function getMultiSourceAdjustedDetailsTotalLatency(details: LinkTestDetail[]) {
  const visible = (details || []).filter((d) => d.pending || d.success || d.message || hasLatencyValue(d));
  const firstTarget = visible.length >= 2 ? parseRouteEndpoints(visible[0], 0).to : "";
  if (!firstTarget) return null;
  const initial: LinkTestDetail[] = [];
  for (let i = 0; i < visible.length; i += 1) {
    const ep = parseRouteEndpoints(visible[i], i);
    if (ep.to !== firstTarget || visible[i].groupKey || isSelfLoopEndpoint(ep.from, ep.to)) break;
    initial.push(visible[i]);
  }
  if (initial.length < 2 || uniqueLabels(initial.map((d, i) => parseRouteEndpoints(d, i).from)).length < 2) return null;
  const latencies = visible.map((d) => (d.success && hasLatencyValue(d) ? Number(d.latencyMs) : null));
  if (latencies.some((v) => v === null)) return null;
  const nums = latencies as number[];
  return Math.max(...nums.slice(0, initial.length)) + nums.slice(initial.length).reduce((sum, v) => sum + v, 0);
}

const segmentResultKey = (s: Pick<ProbeSegment, "from" | "to" | "fromHostId" | "toHostId" | "hopIndex" | "hopCount" | "groupKey">) =>
  [normalizeEndpointLabel(s.groupKey || ""), s.fromHostId ? `host:${s.fromHostId}` : normalizeEndpointLabel(s.from), s.toHostId ? `host:${s.toHostId}` : normalizeEndpointLabel(s.to), s.hopIndex ?? "", s.hopCount ?? ""].join(">");

const segmentHasConcreteResult = (s: ProbeSegment) =>
  !s.idle && (s.pending === true || hasUsableLatencyValue(s.latencyMs) || !!s.message || s.success === false || !!s.latencyLabel);

const segmentNeedsCachedResult = (s: ProbeSegment) =>
  !s.idle && !s.pending && s.success && !hasUsableLatencyValue(s.latencyMs) && !s.message && !s.latencyLabel;

function mergeProbeSegmentsWithCache(segments: ProbeSegment[], cachedSegments: ProbeSegment[]) {
  if (!segments.length || !cachedSegments.length) return segments;
  const used = new Set<number>();
  return segments.map((seg, index) => {
    if (!segmentNeedsCachedResult(seg)) return seg;
    const cachedIdx = cachedSegments.findIndex((c, ci) => {
      if (used.has(ci) || !segmentHasConcreteResult(c) || c.pending) return false;
      if (segmentResultKey(c) === segmentResultKey(seg)) return true;
      return ci === index
        && (!seg.groupKey || !c.groupKey || seg.groupKey === c.groupKey)
        && ((!seg.fromHostId && !seg.toHostId) || (!!seg.fromHostId && seg.fromHostId === c.fromHostId) || (!!seg.toHostId && seg.toHostId === c.toHostId))
        && (!seg.fromHostId || !c.fromHostId || seg.fromHostId === c.fromHostId)
        && (!seg.toHostId || !c.toHostId || seg.toHostId === c.toHostId)
        && (seg.hopIndex ?? null) === (c.hopIndex ?? null) && (seg.hopCount ?? null) === (c.hopCount ?? null)
        && endpointLabelsMatch(seg.from, seg.fromMeta, c.from, c.fromMeta) && endpointLabelsMatch(seg.to, seg.toMeta, c.to, c.toMeta);
    });
    if (cachedIdx < 0) return seg;
    used.add(cachedIdx);
    const c = cachedSegments[cachedIdx];
    return { ...seg, success: c.success, latencyMs: c.latencyMs, message: c.message, method: seg.method || c.method, pending: false, idle: false, latencyLabel: c.latencyLabel };
  });
}

function buildProbeSegments(input: {
  parsed: ParsedLinkTestMessage; fallbackLatencyMs?: number | null; isSuccess: boolean; isTesting: boolean;
  sourceLabel?: string; targetLabel?: string; nodeMeta?: Record<string, LinkTestNodeMeta | undefined>; plannedSegments?: LinkTestPlannedSegment[];
}) {
  const visibleDetails = input.parsed.details || [];
  const resolveMeta = (hostId: number | null, label: string, preferHostId: boolean, allowAlias = true) => {
    const byId = hostId ? lookupNodeMeta(input.nodeMeta, String(hostId)) : undefined;
    const byLabel = allowAlias ? lookupNodeMeta(input.nodeMeta, label) : undefined;
    return preferHostId ? (byId || byLabel) : (byLabel || byId);
  };
  const detailSegments = (allowLabelAliases = true) => visibleDetails.map((d, i): ProbeSegment => {
    const ep = parseRouteEndpoints(d, i), ids = getLinkTestDetailEndpointIds(d);
    const fromMeta = resolveMeta(ids.fromHostId, ep.from, true, allowLabelAliases);
    const toMeta = resolveMeta(ids.toHostId, ep.to, true, allowLabelAliases);
    return {
      from: withNodeLabel(fromMeta, ep.from), to: withNodeLabel(toMeta, ep.to), ...ids, fromMeta, toMeta,
      success: !!d.success, latencyMs: d.success && hasLatencyValue(d) ? d.latencyMs : null,
      message: d.message || null, method: d.method || null, pending: d.pending === true, idle: false,
      groupKey: d.groupKey || null, groupLabel: d.groupLabel || null,
    };
  });

  const planned = (input.plannedSegments || []).map((s) => ({
    ...s, from: cleanNodeLabel(s.from), to: cleanNodeLabel(s.to), groupKey: s.groupKey || null, groupLabel: s.groupLabel || null,
    fromHostId: positiveInteger(s.fromHostId), toHostId: positiveInteger(s.toHostId), hopIndex: nonNegativeInteger(s.hopIndex), hopCount: positiveInteger(s.hopCount),
  })).filter((s) => s.from && s.to && !isSelfLoopEndpoint(s.from, s.to));

  const hasGroupedPlanned = planned.some((s) => !!s.groupKey);
  if (visibleDetails.length > 0 && !(planned.length > 0 && (hasGroupedPlanned || visibleDetails.length <= planned.length))) return detailSegments();

  if (planned.length > 0) {
    const detailRecords = visibleDetails.map((detail, index) => {
      const endpoints = parseRouteEndpoints(detail, index), endpointIds = getLinkTestDetailEndpointIds(detail);
      return { detail, index, endpoints, endpointIds, fromMeta: resolveMeta(endpointIds.fromHostId, endpoints.from, false), toMeta: resolveMeta(endpointIds.toHostId, endpoints.to, false) };
    });
    const usedDetailIndexes = new Set<number>();
    const epMatch = (pL: string, pM: LinkTestNodeMeta | undefined, pId: number | null, dL: string, dM: LinkTestNodeMeta | undefined, dId: number | null) =>
      (pId !== null && dId !== null ? pId === dId : endpointLabelsMatch(pL, pM, dL, dM));
    const multiHop0Count = planned.filter((p) => p.hopIndex === 0).length;

    const rendered = planned.map((seg, idx): ProbeSegment => {
      const fromMeta = seg.fromMeta || lookupNodeMeta(input.nodeMeta, seg.from);
      const toMeta = seg.toMeta || lookupNodeMeta(input.nodeMeta, seg.to);
      const rec = detailRecords.find((r) => (
        !usedDetailIndexes.has(r.index)
        && (!seg.groupKey || !r.detail.groupKey || r.detail.groupKey === seg.groupKey)
        && ((seg.fromHostId === null && seg.toHostId === null) || (seg.fromHostId !== null && r.endpointIds.fromHostId === seg.fromHostId) || (seg.toHostId !== null && r.endpointIds.toHostId === seg.toHostId))
        && (!!seg.groupKey || seg.hopIndex === null || seg.hopIndex === r.endpointIds.hopIndex)
        && (!!seg.groupKey || seg.hopCount === null || seg.hopCount === r.endpointIds.hopCount)
        && epMatch(seg.from, fromMeta, seg.fromHostId, r.endpoints.from, r.fromMeta, r.endpointIds.fromHostId)
        && epMatch(seg.to, toMeta, seg.toHostId, r.endpoints.to, r.toMeta, r.endpointIds.toHostId)
      )) ?? null;
      if (rec) usedDetailIndexes.add(rec.index);
      const detail = rec?.detail || null;
      const detailSuccess = detail && typeof detail.success === "boolean" ? !!detail.success : undefined;
      const detailLatency = detail?.success && hasLatencyValue(detail) ? detail.latencyMs : null;
      const detailMessage = detail?.message || null;
      const hasExplicitSuccess = typeof seg.success === "boolean" || typeof detailSuccess === "boolean";
      const hasExplicitLatency = hasUsableLatencyValue(seg.latencyMs) || hasUsableLatencyValue(detailLatency);
      const hasExplicitState = hasExplicitSuccess || hasExplicitLatency || !!seg.message || !!detailMessage || seg.pending === true || detail?.pending === true;
      const isLast = idx === planned.length - 1;
      const idle = !hasExplicitState && !input.isTesting && ((visibleDetails.length > 0 && !rec) || (!input.isSuccess && !input.parsed.message && !hasUsableLatencyValue(input.fallbackLatencyMs)));
      const pending = seg.pending === true || detail?.pending === true || (input.isTesting && !hasExplicitState);
      const success = pending ? true : idle ? false : typeof detailSuccess === "boolean" ? detailSuccess : hasExplicitSuccess ? !!seg.success : hasExplicitLatency ? true : (!input.isSuccess && input.parsed.message && !isLast) ? true : input.isSuccess;
      return {
        from: withNodeLabel(fromMeta, seg.from), to: withNodeLabel(toMeta, seg.to),
        fromHostId: seg.fromHostId, toHostId: seg.toHostId, hopIndex: seg.hopIndex, hopCount: seg.hopCount, fromMeta, toMeta, success,
        latencyMs: success && hasUsableLatencyValue(detailLatency) ? Number(detailLatency)
          : success && hasUsableLatencyValue(seg.latencyMs) ? Number(seg.latencyMs)
          : !input.isTesting && input.isSuccess && planned.length === 1 && hasUsableLatencyValue(input.fallbackLatencyMs) ? Number(input.fallbackLatencyMs) : null,
        message: idle && visibleDetails.length > 0 && seg.hopIndex === 0 && multiHop0Count > 1 ? "未收到探测结果"
          : !pending && !success ? detailMessage || seg.message || (isLast ? input.parsed.message || null : null) : null,
        method: detail?.method || seg.method || null, pending, idle, groupKey: seg.groupKey || null, groupLabel: seg.groupLabel || null,
      };
    });
    return visibleDetails.length > 0 && usedDetailIndexes.size !== visibleDetails.length && !hasGroupedPlanned ? detailSegments(false) : rendered;
  }

  const src = input.sourceLabel || translateText("源节点"), dst = input.targetLabel || translateText("目的节点");
  const fromMeta = lookupNodeMeta(input.nodeMeta, src), toMeta = lookupNodeMeta(input.nodeMeta, dst);
  const idle = !input.isTesting && !input.isSuccess && !input.parsed.message && !hasUsableLatencyValue(input.fallbackLatencyMs);
  return [{
    from: withNodeLabel(fromMeta, src), to: withNodeLabel(toMeta, dst), fromMeta, toMeta,
    success: input.isTesting ? true : input.isSuccess,
    latencyMs: !input.isTesting && input.isSuccess && hasUsableLatencyValue(input.fallbackLatencyMs) ? Number(input.fallbackLatencyMs) : null,
    message: !input.isTesting && !input.isSuccess ? input.parsed.message || null : null,
    method: null, pending: input.isTesting, idle, groupKey: null, groupLabel: null,
  }];
}

type ReconstructedChain = { key: string; entrySegments: ProbeSegment[]; convergenceLabel: string; convergenceMeta?: LinkTestNodeMeta; restSegments: ProbeSegment[] };
type IndexedProbeEdge = { index: number; segment: ProbeSegment; fromKey: string; toKey: string };

function buildCanonicalNodeKeyResolver(segments: ProbeSegment[]) {
  const byLabel = new Map<string, Set<number>>();
  const record = (hostId: number | null | undefined, label: string) => {
    const id = positiveInteger(hostId), norm = normalizeEndpointLabel(label);
    if (!id || !norm) return;
    let ids = byLabel.get(norm);
    if (!ids) byLabel.set(norm, (ids = new Set()));
    ids.add(id);
  };
  for (const s of segments) { record(s.fromHostId, s.from); record(s.toHostId, s.to); }
  const uniqueByLabel = new Map<string, number>();
  for (const [label, ids] of byLabel) if (ids.size === 1) uniqueByLabel.set(label, Array.from(ids)[0]);
  return (hostId: number | null | undefined, label: string) => {
    const id = positiveInteger(hostId);
    if (id) return `host:${id}`;
    const norm = normalizeEndpointLabel(label), inferred = norm ? uniqueByLabel.get(norm) : undefined;
    return inferred ? `host:${inferred}` : norm;
  };
}

function reconstructMultiHopChains(segments: ProbeSegment[]): ReconstructedChain[] | null {
  if (segments.length < 2) return null;
  const resolveKey = buildCanonicalNodeKeyResolver(segments);
  const edges: IndexedProbeEdge[] = [], outgoing = new Map<string, IndexedProbeEdge[]>(), inDegree = new Map<string, number>(), nodeOrder: string[] = [], seenNodes = new Set<string>();
  const recordNode = (key: string) => { if (!seenNodes.has(key)) { seenNodes.add(key); nodeOrder.push(key); inDegree.set(key, 0); } };

  segments.forEach((segment, index) => {
    const fromKey = resolveKey(segment.fromHostId, segment.from) || normalizeEndpointLabel(segment.from);
    let toKey = resolveKey(segment.toHostId, segment.to) || normalizeEndpointLabel(segment.to);
    if (fromKey && toKey && fromKey === toKey && positiveInteger(segment.fromHostId) && !positiveInteger(segment.toHostId)) toKey = `label:${normalizeEndpointLabel(segment.to)}`;
    if (!fromKey || !toKey || fromKey === toKey) return;
    recordNode(fromKey); recordNode(toKey);
    const edge: IndexedProbeEdge = { index, segment, fromKey, toKey };
    edges.push(edge);
    const list = outgoing.get(fromKey);
    if (list) list.push(edge); else outgoing.set(fromKey, [edge]);
    inDegree.set(toKey, (inDegree.get(toKey) || 0) + 1);
  });
  if (edges.length < 2) return null;

  const rawPaths: IndexedProbeEdge[][] = [], covered = new Set<number>();
  let overflowed = false;
  const dfs = (nodeKey: string, path: IndexedProbeEdge[], visited: Set<string>) => {
    if (overflowed) return;
    const nextEdges = (outgoing.get(nodeKey) || []).filter((e) => !visited.has(e.toKey));
    if (!nextEdges.length || path.length >= 12) {
      if (path.length) {
        if (rawPaths.length >= 64) { overflowed = true; return; }
        rawPaths.push([...path]);
        path.forEach((e) => covered.add(e.index));
      }
      return;
    }
    for (const edge of nextEdges) {
      visited.add(edge.toKey); path.push(edge);
      dfs(edge.toKey, path, visited);
      path.pop(); visited.delete(edge.toKey);
      if (overflowed) return;
    }
  };

  for (const src of nodeOrder.filter((k) => (inDegree.get(k) || 0) === 0)) {
    dfs(src, [], new Set([src]));
    if (overflowed) return null;
  }
  while (covered.size < edges.length && !overflowed) {
    const uncovered = edges.filter((e) => !covered.has(e.index)).sort((a, b) => ((a.segment.hopIndex ?? Number.MAX_SAFE_INTEGER) - (b.segment.hopIndex ?? Number.MAX_SAFE_INTEGER)) || (a.index - b.index));
    if (!uncovered.length) break;
    const before = covered.size;
    dfs(uncovered[0].fromKey, [], new Set([uncovered[0].fromKey]));
    if (covered.size === before) break;
  }
  if (overflowed || !rawPaths.some((p) => p.length >= 2)) return null;

  const groups = new Map<string, { key: string; entryEdges: IndexedProbeEdge[]; entrySet: Set<number>; restEdges: IndexedProbeEdge[] }>();
  for (const path of rawPaths) {
    const [firstEdge, ...restEdges] = path;
    const key = restEdges.length > 0 ? `downstream:${restEdges.map((e) => e.index).join(">")}` : `single:${firstEdge.toKey}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, entryEdges: [], entrySet: new Set(), restEdges }));
    if (!g.entrySet.has(firstEdge.index)) { g.entrySet.add(firstEdge.index); g.entryEdges.push(firstEdge); }
  }
  return Array.from(groups.values()).map((g) => {
    const entrySegments = g.entryEdges.map((e) => e.segment), restSegments = g.restEdges.map((e) => e.segment);
    return { key: g.key, entrySegments, restSegments, convergenceLabel: entrySegments[0]?.to || restSegments[0]?.from || "", convergenceMeta: entrySegments.find((s) => s.toMeta)?.toMeta || restSegments[0]?.fromMeta };
  });
}

function getInitialConvergedEntryView(segments: ProbeSegment[]) {
  const firstTarget = segments.length >= 2 ? segments[0]?.to : "";
  if (!firstTarget) return null;
  const entrySegments: ProbeSegment[] = [];
  for (const seg of segments) {
    if (seg.groupKey || seg.to !== firstTarget || isSelfLoopEndpoint(seg.from, seg.to)) break;
    entrySegments.push(seg);
  }
  if (entrySegments.length < 2 || uniqueLabels(entrySegments.map((s) => s.from)).length < 2) return null;
  const restSegments = segments.slice(entrySegments.length);
  if (restSegments.some((s, i) => s.from !== (i === 0 ? firstTarget : restSegments[i - 1].to))) return null;
  return { entrySegments, restSegments, convergenceLabel: firstTarget, convergenceMeta: entrySegments[0]?.toMeta };
}

export function extractLinkTestFailureReason(parsed: ParsedLinkTestMessage): string {
  const seen = new Set<string>();
  const reasons: string[] = [];
  for (const detail of parsed.details || []) {
    const raw = typeof detail.message === "string" ? detail.message.trim() : "";
    if (detail.pending || detail.success || !raw || raw === "未收到探测结果") continue;
    const translated = translateErrorNotificationText(raw);
    if (!seen.has(translated)) { seen.add(translated); reasons.push(translated); }
  }
  if (reasons.length > 0) return reasons.join("; ");
  const top = parsed.message.trim();
  return top ? translateErrorNotificationText(top) : "";
}

export function getLinkTestTotalLatency(input: { parsed: ParsedLinkTestMessage; fallbackLatencyMs?: number | null; isSuccess: boolean }) {
  if (hasUsableLatencyValue(input.parsed.totalLatencyMs)) return Number(input.parsed.totalLatencyMs);
  const adjusted = getMultiSourceAdjustedDetailsTotalLatency(input.parsed.details || []);
  if (hasUsableLatencyValue(adjusted)) return Number(adjusted);
  const details = input.parsed.details || [];
  if (details.length > 0) {
    const ok = details.filter((d) => d.success && hasLatencyValue(d));
    return input.isSuccess && ok.length === details.length ? ok.reduce((sum, d) => sum + Number(d.latencyMs || 0), 0) : null;
  }
  return input.isSuccess && hasUsableLatencyValue(input.fallbackLatencyMs) ? Number(input.fallbackLatencyMs) : null;
}

export function LinkTestProbeView({
  parsed, fallbackLatencyMs, isSuccess, isTesting,
  sourceLabel = translateText("入口"), targetLabel = translateText("目标"),
  nodeMeta, nodeTooltips, plannedSegments, ignorePlannedResultsWhenDetailsPresent = false,
  compactFrom = 4, roomyNodes = false, mobileStacked = true, wrapDesktopRows = true, className,
}: {
  parsed: ParsedLinkTestMessage; fallbackLatencyMs?: number | null; isSuccess: boolean; isTesting: boolean;
  sourceLabel?: string; targetLabel?: string; nodeMeta?: Record<string, LinkTestNodeMeta | undefined>;
  nodeTooltips?: Record<string, ReactNode>; plannedSegments?: LinkTestPlannedSegment[];
  ignorePlannedResultsWhenDetailsPresent?: boolean; compactFrom?: number; roomyNodes?: boolean;
  mobileStacked?: boolean; wrapDesktopRows?: boolean; className?: string;
}) {
  const language = useLanguage();
  const effectivePlannedSegments = useMemo(() => {
    if (!ignorePlannedResultsWhenDetailsPresent || (!isTesting && !(parsed.details || []).length)) return plannedSegments;
    const backedIdx = isTesting ? -1 : currentTotalBacksPlannedResult(parsed, plannedSegments || []);
    return plannedSegments?.map((s, idx) => idx === backedIdx ? s : {
      ...s, success: parsed.tunnelProbeTimedOut ? false : undefined, latencyMs: null,
      message: parsed.tunnelProbeTimedOut ? translateText("探测超时") : null, pending: false,
    });
  }, [ignorePlannedResultsWhenDetailsPresent, isTesting, language, parsed, plannedSegments]);

  const rawSegments = useMemo(
    () => buildProbeSegments({ parsed, fallbackLatencyMs, isSuccess, isTesting, sourceLabel, targetLabel, nodeMeta, plannedSegments: effectivePlannedSegments }),
    [effectivePlannedSegments, fallbackLatencyMs, isSuccess, isTesting, language, nodeMeta, parsed, sourceLabel, targetLabel],
  );
  const segmentCacheRef = useRef<{ topologyKey: string; segments: ProbeSegment[] } | null>(null);
  const topologyKey = useMemo(() => `${language}|${rawSegments.map(segmentResultKey).join("|")}`, [language, rawSegments]);
  useEffect(() => { if (isTesting) segmentCacheRef.current = null; }, [isTesting]);
  const segments = useMemo(
    () => mergeProbeSegmentsWithCache(rawSegments, !isTesting && segmentCacheRef.current?.topologyKey === topologyKey ? segmentCacheRef.current.segments : []),
    [isTesting, rawSegments, topologyKey],
  );
  useEffect(() => {
    if (isTesting || !topologyKey || !segments.length || !segments.some((s) => segmentHasConcreteResult(s) && !s.pending)) return;
    segmentCacheRef.current = { topologyKey, segments: segments.map((s) => ({ ...s })) };
  }, [isTesting, segments, topologyKey]);

  const effectiveTesting = isTesting || segments.some((s) => s.pending);
  const branchKey = segments.length > 1 ? segments[0]?.groupKey || null : null;
  const branchSegments = branchKey && segments.every((s) => s.groupKey === branchKey) ? segments : [];
  const branchLabel = branchSegments[0]?.groupLabel || translateText("同级出口");
  const isBranchView = branchSegments.length > 1;
  const convergedEntryView = !isBranchView ? getInitialConvergedEntryView(segments) : null;
  const isNonLinear = segments.some((s, i) => i > 0 && s.from !== segments[i - 1].to);
  const chains: ReconstructedChain[] | null = convergedEntryView
    ? [{ key: "converged-entry", ...convergedEntryView }]
    : (!isBranchView && isNonLinear ? reconstructMultiHopChains(segments) : null);
  const isChainView = !!chains?.length;
  const isMultiPathChainView = isChainView && (chains.length > 1 || chains.some((c) => c.entrySegments.length > 1));
  const isIndependentEdgeView = !isBranchView && !isChainView && isNonLinear;

  const branchLatencies = branchSegments.filter((s) => s.success && hasUsableLatencyValue(s.latencyMs)).map((s) => Number(s.latencyMs));
  const branchTotalLatency = isBranchView && !effectiveTesting && branchLatencies.length === branchSegments.length ? Math.max(...branchLatencies) : null;
  const partialPaths = (isBranchView || isMultiPathChainView) && segments.some((s) => s.idle || !s.success || s.message === "未收到探测结果");
  const hasSegments = segments.length > 0;
  const hasResult = effectiveTesting || segments.some(segmentHasConcreteResult);
  const compactPath = segments.length >= compactFrom, densePath = segments.length >= 6;
  const shouldWrapDesktopRows = wrapDesktopRows && segments.length >= 5 && !isBranchView;
  const shouldStretchDesktopPath = !shouldWrapDesktopRows && segments.length <= Math.max(3, compactFrom);
  const desktopRows = shouldWrapDesktopRows
    ? Array.from({ length: Math.ceil(segments.length / 2) }, (_, i) => segments.slice(i * 2, i * 2 + 2))
    : [segments];

  const getSegmentState = (segment: ProbeSegment) => {
    const testing = effectiveTesting && !!segment.pending;
    const missingReport = segment.message === "未收到探测结果";
    const idle = !testing && (!!segment.idle || missingReport);
    const ok = testing || segment.success;
    const timedOut = !testing && !idle && !ok && isTimeoutMessage(segment.message);
    const label = testing || segment.pending ? "探测中"
      : missingReport ? "未收到结果" : idle ? "等待探测"
      : segment.latencyLabel ? segment.latencyLabel
      : ok && hasUsableLatencyValue(segment.latencyMs) ? formatLatencyMs(segment.latencyMs)
      : ok ? "--" : timedOut ? "超时" : "失败";
    const tone = PROBE_TONE_CLASSES[testing ? "testing" : idle ? "idle" : ok ? "ok" : "failed"];
    return { testing, idle, ok, label: testing ? <TestingSpinnerLabel text={label} /> : translateText(label), labelText: translateText(label), lineClass: tone.line, textClass: tone.text, badgeClass: tone.badge };
  };

  const chainSummaries = (chains || []).map((chain) => {
    const entryStates = chain.entrySegments.map(getSegmentState), restStates = chain.restSegments.map(getSegmentState);
    const allSegs = [...chain.entrySegments, ...chain.restSegments], allStates = [...entryStates, ...restStates];
    const isOkLat = (s: ProbeSegment, st: ReturnType<typeof getSegmentState>) => !st.testing && !st.idle && st.ok && hasUsableLatencyValue(s.latencyMs);
    const testing = allStates.some((s) => s.testing), allIdle = allStates.every((s) => s.idle);
    const okEntry = chain.entrySegments.filter((s, i) => isOkLat(s, entryStates[i])).map((s) => Number(s.latencyMs));
    const restLat = chain.restSegments.every((s, i) => isOkLat(s, restStates[i])) ? chain.restSegments.reduce((sum, s) => sum + Number(s.latencyMs), 0) : null;
    const latencyMs = !testing && restLat !== null && okEntry.length > 0 ? Math.max(...okEntry) + restLat : null;
    const anyTimedOut = allSegs.some((s, i) => !allStates[i].testing && !allStates[i].idle && !allStates[i].ok && isTimeoutMessage(s.message));
    return { testing, allIdle, latencyMs, anyTimedOut, failed: !testing && !allIdle && latencyMs === null && allStates.some((s) => !s.ok && !s.idle) };
  });
  const usableChainLatencies = chainSummaries.filter((s) => s.latencyMs !== null).map((s) => Number(s.latencyMs));
  const multiChainFallbackTotal = !effectiveTesting && isMultiPathChainView && !hasUsableLatencyValue(parsed.totalLatencyMs) && isSuccess
    && segments.every((s) => !s.idle && !s.pending) && usableChainLatencies.length > 0 ? Math.max(...usableChainLatencies) : null;
  const totalLatency = effectiveTesting ? null : branchTotalLatency ?? multiChainFallbackTotal ?? getLinkTestTotalLatency({ parsed, fallbackLatencyMs, isSuccess });

  const renderFlag = (meta?: LinkTestNodeMeta) => {
    const cc = String(meta?.countryCode || "").trim().toUpperCase();
    const flagUrl = /^[A-Z]{2}$/.test(cc) ? `https://flagcdn.com/24x18/${cc.toLowerCase()}.png` : "";
    const metaEmoji = String(meta?.emoji || "").trim();
    const fallbackFlag = countryCodeToEmoji(cc) || (/^\p{Regional_Indicator}{2}$/u.test(metaEmoji) ? metaEmoji : "");
    if (!flagUrl) return fallbackFlag ? <span className="text-sm leading-none" aria-hidden="true">{fallbackFlag}</span> : <span className="inline-block h-3.5 w-5" aria-hidden="true" />;
    return (
      <>
        <img src={flagUrl} alt={cc} loading="lazy" referrerPolicy="no-referrer" className="h-3.5 w-5 rounded-[2px] object-cover" onError={(e) => { e.currentTarget.style.display = "none"; const fb = e.currentTarget.nextElementSibling as HTMLElement | null; if (fb) fb.style.display = "inline"; }} />
        <span className="hidden text-sm leading-none" aria-hidden="true">{fallbackFlag}</span>
      </>
    );
  };
  const wrapNodeTooltip = (nodeCard: ReactNode, tooltipContent: ReactNode) =>
    tooltipContent ? <Tooltip><TooltipTrigger asChild>{nodeCard}</TooltipTrigger><TooltipContent collisionPadding={12} className="max-w-[320px] p-3 text-xs">{tooltipContent}</TooltipContent></Tooltip> : nodeCard;
  const resolveNodeView = (label: string, segMeta?: LinkTestNodeMeta) => {
    const meta = segMeta || lookupNodeMeta(nodeMeta, label);
    const region = String(meta?.region || "").trim(), address = String(meta?.address || "").trim();
    return { meta, region, title: [label, address, region].filter(Boolean).join(" / ") || label, tooltipContent: lookupNodeTooltipContent(nodeTooltips, label, meta) };
  };
  const renderNode = (label: string, segMeta?: LinkTestNodeMeta, options?: { wide?: boolean; centered?: boolean }) => {
    const { meta, region, title, tooltipContent } = resolveNodeView(label, segMeta);
    const wide = options?.wide === true, centered = options?.centered === true;
    const widthClass = wide ? (roomyNodes ? "max-w-[228px]" : "max-w-[208px]")
      : centered ? (roomyNodes ? "max-w-[168px]" : "max-w-[144px]")
      : shouldStretchDesktopPath ? (segments.length >= 3 ? "max-w-[104px]" : segments.length >= 2 ? "max-w-[144px]" : roomyNodes ? "max-w-[176px]" : "max-w-[128px]")
      : roomyNodes ? (shouldWrapDesktopRows || densePath ? "max-w-[128px]" : compactPath ? "max-w-[160px]" : "max-w-[176px]")
      : (densePath ? "max-w-[88px]" : compactPath ? "max-w-[104px]" : "max-w-[128px]");
    const maxLen = wide ? (roomyNodes ? 28 : 24) : centered ? (roomyNodes ? 18 : 14) : shouldStretchDesktopPath ? (segments.length >= 3 ? 11 : segments.length >= 2 ? 14 : roomyNodes ? 18 : 14) : (shouldWrapDesktopRows ? 15 : roomyNodes ? 18 : 14);
    const nodeCard = (
      <div className={cn("relative z-10 rounded-md border border-border/70 bg-background px-3 py-2 text-center text-sm font-medium shadow-sm", widthClass, tooltipContent && "cursor-help focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50")} tabIndex={tooltipContent ? 0 : undefined}>
        <span className="block truncate" title={title}>{shortNodeLabel(label, maxLen)}</span>
      </div>
    );
    return (
      <div className={cn("flex shrink-0 flex-col items-center gap-1", centered && "pb-6")}>
        <div className="flex h-5 items-center justify-center text-[11px] font-semibold leading-5 text-muted-foreground" title={region || undefined}>{renderFlag(meta)}</div>
        {wrapNodeTooltip(nodeCard, tooltipContent)}
      </div>
    );
  };
  const renderMobileNode = (label: string, segMeta?: LinkTestNodeMeta) => {
    const { meta, title, tooltipContent } = resolveNodeView(label, segMeta);
    return wrapNodeTooltip(
      <div className={cn("mx-auto flex w-full max-w-[18rem] items-center justify-center gap-2 rounded-md border border-border/70 bg-background px-3 py-2 text-sm font-medium shadow-sm", tooltipContent && "cursor-help focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50")} title={title} tabIndex={tooltipContent ? 0 : undefined}>
        <span className="flex h-4 w-6 shrink-0 items-center justify-center">{renderFlag(meta)}</span>
        <span className="min-w-0 truncate">{shortNodeLabel(label, 22)}</span>
      </div>,
      tooltipContent,
    );
  };

  const renderDesktopConnector = (seg: ProbeSegment, key: string, widthClass = "min-w-[88px] flex-1", showLabel = true, centered = false, pill = true) => {
    const { testing, ok, label, labelText, lineClass, textClass, badgeClass } = getSegmentState(seg);
    return (
      <div key={key} className={cn("relative h-px bg-border", centered ? "self-center" : "mt-[45px]", widthClass)}>
        <div className={cn("absolute inset-x-0 top-0 h-px", lineClass, testing && "animate-pulse")} />
        {showLabel && (
          <span className={cn(pill ? "absolute left-1/2 top-[-2rem] max-w-[8rem] -translate-x-1/2 truncate rounded-full border bg-background px-2 py-0.5 text-center text-xs font-semibold leading-tight tabular-nums shadow-sm" : "absolute left-1/2 top-[-2.05rem] max-w-[18rem] -translate-x-1/2 whitespace-normal text-center text-xs font-semibold leading-tight tabular-nums", pill ? badgeClass : textClass)} title={pill ? (labelText || undefined) : undefined}>
            {label || (pill ? "\u00a0" : ok ? "--" : translateText("失败"))}
          </span>
        )}
      </div>
    );
  };
  const renderMobileConnector = (seg: ProbeSegment, key: string, showLabel = true, heightClass = "h-12") => {
    const { testing, ok, label, lineClass, badgeClass } = getSegmentState(seg);
    return (
      <div key={key} className={cn("relative mx-auto flex max-w-[18rem] items-center justify-center", heightClass)}>
        <div className={cn("absolute bottom-1 top-1 w-px", lineClass, testing && "animate-pulse")} />
        {showLabel && <span className={cn("relative max-w-[16rem] whitespace-normal rounded-full border bg-background px-2 py-0.5 text-center text-xs font-semibold leading-tight tabular-nums shadow-sm", badgeClass)}>{label || (ok ? "--" : translateText("失败"))}</span>}
      </div>
    );
  };
  const renderBranchLine = (seg: ProbeSegment, i: number, mobile = false) => (
    <div key={`${mobile ? "mobile" : "desktop"}-branch-${seg.from}-${seg.to}-${i}`} className={cn(mobile ? "space-y-2" : "flex min-w-[22rem] items-start justify-center px-2 py-3")}>
      {mobile ? renderMobileNode(seg.from, seg.fromMeta) : renderNode(seg.from, seg.fromMeta)}
      {mobile ? renderMobileConnector(seg, `mobile-branch-line-${i}`, true, "h-10") : renderDesktopConnector(seg, `desktop-branch-line-${i}`, "min-w-[80px] flex-1", true, false, false)}
      {mobile ? renderMobileNode(seg.to, seg.toMeta) : renderNode(seg.to, seg.toMeta)}
    </div>
  );
  const renderMobileLinearSegments = (linear: ProbeSegment[], keyPrefix: string, showFirstNode = true) => (
    <div className="space-y-0">
      {linear.map((seg, i) => (
        <div key={`${keyPrefix}-${seg.from}-${seg.to}-${i}`}>
          {showFirstNode && i === 0 ? renderMobileNode(seg.from, seg.fromMeta) : null}
          {renderMobileConnector(seg, `${keyPrefix}-line-${i}`)}
          {renderMobileNode(seg.to, seg.toMeta || linear[i + 1]?.fromMeta)}
        </div>
      ))}
    </div>
  );
  const renderEntryGroupNode = (entrySegments: ProbeSegment[], mobile = false) => (
    <div className={cn("relative z-10 rounded-md border border-border/70 bg-background text-sm font-medium shadow-sm", mobile ? "mx-auto w-full max-w-[18rem] px-3 py-2" : "flex min-h-[72px] min-w-[208px] max-w-[264px] flex-col justify-center self-center px-3 py-2")} title={entrySegments.map((s) => s.from).join(" / ")}>
      <div className="max-h-[12rem] space-y-1 overflow-y-auto pr-1">
        {entrySegments.map((seg, i) => {
          const { ok, label, textClass } = getSegmentState(seg);
          return (
            <div key={`entry-group-${seg.from}-${seg.to}-${i}`} className={cn("flex min-w-0 items-center justify-between gap-2 rounded-sm px-1 py-0.5 leading-tight", textClass)} title={seg.message ? `${seg.from} · ${translateText(seg.message)}` : seg.from}>
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="flex h-3.5 w-5 shrink-0 items-center justify-center">{renderFlag(seg.fromMeta)}</span>
                <span className="min-w-0 truncate">{shortNodeLabel(seg.from, 18)}</span>
              </span>
              <span className="shrink-0 text-xs font-semibold tabular-nums">{label || (ok ? "--" : translateText("失败"))}</span>
            </div>
          );
        })}
      </div>
    </div>
  );

  const renderChainRow = (chain: ReconstructedChain, chainIdx: number, mobile = false) => {
    const { entrySegments, restSegments, convergenceLabel, convergenceMeta } = chain;
    if (entrySegments.length >= 2) {
      const states = entrySegments.map(getSegmentState);
      const entryConn: ProbeSegment = {
        ...entrySegments[0], from: translateText("入口组"), to: convergenceLabel, toMeta: convergenceMeta,
        success: states.some((s) => s.ok), latencyMs: null, message: null, method: null,
        pending: states.some((s) => s.testing), idle: states.every((s) => s.idle), groupKey: null, groupLabel: null, latencyLabel: null,
      };
      if (mobile) {
        return (
          <div className="space-y-0">
            {renderEntryGroupNode(entrySegments, true)}
            {renderMobileConnector(entryConn, `mobile-chain-${chainIdx}-entry-group-line`, false)}
            {renderMobileNode(convergenceLabel, convergenceMeta)}
            {restSegments.length > 0 && renderMobileLinearSegments(restSegments, `mobile-chain-${chainIdx}-rest`, false)}
          </div>
        );
      }
      const wide = restSegments.length <= 1;
      return (
        <div className="mx-auto flex min-w-full w-max items-center justify-center px-2 py-4">
          {renderEntryGroupNode(entrySegments)}
          {renderDesktopConnector(entryConn, `chain-${chainIdx}-entry-group-line`, "w-[88px] shrink-0 flex-none", false, true)}
          {renderNode(convergenceLabel, convergenceMeta, { wide, centered: true })}
          {restSegments.map((seg, i) => (
            <div key={`chain-${chainIdx}-rest-${seg.from}-${seg.to}-${i}`} className="contents">
              {renderDesktopConnector(seg, `chain-${chainIdx}-rest-line-${i}`, i === 0 ? "w-[88px] shrink-0 flex-none" : "min-w-[80px] flex-1", true, true)}
              {renderNode(seg.to, seg.toMeta || restSegments[i + 1]?.fromMeta, { wide, centered: true })}
            </div>
          ))}
        </div>
      );
    }
    const linear = [entrySegments[0], ...restSegments];
    if (mobile) return renderMobileLinearSegments(linear, `mobile-chain-${chainIdx}-linear`, true);
    const wide = linear.length <= 2;
    return (
      <div className="mx-auto flex min-w-full w-max items-center justify-center px-2 py-4">
        {linear.map((seg, i) => (
          <div key={`chain-${chainIdx}-linear-${seg.from}-${seg.to}-${i}`} className="contents">
            {i === 0 ? renderNode(seg.from, seg.fromMeta, { wide, centered: true }) : null}
            {renderDesktopConnector(seg, `chain-${chainIdx}-linear-line-${i}`, linear.length <= 2 ? "min-w-[88px] flex-1" : "w-[72px] shrink-0 flex-none", true, true)}
            {renderNode(seg.to, seg.toMeta || linear[i + 1]?.fromMeta, { wide, centered: true })}
          </div>
        ))}
      </div>
    );
  };

  const renderChainView = (mobile = false) => {
    if (!chains?.length) return null;
    const hideDesktopClass = mobileStacked ? "hidden sm:block" : "";
    if (chains.length === 1) {
      return mobile
        ? <div className="py-2 sm:hidden">{renderChainRow(chains[0], 0, true)}</div>
        : <div className={cn("min-w-0 max-w-full overflow-x-auto overscroll-x-contain pb-1", hideDesktopClass)}><div data-topology-chain="0">{renderChainRow(chains[0], 0, false)}</div></div>;
    }
    return (
      <div className={cn("space-y-3", mobile ? "py-2 sm:hidden" : hideDesktopClass)}>
        {chains.map((chain, i) => {
          const summary = chainSummaries[i];
          const toneKey = summary?.testing ? "testing" : summary?.allIdle ? "idle" : summary?.latencyMs !== null ? "ok" : summary?.failed ? "failed" : "idle";
          const badge = summary?.testing ? <TestingSpinnerLabel text="探测中" /> : summary?.latencyMs !== null ? formatLatencyMs(summary.latencyMs) : summary?.allIdle ? translateText("等待探测") : summary?.anyTimedOut ? translateText("超时") : summary?.failed ? translateText("失败") : "--";
          return (
            <div key={`${mobile ? "mobile" : "desktop"}-chain-${chain.key}-${i}`} data-topology-chain={mobile ? undefined : i} className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5">
              {summary && (
                <div className="flex items-center justify-between gap-2 pb-1 text-xs">
                  <span className="font-medium text-muted-foreground">{translateText("路径 {0}", [i + 1])}</span>
                  <span className={cn("rounded-full border bg-background px-2 py-0.5 text-[11px] font-semibold leading-tight tabular-nums", PROBE_TONE_CLASSES[toneKey].badge)}>{badge}</span>
                </div>
              )}
              <div className={mobile ? "pt-1" : "min-w-0 max-w-full overflow-x-auto overscroll-x-contain pb-1"}>{renderChainRow(chain, i, mobile)}</div>
            </div>
          );
        })}
      </div>
    );
  };

  const desktopConnectorWidth = shouldWrapDesktopRows ? "w-[42px] shrink-0 flex-none"
    : shouldStretchDesktopPath ? (compactPath ? "min-w-[32px] flex-1" : "min-w-[40px] flex-1")
    : densePath ? "w-[42px] shrink-0 flex-none"
    : compactPath ? "w-[56px] shrink-0 flex-none" : "min-w-[96px] flex-1";
  const branchItems = isIndependentEdgeView ? segments : branchSegments;
  const branchHeading = isIndependentEdgeView ? translateText("分段探测") : branchLabel;
  const failureReasons = useMemo(() => {
    if (effectiveTesting || !hasResult) return [];
    const seen = new Set<string>();
    const reasons: string[] = [];
    for (const seg of segments) {
      const raw = typeof seg.message === "string" ? seg.message.trim() : "";
      if (seg.pending || seg.idle || seg.success || !raw || raw === "未收到探测结果") continue;
      const translated = translateErrorNotificationText(raw);
      const text = segments.length > 1 ? `${seg.from} -> ${seg.to}: ${translated}` : translated;
      if (!seen.has(text)) { seen.add(text); reasons.push(text); }
    }
    if (reasons.length === 0 && !isSuccess) {
      const fallback = extractLinkTestFailureReason(parsed);
      if (fallback) reasons.push(fallback);
    }
    return reasons;
  }, [effectiveTesting, hasResult, isSuccess, language, parsed, segments]);

  return (
    <div className={cn("min-w-0 space-y-3", className)}>
      {mobileStacked && (isChainView ? renderChainView(true) : isBranchView || isIndependentEdgeView ? (
        <div className="space-y-3 py-2 sm:hidden">
          <div className="text-center text-xs font-medium text-muted-foreground">{branchHeading}</div>
          {branchItems.map((s, i) => renderBranchLine(s, i, true))}
        </div>
      ) : <div className="py-2 sm:hidden">{renderMobileLinearSegments(segments, "mobile", true)}</div>)}

      {isChainView ? renderChainView(false) : isBranchView || isIndependentEdgeView ? (
        <div className={cn("min-w-0 max-w-full overflow-x-auto overscroll-x-contain pb-1", mobileStacked && "hidden sm:block")}>
          <div className="mx-auto w-full max-w-[36rem] py-3">
            <div className="mb-1 text-center text-xs font-medium text-muted-foreground">{branchHeading}</div>
            <div className="space-y-0">{branchItems.map((s, i) => renderBranchLine(s, i))}</div>
          </div>
        </div>
      ) : (
        <div className={cn("min-w-0 max-w-full overflow-x-auto overscroll-x-contain pb-1", mobileStacked && "hidden sm:block")}>
          <div className={cn(shouldWrapDesktopRows && "space-y-0")}>
            {desktopRows.map((row, ri) => (
              <div key={`desktop-row-wrap-${ri}`}>
                <div className={cn("flex items-start px-2", shouldWrapDesktopRows ? "mx-auto w-max justify-center py-5" : shouldStretchDesktopPath || !compactPath ? "min-w-full justify-center py-8" : "w-max justify-start py-8")}>
                  {row.map((seg, i) => (
                    <div key={`${seg.from}-${seg.to}-${ri}-${i}`} className="contents">
                      {i === 0 ? renderNode(seg.from, seg.fromMeta) : null}
                      {renderDesktopConnector(seg, `desktop-row-${ri}-line-${i}`, desktopConnectorWidth, true, false, false)}
                      {renderNode(seg.to, seg.toMeta)}
                    </div>
                  ))}
                </div>
                {shouldWrapDesktopRows && desktopRows[ri + 1] && (
                  <div className="mx-auto -my-2 flex w-full max-w-[32rem] flex-col items-center px-6" aria-hidden="true">
                    <div className="h-4 w-px bg-border" />
                    <div className="flex w-full items-center"><div className="h-px flex-1 bg-border" /><span className="h-2.5 w-2.5 rounded-full border border-border bg-background shadow-sm" /><div className="h-px flex-1 bg-border" /></div>
                    <div className="h-4 w-px bg-border" />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {!hasSegments && !hasResult && <div className="rounded-md border border-dashed border-border/70 px-3 py-4 text-center text-sm text-muted-foreground">{translateText("尚未运行探测")}</div>}

      {failureReasons.length > 0 && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs leading-5 text-destructive">
          {failureReasons.map((reason, idx) => <p key={idx} className="break-words">{reason}</p>)}
        </div>
      )}

      <div className="flex items-center justify-between border-t border-border/70 pt-3 text-sm">
        <span className="text-muted-foreground">{partialPaths && totalLatency !== null ? translateText("可用路径最大延迟") : isBranchView || isMultiPathChainView ? translateText("最大延迟") : translateText("合计")}</span>
        <span className={cn("font-semibold tabular-nums", totalLatency !== null ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground")}>
          {effectiveTesting ? translateText("探测中") : !hasResult ? translateText("等待探测") : parsed.tunnelProbeTimedOut && totalLatency === null ? translateText("超时") : formatLatencyMs(totalLatency)}
        </span>
      </div>
    </div>
  );
}

const renderLatencyValue = (latencyMs: number | null | undefined) => <LatencyRating latencyMs={latencyMs} emptyText="--" icon="none" className="text-sm" />;

export function LinkTestLatencySummary({ parsed, fallbackLatencyMs, isSuccess, isTesting }: {
  parsed: ParsedLinkTestMessage; fallbackLatencyMs?: number | null; isSuccess: boolean; isTesting: boolean;
}) {
  if (isTesting || hasPendingLinkTestDetails(parsed)) return <span className="text-sm font-semibold tabular-nums">{translateText("正在测试中")}</span>;
  const visible = (parsed.details || []).filter((d) => d.pending || d.success || d.message || hasLatencyValue(d));
  const okDetails = visible.filter((d) => d.success && hasLatencyValue(d));
  if (visible.length > 0) {
    const totalLatency = getLinkTestTotalLatency({ parsed, fallbackLatencyMs, isSuccess });
    const totalLabel = parsed.kind === "tunnel-load-balance-summary" ? translateText("最大延迟") : translateText("总延迟");
    if (visible.length === 1 && okDetails.length === 1) return <span className="text-sm font-semibold">{renderLatencyValue(visible[0].latencyMs)}</span>;
    return (
      <div className="flex min-w-0 flex-1 flex-col items-end gap-1 text-right text-sm font-semibold">
        <div className="flex max-w-full flex-col items-end gap-1">
          {visible.map((d, i) => (
            <div key={`${d.hopLabel || d.routeLabel || i}`} className={cn("flex max-w-full flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 break-words", !d.success && "text-destructive")}>
              <span className="min-w-0 break-words">{formatLinkTestRoute(d)}</span>
              {d.pending ? <span className="font-normal text-primary">{translateText("探测中")}</span>
                : d.success && hasLatencyValue(d) ? renderLatencyValue(d.latencyMs)
                : <><span>{translateText("失败")}</span>{d.message && <span className="font-normal">: {translateErrorNotificationText(d.message)}</span>}</>}
            </div>
          ))}
        </div>
        {totalLatency !== null && <span className="inline-flex max-w-full flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5"><span>{totalLabel}</span>{renderLatencyValue(totalLatency)}</span>}
      </div>
    );
  }
  if (isSuccess && fallbackLatencyMs != null) return <span className="text-sm font-semibold">{renderLatencyValue(fallbackLatencyMs)}</span>;
  if (!isSuccess && parsed.message) return <span className="min-w-0 flex-1 break-words text-right text-sm font-medium text-destructive">{translateErrorNotificationText(parsed.message)}</span>;
  if (fallbackLatencyMs != null) return <span className="text-sm font-semibold">{renderLatencyValue(fallbackLatencyMs)}</span>;
  return <span className="text-sm font-semibold tabular-nums">--</span>;
}
