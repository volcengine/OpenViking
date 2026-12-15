/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export { I18nProvider, useI18n, useT, interpolate } from "./context";
export { defaultCatalogs, en, zhCN, type Messages } from "./catalog";
export type {
  DeepPartial,
  I18nProviderProps,
  Locale,
  TFunction,
  Widen,
} from "./types";
