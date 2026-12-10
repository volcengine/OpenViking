/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export type FileListWrapperProps = {
  children: React.ReactNode;
  isDraggingForBg?: boolean;
  dragAndDropEnabled?: boolean;
  dragInsertContainerProps?: React.HTMLAttributes<HTMLDivElement>;
  wrapperProps?: React.HTMLAttributes<HTMLDivElement>;
  className?: string;
  style?: React.CSSProperties;
};
