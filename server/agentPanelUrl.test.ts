import assert from "node:assert/strict";
import test from "node:test";
import type { Request } from "express";
import { normalizePanelUrl, resolvePanelUrlFromRequest, resolveRequestPanelUrl } from "./agentPanelUrl";
import { ENV } from "./env";

function request(headers: Record<string, string | string[] | undefined>, protocol = "http") {
  return {
    headers,
    protocol,
    get(name: string) {
      if (name.toLowerCase() === "host") return String(headers.host || "");
      return undefined;
    },
  } as unknown as Request;
}

test("configured panel URL is validated and keeps a base path", () => {
  assert.equal(normalizePanelUrl(" https://panel.example.com/justforward/ "), "https://panel.example.com/justforward");
  assert.equal(normalizePanelUrl("javascript:alert(1)"), "");
  assert.equal(normalizePanelUrl("https://user:pass@panel.example.com"), "");
  assert.equal(normalizePanelUrl("https://panel.example.com/?redirect=bad"), "");
});

test("request panel URL uses the first trusted proxy values", () => {
  const req = request({
    host: "127.0.0.1:54321",
    "x-forwarded-proto": "https, http",
    "x-forwarded-host": "panel.example.com, internal.local",
    "x-forwarded-port": "443",
    "x-forwarded-prefix": "/justforward",
  });
  assert.equal(resolveRequestPanelUrl(req), "https://panel.example.com/justforward");
});

test("request panel URL adds a non-default forwarded port", () => {
  const req = request({
    host: "internal:54321",
    "x-forwarded-proto": "https",
    "x-forwarded-host": "panel.example.com",
    "x-forwarded-port": "8443",
  });
  assert.equal(resolveRequestPanelUrl(req), "https://panel.example.com:8443");
});

test("unsafe host and prefix values are ignored", () => {
  assert.equal(resolveRequestPanelUrl(request({ host: "panel.example.com/path" })), "");
  assert.equal(resolveRequestPanelUrl(request({ host: "panel.example.com", "x-forwarded-prefix": "/../admin" })), "http://panel.example.com");
});

test("configured panel URL preserves an explicit port different from the web request port", () => {
  const req = request({ host: "192.168.1.10:54321" });
  assert.equal(
    resolveRequestPanelUrl(req, "http://192.168.1.10:54322", 54323),
    "http://192.168.1.10:54322",
  );
});

test("backend port override replaces the web port when panelPublicUrl is empty", () => {
  assert.equal(
    resolveRequestPanelUrl(request({ host: "192.168.1.10:8080" }), "", 54322),
    "http://192.168.1.10:54322",
  );
  assert.equal(
    resolveRequestPanelUrl(request({ host: "[2001:db8::1]:8080" }), "", 54322),
    "http://[2001:db8::1]:54322",
  );
  assert.equal(
    resolveRequestPanelUrl(request({ host: "192.168.1.10:8080" }), "", 80),
    "http://192.168.1.10",
  );
});

test("resolvePanelUrlFromRequest defaults direct HTTP requests to dedicated Agent port 54322 without breaking HTTPS reverse proxies", () => {
  const prevPortManagement = ENV.portManagement;
  const prevBackendPort = ENV.backendPort;
  const prevPublicBackendPort = ENV.publicBackendPort;
  try {
    ENV.portManagement = "docker";
    ENV.backendPort = 54322;
    ENV.publicBackendPort = 0;

    assert.equal(
      resolvePanelUrlFromRequest(request({ host: "192.168.1.10:54321" })),
      "http://192.168.1.10:54322",
    );
    assert.equal(
      resolvePanelUrlFromRequest(request({ host: "panel.example.com", "x-forwarded-proto": "https", "x-forwarded-host": "panel.example.com" })),
      "https://panel.example.com",
    );
    assert.equal(
      resolvePanelUrlFromRequest(request({ host: "panel.example.com" }, "https")),
      "https://panel.example.com",
    );
    assert.equal(
      resolvePanelUrlFromRequest(request({ host: "192.168.1.10:54321" }), "https://agent.example.com"),
      "https://agent.example.com",
    );
  } finally {
    ENV.portManagement = prevPortManagement;
    ENV.backendPort = prevBackendPort;
    ENV.publicBackendPort = prevPublicBackendPort;
  }
});
