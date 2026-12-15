/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import {
  forwardRef,
  useImperativeHandle,
  useRef,
  type ForwardedRef,
  type Key,
  type ReactElement,
  type RefAttributes,
} from "react";
import clsx from "clsx";

import { useConfig } from "../config-provider";
import { useSimpleListScroll } from "./hooks/use-simple-list-scroll";
import { getCoreReactKey } from "./internal/core-key-identity";
import type { MessageListRenderItemParams } from "./types/core";
import type {
  SimpleMessageListHandle,
  SimpleMessageListProps,
} from "./types/simple";

function SimpleMessageListRuntime<TItem, TKey extends Key>({
  forwardedRef,
  ...props
}: SimpleMessageListProps<TItem, TKey> & {
  forwardedRef: ForwardedRef<SimpleMessageListHandle<TKey>>;
}) {
  const {
    items,
    getItemKey,
    renderItem,
    shortContentAlign = "end",
    slots,
    itemClassName,
    className,
    style,
    scrollerClassName,
    scrollerStyle,
    emptyState = null,
    role = "log",
    ariaLive = "polite",
    ariaLabel,
    ariaBusy,
  } = props;
  const prefixCls = useConfig().getPrefixCls("message-list-simple");
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const itemElements = useRef(new Map<TKey, HTMLDivElement>());
  const handle = useSimpleListScroll({
    props,
    scrollerRef,
    contentRef,
    itemElements,
  });
  useImperativeHandle(forwardedRef, () => handle, [handle]);

  return (
    <div
      className={clsx(prefixCls, className)}
      style={style}
      data-message-list=""
      data-message-list-simple=""
    >
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: consumers may provide another labeled ARIA role. */}
      <div
        ref={scrollerRef}
        className={clsx(`${prefixCls}-scroller`, scrollerClassName)}
        style={scrollerStyle}
        role={role}
        aria-live={ariaLive}
        aria-label={ariaLabel}
        aria-busy={ariaBusy}
        data-message-list-scroller=""
      >
        <div
          ref={contentRef}
          className={`${prefixCls}-content`}
          data-message-list-shell=""
          style={{
            justifyContent:
              shortContentAlign === "end" ? "flex-end" : "flex-start",
          }}
        >
          {slots?.header != null ? (
            <div data-message-list-header="">{slots.header}</div>
          ) : null}
          <div className={`${prefixCls}-rows`} data-message-list-container="">
            {items.length === 0
              ? emptyState
              : items.map((item, index) => {
                  const itemKey = getItemKey(item, index);
                  const params: MessageListRenderItemParams<TItem> = {
                    item,
                    index,
                    previousItem: index > 0 ? items[index - 1] : null,
                    nextItem:
                      index + 1 < items.length ? items[index + 1] : null,
                    isFirstItem: index === 0,
                    isLastItem: index === items.length - 1,
                  };
                  return (
                    <div
                      key={getCoreReactKey(itemKey)}
                      ref={(element) => {
                        if (element) itemElements.current.set(itemKey, element);
                        else itemElements.current.delete(itemKey);
                      }}
                      className={clsx(
                        `${prefixCls}-item`,
                        typeof itemClassName === "function"
                          ? itemClassName(params)
                          : itemClassName,
                      )}
                      data-index={index}
                      data-message-list-item=""
                      data-message-list-key={String(itemKey)}
                    >
                      {renderItem(params)}
                    </div>
                  );
                })}
          </div>
          {slots?.footer != null ? (
            <div data-message-list-footer="">{slots.footer}</div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function SimpleMessageListWithRef<TItem, TKey extends Key>(
  props: SimpleMessageListProps<TItem, TKey>,
  ref: ForwardedRef<SimpleMessageListHandle<TKey>>,
) {
  return (
    <SimpleMessageListRuntime
      key={getCoreReactKey(props.listKey)}
      {...props}
      forwardedRef={ref}
    />
  );
}

/** Controlled message list that keeps every row mounted in normal document flow. */
export const SimpleMessageList = forwardRef(SimpleMessageListWithRef) as <
  TItem,
  TKey extends Key,
>(
  props: SimpleMessageListProps<TItem, TKey> &
    RefAttributes<SimpleMessageListHandle<TKey>>,
) => ReactElement;
