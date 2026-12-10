import { t as translateText } from "@/i18n";
import type { ProbeStatistics } from "@shared/probeStatistics";

export const MAX_LATENCY_CHART_MS = 500;
export type LatencyStabilitySample = { latency: number; minLatencyMs?: number | null; maxLatencyMs?: number | null; isTimeout?: boolean | null; probeCount?: number | null; probeSuccesses?: number | null };
export type LatencyStabilityRating = { label: string; className: string };
export type LatencyStabilityStats = {
  total: number; timeout: number; valid: number; lossRate: number;
  max: number | null; min: number | null; avg: number | null; p50: number | null; p95: number | null;
  jitter: number | null; spikeRate: number; maxLossRun: number; score: number | null; rating: LatencyStabilityRating;
};
export type NormalizedLatencyProbeCounts = { probeCount: number; probeSuccesses: number; isTimeout: boolean };
export type PeakCutSample = { [key: string]: unknown };
export type PeakCutSeries = { dataKey: string; outputKey?: string; timeoutKey?: string };

export function normalizeLatencyProbeCounts(sample: Pick<LatencyStabilitySample, "isTimeout" | "probeCount" | "probeSuccesses"> | null | undefined): NormalizedLatencyProbeCounts {
  const rawCount = Number(sample?.probeCount);
  const probeCount = Number.isSafeInteger(rawCount) && rawCount >= 1 && rawCount <= 1_000_000_000 ? rawCount : 1;
  const rawSuccesses = Number(sample?.probeSuccesses);
  let probeSuccesses = sample?.probeSuccesses != null && Number.isInteger(rawSuccesses) ? rawSuccesses : (sample?.isTimeout ? 0 : probeCount);
  probeSuccesses = Math.max(0, Math.min(probeCount, probeSuccesses));
  if (!sample?.isTimeout && probeSuccesses === 0) probeSuccesses = probeCount;
  return { probeCount, probeSuccesses, isTimeout: !!sample?.isTimeout && probeSuccesses <= 0 };
}

export function isLatencySeriesCacheFresh<T extends { recordedAt: string | Date }>(series: T[] | null | undefined, maxLatestAgeMs = 10 * 60 * 1000) {
  if (!series?.length) return false;
  const latest = series.reduce((max, i) => { const t = new Date(i.recordedAt).getTime(); return Number.isFinite(t) ? Math.max(max, t) : max; }, 0);
  const now = Date.now();
  return latest > 0 && latest >= now - maxLatestAgeMs && latest <= now + 60_000;
}

export const shouldWaitForFreshLatencySeries = <T extends { recordedAt: string | Date }>(o: { open: boolean; isFetching: boolean; isFetchedAfterMount: boolean; series: T[] | null | undefined; maxLatestAgeMs?: number }) =>
  o.open && o.isFetching && !o.isFetchedAfterMount && !isLatencySeriesCacheFresh(o.series, o.maxLatestAgeMs);

export const clipLatencyForChart = (latency: number) => (!Number.isFinite(latency) || latency <= 0 ? 0 : latency);

function getNiceLatencyStep(rawStep: number) {
  if (!Number.isFinite(rawStep) || rawStep <= 1) return 1;
  const mag = 10 ** Math.floor(Math.log10(rawStep)), norm = rawStep / mag;
  return ((mag >= 10 ? [1, 2, 2.5, 5, 10] : [1, 2, 5, 10]).find((s) => norm <= s) ?? 10) * mag;
}

export function getLatencyYAxisMax(maxLatency: number, fallback = 120) {
  if (!Number.isFinite(maxLatency) || maxLatency <= 0) return fallback;
  const c = Math.max(0, maxLatency);
  const pad = c < 20 ? 1.35 : c < 50 ? 1.25 : c < 150 ? 1.2 : c < 300 ? 1.15 : 1.1;
  const padded = Math.max(c + 1, c * pad), step = getNiceLatencyStep(padded / 5);
  return Math.max(1, Math.ceil(Math.ceil(padded / step) * step));
}

export function getLatencyYAxisTicks(yMax: number) {
  if (!Number.isFinite(yMax) || yMax <= 0) return [0];
  const max = Math.ceil(yMax), step = getNiceLatencyStep(max / 6), ticks: number[] = [];
  for (let v = 0; v <= max; v += step) ticks.push(v);
  if (ticks[ticks.length - 1] !== max) ticks.push(max);
  return ticks;
}

