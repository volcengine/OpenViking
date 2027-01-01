/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Key } from "react";

import type { VirtualItem } from "@tanstack/react-virtual";

import type {
  MessageListPersistedState,
  MessageListStateStore,
  MessageListViewportSnapshot,
} from "../types/core";
import {
  getCoreDistanceFromEnd,
  getCoreScrollOffset,
  type CoreListVirtualizer,
} from "./core-geometry";
import { getCoreVirtualizerKey } from "./core-key-identity";

export const resolveCoreInitialState = <TKey extends Key>(
  listKey: Key,
  explicitState: MessageListPersistedState<TKey> | undefined,
  stateStore: MessageListStateStore<TKey> | undefined,
) => {
  if (explicitState?.version === 1 && explicitState.listKey === listKey) {
    return explicitState;
  }

  const storedState = stateStore?.get(listKey);
  return storedState?.version === 1 && storedState.listKey === listKey
    ? storedState
    : undefined;
};

export const createCoreInitialMeasurements = <TKey extends Key>(
  state: MessageListPersistedState<TKey> | undefined,
  layoutKey: Key | undefined,
  itemIndexByKey: ReadonlyMap<TKey, number>,
): VirtualItem[] => {
  if (!state || state.layoutKey !== layoutKey) {
    return [];
  }

  const measurements: VirtualItem[] = [];
  for (const measurement of state.measurements) {
    const index = itemIndexByKey.get(measurement.itemKey);
    if (
      index === undefined ||
      !Number.isFinite(measurement.size) ||
      measurement.size <= 0
    ) {
      continue;
    }
    measurements.push({
      index,
      key: getCoreVirtualizerKey(measurement.itemKey),
      start: 0,
      size: measurement.size,
      end: measurement.size,
      lane: 0,
    });
  }
  return measurements;
};

export const captureCorePersistedState = <TKey extends Key>(
  virtualizer: CoreListVirtualizer,
  listKey: Key,
  layoutKey: Key | undefined,
  currentKeys: ReadonlySet<TKey>,
  snapshot: MessageListViewportSnapshot<TKey> | undefined,
  atEndThreshold: number,
  lastLiveState?: { atEnd: boolean; scrollOffset: number },
): MessageListPersistedState<TKey> => {
  const measurements = virtualizer
    .takeSnapshot()
    .flatMap(({ key, size }) =>
      currentKeys.has(key as TKey) && Number.isFinite(size) && size > 0
        ? [{ itemKey: key as TKey, size }]
        : [],
    );
  const hasRenderedListEnd =
    virtualizer.getVirtualItems().at(-1)?.index ===
    virtualizer.options.count - 1;

  return {
    version: 1,
    listKey,
    layoutKey,
    scrollOffset:
      lastLiveState?.scrollOffset ?? getCoreScrollOffset(virtualizer),
    atEnd:
      lastLiveState?.atEnd ??
      (snapshot
        ? snapshot.atEnd && hasRenderedListEnd
        : getCoreDistanceFromEnd(virtualizer) <= atEndThreshold),
    anchor: snapshot
      ? {
          itemKey: snapshot.itemKey,
          viewportOffset: snapshot.viewportOffset,
        }
      : undefined,
    measurements,
  };
};
