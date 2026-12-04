import assert from "node:assert/strict";
import test from "node:test";
import {
  RULE_TRANSFER_FILE_KIND,
  RULE_TRANSFER_FILE_VERSION,
  findRuleTransferPortConflict,
  parseRuleTransferFile,
  parseRuleImportPorts,
  assignRuleImportPorts,
  parseManualRuleImportLine,
  serializeRuleTransferText,
  parseRuleTransferText,
  serializeFluxRuleTransferText,
  parseFluxRuleTransferLine,
  parseFluxRuleTransferText,
  type RuleTransferFileRule,
} from "./ruleTransfer";

function validRule(overrides: Partial<RuleTransferFileRule> = {}) {
  return {
    name: "test",
    forwardType: "gost",
    protocol: "tcp",
    sourcePort: 10001,
    targetIp: "example.com",
    targetPort: 443,
    isEnabled: true,
    telegramErrorNotifyEnabled: false,
    proxyProtocolReceive: false,
    proxyProtocolSend: false,
    proxyProtocolExitReceive: false,
    proxyProtocolExitSend: false,
    proxyProtocolVersion: 1,
    tcpFastOpen: false,
    zeroCopy: false,
    udpOverTcp: false,
    udpOverTcpPort: 0,
    failoverEnabled: false,
    failoverStrategy: "fallback",
    failoverTargets: [],
    failoverSeconds: 60,
    recoverSeconds: 120,
    autoFailback: true,
    ...overrides,
  } satisfies RuleTransferFileRule;
}

function transferFile(rule: unknown) {
  return {
    kind: RULE_TRANSFER_FILE_KIND,
    version: RULE_TRANSFER_FILE_VERSION,
    rules: [rule],
  };
}

test("rule transfer parser preserves a valid exported rule", () => {
  const rule = validRule({ protocol: "both", failoverEnabled: true, isEnabled: false });
  const parsed = parseRuleTransferFile(transferFile(rule));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ok ? parsed.file.rules : [], [rule]);
});

test("rule transfer parser rejects coercible booleans and unknown enums", () => {
  const stringBoolean = parseRuleTransferFile(transferFile({ ...validRule(), tcpFastOpen: "false" }));
  assert.equal(stringBoolean.ok, false);
  assert.match(stringBoolean.ok ? "" : stringBoolean.error, /tcpFastOpen/);

  const unknownProtocol = parseRuleTransferFile(transferFile({ ...validRule(), protocol: "quic" }));
  assert.equal(unknownProtocol.ok, false);
  assert.match(unknownProtocol.ok ? "" : unknownProtocol.error, /protocol/);

  const unknownForwardType = parseRuleTransferFile(transferFile({ ...validRule(), forwardType: "unknown" }));
  assert.equal(unknownForwardType.ok, false);
  assert.match(unknownForwardType.ok ? "" : unknownForwardType.error, /forwardType/);
});

test("rule transfer parser enforces server-side timing and target constraints", () => {
  const shortFailover = parseRuleTransferFile(transferFile({ ...validRule(), failoverSeconds: 1 }));
  assert.equal(shortFailover.ok, false);
  assert.match(shortFailover.ok ? "" : shortFailover.error, /failoverSeconds/);

  const badTarget = parseRuleTransferFile(transferFile({ ...validRule(), targetIp: "bad host" }));
  assert.equal(badTarget.ok, false);
  assert.match(badTarget.ok ? "" : badTarget.error, /targetIp/);
});

test("rule transfer parser enforces the import count limit", () => {
  const parsed = parseRuleTransferFile({
    kind: RULE_TRANSFER_FILE_KIND,
    version: RULE_TRANSFER_FILE_VERSION,
    rules: Array.from({ length: 501 }, () => validRule()),
  });
  assert.equal(parsed.ok, false);
  assert.match(parsed.ok ? "" : parsed.error, /500/);
});

