import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseSourceObservations } from "./repositories/operationsRepository";

test("operations router enforces user scoping and disabled source analytics endpoints", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-dev-operations-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", String.raw`
      import assert from "node:assert/strict";
      const rt = await import("./server/dbRuntime.ts");
      await rt.connectDatabase({type:"sqlite",sqlite:{path:process.env.JUSTFORWARD_TEST_DB}});
      await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
      const { seedDevPanelData } = await import("./server/devPanel.ts");
      const ops = await import("./server/repositories/operationsRepository.ts");
      const { operationsDay, operationsDate } = await import("./shared/operations.ts");
      globalThis.fetch = () => { throw new Error("Operations queries must not use network geolocation"); };
      try {
        process.env.NODE_ENV = "production";
        process.env.JUSTFORWARD_DEV_PANEL = "1";
        await seedDevPanelData();
        assert.equal((await rt.queryRaw('SELECT COUNT(*) n FROM users'))[0].n, 0);
        process.env.NODE_ENV = "development";
        process.env.JUSTFORWARD_DEV_PANEL = "0";
        await seedDevPanelData();
        assert.equal((await rt.queryRaw('SELECT COUNT(*) n FROM operations_traffic_daily'))[0].n, 0);
        process.env.JUSTFORWARD_DEV_PANEL = "1";
        await seedDevPanelData();
        const accounts = await rt.queryRaw('SELECT id,role FROM users ORDER BY id');
        const hosts = await rt.queryRaw('SELECT id,name FROM hosts ORDER BY id');
        const now = Math.floor(Date.now()/1000), today = operationsDay(now), start = today - 29*86400;
        for (let i = 0; i < accounts.length; i++) {
          const account = accounts[i];
          const host = hosts[i % hosts.length];
          await ops.recordOperationsTraffic(
            [{ stat: { ruleId: 100 + i, bytesIn: (i + 1) * 1000, bytesOut: (i + 1) * 2000, connections: 3 }, userId: account.id }],
            new Map([[100 + i, { rule: { id: 100 + i, name: "Rule-" + account.id, hostId: host.id, userId: account.id } }]]),
            host,
          );
        }
        const overview = await ops.getOperationsOverview(start, today+86400);
        assert.equal(overview.trend.length, 1);
        assert.equal(overview.users.length, accounts.length);
        assert.equal(await ops.sourceAnalyticsEnabled(), false);
        assert.equal(await ops.isOperationsSourceAnalyticsEnabled(), false);
        // All dashboard data and cached routes must respect the selected rule owner.
        const { operationsRouter } = await import('./server/routers/operations.ts');
        const admin = accounts.find(row => row.role === 'admin');
        const caller = operationsRouter.createCaller({user:admin,req:{headers:{}},res:{}});
        const dates = {from:operationsDate(today),to:operationsDate(today)};
        for (const account of accounts) {
          const scoped = await ops.getOperationsOverview(start,today+86400,account.id);
          assert.ok(scoped.users.every(row => Number(row.id) === account.id));
          const expected = (await rt.queryRaw('SELECT COALESCE(SUM(bytesIn),0) n FROM operations_traffic_daily WHERE userId=?',[account.id]))[0].n;
          assert.equal(scoped.trend.reduce((sum,row) => sum+Number(row.bytesIn),0),expected);
          assert.equal(scoped.resources.reduce((sum,row) => sum+Number(row.bytesIn),0),expected);
        }
        assert.equal((await caller.overview(dates)).users[0].id,admin.id);
        assert.equal((await caller.overview({...dates,userId:'all'})).users.length,overview.users.length);
        const otherAdmin = accounts.find(row => row.id !== admin.id);
        const otherCaller = operationsRouter.createCaller({user:{...otherAdmin,role:'admin'},req:{headers:{}},res:{}});
        assert.ok((await otherCaller.overview(dates)).users.every(row => row.id === otherAdmin.id));
        assert.equal((await caller.overview({...dates,userId:999999})).trend.length,0);
        assert.equal((await caller.overview({...dates,userId:999999})).current.length,0);
        assert.equal((await caller.overview({...dates,userId:999999})).events.length,0);
        assert.equal('sources' in operationsRouter._def.procedures, false);
      } finally { await rt.closeDatabase(); }
    `], {cwd:process.cwd(),env:{...process.env,DATABASE_TYPE:"sqlite",JUSTFORWARD_TEST_DB:path.join(directory,"dev.db"),JUSTFORWARD_LOG_DIR:path.join(directory,"logs")},encoding:"utf8",timeout:60000,windowsHide:true});
    assert.equal(result.status,0,result.stdout+result.stderr);
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
});

test("source ingestion validates addresses, numbers, flags, bounded payload and mapped IPv4", () => {
  const row = { ruleId: 1, ip: "::ffff:8.8.8.8", bytesIn: 10, bytesOut: 20, accounting: true };
  assert.deepEqual(parseSourceObservations([row, row, { ...row, ip: "bad" }, { ...row, bytesIn: -1 }, { ...row, bytesOut: Infinity }, { ...row, accounting: "true" }]), [{ ...row, ip: "8.8.8.8", bytesIn: 20, bytesOut: 40 }]);
  assert.equal(parseSourceObservations(Array.from({ length: 1200 }, (_, i) => ({ ...row, ruleId: i + 1 }))).length, 1000);
});

test("operations history transactions, disabled source analytics, retention and RBAC", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-operations-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", String.raw`
      import assert from "node:assert/strict";
      const rt = await import("./server/dbRuntime.ts");
      await rt.connectDatabase({type:"sqlite",sqlite:{path:process.env.JUSTFORWARD_TEST_DB}});
      await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
      const ops = await import("./server/repositories/operationsRepository.ts");
      const metrics = await import("./server/repositories/metricsRepository.ts");
      const settings = await import("./server/repositories/settingsRepository.ts");
      const { operationsDay } = await import("./shared/operations.ts");
      try {
        await rt.executeRaw("INSERT INTO users (id,username,password,name,role) VALUES (1,'admin','hash','Admin','admin')");
        await rt.executeRaw("INSERT INTO hosts (id,name,ip,userId) VALUES (1,'Entry','192.0.2.1',1),(2,'Exit','192.0.2.2',1)");
        const rule = {id:10,name:'Example',hostId:1,userId:1,isEnabled:true,forwardGroupRuleId:9,forwardGroupId:3};
        const tunnelRule = {id:11,name:'Tunnel',hostId:1,userId:1,isEnabled:true,tunnelId:2};
        const contexts = new Map([[10,{rule,group:{name:'Resource'}}],[11,{rule:tunnelRule,tunnel:{name:'Tunnel'}}]]);
        const host={id:1,name:'Entry'}, now=Math.floor(Date.now()/1000), start=operationsDay(now);
        const items = [{stat:{ruleId:10,bytesIn:10,bytesOut:20,connections:1},userId:1}];
        await rt.withDatabaseTransaction(async()=> {
          assert.equal(await metrics.claimAgentTrafficReport(1,'r1','p1'),true);
          await ops.recordOperationsTraffic([...items,...items],contexts,host);
        });
        assert.equal(await metrics.claimAgentTrafficReport(1,'r1','p1'),false);
        const data = await ops.getOperationsOverview(start,start+86400);
        assert.equal(data.trend[0].bytesIn,20);
        assert.equal(data.rules[0].id,9);
        assert.equal(data.resources[0].id,'group:3');
        assert.equal(data.users[0].name,'admin');
        await assert.rejects(rt.withDatabaseTransaction(async()=> {await ops.recordOperationsTraffic(items,contexts,host);throw new Error('rollback');}));
        assert.equal((await ops.getOperationsOverview(start,start+86400)).trend[0].bytesIn,20);
        globalThis.fetch=()=> {throw new Error('Source location must not call an API');};
        // Source analytics remain permanently disabled even if legacy setting is true.
        await settings.setSetting('operationsSourceAnalytics','true');
        assert.equal(await ops.sourceAnalyticsEnabled(), false);
        assert.equal(await ops.isOperationsSourceAnalyticsEnabled(), false);
        const sample={ruleId:10,ip:'113.118.113.77',bytesIn:7,bytesOut:9,accounting:true};
        await ops.recordOperationsSources(host,[sample,{...sample,ruleId:11}],contexts,new Map([[2,new Set([1])]]),'sampled',now);
        assert.equal((await rt.queryRaw('SELECT COUNT(*) n FROM operations_source_daily'))[0].n, 0);
        // Retention still cleans up expired legacy source rows.
        await rt.executeRaw('INSERT INTO operations_source_daily (dayStart,ruleId,hostId,ip,userId,logicalRuleId,bytesIn,bytesOut,knownSamples,unknownSamples,lastSeen) VALUES (?,12,1,?,1,12,100,200,1,0,?)',[start-30*86400,'113.118.113.77',now]);
        await ops.cleanOperationsHistory();
        assert.equal((await rt.queryRaw('SELECT COUNT(*) n FROM operations_source_daily'))[0].n, 0);
        const { operationsRouter }=await import('./server/routers/operations.ts');
        await assert.rejects(operationsRouter.createCaller({user:{id:2,role:'user'},req:{headers:{}},res:{}}).overview({from:'2026-10-16',to:'2026-10-16'}), error=>error.code==='FORBIDDEN');
      } finally { await rt.closeDatabase(); }
    `], { cwd: process.cwd(), env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: path.join(directory, "operations.db"), JUSTFORWARD_LOG_DIR: path.join(directory, "logs") }, encoding: "utf8", timeout: 60000, windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
