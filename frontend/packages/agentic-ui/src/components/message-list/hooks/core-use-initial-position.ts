/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useLayoutEffect, useRef, type Key } from "react";

import type {
  MessageListHandle,
  MessageListPersistedState,
  MessageListScrollResult,
  MessageListTarget,
} from "../types/core";
import { useCommittedLatest } from "./use-committed-latest";

type InitialCommands<TKey extends Key> = Pick<
  MessageListHandle<TKey>,
  "scrollToEnd" | "scrollToIndex" | "scrollToKey" | "scrollToOffset"
>;

interface UseCoreInitialPositionOptions<TKey extends Key> {
  active: boolean;
  itemCount: number;
  viewportHeight: number | undefined;
  slotsReady: boolean;
  initialTarget: MessageListTarget<TKey>;
  restoredState: MessageListPersistedState<TKey> | undefined;
  findItemIndex: (key: TKey) => number;
  commands: InitialCommands<TKey>;
  onSettled: ((result: MessageListScrollResult) => void) | undefined;
}

export const useCoreInitialPosition = <TKey extends Key>({
  active,
  itemCount,
  viewportHeight,
  slotsReady,
  initialTarget,
  restoredState,
  findItemIndex,
  commands,
  onSettled,
}: UseCoreInitialPositionOptions<TKey>) => {
  const didRunRef = useRef(false);
  const commandEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const pendingResultRef = useRef<MessageListScrollResult | undefined>(
    undefined,
  );
  const activeRef = useCommittedLatest(active);
  const onSettledRef = useCommittedLatest(onSettled);
  const targetRef = useCommittedLatest(initialTarget);
  const restoredStateRef = useCommittedLatest(restoredState);
  const findItemIndexRef = useCommittedLatest(findItemIndex);
  const commandsRef = useCommittedLatest(commands);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      didRunRef.current = false;
      commandEpochRef.current += 1;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: committed refs intentionally supply current async collaborators without restarting the one-shot initial command.
  useLayoutEffect(() => {
    if (itemCount === 0) {
      didRunRef.current = false;
      commandEpochRef.current += 1;
      return;
    }
    if (!active) {
      return;
    }
    if (!viewportHeight || !slotsReady || didRunRef.current) {
      return;
    }
    didRunRef.current = true;
    const commandEpoch = ++commandEpochRef.current;
    let result: Promise<MessageListScrollResult>;
    const savedState = restoredStateRef.current;
    const target = targetRef.current;
    const currentCommands = commandsRef.current;
    if (savedState?.atEnd) {
      result = currentCommands.scrollToEnd({
        behavior: "auto",
        cause: "restore",
      });
    } else if (
      savedState?.anchor &&
      findItemIndexRef.current(savedState.anchor.itemKey) >= 0
    ) {
      result = currentCommands.scrollToKey(savedState.anchor.itemKey, {
        align: "start",
        behavior: "instant",
        offset: savedState.anchor.viewportOffset,
        cause: "restore",
      });
    } else if (target.kind === "index") {
      result = currentCommands.scrollToIndex(target.index, {
        ...target.options,
        cause: "initial-target",
      });
    } else if (target.kind === "key") {
      result = currentCommands.scrollToKey(target.key, {
        ...target.options,
        cause: "initial-target",
      });
    } else {
      result = currentCommands.scrollToEnd({
        behavior: target.behavior,
        cause: "initial-target",
      });
    }

    void result.then((scrollResult) => {
      if (!mountedRef.current || commandEpoch !== commandEpochRef.current) {
        return;
      }
      if (
        scrollResult.status === "cancelled" &&
        scrollResult.reason === "inactive"
      ) {
        didRunRef.current = false;
        return;
      }
      if (activeRef.current) {
        onSettledRef.current?.(scrollResult);
      } else {
        pendingResultRef.current = scrollResult;
      }
    });
  }, [active, itemCount, slotsReady, viewportHeight]);

  useEffect(() => {
    if (!active || !pendingResultRef.current) {
      return;
    }
    const result = pendingResultRef.current;
    pendingResultRef.current = undefined;
    onSettledRef.current?.(result);
  }, [active, onSettledRef]);

  return didRunRef;
};
