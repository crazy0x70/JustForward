/**
 * In-process authentication attempt limits for password login flows.
 */

import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";
import { normalizeClientIp } from "./trustProxy";

export type AuthRateLimitState = {
  limited: boolean;
  retryAfterSeconds: number;
};

type FailureEntry = { count: number; lastFailAt: number };

export const LOGIN_FAIL_WINDOW_MS = 30 * 60 * 1000;
export const LOGIN_BLOCK_MS = 15 * 60 * 1000;
export const LOGIN_BLOCK_THRESHOLD_PER_ACCOUNT = 8;
export const LOGIN_BLOCK_THRESHOLD_PER_IP = 40;

const loginFailStore = new Map<string, FailureEntry>();
const loginAccountFailStore = new Map<string, FailureEntry>();
const loginIpFailStore = new Map<string, FailureEntry>();
const AUTH_RATE_LIMIT_MAX_KEYS = 50_000;

function normalizeUsername(username: string) {
  return String(username || "").trim().toLowerCase();
}

export function getAuthAttemptKey(ip: string, username: string) {
  return `${normalizeClientIp(ip)}:${normalizeUsername(username)}`;
}

function activeFailureEntry(store: Map<string, FailureEntry>, key: string, now = Date.now()) {
  const entry = store.get(key);
  if (!entry) return null;
  if (now - entry.lastFailAt < LOGIN_FAIL_WINDOW_MS) return entry;
  store.delete(key);
  return null;
}

function recordFailure(store: Map<string, FailureEntry>, key: string, now = Date.now()) {
  const entry = activeFailureEntry(store, key, now);
  if (entry) {
    entry.count += 1;
    entry.lastFailAt = now;
    setBoundedMapValue(store, key, entry, AUTH_RATE_LIMIT_MAX_KEYS);
  } else {
    setBoundedMapValue(store, key, { count: 1, lastFailAt: now }, AUTH_RATE_LIMIT_MAX_KEYS);
  }
}

/** Record an authentication failure for pair, account, and IP scopes. */
export function recordAuthFailure(ip: string, username: string, now = Date.now()) {
  recordFailure(loginFailStore, getAuthAttemptKey(ip, username), now);
  recordFailure(loginAccountFailStore, normalizeUsername(username), now);
  recordFailure(loginIpFailStore, normalizeClientIp(ip), now);
}

/** Password failures remain scoped to the source IP to avoid account lockout DoS. */
export function recordPasswordFailure(ip: string, username: string, now = Date.now()) {
  recordFailure(loginFailStore, getAuthAttemptKey(ip, username), now);
  recordFailure(loginIpFailStore, normalizeClientIp(ip), now);
}

/** Return the block state for the password login endpoint. */
export function authRateLimitState(ip: string, username: string, now = Date.now()): AuthRateLimitState {
  const checks = [
    { entry: activeFailureEntry(loginFailStore, getAuthAttemptKey(ip, username), now), threshold: LOGIN_BLOCK_THRESHOLD_PER_ACCOUNT },
    { entry: activeFailureEntry(loginAccountFailStore, normalizeUsername(username), now), threshold: LOGIN_BLOCK_THRESHOLD_PER_ACCOUNT },
    { entry: activeFailureEntry(loginIpFailStore, normalizeClientIp(ip), now), threshold: LOGIN_BLOCK_THRESHOLD_PER_IP },
  ];
  for (const check of checks) {
    const entry = check.entry;
    if (!entry || entry.count < check.threshold) continue;
    const retryAt = entry.lastFailAt + LOGIN_BLOCK_MS;
    if (retryAt > now) {
      return {
        limited: true,
        retryAfterSeconds: Math.max(1, Math.ceil((retryAt - now) / 1000)),
      };
    }
  }
  return { limited: false, retryAfterSeconds: 0 };
}

/** Clear the target account's failures after a successful authentication. */
export function clearAuthAccountFailures(ip: string, username: string) {
  loginFailStore.delete(getAuthAttemptKey(ip, username));
  loginAccountFailStore.delete(normalizeUsername(username));
}

export function pruneAuthRateLimitState(now = Date.now()) {
  const failureExpired = (entry: FailureEntry) => now - entry.lastFailAt >= LOGIN_FAIL_WINDOW_MS;
  pruneMapEntries(loginFailStore, failureExpired);
  pruneMapEntries(loginAccountFailStore, failureExpired);
  pruneMapEntries(loginIpFailStore, failureExpired);
}

/** Test-only reset hook; no production code calls this. */
export function clearAuthRateLimitStateForTests() {
  loginFailStore.clear();
  loginAccountFailStore.clear();
  loginIpFailStore.clear();
}

export function authRateLimitStoreSizesForTests() {
  return {
    failures: loginFailStore.size + loginAccountFailStore.size + loginIpFailStore.size,
  };
}

const authRateLimitCleanupTimer = setInterval(() => pruneAuthRateLimitState(), 5 * 60 * 1000);
authRateLimitCleanupTimer.unref?.();