test("rule transfer conflict detection treats a listener port as one runtime identity", () => {
  assert.deepEqual(
    findRuleTransferPortConflict([validRule(), validRule({ protocol: "both" })]),
    { port: 10001, firstIndex: 0, secondIndex: 1 },
  );
  assert.deepEqual(
    findRuleTransferPortConflict([validRule({ protocol: "tcp" }), validRule({ protocol: "udp" })]),
    { port: 10001, firstIndex: 0, secondIndex: 1 },
  );
  assert.equal(
    findRuleTransferPortConflict([validRule({ sourcePort: 0 }), validRule({ sourcePort: 0 })]),
    null,
  );
});

test("batch import ports expand ranges and mixed lists in the entered order", () => {
  for (const [input, expected] of [
    ["", []], ["  ", []], ["10000-10002", [10000, 10001, 10002]],
    ["10000,10001,10002", [10000, 10001, 10002]],
    ["10001-10005,10008", [10001, 10002, 10003, 10004, 10005, 10008]],
    ["20000, 10001 - 10003，65535", [20000, 10001, 10002, 10003, 65535]],
    ["1-1,2", [1, 2]],
  ] as const) {
    const result = parseRuleImportPorts(input);
    assert.equal(result.ok, true, input);
    assert.deepEqual(result.ok ? result.ports : [], expected);
  }
  const all = parseRuleImportPorts("1-65535");
  assert.equal(all.ok && all.ports.length, 65535);
});

test("batch import rejects malformed, out-of-range and overlapping ports", () => {
  for (const input of ["0", "65536", "999999999", "10005-10001", "-1", "1.5", "1e3", "10001,", ",10001", "10001,,10002", "abc", "10000:10020", "10000-", "10000,10000", "10000-10005,10003", "10000 10001", "1".repeat(8193)]) {
    assert.equal(parseRuleImportPorts(input).ok, false, input.slice(0, 100));
  }
});

test("batch import assigns ports by rule order, fills shortages with random and leaves originals untouched", () => {
  const rules = Array.from({ length: 8 }, (_, index) => validRule({ name: String(index), sourcePort: 30000 + index }));
  const parsed = parseRuleImportPorts("10001-10005,10008");
  assert.ok(parsed.ok);
  const assigned = assignRuleImportPorts(rules, parsed.ports);
  assert.deepEqual(assigned.map(rule => rule.sourcePort), [10001, 10002, 10003, 10004, 10005, 10008, 0, 0]);
  assert.deepEqual(rules.map(rule => rule.sourcePort), [30000, 30001, 30002, 30003, 30004, 30005, 30006, 30007]);
  assert.deepEqual(assignRuleImportPorts(rules, []), rules, "blank input preserves exported ports");
  assert.deepEqual(assignRuleImportPorts(rules.slice(0, 2), parsed.ports).map(rule => rule.sourcePort), [10001, 10002]);
  const failed = [assigned[1], assigned[6]];
  const regenerated = failed.map(rule => ({ ...rule, sourcePort: 0, protocol: "udp" as const }));
  const retry = assignRuleImportPorts(regenerated, failed.map(rule => rule.sourcePort));
  assert.deepEqual(retry.map(rule => rule.sourcePort), [10002, 0], "retry keeps failed assignments instead of reusing the first input ports");
  assert.ok(retry.every(rule => rule.protocol === "udp"), "newly selected protocol is not replaced by a stale retry snapshot");
});

test("manual import supports per-line listener ports and existing target-only lines", () => {
  for (const [line, sourcePort, targetIp, targetPort] of [
    ["10001:example.com:443", 10001, "example.com", 443],
    ["10002:10.0.0.8:8080", 10002, "10.0.0.8", 8080],
    ["10003:[2408::1]:8443", 10003, "2408::1", 8443],
    ["example.com:443", 0, "example.com", 443],
    ["[2001:db8::1]:53", 0, "2001:db8::1", 53],
    [" 10004 : example.com : 443 ", 10004, "example.com", 443],
    ["10005：example.com：443", 10005, "example.com", 443],
    ["65535:example.com:1", 65535, "example.com", 1],
  ] as const) assert.deepEqual(parseManualRuleImportLine(line), { sourcePort, targetIp, targetPort }, line);
});

