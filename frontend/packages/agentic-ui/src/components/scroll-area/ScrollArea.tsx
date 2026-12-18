/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import clsx from "clsx";
import { CSSProperties, forwardRef, useImperativeHandle, useMemo } from "react";
import ControlButton, { getControlPositionClassName } from "./control-button";
import EdgeMask from "./edge-mask";
import {
  ControlButtonProps,
  ScrollAreaHandle,
  ScrollAreaProps,
  ScrollEdge,
} from "./interface";
import { useScrollArea } from "./use-scroll-area";

const ScrollArea = forwardRef<ScrollAreaHandle, ScrollAreaProps>(
  (
    {
      children,
      direction = "horizontal",
      className,
      style,
      viewportClassName,
      viewportStyle,
      contentClassName,
      contentStyle,
      controlClassName,
      maskClassName,
      scrollStep,
      maskSize = 56,
      // 正向语义：是否展示原生滚动条，默认 false（即默认隐藏，与旧 hideScrollbar 默认行为一致）
      showScrollbar = false,
      smooth = true,
      showControls = "hover",
      renderControlButton,
      ...rest
    },
    ref,
  ) => {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("scroll-area");

    const {
      contentRef,
      isHorizontal,
      metrics,
      scrollByStep,
      scrollToEdge,
      scrollToOffset,
      viewportRef,
    } = useScrollArea({
      direction,
      scrollStep,
      smooth,
    });

    useImperativeHandle(
      ref,
      () => ({
        scrollTo: (offset, options) => scrollToOffset(offset, options?.smooth),
        scrollToStart: (options) => scrollToEdge("start", options?.smooth),
        scrollToEnd: (options) => scrollToEdge("end", options?.smooth),
        scrollBy: (delta) => scrollByStep(delta),
        getViewport: () => viewportRef.current,
      }),
      [scrollByStep, scrollToEdge, scrollToOffset, viewportRef],
    );

    const controlVisibilityClass =
      showControls === "always"
        ? `${prefixCls}-scroll-area-1`
        : `${prefixCls}-scroll-area-2`;

    const buttonBaseClass = clsx(
      `${prefixCls}-scroll-area-3`,
      controlVisibilityClass,
      controlClassName,
    );

    const viewportInlineStyle = useMemo<CSSProperties>(
      () => ({
        ...viewportStyle,
        // 不展示滚动条时隐藏原生滚动条样式
        ...(showScrollbar
          ? null
          : {
              msOverflowStyle: "none",
              scrollbarWidth: "none",
            }),
      }),
      [showScrollbar, viewportStyle],
    );

    const contentLayoutClass = isHorizontal
      ? `${prefixCls}-scroll-area-4`
      : `${prefixCls}-scroll-area-5`;

    function controlButton(edge: ScrollEdge) {
      const props: ControlButtonProps = {
        className: clsx(
          getControlPositionClassName(prefixCls, direction, edge),
          buttonBaseClass,
        ),
        direction,
        edge,
        onClick: () => scrollByStep(edge === "start" ? -1 : 1),
      };

      if (renderControlButton) {
        return renderControlButton(props);
      }
      return <ControlButton {...props} />;
    }

    function renderOverlay(edge: ScrollEdge) {
      return (
        <>
          <EdgeMask
            className={maskClassName}
            direction={direction}
            edge={edge}
            size={maskSize}
          />
          {controlButton(edge)}
        </>
      );
    }

    return (
      <div
        {...rest}
        className={clsx(
          `${prefixCls}-scroll-area-6 ${agenticConfig.getPrefixCls("group")}`,
          className,
        )}
        style={style}
      >
        <div
          ref={viewportRef}
          data-scroll-area-viewport
          className={clsx(
            `${prefixCls}-scroll-area-7`,
            !showScrollbar && `${prefixCls}-scroll-area-8`,
            viewportClassName,
          )}
          style={viewportInlineStyle}
        >
          <div
            ref={contentRef}
            className={clsx(contentLayoutClass, contentClassName)}
            style={contentStyle}
          >
            {children}
          </div>
        </div>

        {metrics.hasOverflow &&
          metrics.canScrollBackward &&
          renderOverlay("start")}

        {metrics.hasOverflow &&
          metrics.canScrollForward &&
          renderOverlay("end")}
      </div>
    );
  },
);

ScrollArea.displayName = "ScrollArea";

export default ScrollArea;

export { ScrollArea };
export type { ScrollAreaHandle, ScrollAreaProps } from "./interface";
