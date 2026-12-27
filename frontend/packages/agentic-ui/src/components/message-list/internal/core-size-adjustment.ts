/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { RefObject } from "react";

import type { MessageListScrollActivity } from "../types/core";
import {
  CORE_OFFSET_EPSILON,
  getCoreDistanceFromEnd,
  getCoreScrollOffset,
  type CoreListVirtualizer,
} from "./core-geometry";

export interface CoreSizeCorrectionState {
  pendingEnd: boolean;
  pendingOffset: number | undefined;
}

export type CoreSizeCorrectionCause = "follow-output" | "layout-adjustment";

export const createCoreSizeCorrectionState = (): CoreSizeCorrectionState => ({
  pendingEnd: false,
  pendingOffset: undefined,
});

export const configureCoreSizeAdjustment = (
  virtualizer: CoreListVirtualizer,
  itemCount: number,
  active: boolean,
  stickyToEndRef: RefObject<boolean>,
  activityRef: RefObject<MessageListScrollActivity>,
  sizeCorrectionRef: RefObject<CoreSizeCorrectionState>,
  hasPendingScroll: () => boolean,
) => {
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (
    item,
    delta,
    instance,
  ) => {
    if (
      active &&
      delta !== 0 &&
      item.index === itemCount - 1 &&
      stickyToEndRef.current &&
      activityRef.current.owner !== "user" &&
      activityRef.current.owner !== "command"
    ) {
      sizeCorrectionRef.current.pendingEnd = true;
      sizeCorrectionRef.current.pendingOffset = undefined;
      // TanStack owns its end delta; the deferred DOM correction only heals
      // browser clamping after the direct-DOM size container grows.
      return false;
    }
    const isRemeasurement = instance.itemSizeCache.has(item.key);
    if (
      active &&
      delta !== 0 &&
      item.index !== itemCount - 1 &&
      isRemeasurement &&
      getCoreDistanceFromEnd(instance) <= CORE_OFFSET_EPSILON &&
      activityRef.current.owner !== "user" &&
      activityRef.current.owner !== "command" &&
      !hasPendingScroll()
    ) {
      sizeCorrectionRef.current.pendingEnd = true;
      sizeCorrectionRef.current.pendingOffset = undefined;
      // The direct-DOM container still has its old size here, so a TanStack
      // adjustment can be clamped by the browser. Correct after onChange has
      // synchronously grown the container and moved the virtual rows.
      return false;
    }
    const scrollOffset =
      Math.max(instance.scrollOffset ?? 0, 0) + instance.scrollAdjustments;
    const measuredSize = instance.itemSizeCache.get(item.key) ?? item.size;
    const shouldAdjust = !isRemeasurement
      ? item.start < scrollOffset
      : item.start + measuredSize <= scrollOffset &&
        instance.scrollDirection !== "backward";
    const scroller = instance.scrollElement;
    if (
      active &&
      delta > 0 &&
      shouldAdjust &&
      scroller &&
      activityRef.current.owner !== "user" &&
      activityRef.current.owner !== "command" &&
      !hasPendingScroll()
    ) {
      const targetOffset = getCoreScrollOffset(instance) + delta;
      const currentMaxOffset = Math.max(
        scroller.scrollHeight - scroller.clientHeight,
        0,
      );
      if (targetOffset > currentMaxOffset + CORE_OFFSET_EPSILON) {
        // TanStack writes the adjustment before directDomUpdates grows the
        // container. Remember an otherwise-clamped anchor target and heal it
        // after the new container size is in the DOM.
        sizeCorrectionRef.current.pendingOffset = targetOffset;
      }
    }
    return shouldAdjust;
  };
};

/** Corrects browser clamps after the direct DOM sizer has grown. */
export const applyCoreSizeCorrection = (
  virtualizer: CoreListVirtualizer,
  sizeCorrectionRef: RefObject<CoreSizeCorrectionState>,
) => {
  const state = sizeCorrectionRef.current;
  if (state.pendingEnd) {
    state.pendingEnd = false;
    state.pendingOffset = undefined;
    if (getCoreDistanceFromEnd(virtualizer) <= CORE_OFFSET_EPSILON) {
      return false;
    }
    virtualizer.scrollToEnd({ behavior: "auto" });
    return "follow-output";
  }
  const targetOffset = state.pendingOffset;
  state.pendingOffset = undefined;
  if (
    targetOffset === undefined ||
    Math.abs(getCoreScrollOffset(virtualizer) - targetOffset) <=
      CORE_OFFSET_EPSILON
  ) {
    return false;
  }
  virtualizer.scrollToOffset(targetOffset, { behavior: "auto" });
  return "layout-adjustment";
};

export const cancelCoreSizeCorrection = (
  sizeCorrectionRef: RefObject<CoreSizeCorrectionState>,
) => {
  sizeCorrectionRef.current.pendingEnd = false;
  sizeCorrectionRef.current.pendingOffset = undefined;
};
