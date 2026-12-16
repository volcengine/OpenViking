// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConsoleClient } from '../console/client.js';
import { createRemoteSources } from '../src/console/remote-sources.mjs';
import { createConsoleServer } from '../src/console/server.mjs';

test('a Console configured with an API key keeps the local SSH identity private', async () => {
  const console = await createConsoleServer({
    port: 0, host: '127.0.0.1', apiKey: 'local-test-key',
    remoteSources: { handle: () => assert.fail('SSH source handler reached'), close() {} },
  });
  const request = (route, method = 'GET') => fetch(new URL(route, console.url), {
    method, headers: { authorization: 'Bearer local-test-key' },
  });
  try {
    assert.equal((await request('ready')).status, 200);
    assert.equal((await request('api/sources')).status, 403);
    assert.equal((await request('api/sources/staging/instances')).status, 403);
    assert.equal((await request('api/sources', 'POST')).status, 403);
    assert.equal((await request('api/sources/staging/delete', 'POST')).status, 403);
  } finally {
    await console.close();
  }
});

test('configured remote sources share one tunnel and allow scoped GETs only', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vika-source-test-'));
  const file = path.join(dir, 'sources.json');
  fs.writeFileSync(file, JSON.stringify({ sources: [{
    id: 'staging', label: 'Staging', sshHost: 'vika-staging', apiKeyEnv: 'TEST_REMOTE_KEY',
  }] }));
  const requests = [];
  let starts = 0;
  let stops = 0;
  let legacy = false;
  const stopped = new EventEmitter();
  const env = { ...process.env, TEST_REMOTE_KEY: 'remote-test-key' };
  const remoteSources = createRemoteSources({
    file, env, idleTimeoutMs: 1000,
    spawnSsh(command, args) {
      starts += 1;
      assert.equal(command, 'ssh');
      assert.equal(args.at(-1), 'vika-staging');
      assert.ok(args.includes('StrictHostKeyChecking=yes'));
      assert.ok(args.includes('-nNT'));
      const forward = args[args.indexOf('-L') + 1];
      assert.ok(forward.endsWith(':127.0.0.1:3737'));
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      const remote = http.createServer((request, response) => {
        requests.push({ path: request.url, method: request.method, host: request.headers.host, auth: request.headers.authorization });
        const missing = request.url.includes('/review-') || (legacy && request.url.startsWith('/api/instances/alpha/activity'));
        response.writeHead(missing ? 404 : 200, { 'content-type': 'application/json' });
        let payload = missing ? { error: 'not_found' } : { instances: [] };
        if (['/api/instances/alpha/tasks', '/api/instances/alpha/tasks/t1'].includes(request.url)) payload = { writable: true };
        if (legacy && request.url === '/api/instances') payload = { defaultInstance: 'alpha', instances: [{ id: 'alpha', label: 'Legacy instance' }] };
        if (legacy && request.url.startsWith('/api/activity?')) payload = { activities: [
          { id: 8, kind: 'agent.turn_completed', createdAtMs: 108, metadata: {} },
          { id: 7, kind: 'agent.turn_started', createdAtMs: 107, metadata: { input: 'test' } },
        ], nextCursor: 7 };
        response.end(JSON.stringify(payload));
      }).listen(forward.split(':')[0]);
      child.kill = () => remote.close(() => {
        stops += 1;
        child.emit('close');
        stopped.emit('tunnel');
      });
      return child;
    },
  });
  const console = await createConsoleServer({ port: 0, host: '127.0.0.1', apiKey: null, env, remoteSources });
  const get = (route, init = {}) => fetch(new URL(route, console.url), init);
  const prefix = 'api/sources/staging/instances';
  try {
    assert.deepEqual(await (await get('api/sources')).json(), { sources: [{ id: 'staging', label: 'Staging' }] });
    assert.equal((await get(prefix + '/alpha/service/start', { method: 'POST' })).status, 405);
    assert.equal((await get(prefix + '/alpha/router')).status, 404);
    assert.equal((await get(prefix, { headers: { origin: 'https://elsewhere.example' } })).status, 403);
    assert.equal((await get(prefix, { headers: { forwarded: 'for=192.0.2.2' } })).status, 403);
    assert.equal((await get(prefix, { headers: { 'x-forwarded-for': '192.0.2.2' } })).status, 403);
    assert.equal(starts, 0);
    const [instances, review] = await Promise.all([get(prefix), get(prefix + '/alpha/review-case?task=t1')]);
    assert.deepEqual(await instances.json(), { instances: [] });
    assert.equal(review.status, 404);
    assert.deepEqual(await review.json(), { error: 'remote_review_unavailable' });
    assert.equal(starts, 1);
    assert.deepEqual(requests.map(({ path }) => path).sort(), ['/api/instances', '/api/instances/alpha/review-case?task=t1']);
    assert.ok(requests.every(({ method, host, auth }) => method === 'GET' && host === '127.0.0.1:3737' && auth === 'Bearer remote-test-key'));
    assert.equal((await get(prefix + '/alpha/quality?days=7')).status, 200);
    assert.equal(requests.at(-1).path, '/api/instances/alpha/quality?days=7');
    // Older remote Consoles include stored model results unless asked for rules only.
    const client = createConsoleClient({ baseUrl: new URL(console.url).origin, source: 'staging' }).instance('alpha');
    assert.equal(client.analysis, null);
    await client.quality(7);
    assert.equal(requests.at(-1).path, '/api/instances/alpha/quality?days=7&mode=rules');
    await client.quality({ start: 100, end: 200 });
    assert.equal(requests.at(-1).path, '/api/instances/alpha/quality?start=100&end=200&mode=rules');
    assert.equal((await get(prefix + '/alpha/quality/analysis')).status, 404);
    assert.equal((await get(prefix + '/alpha/quality/analysis/history')).status, 404);
    for (const route of ['/alpha/tasks', '/alpha/tasks/t1']) {
      assert.equal((await (await get(prefix + route)).json()).writable, false);
    }
    assert.deepEqual(await (await get(prefix + '/alpha/review-inbox')).json(), { error: 'remote_review_unavailable' });
    const post = (route, body) => get(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const added = await post('api/sources', { label: 'Second source', sshHost: 'other-vika', port: 3740 });
    assert.equal(added.status, 201);
    assert.deepEqual((await added.json()).sources.at(-1), { id: 'other-vika', label: 'Second source' });
    assert.equal((await post('api/sources/other-vika/delete', {})).status, 200);
    assert.equal((await get('api/sources/other-vika/instances')).status, 404);
    assert.equal(starts, 1);

    legacy = true;
    const activity = await get(prefix + '/alpha/activity?after=6');
    assert.equal(activity.status, 200);
    assert.equal(requests.at(-1).path, '/api/activity?instance=alpha&limit=100&after=6');
    const feed = await activity.json();
    assert.equal(feed.nextBefore, null);
    assert.deepEqual(feed.activities.map(({ id, at, detail }) => [id, at, detail]), [[7, 107, { input: 'test' }], [8, 108, {}]]);
    assert.deepEqual(await (await get(prefix)).json(), {
      activityOnly: true, instances: [{ id: 'alpha', displayName: 'Legacy instance', isDefault: true }],
    });
    assert.equal((await get(prefix + '/alpha/tasks')).status, 404);
    const focused = await get(prefix + '/alpha/activity?input=7');
    assert.equal(focused.status, 404);
    assert.deepEqual(await focused.json(), { error: 'remote_activity_focus_unavailable' });

    await once(stopped, 'tunnel', { signal: AbortSignal.timeout(5000) });
    assert.equal(stops, 1, 'idle tunnel closes without removing its source');
    assert.equal((await get(prefix)).status, 200);
    assert.equal(starts, 2, 'selecting the same source reconnects');
    const closed = once(stopped, 'tunnel', { signal: AbortSignal.timeout(5000) });
    assert.equal((await post('api/sources/staging/delete', {})).status, 200);
    await closed;
    assert.equal(stops, 2, 'removing the source closes its replacement tunnel');
  } finally {
    await console.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses a new source where no tunnel can be opened, and still removes one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vika-source-test-'));
  const file = path.join(dir, 'sources.json');
  fs.writeFileSync(file, JSON.stringify({ sources: [{ id: 'stale', label: 'Stale', sshHost: 'stale-host' }] }));
  const remoteSources = createRemoteSources({
    file, env: process.env, canTunnel: false,
    spawnSsh() { assert.fail('a tunnel must not start where it cannot work'); },
  });
  const url = (route) => new URL('http://localhost' + route);
  const post = (route, body) => remoteSources.handle(url(route), { method: 'POST', body });
  try {
    assert.deepEqual((await remoteSources.handle(url('/api/sources'))).body, { sources: [{ id: 'stale', label: 'Stale' }] });
    const added = await post('/api/sources', { label: 'Second', sshHost: 'other-host' });
    assert.equal(added.status, 501);
    assert.deepEqual(added.body, { error: 'remote_ssh_platform' });
    assert.deepEqual((await remoteSources.handle(url('/api/sources'))).body, { sources: [{ id: 'stale', label: 'Stale' }] });
    assert.equal((await post('/api/sources/stale/delete', {})).status, 200);
    assert.deepEqual((await remoteSources.handle(url('/api/sources'))).body, { sources: [] });
  } finally {
    remoteSources.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
