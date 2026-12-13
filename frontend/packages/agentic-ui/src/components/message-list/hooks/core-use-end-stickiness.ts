/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useLayoutEffect, useMemo, useRef, type Key } from "react";

import { useMemoizedFn } from "ahooks";

import type {
  MessageListCommandCause,
  MessageListHandle,
  MessageListOffsetScrollOptions,
  MessageListScrollActivity,
  MessageListScrollOptions,
  MessageListScrollResult,
} from "../types/core";
import {
  getCoreDistanceFromEnd,
  type CoreListVirtualizer,
} from "../internal/core-geometry";
import { useCommittedLatest } from "./use-committed-latest";

type EndStickinessCommands<TKey extends Key> = Pick<
  MessageListHandle<TKey>,
  | "scrollBy"
  | "scrollToEnd"
  | "scrollToIndex"
  | "scrollToKey"
  | "scrollToOffset"
>;

interface UseCoreEndStickinessOptions<TKey extends Key> {
  active: boolean;
  atEndThreshold: number;
  commands: EndStickinessCommands<TKey>;
  initiallySticky: boolean;
  virtualizer: CoreListVirtualizer;
}

const getCause = (options: { cause?: MessageListCommandCause } | undefined) =>
  options?.cause ?? "imperative";

const preservesIntent = (cause: MessageListCommandCause) =>
  cause === "layout-adjustment";

export const useCoreEndStickiness = <TKey extends Key>({
  active,
  atEndThreshold,
  commands,
  initiallySticky,
  virtualizer,
}: UseCoreEndStickinessOptions<TKey>) => {
  const stickyToEndRef = useRef(active && initiallySticky);
  const previousActiveRef = useRef(active);
  const hasBeenActiveRef = useRef(active);
  const transitionEpochRef = useRef(0);
  const activeRef = useCommittedLatest(active);

  const beginTransition = useMemoizedFn((next: boolean) => {
    transitionEpochRef.current += 1;
    stickyToEndRef.current = next;
    return transitionEpochRef.current;
  });

  const finishCommand = useMemoizedFn(
    (
      result: MessageListScrollResult,
      epoch: number,
      cause: MessageListCommandCause,
      endsAtEnd: boolean,
      previousSticky: boolean,
    ) => {
      if (!activeRef.current || epoch !== transitionEpochRef.current) {
        return result;
      }
      if (result.status === "not-found") {
        stickyToEndRef.current = previousSticky;
        return result;
      }
      if (result.status !== "settled" || preservesIntent(cause)) {
        return result;
      }
      stickyToEndRef.current =
        endsAtEnd ||
        (cause === "imperative" &&
          getCoreDistanceFromEnd(virtualizer) <= atEndThreshold);
      return result;
    },
  );

  const runCommand = useMemoizedFn(
    (
      command: () => Promise<MessageListScrollResult>,
      cause: MessageListCommandCause,
      endsAtEnd: boolean,
    ) => {
      const previousSticky = stickyToEndRef.current;
      if (preservesIntent(cause)) {
        return command();
      }
      const epoch = beginTransition(endsAtEnd && previousSticky);
      return command().then((result) =>
        finishCommand(result, epoch, cause, endsAtEnd, previousSticky),
      );
    },
  );

  const scrollToKey = useMemoizedFn(
    (key: TKey, options?: MessageListScrollOptions) =>
      runCommand(
        () => commands.scrollToKey(key, options),
        getCause(options),
        false,
      ),
  );
  const scrollToIndex = useMemoizedFn(
    (index: number | "LAST", options?: MessageListScrollOptions) =>
      runCommand(
        () => commands.scrollToIndex(index, options),
        getCause(options),
        false,
      ),
  );
  const scrollToOffset = useMemoizedFn(
    (offset: number, options?: MessageListOffsetScrollOptions) =>
      runCommand(
        () => commands.scrollToOffset(offset, options),
        getCause(options),
        false,
      ),
  );
  const scrollBy = useMemoizedFn(
    (delta: number, options?: MessageListOffsetScrollOptions) =>
      runCommand(
        () => commands.scrollBy(delta, options),
        getCause(options),
        false,
      ),
  );
  const scrollToEnd = useMemoizedFn(
    (options?: MessageListOffsetScrollOptions) =>
      runCommand(() => commands.scrollToEnd(options), getCause(options), true),
  );

  const syncUserGeometry = useMemoizedFn(
    (activity: MessageListScrollActivity) => {
      if (!activeRef.current || activity.owner !== "user") {
        return;
      }
      const distanceFromEnd = getCoreDistanceFromEnd(virtualizer);
      if (distanceFromEnd > atEndThreshold) {
        beginTransition(false);
      } else if (
        activity.direction === "toward-end" &&
        distanceFromEnd <= atEndThreshold
      ) {
        beginTransition(true);
      }
    },
  );

  useLayoutEffect(() => {
    const wasActive = previousActiveRef.current;
    previousActiveRef.current = active;
    if (!active) {
      transitionEpochRef.current += 1;
      stickyToEndRef.current = false;
      return;
    }
    if (!wasActive && !hasBeenActiveRef.current) {
      hasBeenActiveRef.current = true;
      transitionEpochRef.current += 1;
      stickyToEndRef.current = initiallySticky;
    }
  }, [active, initiallySticky]);

  const stickyCommands = useMemo<EndStickinessCommands<TKey>>(
    () => ({
      scrollBy,
      scrollToEnd,
      scrollToIndex,
      scrollToKey,
      scrollToOffset,
    }),
    [scrollBy, scrollToEnd, scrollToIndex, scrollToKey, scrollToOffset],
  );

  return { stickyCommands, stickyToEndRef, syncUserGeometry };
};
