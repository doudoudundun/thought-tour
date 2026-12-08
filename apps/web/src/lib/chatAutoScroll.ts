import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export const DEFAULT_BOTTOM_THRESHOLD_PX = 32;

export interface ScrollFollowState {
  pinned: boolean;
  lastScrollTop: number;
  lastScrollHeight: number;
  hasNewContentBelow: boolean;
}

export interface ScrollFollowMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  thresholdPx?: number;
  programmatic?: boolean;
  userIntentScrollUp?: boolean;
  scrollbarDragging?: boolean;
}

export function isNearBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  thresholdPx = DEFAULT_BOTTOM_THRESHOLD_PX
): boolean {
  if (scrollHeight <= clientHeight + 4) return true;
  const distanceFromBottom = Math.max(0, scrollHeight - clientHeight - scrollTop);
  return distanceFromBottom <= thresholdPx;
}

export function createInitialScrollFollowState(): ScrollFollowState {
  return {
    pinned: true,
    lastScrollTop: 0,
    lastScrollHeight: 0,
    hasNewContentBelow: false
  };
}

/**
 * Computes the next smart-follow scroll state from DOM scroll/interaction metrics.
 * Once the user scrolls upward or grabs the scrollbar away from bottom, auto-follow yields
 * immediately and only resumes when returning near bottom or explicitly jumping down.
 */
export function evaluateScrollFollow(
  prev: ScrollFollowState,
  metrics: ScrollFollowMetrics
): ScrollFollowState {
  const threshold = metrics.thresholdPx ?? DEFAULT_BOTTOM_THRESHOLD_PX;
  const nearBottom = isNearBottom(metrics.scrollTop, metrics.scrollHeight, metrics.clientHeight, threshold);

  if (metrics.programmatic) {
    return {
      pinned: true,
      lastScrollTop: metrics.scrollTop,
      lastScrollHeight: metrics.scrollHeight,
      hasNewContentBelow: false
    };
  }

  if (metrics.userIntentScrollUp) {
    return {
      pinned: false,
      lastScrollTop: metrics.scrollTop,
      lastScrollHeight: metrics.scrollHeight,
      hasNewContentBelow: prev.hasNewContentBelow || !nearBottom
    };
  }

  const movedUp = metrics.scrollTop < prev.lastScrollTop - 1;
  if (metrics.scrollbarDragging) {
    if (movedUp || !nearBottom) {
      return {
        pinned: false,
        lastScrollTop: metrics.scrollTop,
        lastScrollHeight: metrics.scrollHeight,
        hasNewContentBelow: prev.hasNewContentBelow || !nearBottom
      };
    }
    return {
      pinned: true,
      lastScrollTop: metrics.scrollTop,
      lastScrollHeight: metrics.scrollHeight,
      hasNewContentBelow: false
    };
  }

  if (nearBottom) {
    return {
      pinned: true,
      lastScrollTop: metrics.scrollTop,
      lastScrollHeight: metrics.scrollHeight,
      hasNewContentBelow: false
    };
  }

  const userMovedPosition = Math.abs(metrics.scrollTop - prev.lastScrollTop) > 1;
  const sameHeight = Math.abs(metrics.scrollHeight - prev.lastScrollHeight) <= 1;
  if (movedUp || userMovedPosition || (sameHeight && !nearBottom)) {
    return {
      pinned: false,
      lastScrollTop: metrics.scrollTop,
      lastScrollHeight: metrics.scrollHeight,
      hasNewContentBelow: prev.hasNewContentBelow
    };
  }

  return {
    pinned: prev.pinned,
    lastScrollTop: metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    hasNewContentBelow: !prev.pinned
  };
}

export interface UseSmartAutoScrollOptions {
  /** Monotonic/changing signal whenever message content or streaming output grows. */
  contentKey: string | number;
  /** Changes when switching conversations or resetting view, re-pinning to bottom. */
  resetKey?: string | number;
  /** Bottom distance tolerance in px. */
  thresholdPx?: number;
}

export interface UseSmartAutoScrollResult<T extends HTMLElement = HTMLDivElement> {
  scrollRef: RefObject<T | null>;
  isPinned: boolean;
  isScrollable: boolean;
  hasNewContentBelow: boolean;
  jumpToBottom: (behavior?: ScrollBehavior) => void;
  markUserIntentUp: () => void;
  onScroll: () => void;
  onWheel: (event: React.WheelEvent<T>) => void;
  onPointerDown: (event: React.PointerEvent<T>) => void;
  onTouchStart: (event: React.TouchEvent<T>) => void;
  onTouchMove: (event: React.TouchEvent<T>) => void;
  onKeyDown: (event: React.KeyboardEvent<T>) => void;
}

