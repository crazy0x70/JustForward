import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BUILTIN_AVATARS,
  builtinAvatarPath,
  builtinAvatarValue,
  isIdenticonAvatarValue,
  isValidAvatarValue,
  migrateLegacyAvatarValue,
  randomBuiltinAvatarValue,
  renderIdenticonSvg,
} from "@shared/avatar";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "@/i18n";
import { avatarSrc } from "@/lib/avatar";
import { AvatarPicker } from "./AvatarPicker";

test("picker shows all twenty deterministic pixel identicon avatars, with bilingual accessible selection", async () => {
  const previous = getLanguagePreference();
  try {
    for (const language of ["zh-CN", "en"] as const) {
      setLanguagePreference(language);
      await initializeLanguage();
      const value = builtinAvatarValue("grid-07");
      const html = renderToStaticMarkup(<AvatarPicker value={value} onChange={() => {}} />);
      assert.equal((html.match(/aria-pressed=/g) || []).length, 20);
      assert.equal((html.match(/aria-pressed="true"/g) || []).length, 1);
      assert.equal((html.match(/<img /g) || []).length, 20);
      for (const avatar of BUILTIN_AVATARS) {
        const src = builtinAvatarPath(builtinAvatarValue(avatar.id));
        assert.match(src, /^data:image\/svg\+xml;utf8,/);
        assert.ok(html.includes(src));
        assert.ok(html.includes(`aria-label="${language === "en" ? avatar.nameEn : avatar.name}"`));
      }
      assert.match(html, /type="file"[^>]*accept="image\/png,image\/jpeg,image\/webp,image\/gif"/);
      assert.match(html, /grid-cols-5/);
      if (language === "en") {
        assert.doesNotMatch(html, /\p{Script=Han}/u);
        assert.match(html, /Upload/);
        assert.match(html, /Random/);
      }
    }
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("identicons are deterministic, symmetric, non-empty, and random generates fresh identicon seeds", () => {
  const a = randomBuiltinAvatarValue();
  const b = randomBuiltinAvatarValue(a);
  assert.ok(isIdenticonAvatarValue(a));
  assert.ok(isIdenticonAvatarValue(b));
  assert.match(a, /^identicon:[0-9a-f]{10}$/);
  assert.notEqual(a, b);
  assert.equal(isValidAvatarValue(a), true);
  assert.equal(avatarSrc(a), builtinAvatarPath(a));
  assert.equal(avatarSrc(a), avatarSrc(a));
  assert.match(avatarSrc(a), /^data:image\/svg\+xml;utf8,/);

  // Check all 20 presets generate unique, valid, >=4-cell SVGs
  const svgs = new Set(BUILTIN_AVATARS.map((item) => renderIdenticonSvg(item.id)));
  assert.equal(svgs.size, 20);
  for (const svg of svgs) {
    assert.ok(svg.includes('fill="#f0f3f6"'));
    const rectMatches = svg.match(/<rect /g) || [];
    // 1 background rect + at least 4 pixel cells
    assert.ok(rectMatches.length >= 5, `expected >= 4 pixel cells, got ${rectMatches.length - 1}`);
  }
});

test("uploaded images survive editing and legacy avatars resolve to deterministic identicon SVGs", () => {
  const uploaded = "data:image/png;base64,YQ==";
  assert.equal(avatarSrc(uploaded), uploaded);
  const html = renderToStaticMarkup(<AvatarPicker value={uploaded} onChange={() => {}} disabled />);
  assert.doesNotMatch(html, /aria-pressed="true"/);
  assert.equal((html.match(/aria-pressed=/g) || []).length, 20);
  for (const value of ["", "avataaars:legacy", "multiavatar:legacy", "preset:legacy"]) {
    const resolved = avatarSrc(value, 12);
    assert.match(resolved, /^data:image\/svg\+xml;utf8,/);
    assert.equal(resolved, builtinAvatarPath(migrateLegacyAvatarValue(value, 12)));
  }
});
