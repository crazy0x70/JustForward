import assert from "node:assert/strict";
import test from "node:test";
import { assessPanelBackendUrl } from "./panelBackendUrlWarning";

test("detects missing and unparseable panel backend URLs", () => {
  assert.deepEqual(assessPanelBackendUrl(""), { level: "missing", hostname: "" });
  assert.deepEqual(assessPanelBackendUrl(null), { level: "missing", hostname: "" });
  assert.deepEqual(assessPanelBackendUrl("not-a-url"), { level: "missing", hostname: "" });
  assert.deepEqual(assessPanelBackendUrl("ftp://example.com"), { level: "missing", hostname: "" });
});

test("detects loopback and unspecified addresses unreachable by remote hosts", () => {
  for (const url of [
    "http://localhost:54321",
    "https://sub.localhost:8443",
    "http://127.0.0.1:54321",
    "http://127.0.1.1:54321",
    "http://0.0.0.0:54321",
    "http://[::1]:54321",
    "http://[::]:54321",
  ]) {
    assert.equal(assessPanelBackendUrl(url).level, "loopback", url);
  }
});

test("detects private RFC1918 and IPv6 ULA/link-local addresses", () => {
  for (const url of [
    "http://10.0.0.5:54321",
    "http://172.16.10.2:54321",
    "http://192.168.1.100:54321",
    "http://100.64.0.1:54321",
    "http://[fd00::1]:54321",
    "http://[fe80::1]:54321",
  ]) {
    assert.equal(assessPanelBackendUrl(url).level, "private", url);
  }
});

test("accepts public IPv4, public IPv6, and domains", () => {
  for (const url of [
    "https://panel.example.com",
    "http://1.2.3.4:54321",
    "https://[2001:db8::1]:54321",
    "http://172.32.0.1:54321",
  ]) {
    assert.equal(assessPanelBackendUrl(url).level, "ok", url);
  }
});
