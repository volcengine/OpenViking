// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentCliCommands } from '../src/agent-clis.mjs';
import { assembleConversationPolicy, assembleWorkerPolicy } from '../src/conversation-policy.mjs';
import { parsePolicy } from '../src/dingtalk/policy.mjs';
import { sanitizeAgentChildEnv } from '../src/process-utils.mjs';
import { installDwsCliBinary } from '../../../scripts/release/dws.mjs';
import { installNodeCommand } from './fake-executable.mjs';

test('DWS shell discovery uses only the administrator launcher and strips inherited DWS variables', () => {
  const dwsCliBin = path.resolve('private', 'dws');
  const dwsAgentCliBin = path.resolve('authorized launchers', 'dws');
  assert.ok(!agentCliCommands({ dwsCliBin }).some(({ name }) => name === 'dws'));
  const config = { dwsCliBin, dwsAgentCliBin };
  const cliBins = agentCliCommands(config).map(({ bin }) => bin);
  assert.ok(cliBins.includes(dwsAgentCliBin));
  assert.ok(!cliBins.includes(dwsCliBin));
  const env = sanitizeAgentChildEnv({
    PATH: 'system', DWS_CONFIG_DIR: '/private/dws', dws_client_secret: 'secret',
    DWS_AUDIT_FORWARD_TOKEN: 'token', DINGTALK_DEAP_DEV_MCP_URL: 'override', OV_SUPERAGENT_DWS_AGENT_CLI_BIN: dwsAgentCliBin,
  }, { cliBins });
  assert.ok(env.PATH.split(path.delimiter).includes(path.dirname(dwsAgentCliBin)));
  assert.ok(!Object.keys(env).some(key => /^(?:dws_|dingtalk_|ov_superagent_dws_)/i.test(key)));
  const prompt = assembleConversationPolicy(config);
  assert.match(prompt, /schema --cli-path/);
  assert.ok(prompt.includes(dwsAgentCliBin));
  assert.ok(!prompt.includes(dwsCliBin));
  assert.ok(assembleWorkerPolicy(config).includes(dwsAgentCliBin));
});

test('DingTalk policy preserves explicit executable and allows a separate absolute DWS state directory', () => {
  const configDir = path.resolve('ding-auth');
  const dws = { allGroups: true, profile: 'corp:user', tenantId: 'corp', robotOpenId: 'bot' };
  const fallback = path.resolve('release', 'libexec', 'dws');
  assert.equal(parsePolicy({ dws }, fallback).dws.cliBin, fallback);
  assert.equal(parsePolicy({ dws: { ...dws, cliBin: 'installed-dws', configDir } }, fallback).dws.cliBin, 'installed-dws');
  assert.throws(() => parsePolicy({ dws: { ...dws, configDir: 'relative' } }), /absolute path/);
});

test('DWS credential-side command allows a literal read and fixes profile, audit and config', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ovsa-dws-agent-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = installNodeCommand(dir, 'fake-dws', { body: `#!${process.execPath}
const [,,, product] = process.argv;
if (process.argv.includes('--query=fail')) {
  console.log(JSON.stringify({ error: { code: 'unauthorized', cause: 'expired', retryable: false } }));
  process.exitCode = 2;
} else if (process.argv.includes('--query=stderr')) {
  console.error('[WARN] before JSON');
  console.error(JSON.stringify({ error: { code: 'validation', message: 'profile unavailable' } }, null, 2));
  process.exitCode = 3;
} else if (process.argv.includes('--query=text')) console.log('not JSON');
else console.log(JSON.stringify({ args: process.argv.slice(2), product, config: process.env.DWS_CONFIG_DIR,
  audit: process.env.DWS_AUDIT_DIR, updates: process.env.DWS_NO_UPDATE_CHECK }));
` });
  const script = fileURLToPath(new URL('../../../scripts/dws-readonly.mjs', import.meta.url));
  const run = (args) => spawnSync(process.execPath, [script, '--stdio'], {
    input: JSON.stringify(args), encoding: 'utf8',
    env: { ...process.env, DWS_CLI_BIN: bin, DWS_CONFIG_DIR: dir, OV_SUPERAGENT_DWS_READ_PROFILE: 'corp:fixed' },
  });
  const worked = run(['doc', 'search', '--query', 'a; echo ignored']);
  assert.equal(worked.status, 0, worked.stderr);
  assert.deepEqual(JSON.parse(worked.stdout), {
    args: ['--profile', 'corp:fixed', 'doc', 'search', '--query=a; echo ignored', '--format=json', '--timeout=20'],
    product: 'corp:fixed', config: dir, audit: path.join(dir, 'audit'), updates: '1',
  });
  for (const args of [
    ['--profile', 'other:identity', 'doc', 'info'],
    ['doc', 'search', '--profile=other:identity'],
    ['doc', 'search', '--proxy=direct'],
    ['doc', 'search', '--query=@/private/input'],
    ['auth', 'status'],
    ['chat', '+messages-send'],
    ['todo', 'task', 'create'],
  ]) {
    const blocked = run(args);
    assert.equal(blocked.status, 2);
    assert.equal(JSON.parse(blocked.stdout).error.code, 'dws_readonly_request');
  }
  const rejected = run(['doc', 'search', '--query=fail']);
  assert.equal(rejected.status, 2);
  assert.deepEqual(JSON.parse(rejected.stdout).error, { code: 'unauthorized', cause: 'expired', retryable: false });
  const fromStderr = run(['doc', 'search', '--query=stderr']);
  assert.equal(fromStderr.status, 3);
  assert.deepEqual(JSON.parse(fromStderr.stdout).error, { code: 'validation', message: 'profile unavailable' });
  const invalid = run(['doc', 'search', '--query=text']);
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).error.code, 'dws_invalid_output');
});

test('DWS release installation rejects an archive with the wrong SHA-256', async () => {
  await assert.rejects(
    installDwsCliBinary({ platformId: 'linux-x64', fetchImpl: async () => new Response('corrupt') }),
    /SHA-256 mismatch/,
  );
});
