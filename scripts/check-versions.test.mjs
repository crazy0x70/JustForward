import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { validateVersions } from "./check-versions.mjs";

const scriptPath = fileURLToPath(new URL("./check-versions.mjs", import.meta.url));
const root = new URL("../", import.meta.url);
const read = (relativePath) => fs.readFileSync(new URL(relativePath, root), "utf8");

function runCheckVersions(extraEnv = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined
      && !key.startsWith("JUSTFORWARD_")
      && !key.startsWith("GITHUB_REF")
    ) {
      env[key] = value;
    }
  }
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [scriptPath], { encoding: "utf8", env });
}

test("check-versions CLI passes on clean source in default dev mode", () => {
  const result = runCheckVersions();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /versions ok: panel=dev agent=dev/);
});

test("check-versions CLI passes when valid release semver and matching tag are injected", () => {
  const result = runCheckVersions({
    JUSTFORWARD_VERSION: "1.2.3-rc.1",
    JUSTFORWARD_AGENT_VERSION: "1.2.4-rc.1",
    JUSTFORWARD_RELEASE_TAG: "v1.2.3-rc.1",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /versions ok: panel=1\.2\.3-rc\.1 agent=1\.2\.4-rc\.1 tag=v1\.2\.3-rc\.1/);
});

test("check-versions CLI rejects invalid semver values and mismatched release tags", () => {
  const badSemver = runCheckVersions({ JUSTFORWARD_VERSION: "not-semver" });
  assert.notEqual(badSemver.status, 0);
  assert.match(badSemver.stderr, /JUSTFORWARD_VERSION/);

  const devPlaceholder = runCheckVersions({ JUSTFORWARD_VERSION: "0.0.0-dev" });
  assert.notEqual(devPlaceholder.status, 0);
  assert.match(devPlaceholder.stderr, /JUSTFORWARD_VERSION/);

  const badAgent = runCheckVersions({
    JUSTFORWARD_VERSION: "1.2.3",
    JUSTFORWARD_AGENT_VERSION: "bad_agent",
  });
  assert.notEqual(badAgent.status, 0);
  assert.match(badAgent.stderr, /JUSTFORWARD_AGENT_VERSION/);

  const tagMismatch = runCheckVersions({
    JUSTFORWARD_VERSION: "1.2.3-rc.1",
    JUSTFORWARD_RELEASE_TAG: "v9.9.9",
  });
  assert.notEqual(tagMismatch.status, 0);
  assert.match(tagMismatch.stderr, /does not match/);
});

test("validateVersions rejects hardcoded release semver in package.json, agent/main.go, or shared/versions.ts", () => {
  const clean = {
    pkgVersion: JSON.parse(read("package.json")).version,
    versionsTs: read("shared/versions.ts"),
    agentMain: read("agent/main.go"),
    env: {},
  };
  assert.equal(validateVersions(clean).ok, true);

  const badPkg = validateVersions({ ...clean, pkgVersion: "1.0.0" });
  assert.equal(badPkg.ok, false);
  assert.match(badPkg.errors.join("\n"), /package\.json/);

  const badAgentMain = validateVersions({ ...clean, agentMain: 'package main\nvar Version = "1.0.0"\n' });
  assert.equal(badAgentMain.ok, false);
  assert.match(badAgentMain.errors.join("\n"), /agent\/main\.go/);

  const badVersionsTs = validateVersions({
    ...clean,
    versionsTs: 'export const APP_VERSION = "1.0.0";\nexport const AGENT_VERSION = "1.0.0";\n',
  });
  assert.equal(badVersionsTs.ok, false);
  assert.match(badVersionsTs.errors.join("\n"), /shared\/versions\.ts/);
});
