// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readChannels } from '../src/console/status.mjs';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-identity-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const agent = { dataDir, port: 1, channel: 'lark', connectors: ['lark', 'onebot'] };
  const live = {};
  async function poll() {
    const result = await readChannels(agent, { fetchImpl: async () => Response.json({ status: 'ready', connectors: live }) });
    return Object.fromEntries(result.connectors.map(item => [item.id, item]));
  }
  function profile(id, fields) {
    const dir = path.join(dataDir, id);
    fs.mkdirSync(dir);
    const file = path.join(dir, 'state.sqlite3');
    const db = new DatabaseSync(file);
    try { db.exec('CREATE TABLE account AS SELECT 1 AS singleton, ' + fields); }
    finally { db.close(); }
    return file;
  }
  return { agent, live, poll, profile };
}

test('repeated polls skip local identities when live fields suffice, even without a Slack nickname', async t => {
  const { agent, live, poll, profile } = fixture(t);
  agent.connectors.push('slack', 'qq', 'telegram', 'dingtalk');
  for (const id of ['slack', 'qq', 'telegram', 'onebot']) profile(id, "'unused' AS other");
  for (const id of agent.connectors) live[id] = { account: id + '-live' };
  live.onebot.nickname = 'Live';
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  const read = t.mock.method(fs, 'readFileSync');
  const stat = t.mock.method(fs.promises, 'stat');
  for (let i = 0; i < 2; i++) {
    const items = await poll();
    assert.equal(items.onebot.nickname, 'Live');
    for (const id of agent.connectors) assert.equal(items[id].account, id + '-live');
  }
  assert.equal(close.mock.callCount(), 0);
  assert.equal(stat.mock.callCount(), 0);
  assert.ok(!read.mock.calls.some(({ arguments: [file] }) => file === path.join(agent.dataDir, 'dingtalk.json')));
});

test('OneBot fills only the missing field, including when the other column is unavailable', async t => {
  const { live, poll, profile } = fixture(t);
  const file = profile('onebot', "'Alice' AS self_name");
  live.onebot = { account: ' 123 ', nickname: ' ' };
  const first = (await poll()).onebot;
  assert.equal(first.account, '123');
  assert.equal(first.nickname, 'Alice');
  const db = new DatabaseSync(file);
  try { db.exec("DROP TABLE account; CREATE TABLE account AS SELECT 1 AS singleton, '456' AS self_id"); }
  finally { db.close(); }
  live.onebot = { account: ' ', nickname: 'Bob' };
  const next = (await poll()).onebot;
  assert.equal(next.account, '456');
  assert.equal(next.nickname, 'Bob');
});

test('locked or corrupt profiles preserve live fields and recover on the next poll', async t => {
  const { agent, live, poll, profile } = fixture(t);
  const file = profile('onebot', "'123' AS self_id, 'Older' AS self_name");
  agent.connectors.push('slack', 'dingtalk');
  fs.mkdirSync(path.join(agent.dataDir, 'slack'));
  fs.writeFileSync(path.join(agent.dataDir, 'slack', 'state.sqlite3'), 'broken database');
  fs.writeFileSync(path.join(agent.dataDir, 'dingtalk.json'), '{');
  live.onebot = { running: true, account: '123' };
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE; UPDATE account SET self_name='New'");
    const items = await poll();
    assert.equal(items.onebot.state, 'connected');
    assert.equal(items.onebot.account, '123');
    assert.equal(items.onebot.nickname, undefined);
    assert.equal(items.slack.account, null);
    assert.equal(items.dingtalk.account, null);
    db.exec('COMMIT');
  } finally { db.close(); }
  assert.equal((await poll()).onebot.nickname, 'New');
});

test('primary identity stays live-only and mailboxes still use the configured address', async t => {
  const { agent, live, poll, profile } = fixture(t);
  agent.channel = 'slack';
  agent.connectors = ['slack', 'email'];
  profile('slack', "'unused' AS bot_user_id");
  const config = path.join(agent.dataDir, 'mail.json');
  agent.emailAccounts = [{ id: 'email-work', config }];
  live['email-work'] = { account: 'internal-id' };
  fs.writeFileSync(config, JSON.stringify({ address: 'sample@example.invalid', imap: {}, smtp: {} }));
  const items = await poll();
  assert.equal(items.slack.primary, true);
  assert.equal(items.slack.account, null);
  assert.equal(items['email-work'].account, 'sample@example.invalid');
});

