/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { PreviewReadLimits } from "../types";

/** 预览读取被源字节预算或有界读取要求拒绝，原始 source 仍可用于下载。 */
export class ResourceReadLimitError extends Error {
  readonly downloadReason = "oversized";
  readonly downloadDescription: string;

  constructor(
    readonly code: "size-limit" | "stream-unavailable" = "size-limit",
  ) {
    super(
      code === "stream-unavailable"
        ? "Bounded resource reading is unavailable."
        : "Resource exceeds the preview read limit.",
    );
    this.name = "ResourceReadLimitError";
    this.downloadDescription =
      code === "stream-unavailable"
        ? "This browser cannot safely read this file for preview. Download the original file."
        : "This file exceeds the safe preview read limit. Download the original file.";
  }
}

export const validateReadLimits = (limits: PreviewReadLimits) => {
  const values = [
    limits.maxMainBytes,
    limits.maxResourceBytes,
    limits.maxTotalBytes,
  ];
  for (const value of values) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new RangeError(
        "Preview read limits must be positive safe integers.",
      );
    }
  }
  if (limits.maxMainBytes === undefined) {
    throw new RangeError("maxMainBytes is required.");
  }
};

/** 只计源字节覆盖范围；别名及同一资源的缓存命中不会重复计费。 */
export class ResourceReadBudget {
  #total = 0;
  #charged = new WeakMap<object, number>();

  constructor(private readonly maxTotalBytes = Number.POSITIVE_INFINITY) {}

  assertCanRead(resource: object, byteLength: number) {
    const increment = Math.max(
      0,
      byteLength - (this.#charged.get(resource) ?? 0),
    );
    if (increment > this.maxTotalBytes - this.#total) {
      throw new ResourceReadLimitError();
    }
    return increment;
  }

  charge(resource: object, byteLength: number) {
    const increment = this.assertCanRead(resource, byteLength);
    if (increment === 0) return;
    this.#total += increment;
    this.#charged.set(resource, byteLength);
  }
}
