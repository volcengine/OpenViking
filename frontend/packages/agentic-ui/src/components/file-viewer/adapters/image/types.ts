/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { SelectionToolOptions, ImageRegion } from "../../core/types";

/** 图片选区工具配置；默认不显示工具。 */
import type { AdapterFileSizeOptions } from "../../core/gate";
import type { IMAGE_EXTENSIONS } from "./index";

export interface ImageAdapterOptions {
  /** 推荐大小可按当前支持的图片格式分别覆盖。 */
  fileSize?: AdapterFileSizeOptions<(typeof IMAGE_EXTENSIONS)[number]>;
  /** 是否启用区域选区工具。 */
  selectionTool?: boolean | SelectionToolOptions;
}

/** 图片区域选区回调的稳定 payload。 */
export interface ImageSelectionPayload {
  /** payload 判别字段。 */
  type: "image-regions";
  /** 当前图片天然高度。 */
  naturalHeight: number;
  /** 当前图片天然宽度。 */
  naturalWidth: number;
  /** 用户框选的归一化矩形区域；允许重叠并按创建顺序保留。 */
  regions: readonly Extract<ImageRegion, { kind: "rect" }>[];
}
