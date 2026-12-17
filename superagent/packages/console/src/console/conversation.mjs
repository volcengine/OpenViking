// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Router conversation: one entry per inbound message the router took up, with
// what it answered and how the turn went.

import { clip, marks, parseJson, withDatabase } from './instance.mjs';
import { contextEstimate, currentEpochOf, routerSettings } from './status.mjs';
import { outboxText, withMentions } from './text.mjs';

const DELIVERY_STATES = {
  'delivery.sent': 'sent',
  'delivery.queued': 'queued',
  'delivery.uncertain': 'uncertain',
  'delivery.blocked': 'blocked',
  'delivery.failed': 'failed',
  'delivery.silent': 'silent',
};

const TURN_KINDS = new Set(['agent.turn_started', 'agent.steered', 'agent.turn_completed', 'inbox.delivered']);
// How far past the page's last message a turn that took it up can be keyed:
// a turn row carries the batch's last seq.
const BATCH_SEQ_SLACK = 200;

// The seqs an activity row is about. A turn that took up a batch is keyed by
// the batch's last seq and names all of them in inboundSeqs.
function rowSeqs(row, detail) {
  if (TURN_KINDS.has(row.kind) && Array.isArray(detail.inboundSeqs) && detail.inboundSeqs.length) {
    return detail.inboundSeqs.map(Number).filter(Number.isFinite);
  }
  return row.inbound_seq == null ? [] : [row.inbound_seq];
}

