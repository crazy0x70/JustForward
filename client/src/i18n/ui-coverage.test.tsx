import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { getLanguagePreference, initializeLanguage, setLanguagePreference, t } from "./index";

const hasChinese = (value: string) => /\p{Script=Han}/u.test(value);

test("English network result states and operational status labels contain no Chinese", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("en");
    await initializeLanguage();
    const { ResultOutput, Iperf3Output, buildPendingOutput, formatExecutionDuration } = await import("../pages/LookingGlass");
    const { LatencyRating } = await import("../components/LatencyRating");
    const { LatencyStabilityStats } = await import("../components/LatencyStabilityStats");
    const { getLatencyStabilityStats } = await import("../lib/latencyChart");
    const { resolveTunnelOperationalStatus, resolvePortForwardOperationalStatus } = await import("../lib/operationalStatus");
    const { splitRuleTargetLine } = await import("../lib/ruleTargetAddress");
    const output = renderToStaticMarkup(<>
      <ResultOutput result={null} liveOutput="" state="idle" />
      <Iperf3Output loading={false} onCopy={() => {}} />
      <LatencyRating isTimeout />
      <LatencyStabilityStats stats={getLatencyStabilityStats([])} />
    </>);
    assert.equal(hasChinese(output), false);
    assert.match(output, /Network Test Results/);
    assert.match(output, /Select a host, test type and target/);
    const completed = { taskId: "summary", target: "example.com", resolvedAddress: "192.0.2.1", resolvedAddresses: ["192.0.2.1"], exitCode: 0, timedOut: false, durationMs: 5227, startedAt: "2026-10-19T00:00:00Z", finishedAt: "2026-10-19T00:00:05Z" };
    const ping = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "ping", output: "4 packets transmitted, 4 received, 0% packet loss\nrtt min/avg/max/mdev = 1.00/2.00/3.00/0.50 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(ping), false);
    assert.match(ping, /Avg 2\.00 ms/);
    assert.match(ping, /Duration 5\.2 s/);
    assert.match(ping, /Total command execution duration \(not network latency\)/);
    assert.match(ping, /Latency standard deviation/);
    const tcp = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "tcp", port: 443, durationMs: 12, output: "TCP 192.0.2.1:443 connected\nLatency: 3 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(tcp), false);
    assert.match(tcp, /Latency 3 ms/);
    assert.match(tcp, /Duration 12 ms/);
    const tcpFromAgentOutput = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "tcp", port: 443, durationMs: 12, output: "TCP 192.0.2.1:443 连接成功\n连接延迟: 3 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(tcpFromAgentOutput.replace(/<pre[\s\S]*?<\/pre>/, "")), false);
    assert.match(tcpFromAgentOutput, /Latency 3 ms/);
    assert.match(tcpFromAgentOutput, /Duration 12 ms/);
    assert.equal(formatExecutionDuration(0), "1 ms");
    assert.equal(formatExecutionDuration(12), "12 ms");
    assert.equal(formatExecutionDuration(5227), "5.2 s");
    const tcpFailed = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "tcp", port: 443, exitCode: 1, durationMs: 10002, output: "TCP 192.0.2.1:443 connection timeout\nTime: 10002 ms" }} liveOutput="" state="warning" />);
    assert.equal(hasChinese(tcpFailed), false);
    assert.doesNotMatch(tcpFailed, /Latency \d/);
    assert.match(tcpFailed, /Duration 10\.0 s/);
    assert.match(tcpFailed, /Packet Loss Rate 100%/);
    const route = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "traceroute", durationMs: 100, output: "1 * * *\n2 192.0.2.1 10.0 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(route), false);
    assert.match(route, /Duration 100 ms/);
    assert.match(route, /Silent or timed-out intermediate hops/);
    assert.equal(hasChinese(buildPendingOutput("tcp", "Test Host", "example.com", "443")), false);
    assert.match(buildPendingOutput("tcp", "Test Host", "example.com", "443"), /Target port: 443/);
    for (const status of [
      resolveTunnelOperationalStatus({ isEnabled: false, entryHosts: [{ isOnline: true }], exitHosts: [{ isOnline: true }] }),
      resolveTunnelOperationalStatus({ isEnabled: true, entryHosts: [{ isOnline: false }], exitHosts: [{ isOnline: true }] }),
      resolveTunnelOperationalStatus({ isEnabled: true, entryHosts: [{ isOnline: true }], exitHosts: [{ isOnline: true }], latestLatencyMs: 25 }),
      resolveTunnelOperationalStatus({ isEnabled: true, entryHosts: [{ isOnline: true }], exitHosts: [{ isOnline: true }], latestLatencyIsTimeout: true }),
      resolvePortForwardOperationalStatus({
        isEnabled: true,
        entryHosts: [{ isOnline: true }],
        entryRuntime: {
          expectedHostCount: 1,
          runningHostCount: 1,
          nodes: [{ memberId: 1, hostId: 1, hostName: "HK-1", status: "running", online: true, expectedRuleCount: 1, runningRuleCount: 1, configuredRuleCount: 1, runtimeErrors: [], syncDiagnostic: null }],
        },
      }),
      resolvePortForwardOperationalStatus({
        isEnabled: true,
        entryHosts: [{ isOnline: true }],
        entryRuntime: {
          expectedHostCount: 1,
          runningHostCount: 0,
          nodes: [{ memberId: 1, hostId: 1, hostName: "HK-1", status: "degraded", online: true, expectedRuleCount: 1, runningRuleCount: 0, configuredRuleCount: 1, runtimeErrors: [{ ruleId: 1, runtimeRuleId: 101, message: "port in use" }], syncDiagnostic: null }],
        },
      }),
    ]) {
      assert.equal(hasChinese(status.label), false, status.label);
      assert.equal(hasChinese(status.title), false, status.title);
    }
    const ipv6Err = splitRuleTargetLine("2001:db8::1:443");
    assert.ok(ipv6Err && "error" in ipv6Err && !hasChinese(ipv6Err.error));
    const { hostDisplayName, targetGeoNodeMeta } = await import("../lib/linkTestNodeMeta");
    const { portEntryProbeHosts } = await import("../lib/portEntryProbePlan");
    const { LinkTestProbeView } = await import("../components/LinkTestLatencySummary");
    assert.equal(hostDisplayName({ id: 42, name: "" }), "Host #42");
    assert.equal(targetGeoNodeMeta("", "", null).label, "Target");
    assert.deepEqual(
      portEntryProbeHosts({ groupMode: "port", members: [{ memberType: "host", isEnabled: true, hostId: 7, priority: 1 }] }, []).map(item => item.label),
      ["Host #7"],
    );
    const probeFallbackMarkup = renderToStaticMarkup(
      <LinkTestProbeView
        parsed={{ message: "", details: [], totalLatencyMs: null }}
        isSuccess={false}
        isTesting={false}
      />,
    );
    assert.equal(hasChinese(probeFallbackMarkup), false, probeFallbackMarkup);
    // Substitutions and raw diagnostic text must not rewrite user-provided data.
    const raw = "用户自定义主机 <&> {1}";
    assert.equal(t("测试主机: {0}", [raw]), `Test host: ${raw}`);
    assert.match(renderToStaticMarkup(<ResultOutput result={null} liveOutput={raw} state="running" />), /用户自定义主机/);
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    assert.match(renderToStaticMarkup(<ResultOutput result={null} liveOutput="" state="idle" />), /网络测试结果/);
    const pingZh = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "ping", output: "4 packets transmitted, 4 received, 0% packet loss\nrtt min/avg/max/mdev = 1.00/2.00/3.00/0.50 ms" }} liveOutput="" state="success" />);
    assert.match(pingZh, /平均 2\.00 ms/);
    assert.match(pingZh, /耗时 5\.2 s/);
    assert.match(pingZh, /测试命令总运行耗时（非网络延迟）/);
    const tcpZh = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "tcp", port: 443, durationMs: 12, output: "TCP 192.0.2.1:443 连接成功\n连接延迟: 3 ms" }} liveOutput="" state="success" />);
    assert.match(tcpZh, /延迟 3 ms/);
    assert.match(tcpZh, /耗时 12 ms/);
    assert.match(buildPendingOutput("tcp", "测试机器", "example.com", "443"), /目标端口: 443/);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});
