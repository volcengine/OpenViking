// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { MAX_OCCURRENCE_CHECK_ATTEMPTS, timerRecordUri, timerRecordDeadline } from '../timers.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const hash = value => digest(JSON.stringify(value));

function requireRecord(ok) {
  if (!ok) throw Object.assign(new Error('Verify this occurrence, record and report before continuing.'), {
    code: 'inactive_occurrence',
  });
}

// Deferring an occurrence adds a receipt for a separate one-shot timer.
// It does not change this occurrence's request, identity or delivery target.
export function originalTimer({ deferred_timer, ...timer }) {
  return timer;
}

function recordTarget(service, timer) {
  const { connectors, config } = service;
  const ownerMode = timer.delivery?.mode === 'owner';
  const channel = ownerMode ? config.channel : timer.delivery?.source;
  const owner = ownerMode && (connectors.privateOwner
    ? connectors.privateOwner(channel) : connectors.owner?.(channel));
  const connector = connectors.connector?.(channel);
  const account = connectors.self?.(channel)?.id ?? connector?.self?.id;
  return { owner, channel, account, fresh: (!ownerMode || Boolean(owner))
    && (!connector?.self || !('checkedSelf' in connector) || connector.checkedSelf?.id === account) };
}

// Keep only fingerprints, never the body, credentials or delivery address.
function recordBinding(service, check, row, worker, sha256) {
  const { occurrenceId } = check;
  const timer = originalTimer(check.event.data.timer);
  const conn = service.ovToolClient().conn?.();
  const { owner, channel, account } = recordTarget(service, timer);
  const report = worker && service.store.db.prepare(`SELECT task_id, round, state, structured, summary, draft,
    question, created_at_ms, artifacts_json FROM task_reports WHERE id = ?`).get(worker.reportId);
  return {
    occurrenceId, uri: timerRecordUri(occurrenceId), sha256, originSeq: row.seq,
    origin: hash([row.event_id, row.scope_key, row.event_json, timer, check.event.occurred_at]),
    target: hash([service.config.instanceId, service.timers.uri, conn?.url, conn?.user,
      conn?.headers?.['X-OpenViking-Account'], conn?.headers?.['X-OpenViking-User'],
      conn?.headers?.['X-OpenViking-Agent'], conn?.headers?.['X-API-Key'] && digest(conn.headers['X-API-Key']),
      channel, account, owner?.id, owner?.target]),
    ...(worker && { taskId: worker.taskId, round: worker.round, reportId: worker.reportId, report: hash(report ?? null) }),
  };
}

export function matchesTimerEvent(row, check) {
  if (!row || row.connector_instance !== 'timer' || row.kind !== 'reminder.due') return false;
  const event = JSON.parse(row.event_json);
  const { check_attempt: attempt, ...timer } = event.data?.timer ?? {};
  return event.connector === 'timer' && event.id === row.event_id && same(originalTimer(timer), originalTimer(check.event.data.timer))
    && (attempt == null ? event.id === check.eventId : Number.isSafeInteger(attempt) && attempt > 0
      && attempt <= Math.min(check.attempt + 1, MAX_OCCURRENCE_CHECK_ATTEMPTS)
      && event.id === `timer-check:${check.occurrenceId}:${attempt}`);
}

// Only the original event and its bounded check events can belong to this
// occurrence. A timer's scope is shared by all runs and is not an identity.
function events(store, check) {
  const rows = [];
  for (let i = 0; i <= MAX_OCCURRENCE_CHECK_ATTEMPTS; i++) {
    const id = i ? `timer-check:${check.occurrenceId}:${i}` : check.eventId;
    rows.push(...store.acceptedEvents(id, 'timer'));
  }
  return rows;
}

