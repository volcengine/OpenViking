// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { namesFromTurns } from './chats.mjs';
import { ACTIVITY_METADATA_TEXT_LIMIT } from '../../../daemon/src/activity.mjs';
import { redactSensitive } from '../../../daemon/src/logger.mjs';
import { marks, parseJson, withDatabase } from './instance.mjs';
import { inputMemoryMarkers, messageText, outboxText } from './text.mjs';
import { batchMembers } from './router-batch.mjs';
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

function activityField(value) {
  // The daemon appends an ellipsis to clipped metadata. Check before redaction changes its length.
  const clipped = typeof value === 'string' && value.length === ACTIVITY_METADATA_TEXT_LIMIT + 1 && value.endsWith('…');
  const result = field(value);
  if (clipped) result.clipped = true;
  return result;
}

const normalizedTool = (value) => String(value ?? '').split('__').at(-1);

function message(row, limit = 12000) {
  const event = parseJson(row.event_json, {});
  return {
    source: 'connector_events', seq: row.seq, eventId: row.event_id, messageId: row.message_id,
    parentId: row.parent_id, rootId: row.thread_root_id ?? row.root_id, threadId: row.thread_id,
    at: row.create_time_ms || row.received_at_ms, knownAt: row.received_at_ms,
    sender: event?.actor?.name ?? null, senderId: row.sender_id, senderType: row.sender_type,
    messageType: row.message_type, status: row.status, filterReason: row.filter_reason, listen: row.listen,
    mentions: parseJson(row.mentions_json, []), content: field(messageText(row, limit + 1), limit),
  };
}

function outbound(row) {
  return {
    source: 'outbox', id: row.id, inboundSeq: row.inbound_seq, action: row.action, status: row.status,
    messageId: row.remote_message_id, at: row.sent_at_ms ?? row.updated_at_ms,
    knownAt: row.sent_at_ms ?? row.updated_at_ms, attempts: row.attempt_count,
    content: field(outboxText(parseJson(row.payload_json, {})), 12000), error: field(row.last_error, 800),
  };
}

function activity(row) {
  const detail = parseJson(row.detail_json, {}) ?? {};
  return {
    source: 'activities', id: row.id, kind: row.kind, turnId: row.turn_id, inboundSeq: row.inbound_seq,
    at: row.occurred_at_ms, status: row.status, summary: field(row.summary, 1200),
    tool: normalizedTool(detail.toolName), toolId: detail.toolId ?? null,
    inboundSeqs: Array.isArray(detail.inboundSeqs) ? detail.inboundSeqs : [],
    ...(PROMPT_EVENTS.has(row.kind) ? { memoryMarkers: inputMemoryMarkers(detail.input) } : {}),
    input: activityField(detail.input), output: activityField(detail.output), runtime: detail.runtime ?? null,
    task: detail.task ?? null, round: detail.round ?? null,
  };
}

const EVENT_ORDER = (a, b) => a.at - b.at || a.id - b.id;

