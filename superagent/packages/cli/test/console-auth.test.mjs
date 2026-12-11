// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { supportsFileModes } from '../../daemon/src/platform/index.mjs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { consoleAuthCommand } from '../src/console-auth.mjs';

test('console auth saves the key and host, keeps other secrets, restarts the console, shows and removes them', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-console-auth-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const env = { HOME: home, PATH: '' };
  const secrets = path.join(home, '.ov-superagent', 'secrets.env');
  const out = [];
  let restarts = 0;
  const options = {
    env,
    stdout: { write: (text) => out.push(text) },
    restart: async () => { restarts += 1; return 0; },
    platform: 'win32',
  };

  assert.equal(await consoleAuthCommand(['--show'], options), 0);
  assert.match(out.join(''), /No API key|没有设置/);

  // An installed console: the installer linked the fixed Node the console runs on.
  fs.mkdirSync(path.join(home, '.ov-superagent', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ov-superagent', 'runtime', 'node.exe'), '');

  // No secrets.env yet: the first key creates it.
  assert.equal(await consoleAuthCommand([], options), 0);
  assert.match(fs.readFileSync(secrets, 'utf8'), /^OV_SUPERAGENT_CONSOLE_API_KEY=[\w-]{43}\n$/);
  if (supportsFileModes) assert.equal(fs.statSync(secrets).mode & 0o777, 0o600);
  // No --host means every interface: Windows will ask once for the console's
  // fixed Node path, so say so before the console restarts onto the LAN.
  assert.match(out.join(''), /Windows 会问一次|Windows asks once/);

  fs.writeFileSync(secrets, 'ARK_API_KEY=keep-me\nOV_SUPERAGENT_CONSOLE_API_KEY=old-key-0123456789\n');
  assert.equal(await consoleAuthCommand(['--host', '127.0.0.1'], options), 0);
  const key = fs.readFileSync(secrets, 'utf8')
    .match(/^ARK_API_KEY=keep-me\nOV_SUPERAGENT_CONSOLE_API_KEY=([\w-]{43})\nOV_SUPERAGENT_CONSOLE_HOST=127\.0\.0\.1\n$/)[1];
  // A new key keeps the saved host.
  assert.equal(await consoleAuthCommand(['--key', 'my-own-key-0123456789'], options), 0);
  assert.equal(fs.readFileSync(secrets, 'utf8'),
    'ARK_API_KEY=keep-me\nOV_SUPERAGENT_CONSOLE_API_KEY=my-own-key-0123456789\nOV_SUPERAGENT_CONSOLE_HOST=127.0.0.1\n');
  assert.notEqual(key, 'my-own-key-0123456789');
  assert.equal(restarts, 3);

  await assert.rejects(consoleAuthCommand(['--key', 'short'], options), /16/);
  await assert.rejects(consoleAuthCommand(['--nope'], options), /console auth/);
  out.length = 0;
  assert.equal(await consoleAuthCommand(['--show'], options), 0);
  assert.equal(out.join(''), 'OV_SUPERAGENT_CONSOLE_API_KEY=my-own-key-0123456789\nhost: 127.0.0.1\n');

  assert.equal(await consoleAuthCommand(['--off'], options), 0);
  assert.equal(fs.readFileSync(secrets, 'utf8'), 'ARK_API_KEY=keep-me\n');
  assert.equal(restarts, 4);
});

test('the Windows Firewall hint appears only for a console opened beyond this machine', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-console-auth-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const out = [];
  const options = {
    env: { HOME: home, PATH: '' },
    stdout: { write: (text) => out.push(text) },
    restart: async () => 0,
  };
  // Every interface, installed (the installer linked runtime\node.exe): a hint on
  // Windows, nothing on macOS/Linux.
  fs.mkdirSync(path.join(home, '.ov-superagent', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ov-superagent', 'runtime', 'node.exe'), '');
  assert.equal(await consoleAuthCommand(['--key', 'my-own-key-0123456789'], { ...options, platform: 'win32' }), 0);
  assert.match(out.join(''), /Windows 会问一次|Windows asks once/);
  out.length = 0;
  assert.equal(await consoleAuthCommand(['--key', 'my-own-key-0123456789', '--host', '0.0.0.0'], { ...options, platform: 'darwin' }), 0);
  assert.doesNotMatch(out.join(''), /Windows/);
  // Loopback only: the console cannot be reached from elsewhere, so no hint.
  out.length = 0;
  assert.equal(await consoleAuthCommand(['--key', 'my-own-key-0123456789', '--host', '127.0.0.1'], { ...options, platform: 'win32' }), 0);
  assert.doesNotMatch(out.join(''), /Windows/);
});
