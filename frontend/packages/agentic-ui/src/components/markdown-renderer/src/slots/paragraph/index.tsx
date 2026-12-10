/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import type { MDRendererParagraphProps } from "../../types";

export const Paragraph = ({
  className,
  children,
  forceBrInterSpacing,
  ...props
}: MDRendererParagraphProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  return (
    <div
      className={clsx(
        `${prefixCls}__paragraph`,
        forceBrInterSpacing && `${prefixCls}__paragraph--loose`,
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
};

export default Paragraph;
