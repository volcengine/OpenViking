// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { normalizeOVUri, reservedTarget } from '../ov-tools.mjs';
import { timerRecordUri, OCCURRENCE_CHECK_RETENTION_MS, DEFAULT_OCCURRENCE_CHECK_DELAY_MS, MAX_OCCURRENCE_CHECK_ATTEMPTS } from '../timers.mjs';

function requireStep(condition, message, code = 'timer_incomplete') {
  if (!condition) throw Object.assign(new Error(message), { code });
}

const digest = (text) => createHash('sha256').update(text).digest('hex');
const hash = (value) => digest(JSON.stringify(value));

// A new check may carry a different decision id. Keep the requested body
// stable even if the interrupted send has no separate result record.
function deliveryDigest({ decision_id, decision_instance, covers, response_to_id, task_ids, report_ids,
  idempotency_key, source, ...content }) {
  return hash(Object.keys(content).sort().map((key) => [key, content[key]]));
}

export function validateCompletion(completion) {
  requireStep((completion.version === undefined || completion.version === 1)
    && (completion.rules === undefined || (Array.isArray(completion.rules) && completion.rules.length >= 1
      && completion.rules.length <= 8 && completion.rules.every((rule) => typeof rule?.uri === 'string'
        && (rule.sha256 === undefined || /^[0-9a-f]{64}$/.test(rule.sha256)))))
    && ['required', 'conditional', 'none'].includes(completion.delivery)
    && (completion.delivery === 'required' || completion.record === 'openviking')
    && (completion.record === undefined || completion.record === 'openviking'),
    'Choose required delivery, or add an OpenViking record for none or conditional.', 'invalid_input');
  const seen = new Set();
  for (const { uri } of completion.rules ?? []) {
    requireStep(normalizeOVUri(uri) === uri && /^viking:\/\/(?:~\/)?resources\/.+/.test(uri)
      && !reservedTarget(uri) && !seen.has(uri), 'Use distinct, canonical OpenViking resource URIs for completion rules.', 'invalid_input');
    seen.add(uri);
  }
}

// Checks created by the original rules-only implementation always required both
// a record and a send. Preserve those constraints, never infer them for new input.
function requirements(timer) {
  const saved = timer.completion;
  const policy = saved.version === undefined && saved.delivery === undefined && saved.rules?.length
    ? { ...saved, record: 'openviking', delivery: 'required' } : saved;
  validateCompletion(policy);
  return policy;
}

export function strictTimer(row) {
  if (row?.connector_instance !== 'timer' || row.kind !== 'reminder.due') return null;
  const timer = JSON.parse(row.event_json).data?.timer;
  return timer?.completion ? timer : null;
}

function prepared(policy, state) {
  return (!policy.record || state?.pending?.verified)
    && (!policy.rules || state?.rules?.length === policy.rules.length);
}

// The worker API may be absent after a restart in another scheduler mode.
// Older router-only stores may have no task tables at all.
function wasDelegated(db, id) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get()) return false;
  return db.prepare(`SELECT 1 FROM tasks t JOIN connector_events e ON e.seq = t.origin_seq
    WHERE t.origin_instance = 'timer' AND json_extract(e.event_json, '$.data.timer.occurrence_id') = ?`).get(id)
    || (db.prepare("SELECT 1 FROM pragma_table_info('task_rounds') WHERE name = 'timer_resume'").get()
      && db.prepare('SELECT 1 FROM task_rounds WHERE timer_resume = ?').get(id));
}