// Router conversation: one entry per inbound message the router took up, newest
// last, with what it answered and how the turn went. `before` pages back by
// the activity id of the oldest message on the page.
export function readConversation(agent, { before = null, limit = 30 } = {}) {
  return withDatabase(agent, (reader) => {
    const router = routerSettings(reader);
    const messages = reader.all(`
      SELECT a.id, a.inbound_seq, a.occurred_at_ms, a.source_type, a.source_name, a.summary,
             a.source_ref, e.event_id, e.chat_id, e.content, e.source, e.message_type, e.sender_type, e.sender_id, e.message_id, e.mentions_json
      FROM activities a LEFT JOIN connector_events e ON e.seq = a.inbound_seq
      WHERE a.kind = 'message.received' ${before ? 'AND a.id < ?' : ''}
      ORDER BY a.id DESC LIMIT ?`, ...(before ? [before, limit + 1] : [limit + 1]));
    const more = messages.length > limit;
    const page = messages.slice(0, limit).reverse();
    const seqs = page.map((row) => row.inbound_seq).filter((seq) => seq != null);
    const wanted = new Set(seqs);
    const minSeq = seqs.length ? Math.min(...seqs) : 0;
    const maxSeq = seqs.length ? Math.max(...seqs) : 0;
    const related = seqs.length ? reader.all(`
      SELECT id, kind, title, summary, status, outbox_id, detail_json, occurred_at_ms, inbound_seq
      FROM activities WHERE inbound_seq BETWEEN ? AND ? AND kind != 'message.received'
      ORDER BY id`, minSeq, maxSeq + BATCH_SEQ_SLACK) : [];
    const outboxIds = related.map((row) => row.outbox_id).filter((id) => id != null);
    const outboxCols = reader.has('outbox')
      ? new Set(reader.all('PRAGMA table_info(outbox)').map(({ name }) => name))
      : new Set();
    const outboxChatSql = outboxCols.has('chat_id') ? 'chat_id' : 'NULL AS chat_id';
    const outbox = new Map(outboxIds.length
      ? reader.all(`SELECT id, action, ${outboxChatSql}, payload_json FROM outbox WHERE id IN (${marks(outboxIds)})`, ...outboxIds)
        .map((row) => [row.id, row])
      : []);
    const senders = senderNames(reader, page);
    const details = new Map(related.map((row) => [row.id, parseJson(row.detail_json, {})]));
    const { linksBySeq, reportsByOutbox, taskMetaById, chatNames } = readConversationTopology(reader, seqs, outboxIds, outbox, related, details);
    const taskIds = [...new Set([
      ...related.filter((row) => row.kind === 'task.created' || row.kind === 'task.reopened')
        .map((row) => details.get(row.id).task).filter((id) => typeof id === 'string'),
      ...Object.keys(taskMetaById),
    ])];
    const tasks = new Map(taskIds.length && reader.has('tasks')
      ? reader.all(`SELECT id, title, status, runtime FROM tasks WHERE id IN (${marks(taskIds)})`, ...taskIds).map((row) => [row.id, row])
      : []);
    // Every row under each seq it is about; the first turn that took a seq up
    // names the batch it came in with.
    const bySeq = new Map();
    const batchOf = new Map();
    for (const row of related) {
      const covered = rowSeqs(row, details.get(row.id)).filter((seq) => wanted.has(seq));
      for (const seq of covered) {
        if (!bySeq.has(seq)) bySeq.set(seq, []);
        bySeq.get(seq).push(row);
        if (TURN_KINDS.has(row.kind) && row.kind !== 'agent.turn_completed' && !batchOf.has(seq)) {
          const batch = rowSeqs(row, details.get(row.id));
          if (batch.length > 1) batchOf.set(seq, `seq:${Math.max(...batch)}`);
        }
      }
    }
    // The decision each message ended with, and the one that settled it when a
    // decision on a newer message covered it.
    const decisions = new Map(reader.all(`
      SELECT d.seq, d.outcome, d.decided_at_ms, d.covered_by, c.seq AS covered_by_seq
      FROM decisions d LEFT JOIN connector_events c ON c.event_id = d.covered_by
      WHERE d.seq IN (${marks(seqs)})`, ...seqs).map((row) => [row.seq, row]));
    const queued = new Set(reader.has('inbox_pending')
      ? reader.all(`SELECT seq FROM inbox_pending WHERE seq IN (${marks(seqs)})`, ...seqs).map((row) => row.seq) : []);
    const epochs = new Map(reader.all(`
      SELECT inbound_seq, MIN(epoch) AS epoch FROM cognition_journal
      WHERE kind = 'inbound' AND inbound_seq IN (${marks(seqs)}) GROUP BY inbound_seq`, ...seqs)
      .map((row) => [row.inbound_seq, row.epoch]));

    let lastEpoch = null;
    const rounds = page.map((message) => {
      const rows = bySeq.get(message.inbound_seq) ?? [];
      const replies = [];
      const steps = [];
      let durationMs = 0;
      let tools = 0;
      let runtime = null;
      let started = false;
      let completed = false;
      const handed = [];
      for (const row of rows) {
        const detail = details.get(row.id);
        if (DELIVERY_STATES[row.kind]) {
          const box = row.outbox_id != null ? outbox.get(row.outbox_id) : null;
          if (row.kind === 'delivery.queued' && replies.some((reply) => reply.outboxId === row.outbox_id)) continue;
          const existing = row.outbox_id != null ? replies.find((reply) => reply.outboxId === row.outbox_id) : null;
          const action = box?.action ?? detail.action ?? null;
          const payload = parseJson(box?.payload_json ?? '', {});
          const targetChatId = box?.chat_id ?? null;
          const isCrossChat = Boolean(
            action === 'notify_owner'
            || (targetChatId && message.chat_id && targetChatId !== message.chat_id),
          );
          const reportTasks = row.outbox_id != null ? (reportsByOutbox.get(row.outbox_id) ?? []) : [];
          const entry = {
            outboxId: row.outbox_id,
            state: DELIVERY_STATES[row.kind],
            action,
            chatId: targetChatId,
            ...(isCrossChat ? {
              crossChat: {
                chatId: targetChatId,
                name: (targetChatId && chatNames.get(targetChatId)) || null,
                notifyOwner: action === 'notify_owner',
              },
            } : {}),
            ...(reportTasks.length ? { reportTasks } : {}),
            text: action === 'message.react' ? '' : clip(outboxText(payload) || (row.kind === 'delivery.silent' ? '' : row.summary)),
            reaction: action === 'message.react' ? String(payload?.emoji_type ?? row.summary ?? '').replace(/^\[reaction |\]$/g, '') : null,
            reason: row.kind === 'delivery.silent' ? row.summary : null,
            at: row.occurred_at_ms,
          };
          if (existing) Object.assign(existing, entry);
          else replies.push(entry);
        } else if (row.kind === 'agent.tool_called') {
          tools += 1;
          steps.push({ kind: 'tool', label: String(detail.toolName || row.summary || '').replace(/^mcp__.+?__/, ''), at: row.occurred_at_ms });
        } else if (row.kind === 'agent.turn_completed') {
          durationMs += Number(detail.durationMs) || 0;
          runtime = detail.runtime ?? runtime;
          completed = true;
        } else if (TURN_KINDS.has(row.kind)) {
          runtime = detail.runtime ?? runtime;
          started = true;
        } else if (row.kind.startsWith('task.')) {
          if ((row.kind === 'task.created' || row.kind === 'task.reopened') && tasks.has(detail.task)
            && !handed.some((task) => task.id === detail.task)) {
            const task = tasks.get(detail.task);
            handed.push({ id: task.id, title: task.title, status: task.status, runtime: task.runtime, reopened: row.kind === 'task.reopened' });
          }
          steps.push({ kind: 'task', label: `${row.title} ${row.summary}`.trim(), at: row.occurred_at_ms });
        }
      }
      const workerLinks = linksBySeq.get(message.inbound_seq) ?? [];
      for (const link of workerLinks) {
        if (tasks.has(link.id) && !handed.some((task) => task.id === link.id)) {
          const task = tasks.get(link.id);
          handed.push({ id: task.id, title: task.title, status: task.status, runtime: task.runtime, reopened: link.relation === 'reopen' });
        }
      }
      const decided = decisions.get(message.inbound_seq) ?? null;
      const said = replies.filter((reply) => !reply.reaction && reply.state !== 'silent');
      const missing = decided?.outcome === 'missing'
        || (replies.length === 0 && rows.some((row) => row.kind === 'agent.decision_missing'));
      const isQueued = queued.has(message.inbound_seq) && !decided && !replies.length;
      const decision = handed.length ? 'task'
        : said.length ? 'reply'
          : replies.some((reply) => reply.state === 'silent') || decided?.outcome === 'silent' ? 'silent'
            : missing ? 'missing'
              : replies.length ? 'reaction'
                : decided?.outcome === 'delivered' ? (decided.covered_by ? 'covered' : 'recorded')
                  : isQueued ? 'queued'
                    : completed ? 'unrecorded'
                      : 'processing';
      const epoch = epochs.get(message.inbound_seq) ?? lastEpoch;
      lastEpoch = epoch;
      const coveredBy = decided?.covered_by_seq ?? null;
      return {
        id: message.id,
        seq: message.inbound_seq,
        eventId: message.event_id ?? null,
        at: message.occurred_at_ms,
        chat: message.source_ref ?? message.source_type ?? '',
        chatId: message.chat_id ?? null,
        source: message.source ?? null,
        sourceType: message.source_type ?? null,
        sourceName: message.source_name ?? null,
        sender: senders.get(message.message_id) ?? (message.sender_type === 'app' ? 'Bot' : null),
        decision,
        outcome: decided?.outcome ?? null,
        decidedAt: decided?.decided_at_ms ?? null,
        // Messages one decision settled share a group: the decision that
        // covered them, else the turn that took them up together.
        group: coveredBy != null ? `seq:${coveredBy}` : batchOf.get(message.inbound_seq) ?? null,
        epoch,
        tasks: handed,
        ...(workerLinks.length ? { workerLinks } : {}),
        started,
        text: clip(withMentions(message.content || message.summary, message.mentions_json)),
        messageType: message.message_type,
        replies,
        steps: steps.slice(0, 40),
        tools,
        durationMs: durationMs || null,
        runtime,
        missing,
      };
    });
    // A covering decision names the newer message: the rows it covered join
    // that message's group.
    const covering = new Set(rounds.map((round) => round.group).filter((group) => group?.startsWith('seq:')));
    for (const round of rounds) {
      if (covering.has(`seq:${round.seq}`) && !round.group) round.group = `seq:${round.seq}`;
    }
    const context = contextEstimate(reader);
    const currentEpoch = currentEpochOf(reader, router);
    return {
      rounds,
      tasks: taskMetaById,
      nextBefore: more && page.length ? page[0].id : null,
      router,
      currentEpoch,
      context: context && (context.epoch == null || currentEpoch == null || context.epoch === currentEpoch) ? context : null,
    };
  });
}

