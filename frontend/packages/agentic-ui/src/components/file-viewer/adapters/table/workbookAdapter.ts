/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { TABLE_RUNTIME_LIMITS } from "./runtime-limits";

type CellValue = string | number | boolean | null;

interface SheetJSCell {
  v?: CellValue;
  w?: string;
  t?: string;
  z?: string;
  f?: string;
  s?: {
    fgColor?: { rgb?: string };
    bgColor?: { rgb?: string };
    patternType?: string;
  };
}

interface SheetJSWorksheet {
  [key: string]: unknown;
  "!ref"?: string;
  "!data"?: SheetJSCell[][];
  "!merges"?: Array<{
    s: { r: number; c: number };
    e: { r: number; c: number };
  }>;
  "!rows"?: Array<{ hpt?: number; hpx?: number; hidden?: boolean }>;
  "!cols"?: Array<{ wpx?: number; wch?: number; hidden?: boolean }>;
}

interface SheetJSWorkbook {
  SheetNames: string[];
  Sheets: Record<string, SheetJSWorksheet>;
  Workbook?: {
    Sheets?: Array<{ name: string; Hidden?: number }>;
  };
}

const FORMULA_TRIGGER_RE = /^[=+\-@]/;
const MAX_CELL_TEXT = TABLE_RUNTIME_LIMITS.maxCellTextBytes;

function* iterateSheetCells(
  sheet: SheetJSWorksheet,
): Generator<{ row: number; col: number; cell: SheetJSCell }> {
  const dense = sheet["!data"];
  if (dense) {
    for (let r = 0; r < dense.length; r++) {
      const row = dense[r];
      if (!row) continue;
      for (let c = 0; c < row.length; c++) {
        const cell = row[c];
        if (cell) yield { row: r, col: c, cell };
      }
    }
  } else {
    for (const [key, rawCell] of Object.entries(sheet)) {
      if (key.startsWith("!")) continue;
      const pos = decodeCellRef(key);
      yield { row: pos.r, col: pos.c, cell: rawCell as SheetJSCell };
    }
  }
}

export const decodeCellRef = (ref: string): { r: number; c: number } => {
  const match = ref.match(/^([A-Z]+)(\d+)$/);
  if (!match) return { r: 0, c: 0 };
  const colStr = match[1];
  let c = 0;
  for (let i = 0; i < colStr.length; i++) {
    c = c * 26 + (colStr.charCodeAt(i) - 64);
  }
  return { r: parseInt(match[2], 10) - 1, c: c - 1 };
};

const safeCellValue = (value: CellValue): CellValue => {
  if (typeof value === "string") {
    if (value.length > MAX_CELL_TEXT) return value.slice(0, MAX_CELL_TEXT);
    return value;
  }
  return value;
};

interface ConversionResult {
  workbookData: Record<string, unknown>;
  warnings: string[];
}

export const convertSheetJSToUniver = (
  workbook: SheetJSWorkbook,
): ConversionResult => {
  const limits = TABLE_RUNTIME_LIMITS;
  const warnings = new Set<string>();
  const sheets: Record<string, Record<string, unknown>> = {};
  const sheetOrder: string[] = [];

  const hiddenMap = new Map<string, number>();
  if (workbook.Workbook?.Sheets) {
    for (const meta of workbook.Workbook.Sheets) {
      hiddenMap.set(meta.name, meta.Hidden ?? 0);
    }
  }

  let totalCells = 0;

  for (const sheetName of workbook.SheetNames) {
    if (sheetOrder.length >= limits.maxVisibleSheets) break;

    const hidden = hiddenMap.get(sheetName) ?? 0;
    if (hidden !== 0) continue;

    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;

    const sheetId = `sheet-${sheetOrder.length + 1}`;
    const cellData: Record<
      number,
      Record<number, Record<string, unknown>>
    > = {};
    let maxRow = 0;
    let maxCol = 0;

    const merges: Array<Record<string, unknown>> = [];
    if (sheet["!merges"]) {
      for (const merge of sheet["!merges"]) {
        if (merges.length >= limits.maxMerges) break;
        merges.push({
          endColumn: merge.e.c,
          endRow: merge.e.r,
          startColumn: merge.s.c,
          startRow: merge.s.r,
        });
      }
    }

    for (const { row: r, col: c, cell } of iterateSheetCells(sheet)) {
      if (totalCells >= limits.maxCells) {
        warnings.add("spreadsheet-security-limit");
        break;
      }

      if (r >= limits.maxSheetRows || c >= limits.maxSheetCols) continue;

      let value: CellValue = null;

      if (cell.f) {
        if (cell.v !== undefined && cell.v !== null) {
          value = safeCellValue(cell.v);
        } else {
          value = cell.f;
          warnings.add("formula-cache-missing");
        }
      } else if (cell.v !== undefined) {
        value = safeCellValue(cell.v);
      } else if (cell.w) {
        value = safeCellValue(cell.w);
      }

      if (value === null || value === undefined) continue;

      if (typeof value === "string" && FORMULA_TRIGGER_RE.test(value)) {
        value = `'${value}`;
      }

      const cellObj: Record<string, unknown> = { v: value };
      if (cell.z) cellObj.s = { n: { pattern: cell.z } };

      if (!cellData[r]) cellData[r] = {};
      cellData[r][c] = cellObj;
      totalCells++;

      if (r > maxRow) maxRow = r;
      if (c > maxCol) maxCol = c;
    }

    if (totalCells >= limits.maxCells) break;

    const rowData: Record<number, Record<string, unknown>> = {};
    if (sheet["!rows"]) {
      sheet["!rows"].forEach((row, i) => {
        if (i > maxRow + 100) return;
        const r: Record<string, unknown> = {};
        if (row.hpt) r.h = row.hpt;
        else if (row.hpx) r.h = row.hpx;
        if (row.hidden) r.hd = 1;
        if (Object.keys(r).length) rowData[i] = r;
      });
    }

    const columnData: Record<number, Record<string, unknown>> = {};
    if (sheet["!cols"]) {
      sheet["!cols"].forEach((col, i) => {
        if (i > maxCol + 50) return;
        const c: Record<string, unknown> = {};
        if (col.wpx) c.w = col.wpx;
        else if (col.wch) c.w = col.wch * 7;
        if (col.hidden) c.hd = 1;
        if (Object.keys(c).length) columnData[i] = c;
      });
    }

    sheets[sheetId] = {
      cellData,
      columnCount: Math.min(Math.max(maxCol + 20, 26), limits.maxSheetCols),
      id: sheetId,
      name: sheetName,
      rowCount: Math.min(Math.max(maxRow + 100, 100), limits.maxSheetRows),
      ...(merges.length ? { mergeData: merges } : {}),
      ...(Object.keys(rowData).length ? { rowData } : {}),
      ...(Object.keys(columnData).length ? { columnData } : {}),
    };

    sheetOrder.push(sheetId);
  }

  if (sheetOrder.length === 0) {
    throw Object.assign(new Error("No visible sheets"), {
      downloadReason: "corrupt-or-unsupported-spreadsheet" as const,
    });
  }

  const securityWarning = warnings.delete("spreadsheet-security-limit");
  if (securityWarning) {
    throw Object.assign(new Error("Cell count exceeded"), {
      downloadReason: "spreadsheet-security-limit" as const,
    });
  }

  return {
    warnings: [...warnings],
    workbookData: {
      id: "workbook-1",
      name: "Workbook",
      sheetOrder,
      sheets,
    },
  };
};
