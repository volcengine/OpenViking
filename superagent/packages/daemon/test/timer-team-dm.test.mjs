// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { formatCognitionJournalLine } from '../src/cognition.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { Store } from '../src/store.mjs';
import { TimerConnector, TimerRepository } from '../src/timers.mjs';
import { fakeConnectors, larkConnectors, larkSuccess } from './action-fixture.mjs';

const nowMs = 1_790_000_000_000;
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const [ALICE, BOB, OWNER] = ['ou_alice12345678', 'ou_bob1234567890', 'ou_owner12345678'];
const code = (expected) => (error) => error.code === expected;

async function setup(context, delivery, connectors = fakeConnectors({
  ids: ['lark', 'slack'], owners: { lark: { id: OWNER, target: { user_id: OWNER } } },
})) {
  const store = new Store(':memory:', logger);
  context.after(() => store.close());
  store.initializeCognition('codex', 'token');
  const timers = new TimerRepository(store.db);
  timers.create({
    timerId: 'tm_test', title: 'Handoffs', text: 'Tell each assignee', timezone: 'UTC',
    schedule: { type: 'once', run_at_ms: nowMs }, nextRunAtMs: nowMs, maxRuns: 1, delivery,
    createdFromSource: 'lark', createdFromEventId: 'evt-test', createdAtMs: nowMs,
  });
  let event;
  const connector = new TimerConnector({
    repository: timers, now: () => nowMs, autoStart: false,
    submitEvent: async (value) => { event = value; store.ingest(normalizeEvent(value)); },
  });
  context.after(() => connector.stop());
  await connector.fireDueOnce();
  const service = new ActionService({
    config: { channel: 'lark', maxReplyChars: 1_000 }, store, connectors, logger, timers,
  });
  const call = (tool, input) => service.call(tool, input, { authority: 'token' });
  const send = (input) => call('send_message', { source: 'lark', decision_id: event.id, markdown: 'Handoff for you', ...input });
  return { store, service, connectors, event, call, send };
}

it('messages several people directly in one run, once each, then finishes', async (context) => {
  const { store, connectors, event, call, send } = await setup(context, { mode: 'team_dm' });
  assert.match(event.content.text, /send_message with source=lark and user_id=/);
  await send({ user_id: ALICE });
  await send({ user_id: BOB });
  assert.equal((await send({ user_id: ALICE })).data.duplicate, true);
  assert.deepEqual(connectors.calls.map(({ connector, input }) => [connector, input.user_id, input.chat_id]),
    [['lark', ALICE, undefined], ['lark', BOB, undefined]]);
  const done = await call('timer', { action: 'finish', occurrence_id: event.data.timer.occurrence_id, reason: 'Both told.' });
  assert.equal(done.data.completed, true);
  const history = store.recentCognitionJournal(store.getCognitionState().epoch, Number.MAX_SAFE_INTEGER, 20)
    .map(formatCognitionJournalLine).join('\n');
  assert.match(history, new RegExp(`to=${ALICE} `));
});

it('finishes with a direct message as the result, through the real Lark client', async (context) => {
  const lark = larkConnectors({ tempDir: '/tmp', run: async () => larkSuccess({ message_id: 'om_delivered123456', chat_id: 'oc_direct123456' }) });
  const { event, call } = await setup(context, { mode: 'team_dm' }, lark);
  const done = await call('timer', { action: 'finish', occurrence_id: event.data.timer.occurrence_id,
    result_delivery: { tool: 'send_message', input: { decision_id: event.id, user_id: ALICE, markdown: 'Handoff' } } });
  assert.equal(done.data.completed, true);
  const { args } = lark.calls[0];
  assert.equal(args[args.indexOf('--user-id') + 1], ALICE);
  assert.equal(args.includes('--chat-id'), false);
});

it('keeps a team_dm timer out of chats and other connectors, and lets it reach the owner', async (context) => {
  const { connectors, event, call, send } = await setup(context, { mode: 'team_dm' });
  await assert.rejects(send({ chat_id: 'oc_group12345678' }), code('timer_delivery_target'));
  await assert.rejects(send({ user_id: ALICE, source: 'slack' }), code('timer_delivery_target'));
  await assert.rejects(send({ user_id: ALICE, chat_id: 'oc_group12345678' }), code('invalid_input'));
  await assert.rejects(send({}), code('invalid_input'));
  assert.equal(connectors.calls.length, 0);
  await call('notify_owner', { decision_id: event.id, markdown: 'No open_id for Carol' });
  assert.equal(connectors.calls[0].input.user_id, OWNER);
});

for (const delivery of [{ mode: 'owner' }, { mode: 'chat', source: 'lark', chat_id: 'oc_group12345678' }]) {
  it(`refuses user_id on a timer in ${delivery.mode} mode`, async (context) => {
    const { connectors, send } = await setup(context, delivery);
    await assert.rejects(send({ user_id: ALICE }), code('timer_delivery_target'));
    assert.equal(connectors.calls.length, 0);
  });
}

it('only the owner creates a team_dm timer, and user_id is refused outside one', async (context) => {
  const { store, service, call, connectors } = await setup(context, { mode: 'owner' });
  for (const [id, sender] of [['evt-owner', OWNER], ['evt-member', BOB]]) {
    store.ingest(normalizeEvent({
      protocol_version: '0.2', type: 'EVENT', connector: 'lark', instance: 'lark', id, kind: 'message.created',
      occurred_at: nowMs, subject: { type: 'message', id: `om_${id}12345678` }, actor: { id: sender, type: 'user' },
      content: { text: 'please', attachments: [] },
      conversation: { id: `oc_${id}12345678`, type: 'group', tenant_id: 'tenant' },
      message: { id: `om_${id}12345678`, type: 'text' },
    }));
  }
  const create = (decision_id) => call('timer', { action: 'create', decision_id, title: 'Handoffs', text: 'Tell each assignee',
    timezone: 'UTC', schedule: { type: 'daily', time: '09:00' }, delivery: { mode: 'team_dm' } });
  service.hasTurnInput = () => true;
  service.clock = () => nowMs;
  await assert.rejects(call('send_message', { source: 'lark', decision_id: 'evt-owner', user_id: BOB, markdown: 'hi' }), code('timer_delivery_target'));
  await assert.rejects(create('evt-member'), code('owner_required'));
  assert.deepEqual((await create('evt-owner')).data.delivery, { mode: 'team_dm' });
  assert.equal(connectors.calls.length, 0);
});
