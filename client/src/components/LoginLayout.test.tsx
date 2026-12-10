import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import { LoginLayout } from "./LoginLayout";
import LanguageSelector from "./LanguageSelector";
import ThemeSwitcher from "./ThemeSwitcher";
import { ThemeProvider } from "@/contexts/ThemeContext";
import { loginContentMotion } from "@/lib/loginTransition";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "@/i18n";

test("login layout renders ink console design with single custom logo and version", async () => {
  const previous = getLanguagePreference();
  try {
    for (const language of ["zh-CN", "en"] as const) {
      setLanguagePreference(language);
      await initializeLanguage();
      const html = renderToStaticMarkup(
        <Router ssrPath="/login">
          <LoginLayout
            siteTitle="JustForward"
            logo="data:image/png;base64,dGVzdA=="
            version="0.0.1-rc"
            mode="login"
            subtitle="Account access"
            toolbar={<button type="button">EN</button>}
          >
            <form>
              <label htmlFor="username">Username</label>
              <input id="username" />
              <button type="submit">Continue</button>
            </form>
          </LoginLayout>
        </Router>,
      );
      assert.equal((html.match(/<img\b/g) || []).length, 1);
      assert.match(html, /<img[^>]*alt=""/);
      assert.equal((html.match(/<h1\b/g) || []).length, 1);
      assert.match(html, /aria-labelledby="auth-login-title"/);
      assert.match(html, /v0\.0\.1-rc/);
      assert.doesNotMatch(html, /auth-login-eyebrow|auth-login-visual|auth-network-art|auth-login-mode-switch/);
      assert.match(html, /<form>/);
    }
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("login layout formats numeric versions with v and keeps dev unprefixed", () => {
  const renderWithVersion = (version?: string) => renderToStaticMarkup(
    <Router ssrPath="/login">
      <LoginLayout
        siteTitle="JustForward"
        version={version}
        mode="login"
        subtitle="Account access"
        toolbar={<button type="button">EN</button>}
      >
        <form />
      </LoginLayout>
    </Router>,
  );

  const devHtml = renderWithVersion("dev");
  assert.match(devHtml, /<footer[^>]*data-theme-part="login-footer"[^>]*>[\s\S]*>dev<\/span><\/footer>/);
  assert.doesNotMatch(devHtml, /vdev/i);

  const releaseHtml = renderWithVersion("1.0.0");
  assert.match(releaseHtml, />v1\.0\.0<\/span><\/footer>/);

  const prefixedRcHtml = renderWithVersion("v0.1.0-rc.1");
  assert.match(prefixedRcHtml, />v0\.1\.0-rc\.1<\/span><\/footer>/);
  assert.doesNotMatch(prefixedRcHtml, /vv0\.1\.0-rc\.1/);

  const emptyHtml = renderWithVersion("   ");
  assert.doesNotMatch(emptyHtml, /font-mono tabular-nums/);
});

test("login page uses LocalCaptchaField and TurnstileWidget with zero third-party widget, 2FA, or legacy OAuth", () => {
  const page = readFileSync("client/src/pages/Login.tsx", "utf8");
  for (const control of ["handleLogin", "TurnstileWidget", "LocalCaptchaField"]) {
    assert.ok(page.includes(control), `Expected ${control} in Login.tsx`);
  }
  assert.match(page, /publicInfo\?\.siteLogoDataUrl/);
  assert.doesNotMatch(page, /@cap\.js|cap-widget|GoogleLoginButton|PasswordRecoveryDialog|handleRegister|handleMobileTelegramLogin|toggleTheme|mobileAuth|setShowPanelSettings|handleVerifyTwoFactorLogin|twoFactorChallenge|verifyTwoFactorLogin/);
});

test("form text motion stays opacity-only without transforming glyphs", () => {
  const motion = loginContentMotion(false);
  assert.ok(motion.animate.transition.delay >= motion.exit.transition.duration);
  assert.equal(motion.animate.transition.duration, .30);
  assert.equal(motion.exit.pointerEvents, "none");
  for (const state of [motion.initial, motion.animate, motion.exit]) {
    assert.doesNotMatch(JSON.stringify(state), /"(?:x|y|scale|filter)":/);
  }
  const reduced = loginContentMotion(true);
  assert.equal(reduced.initial, false);
  assert.equal(reduced.animate.transition.delay, 0);
  assert.equal(reduced.animate.transition.duration, 0);
  assert.equal(reduced.exit.transition.duration, 0);
});

test("language selector and theme switcher render circular dropdown triggers with radio choices", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("zh-CN");
    await initializeLanguage();

    const languageSource = readFileSync("client/src/components/LanguageSelector.tsx", "utf8");
    assert.match(languageSource, /data-language-selector/);
    assert.match(languageSource, /h-9 w-9/);
    assert.match(languageSource, /rounded-full/);
    assert.match(languageSource, /DropdownMenuRadioGroup/);
    assert.match(languageSource, /简体中文/);
    assert.match(languageSource, /English/);
    assert.match(languageSource, /setLanguagePreference\(next\)/);
    assert.match(languageSource, /onLanguageChange\?\.\(\)/);
    assert.doesNotMatch(languageSource, /location\.reload/);

    const themeSource = readFileSync("client/src/components/ThemeSwitcher.tsx", "utf8");
    assert.match(themeSource, /data-theme-switcher/);
    assert.match(themeSource, /h-9 w-9/);
    assert.match(themeSource, /rounded-full/);
    assert.match(themeSource, /DropdownMenuRadioGroup/);
    assert.match(themeSource, /跟随系统/);
    assert.match(themeSource, /浅色主题/);
    assert.match(themeSource, /深色主题/);

    const toolbarHtml = renderToStaticMarkup(
      <ThemeProvider defaultTheme="dark">
        <LanguageSelector />
        <ThemeSwitcher />
      </ThemeProvider>,
    );
    assert.match(toolbarHtml, /<button[^>]*data-language-selector/);
    assert.match(toolbarHtml, /<button[^>]*data-theme-switcher/);
    assert.match(toolbarHtml, /aria-label="界面语言"/);
    assert.match(toolbarHtml, /aria-label="主题模式"/);

    setLanguagePreference("en");
    await initializeLanguage();
    const enToolbarHtml = renderToStaticMarkup(
      <ThemeProvider defaultTheme="light">
        <LanguageSelector />
        <ThemeSwitcher />
      </ThemeProvider>,
    );
    assert.match(enToolbarHtml, /aria-label="Language"/);
    assert.match(enToolbarHtml, /aria-label="Theme Mode"/);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});
