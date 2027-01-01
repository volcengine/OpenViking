/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import { useState } from "react";

import { ArrowDown, Loader2 } from "lucide-react";

import type {
  ChatMessageListScrollToLatestButtonOptions,
  ChatMessageListScrollToLatestRenderProps,
} from "../../types/chat";

interface ScrollToLatestProps {
  ariaLabel: string;
  bottomInset: number;
  options: ChatMessageListScrollToLatestButtonOptions | undefined;
  renderProps: ChatMessageListScrollToLatestRenderProps;
}

export function ScrollToLatest({
  ariaLabel,
  bottomInset,
  options,
  renderProps,
}: ScrollToLatestProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("message-list");

  const [reducedMotion] = useState(
    () =>
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches),
  );
  if (options?.render) {
    return options.render(renderProps);
  }

  const { onClick, pending, visible } = renderProps;
  return (
    <button
      aria-hidden={!visible}
      aria-label={ariaLabel}
      data-chat-message-list-scroll-to-latest=""
      disabled={pending}
      onClick={onClick}
      className={agenticConfig.getPrefixCls(
        "message-list-components-chat-scroll-to-latest-appearance-1",
      )}
      style={{
        bottom: bottomInset + 16,
        cursor: pending ? "wait" : "pointer",
        opacity: visible ? 1 : 0,
        pointerEvents: visible ? "auto" : "none",
        transform: visible ? "translateY(0)" : "translateY(6px)",
        transition: reducedMotion
          ? "none"
          : "opacity 160ms ease, transform 160ms ease",
      }}
      tabIndex={visible ? 0 : -1}
      type="button"
    >
      {pending ? (
        <Loader2
          aria-hidden
          className={`${prefixCls}-components-chat-scroll-to-latest-1`}
          size={16}
        />
      ) : (
        <ArrowDown aria-hidden size={16} />
      )}
    </button>
  );
}
