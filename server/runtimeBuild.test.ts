import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import test from "node:test";
import { generateInstallScript } from "./agentInstallScripts";
import {
  JUSTFORWARD_REALM_KAMINARI_SHA256,
  JUSTFORWARD_REALM_LIGHTWS_SHA256,
  JUSTFORWARD_REALM_SOURCE_COMMIT,
  JUSTFORWARD_REALM_SOURCE_SHA256,
  JUSTFORWARD_REALM_VERSION,
  JUSTFORWARD_RUNTIME_SOURCE_COMMIT,
  JUSTFORWARD_RUNTIME_SOURCE_SHA256,
  JUSTFORWARD_RUNTIME_VERSION,
} from "../shared/runtimeBuild";

const script = generateInstallScript("https://panel.example.com");
function section(start: string, end: string) {
  const first = script.indexOf(start), last = script.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first);
  return script.slice(first, last);
}
const bash = ["bash", "C:/Program Files/Git/bin/bash.exe"].find(binary =>
  spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0);

test("runtime builds use pinned source, checksums and transparent identity", () => {
  assert.match(JUSTFORWARD_RUNTIME_SOURCE_COMMIT, /^[a-f0-9]{40}$/);
  assert.match(JUSTFORWARD_RUNTIME_SOURCE_SHA256, /^[a-f0-9]{64}$/);
  const build = fs.readFileSync("scripts/build-runtime.sh", "utf8");
  const bundle = fs.readFileSync("scripts/build-agent-release.sh", "utf8");
  assert.ok(build.indexOf("sha256sum -c -") < build.indexOf("tar -xzf"));
  assert.match(build, /codeload\.github\.com\/go-gost\/gost\/tar\.gz\/\$SOURCE_COMMIT/);
  assert.match(build, /GOOS=linux/);
  assert.match(build, /\$OUT_DIR\/gost-\$arch/);
  assert.match(build, /go build -mod=readonly -trimpath -buildvcs=false/);
  assert.match(build, /-tags nomsgpack/);
  assert.match(build, /scripts\/runtime-patches\/cmd\/register\.go/);
  assert.match(build, /-X main\.version=\$RUNTIME_VERSION/);
  assert.match(build, /justforward-runtime %s/);
  assert.match(build, /648f19f1688c7cd851593d7f9ed6110a/);
  assert.match(build, /72b04e24f8133035d10b651664a055df/);
  assert.match(build, /bash "\$ROOT_DIR\/scripts\/patch-runtime\.sh" "\$SOURCE_DIR"/);
  assert.doesNotMatch(build, /justforward-runtime-|darwin|windows|RUNTIME_LICENSE\.txt|RUNTIME_BUILD\.txt/i);
  const registerGo = fs.readFileSync("scripts/runtime-patches/cmd/register.go", "utf8");
  for (const required of [
    "connector/direct", "connector/forward", "connector/http", "connector/relay", "connector/tcp", "connector/tunnel",
    "dialer/direct", "dialer/mtcp", "dialer/mtls", "dialer/mws", "dialer/tcp", "dialer/tls", "dialer/udp", "dialer/ws",
    "handler/api", "handler/auto", "handler/forward/local", "handler/forward/remote", "handler/http", "handler/relay", "handler/tunnel",
    "listener/mtcp", "listener/mtls", "listener/mws", "listener/rtcp", "listener/rudp", "listener/tcp", "listener/tls", "listener/udp", "listener/ws",
  ]) {
    assert.ok(registerGo.includes(`"github.com/go-gost/x/${required}"`), `register.go must keep ${required}`);
  }
  for (const trimmed of [
    "handler/tun", "handler/tap", "handler/tungo", "listener/tun", "listener/tap", "listener/tungo",
    "dialer/utls", "dialer/dtls", "dialer/kcp", "dialer/quic", "dialer/grpc", "dialer/ssh", "dialer/sshd",
    "listener/dtls", "listener/kcp", "listener/quic", "listener/grpc", "listener/ssh", "listener/sshd",
  ]) {
    assert.equal(registerGo.includes(`"github.com/go-gost/x/${trimmed}"`), false, `register.go must trim ${trimmed}`);
  }
  const patch = fs.readFileSync("scripts/patch-runtime.sh", "utf8");
  assert.match(patch, /VERSION" = v0\.28\.1/);
  assert.match(patch, /JustForwardFailoverNodeSelector\(cfg\.MaxFails, cfg\.FailTimeout\)/);
  assert.match(patch, /go mod edit -replace=github\.com\/go-gost\/x=\.\/\.justforward-gost-x/);
  assert.match(patch, /CGO_ENABLED=0 go test/);
  assert.match(patch, /-skip '\^\(TestNodeProbe\|TestHopFailoverWithProbe\)'/);
  assert.doesNotMatch(build + bundle, /gost_\$\{GOST_VERSION\}_linux_|download_gost_runtime|upx -|openssl rand|install-panel-local\.sh/);
  assert.match(bundle, /bash "\$ROOT_DIR\/scripts\/build-runtime\.sh"/);
  assert.match(bundle, /bash "\$ROOT_DIR\/scripts\/build-realm\.sh"/);
  assert.match(bundle, /sha256sum justforward-agent-linux-\* gost-amd64 gost-arm64 realm-amd64 realm-arm64/);
  assert.doesNotMatch(bundle, /justforward-runtime-|RUNTIME_LICENSE\.txt|RUNTIME_BUILD\.txt/);
  assert.equal(fs.existsSync("scripts/fetch-runtime.sh"), false);
  const release = fs.readFileSync(".github/workflows/build-release.yml", "utf8");
  assert.match(release, /dist\/agent\/gost-amd64/);
  assert.match(release, /dist\/agent\/gost-arm64/);
  assert.match(release, /dist\/agent\/realm-amd64/);
  assert.match(release, /dist\/agent\/realm-arm64/);
  assert.doesNotMatch(release, /justforward-runtime-|darwin|windows|RUNTIME_LICENSE\.txt|RUNTIME_BUILD\.txt/i);
  const installSh = fs.readFileSync("scripts/install-agent.sh", "utf8");
  const escapedRuntimeVersion = JUSTFORWARD_RUNTIME_VERSION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(
    installSh,
    new RegExp(`RUNTIME_VERSION="(?:\\$\\{JUSTFORWARD_RUNTIME_VERSION:-)?${escapedRuntimeVersion}(?:\\})?"`),
    "scripts/install-agent.sh must pin the same runtime version as shared/runtimeBuild.ts",
  );
  const escapedRealmVersion = JUSTFORWARD_REALM_VERSION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(
    installSh,
    new RegExp(`REALM_VERSION="(?:\\$\\{JUSTFORWARD_REALM_VERSION:-)?${escapedRealmVersion}(?:\\})?"`),
    "scripts/install-agent.sh must pin the same realm version as shared/runtimeBuild.ts",
  );
  assert.doesNotMatch(installSh, /github\.com\/zhboner\/realm\/releases\/download/);
});

test("realm builds use pinned source, checksums, stable-Rust patches and transparent identity", () => {
  assert.match(JUSTFORWARD_REALM_SOURCE_COMMIT, /^[a-f0-9]{40}$/);
  assert.match(JUSTFORWARD_REALM_SOURCE_SHA256, /^[a-f0-9]{64}$/);
  assert.match(JUSTFORWARD_REALM_KAMINARI_SHA256, /^[a-f0-9]{64}$/);
  assert.match(JUSTFORWARD_REALM_LIGHTWS_SHA256, /^[a-f0-9]{64}$/);
  const build = fs.readFileSync("scripts/build-realm.sh", "utf8");
  const patch = fs.readFileSync("scripts/patch-realm.sh", "utf8");
  assert.ok(build.indexOf("verify_sha256") < build.indexOf("tar -xzf"));
  assert.match(build, /codeload\.github\.com\/zhboner\/realm\/tar\.gz\/\$SOURCE_COMMIT/);
  assert.match(build, /static\.crates\.io\/crates\/kaminari\/kaminari-\$KAMINARI_VERSION\.crate/);
  assert.match(build, /static\.crates\.io\/crates\/lightws\/lightws-\$LIGHTWS_VERSION\.crate/);
  assert.match(build, /\$OUT_DIR\/realm-\$arch/);
  assert.match(build, /--no-default-features --features default-ring --bin realm/);
  assert.match(build, /b1cc335547bea8bb2a88178bef12ec7f2363e36200e7ea1d4e1e67627929bf65/);
  assert.match(build, /f4c0318dd86854da483dcb7645b4f39cae2cc3f91c688fef969d53220b949488/);
  assert.match(patch, /rm -f "\$SOURCE_DIR\/rust-toolchain\.toml"/);
  assert.match(patch, /\[patch\.crates-io\]/);
  assert.match(patch, /kaminari = \{ path = "vendor\/kaminari" \}/);
  assert.match(patch, /lightws = \{ path = "vendor\/lightws" \}/);
  assert.match(patch, /cargo test -p realm_core/);
});

test("realm installer rejects upstream and stale builds, atomically installs branded builds and preserves files on failure", t => {
  if (!bash) { t.skip("Bash unavailable"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-realm-install-"));
  const shellDir = directory.replace(/\\/g, "/");
  const helpers = section("realm_self_check() {", "install_go_agent() {")
    + section("install_realm() {", "is_alpine_host() {");
  const original = '#!/bin/sh\ncase "$1" in -v|--version) echo "realm 2.9.6";; -h) echo "-c <config>";; esac\n';
  const branded = `#!/bin/sh\ncase "$1" in -v|--version) echo "justforward-realm ${JUSTFORWARD_REALM_VERSION} [brutal][proxy][balance][transport]";; -h) echo "-c <config> --api-unix <path>";; esac\n`;
  const existing = path.join(directory, "realm"), fixture = path.join(directory, "fixture");
  const harness = `
    set -e
    ${helpers}
    ensure_release_version() { :; }
    detect_arch() { echo amd64; }
    download_release_binary() { printf '%s\\n' "$1" >> "$TEST_DIR/downloads"; cp "$TEST_DIR/fixture" "$2"; chmod +x "$2"; }
    REALM_BIN="$TEST_DIR/realm"
    REALM_VERSION="${JUSTFORWARD_REALM_VERSION}"
    RELEASE_VERSION=1.0.0
    if install_realm; then echo INSTALLED; else echo PRESERVED; fi
  `;
  try {
    for (const [name, source, expected] of [
      ["branded source build", branded, "INSTALLED"],
      ["upstream fallback", original, "PRESERVED"],
      ["stale branded fallback", branded.replace(JUSTFORWARD_REALM_VERSION, "2.9.6-justforward.0"), "PRESERVED"],
      ["invalid payload", "not executable content", "PRESERVED"],
    ]) {
      fs.writeFileSync(existing, original, { mode: 0o755 });
      fs.writeFileSync(fixture, source, { mode: 0o755 });
      fs.writeFileSync(path.join(directory, "downloads"), "");
      const result: SpawnSyncReturns<string> = spawnSync(bash, ["-s"], { input: harness, encoding: "utf8", timeout: 10000,
        env: { ...process.env, TEST_DIR: shellDir } });
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      assert.match(result.stdout, new RegExp(expected), name);
      assert.equal(fs.readFileSync(existing, "utf8"), expected === "INSTALLED" ? branded : original, name);
      const downloads = fs.readFileSync(path.join(directory, "downloads"), "utf8");
      assert.match(downloads, /^realm-amd64$/m);
      assert.doesNotMatch(downloads, /zhboner\/realm/);
      assert.equal(fs.readdirSync(directory).filter(name => name.includes("candidate.")).length, 0);
    }
    fs.writeFileSync(existing, branded, { mode: 0o755 });
    fs.writeFileSync(path.join(directory, "downloads"), "");
    const already = spawnSync(bash, ["-s"], { input: harness, encoding: "utf8", timeout: 10000,
      env: { ...process.env, TEST_DIR: shellDir } });
    assert.equal(already.status, 0, already.stderr);
    assert.match(already.stdout, /INSTALLED/);
    assert.equal(fs.readFileSync(path.join(directory, "downloads"), "utf8"), "");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("runtime installer rejects upstream and stale builds, atomically installs branded builds and preserves files on failure", t => {
  if (!bash) { t.skip("Bash unavailable"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-runtime-install-"));
  const shellDir = directory.replace(/\\/g, "/");
  const helpers = section("runtime_self_check() {", "install_go_agent() {")
    + section("install_runtime() {", "install_realm() {");
  const original = '#!/bin/sh\ncase "$1" in -V) echo "gost 3.3.3 (upstream)";; -h) echo "-L service -F chain";; esac\n';
  const branded = original.replace("gost 3.3.3", `justforward-runtime ${JUSTFORWARD_RUNTIME_VERSION}`);
  const existing = path.join(directory, "runtime"), fixture = path.join(directory, "fixture");
  const harness = `
    set -e
    ${helpers}
    ensure_release_version() { :; }
    detect_arch() { echo amd64; }
    download_release_binary() { printf '%s\\n' "$1" >> "$TEST_DIR/downloads"; cp "$TEST_DIR/fixture" "$2"; chmod +x "$2"; }
    RUNTIME_BIN="$TEST_DIR/runtime"
    RELEASE_VERSION=1.0.0
    if install_runtime; then echo INSTALLED; else echo PRESERVED; fi
  `;
  try {
    for (const [name, source, expected] of [
      ["source build", branded, "INSTALLED"],
      ["upstream fallback", original, "PRESERVED"],
      ["stale branded fallback", branded.replace(JUSTFORWARD_RUNTIME_VERSION, "3.3.3-justforward.0"), "PRESERVED"],
      ["invalid payload", "not executable content", "PRESERVED"],
    ]) {
      fs.writeFileSync(existing, original, { mode: 0o755 });
      fs.writeFileSync(fixture, source, { mode: 0o755 });
      fs.writeFileSync(path.join(directory, "downloads"), "");
      const result: SpawnSyncReturns<string> = spawnSync(bash, ["-s"], { input: harness, encoding: "utf8", timeout: 10000,
        env: { ...process.env, TEST_DIR: shellDir } });
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      assert.match(result.stdout, new RegExp(expected), name);
      assert.equal(fs.readFileSync(existing, "utf8"), expected === "INSTALLED" ? branded : original, name);
      const downloads = fs.readFileSync(path.join(directory, "downloads"), "utf8");
      assert.match(downloads, /^gost-amd64$/m);
      assert.doesNotMatch(downloads, /justforward-runtime-|go-gost\/gost/);
      assert.equal(fs.readdirSync(directory).filter(name => name.includes("candidate.")).length, 0);
    }
    fs.writeFileSync(existing, branded, { mode: 0o755 });
    fs.writeFileSync(path.join(directory, "downloads"), "");
    const already = spawnSync(bash, ["-s"], { input: harness, encoding: "utf8", timeout: 10000,
      env: { ...process.env, TEST_DIR: shellDir } });
    assert.equal(already.status, 0, already.stderr);
    assert.match(already.stdout, /INSTALLED/);
    assert.equal(fs.readFileSync(path.join(directory, "downloads"), "utf8"), "");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
