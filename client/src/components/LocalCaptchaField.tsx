import { t } from "@/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowCounterClockwiseIcon, ArrowsClockwiseIcon, CheckIcon, DotsSixIcon, SpinnerGapIcon } from "@phosphor-icons/react";
import { Label } from "./ui/label";

export type LocalCaptchaChallenge =
  | {
      kind: "slider";
      captchaId: string;
      width: number;
      height: number;
      pieceWidth: number;
      maxSlideX: number;
      bgDataUrl: string;
      pieceDataUrl: string;
      expiresAt: number;
    }
  | {
      kind: "word_click";
      captchaId: string;
      width: number;
      height: number;
      promptChars: string[];
      bgDataUrl: string;
      expiresAt: number;
    }
  | {
      kind: "rotate";
      captchaId: string;
      size: number;
      initialAngle: number;
      imageDataUrl: string;
      expiresAt: number;
    }
  | {
      kind: "concat";
      captchaId: string;
      width: number;
      height: number;
      splitY: number;
      maxSlideX: number;
      bgDataUrl: string;
      topDataUrl: string;
      expiresAt: number;
    };

export type LocalCaptchaAnswer = {
  captchaId: string;
  captchaType: LocalCaptchaChallenge["kind"];
  sliderValue?: number;
  clickPoints?: Array<{ x: number; y: number }>;
};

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
  const SLIDER_HANDLE_WIDTH = 42;
  const trackRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<HTMLDivElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const pieceRef = useRef<HTMLImageElement | null>(null);
  const rotateRef = useRef<HTMLImageElement | null>(null);
  const concatRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const dragStartClientXRef = useRef(0);
  const dragStartValueRef = useRef(0);
  const dragCurrentValueRef = useRef(0);
  const [sliderVal, setSliderVal] = useState(0);
  const [clickPoints, setClickPoints] = useState<Array<{ x: number; y: number }>>([]);
  const [isDragging, setIsDragging] = useState(false);

  const challenge = props.challenge;
  const challengeId = challenge?.captchaId || "";

  useEffect(() => {
    dragCurrentValueRef.current = 0;
    setSliderVal(0);
    setClickPoints([]);
    setIsDragging(false);
  }, [challengeId]);

  const maxValue = challenge?.kind === "rotate"
    ? 360
    : challenge?.kind === "slider"
      ? challenge.maxSlideX
      : challenge?.kind === "concat"
        ? challenge.maxSlideX
        : 100;

  const clampSlider = useCallback(
    (v: number) => Math.max(0, Math.min(maxValue, Math.round(v))),
    [maxValue],
  );

  const applySliderTransforms = useCallback((nextVal: number) => {
    if (!challenge || challenge.kind === "word_click") return;
    const ratio = maxValue > 0 ? nextVal / maxValue : 0;
    const trackWidth = trackRef.current?.clientWidth || 280;
    const usableWidth = Math.max(120, trackWidth - SLIDER_HANDLE_WIDTH);
    const handleX = ratio * usableWidth;
    if (handleRef.current) {
      handleRef.current.style.transform = `translate3d(${handleX}px, 0, 0)`;
      handleRef.current.setAttribute("aria-valuenow", String(nextVal));
    }
    if (fillRef.current) {
      const fillRatio = Math.max(0, Math.min(1, (handleX + SLIDER_HANDLE_WIDTH / 2) / trackWidth));
      fillRef.current.style.transform = `scaleX(${fillRatio})`;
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
    dragCurrentValueRef.current = sliderVal;
    applySliderTransforms(sliderVal);
  }, [sliderVal, challengeId, applySliderTransforms]);

  useEffect(() => {
    const trackEl = trackRef.current;
    if (!trackEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      applySliderTransforms(dragCurrentValueRef.current);
    });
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
    const usableWidth = Math.max(120, rect.width - SLIDER_HANDLE_WIDTH);
    const hitHandle = Boolean(handleRef.current && handleRef.current.contains(event.target as Node));
    const startVal = hitHandle
      ? dragCurrentValueRef.current
      : clampSlider(((event.clientX - rect.left - SLIDER_HANDLE_WIDTH / 2) / usableWidth) * maxValue);

    draggingRef.current = true;
    setIsDragging(true);
    dragStartClientXRef.current = event.clientX;
    dragStartValueRef.current = startVal;
    dragCurrentValueRef.current = startVal;
    if (!hitHandle) {
      applySliderTransforms(startVal);
    }
    handleRef.current?.focus({ preventScroll: true });
  };

  const handleTrackPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || !challenge || challenge.kind === "word_click") return;
    const usableWidth = Math.max(120, (trackRef.current?.getBoundingClientRect().width || 280) - SLIDER_HANDLE_WIDTH);
    const deltaRatio = (event.clientX - dragStartClientXRef.current) / usableWidth;
    const nextVal = clampSlider(dragStartValueRef.current + deltaRatio * maxValue);
    if (nextVal !== dragCurrentValueRef.current) {
      dragCurrentValueRef.current = nextVal;
      applySliderTransforms(nextVal);
    }
  };

  const finishSliderDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || !challenge || challenge.kind === "word_click") return;
    draggingRef.current = false;
    setIsDragging(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore release errors.
    }
    const usableWidth = Math.max(120, (trackRef.current?.getBoundingClientRect().width || 280) - SLIDER_HANDLE_WIDTH);
    const deltaRatio = (event.clientX - dragStartClientXRef.current) / usableWidth;
    const finalVal = clampSlider(dragStartValueRef.current + deltaRatio * maxValue);
    dragCurrentValueRef.current = finalVal;
    applySliderTransforms(finalVal);
    setSliderVal(finalVal);
    props.onChange({
      captchaId: challenge.captchaId,
      captchaType: challenge.kind,
      sliderValue: finalVal,
    });
  };

  const handleSliderKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (props.disabled || props.loading || !challenge || challenge.kind === "word_click") return;
    const step = event.shiftKey ? 12 : 4;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const next = clampSlider(sliderVal + (event.key === "ArrowRight" ? step : -step));
      setSliderVal(next);
      props.onChange({
        captchaId: challenge.captchaId,
        captchaType: challenge.kind,
        sliderValue: next,
      });
    }
  };

  const handleWordClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (props.disabled || props.loading || !challenge || challenge.kind !== "word_click") return;
    if (clickPoints.length >= challenge.promptChars.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.round(((event.clientX - rect.left) / rect.width) * challenge.width);
    const y = Math.round(((event.clientY - rect.top) / rect.height) * challenge.height);
    const next = [...clickPoints, { x, y }];
    setClickPoints(next);
    if (next.length === challenge.promptChars.length) {
      props.onChange({
        captchaId: challenge.captchaId,
        captchaType: "word_click",
        clickPoints: next,
      });
    } else {
      props.onChange(null);
    }
  };

  const clearWordClicks = () => {
    setClickPoints([]);
    props.onChange(null);
  };

  const titleText = !challenge
    ? t("人机验证")
    : challenge.kind === "slider"
      ? t("滑块验证码")
      : challenge.kind === "word_click"
        ? t("文字点选验证码")
        : challenge.kind === "rotate"
          ? t("旋转验证码")
          : t("拼图验证码");

  const sliderRatio = maxValue > 0 ? Math.max(0, Math.min(1, sliderVal / maxValue)) : 0;
  const isAnswered = Boolean(props.answer && challenge && props.answer.captchaId === challenge.captchaId);

  return (
    <div className="min-w-0 space-y-2.5" data-local-captcha-kind={challenge?.kind || "loading"}>
      <div className="flex items-center justify-between gap-2">
        <Label className="text-xs font-medium text-muted-foreground">{titleText}</Label>
        <div className="flex items-center gap-1">
          {challenge?.kind === "word_click" && clickPoints.length > 0 && (
            <button
              type="button"
              onClick={clearWordClicks}
              disabled={props.disabled}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              <ArrowCounterClockwiseIcon className="h-3 w-3" />
              <span>{t("重置")}</span>
            </button>
          )}
          <button
            type="button"
            onClick={props.onRefresh}
            disabled={props.disabled || props.refreshDisabled}
            title={props.refreshTitle}
            aria-label={props.refreshTitle}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ArrowsClockwiseIcon className={`h-3.5 w-3.5 ${props.loading ? "animate-spin" : ""}`} />
            <span>{t("换一张")}</span>
          </button>
        </div>
      </div>

      {/* Visual challenge stage */}
      <div className="relative overflow-hidden rounded-lg border border-kumo-hairline bg-kumo-recessed select-none">
        {props.loading || !challenge ? (
          <div className="flex h-[156px] items-center justify-center gap-2 text-xs text-muted-foreground">
            <SpinnerGapIcon className="h-4 w-4 animate-spin" />
            <span>{t("正在生成验证图形...")}</span>
          </div>
        ) : challenge.kind === "slider" ? (
          <div
            className="relative mx-auto w-full overflow-hidden"
            style={{ aspectRatio: `${challenge.width} / ${challenge.height}` }}
          >
            <img
              src={challenge.bgDataUrl}
              alt={t("滑块背景图")}
              draggable={false}
              className="block h-full w-full object-cover"
            />
            <img
              ref={pieceRef}
              src={challenge.pieceDataUrl}
              alt={t("滑块拼图块")}
              draggable={false}
              className="pointer-events-none absolute top-0 left-0 h-full"
              style={{
                width: `${(challenge.pieceWidth / challenge.width) * 100}%`,
                transform: `translate3d(${((sliderVal - 6) / challenge.pieceWidth) * 100}%, 0, 0)`,
              }}
            />
          </div>
        ) : challenge.kind === "word_click" ? (
          <div>
            <div
              onClick={handleWordClick}
              role="button"
              tabIndex={0}
              aria-label={t("按顺序点击图中文字")}
              className="relative mx-auto w-full cursor-crosshair overflow-hidden"
              style={{ aspectRatio: `${challenge.width} / ${challenge.height}` }}
            >
              <img
                src={challenge.bgDataUrl}
                alt={t("文字点选图")}
                draggable={false}
                className="block h-full w-full object-cover"
              />
              {clickPoints.map((pt, idx) => (
                <span
                  key={idx}
                  className="pointer-events-none absolute flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-white bg-sky-500 text-xs font-semibold text-white shadow"
                  style={{
                    left: `${(pt.x / challenge.width) * 100}%`,
                    top: `${(pt.y / challenge.height) * 100}%`,
                  }}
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
                  <span
                    key={`${ch}-${idx}`}
                    className={`inline-flex h-6 min-w-6 items-center justify-center rounded border px-1.5 font-semibold ${
                      idx < clickPoints.length
                        ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                        : "border-border bg-muted/40 text-foreground"
                    }`}
                  >
                    {ch}
                  </span>
                ))}
              </div>
            </div>
          </div>
        ) : challenge.kind === "rotate" ? (
          <div className="flex h-[168px] flex-col items-center justify-center gap-1.5 py-2">
            <div
              className="relative flex items-center justify-center rounded-full border border-border/60 bg-background p-1 dark:bg-[#090c12]"
              style={{ width: challenge.size + 8, height: challenge.size + 8 }}
            >
              <img
                ref={rotateRef}
                src={challenge.imageDataUrl}
                alt={t("旋转验证图")}
                draggable={false}
                className="pointer-events-none block rounded-full"
                style={{
                  width: challenge.size,
                  height: challenge.size,
                  transform: `rotate(${challenge.initialAngle + sliderVal}deg)`,
                }}
              />
            </div>
          </div>
        ) : (
          <div
            className="relative mx-auto w-full overflow-hidden"
            style={{ aspectRatio: `${challenge.width} / ${challenge.height}` }}
          >
            <img
              src={challenge.bgDataUrl}
              alt={t("拼接背景图")}
              draggable={false}
              className="block h-full w-full object-cover"
            />
            <div
              className="pointer-events-none absolute top-0 left-0 w-full overflow-hidden"
              style={{ height: `${(challenge.splitY / challenge.height) * 100}%` }}
            >
              <div
                ref={concatRef}
                className="flex h-full w-[200%]"
                style={{
                  transform: `translate3d(${((sliderVal / challenge.width) - 1) * 50}%, 0, 0)`,
                }}
              >
                <img src={challenge.topDataUrl} alt="" draggable={false} className="block h-full w-1/2 object-cover" />
                <img src={challenge.topDataUrl} alt="" draggable={false} className="block h-full w-1/2 object-cover" />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Slider track for slider / rotate / concat modes */}
      {challenge && challenge.kind !== "word_click" && (
        <div
          ref={trackRef}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={finishSliderDrag}
          onPointerCancel={finishSliderDrag}
          className="relative h-10 w-full cursor-pointer rounded-lg border border-border/80 bg-muted/50 select-none touch-none dark:bg-muted/30"
        >
          <div
            ref={fillRef}
            className={`pointer-events-none absolute inset-y-0 left-0 w-full origin-left rounded-l-lg transition-colors ${
              isAnswered ? "bg-emerald-500/15 dark:bg-sky-500/20" : "bg-primary/15"
            }`}
            style={{ transform: `scaleX(${Math.max(0, Math.min(1, sliderRatio))})` }}
          />
          <div
            className={`pointer-events-none absolute inset-0 flex items-center justify-center px-12 text-xs ${
              isAnswered && !isDragging
                ? "font-medium text-emerald-700 dark:text-sky-300"
                : "text-muted-foreground"
            }`}
          >
            {isDragging
              ? t("松开确认位置")
              : isAnswered
                ? t("已记录验证位置，请点击登录")
                : challenge.kind === "rotate"
                  ? t("拖动滑块将图形旋转至正向")
                  : challenge.kind === "concat"
                    ? t("拖动滑块对齐上下拼接图形")
                    : t("向右拖动滑块对齐缺口拼图")}
          </div>
          <div
            ref={handleRef}
            role="slider"
            tabIndex={props.disabled ? -1 : 0}
            aria-label={titleText}
            aria-valuemin={0}
            aria-valuemax={maxValue}
            aria-valuenow={sliderVal}
            onKeyDown={handleSliderKeyDown}
            className={`absolute top-0.5 bottom-0.5 left-0 flex w-[42px] cursor-grab items-center justify-center rounded-md border shadow-sm transition-colors active:cursor-grabbing ${
              isAnswered
                ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:border-sky-400/70 dark:bg-sky-500/20 dark:text-sky-300"
                : "border-border bg-card text-foreground hover:bg-accent"
            }`}
            style={{ transform: "translate3d(0, 0, 0)" }}
          >
            {isAnswered ? <CheckIcon className="h-4 w-4" /> : <DotsSixIcon className="h-4 w-4" />}
          </div>
        </div>
      )}
    </div>
  );
}
