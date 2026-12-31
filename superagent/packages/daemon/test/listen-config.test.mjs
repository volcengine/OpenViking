// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { removeTempDir } from './safe-rm.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  keywordMatch, LISTEN_LEVELS, ListenFile, nameMatch, parseListenConfig, seedDefaultLevel, updateListenFile, updateListenFileAsync,
} from '../src/listen-config.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-listen-'));
  t.after(() => removeTempDir(dir));
  return dir;
}

test('listen config normalizes the documented shape', () => {
  assert.deepEqual(LISTEN_LEVELS, ['mention', 'smart', 'all']);
  const config = parseListenConfig(JSON.stringify({
    '*': 'mention',
    names: ['小维', '小维'],
    keywords: ['OpenViking'],
    chats: { oc_aaa: 'all', oc_bbb: { level: 'all', keywords: ['发版'], focus: ' releases ' }, oc_ccc: {} },
  }));
  assert.equal(config.default, 'mention');
  assert.deepEqual(config.names, ['小维']);
  assert.deepEqual(config.keywords, ['OpenViking']);
  assert.deepEqual(config.chats.get('oc_aaa'), { level: 'all', keywords: [], focus: null });
  assert.deepEqual(config.chats.get('oc_bbb'), { level: 'all', keywords: ['发版'], focus: 'releases' });
  assert.deepEqual(config.chats.get('oc_ccc'), { level: null, keywords: [], focus: null });
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.names) && Object.isFrozen(config.chats.get('oc_bbb')));
  const empty = parseListenConfig('{}');
  assert.equal(empty.default, null);
  assert.equal(empty.chats.size, 0);
});

test('listen config rejects what a person must fix, naming the key', () => {
  const rejects = (value, pattern, options) => assert.throws(
    () => parseListenConfig(typeof value === 'string' ? value : JSON.stringify(value), options), pattern);
  rejects('{"*": "all",', /not valid JSON/);
  rejects('[]', /must be a JSON object/);
  rejects('{"*": "all", "*": "mention"}', /duplicate JSON key: \*/);
  rejects('{"chats": {"oc_a": "all", "oc_a": "mention"}}', /duplicate JSON key: oc_a/);
  rejects('{"chats": {"oc_a": {"level": "all", "level": "all"}}}', /duplicate JSON key: level/);
  rejects({ default: 'all' }, /key "default" is unknown/);
  rejects({ '*': 'quiet' }, /"\*" must be one of "mention", "smart", "all"/);
  rejects({ chats: [] }, /chats must be an object/);
  rejects({ chats: { oc_a: 'loud' } }, /chats\."oc_a" must be one of/);
  rejects({ chats: { oc_a: 3 } }, /chats\."oc_a" must be a level or an object/);
  rejects({ chats: { oc_a: { level: 'all', mode: 'x' } } }, /chats\."oc_a" key "mode" is unknown/);
  rejects({ chats: { oc_a: { focus: 1 } } }, /chats\."oc_a"\.focus must be text/);
  rejects({ chats: { oc_a: { keywords: [''] } } }, /chats\."oc_a"\.keywords must be a list of non-empty strings/);
  rejects({ names: 'Vika' }, /names must be a list of non-empty strings/);
  rejects({ keywords: [' '] }, /keywords must be a list of non-empty strings/);
  rejects({ chats: { ' ': 'all' } }, /empty chat id/);
  // Without a judge backend `smart` is refused wherever it appears; with one it is a level.
  rejects({ '*': 'smart' }, /"\*" is "smart", which needs a judge backend/);
  rejects({ chats: { oc_a: { level: 'smart' } } }, /chats\."oc_a"\.level is "smart", which needs a judge backend/);
  assert.equal(parseListenConfig('{"chats": {"oc_a": "smart"}}', { judge: true }).chats.get('oc_a').level, 'smart');
});

