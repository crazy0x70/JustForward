import assert from "node:assert/strict";
import test from "node:test";
import {
  authRateLimitState,
  authRateLimitStoreSizesForTests,
  clearAuthAccountFailures,
  clearAuthRateLimitStateForTests,
  recordAuthFailure,
  recordPasswordFailure,
  pruneAuthRateLimitState,
} from "./authRateLimit";

test.afterEach(() => {
  clearAuthRateLimitStateForTests();
});

test("authentication failures normalize usernames and clear after login", () => {
  const ip = "203.0.113.10";
  const username = "Admin@Example.com";
  const now = 1_800_000_000_000;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    recordAuthFailure(ip, username, now + attempt);
  }

  const limited = authRateLimitState(ip, username, now + 8);
  assert.equal(limited.limited, true);
  assert.ok(limited.retryAfterSeconds > 0);
  assert.equal(authRateLimitState(ip, "admin@example.com", now + 8).limited, true);

  clearAuthAccountFailures(ip, username);
  assert.equal(authRateLimitState(ip, username, now + 8).limited, false);
});

test("password failures do not create a cross-IP account lock", () => {
  const username = "user@example.com";
  const now = 1_800_000_100_000;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    recordPasswordFailure("203.0.113.20", username, now + attempt);
  }

  assert.equal(authRateLimitState("203.0.113.20", username, now + 8).limited, true);
  assert.equal(authRateLimitState("203.0.113.21", username, now + 8).limited, false);
});

test("periodic maintenance removes expired failure keys", () => {
  const now = 1_800_000_000_000;
  recordPasswordFailure("192.0.2.1", "expired-user", now);
  assert.ok(authRateLimitStoreSizesForTests().failures > 0);

  pruneAuthRateLimitState(now + 31 * 60 * 1000);
  assert.deepEqual(authRateLimitStoreSizesForTests(), { failures: 0 });
});

test("IPv4-mapped IPv6 and plain IPv4 share auth rate-limit buckets", () => {
  const mappedIp = "::ffff:203.0.113.10";
  const plainIp = "203.0.113.10";
  const username = "mapped-user@example.com";
  const now = 1_800_000_300_000;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    recordPasswordFailure(mappedIp, username, now + attempt);
  }
  for (let attempt = 4; attempt < 8; attempt += 1) {
    recordPasswordFailure(plainIp, username, now + attempt);
  }

  assert.equal(authRateLimitState(plainIp, username, now + 8).limited, true);
  assert.equal(authRateLimitState(mappedIp, username, now + 8).limited, true);
  assert.equal(authRateLimitState("::FFFF:203.0.113.10", username, now + 8).limited, true);

  clearAuthAccountFailures(plainIp, username);
  assert.equal(authRateLimitState(mappedIp, username, now + 8).limited, false);
});
