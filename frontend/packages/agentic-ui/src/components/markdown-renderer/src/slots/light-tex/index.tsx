/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import type { MDRendererTexProps } from "../../types";

export const LightTex = ({
  tex,
  mode = "inline",
  className,
}: MDRendererTexProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  return (
    <code
      className={clsx(
        mode === "display"
          ? `${prefixCls}__math-fallback ${prefixCls}__math-fallback--display`
          : `${prefixCls}__math-fallback`,
        className,
      )}
      data-copy-text={tex}
    >
      {tex}
    </code>
  );
};

export default LightTex;
