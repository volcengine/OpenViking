/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Key } from "react";

import type {
  CreateMessageListStateStoreOptions,
  MessageListPersistedState,
  MessageListStateStore,
} from "../types/core";

/** Creates an explicit, bounded in-memory LRU store. No global cache is used. */
export function createMessageListStateStore<TKey extends Key>({
  maxEntries,
}: CreateMessageListStateStoreOptions): MessageListStateStore<TKey> {
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new RangeError("maxEntries must be a positive integer");
  }

  const entries = new Map<Key, MessageListPersistedState<TKey>>();

  return {
    get size() {
      return entries.size;
    },
    get(listKey) {
      return entries.get(listKey);
    },
    set(listKey, state) {
      entries.delete(listKey);
      entries.set(listKey, state);
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value as Key | undefined;
        if (oldestKey === undefined) {
          break;
        }
        entries.delete(oldestKey);
      }
    },
    touch(listKey) {
      const state = entries.get(listKey);
      if (state) {
        entries.delete(listKey);
        entries.set(listKey, state);
      }
    },
    delete: (listKey) => entries.delete(listKey),
    clear: () => entries.clear(),
  };
}
