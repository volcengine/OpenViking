/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/**
 * Word 内容级选区 payload。
 *
 * ⚠️ 重要限制：DOCX 经 docx-preview / mammoth 渲染后只剩 HTML，原始 OOXML 结构
 * （`w:p`、`w:pStyle` 等）已不可得。因此本 payload 中除 `text` 外的所有上下文
 * 字段都是从渲染 DOM **启发式推断**出来的，并非原始文件结构：
 * - `context.heading` 是往上查到的最近标题「文字」，不是 `w:pStyle` 标签；
 * - 不提供页码（Layout 分页不可靠，Reading 无分页概念）；
 * - `contains` 用于补齐纯文本会丢失的非文本对象信息。
 *
 * 推断性通过运行时 `console.warn` 与本 JSDoc 声明，不逐字段挂 `inferred` 标记。
 */
export interface WordTextSelectionPayload {
  /** payload 判别字段。 */
  type: "text";
  /** 选中的原文文本（核心信息）。 */
  text: string;
  /** 选区所属视图模式，用于说明锚点归属，而非原始文件结构。 */
  viewMode: "layout" | "reading";
  /** 启发式推断的上下文文字；均来源于渲染 DOM，非原始 XML 标签。 */
  context?: {
    /** 选区所在处向上最近的标题文字。 */
    heading?: string;
    /** 选区所在块级元素的完整文字。 */
    paragraph: string;
  };
  /**
   * 选区范围内的非文本对象计数/清单；仅当确实包含时出现。
   * 补齐「这段里其实有图/表/链接」这类纯文本无法表达的信息。
   */
  contains?: {
    images?: number;
    tables?: number;
    links?: readonly string[];
  };
}
