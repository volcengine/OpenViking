// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { compatibleModelEffort } from './runtime-catalog.mjs';
import { QUOTA_KEY } from './traex-quota-config.mjs';

const MAX_SNAPSHOT_BYTES = 16 * 1024;

export function parseQuotaSnapshot(value, now) {
  const { version, observedAt, daily } = value ?? {};
  if (version !== 1 || !Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > now
    || !daily || typeof daily !== 'object' || Array.isArray(daily)) return null;
  const entries = new Map();
  for (const [key, entry] of Object.entries(daily)) {
    const { usedPercent, resetsAt } = entry ?? {};
    if (QUOTA_KEY.test(key) && Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100
      && Number.isSafeInteger(resetsAt) && resetsAt > observedAt) {
      entries.set(key, { usedPercent, resetsAt });
    }
  }
  return { observedAt, entries };
}

export async function readQuotaSnapshot(file, now = Date.now) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) return null;
    return parseQuotaSnapshot(JSON.parse(buffer.toString('utf8', 0, offset)), now());
  } finally {
    await handle.close();
  }
}

export class TraexQuotaRouter {
  constructor(config, now = Date.now) {
    this.config = config;
    this.now = now;
    this.snapshot = null;
    this.latestObservation = 0;
    this.exceededUntil = 0;
    this.backup = null;
  }

  update(snapshot) {
    // Re-reading an older file must not reinstate an earlier quota window.
    this.snapshot = snapshot?.observedAt >= this.latestObservation ? snapshot : null;
    if (this.snapshot) this.latestObservation = snapshot.observedAt;
  }

  choose(preferred, catalogue) {
    const [primary, ...alternatives] = this.config.models;
    if (preferred.model?.toLowerCase() !== primary.model.toLowerCase()) return preferred;
    const now = this.now();
    const snapshot = this.snapshot;
    const fresh = snapshot && now - snapshot.observedAt <= 2 * this.config.pollMs;
    const entryFor = ({ quotaKey }) => {
      const entry = fresh ? snapshot.entries.get(quotaKey) : null;
      return entry?.resetsAt > now ? entry : null;
    };
    const settingsFor = ({ model }) => {
      const entry = catalogue.find(({ id }) => id.toLowerCase() === model.toLowerCase());
      const effort = compatibleModelEffort(entry, preferred.effort);
      return effort === undefined ? null : { model: entry.id, effort: preferred.effort ? (effort ?? '') : '' };
    };
    const threshold = this.config.switchAbovePercent;
    const main = entryFor(primary);
    if (main && main.usedPercent <= threshold && snapshot.observedAt >= this.exceededUntil
      && main.resetsAt > this.exceededUntil) {
      this.backup = null;
      this.exceededUntil = 0;
      return preferred;
    }
    const primaryAboveThreshold = main?.usedPercent > threshold;
    // A feed outage or a same-window dip alone does not invalidate the backup.
    const current = this.backup && !(entryFor(this.backup)?.usedPercent > threshold)
      ? settingsFor(this.backup) : null;
    if (primaryAboveThreshold) {
      this.exceededUntil = Math.max(this.exceededUntil, main.resetsAt);
    } else if (current) {
      return current;
    }
    // Once routed away, try another confirmed backup if the current one no
    // longer qualifies, even if the snapshot has no current primary usage.
    if (primaryAboveThreshold || this.backup) {
      for (const route of alternatives) {
        const entry = entryFor(route);
        const settings = settingsFor(route);
        if (entry && entry.usedPercent <= threshold && settings) {
          this.backup = route;
          return settings;
        }
      }
    }
    return current ?? preferred;
  }
}
