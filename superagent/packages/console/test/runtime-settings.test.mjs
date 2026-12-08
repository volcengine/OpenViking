// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readRuntimeSettings, saveRuntimeSettings } from '../src/console/runtime-settings.mjs';
import { createConsoleServer } from '../src/console/server.mjs';
import { createConsoleClient } from '../console/client.js';
import { recentTranscript } from '../../daemon/src/worker-transcript.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-console-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'config.json');
  const value = { version: 1, defaultInstance: 'one', env: {}, agents: ['one', 'two'].map((id, i) => ({
    id, displayName: id, profile: `cli_${id}`, port: 3738 + i, model: 'codex:custom-model',
    dataDir: path.join(root, id), workspace: path.join(root, 'workspace', id), ovConfig: path.join(root, `${id}.json`),
  })) };
  fs.writeFileSync(file, JSON.stringify(value));
  const env = { HOME: root, USERPROFILE: root, OV_SUPERAGENT_CONFIG: file };
  const settings = readRuntimeSettings('one', env);
  const body = { revision: settings.revision, runtime: 'claude', fallbackRuntime: 'codex', fallbackReturnAfterMs: 600000 };
  return { root, file, value, env, body };
}

test('runtime configuration persists only the selected instance and rejects stale writes', t => {
  const { file, value, env, body } = fixture(t);
  assert.equal(readRuntimeSettings('one', env).fallbackReturnAfterMs, 600000);
  const result = saveRuntimeSettings('one', body, { env });
  assert.equal(result.saved, true);
  assert.equal(result.restartRequired, true);
  assert.equal(result.revision, readRuntimeSettings('one', env).revision);
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.agents[0].primaryRuntime, 'claude');
  assert.equal(saved.agents[0].model, 'claude:');
  assert.deepEqual(saved.agents[1], value.agents[1]);
  assert.throws(() => saveRuntimeSettings('one', body, { env }), { code: 'manifest_conflict' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), saved);
});

test('same-runtime save preserves an explicitly configured model; invalid writes leave file intact', t => {
  const { file, value, env, body } = fixture(t);
  for (const patch of [{ runtime: 'not-a-runtime' }, { fallbackRuntime: 'unknown' }, { fallbackReturnAfterMs: -1 },
    { fallbackReturnAfterMs: 86400001 }, { fallbackReturnAfterMs: 0.5 }, { fallbackReturnAfterMs: '600000' }, { model: 'unrequested' }]) {
    assert.throws(() => saveRuntimeSettings('one', { ...body, ...patch }, { env }), { code: 'invalid_runtime_settings' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), value);
  }
  saveRuntimeSettings('one', { ...body, runtime: 'codex' }, { env });
  assert.equal(JSON.parse(fs.readFileSync(file)).agents[0].model, 'codex:custom-model');
  assert.throws(() => readRuntimeSettings('absent', env), { code: 'instance_not_found' });
});

test('HTTP runtime writes require same origin or bearer and JSON; client can save without running daemon', async t => {
  const { env, body, file } = fixture(t);
  const local = await createConsoleServer({ port: 0, env, apiKey: null, host: '127.0.0.1' });
  t.after(() => local.close());
  const url = new URL('/api/instances/one/runtime-settings', local.url);
  const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  assert.equal((await fetch(url, { ...request, headers: { ...request.headers, origin: 'https://elsewhere.example' } })).status, 403);
  assert.equal((await fetch(url, { ...request, headers: { 'content-type': 'text/plain' } })).status, 400);
  assert.equal((await fetch(url, { ...request, body: '{' })).status, 400);
  assert.equal((await fetch(url, request)).status, 403);
  const remote = await createConsoleServer({ port: 0, env, apiKey: 'fixture-key', host: '127.0.0.1' });
  t.after(() => remote.close());
  assert.equal((await fetch(new URL(url.pathname, remote.url), request)).status, 401);
  const client = createConsoleClient({ baseUrl: remote.url.replace(/\/$/, ''), apiKey: 'fixture-key' }).instance('one');
  const settings = await client.runtimeSettings();
  assert.equal(settings.runtime, 'codex');
  assert.equal((await client.saveRuntimeSettings(body)).restartRequired, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).agents[0].primaryRuntime, 'claude');
  await assert.rejects(client.saveRuntimeSettings(body), { status: 409 });
});

test('console transcript can show multiline inputs without changing handover defaults', t => {
  const { root } = fixture(t);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'request\nmore detail' }] } }) + '\n');
  assert.equal(recentTranscript(file, 'pi')[0].text, 'request (…)');
  assert.equal(recentTranscript(file, 'pi', { fullInputs: true })[0].text, 'request\nmore detail');
});

test('worker session endpoint reads only the task session, handles missing and unsupported storage', async t => {
  const { root, env } = fixture(t);
  const { DatabaseSync } = await import('node:sqlite');
  const { readTaskSession } = await import('../src/console/tasks.mjs');
  const dataDir = path.join(root, 'one');
  fs.mkdirSync(path.join(dataDir, 'workers', 't1'), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
  t.after(() => db.close());
  db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, runtime TEXT, native_session TEXT); INSERT INTO tasks VALUES ('t1', 'pi', 's1'), ('t2', 'pi', NULL), ('t3', 'dsh', 's3'), ('t4', 'pi', 'gone')");
  fs.writeFileSync(path.join(dataDir, 'workers', 't1', 'fixture_s1.jsonl'), JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'request\nfull input' }] } }) + '\n');
  const agent = { dataDir, sessionEnv: env };
  assert.equal(readTaskSession(agent, 't1').entries[0].text, 'request\nfull input');
  assert.equal(readTaskSession(agent, 't2').state, 'none');
  assert.equal(readTaskSession(agent, 't3').state, 'unsupported');
  assert.equal(readTaskSession(agent, 't4').state, 'missing');
  assert.equal(readTaskSession(agent, 't9'), null);
  const server = await createConsoleServer({ port: 0, env, apiKey: 'fixture-key', host: '127.0.0.1' });
  t.after(() => server.close());
  assert.equal((await fetch(new URL('/api/instances/one/tasks/t1/session', server.url))).status, 401);
  const client = createConsoleClient({ baseUrl: server.url.replace(/\/$/, ''), apiKey: 'fixture-key' });
  assert.equal((await client.instance('one').taskSession('t1')).entries.length, 1);
  await assert.rejects(client.instance('two').taskSession('t1'), { status: 503 });
});
