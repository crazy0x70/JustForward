export type PortPolicySource = {
  portRangeStart?: number | null;
  portRangeEnd?: number | null;
  portAllowlist?: string | null;
  portRanges?: Array<{ start: number; end: number }> | null;
};

export type PortPolicy = {
  rangeStart: number | null;
  rangeEnd: number | null;
  allowlist: number[];
  ranges?: Array<{ start: number; end: number }>;
  denyAll?: boolean;
};

type PortInterval = { start: number; end: number };
const normalizedPolicies = new WeakSet<PortPolicy>();
const normalizedPolicy = (policy: PortPolicy) => { normalizedPolicies.add(policy); return policy; };

function normalizeIntervals(intervals: PortInterval[]) {
  const sorted = intervals
    .flatMap((range) => {
      if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) return [];
      const start = Math.max(1, Math.ceil(range.start));
      const end = Math.min(65535, Math.floor(range.end));
      return start <= end ? [{ start, end }] : [];
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const normalized: PortInterval[] = [];
  for (const range of sorted) {
    const previous = normalized[normalized.length - 1];
    if (previous && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
    else normalized.push({ ...range });
  }
  return normalized;
}

function policyIntervals(policy: PortPolicy) {
  if (policy.denyAll) return [];
  const intervals: PortInterval[] = [
    ...(policy.rangeStart !== null && policy.rangeEnd !== null ? [{ start: policy.rangeStart, end: policy.rangeEnd }] : []),
    ...(policy.ranges || []),
    ...policy.allowlist.map((port) => ({ start: port, end: port })),
  ];
  return normalizeIntervals(intervals);
}

function intersectIntervals(left: PortInterval[], right: PortInterval[]) {
  const intersection: PortInterval[] = [];
  for (let i = 0, j = 0; i < left.length && j < right.length; ) {
    const start = Math.max(left[i].start, right[j].start);
    const end = Math.min(left[i].end, right[j].end);
    if (start <= end) intersection.push({ start, end });
    if (left[i].end < right[j].end) i += 1;
    else j += 1;
  }
  return intersection;
}

function binarySearch<T>(items: T[], cmp: (item: T) => number) {
  for (let low = 0, high = items.length - 1; low <= high; ) {
    const mid = (low + high) >>> 1;
    const diff = cmp(items[mid]);
    if (diff === 0) return true;
    if (diff < 0) low = mid + 1;
    else high = mid - 1;
  }
  return false;
}

export function parsePortAllowlist(value: unknown) {
  const text = String(value || "").trim();
  if (!text) return [];
  return Array.from(new Set(
    text.split(",").map((item) => Number(String(item).trim())).filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535),
  )).sort((a, b) => a - b);
}

export const normalizePortAllowlist = (value: unknown) => parsePortAllowlist(value).join(",");

export function normalizePortRange(
  start: number | null | undefined,
  end: number | null | undefined,
): { portRangeStart: number | null; portRangeEnd: number | null } {
  if ((start != null) !== (end != null)) throw new Error("请同时填写端口范围的起始和结束值，或同时留空");
  if (start == null || end == null) return { portRangeStart: null, portRangeEnd: null };
  const s = Number(start), e = Number(end);
  if (!Number.isInteger(s) || !Number.isInteger(e) || s < 1 || s > 65535 || e < 1 || e > 65535) {
    throw new Error("端口范围必须在 1-65535 之间");
  }
  if (s > e) throw new Error("端口范围起始值不能大于结束值");
  return { portRangeStart: s, portRangeEnd: e };
}

function optionalPort(value: unknown) {
  if (value == null || value === "") return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function portPolicyFrom(source: PortPolicySource | null | undefined): PortPolicy {
  const rangeStart = optionalPort(source?.portRangeStart);
  const rangeEnd = optionalPort(source?.portRangeEnd);
  const hasValidRange = rangeStart !== null && rangeEnd !== null && rangeStart <= rangeEnd;
  const ranges = normalizeIntervals(
    (source?.portRanges || []).flatMap((r) => {
      const start = optionalPort(r?.start), end = optionalPort(r?.end);
      return start !== null && end !== null && start <= end ? [{ start, end }] : [];
    }),
  );
  return normalizedPolicy({
    rangeStart: hasValidRange ? rangeStart : null,
    rangeEnd: hasValidRange ? rangeEnd : null,
    allowlist: parsePortAllowlist(source?.portAllowlist),
    ...(ranges.length > 0 ? { ranges } : {}),
  });
}

export function combineHostPortPolicyWithRange(hostSource: PortPolicySource | null | undefined, preferredStart?: unknown, preferredEnd?: unknown) {
  const hostPolicy = portPolicyFrom(hostSource);
  const start = optionalPort(preferredStart), end = optionalPort(preferredEnd);
  if (start === null || end === null || start > end || (hostPolicy.rangeStart === start && hostPolicy.rangeEnd === end)) {
    return hostPolicy;
  }
  return combinePortPolicies(hostPolicy, portPolicyFrom({ portRangeStart: start, portRangeEnd: end }));
}

export const portPolicyHasRestriction = (policy: PortPolicy) =>
  !!policy.denyAll || (policy.rangeStart !== null && policy.rangeEnd !== null) || (policy.ranges?.length || 0) > 0 || policy.allowlist.length > 0;

export function isPortAllowedByPolicy(port: number, policy: PortPolicy) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || policy.denyAll) return false;
  if (!portPolicyHasRestriction(policy)) return true;
  if (policy.rangeStart !== null && policy.rangeEnd !== null && port >= policy.rangeStart && port <= policy.rangeEnd) return true;
  if (normalizedPolicies.has(policy)) {
    return binarySearch(policy.ranges || [], (r) => (port < r.start ? 1 : port > r.end ? -1 : 0))
      || binarySearch(policy.allowlist, (v) => v - port);
  }
  return (policy.ranges || []).some((r) => port >= r.start && port <= r.end) || policy.allowlist.includes(port);
}

