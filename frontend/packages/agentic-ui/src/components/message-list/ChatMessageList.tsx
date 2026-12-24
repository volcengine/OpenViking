/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import {
  forwardRef,
  useMemo,
  useRef,
  useState,
  type ForwardedRef,
  type Key,
  type ReactElement,
  type RefAttributes,
} from "react";

import { useSize } from "ahooks";

import { useT } from "../../i18n";
import { ChatMessageListSideMenu } from "./ChatMessageListSideMenu";
import { MessageList } from "./MessageList";
import { ScrollToLatest } from "./components/chat/ScrollToLatest";
import {
  ChatLoadingState,
  ChatPaginationLoadingState,
  ChatStateSurface,
  PaginationLoadingOverlay,
} from "./components/chat/StateSurfaces";
import { useAgentTurnAnchor } from "./hooks/use-agent-turn-anchor";
import { useAsyncKeyNavigation } from "./hooks/use-async-key-navigation";
import { useBidirectionalPagination } from "./hooks/use-bidirectional-pagination";
import { useCommittedCallback } from "./hooks/use-committed-callback";
import { useCommittedLatest } from "./hooks/use-committed-latest";
import { useKeyedInitialValue } from "./hooks/use-keyed-initial-value";
import { useScrollToLatest } from "./hooks/use-scroll-to-latest";
import {
  canRestoreChatInitialState,
  captureChatInitialState,
} from "./internal/chat-initial-position";
import type { ChatMessageListHandle, ChatMessageListProps } from "./types/chat";
import type {
  MessageListHandle,
  MessageListScrollLocation,
  MessageListScrollResult,
  MessageListTarget,
} from "./types/core";

const DEFAULT_ESTIMATE_SIZE = 120;
const defaultEstimateItemSize = () => DEFAULT_ESTIMATE_SIZE;

interface RuntimeProps<TItem, TKey extends Key>
  extends ChatMessageListProps<TItem, TKey> {
  forwardedRef: ForwardedRef<ChatMessageListHandle<TKey>>;
}

