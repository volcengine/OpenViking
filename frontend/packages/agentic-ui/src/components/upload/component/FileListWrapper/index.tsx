/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import { FileListWrapperProps } from "./interface";

import classNames from "clsx";
import ScrollArea from "../../../scroll-area";

const FileListWrapper = (props: FileListWrapperProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("upload");

  const { children, style, className, isDraggingForBg, wrapperProps } = props;
  return (
    <ScrollArea
      className={
        classNames(
          `${prefixCls}-file-list-wrapper--root`,
          isDraggingForBg && `${prefixCls}-file-list-wrapper--dragging`,
        ) +
        " " +
        agenticConfig.getPrefixCls(
          "upload-component-file-list-wrapper-index-appearance-1",
        )
      }
      viewportClassName={classNames(
        `${prefixCls}-file-list-wrapper--wrapper`,
        className,
      )}
      contentClassName={`${prefixCls}-component-file-list-wrapper-index-1`}
      style={style}
      {...wrapperProps}
    >
      {children}
    </ScrollArea>
  );
};

export default FileListWrapper;
