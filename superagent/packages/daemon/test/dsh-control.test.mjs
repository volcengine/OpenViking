// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// The short-lived DSH control process: patch, handshake, settings and credentials calls, teardown.

import assert from 'node:assert/strict';
import { spawn } from '../src/platform/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { supportsFileModes } from '../src/platform/index.mjs';
import {
  CONTROL_PATCH_FILE, DshControlClient, DshControlError, controlPatchPath,
  withDshControl, writeControlPatch,
} from '../src/dsh-control.mjs';
import { createDshControlFixture as fakeDsh, instanceDataDir } from './dsh-control-fixture.mjs';

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('the control patch carries the bridge only, never a provider or MCP section', (t) => {
  const dataDir = instanceDataDir(t);
  const patchPath = writeControlPatch({ dataDir, policy: 'model control' });
  assert.equal(patchPath, controlPatchPath(dataDir));
  assert.equal(path.basename(patchPath), CONTROL_PATCH_FILE);
  if (supportsFileModes) assert.equal(fs.statSync(patchPath).mode & 0o777, 0o600);
  const patch = JSON.parse(fs.readFileSync(patchPath, 'utf8'));
  const rows = patch.filter((row) => row && typeof row === 'object');
  assert.ok(rows.some((row) => Array.isArray(row.insert)
    && row.insert.some((entry) => entry.id === 'superagent-dsh-bridge')), 'the bridge must be inserted');
  // A provider section here would make settings.mutate answer "overridden by a
  // home patch or command-line overlay", so the control patch must never carry
  // one — and it needs none: the document it edits is DSH's own.
  assert.ok(!rows.some((row) => row.id === 'llm-pi-ai'), 'no llm-pi-ai section');
  assert.ok(!rows.some((row) => Array.isArray(row.insert)
    && row.insert.some((entry) => entry.id === 'superagent-personal-agent')), 'no MCP client');
  assert.ok(rows.some((row) => row.id === 'sdk-jsonrpc-server' && row.disabled === true));
});

test('the client verifies the bridge, edits settings and credentials, and takes the process down', async (t) => {
  const dataDir = instanceDataDir(t);
  const fake = fakeDsh(t);
  const client = await DshControlClient.open({ dataDir, bin: fake.script, env: fake.env });
  t.after(() => client.close());

  const described = await client.describeSettings();
  assert.equal(described.descriptor.revision, 0);
  assert.deepEqual(described.descriptor.value.providers, {});

  const profile = {
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:9/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    displayName: 'DeepSeek',
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text', 'image'] }],
  };
  await client.mutateSettings([{ op: 'set', path: ['providers', 'deepseek'], value: profile }], described.descriptor.revision);
  const after = await client.describeSettings();
  assert.equal(after.descriptor.revision, 1);
  assert.deepEqual(after.descriptor.value.providers.deepseek, profile);

  // A route naming an unresolved reference offers no model: that is the state
  // the CLI reports as "credential missing".
  const before = await client.listModels();
  const beforeDeepSeek = before.providers.find((entry) => entry.provider === 'deepseek');
  assert.deepEqual(beforeDeepSeek.models, []);
  assert.deepEqual(beforeDeepSeek.credential, { ref: 'DEEPSEEK_API_KEY', present: false });

  await client.setCredential('DEEPSEEK_API_KEY', 'sk-test-value');
  const withKey = await client.listModels();
  const deepseek = withKey.providers.find((entry) => entry.provider === 'deepseek');
  assert.deepEqual(deepseek.credential, { ref: 'DEEPSEEK_API_KEY', present: true });
  assert.deepEqual(deepseek.models.map((model) => model.id), ['deepseek-chat']);

  await client.unsetCredential('DEEPSEEK_API_KEY');
  const withoutKey = await client.listModels();
  assert.deepEqual(withoutKey.providers.find((entry) => entry.provider === 'deepseek').models, []);

  const pid = fake.calls().find((call) => call.event === 'start').pid;
  await client.close();
  assert.ok(client.exited, 'the process must have exited');
  assert.ok(!isAlive(pid), 'the process tree must be gone');
  await client.close(); // idempotent

  const calls = fake.calls();
  const started = calls.find((call) => call.event === 'start');
  assert.deepEqual(started.argv.slice(0, 2), ['--profile', 'sdk-preset']);
  assert.equal(started.argv[3], controlPatchPath(dataDir));
  assert.equal(started.cwd, dataDir);
  assert.equal(started.home, path.join(dataDir, 'dsh', 'home'));
  assert.equal(started.permission, 'danger-full-access');
  assert.equal(started.telemetry, '1');
  // No initialize: the settings and credentials services mount at start-up,
  // and initialize would drag a provider round-trip into a config command.
  assert.ok(!calls.some((call) => call.method === 'initialize'), 'initialize must not be sent');
  const methods = calls.filter((call) => call.method).map((call) => call.method);
  assert.equal(methods[0], 'superagent/hello');
  assert.ok(methods.includes('shutdown'), 'shutdown is sent on close');
});

