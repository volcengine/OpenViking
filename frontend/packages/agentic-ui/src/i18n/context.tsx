/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { createContext, useContext, useMemo, type ReactElement } from "react";

import { defaultCatalogs, zhCN, type Messages } from "./catalog";
import { deepMergeMessages } from "./merge";
import type { I18nProviderProps, Locale, TFunction } from "./types";

/**
 * Substitute `{name}` placeholders in `template` with values from `params`.
 *
 * Mirrors the stub interpolator that lived (duplicated) in `thinking-step`
 * and `web-search`. Missing keys are replaced with an empty string so a
 * catalog author can't accidentally leak `{count}` into the UI.
 */
export function interpolate(
  template: string,
  params?: Record<string, unknown>,
): string {
  if (!params) return template;
  let out = template;
  for (const [k, v] of Object.entries(params)) {
    out = out.replaceAll(
      `{${k}}`,
      v === undefined || v === null ? "" : String(v),
    );
  }
  return out;
}

function getPath(source: unknown, path: string): string | undefined {
  const parts = path.split(".");
  let current: unknown = source;
  for (const part of parts) {
    if (current !== null && typeof current === "object" && part in current) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return typeof current === "string" ? current : undefined;
}

interface I18nContextValue {
  locale: Locale;
  /** Active locale catalog with `messages` override already deep-merged in. */
  messages: Messages;
  t: TFunction;
}

const missingKeyWarned = new Set<string>();

function warnMissing(key: string) {
  if (process.env.NODE_ENV === "production") return;
  if (missingKeyWarned.has(key)) return;
  missingKeyWarned.add(key);
  console.warn(`[@openviking/agentic-ui/i18n] Missing translation for "${key}"`);
}

/**
 * Build a `t` closure over the fallback chain:
 *   1. active-locale (already-merged) catalog
 *   2. zh-CN catalog  — source-of-truth safety net
 *   3. the key itself — debugging aid
 * A dev-mode `console.warn` fires once per missing key.
 */
function makeT(active: Messages): TFunction {
  return (key, params) => {
    const activeHit = getPath(active, key);
    if (activeHit !== undefined) return interpolate(activeHit, params);
    const fallbackHit = getPath(zhCN, key);
    if (fallbackHit !== undefined) {
      warnMissing(key);
      return interpolate(fallbackHit, params);
    }
    warnMissing(key);
    return key;
  };
}

// Default context value uses zh-CN so `useI18n()` outside any Provider
// returns valid strings — this is what preserves today's rendered output.
const defaultContextValue: I18nContextValue = {
  locale: "zh-CN",
  messages: zhCN,
  t: makeT(zhCN),
};

const I18nContext = createContext<I18nContextValue>(defaultContextValue);

export function I18nProvider({
  locale = "zh-CN",
  messages,
  children,
}: I18nProviderProps<Messages>): ReactElement {
  const value = useMemo<I18nContextValue>(() => {
    const base = defaultCatalogs[locale] ?? zhCN;
    const merged = messages ? deepMergeMessages(base, messages) : base;
    return { locale, messages: merged, t: makeT(merged) };
  }, [locale, messages]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/**
 * Read the active locale + a translator scoped to the full catalog. Prefer
 * `useT(namespace)` at call sites — it produces a shorter, namespace-relative
 * `t` and keeps message keys grouped by component.
 */
export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

/**
 * `useT("activityTimeline")` returns `t("status.queued")`; the namespace is
 * prepended before resolution. Calling `useT()` with no argument returns a
 * `t` that accepts fully-qualified keys (equivalent to `useI18n().t`).
 */
export function useT(namespace?: string): TFunction {
  const { t } = useI18n();
  return useMemo<TFunction>(() => {
    if (!namespace) return t;
    return (key, params) => t(`${namespace}.${key}`, params);
  }, [t, namespace]);
}
