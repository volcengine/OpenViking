// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// The daemon-side settings endpoint and the CLI's handle on it: discovery,
// token, proxying to the shared session client, and the lifetime tie.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DSH_SETTINGS_ENDPOINT_FILE, DSH_SETTINGS_ENDPOINT_VERSION, DSH_SETTINGS_HEADER,
  DshSettingsApiError, DshSettingsClient, createDshSettingsApi,
  dshSettingsEndpointPath, ensureDshSettingsApi, readDshSettingsEndpoint, startDshSettingsApi,
} from '../src/dsh-settings-api.mjs';
import { supportsFileModes } from '../src/platform/index.mjs';

const HELLO = {
  bridge: 'superagent-dsh-bridge',
  version: 5,
  protocol: { name: 'ovsa-session', version: 1 },
  methods: [
    'session/steer', 'session/cancel', 'session/wait',
    'superagent/llm/models', 'superagent/llm/model/info', 'superagent/session/model/select',
    'ovsa/session/bind', 'ovsa/session/abandon', 'ovsa/session/authority', 'ovsa/session/release',
    'superagent/settings/describe', 'superagent/settings/mutate',
    'superagent/credentials/set', 'superagent/credentials/unset',
  ],
};

// The shared session client, reduced to the one member the endpoint uses. Every
// call is recorded so a test can assert what crossed to DSH, and with which
// bound.
function stubClient({ answer = (method) => ({ method }) } = {}) {
  const calls = [];
  return {
    calls,
    request(method, params = {}, timeoutMs) {
      calls.push({ method, params, timeoutMs });
      return Promise.resolve(answer(method, params));
    },
  };
}

function tempDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-dsh-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function post({ port, token, body, headers = {}, path: requestPath = '/settings' }) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...(token === undefined ? {} : { [DSH_SETTINGS_HEADER]: token }),
        ...headers,
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    request.once('error', reject);
    request.end(payload);
  });
}

test('the endpoint proxies the settings surface to the shared client', async (t) => {
  const dataDir = tempDataDir(t);
  const client = stubClient({
    answer: (method) => (method === 'superagent/hello' ? HELLO : { ns: 'llm-pi-ai', revision: 3 }),
  });
  const api = await startDshSettingsApi({ client, config: { dataDir } });
  t.after(() => api.close());

  const hello = await post({ port: api.port, token: api.token, body: { op: 'hello' } });
  assert.equal(hello.status, 200);
  assert.equal(hello.body.ok, true);

  const describe = await post({ port: api.port, token: api.token, body: { op: 'describe' } });
  assert.deepEqual(describe.body.result, { ns: 'llm-pi-ai', revision: 3 });

  const mutate = await post({
    port: api.port,
    token: api.token,
    body: { op: 'mutate', ops: [{ op: 'set', path: ['providers', 'r'], value: { api: 'openai-completions' } }], expectedRevision: 3 },
  });
  assert.equal(mutate.status, 200);
  assert.equal(mutate.body.ok, true);

  await post({ port: api.port, token: api.token, body: { op: 'credential/set', ref: 'K', value: 'v' } });
  await post({ port: api.port, token: api.token, body: { op: 'credential/unset', ref: 'K' } });
  await post({ port: api.port, token: api.token, body: { op: 'models' } });

  assert.deepEqual(client.calls.map((call) => call.method), [
    'superagent/hello',
    'superagent/settings/describe',
    'superagent/settings/mutate',
    'superagent/credentials/set',
    'superagent/credentials/unset',
    'superagent/llm/models',
  ]);
  assert.deepEqual(client.calls[1].params, { ns: 'llm-pi-ai' });
  assert.deepEqual(client.calls[2].params, {
    ns: 'llm-pi-ai',
    ops: [{ op: 'set', path: ['providers', 'r'], value: { api: 'openai-completions' } }],
    expectedRevision: 3,
  });
  assert.deepEqual(client.calls[3].params, { ref: 'K', value: 'v' });
  assert.ok(client.calls[5].timeoutMs >= 60_000, 'the catalogue gets a longer bound');
});

test('the endpoint refuses a wrong token, an origin, a bad body and an unknown op', async (t) => {
  const dataDir = tempDataDir(t);
  const client = stubClient({ answer: () => ({ ok: true }) });
  const api = await startDshSettingsApi({ client, config: { dataDir } });
  t.after(() => api.close());

  const wrongToken = await post({ port: api.port, token: 'a'.repeat(64), body: { op: 'hello' } });
  assert.equal(wrongToken.status, 403);
  assert.equal(client.calls.length, 0, 'nothing reached DSH');

  const noToken = await post({ port: api.port, body: { op: 'hello' } });
  assert.equal(noToken.status, 403);

  const withOrigin = await post({
    port: api.port, token: api.token, body: { op: 'hello' }, headers: { origin: 'http://evil.test' },
  });
  assert.equal(withOrigin.status, 403);

  const badPath = await post({ port: api.port, token: api.token, body: { op: 'hello' }, path: '/other' });
  assert.equal(badPath.status, 404);

  const badBody = await post({ port: api.port, token: api.token, body: { op: 'mutate', ops: [] } });
  assert.equal(badBody.status, 400);
  assert.match(badBody.body.error.message, /between 1 and 512/);

  const badOp = await post({ port: api.port, token: api.token, body: { op: 'delete-everything' } });
  assert.equal(badOp.status, 400);
  assert.equal(client.calls.length, 0);
});

