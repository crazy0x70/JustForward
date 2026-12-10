import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

function isolated(script: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-member-regression-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd:process.cwd(), encoding:"utf8", timeout:60_000,
      env:{...process.env,DATABASE_TYPE:"sqlite",JUSTFORWARD_TEST_DB:path.join(directory,"test.db"),JUSTFORWARD_LOG_DIR:path.join(directory,"logs")},
    });
    assert.equal(result.status,0,result.error?.stack || result.stderr || result.stdout);
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
}

const fixture = String.raw`
  import assert from "node:assert/strict";
  const runtime = await import("./server/dbRuntime.ts");
  await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.JUSTFORWARD_TEST_DB}});
  await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
  const groups = await import("./server/repositories/forwardGroupRepository.ts");
  const db = await import("./server/db.ts");
  const insert = async (table,data) => runtime.executeRaw('INSERT INTO "'+table+'" ('+Object.keys(data).map(k=>'"'+k+'"').join(',')+') VALUES ('+Object.keys(data).map(()=>'?').join(',')+')',Object.values(data));
  const now = Math.floor(Date.now()/1000);
  await insert("users",{id:1,username:"admin",password:"unused",role:"admin",accountEnabled:1});
  for(const id of [1,2,3]) await insert("hosts",{id,name:"entry-"+id,ip:"198.51.100."+id,ipv4:"198.51.100."+id,userId:1,isOnline:1,lastHeartbeat:now,agentToken:"token-"+id});
  const rule = {userId:1,name:"logical",sourcePort:16000,targetIp:"203.0.113.10",targetPort:443,forwardType:"iptables",protocol:"tcp",isEnabled:1,forwardGroupId:10};
`;

test("port self-test fans out after adding members, publishes partial results and retains snapshots and authorization", () => isolated(fixture + String.raw`
  const {selfTestRulesRouter}=await import("./server/routers/rules.selfTest.ts");
  const caller=selfTestRulesRouter.createCaller({user:{id:1,role:"admin"},req:{headers:{}},res:{}});
  await insert("forward_groups",{id:10,name:"port",groupMode:"port",groupType:"host",targetIp:"0.0.0.0",userId:1,isEnabled:1});
  await insert("forward_rules",{...rule,id:100,hostId:1,isForwardGroupTemplate:1});
  for(const id of [1,2]) {
    await insert("forward_group_members",{id:100+id,groupId:10,memberType:"host",hostId:id,priority:id,isEnabled:1});
    await insert("forward_rules",{...rule,id:110+id,hostId:id,forwardGroupRuleId:100,forwardGroupMemberId:100+id});
  }
  const first=await caller.startSelfTest({ruleId:100});
  assert.equal(first.queued,2);
  const firstRow=await db.getForwardTestById(first.id);
  assert.equal(firstRow.message,null,"probe metadata must not be shown as a result error");
  assert.equal(JSON.parse(firstRow.requestMessage).kind,"forward-group");
  await insert("forward_group_members",{id:103,groupId:10,memberType:"host",hostId:3,priority:3,isEnabled:1});
  await insert("forward_rules",{...rule,id:113,hostId:3,forwardGroupRuleId:100,forwardGroupMemberId:103});
  const next=await caller.startSelfTest({ruleId:100});
  assert.equal(next.queued,3);
  const second=await db.getForwardTestById(next.id);
  assert.equal(second.message,null,"normal port-group probes have no error message before reporting");
  assert.equal(JSON.parse(second.requestMessage).kind,"forward-group");
  const rows=await runtime.queryRaw('SELECT * FROM forward_tests WHERE batchId=? ORDER BY hostId',[second.batchId]);
  assert.deepEqual(rows.map(row=>row.hostId),[1,2,3]);
  const {Router}=await import("express");
  const router=Router();
  (await import("./server/agentSelfTestRoutes.ts")).registerAgentSelfTestRoutes(router);
  const request=async (url,hostId,body={})=>{
    let output;
    let status=200;
    const res={json:value=>output=value,status:code=>{status=code;return res;}};
    await router.stack.find(layer=>layer.route?.path===url).route.stack[0].handle({agentToken:"token-"+hostId,body},res);
    if(status!==200) throw new Error("HTTP "+status);
    return output;
  };
  await runtime.executeRaw('UPDATE forward_rules SET targetPort=8443 WHERE id=112');
  const payload=(await request("/api/agent/selftest-pull",2)).selfTests.find(test=>test.testId===rows[1].id);
  assert.equal(payload.targetPort,443,"enqueued tests cannot be redirected by later edits");
  await assert.rejects(request("/api/agent/selftest-result",1,{testId:rows[1].id,targetReachable:true,latencyMs:12}),/HTTP 404/);
  await request("/api/agent/selftest-result",2,{testId:rows[1].id,targetReachable:true,latencyMs:12});
  let latest=await db.getLatestForwardTest(100);
  assert.equal(latest.status,"running");
  let details=JSON.parse(latest.message).details;
  assert.equal(details.length,3);
  assert.equal(details.find(row=>row.fromHostId===2).latencyMs,12);
  assert.equal(details.find(row=>row.fromHostId===1).pending,true);
  await request("/api/agent/selftest-result",1,{testId:rows[0].id,targetReachable:true,latencyMs:7});
  await request("/api/agent/selftest-result",3,{testId:rows[2].id,targetReachable:false,message:"unreachable"});
  latest=await db.getLatestForwardTest(100);
  assert.equal(latest.status,"success");
  assert.equal(latest.latencyMs,12,"parallel paths are not summed");
  assert.equal(JSON.parse(latest.message).details.filter(row=>row.success).length,2);
  // Late duplicate reports cannot overwrite the completed batch.
  await request("/api/agent/selftest-result",2,{testId:rows[1].id,targetReachable:false});
  assert.equal((await db.getLatestForwardTest(100)).latencyMs,12);
  // Pure UDP uses connect, and an offline node remains visible instead of disappearing.
  await runtime.executeRaw('UPDATE forward_rules SET protocol=? WHERE forwardGroupId=10',["udp"]);
  await runtime.executeRaw('UPDATE hosts SET isOnline=0,lastHeartbeat=? WHERE id=3',[now-600]);
  await (await import("./server/agentActivity.ts")).clearAuthenticatedAgentActivity(3);
  await caller.startSelfTest({ruleId:100});
  details=JSON.parse((await db.getLatestForwardTest(100)).message).details;
  assert.equal(details.length,3);
  assert.ok(details.every(row=>row.method==="connect"));
  assert.match(details.find(row=>row.fromHostId===3).message,/离线/);
  const latestBatch=(await db.getLatestForwardTest(100)).batchId;
  await runtime.executeRaw('UPDATE forward_tests SET createdAt=?,updatedAt=? WHERE batchId=? AND status=?',[now-100,now-100,latestBatch,"pending"]);
  await (await import("./server/repositories/metricsRepository.ts")).timeoutStaleForwardTests(8);
  latest=await db.getLatestForwardTest(100);
  assert.equal(latest.status,"timeout");
  assert.ok(JSON.parse(latest.message).details.every(detail=>!detail.pending),"missing Agent reports must finish instead of spinning forever");
  const unauthorized=selfTestRulesRouter.createCaller({user:{id:9,role:"user"},req:{headers:{}},res:{}});
  await assert.rejects(unauthorized.startSelfTest({ruleId:100}),/无权操作/);
  process.exit(0);
`));

