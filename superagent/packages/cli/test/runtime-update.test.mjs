// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { belowMinimum, newerVersion, olderThan } from '../src/runtime-update.mjs';

function home(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-update-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const registry = (version, calls = []) => async (url) => {
  calls.push(url);
  return Response.json({ version });
};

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

test('the version that is out is named only for a CLI that is older and could be looked up', async (t) => {
  const env = { HOME: home(t) };
  const calls = [];
  const newer = (runtime, options = {}) => newerVersion(runtime, { env, fetchImpl: registry('0.177.3', calls), ...options });
  assert.equal(await newer({ id: 'codex', version: '0.141.0' }), '0.177.3');
  assert.equal(calls[0], 'https://registry.npmjs.org/@openai/codex/latest');
  assert.equal(await newer({ id: 'codex', version: '0.177.3' }), null);
  assert.equal(await newer({ id: 'codex', version: null }), null);
  assert.equal(await newer({ id: 'pi', version: '0.1.0' }), null);
  assert.equal(await newer({ id: 'codex', version: '0.1.0' }, { fetchImpl: async () => { throw new TypeError('offline'); } }), null);
  assert.equal(calls.length, 2, 'only a CLI with a version is looked up');
  fs.writeFileSync(path.join(env.HOME, '.npmrc'), 'registry=https://mirror.example/npm/\n');
  await newer({ id: 'claude', version: '2.1.300' });
  assert.equal(calls.at(-1), 'https://mirror.example/npm/@anthropic-ai/claude-code/latest');
});
