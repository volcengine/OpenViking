// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../../daemon/src/store.mjs';
import { OVConnection } from '../../daemon/src/ov-connection.mjs';
import { OV_SWITCH_FILE } from '../../daemon/src/ov-session-context.mjs';
import { askOVSwitch, ovSwitchCost, saveOVSwitch } from '../src/ov-switch.mjs';

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

// One OpenViking per URL, answering under the user the URL names.
const fetchImpl = async (url) => {
  if (url.includes('offline')) throw new Error('offline');
  const user = new URL(url).hostname.split('.')[0];
  return Response.json(url.endsWith('/health') ? { status: 'ok', auth_mode: 'trusted' } : { status: 'ok', result: { user } });
};
const namespaceOf = async (config) => (await new OVConnection(config, { fetch: fetchImpl }).identity()).namespace;

function instance(t, { identity, rows = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-ov-switch-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir);
  const store = new Store(path.join(dataDir, 'superagent.sqlite3'), quiet);
  store.initializeCognition('codex', 'token');
  for (const row of rows) store.appendCognitionJournal({ chatId: 'oc-chat', actor: 'me', kind: 'outbound', ...row });
  if (identity) {
    store.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('ov_session_identity',?)")
      .run(JSON.stringify({ identity, firstEpoch: 1 }));
  }
  store.close();
  const config = (url) => {
    const file = path.join(home, `${new URL(url).hostname}.json`);
    fs.writeFileSync(file, JSON.stringify({ url, account: 'team' }));
    return file;
  };
  return { dataDir, config };
}

test('the cost of a switch counts the lines of the current conversation that would go', async (t) => {
  const old = await namespaceOf({ url: 'https://old.example', account: 'team' });
  const { dataDir, config } = instance(t, { identity: old, rows: [
    { text: 'hello' },
    { text: '你好，世界' },
    { kind: 'control', actor: 'daemon', text: 'model changed' },
  ] });
  const cost = await ovSwitchCost({ dataDir, configPath: config('https://new.example'), fetchImpl });
  assert.equal(cost.identity, await namespaceOf({ url: 'https://new.example', account: 'team' }));
  assert.equal(cost.lines, 2, 'control rows are never sent');
  // 2 + 8 tokens of text (a CJK character counts 1.5), each under a 40-token header.
  assert.equal(cost.tokens, 90);
  assert.equal(cost.seconds, 2);
});

test('no switch to ask about: the same OpenViking, nothing bound or sent yet, or an OpenViking out of reach', async (t) => {
  const old = await namespaceOf({ url: 'https://old.example', account: 'team' });
  const bound = instance(t, { identity: old, rows: [{ text: 'hello' }] });
  // Another key or file for the same server, account and user is no switch.
  assert.equal(await ovSwitchCost({ dataDir: bound.dataDir, configPath: bound.config('https://old.example'), fetchImpl }), null);
  assert.equal(await ovSwitchCost({ dataDir: bound.dataDir, configPath: bound.config('https://offline.example'), fetchImpl }), null);
  const unbound = instance(t, { rows: [{ text: 'hello' }] });
  assert.equal(await ovSwitchCost({ dataDir: unbound.dataDir, configPath: unbound.config('https://new.example'), fetchImpl }), null);
  const empty = instance(t, { identity: old });
  assert.equal(await ovSwitchCost({ dataDir: empty.dataDir, configPath: empty.config('https://new.example'), fetchImpl }), null);
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-ov-switch-'));
  t.after(() => fs.rmSync(fresh, { recursive: true, force: true }));
  assert.equal(await ovSwitchCost({ dataDir: fresh, configPath: bound.config('https://new.example'), fetchImpl }), null);
});

test('the question offers starting from now and says what sending the rest costs', async () => {
  let asked;
  const prompter = { select: async (question, choices, options) => { asked = { question, choices, options }; return choices[0].value; } };
  assert.equal(await askOVSwitch(prompter, { lines: 14_980, tokens: 4_200_000, seconds: 8_812 }), 'from-now');
  assert.deepEqual(asked.choices.map(({ value }) => value), ['from-now', 'all']);
  assert.equal(asked.choices[0].label, '只从现在开始同步');
  assert.match(asked.choices[1].label, /14,980 条/);
  assert.match(asked.choices[1].hint, /420 万 token.*2\.4 小时/);
  assert.deepEqual(asked.options, { back: false });
});

test('the answer is left for the daemon, and a save that is no switch removes an old one', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-ov-switch-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, OV_SWITCH_FILE);
  saveOVSwitch(dataDir, { identity: 'next', history: 'all' });
  assert.deepEqual({ ...JSON.parse(fs.readFileSync(file, 'utf8')), createdAt: null },
    { version: 1, identity: 'next', history: 'all', createdAt: null });
  assert.deepEqual(fs.readdirSync(dataDir), [OV_SWITCH_FILE]);
  saveOVSwitch(dataDir, null);
  assert.equal(fs.existsSync(file), false);
});
