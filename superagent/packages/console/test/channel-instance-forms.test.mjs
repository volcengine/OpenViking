// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConsoleServer } from '../src/console/server.mjs';
import { consentCatalog, createChannelFlows, validateChannelInput } from '../src/console/channel-flow.mjs';
import { listInstances } from '../src/console/instance.mjs';
import { createInstanceCreator } from '../src/console/instance-create.mjs';
import { createConsoleClient } from '../console/client.js';
import { createChannelForm, permissionsLine } from '../console/channel-form.js';
import { language, t as shown } from '../console/i18n.js';
import { OV_SOUL_URI, rolePresetText } from '../../daemon/src/conversation-policy.mjs';
import { installNodeCommand } from '../../daemon/test/fake-executable.mjs';
import { CALLBACKS, EVENTS, withoutAsked } from '../../cli/src/lark-app.mjs';
import { PRIVACY_CONSENT_VERSION } from '../../cli/src/privacy-consent.mjs';
import { larkScopes } from '../../cli/src/setup.mjs';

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

// No test here reaches an OpenViking of this machine.
const offline = async () => { throw new Error('offline'); };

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

  // Lark: an App ID typed in starts with cli_
  const typed = { source: 'manual', appId: 'cli_a1b2c3', appSecret: 'sec', brand: 'lark' };
  assert.throws(() => validateChannelInput('lark', { ...typed, appId: 'bad' }),
    (e) => e.details.fieldErrors.appId === 'invalid_lark_app_id' && e.details.fieldErrors.consent === 'privacy_consent_required');
  assert.equal(validateChannelInput('lark', { ...typed, consent: 'agree' }).app.brand, 'lark');
});

test('a Feishu/Lark app is given what its owner agreed to, and nothing is made until they answer', () => {
  const answered = (payload, about) => {
    const { access, privacyConsent } = validateChannelInput('lark', { source: 'create', ...payload }, about);
    return [access, privacyConsent.capabilities];
  };
  const refused = (payload, about) => assert.throws(() => validateChannelInput('lark', { source: 'create', ...payload }, about),
    (e) => e.details.fieldErrors.consent === 'privacy_consent_required');
  assert.deepEqual(answered({ consent: 'agree' }), ['owner', ['ownerMessages', 'ownerDocs', 'ownerCalendar']]);
  assert.deepEqual(answered({ consent: 'decline' }), ['bot', []]);
  refused({});
  refused({ consent: 'everything' });
  // The old shape agrees to nothing.
  refused({ privacyConsent: { accepted: true, capabilities: ['ownerDocs'] } });
  // A Q&A assistant goes without the owner's chats, and an app that only their login ties to them needs it.
  assert.deepEqual(answered({ consent: 'agree' }, { role: 'qa' }), ['owner', ['ownerDocs', 'ownerCalendar']]);
  refused({ source: 'manual', appId: 'cli_a1b2c3', appSecret: 'sec', consent: 'decline' });
});

// The form as the page draws it: elements as plain objects.
function drawnForm(t, options) {
  const { location } = Object.getOwnPropertyDescriptors(globalThis);
  globalThis.location = { protocol: 'https:', hostname: 'console.example' };
  t.after(() => { if (location) Object.defineProperty(globalThis, 'location', location); else delete globalThis.location; });
  const h = (tag, attributes, ...children) => {
    const node = { tag, ...attributes, children: children.flat(Infinity).filter(Boolean) };
    node.replaceChildren = (...next) => { node.children = next; };
    return node;
  };
  const form = createChannelForm({ h, createSelect: () => ({ el: null }), channelLogo: () => null, initialChannel: 'lark', ...options });
  const all = (node, found = []) => { found.push(node); (node.children ?? []).forEach((child) => all(child, found)); return found; };
  const text = (node) => (typeof node === 'string' ? node : (node.children ?? []).map(text).join(''));
  const radios = () => all(form.el).filter(({ role }) => role === 'radio');
  return {
    form, text: () => text(form.el),
    chosen: () => radios().filter((node) => node['aria-checked'] === 'true').map(text),
    offers: (label) => radios().some((node) => text(node).startsWith(label) && !node.disabled),
    press: (label) => radios().find((node) => text(node).startsWith(label)).onclick(),
    submit: () => all(form.el).find(({ tag }) => tag === 'form').onsubmit({ preventDefault() {} }),
  };
}

