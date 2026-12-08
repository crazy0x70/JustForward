import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  extractOciAppLayerTarGz,
  installDockerPanelOverlayFromRegistry,
  selectOciAppLayers,
} from "./dockerSelfUpgrade";

function buildTarGz(entries: Array<{ name: string; content?: string | Buffer; typeFlag?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const data = entry.content === undefined
      ? Buffer.alloc(0)
      : (Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8"));
    const typeFlag = entry.typeFlag ?? "0";

    Buffer.from(entry.name, "utf8").copy(header, 0, 0, 100);
    Buffer.from("0000755\0", "ascii").copy(header, 100);
    Buffer.from("0000000\0", "ascii").copy(header, 108);
    Buffer.from("0000000\0", "ascii").copy(header, 116);
    Buffer.from(`${data.length.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
    Buffer.from("00000000000\0", "ascii").copy(header, 136);
    header.fill(0x20, 148, 156);
    header[156] = typeFlag.charCodeAt(0);
    Buffer.from("ustar\0", "ascii").copy(header, 257);
    Buffer.from("00", "ascii").copy(header, 263);

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i];
    Buffer.from(`${checksum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function sha256Digest(buf: Buffer) {
  return `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
}

test("selectOciAppLayers selects only /app application copy layers from OCI history", () => {
  const layers = [
    { size: 29_000_000, digest: "sha256:base" },
    { size: 51_000_000, digest: "sha256:node" },
    { size: 800, digest: "sha256:entrypoint" },
    { size: 1_200_000, digest: "sha256:dist" },
    { size: 2_400_000, digest: "sha256:client" },
    { size: 4_000, digest: "sha256:pkg" },
  ];
  const config = {
    history: [
      { created_by: "# debian.sh" },
      { created_by: "ENV NODE_ENV=production", empty_layer: true },
      { created_by: "COPY /usr/local/bin/node /usr/local/bin/node # buildkit" },
      { created_by: "COPY /app/scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh # buildkit" },
      { created_by: "COPY /app/dist ./dist # buildkit" },
      { created_by: "COPY /app/client/dist ./client/dist # buildkit" },
      { created_by: "COPY /app/package.json ./ # buildkit" },
    ],
  };

  const selected = selectOciAppLayers(layers, config);
  assert.deepEqual(selected.map((l) => l.digest), ["sha256:dist", "sha256:client", "sha256:pkg"]);
});

test("extractOciAppLayerTarGz extracts app/ files safely and rejects path traversal or symlinks", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-tar-test-"));
  try {
    const valid = buildTarGz([
      { name: "app/", typeFlag: "5" },
      { name: "app/dist/index.js", content: "console.log('v2');" },
      { name: "etc/ignored.txt", content: "ignored" },
    ]);
    const count = extractOciAppLayerTarGz(valid, tmpDir);
    assert.equal(count, 1);
    assert.equal(fs.readFileSync(path.join(tmpDir, "dist/index.js"), "utf8"), "console.log('v2');");
    assert.equal(fs.existsSync(path.join(tmpDir, "etc/ignored.txt")), false);

    const traversal = buildTarGz([{ name: "app/../escape.txt", content: "bad" }]);
    assert.throws(() => extractOciAppLayerTarGz(traversal, tmpDir), /Unsafe tar entry path/);

    const symlink = buildTarGz([{ name: "app/dist/link", typeFlag: "2" }]);
    assert.throws(() => extractOciAppLayerTarGz(symlink, tmpDir), /Unsupported tar entry type/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installDockerPanelOverlayFromRegistry verifies digests, installs overlay atomically, and docker-entrypoint.sh activates or prunes it", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jf-self-upgrade-"));
  const runtimeRoot = path.join(tmpDir, ".panel-runtime");

  const distLayer = buildTarGz([
    { name: "app/dist/index.js", content: "process.stdout.write(JSON.stringify({ activated: true, version: process.env.JUSTFORWARD_VERSION, agentVersion: process.env.JUSTFORWARD_AGENT_VERSION }));\n" },
    { name: "app/dist/reset-admin-password.js", content: "// reset\n" },
    { name: "app/dist/migrate-legacy.js", content: "// migrate\n" },
  ]);
  const clientLayer = buildTarGz([
    { name: "app/client/dist/index.html", content: "<!doctype html><html><body>v0.0.2</body></html>" },
    { name: "app/package.json", content: JSON.stringify({ name: "justforward", version: "0.0.0-dev" }) },
  ]);
  const distDigest = sha256Digest(distLayer);
  const clientDigest = sha256Digest(clientLayer);

  const configObj = {
    config: {
      Labels: { "org.opencontainers.image.version": "0.0.2" },
      Env: ["JUSTFORWARD_IMAGE_VERSION=0.0.2", "JUSTFORWARD_AGENT_VERSION=0.0.2"],
    },
    history: [
      { created_by: "COPY /app/dist ./dist # buildkit" },
      { created_by: "COPY /app/client/dist ./client/dist # buildkit" },
    ],
  };
  const configBuf = Buffer.from(JSON.stringify(configObj), "utf8");
  const configDigest = sha256Digest(configBuf);

  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const platManifestObj = {
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { digest: configDigest, size: configBuf.length },
    layers: [
      { digest: distDigest, size: distLayer.length },
      { digest: clientDigest, size: clientLayer.length },
    ],
  };
  const platManifestBuf = Buffer.from(JSON.stringify(platManifestObj), "utf8");
  const platManifestDigest = sha256Digest(platManifestBuf);

  const indexBuf = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [
      { digest: platManifestDigest, platform: { os: "linux", architecture: arch } },
    ],
  }), "utf8");

  let corruptDist = false;
  const server = http.createServer((req, res) => {
    const url = req.url || "";
    if (url.startsWith("/token")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "test-token" }));
      return;
    }
    if (req.headers.authorization !== "Bearer test-token") {
      const host = req.headers.host || "127.0.0.1";
      res.writeHead(401, {
        "WWW-Authenticate": `Bearer realm="http://${host}/token",service="mock-ghcr",scope="repository:crazy0x70/justforward:pull"`,
      });
      res.end();
      return;
    }
    if (url === "/v2/crazy0x70/justforward/manifests/v0.0.2") {
      res.writeHead(200, { "Content-Type": "application/vnd.oci.image.index.v1+json" });
      res.end(indexBuf);
      return;
    }
    if (url === `/v2/crazy0x70/justforward/manifests/${encodeURIComponent(platManifestDigest)}` || url === `/v2/crazy0x70/justforward/manifests/${platManifestDigest}`) {
      res.writeHead(200, { "Content-Type": "application/vnd.oci.image.manifest.v1+json" });
      res.end(platManifestBuf);
      return;
    }
    if (url === `/v2/crazy0x70/justforward/blobs/${encodeURIComponent(configDigest)}` || url === `/v2/crazy0x70/justforward/blobs/${configDigest}`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(configBuf);
      return;
    }
    if (url === `/v2/crazy0x70/justforward/blobs/${encodeURIComponent(distDigest)}` || url === `/v2/crazy0x70/justforward/blobs/${distDigest}`) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(corruptDist ? Buffer.from("corrupted") : distLayer);
      return;
    }
    if (url === `/v2/crazy0x70/justforward/blobs/${encodeURIComponent(clientDigest)}` || url === `/v2/crazy0x70/justforward/blobs/${clientDigest}`) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(clientLayer);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const imageRef = `http://127.0.0.1:${address.port}/crazy0x70/justforward:v0.0.2`;

  try {
    // 1. Tampered blob must fail SHA-256 verification and leave no current.json
    corruptDist = true;
    await assert.rejects(
      installDockerPanelOverlayFromRegistry({ targetVersion: "0.0.2", imageRef, runtimeRoot }),
      /SHA-256 校验失败/,
    );
    assert.equal(fs.existsSync(path.join(runtimeRoot, "current.json")), false);

    // 2. Valid OCI layers install atomically and prune old releases
    corruptDist = false;
    fs.mkdirSync(path.join(runtimeRoot, "releases", "v0.0.1"), { recursive: true });
    const logs: string[] = [];
    const installed = await installDockerPanelOverlayFromRegistry({
      targetVersion: "0.0.2",
      imageRef,
      runtimeRoot,
      onLog: (line) => logs.push(line),
    });
    assert.equal(installed.version, "0.0.2");
    assert.equal(installed.agentVersion, "0.0.2");
    assert.equal(fs.existsSync(path.join(runtimeRoot, "releases", "v0.0.1")), false, "old overlay release must be pruned");
    assert.equal(fs.existsSync(path.join(runtimeRoot, "releases", "v0.0.2", "dist", "index.js")), true);
    assert.ok(logs.some((line) => /Pulling image/i.test(line)));
    assert.ok(logs.some((line) => /Container restarting/i.test(line)));

    // 3. docker-entrypoint.sh activates v0.0.2 overlay when baked image is older (0.0.1)
    const mockBinDir = path.join(tmpDir, "mock-bin");
    fs.mkdirSync(mockBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(mockBinDir, "id"),
      "#!/bin/sh\nif [ \"$1\" = \"-u\" ]; then echo 10001; else /usr/bin/id \"$@\"; fi\n",
      { mode: 0o755 },
    );
    const entrypointPath = `${mockBinDir}:${process.env.PATH || "/usr/bin:/bin"}`;
    const entrypoint = path.join(process.cwd(), "scripts/docker-entrypoint.sh");
    const activatedRes = spawnSync("/bin/sh", [entrypoint, "node", "dist/index.js"], {
      cwd: tmpDir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: entrypointPath,
        JUSTFORWARD_IMAGE_VERSION: "0.0.1",
        JUSTFORWARD_PANEL_RUNTIME_DIR: runtimeRoot,
        DATABASE_CONFIG_PATH: path.join(tmpDir, "data", "database.json"),
        SQLITE_PATH: path.join(tmpDir, "data", "justforward.db"),
      },
    });
    assert.equal(activatedRes.status, 0, activatedRes.stderr);
    assert.deepEqual(JSON.parse(activatedRes.stdout), {
      activated: true,
      version: "0.0.2",
      agentVersion: "0.0.2",
    });

    // 4. docker-entrypoint.sh prunes overlay and boots baked image when image version >= overlay (0.0.3 >= 0.0.2)
    fs.mkdirSync(path.join(tmpDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "dist", "index.js"),
      "process.stdout.write(JSON.stringify({ baked: true, version: process.env.JUSTFORWARD_IMAGE_VERSION }));\n",
    );
    const bakedRes = spawnSync("/bin/sh", [entrypoint, "node", "dist/index.js"], {
      cwd: tmpDir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: entrypointPath,
        JUSTFORWARD_IMAGE_VERSION: "0.0.3",
        JUSTFORWARD_PANEL_RUNTIME_DIR: runtimeRoot,
        DATABASE_CONFIG_PATH: path.join(tmpDir, "data", "database.json"),
        SQLITE_PATH: path.join(tmpDir, "data", "justforward.db"),
      },
    });
    assert.equal(bakedRes.status, 0, bakedRes.stderr);
    assert.deepEqual(JSON.parse(bakedRes.stdout), { baked: true, version: "0.0.3" });
    assert.equal(fs.existsSync(runtimeRoot), false, "superseded overlay must be removed when container image is newer");

    // 5. docker-entrypoint.sh refuses to activate an overlay whose releaseDir symlinks outside runtimeRoot
    const escapedTarget = path.join(tmpDir, "outside-overlay");
    fs.mkdirSync(path.join(escapedTarget, "dist"), { recursive: true });
    fs.mkdirSync(path.join(escapedTarget, "client", "dist"), { recursive: true });
    fs.writeFileSync(path.join(escapedTarget, "dist", "index.js"), "process.stdout.write('ESCAPED');\n");
    fs.writeFileSync(path.join(escapedTarget, "client", "dist", "index.html"), "<html>escaped</html>");
    fs.mkdirSync(path.join(runtimeRoot, "releases"), { recursive: true });
    const symlinkRelease = path.join(runtimeRoot, "releases", "v0.0.9");
    fs.symlinkSync(escapedTarget, symlinkRelease);
    fs.writeFileSync(path.join(runtimeRoot, "current.json"), JSON.stringify({
      version: "0.0.9",
      agentVersion: "0.0.9",
      releaseDir: symlinkRelease,
    }));
    const escapedRes = spawnSync("/bin/sh", [entrypoint, "node", "dist/index.js"], {
      cwd: tmpDir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: entrypointPath,
        JUSTFORWARD_IMAGE_VERSION: "0.0.1",
        JUSTFORWARD_PANEL_RUNTIME_DIR: runtimeRoot,
        DATABASE_CONFIG_PATH: path.join(tmpDir, "data", "database.json"),
        SQLITE_PATH: path.join(tmpDir, "data", "justforward.db"),
      },
    });
    assert.equal(escapedRes.status, 0, escapedRes.stderr);
    assert.deepEqual(JSON.parse(escapedRes.stdout), { baked: true, version: "0.0.1" });
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