function rounds(store, rows) {
  const db = store.db;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_rounds'").get()) return [];
  const query = db.prepare(`SELECT a.task_id, a.round, a.origin_seq, t.status, t.round AS current_round,
    i.handed_back_at_ms, i.role FROM task_rounds a JOIN tasks t ON t.id = a.task_id
    LEFT JOIN task_inputs i ON i.task_id = a.task_id AND i.round = a.round AND i.seq = a.origin_seq
    WHERE a.origin_seq = ? AND a.origin_event = ? AND a.origin_instance = 'timer' AND a.origin_scope = ?`);
  return rows.flatMap(row => query.all(row.seq, row.event_id, row.scope_key));
}

// Capture a single terminal report while it is still offered. Later, only
// that exact report may survive a transition to unrelayed. No new authority
// comes from the report: writes still require the current undecided timer.
function reportFor(store, rows, previous) {
  const linked = rounds(store, rows);
  if (!linked.length) return null;
  const [task] = linked;
  const { task_id: taskId, round, origin_seq: originSeq } = task;
  if (!(linked.length === 1 && task.current_round === round && task.status === 'done'
    && task.role === 'owner' && task.handed_back_at_ms == null
    && !store.db.prepare(`SELECT 1 FROM task_inputs WHERE task_id = ? AND round = ?
      AND (seq IS NOT ? OR role != 'owner')`).get(taskId, round, originSeq))) return false;
  const reports = store.db.prepare(`SELECT r.id, r.state, r.structured, d.settled_by, d.settled_at_ms,
      d.inbox_id, d.outbox_id FROM task_reports r JOIN task_report_deliveries d ON d.report_id = r.id
    WHERE r.task_id = ? AND r.round = ? AND d.while_working = 0`).all(taskId, round);
  const [report] = reports;
  if (!(reports.length === 1 && report.state === 'done' && report.structured && report.inbox_id != null
    && report.outbox_id == null && (report.settled_at_ms == null
      || (report.settled_by === 'unrelayed' && previous?.reportId === report.id)))) return false;
  return { taskId, round, reportId: report.id };
}

function inspect(service, intent, context) {
  const { store, timers } = service;
  const check = timers.getOccurrenceCheck(intent.occurrenceId);
  const row = store.acceptedRow(intent.originSeq);
  requireRecord(!timers.needsRefresh && !timers.unconfirmed && check && ['pending', 'exhausted'].includes(check.status)
    && recordTarget(service, check.event.data.timer).fresh
    && check.eventId === `timer:${intent.occurrenceId}` && check.event.id === check.eventId
    && check.event.connector === 'timer' && check.event.data.timer.occurrence_id === intent.occurrenceId
    && service.clock() <= timerRecordDeadline(check) && matchesTimerEvent(row, check));
  const rows = events(store, check);
  const worker = reportFor(store, rows, intent);
  requireRecord(worker !== false && same(intent, recordBinding(service, check, row, worker, intent.sha256)));
  if (context) {
    const { caller, decision, delivery } = context;
    service.assertAuthority(caller.authority);
    requireRecord(matchesTimerEvent(decision, check) && same(store.acceptedRow(decision.seq), decision)
      && service.hasTurnInput(decision.seq) && !store.decisionOutcome(decision.seq));
    const attempt = JSON.parse(decision.event_json).data.timer.check_attempt;
    requireRecord(attempt == null || attempt >= check.attempt);
    if (delivery?.task_ids?.length) requireRecord(worker && same(delivery.task_ids, [worker.taskId]));
  }
  const sent = store.db.prepare("SELECT 1 FROM outbox WHERE inbound_seq = ? AND status != 'FAILED' LIMIT 1");
  for (const accepted of rows) {
    requireRecord(matchesTimerEvent(accepted, check) && store.decisionOutcome(accepted.seq) !== 'delivered'
      && !sent.get(accepted.seq));
  }
}

