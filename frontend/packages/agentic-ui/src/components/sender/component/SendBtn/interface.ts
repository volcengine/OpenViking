/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ButtonHTMLAttributes, ReactNode } from "react";

export type SendBtnProps = {
  onSend?: (e: Event) => Promise<void> | void;
  onStop?: (e: Event) => Promise<void> | void;
  sending?: boolean;
  tip?: ReactNode;
  shape?: "square" | "circle";
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "type">;
