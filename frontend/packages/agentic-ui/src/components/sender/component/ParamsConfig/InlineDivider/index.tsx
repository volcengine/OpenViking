/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import type { CSSProperties, FC } from "react";

import classNames from "clsx";

export interface InlineDividerProps {
  className?: string;
  style?: CSSProperties;
  direction?: "vertical" | "horizontal";
  size?: number;
}

const InlineDivider: FC<InlineDividerProps> = ({
  className,
  style,
  direction = "vertical",
  size = 8,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const margin = direction === "vertical" ? `0 ${size}px` : `${size}px 0`;
  const baseClassName =
    direction === "vertical"
      ? `${prefixCls}-params-config-inline-divider--vertical`
      : `${prefixCls}-params-config-inline-divider--horizontal`;

  return (
    <div
      className={classNames(
        `${prefixCls}-params-config-inline-divider--divider`,
        baseClassName,
        className,
      )}
      style={{ margin, ...style }}
    />
  );
};

export default InlineDivider;