const getMedian = (values: number[]) => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function processPeakCutValues(values: number[], alpha: number) {
  if (!values.length) return null;
  const median = getMedian(values);
  if (!Number.isFinite(median) || median <= 0) return null;
  const mad = getMedian(values.map((v) => Math.abs(v - median))) * 1.4826;
  const valid = values.filter((v) => (mad <= 0 ? v <= median * 3 : Math.abs(v - median) <= 3 * mad) && v <= median * 3);
  const filtered = valid.length ? valid : [median];
  return filtered.slice(1).reduce((ewma, v) => alpha * v + (1 - alpha) * ewma, filtered[0]);
}

export function applyLatencyPeakCut<T extends PeakCutSample>(data: T[], series: PeakCutSeries[], options: { windowSize?: number; alpha?: number } = {}): T[] {
  if (!data.length || !series.length) return data;
  const windowSize = Math.max(3, options.windowSize || 11), alpha = Number.isFinite(options.alpha) ? Number(options.alpha) : 0.3;
  const ewmaHistory: Record<string, number> = {};
  return data.map((point, index) => {
    if (index < windowSize - 1) return point;
    const win = data.slice(index - windowSize + 1, index + 1);
    let changed = false;
    const next: PeakCutSample = { ...point };
    for (const item of series) {
      const outKey = item.outputKey || item.dataKey;
      if (item.timeoutKey && point[item.timeoutKey]) continue;
      const values = win.filter((r) => !item.timeoutKey || !r[item.timeoutKey]).map((r) => Number(r[item.dataKey])).filter((v) => Number.isFinite(v) && v > 0);
      const processed = processPeakCutValues(values, alpha);
      if (processed === null) continue;
      ewmaHistory[outKey] = ewmaHistory[outKey] === undefined ? processed : alpha * processed + (1 - alpha) * ewmaHistory[outKey];
      next[outKey] = Math.max(1, Math.round(ewmaHistory[outKey]));
      changed = true;
    }
    return changed ? (next as T) : point;
  });
}

function weightedPercentile(sortedValues: Array<{ value: number; weight: number }>, pct: number) {
  const totalWeight = sortedValues.reduce((sum, i) => sum + Math.max(0, i.weight), 0);
  if (!sortedValues.length || totalWeight <= 0) return 0;
  const target = (Math.max(0, Math.min(100, pct)) / 100) * (totalWeight - 1);
  let cum = 0;
  for (const item of sortedValues) {
    const w = Math.max(0, item.weight);
    if (w <= 0) continue;
    if (target < cum + w) return item.value;
    cum += w;
  }
  return sortedValues[sortedValues.length - 1].value;
}

export function interpolateScore(value: number, points: Array<[number, number]>) {
  if (!Number.isFinite(value)) return 0;
  if (value <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i += 1) {
    const [limit, score] = points[i], [prevLimit, prevScore] = points[i - 1];
    if (value <= limit) return prevScore + (score - prevScore) * (limit - prevLimit > 0 ? (value - prevLimit) / (limit - prevLimit) : 1);
  }
  return points[points.length - 1][1];
}

function getMaxLossRun(samples: LatencyStabilitySample[]) {
  let cur = 0, max = 0;
  for (const s of samples) {
    const { probeCount, probeSuccesses, isTimeout } = normalizeLatencyProbeCounts(s);
    if (isTimeout || probeSuccesses < probeCount) { cur += 1; max = Math.max(max, cur); } else cur = 0;
  }
  return max;
}

function applyStabilityCaps(score: number, lossRate: number, p50: number | null, maxLossRun: number) {
  let c = Math.max(0, Math.min(100, score));
  for (const [min, cap] of [[20, 10], [10, 25], [5, 45], [1, 70]] as const) { if (lossRate >= min) { c = Math.min(c, cap); break; } }
  if (maxLossRun >= 12) c = Math.min(c, 35); else if (maxLossRun >= 6) c = Math.min(c, 55);
  if (p50 !== null) { for (const [min, cap] of [[1200, 55], [800, 65], [500, 75], [300, 85], [200, 92]] as const) { if (p50 >= min) { c = Math.min(c, cap); break; } } }
  return Math.round(c);
}

export function getLatencyStabilityRating(score: number | null): LatencyStabilityRating {
  if (score === null) return { label: translateText("暂无"), className: "text-muted-foreground" };
  if (score >= 90) return { label: translateText("优秀"), className: "text-emerald-600 dark:text-emerald-400" };
  if (score >= 80) return { label: translateText("良好"), className: "text-lime-600 dark:text-lime-400" };
  if (score >= 65) return { label: translateText("一般"), className: "text-yellow-600 dark:text-yellow-400" };
  if (score >= 45) return { label: translateText("较差"), className: "text-orange-600 dark:text-orange-400" };
  if (score >= 25) return { label: translateText("不稳定"), className: "text-rose-600 dark:text-rose-400" };
  return { label: translateText("探测严重异常"), className: "text-destructive" };
}

