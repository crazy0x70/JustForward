import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { ADMIN_VISIT_CHECK_INTERVAL_MS as INTERVAL } from "../shared/visitChecks";
import { isReleaseSemver } from "../shared/versions";
import {
  applyGithubAccelerator,
  buildDockerComposePanelCommand,
  cnbDockerImageFromAccelerator,
  effectiveGithubAccelerator,
  githubDownloadCandidates,
  isCnbUrl,
  panelUpdateGithubAccelerator,
} from "../shared/githubAccelerator";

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

function buildUpdateResolverRuntime(options: {
  settings?: Record<string, string | null | undefined>;
  appVersion?: string;
  agentVersion?: string;
  fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
}) {
  const blockStart = text.indexOf("function githubAcceleratorSettingsFromRecord(");
  const blockEnd = text.indexOf("async function getLatestUpdateInfoCached(");
  assert.ok(blockStart >= 0 && blockEnd > blockStart, "expected update resolver block in systemRouter.ts");
  const blockText = text
    .slice(blockStart, blockEnd)
    .replace(/\bexport\s+function\s+dockerImageReferenceForVersion/g, "function dockerImageReferenceForVersion");
  const resolverProgram = transformSync(`(() => {
    ${blockText}
    return {
      githubAcceleratorSettingsFromRecord,
      panelUpdateAcceleratorFromRecord,
      fetchGithubLatestReleaseViaWeb,
      fetchReleaseAgentVersion,
      fetchLatestUpdateInfo,
    };
  })()`, { loader: "ts", target: "es2022" }).code;

  return runInNewContext(resolverProgram, {
    REPO_URL: "https://github.com/crazy0x70/JustForward",
    DEFAULT_DOCKER_IMAGE: "ghcr.io/crazy0x70/justforward:latest",
    APP_VERSION: options.appVersion ?? "1.0.0",
    AGENT_VERSION: options.agentVersion ?? "1.0.0",
    isReleaseSemver,
    applyGithubAccelerator,
    buildDockerComposePanelCommand,
    cnbDockerImageFromAccelerator,
    effectiveGithubAccelerator,
    githubDownloadCandidates,
    isCnbUrl,
    panelUpdateGithubAccelerator,
    db: {
      getAllSettings: async () => options.settings ?? {},
    },
    fetch: options.fetchImpl,
    AbortSignal,
    URL,
    Date,
    process: { env: {} },
  }) as {
    githubAcceleratorSettingsFromRecord: (all: Record<string, string | null | undefined>) => {
      enabled: boolean;
      url: string;
      panelUpdateEnabled: boolean;
    };
    panelUpdateAcceleratorFromRecord: (all: Record<string, string | null | undefined>) => {
      enabled: boolean;
      url: string;
    };
    fetchGithubLatestReleaseViaWeb: (repoUrl: string, accelerator?: any, opts?: any) => Promise<any>;
    fetchReleaseAgentVersion: (panelVersion: string, accelerator?: any, release?: any) => Promise<string>;
    fetchLatestUpdateInfo: () => Promise<any>;
  };
}

test("githubAccelerator panelUpdateEnabled defaults to true when unset and false when explicitly 'false'", () => {
  const runtime = buildUpdateResolverRuntime({
    fetchImpl: async () => { throw new Error("unexpected fetch"); },
  });

  assert.deepEqual({ ...runtime.githubAcceleratorSettingsFromRecord({}) }, {
    enabled: false,
    url: "",
    panelUpdateEnabled: true,
  });
  assert.deepEqual(
    {
      ...runtime.githubAcceleratorSettingsFromRecord({
        githubAcceleratorEnabled: "true",
        githubAcceleratorUrl: "https://mirror.example.com",
      }),
    },
    {
      enabled: true,
      url: "https://mirror.example.com",
      panelUpdateEnabled: true,
    },
  );
  assert.deepEqual(
    {
      ...runtime.panelUpdateAcceleratorFromRecord({
        githubAcceleratorEnabled: "true",
        githubAcceleratorUrl: "https://mirror.example.com",
      }),
    },
    {
      enabled: true,
      url: "https://mirror.example.com",
    },
  );
  assert.deepEqual(
    {
      ...runtime.githubAcceleratorSettingsFromRecord({
        githubAcceleratorEnabled: "true",
        githubAcceleratorUrl: "https://mirror.example.com",
        githubAcceleratorPanelUpdateEnabled: "false",
      }),
    },
    {
      enabled: true,
      url: "https://mirror.example.com",
      panelUpdateEnabled: false,
    },
  );
  assert.deepEqual(
    {
      ...runtime.panelUpdateAcceleratorFromRecord({
        githubAcceleratorEnabled: "true",
        githubAcceleratorUrl: "https://mirror.example.com",
        githubAcceleratorPanelUpdateEnabled: "false",
      }),
    },
    {
      enabled: false,
      url: "https://mirror.example.com",
    },
  );
  assert.match(text, /githubAccelerator:\s*githubAcceleratorSettingsFromRecord\(all\)/);
});

