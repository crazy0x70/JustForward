import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { handoffManualTestResult, hasQuerySnapshotAfter } from "@/lib/manualTestCache";
import * as LinkTestSummaryModule from "./LinkTestLatencySummary";
import { getLinkTestDetailEndpointIds, getLinkTestTotalLatency, LinkTestLatencySummary, LinkTestProbeView, parseLinkTestMessage, shortNodeLabel } from "./LinkTestLatencySummary";
import { ChainedRouteBanner } from "@/components/rules/ChainedRouteBanner";
import { addTunnelHostNodeMeta, type LinkTestNodeMeta } from "@/lib/linkTestNodeMeta";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "@/i18n";

const plannedSegments = [{ from: "入口节点", to: "出口节点" }];

test("both multi-exit branches retain flags on their inbound and target segments", () => {
  const meta: Record<string, LinkTestNodeMeta | undefined> = {};
  const entry = { id: 30, name: "香港 30", geoCountryCode: "HK" };
  const primary = { id: 44, name: "香港 01", geoCountryCode: "CA" };
  const secondary = { id: 11, name: "香港 11", geoCountryCode: "SG" };
  addTunnelHostNodeMeta(meta, { entryHostId: 30, exitHostId: 44, entryHost: entry, exitHost: primary,
    loadBalanceExits: [{ hostId: 11, host: secondary }] }, []);
  meta.Target = { label: "Target", countryCode: "JP" };
  const details = [
    { fromHostId: 30, toHostId: 44, routeLabel: "香港 30 -> 香港 01", success: true, latencyMs: 2 },
    { fromHostId: 30, toHostId: 11, routeLabel: "香港 30 -> 香港 11", success: true, latencyMs: 2 },
    { fromHostId: 44, routeLabel: "香港 01 -> Target", success: true, latencyMs: 26 },
    { fromHostId: 11, routeLabel: "香港 11 -> Target", success: true, latencyMs: 18 },
  ];
  const html = renderToStaticMarkup(<LinkTestProbeView
    parsed={parseLinkTestMessage(JSON.stringify({ kind: "forward-via-tunnel", details }))}
    isSuccess isTesting={false} mobileStacked={false} nodeMeta={meta}
  />);
  // Each exit renders once in its connected 香港 30 -> Exit -> Target chain.
  assert.equal(html.match(/alt="CA"/g)?.length, 1);
  assert.equal(html.match(/alt="SG"/g)?.length, 1);
  assert.equal(html.match(/data-topology-chain="/g)?.length, 2);
  assert.doesNotMatch(html, /分段探测/);
  assert.match(html, /28 ms/);
  assert.match(html, /20 ms/);
});

test("forward-group probe metadata is not rendered as a user-facing error", () => {
  const raw = JSON.stringify({
    kind: "forward-group",
    groupId: 1,
    memberId: 1,
    runtimeRuleId: 4,
    forwardType: "nftables",
    sourcePort: "JP",
    targetLabel: "HK1",
  });
  const parsed = parseLinkTestMessage(raw);
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess={false}
      isTesting={false}
      sourceLabel="HK1"
      targetLabel="AWS JP"
      plannedSegments={[{ from: "HK1", to: "AWS JP" }]}
    />,
  );

  assert.equal(parsed.message, "");
  assert.doesNotMatch(html, /runtimeRuleId|forwardType|targetLabel|\{&quot;kind&quot;|\{\\"kind\\"/);
  assert.match(html, /等待探测/);
});

test("alternative paths render connected chains without wrapping and honor the path-aware server total", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({ kind: "tunnel-hop-summary", totalLatencyMs: 30, details: [
    { routeLabel: "A -> relay1", success: true, latencyMs: 10 },
    { routeLabel: "B -> relay1", success: true, latencyMs: 10 },
    { routeLabel: "A -> relay2", success: true, latencyMs: 20 },
    { routeLabel: "relay1 -> exit", success: true, latencyMs: 10 },
    { routeLabel: "relay2 -> exit", success: true, latencyMs: 10 },
  ] }));
  assert.equal(getLinkTestTotalLatency({ parsed, isSuccess: true }), 30);
  const html = renderToStaticMarkup(<LinkTestProbeView parsed={parsed} isSuccess isTesting={false} />);
  assert.doesNotMatch(html, /分段探测/);
  assert.doesNotMatch(html, /desktop-row-wrap/);
  assert.equal(html.match(/data-topology-chain="/g)?.length, 2);
  assert.match(html, /relay1.*10 ms.*exit/);
  assert.match(html, /relay2.*10 ms.*exit/);
  assert.match(html, /30 ms/);
  const desktopOnly = renderToStaticMarkup(<LinkTestProbeView parsed={parsed} isSuccess isTesting={false} mobileStacked={false} />);
  assert.equal(desktopOnly.match(/>relay1</g)?.length, 1);
  assert.equal(desktopOnly.match(/>relay2</g)?.length, 1);
});

test("completed segments remain visible while another segment is pending", () => {
  const html = renderToStaticMarkup(<LinkTestProbeView
    parsed={parseLinkTestMessage(JSON.stringify({ kind: "tunnel-hop-pending", details: [
      { fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 2, success: true, latencyMs: 37 },
      { fromHostId: 2, toHostId: 3, hopIndex: 1, hopCount: 2, success: false, latencyMs: null, pending: true },
    ] }))} isSuccess={false} isTesting plannedSegments={[
      { from: "A", to: "B", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 2 },
      { from: "B", to: "C", fromHostId: 2, toHostId: 3, hopIndex: 1, hopCount: 2 },
    ]} />);
  assert.match(html, /37 ms/);
  assert.match(html, /探测中/);
});

for (const firstEntry of [1, 2]) test(`multi-entry rule displays entry ${firstEntry} immediately while the other keeps spinning`, () => {
  const details = [1, 2].map(id => ({ fromHostId: id, toHostId: 3, hopIndex: 0, hopCount: 1,
    success: id === firstEntry, latencyMs: id === firstEntry ? 37 : null, pending: id !== firstEntry }));
  const planned = [1, 2].map(id => ({ from: `entry-${id}`, to: "exit", fromHostId: id, toHostId: 3, hopIndex: 0, hopCount: 1 }));
  const render = (isTesting: boolean) => renderToStaticMarkup(<LinkTestProbeView
    parsed={parseLinkTestMessage(JSON.stringify({ kind: "forward-via-tunnel", details }))}
    isSuccess={!isTesting} isTesting={isTesting} plannedSegments={planned} ignorePlannedResultsWhenDetailsPresent
  />);
  const partial = render(true);
  assert.match(partial, /37 ms/);
  assert.match(partial, /animate-spin/);
  assert.doesNotMatch(partial, /未收到结果/);
  details[2 - firstEntry].success = true;
  details[2 - firstEntry].pending = false;
  details[2 - firstEntry].latencyMs = 48;
  const completed = render(false);
  assert.match(completed, /37 ms/);
  assert.match(completed, /48 ms/);
  assert.doesNotMatch(completed, /animate-spin/);
});

test("a new rule test spins instead of reusing the previous planned tunnel latency", () => {
  const html = renderToStaticMarkup(<LinkTestProbeView parsed={parseLinkTestMessage(null)}
    isSuccess={false} isTesting ignorePlannedResultsWhenDetailsPresent plannedSegments={[
      { from: "entry", to: "exit", success: true, latencyMs: 777, pending: false },
      { from: "exit", to: "target" },
    ]} />);
  assert.match(html, /animate-spin/);
  assert.doesNotMatch(html, /777 ms/);
});

test("an unopened link test waits instead of claiming that a probe is running", () => {
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(null)}
      isSuccess={false}
      isTesting={false}
      plannedSegments={plannedSegments}
    />,
  );

  assert.match(html, /等待探测/);
  assert.doesNotMatch(html, /探测中/);
});

test("the last reported latency remains visible before a new manual probe", () => {
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(null)}
      fallbackLatencyMs={42}
      isSuccess
      isTesting={false}
      plannedSegments={plannedSegments}
    />,
  );

  assert.match(html, /42 ms/);
  assert.doesNotMatch(html, /等待探测|探测中/);
});

