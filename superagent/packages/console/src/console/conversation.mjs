// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Router conversation: one entry per inbound message the router took up, with
// what it answered and how the turn went.

import { clip, marks, parseJson, withDatabase } from './instance.mjs';
import { routerSettings } from './status.mjs';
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
             a.source_ref, e.chat_id, e.content, e.source, e.message_type, e.sender_type, e.sender_id, e.message_id, e.mentions_json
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
    const outbox = new Map(reader.all(`SELECT id, action, payload_json FROM outbox WHERE id IN (${marks(outboxIds)})`, ...outboxIds)
      .map((row) => [row.id, row]));
    const senders = senderNames(reader, page);
    const details = new Map(related.map((row) => [row.id, parseJson(row.detail_json, {})]));
    const taskIds = [...new Set(related.filter((row) => row.kind === 'task.created' || row.kind === 'task.reopened')
      .map((row) => details.get(row.id).task).filter((id) => typeof id === 'string'))];
    const tasks = new Map(taskIds.length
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
      SELECT d.seq, d.outcome, d.decided_at_ms, c.seq AS covered_by_seq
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
          const entry = {
            outboxId: row.outbox_id,
            state: DELIVERY_STATES[row.kind],
            action,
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
                : decided?.outcome === 'delivered' ? 'covered'
                  : isQueued ? 'queued'
                    : completed ? 'unrecorded'
                      : 'processing';
      const epoch = epochs.get(message.inbound_seq) ?? lastEpoch;
      lastEpoch = epoch;
      const coveredBy = decided?.covered_by_seq ?? null;
      return {
        id: message.id,
        seq: message.inbound_seq,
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
      // An earlier message of a batch without its own record was answered by
      // the decision on the batch's last one.
      if (round.decision === 'unrecorded' && round.group && round.group !== `seq:${round.seq}`) round.decision = 'covered';
    }
    const context = contextEstimate(reader);
    const currentEpoch = currentEpochOf(reader, router);
    return {
      rounds,
      nextBefore: more && page.length ? page[0].id : null,
      router,
      currentEpoch,
      context: context && (context.epoch == null || currentEpoch == null || context.epoch === currentEpoch) ? context : null,
    };
  });
}

// The router session now running: the setting the daemon keeps, else the
// newest epoch its journal has.
function currentEpochOf(reader, router) {
  if (router.epoch) return router.epoch;
  return Number(reader.get('SELECT MAX(epoch) AS epoch FROM cognition_journal')?.epoch) || null;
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

// The last completed router turn's input against its window: an estimate, and
// only where the runtime reports both (Codex does).
function contextEstimate(reader) {
  const row = reader.get(`SELECT detail_json, occurred_at_ms FROM activities
    WHERE kind = 'agent.turn_completed' ORDER BY id DESC LIMIT 1`);
  if (!row) return null;
  const detail = parseJson(row.detail_json, {});
  const seq = Array.isArray(detail.inboundSeqs) ? detail.inboundSeqs.at(-1) : null;
  const epoch = seq != null
    ? reader.get("SELECT epoch FROM cognition_journal WHERE kind = 'inbound' AND inbound_seq = ? LIMIT 1", seq)?.epoch ?? null
    : null;
  const inputTokens = Number(detail.inputTokens) || null;
  const contextWindow = Number(detail.contextWindow) || null;
  return {
    runtime: detail.runtime ?? null,
    inputTokens,
    cachedInputTokens: Number(detail.cachedInputTokens) || null,
    contextWindow,
    remaining: inputTokens && contextWindow ? Math.max(0, contextWindow - inputTokens) : null,
    epoch,
    at: row.occurred_at_ms,
  };
}
