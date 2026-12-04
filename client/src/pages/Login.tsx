import { t as translateText } from "@/i18n";
import { useState, useCallback, useEffect, useRef } from "react";
import { Redirect } from "wouter";
import { useAuth } from "@/_core/hooks/useAuth";
import LanguageSelector from "@/components/LanguageSelector";
import ThemeSwitcher from "@/components/ThemeSwitcher";
import { useTheme } from "@/contexts/ThemeContext";
import LocalCaptchaField, {
  type LocalCaptchaAnswer,
  type LocalCaptchaChallenge,
} from "@/components/LocalCaptchaField";
import TurnstileWidget from "@/components/TurnstileWidget";
import { normalizeAuthCaptchaMode, normalizeAuthCaptchaProvider } from "@shared/authCaptcha";
import { APP_VERSION } from "@shared/versions";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EyeIcon, EyeSlashIcon, SignInIcon, SpinnerGapIcon } from "@phosphor-icons/react";
import { toast } from "@/lib/localizedToast";
import { LoginLayout } from "@/components/LoginLayout";

function captchaRetryAfterSeconds(message: string) {
  const match = /^CAPTCHA_REFRESH_RATE_LIMITED:(\d+)$/.exec(message);
  return match ? Math.max(1, Number(match[1])) : 0;
}

const LOGIN_WELCOME_TOAST_KEY = "justforward.loginWelcome";
const LOGIN_NOTICE_TOAST_KEY = "justforward.loginNotice";

function getWelcomeName(user: any) {
  return String(user?.name || user?.username || translateText("用户")).trim() || translateText("用户");
}

function rememberLoginWelcome(user: any) {
  if (typeof window === "undefined") return;
  window.sessionStorage.setItem(LOGIN_WELCOME_TOAST_KEY, getWelcomeName(user));
}

