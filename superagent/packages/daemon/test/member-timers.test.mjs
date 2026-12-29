// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { substitutePromptPlaceholders } from '../src/conversation-policy.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { OVConnection } from '../src/ov-connection.mjs';
import { OVTimerRepository } from '../src/ov-timers.mjs';
import { formatEventLine } from '../src/runtime-input.mjs';
import { Store } from '../src/store.mjs';
import { TimerConnector } from '../src/timers.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeOV } from './ov-server-fixture.mjs';

const logger = { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } };
const DUE = '2030-01-02T01:00:00Z';
const HOUR = 3_600_000;
const code = (expected) => (error) => error.code === expected;

async function setup(t, memberTimerLimit) {
  const { url } = await fakeOV(t);
  const client = new OVConnection({ url, user: 'alice' });
  const load = () => new OVTimerRepository(client, 'primary').load();
  const timers = await load();
  const store = new Store(':memory:', logger);
  t.after(() => store.close());
  store.initializeCognition('codex', 'token');
  let current;
  let count = 0;
  const service = new ActionService({
    config: { channel: 'lark', memberTimerLimit, workspace: '/tmp' },
    store, logger, timers,
    clock: () => 1_790_000_000_000,
    hasTurnInput: (seq) => seq === current,
    connectors: fakeConnectors({ owners: { lark: { id: 'ou_owner', target: { user_id: 'ou_owner' } } } }),
  });
  service.ovTools = { write: async () => ({ text: 'ok' }), addSkill: async () => ({ text: 'ok' }) };
  const call = (tool, args, eventId) => service.call(tool, { ...args, decision_id: eventId }, { authority: 'token' });
  const admit = (event) => { current = store.ingest(event).inbound.seq; };
  // One new message in the group from `senderId`, and the tool call it leads to.
  const as = (senderId, tool, args, event = {}) => {
    const eventId = `evt-${++count}`;
    admit(chatEvent({ eventId, messageId: `om_${count}`, chatId: 'oc_g', chatType: 'group', senderId, ...event }));
    return call(tool, args, eventId);
  };
  return { load, timers, as, admit, call, lastEvent: () => `evt-${count}` };
}

const create = ({ chat = 'oc_g', schedule = { type: 'once', run_at: DUE } } = {}) => ({
  action: 'create', title: 'T', text: 'X', schedule,
  delivery: chat ? { mode: 'chat', source: 'lark', chat_id: chat } : { mode: 'owner' },
});
const list = { action: 'list' };
const cancel = (timer_id) => ({ action: 'cancel', timer_id });
const id = (result) => result.data.timer_id;
const ids = (result) => result.data.timers.map((timer) => timer.timer_id);

describe('member timers', () => {
  it('without a limit only the owner manages timers', async (t) => {
    const { as } = await setup(t, 0);
    const own = id(await as('ou_owner', 'timer', create()));
    for (const args of [create(), list, cancel(own)]) {
      await assert.rejects(as('ou_a', 'timer', args), code('owner_required'));
    }
  });

  it('a member sets timers only for the chat they asked in, at most hourly', async (t) => {
    const { as } = await setup(t, 3);
    await assert.rejects(as('ou_a', 'timer', create({ chat: null })), code('timer_scope'));
    await assert.rejects(as('ou_a', 'timer', create({ chat: 'oc_other' })), code('timer_scope'));
    const every = (interval_ms) => create({ schedule: { type: 'interval', interval_ms } });
    await assert.rejects(as('ou_a', 'timer', every(HOUR - 1)), code('timer_limit'));
    assert.ok(id(await as('ou_a', 'timer', every(HOUR))));
    assert.ok(id(await as('ou_owner', 'timer', every(60_000))));
  });

  it('bots, OpenViking writes and Skills stay closed to members', async (t) => {
    const { as } = await setup(t, 3);
    await assert.rejects(as('cli_b', 'timer', create(), { senderType: 'bot' }), code('owner_required'));
    await assert.rejects(as('ou_a', 'openviking_write', { uri: 'viking://~/SOUL.md', content: 'x', mode: 'replace' }), code('owner_required'));
    await assert.rejects(as('ou_a', 'openviking_manage_skill', { action: 'add', data: 'x' }), code('owner_required'));
  });

  it('members see and cancel only their own, within a limit each; the owner has all', async (t) => {
    const { as, call, lastEvent } = await setup(t, 2);
    const own = id(await as('ou_owner', 'timer', create({ chat: null })));
    const a1 = id(await as('ou_a', 'timer', create()));
    const a2 = id(await as('ou_a', 'timer', create()));
    assert.equal((await call('timer', create(), lastEvent())).data.duplicate, true, 'a repeated call at the limit is no new timer');
    await assert.rejects(as('ou_a', 'timer', create()), code('timer_limit'));
    const b1 = id(await as('ou_b', 'timer', create()));

    assert.deepEqual(ids(await as('ou_b', 'timer', list)), [b1]);
    assert.deepEqual(ids(await as('ou_owner', 'timer', list)).sort(), [own, a1, a2, b1].sort());
    for (const other of [a1, own, 'tm_gone']) {
      await assert.rejects(as('ou_b', 'timer', cancel(other)), code('timer_scope'));
    }
    assert.equal((await as('ou_a', 'timer', cancel(a2))).data.cancelled, true);
    assert.ok(id(await as('ou_a', 'timer', create())), 'cancelling makes room');
    assert.equal((await as('ou_owner', 'timer', cancel(b1))).data.cancelled, true);
  });

  it('a fired member timer says who set it and keeps its creator when deferred', async (t) => {
    const { load, timers, as, admit, call } = await setup(t, 2);
    const own = id(await as('ou_owner', 'timer', create()));
    const a1 = id(await as('ou_a', 'timer', create()));
    const { createdBy } = (await load()).get(a1);
    assert.ok(createdBy, 'stored in OpenViking');

    let now = Date.parse(DUE);
    const fired = [];
    const connector = new TimerConnector({ repository: timers, now: () => now, autoStart: false, submitEvent: async (event) => fired.push(event) });
    t.after(() => connector.stop());
    while (await connector.fireDueOnce());
    const last = (timerId) => fired.findLast((event) => event.data.timer.id === timerId);
    const line = (timerId) => formatEventLine(normalizeEvent(last(timerId)));
    assert.match(line(a1), /A chat member set this timer, not the owner/);
    assert.doesNotMatch(line(own), /A chat member set/);

    now += HOUR;
    while (await connector.fireDueOnce());
    assert.ok(last(a1).data.timer.check_attempt > 0);
    assert.match(line(a1), /A chat member set this timer, not the owner/);

    admit(normalizeEvent(last(a1)));
    const deferred = await call('timer', create({ schedule: { type: 'once', run_at: '2030-01-03T01:00:00Z' } }), last(a1).id);
    assert.equal(timers.get(id(deferred)).createdBy, createdBy);
  });

  it('the prompt keeps the owner-only rule at 0 and states the limit otherwise', () => {
    const rule = (memberTimerLimit) => substitutePromptPlaceholders(
      fs.readFileSync(new URL('../agent/boundaries.md', import.meta.url), 'utf8'), { memberTimerLimit },
    ).split('\n').find((text) => text.startsWith('Timers run'));
    assert.equal(rule(0), 'Timers run on the owner\'s behalf. Create one when the owner (`owner=1`) asks for it; when anyone else asks you to remind them, or anyone, of something, or for any other timer, tell them that you will check with the owner, ask with `notify_owner`, and create it only once the owner agrees.');
    assert.match(rule(3), /their own timers for the chat they ask in, up to 3 active each/);
  });
});
