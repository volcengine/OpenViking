/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ComponentType } from "react";

import {
  createFileSizePolicy,
  MIB,
  type AdapterFileSizeOptions,
} from "../../core/gate";
import { defineAdapter } from "../../core/defineAdapter";
import { DOCX_RUNTIME_LIMITS } from "./runtime-limits";
import type {
  ContentRendererProps,
  DOMAnchor,
  FileViewerAnnotation,
  PageFitStrategy,
  PreparedWord,
} from "../../core/types";
import { createT } from "../../shared";

export type { PageFitStrategy } from "../../core/types";
export type { WordTextSelectionPayload } from "./types";

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const ZIP_EMPTY_MAGIC = [0x50, 0x4b, 0x05, 0x06];
// OLE2 Compound Document — used by Office Agile Encryption
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0];

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[]) =>
  prefix.every((value, index) => bytes[index] === value);

const isZip = (head: Uint8Array) =>
  hasPrefix(head, ZIP_MAGIC) || hasPrefix(head, ZIP_EMPTY_MAGIC);

const isOle2Encrypted = (head: Uint8Array) => hasPrefix(head, OLE2_MAGIC);

const XML_TAG_RE = /<[^>]+>/g;

const extractTextFromXml = (xml: string): string =>
  xml.replace(XML_TAG_RE, " ").replace(/\s+/g, " ").trim();

interface ZipEntryLike {
  name: string;
  _data?: { uncompressedSize?: number };
  dir?: boolean;
}

interface JSZipLike {
  files: Record<string, ZipEntryLike>;
  file: (name: string) => ZipEntryLike | null;
}

/** Word Adapter 支持的版式与阅读视图模式。 */
export type WordViewMode = "layout" | "reading";

/** Word Adapter 的 best-effort DOM 高亮类型。 */
export type WordAnnotation = FileViewerAnnotation<"word", DOMAnchor>;

/** Word Adapter 的视图模式配置。 */
export interface WordAdapterOptions {
  /** 覆盖推荐文件大小，可按本 Adapter 支持的扩展名分别设置。 */
  fileSize?: AdapterFileSizeOptions<"docx">;
  /** 版式视图的页面流；默认连续展示所有页面。 */
  pageFlow?: "page" | "continuous";
  /** 连续版式模式下显示左侧页面缩略图；默认关闭。 */
  showMinimap?: boolean;
  /** 预览背板；默认开启，关闭后去除预览底色、外围留白和页间距，保留文档页内排版。 */
  documentBackdrop?: boolean;
  /** 初始模式；必须包含在 `supportedViewModes` 中。 */
  defaultViewMode?: WordViewMode;
  /** 允许启用的 Word 视图模式。 */
  supportedViewModes?: readonly WordViewMode[];
  /** 版式模式的初始缩放策略；阅读模式忽略。 */
  initialFit?: PageFitStrategy;
}

const validateZip = async (
  buffer: ArrayBuffer,
  limits: typeof DOCX_RUNTIME_LIMITS,
) => {
  const JSZip = (await import("jszip")).default;
  const zip: JSZipLike = await JSZip.loadAsync(buffer);

  const entries = Object.values(zip.files);
  const totalEntries = entries.filter((e) => !e.dir).length;
  if (totalEntries > limits.zipMaxEntries) {
    throw Object.assign(new Error("ZIP entry count exceeded"), {
      downloadReason: "docx-security-limit" as const,
    });
  }

  let totalUncompressed = 0;
  let imageCount = 0;

  for (const entry of entries) {
    if (entry.dir) continue;

    const name = entry.name.toLowerCase();
    if (name.includes("..") || name.startsWith("/")) {
      throw Object.assign(new Error("Path traversal in ZIP"), {
        downloadReason: "docx-security-limit" as const,
      });
    }

    const size = entry._data?.uncompressedSize ?? 0;
    if (size > limits.zipMaxEntryBytes) {
      throw Object.assign(new Error("Single entry size exceeded"), {
        downloadReason: "docx-security-limit" as const,
      });
    }
    totalUncompressed += size;

    if (totalUncompressed > limits.zipMaxTotalBytes) {
      throw Object.assign(new Error("Total uncompressed size exceeded"), {
        downloadReason: "docx-security-limit" as const,
      });
    }

    if (
      name.startsWith("word/media/") &&
      /\.(png|jpe?g|gif|bmp|tiff?|webp|svg)$/i.test(name)
    ) {
      imageCount++;
    }
  }

  if (imageCount > limits.maxImages) {
    throw Object.assign(new Error("Image count exceeded"), {
      downloadReason: "docx-security-limit" as const,
    });
  }

  const compressionRatio =
    buffer.byteLength > 0 ? totalUncompressed / buffer.byteLength : 0;
  if (compressionRatio > limits.zipMaxCompressionRatio) {
    throw Object.assign(new Error("Compression ratio exceeded"), {
      downloadReason: "docx-security-limit" as const,
    });
  }

  const contentTypes = zip.file("[Content_Types].xml");
  const documentXml = zip.file("word/document.xml");
  if (!contentTypes || !documentXml) {
    throw Object.assign(new Error("Missing required DOCX entries"), {
      downloadReason: "corrupt-or-unsupported-docx" as const,
    });
  }

  return zip;
};

