// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { belowMinimum, olderThan, planRuntimeUpdate, runRuntimeUpdate, updateRuntimesOf } from '../src/runtime-update.mjs';

function home(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-update-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// A CLI at `file`, linked from a bin directory the way its installer does.
function installed(root, file) {
  const real = path.join(root, file);
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, '');
  const bin = path.join(root, 'bin', path.basename(file));
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.symlinkSync(real, bin);
  return bin;
}

const registry = (version, calls = []) => async (url) => {
  calls.push(url);
  return Response.json({ version });
};
const updateHelp = async (command, args) => ({ stdout: args.join(' ') === 'update --help' ? 'Update Codex\n\nUsage: codex update [OPTIONS]\n' : '' });

test('versions compare as numbers, and an unreadable one is never "older"', () => {
  assert.equal(olderThan('0.141.0', '0.177.3'), true);
  assert.equal(olderThan('0.177.3', '0.177.3'), false);
  assert.equal(olderThan('codex-cli 0.9.0', '0.10.0'), true);
  assert.equal(olderThan(null, '1.0.0'), false);
  assert.equal(olderThan('1.0.0', null), false);
  assert.equal(belowMinimum({ id: 'claude', version: '2.1.100' }), true);
  assert.equal(belowMinimum({ id: 'claude', version: '2.1.355' }), false);
  assert.equal(belowMinimum({ id: 'codex', version: '0.1.0' }), false);
});

test('an install that is current, unknown or not looked up has nothing to update', async (t) => {
  const env = { HOME: home(t) };
  const calls = [];
  const plan = (runtime, options = {}) => planRuntimeUpdate(runtime, { env, fetchImpl: registry('0.177.3', calls), execFileImpl: updateHelp, ...options });
  assert.equal(await plan({ id: 'codex', bin: '/bin/codex', version: '0.177.3' }), null);
  assert.equal(calls[0], 'https://registry.npmjs.org/@openai/codex/latest');
  assert.equal(await plan({ id: 'codex', bin: '/bin/codex', version: null }), null);
  assert.equal(await plan({ id: 'pi', bin: null, version: '1.0.0' }), null);
  assert.equal(await plan({ id: 'codex', bin: '/bin/codex', version: '0.1.0' }, { fetchImpl: async () => { throw new TypeError('offline'); } }), null);
  assert.equal(calls.length, 1, 'only a CLI with a version is looked up');
  fs.writeFileSync(path.join(env.HOME, '.npmrc'), 'registry=https://mirror.example/npm/\n');
  await plan({ id: 'claude', bin: '/bin/claude', version: '2.1.300' });
  assert.equal(calls.at(-1), 'https://mirror.example/npm/@anthropic-ai/claude-code/latest');
});

test('a CLI updates itself; a Codex from before it could is updated by what installed it', async (t) => {
  const root = home(t);
  const env = { HOME: root };
  const command = async (bin, execFileImpl) => (await planRuntimeUpdate({ id: 'codex', bin, version: '0.99.0' },
    { env, fetchImpl: registry('0.177.3'), execFileImpl })).command;
  assert.deepEqual(await command('/bin/codex', updateHelp), { command: '/bin/codex', args: ['update'], text: 'codex update' });
  const claude = await planRuntimeUpdate({ id: 'claude', bin: '/bin/claude', version: '2.1.100' }, { env, fetchImpl: registry('2.1.355') });
  assert.deepEqual(claude.command, { command: '/bin/claude', args: ['update'], text: 'claude update' });
  // Before `update` existed the word was a prompt, and the help is the general one.
  const older = async () => ({ stdout: 'Codex CLI\n\nUsage: codex [OPTIONS] [PROMPT]\n' });
  const npm = await command(installed(path.join(root, 'npm'), 'lib/node_modules/@openai/codex/bin/codex'), older);
  assert.equal(npm.text, `npm install -g --prefix ${path.join(root, 'npm')} @openai/codex@latest`);
  assert.equal((await command(installed(path.join(root, 'brew'), 'Caskroom/codex/0.99.0/codex'), older)).text, 'brew upgrade --cask codex');
  assert.equal((await command(installed(path.join(root, 'bun'), '.bun/install/global/node_modules/@openai/codex/bin/codex'), older)).text, 'bun install -g @openai/codex@latest');
  assert.equal((await command(installed(path.join(root, 'pnpm'), 'share/pnpm/global/5/node_modules/@openai/codex/bin/codex'), older)).text, 'pnpm add -g @openai/codex@latest');
  assert.equal(await command(installed(path.join(root, 'own'), 'build/codex'), older), null, 'someone\'s own build is left alone');
});

