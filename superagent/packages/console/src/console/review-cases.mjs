// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { redactSensitive } from '../../../daemon/src/logger.mjs';
import { parseJson, withDatabase } from './instance.mjs';
import { messageText, outboxText } from './text.mjs';
import { readTaskSession } from './tasks.mjs';

const CONTEXT_PAGE = 60;
const PROMPT_EVENTS = new Set(['agent.turn_started', 'agent.steered']);
const CONTEXT_TOOLS = new Set([
  'message_check', 'list_chat_messages', 'list_thread_messages', 'search_messages', 'get_message_media',
  'task_list', 'openviking_find', 'openviking_search', 'openviking_read', 'read_openviking_session_context',
]);
const ACTION_TOOLS = new Set([
  'task_create', 'task_route', 'task_stop', 'task_handback', 'reply_message', 'send_message',
  'stay_silent', 'react_to_message', 'retract_message', 'notify_owner',
]);

function field(value, limit = 6000) {
  if (value == null) return null;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const text = redactSensitive(raw);
  return { text: text.slice(0, limit), clipped: text.length > limit };
}

const normalizedTool = (value) => String(value ?? '').split('__').at(-1);

function message(row) {
  const event = parseJson(row.event_json, {});
  return {
    source: 'connector_events', seq: row.seq, eventId: row.event_id, messageId: row.message_id,
    parentId: row.parent_id, rootId: row.thread_root_id ?? row.root_id, threadId: row.thread_id,
    at: row.create_time_ms || row.received_at_ms, knownAt: row.received_at_ms,
    sender: event?.actor?.name ?? null, senderId: row.sender_id, senderType: row.sender_type,
    messageType: row.message_type, status: row.status, filterReason: row.filter_reason, listen: row.listen,
    mentions: parseJson(row.mentions_json, []), content: field(messageText(row)),
  };
}

function outbound(row) {
  return {
    source: 'outbox', id: row.id, inboundSeq: row.inbound_seq, action: row.action, status: row.status,
    messageId: row.remote_message_id, at: row.sent_at_ms ?? row.updated_at_ms,
    knownAt: row.sent_at_ms ?? row.updated_at_ms, attempts: row.attempt_count,
    content: field(outboxText(parseJson(row.payload_json, {}))), error: field(row.last_error, 800),
  };
}

function activity(row) {
  const detail = parseJson(row.detail_json, {}) ?? {};
  return {
    source: 'activities', id: row.id, kind: row.kind, turnId: row.turn_id, inboundSeq: row.inbound_seq,
    at: row.occurred_at_ms, status: row.status, summary: field(row.summary, 1200),
    tool: normalizedTool(detail.toolName), toolId: detail.toolId ?? null,
    inboundSeqs: Array.isArray(detail.inboundSeqs) ? detail.inboundSeqs : [],
    input: field(detail.input), output: field(detail.output), runtime: detail.runtime ?? null,
    task: detail.task ?? null, round: detail.round ?? null,
  };
}

const EVENT_ORDER = (a, b) => a.at - b.at || a.id - b.id;

