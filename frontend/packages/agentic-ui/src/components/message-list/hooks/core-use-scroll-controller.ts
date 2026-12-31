/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useMemo, useRef, type Key, type RefObject } from "react";

import { useMemoizedFn } from "ahooks";

import type {
  MessageListCommandCause,
  MessageListOffsetScrollOptions,
  MessageListScrollActivity,
  MessageListScrollBehavior,
  MessageListScrollCancelReason,
  MessageListScrollOptions,
  MessageListScrollOwner,
  MessageListScrollResult,
} from "../types/core";
import {
  CORE_OFFSET_EPSILON,
  getCoreDistanceFromEnd,
  getCoreAlignmentMetrics,
  type CoreListVirtualizer,
  type CoreViewportInsets,
} from "../internal/core-geometry";
import { useCoreUserInput } from "./core-use-user-input";

const MAX_SCROLL_SETTLE_MS = 2_000;
const REQUIRED_STABLE_FRAME_COUNT = 2;
type ScrollFrameResult =
  | { status: "pending"; metric: number }
  | MessageListScrollResult;

interface ScrollTask {
  frameId: number;
  timeoutId: number;
  resolve: (result: MessageListScrollResult) => void;
}

interface UseCoreScrollControllerOptions<TKey extends Key> {
  virtualizer: CoreListVirtualizer;
  scrollerRef: RefObject<HTMLElement | null>;
  itemElementsRef: RefObject<Map<TKey, HTMLElement>>;
  insetsRef: RefObject<CoreViewportInsets>;
  findItemIndex: (key: TKey) => number;
  getItemKeyAtIndex: (index: number) => TKey | undefined;
  onActivityChange: () => void;
  onUserScroll?: (activity: MessageListScrollActivity) => void;
}

const idleActivity = (): MessageListScrollActivity => ({
  phase: "idle",
  owner: "none",
  cause: null,
  direction: null,
});

const getOwnerForCause = (
  cause: MessageListCommandCause,
): MessageListScrollOwner => (cause === "imperative" ? "command" : "automatic");

