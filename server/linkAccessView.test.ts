import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  canUseForwardRuleResource,
  expandLinkAccessScope,
  filterTunnelFieldsForUser,
  type LinkAccessScope,
} from "./linkAccessView";
import { publicLinkAvailabilitySummary } from "./linkAvailabilitySummary";
import { filterForwardGroupFieldsForUse } from "./repositories/forwardGroupRepository";

const scope: LinkAccessScope = {
  hostIds: new Set([1]),
  tunnelIds: new Set([10]),
  groupIds: new Set([20]),
};

test("shared resource permissions expand to enabled topology members", () => {
  const expanded = expandLinkAccessScope({
    hostIds: [1, "bad", 0],
    tunnelIds: [],
    groupIds: [100],
    groups: [
      { id: 100, entryGroupId: 90 },
      // A cycle must terminate and keep both explicitly reachable groups.
      { id: 90, entryGroupId: 100 },
      { id: 70 },
      { id: 80 },
    ],
    members: [
      { groupId: 100, memberType: "host", hostId: 2, isEnabled: true },
      { groupId: 100, memberType: "host", hostId: 3, isEnabled: "0" },
      { groupId: 100, memberType: "tunnel", tunnelId: 10, isEnabled: 1 },
      { groupId: 100, memberType: "tunnel", tunnelId: 999, isEnabled: 1 },
      { groupId: 90, memberType: "host", hostId: 4 },
    ],
    tunnels: [
      { id: 10, entryHostId: 5, exitHostId: 6, entryGroupId: 70, exitGroupId: 80 },
    ],
    tunnelHops: [
      { tunnelId: 10, hostId: 7 },
    ],
    tunnelExitNodes: [
      { tunnelId: 10, hostId: 8 },
    ],
  });

  assert.deepEqual(Array.from(expanded.groupIds).sort((a, b) => a - b), [70, 80, 90, 100]);
  assert.deepEqual(Array.from(expanded.tunnelIds).sort((a, b) => a - b), []);
  assert.deepEqual(Array.from(expanded.hostIds).sort((a, b) => a - b), [1]);
  assert.deepEqual(Array.from(expanded.groupHostIds?.get(100) || []).sort((a, b) => a - b), [2, 5, 6, 7, 8]);
  assert.deepEqual(Array.from(expanded.groupHostIds?.get(90) || []).sort((a, b) => a - b), [4]);
  assert.deepEqual(Array.from(expanded.groupTunnelIds?.get(100) || []).sort((a, b) => a - b), [10]);
  assert.deepEqual(Array.from(expanded.useHostIds || []), [1]);
  assert.deepEqual(Array.from(expanded.useTunnelIds || []), []);
  assert.deepEqual(Array.from(expanded.useGroupIds || []), [100]);
  assert.equal(canUseForwardRuleResource({ forwardGroupId: 100 }, expanded), true);
  assert.equal(canUseForwardRuleResource({ forwardGroupId: 90 }, expanded), false);
  assert.equal(canUseForwardRuleResource({ tunnelId: 10 }, expanded), false);
  assert.equal(canUseForwardRuleResource({ hostId: 2 }, expanded), false);
});

test("direct tunnel permissions include tunnel topology hosts", () => {
  const expanded = expandLinkAccessScope({
    tunnelIds: [11],
    tunnels: [{ id: 11, entryHostId: 21, exitHostId: 22, entryGroupId: 31, exitGroupId: 32 }],
    tunnelHops: [{ tunnelId: 11, hostId: 23 }],
    tunnelExitNodes: [
      { tunnelId: 11, hostId: 24, isEnabled: true },
      { tunnelId: 11, hostId: 25, isEnabled: false },
    ],
    groups: [{ id: 31 }, { id: 32 }],
  });

  assert.deepEqual(Array.from(expanded.tunnelIds), [11]);
  assert.deepEqual(Array.from(expanded.hostIds).sort((a, b) => a - b), [21, 22, 23, 24]);
  assert.deepEqual(Array.from(expanded.groupIds).sort((a, b) => a - b), [31, 32]);
  assert.deepEqual(Array.from(expanded.useHostIds || []), []);
  assert.deepEqual(Array.from(expanded.useTunnelIds || []), [11]);
  assert.deepEqual(Array.from(expanded.useGroupIds || []), []);
  assert.equal(canUseForwardRuleResource({ tunnelId: 11 }, expanded), true);
  assert.equal(canUseForwardRuleResource({ hostId: 21 }, expanded), false);
  assert.equal(canUseForwardRuleResource({ forwardGroupId: 31 }, expanded), false);
});

