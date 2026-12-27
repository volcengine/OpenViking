/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useRef } from "react";

import { useIsomorphicLayoutEffect } from "ahooks";

/**
 * A latest-value ref for async/event state machines. Unlike ahooks useLatest,
 * an interrupted render cannot expose uncommitted props to committed work.
 */
export const useCommittedLatest = <T>(value: T) => {
  const ref = useRef(value);
  useIsomorphicLayoutEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
};
