import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  getLatencyStabilityStats,
  interpolateScore,
  shouldWaitForFreshLatencySeries,
} from "./latencyChart";

test("latency stability stats count partial packet loss", () => {
  const stats = getLatencyStabilityStats([
    { latency: 24, isTimeout: false, probeCount: 5, probeSuccesses: 4 },
  ]);

  assert.equal(stats.total, 5);
  assert.equal(stats.timeout, 1);
  assert.equal(stats.valid, 4);
  assert.equal(stats.lossRate, 20);
  assert.equal(stats.avg, 24);
});

test("latency stability stats preserve legacy binary rows", () => {
  const stats = getLatencyStabilityStats([
    { latency: 12, isTimeout: false },
    { latency: 0, isTimeout: true },
  ]);

  assert.equal(stats.total, 2);
  assert.equal(stats.timeout, 1);
  assert.equal(stats.valid, 1);
  assert.equal(stats.lossRate, 50);
});

test("cumulative counters correct biased history without replaying cached failures", () => {
  const chart = [
    { latency: 8, probeCount: 3, probeSuccesses: 3 },
    ...Array.from({ length: 30 }, () => ({ latency: 8, probeCount: 3, probeSuccesses: 2 })),
    { latency: 8, probeCount: 3, probeSuccesses: 3 },
  ];
  assert.equal(getLatencyStabilityStats(chart).score, 10, "old biased samples reproduce the reported issue");
  const stats = getLatencyStabilityStats(chart, { total: 3000, successes: 2997, available: true, observedSince: null, latestAt: null });
  assert.equal(stats.total, 3000);
  assert.equal(stats.timeout, 3);
  assert.equal(stats.lossRate, 0.1);
  assert.equal(stats.avg, 8, "latency averages use latency sample weights, not lifetime counters");
  assert.equal(stats.maxLossRun, 0, "cached health samples are not a real run of failed probes");
  assert.ok(stats.score! >= 90);
});

test("old or unavailable telemetry preserves latency but does not invent an accurate loss rate", () => {
  const samples = [{ latency: 8, probeCount: 3, probeSuccesses: 2 }];
  for (const counters of [null, { total: 0, successes: 0, available: false, observedSince: null, latestAt: null }]) {
    const stats = getLatencyStabilityStats(samples, counters);
    assert.equal(stats.total, 0);
    assert.equal(stats.avg, 8);
    assert.equal(stats.score, null);
  }
});

test("real partial failures remain visible and all failed probes still receive a low score", () => {
  const actual = { total: 300, successes: 200, available: true, observedSince: null, latestAt: null };
  assert.equal(getLatencyStabilityStats([{ latency: 8 }], actual).score, 10);
  assert.equal(getLatencyStabilityStats([], { ...actual, successes: 0 }).score, 0);
  assert.equal(getLatencyStabilityStats([], actual).score, null, "missing latency is not total unreachability");
});

test("compacted multi-batch rows keep counts larger than a single wire batch", () => {
  const stats = getLatencyStabilityStats([{ latency: 8, probeCount: 1500, probeSuccesses: 1499 }]);
  assert.equal(stats.total, 1500);
  assert.equal(stats.timeout, 1);
});

test("interpolateScore interpolates sub-unit spans continuously without cliff discontinuities", () => {
  const jitterRatioPoints: Array<[number, number]> = [
    [0.03, 100],
    [0.08, 96],
    [0.16, 84],
    [0.3, 64],
    [0.6, 38],
    [1, 15],
  ];
  assert.ok(Math.abs(interpolateScore(0.59, jitterRatioPoints) - (64 + (38 - 64) * ((0.59 - 0.3) / 0.3))) < 1e-9);
  assert.ok(Math.abs(interpolateScore(0.99, jitterRatioPoints) - (38 + (15 - 38) * ((0.99 - 0.6) / 0.4))) < 1e-9);
  assert.ok(interpolateScore(0.99, jitterRatioPoints) < 16 && interpolateScore(0.99, jitterRatioPoints) > 15);
  assert.equal(interpolateScore(1.0, jitterRatioPoints), 15);

  const spikeRatioPoints: Array<[number, number]> = [
    [1.1, 100],
    [1.35, 92],
    [1.8, 76],
    [2.5, 55],
  ];
  assert.ok(Math.abs(interpolateScore(1.225, spikeRatioPoints) - 96) < 1e-9);

  const lossPoints: Array<[number, number]> = [
    [0, 100],
    [0.1, 98],
    [1, 90],
  ];
  assert.ok(Math.abs(interpolateScore(0.05, lossPoints) - 99) < 1e-9);
  assert.ok(Math.abs(interpolateScore(0.55, lossPoints) - 94) < 1e-9);

  // Degenerate zero-width interval should not divide by zero.
  assert.equal(interpolateScore(0.5, [[0.5, 80], [0.5, 50]]), 80);
  assert.equal(interpolateScore(0.5, [[0, 100], [0.5, 80], [0.5, 50]]), 80);

  // End-to-end stability score drops smoothly across the jitter/p50 = 0.6 breakpoint (no sudden cliff).
  const makeJitterSamples = (p50: number, delta: number) => [
    ...Array.from({ length: 10 }, () => ({ latency: p50 - delta, isTimeout: false })),
    ...Array.from({ length: 10 }, () => ({ latency: p50, isTimeout: false })),
    ...Array.from({ length: 10 }, () => ({ latency: p50 + delta, isTimeout: false })),
  ];
  const belowBreakpoint = getLatencyStabilityStats(makeJitterSamples(100, 59));
  const aboveBreakpoint = getLatencyStabilityStats(makeJitterSamples(100, 61));
  assert.equal(belowBreakpoint.p50, 100);
  assert.equal(belowBreakpoint.jitter, 59);
  assert.equal(aboveBreakpoint.p50, 100);
  assert.equal(aboveBreakpoint.jitter, 61);
  assert.ok(
    Math.abs(belowBreakpoint.score! - aboveBreakpoint.score!) <= 1,
    `expected smooth transition near jitter/p50=0.6, got ${belowBreakpoint.score} vs ${aboveBreakpoint.score}`,
  );
});

test("shouldWaitForFreshLatencySeries only blocks initial stale cache before first mount fetch, not 30s background polls", () => {
  const staleSeries = [{ recordedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() }];
  const freshSeries = [{ recordedAt: new Date(Date.now() - 30 * 1000).toISOString() }];

  assert.equal(
    shouldWaitForFreshLatencySeries({ open: true, isFetching: true, isFetchedAfterMount: false, series: staleSeries }),
    true,
  );
  assert.equal(
    shouldWaitForFreshLatencySeries({ open: true, isFetching: true, isFetchedAfterMount: true, series: staleSeries }),
    false,
  );
  assert.equal(
    shouldWaitForFreshLatencySeries({ open: true, isFetching: true, isFetchedAfterMount: false, series: freshSeries }),
    false,
  );
  assert.equal(
    shouldWaitForFreshLatencySeries({ open: false, isFetching: true, isFetchedAfterMount: false, series: staleSeries }),
    false,
  );

  const dialogSrc = readFileSync("client/src/components/rules/TcpingDetailDialog.tsx", "utf8");
  assert.match(dialogSrc, /isFetchedAfterMount\s*}\s*=\s*trpc\.rules\.tcpingSeries\.useQuery/);
  assert.match(dialogSrc, /shouldWaitForFreshLatencySeries\(/);
});

