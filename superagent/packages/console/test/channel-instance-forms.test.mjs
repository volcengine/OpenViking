// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConsoleServer } from '../src/console/server.mjs';
import { createChannelFlows, validateChannelInput } from '../src/console/channel-flow.mjs';
import { createInstanceCreator } from '../src/console/instance-create.mjs';
import { createConsoleClient } from '../console/client.js';

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-console-forms-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const superagentHome = path.join(home, '.ov-superagent');
  fs.mkdirSync(superagentHome, { recursive: true });
  const configPath = path.join(superagentHome, 'config.json');
  const env = {
    HOME: home,
    OV_SUPERAGENT_HOME: superagentHome,
    OV_SUPERAGENT_CONFIG: configPath,
    PATH: process.env.PATH,
  };
  return { root, home, superagentHome, configPath, env };
}

function writeTestManifest({ configPath, superagentHome, home }, agents = null) {
  const dataDir = path.join(superagentHome, 'data', 'primary');
  const workspace = path.join(home, 'superagent-workspace', 'primary');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const ovConfig = path.join(superagentHome, 'ov-primary.json');
  fs.writeFileSync(ovConfig, JSON.stringify({ url: 'http://127.0.0.1:1933' }));
  const manifest = {
    version: 1,
    defaultInstance: 'primary',
    env: {},
    agents: agents ?? [{
      id: 'primary',
      displayName: 'Vika',
      channel: 'lark',
      connectors: ['lark'],
      profile: 'superagent-primary',
      dataDir,
      workspace,
      model: 'codex',
      soulUri: 'viking://agent/memories/SOUL.md',
      ovConfig,
      port: 19901,
    }],
  };
  fs.writeFileSync(configPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, dataDir, workspace, ovConfig };
}

function createFakeJobs() {
  const started = [];
  let busy = false;
  return {
    started,
    setBusy(v) { busy = v; },
    busy: () => busy,
    start(action, target) {
      started.push({ action, target });
      return {
        refused: false,
        job: {
          id: `job-${started.length}`,
          action,
          status: 'succeeded',
          phase: 'done',
          createdAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          error: null,
        },
      };
    },
    read: () => null,
  };
}

test('validateChannelInput enforces format rules across all 8 channels', () => {
  // DingTalk defaults robotCode to clientId
  assert.deepEqual(validateChannelInput('dingtalk', { clientId: 'app-1', clientSecret: 'sec-1' }), {
    clientId: 'app-1',
    clientSecret: 'sec-1',
    robotCode: 'app-1',
  });
  assert.throws(() => validateChannelInput('dingtalk', { clientId: '' }), (e) => e.code === 'validation_failed' && e.details.fieldErrors.clientId === 'required');

  // Email auto-detects Gmail, strips spaces in app password, rejects Outlook OAuth & taken addresses
  const gmail = validateChannelInput('email', { address: 'Alice@gmail.com', password: 'abcd efgh ijkl mnop' });
  assert.equal(gmail.address, 'alice@gmail.com');
  assert.equal(gmail.password, 'abcdefghijklmnop');
  assert.equal(gmail.imap.host, 'imap.gmail.com');
  assert.throws(() => validateChannelInput('email', { address: 'a@outlook.com', password: 'pw' }),
    (e) => e.details.fieldErrors.address === 'email_oauth_unsupported');
  assert.throws(() => validateChannelInput('email', { address: 'taken@gmail.com', password: 'pw' }, { takenEmails: ['taken@gmail.com'] }),
    (e) => e.details.fieldErrors.address === 'email_already_connected');

  // Slack rejects Token Rotation (xoxe-) and checks prefixes
  assert.throws(() => validateChannelInput('slack', { botToken: 'xoxe.xoxb-1', appToken: 'xapp-1' }),
    (e) => e.details.fieldErrors.botToken === 'slack_token_rotation_unsupported');
  assert.deepEqual(validateChannelInput('slack', { botToken: 'xoxb-123', appToken: 'xapp-456' }),
    { botToken: 'xoxb-123', appToken: 'xapp-456' });

  // Telegram, QQ, OneBot
  assert.throws(() => validateChannelInput('telegram', { token: 'badtoken' }),
    (e) => e.details.fieldErrors.token === 'invalid_telegram_token');
  assert.deepEqual(validateChannelInput('telegram', { token: '12345:abcDEF' }), { token: '12345:abcDEF' });
  assert.throws(() => validateChannelInput('onebot', { url: 'http://127.0.0.1:3001', token: 'tok' }),
    (e) => e.details.fieldErrors.url === 'invalid_onebot_url');
  assert.deepEqual(validateChannelInput('onebot', { url: 'ws://127.0.0.1:3001', token: 'tok' }),
    { url: 'ws://127.0.0.1:3001', token: 'tok' });

  // Lark manual requires cli_ appId & privacy consent when required
  assert.throws(() => validateChannelInput('lark', { source: 'manual', appId: 'bad', appSecret: 'sec' }, { requireConsent: true }),
    (e) => e.details.fieldErrors.appId === 'invalid_lark_app_id' && e.details.fieldErrors.privacyConsent === 'privacy_consent_required');
  const larkOk = validateChannelInput('lark', {
    source: 'manual', appId: 'cli_a1b2c3', appSecret: 'sec', brand: 'lark',
    privacyConsent: { accepted: true, capabilities: ['ownerDocs', 'linkAutoGrant'] },
  }, { requireConsent: true });
  assert.equal(larkOk.app.brand, 'lark');
  assert.deepEqual(larkOk.privacyConsent.capabilities, ['ownerDocs', 'linkAutoGrant']);
});