test('real connector snapshots reuse only unchanged, missing display fields', async t => {
  const { agent, live, poll, profile } = fixture(t);
  agent.connectors.push('telegram', 'qq', 'dingtalk', 'email');
  live.telegram = { running: true, account: null, nickname: '@Example' };
  live.qq = { running: true, account: null };
  live.onebot = { running: true, account: '300' };
  live.dingtalk = { running: true, account: null };
  profile('telegram', "'100' AS bot_id, 'hidden' AS token");
  profile('qq', "'200' AS app_id, 'hidden' AS owner_id");
  profile('onebot', "'Alice' AS self_name, 'hidden' AS token");
  const ding = path.join(agent.dataDir, 'dingtalk.json');
  fs.writeFileSync(ding, JSON.stringify({ robotCode: '400', clientSecret: 'hidden' }));
  agent.emailAccounts = Array.from({ length: 4 }, (_, i) => {
    const id = 'email-' + i;
    live[id] = { running: true, account: null };
    const config = path.join(agent.dataDir, id + '.json');
    fs.writeFileSync(config, JSON.stringify({ address: i + '@example.invalid', imap: {}, smtp: {}, password: 'hidden' }));
    return { id, config };
  });

  const close = t.mock.method(DatabaseSync.prototype, 'close');
  const read = t.mock.method(fs.promises, 'readFile');
  const sync = t.mock.method(fs, 'readFileSync');
  for (let i = 0; i < 3; i++) {
    const items = await poll();
    assert.equal(items.telegram.account, '100');
    assert.equal(items.telegram.nickname, '@Example');
    assert.equal(items.qq.account, '200');
    assert.equal(items.onebot.account, '300');
    assert.equal(items.onebot.nickname, 'Alice');
    assert.equal(items.dingtalk.account, '400');
    for (const [index, { id }] of agent.emailAccounts.entries()) {
      assert.equal(items[id].account, index + '@example.invalid');
    }
    assert.doesNotMatch(JSON.stringify(items), /hidden/);
  }
  assert.equal(close.mock.callCount(), 3);
  assert.equal(read.mock.callCount(), 5);
  assert.equal(sync.mock.callCount(), 0);
  live.telegram.account = '101';
  live.onebot.nickname = 'Online';
  live.dingtalk.account = '401';
  const next = await poll();
  assert.equal(next.telegram.account, '101');
  assert.equal(next.onebot.nickname, 'Online');
  assert.equal(next.dingtalk.account, '401');
  assert.equal(close.mock.callCount(), 3);
  assert.equal(read.mock.callCount(), 5);
});

test('a WAL-only commit, exclusive update, recovery and file replacement are visible on the next poll', async t => {
  const { live, poll, profile } = fixture(t);
  const file = profile('onebot', "'Alice' AS self_name");
  live.onebot = { running: true, account: '300' };
  const writer = new DatabaseSync(file);
  try {
    writer.exec("PRAGMA journal_mode=WAL; UPDATE account SET self_name='Alice A'");
    assert.equal((await poll()).onebot.nickname, 'Alice A');
    writer.exec("UPDATE account SET self_name='Alice B'");
    assert.equal((await poll()).onebot.nickname, 'Alice B');
    writer.exec('PRAGMA journal_mode=DELETE');
    assert.equal((await poll()).onebot.nickname, 'Alice B');
    writer.exec("BEGIN EXCLUSIVE; UPDATE account SET self_name='Alice C'");
    assert.equal((await poll()).onebot.nickname, undefined);
    writer.exec('COMMIT');
    assert.equal((await poll()).onebot.nickname, 'Alice C');
  } finally { writer.close(); }
  fs.renameSync(file, file + '.old');
  assert.equal((await poll()).onebot.nickname, undefined);
  const replacement = new DatabaseSync(file);
  try { replacement.exec("CREATE TABLE account AS SELECT 1 AS singleton, 'New' AS self_name"); }
  finally { replacement.close(); }
  assert.equal((await poll()).onebot.nickname, 'New');
});

test('identical connector IDs stay isolated across instances, paths and mailbox replacements', async t => {
  const a = fixture(t);
  const b = fixture(t);
  for (const [instance, name] of [[a, 'first'], [b, 'other']]) {
    instance.agent.connectors.push('email');
    instance.live.onebot = { account: '123' };
    instance.profile('onebot', "'" + name + "' AS self_name");
    const config = path.join(instance.agent.dataDir, 'mail.json');
    instance.agent.emailAccounts = [{ id: 'email-same', config }];
    write(config, name);
  }
  function write(config, name) {
    fs.writeFileSync(config, JSON.stringify({ address: name + '@example.invalid', imap: {}, smtp: {} }));
  }
  const [first, other] = await Promise.all([a.poll(), b.poll()]);
  assert.equal(first.onebot.nickname, 'first');
  assert.equal(other.onebot.nickname, 'other');
  assert.equal(first['email-same'].account, 'first@example.invalid');
  assert.equal(other['email-same'].account, 'other@example.invalid');
  const mailbox = a.agent.emailAccounts[0];
  write(mailbox.config + '.new', 'third');
  fs.renameSync(mailbox.config + '.new', mailbox.config);
  assert.equal((await a.poll())['email-same'].account, 'third@example.invalid');
  mailbox.config += '.moved';
  assert.equal((await a.poll())['email-same'].account, null);
  fs.writeFileSync(mailbox.config, '{');
  assert.equal((await a.poll())['email-same'].account, null);
  write(mailbox.config, 'fresh');
  assert.equal((await a.poll())['email-same'].account, 'fresh@example.invalid');
  assert.equal((await b.poll())['email-same'].account, 'other@example.invalid');
});
