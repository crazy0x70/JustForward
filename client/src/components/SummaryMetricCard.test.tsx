import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { ArrowLineDownIcon } from "@phosphor-icons/react";
import { SummaryMetricCard } from "./SummaryMetricCard";

test("overview metrics prioritize static figures, quiet icons and opt-in hover", () => {
  for (const direction of [undefined, "inbound", "outbound"] as const) {
    const html = renderToStaticMarkup(<SummaryMetricCard title="Traffic" value="36.26 GiB" hint="Selected range" icon={ArrowLineDownIcon} direction={direction} />);
    assert.match(html, /pearl-metric-icon/);
    assert.match(html, /h-4 w-4/);
    if (direction) assert.match(html, new RegExp(`data-direction="${direction}"`));
    assert.match(html, /pearl-hover-card/);
    assert.match(html, /36\.26 GiB/);
    assert.match(html, /Selected range/);
    assert.match(html, /pearl-metric-value/);
    assert.doesNotMatch(html, /gradient|text-white|stagger-card|justforward-stat-value|role="button"|backdrop-blur|hoverable=/);
  }
  const compact = renderToStaticMarkup(<SummaryMetricCard title="Balance" value="¥12" icon={ArrowLineDownIcon} compact />);
  assert.match(compact, /data-compact="true"/);
});

test("operations overview shares overview cards, with color reserved for traffic direction", () => {
  const overview = readFileSync("client/src/pages/Operations.tsx", "utf8");
  assert.match(overview, /<SummaryMetricCard/);
  assert.doesNotMatch(overview, /tone:\s*"(?:sky|emerald|violet|amber)"/);
  assert.match(overview, /direction: "inbound"/);
  assert.match(overview, /direction: "outbound"/);
  assert.doesNotMatch(overview, /size-8 text-primary\/60/);
});

test("overview hover treatments are covered without moving sortable tunnel cards", () => {
  const checks = [
    ["client/src/pages/Home.tsx", /<Card enterIndex=\{index\} interactive hoverable/],
    ["client/src/components/LatencyStabilityStats.tsx", /pearl-hover-card latency-stat-card/],
  ] as const;
  for (const [file, pattern] of checks) {
    const source = readFileSync(file, "utf8");
    assert.match(source, pattern);
  }
  for (const file of ["Hosts", "Users", "Rules"]) {
    assert.match(readFileSync(`client/src/pages/${file}.tsx`, "utf8"), /<Card hoverable(?: disableEnterAnimation)? className=/);
  }
  const tunnels = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  assert.doesNotMatch(tunnels, /<Card[^>]*hoverable/);
});
