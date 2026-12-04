import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { ADMIN_VISIT_CHECK_INTERVAL_MS as INTERVAL } from "../shared/visitChecks";

// Exercise the actual cache function without opening a real database/GitHub.
const text = fs.readFileSync("server/_core/systemRouter.ts", "utf8");
const fnStart = text.indexOf("async function getLatestUpdateInfoCached(");
assert.ok(fnStart >= 0);
let depth = 0;
let fnEnd = -1;
for (let i = text.indexOf("{", fnStart); i < text.length; i++) {
  if (text[i] === "{") depth++;
  else if (text[i] === "}") {
    depth--;
    if (depth === 0) {
      fnEnd = i + 1;
      break;
    }
  }
}
assert.ok(fnEnd > fnStart);
const fnText = text.slice(fnStart, fnEnd);
const program = transformSync(`(() => {
  let lastUpdateInfo = null, updateCheckInFlight = null;
  ${fnText}
  return getLatestUpdateInfoCached;
})()`, { loader: "ts", target: "es2022" }).code;

function fixture() {
  let now = 1000, calls = 0, enabled = true, fail = false;
  let gate: Promise<void> | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const check = runInNewContext(program, {
    Date: class extends Date { static now() { return now; } },
    ADMIN_VISIT_CHECK_INTERVAL_MS: INTERVAL,
    db: { getSetting: async () => enabled ? "true" : "false" },
    isUpdateAutoCheckEnabled: (settings: any) => settings.updateAutoCheckEnabled !== "false",
    makeUpdateInfo: () => ({ latestVersion: null }),
    fetchLatestUpdateInfo: async () => {
      calls++;
      markStarted();
      await gate;
      return { latestVersion: fail ? null : "2.3.999", checkedAt: new Date(now).toISOString(), ...(fail ? { error: "GitHub unavailable" } : {}) };
    },
  }) as (force?: boolean) => Promise<any>;
  return { check, started, calls: () => calls, advance: (ms: number) => { now += ms; },
    enabled: (value: boolean) => { enabled = value; }, fail: () => { fail = true; }, gate: (value: Promise<void>) => { gate = value; } };
}

test("automatic update checks are lazy and share a 30-minute panel-wide cooldown", async () => {
  const f = fixture();
  f.advance(10 * INTERVAL); assert.equal(f.calls(), 0);
  await f.check(); assert.equal(f.calls(), 1);
  f.advance(INTERVAL - 1);
  await Promise.all(Array.from({ length: 30 }, () => f.check()));
  assert.equal(f.calls(), 1);
  f.advance(1);
  assert.equal(f.calls(), 1, "expiry alone does not schedule a request");
  await Promise.all(Array.from({ length: 30 }, () => f.check()));
  assert.equal(f.calls(), 2);
});

test("concurrent visits coalesce; failed checks also back off for 30 minutes", async () => {
  const f = fixture();
  let unblock!: () => void;
  f.gate(new Promise<void>(resolve => { unblock = resolve; }));
  f.fail();
  const visits = Array.from({ length: 20 }, () => f.check());
  await f.started; assert.equal(f.calls(), 1);
  unblock();
  const results = await Promise.all(visits);
  assert.ok(results.every(result => result.error === "GitHub unavailable"));
  f.advance(INTERVAL - 1); await f.check(); assert.equal(f.calls(), 1);
  f.advance(1); await f.check(); assert.equal(f.calls(), 2);
});

test("disabling automatic checks prevents remote requests but manual checks still work", async () => {
  const f = fixture();
  f.enabled(false); await f.check(); assert.equal(f.calls(), 0);
  await f.check(true); assert.equal(f.calls(), 1);
  f.enabled(true); await f.check(); assert.equal(f.calls(), 1);
  await f.check(true); assert.equal(f.calls(), 2, "manual checks bypass the visit cooldown");
});

test("dockerImageReferenceForVersion substitutes version tags on custom JUSTFORWARD_IMAGE values while preserving registry ports", () => {
  const imgFnMatch = text.match(/export function dockerImageReferenceForVersion\(version: string\)\s*\{[\s\S]*?\n\}/);
  assert.ok(imgFnMatch, "expected dockerImageReferenceForVersion in systemRouter.ts");
  const imgProgram = transformSync(`(() => {
    const DEFAULT_DOCKER_IMAGE = "ghcr.io/crazy0x70/justforward:latest";
    const normalizeVersion = (v: string) => String(v || "").trim().replace(/^v/i, "");
    ${imgFnMatch[0].replace(/^export\s+/, "")}
    return dockerImageReferenceForVersion;
  })()`, { loader: "ts", target: "es2022" }).code;

  const evalImageFor = (customImage: string | undefined, version: string) => {
    const fn = runInNewContext(imgProgram, {
      process: { env: customImage === undefined ? {} : { JUSTFORWARD_IMAGE: customImage } },
    }) as (v: string) => string;
    return fn(version);
  };

  assert.equal(evalImageFor(undefined, "0.0.4"), "ghcr.io/crazy0x70/justforward:v0.0.4");
  assert.equal(evalImageFor("ghcr.io/myorg/justforward:v0.0.2", "v1.2.3"), "ghcr.io/myorg/justforward:v1.2.3");
  assert.equal(evalImageFor("registry.local:5000/jf:latest", "1.2.3"), "registry.local:5000/jf:v1.2.3");
  assert.equal(evalImageFor("registry.local:5000/jf", "1.2.3"), "registry.local:5000/jf:v1.2.3");
  assert.equal(evalImageFor("myorg/justforward", "1.2.3"), "myorg/justforward:v1.2.3");
  assert.equal(evalImageFor("myorg/justforward@sha256:0123456789abcdef", "1.2.3"), "myorg/justforward:v1.2.3");
  assert.equal(
    evalImageFor("ghcr.io/myorg/justforward:v0.0.2@sha256:0123456789abcdef", "1.2.3"),
    "ghcr.io/myorg/justforward:v1.2.3",
  );
});
