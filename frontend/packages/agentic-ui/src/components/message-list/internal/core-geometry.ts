/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Key } from "react";

import type { VirtualItem, Virtualizer } from "@tanstack/react-virtual";

import type {
  MessageListScrollActivity,
  MessageListScrollLocation,
  MessageListScrollOptions,
  MessageListViewportSnapshot,
} from "../types/core";

export const CORE_OFFSET_EPSILON = 1;

export type CoreListVirtualizer = Virtualizer<HTMLElement, HTMLElement>;

export interface CoreViewportInsets {
  start: number;
  end: number;
}

export interface CoreAlignmentMetrics {
  aligned: boolean;
  correction: number;
  metric: number;
}

const toNonNegativeFinite = (value: number | undefined) =>
  Number.isFinite(value) ? Math.max(value ?? 0, 0) : 0;

export const resolveViewportInsets = (
  explicitStart: number | undefined,
  explicitEnd: number | undefined,
  stickyHeaderHeight: number | undefined,
  stickyFooterHeight: number | undefined,
): CoreViewportInsets => ({
  start:
    toNonNegativeFinite(explicitStart) +
    toNonNegativeFinite(stickyHeaderHeight),
  end:
    toNonNegativeFinite(explicitEnd) + toNonNegativeFinite(stickyFooterHeight),
});

const getViewportSize = (virtualizer: CoreListVirtualizer) =>
  virtualizer.scrollElement?.clientHeight ??
  virtualizer.scrollRect?.height ??
  0;

export const getCoreScrollOffset = (virtualizer: CoreListVirtualizer) =>
  Math.max(
    virtualizer.scrollElement?.scrollTop ?? virtualizer.scrollOffset ?? 0,
    0,
  );

export const getCoreDistanceFromEnd = (virtualizer: CoreListVirtualizer) => {
  const scroller = virtualizer.scrollElement;
  return scroller
    ? Math.max(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        0,
      )
    : Math.max(virtualizer.getDistanceFromEnd(), 0);
};

export const getVisibleVirtualItems = (
  virtualizer: CoreListVirtualizer,
  insets: CoreViewportInsets,
): VirtualItem[] => {
  const scrollOffset = getCoreScrollOffset(virtualizer);
  const viewportStart = scrollOffset + insets.start;
  const viewportEnd =
    scrollOffset + Math.max(getViewportSize(virtualizer) - insets.end, 0);

  return virtualizer
    .getVirtualItems()
    .filter(
      (item) =>
        item.end > viewportStart + CORE_OFFSET_EPSILON &&
        item.start < viewportEnd - CORE_OFFSET_EPSILON,
    );
};

export const getCoreScrollLocation = (
  virtualizer: CoreListVirtualizer,
  atEndThreshold: number,
  insets: CoreViewportInsets,
  activity: MessageListScrollActivity,
): MessageListScrollLocation => {
  const visibleItems = getVisibleVirtualItems(virtualizer, insets);
  const viewportHeight = getViewportSize(virtualizer);
  const distanceFromEnd = getCoreDistanceFromEnd(virtualizer);

  return {
    scrollOffset: getCoreScrollOffset(virtualizer),
    distanceFromEnd,
    isAtEnd: distanceFromEnd <= atEndThreshold,
    firstVisibleIndex: visibleItems.at(0)?.index,
    lastVisibleIndex: visibleItems.at(-1)?.index,
    isScrolling: virtualizer.isScrolling,
    viewportStartInset: insets.start,
    viewportEndInset: insets.end,
    effectiveViewportHeight: Math.max(
      viewportHeight - insets.start - insets.end,
      0,
    ),
    activity,
  };
};

export const captureCoreViewportSnapshot = <TKey extends Key>(
  virtualizer: CoreListVirtualizer,
  atEndThreshold: number,
  insets: CoreViewportInsets,
  itemElements?: ReadonlyMap<TKey, HTMLElement>,
): MessageListViewportSnapshot<TKey> | undefined => {
  const firstVisibleItem = getVisibleVirtualItems(virtualizer, insets).at(0);
  if (!firstVisibleItem) {
    return undefined;
  }

  const itemKey = firstVisibleItem.key as TKey;
  const scrollOffset = getCoreScrollOffset(virtualizer);
  const scrollerElement = virtualizer.scrollElement;
  const itemElement = itemElements?.get(itemKey);
  const viewportOffset =
    scrollerElement && itemElement
      ? itemElement.getBoundingClientRect().top -
        scrollerElement.getBoundingClientRect().top -
        insets.start
      : firstVisibleItem.start - scrollOffset - insets.start;

  return {
    itemKey,
    itemIndex: firstVisibleItem.index,
    viewportOffset,
    atEnd: getCoreDistanceFromEnd(virtualizer) <= atEndThreshold,
    scrollOffset,
    distanceFromEnd: getCoreDistanceFromEnd(virtualizer),
  };
};

