// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';

import { applyLarkMessageAccess, larkMessageAccess } from '../src/lark-access.mjs';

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

test('without an answer it reads as the bot, and asks again until there is one', async () => {
  const answers = [null, null, 'owner'];
  const config = {};
  await applyLarkMessageAccess(config, { read: async () => answers.shift(), retryMs: 1 });
  assert.equal(config.larkMessageAccess, 'bot');
  for (let waited = 0; answers.length && waited < 1_000; waited += 5) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.equal(config.larkMessageAccess, 'owner');
});

test('it stops asking after the last retry and stays the bot', async () => {
  let asked = 0;
  const config = {};
  await applyLarkMessageAccess(config, { read: async () => { asked += 1; return null; }, retryMs: 1, retries: 2 });
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.equal(asked, 3);
  assert.equal(config.larkMessageAccess, 'bot');
});
