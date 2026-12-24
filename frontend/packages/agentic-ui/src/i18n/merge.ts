/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/**
 * Tiny deep-merge tailored for i18n message catalogs.
 *
 * Rules:
 *   - Plain-object leaves recurse; the returned object is a new reference.
 *   - Every other value (string, number, boolean, array, function, null) is
 *     replaced wholesale — matching how translation tables should behave.
 *
 * The result type is `T` (the base) because catalog leaves are typed as
 * strings; overrides at unknown paths are silently dropped by the type
 * checker, and runtime behavior for unknown paths is "no-op" (they just get
 * copied through).
 */
export function deepMergeMessages<T extends object>(
  base: T,
  override: unknown,
): T {
  if (!isPlainObject(override)) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    const current = out[key];
    if (isPlainObject(current) && isPlainObject(value)) {
      out[key] = deepMergeMessages(current, value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
