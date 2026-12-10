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

### 7. Multiplex Session Stall Detection & Per-Address Builders (`patches/05-mux-stall-and-per-addr-builder.patch`)

- Backports upstream `gost#925` (`cda73ab2`, `a69a5f0a`, `4f025bf0`, `4d8fe3ae`,
  `93b6b83d`, `ee736b15`) merged cleanly with Patch #4 (`sessionretire`).
- **`internal/util/mux`**: Adds `GetConnContext` (bounding stream opening by
  caller `ctx` and `mux.openTimeout`) and `sessionStall` detection (`mux.stallWindow`)
  that closes stalled `smux`/`yamux` sessions when stream writes time out alongside
  inbound silence.
- **`dialer/{mtcp,mtls,mws}`**: Moves TCP dial, TLS/WS handshake, mux init, and
  `session.GetConnContext` out of the global `sessionMutex`, serializing builds
  per target address via `sessionBuilder` so one unreachable node never stalls
  other nodes or the reuse fast path. Preserves `Retire()`/`Close()` race-free
  cleanup even when retirement races with an in-flight dial or handshake.

### 8. `xnet.Pipe` Half-Close Timeout & 64 KiB Pooled Copy Buffer (`patches/06-pipe-halfclose-and-buffer.patch`)

- Backports upstream `4151699c` (PR `#145`): applies `tcpWaitTimeout` as a write
  deadline during `halfClose` so a peer that stops reading after half-close
  cannot pin the goroutine indefinitely.
