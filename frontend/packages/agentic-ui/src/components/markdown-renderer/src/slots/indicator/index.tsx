/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import type { MDRendererIndicatorProps } from "../../types";

export const Indicator = ({ className }: MDRendererIndicatorProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  return (
    <span
      className={clsx(`${prefixCls}__indicator-shell`, className)}
      aria-hidden="true"
    >
      <span className={`${prefixCls}__indicator`} />
    </span>
  );
};

export default Indicator;
