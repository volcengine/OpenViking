/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useLayoutEffect, useRef, type Key } from "react";

import { useKeyedInitialValue } from "./use-keyed-initial-value";

export interface CoreListLifecycle {
  reason: "list-change" | "unmount";
}

export const useCoreListLifecycle = (listKey: Key) => {
  const lifecycle = useKeyedInitialValue<CoreListLifecycle>(listKey, () => ({
    reason: "unmount",
  }));
  const previousRef = useRef<
    { listKey: Key; lifecycle: CoreListLifecycle } | undefined
  >(undefined);
  const previous = previousRef.current;
  useLayoutEffect(() => {
    if (previous && !Object.is(previous.listKey, listKey)) {
      previous.lifecycle.reason = "list-change";
    }
    previousRef.current = { listKey, lifecycle };
  }, [lifecycle, listKey, previous]);
  return lifecycle;
};
