import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { generateInstallScript } from "./agentInstallScripts";

const bash = ["bash", "C:/Program Files/Git/bin/bash.exe"].find((binary) =>
  spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0,
);

function posixMockCommand(customVChecks: string) {
  return `
posix_find_in_path() {
  _p_name="$1"
  _p_old_ifs="$IFS"
  IFS=":"
  for _p_dir in $PATH; do
    [ -n "$_p_dir" ] || _p_dir="."
    if [ -x "$_p_dir/$_p_name" ] && [ ! -d "$_p_dir/$_p_name" ]; then
      IFS="$_p_old_ifs"
      printf '%s\\n' "$_p_dir/$_p_name"
      return 0
    fi
  done
  IFS="$_p_old_ifs"
  return 1
}
command() {
  if [ "\${1:-}" = "-v" ]; then
${customVChecks}
    if _p_found="$(posix_find_in_path "\${2:-}")"; then
      printf '%s\\n' "$_p_found"
      return 0
    fi
    if type "\${2:-}" >/dev/null 2>&1; then
      printf '%s\\n' "\${2:-}"
      return 0
    fi
    return 1
  fi
  if _p_exe="$(posix_find_in_path "\${1:-}")"; then
    shift
    "$_p_exe" "$@"
    return $?
  fi
  return 127
}`;
}