function tasksAt(reader, seq) {
  if (!reader.has('tasks') || !reader.has('task_rounds') || !reader.has('task_inputs')) return [];
  return reader.all(`
    WITH linked AS (
      SELECT task_id, round FROM task_inputs WHERE seq = ?
      UNION SELECT task_id, round FROM task_rounds WHERE origin_seq = ?
      UNION SELECT id, 1 FROM tasks WHERE origin_seq = ?
    )
    SELECT t.id, t.title, t.runtime, t.origin_seq, t.created_at_ms, t.native_session,
      t.note, t.leads, t.status, t.round AS currentRound, l.round, r.opened_at_ms,
      r.ended_at_ms, r.outcome, r.origin_seq AS roundOriginSeq,
      (SELECT MIN(created_at_ms) FROM task_inputs WHERE task_id=t.id AND round=l.round AND seq=?) AS inputAt
    FROM linked l JOIN tasks t ON t.id=l.task_id
    LEFT JOIN task_rounds r ON r.task_id=t.id AND r.round=l.round
    ORDER BY COALESCE(inputAt,r.opened_at_ms,t.created_at_ms),t.id,l.round`, seq, seq, seq, seq).map((r) => ({
    id: r.id, round: r.round, currentRound: r.currentRound, title: r.title, runtime: r.runtime,
    relation: r.origin_seq === seq && r.round === 1 ? 'create' : r.roundOriginSeq === seq && r.round > 1 ? 'reopen' : 'route',
    at: r.inputAt ?? r.opened_at_ms ?? r.created_at_ms, roundOriginSeq: r.roundOriginSeq,
    endedAt: r.ended_at_ms, outcome: r.outcome, status: r.status, hasNativeSession: Boolean(r.native_session),
    routingNote: field(r.note), memoryLeads: field(r.leads),
    inputs: reader.all(`SELECT id, seq, role, text, created_at_ms, delivered_at_ms, handed_back_at_ms
      FROM task_inputs WHERE task_id=? AND round=? ORDER BY id LIMIT 101`, r.id, r.round).map((input) => ({
      source: 'task_inputs', id: input.id, seq: input.seq, role: input.role, content: field(input.text),
      at: input.created_at_ms, deliveredAt: input.delivered_at_ms, handedBackAt: input.handed_back_at_ms,
    })),
    reports: reader.all(`SELECT r.id, r.state, r.summary, r.draft, r.question, r.created_at_ms, r.relayed_at_ms,
        d.settled_at_ms, d.settled_by, d.outbox_id, o.status AS deliveryStatus, o.remote_message_id
      FROM task_reports r LEFT JOIN task_report_deliveries d ON d.report_id=r.id
      LEFT JOIN outbox o ON o.id=d.outbox_id WHERE r.task_id=? AND r.round=? ORDER BY r.id LIMIT 101`, r.id, r.round).map((report) => ({
      source: 'task_reports', id: report.id, state: report.state, at: report.created_at_ms,
      summary: field(report.summary), draft: field(report.draft), question: field(report.question),
      relayedAt: report.relayed_at_ms, settledAt: report.settled_at_ms, settledBy: report.settled_by,
      outboxId: report.outbox_id, deliveryStatus: report.deliveryStatus, messageId: report.remote_message_id,
    })),
  }));
}

function topicScope(anchor) {
  return {
    source: anchor.source, connector: anchor.connector_instance, chatId: anchor.chat_id,
    threadId: anchor.thread_id || null, rootId: anchor.thread_root_id ?? anchor.root_id ?? null,
    kind: anchor.thread_id ? 'thread' : anchor.chat_id ? 'chat' : 'event',
  };
}

function readLocalContext(reader, anchor, scope, cutoff, phase, offset) {
  if (!scope.chatId) return { phase, offset, nextOffset: null, entries: [] };
  const thread = scope.kind === 'thread' ? "AND (thread_id = ? OR message_id = ?)" : "";
  const params = [scope.connector, scope.chatId, ...(thread ? [scope.threadId, scope.rootId] : [])];
  const before = phase === 'before';
  const comparison = before ? '<' : '>=';
  const order = before ? 'DESC' : 'ASC';
  const queries = `
    WITH same_scope AS (SELECT * FROM connector_events WHERE connector_instance=? AND chat_id=? ${thread}),
    timeline AS (
      SELECT 'in' AS dir, seq AS id, received_at_ms AS known_at FROM same_scope WHERE kind='message.created' AND seq != ?
      UNION ALL
      SELECT 'out', o.id, o.sent_at_ms
      FROM outbox o WHERE o.connector=? AND o.chat_id=? AND o.status='SENT' AND o.sent_at_ms IS NOT NULL
        AND o.action IN ('message.send','message.reply')
        AND (${thread ? 'o.inbound_seq IN (SELECT seq FROM same_scope) OR (o.conv_key IS NOT NULL AND o.conv_key=?)' : '1'})
    )
    SELECT * FROM timeline WHERE known_at ${comparison} ? ORDER BY known_at ${order},dir ${order},id ${order} LIMIT ? OFFSET ?`;
  const rows = reader.all(queries, ...params, anchor.seq, scope.connector, scope.chatId, ...(thread ? [anchor.conv_key] : []),
    cutoff, CONTEXT_PAGE + 1, offset);
  const nextOffset = rows.length > CONTEXT_PAGE ? offset + CONTEXT_PAGE : null;
  const page = rows.slice(0, CONTEXT_PAGE);
  if (before) page.reverse();
  return {
    phase, offset, nextOffset,
    entries: page.map(({ dir, id }) => dir === 'in'
      ? message(reader.get('SELECT * FROM connector_events WHERE seq=?', id))
      : outbound(reader.get('SELECT * FROM outbox WHERE id=?', id))),
  };
}

