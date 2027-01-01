/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ComponentType } from "react";

export type { TableSelectionRange, TableSelectionPayload } from "./types";

import type {
  ContentRendererProps,
  AssessContext,
  FileViewerAnnotation,
  PreparedTable,
  XLSXAnchor,
} from "../../core/types";
import {
  createFileSizePolicy,
  MIB,
  type AdapterFileSizeOptions,
} from "../../core/gate";
import { defineAdapter } from "../../core/defineAdapter";
import { detectTextEncoding, decodeTextBytes } from "../../shared/encoding";
import { convertSheetJSToUniver } from "./workbookAdapter";

const CSV_MIME = "text/csv";
const TSV_MIME = "text/tab-separated-values";
const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// 保留二进制 XLSX 和 TSV 的既有识别优先级；准入与解析必须选择同一子格式。
const tableExtension = (
  meta: Pick<AssessContext, "fileName" | "fileType" | "mimeType">,
) => {
  const extension = meta.fileName
    ?.split(/[\\/]/)
    .at(-1)
    ?.split(".")
    .at(-1)
    ?.toLowerCase();
  const hints = [extension, meta.fileType, meta.mimeType].map((value) =>
    value?.split(";")[0]?.trim().toLowerCase(),
  );
  if (hints.includes("xlsx") || hints.includes(XLSX_MIME)) return "xlsx";
  if (hints.includes("tsv") || hints.includes(TSV_MIME)) return "tsv";
  if (hints.includes("csv") || hints.includes(CSV_MIME)) return "csv";
  return undefined;
};

interface XLSXModule {
  read: (
    data: ArrayBuffer | string,
    opts?: Record<string, unknown>,
  ) => SheetJSWorkbookLike;
}

interface SheetJSWorkbookLike {
  SheetNames: string[];
  Sheets: Record<string, unknown>;
  Workbook?: { Sheets?: Array<{ name: string; Hidden?: number }> };
  Props?: Record<string, unknown>;
}

/** 表格 Adapter 的工作表单元格范围注解类型。 */
export type XLSXAnnotation = FileViewerAnnotation<"table", XLSXAnchor>;

// 预览前缀只保留引号之外的完整记录，支持单元格中的换行与转义引号。
export const completeCsvPrefix = (text: string) => {
  let quoted = false;
  let end = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      if (quoted && text[i + 1] === '"') i++;
      else quoted = !quoted;
    } else if (!quoted && (text[i] === "\n" || text[i] === "\r")) end = i + 1;
  }
  return text.slice(0, end);
};

const parseTextSpreadsheet = async (
  buffer: ArrayBuffer,
  delimiter: string,
  sheetRows: number,
  partial = false,
): Promise<PreparedTable> => {
  const encoding = detectTextEncoding(new Uint8Array(buffer));
  let text = decodeTextBytes(new Uint8Array(buffer), encoding, partial);
  if (partial) text = completeCsvPrefix(text);

  const XLSX = (await import("xlsx")) as unknown as XLSXModule;

  const workbook = XLSX.read(text, {
    FS: delimiter,
    dense: true,
    raw: true,
    sheetRows,
    type: "string",
  });

  const { workbookData, warnings } = convertSheetJSToUniver(
    workbook as unknown as Parameters<typeof convertSheetJSToUniver>[0],
  );

  return {
    isPartial: sheetRows > 0,
    isTextFormat: true,
    warnings,
    workbookData,
  };
};

const parseXlsx = async (
  buffer: ArrayBuffer,
  signal: AbortSignal,
): Promise<PreparedTable> => {
  const { parseXlsxInWorker } = await import("./xlsxController");
  return parseXlsxInWorker(buffer, signal);
};

/** table 文件大小与子格式配置。 */
export interface TableAdapterOptions {
  fileSize?: AdapterFileSizeOptions<"csv" | "tsv" | "xlsx">;
}

/** 创建 CSV、TSV 与 XLSX Adapter；解析器和 Univer 仅在命中后加载。 */
export const table = defineAdapter<TableAdapterOptions, PreparedTable>(
  (options = {}) => {
    const fileSizePolicy = createFileSizePolicy(
      ["csv", "tsv", "xlsx"] as const,
      { softBytes: 10 * MIB, hardBytes: 50 * MIB },
      options.fileSize,
      (_ctx, extension) =>
        extension === "xlsx" ? undefined : { bytes: 4 * MIB, records: 10_000 },
      {},
      tableExtension,
    );
    return ({ emitSelection }) => {
      return {
        assess: fileSizePolicy.assess,
        load: async () => {
          const { createTableViewerComponent } = await import("./TableViewer");
          return {
            Component: createTableViewerComponent(
              emitSelection,
            ) as ComponentType<ContentRendererProps<PreparedTable>>,
          };
        },
        match: {
          extensions: ["csv", "tsv", "xlsx"],
          fileTypes: ["table"],
          mimeTypes: [CSV_MIME, TSV_MIME, XLSX_MIME],
        },
        mode: "content-based",
        name: "table",
        prepare: async (source, ctx): Promise<PreparedTable> => {
          if (ctx.signal.aborted)
            throw new DOMException("Aborted", "AbortError");

          const content =
            source as import("../../core/resource").ResolvedContent;
          const meta = await content.getMeta();
          const fileName = (meta.fileName ?? "").toLowerCase();
          const mimeType = meta.mimeType ?? "";
          const extension = fileSizePolicy.extensionFor({
            fileName,
            mimeType,
            fileType: content.source.fileType?.toLowerCase() ?? "table",
          });
          const isXlsx = extension === "xlsx";
          const isTsv = extension === "tsv";

          const buffer = await content.getArrayBuffer();

          if (ctx.signal.aborted)
            throw new DOMException("Aborted", "AbortError");

          if (isXlsx) {
            return parseXlsx(buffer, ctx.signal);
          }

          const delimiter = isTsv ? "\t" : ",";
          const sheetRows =
            ctx.admission?.mode === "partial"
              ? (ctx.admission.limit.records ?? 10_000)
              : 0;

          return parseTextSpreadsheet(
            buffer,
            delimiter,
            sheetRows,
            ctx.admission?.mode === "partial" &&
              (meta.fileSize === undefined ||
                meta.fileSize > buffer.byteLength),
          );
        },
        resolveToolbarCapabilities: () => ({
          page: false,
          search: false,
          zoom: true,
        }),
      };
    };
  },
);
