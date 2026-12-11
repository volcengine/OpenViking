/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import clsx from "clsx";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import type { BubbleListProps } from "./types";

const SCROLL_BOTTOM_THRESHOLD = 50;

const isScrollable = (el: HTMLElement) => {
  const overflowY = getComputedStyle(el).overflowY;
  return overflowY === "auto" || overflowY === "scroll";
};

/**
 * BubbleList 气泡列表容器
 *
 * 迁移自 @ve-design/react 的 ve-bubble-list Web Component：
 * 自动向上查找最近的可滚动祖先，滚动距底部超过阈值时展示悬浮「滚动到底部」胶囊，
 * 点击触发 onScrollToBottom 并平滑滚动到底。loading 时展示底部三点加载指示器。
 */
export const BubbleList = forwardRef<HTMLDivElement, BubbleListProps>(
  (
    {
      gap,
      loading = false,
      scrollIndicator = false,
      onScrollToBottom,
      children,
      className,
      style,
      ...rest
    },
    ref,
  ) => {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("bubble");

    const rootRef = useRef<HTMLDivElement>(null);
    useImperativeHandle(ref, () => rootRef.current as HTMLDivElement);

    const scrollContainerRef = useRef<HTMLElement | null>(null);
    const [showScrollBottom, setShowScrollBottom] = useState(false);

    const checkScrollPosition = useCallback(() => {
      const container = scrollContainerRef.current;
      if (!container) {
        return;
      }
      const { scrollHeight, scrollTop, clientHeight } = container;
      const atBottom =
        scrollHeight - scrollTop - clientHeight < SCROLL_BOTTOM_THRESHOLD;
      setShowScrollBottom(!atBottom);
    }, []);

    // ── 查找最近的可滚动祖先并挂载监听 ──
    useEffect(() => {
      if (!scrollIndicator) {
        scrollContainerRef.current = null;
        setShowScrollBottom(false);
        return;
      }

      let container: HTMLElement | null = null;
      let node = rootRef.current?.parentElement ?? null;
      while (node) {
        if (isScrollable(node)) {
          container = node;
          break;
        }
        node = node.parentElement;
      }
      scrollContainerRef.current = container;
      if (!container) {
        return;
      }

      container.addEventListener("scroll", checkScrollPosition, {
        passive: true,
      });
      const resizeObserver =
        typeof ResizeObserver !== "undefined"
          ? new ResizeObserver(() => checkScrollPosition())
          : null;
      resizeObserver?.observe(container);
      checkScrollPosition();

      return () => {
        container.removeEventListener("scroll", checkScrollPosition);
        resizeObserver?.disconnect();
      };
    }, [scrollIndicator, checkScrollPosition]);

    const handleScrollBottomClick = () => {
      const container = scrollContainerRef.current;
      container?.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
      onScrollToBottom?.();
    };

    const handleScrollBottomKeyDown = (
      e: React.KeyboardEvent<HTMLDivElement>,
    ) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleScrollBottomClick();
      }
    };

    const mergedStyle = gap
      ? ({ ...style, "--agentic-bubble-list-gap": gap } as React.CSSProperties)
      : style;

    return (
      <div
        ref={rootRef}
        className={clsx(`${prefixCls}-list`, className)}
        style={mergedStyle}
        {...rest}
      >
        {children}

        {loading ? (
          <div
            className={`${prefixCls}-list__indicator ${prefixCls}-list__indicator--loading`}
          >
            <svg
              className={`${prefixCls}-list__indicator-icon`}
              viewBox="0 0 16 16"
              aria-hidden="true"
              focusable="false"
            >
              <circle
                className={`${prefixCls}-list__loading-dot`}
                cx="3.5"
                cy="8"
                r="1"
              />
              <circle
                className={`${prefixCls}-list__loading-dot`}
                cx="8"
                cy="8"
                r="1"
              />
              <circle
                className={`${prefixCls}-list__loading-dot`}
                cx="12.5"
                cy="8"
                r="1"
              />
            </svg>
          </div>
        ) : null}

        {scrollIndicator && showScrollBottom ? (
          <div
            className={`${prefixCls}-list__indicator ${prefixCls}-list__indicator--scroll`}
            role="button"
            tabIndex={0}
            aria-label="滚动到底部"
            onClick={handleScrollBottomClick}
            onKeyDown={handleScrollBottomKeyDown}
          >
            <svg
              className={`${prefixCls}-list__indicator-icon`}
              viewBox="0 0 16 16"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M8 3.25v8.25" />
              <path d="M4.75 8.75 8 12 11.25 8.75" />
            </svg>
          </div>
        ) : null}
      </div>
    );
  },
);

BubbleList.displayName = "BubbleList";
