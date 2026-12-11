/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Key } from "react";

import type {
  MessageListProps,
  MessageListScrollLocation,
  MessageListScrollOptions,
  MessageListSlots,
} from "./core";

export type SimpleMessageListScrollLocation = Pick<
  MessageListScrollLocation,
  "scrollOffset" | "distanceFromEnd" | "isAtEnd"
>;

export type SimpleMessageListScrollOptions = Omit<
  MessageListScrollOptions,
  "cause"
>;

export interface SimpleMessageListProps<TItem, TKey extends Key>
  extends Pick<
    MessageListProps<TItem, TKey>,
    | "listKey"
    | "items"
    | "getItemKey"
    | "renderItem"
    | "followOutput"
    | "atEndThreshold"
    | "shortContentAlign"
    | "itemClassName"
    | "className"
    | "style"
    | "scrollerClassName"
    | "scrollerStyle"
    | "emptyState"
    | "role"
    | "ariaLive"
    | "ariaLabel"
    | "ariaBusy"
  > {
  slots?: Pick<MessageListSlots, "header" | "footer">;
  onScrollLocationChange?: (location: SimpleMessageListScrollLocation) => void;
}

export interface SimpleMessageListHandle<TKey extends Key> {
  scrollToIndex: (
    index: number | "LAST",
    options?: SimpleMessageListScrollOptions,
  ) => void;
  scrollToKey: (key: TKey, options?: SimpleMessageListScrollOptions) => void;
  scrollToEnd: (
    options?: Pick<SimpleMessageListScrollOptions, "behavior">,
  ) => void;
  getScrollElement: () => HTMLElement | null;
  getItemElement: (key: TKey) => HTMLElement | null;
}
