/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import type { MDRendererBlockquoteProps } from "../../types";

export const Blockquote = ({
  className,
  children,
}: MDRendererBlockquoteProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  return (
    <blockquote className={clsx(`${prefixCls}__blockquote`, className)}>
      {children}
    </blockquote>
  );
};

export default Blockquote;