test('the page starts with neither answer chosen, and says what each comes to for the instance and the app', async (t) => {
  const channels = [{ id: 'lark', canBePrimary: true, available: true }];
  const { any, qa: less } = consentCatalog();
  const [agree, decline] = any[language].choices;
  const sees = ({ rows: [[, text]] }) => text;
  const sent = [];
  const open = (catalog) => drawnForm(t, { mode: 'create', catalog: { channels, consent: consentCatalog(), ...catalog },
    onStart: async ({ payload }) => { sent.push(payload); throw Object.assign(new Error('refused'), { code: 'validation_failed', fieldErrors: { consent: 'privacy_consent_required' } }); } });
  const page = open({ role: 'colleague' });
  assert.deepEqual(page.chosen(), [shown('新建一个')]);
  assert.ok(page.text().includes(sees(any[language])) && page.text().includes(shown('同意它用你的身份读写飞书吗')));
  assert.ok(page.text().includes(decline.hint));
  assert.ok(!page.text().includes(agree.later));
  await page.submit();
  assert.deepEqual(sent, [{ source: 'create', consent: null }], 'sending the form alone agrees to nothing');
  assert.ok(page.text().includes(shown('还没选同意还是不同意。')));
  // Either answer says what comes next, and where to edit the permissions later.
  for (const [choice, next] of [[agree, '接下来打开两个飞书页面：建机器人，再授权它用你的身份读写飞书。'], [decline, '接下来打开一个飞书页面，建机器人。']]) {
    page.press(choice.label);
    assert.deepEqual(page.form.getState().payload, { source: 'create', consent: choice.value });
    assert.ok(page.text().includes(shown(next)) && page.text().includes(choice.later));
  }

  // Whose an app is whose App ID is typed in, only the owner's login tells: the answer is not on offer, nor stays given.
  assert.equal(page.offers(decline.label), true);
  page.press(shown('用已有的，填 App ID 和 App Secret'));
  assert.equal(page.offers(decline.label), false);
  assert.deepEqual(page.chosen(), [shown('用已有的，填 App ID 和 App Secret'), shown('飞书（国内版）')]);
  assert.ok(page.text().includes(any[language].typedChoices[1].hint) && page.text().includes(shown('选好再打开飞书页面。')));

  // A Q&A assistant is not given its owner's chats, nor told of them.
  const qa = open({ role: 'qa' });
  qa.press(agree.label);
  assert.ok(qa.chosen().includes(agree.label));
  assert.ok(qa.text().includes(sees(less[language])) && !qa.text().includes(sees(any[language])));
});

test('once it is connected, the page links to where the permissions of that app are edited', () => {
  const h = (tag, attributes, ...children) => ({ tag, ...attributes, children: children.flat(Infinity).filter(Boolean) });
  const line = permissionsLine(h, { permissionsUrl: 'https://open.feishu.cn/app/cli_new1/auth' });
  assert.deepEqual([line.children[0], line.children.at(-1).href], [shown('可在飞书开放平台修改权限。'), 'https://open.feishu.cn/app/cli_new1/auth']);
  assert.equal(permissionsLine(h, { instanceId: 'work' }), null, 'nothing for another channel');
});

