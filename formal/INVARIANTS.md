# JustForward Formal Invariants & Z3 Verification

Every invariant in `formal/inv_*.smt2` is machine-checked with Z3 (`z3 -smt2`) via `node formal/verify.mjs`, with mandatory **non-vacuity**: each file first asserts `(check-sat)` on its base axioms (must return `sat`), then checks every theorem via `(push) (assert (not Invariant)) (check-sat) (pop)` (must return `unsat`). `formal/verify.mjs` also runs deterministic pure-JS finite model checks as a zero-dependency CI fallback when Z3 is absent.

## Verified Invariant Suite (10 Specs, 40 Z3 Theorems)

| # | Spec File | Code Surface | Theorems Proved (`unsat`) |
|---|-----------|--------------|---------------------------|
| 01 | `inv_01_port_isolation.smt2` | `server/index.ts:88-101`, `server/backendListener.ts:16-100`, `server/databaseHealthRoutes.ts:13-25` | 4: Web port `54321` returns `404` on `/api/agent/*`, `/api/sync`, `/api/stream`; Agent port `54322` returns `404` on `/api/trpc/*` & UI; active handler surfaces strictly disjoint; `/api/database-health` well-typed (`503` iff container probe + configured + unavailable). |
| 02 | `inv_02_traffic_conservation.smt2` | `shared/trafficMultiplier.ts:21-33`, `server/trafficIngestPipeline.ts:69-139` | 6: Idempotency on `(hostId, producerId, reportId)`; `chain` forward-group single-charge conservation (only first enabled `(priority, id)` hop billed); legacy IEEE-754 overflow witness; fixed safe-decomposition exactness & `<= MAX_SAFE_INTEGER` intermediate bound & `1.0x` identity; monotonicity in `bytes` and `multiplier`; tunnel entry-vs-exit & failover/port accounting partition. |
| 03 | `inv_03_port_quota_exclusion.smt2` | `server/portReservations.ts:19-79`, `server/ruleQuotaReservations.ts:14-60`, `shared/forwardTypes.ts:29-42` | 3: Host port + L4 protocol (`{tcp}`, `{udp}`, `{tcp,udp}`) mutual exclusion; concurrent `withKeyedTaskLock` rule/port quota admission preserves `db + pending <= max`; release never underflows and restores pending cleanly. |
| 04 | `inv_04_status_monotonicity.smt2` | `server/agentStatusOrdering.ts:35-57`, `server/agentHeartbeatRoute.ts:159-175`, `server/agentHeartbeatGate.ts:193-215` | 4: Same-`bootId` stale `(configRevision, statusSeq, issuedAt)` updates never overwrite newer state; same-boot state progression is monotonically non-decreasing; new `bootId` invalidates stable-plan cache & recovers liveness at `statusSeq=0`; `nextHostConfigRevision` never regresses below agent's pre-restart revision. |
| 05 | `inv_05_topology_dag.smt2` | `shared/forwardGroup.ts:142`, `server/linkAccessView.ts:70-105` | 3: Strict topological rank forbids 1..5-hop cycles; valid `chain` DAG (`<= 20` members) terminates in `<= 19` hops; visited-set traversal on arbitrary persisted graphs strictly decreases unvisited count and terminates in `<= |V|` steps. |
| 06 | `inv_06_auth_crypto_window.smt2` | `server/agentCrypto.ts:14-208`, `server/agentAuthChallenge.ts:8-76`, `agent/auth_proof.go`, `agent/panel_client_crypto.go:88-115` | 5: V1 replay cache (`610s > 2 * 300s`) prevents replay within clock-skew window; legacy V2 replay witness (`server/agentAuthChallenge.ts:75`); fixed V2 expiry `max(t1, issued) + 600s + 1` makes replay impossible; collision-free HMAC/SHA-256 binds method/path/body; dual-latch agent retry loop converges in `<= 2` retries (`<= 3` HTTP requests). |
| 07 | `inv_07_additive_sync.smt2` | `agent/gost_additive_sync.go:320-365`, `agent/realm_additive_sync.go:505-520`, `agent/port_forward_runtime.go:1687-1692` | 3: Unbounded SMT-array equivalence `applyDelta(S1, S2) == fromScratch(S2)` for every key `k`; remove/add/update disjointness; protocol narrowing `both -> tcp` (`both -> udp`) removes `"both"` lane leaving zero orphaned UDP (TCP) listeners. |
| 08 | `inv_08_counter_restart.smt2` | `agent/gost_traffic.go:196-206`, `agent/metrics.go:962-972,2796-2825` | 4: Emitted deltas always `>= 0` across arbitrary restarts/drops; native process restarts (new epoch or drop) emit `0` (zero double-count); durable pending-report checkpoint recovery commits exact `emitted_delta` once; telescopic conservation `sum(deltas) == c_end - c_start` in steady state. |
| 09 | `inv_09_panel_url_rollout.smt2` | `agent/heartbeat_sync.go:643-788`, `server/agentPanelUrlRollout.ts:92-367` | 4: Unreachable candidate URL always preserves/rolls back to last verified URL; invalid URL / lock contention / config write error / timeout preserves verified URL; rollout exits `"testing"` within bounded probes/timeout and arms failure cooldown backoff; `"applied"` implies consistent `active == candidate == verified`. |
| 10 | `inv_10_ratelimit_bounds.smt2` | `dataplane/src/ratelimit.rs:6-127` | 4: Saturating refill & admission preserve `0 <= tokens <= burst`; cumulative admission bound `admitted(dt) <= burst + rate * dt`; `WAIT_CHUNK (16 KiB) <= burst` for all positive rates (deadlock freedom); dynamic `set_rate` preserves `0 <= tokens <= new_burst`. |