test("a user-started link test is the only state rendered as probing", () => {
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(null)}
      isSuccess={false}
      isTesting
      plannedSegments={plannedSegments}
    />,
  );

  assert.match(html, /探测中/);
  assert.doesNotMatch(html, /等待探测/);
});

test("a completed manual test replaces the inactive cache before the query key switches", () => {
  type Result = { id: number; latencyMs: number };
  const cache = new Map<boolean, Result>([
    [false, { id: 1, latencyMs: 47 }],
    [true, { id: 2, latencyMs: 63 }],
  ]);
  let includeActive = true;
  const visibleLatencies: number[] = [cache.get(includeActive)!.latencyMs];

  const handedOff = handoffManualTestResult(
    cache.get(true),
    (result) => cache.set(false, result),
    () => {
      includeActive = false;
      visibleLatencies.push(cache.get(includeActive)!.latencyMs);
    },
  );

  assert.equal(handedOff, true);
  assert.deepEqual(visibleLatencies, [63, 63]);
});

test("a missing manual test result cannot end the probing state", () => {
  let finished = false;
  const handedOff = handoffManualTestResult(
    null,
    () => assert.fail("missing results must not populate the completed cache"),
    () => { finished = true; },
  );

  assert.equal(handedOff, false);
  assert.equal(finished, false);
});

test("a post-mutation query snapshot completes even when the server timestamp is unchanged", () => {
  assert.equal(hasQuerySnapshotAfter(100, 100), false);
  assert.equal(hasQuerySnapshotAfter(100, 101), true);
  assert.equal(hasQuerySnapshotAfter(null, 101), false);
});

