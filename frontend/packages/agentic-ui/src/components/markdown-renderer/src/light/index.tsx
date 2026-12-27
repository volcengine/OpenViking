/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export { MDRenderer as MDRendererLight } from "../ui/md-box";
export type {
  MDRendererController as MDRendererLightController,
  MDRendererProps as MDRendererLightProps,
} from "../types";

export type {
  MDRendererController,
  MDRendererProps,
} from "../types";
export * from "../types";
export * from "../plugins";
export { createTextSlotsFromMatches } from "../text-slots";
export { useSmoothText } from "../engine/smooth";
export type {
  SmoothOnTextBreakParams,
  SmoothOnUpdateParams,
  SmoothOptions,
  UseSmoothTextReturnValue,
} from "../engine/smooth";
