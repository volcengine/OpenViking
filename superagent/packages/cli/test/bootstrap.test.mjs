// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd. and OpenViking contributors.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const BOOTSTRAP = fileURLToPath(new URL('../../../scripts/bootstrap.sh', import.meta.url));
const SKIP = process.platform === 'win32' ? 'bootstrap.sh is a POSIX script' : false;

// Prints what the bootstrap handed it, one bracketed argument per line, and
// exits with $FAKE_EXIT.
const FAKE_INSTALLER = `#!/bin/sh
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd. and the OpenViking contributors.
# SPDX-License-Identifier: AGPL-3.0

# OpenViking SuperAgent installer.
for arg in "$@"; do printf 'arg=[%s]\\n' "$arg"; done
if [ -c /dev/stdin ]; then echo stdin=device; else echo stdin=other; fi
exit "\${FAKE_EXIT:-0}"
`;

async function withServer(t, body) {
  const server = http.createServer((req, res) => {
    if (req.url !== '/install.sh') { res.statusCode = 404; return res.end(); }
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-bootstrap-'));
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  t.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { base: `http://127.0.0.1:${server.address().port}/`, tmp };
}

// As `curl ... | sh -s -- <args>`: the script arrives on stdin. detached gives
// the child no controlling terminal, so /dev/tty cannot be opened.
function run(args, { base, tmp }, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-s', '--', ...args], {
      env: { PATH: process.env.PATH, HOME: tmp, OV_SUPERAGENT_DOWNLOAD_BASE: base, TMPDIR: tmp, ...env },
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject).on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(fs.readFileSync(BOOTSTRAP));
  });
}

const argsOf = stdout => stdout.split('\n').filter(line => line.startsWith('arg=')).map(line => line.slice(5, -1));

test('passes the arguments through, keeps piped stdin from the installer and returns its status', { skip: SKIP }, async (t) => {
  const server = await withServer(t, FAKE_INSTALLER);
  const result = await run(['--version', '0.5.0', '--lang', 'en', 'with spaces', ''], server);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(argsOf(result.stdout), ['--version', '0.5.0', '--lang', 'en', 'with spaces', '']);
  assert.match(result.stdout, /^stdin=device$/m, 'without a terminal the installer reads /dev/null');
  assert.deepEqual(fs.readdirSync(server.tmp), [], 'the downloaded installer is removed');
  const failed = await run([], server, { FAKE_EXIT: '3' });
  assert.equal(failed.status, 3);
  assert.deepEqual(fs.readdirSync(server.tmp), []);
});

test('refuses a file that is not the SuperAgent installer, and a failed download', { skip: SKIP }, async (t) => {
  const page = '<!doctype html>\n<html><body># OpenViking SuperAgent installer.</body></html>\n';
  for (const body of [page, FAKE_INSTALLER.replace('# OpenViking SuperAgent installer.', '# Something else.')]) {
    const server = await withServer(t, body);
    const result = await run(['--version', '0.5.0'], server);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /install\.sh is not the OpenViking SuperAgent installer/);
    assert.deepEqual(fs.readdirSync(server.tmp), []);
  }
  const server = await withServer(t, FAKE_INSTALLER);
  const missing = await run([], { ...server, base: `${server.base}missing/` });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /could not download/);
});

test('the real installer carries the line the bootstrap checks for', () => {
  const head = fs.readFileSync(fileURLToPath(new URL('../../../scripts/install.sh', import.meta.url)), 'utf8').split('\n').slice(0, 6);
  assert.ok(head[0].startsWith('#!'));
  assert.ok(head.includes('# OpenViking SuperAgent installer.'));
  const windows = fs.readFileSync(fileURLToPath(new URL('../../../scripts/windows/install-preview.ps1', import.meta.url)), 'utf8').replace(/^﻿/, '').split('\n').slice(0, 6);
  assert.ok(windows.some(line => line.startsWith('# OpenViking SuperAgent installer for Windows')));
  const ps1 = fs.readFileSync(fileURLToPath(new URL('../../../scripts/windows/bootstrap.ps1', import.meta.url)));
  assert.ok(ps1.every(byte => byte < 0x80), 'bootstrap.ps1 is ASCII without a BOM: irm | iex would read a BOM as a token');
});
