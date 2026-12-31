/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import classNames from "clsx";
import DropOverlay from "./DropOverlay";
import { useFileDrop } from "./useFileDrop";
import type { DropWrapperProps } from "./interface";

/**
 * 通用文件拖拽落区容器：把任意 children 包成一个可拖入文件的区域，
 * 拖入时展示浮层，落下时通过 onDropFiles 交出 File[]。
 *
 * 三层职责：
 * - useFileDrop：拖拽状态机（纯逻辑）
 * - DropOverlay / renderOverlay：浮层 UI（纯展示，可定制）
 * - DropWrapper：容器 + 组装（对外唯一入口）
 */
const DropWrapper = ({
  onDropFiles,
  children,
  disabled,
  overlayText,
  renderOverlay,
  overlayProps,
  className,
  style,
  wrapperProps,
}: DropWrapperProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("upload");

  const { isDragging, dragProps } = useFileDrop(onDropFiles, disabled);

  return (
    <div
      className={classNames(`${prefixCls}-drop-wrapper--wrapper`, className)}
      style={style}
      {...dragProps}
      {...wrapperProps}
    >
      {children}
      {renderOverlay ? (
        renderOverlay(isDragging)
      ) : (
        <DropOverlay
          visible={isDragging}
          text={overlayText}
          {...overlayProps}
        />
      )}
    </div>
  );
};

export default DropWrapper;

export { DropOverlay, useFileDrop };
export type { DropWrapperProps, DropOverlayProps } from "./interface";
export type { UseFileDropReturn } from "./useFileDrop";