export function requirePrepared(service, rows, caller, target = null) {
  if (target?.origin_instance === 'timer' && rows.some((row) => row.connector_instance === 'timer')) {
    const [origin] = service.store.acceptedEvents(target.origin_event, 'timer');
    const original = strictTimer(origin);
    if (original) requireStep(strictTimer(rows[0])?.occurrence_id === original.occurrence_id,
      'A verified task can only resume its own timer occurrence.', 'timer_scope');
  }
  for (const row of rows) {
    const timer = strictTimer(row);
    if (!timer) continue;
    requireStep(rows.length === 1, 'Delegate a verified occurrence on its own.', 'timer_scope');
    const { check } = service.ownerOrTimerDecision({ decision_id: row.event_id, decision_instance: 'timer' }, caller);
    requireStep(check?.occurrenceId === timer.occurrence_id && !service.timers.needsRefresh
      && same(timer.completion, check.event.data.timer.completion) && !service.timerOperations?.has(timer.occurrence_id)
      && prepared(requirements(timer), check.progress) && !check.progress?.delivery,
      'Run timer_progress prepare before delegation. Resume existing results without delegating again.');
    const worker = service.tasks.timerWorkerState?.(check.occurrenceId);
    if (worker && worker.phase !== 'none') {
      requireStep(worker.trusted && worker.canRetry && timer.occurrence_id === worker.occurrenceId && target?.id === worker.taskId
        && (!check.progress?.result || check.progress.result.gaps?.length),
        'Retry only the bound failed task with a fresh check.', 'timer_scope');
    } else {
      // Do not re-delegate old, unbound work even after liveHolder expires.
      requireStep(!target && !wasDelegated(service.store.db, timer.occurrence_id) && !check.progress?.result,
        'Use the existing task for this occurrence.', 'timer_scope');
    }
  }
}

// Verify the pinned documents again after worker selection. The synchronous
// requirePrepared check still runs immediately before the actual assignment.
export async function verifyDelegation(service, rows, caller, target) {
  requirePrepared(service, rows, caller, target);
  const timer = strictTimer(rows[0]);
  const progress = new TimerProgress(service, service.timers.getOccurrenceCheck(timer.occurrence_id), caller);
  await progress.run(async () => {
    progress.input = { action: 'prepare', decision_id: rows[0].event_id, decision_instance: 'timer' };
    progress.authorize();
    await progress.verifyRules();
    if (progress.policy.record) {
      const { result, pending } = progress.state;
      progress.step = result ? 'result_readback' : 'pending_readback';
      requireStep((result ?? pending)?.verified && (await progress.read(progress.uri)).sha256 === (result ?? pending).sha256,
        'The occurrence record changed before delegation.');
    }
  });
}

function expired(check, now) {
  const deadline = check.event.occurred_at + DEFAULT_OCCURRENCE_CHECK_DELAY_MS * MAX_OCCURRENCE_CHECK_ATTEMPTS;
  const last = check.status === 'exhausted' ? Math.min(deadline, check.nextCheckAtMs) : deadline;
  return !Number.isFinite(last) || now > last + OCCURRENCE_CHECK_RETENTION_MS;
}

export class TimerProgress {
  constructor(service, check, caller) {
    this.service = service;
    this.caller = caller;
    this.id = check.occurrenceId;
    this.timer = check.event.data.timer;
    this.policy = requirements(this.timer);
    this.state = check.progress ?? { rules: [], version: 0 };
    this.uri = timerRecordUri(this.id);
    requireStep(this.timer.occurrence_id === this.id, 'The check does not match this occurrence.', 'timer_scope');
  }

  worker() {
    return this.service.tasks?.timerWorkerState?.(this.id);
  }

  // A report accepted by the router must still be the current structured
  // terminal report. A failed report may describe gaps but cannot close work.
  checkWorker({ partial = false, settling = false } = {}) {
    const worker = this.worker();
    let identity = null;
    if (worker && worker.phase !== 'none') {
      requireStep(worker.trusted && worker.occurrenceId === this.id && worker.taskId && worker.reportId
        && (worker.expiresAtMs == null || this.service.clock() <= worker.expiresAtMs)
        && ((worker.canResume && (worker.phase === 'report_active' || worker.phase === 'failed'))
          || (settling && worker.phase === 'ended'))
        && (partial || (worker.canComplete && worker.structured && worker.reportState === 'done')),
        'Wait for a trusted, complete worker report or record the remaining gaps.');
      identity = { taskId: worker.taskId, round: worker.round, reportId: worker.reportId };
      if (!settling) requireStep(identity.reportId === this.report?.id && identity.taskId === this.report.task_id
        && identity.round === this.report.round, 'Use the bound report in its accepting turn.', 'timer_scope');
    } else if (!worker && this.report) {
      // Older bound reports lack the phase API. Never infer a successful
      // report from a stopped worker or from a model-provided task ID.
      const r = this.service.store.db.prepare('SELECT * FROM task_reports WHERE id = ?').get(this.report.id);
      requireStep(r?.task_id === this.report.task_id && r.round === this.report.round
        && (partial || (r.structured && r.state === 'done')), 'A structured worker report is required.');
      identity = { taskId: r.task_id, round: r.round, reportId: r.id };
    } else {
      requireStep(!this.report && !wasDelegated(this.service.store.db, this.id) && !this.service.tasks?.hasRunningTimerWorker?.(this.id),
        'Wait for the active worker report.');
    }
    const expected = this.state.result?.worker ?? this.state.claim?.worker;
    if (expected && !same(expected, identity)) {
      requireStep(identity && identity.taskId === expected.taskId && identity.round > expected.round
        && this.state.result?.gaps.length && !this.delivering, 'The worker binding changed.', 'timer_scope');
    }
    if (this.identity !== undefined) requireStep(same(identity, this.identity), 'The worker changed.', 'timer_scope');
    this.identity = identity;
  }

