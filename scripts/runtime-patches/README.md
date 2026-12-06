# JustForward GOST Runtime Patches

Applied by `scripts/build-runtime.sh` and `scripts/patch-runtime.sh` to a
**private build copy** of the pinned `go-gost/gost` `v3.3.3` entrypoint and
`github.com/go-gost/x v0.28.1` dependency. No module-cache files are changed.
`scripts/patch-runtime.sh` and `scripts/build-runtime.sh` run `go test` on every
patched package and `cmd/gost` (plus a `GOOS=linux` compile check for Linux
socket-control code) before building Linux `gost-amd64` and `gost-arm64`
binaries. Keep the original MIT license.

## Patch Set

### 1. Failover Node Selector (`selector/justforward_failover*.go`)

- Node selectors `fifo` / `ha` retain configured ordering among unfailed nodes.
- A failed node's exclusion timer expiring is **not recovery evidence**. Prefer
  unfailed alternatives, including a healthy backup, regardless of that timer.
- Recovery is passive, not a new background probe service. A working fallback is
  not preempted by an unverified former primary. If every node has failed, rotate
  attempts among expired candidates (or all nodes when none has expired).
- Always return a real node when all candidates have failed so upstream never
  treats a `nil` selection as a missing hop and falls back to a direct route.
- Preserve per-node failure thresholds and backup flags. Leave round-robin,
  random, hash, and chain-level selectors unchanged.

### 2. Required Chain Fail-Closed & Listener Socket-Leak Fix (`patches/01-required-chain-and-listener-close.patch`)

- **`Router.WithRequiredChain()` / `chain.strict`**: When handler metadata sets
  `chain.strict: true`, `ParseService` enables `WithRequiredChain()` on the
  handler router. If the required chain is absent or resolves to an empty route,
  `Dial` and `Bind` fail closed with `ErrEmptyRoute` instead of silently falling
  back to `DefaultRoute` (preventing route leaks).
- **Listener `ln.Close()` on `ParseService` failure**: Listener initialization
  binds the port early. A deferred `if !configured { ln.Close() }` guarantees
  the socket is released if TLS, handler, or forwarder parsing fails, preventing
  socket leaks during reloads/rollbacks.

### 3. Linux Wildcard UDP Source-IP Preservation (`patches/02-udp-preserve-destination.patch`, `overlay/internal/net/udp/packet*.go`)

- Enables `IP_PKTINFO` / `IPV6_RECVPKTINFO` on Linux wildcard UDP listeners via
  `udp.PreserveDestination(*net.UDPConn)` (no-op on non-Linux builds).
- Preserves the exact local destination address and ingress interface index in
  `packetAddr` so replies go out from the same local unicast IP the client sent
  to (essential on multi-homed hosts and dual-stack wildcards).
- Keys UDP listener sessions by `(localAddr, peerAddr, ifIndex)` so traffic to
  different local IPs or interfaces is strictly isolated, and returns read
  buffers to `bufpool` on `ReadFrom` errors.

### 4. Graceful Multiplex Session Retirement (`patches/03-sessionretire.patch`, `overlay/internal/util/sessionretire/`)

- Adds `internal/util/sessionretire.Gracefully` to close retired multiplexed
  sessions (`mtcp`, `mtls`, `mws`/`mwss`) only after active streams drain
  and remain idle for a short grace period, while rejecting new dials/handshakes
  with `net.ErrClosed`.
- Tracks owned vs. shared hops in `chain.Chain` and `config/parsing/chain`,
  adds `Retire()` / `Close()` to `Chain`, `chainHop`, and `Transport` (also
  fixing `Transport.Copy()` to return the copied struct), and wires atomic chain
  replacement via `registry.ReplaceChain` (including `api/config_chain.go`).

### 5. Connector Handshake Failure Node Marking (`patches/04-route-connect-marker.patch`)

- Ensures `chainRoute.Dial` and `chainRoute.Bind` record `node.Marker().Mark()`
  (and chain error markers) when `Transport.Connect` or `Transport.Bind` fails
  (for example, when a broken plain `tcp` relay exit accepts TCP `SYN-ACK` and
  immediately closes or fails `relay` authentication), and resets `Marker()`
  only after `Connect` / `Bind` succeeds.

### 6. Lean Runtime Component & Dependency Trimming (`cmd/register*.go`, `overlay/**/redis.go`, `overlay/**/plugin/grpc.go`)

- Upstream `go-gost/gost v3.3.3` publishes gzip-compressed `.tar.gz` archives
  (~16–18 MB) whose uncompressed Linux ELF binaries are **49.87 MB (`amd64`) /
  45.55 MB (`arm64`)** because `cmd/gost/register.go` blank-imports all 106
  components (including gVisor userspace TCP/IP, WireGuard, uTLS, KCP
  Reed-Solomon FEC, DTLS, SSH/keyring/D-Bus, Shadowsocks, FakeTCP/gopacket,
  WebTransport/MASQUE) plus Gin MessagePack (`ugorji/go/codec`), Redis, and
  external gRPC plugin clients.
- Replaces `cmd/gost/register.go` with `scripts/runtime-patches/cmd/register.go`
  (retaining all 36 JustForward-relevant and GOST-default connectors, dialers,
  handlers, and listeners: `tcp`, `udp`, `rtcp`, `rudp`, `tls`, `ws`/`wss`,
  `mtcp`, `mtls`, `mws`/`mwss`, `relay`, `tunnel`, `forward`, `direct`/`virtual`,
  `auto`, `http`, `sni`, `socks4`/`socks5`, `api`), builds with `-tags nomsgpack`,
  removes unused `net/http/pprof` auto-registration, and overlays fail-closed
  stubs for unused Redis and external gRPC plugin clients — cutting uncompressed
  binary size by **~46.8%** (`amd64`: ~26.5 MB, `arm64`: ~24.6 MB).

## Verification and Release

Run `bash scripts/build-runtime.sh all` to build Linux `gost-amd64` and `gost-arm64`
binaries (installed on managed Linux hosts as `/usr/local/bin/justforward-runtime`).
Tests cover failover node selection, `chain.strict` route-leak prevention, listener
cleanup on `ParseService` error, UDP destination/source-IP preservation, graceful
multiplex session retirement, and required component registration.

Bump `JUSTFORWARD_RUNTIME_VERSION` in `shared/runtimeBuild.ts` (and synchronize
`scripts/install-agent.sh`, which is the single canonical source embedded by
`server/agentInstallScripts.ts`) when runtime protocol
compatibility changes; `scripts/build-agent-release.sh` and
`.github/workflows/build-release.yml` build `gost-amd64` / `gost-arm64` and record
their checksums in `SHA256SUMS`.
