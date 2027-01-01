// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ActionService } from '../src/actions/service.mjs';
import { Store } from '../src/store.mjs';
import { TimerRepository } from '../src/timers.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeConnectors } from './action-fixture.mjs';

export const TOKEN = 'runtime-token';
export const OWNER = { id: 'ou_owner12345678', target: { user_id: 'ou_owner12345678' } };
export const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

export function setup(t, { now = 1_790_000_000_000, run = null, ids = ['lark'], channel = 'lark' } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'timers-'));
  const store = new Store(path.join(directory, 'state.sqlite3'), logger);
  store.initializeCognition('codex', TOKEN);
  const connectors = fakeConnectors({ run, ids, owners: { [channel]: OWNER } });
  const repository = new TimerRepository(store.db);
  let wakeups = 0;
  let currentInput;
  const service = new ActionService({
    config: {
      workspace: path.join(directory, 'workspace'),
      tempDir: path.join(directory, 'tmp'),
      maxReplyChars: 1_000,
      channel,
    },
    store,
    connectors,
    logger,
    timers: repository,
    hasTurnInput: (seq) => seq === currentInput,
    clock: typeof now === 'function' ? now : () => now,
    onTimersChanged: () => { wakeups += 1; },
  });
  fs.mkdirSync(path.join(directory, 'workspace'));
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const call = (tool, input = {}) => service.call(tool, input, { authority: TOKEN });
  const admit = (event) => {
    const row = store.ingest(event).inbound;
    currentInput = row.seq;
    return row;
  };
  const acceptChat = (fields = {}) => admit(chatEvent({
    messageId: 'om_timer_request123',
    eventId: 'evt-timer-request',
    chatId: 'oc_timer_setup123',
    chatType: 'p2p',
    senderId: OWNER.id,
    ...fields,
  }));
  return { store, connectors, repository, service, call, acceptChat, admit, wakeups: () => wakeups };
}