test("real heartbeats and status reports sync 7/7 structured Realm listeners, proxy protocol options, and protocol guard rules", () => isolated(fixture + String.raw`
  const express=(await import("express")).default;
  await insert("forward_groups",{id:10,name:"port",groupMode:"port",groupType:"host",targetIp:"0.0.0.0",userId:1,isEnabled:1});
  await insert("forward_group_members",{id:102,groupId:10,memberType:"host",hostId:2,priority:0,isEnabled:1});
  for(let index=0;index<7;index++) {
    await insert("forward_rules",{...rule,id:100+index,sourcePort:16000+index,hostId:2,forwardType:"realm",isForwardGroupTemplate:1});
    await insert("forward_rules",{...rule,id:200+index,sourcePort:16000+index,hostId:2,forwardType:"realm",forwardGroupRuleId:100+index,forwardGroupMemberId:102,isRunning:index<5?1:0,
      runtimeDiagnostic:index<5?null:JSON.stringify({message:"old failure",reportedAt:Date.now()})});
  }
  const app=express();app.use(express.json());app.use((req,_res,next)=>{req.agentToken="token-2";next();});
  (await import("./server/agentHeartbeatRoute.ts")).registerAgentHeartbeatRoute(app);
  (await import("./server/agentStatusRoutes.ts")).registerAgentStatusRoutes(app);
  const server=await new Promise(resolve=>{const s=app.listen(0,"127.0.0.1",()=>resolve(s));});
  const base="http://127.0.0.1:"+server.address().port;
  const beat=async()=>{
    const response=await fetch(base+"/api/agent/heartbeat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({agentVersion:"0.0.1-rc",forceReconcile:true})});
    const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body;
  };
  const reportStatus=async(ruleId,isRunning,issuedAt)=>{
    const response=await fetch(base+"/api/agent/rule-status",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ruleId,sourcePort:16000+(ruleId-200),targetPort:443,protocol:"tcp",forwardType:"realm",isRunning,issuedAt})});
    assert.equal(response.status,200);
  };
  try {
    let result=await beat();
    const actions=result.desiredState?.actions || [];
    assert.equal(actions.filter(action=>action.op==="apply" && action.portForward?.tool==="realm").length,7);
    const epoch=Date.now();
    for(let index=5;index<7;index++) await reportStatus(200+index,true,epoch);
    let children=await runtime.queryRaw('SELECT isRunning,runtimeDiagnostic FROM forward_rules WHERE forwardGroupRuleId>=100');
    assert.equal(children.filter(child=>child.isRunning).length,7);
    assert.ok(children.every(child=>!child.runtimeDiagnostic),"recovered diagnostics must be cleared");
    let summary=(await groups.getForwardGroups(undefined,{includeRuntime:true,ids:[10]}))[0].entryRuntime;
    assert.equal(summary.nodes[0].runningRuleCount,7);

    // Updating proxyProtocolSend propagates in the structured portForward spec.
    await runtime.executeRaw('UPDATE forward_rules SET proxyProtocolSend=1,proxyProtocolVersion=2,isRunning=0 WHERE id=205');
    result=await beat();
    const updatedAction=(result.desiredState?.actions || []).find(action=>action.ruleId===205&&action.op==="apply");
    assert.ok(updatedAction,"updated Realm rule must still receive an apply action");
    assert.equal(updatedAction.portForward?.proxyProtocolSend,true);
    assert.equal(updatedAction.portForward?.proxyProtocolVersion,2);

    // Enabling host-level blockHttp emits guardRules for all 7 listeners.
    await runtime.executeRaw('UPDATE hosts SET blockHttp=1 WHERE id=2');
    result=await beat();
    const guardRules=result.guardRules || [];
    assert.equal(guardRules.length,7);
    assert.ok(guardRules.every(g=>g.blockHttp===true));

    await reportStatus(206,false,Date.now()+1000);
    assert.equal((await db.getForwardRuleById(206)).isRunning,false,"explicit failure status must mark rule stopped");
  } finally {server.close();}
  process.exit(0);
`));

