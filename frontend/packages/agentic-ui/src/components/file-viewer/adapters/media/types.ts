/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { SelectionToolOptions } from "../../core/types";

/** 音视频选区工具配置；默认不显示工具。 */
export interface MediaAdapterOptions {
  /** 是否启用时间片段选区工具。 */
  selectionTool?: boolean | SelectionToolOptions;
}

/** 音视频时间选区。 */
export interface MediaTimeRange {
  /** 选区结束时间，单位秒。 */
  end: number;
  /** 选区开始时间，单位秒。 */
  start: number;
}

/** 音视频选区回调的稳定 payload。 */
export interface MediaSelectionPayload {
  /** 当前媒体总时长，单位秒。 */
  duration: number;
  /** 当前媒体类别。 */
  mediaType: "audio" | "video";
  /** 用户选中的时间片段；重叠或相邻片段会按时间并集归并。 */
  ranges: readonly MediaTimeRange[];
  /** payload 判别字段。 */
  type: "media-ranges";
}
