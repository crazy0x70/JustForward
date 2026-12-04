import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("port forwarding resources enforce port mode with direct multi-entry hosts, validate ports/loops, and track traffic cleanly", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-port-entry-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", String.raw`
      import assert from "node:assert/strict";
      const runtime = await import("./server/dbRuntime.ts");
      await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.JUSTFORWARD_TEST_DB}});
      await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
      const groups = await import("./server/repositories/forwardGroupRepository.ts");
      const service = await import("./server/services/forwardGroupService.ts");
      const metrics = await import("./server/repositories/metricsRepository.ts");
      const ruleRepository = await import("./server/repositories/forwardRuleRepository.ts");
      const { rulesRouter } = await import("./server/routers/rules.ts");
      const { forwardGroupsRouter } = await import("./server/routers/forwardGroups.ts");
      const admin = rulesRouter.createCaller({user:{id:1,role:"admin"},req:{headers:{}},res:{}});
      const groupAdmin = forwardGroupsRouter.createCaller({user:{id:1,role:"admin"},req:{headers:{}},res:{}});
      const insert = async (table, data) => runtime.executeRaw('INSERT INTO "'+table+'" ('+Object.keys(data).map(k=>'"'+k+'"').join(',')+') VALUES ('+Object.keys(data).map(()=>'?').join(',')+')',Object.values(data));
      const member = id => ({memberType:"host",hostId:id,isEnabled:true});
      const children = id => runtime.queryRaw('SELECT * FROM "forward_rules" WHERE "forwardGroupRuleId"=? AND "pendingDelete"=0 ORDER BY "id"',[id]);
      try {
        await insert("users",{id:1,username:"admin",password:"unused",name:"Admin",role:"admin",accountEnabled:1,canAddRules:1,manualCanAddRules:1,maxRules:100,maxPorts:100});
        await insert("users",{id:2,username:"other",password:"unused",name:"Other",role:"user",accountEnabled:1,canAddRules:1,manualCanAddRules:1,maxRules:100,maxPorts:100});
        for (const id of [1,2]) await insert("hosts",{id,name:"host-"+id,ip:"198.51.100."+id,ipv4:"198.51.100."+id,entryIp:"198.51.100."+id,userId:1,isOnline:1,lastHeartbeat:Math.floor(Date.now()/1000),portRangeStart:10000,portRangeEnd:10010});

        const basePort = {name:"direct-port",groupMode:"port",groupType:"host",forwardType:"realm",protocol:"both",isEnabled:true,members:[member(1),member(2)]};

        // Deprecated modes, entryGroupId, empty members, and removed forward types are rejected
        for (const badMode of ["entry","exit","chain","failover"]) {
          await assert.rejects(service.createForwardGroupFromInput({...basePort,groupMode:badMode},1),/仅支持端口转发模式/);
        }
        await assert.rejects(service.createForwardGroupFromInput({...basePort,entryGroupId:99},1),/不支持入口组/);
        await assert.rejects(service.createForwardGroupFromInput({...basePort,members:[]},1),/1-/);
        await assert.rejects(service.createForwardGroupFromInput({...basePort,forwardType:"nginx"},1),/转发方式|工具|支持/);

        // Create multi-entry port forwarding resource
        const portId = await service.createForwardGroupFromInput(basePort,1);
        assert.equal((await groups.getForwardGroupById(portId)).members.length,2);
        await assert.rejects(groups.validateForwardGroupRuleConfig(portId,{sourcePort:10015,protocol:"tcp"}),/入口端口|port/i);
        assert.deepEqual(await groups.getForwardGroupRuleEntryHostIds(portId),[1,2]);

        // Sync logical template to child rules across both entry hosts
        await insert("forward_rules",{id:100,hostId:1,name:"test",forwardType:"realm",protocol:"tcp",forwardGroupId:portId,isForwardGroupTemplate:1,sourcePort:10000,targetIp:"1.1.1.1",targetPort:443,userId:1,isEnabled:1});
        await groups.syncForwardGroupRules(portId);
        let rules = await children(100);
        assert.equal(rules.length,2);
        assert.deepEqual(rules.map(r=>Number(r.hostId)),[1,2]);
        assert.equal(rules[0].forwardType,"realm");
        assert.equal(rules[0].sourcePort,10000);
        assert.equal(rules[0].targetIp,"1.1.1.1");

        // Self-forward loop on any entry host is rejected; valid rule creation and updates sync cleanly
        const apiInput = {forwardGroupId:portId,name:"api rule",forwardType:"realm",protocol:"tcp",sourcePort:10002,targetIp:"1.1.1.1",targetPort:443};
        await assert.rejects(admin.create({...apiInput,targetIp:"198.51.100.1",targetPort:10002}),/转发死循环/);
        await assert.rejects(admin.create({...apiInput,targetIp:"198.51.100.2",targetPort:10002}),/转发死循环/);
        const apiRule = await admin.create(apiInput);
        assert.equal((await children(apiRule.id)).length,2);
        await assert.rejects(admin.update({id:apiRule.id,targetIp:"198.51.100.1",targetPort:10002}),/转发死循环/);
        await admin.update({id:apiRule.id,targetPort:8443});
        assert.ok((await children(apiRule.id)).every(r=>Number(r.targetPort)===8443));

        // Traffic counters aggregate both entry children once per logical rule and reset cleanly
        for (const rule of await children(100)) {
          await metrics.insertTrafficStatsBatch([{stat:{ruleId:Number(rule.id),hostId:Number(rule.hostId),bytesIn:100,bytesOut:200,connections:1,recordedAt:new Date()},userId:1}]);
        }
        const traffic = async () => (await metrics.getTrafficCounterSummaryByRule({ruleIds:[100],userId:1})).reduce((sum,row)=>sum+row.bytesIn+row.bytesOut,0);
        assert.equal(await traffic(),600);

        const resourcePage = await groupAdmin.listPage({page:1,pageSize:12,groupMode:"port"});
        assert.equal(resourcePage.items.find(g=>g.id===portId).trafficSummary.totalBytes,600);

        await groupAdmin.resetTraffic({id:portId});
        assert.equal((await metrics.getForwardGroupTrafficSummaries([portId])).get(portId).totalBytes,0);

        // Non-admin cannot create port forward resource via router
        const nonAdminGroup = forwardGroupsRouter.createCaller({user:{id:2,role:"user"},req:{headers:{}},res:{}});
        await assert.rejects(nonAdminGroup.create(basePort),{code:"FORBIDDEN"});

        // Port range restrictions on port forwards (validate on create/update, intersect in policy/random/validate)
        await assert.rejects(
          service.createForwardGroupFromInput({...basePort,name:"bad-half",portRangeStart:10002,portRangeEnd:null},1),
          /同时填写/,
        );
        await assert.rejects(
          service.createForwardGroupFromInput({...basePort,name:"bad-order",portRangeStart:10008,portRangeEnd:10002},1),
          /不能大于/,
        );
        await assert.rejects(
          service.createForwardGroupFromInput({...basePort,name:"bad-disjoint",portRangeStart:20000,portRangeEnd:20010},1),
          /无交集/,
        );
        const rangedPortId = await service.createForwardGroupFromInput({
          ...basePort,
          name:"ranged-port",
          portRangeStart:10003,
          portRangeEnd:10005,
        },1);
        const rangedGroup = await groups.getForwardGroupById(rangedPortId);
        assert.equal(Number(rangedGroup.portRangeStart),10003);
        assert.equal(Number(rangedGroup.portRangeEnd),10005);
        const rangedPolicy = await groups.getForwardGroupEntryPortPolicy(rangedPortId);
        assert.equal(rangedPolicy.rangeStart,10003);
        assert.equal(rangedPolicy.rangeEnd,10005);
        await assert.rejects(groups.validateForwardGroupRuleConfig(rangedPortId,{sourcePort:10002,protocol:"tcp"}),/入口端口|10003-10005/);
        await assert.rejects(groups.validateForwardGroupRuleConfig(rangedPortId,{sourcePort:10006,protocol:"tcp"}),/入口端口|10003-10005/);
        const allocatedRanged = await groups.findAvailableForwardGroupPort(rangedPortId,undefined,null,"tcp",[],{sequential:false});
        assert.ok(allocatedRanged >= 10003 && allocatedRanged <= 10005,"port forward random port escaped group range: "+allocatedRanged);
        const rangedRule = await admin.create({forwardGroupId:rangedPortId,name:"ranged-rule",forwardType:"realm",protocol:"tcp",sourcePort:10004,targetIp:"1.1.1.1",targetPort:443});
        await assert.rejects(
          service.updateForwardGroupFromInput(rangedPortId,{...basePort,name:"ranged-port",portRangeStart:10005,portRangeEnd:10005}),
          /ranged-rule.*10004/,
        );
        await service.updateForwardGroupFromInput(rangedPortId,{...basePort,name:"ranged-port",portRangeStart:10004,portRangeEnd:10005});
        assert.equal(rangedRule.sourcePort,10004);
        await groups.deleteForwardGroup(rangedPortId);

        // Deletion cleans up child rules and traffic baselines
        await groups.deleteForwardGroup(portId);
        assert.equal((await runtime.queryRaw('SELECT id FROM resource_traffic_baselines WHERE groupId=?',[portId])).length,0);
        await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning"=0 WHERE "pendingDelete"=1');
        await ruleRepository.purgeSettledPendingForwardRuleDeletes();
        assert.equal((await runtime.queryRaw('SELECT "id" FROM "forward_rules" WHERE "forwardGroupRuleId"=100')).length,0);
      } finally { await runtime.closeDatabase(); }
    `], { cwd: process.cwd(), env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: path.join(directory,"test.db"), JUSTFORWARD_LOG_DIR: path.join(directory,"logs") }, encoding: "utf8", timeout: 60_000, windowsHide: true });
    assert.equal(result.status,0,result.stderr || result.stdout);
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
});
