import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatRealmBalance,
  isRealmTunnelMode,
  planRealmTunnelTransport,
  realmTunnelSupportsUdp,
  renderRealmTunnelExitToml,
  sanitizeRealmTunnelDomain,
} from "./realmTunnelProtocol";

describe("realmTunnelProtocol", () => {
  it("recognizes all realm tunnel modes and UDP capability", () => {
    assert.equal(isRealmTunnelMode("realm_tls"), true);
    assert.equal(isRealmTunnelMode("realm_wss"), true);
    assert.equal(isRealmTunnelMode("realm_ws"), true);
    assert.equal(isRealmTunnelMode("realm_tcp"), true);
    assert.equal(isRealmTunnelMode("tls"), false);
    assert.equal(realmTunnelSupportsUdp("realm_tcp"), true);
    assert.equal(realmTunnelSupportsUdp("realm_tls"), false);
    assert.equal(realmTunnelSupportsUdp("realm_wss"), false);
  });

  it("plans matching entry and exit transports with deterministic secret ws path", () => {
    const wss = planRealmTunnelTransport({ id: 7, mode: "realm_wss", certDomain: "cdn.example.com" }, "secret-seed");
    assert.match(wss.wsPath, /^\/jf-[a-f0-9]{12}$/);
    assert.equal(wss.entryRemoteTransport, `ws;host=cdn.example.com;path=${wss.wsPath};tls;sni=cdn.example.com;insecure`);
    assert.equal(wss.exitListenTransport, `ws;host=cdn.example.com;path=${wss.wsPath};tls;servername=cdn.example.com`);

    const tls = planRealmTunnelTransport({ id: 8, mode: "realm_tls", certDomain: "invalid domain!@#" }, "secret-seed");
    assert.equal(tls.sniHost, "www.bing.com");
    assert.equal(tls.entryRemoteTransport, "tls;sni=www.bing.com;insecure");
    assert.equal(tls.exitListenTransport, "tls;servername=www.bing.com");

    const tcp = planRealmTunnelTransport({ id: 9, mode: "realm_tcp" }, "secret-seed");
    assert.equal(tcp.entryRemoteTransport, "");
    assert.equal(tcp.exitListenTransport, "");
    assert.equal(tcp.supportsUdp, true);
  });

  it("sanitizes domains and renders clean realm exit TOML", () => {
    assert.equal(sanitizeRealmTunnelDomain("https://Edge.Example.org:443/path"), "edge.example.org");
    const toml = renderRealmTunnelExitToml([
      { listenPort: 22001, remoteAddr: "127.0.0.1:9", listenTransport: "tls;servername=www.bing.com" },
      { listenPort: 22002, remoteAddr: "198.51.100.10:443", listenTransport: "tls;servername=www.bing.com" },
    ]);
    assert.match(toml, /tcp_timeout = 5/);
    assert.match(toml, /listen = "\[::0\]:22001"/);
    assert.match(toml, /remote = "198\.51\.100\.10:443"/);
    assert.match(toml, /listen_transport = "tls;servername=www\.bing\.com"/);
  });

  it("maps fallback/HA failover strategies to hardened Realm ha strategy while preserving roundrobin and iphash", () => {
    assert.equal(formatRealmBalance("fallback", 2), "ha: 1, 1");
    assert.equal(formatRealmBalance("fifo", 3), "ha: 1, 1, 1");
    assert.equal(formatRealmBalance("ha", 2), "ha: 1, 1");
    assert.equal(formatRealmBalance("failover", 2), "ha: 1, 1");
    assert.equal(formatRealmBalance("ip_hash", 2), "iphash: 1, 1");
    assert.equal(formatRealmBalance("round_robin", 2), "roundrobin: 1, 1");
    assert.equal(formatRealmBalance("fallback", 1), "");
  });
});
