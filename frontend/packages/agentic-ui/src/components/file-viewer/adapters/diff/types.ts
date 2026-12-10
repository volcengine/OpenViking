/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { FileViewerAnnotation } from "../../core/types";
import type { AdapterFileSizeOptions } from "../../core/gate";

export type DiffViewMode = "unified" | "split";

export interface DiffAdapterOptions {
  /** 覆盖完整补丁的推荐大小，可按 diff / patch 扩展名分别设置。 */
  fileSize?: AdapterFileSizeOptions<"diff" | "patch">;
  /** 初始单双栏视图，默认 unified。 */
  defaultViewMode?: DiffViewMode;
  /** 行内差异粒度，默认 word；false 只显示整行变化。 */
  intraline?: "word" | "character" | false;
}

export interface DiffEntryRef {
  /** 完整原文的版本化内容摘要。 */
  revision: string;
  /** 提交段序号，从 0 开始。 */
  partIndex: number;
  /** 当前提交内的文件出现序号，从 0 开始。 */
  entryIndex: number;
}

export interface DiffTextRange {
  side: "old" | "new";
  /** 一基行号、零基 UTF-16 列；结束位置不包含。 */
  start: { line: number; column: number };
  end: { line: number; column: number };
}

export type DiffAnchor =
  | (DiffEntryRef & {
      kind: "lines";
      side: "old" | "new";
      /** 一基行号，起止均包含。 */
      startLine: number;
      endLine: number;
    })
  | (DiffEntryRef &
      DiffTextRange & {
        kind: "text";
      })
  | (DiffEntryRef & {
      kind: "ranges";
      /** 跨版本选区，依次保存旧版和新版实际选中的范围。 */
      ranges: readonly [DiffTextRange, DiffTextRange];
    })
  | (DiffEntryRef & {
      kind: "patch";
      /** 同一变更块内混合新旧版本的选区，使用整份补丁的 UTF-16 偏移，结束位置不包含。 */
      start: number;
      end: number;
    })
  | {
      kind: "source";
      revision: string;
      /** 整份解码原文的 UTF-16 偏移，结束位置不包含。 */
      start: number;
      end: number;
    };

/** 默认省略 viewMode，由 Adapter 将锚点投影到可显示的视图。 */
export type DiffAnnotation = FileViewerAnnotation<"diff", DiffAnchor>;

export interface DiffSelectionPayload {
  type: "diff";
  anchor: DiffAnchor;
  text: string;
  /** 跨版本 ranges 选区的分侧原文；text 按旧版、新版顺序用换行连接。 */
  segments?: readonly { side: "old" | "new"; text: string }[];
}