test('Feishu/Lark added to an instance is given what fits its role and was agreed to, and that is what its pages ask for', async (t) => {
  for (const { soul, role, consent, capabilities, access } of [
    { soul: rolePresetText('qa'), role: 'qa', consent: 'agree', capabilities: ['ownerDocs', 'ownerCalendar'] },
    { soul: rolePresetText('colleague'), role: 'colleague', consent: 'agree', capabilities: ['ownerMessages', 'ownerDocs', 'ownerCalendar'] },
    { soul: null, role: null, consent: 'decline', capabilities: [], access: 'bot' },
  ]) {
    const ctx = makeTempEnv(t);
    const { manifest, dataDir } = writeTestManifest(ctx);
    Object.assign(manifest.agents[0], { channel: 'weixin', connectors: ['weixin'] });
    delete manifest.agents[0].profile;
    fs.writeFileSync(ctx.configPath, JSON.stringify(manifest));
    // A lark-cli that writes down what it is asked, and an owner who confirms every page.
    const log = path.join(ctx.root, 'calls.log');
    ctx.env.LARK_CLI_BIN = installNodeCommand(ctx.root, 'lark-cli', { commonjs: true, body: `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args.includes('--no-wait')) process.stdout.write(JSON.stringify({ verification_uri_complete: 'https://accounts.feishu.cn/x', device_code: 'dc' }));
if (args.includes('status')) process.stdout.write(JSON.stringify({ identities: { user: { openId: 'ou_1' } } }));
` });
    const scopes = larkScopes(access, capabilities);
    const pages = [];
    const flows = createChannelFlows({
      env: ctx.env,
      jobs: createFakeJobs(),
      register: async ({ addons }) => { pages.push(addons.scopes); return { client_id: 'cli_new1', client_secret: 's', user_info: { open_id: 'ou_1' } }; },
      // Its soul in OpenViking, and the new app with everything it was made with.
      fetchImpl: async (url) => {
        if (url.includes('/content/read')) return soul === null ? offline() : Response.json({ status: 'ok', result: soul });
        if (url.endsWith('/tenant_access_token/internal')) return Response.json({ code: 0, tenant_access_token: 't' });
        if (url.includes('/applications/me?')) {
          return Response.json({ code: 0, data: { app: { app_id: 'cli_new1', app_name: 'Vika', online_version_id: 'oav_1', unaudit_version_id: '',
            scopes: [...scopes.tenant.map((scope) => ({ scope, token_types: ['tenant'] })), ...scopes.user.map((scope) => ({ scope, token_types: ['user'] }))],
            callback_info: { callback_type: 'websocket', subscribed_callbacks: CALLBACKS } } } });
        }
        if (url.includes('/app_versions/')) return Response.json({ code: 0, data: { app_version: { event_infos: EVENTS.map((event_type) => ({ event_type })) } } });
        return Response.json({ code: 0, bot: { activate_status: 2, app_name: 'Vika' } });
      },
    });
    const [agent] = listInstances(ctx.env);
    assert.equal((await flows.readCatalog(agent, { writable: true })).role, role);
    const add = (payload) => flows.startAddChannelFlow(agent, { channelType: 'lark', payload: { source: 'create', ...payload } });
    await assert.rejects(add({}), (e) => e.details?.fieldErrors?.consent === 'privacy_consent_required');
    assert.deepEqual(pages, [], 'no page opens before it is answered');

    let flow = await add({ consent });
    for (let i = 0; i < 200 && !['done', 'failed'].includes(flow.state); i += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      flow = flows.readFlow(flow.id);
    }
    assert.deepEqual([flow.state, flow.error, flow.warnings], ['done', null, []]);
    assert.equal(flow.result.permissionsUrl, 'https://open.feishu.cn/app/cli_new1/auth');
    assert.deepEqual(pages, [scopes]);
    const logins = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((args) => args.includes('--no-wait'));
    assert.deepEqual(logins.map((args) => args[args.indexOf('--scope') + 1]), scopes.user.length ? [scopes.user.join(' ')] : []);
    const [saved] = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8')).agents;
    assert.deepEqual([saved.connectors, saved.privacyConsent.capabilities, saved.larkMessageAccess], [['weixin', 'lark'], capabilities, access]);
    // A permission its owner takes off later is not asked for again (lark-app.mjs withoutAsked).
    const off = { scopes: { tenant: scopes.tenant.slice(0, 1), user: scopes.user.slice(0, 1) }, events: [], callbacks: [] };
    assert.deepEqual(withoutAsked(off, { dataDir, appId: 'cli_new1' }).scopes, { tenant: [], user: [] });
  }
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
  const srv = await createConsoleServer({ env: ctx.env, host: '127.0.0.1', port: 0, apiKey, channelFlows, jobs,
    fetchImpl: async () => { throw new Error('offline'); } });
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
    channelName: 'Team',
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
    channelName: '  Work  ',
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

  const third = await inst.addChannel({
    channelType: 'email', channelName: 'Work',
    payload: { address: 'other@gmail.com', password: 'aaaa bbbb cccc dddd' },
  });
  const beforeJobs = jobs.started.length;
  const { connectors, revision } = await inst.channels();
  assert.equal(connectors.find((item) => item.id === 'dingtalk').channelName, 'Team');
  const first = connectors.find((item) => item.id === em1.connectorId);
  assert.equal(first.channelName, 'Work');
  assert.equal(first.account, 'first@gmail.com');
  assert.equal(connectors.find((item) => item.id === third.connectorId).account, 'other@gmail.com');
  assert.doesNotMatch(JSON.stringify(connectors), /aaaa|authcode123/);
  const rename = { revision, connectorId: em1.connectorId, channelName: 'Personal' };
  await assert.rejects(roClient.instance('primary').renameChannel(rename), (error) => error.status === 403);
  for (const connectorId of ['lark', 'email', 'missing', '__proto__']) {
    await assert.rejects(inst.renameChannel({ ...rename, connectorId }), (error) => error.status === 400);
  }
  for (const channelName of ['a'.repeat(41), 'a\nb', 12]) {
    await assert.rejects(inst.renameChannel({ ...rename, channelName }), (error) => error.status === 400);
  }
  await inst.renameChannel(rename);
  await assert.rejects(inst.renameChannel(rename), (error) => error.code === 'manifest_conflict');
  const changed = await inst.channels();
  assert.equal(changed.connectors.find((item) => item.id === em1.connectorId).channelName, 'Personal');
  assert.equal(changed.connectors.find((item) => item.id === third.connectorId).channelName, 'Work');
  await inst.renameChannel({ ...rename, revision: changed.revision, channelName: '  ' });
  const { instances } = await client.instances();
  assert.doesNotMatch(JSON.stringify(instances), /gmail\.com|Personal/);
  const identity = (await inst.channels()).connectors.find((item) => item.id === em1.connectorId);
  assert.equal(identity.channelName, undefined);
  assert.equal(identity.account, first.account);
  assert.equal(jobs.started.length, beforeJobs);
});

