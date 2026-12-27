/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/**
 * PowerPoint 结构级选区 payload。
 *
 * 设计原则：发给 Agent 的信息必须是语义化的原始文件坐标，而非渲染库私有的 DOM 锚点。
 * `source` 中的 `shapeId`/`shapeName` 直接来源于 PPTX 原始 XML 的 `<p:cNvPr @id/@name>`，
 * `part` 指向原始 slide 分片，`bounds` 是幻灯片内在坐标（与前端缩放无关）。
 */
export interface PowerPointTextSelectionPayload {
  /** payload 判别字段。 */
  type: "text";
  /** 选中的原文文本（核心信息）。 */
  text: string;
  /** 一基幻灯片页码，稳定对应原始文件。 */
  slideNumber: number;
  /** 命中的形状或表格单元格信息；跨形状选区时缺省。 */
  shape?: {
    /** 该形状/单元格的完整文本。 */
    text: string;
    /** 文本来自普通形状还是表格单元格。 */
    kind: "shape" | "table-cell";
  };
  /**
   * 结构级反定位信息，best-effort，能唯一定位到单一形状/单元格时给出。
   * 全部来自原始 PPTX 文件，可用于回写或让 Agent 精确引用。
   */
  source?: {
    /** 原始 slide 分片路径，形如 `ppt/slides/slide3.xml`。 */
    part: string;
    /** 形状稳定 ID，等于原始 XML 的 `cNvPr@id`。 */
    shapeId: string;
    /** 形状名称，等于原始 XML 的 `cNvPr@name`；解析不到时缺省。 */
    shapeName?: string;
    /** 表格单元格所在行（零基），仅 `table-cell` 时出现。 */
    row?: number;
    /** 表格单元格所在列（零基），仅 `table-cell` 时出现。 */
    col?: number;
  };
  /**
   * 命中对象在幻灯片坐标系中的边界（与缩放无关）。
   * 注意：对 `table-cell` 而言这是整张表格的边界，单元格精确位置以 `row/col` 为准。
   */
  bounds?: {
    x: number;
    y: number;
    w: number;
    h: number;
  };
}
