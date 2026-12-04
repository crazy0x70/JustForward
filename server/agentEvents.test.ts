import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  clearAgentUninstallTombstone,
  clearAllAgentUninstallTombstones,
  evictAgentEventClient,
  getAgentEventQueueStats,
  getAgentUninstallTombstoneTokens,
  hasAgentUninstallTombstones,
  pruneAgentUninstallTombstones,
  pushAgentDesiredState,
  pushAgentUninstall,
  pushAgentUpgrade,
  registerAgentEventClient,
  registerAgentUninstallTombstone,
  resolveAgentUninstallTombstoneByFingerprint,
  resolveAgentUninstallTombstoneByToken,
  supersedeAgentEventClient,
} from "./agentEvents";
import { agentTokenFingerprint, decryptPayload } from "./agentCrypto";

class FakeEventResponse extends EventEmitter {
  writes: string[] = [];
  destroyed = false;
  writableEnded = false;
  writableFinished = false;
  failNextWrites = 0;
  ended = false;

  write(value: string) {
    this.writes.push(String(value));
    if (this.failNextWrites > 0) {
      this.failNextWrites -= 1;
      return false;
    }
    return true;
  }

  end() {
    this.ended = true;
    this.writableEnded = true;
    this.writableFinished = true;
    this.emit("finish");
  }

  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

function asResponse(value: FakeEventResponse) {
  return value as any;
}

test("desired state can fall back to the heartbeat without a stream warning", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  assert.equal(pushAgentDesiredState(910_020, { desiredState: { actions: [] } }), false);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(pushAgentUninstall(910_020, "needs-stream"), false);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /agent-uninstall.*no-active-stream/);
});

test("superseding an Agent sends an authenticated notice and retires only its stream", () => {
  const response = new FakeEventResponse();
  registerAgentEventClient(910_010, "takeover-token", asResponse(response));
  supersedeAgentEventClient(910_010);
  assert.equal(response.ended, true);
  const envelope = JSON.parse(response.writes[0].split("data: ")[1]);
  const decoded = decryptPayload(envelope, "takeover-token", { validateTimestamp: false }) as any;
  assert.equal(decoded.type, "agent-superseded");
  assert.equal(decoded.data.preserveForwarding, true);
  assert.equal(pushAgentUninstall(910_010, "after-takeover"), false);
});

test("Agent SSE queues complete event frames until the response drains", () => {
  const response = new FakeEventResponse();
  response.failNextWrites = 1;
  const stream = registerAgentEventClient(910_001, "event-test-token", asResponse(response));

  assert.equal(stream.writeEvent("ready", { success: true }), true);
  assert.equal(stream.writeEvent("agent-desired-state", { revision: 2 }), true);
  assert.equal(stream.writeComment("ping"), true);
  assert.equal(response.writes.length, 1, "events after backpressure should not enter the socket buffer");
  assert.match(response.writes[0], /^event: message\ndata: .+\n\n$/s);

  response.emit("drain");
  assert.equal(response.writes.length, 2, "queued state should flush after drain");
  assert.match(response.writes[1], /^event: message\ndata: .+\n\n$/s);
  stream.close();
});

test("Agent SSE destroys a connection whose bounded backlog is exhausted", () => {
  const response = new FakeEventResponse();
  response.failNextWrites = 1;
  const stream = registerAgentEventClient(910_002, "event-test-token", asResponse(response));

  assert.equal(stream.writeEvent("ready", { success: true }), true);
  for (let index = 0; index < 16; index += 1) {
    assert.equal(stream.writeEvent("agent-desired-state", { revision: index }), true);
  }
  assert.equal(stream.writeEvent("agent-desired-state", { revision: 17 }), false);
  assert.equal(response.destroyed, true);
  assert.equal(pushAgentUninstall(910_002, "after-close"), false, "closed streams must be unregistered");
});

test("Agent SSE response errors release the registered client", () => {
  const response = new FakeEventResponse();
  const stream = registerAgentEventClient(910_003, "event-test-token", asResponse(response));

  response.emit("error", new Error("socket reset"));
  assert.equal(response.destroyed, true);
  assert.equal(stream.writeEvent("agent-refresh", {}), false);
  assert.equal(pushAgentUninstall(910_003, "after-error"), false);
});

