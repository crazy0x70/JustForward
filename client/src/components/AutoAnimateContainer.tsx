import autoAnimate from "@formkit/auto-animate";
import { type ComponentPropsWithoutRef, type ElementType, type ReactNode, useCallback, useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { useMotionEnabled } from "./MotionPolicy";

type AutoAnimateContainerProps<T extends ElementType = "div"> = {
  as?: T;
  children: ReactNode;
  className?: string;
  duration?: number;
  layout?: boolean;
} & Omit<ComponentPropsWithoutRef<T>, "as" | "children" | "className">;

const standardCardGridClassPattern = /\bstandard-card-grid(?:-compact)?\b/;
const LAYOUT_ANIMATION_CHILD_LIMIT = 36;
const MOTION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

function isDialogMotionLocked() {
  if (typeof document === "undefined") return false;
  return document.body.hasAttribute("data-dialog-motion-lock")
    || document.body.hasAttribute("data-dialog-scroll-lock")
    || document.body.hasAttribute("data-scroll-locked")
    || Date.now() < Number(document.body.dataset.dialogMotionLockUntil || "0");
}

const visibleHtmlChildren = (container: Element) =>
  Array.from(container.children).filter((child): child is HTMLElement => child instanceof HTMLElement && window.getComputedStyle(child).display !== "none");

const measureChildren = (container: Element) =>
  new Map<Element, DOMRect>(visibleHtmlChildren(container).map((child) => [child, child.getBoundingClientRect()]));

export default function AutoAnimateContainer<T extends ElementType = "div">({
  as, children, className, duration = 180, layout, ...props
}: AutoAnimateContainerProps<T>) {
  const motionEnabled = useMotionEnabled();
  const elementRef = useRef<Element | null>(null);
  const previousRectsRef = useRef<Map<Element, DOMRect>>(new Map());
  const frameRef = useRef<number | null>(null);
  const animationsRef = useRef<WeakMap<Element, Animation>>(new WeakMap());
  const Component = (as || "div") as ElementType;
  const animateLayout = layout ?? standardCardGridClassPattern.test(className || "");
  const setRef = useCallback((node: Element | null) => { elementRef.current = node; }, []);

  useLayoutEffect(() => {
    const container = elementRef.current;
    if (!motionEnabled) {
      Array.from(container?.children || []).forEach((child) => child.getAnimations?.().forEach((a) => a.cancel()));
      return;
    }
    if (!(container instanceof HTMLElement) || animateLayout) return;
    const controller = autoAnimate(container, (el, action, oldCoords, newCoords) => {
      const keyframes: Keyframe[] = action === "add"
        ? [{ transform: "scale(0.97)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }]
        : action === "remove"
          ? [{ transform: "scale(1)", opacity: 1 }, { transform: "scale(0.97)", opacity: 0 }]
          : [{ transform: `translate3d(${(oldCoords?.left ?? 0) - (newCoords?.left ?? 0)}px, ${(oldCoords?.top ?? 0) - (newCoords?.top ?? 0)}px, 0)` }, { transform: "translate3d(0, 0, 0)" }];
      return new KeyframeEffect(el, keyframes, { duration, easing: MOTION_EASING });
    });
    return () => controller.destroy?.();
  }, [animateLayout, duration, motionEnabled, as]);

  useLayoutEffect(() => {
    const container = elementRef.current;
    if (!motionEnabled || !animateLayout || !container || typeof window === "undefined" || typeof ResizeObserver === "undefined") {
      previousRectsRef.current = new Map();
      return;
    }

    const animateFromPreviousLayout = () => {
      if (visibleHtmlChildren(container).length > LAYOUT_ANIMATION_CHILD_LIMIT) { previousRectsRef.current = new Map(); return; }
      if (isDialogMotionLocked()) { previousRectsRef.current = measureChildren(container); return; }
      const previousRects = previousRectsRef.current;
      const visibleRects = measureChildren(container);
      const animatedChildren = new Set<Element>();
      Array.from(container.children).forEach((child) => {
        if (animationsRef.current.has(child)) animatedChildren.add(child);
        animationsRef.current.get(child)?.cancel();
      });
      const nextRects = measureChildren(container);

      if (previousRects.size > 0) {
        nextRects.forEach((nextRect, child) => {
          const prevRect = animatedChildren.has(child) ? visibleRects.get(child) : previousRects.get(child);
          if (!prevRect || typeof (child as HTMLElement).animate !== "function") return;
          const dx = prevRect.left - nextRect.left, dy = prevRect.top - nextRect.top;
          if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
          const animation = (child as HTMLElement).animate(
            [{ transform: `translate(${dx}px, ${dy}px)`, transformOrigin: "top left" }, { transform: "none", transformOrigin: "top left" }],
            { duration, easing: MOTION_EASING },
          );
          animationsRef.current.set(child, animation);
          const clear = () => { if (animationsRef.current.get(child) === animation) animationsRef.current.delete(child); };
          animation.onfinish = () => { clear(); animation.cancel(); };
          animation.oncancel = clear;
        });
      }
      previousRectsRef.current = nextRects;
    };

    animateFromPreviousLayout();
    const observer = new ResizeObserver(() => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = window.requestAnimationFrame(() => { frameRef.current = null; animateFromPreviousLayout(); });
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      previousRectsRef.current = new Map();
      Array.from(container.children).forEach((child) => animationsRef.current.get(child)?.cancel());
    };
  }, [animateLayout, duration, motionEnabled]);

  return <Component ref={setRef} className={cn(className)} {...props}>{children}</Component>;
}
