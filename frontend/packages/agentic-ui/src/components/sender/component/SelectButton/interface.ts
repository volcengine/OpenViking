/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ReactNode } from "react";

export type ArkSelectButtonOption = {
  label: ReactNode;
  value: string | number;
  description?: ReactNode;
  extra?: Record<string, any>;
};

export type ArkSelectButtonProps = {
  value?: string | number;
  defaultValue?: string | number;
  options: ArkSelectButtonOption[];
  onChange?: (value: string | number) => void;
  isActive?: boolean;
  buttonIcon?: ReactNode;
  buttonLabel?:
    | ReactNode
    | ((selectedOption?: ArkSelectButtonOption) => ReactNode);
};
