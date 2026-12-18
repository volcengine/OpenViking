/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ForwardedRef, Key } from "react";

import type { CoreListLifecycle } from "../hooks/core-use-list-lifecycle";
import type { MessageListHandle, MessageListProps } from "../types/core";

export interface CoreRuntimeProps<TItem, TKey extends Key>
  extends MessageListProps<TItem, TKey> {
  forwardedRef: ForwardedRef<MessageListHandle<TKey>>;
  lifecycle: CoreListLifecycle;
}
