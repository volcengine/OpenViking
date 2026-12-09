// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRemoteSources } from '../src/console/remote-sources.mjs';
import { createConsoleServer } from '../src/console/server.mjs';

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
  const env = { ...process.env, TEST_REMOTE_KEY: 'remote-test-key' };
  const remoteSources = createRemoteSources({
    file, env,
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
        if (legacy && request.url === '/api/instances') payload = { defaultInstance: 'alpha', instances: [{ id: 'alpha', label: 'Legacy instance' }] };
        if (legacy && request.url.startsWith('/api/activity?')) payload = { activities: [
          { id: 8, kind: 'agent.turn_completed', createdAtMs: 108, metadata: {} },
          { id: 7, kind: 'agent.turn_started', createdAtMs: 107, metadata: { input: 'test' } },
        ], nextCursor: 7 };
        response.end(JSON.stringify(payload));
      }).listen(forward.split(':')[0]);
      child.kill = () => remote.close(() => { stops += 1; child.emit('close'); });
      return child;
    },
  });
  const console = await createConsoleServer({ port: 0, host: '127.0.0.1', apiKey: 'local-test-key', env, remoteSources });
  const headers = { authorization: 'Bearer local-test-key' };
  const get = (route, init = {}) => fetch(new URL(route, console.url), { headers, ...init });
  const prefix = 'api/sources/staging/instances';
  try {
    assert.deepEqual(await (await get('api/sources')).json(), { sources: [{ id: 'staging', label: 'Staging' }] });
    assert.equal((await get(prefix + '/alpha/service/start', { method: 'POST' })).status, 405);
    assert.equal((await get(prefix + '/alpha/router')).status, 404);
    assert.equal((await get(prefix, { headers: { ...headers, origin: 'https://elsewhere.example' } })).status, 403);
    assert.equal(starts, 0);
    const [instances, review] = await Promise.all([get(prefix), get(prefix + '/alpha/review-case?task=t1')]);
    assert.deepEqual(await instances.json(), { instances: [] });
    assert.equal(review.status, 404);
    assert.deepEqual(await review.json(), { error: 'remote_review_unavailable' });
    assert.equal(starts, 1);
    assert.deepEqual(requests.map(({ path }) => path).sort(), ['/api/instances', '/api/instances/alpha/review-case?task=t1']);
    assert.ok(requests.every(({ method, host, auth }) => method === 'GET' && host === '127.0.0.1:3737' && auth === 'Bearer remote-test-key'));
    assert.deepEqual(await (await get(prefix + '/alpha/review-inbox')).json(), { error: 'remote_review_unavailable' });
    const post = (route, body) => get(route, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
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
  } finally {
    await console.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stops, 1);
});
