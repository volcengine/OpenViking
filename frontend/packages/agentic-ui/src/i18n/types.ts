/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ReactNode } from "react";

/**
 * Locales supported out of the box.
 *
 * Additional locales can be supplied by consumers via `messages` on the
 * provider (deep-merged over the active locale catalog). The union stays
 * closed here so `useI18n().locale` remains type-safe for switch statements.
 */
export type Locale = "zh-CN" | "en";

/**
 * Widen `string` literals to `string` and drop `readonly` — used to derive the
 * `Messages` shape from the zh-CN catalog `as const` literal. Every leaf
 * becomes `string`, so English translations must match the shape but not the
 * exact wording.
 */
export type Widen<T> = T extends string
  ? string
  : T extends readonly (infer U)[]
    ? Widen<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: Widen<T[K]> }
      : T;

/**
 * A recursive optional variant of `T`. Used for the `messages` override prop
 * so consumers can override any subset of leaves without providing the full
 * catalog.
 */
export type DeepPartial<T> = T extends object
  ? { [K in keyof T]?: DeepPartial<T[K]> }
  : T;

/**
 * A translator function bound to the active locale. Accepts a dotted key path
 * relative to the (optional) namespace fixed by `useT`, plus a params bag for
 * `{placeholder}` interpolation.
 */
export type TFunction = (
  key: string,
  params?: Record<string, unknown>,
) => string;

export interface I18nProviderProps<Messages = unknown> {
  /**
   * Active locale. Defaults to `zh-CN` when omitted so `<I18nProvider>` with
   * no props renders the historical (Chinese) strings unchanged.
   */
  locale?: Locale;
  /**
   * Deep-partial override merged over the active locale catalog. Useful for
   * one-off wording tweaks without forking a full catalog file.
   */
  messages?: DeepPartial<Messages>;
  children: ReactNode;
}
