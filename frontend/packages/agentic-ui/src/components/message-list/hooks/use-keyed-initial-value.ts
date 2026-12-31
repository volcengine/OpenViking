/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useRef, type Key } from "react";

import { useIsomorphicLayoutEffect } from "ahooks";

/** Derives a new per-key initial value without mutating refs during render. */
export const useKeyedInitialValue = <T>(key: Key, create: () => T) => {
  const committedRef = useRef<{ key: Key; value: T } | undefined>(undefined);
  const committed = committedRef.current;
  const value =
    committed && Object.is(committed.key, key) ? committed.value : create();

  useIsomorphicLayoutEffect(() => {
    committedRef.current = { key, value };
  }, [key, value]);

  return value;
};