test("generated install script supports minimal Alpine bootstrap, OpenRC priority, GODEBUG=disablethp=1, GitHub Releases download, and fail-closed SHA-256", () => {
  const script = generateInstallScript("https://panel.example.com", {
    defaultToken: "tok_test_123",
  });
  assert.ok(script.startsWith("#!/bin/sh\n"), "script must start with POSIX #!/bin/sh for minimal Alpine");
  assert.match(script, /apk add --no-cache bash curl ca-certificates jq/);
  assert.match(script, /\/etc\/alpine-release/);
  assert.match(script, /is_openrc_host/);
  assert.match(script, /Environment=GODEBUG=disablethp=1/);
  assert.match(script, /sha256sum/);
  assert.match(script, /verify_binary_sha256/);
  assert.match(script, /releases\/download\//);
  assert.match(script, /SHA256SUMS/);
  assert.match(script, /resolve_latest_release_version/);
  assert.match(script, /--version/);
  assert.equal(script.includes("/api/agent/assets/"), false, "script must not download assets from the panel");
  assert.equal(script.includes("JUSTFORWARD_AGENT_PANEL_FIRST"), false, "panel-first install toggle must be removed");
});

test("generated install script omits hardcoded release and fallback versions in dev mode", () => {
  const script = generateInstallScript("https://panel.example.com", {
    releaseVersion: "dev",
  });
  assert.ok(script.includes('RELEASE_VERSION="${JUSTFORWARD_AGENT_RELEASE_VERSION:-}"'));
  assert.equal(script.includes('FALLBACK_RELEASE_VERSION="${FALLBACK_RELEASE_VERSION:-'), false);
  assert.equal(script.includes("0.0.1-rc"), false);
  assert.equal(script.includes("0.0.0-dev"), true); // inside is_valid_release_version rejection guard
});

test("generated install script embeds release and previous fallback version when built with a release semver", () => {
  const script = generateInstallScript("https://panel.example.com", {
    releaseVersion: "1.4.3",
  });
  assert.ok(script.includes('RELEASE_VERSION="${JUSTFORWARD_AGENT_RELEASE_VERSION:-1.4.3}"'));
  assert.ok(script.includes('FALLBACK_RELEASE_VERSION="${FALLBACK_RELEASE_VERSION:-1.4.2}"'));

  const prereleaseScript = generateInstallScript("https://panel.example.com", {
    releaseVersion: "v1.4.3-rc.1",
  });
  assert.ok(prereleaseScript.includes('RELEASE_VERSION="${JUSTFORWARD_AGENT_RELEASE_VERSION:-1.4.3-rc.1}"'));
  assert.ok(prereleaseScript.includes('FALLBACK_RELEASE_VERSION="${FALLBACK_RELEASE_VERSION:-}"'));
});

test("generated install script contains zero fxp, nginx, mimic, or panelMigration logic", () => {
  const script = generateInstallScript("https://panel.example.com");
  for (const forbidden of [
    "justforward-fxp",
    "JUSTFORWARD_INSTALL_NGINX",
    "install_selected_nginx",
    "ensure_nginx_runtime",
    "JUSTFORWARD_INSTALL_MIMIC",
    "prompt_install_mimic",
    "install-mimic.sh",
    "panelMigrationId",
  ]) {
    assert.equal(script.includes(forbidden), false, `script must not contain ${forbidden}`);
  }
});

test("standalone scripts/install-agent.sh parses --version and dynamically resolves latest release via API or redirect with accelerator fallback", (t) => {
  if (!bash) {
    t.skip("Bash unavailable");
    return;
  }
  const source = fs.readFileSync("scripts/install-agent.sh", "utf8");
  assert.ok(source.includes('RELEASE_VERSION="${JUSTFORWARD_AGENT_RELEASE_VERSION:-}"'));
  assert.equal(source.includes("0.0.1-rc"), false, "install-agent.sh must not hardcode 0.0.1-rc");

  const start = source.indexOf("is_enabled_value() {");
  const end = source.indexOf("show_help() {");
  assert.ok(start >= 0 && end > start);
  const helpers = source.slice(start, end);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-install-agent-test-"));
  try {
    const runSnippet = (body: string) =>
      spawnSync(bash, ["-euo", "pipefail", "-c", `
GITHUB_REPO="https://github.com/crazy0x70/JustForward"
RELEASE_VERSION=""
GITHUB_ACCELERATOR_URL=""
GITHUB_ACCELERATOR_ENABLED="false"
JUSTFORWARD_CURL_CONNECT_TIMEOUT=5
CONFIG_DIR="${tmpDir}/cfg"
LEGACY_CONFIG_DIR="${tmpDir}/legacy"
PANEL_EXPLICIT="false"
TOKEN_EXPLICIT="false"
PROXY_EXPLICIT="false"
${helpers}
${body}
`], { encoding: "utf8", timeout: 10_000 });

    // 1. Explicit --version strips leading v and skips network
    const explicit = runSnippet(`
configure_options_and_proxy --panel https://panel.example.com --token tok --version v2.1.0-rc.1
ensure_release_version
printf '%s' "$RELEASE_VERSION"
`);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(explicit.stdout, "2.1.0-rc.1");

    // 2. Dynamic API resolution with accelerator fallback to direct GitHub
    const apiFallback = runSnippet(`
GITHUB_ACCELERATOR_URL="https://mirror.example.com"
GITHUB_ACCELERATOR_ENABLED="true"
curl() {
  local url=""
  for arg in "$@"; do
    case "$arg" in http://*|https://*) url="$arg" ;; esac
  done
  if [[ "$url" == https://mirror.example.com/* ]]; then return 22; fi
  if [[ "$url" == "https://api.github.com/repos/crazy0x70/JustForward/releases/latest" ]]; then
    printf '{"tag_name":"v1.8.0"}'
    return 0
  fi
  return 1
}
ensure_release_version
printf '%s' "$RELEASE_VERSION"
`);
    assert.equal(apiFallback.status, 0, apiFallback.stderr);
    assert.equal(apiFallback.stdout, "1.8.0");

    // 3. Redirect /releases/latest resolves without hitting api.github.com
    const redirectFallback = runSnippet(`
curl() {
  local url=""
  for arg in "$@"; do
    case "$arg" in http://*|https://*) url="$arg" ;; esac
  done
  if [[ "$url" == *api.github.com* ]]; then return 22; fi
  if [[ "$url" == "https://github.com/crazy0x70/JustForward/releases/latest" ]]; then
    printf 'https://github.com/crazy0x70/JustForward/releases/tag/v1.9.2-rc.1'
    return 0
  fi
  return 1
}
ensure_release_version
printf '%s' "$RELEASE_VERSION"
`);
    assert.equal(redirectFallback.status, 0, redirectFallback.stderr);
    assert.equal(redirectFallback.stdout, "1.9.2-rc.1");

    // 4. Pre-release-only repo falls back to /releases?per_page=15 (skipping runtime-v* and drafts)
    const prereleasePayload = JSON.stringify([
      { tag_name: "runtime-v3.3.3-justforward.1", draft: false, prerelease: false },
      { tag_name: "v0.2.0-rc.1", draft: true, prerelease: true },
      { tag_name: "v0.1.0-rc.1", draft: false, prerelease: true },
    ]);
    const prereleaseFallback = runSnippet(`
curl() {
  local url=""
  for arg in "$@"; do
    case "$arg" in http://*|https://*) url="$arg" ;; esac
  done
  case "$url" in
    https://github.com/*/releases/latest)
      printf 'https://github.com/crazy0x70/JustForward/releases'
      return 0
      ;;
    https://api.github.com/*/releases/latest) return 22 ;;
    https://api.github.com/*/releases\\?per_page=15)
      printf '%s' ${JSON.stringify(prereleasePayload)}
      return 0
      ;;
    *) return 22 ;;
  esac
}
ensure_release_version
printf '%s' "$RELEASE_VERSION"
`);
    assert.equal(prereleaseFallback.status, 0, prereleaseFallback.stderr);
    assert.equal(prereleaseFallback.stdout, "0.1.0-rc.1");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("generated POSIX sh agent install script passes sh -n and resolves pre-releases via /releases?per_page=15", (t) => {
  const shCheck = spawnSync("/bin/sh", ["-c", "true"], { encoding: "utf8" });
  if (shCheck.status !== 0) {
    t.skip("/bin/sh unavailable");
    return;
  }
  const script = generateInstallScript("https://panel.example.com", { releaseVersion: "dev" });
  const syntax = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8", timeout: 5000 });
  assert.equal(syntax.status, 0, syntax.stderr);

  const helperStart = script.indexOf("is_enabled_value() {");
  const helperEnd = script.indexOf("fetch_expected_sha256() {");
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helpers = script.slice(helperStart, helperEnd);
  const payload = JSON.stringify([
    { tag_name: "runtime-v3.3.3-justforward.1", draft: false },
    { tag_name: "v0.2.0-rc.1", draft: true },
    { tag_name: "v0.1.0-rc.1", draft: false, prerelease: true },
  ]);
  const res = spawnSync("/bin/sh", ["-e", "-c", `
GITHUB_REPO="https://github.com/crazy0x70/JustForward"
RELEASE_VERSION=""
GITHUB_ACCELERATOR_ENABLED="false"
GITHUB_ACCELERATOR_URL=""
JUSTFORWARD_CURL_CONNECT_TIMEOUT=5
${helpers}
curl() {
  URL=""
  for ARG in "$@"; do
    case "$ARG" in http://*|https://*) URL="$ARG" ;; esac
  done
  case "$URL" in
    https://github.com/*/releases/latest) printf 'https://github.com/crazy0x70/JustForward/releases'; return 0 ;;
    https://api.github.com/*/releases/latest) return 22 ;;
    https://api.github.com/*/releases\\?per_page=15) printf '%s' ${JSON.stringify(payload)}; return 0 ;;
    *) return 22 ;;
  esac
}
ensure_release_version
printf '%s' "$RELEASE_VERSION"
`], { encoding: "utf8", timeout: 10_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, "0.1.0-rc.1");
});

function sliceBetween(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing end marker: ${endMarker} after ${startMarker}`);
  return source.slice(start, end);
}

test("repo scripts and generated install script are pure POSIX sh without local keyword", () => {
  const shCheck = spawnSync("/bin/sh", ["-c", "true"], { encoding: "utf8" });
  assert.equal(shCheck.status, 0, "/bin/sh must be available");

  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const migrateSh = fs.readFileSync("scripts/migrate-agent-legacy.sh", "utf8");
  const generated = generateInstallScript("https://panel.example.com", { defaultToken: "tok_abc" });

  for (const [name, content] of [
    ["scripts/install-agent.sh", installSh],
    ["scripts/migrate-agent-legacy.sh", migrateSh],
    ["generated install script", generated],
  ] as const) {
    assert.ok(content.startsWith("#!/bin/sh\n"), `${name} must start with #!/bin/sh`);
    const syntax = spawnSync("/bin/sh", ["-n"], { input: content, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, `${name} sh -n failed: ${syntax.stderr}`);
    const nonCommentLines = content
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    assert.doesNotMatch(nonCommentLines, /(^|[;&|\s])local\s+[A-Za-z_]/m, `${name} must not use non-POSIX local keyword`);
  }

  for (const needle of ["ipset", "conntrack", "zypper", "pacman", "restorecon", "rc_ulimit", "--no-service", "start_background_nohup", "openssl dgst -sha256", "run_wget", "curl-minimal"]) {
    assert.ok(installSh.includes(needle), `scripts/install-agent.sh missing ${needle}`);
  }
  for (const needle of ["--no-service", "start_background_nohup", "openssl dgst -sha256", "run_wget", "curl-minimal"]) {
    assert.ok(generated.includes(needle), `generated script missing ${needle}`);
  }
});

test("generated and repo SysV init scripts pass sh -n and execute start/status/stop cleanly without sh -c quoting bugs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-sysv-test-"));
  try {
    const mockBin = path.join(dir, "justforward-agent");
    const cfgDir = path.join(dir, "etc", "justforward");
    const initDir = path.join(dir, "etc", "init.d");
    const runDir = path.join(dir, "var", "run");
    const logDir = path.join(dir, "var", "log");
    const markerFile = path.join(dir, "started-args.txt");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(initDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ serverUrl: "https://panel.example.com", token: "tok" }));
    fs.writeFileSync(mockBin, `#!/bin/sh
printf '%s|%s\\n' "$*" "\${GODEBUG:-}" > "${markerFile.replace(/\\/g, "/")}"
trap 'exit 0' TERM INT
while true; do sleep 1; done
`, { mode: 0o755 });

    const generated = generateInstallScript("https://panel.example.com", { defaultToken: "tok" });
    const genSysvFn = sliceBetween(generated, "write_agent_sysv_service() {", "write_agent_service() {")
      .replaceAll("/etc/init.d/", `${initDir.replace(/\\/g, "/")}/`)
      .replaceAll("/var/run/", `${runDir.replace(/\\/g, "/")}/`)
      .replaceAll("/var/log/", `${logDir.replace(/\\/g, "/")}/`);

    const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
    const repoServiceFn = sliceBetween(installSh, "write_agent_sysv_service() {", "start_background_nohup() {")
      .replaceAll("/etc/init.d/", `${initDir.replace(/\\/g, "/")}/`)
      .replaceAll("/var/run/", `${runDir.replace(/\\/g, "/")}/`)
      .replaceAll("/var/log/", `${logDir.replace(/\\/g, "/")}/`);

    const cases = [
      { label: "generated", serviceName: "justforward-gen", snippet: `${genSysvFn}\nwrite_agent_sysv_service` },
      { label: "repo", serviceName: "justforward-repo", snippet: `current_service_manager() { echo "sysv"; }\n${repoServiceFn}\nwrite_agent_service` },
    ];

    for (const c of cases) {
      fs.rmSync(markerFile, { force: true });
      const initScriptPath = path.join(initDir, c.serviceName);
      const pidFilePath = path.join(runDir, `${c.serviceName}.pid`);
      const genRes = spawnSync("/bin/sh", ["-e", "-c", `
SERVICE_NAME="${c.serviceName}"
GO_AGENT_BIN="${mockBin.replace(/\\/g, "/")}"
CONFIG_DIR="${cfgDir.replace(/\\/g, "/")}"
PID_FILE="${pidFilePath.replace(/\\/g, "/")}"
LOG_DIR="${logDir.replace(/\\/g, "/")}"
STATE_DIR="${path.join(dir, "state").replace(/\\/g, "/")}"
NO_SERVICE="false"
${c.snippet}
`], { encoding: "utf8", timeout: 10_000 });
      assert.equal(genRes.status, 0, `${c.label} write failed: ${genRes.stderr}`);

      const generatedSysv = fs.readFileSync(initScriptPath, "utf8");
      const shSyntax = spawnSync("/bin/sh", ["-n", initScriptPath], { encoding: "utf8", timeout: 5000 });
      assert.equal(shSyntax.status, 0, `${c.label} SysV sh -n failed: ${shSyntax.stderr}\n${generatedSysv}`);

      const startRes = spawnSync("/bin/sh", [initScriptPath, "start"], { encoding: "utf8", timeout: 15_000 });
      assert.equal(startRes.status, 0, `${c.label} start failed: ${startRes.stdout}\n${startRes.stderr}`);
      // SysV start() backgrounds via `nohup ... &`, so poll markerFile in JS without spawning dozens of extra processes under heavy test concurrency.
      const deadline = Date.now() + 15_000;
      let markerReady = false;
      while (Date.now() < deadline) {
        if (fs.existsSync(markerFile) && fs.statSync(markerFile).size > 0) {
          markerReady = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const errLogPath = path.join(logDir, `${c.serviceName}-stderr.log`);
      const errLog = fs.existsSync(errLogPath) ? fs.readFileSync(errLogPath, "utf8") : "";
      assert.equal(
        markerReady,
        true,
        `${c.label} mocked binary did not write markerFile.\nstderr log:\n${errLog}\nsysv script:\n${generatedSysv}`,
      );
      assert.equal(
        fs.readFileSync(markerFile, "utf8").trim(),
        `-config ${cfgDir.replace(/\\/g, "/")}/config.json|disablethp=1`,
      );

      const statusRes = spawnSync("/bin/sh", [initScriptPath, "status"], { encoding: "utf8", timeout: 10_000 });
      assert.equal(statusRes.status, 0, `${c.label} status failed: ${statusRes.stdout}\n${statusRes.stderr}`);

      const stopRes = spawnSync("/bin/sh", [initScriptPath, "stop"], { encoding: "utf8", timeout: 15_000 });
      assert.equal(stopRes.status, 0, `${c.label} stop failed: ${stopRes.stdout}\n${stopRes.stderr}`);

      const afterStop = spawnSync("/bin/sh", [initScriptPath, "status"], { encoding: "utf8", timeout: 10_000 });
      assert.notEqual(afterStop.status, 0, `${c.label} status should fail after stop`);
    }
  } finally {
    for (const name of ["justforward-gen.pid", "justforward-repo.pid"]) {
      const p = path.join(dir, "var", "run", name);
      if (fs.existsSync(p)) {
        const pid = Number.parseInt(fs.readFileSync(p, "utf8").trim(), 10);
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, "SIGKILL"); } catch { /* already stopped */ }
        }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("generated and repo scripts reject unknown --* flags, conflicting actions, and extra positional arguments before touching config", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-cli-parse-"));
  try {
    const cfgDir = path.join(dir, "cfg");
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfgFile = path.join(cfgDir, "config.json");
    const originalConfig = JSON.stringify({ serverUrl: "https://panel.example.com", token: "keep_me_safe" });
    fs.writeFileSync(cfgFile, originalConfig);

    const generated = generateInstallScript("https://panel.example.com", { defaultToken: "default_should_not_overwrite" });
    const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
    const badInvocations = [
      ["--upgrade", "--unknown-flag"],
      ["--upgrade", "--uninstall"],
      ["--upgrade", "unexpected-extra"],
      ["install", "tok_1", "unexpected-extra"],
      ["--token", "tok_1", "install", "unexpected-extra"],
      ["--token", "tok_1", "unknown-action"],
      ["--unknown-action"],
      ["--token"],
      ["--version="],
    ];

    for (const [label, scriptSource] of [["generated", generated], ["repo", installSh]] as const) {
      const parseSection = sliceBetween(scriptSource, "is_enabled_value() {", "show_help() {");
      for (const args of badInvocations) {
        const res = spawnSync("/bin/sh", ["-e", "-c", `
CONFIG_DIR="${cfgDir.replace(/\\/g, "/")}"
LEGACY_CONFIG_DIR="${path.join(dir, "legacy").replace(/\\/g, "/")}"
PANEL_URL=""
PANEL_URL_EXPLICIT="false"
TOKEN_EXPLICIT="false"
PROXY_EXPLICIT="false"
NO_SERVICE="false"
RELEASE_VERSION=""
GITHUB_ACCELERATOR_URL=""
GITHUB_ACCELERATOR_ENABLED="false"
show_help() { echo "HELP"; }
${parseSection}
configure_options_and_proxy "$@"
` , "install-agent.sh", ...args], {
          encoding: "utf8",
          timeout: 5000,
        });
        assert.notEqual(res.status, 0, `${label} parser should reject: ${args.join(" ")}`);
        assert.equal(fs.readFileSync(cfgFile, "utf8"), originalConfig);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("read_json_string_field awk fallback and config updates fail closed and unescape JSON strings", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-json-field-"));
  try {
    const generated = generateInstallScript("https://panel.example.com", { defaultToken: "tok" });
    const readJsonGen = sliceBetween(generated, "read_json_string_field() {", "validate_proxy_url() {");
    const configProxyGen = sliceBetween(generated, "validate_proxy_url() {", "configure_options_and_proxy() {");

    const validFile = path.join(dir, "valid.json");
    const emptyFile = path.join(dir, "empty.json");
    const invalidFile = path.join(dir, "invalid.json");
    const nonStringFile = path.join(dir, "nonstring.json");
    fs.writeFileSync(validFile, '{"token":"tok\\\\\\"\\n\\t\\u003a","empty":null,"num":42}');
    fs.writeFileSync(emptyFile, "");
    fs.writeFileSync(invalidFile, "{bad");
    fs.writeFileSync(nonStringFile, '{"token":123}');

    // Force awk fallback by shadowing jq and python3.
    const awkPrefix = `
${posixMockCommand(`    if [ "\${2:-}" = "jq" ] || [ "\${2:-}" = "python3" ]; then return 1; fi`)}
${readJsonGen}
`;
    const okRes = spawnSync("/bin/sh", ["-e", "-c", `${awkPrefix}\nVAL="$(read_json_string_field "${validFile.replace(/\\/g, "/")}" "token")"\nprintf '%s' "$VAL"`], { encoding: "utf8" });
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(okRes.stdout, 'tok\\"\n\t:');

    const nullRes = spawnSync("/bin/sh", ["-e", "-c", `${awkPrefix}\nVAL="$(read_json_string_field "${validFile.replace(/\\/g, "/")}" "empty")"\nprintf 'LEN=%d' "\${#VAL}"`], { encoding: "utf8" });
    assert.equal(nullRes.status, 0, nullRes.stderr);
    assert.equal(nullRes.stdout, "LEN=0");

    for (const [label, filePath] of [["empty", emptyFile], ["invalid", invalidFile], ["nonstring", nonStringFile]] as const) {
      const badRes = spawnSync("/bin/sh", ["-c", `${awkPrefix}\nread_json_string_field "${filePath.replace(/\\/g, "/")}" "token"`], { encoding: "utf8" });
      assert.notEqual(badRes.status, 0, `${label} file should fail closed`);
    }

    // configure_proxy_env must fail closed on malformed config.json
    const badCfgDir = path.join(dir, "badcfg");
    fs.mkdirSync(badCfgDir, { recursive: true });
    fs.writeFileSync(path.join(badCfgDir, "config.json"), "{broken");
    const proxyRes = spawnSync("/bin/sh", ["-c", `
ACTION="install"
PROXY_EXPLICIT="false"
CONFIG_DIR="${badCfgDir.replace(/\\/g, "/")}"
LEGACY_CONFIG_DIR="${path.join(dir, "nolegacy").replace(/\\/g, "/")}"
JUSTFORWARD_AGENT_PROXY=""
log_error() { printf '%s\\n' "$*" >&2; }
${readJsonGen}
${configProxyGen}
configure_proxy_env
`], { encoding: "utf8" });
    assert.notEqual(proxyRes.status, 0, "configure_proxy_env must fail closed when config.json is invalid");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("socks5h proxy does not export http_proxy/https_proxy or pass proxy vars to wget, and BusyBox wget fallback works", () => {
  const generated = generateInstallScript("https://panel.example.com", { defaultToken: "tok" });
  const exportProxyGen = sliceBetween(generated, "validate_proxy_url() {", "configure_options_and_proxy() {");
  const netHelpersGen = sliceBetween(generated, "run_wget() {", "extract_release_tags_from_json() {");

  const proxyEnvRes = spawnSync("/bin/sh", ["-e", "-c", `
ACTION="install"
PROXY_EXPLICIT="true"
CONFIG_DIR="/nonexistent"
LEGACY_CONFIG_DIR="/nonexistent"
JUSTFORWARD_AGENT_PROXY="socks5h://127.0.0.1:1080"
${sliceBetween(generated, "read_json_string_field() {", "validate_proxy_url() {")}
${exportProxyGen}
configure_proxy_env
printf 'http=%s|https=%s|HTTP=%s|HTTPS=%s|all=%s|ALL=%s' "\${http_proxy:-UNSET}" "\${https_proxy:-UNSET}" "\${HTTP_PROXY:-UNSET}" "\${HTTPS_PROXY:-UNSET}" "\${all_proxy:-UNSET}" "\${ALL_PROXY:-UNSET}"
`], { encoding: "utf8" });
  assert.equal(proxyEnvRes.status, 0, proxyEnvRes.stderr);
  assert.equal(
    proxyEnvRes.stdout,
    "http=UNSET|https=UNSET|HTTP=UNSET|HTTPS=UNSET|all=socks5h://127.0.0.1:1080|ALL=socks5h://127.0.0.1:1080",
  );

  // Also test repo export_proxy_env directly
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const repoExportProxy = sliceBetween(installSh, "export_proxy_env() {", "configure_options_and_proxy() {");
  const repoProxyEnvRes = spawnSync("/bin/sh", ["-e", "-c", `
${repoExportProxy}
export_proxy_env "socks5h://127.0.0.1:1080"
printf 'http=%s|https=%s|HTTP=%s|HTTPS=%s|all=%s|ALL=%s' "\${http_proxy:-UNSET}" "\${https_proxy:-UNSET}" "\${HTTP_PROXY:-UNSET}" "\${HTTPS_PROXY:-UNSET}" "\${all_proxy:-UNSET}" "\${ALL_PROXY:-UNSET}"
`], { encoding: "utf8" });
  assert.equal(repoProxyEnvRes.status, 0, repoProxyEnvRes.stderr);
  assert.equal(
    repoProxyEnvRes.stdout,
    "http=UNSET|https=UNSET|HTTP=UNSET|HTTPS=UNSET|all=socks5h://127.0.0.1:1080|ALL=socks5h://127.0.0.1:1080",
  );

  // Test run_wget unsets proxy env on socks5h and http_get_effective_url falls back to wget -q -S -O /dev/null when --spider fails
  const wgetRes = spawnSync("/bin/sh", ["-e", "-c", `
JUSTFORWARD_AGENT_PROXY="socks5h://127.0.0.1:1080"
export all_proxy="socks5h://127.0.0.1:1080" ALL_PROXY="socks5h://127.0.0.1:1080"
JUSTFORWARD_CURL_CONNECT_TIMEOUT=5
JUSTFORWARD_CURL_MAX_TIME=10
${posixMockCommand(`    if [ "\${2:-}" = "curl" ]; then return 1; fi
    if [ "\${2:-}" = "wget" ]; then printf 'wget\\n'; return 0; fi`)}
wget() {
  if [ -n "\${all_proxy:-}\${ALL_PROXY:-}\${http_proxy:-}\${https_proxy:-}" ]; then
    echo "PROXY_NOT_UNSET" >&2
    return 99
  fi
  for A in "$@"; do
    if [ "$A" = "--spider" ]; then
      return 1
    fi
  done
  printf '  HTTP/1.1 302 Found\\r\\n  Location: https://github.com/crazy0x70/JustForward/releases/tag/v1.2.3\\r\\n' >&2
  return 0
}
${netHelpersGen}
http_get_effective_url "https://github.com/crazy0x70/JustForward/releases/latest"
`], { encoding: "utf8" });
  assert.equal(wgetRes.status, 0, wgetRes.stderr);
  assert.equal(wgetRes.stdout.trim(), "https://github.com/crazy0x70/JustForward/releases/tag/v1.2.3");
});

test("install-agent.sh remove_service_by_name still removes systemd units under --no-service and trims trailing slashes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-uninstall-slash-"));
  try {
    const unitDir = path.join(dir, "etc", "systemd", "system");
    const systemdRunDir = path.join(dir, "run", "systemd", "system");
    const logFile = path.join(dir, "systemctl.log");
    fs.mkdirSync(unitDir, { recursive: true });
    fs.mkdirSync(systemdRunDir, { recursive: true });
    const unitFile = path.join(unitDir, "justforward-agent.service");
    fs.writeFileSync(unitFile, "[Unit]\nDescription=Test\n");

    const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
    const trimFn = sliceBetween(installSh, "trim_trailing_slashes() {", "github_url() {");
    const removeFn = sliceBetween(installSh, "remove_service_by_name() {", "json_escape() {")
      .replaceAll("/run/systemd/system", systemdRunDir.replace(/\\/g, "/"))
      .replaceAll("/etc/systemd/system/", `${unitDir.replace(/\\/g, "/")}/`)
      .replaceAll("/etc/init.d/", `${path.join(dir, "init.d").replace(/\\/g, "/")}/`)
      .replaceAll("/etc/local.d/", `${path.join(dir, "local.d").replace(/\\/g, "/")}/`);

    const res = spawnSync("/bin/sh", ["-e", "-c", `
log_info() { :; }
is_openrc_host() { return 1; }
NO_SERVICE="true"
SERVICE_MANAGER="none"
systemctl() { printf '%s\\n' "$*" >> "${logFile.replace(/\\/g, "/")}"; return 0; }
${trimFn}
${removeFn}
remove_service_by_name "justforward-agent"
TRIMMED="$(trim_trailing_slashes "https://mirror.example.com///")"
printf '%s' "$TRIMMED"
`], { encoding: "utf8" });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, "https://mirror.example.com");
    assert.equal(fs.existsSync(unitFile), false, "systemd unit file must be removed even with --no-service");
    const calls = fs.readFileSync(logFile, "utf8");
    assert.match(calls, /stop justforward-agent/);
    assert.match(calls, /disable justforward-agent/);
    assert.match(calls, /daemon-reload/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("migrate-agent-legacy.sh validates JSON and migrates without jq", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-migrate-legacy-"));
  try {
    const migrateSh = fs.readFileSync("scripts/migrate-agent-legacy.sh", "utf8");
    const legacyDir = path.join(dir, "legacy");
    const newDir = path.join(dir, "new");
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Build an isolated PATH without jq or python3 so pure POSIX awk fallback is tested end-to-end.
    for (const sysDir of ["/bin", "/usr/bin"]) {
      if (!fs.existsSync(sysDir)) continue;
      for (const entry of fs.readdirSync(sysDir)) {
        if (entry === "jq" || entry.startsWith("python")) continue;
        const src = path.join(sysDir, entry);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(binDir, entry);
        if (!fs.lstatSync(dst, { throwIfNoEntry: false })) {
          fs.symlinkSync(src, dst);
        }
      }
    }

    const helperSection = sliceBetween(migrateSh, "is_json_object_file() {", "LEGACY_CFG=");
    const validJson = path.join(dir, "valid.json");
    const emptyJson = path.join(dir, "empty.json");
    const arrayJson = path.join(dir, "array.json");
    const trailingJson = path.join(dir, "trailing.json");
    fs.writeFileSync(validJson, '{"a":1,"b":["x",true,null,{"c":"\\\\\\"ok\\""}]}');
    fs.writeFileSync(emptyJson, "");
    fs.writeFileSync(arrayJson, "[1,2,3]");
    fs.writeFileSync(trailingJson, '{"a":1}{"b":2}');

    const pathEnv = binDir;
    const validatorTest = spawnSync("/bin/sh", ["-c", `
PATH="${binDir.replace(/\\/g, "/")}"
${helperSection}
is_json_object_file "${validJson.replace(/\\/g, "/")}" || exit 11
if is_json_object_file "${emptyJson.replace(/\\/g, "/")}"; then exit 12; fi
if is_json_object_file "${arrayJson.replace(/\\/g, "/")}"; then exit 13; fi
if is_json_object_file "${trailingJson.replace(/\\/g, "/")}"; then exit 14; fi
echo OK
`], { encoding: "utf8", env: { ...process.env, PATH: pathEnv } });
    assert.equal(validatorTest.status, 0, `JSON validator failed: ${validatorTest.stdout}\n${validatorTest.stderr}`);
    assert.equal(validatorTest.stdout.trim(), "OK");

    // Full migration script test with env overrides (no jq/python3)
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "config.json"), '{"serverUrl":"https://panel.example.com","token":"tok_123"}');
    const migrateRes = spawnSync("/bin/sh", ["-s", "--", "--apply", "--legacy-dir", legacyDir, "--config-dir", newDir], {
      input: migrateSh,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: pathEnv,
        JUSTFORWARD_AGENT_STATE_DIR: stateDir,
      },
    });
    assert.equal(migrateRes.status, 0, migrateRes.stderr);
    assert.equal(
      fs.readFileSync(path.join(newDir, "config.json"), "utf8"),
      '{"serverUrl":"https://panel.example.com","token":"tok_123"}',
    );
    const marker = JSON.parse(fs.readFileSync(path.join(stateDir, "legacy-config-v1.json"), "utf8"));
    assert.equal(marker.source, path.join(legacyDir, "config.json"));
    assert.equal(marker.target, path.join(newDir, "config.json"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install_realm pins v2.9.6 SHA-256 per arch, rejects mismatches before tar extraction, and requires JUSTFORWARD_REALM_SHA256 on version override", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-realm-sha256-"));
  try {
    const generated = generateInstallScript("https://panel.example.com", { defaultToken: "tok" });
    const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");

    const x64Hash = "b1cc335547bea8bb2a88178bef12ec7f2363e36200e7ea1d4e1e67627929bf65";
    const arm64Hash = "f4c0318dd86854da483dcb7645b4f39cae2cc3f91c688fef969d53220b949488";
    for (const content of [generated, installSh]) {
      assert.ok(content.includes(x64Hash), "must pin v2.9.6 x86_64-unknown-linux-musl SHA-256");
      assert.ok(content.includes(arm64Hash), "must pin v2.9.6 aarch64-unknown-linux-musl SHA-256");
    }

    // Create a real tar.gz archive containing a mock `realm` binary so we test actual tar extraction too.
    const srcPayloadDir = path.join(dir, "payload");
    fs.mkdirSync(srcPayloadDir, { recursive: true });
    fs.writeFileSync(path.join(srcPayloadDir, "realm"), "#!/bin/sh\necho realm-ok\n", { mode: 0o755 });
    const archivePath = path.join(dir, "valid-realm.tar.gz");
    const tarCreate = spawnSync("tar", ["-czf", archivePath, "-C", srcPayloadDir, "realm"], { encoding: "utf8" });
    assert.equal(tarCreate.status, 0, tarCreate.stderr);
    const archiveSha256 = crypto.createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex");

    const tamperedPath = path.join(dir, "tampered-realm.tar.gz");
    fs.writeFileSync(tamperedPath, "tampered-not-matching-sha256");

    const buildRealmSection = (src: string) => [
      sliceBetween(src, "is_enabled_value() {", "http_get_stdout() {"),
      sliceBetween(src, "compute_sha256() {", "fetch_expected_sha256() {"),
      sliceBetween(src, "install_realm() {", "is_alpine_host() {"),
    ].join("\n");
    const genSection = buildRealmSection(generated);
    const repoSection = buildRealmSection(installSh);

    for (const [label, snippet] of [["generated", genSection], ["repo", repoSection]] as const) {
      const runCase = (envVars: Record<string, string>, mockBody = "") => {
        const destBin = path.join(dir, `realm-${label}-${Math.random().toString(16).slice(2)}`);
        const tarLog = path.join(dir, `tar-${label}-${Math.random().toString(16).slice(2)}.log`);
        const urlsLog = path.join(dir, `urls-${label}-${Math.random().toString(16).slice(2)}.log`);
        const res = spawnSync("/bin/sh", ["-e", "-c", `
GITHUB_ACCELERATOR_ENABLED="false"
GITHUB_ACCELERATOR_URL=""
JUSTFORWARD_REALM_VERSION="2.9.6"
JUSTFORWARD_REALM_SHA256=""
REALM_BIN="${destBin.replace(/\\/g, "/")}"
${snippet}
uname() { printf '%s\\n' "\${MOCK_ARCH:-x86_64}"; }
elf_binary_healthy() { [ -s "$1" ]; }
restore_selinux_context() { :; }
http_download_file() {
  printf '%s\\n' "$1" >> "${urlsLog.replace(/\\/g, "/")}"
  cp "\${MOCK_ARCHIVE}" "$2"
}
real_tar="$(command -v tar)"
tar() {
  printf 'TAR_CALLED\\n' >> "${tarLog.replace(/\\/g, "/")}"
  "$real_tar" "$@"
}
${mockBody}
install_realm
`], {
          encoding: "utf8",
          env: { ...process.env, ...envVars },
          timeout: 10_000,
        });
        return {
          res,
          installed: fs.existsSync(destBin),
          tarCalled: fs.existsSync(tarLog),
          urls: fs.existsSync(urlsLog) ? fs.readFileSync(urlsLog, "utf8").trim().split("\n").filter(Boolean) : [],
        };
      };

      // 1. Default v2.9.6 rejects tampered tarball BEFORE calling tar -xzf.
      const mismatch = runCase({ MOCK_ARCHIVE: tamperedPath });
      assert.notEqual(mismatch.res.status, 0, `${label}: tampered v2.9.6 archive must fail`);
      assert.equal(mismatch.tarCalled, false, `${label}: tar must NOT run when SHA-256 mismatches`);
      assert.equal(mismatch.installed, false);
      assert.deepEqual(mismatch.urls, ["https://github.com/zhboner/realm/releases/download/v2.9.6/realm-x86_64-unknown-linux-musl.tar.gz"]);

      // 2. Default v2.9.6 succeeds when computed SHA-256 matches pinned digest (mocking compute_sha256 for our synthetic tar.gz).
      const defaultOk = runCase(
        { MOCK_ARCHIVE: archivePath, MOCK_ARCH: "aarch64" },
        `compute_sha256() { printf '%s\\n' "${arm64Hash}"; }`,
      );
      assert.equal(defaultOk.res.status, 0, `${label}: pinned arm64 v2.9.6 failed: ${defaultOk.res.stderr}\n${defaultOk.res.stdout}`);
      assert.equal(defaultOk.tarCalled, true);
      assert.equal(defaultOk.installed, true);
      assert.deepEqual(defaultOk.urls, ["https://github.com/zhboner/realm/releases/download/v2.9.6/realm-aarch64-unknown-linux-musl.tar.gz"]);

      // 3. Custom JUSTFORWARD_REALM_VERSION without JUSTFORWARD_REALM_SHA256 fails closed BEFORE downloading.
      const customNoHash = runCase(
        { MOCK_ARCHIVE: archivePath },
        `JUSTFORWARD_REALM_VERSION="2.9.5"\nJUSTFORWARD_REALM_SHA256=""`,
      );
      assert.notEqual(customNoHash.res.status, 0, `${label}: custom version without SHA-256 must fail closed`);
      assert.equal(customNoHash.urls.length, 0, `${label}: must fail before network download`);
      assert.equal(customNoHash.tarCalled, false);
      assert.match(customNoHash.res.stderr, /JUSTFORWARD_REALM_SHA256/);

      // 4. Custom JUSTFORWARD_REALM_VERSION with matching JUSTFORWARD_REALM_SHA256 (uppercase/whitespace tolerated) succeeds.
      const customWithHash = runCase(
        { MOCK_ARCHIVE: archivePath },
        `JUSTFORWARD_REALM_VERSION="v2.9.5"\nJUSTFORWARD_REALM_SHA256="  ${archiveSha256.toUpperCase()}  "`,
      );
      assert.equal(customWithHash.res.status, 0, `${label}: custom version with valid SHA-256 failed: ${customWithHash.res.stderr}`);
      assert.equal(customWithHash.installed, true);
      assert.deepEqual(customWithHash.urls, ["https://github.com/zhboner/realm/releases/download/v2.9.5/realm-x86_64-unknown-linux-musl.tar.gz"]);

      // 5. Tampered accelerator payload falls back to direct GitHub URL and verifies SHA-256 fail-closed.
      const accelFallback = runCase(
        { MOCK_ARCHIVE: archivePath },
        `
GITHUB_ACCELERATOR_ENABLED="true"
GITHUB_ACCELERATOR_URL="https://mirror.example.com"
JUSTFORWARD_REALM_VERSION="2.9.5"
JUSTFORWARD_REALM_SHA256="${archiveSha256}"
http_download_file() {
  printf '%s\\n' "$1" >> "\${URLS_LOG}"
  case "$1" in
    https://mirror.example.com/*) cp "${tamperedPath.replace(/\\/g, "/")}" "$2" ;;
    *) cp "${archivePath.replace(/\\/g, "/")}" "$2" ;;
  esac
}
`.replace("${URLS_LOG}", path.join(dir, `accel-urls-${label}.log`).replace(/\\/g, "/")),
      );
      assert.equal(accelFallback.res.status, 0, `${label}: accelerator fallback failed: ${accelFallback.res.stderr}`);
      assert.equal(accelFallback.installed, true);
      const accelTried = fs.readFileSync(path.join(dir, `accel-urls-${label}.log`), "utf8").trim().split("\n");
      assert.deepEqual(accelTried, [
        "https://mirror.example.com/https://github.com/zhboner/realm/releases/download/v2.9.5/realm-x86_64-unknown-linux-musl.tar.gz",
        "https://github.com/zhboner/realm/releases/download/v2.9.5/realm-x86_64-unknown-linux-musl.tar.gz",
      ]);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const procStat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = procStat.lastIndexOf(")");
    if (closeParen !== -1) {
      const state = procStat.slice(closeParen + 1).trimStart()[0];
      return state !== "Z" && state !== "z" && state !== "X" && state !== "x";
    }
  } catch {
    // Non-Linux hosts (e.g. macOS) do not expose /proc/<pid>/stat; fall back to ps.
  }
  const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
  if (stat.status === 0 && /^[Zz]/.test(stat.stdout.trim())) {
    return false;
  }
  return true;
}

test("re-install of same canonical panel with new token stops leftover agent and orphaned forwarding processes, wipes state/firewall, and rotates installation_id", async () => {
  const { spawn } = await import("node:child_process");
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://PANEL-A.example.com:443/", {
    defaultToken: "tok_new_host",
    releaseVersion: "1.5.0",
  });

  for (const [label, scriptContent, extraArgs] of [
    ["repo", installSh, ["--panel", "https://PANEL-A.example.com:443/", "--token", "tok_new_host", "--version", "1.5.0", "--no-service"]],
    ["generated", generatedSh, ["--no-service"]],
  ] as const) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jf-reinstall-${label}-`));
    const spawnedPids: number[] = [];
    try {
      const mockBinDir = path.join(dir, "mockbin");
      const usrLocalBin = path.join(dir, "usr-local-bin");
      const cfgDir = path.join(dir, "etc", "justforward", "agent");
      const legacyCfgDir = path.join(dir, "etc", "justforward-agent");
      const runtimeCfgDir = path.join(dir, "etc", "justforward", "runtime");
      const realmCfgDir = path.join(dir, "etc", "justforward", "realm");
      const stateDir = path.join(dir, "var", "lib", "justforward-agent");
      const agentRunDir = path.join(dir, "run", "justforward-agent");
      const logDir = path.join(dir, "var", "log", "justforward-agent");
      const lockDir = path.join(dir, "run", "installer.lock");
      const fwLog = path.join(dir, "firewall.log");

      for (const d of [mockBinDir, usrLocalBin, cfgDir, legacyCfgDir, runtimeCfgDir, realmCfgDir, stateDir, agentRunDir, logDir]) {
        fs.mkdirSync(d, { recursive: true });
      }

      // Mock downloaded agent binary that rotates installation.json on -register.
      const agentPayloadPath = path.join(dir, "agent-release-payload");
      fs.writeFileSync(agentPayloadPath, `#!/bin/sh
if [ "\${3:-}" = "-register" ] || [ "\${1:-}" = "-register" ]; then
  cfg=""
  prev=""
  for a in "$@"; do
    if [ "$prev" = "-config" ]; then cfg="$a"; fi
    prev="$a"
  done
  printf '{"id":"rotated_installation_id_${label}","tokenHash":"hash_new"}\\n' > "$(dirname "$cfg")/installation.json"
  exit 0
fi
trap 'exit 0' TERM INT
while true; do sleep 1; done
`, { mode: 0o755 });
      const agentSha = crypto.createHash("sha256").update(fs.readFileSync(agentPayloadPath)).digest("hex");

      // Existing old binaries & forwarding processes.
      const goAgentBin = path.join(usrLocalBin, "justforward-agent");
      const runtimeBin = path.join(usrLocalBin, "justforward-runtime");
      const realmBin = path.join(usrLocalBin, "realm");
      const socatBin = path.join(mockBinDir, "socat");

      fs.writeFileSync(goAgentBin, "#!/bin/sh\ntrap 'exit 0' TERM INT\nwhile true; do sleep 1; done\n", { mode: 0o755 });
      fs.writeFileSync(runtimeBin, `#!/bin/sh
case "\${1:-}" in
  -V|--version) echo "justforward-runtime 3.3.3-justforward.1 (linux/amd64)"; exit 0 ;;
  -h|--help) echo "Usage: -L -F"; exit 0 ;;
esac
trap 'exit 0' TERM INT
while true; do sleep 1; done
`, { mode: 0o755 });
      fs.writeFileSync(realmBin, "#!/bin/sh\ntrap 'exit 0' TERM INT\nwhile true; do sleep 1; done\n", { mode: 0o755 });
      fs.writeFileSync(socatBin, "#!/bin/sh\ntrap 'exit 0' TERM INT\nwhile true; do sleep 1; done\n", { mode: 0o755 });

      // Mock system tools so package managers/root/ELF checks don't touch the host.
      for (const noop of ["apk", "apt-get", "dnf", "yum", "zypper", "pacman", "sysctl", "restorecon", "systemctl", "rc-service", "rc-update"]) {
        fs.writeFileSync(path.join(mockBinDir, noop), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      fs.writeFileSync(path.join(mockBinDir, "uname"), "#!/bin/sh\necho x86_64\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "hexdump"), "#!/bin/sh\ncat >/dev/null 2>&1 || true\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "od"), "#!/bin/sh\ncat >/dev/null 2>&1 || true\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "curl"), `#!/bin/sh
dest=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then dest="$a"; fi
  prev="$a"
done
if [ -n "$dest" ]; then
  cp "${agentPayloadPath.replace(/\\/g, "/")}" "$dest"
  exit 0
fi
exit 1
`, { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "nft"), `#!/bin/sh\nprintf 'nft %s\\n' "$*" >> "${fwLog.replace(/\\/g, "/")}"\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "iptables"), `#!/bin/sh
if [ "\${3:-}" = "-S" ]; then
  case "\${2:-}" in
    mangle)
      if [ "\${4:-}" = "PREROUTING" ]; then
        echo "-A PREROUTING -j JF_PD_0123456789abcdef0123"
      elif [ -z "\${4:-}" ]; then
        echo "-N JF_PD_0123456789abcdef0123"
        echo "-A FORWARD -p tcp -m comment --comment jf-stat-10001:in"
      fi
      ;;
    nat)
      echo "-A PREROUTING -p tcp --dport 10001 -j DNAT --to-destination 1.2.3.4:80 -m comment --comment jf-rule-99"
      ;;
  esac
  exit 0
fi
printf 'iptables %s\\n' "$*" >> "${fwLog.replace(/\\/g, "/")}"
`, { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "ip6tables"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "ipset"), `#!/bin/sh
if [ "\${1:-}" = "list" ]; then echo "JF_IA_0123456789abcdef0123"; exit 0; fi
printf 'ipset %s\\n' "$*" >> "${fwLog.replace(/\\/g, "/")}"
`, { mode: 0o755 });

      // Seed previous host config, installation_id, runtime/realm configs, and state files.
      fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({
        panelUrl: "https://panel-a.example.com",
        token: "tok_old_host",
        interval: 30,
        proxyUrl: "",
      }));
      fs.writeFileSync(path.join(cfgDir, "installation.json"), JSON.stringify({ id: "old_installation_id", tokenHash: "old_hash" }));
      fs.mkdirSync(path.join(cfgDir, "retired-installations"), { recursive: true });
      fs.writeFileSync(path.join(cfgDir, "retired-installations", "retired_1"), "retired\n");
      fs.writeFileSync(path.join(runtimeCfgDir, "gost.json"), '{"services":[{"name":"old"}]}');
      const oldRealmToml = path.join(realmCfgDir, "realm-10001-tcp.toml");
      fs.writeFileSync(oldRealmToml, "[[endpoints]]\nlisten = '0.0.0.0:10001'\n");
      fs.writeFileSync(path.join(stateDir, "port_10001.rule"), "99\n");
      fs.writeFileSync(path.join(stateDir, "installation_id"), "legacy_installation_id\n");
      fs.writeFileSync(path.join(agentRunDir, "agent.lock"), "12345\n");

      // Spawn leftover processes from the previous host (+ an unrelated UNIX-LISTEN socat that MUST survive).
      const spawnBg = (bin: string, args: string[]) => {
        const child = spawn("/bin/sh", [bin, ...args], { stdio: "ignore", detached: true });
        child.unref();
        assert.ok(child.pid && child.pid > 0);
        spawnedPids.push(child.pid!);
        return child.pid!;
      };
      const oldAgentPid = spawnBg(goAgentBin, ["-config", path.join(cfgDir, "config.json")]);
      const oldRuntimePid = spawnBg(runtimeBin, ["-C", path.join(runtimeCfgDir, "gost.json")]);
      const oldRealmPid = spawnBg(realmBin, ["-c", oldRealmToml]);
      const oldJfSocatPid = spawnBg(socatBin, ["TCP4-LISTEN:10002,fork,reuseaddr", "TCP:1.2.3.4:80"]);
      const unrelatedSocatPid = spawnBg(socatBin, ["UNIX-LISTEN:/tmp/unrelated.sock,fork", "STDIO"]);
      const unrelatedDockerSocatPid = spawnBg(socatBin, ["TCP4-LISTEN:2375,fork,reuseaddr", "UNIX-CONNECT:/var/run/docker.sock"]);
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(isPidAlive(oldAgentPid), true);
      assert.equal(isPidAlive(oldRuntimePid), true);
      assert.equal(isPidAlive(oldRealmPid), true);
      assert.equal(isPidAlive(oldJfSocatPid), true);
      assert.equal(isPidAlive(unrelatedSocatPid), true);
      assert.equal(isPidAlive(unrelatedDockerSocatPid), true);

      const scriptFile = path.join(dir, "run-installer.sh");
      fs.writeFileSync(scriptFile, scriptContent, { mode: 0o755 });

      const res = spawnSync("/bin/sh", [scriptFile, ...extraArgs], {
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH || "/usr/bin:/bin"}`,
          JUSTFORWARD_ASSUME_ROOT: "1",
          JUSTFORWARD_INSTALLER_LOCK_DIR: lockDir,
          JUSTFORWARD_AGENT_AMD64_SHA256: agentSha,
          GO_AGENT_BIN: goAgentBin,
          RUNTIME_BIN: runtimeBin,
          REALM_BIN: realmBin,
          CONFIG_DIR: cfgDir,
          LEGACY_CONFIG_DIR: legacyCfgDir,
          RUNTIME_CONFIG_DIR: runtimeCfgDir,
          REALM_CONFIG_DIR: realmCfgDir,
          STATE_DIR: stateDir,
          AGENT_RUN_DIR: agentRunDir,
          LOG_DIR: logDir,
          PID_FILE: path.join(dir, "run", "justforward-agent.pid"),
        },
      });
      assert.equal(res.status, 0, `${label} reinstall failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);

      // Old agent & orphaned forwarding processes must all be stopped; unrelated UNIX-LISTEN socat stays untouched.
      assert.equal(isPidAlive(oldAgentPid), false, `${label}: old justforward-agent must be stopped`);
      assert.equal(isPidAlive(oldRuntimePid), false, `${label}: orphaned justforward-runtime must be stopped`);
      assert.equal(isPidAlive(oldRealmPid), false, `${label}: orphaned realm must be stopped`);
      assert.equal(isPidAlive(oldJfSocatPid), false, `${label}: orphaned JustForward socat must be stopped`);
      assert.equal(isPidAlive(unrelatedSocatPid), true, `${label}: unrelated UNIX-LISTEN socat must NOT be killed`);
      assert.equal(isPidAlive(unrelatedDockerSocatPid), true, `${label}: unrelated TCP->UNIX Docker socket proxy socat must NOT be killed`);

      // Old runtime/realm/state/run files must be wiped and recreated cleanly.
      assert.equal(fs.existsSync(path.join(runtimeCfgDir, "gost.json")), false, `${label}: old gost.json must be wiped`);
      assert.equal(fs.existsSync(oldRealmToml), false, `${label}: old realm toml must be wiped`);
      assert.equal(fs.existsSync(path.join(stateDir, "port_10001.rule")), false, `${label}: old port_*.rule must be wiped`);
      assert.equal(fs.existsSync(path.join(stateDir, "installation_id")), false, `${label}: old installation_id must be wiped`);
      assert.equal(fs.existsSync(path.join(agentRunDir, "agent.lock")), false, `${label}: old agent.lock must be wiped`);
      assert.equal(fs.existsSync(path.join(cfgDir, "retired-installations")), false, `${label}: retired-installations must be wiped`);
      assert.equal(fs.existsSync(lockDir), false, `${label}: installer lock must be released on exit`);

      // Firewall cleanup must have run for nftables, iptables, and ipset.
      const fwCalls = fs.readFileSync(fwLog, "utf8");
      assert.match(fwCalls, /nft delete table inet justforward/);
      assert.match(fwCalls, /nft delete table inet justforward_process_traffic/);
      assert.match(fwCalls, /nft delete table inet justforward_connection_limits/);
      assert.match(fwCalls, /iptables -w 5 -t mangle -X JF_PD_0123456789abcdef0123/);
      assert.match(fwCalls, /iptables -w 5 -t nat -D PREROUTING .*jf-rule-99/);
      assert.match(fwCalls, /ipset destroy JF_IA_0123456789abcdef0123/);

      // New config.json and rotated installation.json must be written.
      const newCfg = JSON.parse(fs.readFileSync(path.join(cfgDir, "config.json"), "utf8"));
      assert.equal(newCfg.panelUrl, "https://panel-a.example.com");
      assert.equal(newCfg.token, "tok_new_host");
      const newInst = JSON.parse(fs.readFileSync(path.join(cfgDir, "installation.json"), "utf8"));
      assert.equal(newInst.id, `rotated_installation_id_${label}`);
    } finally {
      for (const pid of spawnedPids) {
        try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("re-install with same token kills stray/stuck justforward-agent processes, while --upgrade preserves live justforward-runtime and configs", async () => {
  const { spawn } = await import("node:child_process");
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel-same.example.com", {
    defaultToken: "tok_same",
    releaseVersion: "1.5.0",
  });

  for (const [label, scriptContent] of [
    ["repo", installSh],
    ["generated", generatedSh],
  ] as const) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jf-same-upgrade-${label}-`));
    const spawnedPids: number[] = [];
    try {
      const mockBinDir = path.join(dir, "mockbin");
      const usrLocalBin = path.join(dir, "usr-local-bin");
      const cfgDir = path.join(dir, "etc", "justforward", "agent");
      const runtimeCfgDir = path.join(dir, "etc", "justforward", "runtime");
      const realmCfgDir = path.join(dir, "etc", "justforward", "realm");
      const stateDir = path.join(dir, "var", "lib", "justforward-agent");
      const agentRunDir = path.join(dir, "run", "justforward-agent");
      const logDir = path.join(dir, "var", "log", "justforward-agent");
      const lockDir = path.join(dir, "run", "installer.lock");

      for (const d of [mockBinDir, usrLocalBin, cfgDir, runtimeCfgDir, realmCfgDir, stateDir, agentRunDir, logDir]) {
        fs.mkdirSync(d, { recursive: true });
      }

      const agentPayloadPath = path.join(dir, "agent-release-payload");
      fs.writeFileSync(agentPayloadPath, `#!/bin/sh
if [ "\${3:-}" = "-register" ] || [ "\${1:-}" = "-register" ]; then
  cfg=""
  prev=""
  for a in "$@"; do
    if [ "$prev" = "-config" ]; then cfg="$a"; fi
    prev="$a"
  done
  if [ ! -f "$(dirname "$cfg")/installation.json" ]; then
    printf '{"id":"fresh_same_tok_id","tokenHash":"hash_same"}\\n' > "$(dirname "$cfg")/installation.json"
  fi
  exit 0
fi
trap 'exit 0' TERM INT
while true; do sleep 1; done
`, { mode: 0o755 });
      const agentSha = crypto.createHash("sha256").update(fs.readFileSync(agentPayloadPath)).digest("hex");

      const goAgentBin = path.join(usrLocalBin, "justforward-agent");
      const runtimeBin = path.join(usrLocalBin, "justforward-runtime");
      const realmBin = path.join(usrLocalBin, "realm");
      // Stubborn old agent ignores SIGTERM so SIGKILL escalation is also verified!
      fs.writeFileSync(goAgentBin, "#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 1; done\n", { mode: 0o755 });
      fs.writeFileSync(runtimeBin, `#!/bin/sh
case "\${1:-}" in
  -V|--version) echo "justforward-runtime 3.3.3-justforward.1 (linux/amd64)"; exit 0 ;;
  -h|--help) echo "Usage: -L -F"; exit 0 ;;
esac
trap 'exit 0' TERM INT
while true; do sleep 1; done
`, { mode: 0o755 });
      fs.writeFileSync(realmBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      for (const noop of ["apk", "apt-get", "dnf", "yum", "zypper", "pacman", "sysctl", "restorecon", "systemctl", "rc-service", "rc-update"]) {
        fs.writeFileSync(path.join(mockBinDir, noop), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      fs.writeFileSync(path.join(mockBinDir, "uname"), "#!/bin/sh\necho x86_64\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "hexdump"), "#!/bin/sh\ncat >/dev/null 2>&1 || true\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "od"), "#!/bin/sh\ncat >/dev/null 2>&1 || true\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "curl"), `#!/bin/sh
dest=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then dest="$a"; fi
  prev="$a"
done
cp "${agentPayloadPath.replace(/\\/g, "/")}" "$dest"
`, { mode: 0o755 });

      fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({
        panelUrl: "https://panel-same.example.com",
        token: "tok_same",
        interval: 30,
        proxyUrl: "",
      }));
      fs.writeFileSync(path.join(cfgDir, "installation.json"), JSON.stringify({ id: "keep_across_upgrade", tokenHash: "hash_same" }));
      const gostJsonPath = path.join(runtimeCfgDir, "gost.json");
      fs.writeFileSync(gostJsonPath, '{"services":[{"name":"live-svc"}]}');
      const ruleStatePath = path.join(stateDir, "port_20001.rule");
      fs.writeFileSync(ruleStatePath, "201\n");

      const spawnBg = (bin: string, args: string[]) => {
        const child = spawn("/bin/sh", [bin, ...args], { stdio: "ignore", detached: true });
        child.unref();
        spawnedPids.push(child.pid!);
        return child.pid!;
      };

      const strayAgent1 = spawnBg(goAgentBin, ["-config", path.join(cfgDir, "config.json")]);
      const strayAgent2 = spawnBg(goAgentBin, ["-config", path.join(cfgDir, "config.json")]);
      const liveRuntimePid = spawnBg(runtimeBin, ["-C", gostJsonPath]);
      await new Promise((r) => setTimeout(r, 150));

      const scriptFile = path.join(dir, "run-installer.sh");
      fs.writeFileSync(scriptFile, scriptContent, { mode: 0o755 });
      const commonEnv = {
        ...process.env,
        PATH: `${mockBinDir}:${process.env.PATH || "/usr/bin:/bin"}`,
        JUSTFORWARD_ASSUME_ROOT: "1",
        JUSTFORWARD_INSTALLER_LOCK_DIR: lockDir,
        JUSTFORWARD_AGENT_AMD64_SHA256: agentSha,
        GO_AGENT_BIN: goAgentBin,
        RUNTIME_BIN: runtimeBin,
        REALM_BIN: realmBin,
        CONFIG_DIR: cfgDir,
        LEGACY_CONFIG_DIR: path.join(dir, "etc", "justforward-agent"),
        RUNTIME_CONFIG_DIR: runtimeCfgDir,
        REALM_CONFIG_DIR: realmCfgDir,
        STATE_DIR: stateDir,
        AGENT_RUN_DIR: agentRunDir,
        LOG_DIR: logDir,
        PID_FILE: path.join(dir, "run", "justforward-agent.pid"),
      };

      // 1. Same-token re-install kills duplicate stray/stubborn justforward-agent processes and preserves live runtime.
      const sameRes = spawnSync("/bin/sh", [
        scriptFile,
        "--panel", "https://panel-same.example.com",
        "--token", "tok_same",
        "--version", "1.5.0",
        "--no-service",
      ], { encoding: "utf8", timeout: 25_000, env: commonEnv });
      assert.equal(sameRes.status, 0, `${label} same-token install failed: ${sameRes.stderr}`);
      assert.equal(isPidAlive(strayAgent1), false, `${label}: stray agent 1 must be killed (even when ignoring SIGTERM)`);
      assert.equal(isPidAlive(strayAgent2), false, `${label}: stray agent 2 must be killed`);
      assert.equal(isPidAlive(liveRuntimePid), true, `${label}: live runtime should stay running on same-token install`);
      assert.equal(fs.existsSync(gostJsonPath), true);

      // 2. --upgrade stops old agent control daemon while preserving live justforward-runtime, gost.json, state, and installation.json!
      fs.writeFileSync(path.join(cfgDir, "installation.json"), JSON.stringify({ id: "preserved_upgrade_id", tokenHash: "hash_same" }));
      const daemonBeforeUpgrade = spawnBg(goAgentBin, ["-config", path.join(cfgDir, "config.json")]);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(isPidAlive(daemonBeforeUpgrade), true);

      const upgRes = spawnSync("/bin/sh", [scriptFile, "--upgrade", "--version", "1.5.0", "--no-service"], {
        encoding: "utf8",
        timeout: 20_000,
        env: commonEnv,
      });
      assert.equal(upgRes.status, 0, `${label} --upgrade failed: ${upgRes.stderr}`);
      assert.equal(isPidAlive(daemonBeforeUpgrade), false, `${label}: old agent control daemon must stop during --upgrade`);
      assert.equal(isPidAlive(liveRuntimePid), true, `${label}: --upgrade MUST preserve live justforward-runtime traffic`);
      assert.equal(fs.readFileSync(gostJsonPath, "utf8"), '{"services":[{"name":"live-svc"}]}');
      assert.equal(fs.readFileSync(ruleStatePath, "utf8"), "201\n");
      const preservedInst = JSON.parse(fs.readFileSync(path.join(cfgDir, "installation.json"), "utf8"));
      assert.equal(preservedInst.id, "preserved_upgrade_id");
    } finally {
      for (const pid of spawnedPids) {
        try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("concurrent installer execution lock prevents parallel clobbering and recovers stale PID locks", async () => {
  const { spawn } = await import("node:child_process");
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel.example.com", { defaultToken: "tok_lock", releaseVersion: "1.5.0" });

  for (const [label, scriptContent] of [
    ["repo", installSh],
    ["generated", generatedSh],
  ] as const) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jf-lock-${label}-`));
    let holderPid = 0;
    try {
      const lockDir = path.join(dir, "justforward-agent-installer.lock");
      const cfgDir = path.join(dir, "cfg");
      fs.mkdirSync(cfgDir, { recursive: true });
      const cfgFile = path.join(cfgDir, "config.json");
      const untouchedCfg = JSON.stringify({ panelUrl: "https://panel.example.com", token: "do_not_clobber" });
      fs.writeFileSync(cfgFile, untouchedCfg);

      const scriptFile = path.join(dir, "installer.sh");
      fs.writeFileSync(scriptFile, scriptContent, { mode: 0o755 });

      // 1. Live lock holder blocks second concurrent installer without deleting the active lock.
      const holder = spawn("/bin/sh", ["-c", "trap 'exit 0' TERM INT; while true; do sleep 1; done"], { stdio: "ignore", detached: true });
      holder.unref();
      holderPid = holder.pid!;
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(path.join(lockDir, "pid"), `${holderPid}\n`);

      const blocked = spawnSync("/bin/sh", [
        scriptFile, "--panel", "https://panel2.example.com", "--token", "tok_clobber", "--version", "1.5.0", "--no-service",
      ], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          JUSTFORWARD_ASSUME_ROOT: "1",
          JUSTFORWARD_INSTALLER_LOCK_DIR: lockDir,
          CONFIG_DIR: cfgDir,
        },
      });
      assert.notEqual(blocked.status, 0, `${label}: concurrent installer must fail when lock is held by live PID`);
      assert.match(blocked.stderr, new RegExp(String(holderPid)));
      assert.equal(fs.existsSync(lockDir), true, `${label}: loser must NOT remove active holder's lock directory`);
      assert.equal(fs.readFileSync(cfgFile, "utf8"), untouchedCfg);

      // 2. Kill holder so PID becomes stale, then verify stale lock recovery + trap cleanup.
      process.kill(holderPid, "SIGKILL");
      const waitDeadline = Date.now() + 3000;
      while (isPidAlive(holderPid) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      holderPid = 0;

      // Test acquire_installer_lock + EXIT trap cleanup directly against the stale lock.
      const lockSlice = [
        sliceBetween(scriptContent, "cleanup_tmp() {", "is_enabled_value() {"),
        sliceBetween(scriptContent, "is_pid_running() {", "list_process_commands() {"),
      ].join("\n");

      const recovered = spawnSync("/bin/sh", ["-e", "-c", `
SHA256_CACHE_DIR=""
INSTALLER_LOCK_DIR="${lockDir.replace(/\\/g, "/")}"
INSTALLER_LOCK_HELD="false"
${lockSlice}
acquire_installer_lock
[ -d "$INSTALLER_LOCK_DIR" ]
[ "$(cat "$INSTALLER_LOCK_DIR/pid")" = "$$" ]
printf 'RECOVERED_OK'
`], { encoding: "utf8", timeout: 10_000 });
      assert.equal(recovered.status, 0, `${label} stale lock recovery failed: ${recovered.stderr}`);
      assert.equal(recovered.stdout, "RECOVERED_OK");
      assert.equal(fs.existsSync(lockDir), false, `${label}: EXIT trap must remove lock directory after completion`);
    } finally {
      if (holderPid > 0) {
        try { process.kill(holderPid, "SIGKILL"); } catch { /* ignore */ }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("canonical_panel_url and panel_url_key match normalizeAgentPanelUrl + SHA-256 across repo and generated POSIX sh scripts", async () => {
  const { normalizeAgentPanelUrl } = await import("../shared/agentPanelUrl");
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel.example.com", { defaultToken: "tok", releaseVersion: "1.5.0" });

  const repoHelpers = sliceBetween(installSh, "canonical_panel_url() {", "activate_slot() {");
  const genHelpers = sliceBetween(generatedSh, "canonical_panel_url() {", "activate_slot() {");

  const samples = [
    "  HTTPS://Panel.Example.COM:443/  ",
    "HTTP://Panel.Example.COM:80///",
    "https://Panel.Example.COM:8443///",
    "http://Panel.Example.COM:443/",
    "https://Panel.Example.COM:80/",
    "https://[2001:DB8::1]:443/",
    "https://[2001:DB8::1]:8443/",
    "https://[2001:0DB8:0:0:0:0:0:1]:443/",
    "http://[2001:0DB8:0:0:0:0:0:1]:54321/",
  ];

  for (const raw of samples) {
    const trimmed = raw.trim();
    const expectedCanon = normalizeAgentPanelUrl(trimmed);
    assert.ok(expectedCanon.length > 0, `expected valid canonical URL for ${raw}`);
    const expectedKey = crypto.createHash("sha256").update(expectedCanon).digest("hex").slice(0, 12);

    for (const [label, helpers] of [["repo", repoHelpers], ["generated", genHelpers]] as const) {
      const res = spawnSync("/bin/sh", ["-e", "-c", `
${helpers}
CANON="$(canonical_panel_url "$1")"
KEY="$(panel_url_key "$1")"
printf '%s|%s' "$CANON" "$KEY"
`, "sh", raw], { encoding: "utf8", timeout: 5000 });
      assert.equal(res.status, 0, `${label} canonical helper failed for ${raw}: ${res.stderr}`);
      assert.equal(res.stdout, `${expectedCanon}|${expectedKey}`, `${label} mismatch for ${raw}`);
    }
  }
});

test("multi-panel coexistence: installing Panel A then Panel B isolates slots, re-install/upgrade/uninstall never cross-contaminates other panels", async () => {
  const { spawn } = await import("node:child_process");
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel-b.example.com:8443/", {
    defaultToken: "tok_b_1",
    releaseVersion: "1.5.0",
  });

  const panelACanon = "https://panel-a.example.com";
  const panelBCanon = "https://panel-b.example.com:8443";
  const panelBKey = crypto.createHash("sha256").update(panelBCanon).digest("hex").slice(0, 12);
  const panelBKey8 = panelBKey.slice(0, 8);
  const panelBKey6 = panelBKey.slice(0, 6);
  const panelBUKey6 = panelBKey6.toUpperCase();

  for (const [label, scriptContent] of [
    ["repo", installSh],
    ["generated", generatedSh],
  ] as const) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jf-multipanel-${label}-`));
    const spawnedPids: number[] = [];
    try {
      const mockBinDir = path.join(dir, "mockbin");
      const usrLocalBin = path.join(dir, "usr-local-bin");
      const libBinRoot = path.join(dir, "usr-local-lib-jf");
      const etcRoot = path.join(dir, "etc", "justforward");
      const primaryCfgDir = path.join(etcRoot, "agent");
      const legacyCfgDir = path.join(dir, "etc", "justforward-agent");
      const primaryRuntimeCfgDir = path.join(etcRoot, "runtime");
      const primaryRealmCfgDir = path.join(etcRoot, "realm");
      const varLibRoot = path.join(dir, "var", "lib");
      const varLogRoot = path.join(dir, "var", "log");
      const runRoot = path.join(dir, "run");
      const primaryStateDir = path.join(varLibRoot, "justforward-agent");
      const primaryLogDir = path.join(varLogRoot, "justforward-agent");
      const primaryRunDir = path.join(runRoot, "justforward-agent");
      const systemdUnitDir = path.join(dir, "etc", "systemd", "system");
      const systemdRunDir = path.join(runRoot, "systemd", "system");
      const initdDir = path.join(dir, "etc", "init.d");
      const lockDir = path.join(runRoot, "installer.lock");
      const fwLog = path.join(dir, "firewall.log");
      const systemctlLog = path.join(dir, "systemctl.log");

      for (const d of [mockBinDir, usrLocalBin, libBinRoot, etcRoot, varLibRoot, varLogRoot, runRoot, systemdUnitDir, systemdRunDir, initdDir]) {
        fs.mkdirSync(d, { recursive: true });
      }

      const agentPayloadPath = path.join(dir, "agent-release-payload");
      fs.writeFileSync(agentPayloadPath, `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-register" ]; then
    cfg=""
    prev=""
    for b in "$@"; do
      if [ "$prev" = "-config" ]; then cfg="$b"; fi
      prev="$b"
    done
    printf '{"id":"inst_%s","tokenHash":"hash"}\\n' "$(basename "$(dirname "$(dirname "$cfg")")")" > "$(dirname "$cfg")/installation.json"
    exit 0
  fi
done
trap 'exit 0' TERM INT
while true; do sleep 1; done
`, { mode: 0o755 });
      const agentSha = crypto.createHash("sha256").update(fs.readFileSync(agentPayloadPath)).digest("hex");

      const runtimePayloadPath = path.join(dir, "runtime-release-payload");
      fs.writeFileSync(runtimePayloadPath, `#!/bin/sh
case "\${1:-}" in
  -V|--version) echo "justforward-runtime 3.3.3-justforward.1 (linux/amd64)"; exit 0 ;;
  -h|--help) echo "Usage: -L -F"; exit 0 ;;
esac
trap 'exit 0' TERM INT
while true; do sleep 1; done
`, { mode: 0o755 });
      const runtimeSha = crypto.createHash("sha256").update(fs.readFileSync(runtimePayloadPath)).digest("hex");

      const realmBin = path.join(usrLocalBin, "realm");
      const socatBin = path.join(mockBinDir, "socat");
      fs.writeFileSync(realmBin, "#!/bin/sh\ntrap 'exit 0' TERM INT\nwhile true; do sleep 1; done\n", { mode: 0o755 });
      fs.writeFileSync(socatBin, "#!/bin/sh\ntrap 'exit 0' TERM INT\nwhile true; do sleep 1; done\n", { mode: 0o755 });

      const proxyEnvLog = path.join(dir, "proxy-env.log");
      for (const noop of ["apk", "apt-get", "dnf", "yum", "zypper", "pacman", "sysctl", "restorecon", "rc-service", "rc-update"]) {
        fs.writeFileSync(
          path.join(mockBinDir, noop),
          `#!/bin/sh\nprintf '%s http=%s all=%s jf=%s\\n' "${noop}" "\${http_proxy:-}" "\${all_proxy:-}" "\${JUSTFORWARD_AGENT_PROXY:-}" >> "${proxyEnvLog.replace(/\\/g, "/")}"\nexit 0\n`,
          { mode: 0o755 },
        );
      }
      fs.writeFileSync(path.join(mockBinDir, "systemctl"), `#!/bin/sh\nprintf 'systemctl %s\\n' "$*" >> "${systemctlLog.replace(/\\/g, "/")}"\nexit 0\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "uname"), "#!/bin/sh\necho x86_64\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "hexdump"), "#!/bin/sh\ncat >/dev/null 2>&1 || true\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "od"), "#!/bin/sh\ncat >/dev/null 2>&1 || true\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "curl"), `#!/bin/sh
printf 'curl http=%s all=%s jf=%s\\n' "\${http_proxy:-}" "\${all_proxy:-}" "\${JUSTFORWARD_AGENT_PROXY:-}" >> "${proxyEnvLog.replace(/\\/g, "/")}"
dest=""
url=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then dest="$a"; fi
  case "$a" in http://*|https://*) url="$a" ;; esac
  prev="$a"
done
if [ -n "$dest" ]; then
  case "$url" in
    *gost-*) cp "${runtimePayloadPath.replace(/\\/g, "/")}" "$dest" ;;
    *) cp "${agentPayloadPath.replace(/\\/g, "/")}" "$dest" ;;
  esac
  exit 0