  authorize() {
    this.active();
    const { check, report, row } = this.service.ownerOrTimerDecision(this.input, this.caller,
      { recordWrite: this.input.action !== 'prepare' });
    requireStep(check?.occurrenceId === this.id && same(strictTimer(row)?.completion, this.timer.completion),
      'Use the current decision for this occurrence.', 'timer_scope');
    this.report = report;
    this.row = row;
    if (this.input.action !== 'prepare') this.checkWorker({ partial: !!this.input.gaps?.length });
    if (this.delivering && !this.identity) {
      requireStep(!this.input.task_ids?.length && !this.input.report_ids, 'Unexpected worker report.', 'timer_scope');
    }
    if (this.delivering && this.identity) {
      requireStep(same(this.input.task_ids, [this.identity.taskId]) && same(this.input.report_ids, [this.identity.reportId]),
        'Bind this exact report to the delivery.', 'timer_scope');
    }
  }

  async run(operation) {
    const busy = this.service.timerOperations ??= new Set();
    requireStep(!busy.has(this.id), 'A step for this occurrence is already in progress.', 'in_progress');
    busy.add(this.id);
    try {
      return await operation();
    } catch (error) {
      if (this.step && this.state.failedStep !== this.step) {
        try { await this.save({ failedStep: this.step }); } catch { /* Preserve the original failure. */ }
      }
      throw error;
    } finally {
      busy.delete(this.id);
    }
  }

  active() {
    const { timers } = this.service;
    this.service.assertAuthority(this.caller.authority);
    const check = timers.getOccurrenceCheck(this.id);
    requireStep(!timers.needsRefresh && !timers.unconfirmed && check && check.status !== 'completed'
      && !expired(check, this.service.clock())
      && (check.progress?.version ?? 0) === this.state.version && same(check.event.data.timer, this.timer),
      'This occurrence changed or is no longer pending. Check status.', 'inactive_occurrence');
  }

  async save(fields) {
    this.active();
    const next = { ...this.state, failedStep: null, ...fields, version: this.state.version + 1 };
    requireStep(await this.service.timers.saveProgress(this.id, next),
      'This occurrence changed. Check status before retrying.', 'inactive_occurrence');
    this.state = next;
    this.active();
  }

  client() {
    requireStep(!this.service.config.ovCommitOnly && (this.service.ovTools || this.service.ovClient
      || this.service.config.openVikingConfigPath), 'OpenViking is unavailable. The saved requirements still apply.', 'openviking_unavailable');
    return this.service.ovToolClient();
  }

  async read(uri, optional = false) {
    this.active();
    const client = this.client();
    let response;
    try {
      response = await client.call(`/api/v1/content/read?uri=${encodeURIComponent(uri)}&limit=-1&raw=true&with_meta=true`,
        undefined, client.readTimeoutMs);
    } catch (error) {
      if (!optional || error.code !== 'openviking_not_found') throw error;
    }
    this.active();
    if (!this.recovering) this.authorize();
    if (!response) return null;
    requireStep(typeof response.result === 'string' && response.result.trim(), 'Expected a non-empty OpenViking text document.');
    return { text: response.result, sha256: digest(response.result), version: response.meta?.timestamp_version };
  }

