/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** DOCX 解包、内容规模和渲染时限。 */
export interface DocxRuntimeLimits {
  /** ZIP 中允许的最大条目数。 */
  zipMaxEntries: number;
  /** 单个 ZIP 条目允许的最大解压字节数。 */
  zipMaxEntryBytes: number;
  /** 全部 ZIP 条目允许的最大解压字节数。 */
  zipMaxTotalBytes: number;
  /** 压缩包允许的最大解压缩比例。 */
  zipMaxCompressionRatio: number;
  /** 文档允许包含的最大图片数。 */
  maxImages: number;
  /** 单张图片允许的最大像素数。 */
  maxImagePixels: number;
  /** 阅读模式允许生成的最大 DOM 节点数。 */
  maxDomNodes: number;
  /** 单次文档渲染允许的最长毫秒数。 */
  renderTimeoutMs: number;
}

export const DOCX_RUNTIME_LIMITS = {
  zipMaxEntries: 2048,
  zipMaxEntryBytes: 50 * 1024 * 1024,
  zipMaxTotalBytes: 300 * 1024 * 1024,
  zipMaxCompressionRatio: 200,
  maxImages: 2000,
  maxImagePixels: 40_000_000,
  maxDomNodes: 250_000,
  renderTimeoutMs: 30_000,
} satisfies DocxRuntimeLimits;
