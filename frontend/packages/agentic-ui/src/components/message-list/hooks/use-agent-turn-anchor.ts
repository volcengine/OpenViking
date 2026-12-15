/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  useEffect,
  useRef,
  useState,
  type Key,
  type MutableRefObject,
} from "react";

import type {
  ChatMessageListHandle,
  ChatMessageListRun,
  ChatMessageListTurnAnchorOptions,
} from "../types/chat";
import type {
  MessageListHandle,
  MessageListScrollLocation,
  MessageListScrollResult,
} from "../types/core";
import { useCommittedCallback } from "./use-committed-callback";
import { useCommittedLatest } from "./use-committed-latest";

const DEFAULT_TALLER_THAN = 160;
const DEFAULT_VISIBLE_HEIGHT = 96;

const shouldRetryTurnAnchor = (result: MessageListScrollResult) =>
  result.status === "not-found" ||
  result.status === "failed" ||
  result.status === "timeout" ||
  (result.status === "cancelled" && result.reason === "inactive");

interface UseAgentTurnAnchorOptions<TKey extends Key> {
  active: boolean;
  anchorItemPresent: boolean;
  canResolveMissingAnchor: boolean;
  coreRef: MutableRefObject<MessageListHandle<TKey> | null>;
  initialConsumedRunKey?: Key;
  initialReady: boolean;
  listKey: Key;
  run: ChatMessageListRun<TKey> | null | undefined;
  scrollToKey: ChatMessageListHandle<TKey>["scrollToKey"];
  turnAnchor: false | ChatMessageListTurnAnchorOptions | undefined;
}

