/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CSSProperties, Key, ReactNode } from "react";

import type {
  MessageListAlignment,
  MessageListScrollBehavior,
  MessageListScrollOptions,
  MessageListScrollResult,
} from "./core";

export type ChatMessageListSideMenuSide = "left" | "right";

export interface ChatMessageListSideMenuItemContext<TItem, TKey extends Key> {
  item: TItem;
  index: number;
  itemKey: TKey;
  isActive: boolean;
  isHovered: boolean;
  isPending: boolean;
}

export interface ChatMessageListSideMenuNavigateSettledArgs<
  TItem,
  TKey extends Key,
> extends ChatMessageListSideMenuItemContext<TItem, TKey> {
  result: MessageListScrollResult;
}

export type ChatMessageListSideMenuMarkerClassName<TItem, TKey extends Key> =
  | string
  | ((
      context: ChatMessageListSideMenuItemContext<TItem, TKey>,
    ) => string | undefined);

export interface ChatMessageListSideMenuRenderProps<TItem, TKey extends Key> {
  active: boolean;
  items: readonly TItem[];
  side: ChatMessageListSideMenuSide;
  activeIndex: number | null;
  activeKey: TKey | null;
  hoveredIndex: number | null;
  hoveredKey: TKey | null;
  pendingIndex: number | null;
  pendingKey: TKey | null;
  getItemContext: (
    key: TKey,
  ) => ChatMessageListSideMenuItemContext<TItem, TKey> | undefined;
  navigateToKey: (
    key: TKey,
    options?: MessageListScrollOptions,
  ) => Promise<MessageListScrollResult>;
  setHoveredKey: (key: TKey | null) => void;
}

export interface ChatMessageListSideMenuOptions<TItem, TKey extends Key> {
  active?: boolean;
  /** Resets uncontrolled navigation state when the surrounding list changes. */
  navigationKey?: Key;
  side?: ChatMessageListSideMenuSide;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  railClassName?: string;
  railStyle?: CSSProperties;
  emptyState?: ReactNode;
  markerClassName?: ChatMessageListSideMenuMarkerClassName<TItem, TKey>;
  getItemLabel?: (
    context: ChatMessageListSideMenuItemContext<TItem, TKey>,
  ) => ReactNode;
  getItemDescription?: (
    context: ChatMessageListSideMenuItemContext<TItem, TKey>,
  ) => ReactNode;
  slots?: {
    preview?: (
      context: ChatMessageListSideMenuItemContext<TItem, TKey>,
    ) => ReactNode;
  };
  render?: (
    props: ChatMessageListSideMenuRenderProps<TItem, TKey>,
  ) => ReactNode;
  scrollAlign?: MessageListAlignment;
  scrollBehavior?: MessageListScrollBehavior;
  overscan?: number;
  activeKey?: TKey | null;
  defaultActiveKey?: TKey | null;
  onActiveKeyChange?: (
    key: TKey | null,
    context?: ChatMessageListSideMenuItemContext<TItem, TKey>,
  ) => void;
  onItemClick?: (
    context: ChatMessageListSideMenuItemContext<TItem, TKey>,
  ) => void;
  onNavigateSettled?: (
    args: ChatMessageListSideMenuNavigateSettledArgs<TItem, TKey>,
  ) => void;
}

export interface ChatMessageListSideMenuProps<TItem, TKey extends Key>
  extends ChatMessageListSideMenuOptions<TItem, TKey> {
  items: readonly TItem[];
  getItemKey: (item: TItem, index: number) => TKey;
  scrollToKey: (
    key: TKey,
    options?: MessageListScrollOptions,
  ) => Promise<MessageListScrollResult>;
}