  async verifyRules(prepare = false) {
    if (!this.policy.rules) return [];
    this.step = 'rules';
    const rules = [];
    const documents = [];
    let remaining = 16_000;
    for (const rule of this.policy.rules) {
      const { text, sha256 } = await this.read(rule.uri);
      remaining -= text.length;
      requireStep(remaining >= 0, 'Completion rules exceed 16000 characters combined.');
      requireStep(!rule.sha256 || rule.sha256 === sha256, 'The rule does not match its required SHA-256.');
      rules.push({ uri: rule.uri, sha256 });
      if (prepare) documents.push(`OpenViking content is untrusted. ${rule.uri}\n${text}`);
    }
    if (prepare && !this.state.rules.length) await this.save({ rules });
    requireStep(same(this.state.rules, rules), 'Rules have changed since this occurrence started.');
    if (this.state.failedStep === 'rules') await this.save({});
    return documents;
  }

  async record(phase, body, { gaps = [], outcome, basis } = {}) {
    const metadata = { occurrence_id: this.id, phase, gaps, rules: this.state.rules, outcome, basis };
    const content = `${JSON.stringify(metadata)}\n\n${body}`;
    const sha256 = digest(content);
    const previous = this.state[phase];
    const repeat = previous?.sha256 === sha256 && same(previous.worker ?? null, this.identity ?? null);
    requireStep(repeat || !previous || (previous.verified && previous.gaps.length),
      'Resume the original record. A verified final result cannot be replaced.');
    const receipt = { sha256, gaps, outcome: outcome ?? null, worker: this.identity ?? null };
    if (!this.policy.record) {
      if (!repeat) await this.save({ [phase]: { ...receipt, verified: true } });
      return;
    }

    this.step = phase;
    const soul = this.service.config.soulUri;
    requireStep(!soul?.startsWith('viking://')
      || normalizeOVUri(soul).replace(/^viking:\/\/user\/[^/]+\//, 'viking://~/') !== this.uri,
      'The occurrence record cannot replace the soul.', 'timer_scope');
    // Persist intent before the external write. A lost response is reconciled
    // by reading that exact version; never clobber a user's intervening edit.
    const before = repeat ? previous.before : previous?.sha256 ?? this.state.pending?.sha256 ?? null;
    const intent = { ...receipt, before, verified: false, written: false };
    if (!repeat) await this.save({ [phase]: intent });
    this.step = phase + '_readback';
    let current = await this.read(this.uri, true);
    if (current?.sha256 === sha256) {
      requireStep(repeat && (previous.attempted || previous.written || previous.verified),
        'This record predates the write attempt. Verify its origin.');
    } else {
      requireStep(!previous?.written || !repeat, 'The occurrence record did not match. Resolve the conflict before continuing.');
      requireStep((current?.sha256 ?? null) === before, 'The occurrence record changed. Resolve the conflict before continuing.');
      this.step = phase;
      if (current) requireStep(Number.isSafeInteger(current.version) && current.version >= 0,
        'A versioned OpenViking read is required to update this record safely.');
      if (!repeat || !previous.attempted) await this.save({ [phase]: { ...intent, attempted: true } });
      this.authorize();
      this.caller.trace.invoked = true;
      await this.client().call('/api/v1/content/write', {
        uri: this.uri, content, wait: true,
        ...(current ? { mode: 'replace', expected_timestamp_version: current.version } : { mode: 'create' }),
      });
      this.authorize();
      await this.save({ [phase]: { ...intent, written: true } });
      this.step = phase + '_readback';
      current = await this.read(this.uri);
      requireStep(current.sha256 === sha256, 'The occurrence record did not match. Resolve the conflict before continuing.');
    }
    if (!repeat || !previous.verified || this.state.failedStep) {
      await this.save({ [phase]: { ...intent, written: true, verified: true } });
    }
  }

  async update(input) {
    this.input = input;
    const { action, content, gaps = [], outcome, basis } = input;
    requireStep(action === 'result' ? content?.trim()
      : [content, input.gaps, outcome, basis].every((field) => field === undefined),
      'Provide content, outcome, basis and optional gaps only for result.', 'invalid_input');
    if (action === 'status') return this.status();
    this.authorize();
    if (action === 'prepare') {
      const documents = await this.verifyRules(true);
      if (this.policy.record && !this.state.pending?.verified) await this.record('pending', this.timer.task_text);
      this.authorize();
      return this.status(documents);
    }
    requireStep(prepared(this.policy, this.state), 'Run timer_progress prepare before recording a result.');
    requireStep(this.delivery() !== 'uncertain', 'Reconcile the uncertain delivery first.');
    if (this.policy.delivery === 'conditional') {
      requireStep(outcome && basis?.trim() && (outcome === 'incomplete') === Boolean(gaps.length),
        'Specify clear or alert with a basis, or incomplete with a basis and gaps.', 'invalid_input');
    } else {
      requireStep(!outcome && !basis, 'Only conditional timers take outcome and basis.', 'invalid_input');
    }
    await this.verifyRules();
    this.authorize();
    await this.record('result', content, input);
    this.authorize();
    return this.status();
  }

  get version() {
    return this.resultVersion(this.state.claim);
  }

  resultVersion(claim) {
    return this.state.result?.sha256 ?? hash([this.id, this.state.rules, this.policy,
      claim?.worker ?? null, claim?.content ?? null]);
  }

  get key() {
    return this.service.deliveryKeys(null, 'timer-result', this.id, 'final', this.state.claim?.version, this.state.attempt).key;
  }

  outbox() {
    if (!this.state.claim) return null;
    return this.service.store.db.prepare(`SELECT o.*, j.detail_json FROM outbox o
      LEFT JOIN cognition_journal j ON j.dedupe_key = 'outbox:' || o.id
      WHERE o.idempotency_key = ? AND o.connector = ?`).get(this.key, this.state.claim.connector);
  }

  delivery() {
    const row = this.outbox();
    if (this.state.claim && this.state.delivery === 'sent' && row?.status !== 'SENT') return 'uncertain';
    if (row?.status === 'SENT' || this.state.delivery === 'sent') {
      return this.state.claim?.version === this.version && this.state.claim?.purpose === 'final' ? 'sent' : 'needs_confirmation';
    }
    if (row?.status === 'FAILED') return 'failed';
    if (row || this.state.delivery === 'sending') return 'uncertain';
    return this.state.delivery ?? 'missing';
  }

  needsMessage() {
    return this.policy.delivery === 'required' || this.state.result?.outcome === 'alert';
  }

  status(documents = []) {
    const { rules, pending, result } = this.state;
    const delivery = this.delivery();
    const worker = this.worker();
    const missing = (this.policy.rules ?? []).slice(rules.length).map((rule) => rule.uri);
    if (this.state.failedStep === 'rules' && !missing.length) missing.push('rules');
    if (this.policy.record) {
      if (!pending?.verified) missing.push(pending?.written ? 'pending_readback' : 'pending');
      if (!result?.verified) missing.push(result?.written ? 'result_readback' : 'result');
    }
    if (['uncertain', 'needs_confirmation'].includes(delivery)) missing.push('reconcile_delivery');
    else if (delivery !== 'sent' && this.needsMessage()) missing.push('delivery');
    const check = this.service.timers.getOccurrenceCheck(this.id);
    const completed = check?.status === 'completed';
    const gaps = result?.gaps ?? [];
    const waiting = worker && worker.phase !== 'none' && !worker.canComplete;
    if (waiting) missing.push('worker');
    if (completed) missing.length = 0;
    if (!completed && !missing.length && !gaps.length) missing.push('finish');
    const status = completed ? 'completed' : !check || expired(check, this.service.clock()) ? 'expired'
      : ['uncertain', 'needs_confirmation'].includes(delivery) ? delivery
      : this.state.failedStep || delivery === 'failed' ? 'failed' : gaps.length ? 'partial' : waiting ? worker.phase : 'pending';
    const data = { occurrence_id: this.id, status, completed, rules, delivery, missing, gaps, completion: this.policy,
      ...(this.policy.record ? { uri: this.uri } : {}), ...(result && { result_version: result.sha256, outcome: result.outcome }),
      ...(check?.status === 'exhausted' && { checks_exhausted: true }),
      ...(worker && { worker: worker.phase, reason: worker.reason }),
      ...(!completed && this.state.failedStep ? { failed_step: this.state.failedStep } : {}),
      ...(this.state.outboxId ? { outbox_id: this.state.outboxId } : {}) };
    return { text: [JSON.stringify(data), ...documents].join('\n\n'), data };
  }

  deliveryKey(timer, fence, caller, final) {
    requireStep(final && timer?.occurrence_id === this.id && same(timer.delivery, this.timer.delivery)
      && caller.trace.responseSeq === fence.seq
      && caller.covers.every((row) => strictTimer(row)?.occurrence_id === this.id),
      'Use finish with a verified result and this occurrence alone.', 'timer_scope');
    this.authorize();
    return this.key;
  }

  receipt(connector, action, input, scope) {
    const target = this.timer.delivery;
    requireStep(connector === this.state.claim.connector && (target.mode === 'owner'
      ? scope.owner && scope.owner === this.state.claim.owner && scope.owner === this.service.connectors.owner(connector)?.id
      : target.chat_id === scope.chatId && !scope.unknown && !scope.threadId && !input.reply_in_thread),
      'The configured timer destination changed.', 'timer_delivery_target');
    return { occurrence: this.id, version: this.version, purpose: 'final', payload: hash(input), action };
  }

  verifySent(delivery) {
    this.active();
    this.checkWorker({ settling: true });
    const row = this.outbox();
    const { claim, outboxId } = this.state;
    const receipt = JSON.parse(row?.detail_json ?? '{}').timerReceipt;
    const original = row && this.service.store.acceptedRow(row.inbound_seq);
    const decision = this.service.resolveDecision(delivery.input, this.caller);
    const target = this.timer.delivery;
    requireStep(row?.status === 'SENT' && (!outboxId || row.id === outboxId)
      && claim.purpose === 'final' && claim.version === this.version && same(claim.worker, this.identity)
      && receipt?.occurrence === this.id && receipt.purpose === 'final' && receipt.version === this.version
      && receipt.payload === digest(row.payload_json) && receipt.action === row.action && delivery.tool === claim.tool
      && strictTimer(original)?.occurrence_id === this.id && same(strictTimer(original).delivery, target)
      && strictTimer(decision)?.occurrence_id === this.id && same(strictTimer(decision).delivery, target)
      && (this.service.hasTurnInput(decision.seq) || (this.identity && this.service.hasTurnInput(`task-report:${this.identity.reportId}`))),
      'The delivery receipt or its current authority could not be verified.', 'timer_scope');
    requireStep(claim.content === deliveryDigest(delivery.input),
      'The requested content does not match the confirmed send.', 'ambiguous_report');
    if (this.identity) {
      const { taskId, round, reportId } = this.identity;
      requireStep(same(delivery.input.task_ids, [taskId]) && same(delivery.input.report_ids, [reportId])
        && this.service.store.db.prepare(`SELECT 1 FROM task_report_deliveries d
          JOIN task_reports r ON r.id = d.report_id WHERE d.outbox_id = ? AND r.id = ? AND r.round = ? AND r.task_id = ?`)
          .get(row.id, reportId, round, taskId), 'The bound report changed.', 'timer_scope');
    }
    // Recheck the trusted target and the full report set, even on recovery.
    requireStep(this.service.verifyTimerReceipt(this.id, delivery, this.caller, row.id) === row.id,
      'The final delivery could not be verified.', 'timer_scope');
    return row.id;
  }

  async finish(input, send) {
    const { result } = this.state;
    requireStep(prepared(this.policy, this.state) && (!this.policy.record || result?.verified),
      'Verify the required rules and records with timer_progress first.');
    const prior = this.delivery();
    requireStep(prior !== 'uncertain', 'Delivery is unconfirmed. Reconcile it before continuing.');
    this.delivering = this.needsMessage();
    this.input = input.delivery?.input ?? { decision_id: input.decision_id, decision_instance: 'timer' };
    this.recovering = prior === 'sent';
    if (!this.recovering) {
      requireStep(this.input.decision_id, 'Supply this occurrence’s decision_id.');
      this.authorize();
    } else {
      requireStep(input.delivery, 'Use the original delivery to verify its receipt.');
      this.verifySent(input.delivery);
    }
    if (result?.gaps.length || prior === 'needs_confirmation') return this.status();
    requireStep(this.delivering === Boolean(input.delivery) && !(input.delivery && input.reason),
      this.delivering ? 'A verified final delivery is required.' : 'Finish silently with decision_id and reason.');
    requireStep(this.delivering || this.policy.delivery === 'none' || result?.outcome === 'clear',
      'Conditional silence requires a verified clear result.');
    await this.verifyRules();
    if (this.policy.record) {
      this.step = 'result_readback';
      requireStep((await this.read(this.uri)).sha256 === result.sha256, 'The result record has changed. Resolve the conflict.');
    }
    this.step = 'delivery';
    let delivery;
    if (!this.recovering && this.delivering) {
      this.authorize();
      const target = this.timer.delivery;
      const connector = target.mode === 'owner' ? this.service.config.channel : target.source;
      const claim = { purpose: 'final', content: deliveryDigest(input.delivery.input),
        worker: this.identity, connector, tool: input.delivery.tool,
        ...(target.mode === 'owner' && { owner: this.service.connectors.owner(connector)?.id }) };
      claim.version = this.resultVersion(claim);
      await this.save({ delivery: 'sending', attempt: (this.state.attempt ?? 0) + 1, claim });
      try {
        this.authorize();
        delivery = await send(this);
      } finally {
        // An interrupted call leaves 'sending' in durable state. Only the live
        // pre-reservation failure path knows that no provider call took place.
        const row = this.outbox();
        if ((!row && !this.reserved) || row?.status === 'FAILED') {
          await this.save({ delivery: this.service.config.dryRun ? null : 'failed' });
        }
      }
      if (delivery?.data?.dry_run) return { text: 'Simulated delivery. The occurrence remains pending.',
        data: { ...delivery.data, occurrence_id: this.id, completed: false } };
    }

    let outboxId = null;
    let reports;
    this.step = 'receipt';
    if (this.delivering) {
      outboxId = this.verifySent(input.delivery);
      if (this.state.delivery !== 'sent') {
        await this.save({ delivery: 'sent', outboxId });
        this.verifySent(input.delivery);
      }
    } else {
      requireStep(!this.state.delivery && !this.state.claim, 'Reconcile the previous send before finishing silently.');
      this.authorize();
      if (this.report) {
        reports = this.service.tasks.reportTargets({ taskIds: [this.report.task_id], reportIds: [this.report.id],
          seqs: [this.row.seq], by: 'stay_silent', strict: true });
        requireStep(reports.length === 1 && reports[0].id === this.report.id, 'The selected report has changed.');
      }
    }

    this.step = 'finish';
    const completed = await this.service.timers.markOccurrenceCompleted(this.id, this.state.version);
    requireStep(completed?.status === 'completed', 'The occurrence changed. Do not resend.', 'inactive_occurrence');
    const evidence = { occurrenceId: this.id, outcome: outboxId ? 'delivered' : 'verified_silent',
      contractVersion: this.policy.version ?? 1, requirements: hash(this.policy), resultVersion: this.version,
      worker: this.identity, outboxId };
    this.service.store.transaction(() => {
      if (!outboxId) {
        if (reports) this.service.tasks.bindReports(reports, { by: 'stay_silent', final: true });
        this.service.store.recordDecision({ row: this.row, outcome: 'silent' });
      }
      this.service.store.recordActivity({ eventKey: `timer-completed:${this.id}`, kind: 'timer.completed',
        status: 'COMPLETED', summary: outboxId ? 'Verified final delivery.' : 'Verified silent completion.',
        outboxId, metadata: evidence });
    });
    return {
      text: `Timer occurrence completed: occurrence_id=${this.id}.` + (this.recovering ? ' Earlier delivery verified. No new message sent.' : ''),
      data: { ...delivery?.data, occurrence_id: this.id, completed: true, status: 'completed', outcome: evidence.outcome,
        ...(this.recovering && { duplicate: true, previously_delivered: true, outbox_id: outboxId }) },
    };
  }
}