export class TimerRecords {
  constructor(service) {
    this.service = service;
    this.busy = new Set();
    service.store.db.exec(`CREATE TABLE IF NOT EXISTS timer_record_intents (
      occurrence_id TEXT PRIMARY KEY, token TEXT NOT NULL, binding TEXT NOT NULL,
      status TEXT NOT NULL, expires_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS timer_record_expiry ON timer_record_intents(expires_at_ms);
    CREATE INDEX IF NOT EXISTS timer_outbox_inbound ON outbox(inbound_seq) WHERE inbound_seq IS NOT NULL;
    CREATE TABLE IF NOT EXISTS timer_check_reviews (
      occurrence_id TEXT PRIMARY KEY, review_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS timer_owner_alerts (
      occurrence_id TEXT PRIMARY KEY, instance TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0
    )`);
    // Use the table itself as the migration marker. A crash must not
    // publish an empty table and skip the admission check on restart.
    if (!service.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='timer_delivery_claims'").get()) {
      service.store.transaction(() => this.holdLegacyDeliveries());
    }
  }

  // Older versions recorded no final-result flag. Hold possible final
  // sends for review without treating them as receipts. Skip explicitly
  // interim parts, approvals and definite failures.
  holdLegacyDeliveries() {
    const { db } = this.service.store;
    db.exec(`CREATE TABLE IF NOT EXISTS timer_delivery_claims (
      occurrence_id TEXT PRIMARY KEY, outbox_id INTEGER UNIQUE NOT NULL, binding TEXT NOT NULL, expires_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS timer_delivery_expiry ON timer_delivery_claims(expires_at_ms);
    INSERT OR IGNORE INTO timer_delivery_claims
      SELECT json_extract(e.event_json, '$.data.timer.occurrence_id'), o.id, 'legacy', 0
      FROM connector_events e JOIN outbox o ON o.inbound_seq = e.seq
      LEFT JOIN cognition_journal j ON j.dedupe_key = 'outbox:' || o.id
      WHERE e.connector_instance = 'timer' AND e.status = 'DONE' AND e.kind = 'reminder.due'
        AND json_valid(e.event_json) AND json_type(e.event_json, '$.data.timer.occurrence_id') = 'text'
        AND o.action IN ('message.send','message.reply') AND o.status IN ('SENT','UNCERTAIN','PENDING')
        AND (e.event_id = 'timer:' || json_extract(e.event_json, '$.data.timer.occurrence_id')
          OR e.event_id = 'timer-check:' || json_extract(e.event_json, '$.data.timer.occurrence_id') || ':'
            || json_extract(e.event_json, '$.data.timer.check_attempt'))
        AND CASE WHEN json_valid(j.detail_json) THEN
          coalesce(json_extract(j.detail_json, '$.interim'), 0) = 0
          AND coalesce(json_extract(j.detail_json, '$.timerStandalone'), 0) = 0
          AND coalesce(json_extract(j.detail_json, '$.approval'), 0) = 0 ELSE 1 END`);
  }

  // Stage before the final status commit. Review requires actual exhaustion,
  // so neither a failed commit nor an old occurrence produces a warning.
  schedule(check) {
    const { store, config } = this.service;
    const until = timerRecordDeadline(check);
    store.transaction(() => {
      // Older pending console reviews are never eligible for a private notice.
      store.db.prepare(`INSERT OR IGNORE INTO timer_owner_alerts(occurrence_id, instance, expires_at_ms)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM timer_check_reviews WHERE occurrence_id = ?)`)
        .run(check.occurrenceId, config.instanceId ?? 'default', until, check.occurrenceId);
      store.db.prepare(`INSERT INTO timer_check_reviews VALUES (?, ?, ?)
        ON CONFLICT(occurrence_id) DO UPDATE SET review_at_ms = excluded.review_at_ms, expires_at_ms = excluded.expires_at_ms`)
        .run(check.occurrenceId, check.nextCheckAtMs, until);
    });
  }

  claimAlert(id, now) {
    return this.service.store.db.prepare(`UPDATE timer_owner_alerts SET claimed = 1
      WHERE occurrence_id = ? AND instance = ? AND expires_at_ms >= ? AND claimed = 0
      AND EXISTS (SELECT 1 FROM timer_check_reviews WHERE occurrence_id = ? AND review_at_ms <= ?)`)
      .run(id, this.service.config.instanceId ?? 'default', now, id, now).changes === 1;
  }

