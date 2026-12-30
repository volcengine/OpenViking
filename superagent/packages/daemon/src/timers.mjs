// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import { isCompactTools } from './actions/tools.mjs';
import { safeError } from './logger.mjs';

const TIMER_ID_PREFIX = 'tm_';
export const DEFAULT_OCCURRENCE_CHECK_DELAY_MS = 5 * 60 * 1000;
export const MAX_OCCURRENCE_CHECK_ATTEMPTS = 5;
export const OCCURRENCE_CHECK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function number(value) {
  return typeof value === 'bigint' ? Number(value) : value;
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value;
}

function timerRow(row) {
  if (!row) return null;
  return {
    timerId: row.timer_id,
    title: row.title,
    text: row.text,
    timezone: row.timezone,
    nextRunAtMs: number(row.next_run_at_ms),
    schedule: JSON.parse(row.schedule_json),
    maxRuns: row.max_runs === null ? null : number(row.max_runs),
    ...(row.wait_for_worker === 1 ? { waitForWorker: true } : {}),
    delivery: JSON.parse(row.delivery_json),
    ...(row.completion_json ? { completion: JSON.parse(row.completion_json) } : {}),
    createdFromEventId: row.created_from_event_id,
    createdFromSource: row.created_from_source,
    createdAtMs: number(row.created_at_ms),
    lastRunAtMs: row.last_run_at_ms === null ? null : number(row.last_run_at_ms),
    runCount: number(row.run_count),
  };
}

function occurrenceCheckRow(row) {
  if (!row) return null;
  return {
    occurrenceId: row.occurrence_id,
    eventId: row.event_id,
    status: row.status,
    attempt: number(row.attempt),
    nextCheckAtMs: number(row.next_check_at_ms),
    event: JSON.parse(row.event_json),
    ...(row.progress_json ? { progress: JSON.parse(row.progress_json) } : {}),
  };
}

function validateTimezone(value) {
  const timezone = typeof value === 'string' && value.trim() ? value.trim() : Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
  } catch {
    throw new Error('timezone is invalid');
  }
  return timezone;
}

function parseTime(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? ''));
  if (!match) throw new Error('schedule.time must be HH:mm');
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function zonedParts(ms, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    second: values.second,
  };
}

