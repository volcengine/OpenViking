// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupCommand } from '../../cli/src/setup.mjs';
import { SetupPrompter } from '../src/console/setup-prompter.mjs';

// The CLI's own setup, on a machine with two instances.
function start(t, target, lang = 'zh') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-setup-page-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, '.ov-superagent');
  const agent = (id, displayName, port) => ({ id, displayName, port, channel: 'telegram', connectors: ['telegram'], model: 'codex:',
    dataDir: path.join(root, 'data', id), workspace: path.join(home, id), ovConfig: path.join(root, 'ov', `${id}.json`) });
  fs.mkdirSync(root);
  const file = path.join(root, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, defaultInstance: 'asd', env: {}, agents: [agent('asd', 'ASD', 3738), agent('bob', 'Bob', 3739)] }));
  const env = { HOME: home, PATH: '', LANG: 'zh_CN.UTF-8' };
  const prompter = new SetupPrompter({ env, target });
  const calls = [];
  const control = Object.fromEntries(['start', 'restart', 'remove'].map((name) => [name, async (what) => { calls.push([name, what]); return 0; }]));
  const done = setupCommand({ prompter, env, homeDir: home, create: false, lang, persistLanguage: false, control, newer: async () => null,
    detect: { search: () => [], openViking: async () => ({ configPath: null, url: 'http://127.0.0.1:1', usable: true }) } });
  done.catch(() => {});
  const question = async (last) => {
    for (let waited = 0; waited < 5_000; waited += 5) {
      const open = prompter.view().question;
      if (open && open.id !== last) return open;
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    return assert.fail('no question came');
  };
  return { prompter, done, question, calls, manifest: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('changing an instance opens its settings at once, as rows in groups, in either language', async (t) => {
  for (const [lang, groups, other, on] of [
    ['zh', ['基本', 'Agent', '消息渠道', '记忆与行为'], '其他设置', 'Skill 自动推送'],
    ['en', ['Basics', 'Agent', 'Channels', 'Memory & behavior'], 'Other settings', null],
  ]) {
    const setup = start(t, { change: 'asd' }, lang);
    const list = await setup.question();
    assert.equal(list.menu, true);
    assert.deepEqual(setup.prompter.view().entries, [], 'nothing of the terminal above it');
    const rows = list.choices.filter(({ role }) => !role);
    assert.ok(rows.every(({ group }) => group), 'a setting the CLI added or renamed needs its group');
    assert.deepEqual([...new Set(rows.map(({ group }) => group))], groups);
    assert.deepEqual(list.choices.filter(({ role }) => role).map(({ role, changed }) => [role, changed]), [['save', undefined], ['discard', undefined]]);

    setup.prompter.answer({ question: list.id, value: 0 });
    const name = await setup.question(list.id);
    setup.prompter.answer({ question: name.id, value: 'New name' });
    const renamed = await setup.question(name.id);
    assert.deepEqual([renamed.choices[0].now, renamed.choices[0].changed], ['New name', true]);
    assert.equal(renamed.choices.find(({ role }) => role === 'save').changed, true);

    setup.prompter.answer({ question: renamed.id, value: renamed.choices.findIndex(({ label }) => label === other) });
    const switches = await setup.question(renamed.id);
    assert.equal(switches.menu, true);
    assert.ok(switches.choices.every(({ role, about, on: state, now }) => role || (about && (typeof state === 'boolean' || now))));
    if (on) {
      const at = switches.choices.findIndex(({ label }) => label === on);
      assert.equal(switches.choices[at].on, false);
      setup.prompter.answer({ question: switches.id, value: at });
      assert.equal((await setup.question(switches.id)).choices[at].on, true);
    }
    setup.prompter.abort();
    await assert.rejects(setup.done, { name: 'PromptAborted' });
  }
});

test('going back from the settings ends setup, with nothing saved', async (t) => {
  const setup = start(t, { change: 'bob' });
  const list = await setup.question();
  setup.prompter.answer({ question: list.id, back: true });
  await assert.rejects(setup.done, { name: 'PromptAborted' });
  assert.equal(setup.manifest().agents.length, 2);
});

test('removing an instance asks only whether to, and removes the one picked', async (t) => {
  const kept = start(t, { remove: 'bob' });
  const asked = await kept.question();
  assert.deepEqual([asked.type, asked.danger, asked.yes, asked.initial], ['confirm', true, '删除实例', false]);
  assert.match(kept.prompter.view().entries[0].text, /Bob/);
  kept.prompter.answer({ question: asked.id, value: false });
  assert.equal(await kept.done, 0);
  assert.equal(kept.manifest().agents.length, 2);

  const gone = start(t, { remove: 'bob' });
  gone.prompter.answer({ question: (await gone.question()).id, value: true });
  assert.equal(await gone.done, 0);
  assert.deepEqual(gone.prompter.view().entries.map(({ kind }) => kind), ['success'], 'only how it went stays');
  assert.deepEqual(gone.manifest().agents.map(({ id }) => id), ['asd']);
});

test('an instance that is gone is said to be, in place of another question', async (t) => {
  for (const target of [{ change: 'nobody' }, { remove: 'nobody' }]) await assert.rejects(start(t, target).done, /已经不在了/);
});
