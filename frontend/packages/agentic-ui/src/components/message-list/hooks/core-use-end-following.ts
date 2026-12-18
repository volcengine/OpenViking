/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Key, RefObject } from "react";

import type {
  MessageListFollowOutput,
  MessageListHandle,
  MessageListPersistedState,
  MessageListScrollActivity,
  MessageListTarget,
} from "../types/core";
import type { CoreListVirtualizer } from "../internal/core-geometry";
import {
  configureCoreSizeAdjustment,
  type CoreSizeCorrectionState,
} from "../internal/core-size-adjustment";
import { useCoreAppendFollow } from "./core-use-append-follow";
import { useCoreEndStickiness } from "./core-use-end-stickiness";
import { useCoreItemChangeCause } from "./core-use-item-change-cause";

interface UseCoreEndFollowingOptions<TItem, TKey extends Key> {
  active: boolean;
  atEndThreshold: number;
  controller: Pick<
    MessageListHandle<TKey>,
    | "scrollBy"
    | "scrollToEnd"
    | "scrollToIndex"
    | "scrollToKey"
    | "scrollToOffset"
  > & {
    activityRef: RefObject<MessageListScrollActivity>;
    hasPendingScroll: () => boolean;
  };
  followOutput: MessageListFollowOutput;
  findItemIndex: (key: TKey) => number;
  getItemKey: (item: TItem, index: number) => TKey;
  initialTarget: MessageListTarget<TKey>;
  itemIndexByKey: ReadonlyMap<TKey, number>;
  items: readonly TItem[];
  restoredState: MessageListPersistedState<TKey> | undefined;
  sizeCorrectionRef: RefObject<CoreSizeCorrectionState>;
  virtualizer: CoreListVirtualizer;
}

export const useCoreEndFollowing = <TItem, TKey extends Key>({
  active,
  atEndThreshold,
  controller,
  followOutput,
  findItemIndex,
  getItemKey,
  initialTarget,
  itemIndexByKey,
  items,
  restoredState,
  sizeCorrectionRef,
  virtualizer,
}: UseCoreEndFollowingOptions<TItem, TKey>) => {
  const hasRestorableAnchor =
    restoredState?.anchor !== undefined &&
    findItemIndex(restoredState.anchor.itemKey) >= 0;
  const initiallySticky =
    restoredState?.atEnd === true ||
    (!hasRestorableAnchor && initialTarget.kind === "end");
  const { stickyCommands, stickyToEndRef, syncUserGeometry } =
    useCoreEndStickiness({
      active,
      atEndThreshold,
      commands: controller,
      initiallySticky,
      virtualizer,
    });
  const itemChange = useCoreItemChangeCause({
    items,
    getItemKey,
    itemIndexByKey,
    active,
    followOutput,
    stickyToEndRef,
  });
  useCoreAppendFollow({
    active,
    activityRef: controller.activityRef,
    commands: stickyCommands,
    request: itemChange.appendFollowRequest,
    stickyToEndRef,
  });
  configureCoreSizeAdjustment(
    virtualizer,
    items.length,
    active,
    stickyToEndRef,
    controller.activityRef,
    sizeCorrectionRef,
    controller.hasPendingScroll,
  );
  return { ...itemChange, stickyCommands, syncUserGeometry };
};
