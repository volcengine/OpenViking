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
import { createT } from "../../shared";

export type {
  JsonEntrySelectionPayload,
  JsonPreviewSelectionPayload,
  JsonSelectionPathSegment,
  JsonSelectionValueType,
  JsonStringFragmentSelectionPayload,
} from "./types";

/** JSON 与 JSON Lines 预览 Adapter 的可选配置。 */
export interface JsonAdapterOptions {
  /** 覆盖推荐文件大小，可按本 Adapter 支持的扩展名分别设置。 */
  fileSize?: AdapterFileSizeOptions<"json" | "jsonl">;
  /** Preview 模式默认展开层级；未传时展开全部层级。 */
  defaultExpandDepth?: number;
  /** Preview 字符串 value 软换行；默认 false，保留单行横向滚动。 */
  wrap?: boolean;
  /** 仅 wrap 为 true 时生效：Preview 字符串折叠后的最大原文长度（UTF-16，不含引号）；正整数生效，默认不折叠。 */
  stringPreviewLength?: number;
}

/** 创建 JSON / JSONL Adapter，解析与树形渲染实现仅在命中后加载。 */
export const json = defineAdapter<JsonAdapterOptions>((options = {}) => {
  const fileSizePolicy = createFileSizePolicy(
    ["json", "jsonl"] as const,
    { softBytes: 4 * MIB, hardBytes: 16 * MIB },
    options.fileSize,
    (ctx, extension) => ({
      bytes: 2 * MIB,
      ...(ctx.fileType === "jsonl" || extension === "jsonl"
        ? { records: 10_000 }
        : {}),
    }),
    {
      "application/json": "json",
      "application/jsonl": "jsonl",
      "application/x-ndjson": "jsonl",
    },
  );
  return ({ emitSelection, locale }) => {
    const t = createT(locale);
    return {
      assess: fileSizePolicy.assess,
      load: async ({ signal }) => {
        signal.throwIfAborted();
        const [{ createJsonViewerComponent }] = await Promise.all([
          import("./JsonViewer"),
          ensurePrismLanguage("json"),
        ]);
        signal.throwIfAborted();
        return {
          Component: createJsonViewerComponent(
            options.defaultExpandDepth ?? Infinity,
            emitSelection,
            options,
          ),
        };
      },
      match: {
        extensions: ["json", "jsonl"],
        fileTypes: ["json", "jsonl"],
        mimeTypes: [
          "application/json",
          "application/jsonl",
          "application/x-ndjson",
        ],
      },
      mode: "content-based",
      name: "json",
      supportedViewModes: [
        { label: t("toolbar.viewPreview"), value: "preview" },
        { label: t("toolbar.viewSource"), value: "source" },
      ],
    };
  };
});
