import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("repository uses minimal standalone docker-compose.yml with no environment block and ./data bind mount", () => {
  assert.equal(fs.existsSync(path.join(process.cwd(), ".env.example")), false);
  const compose = fs.readFileSync(path.join(process.cwd(), "docker-compose.yml"), "utf8");

  assert.doesNotMatch(compose, /\$\{/);
  assert.doesNotMatch(compose, /^\s*environment:/m);
  assert.doesNotMatch(compose, /\bADMIN_PASSWORD\b/);
  assert.doesNotMatch(compose, /\bJWT_SECRET\b/);
  assert.doesNotMatch(compose, /\bJUSTFORWARD_SETUP_LANGUAGE\b/);
  assert.doesNotMatch(compose, /\bJUSTFORWARD_TRUST_PROXY\b/);
  assert.doesNotMatch(compose, /\bSQLITE_PATH\b/);
  assert.doesNotMatch(compose, /\bNODE_ENV\b/);
  assert.doesNotMatch(compose, /\bPORT:/);
  assert.doesNotMatch(compose, /\bBACKEND_PORT\b/);
  assert.doesNotMatch(compose, /\bjustforward-data\b/);
  assert.match(compose, /^\s+-\s+"54321:54321"/m);
  assert.match(compose, /^\s+-\s+"54322:54322"/m);
  assert.match(compose, /^\s+-\s+\.\/data:\/data$/m);
});

test("panel one-click installer scripts and single-file SEA runtime artifacts stay absent while Agent installer remains", () => {
  for (const removed of [
    "scripts/install-panel-docker.sh",
    "scripts/install-panel-local.sh",
    "scripts/start-panel.sh",
    "scripts/build-panel-sea.mjs",
    "scripts/prune-db-drivers.mjs",
    "scripts/prune-db-drivers.test.mjs",
    "server/seaEntry.ts",
    "server/seaBootstrap.ts",
    "server/runtimeMode.ts",
  ]) {
    assert.equal(fs.existsSync(path.join(process.cwd(), removed)), false, `${removed} must not exist`);
  }
  assert.equal(fs.existsSync(path.join(process.cwd(), "scripts/install-agent.sh")), true);
});

test("systemRouter, Settings, and releaseSources use Docker Compose commands and never reference removed panel scripts or GitHub accelerator", () => {
  const routerSource = fs.readFileSync(path.join(process.cwd(), "server/_core/systemRouter.ts"), "utf8");
  const settingsSource = fs.readFileSync(path.join(process.cwd(), "client/src/pages/Settings.tsx"), "utf8");
  const releaseSources = fs.readFileSync(path.join(process.cwd(), "shared/releaseSources.ts"), "utf8");

  for (const [label, source] of [
    ["systemRouter.ts", routerSource],
    ["Settings.tsx", settingsSource],
    ["releaseSources.ts", releaseSources],
  ] as const) {
    assert.doesNotMatch(source, /install-panel-docker\.sh/, `${label}: must not reference removed install-panel-docker.sh`);
    assert.doesNotMatch(source, /install-panel-local\.sh/, `${label}: must not reference install-panel-local.sh`);
    assert.doesNotMatch(source, /justforward-panel-linux-/, `${label}: must not reference single-file SEA panel binaries`);
    assert.doesNotMatch(source, /justforward-panel-v.*\.tar\.gz/, `${label}: must not reference portable panel tarballs`);
    assert.doesNotMatch(source, /panelBundleAsset/, `${label}: must not reference panelBundleAsset helpers`);
  }
  assert.match(releaseSources, /docker compose pull && docker compose up -d/);
  assert.match(routerSource, /installDockerPanelOverlayFromRegistry/);
  assert.match(routerSource, /probePreferredReleaseSource/);
  assert.doesNotMatch(settingsSource, /查看升级命令|版本回退|Docker 部署请使用一键升级脚本|Docker 部署端口由映射管理|githubAccelerator|GitHub 下载加速/);
});

test("Dockerfile Stage 3 hardcodes container defaults, exposes 54321 and 54322, runs via non-root entrypoint, and probes /api/database-health?probe=container", () => {
  const dockerfile = fs.readFileSync(path.join(process.cwd(), "Dockerfile"), "utf8");
  const runnerStage = dockerfile.slice(dockerfile.indexOf("AS runner"));
  assert.match(runnerStage, /NODE_ENV=production/);
  assert.match(runnerStage, /PORT=54321/);
  assert.match(runnerStage, /BACKEND_PORT=54322/);
  assert.match(runnerStage, /JUSTFORWARD_PORT_MANAGEMENT=docker/);
  assert.match(runnerStage, /DATABASE_CONFIG_PATH=\/data\/database\.json/);
  assert.match(runnerStage, /SQLITE_PATH=\/data\/justforward\.db/);
  assert.match(runnerStage, /JUSTFORWARD_IMAGE_VERSION=\$JUSTFORWARD_VERSION/);
  assert.match(runnerStage, /JUSTFORWARD_AGENT_VERSION=\$JUSTFORWARD_AGENT_VERSION/);
  assert.match(runnerStage, /EXPOSE 54321 54322/);
  assert.match(runnerStage, /groupadd --system --gid 10001 justforward/);
  assert.match(runnerStage, /useradd --system --uid 10001 --gid justforward/);
  assert.match(runnerStage, /ENTRYPOINT \["\/usr\/bin\/tini", "--", "\/usr\/local\/bin\/docker-entrypoint\.sh"\]/);
  assert.match(runnerStage, /HEALTHCHECK[\s\S]*\$\{PORT:-54321\}\/api\/database-health\?probe=container[\s\S]*\$\{BACKEND_PORT:-54322\}\/api\/database-health\?probe=container/);
});

test("docker-entrypoint.sh repairs root-owned data volume ownership when uid=0 and preserves direct --user execution", () => {
  const entrypoint = path.join(process.cwd(), "scripts/docker-entrypoint.sh");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-entrypoint-"));
  try {
    // 1. Non-root (--user) invocation runs command directly and normalizes "/" HOME.
    const nonRootData = path.join(tmpDir, "nonroot-data");
    const nonRootBinDir = path.join(tmpDir, "nonroot-mock-bin");
    fs.mkdirSync(nonRootBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(nonRootBinDir, "id"),
      "#!/bin/sh\nif [ \"$1\" = \"-u\" ]; then echo 10001; else /usr/bin/id \"$@\"; fi\n",
      { mode: 0o755 },
    );
    const nonRootRes = spawnSync(
      "/bin/sh",
      [entrypoint, process.execPath, "-e", "process.stdout.write(JSON.stringify({ home: process.env.HOME, arg: process.argv[1] }))", "ok-arg"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${nonRootBinDir}:${process.env.PATH || "/usr/bin:/bin"}`,
          HOME: "/",
          DATABASE_CONFIG_PATH: path.join(nonRootData, "database.json"),
          SQLITE_PATH: path.join(nonRootData, "panel.db"),
          JUSTFORWARD_LOG_DIR: path.join(nonRootData, "logs"),
        },
      },
    );
    assert.equal(nonRootRes.status, 0, nonRootRes.stderr);
    assert.deepEqual(JSON.parse(nonRootRes.stdout), { home: "/tmp", arg: "ok-arg" });
    assert.equal(fs.existsSync(path.join(nonRootData, "logs")), true);

    // 2. Simulated uid=0 container startup chowns data directories (never / or /app) and drops privileges via setpriv.
    const binDir = path.join(tmpDir, "mock-bin");
    const logFile = path.join(tmpDir, "calls.log");
    const customData = path.join(tmpDir, "upgrade-data");
    const dbAliasDir = path.join(tmpDir, "db-alias-dir");
    const portCfgDir = path.join(tmpDir, "port-cfg-dir");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(customData, { recursive: true });
    fs.writeFileSync(path.join(binDir, "id"), "#!/bin/sh\nif [ \"$1\" = \"-u\" ]; then echo 0; else /usr/bin/id \"$@\"; fi\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "chown"), `#!/bin/sh\nprintf 'chown:%s\\n' "$*" >> "${logFile}"\n`, { mode: 0o755 });
    fs.writeFileSync(
      path.join(binDir, "setpriv"),
      `#!/bin/sh\nprintf 'setpriv:%s|HOME=%s\\n' "$*" "$HOME" >> "${logFile}"\n`,
      { mode: 0o755 },
    );

    const rootRes = spawnSync("/bin/sh", [entrypoint], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
        HOME: "/root",
        DATABASE_CONFIG_PATH: "/app/database.json",
        DB_CONFIG_PATH: path.join(dbAliasDir, "database.json"),
        JUSTFORWARD_PORT_CONFIG_PATH: path.join(portCfgDir, "ports.json"),
        SQLITE_PATH: path.join(customData, "justforward.db"),
      },
    });
    assert.equal(rootRes.status, 0, rootRes.stderr);
    const calls = fs.readFileSync(logFile, "utf8");
    assert.match(calls, new RegExp(`chown:-R justforward:justforward ${customData.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(calls, new RegExp(`chown:-R justforward:justforward ${dbAliasDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(calls, new RegExp(`chown:-R justforward:justforward ${portCfgDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.doesNotMatch(calls, /chown:-R justforward:justforward \/app(\s|$)/);
    assert.match(calls, /setpriv:--reuid=justforward --regid=justforward --init-groups -- node dist\/index\.js\|HOME=\/app/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Settings synchronizes manual update check with sidebar notice via shared pending gate and cache writes", () => {
  const settingsSrc = fs.readFileSync(path.join(process.cwd(), "client/src/pages/Settings.tsx"), "utf8");
  const layoutSrc = fs.readFileSync(path.join(process.cwd(), "client/src/components/DashboardLayout.tsx"), "utf8");
  assert.match(settingsSrc, /setManualUpdateCheckPending\(true\)/);
  assert.match(settingsSrc, /utils\.system\.checkUpdate\.cancel\(undefined\)/);
  assert.match(settingsSrc, /utils\.system\.checkUpdate\.setData\(undefined,\s*fresh\)/);
  assert.match(settingsSrc, /utils\.system\.upgradeStatus\.setData\(undefined/);
  assert.match(layoutSrc, /useManualUpdateCheckPending\(\)/);
  assert.match(layoutSrc, /!manualUpdateCheckPending/);
});

test("build-agent-release.sh preserves writable go env GOCACHE before falling back to .cache/go-build", () => {
  const buildScript = fs.readFileSync(path.join(process.cwd(), "scripts/build-agent-release.sh"), "utf8");
  assert.match(buildScript, /GO_DEFAULT_GOCACHE="\$\(go env GOCACHE 2>\/dev\/null \|\| true\)"/);
  assert.match(buildScript, /GO_CACHE_ROOT="\$GO_DEFAULT_GOCACHE"/);
});
