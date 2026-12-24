// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { supportsFileModes } from '../../daemon/src/platform/index.mjs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GoBack, Prompter } from '../src/prompt.mjs';
import { OWNER_MESSAGE_SCOPES, connectLark, expandHome, larkMessageListener, larkScopes, offerAutostart, registerApp, setupCommand } from '../src/setup.mjs';
import { superagentCommand } from '../src/manifest.mjs';
import { stripAnsi } from '../src/ui.mjs';
import { connectTelegram } from '../src/telegram.mjs';
import { TelegramState } from '../../daemon/src/telegram/state.mjs';
import { configureOpenViking } from '../src/ov-setup.mjs';
import { detectOpenViking, savedOVConfigPath } from '../src/ov.mjs';
import { updateManifest } from '../../daemon/src/deployment-manifest.mjs';
import { LEGACY_OV_SOUL_URI, OV_SOUL_URI, rolePresetText } from '../../daemon/src/conversation-policy.mjs';
import { capabilities } from '../../daemon/src/capabilities.mjs';
import { Store } from '../../daemon/src/store.mjs';
import { OVConnection, readOVConfig } from '../../daemon/src/ov-connection.mjs';
import { OV_SWITCH_FILE } from '../../daemon/src/ov-session-context.mjs';
import { ONBOARDING_SEED_FILE } from '../../daemon/src/onboarding.mjs';
import { PRIVACY_CONSENT_VERSION, askPrivacyConsent } from '../src/privacy-consent.mjs';

const CONSENT = { version: PRIVACY_CONSENT_VERSION, acceptedAt: '2026-12-01T00:00:00.000Z', capabilities: ['ownerDocs', 'ownerCalendar'] };

const RUNTIMES = [
  { id: 'codex', label: 'Codex', model: 'codex:', bin: '/opt/codex/bin/codex', binEnv: 'CODEX_BIN', available: true, note: '已登录' },
  { id: 'claude', label: 'Claude Code', model: 'claude:', bin: null, binEnv: 'CLAUDE_BIN', available: false, note: '未安装' },
  { id: 'pi', label: 'Pi', builtIn: true, model: 'pi', bin: null, binEnv: null, available: true, note: 'ok' },
];

test('setup reports autostart success only when the command completes it', async () => {
  const reports = [];
  const prompter = {
    confirm: async () => true,
    success: (text) => reports.push(['success', text]),
    warn: (text) => reports.push(['warn', text]),
  };
  const failed = await offerAutostart({
    prompter, env: {}, homeDir: '/tmp/home', cli: 'ov-superagent',
    control: { autostart: async (args, { output }) => {
      assert.deepEqual(args, ['enable']);
      output.write('run sudo loginctl enable-linger "$USER"');
      return 1;
    } },
  });
  assert.equal(failed, 'failed', 'the caller is told it did not take');
  assert.deepEqual(reports, [['warn', 'run sudo loginctl enable-linger "$USER"\n重试：ov-superagent autostart enable']]);

  reports.length = 0;
  const enabled = await offerAutostart({
    prompter, env: {}, homeDir: '/tmp/home', cli: 'ov-superagent',
    control: { autostart: async () => 0 },
  });
  assert.equal(enabled, 'on');
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], 'success');
});

test('setup uses the shown default when the autostart answer never arrives', async () => {
  const reports = [];
  const calls = [];
  const prompter = {
    confirm: async () => null,
    success: (text) => reports.push(['success', text]),
    info: (text) => reports.push(['info', text]),
    warn: (text) => reports.push(['warn', text]),
  };
  await offerAutostart({
    prompter, env: {}, homeDir: '/tmp/home', cli: 'ov-superagent',
    control: { autostart: async (args) => { calls.push(args); return 0; } },
  });
  assert.deepEqual(calls, [['enable']], 'the default in brackets is what happens');
  assert.deepEqual(reports.map(([kind]) => kind), ['warn', 'success']);
  assert.match(reports[0][1], /没收到回答，按默认处理.*ov-superagent autostart disable/);
});

test('changing an instance also offers autostart when it is off, and the summary says where it stands', async (t) => {
  const h = terminalHarness(t);
  existing(h, {});
  const asked = [];
  h.options.control.autostart = async (args, { output }) => {
    asked.push(args);
    output.write('开机自启已开启\n');
    return 0;
  };
  const driving = h.drive([
    // 修改 ASD, then its bot name, then Save (10 rows of settings).
    ['要做什么', DOWN, '\r'],
    ['修改 ASD', '\r'],
    ['机器人名字（已经建好的飞书应用名不会跟着改）', 'X', '\r'],
    ['修改 ASD', DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, '\r'],
    ['开机后自动启动', 'y', '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  assert.deepEqual(asked, [['enable']], 'the question is not only for a new instance');
  assert.equal(h.manifest().agents[0].displayName, 'X');
  assert.deepEqual(h.calls, [['restart', 'asd']]);
  assert.match(h.screen(), /开机自启：开 · 想关：.* autostart disable/, 'the summary reports what setup just did');
});

test('a failed autostart enable is what the summary reports, with the command that retries it', async (t) => {
  const h = terminalHarness(t);
  existing(h, {});
  h.options.control.autostart = async () => 1;
  const driving = h.drive([
    ['要做什么', DOWN, '\r'],
    ['修改 ASD', '\r'],
    ['机器人名字（已经建好的飞书应用名不会跟着改）', 'X', '\r'],
    ['修改 ASD', DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, '\r'],
    ['开机后自动启动', 'y', '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  assert.match(h.screen(), /重试：.* autostart enable/, 'the failure says how to retry');
  assert.match(h.screen(), /开机自启：开失败 · 重试：.* autostart enable/, 'the summary does not claim it is on');
});

function harness(t, answers, { ov = { configPath: null, url: 'http://127.0.0.1:1933', usable: true }, runtimes = RUNTIMES, failStart = false, soulText = '' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-setup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const input = new PassThrough();
  input.end(answers.map((line) => `${line}\n`).join(''));
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  const calls = [];
  // The soul in OpenViking: what it holds, and every read and write of it.
  const souls = [];
  const options = {
    prompter: new Prompter({ input, output }),
    // A Chinese locale settles the language; the English run and the question have tests of their own.
    env: { HOME: home, OV_SUPERAGENT_TEMP_DIR: path.join(home, 'temp'), PATH: '', LARK_CLI_BIN: '/opt/lark/bin/lark-cli', LANG: 'zh_CN.UTF-8' },
    homeDir: home,
    detect: { runtimes: async () => runtimes, openViking: async () => ov },
    // Most tests focus on IM/navigation. The actual OV form is exercised below
    // and in ov-setup.test.mjs, independently of these canned IM answers.
    configureOV: async ({ preferredConfigPath, detect, ...options }) => {
      const detected = await detect({ ...options, configPath: preferredConfigPath });
      return preferredConfigPath ? { ...detected, configPath: preferredConfigPath } : detected;
    },
    soul: {
      read: async (input) => { souls.push(['read', input]); return soulText; },
      write: async (input) => { souls.push(['write', input]); return input.uri; },
    },
    connect: {
      qq: async ({ plan }) => { calls.push(['qq', plan.dataDir]); },
      telegram: async ({ plan }) => { calls.push(['telegram', plan.dataDir]); },
      lark: async ({ plan, profile }) => { calls.push(['lark', plan.id, profile]); return { profile, ownerOpenId: 'ou_owner' }; },
      weixin: async ({ plan }) => { calls.push(['weixin', plan.dataDir]); },
      email: async () => {
        calls.push(['email']);
        return { address: 'alice.example@gmail.com', password: 'p', imap: { host: 'imap.gmail.com', port: 993 }, smtp: { host: 'smtp.gmail.com', port: 465 } };
      },
      greet: async (message) => { calls.push(['greet', message.userId, message.text]); },
    },
    control: {
      start: async (target) => { calls.push(['start', target]); if (failStart) throw new Error('pm2 is not installed'); },
      restart: async (target) => { calls.push(['restart', target]); },
      remove: async (targets) => { calls.push(['remove', targets]); },
    },
    // On a terminal setup waits for the owner's message; here it has arrived.
    listen: async ({ port }) => { calls.push(['listen', port]); return { wait: async () => true }; },
    allocate: async () => 3738,
    // The privacy consent has tests of its own (privacy-consent.test.mjs);
    // here the owner agrees to what was there, or to CONSENT.
    consent: async (prompter, { current }) => current ?? CONSENT,
  };
  return { home, options, calls, souls, written: () => written, manifest: () => JSON.parse(fs.readFileSync(path.join(home, '.ov-superagent', 'config.json'), 'utf8')) };
}

test('a new AI colleague on Feishu that may read chats as the owner opens with the onboarding question', async (t) => {
  const h = harness(t, ['OpenViking SuperAgent', '', '', '1', '1', '', '', 'y']);
  const asked = [];
  h.options.consent = async (prompter, options) => {
    asked.push(options.role);
    return { ...CONSENT, capabilities: ['ownerMessages', 'ownerDocs', 'ownerCalendar'] };
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(asked, ['colleague'], 'the consent starts from the role\'s defaults');
  assert.equal(h.manifest().agents[0].scheduler, 'workers');
  const [, , hello] = h.calls.find(([kind]) => kind === 'greet');
  assert.equal(hello, '你好，我是 OpenViking SuperAgent，你的 AI 搭档 👋 要不要我花上几分钟看看你最近在做什么？');
  assert.match(h.written(), /飞书：它在私聊里问你要不要先看看你最近在做什么，回它就行/);
  // The daemon's first start goes by the role now in the soul (onboarding.mjs).
  const seed = path.join(h.manifest().agents[0].dataDir, ONBOARDING_SEED_FILE);
  assert.equal(JSON.parse(fs.readFileSync(seed, 'utf8')).role, 'colleague');
  // Without reads as the owner, it offers to show how it works.
  const plain = harness(t, ['OpenViking SuperAgent', '', '', '1', '1', '', '', 'y']);
  assert.equal(await setupCommand(plain.options), 0);
  assert.match(plain.calls.find(([kind]) => kind === 'greet')[2], /^你好，我是 OpenViking SuperAgent，你的 AI 搭档 👋 我能一边在后台帮你干活，一边接着陪你聊。.*「你先演示一下」/);
  assert.match(plain.written(), /飞书：它在私聊里问你有没有活想交给它，回它就行/);
});

test('a new Q&A assistant on Feishu opens by asking what it answers questions about', async (t) => {
  //                   name                     role:qa
  const h = harness(t, ['OpenViking SuperAgent', '2', '', '1', '1', '', '', 'y']);
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.calls.find(([kind]) => kind === 'greet')[2],
    '你好，我是 OpenViking SuperAgent，你的答疑助手 👋 我主要负责哪个产品或项目的答疑？有相关文档的链接也可以一起发我。');
  assert.match(h.written(), /飞书：它在私聊里问你它负责哪个产品的答疑，回它就行/);
  const seed = path.join(h.manifest().agents[0].dataDir, ONBOARDING_SEED_FILE);
  assert.equal(JSON.parse(fs.readFileSync(seed, 'utf8')).role, 'qa');
  // A soul the owner kept is no role's: onboarding takes it for a colleague's.
  const kept = harness(t, ['OpenViking SuperAgent', '2', '', '1', '1', '', '', 'y', ''], { soulText: 'Hand-written soul.' });
  assert.equal(await setupCommand(kept.options), 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(kept.manifest().agents[0].dataDir, ONBOARDING_SEED_FILE), 'utf8')).role, null);
  assert.match(kept.calls.find(([kind]) => kind === 'greet')[2], /我能一边在后台帮你干活/);
});

test('a startup failure points to the instance logs before retrying start', async (t) => {
  const h = harness(t, ['OpenViking SuperAgent', '', '', '1', '1', '', '', 'y'], { failStart: true });
  assert.equal(await setupCommand(h.options), 1);
  assert.ok(h.written().includes('配置已保存，但启动没有完成'));
  assert.ok(h.written().includes(`${superagentCommand(h.options.env)} logs primary 查看具体错误`));
  assert.ok(h.written().includes(`${superagentCommand(h.options.env)} start`));
});

test('a first setup: Feishu + Weixin, Codex, OpenViking; scans run only after every answer, then it starts', async (t) => {
  const ovSource = path.join(os.tmpdir(), `superagent-ov-source-${process.pid}.conf`);
  fs.writeFileSync(ovSource, JSON.stringify({ url: 'https://ov.example', api_key: 'k' }));
  t.after(() => fs.rmSync(ovSource, { force: true }));
  const ov = { configPath: ovSource, url: 'https://ov.example', usable: true, user: 'amy', authMode: 'api_key', reason: null };
  // The first instance is `primary` without asking.
  //                   name  role  workspace  runtime IMs    channel feishu reads-as-you confirm
  const h = harness(t, ['小V', '',   '',        '1',    '1,2', '2',    '',    '',          'y'], { ov });
  assert.equal(await setupCommand(h.options), 0);

  const manifest = h.manifest();
  assert.equal(manifest.defaultInstance, 'primary');
  // lark-cli comes with the release; only the runtime the user installed is pinned.
  assert.deepEqual(manifest.env, { CODEX_BIN: '/opt/codex/bin/codex' });
  assert.deepEqual(manifest.agents, [{
    id: 'primary',
    displayName: '小V',
    channel: 'weixin',
    connectors: ['lark', 'weixin'],
    profile: 'superagent-primary',
    port: 3738,
    dataDir: path.join(h.home, '.ov-superagent', 'data', 'primary'),
    workspace: path.join(h.home, 'superagent-workspace', 'primary'),
    ovConfig: path.join(h.home, '.ov-superagent', 'ov', 'primary.json'),
    soulUri: OV_SOUL_URI,
    // The first AI colleague on Feishu stores the owner's meeting notes.
    meetingNotes: true,
    // Skills are found where the work looks things up; the push stays off.
    ovSkillRecall: false,
    // A worker's interim results stay with its report unless switched on.
    taskProgress: false,
    // No taskWorkerChoice: setup does not ask it, and the manifest's default
    // (on) lets the owner name a task's worker.
    // A new instance on a runtime workers run on hands longer work to them.
    scheduler: 'workers',
    model: 'codex:',
    privacyConsent: CONSENT,
  }]);
  // Under an API key the key is the instance's identity; the copy names no peer.
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest.agents[0].ovConfig, 'utf8')), { url: 'https://ov.example', api_key: 'k' });
  // The empty soul in OpenViking is seeded with the role, as the instance's own OV user.
  const soul = { configPath: manifest.agents[0].ovConfig, uri: OV_SOUL_URI };
  assert.deepEqual(h.souls, [['read', soul], ['write', { ...soul, content: rolePresetText('colleague').replaceAll('{{AGENT_NAME}}', manifest.agents[0].displayName) }]]);
  assert.match(h.souls[1][1].content, /You are 小V, the owner's AI counterpart/);
  assert.doesNotMatch(h.souls[1][1].content, /<!--\s*\/?soul\b|\{\{[^}]+\}\}/);
  assert.match(h.written(), /角色已写入 viking:\/\/~\/SOUL\.md/);
  assert.match(h.written(), /OpenViking 已就绪，接下来接入 IM（这个实例在 OpenViking 里是用户 amy）/);
  assert.ok(fs.statSync(manifest.agents[0].workspace).isDirectory());
  const dataDir = path.join(h.home, '.ov-superagent', 'data', 'primary');
  // An AI colleague is woken in groups when addressed.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'listen.json'), 'utf8')), { '*': 'mention' });
  assert.deepEqual(h.calls.map((call) => call.slice(0, 2)), [
    ['lark', 'primary'],
    ['weixin', dataDir],
    ['start', 'primary'],
    ...(capabilities.console ? [['start', 'console']] : []),
    ['greet', 'ou_owner'],
  ]);
  assert.match(h.calls.find(([kind]) => kind === 'greet')[2], /\n\n使用 \/help 了解如何使用命令。$/);
  // Feishu gets a hello; Weixin delivers nothing until the owner writes, so the owner is told to.
  assert.match(h.written(), /已就绪。\n  飞书：私聊里它已经跟你打了招呼，直接回它\n  微信：先给它发一句「你好」，在那之前它没法主动找你\n  控制台：http:\/\/127\.0\.0\.1:3737/);
  assert.doesNotMatch(h.written(), /最后一步/, 'said once, in the list of what to do next');
  assert.match(h.written(), /消息渠道\s+飞书、微信，主渠道：微信/);
  assert.match(h.written(), /接下来扫码：飞书 2 次，微信 1 次/);
});

test('without a usable OV, a new instance goes no further than the OV form', async (t) => {
  //                   local default, manual, hosted, file, detect again, exit
  const h = harness(t, ['6']);
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = detectOpenViking;
  h.options.fetchImpl = async () => { throw new Error('offline'); };
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  assert.match(h.written(), /用本机默认地址（不带凭据）\s+http:\/\/127\.0\.0\.1:1933 · OpenViking 服务不可用/);
  assert.doesNotMatch(h.written(), /机器人名字/);
  assert.deepEqual(h.calls, []);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent')), false);
});

test('the real OV form accepts remote credentials before any IM questions or authorization', async (t) => {
  const h = harness(t, ['2', 'https://memory.example:9443', '1', 'private-key', 'team', 'owner', '',
    'OpenViking SuperAgent', '', '', '1', '2', 'y']);
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = detectOpenViking;
  h.options.fetchImpl = async (url, init) => {
    if (!url.startsWith('https://memory.example:9443')) throw new Error('offline');
    assert.equal(init.headers['X-API-Key'], 'private-key');
    return Response.json({ status: 'ok', auth_mode: 'api_key', result: [] });
  };
  assert.equal(await setupCommand(h.options), 0);
  const [agent] = h.manifest().agents;
  // The key decides the identity; the instance copy names no peer.
  assert.deepEqual(JSON.parse(fs.readFileSync(agent.ovConfig, 'utf8')), {
    url: 'https://memory.example:9443', api_key: 'private-key', account: 'team', user: 'owner',
  });
  assert.ok(h.written().indexOf('OpenViking 连接已验证') < h.written().indexOf('接入哪些 IM'));
  assert.doesNotMatch(h.written(), /private-key/);
  // Typed once: the next instance is offered it.
  assert.deepEqual(JSON.parse(fs.readFileSync(savedOVConfigPath(h.home), 'utf8')), {
    url: 'https://memory.example:9443', api_key: 'private-key', account: 'team', user: 'owner',
  });
});

test('editing the OV connection drops the old peer and keeps the old file; Save applies it and Discard removes the pending copy', async (t) => {
  for (const save of [true, false]) {
    const h = harness(t, ['2', '9', '3', 'https://memory.example:9443', '1', 'new-key', '', '', '', save ? '11' : '12']);
    const before = existing(h, { ovAutoRecall: true });
    fs.mkdirSync(path.dirname(before.ovConfig), { recursive: true });
    const original = JSON.stringify({ url: 'https://old.example', api_key: 'old-key', actor_peer_id: 'original-actor' });
    fs.writeFileSync(before.ovConfig, original);
    h.options.configureOV = configureOpenViking;
    h.options.detect.openViking = detectOpenViking;
    h.options.fetchImpl = async (url) => {
      if (url.startsWith('http://127.0.0.1:1933')) throw new Error('offline');
      return Response.json({ status: 'ok', auth_mode: 'api_key', result: [] });
    };
    await setupCommand(h.options);
    assert.ok(h.written().indexOf('9) OpenViking') < h.written().indexOf('选择 OpenViking 连接'));
    assert.match(h.written(), /OpenViking\s+.*（已改）/);
    assert.equal(fs.readFileSync(before.ovConfig, 'utf8'), original);
    if (save) {
      const [after] = h.manifest().agents;
      assert.notEqual(after.ovConfig, before.ovConfig);
      const config = JSON.parse(fs.readFileSync(after.ovConfig, 'utf8'));
      assert.equal(config.actor_peer_id, undefined);
      assert.equal(config.url, 'https://memory.example:9443');
      assert.equal(config.api_key, 'new-key');
      assert.equal(after.ovAutoRecall, true);
      assert.deepEqual(h.calls, [['restart', 'asd']]);
      assert.equal(JSON.parse(fs.readFileSync(savedOVConfigPath(h.home), 'utf8')).url, 'https://memory.example:9443');
    } else {
      assert.deepEqual(h.manifest().agents, [before]);
      assert.deepEqual(fs.readdirSync(path.dirname(before.ovConfig)), ['asd.json']);
      assert.deepEqual(h.calls, []);
      assert.equal(fs.existsSync(savedOVConfigPath(h.home)), false);
    }
    assert.doesNotMatch(h.written(), /old-key|new-key/);
  }
});

test('moving an instance to another OpenViking asks whether the conversation so far goes along, and leaves the answer for the daemon', async (t) => {
  for (const [answer, history] of [['', 'from-now'], ['2', 'all']]) {
    const h = harness(t, ['2', '9', '3', 'https://memory.example:9443', '1', 'new-key', '', '', '', answer, '11']);
    const before = existing(h);
    fs.mkdirSync(path.dirname(before.ovConfig), { recursive: true });
    fs.writeFileSync(before.ovConfig, JSON.stringify({ url: 'https://old.example', api_key: 'old-key' }));
    // The instance has talked, bound to the old OpenViking.
    fs.mkdirSync(before.dataDir, { recursive: true });
    const store = new Store(path.join(before.dataDir, 'superagent.sqlite3'), { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });
    store.initializeCognition('codex', 'token');
    store.appendCognitionJournal({ kind: 'inbound', actor: 'ou_user', chatId: 'oc-chat', messageId: 'om-1', text: 'earlier question' });
    store.appendCognitionJournal({ kind: 'outbound', actor: 'me', chatId: 'oc-chat', text: 'earlier answer' });
    store.db.prepare("INSERT INTO meta(key,value) VALUES ('ov_session_identity',?)").run(JSON.stringify({ identity: 'old-identity', firstEpoch: 1 }));
    store.close();
    h.options.configureOV = configureOpenViking;
    h.options.detect.openViking = detectOpenViking;
    h.options.fetchImpl = async (url) => {
      if (url.startsWith('http://127.0.0.1:1933')) throw new Error('offline');
      return Response.json({ status: 'ok', auth_mode: 'api_key', result: [] });
    };
    assert.equal(await setupCommand(h.options), 0);
    assert.match(h.written(), /换到另一个 OpenViking 了，旧对话要不要也补进去？/);
    assert.match(h.written(), /只从现在开始同步（推荐）/);
    assert.match(h.written(), /把 2 条旧对话也补进去/);
    const [after] = h.manifest().agents;
    assert.notEqual(after.ovConfig, before.ovConfig);
    const left = JSON.parse(fs.readFileSync(path.join(before.dataDir, OV_SWITCH_FILE), 'utf8'));
    const { namespace } = await new OVConnection(readOVConfig(after.ovConfig), { fetch: h.options.fetchImpl }).identity();
    assert.deepEqual([left.identity, left.history], [namespace, history]);
    assert.deepEqual(h.calls, [['restart', 'asd']]);
  }
});

test('adding an instance offers shared OV connections only and makes it a Trusted user of its own', async (t) => {
  const h = harness(t, ['1', '1', 'fresh', 'Fresh', '', '', '1', '2', 'y']);
  const before = existing(h);
  fs.mkdirSync(path.dirname(before.ovConfig), { recursive: true });
  const original = JSON.stringify({ url: 'https://other-instance.example', actor_peer_id: 'other-actor' });
  fs.writeFileSync(before.ovConfig, original);
  fs.mkdirSync(path.join(h.home, '.openviking'));
  const sharedPath = path.join(h.home, '.openviking', 'ovcli.conf');
  const shared = { url: 'http://127.0.0.1:1933', account: 'team', user: 'owner', actor_peer_id: 'cli-actor' };
  fs.writeFileSync(sharedPath, JSON.stringify(shared));
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = detectOpenViking;
  h.options.allocate = async () => 3739;
  const checked = [];
  h.options.fetchImpl = async (url, init) => {
    checked.push({ url, headers: init.headers });
    const valid = url.startsWith(shared.url) && init.headers['X-OpenViking-Account'] === 'team'
      && ['owner', 'owner.fresh'].includes(init.headers['X-OpenViking-User']);
    return Response.json({ status: valid ? 'ok' : 'error', auth_mode: 'trusted', result: [] }, { status: valid ? 200 : 400 });
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.ok(checked.every(({ url, headers }) => url.startsWith(shared.url) && headers['X-OpenViking-Account'] === 'team'));
  // The connection is checked as the owner, the instance as its own user.
  assert.ok(checked.some(({ headers }) => headers['X-OpenViking-User'] === 'owner'));
  assert.ok(checked.some(({ headers }) => headers['X-OpenViking-User'] === 'owner.fresh'));
  const [unchanged, fresh] = h.manifest().agents;
  assert.deepEqual(unchanged, before);
  assert.equal(fresh.id, 'fresh');
  assert.notEqual(fresh.ovConfig, sharedPath);
  assert.notEqual(fresh.ovConfig, before.ovConfig);
  assert.deepEqual(JSON.parse(fs.readFileSync(fresh.ovConfig, 'utf8')), { url: shared.url, account: 'team', user: 'owner.fresh' });
  assert.equal(fs.readFileSync(before.ovConfig, 'utf8'), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(sharedPath, 'utf8')), shared);
  assert.equal(fs.existsSync(savedOVConfigPath(h.home)), false, 'ovcli.conf is found anyway; no copy to go stale');
  assert.doesNotMatch(h.written(), /实例 asd:|本机默认地址|other-instance\.example|HTTP 400/);
});

test('setup prepares and checks the instance OV identity before IM selection, email credentials or scans', async (t) => {
  //                   name role ws  runtime IMs        channel feishu reads-as-you another-mailbox confirm
  const h = harness(t, ['', '',  '', '1',    '1,2,3,4', '1',    '',    '',          'n',            'y']);
  const checked = [];
  h.options.detect.openViking = async ({ configPath }) => {
    if (configPath) {
      assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).user, 'primary');
      checked.push(configPath);
    }
    return { configPath: null, url: 'http://127.0.0.1:1933', usable: true };
  };
  for (const kind of ['email', 'lark', 'weixin', 'telegram']) {
    const connect = h.options.connect[kind];
    h.options.connect[kind] = async (...args) => {
      assert.ok(checked.length >= 2, `${kind} must follow the instance check and a fresh pre-authorization check`);
      assert.ok(fs.existsSync(checked[0]), 'the verified config already exists during IM setup');
      return connect(...args);
    };
  }
  await setupCommand(h.options);
  const output = h.written();
  assert.ok(output.indexOf('OpenViking 已就绪，接下来接入 IM') < output.indexOf('接入哪些 IM'));
  assert.ok(checked.every((file) => file === h.manifest().agents[0].ovConfig));
  assert.deepEqual(h.calls.filter(([kind]) => ['email', 'lark', 'weixin', 'telegram'].includes(kind)).map(([kind]) => kind),
    ['email', 'lark', 'weixin', 'telegram']);
});

