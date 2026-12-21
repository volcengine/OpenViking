/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import React, { useMemo } from "react";
import { ReactComponent as VideoColorIcon } from "../../../../assets/richText/video-color.svg";
import { ReactComponent as ImageColorIcon } from "../../../../assets/richText/image-color.svg";

import { ReactComponent as VoiceIcon } from "../../../../assets/richText/soundwave.svg";
import { ReactComponent as PdfIcon } from "../../../../assets/richText/rich-text-pdf.svg";
import { ReactComponent as FileIcon } from "../../../../assets/richText/file.svg";

import {
  inferMimeFromUrl,
  isPreviewableUrl,
  PreviewVideoBlackList,
} from "../../../../utils/upload";

import ImageViewer from "../../../preview/component/ImageViewer";
import { Spin } from "@arco-design/web-react";
import cn from "clsx";

export type MediaIconProps = {
  type: "image" | "video" | "audio" | "pdf" | "file";
  src?: string;
  style?: React.CSSProperties;
  videoCoverSrc?: string;
  className?: string;
  fileType?: string;
};

const MediaIcon = (props: MediaIconProps) => {
  const agenticConfig = useConfig();

  const {
    type,
    src: rawSrc,
    style,
    videoCoverSrc,
    className,
    fileType,
  } = props;
  const src = isPreviewableUrl(rawSrc) ? rawSrc : undefined;

  const mimeFileType = useMemo(
    () => fileType ?? inferMimeFromUrl(src || ""),
    [src, fileType],
  );
  const renderVideoIcon = (src?: string) => {
    const ua = navigator.userAgent;
    const isIOS = /iP(hone|od|ad)/.test(ua);
    const isSafari = /Safari/.test(ua) && !/CriOS|Chrome|FxiOS/.test(ua);

    const defaultVideoIcon = (
      <div>
        <VideoColorIcon />
      </div>
    );

    if (
      (mimeFileType?.includes("video") &&
        PreviewVideoBlackList.includes(mimeFileType)) ||
      !src
    ) {
      return defaultVideoIcon;
    }

    return videoCoverSrc ? (
      <img src={videoCoverSrc} alt="image" loading="lazy" />
    ) : // 暂时先换过成icon，后面再调
    isIOS || isSafari ? (
      defaultVideoIcon
    ) : (
      <video src={src} muted playsInline preload="metadata" />
    );
  };

  function getMediaElement() {
    switch (type) {
      case "image":
        return src ? (
          <ImageViewer
            src={src}
            loadingNode={
              <div
                className={agenticConfig.getPrefixCls(
                  "rich-text-block-component-media-icon-index-1",
                )}
              >
                <Spin />
              </div>
            }
          />
        ) : (
          <div>
            <ImageColorIcon />
          </div>
        );
      case "video":
        return renderVideoIcon(src);
      case "audio":
        return (
          <span>
            <VoiceIcon />
          </span>
        );
      case "pdf":
        return (
          <span>
            <PdfIcon />
          </span>
        );
      case "file":
        return (
          <span>
            <FileIcon />
          </span>
        );
      default:
        return null;
    }
  }

  const mediaElement = getMediaElement();

  if (!mediaElement) {
    return null;
  }

  return React.cloneElement(mediaElement, {
    style,
    className: cn(agenticConfig.getPrefixCls("mediaTagIcon"), className),
  });
};

export default MediaIcon;
