/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { ensurePrismLanguage } from "../../shared/prismLanguages";
import {
  createFileSizePolicy,
  MIB,
  type AdapterFileSizeOptions,
} from "../../core/gate";
import { defineAdapter } from "../../core/defineAdapter";
import type {
  DOMAnchor,
  FileViewerAnnotation,
  TextAnchor,
} from "../../core/types";
import { createT } from "../../shared";
import type { FileViewerLinkClickHandler } from "../../types";
import type { MDRendererProps } from "../../../markdown-renderer/src/types";

export interface MarkdownAdapterOptions {
  /** 覆盖推荐文件大小，可按本 Adapter 支持的扩展名分别设置。 */
  fileSize?: AdapterFileSizeOptions<"md" | "markdown">;
  /** 传入后接管 Markdown 链接导航。 */
  onLinkClick?: FileViewerLinkClickHandler;
  /** 除默认的 http/https/mailto/tel 外，额外视为安全的协议。 */
  allowedLinkProtocols?: readonly string[];
  /** 透传给预览态 MDRenderer；原有 Adapter 配置优先，源码始终使用文件原文。 */
  rendererProps?: Omit<MDRendererProps, "markdown" | "allowedLinkProtocols">;
}

/** Markdown Source 与 Preview 的持久化高亮联合类型。 */
export type MarkdownAnnotation =
  | (FileViewerAnnotation<"markdown", TextAnchor> & { viewMode: "source" })
  | (FileViewerAnnotation<"markdown", DOMAnchor> & {
      viewMode?: "preview";
    });

/** 创建 Markdown Adapter，提供净化后的 Preview 与原文 Source 两种视图。 */
export const markdown = defineAdapter<MarkdownAdapterOptions>(
  (options = {}) => {
    const fileSizePolicy = createFileSizePolicy(
      ["md", "markdown"] as const,
      { softBytes: 4 * MIB, hardBytes: 16 * MIB },
      options.fileSize,
      undefined,
      { "text/markdown": "md", "text/x-markdown": "markdown" },
    );
    return ({ emitSelection, locale }) => {
      const t = createT(locale);
      return {
        assess: fileSizePolicy.assess,
        load: async ({ signal }) => {
          signal.throwIfAborted();
          const [{ createMarkdownViewerComponent }] = await Promise.all([
            import("./MarkdownViewer"),
            ensurePrismLanguage("markdown"),
          ]);
          signal.throwIfAborted();
          return {
            Component: createMarkdownViewerComponent(options, emitSelection),
          };
        },
        match: {
          extensions: ["md", "markdown"],
          fileTypes: ["markdown"],
          mimeTypes: ["text/markdown", "text/x-markdown"],
        },
        mode: "content-based",
        name: "markdown",
        supportedViewModes: [
          { label: t("toolbar.viewPreview"), value: "preview" },
          { label: t("toolbar.viewSource"), value: "source" },
        ],
      };
    };
  },
);