test('an owner who turned updates off is told, not updated', async (t) => {
  const root = home(t);
  const env = { HOME: root };
  const off = async (id, more = {}) => (await planRuntimeUpdate({ id, bin: `/bin/${id}`, version: '0.1.0' },
    { env: { ...env, ...more }, fetchImpl: registry('9.0.0'), execFileImpl: updateHelp })).off;
  assert.equal(await off('codex'), false);
  assert.equal(await off('claude'), false);
  assert.equal(await off('claude', { DISABLE_AUTOUPDATER: '1' }), true);
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ env: { DISABLE_UPDATES: '1' } }));
  assert.equal(await off('claude'), true);
  fs.mkdirSync(path.join(root, '.codex'));
  fs.writeFileSync(path.join(root, '.codex', 'config.toml'), 'model = "x"\ncheck_for_update_on_startup = false\n');
  assert.equal(await off('codex'), true);
});

test('an update runs apart from setup, writes to its log, and is judged by the version afterwards', async (t) => {
  const root = home(t);
  const logFile = path.join(root, 'logs', 'update.log');
  const spawned = [];
  const spawnImpl = (command, args, options) => {
    spawned.push({ command, args, options });
    const child = new EventEmitter();
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  const plan = { runtime: { id: 'codex', bin: '/bin/codex' }, from: '0.141.0', command: { command: '/bin/codex', args: ['update'] } };
  const after = (version) => runRuntimeUpdate(plan, { env: {}, logFile, spawnImpl, execFileImpl: async () => ({ stdout: `codex-cli ${version}\n` }) });
  assert.deepEqual(await after('0.177.3'), { version: '0.177.3', updated: true });
  assert.deepEqual(await after('0.141.0'), { version: '0.141.0', updated: false }, 'an exit code of 0 is not an update');
  assert.equal(spawned[0].options.detached, true, 'Ctrl-C in setup must not reach a half-done install');
  assert.equal(spawned[0].options.stdio[0], 'ignore');
  assert.equal(spawned[0].options.env.CODEX_NON_INTERACTIVE, '1');
  assert.ok(fs.existsSync(logFile));
  // A command that cannot start leaves the old version in use.
  const missing = await runRuntimeUpdate(plan, { env: {}, logFile, execFileImpl: async () => ({ stdout: 'codex-cli 0.141.0' }),
    spawnImpl: () => { const child = new EventEmitter(); setImmediate(() => child.emit('error', new Error('ENOENT'))); return child; } });
  assert.equal(missing.updated, false);
});

test('an upgrade updates each CLI its instances run on once, and leaves what is current, switched off or missing alone', async (t) => {
  const env = { HOME: home(t), CODEX_BIN: '/opt/codex', CLAUDE_BIN: '/opt/claude', PATH: '' };
  const agents = [{ id: 'bob', model: 'codex:' }, { id: 'ken', model: 'codex:gpt-6.3' }, { id: 'alice', model: 'claude:' }, { id: 'pip', model: 'pi' }];
  const asked = [];
  const options = {
    env,
    execFileImpl: async (bin) => ({ stdout: bin === '/opt/codex' ? 'codex-cli 0.141.0' : '2.1.355 (Claude Code)' }),
    plan: async (runtime) => { asked.push(runtime); return runtime.id === 'codex' ? { from: runtime.version, off: false, command: { command: runtime.bin, args: ['update'] } } : null; },
    run: async (found, { logFile }) => { assert.equal(path.basename(logFile), 'update-codex.log'); return { version: '0.177.3', updated: true }; },
  };
  assert.deepEqual(await updateRuntimesOf(agents, options), [{ label: 'Codex', from: '0.141.0', version: '0.177.3', instances: ['bob', 'ken'] }]);
  assert.deepEqual(asked, [{ id: 'codex', bin: '/opt/codex', version: '0.141.0' }, { id: 'claude', bin: '/opt/claude', version: '2.1.355' }]);

  const never = async () => { throw new Error('not to be updated'); };
  assert.deepEqual(await updateRuntimesOf(agents, { ...options, plan: async (runtime) => ({ from: runtime.version, off: true, command: {} }), run: never }), []);
  assert.deepEqual(await updateRuntimesOf(agents, { ...options, env: { HOME: env.HOME, PATH: '' }, plan: never }), []);
  assert.deepEqual(await updateRuntimesOf(agents, { ...options, run: async () => { throw new Error('no network'); } }), []);
});