function ChatMessageListRuntime<TItem, TKey extends Key>({
  active = true,
  ariaBusy,
  className,
  emptyState,
  estimateItemSize = defaultEstimateItemSize,
  followOutput = "auto",
  forwardedRef,
  getItemKey,
  initialLoading = false,
  initialLoadingState,
  initialState,
  initialTarget,
  itemClassName,
  items,
  listKey,
  missingKeyResolver,
  onInitialTargetSettled,
  onScrollLocationChange,
  pagination,
  renderItem,
  run,
  scrollToLatestButton,
  sideMenu,
  slots,
  stateStore,
  style,
  turnAnchor,
  ...coreProps
}: RuntimeProps<TItem, TKey>) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("message-list");

  const t = useT("messageList");
  const coreRef = useRef<MessageListHandle<TKey> | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const contentSize = useSize(contentRef);
  const initialSettleEpochRef = useRef(0);
  const listKeyRef = useCommittedLatest(listKey);
  const [initialReadyState, setInitialReadyState] = useState<{
    listKey: Key;
    ready: boolean;
  }>({ listKey, ready: false });
  const initialReady =
    Object.is(initialReadyState.listKey, listKey) && initialReadyState.ready;
  const initialRunKey = useKeyedInitialValue(listKey, () =>
    run?.status === "running" && turnAnchor !== false ? run.runKey : undefined,
  );
  const initialPosition = useKeyedInitialValue<{
    explicitTarget: boolean;
    restoredState: ReturnType<typeof captureChatInitialState<TKey>>;
  }>(listKey, () => ({
    explicitTarget: initialTarget !== undefined,
    restoredState: captureChatInitialState({
      initialState,
      listKey,
      stateStore,
    }),
  }));
  const initialConsumedRunRef = useRef<{
    listKey: Key;
    runKey: Key | undefined;
  }>({ listKey, runKey: undefined });
  const initialConsumedRunKey = Object.is(
    initialConsumedRunRef.current.listKey,
    listKey,
  )
    ? initialConsumedRunRef.current.runKey
    : undefined;
  const firstKey = items.length === 0 ? undefined : getItemKey(items[0], 0);
  const lastKey =
    items.length === 0
      ? undefined
      : getItemKey(items[items.length - 1], items.length - 1);
  const runAnchorItemPresent =
    run?.status === "running" &&
    items.some((item, index) =>
      Object.is(getItemKey(item, index), run.anchorItemKey),
    );

  const navigation = useAsyncKeyNavigation({
    active,
    coreRef,
    forwardedRef,
    getItemKey,
    items,
    listKey,
    resolver: missingKeyResolver,
  });
  const paginationState = useBidirectionalPagination({
    active,
    firstKey,
    lastKey,
    listKey,
    pagination,
  });
  const turnOptions = turnAnchor === false ? undefined : (turnAnchor ?? {});
  const runInitialTarget = useMemo<MessageListTarget<TKey> | undefined>(() => {
    if (
      !run ||
      run.status !== "running" ||
      turnAnchor === false ||
      initialRunKey === undefined ||
      !Object.is(initialRunKey, run.runKey)
    ) {
      return undefined;
    }
    if ((turnOptions?.mode ?? "top") === "bottom") {
      return { kind: "end", behavior: turnOptions?.behavior ?? "instant" };
    }
    if (!runAnchorItemPresent) {
      return undefined;
    }
    return {
      kind: "key",
      key: run.anchorItemKey,
      options: {
        align: "start",
        behavior: turnOptions?.behavior ?? "instant",
        cause: "turn-anchor",
        offset: turnOptions?.offset ?? 0,
      },
    };
  }, [
    initialRunKey,
    run,
    runAnchorItemPresent,
    turnAnchor,
    turnOptions?.behavior,
    turnOptions?.mode,
    turnOptions?.offset,
  ]);
  const effectiveInitialTarget = initialTarget ?? runInitialTarget;
  const turn = useAgentTurnAnchor({
    active,
    anchorItemPresent: runAnchorItemPresent,
    canResolveMissingAnchor: missingKeyResolver !== undefined,
    coreRef,
    initialConsumedRunKey,
    initialReady,
    listKey,
    run,
    scrollToKey: navigation.scrollToKey,
    turnAnchor,
  });
  const latest = useScrollToLatest({
    active,
    button: scrollToLatestButton,
    getHandle: () => navigation.handle,
    grantFollowLease: turn.grantBottomFollowLease,
    revokeFollowLease: turn.revokeBottomFollowLease,
  });

  const assignCoreRef = useCommittedCallback(
    (handle: MessageListHandle<TKey> | null) => {
      coreRef.current = handle;
    },
  );
  const handleLocation = useCommittedCallback(
    (location: MessageListScrollLocation) => {
      paginationState.evaluateLocation(location);
      turn.evaluateLocation(location);
      latest.evaluateLocation(location);
      onScrollLocationChange?.(location);
    },
  );
  const handleInitialSettled = useCommittedCallback(
    (result: MessageListScrollResult) => {
      const settledListKey = listKey;
      if (result.status === "settled") {
        const isCurrentInitialRun =
          initialRunKey !== undefined &&
          run?.status === "running" &&
          Object.is(initialRunKey, run.runKey);
        const restoreWon = canRestoreChatInitialState(
          initialPosition.restoredState,
          items,
          getItemKey,
        );
        const runInitialTargetWon =
          isCurrentInitialRun &&
          runInitialTarget !== undefined &&
          turnAnchor !== false &&
          initialPosition.explicitTarget === false &&
          !restoreWon;
        initialConsumedRunRef.current = {
          listKey,
          runKey: runInitialTargetWon ? initialRunKey : undefined,
        };
        setInitialReadyState({ listKey, ready: true });
      }
      onInitialTargetSettled?.(result);
      if (result.status !== "settled") {
        paginationState.markInitialSettled(result);
        return;
      }
      const epoch = ++initialSettleEpochRef.current;
      requestAnimationFrame(() => {
        if (
          epoch !== initialSettleEpochRef.current ||
          !Object.is(listKeyRef.current, settledListKey)
        ) {
          return;
        }
        const handle = coreRef.current;
        if (!handle) {
          return;
        }
        const location = handle.getScrollLocation();
        paginationState.markInitialSettled(result, location);
        latest.evaluateLocation(location);
      });
    },
  );

  const effectiveFollowOutput =
    turn.topAnchorLocksFollow || paginationState.suppressAfterFollow
      ? false
      : followOutput;
  const effectiveSlots = useMemo(() => {
    if (!turn.needsTailRunway) {
      return slots;
    }
    return {
      ...slots,
      footer: (
        <>
          {slots?.footer}
          <div
            aria-hidden="true"
            data-chat-message-list-turn-runway=""
            style={{ height: contentSize?.height ?? 1024 }}
          />
        </>
      ),
    };
  }, [contentSize?.height, slots, turn.needsTailRunway]);

  const beforeLoading = Boolean(pagination?.before?.isLoading);
  const afterLoading = Boolean(pagination?.after?.isLoading);
  const resolvedInitialLoading = initialLoadingState ?? (
    <ChatLoadingState ariaLabel={t("aria.loadingMessages")}>
      {t("loadingMessagesText")}
    </ChatLoadingState>
  );
  const coreEmptyState = (
    <ChatStateSurface>
      {initialLoading
        ? resolvedInitialLoading
        : (emptyState ?? t("emptyState"))}
    </ChatStateSurface>
  );
  const defaultBeforeLoading = (
    <ChatPaginationLoadingState ariaLabel={t("aria.loadingHistory")} />
  );
  const defaultAfterLoading = (
    <ChatPaginationLoadingState ariaLabel={t("aria.loadingMessages")} />
  );

  const sideMenuOptions =
    sideMenu === true ? {} : sideMenu === false ? undefined : sideMenu;
  const sideMenuSide = sideMenuOptions?.side ?? "right";
  const sideMenuNode = sideMenuOptions ? (
    <ChatMessageListSideMenu
      {...sideMenuOptions}
      active={active && sideMenuOptions.active !== false}
      getItemKey={getItemKey}
      items={items}
      navigationKey={listKey}
      scrollToKey={navigation.scrollToKey}
    />
  ) : null;

  return (
    <div
      className={[
        className,
        agenticConfig.getPrefixCls(
          "message-list-chat-message-list-appearance-1",
        ),
      ]
        .filter(Boolean)
        .join(" ")}
      data-chat-message-list=""
      style={{
        flexDirection: sideMenuSide === "left" ? "row-reverse" : "row",
        ...style,
      }}
    >
      <div
        data-chat-message-list-content=""
        ref={contentRef}
        className={agenticConfig.getPrefixCls(
          "message-list-chat-message-list-appearance-2",
        )}
      >
        <MessageList
          {...coreProps}
          active={active}
          ariaBusy={ariaBusy || initialLoading || beforeLoading || afterLoading}
          emptyState={coreEmptyState}
          estimateItemSize={estimateItemSize}
          followOutput={effectiveFollowOutput}
          getItemKey={getItemKey}
          initialTarget={effectiveInitialTarget}
          initialState={initialState}
          itemClassName={itemClassName ?? `${prefixCls}-chat-message-list-1`}
          items={items}
          listKey={listKey}
          onInitialTargetSettled={handleInitialSettled}
          onScrollLocationChange={handleLocation}
          ref={assignCoreRef}
          renderItem={renderItem}
          slots={effectiveSlots}
          stateStore={stateStore}
          className={agenticConfig.getPrefixCls(
            "message-list-chat-message-list-appearance-3",
          )}
        />

        {items.length > 0 && beforeLoading ? (
          <PaginationLoadingOverlay direction="before">
            {pagination?.before?.loadingState === undefined
              ? defaultBeforeLoading
              : pagination.before.loadingState}
          </PaginationLoadingOverlay>
        ) : null}
        {items.length > 0 && afterLoading ? (
          <PaginationLoadingOverlay direction="after">
            {pagination?.after?.loadingState === undefined
              ? defaultAfterLoading
              : pagination.after.loadingState}
          </PaginationLoadingOverlay>
        ) : null}
        {latest.enabled ? (
          <ScrollToLatest
            ariaLabel={t("aria.scrollToBottom")}
            bottomInset={latest.bottomInset}
            options={latest.options}
            renderProps={latest.renderProps}
          />
        ) : null}
      </div>
      {sideMenuNode}
    </div>
  );
}

function ChatMessageListWithRef<TItem, TKey extends Key>(
  props: ChatMessageListProps<TItem, TKey>,
  ref: ForwardedRef<ChatMessageListHandle<TKey>>,
) {
  return <ChatMessageListRuntime {...props} forwardedRef={ref} />;
}

export const ChatMessageList = forwardRef(ChatMessageListWithRef) as <
  TItem,
  TKey extends Key,
>(
  props: ChatMessageListProps<TItem, TKey> &
    RefAttributes<ChatMessageListHandle<TKey>>,
) => ReactElement;
