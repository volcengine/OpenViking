// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { startHttpApi } from '../src/http-api.mjs';
import { getRuntimeDefinition } from '../src/runtime-catalog.mjs';
import { WorkerSettings } from '../src/worker-settings.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function memoryStore(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getSetting: (key) => values.get(key) ?? '',
    setSetting: (key, value) => values.set(key, value),
    transaction: (fn) => fn(),
  };
}

function fakeRuntime() {
  const state = {
    runtime: 'codex',
    model: 'gpt-x',
    effort: 'medium',
    models: [{ id: 'gpt-x', efforts: ['low', 'medium', 'high'] }],
    revision: 1,
  };
  const modelsFor = (runtime) => (runtime === 'pi'
    ? [{ id: 'pi-x', efforts: [...getRuntimeDefinition('pi').efforts] }]
    : [{ id: 'gpt-x', efforts: ['low', 'medium', 'high'] }]);
  return {
    state,
    snapshot: () => ({
      runtime: state.runtime,
      model: state.model,
      resolvedModel: state.model,
      effort: state.effort,
      models: state.models,
      revision: state.revision,
      capabilities: getRuntimeDefinition(state.runtime).capabilities,
      session: { connected: true },
      queued: 0,
      phase: 'ready',
      work: { turnInProgress: false },
    }),
    transition(request) {
      if (request.kind === 'select-runtime') {
        state.runtime = request.runtime;
        state.model = '';
        state.models = modelsFor(request.runtime);
        state.revision += 1;
        return { ok: true, runtime: request.runtime };
      }
      if (request.kind === 'select-model') {
        state.model = request.selector;
        state.revision += 1;
        return { ok: true, model: request.selector };
      }
      if (request.kind === 'select-effort') {
        state.effort = request.effort;
        state.revision += 1;
        return { ok: true, effort: request.effort };
      }
      return { ok: true };
    },
  };
}

function fakeTasks() {
  return {
    slots: 3,
    reservedSlots: 1,
    limits: () => ({ slots: 3, reservedSlots: 1 }),
    overview: ({ recent = 5 } = {}) => ({
      live: [{
        id: 't1', title: '查一下构建失败的原因', status: 'running', runtime: 'codex', round: 1,
        turns: 0, chatName: 'OVSA', turnStartedAt: 1_700_000_000_000, created_at_ms: 1_699_000_000_000,
        report: null,
      }].slice(0, recent || 0),
      ended: [],
      total: 4,
      slots: { used: 1, of: 3, reserved: 0, reservedOf: 1 },
    }),
  };
}

function request(port, target, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const call = http.request({ hostname: '127.0.0.1', port, path: target, method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    call.on('error', reject);
    if (body !== null) call.write(body);
    call.end();
  });
}

