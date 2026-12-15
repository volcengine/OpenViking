/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type ForwardedRef,
  type Key,
  type ReactElement,
  type RefAttributes,
} from "react";

import { useVirtualizer } from "@tanstack/react-virtual";
import { useMemoizedFn } from "ahooks";

import { SimpleMessageList } from "./SimpleMessageList";
import { CoreListSurface, hasCoreSlot } from "./components/core-list-surface";
import { useCoreElementSize } from "./hooks/core-use-element-size";
import { useCoreEndFollowing } from "./hooks/core-use-end-following";
import { useCoreInitialPosition } from "./hooks/core-use-initial-position";
import { useCoreItemKeys } from "./hooks/core-use-item-keys";
import { useCoreItemRefs } from "./hooks/core-use-item-refs";
import { useCoreLayoutAnchoring } from "./hooks/core-use-layout-anchoring";
import { useCoreListLifecycle } from "./hooks/core-use-list-lifecycle";
import { useCorePersistence } from "./hooks/core-use-persistence";
import { useCoreReactivation } from "./hooks/core-use-reactivation";
import { useCoreRestoredState } from "./hooks/core-use-restored-state";
import { useCoreScrollController } from "./hooks/core-use-scroll-controller";
import { useCoreSlotMeasurements } from "./hooks/core-use-slot-measurements";
import {
  areCoreLocationsEqual,
  areCoreSnapshotsEqual,
  captureCoreViewportSnapshot,
  getCoreDistanceFromEnd,
  getCoreScrollLocation,
  resolveViewportInsets,
  type CoreListVirtualizer,
  type CoreViewportInsets,
} from "./internal/core-geometry";
import { createCoreInitialMeasurements } from "./internal/core-persistence";
import { getCoreReactKey } from "./internal/core-key-identity";
import type { CoreRuntimeProps } from "./internal/core-runtime-types";
import {
  applyCoreSizeCorrection,
  cancelCoreSizeCorrection,
  createCoreSizeCorrectionState,
} from "./internal/core-size-adjustment";
import type {
  MessageListHandle,
  MessageListProps,
  MessageListScrollActivity,
  MessageListScrollLocation,
  MessageListViewportSnapshot,
} from "./types/core";

const DEFAULT_OVERSCAN = 6;
const DEFAULT_ESTIMATED_ITEM_SIZE = 120;

