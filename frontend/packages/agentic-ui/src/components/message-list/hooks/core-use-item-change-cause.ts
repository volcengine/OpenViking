/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  useLayoutEffect,
  useMemo,
  useRef,
  type Key,
  type RefObject,
} from "react";

import type { MessageListFollowOutput } from "../types/core";

export type CoreAutomaticChangeCause = "follow-output" | "layout-adjustment";

interface UseCoreItemChangeCauseOptions<TItem, TKey extends Key> {
  items: readonly TItem[];
  getItemKey: (item: TItem, index: number) => TKey;
  itemIndexByKey: ReadonlyMap<TKey, number>;
  active: boolean;
  followOutput: MessageListFollowOutput;
  stickyToEndRef: RefObject<boolean>;
}

export const useCoreItemChangeCause = <TItem, TKey extends Key>({
  items,
  getItemKey,
  itemIndexByKey,
  active,
  followOutput,
  stickyToEndRef,
}: UseCoreItemChangeCauseOptions<TItem, TKey>) => {
  const pendingCauseRef = useRef<CoreAutomaticChangeCause | undefined>(
    undefined,
  );
  const previousEdgesRef = useRef<
    | {
        count: number;
        first: TKey | undefined;
        last: TKey | undefined;
      }
    | undefined
  >(undefined);
  let renderedCause: CoreAutomaticChangeCause | undefined;
  let appendFollowRequest:
    | { behavior: Exclude<MessageListFollowOutput, false> }
    | undefined;
  const nextEdges = useMemo(
    () => ({
      count: items.length,
      first: items.length > 0 ? getItemKey(items[0], 0) : undefined,
      last:
        items.length > 0
          ? getItemKey(items[items.length - 1], items.length - 1)
          : undefined,
    }),
    [getItemKey, items],
  );
  const previousEdges = previousEdgesRef.current;
  if (previousEdges) {
    const didAppend =
      nextEdges.count > previousEdges.count &&
      nextEdges.first === previousEdges.first &&
      previousEdges.last !== undefined &&
      itemIndexByKey.get(previousEdges.last) === previousEdges.count - 1;
    const didChangeEdges =
      nextEdges.count !== previousEdges.count ||
      nextEdges.first !== previousEdges.first ||
      nextEdges.last !== previousEdges.last;
    if (didAppend && active && followOutput && stickyToEndRef.current) {
      renderedCause = "follow-output";
      appendFollowRequest = { behavior: followOutput };
    } else if (didChangeEdges) {
      renderedCause = "layout-adjustment";
    }
  }
  const token = { cause: renderedCause, consumed: false };
  useLayoutEffect(() => {
    previousEdgesRef.current = nextEdges;
  }, [nextEdges]);
  const consumeRenderedCause = () => {
    if (token.consumed) {
      return undefined;
    }
    token.consumed = true;
    return token.cause;
  };
  return { appendFollowRequest, consumeRenderedCause, pendingCauseRef };
};