## Real Counterexamples Discovered During Formal Verification

### CEX-1: IEEE-754 53-bit Overflow in `shared/trafficMultiplier.ts` (**FIXED**)
- **Location**: `shared/trafficMultiplier.ts:28` (legacy `Math.round((safeBytes * normalizeTrafficMultiplier(multiplier)) / 100)`)
- **Counterexamples**:
  1. `bytes = 3,603,600,422,150` (~3.60 TB), `multiplier = 4999` (`49.99x`): `bytes * 4999 = 18,014,398,510,327,850 > 2^54` (float64 ULP = 4) -> rounds down to `...848`, returning `180,143,985,103,278` instead of exact `180,143,985,103,279` (`diff = -1`).
  2. `bytes = 29,473,379,084,437` (~29.47 TB), `multiplier = 1531` (`15.31x`): discovered & shrunk automatically by `shared/propCheck.ts` on run #18 -> returns `451,237,433,782,731` instead of `451,237,433,782,730` (`diff = +1`).
  3. `bytes = 7,205,759,403,792,793`, `multiplier = 100` (`1.0x` identity!): violates `apply(b, 100) === b`, returning `7,205,759,403,792,794`.
- **Fix & Proof**: Replaced with safe quotient-remainder decomposition `q = floor(b / 100), r = b - q * 100; q * m + floor((r * m + 50) / 100)` with `BigInt` fallback when the true result exceeds `MAX_SAFE_INTEGER`. Formally proved `unsat` (exact, overflow-free, 1.0x-identity, monotonic) in `inv_02_traffic_conservation.smt2` and verified across randomized `shared/verification.test.ts` properties.

### CEX-2: V2 Auth Challenge Replay Window Gap in `server/agentAuthChallenge.ts` (**REPORTED & FIXED by `@server-core`**)
- **Location**: `server/agentAuthChallenge.ts:59-76` (`validateAgentAuthChallenge` / `consumeAgentAuthChallenge`)
- **Counterexample** (verified by Z3 in `inv_06_auth_crypto_window.smt2` and reproduced live in Node):
  - `validateAgentAuthChallenge` accepts `nowMs` in `[issuedAt - 1000, issuedAt + 600_000]`.
  - `consumeAgentAuthChallenge` stores consumed expiry as `nowMs + 600_000`.
  - For `issuedAt = 10_000`, `consume(c, 9_500)` returns `true` (expiry `609_500`), then `consume(c, 609_500)` ALSO returns `true` because `609_500 - 10_000 = 599_500 <= 600_000` (still valid!) while `existingExpiry > nowMs` (`609_500 > 609_500`) is `false`.
- **Fix**: Store expiry `Math.max(nowMs, issuedAtMs) + CHALLENGE_VALIDITY_MS + 1` (proved replay-impossible in `inv_06_auth_crypto_window.smt2` Theorem 3).

### CEX-3: Non-Deterministic Chain Tie-Breaker in `server/trafficIngestPipeline.ts` (**REPORTED & FIXED by `@server-core`**)
- **Location**: `server/trafficIngestPipeline.ts:85-87` (`shouldAccountForwardRuleTraffic`)
- **Counterexample**: Sorts enabled `chain` members by `Number(a.priority) - Number(b.priority)` without the `|| Number(a.id || 0) - Number(b.id || 0)` tie-breaker from `shared/forwardGroup.ts:159` (and checks `!!m.isEnabled` rather than `![false, 0, "0", "false"].includes(m.isEnabled)`). Equal-priority members returned in differing DB row orders can bill different hops across concurrent reports.
- **Fix**: Sort by `(priority, id)` lexicographically (proved unique single-charge in `inv_02_traffic_conservation.smt2` Theorem 2) or delegate to `forwardGroupRouteMembers(group)[0]`.
