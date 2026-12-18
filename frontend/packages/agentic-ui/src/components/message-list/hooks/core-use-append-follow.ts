/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useLayoutEffect, type Key, type RefObject } from "react";

import type {
  MessageListFollowOutput,
  MessageListHandle,
  MessageListScrollActivity,
} from "../types/core";

type AppendFollowCommands<TKey extends Key> = Pick<
  MessageListHandle<TKey>,
  "scrollToEnd"
>;

interface UseCoreAppendFollowOptions<TKey extends Key> {
  active: boolean;
  activityRef: RefObject<MessageListScrollActivity>;
  commands: AppendFollowCommands<TKey>;
  request: { behavior: Exclude<MessageListFollowOutput, false> } | undefined;
  stickyToEndRef: RefObject<boolean>;
}

/** Uses the real DOM end instead of virtual-core's scrollMargin-relative end. */
export const useCoreAppendFollow = <TKey extends Key>({
  active,
  activityRef,
  commands,
  request,
  stickyToEndRef,
}: UseCoreAppendFollowOptions<TKey>) => {
  useLayoutEffect(() => {
    const owner = activityRef.current.owner;
    if (
      !active ||
      !request ||
      !stickyToEndRef.current ||
      owner === "user" ||
      owner === "command"
    ) {
      return;
    }
    void commands.scrollToEnd({
      behavior: request.behavior,
      cause: "follow-output",
    });
  }, [active, activityRef, commands, request, stickyToEndRef]);
};
