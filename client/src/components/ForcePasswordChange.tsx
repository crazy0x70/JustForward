import { t as translateText } from "@/i18n";
import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/_core/hooks/useAuth";
import LanguageSelector from "@/components/LanguageSelector";
import ThemeSwitcher from "@/components/ThemeSwitcher";
import { LoginLayout } from "@/components/LoginLayout";
import { APP_VERSION } from "@shared/versions";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EyeIcon, EyeSlashIcon, ShieldCheckIcon, SignOutIcon, SpinnerGapIcon } from "@phosphor-icons/react";
import { toast } from "@/lib/localizedToast";

export default function ForcePasswordChange() {
  const { user, logout } = useAuth();
  const [, setLocation] = useLocation();
  const utils = trpc.useUtils();

  const [username, setUsername] = useState(() => String(user?.username || "JustForward"));
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  useEffect(() => {
    if (user?.username) {
      setUsername((current) => current || String(user.username));
    }
  }, [user?.username]);

  const { data: publicInfo } = trpc.system.publicInfo.useQuery(undefined, {
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const rawSiteTitle = (publicInfo as any)?.siteName || (publicInfo as any)?.siteTitle || "";
  const siteTitle = String(rawSiteTitle).trim() || "JustForward";

  const completeMutation = trpc.auth.completeInitialPassword.useMutation({
    onSuccess: async () => {
      toast.success(translateText("密码修改成功"));
      await utils.auth.me.invalidate();
      setLocation("/");
    },
    onError: (error) => {
      toast.error(error.message || translateText("密码修改失败"));
    },
  });

  const isPending = completeMutation.isPending;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUsername = username.trim();
    if (trimmedUsername && /\s/.test(trimmedUsername)) {
      toast.error(translateText("账号名不能包含空白字符"));
      return;
    }
    if (newPassword.length < 8) {
      toast.error(translateText("新密码至少 8 个字符"));
      return;
    }
    if (newPassword === "JustForward") {
      toast.error(translateText("新密码不能与初始默认密码相同"));
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error(translateText("两次输入的密码不一致"));
      return;
    }
    completeMutation.mutate({
      username: trimmedUsername || undefined,
      newPassword,
    });
  };

  return (
    <LoginLayout
      siteTitle={siteTitle}
      logo={publicInfo?.siteLogoDataUrl}
      version={APP_VERSION}
      mode="login"
      title={translateText("修改初始默认密码")}
      subtitle={translateText("首次登录必须修改初始密码后才能进入面板，账号名可保持默认或按需修改。")}
      toolbar={
        <>
          <LanguageSelector />
          <ThemeSwitcher />
          <Button type="button" variant="ghost" size="sm" onClick={logout} disabled={isPending}>
            <SignOutIcon className="h-4 w-4" />
            {translateText("退出登录")}
          </Button>
        </>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="initial-username">{translateText("管理员账号名")}</Label>
          <Input
            id="initial-username"
            type="text"
            placeholder={translateText("可保持默认不修改，或输入新的账号名")}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={isPending}
          />
          <p className="text-xs text-muted-foreground">
            {translateText("可保持默认不修改，或输入新的账号名")}
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="initial-new-password">{translateText("新密码")}</Label>
          <div className="relative">
            <Input
              id="initial-new-password"
              type={showNewPassword ? "text" : "password"}
              placeholder={translateText("请输入新密码（至少 8 位）")}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              autoComplete="new-password"
              autoFocus
              disabled={isPending}
              className="pr-10"
            />
            <button
              type="button"
              onClick={() => setShowNewPassword(!showNewPassword)}
              className="auth-password-toggle"
              aria-label={translateText(showNewPassword ? "隐藏密码" : "显示密码")}
              aria-pressed={showNewPassword}
              disabled={isPending}
            >
              {showNewPassword ? <EyeSlashIcon className="h-4 w-4" /> : <EyeIcon className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <div className="space-y-2">
          <Label htmlFor="initial-confirm-password">{translateText("确认新密码")}</Label>
          <div className="relative">
            <Input
              id="initial-confirm-password"
              type={showConfirmPassword ? "text" : "password"}
              placeholder={translateText("请再次输入新密码")}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              autoComplete="new-password"
              disabled={isPending}
              className="pr-10"
            />
            <button
              type="button"
              onClick={() => setShowConfirmPassword(!showConfirmPassword)}
              className="auth-password-toggle"
              aria-label={translateText(showConfirmPassword ? "隐藏密码" : "显示密码")}
              aria-pressed={showConfirmPassword}
              disabled={isPending}
            >
              {showConfirmPassword ? <EyeSlashIcon className="h-4 w-4" /> : <EyeIcon className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <Button
          type="submit"
          className="auth-login-submit w-full"
          size="lg"
          disabled={isPending}
        >
          {isPending ? (
            <>
              <SpinnerGapIcon className="h-4 w-4 animate-spin" />
              {translateText("保存中...")}
            </>
          ) : (
            <>
              <ShieldCheckIcon className="h-4 w-4" />
              {translateText("保存并进入面板")}
            </>
          )}
        </Button>
      </form>
    </LoginLayout>
  );
}
