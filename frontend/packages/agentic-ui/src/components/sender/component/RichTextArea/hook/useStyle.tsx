/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CSSProperties } from "react";
import type { RichTextAreaProps } from "../interface";

const paddingTop = 6; // 跟 py-[6px] 和 -my-[6px] 有关

type useStyleProps = {
  lineHeight?: RichTextAreaProps["lineHeight"];
  minRows?: RichTextAreaProps["minRows"];
  maxRows?: RichTextAreaProps["maxRows"];
  style?: RichTextAreaProps["style"];
};

const useStyle = function (props: useStyleProps) {
  const { lineHeight, minRows, maxRows, style } = props;

  const resolvedLineHeight =
    typeof lineHeight === "number" && lineHeight > 0 ? lineHeight : 26;
  const resolvedMinRows =
    typeof minRows === "number" && minRows > 0 ? minRows : undefined;
  const resolvedMaxRows =
    typeof maxRows === "number" && maxRows > 0 ? maxRows : undefined;
  const normalizedMinRows =
    typeof resolvedMinRows === "number" && typeof resolvedMaxRows === "number"
      ? Math.min(resolvedMinRows, resolvedMaxRows)
      : resolvedMinRows;

  const normalizedMaxRows =
    typeof resolvedMinRows === "number" && typeof resolvedMaxRows === "number"
      ? Math.max(resolvedMinRows, resolvedMaxRows)
      : resolvedMaxRows;

  const maxHeight =
    typeof normalizedMaxRows === "number"
      ? normalizedMaxRows * resolvedLineHeight + paddingTop
      : undefined;

  const minHeight =
    typeof normalizedMinRows === "number"
      ? normalizedMinRows * resolvedLineHeight + paddingTop
      : undefined;

  const mergedStyle = {
    ...(typeof maxHeight === "number" ? { maxHeight } : {}),
    ...(typeof minHeight === "number" ? { minHeight } : {}),
    ["--agentic-sender-rich-textarea-line-height" as any]: `${resolvedLineHeight}px`,
    ...(style ?? {}),
  } as CSSProperties;

  return { mergedStyle };
};

export default useStyle;
