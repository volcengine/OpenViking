// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { WorkerExecutor } from '../src/worker-executor.mjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { startFakeProvider } from './fake-provider.mjs';
import { cleanupLiveDshRoot, hermeticDshEnv, prepareLiveDshRoot, realDshAvailability } from './real-dsh.mjs';

const availability = await realDshAvailability();
const logger = { debug() {}, info() {}, warn() {}, error() {} };

test('real headless worker uses SDK routes and stored credentials, resumes and isolates tasks', {
  skip: availability.ok ? false : availability.reason, timeout: 120_000,
}, async t => {
  const root = prepareLiveDshRoot({ prefix: 'superagent-dsh-worker-' });
  const provider = await startFakeProvider({ reply: 'worker completed' });
  const home = path.join(root.dataDir, 'dsh', 'home');
  const profile = path.join(home, 'profiles', 'sdk', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(profile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(profile, JSON.stringify([{ id: 'llm-pi-ai', config: { providers: { local: {
    api: 'openai-completions', baseURL: provider.baseURL, apiKeyEnv: 'WORKER_TEST_KEY',
    models: [{ id: 'fake-model', input: ['text'], contextWindow: 100000, maxTokens: 4096,
      reasoningEfforts: { high: 'high' } }],
  } } } }]), { mode: 0o600 });
  fs.writeFileSync(path.join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  WORKER_TEST_KEY: stored-test-only\n', { mode: 0o600 });
  const handles = [];
  const authorities = [];
  const launches = [];
  let stderr = '';
  const config = {
    dataDir: root.dataDir, workspace: root.workspace, connectors: [],
    projectDir: fileURLToPath(new URL('../../..', import.meta.url)),
    dshBin: availability.bin, dshSkillRoots: [], sendTimeoutMs: 1000,
    actionMcpPath: fileURLToPath(new URL('../src/actions/mcp.mjs', import.meta.url)),
    actionSocketPath: localSocketPath(root.dataDir),
  };
  const server = await startActionApi({ socketPath: config.actionSocketPath, logger, service: {
    tools({ authority }) {
      authorities.push(authority);
      return [{ name: 'task_check', description: 'Read this task input', inputSchema: { type: 'object', properties: {} } }];
    },
  } });
  t.after(async () => {
    for (const handle of handles) handle.stop();
    await Promise.allSettled(handles.map(handle => handle.done));
    await stopActionApi(server);
    await provider.close();
    cleanupLiveDshRoot(root.root);
  });
  const executor = new WorkerExecutor({ config, logger, spawn: (bin, args, options) => {
    const env = hermeticDshEnv({ root, env: options.env, apiKey: 'test-only', baseURL: provider.baseURL });
    for (const key of ['DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED']) env[key] = options.env[key];
    launches.push({ args, env });
    const child = spawn(bin, args, { ...options, env });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('exit', (code, signal) => { stderr += `exit ${code} ${signal}\n`; });
    return child;
  } });
  const task = (id, nativeSession = null) => ({
    id, runtime: 'dsh', workdir: path.join(root.workspace, id), native_session: nativeSession,
    model: 'local/fake-model', effort: 'high',
  });
  const run = (item, prompt) => {
    const handle = executor.start({ task: item, prompt, authority: `token-${item.id}` });
    handles.push(handle);
    return handle.done;
  };
  // All launches read the SDK route document and credential store, but must
  // never overwrite each other's patches or sessions.
  const first = await run(task('t1'), 'first task marker');
  assert.equal(first.error, null, stderr);
  assert.equal(first.text, 'worker completed');
  assert.ok(first.nativeSession);
  const [resumed, second] = await Promise.all([
    run(task('t1', first.nativeSession), 'continue first task'),
    run(task('t2'), 'second task marker'),
  ]);
  assert.equal(resumed.error, null);
  assert.equal(second.error, null);
  assert.equal(resumed.nativeSession, first.nativeSession);
  assert.notEqual(second.nativeSession, first.nativeSession);
  assert.ok(authorities.includes('token-t1'));
  assert.ok(authorities.includes('token-t2'));
  const requests = provider.requests.filter(request => request.method === 'POST');
  assert.equal(requests.length, 3);
  assert.ok(requests.every(request => request.headers.authorization === 'Bearer stored-test-only'));
  assert.equal(JSON.parse(fs.readFileSync(profile))[0].config.providers.local.apiKeyEnv, 'WORKER_TEST_KEY');
  const resumedRequest = requests.find(request => JSON.stringify(request.body).includes('continue first task'));
  assert.match(JSON.stringify(resumedRequest.body), /first task marker/);
  assert.doesNotMatch(JSON.stringify(resumedRequest.body), /second task marker/);
  const secondRequest = requests.find(request => JSON.stringify(request.body).includes('second task marker'));
  assert.doesNotMatch(JSON.stringify(secondRequest.body), /first task marker/);
  const toolNames = secondRequest.body.tools.map(tool => tool.name ?? tool.function?.name);
  for (const name of ['read', 'write', 'edit']) assert.ok(toolNames.includes(name), name);
  assert.ok(toolNames.some(name => name.includes('task_check')));
  for (const name of ['ask_user_question', 'schedule', 'plugin_manager']) assert.ok(!toolNames.includes(name), name);
  for (const id of ['t1', 't2']) {
    const patch = JSON.parse(fs.readFileSync(path.join(root.dataDir, 'workers', id, 'patch.yml')));
    assert.deepEqual(patch.find(row => row.id === 'skill-filesystem').config.customSkillDirs, []);
    assert.equal(patch.find(row => row.id === 'tool-fs').config.write, true);
    assert.ok(!JSON.stringify(patch).includes('stored-test-only'));
  }
  assert.ok(launches.filter(launch => launch.args.includes('--patch')).every(launch =>
    launch.env.DSH_HOME === path.join(root.dataDir, 'dsh', 'home')));
  const missing = await run(task('t1', '00000000-0000-4000-8000-000000000000'), 'missing session');
  assert.equal(missing.sessionLost, true, missing.error);
  assert.equal(provider.requests.filter(request => request.method === 'POST').length, 3);

  const held = await startFakeProvider({ hold: true });
  t.after(() => held.close());
  const routes = JSON.parse(fs.readFileSync(profile));
  routes[0].config.providers.local.baseURL = held.baseURL;
  fs.writeFileSync(profile, JSON.stringify(routes));
  const pending = run(task('t3'), 'stop this running task');
  const deadline = Date.now() + 15000;
  while (!held.requests.some(request => request.method === 'POST') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(held.requests.some(request => request.method === 'POST'), stderr);
  handles.at(-1).stop();
  const stopped = await pending;
  assert.equal(stopped.error, 'stopped');
  assert.equal(stopped.transient, false);

});