test("replacing an Agent SSE stream closes the old response without unregistering the new one", () => {
  const oldResponse = new FakeEventResponse();
  const newResponse = new FakeEventResponse();
  registerAgentEventClient(910_004, "old-token", asResponse(oldResponse));
  const newStream = registerAgentEventClient(910_004, "new-token", asResponse(newResponse));

  assert.equal(oldResponse.ended, true);
  oldResponse.emit("close");
  assert.equal(pushAgentUpgrade(910_004, "2.5.0", "new-stream"), true);
  assert.equal(newResponse.writes.length, 1);
  const envelope = JSON.parse(newResponse.writes[0].split("data: ")[1]);
  const decoded = decryptPayload(envelope, "new-token", { validateTimestamp: false }) as any;
  assert.equal(decoded.type, "agent-upgrade");
  assert.equal(decoded.data.targetVersion, "2.5.0");
  assert.equal("panelUrl" in decoded.data, false);
  newStream.close();
});

test("Agent SSE shares a process-wide pending budget without closing healthy streams", () => {
  const baseline = getAgentEventQueueStats();
  const streams: ReturnType<typeof registerAgentEventClient>[] = [];
  const healthyResponse = new FakeEventResponse();
  const healthy = registerAgentEventClient(920_000, "healthy-budget-test", asResponse(healthyResponse));
  const data = { payload: "x".repeat(400_000) };
  try {
    let rejected = 0;
    for (let index = 1; index <= 50; index++) {
      const response = new FakeEventResponse();
      response.failNextWrites = 1;
      const stream = registerAgentEventClient(920_000 + index, "backlog-budget-test", asResponse(response));
      streams.push(stream);
      assert.equal(stream.writeEvent("ready", {}), true);
      if (!stream.writeEvent("agent-desired-state", data)) {
        rejected++;
        assert.equal(response.destroyed, true);
      }
      assert.ok(getAgentEventQueueStats().pendingBytes <= baseline.maxPendingBytes);
    }
    assert.ok(rejected > 0, "the aggregate budget must reject before all 50 queues fill");
    assert.equal(healthy.writeEvent("agent-refresh", {}), true);
    assert.equal(healthyResponse.destroyed, false);
    assert.ok(getAgentEventQueueStats().pendingBytes > 0);
  } finally {
    streams.forEach(stream => stream.close());
    healthy.close();
  }
  assert.deepEqual(getAgentEventQueueStats(), baseline, "close/reject must return every queued byte");
});

test("Agent SSE drain, disconnect and replacement return their aggregate budget exactly once", () => {
  const baseline = getAgentEventQueueStats();
  const response = new FakeEventResponse();
  response.failNextWrites = 1;
  const old = registerAgentEventClient(920_100, "queue-accounting-test", asResponse(response));
  old.writeEvent("ready", {});
  old.writeEvent("agent-desired-state", { revision: 1 });
  assert.ok(getAgentEventQueueStats().pendingBytes > baseline.pendingBytes);
  response.failNextWrites = 1;
  old.writeEvent("agent-desired-state", { revision: 2 });
  response.emit("drain"); // Flush one frame, then become backpressured again.
  assert.ok(getAgentEventQueueStats().pendingBytes > baseline.pendingBytes);
  response.emit("drain");
  assert.equal(getAgentEventQueueStats().pendingBytes, baseline.pendingBytes);
  response.failNextWrites = 1;
  old.writeEvent("ready", {});
  old.writeEvent("agent-desired-state", { revision: 3 });
  const replacement = registerAgentEventClient(920_100, "replacement-accounting-test", asResponse(new FakeEventResponse()));
  assert.equal(getAgentEventQueueStats().pendingBytes, baseline.pendingBytes);
  old.close();
  replacement.close();
  replacement.close();
  assert.deepEqual(getAgentEventQueueStats(), baseline);
});