test('a bridge without the configuration methods is refused and its process stopped', async (t) => {
  const dataDir = instanceDataDir(t);
  // v5 + protocol, but only one method: isolates the method-list gate from the
  // version/protocol gate covered by the next test.
  const fake = fakeDsh(t, { mode: 'no-config' });
  await assert.rejects(
    DshControlClient.open({ dataDir, bin: fake.script, env: fake.env }),
    (error) => error instanceof DshControlError
      && error.code === 'PROTOCOL_UNSUPPORTED'
      && /does not expose the superagent bridge/.test(error.message),
  );
  const pid = fake.calls().find((call) => call.event === 'start').pid;
  await waitUntil(() => !isAlive(pid), 'the refused process to exit');
});

test('a previous-release bridge v4 without the OVSA protocol is refused', async (t) => {
  const dataDir = instanceDataDir(t);
  const fake = fakeDsh(t, { mode: 'old-bridge' });
  await assert.rejects(
    () => DshControlClient.open({ dataDir, bin: fake.script, env: fake.env }),
    (error) => error instanceof DshControlError
      && error.code === 'PROTOCOL_UNSUPPORTED'
      && /does not expose the superagent bridge/.test(error.message)
      && /bridge v5 with protocol ovsa-session\/1 is required/.test(error.message),
  );
  const pid = fake.calls().find((call) => call.event === 'start').pid;
  await waitUntil(() => !isAlive(pid), 'the refused process to exit');
});

test('NOT_READY is retried, other bridge errors are not', async (t) => {
  const dataDir = instanceDataDir(t);
  const fake = fakeDsh(t, { state: { notReady: 2 } });
  const descriptor = await withDshControl({ dataDir, bin: fake.script, env: fake.env }, async (client) => (
    (await client.describeSettings()).descriptor
  ));
  assert.equal(descriptor.revision, 0);
  const describes = fake.calls().filter((call) => call.method === 'superagent/settings/describe');
  assert.equal(describes.length, 3, 'two refusals then the answer');
});

test('a request that exceeds its bound kills the process and reports why', async (t) => {
  const dataDir = instanceDataDir(t);
  const fake = fakeDsh(t, { mode: 'silent' });
  let child;
  const spawnImpl = (...args) => { child = spawn(...args); return child; };
  const startedAt = Date.now();
  await assert.rejects(
    DshControlClient.open({ dataDir, bin: fake.script, env: fake.env, spawnImpl, helloTimeoutMs: 250 }),
    (error) => error instanceof DshControlError && /did not answer superagent\/hello within 250ms/.test(error.message),
  );
  assert.ok(Date.now() - startedAt < 5000, 'the bound, not the process, decides how long this takes');
  // The deadline may expire before the script writes its first log entry.
  // Assert termination of the actual child, not that startup beat the deadline.
  const pid = child.pid;
  assert.ok(pid, 'the timed-out child was spawned');
  await waitUntil(() => !isAlive(pid), 'the timed-out process to be killed');
});

test('a process that dies mid-call fails the call with its exit state', async (t) => {
  const dataDir = instanceDataDir(t);
  const fake = fakeDsh(t, { mode: 'exit-on-mutate' });
  const client = await DshControlClient.open({ dataDir, bin: fake.script, env: fake.env });
  t.after(() => client.close());
  await assert.rejects(
    client.mutateSettings([{ op: 'set', path: ['providers', 'deepseek'], value: {} }], 0),
    (error) => error instanceof DshControlError && /exited \(code 9\)/.test(error.message),
  );
});

test('an unrunnable dsh binary is reported, not thrown from spawn', async (t) => {
  const dataDir = instanceDataDir(t);
  await assert.rejects(
    DshControlClient.open({ dataDir, bin: path.join(dataDir, 'missing-dsh'), env: process.env }),
    (error) => error instanceof DshControlError && /cannot run the DSH command/.test(error.message),
  );
});
