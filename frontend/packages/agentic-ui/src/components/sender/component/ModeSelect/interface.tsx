/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ReactNode } from "react";

export type ModeSelectProps = {
  value?: string;
  onChange?: (mode: string) => void;
  defaultValue?: string;
  options?: { value: string; label: string; icon?: ReactNode }[];
  docUrl?: string;
  title?: ReactNode;
};
