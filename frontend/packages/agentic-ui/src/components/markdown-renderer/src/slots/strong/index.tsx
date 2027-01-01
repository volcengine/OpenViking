/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import type { MDRendererStrongProps } from "../../types";

export const Strong = ({ className, children }: MDRendererStrongProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  return (
    <strong className={clsx(`${prefixCls}__strong`, className)}>
      {children}
    </strong>
  );
};

export default Strong;