test("manual import rejects invalid listener/target ports and ambiguous or malformed addresses", () => {
  for (const line of ["0:example.com:443", "65536:example.com:443", "1.5:example.com:443", "-1:example.com:443", "1e3:example.com:443", "10001:example.com:0", "10001:example.com:65536", "10001::443", "10001:example.com:", "10001:http://example.com:443", "10001:[::::]:443", "10001:[example.com]:443", "10001:2001:db8::1:443", "bad host:443", "example.com:1e3", ""]) {
    assert.ok("error" in parseManualRuleImportLine(line), line);
  }
});

test("inline listeners take priority and bulk ports only fill unassigned lines", () => {
  const lines = ["10001:example.com:443", "two.example:80", "10003:[2001:db8::1]:443", "four.example:80", "five.example:80"];
  const rules = lines.map(line => {
    const parsed = parseManualRuleImportLine(line);
    assert.ok(!("error" in parsed));
    return validRule(parsed);
  });
  const assigned = assignRuleImportPorts(rules, [11001, 11002], true);
  assert.deepEqual(assigned.map(rule => rule.sourcePort), [10001, 11001, 10003, 11002, 0]);
  assert.deepEqual(assignRuleImportPorts(rules, [], true).map(rule => rule.sourcePort), [10001, 0, 10003, 0, 0]);
  const conflict = findRuleTransferPortConflict(assignRuleImportPorts(rules, [10001], true));
  assert.deepEqual(conflict, { port: 10001, firstIndex: 0, secondIndex: 1 });
  const failed = [assigned[1], assigned[2], assigned[4]];
  const retry = assignRuleImportPorts(failed, failed.map(rule => rule.sourcePort));
  assert.deepEqual(retry.map(rule => rule.sourcePort), [11001, 10003, 0], "retry ports remain aligned even when the first rule succeeded");
});

test("TXT exports round-trip fixed/random listeners and IPv4/IPv6 targets", () => {
  const rules = [
    validRule({ sourcePort: 10001, targetIp: "example.com", targetPort: 443 }),
    validRule({ sourcePort: 10002, targetIp: "10.0.0.8", targetPort: 8080 }),
    validRule({ sourcePort: 10003, targetIp: "2001:db8::1", targetPort: 8443 }),
    validRule({ sourcePort: 0, targetIp: "2001:db8::2", targetPort: 53 }),
  ];
  const text = serializeRuleTransferText(rules);
  assert.equal(text, "10001:example.com:443\n10002:10.0.0.8:8080\n10003:[2001:db8::1]:8443\n[2001:db8::2]:53");
  const parsed = parseRuleTransferText("\uFEFF" + text.replace(/\n/g, "\r\n") + "\r\n");
  assert.ok(parsed.ok);
  const addresses = (rows: RuleTransferFileRule[]) => rows.map(({ sourcePort, targetIp, targetPort }) => ({ sourcePort, targetIp, targetPort }));
  assert.deepEqual(addresses(parsed.file.rules), addresses(rules));
  for (const line of text.split("\n")) assert.ok(!("error" in parseManualRuleImportLine(line)), "export can also be pasted into manual input");
  assert.equal(serializeRuleTransferText([]), "");
});

test("TXT imports enforce limits and report malformed lines without silently dropping them", () => {
  for (const text of ["", "\n", "10001:example.com:443\nbad line", Array(501).fill("example.com:443").join("\n"), "x".repeat(5 * 1024 * 1024 + 1)]) {
    assert.equal(parseRuleTransferText(text).ok, false);
  }
  const invalid = parseRuleTransferText("10001:example.com:443\n10002:example.com:65536");
  assert.match(invalid.ok ? "" : invalid.error, /2/);
  const longHost = "x".repeat(63) + "." + "y".repeat(63) + ".example.com";
  const long = parseRuleTransferText(serializeRuleTransferText([validRule({ targetIp: longHost })]));
  assert.ok(long.ok);
  assert.equal(long.file.rules[0].targetIp, longHost);
  assert.ok(long.file.rules[0].name.length <= 128);
});

