import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import test from "node:test";
import {
  BUILTIN_AVATARS,
  builtinAvatarForSeed,
  builtinAvatarPath,
  builtinAvatarValue,
  isBuiltinAvatarValue,
  isIdenticonAvatarValue,
  isValidAvatarValue,
  migrateLegacyAvatarValue,
  normalizeAvatarValue,
  randomBuiltinAvatarValue,
  renderIdenticonSvg,
} from "./avatar";

test("twenty unique presets render deterministic pixel identicon SVG data URLs with no bundled WebP presets", () => {
  assert.equal(BUILTIN_AVATARS.length, 20);
  assert.equal(new Set(BUILTIN_AVATARS.map((avatar) => avatar.id)).size, 20);
  assert.equal(existsSync("client/public/avatars") ? readdirSync("client/public/avatars").filter((file) => file.endsWith(".webp")).length : 0, 0);
  const rendered = new Set<string>();
  for (const avatar of BUILTIN_AVATARS) {
    const value = builtinAvatarValue(avatar.id);
    assert.equal(isBuiltinAvatarValue(value), true);
    assert.equal(normalizeAvatarValue(value), value);
    assert.match(avatar.name, /\p{Script=Han}/u);
    assert.doesNotMatch(avatar.nameEn, /\p{Script=Han}/u);
    const dataUrl = builtinAvatarPath(value);
    assert.match(dataUrl, /^data:image\/svg\+xml;utf8,/);
    assert.equal(dataUrl, builtinAvatarPath(value));
    rendered.add(dataUrl);
    const svg = renderIdenticonSvg(avatar.id);
    assert.ok(svg.includes('fill="#f0f3f6"'));
    assert.ok((svg.match(/<rect /g) || []).length >= 5);
  }
  assert.equal(rendered.size, 20);
});

test("preset validation accepts identicons and rejects arbitrary paths and unsafe image sources", () => {
  assert.equal(isValidAvatarValue("identicon:abc_123-XYZ"), true);
  assert.equal(isIdenticonAvatarValue("identicon:abc_123-XYZ"), true);
  assert.equal(normalizeAvatarValue("identicon:abc_123-XYZ"), "identicon:abc_123-XYZ");
  for (const value of [
    "builtin:unknown",
    "builtin:../panda",
    "builtin:panda.webp",
    "/avatars/panda.webp",
    "https://example.com/a.png",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "builtin:PANDA",
    "identicon:bad/seed",
    "identicon:",
  ]) {
    assert.equal(isValidAvatarValue(value), false, value);
    assert.equal(normalizeAvatarValue(value), null);
    assert.match(builtinAvatarPath(value, 1), /^data:image\/svg\+xml;utf8,/);
  }
});

test("old generated avatars map stably, without losing uploaded avatars", () => {
  for (const old of ["avataaars:old-user", "multiavatar:old-user", "preset:old-user"]) {
    assert.equal(isValidAvatarValue(old), true);
    assert.equal(isBuiltinAvatarValue(migrateLegacyAvatarValue(old)), true);
    assert.equal(builtinAvatarPath(old), builtinAvatarPath(migrateLegacyAvatarValue(old)));
    assert.equal(migrateLegacyAvatarValue(old), builtinAvatarForSeed("old-user"));
  }
  assert.equal(migrateLegacyAvatarValue(null, "user-10"), builtinAvatarForSeed("user-10"));
  for (const type of ["png", "jpeg", "webp", "gif"]) {
    const uploaded = `data:image/${type};base64,YQ==`;
    assert.equal(migrateLegacyAvatarValue(uploaded, 10), uploaded);
    assert.equal(normalizeAvatarValue(uploaded), uploaded);
  }
  assert.equal(isValidAvatarValue(`data:image/png;base64,${"YQ==".repeat(20_000)}`), false);
});

test("random selection generates fresh identicon seeds and excludes current selection", () => {
  const seen = new Set<string>();
  for (const preset of BUILTIN_AVATARS) {
    const current = builtinAvatarValue(preset.id);
    for (let i = 0; i < 5; i++) {
      const next = randomBuiltinAvatarValue(current);
      assert.equal(isIdenticonAvatarValue(next), true);
      assert.equal(isBuiltinAvatarValue(next), true);
      assert.match(next, /^identicon:[0-9a-f]{10}$/);
      assert.notEqual(next, current);
      seen.add(next);
    }
  }
  assert.ok(seen.size > 80);
});
