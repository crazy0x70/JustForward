#!/bin/sh
set -eu

APP_USER="${JUSTFORWARD_RUN_USER:-justforward}"
APP_GROUP="${JUSTFORWARD_RUN_GROUP:-justforward}"

ensure_writable_dir() {
  _ewd_dir="$1"
  [ -n "$_ewd_dir" ] || return 0
  case "$_ewd_dir" in
    .|/|/app|/bin|/boot|/dev|/etc|/home|/lib|/lib64|/media|/mnt|/opt|/proc|/root|/run|/sbin|/srv|/sys|/tmp|/usr|/usr/*|/var)
      return 0
      ;;
  esac
  mkdir -p "$_ewd_dir" 2>/dev/null || true
  if [ "$(id -u)" = "0" ] && [ -d "$_ewd_dir" ]; then
    chown -R "${APP_USER}:${APP_GROUP}" "$_ewd_dir"
  fi
}

if [ "$#" -eq 0 ]; then
  set -- node dist/index.js
fi

ensure_writable_dir "/data"
if [ -d "/app/data" ] && [ "${SQLITE_PATH:-/data/justforward.db}" = "/data/justforward.db" ]; then
  echo "[JustForward] Warning: /app/data detected inside container, but persistent volume is /data. Ensure docker-compose.yml mounts ./data:/data." >&2
fi
for _ewd_file in \
  "${DATABASE_CONFIG_PATH:-}" "${DB_CONFIG_PATH:-}" "${MYSQL_CONFIG_PATH:-}" \
  "${JUSTFORWARD_JWT_SECRET_PATH:-}" "${JUSTFORWARD_PORT_CONFIG_PATH:-}" "${JUSTFORWARD_SETUP_COMPLETE_MARKER:-}"; do
  if [ -n "$_ewd_file" ]; then ensure_writable_dir "$(dirname "$_ewd_file")"; fi
done
if [ -n "${SQLITE_PATH:-}" ] && [ "${SQLITE_PATH}" != ":memory:" ]; then ensure_writable_dir "$(dirname "$SQLITE_PATH")"; fi
if [ -n "${JUSTFORWARD_LOG_DIR:-}" ]; then ensure_writable_dir "$JUSTFORWARD_LOG_DIR"; fi

PANEL_RUNTIME_DIR="${JUSTFORWARD_PANEL_RUNTIME_DIR:-/data/.panel-runtime}"
if [ -d "$PANEL_RUNTIME_DIR" ]; then ensure_writable_dir "$PANEL_RUNTIME_DIR"; fi

if [ "$#" -eq 2 ] && [ "$1" = "node" ] && [ "$2" = "dist/index.js" ] && [ -f "$PANEL_RUNTIME_DIR/current.json" ]; then
  OVERLAY_RESOLUTION="$(
    PANEL_RUNTIME_DIR="$PANEL_RUNTIME_DIR" \
    JUSTFORWARD_IMAGE_VERSION="${JUSTFORWARD_IMAGE_VERSION:-}" \
    node -e '
      const fs = require("node:fs"), path = require("node:path");
      const runtimeDir = process.env.PANEL_RUNTIME_DIR, pointerPath = path.join(runtimeDir, "current.json");
      const norm = (v) => String(v || "").trim().replace(/^v/i, "");
      const isSemver = (v) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v) && !v.includes("..") && v !== "0.0.0-dev";
      const splitVer = (raw) => { const n = norm(raw), i = n.indexOf("-"); return { core: (i >= 0 ? n.slice(0, i) : n).split(".").map((x) => Number.parseInt(x, 10) || 0), pre: i >= 0 ? n.slice(i + 1) : "" }; };
      const cmp = (a, b) => {
        const va = splitVer(a), vb = splitVer(b);
        for (let i = 0; i < Math.max(va.core.length, vb.core.length); i++) { const d = (va.core[i] || 0) - (vb.core[i] || 0); if (d) return d > 0 ? 1 : -1; }
        return !va.pre && !vb.pre ? 0 : !va.pre ? 1 : !vb.pre ? -1 : va.pre.localeCompare(vb.pre, undefined, { numeric: true });
      };
      try {
        const state = JSON.parse(fs.readFileSync(pointerPath, "utf8"));
        const overlayVersion = norm(state.version), rawAgent = norm(state.agentVersion);
        const overlayAgentVersion = isSemver(rawAgent) ? rawAgent : overlayVersion;
        const releaseDir = path.resolve(String(state.releaseDir || "")), resolvedRuntime = path.resolve(runtimeDir);
        const imageVersion = norm(process.env.JUSTFORWARD_IMAGE_VERSION);
        if (!isSemver(overlayVersion)) process.exit(0);
        if (isSemver(imageVersion) && cmp(imageVersion, overlayVersion) >= 0) { fs.rmSync(resolvedRuntime, { recursive: true, force: true }); process.exit(0); }
        if (!releaseDir.startsWith(resolvedRuntime + path.sep)) process.exit(0);
        const entryFile = path.join(releaseDir, "dist", "index.js"), clientIndex = path.join(releaseDir, "client", "dist", "index.html");
        if (!fs.existsSync(entryFile) || !fs.existsSync(clientIndex)) process.exit(0);
        const realRuntime = fs.realpathSync(resolvedRuntime), realRelease = fs.realpathSync(releaseDir);
        if (!realRelease.startsWith(realRuntime + path.sep)) process.exit(0);
        const realEntry = fs.realpathSync(entryFile), realClient = fs.realpathSync(clientIndex);
        if (!realEntry.startsWith(realRelease + path.sep) || !realClient.startsWith(realRelease + path.sep) || /[\t\r\n]/.test(realEntry)) process.exit(0);
        process.stdout.write(`ACTIVATE\t${overlayVersion}\t${overlayAgentVersion}\t${realEntry}`);
      } catch {}
    ' 2>/dev/null || true
  )"
  case "$OVERLAY_RESOLUTION" in
    ACTIVATE*)
      IFS="$(printf '\t')" read -r _ov_action _ov_ver _ov_agent _ov_entry _ov_extra <<EOF
$OVERLAY_RESOLUTION
EOF
      if [ "${_ov_action:-}" = "ACTIVATE" ] && [ -z "${_ov_extra:-}" ] && [ -n "${_ov_ver:-}" ] && [ -n "${_ov_entry:-}" ] && [ -f "$_ov_entry" ]; then
        export JUSTFORWARD_VERSION="$_ov_ver" JUSTFORWARD_IMAGE_VERSION="$_ov_ver" JUSTFORWARD_AGENT_VERSION="${_ov_agent:-$_ov_ver}"
        set -- node "$_ov_entry"
      fi ;;
  esac
fi

if [ "$(id -u)" = "0" ]; then
  if [ -z "${HOME:-}" ] || [ "${HOME}" = "/root" ] || [ "${HOME}" = "/" ]; then export HOME="/app"; fi
  exec setpriv --reuid="$APP_USER" --regid="$APP_GROUP" --init-groups -- "$@"
fi
if [ -z "${HOME:-}" ] || [ "${HOME}" = "/" ]; then export HOME="/tmp"; fi
exec "$@"