  // A veto on early alerts only. Even ambiguous or multiple workers can
  // be active, but none of them gains authority to send or write here.
  hasPendingWorker(check) {
    const { store } = this.service;
    return rounds(store, events(store, check)).some(task =>
      task.current_round === task.round && task.role === 'owner' && task.handed_back_at_ms == null
      && task.status !== 'stopped' && (['running', 'queued', 'waiting'].includes(task.status)
        || store.db.prepare(`SELECT 1 FROM task_reports r JOIN task_report_deliveries d ON d.report_id = r.id
          WHERE r.task_id = ? AND r.round = ? AND d.while_working = 0 AND d.settled_at_ms IS NULL LIMIT 1`)
          .get(task.task_id, task.round)));
  }

  review(now) {
    const { store, timers } = this.service;
    if (timers.needsRefresh || timers.unconfirmed) return;
    // A daemon can be offline longer than retention while an occurrence
    // is still pending. Expiry must never turn a claim into a new send.
    for (const table of ['timer_record_intents', 'timer_delivery_claims']) {
      const remove = store.db.prepare(`DELETE FROM ${table} WHERE occurrence_id = ? AND expires_at_ms < ?`);
      for (const { occurrence_id: id } of store.db.prepare(`SELECT occurrence_id FROM ${table} WHERE expires_at_ms < ?`).all(now)) {
        const check = timers.getOccurrenceCheck(id);
        if (!check || check.status === 'completed') remove.run(id, now);
      }
    }
    store.db.prepare('DELETE FROM timer_owner_alerts WHERE expires_at_ms < ?').run(now);
    const done = store.db.prepare('DELETE FROM timer_check_reviews WHERE occurrence_id = ?');
    for (const review of store.db.prepare('SELECT * FROM timer_check_reviews WHERE review_at_ms <= ?').all(now)) {
      const id = review.occurrence_id;
      const check = timers.getOccurrenceCheck(id);
      if (now > review.expires_at_ms || !check || check.status !== 'exhausted'
        || this.service.timerChecksExhausted(id)) done.run(id);
    }
  }

  // A single final result across all checks, even if the agent changes
  // its text, idempotency label or destination after an uncertain delivery.
  // A pruned outbox row is missing evidence, not a new right to send.
  claim(id) {
    return this.service.store.db.prepare(`SELECT c.binding, c.outbox_id, o.* FROM timer_delivery_claims c
      LEFT JOIN outbox o ON o.id = c.outbox_id WHERE c.occurrence_id = ?`).get(id);
  }

  releaseRejected(outboxId, proof) {
    const { store } = this.service;
    store.transaction(() => {
      const released = store.db.prepare(`DELETE FROM timer_delivery_claims WHERE outbox_id = ?
        AND EXISTS (SELECT 1 FROM outbox WHERE id = outbox_id AND status = 'FAILED')`).run(outboxId);
      if (released.changes && proof?.intent.reportId) {
        store.db.prepare(`UPDATE task_report_deliveries SET settled_by = 'unrelayed', outbox_id = NULL
          WHERE outbox_id = ? AND report_id = ?`).run(outboxId, proof.intent.reportId);
      }
    });
  }

  reserve(check, outboxId, binding) {
    this.service.store.db.prepare('INSERT INTO timer_delivery_claims VALUES (?, ?, ?, ?)')
      .run(check.occurrenceId, outboxId, binding, timerRecordDeadline(check));
  }

  get(id) {
    return this.service.store.db.prepare('SELECT * FROM timer_record_intents WHERE occurrence_id = ?').get(id);
  }