test("flux-panel transfer line parser handles single target, comma multi-target, bracketed IPv6, and omitted inPort", () => {
  const single = parseFluxRuleTransferLine("example.com:8080|Web Service|10001");
  assert.deepEqual(single, {
    ok: true,
    rule: {
      name: "Web Service",
      sourcePort: 10001,
      targetIp: "example.com",
      targetPort: 8080,
      failoverEnabled: false,
      failoverTargets: [],
    },
  });

  const omittedPort = parseFluxRuleTransferLine("10.0.0.8:443|Auto Port");
  assert.deepEqual(omittedPort, {
    ok: true,
    rule: {
      name: "Auto Port",
      sourcePort: 0,
      targetIp: "10.0.0.8",
      targetPort: 443,
      failoverEnabled: false,
      failoverTargets: [],
    },
  });

  const blankPort = parseFluxRuleTransferLine("10.0.0.8:443|Blank Port|   ");
  assert.equal(blankPort.ok, true);
  assert.equal(blankPort.ok ? blankPort.rule.sourcePort : -1, 0);

  const ipv6 = parseFluxRuleTransferLine("[2001:db8::1]:8443|IPv6 Rule|20001");
  assert.deepEqual(ipv6, {
    ok: true,
    rule: {
      name: "IPv6 Rule",
      sourcePort: 20001,
      targetIp: "2001:db8::1",
      targetPort: 8443,
      failoverEnabled: false,
      failoverTargets: [],
    },
  });

  const multi = parseFluxRuleTransferLine("3.3.3.3:3, [2408::1]:443, api.example.com:8080 | Multi Target | 30001");
  assert.deepEqual(multi, {
    ok: true,
    rule: {
      name: "Multi Target",
      sourcePort: 30001,
      targetIp: "3.3.3.3",
      targetPort: 3,
      failoverEnabled: true,
      failoverTargets: [
        { targetIp: "2408::1", targetPort: 443 },
        { targetIp: "api.example.com", targetPort: 8080 },
      ],
    },
  });
});

test("flux-panel transfer line parser rejects malformed lines, bad addresses, oversized names, and invalid ports", () => {
  for (const badLine of [
    "",
    "example.com:8080",
    "|Only Name|10001",
    "example.com:8080||10001",
    `example.com:8080|${"a".repeat(129)}|10001`,
    "example.com:8080|Extra|10001|oops",
    "example.com|No Port|10001",
    "example.com:0|Zero Target Port|10001",
    "example.com:65536|Big Target Port|10001",
    "999.1.1.1:80|Bad IPv4|10001",
    "2001:db8::1:443|Unbracketed IPv6|10001",
    "[example.com]:443|Bracketed Domain|10001",
    "[::::]:443|Bad IPv6|10001",
    "1.1.1.1:80,|Trailing Comma|10001",
    ",1.1.1.1:80|Leading Comma|10001",
    "http://example.com:80|URL Target|10001",
    "example.com:8080|Zero InPort|0",
    "example.com:8080|Huge InPort|65536",
    "example.com:8080|Alpha InPort|abc",
    "example.com:8080|Negative InPort|-1",
    "example.com:8080|Float InPort|100.5",
    `${Array.from({ length: 22 }, (_, i) => `10.0.0.${i + 1}:80`).join(",")}|Too Many Targets|10001`,
  ]) {
    const res = parseFluxRuleTransferLine(badLine);
    assert.equal(res.ok, false, badLine);
  }
});