export function describePortPolicy(policy: PortPolicy) {
  if (policy.denyAll) return "无可用端口";
  const parts = [
    policy.rangeStart !== null && policy.rangeEnd !== null ? `${policy.rangeStart}-${policy.rangeEnd}` : "",
    policy.ranges?.length ? policy.ranges.map((r) => `${r.start}-${r.end}`).join(",") : "",
    policy.allowlist.length > 0 ? policy.allowlist.join(",") : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" + ") : "不限制";
}

export const portPolicyErrorMessage = (policy: PortPolicy, label = "端口") => `${label}必须在允许范围内：${describePortPolicy(policy)}`;

export function combinePortPolicies(...policies: PortPolicy[]) {
  const restricted = policies.filter(portPolicyHasRestriction);
  if (restricted.length === 0) return portPolicyFrom(null);
  let allowed = policyIntervals(restricted[0]);
  for (let i = 1; i < restricted.length && allowed.length > 0; i += 1) {
    allowed = intersectIntervals(allowed, policyIntervals(restricted[i]));
  }
  if (allowed.length === 0) return normalizedPolicy({ rangeStart: null, rangeEnd: null, allowlist: [], denyAll: true });
  let bestIndex = 0;
  for (let i = 1; i < allowed.length; i += 1) {
    if (allowed[i].end - allowed[i].start > allowed[bestIndex].end - allowed[bestIndex].start) bestIndex = i;
  }
  const best = allowed[bestIndex];
  const hasPrimaryRange = best.end > best.start;
  const remaining = allowed.filter((_, i) => !hasPrimaryRange || i !== bestIndex);
  const extraRanges = remaining.filter((r) => r.start !== r.end);
  return normalizedPolicy({
    rangeStart: hasPrimaryRange ? best.start : null,
    rangeEnd: hasPrimaryRange ? best.end : null,
    allowlist: remaining.filter((r) => r.start === r.end).map((r) => r.start),
    ...(extraRanges.length > 0 ? { ranges: extraRanges } : {}),
  });
}

export function pickAvailablePort(
  policy: PortPolicy,
  usedPorts: Set<number>,
  defaults: { start: number; end: number },
  options?: { sequential?: boolean },
) {
  const sequential = options?.sequential !== false;
  const candidates: number[] = [];
  const seen = new Set<number>();
  const addCandidate = (port: number) => {
    if (usedPorts.has(port) || seen.has(port)) return;
    seen.add(port);
    candidates.push(port);
  };
  if (portPolicyHasRestriction(policy)) {
    const intervals = [
      ...(policy.rangeStart !== null && policy.rangeEnd !== null ? [{ start: policy.rangeStart, end: policy.rangeEnd }] : []),
      ...(policy.ranges || []),
    ];
    for (const r of intervals) for (let port = r.start; port <= r.end; port++) addCandidate(port);
    for (const port of policy.allowlist) addCandidate(port);
  } else {
    const start = Math.max(1, Math.min(65535, defaults.start));
    const end = Math.max(start, Math.min(65535, defaults.end));
    const range = end - start + 1;
    if (sequential) {
      for (let port = start; port <= end; port++) if (!usedPorts.has(port)) return port;
      return null;
    }
    if (range <= 10_000) {
      for (let port = start; port <= end; port++) addCandidate(port);
    } else {
      const offset = Math.floor(Math.random() * range);
      for (let i = 0; i < range; i += 1) {
        const port = start + ((offset + i) % range);
        if (!usedPorts.has(port)) return port;
      }
      return null;
    }
  }
  if (candidates.length === 0) return null;
  if (sequential) { candidates.sort((a, b) => a - b); return candidates[0]; }
  return candidates[Math.floor(Math.random() * candidates.length)];
}
