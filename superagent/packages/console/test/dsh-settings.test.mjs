// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readDshSettings, saveDshSettings } from '../src/console/dsh.mjs';
import { createConsoleServer } from '../src/console/server.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-console-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'config.json');
  const value = { version: 1, defaultInstance: 'one', env: {}, agents: ['one', 'two'].map((id, i) => ({
    id, displayName: id, profile: 'cli_' + id, port: 3738 + i, model: 'pi',
    dataDir: path.join(root, id), workspace: path.join(root, 'workspace', id), ovConfig: path.join(root, id + '.json'),
  })) };
  fs.writeFileSync(file, JSON.stringify(value));
  const env = { HOME: root, USERPROFILE: root, OV_SUPERAGENT_CONFIG: file };
  const body = { ...readDshSettings('one', env), version: '0.2.2-rc.5', model: 'fixture', api: 'openai-completions',
    baseURL: 'https://example.com/v1', apiKey: 'test-only-secret' };
  return { file, value, env, body };
}
test('console config validates before publishing, keeps other instances and never returns keys', async t => {
  const { file, value, env, body } = fixture(t);
  const calls = [];
  const result = await saveDshSettings('one', body, { env,
    install: async () => { calls.push('install'); return '/managed/bin.js'; },
    validate: async ({ draft }) => { calls.push('validate'); assert.equal(draft.keyValue, body.apiKey); return { ok: true }; },
    write: async ({ dshHomeMode }) => { calls.push('write'); assert.equal(dshHomeMode, 'isolated'); },
  });
  assert.deepEqual(calls, ['install', 'validate', 'write']);
  assert.deepEqual(result, { saved: true, restartRequired: true });
  const saved = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(saved.agents[1], value.agents[1]);
  assert.equal(saved.agents[0].dshVersion, body.version);
  assert.match(saved.agents[0].model, /^dsh:console-.*\/fixture$/);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(body.apiKey));
  assert.ok(!JSON.stringify(readDshSettings('one', env)).includes(body.apiKey));
  await assert.rejects(saveDshSettings('one', body, { env }), { code: 'manifest_conflict' });
});
test('download failure and a concurrent config edit leave the manifest intact', async t => {
  const { file, value, env, body } = fixture(t);
  await assert.rejects(saveDshSettings('one', body, { env, install: async () => { throw Error('offline'); } }), { code: 'dsh_install_failed' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), value);
  const changed = structuredClone(value); changed.agents[1].displayName = 'elsewhere';
  await assert.rejects(saveDshSettings('one', body, { env,
    install: async () => { fs.writeFileSync(file, JSON.stringify(changed)); return '/managed/bin.js'; },
    validate: async () => ({ ok: true }), write: async () => assert.fail('must not write'),
  }), { code: 'manifest_conflict' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), changed);
});
test('HTTP mutation keeps authentication and rejects cross-origin, non-JSON and invalid versions', async t => {
  const { env, body } = fixture(t);
  const local = await createConsoleServer({ port: 0, env, apiKey: null, host: '127.0.0.1' });
  t.after(() => local.close());
  const url = new URL('/api/instances/one/dsh', local.url);
  const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, version: 'latest' }) };
  assert.equal((await fetch(url, { ...request, headers: { ...request.headers, origin: 'https://elsewhere.example' } })).status, 403);
  assert.equal((await fetch(url, { ...request, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await fetch(url, request)).status, 400);
  assert.equal((await fetch(url, { ...request, body: '{' })).status, 400);
  const remote = await createConsoleServer({ port: 0, env, apiKey: 'fixture-key', host: '127.0.0.1' });
  t.after(() => remote.close());
  const remoteUrl = new URL('/api/instances/one/dsh', remote.url);
  // Web setup and DSH settings share one server after #9052.
  const setupUrl = new URL('/api/setup', remote.url);
  assert.equal((await fetch(setupUrl)).status, 401);
  const setupState = await (await fetch(setupUrl, { headers: { authorization: 'Bearer fixture-key' } })).json();
  assert.equal(setupState.writable, true);
  assert.equal((await fetch(new URL('/api/setup/sessions', local.url), request)).status, 403);
  assert.equal((await fetch(remoteUrl, { headers: { authorization: 'Bearer fixture-key' } })).status, 200);

  assert.equal((await fetch(remoteUrl, request)).status, 401);
  assert.equal((await fetch(remoteUrl, { ...request, headers: { ...request.headers, authorization: 'Bearer fixture-key' } })).status, 400);
});

test('console client submits credentials in JSON body with authentication, never in URL', async () => {
  const { createConsoleClient } = await import('../console/client.js');
  const calls = [];
  const client = createConsoleClient({ apiKey: 'token', fetch: async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ saved: true }) };
  } });
  await client.instance('one').saveDsh({ apiKey: 'test-secret', version: '0.2.2-rc.5' });
  assert.equal(calls[0].url, '/api/instances/one/dsh');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.authorization, 'Bearer token');
  assert.equal(calls[0].options.headers['content-type'], 'application/json');
  assert.equal(JSON.parse(calls[0].options.body).apiKey, 'test-secret');
});
