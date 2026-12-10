import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const read = (file: string) => readFileSync(file, "utf8");
function markdownPages(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith(".")) return [];
    const path = join(directory, entry.name);
    return entry.isDirectory() ? markdownPages(path) : entry.name.endsWith(".md") ? [path] : [];
  });
}
const pages = ["README.md", "README.en.md", ...markdownPages("docs")];

test("all source documentation and READMEs have resolvable local file and image links", () => {
  for (const file of pages) {
    const prose = read(file).replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "");
    const targets = [
      ...Array.from(prose.matchAll(/\[[^\]]*\]\(([^)]+)\)/g), (match) => match[1]),
      ...Array.from(prose.matchAll(/\b(?:href|src)="([^"]+)"/g), (match) => match[1]),
    ];
    for (const rawTarget of targets) {
      const target = rawTarget.split("#")[0].split("?")[0];
      if (!target || /^[a-z]+:/i.test(target) || target.startsWith("/")) continue;
      const resolved = resolve(dirname(file), decodeURIComponent(target));
      // Generated during VitePress build, not a checked-in source file.
      if (resolved === resolve("docs/build-info.json")) continue;
      assert.ok(existsSync(resolved), `${file}: missing ${target}`);
    }
  }
});

test("removed legacy feature and non-Docker panel guides stay absent from docs and navigation", () => {
  const navigation = read("docs/.vitepress/config.mts");
  const index = read("docs/guide/index.md");
  for (const removed of [
    "payments",
    "billing",
    "affiliates",
    "plugins",
    "themes",
    "ddns",
    "google-login",
    "port-chains",
    "groups",
    "port-entry-groups.en",
    "mobile-app",
    "ssh-management",
    "support-tickets",
    "deploy-local",
  ]) {
    assert.ok(!existsSync(`docs/guide/${removed}.md`), `removed guide still exists: ${removed}.md`);
    assert.ok(!navigation.includes(`link: "/guide/${removed}"`), `navigation still links removed guide: ${removed}`);
    assert.ok(!index.includes(`./${removed}.md`), `docs index still links removed guide: ${removed}`);
  }
  assert.ok(!existsSync(".env.example"), "removed .env.example template must not remain");
  assert.ok(!existsSync("scripts/install-panel-docker.sh"), "removed panel Docker installer script must not remain");
  assert.ok(!existsSync("server/routers/setup.ts"), "removed setup wizard router must not remain");
  assert.ok(!existsSync("client/src/pages/Setup.tsx"), "removed Setup page must not remain");
  assert.ok(!existsSync("docs/guide/images"), "legacy docs/guide/images directory must not remain");
  assert.ok(!existsSync("docs/PAYMENT_CN.md"));
  assert.ok(!existsSync("docs/audits"));
  assert.ok(!existsSync("docs/reports"));

  for (const file of pages) {
    const text = read(file);
    assert.doesNotMatch(
      text,
      /\.env\.example\b|install-panel-docker\.sh|JUSTFORWARD_SETUP_LANGUAGE|JUSTFORWARD_TRUST_PROXY|--language\b|\/opt\/justforward-docker\b|justforward-data\b/,
      `${file}: contains removed panel installer, option, path, or .env.example reference`,
    );
    assert.doesNotMatch(
      text,
      /install-panel-local\.sh|justforward-panel-linux-|justforward-panel-v[^)\s`]*\.tar\.gz|\/opt\/justforward-panel|deploy-local(?:\.md|\.html)?/,
      `${file}: contains removed non-Docker panel installer or bundle reference`,
    );
  }
});

test("both READMEs document pure Docker Compose deployment, ./data mount, default JustForward login, ports 54321/54322, proxy, recovery and zero legacy branding", () => {
  const compose = read("docker-compose.yml");
  assert.match(compose, /^\s+-\s+"54321:54321"/m, "docker-compose.yml: must expose Web port 54321 by default");
  assert.match(compose, /^\s+-\s+"54322:54322"/m, "docker-compose.yml: must expose Agent port 54322 by default");

  for (const [file, counterpart] of [
    ["README.md", "README.en.md"],
    ["README.en.md", "README.md"],
  ]) {
    const text = read(file);
    const header = text.match(/^<div align="center">[\s\S]*?<\/div>/)?.[0] ?? "";
    assert.ok(header.length > 0, `${file}: must start with centered <div align="center"> header`);
    assert.ok(header.includes("./client/public/logo.svg"), `${file}: centered header missing ./client/public/logo.svg`);
    assert.ok(header.includes("<h1>JustForward</h1>"), `${file}: centered header missing <h1>JustForward</h1>`);
    assert.ok(text.includes(counterpart), `${file}: missing language link to ${counterpart}`);
    assert.ok(text.includes("54321:54321"), `${file}: missing default Web port mapping 54321:54321`);
    assert.ok(text.includes("54322:54322"), `${file}: missing optional Agent port mapping 54322:54322`);
    assert.ok(text.includes("./data"), `${file}: missing ./data directory documentation`);
    assert.ok(text.includes("JustForward"), `${file}: missing default login documentation`);
    assert.ok(
      text.includes("https://img.shields.io/github/v/release/crazy0x70/JustForward?include_prereleases&label=Release&color=0ea5e9"),
      `${file}: missing dynamic GitHub Release badge`,
    );
    assert.doesNotMatch(text, /\bv?0\.0\.1-rc\b/, `${file}: must not hardcode release version 0.0.1-rc`);
    assert.doesNotMatch(text, /\b(flux-panel|flvx|forwardx|poouo)\b/i, `${file}: contains legacy brand reference`);
    assert.doesNotMatch(text, /install-panel-docker\.sh/, `${file}: must not reference removed panel installer script`);
    assert.ok(text.includes("docker-compose.yml"), `${file}: missing docker-compose.yml reference`);
    for (const required of [
      "docker compose up -d",
      "docker compose pull",
      "reset-admin-password.js",
      "scripts/install-agent.sh",
      "proxyUrl",
      "socks5h://",
      "--proxy",
      "--version",
      "docs/guide/index.md",
    ]) {
      assert.ok(text.includes(required), `${file}: missing ${required}`);
    }
    assert.doesNotMatch(text, /\b(jfm|capacitor|android-apk|ios-ipa|2fa|totp)\b|双重验证|双因素/i, `${file}: contains removed mobile/jfm/2FA reference`);
    assert.doesNotMatch(text, /\/api\/agent\/install\.sh/, `${file}: must not instruct panel-hosted agent install`);
    assert.doesNotMatch(text, /选择[“"]自动[”"]|Select Automatic/);
  }
});

test("proxy and Docker deployment guides remain discoverable and removed SSH/mobile/local pages are absent", () => {
  const navigation = read("docs/.vitepress/config.mts");
  assert.ok(!navigation.includes('link: "/guide/ssh-management"'));
  assert.ok(!navigation.includes('link: "/guide/mobile-app"'));
  assert.ok(!navigation.includes('link: "/guide/deploy-local"'));
  assert.ok(navigation.includes('link: "/guide/deploy-docker"'));
  assert.ok(navigation.includes('link: "/guide/agent-proxy-manager"'));

  for (const file of ["docs/guide/upgrade-backup.md", "docs/guide/env-vars.md"]) {
    const text = read(file);
    assert.match(text, /GitHub.*CNB|CNB.*GitHub/, `${file}: must document automatic GitHub/CNB latency selection`);
    assert.ok(text.includes("docker.cnb.cool/crazy0x70/justforward"), `${file}: must document official CNB Docker mirror`);
    assert.doesNotMatch(text, /启用 GitHub 加速地址|面板更新使用加速站/, `${file}: must not reference removed GitHub accelerator toggles`);
    assert.doesNotMatch(text, /安装包检测/, `${file}: must not reference removed panel bundle detection`);
  }
});

test("repository uses MIT license consistently across LICENSE, package.json, docs and Dockerfile", () => {
  const license = read("LICENSE");
  assert.match(license, /^MIT License\b/);
  assert.ok(license.includes("Copyright (c) 2026 crazy0x70"));
  assert.doesNotMatch(license, /AGPL|Affero/i);

  const pkg = JSON.parse(read("package.json")) as { license?: string; scripts?: Record<string, string> };
  assert.equal(pkg.license, "MIT");

  for (const readme of ["README.md", "README.en.md"]) {
    const text = read(readme);
    assert.ok(
      text.includes("https://img.shields.io/badge/License-MIT-blue.svg"),
      `${readme}: missing MIT license badge`,
    );
    assert.match(
      text,
      /\[(?:MIT|LICENSE)\]\(\.?\/?LICENSE\)/,
      `${readme}: missing MIT license link`,
    );
    assert.doesNotMatch(text, /AGPL|Affero/i, `${readme}: contains leftover AGPL reference`);
  }

  assert.ok(!existsSync("CONTRIBUTING.md"));
  assert.ok(!existsSync("THIRD_PARTY_NOTICES.md"));

  const dockerfile = read("Dockerfile");
  assert.ok(dockerfile.includes('org.opencontainers.image.licenses="MIT"'));
  assert.ok(dockerfile.includes("COPY --from=builder /app/LICENSE ./LICENSE"));
  assert.ok(!dockerfile.includes("THIRD_PARTY_NOTICES.md"));

  const releaseWorkflow = read(".github/workflows/build-release.yml");
  assert.ok(releaseWorkflow.includes("/app/LICENSE"));
  assert.ok(!releaseWorkflow.includes("THIRD_PARTY_NOTICES.md"));
});

test("local changelog files, release-notes scripts and obsolete workflow steps remain absent", () => {
  for (const removed of [
    "CHANGELOG.md",
    "CHANGELOG.en.md",
    "scripts/extract-release-notes.mjs",
    "scripts/release-notes.test.mjs",
  ]) {
    assert.ok(!existsSync(removed), `removed file must not exist: ${removed}`);
  }

  const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
  assert.equal(pkg.scripts?.["test:release-notes"], undefined);
  assert.ok(
    pkg.scripts?.["check:versions"]?.includes("scripts/check-versions.test.mjs"),
    "check:versions must run scripts/check-versions.test.mjs",
  );

  for (const docFile of ["README.md", "README.en.md", "docs/guide/releases.md"]) {
    assert.doesNotMatch(read(docFile), /CHANGELOG\.md|CHANGELOG\.en\.md/i, `${docFile}: must not reference local CHANGELOG files`);
  }

  const releasesDoc = read("docs/guide/releases.md");
  assert.ok(releasesDoc.includes("--notes-file"));

  const tunnelsDoc = read("docs/guide/tunnels.md");
  assert.ok(tunnelsDoc.includes("起始端口") && tunnelsDoc.includes("结束端口"));
  assert.ok(tunnelsDoc.includes("普通用户"));

  const releaseWorkflow = read(".github/workflows/build-release.yml");
  assert.doesNotMatch(releaseWorkflow, /test:release-notes|RELEASE_NOTES\.md|CHANGELOG|HAS_NOTES|extract-release-notes|--generate-notes/);
  assert.ok(releaseWorkflow.includes("--notes-file"));
  const envVarsDoc = read("docs/guide/env-vars.md");
  assert.doesNotMatch(envVarsDoc, /\bJUSTFORWARD_TRUST_PROXY\b|\bJUSTFORWARD_SETUP_LANGUAGE\b|\bJWT_SECRET\b/);
  assert.ok(read("docs/guide/reverse-proxy.md").includes("loopback, linklocal, uniquelocal"));
  assert.doesNotMatch(read("docs/guide/database.md"), /仓库原始 Compose 不包含/);
});

test("GitHub Actions separates continuous CI verification (ci.yml) from release publishing (build-release.yml)", () => {
  const workflowFiles = readdirSync(".github/workflows").sort();
  assert.deepEqual(workflowFiles, ["build-release.yml", "ci.yml"]);

  const ciWorkflow = read(".github/workflows/ci.yml");
  assert.match(ciWorkflow, /\bpull_request\s*:/, "ci.yml: must trigger on pull_request");
  assert.match(ciWorkflow, /\bbranches\s*:\s*\n\s*-\s*main\b/, "ci.yml: must trigger on push to main");
  assert.match(ciWorkflow, /pnpm check:versions/);
  assert.match(ciWorkflow, /pnpm exec tsc -p scripts\/load-test\/tsconfig\.json --noEmit/);
  assert.match(ciWorkflow, /pnpm build/);
  assert.match(ciWorkflow, /pnpm docs:build/);
  assert.match(ciWorkflow, /cd agent && go vet \.\/\.\.\. && go test \.\/\.\.\./);

  const releaseWorkflow = read(".github/workflows/build-release.yml");
  assert.ok(releaseWorkflow.includes("workflow_dispatch"), "build-release.yml: must support workflow_dispatch");
  assert.match(releaseWorkflow, /\btags\s*:/, "build-release.yml: must support tag triggers");
  assert.doesNotMatch(releaseWorkflow, /\bpull_request\s*:/, "build-release.yml: must not trigger on pull_request");
  assert.doesNotMatch(releaseWorkflow, /\bbranches\s*:/, "build-release.yml: must not trigger on branch pushes");
  assert.doesNotMatch(releaseWorkflow, /^\s*agent_version\s*:/m, "build-release.yml: must not define separate agent_version input/output");
  assert.match(releaseWorkflow, /DOCKER_BUILD_SUMMARY:\s*["']false["']/, "build-release.yml: must disable Docker build summary");
  assert.match(releaseWorkflow, /docker pull --platform "\$\{PLATFORM\}"/, "build-release.yml: must pass --platform when pulling image digest");

  for (const job of ["version:", "build-panel:", "build-agent:", "docker-build:", "docker-merge:", "release:", "docs:"]) {
    assert.match(releaseWorkflow, new RegExp(`^  ${job}$`, "m"), `build-release.yml: missing job ${job}`);
  }
});

test("every repository test file is wired into package.json scripts", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
  const testScriptBody = Object.entries(pkg.scripts ?? {})
    .filter(([name]) => name.includes("test") || name === "check:versions")
    .map(([, cmd]) => cmd)
    .join("\n");

  function collectTests(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) return [];
      const fullPath = join(directory, entry.name).replaceAll("\\", "/");
      if (entry.isDirectory()) return collectTests(fullPath);
      return /\.test\.(?:ts|tsx|mjs)$/.test(entry.name) ? [fullPath] : [];
    });
  }

  const unreferenced = ["server", "client", "shared", "scripts"]
    .flatMap((dir) => collectTests(dir))
    .filter((testFile) => !testScriptBody.includes(testFile));

  assert.deepEqual(unreferenced, [], `Orphaned test files missing from package.json scripts: ${unreferenced.join(", ")}`);
});

test("build-release.yml enforces Docker-only panel deployment, publishes verified Agent and GOST release assets, and pins docs commit to tag_sha", () => {
  const releaseWorkflow = read(".github/workflows/build-release.yml");
  const buildPanelJob = releaseWorkflow.slice(
    releaseWorkflow.indexOf("  build-panel:"),
    releaseWorkflow.indexOf("  build-agent:"),
  );
  const buildAgentJob = releaseWorkflow.slice(
    releaseWorkflow.indexOf("  build-agent:"),
    releaseWorkflow.indexOf("  docker-build:"),
  );
  const dockerMergeJob = releaseWorkflow.slice(
    releaseWorkflow.indexOf("  docker-merge:"),
    releaseWorkflow.indexOf("  release:"),
  );
  const releaseJob = releaseWorkflow.slice(
    releaseWorkflow.indexOf("  release:"),
    releaseWorkflow.indexOf("  docs:"),
  );
  const docsJob = releaseWorkflow.slice(releaseWorkflow.indexOf("  docs:"));

  assert.match(buildPanelJob, /^\s+needs:\s*version$/m);
  assert.match(buildPanelJob, /bash -n scripts\/\*\.sh/);
  assert.match(buildPanelJob, /sh -n scripts\/install-agent\.sh scripts\/migrate-agent-legacy\.sh/);
  assert.match(buildPanelJob, /pnpm build/);
  assert.match(buildPanelJob, /node dist\/reset-admin-password\.js --help/);
  assert.match(buildPanelJob, /node dist\/migrate-legacy\.js --help/);
  assert.match(buildPanelJob, /pnpm test:deployment-docs/);
  assert.doesNotMatch(
    buildPanelJob,
    /install-panel-local\.sh|start-panel\.sh|prune-db-drivers|build-panel-sea|justforward-panel-bundle|justforward-panel-linux-|justforward-panel-v|unofficial-builds\.nodejs\.org/,
  );

  assert.match(buildAgentJob, /cd agent && go vet \.\/\.\.\. && go test \.\/\.\.\./);
  assert.equal(releaseWorkflow.match(/scripts\/build-agent-release\.sh/g)?.length, 1);

  assert.match(dockerMergeJob, /^\s+needs:\s*\[version,\s*build-panel,\s*docker-build\]$/m);
  assert.match(releaseJob, /^\s+needs:\s*\[version,\s*build-panel,\s*build-agent,\s*docker-merge\]$/m);
  assert.doesNotMatch(
    releaseJob,
    /justforward-panel-bundle|dist\/panel|justforward-panel-linux-|justforward-panel-v/,
  );
  assert.match(releaseJob, /sha256sum -c SHA256SUMS/);
  assert.match(releaseJob, /cp dist\/agent\/SHA256SUMS dist\/SHA256SUMS/);
  for (const requiredAsset of [
    "dist/agent/justforward-agent-linux-amd64",
    "dist/agent/justforward-agent-linux-arm64",
    "dist/agent/gost-amd64",
    "dist/agent/gost-arm64",
    "dist/agent/realm-amd64",
    "dist/agent/realm-arm64",
    "dist/SHA256SUMS",
  ]) {
    assert.ok(releaseJob.includes(`"${requiredAsset}"`), `release job missing asset ${requiredAsset}`);
  }
  assert.doesNotMatch(releaseWorkflow, /better-sqlite3/);

  assert.match(docsJob, /JUSTFORWARD_COMMIT:\s*\$\{\{\s*needs\.version\.outputs\.tag_sha\s*\}\}/);
  assert.match(docsJob, /GITHUB_SHA:\s*\$\{\{\s*needs\.version\.outputs\.tag_sha\s*\}\}/);
  assert.equal(
    docsJob.match(/EXPECTED_COMMIT:\s*\$\{\{\s*needs\.version\.outputs\.tag_sha\s*\}\}/g)?.length,
    2,
    "docs job must verify EXPECTED_COMMIT against needs.version.outputs.tag_sha in both local and published checks",
  );
  assert.doesNotMatch(docsJob, /\$\{\{\s*github\.sha\s*\}\}|process\.env\.GITHUB_SHA/);
  assert.match(docsJob, /!fs\.existsSync\("docs\/\.vitepress\/dist\/guide\/deploy-local\.html"\)/);

  const dockerfile = read("Dockerfile");
  assert.doesNotMatch(dockerfile, /AS agent-assets|AS prod-deps/);
  const runnerStage = dockerfile.slice(dockerfile.indexOf("AS runner"));
  assert.doesNotMatch(runnerStage, /node_modules|dist\/agent|drizzle|sea-entry/);
});
