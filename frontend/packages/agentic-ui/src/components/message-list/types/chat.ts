/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Key, ReactNode } from "react";

import type {
  MessageListHandle,
  MessageListItemClassName,
  MessageListProps,
  MessageListScrollBehavior,
  MessageListScrollLocation,
  MessageListScrollOptions,
  MessageListScrollResult,
} from "./core";
import type { ChatMessageListSideMenuOptions } from "./side-menu";

export type ChatMessageListRunStatus =
  | "running"
  | "complete"
  | "error"
  | "cancelled";

export interface ChatMessageListRun<TKey extends Key> {
  runKey: Key;
  status: ChatMessageListRunStatus;
  anchorItemKey: TKey;
}

export interface ChatMessageListTurnAnchorOptions {
  mode?: "top" | "bottom";
  offset?: number;
  behavior?: MessageListScrollBehavior;
  clamp?:
    | false
    | {
        tallerThan?: number;
        visibleHeight?: number;
      };
}

export type ChatMessageListPaginationDirection = "before" | "after";

export interface ChatMessageListPaginationLoadContext<TKey extends Key> {
  direction: ChatMessageListPaginationDirection;
  listKey: Key;
  boundaryKey: TKey;
  signal: AbortSignal;
}

export interface ChatMessageListPaginationEdge<TKey extends Key> {
  hasMore: boolean;
  isLoading?: boolean;
  threshold?: number;
  /** Replaces the built-in pagination indicator; pass `null` to hide it. */
  loadingState?: ReactNode;
  onLoad: (
    context: ChatMessageListPaginationLoadContext<TKey>,
  ) => void | PromiseLike<void>;
}

export interface ChatMessageListPaginationOptions<TKey extends Key> {
  before?: ChatMessageListPaginationEdge<TKey>;
  after?: ChatMessageListPaginationEdge<TKey>;
  onError?: (
    error: unknown,
    context: Omit<ChatMessageListPaginationLoadContext<TKey>, "signal">,
  ) => void;
}

export interface ChatMessageListMissingKeyContext<TKey extends Key> {
  key: TKey;
  listKey: Key;
  firstKey: TKey | undefined;
  lastKey: TKey | undefined;
  signal: AbortSignal;
}

export interface ChatMessageListMissingKeyResolver<TKey extends Key> {
  timeoutMs?: number;
  resolve: (
    context: ChatMessageListMissingKeyContext<TKey>,
  ) => boolean | PromiseLike<boolean>;
}

export interface ChatMessageListScrollToLatestRenderProps {
  visible: boolean;
  onClick: () => void;
  pending: boolean;
  location: MessageListScrollLocation | undefined;
}

export interface ChatMessageListScrollToLatestButtonOptions {
  threshold?: number;
  behavior?: MessageListScrollBehavior;
  render?: (props: ChatMessageListScrollToLatestRenderProps) => ReactNode;
}

export interface ChatMessageListHandle<TKey extends Key>
  extends Omit<MessageListHandle<TKey>, "scrollToKey"> {
  scrollToKey: (
    key: TKey,
    options?: MessageListScrollOptions,
  ) => Promise<MessageListScrollResult>;
}

export interface ChatMessageListProps<TItem, TKey extends Key>
  extends Omit<
    MessageListProps<TItem, TKey>,
    "ariaBusy" | "emptyState" | "estimateItemSize" | "itemClassName"
  > {
  estimateItemSize?: (item: TItem, index: number) => number;
  pagination?: ChatMessageListPaginationOptions<TKey>;
  initialLoading?: boolean;
  initialLoadingState?: ReactNode;
  emptyState?: ReactNode;
  run?: ChatMessageListRun<TKey> | null;
  turnAnchor?: false | ChatMessageListTurnAnchorOptions;
  missingKeyResolver?: ChatMessageListMissingKeyResolver<TKey>;
  scrollToLatestButton?: false | ChatMessageListScrollToLatestButtonOptions;
  sideMenu?: false | true | ChatMessageListSideMenuOptions<TItem, TKey>;
  itemClassName?: MessageListItemClassName<TItem>;
  ariaBusy?: boolean;
}
