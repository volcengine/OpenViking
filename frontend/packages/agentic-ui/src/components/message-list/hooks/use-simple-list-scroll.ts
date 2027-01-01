/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useRef, type Key, type RefObject } from "react";

import { useIsomorphicLayoutEffect } from "ahooks";

import type { MessageListScrollBehavior } from "../types/core";
import type {
  SimpleMessageListHandle,
  SimpleMessageListProps,
  SimpleMessageListScrollLocation,
} from "../types/simple";
import { useCommittedCallback } from "./use-committed-callback";

interface SimpleListScrollOptions<TItem, TKey extends Key> {
  props: SimpleMessageListProps<TItem, TKey>;
  scrollerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  itemElements: RefObject<Map<TKey, HTMLDivElement>>;
}

export function useSimpleListScroll<TItem, TKey extends Key>({
  props,
  scrollerRef,
  contentRef,
  itemElements,
}: SimpleListScrollOptions<TItem, TKey>): SimpleMessageListHandle<TKey> {
  const followingRef = useRef(true);
  const scrollTargetRef = useRef<number | null>(null);
  const initializedRef = useRef(false);
  const geometryRef = useRef({ height: 0, scrollHeight: 0 });
  const locationRef = useRef<SimpleMessageListScrollLocation | undefined>(
    undefined,
  );

  const getLocation = useCommittedCallback(
    (): SimpleMessageListScrollLocation => {
      const scroller = scrollerRef.current;
      const maxOffset = scroller
        ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        : 0;
      const scrollOffset = Math.max(
        0,
        Math.min(scroller?.scrollTop ?? 0, maxOffset),
      );
      const distanceFromEnd = maxOffset - scrollOffset;
      const threshold = props.atEndThreshold ?? 80;
      return {
        scrollOffset,
        distanceFromEnd,
        isAtEnd: distanceFromEnd <= Math.max(0, threshold),
      };
    },
  );

  const publish = useCommittedCallback(() => {
    const location = getLocation();
    const previous = locationRef.current;
    if (
      previous?.scrollOffset !== location.scrollOffset ||
      previous.distanceFromEnd !== location.distanceFromEnd ||
      previous.isAtEnd !== location.isAtEnd
    ) {
      locationRef.current = location;
      props.onScrollLocationChange?.(location);
    }
  });

  const scrollToOffset = useCommittedCallback(
    (offset: number, behavior: MessageListScrollBehavior = "auto") => {
      const scroller = scrollerRef.current;
      if (!scroller || !Number.isFinite(offset)) return;
      const maxOffset = Math.max(
        0,
        scroller.scrollHeight - scroller.clientHeight,
      );
      const target = Math.max(0, Math.min(offset, maxOffset));
      followingRef.current =
        maxOffset - target <= Math.max(0, props.atEndThreshold ?? 80);
      const reducedMotion = window.matchMedia?.(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      const resolvedBehavior =
        behavior === "smooth" && reducedMotion ? "instant" : behavior;
      scrollTargetRef.current = resolvedBehavior === "smooth" ? target : null;
      scroller.scrollTo({ top: target, behavior: resolvedBehavior });
      publish();
    },
  );

  const scrollToEnd: SimpleMessageListHandle<TKey>["scrollToEnd"] =
    useCommittedCallback((options = {}) => {
      const scroller = scrollerRef.current;
      if (scroller) scrollToOffset(scroller.scrollHeight, options.behavior);
    });

  const scrollToKey: SimpleMessageListHandle<TKey>["scrollToKey"] =
    useCommittedCallback((key, options = {}) => {
      const scroller = scrollerRef.current;
      const item = itemElements.current.get(key);
      if (!scroller || !item) return;
      const rect = item.getBoundingClientRect();
      const top =
        rect.top -
        scroller.getBoundingClientRect().top -
        scroller.clientTop +
        scroller.scrollTop;
      const bottom = top + rect.height;
      const offset = options.offset ?? 0;
      const viewportStart = scroller.scrollTop;
      const viewportEnd = viewportStart + scroller.clientHeight;
      let align = options.align ?? "auto";
      if (align === "auto") {
        if (
          (top >= viewportStart && bottom <= viewportEnd) ||
          (top <= viewportStart && bottom >= viewportEnd)
        )
          return;
        align = top < viewportStart ? "start" : "end";
      }
      const target =
        align === "start"
          ? top - offset
          : align === "end"
            ? bottom - scroller.clientHeight + offset
            : top + (rect.height - scroller.clientHeight) / 2 - offset;
      scrollToOffset(target, options.behavior);
    });

  const scrollToIndex: SimpleMessageListHandle<TKey>["scrollToIndex"] =
    useCommittedCallback((index, options) => {
      const resolvedIndex = index === "LAST" ? props.items.length - 1 : index;
      if (
        !Number.isInteger(resolvedIndex) ||
        resolvedIndex < 0 ||
        resolvedIndex >= props.items.length
      )
        return;
      scrollToKey(
        props.getItemKey(props.items[resolvedIndex], resolvedIndex),
        options,
      );
    });

  const syncLayout = useCommittedCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const previous = geometryRef.current;
    const height = scroller.clientHeight;
    const scrollHeight = scroller.scrollHeight;
    const changed =
      previous.height !== height || previous.scrollHeight !== scrollHeight;
    geometryRef.current = { height, scrollHeight };
    if (height > 0 && !initializedRef.current) {
      initializedRef.current = true;
      scrollToEnd({ behavior: "instant" });
    } else if (
      height > 0 &&
      changed &&
      followingRef.current &&
      props.followOutput !== false
    ) {
      scrollToEnd({ behavior: props.followOutput ?? "auto" });
    }
    if (height > 0 && scrollTargetRef.current === null) {
      followingRef.current = getLocation().isAtEnd;
    }
    publish();
  });

  useIsomorphicLayoutEffect(() => {
    syncLayout();
  });

  useEffect(() => {
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    let frame: number | undefined;
    const scheduleLayout = () => {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        syncLayout();
      });
    };
    const onScroll = () => {
      const target = scrollTargetRef.current;
      if (target !== null && Math.abs(scroller.scrollTop - target) <= 1) {
        scrollTargetRef.current = null;
      }
      // 原生平滑滚动的中间帧不能撤销已经确定的末尾跟随意图。
      if (scrollTargetRef.current === null)
        followingRef.current = getLocation().isAtEnd;
      publish();
    };
    const onScrollEnd = () => {
      scrollTargetRef.current = null;
      onScroll();
    };
    const onUserInput = (event: Event) => {
      if (
        event instanceof KeyboardEvent &&
        (![
          "ArrowUp",
          "ArrowDown",
          "PageUp",
          "PageDown",
          "Home",
          "End",
          " ",
        ].includes(event.key) ||
          (event.target instanceof Element &&
            event.target.closest(
              "input, textarea, select, [contenteditable=true]",
            )))
      )
        return;
      if (event instanceof WheelEvent && (event.ctrlKey || event.deltaY === 0))
        return;
      if (scrollTargetRef.current !== null) {
        scrollTargetRef.current = null;
        scroller.scrollTo({ top: scroller.scrollTop, behavior: "instant" });
      }
      followingRef.current = getLocation().isAtEnd;
    };
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(scheduleLayout);
    observer?.observe(scroller);
    observer?.observe(content);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("scrollend", onScrollEnd);
    for (const name of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      scroller.addEventListener(name, onUserInput, { passive: true });
    }
    window.addEventListener("resize", scheduleLayout);
    return () => {
      observer?.disconnect();
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("scrollend", onScrollEnd);
      for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
        scroller.removeEventListener(name, onUserInput);
      window.removeEventListener("resize", scheduleLayout);
    };
  }, [contentRef, getLocation, publish, scrollerRef, syncLayout]);

  return {
    scrollToIndex,
    scrollToKey,
    scrollToEnd,
    getScrollElement: () => scrollerRef.current,
    getItemElement: (key) => itemElements.current.get(key) ?? null,
  };
}
