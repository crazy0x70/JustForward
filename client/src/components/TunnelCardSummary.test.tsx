import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TunnelCardLatency, TunnelCardRoute, TunnelLatencyDetails, type TunnelLatencyItem } from "./TunnelCardSummary";
import { formatTunnelTestToastMessage, isTunnelTestPendingResult } from "@/lib/tunnelDisplay";

const item = (key: string, latencyMs: number | null, isTimeout = false): TunnelLatencyItem => ({ key, label: `route-${key}`, latencyMs, isTimeout });

test("single, multi-path and untested latency cards have the same bounded summary row", () => {
  for (const items of [[], [item("total", 8)], [item("total", 10), ...Array.from({ length: 50 }, (_, i) => item(`hop-${i}`, i))]]) {
    const html = renderToStaticMarkup(<TunnelCardLatency items={items} />);
    assert.match(html, /data-tunnel-card-latency="" class="flex h-8 /);
    assert.doesNotMatch(html, /route-hop-/);
    assert.equal((html.match(/aria-label="延迟明细"/g) || []).length, items.length > 1 ? 1 : 0);
  }
});

test("missing totals show individual/range latency without inventing an aggregate or hiding timeouts", () => {
  assert.match(renderToStaticMarkup(<TunnelCardLatency items={[item("hop", 8)]} />), />8ms</);
  const mixed = renderToStaticMarkup(<TunnelCardLatency items={[item("a", 8), item("b", 20), item("c", null, true)]} />);
  assert.match(mixed, />8–20ms</);
  assert.match(mixed, /aria-label="1 项超时"/);
  assert.match(mixed, /3 条明细/);
  assert.match(renderToStaticMarkup(<TunnelCardLatency items={[item("a", null, true), item("b", null, true)]} />), /超时/);
  assert.match(renderToStaticMarkup(<TunnelCardLatency items={[]} />), /未测试/);
});

test("popover details retain every route, unknown value and timeout", () => {
  const html = renderToStaticMarkup(<TunnelLatencyDetails items={[item("total", 10), item("one", 6), item("two", null, true), item("unknown", null)]} />);
  for (const key of ["total", "one", "two", "unknown"]) assert.match(html, new RegExp(`route-${key}`));
  assert.match(html, /超时/);
  assert.match(html, /暂无数据/);
  assert.match(html, />6ms</);
});

test("route summaries use one compact line with the protocol and open a real dialog", () => {
  const html = renderToStaticMarkup(<TunnelCardRoute summary="entry → 3 exits" name="Example" mode="GOST TLS">full route</TunnelCardRoute>);
  assert.match(html, /class="flex h-10 w-full /);
  assert.match(html, /truncate/);
  assert.match(html, /GOST TLS/);
  assert.doesNotMatch(html, /full route|line-clamp-2/);
  assert.match(html, /aria-haspopup="dialog"/);
  const source = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  assert.equal((source.match(/<TunnelCardRoute summary=/g) || []).length, 1);
  assert.equal((source.match(/<LatencyRating\b/g) || []).length, 2);
});

test("tunnel connectivity test helpers handle tunnel-hop-pending and never expose raw JSON", () => {
  const pendingJson = JSON.stringify({
    kind: "tunnel-hop-pending",
    tunnelId: 3,
    message: "隧道逐段探测中：1 段",
    details: [{ fromHostId: 1, toHostId: 2, success: false, pending: true }],
  });
  assert.equal(isTunnelTestPendingResult({ success: false, pending: true, message: pendingJson }), true);
  assert.equal(isTunnelTestPendingResult({ status: "pending", message: "" }), true);
  assert.equal(isTunnelTestPendingResult({ status: "success", message: JSON.stringify({ kind: "tunnel-hop-summary", message: "隧道逐段探测成功，总延迟 1ms（1/1 路可用）" }) }), false);
  assert.equal(
    formatTunnelTestToastMessage(JSON.stringify({ kind: "tunnel-hop-summary", message: "隧道逐段探测成功，总延迟 1ms（1/1 路可用）" }), "fallback"),
    "隧道逐段探测成功，总延迟 1ms（1/1 路可用）",
  );
  assert.equal(formatTunnelTestToastMessage('{"kind":"tunnel-hop-pending"}', "fallback"), "fallback");
  assert.equal(formatTunnelTestToastMessage("TUNNEL_TEST_TARGET_INVALID target=- port=0", "fallback"), "fallback");
});

test("tunnel strategy selector is always visible and settings omit redundant switch save buttons", () => {
  const tunnelsSrc = readFileSync("client/src/pages/Tunnels.tsx", "utf8");
  assert.match(tunnelsSrc, /translateText\("负载策略"\)/);
  assert.doesNotMatch(tunnelsSrc, /form\.exitHostIds\.length > 1 && \(\s*<div className="space-y-1\.5">\s*<Label>\{translateText\("出口负载策略"\)\}/);

  const settingsSrc = readFileSync("client/src/pages/Settings.tsx", "utf8");
  for (const removed of ["保存人机验证设置", "保存双重验证设置", "保存登录会话配置", "保存 GitHub 下载配置", "保存协议开关"]) {
    assert.ok(!settingsSrc.includes(removed), `Settings.tsx should not contain redundant button: ${removed}`);
  }
  const captchaSrc = readFileSync("client/src/components/AuthCaptchaSettingsFields.tsx", "utf8");
  assert.ok(!captchaSrc.includes("开启后每次登录均需完成人机验证，防止暴力破解。"));
});
