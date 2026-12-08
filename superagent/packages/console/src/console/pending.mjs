// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What waits for a person: mail replies the agent drafted and may not send
// by itself, and tasks whose worker asked a question. Read from the instance's
// database like every other view; acting on them goes through the instance's
// control socket (control.mjs), as only the running instance can send a mail or
// wake a worker.

import { clip, parseJson, withDatabase } from './instance.mjs';

const APPROVALS = 50;
const TASKS = 50;

function recipients(list) {
  return (Array.isArray(list) ? list : []).filter((item) => typeof item?.address === 'string')
    .map(({ name, address }) => ({ name: typeof name === 'string' && name ? name : null, address }));
}

// `id` names the draft to the control socket: the card's message id (a draft
// shown on a card) or the draft's number (one sent as a numbered message).
function approval(id, via, draft, { createdAt, expiresAt, edited = false, number = null }) {
  return {
    id: String(id),
    via,
    number,
    subject: clip(draft.subject, 300),
    to: recipients(draft.to),
    from: typeof draft.from === 'string' ? draft.from : null,
    text: String(draft.text ?? ''),
    edited,
    createdAt,
    expiresAt,
  };
}

function readApprovals(reader, now) {
  const found = [];
  if (reader.has('lark_cards')) {
    for (const row of reader.all(`SELECT message_id, question_json, expires_at_ms FROM lark_cards
      WHERE question_json IS NOT NULL AND answer_event_id IS NULL AND expires_at_ms > ? ORDER BY expires_at_ms DESC LIMIT ?`, now, APPROVALS * 4)) {
      const question = parseJson(row.question_json);
      if (question?.kind !== 'approval' || !question.draft) continue;
      const seconds = Number(question.timeout_seconds) || 0;
      found.push(approval(row.message_id, 'card', question.draft, { createdAt: row.expires_at_ms - seconds * 1000, expiresAt: row.expires_at_ms }));
    }
  }
  if (reader.has('approvals')) {
    for (const row of reader.all(`SELECT id, draft_json, edited, created_at_ms, expires_at_ms FROM approvals
      WHERE state = 'pending' AND expires_at_ms > ? ORDER BY id DESC LIMIT ?`, now, APPROVALS)) {
      const draft = parseJson(row.draft_json);
      if (!draft) continue;
      found.push(approval(row.id, 'message', draft, { createdAt: row.created_at_ms, expiresAt: row.expires_at_ms, edited: Boolean(row.edited), number: row.id }));
    }
  }
  return found.sort((a, b) => b.createdAt - a.createdAt).slice(0, APPROVALS);
}

function readWaitingTasks(reader) {
  if (!reader.has('tasks')) return [];
  return reader.all("SELECT id, title, question, requester_name, updated_at_ms FROM tasks WHERE status = 'waiting' ORDER BY updated_at_ms DESC LIMIT ?", TASKS)
    .map((row) => ({ id: row.id, title: row.title, question: clip(row.question, 2_000), requester: row.requester_name, since: row.updated_at_ms }));
}

// How many things wait, for the overview and the sidebar.
export function countPending(reader, now = Date.now()) {
  return { approvals: readApprovals(reader, now).length, tasks: readWaitingTasks(reader).length };
}

export function readPending(agent, { now = Date.now() } = {}) {
  return withDatabase(agent, (reader) => ({
    generatedAt: now,
    approvals: readApprovals(reader, now),
    tasks: readWaitingTasks(reader),
  }));
}