export function useSmartAutoScroll<T extends HTMLElement = HTMLDivElement>(
  options: UseSmartAutoScrollOptions
): UseSmartAutoScrollResult<T> {
  const { contentKey, resetKey, thresholdPx = DEFAULT_BOTTOM_THRESHOLD_PX } = options;
  const scrollRef = useRef<T | null>(null);
  const stateRef = useRef<ScrollFollowState>(createInitialScrollFollowState());
  const draggingScrollbarRef = useRef(false);
  const touchStartYRef = useRef<number | null>(null);
  const programmaticUntilRef = useRef(0);

  const [isPinned, setIsPinned] = useState(true);
  const [isScrollable, setIsScrollable] = useState(false);
  const [hasNewContentBelow, setHasNewContentBelow] = useState(false);

  const syncReactFlags = useCallback((el: HTMLElement | null, next: ScrollFollowState) => {
    stateRef.current = next;
    setIsPinned(next.pinned);
    setHasNewContentBelow(next.hasNewContentBelow && !next.pinned);
    if (el) {
      setIsScrollable(el.scrollHeight > el.clientHeight + 8);
    }
  }, []);

  const performScrollToBottom = useCallback(
    (behavior: ScrollBehavior = "auto") => {
      const el = scrollRef.current;
      if (!el) return;
      programmaticUntilRef.current = performance.now() + 80;
      if (behavior === "smooth" && typeof el.scrollTo === "function") {
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      } else {
        el.scrollTop = el.scrollHeight;
      }
      const next = evaluateScrollFollow(stateRef.current, {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        thresholdPx,
        programmatic: true
      });
      syncReactFlags(el, next);
    },
    [syncReactFlags, thresholdPx]
  );

  const markUserIntentUp = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollHeight <= el.clientHeight + 4) return;
    const next = evaluateScrollFollow(stateRef.current, {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      thresholdPx,
      userIntentScrollUp: true
    });
    syncReactFlags(el, next);
  }, [syncReactFlags, thresholdPx]);

  useEffect(() => {
    stateRef.current = createInitialScrollFollowState();
    setIsPinned(true);
    setHasNewContentBelow(false);
    const raf = requestAnimationFrame(() => performScrollToBottom("auto"));
    return () => cancelAnimationFrame(raf);
  }, [resetKey, performScrollToBottom]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setIsScrollable(el.scrollHeight > el.clientHeight + 8);
    if (stateRef.current.pinned && !draggingScrollbarRef.current) {
      performScrollToBottom("auto");
    } else if (!stateRef.current.pinned && el.scrollHeight > stateRef.current.lastScrollHeight + 2) {
      syncReactFlags(el, {
        ...stateRef.current,
        lastScrollHeight: el.scrollHeight,
        hasNewContentBelow: true
      });
    }
  }, [contentKey, performScrollToBottom, syncReactFlags]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      setIsScrollable(el.scrollHeight > el.clientHeight + 8);
      if (stateRef.current.pinned && !draggingScrollbarRef.current) {
        performScrollToBottom("auto");
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [performScrollToBottom]);

  useEffect(() => {
    const stopDrag = () => {
      if (!draggingScrollbarRef.current) return;
      draggingScrollbarRef.current = false;
      const el = scrollRef.current;
      if (!el) return;
      const next = evaluateScrollFollow(stateRef.current, {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        thresholdPx
      });
      syncReactFlags(el, next);
    };
    window.addEventListener("pointerup", stopDrag);
    window.addEventListener("pointercancel", stopDrag);
    return () => {
      window.removeEventListener("pointerup", stopDrag);
      window.removeEventListener("pointercancel", stopDrag);
    };
  }, [syncReactFlags, thresholdPx]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const isProgrammatic = performance.now() <= programmaticUntilRef.current && !draggingScrollbarRef.current;
    const next = evaluateScrollFollow(stateRef.current, {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      thresholdPx,
      programmatic: isProgrammatic && stateRef.current.pinned,
      scrollbarDragging: draggingScrollbarRef.current
    });
    syncReactFlags(el, next);
  }, [syncReactFlags, thresholdPx]);

  const onWheel = useCallback(
    (event: React.WheelEvent<HTMLElement>) => {
      if (event.deltaY < 0) {
        markUserIntentUp();
      }
    },
    [markUserIntentUp]
  );

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      const el = scrollRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      // Vertical scrollbar sits outside clientWidth on the right edge (plus generous 18px gutter fallback).
      const scrollbarLeft = el.clientWidth > 0 ? rect.left + el.clientWidth : rect.right - 18;
      const inVerticalScrollbar = event.clientX >= scrollbarLeft - 2 || event.clientX >= rect.right - 20;
      if (inVerticalScrollbar && el.scrollHeight > el.clientHeight + 4) {
        draggingScrollbarRef.current = true;
        const next = evaluateScrollFollow(stateRef.current, {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          thresholdPx,
          scrollbarDragging: true,
          userIntentScrollUp: true
        });
        syncReactFlags(el, next);
      }
    },
    [syncReactFlags, thresholdPx]
  );

  const onTouchStart = useCallback((event: React.TouchEvent<HTMLElement>) => {
    touchStartYRef.current = event.touches[0]?.clientY ?? null;
  }, []);

  const onTouchMove = useCallback(
    (event: React.TouchEvent<HTMLElement>) => {
      const startY = touchStartYRef.current;
      const currentY = event.touches[0]?.clientY;
      if (startY !== null && currentY !== undefined && currentY - startY > 4) {
        markUserIntentUp();
      }
    },
    [markUserIntentUp]
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home") {
        markUserIntentUp();
      }
    },
    [markUserIntentUp]
  );

  const jumpToBottom = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      draggingScrollbarRef.current = false;
      performScrollToBottom(behavior);
    },
    [performScrollToBottom]
  );

  return {
    scrollRef,
    isPinned,
    isScrollable,
    hasNewContentBelow,
    jumpToBottom,
    markUserIntentUp,
    onScroll,
    onWheel,
    onPointerDown,
    onTouchStart,
    onTouchMove,
    onKeyDown
  };
}
