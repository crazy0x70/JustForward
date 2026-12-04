import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import AuthCaptchaSettingsFields from "./AuthCaptchaSettingsFields";
import LocalCaptchaField from "./LocalCaptchaField";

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
});
