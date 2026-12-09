/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { RenderListOps, UploadItem } from "../../interface";
import type { MouseEvent } from "react";

export type FileListDisplayMode = "auto" | "media" | "file";

export type FileListProps = RenderListOps & {
  fileList: UploadItem[];
  itemSize?: number;
  showFileLabel?: boolean;
  /**
   * 文件项展示形态：
   * - auto: 保持原语义，全部是媒体时使用缩略图，否则使用文件详情卡；
   * - media: 强制使用紧凑缩略图，用于用户消息附件回显；
   * - file: 强制使用文件详情卡。
   */
  displayMode?: FileListDisplayMode;
  /** 只读展示模式：隐藏删除入口，并关闭拖拽排序等列表编辑能力。 */
  readonly?: boolean;
  onChange?: (fileList: UploadItem[]) => void;
  /** 文件卡片点击回调；业务可在回调内判断是否需要打开自定义预览。 */
  onPreview?: (file: UploadItem, event: MouseEvent<HTMLElement>) => void;
  /** 默认预览浮层显隐变化时触发。 */
  onPreviewVisibleChange?: (file: UploadItem, visible: boolean) => void;
  // 是否开启拖拽排序
  dragAndDropEnabled?: boolean;
  externalDragging?: boolean;
  externalOverUid?: string | null;
  externalInsertPosition?: "before" | "after" | "over" | null;
  onDragStateChange?: (dragging: boolean) => void | undefined;
  /**
   * 是否禁用默认的媒体预览功能
   */
  previewDisabled?: boolean;
};