test('add-channel API gates writes on apiKey and adds sync channels (dingtalk + multiple emails) preserving existing connectors', async (t) => {
  const ctx = makeTempEnv(t);
  writeTestManifest(ctx);
  const jobs = createFakeJobs();
  const verifiedCalls = [];
  const channelFlows = createChannelFlows({
    env: ctx.env,
    jobs,
    drivers: {
      async verifyDingTalk(creds, dataDir) {
        verifiedCalls.push({ type: 'dingtalk', creds, dataDir });
        fs.writeFileSync(path.join(dataDir, 'dingtalk.json'), JSON.stringify(creds));
      },
      async verifyEmail(account) {
        verifiedCalls.push({ type: 'email', account });
        return { idle: true };
      },
    },
  });

  // Read-only server (no apiKey) refuses writes
  const ro = await createConsoleServer({ env: ctx.env, host: '127.0.0.1', port: 0, channelFlows, jobs });
  t.after(() => ro.close());
  const roClient = createConsoleClient({ baseUrl: ro.url.replace(/\/$/, '') });
  const roCatalog = await roClient.instance('primary').channelCatalog();
  assert.equal(roCatalog.writable, false);
  await assert.rejects(() => roClient.instance('primary').addChannel({ channelType: 'dingtalk', payload: {} }),
    (e) => e.status === 403 && e.code === 'api_key_required');

  // Writable server
  const apiKey = 'test-secret-key';
  const srv = await createConsoleServer({ env: ctx.env, host: '127.0.0.1', port: 0, apiKey, channelFlows, jobs });
  t.after(() => srv.close());
  const client = createConsoleClient({ baseUrl: srv.url.replace(/\/$/, ''), apiKey });
  const inst = client.instance('primary');

  const catalog = await inst.channelCatalog();
  assert.equal(catalog.writable, true);
  assert.equal(catalog.channels.find((c) => c.id === 'lark')?.connected, true);
  assert.equal(catalog.channels.find((c) => c.id === 'dingtalk')?.connected, false);

  // Every built-in channel ships an authentic SVG brand logo served by Console
  for (const ch of catalog.channels) {
    const res = await fetch(`${srv.url}brand/${ch.id}.svg`);
    assert.equal(res.status, 200, `brand/${ch.id}.svg should return 200`);
    assert.match(res.headers.get('content-type') || '', /image\/svg\+xml/);
    const svg = await res.text();
    assert.ok(svg.includes('<svg'), `brand/${ch.id}.svg should contain <svg`);
  }

  // Add DingTalk
  const dtRes = await inst.addChannel({
    revision: catalog.revision,
    channelType: 'dingtalk',
    payload: { clientId: 'ding-key', clientSecret: 'ding-sec' },
  });
  assert.equal(dtRes.saved, true);
  assert.equal(dtRes.connectorId, 'dingtalk');
  assert.equal(jobs.started.at(-1).action, 'restart');
  assert.equal(jobs.started.at(-1).target, 'primary');

  // Stale revision rejected
  await assert.rejects(() => inst.addChannel({
    revision: catalog.revision,
    channelType: 'email',
    payload: { address: 'work@gmail.com', password: 'aaaa bbbb cccc dddd' },
  }), (e) => e.status === 409 && e.code === 'manifest_conflict');

  // Duplicate DingTalk rejected
  const catalog2 = await inst.channelCatalog();
  await assert.rejects(() => inst.addChannel({
    revision: catalog2.revision,
    channelType: 'dingtalk',
    payload: { clientId: 'ding-key', clientSecret: 'ding-sec' },
  }), (e) => e.status === 409 && e.code === 'channel_already_connected');

  // Add two distinct emails
  const em1 = await inst.addChannel({
    revision: catalog2.revision,
    channelType: 'email',
    payload: { address: 'first@gmail.com', password: 'aaaa bbbb cccc dddd' },
  });
  assert.equal(em1.saved, true);
  assert.equal(em1.address, 'first@gmail.com');

  const catalog3 = await inst.channelCatalog();
  const em2 = await inst.addChannel({
    revision: catalog3.revision,
    channelType: 'email',
    payload: { address: 'second@qq.com', password: 'authcode123' },
  });
  assert.equal(em2.saved, true);
  assert.notEqual(em2.connectorId, em1.connectorId);

  const savedManifest = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
  assert.deepEqual(savedManifest.agents[0].connectors, ['lark', 'dingtalk', 'email']);
  assert.equal(savedManifest.agents[0].emailAccounts.length, 2);
});

