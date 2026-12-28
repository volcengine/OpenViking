/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Locale } from "../types";
import { en } from "./en";
import { zhCN, type Messages } from "./zh-CN";

export { zhCN, en };
export type { Messages };

/** Built-in translations used by the Agentic UI components. */
export const defaultCatalogs: Record<Locale, Messages> = {
  "zh-CN": zhCN,
  en,
};