  async write({ check, row }, input, caller, write) {
    const id = check.occurrenceId;
    const { store, timers } = this.service;
    requireRecord(!this.claim(id));
    const sha256 = digest(String(input.content ?? ''));
    const context = { caller, decision: row };
    const existing = this.get(id);
    if (existing) {
      requireRecord(JSON.parse(existing.binding).sha256 === sha256);
      await this.verify(id, context);
      return this.confirmed(id);
    }
    const until = timerRecordDeadline(check);
    requireRecord(!this.busy.has(id) && !timers.needsRefresh && !timers.unconfirmed
      && this.service.clock() <= until && matchesTimerEvent(row, check));
    const token = randomUUID();
    const staged = store.transaction(() => {
      const worker = reportFor(store, events(store, check));
      // Ordinary progress writes (pending or ambiguous reports) keep their
      // old semantics. They cannot establish a recoverable report binding.
      if (worker === false) return false;
      const intent = recordBinding(this.service, check, row, worker, sha256);
      requireRecord(store.db.prepare(`INSERT OR IGNORE INTO timer_record_intents VALUES (?, ?, ?, 'writing', ?)`)
        .run(id, token, JSON.stringify(intent), until).changes);
      return true;
    });
    this.busy.add(id);
    if (!staged) {
      try { return await write(); } finally { this.busy.delete(id); }
    }
    const forget = () => store.db.prepare('DELETE FROM timer_record_intents WHERE occurrence_id = ? AND token = ?').run(id, token);
    try {
      const result = await write();
      forget();
      return result;
    } catch (error) {
      if (['openviking_invalid_input', 'openviking_unauthorized', 'openviking_forbidden', 'openviking_not_found'].includes(error.code)) {
        forget();
      } else {
        try {
          await this.readback(id, this.get(id), context);
          return this.confirmed(id);
        } catch {
          store.recordActivity({ eventKey: 'timer.record_uncertain:' + id, kind: 'timer.record_uncertain',
            severity: 'warn', priority: 80, title: 'Timer record unconfirmed', summary: id, status: 'FAILED' });
        }
      }
      throw error;
    } finally {
      this.busy.delete(id);
    }
  }

  confirmed(id) {
    return { text: 'Record verified by readback.', data: { stored: true, uri: timerRecordUri(id), mode: 'replace' } };
  }

  async readback(id, current, context) {
    const intent = JSON.parse(current.binding);
    requireRecord(['writing', 'verified'].includes(current.status) && intent.occurrenceId === id
      && /^[a-f0-9]{64}$/.test(intent.sha256));
    inspect(this.service, intent, context);
    const client = this.service.ovToolClient();
    const response = await client.call(`/api/v1/content/read?uri=${encodeURIComponent(intent.uri)}&limit=-1&raw=true&with_meta=true`,
      undefined, Math.min(client.readTimeoutMs ?? 5000, context ? 5000 : 500));
    requireRecord(typeof response?.result === 'string' && digest(response.result) === intent.sha256);
    return this.service.store.transaction(() => {
      requireRecord(same(this.get(id), current));
      inspect(this.service, intent, context);
      this.service.store.db.prepare("UPDATE timer_record_intents SET status = 'verified' WHERE occurrence_id = ?").run(id);
      return { intent, token: current.token };
    });
  }

  // Recheck after content preparation, before inserting into the outbox.
  recheck(proof, context) {
    const current = this.get(proof.intent.occurrenceId);
    requireRecord(current?.token === proof.token && current.status === 'verified'
      && same(JSON.parse(current.binding), proof.intent));
    inspect(this.service, proof.intent, context);
  }

  currentInput(check) {
    return events(this.service.store, check).findLast(row => this.service.hasTurnInput(row.seq));
  }

  bindReport({ intent }, outboxId, tool) {
    if (!intent.reportId) return;
    // A timer check shares its scope with other runs. Settle exactly the
    // inspected report instead of asking the generic scope matcher.
    requireRecord(this.service.store.db.prepare(`UPDATE task_report_deliveries
      SET settled_at_ms = ?, settled_by = ?, outbox_id = ?
      WHERE report_id = ? AND outbox_id IS NULL AND (settled_at_ms IS NULL OR settled_by = 'unrelayed')`)
      .run(this.service.clock(), tool, outboxId, intent.reportId).changes);
  }

  async verify(id, context) {
    const current = this.get(id);
    if (!current) return null;
    requireRecord(!this.busy.has(id));
    this.busy.add(id);
    try {
      return await this.readback(id, current, context);
    } finally {
      this.busy.delete(id);
    }
  }
}
