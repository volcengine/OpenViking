/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../config-provider";
import type { Key, ReactNode, Ref, RefCallback } from "react";

import type { VirtualItem } from "@tanstack/react-virtual";

import type {
  MessageListItemClassName,
  MessageListRenderItemParams,
} from "../types/core";
import { getCoreReactKey } from "../internal/core-key-identity";

interface CoreVirtualRowsProps<TItem, TKey extends Key> {
  items: readonly TItem[];
  virtualItems: VirtualItem[];
  getItemKey: (item: TItem, index: number) => TKey;
  getItemRef: (itemKey: TKey) => RefCallback<HTMLDivElement>;
  containerRef: RefCallback<HTMLElement>;
  renderItem: (params: MessageListRenderItemParams<TItem>) => ReactNode;
  itemClassName?: MessageListItemClassName<TItem>;
  footer?: ReactNode;
  footerInsetEnd: number;
  footerRef: Ref<HTMLDivElement>;
}

export const CoreVirtualRows = <TItem, TKey extends Key>({
  items,
  virtualItems,
  getItemKey,
  getItemRef,
  containerRef,
  renderItem,
  itemClassName,
  footer,
  footerInsetEnd,
  footerRef,
}: CoreVirtualRowsProps<TItem, TKey>) => {
  const agenticConfig = useConfig();
  return (
    <div
      ref={containerRef}
      data-message-list-container=""
      className={agenticConfig.getPrefixCls(
        "message-list-components-core-virtual-rows-appearance-1",
      )}
    >
      {virtualItems.map((virtualItem) => {
        const index = virtualItem.index;
        if (index < 0 || index >= items.length) {
          return null;
        }
        const item = items[index];
        const itemKey = getItemKey(item, index);
        const renderParams: MessageListRenderItemParams<TItem> = {
          item,
          index,
          previousItem: index > 0 ? items[index - 1] : null,
          nextItem: index + 1 < items.length ? items[index + 1] : null,
          isFirstItem: index === 0,
          isLastItem: index === items.length - 1,
        };
        const resolvedClassName =
          typeof itemClassName === "function"
            ? itemClassName(renderParams)
            : itemClassName;

        return (
          <div
            key={getCoreReactKey(virtualItem.key)}
            ref={getItemRef(itemKey)}
            className={[
              resolvedClassName,
              agenticConfig.getPrefixCls(
                "message-list-components-core-virtual-rows-appearance-2",
              ),
            ]
              .filter(Boolean)
              .join(" ")}
            data-index={index}
            data-message-list-item=""
            data-message-list-key={String(itemKey)}
          >
            {renderItem(renderParams)}
          </div>
        );
      })}
      {footer !== null && footer !== undefined ? (
        <div
          ref={footerRef}
          data-message-list-footer=""
          className={agenticConfig.getPrefixCls(
            "message-list-components-core-virtual-rows-appearance-3",
          )}
          style={{ bottom: footerInsetEnd }}
        >
          {footer}
        </div>
      ) : null}
    </div>
  );
};
