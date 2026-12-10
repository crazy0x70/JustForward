/**
 * Agent <-> 面板 通讯加密模块（AES-256-CTR + HMAC-SHA256，Encrypt-then-MAC）
 */
import crypto from "crypto";
import { performance } from "node:perf_hooks";
import { panelCryptoNowMs } from "./panelClock";
import { consumeAgentAuthChallenge, validateAgentAuthChallenge } from "./agentAuthChallenge";

const KEY_SALT_ENC = "justforward-agent-v1";
const KEY_SALT_MAC = "justforward-agent-mac";
const KEY_SALT_AUTH = "justforward-agent-auth";
const KEY_SALT_AUTH_ID = "justforward-agent-auth-id";
const IV_LEN = 16;
const REPLAY_WINDOW_MS = 5 * 60 * 1000;
const REPLAY_CACHE_CLEANUP_INTERVAL_MS = 10 * 1000;
const REPLAY_CACHE_TTL_MS = 2 * REPLAY_WINDOW_MS + REPLAY_CACHE_CLEANUP_INTERVAL_MS;
const REPLAY_CACHE_MAX_ENTRIES = 100_000;
const DERIVED_KEY_CACHE_LIMIT = 4096;

const seenEnvelopeMacs = new Map<string, number>();
const seenAuthProofs = new Map<string, number>();
const replayCacheCleanupAt = new WeakMap<Map<string, number>, number>();
const derivedKeyCache = new Map<string, { enc: Buffer; mac: Buffer; auth: Buffer; fingerprint: string }>();
const candidateFingerprintMaps = new WeakMap<string[], Map<string, string>>();
let replayCacheCleanupSweeps = 0;

const HEX_IV_RE = /^[a-f0-9]{32}$/i;
const NON_HEX_RE = /[^a-f0-9]/i;
const HEX_MAC_RE = /^[a-f0-9]{64}$/i;
const V1_MAC_PREFIX = Buffer.from("v1");

export interface EncryptedEnvelope {
  v: number;
  iv: string;
  ct: string;
  mac: string;
  ts: number;
}

function derivedKeys(token: string) {
  const cached = derivedKeyCache.get(token);
  if (cached) return cached;
  if (derivedKeyCache.size >= DERIVED_KEY_CACHE_LIMIT) derivedKeyCache.clear();
  const sha = (salt: string) => crypto.createHash("sha256").update(`${token}|${salt}`);
  const keys = {
    enc: sha(KEY_SALT_ENC).digest(),
    mac: sha(KEY_SALT_MAC).digest(),
    auth: sha(KEY_SALT_AUTH).digest(),
    fingerprint: sha(KEY_SALT_AUTH_ID).digest("hex").slice(0, 32),
  };
  derivedKeyCache.set(token, keys);
  return keys;
}

const isEvenHex = (value: unknown): value is string => typeof value === "string" && (value.length & 1) === 0 && !NON_HEX_RE.test(value);
export const agentTokenFingerprint = (token: string): string => derivedKeys(token).fingerprint;

export function findTokenByFingerprint(candidateTokens: string[], fingerprint: string): string | undefined {
  if (candidateTokens.length <= 4) {
    return candidateTokens.find((token) => agentTokenFingerprint(token) === fingerprint);
  }
  let map = candidateFingerprintMaps.get(candidateTokens);
  if (!map) {
    map = new Map<string, string>();
    for (const token of candidateTokens) {
      const fp = agentTokenFingerprint(token);
      if (!map.has(fp)) map.set(fp, token);
    }
    candidateFingerprintMaps.set(candidateTokens, map);
  }
  return map.get(fingerprint);
}

export function isEncryptedEnvelope(body: any): body is EncryptedEnvelope {
  return Boolean(
    body && typeof body === "object" && body.v === 1
    && typeof body.iv === "string" && HEX_IV_RE.test(body.iv)
    && isEvenHex(body.ct)
    && typeof body.mac === "string" && HEX_MAC_RE.test(body.mac)
    && typeof body.ts === "number" && Number.isSafeInteger(body.ts) && body.ts >= 0,
  );
}

function sweepExpired(cache: Map<string, number>, now: number) {
  for (const [key, expiresAt] of cache) {
    if (expiresAt <= now) cache.delete(key);
  }
}

function cleanupReplayCache(cache: Map<string, number>, now: number) {
  if (now < (replayCacheCleanupAt.get(cache) || 0)) return;
  replayCacheCleanupAt.set(cache, now + REPLAY_CACHE_CLEANUP_INTERVAL_MS);
  replayCacheCleanupSweeps += 1;
  sweepExpired(cache, now);
}

