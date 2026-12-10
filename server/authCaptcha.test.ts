import assert from "node:assert/strict";
import test from "node:test";
import {
  AuthCaptchaService,
  CaptchaRefreshRateLimitError,
  LOGIN_CAPTCHA_FAILURE_THRESHOLD,
} from "./authCaptcha";
import { normalizeAuthCaptchaProvider } from "../shared/authCaptcha";
import { generateWordClickCaptcha } from "./localCaptchaGenerator";

function createService(overrides: ConstructorParameters<typeof AuthCaptchaService>[0] = {}) {
  return new AuthCaptchaService({
    challengeTtlMs: 5_000,
    requirementTtlMs: 10_000,
    failureThreshold: 3,
    refreshWindowMs: 1_000,
    refreshMaxPerWindow: 4,
    ...overrides,
  });
}

test("default login captcha threshold requires captcha on every login", () => {
  assert.equal(LOGIN_CAPTCHA_FAILURE_THRESHOLD, 0);
  const service = new AuthCaptchaService();
  assert.equal(service.requiresLoginCaptcha("203.0.113.1", "admin"), true);
});

test("normalizeAuthCaptchaProvider maps local provider names and falls back to random", () => {
  assert.equal(normalizeAuthCaptchaProvider("SLIDER"), "slider");
  assert.equal(normalizeAuthCaptchaProvider("WORD_IMAGE_CLICK"), "word_click");
  assert.equal(normalizeAuthCaptchaProvider("ROTATE"), "rotate");
  assert.equal(normalizeAuthCaptchaProvider("CONCAT"), "concat");
  assert.equal(normalizeAuthCaptchaProvider("RANDOM"), "random");
  assert.equal(normalizeAuthCaptchaProvider("cap"), "random");
  assert.equal(normalizeAuthCaptchaProvider("image"), "random");
});

test("supports all 4 self-hosted local captcha modes with single-use & IP binding", async () => {
  const service = createService({ refreshMaxPerWindow: 20 });

  // 1. slider
  const slider = service.createLocalChallenge("slider", "192.0.2.10", "login", undefined, 10_000);
  assert.equal(slider.kind, "slider");
  assert.match(slider.bgDataUrl, /^data:image\/svg\+xml;base64,/);
  assert.match(slider.pieceDataUrl, /^data:image\/svg\+xml;base64,/);
  const sliderSecret = service.peekChallengeForTest(slider.captchaId);
  assert.ok(sliderSecret && sliderSecret.kind === "slider");
  assert.equal(
    await service.verifyResponse("slider", { captchaId: slider.captchaId, captchaType: "slider", sliderValue: sliderSecret.targetX + 2 }, "192.0.2.10", "login", 10_500),
    true,
  );
  // Single-use replay rejected
  assert.equal(
    await service.verifyResponse("slider", { captchaId: slider.captchaId, captchaType: "slider", sliderValue: sliderSecret.targetX }, "192.0.2.10", "login", 10_600),
    false,
  );

  // 2. word_click
  const word = service.createLocalChallenge("word_click", "192.0.2.10", "login", undefined, 11_000);
  assert.equal(word.kind, "word_click");
  assert.equal(word.promptChars.length, 3);
  const wordSecret = service.peekChallengeForTest(word.captchaId);
  assert.ok(wordSecret && wordSecret.kind === "word_click");
  const validClicks = wordSecret.targets.map((pt) => ({ x: pt.x + 3, y: pt.y - 3 }));
  assert.equal(
    await service.verifyResponse("word_click", { captchaId: word.captchaId, captchaType: "word_click", clickPoints: validClicks }, "192.0.2.10", "login", 11_500),
    true,
  );

  // 3. rotate
  const rot = service.createLocalChallenge("rotate", "192.0.2.10", "login", undefined, 12_000);
  assert.equal(rot.kind, "rotate");
  const rotSecret = service.peekChallengeForTest(rot.captchaId);
  assert.ok(rotSecret && rotSecret.kind === "rotate");
  assert.equal(
    await service.verifyResponse("rotate", { captchaId: rot.captchaId, captchaType: "rotate", sliderValue: rotSecret.targetAngle + 5 }, "192.0.2.10", "login", 12_500),
    true,
  );

  // 4. concat
  const concat = service.createLocalChallenge("concat", "192.0.2.10", "login", undefined, 13_000);
  assert.equal(concat.kind, "concat");
  const concatSecret = service.peekChallengeForTest(concat.captchaId);
  assert.ok(concatSecret && concatSecret.kind === "concat");
  assert.equal(
    await service.verifyResponse("concat", { captchaId: concat.captchaId, captchaType: "concat", sliderValue: concatSecret.targetX }, "192.0.2.10", "login", 13_500),
    true,
  );

  // IP mismatch rejected
  const ipTest = service.createLocalChallenge("random", "192.0.2.10", "login", "slider", 14_000);
  const ipSecret = service.peekChallengeForTest(ipTest.captchaId);
  assert.ok(ipSecret && ipSecret.kind === "slider");
  assert.equal(
    await service.verifyResponse("random", { captchaId: ipTest.captchaId, captchaType: "slider", sliderValue: ipSecret.targetX }, "192.0.2.99", "login", 14_100),
    false,
  );

  // IPv4-mapped IPv6 matches plain IPv4 in both directions
  const mappedToPlain = service.createLocalChallenge("random", "::ffff:192.0.2.10", "login", "slider", 14_200);
  const mappedToPlainSecret = service.peekChallengeForTest(mappedToPlain.captchaId);
  assert.ok(mappedToPlainSecret && mappedToPlainSecret.kind === "slider");
  assert.equal(
    await service.verifyResponse("random", { captchaId: mappedToPlain.captchaId, captchaType: "slider", sliderValue: mappedToPlainSecret.targetX }, "192.0.2.10", "login", 14_300),
    true,
  );
  const plainToMapped = service.createLocalChallenge("random", "192.0.2.10", "login", "slider", 14_400);
  const plainToMappedSecret = service.peekChallengeForTest(plainToMapped.captchaId);
  assert.ok(plainToMappedSecret && plainToMappedSecret.kind === "slider");
  assert.equal(
    await service.verifyResponse("random", { captchaId: plainToMapped.captchaId, captchaType: "slider", sliderValue: plainToMappedSecret.targetX }, "::ffff:192.0.2.10", "login", 14_500),
    true,
  );
});