fi
exit 1
`, { mode: 0o755 });

      fs.writeFileSync(path.join(mockBinDir, "nft"), `#!/bin/sh\nprintf 'nft %s\\n' "$*" >> "${fwLog.replace(/\\/g, "/")}"\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "iptables"), `#!/bin/sh
if [ "\${3:-}" = "-S" ]; then
  case "\${2:-}" in
    mangle)
      if [ "\${4:-}" = "PREROUTING" ]; then
        echo "-A PREROUTING -j JF_PD_0123456789abcdef0123"
        echo "-A PREROUTING -j JF${panelBUKey6}PD_0123456789abcdef"
      elif [ -z "\${4:-}" ]; then
        echo "-N JF_PD_0123456789abcdef0123"
        echo "-N JF${panelBUKey6}PD_0123456789abcdef"
        echo "-A FORWARD -p tcp -m comment --comment jf-stat-11001:in"
        echo "-A FORWARD -p tcp -m comment --comment jf-${panelBKey6}-stat-22001:in"
      fi
      ;;
    nat)
      echo "-A PREROUTING -p tcp --dport 11001 -j DNAT --to-destination 1.2.3.4:80 -m comment --comment jf-rule-101"
      echo "-A PREROUTING -p tcp --dport 22001 -j DNAT --to-destination 5.6.7.8:80 -m comment --comment jf-${panelBKey6}-rule-202"
      ;;
  esac
  exit 0
