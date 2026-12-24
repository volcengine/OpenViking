// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Built-in 02:00 daily OpenViking inbox organization filter plugin.
// Reuses the standard TimerRepository + TimerConnector table with a system flag
// and a pre-trigger filter: runs a lightweight paginated `fs/ls` probe first
// (0 LLM tokens when inbox/ has <3 items or is unchanged since the last settled
// run), then lets TimerConnector wake the Agent silently.

import { createHash } from 'node:crypto';
import { safeError } from './logger.mjs';
import { TimerSchedule } from './timers.mjs';

export const OV_NIGHTLY_INBOX_TIMER_ID = 'tm_ov_nightly_inbox';
export const OV_NIGHTLY_INBOX_JOB = 'ov_nightly_inbox';
export const OV_NIGHTLY_INBOX_MIN_ITEMS = 3;
export const OV_NIGHTLY_INBOX_META_KEY = 'ov_nightly_inbox_state';
const OV_INBOX_URI = 'viking://~/resources/inbox';

function isContentEntry(entry) {
  const uri = String(entry?.uri ?? '').trim();
  if (!uri) return false;
  const leaf = uri.replace(/\/+$/, '').split('/').pop() ?? '';
  return leaf !== '.abstract.md' && leaf !== '.overview.md';
}

export function computeInboxFingerprint(entries, { truncated = false } = {}) {
  const lines = (Array.isArray(entries) ? entries : [])
    .filter(isContentEntry)
    .map((entry) => {
      const uri = String(entry.uri ?? '').trim().replace(/\/+$/, '');
      const tags = Array.isArray(entry.tags)
        ? [...entry.tags].map((t) => String(t).trim()).filter(Boolean).sort()
        : [];
      return `${uri}|${tags.join(',')}`;
    })
    .sort();
  if (truncated) lines.push('__truncated__');
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32);
}

export function buildNightlyInboxPrompt({ count, truncated = false }) {
  const countText = truncated ? `at least ${count} items (truncated after paginated probe)` : `${count} items`;
  return [
    `Scheduled 02:00 OpenViking inbox check found ${countText} in ${OV_INBOX_URI}/.`,
    `Inspect viking://~/resources/ and ${OV_INBOX_URI}/ with openviking_list. Only when at least ${OV_NIGHTLY_INBOX_MIN_ITEMS} items share a clear theme, move them out of ${OV_INBOX_URI}/ into a matching existing directory or a new topic directory under viking://~/resources/ using openviking_write(move_from -> uri). Leave 1–2 item themes in ${OV_INBOX_URI}/.`,
    'This is silent overnight maintenance: do not send any chat message or notify the owner. Once the moves succeed (or if no theme has at least 3 items), finish right away by calling stay_silent with this event= as decision_id and a short reason (at most 100 characters).',
  ].join('\n');
}

export function buildOVNightlyInboxTimerSpec({
  timezone = null,
  time = '02:00',
  nowMs = Date.now(),
} = {}) {
  return {
    timerId: OV_NIGHTLY_INBOX_TIMER_ID,
    title: 'Nightly OpenViking inbox organization',
    text: buildNightlyInboxPrompt({ count: OV_NIGHTLY_INBOX_MIN_ITEMS }),
    schedule: { type: 'daily', time, timezone: timezone || undefined },
    timezone: timezone || undefined,
    delivery: {
      mode: 'silent',
      system: true,
      system_job: OV_NIGHTLY_INBOX_JOB,
      filter: OV_NIGHTLY_INBOX_JOB,
    },
    nowMs,
  };
}

