import assert from "node:assert/strict";
import test from "node:test";
import {
  combineHostPortPolicyWithRange,
  combinePortPolicies,
  isPortAllowedByPolicy,
  normalizePortRange,
  pickAvailablePort,
  portPolicyFrom,
  type PortPolicy,
} from "./portPolicy";

test("an identical preferred host range keeps extra allowlist ports", () => {
  const host = {
    portRangeStart: 22600,
    portRangeEnd: 22600,
    portAllowlist: "23001",
  };
  const effective = combineHostPortPolicyWithRange(host, 22600, 22600);

  assert.equal(isPortAllowedByPolicy(22600, effective), true);
  assert.equal(isPortAllowedByPolicy(23001, effective), true);
  assert.equal(isPortAllowedByPolicy(23002, effective), false);
});

test("a narrower preferred range still restricts host extra ports", () => {
  const host = {
    portRangeStart: 22600,
    portRangeEnd: 22699,
    portAllowlist: "23001",
  };
  const effective = combineHostPortPolicyWithRange(host, 22600, 22650);

  assert.equal(isPortAllowedByPolicy(22650, effective), true);
  assert.equal(isPortAllowedByPolicy(22651, effective), false);
  assert.equal(isPortAllowedByPolicy(23001, effective), false);
});

test("disjoint subscription port ranges do not authorize the gap", () => {
  const plan = portPolicyFrom({
    portRanges: [
      { start: 10000, end: 10002 },
      { start: 10010, end: 10012 },
    ],
  });

  assert.equal(isPortAllowedByPolicy(10000, plan), true);
  assert.equal(isPortAllowedByPolicy(10011, plan), true);
  assert.equal(isPortAllowedByPolicy(10006, plan), false);

  const host = portPolicyFrom({ portRangeStart: 10001, portRangeEnd: 10011 });
  const effective = combinePortPolicies(host, plan);
  assert.equal(isPortAllowedByPolicy(10001, effective), true);
  assert.equal(isPortAllowedByPolicy(10006, effective), false);
  assert.equal(isPortAllowedByPolicy(10010, effective), true);

  const selected = pickAvailablePort(effective, new Set([10001, 10010]), { start: 10000, end: 10020 });
  assert.equal(selected, 10002);
});

test("combining policies preserves sparse ports across the full port domain", () => {
  const sparsePorts = Array.from({ length: 32768 }, (_, index) => index * 2 + 1);
  const sparse = portPolicyFrom({ portAllowlist: sparsePorts.join(",") });
  const fullRange = portPolicyFrom({ portRangeStart: 1, portRangeEnd: 65535 });
  const effective = combinePortPolicies(fullRange, sparse);

  assert.equal(effective.allowlist.length, sparsePorts.length);
  for (let port = 1; port <= 65535; port += 1) {
    assert.equal(isPortAllowedByPolicy(port, effective), port % 2 === 1, `unexpected policy result for ${port}`);
  }
});

test("combining policies keeps disjoint intersections compact", () => {
  const left = portPolicyFrom({
    portRanges: [
      { start: 1000, end: 2000 },
      { start: 10000, end: 20000 },
    ],
  });
  const right = portPolicyFrom({
    portRanges: [
      { start: 1500, end: 2500 },
      { start: 15000, end: 25000 },
    ],
  });

  const effective = combinePortPolicies(left, right);
  assert.deepEqual(effective, {
    rangeStart: 15000,
    rangeEnd: 20000,
    allowlist: [],
    ranges: [{ start: 1500, end: 2000 }],
  });
});

test("manually constructed unsorted policies retain lookup semantics", () => {
  const policy = {
    rangeStart: null,
    rangeEnd: null,
    allowlist: [6000, 1000],
    ranges: [
      { start: 9000, end: 9010 },
      { start: 2000, end: 2010 },
    ],
  };

  assert.equal(isPortAllowedByPolicy(1000, policy), true);
  assert.equal(isPortAllowedByPolicy(2005, policy), true);
  assert.equal(isPortAllowedByPolicy(5000, policy), false);
});

