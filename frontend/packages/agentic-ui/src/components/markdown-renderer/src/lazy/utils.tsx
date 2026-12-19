/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { ComponentType, FC, Suspense } from "react";

export const withSuspense = <T,>(
  Target: ComponentType<T>,
  Fallback?: ComponentType<T>,
) => {
  const SuspendedTarget: FC<T> = (props: T) => {
    return (
      // @ts-expect-error: forwarding fallback's required props from runtime
      <Suspense fallback={Fallback ? <Fallback {...props} /> : null}>
        {/* @ts-expect-error: forwarding lazy target's required props from runtime */}
        <Target {...props} />
      </Suspense>
    );
  };

  SuspendedTarget.displayName = Target.displayName ?? Fallback?.displayName;

  return SuspendedTarget;
};

export interface WithRetryOptions<R> {
  /** retry attempts including the first call. defaults to 5. */
  tryTimes?: number;
  /** ms between attempts, or a function of attempt index. defaults to 100. */
  interval?: number | ((index: number) => number);
  /** value returned when all attempts fail. */
  fallback?: R;
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export const withRetry = <R, T extends unknown[] = []>(
  func: (...params: T) => Promise<R>,
  options: WithRetryOptions<R> = {},
): ((...params: T) => Promise<R>) => {
  const { tryTimes = 5, interval = 100, fallback } = options;

  return async (...params: T): Promise<R> => {
    let lastError: unknown;

    for (let attempt = 0; attempt < tryTimes; attempt += 1) {
      try {
        return await func(...params);
      } catch (error) {
        lastError = error;
        if (attempt < tryTimes - 1) {
          const delay =
            typeof interval === "function" ? interval(attempt) : interval;
          await wait(delay);
        }
      }
    }

    if (fallback !== undefined) {
      return fallback;
    }

    throw lastError;
  };
};
