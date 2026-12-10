import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("upgrading an online Agent reconciles structured port forwards, protocol guards, and SSE desired state", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-guard-recovery-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import { EventEmitter } from "node:events";
    import express from "express";
    const runtime = await import("./server/dbRuntime.ts");
    await runtime.connectDatabase({type:"sqlite",sqlite:{path:process.env.JUSTFORWARD_TEST_DB}});
    await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
    const {registerAgentHeartbeatRoute}=await import("./server/agentHeartbeatRoute.ts");
    const {registerAgentEventClient}=await import("./server/agentEvents.ts");
    const {decryptPayload}=await import("./server/agentCrypto.ts");
    const insert=async(table,data)=>runtime.executeRaw('INSERT INTO "'+table+'" ('+Object.keys(data).map(k=>'"'+k+'"').join(',')+') VALUES ('+Object.keys(data).map(()=>'?').join(',')+')',Object.values(data));
    const now=Math.floor(Date.now()/1000);
    await insert("users",{id:1,username:"admin",password:"unused",role:"admin"});
    await insert("users",{id:2,username:"limited",password:"unused",role:"admin",gostRateLimitIn:4,gostRateLimitOut:4});
    await insert("hosts",{id:1,name:"guard-upgrade",ip:"192.0.2.1",userId:1,isOnline:1,lastHeartbeat:now,agentVersion:"0.0.1-rc",agentToken:"guard-test-token",blockHttp:1});
    const types=["iptables","nftables","realm","socat"];
    for(const [index,forwardType] of types.entries()) await insert("forward_rules",{
      id:index+1,name:forwardType,hostId:1,userId:2,sourcePort:24000+index,
      targetIp:"192.0.2.10",targetPort:80,protocol:"both",forwardType,isEnabled:1,isRunning:1,
    });
    await insert("forward_rules",{id:9,name:"udp-iptables",hostId:1,userId:2,sourcePort:24009,targetIp:"192.0.2.10",targetPort:53,protocol:"udp",forwardType:"iptables",isEnabled:1,isRunning:1});
    await insert("forward_rules",{id:10,name:"disabled",hostId:1,userId:2,sourcePort:24010,targetIp:"192.0.2.10",targetPort:80,protocol:"tcp",forwardType:"iptables",isEnabled:0,isRunning:0});
    class Stream extends EventEmitter { frames=[]; write(frame){this.frames.push(frame);return true;} end(){} }
    const stream=new Stream();
    const client=registerAgentEventClient(1,"guard-test-token",stream);
    const app=express();app.use(express.json());app.use((req,_res,next)=>{req.agentToken="guard-test-token";next();});
    registerAgentHeartbeatRoute(app);
    const server=app.listen(0,"127.0.0.1");await new Promise(resolve=>server.once("listening",resolve));
    const beat=async(extra={})=>{
      const response=await fetch("http://127.0.0.1:"+server.address().port+"/api/agent/heartbeat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({agentVersion:"0.0.1-rc",forceReconcile:true,...extra})});
      const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body;
    };
    try {
      let body=await beat();
      const actions=body.desiredState?.actions||[];
      for(const [index,type] of types.entries()) {
        const action=actions.find(a=>a.ruleId===index+1&&a.op==="apply");
        assert.ok(action,type+" apply action must be part of reconciliation even when isRunning=1");
        if (type === "iptables" || type === "nftables") {
          assert.equal(action.forwardType,"guard","guarded direct "+type+" must delegate listening to guard without conflicting kernel DNAT");
          assert.equal(action.portForward,undefined);
        } else {
          assert.equal(action.forwardType,type);
          assert.equal(action.portForward?.tool,type);
          assert.equal(action.portForward?.rateLimitMbps,4);
        }
        const guard=body.guardRules.find(g=>g.ruleId===index+1);
        assert.ok(guard,type+" protocol guard must be present");
        assert.equal(guard.blockHttp,true);
      }
      const udpKernelAction=actions.find(a=>a.ruleId===9&&a.op==="apply");
      assert.equal(udpKernelAction?.forwardType,"iptables","unguarded UDP iptables rule still emits kernel apply");
      assert.equal(udpKernelAction?.portForward?.tool,"iptables");
      const messages=stream.frames.map(frame=>decryptPayload(JSON.parse(frame.split("data: ")[1]),"guard-test-token",{validateTimestamp:false}));
      assert.equal(messages.some(message=>message.type==="agent-desired-state"),false,"heartbeat must not push a duplicate agent-desired-state frame over SSE");
      assert.ok(!body.guardRules.some(g=>g.ruleId===10),"disabled rules must not appear in guardRules");
    } finally { client.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await runtime.closeDatabase(); }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: path.join(directory, "panel.db"), JUSTFORWARD_LOG_DIR: path.join(directory, "logs") },
    });
    assert.equal(result.status, 0, result.error?.stack || result.stderr || result.stdout);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("heartbeat coordinates protocol guard + PROXY protocol across GOST tunnels, direct GOST, and direct Realm (tcp & both), and skips legacy reverse tunnels", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-guard-proxy-matrix-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import express from "express";
    const runtime = await import("./server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
    const { registerAgentHeartbeatRoute } = await import("./server/agentHeartbeatRoute.ts");
    const insert = async (table, data) => runtime.executeRaw(
      'INSERT INTO "' + table + '" (' + Object.keys(data).map(k => '"' + k + '"').join(',') + ') VALUES (' + Object.keys(data).map(() => '?').join(',') + ')',
      Object.values(data),
    );
    const now = Math.floor(Date.now() / 1000);
    await insert("users", { id: 1, username: "admin", password: "unused", role: "admin" });
    await insert("hosts", {
      id: 1, name: "entry-guard", ip: "198.51.100.1", ipv4: "198.51.100.1",
      userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: "2.2.250",
      agentToken: "entry-guard-token", blockHttp: 1, blockSocks: 1, blockTls: 1,
    });
    await insert("hosts", {
      id: 2, name: "exit-node", ip: "198.51.100.2", ipv4: "198.51.100.2",
      userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: "2.2.250",
      agentToken: "exit-node-token",
    });

    const combos = [
      { idx: 0, receive: false, send: false },
      { idx: 1, receive: true, send: false },
      { idx: 2, receive: false, send: true },
      { idx: 3, receive: true, send: true },
    ];
    const protocols = ["tcp", "both"];

    // 4 GOST tunnels (one per receive/send combination)
    for (const c of combos) {
      const tunnelId = 10 + c.idx;
      await insert("tunnels", {
        id: tunnelId,
        name: "gost-tls-" + c.idx,
        entryHostId: 1,
        exitHostId: 2,
        mode: "tls",
        listenPort: 19000 + c.idx,
        proxyProtocolReceive: c.receive ? 1 : 0,
        proxyProtocolSend: c.send ? 1 : 0,
        proxyProtocolVersion: 2,
        userId: 1,
        isEnabled: 1,
      });
      for (const [pIdx, protocol] of protocols.entries()) {
        const ruleId = 100 + c.idx * 10 + pIdx;
        await insert("forward_rules", {
          id: ruleId,
          name: "tunnel-rule-" + ruleId,
          hostId: 1,
          tunnelId,
          userId: 1,
          sourcePort: 25000 + c.idx * 10 + pIdx,
          targetIp: "203.0.113.50",
          targetPort: 8080,
          protocol,
          forwardType: "gost",
          isEnabled: 1,
          isRunning: 1,
        });
      }
    }

    // Direct GOST & Direct Realm across all 4 combos x (tcp, both)
    for (const [fIdx, forwardType] of ["gost", "realm"].entries()) {
      for (const c of combos) {
        for (const [pIdx, protocol] of protocols.entries()) {
          const ruleId = 200 + fIdx * 100 + c.idx * 10 + pIdx;
          await insert("forward_rules", {
            id: ruleId,
            name: forwardType + "-" + ruleId,
            hostId: 1,
            userId: 1,
            sourcePort: 26000 + fIdx * 100 + c.idx * 10 + pIdx,
            targetIp: "203.0.113.60",
            targetPort: 9090,
            protocol,
            forwardType,
            proxyProtocolReceive: c.receive ? 1 : 0,
            proxyProtocolSend: c.send ? 1 : 0,
            proxyProtocolVersion: 2,
            isEnabled: 1,
            isRunning: 1,
          });
        }
      }
    }

    // Realm tunnel + guarded rule to verify apply & disable remove both target guardBackendPort
    await insert("tunnels", {
      id: 50,
      name: "realm-tcp-tunnel",
      entryHostId: 1,
      exitHostId: 2,
      mode: "realm_tcp",
      listenPort: 19500,
      userId: 1,
      isEnabled: 1,
    });
    await insert("forward_rules", {
      id: 500,
      name: "realm-tunnel-rule-500",
      hostId: 1,
      tunnelId: 50,
      tunnelExitPort: 19501,
      userId: 1,
      sourcePort: 29500,
      targetIp: "203.0.113.55",
      targetPort: 8443,
      protocol: "tcp",
      forwardType: "gost",
      isEnabled: 1,
      isRunning: 1,
    });

    // Legacy reverse tunnel row + stale running rule must be skipped cleanly
    await insert("tunnels", {
      id: 99,
      name: "legacy-reverse",
      entryHostId: 1,
      exitHostId: 2,
      mode: "tls",
      connectionDirection: "reverse",
      listenPort: 19999,
      userId: 1,
      isEnabled: 1,
    });
    await insert("forward_rules", {
      id: 990,
      name: "legacy-reverse-rule",
      hostId: 1,
      tunnelId: 99,
      userId: 1,
      sourcePort: 29990,
      targetIp: "203.0.113.99",
      targetPort: 80,
      protocol: "tcp",
      forwardType: "gost",
      isEnabled: 1,
      isRunning: 1,
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.agentToken = String(req.headers["x-agent-token"] || "");
      next();
    });
    registerAgentHeartbeatRoute(app);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const beat = async token => {
      const res = await fetch("http://127.0.0.1:" + server.address().port + "/api/agent/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-token": token },
        body: JSON.stringify({ agentVersion: "2.2.250", forceReconcile: true }),
      });
      const json = await res.json();
      assert.equal(res.status, 200, JSON.stringify(json));
      return json;
    };

    try {
      const entryBody = await beat("entry-guard-token");
      const exitBody = await beat("exit-node-token");
      const actions = entryBody.desiredState?.actions || [];
      const entryGostSync = actions.find(a => a.forwardType === "gost-runtime-sync");
      assert.ok(entryGostSync, "missing entry gost-runtime-sync action");
      const entryGostCfg = JSON.parse(Buffer.from(entryGostSync.managedConfigs[0].contentBase64, "base64").toString("utf8"));
      const services = entryGostCfg.services || [];
      const chains = entryGostCfg.chains || [];
      const exitActions = exitBody.desiredState?.actions || [];
      const exitGostSync = exitActions.find(a => a.forwardType === "gost-runtime-sync");
      const exitTunnelCfg = JSON.parse(Buffer.from(exitGostSync.managedConfigs[1].contentBase64, "base64").toString("utf8"));
      const exitTunnelServices = exitTunnelCfg.services || [];

      for (const c of combos) {
        const expectedBackend = c.send;
        for (const [pIdx, protocol] of protocols.entries()) {
          // A. GOST tunnel rules
          const tunnelRuleId = 100 + c.idx * 10 + pIdx;
          const tunnelGuard = entryBody.guardRules.find(g => g.ruleId === tunnelRuleId);
          assert.ok(tunnelGuard, "missing guardRule for tunnel rule " + tunnelRuleId);
          assert.equal(tunnelGuard.targetIp, "127.0.0.1");
          assert.equal(tunnelGuard.proxyProtocolReceive, c.receive);
          assert.equal(tunnelGuard.proxyProtocolSend, c.send);
          assert.equal(tunnelGuard.proxyProtocolVersion, 2);
          assert.equal(tunnelGuard.blockHttp, true);
          assert.equal(tunnelGuard.blockSocks, true);
          assert.equal(tunnelGuard.blockTls, true);

          const tunnelTcpSvc = services.find(s => s.name === "jf-" + tunnelRuleId + "-tcp");
          assert.ok(tunnelTcpSvc, "missing GOST TCP service for tunnel rule " + tunnelRuleId);
          assert.equal(tunnelTcpSvc.addr, "127.0.0.1:" + tunnelGuard.targetPort);
          assert.equal(tunnelTcpSvc.metadata?.proxyProtocol, expectedBackend ? "2" : undefined);
          assert.equal(tunnelTcpSvc.handler?.metadata?.proxyProtocol, expectedBackend ? "2" : undefined);
          if (protocol === "both") {
            const tunnelUdpSvc = services.find(s => s.name === "jf-" + tunnelRuleId + "-udp");
            assert.ok(tunnelUdpSvc, "missing GOST UDP service for tunnel rule " + tunnelRuleId);
            assert.equal(tunnelUdpSvc.addr, "127.0.0.1:" + tunnelGuard.targetPort);
            assert.equal(tunnelUdpSvc.metadata?.proxyProtocol, undefined);
            assert.equal(tunnelUdpSvc.handler?.metadata?.proxyProtocol, undefined);
          }

          // B. Direct GOST rules
          const directGostId = 200 + c.idx * 10 + pIdx;
          const gostGuard = entryBody.guardRules.find(g => g.ruleId === directGostId);
          assert.ok(gostGuard, "missing guardRule for direct GOST " + directGostId);
          assert.equal(gostGuard.targetIp, "127.0.0.1");
          assert.equal(gostGuard.proxyProtocolReceive, c.receive);
          assert.equal(gostGuard.proxyProtocolSend, c.send);
          assert.equal(gostGuard.proxyProtocolVersion, 2);

          const directTcpSvc = services.find(s => s.name === "jf-" + directGostId + "-tcp");
          assert.ok(directTcpSvc, "missing GOST TCP service for direct rule " + directGostId);
          assert.equal(directTcpSvc.addr, "127.0.0.1:" + gostGuard.targetPort);
          assert.equal(directTcpSvc.metadata?.proxyProtocol, expectedBackend ? "2" : undefined);
          assert.equal(directTcpSvc.handler?.metadata?.proxyProtocol, expectedBackend ? "2" : undefined);
          if (protocol === "both") {
            const directUdpSvc = services.find(s => s.name === "jf-" + directGostId + "-udp");
            assert.ok(directUdpSvc, "missing GOST UDP service for direct rule " + directGostId);
            assert.equal(directUdpSvc.metadata?.proxyProtocol, undefined);
            assert.equal(directUdpSvc.handler?.metadata?.proxyProtocol, undefined);
          }
          const gostAction = actions.find(a => a.ruleId === directGostId && a.op === "apply");
          assert.equal(gostAction?.portForward?.proxyProtocolReceive, expectedBackend);
          assert.equal(gostAction?.portForward?.proxyProtocolSend, expectedBackend);

          // C. Direct Realm rules
          const directRealmId = 300 + c.idx * 10 + pIdx;
          const realmGuard = entryBody.guardRules.find(g => g.ruleId === directRealmId);
          assert.ok(realmGuard, "missing guardRule for direct Realm " + directRealmId);
          assert.equal(realmGuard.targetIp, "127.0.0.1");
          assert.equal(realmGuard.proxyProtocolReceive, c.receive);
          assert.equal(realmGuard.proxyProtocolSend, c.send);
          assert.equal(realmGuard.proxyProtocolVersion, 2);

          const realmAction = actions.find(a => a.ruleId === directRealmId && a.op === "apply");
          assert.ok(realmAction, "missing apply action for direct Realm " + directRealmId);
          assert.equal(realmAction.portForward?.tool, "realm");
          assert.equal(realmAction.portForward?.bindIp, "127.0.0.1");
          assert.equal(realmAction.portForward?.listenPort, realmGuard.targetPort);
          assert.equal(realmAction.portForward?.proxyProtocolReceive, expectedBackend);
          assert.equal(realmAction.portForward?.proxyProtocolSend, expectedBackend);
          assert.equal(realmAction.portForward?.proxyProtocolVersion, 2);
        }
      }

      // Legacy reverse tunnel must be completely omitted from runtime & probes, and stale rule removed
      assert.equal((entryBody.tunnelProbes || []).some(p => p.tunnelId === 99), false);
      assert.equal((exitBody.tunnelProbes || []).some(p => p.tunnelId === 99), false);
      assert.equal(exitTunnelServices.some(s => String(s.name).includes("jf-tunnel-exit-99")), false);
      assert.equal(chains.some(ch => ch.name === "chain-tunnel-990"), false);
      assert.equal(entryBody.guardRules.some(g => g.ruleId === 990), false);
      const revRemove = actions.find(a => a.ruleId === 990);
      assert.equal(revRemove?.op, "remove", "stale running rule on retired reverse tunnel must emit remove");

      // Disabling a guarded Realm tunnel rule (and direct Realm rule) must emit op="remove" against its local guardBackendPort (not sourcePort)
      const beforeRealmTunnelGuard = entryBody.guardRules.find(g => g.ruleId === 500);
      assert.ok(beforeRealmTunnelGuard, "expected active guardRule for Realm tunnel rule 500");
      assert.equal(beforeRealmTunnelGuard.backendForwardType, "realm");
      const beforeDirectRealmGuard = entryBody.guardRules.find(g => g.ruleId === 300);
      assert.ok(beforeDirectRealmGuard, "expected active guardRule for direct Realm rule 300");

      await runtime.executeRaw('UPDATE "forward_rules" SET "isEnabled" = 0 WHERE "id" IN (500, 300)');
      const afterDisableBody = await beat("entry-guard-token");
      for (const [rid, guard] of [[500, beforeRealmTunnelGuard], [300, beforeDirectRealmGuard]]) {
        const disableRealmAction = (afterDisableBody.desiredState?.actions || []).find(a => a.ruleId === rid && a.op === "remove");
        assert.ok(disableRealmAction, "expected remove action when guarded Realm rule " + rid + " is disabled");
        assert.equal(disableRealmAction.portForward?.tool, "realm");
        assert.equal(disableRealmAction.portForward?.listenPort, guard.backendPort, "Realm remove must target guardBackendPort");
        assert.notEqual(disableRealmAction.portForward?.listenPort, disableRealmAction.sourcePort);
        assert.equal(afterDisableBody.guardRules.some(g => g.ruleId === rid), false);
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: path.join(directory, "panel.db"), JUSTFORWARD_LOG_DIR: path.join(directory, "logs") },
    });
    assert.equal(result.status, 0, result.error?.stack || result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("heartbeat occupiedPorts causes allocateGuardBackendPort to skip ports bound by co-located Agents and preserves remove target", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-guard-occupied-avoidance-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import express from "express";
    const runtime = await import("./server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
    const { allocateGuardBackendPort, registerAgentHeartbeatRoute } = await import("./server/agentHeartbeatRoute.ts");
    const { resetHostOccupiedPortsForTest } = await import("./server/hostOccupiedPorts.ts");

    const insert = async (table, data) => runtime.executeRaw(
      'INSERT INTO "' + table + '" (' + Object.keys(data).map(k => '"' + k + '"').join(',') + ') VALUES (' + Object.keys(data).map(() => '?').join(',') + ')',
      Object.values(data),
    );
    const now = Math.floor(Date.now() / 1000);
    await insert("users", { id: 1, username: "admin", password: "unused", role: "admin" });
    await insert("hosts", {
      id: 1, name: "coexist-guard-host", ip: "198.51.100.50", ipv4: "198.51.100.50",
      userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: "2.2.250",
      agentToken: "coexist-guard-token", blockHttp: 1,
    });
    await insert("forward_rules", {
      id: 1, name: "guarded-realm-1", hostId: 1, userId: 1,
      sourcePort: 24501, targetIp: "203.0.113.10", targetPort: 8080,
      protocol: "tcp", forwardType: "realm", isEnabled: 1, isRunning: 1,
    });
    await insert("forward_rules", {
      id: 2, name: "guarded-gost-2", hostId: 1, userId: 1,
      sourcePort: 24502, targetIp: "203.0.113.11", targetPort: 8443,
      protocol: "both", forwardType: "gost", isEnabled: 1, isRunning: 1,
    });

    const defaultPort1 = allocateGuardBackendPort(1, new Set());
    const defaultPort2 = allocateGuardBackendPort(2, new Set());
    const expectedPort1 = 40000 + ((defaultPort1 - 40000 + 2) % 20000);
    const expectedPort2 = 40000 + ((defaultPort2 - 40000 + 1) % 20000);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.agentToken = "coexist-guard-token";
      next();
    });
    registerAgentHeartbeatRoute(app);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));

    const beat = async (occupiedPorts) => {
      const res = await fetch("http://127.0.0.1:" + server.address().port + "/api/agent/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentVersion: "2.2.250",
          forceReconcile: true,
          ...(occupiedPorts !== undefined ? { occupiedPorts } : {}),
        }),
      });
      const json = await res.json();
      assert.equal(res.status, 200, JSON.stringify(json));
      return json;
    };

    try {
      // Another panel's Agent on the same host already bound defaultPort1, defaultPort1+1 (TCP) and defaultPort2 (UDP)
      const occupied = {
        tcp: [defaultPort1, 40000 + ((defaultPort1 - 40000 + 1) % 20000)],
        udp: [defaultPort2],
      };
      const body = await beat(occupied);
      const guard1 = body.guardRules.find(g => g.ruleId === 1);
      const guard2 = body.guardRules.find(g => g.ruleId === 2);
      assert.ok(guard1 && guard2, "expected guardRules for both rules");
      assert.equal(guard1.backendPort, expectedPort1, "guard backend port for rule 1 must skip occupied TCP ports");
      assert.equal(guard2.backendPort, expectedPort2, "guard backend port for rule 2 must skip occupied UDP port");

      const actions = body.desiredState?.actions || [];
      const realmApply = actions.find(a => a.ruleId === 1 && a.op === "apply");
      assert.equal(realmApply?.portForward?.listenPort, expectedPort1);
      const gostSync = actions.find(a => a.forwardType === "gost-runtime-sync");
      const gostCfg = JSON.parse(Buffer.from(gostSync.managedConfigs[0].contentBase64, "base64").toString("utf8"));
      const gostTcpSvc = (gostCfg.services || []).find(s => s.name === "jf-2-tcp");
      assert.equal(gostTcpSvc?.addr, "127.0.0.1:" + expectedPort2);

      // Omitting occupiedPorts on subsequent heartbeat keeps snapshot intact; disabling rule 1 emits remove on expectedPort1
      await runtime.executeRaw('UPDATE "forward_rules" SET "isEnabled" = 0 WHERE "id" = 1');
      const afterDisable = await beat(undefined);
      const realmRemove = (afterDisable.desiredState?.actions || []).find(a => a.ruleId === 1 && a.op === "remove");
      assert.ok(realmRemove, "expected remove action for disabled rule 1");
      assert.equal(realmRemove.portForward?.listenPort, expectedPort1);
    } finally {
      resetHostOccupiedPortsForTest();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: path.join(directory, "panel.db"), JUSTFORWARD_LOG_DIR: path.join(directory, "logs") },
    });
    assert.equal(result.status, 0, result.error?.stack || result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("heartbeat emits forwardGroupHealth, gates multi-exit on loadBalanceEnabled, and elects healthy secondary exit for rule latency probes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "justforward-hb-health-multiexit-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    import express from "express";
    const runtime = await import("./server/dbRuntime.ts");
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.JUSTFORWARD_TEST_DB } });
    await (await import("./server/dbSchema.ts")).ensureDatabaseSchema();
    const { registerAgentHeartbeatRoute } = await import("./server/agentHeartbeatRoute.ts");
    const insert = async (table, data) => runtime.executeRaw(
      'INSERT INTO "' + table + '" (' + Object.keys(data).map(k => '"' + k + '"').join(',') + ') VALUES (' + Object.keys(data).map(() => '?').join(',') + ')',
      Object.values(data),
    );
    const now = Math.floor(Date.now() / 1000);
    await insert("users", { id: 1, username: "admin", password: "unused", role: "admin" });
    await insert("hosts", { id: 1, name: "entry-1", ip: "198.51.100.1", ipv4: "198.51.100.1", userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: "2.2.250", agentToken: "tok-h1" });
    await insert("hosts", { id: 2, name: "exit-primary-offline", ip: "198.51.100.2", ipv4: "198.51.100.2", userId: 1, isOnline: 0, lastHeartbeat: now - 600, agentVersion: "2.2.250", agentToken: "tok-h2" });
    await insert("hosts", { id: 3, name: "exit-backup-online", ip: "198.51.100.3", ipv4: "198.51.100.3", userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: "2.2.250", agentToken: "tok-h3" });

    // Failover group (non-China) with direct rule + tunnel rule
    await insert("forward_groups", {
      id: 70, name: "fg-fast-health", groupMode: "failover", groupType: "host",
      userId: 1, isEnabled: 1, failoverSeconds: 25, recoverSeconds: 75, chinaHealthCheckEnabled: 0, targetIp: "203.0.113.70",
    });
    await insert("forward_group_members", { id: 701, groupId: 70, memberType: "host", hostId: 1, priority: 0, isEnabled: 1 });
    await insert("forward_rules", {
      id: 700, name: "direct-fg-rule", hostId: 1, userId: 1, forwardGroupId: 70, forwardGroupMemberId: 701,
      sourcePort: 27100, targetIp: "203.0.113.70", targetPort: 443, protocol: "tcp", forwardType: "gost", isEnabled: 1,
    });

    // Multi-exit tunnel initially with loadBalanceEnabled=0
    await insert("tunnels", {
      id: 80, name: "multi-exit-tunnel", entryHostId: 1, exitHostId: 2, listenPort: 28000,
      mode: "tls", userId: 1, isEnabled: 1, loadBalanceEnabled: 0, loadBalanceStrategy: "fallback",
    });
    await insert("tunnel_exit_nodes", { id: 801, tunnelId: 80, seq: 1, hostId: 3, listenPort: 28001, isEnabled: 1 });
    await insert("forward_rules", {
      id: 800, name: "tunnel-fg-rule", hostId: 1, tunnelId: 80, userId: 1, forwardGroupId: 70, forwardGroupMemberId: 701,
      sourcePort: 27200, targetIp: "203.0.113.80", targetPort: 8443, protocol: "tcp", forwardType: "gost", isEnabled: 1,
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.agentToken = String(req.headers["x-agent-token"] || ""); next(); });
    registerAgentHeartbeatRoute(app);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const beat = async (token, extra = {}) => {
      const res = await fetch("http://127.0.0.1:" + server.address().port + "/api/agent/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-token": token },
        body: JSON.stringify({ agentVersion: "2.2.250", forceReconcile: true, ...extra }),
      });
      const json = await res.json();
      assert.equal(res.status, 200, JSON.stringify(json));
      return json;
    };
    const decodeGost = body => {
      const sync = (body.desiredState?.actions || []).find(a => a.forwardType === "gost-runtime-sync");
      return Buffer.from(sync.managedConfigs[0].contentBase64, "base64").toString("utf8");
    };
    try {
      // Capability gating (#18): modern Agent gets ip-access-limit-sync only; legacy Agent gets port-access-limit-sync only.
      const hbModernLimits = await beat("tok-h1", { portAccessLimitsSupported: true, ipAccessLimitsSupported: true });
      const modernTypes = (hbModernLimits.desiredState?.actions || []).map(a => a.forwardType);
      assert.equal(modernTypes.includes("ip-access-limit-sync"), true);
      assert.equal(modernTypes.includes("port-access-limit-sync"), false, "modern Agent must not receive conflicting port-access-limit-sync");

      const hbLegacyLimits = await beat("tok-h1", { portAccessLimitsSupported: true, ipAccessLimitsSupported: false });
      const legacyTypes = (hbLegacyLimits.desiredState?.actions || []).map(a => a.forwardType);
      assert.equal(legacyTypes.includes("port-access-limit-sync"), true);
      assert.equal(legacyTypes.includes("ip-access-limit-sync"), false, "legacy Agent must receive port-access-limit-sync only");

      const hb1DisabledLb = hbModernLimits;
      const directRunning = (hb1DisabledLb.runningRules || []).find(r => r.ruleId === 700);
      assert.deepEqual(directRunning?.forwardGroupHealth, { groupId: 70, memberId: 701, failoverSeconds: 25, recoverSeconds: 75 });
      const directProbe = (hb1DisabledLb.ruleLatencyProbes || []).find(p => p.ruleId === 700);
      assert.deepEqual(directProbe?.forwardGroupHealth, { groupId: 70, memberId: 701, failoverSeconds: 25, recoverSeconds: 75 });
      // With loadBalanceEnabled=0, entry GOST config must NOT route to extra exit host 3 (198.51.100.3:28001)
      const gostOff = decodeGost(hb1DisabledLb);
      assert.ok(gostOff.includes("198.51.100.2:28000"));
      assert.ok(!gostOff.includes("198.51.100.3:28001"), "extra exit must not be dialed when loadBalanceEnabled=0");

      // Enable loadBalanceEnabled=1: entry dials both exits, and online backup exit host 3 is elected to probe rule 800
      await runtime.executeRaw('UPDATE "tunnels" SET "loadBalanceEnabled" = 1 WHERE "id" = 80');
      const hb1EnabledLb = await beat("tok-h1");
      assert.ok(decodeGost(hb1EnabledLb).includes("198.51.100.3:28001"), "extra exit must be dialed when loadBalanceEnabled=1");
      const hb3BackupExit = await beat("tok-h3");
      const tunnelProbe = (hb3BackupExit.ruleLatencyProbes || []).find(p => p.ruleId === 800);
      assert.ok(tunnelProbe, "online secondary exit host 3 must be elected to emit tunnel rule latency probe while primary exit host 2 is offline");
      assert.deepEqual(tunnelProbe.forwardGroupHealth, { groupId: 70, memberId: 701, failoverSeconds: 25, recoverSeconds: 75 });

      // Disabled entryGroup (#19): extra entry host 4 in a disabled entry group must NOT receive tunnel probes or entry rules.
      await insert("hosts", { id: 4, name: "disabled-entry-member", ip: "198.51.100.4", ipv4: "198.51.100.4", userId: 1, isOnline: 1, lastHeartbeat: now, agentVersion: "2.2.250", agentToken: "tok-h4" });
      await insert("forward_groups", {
        id: 90, name: "disabled-entry-grp", groupMode: "entry", groupType: "host",
        userId: 1, isEnabled: 0, targetIp: "0.0.0.0",
      });
      await insert("forward_group_members", { id: 901, groupId: 90, memberType: "host", hostId: 1, priority: 0, isEnabled: 1 });
      await insert("forward_group_members", { id: 902, groupId: 90, memberType: "host", hostId: 4, priority: 1, isEnabled: 1 });
      await runtime.executeRaw('UPDATE "tunnels" SET "entryGroupId" = 90 WHERE "id" = 80');
      const hb4DisabledEntry = await beat("tok-h4");
      assert.equal((hb4DisabledEntry.tunnelProbes || []).some(p => Number(p.tunnelId) === 80), false, "host in disabled entryGroup must not receive tunnel probes");
      assert.equal((hb4DisabledEntry.runningRules || []).some(r => Number(r.ruleId) === 800), false, "host in disabled entryGroup must not receive tunnel entry rules");
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await runtime.closeDatabase();
    }
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, DATABASE_TYPE: "sqlite", JUSTFORWARD_TEST_DB: path.join(directory, "panel.db"), JUSTFORWARD_LOG_DIR: path.join(directory, "logs") },
    });
    assert.equal(result.status, 0, result.error?.stack || result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
