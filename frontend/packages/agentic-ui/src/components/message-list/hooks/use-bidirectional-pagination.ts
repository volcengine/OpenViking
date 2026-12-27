/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useRef, useState, type Key } from "react";

import { useUnmount } from "ahooks";

import type {
  ChatMessageListPaginationDirection,
  ChatMessageListPaginationOptions,
} from "../types/chat";
import type {
  MessageListScrollLocation,
  MessageListScrollResult,
} from "../types/core";
import { useCommittedCallback } from "./use-committed-callback";
import { useCommittedLatest } from "./use-committed-latest";

const DEFAULT_THRESHOLD = 150;

interface Boundary<TKey extends Key> {
  key: TKey;
  listKey: Key;
}

interface Request<TKey extends Key> extends Boundary<TKey> {
  controller: AbortController;
  direction: ChatMessageListPaginationDirection;
}

interface UseBidirectionalPaginationOptions<TKey extends Key> {
  active: boolean;
  firstKey: TKey | undefined;
  lastKey: TKey | undefined;
  listKey: Key;
  pagination: ChatMessageListPaginationOptions<TKey> | undefined;
}

const sameBoundary = <TKey extends Key>(
  boundary: Boundary<TKey> | null,
  listKey: Key,
  key: TKey,
) =>
  boundary !== null &&
  Object.is(boundary.listKey, listKey) &&
  Object.is(boundary.key, key);

