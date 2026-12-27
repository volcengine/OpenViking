/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import React, { ComponentType, useMemo } from "react";

import { withRetry, withSuspense } from "../utils";

export interface UseLazyComponentOptions {
  /**
   * Maximum attempts (including the first) when dynamically importing the chunk.
   * @default 5
   */
  retryTimes?: number;
  /**
   * Delay between attempts, in ms.
   * @default 100
   */
  retryInterval?: number;
}

interface WithDefault<T> {
  default: T;
}

export const useLazyComponent = <T>(
  loader: () => Promise<WithDefault<ComponentType<T>>>,
  fallback: ComponentType<T>,
  options: UseLazyComponentOptions = {},
) => {
  const { retryTimes = 5, retryInterval = 100 } = options;

  return useMemo(
    () =>
      withSuspense(
        React.lazy(
          withRetry<WithDefault<ComponentType<T>>>(loader, {
            tryTimes: retryTimes,
            interval: retryInterval,
            fallback: { default: fallback },
          }),
        ) as ComponentType<T>,
        fallback,
      ),
    // The loader and fallback identities are stable per call site, but we only
    // rebuild the lazy wrapper when the retry policy changes.
    [retryTimes, retryInterval, loader, fallback],
  );
};
