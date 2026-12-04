import assert from "node:assert/strict";
import { test } from "node:test";
import { localeCountryHint, registerLocaleHintRoute } from "./localeHint";

test("country hints accept valid ISO codes and reject invalid values", () => {
  assert.equal(localeCountryHint("cn"), "CN");
  assert.equal(localeCountryHint("US"), "US");
  for (const value of [null, "XX", "T1", "USA", "", "US\nCN"]) {
    assert.equal(localeCountryHint(value), null);
  }
});

test("locale route exposes only country hint without database queries or setup language env", () => {
  let handler: any;
  registerLocaleHintRoute({ get(path: string, callback: any) { assert.equal(path, "/api/locale"); handler = callback; } } as any);
  let result: unknown;
  const headers = new Map<string, string>();
  handler({ ip: "127.0.0.1", headers: { "cf-ipcountry": "US" } }, {
    setHeader(key: string, value: string) { headers.set(key, value); },
    json(value: unknown) { result = value; },
  });
  assert.deepEqual(result, { country: null });
  assert.equal(headers.get("Cache-Control"), "private, no-store");
});
