/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import React, { useMemo } from "react";

import {
  SpecailImageSuffixes,
  useSpecialImageTranscode,
} from "./useSpecialImageTranscode";

export interface ImageViewerProps {
  /** 原始图片地址，支持单个或多个 */
  src: string | string[];
  /** 备用文案 */
  alt?: string;
  /** 容器类名（用于包裹多图的容器） */
  className?: string;
  /** 容器样式（用于包裹多图的容器） */
  style?: React.CSSProperties;
  /** 是否忽略拖拽事件 */
  dragIgnore?: boolean;
  /** 传递给 <img> 的属性（单图或多图时都会透传） */
  imgProps?: React.ImgHTMLAttributes<HTMLImageElement>;
  /** 转换失败时的占位图 */
  fallbackSrc?: string;
  /** 是否启用自动转换特殊图片格式，默认 true */
  autoConvert?: boolean;
  /** 图片加载中节点（单图或多图时都会透传） */
  loadingNode?: any;
  /** 图片加载完成回调（每张图都会回调一次） */
  onLoad?: (finalUrl: string, index?: number) => void;
  /** 图片加载失败回调（每张图都会回调一次） */
  onError?: (originalUrl: string, index?: number, error?: unknown) => void;
}

/**
 * 通用图片展示组件：自动识别并转换特殊格式（HEIC/HEIF/TIFF/EXIF）为 JPEG。
 * - props.src 支持字符串或字符串数组；
 * - 当命中特殊后缀时，会在前端进行转换并以 blob 对象 URL 展示；
 * - 支持透传 <img> 的属性，支持加载成功/失败回调；
 * - 转换失败时优先回退到 props.fallbackSrc，其次回退到原始 src。
 */
const ImageViewer: React.FC<ImageViewerProps> = ({
  src,
  alt,
  className,
  style,
  dragIgnore,
  imgProps,
  fallbackSrc,
  autoConvert = true,
  loadingNode = null,
  onLoad,
  onError,
}) => {
  const agenticConfig = useConfig();

  const srcList = useMemo(
    () => (Array.isArray(src) ? src : [src]).filter(Boolean),
    [src],
  );
  const { displayList } = useSpecialImageTranscode({ srcList, autoConvert });

  const emptyElement = <div className={className} style={style} />;

  if (!srcList.filter(Boolean).length) {
    return emptyElement;
  }

  // 渲染单图或多图，保持实现简单：多图时横向并排
  if (displayList.length <= 1) {
    const finalUrl = displayList[0] || fallbackSrc || "";
    try {
      const path = new URL(finalUrl).pathname;
      if (
        SpecailImageSuffixes.some((suffix) =>
          path.toLowerCase().endsWith(suffix),
        )
      ) {
        return loadingNode || <div className={className} style={style} />;
      }
      return (
        <img
          className={className}
          style={style}
          src={finalUrl}
          alt={alt}
          data-drag-ignore={dragIgnore ? "true" : undefined}
          {...imgProps}
          onLoad={() => onLoad?.(finalUrl)}
          onError={(e) => {
            onError?.(srcList[0] || "", undefined, e);
            if (fallbackSrc && finalUrl !== fallbackSrc) {
              (e.currentTarget as HTMLImageElement).src = fallbackSrc;
            }
          }}
        />
      );
    } catch {
      return emptyElement;
    }
  }

  return (
    <div className={className} style={style}>
      {displayList.map((u, idx) => {
        try {
          const path = new URL(u).pathname;
          if (SpecailImageSuffixes.some((suffix) => path.endsWith(suffix))) {
            return <div className={className} style={style} />;
          }
          return (
            <img
              key={`${u}_${idx}`}
              src={u || fallbackSrc}
              alt={alt}
              data-drag-ignore={dragIgnore ? "true" : undefined}
              {...imgProps}
              onLoad={() => onLoad?.(u, idx)}
              onError={(e) => {
                onError?.(srcList[idx] || "", idx, e);
                if (fallbackSrc && u !== fallbackSrc) {
                  (e.currentTarget as HTMLImageElement).src = fallbackSrc;
                }
              }}
              className={[
                agenticConfig.getPrefixCls(
                  "preview-component-image-viewer-index-appearance-1",
                ),
                imgProps?.className,
              ]
                .filter(Boolean)
                .join(" ")}
              style={{ ...(imgProps?.style || {}) }}
            />
          );
        } catch {
          return emptyElement;
        }
      })}
    </div>
  );
};

export default ImageViewer;