function localDatePlusDays({ year, month, day }, days) {
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function localDayOfWeek({ year, month, day }) {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function zonedWallMs(ms, timezone) {
  const actual = zonedParts(ms, timezone);
  return Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
}

// The instant a wall-clock time in `timezone` names. The second pass corrects
// a first guess that fell on the other side of a daylight saving change. Like
// Date.parse for local time, a time skipped by the change reads as the later
// instant and a repeated time as the earlier one.
function zonedTimeToUtcMs({ year, month, day, hour = 0, minute = 0, second = 0 }, timezone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const guess = wall - (zonedWallMs(wall, timezone) - wall);
  const corrected = guess - (zonedWallMs(guess, timezone) - wall);
  return zonedWallMs(corrected, timezone) === wall ? corrected : Math.max(guess, corrected);
}

// An instant as wall time in `timezone` with that zone's offset then, e.g.
// 2030-01-02T09:00:00+08:00 (milliseconds only when there are any).
export function zonedDateTime(ms, timezone) {
  const millis = ((ms % 1000) + 1000) % 1000;
  const wall = zonedWallMs(ms, timezone);
  const offset = Math.round((wall - (ms - millis)) / 60_000);
  const pad = (value) => String(value).padStart(2, '0');
  const local = new Date(wall + millis).toISOString().replace(/(?:\.000)?Z$/, '');
  const minutes = Math.abs(offset);
  return `${local}${offset < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

function nextDaily(schedule, afterMs) {
  const timezone = validateTimezone(schedule.timezone);
  const time = { ...parseTime(schedule.time), second: 0 };
  let date = zonedParts(afterMs, timezone);
  let candidate = zonedTimeToUtcMs({ ...date, ...time }, timezone);
  if (candidate <= afterMs) {
    date = localDatePlusDays(date, 1);
    candidate = zonedTimeToUtcMs({ ...date, ...time }, timezone);
  }
  return candidate;
}

function weeklyDays(schedule) {
  const raw = schedule.days ?? schedule.days_of_week ?? schedule.day_of_week;
  const list = Array.isArray(raw) ? raw : [raw];
  const days = [...new Set(list.map((item) => Number(item)))].filter((item) => Number.isInteger(item) && item >= 0 && item <= 6);
  if (days.length === 0) throw new Error('weekly schedule needs day_of_week or days');
  return days;
}

function nextWeekly(schedule, afterMs) {
  const timezone = validateTimezone(schedule.timezone);
  const time = parseTime(schedule.time);
  const today = zonedParts(afterMs, timezone);
  const currentDay = localDayOfWeek(today);
  let best = null;
  for (const day of weeklyDays(schedule)) {
    let delta = (day - currentDay + 7) % 7;
    let date = localDatePlusDays(today, delta);
    let candidate = zonedTimeToUtcMs({ ...date, ...time }, timezone);
    if (candidate <= afterMs) {
      delta += 7;
      date = localDatePlusDays(today, delta);
      candidate = zonedTimeToUtcMs({ ...date, ...time }, timezone);
    }
    if (best === null || candidate < best) best = candidate;
  }
  return best;
}

function nextInterval(schedule, afterMs) {
  const interval = Number(schedule.interval_ms);
  const anchor = Number(schedule.anchor_at_ms);
  if (!Number.isSafeInteger(interval) || interval <= 0) throw new Error('interval_ms must be a positive integer');
  if (!Number.isSafeInteger(anchor) || anchor < 0) throw new Error('anchor_at_ms must be a timestamp');
  if (anchor > afterMs) return anchor;
  const steps = Math.floor((afterMs - anchor) / interval) + 1;
  return anchor + steps * interval;
}

function timestamp(value, label) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  const parsed = Date.parse(String(value ?? ''));
  if (!Number.isFinite(parsed)) throw new Error(`${label} must be an ISO time`);
  return parsed;
}

// run_at and anchor_at: an ISO 8601 date and time. With Z or an offset it is
// that instant. Without one it is wall time in the schedule's time zone, as a
// daily time is, so daylight saving on that date applies. The create_timer
// schema pattern accepts the same strings.
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?$/;

function instant(value, timezone, label) {
  const invalid = () => new Error(`${label} must be a valid ISO 8601 date and time, e.g. 2030-01-02T09:00:00 (local to the schedule time zone) or 2030-01-02T09:00:00+08:00`);
  const match = typeof value === 'string' ? DATE_TIME.exec(value) : null;
  if (!match) throw invalid();
  const [, year, month, day, hour, minute, second = '0', fraction = '', zulu, sign, offsetHours = '0', offsetMinutes = '0'] = match;
  const parts = { year: Number(year), month: Number(month), day: Number(day), hour: Number(hour), minute: Number(minute), second: Number(second) };
  const monthDays = new Date(Date.UTC(parts.year, parts.month, 0)).getUTCDate();
  if (parts.month < 1 || parts.month > 12 || parts.day < 1 || parts.day > monthDays || parts.hour > 23
    || parts.minute > 59 || parts.second > 59 || Number(offsetHours) > 23 || Number(offsetMinutes) > 59) {
    throw invalid();
  }
  const millis = Number(fraction.padEnd(3, '0').slice(0, 3));
  if (!zulu && !sign) return zonedTimeToUtcMs(parts, timezone) + millis;
  const offsetMs = (sign === '-' ? -1 : 1) * (Number(offsetHours) * 60 + Number(offsetMinutes)) * 60_000;
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, millis) - offsetMs;
}

export class TimerSchedule {
  // The schedule is read in its own timezone, else `timezone`; that zone is
  // returned as the timer's.
  static normalize(input, { nowMs = Date.now(), timezone = null } = {}) {
    const schedule = { ...object(input, 'schedule') };
    const type = schedule.type;
    const tz = validateTimezone(schedule.timezone ?? timezone);
    if (type === 'once') {
      if (schedule.run_at === undefined && schedule.run_at_ms === undefined) throw new Error('a once schedule needs run_at');
      const runAtMs = schedule.run_at === undefined
        ? timestamp(schedule.run_at_ms, 'schedule.run_at_ms')
        : instant(schedule.run_at, tz, 'schedule.run_at');
      return {
        schedule: { type: 'once', run_at_ms: runAtMs, run_at: new Date(runAtMs).toISOString() },
        nextRunAtMs: runAtMs,
        timezone: tz,
      };
    }
    if (type === 'daily') {
      const normalized = { type: 'daily', time: String(schedule.time), timezone: tz };
      return { schedule: normalized, nextRunAtMs: nextDaily(normalized, nowMs), timezone: tz };
    }
    if (type === 'weekly') {
      const normalized = { type: 'weekly', time: String(schedule.time), days: weeklyDays(schedule), timezone: tz };
      return { schedule: normalized, nextRunAtMs: nextWeekly(normalized, nowMs), timezone: tz };
    }
    if (type === 'interval') {
      const interval = Number(schedule.interval_ms ?? schedule.every_ms);
      if (!Number.isSafeInteger(interval) || interval <= 0) throw new Error('schedule.interval_ms must be a positive integer');
      const anchorAtMs = schedule.anchor_at_ms === undefined
        ? (schedule.anchor_at ? instant(schedule.anchor_at, tz, 'schedule.anchor_at') : nowMs)
        : timestamp(schedule.anchor_at_ms, 'schedule.anchor_at_ms');
      const normalized = { type: 'interval', interval_ms: interval, anchor_at_ms: anchorAtMs, timezone: tz };
      return { schedule: normalized, nextRunAtMs: nextInterval(normalized, nowMs), timezone: tz };
    }
    throw new Error('schedule.type must be once, interval, daily, or weekly');
  }

  static nextAfter(schedule, afterMs) {
    const value = object(schedule, 'schedule');
    if (value.type === 'once') return null;
    if (value.type === 'daily') return nextDaily(value, afterMs);
    if (value.type === 'weekly') return nextWeekly(value, afterMs);
    if (value.type === 'interval') return nextInterval(value, afterMs);
    return null;
  }
}

export class TimerRepository {
  constructor(db) {
    this.db = db;
    this.migrate();
    this.prepare();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS timers (
        timer_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        timezone TEXT NOT NULL,
        next_run_at_ms INTEGER NOT NULL,
        schedule_json TEXT NOT NULL,
        max_runs INTEGER,
        delivery_json TEXT NOT NULL,
        created_from_event_id TEXT NOT NULL,
        created_from_source TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        last_run_at_ms INTEGER,
        run_count INTEGER NOT NULL DEFAULT 0,
        UNIQUE(created_from_source, created_from_event_id)
      );
      CREATE INDEX IF NOT EXISTS timers_next
        ON timers(next_run_at_ms);

      CREATE TABLE IF NOT EXISTS timer_occurrence_checks (
        occurrence_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        next_check_at_ms INTEGER NOT NULL,
        event_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS timer_occurrence_checks_next
        ON timer_occurrence_checks(next_check_at_ms);
    `);
    for (const [table, column] of [['timers', 'completion_json'], ['timer_occurrence_checks', 'progress_json']]) {
      if (!this.db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      }
    }
    if (!this.db.prepare('PRAGMA table_info(timers)').all().some((row) => row.name === 'wait_for_worker')) {
      this.db.exec('ALTER TABLE timers ADD COLUMN wait_for_worker INTEGER');
    }
  }

  prepare() {
    this.insertTimer = this.db.prepare(`
      INSERT INTO timers(
        timer_id, title, text, timezone, next_run_at_ms, schedule_json, max_runs,
        delivery_json, completion_json, created_from_event_id, created_from_source, created_at_ms,
        last_run_at_ms, run_count, wait_for_worker
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)
    `);
    this.getTimer = this.db.prepare('SELECT * FROM timers WHERE timer_id = ?');
    this.getByDecision = this.db.prepare('SELECT * FROM timers WHERE created_from_source = ? AND created_from_event_id = ?');
    this.listActiveStatement = this.db.prepare(`
      SELECT * FROM timers ORDER BY next_run_at_ms, created_at_ms
    `);
    this.nextActiveStatement = this.db.prepare(`
      SELECT * FROM timers ORDER BY next_run_at_ms, created_at_ms LIMIT 1
    `);
    this.nextDueStatement = this.db.prepare(`
      SELECT * FROM timers WHERE next_run_at_ms <= ?
      ORDER BY next_run_at_ms, created_at_ms LIMIT 1
    `);
    this.deleteTimer = this.db.prepare('DELETE FROM timers WHERE timer_id = ?');
    this.advanceTimer = this.db.prepare(`
      UPDATE timers
      SET next_run_at_ms = ?, last_run_at_ms = ?, run_count = ?
      WHERE timer_id = ?
    `);
    this.insertOccurrenceCheck = this.db.prepare(`
      INSERT OR IGNORE INTO timer_occurrence_checks(
        occurrence_id, event_id, status, attempt, next_check_at_ms, event_json
      ) VALUES (?, ?, 'pending', 0, ?, ?)
    `);
    this.getOccurrenceCheckStatement = this.db.prepare(`
      SELECT * FROM timer_occurrence_checks WHERE occurrence_id = ?
    `);
    this.nextOccurrenceCheckStatement = this.db.prepare(`
      SELECT * FROM timer_occurrence_checks WHERE status != 'exhausted'
      ORDER BY next_check_at_ms LIMIT 1
    `);
    this.nextDueOccurrenceCheckStatement = this.db.prepare(`
      SELECT * FROM timer_occurrence_checks WHERE status != 'exhausted' AND next_check_at_ms <= ?
      ORDER BY next_check_at_ms LIMIT 1
    `);
    this.markOccurrenceCompletedStatement = this.db.prepare(`
      UPDATE timer_occurrence_checks SET status = 'completed' WHERE occurrence_id = ?
    `);
    this.deleteOccurrenceCheckStatement = this.db.prepare(`
      DELETE FROM timer_occurrence_checks WHERE occurrence_id = ?
    `);
    this.rescheduleOccurrenceCheckStatement = this.db.prepare(`
      UPDATE timer_occurrence_checks
      SET status = CASE WHEN status = 'completed' THEN status
        WHEN ? >= ${MAX_OCCURRENCE_CHECK_ATTEMPTS} THEN 'exhausted' ELSE 'pending' END,
        attempt = ?, next_check_at_ms = ?
      WHERE occurrence_id = ?
    `);
  }

  get(timerId) {
    return timerRow(this.getTimer.get(timerId));
  }

  findByDecision(source, eventId) {
    return timerRow(this.getByDecision.get(source, eventId));
  }

  listActive() {
    return this.listActiveStatement.all().map(timerRow);
  }

  nextActive() {
    return timerRow(this.nextActiveStatement.get());
  }

  nextDue(nowMs = Date.now()) {
    return timerRow(this.nextDueStatement.get(nowMs));
  }

  getOccurrenceCheck(occurrenceId) {
    return occurrenceCheckRow(this.getOccurrenceCheckStatement.get(occurrenceId));
  }

  nextOccurrenceCheck() {
    return occurrenceCheckRow(this.nextOccurrenceCheckStatement.get());
  }

  nextDueOccurrenceCheck(nowMs = Date.now()) {
    return occurrenceCheckRow(this.nextDueOccurrenceCheckStatement.get(nowMs));
  }

  nextWakeAtMs() {
    const timer = this.nextActive();
    const check = this.nextOccurrenceCheck();
    const values = [timer?.nextRunAtMs, check?.nextCheckAtMs, this.nextOccurrenceCleanupAtMs()].filter((value) => Number.isSafeInteger(value));
    return values.length === 0 ? null : Math.min(...values);
  }

  nextOccurrenceCleanupAtMs() {
    const row = this.db.prepare("SELECT MIN(next_check_at_ms) AS next FROM timer_occurrence_checks WHERE status = 'exhausted'").get();
    return row.next === null ? null : number(row.next) + OCCURRENCE_CHECK_RETENTION_MS + 1;
  }

  pruneOccurrenceChecks(nowMs) {
    this.db.prepare("DELETE FROM timer_occurrence_checks WHERE status = 'exhausted' AND next_check_at_ms < ?")
      .run(nowMs - OCCURRENCE_CHECK_RETENTION_MS);
  }

  create({
    timerId = `${TIMER_ID_PREFIX}${randomUUID().replaceAll('-', '').slice(0, 24)}`,
    title,
    text,
    timezone,
    schedule,
    nextRunAtMs,
    maxRuns,
    waitForWorker = false,
    delivery,
    completion,
    createdFromEventId,
    createdFromSource,
    createdAtMs = Date.now(),
  }) {
    this.insertTimer.run(
      timerId,
      title,
      text,
      timezone,
      nextRunAtMs,
      JSON.stringify(schedule),
      maxRuns,
      JSON.stringify(delivery),
      completion ? JSON.stringify(completion) : null,
      createdFromEventId,
      createdFromSource,
      createdAtMs,
      waitForWorker === true ? 1 : null,
    );
    return this.get(timerId);
  }

  // A due occurrence (and all its retry events) authorizes one deferral.
  // Keep its result on the check even after the one-shot follow-up fires.
  defer(occurrenceId, input) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const check = this.getOccurrenceCheck(occurrenceId);
      if (!check || check.status === 'completed') throw new Error('The reminder occurrence is no longer pending.');
      const previous = check.event.data.timer.deferred_timer;
      const timer = previous ?? this.create(input);
      if (!previous) {
        check.event.data.timer.deferred_timer = timer;
        this.db.prepare('UPDATE timer_occurrence_checks SET event_json = ? WHERE occurrence_id = ?')
          .run(JSON.stringify(check.event), occurrenceId);
      }
      this.db.exec('COMMIT');
      return { timer, duplicate: Boolean(previous) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  cancel(timerId, keepOccurrence = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const removed = number(this.deleteTimer.run(timerId).changes);
      const prefix = `${timerId}:`;
      const checks = number(this.db.prepare(`
        DELETE FROM timer_occurrence_checks WHERE substr(occurrence_id, 1, ?) = ? AND occurrence_id IS NOT ?
      `).run(prefix.length, prefix, keepOccurrence).changes);
      this.db.exec('COMMIT');
      return removed + checks > 0;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finishOccurrence(timer, { scheduledTimeMs, completedAtMs, runCount }) {
    const remove = timer.maxRuns !== null && runCount >= timer.maxRuns;
    const nextRunAtMs = remove ? null : TimerSchedule.nextAfter(timer.schedule, completedAtMs);
    if (nextRunAtMs === null) {
      this.deleteTimer.run(timer.timerId);
      return null;
    }
    this.advanceTimer.run(nextRunAtMs, scheduledTimeMs, runCount, timer.timerId);
    return this.get(timer.timerId);
  }

  createOccurrenceCheck({ occurrenceId, eventId, nextCheckAtMs, event, timer = null }) {
    if (timer && this.get(timer.timerId)?.nextRunAtMs !== timer.nextRunAtMs) return null;
    this.insertOccurrenceCheck.run(occurrenceId, eventId, nextCheckAtMs, JSON.stringify(event));
    return this.getOccurrenceCheck(occurrenceId);
  }

  saveProgress(occurrenceId, progress) {
    return this.db.prepare(`
      UPDATE timer_occurrence_checks SET progress_json = ?
      WHERE occurrence_id = ? AND status != 'completed'
        AND coalesce(json_extract(progress_json, '$.version'), 0) = ?
    `).run(JSON.stringify(progress), occurrenceId, progress.version - 1).changes === 1;
  }

  markOccurrenceCompleted(occurrenceId, version) {
    const check = this.getOccurrenceCheck(occurrenceId);
    if (version !== undefined && check?.progress?.version !== version) return null;
    if (!check) return null;
    if (check.status !== 'completed') this.markOccurrenceCompletedStatement.run(occurrenceId);
    return this.getOccurrenceCheck(occurrenceId);
  }

  deleteOccurrenceCheck(occurrenceId) {
    return number(this.deleteOccurrenceCheckStatement.run(occurrenceId).changes) > 0;
  }

  rescheduleOccurrenceCheck(occurrenceId, { attempt, nextCheckAtMs }) {
    this.rescheduleOccurrenceCheckStatement.run(attempt, attempt, nextCheckAtMs, occurrenceId);
    return this.getOccurrenceCheck(occurrenceId);
  }
}

function deliveryText(delivery) {
  if (delivery?.mode === 'chat') {
    const target = delivery.source === 'lark' ? `Lark chat ${delivery.chat_id}` : `${delivery.source ?? 'chat'} ${delivery.chat_id}`;
    return `Delivery target: if this task requires a message, send its final result to ${target}.`;
  }
  return 'Delivery target: if this task requires a message, send its final result to the owner.';
}

function completionReceiptText(occurrenceId, config = null) {
  if (isCompactTools(config)) {
    return `If the task needs a written record, use openviking_write with mode replace at ${timerRecordUri(occurrenceId)}. Finish this occurrence using timer with action="finish" and occurrence_id=${occurrenceId}. For a final result, include result_delivery with the existing delivery tool and its input; the daemon sends before marking completion. If no message is needed under the task's conditions, omit result_delivery and provide reason. For a question awaiting the owner, use an ordinary delivery tool and do not finish yet.`;
  }
  return `If the task needs a written record, use openviking_write with mode replace at ${timerRecordUri(occurrenceId)}. Finish this occurrence using finish_timer_occurrence with occurrence_id=${occurrenceId}. For a final result, include delivery with the existing delivery tool and its input; the daemon sends before marking completion. If no message is needed under the task's conditions, omit delivery and provide reason. For a question awaiting the owner, use an ordinary delivery tool and do not finish yet.`;
}

// Older pending checks contain the original task followed by the generated
// delivery and completion hints. Preserve just the task when deferring one.
export function deferredTaskText(event) {
  if (event.data?.timer?.task_text != null) return event.data.timer.task_text;
  const text = event.content?.text ?? '';
  const end = text.lastIndexOf('\n\n' + deliveryText(event.data?.timer?.delivery) + '\n\n');
  return end < 0 ? text : text.slice(0, end);
}

export function timerRecordUri(occurrenceId) {
  // One replaceable record per occurrence also makes write retries idempotent.
  const [id, time] = occurrenceId.split(':');
  if (!/^tm_[A-Za-z0-9_-]+$/.test(id) || !/^\d+$/.test(time)) throw new Error('Invalid timer occurrence');
  return `viking://~/resources/reminders/${id}/${time}.md`;
}

export function timerResumeUntil(check) {
  const original = check.event.data?.timer?.resume_until_ms;
  const cap = Number.isSafeInteger(original) ? original
    : check.event.occurred_at + (MAX_OCCURRENCE_CHECK_ATTEMPTS + 1) * DEFAULT_OCCURRENCE_CHECK_DELAY_MS
      + OCCURRENCE_CHECK_RETENTION_MS;
  return check.status === 'exhausted' ? Math.min(cap, check.nextCheckAtMs + OCCURRENCE_CHECK_RETENTION_MS) : cap;
}

function instructions(timer, occurrenceId, config) {
  if (!timer.completion) return completionReceiptText(occurrenceId, config);
  const finish = isCompactTools(config) ? 'timer(action="finish") with result_delivery' : 'finish_timer_occurrence with delivery';
  const { rules, record, delivery } = timer.completion;
  return [
    `For occurrence_id=${occurrenceId}, use timer_progress status with this input's decision_id. Resume only missing steps.`,
    rules || record ? 'Run prepare before delegation. Follow the required rules and verify any required record.' : '',
    record || !delivery ? 'Use timer_progress result with content and any gaps.' : '',
    delivery === 'conditional' ? 'Register outcome clear, alert or incomplete and basis. Notify only for an alert.' : '',
    delivery === 'none' ? 'Do not send a message.' : `Use ${finish} when a final message is required. Never resend an uncertain or confirmed delivery.`,
    ['conditional', 'none'].includes(delivery) ? 'For verified silence finish with decision_id and reason, without a delivery.' : '',
  ].filter(Boolean).join(' ');
}

function eventForTimer(timer, nowMs, config = null) {
  const scheduledTimeMs = timer.nextRunAtMs;
  const runCount = timer.runCount + 1;
  const occurrenceId = `${timer.timerId}:${scheduledTimeMs}`;
  return {
    protocol_version: '0.2',
    type: 'EVENT',
    connector: 'timer',
    instance: 'timer',
    id: `timer:${timer.timerId}:${scheduledTimeMs}`,
    kind: 'reminder.due',
    occurred_at: nowMs,
    subject: { type: 'timer', id: timer.timerId },
    actor: null,
    content: {
      title: timer.title,
      text: [timer.text, deliveryText(timer.delivery), instructions(timer, occurrenceId, config)].filter(Boolean).join('\n\n'),
      attachments: [],
    },
    conversation: null,
    message: null,
    reply_route: null,
    data: {
      timer: {
        id: timer.timerId,
        task_text: timer.text,
        schedule: timer.schedule,
        max_runs: timer.maxRuns,
        ...(timer.waitForWorker === true ? { wait_for_worker: true } : {}),
        run_count: runCount,
        scheduled_time_ms: scheduledTimeMs,
        timezone: timer.timezone,
        occurrence_id: occurrenceId,
        delivery: timer.delivery,
        ...(timer.completion ? { completion: timer.completion } : {}),
        // A one-shot definition can be gone before its worker replies.
        ...(timer.delivery?.mode === 'chat' && timer.createdFromSource === timer.delivery.source
          && { created_from_event: timer.createdFromEventId }),
      },
    },
  };
}

function eventForOccurrenceCheck(check, nowMs, config, worker) {
  const attempt = check.attempt + 1;
  const original = check.event;
  const timer = original.data?.timer ?? {};
  const refreshedBody = original.data?.timer
    ? [deferredTaskText(original), deliveryText(timer.delivery), instructions(timer, check.occurrenceId, config)].filter(Boolean).join('\n\n')
    : original.content?.text;
  return {
    ...original,
    id: `timer-check:${check.occurrenceId}:${attempt}`,
    occurred_at: nowMs,
    content: {
      ...original.content,
      text: [
        worker ? `Worker ${worker.taskId} for this occurrence: ${worker.phase} (${worker.reason}). Check its status and handle any pending report first. Do not duplicate work, answer for a person or finish while waiting.`
          : timer.completion ? 'Resume only missing steps. Check timer_progress before doing more work.' :
          `The previous timer task may not be complete. Check what remains, then use ${isCompactTools(config) ? 'timer(action="finish")' : 'finish_timer_occurrence'} to deliver its final result and finish, or explain why no delivery is needed. Do not finish while awaiting an answer.`,
        refreshedBody,
      ].filter(Boolean).join('\n\n'),
    },
    data: {
      ...original.data,
      timer: {
        ...timer,
        occurrence_id: check.occurrenceId,
        check_attempt: attempt,
      },
    },
  };
}

// How long storage may keep failing before the owner is told, once per outage:
// until it recovers no timer fires.
const STORAGE_STUCK_MS = 10 * 60_000;

export class TimerConnector {
  constructor({
    repository,
    submitEvent,
    now = () => Date.now(),
    logger,
    config = null,
    idlePollMs = 60_000,
    occurrenceCheckDelayMs = DEFAULT_OCCURRENCE_CHECK_DELAY_MS,
    timerWorkerState = () => null,
    autoStart = true,
    onStuck = null,
    stuckAfterMs = STORAGE_STUCK_MS,
  }) {
    this.timerWorkerState = timerWorkerState;
    this.onStuck = onStuck;
    this.stuckAfterMs = stuckAfterMs;
    this.outage = null;
    this.repository = repository;
    this.submitEvent = submitEvent;
    this.now = now;
    this.logger = logger;
    this.config = config;
    this.idlePollMs = idlePollMs;
    this.occurrenceCheckDelayMs = occurrenceCheckDelayMs;
    this.timer = null;
    this.stopped = false;
    this.running = false;
    if (autoStart) this.start();
  }

  start() {
    this.stopped = false;
    this.wake();
  }

  wake(minDelayMs = 0) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const nextWakeAtMs = this.repository.nextWakeAtMs();
    if (nextWakeAtMs === null && !this.repository.needsRefresh) {
      this.timer = null;
      return;
    }
    const nowMs = this.now();
    const delay = Math.max(minDelayMs, nextWakeAtMs === null ? this.idlePollMs : nextWakeAtMs - nowMs);
    this.timer = setTimeout(() => void this.tick(), Math.min(delay, this.idlePollMs));
    this.timer.unref?.();
  }

  wakeForChange() {
    if (!this.repository.needsRefresh) {
      // A tool can recover storage without leaving any work for tick().
      this.outage = null;
      return this.wake();
    }
    // A failed tool refresh must not bring an existing retry forward.
    if (this.timer === null && !this.running) this.wake(this.idlePollMs);
  }

  async notifyStuck(outage) {
    try {
      outage.notice = await this.onStuck({ since: outage.since }) ? 'settled' : null;
    } catch (error) {
      outage.notice = null;
      this.logger?.warn?.('timer_storage_notice_failed', { error: safeError(error) });
    }
  }

  async tick() {
    if (this.running || this.stopped) return;
    this.running = true;
    let retryDelayMs = 0;
    try {
      while (!this.stopped && await this.fireDueOnce()) {}
      this.outage = null;
    } catch (error) {
      const outage = this.outage ??= { since: this.now(), notice: null };
      this.logger?.warn?.('timer_storage_failed', {
        retryInMs: this.idlePollMs, status: error?.httpStatus ?? error?.storageStatus ?? null, error: safeError(error),
      });
      if (this.onStuck && !outage.notice && this.now() - outage.since >= this.stuckAfterMs) {
        outage.notice = 'sending';
        void this.notifyStuck(outage);
      }
      retryDelayMs = this.idlePollMs;
    } finally {
      this.running = false;
      this.wake(retryDelayMs);
    }
  }

  async fireDueOnce() {
    if (this.repository.needsRefresh) await this.repository.load();
    const nowMs = this.now();
    const cleanupAtMs = this.repository.nextOccurrenceCleanupAtMs();
    if (cleanupAtMs !== null && cleanupAtMs <= nowMs) await this.repository.pruneOccurrenceChecks(nowMs);
    const check = this.repository.nextDueOccurrenceCheck(nowMs);
    const timer = this.repository.nextDue(nowMs);
    if (check && (!timer || check.nextCheckAtMs <= timer.nextRunAtMs)) {
      return this.fireOccurrenceCheck(check, nowMs);
    }
    if (!timer) return false;
    const event = eventForTimer(timer, nowMs, this.config);
    // Anchor the retry horizon at first admission. A delayed check or restart
    // cannot extend authority by moving nextCheckAtMs into the future.
    event.data.timer.resume_until_ms = nowMs + (MAX_OCCURRENCE_CHECK_ATTEMPTS + 1)
      * this.occurrenceCheckDelayMs + OCCURRENCE_CHECK_RETENTION_MS;
    const occurrenceId = event.data.timer.occurrence_id;
    const created = await this.repository.createOccurrenceCheck({
      occurrenceId,
      eventId: event.id,
      nextCheckAtMs: nowMs + this.occurrenceCheckDelayMs,
      event,
      timer,
    });
    if (!created) return true;
    try {
      await this.submitEvent(event);
    } catch (error) {
      this.logger?.warn?.('timer_event_submit_failed', {
        timerId: timer.timerId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await this.repository.finishOccurrence(timer, {
        scheduledTimeMs: timer.nextRunAtMs,
        completedAtMs: nowMs,
        runCount: timer.runCount + 1,
      });
    }
    return true;
  }

  async fireOccurrenceCheck(check, nowMs) {
    if (check.status === 'completed') {
      await this.repository.deleteOccurrenceCheck(check.occurrenceId);
      return true;
    }
    if (check.attempt >= MAX_OCCURRENCE_CHECK_ATTEMPTS) {
      await this.repository.rescheduleOccurrenceCheck(check.occurrenceId, {
        attempt: check.attempt, nextCheckAtMs: nowMs,
      });
      return true;
    }
    const attempt = check.attempt + 1;
    // A running worker wakes the router through its report. Spend the same
    // bounded check budget silently, keeping the last nudge for a stuck worker.
    const state = this.timerWorkerState(check.occurrenceId);
    const worker = state && state.phase !== 'none' ? state : null;
    if (worker?.phase === 'expired') {
      this.logger?.warn?.('timer_worker_expired', { occurrenceId: check.occurrenceId, task: worker.taskId });
      await this.repository.rescheduleOccurrenceCheck(check.occurrenceId, {
        attempt: MAX_OCCURRENCE_CHECK_ATTEMPTS,
        nextCheckAtMs: Number.isSafeInteger(worker.expiresAtMs) ? worker.expiresAtMs - OCCURRENCE_CHECK_RETENTION_MS : nowMs,
      });
      return true;
    }
    try {
      if (check.event.data?.timer?.wait_for_worker === true && worker?.phase === 'running'
        && worker.trusted && attempt < MAX_OCCURRENCE_CHECK_ATTEMPTS) return true;
      await this.submitEvent(eventForOccurrenceCheck(check, nowMs, this.config, worker));
    } catch (error) {
      this.logger?.warn?.('timer_check_submit_failed', {
        occurrenceId: check.occurrenceId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await this.repository.rescheduleOccurrenceCheck(check.occurrenceId, {
        attempt,
        nextCheckAtMs: nowMs + this.occurrenceCheckDelayMs,
      });
      if (attempt >= MAX_OCCURRENCE_CHECK_ATTEMPTS) {
        this.logger?.warn?.('timer_occurrence_checks_exhausted', { occurrenceId: check.occurrenceId, attempt });
      }
    }
    return true;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