fi
printf 'iptables %s\\n' "$*" >> "${fwLog.replace(/\\/g, "/")}"
`, { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "ip6tables"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, "ipset"), `#!/bin/sh
if [ "\${1:-}" = "list" ]; then
  echo "JF_IA_0123456789abcdef0123"
  echo "JF${panelBUKey6}IA_0123456789abcdef"
  exit 0
fi
printf 'ipset %s\\n' "$*" >> "${fwLog.replace(/\\/g, "/")}"
`, { mode: 0o755 });

      const scriptFile = path.join(dir, "run-installer.sh");
      fs.writeFileSync(scriptFile, scriptContent, { mode: 0o755 });

      const primaryAgentBin = path.join(usrLocalBin, "justforward-agent");
      const primaryRuntimeBin = path.join(usrLocalBin, "justforward-runtime");
      const namedAgentBin = path.join(libBinRoot, panelBKey, "justforward-agent");
      const namedRuntimeBin = path.join(libBinRoot, panelBKey, "justforward-runtime");
      const namedInstanceRoot = path.join(etcRoot, "instances", panelBKey);
      const namedCfgDir = path.join(namedInstanceRoot, "agent");
      const namedRuntimeCfgDir = path.join(namedInstanceRoot, "runtime");
      const namedRealmCfgDir = path.join(namedInstanceRoot, "realm");
      const namedStateDir = path.join(varLibRoot, `justforward-agent-${panelBKey}`);
      const namedLogDir = path.join(varLogRoot, `justforward-agent-${panelBKey}`);
      const namedServiceName = `justforward-agent-${panelBKey}`;

      const commonEnv = {
        ...process.env,
        PATH: `${mockBinDir}:${process.env.PATH || "/usr/bin:/bin"}`,
        JUSTFORWARD_ASSUME_ROOT: "1",
        JUSTFORWARD_INSTALLER_LOCK_DIR: lockDir,
        JUSTFORWARD_AGENT_AMD64_SHA256: agentSha,
        JUSTFORWARD_GOST_AMD64_SHA256: runtimeSha,
        GO_AGENT_BIN: primaryAgentBin,
        RUNTIME_BIN: primaryRuntimeBin,
        REALM_BIN: realmBin,
        CONFIG_DIR: primaryCfgDir,
        LEGACY_CONFIG_DIR: legacyCfgDir,
        RUNTIME_CONFIG_DIR: primaryRuntimeCfgDir,
        REALM_CONFIG_DIR: primaryRealmCfgDir,
        STATE_DIR: primaryStateDir,
        AGENT_RUN_DIR: primaryRunDir,
        LOG_DIR: primaryLogDir,
        PID_FILE: path.join(runRoot, "justforward-agent.pid"),
        JUSTFORWARD_LIB_BIN_ROOT: libBinRoot,
        JUSTFORWARD_SYSTEMD_RUN_DIR: systemdRunDir,
        JUSTFORWARD_SYSTEMD_UNIT_PREFIX: `${systemdUnitDir.replace(/\\/g, "/")}/`,
        JUSTFORWARD_INITD_PREFIX: `${initdDir.replace(/\\/g, "/")}/`,
      };

      const spawnBg = (bin: string, args: string[]) => {
        const child = spawn("/bin/sh", [bin, ...args], { stdio: "ignore", detached: true });
        child.unref();
        spawnedPids.push(child.pid!);
        return child.pid!;
      };

      // 1. Clean host: install Panel A -> occupies Primary Slot (`justforward-agent`) with proxyUrl.
      const installARes = spawnSync("/bin/sh", [
        scriptFile,
        "--panel", "https://panel-a.example.com/",
        "--token", "tok_a_1",
        "--proxy", "socks5h://127.0.0.1:1080",
        "--version", "1.5.0",
      ], { encoding: "utf8", timeout: 20_000, env: commonEnv });
      assert.equal(installARes.status, 0, `${label} install Panel A failed:\n${installARes.stdout}\n${installARes.stderr}`);
      assert.equal(fs.existsSync(path.join(systemdUnitDir, "justforward-agent.service")), true);
      const cfgA1 = JSON.parse(fs.readFileSync(path.join(primaryCfgDir, "config.json"), "utf8"));
      assert.equal(cfgA1.panelUrl, panelACanon);
      assert.equal(cfgA1.token, "tok_a_1");
      assert.equal(cfgA1.proxyUrl, "socks5h://127.0.0.1:1080");

      // Spawn active Panel A daemon + forwarding processes.
      fs.writeFileSync(path.join(primaryRuntimeCfgDir, "gost.json"), '{"services":[{"name":"svc-a"}]}');
      const realmTomlA = path.join(primaryRealmCfgDir, "realm-11001-tcp.toml");
      fs.writeFileSync(realmTomlA, "[[endpoints]]\nlisten = '0.0.0.0:11001'\n");
      fs.writeFileSync(path.join(primaryStateDir, "port_11001.rule"), "101\n");
      const agentAPid1 = spawnBg(primaryAgentBin, ["-config", path.join(primaryCfgDir, "config.json")]);
      const runtimeAPid1 = spawnBg(primaryRuntimeBin, ["-C", path.join(primaryRuntimeCfgDir, "gost.json")]);
      const realmAPid1 = spawnBg(realmBin, ["-c", realmTomlA]);
      const socatAPid1 = spawnBg(socatBin, ["TCP4-LISTEN:11001,fork,reuseaddr", "TCP:1.2.3.4:80"]);
      await new Promise((r) => setTimeout(r, 150));

      // 2. Install Panel B (distinct panelUrl) -> installs into Named Slot `justforward-agent-<panelBKey>` without touching Panel A!
      fs.rmSync(proxyEnvLog, { force: true });
      const installBRes = spawnSync("/bin/sh", [
        scriptFile,
        "--panel", "https://PANEL-B.example.com:8443/",
        "--token", "tok_b_1",
        "--version", "1.5.0",
      ], { encoding: "utf8", timeout: 20_000, env: commonEnv });
      assert.equal(installBRes.status, 0, `${label} install Panel B failed:\n${installBRes.stdout}\n${installBRes.stderr}`);
      const bInstallProxyCalls = fs.existsSync(proxyEnvLog) ? fs.readFileSync(proxyEnvLog, "utf8") : "";
      assert.doesNotMatch(bInstallProxyCalls, /1080/, `${label}: Panel A proxyUrl MUST NOT leak into install_deps or curl during Panel B install:\n${bInstallProxyCalls}`);
      assert.equal(fs.existsSync(path.join(systemdUnitDir, `${namedServiceName}.service`)), true);
      assert.equal(fs.existsSync(namedAgentBin), true);
      assert.equal(fs.existsSync(namedRuntimeBin), true);
      const cfgB1 = JSON.parse(fs.readFileSync(path.join(namedCfgDir, "config.json"), "utf8"));
      assert.equal(cfgB1.panelUrl, panelBCanon);
      assert.equal(cfgB1.token, "tok_b_1");
      assert.equal(cfgB1.proxyUrl, "", `${label}: Panel A proxyUrl must NOT leak into Panel B config.json`);

      // Panel A processes & files must ALL be 100% untouched!
      assert.equal(isPidAlive(agentAPid1), true, `${label}: Panel A agent must survive Panel B install`);
      assert.equal(isPidAlive(runtimeAPid1), true, `${label}: Panel A runtime must survive Panel B install`);
      assert.equal(isPidAlive(realmAPid1), true, `${label}: Panel A realm must survive Panel B install`);
      assert.equal(isPidAlive(socatAPid1), true, `${label}: Panel A socat must survive Panel B install`);
      assert.equal(fs.existsSync(path.join(primaryRuntimeCfgDir, "gost.json")), true);

      // Spawn active Panel B daemon + forwarding processes.
      fs.writeFileSync(path.join(namedRuntimeCfgDir, "gost.json"), '{"services":[{"name":"svc-b"}]}');
      const realmTomlB = path.join(namedRealmCfgDir, "realm-22001-tcp.toml");
      fs.writeFileSync(realmTomlB, "[[endpoints]]\nlisten = '0.0.0.0:22001'\n");
      fs.writeFileSync(path.join(namedStateDir, "port_22001.rule"), "202\n");
      const agentBPid1 = spawnBg(namedAgentBin, ["-config", path.join(namedCfgDir, "config.json")]);
      const runtimeBPid1 = spawnBg(namedRuntimeBin, ["-C", path.join(namedRuntimeCfgDir, "gost.json")]);
      const realmBPid1 = spawnBg(realmBin, ["-c", realmTomlB]);
      const socatBPid1 = spawnBg(socatBin, ["TCP4-LISTEN:22001,fork,reuseaddr", "TCP:5.6.7.8:80"]);
      await new Promise((r) => setTimeout(r, 150));

      // 3. Re-install Panel A via `HTTPS://PANEL-A.EXAMPLE.COM:443/` with rotated token `tok_a_2` ->
      //    overwrites ONLY Primary Slot and cleans ONLY Panel A's processes/firewall, leaving Panel B 100% alive!
      fs.rmSync(fwLog, { force: true });
      const reinstallARes = spawnSync("/bin/sh", [
        scriptFile,
        "--panel", "HTTPS://PANEL-A.EXAMPLE.COM:443/",
        "--token", "tok_a_2",
        "--version", "1.5.0",
      ], { encoding: "utf8", timeout: 20_000, env: commonEnv });
      assert.equal(reinstallARes.status, 0, `${label} reinstall Panel A failed:\n${reinstallARes.stderr}`);
      assert.equal(isPidAlive(agentAPid1), false, `${label}: old Panel A agent must stop`);
      assert.equal(isPidAlive(runtimeAPid1), false, `${label}: old Panel A runtime must stop on token change`);
      assert.equal(isPidAlive(realmAPid1), false, `${label}: old Panel A realm must stop on token change`);
      assert.equal(isPidAlive(socatAPid1), false, `${label}: old Panel A socat must stop on token change`);

      assert.equal(isPidAlive(agentBPid1), true, `${label}: Panel B agent MUST survive Panel A token rotation`);
      assert.equal(isPidAlive(runtimeBPid1), true, `${label}: Panel B runtime MUST survive Panel A token rotation`);
      assert.equal(isPidAlive(realmBPid1), true, `${label}: Panel B realm MUST survive Panel A token rotation`);
      assert.equal(isPidAlive(socatBPid1), true, `${label}: Panel B socat MUST survive Panel A token rotation`);
      assert.equal(fs.existsSync(path.join(namedRuntimeCfgDir, "gost.json")), true);

      const fwCallsA = fs.readFileSync(fwLog, "utf8");
      assert.match(fwCallsA, /nft delete table inet justforward\b/);
      assert.doesNotMatch(fwCallsA, new RegExp(`justforward_${panelBKey8}`), `${label}: Panel A cleanup must NOT touch Panel B nft tables`);
      assert.match(fwCallsA, /JF_PD_0123456789abcdef0123/);
      assert.doesNotMatch(fwCallsA, new RegExp(`JF${panelBUKey6}`), `${label}: Panel A cleanup must NOT touch Panel B mangle chains or ipsets`);
      assert.match(fwCallsA, /jf-rule-101/);
      assert.doesNotMatch(fwCallsA, new RegExp(`jf-${panelBKey6}-rule-202`), `${label}: Panel A cleanup must NOT touch Panel B iptables comments`);

      // Respawn Panel A processes, then rotate Panel B token (`tok_b_2`) and verify Panel B cleans ONLY Named firewall/processes!
      const agentAPid2 = spawnBg(primaryAgentBin, ["-config", path.join(primaryCfgDir, "config.json")]);
      const runtimeAPid2 = spawnBg(primaryRuntimeBin, ["-C", path.join(primaryRuntimeCfgDir, "gost.json")]);
      await new Promise((r) => setTimeout(r, 100));
      fs.rmSync(fwLog, { force: true });

      const reinstallBRes = spawnSync("/bin/sh", [
        scriptFile,
        "--panel", "https://panel-b.example.com:8443",
        "--token", "tok_b_2",
        "--version", "1.5.0",
      ], { encoding: "utf8", timeout: 20_000, env: commonEnv });
      assert.equal(reinstallBRes.status, 0, `${label} reinstall Panel B failed:\n${reinstallBRes.stderr}`);
      assert.equal(isPidAlive(agentBPid1), false, `${label}: old Panel B agent must stop`);
      assert.equal(isPidAlive(runtimeBPid1), false, `${label}: old Panel B runtime must stop on token change`);
      assert.equal(isPidAlive(realmBPid1), false, `${label}: old Panel B realm must stop on token change`);
      assert.equal(isPidAlive(socatBPid1), false, `${label}: old Panel B socat must stop on token change`);
      assert.equal(isPidAlive(agentAPid2), true, `${label}: Panel A agent MUST survive Panel B token rotation`);
      assert.equal(isPidAlive(runtimeAPid2), true, `${label}: Panel A runtime MUST survive Panel B token rotation`);

      const fwCallsB = fs.readFileSync(fwLog, "utf8");
      assert.match(fwCallsB, new RegExp(`nft delete table inet justforward_${panelBKey8}`));
      assert.doesNotMatch(fwCallsB, /nft delete table inet justforward\n/, `${label}: Panel B cleanup must NOT delete Primary nft table`);
      assert.match(fwCallsB, new RegExp(`JF${panelBUKey6}PD_0123456789abcdef`));
      assert.match(fwCallsB, new RegExp(`jf-${panelBKey6}-rule-202`));
      assert.match(fwCallsB, new RegExp(`ipset destroy JF${panelBUKey6}IA_0123456789abcdef`));
      assert.doesNotMatch(fwCallsB, /JF_PD_|jf-rule-101|JF_IA_/, `${label}: Panel B cleanup must NOT touch Primary firewall`);

      // 4. --upgrade without --panel upgrades BOTH slots while preserving live runtime processes;
      //    --upgrade --panel <Panel B> upgrades ONLY Panel B!
      const agentBPid2 = spawnBg(namedAgentBin, ["-config", path.join(namedCfgDir, "config.json")]);
      const runtimeBPid2 = spawnBg(namedRuntimeBin, ["-C", path.join(namedRuntimeCfgDir, "gost.json")]);
      await new Promise((r) => setTimeout(r, 100));

      const upgAllRes = spawnSync("/bin/sh", [scriptFile, "--upgrade", "--version", "1.5.0"], {
        encoding: "utf8",
        timeout: 20_000,
        env: commonEnv,
      });
      assert.equal(upgAllRes.status, 0, `${label} --upgrade (all) failed:\n${upgAllRes.stderr}`);
      assert.equal(isPidAlive(agentAPid2), false, `${label}: Panel A agent restarted during multi-slot --upgrade`);
      assert.equal(isPidAlive(agentBPid2), false, `${label}: Panel B agent restarted during multi-slot --upgrade`);
      assert.equal(isPidAlive(runtimeAPid2), true, `${label}: Panel A runtime preserved during --upgrade`);
      assert.equal(isPidAlive(runtimeBPid2), true, `${label}: Panel B runtime preserved during --upgrade`);

      const agentAPid3 = spawnBg(primaryAgentBin, ["-config", path.join(primaryCfgDir, "config.json")]);
      const agentBPid3 = spawnBg(namedAgentBin, ["-config", path.join(namedCfgDir, "config.json")]);
      await new Promise((r) => setTimeout(r, 100));

      // Even if Primary Slot config.json is malformed or has an unreachable proxyUrl,
      // `--upgrade --panel <Panel B>` must NOT read Primary Slot's proxyUrl or fail at startup!
      const savedPrimaryCfg = fs.readFileSync(path.join(primaryCfgDir, "config.json"), "utf8");
      fs.writeFileSync(path.join(primaryCfgDir, "config.json"), "{broken-primary-json");
      fs.rmSync(proxyEnvLog, { force: true });
      const upgBOnlyRes = spawnSync("/bin/sh", [
        scriptFile, "--upgrade", "--panel", "https://panel-b.example.com:8443/", "--version", "1.5.0",
      ], { encoding: "utf8", timeout: 20_000, env: commonEnv });
      fs.writeFileSync(path.join(primaryCfgDir, "config.json"), savedPrimaryCfg);
      assert.equal(upgBOnlyRes.status, 0, `${label} --upgrade --panel B with broken Primary config failed:\n${upgBOnlyRes.stderr}`);
      const bUpgProxyCalls = fs.existsSync(proxyEnvLog) ? fs.readFileSync(proxyEnvLog, "utf8") : "";
      assert.doesNotMatch(bUpgProxyCalls, /1080/, `${label}: Panel A proxyUrl MUST NOT leak into --upgrade --panel B`);
      assert.equal(isPidAlive(agentAPid3), true, `${label}: Panel A agent must NOT be stopped when upgrading --panel B`);
      assert.equal(isPidAlive(agentBPid3), false, `${label}: Panel B agent must be restarted when upgrading --panel B`);

      // 5. --uninstall without --panel or --all MUST refuse when multiple instances exist and list installed panelUrls!
      const agentBPid4 = spawnBg(namedAgentBin, ["-config", path.join(namedCfgDir, "config.json")]);
      await new Promise((r) => setTimeout(r, 100));

      const uninstAmbiguous = spawnSync("/bin/sh", [scriptFile, "--uninstall"], {
        encoding: "utf8",
        timeout: 15_000,
        env: commonEnv,
      });
      assert.notEqual(uninstAmbiguous.status, 0, `${label}: --uninstall without --panel/--all must fail when 2 instances exist`);
      assert.match(uninstAmbiguous.stderr, /--panel/);
      assert.match(uninstAmbiguous.stderr, /--all/);
      assert.match(uninstAmbiguous.stderr, /https:\/\/panel-a\.example\.com/);
      assert.match(uninstAmbiguous.stderr, /https:\/\/panel-b\.example\.com:8443/);
      assert.equal(isPidAlive(agentAPid3), true);
      assert.equal(isPidAlive(agentBPid4), true);

      // 6. Uninstall Primary Slot (`--uninstall --panel https://panel-a.example.com`) while Panel B exists ->
      //    removes Primary Slot without deleting `/etc/justforward/instances/<panelBKey>` or Panel B's isolated binaries!
      const uninstARes = spawnSync("/bin/sh", [
        scriptFile, "--uninstall", "--panel", "https://panel-a.example.com",
      ], { encoding: "utf8", timeout: 20_000, env: commonEnv });
      assert.equal(uninstARes.status, 0, `${label} --uninstall --panel A failed:\n${uninstARes.stderr}`);
      assert.equal(isPidAlive(agentAPid3), false);
      assert.equal(isPidAlive(runtimeAPid2), false);
      assert.equal(fs.existsSync(primaryCfgDir), false);
      assert.equal(fs.existsSync(primaryAgentBin), false);
      assert.equal(fs.existsSync(primaryRuntimeBin), false);
      assert.equal(fs.existsSync(path.join(systemdUnitDir, "justforward-agent.service")), false);

      // Panel B MUST remain completely intact!
      assert.equal(fs.existsSync(path.join(namedCfgDir, "config.json")), true, `${label}: /etc/justforward/instances/<keyB> must survive Primary uninstall`);
      assert.equal(fs.existsSync(namedAgentBin), true, `${label}: Panel B isolated agent binary must survive Primary uninstall`);
      assert.equal(fs.existsSync(namedRuntimeBin), true, `${label}: Panel B isolated runtime binary must survive Primary uninstall`);
      assert.equal(fs.existsSync(path.join(systemdUnitDir, `${namedServiceName}.service`)), true);
      assert.equal(isPidAlive(agentBPid4), true);
      assert.equal(isPidAlive(runtimeBPid2), true);

      // 7. With only 1 instance remaining on the host (Panel B), `--uninstall` without `--panel` cleanly uninstalls Panel B!
      const uninstRemainingRes = spawnSync("/bin/sh", [scriptFile, "--uninstall"], {
        encoding: "utf8",
        timeout: 20_000,
        env: commonEnv,
      });
      assert.equal(uninstRemainingRes.status, 0, `${label} --uninstall single remaining named instance failed:\n${uninstRemainingRes.stderr}`);
      assert.equal(isPidAlive(agentBPid4), false);
      assert.equal(isPidAlive(runtimeBPid2), false);
      assert.equal(fs.existsSync(namedInstanceRoot), false);
      assert.equal(fs.existsSync(namedAgentBin), false);
      assert.equal(fs.existsSync(namedRuntimeBin), false);
      assert.equal(fs.existsSync(etcRoot), false, `${label}: empty /etc/justforward should be rmdir'd once last instance uninstalls`);
    } finally {
      for (const pid of spawnedPids) {
        try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("migrate-agent-legacy.sh skips named-slot migration when primary or sibling named slot already manages the same panel", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-migrate-named-slot-dedup-"));
  try {
    const migrateSh = fs.readFileSync("scripts/migrate-agent-legacy.sh", "utf8");
    const legacyDir = path.join(dir, "legacy");
    const etcRoot = path.join(dir, "etc", "justforward");
    const primaryDir = path.join(etcRoot, "agent");
    const slotADir = path.join(etcRoot, "instances", "slot-a", "agent");
    const slotBDir = path.join(etcRoot, "instances", "slot-b", "agent");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    fs.mkdirSync(slotADir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    fs.writeFileSync(
      path.join(legacyDir, "config.json"),
      '{"panelUrl":"https://Panel.Example.COM:443///","token":"tok_legacy"}',
    );

    // 1. Primary slot manages the same canonical panelUrl -> migrating into named slot-b must skip.
    fs.writeFileSync(
      path.join(primaryDir, "config.json"),
      '{"panelUrl":"https://panel.example.com","token":"tok_primary"}',
    );
    const skipPrimary = spawnSync("/bin/sh", [
      "-s", "--", "--apply", "--legacy-dir", legacyDir, "--config-dir", `${slotBDir}/`,
    ], {
      input: migrateSh,
      encoding: "utf8",
      env: { ...process.env, JUSTFORWARD_AGENT_STATE_DIR: stateDir },
    });
    assert.equal(skipPrimary.status, 0, skipPrimary.stderr);
    assert.match(skipPrimary.stdout, /already managed by primary slot/i);
    assert.equal(fs.existsSync(path.join(slotBDir, "config.json")), false);

    // 2. Primary slot manages a different panel, but sibling named slot-a manages the same panel -> must skip.
    fs.writeFileSync(
      path.join(primaryDir, "config.json"),
      '{"panelUrl":"https://other-panel.example.com","token":"tok_primary"}',
    );
    fs.writeFileSync(
      path.join(slotADir, "config.json"),
      '{"panelUrl":"https://panel.example.com/","token":"tok_slot_a"}',
    );
    const skipSibling = spawnSync("/bin/sh", [
      "-s", "--", "--apply", "--legacy-dir", legacyDir, "--config-dir", slotBDir,
    ], {
      input: migrateSh,
      encoding: "utf8",
      env: { ...process.env, JUSTFORWARD_AGENT_STATE_DIR: stateDir },
    });
    assert.equal(skipSibling.status, 0, skipSibling.stderr);
    assert.match(skipSibling.stdout, /already managed by named slot/i);
    assert.equal(fs.existsSync(path.join(slotBDir, "config.json")), false);

    // 3. Neither primary nor sibling named slot manages the panel -> migrates cleanly into slot-b.
    fs.writeFileSync(
      path.join(slotADir, "config.json"),
      '{"panelUrl":"https://another-panel.example.com","token":"tok_slot_a"}',
    );
    const migrateOk = spawnSync("/bin/sh", [
      "-s", "--", "--apply", "--legacy-dir", legacyDir, "--config-dir", slotBDir,
    ], {
      input: migrateSh,
      encoding: "utf8",
      env: { ...process.env, JUSTFORWARD_AGENT_STATE_DIR: stateDir },
    });
    assert.equal(migrateOk.status, 0, migrateOk.stderr);
    assert.equal(fs.existsSync(path.join(slotBDir, "config.json")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createInteractiveMenuSandbox(prefix: string, withSpace = false) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = withSpace ? path.join(baseDir, "jf dir space") : baseDir;
  const mockBinDir = path.join(dir, "mockbin");
  const usrLocalBin = path.join(dir, "usr-local-bin");
  const libBinRoot = path.join(dir, "usr-local-lib-jf");
  const etcRoot = path.join(dir, "etc", "justforward");
  const primaryCfgDir = path.join(etcRoot, "agent");
  const legacyCfgDir = path.join(dir, "etc", "justforward-agent");
  const primaryRuntimeCfgDir = path.join(etcRoot, "runtime");
  const primaryRealmCfgDir = path.join(etcRoot, "realm");
  const varLibRoot = path.join(dir, "var", "lib");
  const varLogRoot = path.join(dir, "var", "log");
  const runRoot = path.join(dir, "run");
  const primaryStateDir = path.join(varLibRoot, "justforward-agent");
  const primaryLogDir = path.join(varLogRoot, "justforward-agent");
  const primaryRunDir = path.join(runRoot, "justforward-agent");
  const systemdUnitDir = path.join(dir, "etc", "systemd", "system");
  const systemdRunDir = path.join(runRoot, "systemd", "system");
  const initdDir = path.join(dir, "etc", "init.d");
  const lockDir = path.join(runRoot, "installer.lock");
  const curlLog = path.join(dir, "curl.log");
  const systemctlLog = path.join(dir, "systemctl.log");
  const pkgLog = path.join(dir, "pkg.log");

  for (const d of [
    mockBinDir,
    usrLocalBin,
    libBinRoot,
    etcRoot,
    varLibRoot,
    varLogRoot,
    runRoot,
    primaryLogDir,
    systemdUnitDir,
    systemdRunDir,
    initdDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const agentPayloadPath = path.join(dir, "agent-release-payload");
  fs.writeFileSync(agentPayloadPath, `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-register" ]; then
    cfg=""
    prev=""
    for b in "$@"; do
      if [ "$prev" = "-config" ]; then cfg="$b"; fi
      prev="$b"
    done
    printf '{"id":"registered_ok","tokenHash":"hash"}\\n' > "$(dirname "$cfg")/installation.json"
    exit 0
  fi
done
exit 0
`, { mode: 0o755 });
  const agentSha = crypto.createHash("sha256").update(fs.readFileSync(agentPayloadPath)).digest("hex");

  const runtimePayloadPath = path.join(dir, "runtime-release-payload");
  fs.writeFileSync(runtimePayloadPath, `#!/bin/sh
case "\${1:-}" in
  -V|--version) echo "justforward-runtime 3.3.3-justforward.1 (linux/amd64)"; exit 0 ;;
  -h|--help) echo "Usage: -L -F"; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  const runtimeSha = crypto.createHash("sha256").update(fs.readFileSync(runtimePayloadPath)).digest("hex");

  const realmSrcDir = path.join(dir, "realm-src");
  fs.mkdirSync(realmSrcDir, { recursive: true });
  fs.writeFileSync(path.join(realmSrcDir, "realm"), "#!/bin/sh\necho realm-ok\n", { mode: 0o755 });
  const realmArchivePath = path.join(dir, "realm.tar.gz");
  const tarRes = spawnSync("tar", ["-czf", realmArchivePath, "-C", realmSrcDir, "realm"], { encoding: "utf8" });
  assert.equal(tarRes.status, 0, tarRes.stderr);
  const realmArchiveSha = crypto.createHash("sha256").update(fs.readFileSync(realmArchivePath)).digest("hex");

  for (const noop of ["apk", "dnf", "yum", "zypper", "pacman", "sysctl", "restorecon", "rc-service", "rc-update", "nft", "iptables", "ip6tables", "ipset"]) {
    fs.writeFileSync(path.join(mockBinDir, noop), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  fs.writeFileSync(path.join(mockBinDir, "apt-get"), `#!/bin/sh
printf 'apt-get %s\\n' "$*" >> "${pkgLog.replace(/\\/g, "/")}"
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(mockBinDir, "systemctl"), `#!/bin/sh
printf 'systemctl %s\\n' "$*" >> "${systemctlLog.replace(/\\/g, "/")}"
if [ "\${1:-}" = "is-active" ]; then
  case "\${3:-\${2:-}}" in
    justforward-agent) exit 0 ;;
    *) exit 3 ;;
  esac
fi
if [ "\${1:-}" = "status" ]; then
  echo "Loaded: loaded (\${2:-})"
  exit 0
fi
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(mockBinDir, "journalctl"), `#!/bin/sh
echo "journal-line-for-$2"
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(mockBinDir, "uname"), "#!/bin/sh\necho x86_64\n", { mode: 0o755 });
  fs.writeFileSync(path.join(mockBinDir, "hexdump"), "#!/bin/sh\ncat >/dev/null 2>&1 || true\n", { mode: 0o755 });
  fs.writeFileSync(path.join(mockBinDir, "od"), "#!/bin/sh\ncat >/dev/null 2>&1 || true\n", { mode: 0o755 });
  fs.writeFileSync(path.join(mockBinDir, "curl"), `#!/bin/sh
dest=""
url=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then dest="$a"; fi
  case "$a" in http://*|https://*) url="$a" ;; esac
  prev="$a"
done
printf 'curl url=%s proxy=%s\\n' "$url" "\${JUSTFORWARD_AGENT_PROXY:-}" >> "${curlLog.replace(/\\/g, "/")}"
if [ -n "$dest" ]; then
  case "$url" in
    *realm-*.tar.gz*) cp "${realmArchivePath.replace(/\\/g, "/")}" "$dest"; exit 0 ;;
    *gost-*) cp "${runtimePayloadPath.replace(/\\/g, "/")}" "$dest"; exit 0 ;;
    *) cp "${agentPayloadPath.replace(/\\/g, "/")}" "$dest"; exit 0 ;;
  esac
fi
exit 1
`, { mode: 0o755 });

  const primaryAgentBin = path.join(usrLocalBin, "justforward-agent");
  const primaryRuntimeBin = path.join(usrLocalBin, "justforward-runtime");
  const realmBin = path.join(usrLocalBin, "realm");

  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    PATH: `${mockBinDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    JUSTFORWARD_ASSUME_ROOT: "1",
    JUSTFORWARD_INSTALLER_LOCK_DIR: lockDir,
    JUSTFORWARD_AGENT_AMD64_SHA256: agentSha,
    JUSTFORWARD_GOST_AMD64_SHA256: runtimeSha,
    JUSTFORWARD_REALM_VERSION: "2.9.5",
    JUSTFORWARD_REALM_SHA256: realmArchiveSha,
    GO_AGENT_BIN: primaryAgentBin,
    RUNTIME_BIN: primaryRuntimeBin,
    REALM_BIN: realmBin,
    CONFIG_DIR: primaryCfgDir,
    LEGACY_CONFIG_DIR: legacyCfgDir,
    RUNTIME_CONFIG_DIR: primaryRuntimeCfgDir,
    REALM_CONFIG_DIR: primaryRealmCfgDir,
    STATE_DIR: primaryStateDir,
    AGENT_RUN_DIR: primaryRunDir,
    LOG_DIR: primaryLogDir,
    PID_FILE: path.join(runRoot, "justforward-agent.pid"),
    JUSTFORWARD_ETC_ROOT: etcRoot,
    JUSTFORWARD_LIB_BIN_ROOT: libBinRoot,
    JUSTFORWARD_VAR_LIB_ROOT: varLibRoot,
    JUSTFORWARD_VAR_LOG_ROOT: varLogRoot,
    JUSTFORWARD_RUN_ROOT: runRoot,
    JUSTFORWARD_SYSTEMD_RUN_DIR: systemdRunDir,
    JUSTFORWARD_SYSTEMD_UNIT_PREFIX: `${systemdUnitDir.replace(/\\/g, "/")}/`,
    JUSTFORWARD_INITD_PREFIX: `${initdDir.replace(/\\/g, "/")}/`,
    ...extra,
  });

  const seedSlot = (slot: "primary" | string, panelUrl: string, token: string, proxyUrl = "") => {
    const cfgDir = slot === "primary" ? primaryCfgDir : path.join(etcRoot, "instances", slot, "agent");
    const logDir = slot === "primary" ? primaryLogDir : path.join(varLogRoot, `justforward-agent-${slot}`);
    const agentBin = slot === "primary" ? primaryAgentBin : path.join(libBinRoot, slot, "justforward-agent");
    const runtimeBin = slot === "primary" ? primaryRuntimeBin : path.join(libBinRoot, slot, "justforward-runtime");
    const svcName = slot === "primary" ? "justforward-agent" : `justforward-agent-${slot}`;
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(path.dirname(agentBin), { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ panelUrl, token, interval: 30, proxyUrl }));
    fs.copyFileSync(agentPayloadPath, agentBin);
    fs.chmodSync(agentBin, 0o755);
    fs.writeFileSync(path.join(systemdUnitDir, `${svcName}.service`), "[Unit]\nDescription=Mock\n");
    return { cfgDir, logDir, agentBin, runtimeBin, svcName };
  };

  const runMenu = (scriptContent: string, ttyLines: string | null, args: string[] = [], extraEnv: Record<string, string> = {}) => {
    const scriptFile = path.join(dir, `installer-${Math.random().toString(16).slice(2)}.sh`);
    const ttyIn = path.join(dir, `tty-in-${Math.random().toString(16).slice(2)}.txt`);
    const ttyOut = path.join(dir, `tty-out-${Math.random().toString(16).slice(2)}.txt`);
    fs.writeFileSync(scriptFile, scriptContent, { mode: 0o755 });
    fs.writeFileSync(ttyOut, "");
    const envOverrides: Record<string, string> = { ...extraEnv };
    if (ttyLines !== null) {
      fs.writeFileSync(ttyIn, ttyLines);
      envOverrides.JUSTFORWARD_TTY_IN = ttyIn;
      envOverrides.JUSTFORWARD_TTY_OUT = ttyOut;
    }
    const res = spawnSync("/bin/sh", [scriptFile, ...args], {
      encoding: "utf8",
      timeout: 15_000,
      env: env(envOverrides),
    });
    const out = fs.existsSync(ttyOut) ? fs.readFileSync(ttyOut, "utf8") : "";
    return { res, out, ttyIn, ttyOut };
  };

  return {
    baseDir,
    dir,
    etcRoot,
    libBinRoot,
    primaryCfgDir,
    primaryAgentBin,
    primaryRuntimeBin,
    primaryLogDir,
    realmBin,
    systemdUnitDir,
    lockDir,
    curlLog,
    systemctlLog,
    pkgLog,
    seedSlot,
    runMenu,
    cleanup: () => fs.rmSync(baseDir, { recursive: true, force: true }),
  };
}

test("interactive menu entry, EOF safety, non-TTY help fallback, one-click defaultToken, and absence of global /usr/local/bin/jf shortcuts", () => {
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedNoToken = generateInstallScript("https://panel-default.example.com", { releaseVersion: "1.5.0" });
  const generatedWithToken = generateInstallScript("https://panel-oneclick.example.com", {
    defaultToken: "tok_oneclick_silent",
    releaseVersion: "1.5.0",
  });

  // Never create global /usr/local/bin/jf or /usr/local/bin/justforward shortcuts.
  for (const [label, content] of [["repo", installSh], ["generated", generatedNoToken]] as const) {
    assert.equal(content.includes("/usr/local/bin/jf"), false, `${label}: must never install /usr/local/bin/jf`);
    assert.doesNotMatch(content, /\/usr\/local\/bin\/justforward(?![-\w])/, `${label}: must never install /usr/local/bin/justforward shortcut`);
    assert.match(content, /scripts\/install-agent\.sh" \| sh/, `${label}: show_help must highlight 0-arg interactive command`);
  }

  const sb = createInteractiveMenuSandbox("jf-menu-entry-");
  try {
    for (const [label, content] of [["repo", installSh], ["generated", generatedNoToken]] as const) {
      // 1. 0-arg on TTY enters menu, shows empty-host status header, exits cleanly on 0.
      const exit0 = sb.runMenu(content, "0\n");
      assert.equal(exit0.res.status, 0, `${label} menu exit 0 failed: ${exit0.res.stderr}`);
      assert.match(exit0.out, /当前主机未安装任何 JustForward Agent 实例/);
      assert.match(exit0.out, /1\) 安装 \/ 接入面板节点/);
      assert.match(exit0.out, /6\) 卸载 Agent/);
      assert.match(exit0.out, /已退出 JustForward Agent 管理菜单/);

      // 2. Immediate EOF on TTY exits cleanly with status 0 (no infinite spin).
      const eofEmpty = sb.runMenu(content, "");
      assert.equal(eofEmpty.res.status, 0, `${label} empty EOF must exit 0 cleanly: ${eofEmpty.res.stderr}`);
      assert.match(eofEmpty.out, /请选择操作/);

      // 3. Truncated EOF halfway through Option 1 exits cleanly with status 0 without creating config.
      const eofMid = sb.runMenu(content, "1\nhttps://panel-partial.example.com\n");
      assert.equal(eofMid.res.status, 0, `${label} mid-prompt EOF must exit 0 cleanly: ${eofMid.res.stderr}`);
      assert.equal(fs.existsSync(path.join(sb.primaryCfgDir, "config.json")), false, `${label} partial EOF must not install`);

      // 4. Non-TTY 0-arg cleanly falls back to show_help with exit 0.
      const nonTty = sb.runMenu(content, null, [], {
        JUSTFORWARD_NON_INTERACTIVE: "true",
        JUSTFORWARD_TTY_IN: "/nonexistent/tty",
        JUSTFORWARD_TTY_OUT: "/nonexistent/tty",
      });
      assert.equal(nonTty.res.status, 0, `${label} non-TTY fallback failed: ${nonTty.res.stderr}`);
      assert.match(nonTty.res.stdout, /--panel/);
      assert.match(nonTty.res.stdout, /scripts\/install-agent\.sh" \| sh/);

      // 5. Explicit --menu / menu / interactive / -i enters menu, and bad --menu combos are rejected.
      for (const flag of ["menu", "interactive", "--menu", "-i"]) {
        const exp = sb.runMenu(content, "0\n", [flag]);
        assert.equal(exp.res.status, 0, `${label} ${flag} failed: ${exp.res.stderr}`);
        assert.match(exp.out, /JustForward Agent 交互式管理菜单/);
      }
      for (const badArgs of [["--menu", "--uninstall"], ["--menu", "--unknown-flag"], ["--menu", "extra"], ["--menu", "--all"]]) {
        const bad = sb.runMenu(content, "0\n", badArgs);
        assert.notEqual(bad.res.status, 0, `${label} should reject ${badArgs.join(" ")}`);
      }
    }

    // 6. One-click defaultToken in generateInstallScript stays 100% non-interactive even when TTY is available!
    const oneClick = sb.runMenu(generatedWithToken, "0\n", [], {});
    assert.equal(oneClick.res.status, 0, `one-click defaultToken failed:\n${oneClick.res.stdout}\n${oneClick.res.stderr}`);
    assert.equal(oneClick.out, "", "one-click defaultToken must NOT open interactive menu");
    const ocCfg = JSON.parse(fs.readFileSync(path.join(sb.primaryCfgDir, "config.json"), "utf8"));
    assert.equal(ocCfg.panelUrl, "https://panel-oneclick.example.com");
    assert.equal(ocCfg.token, "tok_oneclick_silent");

    // 7. AGENT_TOKEN env var with 0 args in scripts/install-agent.sh also stays non-interactive even when TTY is available!
    fs.rmSync(sb.primaryCfgDir, { recursive: true, force: true });
    fs.rmSync(path.join(sb.systemdUnitDir, "justforward-agent.service"), { force: true });
    const envTokRun = sb.runMenu(installSh, "0\n", [], {
      PANEL_URL: "https://panel-env-tok.example.com",
      AGENT_TOKEN: "tok_env_silent",
      JUSTFORWARD_AGENT_RELEASE_VERSION: "1.5.0",
    });
    assert.equal(envTokRun.res.status, 0, `AGENT_TOKEN 0-arg failed:\n${envTokRun.res.stdout}\n${envTokRun.res.stderr}`);
    assert.equal(envTokRun.out, "", "AGENT_TOKEN 0-arg must NOT open interactive menu");
    const envCfg = JSON.parse(fs.readFileSync(path.join(sb.primaryCfgDir, "config.json"), "utf8"));
    assert.equal(envCfg.panelUrl, "https://panel-env-tok.example.com");
    assert.equal(envCfg.token, "tok_env_silent");
  } finally {
    sb.cleanup();
  }
});

test("interactive menu Option 1 guided install validates URL/token/proxy/accelerator/version across repo and generated scripts", () => {
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel-default.example.com", { releaseVersion: "1.5.0" });

  for (const [label, content, panelLines, expectedPanel] of [
    ["repo", installSh, ["ftp://bad.example.com", "https://panel-guided.example.com:8443/"], "https://panel-guided.example.com:8443"],
    ["generated", generatedSh, ["bad-panel", ""], "https://panel-default.example.com"],
  ] as const) {
    const sb = createInteractiveMenuSandbox(`jf-menu-opt1-${label}-`);
    try {
      const ttyScript = [
        "1",
        ...panelLines,
        "", // empty token -> rejected
        "tok_guided_123",
        "ftp://bad-proxy:8080", // invalid proxy -> rejected
        "socks5://127.0.0.1:1080", // normalized to socks5h://
        "not-http-accel", // invalid accelerator -> rejected
        "https://mirror.example.com///",
        "not-a-semver", // invalid version -> rejected
        "v1.7.2",
        "0",
      ].join("\n") + "\n";

      const run = sb.runMenu(content, ttyScript);
      assert.equal(run.res.status, 0, `${label} Option 1 failed:\nstdout:\n${run.res.stdout}\nstderr:\n${run.res.stderr}\ntty:\n${run.out}`);
      assert.match(run.out, /面板地址必须以 http:\/\/ 或 https:\/\//);
      assert.match(run.out, /节点 Token 不能为空/);
      assert.match(run.out, /代理地址无效/);
      assert.match(run.out, /GitHub 加速地址必须以 http:\/\/ 或 https:\/\//);
      assert.match(run.out, /无效的 Release 版本号/);

      const cfg = JSON.parse(fs.readFileSync(path.join(sb.primaryCfgDir, "config.json"), "utf8"));
      assert.equal(cfg.panelUrl, expectedPanel);
      assert.equal(cfg.token, "tok_guided_123");
      assert.equal(cfg.proxyUrl, "socks5h://127.0.0.1:1080");
      assert.equal(fs.existsSync(sb.lockDir), false, `${label}: installer lock must be released after menu install`);

      const curls = fs.readFileSync(sb.curlLog, "utf8");
      assert.match(curls, /https:\/\/mirror\.example\.com\/https:\/\/github\.com\/crazy0x70\/JustForward\/releases\/download\/v1\.7\.2\/justforward-agent-linux-amd64/);
      assert.match(curls, /proxy=socks5h:\/\/127\.0\.0\.1:1080/);
      // Updated live status header on menu redraw must show the newly installed slot.
      assert.match(run.out, new RegExp(`justforward-agent -> ${expectedPanel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    } finally {
      sb.cleanup();
    }
  }
});

test("interactive menu Options 2, 3, 4, 5, 6 support multi-slot selection, tool installation, service control, logs, and confirmed uninstall", () => {
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel-a.example.com", { releaseVersion: "1.5.0" });

  const panelA = "https://panel-a.example.com";
  const panelB = "https://panel-b.example.com:8443";
  const panelBKey = crypto.createHash("sha256").update(panelB).digest("hex").slice(0, 12);
  const svcB = `justforward-agent-${panelBKey}`;

  for (const [label, content] of [["repo", installSh], ["generated", generatedSh]] as const) {
    // Include spaces in sandbox base path to verify space-safe POSIX handling across multi-slot operations!
    const sb = createInteractiveMenuSandbox(`jf-menu-multi-${label}-`, true);
    try {
      const slotA = sb.seedSlot("primary", panelA, "tok_a", "socks5h://127.0.0.1:1080");
      const slotB = sb.seedSlot(panelBKey, panelB, "tok_b", "");
      fs.writeFileSync(path.join(slotA.logDir, "justforward-agent-stderr.log"), "agent-a-log-line-1\nagent-a-log-line-2\n");
      fs.writeFileSync(path.join(slotB.logDir, `${svcB}-stderr.log`), "agent-b-log-line-1\n");

      // Option 2: upgrade specific slot (slot 2 = Panel B) with explicit version + accelerator, then upgrade all ('a').
      const upgSingle = sb.runMenu(content, [
        "2",
        "99", // invalid slot -> re-prompt
        "2",  // select Panel B
        "v1.8.0",
        "https://accel.example.com/",
        "0",
      ].join("\n") + "\n");
      assert.equal(upgSingle.res.status, 0, `${label} Option 2 single failed:\n${upgSingle.res.stderr}\n${upgSingle.out}`);
      assert.match(upgSingle.out, /无效选择/);
      assert.match(upgSingle.out, /justforward-agent -> https:\/\/panel-a\.example\.com \[运行中 \(active\)\]/);
      assert.match(upgSingle.out, new RegExp(`${svcB} -> https://panel-b\\.example\\.com:8443 \\[已停止 \\(stopped\\)\\]`));
      const scSingle = fs.readFileSync(sb.systemctlLog, "utf8");
      assert.match(scSingle, new RegExp(`systemctl restart ${svcB}`));
      assert.doesNotMatch(scSingle, /systemctl restart justforward-agent\n/);
      const curlSingle = fs.readFileSync(sb.curlLog, "utf8");
      assert.match(curlSingle, /https:\/\/accel\.example\.com\/https:\/\/github\.com\/crazy0x70\/JustForward\/releases\/download\/v1\.8\.0\//);

      fs.rmSync(sb.systemctlLog, { force: true });
      const upgAll = sb.runMenu(content, [
        "2",
        "a", // upgrade all instances
        "v1.8.1",
        "",
        "0",
      ].join("\n") + "\n");
      assert.equal(upgAll.res.status, 0, `${label} Option 2 all failed:\n${upgAll.res.stderr}`);
      const scAll = fs.readFileSync(sb.systemctlLog, "utf8");
      assert.match(scAll, /systemctl restart justforward-agent\n/);
      assert.match(scAll, new RegExp(`systemctl restart ${svcB}`));
      // Verify Panel A's existing proxyUrl was preserved across interactive upgrade!
      const cfgAAfterUpg = JSON.parse(fs.readFileSync(path.join(slotA.cfgDir, "config.json"), "utf8"));
      assert.equal(cfgAAfterUpg.proxyUrl, "socks5h://127.0.0.1:1080");

      // Option 3: install-tool picker -> gost for slot 2 (Panel B), realm, and socat.
      fs.rmSync(slotB.runtimeBin, { force: true });
      fs.rmSync(sb.primaryRuntimeBin, { force: true });
      fs.rmSync(sb.realmBin, { force: true });
      fs.rmSync(sb.pkgLog, { force: true });
      const toolsRun = sb.runMenu(content, [
        "3", "1", "2", // gost -> slot 2 (Panel B)
        "3", "2",      // realm
        "3", "5",      // socat
        "0",
      ].join("\n") + "\n", [], { JUSTFORWARD_AGENT_RELEASE_VERSION: "1.8.1" });
      assert.equal(toolsRun.res.status, 0, `${label} Option 3 failed:\n${toolsRun.res.stdout}\n${toolsRun.res.stderr}\n${toolsRun.out}`);
      assert.equal(fs.existsSync(slotB.runtimeBin), true, `${label}: gost runtime must install to selected slot 2`);
      assert.equal(fs.existsSync(sb.primaryRuntimeBin), false, `${label}: selecting slot 2 for gost must not write primary runtime`);
      assert.equal(fs.existsSync(sb.realmBin), true, `${label}: realm must be installed`);
      assert.match(fs.readFileSync(sb.pkgLog, "utf8"), /apt-get install -y -qq socat/);

      // Option 4: service control (slot 2 stop, all default restart) & Option 5: status + recent logs.
      fs.rmSync(sb.systemctlLog, { force: true });
      const svcAndLogs = sb.runMenu(content, [
        "4", "2", "3", // slot 2 -> stop
        "4", "a", "",  // all -> default (restart)
        "5", "1",      // status & logs for slot 1
        "0",
      ].join("\n") + "\n");
      assert.equal(svcAndLogs.res.status, 0, `${label} Options 4/5 failed:\n${svcAndLogs.res.stderr}\n${svcAndLogs.out}`);
      const scCtrl = fs.readFileSync(sb.systemctlLog, "utf8");
      assert.match(scCtrl, new RegExp(`systemctl stop ${svcB}`));
      assert.match(scCtrl, /systemctl restart justforward-agent\n/);
      assert.match(scCtrl, new RegExp(`systemctl restart ${svcB}`));
      assert.match(svcAndLogs.out, /Agent 状态 \(justforward-agent\)/);
      assert.match(svcAndLogs.out, /agent-a-log-line-2/);

      // Option 6: multi-slot uninstall -> cancel on N, confirm on y for slot 1 (Panel A), then confirm 'a' all!
      const uninstCancel = sb.runMenu(content, ["6", "1", "N", "0"].join("\n") + "\n");
      assert.equal(uninstCancel.res.status, 0, `${label} Option 6 cancel failed:\n${uninstCancel.res.stderr}`);
      assert.match(uninstCancel.out, /已取消卸载/);
      assert.equal(fs.existsSync(path.join(slotA.cfgDir, "config.json")), true, `${label}: cancel N must keep Panel A`);
      assert.equal(fs.existsSync(path.join(slotB.cfgDir, "config.json")), true, `${label}: cancel N must keep Panel B`);

      const uninstOne = sb.runMenu(content, ["6", "1", "y", "0"].join("\n") + "\n");
      assert.equal(uninstOne.res.status, 0, `${label} Option 6 slot 1 failed:\n${uninstOne.res.stderr}`);
      assert.equal(fs.existsSync(path.join(slotA.cfgDir, "config.json")), false, `${label}: confirmed uninstall must remove Panel A`);
      assert.equal(fs.existsSync(path.join(slotB.cfgDir, "config.json")), true, `${label}: uninstalling Panel A must keep Panel B`);

      // With only 1 slot remaining (Panel B), Options 4 and 5 auto-select without asking for slot number.
      fs.rmSync(sb.systemctlLog, { force: true });
      const singleAuto = sb.runMenu(content, ["4", "2", "5", "0"].join("\n") + "\n");
      assert.equal(singleAuto.res.status, 0, `${label} single-slot auto-select failed:\n${singleAuto.res.stderr}`);
      assert.match(singleAuto.out, new RegExp(`已自动选择唯一已安装实例: ${svcB}`));
      assert.match(fs.readFileSync(sb.systemctlLog, "utf8"), new RegExp(`systemctl start ${svcB}`));
      assert.match(singleAuto.out, /agent-b-log-line-1/);

      // Re-seed Panel A and test uninstalling all ('a' + 'yes').
      sb.seedSlot("primary", panelA, "tok_a");
      const uninstAll = sb.runMenu(content, ["6", "a", "yes", "0"].join("\n") + "\n");
      assert.equal(uninstAll.res.status, 0, `${label} Option 6 all failed:\n${uninstAll.res.stderr}`);
      assert.equal(fs.existsSync(path.join(slotA.cfgDir, "config.json")), false, `${label}: uninstall all must remove Panel A`);
      assert.equal(fs.existsSync(path.join(slotB.cfgDir, "config.json")), false, `${label}: uninstall all must remove Panel B`);

      // With 0 slots installed, Options 2, 4, and 5 notify the user cleanly to install first.
      const emptyNotices = sb.runMenu(content, ["2", "4", "5", "0"].join("\n") + "\n");
      assert.equal(emptyNotices.res.status, 0, `${label} empty-host Option 2/4/5 failed:\n${emptyNotices.res.stderr}`);
      assert.match(emptyNotices.out, /请先选择 1\) 安装/);
    } finally {
      sb.cleanup();
    }
  }
});

test("interactive menu regressions: dash-safe TTY open, subshell error recovery & state isolation, double-v rejection, OpenRC fd4 stderr, and q cancel", () => {
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel-default.example.com", { releaseVersion: "1.5.0" });
  const dashBin = fs.existsSync("/bin/dash") ? "/bin/dash" : "/bin/sh";

  for (const [label, content] of [["repo", installSh], ["generated", generatedSh]] as const) {
    const sb = createInteractiveMenuSandbox(`jf-menu-reg-${label}-`);
    try {
      // 1. Dash-safe am_tty_open_fds: calling am_tty_open_fds directly under /bin/dash (or /bin/sh) on an unreadable TTY_IN must return 1 cleanly, NEVER abort the shell with exit 2
      const missingTtyPath = path.join(sb.dir, "missing-tty-in");
      const openFdsSnippet = sliceBetween(content, "am_tty_open_fds() {", "am_tty_close_fds() {");
      const dashDirectRes = spawnSync(dashBin, ["-e", "-c", `
${openFdsSnippet}
TTY_IN="${missingTtyPath.replace(/\\/g, "/")}"
TTY_OUT="${path.join(sb.dir, "dash-out.txt").replace(/\\/g, "/")}"
TTY_FDS_OPEN="false"
if am_tty_open_fds; then
  echo "OPENED"
else
  echo "OPEN_FAILED_CLEANLY"
fi
`], { encoding: "utf8", timeout: 10_000 });
      assert.equal(dashDirectRes.status, 0, `${label}: am_tty_open_fds must not abort ${dashBin} (status=${dashDirectRes.status}): ${dashDirectRes.stderr}`);
      assert.match(dashDirectRes.stdout, /OPEN_FAILED_CLEANLY/);

      const dashScriptFile = path.join(sb.dir, `dash-check-${label}.sh`);
      fs.writeFileSync(dashScriptFile, content, { mode: 0o755 });
      const dashMissingRes = spawnSync(dashBin, [dashScriptFile, "--menu"], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          JUSTFORWARD_TTY_IN: missingTtyPath,
          JUSTFORWARD_TTY_OUT: path.join(sb.dir, "dash-out.txt"),
          JUSTFORWARD_FORCE_TTY: "true",
        },
      });
      assert.equal(dashMissingRes.status, 1, `${label}: expected clean exit 1 on missing TTY_IN, got ${dashMissingRes.status}: ${dashMissingRes.stderr}`);
      assert.match(dashMissingRes.stderr, /当前终端不支持交互模式|无法打开交互终端/);

      // 2. Option 1 cancel via 'q' on panel URL, proxy, accelerator, and version prompts — must return cleanly without installing
      const cancelOpt1 = sb.runMenu(content, [
        "1", "q",
        "1", "https://panel-cancel.example.com", "tok_cancel", "q",
        "1", "https://panel-cancel.example.com", "tok_cancel", "", "Q",
        "1", "https://panel-cancel.example.com", "tok_cancel", "", "", "q",
        "0",
      ].join("\n") + "\n");
      assert.equal(cancelOpt1.res.status, 0, `${label} Option 1 cancel failed:\n${cancelOpt1.res.stderr}`);
      assert.equal(fs.existsSync(path.join(sb.primaryCfgDir, "config.json")), false, `${label}: canceled Option 1 must not write config`);
      assert.equal((cancelOpt1.out.match(/已返回主菜单/g) || []).length, 4, `${label}: expected 4 cancel notices`);

      // 3. Double-v release version rejection (vv0.0.4, vV0.0.4, VV0.0.4) in Option 1, Option 2, and CLI --version
      const doubleVCli = sb.runMenu(content, null, ["--panel", "https://panel-vv.example.com", "--token", "tok_vv", "--version", "vV0.0.4", "--no-service"]);
      assert.notEqual(doubleVCli.res.status, 0, `${label}: CLI --version vV0.0.4 must be rejected`);
      assert.match(doubleVCli.res.stderr, /无效的 Release 版本号/);

      const doubleVOpt1 = sb.runMenu(content, [
        "1",
        "https://panel-doublev.example.com",
        "tok_doublev",
        "socks5://127.0.0.1:1080",
        "https://mirror-opt1.example.com/",
        "vv0.0.4",
        "vV0.0.4",
        "VV0.0.4",
        "v1.6.0",
        "2", "", "", // Subsequent Option 2 (Enter defaults) in SAME session must NOT inherit Option 1's mirror or v1.6.0!
        "0",
      ].join("\n") + "\n", [], { JUSTFORWARD_AGENT_RELEASE_VERSION: "1.5.0" });
      assert.equal(doubleVOpt1.res.status, 0, `${label} Option 1 double-v test failed:\n${doubleVOpt1.res.stderr}`);
      assert.match(doubleVOpt1.out, /无效的 Release 版本号: vv0\.0\.4/);
      assert.match(doubleVOpt1.out, /无效的 Release 版本号: vV0\.0\.4/);
      assert.match(doubleVOpt1.out, /无效的 Release 版本号: VV0\.0\.4/);
      const opt1Curls = fs.readFileSync(sb.curlLog, "utf8");
      assert.match(opt1Curls, /https:\/\/mirror-opt1\.example\.com\/https:\/\/github\.com\/crazy0x70\/JustForward\/releases\/download\/v1\.6\.0\/justforward-agent-linux-amd64 proxy=socks5h:\/\/127\.0\.0\.1:1080/);
      assert.match(opt1Curls, /^curl url=https:\/\/github\.com\/crazy0x70\/JustForward\/releases\/download\/v1\.5\.0\/justforward-agent-linux-amd64 proxy=socks5h:\/\/127\.0\.0\.1:1080$/m, `${label}: Option 1 mirror/version must NOT leak into subsequent Option 2:\n${opt1Curls}`);

      // 4. Single-slot Option 2 cancel via 'q' on version & accelerator prompts + double-v rejection in Option 2
      fs.rmSync(sb.systemctlLog, { force: true });
      fs.rmSync(sb.curlLog, { force: true });
      const singleOpt2Cancel = sb.runMenu(content, [
        "2", "vv1.9.0", "vV1.9.0", "q",
        "2", "v1.9.0", "Q",
        "0",
      ].join("\n") + "\n");
      assert.equal(singleOpt2Cancel.res.status, 0, `${label} single-slot Option 2 cancel failed:\n${singleOpt2Cancel.res.stderr}`);
      assert.match(singleOpt2Cancel.out, /已自动选择唯一已安装实例/);
      assert.match(singleOpt2Cancel.out, /无效的 Release 版本号: vv1\.9\.0/);
      assert.match(singleOpt2Cancel.out, /无效的 Release 版本号: vV1\.9\.0/);
      assert.equal(fs.existsSync(sb.curlLog), false, `${label}: canceled Option 2 must NOT download binaries`);
      if (fs.existsSync(sb.systemctlLog)) {
        assert.doesNotMatch(fs.readFileSync(sb.systemctlLog, "utf8"), /systemctl (restart|start|stop|daemon-reload)/, `${label}: canceled Option 2 must NOT restart service`);
      }

      // 5. Subshell error recovery & parent-state isolation:
      //    - Bad initial JUSTFORWARD_AGENT_PROXY in Option 2 fails inside subshell and returns to menu instead of exiting
      //    - Failed Option 4 (systemctl exit 1) prints [警告] and returns to menu instead of exiting
      const failBinDir = path.join(sb.dir, `failbin-${label}`);
      fs.mkdirSync(failBinDir, { recursive: true });
      fs.writeFileSync(path.join(failBinDir, "systemctl"), `#!/bin/sh
if [ "\${1:-}" = "is-active" ]; then exit 0; fi
echo "mock systemctl failure" >&2
exit 1
`, { mode: 0o755 });
      const errRecovery = sb.runMenu(content, [
        "2", "", "",       // fails because JUSTFORWARD_AGENT_PROXY is invalid
        "4", "1",          // fails because mocked systemctl restart exits 1
        "0",               // menu must STILL be alive to exit cleanly with 0!
      ].join("\n") + "\n", [], {
        PATH: `${failBinDir}:${path.join(sb.dir, "mockbin")}:${process.env.PATH || "/usr/bin:/bin"}`,
        JUSTFORWARD_AGENT_PROXY: "ftp://invalid-proxy:9999",
      });
      assert.equal(errRecovery.res.status, 0, `${label} menu must survive failed actions and exit 0:\nstderr=${errRecovery.res.stderr}\nout=${errRecovery.out}`);
      assert.equal((errRecovery.out.match(/\[警告\] 操作未完成/g) || []).length, 2, `${label}: both failed actions must report warning and return to menu:\n${errRecovery.out}`);
      assert.match(errRecovery.out, /已退出 JustForward Agent 管理菜单/);
      assert.equal(fs.existsSync(sb.lockDir), false, `${label}: lock must not be leaked after failed actions`);

      // 6. OpenRC status redirection order: rc-service stderr must go to fd 4 (TTY_OUT), not fd 1 (stdout)
      const openrcBinDir = path.join(sb.dir, `openrcbin-${label}`);
      fs.mkdirSync(openrcBinDir, { recursive: true });
      fs.writeFileSync(path.join(openrcBinDir, "rc-service"), `#!/bin/sh
echo "openrc-stdout-status"
echo "openrc-stderr-status" >&2
exit 0
`, { mode: 0o755 });
      // Verify static source uses `>&4 2>&1` (never `2>&1 >&4`)
      assert.match(content, /rc-service "\$SERVICE_NAME" status >&4 2>&1 \|\| true/, `${label}: OpenRC status must redirect stderr to fd 4`);
      assert.doesNotMatch(content, /rc-service "\$SERVICE_NAME" status 2>&1 >&4/, `${label}: must not reverse OpenRC redirection order`);
      // Execute the OpenRC branch directly in a subshell snippet to confirm stderr goes to fd 4 and NOT fd 1
      const openrcOutFile = path.join(sb.dir, `openrc-fd4-${label}.txt`);
      const openrcCheck = spawnSync("/bin/sh", ["-c", `
PATH="${openrcBinDir.replace(/\\/g, "/")}:$PATH"
SERVICE_NAME="justforward-agent"
exec 4>"${openrcOutFile.replace(/\\/g, "/")}"
rc-service "$SERVICE_NAME" status >&4 2>&1 || true
exec 4>&-
`], { encoding: "utf8" });
      assert.equal(openrcCheck.status, 0, openrcCheck.stderr);
      assert.equal(openrcCheck.stdout, "", `${label}: OpenRC stderr must NOT leak to stdout`);
      const fd4Content = fs.readFileSync(openrcOutFile, "utf8");
      assert.match(fd4Content, /openrc-stdout-status/);
      assert.match(fd4Content, /openrc-stderr-status/);
    } finally {
      sb.cleanup();
    }
  }
});

test("interactive menu hardens URL validation, targets broken-config slots by slot ID, supports upgrade accelerator 'off', and aligns IPv6 legacy migration", () => {
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel-default.example.com", {
    releaseVersion: "1.5.0",
    githubAcceleratorEnabled: true,
    githubAcceleratorUrl: "https://default-accel.example.com",
  });
  const migrateSh = fs.readFileSync("scripts/migrate-agent-legacy.sh", "utf8");

  // 1. No stale v0.0.4 prompt hints in scripts
  assert.doesNotMatch(installSh, /v0\.0\.4/);
  assert.doesNotMatch(generatedSh, /v0\.0\.4/);

  // 2. Generated script rejects double-v API tags and skips binary download when SHA-256 is unavailable (fail-closed)
  const doubleVApiRes = spawnSync("/bin/sh", ["-c", `
set -eu
${sliceBetween(generatedSh, "is_valid_release_version() {", "ensure_release_version() {")}
http_get_stdout() { printf '%s' '[{"tag_name":"vV1.2.3","draft":false},{"tag_name":"v1.2.4","draft":false}]'; }
release_tag_from_api_url "https://api.github.com/repos/crazy0x70/JustForward/releases?per_page=15"
`], { encoding: "utf8", timeout: 10_000 });
  assert.equal(doubleVApiRes.status, 0, doubleVApiRes.stderr);
  assert.equal(doubleVApiRes.stdout.trim(), "1.2.4");

  const skipDownloadRes = spawnSync("/bin/sh", ["-c", `
set -eu
RELEASE_VERSION="V1.5.0"
FALLBACK_RELEASE_VERSION=""
GITHUB_REPO="https://github.com/crazy0x70/JustForward"
GITHUB_ACCELERATOR_ENABLED="false"
GITHUB_ACCELERATOR_URL=""
${sliceBetween(generatedSh, "github_url() {", "github_repo_slug() {")}
${sliceBetween(generatedSh, "download_release_binary() {", "runtime_self_check() {")}
fetch_expected_sha256() { return 1; }
download_url_binary() { echo "SHOULD_NOT_DOWNLOAD:$1"; return 0; }
if download_release_binary "justforward-agent-linux-amd64" "/tmp/unused" "Agent" ""; then
  echo "UNEXPECTED_OK"
  exit 1
fi
echo "SKIPPED_CLEANLY"
`], { encoding: "utf8", timeout: 10_000 });
  assert.equal(skipDownloadRes.status, 0, skipDownloadRes.stderr);
  assert.match(skipDownloadRes.stdout, /SKIPPED_CLEANLY/);
  assert.doesNotMatch(skipDownloadRes.stdout, /SHOULD_NOT_DOWNLOAD/);
  assert.match(skipDownloadRes.stderr, /v1\.5\.0\/justforward-agent-linux-amd64/);

  // 3. Hardened am_is_valid_http_url rejects query/fragment/credentials/metacharacters/bad ports and accepts IPv6
  for (const [label, content] of [["repo", installSh], ["generated", generatedSh]] as const) {
    const validatorFn = sliceBetween(content, "am_is_valid_http_url() {", "am_release_installer_lock() {");
    const urlCheck = spawnSync("/bin/sh", ["-c", `
set -eu
${validatorFn}
for ok in "https://panel.example.com" "http://[2001:db8::1]:54321" "https://[2001:db8::1]/sub"; do
  am_is_valid_http_url "$ok" || { echo "REJECTED_VALID:$ok"; exit 1; }
done
for bad in "https://mirror.example.com?x=1" "https://mirror.example.com#frag" "https://user:pass@panel.example.com" "https://:8080" "https://panel.example.com:70000" 'https://a"b' 'https://a$b' 'https://a\`b' 'https://a\\b' "https://[]"; do
  if am_is_valid_http_url "$bad"; then echo "ACCEPTED_INVALID:$bad"; exit 1; fi
done
echo "URL_VALIDATOR_OK"
`], { encoding: "utf8", timeout: 10_000 });
    assert.equal(urlCheck.status, 0, `${label}: ${urlCheck.stdout} ${urlCheck.stderr}`);
    assert.match(urlCheck.stdout, /URL_VALIDATOR_OK/);
  }

  // 4. Multi-slot broken-config targeting (Option 2 upgrade, Option 3 gost, Option 6 uninstall) & Option 2 accelerator 'off'
  const panelB = "https://panel-healthy.example.com";
  const panelBKey = crypto.createHash("sha256").update(panelB).digest("hex").slice(0, 12);
  const svcB = `justforward-agent-${panelBKey}`;
  for (const [label, content] of [["repo", installSh], ["generated", generatedSh]] as const) {
    const sb = createInteractiveMenuSandbox(`jf-menu-broken-slot-${label}-`);
    try {
      const slotA = sb.seedSlot("primary", "", "tok_broken_primary", "");
      const slotB = sb.seedSlot(panelBKey, panelB, "tok_healthy_b", "");
      fs.rmSync(sb.primaryRuntimeBin, { force: true });
      fs.rmSync(slotB.runtimeBin, { force: true });

      // Option 3 gost -> select slot 1 (broken empty panelUrl) installs runtime ONLY into primary, not slot B
      const gostBroken = sb.runMenu(content, ["3", "1", "1", "0"].join("\n") + "\n", [], {
        JUSTFORWARD_AGENT_RELEASE_VERSION: "1.5.0",
      });
      assert.equal(gostBroken.res.status, 0, `${label} gost broken slot failed: ${gostBroken.res.stderr}`);
      assert.equal(fs.existsSync(sb.primaryRuntimeBin), true, `${label}: primary runtime must be installed`);
      assert.equal(fs.existsSync(slotB.runtimeBin), false, `${label}: sibling slot B runtime must stay untouched`);

      // Option 2 upgrade -> select slot 2 (Panel B) with 'off' clears default accelerator (generated script has default-accel.example.com!)
      fs.rmSync(sb.curlLog, { force: true });
      fs.rmSync(sb.systemctlLog, { force: true });
      const upgOff = sb.runMenu(content, ["2", "2", "v1.6.1", "off", "0"].join("\n") + "\n");
      assert.equal(upgOff.res.status, 0, `${label} Option 2 off failed: ${upgOff.res.stderr}`);
      const curls = fs.readFileSync(sb.curlLog, "utf8");
      assert.doesNotMatch(curls, /default-accel\.example\.com/, `${label}: typing 'off' must bypass default accelerator`);
      assert.match(curls, /https:\/\/github\.com\/crazy0x70\/JustForward\/releases\/download\/v1\.6\.1\/justforward-agent-linux-amd64/);

      // Option 6 uninstall -> select slot 1 (broken empty panelUrl) uninstalls ONLY primary and preserves slot B
      const uninstBroken = sb.runMenu(content, ["6", "1", "y", "0"].join("\n") + "\n");
      assert.equal(uninstBroken.res.status, 0, `${label} Option 6 broken slot failed: ${uninstBroken.res.stderr}`);
      assert.equal(fs.existsSync(path.join(slotA.cfgDir, "config.json")), false, `${label}: broken primary slot must be uninstalled`);
      assert.equal(fs.existsSync(path.join(slotB.cfgDir, "config.json")), true, `${label}: healthy sibling slot B must remain intact`);
      assert.doesNotMatch(uninstBroken.res.stderr, /请通过 --panel/);
    } finally {
      sb.cleanup();
    }
  }

  // 5. migrate-agent-legacy.sh canonicalizes equivalent IPv6 panelUrl forms
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-mig-ipv6-"));
  try {
    const legacyDir = path.join(migDir, "legacy");
    const primaryDir = path.join(migDir, "etc", "justforward", "agent");
    const targetDir = path.join(migDir, "etc", "justforward", "instances", "abcd1234abcd", "agent");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(primaryDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "config.json"), '{"panelUrl":"https://[2001:0db8:0000:0000::1]:443/","token":"tok1"}');
    fs.writeFileSync(path.join(primaryDir, "config.json"), '{"panelUrl":"https://[2001:db8::1]","token":"tok2"}');
    const migRes = spawnSync("/bin/sh", ["-s", "--", "--apply", "--legacy-dir", legacyDir, "--config-dir", targetDir], {
      input: migrateSh,
      encoding: "utf8",
      env: { ...process.env, JUSTFORWARD_AGENT_STATE_DIR: path.join(migDir, "state") },
    });
    assert.equal(migRes.status, 0, migRes.stderr);
    assert.match(migRes.stdout, /already managed by primary slot/i);
    assert.equal(fs.existsSync(path.join(targetDir, "config.json")), false);
  } finally {
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

test("interactive menu Option 1 preserves default GitHub accelerator on Enter and clears it on 'off', Option 2 preserves config.json without rewriting, and subshell installs signal traps", () => {
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel-default.example.com", {
    releaseVersion: "1.5.0",
    githubAcceleratorEnabled: true,
    githubAcceleratorUrl: "https://default-accel.example.com",
  });

  for (const [label, content] of [["repo", installSh], ["generated", generatedSh]] as const) {
    // 1. Subshell in am_run_menu_action installs INT/TERM/HUP cleanup traps
    const menuActionFn = sliceBetween(content, "am_run_menu_action() {", "am_tty_println() {");
    assert.match(menuActionFn, /trap cleanup_tmp EXIT/, `${label}: missing EXIT trap in am_run_menu_action`);
    assert.match(menuActionFn, /trap 'cleanup_tmp; exit 130' INT/, `${label}: missing INT trap in am_run_menu_action`);
    assert.match(menuActionFn, /trap 'cleanup_tmp; exit 143' TERM HUP/, `${label}: missing TERM/HUP trap in am_run_menu_action`);

    const sb = createInteractiveMenuSandbox(`jf-menu-accel-keep-${label}-`);
    try {
      const envWithDefaultAccel: Record<string, string> = label === "repo"
        ? {
            GITHUB_ACCELERATOR_ENABLED: "true",
            GITHUB_ACCELERATOR_URL: "https://default-accel.example.com",
          }
        : {};

      // 2. Option 1 pressing Enter keeps default accelerator
      const opt1Keep = sb.runMenu(
        content,
        [
          "1",
          "https://panel-opt1.example.com",
          "tok_opt1_keep",
          "", // direct proxy
          "", // Enter -> preserve default accelerator
          "v1.6.2",
          "0",
        ].join("\n") + "\n",
        [],
        envWithDefaultAccel,
      );
      assert.equal(opt1Keep.res.status, 0, `${label} Option 1 keep accel failed: ${opt1Keep.res.stderr}`);
      assert.match(opt1Keep.out, /当前: https:\/\/default-accel\.example\.com/);
      const curlsKeep = fs.readFileSync(sb.curlLog, "utf8");
      assert.match(curlsKeep, /https:\/\/default-accel\.example\.com\/https:\/\/github\.com\/crazy0x70\/JustForward\/releases\/download\/v1\.6\.2\/justforward-agent-linux-amd64/);

      // 3. Option 1 typing 'off' forces direct download even when default accelerator is configured
      fs.rmSync(sb.curlLog, { force: true });
      const opt1Off = sb.runMenu(
        content,
        [
          "1",
          "https://panel-opt1.example.com",
          "tok_opt1_keep",
          "", // direct proxy
          "off", // clear default accelerator
          "v1.6.3",
          "0",
        ].join("\n") + "\n",
        [],
        envWithDefaultAccel,
      );
      assert.equal(opt1Off.res.status, 0, `${label} Option 1 off accel failed: ${opt1Off.res.stderr}`);
      const curlsOff = fs.readFileSync(sb.curlLog, "utf8");
      assert.doesNotMatch(curlsOff, /default-accel\.example\.com/, `${label}: Option 1 'off' must bypass default accelerator`);
      assert.match(curlsOff, /https:\/\/github\.com\/crazy0x70\/JustForward\/releases\/download\/v1\.6\.3\/justforward-agent-linux-amd64/);

      // 4. Option 2 single-slot upgrade preserves extra keys in config.json without needless rewrite
      const cfgPath = path.join(sb.primaryCfgDir, "config.json");
      const rawWithExtra = JSON.stringify({
        panelUrl: "https://panel-opt1.example.com",
        token: "tok_opt1_keep",
        customComment: "preserve-me-on-upgrade",
      });
      fs.writeFileSync(cfgPath, rawWithExtra, { mode: 0o600 });
      const opt2Upg = sb.runMenu(content, ["2", "v1.6.4", "off", "0"].join("\n") + "\n");
      assert.equal(opt2Upg.res.status, 0, `${label} Option 2 single-slot upgrade failed: ${opt2Upg.res.stderr}`);
      assert.equal(fs.readFileSync(cfgPath, "utf8"), rawWithExtra, `${label}: Option 2 upgrade must not unnecessarily rewrite config.json`);
    } finally {
      sb.cleanup();
    }
  }
});

test("find_forwarding_pids matches JustForward socat processes when Linux /proc cmdline includes trailing spaces", () => {
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel-default.example.com", { releaseVersion: "1.5.0" });

  for (const [label, content] of [["repo", installSh], ["generated", generatedSh]] as const) {
    const fnBlock = sliceBetween(content, "find_forwarding_pids() {", "terminate_pids_gracefully() {");
    const run = spawnSync("/bin/sh", ["-c", `
set -eu
ACTIVE_SLOT_ID="primary"
RUNTIME_BIN="/usr/local/bin/justforward-runtime"
RUNTIME_CONFIG_DIR="/etc/justforward/runtime"
AGENT_RUN_DIR="/run/justforward-agent"
REALM_BIN="/usr/local/bin/realm"
REALM_CONFIG_DIR="/etc/justforward/realm"
JF_INSTANCES_DIR="/etc/justforward/instances"
JF_LIB_BIN_ROOT="/usr/local/lib/justforward"
count_other_installed_slots() { printf '0'; }
collect_slot_owned_ports() { printf ',10002,'; }
list_process_commands() {
  printf '4001\\t/usr/bin/socat\\t/usr/bin/socat TCP4-LISTEN:10002,fork,reuseaddr TCP:1.2.3.4:80 \\n'
  printf '4002\\t/usr/bin/dash\\t/bin/sh /usr/bin/socat TCP4-LISTEN:10002,fork,reuseaddr TCP:1.2.3.4:80 \\n'
  printf '4003\\t/usr/bin/socat\\t/usr/bin/socat TCP4-LISTEN:2375,fork,reuseaddr UNIX-CONNECT:/var/run/docker.sock \\n'
  printf '4004\\t/usr/bin/socat\\t/usr/bin/socat TCP4-LISTEN:10002,fork,reuseaddr TCP:1.2.3.4:80 EXTRA \\n'
}
${fnBlock}
echo "PRIMARY=$(find_forwarding_pids | tr '\\n' ',')"
ACTIVE_SLOT_ID="abcdef012345"
count_other_installed_slots() { printf '1'; }
echo "NAMED=$(find_forwarding_pids | tr '\\n' ',')"
`], { encoding: "utf8", timeout: 10_000 });
    assert.equal(run.status, 0, `${label} failed:\n${run.stderr}`);
    assert.match(run.stdout, /PRIMARY=4001,4002,/);
    assert.doesNotMatch(run.stdout, /4003|4004/);
    assert.match(run.stdout, /NAMED=4001,4002,/);
  }
});

test("interactive menu displays pinned release version and supports 'latest', do_install_tool resolves slots accurately, and am_release_installer_lock cleans stale parent-owned locks", async () => {
  const { AGENT_RELEASE_REQUIRED_ASSETS } = await import("./agentAssets");
  assert.ok(AGENT_RELEASE_REQUIRED_ASSETS.includes("SHA256SUMS"), "release readiness must require SHA256SUMS");

  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const generatedSh = generateInstallScript("https://panel-default.example.com", { releaseVersion: "1.5.0" });

  // 1. Option 1 & Option 2 show pinned default version and accept 'latest' to resolve latest GitHub release
  for (const [label, content] of [["repo", installSh], ["generated", generatedSh]] as const) {
    const sb = createInteractiveMenuSandbox(`jf-menu-ver-latest-${label}-`);
    try {
      const apiDir = path.join(sb.dir, "mock-api");
      fs.mkdirSync(apiDir, { recursive: true });
      const latestApiJson = path.join(apiDir, "latest.json");
      fs.writeFileSync(latestApiJson, '{"tag_name":"v1.9.0","draft":false,"prerelease":false}');
      // Extend mock curl to serve JUSTFORWARD_GITHUB_API_URL stdout requests
      const mockCurl = path.join(sb.dir, "mockbin", "curl");
      const origCurl = fs.readFileSync(mockCurl, "utf8");
      fs.writeFileSync(
        mockCurl,
        origCurl.replace(
          'if [ -n "$dest" ]; then',
          `if [ -z "$dest" ] && [ "$url" = "https://api.mock.local/latest" ]; then cat "${latestApiJson.replace(/\\/g, "/")}"; exit 0; fi\nif [ -n "$dest" ]; then`,
        ),
        { mode: 0o755 },
      );

      const extraEnv: Record<string, string> = {
        JUSTFORWARD_GITHUB_API_URL: "https://api.mock.local/latest",
        ...(label === "repo" ? { JUSTFORWARD_AGENT_RELEASE_VERSION: "1.5.0" } : {}),
      };

      // Option 1 with 'latest' resolves v1.9.0 instead of pinned v1.5.0
      const opt1Latest = sb.runMenu(
        content,
        [
          "1",
          "https://panel-ver.example.com",
          "tok_ver_latest",
          "", // direct proxy
          "", // default accel
          "latest",
          "0",
        ].join("\n") + "\n",
        [],
        extraEnv,
      );
      assert.equal(opt1Latest.res.status, 0, `${label} Option 1 latest failed: ${opt1Latest.res.stderr}`);
      assert.match(opt1Latest.out, /当前默认: v1\.5\.0，直接回车保持，输入 latest/);
      const opt1Curls = fs.readFileSync(sb.curlLog, "utf8");
      assert.match(opt1Curls, /releases\/download\/v1\.9\.0\/justforward-agent-linux-amd64/);

      // Option 2 with Enter keeps pinned v1.5.0, then with 'latest' resolves v1.9.0
      fs.rmSync(sb.curlLog, { force: true });
      const opt2Ver = sb.runMenu(
        content,
        [
          "2", "", "",        // Enter -> keep default v1.5.0
          "2", "latest", "",  // 'latest' -> resolve v1.9.0
          "0",
        ].join("\n") + "\n",
        [],
        extraEnv,
      );
      assert.equal(opt2Ver.res.status, 0, `${label} Option 2 version test failed: ${opt2Ver.res.stderr}`);
      assert.match(opt2Ver.out, /指定升级版本 \[当前默认: v1\.5\.0，直接回车保持，输入 latest/);
      const opt2Curls = fs.readFileSync(sb.curlLog, "utf8");
      assert.match(opt2Curls, /releases\/download\/v1\.5\.0\/justforward-agent-linux-amd64/);
      assert.match(opt2Curls, /releases\/download\/v1\.9\.0\/justforward-agent-linux-amd64/);
    } finally {
      sb.cleanup();
    }
  }

  // 2. do_install_tool: single named slot fallback even when generated script has an unrelated default PANEL_URL,
  //    and explicit unmatched --panel fails closed when slots exist
  const otherPanel = "https://panel-only-named.example.com";
  const otherKey = crypto.createHash("sha256").update(otherPanel).digest("hex").slice(0, 12);
  for (const [label, content] of [["repo", installSh], ["generated", generatedSh]] as const) {
    const sb = createInteractiveMenuSandbox(`jf-install-tool-slot-${label}-`);
    try {
      const named = sb.seedSlot(otherKey, otherPanel, "tok_named_only", "");
      fs.rmSync(sb.primaryRuntimeBin, { force: true });
      fs.rmSync(named.runtimeBin, { force: true });

      const onlyNamedRes = sb.runMenu(content, null, ["--install-tool", "gost"], {
        JUSTFORWARD_AGENT_RELEASE_VERSION: "1.5.0",
      });
      assert.equal(onlyNamedRes.res.status, 0, `${label} single named slot --install-tool gost failed: ${onlyNamedRes.res.stderr}`);
      assert.equal(fs.existsSync(named.runtimeBin), true, `${label}: must install runtime into the only named slot`);
      assert.equal(fs.existsSync(sb.primaryRuntimeBin), false, `${label}: must not create unused primary runtime`);

      const explicitMiss = sb.runMenu(content, null, ["--install-tool", "gost", "--panel", "https://no-match.example.com"], {
        JUSTFORWARD_AGENT_RELEASE_VERSION: "1.5.0",
      });
      assert.notEqual(explicitMiss.res.status, 0, `${label}: explicit unmatched --panel must fail closed`);
      assert.match(explicitMiss.res.stderr, /未找到面板 https:\/\/no-match\.example\.com 对应的已安装 Agent 实例/);
    } finally {
      sb.cleanup();
    }
  }

  // 3. am_release_installer_lock cleans up a lock owned by $$ even when INSTALLER_LOCK_HELD=false in parent,
  //    while never deleting a lock owned by a different PID
  for (const [label, content] of [["repo", installSh], ["generated", generatedSh]] as const) {
    const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), `jf-am-lock-${label}-`));
    try {
      const ownLock = path.join(lockDir, "own.lock");
      const otherLock = path.join(lockDir, "other.lock");
      const fnBlock = sliceBetween(content, "am_release_installer_lock() {", "am_tty_open_fds() {");
      const res = spawnSync("/bin/sh", ["-c", `
set -eu
resolve_installer_lock_dir() { printf '%s' "$LOCK_TARGET"; }
${fnBlock}
LOCK_TARGET="${ownLock.replace(/\\/g, "/")}"
INSTALLER_LOCK_DIR=""
INSTALLER_LOCK_HELD="false"
mkdir -p "$LOCK_TARGET"
printf '%s\\n' "$$" > "$LOCK_TARGET/pid"
am_release_installer_lock
[ ! -d "$LOCK_TARGET" ] || { echo "OWN_LOCK_NOT_REMOVED"; exit 1; }

LOCK_TARGET="${otherLock.replace(/\\/g, "/")}"
INSTALLER_LOCK_DIR=""
INSTALLER_LOCK_HELD="false"
mkdir -p "$LOCK_TARGET"
printf '%s\\n' "999999" > "$LOCK_TARGET/pid"
am_release_installer_lock
[ -d "$LOCK_TARGET" ] || { echo "OTHER_LOCK_WRONGFULLY_REMOVED"; exit 1; }
echo "LOCK_CLEANUP_OK"
`], { encoding: "utf8", timeout: 10_000 });
      assert.equal(res.status, 0, `${label} lock test failed: ${res.stdout} ${res.stderr}`);
      assert.match(res.stdout, /LOCK_CLEANUP_OK/);
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  }
});

test("esbuild-bundled agentInstallScripts generates valid scripts without scripts/install-agent.sh on disk", async () => {
  const { build } = await import("esbuild");
  const { pathToFileURL } = await import("node:url");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-bundle-installer-"));
  try {
    const outFile = path.join(dir, "bundle.mjs");
    const canonicalScript = fs
      .readFileSync(path.resolve("scripts/install-agent.sh"), "utf8")
      .replace(/\r\n/g, "\n");
    await build({
      entryPoints: [path.resolve("server/agentInstallScripts.ts")],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      outfile: outFile,
      define: {
        __JUSTFORWARD_APP_VERSION__: JSON.stringify("2.3.4"),
        __JUSTFORWARD_AGENT_VERSION__: JSON.stringify("2.3.4"),
        __JUSTFORWARD_INSTALL_AGENT_SH__: JSON.stringify(canonicalScript),
      },
    });
    // Execute the bundled file in a child Node process from an isolated temp directory with zero scripts/ tree present.
    assert.equal(fs.existsSync(path.join(dir, "scripts")), false);
    const outUrl = pathToFileURL(outFile).href;
    const runBundledGenerate = (extraEnv: Record<string, string>) => {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !key.startsWith("JUSTFORWARD_")) {
          env[key] = value;
        }
      }
      Object.assign(env, extraEnv);
      const res = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { generateInstallScript } from ${JSON.stringify(outUrl)};
process.stdout.write(generateInstallScript("https://bundled-panel.example.com", {
  defaultToken: "tok_bundled_1",
  githubAcceleratorEnabled: true,
  githubAcceleratorUrl: "https://mirror.example.com/",
}));`,
        ],
        { cwd: dir, env, encoding: "utf8", timeout: 15_000 },
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      return res.stdout;
    };

    const bundledScript = runBundledGenerate({});
    assert.ok(bundledScript.startsWith("#!/bin/sh\n"));
    assert.ok(bundledScript.includes("PANEL_URL_DEFAULT='https://bundled-panel.example.com'"));
    assert.ok(bundledScript.includes("TOKEN_DEFAULT='tok_bundled_1'"));
    assert.ok(bundledScript.includes('RELEASE_VERSION="${JUSTFORWARD_AGENT_RELEASE_VERSION:-2.3.4}"'));
    assert.ok(bundledScript.includes('FALLBACK_RELEASE_VERSION="${FALLBACK_RELEASE_VERSION:-2.3.3}"'));
    assert.ok(bundledScript.includes('GITHUB_ACCELERATOR_DEFAULT_ENABLED="true"'));
    assert.ok(bundledScript.includes("GITHUB_ACCELERATOR_DEFAULT_URL='https://mirror.example.com'"));
    const syntax = spawnSync("/bin/sh", ["-n"], { input: bundledScript, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, syntax.stderr);

    // Runtime overlay env vars must override build-time defaults cleanly when present.
    const overlayEnvScript = runBundledGenerate({
      JUSTFORWARD_VERSION: "0.0.3",
      JUSTFORWARD_AGENT_VERSION: "0.0.3",
    });
    assert.ok(overlayEnvScript.startsWith("#!/bin/sh\n"));
    assert.ok(overlayEnvScript.includes('RELEASE_VERSION="${JUSTFORWARD_AGENT_RELEASE_VERSION:-0.0.3}"'));
    assert.ok(overlayEnvScript.includes('FALLBACK_RELEASE_VERSION="${FALLBACK_RELEASE_VERSION:-0.0.2}"'));
    const overlaySyntax = spawnSync("/bin/sh", ["-n"], { input: overlayEnvScript, encoding: "utf8", timeout: 5000 });
    assert.equal(overlaySyntax.status, 0, overlaySyntax.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanup_previous_host_forwarding_state cleans slot-scoped JF_INPUT/jf-hostfw iptables chains and external nftables rules without cross-slot contamination", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-hostfw-cleanup-"));
  try {
    const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
    const cleanupFn = sliceBetween(installSh, "cleanup_previous_host_forwarding_state() {", "uninstall_active_slot() {");
    const slotKey = "abcdef012345";
    const key6 = "abcdef";
    const ukey6 = "ABCDEF";
    const fwLog = path.join(dir, "fw.log");
    const mockBin = path.join(dir, "bin");
    fs.mkdirSync(mockBin, { recursive: true });

    fs.writeFileSync(path.join(mockBin, "nft"), `#!/bin/sh
if [ "\${1:-}" = "-a" ] && [ "\${2:-}" = "list" ] && [ "\${3:-}" = "ruleset" ]; then
  cat <<'EOF'
table inet firewalld {
  chain filter_INPUT {
    type filter hook input priority filter + 10; policy accept;
    meta l4proto tcp tcp dport 10001 accept comment "jf-hostfw-tcp-10001" # handle 11
    meta l4proto tcp tcp dport 20001 accept comment "jf-${key6}-hostfw-tcp-20001" # handle 22
    meta l4proto tcp tcp dport 22 accept # handle 99
  }
}
EOF
  exit 0
fi
printf 'nft %s\\n' "$*" >> "${fwLog.replace(/\\/g, "/")}"
`, { mode: 0o755 });

    fs.writeFileSync(path.join(mockBin, "iptables"), `#!/bin/sh
if [ "\${3:-}" = "-S" ]; then
  if [ "\${2:-}" = "filter" ] && [ -z "\${4:-}" ]; then
    echo "-A INPUT -j JF_INPUT -m comment --comment jf-hostfw-input"
    echo "-A INPUT -j JF_${ukey6}_IN -m comment --comment jf-${key6}-hostfw-input"
  fi
  exit 0
fi
printf 'iptables %s\\n' "$*" >> "${fwLog.replace(/\\/g, "/")}"
`, { mode: 0o755 });
    fs.writeFileSync(path.join(mockBin, "ip6tables"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const runSlot = (slotId: string, activeKey: string) => {
      fs.rmSync(fwLog, { force: true });
      const res = spawnSync("/bin/sh", ["-e", "-c", `
PATH="${mockBin.replace(/\\/g, "/")}:$PATH"
ACTIVE_SLOT_ID="${slotId}"
ACTIVE_SLOT_KEY="${activeKey}"
RUNTIME_CONFIG_DIR="${path.join(dir, "rt").replace(/\\/g, "/")}"
REALM_CONFIG_DIR="${path.join(dir, "rlm").replace(/\\/g, "/")}"
STATE_DIR="${path.join(dir, "st").replace(/\\/g, "/")}"
AGENT_RUN_DIR="${path.join(dir, "run").replace(/\\/g, "/")}"
LEGACY_CONFIG_DIR="${path.join(dir, "leg").replace(/\\/g, "/")}"
CONFIG_DIR="${path.join(dir, "cfg").replace(/\\/g, "/")}"
count_other_installed_slots() { printf '1'; }
find_forwarding_pids() { :; }
terminate_pids_gracefully() { :; }
remove_service_by_name() { :; }
${cleanupFn}
cleanup_previous_host_forwarding_state
`], { encoding: "utf8", timeout: 10_000 });
      assert.equal(res.status, 0, res.stderr);
      return fs.readFileSync(fwLog, "utf8");
    };

    const primaryLog = runSlot("primary", "");
    assert.match(primaryLog, /nft delete rule inet firewalld filter_INPUT handle 11/);
    assert.doesNotMatch(primaryLog, /handle 22|handle 99/);
    assert.match(primaryLog, /iptables -w 5 -t filter -D INPUT -j JF_INPUT -m comment --comment jf-hostfw-input/);
    assert.match(primaryLog, /iptables -w 5 -t filter -F JF_INPUT/);
    assert.match(primaryLog, /iptables -w 5 -t filter -X JF_INPUT/);
    assert.doesNotMatch(primaryLog, new RegExp(`JF_${ukey6}_IN|jf-${key6}-hostfw`));

    const namedLog = runSlot(slotKey, slotKey);
    assert.match(namedLog, /nft delete rule inet firewalld filter_INPUT handle 22/);
    assert.doesNotMatch(namedLog, /handle 11|handle 99/);
    assert.match(namedLog, new RegExp(`iptables -w 5 -t filter -D INPUT -j JF_${ukey6}_IN -m comment --comment jf-${key6}-hostfw-input`));
    assert.match(namedLog, new RegExp(`iptables -w 5 -t filter -F JF_${ukey6}_IN`));
    assert.match(namedLog, new RegExp(`iptables -w 5 -t filter -X JF_${ukey6}_IN`));
    assert.doesNotMatch(namedLog, /JF_INPUT|jf-hostfw-input/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("download_release_binary and fetch_expected_sha256 fall back to direct GitHub when accelerator fails or returns tampered payload", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-accel-fallback-"));
  try {
    const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
    const helpers = [
      sliceBetween(installSh, "is_enabled_value() {", "http_get_stdout() {"),
      sliceBetween(installSh, "compute_sha256() {", "runtime_self_check() {"),
    ].join("\n");
    const validBin = path.join(dir, "valid-agent");
    fs.writeFileSync(validBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    const validSha = crypto.createHash("sha256").update(fs.readFileSync(validBin)).digest("hex");
    const tamperedBin = path.join(dir, "tampered-agent");
    fs.writeFileSync(tamperedBin, "bad-payload");
    const sumsFile = path.join(dir, "SHA256SUMS");
    fs.writeFileSync(sumsFile, `${validSha}  justforward-agent-linux-amd64\n`);
    const destBin = path.join(dir, "out", "justforward-agent");
    const urlsLog = path.join(dir, "urls.log");

    const res = spawnSync("/bin/sh", ["-e", "-c", `
GITHUB_REPO="https://github.com/crazy0x70/JustForward"
RELEASE_VERSION="1.5.0"
FALLBACK_RELEASE_VERSION=""
GITHUB_ACCELERATOR_ENABLED="true"
GITHUB_ACCELERATOR_URL="https://mirror.example.com"
SHA256_CACHE_DIR="${path.join(dir, "cache").replace(/\\/g, "/")}"
mkdir -p "$SHA256_CACHE_DIR"
${helpers}
elf_binary_healthy() { [ -s "$1" ]; }
restore_selinux_context() { :; }
http_get_stdout() { return 1; }
http_download_file() {
  printf '%s\\n' "$1" >> "${urlsLog.replace(/\\/g, "/")}"
  case "$1" in
    https://mirror.example.com/*/SHA256SUMS) return 22 ;;
    https://github.com/*/SHA256SUMS) cp "${sumsFile.replace(/\\/g, "/")}" "$2"; return 0 ;;
    https://mirror.example.com/*) cp "${tamperedBin.replace(/\\/g, "/")}" "$2"; return 0 ;;
    https://github.com/*) cp "${validBin.replace(/\\/g, "/")}" "$2"; return 0 ;;
  esac
  return 1
}
download_release_binary "justforward-agent-linux-amd64" "${destBin.replace(/\\/g, "/")}" "JustForward Agent" ""
`], { encoding: "utf8", timeout: 10_000 });

    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(fs.existsSync(destBin), true);
    const tried = fs.readFileSync(urlsLog, "utf8").trim().split("\n");
    assert.deepEqual(tried, [
      "https://mirror.example.com/https://github.com/crazy0x70/JustForward/releases/download/v1.5.0/SHA256SUMS",
      "https://github.com/crazy0x70/JustForward/releases/download/v1.5.0/SHA256SUMS",
      "https://mirror.example.com/https://github.com/crazy0x70/JustForward/releases/download/v1.5.0/justforward-agent-linux-amd64",
      "https://github.com/crazy0x70/JustForward/releases/download/v1.5.0/justforward-agent-linux-amd64",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install-agent.sh supports --cnb / CNB mirror URL translation for latest release discovery, SHA256SUMS, and binaries while keeping third-party repos direct", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-install-cnb-test-"));
  try {
    const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
    const helpers = [
      sliceBetween(installSh, "is_enabled_value() {", "read_json_string_field() {"),
      sliceBetween(installSh, "compute_sha256() {", "runtime_self_check() {"),
    ].join("\n");
    const validBin = path.join(dir, "valid-agent");
    fs.writeFileSync(validBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    const validSha = crypto.createHash("sha256").update(fs.readFileSync(validBin)).digest("hex");
    const sumsFile = path.join(dir, "SHA256SUMS");
    fs.writeFileSync(sumsFile, `${validSha}  justforward-agent-linux-amd64\n`);
    const destBin = path.join(dir, "out", "justforward-agent");
    const urlsLog = path.join(dir, "urls.log");

    const res = spawnSync("/bin/sh", ["-e", "-c", `
GITHUB_REPO="https://github.com/crazy0x70/JustForward"
RELEASE_VERSION=""
FALLBACK_RELEASE_VERSION=""
GITHUB_ACCELERATOR_ENABLED="true"
GITHUB_ACCELERATOR_URL="https://cnb.cool/crazy0x70/JustForward"
SHA256_CACHE_DIR="${path.join(dir, "cache").replace(/\\/g, "/")}"
mkdir -p "$SHA256_CACHE_DIR"
${helpers}
elf_binary_healthy() { [ -s "$1" ]; }
restore_selinux_context() { :; }
http_get_stdout() {
  printf 'GET %s ACCEPT=%s\\n' "$1" "\${2:-}" >> "${urlsLog.replace(/\\/g, "/")}"
  if [ "$1" = "https://cnb.cool/crazy0x70/JustForward/-/releases" ] && [ "\${2:-}" = "application/json" ]; then
    printf '[{"tag_name":"v0.0.7","draft":false,"prerelease":false}]'
    return 0
  fi
  return 22
}
http_get_effective_url() { return 22; }
http_download_file() {
  printf 'DL %s\\n' "$1" >> "${urlsLog.replace(/\\/g, "/")}"
  case "$1" in
    https://cnb.cool/crazy0x70/JustForward/-/releases/download/v0.0.7/SHA256SUMS)
      cp "${sumsFile.replace(/\\/g, "/")}" "$2"; return 0 ;;
    https://cnb.cool/crazy0x70/JustForward/-/releases/download/v0.0.7/justforward-agent-linux-amd64)
      cp "${validBin.replace(/\\/g, "/")}" "$2"; return 0 ;;
  esac
  return 22
}
ensure_release_version
printf 'VER=%s\\n' "$RELEASE_VERSION"
printf 'REALM=%s\\n' "$(github_url "https://github.com/zhboner/realm/releases/download/v2.9.6/realm.tar.gz")"
download_release_binary "justforward-agent-linux-amd64" "${destBin.replace(/\\/g, "/")}" "JustForward Agent" ""
`], { encoding: "utf8", timeout: 10_000 });

    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /^VER=0\.0\.7$/m);
    assert.match(res.stdout, /^REALM=https:\/\/github\.com\/zhboner\/realm\/releases\/download\/v2\.9\.6\/realm\.tar\.gz$/m);
    assert.equal(fs.existsSync(destBin), true);
    const logLines = fs.readFileSync(urlsLog, "utf8").trim().split("\n");
    assert.deepEqual(logLines, [
      "GET https://cnb.cool/crazy0x70/JustForward/-/releases ACCEPT=application/json",
      "DL https://cnb.cool/crazy0x70/JustForward/-/releases/download/v0.0.7/SHA256SUMS",
      "DL https://cnb.cool/crazy0x70/JustForward/-/releases/download/v0.0.7/justforward-agent-linux-amd64",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});



