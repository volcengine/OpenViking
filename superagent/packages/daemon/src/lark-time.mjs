// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Lark sends seconds on some flat notices, milliseconds on messages and
// microseconds on card callbacks. Meeting payloads may also use ISO dates.
export function larkTimestampMs(value, fallback = Date.now()) {
  const source = String(value ?? '').trim();
  if (!source) return fallback;
  if (/^\d+$/.test(source)) {
    const time = Number(source);
    if (!Number.isSafeInteger(time)) return fallback;
    if (time < 1e10) return time * 1000;
    return time > 1e14 ? Math.trunc(time / 1000) : time;
  }
  const parsed = Date.parse(source);
  return Number.isFinite(parsed) ? parsed : fallback;
}