test("planned segments keep their latency after a host is renamed", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "tunnel-link-test",
    details: [{
      success: true,
      latencyMs: 17,
      routeLabel: "Old entry -> Old IX",
      fromHostId: 101,
      toHostId: 102,
      hopIndex: 0,
      hopCount: 1,
    }],
    totalLatencyMs: 17,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[{
        from: "Renamed entry",
        to: "Renamed IX",
        fromHostId: 101,
        toHostId: 102,
        hopIndex: 0,
        hopCount: 1,
      }]}
    />,
  );

  assert.match(html, /Renamed entry/);
  assert.match(html, /Renamed IX/);
  assert.equal(html.match(/17 ms/g)?.length, 2);
  assert.doesNotMatch(html, /Old entry|Old IX/);
});

test("an unmatched final target is not invented from an earlier hop result", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "forward-group-link-test",
    details: [{
      success: true,
      latencyMs: 23,
      routeLabel: "Entry -> Private IX",
      fromHostId: 201,
      toHostId: 202,
      hopIndex: 0,
      hopCount: 1,
    }],
    totalLatencyMs: 23,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[
        {
          from: "Entry",
          to: "Private IX",
          fromHostId: 201,
          toHostId: 202,
          hopIndex: 0,
          hopCount: 1,
        },
        {
          from: "Private IX",
          to: "Public target",
          fromHostId: 202,
          hopIndex: 1,
          hopCount: 2,
        },
      ]}
    />,
  );

  assert.equal(html.match(/23 ms/g)?.length, 2);
  assert.match(html, /Public target/);
  assert.match(html, /等待探测/);
  assert.doesNotMatch(html, />--</);
});

test("a single result from an old topology is not assigned to the new segment", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "tunnel-link-test",
    details: [{
      success: true,
      latencyMs: 19,
      routeLabel: "Old entry -> Old exit",
      fromHostId: 301,
      toHostId: 302,
      hopIndex: 0,
      hopCount: 1,
    }],
    totalLatencyMs: 19,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[{
        from: "New entry",
        to: "New exit",
        fromHostId: 401,
        toHostId: 402,
        hopIndex: 0,
        hopCount: 1,
      }]}
    />,
  );

  assert.match(html, /Old entry/);
  assert.match(html, /Old exit/);
  assert.doesNotMatch(html, /New entry|New exit/);
  assert.equal(html.match(/19 ms/g)?.length, 2);
});

test("a null hop index stays unknown instead of becoming the first hop", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [{
      success: true,
      latencyMs: 11,
      hopLabel: "出口 -> 目标",
      hopIndex: null,
      hopCount: null,
    }],
  }));

  assert.equal(parsed.details[0]?.hopIndex, null);
  assert.equal(parsed.details[0]?.hopCount, null);
});

test("an explicit endpoint id is not overwritten by a legacy numeric label", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [{
      success: true,
      latencyMs: 11,
      fromHostId: 501,
      hopLabel: "1/1 90->91",
    }],
  }));

  assert.deepEqual(getLinkTestDetailEndpointIds(parsed.details[0]), {
    fromHostId: 501,
    toHostId: 91,
    hopIndex: 0,
    hopCount: 1,
  });
});

test("entry and exit ordinals are not parsed as hop indexes", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [
      { success: true, latencyMs: 11, hopLabel: "入口 2/2 60->70" },
      { success: true, latencyMs: 12, hopLabel: "出口 2/3 60->80" },
    ],
  }));

  assert.equal(getLinkTestDetailEndpointIds(parsed.details[0]).hopIndex, null);
  assert.equal(getLinkTestDetailEndpointIds(parsed.details[1]).hopIndex, null);
});

test("a legacy endpoint alias cannot attach an old result to a planned host id", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [{
      success: true,
      latencyMs: 18,
      routeLabel: "Legacy exit -> Target",
    }],
    totalLatencyMs: 18,
  }));
  const sharedExitMeta = { label: "New exit" };
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      nodeMeta={{
        "Legacy exit": sharedExitMeta,
        "New exit": sharedExitMeta,
      }}
      plannedSegments={[{
        from: "New exit",
        to: "Target",
        fromHostId: 401,
      }]}
    />,
  );

  assert.match(html, /Legacy exit/);
  assert.doesNotMatch(html, /New exit/);
  assert.equal(html.match(/18 ms/g)?.length, 2);
});

test("a result from a shorter topology cannot populate the retained first edge", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [{
      success: true,
      latencyMs: 12,
      routeLabel: "Old A -> Old B",
      fromHostId: 1,
      toHostId: 2,
      hopIndex: 0,
      hopCount: 1,
    }],
    totalLatencyMs: 12,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[
        { from: "Current A", to: "Current B", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 2 },
        { from: "Current B", to: "Current C", fromHostId: 2, toHostId: 3, hopIndex: 1, hopCount: 2 },
      ]}
    />,
  );

  assert.match(html, /Old A/);
  assert.match(html, /Old B/);
  assert.doesNotMatch(html, /Current A|Current B|Current C/);
});

