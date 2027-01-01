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

/** HTML Source 与 Preview 的持久化高亮联合类型。 */
export type HTMLAnnotation =
  | (FileViewerAnnotation<"html", TextAnchor> & { viewMode: "source" })
  | (FileViewerAnnotation<"html", DOMAnchor> & { viewMode?: "preview" });

const sniffHtml = (head: Uint8Array) => {
  const source = String.fromCharCode(...head.slice(0, 512))
    .trimStart()
    .toLowerCase();
  return /^<!doctype\s+html|^<(?:html|head|body)(?:\s|>)/.test(source);
};

/** html 文件大小与子格式配置。 */
export interface HtmlAdapterOptions {
  fileSize?: AdapterFileSizeOptions<"html" | "htm">;
}

/** 创建 HTML Adapter；Preview 使用净化后的隔离 iframe，Source 复用源码视图。 */
export const html = defineAdapter<HtmlAdapterOptions>((options = {}) => {
  const fileSizePolicy = createFileSizePolicy(
    ["html", "htm"] as const,
    { softBytes: 4 * MIB, hardBytes: 12 * MIB },
    options.fileSize,
    undefined,
    { "text/html": "html", "application/xhtml+xml": "html" },
  );
  return ({ emitSelection, locale }) => {
    const t = createT(locale);
    return {
      assess: fileSizePolicy.assess,
      load: async ({ signal }) => {
        signal.throwIfAborted();
        const [{ createHtmlViewerComponent }] = await Promise.all([
          import("./HtmlViewer"),
          ensurePrismLanguage("markup"),
        ]);
        signal.throwIfAborted();
        return {
          Component: createHtmlViewerComponent(emitSelection),
        };
      },
      match: {
        extensions: ["html", "htm"],
        fileTypes: ["html"],
        mimeTypes: ["text/html", "application/xhtml+xml"],
        sniff: sniffHtml,
      },
      mode: "content-based",
      name: "html",
      supportedViewModes: [
        { label: t("toolbar.viewPreview"), value: "preview" },
        { label: t("toolbar.viewSource"), value: "source" },
      ],
    };
  };
});
