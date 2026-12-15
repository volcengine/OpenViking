/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import * as XLSX from "xlsx";

import type { PreparedTable } from "../../core/types";
import { TABLE_RUNTIME_LIMITS, type TableRuntimeLimits } from "./runtime-limits";
import { convertSheetJSToUniver } from "./workbookAdapter";
import {
  extractAndRebuildSafeXlsxZip,
  type SpreadsheetDownloadReason,
} from "./xlsxPreflight";

export const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
// OLE2 Compound Document — used by Office Agile Encryption (encrypted XLSX)
export const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0] as const;

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[]) =>
  bytes.byteLength >= prefix.length &&
  prefix.every((value, index) => bytes[index] === value);

export const assertXlsxContainerMagic = (buffer: ArrayBuffer): void => {
  const head = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  if (hasPrefix(head, OLE2_MAGIC)) {
    throw Object.assign(new Error("Encrypted spreadsheet"), {
      downloadReason: "encrypted-spreadsheet" as const,
    });
  }
  if (!hasPrefix(head, ZIP_MAGIC)) {
    throw Object.assign(new Error("Not a ZIP-based XLSX"), {
      downloadReason: "corrupt-or-unsupported-spreadsheet" as const,
    });
  }
};

export const parseXlsxBuffer = async (
  buffer: ArrayBuffer,
  limits: TableRuntimeLimits = TABLE_RUNTIME_LIMITS,
): Promise<PreparedTable> => {
  assertXlsxContainerMagic(buffer);

  const safeStoreZip = await extractAndRebuildSafeXlsxZip(buffer, limits);

  let workbook: Parameters<typeof convertSheetJSToUniver>[0];
  try {
    workbook = XLSX.read(safeStoreZip, {
      cellFormula: true,
      cellStyles: true,
      dense: true,
      type: "array",
    }) as unknown as Parameters<typeof convertSheetJSToUniver>[0];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/password|encrypt/i.test(msg)) {
      throw Object.assign(new Error(msg), {
        downloadReason: "encrypted-spreadsheet" as const,
      });
    }
    throw Object.assign(new Error(msg), {
      downloadReason: "corrupt-or-unsupported-spreadsheet" as const,
    });
  }

  const { workbookData, warnings } = convertSheetJSToUniver(workbook);

  return {
    isPartial: false,
    isTextFormat: false,
    warnings,
    workbookData,
  };
};

export const extractSpreadsheetDownloadReason = (
  error: unknown,
): SpreadsheetDownloadReason => {
  if (
    error &&
    typeof error === "object" &&
    "downloadReason" in error &&
    (error.downloadReason === "corrupt-or-unsupported-spreadsheet" ||
      error.downloadReason === "encrypted-spreadsheet" ||
      error.downloadReason === "spreadsheet-security-limit")
  ) {
    return error.downloadReason;
  }
  return "corrupt-or-unsupported-spreadsheet";
};
