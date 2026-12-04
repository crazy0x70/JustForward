import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPortForwardSpec,
  countingRuleModeForForwardType,
  gostRuntimeApiConfig,
  sanitizeStructuredAgentAction,
} from "./agentActionCommands";

test("buildPortForwardSpec produces structured spec for all 5 supported port-forward tools", () => {
  for (const tool of ["iptables", "nftables", "realm", "socat", "gost"] as const) {
    const spec = buildPortForwardSpec({
      ruleId: 42,
      tool,
      protocol: "both",
      listenPort: 10080,
      targetHost: "198.51.100.10",
      targetPort: 443,
      interfaceName: "eth0",
      proxyProtocolReceive: true,
      proxyProtocolSend: true,
      proxyProtocolVersion: 2,
      rateLimitMbps: 100,
    });
    assert.equal(spec.ruleId, 42);
    assert.equal(spec.tool, tool);
    assert.equal(spec.protocol, "both");
    assert.equal(spec.listenPort, 10080);
    assert.equal(spec.targetHost, "198.51.100.10");
    assert.equal(spec.targetPort, 443);
    assert.equal(spec.interfaceName, "eth0");
    assert.equal(spec.proxyProtocolReceive, true);
    assert.equal(spec.proxyProtocolSend, true);
    assert.equal(spec.proxyProtocolVersion, 2);
    assert.equal(spec.rateLimitMbps, 100);
  }
});

test("buildPortForwardSpec rejects shell metacharacters in targetHost", () => {
  assert.throws(() => buildPortForwardSpec({
    ruleId: 1,
    tool: "socat",
    listenPort: 8080,
    targetHost: "1.2.3.4; id",
    targetPort: 80,
  }), /Invalid forwarding target address/);
});

test("sanitizeStructuredAgentAction strips all legacy shell and systemd fields and jails managedConfigs", () => {
  const dirty = {
    op: "apply",
    ruleId: 7,
    forwardType: "gost-runtime-sync",
    preCommands: ["echo pwn"],
    commands: ["sh -c id"],
    postCommands: ["whoami"],
    removalCommands: ["rm -rf /"],
    removalToken: "tok",
    rollbackCommands: ["reboot"],
    svcName: "evil",
    svcNameExtra: "evil2",
    unit: "[Service]\nExecStart=/bin/sh",
    unitExtra: "bad",
    validateCommand: "id",
    pluginId: "bbr",
    fxp: { role: "entry" },
    wireGuard: { port: 51820 },
    requiresMimicEnvironment: true,
    managedConfigs: [
      { path: "/etc/justforward/runtime/gost.json", contentBase64: "e30=", format: "json", mode: 0o755, validateCommand: "evil" },
      { path: "/etc/systemd/system/evil.service", contentBase64: "e30=", format: "text", mode: 0o644 },
      { path: "/etc/justforward/realm/rule-7.toml", contentBase64: "e30=", format: "text", mode: 0o644 },
    ],
  };

  const clean = sanitizeStructuredAgentAction(dirty) as Record<string, any>;
  for (const key of [
    "preCommands", "commands", "postCommands", "removalCommands", "removalToken",
    "rollbackCommands", "svcName", "svcNameExtra", "unit", "unitExtra", "validateCommand",
    "pluginId", "fxp", "wireGuard", "requiresMimicEnvironment",
  ]) {
    assert.equal(key in clean, false, `forbidden key ${key} must be stripped`);
  }
  assert.equal(clean.managedConfigs.length, 2);
  assert.equal(clean.managedConfigs[0].path, "/etc/justforward/runtime/gost.json");
  assert.equal(clean.managedConfigs[0].mode, 0o600);
  assert.equal("validateCommand" in clean.managedConfigs[0], false);
  assert.equal(clean.managedConfigs[1].path, "/etc/justforward/realm/rule-7.toml");
  assert.equal(clean.managedConfigs[1].mode, 0o600);
});

test("countingRuleModeForForwardType and gostRuntimeApiConfig return expected values", () => {
  assert.equal(countingRuleModeForForwardType("iptables"), "kernel");
  assert.equal(countingRuleModeForForwardType("nftables"), "none");
  assert.equal(countingRuleModeForForwardType("gost"), "process");
  const api = gostRuntimeApiConfig("justforward-runtime");
  assert.deepEqual(api, {
    addr: "unix:///run/justforward-agent/gost-api/justforward-runtime.sock",
  });
  assert.equal("pathPrefix" in api, false, "GOST API must mount at /config without pathPrefix");
});
