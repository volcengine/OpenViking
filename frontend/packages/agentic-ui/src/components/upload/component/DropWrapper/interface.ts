/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { HTMLAttributes, ReactNode } from "react";

/** DropOverlay 浮层 UI 的可定制项 */
export interface DropOverlayProps {
  /** 是否可见 */
  visible: boolean;
  /** 浮层主文案，默认取 i18n `upload.dropHint` */
  text?: ReactNode;
  /** 自定义图标，默认文件+加号图标 */
  icon?: ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export interface DropWrapperProps {
  /** 拖入文件落下后的回调 */
  onDropFiles: (files: File[]) => void;
  /** 落区内容 */
  children: ReactNode;
  /** 禁用拖拽（不点亮浮层、不触发回调） */
  disabled?: boolean;
  /** 浮层文案，默认取 i18n `upload.dropHint` */
  overlayText?: ReactNode;
  /**
   * 完全自定义浮层 UI；返回的节点会替代预制的 DropOverlay。
   * 传入时 overlayText / overlayProps 不再生效。
   */
  renderOverlay?: (isDragging: boolean) => ReactNode;
  /** 透传给预制 DropOverlay 的其余定制项（icon / className / style） */
  overlayProps?: Omit<DropOverlayProps, "visible" | "text">;
  /** 落区容器 className */
  className?: string;
  style?: React.CSSProperties;
  /** 落区容器上其余的原生属性 */
  wrapperProps?: Omit<HTMLAttributes<HTMLDivElement>, "className" | "style">;
}
