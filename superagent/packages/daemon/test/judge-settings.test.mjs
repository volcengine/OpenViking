// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runtimeCatalog } from '../src/judge-runtimes.mjs';
import { supportsFileReplaceRetry } from '../src/platform/index.mjs';
import { JudgeSettings } from '../src/judge-settings.mjs';
import { Governance } from '../src/governance.mjs';
import { ListenFile, updateListenFileAsync } from '../src/listen-config.mjs';
import { Listen } from '../src/listen.mjs';
import { createJudge } from '../src/listen-judge.mjs';

const { loadDeploymentManifest, loadSecretsFile, applyDeploymentDaemonEnv, applyDeploymentAgentEnv } = createRequire(import.meta.url)('../../../deployment-config.cjs');
const chat = { api: 'chat', model: 'example-small', baseUrl: 'https://example.test/v1' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-settings-'));
  const manifestPath = path.join(dir, 'config.json');
  const dataDir = path.join(dir, 'data', 'primary');
  const secret = path.join(dir, 'secrets.env');
  const env = { OV_SUPERAGENT_CONFIG: manifestPath, OV_SUPERAGENT_SECRETS_FILE: secret, HOME: dir };
  const config = { manifestPath, dataDir, instanceId: 'primary', agentName: 'tests', workerSlots: 3,
    workerReservedSlots: 1, soulUri: path.join(dataDir, 'SOUL.md'), soulText: 'tests' };
  const entry = { id: 'primary', channel: 'lark', connectors: ['lark'], displayName: 'tests',
    port: 3738, profile: 'qa-primary', dataDir, workspace: path.join(dir, 'workspace'),
    ovConfig: path.join(dir, 'ov.json'), model: 'codex:', soulUri: config.soulUri };
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, env: {}, defaultInstance: 'primary', agents: [entry] }));
  fs.writeFileSync(secret, '# preserved\r\nOTHER=value\r\n');
  const listenFile = new ListenFile({ file: path.join(dataDir, 'listen.json') });
  const listen = new Listen({ file: listenFile, store: {}, release() {} });
  const host = { config, listenFile, harness: { listen }, actions: { routerToolBudget: { limit: 6 } },
    logger: { info() {}, warn() {} }, async reloadSoulWhenIdle() { await ctl.load(config); } };
  const ctl = new Governance(host);
  const calls = [];
  ctl.judgeSettings = new JudgeSettings(host, { env, makeJudge: value => createJudge(value, {
    fetch: async (url, options) => {
      calls.push([url, JSON.parse(options.body).model]);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ verdict: calls.length === 1 ? 'notify' : 'ignore' }) } }] });
    },
  }) });
  const post = (judge, original = ctl.view()) => ctl.handle({ action: 'listen_judge',
    expected: original.revision, judgeRevision: original.judgeSettings.revision, judge });
  const policy = proactivity => ctl.handle({ ...ctl.view(), expected: ctl.view().revision, action: 'behavior', proactivity });
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return { ctl, post, policy, host, secret, env, calls, listen, listenFile, config, manifestPath };
}

