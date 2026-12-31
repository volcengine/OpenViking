/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import { useEffect, useState } from "react";

import type { MDRendererCodeBarProps } from "../../types";
import { useRuntimeContext } from "../../ui/runtime-context";

export const CodeBar = ({
  loading,
  showBar = true,
  defaultExpand = false,
  expandedFinishedText,
  unExpandFinishedText,
  codeBarLoadingText,
  onCodeBarExpandChange,
  onCodeBarMounted,
  children,
}: MDRendererCodeBarProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  const { translate } = useRuntimeContext();
  const [expanded, setExpanded] = useState(defaultExpand);

  useEffect(() => {
    onCodeBarMounted?.();
  }, [onCodeBarMounted]);

  const label = loading
    ? (codeBarLoadingText ?? translate.codeBarLoadingText)
    : expanded
      ? (expandedFinishedText ?? translate.codeBarExpandedFinishedText)
      : (unExpandFinishedText ?? translate.codeBarUnExpandFinishedText);

  if (!showBar) {
    return <>{children?.(true)}</>;
  }

  return (
    <div className={`${prefixCls}__code-bar`}>
      <button
        type="button"
        className={`${prefixCls}__code-bar-button`}
        onClick={() => {
          const next = !expanded;
          setExpanded(next);
          onCodeBarExpandChange?.(next);
        }}
      >
        {label}
      </button>
      {expanded && (
        <div className={`${prefixCls}__code-bar-body`}>
          {children?.(expanded)}
        </div>
      )}
    </div>
  );
};

export default CodeBar;
