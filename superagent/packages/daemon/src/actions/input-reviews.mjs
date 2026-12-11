// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash, randomUUID } from 'node:crypto';
import { redactSensitive } from '../logger.mjs';
import { metadataTag } from '../runtime-input.mjs';
import { MAX_ACTION_ERROR_CHARS } from './api.mjs';

// A short-lived, local reference to exactly what the action API showed. No
// event IDs can be inferred from it. Loss of this cache leaves the ordinary
// tools available; the outbox and decision ledger remain authoritative.
const MAX_REVIEWS = 128;
const TTL_MS = 10 * 60_000;

function refused(code, message) {
  return Object.assign(new Error(message), { code });
}

function validatePlan(input, count) {
  const { decisions, delivery } = input;
  if (decisions.length !== count || decisions.some((d, index) => d.row !== index + 1 || !d.request.trim())) {
    throw refused('invalid_review', 'Describe every numbered input, once, in order.');
  }
  const replies = decisions.filter(d => d.disposition === 'reply');
  if (replies.length > 1 || Boolean(replies.length) !== Boolean(delivery)) {
    throw refused('invalid_review', 'Choose at most one reply and give its matching delivery. Select a quoted row. Defer other work to the ordinary tools.');
  }
  if (delivery) {
    const [{ row }] = replies;
    if (row !== delivery.for_row || !delivery.body.trim()) {
      throw refused('invalid_review', 'Give a nonempty delivery for the row that requests it.');
    }
    const target = delivery.reply_under;
    if (target > count) {
      throw refused('invalid_review', 'Choose an observed row as the reply target.');
    }
  }
  const silent = decisions.filter(d => ['no_reply', 'withdrawn', 'superseded'].includes(d.disposition)).map(d => d.row);
  return { delivery, silent };
}

export class InputReviews {
  constructor() {
    this.entries = new Map();
  }

  offer(authority, rows, lines, now) {
    const scopeKey = rows[0].scopeKey;
    let token;
    for (const [id, entry] of this.entries) {
      if (!entry.running && now - entry.created >= TTL_MS) this.entries.delete(id);
      else if (entry.authority === authority && entry.scopeKey === scopeKey && entry.rows.length === rows.length && rows.every((row, i) => row.seq === entry.rows[i].seq)) token = id;
    }
    token ??= randomUUID();
    const text = `Nothing was sent: newer messages interrupted the send. Read every row below, oldest first. If a request requires checking a source, use the relevant read tools first. When ready, use review_new_inputs with review_id=${token} to decide each row, choosing whose request you are fulfilling and where the reply belongs. Defer unfinished work.`;
    const quote = lines.map((line, i) => `[${i + 1}] ${line}`).join('\n');
    const visible = `${text}\n${quote}`;
    if (visible.length > MAX_ACTION_ERROR_CHARS || redactSensitive(visible) !== visible) return null;
    if (!this.entries.has(token)) {
      if (this.entries.size >= MAX_REVIEWS) {
        const victim = [...this.entries].find(([, entry]) => !entry.running);
        if (!victim) return null;
        this.entries.delete(victim[0]);
      }
      this.entries.set(token, { authority, scopeKey, created: now,
        rows: rows.map(({ seq, eventId, messageId, connectorInstance }) => ({ seq, eventId, messageId, connectorInstance })) });
    }
    return { text, quote };
  }

  async execute(input, caller, service) {
    const entry = this.entries.get(input.review_id);
    if (!entry || entry.authority !== caller.authority || service.clock() - entry.created >= TTL_MS) {
      throw refused('unknown_review', 'This review is no longer available to this Router. Use the ordinary tools with the inputs you have read.');
    }
    const plan = validatePlan(input, entry.rows.length);
    const signature = createHash('sha256').update(JSON.stringify([
      input.decisions.map(d => [d.row, d.request, d.disposition]),
      plan.delivery && [plan.delivery.for_row, plan.delivery.reply_under, plan.delivery.body],
    ])).digest('hex');
    if (entry.signature && entry.signature !== signature) throw refused('review_conflict', 'This review already accepted a different set of decisions.');
    if (entry.result) return { ...entry.result, data: { ...entry.result.data, duplicate: true } };
    if (entry.running) return entry.running;
    const last = entry.rows.at(-1);
    caller.trace.decisionSeq = last.seq;
    const fresh = () => {
      service.assertAuthority(caller.authority);
      const [first, ...expected] = entry.rows;
      const current = service.store.newerAccepted(entry.scopeKey, first.seq, expected.length);
      // A formerly held input may become accepted between two old sequence
      // numbers, without moving the newest sequence.
      if (!service.store.inboundBySeq(first.seq) || current.total !== expected.length
        || current.rows.some((row, i) => row.seq !== expected[i].seq)) {
        throw refused('stale_review', 'The accepted inputs have changed since this review. Read the current inputs before acting.');
      }
    };
    const target = plan.delivery && entry.rows[plan.delivery.for_row - 1];
    const deliverable = () => {
      fresh();
      if (service.store.decisionOutcome(target.seq)) throw refused('review_already_settled', 'A decision has already been recorded for the requested delivery. Check the conversation before acting again.');
    };
    fresh();
    if (target && !entry.deliveryResult) deliverable();
    entry.signature = signature;
    const executePlan = async () => {
      const common = { decision_id: metadataTag(last.eventId), decision_instance: last.connectorInstance };
      if (target && !entry.deliveryResult) {
        const request = metadataTag(target.eventId);
        const args = {
          ...common, source: last.connectorInstance, markdown: plan.delivery.body, response_to_id: request, covers: [request],
          message_id: entry.rows[plan.delivery.reply_under - 1].messageId,
        };
        entry.deliveryResult = await service.call('reply_message', args,
          { authority: caller.authority, via: caller.trace.via, beforeReserve: deliverable });
      }
      const results = entry.deliveryResult ? [entry.deliveryResult.text] : [];
      const open = plan.silent.map(i => entry.rows[i - 1]).filter(r => !service.store.decisionOutcome(r.seq));
      if (open.length) {
        try {
          fresh();
          const result = await service.call('stay_silent', { ...common, covers: open.map(r => metadataTag(r.eventId)) },
            { authority: caller.authority, via: caller.trace.via });
          results.push(result.text);
        } catch (error) {
          if (!entry.deliveryResult) throw error;
          return { text: `${results[0]} The remaining silent decisions were not completed. Read the latest inputs before deciding on them.`, data: { partial: true } };
        }
      }
      return { text: results.join('\n') || 'Review completed. Continue any deferred work using the ordinary tools.', data: { reviewed: entry.rows.length } };
    };
    entry.running = Promise.resolve().then(executePlan);
    try {
      entry.result = await entry.running;
      return entry.result;
    } finally {
      entry.running = null;
    }
  }
}
