import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatEffectivePortRange,
  getHostPortPolicyView,
  hostPrimaryIp,
  isPortInHostPolicy,
  parseValidPortRange,
  validatePortRangeInputs,
} from "./portRange";

test("hostPrimaryIp prefers entryIp, ipv4, non-unknown ip, then ipv6", () => {
  assert.equal(hostPrimaryIp({ entryIp: "1.1.1.1", ipv4: "2.2.2.2" }), "1.1.1.1");
  assert.equal(hostPrimaryIp({ ipv4: "2.2.2.2", ip: "3.3.3.3" }), "2.2.2.2");
  assert.equal(hostPrimaryIp({ ip: "3.3.3.3", ipv6: "2001:db8::1" }), "3.3.3.3");
  assert.equal(hostPrimaryIp({ ip: "unknown", ipv6: "2001:db8::1" }), "2001:db8::1");
  assert.equal(hostPrimaryIp({ ip: "unknown" }), "-");
});

test("parseValidPortRange accepts valid 1-65535 intervals and rejects invalid bounds", () => {
  assert.deepEqual(parseValidPortRange(10000, 20000), { start: 10000, end: 20000 });
  assert.deepEqual(parseValidPortRange("443", "443"), { start: 443, end: 443 });
  assert.equal(parseValidPortRange(20000, 10000), null);
  assert.equal(parseValidPortRange(0, 100), null);
  assert.equal(parseValidPortRange(1, 65536), null);
  assert.equal(parseValidPortRange("", 100), null);
  assert.equal(parseValidPortRange(null, null), null);
});

test("formatEffectivePortRange intersects resource range with entry host ranges", () => {
  assert.equal(
    formatEffectivePortRange(
      { portRangeStart: 10000, portRangeEnd: 30000 },
      [{ portRangeStart: 20000, portRangeEnd: 25000 }],
    ),
    "20000-25000",
  );
  assert.equal(
    formatEffectivePortRange(
      { portRangeStart: 12000, portRangeEnd: 18000 },
      [{ portRangeStart: 10000, portRangeEnd: 20000 }, { portRangeStart: null, portRangeEnd: null }],
    ),
    "12000-18000",
  );
  assert.equal(
    formatEffectivePortRange(
      { portRangeStart: null, portRangeEnd: null },
      [
        { portRangeStart: 10000, portRangeEnd: 30000 },
        { portRangeStart: 20000, portRangeEnd: 25000 },
      ],
    ),
    "20000-25000",
  );
  assert.equal(
    formatEffectivePortRange(
      { portRangeStart: null, portRangeEnd: null },
      [{ portRangeStart: null, portRangeEnd: null }],
    ),
    "不限制",
  );
});

test("validatePortRangeInputs handles blank, valid, half-filled, non-integer, and inverted inputs", () => {
  assert.deepEqual(validatePortRangeInputs("", ""), { ok: true, start: null, end: null });
  assert.deepEqual(validatePortRangeInputs("10000", "20000"), { ok: true, start: 10000, end: 20000 });
  assert.equal(validatePortRangeInputs("10000", "").ok, false);
  assert.equal(validatePortRangeInputs("", "20000").ok, false);
  assert.equal(validatePortRangeInputs("100.5", "200").ok, false);
  assert.equal(validatePortRangeInputs("0", "200").ok, false);
  assert.equal(validatePortRangeInputs("1", "70000").ok, false);
  assert.equal(validatePortRangeInputs("30000", "20000").ok, false);
});

test("getHostPortPolicyView and isPortInHostPolicy enforce host range and allowlist", () => {
  const unrestricted = getHostPortPolicyView({});
  assert.equal(unrestricted.restricted, false);
  assert.equal(unrestricted.rangeText, null);
  assert.equal(isPortInHostPolicy(5201, unrestricted), true);

  const policy = getHostPortPolicyView({ portRangeStart: 20000, portRangeEnd: 25000, portAllowlist: "443, 8443" });
  assert.equal(policy.restricted, true);
  assert.equal(policy.rangeText, "20000-25000 + 443,8443");
  assert.equal(isPortInHostPolicy(22000, policy), true);
  assert.equal(isPortInHostPolicy(443, policy), true);
  assert.equal(isPortInHostPolicy(5201, policy), false);
});
