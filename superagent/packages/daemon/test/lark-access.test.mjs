// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';

import { larkMessageAccess } from '../src/lark-access.mjs';

const config = { connectors: ['lark'], larkCliBin: 'lark-cli', profile: 'superagent-asd' };

test('whose messages are read follows the owner\'s login, and a login that cannot be read takes nothing away', async () => {
  const user = (value) => JSON.stringify({ identities: { bot: { status: 'ready' }, user: value } });
  for (const [error, stdout, access] of [
    [null, user({ openId: 'ou_1', scope: 'offline_access search:message' }), 'owner'],
    [null, user({ openId: 'ou_1', scope: 'offline_access docx:document:readonly' }), 'bot'],
    [null, user({ status: 'missing', openId: 'ou_1' }), 'bot'],
    [new Error('timed out'), '', 'owner'],
    [null, 'not json', 'owner'],
  ]) {
    const calls = [];
    const exec = (bin, args, options, done) => { calls.push([bin, ...args]); done(error, stdout); };
    assert.equal(await larkMessageAccess(config, { exec }), access);
    assert.deepEqual(calls, [['lark-cli', '--profile', 'superagent-asd', 'auth', 'status', '--json']]);
  }
  assert.equal(await larkMessageAccess({ connectors: ['weixin'] }, { exec: () => assert.fail('no Feishu to ask') }), 'owner');
});