test('listen file resolves levels, keywords, names and focus per chat', (t) => {
  const file = path.join(tempDir(t), 'listen.json');
  fs.writeFileSync(file, JSON.stringify({
    keywords: ['OpenViking'], names: ['Vika'],
    chats: { oc_a: 'mention', oc_b: { keywords: ['发版', 'openviking'], focus: 'releases' } },
  }));
  const listen = new ListenFile({ file });
  assert.equal(listen.defaultLevel(), 'all', 'no "*" is all');
  assert.equal(listen.level('oc_a'), 'mention');
  assert.equal(listen.level('oc_b'), 'all', 'an object without level takes the default');
  assert.equal(listen.level('oc_other'), 'all');
  assert.deepEqual(listen.keywords('oc_b'), ['OpenViking', '发版', 'openviking']);
  assert.deepEqual(listen.keywords('oc_a'), ['OpenViking']);
  assert.deepEqual(listen.names(), ['Vika']);
  assert.equal(listen.focus('oc_b'), 'releases');
  assert.equal(listen.focus('oc_a'), null);
  assert.equal(listen.level('constructor'), 'all', 'chat ids are not looked up on a prototype');

  const missing = new ListenFile({ file: path.join(path.dirname(file), 'absent.json') });
  assert.deepEqual(missing.current(), { config: parseListenConfig('{}'), error: null });
  assert.equal(missing.level('oc_a'), 'all');
  assert.throws(() => new ListenFile({ file: 'listen.json' }), /absolute/);
});

test('listen file reloads on change, keeps the last good config and exposes the error', (t) => {
  const file = path.join(tempDir(t), 'listen.json');
  let stamp = 1_700_000_000;
  const write = (content) => {
    fs.writeFileSync(file, content);
    stamp += 10;
    fs.utimesSync(file, stamp, stamp);
  };
  write('{"chats": {"oc_a": "mention"}}');
  const listen = new ListenFile({ file });
  const first = listen.current();
  assert.equal(first.error, null);
  assert.equal(listen.current().config, first.config, 'an unchanged file is not parsed again');
  write('{"chats": {"oc_a": "all"}}');
  assert.equal(listen.level('oc_a'), 'all');
  const good = listen.current().config;
  write('{"chats": {"oc_a": "smart", "token": "hunter2"}}');
  const broken = listen.current();
  assert.equal(broken.config, good, 'a broken edit keeps the last good config');
  assert.match(broken.error, /needs a judge backend/);
  assert.equal(listen.level('oc_a'), 'all');
  write('{"chats": {"oc_a": "mention"}}');
  assert.deepEqual([listen.level('oc_a'), listen.current().error], ['mention', null], 'a fixed file clears the error');

  // A fresh reader (daemon start) with an invalid file throws, naming the file and not its content.
  write('{"chats": {"oc_a": "loud"}, "secret": "hunter2"}');
  assert.throws(() => new ListenFile({ file }).current(),
    (error) => error.message.includes(file) && !error.message.includes('hunter2'));
  assert.throws(() => new ListenFile({ file, judge: true }).current(), /key "secret" is unknown/, 'judge does not excuse other errors');
  write('{"chats": {"oc_a": "smart"}}');
  assert.equal(new ListenFile({ file, judge: true }).level('oc_a'), 'smart');
  fs.rmSync(file);
  assert.equal(listen.level('oc_a'), 'all', 'a removed file is {}');
});

