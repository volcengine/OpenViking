/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useState } from "react";

import type { FileViewerLocale } from "../types";

export type MessageKey =
  | "confirm.cancel"
  | "confirm.message"
  | "confirm.preview"
  | "fallback.download"
  | "fallback.error"
  | "fallback.retry"
  | "fallback.timeout"
  | "fallback.cancelled"
  | "fallback.unsupported"
  | "loading.assessing"
  | "loading.estimated"
  | "loading.loading"
  | "loading.preparing"
  | "loading.resolving"
  | "media.selectionStart"
  | "media.selectionEnd"
  | "search.partial"
  | "search.tooMany"
  | "text.partial"
  | "toolbar.download"
  | "toolbar.closeSearch"
  | "toolbar.enterFullscreen"
  | "toolbar.exitFullscreen"
  | "toolbar.fitContainer"
  | "toolbar.fitWidth"
  | "toolbar.fullscreen"
  | "toolbar.next"
  | "toolbar.previous"
  | "toolbar.resetZoom"
  | "toolbar.search"
  | "toolbar.selectionTool"
  | "toolbar.viewMode"
  | "toolbar.viewPreview"
  | "toolbar.viewReading"
  | "toolbar.viewLayout"
  | "toolbar.viewSource"
  | "toolbar.zoomIn"
  | "toolbar.zoomOut"
  | "toolbar.zoomPercentage";

const DEFAULT_LOCALE: FileViewerLocale = "en-US";

const MESSAGES: Record<FileViewerLocale, Record<MessageKey, string>> = {
  "en-US": {
    "confirm.cancel": "Cancel",
    "confirm.message": "{name} is large. Preview may take longer.",
    "confirm.preview": "Preview",
    "fallback.download": "Download",
    "fallback.error": "Preview failed.",
    "fallback.retry": "Retry",
    "fallback.timeout":
      "Preview took too long and was stopped. Download the original file to view it.",
    "fallback.cancelled":
      "Preview cancelled. Retry the preview or download the original file.",
    "fallback.unsupported": "This file cannot be previewed inline.",
    "loading.assessing": "Assessing preview",
    "loading.estimated": "estimated",
    "loading.loading": "Loading preview",
    "loading.preparing": "Preparing preview",
    "loading.resolving": "Resolving file",
    "media.selectionStart": "Click the track to set a segment start and end",
    "media.selectionEnd": "Click again to set the segment end",
    "search.partial": "Searching the displayed part only.",
    "search.tooMany": "Too many results ({total}+). Narrow the query.",
    "text.partial": "This is a partial preview.",
    "toolbar.download": "Download",
    "toolbar.closeSearch": "Close search",
    "toolbar.enterFullscreen": "Enter fullscreen",
    "toolbar.exitFullscreen": "Exit fullscreen",
    "toolbar.fitContainer": "Fit page",
    "toolbar.fitWidth": "Fit width",
    "toolbar.fullscreen": "Fullscreen",
    "toolbar.next": "Next",
    "toolbar.previous": "Previous",
    "toolbar.resetZoom": "Reset zoom",
    "toolbar.search": "Search",
    "toolbar.selectionTool": "Select",
    "toolbar.viewMode": "View mode",
    "toolbar.viewPreview": "Preview",
    "toolbar.viewReading": "Reading",
    "toolbar.viewLayout": "Layout",
    "toolbar.viewSource": "Code",
    "toolbar.zoomIn": "Zoom in",
    "toolbar.zoomOut": "Zoom out",
    "toolbar.zoomPercentage": "Zoom percentage",
  },
  "zh-CN": {
    "confirm.cancel": "取消",
    "confirm.message": "{name} 文件较大，预览可能需要更长时间。",
    "confirm.preview": "继续预览",
    "fallback.download": "下载",
    "fallback.error": "预览失败。",
    "fallback.retry": "重试",
    "fallback.timeout": "预览耗时过长，已停止处理，请下载原文件查看。",
    "fallback.cancelled": "预览已取消，可重试预览或下载原文件。",
    "fallback.unsupported": "此文件无法内联预览。",
    "loading.assessing": "正在评估预览",
    "loading.estimated": "估算",
    "loading.loading": "正在加载预览",
    "loading.preparing": "正在准备预览",
    "loading.resolving": "正在解析文件",
    "media.selectionStart": "点击轨道，选择片段的起点和终点",
    "media.selectionEnd": "再次点击轨道，确定片段终点",
    "search.partial": "仅搜索当前展示部分。",
    "search.tooMany": "结果过多（{total}+），请缩小关键词。",
    "text.partial": "当前为部分预览。",
    "toolbar.download": "下载",
    "toolbar.closeSearch": "关闭搜索",
    "toolbar.enterFullscreen": "进入全屏",
    "toolbar.exitFullscreen": "退出全屏",
    "toolbar.fitContainer": "适应页面",
    "toolbar.fitWidth": "适应宽度",
    "toolbar.fullscreen": "全屏",
    "toolbar.next": "下一处",
    "toolbar.previous": "上一处",
    "toolbar.resetZoom": "重置缩放",
    "toolbar.search": "搜索",
    "toolbar.selectionTool": "选择",
    "toolbar.viewMode": "视图模式",
    "toolbar.viewPreview": "预览",
    "toolbar.viewReading": "阅读模式",
    "toolbar.viewLayout": "版式模式",
    "toolbar.viewSource": "代码",
    "toolbar.zoomIn": "放大",
    "toolbar.zoomOut": "缩小",
    "toolbar.zoomPercentage": "缩放比例",
  },
};

export const normalizeLocale = (locale?: string): FileViewerLocale => {
  if (locale === "zh-CN" || locale?.toLowerCase().startsWith("zh")) {
    return "zh-CN";
  }
  return DEFAULT_LOCALE;
};

export const detectLocale = (): FileViewerLocale => {
  if (typeof navigator === "undefined") return DEFAULT_LOCALE;
  return normalizeLocale(navigator.languages?.[0] ?? navigator.language);
};

export const createT = (locale?: string) => {
  const resolvedLocale = normalizeLocale(locale);
  return (key: MessageKey, params: Record<string, number | string> = {}) => {
    const template =
      MESSAGES[resolvedLocale][key] ?? MESSAGES[DEFAULT_LOCALE][key] ?? key;
    return template.replace(/\{([^}]+)\}/g, (match, name) => {
      const value = params[name];
      return value === undefined ? match : String(value);
    });
  };
};

export const useResolvedLocale = (locale?: FileViewerLocale) => {
  const [resolvedLocale, setResolvedLocale] = useState<FileViewerLocale>(
    () => locale ?? detectLocale(),
  );

  useEffect(() => {
    setResolvedLocale(locale ?? detectLocale());
  }, [locale]);

  return resolvedLocale;
};
