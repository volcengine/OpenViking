// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Regression cases for the create_timer calls that took several attempts on a
// live instance: a once schedule without run_at, an interval given in minutes,
// and a delivery copied from finish_timer_occurrence. Each one must be refused
// in one call, with the shape to copy, and without touching the timer store.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { Store } from '../src/store.mjs';
import { TimerRepository } from '../src/timers.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeConnectors } from './action-fixture.mjs';

const TOKEN = 'runtime-token';
const OWNER = { id: 'ou_owner12345678', target: { user_id: 'ou_owner12345678' } };
const CHAT_ID = 'oc_timer_setup123';
const NOW = 1_790_000_000_000;
const REQUEST = {
  decision_id: 'evt-timer-request',
  title: '导入 slxhelp 文档',
  text: '导入完成后报告文件数',
  timezone: 'Asia/Shanghai',
};
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timer-input-'));
  const store = new Store(path.join(directory, 'state.sqlite3'), logger);
  store.initializeCognition('codex', TOKEN);
  const connectors = fakeConnectors({ ids: ['lark'], owners: { lark: OWNER } });
  const repository = new TimerRepository(store.db);
  let wakeups = 0;
  const service = new ActionService({
    config: {
      workspace: path.join(directory, 'workspace'),
      tempDir: path.join(directory, 'tmp'),
      maxReplyChars: 1_000,
      channel: 'lark',
    },
    store,
    connectors,
    logger,
    timers: repository,
    clock: () => NOW,
    onTimersChanged: () => { wakeups += 1; },
  });
  fs.mkdirSync(path.join(directory, 'workspace'));
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const accept = (eventId = 'evt-timer-request') => store.ingest(chatEvent({
    messageId: `om_${eventId.replace(/[^A-Za-z0-9]/g, '_')}`,
    eventId,
    chatId: CHAT_ID,
    chatType: 'p2p',
  }));
  accept();
  return {
    repository,
    accept,
    wakeups: () => wakeups,
    call: (input) => service.call('create_timer', input, { authority: TOKEN }),
  };
}

function refuses(context, input, checks) {
  return context.call(input).then(
    () => assert.fail(`create_timer accepted ${JSON.stringify(input)}`),
    (error) => {
      assert.equal(error.code, 'invalid_input');
      for (const check of checks) {
        if (check instanceof RegExp) assert.match(error.message, check);
        else if (typeof check === 'function') check(error.message);
        else assert.ok(error.message.includes(check), `${error.message} is missing ${check}`);
      }
      return error;
    },
  );
}