test('cancelling setup after an administrator key created the instance its user deletes that user again', async (t) => {
  const ov = { configPath: null, url: 'https://ov.example', usable: true, authMode: 'api_key', role: 'admin', account: 'team', user: 'boss',
    identity: { mode: 'register' }, config: { url: 'https://ov.example', api_key: 'admin-key' } };
  // Stops at the IM question, after the instance's OV config was prepared.
  const h = harness(t, ['', '', '', '1'], { ov });
  const calls = [];
  h.options.fetchImpl = async (url, init) => {
    calls.push([init.method ?? 'GET', url.replace('https://ov.example', ''), init.headers['X-API-Key']]);
    if (init.method === 'DELETE') return Response.json({ status: 'ok', result: { status: 'deleting', task_id: 't1' } }, { status: 202 });
    if (url.endsWith('/api/v1/tasks/t1')) return Response.json({ status: 'ok', result: { status: 'completed' } });
    return Response.json({ status: 'ok', result: { user_id: 'boss.primary', user_key: 'user-key' } });
  };
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  assert.deepEqual(calls, [
    ['POST', '/api/v1/admin/accounts/team/users', 'admin-key'],
    ['DELETE', '/api/v1/admin/accounts/team/users/boss.primary', 'admin-key'],
    ['GET', '/api/v1/tasks/t1', 'admin-key'],
  ]);
  assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), [], 'the pending config with its key is gone too');
  assert.doesNotMatch(h.written(), /admin-key|user-key/);
});

test('a user OV refuses to create sends a new instance back to the connections instead of ending setup', async (t) => {
  const admin = { configPath: null, url: 'https://ov.example', usable: true, authMode: 'api_key', role: 'admin', account: 'team', user: 'boss',
    identity: { mode: 'register' }, config: { url: 'https://ov.example', api_key: 'admin-key' } };
  const own = { configPath: null, url: 'https://ov.example', usable: true, authMode: 'api_key', user: 'helper',
    identity: { mode: 'key' }, config: { url: 'https://ov.example', api_key: 'helper-key', user: 'helper' } };
  // Stops at the IM question, after the instance's OV config was prepared.
  const h = harness(t, ['', '', '', '1'], { ov: admin });
  const asked = [];
  h.options.configureOV = async ({ instanceId }) => {
    asked.push(instanceId ?? null);
    return asked.length === 1 ? admin : own;
  };
  const calls = [];
  h.options.fetchImpl = async (url, init) => {
    calls.push([init.method ?? 'GET', url.replace('https://ov.example', '')]);
    return Response.json({ status: 'error', message: 'forbidden' }, { status: 403 });
  };
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  assert.deepEqual(calls, [['POST', '/api/v1/admin/accounts/team/users']], 'nothing was created, so nothing is deleted');
  assert.deepEqual(asked, [null, 'primary'], 'the connections are offered again, now under the instance name');
  assert.match(h.written(), /无法在 OpenViking 里创建用户 boss\.primary（HTTP 403）。请换一个连接或 Key。/);
  assert.match(h.written(), /这个实例在 OpenViking 里是用户 helper/);
  assert.match(h.written(), /接入哪些 IM/);
  assert.doesNotMatch(h.written(), /admin-key|helper-key/);
});

test('a user OV refuses to create while editing an instance goes back to the connections, then to the settings', async (t) => {
  const admin = { configPath: null, url: 'https://ov.example', usable: true, authMode: 'api_key', role: 'admin', account: 'team', user: 'boss',
    identity: { mode: 'register' }, config: { url: 'https://ov.example', api_key: 'admin-key' } };
  //                   change  OpenViking  discard
  const h = harness(t, ['2',   '9',        '12']);
  const before = existing(h, {});
  let asked = 0;
  h.options.configureOV = async () => {
    asked += 1;
    if (asked === 1) return admin;
    throw new GoBack();
  };
  h.options.fetchImpl = async () => Response.json({ status: 'error' }, { status: 403 });
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(asked, 2);
  assert.match(h.written(), /无法在 OpenViking 里创建用户 boss\.asd（HTTP 403）。请换一个连接或 Key。/);
  assert.match(h.written(), /已放弃，没有保存任何改动/);
  assert.deepEqual(h.manifest().agents, [before]);
  assert.deepEqual(h.calls, []);
});

test('an unusable generated OV identity fails before IM selection and removes the new config', async (t) => {
  const h = harness(t, ['', '', '', '1']);
  h.options.detect.openViking = async ({ configPath }) => ({
    configPath: null, url: 'http://127.0.0.1:1933', usable: !configPath, reason: 'identity denied',
  });
  await assert.rejects(setupCommand(h.options), /OpenViking.*primary.*identity denied/);
  assert.doesNotMatch(h.written(), /接入哪些 IM/);
  assert.deepEqual(h.calls, []);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
  assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), []);
});

test('an unwritable OV config fails before IM selection without touching existing files', async (t) => {
  const h = harness(t, ['', '', '', '1']);
  fs.mkdirSync(path.join(h.home, '.ov-superagent'), { recursive: true });
  const blocked = path.join(h.home, '.ov-superagent', 'ov');
  fs.writeFileSync(blocked, 'existing file');
  await assert.rejects(setupCommand(h.options), /EEXIST|ENOTDIR/);
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'existing file');
  assert.doesNotMatch(h.written(), /接入哪些 IM/);
  assert.deepEqual(h.calls, []);
});

test('OV going down while answers are collected blocks scans and email credential prompts', async (t) => {
  for (const answers of [['', '', '', '1', '1', '', '', 'y'], ['', '', '', '1', '1,3', '', '']]) {
    const h = harness(t, answers);
    let checks = 0;
    h.options.detect.openViking = async () => ({
      configPath: null, url: 'http://127.0.0.1:1933', usable: ++checks <= 2, reason: 'went offline',
    });
    await assert.rejects(setupCommand(h.options), /OpenViking.*went offline/);
    assert.deepEqual(h.calls, []);
    assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
    assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), []);
  }
});

test('editing ordinary settings never probes OV or opens its form and preserves the identity and recall setting', async (t) => {
  const h = harness(t, ['2', '1', 'Renamed', '11']);
  const before = existing(h, { ovAutoRecall: true });
  const checked = [];
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = async ({ configPath }) => {
    checked.push(configPath);
    return { usable: false, reason: 'offline' };
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(checked, []);
  assert.doesNotMatch(h.written(), /选择 OpenViking 连接|OpenViking 暂不可用/);
  assert.deepEqual(h.manifest().agents, [{ ...before, displayName: 'Renamed' }]);
});

test('returning from OV configuration keeps other unsaved settings and the original OV config', async (t) => {
  const h = harness(t, ['2', '1', 'Renamed', '9', '7', '11']);
  const before = existing(h);
  fs.mkdirSync(path.dirname(before.ovConfig), { recursive: true });
  const original = JSON.stringify({ url: 'https://old.example', actor_peer_id: 'original-actor' });
  fs.writeFileSync(before.ovConfig, original);
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = detectOpenViking;
  h.options.fetchImpl = async () => { throw new Error('offline'); };
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /返回实例设置/);
  assert.deepEqual(h.manifest().agents, [{ ...before, displayName: 'Renamed' }]);
  assert.equal(fs.readFileSync(before.ovConfig, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(before.ovConfig)), ['asd.json']);
  assert.deepEqual(h.calls, [['restart', 'asd']]);
});

test('reopening OV edits the pending connection under the instance identity, and discarding removes every temporary config', async (t) => {
  const h = harness(t, ['2', '9', '9', '12']);
  const before = existing(h);
  fs.mkdirSync(path.dirname(before.ovConfig), { recursive: true });
  const original = JSON.stringify({ url: 'https://old.example', actor_peer_id: 'original-actor' });
  fs.writeFileSync(before.ovConfig, original);
  let previous = before.ovConfig;
  let edits = 0;
  h.options.configureOV = async ({ preferredConfigPath, canGoBack }) => {
    assert.equal(canGoBack, true);
    if (edits) {
      assert.notEqual(preferredConfigPath, previous);
      assert.deepEqual(JSON.parse(fs.readFileSync(preferredConfigPath)), { url: 'https://edit-1.example', user: 'asd' });
    }
    previous = preferredConfigPath;
    return { usable: true, config: { url: `https://edit-${++edits}.example`, actor_peer_id: 'foreign-actor' } };
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(edits, 2);
  assert.equal(fs.readFileSync(before.ovConfig, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(before.ovConfig)), ['asd.json']);
  assert.deepEqual(h.manifest().agents, [before]);
});

test('Telegram-only setup binds a private Start challenge and saves no token in the manifest', async (t) => {
  const token = '123456:abcdefghijklmnopqrstuvwxyz_TEST';
  const h = harness(t, ['TG Agent', '', '', '3', '4', 'y', token]);
  h.options.connect.telegram = connectTelegram;
  h.options.fetchImpl = async (url, init) => {
    const method = url.split('/').at(-1);
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 123456, is_bot: true, username: 'superagent_test_bot' } });
    if (method === 'getWebhookInfo') return Response.json({ ok: true, result: { url: '' } });
    assert.equal(method, 'getUpdates');
    const nonce = h.written().match(/https:\/\/t\.me\/superagent_test_bot\?start=([A-Za-z0-9_-]+)/)[1];
    return Response.json({ ok: true, result: [{ update_id: 1, message: { message_id: 1,
      date: Math.floor(Date.now() / 1000), from: { id: 99, is_bot: false }, chat: { id: 99, type: 'private' }, text: `/start ${nonce}` } }] });
  };
  assert.equal(await setupCommand(h.options), 0);
  const agent = h.manifest().agents[0];
  assert.equal(agent.channel, 'telegram');
  assert.deepEqual(agent.connectors, ['telegram']);
  assert.equal(agent.profile, undefined);
  assert.doesNotMatch(JSON.stringify(h.manifest()), /abcdefghijklmnopqrstuvwxyz/);
  const state = new TelegramState(agent.dataDir);
  try { assert.equal(state.account().ownerId, '99'); } finally { state.close(); }
  assert.match(h.written(), /Telegram Bot token \+ Start 绑定/);
  assert.doesNotMatch(h.written(), /Telegram undefined|abcdefghijklmnopqrstuvwxyz/);
});

test('QQ-only setup needs no Lark profile, selects QQ as primary and binds before saving', async (t) => {
  const h = harness(t, ['QQ Agent', '', '', '3', '6', 'y']);
  h.options.connect.qq = async ({ plan }) => {
    assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
    h.calls.push(['qq', plan.dataDir]);
  };
  assert.equal(await setupCommand(h.options), 0);
  const agent = h.manifest().agents[0];
  assert.equal(agent.channel, 'qq'); assert.deepEqual(agent.connectors, ['qq']);
  assert.equal(agent.profile, undefined);
  assert.equal(h.calls[0][0], 'qq');
  assert.match(h.written(), /QQ AppID \/ AppSecret \+ 私聊验证码绑定/);
  assert.doesNotMatch(h.written(), /undefined 次/);
});

test('adding QQ to an existing instance binds only QQ and can choose it as primary', async (t) => {
  const h = harness(t, ['2', '5', '1,6', '7', '2', '11']);
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'qq'], channel: 'qq' }]);
  assert.deepEqual(h.calls, [['qq', before.dataDir], ['restart', 'asd']]);
  assert.match(h.written(), /接入QQ（需要 AppID \/ AppSecret 和私聊验证码）/);
});