test("tunnel APIs retain both exits' geo metadata for administrators and authorized users", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-tunnel-flags-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    const runtime = await import("./server/dbRuntime.ts");
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);
      await runtime.insertAndGetId("users", { id: 1, username: "admin", password: "x", role: "admin" });
      await runtime.insertAndGetId("users", { id: 2, username: "member", password: "x", role: "user" });
      for (const [id, country] of [[30, "HK"], [44, "CA"], [11, "SG"]]) {
        await runtime.insertAndGetId("hosts", { id, name: "host-" + id, userId: 1, ip: "192.0.2." + id,
          agentToken: "private-token-" + id, isOnline: true, lastHeartbeat: now,
          geoCountryCode: country, geoCountryName: country, geoRegion: "region-" + id });
      }
      await runtime.insertAndGetId("tunnels", { id: 10, name: "direct-exit", userId: 1, mode: "tls",
        entryHostId: 30, exitHostId: 44, listenPort: 64182, isEnabled: true });
      await runtime.insertAndGetId("user_tunnel_permissions", { userId: 2, tunnelId: 10 });
      const { tunnelsRouter } = await import("./server/routers/tunnels.ts");
      const { databaseHealth } = await import("./server/databaseHealthState.ts");
      databaseHealth.healthy();
      for (const [id, role] of [[1, "admin"], [2, "user"]]) {
        const caller = tunnelsRouter.createCaller({ user: { id, role }, req: { headers: {} }, res: {} });
        const detail = await caller.getById({ id: 10 });
        const options = await caller.options();
        const page = await caller.listPage({ page: 1, pageSize: 12 });
        for (const tunnel of [detail, options.find(row => row.id === 10), page.items.find(row => row.id === 10)]) {
          assert.ok(tunnel, role);
          assert.equal(tunnel.entryHost.geoCountryCode, "HK");
          assert.equal(tunnel.exitHost.geoCountryCode, "CA");
          assert.doesNotMatch(JSON.stringify(tunnel), /private-token-/);
        }
      }
    } finally { await runtime.closeDatabase(); }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(), env: { ...process.env, DATABASE_TYPE: "sqlite",
        JUSTFORWARD_TEST_DB: path.join(directory, "flags.db"), JUSTFORWARD_LOG_DIR: directory }, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("runtime gate disables revoked root resources without promoting expanded topology", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-link-runtime-gate-"));
  const databasePath = path.join(directory, "runtime-gate.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const access = await import(moduleUrl("server/linkAccessView.ts"));
    const quote = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => {
      await runtime.executeRaw(
        "INSERT INTO " + quote(table) + " (" + columns.map(quote).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
        values,
      );
    };

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);

      await insert("users", ["id", "username", "password", "role"], [1, "admin", "x", "admin"]);
      await insert("users", ["id", "username", "password", "role"], [2, "member", "x", "user"]);
      await insert(
        "hosts",
        ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat"],
        [1, "topology-only", "192.0.2.1", "192.0.2.1", 1, 1, now],
      );
      await insert(
        "hosts",
        ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat"],
        [2, "directly-authorized", "192.0.2.2", "192.0.2.2", 1, 1, now],
      );
      await insert(
        "tunnels",
        ["id", "name", "entryHostId", "exitHostId", "mode", "listenPort", "userId", "isEnabled"],
        [10, "authorized-tunnel", 1, 2, "tls", 24010, 1, 1],
      );
      await insert(
        "tunnels",
        ["id", "name", "entryHostId", "exitHostId", "mode", "listenPort", "userId", "isEnabled", "connectionDirection"],
        [11, "reverse-tunnel", 1, 2, "tls", 24011, 1, 1, "reverse"],
      );
      await insert(
        "forward_groups",
        ["id", "name", "groupType", "groupMode", "targetIp", "userId", "isEnabled"],
        [20, "authorized-group", "host", "port", "127.0.0.1", 1, 1],
      );
      await insert(
        "forward_group_members",
        ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"],
        [201, 20, "host", 1, 0, 1],
      );
      await insert("user_host_permissions", ["userId", "hostId"], [2, 1]);
      await insert("user_host_permissions", ["userId", "hostId"], [2, 2]);
      await insert("user_tunnel_permissions", ["userId", "tunnelId"], [2, 10]);
      await insert("user_tunnel_permissions", ["userId", "tunnelId"], [2, 11]);
      await insert("user_forward_group_permissions", ["userId", "forwardGroupId"], [2, 20]);

      await runtime.executeRaw(
        'DELETE FROM "user_host_permissions" WHERE "userId" = ? AND "hostId" = ?',
        [2, 1],
      );
      access.clearLinkAccessScopeCache();

      const baselineScope = await access.getLinkAccessScope({ id: 2, role: "user" });
      assert.equal(baselineScope?.tunnelIds.has(10), true);
      assert.equal(baselineScope?.tunnelIds.has(11), false, "reverse tunnel must be stripped from ordinary user scope");
      assert.equal(baselineScope?.useTunnelIds?.has(11), false, "reverse tunnel must not be usable by ordinary user");

      const revoked = { id: 100, userId: 2, hostId: 1, tunnelId: null, forwardGroupId: null, isEnabled: true };
      const allowedTunnel = { id: 101, userId: 2, hostId: 1, tunnelId: 10, forwardGroupId: null, isEnabled: true };
      const allowedGroup = { id: 102, userId: 2, hostId: 1, tunnelId: null, forwardGroupId: 20, isEnabled: true };
      const allowedHost = { id: 103, userId: 2, hostId: 2, tunnelId: null, forwardGroupId: null, isEnabled: true };
      const adminRule = { id: 104, userId: 1, hostId: 1, tunnelId: null, forwardGroupId: null, isEnabled: true };
      const gated = await access.gateForwardRulesForRuntime([
        revoked,
        allowedTunnel,
        allowedGroup,
        allowedHost,
        adminRule,
      ]);

      assert.equal(revoked.isEnabled, true, "the saved rule must not be mutated");
      assert.notStrictEqual(gated[0], revoked);
      assert.equal(gated[0].isEnabled, false);
      assert.equal(gated[0].resourceAccessDenied, true);
      assert.strictEqual(gated[1], allowedTunnel);
      assert.strictEqual(gated[2], allowedGroup);
      assert.strictEqual(gated[3], allowedHost);
      assert.strictEqual(gated[4], adminRule);
      assert.equal(gated.slice(1).some((rule) => rule.resourceAccessDenied), false);

      // Fail-closed DB error propagation (#20 / Round 2 #2): failures on core topology queries
      // (tunnel_exit_nodes, tunnel_hops, forward_group_members, tunnels, forward_groups) must throw
      // instead of caching partial scopes or failing open on reverse-tunnel restrictions.
      access.clearLinkAccessScopeCache();
      await runtime.executeRaw('DROP TABLE "tunnel_exit_nodes"');
      await assert.rejects(
        () => access.getLinkAccessScope({ id: 2, role: "user" }),
        /tunnel_exit_nodes|no such table/i,
      );
      access.clearLinkAccessScopeCache();
      await runtime.executeRaw('DROP TABLE "tunnel_hops"');
      await assert.rejects(
        () => access.getLinkAccessScope({ id: 2, role: "user" }),
        /tunnel_hops|no such table/i,
      );
      access.clearLinkAccessScopeCache();
      await runtime.executeRaw('ALTER TABLE "tunnels" DROP COLUMN "connectionDirection"');
      await assert.rejects(
        () => access.getLinkAccessScope({ id: 2, role: "user" }),
        /connectionDirection|no such column/i,
      );
      access.clearLinkAccessScopeCache();
      await runtime.executeRaw('DROP TABLE "forward_group_members"');
      await assert.rejects(
        () => access.getLinkAccessScope({ id: 2, role: "user" }),
        /forward_group_members|no such table/i,
      );
      access.clearLinkAccessScopeCache();
      await runtime.executeRaw('DROP INDEX IF EXISTS "idx_forward_groups_entryGroupId"');
      await runtime.executeRaw('ALTER TABLE "forward_groups" DROP COLUMN "entryGroupId"');
      await assert.rejects(
        () => access.getLinkAccessScope({ id: 2, role: "user" }),
        /entryGroupId|no such column/i,
      );
      access.clearLinkAccessScopeCache();
      await runtime.executeRaw('DROP TABLE "user_host_permissions"');
      await assert.rejects(
        () => access.gateForwardRulesForRuntime([allowedHost]),
        /user_host_permissions|no such table/i,
      );
      await runtime.closeDatabase();
      const { ENV } = await import(moduleUrl("server/env.ts"));
      ENV.databaseType = "mysql";
      ENV.dataDir = path.join(path.dirname(process.env.JUSTFORWARD_TEST_DB), "empty-data");
      access.clearLinkAccessScopeCache();
      await assert.rejects(
        () => access.getLinkAccessScope({ id: 2, role: "user" }),
        /Database not available/i,
      );
      await assert.rejects(
        () => access.gateForwardRulesForRuntime([allowedHost]),
        /Database not available/i,
      );
    } finally {
      await runtime.closeDatabase().catch(() => undefined);
    }
  `;

  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_TYPE: "sqlite",
        JUSTFORWARD_TEST_DB: databasePath,
        JUSTFORWARD_LOG_DIR: path.join(directory, "logs"),
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("shared tunnel status does not expose hosts outside the user's host scope", () => {
  const filtered = filterTunnelFieldsForUser({
    id: 10,
    entryHostId: 1,
    exitHostId: 2,
    certPem: "certificate",
    certKeyPem: "private-key",
    secret: "secret",
    entryHost: { id: 1, name: "visible", ip: "192.0.2.1", lastHeartbeat: 100 },
    exitHost: { id: 2, name: "hidden", ip: "192.0.2.2", lastHeartbeat: 200 },
    hopHostIds: [1, 2],
    hopConnectHosts: ["192.0.2.1", "192.0.2.2"],
    hopHosts: [
      { id: 1, name: "visible", ip: "192.0.2.1", portRangeStart: 10000, portRangeEnd: 20000, portAllowlist: "10000-20000", agentToken: "hop-secret-token" },
      { id: 2, name: "hidden", agentToken: "hidden-hop-token" },
    ],
    loadBalanceExits: [
      { hostId: 1, connectHost: "192.0.2.1", host: { id: 1, name: "visible-exit", ip: "192.0.2.1", portRangeStart: 12000, portRangeEnd: 13000, portAllowlist: "12000", agentToken: "exit-secret-token" } },
      { hostId: 3, connectHost: "192.0.2.3", host: { id: 3, name: "hidden-exit", agentToken: "hidden-exit-token" } },
    ],
    effectiveDialAddresses: [
      { hostId: 1, hostName: "visible-exit", address: "10.0.0.1", isPrivate: true, primary: true },
      { hostId: 2, hostName: "hidden", address: "10.99.0.2", isPrivate: true, primary: false },
      { hostId: 3, hostName: "hidden-exit", address: "192.0.2.3", isPrivate: false, primary: false },
    ],
    entryGroup: { id: 30, members: [{ id: 300, hostId: 2 }] },
    lastTestMessage: "TUNNEL_TEST_TARGET_INVALID target=hidden.example.test port=65432",
    latestLatencySeries: [{ seriesLabel: "hidden.example.test (host 2):65432", latencyMs: 42 }],
    availability: { status: "available", available: true, source: "hosts", message: "online" },
  }, scope) as any;

  assert.equal(filtered.entryHost.name, "visible");
  assert.equal(filtered.exitHost, null);
  assert.equal(filtered.entryHostId, 1);
  assert.equal(filtered.exitHostId, null);
  assert.equal(filtered.connectHost, null);
  assert.deepEqual(filtered.hopHostIds, [1]);
  assert.deepEqual(filtered.hopConnectHosts, ["192.0.2.1"]);
  assert.equal(filtered.hopHosts.length, 1);
  assert.equal(filtered.hopHosts[0].name, "visible");
  assert.equal(filtered.hopHosts[0].portRangeStart, 10000);
  assert.equal(filtered.hopHosts[0].portRangeEnd, 20000);
  assert.equal("agentToken" in filtered.hopHosts[0], false);
  assert.equal("portAllowlist" in filtered.hopHosts[0], false);
  assert.equal(filtered.loadBalanceExits.length, 1);
  assert.equal(filtered.loadBalanceExits[0].host.name, "visible-exit");
  assert.equal(filtered.loadBalanceExits[0].host.portRangeStart, 12000);
  assert.equal(filtered.loadBalanceExits[0].host.portRangeEnd, 13000);
  assert.equal("agentToken" in filtered.loadBalanceExits[0].host, false);
  assert.equal("portAllowlist" in filtered.loadBalanceExits[0].host, false);
  assert.deepEqual(filtered.effectiveDialAddresses, [
    { hostId: 1, hostName: "visible-exit", address: "10.0.0.1", isPrivate: true, primary: true },
  ]);
  assert.equal("entryGroup" in filtered, false);
  assert.equal("lastTestMessage" in filtered, false);
  assert.equal("latestLatencySeries" in filtered, false);
  assert.equal("certPem" in filtered, false);
  assert.equal("certKeyPem" in filtered, false);
  assert.equal("secret" in filtered, false);
  assert.equal(filtered.availability.status, "available");
  assert.equal(JSON.stringify(filtered).includes("hidden"), false);
  assert.equal(JSON.stringify(filtered).includes("secret-token"), false);
  assert.equal(JSON.stringify(filtered).includes("192.0.2.2"), false);
  assert.equal(JSON.stringify(filtered).includes("10.99.0.2"), false);
  assert.equal(JSON.stringify(filtered).includes("hidden.example.test"), false);
  assert.equal(JSON.stringify(filtered).includes('"lastHeartbeat":200'), false);
});

test("shared tunnel keeps its sanitized endpoint group for domain display", () => {
  const endpointScope: LinkAccessScope = {
    ...scope,
    groupIds: new Set([30]),
    groupHostIds: new Map([[30, new Set([2])]]),
  };
  const filtered = filterTunnelFieldsForUser({
    id: 10,
    entryGroupId: 30,
    entryGroup: {
      id: 30,
      name: "entry group",
      groupMode: "entry",
      domain: "entry.example.test",
      members: [
        {
          id: 301,
          groupId: 30,
          memberType: "host",
          hostId: 2,
          host: {
            id: 2,
            name: "visible",
            ddnsEnabled: true,
            ddnsDomain: "host.example.test",
            geoCountryCode: "HK",
            geoCountryName: "Hong Kong",
            geoRegion: "Kowloon",
            geoEmoji: "🇭🇰",
            portRangeStart: 10000,
            portRangeEnd: 20000,
            portAllowlist: "10000-20000",
            agentToken: "must-not-leak",
          },
        },
        { id: 302, groupId: 30, memberType: "host", hostId: 3, host: { id: 3, name: "hidden", ip: "192.0.2.3" } },
      ],
    },
  }, endpointScope) as any;

  assert.equal(filtered.entryGroup.domain, "entry.example.test");
  assert.deepEqual(filtered.entryGroup.members.map((member: any) => member.id), [301]);
  assert.equal(filtered.entryGroup.members[0].host.ddnsDomain, "host.example.test");
  assert.equal(filtered.entryGroup.members[0].host.geoCountryCode, "HK");
  assert.equal(filtered.entryGroup.members[0].host.geoRegion, "Kowloon");
  assert.equal(filtered.entryGroup.members[0].host.portRangeStart, 10000);
  assert.equal(filtered.entryGroup.members[0].host.portRangeEnd, 20000);
  assert.equal(JSON.stringify(filtered.entryGroup).includes("hidden"), false);
  assert.equal(JSON.stringify(filtered.entryGroup).includes("portAllowlist"), false);
  assert.equal(JSON.stringify(filtered.entryGroup).includes("must-not-leak"), false);
});

test("shared group keeps an accurate summary while removing unauthorized members", () => {
  const availability = publicLinkAvailabilitySummary({
    status: "degraded",
    available: true,
    source: "hosts",
    message: "partially online",
    usableHostIds: new Set([1, 2]),
    usableMemberIds: new Set([101, 102, 103]),
  }, [101, 103]);
  const [filtered] = filterForwardGroupFieldsForUse([{
    id: 20,
    name: "shared",
    groupMode: "failover",
    rateLimitMbps: 200,
    portRangeStart: 12000,
    portRangeEnd: 12100,
    availability,
    members: [
      { id: 101, memberType: "host", hostId: 1, host: { id: 1, name: "visible", ip: "192.0.2.1", portRangeStart: 10000, portRangeEnd: 20000, agentToken: "secret-tok" } },
      { id: 102, memberType: "host", hostId: 2, host: { id: 2, name: "hidden", ip: "192.0.2.2", portRangeStart: 30000, portRangeEnd: 30100 } },
      { id: 103, memberType: "tunnel", tunnelId: 10, host: { id: 2, name: "hidden-entry", ip: "192.0.2.2" } },
      { id: 104, memberType: "tunnel", tunnelId: 11, host: { id: 1, name: "visible-but-member-hidden" } },
    ],
  }], scope) as any[];

  assert.deepEqual(filtered.members.map((member: any) => member.id), [101, 103]);
  assert.equal(filtered.rateLimitMbps, 200);
  assert.equal(filtered.portRangeStart, 12000);
  assert.equal(filtered.portRangeEnd, 12100);
  assert.equal(filtered.members[0].host.name, "visible");
  assert.equal(filtered.members[0].host.portRangeStart, 10000);
  assert.equal(filtered.members[0].host.portRangeEnd, 20000);
  assert.equal("agentToken" in filtered.members[0].host, false);
  assert.equal(filtered.members[1].host, null);
  assert.equal(filtered.members[1].connectHost, null);
  assert.equal(filtered.members[1].entryAddress, null);
  assert.deepEqual(filtered.availability.usableMemberIds, [101, 103]);
  assert.equal(filtered.availability.status, "degraded");
});

test("filterForwardGroupFieldsForUse scopes ruleRuntimeStatuses and aggregate counts to the calling user", () => {
  const sharedGroup = {
    id: 20,
    name: "shared-port",
    groupMode: "port",
    isEnabled: true,
    templateRuleCount: 2,
    runtimeStatus: "degraded",
    runtimeExpectedRuleCount: 4,
    runtimeConfiguredRuleCount: 4,
    runtimeRunningRuleCount: 2,
    runtimeFailedRuleCount: 2,
    ruleRuntimeStatuses: [
      { templateRuleId: 100, userId: 2, status: "running", expectedRuleCount: 2, configuredRuleCount: 2, runningRuleCount: 2, failedRuleCount: 0 },
      { templateRuleId: 200, userId: 3, status: "pending", expectedRuleCount: 2, configuredRuleCount: 2, runningRuleCount: 0, failedRuleCount: 2 },
    ],
    members: [],
  };

  const [forUser2] = filterForwardGroupFieldsForUse([sharedGroup], scope, 2) as any[];
  assert.equal(forUser2.templateRuleCount, 1);
  assert.equal(forUser2.runtimeStatus, "running");
  assert.equal(forUser2.runtimeExpectedRuleCount, 2);
  assert.equal(forUser2.runtimeRunningRuleCount, 2);
  assert.equal(forUser2.runtimeFailedRuleCount, 0);
  assert.deepEqual(forUser2.ruleRuntimeStatuses, [
    { templateRuleId: 100, status: "running", expectedRuleCount: 2, configuredRuleCount: 2, runningRuleCount: 2, failedRuleCount: 0 },
  ]);

  const [forUser3] = filterForwardGroupFieldsForUse([sharedGroup], scope, 3) as any[];
  assert.equal(forUser3.templateRuleCount, 1);
  assert.equal(forUser3.runtimeStatus, "pending");
  assert.equal(forUser3.runtimeFailedRuleCount, 2);
  assert.deepEqual(forUser3.ruleRuntimeStatuses.map((s: any) => s.templateRuleId), [200]);

  const [withoutCaller] = filterForwardGroupFieldsForUse([sharedGroup], scope) as any[];
  assert.equal(withoutCaller.templateRuleCount, 0);
  assert.equal(withoutCaller.runtimeStatus, "idle");
  assert.equal(withoutCaller.runtimeFailedRuleCount, 0);
  assert.deepEqual(withoutCaller.ruleRuntimeStatuses, []);
});
