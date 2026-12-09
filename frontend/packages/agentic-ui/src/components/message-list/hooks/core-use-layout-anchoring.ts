/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  useLayoutEffect,
  useMemo,
  useRef,
  type Key,
  type RefObject,
} from "react";

import type {
  MessageListHandle,
  MessageListScrollActivity,
  MessageListViewportSnapshot,
} from "../types/core";
import type { CoreListVirtualizer } from "../internal/core-geometry";

interface LayoutSignature {
  layoutKey: Key | undefined;
  header: number;
  footer: number;
  insetStart: number;
  insetEnd: number;
}

type LayoutCommands<TKey extends Key> = Pick<
  MessageListHandle<TKey>,
  "scrollToEnd" | "scrollToKey"
>;

interface UseCoreLayoutAnchoringOptions<TKey extends Key> {
  layoutKey: Key | undefined;
  headerHeight: number;
  footerHeight: number;
  insetStart: number;
  insetEnd: number;
  active: boolean;
  didInitialTargetRef: RefObject<boolean>;
  activityRef: RefObject<MessageListScrollActivity>;
  anchorRef: RefObject<MessageListViewportSnapshot<TKey> | undefined>;
  wasAtEnd: boolean;
  virtualizer: CoreListVirtualizer;
  findItemIndex: (key: TKey) => number;
  hasPendingScroll: () => boolean;
  commands: LayoutCommands<TKey>;
}

const sameLayout = (left: LayoutSignature, right: LayoutSignature) =>
  left.layoutKey === right.layoutKey &&
  left.header === right.header &&
  left.footer === right.footer &&
  left.insetStart === right.insetStart &&
  left.insetEnd === right.insetEnd;

export const useCoreLayoutAnchoring = <TKey extends Key>({
  layoutKey,
  headerHeight,
  footerHeight,
  insetStart,
  insetEnd,
  active,
  didInitialTargetRef,
  activityRef,
  anchorRef,
  wasAtEnd,
  virtualizer,
  findItemIndex,
  hasPendingScroll,
  commands,
}: UseCoreLayoutAnchoringOptions<TKey>) => {
  const previousRef = useRef<LayoutSignature | undefined>(undefined);
  const signature = useMemo<LayoutSignature>(
    () => ({
      layoutKey,
      header: headerHeight,
      footer: footerHeight,
      insetStart,
      insetEnd,
    }),
    [footerHeight, headerHeight, insetEnd, insetStart, layoutKey],
  );

  const renderedPrevious = previousRef.current;
  const renderedAnchor =
    renderedPrevious && !sameLayout(renderedPrevious, signature)
      ? anchorRef.current
      : undefined;
  const renderedAtEnd =
    renderedPrevious && !sameLayout(renderedPrevious, signature)
      ? wasAtEnd
      : false;
  const initialTargetWasReadyBeforeLayout = didInitialTargetRef.current;

  useLayoutEffect(() => {
    const previous = previousRef.current;
    previousRef.current = signature;
    if (!previous || sameLayout(previous, signature)) {
      return;
    }
    const anchor = renderedAnchor;
    if (previous.layoutKey !== signature.layoutKey) {
      virtualizer.measure();
    }
    const activity = activityRef.current;
    if (
      !active ||
      !initialTargetWasReadyBeforeLayout ||
      activity.owner === "user" ||
      activity.owner === "command" ||
      hasPendingScroll() ||
      (!anchor && !renderedAtEnd)
    ) {
      return;
    }
    if (renderedAtEnd || anchor?.atEnd) {
      void commands.scrollToEnd({
        behavior: "instant",
        cause: "layout-adjustment",
      });
    } else if (anchor && findItemIndex(anchor.itemKey) >= 0) {
      void commands.scrollToKey(anchor.itemKey, {
        align: "start",
        behavior: "instant",
        offset: anchor.viewportOffset,
        cause: "layout-adjustment",
      });
    }
  }, [
    active,
    activityRef,
    commands,
    findItemIndex,
    hasPendingScroll,
    initialTargetWasReadyBeforeLayout,
    renderedAnchor,
    renderedAtEnd,
    signature,
    virtualizer,
  ]);
};
