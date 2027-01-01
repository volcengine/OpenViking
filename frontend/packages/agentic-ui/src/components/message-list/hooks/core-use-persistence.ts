/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useMemo, useRef, type Key, type RefObject } from "react";

import type {
  MessageListPersistedState,
  MessageListStateStore,
  MessageListViewportSnapshot,
} from "../types/core";
import {
  captureCoreViewportSnapshot,
  getCoreDistanceFromEnd,
  getCoreScrollOffset,
  type CoreListVirtualizer,
  type CoreViewportInsets,
} from "../internal/core-geometry";
import { captureCorePersistedState } from "../internal/core-persistence";
import { useCommittedCallback } from "./use-committed-callback";
import { useCommittedLatest } from "./use-committed-latest";

const PERSIST_QUIET_MS = 120;

interface UseCorePersistenceOptions<TKey extends Key> {
  active: boolean;
  virtualizer: CoreListVirtualizer;
  listKey: Key;
  layoutKey: Key | undefined;
  atEndThreshold: number;
  currentKeys: ReadonlySet<TKey>;
  insetsRef: RefObject<CoreViewportInsets>;
  itemElementsRef: RefObject<Map<TKey, HTMLElement>>;
  stateStore: MessageListStateStore<TKey> | undefined;
  onPersistedStateChange:
    | ((state: MessageListPersistedState<TKey>) => void)
    | undefined;
}

export const useCorePersistence = <TKey extends Key>({
  active,
  virtualizer,
  listKey,
  layoutKey,
  atEndThreshold,
  currentKeys,
  insetsRef,
  itemElementsRef,
  stateStore,
  onPersistedStateChange,
}: UseCorePersistenceOptions<TKey>) => {
  const timerRef = useRef<number | undefined>(undefined);
  const lastLiveSnapshotRef = useRef<
    MessageListViewportSnapshot<TKey> | undefined
  >(undefined);
  const lastLiveStateRef = useRef<
    { atEnd: boolean; scrollOffset: number } | undefined
  >(undefined);
  const activeRef = useCommittedLatest(active);

  useEffect(() => {
    const scrollElement = virtualizer.scrollElement;
    if (!scrollElement) {
      return;
    }
    const recordLiveState = () => {
      lastLiveStateRef.current = {
        atEnd: getCoreDistanceFromEnd(virtualizer) <= atEndThreshold,
        scrollOffset: getCoreScrollOffset(virtualizer),
      };
    };
    recordLiveState();
    scrollElement.addEventListener("scroll", recordLiveState, {
      passive: true,
    });
    return () => scrollElement.removeEventListener("scroll", recordLiveState);
  }, [atEndThreshold, virtualizer]);

  const captureState = useCommittedCallback(() => {
    const snapshot = virtualizer.scrollElement
      ? captureCoreViewportSnapshot<TKey>(
          virtualizer,
          atEndThreshold,
          insetsRef.current,
          itemElementsRef.current,
        )
      : lastLiveSnapshotRef.current;
    if (virtualizer.scrollElement) {
      lastLiveSnapshotRef.current = snapshot;
      lastLiveStateRef.current = {
        atEnd: getCoreDistanceFromEnd(virtualizer) <= atEndThreshold,
        scrollOffset: getCoreScrollOffset(virtualizer),
      };
    }
    return captureCorePersistedState(
      virtualizer,
      listKey,
      layoutKey,
      currentKeys,
      snapshot,
      atEndThreshold,
      lastLiveStateRef.current,
    );
  });

  const publishState = useCommittedCallback(() => {
    if (!stateStore && !onPersistedStateChange) {
      return;
    }
    const state = captureState();
    stateStore?.set(listKey, state);
    if (activeRef.current) {
      onPersistedStateChange?.(state);
    }
  });

  const flushState = useCommittedCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    publishState();
  });

  const scheduleState = useCommittedCallback(() => {
    if (!activeRef.current || (!stateStore && !onPersistedStateChange)) {
      return;
    }
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      publishState();
    }, PERSIST_QUIET_MS);
  });

  const recordSnapshot = useCommittedCallback(
    (snapshot: MessageListViewportSnapshot<TKey> | undefined) => {
      if (virtualizer.scrollElement) {
        lastLiveSnapshotRef.current = snapshot;
        lastLiveStateRef.current = {
          atEnd: getCoreDistanceFromEnd(virtualizer) <= atEndThreshold,
          scrollOffset: getCoreScrollOffset(virtualizer),
        };
      }
    },
  );

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  return useMemo(
    () => ({ captureState, flushState, recordSnapshot, scheduleState }),
    [captureState, flushState, recordSnapshot, scheduleState],
  );
};
