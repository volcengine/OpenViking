/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type ForwardedRef,
  type Key,
  type MutableRefObject,
} from "react";

import { useUnmount } from "ahooks";

import type {
  ChatMessageListHandle,
  ChatMessageListMissingKeyResolver,
} from "../types/chat";
import type {
  MessageListHandle,
  MessageListScrollOptions,
  MessageListScrollResult,
} from "../types/core";
import { hasSameChatScrollIntent } from "../internal/chat-scroll-intent";
import { useCommittedCallback } from "./use-committed-callback";
import { useCommittedLatest } from "./use-committed-latest";

const DEFAULT_RESOLVE_TIMEOUT = 10_000;

interface PendingNavigation<TKey extends Key> {
  controller: AbortController;
  finished: boolean;
  key: TKey;
  options: MessageListScrollOptions | undefined;
  promise: Promise<MessageListScrollResult>;
  resolve: (result: MessageListScrollResult) => void;
  resolverFinished: boolean;
  timer: ReturnType<typeof setTimeout>;
}

interface UseAsyncKeyNavigationOptions<TItem, TKey extends Key> {
  active: boolean;
  coreRef: MutableRefObject<MessageListHandle<TKey> | null>;
  forwardedRef: ForwardedRef<ChatMessageListHandle<TKey>>;
  getItemKey: (item: TItem, index: number) => TKey;
  items: readonly TItem[];
  listKey: Key;
  resolver: ChatMessageListMissingKeyResolver<TKey> | undefined;
}

const cancelled = (
  reason:
    | "superseded"
    | "user-input"
    | "manual"
    | "inactive"
    | "list-change"
    | "unmount",
): MessageListScrollResult => ({ status: "cancelled", reason });

const SCROLL_KEYS = new Set([
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "End",
  "Home",
  "PageDown",
  "PageUp",
  " ",
]);

const isEditableTarget = (target: EventTarget | null) => {
  const element = target instanceof HTMLElement ? target : null;
  return Boolean(
    element?.isContentEditable ||
      element?.closest("input, textarea, select, [contenteditable='true']"),
  );
};