const extractSourceText = async (zip: JSZipLike): Promise<string> => {
  const parts: string[] = [];
  const targetFiles = [
    "word/document.xml",
    ...Object.keys(zip.files).filter((n) =>
      /^word\/(header|footer|footnotes|endnotes)\d*\.xml$/i.test(n),
    ),
  ];

  for (const name of targetFiles) {
    const entry = zip.file(name);
    if (!entry) continue;
    try {
      const content = await (
        entry as unknown as {
          async: (type: string) => Promise<string>;
        }
      ).async("string");
      parts.push(extractTextFromXml(content));
    } catch {
      // skip unreadable parts
    }
  }

  return parts.join(" ").replace(/\s+/g, " ").trim();
};

/** 创建 DOCX Adapter，提供版式与净化后的阅读视图。 */
export const word = defineAdapter<WordAdapterOptions, PreparedWord>(
  (options = {}) => {
    const supportedViewModes = [
      ...(options.supportedViewModes ?? ["layout", "reading"]),
    ];
    const { defaultViewMode } = options;
    const fileSizePolicy = createFileSizePolicy(
      ["docx"] as const,
      { softBytes: 40 * MIB, hardBytes: 100 * MIB },
      options.fileSize,
      undefined,
      {
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
          "docx",
      },
    );
    return ({ emitSelection, locale }) => {
      const t = createT(locale);
      return {
        getDefaultViewMode: () => defaultViewMode ?? supportedViewModes[0]!,
        assess: fileSizePolicy.assess,
        load: async () => {
          const { createWordViewerComponent } = await import("./WordViewer");
          return {
            Component: createWordViewerComponent(
              {
                documentBackdrop: options.documentBackdrop ?? true,
                initialFit: options.initialFit ?? "fit-page",
                pageFlow: options.pageFlow ?? "continuous",
                showMinimap: options.showMinimap ?? false,
              },
              emitSelection,
            ) as ComponentType<ContentRendererProps<PreparedWord>>,
          };
        },
        match: {
          extensions: ["docx"],
          fileTypes: ["word"],
          mimeTypes: [
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          ],
        },
        mode: "content-based",
        name: "word",
        prepare: async (source, ctx): Promise<PreparedWord> => {
          if (ctx.signal.aborted)
            throw new DOMException("Aborted", "AbortError");

          const content =
            source as import("../../core/resource").ResolvedContent;
          const blob = await content.getBlob();
          const buffer = await blob.arrayBuffer();
          const head = new Uint8Array(buffer.slice(0, 4));

          if (isOle2Encrypted(head)) {
            throw Object.assign(new Error("Encrypted DOCX"), {
              downloadReason: "encrypted-docx" as const,
            });
          }

          if (!isZip(head)) {
            throw Object.assign(new Error("Not a ZIP-based DOCX file"), {
              downloadReason: "corrupt-or-unsupported-docx" as const,
            });
          }

          if (ctx.signal.aborted)
            throw new DOMException("Aborted", "AbortError");

          const zip = await validateZip(buffer, DOCX_RUNTIME_LIMITS);

          if (ctx.signal.aborted)
            throw new DOMException("Aborted", "AbortError");

          const sourceText = await extractSourceText(zip);

          return {
            blob,
            sourceText,
            sourceTextLength: sourceText.length,
          };
        },
        resolveToolbarCapabilities: ({ viewMode }) => ({
          page: (viewMode ?? options.defaultViewMode ?? "layout") === "layout",
          search: false,
          zoom: true,
        }),
        supportedViewModes: supportedViewModes.map((value) => ({
          label:
            value === "layout"
              ? t("toolbar.viewLayout")
              : t("toolbar.viewReading"),
          value,
        })),
        validate: () => {
          if (supportedViewModes.length === 0) {
            throw new Error(
              '[FileViewer] Word option "supportedViewModes" must not be empty.',
            );
          }
          if (
            supportedViewModes.length === 1 &&
            defaultViewMode !== undefined &&
            defaultViewMode !== supportedViewModes[0]
          ) {
            throw new Error(
              `[FileViewer] Word option "defaultViewMode" (${defaultViewMode}) must equal the only "supportedViewModes" value (${supportedViewModes[0]}).`,
            );
          }
          if (
            defaultViewMode !== undefined &&
            !supportedViewModes.includes(defaultViewMode)
          ) {
            throw new Error(
              `[FileViewer] Word option "defaultViewMode" (${defaultViewMode}) must be included in "supportedViewModes" (${supportedViewModes.join(", ")}).`,
            );
          }
        },
      };
    };
  },
);
