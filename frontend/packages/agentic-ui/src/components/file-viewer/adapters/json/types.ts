/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** JSON Preview 路径中的对象 key 或数组索引。 */
export type JsonSelectionPathSegment = string | number;

/** JSON Preview 可选中的值类型。 */
export type JsonSelectionValueType =
  | "object"
  | "array"
  | "string"
  | "number"
  | "boolean"
  | "null";

/** 点击 JSON key 或 value 时上报的完整内容。 */
export interface JsonEntrySelectionPayload {
  /** 当前路径最后一段的对象 key 或数组索引。 */
  key: JsonSelectionPathSegment;
  /** lodash 可直接消费的完整路径。 */
  path: string;
  /** 无转义歧义的完整路径分段。 */
  pathSegments: readonly JsonSelectionPathSegment[];
  /** 本次点击的是 key 还是 value。 */
  target: "key" | "value";
  /** payload 判别字段。 */
  type: "json-entry";
  /** 当前路径对应的完整 JSON 值。 */
  value: unknown;
  /** 当前路径对应的 JSON 值类型。 */
  valueType: JsonSelectionValueType;
}

/** 在单个字符串 value 内拖选部分内容时上报的节选。 */
export interface JsonStringFragmentSelectionPayload {
  /** 基于未转义完整字符串的节选内容。 */
  fragment: string;
  /** 当前路径最后一段的对象 key 或数组索引。 */
  key: JsonSelectionPathSegment;
  /** lodash 可直接消费的完整路径。 */
  path: string;
  /** 无转义歧义的完整路径分段。 */
  pathSegments: readonly JsonSelectionPathSegment[];
  /** 基于未转义完整字符串、结束位置不包含在内的 UTF-16 范围。 */
  range: { end: number; start: number };
  /** 字符串节选的稳定目标类型。 */
  target: "value-fragment";
  /** payload 判别字段。 */
  type: "json-string-fragment";
  /** 当前路径对应的完整、未转义字符串。 */
  value: string;
  /** 字符串节选固定为 string。 */
  valueType: "string";
}

/** JSON Preview 上报的单项语义选区。 */
export type JsonPreviewSelectionPayload =
  | JsonEntrySelectionPayload
  | JsonStringFragmentSelectionPayload;
