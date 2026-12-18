/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useLayoutEffect, useState, type Key } from "react";

import { resolveCoreInitialState } from "../internal/core-persistence";
import type {
  MessageListPersistedState,
  MessageListStateStore,
} from "../types/core";

/** Keeps state-store reads render-pure and applies LRU recency only on commit. */
export const useCoreRestoredState = <TKey extends Key>(
  listKey: Key,
  initialState: MessageListPersistedState<TKey> | undefined,
  stateStore: MessageListStateStore<TKey> | undefined,
) => {
  const [restoredState] = useState(() =>
    resolveCoreInitialState(listKey, initialState, stateStore),
  );

  useLayoutEffect(() => {
    stateStore?.touch?.(listKey);
  }, [listKey, stateStore]);

  return restoredState;
};