test('adding Telegram to an existing instance verifies only the new IM and can change the primary', async (t) => {
  const h = harness(t, ['2', '5', '1,4', '7', '2', '11']);
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'telegram'], channel: 'telegram' }]);
  assert.deepEqual(h.calls, [['telegram', before.dataDir], ['restart', 'asd']]);
  assert.match(h.written(), /接入Telegram（需要 Bot token 和 Start 绑定）/);
  assert.match(h.written(), /接下来接入：Telegram Bot token \+ Start 绑定/);
  assert.doesNotMatch(h.written(), /undefined 次|接下来扫码/);
});

test('adding Slack to an existing instance pastes tokens for the new IM only and can make it primary', async (t) => {
  const h = harness(t, ['2', '5', '1,5', '7', '2', '11']);
  const before = existing(h, {});
  h.options.connect.slack = async ({ plan }) => { h.calls.push(['slack', plan.dataDir]); };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'slack'], channel: 'slack' }]);
  assert.deepEqual(h.calls, [['slack', before.dataDir], ['restart', 'asd']]);
  assert.match(h.written(), /接入Slack（需要新建或选已有 App、两个 token 和私聊口令绑定）/);
  assert.match(h.written(), /接下来接入：Slack 新建或选已有 App \+ 两个 token \+ 私聊口令绑定/);
  assert.match(h.written(), /\/invite/);
});

test('adding OneBot to an existing instance connects only it, next to nothing else, and can make it primary', async (t) => {
  const h = harness(t, ['2', '5', '1,7', '7', '2', '11']);
  const before = existing(h, {});
  h.options.connect.onebot = async ({ plan, canGoBack }) => { h.calls.push(['onebot', plan.dataDir, canGoBack]); };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'onebot'], channel: 'onebot' }]);
  assert.deepEqual(h.calls, [['onebot', before.dataDir, false], ['restart', 'asd']]);
  assert.match(h.written(), /接入QQ（OneBot）（需要 WebSocket 地址、access token 和私聊口令）/);
  assert.match(h.written(), /接下来接入：QQ（OneBot） WebSocket 地址 \+ access token \+ 私聊口令绑定/);
  assert.match(h.written(), /主渠道：飞书 → QQ（OneBot）/);
  assert.match(h.written(), /它会跟进所在的每个群，在 ~[\\/]\.ov-superagent[\\/]data[\\/]asd[\\/]onebot[\\/]config\.json 里可以把群改成 "off"/);
});

test('adding DingTalk requires an owner-capable primary and connects only the new group bot', async (t) => {
  const h = harness(t, ['2', '5', '8', '1,8', '11']);
  const before = existing(h, {});
  h.options.connect.dingtalk = async ({ plan }) => { h.calls.push(['dingtalk', plan.dataDir]); };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'dingtalk'], channel: 'lark' }]);
  assert.deepEqual(h.calls, [['dingtalk', before.dataDir], ['restart', 'asd']]);
  assert.match(h.written(), /钉钉群机器人需要另选一个支持 owner 私聊的主渠道/);
  assert.match(h.written(), /接下来接入：钉钉 AppKey \+ AppSecret/);
});

test('setup detects a primary command that changed the manifest while it was connecting an IM', async (t) => {
  const h = harness(t, ['2', '5', '1,4', '7', '2', '11']);
  const before = existing(h, { connectors: ['lark', 'slack'] });
  h.options.connect.telegram = async () => {
    updateManifest(path.join(h.home, '.ov-superagent', 'config.json'), (value) => { value.agents[0].channel = 'slack'; });
  };
  await assert.rejects(setupCommand(h.options), /配置已被其他操作修改/);
  assert.deepEqual(h.manifest().agents, [{ ...before, channel: 'slack' }]);
  assert.deepEqual(h.calls, [], 'does not restart with a stale setup snapshot');
});

test('mixed Telegram setup describes each authorization method and keeps email available', async (t) => {
  const h = harness(t, ['', '', '', '3', '1,2,3,4', '3', '', '', 'n', 'y']);
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents[0].connectors, ['lark', 'weixin', 'telegram', 'email']);
  assert.equal(h.manifest().agents[0].channel, 'telegram');
  assert.match(h.written(), /接下来接入：飞书 2 次，微信 1 次，Telegram Bot token \+ Start 绑定/);
  assert.deepEqual(h.calls.map(([kind]) => kind), ['email', 'lark', 'weixin', 'telegram', 'start', ...(capabilities.console ? ['start'] : []), 'greet']);
});

test('a second instance keeps the shared env and the default instance', async (t) => {
  const h = harness(t, ['', '', '', '3', '1', '', '', 'y']);
  assert.equal(await setupCommand(h.options), 0);
  //                        new  id
  const second = harness(t, ['1', '', 'Second', '', '', '3', '1', '', '', 'y']);
  fs.mkdirSync(path.join(second.home, '.ov-superagent'), { recursive: true });
  fs.copyFileSync(path.join(h.home, '.ov-superagent', 'config.json'), path.join(second.home, '.ov-superagent', 'config.json'));
  second.options.allocate = async () => 3739;
  assert.equal(await setupCommand(second.options), 0);
  const manifest = second.manifest();
  assert.deepEqual(manifest.agents.map(({ id, model, port }) => [id, model, port]), [['primary', 'pi', 3738], ['agent2', 'pi', 3739]]);
  assert.deepEqual(manifest.env, {});
  assert.equal(manifest.defaultInstance, 'primary');
});

test('declining before the scans writes nothing; a Weixin-only instance has no profile and no lark-cli need', async (t) => {
  const declined = harness(t, ['', '', '', '1', '2', 'n']);
  assert.equal(await setupCommand(declined.options), 1);
  assert.equal(fs.existsSync(path.join(declined.home, '.ov-superagent', 'config.json')), false);
  assert.deepEqual(fs.readdirSync(path.join(declined.home, '.ov-superagent', 'ov')), []);
  assert.deepEqual(declined.calls, []);

  const weixin = harness(t, ['', '', '', '1', '2', 'y']);
  weixin.options.env.LARK_CLI_BIN = '';
  assert.equal(await setupCommand(weixin.options), 0);
  const [agent] = weixin.manifest().agents;
  assert.equal(agent.profile, undefined);
  assert.equal(agent.channel, 'weixin');
  // OV is required and one IM leaves no primary-channel choice.
  assert.match(weixin.written(), /OpenViking 已就绪/);
  assert.doesNotMatch(weixin.written(), /没有检测到 OpenViking|主渠道是/);
  assert.deepEqual(weixin.calls.map(([kind]) => kind), ['weixin', 'start', ...(capabilities.console ? ['start'] : [])]);
});

test('mailboxes come with an IM, are checked before the scans and saved with the manifest', async (t) => {
  //                          IMs: email alone, then Weixin + email; two mailboxes
  const h = harness(t, ['', '', '', '1', '3', '2,3', 'y', 'n', 'y']);
  const accounts = ['alice.example@gmail.com', '10001@qq.com'];
  const taken = [];
  h.options.connect.email = async ({ taken: given }) => {
    h.calls.push(['email']);
    taken.push(given);
    return { address: accounts.shift(), password: 'p', imap: { host: 'imap.x.com', port: 993 }, smtp: { host: 'smtp.x.com', port: 465 } };
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /邮箱不能单独接/);
  const [agent] = h.manifest().agents;
  const file = (id) => path.join(h.home, '.ov-superagent', 'email', 'primary', `${id}.json`);
  assert.deepEqual([agent.connectors, agent.channel, agent.emailAccounts], [['weixin', 'email'], 'weixin',
    [{ id: 'email-gmail', config: file('email-gmail') }, { id: 'email-qq', config: file('email-qq') }]]);
  assert.deepEqual(taken, [[], ['alice.example@gmail.com']]);
  assert.equal(JSON.parse(fs.readFileSync(file('email-qq'), 'utf8')).address, '10001@qq.com');
  if (supportsFileModes) assert.equal(fs.statSync(file('email-gmail')).mode & 0o777, 0o600);
  assert.match(h.written(), /邮箱\s+alice\.example@gmail\.com、10001@qq\.com\n/);
  assert.deepEqual(h.calls.map(([kind]) => kind), ['email', 'email', 'weixin', 'start', ...(capabilities.console ? ['start'] : [])]);

  const declined = harness(t, ['', '', '', '1', '1,3', '', '', 'n', 'n']);
  assert.equal(await setupCommand(declined.options), 1);
  assert.equal(fs.existsSync(path.join(declined.home, '.ov-superagent', 'email')), false, 'nothing is saved before the scans');
});

// An instance already on the machine, for setup to change.
function existing(h, agent) {
  fs.mkdirSync(path.join(h.home, '.ov-superagent'), { recursive: true });
  const full = { id: 'asd', displayName: 'ASD', channel: 'lark', connectors: ['lark'], profile: 'superagent-asd', port: 3738,
    dataDir: path.join(h.home, '.ov-superagent', 'data', 'asd'), workspace: path.join(h.home, 'ws'), ovConfig: path.join(h.home, '.ov-superagent', 'ov', 'asd.json'), ovAutoRecall: false,
    soulUri: LEGACY_OV_SOUL_URI, meetingNotes: false, ovSkillRecall: false, taskProgress: false, taskWorkerChoice: false,
    model: 'codex:', ...((agent?.connectors ?? ['lark']).includes('lark') ? { privacyConsent: CONSENT } : {}), ...agent };
  fs.writeFileSync(path.join(h.home, '.ov-superagent', 'config.json'),
    JSON.stringify({ version: 1, defaultInstance: full.id, env: {}, agents: [full] }));
  return full;
}

test('saving an older instance pins its historical default soul URI', async (t) => {
  const h = harness(t, ['2', '1', 'New name', '11']);
  const before = existing(h, { soulUri: undefined });
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, displayName: 'New name', soulUri: LEGACY_OV_SOUL_URI }]);
});

test('setup saves the safe temporary directory for /root data without moving the data or workspace', async (t) => {
  const h = harness(t, ['2', '1', 'New name', '11']);
  delete h.options.env.OV_SUPERAGENT_TEMP_DIR;
  const before = existing(h, { dataDir: '/root/.ov-superagent/data/asd' });
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, displayName: 'New name', tempDir: '/tmp/superagent-asd' }]);
  assert.deepEqual(h.calls, [['restart', 'asd']]);
});

test('setup keeps per-instance, manifest and shell temporary directory overrides', async (t) => {
  for (const source of ['instance', 'manifest', 'shell']) {
    const h = harness(t, ['2', '1', 'New name', '11']);
    delete h.options.env.OV_SUPERAGENT_TEMP_DIR;
    const before = existing(h, { dataDir: '/root/.ov-superagent/data/asd',
      ...(source === 'instance' ? { tempDir: '/tmp/custom' } : {}) });
    if (source === 'shell') h.options.env.OV_SUPERAGENT_TEMP_DIR = '/tmp/custom';
    if (source === 'manifest') {
      const manifest = h.manifest();
      manifest.env.OV_SUPERAGENT_TEMP_DIR = '/tmp/custom';
      fs.writeFileSync(path.join(h.home, '.ov-superagent', 'config.json'), JSON.stringify(manifest));
    }
    assert.equal(await setupCommand(h.options), 0);
    assert.deepEqual(h.manifest().agents, [{ ...before, displayName: 'New name' }]);
  }
});

test('setup offers removal without requiring a usable runtime or OpenViking', async (t) => {
  const h = harness(t, ['3', '1', 'y'], { runtimes: [], ov: { usable: false } });
  const agent = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.calls, [['remove', ['console', agent.id]]]);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
  assert.match(h.written(), /删除一个实例/);
  assert.match(h.written(), /确认删除这个实例？.*y\/N/);
  assert.doesNotMatch(h.written(), /机器人名字|OpenViking 已就绪/);
});

test('removal confirmation defaults to cancel, in Chinese and English', async (t) => {
  for (const lang of ['zh', 'en']) {
    const h = harness(t, ['3', '1', ''], { runtimes: [] });
    h.options.lang = lang;
    const before = existing(h, {});
    assert.equal(await setupCommand(h.options), 0);
    assert.deepEqual(h.manifest().agents, [before]);
    assert.deepEqual(h.calls, []);
    assert.match(h.written(), lang === 'zh' ? /已取消，没有删除实例/ : /Cancelled; no instance was removed/);
    if (lang === 'en') assert.doesNotMatch(h.written(), /[一-龥]/);
  }
});

// The change menu: 1 名字 2 角色 3 工作目录 4 运行时 5 IM 6 飞书应用 7 主渠道 8 邮箱 9 OpenViking 10 保存 11 放弃.
test('changing an instance lists every setting; only the ones opened change', async (t) => {
  //                    change asd  IMs  lark+weixin  primary  weixin  save
  const h = harness(t, ['2',        '5', '1,2',       '7',     '2',    '11']);
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  const [after] = h.manifest().agents;
  assert.deepEqual(after, { ...before, connectors: ['lark', 'weixin'], channel: 'weixin' });
  // The list shows every value; what was changed is marked.
  assert.match(h.written(), /1\) 机器人名字\s+ASD\n  2\) 角色\s+保持现在的 soul\n  3\) 工作目录\s+~[\\/]ws\n  4\) Agent 运行时\s+Codex\n  5\) 接入的 IM\s+飞书\n  6\) 飞书应用\s+现在的应用\n  7\) 主渠道\s+飞书\n  8\) 邮箱\s+没有接\n  9\) OpenViking\s+~[\\/]\.ov-superagent[\\/]ov[\\/]asd\.json\n  10\) 其他设置\s+群聊回应：每条消息 · 都关着\n  11\) 保存\n  12\) 放弃修改/);
  assert.match(h.written(), /5\) 接入的 IM\s+飞书、微信（已改）[\s\S]*7\) 主渠道\s+微信（已改）\n[\s\S]*11\) 保存（2 项改动）/);
  assert.match(h.written(), /将修改 ASD \(asd\)：\n  接入微信（需要扫码）\n  主渠道：飞书 → 微信\n/);
  assert.deepEqual(h.calls.map((call) => call.slice(0, 2)), [['weixin', before.dataDir], ['restart', 'asd']]);
  assert.match(h.written(), /ASD \(asd\) 已更新。\n  微信：先给它发一句「你好」/);

  // Saving nothing, or leaving, writes and restarts nothing.
  for (const [answers, said] of [[['2', '11'], /没有改动/], [['2', '1', '新名字', '12'], /已放弃，没有保存任何改动/]]) {
    const idle = harness(t, answers);
    const config = existing(idle, {});
    assert.equal(await setupCommand(idle.options), 0);
    assert.match(idle.written(), said);
    assert.deepEqual(idle.manifest().agents, [config]);
    assert.deepEqual(idle.calls, []);
  }
});

test('an external connector keeps its id in the wizard and can be the only IM', async (t) => {
  const external = { id: 'mattermost', command: '/usr/local/bin/ovsa-mattermost', args: [], prompt: null };
  const shown = harness(t, ['2', '12']);
  existing(shown, {
    channel: 'mattermost', connectors: ['mattermost'], externalConnectors: [external], profile: undefined,
  });
  assert.equal(await setupCommand(shown.options), 0);
  assert.match(shown.written(), /7\) 主渠道\s+mattermost/);
  assert.doesNotMatch(shown.written(), /主渠道\s+undefined/);

  //                    change  IMs  none  save
  const h = harness(t, ['2',    '5', '0',  '11']);
  const before = existing(h, {
    connectors: ['lark', 'mattermost'], externalConnectors: [external],
  });
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /0 为全不选/);
  assert.match(h.written(), /主渠道原来是飞书，它不再接入，改成mattermost/);
  assert.match(h.written(), /主渠道：飞书 → mattermost/);
  assert.doesNotMatch(h.written(), /undefined/);
  const [after] = h.manifest().agents;
  assert.equal(after.channel, 'mattermost');
  assert.deepEqual(after.connectors, ['mattermost']);
  assert.deepEqual(after.externalConnectors, [external]);
  assert.equal(after.profile, undefined);
  assert.equal(before.profile, 'superagent-asd');
});

test('changing an instance runtime saves the setup selector before restarting it', async (t) => {
  //                    change runtime Pi save
  const h = harness(t, ['2',    '4',    '3', '11']);
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, model: 'pi' }]);
  assert.deepEqual(h.calls, [['restart', 'asd']]);
  assert.match(h.written(), /运行时：codex: → pi/);
});

test('其他设置 switches each setting where it is, says what changes, and saves it', async (t) => {
  //                    change  other  meeting  listen  mention  meeting  done  save
  const h = harness(t, ['2',    '10',  '1',     '4',    '1',      '1',     '6',  '11']);
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [before]);
  const listenFile = path.join(before.dataDir, 'listen.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(listenFile, 'utf8')), { '*': 'mention' });
  const text = h.written();
  assert.match(text, /1\) 会议纪要入库\s+关 · [^\n]+\n  2\) Skill 自动推送\s+关 · 找它的消息和交给 worker 的任务自动附上可能用得上的 OpenViking Skill；关着时查记忆也会带出\n  3\) 任务中途进展\s+关 · 交给 worker 的任务做到一半有了确定的结论，先在原对话里说一声；最终结果照常\n  4\) 群聊回应\s+每条消息 · 什么样的群消息[^\n]+但不会因此发言\n  5\) 隐私授权\s+以你的身份读文档、以你的身份看日历和通讯录\n  6\) 完成/);
  assert.match(text, /1\) 会议纪要入库\s+开 · /, 'a switch shows its new value at once');
  assert.match(text, /10\) 其他设置\s+群聊回应：有人找它时 · 都关着（已改）/);
  assert.match(text, /将修改 ASD \(asd\)：\n  群聊回应：每条消息 → 有人找它时\n/, 'only what wakes it changes, not the session');
  assert.doesNotMatch(text, /会议纪要入库：/, 'switched on and off again is no change');
  assert.doesNotMatch(text, /分段回复|自然写作|显式不回复/, 'always on, so no switch');
  assert.deepEqual(h.calls, [['restart', 'asd']]);

  // OpenViking memory has no switch: a manifest's own ovAutoRecall stays as
  // written, and the retired peer-scope and remember options are dropped on
  // save, as are the switches for what is now always on.
  const recall = harness(t, ['2', '10', '4', '1', '6', '11']);
  const old = existing(recall, { ovAutoRecall: true, ovRemember: true, ovRecallScope: 'actor',
    stagedReplies: false, naturalWriting: false, explicitSilence: false });
  assert.equal(await setupCommand(recall.options), 0);
  const { ovRemember: _remember, ovRecallScope: _scope, stagedReplies: _staged, naturalWriting: _natural, explicitSilence: _silence, ...kept } = old;
  assert.deepEqual(recall.manifest().agents, [kept]);
  assert.doesNotMatch(recall.written(), /OpenViking 自动召回|OpenViking 主动记忆/);
});

