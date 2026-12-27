/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { CSSProperties, MouseEvent } from "react";
import { UploadItem } from "../../../interface";

export enum EFileItemType {
  Media = "media",
  File = "file",
}

export type FileItemContentProps = {
  className?: string | string[];
  style?: CSSProperties;
  itemSize?: number;
  file: UploadItem;
  label?: string;
  onRemove?: () => void;
  disableRemove?: boolean;
};

export type FileItemProps = FileItemContentProps & {
  previewDisabled?: boolean;
  mode?: EFileItemType;
  onPreview?: (file: UploadItem, event: MouseEvent<HTMLElement>) => void;
  onPreviewVisibleChange?: (file: UploadItem, visible: boolean) => void;
};
