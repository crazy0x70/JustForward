import assert from "node:assert/strict";
import test from "node:test";
import { getNetworkTestHeadlineLatencyMs, networkTestSummary } from "./networkTestSummary";

test("networkTestSummary parses ping and ping6 summaries and headline latency", () => {
  const pingOutput = [
    "PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data.",
    "64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=2.85 ms",
    "64 bytes from 1.1.1.1: icmp_seq=2 ttl=57 time=3.15 ms",
    "--- 1.1.1.1 ping statistics ---",
    "4 packets transmitted, 4 received, 0% packet loss, time 3005ms",
    "rtt min/avg/max/mdev = 2.850/3.020/3.250/0.145 ms",
  ].join("\n");

  const summary = networkTestSummary("ping", pingOutput);
  assert.equal(summary.sent, 4);
  assert.equal(summary.received, 4);
  assert.equal(summary.lossPercent, 0);
  assert.equal(summary.minMs, 2.85);
  assert.equal(summary.avgMs, 3.02);
  assert.equal(summary.maxMs, 3.25);
  assert.equal(summary.jitterMs, 0.145);
  assert.equal(getNetworkTestHeadlineLatencyMs("ping", pingOutput), 3.02);

  const ping6Output = [
    "--- 2606:4700:4700::1111 ping6 statistics ---",
    "4 packets transmitted, 3 packets received, 25.0% packet loss",
    "round-trip min/avg/max/stddev = 11.2/12.5/14.1/1.1 ms",
  ].join("\n");

  const summary6 = networkTestSummary("ping6", ping6Output);
  assert.equal(summary6.sent, 4);
  assert.equal(summary6.received, 3);
  assert.equal(summary6.lossPercent, 25);
  assert.equal(summary6.avgMs, 12.5);
  assert.equal(getNetworkTestHeadlineLatencyMs("ping6", ping6Output), 12.5);

  const allLost = "4 packets transmitted, 0 received, 100% packet loss, time 3060ms";
  assert.equal(networkTestSummary("ping", allLost).lossPercent, 100);
  assert.equal(getNetworkTestHeadlineLatencyMs("ping", allLost), null);
});

test("networkTestSummary parses tcp connection latency, legacy duration format, and failures", () => {
  const newSuccess = "TCP 1.1.1.1:443 连接成功\n连接延迟: 3 ms";
  assert.deepEqual(networkTestSummary("tcp", newSuccess), {
    sent: 1,
    received: 1,
    lossPercent: 0,
    minMs: 3,
    avgMs: 3,
    maxMs: 3,
    hops: [],
  });
  assert.equal(getNetworkTestHeadlineLatencyMs("tcp", newSuccess), 3);

  const legacySuccess = "TCP 1.1.1.1:443 连接成功\n耗时: 12 ms";
  assert.deepEqual(networkTestSummary("tcp", legacySuccess), {
    sent: 1,
    received: 1,
    lossPercent: 0,
    minMs: 12,
    avgMs: 12,
    maxMs: 12,
    hops: [],
  });
  assert.equal(getNetworkTestHeadlineLatencyMs("tcp", legacySuccess), 12);

  const englishSuccess = "TCP 1.1.1.1:443 connected\nLatency: 4.5 ms";
  assert.equal(networkTestSummary("tcp", englishSuccess).avgMs, 4.5);
  assert.equal(getNetworkTestHeadlineLatencyMs("tcp", englishSuccess), 4.5);

  const chineseColon = "TCP 1.1.1.1:443 连接成功\n连接延迟：7.2ms";
  assert.equal(getNetworkTestHeadlineLatencyMs("tcp", chineseColon), 7.2);

  const failedCn = "TCP 1.1.1.1:443 连接失败或超时\n耗时: 10002 ms";
  assert.deepEqual(networkTestSummary("tcp", failedCn), {
    sent: 1,
    received: 0,
    lossPercent: 100,
    hops: [],
  });
  assert.equal(getNetworkTestHeadlineLatencyMs("tcp", failedCn), null);

  const failedEn = "TCP 1.1.1.1:443 connection timeout\nTime: 10000 ms";
  assert.deepEqual(networkTestSummary("tcp", failedEn), {
    sent: 1,
    received: 0,
    lossPercent: 100,
    hops: [],
  });
  assert.equal(getNetworkTestHeadlineLatencyMs("tcp", failedEn), null);

  const pending = "正在测试 TCP 1.1.1.1:443 ...";
  assert.deepEqual(networkTestSummary("tcp", pending), { hops: [] });
  assert.equal(getNetworkTestHeadlineLatencyMs("tcp", pending), null);
});

test("networkTestSummary parses mtr and mtr6 hops and final-hop headline latency", () => {
  const mtrOutput = [
    "Start: 2026-10-19T00:00:00+0000",
    "HOST: node-1                      Loss%   Snt   Last   Avg  Best  Wrst StDev",
    "  1.|-- 10.0.0.1                   0.0%    10    0.5   0.6   0.4   0.9   0.1",
    "  2.|-- ???                       100.0%   10    0.0   0.0   0.0   0.0   0.0",
    "  3.|-- 1.1.1.1                    0.0%    10    2.8   3.4   2.6   4.1   0.5",
  ].join("\n");

  const summary = networkTestSummary("mtr", mtrOutput);
  assert.equal(summary.hops.length, 3);
  assert.equal(summary.hops[1].timedOut, true);
  assert.equal(summary.hops[2].address, "1.1.1.1");
  assert.equal(summary.hops[2].avgMs, 3.4);
  assert.equal(getNetworkTestHeadlineLatencyMs("mtr", mtrOutput), 3.4);

  const mtrTimedOutEnd = [
    "  1.|-- 2001:db8::1                0.0%    10    1.0   1.2   0.9   1.5   0.2",
    "  2.|-- ???                       100.0%   10    0.0   0.0   0.0   0.0   0.0",
  ].join("\n");
  assert.equal(networkTestSummary("mtr6", mtrTimedOutEnd).hops.length, 2);
  assert.equal(getNetworkTestHeadlineLatencyMs("mtr6", mtrTimedOutEnd), null);
});

test("networkTestSummary parses traceroute and traceroute6 hops and final-hop headline latency", () => {
  const traceOutput = [
    "traceroute to 1.1.1.1 (1.1.1.1), 20 hops max, 60 byte packets",
    " 1  10.0.0.1  0.500 ms  0.600 ms  0.700 ms",
    " 2  * * *",
    " 3  1.1.1.1  10.0 ms  12.0 ms  14.0 ms",
  ].join("\n");

  const summary = networkTestSummary("traceroute", traceOutput);
  assert.equal(summary.hops.length, 3);
  assert.equal(summary.hops[1].timedOut, true);
  assert.equal(summary.hops[2].address, "1.1.1.1");
  assert.equal(summary.hops[2].avgMs, 12);
  assert.equal(getNetworkTestHeadlineLatencyMs("traceroute", traceOutput), 12);

  const traceTimedOutEnd = [
    " 1  2001:db8::1  2.0 ms  2.5 ms",
    " 2  * * *",
  ].join("\n");
  assert.equal(networkTestSummary("traceroute6", traceTimedOutEnd).hops.length, 2);
  assert.equal(getNetworkTestHeadlineLatencyMs("traceroute6", traceTimedOutEnd), null);
});
