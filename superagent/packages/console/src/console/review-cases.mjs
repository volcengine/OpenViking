// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { toolName, toolOperation } from '../../console/tool-operation.js';
import { decisionTime, routingReceipt, toolSucceeded } from './decision-time.mjs';
import { namesFromTurns } from './chats.mjs';
import { ACTIVITY_METADATA_TEXT_LIMIT, isRouterInput } from '../../../daemon/src/activity.mjs';
import { redactSensitive } from '../../../daemon/src/logger.mjs';
import { marks, parseJson, withDatabase } from './instance.mjs';
import { inputMemoryMarkers, messageText, outboxText } from './text.mjs';
import { batchRows, matchesInput, numericMember } from './router-batch.mjs';
import { readTaskSession } from './tasks.mjs';

const CONTEXT_PAGE = 60;
const CONTEXT_TOOLS = new Set([
  'message_check', 'list_chats', 'list_chat_members', 'list_chat_messages', 'list_thread_messages', 'search_messages', 'chats', 'messages',
  'get_message_media', 'task_list', 'openviking_find', 'openviking_search', 'openviking_read',
  'read_openviking_session_context',
]);
const ACTION_TOOLS = new Set([
  'task', 'task_create', 'task_route', 'task_stop', 'task_handback', 'reply_message', 'send_message',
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
  const result = field(value, Infinity);
  if (clipped) result.clipped = true;
  return result;
}

function message(row, limit = 12000) {
  const event = parseJson(row.event_json, {});
  return {
    source: 'connector_events', seq: row.seq, chatType: row.chat_type, eventId: row.event_id, messageId: row.message_id,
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
    content: field(outboxText(parseJson(row.payload_json, {})), Infinity), error: field(row.last_error, 800),
  };
}

function activity(row) {
  const detail = parseJson(row.detail_json, {}) ?? {};
  return {
    source: 'activities', id: row.id, kind: row.kind, turnId: row.turn_id, inboundSeq: row.inbound_seq,
    at: row.occurred_at_ms, status: row.status, summary: field(row.summary, 1200),
    tool: toolName(detail.toolName) ?? '', toolId: detail.toolId ?? null,
    inboundSeqs: Array.isArray(detail.inboundSeqs) ? detail.inboundSeqs : [],
    ...(isRouterInput(row.kind) ? { memoryMarkers: inputMemoryMarkers(detail.input) } : {}),
    input: activityField(detail.input),
    output: activityField(detail.output), runtime: detail.runtime ?? null,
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
      source: 'task_inputs', id: input.id, seq: input.seq, role: input.role, content: field(input.text, Infinity),
      at: input.created_at_ms, seenAt: input.seen_at_ms,
      deliveredAt: input.delivered_at_ms, handedBackAt: input.handed_back_at_ms,
    })),
    reports: reader.all(`SELECT r.id, r.state, r.summary, r.draft, r.question, r.created_at_ms, r.relayed_at_ms,
        d.settled_at_ms, d.settled_by, d.outbox_id, o.status AS deliveryStatus, o.remote_message_id
      FROM task_reports r LEFT JOIN task_report_deliveries d ON d.report_id=r.id
      LEFT JOIN outbox o ON o.id=d.outbox_id WHERE r.task_id=? AND r.round=? ORDER BY r.id LIMIT 101`, r.id, r.round).map((report) => ({
      source: 'task_reports', id: report.id, state: report.state, at: report.created_at_ms,
      summary: field(report.summary), draft: field(report.draft, Infinity), question: field(report.question),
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
  const thread = scope.kind === 'thread';
  const chat = [scope.chatId, scope.connector];
  const before = phase === 'before';
  const comparison = before ? '<' : '>=';
  const order = before ? 'DESC' : 'ASC';
  // Only the first offset + page rows of each stream can enter the merged
  // page. Seek by receipt time, keeping direction and id as the tie breakers.
  // A sparse thread is cheaper to enumerate by membership, including its
  // root and replies linked to non-message events.
  const take = offset + CONTEXT_PAGE + 1;
  const members = thread ? `members AS MATERIALIZED (
    SELECT seq FROM ${reader.reviewPrefix}connector_events WHERE chat_id=? AND +connector_instance=? AND NULLIF(thread_id,'')=?
    UNION SELECT seq FROM ${reader.reviewPrefix}connector_events WHERE chat_id=? AND +connector_instance=? AND message_id=?
  ),` : '';
  const rows = reader.all(`
    WITH ${members} incoming AS (
      SELECT seq AS id, received_at_ms AS known_at FROM ${reader.reviewPrefix}connector_events
      WHERE ${thread ? 'seq IN (SELECT seq FROM members)' : 'chat_id=? AND +connector_instance=?'}
        AND kind='message.created' AND seq != ? AND received_at_ms ${comparison} ?
      ORDER BY received_at_ms ${order}, seq ${order} LIMIT ?
    ), outgoing AS (
      SELECT id, sent_at_ms AS known_at FROM ${reader.reviewPrefix}outbox
      WHERE ${thread ? `id IN (
        SELECT id FROM ${reader.reviewPrefix}outbox WHERE conv_key=?
        UNION ALL SELECT id FROM ${reader.reviewPrefix}outbox WHERE inbound_seq IN (SELECT seq FROM members)
      ) AND +chat_id=?` : 'chat_id=?'}
        AND +connector=? AND status='SENT' AND sent_at_ms IS NOT NULL
        AND action IN ('message.send','message.reply') AND sent_at_ms ${comparison} ?
      ORDER BY sent_at_ms ${order}, id ${order} LIMIT ?
    )
    SELECT 'in' AS dir, id, known_at FROM incoming
    UNION ALL SELECT 'out', id, known_at FROM outgoing
    ORDER BY known_at ${order},dir ${order},id ${order} LIMIT ? OFFSET ?`,
  ...(thread ? [...chat, scope.threadId, ...chat, scope.rootId] : chat), anchor.seq, cutoff, take,
  ...(thread ? [anchor.conv_key] : []), ...chat, cutoff, take, CONTEXT_PAGE + 1, offset);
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
  return toolSucceeded(result?.status) ? result : null;
}

function matchesRouting(call, target, anchor, events) {
  const args = parseJson(call.input?.text);
  if (!Array.isArray(args?.trigger_ids) || !args.trigger_ids.includes(anchor.event_id)) return false;
  const output = successfulReturn(call, events)?.output?.text;
  const receipt = routingReceipt(toolOperation(call.tool, args.action), args.task_id, output);
  return receipt?.id === target.id && receipt.relation === target.relation &&
    (receipt.round == null || receipt.round === target.round);
}

const promptKinds = "a.kind IN ('agent.turn_started','agent.steered')";

function readFromDatabase(reader, options) {
  const seq = options.seq ?? anchorForTask(reader, options.task, options.round);
  const anchor = seq == null ? null : reader.get('SELECT * FROM connector_events WHERE seq=?', seq);
  if (!anchor) return null;
  const scope = topicScope(anchor);
  const anchorMessage = message(anchor, Infinity);
  if (scope.source === 'lark' && anchor.message_type === 'reaction' && anchor.filter_reason === 'unsupported_message_type') {
    anchorMessage.reactionTargetSeq = anchor.parent_id ? reader.get(`
      SELECT seq FROM connector_events WHERE connector_instance=? AND message_id=? AND seq<?
        AND kind='message.created' AND sender_type='user' ORDER BY seq DESC LIMIT 1`,
      scope.connector, anchor.parent_id, seq)?.seq ?? null : null;
  }
  if (scope.source === 'lark' && scope.chatId && reader.has('chat_sources')) {
    scope.name = reader.get('SELECT name FROM chat_sources WHERE chat_id=?', scope.chatId)?.name ?? null;
  }
  const byInput = reader.activityIndex === 'activities' ? 'inbound_seq=?'
    : `id IN (SELECT id FROM ${reader.activityIndex} WHERE inbound_seq=?)`;
  const direct = reader.all(`SELECT * FROM activities WHERE ${byInput} ORDER BY occurred_at_ms,id LIMIT 301`, seq).map(activity);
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
  const { action, useToolTime, cutoff } = decisionTime(candidates, recordedAt, anchor.received_at_ms);
  const connectedTurn = action?.turnId ?? reader.get(`
    SELECT a.turn_id FROM activities a
    WHERE ${promptKinds} AND a.turn_id IS NOT NULL AND a.occurred_at_ms <= ?
      AND ${matchesInput(reader)}
    ORDER BY a.occurred_at_ms DESC, a.id DESC LIMIT 1`, cutoff, seq, seq)?.turn_id ?? null;
  const directById = new Map(direct.map((event) => [event.id, event]));
  const turnRows = connectedTurn
    ? reader.all('SELECT * FROM activities WHERE turn_id=? AND occurred_at_ms<=? ORDER BY occurred_at_ms DESC,id DESC LIMIT 301', connectedTurn, cutoff).map(activity)
    : [];
  for (const event of turnRows) directById.set(event.id, event);
  const evidence = [...directById.values()].sort(EVENT_ORDER);
  const before = (event) => event.at < cutoff || Boolean(useToolTime && event.at === cutoff && event.id < action.id);
  const observed = evidence.filter((event) => before(event) &&
    ((isRouterInput(event.kind) && event.input?.text)
      || (connectedTurn && event.turnId === connectedTurn && CONTEXT_TOOLS.has(event.tool) &&
        ['agent.tool','agent.tool_completed'].includes(event.kind) && event.output?.text)));
  const attached = evidence.filter((event) => event.kind === 'memory.attached' && before(event));
  const sideEffects = reader.all('SELECT * FROM outbox WHERE inbound_seq=? ORDER BY id LIMIT 101', seq).map(outbound);
  const disposition = target?.relation ?? decision?.outcome ?? 'unsettled';
  const timestampSource = useToolTime ? 'tool_call' : recordedAt == null ? 'ingress' : target ? 'task_link' : 'ledger';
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
      runtimeInputExcerpt: observed.some((event) => isRouterInput(event.kind)),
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

// Both the directory preview and the message flow use provider time. An
// outgoing echo hides an inbound with the same id only within this scope.
// Seek thread members and the root separately so a single busy chat isn't
// rescanned once per topic. Older outbox rows can lack a conversation key.
function reviewTimeline(reader, { chat, connector, thread, main }, schema, limit, cursor = null) {
  const { hasOutbox, hasOutboxConvKey, hasOutboxInboundSeq, rootSql } = schema;
  const root = thread && rootSql ? reader.get(`
    SELECT ${rootSql} AS id FROM ${reader.reviewPrefix}connector_events
    WHERE chat_id=? AND +connector_instance=? AND NULLIF(thread_id,'')=? AND ${rootSql} IS NOT NULL
    ORDER BY seq LIMIT 1`, chat, connector, thread)?.id ?? null : null;
  // Reuse the remote ID index for each echo check. The newer topic
  // indexes let us seek each part of the outbound stream separately.
  // On older schemas materialize the sent IDs once to avoid a nested scan.
  const stream = hasOutbox && hasOutboxConvKey && hasOutboxInboundSeq
    && reader.hasIndex('outbox_chat_thread') && reader.hasIndex('outbox_remote_message');
  const fallback = hasOutboxInboundSeq ? "NULLIF(linked.thread_id,'')" : 'NULL';
  const keyedTopic = "CASE WHEN json_valid(o.conv_key) THEN NULLIF(json_extract(o.conv_key,'$[4]'),'') END";
  const topic = hasOutboxConvKey
    ? `CASE WHEN json_valid(o.conv_key) THEN NULLIF(json_extract(o.conv_key,'$[4]'),'') ELSE ${fallback} END`
    : fallback;
  const join = hasOutboxInboundSeq && (thread || main) ? `LEFT JOIN ${reader.reviewPrefix}connector_events linked ON linked.seq=o.inbound_seq` : '';
  const posted = `o.chat_id=$chat AND +o.connector=$connector AND o.action IN ('message.reply','message.send')
    AND o.status IN ('SENT','UNCERTAIN')
    ${thread ? `AND (${topic}=$thread OR o.remote_message_id=$root)` : main ? `AND ${topic} IS NULL` : ''}`;
  const sent = hasOutbox && !stream ? `WITH sent AS MATERIALIZED (
    SELECT o.id, o.remote_message_id, COALESCE(o.sent_at_ms,o.created_at_ms) AS at
    FROM ${reader.reviewPrefix}outbox o ${join} WHERE ${posted}
  )` : '';
  const echo = stream
    ? `AND NOT EXISTS (SELECT 1 FROM ${reader.reviewPrefix}outbox o INDEXED BY outbox_remote_message ${join}
        WHERE o.remote_message_id=e.message_id AND ${posted})`
    : 'AND (e.message_id IS NULL OR e.message_id NOT IN (SELECT remote_message_id FROM sent WHERE remote_message_id IS NOT NULL))';
  const incoming = (where) => `SELECT COALESCE(NULLIF(e.create_time_ms,0),e.received_at_ms) AS at, 0 AS direction, e.seq AS id
    FROM ${reader.reviewPrefix}connector_events e WHERE ${where} AND +e.connector_instance=$connector AND e.kind='message.created'
    ${hasOutbox ? echo : ''}`;
  // Use the thread, remote ID or linked input index in each branch
  // instead of the less selective status index.
  const outgoing = (where) => `SELECT COALESCE(o.sent_at_ms,o.created_at_ms) AS at, 1 AS direction, o.id
    FROM ${reader.reviewPrefix}outbox o WHERE ${where} AND +o.connector=$connector
      AND o.action IN ('message.reply','message.send') AND +o.status IN ('SENT','UNCERTAIN')`;
  const scope = thread ? "AND NULLIF(e.thread_id,'')=$thread" : main ? "AND NULLIF(e.thread_id,'') IS NULL" : '';
  const parts = [incoming(`e.chat_id=$chat ${scope}`)];
  if (thread) parts.push(incoming('e.message_id=$root AND +e.chat_id=$chat AND e.thread_id IS NOT $thread'));
  if (hasOutbox && !stream) {
    parts.push('SELECT at,1 AS direction,id FROM sent WHERE 1');
  } else if (hasOutbox && thread) {
    parts.push(outgoing(`o.chat_id=$chat AND ${keyedTopic}=$thread`));
    parts.push(outgoing(`o.remote_message_id=$root AND +o.chat_id=$chat AND ${keyedTopic} IS NOT $thread`));
    parts.push(outgoing(`o.chat_id=$chat AND json_valid(o.conv_key) IS NOT 1
      AND o.inbound_seq IN (SELECT seq FROM ${reader.reviewPrefix}connector_events WHERE NULLIF(thread_id,'')=$thread)
      AND (o.remote_message_id IS NULL OR o.remote_message_id IS NOT $root)`));
  } else if (hasOutbox) {
    parts.push(`SELECT COALESCE(o.sent_at_ms,o.created_at_ms) AS at,1 AS direction,o.id
      FROM ${reader.reviewPrefix}outbox o ${join} WHERE ${posted}`);
  }
  // Apply the cursor to every disjoint stream before limiting. At most
  // five small pages remain, including a root that is its own reply.
  const page = parts.map(part => `SELECT * FROM (${part} AND at IS NOT NULL
    ${cursor ? 'AND (at,direction,id)<($at,$direction,$id)' : ''}
    ORDER BY at DESC, id DESC LIMIT $limit)`).join(' UNION ALL ');
  const rows = reader.all(`${sent} ${page}`, {
    $chat: chat, $connector: connector, $limit: limit,
    ...(thread ? { $thread: thread, $root: root } : {}),
    ...(cursor ? { $at: cursor[0], $direction: cursor[1], $id: cursor[2] } : {}),
  });
  return rows.sort((a, b) => b.at - a.at || b.direction - a.direction || b.id - a.id).slice(0, limit);
}

function latestScopeEntry(reader, scope, latestInbound, schema) {
  const [winner] = reviewTimeline(reader, { ...scope, main: !scope.thread }, schema, 1);
  if (winner?.direction === 1) {
    const row = reader.get('SELECT payload_json FROM outbox WHERE id=?', winner.id);
    const reply = outboxText(parseJson(row?.payload_json, {})).replace(/\s+/g, ' ').trim();
    const fallback = latestInbound ? messageText(latestInbound).replace(/\s+/g, ' ').trim() : '';
    return { at: winner.at, preview: field(reply || fallback, 72)?.text ?? null };
  }
  const row = winner && winner.id !== scope.seq
    ? reader.get('SELECT content, mentions_json, message_type FROM connector_events WHERE seq=?', winner.id)
    : latestInbound;
  return {
    at: winner?.at ?? (latestInbound?.create_time_ms || latestInbound?.received_at_ms || null),
    preview: row ? (field(messageText(row).replace(/\s+/g, ' ').trim(), 72)?.text ?? null) : null,
  };
}

// Seek the newest row of each (instance, source) in catalog order. The
// chooser needs MAX(source) and MAX(seq) per instance, not all its messages.
function reviewConnectors(reader, events, indexed) {
  const where = "kind='message.created' AND chat_id IS NOT NULL AND chat_id!=''";
  const next = `SELECT seq FROM ${events} WHERE ${where}`;
  const order = 'ORDER BY json_array(connector_instance, source), seq DESC LIMIT 1';
  return reader.all(indexed ? `
    WITH RECURSIVE heads(seq) AS (
      SELECT (${next} ${order})
      UNION ALL
      SELECT (${next} AND json_array(connector_instance,source)>json_array(e.connector_instance,e.source) ${order})
      FROM heads h CROSS JOIN ${events} e ON e.seq=h.seq
    )
    SELECT connector_instance AS connector, MAX(source) AS source
    FROM heads h CROSS JOIN ${events} e ON e.seq=h.seq
    GROUP BY connector_instance ORDER BY MAX(e.seq) DESC` : `
    SELECT connector_instance AS connector, MAX(source) AS source
    FROM ${events} WHERE ${where}
    GROUP BY connector_instance ORDER BY MAX(seq) DESC`);
}

const REVIEW_PAGE = 30;

// IM first: find a conversation or topic, then choose any observed input. A
// held or filtered input is still visible even when it never reached Router.
export function readReviewInbox(agent, { before = null, connector = null, chat = null, thread = null } = {}) {
  return withDatabase(agent, (reader) => {
    reader.db.exec('BEGIN'); // One snapshot for page selection and the subsequent row lookups.
    const events = reader.reviewPrefix + 'connector_events';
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
      // The cursor is the most recent arrival in a scope. Check that no
      // newer arrival exists even beyond the cursor, or a long thread would
      // appear on multiple pages. Older exports lack a scope index.
      const indexed = reader.hasIndex('connector_events_catalog');
      const scopeRows = `FROM ${events} n
        WHERE n.kind='message.created' AND n.chat_id IS NOT NULL AND n.chat_id!=''
          AND n.connector_instance=e.connector_instance AND n.chat_id=e.chat_id
          AND NULLIF(n.thread_id,'') IS NULLIF(e.thread_id,'')`;
      const rows = indexed ? reader.all(`
        SELECT e.source, e.connector_instance AS connector, e.chat_id AS chat, NULLIF(e.thread_id,'') AS thread,
          e.chat_type AS chatType, ${chatName} AS name, e.seq,
          (SELECT MIN(n.seq) ${scopeRows}) AS firstSeq,
          (SELECT COUNT(*) ${scopeRows}) AS count
        FROM ${events} e
        WHERE e.seq<COALESCE(?,9223372036854775807) AND e.kind='message.created'
          AND e.chat_id IS NOT NULL AND e.chat_id!='' AND (? IS NULL OR e.connector_instance=?)
          AND NOT EXISTS (SELECT 1 ${scopeRows} AND n.seq>e.seq)
        ORDER BY e.seq DESC LIMIT ?
      `, before, connector, connector, REVIEW_PAGE + 1)
        : reader.all(`
        SELECT e.source, e.connector_instance AS connector, e.chat_id AS chat, NULLIF(e.thread_id,'') AS thread,
          e.chat_type AS chatType, ${chatName} AS name, MAX(e.seq) AS seq, MIN(e.seq) AS firstSeq, COUNT(*) AS count
        FROM ${events} e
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
        const latestInbound = reader.get(`SELECT content, mentions_json, message_type, create_time_ms, received_at_ms
          ${eventCols.has('event_json') ? ', event_json' : ''}
          FROM connector_events WHERE seq=?`, scope.seq);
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
      const connectors = reviewConnectors(reader, events, indexed);
      return { scopes, nextBefore, connectors };
    }
    const rows = reader.all(`${reviewSignalsDirect(reader)}
      WHERE e.seq IN (
        SELECT seq FROM ${events} WHERE kind='message.created' AND chat_id=? AND +connector_instance=?
          AND NULLIF(thread_id,'') IS ? AND seq<COALESCE(?,9223372036854775807)
        ORDER BY seq DESC LIMIT ?
      ) ORDER BY e.seq DESC
    `, chat, connector, thread, before, REVIEW_PAGE + 1);
    const pageRows = attachBatchRouterInput(reader, rows.slice(0, REVIEW_PAGE));
    const entries = pageRows.map((row) => reviewMessage(reader, row, 360));
    return { entries, nextBefore: rows.length > REVIEW_PAGE ? entries.at(-1).seq : null };
  });
}

const reviewSignalsDirect = (reader) => `SELECT e.*, d.outcome AS ledger, d.covered_by AS coveredBy,
        EXISTS(SELECT 1 FROM ${reader.activityIndex} a WHERE a.inbound_seq=e.seq AND ${promptKinds}) AS routerInput,
        EXISTS(SELECT 1 FROM ${reader.activityIndex} a WHERE a.inbound_seq=e.seq AND +a.kind='agent.decision_missing') AS missingDecision
      FROM connector_events e LEFT JOIN decisions d ON d.connector_instance=e.connector_instance AND d.event_id=e.event_id`;

// Only scan batched `inboundSeqs` in `activities.detail_json` for rows that had
// no direct `inbound_seq` match, avoiding a full JSON scan on single-message pages.
function attachBatchRouterInput(reader, rows) {
  const unresolved = rows.filter((row) => !row.routerInput).map((row) => row.seq);
  if (!unresolved.length) return rows;
  const batched = new Set(reader.all(reader.has('activity_batch_members') ? `
    SELECT DISTINCT b.inbound_seq AS seq FROM activity_batch_members b
    CROSS JOIN ${reader.activityIndex} a ON a.id = b.activity_id
    WHERE b.inbound_seq IN (${marks(unresolved)}) AND ${promptKinds}
  ` : `
    SELECT DISTINCT CAST(m.value AS INTEGER) AS seq
    FROM activities a, ${batchRows} m
    WHERE ${promptKinds} AND ${numericMember} AND m.value IN (${marks(unresolved)})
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

// A conversation view uses the connector's message timestamps. The case
// evidence still uses when Vika received or sent each record.
const FLOW_PAGE = 40;
export function readReviewFlow(agent, { connector, chat, thread, main, cursor }) {
  return withDatabase(agent, (reader) => {
    reader.db.exec('BEGIN'); // One snapshot for page selection and the subsequent row lookups.
    const page = reviewTimeline(reader, { chat, connector, thread, main }, {
      hasOutbox: true, hasOutboxConvKey: true, hasOutboxInboundSeq: true,
      rootSql: "COALESCE(NULLIF(thread_root_id,''),NULLIF(root_id,''))",
    }, FLOW_PAGE + 1, cursor);
    const rows = page.slice(0, FLOW_PAGE);
    const oldest = rows.at(-1);
    const inputIds = rows.filter(({ direction }) => direction === 0).map(({ id }) => id);
    const inputRows = inputIds.length
      ? attachBatchRouterInput(reader, reader.all(`${reviewSignalsDirect(reader)} WHERE e.seq IN (${marks(inputIds)})`, ...inputIds))
      : [];
    const inputs = new Map(inputRows.map((row) => [row.seq, row]));
    const newest = rows[0];
    let names;
    const entries = rows.reverse().map(({ at, direction, id }) => {
      if (direction === 1) {
        const row = reader.get('SELECT * FROM outbox WHERE id=?', id);
        const linked = row.inbound_seq == null ? null : reader.get('SELECT seq FROM connector_events WHERE seq=? AND connector_instance=? AND chat_id=? AND kind=\'message.created\'', row.inbound_seq, connector, chat);
        return { ...outbound(row), at, inboundSeq: linked?.seq ?? null };
      }
      const entry = reviewMessage(reader, inputs.get(id), 12000);
      if (!entry.sender && entry.messageId) {
        names ??= namesFromTurns(reader, chat, { connector, since: oldest.at - 60000, until: newest.at + 30 * 60000 });
      }
      return { ...entry, at, sender: entry.sender || names?.get(entry.messageId) || null };
    });
    return { entries, next: page.length > FLOW_PAGE ? [oldest.at, oldest.direction, oldest.id].join(':') : null };
  });
}