test("accelerated api.github.com 403 falls back to accelerated github.com /releases/latest without calling direct GitHub or raw.githubusercontent.com", async () => {
  const calls: Array<{ url: string; method: string; hasSignal: boolean }> = [];
  const runtime = buildUpdateResolverRuntime({
    appVersion: "1.4.2",
    agentVersion: "1.4.2",
    settings: {
      githubAcceleratorEnabled: "true",
      githubAcceleratorUrl: "https://mirror.example.com",
    },
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      calls.push({ url, method, hasSignal: init?.signal instanceof AbortSignal });
      if (url.startsWith("https://mirror.example.com/https://api.github.com/repos/crazy0x70/JustForward/releases/latest")) {
        return new Response("Forbidden", { status: 403, statusText: "Forbidden" });
      }
      if (url === "https://mirror.example.com/https://github.com/crazy0x70/JustForward/releases/latest") {
        assert.equal(init?.redirect, "manual");
        return new Response(null, {
          status: 302,
          headers: { Location: "https://github.com/crazy0x70/JustForward/releases/tag/v1.4.2" },
        });
      }
      if (url === "https://mirror.example.com/https://github.com/crazy0x70/JustForward/releases/download/v1.4.2/justforward-agent-linux-amd64" && method === "HEAD") {
        return new Response(null, { status: 302, headers: { Location: "https://objects.githubusercontent.com/agent" } });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
  });

  const info = await runtime.fetchLatestUpdateInfo();
  assert.equal(info.latestVersion, "v1.4.2");
  assert.equal(info.latestAgentVersion, "1.4.2");
  assert.equal(info.source, "release");
  assert.equal(info.releaseUrl, "https://github.com/crazy0x70/JustForward/releases/tag/v1.4.2");
  assert.ok(calls.every((call) => call.hasSignal), "every update check fetch must include AbortSignal.timeout");
  assert.equal(calls.some((call) => call.url.startsWith("https://api.github.com/")), false, "must not call direct api.github.com");
  assert.equal(calls.some((call) => call.url.startsWith("https://github.com/")), false, "must not call direct github.com");
  assert.equal(calls.some((call) => call.url.includes("raw.githubusercontent.com")), false, "must not call raw.githubusercontent.com");
  assert.equal(calls.some((call) => call.url.includes("/tags")), false, "must not call /tags when web release succeeds");
});

test("accelerated releases.atom and Range GET agent probe resolve updates without direct GitHub calls", async () => {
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
    appVersion: "1.5.0",
    agentVersion: "1.4.0",
    settings: {
      githubAcceleratorEnabled: "true",
      githubAcceleratorUrl: "https://mirror.example.com",
    },
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      calls.push({ url, method, range: headers.get("range"), hasSignal: init?.signal instanceof AbortSignal });
      if (url.startsWith("https://mirror.example.com/https://api.github.com/repos/crazy0x70/JustForward/releases/latest")) {
        return new Response("Forbidden", { status: 403, statusText: "Forbidden" });
      }
      if (url === "https://mirror.example.com/https://github.com/crazy0x70/JustForward/releases/latest") {
        return new Response("Not Found", { status: 404, statusText: "Not Found" });
      }
      if (url === "https://mirror.example.com/https://github.com/crazy0x70/JustForward/releases.atom") {
        return new Response(atomXml, { status: 200, headers: { "Content-Type": "application/atom+xml" } });
      }
      if (url === "https://mirror.example.com/https://github.com/crazy0x70/JustForward/releases/download/v1.5.0/justforward-agent-linux-amd64") {
        if (method === "HEAD") return new Response(null, { status: 405, statusText: "Method Not Allowed" });
        if (method === "GET" && headers.get("range") === "bytes=0-0") {
          return new Response("x", { status: 206 });
        }
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
  });

  const info = await runtime.fetchLatestUpdateInfo();
  assert.equal(info.latestVersion, "v1.5.0");
  assert.equal(info.latestAgentVersion, "1.5.0");
  assert.equal(info.hasAgentUpdate, true);
  assert.equal(info.publishedAt, "2026-06-01T00:00:00Z");
  assert.ok(calls.every((call) => call.hasSignal));
  assert.equal(calls.some((call) => call.url.startsWith("https://api.github.com/")), false);
  assert.equal(calls.some((call) => call.url.includes("raw.githubusercontent.com")), false);
  assert.equal(calls.some((call) => call.url.includes("/tags")), false);
});