test('Skill 自动推送 is switched in 其他设置 and saved as agents[].ovSkillRecall, without a new session', async (t) => {
  //                    change  other  skill  done  save
  const h = harness(t, ['2',    '10',  '2',   '6',  '11']);
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, ovSkillRecall: true }]);
  assert.match(h.written(), /2\) Skill 自动推送\s+开 · /, 'the switch shows its new value at once');
  assert.match(h.written(), /将修改 ASD \(asd\)：\n  Skill 自动推送：关 → 开\n/, 'only a restart: the policy is the same');
  assert.deepEqual(h.calls, [['restart', 'asd']]);

  // Off again, from an instance that had it on.
  const off = harness(t, ['2', '10', '2', '6', '11']);
  const on = existing(off, { ovSkillRecall: true });
  assert.equal(await setupCommand(off.options), 0);
  assert.deepEqual(off.manifest().agents, [{ ...on, ovSkillRecall: false }]);
  assert.match(off.written(), /Skill 自动推送：开 → 关\n/);
});

test('任务中途进展 is switched in 其他设置 and saved as agents[].taskProgress, without a new session; a legacy instance has none', async (t) => {
  //                    change  other  updates  done  save
  const h = harness(t, ['2',    '10',  '3',     '6',  '11']);
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, taskProgress: true }]);
  assert.match(h.written(), /3\) 任务中途进展\s+开 · /, 'the switch shows its new value at once');
  assert.match(h.written(), /将修改 ASD \(asd\)：\n  任务中途进展：关 → 开\n/, 'only a restart: the policy is the same');
  assert.deepEqual(h.calls, [['restart', 'asd']]);

  // Off again, from an instance that had it on.
  const off = harness(t, ['2', '10', '3', '6', '11']);
  const on = existing(off, { taskProgress: true });
  assert.equal(await setupCommand(off.options), 0);
  assert.deepEqual(off.manifest().agents, [{ ...on, taskProgress: false }]);
  assert.match(off.written(), /任务中途进展：开 → 关\n/);

  // A legacy instance has no workers: no such switch, and a saved value stays.
  //                         change  other  done  discard
  const legacy = harness(t, ['2',    '10',  '5',  '12']);
  existing(legacy, { scheduler: 'legacy' });
  assert.equal(await setupCommand(legacy.options), 0);
  assert.doesNotMatch(legacy.written(), /任务中途进展/);
});

test('按任务指定模型 is not in setup: a value already saved stays as written, on any scheduler', async (t) => {
  // A new instance writes none, and takes the manifest's default (on): see
  // the first setup above. The switch stays in config.json.
  for (const agent of [{ taskWorkerChoice: true }, { taskWorkerChoice: false }, { scheduler: 'legacy', taskWorkerChoice: true }]) {
    // 任务中途进展 is a workers instance's only.
    const legacy = agent.scheduler === 'legacy';
    //                    change  name  new name    other  done                save
    const h = harness(t, ['2',    '1',  'New name', '10',  legacy ? '5' : '6', '11']);
    const kept = existing(h, agent);
    assert.equal(await setupCommand(h.options), 0);
    assert.deepEqual(h.manifest().agents, [{ ...kept, displayName: 'New name' }]);
    assert.match(h.written(), legacy
      ? /1\) 会议纪要入库\s+关 · [^\n]+\n  2\) Skill 自动推送\s+关 · [^\n]+\n  3\) 群聊回应\s+/
      : /1\) 会议纪要入库\s+关 · [^\n]+\n  2\) Skill 自动推送\s+关 · [^\n]+\n  3\) 任务中途进展\s+关 · [^\n]+\n  4\) 群聊回应\s+/);
    assert.doesNotMatch(h.written(), /按任务指定模型/);
  }
});

test('saving an instance moves its legacy group switch into listen.json and keeps the rest of the file', async (t) => {
  //                    change  name  save
  const h = harness(t, ['2',    '1',  'New name', '11']);
  const before = existing(h, { groupAddressedOnly: true });
  const listenFile = path.join(before.dataDir, 'listen.json');
  fs.mkdirSync(before.dataDir, { recursive: true });
  fs.writeFileSync(listenFile, JSON.stringify({ keywords: ['发版'], chats: { oc_a: 'all' } }));
  assert.equal(await setupCommand(h.options), 0);
  const { groupAddressedOnly: _legacy, ...rest } = before;
  assert.deepEqual(h.manifest().agents, [{ ...rest, displayName: 'New name' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(listenFile, 'utf8')), { keywords: ['发版'], chats: { oc_a: 'all' }, '*': 'mention' });
  assert.doesNotMatch(h.written(), /群聊回应：\S+ → /, 'what wakes it is unchanged');

  // listen.json's own "*" wins over the legacy switch, shown and kept.
  const set = harness(t, ['2', '1', 'New name', '11']);
  const other = existing(set, { groupAddressedOnly: true });
  fs.mkdirSync(other.dataDir, { recursive: true });
  fs.writeFileSync(path.join(other.dataDir, 'listen.json'), '{"*": "all"}');
  assert.equal(await setupCommand(set.options), 0);
  assert.match(set.written(), /10\) 其他设置\s+群聊回应：每条消息 · /);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(other.dataDir, 'listen.json'), 'utf8')), { '*': 'all' });

  // Without either, groups wake it on every line, as before listen.json, and
  // saving writes nothing there.
  const plain = harness(t, ['2', '1', 'New name', '11']);
  const bare = existing(plain, {});
  assert.equal(await setupCommand(plain.options), 0);
  assert.match(plain.written(), /10\) 其他设置\s+群聊回应：每条消息 · /);
  assert.equal(fs.existsSync(path.join(bare.dataDir, 'listen.json')), false);
});

test('setup opens an instance whose data directory it cannot read', { skip: process.getuid?.() === 0 }, async (t) => {
  const h = harness(t, ['2', '1', 'New name', '11']);
  const locked = path.join(h.home, 'locked');
  const before = existing(h, { dataDir: path.join(locked, 'asd') });
  fs.mkdirSync(before.dataDir, { recursive: true });
  fs.writeFileSync(path.join(before.dataDir, 'listen.json'), '{"*": "mention"}');
  fs.chmodSync(locked, 0o000);
  try {
    assert.equal(await setupCommand(h.options), 0);
  } finally { fs.chmodSync(locked, 0o700); }
  assert.equal(h.manifest().agents[0].displayName, 'New name');
});

test('其他设置 sets up a judge backend, saves its key to secrets.env, and only then offers the smart level', async (t) => {
  //                    change  other  listen  smart  systemone  model  url  key var  key           done  save
  const h = harness(t, ['2',    '10',  '4',    '2',   '2',       '',    '',  '',      'ark-secret', '7',  '11']);
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, listenJudge: { api: 'systemone', model: 'doubao-seed-2-1-lite-260915' } }],
    'only what differs from the API defaults is written');
  assert.match(fs.readFileSync(path.join(h.home, '.ov-superagent', 'secrets.env'), 'utf8'), /^ARK_API_KEY=ark-secret$/m);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(before.dataDir, 'listen.json'), 'utf8')), { '*': 'smart' });
  const text = h.written();
  assert.match(text, /群聊里，什么情况下处理消息（三选一）/);
  assert.match(text, /1\) 有人找它时[^\n]*\n  2\) AI 判断相关时[^\n]*需要先配一个小模型，选它后接着配\n  3\) 每条消息/);
  assert.match(text, /10\) 其他设置\s+群聊回应：AI 判断相关时 · 判断用的小模型：systemone · doubao-seed-2-1-lite-260915 · 都关着（已改）/);
  assert.match(text, /将修改 ASD \(asd\)：\n  群聊回应：每条消息 → AI 判断相关时\n  判断用的小模型：没配 → systemone · doubao-seed-2-1-lite-260915\n  把 ARK_API_KEY 写入 secrets\.env\n/);
  assert.doesNotMatch(text, /ark-secret/, 'the key is never shown');

});

test('picking smart and then no judging model keeps the level as it was', async (t) => {
  //                        change  other  listen  smart  none  done  discard
  const plain = harness(t, ['2',    '10',  '4',    '2',   '1',  '6',  '12']);
  existing(plain, {});
  assert.equal(await setupCommand(plain.options), 0);
  assert.doesNotMatch(plain.written(), /群聊回应：AI 判断相关时/);
  assert.match(plain.written(), /10\) 其他设置\s+群聊回应：每条消息 · /);
});

test('a chat judge starts on Ark; another address and key variable can be named, and a key already saved is kept unless replaced', async (t) => {
  //                      change  other  listen  smart  chat  model  url  key var  key           done  save
  const ark = harness(t, ['2',    '10',  '4',    '2',   '4',  '',    '',  '',      'ark-secret', '7',  '11']);
  const plain = existing(ark, {});
  assert.equal(await setupCommand(ark.options), 0);
  assert.deepEqual(ark.manifest().agents, [{ ...plain, listenJudge: { api: 'chat', model: 'doubao-seed-2-1-lite-260915' } }]);
  assert.match(fs.readFileSync(path.join(ark.home, '.ov-superagent', 'secrets.env'), 'utf8'), /^ARK_API_KEY=ark-secret$/m);


  //                    change  other  listen  smart  chat  model            url with the path, then without                   DEEPSEEK  keep  done  save
  const h = harness(t, ['2',    '10',  '4',    '2',   '4',  'deepseek-chat', 'https://api.deepseek.com/v1/chat/completions', 'https://api.deepseek.com/v1/', '3', '', '7', '11']);
  const before = existing(h, {});
  fs.writeFileSync(path.join(h.home, '.ov-superagent', 'secrets.env'), 'DEEPSEEK_API_KEY=saved\n');
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before,
    listenJudge: { api: 'chat', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', apiKeyEnv: 'DEEPSEEK_API_KEY' } }]);
  assert.match(h.written(), /不要带结尾的 \/chat\/completions，它会自动加上/);
  assert.match(h.written(), /已经有 DEEPSEEK_API_KEY，换一个？/);
  assert.equal(fs.readFileSync(path.join(h.home, '.ov-superagent', 'secrets.env'), 'utf8'), 'DEEPSEEK_API_KEY=saved\n');
  assert.doesNotMatch(h.written(), /写入 secrets\.env\n/);
});

test('removing the judge moves a smart default back, and is refused while listen.json still uses smart elsewhere', async (t) => {
  const judge = { api: 'systemone', model: 'doubao-seed-2-1-lite-260915', threshold: 0.7 };
  //                    change  other  judge  none  done  save
  const h = harness(t, ['2',    '10',  '5',   '1',  '6',  '11']);
  const before = existing(h, { listenJudge: judge });
  fs.mkdirSync(before.dataDir, { recursive: true });
  fs.writeFileSync(path.join(before.dataDir, 'listen.json'), '{"*": "smart"}');
  assert.equal(await setupCommand(h.options), 0);
  const { listenJudge: _judge, ...rest } = before;
  assert.deepEqual(h.manifest().agents, [rest]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(before.dataDir, 'listen.json'), 'utf8')), { '*': 'mention' });
  assert.match(h.written(), /10\) 其他设置\s+群聊回应：AI 判断相关时 · 判断用的小模型：systemone · /);
  assert.match(h.written(), /群聊回应：AI 判断相关时 → 有人找它时\n  判断用的小模型：systemone · doubao-seed-2-1-lite-260915 → 没配\n/);

  const refused = harness(t, ['2', '10', '5', '1', '7', '11']);
  const kept = existing(refused, { listenJudge: judge });
  fs.mkdirSync(kept.dataDir, { recursive: true });
  fs.writeFileSync(path.join(kept.dataDir, 'listen.json'), '{"chats": {"oc_a": "smart"}}');
  assert.equal(await setupCommand(refused.options), 0);
  assert.match(refused.written(), /listen\.json 里还有群在用「AI 判断相关时」（[^\n]*smart[^\n]*），先把那里的 smart 改掉/);
  assert.match(refused.written(), /没有改动/);
  assert.deepEqual(refused.manifest().agents, [kept]);

  // Picking the same API again keeps a threshold set by hand.
  const again = harness(t, ['2', '10', '5', '2', 'doubao-other', '', '', 'n', '7', '11']);
  const tuned = existing(again, { listenJudge: judge });
  fs.mkdirSync(path.join(again.home, '.ov-superagent'), { recursive: true });
  fs.writeFileSync(path.join(again.home, '.ov-superagent', 'secrets.env'), 'ARK_API_KEY=saved\n');
  assert.equal(await setupCommand(again.options), 0);
  assert.deepEqual(again.manifest().agents, [{ ...tuned, listenJudge: { ...judge, model: 'doubao-other' } }]);
});

test('an instance whose listen.json uses smart without a judge still opens, so the judge can be added back', async (t) => {
  //                    change  other  listen  smart  systemone  model  url  key var  key           done  save
  const h = harness(t, ['2',    '10',  '4',    '2',   '2',       '',    '',  '',      'ark-secret', '7',  '11']);
  const before = existing(h, {});
  fs.mkdirSync(before.dataDir, { recursive: true });
  fs.writeFileSync(path.join(before.dataDir, 'listen.json'), '{"*": "smart"}');
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, listenJudge: { api: 'systemone', model: 'doubao-seed-2-1-lite-260915' } }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(before.dataDir, 'listen.json'), 'utf8')), { '*': 'smart' });
});

test('an invalid listen.json is named and nothing is saved', async (t) => {
  const h = harness(t, ['2', '1', 'New name', '11']);
  const before = existing(h, {});
  const listenFile = path.join(before.dataDir, 'listen.json');
  fs.mkdirSync(before.dataDir, { recursive: true });
  fs.writeFileSync(listenFile, '{"*": "loud"}');
  await assert.rejects(setupCommand(h.options), (error) => error.message.includes('"*" must be one of') && error.message.includes(listenFile));
  assert.deepEqual(h.manifest().agents, [before]);
});

test('a Feishu instance without consent to the current notice is asked first; 其他设置 can change it later', async (t) => {
  //                    change  consent: all  agree   save
  const h = harness(t, ['2',    '1,2,3,4',    '同意', '11']);
  const before = existing(h, { privacyConsent: undefined });
  h.options.consent = askPrivacyConsent;
  assert.equal(await setupCommand(h.options), 0);
  const [saved] = h.manifest().agents;
  assert.equal(saved.privacyConsent.version, PRIVACY_CONSENT_VERSION);
  assert.ok(!Number.isNaN(Date.parse(saved.privacyConsent.acceptedAt)), 'when it was agreed to is kept');
  assert.deepEqual(saved.privacyConsent.capabilities, ['ownerMessages', 'ownerDocs', 'ownerCalendar', 'linkAutoGrant']);
  assert.deepEqual({ ...saved, privacyConsent: undefined }, { ...before, privacyConsent: undefined });
  assert.match(h.written(), /── 隐私授权 ──/);
  assert.match(h.written(), /隐私授权：以你的身份读文档、以你的身份看日历和通讯录、以你的身份读聊天记录、发文档链接时给群开权限\n/,
    'the change list says what was agreed to');

  // Confirmed for this notice, it is not asked again; 其他设置 opens it.
  //                       change  other  privacy  none  agree   done  save
  const later = harness(t, ['2',    '10',  '5',     '0',  '同意', '6',  '11']);
  existing(later, {});
  later.options.consent = askPrivacyConsent;
  assert.equal(await setupCommand(later.options), 0);
  assert.equal(later.written().match(/允许机器人做哪些事/g).length, 1);
  assert.deepEqual(later.manifest().agents[0].privacyConsent.capabilities, []);
});

test('a new instance takes a shipped role by what it is for', async (t) => {
  //                   name  role:qa  workspace  runtime IMs  confirm
  const h = harness(t, ['',  '2',     '',        '1',    '2', 'y']);
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.manifest().agents[0].role, undefined);
  assert.deepEqual(h.souls.map(([kind, { content }]) => [kind, content]), [['read', undefined], ['write', rolePresetText('qa').replaceAll('{{AGENT_NAME}}', h.manifest().agents[0].displayName)]]);
  assert.match(h.souls[1][1].content, /## Off-topic questions[\s\S]*## Replying/);
  assert.match(h.written(), /1\) AI 同事  你的 AI 分身[^\n]*\n  2\) 答疑助手  [^\n]*\n  3\) 保持现在的  不写入预设/);
  assert.doesNotMatch(h.written(), /个人助理/);
  assert.match(h.written(), /角色\s+答疑助手\n/);
  // A Q&A assistant answers questions nobody @mentions it for.
  assert.match(h.written(), /其他设置\s+群聊回应：每条消息 · 都关着（以后在修改实例里调）\n/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.manifest().agents[0].dataDir, 'listen.json'), 'utf8')), { '*': 'all' });
});

test('a soul with text is shown and kept unless the owner replaces it; keeping the role touches nothing', async (t) => {
  const soulText = 'You are ASD, who keeps the garden club\'s notes.\n' + Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
  //                    change  role  qa   save  replace?(default: keep)
  const kept = harness(t, ['2', '2', '2', '11', ''], { soulText });
  const before = existing(kept, { soulUri: 'viking://~/memories/asd-soul.md' });
  assert.equal(await setupCommand(kept.options), 0);
  assert.deepEqual(kept.manifest().agents, [before]);
  assert.deepEqual(kept.souls, [['read', { configPath: before.ovConfig, uri: 'viking://~/memories/asd-soul.md' }]]);
  assert.match(kept.written(), /角色：把「答疑助手」写入 OpenViking 里的 soul（已有内容时先问你）/);
  assert.match(kept.written(), /soul（viking:\/\/~\/memories\/asd-soul\.md）已经有内容：\n    You are ASD, who keeps the garden club's notes\.\n[\s\S]*    line 10\n    …\n/);
  assert.doesNotMatch(kept.written(), /line 11/);
  assert.match(kept.written(), /1\) 保持不变\n  2\) 换成「答疑助手」/);
  assert.match(kept.written(), /soul 保持不变/);
  assert.deepEqual(kept.calls, [['restart', 'asd']]);

  const replaced = harness(t, ['2', '2', '2', '11', '2'], { soulText });
  existing(replaced, {});
  assert.equal(await setupCommand(replaced.options), 0);
  assert.deepEqual(replaced.souls.map(([kind, { content }]) => [kind, content]), [['read', undefined], ['write', rolePresetText('qa').replaceAll('{{AGENT_NAME}}', replaced.manifest().agents[0].displayName)]]);

  // Keep current is no change: nothing is read or written.
  const idle = harness(t, ['2', '2', '3', '11'], { soulText });
  const config = existing(idle, { role: 'colleague' });
  assert.equal(await setupCommand(idle.options), 0);
  assert.match(idle.written(), /没有改动/);
  assert.deepEqual(idle.manifest().agents, [config]);
  assert.deepEqual(idle.souls, []);
});

test('a role file from before the soul moved to OpenViking still loads, and is dropped on save', async (t) => {
  //                    change  name  new name  save
  const h = harness(t, ['2',    '1',  '新名字', '11']);
  const before = existing(h, { role: '/srv/superagent/roles/asd.md' });
  assert.equal(await setupCommand(h.options), 0);
  const { role: _role, ...rest } = before;
  assert.deepEqual(h.manifest().agents, [{ ...rest, displayName: '新名字' }]);
  assert.deepEqual(h.souls, []);
});