test('updateListenFile edits under the lock, keeps the hand-written shape and validates', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'nested', 'listen.json');
  const created = updateListenFile(file, (value) => { value['*'] = 'mention'; });
  assert.equal(created.default, 'mention');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { '*': 'mention' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  fs.writeFileSync(file, '{\n  "chats": {"oc_a": "all"},\n  "names": ["小维"]\n}\n');
  const reader = new ListenFile({ file });
  assert.equal(reader.level('oc_b'), 'all');
  const updated = updateListenFile(file, (value) => {
    value.chats.oc_b = { level: 'mention', keywords: ['发版'] };
  });
  assert.deepEqual(updated.chats.get('oc_b'), { level: 'mention', keywords: ['发版'], focus: null });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    chats: { oc_a: 'all', oc_b: { level: 'mention', keywords: ['发版'] } }, names: ['小维'],
  });
  assert.equal(reader.level('oc_b'), 'mention', 'a running reader sees the replaced file');

  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => updateListenFile(file, (value) => { value['*'] = 'smart'; }), /needs a judge backend/);
  assert.throws(() => updateListenFile(file, (value) => { value.extra = 1; }), /key "extra" is unknown/);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'a rejected edit leaves the file alone');
  assert.equal(updateListenFile(file, (value) => { value['*'] = 'smart'; }, { judge: true }).default, 'smart');

  fs.writeFileSync(file, '{"*": "all", "*": "mention"}');
  assert.throws(() => updateListenFile(file, () => {}), /duplicate JSON key/, 'an invalid file is not edited');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['listen.json'], 'no temp or lock file is left behind');
});

// The facade selects the host once at import. Load one isolated copy with
// the other adapter, leaving the host's filesystem and lock untouched.
async function otherPlatformUpdater() {
  const url = new URL('../src/listen-config.mjs?other-platform', import.meta.url);
  const adapter = process.platform === 'win32' ? 'posix' : 'win32';
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === url.href && specifier === './file-replace.mjs') {
        return nextResolve('./file-replace.mjs?other-platform', context);
      }
      if (context.parentURL?.endsWith('file-replace.mjs?other-platform') && specifier === './platform/index.mjs') {
        return nextResolve(`./platform/${adapter}.mjs`, context);
      }
      return nextResolve(specifier, context);
    },
  });
  try { return (await import(url)).updateListenFileAsync; }
  finally { hooks.deregister(); }
}
const otherUpdate = await otherPlatformUpdater();

function replacement(t, { platform = 'win32', code = 'EPERM', failures = 1, initial = '{}', edit } = {}) {
  const file = path.join(tempDir(t), 'listen.json');
  if (initial !== null) fs.writeFileSync(file, initial);
  const rename = fs.renameSync;
  const state = { attempts: 0, mutations: 0 };
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target !== file) return rename(source, target);
    assert.ok(fs.existsSync(`${file}.lock`));
    if (++state.attempts > failures) return rename(source, target);
    edit?.(source, target, state.attempts);
    throw Object.assign(new Error('replacement failed'), { code });
  });
  const update = (platform === 'win32') === (process.platform === 'win32') ? updateListenFileAsync : otherUpdate;
  const save = () => update(file, value => {
    state.mutations += 1;
    value['*'] = 'mention';
  });
  return { file, save, state };
}

for (const initial of [null, '{}']) {
  test(`updateListenFile retries a transient Windows EPERM when ${initial ? 'replacing' : 'creating'} a file`, async t => {
    const { file, save, state } = replacement(t, { initial, failures: 2 });
    assert.equal((await save()).default, 'mention');
    assert.deepEqual(state, { attempts: 3, mutations: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { '*': 'mention' });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['listen.json']);
  });
}

for (const [platform, code, attempts] of [['win32', 'EPERM', 4], ['win32', 'EACCES', 1], ['win32', 'EBUSY', 1], ['linux', 'EPERM', 1]]) {
  test(`updateListenFile surfaces persistent ${platform} ${code} after ${attempts} attempt(s)`, async t => {
    const { file, save, state } = replacement(t, { platform, code, failures: Infinity });
    const started = performance.now();
    let yielded = false;
    setImmediate(() => { yielded = true; });
    await assert.rejects(save, { code, message: 'replacement failed' });
    if (attempts > 1) {
      assert.ok(yielded);
      assert.ok(performance.now() - started >= 65);
    }
    assert.deepEqual(state, { attempts, mutations: 1 });
    assert.equal(fs.readFileSync(file, 'utf8'), '{}');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['listen.json']);
  });
}

