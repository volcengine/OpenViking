/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import type { MDRendererEmphasisProps } from "../../types";

export const Emphasis = ({ className, children }: MDRendererEmphasisProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  return (
    <em className={clsx(`${prefixCls}__emphasis`, className)}>{children}</em>
  );
};

export default Emphasis;
