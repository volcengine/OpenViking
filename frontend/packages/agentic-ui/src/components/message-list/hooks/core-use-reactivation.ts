/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useLayoutEffect, useRef, type Key, type RefObject } from "react";

import type {
  MessageListHandle,
  MessageListViewportSnapshot,
} from "../types/core";
import {
  captureCoreViewportSnapshot,
  type CoreListVirtualizer,
  type CoreViewportInsets,
} from "../internal/core-geometry";
import type { CoreAutomaticChangeCause } from "./core-use-item-change-cause";

type ReactivationCommands<TKey extends Key> = Pick<
  MessageListHandle<TKey>,
  "scrollToKey" | "scrollToOffset"
>;

interface UseCoreReactivationOptions<TKey extends Key> {
  active: boolean;
  commands: ReactivationCommands<TKey>;
  findItemIndex: (key: TKey) => number;
  insetsRef: RefObject<CoreViewportInsets>;
  itemElementsRef: RefObject<Map<TKey, HTMLElement>>;
  pendingCauseRef: RefObject<CoreAutomaticChangeCause | undefined>;
  virtualizer: CoreListVirtualizer;
}

/** Refreshes DOM sizes hidden behind `useCachedMeasurements` on activation. */
export const useCoreReactivation = <TKey extends Key>({
  active,
  commands,
  findItemIndex,
  insetsRef,
  itemElementsRef,
  pendingCauseRef,
  virtualizer,
}: UseCoreReactivationOptions<TKey>) => {
  const previousActiveRef = useRef(active);
  const hasBeenActiveRef = useRef(active);
  const anchorRef = useRef<MessageListViewportSnapshot<TKey> | undefined>(
    undefined,
  );

  useLayoutEffect(() => {
    const wasActive = previousActiveRef.current;
    previousActiveRef.current = active;
    if (!active) {
      if (wasActive) {
        anchorRef.current = captureCoreViewportSnapshot<TKey>(
          virtualizer,
          0,
          insetsRef.current,
          itemElementsRef.current,
        );
      }
      return;
    }
    if (wasActive) {
      return;
    }

    const shouldRestore = hasBeenActiveRef.current;
    hasBeenActiveRef.current = true;
    const fallbackAnchor = shouldRestore
      ? captureCoreViewportSnapshot<TKey>(
          virtualizer,
          0,
          insetsRef.current,
          itemElementsRef.current,
        )
      : undefined;
    if (!shouldRestore) {
      anchorRef.current = undefined;
    }
    pendingCauseRef.current = "layout-adjustment";
    virtualizer.measure();
    for (const element of itemElementsRef.current.values()) {
      virtualizer.measureElement(element);
    }

    const savedAnchor = anchorRef.current;
    anchorRef.current = undefined;
    const savedAnchorSurvives =
      savedAnchor !== undefined && findItemIndex(savedAnchor.itemKey) >= 0;
    const anchor = savedAnchorSurvives ? savedAnchor : fallbackAnchor;
    if (!anchor) {
      if (savedAnchor) {
        void commands.scrollToOffset(savedAnchor.scrollOffset, {
          behavior: "instant",
          cause: "layout-adjustment",
        });
      }
      return;
    }
    if (savedAnchorSurvives && anchor.atEnd) {
      return;
    }
    if (findItemIndex(anchor.itemKey) >= 0) {
      void commands.scrollToKey(anchor.itemKey, {
        align: "start",
        behavior: "instant",
        cause: "layout-adjustment",
        offset: anchor.viewportOffset,
      });
    }
  }, [
    active,
    commands,
    findItemIndex,
    insetsRef,
    itemElementsRef,
    pendingCauseRef,
    virtualizer,
  ]);
};