function anchorForTask(reader, task, round) {
  if (!reader.has('tasks')) return null;
  const record = reader.get('SELECT origin_seq,round FROM tasks WHERE id=?', task);
  if (!record) return null;
  if (round && reader.has('task_rounds')) {
    return reader.get('SELECT origin_seq FROM task_rounds WHERE task_id=? AND round=?', task, round)?.origin_seq ?? null;
  }
  return record.origin_seq;
}

function toolReturn(call, events) {
  if (!call.toolId) return null;
  return events.find((event) => event.toolId === call.toolId && event.tool === call.tool &&
    event.turnId === call.turnId && ['agent.tool', 'agent.tool_completed'].includes(event.kind));
}

function successfulReturn(call, events) {
  const result = toolReturn(call, events);
  return ['completed', 'success', 'succeeded'].includes(String(result?.status).toLowerCase()) ? result : null;
}

function matchesRouting(call, target, anchor, events) {
  if (!target) return false;
  const args = parseJson(call.input?.text);
  if (!Array.isArray(args?.trigger_ids) || !args.trigger_ids.includes(anchor.event_id)) return false;
  const output = successfulReturn(call, events)?.output?.text;
  if (!output) return false;
  if (target.relation === 'create') {
    return call.tool === 'task_create' && /^Created (t\d+)[:,]/.exec(output)?.[1] === target.id;
  }
  if (call.tool !== 'task_route' || args.task_id !== target.id) return false;
  if (target.relation === 'reopen') {
    const reopened = /^Reopened (t\d+) for round (\d+):/.exec(output);
    return reopened?.[1] === target.id && Number(reopened[2]) === target.round;
  }
  return /^Routed \d+ input\(s\) to (t\d+) as /.exec(output)?.[1] === target.id;
}

// Router batches retain one primary inbound_seq plus the other accepted inputs.
const batchMembers = `json_each(CASE WHEN json_valid(a.detail_json) THEN
  CASE WHEN json_type(a.detail_json, '$.inboundSeqs') = 'array' THEN a.detail_json END
  END, '$.inboundSeqs')`;
const promptKinds = "a.kind IN ('agent.turn_started','agent.steered')";