test("/tags is NOT fetched when /releases/latest succeeds, and IS used only when all release lookups fail", async () => {
  const apiUrls: string[] = [];
  const fastRuntime = buildUpdateResolverRuntime({
    appVersion: "2.0.0",
    agentVersion: "2.0.0",
    settings: {},
    fetchImpl: async (input, init) => {
      const url = String(input);
      assert.ok(init?.signal instanceof AbortSignal, `missing timeout signal for ${url}`);
      apiUrls.push(url);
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
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });

  const directInfo = await fastRuntime.fetchLatestUpdateInfo();
  assert.equal(directInfo.latestVersion, "v2.0.0");
  assert.equal(directInfo.latestAgentVersion, "2.0.0");
  assert.equal(apiUrls.length, 1);
  assert.equal(apiUrls.some((url) => url.includes("/tags")), false);
  assert.equal(apiUrls.some((url) => url.includes("raw.githubusercontent.com")), false);

  const fallbackUrls: string[] = [];
  const tagFallbackRuntime = buildUpdateResolverRuntime({
    appVersion: "2.0.0",
    agentVersion: "2.0.0",
    settings: {},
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
      if (url.includes("/releases/download/v2.0.0/justforward-agent-linux-amd64")) {
        return new Response(null, { status: 404 });
      }
      return new Response("Not Found", { status: 404, statusText: "Not Found" });
    },
  });

  const tagInfo = await tagFallbackRuntime.fetchLatestUpdateInfo();
  assert.equal(tagInfo.latestVersion, "v2.0.0");
  assert.equal(tagInfo.source, "tag");
  assert.equal(fallbackUrls.some((url) => url.includes("/tags?per_page=50")), true);
  assert.equal(fallbackUrls.some((url) => url.includes("raw.githubusercontent.com")), false);
});

test("panel update check supports CNB mirror /-/releases JSON array with exact Accept: application/json and docker.cnb.cool", async () => {
  const seen: Array<{ url: string; accept: string }> = [];
  const runtime = buildUpdateResolverRuntime({
    appVersion: "0.0.6",
    agentVersion: "0.0.6",
    settings: {
      githubAcceleratorEnabled: "true",
      githubAcceleratorUrl: "https://cnb.cool/crazy0x70/JustForward",
      githubAcceleratorPanelUpdateEnabled: "true",
    },
    fetchImpl: async (input, init) => {
      const url = String(input);
      const headers = (init?.headers || {}) as Record<string, string>;
      seen.push({ url, accept: headers.Accept || headers.accept || "" });
      if (url.startsWith("https://cnb.cool/crazy0x70/JustForward/-/releases")) {
        assert.equal(headers.Accept, "application/json", "CNB /-/releases requires exact Accept: application/json");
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
          JSON.stringify({
            config: { digest: "sha256:abc" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://docker.cnb.cool/v2/crazy0x70/justforward/blobs/sha256:abc") {
        return new Response(
          JSON.stringify({
            config: { Labels: { "org.opencontainers.image.version": "0.0.7" } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch during CNB update check: ${url}`);
    },
  });

  const info = await runtime.fetchLatestUpdateInfo();
  assert.equal(info.latestVersion, "v0.0.7");
  assert.equal(info.hasUpdate, true);
  assert.equal(info.latestAgentVersion, "0.0.7");
  assert.equal(info.deployable, true);
  assert.equal(seen.some((item) => item.url.startsWith("https://cnb.cool/crazy0x70/JustForward/-/releases")), true);
  assert.equal(seen.some((item) => item.url.startsWith("https://docker.cnb.cool/v2/crazy0x70/justforward/manifests/v0.0.7")), true);
});
