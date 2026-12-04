import assert from "node:assert/strict";
import test from "node:test";

import {
  applyGithubAccelerator,
  buildAgentInstallerCommand,
  buildDockerComposePanelCommand,
  githubDownloadCandidates,
  normalizeGithubAcceleratorUrl,
  panelUpdateGithubAccelerator,
} from "./githubAccelerator";

const accelerator = { enabled: true, url: "https://mirror.example.com/" };

test("prefixes GitHub URLs and keeps a direct fallback candidate", () => {
  const raw = "https://github.com/crazy0x70/JustForward/releases/download/v1.2.3/justforward-agent-linux-amd64";
  assert.equal(
    applyGithubAccelerator(raw, accelerator),
    `https://mirror.example.com/${raw}`,
  );
  assert.deepEqual(githubDownloadCandidates(raw, accelerator), [
    `https://mirror.example.com/${raw}`,
    raw,
  ]);
});

test("does not prefix unrelated or already accelerated URLs", () => {
  assert.equal(applyGithubAccelerator("https://example.com/file", accelerator), "https://example.com/file");
  assert.equal(
    applyGithubAccelerator("https://mirror.example.com/https://github.com/org/repo", accelerator),
    "https://mirror.example.com/https://github.com/org/repo",
  );
});

test("normalizes base paths but rejects query strings and fragments", () => {
  assert.equal(normalizeGithubAcceleratorUrl(" https://mirror.example.com/proxy/// "), "https://mirror.example.com/proxy");
  assert.equal(normalizeGithubAcceleratorUrl("https://mirror.example.com/proxy?token=1"), "");
  assert.equal(normalizeGithubAcceleratorUrl("https://mirror.example.com/#proxy"), "");
});

test("panel updates require both the main accelerator and panel switch", () => {
  assert.deepEqual(panelUpdateGithubAccelerator({ enabled: true, panelUpdateEnabled: false, url: accelerator.url }), {
    enabled: false,
    url: "https://mirror.example.com",
  });
  assert.deepEqual(panelUpdateGithubAccelerator({ enabled: true, panelUpdateEnabled: true, url: accelerator.url }), {
    enabled: true,
    url: "https://mirror.example.com",
  });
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

test("builds GitHub-sourced agent install and uninstall commands without connecting to the panel installer endpoint", () => {
  const direct = buildAgentInstallerCommand({
    action: "install",
    panelUrl: "https://panel.example.com",
    token: "tok_abc",
  });
  assert.equal(
    direct,
    "curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh -s -- --panel 'https://panel.example.com' --token 'tok_abc'",
  );
  assert.doesNotMatch(direct, /\/api\/agent\/install\.sh/);

  const accelerated = buildAgentInstallerCommand({
    action: "install",
    panelUrl: "https://panel.example.com",
    token: "tok_abc",
    accelerator,
  });
  assert.equal(
    accelerated,
    "curl -fsSL 'https://mirror.example.com/https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh -s -- --panel 'https://panel.example.com' --token 'tok_abc' --github-accelerator 'https://mirror.example.com'",
  );

  assert.equal(
    buildAgentInstallerCommand({ action: "uninstall" }),
    "curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh -s -- --uninstall",
  );
  assert.equal(
    buildAgentInstallerCommand({ action: "uninstall", panelUrl: "https://panel.example.com" }),
    "curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh -s -- --uninstall --panel 'https://panel.example.com'",
  );
  assert.equal(
    buildAgentInstallerCommand({ action: "uninstall", panelUrl: "https://panel.example.com", accelerator }),
    "curl -fsSL 'https://mirror.example.com/https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh -s -- --uninstall --panel 'https://panel.example.com'",
  );
});
