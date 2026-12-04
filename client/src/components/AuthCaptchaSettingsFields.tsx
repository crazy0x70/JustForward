import { t } from "@/i18n";
import { OptimisticSwitch, Switch } from "./ui/switch";
import { Label } from "./ui/label";
import { Input } from "./ui/input";
import { Button } from "./ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { SpinnerGapIcon } from "@phosphor-icons/react";
import type { AuthCaptchaProvider } from "@shared/authCaptcha";

export default function AuthCaptchaSettingsFields({
  enabled,
  provider,
  turnstileSiteKey,
  turnstileSecretKey,
  turnstileSecretKeyConfigured,
  turnstileSecretKeyMasked,
  clearTurnstileSecretKey,
  onEnabledChange,
  onEnabledChangeAsync,
  onEnabledSuccess,
  onEnabledError,
  onProviderChange,
  onTurnstileSiteKeyChange,
  onTurnstileSecretKeyChange,
  onClearTurnstileSecretKey,
  onSaveTurnstile,
  savingTurnstile,
}: {
  enabled: boolean;
  provider: AuthCaptchaProvider;
  turnstileSiteKey: string;
  turnstileSecretKey: string;
  turnstileSecretKeyConfigured?: boolean;
  turnstileSecretKeyMasked?: string;
  clearTurnstileSecretKey?: boolean;
  onEnabledChange: (enabled: boolean) => void;
  onEnabledChangeAsync?: (enabled: boolean) => Promise<unknown>;
  onEnabledSuccess?: (enabled: boolean) => void;
  onEnabledError?: (error: unknown) => void;
  onProviderChange: (provider: AuthCaptchaProvider) => void;
  onTurnstileSiteKeyChange: (value: string) => void;
  onTurnstileSecretKeyChange: (value: string) => void;
  onClearTurnstileSecretKey?: () => void;
  onSaveTurnstile?: () => void;
  savingTurnstile?: boolean;
}) {
  const hasSecretKey = Boolean(
    turnstileSecretKey.trim() || (turnstileSecretKeyConfigured && !clearTurnstileSecretKey),
  );
  const hasTurnstileConfigured = Boolean(turnstileSiteKey.trim() && hasSecretKey);

  return (
    <div className="space-y-4">
      <div className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
        <Label htmlFor="auth-captcha-enabled" className="min-w-0">
          {t("启用人机验证")}
        </Label>
        {onEnabledChangeAsync ? (
          <OptimisticSwitch
            id="auth-captcha-enabled"
            aria-label={t("启用人机验证")}
            className="shrink-0"
            checked={enabled}
            onCheckedChangeAsync={onEnabledChangeAsync}
            onToggleSuccess={onEnabledSuccess}
            onToggleError={onEnabledError}
          />
        ) : (
          <Switch
            id="auth-captcha-enabled"
            aria-label={t("启用人机验证")}
            className="shrink-0"
            checked={enabled}
            onCheckedChange={onEnabledChange}
          />
        )}
      </div>

      <div className="space-y-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
        <div className="flex items-center justify-between gap-2">
          <Label className="text-sm font-medium">{t("Cloudflare Turnstile（可选）")}</Label>
          {onSaveTurnstile && (
            <Button
              type="button"
              size="sm"
              onClick={onSaveTurnstile}
              disabled={savingTurnstile}
            >
              {savingTurnstile && <SpinnerGapIcon className="h-3.5 w-3.5 animate-spin" />}
              {t("保存")}
            </Button>
          )}
        </div>
        <div className="grid min-w-0 items-start gap-3 md:grid-cols-2">
          <div className="space-y-2">
            <div className="flex min-h-5 items-center">
              <Label htmlFor="auth-turnstile-site-key">{t("Site Key")}</Label>
            </div>
            <Input
              id="auth-turnstile-site-key"
              value={turnstileSiteKey}
              onChange={(event) => onTurnstileSiteKeyChange(event.target.value)}
              placeholder="0x4AAAAAAA..."
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div className="space-y-2">
            <div className="flex min-h-5 items-center justify-between gap-2">
              <Label htmlFor="auth-turnstile-secret-key">{t("Secret Key")}</Label>
              {turnstileSecretKeyConfigured && !clearTurnstileSecretKey && onClearTurnstileSecretKey && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-auto px-1.5 py-0 text-xs text-muted-foreground hover:text-destructive"
                  onClick={onClearTurnstileSecretKey}
                >
                  {t("清除已保存密钥")}
                </Button>
              )}
            </div>
            <Input
              id="auth-turnstile-secret-key"
              type="password"
              value={turnstileSecretKey}
              onChange={(event) => onTurnstileSecretKeyChange(event.target.value)}
              placeholder={
                turnstileSecretKeyConfigured && !clearTurnstileSecretKey
                  ? (turnstileSecretKeyMasked || t("已配置（留空保持不变）"))
                  : "0x4AAAAAAA..."
              }
              autoComplete="new-password"
              spellCheck={false}
            />
          </div>
        </div>
      </div>

      {!hasTurnstileConfigured && (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-hairline bg-kumo-recessed p-3">
          <Label htmlFor="auth-captcha-provider" className="min-w-0">
            {t("验证码类型")}
          </Label>
          <Select value={provider} onValueChange={(value) => onProviderChange(value as AuthCaptchaProvider)}>
            <SelectTrigger id="auth-captcha-provider" className="w-48 max-w-full shrink-0" aria-label={t("验证码类型")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="random">{t("随机类型")}</SelectItem>
              <SelectItem value="slider">{t("滑块验证码")}</SelectItem>
              <SelectItem value="word_click">{t("文字点选验证码")}</SelectItem>
              <SelectItem value="rotate">{t("旋转验证码")}</SelectItem>
              <SelectItem value="concat">{t("拼图验证码")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}
    </div>
  );
}
