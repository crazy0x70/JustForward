import { t } from "@/i18n";
import { useEffect, useRef, useState } from "react";
import { Label } from "./ui/label";
import { SpinnerGapIcon } from "@phosphor-icons/react";

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          theme?: "light" | "dark" | "auto";
          callback?: (token: string) => void;
          "expired-callback"?: () => void;
          "error-callback"?: (errorCode?: string) => void;
        },
      ) => string;
      reset: (widgetId?: string) => void;
      remove: (widgetId?: string) => void;
    };
  }
}

const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let turnstileScriptPromise: Promise<void> | null = null;

function loadTurnstileScript(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (window.turnstile) return Promise.resolve();
  if (turnstileScriptPromise) return turnstileScriptPromise;

  turnstileScriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src^="${TURNSTILE_SCRIPT_SRC}"]`);
    if (existing) {
      if (window.turnstile) {
        resolve();
        return;
      }
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => {
        turnstileScriptPromise = null;
        reject(new Error("Turnstile script failed to load"));
      }, { once: true });
      return;
    }

    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      turnstileScriptPromise = null;
      reject(new Error("Turnstile script failed to load"));
    };
    document.head.appendChild(script);
  });

  return turnstileScriptPromise;
}

export default function TurnstileWidget(props: {
  siteKey: string;
  theme?: "light" | "dark" | "auto";
  disabled?: boolean;
  resetKey: number;
  onToken: (token: string) => void;
  onError?: (message: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | null>(null);
  const onTokenRef = useRef(props.onToken);
  const onErrorRef = useRef(props.onError);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);

  onTokenRef.current = props.onToken;
  onErrorRef.current = props.onError;

  useEffect(() => {
    const siteKey = props.siteKey.trim();
    const container = containerRef.current;
    if (!siteKey || !container) return;

    let cancelled = false;
    setLoading(true);
    setLoadFailed(false);
    onTokenRef.current("");

    loadTurnstileScript()
      .then(() => {
        if (cancelled || !containerRef.current || !window.turnstile) return;
        if (widgetIdRef.current) {
          try {
            window.turnstile.remove(widgetIdRef.current);
          } catch {
            // Ignore cleanup errors.
          }
          widgetIdRef.current = null;
        }
        containerRef.current.replaceChildren();
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: siteKey,
          theme: props.theme || "dark",
          callback: (token: string) => {
            onTokenRef.current(token);
          },
          "expired-callback": () => {
            onTokenRef.current("");
          },
          "error-callback": (code?: string) => {
            onTokenRef.current("");
            onErrorRef.current?.(code || "TURNSTILE_ERROR");
          },
        });
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoading(false);
        setLoadFailed(true);
        onTokenRef.current("");
        onErrorRef.current?.("TURNSTILE_LOAD_FAILED");
      });

    return () => {
      cancelled = true;
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {
          // Ignore cleanup errors.
        }
        widgetIdRef.current = null;
      }
    };
  }, [props.siteKey, props.theme, props.resetKey]);

  return (
    <div className="space-y-2">
      <Label>{t("人机验证")}</Label>
      <div
        className="relative flex min-h-[68px] items-center justify-center rounded-md border border-border/50 bg-muted/20 p-2"
        style={props.disabled ? { pointerEvents: "none", opacity: 0.65 } : undefined}
      >
        {loading && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <SpinnerGapIcon className="h-4 w-4 animate-spin" />
            <span>{t("正在加载 Cloudflare Turnstile...")}</span>
          </div>
        )}
        {loadFailed && (
          <span className="text-xs text-destructive">{t("Cloudflare Turnstile 加载失败，请刷新页面重试")}</span>
        )}
        <div ref={containerRef} className={loading || loadFailed ? "hidden" : "flex justify-center"} />
      </div>
    </div>
  );
}
