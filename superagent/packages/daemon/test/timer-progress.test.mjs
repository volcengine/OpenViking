// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { OVConnection } from '../src/ov-connection.mjs';
import { OVTimerRepository } from '../src/ov-timers.mjs';
import { OVToolClient } from '../src/ov-tools.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { Store } from '../src/store.mjs';
import { TimerConnector, TimerRepository, timerRecordUri } from '../src/timers.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeOV } from './ov-server-fixture.mjs';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const owner = { id: 'ou_owner12345678', target: { user_id: 'ou_owner12345678' } };
const rule = 'viking://resources/rules.md';
const sha256 = createHash('sha256').update('Instructions').digest('hex');
const now = 1_790_000_000_000;

async function setup(t, backend, { run, compactTools = true, rules = [{ uri: rule, sha256 }], completion = { rules, record: 'openviking', delivery: 'required' }, noOV = false } = {}) {
  const store = new Store(':memory:', logger);
  t.after(() => store.close());
  store.initializeCognition('codex', 'token');
  const { state, url } = await fakeOV(t);
  state.files.set(rule, 'Instructions');
  const ovTools = new OVToolClient({});
  ovTools.connection = new OVConnection({ url, user: 'owner' });
  const repository = async () => backend === 'sqlite' ? new TimerRepository(store.db)
    : new OVTimerRepository(ovTools.connection, 'primary').load();
  const connectors = fakeConnectors({ owners: { lark: owner }, run });
  let current;
  const admit = (event) => { current = store.ingest(event).inbound.seq; };
  const service = new ActionService({
    config: { channel: 'lark', maxReplyChars: 1000, compactTools },
    store, logger, timers: await repository(), connectors, ovTools: noOV ? null : ovTools,
    hasTurnInput: (seq) => seq === current, clock: () => now,
  });
  const call = (tool, input) => service.call(tool, input, { authority: 'token' });
  admit(chatEvent({ messageId: 'om_request123', eventId: 'evt-request', chatId: 'oc_test123', senderId: owner.id }));
  const definition = {
    title: 'Review', text: 'Report any gaps', timezone: 'UTC', decision_id: 'evt-request',
    schedule: { type: 'once', run_at: new Date(now).toISOString() }, delivery: { mode: 'owner' },
    completion,
  };
  const created = compactTools ? await call('timer', { action: 'create', ...definition }) : await call('create_timer', definition);
  const restart = async () => { service.timers = await repository(); };
  await restart();
  const fire = (at) => new TimerConnector({
    repository: service.timers, now: () => at, logger, autoStart: false,
    submitEvent: (event) => admit(normalizeEvent(event)),
  }).fireDueOnce();
  assert.equal(await fire(now), true);
  const id = `${created.data.timer_id}:${now}`;
  const uri = timerRecordUri(id);
  const decision = { decision_id: `timer:${id}` };
  const progress = (action, options) => call('timer_progress', { action, occurrence_id: id, ...decision, ...options });
  const finish = (markdown = 'Summary') => {
    const delivery = { tool: 'notify_owner', input: { ...decision, markdown } };
    return compactTools ? call('timer', { action: 'finish', occurrence_id: id, result_delivery: delivery })
      : call('finish_timer_occurrence', { occurrence_id: id, delivery });
  };
  const next = async () => {
    assert.equal(await fire(now + 300_000), true);
    decision.decision_id = `timer-check:${id}:1`;
  };
  const writes = () => state.requests.filter((request) => request.body?.uri === uri).length;
  const silent = () => {
    const input = { occurrence_id: id, ...decision, reason: 'Recorded' };
    return compactTools ? call('timer', { action: 'finish', ...input }) : call('finish_timer_occurrence', input);
  };
  return { progress, finish, silent, service, state, connectors, decision, uri, id, call, restart, next, writes };
}

