import { t } from "@/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowCounterClockwiseIcon, ArrowsClockwiseIcon, CheckIcon, DotsSixIcon, SpinnerGapIcon } from "@phosphor-icons/react";
import { Label } from "./ui/label";

export type LocalCaptchaChallenge =
  | { kind: "slider"; captchaId: string; width: number; height: number; pieceWidth: number; maxSlideX: number; bgDataUrl: string; pieceDataUrl: string; expiresAt: number }
  | { kind: "word_click"; captchaId: string; width: number; height: number; promptChars: string[]; bgDataUrl: string; expiresAt: number }
  | { kind: "rotate"; captchaId: string; size: number; initialAngle: number; imageDataUrl: string; expiresAt: number }
  | { kind: "concat"; captchaId: string; width: number; height: number; splitY: number; maxSlideX: number; bgDataUrl: string; topDataUrl: string; expiresAt: number };

export type LocalCaptchaAnswer = {
  captchaId: string;
  captchaType: LocalCaptchaChallenge["kind"];
  sliderValue?: number;
  clickPoints?: Array<{ x: number; y: number }>;
};

const CAPTCHA_TITLES: Record<LocalCaptchaChallenge["kind"], string> = {
  slider: "滑块验证码", word_click: "文字点选验证码", rotate: "旋转验证码", concat: "拼图验证码",
};
const CAPTCHA_DRAG_HINTS: Record<Exclude<LocalCaptchaChallenge["kind"], "word_click">, string> = {
  slider: "向右拖动滑块对齐缺口拼图", rotate: "拖动滑块将图形旋转至正向", concat: "拖动滑块对齐上下拼接图形",
};
const SLIDER_HANDLE_WIDTH = 42;

