/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable no-empty */
import { DragEvent } from "react";

const dragPreviewSize = 115;

/**
 * 设置外部拖拽时的光标样式
 * 当开始拖拽操作时调用，显示抓取光标
 */
export const setExternalDragCursor = () => {
  if (typeof document === "undefined") {
    return;
  }
  document.body.style.cursor = "grabbing";
};

/**
 * 清除外部拖拽时的光标样式
 * 当拖拽操作结束时调用，恢复默认光标
 */
export const clearExternalDragCursor = () => {
  if (typeof document === "undefined") {
    return;
  }
  document.body.style.cursor = "";
};

/**
 * 从源元素获取预览比例
 * @param sourceEl - 源元素
 * @returns 宽高比例，如果无法获取则返回undefined
 */
const getPreviewRatioFromSource = (sourceEl: HTMLElement | null) => {
  if (!sourceEl) {
    return undefined;
  }

  const img = sourceEl.querySelector("img");
  if (
    img instanceof HTMLImageElement &&
    img.naturalWidth > 0 &&
    img.naturalHeight > 0
  ) {
    return img.naturalWidth / img.naturalHeight;
  }

  const video = sourceEl.querySelector("video");
  if (
    video instanceof HTMLVideoElement &&
    video.videoWidth > 0 &&
    video.videoHeight > 0
  ) {
    return video.videoWidth / video.videoHeight;
  }

  const rect = sourceEl.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    return rect.width / rect.height;
  }

  return undefined;
};

/**
 * 从URL获取缓存图像的预览比例
 * 仅当图像已缓存时才能获取到比例
 * @param url - 图像URL
 * @returns 宽高比例，如果无法获取则返回undefined
 */
const getImagePreviewRatioFromUrlIfCached = (url: string) => {
  try {
    const img = new Image();
    img.src = url;
    if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      return img.naturalWidth / img.naturalHeight;
    }
  } catch {}

  return undefined;
};

/**
 * 附加拖拽预览
 * 创建并设置拖拽时显示的预览图像
 * @param e - 拖拽事件
 * @param args - 参数对象
 * @param args.kind - 媒体类型
 * @param args.url - 媒体URL
 * @param args.previewUrl - 预览图像URL（可选）
 */
export const attachDragPreview = (
  e: DragEvent<HTMLElement>,
  args: { kind: "image" | "video"; url: string; previewUrl?: string },
) => {
  const dt = e.dataTransfer;
  if (!dt || !args.url || typeof document === "undefined") {
    return;
  }

  const sourceEl = e.currentTarget as HTMLElement | null;

  const resolvedPreviewUrl = args.previewUrl || args.url;

  const ratioFromSource = getPreviewRatioFromSource(sourceEl);
  const ratioFromUrl = resolvedPreviewUrl
    ? getImagePreviewRatioFromUrlIfCached(resolvedPreviewUrl)
    : undefined;
  const ratio = ratioFromUrl ?? ratioFromSource ?? 1;

  const width = ratio >= 1 ? dragPreviewSize * ratio : dragPreviewSize;
  const height = ratio >= 1 ? dragPreviewSize : dragPreviewSize / ratio;

  const ghost = document.createElement("div");
  ghost.style.borderRadius = "8px";
  ghost.style.overflow = "hidden";
  ghost.style.background = "transparent";
  ghost.style.display = "flex";
  ghost.style.alignItems = "center";
  ghost.style.justifyContent = "center";
  ghost.style.position = "fixed";
  ghost.style.left = "-9999px";
  ghost.style.top = "-9999px";
  ghost.style.pointerEvents = "none";
  ghost.style.cursor = "grabbing";
  ghost.style.width = `${width}px`;
  ghost.style.height = `${height}px`;

  if (resolvedPreviewUrl) {
    if (args.kind === "image" || args.previewUrl) {
      const sourceImg =
        sourceEl instanceof HTMLImageElement
          ? sourceEl
          : (sourceEl?.querySelector("img") as HTMLImageElement | null);
      const img =
        (sourceImg?.cloneNode(true) as HTMLImageElement | null) ??
        document.createElement("img");
      img.src = img.src || resolvedPreviewUrl;
      img.removeAttribute("srcset");
      img.removeAttribute("sizes");
      img.style.width = "100%";
      img.style.height = "100%";
      img.style.objectFit = "cover";
      img.style.opacity = "0.5";
      img.draggable = false;
      ghost.appendChild(img);
    } else {
      const div = document.createElement("div");
      div.style.width = "100%";
      div.style.height = "100%";
      div.style.display = "flex";
      div.style.opacity = "0.5";
      div.style.alignItems = "center";
      div.style.justifyContent = "center";
      div.style.background = "rgba(0,0,0,1)";

      const iconWrap = document.createElement("div");
      iconWrap.style.width = "36px";
      iconWrap.style.height = "36px";
      iconWrap.style.borderRadius = "9999px";
      iconWrap.style.display = "flex";
      iconWrap.style.alignItems = "center";
      iconWrap.style.justifyContent = "center";
      iconWrap.style.background = "rgba(0,0,0,0.28)";
      (iconWrap.style as any).backdropFilter = "blur(18px)";
      (iconWrap.style as any).webkitBackdropFilter = "blur(18px)";
      iconWrap.style.boxShadow = "0 8px 24px rgba(0,0,0,0.18)";

      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("width", "18");
      svg.setAttribute("height", "18");

      const path = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "path",
      );
      path.setAttribute(
        "d",
        "M10 8.2v7.6c0 .6.7 1 1.2.7l6.2-3.8c.5-.3.5-1.1 0-1.4l-6.2-3.8c-.5-.3-1.2.1-1.2.7z",
      );
      path.setAttribute("fill", "rgba(255,255,255,0.92)");

      svg.appendChild(path);
      iconWrap.appendChild(svg);
      div.appendChild(iconWrap);
      ghost.appendChild(div);
    }
  } else {
    const fallback = document.createElement("div");
    fallback.style.width = "100%";
    fallback.style.height = "100%";
    fallback.style.background = "rgba(0,0,0,0.08)";
    ghost.appendChild(fallback);
  }

  document.body.appendChild(ghost);

  try {
    dt.setDragImage(ghost, Math.floor(width / 2), Math.floor(height / 2));
  } catch {}

  setTimeout(() => {
    ghost.remove();
  }, 0);

  setExternalDragCursor();
};

export const getHtmlHintMime = (dt: DataTransfer | null) => {
  const htmlPayload = dt?.getData("text/html") || "";
  if (htmlPayload.includes("<video")) {
    return "video/*";
  }
  if (htmlPayload.includes("<img")) {
    return "image/*";
  }
  if (htmlPayload.includes("<audio")) {
    return "audio/*";
  }
  return undefined;
};
