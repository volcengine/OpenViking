// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { dshHost, closeDshHost } from '../src/dsh-host/manager.mjs';
import { WorkerExecutor } from '../src/worker-executor.mjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath, spawn } from '../src/platform/index.mjs';
import { CUA_TOOL_PREFIX, cuaVersionSupported } from '../src/dsh-host/computer-use.mjs';
import { startFakeProvider } from './fake-provider.mjs';
import { cleanupLiveDshRoot, hermeticDshEnv, prepareLiveDshRoot, realDshAvailability } from './real-dsh.mjs';

const availability = await realDshAvailability();
// 0.2.x carries the Computer Use packages without the cua-mcp profile the host
// boots, so the live case only means something on a release that has both.
const supported = availability.ok && cuaVersionSupported(availability.version);
const skip = supported ? false : `${availability.reason ?? `DSH ${availability.version}`} cannot run the cua-mcp profile`;

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function routeDocument(provider) {
  return [{ id: 'llm-pi-ai', config: { providers: { local: {
    api: 'openai-completions', baseURL: provider.baseURL, apiKeyEnv: 'CUA_TEST_KEY',
    models: [{ id: 'fake-model', input: ['text'], contextWindow: 100000, maxTokens: 4096,
      reasoningEfforts: { high: 'high' } }],
  } } } }];
}

async function runWorker(t, { computerUse }) {
  const root = prepareLiveDshRoot({ prefix: 'superagent-dsh-cua-' });
  const provider = await startFakeProvider({ reply: 'cua worker answer' });
  const home = path.join(root.dataDir, 'dsh', 'home');
  const profile = path.join(home, 'profiles', 'sdk', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(profile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(profile, JSON.stringify(routeDocument(provider)), { mode: 0o600 });
  fs.writeFileSync(path.join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  CUA_TEST_KEY: stored-test-only\n', { mode: 0o600 });
  const config = {
    dataDir: root.dataDir, workspace: root.workspace, connectors: [],
    projectDir: fileURLToPath(new URL('../../..', import.meta.url)),
    dshBin: fs.realpathSync(availability.bin), dshSkillRoots: [], sendTimeoutMs: 1000,
    dshComputerUse: computerUse,
    actionMcpPath: fileURLToPath(new URL('../src/actions/mcp.mjs', import.meta.url)),
    actionSocketPath: localSocketPath(root.dataDir),
  };
  const server = await startActionApi({ socketPath: config.actionSocketPath, logger, service: {
    tools() { return []; },
  } });
  const handle = new WorkerExecutor({ config, logger }).start({
    task: { id: 'cua', runtime: 'dsh', workdir: path.join(root.workspace, 'cua'), native_session: null,
      model: 'local/fake-model', effort: 'high' },
    prompt: 'operate the desktop', authority: 'token-cua',
  });
  let stderr = '';
  // A POSIX machine is not a desktop Host for DSH; claiming one exercises the
  // composition here while the spawned server keeps its own platform.
  dshHost(config, { computerUseHost: true, spawnHost: (bin, args, options) => {
    const env = hermeticDshEnv({ root, env: options.env, apiKey: 'test-only', baseURL: provider.baseURL });
    for (const key of ['DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_PERMISSION_MODE', 'DSH_TELEMETRY_DISABLED']) env[key] = options.env[key];
    const child = spawn(bin, args, { ...options, env });
    child.stderr.on('data', chunk => { stderr += chunk; });
    return child;
  } });
  t.after(async () => {
    handle.stop();
    await Promise.allSettled([handle.done]);
    await closeDshHost(config);
    await stopActionApi(server);
    await provider.close();
    cleanupLiveDshRoot(root.root);
  });
  const result = await handle.done;
  assert.equal(result.error, null, stderr);
  const request = provider.requests.find(entry => entry.method === 'POST');
  assert.ok(request, stderr);
  const names = request.body.tools.map(tool => tool.name ?? tool.function?.name);
  return { names, stderr };
}

test('an enabled worker gets the Computer Use server and a disabled one does not', { skip, timeout: 180_000 }, async t => {
  const enabled = await runWorker(t, { computerUse: true });
  assert.ok(enabled.names.includes(`${CUA_TOOL_PREFIX}cua_get_api_reference`),
    `Computer Use tools missing from ${enabled.names.join(', ')}\n${enabled.stderr}`);
  // The router never mounts the server, so its catalog cannot grow one here.
  assert.ok(!enabled.names.some(name => name === 'cua' || name === 'cua_run_code'));

  const disabled = await runWorker(t, { computerUse: false });
  assert.ok(!disabled.names.some(name => name.startsWith(CUA_TOOL_PREFIX)),
    `Computer Use leaked into a disabled instance: ${disabled.names.join(', ')}`);
});