export function getLatencyStabilityStats(samples: LatencyStabilitySample[], actual?: ProbeStatistics | null): LatencyStabilityStats {
  const weighted = samples.map((sample) => ({ sample, ...normalizeLatencyProbeCounts(sample) }));
  const cumulative = actual !== undefined;
  const hasCounters = !!actual?.available && Number.isSafeInteger(actual.total) && actual.total > 0 && Number.isSafeInteger(actual.successes) && actual.successes >= 0 && actual.successes <= actual.total;
  const total = cumulative ? (hasCounters ? actual!.total : 0) : weighted.reduce((s, i) => s + i.probeCount, 0);
  const timeout = cumulative ? (hasCounters ? actual!.total - actual!.successes : 0) : weighted.reduce((s, i) => s + i.probeCount - i.probeSuccesses, 0);
  const lossRate = total > 0 ? (timeout / total) * 100 : 0;
  const positiveWeighted = weighted.filter(({ sample, probeSuccesses }) => probeSuccesses > 0 && Number.isFinite(sample.latency) && sample.latency > 0);
  const weightedValues = positiveWeighted.map(({ sample, probeSuccesses }) => ({ value: sample.latency, weight: probeSuccesses })).sort((a, b) => a.value - b.value);
  const latencyValid = weightedValues.reduce((s, i) => s + i.weight, 0);
  const valid = cumulative ? (hasCounters ? actual!.successes : 0) : latencyValid;
  const maxLossRun = cumulative ? 0 : getMaxLossRun(samples);

  if (latencyValid === 0) {
    const score = total === 0 || (cumulative && (!hasCounters || valid > 0)) ? null : applyStabilityCaps(0, lossRate, null, maxLossRun);
    return { total, timeout, valid, lossRate, max: null, min: null, avg: null, p50: null, p95: null, jitter: null, spikeRate: 0, maxLossRun, score, rating: getLatencyStabilityRating(score) };
  }

  const sum = weightedValues.reduce((acc, i) => acc + i.value * i.weight, 0);
  const p50 = weightedPercentile(weightedValues, 50), p95 = weightedPercentile(weightedValues, 95);
  const jitter = weightedPercentile(weightedValues.map((i) => ({ value: Math.abs(i.value - p50), weight: i.weight })).sort((a, b) => a.value - b.value), 50);
  const spikeThreshold = p50 + Math.max(50, jitter * 4);
  const spikeRate = weightedValues.filter((i) => i.value > spikeThreshold).reduce((s, i) => s + i.weight, 0) / Math.max(latencyValid, 1);

  const lossScore = interpolateScore(lossRate, [[0, 100], [0.1, 98], [1, 90], [3, 75], [5, 55], [10, 30], [20, 10], [35, 0]]);
  const latencyScore = interpolateScore(p50, [[20, 100], [60, 97], [120, 92], [200, 84], [300, 74], [500, 58], [800, 40], [1200, 22]]);
  const jitterScore = Math.min(
    interpolateScore(jitter, [[3, 100], [10, 96], [25, 86], [60, 66], [120, 42], [250, 15]]),
    interpolateScore(jitter / Math.max(p50, 1), [[0.03, 100], [0.08, 96], [0.16, 84], [0.3, 64], [0.6, 38], [1, 15]]),
  );
  const spikeScore = Math.min(
    interpolateScore(p95 / Math.max(p50, 1), [[1.1, 100], [1.35, 92], [1.8, 76], [2.5, 55], [4, 28], [6, 10]]),
    interpolateScore(spikeRate * 100, [[0, 100], [1, 96], [3, 88], [8, 70], [15, 45], [30, 18]]),
  );
  const continuityScore = interpolateScore(maxLossRun, [[0, 100], [1, 88], [2, 76], [4, 55], [8, 30], [16, 10]]);
  const rawScore = lossScore * 0.4 + jitterScore * 0.2 + spikeScore * 0.18 + latencyScore * 0.17 + continuityScore * 0.05;
  const score = cumulative && !hasCounters ? null : applyStabilityCaps(Math.round(rawScore), lossRate, p50, maxLossRun);

  return {
    total, timeout, valid, lossRate,
    max: Math.max(...positiveWeighted.map(({ sample }) => sample.maxLatencyMs ?? sample.latency)),
    min: Math.min(...positiveWeighted.map(({ sample }) => sample.minLatencyMs ?? sample.latency)),
    avg: Math.round(sum / latencyValid), p50: Math.round(p50), p95: Math.round(p95), jitter: Math.round(jitter),
    spikeRate, maxLossRun, score, rating: getLatencyStabilityRating(score),
  };
}
