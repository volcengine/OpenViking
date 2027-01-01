// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';

import { larkMessageAccess, larkMessageAccessAtStart } from '../src/lark-access.mjs';

const config = { connectors: ['lark'], larkCliBin: 'lark-cli', profile: 'superagent-asd' };

test('whose messages are read follows the owner\'s login, and a lost token only needs its owner to authorize again', async () => {
  const user = (value) => JSON.stringify({ identities: { bot: { status: 'ready' }, user: value } });
  for (const [error, stdout, access] of [
    [null, user({ openId: 'ou_1', scope: 'offline_access search:message' }), 'owner'],
    [null, user({ openId: 'ou_1', scope: 'offline_access docx:document:readonly' }), 'bot'],
    [null, user({ openId: 'ou_1', scope: 'offline_access im:message.p2p_msg:get_as_user' }), 'owner'],
    [null, user({ status: 'missing', openId: 'ou_1' }), 'owner'],
    [null, user({ status: 'missing' }), 'bot'],
    [new Error('timed out'), '', null],
    [null, 'not json', null],
  ]) {
    const calls = [];
    const exec = (bin, args, options, done) => { calls.push([bin, ...args]); done(error, stdout); };
    assert.equal(await larkMessageAccess(config, { exec }), access);
    assert.deepEqual(calls, [['lark-cli', '--profile', 'superagent-asd', 'auth', 'status', '--json']]);
  }
  assert.equal(await larkMessageAccess({ connectors: ['weixin'] }, { exec: () => assert.fail('no Feishu to ask') }), 'owner');
});

test('at start it is asked once more when there is no answer, and no longer after that', async () => {
  for (const [answers, access, asked] of [[['bot'], 'bot', 1], [[null, 'owner'], 'owner', 2], [[null, null, 'owner'], null, 2]]) {
    let calls = 0;
    assert.equal(await larkMessageAccessAtStart(config, { read: async () => answers[calls++], retryMs: 1 }), access);
    assert.equal(calls, asked);
  }
});
