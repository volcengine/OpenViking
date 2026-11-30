// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { supportsFileModes } from '../../daemon/src/platform/index.mjs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  LOCAL_OV_URL, OVRegistrations, detectOpenViking, instanceOvConfig, instanceUserName, requestNamesUser, writeInstanceOvConfig,
} from '../src/ov.mjs';
import { detectRuntimes, which } from '../src/runtimes.mjs';

test('OMP: an exact supported version and a non-empty model catalogue make it available', async () => {
  const calls = [];
  const runtime = (await detectRuntimes({
    env: { PATH: '', OMP_BIN: '/opt/omp/bin/omp-launch' }, piBin: '/managed/pi.js',
    execFileImpl: async (command, args, options) => {
      calls.push([command, args]);
      if (args[0] === '--version') return { stdout: 'omp/19.1.1\n' };
      if (args[0] === 'models') return { stdout: '{"models":[{"selector":"stepfun/step-5-preview","kind":"chat"}]}\n' };
      return { stdout: '' };
    },
  })).find(({ id }) => id === 'omp');
  assert.equal(runtime.installed, true);
  assert.equal(runtime.available, true);
  assert.equal(runtime.bin, '/opt/omp/bin/omp-launch');
  assert.equal(runtime.binEnv, 'OMP_BIN');
  assert.match(runtime.note, /stepfun\/step-5-preview/);
  assert.deepEqual(calls.filter(([, args]) => ['--version', 'models'].includes(args[0])), [
    ['/opt/omp/bin/omp-launch', ['--version']],
    ['/opt/omp/bin/omp-launch', ['models', '--json']],
  ]);
});

test('OMP: setup probes see the same OMP_BINARY override as the daemon', async () => {
  const calls = [];
  const runtime = (await detectRuntimes({
    env: { PATH: '', OMP_BIN: '/opt/omp/bin/omp-launch', OMP_BINARY: '/opt/omp/bin/omp' },
    piBin: '/managed/pi.js',
    execFileImpl: async (command, args, options) => {
      if (command === '/opt/omp/bin/omp-launch') calls.push({ args, env: options.env });
      if (args[0] === '--version') return { stdout: 'omp/19.1.1\n' };
      if (args[0] === 'models') return { stdout: '{"models":[{"selector":"stepfun/step-5-preview","kind":"chat"}]}\n' };
      return { stdout: args.includes('-e') ? '[]' : '' };
    },
  })).find(({ id }) => id === 'omp');
  assert.equal(runtime.available, true);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.env.OMP_BIN, '/opt/omp/bin/omp-launch');
    assert.equal(call.env.OMP_BINARY, '/opt/omp/bin/omp');
  }
});

test('OMP: an unsupported version is unavailable and never reaches model discovery', async () => {
  const calls = [];
  const runtime = (await detectRuntimes({
    env: { PATH: '', OMP_BIN: '/opt/omp/bin/omp-launch' }, piBin: '/managed/pi.js',
    execFileImpl: async (command, args) => {
      calls.push(args);
      return { stdout: args[0] === '--version' ? '19.2.0\n' : '' };
    },
  })).find(({ id }) => id === 'omp');
  assert.equal(runtime.installed, true);
  assert.equal(runtime.available, false);
  assert.match(runtime.note, /19\.1\.1.*19\.2\.0/);
  assert.deepEqual(calls.filter(([arg]) => ['--version', 'models'].includes(arg)), [['--version']]);
});

test('OMP: a missing explicit launcher is not offered', async () => {
  const runtime = (await detectRuntimes({
    env: { PATH: '', OMP_BIN: 'omp-absent' }, piBin: '/managed/pi.js',
    execFileImpl: async () => { assert.fail('a missing launcher must not be executed'); },
  })).find(({ id }) => id === 'omp');
  assert.equal(runtime.installed, false);
  assert.equal(runtime.available, false);
  assert.equal(runtime.bin, null);
  assert.match(runtime.note, /omp-absent/);
});
