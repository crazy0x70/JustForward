import assert from "node:assert/strict";
import * as runtime from "./dbRuntime";
import { ensureDatabaseSchema } from "./dbSchema";
import * as db from "./db";
import { rulesRouter } from "./routers/rules";
import { applyRuleLimitsForRuntime, reconcileRuleLimits, recordRuleQuotaTraffic } from "./ruleLimits";
import { shouldAccountForwardRuleTraffic } from "./agentReportRoutes";
import { gateForwardRulesForRuntime } from "./linkAccessView";

await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB! } });
try {
  await ensureDatabaseSchema();
  // Simulate the pre-feature table, then migrate a live legacy rule in place.
  for (const column of ["rateLimitMbps", "trafficLimit", "trafficMode", "expiresAt", "ruleLimitReason", "quotaUsedIn", "quotaUsedOut", "adminManaged"]) {
    await runtime.executeRaw(`ALTER TABLE forward_rules DROP COLUMN "${column}"`);
  }
  await runtime.executeRaw(`INSERT INTO forward_rules (id,"hostId",name,"sourcePort","targetIp","targetPort","userId") VALUES (99,1,'legacy',23999,'192.0.2.99',443,1)`);
  await ensureDatabaseSchema();
  const legacy: any = await db.getForwardRuleById(99);
  assert.equal(legacy.isEnabled, true); assert.equal(legacy.rateLimitMbps, 0);
  assert.equal(legacy.trafficLimit, 0); assert.equal(legacy.trafficMode, "both"); assert.equal(legacy.expiresAt, null);
  assert.equal(legacy.adminManaged, false);
  await runtime.executeRaw(`INSERT INTO users (id,username,password,name,role,"accountEnabled","canAddRules","manualCanAddRules","maxRules","maxPorts") VALUES (1,'admin','unused','Admin','admin',1,1,1,100,100),(2,'user','unused','User','user',1,1,1,100,100)`);
  await runtime.executeRaw(`INSERT INTO hosts (id,name,ip,"userId","agentVersion","isOnline","lastHeartbeat") VALUES (1,'entry','192.0.2.1',1,'2.2.190',1,?),(2,'exit','192.0.2.2',1,'2.2.190',1,?)`, [Math.floor(Date.now()/1000),Math.floor(Date.now()/1000)]);
  await db.setUserHostPermissions(2, [1, 2]);
  const caller = (id: number, role: "admin" | "user") => rulesRouter.createCaller({ user: { id, role }, req: { headers: {} }, res: {} } as any);
  const admin = caller(1, "admin"); const customer = caller(2, "user");
  const base = { hostId: 1, name: "limited", forwardType: "iptables" as const, protocol: "both" as const, sourcePort: 24001, targetIp: "1.1.1.1", targetPort: 443 };
  const createdAt = new Date(Date.now() - 86400000);
  const expiresAt = new Date(Date.now() + 86400000);

  // SSRF / Private-IP Guard (allowPrivateRuleTargets)
  await assert.rejects(customer.create({ ...base, sourcePort: 24050, targetIp: "127.0.0.1" }), (err: any) => err?.code === "BAD_REQUEST");
  await assert.rejects(customer.create({ ...base, sourcePort: 24051, targetIp: "169.254.169.254" }), (err: any) => err?.code === "BAD_REQUEST");
  await assert.rejects(customer.create({ ...base, sourcePort: 24052, targetIp: "10.0.0.1" }), (err: any) => err?.code === "BAD_REQUEST");
  // Admin can target private IPs regardless of allowPrivateRuleTargets
  const adminPrivate = await admin.create({ ...base, sourcePort: 24053, targetIp: "10.0.0.1" });
  await admin.delete({ id: adminPrivate.id });

  const { id } = await admin.create({ ...base, userId: 2, rateLimitMbps: 12, trafficLimit: 1000, trafficMode: "max", createdAt, expiresAt });
  let saved: any = await db.getForwardRuleById(id);
  assert.equal(saved.userId, 2); assert.equal(saved.rateLimitMbps, 12); assert.equal(saved.trafficLimit, 1000);
  assert.equal(saved.trafficMode, "max"); assert.ok(Math.abs(saved.createdAt.getTime() - createdAt.getTime()) < 1000);
  assert.ok(Math.abs(saved.expiresAt.getTime() - expiresAt.getTime()) < 1000);
  const normal = await admin.create({ ...base, sourcePort: 24002 });
  const defaults: any = await db.getForwardRuleById(normal.id);
  assert.equal(defaults.trafficLimit, 0); assert.equal(defaults.rateLimitMbps, 0); assert.equal(defaults.expiresAt, null);
  assert.equal((await applyRuleLimitsForRuntime([defaults]))[0].isEnabled, true);
  await assert.rejects(customer.create({ ...base, sourcePort: 24003, trafficLimit: 1 }), /仅管理员/);
  await assert.rejects(customer.update({ id, rateLimitMbps: 0 }), /仅管理员/);
  await assert.rejects(admin.update({ id, expiresAt: new Date(createdAt.getTime() - 1000) }), /到期时间/);
  assert.equal((await db.getForwardRuleById(id))!.trafficLimit, 1000);

  const stat = (bytesIn: number, bytesOut: number, ruleId = id, hostId = 1) => ({ stat: { ruleId, hostId, bytesIn, bytesOut, connections: 1 }, userId: 2 });
  const recordTraffic = async (items: db.TrafficStatBatchItem[]) => runtime.withDatabaseTransaction(async () => {
    await db.insertTrafficStatsBatch(items);
    const contexts: any[] = await db.getForwardRuleTrafficContextsByIds(items.map(item => item.stat.ruleId));
    const byId = new Map(contexts.map(context => [Number(context.rule.id), context]));
    const accepted = items.filter(item => {
      const context = byId.get(item.stat.ruleId);
      return context && shouldAccountForwardRuleTraffic(context.rule, context.group);
    });
    await recordRuleQuotaTraffic(accepted, byId);
  });

  await recordTraffic([stat(600, 500)]);
  await reconcileRuleLimits([id]);
  assert.equal((await db.getForwardRuleById(id))!.ruleLimitReason, null); // max of totals, not their sum
  await admin.update({ id, trafficMode: "both" });
  assert.equal((await db.getForwardRuleById(id))!.ruleLimitReason, "traffic_limit");
  saved = await db.getForwardRuleById(id);
  assert.equal(saved.isEnabled, true); // preserve user's switch
  assert.equal((await applyRuleLimitsForRuntime([saved]))[0].isEnabled, false);
  assert.equal((await applyRuleLimitsForRuntime([defaults]))[0].isEnabled, true);
  assert.equal((await customer.getById({ id }))!.trafficLimit, 1000);
  await assert.rejects(customer.update({ id, name: "still limited" }), /仅可查看/);
  await assert.rejects(customer.toggle({ id, isEnabled: false }), /仅可查看/);
  await assert.rejects(customer.delete({ id }), /仅可查看/);
  await assert.rejects(customer.reorder({ category: "local", ids: [id] }), /仅可查看/);
  assert.equal((await db.getForwardRuleById(id))!.trafficLimit, 1000);
  await assert.rejects(customer.resetTraffic({ scope: "rule", ruleId: id }), /仅可查看/);
  await admin.update({ id, trafficMode: "outbound", expiresAt: null, createdAt: new Date(Date.now() - 2 * 86400000) });
  saved = await db.getForwardRuleById(id);
  assert.equal(saved.ruleLimitReason, null); assert.equal(saved.expiresAt, null);
  await recordTraffic([stat(0, 500)]);
  await reconcileRuleLimits([id]);
  assert.equal((await db.getForwardRuleById(id))!.ruleLimitReason, "traffic_limit"); // exact boundary
  await admin.resetTraffic({ scope: "rule", ruleId: id });
  assert.equal((await db.getForwardRuleById(id))!.ruleLimitReason, null);
  await admin.update({ id, expiresAt: new Date(Date.now() - 60_000) });
  await reconcileRuleLimits();
  saved = await db.getForwardRuleById(id);
  assert.equal(saved.ruleLimitReason, "expired");
  await admin.update({ id, expiresAt: null, trafficLimit: 0, rateLimitMbps: 0 });
  assert.equal((await db.getForwardRuleById(id))!.adminManaged, true);
  await assert.rejects(customer.update({ id, name: "cleared limits" }), /仅可查看/);
  assert.equal((await db.getForwardRuleById(id))!.ruleLimitReason, null);

  // Port forward group inherits parent policy at runtime
  await runtime.executeRaw(`INSERT INTO forward_groups (id,name,"groupType","groupMode",domain,"targetIp","userId","forwardType") VALUES (10,'port-group','host','port','','0.0.0.0',1,'iptables')`);
  await runtime.executeRaw(`INSERT INTO forward_group_members (id,"groupId","memberType","hostId",priority,"isEnabled") VALUES (101,10,'host',1,0,1)`);
  await db.setUserForwardGroupPermissions(2, [10]);
  const template = await admin.create({ ...base, userId: 2, hostId: undefined, sourcePort: 24100, forwardGroupId: 10, rateLimitMbps: 10, trafficLimit: 1000, trafficMode: "max" });
  const children = await db.getForwardGroupChildRulesForTemplate(template.id);
  assert.equal(children.length, 1);
  let gated = await applyRuleLimitsForRuntime(children);
  assert.ok(gated.every((child: any) => child.rateLimitMbps === 10 && child.isEnabled));
  await recordTraffic([stat(1100, 50, children[0].id, 1)]);
  await reconcileRuleLimits([template.id]);
  assert.equal((await db.getForwardRuleById(template.id))!.ruleLimitReason, "traffic_limit");
  gated = await applyRuleLimitsForRuntime(children);
  assert.ok(gated.every((child: any) => !child.isEnabled && child.ruleLimitReason === "traffic_limit"));
  await admin.update({ id: template.id, trafficLimit: 2000 });
  assert.ok((await applyRuleLimitsForRuntime(children)).every((child: any) => child.isEnabled));

  // Administrative permissions never exempt a rule from its own quota/expiry.
  const self = await admin.create({ ...base, sourcePort: 24400, trafficLimit: 1000, trafficMode: "both", rateLimitMbps: 5, createdAt });
  const explicitSelf = await admin.create({ ...base, userId: 1, sourcePort: 24401, trafficLimit: 500, trafficMode: "outbound" });
  await recordTraffic([{ ...stat(600, 500, self.id), userId: 1 }]);
  await reconcileRuleLimits([self.id]);
  let selfRule = (await admin.getById({ id: self.id }))!;
  assert.equal(selfRule.ruleLimitReason, "traffic_limit");
  const runtimeRules = await gateForwardRulesForRuntime([selfRule, (await admin.getById({ id: explicitSelf.id }))!]);
  assert.equal(runtimeRules[0].isEnabled, false, "admin access cannot bypass the rule quota");
  assert.equal(runtimeRules[1].isEnabled, true, "one capped rule must not disable unrelated admin rules");
} finally { await runtime.closeDatabase(); }
