import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { flushSync } from "react-dom";

export type SharedTransitionKind = "layout" | "theme" | "overlay" | "lens";

interface ViewTransitionLike {
  finished?: Promise<unknown>;
  skipTransition?: () => void;
}

type StartViewTransitionFn = (updateCallback: () => void) => ViewTransitionLike;

function getStartViewTransition(): StartViewTransitionFn | undefined {
  if (typeof document === "undefined") return undefined;
  const candidate = (document as unknown as { startViewTransition?: unknown }).startViewTransition;
  return typeof candidate === "function" ? (candidate as StartViewTransitionFn) : undefined;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function isLiquidGlassSurfaceActive(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.documentElement.dataset.surface === "liquid-glass" &&
    document.documentElement.dataset.embed !== "vscode"
  );
}

export function isTransparentWindowsSurface(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.documentElement.dataset.surface === "liquid-glass" &&
    document.documentElement.dataset.platform === "windows"
  );
}

export function canRunSharedTransition(): boolean {
  return (
    typeof getStartViewTransition() === "function" &&
    isLiquidGlassSurfaceActive() &&
    !isTransparentWindowsSurface() &&
    !prefersReducedMotion()
  );
}

let activeTransition: ViewTransitionLike | null = null;
let isInsideTransitionUpdate = false;

/**
 * Runs a React state update inside the native View Transitions API when
 * Liquid Glass mode is active, enabling physical shared-element morphing
 * across dock panes, overlays, graph lenses, and theme switches.
 * On transparent Windows WebView2 Acrylic surfaces, bypasses Chromium's
 * full-viewport ViewTransition snapshot to prevent DWM swapchain flashing
 * and relies on GPU-composited CSS animations + `useSharedPill` instead.
 */
export function runSharedTransition(
  update: () => void,
  options?: { kind?: SharedTransitionKind }
): void {
  const startViewTransition = getStartViewTransition();
  if (
    isInsideTransitionUpdate ||
    !startViewTransition ||
    !isLiquidGlassSurfaceActive() ||
    isTransparentWindowsSurface() ||
    prefersReducedMotion()
  ) {
    update();
    return;
  }

  const kind = options?.kind ?? "layout";

  // Cancel any stale in-flight transition so rapid user clicks stay crisp and never stall.
  if (activeTransition) {
    try {
      activeTransition.skipTransition?.();
    } catch {
      // Ignore skip errors from already-settled transitions.
    }
    activeTransition = null;
  }

  const root = document.documentElement;
  root.dataset.transitionKind = kind;

  try {
    const transition = startViewTransition.call(document, () => {
      isInsideTransitionUpdate = true;
      try {
        flushSync(update);
      } finally {
        isInsideTransitionUpdate = false;
      }
    });
    activeTransition = transition;
    const clear = () => {
      if (activeTransition === transition) {
        activeTransition = null;
        delete root.dataset.transitionKind;
      }
    };
    if (transition?.finished && typeof transition.finished.finally === "function") {
      void transition.finished.catch(() => undefined).finally(clear);
    } else {
      clear();
    }
  } catch {
    delete root.dataset.transitionKind;
    update();
  }
}

export interface SharedPillMetrics {
  left: number;
  top: number;
  width: number;
  height: number;
  ready: boolean;
  animated: boolean;
  moving: boolean;
}

export interface SharedPillBinding<T extends HTMLElement = HTMLDivElement> {
  containerRef: RefObject<T | null>;
  indicatorStyle: CSSProperties;
  indicatorClassName: string;
  ready: boolean;
}

/**
 * Measures the currently active tab/segment inside a container and drives a
 * floating Liquid Glass shared-element indicator pill that slides and morphs
 * smoothly between items.
 */
export function useSharedPill<T extends HTMLElement = HTMLDivElement>(
  activeKey: string | number | null | undefined,
  deps: readonly unknown[] = []
): SharedPillBinding<T> {
  const containerRef = useRef<T | null>(null);
  const prevKeyRef = useRef<string | number | null | undefined>(activeKey);
  const hasMeasuredRef = useRef(false);
  const moveTimerRef = useRef<number | null>(null);
  const [metrics, setMetrics] = useState<SharedPillMetrics>({
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    ready: false,
    animated: false,
    moving: false
  });

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const measure = (keyChanged: boolean) => {
      const target =
        container.querySelector<HTMLElement>('[data-shared-pill-active="true"]') ??
        container.querySelector<HTMLElement>(".active, .is-active, [aria-selected='true'], [aria-pressed='true']");
      if (!target) {
        setMetrics((prev) => (prev.ready ? { ...prev, ready: false, moving: false } : prev));
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      if (containerRect.width <= 0 || targetRect.width <= 0 || targetRect.height <= 0) {
        return;
      }

      const left =
        Math.round(
          (targetRect.left - containerRect.left - container.clientLeft + container.scrollLeft) * 100
        ) / 100;
      const top =
        Math.round(
          (targetRect.top - containerRect.top - container.clientTop + container.scrollTop) * 100
        ) / 100;
      const width = Math.round(targetRect.width * 100) / 100;
      const height = Math.round(targetRect.height * 100) / 100;

      const shouldAnimate = hasMeasuredRef.current && !prefersReducedMotion();
      const shouldPulse = shouldAnimate && keyChanged;
      hasMeasuredRef.current = true;

      if (moveTimerRef.current !== null) {
        window.clearTimeout(moveTimerRef.current);
        moveTimerRef.current = null;
      }

      setMetrics((prev) => {
        if (
          prev.ready &&
          prev.left === left &&
          prev.top === top &&
          prev.width === width &&
          prev.height === height &&
          prev.animated === shouldAnimate &&
          prev.moving === shouldPulse
        ) {
          return prev;
        }
        return { left, top, width, height, ready: true, animated: shouldAnimate, moving: shouldPulse };
      });

      if (shouldPulse) {
        moveTimerRef.current = window.setTimeout(() => {
          moveTimerRef.current = null;
          setMetrics((prev) => (prev.moving ? { ...prev, moving: false } : prev));
        }, 260);
      }
    };

    const keyChanged = prevKeyRef.current !== activeKey;
    prevKeyRef.current = activeKey;
    measure(keyChanged);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => measure(false));
      observer.observe(container);
      const children = container.querySelectorAll<HTMLElement>("button, [role='tab']");
      children.forEach((el) => observer?.observe(el));
    }

    const onResize = () => measure(false);
    window.addEventListener("resize", onResize);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, ...deps]);

  useEffect(() => {
    return () => {
      if (moveTimerRef.current !== null) {
        window.clearTimeout(moveTimerRef.current);
      }
    };
  }, []);

  const indicatorStyle: CSSProperties = metrics.ready
    ? {
        width: `${metrics.width}px`,
        height: `${metrics.height}px`,
        transform: `translate3d(${metrics.left}px, ${metrics.top}px, 0)`,
        opacity: 1
      }
    : {
        opacity: 0
      };

  const indicatorClassName = `lg-shared-pill${metrics.animated ? " is-animated" : ""}${
    metrics.moving ? " is-moving" : ""
  }`;

  return {
    containerRef,
    indicatorStyle,
    indicatorClassName,
    ready: metrics.ready
  };
}