for (const [reason, initial, edit, expected] of [
  ['target edited', '{}', (_, target) => fs.writeFileSync(target, '{ }'), '{ }'],
  ['target created', null, (_, target) => fs.writeFileSync(target, '{}'), '{}'],
  ['target deleted', '{}', (_, target) => fs.unlinkSync(target), null],
  ['temporary edited', '{}', source => fs.appendFileSync(source, ' '), '{}'],
  ['temporary deleted', '{}', source => fs.unlinkSync(source), '{}'],
]) {
  test(`updateListenFile checks both files again on a later retry: ${reason}`, async t => {
    const { file, save, state } = replacement(t, {
      initial, failures: 2, edit: (source, target, attempt) => { if (attempt === 2) edit(source, target); },
    });
    await assert.rejects(save, /changed during replacement/);
    assert.deepEqual(state, { attempts: 2, mutations: 1 });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), expected === null ? [] : ['listen.json']);
    if (expected !== null) assert.equal(fs.readFileSync(file, 'utf8'), expected);
  });
}

// TODO(2027-03-01): Remove no later than this date, with seedDefaultLevel.
test('seedDefaultLevel writes "*": "mention" only when the file has no "*"', (t) => {
  const file = path.join(tempDir(t), 'listen.json');
  assert.equal(seedDefaultLevel(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { '*': 'mention' }, 'a missing file is created');
  fs.writeFileSync(file, '{"chats": {"oc_a": "all"}}');
  assert.equal(seedDefaultLevel(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { chats: { oc_a: 'all' }, '*': 'mention' });
  fs.writeFileSync(file, '{"*": "all"}');
  assert.equal(seedDefaultLevel(file), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"*": "all"}', 'an existing "*" is left alone');
  fs.writeFileSync(file, '{"chat": {}}');
  assert.throws(() => seedDefaultLevel(file), /key "chat" is unknown: /);
});

test('nameMatch finds names outside mention tags, with boundaries for non-CJK names', () => {
  assert.equal(nameMatch('小维帮我看看', ['小维']), true);
  assert.equal(nameMatch('问一下小维', ['小维']), true);
  assert.equal(nameMatch('vika, can you look?', ['Vika']), true, 'ASCII names ignore case');
  assert.equal(nameMatch('问Vika一下', ['Vika']), true, 'a CJK neighbour is a boundary');
  assert.equal(nameMatch('Vikas said so', ['Vika']), false);
  assert.equal(nameMatch('the vikaflow job', ['Vika']), false);
  assert.equal(nameMatch('ask dev_vika', ['Vika']), false);
  assert.equal(nameMatch('ping C++ folks', ['C++']), true, 'names are not regular expressions');
  assert.equal(nameMatch('nobody here', []), false);
  // The text of an @mention tag is the mention, not the name being called.
  const mentions = [{ id: 'ou_v', key: '@_user_1', name: 'Vika' }];
  assert.equal(nameMatch('@_user_1 hello', ['_user_1'], mentions), false);
  assert.equal(nameMatch('@Vika hello', ['Vika'], mentions), false);
  assert.equal(nameMatch('@Vika hello Vika', ['Vika'], mentions), true);
  assert.equal(nameMatch('@小维 你好', ['小维'], [{ id: 'ou_x', name: '小维' }]), false);
});

test('keywordMatch finds keywords the way names are found', () => {
  assert.equal(keywordMatch('who knows openviking?', ['OpenViking']), true);
  assert.equal(keywordMatch('今天发版吗', ['发版']), true);
  assert.equal(keywordMatch('问下OV的事', ['ov']), true);
  assert.equal(keywordMatch('it is over, move on', ['ov']), false, 'a short word does not fire inside a longer one');
  assert.equal(keywordMatch('nothing relevant', ['OpenViking', '发版']), false);
  assert.equal(keywordMatch('anything', []), false);
});