test("an entry that has not reported is distinguished from an unstarted probe", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [
      { success: true, latencyMs: 9, routeLabel: "Entry 1 -> IX", fromHostId: 11, toHostId: 20, hopIndex: 0, hopCount: 2 },
      { success: true, latencyMs: 14, routeLabel: "IX -> Exit", fromHostId: 20, toHostId: 30, hopIndex: 1, hopCount: 2 },
    ],
    totalLatencyMs: 23,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[
        { from: "Entry 1", to: "IX", fromHostId: 11, toHostId: 20, hopIndex: 0, hopCount: 2 },
        { from: "Entry 2", to: "IX", fromHostId: 12, toHostId: 20, hopIndex: 0, hopCount: 2 },
        { from: "IX", to: "Exit", fromHostId: 20, toHostId: 30, hopIndex: 1, hopCount: 2 },
      ]}
    />,
  );

  assert.match(html, /Entry 1/);
  assert.match(html, /Entry 2/);
  assert.match(html, /Exit/);
  assert.match(html, /未收到结果/);
  assert.match(html, /可用路径最大延迟/);
  assert.doesNotMatch(html, /等待探测/);
});

test("a failed entry without an error string is not dropped from a completed probe", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "tunnel-entry-group-summary", totalLatencyMs: 7, details: [
      { success: false, latencyMs: null, fromHostId: 11, toHostId: 20, hopIndex: 0, hopCount: 2, routeLabel: "Entry 1 -> IX" },
      { success: true, latencyMs: 6, fromHostId: 12, toHostId: 20, hopIndex: 0, hopCount: 2, routeLabel: "Entry 2 -> IX" },
      { success: true, latencyMs: 1, fromHostId: 20, toHostId: 30, hopIndex: 1, hopCount: 2, routeLabel: "IX -> Exit" },
    ],
  }));
  const html = renderToStaticMarkup(<LinkTestProbeView parsed={parsed} isSuccess isTesting={false}
    mobileStacked={false} plannedSegments={[
      { from: "Entry 1", to: "IX", fromHostId: 11, toHostId: 20, hopIndex: 0, hopCount: 2 },
      { from: "Entry 2", to: "IX", fromHostId: 12, toHostId: 20, hopIndex: 0, hopCount: 2 },
      { from: "IX", to: "Exit", fromHostId: 20, toHostId: 30, hopIndex: 1, hopCount: 2 },
    ]} />);
  assert.match(html, /Entry 1/);
  assert.match(html, /失败/);
  assert.match(html, /6 ms/);
  assert.match(html, /7 ms/);
  assert.match(html, /可用路径最大延迟/);
  assert.doesNotMatch(html, /等待探测|未收到结果/);
  // Without an explicit total, do not sum just the surviving successful rows.
  assert.equal(getLinkTestTotalLatency({ parsed: { ...parsed, totalLatencyMs: null }, isSuccess: true }), null);
});

test("current rule details discard an older planned tunnel latency fallback", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "forward-via-tunnel",
    details: [{
      success: true,
      latencyMs: 5,
      routeLabel: "Exit -> Target",
      fromHostId: 2,
    }],
    totalLatencyMs: 5,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      fallbackLatencyMs={5}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      ignorePlannedResultsWhenDetailsPresent
      plannedSegments={[
        { from: "Entry", to: "Exit", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 1, success: true, latencyMs: 77 },
        { from: "Exit", to: "Target", fromHostId: 2 },
      ]}
    />,
  );

  assert.match(html, /Entry/);
  assert.match(html, /Exit/);
  assert.match(html, /Target/);
  assert.doesNotMatch(html, /77 ms/);
  assert.equal(html.match(/5 ms/g)?.length, 2);
});

test("a tunnel timeout marks the missing first segment and never totals only the target segment", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "forward-via-tunnel",
    message: "隧道整体链路测试失败; 隧道段探测超时",
    tunnelProbeTimedOut: true,
    details: [{
      success: true,
      latencyMs: 39,
      routeLabel: "Exit -> Target",
      fromHostId: 2,
    }],
    totalLatencyMs: null,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      fallbackLatencyMs={null}
      isSuccess={false}
      isTesting={false}
      mobileStacked={false}
      ignorePlannedResultsWhenDetailsPresent
      plannedSegments={[
        { from: "Entry", to: "Exit", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 1 },
        { from: "Exit", to: "Target", fromHostId: 2 },
      ]}
    />,
  );

  assert.match(html, /Entry/);
  assert.match(html, /Exit/);
  assert.match(html, /Target/);
  assert.match(html, /超时/);
  assert.doesNotMatch(html, /等待探测|探测中/);
  assert.equal(html.match(/39 ms/g)?.length, 1);
});

test("a tunnel rule keeps the current tunnel segment when it reconciles with the test total", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "forward-via-tunnel",
    details: [{
      success: true,
      latencyMs: 33,
      routeLabel: "GGY Shanghai -> Ali Shanghai",
      fromHostId: 2,
    }],
    totalLatencyMs: 41,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      fallbackLatencyMs={41}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      ignorePlannedResultsWhenDetailsPresent
      plannedSegments={[
        { from: "Ali Hangzhou", to: "GGY Shanghai", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 1, success: true, latencyMs: 8 },
        { from: "GGY Shanghai", to: "Ali Shanghai", fromHostId: 2 },
      ]}
    />,
  );

  assert.match(html, /Ali Hangzhou/);
  assert.match(html, /GGY Shanghai/);
  assert.match(html, /Ali Shanghai/);
  assert.equal(html.match(/8 ms/g)?.length, 1);
  assert.equal(html.match(/33 ms/g)?.length, 1);
  assert.equal(html.match(/41 ms/g)?.length, 1);
  assert.doesNotMatch(html, /等待探测|探测中/);
});

