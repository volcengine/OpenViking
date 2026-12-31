/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { AriaRole, CSSProperties, Key, ReactNode } from "react";

export type MessageListAlignment = "start" | "center" | "end" | "auto";

export type MessageListScrollBehavior = "auto" | "smooth" | "instant";

export type MessageListFollowOutput = false | "auto" | "smooth" | "instant";

export type MessageListShortContentAlign = "start" | "end";

export type MessageListScrollCancelReason =
  | "superseded"
  | "user-input"
  | "manual"
  | "inactive"
  | "list-change"
  | "unmount";

export type MessageListScrollResult =
  | { status: "settled" | "not-found" | "timeout" }
  | { status: "failed"; error: unknown }
  | { status: "cancelled"; reason: MessageListScrollCancelReason };

export interface MessageListScrollOptions {
  align?: MessageListAlignment;
  behavior?: MessageListScrollBehavior;
  /** Positive values inset the item from the selected viewport edge. */
  offset?: number;
  /** Advanced ownership hint used by higher-level list orchestration. */
  cause?: MessageListCommandCause;
}

export interface MessageListOffsetScrollOptions {
  behavior?: MessageListScrollBehavior;
  /** Advanced ownership hint used by higher-level list orchestration. */
  cause?: MessageListCommandCause;
}

export type MessageListTarget<TKey extends Key> =
  | {
      kind: "index";
      index: number | "LAST";
      options?: MessageListScrollOptions;
    }
  | {
      kind: "key";
      key: TKey;
      options?: MessageListScrollOptions;
    }
  | {
      kind: "end";
      behavior?: MessageListScrollBehavior;
    };

export type MessageListScrollPhase = "idle" | "scrolling" | "settling";
export type MessageListScrollOwner = "none" | "user" | "command" | "automatic";
export type MessageListScrollCause =
  | "user-input"
  | "imperative"
  | "initial-target"
  | "restore"
  | "turn-anchor"
  | "follow-output"
  | "layout-adjustment"
  | null;
export type MessageListCommandCause = Exclude<
  MessageListScrollCause,
  "user-input" | null
>;
export type MessageListScrollDirection = "toward-start" | "toward-end" | null;

export interface MessageListScrollActivity {
  phase: MessageListScrollPhase;
  owner: MessageListScrollOwner;
  cause: MessageListScrollCause;
  direction: MessageListScrollDirection;
}

export interface MessageListScrollLocation {
  scrollOffset: number;
  distanceFromEnd: number;
  isAtEnd: boolean;
  firstVisibleIndex?: number;
  lastVisibleIndex?: number;
  isScrolling: boolean;
  viewportStartInset: number;
  viewportEndInset: number;
  effectiveViewportHeight: number;
  activity: MessageListScrollActivity;
}

export interface MessageListViewportSnapshot<TKey extends Key> {
  itemKey: TKey;
  itemIndex: number;
  /** Item top relative to the effective (inset-aware) viewport start. */
  viewportOffset: number;
  atEnd: boolean;
  scrollOffset: number;
  distanceFromEnd: number;
}

export interface MessageListPersistedMeasurement<TKey extends Key> {
  itemKey: TKey;
  size: number;
}

export interface MessageListPersistedState<TKey extends Key> {
  version: 1;
  listKey: Key;
  layoutKey?: Key;
  scrollOffset: number;
  atEnd: boolean;
  anchor?: {
    itemKey: TKey;
    viewportOffset: number;
  };
  measurements: readonly MessageListPersistedMeasurement<TKey>[];
}

export interface MessageListStateStore<TKey extends Key> {
  readonly size: number;
  /** Must be a side-effect-free read because the list calls it during render. */
  get: (listKey: Key) => MessageListPersistedState<TKey> | undefined;
  set: (listKey: Key, state: MessageListPersistedState<TKey>) => void;
  /** Optional commit-phase recency update for bounded LRU implementations. */
  touch?: (listKey: Key) => void;
  delete: (listKey: Key) => boolean;
  clear: () => void;
}

export interface CreateMessageListStateStoreOptions {
  maxEntries: number;
}

export interface MessageListViewportInsets {
  start?: number;
  end?: number;
}

export interface MessageListSlots {
  header?: ReactNode;
  footer?: ReactNode;
  stickyHeader?: ReactNode;
  stickyFooter?: ReactNode;
}

export interface MessageListRenderItemParams<TItem> {
  item: TItem;
  index: number;
  previousItem: TItem | null;
  nextItem: TItem | null;
  isFirstItem: boolean;
  isLastItem: boolean;
}

export type MessageListItemClassName<TItem> =
  | string
  | ((params: MessageListRenderItemParams<TItem>) => string | undefined);

export interface MessageListProps<TItem, TKey extends Key> {
  listKey: Key;
  /** Invalidates size measurements while still allowing key-anchor restore. */
  layoutKey?: Key;
  items: readonly TItem[];
  getItemKey: (item: TItem, index: number) => TKey;
  estimateItemSize: (item: TItem, index: number) => number;
  renderItem: (params: MessageListRenderItemParams<TItem>) => ReactNode;
  active?: boolean;
  followOutput?: MessageListFollowOutput;
  atEndThreshold?: number;
  overscan?: number;
  initialTarget?: MessageListTarget<TKey>;
  initialState?: MessageListPersistedState<TKey>;
  stateStore?: MessageListStateStore<TKey>;
  shortContentAlign?: MessageListShortContentAlign;
  viewportInsets?: MessageListViewportInsets;
  slots?: MessageListSlots;
  itemClassName?: MessageListItemClassName<TItem>;
  className?: string;
  style?: CSSProperties;
  scrollerClassName?: string;
  scrollerStyle?: CSSProperties;
  emptyState?: ReactNode;
  role?: AriaRole;
  ariaLive?: "off" | "assertive" | "polite";
  ariaLabel?: string;
  ariaBusy?: boolean;
  onInitialTargetSettled?: (result: MessageListScrollResult) => void;
  onScrollLocationChange?: (location: MessageListScrollLocation) => void;
  onViewportSnapshotChange?: (
    snapshot: MessageListViewportSnapshot<TKey> | undefined,
  ) => void;
  onPersistedStateChange?: (state: MessageListPersistedState<TKey>) => void;
}

export interface MessageListHandle<TKey extends Key> {
  cancelScroll: () => void;
  scrollToIndex: (
    index: number | "LAST",
    options?: MessageListScrollOptions,
  ) => Promise<MessageListScrollResult>;
  scrollToKey: (
    key: TKey,
    options?: MessageListScrollOptions,
  ) => Promise<MessageListScrollResult>;
  scrollToEnd: (
    options?: MessageListOffsetScrollOptions,
  ) => Promise<MessageListScrollResult>;
  scrollToOffset: (
    offset: number,
    options?: MessageListOffsetScrollOptions,
  ) => Promise<MessageListScrollResult>;
  scrollBy: (
    delta: number,
    options?: MessageListOffsetScrollOptions,
  ) => Promise<MessageListScrollResult>;
  measure: () => void;
  getScrollElement: () => HTMLElement | null;
  getItemElement: (key: TKey) => HTMLElement | null;
  getScrollLocation: () => MessageListScrollLocation;
  captureViewportSnapshot: () => MessageListViewportSnapshot<TKey> | undefined;
  captureState: () => MessageListPersistedState<TKey>;
}