test("forward chain PROXY Protocol propagates asymmetrically across entry and downstream hops", () => isolated(String.raw`
  import assert from "node:assert/strict";
  const runtime=await import("./server/dbRuntime.ts");
  await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.JUSTFORWARD_TEST_DB}});
  await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
  const groups=await import("./server/repositories/forwardGroupRepository.ts");
  const insert=async(table,data)=>runtime.executeRaw('INSERT INTO "'+table+'" ('+Object.keys(data).map(k=>'"'+k+'"').join(',')+') VALUES ('+Object.keys(data).map(()=>'?').join(',')+')',Object.values(data));
  const now=Math.floor(Date.now()/1000);
  await insert("users",{id:1,username:"admin",password:"unused",role:"admin"});
  for(const id of [1,2]) await insert("hosts",{id,name:"chain-h"+id,ip:"198.51.100."+id,ipv4:"198.51.100."+id,userId:1,isOnline:1,lastHeartbeat:now,agentToken:"tok-chain-"+id});
  await insert("forward_groups",{id:50,name:"chain-pp",groupMode:"chain",groupType:"host",forwardType:"gost",targetIp:"203.0.113.50",userId:1,isEnabled:1,proxyProtocolReceive:1,proxyProtocolSend:0,proxyProtocolVersion:2});
  await insert("forward_group_members",{id:501,groupId:50,memberType:"host",hostId:1,priority:0,isEnabled:1});
  await insert("forward_group_members",{id:502,groupId:50,memberType:"host",hostId:2,priority:1,isEnabled:1});
  await insert("forward_rules",{id:500,userId:1,hostId:1,name:"tpl",forwardGroupId:50,isForwardGroupTemplate:1,forwardType:"gost",protocol:"tcp",sourcePort:21050,targetIp:"203.0.113.50",targetPort:443,isEnabled:1});

  // Case 1: Receive=true, Send=false -> hop 0 receives PROXY & strips (T,F); hop 1 expects plain TCP (F,F)
  await groups.syncForwardGroupRules(50, { deferRefresh: true });
  let hops = await runtime.queryRaw('SELECT hostId, proxyProtocolReceive, proxyProtocolSend FROM forward_rules WHERE forwardGroupRuleId=500 ORDER BY hostId ASC');
  assert.equal(hops.length, 2);
  assert.deepEqual(hops.map(h => [Number(h.hostId), !!Number(h.proxyProtocolReceive), !!Number(h.proxyProtocolSend)]), [
    [1, true, false],
    [2, false, false],
  ]);

  // Case 2: Receive=false, Send=true -> hop 0 injects PROXY (F,T); hop 1 receives & preserves PROXY without double-wrapping (T,T)
  await runtime.executeRaw('UPDATE forward_groups SET proxyProtocolReceive=0, proxyProtocolSend=1 WHERE id=50');
  await groups.syncForwardGroupRules(50, { deferRefresh: true });
  hops = await runtime.queryRaw('SELECT hostId, proxyProtocolReceive, proxyProtocolSend FROM forward_rules WHERE forwardGroupRuleId=500 ORDER BY hostId ASC');
  assert.deepEqual(hops.map(h => [Number(h.hostId), !!Number(h.proxyProtocolReceive), !!Number(h.proxyProtocolSend)]), [
    [1, false, true],
    [2, true, true],
  ]);
  await runtime.closeDatabase();
  process.exit(0);
`));
