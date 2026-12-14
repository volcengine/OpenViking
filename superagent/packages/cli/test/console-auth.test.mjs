// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { supportsFileModes } from '../../daemon/src/platform/index.mjs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { consoleAuthCommand } from '../src/console-auth.mjs';

test('console auth saves the key, host and port, keeps other secrets, restarts the console, shows and removes them', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-console-auth-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const env = { HOME: home, PATH: '' };
  const secrets = path.join(home, '.ov-superagent', 'secrets.env');
  const out = [];
  let restarts = 0;
  const options = { env, stdout: { write: (text) => out.push(text) }, restart: async () => { restarts += 1; return 0; } };

  assert.equal(await consoleAuthCommand(['--show'], options), 0);
  assert.match(out.join(''), /No API key|没有设置/);
  assert.match(out.join(''), /port: 3737/);
  out.length = 0;

  // No secrets.env yet: the first key creates it.
  assert.equal(await consoleAuthCommand([], options), 0);
  assert.match(fs.readFileSync(secrets, 'utf8'), /^OV_SUPERAGENT_CONSOLE_API_KEY=[\w-]{43}\n$/);
  if (supportsFileModes) assert.equal(fs.statSync(secrets).mode & 0o777, 0o600);

  fs.writeFileSync(secrets, 'ARK_API_KEY=keep-me\nOV_SUPERAGENT_CONSOLE_API_KEY=old-key-0123456789\n');
  assert.equal(await consoleAuthCommand(['--host', '127.0.0.1'], options), 0);
  const key = fs.readFileSync(secrets, 'utf8')
    .match(/^ARK_API_KEY=keep-me\nOV_SUPERAGENT_CONSOLE_API_KEY=([\w-]{43})\nOV_SUPERAGENT_CONSOLE_HOST=127\.0\.0\.1\n$/)[1];
  // A new key keeps the saved host.
  assert.equal(await consoleAuthCommand(['--key', 'my-own-key-0123456789'], options), 0);
  const withKey = 'ARK_API_KEY=keep-me\nOV_SUPERAGENT_CONSOLE_API_KEY=my-own-key-0123456789\nOV_SUPERAGENT_CONSOLE_HOST=127.0.0.1\n';
  assert.equal(fs.readFileSync(secrets, 'utf8'), withKey);
  assert.notEqual(key, 'my-own-key-0123456789');
  assert.equal(restarts, 3);

  // A port on its own moves the console, keeps the key, and does not add one.
  assert.equal(await consoleAuthCommand(['-p', '8080'], options), 0);
  assert.equal(fs.readFileSync(secrets, 'utf8'), `${withKey}OV_SUPERAGENT_CONSOLE_PORT=8080\n`);
  assert.equal(await consoleAuthCommand(['--port', '8081'], options), 0);
  const withPort = `${withKey}OV_SUPERAGENT_CONSOLE_PORT=8081\n`;
  assert.equal(fs.readFileSync(secrets, 'utf8'), withPort);
  assert.equal(restarts, 5);

  await assert.rejects(consoleAuthCommand(['--key', 'short'], options), /16/);
  await assert.rejects(consoleAuthCommand(['--port', '70000'], options), /65535/);
  await assert.rejects(consoleAuthCommand(['-p', 'http'], options), /65535/);
  await assert.rejects(consoleAuthCommand(['--nope'], options), /console auth/);
  out.length = 0;
  assert.equal(await consoleAuthCommand(['--show'], options), 0);
  assert.equal(out.join(''), 'OV_SUPERAGENT_CONSOLE_API_KEY=my-own-key-0123456789\nhost: 127.0.0.1\nport: 8081\n');

  // --off removes the key and host; a port stays.
  assert.equal(await consoleAuthCommand(['--off'], options), 0);
  assert.equal(fs.readFileSync(secrets, 'utf8'), 'ARK_API_KEY=keep-me\nOV_SUPERAGENT_CONSOLE_PORT=8081\n');
  assert.equal(restarts, 6);
});
