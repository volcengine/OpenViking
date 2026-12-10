/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../config-provider";
import type {
  AriaRole,
  CSSProperties,
  Key,
  ReactNode,
  Ref,
  RefCallback,
  RefObject,
} from "react";

import type { VirtualItem } from "@tanstack/react-virtual";

import type {
  MessageListItemClassName,
  MessageListRenderItemParams,
  MessageListShortContentAlign,
  MessageListSlots,
} from "../types/core";
import type { CoreViewportInsets } from "../internal/core-geometry";
import { CoreVirtualRows } from "./core-virtual-rows";

interface CoreListSurfaceProps<TItem, TKey extends Key> {
  active: boolean;
  items: readonly TItem[];
  virtualItems: VirtualItem[];
  getItemKey: (item: TItem, index: number) => TKey;
  getItemRef: (itemKey: TKey) => RefCallback<HTMLDivElement>;
  containerRef: RefCallback<HTMLElement>;
  renderItem: (params: MessageListRenderItemParams<TItem>) => ReactNode;
  itemClassName?: MessageListItemClassName<TItem>;
  shortContentAlign: MessageListShortContentAlign;
  insets: CoreViewportInsets;
  slots?: MessageListSlots;
  emptyState: ReactNode;
  className?: string;
  style?: CSSProperties;
  scrollerClassName?: string;
  scrollerStyle?: CSSProperties;
  role: AriaRole;
  ariaLive: "off" | "assertive" | "polite";
  ariaLabel?: string;
  ariaBusy?: boolean;
  scrollerRef: RefObject<HTMLDivElement | null>;
  headerRef: Ref<HTMLDivElement>;
  footerRef: Ref<HTMLDivElement>;
  stickyHeaderRef: Ref<HTMLDivElement>;
  stickyFooterRef: Ref<HTMLDivElement>;
}

export const hasCoreSlot = (slot: ReactNode) =>
  slot !== null && slot !== undefined;

export const CoreListSurface = <TItem, TKey extends Key>({
  active,
  items,
  virtualItems,
  getItemKey,
  getItemRef,
  containerRef,
  renderItem,
  itemClassName,
  shortContentAlign,
  insets,
  slots,
  emptyState,
  className,
  style,
  scrollerClassName,
  scrollerStyle,
  role,
  ariaLive,
  ariaLabel,
  ariaBusy,
  scrollerRef,
  headerRef,
  footerRef,
  stickyHeaderRef,
  stickyFooterRef,
}: CoreListSurfaceProps<TItem, TKey>) => {
  const agenticConfig = useConfig();
  return (
    <div
      className={[
        className,
        agenticConfig.getPrefixCls(
          "message-list-components-core-list-surface-appearance-1",
        ),
      ]
        .filter(Boolean)
        .join(" ")}
      data-message-list=""
      data-message-list-active={active ? "true" : "false"}
      style={{ ...style }}
    >
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: consumers may provide another labeled ARIA role. */}
      <div
        ref={scrollerRef}
        className={[
          scrollerClassName,
          agenticConfig.getPrefixCls(
            "message-list-components-core-list-surface-appearance-2",
          ),
        ]
          .filter(Boolean)
          .join(" ")}
        role={role}
        aria-busy={ariaBusy}
        aria-live={active ? ariaLive : "off"}
        aria-label={ariaLabel}
        style={{ ...scrollerStyle }}
      >
        <div
          data-message-list-shell=""
          className={agenticConfig.getPrefixCls(
            "message-list-components-core-list-surface-appearance-3",
          )}
          style={{
            justifyContent:
              shortContentAlign === "end" ? "flex-end" : "flex-start",
          }}
        >
          {hasCoreSlot(slots?.header) ? (
            <div ref={headerRef} data-message-list-header="">
              {slots?.header}
            </div>
          ) : null}
          {items.length === 0 ? (
            <div style={{ paddingBlock: `${insets.start}px ${insets.end}px` }}>
              {emptyState}
            </div>
          ) : (
            <CoreVirtualRows
              items={items}
              virtualItems={virtualItems}
              getItemKey={getItemKey}
              getItemRef={getItemRef}
              containerRef={containerRef}
              renderItem={renderItem}
              itemClassName={itemClassName}
              footer={slots?.footer}
              footerInsetEnd={insets.end}
              footerRef={footerRef}
            />
          )}
          {items.length === 0 && hasCoreSlot(slots?.footer) ? (
            <div ref={footerRef} data-message-list-footer="">
              {slots?.footer}
            </div>
          ) : null}
        </div>
      </div>
      {hasCoreSlot(slots?.stickyHeader) ? (
        <div
          ref={stickyHeaderRef}
          data-message-list-sticky-header=""
          className={agenticConfig.getPrefixCls(
            "message-list-components-core-list-surface-appearance-4",
          )}
        >
          {slots?.stickyHeader}
        </div>
      ) : null}
      {hasCoreSlot(slots?.stickyFooter) ? (
        <div
          ref={stickyFooterRef}
          data-message-list-sticky-footer=""
          className={agenticConfig.getPrefixCls(
            "message-list-components-core-list-surface-appearance-5",
          )}
        >
          {slots?.stickyFooter}
        </div>
      ) : null}
    </div>
  );
};
