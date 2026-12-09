/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type UIEvent,
} from "react";
import cn from "clsx";

import { ConversationItem } from "./ConversationItem";
import { useT } from "../../i18n";
import type {
  ConversationDataItem,
  ConversationHistoryRef,
  ConversationHistoryRevealOptions,
  ConversationHistoryProps,
} from "./interface";

const EMPTY_ITEMS: ConversationDataItem[] = [];

function defaultSearchText(record: ConversationDataItem): string {
  const { label, value } = record;
  if (typeof label === "string" || typeof label === "number") {
    return String(label);
  }
  return String(value);
}

export const ConversationHistory = forwardRef<
  ConversationHistoryRef,
  ConversationHistoryProps
>(function ConversationHistory(props, ref) {
  const {
    items,
    dataSource,
    header,
    search,
    value,
    onChange,
    ariaLabel,
    autoRevealActive = false,
    marqueeLabelOnHover = false,
    loadMore,
    virtual,
    className,
    style,
    itemClassName,
    itemStyle,
    itemConfig,
  } = props;
  const sourceItems = items ?? dataSource ?? EMPTY_ITEMS;
  const currentKey = Object.prototype.hasOwnProperty.call(props, "activeKey")
    ? props.activeKey
    : value;
  const onCurrentKeyChange = props.onActiveKeyChange ?? onChange;
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("conversation");

  const t = useT("conversationHistory");
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<string | number, HTMLDivElement>());
  const [loadingMore, setLoadingMore] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [focusedValue, setFocusedValue] = useState<string | number>();

  const handleItemClick = useCallback(
    (val: string | number) => {
      setFocusedValue(val);
      onCurrentKeyChange?.(val);
    },
    [onCurrentKeyChange],
  );

  const trimmedKeyword = keyword.trim();
  const keywordLower = trimmedKeyword.toLowerCase();

  const displayDataSource = useMemo(() => {
    if (!search || search.onSearch) return sourceItems;
    if (!trimmedKeyword) return sourceItems;
    const getText = search.getSearchText ?? defaultSearchText;
    return sourceItems.filter((record) =>
      getText(record).toLowerCase().includes(keywordLower),
    );
  }, [sourceItems, keywordLower, search, trimmedKeyword]);

  const remoteOnSearch = search?.onSearch;
  const remoteDebounceMs = search?.onSearch ? (search.debounceMs ?? 300) : 300;

  useEffect(() => {
    if (!remoteOnSearch) return;
    const handle = window.setTimeout(() => {
      remoteOnSearch(trimmedKeyword);
    }, remoteDebounceMs);
    return () => window.clearTimeout(handle);
  }, [remoteDebounceMs, remoteOnSearch, trimmedKeyword]);

  // --- Infinite scroll ---
  useEffect(() => {
    if (!loadMore?.hasMore) return;

    const sentinel = sentinelRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry?.isIntersecting && !loadingMore && loadMore.hasMore) {
          setLoadingMore(true);
          Promise.resolve(loadMore.onLoadMore()).finally(() => {
            setLoadingMore(false);
          });
        }
      },
      {
        root: scrollRef.current,
        rootMargin: "0px 0px 100px 0px",
      },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loadMore, loadingMore]);

  // --- Virtual list ---
  const [scrollTop, setScrollTop] = useState(0);
  const [containerHeight, setContainerHeight] = useState(0);

  useEffect(() => {
    if (!virtual?.enabled) return;
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerHeight(entry.contentRect.height);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [virtual?.enabled]);

  const handleScroll = useCallback(
    (e: UIEvent<HTMLDivElement>) => {
      if (virtual?.enabled) {
        setScrollTop(e.currentTarget.scrollTop);
      }
    },
    [virtual?.enabled],
  );

  const virtualState = useMemo(() => {
    if (!virtual?.enabled) return null;

    const itemHeight = virtual.itemHeight;
    const overscan = virtual.overscan ?? 5;
    const totalHeight = displayDataSource.length * itemHeight;
    const startIdx = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
    const endIdx = Math.min(
      displayDataSource.length,
      Math.ceil((scrollTop + containerHeight) / itemHeight) + overscan,
    );
    const offsetTop = startIdx * itemHeight;

    return { totalHeight, startIdx, endIdx, offsetTop, itemHeight };
  }, [virtual, scrollTop, containerHeight, displayDataSource.length]);

  const revealItem = useCallback(
    (
      targetValue: string | number,
      options: ConversationHistoryRevealOptions = {},
    ) => {
      const targetIndex = displayDataSource.findIndex(
        (record) => record.value === targetValue,
      );
      if (targetIndex < 0) return false;

      const focusItem = () => {
        const node = itemRefs.current.get(targetValue);
        const viewport = scrollRef.current;
        if (node && viewport) {
          const itemRect = node.getBoundingClientRect();
          const viewportRect = viewport.getBoundingClientRect();
          const top = itemRect.top - viewportRect.top - viewport.clientTop;
          const bottom = top + itemRect.height - viewport.clientHeight;
          const block = options.block ?? "nearest";
          const delta =
            block === "start"
              ? top
              : block === "end"
                ? bottom
                : block === "center"
                  ? (top + bottom) / 2
                  : top < 0
                    ? top
                    : bottom > 0
                      ? bottom
                      : 0;
          if (delta)
            viewport.scrollTo({
              top: viewport.scrollTop + delta,
              behavior: options.behavior ?? "auto",
            });
        }
        if (options.focus) {
          setFocusedValue(targetValue);
          node?.focus({ preventScroll: true });
        }
      };

      if (virtual?.enabled && scrollRef.current) {
        const itemTop = targetIndex * virtual.itemHeight;
        const itemBottom = itemTop + virtual.itemHeight;
        const viewportTop = scrollRef.current.scrollTop;
        const viewportBottom = viewportTop + scrollRef.current.clientHeight;

        if (itemTop < viewportTop || itemBottom > viewportBottom) {
          const nextTop =
            options.block === "center"
              ? Math.max(
                  0,
                  itemTop -
                    (scrollRef.current.clientHeight - virtual.itemHeight) / 2,
                )
              : itemTop;
          scrollRef.current.scrollTo({
            top: nextTop,
            behavior: options.behavior ?? "auto",
          });
        }
        window.requestAnimationFrame(focusItem);
      } else {
        focusItem();
      }

      return true;
    },
    [displayDataSource, virtual],
  );

  useImperativeHandle(
    ref,
    () => ({
      reveal: revealItem,
      focus: (targetValue) =>
        revealItem(targetValue, { block: "nearest", focus: true }),
    }),
    [revealItem],
  );

  useEffect(() => {
    if (!autoRevealActive || currentKey == null) return;
    revealItem(currentKey, { block: "nearest" });
  }, [autoRevealActive, currentKey, revealItem]);

  const focusRecordAt = useCallback(
    (index: number, direction: 1 | -1 = 1) => {
      let nextIndex = Math.max(
        0,
        Math.min(index, displayDataSource.length - 1),
      );
      while (
        displayDataSource[nextIndex]?.disabled &&
        nextIndex >= 0 &&
        nextIndex < displayDataSource.length
      ) {
        nextIndex += direction;
      }
      const record = displayDataSource[nextIndex];
      if (!record || record.disabled) return;

      setFocusedValue(record.value);
      revealItem(record.value, { block: "nearest", focus: true });
    },
    [displayDataSource, revealItem],
  );

  const handleItemKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>, record: ConversationDataItem) => {
      const currentIndex = displayDataSource.findIndex(
        (candidate) => candidate.value === record.value,
      );

      if (event.key === "ArrowDown") {
        event.preventDefault();
        focusRecordAt(currentIndex + 1, 1);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        focusRecordAt(currentIndex - 1, -1);
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        focusRecordAt(0);
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        focusRecordAt(displayDataSource.length - 1, -1);
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        handleItemClick(record.value);
      }
    },
    [displayDataSource, focusRecordAt, handleItemClick],
  );

  const rovingValue =
    focusedValue ??
    currentKey ??
    displayDataSource.find((record) => !record.disabled)?.value;

  const renderItems = () => {
    const items = virtualState
      ? displayDataSource.slice(virtualState.startIdx, virtualState.endIdx)
      : displayDataSource;

    return items.map((record) => {
      const customItemProps = itemConfig?.getItemProps?.(record);
      return (
        <ConversationItem
          key={record.value}
          record={record}
          onClick={handleItemClick}
          onKeyDown={handleItemKeyDown}
          itemRef={(node) => {
            if (node) {
              itemRefs.current.set(record.value, node);
            } else {
              itemRefs.current.delete(record.value);
            }
          }}
          prefix={itemConfig?.prefix}
          statusRender={itemConfig?.status}
          renderContent={
            itemConfig?.slots?.content ?? itemConfig?.renderContent
          }
          marqueeLabelOnHover={marqueeLabelOnHover}
          actions={itemConfig?.actions}
          itemProps={{
            ...customItemProps,
            "aria-disabled": record.disabled || undefined,
            "aria-selected": currentKey === record.value,
            role: "option",
            tabIndex: !record.disabled && rovingValue === record.value ? 0 : -1,
            onFocus: (event) => {
              setFocusedValue(record.value);
              customItemProps?.onFocus?.(event);
            },
          }}
          className={cn(itemClassName, {
            [`${prefixCls}-item-active`]: currentKey === record.value,
          })}
          style={{
            ...itemStyle,
            ...(virtualState
              ? {
                  height: virtualState.itemHeight,
                  boxSizing: "border-box" as const,
                }
              : {}),
          }}
        />
      );
    });
  };

  const isLoading = loadMore?.loading || loadingMore;
  const searchPlaceholder = search?.placeholder ?? t("searchPlaceholder");
  const showRemoteLoading = Boolean(search?.onSearch && search.loading);

  return (
    <div className={cn(prefixCls, className)} style={style}>
      {header && <div className={`${prefixCls}-header`}>{header}</div>}

      {search && (
        <div className={cn(`${prefixCls}-search`, search.className)}>
          <input
            type="search"
            className={cn(`${prefixCls}-search-input`, search.inputClassName)}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            autoComplete="off"
          />
          {showRemoteLoading && (
            <span className={`${prefixCls}-search-loading`} aria-hidden />
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        aria-label={ariaLabel ?? "对话历史"}
        className={cn(`${prefixCls}-list`, {
          [`${prefixCls}-virtual-container`]: virtual?.enabled,
        })}
        onScroll={handleScroll}
        role="listbox"
      >
        {virtualState ? (
          <div
            className={agenticConfig.getPrefixCls(
              "conversation-history-conversation-history-appearance-1",
            )}
            style={{ height: virtualState.totalHeight }}
          >
            <div
              className={agenticConfig.getPrefixCls(
                "conversation-history-conversation-history-appearance-2",
              )}
              style={{ top: virtualState.offsetTop }}
            >
              {renderItems()}
            </div>
          </div>
        ) : (
          renderItems()
        )}

        {loadMore && (
          <div ref={sentinelRef} className={`${prefixCls}-load-more`}>
            {isLoading && (
              <>
                <span className={`${prefixCls}-load-more-spinner`} />
                <span>{loadMore.loadingText ?? t("loadingText")}</span>
              </>
            )}
            {!loadMore.hasMore && !isLoading && loadMore.noMoreText && (
              <span>{loadMore.noMoreText}</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
