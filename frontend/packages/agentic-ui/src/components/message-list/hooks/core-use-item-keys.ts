/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useMemo, type Key } from "react";

import { getCoreVirtualizerKey } from "../internal/core-key-identity";

export const useCoreItemKeys = <TItem, TKey extends Key>(
  items: readonly TItem[],
  getItemKey: (item: TItem, index: number) => TKey,
) => {
  const itemKeys = useMemo(
    () => items.map((item, index) => getItemKey(item, index)),
    [getItemKey, items],
  );

  const itemIndexByKey = useMemo(() => {
    const indexes = new Map<TKey, number>();
    itemKeys.forEach((key, index) => indexes.set(key, index));
    return indexes;
  }, [itemKeys]);
  const getVirtualItemKey = useCallback(
    (index: number) => getCoreVirtualizerKey(itemKeys[index] ?? index),
    [itemKeys],
  );

  return { getVirtualItemKey, itemIndexByKey, itemKeys };
};