test("multi-entry x multi-exit tunnel renders two connected A-B-C chains with preserved entry suffixes", () => {
  const entries = [
    { id: 101, name: "腾讯云 广州 CNIX-1", geoCountryCode: "CN" },
    { id: 102, name: "腾讯云 广州 CNIX-2", geoCountryCode: "CN" },
    { id: 103, name: "腾讯云 广州 CNIX-3", geoCountryCode: "CN" },
    { id: 104, name: "腾讯云 广州 CNIX-4", geoCountryCode: "CN" },
  ];
  const exit1 = { id: 201, name: "YT.HKIX.C", geoCountryCode: "HK" };
  const exit2 = { id: 202, name: "HeptaSky-QHIX", geoCountryCode: "HK" };
  const meta: Record<string, LinkTestNodeMeta | undefined> = {};
  addTunnelHostNodeMeta(meta, {
    entryHostId: 101,
    exitHostId: 201,
    entryHost: entries[0],
    exitHost: exit1,
    entryGroup: { members: entries.map((host) => ({ hostId: host.id, host })) },
    loadBalanceExits: [{ hostId: 202, host: exit2 }],
  }, [...entries, exit1, exit2]);
  meta["华为云 Flexus"] = { label: "华为云 Flexus", countryCode: "SG" };

  const details = [
    ...entries.map((entry, idx) => ({
      fromHostId: entry.id,
      toHostId: exit1.id,
      hopIndex: 0,
      hopCount: 1,
      routeLabel: `${entry.name} -> ${exit1.name}`,
      success: true,
      latencyMs: 5 + idx,
    })),
    ...entries.map((entry, idx) => ({
      fromHostId: entry.id,
      toHostId: exit2.id,
      hopIndex: 0,
      hopCount: 1,
      routeLabel: `${entry.name} -> ${exit2.name}`,
      success: true,
      latencyMs: 7 + idx,
    })),
    { fromHostId: exit1.id, routeLabel: `${exit1.name} -> 华为云 Flexus`, success: true, latencyMs: 25 },
    { fromHostId: exit2.id, routeLabel: `${exit2.name} -> 华为云 Flexus`, success: true, latencyMs: 19 },
  ];

  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({ kind: "forward-via-tunnel", totalLatencyMs: 33, details }))}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      nodeMeta={meta}
      roomyNodes
    />,
  );

  assert.equal(html.match(/data-topology-chain="/g)?.length, 2);
  assert.doesNotMatch(html, /分段探测/);
  for (const suffix of ["-1", "-2", "-3", "-4"]) {
    assert.match(html, new RegExp(suffix));
  }
  assert.match(html, /YT\.HKIX\.C.*25 ms.*华为云 Flexus/);
  assert.match(html, /HeptaSky-QHIX.*19 ms.*华为云 Flexus/);
  assert.match(html, /min-h-\[72px\]/);
  assert.doesNotMatch(html, /(?<!min-)h-\[72px\]/);
  assert.match(html, /items-center/);
  assert.match(html, /33 ms/);
});

test("single 3-node chain A -> B -> C never splits into separate A-B and B-C rows", () => {
  const inOrder = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({
        kind: "forward-via-tunnel",
        totalLatencyMs: 24,
        details: [
          { fromHostId: 1, toHostId: 2, routeLabel: "Entry A -> Exit B", success: true, latencyMs: 6 },
          { fromHostId: 2, routeLabel: "Exit B -> Target C", success: true, latencyMs: 18 },
        ],
      }))}
      isSuccess
      isTesting={false}
      mobileStacked={false}
    />,
  );
  assert.doesNotMatch(inOrder, /分段探测/);
  assert.match(inOrder, /Entry A.*6 ms.*Exit B.*18 ms.*Target C/);
  assert.equal(inOrder.match(/>Exit B</g)?.length, 1);

  const outOfOrder = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({
        kind: "forward-via-tunnel",
        totalLatencyMs: 24,
        details: [
          { fromHostId: 2, routeLabel: "Exit B -> Target C", success: true, latencyMs: 18 },
          { fromHostId: 1, toHostId: 2, routeLabel: "Entry A -> Exit B", success: true, latencyMs: 6 },
        ],
      }))}
      isSuccess
      isTesting={false}
      mobileStacked={false}
    />,
  );
  assert.doesNotMatch(outOfOrder, /分段探测/);
  assert.equal(outOfOrder.match(/data-topology-chain="/g)?.length, 1);
  assert.match(outOfOrder, /Entry A.*6 ms.*Exit B.*18 ms.*Target C/);
  assert.equal(outOfOrder.match(/>Exit B</g)?.length, 1);
});

