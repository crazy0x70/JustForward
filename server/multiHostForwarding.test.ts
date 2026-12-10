import assert from "node:assert/strict";
import test from "node:test";
import { buildLinkAvailabilityIndex } from "../client/src/lib/linkAvailability";
import { getTunnelCardRouteSummary, getTunnelEntryNames, getTunnelExitNames } from "../client/src/lib/tunnelDisplay";
import { formatTunnelProtocolShort } from "../shared/forwardTypes";
import { expandLinkAccessScope, filterTunnelFieldsForUser } from "./linkAccessView";
import { formatRealmBalance, renderRealmTunnelExitToml } from "./realmTunnelProtocol";

test("multi-entry internal tunnel group without DDNS domain is available and preserves display names", () => {
  const hosts = [
    { id: 1, name: "entry-a", isOnline: true, ipv4: "198.51.100.1" },
    { id: 2, name: "entry-b", isOnline: true, ipv4: "198.51.100.2" },
    { id: 3, name: "exit-a", isOnline: true, ipv4: "203.0.113.1" },
    { id: 4, name: "exit-b", isOnline: false, ipv4: "203.0.113.2" },
  ];
  const tunnel = {
    id: 10,
    name: "multi-hop-tunnel",
    mode: "realm_tls",
    isEnabled: true,
    entryHostId: 1,
    exitHostId: 3,
    entryGroupId: 99,
    loadBalanceEnabled: true,
    loadBalanceStrategy: "round_robin",
    entryHostIds: [1, 2],
    entryHosts: [hosts[0], hosts[1]],
    exitHostIds: [3, 4],
    exitHosts: [hosts[2], hosts[3]],
    loadBalanceExits: [{ id: 1, hostId: 4, listenPort: 20001, isEnabled: true, host: hosts[3] }],
    entryGroup: {
      id: 99,
      name: "__tunnel_entry_10",
      groupMode: "entry",
      domain: "",
      isEnabled: true,
      members: [
        { id: 101, groupId: 99, memberType: "host", hostId: 1, priority: 0, isEnabled: true, host: hosts[0] },
        { id: 102, groupId: 99, memberType: "host", hostId: 2, priority: 1, isEnabled: true, host: hosts[1] },
      ],
    },
  };

  const index = buildLinkAvailabilityIndex({ hosts, tunnels: [tunnel], groups: [] });
  const availability = index.tunnelAvailabilityById.get(10);
  assert.ok(availability);
  assert.equal(availability.available, true);
  assert.equal(availability.status, "degraded"); // exit-b offline, exit-a online

  assert.deepEqual(getTunnelEntryNames(tunnel, hosts), ["entry-a", "entry-b"]);
  assert.deepEqual(getTunnelExitNames(tunnel, hosts), ["exit-a", "exit-b"]);
  assert.match(getTunnelCardRouteSummary(tunnel, hosts), /2.*→.*2/);
  assert.equal(formatTunnelProtocolShort("realm_tls"), "TLS");
  assert.equal(formatTunnelProtocolShort("mtls"), "MTLS");
});

test("filterTunnelFieldsForUser preserves authorized multi-entry hosts and strips secrets", () => {
  const scope = expandLinkAccessScope({
    tunnelIds: [10],
    tunnels: [{ id: 10, entryHostId: 1, exitHostId: 3, entryGroupId: 99 }],
    groups: [{ id: 99, entryGroupId: null }],
    members: [
      { groupId: 99, memberType: "host", hostId: 1, isEnabled: true },
      { groupId: 99, memberType: "host", hostId: 2, isEnabled: true },
    ],
    tunnelExitNodes: [{ tunnelId: 10, hostId: 4, isEnabled: true }],
  });

  const filtered = filterTunnelFieldsForUser({
    id: 10,
    entryHostId: 1,
    exitHostId: 3,
    entryGroupId: 99,
    secret: "top-secret",
    certKeyPem: "private-key",
    entryHostIds: [1, 2, 999],
    entryHosts: [
      { id: 1, name: "entry-a", ipv4: "198.51.100.1", agentToken: "leak-1" },
      { id: 2, name: "entry-b", ipv4: "198.51.100.2", agentToken: "leak-2" },
      { id: 999, name: "unauthorized", ipv4: "10.0.0.1" },
    ],
    exitHostIds: [3, 4, 888],
    exitHosts: [
      { id: 3, name: "exit-a", ipv4: "203.0.113.1", agentToken: "leak-3" },
      { id: 4, name: "exit-b", ipv4: "203.0.113.2", agentToken: "leak-4" },
      { id: 888, name: "unauthorized-exit", ipv4: "10.0.0.2" },
    ],
  }, scope);

  assert.equal("secret" in filtered, false);
  assert.equal("certKeyPem" in filtered, false);
  assert.deepEqual(filtered.entryHostIds, [1, 2]);
  assert.deepEqual(filtered.exitHostIds, [3, 4]);
  assert.equal(filtered.entryHosts?.length, 2);
  assert.equal("agentToken" in (filtered.entryHosts?.[0] || {}), false);
  assert.equal(filtered.exitHosts?.length, 2);
  assert.equal("agentToken" in (filtered.exitHosts?.[1] || {}), false);
});

test("formatRealmBalance and renderRealmTunnelExitToml generate valid Realm 2.9.6 multi-target config", () => {
  assert.equal(formatRealmBalance("round_robin", 3), "roundrobin: 1, 1, 1");
  assert.equal(formatRealmBalance("ip_hash", 2), "iphash: 1, 1");
  assert.equal(formatRealmBalance("fallback", 2), "ha: 1, 1");
  assert.equal(formatRealmBalance("round_robin", 1), "");

  const toml = renderRealmTunnelExitToml([
    {
      listenPort: 23001,
      remoteAddr: "192.168.1.1:3000",
      extraRemotes: ["example.com:8000"],
      balance: formatRealmBalance("ip_hash", 2),
      listenTransport: "tls;servername=www.bing.com",
      useUdp: false,
    },
  ]);
  assert.match(toml, /tcp_timeout = 5/);
  assert.match(toml, /listen = "\[::0\]:23001"/);
  assert.match(toml, /remote = "192\.168\.1\.1:3000"/);
  assert.match(toml, /extra_remotes = \["example\.com:8000"\]/);
  assert.match(toml, /balance = "iphash: 1, 1"/);
  assert.match(toml, /failover = true/);
});
