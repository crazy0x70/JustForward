import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAgentInstallerCommand,
  buildDockerComposePanelCommand,
  CNB_AGENT_INSTALLER_RAW_URL,
  CNB_DOCKER_IMAGE,
  dockerImageCandidatesForVersion,
  GHCR_DOCKER_IMAGE,
  GITHUB_AGENT_INSTALLER_RAW_URL,
  isCnbHostname,
  isCnbUrl,
  isOfficialJustForwardDockerImage,
  orderedReleaseSources,
  releaseDownloadCandidates,
  translateGithubUrlToCnb,
} from "./releaseSources";

test("translates official JustForward GitHub URLs to native CNB URLs while keeping third-party repos direct", () => {
  assert.equal(
    translateGithubUrlToCnb(GITHUB_AGENT_INSTALLER_RAW_URL),
    CNB_AGENT_INSTALLER_RAW_URL,
  );
  assert.equal(
    translateGithubUrlToCnb("https://github.com/crazy0x70/JustForward/releases/download/v0.0.6/justforward-agent-linux-amd64"),
    "https://cnb.cool/crazy0x70/JustForward/-/releases/download/v0.0.6/justforward-agent-linux-amd64",
  );
  assert.equal(
    translateGithubUrlToCnb("https://api.github.com/repos/crazy0x70/JustForward/releases/latest"),
    "https://cnb.cool/crazy0x70/JustForward/-/releases",
  );

  // Third-party repos (such as realm) have no CNB mirror and must stay direct.
  const realmUrl = "https://github.com/zhboner/realm/releases/download/v2.9.6/realm-x86_64-unknown-linux-musl.tar.gz";
  assert.equal(translateGithubUrlToCnb(realmUrl), null);
  assert.deepEqual(releaseDownloadCandidates(realmUrl, "cnb"), [realmUrl]);
  assert.deepEqual(releaseDownloadCandidates(realmUrl, "github"), [realmUrl]);
});

test("orders release sources and download candidates according to measured preferred source with fallback", () => {
  assert.deepEqual(orderedReleaseSources("cnb"), ["cnb", "github"]);
  assert.deepEqual(orderedReleaseSources("github"), ["github", "cnb"]);
  assert.deepEqual(orderedReleaseSources(undefined), ["github", "cnb"]);

  const ghAsset = "https://github.com/crazy0x70/JustForward/releases/download/v0.0.6/SHA256SUMS";
  const cnbAsset = "https://cnb.cool/crazy0x70/JustForward/-/releases/download/v0.0.6/SHA256SUMS";
  assert.deepEqual(releaseDownloadCandidates(ghAsset, "cnb"), [cnbAsset, ghAsset]);
  assert.deepEqual(releaseDownloadCandidates(ghAsset, "github"), [ghAsset, cnbAsset]);
  assert.equal(isCnbHostname("cnb.cool"), true);
  assert.equal(isCnbHostname("github.com"), false);
  assert.equal(isCnbUrl(cnbAsset), true);
  assert.equal(isCnbUrl(ghAsset), false);
});

test("orders official GHCR and CNB Docker image candidates while preserving custom registry overrides", () => {
  assert.equal(isOfficialJustForwardDockerImage(undefined), true);
  assert.equal(isOfficialJustForwardDockerImage(`${GHCR_DOCKER_IMAGE}:latest`), true);
  assert.equal(isOfficialJustForwardDockerImage(`${CNB_DOCKER_IMAGE}:v0.0.6`), true);
  assert.equal(isOfficialJustForwardDockerImage("registry.local:5000/jf:latest"), false);

  assert.deepEqual(dockerImageCandidatesForVersion("0.0.6", "cnb"), [
    `${CNB_DOCKER_IMAGE}:v0.0.6`,
    `${GHCR_DOCKER_IMAGE}:v0.0.6`,
  ]);
  assert.deepEqual(dockerImageCandidatesForVersion("v0.0.6", "github"), [
    `${GHCR_DOCKER_IMAGE}:v0.0.6`,
    `${CNB_DOCKER_IMAGE}:v0.0.6`,
  ]);
  assert.deepEqual(dockerImageCandidatesForVersion("0.0.6", null, `${CNB_DOCKER_IMAGE}:latest`), [
    `${CNB_DOCKER_IMAGE}:v0.0.6`,
    `${GHCR_DOCKER_IMAGE}:v0.0.6`,
  ]);
  assert.deepEqual(dockerImageCandidatesForVersion("1.2.3", "cnb", "registry.local:5000/jf:latest"), [
    "registry.local:5000/jf:v1.2.3",
  ]);
});

test("builds Docker Compose panel upgrade and version rollback commands without panel installer scripts", () => {
  assert.equal(
    buildDockerComposePanelCommand(),
    "docker compose pull && docker compose up -d",
  );
  assert.equal(
    buildDockerComposePanelCommand({ targetVersion: "v1.2.3" }),
    "sed -i.bak -E 's#(image:[[:space:]]*[^:@[:space:]]+)(:[^[:space:]]+)?#\\1:v1.2.3#' docker-compose.yml && rm -f docker-compose.yml.bak && docker compose pull && docker compose up -d",
  );
  assert.equal(
    buildDockerComposePanelCommand({ targetVersion: "0.0.1" }),
    "sed -i.bak -E 's#(image:[[:space:]]*[^:@[:space:]]+)(:[^[:space:]]+)?#\\1:v0.0.1#' docker-compose.yml && rm -f docker-compose.yml.bak && docker compose pull && docker compose up -d",
  );
  assert.equal(
    buildDockerComposePanelCommand({ targetVersion: "bad version; rm -rf /" }),
    "docker compose pull && docker compose up -d",
  );
});

test("builds auto-probing GitHub/CNB agent install and uninstall commands without panel endpoints or accelerator flags", () => {
  const install = buildAgentInstallerCommand({
    action: "install",
    panelUrl: "https://panel.example.com",
    token: "tok_abc",
  });
  assert.ok(install.includes(GITHUB_AGENT_INSTALLER_RAW_URL));
  assert.ok(install.includes(CNB_AGENT_INSTALLER_RAW_URL));
  assert.ok(install.includes("--panel 'https://panel.example.com' --token 'tok_abc'"));
  assert.doesNotMatch(install, /\/api\/agent\/install\.sh|--github-accelerator|--cnb/);

  const uninstall = buildAgentInstallerCommand({
    action: "uninstall",
    panelUrl: "https://panel.example.com",
  });
  assert.ok(uninstall.includes(GITHUB_AGENT_INSTALLER_RAW_URL));
  assert.ok(uninstall.includes(CNB_AGENT_INSTALLER_RAW_URL));
  assert.ok(uninstall.endsWith("_ --uninstall --panel 'https://panel.example.com'"));
  assert.doesNotMatch(uninstall, /--github-accelerator|--cnb/);

  const bareUninstall = buildAgentInstallerCommand({ action: "uninstall" });
  assert.ok(bareUninstall.endsWith("_ --uninstall"));
});
