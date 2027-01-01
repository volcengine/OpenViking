// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

// OpenViking's seal and resolve routes over an in-memory vault, on a local
// port. `tok_…` is what its detector recognizes.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const SECRET = `tok_${'x1'.repeat(12)}`;
export const reference = (key) => `{{ov_privacy:bot:viking://~/privacy/auto/${key}#/values/token}}`;

export async function startVault(t, { stored = {} } = {}) {
  const state = { values: new Map(Object.entries(stored)), status: 200, calls: [], delay: () => 0 };
  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    state.calls.push({ route: request.url, key: request.headers['x-api-key'], body });
    const send = (status, result) => response.writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify(status === 200 ? { status: 'ok', result } : { status: 'error', error: { message: 'x' } }));
    if (state.status !== 200) { send(state.status); return; }
    if (request.url.endsWith('/resolve')) {
      const value = [...state.values].find(([, key]) => reference(key) === body.selector)?.[0];
      send(value ? 200 : 404, { value });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, state.delay(body)));
    for (const { text, enroll } of body.texts) {
      for (const [value] of enroll ? text.matchAll(/tok_\w{20,}/g) : []) if (!state.values.has(value)) state.values.set(value, `k${state.values.size}`);
    }
    send(200, { texts: body.texts.map(({ text }) => {
      const replaced = [...state.values].flatMap(([value, key]) => [...text.matchAll(new RegExp(value, 'g'))]
        .map(({ index }) => ({ start: index, end: index + value.length, reference: reference(key), temporary: true })))
        .sort((left, right) => left.start - right.start);
      return replaced.length ? { replaced } : null;
    }) });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal to '));
  state.configPath = path.join(dir, 'ovcli.conf');
  fs.writeFileSync(state.configPath, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/`, api_key: 'k' }));
  t.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); });
  return state;
}