for (const backend of ['sqlite', 'ov']) {
  describe(`${backend} timer completion rules`, () => {
    it('checks the rule version, pending and result readbacks, and final outbox receipt', async (t) => {
      const { progress, finish, service, state, connectors, decision, uri, id, call, restart } = await setup(t, backend);
      await assert.rejects(finish(), { code: 'timer_incomplete' });
      await assert.rejects(call('openviking_write', { ...decision, uri, content: 'done' }), { code: 'timer_scope' });
      await assert.rejects(call('notify_owner', { ...decision, markdown: 'done' }), { code: 'timer_scope' });
      await assert.rejects(progress('result', { content: 'done' }), { code: 'timer_incomplete' });
      state.files.set(rule, 'Wrong version');
      await assert.rejects(progress('prepare'), /SHA-256/);
      state.files.set(rule, 'Instructions');
      const ready = await progress('prepare');
      assert.match(ready.text, /Instructions/);
      assert.deepEqual(ready.data.missing, ['result', 'delivery']);
      await restart();
      assert.equal((await progress('status')).data.rules[0].sha256, sha256);
      await progress('result', { content: 'Report' });
      await assert.rejects(call('timer', { action: 'finish', occurrence_id: id, reason: 'done' }), { code: 'timer_incomplete' });
      assert.equal((await finish()).data.completed, true);
      assert.equal((await finish()).data.duplicate, true);
      assert.equal(service.timers.getOccurrenceCheck(id).status, 'completed');
      assert.equal(connectors.calls.length, 1);
    });

    it('resumes a failed readback without a second write, including on the legacy tool surface', async (t) => {
      const { progress, finish, state, service, restart, writes } = await setup(t, backend, { compactTools: false });
      await progress('prepare');
      const call = service.ovTools.call.bind(service.ovTools);
      service.ovTools.call = async (...args) => {
        const response = await call(...args);
        if (args[0] === '/api/v1/content/write') state.errors.set('GET /api/v1/content/read', 503);
        return response;
      };
      await assert.rejects(progress('result', { content: 'Report' }));
      await restart();
      assert.deepEqual((await progress('status')).data.missing, ['result_readback', 'delivery']);
      const count = writes();
      await progress('result', { content: 'Report' });
      assert.equal(writes(), count);
      assert.equal((await finish()).data.completed, true);
    });

    it('waits for all gaps to close before sending the final version', async (t) => {
      const { progress, finish, connectors, next, restart } = await setup(t, backend);
      await progress('prepare');
      await progress('result', { content: 'Partial', gaps: ['One source unavailable'] });
      const result = await finish();
      assert.equal(result.data.status, 'partial');
      assert.equal(result.data.completed, false);
      await restart();
      await next();
      assert.equal((await progress('status')).data.delivery, 'missing');
      assert.equal(connectors.calls.length, 0);
      await progress('result', { content: 'Source recovered' });
      assert.equal((await finish('Changed')).data.completed, true);
      assert.equal(connectors.calls.length, 1);
    });

    it('retries a set of rules together and never accepts a partial response as a completed read', async (t) => {
      const second = 'viking://resources/another.md';
      const { progress, state, restart, writes } = await setup(t, backend, { rules: [{ uri: rule }, { uri: second }] });
      await assert.rejects(progress('prepare'));
      assert.equal((await progress('status')).data.failed_step, 'rules');
      state.files.set(second, 'x'.repeat(16_000));
      await assert.rejects(progress('prepare'), /16000/);
      assert.equal(writes(), 0);
      state.files.set(second, 'Other instructions');
      await restart();
      const ready = await progress('prepare');
      assert.match(ready.text, /Instructions/);
      assert.match(ready.text, /Other instructions/);
      assert.equal(ready.data.rules.length, 2);
      const count = writes();
      assert.match((await progress('prepare')).text, /Instructions/);
      assert.equal(writes(), count);
    });

    it('checks the pending record before delegation and stops an earlier check starting another task', async (t) => {
      const { service, decision, call, progress, next, state, uri } = await setup(t, backend);
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'timer-task-'));
      t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
      const db = service.store.db;
      const tasks = new TaskManager({ db, inbox: { db }, executor: {}, config: { workspace }, lineFor: () => 'Review' });
      tasks.request = () => {};
      service.config.scheduler = 'workers';
      service.attachTasks(tasks, { runtime: () => 'codex', supports: (id) => id === 'codex' });
      const task = (fields = {}) => call('task', {
        action: 'create', title: 'Review', trigger_ids: [decision.decision_id], ...fields,
      });
      await assert.rejects(task(), { code: 'timer_incomplete' });
      await progress('prepare');
      await assert.rejects(task({ trigger_ids: [decision.decision_id, 'evt-request'] }), { code: 'timer_scope' });
      state.files.set(rule, 'Changed');
      await assert.rejects(task(), /SHA-256/);
      state.files.set(rule, 'Instructions');
      const file = uri.replace('~', 'user/owner');
      const pending = state.files.get(file);
      state.files.set(file, 'Changed externally');
      await assert.rejects(task(), /changed before delegation/);
      state.files.set(file, pending);
      const created = await task();
      await next();
      await assert.rejects(task(), { code: 'timer_scope' });
      await assert.rejects(call('task', { action: 'route', task_id: created.data.task_id,
        role: 'owner', trigger_ids: [decision.decision_id] }), { code: 'timer_scope' });
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 1);
      service.tasks = null;
      await assert.rejects(progress('result', { content: 'No worker' }), /active worker report/);
    });

    it('rejects cross-occurrence records, reserved writes, stale inputs and cancelled work', async (t) => {
      const { progress, service, id, uri, next, decision, call, connectors, finish } = await setup(t, backend);
      await assert.rejects(progress('prepare', { occurrence_id: 'tm_other:123' }), { code: 'timer_scope' });
      await assert.rejects(progress('prepare', { uri }), { code: 'invalid_input' });
      service.config.soulUri = uri.replace('~', 'user/owner');
      await assert.rejects(progress('prepare'), { code: 'timer_scope' });
      service.config.soulUri = null;
      await progress('prepare');
      const old = decision.decision_id;
      await next();
      await assert.rejects(progress('result', { content: 'Report', decision_id: old }), { code: 'inactive_decision' });
      await progress('result', { content: 'Report' });
      await call('timer', { action: 'cancel', timer_id: id.split(':')[0], ...decision });
      await assert.rejects(finish(), { code: 'unknown_occurrence' });
      await assert.rejects(progress('prepare'), { code: 'inactive_occurrence' });
      await assert.rejects(call('notify_owner', { ...decision, markdown: 'Report' }), { code: 'timer_scope' });
      assert.equal(connectors.calls.length, 0);
    });

    it('keeps dry runs pending and retries a definite pre-send rejection', async (t) => {
      const { progress, finish, service, connectors, restart } = await setup(t, backend);
      await progress('prepare');
      await progress('result', { content: 'Report' });
      service.config.dryRun = true;
      assert.equal((await finish()).data.completed, false);
      service.config.dryRun = false;
      connectors.available = () => false;
      await assert.rejects(finish(), { code: 'connector_unavailable' });
      await restart();
      assert.equal((await progress('status')).data.delivery, 'failed');
      connectors.available = () => true;
      assert.equal((await finish()).data.completed, true);
      assert.equal(connectors.calls.length, 1);
    });

    it('recovers a confirmed send when the receipt write failed', async (t) => {
      const { progress, finish, connectors, service, restart } = await setup(t, backend);
      await progress('prepare');
      await progress('result', { content: 'Report' });
      const save = service.timers.saveProgress.bind(service.timers);
      service.timers.saveProgress = (id, receipt) => {
        if (receipt.delivery === 'sent') throw new Error('lost receipt');
        return save(id, receipt);
      };
      await assert.rejects(finish(), /lost receipt/);
      await restart();
      await assert.rejects(finish('Changed'), { code: 'ambiguous_report' });
      assert.equal(connectors.calls.length, 1);
      assert.equal((await finish()).data.previously_delivered, true);
      assert.equal(connectors.calls.length, 1);
    });

    it('blocks interim, foreign and overlapping deliveries and rechecks cancellation before reservation', async (t) => {
      const { service, id, decision, call, progress, finish, connectors } = await setup(t, backend);
      await progress('prepare');
      await progress('result', { content: 'Report' });
      const attempt = (options) => call('timer', { action: 'finish', occurrence_id: id, result_delivery: {
        tool: 'send_message', input: { ...decision, markdown: 'Report', chat_id: 'oc_test123', ...options },
      } });
      await assert.rejects(attempt({ interim: true }), { code: 'invalid_input' });
      await assert.rejects(attempt({}), { code: 'timer_delivery_target' });
      const prepare = service.content.bind(service);
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      service.content = async (...args) => {
        entered.resolve();
        await resume.promise;
        return prepare(...args);
      };
      const first = finish();
      await entered.promise;
      await assert.rejects(finish('Changed'), { code: 'in_progress' });
      await service.timers.cancel(id.split(':')[0]);
      resume.resolve();
      await assert.rejects(first, { code: 'inactive_occurrence' });
      assert.equal(connectors.calls.length, 0);
    });

    it('does not accept a mismatched readback or a changed record at delivery', async (t) => {
      const { service, uri, state, progress, finish, connectors } = await setup(t, backend);
      const file = uri.replace('~', 'user/owner');
      const call = service.ovTools.call.bind(service.ovTools);
      let original;
      service.ovTools.call = async (...args) => {
        const response = await call(...args);
        if (args[0] === '/api/v1/content/write') {
          original = state.files.get(file);
          state.files.set(file, 'other');
        }
        return response;
      };
      await assert.rejects(progress('prepare'), /did not match/);
      assert.equal((await progress('status')).data.failed_step, 'pending_readback');
      service.ovTools.call = call;
      await assert.rejects(progress('prepare'), /did not match/);
      assert.equal(state.files.get(file), 'other');
      state.files.set(file, original);
      await progress('prepare');
      await progress('result', { content: 'Report' });
      const correct = state.files.get(file);
      state.files.set(file, 'other');
      await assert.rejects(finish(), /changed/);
      assert.equal(connectors.calls.length, 0);
      await assert.rejects(progress('result', { content: 'Report' }), /did not match/);
      assert.equal(state.files.get(file), 'other');
      state.files.set(file, correct);
      await progress('result', { content: 'Report' });
      assert.equal((await finish()).data.completed, true);
    });

    it('does not treat an earlier partial report as delivery of an updated result', async (t) => {
      const { progress, finish, connectors, service, next, id, restart } = await setup(t, backend);
      await progress('prepare');
      await progress('result', { content: 'Partial', gaps: ['Missing source'] });
      // Simulate a retained check from the old policy, which sent partial reports.
      const prior = service.timers.getOccurrenceCheck(id).progress;
      await service.timers.saveProgress(id, { ...prior, version: prior.version + 1, delivery: 'sent', outboxId: 21 });
      await restart();
      await next();
      await progress('result', { content: 'Source recovered' });
      const updated = await finish('Updated');
      assert.equal(updated.data.status, 'needs_confirmation');
      assert.equal(updated.data.completed, false);
      assert.equal(connectors.calls.length, 0);
      assert.equal(service.timers.getOccurrenceCheck(id).status, 'pending');
    });

    for (const compactTools of [true, false]) {
      it(`confirms a notification without OV or a worker (compact=${compactTools})`, async (t) => {
        const { progress, finish, service, connectors, state, id } = await setup(t, backend, {
          compactTools, noOV: true, completion: { delivery: 'required' },
        });
        assert.deepEqual((await progress('status')).data.missing, ['delivery']);
        const checked = [];
        service.verifyTimerReceipt = (occurrence, delivery, caller, outboxId) => {
          assert.equal(occurrence, id);
          assert.equal(delivery.tool, 'notify_owner');
          assert.equal(caller.authority, 'token');
          checked.push(outboxId);
          return outboxId;
        };
        const sent = await finish();
        assert.equal(sent.data.completed, true);
        assert.equal(checked.at(-1), sent.data.outbox_id);
        assert.equal(connectors.calls.length, 1);
        assert.equal(state.requests.some(({ body }) => body?.uri?.includes('/reminders/')), false);
      });

      it(`verifies record-only and conditional silence (compact=${compactTools})`, async (t) => {
        for (const delivery of ['none', 'conditional']) {
          const { progress, finish, silent, connectors, service, id } = await setup(t, backend, {
            compactTools, completion: { delivery, record: 'openviking' },
          });
          await assert.rejects(silent(), { code: 'timer_incomplete' });
          await progress('prepare');
          const clear = { content: 'Review complete' };
          if (delivery === 'conditional') {
            await assert.rejects(progress('result', clear), { code: 'invalid_input' });
            await assert.rejects(progress('result', { ...clear, outcome: 'clear' }), { code: 'invalid_input' });
            Object.assign(clear, { outcome: 'clear', basis: 'All checks recorded' });
            await assert.rejects(progress('result', { ...clear, gaps: ['Source missing'] }), { code: 'invalid_input' });
            await progress('result', { ...clear, outcome: 'incomplete', gaps: ['Missing source'] });
            assert.equal((await silent()).data.status, 'partial');
          }
          await progress('result', clear);
          await assert.rejects(finish(), { code: 'timer_incomplete' });
          assert.equal((await silent()).data.outcome, 'verified_silent');
          assert.equal(service.timers.getOccurrenceCheck(id).status, 'completed');
          assert.equal(connectors.calls.length, 0);
          const activity = service.store.db.prepare("SELECT * FROM activities WHERE kind = 'timer.completed'").get();
          assert.equal(JSON.parse(activity.detail_json).outcome, 'verified_silent');
          assert.doesNotMatch(activity.detail_json, /Review complete|All checks recorded/);
        }
      });
    }

    it('requires delivery of an alert and refuses changed rules before sending', async (t) => {
      const { state, progress, finish, silent, connectors } = await setup(t, backend, {
        completion: { record: 'openviking', rules: [{ uri: rule }], delivery: 'conditional' },
      });
      await progress('prepare');
      await progress('result', { content: 'Alert', outcome: 'alert', basis: 'Threshold reached' });
      await assert.rejects(silent(), { code: 'timer_incomplete' });
      state.files.set(rule, 'Changed');
      await assert.rejects(finish(), /Rules have changed/);
      assert.equal(connectors.calls.length, 0);
      state.files.set(rule, 'Instructions');
      await progress('prepare');
      assert.equal((await finish()).data.completed, true);
    });

    it('allows rules without a record, but cannot downgrade when OV is unavailable', async (t) => {
      const { progress, finish, writes, service } = await setup(t, backend, {
        completion: { rules: [{ uri: rule }], delivery: 'required' },
      });
      await assert.rejects(finish(), { code: 'timer_incomplete' });
      await progress('prepare');
      service.config.ovCommitOnly = true;
      await assert.rejects(finish(), { code: 'openviking_unavailable' });
      service.config.ovCommitOnly = false;
      await progress('prepare');
      assert.equal((await finish()).data.completed, true);
      assert.equal(writes(), 0);
    });

    it('settles a confirmed notice only with matching content, receipt and current authority', async (t) => {
      const { service, finish, id, connectors, restart } = await setup(t, backend, {
        noOV: true, completion: { delivery: 'required' },
      });
      service.timers.markOccurrenceCompleted = () => { throw new Error('lost settlement'); };
      await assert.rejects(finish(), /lost settlement/);
      await restart();
      await assert.rejects(finish('Changed'), { code: 'ambiguous_report' });
      const db = service.store.db;
      const row = db.prepare('SELECT * FROM outbox').get();
      const replace = db.prepare('UPDATE outbox SET payload_json = ? WHERE id = ?');
      replace.run('{}', row.id);
      await assert.rejects(finish(), { code: 'timer_scope' });
      replace.run(row.payload_json, row.id);
      const hasInput = service.hasTurnInput;
      service.hasTurnInput = () => false;
      await assert.rejects(finish(), { code: 'timer_scope' });
      service.hasTurnInput = hasInput;
      const verify = service.verifyTimerReceipt;
      service.verifyTimerReceipt = () => row.id + 1;
      await assert.rejects(finish(), { code: 'timer_scope' });
      service.verifyTimerReceipt = verify;
      assert.equal(service.timers.getOccurrenceCheck(id).status, 'pending');
      assert.equal((await finish()).data.previously_delivered, true);
      assert.equal(connectors.calls.length, 1);
    });

    it('uses the active report, rechecks it after remote reads and preserves its binding across restart', async (t) => {
      const { service, progress, id, writes, finish, restart, connectors } = await setup(t, backend);
      await progress('prepare');
      const worker = { occurrenceId: id, taskId: 't1', reportId: 14, round: 1, trusted: true,
        canResume: true, canComplete: false, reportState: 'failed', structured: true };
      service.tasks = { workerFor: () => null, timerWorkerState: () => worker };
      const decision = service.ownerOrTimerDecision.bind(service);
      service.ownerOrTimerDecision = (...args) => ({ ...decision(...args), report: {
        task_id: worker.taskId, round: worker.round, id: worker.reportId,
      } });
      const result = () => progress('result', { content: 'Done' });
      for (const phase of ['waiting', 'running', 'report_pending', 'expired', 'stopped', 'mixed', 'multiple', 'failed']) {
        worker.phase = phase;
        await assert.rejects(result(), { code: 'timer_incomplete' });
      }
      await progress('result', { content: 'Partial', gaps: ['Source unavailable'] });
      await assert.rejects(finish(), { code: 'timer_incomplete' });
      Object.assign(worker, { phase: 'report_active', reportState: 'done', canComplete: true, structured: false,
        reportId: 15, round: 2 });
      await assert.rejects(result(), { code: 'timer_incomplete' });
      worker.structured = true;
      const before = writes();
      const call = service.ovTools.call.bind(service.ovTools);
      service.ovTools.call = async (...args) => {
        const response = await call(...args);
        worker.trusted = false;
        return response;
      };
      await assert.rejects(result(), { code: 'timer_incomplete' });
      assert.equal(writes(), before);
      service.ovTools.call = call;
      worker.trusted = true;
      assert.equal((await result()).data.gaps.length, 0);
      await restart();
      service.tasks = null;
      service.ownerOrTimerDecision = decision;
      await assert.rejects(finish(), { code: 'timer_scope' });
      assert.equal(connectors.calls.length, 0);
    });

    it('reconciles a lost write response and refuses a stale pending check', async (t) => {
      const { progress, service, writes, restart, finish, connectors } = await setup(t, backend);
      await progress('prepare');
      const call = service.ovTools.call.bind(service.ovTools);
      service.ovTools.call = async (...args) => {
        const response = await call(...args);
        if (args[0] === '/api/v1/content/write') throw new Error('lost acknowledgement');
        return response;
      };
      const result = () => progress('result', { content: 'Saved' });
      await assert.rejects(result(), /lost acknowledgement/);
      const count = writes();
      await restart();
      await result();
      assert.equal(writes(), count);
      service.clock = () => now + 8 * 86_400_000;
      assert.equal((await progress('status')).data.status, 'expired');
      await assert.rejects(finish(), { code: 'inactive_occurrence' });
      assert.equal(connectors.calls.length, 0);
    });

    it('keeps a lost outbox reservation uncertain until the original receipt is available', async (t) => {
      const { service, connectors, restart, next, progress, finish } = await setup(t, backend, {
        noOV: true, completion: { delivery: 'required' },
      });
      const store = service.store;
      const settle = store.settleOutbox.bind(store);
      const update = store.db.prepare('UPDATE outbox SET idempotency_key = ? WHERE id = ?');
      let original;
      store.settleOutbox = (id, ...args) => {
        settle(id, ...args);
        original = store.db.prepare('SELECT id, idempotency_key FROM outbox WHERE id = ?').get(id);
        update.run('detached', id);
      };
      await assert.rejects(finish(), { code: 'timer_scope' });
      await restart();
      await next();
      assert.equal((await progress('status')).data.delivery, 'uncertain');
      await assert.rejects(finish('Changed'), /unconfirmed/);
      update.run(original.idempotency_key, original.id);
      assert.equal((await finish()).data.previously_delivered, true);
      assert.equal(connectors.calls.length, 1);
    });

    it('holds an uncertain send across a restart and changed text', async (t) => {
      const { progress, finish, connectors, next, restart } = await setup(t, backend, {
        run: async () => { throw new Error('timeout'); },
      });
      await progress('prepare');
      await progress('result', { content: 'Report' });
      await assert.rejects(finish(), /timeout/);
      await restart();
      await next();
      assert.equal((await progress('status')).data.delivery, 'uncertain');
      await assert.rejects(finish('Changed'), /unconfirmed/);
      assert.equal(connectors.calls.length, 1);
    });
  });
}