export function useBidirectionalPagination<TKey extends Key>({
  active,
  firstKey,
  lastKey,
  listKey,
  pagination,
}: UseBidirectionalPaginationOptions<TKey>) {
  const readyListKeyRef = useRef<Key | null>(null);
  const nearRef = useRef({ after: false, before: false });
  const locksRef = useRef<{
    after: Boundary<TKey> | null;
    before: Boundary<TKey> | null;
  }>({ after: null, before: null });
  const requestsRef = useRef<{
    after: Request<TKey> | null;
    before: Request<TKey> | null;
  }>({ after: null, before: null });
  const previousBoundaryRef = useRef({ firstKey, lastKey, listKey });
  const paginationRef = useCommittedLatest(pagination);
  const activeRef = useCommittedLatest(active);
  const listKeyRef = useCommittedLatest(listKey);
  const keysRef = useCommittedLatest({ firstKey, lastKey });
  const [suppressAfterFollow, setSuppressAfterFollow] = useState(false);

  const abortRequests = useCommittedCallback((updateState = true) => {
    for (const direction of ["before", "after"] as const) {
      requestsRef.current[direction]?.controller.abort();
      requestsRef.current[direction] = null;
    }
    if (updateState) {
      setSuppressAfterFollow(false);
    }
  });

  const reconcileEdge = useCommittedCallback(
    (direction: ChatMessageListPaginationDirection) => {
      const edge = paginationRef.current?.[direction];
      const request = requestsRef.current[direction];
      if (!edge) {
        request?.controller.abort();
        requestsRef.current[direction] = null;
        locksRef.current[direction] = null;
        if (direction === "after") {
          setSuppressAfterFollow(false);
        }
        return;
      }
      if (request !== null || edge.isLoading || edge.hasMore) {
        return;
      }
      locksRef.current[direction] = null;
      if (direction === "after") {
        setSuppressAfterFollow(false);
      }
    },
  );

  const attemptLoad = useCommittedCallback(
    (direction: ChatMessageListPaginationDirection) => {
      const edge = paginationRef.current?.[direction];
      const boundaryKey =
        direction === "before"
          ? keysRef.current.firstKey
          : keysRef.current.lastKey;
      if (
        !activeRef.current ||
        !Object.is(readyListKeyRef.current, listKeyRef.current) ||
        !nearRef.current[direction] ||
        !edge?.hasMore ||
        edge.isLoading ||
        boundaryKey === undefined ||
        requestsRef.current[direction] !== null ||
        sameBoundary(
          locksRef.current[direction],
          listKeyRef.current,
          boundaryKey,
        )
      ) {
        return;
      }

      const controller = new AbortController();
      const request: Request<TKey> = {
        controller,
        direction,
        key: boundaryKey,
        listKey: listKeyRef.current,
      };
      requestsRef.current[direction] = request;
      locksRef.current[direction] = request;
      if (direction === "after") {
        setSuppressAfterFollow(true);
      }

      let result: void | PromiseLike<void>;
      try {
        result = edge.onLoad({
          direction,
          listKey: request.listKey,
          boundaryKey,
          signal: controller.signal,
        });
      } catch (error) {
        requestsRef.current[direction] = null;
        locksRef.current[direction] = null;
        if (direction === "after") {
          setSuppressAfterFollow(false);
        }
        paginationRef.current?.onError?.(error, {
          direction,
          listKey: request.listKey,
          boundaryKey,
        });
        return;
      }

      void Promise.resolve(result).then(
        () => {
          if (requestsRef.current[direction] === request) {
            requestsRef.current[direction] = null;
            reconcileEdge(direction);
            attemptLoad(direction);
          }
        },
        (error: unknown) => {
          if (requestsRef.current[direction] !== request) {
            return;
          }
          requestsRef.current[direction] = null;
          locksRef.current[direction] = null;
          if (direction === "after") {
            setSuppressAfterFollow(false);
          }
          if (!controller.signal.aborted) {
            paginationRef.current?.onError?.(error, {
              direction,
              listKey: request.listKey,
              boundaryKey,
            });
          }
        },
      );
    },
  );

  const evaluateLocation = useCommittedCallback(
    (location: MessageListScrollLocation) => {
      if (
        !Object.is(readyListKeyRef.current, listKeyRef.current) &&
        location.activity.owner === "user" &&
        location.activity.cause === "user-input" &&
        location.activity.direction !== null
      ) {
        readyListKeyRef.current = listKeyRef.current;
      }

      const beforeThreshold =
        paginationRef.current?.before?.threshold ?? DEFAULT_THRESHOLD;
      const afterThreshold =
        paginationRef.current?.after?.threshold ?? DEFAULT_THRESHOLD;
      const nextBefore = location.scrollOffset <= beforeThreshold;
      const nextAfter = location.distanceFromEnd <= afterThreshold;

      const explicitDeparture =
        location.activity.owner === "user" ||
        location.activity.owner === "command";
      if (!nextBefore && explicitDeparture) {
        locksRef.current.before = null;
      }
      if (!nextAfter && explicitDeparture) {
        locksRef.current.after = null;
        setSuppressAfterFollow(false);
      }
      nearRef.current = { after: nextAfter, before: nextBefore };
      if (nextBefore) {
        attemptLoad("before");
      }
      if (nextAfter) {
        attemptLoad("after");
      }
    },
  );

  const markInitialSettled = useCommittedCallback(
    (result: MessageListScrollResult, location?: MessageListScrollLocation) => {
      if (result.status !== "settled") {
        return;
      }
      readyListKeyRef.current = listKeyRef.current;
      if (location) {
        nearRef.current = {
          before:
            location.scrollOffset <=
            (paginationRef.current?.before?.threshold ?? DEFAULT_THRESHOLD),
          after:
            location.distanceFromEnd <=
            (paginationRef.current?.after?.threshold ?? DEFAULT_THRESHOLD),
        };
      }
      void Promise.resolve().then(() => {
        if (nearRef.current.before) {
          attemptLoad("before");
        }
        if (nearRef.current.after) {
          attemptLoad("after");
        }
      });
    },
  );

  const canLoadBefore = Boolean(
    pagination?.before?.hasMore && !pagination.before.isLoading,
  );
  const canLoadAfter = Boolean(
    pagination?.after?.hasMore && !pagination.after.isLoading,
  );

  useEffect(() => {
    const previous = previousBoundaryRef.current;
    const listChanged = !Object.is(previous.listKey, listKey);
    const firstChanged = !Object.is(previous.firstKey, firstKey);
    const lastChanged = !Object.is(previous.lastKey, lastKey);
    previousBoundaryRef.current = { firstKey, lastKey, listKey };

    if (listChanged) {
      readyListKeyRef.current = null;
      locksRef.current = { after: null, before: null };
      nearRef.current = { after: false, before: false };
      abortRequests();
      return;
    }
    if (
      firstChanged &&
      (firstKey === undefined ||
        !sameBoundary(locksRef.current.before, listKey, firstKey))
    ) {
      locksRef.current.before = null;
    }
    if (
      lastChanged &&
      (lastKey === undefined ||
        !sameBoundary(locksRef.current.after, listKey, lastKey))
    ) {
      locksRef.current.after = null;
      setSuppressAfterFollow(false);
    }
    if (firstChanged && nearRef.current.before) {
      attemptLoad("before");
    }
    if (lastChanged && nearRef.current.after) {
      attemptLoad("after");
    }
  }, [abortRequests, attemptLoad, firstKey, lastKey, listKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: committed pagination props intentionally trigger reconciliation through latest refs.
  useEffect(() => {
    reconcileEdge("before");
    reconcileEdge("after");
  }, [
    pagination?.before?.hasMore,
    pagination?.before?.isLoading,
    pagination?.after?.hasMore,
    pagination?.after?.isLoading,
    reconcileEdge,
  ]);

  useEffect(() => {
    if (!active) {
      abortRequests();
      locksRef.current = { after: null, before: null };
      return;
    }
    if (nearRef.current.before && canLoadBefore) {
      attemptLoad("before");
    }
    if (nearRef.current.after && canLoadAfter) {
      attemptLoad("after");
    }
  }, [active, abortRequests, attemptLoad, canLoadAfter, canLoadBefore]);

  useUnmount(() => abortRequests(false));

  return {
    evaluateLocation,
    markInitialSettled,
    suppressAfterFollow:
      pagination?.after === undefined ? false : suppressAfterFollow,
  };
}
