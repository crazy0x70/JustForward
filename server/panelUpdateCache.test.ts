import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { ADMIN_VISIT_CHECK_INTERVAL_MS as INTERVAL } from "../shared/visitChecks";
import { isReleaseSemver } from "../shared/versions";
import {
  buildDockerComposePanelCommand,
  CNB_REPO_URL,
  dockerImageCandidatesForVersion,
  GITHUB_REPO_URL,
  orderedReleaseSources,
  releaseDownloadCandidates,
} from "../shared/releaseSources";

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
  const infoLogs: string[] = [];
  let gate: Promise<void> | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const check = runInNewContext(program, {
    Date: class extends Date { static now() { return now; } },
    console: { info: (...args: unknown[]) => { infoLogs.push(args.map(String).join(" ")); } },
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
  return { check, started, calls: () => calls, infoLogs: () => infoLogs, advance: (ms: number) => { now += ms; },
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

test("forced manual check coalesces concurrent unforced checks on the same in-flight promise", async () => {
  const f = fixture();
  let unblock!: () => void;
  f.gate(new Promise<void>(resolve => { unblock = resolve; }));
  const forcedPromise = f.check(true);
  await f.started;
  assert.equal(f.calls(), 1);
  const unforcedPromise = f.check(false);
  assert.equal(f.calls(), 1, "unforced check must share the active forced in-flight promise");
  unblock();
  const [forcedRes, unforcedRes] = await Promise.all([forcedPromise, unforcedPromise]);
  assert.equal(forcedRes.latestVersion, "2.3.999");
  assert.equal(unforcedRes.latestVersion, "2.3.999");
});

test("cached and coalesced update checks do not spam [Update] Checking latest version logs", async () => {
  // The tRPC checkUpdate procedure must not log unconditionally before checking the cache.
  const checkUpdateBlock = text.slice(text.indexOf("checkUpdate: adminProcedure"), text.indexOf("upgradeStatus: adminProcedure"));
  assert.doesNotMatch(checkUpdateBlock, /Checking latest version/, "checkUpdate handler must not log before cache hit check");

  const f = fixture();
  f.enabled(false);
  await f.check(false);
  assert.equal(f.infoLogs().length, 0, "auto-check disabled must not log Checking latest version");

  f.enabled(true);
  await f.check(false);
  assert.equal(f.calls(), 1);
  assert.equal(f.infoLogs().length, 1, "first real upstream check should log once");
  assert.match(f.infoLogs()[0], /\[Update\] Checking latest version$/);

  f.advance(10_000);
  await Promise.all(Array.from({ length: 10 }, () => f.check(false)));
  assert.equal(f.calls(), 1);
  assert.equal(f.infoLogs().length, 1, "cached admin page visits must not emit redundant update logs");

  await f.check(true);
  assert.equal(f.calls(), 2);
  assert.equal(f.infoLogs().length, 2, "forced upstream check should log once with (force)");
  assert.match(f.infoLogs()[1], /\[Update\] Checking latest version \(force\)$/);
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

function buildUpdateResolverRuntime(options: {
  appVersion?: string;
  agentVersion?: string;
  customImage?: string;
  fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
}) {
  const blockStart = text.indexOf("function panelManualUpgradeCommand(");
  const blockEnd = text.indexOf("async function getLatestUpdateInfoCached(");
  assert.ok(blockStart >= 0 && blockEnd > blockStart, "expected update resolver block in systemRouter.ts");
  const blockText = text
    .slice(blockStart, blockEnd)
    .replace(/\bexport\s+(async\s+)?function\s+/g, "$1function ");
  const resolverProgram = transformSync(`(() => {
    ${blockText}
    return {
      probePreferredReleaseSource,
      fetchGithubLatestReleaseViaWeb,
      fetchReleaseAgentVersion,
      fetchLatestUpdateInfo,
    };
  })()`, { loader: "ts", target: "es2022" }).code;

  return runInNewContext(resolverProgram, {
    REPO_URL: GITHUB_REPO_URL,
    CNB_REPO_URL,
    DEFAULT_DOCKER_IMAGE: "ghcr.io/crazy0x70/justforward:latest",
    APP_VERSION: options.appVersion ?? "1.0.0",
    AGENT_VERSION: options.agentVersion ?? "1.0.0",
    isReleaseSemver,
    buildDockerComposePanelCommand,
    dockerImageCandidatesForVersion,
    orderedReleaseSources,
    releaseDownloadCandidates,
    fetch: options.fetchImpl,
    AbortController,
    AbortSignal,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    process: { env: options.customImage ? { JUSTFORWARD_IMAGE: options.customImage } : {} },
  }) as {
    probePreferredReleaseSource: (opts?: { force?: boolean }) => Promise<"github" | "cnb">;
    fetchGithubLatestReleaseViaWeb: (repoUrl: string, opts?: any) => Promise<any>;
    fetchReleaseAgentVersion: (panelVersion: string, preferredSource?: "github" | "cnb" | null, release?: any) => Promise<string>;
    fetchLatestUpdateInfo: (opts?: { forceProbe?: boolean }) => Promise<any>;
  };
}

function delayedResponse(ms: number, signal: AbortSignal | null | undefined, factory: () => Response): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => resolve(factory()), ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    }, { once: true });
  });
}

