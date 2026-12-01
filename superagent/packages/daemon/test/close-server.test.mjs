// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { closeServer } from '../src/close-server.mjs';

test('closeServer destroys a request that never finishes at the end of the grace period', async () => {
  // A handler that never answers models an in-flight SSE-style client: close()
  // alone would wait for it forever.
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const client = http.request({ host: '127.0.0.1', port, path: '/', agent: false });
  client.on('error', () => {});
  client.end();
  await new Promise((resolve) => setTimeout(resolve, 50));

  const started = Date.now();
  await closeServer(server, 20);

  assert.ok(Date.now() - started >= 15, 'the busy connection must get its grace period');
  assert.equal(server.listening, false);
  client.destroy();
});

test('closeServer resolves immediately for a server that never listened', async () => {
  await closeServer(http.createServer(), 20);
});
