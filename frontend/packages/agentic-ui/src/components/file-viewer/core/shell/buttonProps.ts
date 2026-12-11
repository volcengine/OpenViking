/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ButtonProps } from "@arco-design/web-react";

export const TOOLBAR_ICON_BUTTON_PROPS = {
  htmlType: "button",
  iconOnly: true,
  shape: "square",
  size: "mini",
  type: "outline",
} satisfies ButtonProps;

export const TOOLBAR_TEXT_BUTTON_PROPS = {
  htmlType: "button",
  size: "small",
  type: "secondary",
} satisfies ButtonProps;
