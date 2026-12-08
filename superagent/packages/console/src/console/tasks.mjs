// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Tasks: what the worker scheduler keeps about each one, and the worker
// session its runtime still holds.

import { recentTranscript } from '../../../daemon/src/worker-transcript.mjs';
import { sessionFile } from '../../../daemon/src/worker-executor.mjs';
import { clip, marks, parseJson, withDatabase } from './instance.mjs';

function taskSummary(row) {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    runtime: row.runtime,
    // '' or NULL: the runtime CLI's own default.
    model: row.model || null,
    effort: row.effort || null,
    requester: row.requester_name,
    turns: row.turns,
    createdAt: row.created_at_ms,
    updatedAt: row.updated_at_ms,
    endedAt: row.ended_at_ms,
  };
}

// Tasks: every live task and the most recent ended ones.
export function readTasks(agent, { limit = 60 } = {}) {
  return withDatabase(agent, (reader) => {
    if (!reader.has('tasks')) return { enabled: agent.scheduler === 'workers', tasks: [] };
    const rows = reader.all(`
      SELECT * FROM tasks WHERE status NOT IN ('done','blocked','dropped','failed','stopped')
      UNION ALL
      SELECT * FROM (SELECT * FROM tasks WHERE status IN ('done','blocked','dropped','failed','stopped')
        ORDER BY updated_at_ms DESC LIMIT ?)
      ORDER BY updated_at_ms DESC`, limit);
    return { enabled: agent.scheduler === 'workers', tasks: rows.map(taskSummary) };
  });
}

// One task with its rounds, inputs, reports and timeline; null when there is none.
export function readTask(agent, taskId) {
  return withDatabase(agent, (reader) => {
    if (!reader.has('tasks')) return null;
    const task = reader.get('SELECT * FROM tasks WHERE id = ?', taskId);
    if (!task) return null;
    const rounds = reader.all('SELECT round, requester_name, opened_at_ms, ended_at_ms, outcome FROM task_rounds WHERE task_id = ? ORDER BY round', taskId);
    const inputs = reader.all('SELECT id, role, text, created_at_ms, delivered_at_ms FROM task_inputs WHERE task_id = ? ORDER BY id', taskId);
    const reports = reader.all('SELECT r.id, r.state, r.summary, r.draft, r.question, r.created_at_ms, r.relayed_at_ms, d.settled_at_ms, d.settled_by '
      + 'FROM task_reports r LEFT JOIN task_report_deliveries d ON d.report_id = r.id WHERE r.task_id = ? ORDER BY r.id', taskId);
    // The timeline: the task's own activity rows, plus when each final report
    // was delivered (task.delivered) or the router chose not to relay it
    // (task.unrelayed).
    const timeline = reader.all(`
      SELECT kind, summary, occurred_at_ms FROM activities
      WHERE kind IN (${marks(TIMELINE_KINDS)}) AND (detail_json LIKE ? OR summary LIKE ?) ORDER BY id`,
    ...TIMELINE_KINDS, `%"task":"${taskId}"%`, `${taskId} %`).map((row) => ({
      kind: row.kind,
      detail: row.kind === 'task.reported' ? row.summary.replace(`${taskId} `, '') : '',
      at: row.occurred_at_ms,
    }));
    for (const report of reports) {
      if (report.settled_at_ms && report.state !== 'progress') {
        timeline.push({ kind: report.settled_by === 'unrelayed' ? 'task.unrelayed' : 'task.delivered', detail: '', at: report.settled_at_ms });
      }
    }
    timeline.sort((a, b) => a.at - b.at);
    const finalReport = [...reports].reverse().find((report) => report.state !== 'progress') ?? null;
    const request = inputs.find((input) => input.role !== 'context') ?? null;
    return {
      ...taskSummary(task),
      note: clip(task.note, 2_000),
      request: request ? clip(request.text, 6_000) : '',
      summary: clip(task.summary, 4_000),
      draft: clip(task.draft, 6_000),
      question: clip(task.question, 2_000),
      artifacts: parseJson(task.artifacts_json, []).filter((item) => typeof item === 'string').slice(0, 20),
      rounds: rounds.map((round) => ({
        round: round.round,
        requester: round.requester_name,
        openedAt: round.opened_at_ms,
        endedAt: round.ended_at_ms,
        outcome: round.outcome,
      })),
      inputs: inputs.map((input) => ({ role: input.role, text: clip(input.text, 2_000), at: input.created_at_ms, deliveredAt: input.delivered_at_ms })),
      reports: reports.map((report) => ({
        state: report.state,
        summary: clip(report.summary, 2_000),
        at: report.created_at_ms,
        settledAt: report.settled_at_ms ?? null,
      })),
      finalReport: finalReport ? { state: finalReport.state, draft: clip(finalReport.draft, 6_000), at: finalReport.created_at_ms } : null,
      timeline,
      hasSession: Boolean(task.native_session),
    };
  });
}

const TIMELINE_KINDS = ['task.created', 'task.turn_started', 'task.turn_completed', 'task.reported', 'task.reopened',
  'task.ended', 'task.runtime_switched'];

// A task's worker session, as far as its runtime's session file still holds it.
export function readTaskSession(agent, taskId, { env = agent.sessionEnv ?? process.env } = {}) {
  const task = withDatabase(agent, (reader) => (reader.has('tasks')
    ? reader.get('SELECT id, runtime, native_session FROM tasks WHERE id = ?', taskId) : null));
  if (!task) return null;
  if (!task.native_session) return { runtime: task.runtime, state: 'none', entries: [] };
  const file = sessionFile({ dataDir: agent.dataDir }, env, task.runtime, task.id, task.native_session);
  if (task.runtime === 'dsh') return { runtime: task.runtime, state: 'unsupported', entries: [] };
  if (!file) return { runtime: task.runtime, state: 'missing', entries: [] };
  const entries = recentTranscript(file, task.runtime, {
    entries: 200, entryChars: 8_000, toolChars: 2_000, inputChars: 8_000, chars: 200_000, fullInputs: true,
  });
  return {
    runtime: task.runtime,
    state: entries.length ? 'ok' : 'unsupported',
    entries,
  };
}
