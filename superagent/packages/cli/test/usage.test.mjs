// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startHttpApi } from '../../daemon/src/http-api.mjs';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../bin/ov-superagent.mjs', import.meta.url));

test('ovsa usage reads the selected daemon, including unavailable records and older daemons', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ovsa-usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = {
    runtime: 'codex', startedAt: 1000, status: 'available', totalTokens: 1900,
    primary: { requests: 3, input: 1540, cachedInput: 1110, output: 20 },
    worker: { requests: 1, input: 330, cachedInput: 100, output: 10 },
  };
  const agent = { runtime: 'codex', model: 'test-model', usage: [source] };
  const store = {
    listActivities() { return { activities: [{ summary: 'private activity' }], nextCursor: null }; },
    activityOverview() { return {}; },
    listActivitySessions() { return []; },
  };
  const serviceSnapshot = () => ({ ready: true, body: { uptimeSeconds: 200 } });
  const start = async (agentInformation) => {
    const server = await startHttpApi({
      config: { host: '127.0.0.1', port: 0 }, store, serviceSnapshot,
      logger: { error() {} }, agentInformation,
    });
    t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
    return server.address().port;
  };
  const port = await start(() => agent);
  const legacyPort = await start();
  const deployment = JSON.parse(await readFile(new URL('../../../config.example.json', import.meta.url), 'utf8'));
  deployment.defaultInstance = 'research';
  deployment.agents = deployment.agents.map((spec) => ({
    ...spec, port: spec.id === 'research' ? port : legacyPort,
    dataDir: path.join(dir, spec.id, 'data'),
    workspace: path.join(dir, spec.id, 'workspace'),
    ovConfig: path.join(dir, spec.id, 'ov.json'),
  }));
  const config = path.join(dir, 'config.json');
  await writeFile(config, JSON.stringify(deployment));
  const run = (...args) => exec(process.execPath, [bin, ...args], {
    env: { ...process.env, OV_SUPERAGENT_CONFIG: config, OV_SUPERAGENT_LANG: 'zh' },
  });

  const usage = await fetch(`http://127.0.0.1:${port}/api/usage`).then((response) => response.json());
  assert.deepEqual(usage, agent);
  const change = await fetch(`http://127.0.0.1:${port}/api/usage`, { method: 'POST' });
  assert.equal(change.status, 405);

  const human = await run('usage');
  assert.match(human.stdout, /实例 research · codex · test-model/);
  assert.match(human.stdout, /总计 1,900 Token · 4 次请求/);
  assert.match(human.stdout, /输入 1,870 · 其中命中缓存 1,210 · 输出 30/);
  assert.match(human.stdout, /主会话 1,560 · Worker 340/);
  const machine = await run('usage', 'research', '--json');
  assert.deepEqual(JSON.parse(machine.stdout), { instance: 'research', ...agent });

  source.status = 'unavailable';
  source.totalTokens = null;
  assert.match((await run('usage')).stdout, /尚无可读取的用量记录/);
  assert.equal(JSON.parse((await run('usage', '--json')).stdout).usage[0].totalTokens, null);

  agent.runtime = 'claude';
  agent.usage = [{ ...source, runtime: 'claude', status: 'partial', totalTokens: 1900 }];
  const partial = await run('usage');
  assert.match(partial.stdout, /本次启动用量 · claude/);
  assert.match(partial.stdout, /用量统计不完整/);
  await assert.rejects(run('usage', 'primary'), { code: 1, stderr: /守护进程尚未提供用量查询/ });
  await assert.rejects(run('usage', 'unknown'), { code: 1, stderr: /没有叫 unknown 的实例/ });
  await assert.rejects(run('usage', '--unknown'), { code: 2, stderr: /ovsa usage/ });
});
