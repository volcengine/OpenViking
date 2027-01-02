// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { supportsFileModes } from '../../daemon/src/platform/index.mjs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { updateManifest } from '../../daemon/src/deployment-manifest.mjs';
import { InstanceLock } from '../../daemon/src/lock.mjs';
import {
  allocatePort, instanceIdProblem, readManifest, suggestInstance, validateManifest, superagentCommand,
  withDefaultTempDir, withInstance, writeManifest,
} from '../src/manifest.mjs';

function agent(id, overrides = {}) {
  return {
    id,
    displayName: 'OpenViking SuperAgent',
    channel: 'lark',
    connectors: ['lark'],
    profile: `superagent-${id}`,
    port: 3738,
    dataDir: `/srv/superagent/data/${id}`,
    workspace: `/srv/superagent/workspace/${id}`,
    ovConfig: `/srv/superagent/ov/${id}.json`,
    model: 'codex:',
    ...overrides,
  };
}

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-manifest-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('setup defaults only /root data paths to a per-instance /tmp directory and preserves explicit choices', () => {
  for (const dataDir of ['/root', '/root/.ov-superagent/data/primary', '/root/.local/share/superagent-primary', '/srv/../root/data']) {
    const original = agent('primary', { dataDir });
    const configured = withDefaultTempDir(original, { TMPDIR: '/root/tmp' });
    assert.deepEqual(configured, { ...original, tempDir: '/tmp/superagent-primary' });
    assert.equal(original.tempDir, undefined);
    assert.equal(withDefaultTempDir({ ...original, id: 'secondary' }).tempDir, '/tmp/superagent-secondary');
    assert.equal(withDefaultTempDir(original, { OV_SUPERAGENT_TEMP_DIR: '/tmp/custom' }), original);
    const custom = { ...original, tempDir: '/tmp/my-agent' };
    assert.equal(withDefaultTempDir(custom, { OV_SUPERAGENT_TEMP_DIR: '/tmp/global' }), custom);
  }
  for (const dataDir of ['/root-other/data', '/srv/root/data', '/home/alice/.ov-superagent/data/primary']) {
    const original = agent('primary', { dataDir });
    assert.equal(withDefaultTempDir(original), original);
  }
});

test('instance ids follow the manifest rules and stay unique', () => {
  const manifest = { agents: [agent('primary')] };
  assert.equal(instanceIdProblem('agent2', manifest), null);
  assert.match(instanceIdProblem('primary', manifest), /已经有/);
  assert.match(instanceIdProblem('web', manifest), /保留/);
  assert.match(instanceIdProblem('Bad_Id', manifest), /小写字母/);
});

test('a new instance comes with a name nobody has to type, unused here and elsewhere', () => {
  const first = suggestInstance(null, { random: () => 0 });
  assert.deepEqual(first, { id: 'bob', displayName: 'Bob' });
  assert.equal(instanceIdProblem(first.id, null), null);
  assert.notDeepEqual(suggestInstance(null, { random: () => 0.99 }), first, 'colleagues do not all get the same one');
  // Taken: another instance's id or the name it goes by, and ids seen in OpenViking.
  const manifest = { agents: [agent('primary', { displayName: 'Ken' }), agent('bob')] };
  assert.deepEqual(suggestInstance(manifest, { taken: ['alice'], random: () => 0 }), { id: 'leo', displayName: 'Leo' });
  // Every name taken once: they come round again with a number.
  const taken = [];
  for (let count = 0; count < 24; count += 1) taken.push(suggestInstance(null, { taken, random: () => 0 }).id);
  assert.equal(new Set(taken).size, 24);
  assert.deepEqual(suggestInstance(null, { taken, random: () => 0 }), { id: 'bob2', displayName: 'Bob2' });
});