test('a bridge refusal keeps its code and data taxonomy', async (t) => {
  const dataDir = tempDataDir(t);
  const client = stubClient({
    answer: (method) => {
      if (method === 'superagent/settings/mutate') {
        const error = new Error('settings namespace changed since it was read');
        error.code = -32603;
        error.data = { code: 'SETTINGS_CONFLICT' };
        throw error;
      }
      return HELLO;
    },
  });
  const api = await startDshSettingsApi({ client, config: { dataDir } });
  t.after(() => api.close());

  const answer = await post({
    port: api.port,
    token: api.token,
    body: { op: 'mutate', ops: [{ op: 'set', path: ['providers', 'r'], value: {} }] },
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.ok, false);
  assert.equal(answer.body.error.code, -32603);
  assert.deepEqual(answer.body.error.data, { code: 'SETTINGS_CONFLICT' });
});

test('an incompatible bridge is a refusal, never a fallback', async (t) => {
  const dataDir = tempDataDir(t);
  const client = stubClient({ answer: () => ({ bridge: 'superagent-dsh-bridge', version: 2, methods: ['superagent/llm/models'] }) });
  const api = await startDshSettingsApi({ client, config: { dataDir } });
  t.after(() => api.close());

  const answer = await post({ port: api.port, token: api.token, body: { op: 'hello' } });
  assert.equal(answer.body.ok, false);
  assert.deepEqual(answer.body.error.data, { code: 'BRIDGE_INCOMPATIBLE' });
});

test('the discovery document is private, complete and removed on close', async (t) => {
  const dataDir = tempDataDir(t);
  const client = stubClient();
  const api = await startDshSettingsApi({ client, config: { dataDir } });
  const file = dshSettingsEndpointPath(dataDir);
  assert.equal(file, path.join(dataDir, DSH_SETTINGS_ENDPOINT_FILE));

  const published = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(published.version, DSH_SETTINGS_ENDPOINT_VERSION);
  assert.equal(published.port, api.port);
  assert.equal(published.token, api.token);
  assert.equal(typeof published.pid, 'number');
  if (supportsFileModes) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'only the instance owner may read the token');
  }
  assert.deepEqual(readDshSettingsEndpoint({ dataDir }), {
    port: api.port, token: api.token, pid: published.pid,
  });

  await api.close();
  assert.equal(fs.existsSync(file), false);
  assert.equal(readDshSettingsEndpoint({ dataDir }), null);
});

test('a discovery document whose daemon is gone counts as absent', async (t) => {
  const dataDir = tempDataDir(t);
  const file = dshSettingsEndpointPath(dataDir);
  const write = (value) => fs.writeFileSync(file, `${JSON.stringify(value)}\n`);

  write({ version: DSH_SETTINGS_ENDPOINT_VERSION, pid: 2_147_483_647, port: 1, token: 'a'.repeat(64) });
  assert.equal(readDshSettingsEndpoint({ dataDir }), null, 'a dead pid is a leftover, not a daemon');

  write({ version: 999, pid: process.pid, port: 1, token: 'a'.repeat(64) });
  assert.equal(readDshSettingsEndpoint({ dataDir }), null, 'an unknown version is not read');

  fs.writeFileSync(file, 'not json\n');
  assert.equal(readDshSettingsEndpoint({ dataDir }), null);
});

test('the endpoint outlives a DSH connection loss and answers again after it', async (t) => {
  const dataDir = tempDataDir(t);
  const client = stubClient({ answer: () => HELLO });
  const request = client.request.bind(client);
  const handle = await startDshSettingsApi({ client, config: { dataDir } });
  t.after(() => handle?.close());
  assert.ok(handle, 'the endpoint is attached');
  assert.equal(fs.existsSync(handle.endpointPath), true);

  // While DSH is down the daemon still answers, with a refusal: the CLI must
  // not fall back to a one-off process that writes a document this instance
  // may never read.
  client.request = () => Promise.reject(Object.assign(new Error('dsh client is stopped'), {
    code: 'DSH_CLIENT_NOT_RUNNING',
  }));
  const down = await post({ port: handle.port, token: handle.token, body: { op: 'hello' } });
  assert.equal(down.status, 200);
  assert.equal(down.body.ok, false);
  assert.match(down.body.error.message, /dsh client is stopped/);
  assert.equal(down.body.error.data?.code, 'DSH_CLIENT_NOT_RUNNING', 'the string taxonomy crosses the endpoint');
  assert.equal(fs.existsSync(handle.endpointPath), true, 'a dead connection leaves the endpoint in place');

  // The same client is restarted in place; the same endpoint answers.
  client.request = request;
  const up = await post({ port: handle.port, token: handle.token, body: { op: 'hello' } });
  assert.equal(up.status, 200);
  assert.equal(up.body.ok, true);
});