export const useCoreScrollController = <TKey extends Key>({
  virtualizer,
  scrollerRef,
  itemElementsRef,
  insetsRef,
  findItemIndex,
  getItemKeyAtIndex,
  onActivityChange,
  onUserScroll,
}: UseCoreScrollControllerOptions<TKey>) => {
  const activityRef = useRef<MessageListScrollActivity>(idleActivity());
  const previousOffsetRef = useRef(0);
  const taskRef = useRef<ScrollTask | undefined>(undefined);

  const setActivity = useMemoizedFn((next: MessageListScrollActivity) => {
    const previous = activityRef.current;
    if (
      previous.phase === next.phase &&
      previous.owner === next.owner &&
      previous.cause === next.cause &&
      previous.direction === next.direction
    ) {
      return;
    }
    activityRef.current = next;
    onActivityChange();
  });

  const stopNativeScroll = useMemoizedFn(() => {
    const scroller = scrollerRef.current;
    if (!scroller) {
      return;
    }
    virtualizer.scrollToOffset(scroller.scrollTop, { behavior: "auto" });
  });

  const cancelPendingScroll = useMemoizedFn(
    (reason: MessageListScrollCancelReason, stopNative = true) => {
      const task = taskRef.current;
      if (!task) {
        return;
      }
      window.cancelAnimationFrame(task.frameId);
      window.clearTimeout(task.timeoutId);
      taskRef.current = undefined;
      if (stopNative) {
        stopNativeScroll();
      }
      setActivity(idleActivity());
      task.resolve({ status: "cancelled", reason });
    },
  );
  const hasPendingScroll = useMemoizedFn(() => taskRef.current !== undefined);

  const runScrollTask = useMemoizedFn(
    (
      start: () => void,
      frame: (frameCount: number) => ScrollFrameResult,
      cause: MessageListCommandCause,
    ) => {
      cancelPendingScroll("superseded");
      setActivity({
        phase: "settling",
        owner: getOwnerForCause(cause),
        cause,
        direction: null,
      });

      return new Promise<MessageListScrollResult>((resolve) => {
        let frameCount = 0;
        let stableFrameCount = 0;
        let previousMetric: number | undefined;

        const finish = (result: MessageListScrollResult) => {
          const task = taskRef.current;
          if (task?.resolve !== resolve) {
            return;
          }
          window.cancelAnimationFrame(task.frameId);
          window.clearTimeout(task.timeoutId);
          taskRef.current = undefined;
          if (result.status !== "settled") {
            stopNativeScroll();
          }
          if (result.status === "settled" && virtualizer.isScrolling) {
            setActivity({
              ...activityRef.current,
              phase: "scrolling",
            });
          } else {
            setActivity(idleActivity());
          }
          resolve(result);
        };

        const settle = () => {
          frameCount += 1;
          let result: ScrollFrameResult;
          try {
            result = frame(frameCount);
          } catch (error) {
            finish({ status: "failed", error });
            return;
          }

          if (result.status !== "pending") {
            finish(result);
            return;
          }
          const metricIsStable =
            Number.isFinite(result.metric) &&
            previousMetric !== undefined &&
            Number.isFinite(previousMetric) &&
            Math.abs(result.metric - previousMetric) <= CORE_OFFSET_EPSILON;
          stableFrameCount = metricIsStable ? stableFrameCount + 1 : 0;
          previousMetric = result.metric;
          if (stableFrameCount >= REQUIRED_STABLE_FRAME_COUNT) {
            finish({ status: "settled" });
            return;
          }

          const task = taskRef.current;
          if (task?.resolve === resolve) {
            task.frameId = window.requestAnimationFrame(settle);
          }
        };

        const task: ScrollTask = { frameId: 0, timeoutId: 0, resolve };
        taskRef.current = task;
        task.timeoutId = window.setTimeout(
          () => finish({ status: "timeout" }),
          MAX_SCROLL_SETTLE_MS,
        );
        try {
          start();
          task.frameId = window.requestAnimationFrame(settle);
        } catch (error) {
          finish({ status: "failed", error });
        }
      });
    },
  );

  const scrollToKey = useMemoizedFn(
    (
      targetKey: TKey,
      options: MessageListScrollOptions = {},
    ): Promise<MessageListScrollResult> => {
      const initialIndex = findItemIndex(targetKey);
      if (initialIndex < 0) {
        cancelPendingScroll("superseded");
        return Promise.resolve({ status: "not-found" });
      }

      const alignment = options.align ?? "auto";
      const hasOffsetCorrection =
        alignment !== "auto" &&
        options.offset !== undefined &&
        Math.abs(options.offset) > CORE_OFFSET_EPSILON;
      const cause = options.cause ?? "imperative";
      let didApplyAnimatedCorrection = false;

      return runScrollTask(
        () => {
          virtualizer.scrollToIndex(initialIndex, {
            align: alignment,
            behavior: hasOffsetCorrection ? "auto" : options.behavior,
          });
        },
        (frameCount) => {
          const targetIndex = findItemIndex(targetKey);
          if (targetIndex < 0) {
            return { status: "not-found" };
          }
          const scroller = scrollerRef.current;
          if (!scroller?.clientHeight) {
            return { status: "pending", metric: Number.NaN };
          }
          const targetElement = itemElementsRef.current.get(targetKey);
          if (!targetElement) {
            if (
              options.behavior !== "smooth" ||
              (!virtualizer.isScrolling && frameCount > 2)
            ) {
              virtualizer.scrollToIndex(targetIndex, {
                align: alignment,
                behavior: "auto",
              });
            }
            return { status: "pending", metric: Number.NaN };
          }

          const metrics = getCoreAlignmentMetrics(
            scroller,
            targetElement,
            options,
            insetsRef.current,
          );
          if (!metrics.aligned) {
            const behavior: MessageListScrollBehavior =
              !didApplyAnimatedCorrection && options.behavior === "smooth"
                ? "smooth"
                : "auto";
            if (behavior !== "smooth" || !virtualizer.isScrolling) {
              didApplyAnimatedCorrection = true;
              virtualizer.scrollToOffset(
                scroller.scrollTop + metrics.correction,
                { behavior },
              );
            }
            return { status: "pending", metric: Number.NaN };
          }
          return { status: "pending", metric: metrics.metric };
        },
        cause,
      );
    },
  );

  const scrollToIndex = useMemoizedFn(
    (requestedIndex: number | "LAST", options?: MessageListScrollOptions) => {
      const index =
        requestedIndex === "LAST"
          ? virtualizer.options.count - 1
          : requestedIndex;
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= virtualizer.options.count
      ) {
        cancelPendingScroll("superseded");
        return Promise.resolve<MessageListScrollResult>({
          status: "not-found",
        });
      }
      const itemKey = getItemKeyAtIndex(index);
      if (itemKey === undefined) {
        cancelPendingScroll("superseded");
        return Promise.resolve<MessageListScrollResult>({
          status: "not-found",
        });
      }
      return scrollToKey(itemKey, options);
    },
  );

  const scrollToAbsoluteOffset = useMemoizedFn(
    (requestedOffset: number, options: MessageListOffsetScrollOptions = {}) => {
      if (!Number.isFinite(requestedOffset)) {
        cancelPendingScroll("superseded");
        return Promise.resolve<MessageListScrollResult>({
          status: "failed",
          error: new RangeError("scroll offset must be finite"),
        });
      }
      const cause = options.cause ?? "imperative";
      return runScrollTask(
        () =>
          virtualizer.scrollToOffset(requestedOffset, {
            behavior: options.behavior,
          }),
        (frameCount) => {
          const scroller = scrollerRef.current;
          if (!scroller?.clientHeight) {
            return { status: "pending", metric: Number.NaN };
          }
          const target = Math.max(
            0,
            Math.min(
              requestedOffset,
              Math.max(scroller.scrollHeight - scroller.clientHeight, 0),
            ),
          );
          if (Math.abs(scroller.scrollTop - target) > CORE_OFFSET_EPSILON) {
            if (
              options.behavior !== "smooth" ||
              (!virtualizer.isScrolling && frameCount > 2)
            ) {
              virtualizer.scrollToOffset(target, { behavior: "auto" });
            }
            return { status: "pending", metric: Number.NaN };
          }
          return { status: "pending", metric: scroller.scrollTop };
        },
        cause,
      );
    },
  );

  const scrollBy = useMemoizedFn(
    (delta: number, options: MessageListOffsetScrollOptions = {}) => {
      const currentOffset =
        scrollerRef.current?.scrollTop ?? virtualizer.scrollOffset ?? 0;
      return scrollToAbsoluteOffset(currentOffset + delta, options);
    },
  );

  const scrollToEnd = useMemoizedFn(
    (options: MessageListOffsetScrollOptions = {}) => {
      const cause = options.cause ?? "imperative";
      return runScrollTask(
        () => virtualizer.scrollToEnd({ behavior: options.behavior }),
        (frameCount) => {
          const scroller = scrollerRef.current;
          if (!scroller?.clientHeight) {
            return { status: "pending", metric: Number.NaN };
          }
          if (getCoreDistanceFromEnd(virtualizer) > CORE_OFFSET_EPSILON) {
            if (
              options.behavior !== "smooth" ||
              (!virtualizer.isScrolling && frameCount > 2)
            ) {
              virtualizer.scrollToEnd({ behavior: "auto" });
            }
            return { status: "pending", metric: Number.NaN };
          }
          return { status: "pending", metric: scroller.scrollTop };
        },
        cause,
      );
    },
  );

  const syncActivity = useMemoizedFn((isScrolling: boolean, offset: number) => {
    const previousOffset = previousOffsetRef.current;
    previousOffsetRef.current = offset;
    const direction =
      Math.abs(offset - previousOffset) <= CORE_OFFSET_EPSILON
        ? activityRef.current.direction
        : offset > previousOffset
          ? "toward-end"
          : "toward-start";
    if (isScrolling || taskRef.current) {
      const current = activityRef.current;
      const nextActivity: MessageListScrollActivity = {
        ...current,
        phase: isScrolling ? "scrolling" : "settling",
        direction,
      };
      setActivity(nextActivity);
      if (nextActivity.owner === "user") {
        onUserScroll?.(nextActivity);
      }
    } else if (activityRef.current.phase !== "idle") {
      if (activityRef.current.owner === "user") {
        onUserScroll?.(activityRef.current);
      }
      setActivity(idleActivity());
    }
  });

  const handleUserInput = useMemoizedFn(() => {
    cancelPendingScroll("user-input");
    setActivity({
      phase: "settling",
      owner: "user",
      cause: "user-input",
      direction: activityRef.current.direction,
    });
  });

  const handleUserInputQuiet = useMemoizedFn(() => {
    if (
      activityRef.current.owner === "user" &&
      !virtualizer.isScrolling &&
      !taskRef.current
    ) {
      onUserScroll?.(activityRef.current);
      setActivity(idleActivity());
    }
  });

  const beginAutomaticActivity = useMemoizedFn(
    (cause: Exclude<MessageListCommandCause, "imperative">) => {
      if (
        activityRef.current.owner === "user" ||
        activityRef.current.owner === "command"
      ) {
        return false;
      }
      setActivity({
        phase: "settling",
        owner: "automatic",
        cause,
        direction: activityRef.current.direction,
      });
      return true;
    },
  );

  const finishAutomaticActivity = useMemoizedFn(() => {
    if (activityRef.current.owner === "automatic" && !taskRef.current) {
      setActivity(idleActivity());
    }
  });

  useCoreUserInput(scrollerRef, handleUserInput, handleUserInputQuiet);

  return useMemo(
    () => ({
      activityRef,
      beginAutomaticActivity,
      cancelPendingScroll,
      finishAutomaticActivity,
      hasPendingScroll,
      scrollBy,
      scrollToEnd,
      scrollToIndex,
      scrollToKey,
      scrollToOffset: scrollToAbsoluteOffset,
      syncActivity,
    }),
    [
      beginAutomaticActivity,
      cancelPendingScroll,
      finishAutomaticActivity,
      hasPendingScroll,
      scrollBy,
      scrollToAbsoluteOffset,
      scrollToEnd,
      scrollToIndex,
      scrollToKey,
      syncActivity,
    ],
  );
};
