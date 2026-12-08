// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { modelIdPattern } from './runtime-catalog.mjs';

export const TRAEX_QUOTA_ENV = 'OV_SUPERAGENT_TRAEX_QUOTA_ROUTING';
export const QUOTA_KEY = /^[\w-]{1,128}$/;

export function parseTraexQuotaRouting(value = {}, label = 'traexQuotaRouting') {
  const fail = (field, rule) => { throw new Error(`${label}.${field} ${rule}`); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!['enabled', 'switchAbovePercent', 'pollMs', 'models'].includes(key)) fail(key, 'is not supported');
  }
  const { enabled = false, switchAbovePercent = 80, pollMs = 60_000, models = [] } = value;
  if (typeof enabled !== 'boolean') fail('enabled', 'must be a boolean');
  if (!Number.isFinite(switchAbovePercent) || switchAbovePercent < 0 || switchAbovePercent >= 100) {
    fail('switchAbovePercent', 'must be in [0, 100)');
  }
  if (!Number.isSafeInteger(pollMs) || pollMs < 1_000 || pollMs > 300_000) fail('pollMs', 'must be 1000–300000');
  if (!Array.isArray(models) || models.length > 8 || (enabled && models.length < 2)) fail('models', 'requires 2–8 entries when enabled');
  const ids = new Set();
  const keys = new Set();
  const routes = models.map((entry, i) => {
    if (!entry || Object.keys(entry).length !== 2 || typeof entry.model !== 'string'
      || !modelIdPattern('traex').test(entry.model) || typeof entry.quotaKey !== 'string'
      || !QUOTA_KEY.test(entry.quotaKey)) fail(`models[${i}]`, 'must specify a model and quotaKey');
    const id = entry.model.toLowerCase();
    if (ids.has(id) || keys.has(entry.quotaKey)) fail(`models[${i}]`, 'duplicates a model or quotaKey');
    ids.add(id);
    keys.add(entry.quotaKey);
    return Object.freeze({ model: entry.model, quotaKey: entry.quotaKey });
  });
  return Object.freeze({ enabled, switchAbovePercent, pollMs, models: Object.freeze(routes) });
}
