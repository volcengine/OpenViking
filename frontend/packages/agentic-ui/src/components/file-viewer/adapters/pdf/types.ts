/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { PDFRect } from "../../core/types";

/** PDF 单页中的文本选区；页码一基，glyph 偏移为左闭右开。 */
export interface PdfTextSelectionRange {
  /** 选区结束 glyph 偏移，不包含该位置。 */
  end: number;
  /** 一基页码。 */
  page: number;
  /** PDF 页面坐标系中的选区矩形。 */
  rects: readonly PDFRect[];
  /** 该页选中的文本；无复制权限时为空字符串。 */
  text: string;
  /** 选区起始 glyph 偏移。 */
  start: number;
}

/** PDF Adapter 上报的结构化文本选区。 */
export interface PdfTextSelectionPayload {
  /** 跨页文本，各页之间使用换行连接；无复制权限时为空字符串。 */
  text: string;
  /** 按页码升序排列的选区。 */
  ranges: readonly PdfTextSelectionRange[];
  /** payload 判别字段。 */
  type: "pdf-text";
}