test('Weixin can be named during binding without changing the primary channel or allowing a second binding', async (t) => {
  const ctx = makeTempEnv(t);
  writeTestManifest(ctx);
  const flows = createChannelFlows({ env: ctx.env, jobs: createFakeJobs(),
    drivers: { bindWeixin: async () => ({ firstMessageHint: true }) } });
  const agent = { id: 'primary', channel: 'lark', connectors: ['lark'], displayName: 'Vika', dataDir: ctx.home };
  const request = { channelType: 'weixin', channelName: 'Work WeChat', payload: {} };
  const flow = await flows.startAddChannelFlow(agent, request);
  assert.equal(flow.state, 'done');
  const [saved] = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8')).agents;
  assert.equal(saved.channel, 'lark');
  assert.deepEqual(saved.channelNames, { weixin: 'Work WeChat' });
  await assert.rejects(flows.startAddChannelFlow(saved, request), (error) => error.code === 'channel_already_connected');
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
    // What this OpenViking user keeps for instances (knownInstances).
    fetchImpl: async () => Response.json({ status: 'ok', result: [{ uri: 'viking://~/resources/superagent/ken', isDir: true }] }),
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
  assert.ok(pre.reservedIds.includes('console'), 'refused as it is typed, not after everything else is filled in');
  assert.equal(pre.writable, true);
  assert.equal(pre.suggestedId, pre.suggestedName.toLowerCase());
  assert.equal(pre.ovCandidates.length, 1);
  assert.equal(JSON.stringify(pre.ovCandidates).includes('secret-never-sent'), false);
  assert.equal(pre.channels.some((c) => c.id === 'email' || c.id === 'dingtalk'), false);
  // The two answers about a new Feishu/Lark app, in both languages.
  const offered = ({ choices }) => choices.map(({ value }) => value);
  for (const said of [pre.consent.any.zh, pre.consent.any.en, pre.consent.qa.zh]) assert.deepEqual(offered(said), ['agree', 'decline']);
  assert.match(pre.consent.any.zh.title, /以你的身份使用飞书/);
  assert.match(pre.consent.any.en.title, /on your behalf/);
  assert.match(pre.consent.any.zh.rows[0][1], /聊天、邮件/);
  assert.doesNotMatch(pre.consent.qa.zh.rows[0][1], /聊天|邮件/);
  assert.match(pre.consent.any.zh.rows[1][1], /修改或删除/);

  // The id a new instance is offered here lives on another machine with this
  // OpenViking user already: another one is offered instead.
  const elsewhere = await client.newInstance.checkOv({ mode: 'candidate', candidateId: pre.ovCandidates[0].id, instanceId: 'ken' });
  assert.notEqual(elsewhere.suggestedId, undefined);
  assert.notEqual(elsewhere.suggestedId, 'ken');

  // Check OV detects legacy 0.5.4 version warning and existing soul
  const ov = await client.newInstance.checkOv({ mode: 'candidate', candidateId: pre.ovCandidates[0].id, instanceId: 'work' });
  assert.equal(ov.usable, true);
  assert.equal(ov.legacySoulWarning, true);
  assert.equal(ov.suggestedId, undefined);
  assert.equal(ov.soulExists, true);
  assert.equal(ov.soulRole, null, 'a soul of the owner\'s own');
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
  assert.equal(fs.existsSync(path.join(ctx.superagentHome, 'ov', 'work.json')), false);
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
  // The daemon puts the instance's name in as it reads the soul.
  assert.ok(soulWritten?.content.includes('{{AGENT_NAME}}'));
  // The daemon's first start gets to know the owner as a Q&A assistant (onboarding.mjs).
  assert.equal(JSON.parse(fs.readFileSync(path.join(workDataDir, 'onboarding.json'), 'utf8')).role, 'qa');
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
    fetchImpl: offline,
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
      consent: 'agree',
    },
  }), (e) => e.status === 400 && e.code === 'lark_credentials_invalid');
  assert.equal(fs.readdirSync(ctx.superagentHome).some((f) => f.startsWith('.staging-')), false);
  assert.equal(fs.existsSync(path.join(ctx.superagentHome, 'ov', 'primary.json')), false);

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