function tasksAt(reader, seq) {
  if (!reader.has('tasks') || !reader.has('task_rounds') || !reader.has('task_inputs')) return [];
  const columns = new Set(reader.all('PRAGMA table_info(task_inputs)').map(({ name }) => name));
  // These timestamps can be absent from older archived databases.
  const seenAt = columns.has('seen_at_ms') ? 'seen_at_ms' : 'NULL AS seen_at_ms';
  const handedBackAt = columns.has('handed_back_at_ms') ? 'handed_back_at_ms' : 'NULL AS handed_back_at_ms';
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
    inputs: reader.all(`SELECT id, seq, role, text, created_at_ms, delivered_at_ms, ${seenAt}, ${handedBackAt}
      FROM task_inputs WHERE task_id=? AND round=? ORDER BY id LIMIT 101`, r.id, r.round).map((input) => ({
      source: 'task_inputs', id: input.id, seq: input.seq, role: input.role, content: field(input.text),
      at: input.created_at_ms, seenAt: input.seen_at_ms,
      deliveredAt: input.delivered_at_ms, handedBackAt: input.handed_back_at_ms,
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
  const params = [scope.chatId, scope.connector, ...(thread ? [scope.threadId, scope.rootId] : [])];
  const before = phase === 'before';
  const comparison = before ? '<' : '>=';
  const order = before ? 'DESC' : 'ASC';
  const queries = `
    WITH same_scope AS MATERIALIZED (
      SELECT seq, kind, received_at_ms FROM connector_events
      WHERE chat_id=? AND +connector_instance=? ${thread}
    ),
    timeline AS (
      SELECT 'in' AS dir, seq AS id, received_at_ms AS known_at FROM same_scope WHERE kind='message.created' AND seq != ?
      UNION ALL
      SELECT 'out', o.id, o.sent_at_ms
      FROM outbox o WHERE o.chat_id=? AND +o.connector=? AND o.status='SENT' AND o.sent_at_ms IS NOT NULL
        AND o.action IN ('message.send','message.reply')
        AND (${thread ? 'o.inbound_seq IN (SELECT seq FROM same_scope) OR (o.conv_key IS NOT NULL AND o.conv_key=?)' : '1'})
    )
    SELECT * FROM timeline WHERE known_at ${comparison} ? ORDER BY known_at ${order},dir ${order},id ${order} LIMIT ? OFFSET ?`;
  const rows = reader.all(queries, ...params, anchor.seq, scope.chatId, scope.connector, ...(thread ? [anchor.conv_key] : []),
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

const promptKinds = "a.kind IN ('agent.turn_started','agent.steered')";

function readFromDatabase(reader, options) {
  const seq = options.seq ?? anchorForTask(reader, options.task, options.round);
  const anchor = seq == null ? null : reader.get('SELECT * FROM connector_events WHERE seq=?', seq);
  if (!anchor) return null;
  const scope = topicScope(anchor);
  const anchorMessage = message(anchor);
  if (scope.source === 'lark' && anchor.message_type === 'reaction' && anchor.filter_reason === 'unsupported_message_type') {
    anchorMessage.reactionTargetSeq = anchor.parent_id ? reader.get(`
      SELECT seq FROM connector_events WHERE connector_instance=? AND message_id=? AND seq<?
        AND kind='message.created' AND sender_type='user' ORDER BY seq DESC LIMIT 1`,
      scope.connector, anchor.parent_id, seq)?.seq ?? null : null;
  }
  if (scope.source === 'lark' && scope.chatId && reader.has('chat_sources')) {
    scope.name = reader.get('SELECT name FROM chat_sources WHERE chat_id=?', scope.chatId)?.name ?? null;
  }
  const direct = reader.all('SELECT * FROM activities WHERE inbound_seq=? ORDER BY occurred_at_ms,id LIMIT 301', seq).map(activity);
  const decision = reader.get('SELECT * FROM decisions WHERE seq=? AND connector_instance=? AND event_id=?', seq, scope.connector, anchor.event_id);
  const targets = tasksAt(reader, seq);
  const target = options.task ? targets.find((row) => row.id === options.task && (!options.round || row.round === options.round)) : targets[0];
  const recordedAt = (target ? target.at : decision?.decided_at_ms) ?? null;
  const terminalTools = decision?.outcome === 'silent' ? ['stay_silent']
    : decision?.outcome === 'delivered' ? ['reply_message', 'send_message', 'notify_owner'] : [];
  const candidates = direct.filter((event) => {
    if (event.kind !== 'agent.tool_called') return false;
    if (target) return matchesRouting(event, target, anchor, direct);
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
  const disposition = target?.relation ?? decision?.outcome ?? 'unsettled';
  const timestampSource = useToolTime ? 'tool_call' : recordedAt == null ? 'ingress' : target ? 'task_link' : 'ledger';
  // Keep the original default IDs so browser annotations remain readable.
  const caseId = [options.instanceId, seq, target ? 'routing' : 'decision', target?.id ?? '-', target?.round ?? '-'].join(':');
  return {
    version: 1, instanceId: options.instanceId, caseId, scope, anchor: anchorMessage, decisionPoint: {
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


function latestScopeEntry(reader, scope, latestInbound, schema) {
  const { hasOutbox, hasOutboxConvKey, hasOutboxInboundSeq, rootSql } = schema;
  const thread = scope.thread || null;
  const root = thread && rootSql ? reader.get(`
    SELECT ${rootSql} AS id FROM connector_events
    WHERE chat_id=? AND +connector_instance=? AND thread_id=? AND ${rootSql} IS NOT NULL
    ORDER BY seq LIMIT 1`, scope.chat, scope.connector, thread)?.id ?? null : null;
  const inboundScope = thread ? 'AND (e.thread_id=? OR e.message_id=?)' : "AND NULLIF(e.thread_id,'') IS NULL";
  const inboundParams = [scope.chat, scope.connector, ...(thread ? [thread, root] : [])];
  if (hasOutbox) {
    const threadOfOutbox = hasOutboxConvKey && hasOutboxInboundSeq
      ? `CASE WHEN json_valid(o.conv_key) THEN NULLIF(json_extract(o.conv_key, '$[4]'),'') ELSE NULLIF(linked.thread_id,'') END`
      : hasOutboxConvKey
        ? `CASE WHEN json_valid(o.conv_key) THEN NULLIF(json_extract(o.conv_key, '$[4]'),'') ELSE NULL END`
        : hasOutboxInboundSeq
          ? `NULLIF(linked.thread_id,'')`
          : 'NULL';
    const outboxJoin = hasOutboxInboundSeq ? 'LEFT JOIN connector_events linked ON linked.seq=o.inbound_seq' : '';
    const outboundScope = thread ? `AND (${threadOfOutbox}=? OR o.remote_message_id=?)` : `AND ${threadOfOutbox} IS NULL`;
    // Materialize `sent` once and steer both tables to their `chat_id` indexes:
    // without MATERIALIZED, SQLite inlines `sent` into a correlated scan for
    // every inbound row (O(inbound * outbox) per chat) and may pick the broader
    // connector_events_sender index over connector_events_chat.
    const winner = reader.get(`
      WITH sent AS MATERIALIZED (
        SELECT o.id, o.remote_message_id, COALESCE(o.sent_at_ms,o.created_at_ms) AS at
        FROM outbox o ${outboxJoin}
        WHERE o.chat_id=? AND +o.connector=? AND o.action IN ('message.reply','message.send')
          AND o.status IN ('SENT','UNCERTAIN') ${outboundScope}
      ), timeline AS (
        SELECT COALESCE(NULLIF(e.create_time_ms,0),e.received_at_ms) AS at, 0 AS direction, e.seq AS id
        FROM connector_events e WHERE e.chat_id=? AND +e.connector_instance=? AND e.kind='message.created' ${inboundScope}
          AND (e.message_id IS NULL OR e.message_id NOT IN (SELECT remote_message_id FROM sent WHERE remote_message_id IS NOT NULL))
        UNION ALL
        SELECT at,1,id FROM sent
      )
      SELECT at,direction,id FROM timeline WHERE at IS NOT NULL
      ORDER BY at DESC,direction DESC,id DESC LIMIT 1
    `, scope.chat, scope.connector, ...(thread ? [thread, root] : []), ...inboundParams);
    if (winner?.direction === 1) {
      const row = reader.get('SELECT * FROM outbox WHERE id=?', winner.id);
      const reply = outboxText(parseJson(row?.payload_json, {})).replace(/\s+/g, ' ').trim();
      const fallback = latestInbound ? messageText(latestInbound).replace(/\s+/g, ' ').trim() : '';
      return { at: winner.at, preview: field(reply || fallback, 72)?.text ?? null };
    }
    if (winner?.direction === 0) {
      const row = winner.id === scope.seq ? latestInbound : reader.get('SELECT * FROM connector_events WHERE seq=?', winner.id);
      return { at: winner.at, preview: row ? (field(messageText(row).replace(/\s+/g, ' ').trim(), 72)?.text ?? null) : null };
    }
  } else {
    const winner = reader.get(`
      SELECT COALESCE(NULLIF(e.create_time_ms,0),e.received_at_ms) AS at, e.seq AS id
      FROM connector_events e
      WHERE e.chat_id=? AND +e.connector_instance=? AND e.kind='message.created' ${inboundScope}
        AND COALESCE(NULLIF(e.create_time_ms,0),e.received_at_ms) IS NOT NULL
      ORDER BY at DESC, e.seq DESC LIMIT 1
    `, ...inboundParams);
    if (winner) {
      const row = winner.id === scope.seq ? latestInbound : reader.get('SELECT * FROM connector_events WHERE seq=?', winner.id);
      return { at: winner.at, preview: row ? (field(messageText(row).replace(/\s+/g, ' ').trim(), 72)?.text ?? null) : null };
    }
  }
  return {
    at: latestInbound ? (latestInbound.create_time_ms || latestInbound.received_at_ms || null) : null,
    preview: latestInbound ? (field(messageText(latestInbound).replace(/\s+/g, ' ').trim(), 72)?.text ?? null) : null,
  };
}

const REVIEW_PAGE = 30;

// IM first: find a conversation or topic, then choose any observed input. A
// held or filtered input is still visible even when it never reached Router.
export function readReviewInbox(agent, { before = null, connector = null, chat = null, thread = null } = {}) {
  return withDatabase(agent, (reader) => {
    const named = reader.has('chat_sources');
    const chatName = named ? "(CASE WHEN e.source='lark' THEN (SELECT name FROM chat_sources WHERE chat_id=e.chat_id) END)" : 'NULL';
    if (!chat) {
      const eventCols = new Set(reader.all('PRAGMA table_info(connector_events)').map((col) => col.name));
      const outboxCols = reader.has('outbox')
        ? new Set(reader.all('PRAGMA table_info(outbox)').map((col) => col.name))
        : new Set();
      const rootSql = eventCols.has('thread_root_id') && eventCols.has('root_id')
        ? "COALESCE(NULLIF(thread_root_id,''),NULLIF(root_id,''))"
        : eventCols.has('thread_root_id') ? "NULLIF(thread_root_id,'')"
        : eventCols.has('root_id') ? "NULLIF(root_id,'')" : null;
      const schema = {
        hasOutbox: reader.has('outbox'),
        hasOutboxConvKey: outboxCols.has('conv_key'),
        hasOutboxInboundSeq: outboxCols.has('inbound_seq'),
        rootSql,
      };
      const rows = reader.all(`
        SELECT e.source, e.connector_instance AS connector, e.chat_id AS chat, NULLIF(e.thread_id,'') AS thread,
          e.chat_type AS chatType, ${chatName} AS name, MAX(e.seq) AS seq, MIN(e.seq) AS firstSeq, COUNT(*) AS count
        FROM connector_events e
        WHERE e.kind='message.created' AND e.chat_id IS NOT NULL AND e.chat_id!=''
          AND (? IS NULL OR e.connector_instance=?)
        GROUP BY e.connector_instance, e.chat_id, NULLIF(e.thread_id,'')
        HAVING MAX(e.seq)<COALESCE(?, 9223372036854775807)
        ORDER BY seq DESC LIMIT ?
      `, connector, connector, before, REVIEW_PAGE + 1);
      const scopes = rows.slice(0, REVIEW_PAGE).map(({ firstSeq, ...scope }) => {
        if (scope.thread) {
          const first = reader.get('SELECT content, mentions_json, message_type FROM connector_events WHERE seq=?', firstSeq);
          scope.threadPreview = field(messageText(first).replace(/\s+/g, ' '), 56)?.text;
        }
        const latestInbound = reader.get('SELECT * FROM connector_events WHERE seq=?', scope.seq);
        if (latestInbound && !scope.name && scope.chatType === 'p2p' && latestInbound.event_json) {
          scope.peerName = parseJson(latestInbound.event_json, {})?.actor?.name ?? null;
        }
        const { at, preview } = latestScopeEntry(reader, scope, latestInbound, schema);
        scope.lastAt = at;
        scope.lastPreview = preview;
        return scope;
      });
      const nextBefore = rows.length > REVIEW_PAGE ? rows[REVIEW_PAGE - 1].seq : null;
      if (connector || before != null) return { scopes, nextBefore };
      const connectors = reader.all(`
        SELECT connector_instance AS connector, MAX(source) AS source
        FROM connector_events
        WHERE kind='message.created' AND chat_id IS NOT NULL AND chat_id!=''
        GROUP BY connector_instance
        ORDER BY MAX(seq) DESC
      `);
      return { scopes, nextBefore, connectors };
    }
    const rows = reader.all(`${reviewSignalsDirect}
      WHERE e.kind='message.created' AND e.chat_id=? AND +e.connector_instance=?
        AND NULLIF(e.thread_id,'') IS ? AND e.seq<COALESCE(?,9223372036854775807)
      ORDER BY e.seq DESC LIMIT ?
    `, chat, connector, thread, before, REVIEW_PAGE + 1);
    const pageRows = attachBatchRouterInput(reader, rows.slice(0, REVIEW_PAGE));
    const entries = pageRows.map((row) => reviewMessage(reader, row, 360));
    return { entries, nextBefore: rows.length > REVIEW_PAGE ? entries.at(-1).seq : null };
  });
}

const reviewSignalsDirect = `SELECT e.*, d.outcome AS ledger, d.covered_by AS coveredBy,
        EXISTS(SELECT 1 FROM activities a WHERE a.inbound_seq=e.seq AND ${promptKinds}) AS routerInput,
        EXISTS(SELECT 1 FROM activities a WHERE a.inbound_seq=e.seq AND a.kind='agent.decision_missing') AS missingDecision
      FROM connector_events e LEFT JOIN decisions d ON d.connector_instance=e.connector_instance AND d.event_id=e.event_id`;

// Only scan batched `inboundSeqs` in `activities.detail_json` for rows that had
// no direct `inbound_seq` match, avoiding a full JSON scan on single-message pages.
function attachBatchRouterInput(reader, rows) {
  const unresolved = rows.filter((row) => !row.routerInput).map((row) => row.seq);
  if (!unresolved.length) return rows;
  const batched = new Set(reader.all(`
    SELECT DISTINCT CAST(m.value AS INTEGER) AS seq
    FROM activities a, ${batchMembers} m
    WHERE ${promptKinds} AND m.value IN (${marks(unresolved)})
  `, ...unresolved).map(({ seq }) => seq));
  if (!batched.size) return rows;
  return rows.map((row) => (batched.has(row.seq) ? { ...row, routerInput: 1 } : row));
}

function reviewMessage(reader, row, limit) {
  const hasTasks = reader.has('task_inputs') && reader.has('task_rounds') && reader.has('tasks');
  return {
    ...message(row, limit), ledger: row.ledger, coveredBy: row.coveredBy,
    routerInput: Boolean(row.routerInput), missingDecision: Boolean(row.missingDecision),
    workers: hasTasks ? reader.all(`
      SELECT task_id AS id FROM task_inputs WHERE seq=?
      UNION SELECT task_id AS id FROM task_rounds WHERE origin_seq=?
      UNION SELECT id FROM tasks WHERE origin_seq=?
      ORDER BY id LIMIT 12
    `, row.seq, row.seq, row.seq).map(({ id }) => id) : [],
  };
}

function attachFlowTopology(reader, entries) {
  const inboundEntries = entries.filter((entry) => entry.source === 'connector_events' && entry.seq != null);
  const inboundSeqs = inboundEntries.map((entry) => entry.seq);

  // Enrich silent reasons and coveredBy target seqs for causal canvas rendering.
  if (inboundSeqs.length) {
    if (reader.has('activities')) {
      const actCols = new Set(reader.all('PRAGMA table_info(activities)').map(({ name }) => name));
      if (actCols.has('inbound_seq') && actCols.has('summary')) {
        const silentRows = reader.all(`
          SELECT inbound_seq, summary
          FROM activities
          WHERE kind = 'delivery.silent' AND inbound_seq IN (${marks(inboundSeqs)}) AND summary IS NOT NULL AND summary != ''
          ORDER BY id DESC
        `, ...inboundSeqs);
        const reasonBySeq = new Map();
        for (const row of silentRows) {
          if (!reasonBySeq.has(row.inbound_seq)) reasonBySeq.set(row.inbound_seq, row.summary);
        }
        for (const entry of inboundEntries) {
          const reason = reasonBySeq.get(entry.seq);
          if (reason) entry.silentReason = reason;
        }
      }
    }
    const coveredEventIds = [...new Set(inboundEntries.map((e) => e.coveredBy).filter((v) => typeof v === 'string' && v.length > 0))];
    if (coveredEventIds.length && reader.has('connector_events')) {
      const targetRows = reader.all(`
        SELECT event_id, seq FROM connector_events WHERE event_id IN (${marks(coveredEventIds)})
      `, ...coveredEventIds);
      const seqByEventId = new Map(targetRows.map((r) => [r.event_id, r.seq]));
      for (const entry of inboundEntries) {
        if (entry.coveredBy && seqByEventId.has(entry.coveredBy)) {
          entry.coveredBySeq = seqByEventId.get(entry.coveredBy);
        }
      }
    }
  }

  const hasTasks = reader.has('tasks') && reader.has('task_inputs') && reader.has('task_rounds');
  if (!hasTasks) return {};

  const outboxIds = entries
    .filter((entry) => entry.source === 'outbox' && entry.id != null)
    .map((entry) => entry.id);

  // Batch inbound worker link semantics (create / reopen / route, role, round, handedBack).
  const linksBySeq = new Map();
  const referencedTaskIds = new Set();
  for (const entry of entries) {
    if (entry.source === 'connector_events' && Array.isArray(entry.workers)) {
      for (const id of entry.workers) referencedTaskIds.add(id);
    }
  }

  if (inboundSeqs.length) {
    const inputCols = new Set(reader.all('PRAGMA table_info(task_inputs)').map(({ name }) => name));
    const roundCol = inputCols.has('round') ? 'i.round' : '1';
    const handedCol = inputCols.has('handed_back_at_ms') ? 'i.handed_back_at_ms' : 'NULL';
    const seqMarks = marks(inboundSeqs);
    const linkRows = reader.all(`
      WITH pairs AS (
        SELECT seq, task_id, ${roundCol} AS round, role, ${handedCol} AS handed_back_at_ms, 1 AS prio
        FROM task_inputs i WHERE i.seq IN (${seqMarks})
        UNION ALL
        SELECT origin_seq AS seq, task_id, round, 'owner' AS role, NULL AS handed_back_at_ms, 2 AS prio
        FROM task_rounds WHERE origin_seq IN (${seqMarks})
        UNION ALL
        SELECT origin_seq AS seq, id AS task_id, 1 AS round, 'owner' AS role, NULL AS handed_back_at_ms, 3 AS prio
        FROM tasks WHERE origin_seq IN (${seqMarks})
      ),
      grouped AS (
        SELECT p.seq, p.task_id AS id, MIN(p.round) AS round,
          MAX(CASE WHEN p.role = 'owner' THEN 1 ELSE 0 END) AS hasOwner,
          MAX(CASE WHEN p.role = 'context' THEN 1 ELSE 0 END) AS hasContext,
          MAX(CASE WHEN p.handed_back_at_ms IS NOT NULL THEN 1 ELSE 0 END) AS handedBack
        FROM pairs p
        GROUP BY p.seq, p.task_id
      )
      SELECT g.seq, g.id, g.round, g.hasOwner, g.hasContext, g.handedBack,
        t.origin_seq AS taskOriginSeq,
        r.origin_seq AS roundOriginSeq
      FROM grouped g
      JOIN tasks t ON t.id = g.id
      LEFT JOIN task_rounds r ON r.task_id = g.id AND r.round = g.round
      ORDER BY g.seq, g.id
    `, ...inboundSeqs, ...inboundSeqs, ...inboundSeqs);

    for (const row of linkRows) {
      referencedTaskIds.add(row.id);
      const round = Number(row.round) || 1;
      const relation = row.taskOriginSeq === row.seq && round === 1
        ? 'create'
        : row.roundOriginSeq === row.seq && round > 1
          ? 'reopen'
          : 'route';
      const role = row.hasOwner ? 'owner' : row.hasContext ? 'context' : 'owner';
      if (!linksBySeq.has(row.seq)) linksBySeq.set(row.seq, []);
      linksBySeq.get(row.seq).push({
        id: row.id,
        relation,
        round,
        role,
        handedBack: Boolean(row.handedBack),
      });
    }
  }

  // Batch outbound task report deliveries (exact Worker -> Bot reply return edges).
  const reportsByOutbox = new Map();
  if (outboxIds.length && reader.has('task_reports') && reader.has('task_report_deliveries')) {
    const delivCols = new Set(reader.all('PRAGMA table_info(task_report_deliveries)').map(({ name }) => name));
    if (delivCols.has('outbox_id')) {
      const reportCols = new Set(reader.all('PRAGMA table_info(task_reports)').map(({ name }) => name));
      const reportRoundSql = reportCols.has('round') ? 'r.round' : '1';
      const reportRows = reader.all(`
        SELECT d.outbox_id AS outboxId, r.task_id AS id, ${reportRoundSql} AS round, r.state
        FROM task_report_deliveries d
        JOIN task_reports r ON r.id = d.report_id
        WHERE d.outbox_id IN (${marks(outboxIds)})
        ORDER BY r.id
      `, ...outboxIds);
      for (const row of reportRows) {
        referencedTaskIds.add(row.id);
        if (!reportsByOutbox.has(row.outboxId)) reportsByOutbox.set(row.outboxId, []);
        const list = reportsByOutbox.get(row.outboxId);
        if (!list.some((item) => item.id === row.id && item.round === (Number(row.round) || 1))) {
          list.push({
            id: row.id,
            round: Number(row.round) || 1,
            state: row.state || 'done',
          });
        }
      }
    }
  }

  for (const entry of entries) {
    if (entry.source === 'connector_events') {
      const links = linksBySeq.get(entry.seq);
      if (links?.length) entry.workerLinks = links;
    } else if (entry.source === 'outbox') {
      const reports = reportsByOutbox.get(entry.id);
      if (reports?.length) entry.reportTasks = reports;
    }
  }

  if (!referencedTaskIds.size) return {};

  const taskCols = new Set(reader.all('PRAGMA table_info(tasks)').map(({ name }) => name));
  const parentSql = taskCols.has('parent_id') ? 'parent_id' : 'NULL AS parent_id';
  const roundSql = taskCols.has('round') ? 'round' : '1 AS round';
  const modelSql = taskCols.has('model') ? 'model' : 'NULL AS model';
  const effortSql = taskCols.has('effort') ? 'effort' : 'NULL AS effort';
  const taskIds = [...referencedTaskIds];
  const taskRows = reader.all(`
    SELECT id, title, status, origin_seq, ${parentSql}, runtime, ${modelSql}, ${effortSql},
      requester_name, summary, draft, question, turns, ${roundSql}, created_at_ms, updated_at_ms, ended_at_ms
    FROM tasks
    WHERE id IN (${marks(taskIds)})
  `, ...taskIds);

  const roundCols = new Set(reader.all('PRAGMA table_info(task_rounds)').map(({ name }) => name));
  const roundOriginSql = roundCols.has('origin_seq') ? 'origin_seq' : 'NULL AS origin_seq';
  const roundRows = reader.all(`
    SELECT task_id, round, ${roundOriginSql}, opened_at_ms, ended_at_ms, outcome
    FROM task_rounds
    WHERE task_id IN (${marks(taskIds)})
    ORDER BY task_id, round
  `, ...taskIds);
  const roundSpansByTask = new Map();
  for (const r of roundRows) {
    if (!roundSpansByTask.has(r.task_id)) roundSpansByTask.set(r.task_id, []);
    roundSpansByTask.get(r.task_id).push({
      round: Number(r.round) || 1,
      originSeq: r.origin_seq ?? null,
      openedAt: r.opened_at_ms ?? null,
      endedAt: r.ended_at_ms ?? null,
      outcome: r.outcome ?? null,
    });
  }

  const tasks = {};
  for (const row of taskRows) {
    tasks[row.id] = {
      id: row.id,
      title: row.title,
      status: row.status,
      originSeq: row.origin_seq ?? null,
      parentId: row.parent_id ?? null,
      runtime: row.runtime ?? null,
      model: row.model || null,
      effort: row.effort || null,
      requester: row.requester_name ?? null,
      summary: field(row.summary || row.draft, 160)?.text ?? '',
      question: field(row.question, 160)?.text ?? '',
      turns: Number(row.turns) || 0,
      rounds: Number(row.round) || 1,
      roundSpans: roundSpansByTask.get(row.id) ?? [],
      createdAt: row.created_at_ms ?? null,
      updatedAt: row.updated_at_ms ?? null,
      endedAt: row.ended_at_ms ?? null,
    };
  }
  return tasks;
}

// A conversation view uses the connector's message timestamps. The case
// evidence still uses when Vika received or sent each record.
const FLOW_PAGE = 40;
export function readReviewFlow(agent, { connector, chat, thread, main, cursor }) {
  return withDatabase(agent, (reader) => {
    const root = thread ? reader.get(`
      SELECT COALESCE(NULLIF(thread_root_id,''),NULLIF(root_id,'')) AS id FROM connector_events
      WHERE chat_id=? AND +connector_instance=? AND thread_id=?
        AND COALESCE(NULLIF(thread_root_id,''),NULLIF(root_id,'')) IS NOT NULL
      ORDER BY seq LIMIT 1`, chat, connector, thread)?.id ?? null : null;
    const threadOfOutbox = `CASE
      WHEN json_valid(o.conv_key) THEN NULLIF(json_extract(o.conv_key, '$[4]'),'')
      ELSE NULLIF(linked.thread_id,'') END`;
    const inboundScope = thread ? 'AND (e.thread_id=? OR e.message_id=?)' : main ? "AND NULLIF(e.thread_id,'') IS NULL" : '';
    const outboundScope = thread ? `AND (${threadOfOutbox}=? OR o.remote_message_id=?)`
      : main ? `AND ${threadOfOutbox} IS NULL` : '';
    const page = reader.all(`
      WITH sent AS MATERIALIZED (
        SELECT o.id, o.remote_message_id, COALESCE(o.sent_at_ms,o.created_at_ms) AS at
        FROM outbox o LEFT JOIN connector_events linked ON linked.seq=o.inbound_seq
        WHERE o.chat_id=? AND +o.connector=? AND o.action IN ('message.reply','message.send')
          AND o.status IN ('SENT','UNCERTAIN') ${outboundScope}
      ), timeline AS (
        SELECT COALESCE(NULLIF(e.create_time_ms,0),e.received_at_ms) AS at, 0 AS direction, e.seq AS id
        FROM connector_events e WHERE e.chat_id=? AND +e.connector_instance=? AND e.kind='message.created' ${inboundScope}
          AND (e.message_id IS NULL OR e.message_id NOT IN (SELECT remote_message_id FROM sent WHERE remote_message_id IS NOT NULL))
        UNION ALL
        SELECT at,1,id FROM sent
      )
      SELECT at,direction,id FROM timeline WHERE at IS NOT NULL
        AND (? IS NULL OR (at,direction,id)<(?,?,?))
      ORDER BY at DESC,direction DESC,id DESC LIMIT ?
    `, chat, connector, ...(thread ? [thread,root] : []), chat, connector, ...(thread ? [thread,root] : []),
    cursor?.[0] ?? null, ...(cursor ?? [null,null,null]), FLOW_PAGE + 1);
    const rows = page.slice(0, FLOW_PAGE);
    const oldest = rows.at(-1);
    const inputIds = rows.filter(({ direction }) => direction === 0).map(({ id }) => id);
    const inputRows = inputIds.length
      ? attachBatchRouterInput(reader, reader.all(`${reviewSignalsDirect} WHERE e.seq IN (${marks(inputIds)})`, ...inputIds))
      : [];
    const inputs = new Map(inputRows.map((row) => [row.seq, row]));
    const names = oldest ? namesFromTurns(reader, chat, { connector, since: oldest.at - 60000, until: rows[0].at + 30 * 60000 }) : new Map();
    const entries = rows.reverse().map(({ at, direction, id }) => {
      if (direction === 1) {
        const row = reader.get('SELECT * FROM outbox WHERE id=?', id);
        const linked = row.inbound_seq == null ? null : reader.get('SELECT seq FROM connector_events WHERE seq=? AND connector_instance=? AND chat_id=? AND kind=\'message.created\'', row.inbound_seq, connector, chat);
        return { ...outbound(row), at, inboundSeq: linked?.seq ?? null };
      }
      const entry = reviewMessage(reader, inputs.get(id), 12000);
      return { ...entry, at, sender: entry.sender || names.get(entry.messageId) || null };
    });
    const tasks = attachFlowTopology(reader, entries);
    return { entries, tasks, next: page.length > FLOW_PAGE ? [oldest.at, oldest.direction, oldest.id].join(':') : null };
  });
}
