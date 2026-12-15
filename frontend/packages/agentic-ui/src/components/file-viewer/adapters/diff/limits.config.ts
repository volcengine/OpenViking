/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export const DIFF_LIMITS = {
  files: 2_000,
  hunks: 10_000,
  physicalLines: 150_000,
  bodyLines: 100_000,
  highlightUnits: 64 * 1024,
  intralineUnits: 16 * 1024,
  intralineLines: 100,
  refineUnits: 4 * 1024,
  editLength: 1_024,
  timeoutMs: 8,
  taskBudgetMs: 32,
  initialRows: 2_000,
  // 纯文本也会触发布局；单行超过此长度时直接下载，不把它交给 DOM。
  displayLineUnits: 64 * 1024,
  searchResults: 5_000,
} as const;

export class DiffLimitError extends Error {
  readonly downloadReason = "oversized" as const;
  constructor() {
    super("Patch exceeds the diff preview limit");
    this.name = "DiffLimitError";
  }
}
