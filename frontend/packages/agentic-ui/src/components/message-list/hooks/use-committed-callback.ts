/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback } from "react";

import { useCommittedLatest } from "./use-committed-latest";

/** Stable callback whose implementation only advances after a committed render. */
export const useCommittedCallback = <TArgs extends unknown[], TResult>(
  callback: (...args: TArgs) => TResult,
) => {
  const callbackRef = useCommittedLatest(callback);
  return useCallback(
    (...args: TArgs) => callbackRef.current(...args),
    [callbackRef],
  );
};