describe('create_timer input self-check', () => {
  it('names the missing run_at of a once timer and shows a shape to copy', async (t) => {
    const context = setup(t);
    await refuses(context, { ...REQUEST, schedule: { type: 'once' }, delivery: { mode: 'owner' } }, [
      /schedule\.run_at must be an ISO time/,
      /"type":"once","run_at":"2026-12-05T09:00:00\+08:00"/,
      /got undefined/,
    ]);
    assert.equal(context.repository.listActive().length, 0);
    assert.equal(context.wakeups(), 0);
  });

  it('turns an interval in minutes into the milliseconds it means', async (t) => {
    const context = setup(t);
    await refuses(context, {
      ...REQUEST,
      schedule: { type: 'interval', minutes: 10 },
      delivery: { mode: 'owner' },
    }, [
      /schedule\.interval_ms must be a positive integer/,
      /"minutes" is not a field here/,
      /"interval_ms":600000/,
    ]);
    assert.equal(context.repository.listActive().length, 0);
  });

  it('refuses the finish_timer_occurrence delivery shape and says where it belongs', async (t) => {
    const context = setup(t);
    await refuses(context, {
      ...REQUEST,
      schedule: { type: 'once', run_at: '2026-12-04T18:00:00Z' },
      delivery: { tool: 'send_message', input: { chat_id: CHAT_ID, markdown: '结果' } },
    }, [
      /delivery must be \{mode:"owner"\} or \{mode:"chat", source, chat_id\}/,
      /finish_timer_occurrence/,
      /"mode":"chat","source":"lark","chat_id":"oc_\.\.\."/,
    ]);
    assert.equal(context.repository.listActive().length, 0);
  });

  it('reports a bad schedule and a bad delivery in the same call', async (t) => {
    const context = setup(t);
    await refuses(context, {
      ...REQUEST,
      schedule: { type: 'interval', minutes: 10 },
      delivery: { tool: 'send_message', input: {} },
    }, [/create_timer input is invalid/, /schedule\.interval_ms/, /delivery must be/]);
    assert.equal(context.repository.listActive().length, 0);
  });

  it('names the field a chat delivery is missing', async (t) => {
    const context = setup(t);
    await refuses(context, {
      ...REQUEST,
      schedule: { type: 'daily', time: '09:30' },
      delivery: { mode: 'chat', source: 'lark' },
    }, [/delivery\.mode "chat" needs chat_id/]);
    assert.equal(context.repository.listActive().length, 0);
  });

  it('lists every schedule type and example for an unknown type', async (t) => {
    const context = setup(t);
    await refuses(context, {
      ...REQUEST,
      schedule: { type: 'cron', expression: '*/10 * * * *' },
      delivery: { mode: 'owner' },
    }, [
      /schedule\.type must be once, interval, daily, or weekly; got "cron"/,
      /"type":"once"/,
      /"type":"interval"/,
      /"type":"daily"/,
      /"type":"weekly"/,
    ]);
  });

  it('shows the quoted HH:mm shape when the daily time is not one', async (t) => {
    const context = setup(t);
    await refuses(context, {
      ...REQUEST,
      schedule: { type: 'daily', time: '9点半' },
      delivery: { mode: 'owner' },
    }, [/schedule\.time must be HH:mm/, /"time":"09:30"/, /got "9点半"/]);
  });

  it('asks a weekly schedule for its days and shows the 0-6 range', async (t) => {
    const context = setup(t);
    await refuses(context, {
      ...REQUEST,
      schedule: { type: 'weekly', time: '09:30' },
      delivery: { mode: 'owner' },
    }, [/weekly schedule needs day_of_week or days/, /0 = Sunday through 6 = Saturday/, /"days":\[1,3,5\]/]);
  });

  it('shows a valid timezone name when the one given is unknown', async (t) => {
    const context = setup(t);
    await refuses(context, {
      ...REQUEST,
      schedule: { type: 'daily', time: '09:30', timezone: 'Asia/Shangai' },
      delivery: { mode: 'owner' },
    }, [/timezone is invalid/, /example: "Asia\/Shanghai"/, /got "Asia\/Shangai"/]);
  });

  it('still creates the timer once the shape is right', async (t) => {
    const context = setup(t);
    // The third call from the reported session, which worked.
    const created = await context.call({
      ...REQUEST,
      schedule: { type: 'once', run_at: '2026-12-04T18:00:00Z' },
      delivery: { mode: 'chat', source: 'lark', chat_id: CHAT_ID },
    });
    assert.equal(created.data.duplicate, false);
    assert.deepEqual(created.data.schedule, {
      type: 'once', run_at_ms: Date.parse('2026-12-04T18:00:00Z'), run_at: '2026-12-04T18:00:00.000Z',
    });
    assert.deepEqual(created.data.delivery, { mode: 'chat', source: 'lark', chat_id: CHAT_ID });
    assert.equal(context.repository.listActive().length, 1);
    assert.equal(context.wakeups(), 1);
  });

  it('accepts the interval, daily and weekly shapes the errors advertise', async (t) => {
    const context = setup(t);
    for (const schedule of [
      { type: 'interval', interval_ms: 600000 },
      { type: 'daily', time: '09:30', timezone: 'Asia/Shanghai' },
      { type: 'weekly', time: '09:30', days: [1, 3, 5], timezone: 'Asia/Shanghai' },
    ]) {
      const decisionId = `evt-${schedule.type}`;
      context.accept(decisionId);
      const created = await context.call({
        ...REQUEST, decision_id: decisionId, schedule, delivery: { mode: 'owner' },
      });
      assert.equal(created.data.schedule.type, schedule.type);
    }
    assert.equal(context.repository.listActive().length, 3);
  });
});
