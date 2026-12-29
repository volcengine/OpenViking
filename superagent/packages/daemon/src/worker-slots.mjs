// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The most worker slots, and the most reserved ones, an instance may set
// (config.mjs bounds its env the same).
export const MAX_WORKER_SLOTS = 64;

export function validSlotCount(value, min) {
  return Number.isInteger(value) && value >= min && value <= MAX_WORKER_SLOTS;
}

// Persisted overrides are decimal strings. Empty means inherit, including
// when the inherited or explicit reserved count is zero.
export function workerSlotValues(slots, reservedSlots, fallback = {}) {
  function count(value, min, base) {
    const number = /^\d+$/.test(value) ? Number(value) : NaN;
    return validSlotCount(number, min) ? number : base ?? null;
  }
  return { slots: count(slots, 1, fallback.slots), reservedSlots: count(reservedSlots, 0, fallback.reservedSlots) };
}
