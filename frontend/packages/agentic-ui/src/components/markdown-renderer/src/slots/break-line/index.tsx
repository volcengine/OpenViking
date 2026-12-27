/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import type { MDRendererBreakLineProps } from "../../types";

export const BreakLine = ({ className, style }: MDRendererBreakLineProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  return (
    <br className={clsx(`${prefixCls}__break`, className)} style={style} />
  );
};

export default BreakLine;
