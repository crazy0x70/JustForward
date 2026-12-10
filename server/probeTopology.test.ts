import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { forwardGroupProbeTopologyKey, tunnelProbeTopologyKey } from "./probeTopology";

test("tunnel probe topology ignores runtime timestamps and status", () => {
  const base = {
    id: 1,
    isEnabled: true,
    mode: "justforward",
    entryHostId: 10,
    exitHostId: 20,
    listenPort: 3000,
    updatedAt: new Date(1),
    isRunning: false,
  };
  const first = tunnelProbeTopologyKey(base);
  const second = tunnelProbeTopologyKey({ ...base, updatedAt: new Date(999999), isRunning: true, lastLatencyMs: 20 });
  assert.equal(first, second);
  assert.notEqual(first, tunnelProbeTopologyKey({ ...base, listenPort: 3001 }));
});

test("tunnel probe topology follows the active exit strategy", () => {
  const base = {
    id: 2,
    isEnabled: true,
    mode: "justforward",
    entryHostId: 10,
    exitHostId: 20,
    listenPort: 3000,
    loadBalanceEnabled: true,
  };
  const exitNodes = [{ id: 1, hostId: 21, listenPort: 3001, isEnabled: true }];
  const disabled = tunnelProbeTopologyKey({ ...base, loadBalanceStrategy: "none" }, [], exitNodes);
  assert.equal(
    disabled,
    tunnelProbeTopologyKey({ ...base, loadBalanceStrategy: "none" }, [], [{ ...exitNodes[0], listenPort: 3999 }]),
  );
  assert.notEqual(
    disabled,
    tunnelProbeTopologyKey({ ...base, loadBalanceStrategy: "round_robin" }, [], exitNodes),
  );
});

test("tunnel probe topology distinguishes public vs private networkType and treats unset as public", () => {
  const base = {
    id: 3,
    isEnabled: true,
    mode: "justforward",
    entryHostId: 10,
    exitHostId: 20,
    listenPort: 3000,
  };
  const unsetKey = tunnelProbeTopologyKey(base);
  const publicKey = tunnelProbeTopologyKey({ ...base, networkType: "public" });
  const privateKey = tunnelProbeTopologyKey({ ...base, networkType: "private" });
  assert.equal(unsetKey, publicKey);
  assert.notEqual(publicKey, privateKey);
});

test("forward-chain topology is stable across probe ordering and changes with a target", () => {
  const probes = [
    { fromHostId: 1, hopIndex: 0, hopCount: 2, targetIp: "a.example", targetPort: 1000, method: "tcp" },
    { fromHostId: 2, hopIndex: 1, hopCount: 2, targetIp: "b.example", targetPort: 1000, method: "tcp" },
  ];
  const first = forwardGroupProbeTopologyKey(9, probes);
  assert.equal(first, forwardGroupProbeTopologyKey(9, [...probes].reverse()));
  assert.notEqual(first, forwardGroupProbeTopologyKey(9, [{ ...probes[0], targetPort: 1001 }, probes[1]]));
});

