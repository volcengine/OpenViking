/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../config-provider";
import { FC, ReactNode, useEffect, useRef } from "react";

import { Popover, Spin, type PopoverProps } from "@arco-design/web-react";
import classNames from "clsx";

import Audio from "./component/Audio";
import Video from "./component/Video";

import { attachDragPreview, clearExternalDragCursor } from "../../utils/drag";
import ImageViewer from "./component/ImageViewer";

export interface PreviewProps {
  enableDrag?: boolean;
  disabled?: boolean;
  type: string;
  src?: string;
  label?: string;
  children?: ReactNode;
  trigger?: PopoverProps["trigger"];
  slots?: {
    content?: () => React.ReactNode;
  };
  onVisibleChange?: PopoverProps["onVisibleChange"];
}

const Preview: FC<PreviewProps> = ({
  enableDrag,
  disabled,
  type,
  src,
  label,
  children,
  trigger = "click",
  slots,
  onVisibleChange,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("preview");
  const visibleRef = useRef(false);
  const onVisibleChangeRef = useRef(onVisibleChange);
  onVisibleChangeRef.current = onVisibleChange;

  useEffect(
    () => () => {
      if (visibleRef.current) {
        onVisibleChangeRef.current?.(false);
      }
    },
    [],
  );

  function handleVisibleChange(visible: boolean) {
    visibleRef.current = visible;
    onVisibleChange?.(visible);
  }

  const renderPopoverContent = () => {
    const customNode = slots?.content?.();

    if (customNode) {
      return customNode;
    }

    if (type.includes("image")) {
      return (
        <div className={`${prefixCls}-preview-1`} data-drag-ignore="true">
          <ImageViewer
            src={src || ""}
            loadingNode={
              <div className={`${prefixCls}-preview-2`}>
                <Spin />
              </div>
            }
            dragIgnore
            imgProps={{
              draggable: enableDrag,
              className: classNames(`${prefixCls}-preview-3`, {
                [`${prefixCls}-preview-4`]: src && enableDrag,
              }),
              onDragStart: (e) => {
                if (!src || !enableDrag) {
                  return;
                }
                e.dataTransfer.effectAllowed = "all";

                e.dataTransfer.setData(
                  "application/x-exp-center-uploader-drag",
                  "1",
                );

                attachDragPreview(e, { kind: "image", url: src });
              },
              onDragEnd: () => {
                if (!src || !enableDrag) {
                  return;
                }
                clearExternalDragCursor();
              },
            }}
          />
        </div>
      );
    }

    if (type.includes("video")) {
      return (
        <div
          className={classNames(`${prefixCls}-preview-5`, {
            [`${prefixCls}-preview-6`]: src && enableDrag,
          })}
          data-drag-ignore="true"
          draggable={enableDrag}
          onDragStart={(e) => {
            if (!src || !enableDrag) {
              return;
            }
            e.dataTransfer.effectAllowed = "all";
            e.dataTransfer.setData(
              "application/x-exp-center-uploader-drag",
              "1",
            );
            e.dataTransfer.setData("text/html", `<video src="${src}"></video>`);
            attachDragPreview(e, { kind: "video", url: src });
          }}
          onDragEnd={() => {
            if (!src || !enableDrag) {
              return;
            }
            clearExternalDragCursor();
          }}
        >
          <Video dragIgnore {...(src ? { src } : {})} />
        </div>
      );
    }

    if (type.includes("audio")) {
      return (
        <div className={`${prefixCls}-preview-7`} data-drag-ignore="true">
          <Audio
            mime={type}
            dragIgnore
            {...(src ? { src } : {})}
            {...(label ? { title: label } : {})}
          />
        </div>
      );
    }

    return null;
  };

  return (
    <Popover
      className={`${prefixCls}-preview`}
      disabled={disabled}
      content={renderPopoverContent()}
      trigger={trigger}
      position="top"
      onVisibleChange={handleVisibleChange}
    >
      {children}
    </Popover>
  );
};

export default Preview;