test('concurrent email submissions serialize commits, preserve winner credentials, and recompute IDs under lock', async (t) => {
  const ctx = makeTempEnv(t);
  writeTestManifest(ctx);
  const jobs = createFakeJobs();

  // Hold two verifyEmail calls so both requests pass initial reads before either commits.
  const gates = [];
  const channelFlows = createChannelFlows({
    env: ctx.env,
    jobs,
    drivers: {
      async verifyEmail() {
        const d = Promise.withResolvers();
        gates.push(d);
        await d.promise;
        return { idle: true };
      },
    },
  });

  const apiKey = 'race-email-key';
  const srv = await createConsoleServer({ env: ctx.env, host: '127.0.0.1', port: 0, apiKey, channelFlows, jobs });
  t.after(() => srv.close());
  const client = createConsoleClient({ baseUrl: srv.url.replace(/\/$/, ''), apiKey });
  const inst = client.instance('primary');
  const catalog = await inst.channelCatalog();

  // Scenario 1: Two tabs submit first Gmail mailbox with the same revision concurrently.
  const reqA = inst.addChannel({
    revision: catalog.revision,
    channelType: 'email',
    payload: { address: 'winner@gmail.com', password: 'aaaa bbbb cccc dddd' },
  });
  const reqB = inst.addChannel({
    revision: catalog.revision,
    channelType: 'email',
    payload: { address: 'loser@gmail.com', password: 'zzzz yyyy xxxx wwww' },
  });
  for (let i = 0; i < 30 && gates.length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(gates.length, 2);

  gates[0].resolve();
  const resA = await reqA;
  assert.equal(resA.saved, true);
  assert.equal(resA.connectorId, 'email-gmail');

  gates[1].resolve();
  await assert.rejects(() => reqB, (e) => e.status === 409 && e.code === 'manifest_conflict');

  // Winner's credential file must remain intact (neither overwritten nor deleted by loser).
  const manifestAfterRace = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
  assert.equal(manifestAfterRace.agents[0].emailAccounts.length, 1);
  const winnerPath = manifestAfterRace.agents[0].emailAccounts[0].config;
  const winnerDoc = JSON.parse(fs.readFileSync(winnerPath, 'utf8'));
  assert.equal(winnerDoc.address, 'winner@gmail.com');
  assert.equal(winnerDoc.password, 'aaaabbbbccccdddd');

  // Scenario 2: Two concurrent requests without revision for same provider (QQ) recompute unique IDs under lock.
  gates.length = 0;
  const reqC = inst.addChannel({
    channelType: 'email',
    payload: { address: 'one@qq.com', password: 'qq-password-1' },
  });
  const reqD = inst.addChannel({
    channelType: 'email',
    payload: { address: 'two@qq.com', password: 'qq-password-2' },
  });
  for (let i = 0; i < 30 && gates.length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(gates.length, 2);
  gates[0].resolve();
  gates[1].resolve();
  const [resC, resD] = await Promise.all([reqC, reqD]);
  assert.notEqual(resC.connectorId, resD.connectorId);

  const finalManifest = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
  assert.equal(finalManifest.agents[0].emailAccounts.length, 3);
  const savedAddresses = finalManifest.agents[0].emailAccounts.map((acc) => JSON.parse(fs.readFileSync(acc.config, 'utf8')).address);
  assert.deepEqual(savedAddresses.sort(), ['one@qq.com', 'two@qq.com', 'winner@gmail.com']);
});

test('concurrent new-instance creation rejects overlapping starts with busy and never deletes another writer OV config on EEXIST', async (t) => {
  const ctx = makeTempEnv(t);
  writeTestManifest(ctx);
  const jobs = createFakeJobs();

  // Case A: Two concurrent requests to the same instanceCreator serialize via flow reservation (2nd gets 409 busy).
  const allocGate = Promise.withResolvers();
  const flowsA = createChannelFlows({
    env: ctx.env,
    jobs,
    drivers: {
      async bindWeixin({ signal }) {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
        return {};
      },
    },
  });
  let allocCount = 0;
  const creatorA = createInstanceCreator({
    env: ctx.env,
    jobs,
    channelFlows: flowsA,
    fetchImpl: offline,
    allocate: async () => {
      allocCount += 1;
      if (allocCount === 1) await allocGate.promise;
      return 19960;
    },
    detect: {
      runtimes: async () => [{ id: 'codex', label: 'Codex', model: 'codex', available: true, builtIn: false, note: 'ready' }],
      discoverOV: async () => [],
      openViking: async () => ({ usable: true, url: 'http://127.0.0.1:1933', authMode: 'none', version: '0.5.8' }),
    },
    soulTools: { read: async () => '', write: async () => {} },
  });

  const preA = await creatorA.preflight({ writable: true });
  const ovA = await creatorA.checkOv({ mode: 'manual', url: 'http://127.0.0.1:1933', instanceId: 'work' });
  const payload = {
    revision: preA.revision,
    id: 'work',
    displayName: 'Work',
    workspace: path.join(ctx.home, 'superagent-workspace', 'work'),
    role: 'colleague',
    ovToken: ovA.ovToken,
    runtimeId: 'codex',
    channelType: 'weixin',
    channelPayload: {},
  };

  const firstStart = creatorA.startCreateFlow(payload);
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(() => creatorA.startCreateFlow(payload), (e) => e.status === 409 && e.code === 'busy');
  allocGate.resolve();
  const startedFlow = await firstStart;
  await creatorA.cancelFlow(startedFlow.id);
  for (let i = 0; i < 30 && creatorA.readFlow(startedFlow.id)?.state !== 'cancelled'; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // Case B: External/racing writer creates ov/work.json right before exclusive (`wx`) write executes.
  // Loser hitting EEXIST must return 409 manifest_conflict and MUST NOT delete winner's ov/work.json.
  const winnerPath = path.join(ctx.superagentHome, 'ov', 'work.json');
  const winnerMarker = JSON.stringify({ url: 'http://127.0.0.1:1933', marker: 'winner-must-survive' });
  const flowsB = createChannelFlows({ env: ctx.env, jobs });
  const creatorB = createInstanceCreator({
    env: ctx.env,
    jobs,
    channelFlows: flowsB,
    fetchImpl: offline,
    allocate: async () => 19961,
    detect: {
      runtimes: async () => [{ id: 'codex', label: 'Codex', model: 'codex', available: true, builtIn: false, note: 'ready' }],
      discoverOV: async () => [],
      openViking: async () => ({ usable: true, url: 'http://127.0.0.1:1933', authMode: 'none', version: '0.5.8' }),
    },
    soulTools: { read: async () => '', write: async () => {} },
  });
  const preB = await creatorB.preflight({ writable: true });
  const ovB = await creatorB.checkOv({ mode: 'manual', url: 'http://127.0.0.1:1933', instanceId: 'work' });
  const origWrite = fs.writeFileSync;
  let tripped = false;
  t.mock.method(fs, 'writeFileSync', (file, data, opts) => {
    if (!tripped && file === winnerPath && opts?.flag === 'wx') {
      tripped = true;
      // Another writer creates the file just before our exclusive write executes.
      fs.mkdirSync(path.dirname(winnerPath), { recursive: true, mode: 0o700 });
      origWrite(winnerPath, winnerMarker, { mode: 0o600 });
    }
    return origWrite(file, data, opts);
  });

  await assert.rejects(() => creatorB.startCreateFlow({
    revision: preB.revision,
    id: 'work',
    displayName: 'Work',
    workspace: path.join(ctx.home, 'superagent-workspace', 'work'),
    role: 'colleague',
    ovToken: ovB.ovToken,
    runtimeId: 'codex',
    channelType: 'weixin',
    channelPayload: {},
  }), (e) => e.status === 409 && e.code === 'manifest_conflict');

  // Winner's ov-work.json must still exist untouched!
  assert.equal(fs.existsSync(winnerPath), true);
  assert.equal(fs.readFileSync(winnerPath, 'utf8'), winnerMarker);
  // Loser's staging dir must be cleaned up.
  assert.equal(fs.readdirSync(ctx.superagentHome).some((f) => f.startsWith('.staging-')), false);
});

test('new-instance OV check: runs as the key it was given; a user of its own is a choice where the server makes them, and a refused one is reported', async (t) => {
  const ctx = makeTempEnv(t);
  writeTestManifest(ctx);
  const jobs = createFakeJobs();
  const posts = [];
  let refused = true;
  const creator = createInstanceCreator({
    env: ctx.env,
    jobs,
    channelFlows: createChannelFlows({ env: ctx.env, jobs, drivers: { async bindWeixin() { return {}; } } }),
    allocate: async () => 19962,
    fetchImpl: async (url, init) => {
      if (init?.method === 'POST') posts.push(url);
      return refused ? Response.json({ status: 'error', message: 'forbidden' }, { status: 403 })
        : Response.json({ status: 'ok', result: { user_id: 'alice-work', user_key: 'made-key' } });
    },
    detect: {
      runtimes: async () => [{ id: 'codex', label: 'Codex', model: 'codex', available: true, builtIn: false, note: 'ready' }],
      discoverOV: async () => [],
      openViking: async ({ config = null }) => ({
        usable: true, url: config?.url ?? 'https://ov.example', authMode: 'api_key', version: '0.5.8',
        user: 'alice', role: 'admin', account: 'acct',
      }),
    },
    soulTools: { read: async () => '', write: async () => {} },
  });
  const pre = await creator.preflight({ writable: true });

  const hosted = await creator.checkOv({ mode: 'hosted', apiKey: 'owner-key', instanceId: 'work' });
  assert.deepEqual(hosted.identityChoices, [{ mode: 'key', user: 'alice', sharedWith: null }]);
  const byteplus = await creator.checkOv({ mode: 'byteplus', apiKey: 'owner-key', instanceId: 'work' });
  assert.equal(byteplus.place, 'BytePlus OpenViking');
  assert.deepEqual(byteplus.identityChoices, hosted.identityChoices);

  const payload = (ovToken) => ({
    revision: pre.revision, id: 'work', displayName: 'Work', workspace: path.join(ctx.home, 'superagent-workspace', 'work'),
    role: 'colleague', ovToken, identityMode: 'register', runtimeId: 'codex', channelType: 'weixin', channelPayload: {},
  });
  // A request naming the hidden choice anyway is refused before anything is made.
  await assert.rejects(() => creator.startCreateFlow(payload(hosted.ovToken)), (e) => e.status === 400 && e.code === 'ov_register_unsupported');
  await assert.rejects(() => creator.startCreateFlow(payload(byteplus.ovToken)), (e) => e.status === 400 && e.code === 'ov_register_unsupported');
  assert.deepEqual(posts, []);

  // A self-hosted administrator key may still be refused: reported, nothing left behind.
  const own = await creator.checkOv({ mode: 'manual', url: 'https://ov.example', apiKey: 'admin-key', instanceId: 'work' });
  assert.deepEqual(own.identityChoices.map(({ mode }) => mode), ['key', 'register']);
  await assert.rejects(() => creator.startCreateFlow(payload(own.ovToken)),
    (e) => e.status === 502 && e.code === 'ov_register_failed' && /HTTP 403/.test(e.details?.message));
  assert.deepEqual(posts, ['https://ov.example/api/v1/admin/accounts/acct/users']);
  assert.equal(fs.existsSync(path.join(ctx.superagentHome, 'ov', 'work.json')), false);
  assert.equal(fs.readdirSync(ctx.superagentHome).some((f) => f.startsWith('.staging-')), false);

  // Made: the page is told which user, and which file has its key, not the key.
  refused = false;
  let flow = await creator.startCreateFlow(payload(own.ovToken));
  for (let i = 0; i < 50 && !['done', 'failed'].includes(flow.state); i += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    flow = await creator.readFlow(flow.id);
  }
  const made = JSON.parse(fs.readFileSync(path.join(ctx.superagentHome, 'ov', 'work.json'), 'utf8'));
  assert.equal(made.api_key, 'made-key');
  assert.deepEqual(flow.result.memoryUser, { user: made.user, file: '~/.ov-superagent/ov/work.json' });
  assert.doesNotMatch(JSON.stringify(flow), /made-key|admin-key/);
});

test('a new instance on the OpenViking user of another one shares its soul or gets its own, as in the terminal setup', async (t) => {
  const soulThere = `${rolePresetText('colleague').replaceAll('{{AGENT_NAME}}', 'Vika')}Answer in rhyme.\n`;
  for (const { choice, refused, own, content, listens } of [
    // Shared: the soul that is there is the role, whatever else is asked for.
    { choice: { role: null }, own: false, content: null, listens: 'mention' },
    { choice: { role: 'qa', soulAction: 'replace' }, own: false, content: null, listens: 'mention' },
    { choice: { role: 'qa', ownSoul: true }, own: true, content: rolePresetText('qa'), listens: 'all' },
    { choice: { role: null, ownSoul: true }, own: true, content: `${rolePresetText('colleague')}Answer in rhyme.\n`, listens: 'mention' },
    // Not written: it goes on with the one that is there, whatever was picked.
    { choice: { role: 'qa', ownSoul: true }, refused: true, own: false, content: rolePresetText('qa'), listens: 'mention' },
  ]) {
    const ctx = makeTempEnv(t);
    const { ovConfig } = writeTestManifest(ctx);
    const connection = { url: 'https://ov.example', api_key: 'owner-key', user: 'amy' };
    fs.writeFileSync(ovConfig, JSON.stringify(connection));
    const jobs = createFakeJobs();
    const written = [];
    const creator = createInstanceCreator({
      env: ctx.env,
      jobs,
      channelFlows: createChannelFlows({ env: ctx.env, jobs, drivers: { async bindWeixin() { return {}; } } }),
      allocate: async () => 19963,
      fetchImpl: offline,
      detect: {
        runtimes: async () => [{ id: 'codex', label: 'Codex', model: 'codex', available: true, builtIn: false, note: 'ready' }],
        discoverOV: async () => [],
        openViking: async () => ({ usable: true, url: connection.url, authMode: 'api_key', version: '0.6.0', user: 'amy', account: 'default' }),
      },
      soulTools: {
        read: async () => soulThere,
        write: async ({ uri, content: text }) => { written.push([uri, text]); if (refused) throw new Error('HTTP 503'); },
      },
    });
    const pre = await creator.preflight({ writable: true });
    const ov = await creator.checkOv({ mode: 'manual', url: connection.url, apiKey: 'owner-key', instanceId: 'work' });
    assert.deepEqual(ov.identityChoices, [{ mode: 'key', user: 'amy', sharedWith: 'Vika' }]);
    let flow = await creator.startCreateFlow({
      revision: pre.revision, id: 'work', displayName: 'Work', workspace: path.join(ctx.home, 'superagent-workspace', 'work'),
      soulAction: 'keep', ...choice, ovToken: ov.ovToken, identityMode: 'key', runtimeId: 'codex', channelType: 'weixin', channelPayload: {},
    });
    for (let i = 0; i < 50 && !['done', 'failed'].includes(flow.state); i += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      flow = await creator.readFlow(flow.id);
    }
    assert.equal(flow.state, 'done');
    const uri = 'viking://~/SOUL-work.md';
    assert.deepEqual(written, content ? [[uri, content]] : [], 'nothing is written over the first one’s');
    const [, agent] = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8')).agents;
    assert.equal(agent.soulUri, own ? uri : OV_SOUL_URI);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agent.dataDir, 'listen.json'), 'utf8')), { '*': listens });
    assert.equal(JSON.parse(fs.readFileSync(path.join(agent.dataDir, 'onboarding.json'), 'utf8')).role, own && choice.role ? choice.role : 'colleague');
  }
});

