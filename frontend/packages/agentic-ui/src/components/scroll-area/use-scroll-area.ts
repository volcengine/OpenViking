/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useRef, useState } from "react";

import { ScrollDirection } from "./interface";

export type ScrollMetrics = {
  canScrollBackward: boolean;
  canScrollForward: boolean;
  hasOverflow: boolean;
};

type UseScrollAreaOptions = {
  direction: ScrollDirection;
  scrollStep?: number;
  smooth: boolean;
};

const INITIAL_METRICS: ScrollMetrics = {
  canScrollBackward: false,
  canScrollForward: false,
  hasOverflow: false,
};

const SCROLL_THRESHOLD = 1;

export const useScrollArea = ({
  direction,
  scrollStep,
  smooth,
}: UseScrollAreaOptions) => {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [metrics, setMetrics] = useState<ScrollMetrics>(INITIAL_METRICS);

  const isHorizontal = direction === "horizontal";

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;

    if (!viewport) {
      return;
    }

    const updateMetrics = () => {
      const scrollOffset = isHorizontal
        ? viewport.scrollLeft
        : viewport.scrollTop;
      const clientSize = isHorizontal
        ? viewport.clientWidth
        : viewport.clientHeight;
      const scrollSize = isHorizontal
        ? viewport.scrollWidth
        : viewport.scrollHeight;
      const maxScroll = Math.max(scrollSize - clientSize, 0);

      const nextMetrics = {
        hasOverflow: maxScroll > SCROLL_THRESHOLD,
        canScrollBackward: scrollOffset > SCROLL_THRESHOLD,
        canScrollForward: scrollOffset < maxScroll - SCROLL_THRESHOLD,
      };

      setMetrics((prev) => {
        if (
          prev.hasOverflow === nextMetrics.hasOverflow &&
          prev.canScrollBackward === nextMetrics.canScrollBackward &&
          prev.canScrollForward === nextMetrics.canScrollForward
        ) {
          return prev;
        }

        return nextMetrics;
      });
    };

    updateMetrics();

    viewport.addEventListener("scroll", updateMetrics, { passive: true });
    window.addEventListener("resize", updateMetrics);

    if (typeof ResizeObserver === "undefined") {
      return () => {
        viewport.removeEventListener("scroll", updateMetrics);
        window.removeEventListener("resize", updateMetrics);
      };
    }

    const resizeObserver = new ResizeObserver(updateMetrics);

    resizeObserver.observe(viewport);

    if (content) {
      resizeObserver.observe(content);
    }

    return () => {
      viewport.removeEventListener("scroll", updateMetrics);
      window.removeEventListener("resize", updateMetrics);
      resizeObserver.disconnect();
    };
  }, [isHorizontal]);

  const resolveBehavior = (override?: boolean): ScrollBehavior =>
    (override ?? smooth) ? "smooth" : "auto";

  const scrollToOffset = (offset: number, behaviorSmooth?: boolean) => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }

    viewport.scrollTo(
      isHorizontal
        ? { left: offset, behavior: resolveBehavior(behaviorSmooth) }
        : { top: offset, behavior: resolveBehavior(behaviorSmooth) },
    );
  };

  const scrollToEdge = (edge: "start" | "end", behaviorSmooth?: boolean) => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }

    if (edge === "start") {
      scrollToOffset(0, behaviorSmooth);
      return;
    }

    const scrollSize = isHorizontal
      ? viewport.scrollWidth
      : viewport.scrollHeight;
    const clientSize = isHorizontal
      ? viewport.clientWidth
      : viewport.clientHeight;
    scrollToOffset(Math.max(scrollSize - clientSize, 0), behaviorSmooth);
  };

  const scrollByStep = (delta: number) => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }

    const fallbackStep = isHorizontal
      ? viewport.clientWidth * 0.72
      : viewport.clientHeight * 0.72;
    const nextStep =
      typeof scrollStep === "number" && scrollStep > 0
        ? scrollStep
        : fallbackStep;

    viewport.scrollBy(
      isHorizontal
        ? {
            left: delta * nextStep,
            behavior: resolveBehavior(),
          }
        : {
            top: delta * nextStep,
            behavior: resolveBehavior(),
          },
    );
  };

  return {
    contentRef,
    isHorizontal,
    metrics,
    scrollByStep,
    scrollToEdge,
    scrollToOffset,
    viewportRef,
  };
};