describe('admin api', { concurrency: false }, () => {
  let directory;
  let server;
  let port;
  let runtime;
  let workers;
  let tasks;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-admin-'));
    runtime = fakeRuntime();
    workers = new WorkerSettings({ store: memoryStore(), config: {}, router: () => ({ runtime: runtime.state.runtime, model: runtime.state.model, effort: runtime.state.effort }) });
    tasks = fakeTasks();
    server = await startHttpApi({
      config: { host: '127.0.0.1', port: 0, dataDir: directory, adminToken: '', adminOrigins: [], instanceId: 'demo' },
      store: {},
      logger: quietLogger,
      serviceSnapshot: () => ({
        healthy: true,
        ready: true,
        body: { status: 'ready', subscriber: 'running', uptimeSeconds: 42, connectors: { lark: { running: true } } },
      }),
      admin: { runtime, workers, tasks, version: '9.9.9-test' },
    });
    port = server.address().port;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('reports one aggregated status document', async () => {
    const response = await request(port, '/api/v1/admin/status');
    assert.equal(response.status, 200);
    assert.equal(response.json.daemon.version, '9.9.9-test');
    assert.equal(response.json.daemon.instanceId, 'demo');
    assert.equal(response.json.daemon.uptimeSeconds, 42);
    assert.deepEqual(response.json.router, {
      runtime: 'codex', model: 'gpt-x', resolvedModel: 'gpt-x', effort: 'medium', phase: 'ready',
      connected: true, queued: 0,
    });
    assert.equal(response.json.workers.runtime, 'router');
    assert.equal(response.json.workers.effectiveRuntime, 'codex');
    assert.equal(response.json.workers.inUse, 1);
    assert.equal(response.json.tasks.total, 4);
    assert.equal(response.json.tasks.live[0].title, '查一下构建失败的原因');
    assert.match(response.json.revision, /^[a-f0-9]{16}$/);
  });

  it('applies router and worker settings through the command layer and audits them', async () => {
    const before = await request(port, '/api/v1/admin/settings');
    assert.equal(before.status, 200);
    assert.equal(before.json.restartRequired, false);
    assert.ok(before.json.options.runtimes.some((entry) => entry.id === 'codex' && entry.models.includes('gpt-x')));

    const response = await request(port, '/api/v1/admin/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: before.json.revision,
        router: { runtime: 'pi', model: 'pi-x', effort: 'low' },
        worker: { runtime: 'codex', model: 'gpt-x', slots: 5, reservedSlots: 2 },
      }),
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.ok, true);
    const keys = response.json.steps.map((step) => step.key);
    assert.deepEqual(keys, ['router.runtime', 'router.model', 'router.effort', 'worker.runtime', 'worker.model', 'worker.slots']);
    assert.equal(runtime.state.runtime, 'pi');
    assert.equal(runtime.state.effort, 'low');
    assert.equal(workers.configuredRuntime(), 'codex');
    assert.deepEqual(workers.limits(), { slots: 5, reservedSlots: 2 });
    assert.equal(response.json.settings.worker.slots, 5);

    const audit = await request(port, '/api/v1/admin/audit');
    assert.equal(audit.status, 200);
    assert.equal(audit.json.entries.length, 1);
    assert.equal(audit.json.entries[0].ok, true);
    assert.equal(audit.json.entries[0].steps.length, 6);
    assert.equal(JSON.stringify(audit.json).includes('查一下构建失败'), false);
    assert.equal(fs.statSync(path.join(directory, 'admin-audit.jsonl')).mode & 0o777, 0o600);
  });

  it('refuses a submission made against an older revision', async () => {
    const response = await request(port, '/api/v1/admin/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 'stale', router: { effort: 'high' } }),
    });
    assert.equal(response.status, 409);
    assert.equal(response.json.error, 'stale');
    assert.equal(runtime.state.effort, 'medium');
  });

  it('rejects unknown fields and bad values instead of ignoring them', async () => {
    for (const body of [
      { router: { nope: 1 } },
      { worker: { slots: 0 } },
      { worker: { slots: 1.5 } },
      { router: { runtime: 'not-a-runtime' } },
      { worker: { runtime: 'volc' } },
      { unexpected: true },
    ]) {
      const response = await request(port, '/api/v1/admin/settings', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
    }
  });

  it('answers CORS only for loopback pages, and keeps other origins out', async () => {
    const local = await request(port, '/api/v1/admin/status', {
      headers: { origin: 'http://127.0.0.1:1933' },
    });
    assert.equal(local.status, 200);
    assert.equal(local.headers['access-control-allow-origin'], 'http://127.0.0.1:1933');
    assert.equal(local.headers.vary, 'origin');

    const preflight = await request(port, '/api/v1/admin/settings', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'PUT' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'http://localhost:3000');
    assert.match(preflight.headers['access-control-allow-headers'], /authorization/);

    const foreign = await request(port, '/api/v1/admin/status', { headers: { origin: 'https://evil.example' } });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json.error, 'origin_not_allowed');
    assert.equal(foreign.headers['access-control-allow-origin'], undefined);
  });

  it('requires the token when one is configured', async () => {
    await new Promise((resolve) => server.close(resolve));
    server = await startHttpApi({
      config: {
        host: '127.0.0.1', port: 0, dataDir: directory,
        adminToken: 'test-admin-token-123456', adminOrigins: [], instanceId: 'demo',
      },
      store: {},
      logger: quietLogger,
      serviceSnapshot: () => ({ healthy: true, ready: true, body: {} }),
      admin: { runtime, workers, tasks },
    });
    port = server.address().port;

    const denied = await request(port, '/api/v1/admin/status');
    assert.equal(denied.status, 401);

    const allowed = await request(port, '/api/v1/admin/status', {
      headers: { authorization: 'Bearer test-admin-token-123456' },
    });
    assert.equal(allowed.status, 200);

    const wrong = await request(port, '/api/v1/admin/status', {
      headers: { authorization: 'Bearer test-admin-token-000000' },
    });
    assert.equal(wrong.status, 401);
  });

  it('leaves the read-only activity surface GET-only', async () => {
    const response = await request(port, '/api/v1/admin/settings', { method: 'DELETE' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.allow, 'GET, PUT');
  });
});
