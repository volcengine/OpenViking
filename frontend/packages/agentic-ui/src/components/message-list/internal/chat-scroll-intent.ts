/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { MessageListScrollOptions } from "../types/core";

/** Compares command meaning instead of the caller's transient options object. */
export const hasSameChatScrollIntent = (
  left: MessageListScrollOptions | undefined,
  right: MessageListScrollOptions | undefined,
) =>
  (left?.align ?? "auto") === (right?.align ?? "auto") &&
  (left?.behavior ?? "auto") === (right?.behavior ?? "auto") &&
  Object.is(left?.offset ?? 0, right?.offset ?? 0) &&
  (left?.cause ?? "imperative") === (right?.cause ?? "imperative");
