// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callRouter, callWorker } from '../src/console/router.mjs';
import { CONSOLE_ROUTER_PATH, CONSOLE_ROUTER_TOKEN, CONSOLE_ROUTER_HEADER, createConsoleRouter } from '../../daemon/src/console-router.mjs';
import { WorkerSettings } from '../../daemon/src/worker-settings.mjs';

const optIn = 'x-superagent-router-settings';
function pair(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-settings-'));
  const file = path.join(dataDir, CONSOLE_ROUTER_TOKEN);
  t.after(() => { fs.rmSync(file, { force: true }); fs.rmdirSync(dataDir); });
  const agent = { dataDir, port: 12345 };
  const config = { ...agent, scheduler: 'workers', workerSlots: 3, workerReservedSlots: 1 };
  const router = { runtime: 'claude', model: 'sonnet', effort: 'high' };
  const workerSettings = new WorkerSettings({ config, store: {}, router: () => router });
  const handle = createConsoleRouter({ config, ready: () => true, tasks: {}, workerSettings,
    available: async () => ({ claude: { available: true } }),
    runtime: { snapshot: async () => ({ ...router, models: [], revision: 3 }) } });
  return { agent, handle };
}

test('only an explicit Router settings GET opts in, including when talking to an older daemon', async t => {
  const { agent } = pair(t);
  const requests = [];
  const old = { runtime: 'claude', revision: 1 };
  const fetchImpl = async (url, options) => {
    requests.push({ url, method: options.method ?? 'GET', flag: options.headers[optIn],
      authenticated: Boolean(options.headers[CONSOLE_ROUTER_HEADER]) });
    return { ok: true, json: async () => old };
  };
  assert.deepEqual(await callRouter(agent, fetchImpl, undefined, { settings: true }), old);
  await callRouter(agent, fetchImpl);
  await callRouter(agent, fetchImpl, { command: 'model' }, { settings: true });
  await callWorker(agent, fetchImpl);
  assert.deepEqual(requests.map(r => r.flag), ['1', undefined, undefined, undefined]);
  assert.deepEqual(requests.map(r => r.method), ['GET', 'GET', 'POST', 'GET']);
  assert(requests.every(r => r.authenticated));
  assert.equal(requests[0].url, 'http://127.0.0.1:12345' + CONSOLE_ROUTER_PATH);
});

test('console and daemon agree on the bundle, identical to the ordinary Worker read', async t => {
  const { agent, handle } = pair(t);
  const fetchImpl = async (url, options) => {
    const request = { method: 'GET', headers: options.headers, socket: { remoteAddress: '127.0.0.1' } };
    const result = await handle(request, new URL(url));
    return { ok: result.status === 200, status: result.status, json: async () => result.body };
  };
  const { initialWorker, ...plain } = await callRouter(agent, fetchImpl, undefined, { settings: true });
  assert.deepEqual(plain, await callRouter(agent, fetchImpl));
  assert.deepEqual(initialWorker, { defaults: await callWorker(agent, fetchImpl), runtime: 'claude', models: [] });
});