test('a new instance gets the lowest port that no instance, the Web, or another process holds', async () => {
  const manifest = { agents: [agent('primary', { port: 3738 })] };
  assert.equal(await allocatePort(manifest, async (port) => port !== 3739), 3740);
  assert.equal(await allocatePort(null, async () => true), 3738);
});

test('shared env only gains keys it does not have yet', () => {
  const first = withInstance(null, agent('primary'), { LARK_CLI_BIN: '/usr/bin/lark-cli' });
  assert.equal(first.defaultInstance, 'primary');
  assert.equal(first.version, 1);
  const second = withInstance(first, agent('agent2', { port: 3739 }), { LARK_CLI_BIN: '/other/lark-cli', CODEX_BIN: '/bin/codex' });
  assert.deepEqual(second.env, { LARK_CLI_BIN: '/usr/bin/lark-cli', CODEX_BIN: '/bin/codex' });
  assert.equal(second.defaultInstance, 'primary');
  assert.equal(first.agents.length, 1, 'the original manifest is not mutated');
});

test('only a manifest the daemon accepts is saved; the previous one is kept as .bak', (t) => {
  const home = tempHome(t);
  const filePath = path.join(home, '.ov-superagent', 'config.json');
  const first = withInstance(null, agent('primary'));
  writeManifest(filePath, first);
  if (supportsFileModes) assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  assert.deepEqual(readManifest({ HOME: home }).value, first);

  const overlapping = withInstance(first, agent('agent2', { port: 3739, workspace: '/srv/superagent/data/primary/inner' }));
  assert.throws(() => validateManifest(filePath, overlapping), /overlap|nest|inside/i);
  assert.throws(() => writeManifest(filePath, overlapping), /overlap|nest|inside/i);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), first);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)).sort(), ['config.json']);

  const second = withInstance(first, agent('agent2', { port: 3739 }));
  writeManifest(filePath, second);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${filePath}.bak`, 'utf8')), first);
});

test('setup refuses to build on a manifest that does not load', (t) => {
  const home = tempHome(t);
  fs.mkdirSync(path.join(home, '.ov-superagent'));
  fs.writeFileSync(path.join(home, '.ov-superagent', 'config.json'), '{"version": 2}');
  assert.throws(() => readManifest({ HOME: home }), /version must be 1/);
  assert.deepEqual(readManifest({ HOME: path.join(home, 'nobody') }).value, null);
});

test('setup cannot overwrite a live primary change from a stale snapshot, and writers share a lock', (t) => {
  const filePath = path.join(tempHome(t), 'config.json');
  const first = withInstance(null, agent('primary', { connectors: ['lark', 'telegram'] }));
  writeManifest(filePath, first, { expected: null });
  updateManifest(filePath, (value) => { value.agents[0].channel = 'telegram'; });
  const current = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.throws(() => writeManifest(filePath, first, { expected: first }), /配置已被其他操作修改/);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), current);
  const lock = new InstanceLock(`${filePath}.lock`);
  lock.acquire();
  try {
    assert.throws(() => writeManifest(filePath, first), /already|another/);
    assert.throws(() => updateManifest(filePath, () => assert.fail('must not edit')), /already|another/);
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), current);
  } finally { lock.release(); }
  writeManifest(filePath, first, { expected: current });
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), first);
});

test('Slack can be primary or secondary', (t) => {
  const home = tempHome(t);
  const filename = path.join(home, '.ov-superagent', 'config.json');
  const sl = agent('sl', { channel: 'slack', connectors: ['slack'], profile: undefined, model: 'pi' });
  assert.doesNotThrow(() => validateManifest(filename, withInstance(null, sl)));
  assert.doesNotThrow(() => validateManifest(filename, withInstance(null, agent('sl', { connectors: ['lark', 'slack', 'telegram'] }))));
});

test('OneBot can be primary or secondary, next to the QQ bot; a stray Lark profile is rejected', (t) => {
  const filename = path.join(tempHome(t), '.ov-superagent', 'config.json');
  const ob = agent('ob', { channel: 'onebot', connectors: ['onebot'], profile: undefined, model: 'pi' });
  assert.doesNotThrow(() => validateManifest(filename, withInstance(null, ob)));
  assert.doesNotThrow(() => validateManifest(filename, withInstance(null, agent('ob', { connectors: ['lark', 'onebot', 'qq'] }))));
  assert.throws(() => validateManifest(filename, withInstance(null, { ...ob, profile: 'stray' })), /profile/);
});

test('Telegram can be primary or secondary; a stray Lark profile is rejected', (t) => {
  const home = tempHome(t);
  const filename = path.join(home, '.ov-superagent', 'config.json');
  const wa = agent('wa', { channel: 'telegram', connectors: ['telegram'], profile: undefined, model: 'pi' });
  assert.doesNotThrow(() => validateManifest(filename, withInstance(null, wa)));
  assert.doesNotThrow(() => validateManifest(filename, withInstance(null, agent('wa', { connectors: ['lark', 'telegram'] }))));
  assert.throws(() => validateManifest(filename, withInstance(null, { ...wa, profile: 'stray' })), /profile/);
});

test('QQ can be primary or secondary, and cannot select a Lark-only profile', (t) => {
  const filename = path.join(tempHome(t), '.ov-superagent', 'config.json');
  const qq = agent('qq', { channel: 'qq', connectors: ['qq'], profile: undefined, model: 'pi' });
  assert.doesNotThrow(() => validateManifest(filename, withInstance(null, qq)));
  assert.doesNotThrow(() => validateManifest(filename, withInstance(null, agent('qq', { connectors: ['lark', 'qq'] }))));
  assert.throws(() => validateManifest(filename, withInstance(null, { ...qq, profile: 'stray' })), /profile/);
});

test('the ov-superagent command is named by its launcher until ~/.ov-superagent/bin is on PATH', async () => {
  const posix = await import('../../daemon/src/platform/posix.mjs');
  const windows = await import('../../daemon/src/platform/win32.mjs');
  const home = path.join(path.sep, 'home', 'alice');
  const bin = path.join(home, '.ov-superagent', 'bin');
  assert.equal(superagentCommand({ HOME: home, PATH: '' }, posix), '~/.ov-superagent/bin/ov-superagent');
  // Where no shell script runs, the launcher's full name is needed: cmd.exe
  // expands no ~ and adds no extension.
  assert.equal(superagentCommand({ HOME: home, PATH: '' }, windows), path.join(bin, 'ov-superagent.cmd'));
  assert.equal(superagentCommand({ HOME: home, PATH: ['/usr/bin', bin].join(posix.pathDelimiter) }, posix), 'ov-superagent');
  // A Windows PATH is compared without case; a POSIX one as written.
  const shouted = ['C:\\Windows', bin.toUpperCase()].join(windows.pathDelimiter);
  assert.equal(superagentCommand({ HOME: home, PATH: shouted }, windows), 'ov-superagent');
  assert.equal(superagentCommand({ HOME: home, PATH: shouted }, posix), '~/.ov-superagent/bin/ov-superagent');
});

test('the ovsa short command is named once its launcher is installed', async (t) => {
  const implementation = await import(process.platform === 'win32'
    ? '../../daemon/src/platform/win32.mjs'
    : '../../daemon/src/platform/posix.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-name-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, '.ov-superagent', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // A POSIX install writes the extensionless launcher; Windows writes ovsa.cmd.
  const launcher = implementation.supportsShellScripts ? 'ovsa' : 'ovsa.cmd';
  fs.writeFileSync(path.join(bin, launcher), '');
  assert.equal(
    superagentCommand({ HOME: home, PATH: '' }, implementation),
    implementation.supportsShellScripts ? '~/.ov-superagent/bin/ovsa' : path.join(bin, 'ovsa.cmd'),
  );
  assert.equal(superagentCommand({ HOME: home, PATH: bin }, implementation), 'ovsa');
});
