/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useRef, type Key } from "react";

import type { CoreListVirtualizer } from "../internal/core-geometry";

export const useCoreItemRefs = <TKey extends Key>(
  virtualizer: CoreListVirtualizer,
  itemIndexByKey: ReadonlyMap<TKey, number>,
) => {
  const itemElementsRef = useRef(new Map<TKey, HTMLElement>());
  const callbacksRef = useRef(
    new Map<TKey, (element: HTMLDivElement | null) => void>(),
  );

  const getItemRef = useCallback(
    (itemKey: TKey) => {
      const existing = callbacksRef.current.get(itemKey);
      if (existing) {
        return existing;
      }
      const next = (element: HTMLDivElement | null) => {
        if (element) {
          itemElementsRef.current.set(itemKey, element);
        } else {
          itemElementsRef.current.delete(itemKey);
        }
        virtualizer.measureElement(element);
      };
      callbacksRef.current.set(itemKey, next);
      return next;
    },
    [virtualizer],
  );

  useEffect(() => {
    for (const itemKey of callbacksRef.current.keys()) {
      if (!itemIndexByKey.has(itemKey)) {
        callbacksRef.current.delete(itemKey);
        itemElementsRef.current.delete(itemKey);
      }
    }
  }, [itemIndexByKey]);

  return { getItemRef, itemElementsRef };
};
