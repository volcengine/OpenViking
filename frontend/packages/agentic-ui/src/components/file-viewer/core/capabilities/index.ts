/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ComponentType, ReactNode } from "react";

export * from "./layout";

/** 无法继续内联预览时提供给下载兜底 UI 的稳定原因。 */
export type DownloadReason =
  | "preview-cancelled"
  | "preview-timeout"
  | "corrupt-or-unsupported-cad"
  | "cad-worker-unavailable"
  | "cad-security-limit"
  | "cad-timeout"
  | "cad-no-drawable-content"
  | "missing-cad-resource"
  | "unsupported"
  | "oversized"
  | "network-unavailable"
  | "decode-failed"
  | "render-failed"
  | "media-load-failed"
  | "media-error"
  | "encrypted-pdf"
  | "permission-denied"
  | "pdf-password-protected"
  | "pdf-permission-restricted"
  | "corrupt-or-unsupported-pdf"
  | "corrupt-or-unsupported-spreadsheet"
  | "encrypted-spreadsheet"
  | "spreadsheet-security-limit"
  | "corrupt-or-unsupported-docx"
  | "encrypted-docx"
  | "docx-security-limit"
  | "corrupt-or-unsupported-pptx"
  | "encrypted-pptx"
  | "pptx-security-limit"
  | "missing-3d-resource"
  | "corrupt-or-unsupported-3d"
  | "3d-security-limit"
  | "3d-worker-unavailable"
  | "webgl-unavailable";

/** 下载兜底插槽收到的文件信息与操作。 */
export interface DownloadSlotProps {
  /** 安全、本地化的具体降级说明。 */
  description?: string;
  /** 当前终态允许重试时提供。 */
  onRetry?: () => void;
  /** 触发当前兜底的稳定原因。 */
  reason: DownloadReason;
  /** 当前文件的展示名称。 */
  fileName?: string;
  /** 当前识别出的格式。 */
  fileType?: string;
  /** 已知的文件字节数。 */
  fileSize?: number;
  /** 下载当前原始文件。 */
  onDownload: () => void;
}

/** 可替换的下载兜底组件类型。 */
export type DownloadFallbackSlot = ComponentType<DownloadSlotProps>;

/** 内部默认不支持视图使用的原因与操作区域。 */
export interface UnsupportedSlotProps {
  /** 触发当前兜底的稳定原因。 */
  reason: DownloadReason;
  /** 由外壳提供的操作按钮区域。 */
  actions?: ReactNode;
}

/** FileViewer 公共工具栏支持的能力名称。 */
export type CapabilityName =
  | "download"
  | "fullscreen"
  | "page"
  | "search"
  | "zoom";

/** 宿主能力开关；布尔值控制全部能力，对象按能力覆盖。 */
export type CapabilityConfig =
  | boolean
  | Partial<Record<CapabilityName, boolean>>;

/** 合并宿主与 Adapter 约束后的确定能力集合。 */
export type ResolvedCapabilities = Record<CapabilityName, boolean>;

export const DEFAULT_CAPABILITIES: ResolvedCapabilities = {
  download: true,
  fullscreen: true,
  page: true,
  search: true,
  zoom: true,
};

export const resolveHostCapabilities = (
  capabilities?: CapabilityConfig,
): ResolvedCapabilities => {
  if (capabilities === false) {
    return {
      download: false,
      fullscreen: false,
      page: false,
      search: false,
      zoom: false,
    };
  }
  if (capabilities === true || capabilities === undefined) {
    return { ...DEFAULT_CAPABILITIES };
  }
  return {
    ...DEFAULT_CAPABILITIES,
    ...capabilities,
  };
};

export const intersectCapabilities = (
  ...items: Partial<ResolvedCapabilities>[]
): ResolvedCapabilities => {
  return items.reduce<ResolvedCapabilities>(
    (current, item) => ({
      download: current.download && (item.download ?? true),
      fullscreen: current.fullscreen && (item.fullscreen ?? true),
      page: current.page && (item.page ?? true),
      search: current.search && (item.search ?? true),
      zoom: current.zoom && (item.zoom ?? true),
    }),
    { ...DEFAULT_CAPABILITIES },
  );
};
