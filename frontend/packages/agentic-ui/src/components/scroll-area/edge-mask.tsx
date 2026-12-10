/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../config-provider";
import clsx from "clsx";
import { CSSProperties } from "react";

import { ScrollDirection, ScrollEdge } from "./interface";

type EdgeMaskProps = {
  className?: string;
  direction: ScrollDirection;
  edge: ScrollEdge;
  size?: number;
};

const MASK_GRADIENT = {
  horizontal: {
    start:
      "linear-gradient(90deg, var(--color-bg-1) 0%, color-mix(in srgb, var(--color-bg-1) 95%, transparent) 20%, transparent 100%)",
    end: "linear-gradient(270deg, var(--color-bg-1) 0%, color-mix(in srgb, var(--color-bg-1) 95%, transparent) 20%, transparent 100%)",
  },
  vertical: {
    start:
      "linear-gradient(180deg, var(--color-bg-1) 0%, color-mix(in srgb, var(--color-bg-1) 95%, transparent) 20%, transparent 100%)",
    end: "linear-gradient(0deg, var(--color-bg-1) 0%, color-mix(in srgb, var(--color-bg-1) 95%, transparent) 20%, transparent 100%)",
  },
};

const getMaskStyle = (
  direction: ScrollDirection,
  edge: ScrollEdge,
): CSSProperties => ({
  backgroundImage: MASK_GRADIENT[direction][edge],
});

const getMaskPositionClassName = (
  prefixCls: string,
  direction: ScrollDirection,
  edge: ScrollEdge,
) => {
  if (direction === "horizontal") {
    return edge === "start"
      ? `${prefixCls}-edge-mask-1`
      : `${prefixCls}-edge-mask-2`;
  }

  return edge === "start"
    ? `${prefixCls}-edge-mask-3`
    : `${prefixCls}-edge-mask-4`;
};

const EdgeMask = ({ className, direction, edge, size = 56 }: EdgeMaskProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("scroll-area");

  return (
    <div
      className={clsx(
        `${prefixCls}-edge-mask-5`,
        getMaskPositionClassName(prefixCls, direction, edge),
        className,
      )}
      style={{
        ...(direction === "horizontal" ? { width: size } : { height: size }),
        ...getMaskStyle(direction, edge),
      }}
      aria-hidden="true"
    />
  );
};

export default EdgeMask;