test('an overlapping listen edit waits for the judge transaction and keeps both edits', async t => {
  const { post, listenFile, config, manifestPath } = fixture(t);
  const rename = fs.renameSync;
  let interrupted = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (supportsFileReplaceRetry && to === manifestPath && !interrupted) {
      interrupted = true;
      throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  const [judge, edit] = await Promise.allSettled([
    post({ ...chat, apiKey: randomUUID() }),
    updateListenFileAsync(listenFile.path, value => { value['*'] = 'mention'; }),
  ]);
  assert.equal(judge.value?.status, 200);
  assert.equal(interrupted, supportsFileReplaceRetry);
  assert.equal(edit.status, 'fulfilled', edit.reason?.message);
  assert.equal(config.listenJudge.model, chat.model);
  assert.equal(listenFile.defaultLevel(), 'mention');
});

test('a queued judge edit revalidates the revision after an earlier listen edit', async t => {
  const { post, ctl, listenFile, config } = fixture(t);
  const before = ctl.view();
  const [edit, judge] = await Promise.all([
    updateListenFileAsync(listenFile.path, value => { value['*'] = 'mention'; }),
    post({ ...chat, apiKey: randomUUID() }, before),
  ]);
  assert.equal(edit.default, 'mention');
  assert.equal(judge.status, 409);
  assert.equal(judge.body.error, 'judge_changed');
  assert.equal(config.listenJudge, undefined);
});

test('judge updates independently, activates native smart listening, and never echoes the secret', async t => {
  const { ctl, post, policy, env, calls, listen, listenFile, config, manifestPath, secret } = fixture(t);
  assert.equal((await policy('silent_observer')).body.error, 'listen_judge_required');
  const first = ctl.view();
  const apiKey = randomUUID();
  const added = await post({ ...chat, apiKey });
  assert.equal(added.status, 200, JSON.stringify(added.body.error));
  assert.equal(added.body.judgeConfigured, true);
  assert.deepEqual(added.body.judgeSettings.current, chat);
  assert.equal(added.body.proactivity, first.proactivity);
  assert.equal(added.body.revision, first.revision);
  assert.equal(calls.length, 0);
  assert.equal((await post(chat, first)).status, 409);
  assert.equal(JSON.stringify(added).includes(apiKey), false);
  assert.equal(fs.readFileSync(manifestPath, 'utf8').includes(apiKey), false);
  assert.equal(loadSecretsFile(env).LISTEN_JUDGE_API_KEY === apiKey, true);
  assert.ok(fs.readFileSync(secret, 'utf8').startsWith('# preserved\r\nOTHER=value\r\n'));
  assert.equal(loadDeploymentManifest(env).agents[0].listenJudge.apiKeyEnv, 'LISTEN_JUDGE_API_KEY');
  const restarted = { ...env };
  const deployment = loadDeploymentManifest(restarted);
  applyDeploymentDaemonEnv(restarted, deployment);
  applyDeploymentAgentEnv(restarted, deployment);
  const saved = JSON.parse(restarted.OV_SUPERAGENT_LISTEN_JUDGE_JSON);
  assert.equal(restarted[saved.apiKeyEnv] === apiKey, true);
  assert.equal(saved.model, listen.judge.model);
  assert.deepEqual(saved.body, config.listenJudge.body);
  assert.equal((await policy('silent_observer')).status, 200);
  await ctl.pending;
  assert.equal(ctl.view().applied, true);
  assert.equal(listenFile.defaultLevel(), 'smart');
  assert.equal(ctl.view().effective.listen, 'smart');
  assert.equal((await post(null)).body.error, 'judge_in_use');
  const firstDecision = await listen.judge.ask({ profile: { names: [], tasks: [] }, messages: [{ atMs: 100, sender: 'Tester', text: 'Help?' }] });
  assert.equal(firstDecision.p, 1);
  assert.equal((await post({ ...chat, model: 'another-model' })).status, 200);
  assert.equal((await listen.judge.ask({ profile: { names: [], tasks: [] }, messages: [{ atMs: 100, sender: 'Tester', text: 'ok' }] })).p, 0);
  assert.deepEqual(calls.map(v => v[1]), ['example-small', 'another-model']);
  assert.equal(listen.judge.model, 'another-model');
  assert.equal(config.listenJudge.model, 'another-model');
  assert.equal((await policy('mention_only')).status, 200);
  await ctl.pending;
  assert.equal((await post(null)).status, 200);
  assert.equal(listen.judge, null);
  assert.equal(listenFile.judge, false);
  assert.equal(loadDeploymentManifest(env).agents[0].listenJudge, null);
  assert.equal(loadSecretsFile(env).LISTEN_JUDGE_API_KEY === apiKey, true);
});

test('rejects invalid endpoints, stale edits, missing keys and unsupported thresholds without changing live settings', async t => {
  const { ctl, post, secret, listen, manifestPath } = fixture(t);
  assert.equal((await post(chat)).body.error, 'judge_key');
  const apiKey = randomUUID();
  for (const url of ['http://example.test/v1', 'https://example.test/chat/completions', 'https://a@b.example', 'https://example.test/x?x=y']) {
    assert.equal((await post({ ...chat, apiKey, baseUrl: url })).body.error, 'judge_url');
  }
  assert.equal((await post({ ...chat, apiKey, threshold: 1 })).status, 400);
  assert.equal((await post({ ...chat, apiKey, apiKeyEnv: 'OTHER' })).status, 400);
  assert.equal((await post({ ...chat, apiKey, api: 'systemone', threshold: 0.6 })).status, 200);
  assert.equal(listen.judge.threshold, 0.6);
  assert.equal((await post({ ...chat, apiKey, api: 'decisions', threshold: 0.45 })).status, 200);
  const active = ctl.view();
  const original = fs.readFileSync(secret, 'utf8');
  assert.equal((await post({ ...chat, api: 'decisions', baseUrl: 'https://other.test', threshold: 0.4 })).body.error, 'judge_key');
  assert.equal((await post({ ...chat, api: 'decisions', threshold: 0 })).status, 400);
  listen.judging.add(100);
  assert.equal((await post(null)).body.error, 'judge_busy');
  listen.judging.clear();
  const current = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  current.agents[0].listenJudge.model = 'desktop-edit';
  fs.writeFileSync(manifestPath, JSON.stringify(current));
  assert.equal((await post({ ...chat, apiKey: randomUUID() })).body.error, 'judge_changed');
  assert.equal(fs.readFileSync(secret, 'utf8') === original, true);
  assert.deepEqual(ctl.view().judgeSettings, active.judgeSettings);
});

test('a per-group smart override prevents removal of the active judge', async t => {
  const { post, policy, ctl, listenFile } = fixture(t);
  assert.equal((await post({ ...chat, apiKey: randomUUID() })).status, 200);
  assert.equal((await policy('mention_only')).status, 200);
  await ctl.pending;
  fs.writeFileSync(listenFile.path, JSON.stringify({ '*': 'mention', chats: { oc_example: 'smart' } }));
  assert.equal((await post(null)).body.error, 'judge_in_use');
});

test('a conflicting environment key cannot mask the saved key at next startup', async t => {
  const { host, env, ctl, post, secret } = fixture(t);
  const before = fs.readFileSync(secret, 'utf8');
  ctl.judgeSettings = new JudgeSettings(host, { env: { ...env, LISTEN_JUDGE_API_KEY: randomUUID() } });
  assert.equal((await post({ ...chat, apiKey: randomUUID() })).body.error, 'judge_shared_key');
  assert.equal(fs.readFileSync(secret, 'utf8') === before, true);
  assert.equal(ctl.view().judgeConfigured, false);
});

test('a failed manifest write rolls back a new key and leaves the old judge active', async t => {
  const { post, ctl, secret, manifestPath, listen } = fixture(t);
  assert.equal((await post({ ...chat, apiKey: randomUUID() })).status, 200);
  const active = ctl.view().judgeSettings;
  const before = fs.readFileSync(secret, 'utf8');
  fs.renameSync(manifestPath + '.bak', manifestPath + '.original');
  fs.mkdirSync(manifestPath + '.bak');
  assert.equal((await post({ ...chat, model: 'replacement', apiKey: randomUUID() })).body.error, 'judge_unavailable');
  assert.equal(fs.readFileSync(secret, 'utf8') === before, true);
  assert.deepEqual(ctl.view().judgeSettings, active);
  assert.equal(listen.judge.model, chat.model);
});

const follow = { source: 'router' };
const independent = { source: 'pi', model: 'sample/separate', effort: 'off' };
async function withCatalog(t) {
  const f = fixture(t);
  const state = { runtime: 'pi', model: 'sample/resolved-default', effort: 'off' };
  await runtimeCatalog(f.host, 'pi', {
    loadPi: async () => ({ models: { getAvailable: async () => [{ provider: 'sample', id: 'separate', reasoning: false }] } }),
  });
  f.host.agentRuntime = { snapshot: () => state };
  return { ...f, state };
}

test('Pi sources persist without a key, survive startup and hot-switch while listening', async t => {
  const { ctl, post, policy, env, state, secret, listen, manifestPath } = await withCatalog(t);
  const before = fs.readFileSync(secret, 'utf8');
  const original = process.env.OV_SUPERAGENT_LISTEN_JUDGE_JSON;
  t.after(() => {
    if (original === undefined) delete process.env.OV_SUPERAGENT_LISTEN_JUDGE_JSON;
    else process.env.OV_SUPERAGENT_LISTEN_JUDGE_JSON = original;
  });
  const { getConfig } = await import('../src/config.mjs');
  const startup = () => {
    const next = { ...env };
    const deployment = loadDeploymentManifest(next);
    applyDeploymentDaemonEnv(next, deployment);
    applyDeploymentAgentEnv(next, deployment);
    if (next.OV_SUPERAGENT_LISTEN_JUDGE_JSON) process.env.OV_SUPERAGENT_LISTEN_JUDGE_JSON = next.OV_SUPERAGENT_LISTEN_JUDGE_JSON;
    else delete process.env.OV_SUPERAGENT_LISTEN_JUDGE_JSON;
    return getConfig().listenJudge;
  };
  assert.equal((await policy('mention_only')).status, 200);
  await ctl.pending;
  const originalView = ctl.view();
  assert.equal((await post(follow)).status, 200);
  assert.equal(ctl.view().proactivity, 'mention_only');
  assert.equal(ctl.view().revision, originalView.revision);
  assert.equal((await post(independent, originalView)).status, 409);
  assert.deepEqual(startup(), follow);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).agents[0].listenJudgeRuntime, follow);
  assert.equal(listen.judge.model, 'sample/resolved-default');
  state.model = 'sample/changed';
  assert.equal(listen.judge.model, 'sample/changed');
  assert.equal(ctl.view().judgeSettings.router.model, 'sample/changed');
  assert.equal((await policy('silent_observer')).status, 200);
  await ctl.pending;
  assert.equal((await post(independent)).status, 200);
  assert.deepEqual(ctl.view().judgeSettings.current, independent);
  assert.deepEqual(startup(), independent);
  assert.equal(ctl.view().effective.listen, 'smart');
  state.model = 'other';
  assert.equal(listen.judge.model, 'sample/separate');
  assert.equal((await post(null)).body.error, 'judge_in_use');
  assert.equal(fs.readFileSync(secret, 'utf8') === before, true);
  assert.equal((await policy('mention_only')).status, 200);
  await ctl.pending;
  assert.equal((await post(null)).status, 200);
  assert.equal(startup(), null);
});

