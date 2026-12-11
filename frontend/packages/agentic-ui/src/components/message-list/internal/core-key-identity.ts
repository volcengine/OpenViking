/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Key } from "react";

import type { VirtualItem } from "@tanstack/react-virtual";

/**
 * React 19's internal Key union can include symbols, while TanStack Virtual
 * intentionally supports only serializable primitive keys.
 */
export const getCoreVirtualizerKey = (key: Key): VirtualItem["key"] => {
  if (typeof key === "symbol") {
    throw new TypeError(
      "MessageList keys must be strings, numbers, or bigints",
    );
  }
  return key;
};

/** Keeps React's stringified keys aligned with the component's typed identity. */
export const getCoreReactKey = (key: Key) => {
  const virtualizerKey = getCoreVirtualizerKey(key);
  const value =
    typeof virtualizerKey === "number" && Object.is(virtualizerKey, -0)
      ? "-0"
      : String(virtualizerKey);
  return `${typeof virtualizerKey}:${value}`;
};
