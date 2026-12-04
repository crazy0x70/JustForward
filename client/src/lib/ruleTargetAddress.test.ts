import assert from "node:assert/strict";
import test from "node:test";
import {
  formatAddressWithPort,
  isValidRuleTargetHost,
  splitRuleTargetLine,
} from "./ruleTargetAddress";

test("formatAddressWithPort brackets bare IPv6 without double-bracketing", () => {
  assert.equal(formatAddressWithPort("192.168.1.1", 443), "192.168.1.1:443");
  assert.equal(formatAddressWithPort("example.com", 8080), "example.com:8080");
  assert.equal(formatAddressWithPort("2001:db8::1", 443), "[2001:db8::1]:443");
  assert.equal(formatAddressWithPort("[2001:db8::1]", 443), "[2001:db8::1]:443");
  assert.equal(formatAddressWithPort("", 443), "");
});

test("splitRuleTargetLine parses IPv4, domains, and bracketed IPv6", () => {
  assert.deepEqual(splitRuleTargetLine("1.2.3.4:443"), { targetIp: "1.2.3.4", targetPort: 443 });
  assert.deepEqual(splitRuleTargetLine("api.example.com:8443"), { targetIp: "api.example.com", targetPort: 8443 });
  assert.deepEqual(splitRuleTargetLine("[2001:db8::1]:443"), { targetIp: "2001:db8::1", targetPort: 443 });
  assert.equal(splitRuleTargetLine("   "), null);
});

test("splitRuleTargetLine rejects unbracketed IPv6 and malformed ports instead of misparsing", () => {
  for (const badIpv6 of ["2001:db8::1", "2001:db8::1:443", "fe80::1:80", "[2001:db8::1]", "[] :443"]) {
    const result = splitRuleTargetLine(badIpv6);
    assert.ok(result && "error" in result, `expected error for ${badIpv6}`);
    assert.match(result.error, /IPv6/);
  }
  for (const badPort of ["1.2.3.4:abc", "[2001:db8::1]:443.5", "example.com:0x50"]) {
    const result = splitRuleTargetLine(badPort);
    assert.ok(result && "error" in result, `expected error for ${badPort}`);
    assert.match(result.error, /端口/);
  }
});

test("isValidRuleTargetHost validates hostnames, IPv4, and IPv6 literals", () => {
  assert.equal(isValidRuleTargetHost("example.com"), true);
  assert.equal(isValidRuleTargetHost("192.168.1.1"), true);
  assert.equal(isValidRuleTargetHost("2001:db8::1"), true);
  assert.equal(isValidRuleTargetHost(""), false);
  assert.equal(isValidRuleTargetHost("bad host"), false);
});
