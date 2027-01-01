/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type Key,
  type KeyboardEvent,
} from "react";

import { useVirtualizer } from "@tanstack/react-virtual";
import { clsx } from "clsx";

import { useT } from "../../../../i18n";

import { useCommittedCallback } from "../../hooks/use-committed-callback";
import {
  getCoreReactKey,
  getCoreVirtualizerKey,
} from "../../internal/core-key-identity";
import type {
  ChatMessageListSideMenuOptions,
  ChatMessageListSideMenuRenderProps,
} from "../../types/side-menu";

const DEFAULT_OVERSCAN = 12;
const MARKER_HEIGHT = 8;
const MARKER_GAP = 3;
const PREVIEW_PADDING = 8;
const PAGE_STEP = 10;

interface DefaultSideMenuProps<TItem, TKey extends Key>
  extends Pick<
    ChatMessageListSideMenuOptions<TItem, TKey>,
    | "ariaLabel"
    | "className"
    | "emptyState"
    | "getItemDescription"
    | "getItemLabel"
    | "markerClassName"
    | "navigationKey"
    | "overscan"
    | "railClassName"
    | "railStyle"
    | "slots"
    | "style"
  > {
  controller: ChatMessageListSideMenuRenderProps<TItem, TKey>;
  getItemKey: (item: TItem, index: number) => TKey;
}

const proximity = (index: number, hovered: number | null) => {
  if (hovered === null) {
    return undefined;
  }
  const distance = Math.abs(index - hovered);
  return distance <= 2 ? String(distance) : undefined;
};