function rememberOnce(cache: Map<string, number>, key: string, errorMessage: string, now = performance.now()) {
  const existingExpiry = cache.get(key) || 0;
  if (existingExpiry > now) throw new Error(errorMessage);
  if (existingExpiry > 0) cache.delete(key);
  cleanupReplayCache(cache, now);
  if (cache.size >= REPLAY_CACHE_MAX_ENTRIES) {
    sweepExpired(cache, now);
    while (cache.size >= REPLAY_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }
  cache.set(key, now + REPLAY_CACHE_TTL_MS);
}

export function getAgentCryptoCacheStats() {
  return {
    envelopeReplayEntries: seenEnvelopeMacs.size,
    authReplayEntries: seenAuthProofs.size,
    derivedKeyEntries: derivedKeyCache.size,
    replayCleanupSweeps: replayCacheCleanupSweeps,
  };
}

export function resetAgentCryptoCaches() {
  seenEnvelopeMacs.clear();
  seenAuthProofs.clear();
  derivedKeyCache.clear();
  replayCacheCleanupAt.set(seenEnvelopeMacs, 0);
  replayCacheCleanupAt.set(seenAuthProofs, 0);
  replayCacheCleanupSweeps = 0;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  try {
    const left = Buffer.from(a, "hex");
    const right = Buffer.from(b, "hex");
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function hashBodyInput(bodyText: string | Buffer): string {
  const hash = crypto.createHash("sha256");
  if (Buffer.isBuffer(bodyText)) hash.update(bodyText);
  else hash.update(bodyText || "", "utf8");
  return hash.digest("hex");
}

function signProofWithVersion(version: "v1" | "v2", token: string, method: string, path: string, bodyText: string | Buffer, factor: string, nonce: string): string {
  const payload = [version, method.toUpperCase(), path, factor, nonce, hashBodyInput(bodyText)].join("\n");
  return crypto.createHmac("sha256", derivedKeys(token).auth).update(payload).digest("hex");
}

export function signAgentAuthProof(input: { token: string; method: string; path: string; bodyText?: string | Buffer; ts: number; nonce: string }): string {
  return signProofWithVersion("v1", input.token, input.method, input.path, input.bodyText || "", String(input.ts), input.nonce);
}

export function signAgentChallengeAuthProof(input: { token: string; method: string; path: string; bodyText?: string | Buffer; challenge: string; nonce: string }) {
  return signProofWithVersion("v2", input.token, input.method, input.path, input.bodyText || "", input.challenge, input.nonce);
}

export function parseAgentAuthProof(raw: string | undefined | null) {
  const value = String(raw || "").trim();
  const legacy = /^v1\.([a-f0-9]{32})\.(\d{10,})\.([a-f0-9]{16,64})\.([a-f0-9]{64})$/i.exec(value);
  if (legacy) {
    return { version: "v1" as const, fingerprint: legacy[1].toLowerCase(), ts: Number(legacy[2]), nonce: legacy[3].toLowerCase(), sig: legacy[4].toLowerCase() };
  }
  const challenge = /^v2\.([a-f0-9]{32})\.([A-Za-z0-9_-]{80,100})\.([a-f0-9]{16,64})\.([a-f0-9]{64})$/.exec(value);
  return challenge
    ? { version: "v2" as const, fingerprint: challenge[1].toLowerCase(), challenge: challenge[2], nonce: challenge[3].toLowerCase(), sig: challenge[4].toLowerCase() }
    : null;
}

export function rememberEncryptedEnvelope(envelope: EncryptedEnvelope, nowMs?: number) {
  const canonicalMac = String(envelope.mac || "").trim().toLowerCase();
  if (!HEX_MAC_RE.test(canonicalMac)) throw new Error("Invalid MAC format");
  rememberOnce(seenEnvelopeMacs, canonicalMac, "Encrypted request replay detected", nowMs);
}

export function verifyAgentAuthProof(input: { raw: string; candidateTokens: string[]; method: string; path: string; bodyText?: string | Buffer }): string | null {
  return verifyAgentAuthProofDetails(input)?.token || null;
}

export function verifyAgentAuthProofDetails(input: {
  raw: string;
  candidateTokens: string[];
  method: string;
  path: string;
  bodyText?: string | Buffer;
  nowMs?: number;
}): { token: string; version: "v1" | "v2" } | null {
  const proof = parseAgentAuthProof(input.raw);
  if (!proof) return null;
  const nowMs = input.nowMs ?? panelCryptoNowMs();
  if (proof.version === "v1" && (!Number.isFinite(proof.ts) || Math.abs(nowMs - proof.ts) > REPLAY_WINDOW_MS)) return null;
  if (proof.version === "v2" && !validateAgentAuthChallenge(proof.challenge)) return null;

  const token = findTokenByFingerprint(input.candidateTokens, proof.fingerprint);
  if (!token) return null;
  const factor = proof.version === "v1" ? String(proof.ts) : proof.challenge;
  const expected = signProofWithVersion(proof.version, token, input.method, input.path, input.bodyText || "", factor, proof.nonce);
  if (!timingSafeEqualHex(expected, proof.sig)) return null;
  if (proof.version === "v2") {
    if (!consumeAgentAuthChallenge(proof.challenge)) return null;
  } else {
    rememberOnce(seenAuthProofs, `${proof.fingerprint}:${proof.ts}:${proof.nonce}:${proof.sig}`, "Agent auth replay detected");
  }
  return { token, version: proof.version };
}

function computeEnvelopeMac(keyMac: Buffer, iv: Buffer, ct: Buffer, ts: number): Buffer {
  const tsBuf = Buffer.allocUnsafe(8);
  tsBuf.writeBigUInt64BE(BigInt(ts));
  return crypto.createHmac("sha256", keyMac).update(V1_MAC_PREFIX).update(iv).update(ct).update(tsBuf).digest();
}

const finishStreamCipher = (head: Buffer, tail: Buffer): Buffer => (tail.length === 0 ? head : Buffer.concat([head, tail]));

export function encryptPayload(payload: any, token: string, options: { timestampMs?: number } = {}): EncryptedEnvelope {
  const keys = derivedKeys(token);
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv("aes-256-ctr", keys.enc, iv);
  const ct = finishStreamCipher(cipher.update(Buffer.from(JSON.stringify(payload), "utf8")), cipher.final());
  const ts = options.timestampMs ?? panelCryptoNowMs();
  return { v: 1, iv: iv.toString("hex"), ct: ct.toString("hex"), mac: computeEnvelopeMac(keys.mac, iv, ct, ts).toString("hex"), ts };
}

export function decryptPayload(
  envelope: EncryptedEnvelope,
  token: string,
  options: { rememberReplay?: boolean; validateTimestamp?: boolean; nowMs?: number; skipEnvelopeValidation?: boolean } = {},
): any {
  if (!options.skipEnvelopeValidation) {
    if (typeof envelope.iv !== "string" || !HEX_IV_RE.test(envelope.iv)) throw new Error("Invalid IV format");
    if (!isEvenHex(envelope.ct)) throw new Error("Invalid ciphertext format");
    if (typeof envelope.mac !== "string" || !HEX_MAC_RE.test(envelope.mac)) throw new Error("Invalid MAC format");
  }
  const keys = derivedKeys(token);
  const iv = Buffer.from(envelope.iv, "hex");
  const ct = Buffer.from(envelope.ct, "hex");
  const macReceived = Buffer.from(envelope.mac, "hex");
  if (iv.length !== IV_LEN) throw new Error("Invalid IV length");

  const nowMs = options.nowMs ?? panelCryptoNowMs();
  if (options.validateTimestamp !== false && Math.abs(nowMs - envelope.ts) > REPLAY_WINDOW_MS) {
    throw new Error("Request timestamp out of window (replay protection)");
  }

  const macExpected = computeEnvelopeMac(keys.mac, iv, ct, envelope.ts);
  if (macExpected.length !== macReceived.length || !crypto.timingSafeEqual(macExpected, macReceived)) {
    throw new Error("MAC verification failed");
  }
  if (options.rememberReplay !== false) {
    rememberOnce(seenEnvelopeMacs, macExpected.toString("hex"), "Encrypted request replay detected");
  }

  const decipher = crypto.createDecipheriv("aes-256-ctr", keys.enc, iv);
  return JSON.parse(finishStreamCipher(decipher.update(ct), decipher.final()).toString("utf8"));
}

export function decryptPayloadWithCandidates(
  envelope: EncryptedEnvelope,
  tokens: string[],
  options: { validateTimestamp?: boolean; nowMs?: number; skipEnvelopeValidation?: boolean } = {},
) {
  let lastError: Error | null = null;
  for (const token of tokens) {
    try {
      return { token, payload: decryptPayload(envelope, token, { ...options, rememberReplay: false }) };
    } catch (error: any) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError || new Error("No token candidates available");
}