test("deny-all remains absorbing when policies are combined", () => {
  const denyAll = {
    rangeStart: 1000,
    rangeEnd: 2000,
    allowlist: [3000],
    denyAll: true,
  };
  const effective = combinePortPolicies(portPolicyFrom(null), denyAll);

  assert.equal(effective.denyAll, true);
  assert.equal(isPortAllowedByPolicy(1500, effective), false);
  assert.equal(isPortAllowedByPolicy(3000, effective), false);
});

test("interval intersection matches direct policy evaluation", () => {
  const policies: PortPolicy[] = [
    {
      rangeStart: -10,
      rangeEnd: 5000.5,
      allowlist: [65000, 12345],
      ranges: [{ start: 30000, end: 40000 }],
    },
    {
      rangeStart: 2500.25,
      rangeEnd: 35000.75,
      allowlist: [65000],
      ranges: [{ start: 12000, end: 13000 }, { start: 4500, end: 5500 }],
    },
    {
      rangeStart: null,
      rangeEnd: null,
      allowlist: [65000, 12345],
      ranges: [{ start: 1000, end: 32000 }],
    },
  ];
  const directAllows = (port: number, policy: PortPolicy) => !policy.denyAll && (
    (policy.rangeStart !== null && policy.rangeEnd !== null && port >= policy.rangeStart && port <= policy.rangeEnd)
    || (policy.ranges || []).some((range) => port >= range.start && port <= range.end)
    || policy.allowlist.includes(port)
  );
  const effective = combinePortPolicies(...policies);

  for (let port = 1; port <= 65535; port += 1) {
    assert.equal(
      isPortAllowedByPolicy(port, effective),
      policies.every((policy) => directAllows(port, policy)),
      `intersection differs at port ${port}`,
    );
  }
});

test("pickAvailablePort defaults to sequential lowest-free allocation and supports explicit non-sequential mode", () => {
  const restricted = portPolicyFrom({ portRangeStart: 20000, portRangeEnd: 20010, portAllowlist: "19000,25000" });
  const used = new Set([19000, 20000, 20001]);
  assert.equal(pickAvailablePort(restricted, used, { start: 10000, end: 65535 }), 20002);
  assert.equal(pickAvailablePort(restricted, used, { start: 10000, end: 65535 }, { sequential: true }), 20002);

  const unrestricted = portPolicyFrom(null);
  assert.equal(pickAvailablePort(unrestricted, new Set([10000, 10001]), { start: 10000, end: 65535 }), 10002);
  assert.equal(pickAvailablePort(unrestricted, new Set([10000, 10001]), { start: 10000, end: 65535 }, { sequential: true }), 10002);

  const nonSequential = pickAvailablePort(restricted, used, { start: 10000, end: 65535 }, { sequential: false });
  assert.ok(nonSequential !== null && !used.has(nonSequential) && isPortAllowedByPolicy(nonSequential, restricted));

  // Verify non-sequential sampling across an unrestricted range does not stick on 10000.
  const sampled = new Set<number>();
  for (let i = 0; i < 8; i++) {
    const p = pickAvailablePort(unrestricted, new Set<number>(), { start: 10000, end: 65535 }, { sequential: false });
    assert.ok(p !== null && p >= 10000 && p <= 65535);
    sampled.add(p);
  }
  assert.ok(sampled.size >= 2, "non-sequential port allocation must not stick on a single port like 10000");
});

test("normalizePortRange validates blank, valid, half-filled, out-of-range, and inverted ranges", () => {
  assert.deepEqual(normalizePortRange(null, null), { portRangeStart: null, portRangeEnd: null });
  assert.deepEqual(normalizePortRange(undefined, undefined), { portRangeStart: null, portRangeEnd: null });
  assert.deepEqual(normalizePortRange(10000, 20000), { portRangeStart: 10000, portRangeEnd: 20000 });
  assert.deepEqual(normalizePortRange(15000, 15000), { portRangeStart: 15000, portRangeEnd: 15000 });
  assert.throws(() => normalizePortRange(10000, null), /同时填写/);
  assert.throws(() => normalizePortRange(null, 20000), /同时填写/);
  assert.throws(() => normalizePortRange(0, 100), /1-65535/);
  assert.throws(() => normalizePortRange(1, 65536), /1-65535/);
  assert.throws(() => normalizePortRange(100.5, 200), /1-65535/);
  assert.throws(() => normalizePortRange(20000, 10000), /不能大于/);
});