export function DefaultSideMenu<TItem, TKey extends Key>({
  ariaLabel,
  className,
  controller,
  emptyState,
  getItemDescription,
  getItemKey,
  getItemLabel,
  markerClassName,
  navigationKey,
  overscan = DEFAULT_OVERSCAN,
  railClassName,
  railStyle,
  slots,
  style,
}: DefaultSideMenuProps<TItem, TKey>) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("message-list");

  const t = useT("messageList");
  const previewId = useId();
  const railRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const markerRefs = useRef(new Map<TKey, HTMLButtonElement>());
  const pendingFocusRef = useRef<TKey | null>(null);
  const previousActiveKeyRef = useRef<TKey | null>(controller.activeKey);
  const [focusKey, setFocusKey] = useState<TKey | null>(controller.activeKey);
  const [previewTop, setPreviewTop] = useState<number | null>(null);
  const [emptyHovered, setEmptyHovered] = useState(false);
  const {
    active,
    activeIndex,
    activeKey,
    hoveredIndex,
    hoveredKey,
    items,
    side,
  } = controller;

  const itemKeyAt = useCallback(
    (index: number): TKey =>
      index >= 0 && index < items.length
        ? getItemKey(items[index], index)
        : (index as TKey),
    [getItemKey, items],
  );
  const getVirtualItemKey = useCallback(
    (index: number) => getCoreVirtualizerKey(itemKeyAt(index)),
    [itemKeyAt],
  );
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLButtonElement>({
    count: items.length,
    estimateSize: () => MARKER_HEIGHT,
    gap: MARKER_GAP,
    getItemKey: getVirtualItemKey,
    getScrollElement: () => railRef.current,
    initialOffset: Math.max(
      (activeIndex ?? 0) * (MARKER_HEIGHT + MARKER_GAP) - 160,
      0,
    ),
    overscan,
    useFlushSync: false,
  });
  const virtualMarkers = virtualizer.getVirtualItems();
  const firstRenderedIndex = virtualMarkers.at(0)?.index;
  const lastRenderedIndex = virtualMarkers.at(-1)?.index;

  const hidePreview = useCommittedCallback(() => {
    controller.setHoveredKey(null);
    setPreviewTop(null);
    setEmptyHovered(false);
  });

  const refreshPreviewPosition = useCommittedCallback(() => {
    if (hoveredKey === null || hoveredIndex === null) {
      setPreviewTop(null);
      return;
    }
    const marker = markerRefs.current.get(hoveredKey);
    const navigator = marker?.closest<HTMLElement>(
      "[data-chat-message-list-side-menu]",
    );
    if (!marker || !navigator) {
      return;
    }
    const markerRect = marker.getBoundingClientRect();
    const navigatorRect = navigator.getBoundingClientRect();
    const markerCenter =
      markerRect.top - navigatorRect.top + markerRect.height / 2;
    const previewHeight =
      previewRef.current?.getBoundingClientRect().height ?? 0;
    if (previewHeight === 0) {
      setPreviewTop(markerCenter);
      return;
    }
    const minimum = previewHeight / 2 + PREVIEW_PADDING;
    const maximum = navigatorRect.height - previewHeight / 2 - PREVIEW_PADDING;
    setPreviewTop(
      maximum < minimum
        ? navigatorRect.height / 2
        : Math.min(Math.max(markerCenter, minimum), maximum),
    );
  });

  const showPreview = useCommittedCallback(
    (key: TKey, marker: HTMLButtonElement) => {
      const navigator = marker.closest<HTMLElement>(
        "[data-chat-message-list-side-menu]",
      );
      const markerRect = marker.getBoundingClientRect();
      const navigatorRect = navigator?.getBoundingClientRect();
      setEmptyHovered(false);
      controller.setHoveredKey(key);
      setPreviewTop(
        navigatorRect
          ? markerRect.top - navigatorRect.top + markerRect.height / 2
          : marker.offsetTop + marker.offsetHeight / 2,
      );
    },
  );

  const focusIndex = useCommittedCallback((index: number) => {
    const bounded = Math.min(Math.max(index, 0), items.length - 1);
    if (bounded < 0) {
      return;
    }
    const key = itemKeyAt(bounded);
    pendingFocusRef.current = key;
    setFocusKey(key);
    controller.setHoveredKey(key);
    virtualizer.scrollToIndex(bounded, { align: "auto" });
  });

  const handleMarkerKeyDown = useCommittedCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number, key: TKey) => {
      let nextIndex: number | undefined;
      switch (event.key) {
        case "ArrowUp":
        case "ArrowLeft":
          nextIndex = index - 1;
          break;
        case "ArrowDown":
        case "ArrowRight":
          nextIndex = index + 1;
          break;
        case "Home":
          nextIndex = 0;
          break;
        case "End":
          nextIndex = items.length - 1;
          break;
        case "PageUp":
          nextIndex = index - PAGE_STEP;
          break;
        case "PageDown":
          nextIndex = index + PAGE_STEP;
          break;
        case "Enter":
        case " ":
          event.preventDefault();
          hidePreview();
          void controller.navigateToKey(key);
          return;
        default:
          return;
      }
      event.preventDefault();
      focusIndex(nextIndex);
    },
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: a navigation identity change must recenter even when the active index is unchanged.
  useLayoutEffect(() => {
    if (activeIndex !== null) {
      virtualizer.scrollToIndex(activeIndex, { align: "auto" });
    }
  }, [activeIndex, navigationKey, virtualizer]);

  useLayoutEffect(() => {
    if (Object.is(previousActiveKeyRef.current, activeKey)) {
      return;
    }
    previousActiveKeyRef.current = activeKey;
    // External/controlled selection moves the next Tab stop. Keyboard preview
    // updates focusKey directly without changing activeKey, so it is preserved.
    setFocusKey(activeKey);
  }, [activeKey]);

  useLayoutEffect(() => {
    if (firstRenderedIndex === undefined || lastRenderedIndex === undefined) {
      return;
    }
    const focusedIndex =
      focusKey === null
        ? undefined
        : controller.getItemContext(focusKey)?.index;
    if (
      focusedIndex !== undefined &&
      focusedIndex >= firstRenderedIndex &&
      focusedIndex <= lastRenderedIndex
    ) {
      return;
    }
    const nearestRendered =
      focusedIndex === undefined
        ? firstRenderedIndex
        : Math.min(
            Math.max(focusedIndex, firstRenderedIndex),
            lastRenderedIndex,
          );
    setFocusKey(itemKeyAt(nearestRendered));
  }, [controller, firstRenderedIndex, focusKey, itemKeyAt, lastRenderedIndex]);

  useLayoutEffect(() => {
    if (focusKey !== null && !controller.getItemContext(focusKey)) {
      setFocusKey(activeKey ?? (items.length > 0 ? itemKeyAt(0) : null));
    }
  }, [activeKey, controller, focusKey, itemKeyAt, items.length]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: focusKey schedules DOM focus, while rendered bounds retry after virtual scrolling mounts the target marker.
  useLayoutEffect(() => {
    if (firstRenderedIndex === undefined || lastRenderedIndex === undefined) {
      return;
    }
    const key = pendingFocusRef.current;
    const marker = key === null ? undefined : markerRefs.current.get(key);
    if (marker && key !== null) {
      pendingFocusRef.current = null;
      marker.focus();
      showPreview(key, marker);
    }
    refreshPreviewPosition();
  }, [
    firstRenderedIndex,
    focusKey,
    lastRenderedIndex,
    refreshPreviewPosition,
    showPreview,
  ]);

  useLayoutEffect(() => {
    const preview = previewRef.current;
    if (
      hoveredKey === null ||
      !preview ||
      typeof ResizeObserver === "undefined"
    ) {
      return;
    }
    const observer = new ResizeObserver(refreshPreviewPosition);
    observer.observe(preview);
    return () => observer.disconnect();
  }, [hoveredKey, refreshPreviewPosition]);

  if (items.length === 0) {
    return (
      <nav
        aria-disabled={!active || undefined}
        aria-label={ariaLabel ?? t("aria.messageNavigation")}
        className={clsx(
          `${prefixCls}-chat-message-list-side-menu-navigator`,
          className,
        )}
        data-chat-message-list-side-menu=""
        data-side={side}
        style={style}
      >
        <div
          className={clsx(
            `${prefixCls}-chat-message-list-side-menu-rail`,
            railClassName,
          )}
          data-chat-message-list-side-menu-rail=""
          onMouseLeave={hidePreview}
          style={railStyle}
        >
          {emptyState == null ? (
            <span
              aria-hidden="true"
              className={clsx(
                `${prefixCls}-chat-message-list-side-menu-marker`,
                `${prefixCls}-chat-message-list-side-menu-empty-marker`,
              )}
              data-chat-message-list-side-menu-marker=""
            >
              <span aria-hidden="true" />
            </span>
          ) : (
            <button
              aria-describedby={emptyHovered ? previewId : undefined}
              aria-label={t("aria.noMessages")}
              className={clsx(
                `${prefixCls}-chat-message-list-side-menu-marker`,
                `${prefixCls}-chat-message-list-side-menu-empty-marker`,
              )}
              data-chat-message-list-side-menu-marker=""
              disabled={!active}
              onBlur={() => setEmptyHovered(false)}
              onFocus={() => setEmptyHovered(true)}
              onMouseEnter={() => setEmptyHovered(true)}
              type="button"
            >
              <span aria-hidden="true" />
            </button>
          )}
        </div>
        {emptyHovered && emptyState != null ? (
          <div
            className={
              `${prefixCls}-chat-message-list-side-menu-preview` +
              " " +
              agenticConfig.getPrefixCls(
                "message-list-components-side-menu-default-side-menu-appearance-1",
              )
            }
            data-chat-message-list-side-menu-preview=""
            id={previewId}
            ref={previewRef}
            role="tooltip"
          >
            <div
              className={`${prefixCls}-chat-message-list-side-menu-empty-content`}
            >
              {emptyState}
            </div>
          </div>
        ) : null}
      </nav>
    );
  }

  const previewContext =
    hoveredKey === null ? undefined : controller.getItemContext(hoveredKey);
  const description = previewContext
    ? getItemDescription?.(previewContext)
    : null;
  const rovingKey = focusKey ?? activeKey ?? itemKeyAt(0);

  return (
    <nav
      aria-disabled={!active || undefined}
      aria-label={ariaLabel ?? t("aria.messageNavigation")}
      className={clsx(
        `${prefixCls}-chat-message-list-side-menu-navigator`,
        className,
      )}
      data-chat-message-list-side-menu=""
      data-side={side}
      style={style}
    >
      <div
        ref={railRef}
        className={clsx(
          `${prefixCls}-chat-message-list-side-menu-rail`,
          railClassName,
        )}
        data-chat-message-list-side-menu-rail=""
        onBlur={(event) => {
          if (
            !event.currentTarget.contains(event.relatedTarget as Node | null)
          ) {
            hidePreview();
          }
        }}
        onMouseLeave={hidePreview}
        onScroll={refreshPreviewPosition}
        style={railStyle}
      >
        <div
          data-chat-message-list-side-menu-rail-container=""
          className={agenticConfig.getPrefixCls(
            "message-list-components-side-menu-default-side-menu-appearance-2",
          )}
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualMarkers.map((virtualMarker) => {
            const key = itemKeyAt(virtualMarker.index);
            const context = controller.getItemContext(key);
            if (!context) {
              return null;
            }
            const markerClass =
              typeof markerClassName === "function"
                ? markerClassName(context)
                : markerClassName;
            return (
              <button
                aria-current={context.isActive ? "step" : undefined}
                aria-describedby={context.isHovered ? previewId : undefined}
                aria-label={t("aria.messageNumber", {
                  number: virtualMarker.index + 1,
                })}
                className={clsx(
                  `${prefixCls}-chat-message-list-side-menu-marker`,
                  markerClass,
                )}
                data-active={context.isActive ? "true" : undefined}
                data-chat-message-list-side-menu-marker=""
                data-index={virtualMarker.index}
                data-proximity={proximity(virtualMarker.index, hoveredIndex)}
                disabled={!active}
                key={getCoreReactKey(virtualMarker.key)}
                onClick={() => {
                  hidePreview();
                  void controller.navigateToKey(key);
                }}
                onFocus={(event) => {
                  setFocusKey(key);
                  showPreview(key, event.currentTarget);
                }}
                onKeyDown={(event) =>
                  handleMarkerKeyDown(event, virtualMarker.index, key)
                }
                onMouseEnter={(event) => showPreview(key, event.currentTarget)}
                ref={(node) => {
                  if (node) {
                    markerRefs.current.set(key, node);
                  } else {
                    markerRefs.current.delete(key);
                  }
                }}
                style={{ transform: `translateY(${virtualMarker.start}px)` }}
                tabIndex={Object.is(rovingKey, key) ? 0 : -1}
                type="button"
              >
                <span aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
      {previewContext && previewTop !== null ? (
        <div
          className={`${prefixCls}-chat-message-list-side-menu-preview`}
          data-chat-message-list-side-menu-preview=""
          data-preview-index={previewContext.index}
          id={previewId}
          ref={previewRef}
          role="tooltip"
          style={{ top: previewTop }}
        >
          <div
            aria-current={previewContext.isActive ? "true" : undefined}
            className={`${prefixCls}-chat-message-list-side-menu-preview-item`}
            data-active={previewContext.isActive ? "true" : undefined}
          >
            {slots?.preview !== undefined ? (
              slots.preview(previewContext)
            ) : (
              <>
                <div
                  className={`${prefixCls}-chat-message-list-side-menu-preview-label`}
                >
                  {getItemLabel?.(previewContext) ??
                    String(previewContext.itemKey)}
                </div>
                {description != null ? (
                  <div
                    className={`${prefixCls}-chat-message-list-side-menu-preview-description`}
                  >
                    {description}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}
    </nav>
  );
}
