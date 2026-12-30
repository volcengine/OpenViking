// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Tasks: what the worker scheduler keeps about each one, and the worker
// session its runtime still holds.

import { fields, reportMessageSql, reportStatusSql } from './quality-facts.mjs';
import { transcriptPage } from './transcript-page.mjs';
import { sessionFile } from '../../../daemon/src/worker-executor.mjs';
import { clip, marks, parseJson, withDatabase } from './instance.mjs';

const WORKER_SLOTS = 3;
const RESERVED_SLOTS = 1;

function taskSummary(row) {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    runtime: row.runtime,
    workerProfile: row.worker_profile ?? null,
    // '' or NULL: the runtime CLI's own default.
    model: row.model || null,
    effort: row.effort || null,
    requester: row.requester_name,
    question: clip(row.question, 160),
    summary: clip(row.summary || row.draft, 160),
    turns: row.turns,
    createdAt: row.created_at_ms,
    roundOpenedAt: row.round_opened_at_ms ?? null,
    updatedAt: row.updated_at_ms,
    endedAt: row.ended_at_ms,
  };
}

// Tasks: every live task and the most recent ended ones.
export function readTasks(agent, { limit = 60 } = {}) {
  return withDatabase(agent, (reader) => {
    const enabled = agent.scheduler === 'workers';
    const int = (value, fallback) => {
      const parsed = Number.parseInt(value ?? '', 10);
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
    };
    const slotLimit = int(reader.setting('worker_slots'), WORKER_SLOTS);
    const reservedLimit = int(reader.setting('worker_reserved_slots'), RESERVED_SLOTS);
    if (!reader.has('tasks')) {
      return {
        enabled,
        slots: enabled ? { used: 0, of: slotLimit, reserved: 0, reservedOf: reservedLimit } : null,
        tasks: [],
      };
    }
    const rounds = fields(reader, 'task_rounds');
    const hasRounds = rounds.has('task_id') && rounds.has('opened_at_ms');
    const rows = reader.all(`
      SELECT t.*${hasRounds ? ', (SELECT MAX(opened_at_ms) FROM task_rounds tr WHERE tr.task_id = t.id) AS round_opened_at_ms' : ''}
      FROM (
        SELECT * FROM tasks WHERE status NOT IN ('done','blocked','dropped','failed','stopped')
        UNION ALL
        SELECT * FROM (SELECT * FROM tasks WHERE status IN ('done','blocked','dropped','failed','stopped')
          ORDER BY updated_at_ms DESC LIMIT ?)
      ) t
      ORDER BY t.updated_at_ms DESC`, limit);
    const running = rows.filter((row) => row.status === 'running').length;
    return {
      enabled,
      slots: enabled ? {
        used: Math.min(running, slotLimit),
        of: slotLimit,
        reserved: Math.max(0, running - slotLimit),
        reservedOf: reservedLimit,
      } : null,
      tasks: rows.map(taskSummary),
    };
  });
}

