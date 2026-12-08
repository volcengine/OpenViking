// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readWorkerMcp, mountWorkerMcp } from '../src/dsh-host/worker-mcp.mjs';

test('worker MCP configuration fails closed without exposing credentials', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'worker-mcp.json');
  assert.deepEqual(readWorkerMcp(file), []);
  for (const value of ['SECRET', '[]', '{"mcpServers":{"personal_agent":{"command":"SECRET"}}}',
    '{"mcpServers":{"ok":{"serverName":"personal_agent","command":"SECRET"}}}',
    '{"mcpServers":{"ok":{"url":"file://SECRET"}}}']) {
    fs.writeFileSync(file, value);
    assert.throws(() => readWorkerMcp(file), error => !error.message.includes('SECRET'));
  }
  fs.writeFileSync(file, JSON.stringify({ mcpServers: {
    local: { command: '/example/server', args: ['--stdio'] },
    remote: { url: 'https://example.invalid/mcp' },
  } }));
  const servers = readWorkerMcp(file);
  assert.deepEqual(servers.map(x => x.transport), ['stdio', 'streamable-http']);
  assert.ok(servers.every(x => x.failOnStartupError));
});

test('both roles mount their selected MCP, with startup errors propagated', async () => {
  const seen = [];
  const agent = { ctx: { plugin: (_, config) => ({ await: async () => { seen.push(config); } }) } };
  const servers = [{ serverName: 'extra' }];
  await mountWorkerMcp(agent, 'router', [], {});
  assert.deepEqual(seen, []);
  await mountWorkerMcp(agent, 'worker', servers, {});
  assert.deepEqual(seen, servers);
  await mountWorkerMcp(agent, 'router', servers, {});
  assert.deepEqual(seen, [...servers, ...servers]);
  agent.ctx.plugin = () => ({ await: async () => { throw new Error('unavailable'); } });
  await assert.rejects(mountWorkerMcp(agent, 'worker', servers, {}), /unavailable/);
});
