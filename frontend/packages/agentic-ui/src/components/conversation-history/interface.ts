/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  CSSProperties,
  HTMLAttributes,
  KeyboardEvent,
  ReactNode,
} from "react";

export type ConversationStatus =
  | "idle"
  | "queued"
  | "loading"
  | "running"
  | "waiting_user"
  | "completed"
  | "error"
  | "failed"
  | "cancelled";

export interface ConversationMetadataItem {
  /** Stable key used when rendering or updating the field. */
  key: string;
  /** User-facing field name. */
  label: ReactNode;
  /** Field value supplied by the host application. */
  value: ReactNode;
}

export interface ConversationAction<T> {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onClick?: (record: T) => void;
}

export interface ConversationItemInteractionState {
  /** Pointer is currently over the item. */
  hovered: boolean;
  /** Focus is currently within the item. */
  focused: boolean;
  /** Actions should be exposed for pointer or keyboard interaction. */
  visible: boolean;
}

export interface ConversationDataItem {
  label: ReactNode;
  value: string | number;
  disabled?: boolean;
  status?: ConversationStatus;
  /** Short task state shown by richer history/sidebar renderers. */
  summary?: ReactNode;
  /** ISO timestamp or already-formatted relative time. */
  updatedAt?: string;
  /** Extensible host-provided fields for previews; absent fields stay hidden. */
  metadata?: ConversationMetadataItem[];
  pinned?: boolean;
  archivedAt?: string;
  extra?: Record<string, unknown>;
}

export interface ConversationHistoryRevealOptions {
  behavior?: ScrollBehavior;
  block?: ScrollLogicalPosition;
  focus?: boolean;
}

export interface ConversationHistoryRef {
  /** Reveal an item in the scroll viewport. Returns false when it is absent. */
  reveal: (
    value: string | number,
    options?: ConversationHistoryRevealOptions,
  ) => boolean;
  /** Focus an item and reveal it when necessary. */
  focus: (value: string | number) => boolean;
}

export type ConversationItemDomProps = Omit<
  HTMLAttributes<HTMLDivElement>,
  "children" | "className" | "style" | "onClick"
>;

type ConversationHistorySearchShared = {
  placeholder?: string;
  className?: string;
  inputClassName?: string;
};

/**
 * Without `onSearch`: filter current `items` locally.
 * With `onSearch`: remote search; parent updates `items` after debounced callbacks.
 */
export type ConversationHistorySearchConfig =
  ConversationHistorySearchShared & {
    /**
     * Text used for local matching. Default: string/number `label`, else
     * `String(value)`.
     */
    getSearchText?: (record: ConversationDataItem) => string;
    /** Debounce for `onSearch` (ms). Default: 300 */
    debounceMs?: number;
    /**
     * Invoked with trimmed keyword after debounce. Empty string means cleared
     * search.
     */
    onSearch?: (keyword: string) => void;
    loading?: boolean;
  };

export interface ConversationHistoryProps {
  /** Conversation items. Takes precedence over `dataSource`, including an empty array. */
  items?: ConversationDataItem[];
  /** @deprecated Use `items` instead. */
  dataSource?: ConversationDataItem[];

  header?: ReactNode;

  /** Optional search: local filter or remote fetch via parent */
  search?: ConversationHistorySearchConfig;

  /** Controlled active conversation key. Explicit `undefined` clears the selection. */
  activeKey?: string | number;
  onActiveKeyChange?: (key: string | number) => void;
  /** @deprecated Use `activeKey` instead. */
  value?: string | number;
  /** @deprecated Use `onActiveKeyChange` instead. */
  onChange?: (value: string | number) => void;

  /** Accessible label for the conversation list. */
  ariaLabel?: string;

  /** Reveal the controlled active item whenever `activeKey` changes. */
  autoRevealActive?: boolean;

  /**
   * Animate an overflowing default item label on pointer hover or keyboard
   * focus. Custom `itemConfig.slots.content` output is left unchanged.
   * @default false
   */
  marqueeLabelOnHover?: boolean;

  /** Enable infinite scroll loading */
  loadMore?: {
    onLoadMore: () => Promise<void> | void;
    hasMore: boolean;
    loading?: boolean;
    loadingText?: ReactNode;
    noMoreText?: ReactNode;
  };

  /** Enable virtual list */
  virtual?: {
    enabled: boolean;
    itemHeight: number;
    overscan?: number;
  };

  className?: string;
  style?: CSSProperties;
  itemClassName?: string;
  itemStyle?: CSSProperties;
  itemConfig?: {
    prefix?: (record: ConversationDataItem) => ReactNode;
    status?: (
      status: ConversationDataItem["status"],
      record: ConversationDataItem,
    ) => ReactNode;
    slots?: {
      /** Replaces the item content; returning null intentionally hides it. */
      content?: (record: ConversationDataItem) => ReactNode;
    };
    /** @deprecated Use `slots.content` instead. */
    renderContent?: (record: ConversationDataItem) => ReactNode;
    actions?:
      | ConversationAction<ConversationDataItem>[]
      | ((
          record: ConversationDataItem,
          interaction: ConversationItemInteractionState,
        ) => ReactNode);
    getItemProps?: (record: ConversationDataItem) => ConversationItemDomProps;
  };
}

export interface ConversationItemProps {
  record: ConversationDataItem;
  onClick: (value: string | number) => void;
  onKeyDown?: (
    event: KeyboardEvent<HTMLDivElement>,
    record: ConversationDataItem,
  ) => void;
  itemRef?: (node: HTMLDivElement | null) => void;
  prefix?: (record: ConversationDataItem) => ReactNode;
  statusRender?: (
    status: ConversationDataItem["status"],
    record: ConversationDataItem,
  ) => ReactNode;
  renderContent?: (record: ConversationDataItem) => ReactNode;
  marqueeLabelOnHover?: boolean;
  actions?:
    | ConversationAction<ConversationDataItem>[]
    | ((
        record: ConversationDataItem,
        interaction: ConversationItemInteractionState,
      ) => ReactNode);
  itemProps?: ConversationItemDomProps;

  className?: string;
  style?: CSSProperties;
}
