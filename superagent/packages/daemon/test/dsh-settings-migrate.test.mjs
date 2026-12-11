// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// Model-route migration from the 0.2.x `sdk` profile to `sdk-preset`, through
// the settings service, verified against the catalogue. The fake `dsh` owns the
// settings document the way the real service does (see fake-dsh.mjs).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DshSessionClient, DshConnectionLostError } from '../src/dsh-client.mjs';
import { dshLaunchArgs, dshProfilePatchPath, sanitizeDshEnv, DSH_LEGACY_PROFILE } from '../src/dsh-runtime.mjs';
import {
  DSH_SETTINGS_MIGRATE_COMMAND, DshSettingsError, migrateDshSettings, parseDshPatch, readDshRoutes,
} from '../src/dsh-settings-migrate.mjs';
import { installNodeCommand } from './fake-executable.mjs';

const FAKE_DSH = path.join(path.dirname(new URL(import.meta.url).pathname), 'fake-dsh.mjs');

// The document shape DSH's settings service writes: comments, nested block
// maps, block sequences and empty flow collections. It is the format a 0.2.x
// instance carries, not the JSON the daemon's own patch writer emits.
const LEGACY_YAML = `# Your patch layer for this dsh profile, applied after every bundle layer:
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      gateway:
        apiKeyEnv: GATEWAY_API_KEY
        displayName: gateway
        # a comment between keys
        retryPolicy:
          mode: normal
          maxRetries: 5
          retryableCodes:
            - EMPTY_RESPONSE
            - TIMEOUT
        api: openai-completions
        baseURL: http://127.0.0.1:9
        models:
          - id: test-model
            name: gateway
            input:
              - text
              - image
            reasoningEfforts:
              off: null
              high: high
            compat:
              chatTemplateKwargs: {}
`;