function MessageListRuntime<TItem, TKey extends Key>({
  forwardedRef,
  lifecycle,
  listKey,
  layoutKey,
  items,
  getItemKey,
  estimateItemSize,
  renderItem,
  active = true,
  followOutput = "auto",
  atEndThreshold = 80,
  overscan = DEFAULT_OVERSCAN,
  initialTarget = { kind: "end" },
  initialState,
  stateStore,
  shortContentAlign = "end",
  viewportInsets,
  slots,
  itemClassName,
  className,
  style,
  scrollerClassName,
  scrollerStyle,
  emptyState = null,
  role = "log",
  ariaLive = "polite",
  ariaLabel,
  ariaBusy,
  onInitialTargetSettled,
  onScrollLocationChange,
  onViewportSnapshotChange,
  onPersistedStateChange,
}: CoreRuntimeProps<TItem, TKey>) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const slotMeasurements = useCoreSlotMeasurements();
  const onVirtualizerChangeRef = useRef<
    (instance: CoreListVirtualizer) => void
  >(() => undefined);
  const publishRef = useRef<(force?: boolean) => void>(() => undefined);
  const syncUserGeometryRef = useRef<
    (activity: MessageListScrollActivity) => void
  >(() => undefined);
  const previousLocationRef = useRef<MessageListScrollLocation | undefined>(
    undefined,
  );
  const previousSnapshotRef = useRef<
    MessageListViewportSnapshot<TKey> | undefined
  >(undefined);
  const layoutAnchorRef = useRef<MessageListViewportSnapshot<TKey> | undefined>(
    undefined,
  );
  const previousActiveRef = useRef(active);
  const lastKnownAtEndRef = useRef(false);
  const sizeCorrectionRef = useRef(createCoreSizeCorrectionState());
  const previousVirtualOffsetRef = useRef<number | undefined>(undefined);

  const scrollerSize = useCoreElementSize(scrollerRef);
  const insets = useMemo(
    () =>
      resolveViewportInsets(
        viewportInsets?.start,
        viewportInsets?.end,
        slotMeasurements.stickyHeader.size?.height,
        slotMeasurements.stickyFooter.size?.height,
      ),
    [
      slotMeasurements.stickyFooter.size?.height,
      slotMeasurements.stickyHeader.size?.height,
      viewportInsets?.end,
      viewportInsets?.start,
    ],
  );
  const insetsRef = useRef<CoreViewportInsets>(insets);
  insetsRef.current = insets;

  const { getVirtualItemKey, itemIndexByKey } = useCoreItemKeys(
    items,
    getItemKey,
  );
  const currentKeys = useMemo(
    () => new Set<TKey>(itemIndexByKey.keys()),
    [itemIndexByKey],
  );
  const restoredState = useCoreRestoredState(listKey, initialState, stateStore);
  const initialMeasurements = useMemo(
    () =>
      createCoreInitialMeasurements(restoredState, layoutKey, itemIndexByKey),
    [itemIndexByKey, layoutKey, restoredState],
  );

  const getItemKeyAtIndex = useMemoizedFn((index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= items.length) {
      return undefined;
    }
    return getItemKey(items[index], index);
  });
  const findItemIndex = useMemoizedFn(
    (targetKey: TKey) => itemIndexByKey.get(targetKey) ?? -1,
  );
  const stableEstimateSize = useMemoizedFn((index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= items.length) {
      return DEFAULT_ESTIMATED_ITEM_SIZE;
    }
    const estimate = estimateItemSize(items[index], index);
    return Number.isFinite(estimate) && estimate > 0
      ? estimate
      : DEFAULT_ESTIMATED_ITEM_SIZE;
  });
  const wasAtEndBeforeVirtualizerUpdate = lastKnownAtEndRef.current;

  const virtualizer = useVirtualizer<HTMLElement, HTMLElement>({
    count: items.length,
    getScrollElement: () => scrollerRef.current,
    getItemKey: getVirtualItemKey,
    estimateSize: stableEstimateSize,
    anchorTo: "end",
    followOnAppend: false,
    scrollEndThreshold: -1,
    overscan,
    paddingStart: insets.start,
    paddingEnd: insets.end + (slotMeasurements.footer.size?.height ?? 0),
    scrollPaddingStart: insets.start,
    scrollPaddingEnd: insets.end,
    scrollMargin: slotMeasurements.header.size?.height ?? 0,
    initialOffset: restoredState?.scrollOffset ?? 0,
    initialMeasurementsCache: initialMeasurements,
    directDomUpdates: true,
    directDomUpdatesMode: "transform",
    useCachedMeasurements: !active,
    useFlushSync: false,
    onChange: (instance) => onVirtualizerChangeRef.current(instance),
  });
  const { getItemRef, itemElementsRef } = useCoreItemRefs(
    virtualizer,
    itemIndexByKey,
  );

  const controller = useCoreScrollController<TKey>({
    virtualizer,
    scrollerRef,
    itemElementsRef,
    insetsRef,
    findItemIndex,
    getItemKeyAtIndex,
    onActivityChange: () => publishRef.current(true),
    onUserScroll: (activity) => syncUserGeometryRef.current(activity),
  });
  const {
    consumeRenderedCause,
    pendingCauseRef: pendingAutomaticCauseRef,
    stickyCommands,
    syncUserGeometry,
  } = useCoreEndFollowing({
    active,
    atEndThreshold,
    controller,
    followOutput,
    findItemIndex,
    getItemKey,
    initialTarget,
    itemIndexByKey,
    items,
    restoredState,
    sizeCorrectionRef,
    virtualizer,
  });
  syncUserGeometryRef.current = syncUserGeometry;
  const persistence = useCorePersistence<TKey>({
    active,
    virtualizer,
    listKey,
    layoutKey,
    atEndThreshold,
    currentKeys,
    insetsRef,
    itemElementsRef,
    stateStore,
    onPersistedStateChange,
  });
  const publishVirtualizerState = useMemoizedFn((force = false) => {
    const activity = controller.activityRef.current;
    if (active && onScrollLocationChange) {
      const location = getCoreScrollLocation(
        virtualizer,
        atEndThreshold,
        insetsRef.current,
        activity,
      );
      if (
        force ||
        !areCoreLocationsEqual(previousLocationRef.current, location)
      ) {
        previousLocationRef.current = location;
        onScrollLocationChange(location);
      }
    }
    if (active && onViewportSnapshotChange) {
      const snapshot = captureCoreViewportSnapshot<TKey>(
        virtualizer,
        atEndThreshold,
        insetsRef.current,
        itemElementsRef.current,
      );
      if (
        force ||
        !areCoreSnapshotsEqual(previousSnapshotRef.current, snapshot)
      ) {
        previousSnapshotRef.current = snapshot;
        onViewportSnapshotChange(snapshot);
      }
    }
  });
  publishRef.current = publishVirtualizerState;
  onVirtualizerChangeRef.current = (instance) => {
    pendingAutomaticCauseRef.current =
      applyCoreSizeCorrection(instance, sizeCorrectionRef) ||
      pendingAutomaticCauseRef.current;
    const offset = Math.max(instance.scrollOffset ?? 0, 0);
    const previousOffset = previousVirtualOffsetRef.current;
    const implicitLayoutAdjustment =
      previousOffset !== undefined &&
      !instance.isScrolling &&
      controller.activityRef.current.phase === "idle" &&
      Math.abs(offset - previousOffset) > 1;
    const renderedCause = consumeRenderedCause();
    const automaticCause =
      pendingAutomaticCauseRef.current ??
      renderedCause ??
      (implicitLayoutAdjustment ? "layout-adjustment" : undefined);
    pendingAutomaticCauseRef.current = undefined;
    const didBeginAutomatic = automaticCause
      ? controller.beginAutomaticActivity(automaticCause)
      : false;
    controller.syncActivity(instance.isScrolling, offset);
    previousVirtualOffsetRef.current = offset;
    const distanceFromEnd = getCoreDistanceFromEnd(instance);
    lastKnownAtEndRef.current = distanceFromEnd <= atEndThreshold;
    syncUserGeometry(controller.activityRef.current);
    const liveSnapshot = captureCoreViewportSnapshot<TKey>(
      instance,
      atEndThreshold,
      insetsRef.current,
      itemElementsRef.current,
    );
    layoutAnchorRef.current = liveSnapshot;
    persistence.recordSnapshot(liveSnapshot);
    publishVirtualizerState();
    persistence.scheduleState();
    if (didBeginAutomatic) {
      controller.finishAutomaticActivity();
    }
  };

  const captureViewportSnapshot = useMemoizedFn(() =>
    captureCoreViewportSnapshot<TKey>(
      virtualizer,
      atEndThreshold,
      insetsRef.current,
      itemElementsRef.current,
    ),
  );
  const getScrollLocation = useMemoizedFn(() =>
    getCoreScrollLocation(
      virtualizer,
      atEndThreshold,
      insetsRef.current,
      controller.activityRef.current,
    ),
  );
  const measure = useMemoizedFn(() => {
    layoutAnchorRef.current = captureCoreViewportSnapshot<TKey>(
      virtualizer,
      atEndThreshold,
      insetsRef.current,
    );
    pendingAutomaticCauseRef.current = "layout-adjustment";
    virtualizer.measure();
  });
  const getItemElement = useMemoizedFn(
    (key: TKey) => itemElementsRef.current.get(key) ?? null,
  );

  useImperativeHandle(
    forwardedRef,
    () => ({
      cancelScroll: () => controller.cancelPendingScroll("manual"),
      scrollToIndex: stickyCommands.scrollToIndex,
      scrollToKey: stickyCommands.scrollToKey,
      scrollToEnd: stickyCommands.scrollToEnd,
      scrollToOffset: stickyCommands.scrollToOffset,
      scrollBy: stickyCommands.scrollBy,
      measure,
      getScrollElement: () => scrollerRef.current,
      getItemElement,
      getScrollLocation,
      captureViewportSnapshot,
      captureState: persistence.captureState,
    }),
    [
      captureViewportSnapshot,
      controller,
      getItemElement,
      getScrollLocation,
      measure,
      persistence.captureState,
      stickyCommands,
    ],
  );

  const slotsReady =
    (!hasCoreSlot(slots?.header) ||
      slotMeasurements.header.size !== undefined) &&
    (!hasCoreSlot(slots?.footer) ||
      slotMeasurements.footer.size !== undefined) &&
    (!hasCoreSlot(slots?.stickyHeader) ||
      slotMeasurements.stickyHeader.size !== undefined) &&
    (!hasCoreSlot(slots?.stickyFooter) ||
      slotMeasurements.stickyFooter.size !== undefined);
  useCoreReactivation({
    active,
    commands: stickyCommands,
    findItemIndex,
    insetsRef,
    itemElementsRef,
    pendingCauseRef: pendingAutomaticCauseRef,
    virtualizer,
  });
  const didInitialTargetRef = useCoreInitialPosition({
    active,
    itemCount: items.length,
    viewportHeight: scrollerSize?.height,
    slotsReady,
    initialTarget,
    restoredState,
    findItemIndex,
    commands: stickyCommands,
    onSettled: onInitialTargetSettled,
  });

  useCoreLayoutAnchoring({
    layoutKey,
    headerHeight: slotMeasurements.header.size?.height ?? 0,
    footerHeight: slotMeasurements.footer.size?.height ?? 0,
    insetStart: insets.start,
    insetEnd: insets.end,
    active,
    didInitialTargetRef,
    activityRef: controller.activityRef,
    anchorRef: layoutAnchorRef,
    virtualizer,
    wasAtEnd: wasAtEndBeforeVirtualizerUpdate,
    findItemIndex,
    hasPendingScroll: controller.hasPendingScroll,
    commands: stickyCommands,
  });

  useEffect(() => {
    const wasActive = previousActiveRef.current;
    previousActiveRef.current = active;
    if (!active) {
      controller.cancelPendingScroll("inactive");
      persistence.flushState();
      return;
    }
    if (!wasActive) {
      const frameId = window.requestAnimationFrame(() =>
        publishVirtualizerState(true),
      );
      return () => window.cancelAnimationFrame(frameId);
    }
  }, [active, controller, persistence, publishVirtualizerState]);

  useEffect(
    () => () => {
      cancelCoreSizeCorrection(sizeCorrectionRef);
      persistence.flushState();
      controller.cancelPendingScroll(lifecycle.reason, false);
    },
    [controller, lifecycle, persistence],
  );

  return (
    <CoreListSurface
      active={active}
      items={items}
      virtualItems={virtualizer.getVirtualItems()}
      getItemKey={getItemKey}
      getItemRef={getItemRef}
      containerRef={virtualizer.containerRef}
      renderItem={renderItem}
      itemClassName={itemClassName}
      shortContentAlign={shortContentAlign}
      insets={insets}
      slots={slots}
      emptyState={emptyState}
      className={className}
      style={style}
      scrollerClassName={scrollerClassName}
      scrollerStyle={scrollerStyle}
      role={role}
      ariaLive={ariaLive}
      ariaLabel={ariaLabel}
      ariaBusy={ariaBusy}
      scrollerRef={scrollerRef}
      headerRef={slotMeasurements.header.ref}
      footerRef={slotMeasurements.footer.ref}
      stickyHeaderRef={slotMeasurements.stickyHeader.ref}
      stickyFooterRef={slotMeasurements.stickyFooter.ref}
    />
  );
}

function MessageListWithRef<TItem, TKey extends Key>(
  props: MessageListProps<TItem, TKey>,
  ref: ForwardedRef<MessageListHandle<TKey>>,
) {
  const lifecycle = useCoreListLifecycle(props.listKey);

  return (
    <MessageListRuntime
      key={getCoreReactKey(props.listKey)}
      {...props}
      forwardedRef={ref}
      lifecycle={lifecycle}
    />
  );
}
/** Controlled, headless, dynamically measured message virtualization. */
const VirtualMessageList = forwardRef(MessageListWithRef) as <
  TItem,
  TKey extends Key,
>(
  props: MessageListProps<TItem, TKey> & RefAttributes<MessageListHandle<TKey>>,
) => ReactElement;

export const MessageList = Object.assign(VirtualMessageList, {
  Simple: SimpleMessageList,
});
