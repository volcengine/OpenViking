/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ComponentType } from "react";

import type {
  ContentRendererProps,
  FileViewerAnnotation,
  FileAdapterMatch,
  PageFitStrategy,
  PowerPointAnchor,
  PreparedPowerPoint,
} from "../../core/types";
import {
  createFileSizePolicy,
  MIB,
  type AdapterFileSizeOptions,
} from "../../core/gate";
import { defineAdapter } from "../../core/defineAdapter";
import type { ResolvedContent } from "../../core/resource";

export type { PageFitStrategy, PowerPointAnchor } from "../../core/types";
export type { PowerPointTextSelectionPayload } from "./types";

/** PowerPoint Adapter 的文本节点持久化高亮类型。 */
export type PowerPointAnnotation = FileViewerAnnotation<
  "powerpoint",
  PowerPointAnchor
>;

/** PowerPoint 页式预览配置。 */
export interface PowerPointAdapterOptions {
  /** 覆盖推荐文件大小，可按本 Adapter 支持的扩展名分别设置。 */
  fileSize?: AdapterFileSizeOptions<"pptx">;
  /** 预览背板；默认开启，关闭后去除预览底色、外围留白和连续页间距。 */
  documentBackdrop?: boolean;
  /** 页面流模式；默认保持单页渲染。 */
  pageFlow?: "slide" | "continuous";
  /** 连续模式下显示左侧幻灯片缩略图；默认关闭。 */
  showMinimap?: boolean;
  /** 初始缩放策略；默认保持整页适配。 */
  initialFit?: PageFitStrategy;
}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const ZIP_EMPTY_MAGIC = [0x50, 0x4b, 0x05, 0x06];
const ZIP_SPANNED_MAGIC = [0x50, 0x4b, 0x07, 0x08];
// OLE2 Compound Document — used by Office Agile Encryption
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0];

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[]) =>
  prefix.every((value, index) => bytes[index] === value);

const isZip = (head: Uint8Array) =>
  hasPrefix(head, ZIP_MAGIC) ||
  hasPrefix(head, ZIP_EMPTY_MAGIC) ||
  hasPrefix(head, ZIP_SPANNED_MAGIC);

const isOle2Encrypted = (head: Uint8Array) => hasPrefix(head, OLE2_MAGIC);

const DTD_ENTITY_RE = /<!DOCTYPE|<!ENTITY/i;

const mapPrepareError = (error: unknown): never => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("PPTX zip limit exceeded:")) {
    throw Object.assign(new Error(message), {
      downloadReason: "pptx-security-limit" as const,
    });
  }
  throw Object.assign(new Error(message), {
    downloadReason: "corrupt-or-unsupported-pptx" as const,
  });
};

interface PptxFilesLike {
  contentTypes: string;
  presentation: string;
  slides: Map<string, string>;
  slideRels: Map<string, string>;
}

/** 创建 PPTX Adapter；受控解析与渲染运行时仅在命中后加载。 */
export const powerpoint = defineAdapter<
  PowerPointAdapterOptions,
  PreparedPowerPoint
>((options = {}) => {
  const fileSizePolicy = createFileSizePolicy(
    ["pptx"] as const,
    { softBytes: 50 * MIB, hardBytes: 150 * MIB },
    options.fileSize,
    undefined,
    {
      "application/vnd.openxmlformats-officedocument.presentationml.presentation":
        "pptx",
    },
  );
  return ({ emitSelection }) => ({
    assess: fileSizePolicy.assess,
    load: async () => {
      const { createPowerPointViewerComponent } = await import(
        "./PowerPointViewer"
      );
      return {
        Component: createPowerPointViewerComponent(
          {
            documentBackdrop: options.documentBackdrop ?? true,
            initialFit: options.initialFit ?? "fit-page",
            pageFlow: options.pageFlow ?? "slide",
            showMinimap: options.showMinimap ?? false,
          },
          emitSelection,
        ) as unknown as ComponentType<ContentRendererProps<PreparedPowerPoint>>,
      };
    },
    match: {
      extensions: ["pptx"],
      fileTypes: ["powerpoint"],
      mimeTypes: [
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ],
    } satisfies FileAdapterMatch,
    mode: "content-based",
    name: "powerpoint",
    prepare: async (source, ctx): Promise<PreparedPowerPoint> => {
      if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");

      const content = source as ResolvedContent;
      const buffer = await content.getArrayBuffer();
      const head = new Uint8Array(buffer.slice(0, 4));

      if (isOle2Encrypted(head)) {
        throw Object.assign(new Error("Encrypted PPTX"), {
          downloadReason: "encrypted-pptx" as const,
        });
      }

      if (!isZip(head)) {
        throw Object.assign(new Error("Not a ZIP-based PPTX file"), {
          downloadReason: "corrupt-or-unsupported-pptx" as const,
        });
      }

      const engine = (await import(
        "@aiden0z/pptx-renderer/browser"
      )) as unknown as {
        PptxViewer: PreparedPowerPoint["PptxViewer"];
        parseZip: (
          buffer: ArrayBuffer,
          limits?: unknown,
        ) => Promise<PptxFilesLike>;
        RECOMMENDED_ZIP_LIMITS: unknown;
      };

      if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");

      // Use a COPY for validation — parseZip may transfer/detach the buffer
      // in a Web Worker, which would make the original unusable for rendering.
      const files = await engine
        .parseZip(buffer.slice(0), engine.RECOMMENDED_ZIP_LIMITS)
        .catch((error: unknown) => mapPrepareError(error));

      if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");

      if (!files.contentTypes || !files.presentation) {
        throw Object.assign(new Error("Missing required PPTX core entries"), {
          downloadReason: "corrupt-or-unsupported-pptx" as const,
        });
      }

      if (files.slides.size === 0) {
        throw Object.assign(new Error("No valid slides found"), {
          downloadReason: "corrupt-or-unsupported-pptx" as const,
        });
      }

      for (const xml of [
        files.contentTypes,
        files.presentation,
        ...files.slides.values(),
      ]) {
        if (DTD_ENTITY_RE.test(xml)) {
          throw Object.assign(
            new Error("XML contains DTD/ENTITY declarations"),
            { downloadReason: "corrupt-or-unsupported-pptx" as const },
          );
        }
      }

      for (const relXml of files.slideRels.values()) {
        if (DTD_ENTITY_RE.test(relXml)) {
          throw Object.assign(
            new Error("Relationship XML contains DTD/ENTITY"),
            { downloadReason: "corrupt-or-unsupported-pptx" as const },
          );
        }
      }

      if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");

      // Pass the raw buffer and PptxViewer class — let the component use
      // PptxViewer.open() for reliable parse+render in one step.
      return {
        PptxViewer: engine.PptxViewer,
        buffer,
      };
    },
    resolveToolbarCapabilities: () => ({
      page: true,
      search: false,
      zoom: true,
    }),
  });
});
