/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { PreparedTable } from "../../core/types";
import type { SpreadsheetDownloadReason } from "./xlsxPreflight";

/** Table 选区；坐标从零开始且包含终点，仅保留对应类型需要的维度。 */
export type TableSelectionRange =
  | {
      /** 普通矩形区域。 */
      rangeType: "normal";
      c1: number;
      c2: number;
      r1: number;
      r2: number;
    }
  | {
      /** 整行选区，包含这些行的所有列。 */
      rangeType: "row";
      r1: number;
      r2: number;
    }
  | {
      /** 整列选区，包含这些列的所有行。 */
      rangeType: "column";
      c1: number;
      c2: number;
    }
  | {
      /** 全表选区，不携带坐标。 */
      rangeType: "all";
    };

/** Table Adapter 上报的当前工作表全部选区。 */
export interface TableSelectionPayload {
  /** 当前工作表的全部选区，按 Univer 返回顺序排列；单选时只有一项。 */
  ranges: TableSelectionRange[];
  /** 工作表稳定 ID。 */
  sheetId: string;
  /** 工作表展示名称。 */
  sheetName: string;
  /** payload 判别字段。 */
  type: "table-ranges";
}

export const XLSX_WORKER_PROTOCOL_VERSION = 1;

export interface XlsxWorkerRequest {
  buffer: ArrayBuffer;
  taskId: number;
  version: typeof XLSX_WORKER_PROTOCOL_VERSION;
}

export type XlsxWorkerMessage =
  | {
      type: "ready";
      version: typeof XLSX_WORKER_PROTOCOL_VERSION;
    }
  | {
      result: PreparedTable;
      taskId: number;
      type: "success";
      version: typeof XLSX_WORKER_PROTOCOL_VERSION;
    }
  | {
      downloadReason: SpreadsheetDownloadReason;
      message: string;
      taskId: number;
      type: "error";
      version: typeof XLSX_WORKER_PROTOCOL_VERSION;
    };