test("enforces refresh rate limiting per IP", () => {
  const service = createService({ refreshMaxPerWindow: 2, refreshWindowMs: 1_000 });
  service.createLocalChallenge("random", "198.51.100.5", "login", "slider", 20_000);
  service.createLocalChallenge("random", "198.51.100.5", "login", "rotate", 20_100);
  assert.throws(
    () => service.createLocalChallenge("random", "198.51.100.5", "login", "concat", 20_200),
    CaptchaRefreshRateLimitError,
  );
});

test("verifies Cloudflare Turnstile tokens and blocks replays", async () => {
  let calls = 0;
  const service = createService({
    turnstileFetcher: async () => {
      calls += 1;
      return { ok: true, json: async () => ({ success: true }) };
    },
  });
  const policy = { mode: "turnstile" as const, provider: "random" as const, turnstileSecretKey: "secret-key" };
  assert.equal(await service.verifyResponse(policy, { turnstileToken: "ts-token-1" }, "203.0.113.10", "login", 30_000), true);
  assert.equal(await service.verifyResponse(policy, { turnstileToken: "ts-token-1" }, "203.0.113.10", "login", 30_100), false);
  assert.equal(calls, 1);
});

test("word-click captcha always generates 4 distinct glyphs with no duplicate characters", () => {
  for (let i = 0; i < 400; i += 1) {
    const challenge = generateWordClickCaptcha();
    const svg = Buffer.from(challenge.bgDataUrl.replace(/^data:image\/svg\+xml;base64,/, ""), "base64").toString("utf8");
    const renderedChars = Array.from(svg.matchAll(/<text[^>]*>([^<]+)<\/text>/g), (match) => match[1]);
    assert.equal(renderedChars.length, 4);
    assert.equal(new Set(renderedChars).size, 4, `duplicate glyph in word-click challenge: ${renderedChars.join(",")}`);
    assert.equal(new Set(challenge.promptChars).size, 3);
  }
});
