import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { formatVersionLabel, isReleaseSemver } from "./versions";
import { supportsAgentFeature } from "../server/agentRouteUtils";

function loadVersionsWithEnv(extraEnv: Record<string, string | undefined>) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined
      && !key.startsWith("JUSTFORWARD_")
    ) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value !== undefined) env[key] = value;
  }
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      `import { APP_VERSION, AGENT_VERSION, PANEL_AGENT_COMPATIBILITY } from "./shared/versions.ts";
       console.log(JSON.stringify({ APP_VERSION, AGENT_VERSION, PANEL_AGENT_COMPATIBILITY }));`,
    ],
    { cwd: process.cwd(), env, encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim()) as {
    APP_VERSION: string;
    AGENT_VERSION: string;
    PANEL_AGENT_COMPATIBILITY: Array<{ panelVersion: string; agentVersion: string }>;
  };
}

test("formatVersionLabel prefixes numeric versions with v and leaves dev/non-numeric versions unprefixed", () => {
  assert.equal(formatVersionLabel("1.0.0"), "v1.0.0");
  assert.equal(formatVersionLabel("v0.1.0-rc.1"), "v0.1.0-rc.1");
  assert.equal(formatVersionLabel("V2.3.4-beta.1"), "v2.3.4-beta.1");
  assert.equal(formatVersionLabel(" 1.2.3 "), "v1.2.3");
  assert.equal(formatVersionLabel("dev"), "dev");
  assert.equal(formatVersionLabel("vdev"), "dev");
  assert.equal(formatVersionLabel("Vdev"), "dev");
  assert.equal(formatVersionLabel("main"), "main");
  assert.equal(formatVersionLabel(""), "");
  assert.equal(formatVersionLabel("   "), "");
  assert.equal(formatVersionLabel("v"), "");
  assert.equal(formatVersionLabel(null), "");
  assert.equal(formatVersionLabel(undefined), "");
});

test("isReleaseSemver accepts valid release semver strings and rejects dev placeholders and malformed values", () => {
  for (const valid of ["0.0.1", "0.0.1-rc", "v1.2.3", "V1.2.3-rc.1", " 2.10.4-beta.2 "]) {
    assert.equal(isReleaseSemver(valid), true, `expected ${valid} to be valid release semver`);
  }
  for (const invalid of ["", null, undefined, "dev", "vdev", "0.0.0-dev", "v0.0.0-dev", "1.2", "1.2.3..4", "1.2.3_rc", "main"]) {
    assert.equal(isReleaseSemver(invalid), false, `expected ${String(invalid)} to be rejected`);
  }
});

test("shared/versions.ts defaults to dev with empty compatibility list when no build/env version is injected", () => {
  const loaded = loadVersionsWithEnv({});
  assert.equal(loaded.APP_VERSION, "dev");
  assert.equal(loaded.AGENT_VERSION, "dev");
  assert.deepEqual(loaded.PANEL_AGENT_COMPATIBILITY, []);
});

test("shared/versions.ts honors runtime env precedence and populates compatibility for release semver", () => {
  const fromImage = loadVersionsWithEnv({
    JUSTFORWARD_IMAGE_VERSION: "v0.2.0",
  });
  assert.equal(fromImage.APP_VERSION, "0.2.0");
  assert.equal(fromImage.AGENT_VERSION, "0.2.0");
  assert.deepEqual(fromImage.PANEL_AGENT_COMPATIBILITY, [
    { panelVersion: "0.2.0", agentVersion: "0.2.0" },
  ]);

  const fromVersion = loadVersionsWithEnv({
    JUSTFORWARD_VERSION: "v0.3.0-rc.1",
    JUSTFORWARD_IMAGE_VERSION: "0.2.0",
  });
  assert.equal(fromVersion.APP_VERSION, "0.3.0-rc.1");
  assert.equal(fromVersion.AGENT_VERSION, "0.3.0-rc.1");

  const independent = loadVersionsWithEnv({
    JUSTFORWARD_APP_VERSION: "v1.2.3-rc.1",
    JUSTFORWARD_VERSION: "0.3.0",
    JUSTFORWARD_AGENT_VERSION: "v1.2.4-rc.1",
  });
  assert.equal(independent.APP_VERSION, "1.2.3-rc.1");
  assert.equal(independent.AGENT_VERSION, "1.2.4-rc.1");
  assert.deepEqual(independent.PANEL_AGENT_COMPATIBILITY, [
    { panelVersion: "1.2.3-rc.1", agentVersion: "1.2.4-rc.1" },
  ]);

  const devAgentWithReleasePanel = loadVersionsWithEnv({
    JUSTFORWARD_VERSION: "1.2.3",
    JUSTFORWARD_AGENT_VERSION: "dev",
  });
  assert.equal(devAgentWithReleasePanel.APP_VERSION, "1.2.3");
  assert.equal(devAgentWithReleasePanel.AGENT_VERSION, "dev");
  assert.deepEqual(devAgentWithReleasePanel.PANEL_AGENT_COMPATIBILITY, []);
});

test("supportsAgentFeature allows dev Agents across feature gates while preserving pre-floor rejection", () => {
  assert.equal(supportsAgentFeature("dev", "2.2.187"), true);
  assert.equal(supportsAgentFeature("vdev", "2.2.187"), true);
  assert.equal(supportsAgentFeature("DEV", "2.2.199", "1.0.0"), true);
  assert.equal(supportsAgentFeature("0.0.0-alpha", "2.2.187"), false);
  assert.equal(supportsAgentFeature("0.0.0-alpha", "2.2.187", "0.0.1"), false);
  assert.equal(supportsAgentFeature("", "2.2.187"), false);
});