test("shortNodeLabel uses middle ellipsis to preserve distinguishing trailing suffixes", () => {
  const labels = [1, 2, 3, 4].map((index) => shortNodeLabel(`腾讯云 广州 轻量应用 CNIX-${index}`, 14));
  assert.equal(new Set(labels).size, 4);
  labels.forEach((label, index) => {
    assert.ok(Array.from(label).length <= 14, label);
    assert.ok(label.includes("…"), label);
    assert.ok(label.endsWith(`-${index + 1}`), label);
  });

  const padded = shortNodeLabel("Guangzhou Edge Node-02", 14);
  assert.ok(padded.includes("…") && padded.endsWith("-02"), padded);

  const numbered = shortNodeLabel("HK Primary Gateway #3", 14);
  assert.ok(numbered.includes("…") && numbered.endsWith("#3"), numbered);
});

test("pure 1-hop parallel edges keep single-hop 分段探测 fallback and cycles are safe", () => {
  const parallel = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({
        kind: "tunnel-hop-summary",
        details: [
          { fromHostId: 1, toHostId: 2, routeLabel: "Entry -> Exit 1", success: true, latencyMs: 5 },
          { fromHostId: 1, toHostId: 3, routeLabel: "Entry -> Exit 2", success: true, latencyMs: 8 },
        ],
      }))}
      isSuccess
      isTesting={false}
      mobileStacked={false}
    />,
  );
  assert.match(parallel, /分段探测/);
  assert.doesNotMatch(parallel, /data-topology-chain="/);

  const cyclic = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({
        kind: "tunnel-hop-summary",
        details: [
          { fromHostId: 1, toHostId: 2, routeLabel: "Node A -> Node B", success: true, latencyMs: 4 },
          { fromHostId: 1, toHostId: 3, routeLabel: "Node A -> Node C", success: true, latencyMs: 6 },
          { fromHostId: 2, toHostId: 1, routeLabel: "Node B -> Node A", success: true, latencyMs: 5 },
          { fromHostId: 3, toHostId: 4, routeLabel: "Node C -> Node D", success: true, latencyMs: 7 },
        ],
      }))}
      isSuccess
      isTesting={false}
      mobileStacked={false}
    />,
  );
  assert.match(cyclic, /Node A.*Node C.*Node D/);
  assert.doesNotMatch(cyclic, /分段探测/);
});

test("multi-exit planned segments render connected A-B-C chains while waiting and probing", () => {
  const planned = [
    { from: "腾讯云 广州 CNIX-1", to: "YT.HKIX.C", fromHostId: 101, toHostId: 201, hopIndex: 0, hopCount: 1 },
    { from: "腾讯云 广州 CNIX-1", to: "HeptaSky-QHIX", fromHostId: 101, toHostId: 202, hopIndex: 0, hopCount: 1 },
    { from: "腾讯云 广州 CNIX-2", to: "YT.HKIX.C", fromHostId: 102, toHostId: 201, hopIndex: 0, hopCount: 1 },
    { from: "腾讯云 广州 CNIX-2", to: "HeptaSky-QHIX", fromHostId: 102, toHostId: 202, hopIndex: 0, hopCount: 1 },
    { from: "YT.HKIX.C", to: "华为云 Flexus", fromHostId: 201, toHostId: null },
    { from: "HeptaSky-QHIX", to: "华为云 Flexus", fromHostId: 202, toHostId: null },
  ];
  const waitingHtml = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(null)}
      isSuccess={false}
      isTesting={false}
      mobileStacked={false}
      plannedSegments={planned}
    />,
  );
  assert.equal(waitingHtml.match(/data-topology-chain="/g)?.length, 2);
  assert.doesNotMatch(waitingHtml, /分段探测/);
  assert.match(waitingHtml, /等待探测/);

  const probingHtml = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(null)}
      isSuccess={false}
      isTesting
      mobileStacked={false}
      plannedSegments={planned}
    />,
  );
  assert.equal(probingHtml.match(/data-topology-chain="/g)?.length, 2);
  assert.match(probingHtml, /探测中/);
});

test("linear 4-segment chains stay on a single desktop row without wrapping", () => {
  const details = [
    { fromHostId: 1, toHostId: 2, routeLabel: "H1 -> H2", success: true, latencyMs: 4 },
    { fromHostId: 2, toHostId: 3, routeLabel: "H2 -> H3", success: true, latencyMs: 5 },
    { fromHostId: 3, toHostId: 4, routeLabel: "H3 -> H4", success: true, latencyMs: 6 },
    { fromHostId: 4, routeLabel: "H4 -> Target", success: true, latencyMs: 7 },
  ];
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({ kind: "forward-chain-hop-summary", details, totalLatencyMs: 22 }))}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      wrapDesktopRows
    />,
  );
  // Wrapping connector circle only renders when rows wrap (>= 5 segments).
  assert.doesNotMatch(html, /h-2\.5 w-2\.5 rounded-full/);
  assert.match(html, /H1.*4 ms.*H2.*5 ms.*H3.*6 ms.*H4.*7 ms.*Target/);
});