export default function Login() {
  const { user, loading: authLoading } = useAuth();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [turnstileToken, setTurnstileToken] = useState("");
  const [localChallenge, setLocalChallenge] = useState<LocalCaptchaChallenge | null>(null);
  const [localAnswer, setLocalAnswer] = useState<LocalCaptchaAnswer | null>(null);
  const [captchaResetKey, setCaptchaResetKey] = useState(0);
  const [captchaCooldownUntil, setCaptchaCooldownUntil] = useState(0);

  const captchaRequestIdRef = useRef(0);
  const captchaRequestPendingRef = useRef(false);
  const captchaAutoRequestKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const message = window.sessionStorage.getItem(LOGIN_NOTICE_TOAST_KEY);
    if (!message) return;
    window.sessionStorage.removeItem(LOGIN_NOTICE_TOAST_KEY);
    toast.error(message);
  }, []);

  const { resolvedTheme } = useTheme();
  const utils = trpc.useUtils();
  const { data: publicInfo } = trpc.system.publicInfo.useQuery(undefined, {
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const rawSiteTitle = (publicInfo as any)?.siteName || (publicInfo as any)?.siteTitle || "";
  const siteTitle = String(rawSiteTitle).trim() || "JustForward";
  const authCaptcha = (publicInfo as any)?.authCaptcha;
  const captchaEnabled = authCaptcha?.enabled !== false && Boolean(authCaptcha?.enabled);
  const captchaMode = normalizeAuthCaptchaMode(authCaptcha?.mode);
  const captchaProvider = normalizeAuthCaptchaProvider(authCaptcha?.provider);
  const turnstileSiteKey = String(authCaptcha?.turnstileSiteKey || "").trim();
  const isTurnstileMode = captchaEnabled && captchaMode === "turnstile" && Boolean(turnstileSiteKey);
  const isLocalCaptchaMode = captchaEnabled && !isTurnstileMode;

  const refreshCaptchaConfig = useCallback(() => {
    void utils.system.publicInfo.invalidate();
  }, [utils]);

  const resetCaptchaAnswers = useCallback(() => {
    setTurnstileToken("");
    setLocalAnswer(null);
  }, []);

  useEffect(() => {
    ++captchaRequestIdRef.current;
    captchaRequestPendingRef.current = false;
    captchaAutoRequestKeyRef.current = null;
    setLocalChallenge(null);
    resetCaptchaAnswers();
  }, [captchaEnabled, captchaMode, captchaProvider, resetCaptchaAnswers]);

  const createCaptchaMutation = trpc.auth.createCaptcha.useMutation();
  const createCaptchaMutateRef = useRef(createCaptchaMutation.mutate);
  createCaptchaMutateRef.current = createCaptchaMutation.mutate;
  const requestLocalCaptcha = useCallback(() => {
    if (!isLocalCaptchaMode) {
      resetCaptchaAnswers();
      return;
    }
    if (Date.now() < captchaCooldownUntil || captchaRequestPendingRef.current) return;
    const requestId = ++captchaRequestIdRef.current;
    captchaRequestPendingRef.current = true;
    setLocalChallenge(null);
    resetCaptchaAnswers();
    createCaptchaMutateRef.current({ purpose: "login" }, {
      onSuccess: (data: any) => {
        if (requestId !== captchaRequestIdRef.current) return;
        captchaRequestPendingRef.current = false;
        const expiresAt = Date.now() + Number(data?.expiresInSeconds || 180) * 1000;
        if (data?.kind === "slider") {
          setLocalChallenge({
            kind: "slider",
            captchaId: String(data.captchaId || ""),
            width: Number(data.width || 300),
            height: Number(data.height || 156),
            pieceWidth: Number(data.pieceWidth || 60),
            maxSlideX: Number(data.maxSlideX || 244),
            bgDataUrl: String(data.bgDataUrl || ""),
            pieceDataUrl: String(data.pieceDataUrl || ""),
            expiresAt,
          });
        } else if (data?.kind === "word_click") {
          setLocalChallenge({
            kind: "word_click",
            captchaId: String(data.captchaId || ""),
            width: Number(data.width || 300),
            height: Number(data.height || 156),
            promptChars: Array.isArray(data.promptChars) ? data.promptChars.map(String) : [],
            bgDataUrl: String(data.bgDataUrl || ""),
            expiresAt,
          });
        } else if (data?.kind === "rotate") {
          setLocalChallenge({
            kind: "rotate",
            captchaId: String(data.captchaId || ""),
            size: Number(data.size || 148),
            initialAngle: Number(data.initialAngle || 90),
            imageDataUrl: String(data.imageDataUrl || ""),
            expiresAt,
          });
        } else {
          setLocalChallenge({
            kind: "concat",
            captchaId: String(data?.captchaId || ""),
            width: Number(data?.width || 300),
            height: Number(data?.height || 156),
            splitY: Number(data?.splitY || 78),
            maxSlideX: Number(data?.maxSlideX || 300),
            bgDataUrl: String(data?.bgDataUrl || ""),
            topDataUrl: String(data?.topDataUrl || ""),
            expiresAt,
          });
        }
        setCaptchaCooldownUntil(0);
      },
      onError: (error) => {
        if (requestId !== captchaRequestIdRef.current) return;
        captchaRequestPendingRef.current = false;
        if (error.message === "验证码方式已更改，请刷新页面") refreshCaptchaConfig();
        const retryAfter = captchaRetryAfterSeconds(error.message || "");
        if (retryAfter > 0) {
          setCaptchaCooldownUntil(Date.now() + retryAfter * 1000);
          toast.error(translateText("验证码刷新过于频繁，请 {0} 秒后重试", [retryAfter]));
          return;
        }
        toast.error(error.message || translateText("验证码加载失败"));
      },
    });
  }, [captchaCooldownUntil, isLocalCaptchaMode, refreshCaptchaConfig, resetCaptchaAnswers]);

  useEffect(() => {
    if (!isLocalCaptchaMode) return;
    const challengeReady = localChallenge && localChallenge.expiresAt > Date.now();
    const key = `${captchaProvider}:${captchaResetKey}`;
    if (challengeReady || captchaRequestPendingRef.current || Date.now() < captchaCooldownUntil || captchaAutoRequestKeyRef.current === key) return;
    captchaAutoRequestKeyRef.current = key;
    requestLocalCaptcha();
  }, [localChallenge, captchaCooldownUntil, captchaProvider, isLocalCaptchaMode, captchaResetKey, requestLocalCaptcha]);

  useEffect(() => {
    if (!localChallenge || !isLocalCaptchaMode) return;
    const timer = window.setTimeout(() => {
      setLocalChallenge(null);
      resetCaptchaAnswers();
      setCaptchaResetKey((value) => value + 1);
    }, Math.max(0, localChallenge.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [localChallenge, isLocalCaptchaMode, resetCaptchaAnswers]);

  useEffect(() => {
    if (captchaCooldownUntil <= Date.now()) return;
    const timeout = window.setTimeout(() => setCaptchaCooldownUntil(0), captchaCooldownUntil - Date.now() + 50);
    return () => window.clearTimeout(timeout);
  }, [captchaCooldownUntil]);

  const loginMutation = trpc.auth.login.useMutation({
    onSuccess: (data: any) => {
      rememberLoginWelcome(data);
      utils.auth.me.invalidate();
      window.location.href = "/";
    },
    onError: (error) => {
      const msg = error.message || "";
      setLocalChallenge(null);
      resetCaptchaAnswers();
      setCaptchaResetKey((value) => value + 1);
      refreshCaptchaConfig();
      if (msg === "CAPTCHA_REQUIRED" || msg === "CAPTCHA_REQUIRED_AFTER_FAIL") {
        toast.error(translateText("请先完成人机验证"));
      } else if (msg === "CAPTCHA_INVALID") {
        toast.error(translateText("人机验证失败或已过期，请重试"));
      } else {
        toast.error(msg || translateText("登录失败"));
      }
    },
  });

  const handleLogin = (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password.trim()) {
      toast.error(translateText("请输入用户名和密码"));
      return;
    }

    const payload: Record<string, unknown> = {
      username: username.trim(),
      password,
    };

    if (isTurnstileMode) {
      if (!turnstileToken.trim()) {
        toast.error(translateText("请先完成人机验证"));
        return;
      }
      payload.turnstileToken = turnstileToken.trim();
    } else if (isLocalCaptchaMode) {
      if (!localChallenge || localChallenge.expiresAt <= Date.now() || !localAnswer) {
        toast.error(translateText("请先完成人机验证"));
        return;
      }
      payload.captchaId = localAnswer.captchaId;
      payload.captchaType = localAnswer.captchaType;
      if (localAnswer.sliderValue !== undefined) {
        payload.sliderValue = localAnswer.sliderValue;
      }
      if (localAnswer.clickPoints) {
        payload.clickPoints = localAnswer.clickPoints;
      }
    }

    loginMutation.mutate(payload as any);
  };

  const isPending = loginMutation.isPending;
  const captchaCooldownSeconds = Math.max(0, Math.ceil((captchaCooldownUntil - Date.now()) / 1000));
  const captchaRefreshTitle = captchaCooldownSeconds > 0
    ? translateText("{0} 秒后可刷新", [captchaCooldownSeconds])
    : translateText("刷新验证码");

  if (!authLoading && user) {
    return <Redirect to="/" />;
  }

  return (
    <LoginLayout
      siteTitle={siteTitle}
      logo={publicInfo?.siteLogoDataUrl}
      version={APP_VERSION}
      mode="login"
      subtitle={translateText("输入账号凭据以访问转发与隧道控制台")}
      toolbar={
        <>
          <LanguageSelector />
          <ThemeSwitcher />
        </>
      }
    >
      <form onSubmit={handleLogin} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="username">{translateText("用户名")}</Label>
          <Input
            id="username"
            type="text"
            placeholder={translateText("请输入用户名")}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            disabled={isPending}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="password">{translateText("密码")}</Label>
          <div className="relative">
            <Input
              id="password"
              type={showPassword ? "text" : "password"}
              placeholder={translateText("请输入密码")}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              disabled={isPending}
              className="pr-10"
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              className="auth-password-toggle"
              aria-label={translateText(showPassword ? "隐藏密码" : "显示密码")}
              aria-pressed={showPassword}
              disabled={isPending}
            >
              {showPassword ? <EyeSlashIcon className="h-4 w-4" /> : <EyeIcon className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {isTurnstileMode && (
          <TurnstileWidget
            siteKey={turnstileSiteKey}
            theme={resolvedTheme}
            disabled={isPending}
            resetKey={captchaResetKey}
            onToken={setTurnstileToken}
            onError={() => toast.error(translateText("人机验证加载失败，请重试"))}
          />
        )}

        {isLocalCaptchaMode && (
          <LocalCaptchaField
            challenge={localChallenge}
            answer={localAnswer}
            loading={createCaptchaMutation.isPending}
            refreshDisabled={createCaptchaMutation.isPending || captchaCooldownSeconds > 0}
            refreshTitle={captchaRefreshTitle}
            disabled={isPending}
            onChange={setLocalAnswer}
            onRefresh={requestLocalCaptcha}
          />
        )}

        <Button
          type="submit"
          className="auth-login-submit w-full"
          size="lg"
          disabled={isPending}
        >
          {loginMutation.isPending ? (
            <>
              <SpinnerGapIcon className="h-4 w-4 animate-spin" />
              {translateText("登录中...")}
            </>
          ) : (
            <>
              <SignInIcon className="h-4 w-4" />
              {translateText("登录")}
            </>
          )}
        </Button>
      </form>
    </LoginLayout>
  );
}