export function useAsyncKeyNavigation<TItem, TKey extends Key>({
  active,
  coreRef,
  forwardedRef,
  getItemKey,
  items,
  listKey,
  resolver,
}: UseAsyncKeyNavigationOptions<TItem, TKey>) {
  const pendingRef = useRef<PendingNavigation<TKey> | null>(null);
  const previousListKeyRef = useRef(listKey);
  const resolverRef = useCommittedLatest(resolver);
  const listKeyRef = useCommittedLatest(listKey);
  const keyIndex = useMemo(() => {
    const next = new Map<TKey, number>();
    items.forEach((item, index) => next.set(getItemKey(item, index), index));
    return next;
  }, [getItemKey, items]);
  const keyIndexRef = useCommittedLatest(keyIndex);
  const boundaryRef = useCommittedLatest({
    firstKey: items.length === 0 ? undefined : getItemKey(items[0], 0),
    lastKey:
      items.length === 0
        ? undefined
        : getItemKey(items[items.length - 1], items.length - 1),
  });

  const finish = useCommittedCallback(
    (task: PendingNavigation<TKey>, result: MessageListScrollResult) => {
      if (task.finished) {
        return;
      }
      task.finished = true;
      clearTimeout(task.timer);
      if (pendingRef.current === task) {
        pendingRef.current = null;
      }
      task.resolve(result);
    },
  );

  const cancelPending = useCommittedCallback(
    (
      reason:
        | "superseded"
        | "user-input"
        | "manual"
        | "inactive"
        | "list-change"
        | "unmount",
    ) => {
      const task = pendingRef.current;
      if (!task) {
        return;
      }
      task.controller.abort(reason);
      coreRef.current?.cancelScroll();
      finish(task, cancelled(reason));
    },
  );

  const attemptResolvedNavigation = useCommittedCallback(
    (task: PendingNavigation<TKey>) => {
      if (
        task.finished ||
        !task.resolverFinished ||
        pendingRef.current !== task ||
        !keyIndexRef.current.has(task.key)
      ) {
        return;
      }
      const handle = coreRef.current;
      if (!handle) {
        finish(task, cancelled("inactive"));
        return;
      }
      // The resolver timeout covers discovery and the controlled items commit.
      // Once the key exists, the core command owns its own settle/timeout policy.
      clearTimeout(task.timer);
      let command: Promise<MessageListScrollResult>;
      try {
        command = handle.scrollToKey(task.key, task.options);
      } catch (error) {
        finish(task, { status: "failed", error });
        return;
      }
      void command
        .then((result) => finish(task, result))
        .catch((error: unknown) => finish(task, { status: "failed", error }));
    },
  );

  const scrollToKey = useCommittedCallback(
    (
      key: TKey,
      options?: MessageListScrollOptions,
    ): Promise<MessageListScrollResult> => {
      const existing = pendingRef.current;
      if (
        existing &&
        Object.is(existing.key, key) &&
        hasSameChatScrollIntent(existing.options, options)
      ) {
        return existing.promise;
      }
      cancelPending("superseded");

      const handle = coreRef.current;
      if (!active || !handle) {
        return Promise.resolve(cancelled("inactive"));
      }
      if (keyIndexRef.current.has(key) || !resolverRef.current) {
        try {
          return handle
            .scrollToKey(key, options)
            .catch((error: unknown) => ({ status: "failed", error }));
        } catch (error) {
          return Promise.resolve({ status: "failed", error });
        }
      }

      const controller = new AbortController();
      let resolvePromise!: (result: MessageListScrollResult) => void;
      const promise = new Promise<MessageListScrollResult>((resolve) => {
        resolvePromise = resolve;
      });
      const timeoutMs = Math.max(
        0,
        resolverRef.current.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT,
      );
      const task: PendingNavigation<TKey> = {
        controller,
        finished: false,
        key,
        options,
        promise,
        resolve: resolvePromise,
        resolverFinished: false,
        timer: setTimeout(() => {
          controller.abort("timeout");
          finish(task, { status: "timeout" });
        }, timeoutMs),
      };
      pendingRef.current = task;

      const boundary = boundaryRef.current;
      let resolution: boolean | PromiseLike<boolean>;
      try {
        resolution = resolverRef.current.resolve({
          key,
          listKey: listKeyRef.current,
          firstKey: boundary.firstKey,
          lastKey: boundary.lastKey,
          signal: controller.signal,
        });
      } catch (error) {
        finish(task, { status: "failed", error });
        return promise;
      }

      void Promise.resolve(resolution).then(
        (found) => {
          if (task.finished) {
            return;
          }
          if (!found) {
            finish(task, { status: "not-found" });
            return;
          }
          task.resolverFinished = true;
          attemptResolvedNavigation(task);
        },
        (error: unknown) => {
          if (!task.finished) {
            finish(task, { status: "failed", error });
          }
        },
      );
      return promise;
    },
  );

  useEffect(() => {
    const task = pendingRef.current;
    if (task && keyIndex.has(task.key)) {
      attemptResolvedNavigation(task);
    }
  }, [attemptResolvedNavigation, keyIndex]);

  useEffect(() => {
    if (!Object.is(previousListKeyRef.current, listKey)) {
      previousListKeyRef.current = listKey;
      cancelPending("list-change");
    }
  }, [cancelPending, listKey]);

  useEffect(() => {
    if (!active) {
      cancelPending("inactive");
    }
  }, [active, cancelPending]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: listKey swaps the keyed scroll element and therefore requires listener rebinding.
  useEffect(() => {
    const element = coreRef.current?.getScrollElement();
    if (!active || !element) {
      return;
    }
    const cancelForInput = () => cancelPending("user-input");
    const cancelForKey = (event: KeyboardEvent) => {
      if (SCROLL_KEYS.has(event.key) && !isEditableTarget(event.target)) {
        cancelForInput();
      }
    };
    element.addEventListener("keydown", cancelForKey);
    element.addEventListener("pointerdown", cancelForInput);
    element.addEventListener("touchstart", cancelForInput, { passive: true });
    element.addEventListener("wheel", cancelForInput, { passive: true });
    return () => {
      element.removeEventListener("keydown", cancelForKey);
      element.removeEventListener("pointerdown", cancelForInput);
      element.removeEventListener("touchstart", cancelForInput);
      element.removeEventListener("wheel", cancelForInput);
    };
  }, [active, cancelPending, coreRef, listKey]);

  useUnmount(() => cancelPending("unmount"));

  const runCoreCommand = useCommittedCallback(
    (
      command: (
        handle: MessageListHandle<TKey>,
      ) => Promise<MessageListScrollResult>,
    ): Promise<MessageListScrollResult> => {
      cancelPending("superseded");
      const handle = coreRef.current;
      if (!handle) {
        return Promise.resolve(cancelled("inactive"));
      }
      try {
        return command(handle).catch((error: unknown) => ({
          status: "failed",
          error,
        }));
      } catch (error) {
        return Promise.resolve({ status: "failed", error });
      }
    },
  );

  const handle = useMemo<ChatMessageListHandle<TKey>>(
    () => ({
      cancelScroll: () => {
        cancelPending("manual");
        coreRef.current?.cancelScroll();
      },
      captureState: () => {
        if (!coreRef.current) {
          throw new Error("ChatMessageList is not mounted");
        }
        return coreRef.current.captureState();
      },
      captureViewportSnapshot: () => coreRef.current?.captureViewportSnapshot(),
      getItemElement: (key) => coreRef.current?.getItemElement(key) ?? null,
      getScrollElement: () => coreRef.current?.getScrollElement() ?? null,
      getScrollLocation: () => {
        if (!coreRef.current) {
          throw new Error("ChatMessageList is not mounted");
        }
        return coreRef.current.getScrollLocation();
      },
      measure: () => coreRef.current?.measure(),
      scrollBy: (delta, options) =>
        runCoreCommand((core) => core.scrollBy(delta, options)),
      scrollToEnd: (options) =>
        runCoreCommand((core) => core.scrollToEnd(options)),
      scrollToIndex: (index, options) =>
        runCoreCommand((core) => core.scrollToIndex(index, options)),
      scrollToKey,
      scrollToOffset: (offset, options) =>
        runCoreCommand((core) => core.scrollToOffset(offset, options)),
    }),
    [cancelPending, coreRef, runCoreCommand, scrollToKey],
  );

  useImperativeHandle(forwardedRef, () => handle, [handle]);

  return {
    cancelForUserInput: () => cancelPending("user-input"),
    handle,
    scrollToKey,
  };
}
