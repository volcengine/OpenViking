/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Locale } from "../types";
import { en } from "./en";
import { zhCN, type Messages } from "./zh-CN";

export { zhCN, en };
export type { Messages };

/**
 * Default catalogs keyed by locale. Consumers building custom overrides can
 * import this from `@ark-design/ui/i18n` and spread over one entry.
 */
export const defaultCatalogs: Record<Locale, Messages> = {
  "zh-CN": zhCN,
  en,
};
