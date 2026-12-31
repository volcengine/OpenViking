/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useLayoutEffect, useMemo, useRef, useState, type Key } from "react";

import type {
  ChatMessageListSideMenuItemContext,
  ChatMessageListSideMenuProps,
  ChatMessageListSideMenuRenderProps,
} from "../types/side-menu";
import type {
  MessageListScrollOptions,
  MessageListScrollResult,
} from "../types/core";
import { useCommittedCallback } from "./use-committed-callback";
import { useCommittedLatest } from "./use-committed-latest";

const reducedMotionBehavior = (
  behavior: MessageListScrollOptions["behavior"],
) =>
  behavior === "smooth" &&
  typeof window !== "undefined" &&
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ? "auto"
    : behavior;

export function useSideMenuController<TItem, TKey extends Key>(
  props: ChatMessageListSideMenuProps<TItem, TKey>,
): ChatMessageListSideMenuRenderProps<TItem, TKey> {
  const {
    active = true,
    activeKey: controlledActiveKey,
    defaultActiveKey,
    getItemKey,
    items,
    navigationKey,
    onActiveKeyChange,
    onItemClick,
    onNavigateSettled,
    scrollAlign = "start",
    scrollBehavior = "smooth",
    scrollToKey,
    side = "right",
  } = props;
  const controlled = controlledActiveKey !== undefined;
  const initialKey =
    defaultActiveKey !== undefined
      ? defaultActiveKey
      : items.length > 0
        ? getItemKey(items[items.length - 1], items.length - 1)
        : null;
  const [uncontrolledActiveKey, setUncontrolledActiveKey] =
    useState<TKey | null>(initialKey);
  const [hoveredKey, setHoveredKey] = useState<TKey | null>(null);
  const [pendingKey, setPendingKey] = useState<TKey | null>(null);
  const initializedRef = useRef(
    defaultActiveKey !== undefined || items.length > 0,
  );
  const previousNavigationKeyRef = useRef(navigationKey);
  const previousActiveRef = useRef(active);
  const navigationEpochRef = useRef(0);
  const itemIndexByKey = useMemo(() => {
    const next = new Map<TKey, number>();
    items.forEach((item, index) => next.set(getItemKey(item, index), index));
    return next;
  }, [getItemKey, items]);
  const activeKey = controlled
    ? (controlledActiveKey ?? null)
    : uncontrolledActiveKey;
  const activeIndex =
    activeKey === null ? null : (itemIndexByKey.get(activeKey) ?? null);
  const hoveredIndex =
    hoveredKey === null ? null : (itemIndexByKey.get(hoveredKey) ?? null);
  const pendingIndex =
    pendingKey === null ? null : (itemIndexByKey.get(pendingKey) ?? null);

  const itemsRef = useCommittedLatest(items);
  const indexMapRef = useCommittedLatest(itemIndexByKey);
  const activeKeyRef = useCommittedLatest(activeKey);
  const hoveredKeyRef = useCommittedLatest(hoveredKey);
  const pendingKeyRef = useCommittedLatest(pendingKey);
  const callbacksRef = useCommittedLatest({
    onActiveKeyChange,
    onItemClick,
    onNavigateSettled,
  });
  const navigationKeyRef = useCommittedLatest(navigationKey);

  const getLatestContext = useCommittedCallback(
    (
      key: TKey,
    ): ChatMessageListSideMenuItemContext<TItem, TKey> | undefined => {
      const index = indexMapRef.current.get(key);
      if (
        index === undefined ||
        index < 0 ||
        index >= itemsRef.current.length
      ) {
        return undefined;
      }
      return {
        item: itemsRef.current[index],
        index,
        itemKey: key,
        isActive:
          activeKeyRef.current !== null && Object.is(activeKeyRef.current, key),
        isHovered:
          hoveredKeyRef.current !== null &&
          Object.is(hoveredKeyRef.current, key),
        isPending:
          pendingKeyRef.current !== null &&
          Object.is(pendingKeyRef.current, key),
      };
    },
  );

  const activateFromUser = useCommittedCallback(
    (key: TKey, context: ChatMessageListSideMenuItemContext<TItem, TKey>) => {
      if (!controlled) {
        setUncontrolledActiveKey(key);
      }
      callbacksRef.current.onActiveKeyChange?.(key, {
        ...context,
        isActive: true,
      });
    },
  );

  const navigateToKey = useCommittedCallback(
    async (
      key: TKey,
      options: MessageListScrollOptions = {},
    ): Promise<MessageListScrollResult> => {
      if (!active) {
        return { reason: "inactive", status: "cancelled" };
      }
      const context = getLatestContext(key);
      if (!context) {
        return { status: "not-found" };
      }
      const requestEpoch = ++navigationEpochRef.current;
      const requestNavigationKey = navigationKeyRef.current;
      setPendingKey(key);
      activateFromUser(key, context);
      callbacksRef.current.onItemClick?.(context);

      let result: MessageListScrollResult;
      try {
        result = await scrollToKey(key, {
          ...options,
          align: options.align ?? scrollAlign,
          behavior: reducedMotionBehavior(options.behavior ?? scrollBehavior),
        });
      } catch (error) {
        result = { status: "failed", error };
      }

      if (
        navigationEpochRef.current !== requestEpoch ||
        !Object.is(navigationKeyRef.current, requestNavigationKey)
      ) {
        return result;
      }
      const settledContext = getLatestContext(key);
      if (settledContext) {
        callbacksRef.current.onNavigateSettled?.({
          ...settledContext,
          result,
        });
      }
      setPendingKey(null);
      return result;
    },
  );

  useLayoutEffect(() => {
    if (previousActiveRef.current !== active) {
      previousActiveRef.current = active;
      if (!active) {
        navigationEpochRef.current += 1;
        setHoveredKey(null);
        setPendingKey(null);
      }
    }
    if (!Object.is(previousNavigationKeyRef.current, navigationKey)) {
      previousNavigationKeyRef.current = navigationKey;
      navigationEpochRef.current += 1;
      setHoveredKey(null);
      setPendingKey(null);
      initializedRef.current =
        defaultActiveKey !== undefined || items.length > 0;
      if (!controlled) {
        setUncontrolledActiveKey(
          defaultActiveKey !== undefined
            ? defaultActiveKey
            : items.length > 0
              ? getItemKey(items[items.length - 1], items.length - 1)
              : null,
        );
      }
      return;
    }
    if (!initializedRef.current && items.length > 0) {
      initializedRef.current = true;
      const key = getItemKey(items[items.length - 1], items.length - 1);
      setUncontrolledActiveKey(key);
    }
    if (hoveredKey !== null && !itemIndexByKey.has(hoveredKey)) {
      setHoveredKey(null);
    }
    if (pendingKey !== null && !itemIndexByKey.has(pendingKey)) {
      navigationEpochRef.current += 1;
      setPendingKey(null);
    }
    if (
      !controlled &&
      uncontrolledActiveKey !== null &&
      !itemIndexByKey.has(uncontrolledActiveKey)
    ) {
      setUncontrolledActiveKey(null);
      onActiveKeyChange?.(null);
    }
  }, [
    active,
    controlled,
    defaultActiveKey,
    getItemKey,
    hoveredKey,
    itemIndexByKey,
    items,
    navigationKey,
    onActiveKeyChange,
    pendingKey,
    uncontrolledActiveKey,
  ]);

  return {
    active,
    activeIndex,
    activeKey,
    getItemContext: getLatestContext,
    hoveredIndex,
    hoveredKey,
    items,
    navigateToKey,
    pendingIndex,
    pendingKey,
    setHoveredKey,
    side,
  };
}
