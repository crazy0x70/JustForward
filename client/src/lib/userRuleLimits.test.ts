import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildUserRuleLimitBadges } from "./userRuleLimits";

const translate = (text: string, args?: Array<string | number>) => {
  if (!args) return text;
  return args.reduce<string>((acc, val, idx) => acc.replace(`{${idx}}`, String(val)), text);
};

const formatRate = (rateIn?: number | string | null, rateOut?: number | string | null) => {
  const i = Number(rateIn) || 0;
  const o = Number(rateOut) || 0;
  if (i > 0 && o > 0) return `↓${i} / ↑${o} Mbps`;
  if (i > 0) return `↓${i} Mbps`;
  if (o > 0) return `↑${o} Mbps`;
  return "";
};

test("buildUserRuleLimitBadges returns empty list when all limits are unlimited and only limited items otherwise", () => {
  assert.deepEqual(
    buildUserRuleLimitBadges(
      { maxRules: 0, maxPorts: 0, maxConnections: 0, maxIPs: 0, gostRateLimitIn: 0, gostRateLimitOut: 0 },
      translate,
      formatRate,
    ),
    [],
  );

  assert.deepEqual(
    buildUserRuleLimitBadges(
      { maxRules: 10, maxPorts: 0, maxConnections: null, maxIPs: 0, gostRateLimitIn: 0, gostRateLimitOut: 0 },
      translate,
      formatRate,
    ),
    ["规则 10 条"],
  );

  assert.deepEqual(
    buildUserRuleLimitBadges(
      { maxRules: 0, maxPorts: 20, maxConnections: 500, maxIPs: 5, gostRateLimitIn: 100, gostRateLimitOut: 50 },
      translate,
      formatRate,
    ),
    ["端口 20 个", "连接 500", "IP 5", "转发限速 ↓100 / ↑50 Mbps"],
  );
});

test("Users.tsx renders 无限制 when no rule limits are set and avoids showing unlimited pills alongside configured limits", () => {
  const usersSrc = fs.readFileSync(path.join(process.cwd(), "client/src/pages/Users.tsx"), "utf8");
  assert.match(usersSrc, /buildUserRuleLimitBadges/);
  assert.match(usersSrc, /translateText\("无限制"\)/);
  assert.doesNotMatch(usersSrc, /u\.maxRules \? translateText\("\{0\} 条", \[u\.maxRules\]\) : translateText\("不限"\)/);
});
