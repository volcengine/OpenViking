// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

// OpenViking's Privacy routes (store and resolve, no seal) over an in-memory
// vault, on a local port.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Put together here, so that no scanner takes this file for a leak.
export const SECRET = `ghp_${'x1Yb2Zc3'.repeat(5).slice(0, 36)}`;
const PREFIX = 'viking://~/privacy/credential/';
const nameOf = (value) => `github-${createHash('sha256').update(value).digest('hex').slice(0, 12)}`;
const referenceTo = (name) => `{{ov_privacy:bot:${PREFIX}${name}#/values/token}}`;
export const reference = (value = SECRET) => referenceTo(nameOf(value));

export async function startVault(t, { stored = [] } = {}) {
  const state = { values: new Map(stored.map((value) => [nameOf(value), value])), status: 200, calls: [], delay: () => 0 };
  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    state.calls.push({ route: request.url, key: request.headers['x-api-key'], body });
    await new Promise((resolve) => setTimeout(resolve, state.delay(body)));
    const send = (status, json) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    const route = request.url.replace('/api/v1/privacy-configs/', '');
    if (state.status !== 200) send(state.status, { status: 'error', error: { message: 'x' } });
    else if (route === 'resolve') {
      const name = body.selector.split(PREFIX)[1].split('#')[0];
      const value = state.values.get(name);
      if (value) send(200, { status: 'ok', result: { value, reference: referenceTo(name) } });
      else send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'x', details: { resource: name, type: 'privacy config' } } });
    } else if (route.startsWith('credential/')) {
      state.values.set(route.slice('credential/'.length), body.values.token);
      send(200, { status: 'ok', result: {} });
    } else send(404, { detail: 'Not Found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal to '));
  state.configPath = path.join(dir, 'ovcli.conf');
  fs.writeFileSync(state.configPath, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/`, api_key: 'k' }));
  t.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); });
  return state;
}
