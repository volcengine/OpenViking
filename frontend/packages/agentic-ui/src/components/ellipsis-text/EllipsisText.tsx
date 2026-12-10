/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import ResizeObserver from "rc-resize-observer";
import clsx from "clsx";
import { useRef } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "../tooltip";
import { type EllipsisTextProps } from "./types";
import { useEllipsis } from "./useEllipsis";

export const EllipsisText = ({
  className,
  text = "",
  showTooltip = true,
  linkHref,
  linkTarget = "_blank",
  onLinkClick,
  onEllipsisChange,
  tooltipContentClassName,
}: EllipsisTextProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("ellipsis-text");

  const isLink = linkHref || onLinkClick;
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const spanRef = useRef<HTMLSpanElement>(null);
  const { isEllipsis, measure } = useEllipsis({
    wrapperRef: isLink ? anchorRef : spanRef,
    ...(onEllipsisChange ? { onEllipsisChange } : {}),
  });

  return (
    <Tooltip>
      <ResizeObserver onResize={() => measure()}>
        <TooltipTrigger asChild>
          {isLink ? (
            <a
              ref={anchorRef}
              className={clsx(`${prefixCls}-ellipsis-text-1`, className)}
              href={linkHref}
              target={linkTarget}
              onClick={onLinkClick}
            >
              {text}
            </a>
          ) : (
            <span
              ref={spanRef}
              className={clsx(`${prefixCls}-ellipsis-text-2`, className)}
            >
              {text}
            </span>
          )}
        </TooltipTrigger>
      </ResizeObserver>
      {showTooltip && isEllipsis && (
        <TooltipContent className={tooltipContentClassName}>
          {text}
        </TooltipContent>
      )}
    </Tooltip>
  );
};
