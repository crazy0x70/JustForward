import assert from "node:assert/strict";
import * as runtime from "./dbRuntime";
import * as db from "./db";
import { ensureDatabaseSchema } from "./dbSchema";
import { hostsRouter } from "./routers/hosts";
import { mergeAgentReportedAddress } from "./agentAddressState";

await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB! } });
try {
  // A pre-feature table must acquire the new nullable inventory/preferences
  // through the regular cross-database schema path.
  await runtime.executeRaw('CREATE TABLE hosts (id INTEGER PRIMARY KEY, name TEXT NOT NULL, ip TEXT NOT NULL, agentToken TEXT, userId INTEGER NOT NULL)');
  await ensureDatabaseSchema();
  for (const id of [1, 2, 3]) await runtime.insertAndGetId("users", { id, username: `user-${id}`, password: "test", name: `User ${id}`, role: id === 1 ? "admin" : "user" });
  await runtime.insertAndGetId("hosts", { id: 1, name: "Multi IP", ip: "1.1.1.1", ipv4: "1.1.1.1", ipv6: "2606:4700:4700::1111", ipv4Addresses: '["1.1.1.1","8.8.8.8"]', ipv6Addresses: '["2606:4700:4700::1001","2606:4700:4700::1111"]', agentToken: "test-token", userId: 2 });
  const caller = (id: number, role: string) => hostsRouter.createCaller({ user: { id, role }, req: { headers: {}, socket: {} }, res: {}, authSession: null, authFailureReason: null } as any);
  const admin = caller(1, "admin"), owner = caller(2, "user"), stranger = caller(3, "user");
  await assert.rejects(stranger.update({ id: 1, preferredIpv4: "8.8.8.8" }), (error: any) => error.code === "FORBIDDEN");
  await assert.rejects(owner.update({ id: 1, preferredIpv4: "8.8.8.8" }), (error: any) => error.code === "FORBIDDEN");
  await assert.rejects(admin.update({ id: 1, preferredIpv4: "9.9.9.9" }), /主 IP/);
  await assert.rejects(admin.update({ id: 1, preferredIpv4: "2606:4700:4700::1111" }), /主 IP/);
  await admin.update({ id: 1, preferredIpv4: "8.8.8.8", preferredIpv6: "2606:4700:4700::1001" });
  let host = (await db.getHostById(1))!;
  assert.equal(host.ipv4, "8.8.8.8"); assert.equal(host.ip, "8.8.8.8"); assert.equal(host.ipv6, "2606:4700:4700::1001");
  // Authoritative Agent inventory changes preserve valid selected primaries.
  await db.updateHost(1, mergeAgentReportedAddress({ ipv4: "1.1.1.1", ipv4Addresses: ["8.8.8.8", "1.1.1.1"], ipv6Addresses: ["2606:4700:4700::1001", "2606:4700:4700::1111"] }, host));
  assert.equal((await db.getHostById(1))!.ipv4, "8.8.8.8");
  // Shrinking the inventory falls back when the preferred primary disappears.
  await db.updateHost(1, mergeAgentReportedAddress({ ipv4: "1.1.1.1", ipv4Addresses: ["1.1.1.1"], ipv6: "2606:4700:4700::1111", ipv6Addresses: ["2606:4700:4700::1111"] }, host));
  assert.equal((await db.getHostById(1))!.ipv4, "1.1.1.1");
  await admin.update({ id: 1, preferredIpv4: null, preferredIpv6: null });
  assert.equal((await db.getHostById(1))!.preferredIpv4, null);
} finally {
  await runtime.closeDatabase();
}