export default function LocalCaptchaField(props: {
  challenge: LocalCaptchaChallenge | null;
  answer: LocalCaptchaAnswer | null;
  loading: boolean;
  refreshDisabled: boolean;
  refreshTitle: string;
  disabled?: boolean;
  onChange: (answer: LocalCaptchaAnswer | null) => void;
  onRefresh: () => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<HTMLDivElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const pieceRef = useRef<HTMLImageElement | null>(null);
  const rotateRef = useRef<HTMLImageElement | null>(null);
  const concatRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef({ active: false, startX: 0, startVal: 0, currentVal: 0 });
  const [sliderVal, setSliderVal] = useState(0);
  const [clickPoints, setClickPoints] = useState<Array<{ x: number; y: number }>>([]);
  const [isDragging, setIsDragging] = useState(false);

  const { challenge } = props;
  const challengeId = challenge?.captchaId || "";

  useEffect(() => {
    dragRef.current.currentVal = 0;
    setSliderVal(0);
    setClickPoints([]);
    setIsDragging(false);
  }, [challengeId]);

  const maxValue = challenge?.kind === "rotate" ? 360 : challenge?.kind === "slider" || challenge?.kind === "concat" ? challenge.maxSlideX : 100;
  const clampSlider = useCallback((v: number) => Math.max(0, Math.min(maxValue, Math.round(v))), [maxValue]);
  const sliderValFromClientX = (clientX: number) => {
    const usable = Math.max(120, (trackRef.current?.getBoundingClientRect().width || 280) - SLIDER_HANDLE_WIDTH);
    return clampSlider(dragRef.current.startVal + ((clientX - dragRef.current.startX) / usable) * maxValue);
  };

  const applySliderTransforms = useCallback((nextVal: number) => {
    if (!challenge || challenge.kind === "word_click") return;
    const trackWidth = trackRef.current?.clientWidth || 280;
    const handleX = (maxValue > 0 ? nextVal / maxValue : 0) * Math.max(120, trackWidth - SLIDER_HANDLE_WIDTH);
    if (handleRef.current) {
      handleRef.current.style.transform = `translate3d(${handleX}px, 0, 0)`;
      handleRef.current.setAttribute("aria-valuenow", String(nextVal));
    }
    if (fillRef.current) {
      fillRef.current.style.transform = `scaleX(${Math.max(0, Math.min(1, (handleX + SLIDER_HANDLE_WIDTH / 2) / trackWidth))})`;
    }
    if (challenge.kind === "slider" && pieceRef.current) {
      pieceRef.current.style.transform = `translate3d(${((nextVal - 6) / challenge.pieceWidth) * 100}%, 0, 0)`;
    } else if (challenge.kind === "rotate" && rotateRef.current) {
      rotateRef.current.style.transform = `rotate(${challenge.initialAngle + nextVal}deg)`;
    } else if (challenge.kind === "concat" && concatRef.current) {
      concatRef.current.style.transform = `translate3d(${((nextVal / challenge.width) - 1) * 50}%, 0, 0)`;
    }
  }, [challenge, maxValue]);

  useEffect(() => {
    dragRef.current.currentVal = sliderVal;
    applySliderTransforms(sliderVal);
  }, [sliderVal, challengeId, applySliderTransforms]);

  useEffect(() => {
    const trackEl = trackRef.current;
    if (!trackEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => applySliderTransforms(dragRef.current.currentVal));
    observer.observe(trackEl);
    return () => observer.disconnect();
  }, [challengeId, applySliderTransforms]);

  const handleTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (props.disabled || props.loading || !challenge || challenge.kind === "word_click") return;
    const trackEl = trackRef.current;
    if (!trackEl) return;
    event.preventDefault();
    trackEl.setPointerCapture(event.pointerId);
    const rect = trackEl.getBoundingClientRect();
    const hitHandle = Boolean(handleRef.current?.contains(event.target as Node));
    const startVal = hitHandle
      ? dragRef.current.currentVal
      : clampSlider(((event.clientX - rect.left - SLIDER_HANDLE_WIDTH / 2) / Math.max(120, rect.width - SLIDER_HANDLE_WIDTH)) * maxValue);
    dragRef.current = { active: true, startX: event.clientX, startVal, currentVal: startVal };
    setIsDragging(true);
    if (!hitHandle) applySliderTransforms(startVal);
    handleRef.current?.focus({ preventScroll: true });
  };

  const handleTrackPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active || !challenge || challenge.kind === "word_click") return;
    const nextVal = sliderValFromClientX(event.clientX);
    if (nextVal !== dragRef.current.currentVal) {
      dragRef.current.currentVal = nextVal;
      applySliderTransforms(nextVal);
    }
  };

  const finishSliderDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active || !challenge || challenge.kind === "word_click") return;
    dragRef.current.active = false;
    setIsDragging(false);
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
    const finalVal = sliderValFromClientX(event.clientX);
    dragRef.current.currentVal = finalVal;
    applySliderTransforms(finalVal);
    setSliderVal(finalVal);
    props.onChange({ captchaId: challenge.captchaId, captchaType: challenge.kind, sliderValue: finalVal });
  };

  const handleSliderKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (props.disabled || props.loading || !challenge || challenge.kind === "word_click") return;
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const next = clampSlider(sliderVal + (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 12 : 4));
    setSliderVal(next);
    props.onChange({ captchaId: challenge.captchaId, captchaType: challenge.kind, sliderValue: next });
  };

  const handleWordClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (props.disabled || props.loading || !challenge || challenge.kind !== "word_click" || clickPoints.length >= challenge.promptChars.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const next = [...clickPoints, {
      x: Math.round(((event.clientX - rect.left) / rect.width) * challenge.width),
      y: Math.round(((event.clientY - rect.top) / rect.height) * challenge.height),
    }];
    setClickPoints(next);
    props.onChange(next.length === challenge.promptChars.length ? { captchaId: challenge.captchaId, captchaType: "word_click", clickPoints: next } : null);
  };

  const titleText = t(challenge ? CAPTCHA_TITLES[challenge.kind] : "人机验证");
  const sliderRatio = maxValue > 0 ? Math.max(0, Math.min(1, sliderVal / maxValue)) : 0;
  const isAnswered = Boolean(props.answer && challenge && props.answer.captchaId === challenge.captchaId);
  const headerBtnCls = "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50";

  return (
    <div className="min-w-0 space-y-2.5" data-local-captcha-kind={challenge?.kind || "loading"}>
      <div className="flex items-center justify-between gap-2">
        <Label className="text-xs font-medium text-muted-foreground">{titleText}</Label>
        <div className="flex items-center gap-1">
          {challenge?.kind === "word_click" && clickPoints.length > 0 && (
            <button type="button" onClick={() => { setClickPoints([]); props.onChange(null); }} disabled={props.disabled} className={headerBtnCls}>
              <ArrowCounterClockwiseIcon className="h-3 w-3" /><span>{t("重置")}</span>
            </button>
          )}
          <button
            type="button" onClick={props.onRefresh} disabled={props.disabled || props.refreshDisabled}
            title={props.refreshTitle} aria-label={props.refreshTitle}
            className={`${headerBtnCls} disabled:cursor-not-allowed`}
          >
            <ArrowsClockwiseIcon className={`h-3.5 w-3.5 ${props.loading ? "animate-spin" : ""}`} /><span>{t("换一张")}</span>
          </button>
        </div>
      </div>

      <div className="relative overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-recessed select-none">
        {props.loading || !challenge ? (
          <div className="flex h-[156px] items-center justify-center gap-2 text-xs text-muted-foreground">
            <SpinnerGapIcon className="h-4 w-4 animate-spin" /><span>{t("正在生成验证图形...")}</span>
          </div>
        ) : challenge.kind === "slider" ? (
          <div className="relative mx-auto w-full overflow-hidden" style={{ aspectRatio: `${challenge.width} / ${challenge.height}` }}>
            <img src={challenge.bgDataUrl} alt={t("滑块背景图")} draggable={false} className="block h-full w-full object-cover" />
            <img
              ref={pieceRef} src={challenge.pieceDataUrl} alt={t("滑块拼图块")} draggable={false}
              className="pointer-events-none absolute top-0 left-0 h-full"
              style={{ width: `${(challenge.pieceWidth / challenge.width) * 100}%`, transform: `translate3d(${((sliderVal - 6) / challenge.pieceWidth) * 100}%, 0, 0)` }}
            />
          </div>
        ) : challenge.kind === "word_click" ? (
          <div>
            <div onClick={handleWordClick} role="button" tabIndex={0} aria-label={t("按顺序点击图中文字")} className="relative mx-auto w-full cursor-crosshair overflow-hidden" style={{ aspectRatio: `${challenge.width} / ${challenge.height}` }}>
              <img src={challenge.bgDataUrl} alt={t("文字点选图")} draggable={false} className="block h-full w-full object-cover" />
              {clickPoints.map((pt, idx) => (
                <span
                  key={idx}
                  className="pointer-events-none absolute flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-white bg-sky-500 text-xs font-semibold text-white shadow"
                  style={{ left: `${(pt.x / challenge.width) * 100}%`, top: `${(pt.y / challenge.height) * 100}%` }}
                >
                  {idx + 1}
                </span>
              ))}
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-card/85 px-3 py-2 text-xs dark:bg-background/60">
              <span className={isAnswered ? "font-medium text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}>
                {isAnswered ? t("已记录验证位置，请点击登录") : t("请依次点击：")}
              </span>
              <div className="flex items-center gap-1.5">
                {challenge.promptChars.map((ch, idx) => (
                  <span key={`${ch}-${idx}`} className={`inline-flex h-6 min-w-6 items-center justify-center rounded border px-1.5 font-semibold ${idx < clickPoints.length ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" : "border-border bg-muted/40 text-foreground"}`}>
                    {ch}
                  </span>
                ))}
              </div>
            </div>
          </div>
        ) : challenge.kind === "rotate" ? (
          <div className="flex h-[168px] flex-col items-center justify-center gap-1.5 py-2">
            <div className="relative flex items-center justify-center rounded-full border border-border/60 bg-background p-1 dark:bg-[#090c12]" style={{ width: challenge.size + 8, height: challenge.size + 8 }}>
              <img
                ref={rotateRef} src={challenge.imageDataUrl} alt={t("旋转验证图")} draggable={false}
                className="pointer-events-none block rounded-full"
                style={{ width: challenge.size, height: challenge.size, transform: `rotate(${challenge.initialAngle + sliderVal}deg)` }}
              />
            </div>
          </div>
        ) : (
          <div className="relative mx-auto w-full overflow-hidden" style={{ aspectRatio: `${challenge.width} / ${challenge.height}` }}>
            <img src={challenge.bgDataUrl} alt={t("拼接背景图")} draggable={false} className="block h-full w-full object-cover" />
            <div className="pointer-events-none absolute top-0 left-0 w-full overflow-hidden" style={{ height: `${(challenge.splitY / challenge.height) * 100}%` }}>
              <div ref={concatRef} className="flex h-full w-[200%]" style={{ transform: `translate3d(${((sliderVal / challenge.width) - 1) * 50}%, 0, 0)` }}>
                <img src={challenge.topDataUrl} alt="" draggable={false} className="block h-full w-1/2 object-cover" />
                <img src={challenge.topDataUrl} alt="" draggable={false} className="block h-full w-1/2 object-cover" />
              </div>
            </div>
          </div>
        )}
      </div>

      {challenge && challenge.kind !== "word_click" && (
        <div
          ref={trackRef}
          onPointerDown={handleTrackPointerDown} onPointerMove={handleTrackPointerMove}
          onPointerUp={finishSliderDrag} onPointerCancel={finishSliderDrag}
          className="relative h-10 w-full cursor-pointer rounded-lg border border-border/80 bg-muted/50 select-none touch-none dark:bg-muted/30"
        >
          <div
            ref={fillRef}
            className={`pointer-events-none absolute inset-y-0 left-0 w-full origin-left rounded-l-lg transition-colors ${isAnswered ? "bg-emerald-500/15 dark:bg-sky-500/20" : "bg-primary/15"}`}
            style={{ transform: `scaleX(${sliderRatio})` }}
          />
          <div className={`pointer-events-none absolute inset-0 flex items-center justify-center px-12 text-xs ${isAnswered && !isDragging ? "font-medium text-emerald-700 dark:text-sky-300" : "text-muted-foreground"}`}>
            {isDragging ? t("松开确认位置") : isAnswered ? t("已记录验证位置，请点击登录") : t(CAPTCHA_DRAG_HINTS[challenge.kind])}
          </div>
          <div
            ref={handleRef} role="slider" tabIndex={props.disabled ? -1 : 0}
            aria-label={titleText} aria-valuemin={0} aria-valuemax={maxValue} aria-valuenow={sliderVal}
            onKeyDown={handleSliderKeyDown}
            className={`absolute top-0.5 bottom-0.5 left-0 flex w-[42px] cursor-grab items-center justify-center rounded-md border shadow-sm transition-colors active:cursor-grabbing ${isAnswered ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:border-sky-400/70 dark:bg-sky-500/20 dark:text-sky-300" : "border-border bg-card text-foreground hover:bg-accent"}`}
            style={{ transform: "translate3d(0, 0, 0)" }}
          >
            {isAnswered ? <CheckIcon className="h-4 w-4" /> : <DotsSixIcon className="h-4 w-4" />}
          </div>
        </div>
      )}
    </div>
  );
}