export async function ensureOVNightlyInboxTimer(repository, {
  timezone = null,
  time = '02:00',
  nowMs = Date.now(),
  logger = null,
} = {}) {
  if (!repository) return null;
  let existing = repository.get(OV_NIGHTLY_INBOX_TIMER_ID)
    ?? repository.findByDecision('system', OV_NIGHTLY_INBOX_JOB);
  if (!existing) {
    const normalized = TimerSchedule.normalize({ type: 'daily', time, timezone: timezone || undefined }, { nowMs });
    existing = await repository.create({
      timerId: OV_NIGHTLY_INBOX_TIMER_ID,
      title: 'Nightly OpenViking inbox organization',
      text: buildNightlyInboxPrompt({ count: OV_NIGHTLY_INBOX_MIN_ITEMS }),
      timezone: normalized.timezone,
      schedule: normalized.schedule,
      nextRunAtMs: normalized.nextRunAtMs,
      maxRuns: null,
      delivery: {
        mode: 'silent',
        system: true,
        system_job: OV_NIGHTLY_INBOX_JOB,
        filter: OV_NIGHTLY_INBOX_JOB,
      },
      createdFromEventId: OV_NIGHTLY_INBOX_JOB,
      createdFromSource: 'system',
      createdAtMs: nowMs,
    });
  }
  logger?.info?.('ov_nightly_inbox_scheduled', {
    timerId: existing.timerId,
    timezone: existing.timezone,
    time: existing.schedule?.time ?? time,
    nextRunAt: existing.nextRunAtMs ? new Date(existing.nextRunAtMs).toISOString() : null,
  });
  return existing;
}

export function createOVNightlyInboxFilter({
  ovTools,
  store = null,
  logger = null,
  minItems = OV_NIGHTLY_INBOX_MIN_ITEMS,
  pageSize = 200,
  maxPages = 5,
}) {
  return async ({ scheduledTimeMs, nowMs }) => {
    if (!ovTools) return { allow: false, reason: 'no_ov_tools' };
    const allEntries = [];
    let offset = 0;
    let truncated = false;
    for (let page = 0; page < maxPages; page += 1) {
      let listed;
      try {
        listed = await ovTools.list({ uri: OV_INBOX_URI, limit: pageSize, offset, recursive: false });
      } catch (error) {
        logger?.debug?.('ov_nightly_inbox_probe_skipped', { error: safeError(error), offset });
        return { allow: false, reason: 'probe_failed' };
      }
      const batch = Array.isArray(listed?.data?.entries) ? listed.data.entries : [];
      allEntries.push(...batch);
      if (!listed?.data?.has_more || batch.length === 0) {
        truncated = false;
        break;
      }
      offset += batch.length;
      if (page === maxPages - 1) truncated = true;
    }
    const entries = allEntries.filter(isContentEntry);
    if (entries.length < minItems) {
      try {
        store?.setMetaJson?.(OV_NIGHTLY_INBOX_META_KEY, null);
      } catch (error) {
        logger?.warn?.('ov_nightly_inbox_state_clear_failed', { error: safeError(error) });
      }
      logger?.debug?.('ov_nightly_inbox_skipped', { reason: 'below_threshold', count: entries.length });
      return { allow: false, reason: 'below_threshold', count: entries.length };
    }
    const fingerprint = computeInboxFingerprint(entries, { truncated });
    const prev = store?.getMetaJson?.(OV_NIGHTLY_INBOX_META_KEY) ?? null;
    const prevSettled = Boolean(prev?.eventId && store?.decisionFor?.('timer', prev.eventId));
    if (prev?.fingerprint === fingerprint && prevSettled) {
      logger?.debug?.('ov_nightly_inbox_skipped', { reason: 'unchanged', count: entries.length });
      return { allow: false, reason: 'unchanged', count: entries.length };
    }
    logger?.info?.('ov_nightly_inbox_triggered', { count: entries.length, truncated, scheduledTimeMs });
    return {
      allow: true,
      count: entries.length,
      truncated,
      fingerprint,
      text: buildNightlyInboxPrompt({ count: entries.length, truncated }),
      onSubmitted(event) {
        try {
          store?.setMetaJson?.(OV_NIGHTLY_INBOX_META_KEY, {
            fingerprint,
            eventId: event.id,
            count: entries.length,
            truncated,
            triggeredAtMs: nowMs,
            scheduledTimeMs,
          });
        } catch (error) {
          logger?.warn?.('ov_nightly_inbox_state_persist_failed', { error: safeError(error) });
        }
      },
    };
  };
}