function readConversationTopology(reader, seqs, outboxIds, outboxMap, related, details) {
  const linksBySeq = new Map();
  const reportsByOutbox = new Map();
  const referencedTaskIds = new Set();
  const chatNames = new Map();

  for (const row of related) {
    if (row.kind === 'task.created' || row.kind === 'task.reopened') {
      const id = details.get(row.id)?.task;
      if (typeof id === 'string') referencedTaskIds.add(id);
    }
  }

  const outboxChats = [...new Set([...outboxMap.values()].map((b) => b.chat_id).filter(Boolean))];
  if (outboxChats.length && reader.has('chat_sources')) {
    for (const row of reader.all(`SELECT chat_id, name FROM chat_sources WHERE chat_id IN (${marks(outboxChats)})`, ...outboxChats)) {
      if (row.name) chatNames.set(row.chat_id, row.name);
    }
  }

  const hasTasks = reader.has('tasks') && reader.has('task_inputs') && reader.has('task_rounds');
  if (!hasTasks) {
    return { linksBySeq, reportsByOutbox, taskMetaById: {}, chatNames };
  }

  const taskCols = new Set(reader.all('PRAGMA table_info(tasks)').map(({ name }) => name));
  const inputCols = new Set(reader.all('PRAGMA table_info(task_inputs)').map(({ name }) => name));
  const roundCols = new Set(reader.all('PRAGMA table_info(task_rounds)').map(({ name }) => name));

  if (seqs.length) {
    const seqMarks = marks(seqs);
    const pairSelects = [];
    const pairParams = [];
    if (inputCols.has('seq')) {
      const roundCol = inputCols.has('round') ? 'i.round' : '1';
      const handedCol = inputCols.has('handed_back_at_ms') ? 'i.handed_back_at_ms' : 'NULL';
      pairSelects.push(`SELECT seq, task_id, ${roundCol} AS round, role, ${handedCol} AS handed_back_at_ms FROM task_inputs i WHERE i.seq IN (${seqMarks})`);
      pairParams.push(...seqs);
    }
    if (roundCols.has('origin_seq')) {
      pairSelects.push(`SELECT origin_seq AS seq, task_id, round, 'owner' AS role, NULL AS handed_back_at_ms FROM task_rounds WHERE origin_seq IN (${seqMarks})`);
      pairParams.push(...seqs);
    }
    if (taskCols.has('origin_seq')) {
      pairSelects.push(`SELECT origin_seq AS seq, id AS task_id, 1 AS round, 'owner' AS role, NULL AS handed_back_at_ms FROM tasks WHERE origin_seq IN (${seqMarks})`);
      pairParams.push(...seqs);
    }

    if (pairSelects.length) {
      const taskOriginSql = taskCols.has('origin_seq') ? 't.origin_seq' : 'NULL';
      const roundOriginSql = roundCols.has('origin_seq') ? 'r.origin_seq' : 'NULL';
      const linkRows = reader.all(`
        WITH pairs AS (
          ${pairSelects.join('\n          UNION ALL\n          ')}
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
          ${taskOriginSql} AS taskOriginSeq,
          ${roundOriginSql} AS roundOriginSeq
        FROM grouped g
        JOIN tasks t ON t.id = g.id
        LEFT JOIN task_rounds r ON r.task_id = g.id AND r.round = g.round
        ORDER BY g.seq, g.id
      `, ...pairParams);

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
  }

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

  const taskMetaById = {};
  if (referencedTaskIds.size) {
    const originSql = taskCols.has('origin_seq') ? 'origin_seq' : 'NULL AS origin_seq';
    const parentSql = taskCols.has('parent_id') ? 'parent_id' : 'NULL AS parent_id';
    const roundSql = taskCols.has('round') ? 'round' : '1 AS round';
    const modelSql = taskCols.has('model') ? 'model' : 'NULL AS model';
    const effortSql = taskCols.has('effort') ? 'effort' : 'NULL AS effort';
    const ids = [...referencedTaskIds];
    const rows = reader.all(`
      SELECT id, title, status, ${originSql}, ${parentSql}, runtime, ${modelSql}, ${effortSql},
        requester_name, summary, draft, question, turns, ${roundSql}, created_at_ms, updated_at_ms, ended_at_ms
      FROM tasks WHERE id IN (${marks(ids)})
    `, ...ids);
    const roundOriginSelect = roundCols.has('origin_seq') ? 'origin_seq' : 'NULL AS origin_seq';
    const roundRows = reader.all(`
      SELECT task_id, round, ${roundOriginSelect}, opened_at_ms, ended_at_ms, outcome
      FROM task_rounds
      WHERE task_id IN (${marks(ids)})
      ORDER BY task_id, round
    `, ...ids);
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
    for (const row of rows) {
      taskMetaById[row.id] = {
        id: row.id,
        title: row.title,
        status: row.status,
        originSeq: row.origin_seq ?? null,
        parentId: row.parent_id ?? null,
        runtime: row.runtime ?? null,
        model: row.model || null,
        effort: row.effort || null,
        requester: row.requester_name ?? null,
        summary: clip(row.summary || row.draft, 160),
        question: clip(row.question, 160),
        turns: Number(row.turns) || 0,
        rounds: Number(row.round) || 1,
        roundSpans: roundSpansByTask.get(row.id) ?? [],
        createdAt: row.created_at_ms ?? null,
        updatedAt: row.updated_at_ms ?? null,
        endedAt: row.ended_at_ms ?? null,
      };
    }
  }

  return { linksBySeq, reportsByOutbox, taskMetaById, chatNames };
}

// Who sent each message, as the router was told: its input lines carry
// `message_id=<id> … from=<name>` metadata. Read from the turns around the page.
function senderNames(reader, page) {
  const names = new Map();
  const wanted = new Set(page.map((row) => row.message_id).filter(Boolean));
  if (!wanted.size) return names;
  const rows = reader.all(`SELECT detail_json FROM activities
    WHERE kind IN ('agent.turn_started', 'agent.steered') AND id >= ? AND id <= ? ORDER BY id`,
  page[0].id, page.at(-1).id + 2_000);
  for (const row of rows) {
    const input = parseJson(row.detail_json, {}).input;
    if (typeof input !== 'string') continue;
    for (const match of input.matchAll(/\[[^\]\n]*\b(?:message_id|msg)=(\S+)[^\]\n]*\bfrom=([^\]\s]+)[^\]\n]*\]/g)) {
      if (wanted.has(match[1]) && !names.has(match[1])) names.set(match[1], match[2].slice(0, 64));
    }
    if (names.size === wanted.size) break;
  }
  return names;
}