function readFromDatabase(reader, options) {
  const seq = options.seq ?? anchorForTask(reader, options.task, options.round);
  const anchor = seq == null ? null : reader.get('SELECT * FROM connector_events WHERE seq=?', seq);
  if (!anchor) return null;
  const scope = topicScope(anchor);
  if (scope.chatId && reader.has('chat_sources')) {
    scope.name = reader.get('SELECT name FROM chat_sources WHERE chat_id=?', scope.chatId)?.name ?? null;
  }
  const direct = reader.all('SELECT * FROM activities WHERE inbound_seq=? ORDER BY occurred_at_ms,id LIMIT 301', seq).map(activity);
  const decision = reader.get('SELECT * FROM decisions WHERE seq=? AND connector_instance=? AND event_id=?', seq, scope.connector, anchor.event_id);
  const targets = tasksAt(reader, seq);
  const target = options.task ? targets.find((row) => row.id === options.task && (!options.round || row.round === options.round)) : targets[0];
  const checkpoint = options.checkpoint ?? (target ? 'routing' : 'decision');
  const recordedAt = (checkpoint === 'routing' ? target?.at : decision?.decided_at_ms) ?? null;
  const terminalTools = decision?.outcome === 'silent' ? ['stay_silent']
    : decision?.outcome === 'delivered' ? ['reply_message', 'send_message', 'notify_owner'] : [];
  const candidates = direct.filter((event) => {
    if (event.kind !== 'agent.tool_called') return false;
    if (checkpoint === 'routing') return matchesRouting(event, target, anchor, direct);
    if (decision?.covered_by || !terminalTools.includes(event.tool) || parseJson(event.input?.text)?.decision_id !== anchor.event_id) return false;
    // CLI events can be journaled after the action has already settled.
    const receipt = toolReturn(event, direct);
    return receipt ? Boolean(successfulReturn(event, direct)) : event.at <= recordedAt;
  });
  // More than one matching attempt cannot identify a unique decision.
  const action = candidates.length === 1 ? candidates[0] : null;
  const useToolTime = action && (recordedAt == null || action.at <= recordedAt);
  const cutoff = useToolTime ? action.at : recordedAt ?? anchor.received_at_ms;
  const connectedTurn = action?.turnId ?? reader.get(`
    SELECT a.turn_id FROM activities a
    WHERE ${promptKinds} AND a.turn_id IS NOT NULL AND a.occurred_at_ms <= ?
      AND (a.inbound_seq=? OR EXISTS (SELECT 1 FROM ${batchMembers} m WHERE m.value=?))
    ORDER BY a.occurred_at_ms DESC, a.id DESC LIMIT 1`, cutoff, seq, seq)?.turn_id ?? null;
  const directById = new Map(direct.map((event) => [event.id, event]));
  const turnRows = connectedTurn
    ? reader.all('SELECT * FROM activities WHERE turn_id=? AND occurred_at_ms<=? ORDER BY occurred_at_ms DESC,id DESC LIMIT 301', connectedTurn, cutoff).map(activity)
    : [];
  for (const event of turnRows) directById.set(event.id, event);
  const evidence = [...directById.values()].sort(EVENT_ORDER);
  const before = (event) => event.at < cutoff || Boolean(useToolTime && event.at === cutoff && event.id < action.id);
  const observed = evidence.filter((event) => before(event) &&
    ((PROMPT_EVENTS.has(event.kind) && event.input?.text)
      || (connectedTurn && event.turnId === connectedTurn && CONTEXT_TOOLS.has(event.tool) &&
        ['agent.tool','agent.tool_completed'].includes(event.kind) && event.output?.text)));
  const attached = evidence.filter((event) => event.kind === 'memory.attached' && before(event));
  const sideEffects = reader.all('SELECT * FROM outbox WHERE inbound_seq=? ORDER BY id LIMIT 101', seq).map(outbound);
  const disposition = checkpoint === 'routing' && target ? target.relation :
    (targets.length && decision?.outcome === 'silent' ? 'delegated' : (decision?.outcome ?? 'unsettled'));
  const timestampSource = useToolTime ? 'tool_call' : recordedAt == null ? 'ingress' : checkpoint === 'routing' ? 'task_link' : 'ledger';
  return {
    version: 1, instanceId: options.instanceId, caseId: [options.instanceId, seq, checkpoint, target?.id ?? '-', target?.round ?? '-'].join(':'),
    checkpoint, scope, anchor: message(anchor), decisionPoint: {
      ts: cutoff, timestampSource,
      selected: disposition, tool: action, ledger: decision ? {
        outcome: decision.outcome, at: decision.decided_at_ms, coveredBy: decision.covered_by,
      } : null,
      turnId: connectedTurn,
    },
    router: {
      observed, memory: attached, actionEvidence: direct.filter((event) =>
        ACTION_TOOLS.has(event.tool) || /^task\.|^delivery\./.test(event.kind) || event.kind === 'agent.decision_missing'),
      sideEffects,
    },
    targets, selectedTask: target ? { id: target.id, round: target.round } : null,
    selectedTaskRounds: options.task && reader.has('task_rounds') ?
      reader.all('SELECT round,origin_seq AS seq,outcome FROM task_rounds WHERE task_id=? ORDER BY round', options.task) : [],
    localContext: readLocalContext(reader, anchor, scope, cutoff, options.phase ?? 'before', options.offset ?? 0),
    coverage: {
      runtimeInputExcerpt: observed.some((event) => PROMPT_EVENTS.has(event.kind)),
      exactAction: Boolean(action), turnId: Boolean(connectedTurn), fullModelContext: false,
      localTimeline: 'connector_observed',
      truncatedEvidence: direct.length >= 301 || turnRows.length >= 301 || sideEffects.length >= 101 ||
        targets.some((task) => task.inputs.length >= 101 || task.reports.length >= 101),
      promptClipped: observed.some((event) => event.input?.clipped || event.output?.clipped),
    },
  };
}

export function readReviewCase(agent, options) {
  const result = withDatabase(agent, (reader) => readFromDatabase(reader, { ...options, instanceId: agent.id }));
  if (!result) return null;
  const { selectedTask } = result;
  if (selectedTask) {
    // This is a task-level excerpt, never evidence of Router context or of one exact round.
    const session = readTaskSession(agent, selectedTask.id);
    result.workerExcerpt = session ? { ...session, scope: 'latest_task_session', entries: session.entries.map((entry) =>
      ({ role: entry.role, content: field(entry.text) })) } : null;
  }
  return result;
}