// One task with its rounds, inputs, reports and timeline; null when there is none.
export function readTask(agent, taskId) {
  return withDatabase(agent, (reader) => {
    if (!reader.has('tasks')) return null;
    const task = reader.get('SELECT * FROM tasks WHERE id = ?', taskId);
    if (!task) return null;
    const roundFields = fields(reader, 'task_rounds');
    const rounds = roundFields.has('task_id') && roundFields.has('round')
      ? reader.all('SELECT * FROM task_rounds WHERE task_id = ? ORDER BY round', taskId) : [];
    const inputs = reader.all('SELECT * FROM task_inputs WHERE task_id = ? ORDER BY id', taskId);
    const outbox = fields(reader, 'outbox');
    // Older databases can contain reports without a delivery ledger or
    // with only some of its fields. Keep the report, never infer a send.
    const delivery = fields(reader, 'task_report_deliveries');
    const hasLedger = delivery.has('report_id');
    const hasOutboxId = hasLedger && delivery.has('outbox_id') && delivery.has('settled_by')
      && fields(reader, 'task_reports').has('created_at_ms')
      && ['id', 'status', 'action', 'sent_at_ms'].every(field => outbox.has(field));
    const hasUpdatedAt = hasOutboxId && outbox.has('updated_at_ms');
    const partFields = fields(reader, 'task_report_parts');
    const reports = reader.all(`SELECT p.*,
        ${hasLedger && delivery.has('settled_at_ms') ? 'd.settled_at_ms' : 'NULL AS settled_at_ms'},
        ${hasLedger && delivery.has('settled_by') ? 'd.settled_by' : 'NULL AS settled_by'},
        ${hasUpdatedAt ? 'o.updated_at_ms' : 'NULL'} AS outbox_updated_at_ms,
        ${hasOutboxId ? reportStatusSql(table => fields(reader, table), { timeline: true }) + ' AS status, o.sent_at_ms' : 'NULL AS status, NULL AS sent_at_ms'}
      FROM task_reports p
      ${hasLedger ? 'LEFT JOIN task_report_deliveries d ON d.report_id = p.id' : ''}
      ${hasOutboxId ? 'LEFT JOIN outbox o ON o.id = d.outbox_id' : ''}
      WHERE p.task_id = ? ORDER BY p.id`, taskId);
    const timeline = reader.all(`
      SELECT kind, summary, occurred_at_ms FROM activities
      WHERE kind IN (${marks(TIMELINE_KINDS)}) AND (detail_json LIKE ? OR summary LIKE ?) ORDER BY id`,
    ...TIMELINE_KINDS, `%"task":"${taskId}"%`, `${taskId} %`).map((row) => ({
      kind: row.kind,
      detail: row.kind === 'task.reported' ? row.summary.replace(`${taskId} `, '') : '',
      at: row.occurred_at_ms,
    }));
    if (hasUpdatedAt && ['report_id','part','total','outbox_id'].every(field => partFields.has(field))) {
      const parts = reader.all(`SELECT p.part,p.total,o.status,o.sent_at_ms,o.updated_at_ms
        FROM task_reports r JOIN task_report_parts p ON r.id=p.report_id
        JOIN outbox o ON o.id=p.outbox_id WHERE r.task_id=? AND p.part<p.total
          AND ${reportMessageSql(table => fields(reader, table), { timeline: true })} ORDER BY p.outbox_id`, taskId);
      for (const part of parts) {
        const kind = { SENT: 'task.report_partial', UNCERTAIN: 'task.report_uncertain',
          FAILED: 'task.report_failed', PENDING: 'task.report_queued' }[part.status];
        const at = part.sent_at_ms ?? part.updated_at_ms;
        if (kind && at != null) timeline.push({ kind, detail: `${part.part}/${part.total}`, at });
      }
    }
    for (const report of reports) {
      if (report.settled_at_ms == null || report.state === 'progress') continue;
      const kind = { stay_silent: 'task.report_silent', superseded: 'task.report_superseded',
        handed_back: 'task.report_handed_back', unrelayed: 'task.unrelayed' }[report.settled_by];
      const receipt = { SENT: 'task.report_sent', UNCERTAIN: 'task.report_uncertain', FAILED: 'task.report_failed' }[report.status];
      const detail = report.settled_by === 'notify_owner' ? 'owner' : '';
      const queued = report.status === 'PENDING' || receipt != null;
      timeline.push({ kind: kind ?? (queued ? 'task.report_queued' : 'task.report_settled'), detail, at: report.settled_at_ms });
      const receiptAt = report.status === 'SENT' ? report.sent_at_ms : report.outbox_updated_at_ms;
      if (receipt && receiptAt != null) timeline.push({ kind: receipt, detail, at: receiptAt });
    }
    timeline.sort((a, b) => a.at - b.at);
    const returnedRounds = new Set(rounds.filter((round) => round.outcome === 'handed_back').map((round) => round.round));
    const finalReport = [...reports].reverse().find((report) =>
      report.state !== 'progress' && report.settled_by !== 'handed_back' && !returnedRounds.has(report.round)) ?? null;
    const request = inputs.find((input) => input.role !== 'context') ?? null;
    return {
      ...taskSummary(task),
      roundOpenedAt: rounds.at(-1)?.opened_at_ms ?? null,
      note: clip(task.note, 2_000),
      request: request?.text ?? '',
      summary: task.summary ?? '',
      draft: task.draft ?? '',
      question: task.question ?? '',
      artifacts: parseJson(task.artifacts_json, []).filter((item) => typeof item === 'string').slice(0, 20),
      rounds: rounds.map((round) => ({
        round: round.round,
        requester: round.requester_name,
        openedAt: round.opened_at_ms,
        endedAt: round.ended_at_ms,
        outcome: round.outcome,
      })),
      inputs: inputs.map((input) => ({ role: input.role, round: input.round ?? null, text: input.text ?? '', at: input.created_at_ms, deliveredAt: input.delivered_at_ms })),
      reports: reports.map((report) => ({
        state: report.state,
        summary: report.summary ?? '',
        at: report.created_at_ms,
        settledAt: report.settled_at_ms ?? null,
      })),
      finalReport: finalReport ? { state: finalReport.state, draft: finalReport.draft ?? '', at: finalReport.created_at_ms } : null,
      timeline,
      hasSession: Boolean(taskSessionId(reader, task)),
    };
  });
}

const TIMELINE_KINDS = ['task.created', 'task.turn_started', 'task.turn_completed', 'task.reported', 'task.reopened',
  'task.ended', 'task.runtime_switched'];

// Resumable checkpoint first, then the last/live session reported by a turn,
// then the preassigned session_id for runtimes that take `--session-id` from
// the start of their first turn.
function taskSessionId(reader, task) {
  // Until the next turn starts, all stored IDs belong to the previous runtime.
  if (reader.has('task_handovers') && reader.get(
    'SELECT 1 FROM task_handovers WHERE task_id = ? AND turn = ? LIMIT 1', task.id, task.turns)) return null;
  if (task.native_session) return task.native_session;
  if (task.last_session) return task.last_session;
  if (task.turns > 0 && ['pi', 'claude', 'qoder'].includes(task.runtime) && task.session_id) return task.session_id;
  return null;
}

// A task's worker session, as far as its runtime's session file still holds it.
export function readTaskSession(agent, taskId, { env = agent.sessionEnv ?? process.env, before } = {}) {
  const session = withDatabase(agent, (reader) => {
    const task = reader.has('tasks') && reader.get('SELECT * FROM tasks WHERE id = ?', taskId);
    return task ? { runtime: task.runtime, sessionId: taskSessionId(reader, task) } : null;
  });
  if (!session) return null;
  const { runtime, sessionId } = session;
  if (!sessionId) return { runtime, state: 'none', entries: [] };
  const file = sessionFile({ dataDir: agent.dataDir, qoderSite: env.OV_SUPERAGENT_QODER_SITE }, env, runtime, taskId, sessionId);
  if (!file) return { runtime, state: 'missing', entries: [] };
  try {
    const page = transcriptPage(file, runtime, before);
    const available = page.entries.length || page.nextBefore || page.oversized || before;
    return { runtime, state: available ? 'ok' : 'unsupported', ...page };
  } catch (err) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes(err.code)) return { runtime, state: 'missing', entries: [] };
    throw err;
  }
}