test('dropping the primary IM moves the primary to what is left', async (t) => {
  //                    change  IMs  weixin  save
  const h = harness(t, ['2',    '5', '2',    '11']);
  existing(h, { connectors: ['lark', 'weixin'], channel: 'lark' });
  assert.equal(await setupCommand(h.options), 0);
  const [after] = h.manifest().agents;
  assert.deepEqual([after.connectors, after.channel, after.profile], [['weixin'], 'weixin', undefined]);
  assert.match(h.written(), /主渠道原来是飞书，它不再接入，改成微信[\s\S]*不再接飞书\n  主渠道：飞书 → 微信/);
  assert.deepEqual(h.calls, [['restart', 'asd']]);

});

test('an instance\'s mailboxes are changed from their own menu until done', async (t) => {
  //                    change  mailboxes  remove gmail  done  save
  const h = harness(t, ['2',    '8',       '5',          '1',  '11']);
  const file = (id) => path.join(h.home, '.ov-superagent', 'email', 'asd', `${id}.json`);
  for (const [id, address] of [['email-gmail', 'me@gmail.com'], ['email-qq', 'me@qq.com']]) {
    fs.mkdirSync(path.dirname(file(id)), { recursive: true });
    fs.writeFileSync(file(id), JSON.stringify({ address, password: 'p', imap: { host: 'i', port: 993 }, smtp: { host: 's', port: 465 } }), { mode: 0o600 });
  }
  existing(h, { connectors: ['lark', 'email'],
    emailAccounts: [{ id: 'email-gmail', config: file('email-gmail') }, { id: 'email-qq', config: file('email-qq') }] });
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /8\) 邮箱\s+me@gmail\.com、me@qq\.com\n/);
  assert.match(h.written(), /邮箱（已接入：me@gmail\.com、me@qq\.com）[\s\S]*邮箱（已接入：me@qq\.com）[\s\S]*8\) 邮箱\s+me@qq\.com（已改）/);
  assert.deepEqual(h.manifest().agents[0].emailAccounts, [{ id: 'email-qq', config: file('email-qq') }]);
  assert.equal(fs.existsSync(file('email-gmail')), false);
  assert.match(h.written(), /移除邮箱 me@gmail\.com（删掉保存的密码）/);
  assert.deepEqual(h.calls, [['restart', 'asd']]);
});

test('setup stops early when no runtime can run, and reports a start failure after saving', async (t) => {
  const none = harness(t, [], { runtimes: RUNTIMES.map((runtime) => ({ ...runtime, available: false })) });
  assert.equal(await setupCommand(none.options), 1);
  assert.match(none.written(), /没有可用的 agent 运行时/);

  if (capabilities.console) {
    const consoleDown = harness(t, ['', '', '', '1', '1', '', '', 'y']);
    consoleDown.options.control.start = async (target) => {
      consoleDown.calls.push(['start', target]);
      if (target === 'console') throw new Error('pm2 lost the console');
    };
    // A console that does not come up fails the start too: it is
    // reported with its reason, setup returns 1, and nobody is greeted on a half-started install.
    assert.equal(await setupCommand(consoleDown.options), 1);
    assert.match(consoleDown.written(), /superagent-console 没有起来：pm2 lost the console/);
    assert.match(consoleDown.written(), /配置已保存，但启动没有完成：\n\s+pm2 lost the console/);
    assert.deepEqual(consoleDown.calls.map(([kind]) => kind), ['lark', 'start', 'start']);
  }

  const failing = harness(t, ['', '', '', '1', '1', '', '', 'y'], { failStart: true });
  assert.equal(await setupCommand(failing.options), 1);
  assert.equal(failing.manifest().agents.length, 1);
  assert.match(failing.written(), /配置已保存，但启动没有完成：\n\s+pm2 is not installed/);
});

test('an unavailable runtime stays selectable, then explains why and exits without saving', async (t) => {
  const h = harness(t, ['小V', '', '', '2']);
  await assert.rejects(setupCommand(h.options), /Claude Code 现在不能运行：未安装/);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
  assert.deepEqual(h.calls, []);
});

test('with no runtime on a terminal, setup offers to log the built-in Pi in to a model, then carries on', async (t) => {
  const none = RUNTIMES.map((runtime) => ({ ...runtime, available: false }));
  const h = harness(t, [], { runtimes: none });
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  h.options.prompter = new Prompter({ input, output, env: {} });
  let detections = 0;
  h.options.detect.runtimes = async () => (detections++ === 0 ? none : RUNTIMES);
  let launched = 0;
  h.options.connect.pi = async () => { launched += 1; };
  const answering = (async () => {
    const until = async (text) => { while (!written.includes(text)) await new Promise((resolve) => setTimeout(resolve, 5)); };
    await until('现在怎么办');
    input.write('\r');
    // Pi found a model: the questions go on, and stopping there saves nothing.
    await until('机器人名字');
    input.write('\x03');
  })();
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await answering;
  assert.deepEqual([launched, detections], [1, 2]);
  // Built-in runtimes on one line, the ones found installed on the next, lined up under the tick.
  assert.match(written, /没有可用的 agent 运行时[\s\S]*✔ 内置  Pi\n {4}找到  Codex\n/);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
});

test('quitting to log in to Codex or Claude Code is not a failure', async (t) => {
  const none = RUNTIMES.map((runtime) => ({ ...runtime, available: false }));
  const h = terminalHarness(t, { runtimes: none });
  // Pi can still be offered, so the question is reached before the answer matters.
  h.options.connect.pi = async () => {};
  const driving = h.drive([['现在怎么办', DOWN, '\r']]);
  // The installer chains this exit code into its own: a deliberate pause must
  // not make the install look like it failed.
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  assert.match(h.screen(), /登录好其中一个后，重新运行 .*setup/);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
});