test("multi-chain partial failure computes max usable chain latency and keeps 3+ hop centered nodes wide", () => {
  const details = [
    { fromHostId: 1, toHostId: 2, routeLabel: "Entry-01 -> Relay-Alpha", success: true, latencyMs: 10 },
    { fromHostId: 2, toHostId: 3, routeLabel: "Relay-Alpha -> Exit-01", success: true, latencyMs: 12 },
    { fromHostId: 3, routeLabel: "Exit-01 -> Target", success: true, latencyMs: 8 },
    { fromHostId: 1, toHostId: 4, routeLabel: "Entry-01 -> Relay-Beta", success: false, message: "探测超时" },
    { fromHostId: 4, toHostId: 5, routeLabel: "Relay-Beta -> Exit-02", success: true, latencyMs: 15 },
    { fromHostId: 5, routeLabel: "Exit-02 -> Target", success: true, latencyMs: 9 },
  ];
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({ kind: "rule-tunnel-summary", details }))}
      isSuccess
      isTesting={false}
      mobileStacked={false}
    />,
  );
  assert.equal(html.match(/data-topology-chain="/g)?.length, 2);
  assert.match(html, /可用路径最大延迟/);
  assert.match(html, /30 ms/);
  // 3+ hop centered nodes use max-w-[144px] (not squished to max-w-[88px] by global segments.length >= 6).
  assert.match(html, /max-w-\[144px\]/);
  assert.doesNotMatch(html, /max-w-\[88px\]/);
});

test("chained cross-host and same-host tunnel-to-port-forward topologies render cleanly with ChainedRouteBanner", () => {
  const bannerHtml = renderToStaticMarkup(
    <ChainedRouteBanner
      items={[
        { ruleId: 101, ruleName: "深港日专线", routeType: "tunnel", sourcePort: 10001, targetIp: "198.51.100.3", targetPort: 20001 },
        { ruleId: 200, ruleName: "东京落地转发", routeType: "port", sourcePort: 20001, targetIp: "1.1.1.1", targetPort: 443 },
      ]}
      finalTarget="1.1.1.1:443"
    />,
  );
  assert.match(bannerHtml, /data-chained-route-banner="true"/);
  assert.match(bannerHtml, /串联链路/);
  assert.match(bannerHtml, /深港日专线/);
  assert.match(bannerHtml, /东京落地转发/);
  assert.match(bannerHtml, /:20001/);
  assert.match(bannerHtml, /1\.1\.1\.1:443/);

  const crossHostPlanned = [
    { from: "深圳入口", to: "香港中转", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 3 },
    { from: "香港中转", to: "东京节点", fromHostId: 2, toHostId: 3, hopIndex: 1, hopCount: 3 },
    { from: "东京节点", to: "目标 1.1.1.1:443", fromHostId: 3, toHostId: null, hopIndex: 2, hopCount: 3 },
  ];
  const crossHostDetails = [
    { fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 3, hopLabel: "1/3 1->2", routeLabel: "深圳入口 -> 香港中转", success: true, latencyMs: 11 },
    { fromHostId: 2, toHostId: 3, hopIndex: 1, hopCount: 3, hopLabel: "2/3 2->3", routeLabel: "香港中转 -> 东京节点", success: true, latencyMs: 38 },
    { fromHostId: 3, toHostId: null, hopIndex: 2, hopCount: 3, hopLabel: "3/3 3->target", routeLabel: "东京节点 -> 目标 1.1.1.1:443", success: true, latencyMs: 7 },
  ];
  const crossHtml = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({ kind: "forward-via-tunnel", details: crossHostDetails, totalLatencyMs: 56 }))}
      plannedSegments={crossHostPlanned}
      ignorePlannedResultsWhenDetailsPresent
      isSuccess
      isTesting={false}
      mobileStacked={false}
    />,
  );
  assert.match(crossHtml, /深圳入口.*11 ms.*香港中转.*38 ms.*东京节点.*7 ms.*56 ms/);
  assert.doesNotMatch(crossHtml, /分段探测/);

  const sameHostPlanned = [
    { from: "深圳入口", to: "香港中转", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 3 },
    { from: "香港中转", to: "香港本机落地 (:20003)", fromHostId: 2, toHostId: null, hopIndex: 1, hopCount: 3 },
    { from: "香港本机落地 (:20003)", to: "洛杉矶落地", fromHostId: null, toHostId: 4, hopIndex: 2, hopCount: 3 },
  ];
  const sameHostDetails = [
    { fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 3, hopLabel: "1/3 1->2", routeLabel: "深圳入口 -> 香港中转", success: true, latencyMs: 11 },
    { fromHostId: 2, toHostId: null, hopIndex: 1, hopCount: 3, hopLabel: "2/3 2->target", routeLabel: "香港中转 -> 香港本机落地 (:20003)", success: true, latencyMs: 1 },
    { fromHostId: null, toHostId: 4, hopIndex: 2, hopCount: 3, hopLabel: "3/3 rule->4", routeLabel: "香港本机落地 (:20003) -> 洛杉矶落地", success: true, latencyMs: 138 },
  ];
  const sameHostHtml = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({ kind: "forward-via-tunnel", details: sameHostDetails, totalLatencyMs: 150 }))}
      plannedSegments={sameHostPlanned}
      ignorePlannedResultsWhenDetailsPresent
      isSuccess
      isTesting={false}
      mobileStacked={false}
    />,
  );
  assert.match(sameHostHtml, /深圳入口.*11 ms.*香港中转.*1 ms.*香港本机.*138 ms.*洛杉矶落地.*150 ms/);
  assert.doesNotMatch(sameHostHtml, /分段探测/);
});

