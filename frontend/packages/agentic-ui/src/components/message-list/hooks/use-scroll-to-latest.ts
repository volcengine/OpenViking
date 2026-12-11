/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useRef, useState, type Key } from "react";

import { useRafState } from "ahooks";

import type {
  ChatMessageListHandle,
  ChatMessageListScrollToLatestButtonOptions,
  ChatMessageListScrollToLatestRenderProps,
} from "../types/chat";
import type { MessageListScrollLocation } from "../types/core";
import { useCommittedCallback } from "./use-committed-callback";
import { useCommittedLatest } from "./use-committed-latest";

const DEFAULT_THRESHOLD = 150;

interface UseScrollToLatestOptions<TKey extends Key> {
  active: boolean;
  button: false | ChatMessageListScrollToLatestButtonOptions | undefined;
  getHandle: () => ChatMessageListHandle<TKey> | null;
  grantFollowLease: () => void;
  revokeFollowLease: () => void;
}

export function useScrollToLatest<TKey extends Key>({
  active,
  button,
  getHandle,
  grantFollowLease,
  revokeFollowLease,
}: UseScrollToLatestOptions<TKey>) {
  const options = button === false ? undefined : button;
  const enabled = button !== false;
  const visibleRef = useRef(false);
  const endInsetRef = useRef(0);
  const requestEpochRef = useRef(0);
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [bottomInset, setBottomInset] = useState(0);
  const [renderLocation, setRenderLocation] =
    useRafState<MessageListScrollLocation>();
  const optionsRef = useCommittedLatest(options);

  const evaluateLocation = useCommittedCallback(
    (location: MessageListScrollLocation) => {
      const nextVisible =
        active &&
        enabled &&
        location.distanceFromEnd >
          (optionsRef.current?.threshold ?? DEFAULT_THRESHOLD);
      if (visibleRef.current !== nextVisible) {
        visibleRef.current = nextVisible;
        setVisible(nextVisible);
      }
      if (endInsetRef.current !== location.viewportEndInset) {
        endInsetRef.current = location.viewportEndInset;
        setBottomInset(location.viewportEndInset);
      }
      if (optionsRef.current?.render) {
        setRenderLocation(location);
      }
    },
  );

  const onClick = useCommittedCallback(() => {
    const handle = getHandle();
    if (!handle || !active) {
      return;
    }
    const requestEpoch = ++requestEpochRef.current;
    const configuredBehavior = optionsRef.current?.behavior ?? "smooth";
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const behavior =
      configuredBehavior === "smooth" && reducedMotion
        ? "auto"
        : configuredBehavior;

    grantFollowLease();
    setPending(true);
    void handle.scrollToEnd({ behavior }).then(
      (result) => {
        if (result.status !== "settled") {
          revokeFollowLease();
        }
        if (requestEpochRef.current === requestEpoch) {
          setPending(false);
        }
      },
      () => {
        revokeFollowLease();
        if (requestEpochRef.current === requestEpoch) {
          setPending(false);
        }
      },
    );
  });

  useEffect(() => {
    if (active) {
      return;
    }
    requestEpochRef.current += 1;
    visibleRef.current = false;
    setVisible(false);
    setPending(false);
  }, [active]);

  const renderProps: ChatMessageListScrollToLatestRenderProps = {
    location: renderLocation,
    onClick,
    pending,
    visible,
  };

  return { bottomInset, enabled, evaluateLocation, options, renderProps };
}
