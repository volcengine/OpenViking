/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import type { MDRendererMermaidProps } from "../../types";

export const LightMermaid = ({ code, className }: MDRendererMermaidProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  return (
    <pre
      className={clsx(`${prefixCls}__mermaid-fallback`, className)}
      data-copy-text={code}
    >
      <code className={"language-mermaid"}>{code}</code>
    </pre>
  );
};

export default LightMermaid;