- Uses a full `bufferSize` (64 KiB) pooled buffer from `bufpool` in `pipeHalf`
  (matching `transport.go` and `bufpool`'s 64 KiB tier) to halve bulk-transfer
  read/write syscalls (`gost#766`) while preserving exact `stats_wrapper`
  `InputBytes`/`OutputBytes`/`TotalConns` accounting.

### 9. Forward Local Target Failover Retry, HTTP Upstream Fixes & Sniffing Hardening (`patches/07-forward-failover-and-http-fixes.patch`)

- **`handler/forward/local`**: Backports `106f502f` (PR `#161`) opt-in
  `maxTries` retry loop on `router.Dial` failure so `JustForwardFailoverNodeSelector`
  + `forward/local` fails over from a dead primary to a healthy backup on the
  **first** incoming TCP connection without dropping it.
- **`internal/util/forwarder` & `internal/util/sniffing`**: Backports `b0988f3b`
  (close leaked HTTP upstream connections on handler return), `408ad415` (record
  HTTP dial failures in stats), `b9d895aa` (preserve `failCodes` accumulation),
  `7b85664b`/`8c6b1fe1`/`02d09dee` (flush streaming HTTP/2 responses and record
  cut bodies), `f7ade024` (close sniffed HTTP upstream cleanly without re-adding
  trimmed `redirect/tcp`), and `0cfbfbdb` (cap Redis RESP bulk string length to
  prevent unbounded allocations).

### 10. Security & Correctness Backports for `auto`, `hop`/`chain`, and `bypass` (`patches/08-security-auto-hop-bypass.patch`)

- **`handler/auto`** (`eb83c44c`, PR `#154`): Rejects raw TLS pass-through when
  `auther` is configured so unauthenticated clients cannot bypass handler auth.
- **`hop` & `chain`** (`92e00915`, `5265f032` — `gost#924`): Inherits hop
  defaults (`HopDefaults`) for dynamically loaded nodes and parses loader-only
  inline hops cleanly while preserving Patch #4 `owned` hop tracking.
- **`bypass` & `bypass.resolved`** (`741c1639`, `f810ee23`, `109e5b95`,
  `e502b946`, `d8daa6a4` — `gost#932`): Respects whitelist polarity in plugin
  mode, normalizes trailing FQDN dots, matches caller `Host` alongside resolved
  IP addresses, clears stale matchers on empty reload / surfaces loader errors,
  and supports opt-in `bypass.resolved` re-checking of resolved destination IPs
  in `internal/net/dialer` and UDP paths while preserving Patch #2 `chain.strict`.

### 11. Single-Write UDP-over-Relay & SOCKS5 Datagram Coalescing (`patches/09-udp-datagram-coalesce.patch`)

- Replaces `UDPDatagram.WriteTo` (which previously performed 3 separate `Write`
  calls under `wmu`) in `internal/util/relay/conn.go` and
  `internal/util/socks/conn.go` with a single pooled buffer write (using
  `bufpool` up to full `math.MaxUint16` payloads, looping on short writes, and
  rejecting oversized payloads/domains cleanly).
- Emits **1 TLS record / 1 WebSocket frame / 1 mux frame** per UDP packet instead
  of 3, reducing per-packet overhead and lock hold time under concurrency
  (`gost#911` / `gost#858`).

### 12. Selective Prometheus Family Gathering (`overlay/metrics/gather*.go`)

- Backports `04e3782d`: adds `metrics.GatherFamilies(names...)` so callers can
  gather only requested Prometheus metric families instead of scraping the entire
  registry (including Go/process collectors).

### 13. Opt-In Native MPTCP Support (`patches/10-opt-in-mptcp.patch`, `overlay/internal/ctx/mptcp.go`)

- Addresses `gost#933` while strictly preserving `CVE-2026-98432` (`gost#923`)
  default-off safety:
  - Keeps `GODEBUG=multipathtcp=0` in `internal/net` and unconditionally calls
    `SetMultipathTCP(false)` by default on `xnet.ListenConfig`, TCP listeners,
    and `internal/net/dialer.Dialer` (even if `GODEBUG=multipathtcp=1` is set).
  - Supports explicit opt-in `mptcp: true` metadata on TCP listeners (`listener/tcp`,
    `tls`, `ws`, `mtcp`, `mtls`, `mws`, and `xnet.ListenConfig{MPTCP: true}`) AND
    on all registered TCP-based dialers (`dialer/{tcp,tls,ws,mtcp,mtls,mws}` +
    `internal/net/dialer.Dialer{MPTCP: true}` / `internal/ctx.ContextWithMPTCP`).

## Upstream Issues Verified Already Fixed or N/A in `v0.28.1` + JustForward

- `gost#911`: `udpTunConn.wmu` serialization was already in `v0.28.1` (and is now
  further optimized by Patch #11 single-write datagram coalescing).
- `gost#904`: `handler/sni/handler.go` already clears `SetReadDeadline(time.Time{})`
  after sniffing (`7a4db06`).
- `gost#922`: `connector/relay/bind.go` already uses `net.SplitHostPort` +
  `net.JoinHostPort` (`b7d506e8`).
- `gost#914`: `limiter/conn` already rolls back rejected counts atomically and
  guards connection close decrements with `atomic.Bool`.
- `gost#913` & `gost#899`: `handler/redirect/tcp` is trimmed from the lean build;
  `handler/forward/local` already falls through to raw forwarding when sniffing
  does not handle the protocol and evaluates bypass after extracting host/SNI.
- `gost#915`: Binary size already reduced ~47% (~49.9 MB -> ~26.5 MB) via Patch #6.
- `gost#917`: JustForward binds the GOST API strictly to a private `0700` Unix
  domain socket, never an unauthenticated TCP port.
- `gost#754`: JustForward uses additive Unix API delta sync plus Patch #2
  (`ln.Close()`) and Patch #4 (`sessionretire`) instead of `SIGHUP` full reload.
- `gost#880` & `gost#859`: Expected upstream behavior (blacklist-by-default
  admission; second relay `Response` frame paired with `listener/rtcp`).
- `gost#916`: `selector/parallel.go` (`maxParallel` / `parallelMode`) is already
  present in `v0.28.1`.

## Intentionally Excluded Out-of-Scope / High-Bloat Upstream Features

To preserve JustForward's lean ~26–27 MB runtime footprint, attack surface, and
separation of concerns with the JustForward control plane, the following upstream
features/PRs are intentionally **not** backported:

- **In-process Web Dashboard & 1024-connection ring buffer** (`dashboard/*`,
  `recorder` connection ring): Duplicates JustForward's own control-plane UI and
  adds per-connection memory/CPU overhead and HTTP attack surface.
- **`tun` / `tungo` userspace L3 mesh** (`gVisor`, WireGuard, TUN drivers):
  Out of scope for L4/L7 forwarding/tunnels and responsible for major binary bloat.
- **MASQUE `CONNECT-IP` / WebTransport / HTTP/3** (`quic-go` / `masque-go`):
  Not used by JustForward tunnel protocols and adds significant binary size.
- **Per-App Transparent Proxy** (`redirect/tcp`, `redirect/udp`, cgroup/process
  matching): Trimmed from `cmd/register.go`; not applicable to server-side
  forwarding nodes.
- **P2P hole-punching / STUN / relay coordination**: Out of scope for managed
  panel-controlled relay nodes.
- **Decoupled DoH ECH domain plumbing & LLM HTTP status-code request-body
  buffering/replay** (`bbb071b5`..`1d7306ea`, up to 32 MiB request body
  buffering): Adds substantial buffering complexity and memory risk unrelated to
  JustForward's TCP/UDP/tunnel forwarding workloads.
- **SOCKS5 connector UDP bind**: Not required by JustForward tunnel/forward
  topologies.

## Verification and Release

Run `bash scripts/build-runtime.sh all` to build Linux `gost-amd64` and `gost-arm64`
binaries (installed on managed Linux hosts as `/usr/local/bin/justforward-runtime`).
Tests cover failover node selection (including first-connection `forward/local`
failover), `chain.strict` route-leak prevention, listener cleanup on
`ParseService` error, UDP destination/source-IP preservation, graceful multiplex
session retirement, mux stall/per-address builder concurrency, `xnet.Pipe`
half-close timeout and exact `stats_wrapper` byte accounting, HTTP/2 & Redis
sniffing hardening, `handler/auto` auth enforcement, `bypass`/`hop`/`chain`
parsing, single-write UDP datagram coalescing, selective metrics gathering,
opt-in MPTCP default-off safety, and required component registration.

Bump `JUSTFORWARD_RUNTIME_VERSION` in `shared/runtimeBuild.ts` (and synchronize
`scripts/install-agent.sh`, which is the single canonical source embedded by
`server/agentInstallScripts.ts`) when runtime protocol or patch-set
compatibility changes; `scripts/build-agent-release.sh` and
`.github/workflows/build-release.yml` build `gost-amd64` / `gost-arm64` and record
their checksums in `SHA256SUMS`.
