// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { execFile, findExecutable } from '../src/platform/win32.mjs';
import { readWindowsPath } from '../src/platform/runtime-path.mjs';
import { probeRuntimeAvailability, runtimeAvailability } from '../src/runtime-availability.mjs';

test('a running Windows service discovers a newly installed runtime and launches the same CLI',
  { skip: process.platform !== 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime 用户 '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, 'new bin');
    fs.mkdirSync(dir);
    const shim = path.join(dir, 'agy.cmd');
    fs.writeFileSync(shim, '"node" "%dp0%\\cli.js" %*\r\n');
    fs.writeFileSync(path.join(dir, 'cli.js'), 'process.stdout.write("ACP fixture")');
    const env = { ...process.env, PATH: root, PATHEXT: '.EXE;.CMD' };
    const available = () => runtimeAvailability({}, { env }).agy.available;
    assert.equal(available(), false);
    const { refreshRuntimePath, runtimeDirectories, windowsRuntimeOverrides } = await import('../src/platform/runtime-path.mjs');
    const { PersonalAgentDaemon } = await import('../src/daemon.mjs');
    const original = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT };
    t.after(() => Object.assign(process.env, original));
    process.env.PATH = root;
    process.env.PATHEXT = env.PATHEXT;
    const daemon = { config: {} };
    const offered = () => PersonalAgentDaemon.prototype.runtimesAvailableHere.call(daemon).agy.available;
    let reads = 0;
    let current = '';
    let now = Date.now();
    const refresh = (force = false) => refreshRuntimePath({ force, now, inherited: root, read: async () => { reads++; return current; } });
    await refresh();
    assert.equal(offered(), false);
    current = ['.', 'relative', '\\\\host\\share', '%UNKNOWN%\\tools', '"' + dir + '"', dir].join(';');
    await refresh();
    assert.equal(reads, 1);
    now++;
    await Promise.all([refresh(true), refresh(true)]);
    assert.equal(reads, 2);
    assert.equal(offered(), true, 'the PATH refresh invalidates a recently cached absence');
    assert.deepEqual(runtimeDirectories('agy', root), [dir]);
    assert.deepEqual(runtimeDirectories('copilot', root), [dir]);
    assert.deepEqual(runtimeDirectories('agy', path.join(root, 'isolated')), []);
    assert.deepEqual(runtimeDirectories('agy', 'C:\\tools;' + root), [dir]);
    assert.equal(available(), true);
    assert.equal(findExecutable('agy', env).toLowerCase(), shim.toLowerCase());
    assert.equal((await promisify(execFile)('agy', ['acp'], { env })).stdout, 'ACP fixture');
    assert.equal(env.PATH, root);
    assert.equal(findExecutable('agy', { PATH: '', PATHEXT: '.CMD' }), null);
    assert.equal(findExecutable('other', env), null);
    const missing = { AGY_BIN: path.join(root, 'missing.exe') };
    assert.equal(runtimeAvailability(windowsRuntimeOverrides({}, missing), { env }).agy.available, false);
    assert.equal(runtimeAvailability(windowsRuntimeOverrides({ AGY_BIN: shim }, missing), { env }).agy.available, true);
    fs.copyFileSync(shim, path.join(dir, 'other.cmd'));
    assert.equal(findExecutable('other', env), null);
    fs.copyFileSync(shim, path.join(root, 'agy.cmd'));
    assert.equal(findExecutable('agy', env).toLowerCase(), path.join(root, 'agy.cmd').toLowerCase());
    fs.unlinkSync(path.join(root, 'agy.cmd'));
    now += 31_000;
    await refreshRuntimePath({ now, inherited: root, read: async () => { throw new Error('shell unavailable'); } });
    assert.equal(available(), false);
    assert.equal(offered(), false, 'a failed refresh also invalidates the cached presence');
    now += 31_000;
    await refresh();
    assert.equal(available(), true);
    current = '';
    await refresh(true);
    assert.equal(available(), false);

    // A configured tool already on PATH moves to the front in the child.
    // Removing any inherited directory instead must keep a private PATH private.
    const tools = path.join(root, 'tools');
    const inherited = [root, tools].join(';');
    now += 30_000;
    await refreshRuntimePath({ now, inherited, read: async () => dir });
    const { sanitizeAgentChildEnv } = await import('../src/process-utils.mjs');
    const child = sanitizeAgentChildEnv({ ...env, PATH: inherited }, { cliBins: [path.join(tools, 'rg.exe')] });
    assert.equal((await promisify(execFile)('agy', ['acp'], { env: child })).stdout, 'ACP fixture');
    assert.equal(findExecutable('agy', env), null);
  });

test('Windows PATH expands only REG_EXPAND_SZ and retries ambiguous output as Unicode', async () => {
  const env = { SystemRoot: 'C:\\Windows', TOOLS: 'C:\\工具' };
  const row = (type, value) => Buffer.from('\r\nHKEY\\Environment\r\n    Path    ' + type + '    ' + value + '\r\n');
  const run = async (file, args) => {
    assert.equal(file, 'C:\\Windows\\System32\\reg.exe');
    assert.deepEqual([args[0], ...args.slice(2)], ['query', '/v', 'Path']);
    return { stdout: args[1].startsWith('HKLM')
      ? row('REG_EXPAND_SZ', '%TOOLS%\\bin;C:\\more tools') : row('REG_SZ', '%TOOLS%;D:\\user') };
  };
  assert.equal(await readWindowsPath({ env, run, fallback: () => assert.fail() }),
    'C:\\工具\\bin;C:\\more tools;%TOOLS%;D:\\user');
  for (const value of ['D:\\عربي', 'D:\\?', 'D:\\bad\r\nline']) {
    const read = async () => ({ stdout: row('REG_SZ', value) });
    assert.equal(await readWindowsPath({ env, run: read, fallback: () => 'D:\\目录' }), 'D:\\目录');
  }
});

test('a fresh batch sees file changes on the same PATH and falls back in launch order',
  { skip: process.platform !== 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime 目录 '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const second = path.join(root, 'other');
    fs.mkdirSync(second);
    const env = { Path: [root, second].join(';'), Pathext: '.EXE;.CMD' };
    const probe = async () => (await probeRuntimeAvailability({}, { env })).agy.available;
    assert.equal(await probe(), false);
    const first = path.join(root, 'agy.CMD');
    fs.writeFileSync(first, '');
    assert.equal(await probe(), true);
    fs.unlinkSync(first);
    assert.equal(await probe(), false);
    fs.writeFileSync(first, '');
    fs.writeFileSync(path.join(second, 'agy.EXE'), '');
    const open = fs.promises.opendir;
    t.mock.method(fs.promises, 'opendir', async (dir, options) => {
      if (dir === root) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return open(dir, options);
    });
    const lookup = await findExecutable.batch(['agy'], env);
    assert.equal(lookup('agy'), findExecutable('agy', env));
    assert.equal(lookup('agy'), first);
  });