test('a new instance made through Feishu/Lark keeps what was agreed to, and goes by the name its page was confirmed with', async (t) => {
  for (const { consent, soul = '', appName, named, agent: kept } of [
    { consent: 'agree', appName: 'Ada', named: 'Ada', agent: { capabilities: ['ownerMessages', 'ownerDocs', 'ownerCalendar'] } },
    // It keeps the soul that is there, which makes it a Q&A assistant whatever role is asked for.
    { consent: 'agree', soul: rolePresetText('qa'), appName: 'Ada', named: 'Ada', agent: { capabilities: ['ownerDocs', 'ownerCalendar'] } },
    { consent: 'decline', appName: null, named: 'Work', agent: { capabilities: [], larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_1' } },
  ]) {
    const ctx = makeTempEnv(t);
    const jobs = createFakeJobs();
    const asked = [];
    const creator = createInstanceCreator({
      env: ctx.env,
      jobs,
      channelFlows: createChannelFlows({ env: ctx.env, jobs, drivers: {
        async bindLark({ input, profile }) {
          asked.push([input.access, input.privacyConsent.capabilities]);
          return { profile, ownerOpenId: 'ou_1', appId: 'cli_a1b2c3', brand: 'lark', appName };
        },
      } }),
      allocate: async () => 19964,
      fetchImpl: offline,
      detect: {
        runtimes: async () => [{ id: 'codex', label: 'Codex', model: 'codex', available: true, builtIn: false, note: 'ready' }],
        discoverOV: async () => [],
        openViking: async () => ({ usable: true, url: 'http://127.0.0.1:1933', authMode: 'none', version: '0.6.0' }),
      },
      soulTools: { read: async () => soul, write: async () => {} },
    });
    const pre = await creator.preflight({ writable: true });
    const ov = await creator.checkOv({ mode: 'manual', url: 'http://127.0.0.1:1933', instanceId: 'work' });
    const body = { revision: pre.revision, id: 'work', displayName: 'Work', workspace: path.join(ctx.home, 'superagent-workspace', 'work'),
      role: 'colleague', ovToken: ov.ovToken, runtimeId: 'codex', channelType: 'lark' };
    await assert.rejects(() => creator.startCreateFlow({ ...body, channelPayload: { source: 'create' } }),
      (e) => e.details?.fieldErrors?.consent === 'privacy_consent_required');
    assert.deepEqual(asked, [], 'no page opens before it is answered');
    let flow = await creator.startCreateFlow({ ...body, channelPayload: { source: 'create', consent } });
    for (let i = 0; i < 50 && !['done', 'failed'].includes(flow.state); i += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      flow = await creator.readFlow(flow.id);
    }
    assert.deepEqual([flow.state, flow.result.displayName], ['done', named]);
    const [agent] = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8')).agents;
    assert.deepEqual([agent.displayName, agent.profile, agent.larkMessageAccess, agent.larkOwnerOpenId],
      [named, 'superagent-work', kept.larkMessageAccess, kept.larkOwnerOpenId]);
    assert.deepEqual([agent.privacyConsent.version, agent.privacyConsent.capabilities], [PRIVACY_CONSENT_VERSION, kept.capabilities]);
    assert.deepEqual(asked, [[kept.larkMessageAccess ?? 'owner', kept.capabilities]], 'the app asks for that much');
  }
});

test('a new instance left with a Q&A assistant’s soul does not read its owner’s chats and mail, whatever it was made for', async (t) => {
  for (const { refused, capabilities } of [
    { refused: false, capabilities: ['ownerMessages', 'ownerDocs', 'ownerCalendar'] },
    { refused: true, capabilities: ['ownerDocs', 'ownerCalendar'] },
  ]) {
    const ctx = makeTempEnv(t);
    const { ovConfig } = writeTestManifest(ctx);
    const connection = { url: 'https://ov.example', api_key: 'owner-key', user: 'amy' };
    fs.writeFileSync(ovConfig, JSON.stringify(connection));
    const jobs = createFakeJobs();
    const creator = createInstanceCreator({
      env: ctx.env,
      jobs,
      channelFlows: createChannelFlows({ env: ctx.env, jobs, drivers: { bindLark: async ({ profile }) => ({ profile, ownerOpenId: 'ou_1', appId: 'cli_a1b2c3', brand: 'feishu', appName: null }) } }),
      allocate: async () => 19965,
      fetchImpl: offline,
      detect: {
        runtimes: async () => [{ id: 'codex', label: 'Codex', model: 'codex', available: true, builtIn: false, note: 'ready' }],
        discoverOV: async () => [],
        openViking: async () => ({ usable: true, url: connection.url, authMode: 'api_key', version: '0.6.0', user: 'amy', account: 'default' }),
      },
      soulTools: { read: async () => rolePresetText('qa'), write: async () => { if (refused) throw new Error('HTTP 503'); } },
    });
    const pre = await creator.preflight({ writable: true });
    const { ovToken } = await creator.checkOv({ mode: 'manual', url: connection.url, apiKey: 'owner-key', instanceId: 'work' });
    let flow = await creator.startCreateFlow({ revision: pre.revision, id: 'work', displayName: 'Work', workspace: path.join(ctx.home, 'superagent-workspace', 'work'),
      role: 'colleague', ownSoul: true, ovToken, identityMode: 'key', runtimeId: 'codex', channelType: 'lark', channelPayload: { source: 'create', consent: 'agree' } });
    for (let i = 0; i < 50 && !['done', 'failed'].includes(flow.state); i += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      flow = await creator.readFlow(flow.id);
    }
    assert.equal(flow.state, 'done');
    const agent = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8')).agents.find(({ id }) => id === 'work');
    assert.deepEqual([agent.soulUri === OV_SOUL_URI, agent.privacyConsent.capabilities], [refused, capabilities]);
  }
});

test('concurrent manual Lark bindings cannot bypass busy check or orphan the active flow', async (t) => {
  const ctx = makeTempEnv(t);
  writeTestManifest(ctx);
  // Make primary use weixin so lark is available to add.
  const m = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
  m.agents[0].channel = 'weixin';
  m.agents[0].connectors = ['weixin'];
  delete m.agents[0].profile;
  fs.writeFileSync(ctx.configPath, `${JSON.stringify(m, null, 2)}\n`);

  const jobs = createFakeJobs();
  const verifyGate = Promise.withResolvers();
  let verifyCalls = 0;

  const channelFlows = createChannelFlows({
    env: ctx.env,
    fetchImpl: offline,
    jobs,
    drivers: {
      async verifyLarkManualApp() {
        verifyCalls += 1;
        await verifyGate.promise;
        return { token: 'tok', inspected: null };
      },
      async bindLark({ signal }) {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
        return { profile: 'superagent-primary', ownerOpenId: 'ou_1' };
      },
    },
  });

  const apiKey = 'lark-race-key';
  const srv = await createConsoleServer({ env: ctx.env, host: '127.0.0.1', port: 0, apiKey, channelFlows, jobs });
  t.after(() => srv.close());
  const client = createConsoleClient({ baseUrl: srv.url.replace(/\/$/, ''), apiKey });
  const inst = client.instance('primary');
  const catalog = await inst.channelCatalog();

  const larkBody = {
    revision: catalog.revision,
    channelType: 'lark',
    payload: {
      source: 'manual',
      appId: 'cli_a1b2c3d4',
      appSecret: 'secret-1',
      brand: 'feishu',
      consent: 'agree',
    },
  };

  // Start request 1, which pauses inside verifyLarkManualApp.
  const req1 = inst.startChannelFlow(larkBody);
  for (let i = 0; i < 30 && verifyCalls < 1; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(verifyCalls, 1);

  // While request 1 is verifying, request 2 and setup.start must BOTH be rejected with 409 busy.
  await assert.rejects(() => inst.startChannelFlow(larkBody), (e) => e.status === 409 && e.code === 'busy');
  await assert.rejects(() => client.setup.start('zh'), (e) => e.status === 409 && e.code === 'busy');
  assert.equal(verifyCalls, 1);

  // Release request 1: its flow becomes active, readable, and cancellable (never orphaned).
  verifyGate.resolve();
  const flow1 = await req1;
  assert.equal(flow1.state, 'running');
  const read1 = await inst.readChannelFlow(flow1.id);
  assert.equal(read1.id, flow1.id);

  await inst.cancelChannelFlow(flow1.id);
  let snap = flow1;
  for (let i = 0; i < 30 && snap.state !== 'cancelled'; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
    snap = await inst.readChannelFlow(flow1.id);
  }
  assert.equal(snap.state, 'cancelled');
});