test('interactive add-channel flow supports QR, input request, version polling, busy lock, cancel, and commit', async (t) => {
  const ctx = makeTempEnv(t);
  writeTestManifest(ctx);
  const jobs = createFakeJobs();
  let releaseBind = null;
  let capturedVerifyCode = null;

  const channelFlows = createChannelFlows({
    env: ctx.env,
    jobs,
    drivers: {
      async bindWeixin({ signal, onScan, onStatus, onInputRequest }) {
        onScan({
          titleKey: 'weixin_scan',
          where: 'weixin',
          url: 'https://weixin.example/qr/1',
          matrix: ['101', '010', '101'],
          statusKey: 'waiting_scan',
          expiresAt: Date.now() + 60_000,
          notes: [],
        });
        onStatus('waiting_confirm');
        capturedVerifyCode = await onInputRequest('weixin_verify_code');
        await new Promise((resolve, reject) => {
          releaseBind = resolve;
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return { firstMessageHint: true };
      },
    },
  });

  const apiKey = 'flow-key';
  const srv = await createConsoleServer({ env: ctx.env, host: '127.0.0.1', port: 0, apiKey, channelFlows, jobs });
  t.after(() => srv.close());
  const client = createConsoleClient({ baseUrl: srv.url.replace(/\/$/, ''), apiKey });
  const inst = client.instance('primary');

  const catalog = await inst.channelCatalog();
  const started = await inst.startChannelFlow({
    revision: catalog.revision,
    channelType: 'weixin',
    setPrimary: true,
    payload: {},
  });
  assert.equal(started.state, 'running');
  assert.equal(started.inputRequest?.kind, 'weixin_verify_code');

  // Version poll unchanged
  const same = await inst.readChannelFlow(started.id, { version: started.version });
  assert.equal(same.unchanged, true);

  // Concurrent flow or setup session refused with 409 busy
  await assert.rejects(() => inst.startChannelFlow({ channelType: 'telegram', payload: { token: '1:a' } }),
    (e) => e.status === 409 && e.code === 'busy');
  await assert.rejects(() => client.setup.start('zh'),
    (e) => e.status === 409 && e.code === 'busy');

  // Submit WeChat security code
  const afterInput = await inst.submitChannelFlowInput(started.id, '884219');
  assert.equal(afterInput.inputRequest, null);
  assert.equal(capturedVerifyCode, '884219');

  // Release binding and wait for done
  releaseBind();
  let finalSnap = afterInput;
  for (let i = 0; i < 30 && finalSnap.state !== 'done'; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    finalSnap = await inst.readChannelFlow(started.id);
  }
  assert.equal(finalSnap.state, 'done');
  assert.equal(finalSnap.result.firstMessageHint, true);
  assert.equal(finalSnap.result.primary, true);

  const saved = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
  assert.equal(saved.agents[0].channel, 'weixin');
  assert.deepEqual(saved.agents[0].connectors, ['lark', 'weixin']);
});

test('new-instance API preflight, check-ov, cancel cleanup, and atomic commit + start', async (t) => {
  const ctx = makeTempEnv(t);
  writeTestManifest(ctx);
  const jobs = createFakeJobs();
  let soulWritten = null;
  let cancelGate = null;

  const channelFlows = createChannelFlows({
    env: ctx.env,
    jobs,
    drivers: {
      async bindTelegram({ dataDir, signal, onScan }) {
        fs.writeFileSync(path.join(dataDir, 'telegram.sqlite3'), 'staged-db');
        onScan({
          titleKey: 'telegram_bind',
          titleArgs: ['demo_bot'],
          where: 'telegram',
          url: 'https://t.me/demo_bot?start=abc',
          matrix: ['11', '11'],
          statusKey: 'waiting_start',
          expiresAt: Date.now() + 60_000,
          notes: [],
        });
        if (cancelGate) {
          await new Promise((resolve, reject) => {
            cancelGate(resolve);
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return {};
      },
    },
  });

  const instanceCreator = createInstanceCreator({
    env: ctx.env,
    jobs,
    channelFlows,
    allocate: async () => 19955,
    detect: {
      runtimes: async () => [
        { id: 'codex', label: 'Codex', model: 'codex', available: true, builtIn: false, note: 'ready', binEnv: 'CODEX_BIN', bin: '/usr/bin/codex' },
        { id: 'dsh', label: 'DSH', model: 'dsh', available: true, builtIn: true, note: 'needs route', route: '' },
      ],
      discoverOV: async () => [
        { label: 'Local OV', url: 'http://127.0.0.1:1933', usable: true, authMode: 'none', config: { url: 'http://127.0.0.1:1933', api_key: 'secret-never-sent' } },
      ],
      openViking: async ({ config }) => ({
        usable: true,
        url: config?.url || 'http://127.0.0.1:1933',
        authMode: 'none',
        version: '0.5.4',
      }),
    },
    soulTools: {
      read: async () => '# Existing soul\nHello',
      write: async (args) => { soulWritten = args; },
    },
    dshTools: {
      validate: async () => ({ ok: true }),
      write: async () => {},
    },
  });

  const apiKey = 'new-inst-key';
  const srv = await createConsoleServer({ env: ctx.env, host: '127.0.0.1', port: 0, apiKey, channelFlows, instanceCreator, jobs });
  t.after(() => srv.close());
  const client = createConsoleClient({ baseUrl: srv.url.replace(/\/$/, ''), apiKey });

  // Preflight hides api_key from candidates and exposes only the 6 primary-capable channels
  const pre = await client.newInstance.preflight();
  assert.equal(pre.writable, true);
  assert.equal(pre.suggestedId, 'agent2');
  assert.equal(pre.ovCandidates.length, 1);
  assert.equal(JSON.stringify(pre.ovCandidates).includes('secret-never-sent'), false);
  assert.equal(pre.channels.some((c) => c.id === 'email' || c.id === 'dingtalk'), false);

  // Check OV detects legacy 0.5.4 version warning and existing soul
  const ov = await client.newInstance.checkOv({ mode: 'candidate', candidateId: pre.ovCandidates[0].id, instanceId: 'work' });
  assert.equal(ov.usable, true);
  assert.equal(ov.legacySoulWarning, true);
  assert.equal(ov.soulExists, true);
  assert.ok(ov.ovToken);

  // Check DSH route verification
  const dshRes = await client.newInstance.checkDsh({
    baseURL: 'https://api.example.com/v1',
    api: 'openai-completions',
    model: 'deepseek-chat',
    apiKey: 'sk-test',
  });
  assert.equal(dshRes.ok, true);
  assert.ok(dshRes.dshToken);

  // Rejects non-primary channel type
  await assert.rejects(() => client.newInstance.startFlow({
    revision: pre.revision,
    id: 'work',
    displayName: 'Work Bot',
    workspace: path.join(ctx.home, 'superagent-workspace', 'work'),
    role: 'qa',
    ovToken: ov.ovToken,
    runtimeId: 'codex',
    channelType: 'email',
    channelPayload: {},
  }), (e) => e.status === 400 && e.fieldErrors?.channelType === 'invalid_primary_channel');

  // Cancelled flow cleans up staging dir and pending OV config with zero residue
  let resolveGate;
  cancelGate = (res) => { resolveGate = res; };
  const cancelledFlow = await client.newInstance.startFlow({
    revision: pre.revision,
    id: 'work',
    displayName: 'Work Bot',
    workspace: path.join(ctx.home, 'superagent-workspace', 'work'),
    role: 'qa',
    soulAction: 'replace',
    ovToken: ov.ovToken,
    runtimeId: 'codex',
    channelType: 'telegram',
    channelPayload: { token: '123456:ABCdef' },
  });
  await client.newInstance.cancelFlow(cancelledFlow.id);
  let cancelSnap = cancelledFlow;
  for (let i = 0; i < 30 && cancelSnap.state !== 'cancelled'; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    cancelSnap = await client.newInstance.readFlow(cancelledFlow.id);
  }
  assert.equal(cancelSnap.state, 'cancelled');
  assert.equal(fs.readdirSync(ctx.superagentHome).some((f) => f.startsWith('.staging-')), false);
  assert.equal(fs.existsSync(path.join(ctx.superagentHome, 'ov-work.json')), false);
  assert.equal(JSON.parse(fs.readFileSync(ctx.configPath, 'utf8')).agents.length, 1);

  // Successful create flow commits atomically and starts new instance
  cancelGate = null;
  const createdFlow = await client.newInstance.startFlow({
    revision: pre.revision,
    id: 'work',
    displayName: 'Work Bot',
    workspace: path.join(ctx.home, 'superagent-workspace', 'work'),
    role: 'qa',
    soulAction: 'replace',
    ovToken: ov.ovToken,
    runtimeId: 'codex',
    channelType: 'telegram',
    channelPayload: { token: '123456:ABCdef' },
  });
  let doneSnap = createdFlow;
  for (let i = 0; i < 30 && doneSnap.state !== 'done'; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    doneSnap = await client.newInstance.readFlow(createdFlow.id);
  }
  assert.equal(doneSnap.state, 'done');
  assert.equal(doneSnap.result.instanceId, 'work');
  assert.equal(jobs.started.at(-1).action, 'start');
  assert.equal(jobs.started.at(-1).target, 'work');

  // Verify final dataDir received staged telegram db, listen.json set to 'all' for qa, soul written, manifest updated
  const workDataDir = path.join(ctx.superagentHome, 'data', 'work');
  assert.equal(fs.readFileSync(path.join(workDataDir, 'telegram.sqlite3'), 'utf8'), 'staged-db');
  const listenDoc = JSON.parse(fs.readFileSync(path.join(workDataDir, 'listen.json'), 'utf8'));
  assert.equal(listenDoc['*'], 'all');
  assert.ok(soulWritten?.content.includes('Work Bot'));
  const finalManifest = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
  assert.equal(finalManifest.agents.length, 2);
  assert.equal(finalManifest.agents[1].id, 'work');
  assert.equal(finalManifest.agents[1].channel, 'telegram');
  assert.equal(finalManifest.agents[1].port, 19955);
  assert.equal(fs.readdirSync(ctx.superagentHome).some((f) => f.startsWith('.staging-')), false);
});

test('new-instance early binding error cleans up staging files and supports first-instance creation without existing manifest', async (t) => {
  const ctx = makeTempEnv(t);
  const jobs = createFakeJobs();
  let rejectManualLark = true;

  const channelFlows = createChannelFlows({
    env: ctx.env,
    jobs,
    drivers: {
      async verifyLarkManualApp() {
        if (rejectManualLark) {
          const { FlowError } = await import('../src/console/channel-flow.mjs');
          throw new FlowError(400, 'lark_credentials_invalid');
        }
        return { token: 't', inspected: null };
      },
      async bindWeixin({ dataDir }) {
        fs.writeFileSync(path.join(dataDir, 'weixin.sqlite3'), 'wx-db');
        return { firstMessageHint: true };
      },
    },
  });

  const instanceCreator = createInstanceCreator({
    env: ctx.env,
    jobs,
    channelFlows,
    allocate: async () => 19901,
    detect: {
      runtimes: async () => [
        { id: 'codex', label: 'Codex', model: 'codex', available: true, builtIn: false, note: 'ready' },
      ],
      discoverOV: async () => [],
      openViking: async () => ({ usable: true, url: 'http://127.0.0.1:1933', authMode: 'none', version: '0.5.8' }),
    },
    soulTools: { read: async () => '', write: async () => {} },
  });

  const apiKey = 'first-inst-key';
  const srv = await createConsoleServer({ env: ctx.env, host: '127.0.0.1', port: 0, apiKey, channelFlows, instanceCreator, jobs });
  t.after(() => srv.close());
  const client = createConsoleClient({ baseUrl: srv.url.replace(/\/$/, ''), apiKey });

  const pre = await client.newInstance.preflight();
  assert.equal(pre.isFirst, true);
  assert.equal(pre.suggestedId, 'primary');
  const ov = await client.newInstance.checkOv({ mode: 'manual', url: 'http://127.0.0.1:1933', instanceId: 'primary' });
  assert.equal(ov.usable, true);

  // Early failure in verifyLarkManualApp must clean up staging dir and pending ov-primary.json
  await assert.rejects(() => client.newInstance.startFlow({
    revision: pre.revision,
    id: 'primary',
    displayName: 'Vika',
    workspace: path.join(ctx.home, 'superagent-workspace', 'primary'),
    role: 'colleague',
    ovToken: ov.ovToken,
    runtimeId: 'codex',
    channelType: 'lark',
    channelPayload: {
      source: 'manual',
      appId: 'cli_a1b2c3',
      appSecret: 'bad-secret',
      brand: 'feishu',
      privacyConsent: { accepted: true, capabilities: [] },
    },
  }), (e) => e.status === 400 && e.code === 'lark_credentials_invalid');
  assert.equal(fs.readdirSync(ctx.superagentHome).some((f) => f.startsWith('.staging-')), false);
  assert.equal(fs.existsSync(path.join(ctx.superagentHome, 'ov-primary.json')), false);

  // Creating the very first instance (no manifest on disk yet) succeeds cleanly
  const flow = await client.newInstance.startFlow({
    revision: pre.revision,
    id: 'primary',
    displayName: 'Vika',
    workspace: path.join(ctx.home, 'superagent-workspace', 'primary'),
    role: 'colleague',
    ovToken: ov.ovToken,
    runtimeId: 'codex',
    channelType: 'weixin',
    channelPayload: {},
  });
  let snap = flow;
  for (let i = 0; i < 30 && snap.state !== 'done'; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    snap = await client.newInstance.readFlow(flow.id);
  }
  assert.equal(snap.state, 'done');
  assert.equal(snap.result.firstMessageHint, true);
  const manifest = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
  assert.equal(manifest.defaultInstance, 'primary');
  assert.equal(manifest.agents.length, 1);
  assert.equal(manifest.agents[0].channel, 'weixin');
  assert.equal(fs.readFileSync(path.join(ctx.superagentHome, 'data', 'primary', 'weixin.sqlite3'), 'utf8'), 'wx-db');
});