it('rejects aliases, traversal, duplicate and non-resource rules', async (t) => {
  for (const rules of [
    [{ uri: 'viking://user/other/resources/rules.md' }],
    [{ uri: 'viking://~/resources/superagent/primary/timers-state.json' }],
    [{ uri: 'viking://~/resources/../SOUL.md' }],
    [{ uri: 'viking://~/resources//rules.md' }],
    [{ uri: rule }, { uri: rule }],
    [{ uri: rule, sha256: 'bad' }], [],
  ]) await assert.rejects(setup(t, 'sqlite', { rules }), { code: 'invalid_input' });
});

it('requires explicit, supported conditions on both creation surfaces', async (t) => {
  for (const compactTools of [true, false]) {
    for (const completion of [{}, { rules: [{ uri: rule }] }, { delivery: 'none' }, { delivery: 'conditional' },
      { version: 2, delivery: 'required' }, { delivery: 'required', record: 'other' }]) {
      await assert.rejects(setup(t, 'sqlite', { compactTools, completion }), { code: 'invalid_input' });
    }
    await assert.rejects(setup(t, 'sqlite', { compactTools, noOV: true,
      completion: { record: 'openviking', delivery: 'required' } }), { code: 'invalid_input' });
  }
});

it('exposes only notification requirements when the router lacks OV tools', async (t) => {
  for (const compactTools of [true, false]) {
    const { service } = await setup(t, 'sqlite', { compactTools });
    const published = (name) => service.tools().find((tool) => tool.name === name);
    const create = () => published(compactTools ? 'timer' : 'create_timer');
    assert.ok(published('timer_progress'));
    assert.ok(create().inputSchema.properties.completion);
    service.config.ovCommitOnly = true;
    assert.ok(published('timer_progress'));
    assert.deepEqual(create().inputSchema.properties.completion.properties.delivery.enum, ['required']);
    assert.equal(create().inputSchema.properties.completion.properties.record, undefined);
    service.config.ovCommitOnly = false;
    service.timers = null;
    assert.equal(published('timer_progress'), undefined);
    assert.equal(create(), undefined);
  }
});
