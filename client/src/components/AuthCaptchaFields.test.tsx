import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import AuthCaptchaSettingsFields from "./AuthCaptchaSettingsFields";
import LocalCaptchaField from "./LocalCaptchaField";
import { loadTurnstileScript } from "./TurnstileWidget";
import { getLanguagePreference, initializeLanguage, setLanguagePreference } from "@/i18n";

describe("auth captcha UI components", () => {
  it("renders Turnstile fields and built-in local captcha selector when Turnstile is blank", () => {
    const html = renderToStaticMarkup(
      <AuthCaptchaSettingsFields
        enabled
        provider="random"
        turnstileSiteKey=""
        turnstileSecretKey=""
        onEnabledChange={() => {}}
        onProviderChange={() => {}}
        onTurnstileSiteKeyChange={() => {}}
        onTurnstileSecretKeyChange={() => {}}
      />,
    );
    assert.match(html, /启用人机验证/);
    assert.match(html, /Cloudflare Turnstile/);
    assert.match(html, /Site Key/);
    assert.match(html, /Secret Key/);
    assert.match(html, /验证码类型/);
    assert.doesNotMatch(html, /Cap/);
  });

  it("hides local captcha selector when Turnstile keys are configured", () => {
    const html = renderToStaticMarkup(
      <AuthCaptchaSettingsFields
        enabled
        provider="random"
        turnstileSiteKey="0x4AAAAAAATestSiteKey"
        turnstileSecretKey="0x4AAAAAAATestSecretKey"
        onEnabledChange={() => {}}
        onProviderChange={() => {}}
        onTurnstileSiteKeyChange={() => {}}
        onTurnstileSecretKeyChange={() => {}}
      />,
    );
    assert.match(html, /Cloudflare Turnstile/);
    assert.doesNotMatch(html, /auth-captcha-provider/);
  });

  it("renders slider, word_click, rotate, and concat self-hosted challenges", () => {
    const sliderHtml = renderToStaticMarkup(
      <LocalCaptchaField
        challenge={{
          kind: "slider",
          captchaId: "c1",
          width: 300,
          height: 156,
          pieceWidth: 60,
          maxSlideX: 244,
          bgDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          pieceDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          expiresAt: Date.now() + 60_000,
        }}
        answer={null}
        loading={false}
        refreshDisabled={false}
        refreshTitle="刷新验证码"
        onChange={() => {}}
        onRefresh={() => {}}
      />,
    );
    assert.match(sliderHtml, /滑块验证码/);
    assert.match(sliderHtml, /role="slider"/);

    const wordHtml = renderToStaticMarkup(
      <LocalCaptchaField
        challenge={{
          kind: "word_click",
          captchaId: "c2",
          width: 300,
          height: 156,
          promptChars: ["星", "河", "明"],
          bgDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          expiresAt: Date.now() + 60_000,
        }}
        answer={null}
        loading={false}
        refreshDisabled={false}
        refreshTitle="刷新验证码"
        onChange={() => {}}
        onRefresh={() => {}}
      />,
    );
    assert.match(wordHtml, /文字点选验证码/);
    assert.match(wordHtml, /星/);
    assert.match(wordHtml, /河/);
    assert.match(wordHtml, /明/);

    const rotateHtml = renderToStaticMarkup(
      <LocalCaptchaField
        challenge={{
          kind: "rotate",
          captchaId: "c3",
          size: 148,
          initialAngle: 120,
          imageDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          expiresAt: Date.now() + 60_000,
        }}
        answer={null}
        loading={false}
        refreshDisabled={false}
        refreshTitle="刷新验证码"
        onChange={() => {}}
        onRefresh={() => {}}
      />,
    );
    assert.match(rotateHtml, /旋转验证码/);
    assert.match(rotateHtml, /role="slider"/);

    const concatHtml = renderToStaticMarkup(
      <LocalCaptchaField
        challenge={{
          kind: "concat",
          captchaId: "c4",
          width: 300,
          height: 156,
          splitY: 78,
          maxSlideX: 300,
          bgDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          topDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          expiresAt: Date.now() + 60_000,
        }}
        answer={null}
        loading={false}
        refreshDisabled={false}
        refreshTitle="刷新验证码"
        onChange={() => {}}
        onRefresh={() => {}}
      />,
    );
    assert.match(concatHtml, /拼图验证码/);
    assert.match(concatHtml, /role="slider"/);
  });

  it("renders concise user-facing English copy for concat slider captcha without internal jargon", async () => {
    const previous = getLanguagePreference();
    try {
      setLanguagePreference("en");
      await initializeLanguage();
      const html = renderToStaticMarkup(
        <LocalCaptchaField
          challenge={{
            kind: "concat",
            captchaId: "c-en",
            width: 300,
            height: 156,
            splitY: 78,
            maxSlideX: 300,
            bgDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
            topDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
            expiresAt: Date.now() + 60_000,
          }}
          answer={null}
          loading={false}
          refreshDisabled={false}
          refreshTitle="Refresh captcha"
          onChange={() => {}}
          onRefresh={() => {}}
        />,
      );
      assert.match(html, /Slide Verification/);
      assert.doesNotMatch(html, /Concat Puzzle Captcha/);
      assert.match(html, /Drag slider to align image/);
      assert.doesNotMatch(html, /\p{Script=Han}/u);
    } finally {
      setLanguagePreference(previous);
      await initializeLanguage();
    }
  });

  it("removes failed Turnstile <script> tags so retries create a fresh script and resolve", async () => {
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    type FakeScript = {
      src: string;
      async: boolean;
      defer: boolean;
      removed: boolean;
      onload: (() => void) | null;
      onerror: (() => void) | null;
      listeners: Record<string, Array<() => void>>;
      addEventListener: (event: string, fn: () => void) => void;
      remove: () => void;
    };
    const headScripts: FakeScript[] = [];
    const makeScript = (): FakeScript => {
      const node: FakeScript = {
        src: "",
        async: false,
        defer: false,
        removed: false,
        onload: null,
        onerror: null,
        listeners: {},
        addEventListener(event, fn) {
          (this.listeners[event] ||= []).push(fn);
        },
        remove() {
          this.removed = true;
          const idx = headScripts.indexOf(this);
          if (idx >= 0) headScripts.splice(idx, 1);
        },
      };
      return node;
    };
    const fakeWindow: Record<string, unknown> = {};
    const fakeDocument = {
      querySelector: () => headScripts[0] ?? null,
      createElement: () => makeScript(),
      head: {
        appendChild: (node: FakeScript) => {
          headScripts.push(node);
          return node;
        },
      },
    };
    Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: fakeWindow });
    Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: fakeDocument });
    try {
      // 1) Newly created script fails -> removed from head, allowing retry.
      const firstAttempt = loadTurnstileScript();
      assert.equal(headScripts.length, 1);
      const firstScript = headScripts[0];
      firstScript.onerror?.();
      await assert.rejects(firstAttempt, /Turnstile script failed to load/);
      assert.equal(firstScript.removed, true);
      assert.equal(headScripts.length, 0);

      // 2) Pre-existing script fails -> removed from head too.
      const preExisting = makeScript();
      headScripts.push(preExisting);
      const secondAttempt = loadTurnstileScript();
      assert.equal(headScripts.length, 1);
      for (const listener of preExisting.listeners.error || []) listener();
      await assert.rejects(secondAttempt, /Turnstile script failed to load/);
      assert.equal(preExisting.removed, true);
      assert.equal(headScripts.length, 0);

      // 3) Retry creates a brand-new script and resolves cleanly on load.
      const thirdAttempt = loadTurnstileScript();
      assert.equal(headScripts.length, 1);
      fakeWindow.turnstile = {};
      headScripts[0].onload?.();
      await thirdAttempt;
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else delete (globalThis as any).window;
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else delete (globalThis as any).document;
    }
  });
});
