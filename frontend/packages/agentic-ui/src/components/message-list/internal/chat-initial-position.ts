/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Key } from "react";

import type {
  MessageListPersistedState,
  MessageListStateStore,
} from "../types/core";

interface CaptureChatInitialPositionOptions<TKey extends Key> {
  initialState: MessageListPersistedState<TKey> | undefined;
  listKey: Key;
  stateStore: MessageListStateStore<TKey> | undefined;
}

/**
 * Mirrors the core's one-time persisted-state lookup so the chat layer can
 * tell whether its derived run target was the command that actually settled.
 */
export const captureChatInitialState = <TKey extends Key>({
  initialState,
  listKey,
  stateStore,
}: CaptureChatInitialPositionOptions<TKey>) => {
  if (initialState?.version === 1 && initialState.listKey === listKey) {
    return initialState;
  }
  const storedState = stateStore?.get(listKey);
  return storedState?.version === 1 && storedState.listKey === listKey
    ? storedState
    : undefined;
};

export const canRestoreChatInitialState = <TItem, TKey extends Key>(
  state: MessageListPersistedState<TKey> | undefined,
  items: readonly TItem[],
  getItemKey: (item: TItem, index: number) => TKey,
) => {
  if (!state) {
    return false;
  }
  if (state.atEnd) {
    return true;
  }
  if (!state.anchor) {
    return false;
  }
  return items.some((item, index) =>
    Object.is(getItemKey(item, index), state.anchor?.itemKey),
  );
};
