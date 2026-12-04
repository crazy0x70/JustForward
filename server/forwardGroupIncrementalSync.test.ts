import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("port-group template mutations preserve unrelated children, roll back atomically, and emit Agent repair actions", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-port-incremental-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", String.raw`
      import assert from "node:assert/strict";
      const runtime = await import("./server/dbRuntime.ts");
      await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.JUSTFORWARD_TEST_DB}});
      await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
      const groups = await import("./server/repositories/forwardGroupRepository.ts");
      const { rulesRouter } = await import("./server/routers/rules.ts");
      const admin = rulesRouter.createCaller({user:{id:1,role:"admin"},req:{headers:{}},res:{}});
      const insert = (table, data) => runtime.executeRaw('INSERT INTO "'+table+'" ('+Object.keys(data).map(k=>'"'+k+'"').join(',')+') VALUES ('+Object.keys(data).map(()=>'?').join(',')+')',Object.values(data));
      const children = () => runtime.queryRaw('SELECT * FROM "forward_rules" WHERE "forwardGroupId"=10 AND "forwardGroupRuleId" IS NOT NULL AND "pendingDelete"=0 ORDER BY "id"');
      const now = () => Math.floor(Date.now() / 1000);
      const acknowledge = async () => {
        await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning"=1, "runtimeDiagnostic"=NULL WHERE "forwardGroupRuleId" IS NOT NULL');
      };
      try {
        await insert("users",{id:1,username:"admin",password:"unused",role:"admin",accountEnabled:1,canAddRules:1,manualCanAddRules:1});
        await insert("forward_groups",{id:10,name:"multi-entry-port",groupMode:"port",groupType:"host",forwardType:"realm",protocol:"tcp",targetIp:"0.0.0.0",userId:1,isEnabled:1});
        for (let id=1;id<=6;id++) {
          await insert("hosts",{id,name:"host-"+id,ip:"198.51.100."+id,userId:1,isOnline:1,lastHeartbeat:now(),agentToken:"sync-token-"+id,agentVersion:"0.0.1-rc"});
          await insert("forward_group_members",{id:100+id,groupId:10,memberType:"host",hostId:id,priority:id,isEnabled:1});
        }
        const input = {forwardGroupId:10,name:"template",forwardType:"realm",protocol:"tcp",targetIp:"203.0.113.10",targetPort:443};
        for (let i=0;i<12;i++) await insert("forward_rules",{id:1000+i,hostId:1,...input,sourcePort:16000+i,isForwardGroupTemplate:1,userId:1,isEnabled:1});
        await groups.syncForwardGroupRules(10,{preserveRuntime:true});
        await acknowledge();

        await runtime.executeRaw('CREATE TABLE rule_writes (ruleId INTEGER)');
        await runtime.executeRaw('CREATE TRIGGER track_rule_writes AFTER UPDATE ON forward_rules BEGIN INSERT INTO rule_writes VALUES (NEW.id); END');
        const clearWrites = () => runtime.executeRaw('DELETE FROM rule_writes');
        const writtenChildren = async () => (await runtime.queryRaw('SELECT DISTINCT w.ruleId FROM rule_writes w JOIN forward_rules r ON r.id=w.ruleId WHERE r.forwardGroupRuleId IS NOT NULL')).map(r=>Number(r.ruleId));
        const assertOnlyTemplateWritten = async id => {
          const allowed = new Set((await children()).filter(r=>r.forwardGroupRuleId===id).map(r=>r.id));
          assert.ok((await writtenChildren()).every(rowId=>allowed.has(rowId)),"only the edited template's children may be rewritten");
          assert.ok((await children()).filter(r=>r.forwardGroupRuleId!==id && r.isEnabled).every(r=>r.isRunning),"unrelated listeners remain running");
        };

        await clearWrites();
        const created = await admin.create({...input,sourcePort:16100});
        await assertOnlyTemplateWritten(created.id);
        const newChildren = (await children()).filter(r=>r.forwardGroupRuleId===created.id);
        assert.equal(newChildren.length,6);

        await runtime.executeRaw("CREATE TRIGGER fail_partial_sync BEFORE INSERT ON forward_rules WHEN NEW.sourcePort=16101 AND NEW.hostId=6 AND NEW.forwardGroupRuleId IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected child failure'); END");
        await assert.rejects(admin.create({...input,sourcePort:16101}),/injected child failure/);
        assert.deepEqual(await runtime.queryRaw('SELECT id FROM forward_rules WHERE sourcePort=16101'),[],"failed fan-out must roll back both template and already-created children");
        await runtime.executeRaw('DROP TRIGGER fail_partial_sync');

        await clearWrites();
        await groups.syncForwardGroupRules(10,{preserveRuntime:true});
        assert.deepEqual(await writtenChildren(),[],"maintenance must not repeatedly rewrite awaiting-ACK children");

        await acknowledge();
        await clearWrites();
        await admin.update({id:created.id,targetPort:8443});
        await assertOnlyTemplateWritten(created.id);
        assert.ok((await children()).filter(r=>r.forwardGroupRuleId===created.id).every(r=>r.targetPort===8443 && !r.isRunning));

        await clearWrites();
        await admin.toggle({id:created.id,isEnabled:false});
        await assertOnlyTemplateWritten(created.id);
        assert.ok((await children()).filter(r=>r.forwardGroupRuleId===created.id).every(r=>!r.isEnabled));

        await clearWrites();
        await admin.toggle({id:created.id,isEnabled:true});
        await assertOnlyTemplateWritten(created.id);
        await acknowledge();

        await clearWrites();
        await admin.restart({id:1000});
        await assertOnlyTemplateWritten(1000);

        // Stopped child with runtimeDiagnostic still receives a structured apply action on real Agent heartbeat.
        await runtime.executeRaw('UPDATE "forward_rules" SET "isRunning"=0, "runtimeDiagnostic"=? WHERE "id"=?',[JSON.stringify({message:"bind failed",reportedAt:Date.now()}),newChildren[0].id]);
        const express = (await import("express")).default;
        const app = express();
        app.use(express.json());
        app.use((req,_res,next)=>{req.agentToken="sync-token-1";next();});
        (await import("./server/agentHeartbeatRoute.ts")).registerAgentHeartbeatRoute(app);
        const server = app.listen(0,"127.0.0.1");
        await new Promise(resolve=>server.once("listening",resolve));
        try {
          const response = await fetch("http://127.0.0.1:"+server.address().port+"/api/agent/heartbeat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({agentVersion:"0.0.1-rc",forceReconcile:true})});
          const body = await response.json();
          assert.equal(response.status,200,JSON.stringify(body));
          assert.ok(body.desiredState.actions.some(a=>a.ruleId===newChildren[0].id && a.op==="apply" && a.portForward?.tool==="realm"),"stopped child must receive a structured Agent apply action");
        } finally {
          server.closeAllConnections();
          await new Promise(resolve=>server.close(resolve));
        }
      } finally {
        await runtime.closeDatabase();
      }
    `], {cwd:process.cwd(), env:{...process.env,DATABASE_TYPE:"sqlite",JUSTFORWARD_TEST_DB:path.join(directory,"sync.db"),JUSTFORWARD_LOG_DIR:path.join(directory,"logs")},encoding:"utf8",timeout:90_000});
    assert.equal(result.status, 0, result.error?.stack || result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, {recursive:true,force:true});
  }
});
