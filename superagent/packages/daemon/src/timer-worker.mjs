// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { isDeepStrictEqual } from 'node:util';
import { timerResumeUntil } from './timers.mjs';

// The binding survives consumption of the one ordinary record write. In
// particular a crash or a lost origin must not turn delegated work back into
// a fresh, independent router job. Only the current round can resume it.
export function timerWorkerState(tasks, occurrenceId) {
  const state = {
    occurrenceId, taskId: null, round: null, originSeq: null, eventId: null,
    reportId: null, structured: false, reportState: null, expiresAtMs: null,
    trusted: false, canResume: false, canComplete: false, canRetry: false,
  };
  const at = (phase, reason = phase, flags) => ({ ...state, phase, reason, ...flags });
  const rows = tasks.db.prepare(`SELECT a.*, t.status, t.round AS current_round, t.recovering
    FROM task_rounds a LEFT JOIN tasks t ON t.id = a.task_id
    WHERE a.timer_resume = ? ORDER BY a.round DESC`).all(occurrenceId);
  if (!rows.length) return at('none');
  const [origin] = rows;
  const { task_id: taskId, round, origin_seq: originSeq, origin_event: eventId, timer_resume_state: marker } = origin;
  Object.assign(state, { taskId, round, originSeq, eventId });
  if (rows.some((other) => other.task_id !== taskId) || marker === 'multiple') return at('multiple');
  if (!origin.current_round) return at('unverified', 'missing_task');
  if (marker === 'mixed' || round !== origin.current_round) return at('mixed', 'changed_request');
  if (origin.status === 'stopped') return at('stopped');
  if (!tasks.timerContext) return at('unverified', 'missing_context');
  const { check, store, hasTurnInput, unavailable, now } = tasks.timerContext(occurrenceId);
  if (unavailable) return at('unverified', 'timer_storage');
  if (!check) return at('cancelled', 'occurrence_removed');
  if (check.status === 'completed') return at('completed');
  state.expiresAtMs = timerResumeUntil(check);
  if (!Number.isSafeInteger(state.expiresAtMs) || now > state.expiresAtMs) return at('expired');
  // Reopening the same task must not restore an already spent write.
  if (rows.some((row) => row.timer_resume_state === 'writing')) return at('unverified', 'verify_record');
  if (rows.some((row) => row.timer_resume_state === 'written')) state.recordWritten = true;
  if (marker != null && marker !== 'written') return at('unverified', 'missing_binding');
  const row = store.acceptedRow(originSeq);
  const decision = store.decisionFor('timer', eventId);
  const timer = check.event.data?.timer;
  if (!row || row.event_id !== eventId || row.kind !== 'reminder.due' || row.connector_instance !== 'timer'
    || row.scope_key !== origin.origin_scope || origin.origin_instance !== 'timer' || decision?.seq !== originSeq
    || !['silent', 'delivered'].includes(decision.outcome)) return at('unverified', 'missing_origin');
  const event = JSON.parse(row.event_json);
  const input = event.data?.timer;
  const attempt = input?.check_attempt;
  const due = eventId === check.eventId && check.eventId === `timer:${occurrenceId}`;
  const retry = Number.isSafeInteger(attempt) && attempt > 0 && attempt <= check.attempt + 1
    && eventId === `timer-check:${occurrenceId}:${attempt}`;
  if ((!due && !retry) || event.connector !== 'timer' || event.id !== eventId
    || timer?.occurrence_id !== occurrenceId || input?.occurrence_id !== occurrenceId
    || check.event.id !== check.eventId || check.event.connector !== 'timer' || !['pending', 'exhausted'].includes(check.status)
    || input.resume_until_ms !== timer.resume_until_ms || input.wait_for_worker !== timer.wait_for_worker
    || !isDeepStrictEqual(input.delivery, timer.delivery)
    || !isDeepStrictEqual(input.completion, timer.completion)
    || !tasks.db.prepare(`SELECT 1 FROM task_inputs WHERE task_id = ? AND round = ?
      AND seq = ? AND role = 'owner' AND handed_back_at_ms IS NULL`).get(taskId, round, originSeq)) {
    return at('unverified', 'changed_origin');
  }
  state.trusted = true;
  const slot = tasks.running.get(taskId);
  if (origin.status === 'queued') {
    if (slot) return at('preparing');
    return at(origin.recovering || tasks.retries.has(taskId) ? 'retrying' : 'queued');
  }
  if (origin.status === 'running') {
    if (!slot) return at('unverified', 'missing_worker', { trusted: false });
    if (!slot.handle) return at('preparing');
    return at(tasks.retries.has(taskId) ? 'retrying' : 'running');
  }
  if (origin.status === 'waiting') return at('waiting', 'needs_user');
  // Selected for relay, never a draft, interim progress or a catch-up report.
  const report = tasks.db.prepare(`SELECT r.id, r.state, r.structured, d.inbox_id, d.settled_at_ms, d.settled_by
    FROM task_reports r JOIN task_report_deliveries d ON d.report_id = r.id
    WHERE r.task_id = ? AND r.round = ? AND d.while_working = 0 ORDER BY r.id DESC LIMIT 1`).get(taskId, round);
  if (!report || report.state !== origin.status || !['done', 'blocked', 'failed', 'dropped'].includes(report.state)
    || ['handed_back', 'superseded', 'unrelayed'].includes(report.settled_by)) {
    return at('unverified', report?.settled_by ?? 'missing_report', { trusted: false });
  }
  Object.assign(state, { reportId: report.id, structured: report.structured === 1, reportState: report.state });
  const settled = report.settled_at_ms != null;
  const active = !settled && report.inbox_id != null && hasTurnInput(`task-report:${report.id}`);
  if (!active && !settled) {
    const queued = report.inbox_id == null || tasks.db.prepare('SELECT 1 FROM inbox_pending WHERE id = ?').get(report.inbox_id);
    return at('report_pending', queued ? 'inbox' : 'handed_off');
  }
  const success = report.state === 'done';
  return at(success ? (active ? 'report_active' : 'ended') : 'failed',
    !state.structured ? 'unstructured' : report.state, {
      canResume: active && !state.recordWritten && decision.outcome === 'silent',
      canComplete: success && state.structured,
      canRetry: ['blocked', 'failed'].includes(report.state),
    });
}