test('Pi modes reject model overrides, arbitrary arguments and unsupported effort combinations', async t => {
  const { post, ctl, state, secret, manifestPath } = await withCatalog(t);
  const before = [secret, manifestPath].map(f => fs.readFileSync(f, 'utf8'));
  for (const bad of [
    { ...follow, model: 'separate' }, { ...follow, apiKey: randomUUID() }, { ...follow, effort: 'low' },
    { ...independent, model: 'unknown' }, { ...independent, effort: 'high' }, { ...independent, api: 'chat' },
    { ...independent, model: '--exec' }, { ...independent, args: ['--anything'] }, { source: 'unknown' },
  ]) assert.equal((await post(bad)).status, 400);
  state.runtime = 'other';
  assert.equal((await post(follow)).body.error, 'judge_router_unavailable');
  assert.equal(ctl.view().judgeConfigured, false);
  assert.equal([secret, manifestPath].every((f,i) => fs.readFileSync(f, 'utf8') === before[i]), true);
});

test('custom API and Pi records replace each other exclusively and never silently reuse an API key', async t => {
  const { post, env, ctl, manifestPath } = await withCatalog(t);
  const apiKey = randomUUID();
  assert.equal((await post({ ...chat, apiKey })).status, 200);
  assert.equal((await post(follow)).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).agents[0].listenJudge, undefined);
  assert.equal(loadSecretsFile(env).LISTEN_JUDGE_API_KEY === apiKey, true);
  assert.equal((await post(chat)).body.error, 'judge_key');
  assert.equal((await post({ ...chat, apiKey })).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).agents[0].listenJudgeRuntime, undefined);
  assert.deepEqual(ctl.view().judgeSettings.current, chat);
  assert.equal(JSON.stringify(ctl.view()).includes(apiKey), false);
});