test("pushAgentUninstall flushes backpressured frames before ending the SSE stream and evictAgentEventClient closes silently", () => {
  const baseline = getAgentEventQueueStats();
  const response = new FakeEventResponse();
  response.failNextWrites = 1;
  registerAgentEventClient(920_201, "uninstall-stream-token", asResponse(response));

  assert.equal(pushAgentDesiredState(920_201, { desiredState: { actions: [] } }), true);
  assert.equal(pushAgentUninstall(920_201, "host-deleted"), true);
  assert.equal(response.ended, true);
  assert.equal(response.writes.length, 2, "queued frame and agent-uninstall must both flush before end()");

  const uninstallEnvelope = JSON.parse(response.writes[1].split("data: ")[1]);
  const decoded = decryptPayload(uninstallEnvelope, "uninstall-stream-token", { validateTimestamp: false }) as any;
  assert.equal(decoded.type, "agent-uninstall");
  assert.deepEqual(decoded.data, { requested: true, reason: "host-deleted" });
  assert.equal(pushAgentUninstall(920_201, "already-closed"), false);
  assert.deepEqual(getAgentEventQueueStats(), baseline);

  const keepAgentResponse = new FakeEventResponse();
  registerAgentEventClient(920_202, "keep-agent-token", asResponse(keepAgentResponse));
  assert.equal(evictAgentEventClient(920_202), true);
  assert.equal(keepAgentResponse.ended, true);
  assert.equal(keepAgentResponse.writes.length, 0, "evicting stream when uninstallAgent=false must not send agent-uninstall");
  assert.equal(evictAgentEventClient(920_202), false);
});

test("Agent uninstall tombstones enforce TTL expiry, constant-time lookup, and bounded 1024 eviction", () => {
  clearAllAgentUninstallTombstones();
  try {
    const baseNow = 1_700_000_000_000;
    assert.equal(hasAgentUninstallTombstones(baseNow), false);
    assert.equal(registerAgentUninstallTombstone(42, "deleted-host-secret-token", "host-deleted", { now: baseNow, ttlMs: 60_000 }), true);
    assert.equal(hasAgentUninstallTombstones(baseNow + 1_000), true);

    const byToken = resolveAgentUninstallTombstoneByToken("deleted-host-secret-token", baseNow + 1_000);
    assert.deepEqual(byToken, { hostId: 42, token: "deleted-host-secret-token", reason: "host-deleted" });
    assert.equal(resolveAgentUninstallTombstoneByToken("wrong-secret-token", baseNow + 1_000), null);

    const fp = agentTokenFingerprint("deleted-host-secret-token");
    assert.deepEqual(resolveAgentUninstallTombstoneByFingerprint(fp, baseNow + 1_000), byToken);

    // Expired tombstone is pruned automatically.
    assert.equal(resolveAgentUninstallTombstoneByToken("deleted-host-secret-token", baseNow + 60_001), null);
    assert.equal(resolveAgentUninstallTombstoneByFingerprint(fp, baseNow + 60_001), null);

    // Bounded capacity (max 1024) evicts oldest entries.
    for (let i = 0; i < 1030; i += 1) {
      registerAgentUninstallTombstone(1000 + i, `bounded-token-${i}`, "host-deleted", { now: baseNow, ttlMs: 300_000 });
    }
    assert.equal(getAgentUninstallTombstoneTokens(baseNow + 100).length, 1024);
    assert.equal(resolveAgentUninstallTombstoneByToken("bounded-token-0", baseNow + 100), null);
    assert.equal(resolveAgentUninstallTombstoneByToken("bounded-token-5", baseNow + 100), null);
    assert.equal(resolveAgentUninstallTombstoneByToken("bounded-token-6", baseNow + 100)?.hostId, 1006);
    assert.equal(resolveAgentUninstallTombstoneByToken("bounded-token-1029", baseNow + 100)?.hostId, 2029);

    assert.equal(clearAgentUninstallTombstone("bounded-token-1029"), true);
    assert.equal(resolveAgentUninstallTombstoneByToken("bounded-token-1029", baseNow + 100), null);
    pruneAgentUninstallTombstones(baseNow + 400_000);
    assert.equal(hasAgentUninstallTombstones(baseNow + 400_000), false);
  } finally {
    clearAllAgentUninstallTombstones();
  }
});
