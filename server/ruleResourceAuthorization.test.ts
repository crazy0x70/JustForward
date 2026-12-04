import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("revoked resource grants stop owned rules without hiding or deleting them", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-rule-resource-auth-"));
  const databasePath = path.join(directory, "resource-auth.db");
  const script = String.raw`
    import assert from "node:assert/strict";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const moduleUrl = (file) => pathToFileURL(path.join(process.cwd(), file)).href;
    const runtime = await import(moduleUrl("server/dbRuntime.ts"));
    const schema = await import(moduleUrl("server/dbSchema.ts"));
    const ruleRepository = await import(moduleUrl("server/repositories/forwardRuleRepository.ts"));
    const linkAccess = await import(moduleUrl("server/linkAccessView.ts"));
    const { usersRouter } = await import(moduleUrl("server/routers/users.ts"));
    const { rulesRouter } = await import(moduleUrl("server/routers/rules.ts"));
    const { RULE_RESOURCE_AUTHORIZATION_REVOKED_REASON } = await import(moduleUrl("server/ruleResourceAuthorization.ts"));
    const q = (name) => '"' + name + '"';
    const insert = async (table, columns, values) => {
      await runtime.executeRaw(
        "INSERT INTO " + q(table) + " (" + columns.map(q).join(", ") + ") VALUES (" + values.map(() => "?").join(", ") + ")",
        values,
      );
    };
    const context = (user) => ({
      req: { headers: {} },
      res: { clearCookie() {} },
      user,
      authSession: null,
      authFailureReason: null,
    });
    const state = async (id) => {
      const [row] = await runtime.queryRaw(
        'SELECT "name", "hostId", "tunnelId", "forwardGroupId", "isEnabled", "isRunning", "pendingDelete", "protocolBlockReason" FROM "forward_rules" WHERE "id" = ?',
        [id],
      );
      return row;
    };

    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const now = Math.floor(Date.now() / 1000);

      await insert("users", ["id", "username", "password", "role", "canAddRules", "manualCanAddRules", "accountEnabled"], [1, "admin", "x", "admin", 1, 1, 1]);
      await insert("users", ["id", "username", "password", "role", "canAddRules", "manualCanAddRules", "accountEnabled"], [2, "member", "x", "user", 1, 1, 1]);
      await insert("users", ["id", "username", "password", "role", "canAddRules", "manualCanAddRules", "accountEnabled"], [3, "other", "x", "user", 1, 1, 1]);

      for (const [id, name, ownerId] of [
        [1, "manual-entry", 1],
        [2, "replacement-entry", 1],
        [3, "ungranted-entry", 1],
        [5, "owned-entry", 2],
      ]) {
        await insert(
          "hosts",
          ["id", "name", "ip", "ipv4", "userId", "isOnline", "lastHeartbeat", "portRangeStart", "portRangeEnd"],
          [id, name, "198.51.100." + id, "198.51.100." + id, ownerId, 1, now, 10000, 30000],
        );
      }
      await insert(
        "tunnels",
        ["id", "name", "entryHostId", "exitHostId", "mode", "listenPort", "userId", "isEnabled"],
        [10, "manual-tunnel", 1, 2, "tls", 24010, 1, 1],
      );
      for (const [id, name, hostId] of [
        [20, "manual-port-forward", 1],
        [21, "replacement-port-forward", 2],
      ]) {
        await insert(
          "forward_groups",
          ["id", "name", "groupType", "groupMode", "domain", "recordType", "targetIp", "userId", "isEnabled"],
          [id, name, "host", "port", "", "A", "0.0.0.0", 1, 1],
        );
        await insert(
          "forward_group_members",
          ["id", "groupId", "memberType", "hostId", "priority", "isEnabled"],
          [200 + id, id, "host", hostId, 0, 1],
        );
      }

      await insert("user_host_permissions", ["userId", "hostId"], [2, 1]);
      await insert("user_tunnel_permissions", ["userId", "tunnelId"], [2, 10]);
      await insert("user_forward_group_permissions", ["userId", "forwardGroupId"], [2, 20]);

      const directColumns = ["id", "hostId", "name", "forwardType", "protocol", "tunnelId", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning"];
      await insert("forward_rules", directColumns, [100, 1, "manual-host-rule", "iptables", "tcp", null, 11100, "203.0.113.10", 80, 2, 1, 1]);
      await insert("forward_rules", directColumns, [101, 1, "manual-tunnel-rule", "gost", "tcp", 10, 11200, "203.0.113.11", 80, 2, 1, 1]);
      await insert("forward_rules", directColumns, [106, 5, "owned-host-rule", "iptables", "tcp", null, 11600, "203.0.113.16", 80, 2, 1, 1]);
      await insert("forward_rules", directColumns, [107, 1, "other-user-rule", "iptables", "tcp", null, 11700, "203.0.113.17", 80, 3, 1, 1]);
      await insert(
        "forward_rules",
        ["id", "hostId", "name", "forwardType", "protocol", "forwardGroupId", "isForwardGroupTemplate", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning"],
        [102, 1, "manual-group-rule", "iptables", "tcp", 20, 1, 11300, "203.0.113.12", 80, 2, 1, 0],
      );
      await insert(
        "forward_rules",
        ["id", "hostId", "name", "forwardType", "protocol", "forwardGroupId", "forwardGroupRuleId", "forwardGroupMemberId", "isForwardGroupTemplate", "sourcePort", "targetIp", "targetPort", "userId", "isEnabled", "isRunning"],
        [103, 1, "managed-child", "iptables", "tcp", 20, 102, 220, 0, 11300, "203.0.113.12", 80, 2, 1, 1],
      );
      const syncRuleIds = (await ruleRepository.getForwardRulesForUserSync(2)).map((rule) => Number(rule.id));
      assert.ok(syncRuleIds.includes(103), "user runtime refresh must include managed group children");
      assert.equal(syncRuleIds.includes(102), false, "user runtime refresh must not treat the visible template as a listener");

      const admin = { id: 1, username: "admin", role: "admin", accountEnabled: true };
      const member = { id: 2, username: "member", role: "user", accountEnabled: true, allowedForwardTypes: null };
      const adminUsers = usersRouter.createCaller(context(admin));
      const memberRules = rulesRouter.createCaller(context(member));

      await adminUsers.setHostPermissions({ userId: 2, hostIds: [] });
      assert.equal(Number((await state(100)).isEnabled), 0);
      assert.equal((await state(100)).protocolBlockReason, RULE_RESOURCE_AUTHORIZATION_REVOKED_REASON);
      assert.equal(Number((await state(101)).isEnabled), 1, "tunnel grant must not depend on a separate host grant");
      assert.equal(Number((await state(102)).isEnabled), 1, "group grant must cover its own topology");
      assert.equal(Number((await state(106)).isEnabled), 1, "user-owned resource must remain usable");
      assert.equal(Number((await state(107)).isEnabled), 1, "another user's rule must not be changed");

      await adminUsers.setTunnelPermissions({ userId: 2, tunnelIds: [] });
      assert.equal(Number((await state(101)).isEnabled), 0);
      assert.equal((await state(101)).protocolBlockReason, RULE_RESOURCE_AUTHORIZATION_REVOKED_REASON);

      await adminUsers.setForwardGroupPermissions({ userId: 2, forwardGroupIds: [] });
      assert.equal(Number((await state(102)).isEnabled), 0);
      assert.equal((await state(102)).protocolBlockReason, RULE_RESOURCE_AUTHORIZATION_REVOKED_REASON);
      assert.equal(Number((await state(103)).isEnabled), 0, "managed child must stop with its revoked template");

      const visibleIds = (await memberRules.list()).map((rule) => Number(rule.id));
      assert.ok(visibleIds.includes(100));
      assert.ok(visibleIds.includes(101));
      assert.ok(visibleIds.includes(102));
      assert.ok(!visibleIds.includes(103));
      assert.equal(Number((await memberRules.getById({ id: 102 }))?.id), 102);
      assert.equal(await memberRules.getById({ id: 103 }), null);

      await assert.rejects(() => memberRules.toggle({ id: 100, isEnabled: true }), /权限|授权/);
      await assert.rejects(() => memberRules.toggle({ id: 101, isEnabled: true }), /无权使用该隧道/);
      await assert.rejects(() => memberRules.toggle({ id: 102, isEnabled: true }), /无权.*转发/);

      await adminUsers.setHostPermissions({ userId: 2, hostIds: [2] });
      await memberRules.update({ id: 100, hostId: 2, forwardType: "iptables", tunnelId: null, forwardGroupId: null, isEnabled: true });
      await memberRules.update({ id: 101, hostId: 2, forwardType: "iptables", tunnelId: null, forwardGroupId: null, isEnabled: true });
      assert.equal(Number((await state(100)).hostId), 2);
      assert.equal(Number((await state(100)).isEnabled), 1);
      assert.equal((await state(100)).protocolBlockReason, null);
      assert.equal(Number((await state(101)).tunnelId || 0), 0);
      assert.equal(Number((await state(101)).isEnabled), 1);
      assert.equal((await state(101)).protocolBlockReason, null);

      await adminUsers.setForwardGroupPermissions({ userId: 2, forwardGroupIds: [21] });
      const restrictedMemberRules = rulesRouter.createCaller(context({ ...member, allowedForwardTypes: "gost" }));
      await assert.rejects(
        () => restrictedMemberRules.update({ id: 102, forwardGroupId: null, hostId: 3, forwardType: "iptables", tunnelId: null, isEnabled: true }),
        /没有使用 iptables 转发方式的权限/,
      );
      await restrictedMemberRules.update({
        id: 100,
        name: "manual-host-rule-renamed",
        hostId: 2,
        forwardType: "iptables",
        tunnelId: null,
        forwardGroupId: null,
      });
      assert.equal((await state(100)).name, "manual-host-rule-renamed", "an unchanged full-form route must not block an unrelated edit");
      await assert.rejects(
        () => restrictedMemberRules.update({ id: 100, hostId: 3, forwardType: "iptables", tunnelId: null, forwardGroupId: null }),
        /没有使用 iptables 转发方式的权限/,
      );
      await assert.rejects(
        () => restrictedMemberRules.update({ id: 100, forwardGroupId: 21, forwardType: "iptables", isEnabled: true }),
        /没有使用 iptables 转发方式的权限/,
      );
      await assert.rejects(
        () => restrictedMemberRules.create({
          name: "restricted-group-create",
          forwardGroupId: 21,
          forwardType: "gost",
          protocol: "tcp",
          sourcePort: 12200,
          targetIp: "1.1.1.1",
          targetPort: 80,
        }),
        /没有使用 iptables 转发方式的权限/,
      );
      await assert.rejects(
        () => memberRules.update({ id: 102, forwardGroupId: null, hostId: 3, forwardType: "iptables", tunnelId: null, isEnabled: true }),
        /权限|授权/,
      );
      await assert.rejects(
        () => restrictedMemberRules.update({ id: 102, forwardGroupId: 21, forwardType: "iptables", isEnabled: true }),
        /没有使用 iptables 转发方式的权限/,
      );
      await memberRules.update({ id: 102, forwardGroupId: 21, isEnabled: true });
      assert.equal(Number((await state(102)).forwardGroupId), 21);
      assert.equal(Number((await state(102)).isEnabled), 1);
      assert.equal((await state(102)).protocolBlockReason, null);
      assert.equal(Number((await state(102)).pendingDelete), 0);
      await restrictedMemberRules.update({ id: 102, name: "manual-group-rule-renamed", forwardGroupId: 21, forwardType: "iptables" });
      assert.equal((await state(102)).name, "manual-group-rule-renamed", "an unchanged group route must remain editable");

      linkAccess.clearLinkAccessScopeCache();
      const scope = await linkAccess.getLinkAccessScope(member);
      assert.equal(scope.useGroupIds.has(21), true);
      assert.equal(scope.useGroupIds.has(20), false);
      assert.equal(scope.useHostIds.has(5), true);
      assert.equal(scope.useHostIds.has(2), true);
      assert.equal(scope.useHostIds.has(3), false);
    } finally {
      await runtime.closeDatabase().catch(() => undefined);
    }
  `;

  try {
    const scriptPath = path.join(directory, "resource-auth.mjs");
    fs.writeFileSync(scriptPath, script, "utf8");
    const result = spawnSync(process.execPath, ["--import", "tsx", scriptPath], {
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
