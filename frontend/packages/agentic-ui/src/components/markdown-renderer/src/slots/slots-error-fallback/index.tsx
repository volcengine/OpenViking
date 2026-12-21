/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import type { MDRendererSlotsErrorFallbackProps } from "../../types";

export const SlotsErrorFallback = ({
  type,
}: MDRendererSlotsErrorFallbackProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  return (
    <div className={`${prefixCls}__slot-error`}>Failed to render {type}</div>
  );
};

export default SlotsErrorFallback;
