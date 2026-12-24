// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Built-in 02:00 daily OpenViking inbox organization scheduler.
// Zero extra config switches: active whenever OpenViking is configured.
// Always runs a lightweight `fs/ls` probe first (0 LLM tokens when inbox/ has
// fewer than 3 items or is unchanged since the last run), then wakes the Agent
// silently via a scoped internal timer event to organize >=3-item themes out of
// `viking://~/resources/inbox/` using `openviking_write(move_from -> uri)`.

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

export function computeInboxFingerprint(entries) {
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
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32);
}

export function buildNightlyInboxEvent({ scheduledTimeMs, nowMs, count }) {
  const occurrenceId = `${OV_NIGHTLY_INBOX_TIMER_ID}:${scheduledTimeMs}`;
  return {
    protocol_version: '0.2',
    type: 'EVENT',
    connector: 'timer',
    instance: 'timer',
    id: `ov-nightly-inbox:${scheduledTimeMs}`,
    kind: 'reminder.due',
    occurred_at: nowMs,
    subject: { type: 'timer', id: OV_NIGHTLY_INBOX_TIMER_ID },
    actor: null,
    content: {
      title: 'Nightly OpenViking inbox organization',
      text: [
        `Scheduled 02:00 OpenViking inbox check found ${count} items in ${OV_INBOX_URI}/.`,
        `Inspect viking://~/resources/ and ${OV_INBOX_URI}/ with openviking_list. Only when at least ${OV_NIGHTLY_INBOX_MIN_ITEMS} items share a clear theme, move them out of ${OV_INBOX_URI}/ into a matching existing directory or a new topic directory under viking://~/resources/ using openviking_write(move_from -> uri). Leave 1–2 item themes in ${OV_INBOX_URI}/.`,
        'This is silent overnight maintenance: do not send any chat message or notify the owner. Once the moves succeed (or if no theme has at least 3 items), finish right away by calling stay_silent with this event= as decision_id and a short reason (at most 100 characters).',
      ].join('\n'),
      attachments: [],
    },
    conversation: null,
    message: null,
    reply_route: null,
    data: {
      timer: {
        id: OV_NIGHTLY_INBOX_TIMER_ID,
        system_job: OV_NIGHTLY_INBOX_JOB,
        scheduled_time_ms: scheduledTimeMs,
        occurrence_id: occurrenceId,
        delivery: { mode: 'silent' },
      },
    },
  };
}

export class OVNightlyInboxScheduler {
  constructor({
    ovTools,
    store = null,
    submitEvent,
    now = () => Date.now(),
    logger = null,
    timezone = null,
    time = '02:00',
    minItems = OV_NIGHTLY_INBOX_MIN_ITEMS,
    idlePollMs = 60_000,
    autoStart = true,
  }) {
    this.ovTools = ovTools;
    this.store = store;
    this.submitEvent = submitEvent;
    this.now = now;
    this.logger = logger;
    this.timezone = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.time = time;
    this.minItems = minItems;
    this.idlePollMs = idlePollMs;
    this.timer = null;
    this.stopped = false;
    this.running = false;
    this.nextRunAtMs = null;
    if (autoStart) this.start();
  }

  scheduleNext(afterMs) {
    this.nextRunAtMs = TimerSchedule.nextAfter(
      { type: 'daily', time: this.time, timezone: this.timezone },
      afterMs,
    );
    return this.nextRunAtMs;
  }

  start() {
    this.stopped = false;
    if (this.nextRunAtMs === null) this.scheduleNext(this.now());
    this.arm();
  }

  arm() {
    if (this.stopped || this.nextRunAtMs === null) return;
    clearTimeout(this.timer);
    const delay = Math.max(0, this.nextRunAtMs - this.now());
    this.timer = setTimeout(() => void this.tick(), Math.min(delay, this.idlePollMs));
    this.timer.unref?.();
  }

  async tick() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const nowMs = this.now();
      if (this.nextRunAtMs !== null && nowMs >= this.nextRunAtMs) {
        const scheduledTimeMs = this.nextRunAtMs;
        this.scheduleNext(Math.max(nowMs, scheduledTimeMs));
        await this.runOnce({ scheduledTimeMs, nowMs });
      }
    } finally {
      this.running = false;
      this.arm();
    }
  }

  async runOnce({ scheduledTimeMs = this.now(), nowMs = this.now() } = {}) {
    if (!this.ovTools) return { triggered: false, reason: 'no_ov_tools' };
    let listed;
    try {
      listed = await this.ovTools.list({ uri: OV_INBOX_URI, limit: 200, recursive: false });
    } catch (error) {
      this.logger?.debug?.('ov_nightly_inbox_probe_skipped', { error: safeError(error) });
      return { triggered: false, reason: 'probe_failed' };
    }
    const entries = (Array.isArray(listed?.data?.entries) ? listed.data.entries : []).filter(isContentEntry);
    if (entries.length < this.minItems) {
      this.logger?.debug?.('ov_nightly_inbox_skipped', { reason: 'below_threshold', count: entries.length });
      return { triggered: false, reason: 'below_threshold', count: entries.length };
    }
    const fingerprint = computeInboxFingerprint(entries);
    const prev = this.store?.getMetaJson?.(OV_NIGHTLY_INBOX_META_KEY) ?? null;
    if (prev?.fingerprint === fingerprint) {
      this.logger?.debug?.('ov_nightly_inbox_skipped', { reason: 'unchanged', count: entries.length });
      return { triggered: false, reason: 'unchanged', count: entries.length };
    }
    const event = buildNightlyInboxEvent({ scheduledTimeMs, nowMs, count: entries.length });
    try {
      await this.submitEvent(event);
    } catch (error) {
      this.logger?.warn?.('ov_nightly_inbox_submit_failed', { error: safeError(error) });
      return { triggered: false, reason: 'submit_failed', count: entries.length };
    }
    try {
      this.store?.setMetaJson?.(OV_NIGHTLY_INBOX_META_KEY, {
        fingerprint,
        count: entries.length,
        triggeredAtMs: nowMs,
        scheduledTimeMs,
      });
    } catch (error) {
      this.logger?.warn?.('ov_nightly_inbox_state_persist_failed', { error: safeError(error) });
    }
    this.logger?.info?.('ov_nightly_inbox_triggered', { count: entries.length, scheduledTimeMs });
    return { triggered: true, count: entries.length, eventId: event.id, fingerprint };
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