const approximatelyEqual = (left: number, right: number) =>
  Math.abs(left - right) <= CORE_OFFSET_EPSILON;

export const areCoreLocationsEqual = (
  previous: MessageListScrollLocation | undefined,
  next: MessageListScrollLocation,
) =>
  previous !== undefined &&
  approximatelyEqual(previous.scrollOffset, next.scrollOffset) &&
  approximatelyEqual(previous.distanceFromEnd, next.distanceFromEnd) &&
  previous.isAtEnd === next.isAtEnd &&
  previous.firstVisibleIndex === next.firstVisibleIndex &&
  previous.lastVisibleIndex === next.lastVisibleIndex &&
  previous.isScrolling === next.isScrolling &&
  approximatelyEqual(previous.viewportStartInset, next.viewportStartInset) &&
  approximatelyEqual(previous.viewportEndInset, next.viewportEndInset) &&
  approximatelyEqual(
    previous.effectiveViewportHeight,
    next.effectiveViewportHeight,
  ) &&
  previous.activity.phase === next.activity.phase &&
  previous.activity.owner === next.activity.owner &&
  previous.activity.cause === next.activity.cause &&
  previous.activity.direction === next.activity.direction;

export const areCoreSnapshotsEqual = <TKey extends Key>(
  previous: MessageListViewportSnapshot<TKey> | undefined,
  next: MessageListViewportSnapshot<TKey> | undefined,
) => {
  if (!previous || !next) {
    return previous === next;
  }

  return (
    previous.itemKey === next.itemKey &&
    previous.itemIndex === next.itemIndex &&
    approximatelyEqual(previous.viewportOffset, next.viewportOffset) &&
    previous.atEnd === next.atEnd &&
    approximatelyEqual(previous.scrollOffset, next.scrollOffset) &&
    approximatelyEqual(previous.distanceFromEnd, next.distanceFromEnd)
  );
};

export const getCoreAlignmentMetrics = (
  scrollerElement: HTMLElement,
  targetElement: HTMLElement,
  options: MessageListScrollOptions,
  insets: CoreViewportInsets,
): CoreAlignmentMetrics => {
  const alignment = options.align ?? "auto";
  const desiredOffset = options.offset ?? 0;
  const scrollerRect = scrollerElement.getBoundingClientRect();
  const targetRect = targetElement.getBoundingClientRect();
  const viewportTop = scrollerRect.top + insets.start;
  const viewportBottom = Math.max(
    scrollerRect.bottom - insets.end,
    viewportTop,
  );
  const fullyVisible =
    targetRect.top >= viewportTop - CORE_OFFSET_EPSILON &&
    targetRect.bottom <= viewportBottom + CORE_OFFSET_EPSILON;
  const coversViewport =
    targetRect.top <= viewportTop + CORE_OFFSET_EPSILON &&
    targetRect.bottom >= viewportBottom - CORE_OFFSET_EPSILON;

  let correction: number;
  let metric: number;
  if (alignment === "auto") {
    if (fullyVisible || coversViewport) {
      return {
        aligned: true,
        correction: 0,
        metric: targetRect.top - viewportTop,
      };
    }
    correction =
      targetRect.top < viewportTop
        ? targetRect.top - viewportTop
        : targetRect.bottom - viewportBottom;
    metric = targetRect.top - viewportTop;
  } else if (alignment === "start") {
    metric = targetRect.top - viewportTop;
    correction = metric - desiredOffset;
  } else if (alignment === "end") {
    metric = viewportBottom - targetRect.bottom;
    correction = targetRect.bottom - (viewportBottom - desiredOffset);
  } else {
    const viewportCenter = (viewportTop + viewportBottom) / 2;
    const targetCenter = (targetRect.top + targetRect.bottom) / 2;
    metric = targetCenter - viewportCenter;
    correction = metric - desiredOffset;
  }

  const maxScrollTop = Math.max(
    scrollerElement.scrollHeight - scrollerElement.clientHeight,
    0,
  );
  const desiredScrollTop = scrollerElement.scrollTop + correction;
  const atReachableBoundary =
    desiredScrollTop <= CORE_OFFSET_EPSILON ||
    desiredScrollTop >= maxScrollTop - CORE_OFFSET_EPSILON;

  return {
    aligned: Math.abs(correction) <= CORE_OFFSET_EPSILON || atReachableBoundary,
    correction,
    metric,
  };
};
