/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** CSV、TSV 与 XLSX 解析及渲染的资源上限。 */
export interface TableRuntimeLimits {
  /** 允许展示的最大工作表数量。 */
  maxVisibleSheets: number;
  /** 单个工作表允许的最大行数。 */
  maxSheetRows: number;
  /** 单个工作表允许的最大列数。 */
  maxSheetCols: number;
  /** 工作簿允许的最大单元格总数。 */
  maxCells: number;
  /** 单个单元格文本允许的最大字节数。 */
  maxCellTextBytes: number;
  /** XLSX 共享字符串表允许的最大字节数。 */
  maxSharedStringBytes: number;
  /** 工作簿允许的最大合并区域数。 */
  maxMerges: number;
  /** 转换后工作簿数据允许的最大字节数。 */
  maxWorkbookDataBytes: number;
  /** ZIP 中允许的最大条目数。 */
  zipMaxEntries: number;
  /** 单个 ZIP 条目允许的最大解压字节数。 */
  zipMaxEntryBytes: number;
  /** 全部 ZIP 条目允许的最大解压字节数。 */
  zipMaxTotalBytes: number;
  /** 压缩包允许的最大解压缩比例。 */
  zipMaxCompressionRatio: number;
  /** Worker 解析任务允许的最长毫秒数。 */
  workerTimeoutMs: number;
}

export const TABLE_RUNTIME_LIMITS = {
  maxVisibleSheets: 100,
  maxSheetRows: 200_000,
  maxSheetCols: 2000,
  maxCells: 2_000_000,
  maxCellTextBytes: 1024 * 1024,
  maxSharedStringBytes: 64 * 1024 * 1024,
  maxMerges: 50_000,
  maxWorkbookDataBytes: 128 * 1024 * 1024,
  zipMaxEntries: 10_000,
  zipMaxEntryBytes: 64 * 1024 * 1024,
  zipMaxTotalBytes: 256 * 1024 * 1024,
  zipMaxCompressionRatio: 100,
  workerTimeoutMs: 30_000,
} satisfies TableRuntimeLimits;
