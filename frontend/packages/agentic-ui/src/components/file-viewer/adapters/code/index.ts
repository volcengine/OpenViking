/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { ensurePrismLanguage } from "../../shared/prismLanguages";
import { getLanguageFromFileName } from "../../shared/code-languages";
import {
  createFileSizePolicy,
  MIB,
  type AdapterFileSizeOptions,
} from "../../core/gate";
import { defineAdapter } from "../../core/defineAdapter";
import type { FileViewerAnnotation, TextAnchor } from "../../core/types";
import { createT } from "../../shared";
import {
  CODE_EXTENSIONS,
  type CodeFileExtension,
} from "../../shared/code-language-map";

/** 代码 Adapter 的持久化高亮类型。 */
export type CodeAnnotation = FileViewerAnnotation<"code", TextAnchor>;

/** 代码预览 Adapter 的可选配置。 */
export interface CodeAdapterOptions {
  /** 覆盖推荐文件大小，可按本 Adapter 支持的扩展名分别设置。 */
  fileSize?: AdapterFileSizeOptions<CodeFileExtension>;
  /** 是否显示行号，默认 true。 */
  showLineNumbers?: boolean;
}

const hasXmlPrefix = (head: Uint8Array) => {
  const text = String.fromCharCode(...head.slice(0, 256))
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  return (
    text.startsWith("<?xml") || /^<(?:[a-z][\w:-]*)(?:\s|>|\/)/i.test(text)
  );
};

/** 创建支持常见代码与 XML 文本的轻量 Adapter。语法高亮实现仅在命中后加载。 */
export const code = defineAdapter<CodeAdapterOptions>((options = {}) => {
  const fileSizePolicy = createFileSizePolicy(
    CODE_EXTENSIONS,
    { softBytes: 4 * MIB, hardBytes: 16 * MIB },
    options.fileSize,
    { bytes: 2 * MIB, lines: 10_000 },
    {
      "application/javascript": "js",
      "text/javascript": "js",
      "application/typescript": "ts",
      "application/xml": "xml",
      "text/xml": "xml",
      "application/yaml": "yaml",
      "text/yaml": "yaml",
      "text/x-python": "py",
    },
  );
  return ({ emitSelection, locale }) => {
    const t = createT(locale);
    return {
      assess: fileSizePolicy.assess,
      load: async ({ fileName, signal }) => {
        signal.throwIfAborted();
        const [{ createCodeViewerComponent }] = await Promise.all([
          import("./CodeViewer"),
          ensurePrismLanguage(getLanguageFromFileName(fileName)),
        ]);
        signal.throwIfAborted();
        return {
          Component: createCodeViewerComponent(
            {
              showLineNumbers: options.showLineNumbers ?? true,
            },
            emitSelection,
          ),
        };
      },
      match: {
        extensions: CODE_EXTENSIONS,
        fileTypes: ["code", "xml"],
        mimeTypes: [
          "application/javascript",
          "application/typescript",
          "application/xml",
          "application/yaml",
          "text/javascript",
          "text/xml",
          "text/x-python",
          "text/yaml",
        ],
        sniff: hasXmlPrefix,
      },
      mode: "content-based",
      name: "code",
      supportedViewModes: [{ label: t("toolbar.viewSource"), value: "source" }],
    };
  };
});
