/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ComponentProps } from "react";
import type { RichTextValue } from "./rich-text";
import type MediaTag from "./component/MediaTag";
import type { PreviewProps } from "../preview";

export interface MediaTagRichTextProps {
  className?: string;
  style?: React.CSSProperties;
  value: RichTextValue[];
  mediaTagProps?: (
    item: RichTextValue,
    index: number,
  ) => Partial<ComponentProps<typeof MediaTag>>;
  /** Render functions keyed by node type; each receives the item and its index. */
  components?: Record<
    string,
    (item: RichTextValue, index: number) => React.ReactNode
  >;
  getPreviewProps?: (item: RichTextValue, index: number) => PreviewProps;
}
