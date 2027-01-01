// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { browserCommand, openInBrowser } from '../src/browser.mjs';

const desktop = { pathDelimiter: ':', urlOpenCommand: (env) => (env.DISPLAY ? 'xdg-open' : null) };
const none = () => false;

test('the page opens where the owner looks: $BROWSER first, never the far desktop of an ssh session', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-browser-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const helper = path.join(directory, 'remote helper.sh');
  fs.writeFileSync(helper, '');
  const command = (env, has = none) => browserCommand(env, { platform: desktop, has });
  assert.deepEqual(command({ DISPLAY: ':0' }), { program: 'xdg-open', args: [] });
  assert.equal(command({}), null);
  assert.equal(command({ DISPLAY: 'localhost:10.0', SSH_CONNECTION: '10.0.0.2 1 10.0.0.1 22' }), null);
  // The editors' remote terminals: the helper opens the link on the owner's computer.
  assert.deepEqual(command({ BROWSER: helper, SSH_CONNECTION: '10.0.0.2 1 10.0.0.1 22' }), { program: helper, args: [] });
  assert.deepEqual(command({ BROWSER: 'firefox --new-tab %s:chromium' }), { program: 'firefox', args: ['--new-tab', '%s'] });
  // WSL: the Windows browser, through wslu when it is installed.
  assert.deepEqual(command({ WSL_DISTRO_NAME: 'Ubuntu' }, () => true), { program: 'wslview', args: [] });
  assert.deepEqual(command({ WSL_DISTRO_NAME: 'Ubuntu' }, (name) => name === 'explorer.exe'), { program: 'explorer.exe', args: [] });
});

test('an opener that fails says so; one that keeps running is the browser', async () => {
  const calls = [];
  const spawning = (happens) => (program, args) => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    calls.push([program, ...args]);
    queueMicrotask(() => happens(child));
    return child;
  };
  const open = (env, happens) => openInBrowser('https://example.com/?a=1', { env, platform: desktop, spawnImpl: spawning(happens), settleMs: 20 });
  const shown = { DISPLAY: ':0' };
  assert.equal(await open(shown, (child) => child.emit('exit', 0)), true);
  assert.equal(await open(shown, (child) => child.emit('exit', 3)), false, 'xdg-open found no browser');
  assert.equal(await open(shown, (child) => child.emit('error', new Error('ENOENT'))), false);
  assert.equal(await open({ BROWSER: 'firefox --new-tab %s' }, () => {}), true);
  assert.equal(await open({ BROWSER: 'explorer.exe' }, (child) => child.emit('exit', 1)), true, 'explorer.exe always exits with 1');
  assert.deepEqual(calls.at(-2), ['firefox', '--new-tab', 'https://example.com/?a=1']);
  // One that gives up later was taken for the browser: whoever asked hears of it.
  const late = await new Promise((resolve) => {
    openInBrowser('https://example.com/', { env: shown, platform: desktop, settleMs: 5, onFailed: () => resolve('failed'),
      spawnImpl: spawning((child) => setTimeout(() => child.emit('exit', 4), 25)) }).then((opened) => { if (!opened) resolve('not opened'); });
  });
  assert.equal(late, 'failed');
  const before = calls.length;
  assert.equal(await open({}, () => {}), false);
  assert.equal(calls.length, before, 'with no browser nothing is started');
});