test("flux-panel transfer export round-trips single, IPv6, multi-target, and auto-port rules", () => {
  const exported = serializeFluxRuleTransferText([
    {
      name: "Web",
      sourcePort: 10001,
      targetIp: "example.com",
      targetPort: 443,
      failoverEnabled: false,
      failoverTargets: [{ targetIp: "9.9.9.9", targetPort: 9999 }],
    },
    {
      name: "V6",
      sourcePort: 10002,
      targetIp: "2001:db8::1",
      targetPort: 8443,
    },
    {
      name: "Failover",
      sourcePort: 10003,
      targetIp: "3.3.3.3",
      targetPort: 3,
      failoverEnabled: true,
      failoverTargets: JSON.stringify([{ targetIp: "4.4.4.4", targetPort: 4 }, { targetIp: "2408::2", targetPort: 8080 }]),
    },
    {
      name: "Auto",
      sourcePort: 0,
      targetIp: "10.0.0.9",
      targetPort: 80,
    },
  ]);

  assert.equal(
    exported,
    [
      "example.com:443|Web|10001",
      "[2001:db8::1]:8443|V6|10002",
      "3.3.3.3:3,4.4.4.4:4,[2408::2]:8080|Failover|10003",
      "10.0.0.9:80|Auto",
    ].join("\n"),
  );

  const parsed = parseFluxRuleTransferText(`\uFEFF${exported.replace(/\n/g, "\r\n")}\r\n`);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.invalidEntries.length, 0);
  assert.deepEqual(
    parsed.validEntries.map(({ name, sourcePort, targetIp, targetPort, failoverEnabled, failoverTargets }) => ({
      name, sourcePort, targetIp, targetPort, failoverEnabled, failoverTargets,
    })),
    [
      { name: "Web", sourcePort: 10001, targetIp: "example.com", targetPort: 443, failoverEnabled: false, failoverTargets: [] },
      { name: "V6", sourcePort: 10002, targetIp: "2001:db8::1", targetPort: 8443, failoverEnabled: false, failoverTargets: [] },
      {
        name: "Failover",
        sourcePort: 10003,
        targetIp: "3.3.3.3",
        targetPort: 3,
        failoverEnabled: true,
        failoverTargets: [
          { targetIp: "4.4.4.4", targetPort: 4 },
          { targetIp: "2408::2", targetPort: 8080 },
        ],
      },
      { name: "Auto", sourcePort: 0, targetIp: "10.0.0.9", targetPort: 80, failoverEnabled: false, failoverTargets: [] },
    ],
  );
  assert.equal(serializeFluxRuleTransferText([]), "");
});

test("flux-panel text parser enforces limits and returns per-line valid and invalid results", () => {
  assert.equal(parseFluxRuleTransferText("   \n\n ").ok, false);
  assert.equal(parseFluxRuleTransferText(Array(501).fill("1.1.1.1:80|Rule|10001").join("\n")).ok, false);
  assert.equal(parseFluxRuleTransferText("x".repeat(5 * 1024 * 1024 + 1)).ok, false);

  const mixed = parseFluxRuleTransferText([
    "1.1.1.1:80|Good One|10001",
    "",
    "bad-line-without-pipe",
    "[2001:db8::1]:443|Good V6",
    "2.2.2.2:80|Bad Port|99999",
  ].join("\n"));

  assert.equal(mixed.ok, true);
  if (!mixed.ok) return;
  assert.equal(mixed.items.length, 4);
  assert.equal(mixed.validEntries.length, 2);
  assert.equal(mixed.invalidEntries.length, 2);
  assert.deepEqual(mixed.validEntries.map((entry) => entry.lineNumber), [1, 4]);
  assert.deepEqual(mixed.invalidEntries.map((entry) => entry.lineNumber), [3, 5]);
});

test("parseRuleTransferFile formats localized validation errors in both zh-CN and en without leaking Chinese", async () => {
  const { getLanguagePreference, initializeLanguage, setLanguagePreference } = await import("../i18n");
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    const zhBadTarget = parseRuleTransferFile(transferFile({ ...validRule(), targetIp: "bad host" }));
    assert.equal(zhBadTarget.ok, false);
    assert.equal(zhBadTarget.ok ? "" : zhBadTarget.error, "第 1 条规则字段 targetIp：地址格式不正确");

    setLanguagePreference("en");
    await initializeLanguage();
    const enBadTarget = parseRuleTransferFile(transferFile({ ...validRule(), targetIp: "bad host" }));
    assert.equal(enBadTarget.ok, false);
    assert.equal(enBadTarget.ok ? "" : enBadTarget.error, "Rule 1 field targetIp: Invalid address format");
    assert.equal(/\p{Script=Han}/u.test(enBadTarget.ok ? "" : enBadTarget.error), false);

    const enBadBool = parseRuleTransferFile(transferFile({ ...validRule(), tcpFastOpen: "false" }));
    assert.equal(enBadBool.ok, false);
    assert.match(enBadBool.ok ? "" : enBadBool.error, /^Rule 1 field tcpFastOpen:/);
    assert.equal(/\p{Script=Han}/u.test(enBadBool.ok ? "" : enBadBool.error), false);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});