function fixture(t, { legacy = LEGACY_YAML, env = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-migrate-'));
  fs.chmodSync(root, 0o700);
  const binDirectory = path.join(root, 'bin');
  fs.mkdirSync(binDirectory, { mode: 0o700 });
  const bin = installNodeCommand(binDirectory, 'dsh', { file: FAKE_DSH });
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { mode: 0o700 });
  const run = path.join(dataDir, 'dsh', 'run');
  fs.mkdirSync(run, { recursive: true, mode: 0o700 });
  const overlay = path.join(run, 'ovsa-overlay.json');
  fs.writeFileSync(overlay, '[]\n', { mode: 0o600 });
  const logPath = path.join(root, 'fake-dsh.jsonl');
  const legacyPath = dshProfilePatchPath({ dataDir, profile: DSH_LEGACY_PROFILE });
  const activePath = dshProfilePatchPath({ dataDir });
  if (legacy !== null) {
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(legacyPath, legacy, { mode: 0o600 });
  }
  const client = new DshSessionClient({
    launch: {
      bin,
      args: dshLaunchArgs({ patchPath: overlay }),
      cwd: workspace,
      env: { ...sanitizeDshEnv(process.env, { dataDir }), FAKE_DSH_LOG: logPath, ...env },
    },
    handshake: { cwd: workspace, provider: 'deepseek-official', model: 'deepseek-flash' },
    timeouts: { startTimeoutMs: 20_000, controlTimeoutMs: 10_000, recycleGraceMs: 2_000 },
  });
  const config = { dataDir, dshHomeMode: 'isolated', homeDir: root };
  t.after(async () => {
    await client.stop().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    client, config, legacyPath, activePath, logPath, dataDir,
    mutates() {
      if (!fs.existsSync(logPath)) return [];
      return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter(entry => entry.event === 'request' && entry.method === 'superagent/settings/mutate');
    },
  };
}

test('the legacy document is read without being modified', t => {
  const { legacyPath, dataDir } = fixture(t);
  const before = fs.readFileSync(legacyPath);
  const routes = readDshRoutes({ dataDir });
  assert.deepEqual(routes.routes, ['gateway']);
  assert.equal(routes.providers.gateway.api, 'openai-completions');
  assert.deepEqual(routes.providers.gateway.models[0].input, ['text', 'image']);
  assert.deepEqual(routes.providers.gateway.retryPolicy.retryableCodes, ['EMPTY_RESPONSE', 'TIMEOUT']);
  assert.equal(routes.providers.gateway.reasoningEfforts, undefined);
  assert.deepEqual(routes.providers.gateway.models[0].reasoningEfforts, { off: null, high: 'high' });
  assert.deepEqual(fs.readFileSync(legacyPath), before);
});

test('JSON patch documents are read as YAML subsets', () => {
  const rows = parseDshPatch(JSON.stringify([{ id: 'llm-pi-ai', config: { providers: { route: { api: 'anthropic-messages' } } } }]));
  assert.equal(rows[0].config.providers.route.api, 'anthropic-messages');
  assert.deepEqual(parseDshPatch('- id: other\n  config:\n    providers: {}\n')[0].config.providers, {});
});

test('an unsupported YAML construct names its line and the repair command', t => {
  const { dataDir } = fixture(t, { legacy: '- id: llm-pi-ai\n  config:\n    providers: {a: 1}\n' });
  assert.throws(() => readDshRoutes({ dataDir }),
    error => error instanceof DshSettingsError
      && /:3: non-empty flow collections/.test(error.message)
      && error.message.includes(DSH_SETTINGS_MIGRATE_COMMAND));
});

test('an isolated instance migrates its routes once, through the settings service', async t => {
  const { client, config, legacyPath } = fixture(t);
  const legacyBefore = fs.readFileSync(legacyPath);
  await client.start();
  const result = await migrateDshSettings({ client, config });
  assert.equal(result.status, 'migrated');
  assert.deepEqual(result.wrote, ['gateway']);

  const descriptor = await client.request('superagent/settings/describe', { ns: 'llm-pi-ai' });
  const providers = descriptor.descriptor.value.providers;
  assert.deepEqual(Object.keys(providers), ['gateway']);
  assert.equal(providers.gateway.baseURL, 'http://127.0.0.1:9');
  assert.deepEqual(providers.gateway.models[0].input, ['text', 'image']);
  const catalogue = await client.request('superagent/llm/models', {});
  assert.ok(catalogue.providers.some(entry => entry.provider === 'gateway' && entry.error === null));

  // The legacy document is the rollback source: byte-identical, still there.
  assert.deepEqual(fs.readFileSync(legacyPath), legacyBefore);

  // A second start re-reads the profile and writes nothing.
  const again = await migrateDshSettings({ client, config });
  assert.equal(again.status, 'current');
  assert.deepEqual(again.missing, []);
  await client.stop();
});

test('a concurrent settings write is re-read once instead of lost', async t => {
  const { client, config, mutates } = fixture(t, { env: { FAKE_DSH_CONFLICT_ONCE: '1' } });
  await client.start();
  const result = await migrateDshSettings({ client, config });
  assert.equal(result.status, 'migrated');
  const calls = mutates();
  assert.equal(calls.length, 2, 'the conflicted mutate is retried once with the new revision');
  assert.equal(calls[0].params.expectedRevision, 0);
  assert.equal(calls[1].params.expectedRevision, 1);
  await client.stop();
});

test('shared mode never migrates; it only names the command', async t => {
  const { client, config, mutates } = fixture(t);
  await client.start();
  const result = await migrateDshSettings({
    client, config: { ...config, dshHomeMode: 'shared', homeDir: path.join(config.dataDir, 'host') },
  });
  assert.equal(result.status, 'shared');
  assert.match(result.hint, new RegExp(DSH_SETTINGS_MIGRATE_COMMAND));
  assert.equal(mutates().length, 0);
  await client.stop();
});

test('a profile without a legacy document has nothing to migrate', async t => {
  const { client, config, mutates } = fixture(t, { legacy: null });
  await client.start();
  const result = await migrateDshSettings({ client, config });
  assert.equal(result.status, 'absent');
  assert.equal(mutates().length, 0);
  await client.stop();
});

test('a route the catalogue does not accept refuses the start with the repair command', async t => {
  const { client, config } = fixture(t, { env: { FAKE_DSH_HIDE_ROUTE_MODELS: '1' } });
  await client.start();
  await assert.rejects(
    migrateDshSettings({ client, config }),
    error => error instanceof DshSettingsError && error.message.includes(DSH_SETTINGS_MIGRATE_COMMAND),
  );
  await client.stop();
});

test('a lost connection during migration is reported as connection loss', async t => {
  const { client, config } = fixture(t);
  await client.start();
  const lost = new DshConnectionLostError('test');
  const fakeClient = {
    request: async (method) => {
      if (method === 'superagent/settings/describe') return { descriptor: { revision: 0, value: { providers: {} } } };
      throw lost;
    },
  };
  await assert.rejects(migrateDshSettings({ client: fakeClient, config }), error => error === lost);
  await client.stop();
});
