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
import type { FileViewerAnnotation, TextAnchor } from "../../core/types";
import { isStep } from "../step";
import { createT } from "../../shared";

/** 纯文本 Adapter 的持久化高亮类型。 */
export type TextAnnotation = FileViewerAnnotation<"text", TextAnchor>;

/** 纯文本预览 Adapter 的可选配置。 */
export interface TextAdapterOptions {
  /** 覆盖推荐文件大小，可按本 Adapter 支持的扩展名分别设置。 */
  fileSize?: AdapterFileSizeOptions<"txt" | "text" | "log">;
  /** 是否显示行号，默认 true。 */
  showLineNumbers?: boolean;
  /** 是否按容器宽度软换行，默认 false，与行号显示独立。 */
  wrap?: boolean;
}

/** 创建纯文本 Adapter，同时承担未知非二进制内容的文本兜底。 */
export const text = defineAdapter<TextAdapterOptions>((options = {}) => {
  const fileSizePolicy = createFileSizePolicy(
    ["txt", "text", "log"] as const,
    { softBytes: 8 * MIB, hardBytes: 32 * MIB },
    options.fileSize,
    { bytes: 2 * MIB, lines: 10_000 },
    { "text/plain": "txt" },
  );
  return ({ emitSelection, locale }) => {
    const t = createT(locale);
    const resolvedOptions = {
      showLineNumbers: options.showLineNumbers ?? true,
      wrap: options.wrap ?? false,
    };
    return {
      assess: async (content, ctx) => {
        const explicitText =
          content.source.fileType?.trim().toLowerCase() === "text";
        if (!explicitText && isStep(ctx.fileName, ctx.mimeType)) {
          return { mode: "download", reason: "unsupported" };
        }
        const admission = await fileSizePolicy.assess(content, ctx);
        if (
          !explicitText &&
          admission.mode !== "download" &&
          !ctx.fileName?.split("/").pop()?.includes(".")
        ) {
          const head = admission.mode === "full"
            ? await (await content.getBlob()).slice(0, 512).arrayBuffer()
            : await content.getHeadBytes(512);
          if (/^\s*ISO-10303-21\s*;/i.test(new TextDecoder().decode(head)))
            return { mode: "download", reason: "unsupported" };
        }
        return admission;
      },
      load: async () => {
        const { createTextViewerComponent } = await import("./TextViewer");
        return {
          Component: createTextViewerComponent(resolvedOptions, emitSelection),
        };
      },
      match: {
        extensions: ["txt", "text", "log"],
        fileTypes: ["text"],
        mimeTypes: ["text/plain"],
      },
      mode: "content-based",
      name: "text",
      supportedViewModes: [{ label: t("toolbar.viewSource"), value: "source" }],
    };
  };
});
