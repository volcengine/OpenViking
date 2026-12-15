/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import type { ReactNode } from "react";

import { Loader2 } from "lucide-react";

export function ChatStateSurface({ children }: { children: ReactNode }) {
  const agenticConfig = useConfig();
  return (
    <div
      data-chat-message-list-state=""
      className={agenticConfig.getPrefixCls(
        "message-list-components-chat-state-surfaces-appearance-1",
      )}
    >
      {children}
    </div>
  );
}

export function ChatLoadingState({
  ariaLabel,
  children,
}: {
  ariaLabel: string;
  children?: ReactNode;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("message-list");

  return (
    <div
      aria-label={ariaLabel}
      role="status"
      className={agenticConfig.getPrefixCls(
        "message-list-components-chat-state-surfaces-appearance-2",
      )}
    >
      <Loader2
        aria-hidden
        className={`${prefixCls}-components-chat-state-surfaces-1`}
        data-chat-message-list-loading-icon=""
        size={18}
      />
      {children}
    </div>
  );
}

export function ChatPaginationLoadingState({
  ariaLabel,
}: {
  ariaLabel: string;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("message-list");

  return (
    <div
      aria-label={ariaLabel}
      className={`${prefixCls}-components-chat-state-surfaces-2`}
      data-chat-message-list-default-pagination-loading=""
      role="status"
    >
      <Loader2
        aria-hidden
        className={`${prefixCls}-components-chat-state-surfaces-3`}
        data-chat-message-list-loading-icon=""
      />
    </div>
  );
}

export function PaginationLoadingOverlay({
  children,
  direction,
}: {
  children: ReactNode;
  direction: "before" | "after";
}) {
  const agenticConfig = useConfig();
  return (
    <div
      data-chat-message-list-pagination-loading={direction}
      className={agenticConfig.getPrefixCls(
        "message-list-components-chat-state-surfaces-appearance-3",
      )}
      style={{
        bottom: direction === "after" ? 0 : undefined,
        top: direction === "before" ? 0 : undefined,
      }}
    >
      {children}
    </div>
  );
}