test("heartbeat probe repositories batch chain, China-health, and tunnel topology", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-heartbeat-probes-"));
  const databasePath = path.join(directory, "probes.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await schema.ensureDatabaseSchema();

    try {
      const groups = await import(moduleUrl("server/repositories/forwardGroupRepository.ts"));
      const tunnels = await import(moduleUrl("server/repositories/tunnelRepository.ts"));
      const q = (name) => '"' + name + '"';
      const insert = async (table, columns, values) => {
        await runtime.executeRaw(
          "INSERT INTO " + q(table) + " (" + columns.map(q).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
          values,
        );
      };

      await insert("hosts", ["id", "name", "ip", "entryIp", "tunnelEntryIp", "userId"], [1, "entry", "198.51.100.1", "entry.example.test", null, 1]);
      await insert("hosts", ["id", "name", "ip", "entryIp", "tunnelEntryIp", "userId"], [2, "first", "198.51.100.2", "public-2.example.test", "10.0.0.2", 1]);
      await insert("hosts", ["id", "name", "ip", "entryIp", "tunnelEntryIp", "userId"], [3, "last", "198.51.100.3", "edge-3.example.test", null, 1]);
      await insert("hosts", ["id", "name", "ip", "entryIp", "tunnelEntryIp", "userId"], [4, "exit", "198.51.100.4", null, null, 1]);
      await insert("hosts", ["id", "name", "ip", "entryIp", "tunnelEntryIp", "userId"], [5, "disabled", "198.51.100.5", null, null, 1]);

      const addGroup = (values) => insert(
        "forward_groups",
        ["id", "name", "groupType", "groupMode", "entryGroupId", "targetIp", "userId", "isEnabled", "chinaHealthCheckEnabled", "chinaHealthCheckTarget"],
        values,
      );
      await addGroup([10, "entry group", "host", "entry", null, "0.0.0.0", 1, 1, 1, "entry-health.example.test:81"]);
      await addGroup([20, "external chain", "host", "chain", 10, "0.0.0.0", 1, 1, 0, null]);
      await addGroup([21, "direct chain", "host", "chain", null, "0.0.0.0", 1, 1, 0, null]);
      await addGroup([22, "disabled chain", "host", "chain", null, "0.0.0.0", 1, 0, 0, null]);
      await addGroup([23, "tcp templated chain", "host", "chain", null, "203.0.113.23", 1, 1, 0, null]);
      await addGroup([24, "udp templated chain", "host", "chain", null, "203.0.113.24", 1, 1, 0, null]);
      await addGroup([25, "disabled-template-only chain", "host", "chain", null, "203.0.113.25", 1, 1, 0, null]);
      await addGroup([26, "mixed-template chain", "host", "chain", null, "203.0.113.26", 1, 1, 0, null]);
      await addGroup([30, "health group", "tunnel", "failover", null, "0.0.0.0", 1, 1, 1, "health.example.test:82"]);
      await addGroup([31, "disabled health", "host", "failover", null, "0.0.0.0", 1, 0, 1, "disabled.example.test:83"]);

      const addHostMember = (id, groupId, hostId, priority, isEnabled = 1, connectHost = null) => insert(
        "forward_group_members",
        ["id", "groupId", "memberType", "hostId", "connectHost", "priority", "isEnabled"],
        [id, groupId, "host", hostId, connectHost, priority, isEnabled],
      );
      await addHostMember(101, 10, 1, 0);
      await addHostMember(102, 10, 5, 1, 0);
      await addHostMember(201, 20, 2, 0, 1, "10.0.0.2");
      await addHostMember(202, 20, 3, 1);
      await addHostMember(203, 20, 4, 2, 0);
      await addHostMember(211, 21, 1, 0);
      await addHostMember(212, 21, 2, 1, 1, "10.0.0.2");
      await addHostMember(213, 21, 3, 2, 0);
      await addHostMember(221, 22, 1, 0);
      await addHostMember(222, 22, 2, 1);
      await addHostMember(231, 23, 1, 0);
      await addHostMember(232, 23, 2, 1, 1, "10.0.0.2");
      await addHostMember(241, 24, 1, 0);
      await addHostMember(242, 24, 2, 1, 1, "10.0.0.2");
      await addHostMember(251, 25, 1, 0);
      await addHostMember(252, 25, 2, 1, 1, "10.0.0.2");
      await addHostMember(261, 26, 1, 0);
      await addHostMember(262, 26, 2, 1, 1, "10.0.0.2");
      await addHostMember(301, 30, 1, 0);
      await addHostMember(303, 30, 5, 2, 0);
      await addHostMember(311, 31, 1, 0);

      await insert(
        "tunnels",
        ["id", "name", "entryHostId", "exitHostId", "mode", "listenPort", "userId", "isEnabled"],
        [400, "health tunnel", 1, 4, "justforward", 24000, 1, 1],
      );
      await insert(
        "forward_group_members",
        ["id", "groupId", "memberType", "tunnelId", "priority", "isEnabled"],
        [302, 30, "tunnel", 400, 1, 1],
      );
      await insert("tunnel_hops", ["id", "tunnelId", "seq", "hostId", "listenPort"], [4012, 400, 2, 4, 24002]);
      await insert("tunnel_hops", ["id", "tunnelId", "seq", "hostId", "listenPort"], [4010, 400, 0, 1, 24000]);
      await insert("tunnel_hops", ["id", "tunnelId", "seq", "hostId", "listenPort"], [4011, 400, 1, 2, 24001]);

      // Templated TCP and UDP chains with child listener ports
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete"],
        [500, 1, 1, "tcp-chain-tpl", 23, 1, "gost", "tcp", 19300, "203.0.113.23", 443, 1, 0],
      );
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete"],
        [501, 1, 2, "tcp-chain-hop2", 23, 500, 232, 0, "gost", "tcp", 19301, "203.0.113.23", 443, 1, 0],
      );
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete"],
        [510, 1, 1, "udp-chain-tpl", 24, 1, "realm", "udp", 19400, "203.0.113.24", 51820, 1, 0],
      );
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete"],
        [511, 1, 2, "udp-chain-hop2", 24, 510, 242, 0, "realm", "udp", 19402, "203.0.113.24", 51820, 1, 0],
      );
      // Chain 25: only template rule is disabled -> must fall back to connect:0 instead of probing stopped TCP port
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete", "createdAt"],
        [520, 1, 1, "disabled-only-tpl", 25, 1, "gost", "tcp", 19500, "203.0.113.25", 443, 0, 0, 1000],
      );
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete", "createdAt"],
        [521, 1, 2, "disabled-only-hop2", 25, 520, 252, 0, "gost", "tcp", 19501, "203.0.113.25", 443, 0, 0, 1000],
      );
      // Chain 26: newer disabled TCP template + older enabled TCP template -> must select enabled template and its enabled child listenerPort
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete", "createdAt"],
        [530, 1, 1, "older-enabled-tpl", 26, 1, "gost", "tcp", 19600, "203.0.113.26", 443, 1, 0, 1000],
      );
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete", "createdAt"],
        [531, 1, 2, "older-enabled-hop2", 26, 530, 262, 0, "gost", "tcp", 19601, "203.0.113.26", 443, 1, 0, 1000],
      );
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete", "createdAt"],
        [532, 1, 2, "newer-disabled-hop2-dup", 26, 530, 262, 0, "gost", "tcp", 19699, "203.0.113.26", 443, 0, 0, 2000],
      );
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete", "createdAt"],
        [533, 1, 1, "newer-disabled-tpl", 26, 1, "gost", "tcp", 19700, "203.0.113.26", 443, 0, 0, 2000],
      );
      await insert(
        "forward_rules",
        ["id", "userId", "hostId", "name", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "forwardType", "protocol", "sourcePort", "targetIp", "targetPort", "isEnabled", "pendingDelete", "createdAt"],
        [534, 1, 2, "newer-disabled-tpl-hop2", 26, 533, 262, 0, "gost", "tcp", 19701, "203.0.113.26", 443, 0, 0, 2000],
      );

      const snapshot = await groups.getForwardGroupProbeTopologyForHost(1);
      assert.deepEqual(snapshot.chainGroups.map((group) => group.groupId).sort((a, b) => a - b), [20, 21, 23, 24, 25, 26]);
      const topoMod = await import(moduleUrl("server/probeTopology.ts"));
      for (const chain of snapshot.chainGroups) {
        const direct = await groups.getForwardGroupChainProbes(chain.groupId);
        assert.deepEqual(chain.probes, direct);
        assert.equal(
          topoMod.forwardGroupProbeTopologyKey(chain.groupId, chain.probes),
          topoMod.forwardGroupProbeTopologyKey(chain.groupId, direct),
        );
      }
      const externalChain = snapshot.chainGroups.find((group) => group.groupId === 20);
      assert.equal(externalChain.probes[0].fromHostId, 1);
      assert.equal(externalChain.probes[0].targetIp, "10.0.0.2", "stored private connectHost should win over the public ingress address");
      assert.equal(externalChain.probes[0].method, "connect", "empty chain without template emits connect");
      assert.equal(externalChain.probes[0].targetPort, 0);
      assert.equal(externalChain.probes[1].targetIp, "edge-3.example.test");
      assert.equal(externalChain.probes[1].method, "connect");
      assert.equal(externalChain.probes[1].targetPort, 0);
      assert.equal(externalChain.probes.length, 2, "disabled chain members must not create probes");

      // Explicit tcp method on a portless external chain downgrades portless hops to connect:0 instead of dropping them
      const downgradedPortless = await groups.getForwardGroupChainProbes(20, { method: "tcp" });
      assert.equal(downgradedPortless.length, 2);
      assert.ok(downgradedPortless.every((probe) => probe.method === "connect" && probe.targetPort === 0));

      // Chains with templates emit tcp/connect with resolved child listenerPort
      const tcpChain = snapshot.chainGroups.find((group) => group.groupId === 23);
      assert.equal(tcpChain.probes.length, 1);
      assert.equal(tcpChain.probes[0].method, "tcp");
      assert.equal(tcpChain.probes[0].targetPort, 19301);
      const udpChain = snapshot.chainGroups.find((group) => group.groupId === 24);
      assert.equal(udpChain.probes.length, 1);
      assert.equal(udpChain.probes[0].method, "connect");
      assert.equal(udpChain.probes[0].targetPort, 19402);

      // Disabled-only template falls back to connect:0 rather than probing a stopped TCP listener
      const disabledOnlyChain = snapshot.chainGroups.find((group) => group.groupId === 25);
      assert.equal(disabledOnlyChain.probes.length, 1);
      assert.equal(disabledOnlyChain.probes[0].method, "connect");
      assert.equal(disabledOnlyChain.probes[0].targetPort, 0);

      // Newer disabled template + newer disabled child are skipped in favor of older enabled template + enabled child
      const mixedTemplateChain = snapshot.chainGroups.find((group) => group.groupId === 26);
      assert.equal(mixedTemplateChain.probes.length, 1);
      assert.equal(mixedTemplateChain.probes[0].method, "tcp");
      assert.equal(mixedTemplateChain.probes[0].targetPort, 19601);

      const legacyChinaProbes = await groups.getForwardGroupChinaHealthProbesForHost(1);
      assert.deepEqual(snapshot.chinaHealthProbes, legacyChinaProbes);
      assert.deepEqual(snapshot.chinaHealthProbes.map((probe) => probe.memberId).sort((a, b) => a - b), [101, 301, 302]);
      assert.equal(snapshot.chinaHealthProbes.find((probe) => probe.memberId === 302).fromHostId, 1, "tunnel members should probe from the tunnel entry host");

      const hops = await tunnels.getTunnelHopsByTunnelIds([400, 0, 400, 999]);
      assert.deepEqual(hops.map((hop) => [Number(hop.tunnelId), Number(hop.seq)]), [[400, 0], [400, 1], [400, 2]]);
      assert.deepEqual(await tunnels.getTunnelHopsByTunnelIds([]), []);
    } finally {
      await runtime.closeDatabase();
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
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