test('one endpoint per client: a replaced client gets a rebuilt endpoint', async (t) => {
  const dataDir = tempDataDir(t);
  const firstClient = stubClient({ answer: () => HELLO });
  const first = await ensureDshSettingsApi({ client: firstClient, config: { dataDir } });
  t.after(() => first.close());
  assert.equal(await ensureDshSettingsApi({ current: first, client: firstClient, config: { dataDir } }), first,
    'the same client keeps its endpoint');

  const secondClient = stubClient({ answer: () => HELLO });
  const second = await ensureDshSettingsApi({ current: first, client: secondClient, config: { dataDir } });
  t.after(() => second.close());
  assert.notEqual(second, first);
  assert.equal(first.closed, true);
  assert.equal(readDshSettingsEndpoint({ dataDir })?.port, second.port, 'the new endpoint is published');

  // A handle closed by shutdown is rebuilt, not handed back dead.
  await second.close();
  const third = await ensureDshSettingsApi({ current: second, client: secondClient, config: { dataDir } });
  t.after(() => third.close());
  assert.notEqual(third, second);
  assert.equal(third.closed, false);
});

test('concurrent ensure calls start one endpoint, not two', async (t) => {
  const dataDir = tempDataDir(t);
  const client = stubClient({ answer: () => HELLO });
  const [first, second] = await Promise.all([
    ensureDshSettingsApi({ client, config: { dataDir } }),
    ensureDshSettingsApi({ client, config: { dataDir } }),
  ]);
  t.after(() => first.close());
  assert.equal(first, second, 'both callers share the one endpoint');
  assert.equal(readDshSettingsEndpoint({ dataDir })?.port, first.port);
});

test('the CLI handle speaks the endpoint and reports unreachable separately from refusal', async (t) => {
  const dataDir = tempDataDir(t);
  const client = stubClient({
    answer: (method) => {
      if (method === 'superagent/hello') return HELLO;
      if (method === 'superagent/settings/mutate') throw Object.assign(new Error('refused'), { code: -32603 });
      return { ns: 'llm-pi-ai', revision: 1 };
    },
  });
  const api = await startDshSettingsApi({ client, config: { dataDir } });
  t.after(() => api.close());

  const handle = await DshSettingsClient.connect({ dataDir });
  assert.ok(handle instanceof DshSettingsClient);
  assert.deepEqual(await handle.describeSettings(), { ns: 'llm-pi-ai', revision: 1 });

  await assert.rejects(handle.mutateSettings([{ op: 'set', path: ['providers', 'r'], value: {} }], 1), (error) => {
    assert.ok(error instanceof DshSettingsApiError);
    assert.equal(error.unreachable, undefined, 'a daemon that answered keeps the last word');
    return true;
  });

  // No document at all: the caller may fall back (D7).
  assert.equal(await DshSettingsClient.connect({ dataDir: path.join(dataDir, 'elsewhere') }), null);
});

test('the CLI handle treats a foreign answer on a live port as absent, not as a refusal', async (t) => {
  const dataDir = tempDataDir(t);
  const fake = http.createServer((request, response) => {
    response.writeHead(403, { 'content-type': 'application/json' });
    response.end('{"ok":false,"error":{"message":"forbidden"}}');
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => fake.close(resolve)));
  const discovery = dshSettingsEndpointPath(dataDir);
  fs.writeFileSync(discovery, `${JSON.stringify({
    version: DSH_SETTINGS_ENDPOINT_VERSION,
    pid: process.pid,
    port: fake.address().port,
    token: 'b'.repeat(64),
  })}\n`);

  // A stale document may point at a port another process now owns; the CLI must
  // start its own DSH rather than hang or write through the wrong endpoint.
  assert.equal(await DshSettingsClient.connect({ dataDir }), null);
});

test('the handler validates an operation envelope before anything is sent', async () => {
  const client = stubClient();
  const handler = createDshSettingsApi({ client, token: Buffer.alloc(32, 1) });
  const answer = await handler({
    method: 'POST',
    headers: { 'content-type': 'application/json', [DSH_SETTINGS_HEADER]: '01'.repeat(32) },
    socket: { remoteAddress: '127.0.0.1' },
  }, new URL('http://127.0.0.1/settings'));
  assert.equal(answer.status, 400, 'a body that is not JSON is refused');
  assert.equal(client.calls.length, 0);

  assert.throws(() => createDshSettingsApi({ client: {}, token: Buffer.alloc(32, 2) }), /needs a session client/);
  assert.throws(() => createDshSettingsApi({ client, token: Buffer.alloc(16) }), /32-byte token/);
});