for (const target of ['key', 'manifest']) {
  test('judge save handles a transient ' + target + ' file lock without leaking the key', async t => {
    const { post, secret, manifestPath, ctl } = fixture(t);
    const apiKey = randomUUID();
    const before = fs.readFileSync(secret, 'utf8');
    const rename = fs.renameSync;
    let calls = 0;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === (target === 'key' ? secret : manifestPath) && ++calls === 1) {
        throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
      }
      return rename(from, to);
    });
    const result = await post({ ...chat, apiKey });
    assert.equal(result.status, supportsFileReplaceRetry ? 200 : 400);
    assert.equal(calls, supportsFileReplaceRetry ? 2 : 1);
    assert.equal(JSON.stringify([result, ctl.view()]).includes(apiKey), false);
    if (!supportsFileReplaceRetry) assert.ok(fs.readFileSync(secret, 'utf8') === before);
  });
}

test('a changed secrets file is preserved during a sharing violation', async t => {
  const { post, secret, manifestPath } = fixture(t);
  const before = fs.readFileSync(manifestPath, 'utf8');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== secret) return rename(from, to);
    fs.writeFileSync(secret, '# changed');
    throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
  });
  const result = await post({ ...chat, apiKey: randomUUID() });
  assert.equal(result.status, supportsFileReplaceRetry ? 409 : 400);
  assert.equal(fs.readFileSync(secret, 'utf8'), '# changed');
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), before);
});
