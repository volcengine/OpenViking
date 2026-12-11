/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  createFileSizePolicy,
  MIB,
  type AdapterFileSizeOptions,
} from "../../core/gate";
import { defineAdapter } from "../../core/defineAdapter";
import type {
  FileViewerAnnotation,
  PageFitStrategy,
  PDFAnchor,
} from "../../core/types";

export type { PageFitStrategy, PDFAnchor } from "../../core/types";
export type { PdfTextSelectionPayload, PdfTextSelectionRange } from "./types";

/** PDF Adapter 的页码、glyph range 与矩形注解类型。 */
export type PDFAnnotation = FileViewerAnnotation<"pdf", PDFAnchor>;

/** PDF 页式预览配置。 */
export interface PdfAdapterOptions {
  /** 覆盖推荐文件大小，可按本 Adapter 支持的扩展名分别设置。 */
  fileSize?: AdapterFileSizeOptions<"pdf">;
  /** 页面流；默认连续滚动，page 每次只展示当前页。 */
  pageFlow?: "page" | "continuous";
  /** 连续模式下显示左侧页面缩略图；默认关闭。 */
  showMinimap?: boolean;
  /** 预览背板；默认开启，关闭后去除预览底色、外围留白和页间距。 */
  documentBackdrop?: boolean;
  /** 初始缩放策略；未传时保持整页适配。 */
  initialFit?: PageFitStrategy;
}

/** 判断文件头是否包含 PDF 魔数。 */
export const sniffPdf = (head: Uint8Array) => {
  return (
    head.length >= 5 &&
    head[0] === 0x25 &&
    head[1] === 0x50 &&
    head[2] === 0x44 &&
    head[3] === 0x46 &&
    head[4] === 0x2d
  );
};

/** 创建 PDF Adapter；EmbedPDF、PDFium 与相关资源仅在命中后加载。 */
export const pdf = defineAdapter<PdfAdapterOptions>((options = {}) => {
  const fileSizePolicy = createFileSizePolicy(
    ["pdf"] as const,
    { softBytes: 100 * MIB, hardBytes: 200 * MIB },
    options.fileSize,
    undefined,
    { "application/pdf": "pdf" },
  );
  return ({ emitSelection }) => ({
    assess: fileSizePolicy.assess,
    load: async () => {
      const { createPdfViewerComponent } = await import("./PdfViewer");
      return {
        Component: createPdfViewerComponent(
          {
            documentBackdrop: options.documentBackdrop ?? true,
            initialFit: options.initialFit ?? "fit-page",
            pageFlow: options.pageFlow ?? "continuous",
            showMinimap: options.showMinimap ?? false,
          },
          emitSelection,
        ),
      };
    },
    match: {
      extensions: ["pdf"],
      fileTypes: ["pdf"],
      mimeTypes: ["application/pdf"],
      sniff: sniffPdf,
    },
    mode: "content-based",
    name: "pdf",
    resolveToolbarCapabilities: ({ env }) => ({
      page: true,
      search: true,
      zoom: !env.isMobile,
    }),
  });
});