export function useAgentTurnAnchor<TKey extends Key>({
  active,
  anchorItemPresent,
  canResolveMissingAnchor,
  coreRef,
  initialConsumedRunKey,
  initialReady,
  listKey,
  run,
  scrollToKey,
  turnAnchor,
}: UseAgentTurnAnchorOptions<TKey>) {
  const appliedRunKeysRef = useRef(new Set<Key>());
  const previousListKeyRef = useRef(listKey);
  const previousRunKeyRef = useRef<Key | undefined>(run?.runKey);
  const [followLease, setFollowLease] = useState<{
    listKey: Key;
    runKey: Key | undefined;
  } | null>(null);
  const enabled = turnAnchor !== false;
  const options = turnAnchor || {};
  const mode = options.mode ?? "top";
  const currentRunRef = useCommittedLatest({
    listKey,
    runKey: run?.runKey,
  });
  const isCurrentRun = useCommittedCallback(
    (requestListKey: Key, requestRunKey: Key) =>
      Object.is(currentRunRef.current.listKey, requestListKey) &&
      Object.is(currentRunRef.current.runKey, requestRunKey),
  );
  const releaseRetryableClaim = useCommittedCallback(
    (
      requestListKey: Key,
      requestRunKey: Key,
      result: MessageListScrollResult,
    ) => {
      if (
        shouldRetryTurnAnchor(result) &&
        isCurrentRun(requestListKey, requestRunKey)
      ) {
        appliedRunKeysRef.current.delete(requestRunKey);
      }
    },
  );

  const applyClamp = useCommittedCallback(
    async (
      handle: MessageListHandle<TKey>,
      anchorItemKey: TKey,
      requireAligned: boolean,
    ) => {
      if (options.clamp === false) {
        return;
      }
      const element = handle.getItemElement(anchorItemKey);
      const scroller = handle.getScrollElement();
      if (!element || !scroller) {
        return;
      }
      const elementRect = element.getBoundingClientRect();
      const location = handle.getScrollLocation();
      if (requireAligned) {
        const viewportOffset =
          elementRect.top -
          scroller.getBoundingClientRect().top -
          location.viewportStartInset;
        if (Math.abs(viewportOffset - (options.offset ?? 0)) > 2) {
          return;
        }
      }
      const tallerThan = options.clamp?.tallerThan ?? DEFAULT_TALLER_THAN;
      const visibleHeight = Math.max(
        0,
        options.clamp?.visibleHeight ?? DEFAULT_VISIBLE_HEIGHT,
      );
      if (
        elementRect.height <= tallerThan ||
        elementRect.height <= visibleHeight
      ) {
        return;
      }
      await handle.scrollBy(elementRect.height - visibleHeight, {
        behavior: options.behavior ?? "instant",
        cause: "turn-anchor",
      });
    },
  );

  useEffect(() => {
    if (!Object.is(previousListKeyRef.current, listKey)) {
      previousListKeyRef.current = listKey;
      appliedRunKeysRef.current.clear();
      setFollowLease(null);
    }
  }, [listKey]);

  useEffect(() => {
    if (!Object.is(previousRunKeyRef.current, run?.runKey)) {
      previousRunKeyRef.current = run?.runKey;
      setFollowLease(null);
    }
  }, [run?.runKey]);

  useEffect(() => {
    if (
      !active ||
      !enabled ||
      !initialReady ||
      run?.status !== "running" ||
      (mode === "top" && !anchorItemPresent && !canResolveMissingAnchor) ||
      appliedRunKeysRef.current.has(run.runKey)
    ) {
      return;
    }
    const handle = coreRef.current;
    if (!handle) {
      return;
    }
    appliedRunKeysRef.current.add(run.runKey);
    const consumedByInitialTarget =
      initialConsumedRunKey !== undefined &&
      Object.is(initialConsumedRunKey, run.runKey);

    if (mode === "bottom") {
      if (consumedByInitialTarget) {
        return;
      }
      const requestListKey = listKey;
      const requestRunKey = run.runKey;
      void handle
        .scrollToEnd({
          behavior: options.behavior ?? "instant",
          cause: "turn-anchor",
        })
        .then((result) =>
          releaseRetryableClaim(requestListKey, requestRunKey, result),
        )
        .catch(() => {
          if (isCurrentRun(requestListKey, requestRunKey)) {
            appliedRunKeysRef.current.delete(requestRunKey);
          }
        });
      return;
    }

    if (consumedByInitialTarget) {
      void applyClamp(handle, run.anchorItemKey, true).catch(() => undefined);
      return;
    }

    const requestListKey = listKey;
    const requestRunKey = run.runKey;
    void scrollToKey(run.anchorItemKey, {
      align: "start",
      behavior: options.behavior ?? "instant",
      cause: "turn-anchor",
      offset: options.offset ?? 0,
    })
      .then(async (result) => {
        releaseRetryableClaim(requestListKey, requestRunKey, result);
        if (!isCurrentRun(requestListKey, requestRunKey)) {
          return;
        }
        if (result.status !== "settled") {
          return;
        }
        await applyClamp(handle, run.anchorItemKey, false);
      })
      .catch(() => {
        if (isCurrentRun(requestListKey, requestRunKey)) {
          appliedRunKeysRef.current.delete(requestRunKey);
        }
      });
  }, [
    active,
    anchorItemPresent,
    applyClamp,
    canResolveMissingAnchor,
    coreRef,
    enabled,
    initialReady,
    isCurrentRun,
    initialConsumedRunKey,
    listKey,
    mode,
    options.behavior,
    options.offset,
    run,
    releaseRetryableClaim,
    scrollToKey,
  ]);

  const evaluateLocation = useCommittedCallback(
    (location: MessageListScrollLocation) => {
      if (
        followLease !== null &&
        Object.is(followLease.listKey, listKey) &&
        Object.is(followLease.runKey, run?.runKey) &&
        location.activity.owner === "user" &&
        location.activity.direction === "toward-start"
      ) {
        setFollowLease(null);
      }
    },
  );

  const grantBottomFollowLease = useCommittedCallback(() => {
    setFollowLease({ listKey, runKey: run?.runKey });
  });
  const revokeBottomFollowLease = useCommittedCallback(() => {
    setFollowLease(null);
  });

  const bottomFollowLease =
    followLease !== null &&
    Object.is(followLease.listKey, listKey) &&
    Object.is(followLease.runKey, run?.runKey);

  const topAnchorLocksFollow =
    active &&
    enabled &&
    mode === "top" &&
    run?.status === "running" &&
    !bottomFollowLease;
  const needsTailRunway = topAnchorLocksFollow && run?.status === "running";

  return {
    evaluateLocation,
    grantBottomFollowLease,
    revokeBottomFollowLease,
    needsTailRunway,
    topAnchorLocksFollow,
  };
}
