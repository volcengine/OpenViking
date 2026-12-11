// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { removeTempDir } from './safe-rm.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chatId } from '../src/dingtalk/events.mjs';
import { loadPolicy } from '../src/dingtalk/policy.mjs';
import { PolicyFile } from '../src/onebot/policy.mjs';
import { migrateDingTalkPolicy, migrateOneBotPolicy } from '../src/policy-migration.mjs';

// TODO(2027-03-01): Remove no later than this date, with policy-migration.mjs.

function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-policy-migration-'));
  t.after(() => removeTempDir(dataDir));
  return { dataDir, listen: path.join(dataDir, 'listen.json') };
}
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const identity = (file) => { const stat = fs.statSync(file); return [stat.ino, fs.readFileSync(file, 'utf8')]; };

test('the OneBot policy moves its wake settings into listen.json once', (t) => {
  const { dataDir, listen } = setup(t);
  const file = path.join(dataDir, 'onebot', 'config.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({
    groups: { '*': 'mention', 1: 'ambient', 2: 'mention', 3: 'mention', 4: 'off' },
    private: 'friends', commandPrefixes: ['gs'], names: ['Vika', '小维', ''], settleMs: 1500,
  }), { mode: 0o640 });
  fs.writeFileSync(listen, '{"names": ["小维"], "chats": {"group:3": "all"}}');

  const changed = migrateOneBotPolicy(dataDir, listen);
  assert.deepEqual(changed.listen, { chats: { 'group:1': 'all', 'group:2': 'mention' }, default: 'mention', names: ['Vika'] },
    'an "ambient" group keeps every line under a mention default');
  assert.deepEqual(changed.droppedNames, ['']);
  assert.deepEqual(read(listen), { names: ['小维', 'Vika'], chats: { 'group:3': 'all', 'group:1': 'all', 'group:2': 'mention' }, '*': 'mention' },
    'a chat listen.json already has keeps its level');
  assert.equal(fs.readFileSync(file, 'utf8'), `${JSON.stringify({
    groups: { 1: 'on', 2: 'on', 3: 'on', 4: 'off', '*': 'on' }, private: 'friends', commandPrefixes: ['gs'],
  }, null, 2)}\n`);
  // Windows keeps no POSIX permission bits: a file written 0640 reads back 0666.
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o640, 'the permissions are kept');
  assert.equal(new PolicyFile(dataDir).current().otherGroups, 'on');

  // Nothing old is left: neither file is written again.
  const before = [identity(file), identity(listen)];
  assert.equal(migrateOneBotPolicy(dataDir, listen), null);
  assert.deepEqual([identity(file), identity(listen)], before);
});

test('the OneBot starter file becomes "on" without touching listen.json', (t) => {
  const { dataDir, listen } = setup(t);
  const file = path.join(dataDir, 'onebot', 'config.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{"groups":{"*":"ambient"}}');
  assert.deepEqual(migrateOneBotPolicy(dataDir, listen), { path: file, groups: ['*: ambient'], listen: null });
  assert.equal(fs.readFileSync(file, 'utf8'), '{\n  "groups": {\n    "*": "on"\n  }\n}\n');
  assert.equal(fs.existsSync(listen), false);
});

test('an interrupted OneBot migration runs again to the same result', (t) => {
  const { dataDir, listen } = setup(t);
  const file = path.join(dataDir, 'onebot', 'config.json');
  fs.mkdirSync(path.dirname(file));
  const old = '{"groups": {"*": "mention", "7": "mention"}, "names": ["Vika"]}';
  fs.writeFileSync(file, old);
  migrateOneBotPolicy(dataDir, listen);
  const once = [fs.readFileSync(file, 'utf8'), fs.readFileSync(listen, 'utf8')];
  fs.writeFileSync(file, old); // as if the connector file was never replaced
  assert.equal(migrateOneBotPolicy(dataDir, listen).listen, null, 'listen.json already has every entry');
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readFileSync(listen, 'utf8')], once);
});

test('the DingTalk policy drops strategy and keeps each group\'s level', async (t) => {
  const { dataDir, listen } = setup(t);
  const file = path.join(dataDir, 'dingtalk-policy.json');
  const dws = { profile: 'corp:user', tenantId: 'corp', robotOpenId: 'robot' };
  fs.writeFileSync(file, JSON.stringify({
    dws,
    groups: {
      quiet: { channel: 'dws', strategy: 'reply-only' },
      busy: { channel: 'dws', strategy: 'ambient' },
      bot: { channel: 'stream', strategy: 'mention' },
      gone: { channel: 'off' },
    },
  }));
  fs.writeFileSync(listen, '{"*": "mention"}');
  const changed = migrateDingTalkPolicy(dataDir, listen);
  assert.deepEqual(changed.listen, { chats: { [chatId('busy')]: 'all', [chatId('quiet')]: 'mention' } });
  assert.deepEqual(read(listen), { '*': 'mention', chats: { [chatId('busy')]: 'all', [chatId('quiet')]: 'mention' } });
  assert.deepEqual(read(file).groups, { quiet: { channel: 'dws' }, busy: { channel: 'dws' }, bot: { channel: 'stream' }, gone: { channel: 'off' } });
  assert.deepEqual((await loadPolicy(dataDir)).dwsGroups, ['quiet', 'busy']);
  const before = identity(file);
  assert.equal(migrateDingTalkPolicy(dataDir, listen), null);
  assert.deepEqual(identity(file), before);
});

test('a missing or invalid connector file is left to the connector', (t) => {
  const { dataDir, listen } = setup(t);
  assert.equal(migrateOneBotPolicy(dataDir, listen), null);
  assert.equal(migrateDingTalkPolicy(dataDir, listen), null);
  const file = path.join(dataDir, 'dingtalk-policy.json');
  for (const text of ['{"groups": {"g": {"channel": "dws", "strategy": "ambient"}', '[]',
    '{"groups": {"g": {"channel": "off"}, "g": {"channel": "dws", "strategy": "ambient"}}}']) {
    fs.writeFileSync(file, text);
    assert.equal(migrateDingTalkPolicy(dataDir, listen), null, text);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
  assert.equal(fs.existsSync(listen), false);
});