// A terminal for setup: keys are typed one at a time, each once the screen
// shows what it answers.
function terminalHarness(t, options) {
  const h = harness(t, [], options);
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  h.options.prompter = new Prompter({ input, output, env: {} });
  const seen = (text, from) => written.indexOf(text, from);
  // [text to wait for, ...keys]; the wait starts after the last match.
  h.drive = async (steps) => {
    let from = 0;
    for (const [text, ...keys] of steps) {
      const deadline = Date.now() + 5000;
      while (seen(text, from) < 0) {
        if (Date.now() >= deadline) throw new Error(`setup did not show ${text}: ${stripAnsi(written.slice(-2500))}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      from = seen(text, from) + text.length;
      for (const key of keys) {
        input.write(key);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
  };
  h.screen = () => written;
  return h;
}

const LEFT = '\x1b[D';
const RIGHT = '\x1b[C';
const DOWN = '\x1b[B';

test('QQ verification cannot go back after Slack has already bound in the same setup', async (t) => {
  const h = terminalHarness(t);
  const verified = [];
  h.options.connect.slack = async ({ canGoBack }) => { verified.push(['slack', canGoBack]); };
  h.options.connect.qq = async ({ canGoBack }) => { verified.push(['qq', canGoBack]); };
  const driving = h.drive([
    ['机器人名字', RIGHT], ['它的角色', RIGHT], ['工作目录', RIGHT], ['Agent 运行时', RIGHT],
    ['接入哪些 IM', ' ', DOWN, DOWN, DOWN, DOWN, ' ', DOWN, ' ', RIGHT],
    ['主渠道', DOWN, RIGHT], ['开始接入', '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  assert.deepEqual(verified, [['slack', true], ['qq', false]]);
  const [agent] = h.manifest().agents;
  assert.deepEqual(agent.connectors, ['slack', 'qq']);
  assert.equal(agent.channel, 'qq');
});

test('back from removal confirmation returns to the setup menu without changing anything', async (t) => {
  const h = terminalHarness(t);
  const before = existing(h, {});
  const driving = h.drive([
    ['要做什么', DOWN, DOWN, '\r'], ['删除哪个实例', '\r'],
    ['确认删除这个实例', LEFT], ['要做什么', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.deepEqual(h.manifest().agents, [before]);
  assert.deepEqual(h.calls, []);
});

test('back from Telegram key entry returns to setup confirmation without saving or starting', async (t) => {
  const h = terminalHarness(t);
  h.options.connect.telegram = connectTelegram;
  const driving = h.drive([
    ['机器人名字', RIGHT], ['它的角色', RIGHT], ['工作目录', RIGHT], ['Agent 运行时', RIGHT],
    ['接入哪些 IM', ' ', DOWN, DOWN, DOWN, ' ', RIGHT],
    ['开始接入', '\r'], ['Telegram Bot token', LEFT], ['开始接入', 'n', '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 1);
  await driving;
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'data', 'primary', 'telegram')), false);
  assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), []);
  assert.deepEqual(h.calls, []);
});

test('back during Telegram verification cancels polling and returns an existing instance to its settings', async (t) => {
  const h = terminalHarness(t);
  const before = existing(h, {});
  h.options.connect.telegram = connectTelegram;
  let aborted = false;
  h.options.fetchImpl = async (url, { signal }) => {
    if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { id: 123456, is_bot: true, username: 'superagent_test_bot' } });
    if (url.endsWith('/getWebhookInfo')) return Response.json({ ok: true, result: { url: '' } });
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
    });
  };
  const driving = h.drive([
    ['要做什么', DOWN, '\r'], ['放弃修改', DOWN, DOWN, DOWN, DOWN, '\r'],
    ['接入哪些 IM', DOWN, DOWN, DOWN, ' ', RIGHT],
    ['放弃修改', DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, '\r'],
    ['Telegram Bot token', '123456:abcdefghijklmnopqrstuvwxyz_TEST', '\r'], ['点 Start', LEFT],
    ['放弃修改', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.equal(aborted, true);
  assert.deepEqual(h.manifest().agents, [before]);
  assert.deepEqual(h.calls, []);
  const state = new TelegramState(before.dataDir);
  try { assert.equal(state.account(), null); state.acquire(); } finally { state.close(); }
  assert.doesNotMatch(h.screen(), /123456:abcdefghijklmnopqrstuvwxyz_TEST/);
});

test('← goes back a question with its answer kept, → takes the value shown, all the way to the confirmation', async (t) => {
  const h = terminalHarness(t);
  const driving = h.drive([
    ['机器人名字', '小', 'V', '\r'],
    ['它的角色', LEFT],
    ['机器人名字', RIGHT],
    ['它的角色', RIGHT],
    ['工作目录', RIGHT],
    ['Agent 运行时', RIGHT],
    ['接入哪些 IM', RIGHT],
    ['飞书机器人', RIGHT],
    // ← on which Feishu identity may be used is back at where the bot comes from.
    ['授予 OpenViking', LEFT],
    ['飞书机器人', RIGHT],
    ['授予 OpenViking', RIGHT],
    ['开始扫码', LEFT],
    // Back at the last question asked, back once more into the section, then forward again.
    ['飞书机器人', LEFT],
    ['接入哪些 IM', RIGHT],
    ['飞书机器人', RIGHT],
    ['授予 OpenViking', RIGHT],
    ['开始扫码', 'n', '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 1);
  await driving;
  assert.match(h.screen(), /机器人名字（新建的飞书应用也叫这个，@它时用这个名字） \(小V\)/, 'the earlier answer is the default');
  assert.match(h.screen(), /── 确认 ──[\s\S]*── 消息渠道 ──[\s\S]*── 确认 ──/, 'a section is shown again on the way back into it');
  assert.equal(h.calls.length, 0);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
});

test('a new instance\'s OV menu is a step like the others: ← leaves it, ← comes back to it, and a new choice rewrites the identity', async (t) => {
  const h = terminalHarness(t);
  const before = existing(h, {});
  fs.mkdirSync(path.join(h.home, '.openviking'));
  fs.writeFileSync(path.join(h.home, '.openviking', 'ovcli.conf'), JSON.stringify({ url: 'https://first.example', api_key: 'one' }));
  const saved = JSON.stringify({ url: 'https://second.example', api_key: 'two' });
  fs.writeFileSync(savedOVConfigPath(h.home), saved);
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = detectOpenViking;
  h.options.allocate = async () => 3739;
  h.options.fetchImpl = async (url) => {
    if (url.startsWith('http://127.0.0.1:1933')) throw new Error('offline');
    return Response.json({ status: 'ok', auth_mode: 'api_key', result: { initialized: true } });
  };
  const driving = h.drive([
    ['要做什么', '\r'],
    ['选择 OpenViking 连接', LEFT],
    ['要做什么', '\r'],
    // The connection typed in setup last time is listed first.
    ['选择 OpenViking 连接', '\r'],
    ['实例名称', 'fresh', '\r'], ['机器人名字', 'Fresh', '\r'], ['它的角色', '\r'], ['工作目录', '\r'], ['Agent 运行时', '\r'],
    // The instance's OV identity is written by now; all the way back to the menu.
    ['接入哪些 IM', LEFT], ['Agent 运行时', LEFT], ['工作目录', LEFT], ['它的角色', LEFT], ['机器人名字', LEFT], ['实例名称', LEFT],
    ['选择 OpenViking 连接', DOWN, '\r'],
    // The CLI's own key: sharing its identity is a choice of its own.
    ['这个实例在 OpenViking 里的身份', '\r'],
    ['实例名称', RIGHT], ['机器人名字', RIGHT], ['它的角色', RIGHT], ['工作目录', RIGHT], ['Agent 运行时', RIGHT],
    ['接入哪些 IM', '\r'], ['飞书机器人', '\r'], ['授予 OpenViking', '\r'], ['开始扫码', '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  const [unchanged, fresh] = h.manifest().agents;
  assert.deepEqual(unchanged, before);
  assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), ['fresh.json']);
  assert.match(h.screen(), /共用 这把 Key 的用户（OpenViking 命令行 也在用）\s+两边的记忆不隔离/);
  assert.deepEqual(JSON.parse(fs.readFileSync(fresh.ovConfig, 'utf8')), { url: 'https://first.example', api_key: 'one' });
  assert.equal(fs.readFileSync(savedOVConfigPath(h.home), 'utf8'), saved, 'the CLI config is found anyway; nothing to save');
});

test('← on the privacy consent asked before changing an instance goes back to 要做什么, not out of setup', async (t) => {
  const h = terminalHarness(t);
  const before = existing(h, { privacyConsent: undefined });
  h.options.consent = askPrivacyConsent;
  const driving = h.drive([
    ['要做什么', DOWN, '\r'],
    ['允许机器人做哪些事', LEFT],
    // Back where the instance was chosen; nothing was changed or saved.
    ['要做什么', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.deepEqual(h.manifest().agents, [JSON.parse(JSON.stringify(before))], 'nothing saved, the consent still unasked');
  assert.deepEqual(h.calls, []);
});

test('changing the instance name on the way back replaces the pending OV identity and cancellation cleans it up', async (t) => {
  const h = terminalHarness(t);
  existing(h, {});
  const users = [];
  h.options.detect.openViking = async ({ configPath }) => {
    if (configPath) users.push(JSON.parse(fs.readFileSync(configPath, 'utf8')).user);
    return { configPath: null, url: 'http://127.0.0.1:1933', usable: true };
  };
  const driving = h.drive([
    ['要做什么', '\r'], ['实例名称', RIGHT], ['机器人名字', RIGHT], ['它的角色', RIGHT], ['工作目录', RIGHT], ['Agent 运行时', RIGHT],
    ['接入哪些 IM', LEFT], ['Agent 运行时', LEFT], ['工作目录', LEFT], ['它的角色', LEFT], ['机器人名字', LEFT],
    ['实例名称', 'renamed', '\r'], ['机器人名字', RIGHT], ['它的角色', RIGHT], ['工作目录', RIGHT], ['Agent 运行时', RIGHT],
    ['接入哪些 IM', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.deepEqual(users, ['agent2', 'renamed']);
  assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), []);
  assert.deepEqual(h.manifest().agents.map(({ id }) => id), ['asd']);
  assert.deepEqual(h.calls, []);
});

test('in the change list, ← leaves a setting as it was; ← on the list goes back to 要做什么', async (t) => {
  const h = terminalHarness(t);
  existing(h, {});
  const driving = h.drive([
    ['要做什么', DOWN, '\r'],
    ['放弃修改', DOWN, DOWN, DOWN, DOWN, '\r'],
    ['接入哪些 IM', DOWN, ' ', LEFT],
    ['放弃修改', LEFT],
    ['要做什么', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.match(h.screen(), /5\) 接入的 IM|接入的 IM\s+飞书\n/);
  assert.doesNotMatch(h.screen(), /（已改）/, 'nothing was changed');
  assert.equal(h.screen().split('找到  Codex').length, 2, 'the machine is checked once');
});

test('← in 其他设置 leaves every switch as it was, even ones already flipped', async (t) => {
  const h = terminalHarness(t);
  existing(h, {});
  const driving = h.drive([
    ['要做什么', DOWN, '\r'],
    ['放弃修改', ...Array(9).fill(DOWN), '\r'],
    ['其他设置（选一项修改）', '\r'],
    ['其他设置（选一项修改）', LEFT],
    ['放弃修改', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.match(h.screen(), /其他设置\s+群聊回应：每条消息 · 都关着\n/);
  assert.doesNotMatch(h.screen(), /（已改）/, 'nothing was changed');
});

test('on a colour terminal, going back and forth leaves only the current way on screen', async (t) => {
  const h = terminalHarness(t);
  existing(h, { connectors: ['lark', 'weixin'], channel: 'lark' });
  const output = h.options.prompter.output;
  Object.assign(output, { isTTY: true, columns: 100, rows: 50, getColorDepth: () => 24 });
  const input = h.options.prompter.input;
  h.options.prompter = new Prompter({ input, output, env: {} });
  h.options.banner = async () => ({ release() {}, resume() {}, top: () => 18 });
  // The same back and forth as: change → 接入的 IM → ← → ← → 新建 → 实例名称 ← → change.
  const driving = h.drive([
    ['要做什么', DOWN, '\r'],
    ['放弃修改', DOWN, DOWN, DOWN, DOWN, '\r'],
    ['接入哪些 IM', LEFT],
    ['放弃修改', LEFT],
    ['要做什么', '\r'],
    ['实例名称', LEFT],
    ['要做什么', DOWN, '\r'],
    ['放弃修改', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  const record = stripAnsi(h.options.prompter.transcript.join(''));
  assert.doesNotMatch(record, /↩|新建一个实例|接入哪些 IM|实例名称/);
  assert.equal(record.match(/要做什么 · 修改 ASD \(asd\)/g).length, 1);
});

test('← while the Feishu code waits stops the registration and goes back; nothing is made', async () => {
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const output = new PassThrough();
  output.resume();
  const prompter = new Prompter({ input, output });
  let aborted = false;
  const register = (options) => new Promise((_resolve, reject) => {
    options.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=A', expireIn: 600 });
    options.signal.addEventListener('abort', () => { aborted = true; reject({ code: 'abort', description: 'aborted' }); });
  });
  setTimeout(() => input.write('\x1b[D'), 20);
  await assert.rejects(registerApp({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, scopes: { tenant: [], user: [] }, register, canGoBack: true }),
    { name: 'GoBack' });
  assert.equal(aborted, true);
});

test('setup asks for the full permission.json scope set', () => {
  const scopes = larkScopes();
  assert.ok(scopes.tenant.includes('im:message.group_msg'));
  assert.ok(scopes.user.includes('im:message.group_msg:get_as_user'));
  assert.ok(scopes.tenant.length > 100 && scopes.user.length > 100);
});

test('a bot-only app asks for no user scopes, and searches as itself', () => {
  const owner = larkScopes();
  const bot = larkScopes('bot');
  for (const scope of OWNER_MESSAGE_SCOPES) {
    assert.ok(owner.user.includes(scope), `${scope} is asked for by default`);
    assert.ok(!bot.user.includes(scope), `${scope} is not asked for`);
  }
  assert.deepEqual(bot.user, []);
  assert.ok(!owner.tenant.includes('search:message'));
  assert.deepEqual(bot.tenant, [...owner.tenant, 'search:message']);
});

// The Feishu/Lark connection as setup hands it over, recorded.
function recordLark(h, result = {}) {
  const given = [];
  h.options.connect.lark = async (options) => {
    given.push(options);
    h.calls.push(['lark', options.plan.id, options.profile]);
    return { profile: options.profile, ownerOpenId: 'ou_owner', ...result };
  };
  return given;
}

test('a new instance can create or pick a Feishu bot through one scan entry', async (t) => {
  //                   name role ws  runtime IMs  feishu: create or pick  access  confirm
  const h = harness(t, ['', '',  '', '1',    '1', '',                     '',     'y']);
  const given = recordLark(h);
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(given[0].source, 'select');
  assert.equal(given[0].app, null);
  assert.match(h.written(), /飞书机器人\n  1\) 扫码创建或选择机器人.*\n  2\) 手动填 App ID 和 App Secret/);
  const { tenant, user } = larkScopes();
  assert.match(h.written(), new RegExp(`确认页会列出要给它补的权限（最多 ${tenant.length + user.length} 个）[^\\n]*它要是有版本正在审核，会先被撤回。不确认就什么都不改。`));
  assert.match(h.written(), /同一个飞书应用不能两处同时收消息[\s\S]*OpenViking SuperAgent 只接用长连接接收消息的机器人：用 webhook 的，先在开放平台「事件与回调」把事件和回调都改成长连接/);
  assert.match(h.written(), /飞书机器人\s+扫码创建或选择机器人\n/);
  assert.match(h.written(), /接下来扫码：飞书 2 次/);
});

test('typing the App ID and App Secret is a question like the others: checked at once, one scan left', async (t) => {
  //                   name role ws  runtime IMs  feishu: by hand  App ID     secret  tenant  reads-as-you  confirm
  const h = harness(t, ['', '',  '', '1',    '1', '2',             'cli_abc', 'sec',  '2',    '',           'y']);
  const given = recordLark(h);
  const checked = [];
  h.options.fetchImpl = async (url, init) => {
    if (!url.endsWith('/tenant_access_token/internal')) return { json: async () => ({ code: 99991672, msg: 'no permission' }) };
    checked.push([url, JSON.parse(init.body)]);
    return { json: async () => ({ code: 0, tenant_access_token: 't' }) };
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(checked, [['https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal', { app_id: 'cli_abc', app_secret: 'sec' }]]);
  assert.equal(given[0].source, 'manual');
  assert.deepEqual(given[0].app, { appId: 'cli_abc', appSecret: 'sec', brand: 'lark', ownerOpenId: null });
  const output = h.written();
  assert.ok(output.indexOf('App ID 和 App Secret 没问题') < output.indexOf('将添加实例'), 'checked before the confirmation');
  assert.match(output, /飞书机器人\s+应用 cli_abc\n/);
  assert.match(output, /接下来扫码：飞书 1 次/);
  assert.match(output, /同一个飞书应用不能两处同时收消息/);
  assert.doesNotMatch(output, /确认页会列出/, 'typed in, the app is not changed');
  assert.doesNotMatch(JSON.stringify(h.manifest()), /sec"/);
});

test('Feishu is offered with the account it needs; a scan by one that cannot run bots comes back to the confirmation with the answers kept', async (t) => {
  //                   name    role ws  runtime IMs  feishu  reads-as-you  confirm  confirm again
  const h = harness(t, ['小V', '',  '', '1',    '1', '',     '',           'y',     'y']);
  const notice = '飞书不给应用 cli_doubao 发访问凭证：豆包账号';
  let tries = 0;
  h.options.connect.lark = async ({ plan, profile }) => {
    tries += 1;
    h.calls.push(['lark', plan.id, profile]);
    if (tries === 1) throw new GoBack(notice);
    return { profile, ownerOpenId: 'ou_owner' };
  };
  assert.equal(await setupCommand(h.options), 0);
  const output = h.written();
  assert.match(output, /1\) 飞书 {2}手机号注册的飞书账号（注册时会建一个免费企业，你是管理员）或公司的飞书账号；用豆包账号登录的飞书不行\n/);
  // Said after the screen comes back to the confirmation, then asked again.
  assert.match(output, new RegExp(`⚠ ${notice}\\n[\\s\\S]*将添加实例 primary[\\s\\S]*开始扫码？`));
  assert.equal(h.manifest().agents[0].displayName, '小V');
  assert.deepEqual(h.calls.map((call) => call[0]), ['lark', 'lark', 'start', ...(capabilities.console ? ['start'] : []), 'greet']);
});

test('changing the app to one whose account cannot run bots comes back to the list, saying why, with nothing saved', async (t) => {
  //                    change asd  飞书应用  create  reads-as-you  save  discard
  const h = harness(t, ['2',        '6',      '2',    '',           '11', '12']);
  const before = existing(h, {});
  h.options.connect.lark = async () => { throw new GoBack('飞书不给应用 cli_doubao 发访问凭证'); };
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /⚠ 飞书不给应用 cli_doubao 发访问凭证\n[\s\S]*6\) 飞书应用\s+扫码创建或选择机器人（已改）/);
  assert.match(h.written(), /已放弃，没有保存任何改动/);
  assert.deepEqual(h.manifest().agents, [before]);
});

test('an App ID typed in whose account cannot run bots is told so, not called wrong', async (t) => {
  //                   name role ws  runtime IMs  by hand  App ID        secret  tenant  again?
  const h = harness(t, ['', '',  '', '1',    '1', '2',     'cli_doubao', 's',    '',     'n']);
  h.options.fetchImpl = async () => ({ json: async () => ({ code: 21001, msg: 'access denied by access control policy' }) });
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  const output = h.written();
  assert.match(output, /平台不给这个应用发访问凭证\n  ⚠ 飞书不给应用 cli_doubao 发访问凭证（tenant_access_token failed: code=21001 access denied by access control policy）：它所在的飞书账号不能运行机器人，用豆包账号登录的飞书就是这样。换一个手机号注册的飞书账号（注册时会建一个免费企业，你是管理员）或公司的飞书账号下的应用/);
  assert.doesNotMatch(output, /App ID 或 App Secret 不对/);
});

test('an instance with Feishu can switch to another app; the bot takes the app\'s name unless the owner keeps theirs', async (t) => {
  //                    change asd  飞书应用  pick existing  reads-as-you  save  call it 小助手
  const h = harness(t, ['2',        '6',      '2',           '',           '11', 'y']);
  const before = existing(h, {});
  fs.mkdirSync(path.join(h.home, '.ov-superagent'), { recursive: true });
  const given = recordLark(h, { name: '小助手' });
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /6\) 飞书应用\s+扫码创建或选择机器人（已改）/);
  assert.match(h.written(), /将修改 ASD \(asd\)：\n  换飞书应用：扫码创建或选择机器人（需要扫码）\n/);
  assert.match(h.written(), /接下来扫码：飞书 2 次/);
  assert.deepEqual([given[0].source, given[0].profile], ['select', 'superagent-asd']);
  assert.match(h.written(), /这个机器人在飞书里叫「小助手」，OpenViking SuperAgent 里也这么叫它？（选否就还叫「ASD」）/);
  assert.deepEqual(h.manifest().agents, [{ ...before, displayName: '小助手' }]);
  assert.deepEqual(h.calls.map((call) => call.slice(0, 2)), [['lark', 'asd'], ['restart', 'asd'], ['greet', 'ou_owner']]);

  // A bot long called something else keeps that name.
  const keeping = harness(t, ['2', '6', '2', '', '11', 'n']);
  const kept0 = existing(keeping, {});
  recordLark(keeping, { name: '小助手' });
  assert.equal(await setupCommand(keeping.options), 0);
  assert.deepEqual(keeping.manifest().agents, [kept0]);
  assert.match(keeping.calls.find(([kind]) => kind === 'greet')[2], /我是 ASD/);
  assert.match(keeping.calls.find(([kind]) => kind === 'greet')[2], /\n\n使用 \/help 了解如何使用命令。$/);

  // Keeping the app connects nothing.
  const kept = harness(t, ['2', '6', '1', '11']);
  existing(kept, {});
  assert.equal(await setupCommand(kept.options), 0);
  assert.match(kept.written(), /没有改动/);
  assert.deepEqual(kept.calls, []);
});

test('a new Feishu bot asks for full or bot-only access; bot-only is saved', async (t) => {
  //                   name role ws  runtime IMs  feishu  access: bot-only  confirm
  const h = harness(t, ['', '',  '', '1',    '1', '',     '2',              'y']);
  const given = recordLark(h);
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /授予 OpenViking SuperAgent 哪些飞书权限？[\s\S]*完整用户权限（默认）[\s\S]*仅机器人权限/);
  assert.match(h.written(), /飞书机器人\s+扫码创建或选择机器人（仅机器人权限）/);
  assert.match(h.written(), /接下来扫码：飞书 1 次/);
  assert.deepEqual([given[0].source, given[0].access], ['select', 'bot']);
  assert.equal(h.manifest().agents[0].larkMessageAccess, 'bot');
  // No user login tells the daemon its owner: who confirmed the scan does.
  assert.equal(h.manifest().agents[0].larkOwnerOpenId, 'ou_owner');

  // Allowing it, the default, leaves the manifest as it always was.
  const allowed = harness(t, ['', '', '', '1', '1', '', '', 'y']);
  const allowedGiven = recordLark(allowed);
  assert.equal(await setupCommand(allowed.options), 0);
  assert.equal(allowedGiven[0].access, 'owner');
  assert.equal('larkMessageAccess' in allowed.manifest().agents[0], false);
  assert.equal('larkOwnerOpenId' in allowed.manifest().agents[0], false);

  // Without Feishu there is nothing to ask.
  const weixin = harness(t, ['', '', '', '1', '2', 'y']);
  assert.equal(await setupCommand(weixin.options), 0);
  assert.doesNotMatch(weixin.written(), /以你的身份搜索和读取/);
});

test('an instance keeps how its app reads; another app is asked again, starting from the current answer', async (t) => {
  // Kept: nothing is asked, and it still reads only its own chats.
  const kept = harness(t, ['2', '1', 'Renamed', '11']);
  const before = existing(kept, { larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_kept' });
  assert.equal(await setupCommand(kept.options), 0);
  assert.doesNotMatch(kept.written(), /以你的身份搜索和读取/);
  assert.deepEqual(kept.manifest().agents, [{ ...before, displayName: 'Renamed' }]);

  // Another app: its owner is whoever confirmed that app's scan.
  //                         change asd  飞书应用  pick existing  reads-as-you (as it was)  save  call it 小助手
  const switched = harness(t, ['2',        '6',      '2',           '',                       '11', 'n']);
  const was = existing(switched, { larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_kept' });
  const given = recordLark(switched, { name: '小助手' });
  assert.equal(await setupCommand(switched.options), 0);
  assert.equal(given[0].access, 'bot');
  assert.deepEqual(switched.manifest().agents, [{ ...was, larkOwnerOpenId: 'ou_owner' }]);

  // Allowed this time: the next app reads as the owner, whose login names them.
  const widened = harness(t, ['2', '6', '2', '1', '11', 'n']);
  existing(widened, { larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_kept' });
  recordLark(widened, { name: '小助手' });
  assert.equal(await setupCommand(widened.options), 0);
  assert.equal('larkMessageAccess' in widened.manifest().agents[0], false);
  assert.equal('larkOwnerOpenId' in widened.manifest().agents[0], false);
});

test('ticking Feishu on an instance that had none asks where its bot comes from, right away', async (t) => {
  //                    change asd  IMs  lark+weixin  create or pick  access  save
  const h = harness(t, ['2',        '5', '1,2',       '1',             '',     '11']);
  const before = existing(h, { channel: 'weixin', connectors: ['weixin'], profile: undefined });
  const given = recordLark(h);
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(given[0].source, 'select');
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'weixin'], profile: 'superagent-asd' }]);
  assert.doesNotMatch(h.written(), /不换，用现在的应用/, 'there is no current app to keep');
});

test('an App ID typed in for a bot on a webhook is refused there, and another one can be typed', async (t) => {
  //                   name role ws  runtime IMs  by hand  App ID      secret  tenant  another?  App ID      secret  tenant  reads-as-you  confirm
  const h = harness(t, ['', '',  '', '1',    '1', '2',     'cli_hook', 's1',   '',     'y',      'cli_good', 's2',   '',     '',           'y']);
  const given = recordLark(h);
  h.options.fetchImpl = async (url, init = {}) => ({ json: async () => {
    if (url.endsWith('/tenant_access_token/internal')) return { code: 0, tenant_access_token: `t-${JSON.parse(init.body).app_id}` };
    const hooked = init.headers.authorization === 'Bearer t-cli_hook';
    if (url.includes('/applications/me?')) {
      return { code: 0, data: { app: { app_id: 'x', scopes: [],
        callback_info: { callback_type: hooked ? 'webhook' : 'websocket', subscribed_callbacks: ['card.action.trigger'] } } } };
    }
    return { code: 0, bot: { activate_status: 2 } };
  } });
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /这个机器人的卡片回调走 webhook，事件多半也是，OpenViking SuperAgent 接不了[\s\S]*换一个应用？/);
  assert.equal(given[0].app.appId, 'cli_good');
});

test('the listener sees a Feishu message that arrives after it was made, and nothing older', async () => {
  const asked = [];
  const pages = [[], [{ id: 8, kind: 'message.sent', metadata: { source: 'lark' } }],
    [{ id: 9, kind: 'message.received', metadata: { source: 'weixin' } }], [{ id: 10, kind: 'message.received', metadata: { source: 'lark' } }]];
  const fetchImpl = async (url) => {
    asked.push(new URL(url).search);
    assert.ok(url.startsWith('http://127.0.0.1:3738/api/activity?'));
    const activities = url.endsWith('limit=1') ? [{ id: 7, kind: 'message.received', metadata: { source: 'lark' } }] : pages.shift();
    return { ok: true, json: async () => ({ activities }) };
  };
  const listener = await larkMessageListener({ port: 3738, fetchImpl, intervalMs: 1 });
  assert.equal(await listener.wait(new AbortController().signal), true);
  assert.deepEqual(asked, ['?limit=1', '?after=7&limit=100', '?after=7&limit=100', '?after=8&limit=100', '?after=9&limit=100']);

  // Not answering when made: the first answer is the starting point. Aborted: false.
  let up = false;
  const late = await larkMessageListener({ port: 3738, intervalMs: 1, fetchImpl: async (url) => {
    if (!up) { up = true; throw new Error('ECONNREFUSED'); }
    return { ok: true, json: async () => ({ activities: url.endsWith('limit=1') ? [{ id: 3, kind: 'message.received', metadata: { source: 'lark' } }] : [] }) };
  } });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  assert.equal(await late.wait(controller.signal), false, 'what was there before does not count');
});

test('on a terminal, setup asks the owner to reply on Feishu and waits; s skips and leaves the checklist', async (t) => {
  for (const arrives of [true, false]) {
    const h = terminalHarness(t);
    h.options.listen = async ({ port }) => {
      h.calls.push(['listen', port]);
      return { wait: (signal) => (arrives ? Promise.resolve(true)
        : new Promise((resolve) => signal.addEventListener('abort', () => resolve(false)))) };
    };
    const driving = h.drive([
      ['机器人名字', RIGHT], ['它的角色', RIGHT], ['工作目录', RIGHT], ['Agent 运行时', RIGHT], ['接入哪些 IM', RIGHT], ['飞书机器人', RIGHT],
      ['授予 OpenViking', RIGHT], ['开始扫码', '\r'], ['确认它收得到你的消息', ...(arrives ? [] : ['s'])],
    ]);
    assert.equal(await setupCommand(h.options), 0);
    await driving;
    const screen = stripAnsi(h.screen());
    assert.deepEqual(h.calls.map(([kind]) => kind), ['lark', 'start', ...(capabilities.console ? ['start'] : []), 'listen', 'greet']);
    assert.deepEqual(h.calls.find(([kind]) => kind === 'listen'), ['listen', 3738]);
    // A new AI colleague that may not read the owner's chats opens with its
    // onboarding's offer to take work (daemon onboarding.mjs colleague-tour).
    assert.match(screen, /它在飞书里问你有没有活想交给它：回它一句（比如“你先演示一下”），也确认它收得到你的消息/);
    if (arrives) {
      assert.match(screen, /收到你的消息了，飞书这条路是通的/);
      assert.match(screen, /飞书：已经收到你的消息，接着聊就行/);
    } else {
      assert.match(screen, /跳过了；之后它要是收不到你的消息，按下面查：\n {4}1\. 开放平台「事件与回调」里，事件订阅方式是长连接/);
      assert.ok(screen.includes(`4. 运行 ${superagentCommand(h.options.env)} logs primary 看飞书连接有没有报错`));
      assert.match(screen, /飞书：它在私聊里问你有没有活想交给它，回它就行/);
    }
  }
});

// lark-cli as connectLark uses it, recorded.
function fakeLarkCli(profiles = []) {
  const calls = [];
  return {
    calls,
    profiles: async () => profiles,
    configureProfile: async ({ profile, appId }) => { calls.push(['profile', profile, appId]); },
    logoutUser: async ({ profile }) => { calls.push(['logout', profile]); },
    beginUserLogin: async ({ scopes }) => { calls.push(['login', scopes]); return { url: 'https://accounts.feishu.cn/x', deviceCode: 'd' }; },
    finishUserLogin: async () => {},
    userIdentity: async () => ({ openId: 'ou_owner', available: true, grantedAt: new Date().toISOString() }),
    userOpenId: async () => 'ou_owner',
    userScopes: async () => null,
  };
}

// The platform as a picked app's own token sees it: some scopes, its callbacks on a webhook, no message event.
function pickedApp(granted, { pending = false, callbacks = { callback_type: 'websocket', subscribed_callbacks: [] } } = {}) {
  return async (url) => ({ json: async () => {
    if (url.endsWith('/tenant_access_token/internal')) return { code: 0, tenant_access_token: 't' };
    if (url.includes('/applications/me?')) {
      return { code: 0, data: { app: { app_id: 'cli_old', app_name: '小助手', online_version_id: 'oav_1', unaudit_version_id: pending ? 'oav_2' : '',
        scopes: granted, callback_info: callbacks } } };
    }
    if (url.includes('/app_versions/')) return { code: 0, data: { app_version: { event_infos: [] } } };
    return { code: 0, bot: { activate_status: 2, app_name: '小助手' } };
  } });
}

function pipePrompter(answers) {
  const input = new PassThrough();
  input.end(answers.map((line) => `${line}\n`).join(''));
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  return { prompter: new Prompter({ input, output }), written: () => written };
}

test('reconnecting a full-user profile as bot-only clears its old login before reconfiguring it', async () => {
  const scopes = larkScopes('bot');
  const granted = [...scopes.tenant.map((scope) => ({ scope, token_types: ['tenant'] })),
    ...larkScopes().user.map((scope) => ({ scope, token_types: ['user'] }))];
  let addons;
  const register = async (options) => {
    addons = options.addons;
    return { client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } };
  };
  let login = larkScopes().user;
  const larkCli = {
    ...fakeLarkCli(),
    userScopes: async () => login,
    logoutUser: async ({ profile }) => { larkCli.calls.push(['logout', profile]); login = null; },
  };
  const { prompter, written } = pipePrompter([]);
  await connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, larkCli, fetchImpl: pickedApp(granted),
    profile: 'superagent-asd', source: 'select', access: 'bot', register });
  assert.deepEqual(addons.scopes, scopes);
  // The app may still carry old user scopes, but setup removes the saved user
  // login before writing the selected app to the profile.
  assert.deepEqual(larkCli.calls, [
    ['logout', 'superagent-asd'], ['profile', 'superagent-asd', 'cli_old'], ['logout', 'superagent-asd'],
  ]);
  assert.equal(login, null);
  assert.doesNotMatch(written(), /第 2 次扫码|等待授权/);
  assert.match(written(), /已删除 superagent-asd 本地保存的用户登录/);
  assert.match(written(), /飞书已接好（仅机器人权限）/);
  assert.doesNotMatch(written(), /用于搜索和读历史/);
});

test('a new bot-only profile also clears a user login inherited from the selected app', async () => {
  const scopes = larkScopes('bot');
  const granted = [...scopes.tenant.map((scope) => ({ scope, token_types: ['tenant'] })),
    ...larkScopes().user.map((scope) => ({ scope, token_types: ['user'] }))];
  let configured = false;
  let sharedLogin = larkScopes().user;
  const larkCli = {
    ...fakeLarkCli(),
    userScopes: async () => (configured ? sharedLogin : null),
    configureProfile: async ({ profile, appId }) => { larkCli.calls.push(['profile', profile, appId]); configured = true; },
    logoutUser: async ({ profile }) => {
      larkCli.calls.push(['logout', profile]);
      if (configured) sharedLogin = null;
    },
  };
  const register = async () => ({ client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } });
  const { prompter, written } = pipePrompter([]);
  await connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, larkCli, fetchImpl: pickedApp(granted),
    profile: 'superagent-fresh', source: 'select', access: 'bot', register });
  assert.deepEqual(larkCli.calls, [
    ['logout', 'superagent-fresh'], ['profile', 'superagent-fresh', 'cli_old'], ['logout', 'superagent-fresh'],
  ]);
  assert.equal(sharedLogin, null);
  assert.match(written(), /已删除 superagent-fresh 本地保存的用户登录/);
});

test('bot-only is not reported while a user login is still there after the logout', async () => {
  const scopes = larkScopes('bot');
  const granted = scopes.tenant.map((scope) => ({ scope, token_types: ['tenant'] }));
  const larkCli = {
    ...fakeLarkCli(),
    // lark-cli says the logout went through, yet the profile still has a user login.
    userScopes: async () => larkScopes().user,
    logoutUser: async ({ profile }) => { larkCli.calls.push(['logout', profile]); return true; },
  };
  const register = async () => ({ client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } });
  const { prompter, written } = pipePrompter([]);
  await assert.rejects(connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, larkCli, fetchImpl: pickedApp(granted),
    profile: 'superagent-asd', source: 'select', access: 'bot', register }), /superagent-asd 的用户登录没有删掉/);
  assert.doesNotMatch(written(), /飞书已接好/);
});

test('connecting a picked app: another instance on it is a warning, what it lacks is named, and only its user scopes are asked for', async () => {
  const scopes = larkScopes();
  const granted = [...scopes.tenant.slice(2).map((scope) => ({ scope, token_types: ['tenant'] })),
    ...scopes.user.slice(0, 2).map((scope) => ({ scope, token_types: ['user'] }))];
  const register = async (options) => {
    assert.equal('createOnly' in options, false);
    return { client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } };
  };
  const others = [{ id: 'other', displayName: 'Other', profile: 'superagent-other' }, { id: 'third', displayName: 'Third', profile: 'superagent-third' }];
  const larkCli = fakeLarkCli([{ name: 'superagent-other', appId: 'cli_old' }, { name: 'superagent-third', appId: 'cli_else' }, { name: 'mine', appId: 'cli_old' }]);
  const { prompter, written } = pipePrompter(['y']);
  const result = await connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, larkCli, fetchImpl: pickedApp(granted, { pending: true }),
    profile: 'superagent-new', source: 'select', others, register });
  assert.deepEqual(result, { profile: 'superagent-new', ownerOpenId: 'ou_owner', name: '小助手' });
  const output = written();
  assert.match(output, /实例 Other \(other\) 也在用应用 cli_old：同时运行时，每条消息只会随机推给其中一个实例。/);
  assert.match(output, /应用有一个新版本在等管理员审核：下面缺的可能就在里面，审核通过后生效。\n.*有 \d+ 个权限没开通/);
  assert.match(output, /没有订阅接收消息事件（im\.message\.receive_v1）：机器人收不到消息/);
  assert.match(output, /没有订阅文档评论事件（drive\.notice\.comment_add_v1）：在飞书文档的评论里 @ 机器人，它收不到/);
  assert.match(output, /卡片回调（card\.action\.trigger）没有用长连接订阅/);
  assert.match(output, /之后运行 ovsa setup 可以扫码补齐/);
  assert.doesNotMatch(output, /事件走长连接还是 webhook 读不到/, 'a scanned app had its events set by the platform');
  assert.deepEqual(larkCli.calls, [['profile', 'superagent-new', 'cli_old'], ['login', scopes.user.slice(0, 2)]]);

  // Declining goes back to the questions, before the profile is written.
  const declined = fakeLarkCli([{ name: 'superagent-other', appId: 'cli_old' }]);
  const refusing = pipePrompter(['n']);
  await assert.rejects(connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter: refusing.prompter, larkCli: declined,
    fetchImpl: pickedApp(granted), profile: 'superagent-new', source: 'select', others, register }), { name: 'GoBack' });
  assert.deepEqual(declined.calls, []);

  // A bot on a webhook is refused before anything is asked or written; why
  // goes back with it, for setup to say where it comes back to.
  const hooked = fakeLarkCli([{ name: 'superagent-other', appId: 'cli_old' }]);
  const refused = pipePrompter([]);
  await assert.rejects(connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter: refused.prompter, larkCli: hooked,
    fetchImpl: pickedApp(granted, { callbacks: { callback_type: 'webhook', subscribed_callbacks: ['card.action.trigger'] } }),
    profile: 'superagent-new', source: 'select', others, register }),
  (error) => error.name === 'GoBack' && /这个机器人的卡片回调走 webhook，事件多半也是，OpenViking SuperAgent 接不了/.test(error.notice));
  assert.doesNotMatch(refused.written(), /仍然用这个应用/);
  assert.deepEqual(hooked.calls, []);
});

// The platform as an app of a Doubao-account Feishu sees it: the app is
// there, its token never is.
const policyRefused = async (url) => ({ json: async () => (url.endsWith('/tenant_access_token/internal')
  ? { code: 21001, msg: 'access denied by access control policy' } : { code: 0 }) });

test('an app made by an account that cannot run bots goes back to the questions, saying why; nothing is written', async () => {
  const larkCli = fakeLarkCli();
  const { prompter, written } = pipePrompter([]);
  const register = async () => ({ client_id: 'cli_doubao', client_secret: 's', user_info: { open_id: 'ou_doubao', tenant_brand: 'feishu' } });
  const error = await connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, larkCli, fetchImpl: policyRefused, profile: 'superagent-new',
    source: 'create', register }).then(() => null, (rejected) => rejected);
  assert.equal(error?.name, 'GoBack');
  assert.match(error.notice, /飞书不给应用 cli_doubao 发访问凭证（tenant_access_token failed: code=21001 access denied by access control policy）：它所在的飞书账号不能运行机器人，用豆包账号登录的飞书就是这样。这个应用已经建好但用不了，可以在开放平台删掉。用手机号注册的飞书账号（注册时会建一个免费企业，你是管理员）或公司的飞书账号重新扫码，或者回去不接飞书/);
  assert.match(written(), /已创建应用 cli_doubao/);
  assert.deepEqual(larkCli.calls, [], 'no profile, no owner authorization');

  // Picked, not made: there is nothing new to delete.
  const picked = await connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter: pipePrompter([]).prompter, larkCli: fakeLarkCli(),
    fetchImpl: policyRefused, profile: 'superagent-new', source: 'select', register }).then(() => null, (rejected) => rejected);
  assert.equal(picked?.name, 'GoBack');
  assert.doesNotMatch(picked.notice, /已经建好/);
});

test('connecting an app typed in: no scan for it, and how its events arrive is left to check', async () => {
  const scopes = larkScopes();
  const granted = [...scopes.tenant, ...scopes.user].map((scope) => ({ scope, token_types: scopes.tenant.includes(scope) ? ['tenant', 'user'] : ['user'] }));
  const larkCli = fakeLarkCli();
  const { prompter, written } = pipePrompter([]);
  const register = async () => { throw new Error('no scan for an app typed in'); };
  const result = await connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, larkCli, fetchImpl: pickedApp(granted), profile: 'superagent-new',
    source: 'manual', app: { appId: 'cli_old', appSecret: 's', brand: 'feishu', ownerOpenId: null }, register });
  assert.equal(result.ownerOpenId, 'ou_owner');
  const output = written();
  assert.match(output, /用应用 cli_old/);
  assert.match(output, /权限核对通过/);
  assert.match(output, /事件走长连接还是 webhook 读不到/);
  assert.match(output, /缺的在飞书开放平台给应用补上；你是应用的所有者或管理员的话，也可以之后运行 ovsa setup 扫码补齐/);
  assert.match(output, /扫码授权 OpenViking SuperAgent 使用你的完整用户权限/);
  assert.doesNotMatch(output, /第 1 次扫码|第 2 次扫码/);
});

test('the ovsa command prints usage, and upgrade lists the configured targets', (t) => {
  const bin = fileURLToPath(new URL('../bin/ov-superagent.mjs', import.meta.url));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-help-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, OV_SUPERAGENT_LANG: 'zh' };
  const help = spawnSync(process.execPath, [bin, 'help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /ovsa <命令>[\s\S]*setup[\s\S]*upgrade/);
  const english = spawnSync(process.execPath, [bin, '--lang', 'en', 'help'], { encoding: 'utf8', env });
  assert.match(english.stdout, /ovsa <command>[\s\S]*setup[\s\S]*--lang <zh\|en>/);
  assert.doesNotMatch(english.stdout, /[一-龥]/);
  const wrong = spawnSync(process.execPath, [bin, '--lang', 'fr', 'help'], { encoding: 'utf8', env });
  assert.equal(wrong.status, 2);
  assert.equal(wrong.stderr, '--lang 只能是 zh 或 en\n');
  // --lang is kept; alone it only switches.
  const { OV_SUPERAGENT_LANG, ...plain } = env;
  const switched = spawnSync(process.execPath, [bin, '--lang', 'en'], { encoding: 'utf8', env: plain });
  assert.equal(switched.stdout, 'The interface language is now English\n');
  assert.equal(fs.readFileSync(path.join(home, '.ov-superagent', 'language'), 'utf8'), 'en\n');
  assert.match(spawnSync(process.execPath, [bin, 'help'], { encoding: 'utf8', env: plain }).stdout, /ovsa <command>/);
  const unknown = spawnSync(process.execPath, [bin, 'nope'], { encoding: 'utf8', env });
  assert.equal(unknown.status, 2);
  const upgrade = spawnSync(process.execPath, [bin, 'upgrade', 'beta', 'extra'], {
    encoding: 'utf8',
    env: { ...process.env, OV_SUPERAGENT_CONSOLE_TARGETS_JSON: JSON.stringify({
      beta: { app: 'superagent-beta', readyUrl: 'http://127.0.0.1:3740/ready' },
    }) },
  });
  if (capabilities.upgrade) {
    assert.equal(upgrade.status, 2);
    assert.equal(upgrade.stderr, 'usage: ovsa upgrade [beta|all] [--wait]\n');
  } else {
    assert.equal(upgrade.status, 1);
    assert.equal(upgrade.stderr, 'Automatic release upgrades are not available on this platform. Run the installer again, then run ovsa restart.\n');
  }
});

test('when the scan confirmation never arrives, m switches to typing the App ID and Secret, checked with the platform', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  const prompter = new Prompter({ input, output });
  let polls = 0;
  let aborted = false;
  // A registration whose confirmation never arrives, until setup gives up on it.
  const register = (options) => new Promise((_resolve, reject) => {
    options.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=A', expireIn: 600 });
    const timer = setInterval(() => { polls += 1; options.onStatusChange({ status: 'polling' }); }, 2);
    options.signal.addEventListener('abort', () => { clearInterval(timer); aborted = true; reject({ code: 'abort', description: 'aborted' }); });
  });
  const tried = [];
  const fetchImpl = async (url, init) => {
    if (!url.endsWith('/tenant_access_token/internal')) return { json: async () => ({ code: 99991672, msg: 'no permission' }) };
    const { app_id: appId, app_secret: secret } = JSON.parse(init.body);
    tried.push([url, appId]);
    return { json: async () => (secret === 'the-secret' ? { code: 0, tenant_access_token: 't' } : { code: 10014, msg: 'app secret invalid' }) };
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  const typing = (async () => {
    while (polls < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    input.write('m');
    // A wrong secret first: the platform refuses it, and the App ID is kept for the second try.
    for (const line of ['cli_abc123\r', 'wrong\r', '\r', 'y\r', '\r', 'the-secret\r', '\r']) {
      await pause();
      input.write(line);
    }
  })();
  const app = await registerApp({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, scopes: { tenant: [], user: [] }, register, fetchImpl });
  await typing;
  assert.equal(aborted, true, 'the abandoned registration stops polling');
  assert.deepEqual(app, { appId: 'cli_abc123', appSecret: 'the-secret', brand: 'feishu', ownerOpenId: null });
  assert.deepEqual(tried.map(([, appId]) => appId), ['cli_abc123', 'cli_abc123']);
  assert.ok(tried.every(([url]) => url === 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal'));
  assert.match(written, /打开刚创建的应用/);
  assert.match(written, /平台不认这组凭证（tenant_access_token failed: code=10014 app secret invalid）/);
  assert.doesNotMatch(written, /the-secret|wrong/);
});

const ENGLISH_RUNTIMES = RUNTIMES.map((runtime) => ({ ...runtime, note: 'ok' }));

test('English setup offers QQ and describes credentials and private-chat binding', async (t) => {
  const h = harness(t, ['QQ Agent', '', '', '1', '6', 'y'], { runtimes: ENGLISH_RUNTIMES });
  h.options.env.OV_SUPERAGENT_LANG = 'en';
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.manifest().agents[0].channel, 'qq');
  assert.equal(h.calls[0][0], 'qq');
  assert.doesNotMatch(h.written(), /[一-鿿]|undefined/);
  assert.match(h.written(), /Next, connecting: QQ AppID \/ AppSecret \+ private-chat verification code/);
  assert.match(h.written(), /QQ: Message the bot you just bound/);
});

test('English setup offers OneBot as a QQ of its own, last in the list, and says how groups are followed', async (t) => {
  const h = harness(t, ['OB Agent', '', '', '1', '7', 'y'], { runtimes: ENGLISH_RUNTIMES });
  h.options.env.OV_SUPERAGENT_LANG = 'en';
  h.options.connect.onebot = async ({ plan }) => {
    assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
    h.calls.push(['onebot', plan.dataDir]);
  };
  assert.equal(await setupCommand(h.options), 0);
  const [agent] = h.manifest().agents;
  assert.equal(agent.channel, 'onebot'); assert.deepEqual(agent.connectors, ['onebot']);
  assert.equal(agent.profile, undefined);
  assert.equal(h.calls[0][0], 'onebot');
  assert.doesNotMatch(h.written(), /[一-鿿]|undefined/);
  assert.match(h.written(), /QQ \(OneBot\).*an ordinary QQ account logged in to NapCat, LLOneBot or Lagrange/);
  assert.match(h.written(), /Next, connecting: QQ \(OneBot\) WebSocket address \+ access token \+ a code in a private message/);
  assert.match(h.written(), /QQ \(OneBot\): Message the account in a private QQ chat; it follows every group it is in, and \S+[\\/]onebot[\\/]config\.json can set a group to "off"/);
});

test('setup says what an existing OneBot policy file decides instead of the default', async (t) => {
  const h = harness(t, ['OB Agent', '', '', '1', '7', 'y'], { runtimes: ENGLISH_RUNTIMES });
  h.options.env.OV_SUPERAGENT_LANG = 'en';
  h.options.connect.onebot = async ({ plan }) => {
    fs.mkdirSync(path.join(plan.dataDir, 'onebot'), { recursive: true });
    fs.writeFileSync(path.join(plan.dataDir, 'onebot', 'config.json'), '{"groups": {"*": "off"}}\n');
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /QQ \(OneBot\): Message the account in a private QQ chat; groups \S+[\\/]onebot[\\/]config\.json does not name are "off", and a group it names follows its own entry/);
  assert.doesNotMatch(h.written(), /follows every group/);
});

test('in English, a first setup says it all in English, and the bot says hello in English', async (t) => {
  //                   name   role  workspace  runtime IMs    channel feishu reads-as-you confirm
  const h = harness(t, ['Vee', '',   '',        '1',    '1,2', '1',    '',    '',          'y'], { runtimes: ENGLISH_RUNTIMES });
  h.options.env.OV_SUPERAGENT_LANG = 'en';
  assert.equal(await setupCommand(h.options), 0);
  const text = h.written();
  assert.doesNotMatch(text, /[一-鿿]/);
  assert.match(text, /^OpenViking SuperAgent setup: add, change or remove the agent instances on this machine\.\n\n  ✔ Built in  Pi\n    Found     Codex\n/);
  // The runtime menu says which runtimes are built in beside them, not in their names.
  assert.match(text, /\d\) Pi  built in · ok\n/);
  assert.match(text, /Primary channel \(where the bot reaches you first, e\.g\. new-mail alerts\)/);
  assert.match(text, /Next, scanning: Feishu\/Lark 2 scans, WeChat 1 scan; the instance is saved after the scans are done/);
  // A new AI colleague that may not read the owner's chats opens with its onboarding (daemon onboarding.mjs).
  assert.match(text, /Vee \(primary\) is ready\.\n  Feishu\/Lark: In your chat it asks whether you have something to hand it; just answer\n  WeChat: Say "hi" to it first/);
  const [, , hello] = h.calls.find(([kind]) => kind === 'greet');
  assert.match(hello, /^Hi, I'm Vee, your AI partner 👋 I can work on things in the background and keep chatting with you meanwhile\. .* reply "show me" and I'll give myself a small job to show you\.$/);
  // OV_SUPERAGENT_LANG is the owner's own choice, so later commands keep it.
  assert.equal(fs.readFileSync(path.join(h.home, '.ov-superagent', 'language'), 'utf8'), 'en\n');
});

test('with a locale that is not Chinese, a terminal setup asks the language first, once, and keeps it', async (t) => {
  const h = terminalHarness(t);
  h.options.env.LANG = 'en_US.UTF-8';
  // Chinese comes first; this owner takes it.
  const driving = h.drive([['Language / 语言', '\r'], ['机器人名字', '\x03']]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.match(h.screen(), /Language \/ 语言（↑↓ 移动，回车确认）\n\x1b\[\?25l❯ 中文\n {2}English/);
  assert.ok(h.screen().indexOf('Language / 语言') < h.screen().indexOf('OpenViking SuperAgent setup：'), 'asked before anything else is said');
  assert.equal(fs.readFileSync(path.join(h.home, '.ov-superagent', 'language'), 'utf8'), 'zh\n');

  const again = terminalHarness(t);
  again.options.env.LANG = 'en_US.UTF-8';
  fs.mkdirSync(path.join(again.home, '.ov-superagent'), { recursive: true });
  fs.writeFileSync(path.join(again.home, '.ov-superagent', 'language'), 'en\n');
  const drivingAgain = again.drive([['Bot name', '\x03']]);
  await assert.rejects(setupCommand(again.options), { name: 'PromptAborted' });
  await drivingAgain;
  assert.doesNotMatch(again.screen(), /Language/);

  // Without a terminal nothing is asked or kept: Chinese it is.
  const piped = harness(t, ['', '', '', '1', '1', '', '', 'n']);
  piped.options.env.LANG = 'en_US.UTF-8';
  assert.equal(await setupCommand(piped.options), 1);
  assert.ok(piped.written().includes(`什么都没保存；准备好了再运行 ${superagentCommand(piped.options.env)} setup。`));
  assert.equal(fs.existsSync(path.join(piped.home, '.ov-superagent', 'language')), false);
});

test('in English, changing an instance: the list, what a setting says, the changes and the result', async (t) => {
  //                    change asd  IMs  lark+weixin  primary  weixin  save
  const h = harness(t, ['2', '5', '1,2', '7', '2', '11'], { runtimes: ENGLISH_RUNTIMES });
  h.options.env.OV_SUPERAGENT_LANG = 'en';
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'weixin'], channel: 'weixin' }]);
  const text = h.written();
  assert.doesNotMatch(text, /[一-鿿]/);
  assert.match(text, /1\) Bot name\s+ASD\n  2\) Role\s+Keep the current soul\n  3\) Workspace\s+~[\\/]ws\n[\s\S]*  6\) Feishu\/Lark app\s+the current app\n[\s\S]*  10\) Other settings\s+Group chats: every message · all off\n  11\) Save\n  12\) Discard changes/);
  // What a setting says shows above the list drawn after it.
  assert.doesNotMatch(text, /No OpenViking found|Stop using it/);
  assert.match(text, /11\) Save \(2 changes\)/);
  assert.match(text, /Changing ASD \(asd\):\n  Connect WeChat \(needs a scan\)\n  Primary channel: Feishu\/Lark → WeChat\n/);
  assert.match(text, /ASD \(asd\) is updated\.\n  WeChat: Say "hi" to it first/);
});

test('meeting notes: on for the first colleague on Feishu, off for a Q&A bot and for a second instance', async (t) => {
  //                   name role workspace runtime IMs feishu reads-as-you confirm
  const h = harness(t, ['', '',  '',       '3',    '1', '',    '',          'y']);
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.manifest().agents[0].meetingNotes, true);
  assert.match(h.written(), /其他设置\s+群聊回应：有人找它时 · 开着：会议纪要入库（以后在修改实例里调）/);

  const second = harness(t, ['1', '', 'Second', '', '', '3', '1', '', '', 'y']);
  fs.mkdirSync(path.join(second.home, '.ov-superagent'), { recursive: true });
  fs.copyFileSync(path.join(h.home, '.ov-superagent', 'config.json'), path.join(second.home, '.ov-superagent', 'config.json'));
  second.options.allocate = async () => 3739;
  assert.equal(await setupCommand(second.options), 0);
  assert.deepEqual(second.manifest().agents.map(({ id, meetingNotes }) => [id, meetingNotes]), [['primary', true], ['agent2', false]]);

  //                    name role:qa workspace runtime IMs feishu reads-as-you confirm
  const qa = harness(t, ['', '2',    '',       '3',    '1', '',    '',          'y']);
  assert.equal(await setupCommand(qa.options), 0);
  assert.equal(qa.manifest().agents[0].meetingNotes, false);
});

test('meeting notes are read as the owner, so a bot-only Feishu/Lark bot never stores them', async (t) => {
  // A new colleague is off by default when it is bot-only.
  //                   name role workspace runtime IMs feishu access:bot-only confirm
  const h = harness(t, ['', '',  '',       '3',    '1', '',    '2',             'y']);
  recordLark(h);
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.manifest().agents[0].larkMessageAccess, 'bot');
  assert.equal(h.manifest().agents[0].meetingNotes, false);
  assert.doesNotMatch(h.written(), /开着：[^\n]*会议纪要入库/);

  // Switching them on is refused, and nothing changes.
  //                          change asd  other  notes  done  discard
  const refused = harness(t, ['2',        '10',  '1',   '6',  '12']);
  const before = existing(refused, { larkMessageAccess: 'bot' });
  assert.equal(await setupCommand(refused.options), 0);
  assert.match(refused.written(), /会议纪要要以你的身份读取：仅机器人权限下不能开\n[\s\S]*1\) 会议纪要入库\s+关 · /);
  assert.deepEqual(refused.manifest().agents, [before]);
  assert.deepEqual(refused.calls, []);

  // An instance that stores them and moves to a bot-only app switches them off.
  //                        change asd  飞书应用  pick  bot-only  save  call it 小助手
  const moved = harness(t, ['2',        '6',      '2',  '2',      '11', 'n']);
  const was = existing(moved, { meetingNotes: true });
  recordLark(moved, { name: '小助手' });
  assert.equal(await setupCommand(moved.options), 0);
  assert.match(moved.written(), /仅机器人权限不能读取会议纪要，会议纪要入库随之关掉/);
  assert.deepEqual(moved.manifest().agents, [{ ...was, larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_owner', meetingNotes: false }]);
});

test('会议纪要入库 is one instance\'s: refused while another has it, switched on like any other setting', async (t) => {
  //                    change asd  other  notes  done  discard
  const h = harness(t, ['2',        '10',  '1',   '6',  '12']);
  const asd = existing(h, {});
  const bee = { ...asd, id: 'bee', displayName: 'BEE', profile: 'superagent-bee', port: 3739, dataDir: path.join(h.home, '.ov-superagent', 'data', 'bee'),
    workspace: path.join(h.home, 'ws-bee'), ovConfig: path.join(h.home, '.ov-superagent', 'ov', 'bee.json'), meetingNotes: true };
  const two = { version: 1, defaultInstance: 'asd', env: {}, agents: [asd, bee] };
  fs.writeFileSync(path.join(h.home, '.ov-superagent', 'config.json'), JSON.stringify(two));
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /会议纪要已经由 BEE \(bee\) 入库：一台机器上只有一个实例能开，先修改 bee 把它关掉\n[\s\S]*1\) 会议纪要入库\s+关 · /);
  assert.deepEqual(h.manifest(), two);
  assert.deepEqual(h.calls, []);

  //                     change asd  other  notes  done  save
  const on = harness(t, ['2',        '10',  '1',   '6',  '11']);
  const before = existing(on, {});
  assert.equal(await setupCommand(on.options), 0);
  assert.deepEqual(on.manifest().agents, [{ ...before, meetingNotes: true }]);
  assert.deepEqual(on.calls, [['restart', 'asd']], 'the app needs nothing more for it');
  assert.match(on.written(), /会议纪要入库：关 → 开（模型会开一次新的会话）\n/);
});

test('an instance whose Feishu app lacks what this release needs says so; its 飞书应用 setting completes it on saving', async (t) => {
  //                   change asd  feishu app  add what is missing  save
  const h = harness(t, ['2',        '6',        '1',                 '11']);
  const before = existing(h, {});
  const needs = (agent) => ({ agent, count: 3, missing: { scopes: { tenant: ['im:message'], user: [] }, events: ['im.message.receive_v1', 'drive.notice.comment_add_v1'], callbacks: [] }, login: [] });
  h.options.detect.larkApps = async ({ manifest }) => [needs(manifest.agents[0])];
  h.options.connect.larkApp = async ({ agent }) => { h.calls.push(['larkApp', agent.id]); return true; };
  assert.equal(await setupCommand(h.options), 0);
  const text = h.written();
  // What is wrong and what to do, apart from the IMs; no count of mixed things.
  assert.match(text, /1\) 新建一个实例\n  2\) 修改 ASD \(asd\)\s+飞书  ▲ 飞书应用缺权限，需扫码补齐\n/);
  assert.match(text, /6\) 飞书应用\s+现在的应用（缺 3 项：1 个权限、接收消息事件、文档评论事件）\n/);
  assert.match(text, /1\) 扫码补齐缺的 3 项\s+1 个权限、接收消息事件、文档评论事件；保存时扫码，你要是这个应用的所有者或管理员\n  2\) 不换，用现在的应用/);
  assert.match(text, /6\) 飞书应用\s+现在的应用，保存时扫码补齐缺的 3 项（已改）/);
  assert.match(text, /将修改 ASD \(asd\)：\n  补齐飞书应用缺的权限和事件（需要扫码）\n/);
  assert.deepEqual(h.calls, [['larkApp', 'asd'], ['restart', 'asd']], 'completed before the instance restarts');
  assert.deepEqual(h.manifest().agents, [before], 'the manifest is as it was');
});

test('an instance whose app has everything but whose owner has to authorize again says that', async (t) => {
  //                   change asd  save (nothing changed)
  const h = harness(t, ['2',        '11']);
  existing(h, {});
  const none = { scopes: { tenant: [], user: [] }, events: [], callbacks: [] };
  h.options.detect.larkApps = async ({ manifest }) => [{ agent: manifest.agents[0], count: 1, missing: none, login: ['vc:note:read'] }];
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /2\) 修改 ASD \(asd\)\s+飞书  ▲ 飞书需重新授权\n/);
});

test('settings this version ignores are not listed in setup', async (t) => {
  //                   change asd  save (nothing changed)
  const h = harness(t, ['2',        '11']);
  existing(h, { stagedReplies: true });
  assert.equal(await setupCommand(h.options), 0);
  assert.doesNotMatch(h.written(), /已忽略|stagedReplies/);
});

test('what an instance lacks: the app\'s scopes, events and callback, and scopes the owner\'s login does not carry yet', async (t) => {
  const scopes = { tenant: ['im:message', 'im:chat:read'], user: ['search:message', 'vc:note:read'] };
  const larkCli = (login, tenant = scopes.tenant) => ({
    calls: [],
    async get({ pathname }) {
      this.calls.push(pathname);
      if (pathname.endsWith('/applications/me')) {
        return { code: 0, data: { app: { app_id: 'cli_1', online_version_id: 'v1',
          scopes: [...tenant.map((scope) => ({ scope, token_types: ['tenant'] })), ...scopes.user.map((scope) => ({ scope, token_types: ['user'] }))],
          callback_info: { callback_type: 'websocket', subscribed_callbacks: ['card.action.trigger'] } } } };
      }
      if (pathname.includes('/app_versions/')) {
        return { code: 0, data: { app_version: { event_infos: [
          { event_type: 'im.message.receive_v1' }, { event_type: 'drive.notice.comment_add_v1' },
          { event_type: 'im.message.recalled_v1' }, { event_type: 'im.message.reaction.created_v1' }, { event_type: 'im.message.reaction.deleted_v1' },
        ] } } };
      }
      return { code: 0, data: { activate_status: 2 } };
    },
    async userScopes() { return login; },
    async userOpenId() { return login ? 'ou_owner' : null; },
    async beginUserLogin(options) { this.calls.push(['login', options.scopes]); return { url: 'https://accounts.feishu.cn/x', deviceCode: 'dc' }; },
    async finishUserLogin() { this.calls.push('finished'); },
  });
  const { larkNeeds, updateLarkApp } = await import('../src/setup.mjs');
  const complete = await larkNeeds({ agent: { profile: 'superagent-asd', meetingNotes: true }, larkCli: larkCli(scopes.user), scopes });
  assert.equal(complete.count, 0, 'storing meeting notes needs nothing of the app beyond the permission list');
  const short = await larkNeeds({ agent: { profile: 'superagent-asd' }, larkCli: larkCli(['search:message'], ['im:message']), scopes });
  assert.deepEqual(short.missing.scopes.tenant, ['im:chat:read']);
  assert.deepEqual(short.login, ['vc:note:read']);
  assert.equal(short.count, 2);

  // Declining the scan still renews the owner's login for what the app has.
  const input = new PassThrough();
  input.end('n\n');
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  const cli = larkCli(['search:message'], ['im:message']);
  const updated = await updateLarkApp({ agent: { id: 'asd', displayName: 'ASD', profile: 'superagent-asd' },
    prompter: new Prompter({ input, output }), larkCli: cli, scopes, register: async () => { throw new Error('not asked for'); } });
  assert.equal(updated, false);
  assert.match(written, /有 1 个权限没开通，相关功能会不可用：im:chat:read/);
  assert.match(written, /你给 ASD 的授权还缺 1 个权限（vc:note:read），再扫码授权一次/);
  assert.deepEqual(cli.calls.filter((call) => Array.isArray(call)), [['login', scopes.user]]);
  assert.ok(cli.calls.includes('finished'));
});


test('expandHome expands home prefixes without changing literal paths', () => {
  const home = path.resolve('Users', 'example $& 中文');
  assert.equal(expandHome('~', home), home);
  assert.equal(expandHome('~/superagent-workspace/primary', home), process.platform === 'win32'
    ? path.join(home, 'superagent-workspace', 'primary') : '~/superagent-workspace/primary'.replace(/^~(?=\/)/, home));
  const windowsInput = String.raw`~\superagent-workspace\primary`;
  assert.equal(expandHome(windowsInput, home), process.platform === 'win32'
    ? path.join(home, 'superagent-workspace', 'primary') : windowsInput);
  for (const literal of ['~other/workspace', 'workspace', path.join(home, 'existing')]) {
    assert.equal(expandHome(literal, home), literal);
  }
});

test('a partial-scope owner login continues and reports the missing permission', async () => {
  const scopes = larkScopes();
  const granted = [...scopes.tenant, ...scopes.user].map((scope) => ({
    scope,
    token_types: scopes.tenant.includes(scope) ? ['tenant', 'user'] : ['user'],
  }));
  const larkCli = {
    ...fakeLarkCli(),
    finishUserLogin: async () => { larkCli.calls.push('finished'); return { partialScopes: true, code: 3, userOpenId: 'ou_owner', missingScopes: [scopes.user[0]], detail: 'token response received' }; },
  };
  const { prompter, written } = pipePrompter([]);
  const result = await connectLark({
    plan: { displayName: 'OpenViking SuperAgent' },
    prompter,
    larkCli,
    fetchImpl: pickedApp(granted),
    profile: 'superagent-new',
    source: 'manual',
    app: { appId: 'cli_old', appSecret: 's', brand: 'feishu', ownerOpenId: null },
    register: async () => { throw new Error('no scan for an app typed in'); },
  });
  assert.equal(result.ownerOpenId, 'ou_owner');
  assert.ok(larkCli.calls.includes('finished'));
  assert.match(written(), /授权已完成（lark-cli 返回码 3），但有 1 个权限未授予/);
});

test('a scan-created app can complete a partial-scope owner authorization', async () => {
  const scopes = larkScopes();
  const granted = [...scopes.tenant, ...scopes.user].map((scope) => ({
    scope,
    token_types: scopes.tenant.includes(scope) ? ['tenant', 'user'] : ['user'],
  }));
  const larkCli = {
    ...fakeLarkCli(),
    finishUserLogin: async () => ({
      partialScopes: true,
      code: 3,
      userOpenId: 'ou_owner',
      requestedScopes: scopes.user,
      missingScopes: [scopes.user[0]],
    }),
  };
  const { prompter, written } = pipePrompter([]);
  const register = async () => ({ client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } });
  const result = await connectLark({
    plan: { displayName: 'OpenViking SuperAgent' },
    prompter,
    larkCli,
    fetchImpl: pickedApp(granted),
    profile: 'superagent-new',
    source: 'create',
    register,
  });
  assert.equal(result.ownerOpenId, 'ou_owner');
  assert.match(written(), /已创建应用 cli_old/);
  assert.match(written(), /授权已完成（lark-cli 返回码 3），但有 1 个权限未授予/);
});

test('a partial-scope completion without a fresh auth timestamp is rejected', async () => {
  const scopes = larkScopes();
  const granted = [...scopes.tenant, ...scopes.user].map((scope) => ({
    scope,
    token_types: scopes.tenant.includes(scope) ? ['tenant', 'user'] : ['user'],
  }));
  const larkCli = {
    ...fakeLarkCli(),
    userIdentity: async () => ({ openId: 'ou_owner', available: true }),
    finishUserLogin: async () => ({
      partialScopes: true,
      code: 3,
      userOpenId: 'ou_owner',
      requestedScopes: scopes.user,
      missingScopes: [scopes.user[0]],
    }),
  };
  const { prompter } = pipePrompter([]);
  await assert.rejects(connectLark({
    plan: { displayName: 'OpenViking SuperAgent' },
    prompter,
    larkCli,
    fetchImpl: pickedApp(granted),
    profile: 'superagent-new',
    source: 'manual',
    app: { appId: 'cli_old', appSecret: 's', brand: 'feishu', ownerOpenId: null },
    register: async () => { throw new Error('not asked for'); },
  }), /authorization status is older than the completed login/);
});

test('a partial-scope completion with an old auth timestamp is rejected', async () => {
  const scopes = larkScopes();
  const granted = [...scopes.tenant, ...scopes.user].map((scope) => ({
    scope,
    token_types: scopes.tenant.includes(scope) ? ['tenant', 'user'] : ['user'],
  }));
  const larkCli = {
    ...fakeLarkCli(),
    userIdentity: async () => ({ openId: 'ou_owner', available: true, grantedAt: '2000-01-01T00:00:00.000Z' }),
    finishUserLogin: async () => ({
      partialScopes: true,
      code: 3,
      userOpenId: 'ou_owner',
      requestedScopes: scopes.user,
      missingScopes: [scopes.user[0]],
    }),
  };
  const { prompter } = pipePrompter([]);
  await assert.rejects(connectLark({
    plan: { displayName: 'OpenViking SuperAgent' },
    prompter,
    larkCli,
    fetchImpl: pickedApp(granted),
    profile: 'superagent-new',
    source: 'manual',
    app: { appId: 'cli_old', appSecret: 's', brand: 'feishu', ownerOpenId: null },
    register: async () => { throw new Error('not asked for'); },
  }), /authorization status is older than the completed login/);
});