test("faster CNB latency probe selects CNB /-/releases with exact Accept: application/json and docker.cnb.cool", async () => {
  const seen: Array<{ url: string; method: string; accept: string }> = [];
  let githubProbeAborted = false;

  const runtime = buildUpdateResolverRuntime({
    appVersion: "0.0.6",
    agentVersion: "0.0.6",
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      seen.push({ url, method, accept: headers.get("accept") || "" });

      if (url === "https://github.com/crazy0x70/JustForward/releases/latest" && method === "HEAD") {
        return delayedResponse(250, init?.signal, () => new Response(null, { status: 302 })).catch((err) => {
          githubProbeAborted = true;
          throw err;
        });
      }
      if (url === "https://cnb.cool/crazy0x70/JustForward/-/releases" || url.startsWith("https://cnb.cool/crazy0x70/JustForward/-/releases?")) {
        assert.equal(headers.get("accept"), "application/json", "CNB /-/releases requires exact Accept: application/json");
        return new Response(
          JSON.stringify([
            {
              tag_name: "v0.0.7",
              draft: false,
              prerelease: false,
              published_at: "2026-12-08T09:00:00Z",
              assets: [{ name: "justforward-agent-linux-amd64" }],
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://docker.cnb.cool/v2/crazy0x70/justforward/manifests/v0.0.7") {
        return new Response(
          JSON.stringify({ config: { digest: "sha256:abc" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://docker.cnb.cool/v2/crazy0x70/justforward/blobs/sha256:abc") {
        return new Response(
          JSON.stringify({ config: { Labels: { "org.opencontainers.image.version": "0.0.7" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch during CNB update check: ${method} ${url}`);
    },
  });

  const info = await runtime.fetchLatestUpdateInfo({ forceProbe: true });
  assert.equal(info.latestVersion, "v0.0.7");
  assert.equal(info.hasUpdate, true);
  assert.equal(info.mirror, "cnb");
  assert.equal(info.releaseUrl, "https://cnb.cool/crazy0x70/JustForward/-/releases/tag/v0.0.7");
  assert.equal(info.latestAgentVersion, "0.0.7");
  assert.equal(info.deployable, true);
  assert.equal(githubProbeAborted, true, "winning CNB probe must abort the slower GitHub probe");
  assert.equal(seen.some((item) => item.url.startsWith("https://api.github.com/")), false);
  assert.equal(seen.some((item) => item.url.startsWith("https://docker.cnb.cool/v2/crazy0x70/justforward/manifests/v0.0.7")), true);
});

test("faster GitHub latency probe selects GitHub, falls back to web/atom/Range GET, and checks GHCR with CNB image fallback", async () => {
  const calls: Array<{ url: string; method: string; range: string | null; hasSignal: boolean }> = [];
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.5.0</id>
    <updated>2026-06-01T00:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/crazy0x70/JustForward/releases/tag/v1.5.0"/>
    <title>v1.5.0</title>
  </entry>
</feed>`;

  const runtime = buildUpdateResolverRuntime({
    appVersion: "1.4.0",
    agentVersion: "1.4.0",
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      calls.push({ url, method, range: headers.get("range"), hasSignal: init?.signal instanceof AbortSignal });

      if (url === "https://cnb.cool/crazy0x70/JustForward/-/releases" && method === "GET") {
        return delayedResponse(250, init?.signal, () => new Response("[]", { status: 200 }));
      }
      if (url === "https://github.com/crazy0x70/JustForward/releases/latest" && method === "HEAD") {
        return new Response(null, { status: 302, headers: { Location: "https://github.com/crazy0x70/JustForward/releases/tag/v1.5.0" } });
      }
      if (url.startsWith("https://api.github.com/repos/crazy0x70/JustForward/releases/latest")) {
        return new Response("Forbidden", { status: 403, statusText: "Forbidden" });
      }
      if (url === "https://github.com/crazy0x70/JustForward/releases/latest" && method === "GET") {
        return new Response("Not Found", { status: 404, statusText: "Not Found" });
      }
      if (url === "https://github.com/crazy0x70/JustForward/releases.atom") {
        return new Response(atomXml, { status: 200, headers: { "Content-Type": "application/atom+xml" } });
      }
      if (url === "https://github.com/crazy0x70/JustForward/releases/download/v1.5.0/justforward-agent-linux-amd64") {
        if (method === "HEAD") return new Response(null, { status: 405, statusText: "Method Not Allowed" });
        if (method === "GET" && headers.get("range") === "bytes=0-0") {
          return new Response("x", { status: 206 });
        }
      }
      if (url === "https://ghcr.io/v2/crazy0x70/justforward/manifests/v1.5.0") {
        return new Response("Unavailable", { status: 503, statusText: "Service Unavailable" });
      }
      if (url === "https://docker.cnb.cool/v2/crazy0x70/justforward/manifests/v1.5.0") {
        return new Response(JSON.stringify({ config: { digest: "sha256:def" } }), { status: 200 });
      }
      if (url === "https://docker.cnb.cool/v2/crazy0x70/justforward/blobs/sha256:def") {
        return new Response(JSON.stringify({ config: { Labels: { "org.opencontainers.image.version": "1.5.0" } } }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
  });

  const info = await runtime.fetchLatestUpdateInfo({ forceProbe: true });
  assert.equal(info.latestVersion, "v1.5.0");
  assert.equal(info.mirror, "github");
  assert.equal(info.latestAgentVersion, "1.5.0");
  assert.equal(info.hasAgentUpdate, true);
  assert.equal(info.deployable, true);
  assert.equal(info.publishedAt, "2026-06-01T00:00:00Z");
  assert.ok(calls.every((call) => call.hasSignal));
  assert.equal(calls.some((call) => call.url.includes("raw.githubusercontent.com")), false);
  assert.equal(calls.some((call) => call.url.includes("/tags")), false);
});

test("/tags is NOT fetched when /releases/latest succeeds, and IS used only when both GitHub and CNB release lookups fail", async () => {
  const apiUrls: string[] = [];
  const fastRuntime = buildUpdateResolverRuntime({
    appVersion: "2.0.0",
    agentVersion: "2.0.0",
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      assert.ok(init?.signal instanceof AbortSignal, `missing timeout signal for ${url}`);
      apiUrls.push(`${method} ${url}`);
      if (url === "https://cnb.cool/crazy0x70/JustForward/-/releases" && method === "GET") {
        return delayedResponse(250, init?.signal, () => new Response("[]", { status: 200 }));
      }
      if (url === "https://github.com/crazy0x70/JustForward/releases/latest" && method === "HEAD") {
        return new Response(null, { status: 302 });
      }
      if (url.startsWith("https://api.github.com/repos/crazy0x70/JustForward/releases/latest")) {
        return new Response(
          JSON.stringify({
            tag_name: "v2.0.0",
            html_url: "https://github.com/crazy0x70/JustForward/releases/tag/v2.0.0",
            published_at: "2026-06-02T00:00:00Z",
            assets: [{ name: "justforward-agent-linux-amd64" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
  });

  const directInfo = await fastRuntime.fetchLatestUpdateInfo({ forceProbe: true });
  assert.equal(directInfo.latestVersion, "v2.0.0");
  assert.equal(directInfo.latestAgentVersion, "2.0.0");
  assert.equal(apiUrls.some((url) => url.includes("/tags")), false);
  assert.equal(apiUrls.some((url) => url.includes("raw.githubusercontent.com")), false);

  const fallbackUrls: string[] = [];
  const tagFallbackRuntime = buildUpdateResolverRuntime({
    appVersion: "2.0.0",
    agentVersion: "2.0.0",
    fetchImpl: async (input, init) => {
      const url = String(input);
      assert.ok(init?.signal instanceof AbortSignal, `missing timeout signal for ${url}`);
      fallbackUrls.push(url);
      if (url.startsWith("https://api.github.com/repos/crazy0x70/JustForward/tags?per_page=50")) {
        return new Response(
          JSON.stringify([{ name: "v1.9.0" }, { name: "v2.0.0" }, { name: "not-a-semver" }]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404, statusText: "Not Found" });
    },
  });

  const tagInfo = await tagFallbackRuntime.fetchLatestUpdateInfo({ forceProbe: true });
  assert.equal(tagInfo.latestVersion, "v2.0.0");
  assert.equal(tagInfo.source, "tag");
  assert.equal(fallbackUrls.some((url) => url.includes("/tags?per_page=50")), true);
  assert.equal(fallbackUrls.some((url) => url.includes("raw.githubusercontent.com")), false);
});