test("missing-report segment renders 未收到结果 instead of 等待探测 or 探测中 once probe finishes", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "forward-via-tunnel",
    details: [
      { fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 1, routeLabel: "Entry -> Exit", success: false, latencyMs: null, pending: false, message: "未收到探测结果" },
    ],
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess={false}
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[{ from: "Entry", to: "Exit", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 1 }]}
    />,
  );
  assert.match(html, /未收到结果/);
  assert.doesNotMatch(html, /探测中/);
});

test("stretchable dense desktop path uses flexible min-w-[32px] connector instead of fixed w-[42px]", () => {
  // 6 segments with wrapDesktopRows={false} and compactFrom={6} makes BOTH
  // densePath (segments.length >= 6) AND shouldStretchDesktopPath (<= compactFrom) true.
  const planned = Array.from({ length: 6 }, (_, i) => ({
    from: `N${i + 1}`,
    to: i === 5 ? "Target" : `N${i + 2}`,
    fromHostId: i + 1,
    toHostId: i === 5 ? null : i + 2,
    hopIndex: i,
    hopCount: 6,
  }));
  const details = planned.map((seg, i) => ({
    fromHostId: seg.fromHostId, toHostId: seg.toHostId, hopIndex: i, hopCount: 6,
    routeLabel: `${seg.from} -> ${seg.to}`, success: true, latencyMs: 10 + i,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(JSON.stringify({ kind: "forward-via-tunnel", details, totalLatencyMs: 75 }))}
      plannedSegments={planned}
      compactFrom={6}
      wrapDesktopRows={false}
      isSuccess
      isTesting={false}
      mobileStacked={false}
    />,
  );
  assert.match(html, /min-w-\[32px\] flex-1/);
  assert.doesNotMatch(html, /w-\[42px\] shrink-0 flex-none/);
});

test("LinkTestProbeView and failure extraction surface concrete offline-agent reasons in zh-CN and en", async () => {
  const previous = getLanguagePreference();
  const portOfflineParsed = parseLinkTestMessage(JSON.stringify({
    kind: "port-entry-summary",
    message: "入口探测完成：0/1 个入口可用",
    details: [{
      fromHostId: 1,
      routeLabel: "HK-Entry-01 -> Rule-A",
      hopIndex: 0,
      hopCount: 1,
      pending: false,
      success: false,
      latencyMs: null,
      message: "入口主机离线，无法执行探测",
    }],
  }));
  const directOfflineParsed = parseLinkTestMessage("入口主机离线，无法执行探测");
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const zhPortHtml = renderToStaticMarkup(
      <LinkTestProbeView parsed={portOfflineParsed} isSuccess={false} isTesting={false} mobileStacked={false} />,
    );
    assert.match(zhPortHtml, /role="alert"/);
    assert.match(zhPortHtml, /入口主机离线，无法执行探测/);

    const zhDirectHtml = renderToStaticMarkup(
      <LinkTestProbeView
        parsed={directOfflineParsed}
        isSuccess={false}
        isTesting={false}
        mobileStacked={false}
        sourceLabel="HK-Entry-01"
        targetLabel="1.1.1.1:443"
      />,
    );
    assert.match(zhDirectHtml, /role="alert"/);
    assert.match(zhDirectHtml, /入口主机离线，无法执行探测/);

    const extractReason = (LinkTestSummaryModule as any).extractLinkTestFailureReason;
    assert.equal(typeof extractReason, "function", "extractLinkTestFailureReason should be exported for RuleSelfTestDialog toast");
    assert.equal(extractReason(portOfflineParsed), "入口主机离线，无法执行探测");
    assert.equal(extractReason(directOfflineParsed), "入口主机离线，无法执行探测");

    setLanguagePreference("en");
    await initializeLanguage();
    const enPortHtml = renderToStaticMarkup(
      <LinkTestProbeView parsed={portOfflineParsed} isSuccess={false} isTesting={false} mobileStacked={false} />,
    );
    assert.match(enPortHtml, /role="alert"/);
    assert.match(enPortHtml, /Entry host is offline and cannot run probes/);
    assert.doesNotMatch(enPortHtml, /\p{Script=Han}/u);

    const enSummaryHtml = renderToStaticMarkup(
      <LinkTestLatencySummary parsed={portOfflineParsed} isSuccess={false} isTesting={false} />,
    );
    assert.match(enSummaryHtml, /Entry host is offline and cannot run probes/);
    assert.doesNotMatch(enSummaryHtml, /\p{Script=Han}/u);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});
