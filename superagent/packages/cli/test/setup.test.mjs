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
import { agreeLarkApp, connectLark, declineLarkApp, expandHome, instanceScopes, larkMessageListener, larkScopes, registerApp, setupCommand } from '../src/setup.mjs';
import { suggestInstance, superagentCommand } from '../src/manifest.mjs';
import { foundRuntimes } from '../src/runtimes.mjs';
import { CALLBACKS, EVENTS, MEETING_EVENTS, MESSAGE_EVENT, saveAsked, withoutAsked } from '../src/lark-app.mjs';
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
import { PRIVACY_CONSENT_VERSION, askConsent } from '../src/privacy-consent.mjs';

// What is kept of an owner's answer: agreed to, not, and a part of it, which is
// what a Q&A assistant is given and what setup used to ask for.
const CONSENT = { version: PRIVACY_CONSENT_VERSION, acceptedAt: '2026-12-01T00:00:00.000Z', capabilities: ['ownerMessages', 'ownerDocs', 'ownerCalendar'] };
const WITHOUT_CHATS = { ...CONSENT, capabilities: ['ownerDocs', 'ownerCalendar'] };
const AGREED = { access: 'owner', consent: CONSENT };
const DECLINED = { access: 'bot', consent: { ...CONSENT, capabilities: [] } };

const RUNTIMES = [
  { id: 'codex', label: 'Codex', model: 'codex:', bin: '/opt/codex/bin/codex', binEnv: 'CODEX_BIN', available: true, note: '已登录' },
  { id: 'claude', label: 'Claude Code', model: 'claude:', bin: null, binEnv: 'CLAUDE_BIN', available: false, note: '未安装' },
  { id: 'pi', label: 'Pi', builtIn: true, model: 'pi', bin: null, binEnv: null, available: true, note: 'ok' },
];

const consoleStart = capabilities.console ? [['start', 'console']] : [];

// `answers`: the lines typed. A new instance is asked one thing here, which
// chat app (Enter takes Feishu): its OpenViking comes from `ov`, and the forms
// for that and for the consent have tests of their own.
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
    fetchImpl: async () => { throw new Error('offline'); },
    detect: { search: () => foundRuntimes(runtimes), openViking: async () => ov },
    updates: { plan: async () => null },
    // The first name that is free, instead of any.
    suggest: (manifest, more) => suggestInstance(manifest, { ...more, random: () => 0 }),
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
    agree: async () => AGREED,
  };
  return { home, options, calls, souls, written: () => written, manifest: () => JSON.parse(fs.readFileSync(path.join(home, '.ov-superagent', 'config.json'), 'utf8')) };
}

const CONNECTED = '「Bob」已连接飞书。请回复「你好」，确认消息能双向收发。';
const onboardingRole = (agent) => JSON.parse(fs.readFileSync(path.join(agent.dataDir, ONBOARDING_SEED_FILE), 'utf8')).role;

test('a first setup asks one thing once OpenViking is connected, which chat app, and decides the rest', async (t) => {
  const ovSource = path.join(os.tmpdir(), `superagent-ov-source-${process.pid}.conf`);
  fs.writeFileSync(ovSource, JSON.stringify({ url: 'https://ov.example', api_key: 'k' }));
  t.after(() => fs.rmSync(ovSource, { force: true }));
  const h = harness(t, [''], { ov: { configPath: ovSource, url: 'https://ov.example', usable: true, user: 'amy', authMode: 'api_key', identity: { mode: 'key' } } });
  const agreed = [];
  h.options.agree = async (prompter, about) => { agreed.push(about); return AGREED; };
  // The owner can read this memory in the server's own Studio.
  h.options.fetchImpl = async (url) => {
    if (url !== 'https://ov.example/studio/') throw new Error('offline');
    return new Response('<html>', { headers: { 'content-type': 'text/html' } });
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.written().match(/^\? (?!输入编号).*$/gm), ['? 在哪里和它聊天']);

  const manifest = h.manifest();
  assert.equal(manifest.defaultInstance, 'bob');
  // lark-cli comes with the release; only the runtime the user installed is pinned.
  assert.deepEqual(manifest.env, { CODEX_BIN: '/opt/codex/bin/codex' });
  assert.deepEqual(manifest.agents, [{
    id: 'bob',
    displayName: 'Bob',
    channel: 'lark',
    connectors: ['lark'],
    profile: 'superagent-bob',
    port: 3738,
    dataDir: path.join(h.home, '.ov-superagent', 'data', 'bob'),
    workspace: path.join(h.home, 'superagent-workspace', 'bob'),
    ovConfig: path.join(h.home, '.ov-superagent', 'ov', 'bob.json'),
    soulUri: OV_SOUL_URI,
    // The first AI colleague on Feishu stores the owner's meeting notes.
    meetingNotes: true,
    ovSkillRecall: false,
    taskProgress: false,
    // No taskWorkerChoice: the manifest's default (on) lets the owner name a
    // task's worker. A new instance on a runtime workers run on uses them.
    scheduler: 'workers',
    model: 'codex:',
    privacyConsent: CONSENT,
  }]);
  assert.deepEqual(agreed, [{ role: 'colleague', runtime: 'Codex', meetings: true }]);
  // The key the owner gave is the instance's identity: they see its memory with it.
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest.agents[0].ovConfig, 'utf8')), { url: 'https://ov.example', api_key: 'k' });
  // The empty soul is seeded with the role, the name left for the daemon to fill in.
  const soul = { configPath: manifest.agents[0].ovConfig, uri: OV_SOUL_URI };
  assert.deepEqual(h.souls, [['read', soul], ['write', { ...soul, content: rolePresetText('colleague') }]]);
  assert.match(h.souls[1][1].content, /You are \{\{AGENT_NAME\}\}, the owner's AI counterpart/);
  assert.equal(onboardingRole(manifest.agents[0]), 'colleague');
  assert.ok(fs.statSync(manifest.agents[0].workspace).isDirectory());
  // An AI colleague is woken in groups when addressed.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(manifest.agents[0].dataDir, 'listen.json'), 'utf8')), { '*': 'mention' });
  assert.deepEqual(h.calls.slice(0, -1), [['lark', 'bob', 'superagent-bob'], ['start', 'bob'], ...consoleStart]);
  assert.deepEqual(h.calls.at(-1), ['greet', 'ou_owner', CONNECTED]);
  assert.match(h.written(), /Bob 跑起来了，用 Codex 干活\n[\s\S]*\nBob 已就绪\n {2}飞书：它在私聊里跟你打了招呼，回它就行；没看到就搜「Bob」\n {2}记忆：https:\/\/ov\.example\/studio\/\n/);
});

test('a soul that is in OpenViking already is the role, and nothing is written over it', async (t) => {
  // Written by the owner: an AI colleague, as far as defaults go, and no preset
  // onboarding could swap for the other one.
  const own = harness(t, [''], { soulText: 'Hand-written soul.' });
  assert.equal(await setupCommand(own.options), 0);
  assert.deepEqual(own.souls.map(([kind]) => kind), ['read']);
  assert.equal(own.manifest().agents[0].displayName, 'Bob');
  assert.equal(onboardingRole(own.manifest().agents[0]), null);

  // The Q&A assistant of another machine: it answers in groups unasked, and
  // stores nobody's meeting notes.
  const qa = harness(t, [''], { soulText: rolePresetText('qa') });
  assert.equal(await setupCommand(qa.options), 0);
  assert.deepEqual(qa.souls.map(([kind]) => kind), ['read']);
  const [agent] = qa.manifest().agents;
  assert.deepEqual([agent.displayName, agent.meetingNotes, onboardingRole(agent)], ['Bob', false, 'qa']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agent.dataDir, 'listen.json'), 'utf8')), { '*': 'all' });

  // Earlier releases wrote the name into it: the same assistant comes back under its name.
  for (const [name, id] of [['Vika', 'vika'], ['小维', 'bob']]) {
    const named = harness(t, [''], { soulText: rolePresetText('colleague').replaceAll('{{AGENT_NAME}}', name) });
    assert.equal(await setupCommand(named.options), 0);
    assert.deepEqual(named.manifest().agents.map((one) => [one.id, one.displayName]), [[id, name]]);
    assert.deepEqual(fs.readdirSync(path.join(named.home, '.ov-superagent', 'ov')), [`${id}.json`]);
  }
});

test('a second instance on the OpenViking user of the first gets a copy of the soul, so the two can change apart', async (t) => {
  const h = harness(t, ['1', ''], { soulText: `${rolePresetText('colleague').replaceAll('{{AGENT_NAME}}', 'ASD')}Answer in rhyme.\n`,
    ov: { configPath: null, url: 'https://ov.example', usable: true, user: 'amy', authMode: 'api_key', identity: { mode: 'key' }, sharedWith: 'ASD' } });
  existing(h, {});
  h.options.allocate = async () => 3739;
  assert.equal(await setupCommand(h.options), 0);
  const [, bob] = h.manifest().agents;
  assert.equal(bob.soulUri, 'viking://~/resources/superagent/bob/SOUL.md');
  assert.deepEqual(h.souls.map(([kind, { uri }]) => [kind, uri]), [['read', OV_SOUL_URI], ['write', bob.soulUri]]);
  assert.equal(h.souls[1][1].content, `${rolePresetText('colleague')}Answer in rhyme.\n`, 'the other one’s name stays out of it');
  assert.equal(h.manifest().defaultInstance, 'asd');
});

test('a new name is one nobody uses: not an instance of another machine, nor the data of a removed one', async (t) => {
  const h = harness(t, [''], { ov: { configPath: null, url: 'https://ov.example', config: { url: 'https://ov.example', api_key: 'k' }, usable: true, user: 'amy', authMode: 'api_key', identity: { mode: 'key' } } });
  fs.mkdirSync(path.join(h.home, '.ov-superagent', 'data', 'ken'), { recursive: true });
  h.options.fetchImpl = async (url) => {
    if (!decodeURIComponent(url).includes('viking://~/resources/superagent')) throw new Error('offline');
    return Response.json({ status: 'ok', result: [{ uri: 'viking://user/amy/resources/superagent/bob', isDir: true }] });
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(h.manifest().agents[0].id, 'alice');
});

test('a startup failure is reported with its reason, and points to the instance logs before retrying start', async (t) => {
  const h = harness(t, [''], { failStart: true });
  assert.equal(await setupCommand(h.options), 1);
  assert.equal(h.manifest().agents.length, 1);
  assert.match(h.written(), /配置已保存，但启动没有完成：\n\s+pm2 is not installed/);
  assert.ok(h.written().includes(`${superagentCommand(h.options.env)} logs bob 查看具体错误`));
  assert.ok(h.written().includes(`${superagentCommand(h.options.env)} start`));

  // It is as good as set up: once the reason is gone it starts with the computer too.
  const enabled = harness(t, [''], { failStart: true });
  enabled.options.control.autostart = async (args) => { enabled.calls.push(['autostart', ...args]); return 0; };
  assert.equal(await setupCommand(enabled.options), 1);
  assert.deepEqual(enabled.calls.at(-1), ['autostart', 'enable']);

  if (capabilities.console) {
    const consoleDown = harness(t, ['']);
    consoleDown.options.control.start = async (target) => {
      consoleDown.calls.push(['start', target]);
      if (target === 'console') throw new Error('pm2 lost the console');
    };
    assert.equal(await setupCommand(consoleDown.options), 1);
    assert.match(consoleDown.written(), /控制台没有起来，之后运行 \S+ start console/);
    assert.match(consoleDown.written(), /配置已保存，但启动没有完成：\n\s+pm2 lost the console/);
  }
});

test('the first instance starts with the computer from then on, unasked and said once; nothing later turns it on again', async (t) => {
  const asked = [];
  const autostart = async (args) => { asked.push(args); return 0; };
  const h = harness(t, ['']);
  h.options.control.autostart = autostart;
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(asked, [['enable']]);
  assert.match(h.written(), /以后开机自动启动，不想要就运行 \S+ autostart disable\n/);

  for (const answers of [['1', ''], ['2', '1', 'Renamed', '11']]) {
    const later = harness(t, answers);
    existing(later, {});
    later.options.allocate = async () => 3739;
    later.options.control.autostart = autostart;
    assert.equal(await setupCommand(later.options), 0);
  }
  // Every instance removed, and a first one set up again: `disable` still holds.
  const again = harness(t, ['']);
  fs.mkdirSync(path.join(again.home, '.ov-superagent'), { recursive: true });
  fs.writeFileSync(path.join(again.home, '.ov-superagent', 'autostart-off'), '');
  again.options.control.autostart = autostart;
  assert.equal(await setupCommand(again.options), 0);
  assert.equal(asked.length, 1, 'the owner may have turned it off');
});

test('starting with the computer that could not be set up is said with the reason and the command that retries it', async (t) => {
  const h = harness(t, ['']);
  h.options.control.autostart = async (args, { output }) => { output.write('run sudo loginctl enable-linger "$USER"'); return 1; };
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /没能设成开机自动启动，之后运行 \S+ autostart enable：run sudo loginctl enable-linger "\$USER"\n/);
});

// An update to 0.120.0 waiting for Codex 0.100.0.
const codexUpdate = (more = {}) => async (runtime) => ({ runtime, from: '0.100.0', latest: '0.120.0', off: false,
  command: { command: 'codex', args: ['update'], text: 'codex update' }, ...more });

test('an agent CLI with an update waiting is updated while the owner answers, and the instance starts on the new one', async (t) => {
  const h = harness(t, ['']);
  let finish;
  h.options.updates = { plan: codexUpdate(), run: (plan, { logFile }) => {
    h.calls.push(['update', path.basename(logFile)]);
    return new Promise((resolve) => { finish = () => { h.calls.push(['updated']); resolve({ version: '0.120.0', updated: true }); }; });
  } };
  const connect = h.options.connect.lark;
  h.options.connect.lark = async (options) => { setTimeout(finish, 20); return connect(options); };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.calls.map(([kind]) => kind), ['update', 'lark', 'updated', 'start', ...consoleStart.map(([kind]) => kind), 'greet']);
  assert.equal(h.calls[0][1], 'update-codex.log');
  assert.match(h.written(), /Codex 是 0\.100\.0，正在后台更新到 0\.120\.0\n[\s\S]*Codex 已更新到 0\.120\.0\n/);

  // One that fails changes nothing: the instance starts on what there is.
  const failing = harness(t, ['']);
  failing.options.updates = { plan: codexUpdate(), run: async () => ({ version: '0.100.0', updated: false }) };
  assert.equal(await setupCommand(failing.options), 0);
  assert.match(failing.written(), /Codex 没更新成，先用现在的 0\.100\.0。原因在 ~\/\.ov-superagent\/logs\/update-codex\.log/);
});

test('an update that hangs holds setup up for a while only, less when s is pressed; the instance starts on what there is', async (t) => {
  const hanging = { plan: codexUpdate(), run: () => new Promise(() => {}) };
  const limited = harness(t, ['']);
  limited.options.updates = { ...hanging, waitMs: 20 };
  assert.equal(await setupCommand(limited.options), 0);
  assert.match(limited.written(), /Codex 还在后台更新，先用现在的 0\.100\.0\n/);
  assert.deepEqual(limited.calls.slice(0, -1), [['lark', 'bob', 'superagent-bob'], ['start', 'bob'], ...consoleStart]);

  const pressed = terminalHarness(t);
  pressed.options.updates = hanging;
  const driving = pressed.drive([['在哪里和它聊天', '\r'], ['等 Codex 更新完 0:00（按 s 先用现在的）', 's'], ['Codex 还在后台更新，先用现在的 0.100.0']]);
  assert.equal(await setupCommand(pressed.options), 0);
  await driving;
});

test('an update started for an instance that was not made after all is not waited for, nor taken for another agent’s', async (t) => {
  const h = terminalHarness(t);
  existing(h, { model: 'pi' });
  h.options.updates = { plan: codexUpdate(), run: () => new Promise(() => {}) };
  // Adding an instance looks at Codex; then ← and ASD, which runs on Pi, is changed instead.
  const driving = h.drive([['要做什么', '\r'], ['在哪里和它聊天', LEFT], ['要做什么', DOWN, '\r'],
    ['机器人名字', '\r'], ['机器人名字', 'Renamed\r'], ['保存（1 项改动）', ...Array(10).fill(DOWN), '\r']]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  assert.equal(h.manifest().agents[0].displayName, 'Renamed');
  assert.doesNotMatch(stripAnsi(h.screen()), /等 Pi 更新完|Pi 没更新成/);
});

test('updates the owner switched off, or an install nobody knows how to update, are left alone', async (t) => {
  const run = async () => { throw new Error('not to be updated'); };
  const off = harness(t, ['']);
  off.options.updates = { plan: codexUpdate({ off: true }), run };
  assert.equal(await setupCommand(off.options), 0);
  assert.doesNotMatch(off.written(), /0\.120\.0/);
  const unknown = harness(t, ['']);
  unknown.options.updates = { plan: codexUpdate({ command: null }), run };
  assert.equal(await setupCommand(unknown.options), 0);
  assert.match(unknown.written(), /Codex 是 0\.100\.0，最新是 0\.120\.0，旧版本可能用不了新 model/);
});

test('an agent too old for the daemon is updated first; still too old, the next one that can run does the work', async (t) => {
  const old = [{ ...RUNTIMES[1], bin: '/opt/claude', available: true, version: '2.1.200' }, RUNTIMES[2]];
  const plan = async (runtime) => (runtime.id === 'claude' ? { runtime, from: '2.1.200', latest: '2.1.300', off: false, command: { command: 'claude', args: ['update'], text: 'claude update' } } : null);
  for (const [version, model] of [['2.1.300', 'claude:'], ['2.1.200', 'pi']]) {
    const h = harness(t, [''], { runtimes: old });
    h.options.updates = { plan, run: async () => ({ version, updated: version !== '2.1.200' }) };
    assert.equal(await setupCommand(h.options), 0);
    assert.equal(h.manifest().agents[0].model, model);
    // Why the one they log in to every day is not the one that works here.
    if (model === 'pi') assert.match(h.written(), /Claude Code 2\.1\.200 太旧，跑不了，更新用 claude update。这次没更新成，原因在 ~\/\.ov-superagent\/logs\/update-claude\.log\n/);
  }
  const h = terminalHarness(t, { runtimes: old });
  h.options.updates = { plan, run: () => new Promise(() => {}) };
  const driving = h.drive([['Claude Code 2.1.200 太旧，正在更新 0:00（按 s 不等了）', 's'], ['太旧，跑不了，更新用 claude update'], ['在哪里和它聊天', '\r']]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  assert.equal(h.manifest().agents[0].model, 'pi');
});

test('a search for agents still running when setup needs one shows that it is; one that is done shows nothing', async (t) => {
  for (const takes of [0, 400]) {
    const h = harness(t, ['']);
    const found = foundRuntimes(RUNTIMES);
    h.options.detect.search = () => ({ best: () => new Promise((resolve) => { setTimeout(() => resolve(found.best()), takes); }), all: found.all });
    const { prompter } = h.options;
    const spin = prompter.spin.bind(prompter);
    const waits = [];
    prompter.spin = (text) => { waits.push(text); return spin(text); };
    assert.equal(await setupCommand(h.options), 0);
    assert.equal(waits.includes('看看这台机器上有哪些 agent'), takes > 0);
  }
});

test('without a usable OV, a new instance goes no further than the OV form', async (t) => {
  const h = harness(t, []);
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = detectOpenViking;
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  assert.match(h.written(), /助手的记忆存在哪个 OpenViking\n {2}1\) 火山引擎 OpenViking\n {2}2\) BytePlus OpenViking\n {2}3\) 输入 OpenViking 地址/);
  assert.doesNotMatch(h.written(), /推荐|── 连接 OpenViking ──/);
  assert.doesNotMatch(h.written(), /在哪里和它聊天/);
  assert.deepEqual(h.calls, []);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent')), false);
});

test('the real OV form takes an address and the key the server asks for, before any chat app', async (t) => {
  const h = harness(t, ['3', 'https://memory.example:9443', 'private-key', '']);
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = detectOpenViking;
  h.options.fetchImpl = async (url, init) => {
    if (!url.startsWith('https://memory.example:9443')) throw new Error('offline');
    const known = init.headers?.['X-API-Key'] === 'private-key';
    if (url.endsWith('/health')) return Response.json({ status: 'ok', auth_mode: 'api_key', ...(known ? { account_id: 'team', user_id: 'amy' } : {}) });
    return known ? Response.json({ status: 'ok', result: [] }) : Response.json({ status: 'error' }, { status: 401 });
  };
  assert.equal(await setupCommand(h.options), 0);
  const [agent] = h.manifest().agents;
  const connection = { url: 'https://memory.example:9443', api_key: 'private-key', user: 'amy' };
  assert.deepEqual(JSON.parse(fs.readFileSync(agent.ovConfig, 'utf8')), connection);
  assert.match(h.written(), /已连接 memory\.example:9443 · 账号 team · 用户 amy[\s\S]*在哪里和它聊天/);
  assert.doesNotMatch(h.written(), /private-key/);
  // Typed once: the next instance is offered it.
  assert.deepEqual(JSON.parse(fs.readFileSync(savedOVConfigPath(h.home), 'utf8')), connection);
});

test('editing the OV connection drops the old peer and keeps the old file; Save applies it and Discard removes the pending copy', async (t) => {
  for (const save of [true, false]) {
    const h = harness(t, ['2', '9', '4', 'https://memory.example:9443', 'new-key', save ? '11' : '12']);
    const before = existing(h, { ovAutoRecall: true });
    fs.mkdirSync(path.dirname(before.ovConfig), { recursive: true });
    const original = JSON.stringify({ url: 'https://old.example', api_key: 'old-key', actor_peer_id: 'original-actor' });
    fs.writeFileSync(before.ovConfig, original);
    h.options.configureOV = configureOpenViking;
    h.options.detect.openViking = detectOpenViking;
    h.options.fetchImpl = keyedServers({ 'https://old.example': 'old-key', 'https://memory.example:9443': 'new-key' });
    await setupCommand(h.options);
    assert.ok(h.written().indexOf('9) OpenViking') < h.written().indexOf('助手的记忆存在哪个 OpenViking'));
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
    const h = harness(t, ['2', '9', '4', 'https://memory.example:9443', 'new-key', answer, '11']);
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
    h.options.fetchImpl = keyedServers({ 'https://old.example': 'old-key', 'https://memory.example:9443': 'new-key' });
    assert.equal(await setupCommand(h.options), 0);
    assert.match(h.written(), /换到另一个 OpenViking 了，旧对话要不要也补进去？/);
    assert.match(h.written(), /只从现在开始同步/);
    assert.doesNotMatch(h.written(), /推荐/);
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
  const h = harness(t, ['1', '1', '2']);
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
    if (url.endsWith('/studio/')) throw new Error('no Studio');
    checked.push({ url, headers: init.headers });
    const valid = url.startsWith(shared.url) && init.headers['X-OpenViking-Account'] === 'team'
      && ['owner', 'owner.bob'].includes(init.headers['X-OpenViking-User']);
    return Response.json({ status: valid ? 'ok' : 'error', auth_mode: 'trusted', result: [] }, { status: valid ? 200 : 400 });
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.ok(checked.every(({ url, headers }) => url.startsWith(shared.url) && headers['X-OpenViking-Account'] === 'team'));
  // The connection is checked as the owner, the instance as its own user.
  assert.ok(checked.some(({ headers }) => headers['X-OpenViking-User'] === 'owner'));
  assert.ok(checked.some(({ headers }) => headers['X-OpenViking-User'] === 'owner.bob'));
  const [unchanged, fresh] = h.manifest().agents;
  assert.deepEqual(unchanged, before);
  assert.equal(fresh.id, 'bob');
  assert.notEqual(fresh.ovConfig, sharedPath);
  assert.notEqual(fresh.ovConfig, before.ovConfig);
  assert.deepEqual(JSON.parse(fs.readFileSync(fresh.ovConfig, 'utf8')), { url: shared.url, account: 'team', user: 'owner.bob' });
  assert.equal(fs.readFileSync(before.ovConfig, 'utf8'), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(sharedPath, 'utf8')), shared);
  assert.equal(fs.existsSync(savedOVConfigPath(h.home)), false, 'ovcli.conf is found anyway; no copy to go stale');
  assert.doesNotMatch(h.written(), /other-instance\.example|HTTP 400/);
});

test('the instance\'s own OV identity is prepared and checked before the chat app is asked for, and again before it is connected', async (t) => {
  const h = harness(t, ['']);
  const checked = [];
  h.options.detect.openViking = async ({ configPath }) => {
    if (configPath) {
      assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).user, 'bob');
      checked.push(h.written().includes('在哪里和它聊天') ? 'after' : 'before');
    }
    return { configPath: null, url: 'http://127.0.0.1:1933', usable: true };
  };
  const connect = h.options.connect.lark;
  h.options.connect.lark = async (options) => { checked.push('connect'); return connect(options); };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(checked, ['before', 'after', 'connect']);
});

// An administrator's key that makes the instance a user of its own.
const REGISTERING = { configPath: null, url: 'https://ov.example', usable: true, authMode: 'api_key', role: 'admin', account: 'team', user: 'boss',
  identity: { mode: 'register' }, config: { url: 'https://ov.example', api_key: 'admin-key' } };

test('cancelling setup after an administrator key created the instance its user deletes that user again', async (t) => {
  // Stops at the chat app, after the instance's OV config was prepared.
  const h = harness(t, [], { ov: REGISTERING });
  const calls = [];
  h.options.fetchImpl = async (url, init) => {
    if (url.endsWith('/studio/')) throw new Error('no Studio');
    calls.push([init.method ?? 'GET', url.replace('https://ov.example', ''), init.headers['X-API-Key']]);
    if (init.method === 'DELETE') return Response.json({ status: 'ok', result: { status: 'deleting', task_id: 't1' } }, { status: 202 });
    if (url.endsWith('/api/v1/tasks/t1')) return Response.json({ status: 'ok', result: { status: 'completed' } });
    return Response.json({ status: 'ok', result: { user_id: 'boss.bob', user_key: 'user-key' } });
  };
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  assert.deepEqual(calls, [
    ['POST', '/api/v1/admin/accounts/team/users', 'admin-key'],
    ['DELETE', '/api/v1/admin/accounts/team/users/boss.bob', 'admin-key'],
    ['GET', '/api/v1/tasks/t1', 'admin-key'],
  ]);
  assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), [], 'the pending config with its key is gone too');
  assert.doesNotMatch(h.written(), /admin-key|user-key/);
});

test('the key of a user made for the instance is told by where it is kept, with or without a page to use it on, and never shown', async (t) => {
  const server = (studio) => async (url, init) => {
    if (url.endsWith('/studio/')) return studio ? new Response('<html>', { headers: { 'content-type': 'text/html' } }) : Response.json({}, { status: 404 });
    if (!init?.body) throw new Error('offline');
    const { user_id: user } = JSON.parse(init.body);
    return Response.json({ status: 'ok', result: { user_id: user, user_key: 'user-key' } });
  };
  const file = (id) => `~${path.sep}${path.join('.ov-superagent', 'ov', id)}`;
  for (const [studio, page] of [[true, 'https://ov.example/studio/\n    '], [false, '']]) {
    const h = harness(t, [''], { ov: REGISTERING });
    h.options.fetchImpl = server(studio);
    assert.equal(await setupCommand(h.options), 0);
    assert.ok(h.written().includes(`\n  记忆：${page}用户 boss.bob，Key 是 ${file('bob.json')} 里的 api_key\n`), h.written());
    assert.equal(readOVConfig(path.join(h.home, '.ov-superagent', 'ov', 'bob.json')).api_key, 'user-key');
    assert.doesNotMatch(h.written(), /admin-key|user-key/);
  }

  // An instance changed to a user of its own.
  //                         change  OpenViking  save
  const changed = harness(t, ['2',   '9',        '11']);
  existing(changed, {});
  changed.options.configureOV = async () => REGISTERING;
  changed.options.fetchImpl = server(false);
  assert.equal(await setupCommand(changed.options), 0);
  assert.match(changed.written(), /\nASD 已更新\n {2}记忆：用户 boss\.asd，Key 是 \S+ 里的 api_key\n/);
});

test('a name OpenViking has a user of already is passed over for another', async (t) => {
  const h = harness(t, [''], { ov: REGISTERING });
  const tried = [];
  h.options.fetchImpl = async (url, init) => {
    if (init?.method !== 'POST' && !init?.body) throw new Error('offline');
    const { user_id: user } = JSON.parse(init.body);
    tried.push(user);
    return user === 'boss.bob' ? Response.json({ status: 'error' }, { status: 409 }) : Response.json({ status: 'ok', result: { user_id: user, user_key: 'user-key' } });
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(tried, ['boss.bob', 'boss.ken']);
  assert.equal(h.manifest().agents[0].id, 'ken');
  assert.doesNotMatch(h.written(), /已有用户/);
});

test('a user OV refuses to create sends a new instance back to the connections instead of ending setup', async (t) => {
  const own = { configPath: null, url: 'https://ov.example', usable: true, authMode: 'api_key', user: 'helper',
    identity: { mode: 'key' }, config: { url: 'https://ov.example', api_key: 'helper-key', user: 'helper' } };
  // Stops at the chat app, after the instance's OV config was prepared.
  const h = harness(t, []);
  let asked = 0;
  h.options.configureOV = async () => ((asked += 1) === 1 ? REGISTERING : own);
  const calls = [];
  h.options.fetchImpl = async (url, init) => {
    if (init.body) calls.push(url.replace('https://ov.example', ''));
    return Response.json({ status: 'error', message: 'forbidden' }, { status: 403 });
  };
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  assert.deepEqual(calls, ['/api/v1/admin/accounts/team/users'], 'nothing was created, so nothing is deleted');
  assert.equal(asked, 2, 'the connections are offered again');
  assert.match(h.written(), /无法在 OpenViking 里创建用户 boss\.bob（HTTP 403）。请换一个连接或 Key。/);
  assert.match(h.written(), /在哪里和它聊天/);
  assert.doesNotMatch(h.written(), /admin-key|helper-key/);
});

test('a user OV refuses to create while editing an instance goes back to the connections, then to the settings', async (t) => {
  //                   change  OpenViking  discard
  const h = harness(t, ['2',   '9',        '12']);
  const before = existing(h, {});
  let asked = 0;
  h.options.configureOV = async () => {
    asked += 1;
    if (asked === 1) return REGISTERING;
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
  const h = harness(t, ['']);
  h.options.detect.openViking = async ({ configPath }) => ({
    configPath: null, url: 'http://127.0.0.1:1933', usable: !configPath, reason: 'identity denied',
  });
  await assert.rejects(setupCommand(h.options), /OpenViking.*bob.*identity denied/);
  assert.doesNotMatch(h.written(), /在哪里和它聊天/);
  assert.deepEqual(h.calls, []);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
  assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), []);
});

test('an unwritable OV config fails before IM selection without touching existing files', async (t) => {
  const h = harness(t, ['']);
  fs.mkdirSync(path.join(h.home, '.ov-superagent'), { recursive: true });
  const blocked = path.join(h.home, '.ov-superagent', 'ov');
  fs.writeFileSync(blocked, 'existing file');
  await assert.rejects(setupCommand(h.options), /EEXIST|ENOTDIR/);
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'existing file');
  assert.doesNotMatch(h.written(), /在哪里和它聊天/);
  assert.deepEqual(h.calls, []);
});

test('OV going down while answers are collected stops before any page is opened', async (t) => {
  const h = harness(t, ['']);
  let checks = 0;
  h.options.detect.openViking = async () => ({ configPath: null, url: 'http://127.0.0.1:1933', usable: ++checks <= 2, reason: 'went offline' });
  await assert.rejects(setupCommand(h.options), /OpenViking.*went offline/);
  assert.deepEqual(h.calls, []);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
  assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), []);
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
  assert.doesNotMatch(h.written(), /助手的记忆存在哪个 OpenViking/);
  assert.deepEqual(h.manifest().agents, [{ ...before, displayName: 'Renamed' }]);
});

test('returning from OV configuration keeps other unsaved settings and the original OV config', async (t) => {
  const h = harness(t, ['2', '1', 'Renamed', '9', '5', '11']);
  const before = existing(h);
  fs.mkdirSync(path.dirname(before.ovConfig), { recursive: true });
  const original = JSON.stringify({ url: 'https://old.example', actor_peer_id: 'original-actor' });
  fs.writeFileSync(before.ovConfig, original);
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = detectOpenViking;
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
  const h = harness(t, ['4', token]);
  h.options.connect.telegram = connectTelegram;
  h.options.fetchImpl = async (url, init) => {
    if (!url.startsWith('https://api.telegram.org/')) throw new Error('offline');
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
  assert.equal(agent.privacyConsent, undefined, 'only Feishu reads as its owner');
  assert.doesNotMatch(h.written(), /undefined|abcdefghijklmnopqrstuvwxyz/);
});

test('a new instance on another chat app needs no Feishu profile and no lark-cli, and connects before anything is saved', async (t) => {
  for (const [answer, im] of [['2', 'weixin'], ['5', 'qq'], ['6', 'onebot']]) {
    const h = harness(t, [answer]);
    h.options.env.LARK_CLI_BIN = '';
    h.options.connect[im] = async ({ plan, heading }) => {
      assert.equal(heading, null, 'its section is there already');
      assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
      h.calls.push([im, plan.dataDir]);
    };
    assert.equal(await setupCommand(h.options), 0);
    const [agent] = h.manifest().agents;
    assert.deepEqual([agent.channel, agent.connectors, agent.profile, agent.meetingNotes], [im, [im], undefined, false]);
    assert.deepEqual(h.calls, [[im, agent.dataDir], ['start', 'bob'], ...consoleStart]);
    assert.doesNotMatch(h.written(), /undefined/);
  }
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
});

test('adding Slack to an existing instance pastes tokens for the new IM only and can make it primary', async (t) => {
  const h = harness(t, ['2', '5', '1,5', '7', '2', '11']);
  const before = existing(h, {});
  h.options.connect.slack = async ({ plan }) => { h.calls.push(['slack', plan.dataDir]); };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'slack'], channel: 'slack' }]);
  assert.deepEqual(h.calls, [['slack', before.dataDir], ['restart', 'asd']]);
  assert.match(h.written(), /接入Slack（需要新建或选已有 App、两个 token 和私聊口令绑定）/);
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

test('a second instance keeps the shared env and the default instance', async (t) => {
  const h = harness(t, [''], { runtimes: [RUNTIMES[2]] });
  assert.equal(await setupCommand(h.options), 0);
  const second = harness(t, ['1', ''], { runtimes: [RUNTIMES[2]] });
  fs.mkdirSync(path.join(second.home, '.ov-superagent'), { recursive: true });
  fs.copyFileSync(path.join(h.home, '.ov-superagent', 'config.json'), path.join(second.home, '.ov-superagent', 'config.json'));
  second.options.allocate = async () => 3739;
  assert.equal(await setupCommand(second.options), 0);
  const manifest = second.manifest();
  assert.deepEqual(manifest.agents.map(({ id, model, port }) => [id, model, port]), [['bob', 'pi', 3738], ['ken', 'pi', 3739]]);
  assert.deepEqual(manifest.env, {});
  assert.equal(manifest.defaultInstance, 'bob');
});

test('a mailbox comes beside an IM, and is checked as it is added', async (t) => {
  //                    change  IMs: email alone, then with Feishu  another?  and one more?  save
  const h = harness(t, ['2',    '5', '3', '1,3',                    'y',      'n',           '11']);
  const before = existing(h, {});
  const accounts = ['alice.example@gmail.com', '10001@qq.com'];
  const taken = [];
  h.options.connect.email = async ({ taken: given }) => {
    h.calls.push(['email']);
    taken.push(given);
    return { address: accounts.shift(), password: 'p', imap: { host: 'imap.x.com', port: 993 }, smtp: { host: 'smtp.x.com', port: 465 } };
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /邮箱不能单独接/);
  const file = (id) => path.join(h.home, '.ov-superagent', 'email', 'asd', `${id}.json`);
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'email'],
    emailAccounts: [{ id: 'email-gmail', config: file('email-gmail') }, { id: 'email-qq', config: file('email-qq') }] }]);
  assert.deepEqual(taken, [[], ['alice.example@gmail.com']]);
  assert.equal(JSON.parse(fs.readFileSync(file('email-qq'), 'utf8')).address, '10001@qq.com');
  if (supportsFileModes) assert.equal(fs.statSync(file('email-gmail')).mode & 0o777, 0o600);
  assert.deepEqual(h.calls, [['email'], ['email'], ['restart', 'asd']]);

  const discarded = harness(t, ['2', '5', '1,3', 'n', '12']);
  existing(discarded, {});
  assert.equal(await setupCommand(discarded.options), 0);
  assert.equal(fs.existsSync(path.join(discarded.home, '.ov-superagent', 'email')), false, 'nothing is written before it is saved');
});

// OpenViking servers that let in their own key only, and nothing else at all.
const keyedServers = (keys) => async (url, init) => {
  const server = Object.keys(keys).find((address) => url.startsWith(address));
  if (!server) throw new Error('offline');
  if (url.endsWith('/health')) return Response.json({ status: 'ok', auth_mode: 'api_key' });
  return init.headers['X-API-Key'] === keys[server] ? Response.json({ status: 'ok', result: [] }) : Response.json({ status: 'error' }, { status: 401 });
};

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
  assert.doesNotMatch(h.written(), /在哪里和它聊天|助手的记忆/);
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

// The change menu: 1 名字 2 角色 3 工作目录 4 运行时 5 IM 6 飞书应用 7 主渠道 8 邮箱 9 OpenViking 10 其他设置 11 保存 12 放弃.
test('changing an instance lists every setting; only the ones opened change', async (t) => {
  //                    change asd  IMs  lark+weixin  primary  weixin  save
  const h = harness(t, ['2',        '5', '1,2',       '7',     '2',    '11']);
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  const [after] = h.manifest().agents;
  assert.deepEqual(after, { ...before, connectors: ['lark', 'weixin'], channel: 'weixin' });
  // The list shows every value; what was changed is marked.
  assert.match(h.written(), /1\) 机器人名字\s+ASD\n  2\) 角色\s+保持现在的 soul\n  3\) 工作目录\s+~[\\/]ws\n  4\) Agent 运行时\s+Codex\n  5\) 接入的 IM\s+飞书\n  6\) 飞书应用\s+现在的应用\n  7\) 主渠道\s+飞书\n  8\) 邮箱\s+没有接\n  9\) OpenViking\s+~[\\/]\.ov-superagent[\\/]ov[\\/]asd\.json\n  10\) 其他设置\s+群聊回应：每条消息 · 都关着\n\n  11\) 保存\n  12\) 放弃修改/);
  assert.match(h.written(), /5\) 接入的 IM\s+飞书、微信（已改）[\s\S]*7\) 主渠道\s+微信（已改）\n[\s\S]*\n\n  11\) 保存（2 项改动）\n  12\) 放弃修改/);
  assert.match(h.written(), /将修改 ASD：\n  接入微信（用手机扫码）\n  主渠道：飞书 → 微信\n/);
  assert.deepEqual(h.calls.map((call) => call.slice(0, 2)), [['weixin', before.dataDir], ['restart', 'asd']]);
  assert.match(h.written(), /ASD 已更新\n  微信：先给它发一句「你好」/);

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
  //                    change runtime  TraeX: refused, then Pi  save
  const h = harness(t, ['2',    '4',     '3', '2',               '11'], { runtimes: [...RUNTIMES,
    { id: 'traex', label: 'TraeX', model: 'traex', bin: '/opt/traex', binEnv: 'TRAEX_BIN', available: false, note: '未登录' }] });
  const before = existing(h, {});
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents, [{ ...before, model: 'pi' }]);
  assert.deepEqual(h.calls, [['restart', 'asd']]);
  // What cannot run says why and is not to be chosen; what is not here is not in the list.
  assert.match(h.written(), /\? Agent 运行时\n {2}1\) Codex {2}已登录\n {2}2\) Pi {2}内置 · ok\n {2}3\) TraeX {2}未登录（不可选）\n {2}这台机器上没有 Claude Code，装好并登录后会列在这里\n/);
  assert.match(h.written(), /运行时：codex: → pi/);

  // The search is only for whoever opens that setting.
  const renamed = harness(t, ['2', '1', 'Renamed', '11']);
  existing(renamed, {});
  const never = () => new Promise(() => {});
  renamed.options.detect.search = () => ({ best: never, all: never });
  assert.equal(await setupCommand(renamed.options), 0);
  assert.equal(renamed.manifest().agents[0].displayName, 'Renamed');
  assert.deepEqual(renamed.manifest().env, {}, 'nothing new is pinned for a runtime that stays');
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
  assert.match(text, /1\) 会议纪要入库\s+关 · [^\n]+\n  2\) Skill 自动推送\s+关 · 找它的消息和交给 worker 的任务自动附上可能用得上的 OpenViking Skill；关着时查记忆也会带出\n  3\) 任务中途进展\s+关 · 交给 worker 的任务做到一半有了确定的结论，先在原对话里说一声；最终结果照常\n  4\) 群聊回应\s+每条消息 · 什么样的群消息[^\n]+但不会因此发言\n  5\) 隐私授权\s+同意 · 要不要让它用你的身份\n  6\) 完成/);
  assert.match(text, /1\) 会议纪要入库\s+开 · /, 'a switch shows its new value at once');
  assert.match(text, /10\) 其他设置\s+群聊回应：有人找它时 · 都关着（已改）/);
  assert.match(text, /将修改 ASD：\n  群聊回应：每条消息 → 有人找它时\n/, 'only what wakes it changes, not the session');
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
  assert.match(h.written(), /将修改 ASD：\n  Skill 自动推送：关 → 开\n/, 'only a restart: the policy is the same');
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
  assert.match(h.written(), /将修改 ASD：\n  任务中途进展：关 → 开\n/, 'only a restart: the policy is the same');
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
  assert.match(text, /将修改 ASD：\n  群聊回应：每条消息 → AI 判断相关时\n  判断用的小模型：没配 → systemone · doubao-seed-2-1-lite-260915\n  把 ARK_API_KEY 写入 secrets\.env\n/);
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

test('setup keeps a console runtime judge when enabling smart and clears it when switching to an API', async (t) => {
  const keep = harness(t, ['2', '10', '4', '2', '7', '11']);
  const before = existing(keep, { listenJudgeRuntime: { source: 'router' } });
  assert.equal(await setupCommand(keep.options), 0);
  assert.deepEqual(keep.manifest().agents, [before]);
  assert.match(keep.written(), /判断用的小模型：跟随 Router/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(before.dataDir, 'listen.json'), 'utf8')), { '*': 'smart' });

  const swap = harness(t, ['2', '10', '5', '2', '', '', '', 'example-key', '7', '11']);
  const { listenJudgeRuntime, ...rest } = existing(swap, { listenJudgeRuntime: { source: 'pi', model: 'sample/example-v1' } });
  assert.equal(await setupCommand(swap.options), 0);
  assert.deepEqual(swap.manifest().agents, [{ ...rest, listenJudge: { api: 'systemone', model: 'doubao-seed-2-1-lite-260915' } }]);
  assert.match(swap.written(), /pi · sample\/example-v1 → systemone/);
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

test('a Feishu instance that never answered is asked first; 其他设置 can change the answer later', async (t) => {
  //                    change  agree  save
  const h = harness(t, ['2',    '1',   '11']);
  const before = existing(h, { privacyConsent: undefined });
  h.options.agree = askConsent;
  h.options.connect.larkAgree = async () => assert.fail('it was given everything: nothing to ask Feishu for');
  assert.equal(await setupCommand(h.options), 0);
  const [saved] = h.manifest().agents;
  assert.equal(saved.privacyConsent.version, PRIVACY_CONSENT_VERSION);
  assert.ok(!Number.isNaN(Date.parse(saved.privacyConsent.acceptedAt)), 'when it was agreed to is kept');
  assert.deepEqual(saved.privacyConsent.capabilities, CONSENT.capabilities);
  assert.deepEqual({ ...saved, privacyConsent: undefined }, { ...before, privacyConsent: undefined });
  assert.doesNotMatch(h.written(), /── 隐私授权 ──/);
  assert.match(h.written(), /隐私授权：同意\n/, 'the change list says what was answered');

  // Answered for this notice, it is not asked again; 其他设置 opens it.
  //                       change  other  access  do not agree  done  save
  const later = harness(t, ['2',   '10',  '5',    '2',          '6',  '11']);
  const was = existing(later, { meetingNotes: true });
  later.options.agree = askConsent;
  later.options.connect.larkDecline = async ({ agent }) => { later.calls.push(['larkDecline', agent.id]); return { ownerOpenId: 'ou_owner' }; };
  assert.equal(await setupCommand(later.options), 0);
  assert.equal(later.written().match(/同意它用你的身份读写飞书吗/g).length, 1);
  assert.match(later.written(), /可在飞书开放平台修改权限，重新授权请运行 setup\n/);
  assert.match(later.written(), /会议纪要要用你的身份读，会议纪要入库随之关掉/);
  assert.match(later.written(), /隐私授权：不同意（删除你的飞书登录）\n/);
  // Its login is gone before the manifest says so and before it restarts.
  assert.deepEqual(later.calls, [['larkDecline', 'asd'], ['restart', 'asd']]);
  const [{ privacyConsent, ...agent }] = later.manifest().agents;
  assert.deepEqual(privacyConsent.capabilities, []);
  const { privacyConsent: before2, ...kept2 } = was;
  assert.deepEqual(agent, { ...kept2, meetingNotes: false, larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_owner' });

  // The answer it has already changes nothing.
  for (const [row, answer] of [['1', {}], ['2', { larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_kept', privacyConsent: DECLINED.consent }]]) {
    const same = harness(t, ['2', '10', '5', row, '6', '11']);
    const kept = existing(same, answer);
    same.options.agree = askConsent;
    assert.equal(await setupCommand(same.options), 0);
    assert.match(same.written(), /可在飞书开放平台修改权限/);
    assert.match(same.written(), /没有改动/);
    assert.deepEqual([same.manifest().agents, same.calls], [[kept], []]);
  }
});

test('confirming an existing Q&A role removes owner chats even when both answers say agree', async (t) => {
  const review = harness(t, ['2', '10', '5', '1', '6', '11'], { soulText: rolePresetText('qa') });
  existing(review, {});
  review.options.agree = askConsent;
  review.options.connect.larkAgree = async () => assert.fail('narrowing access must never request more permissions');
  assert.equal(await setupCommand(review.options), 0);
  const [saved] = review.manifest().agents;
  assert.deepEqual(saved.privacyConsent.capabilities, WITHOUT_CHATS.capabilities);
  assert.ok(!instanceScopes(saved).user.some((scope) => /^(im:|mail:|search:message)/.test(scope)));
  assert.match(review.written(), /隐私授权：同意，不含聊天和邮箱/);
  assert.deepEqual(review.calls, [['restart', 'asd']]);

  const unchanged = harness(t, ['2', '10', '5', '1', '6', '11'], { soulText: rolePresetText('qa') });
  const before = existing(unchanged, { privacyConsent: { ...WITHOUT_CHATS, capabilities: ['ownerCalendar', 'ownerDocs'] } });
  unchanged.options.agree = askConsent;
  assert.equal(await setupCommand(unchanged.options), 0);
  assert.deepEqual([unchanged.manifest().agents, unchanged.calls], [[before], []]);
});

test('v1 consent requires a fresh choice and is replaced only on save', async (t) => {
  const old = { ...CONSENT, version: 1 };
  for (const [choice, action] of [['1', '11'], ['2', '11'], ['2', '12']]) {
    const review = harness(t, ['2', '', choice, action], { soulText: rolePresetText('colleague') });
    const before = existing(review, { privacyConsent: old });
    review.options.agree = askConsent;
    review.options.connect.larkAgree = async () => assert.fail('the version alone does not require new scopes');
    review.options.connect.larkDecline = async () => {
      review.calls.push(['decline']);
      return { ownerOpenId: 'ou_kept' };
    };
    assert.equal(await setupCommand(review.options), 0);
    assert.match(review.written(), /还没选：输入一个编号/);
    if (action === '12') {
      assert.deepEqual([review.manifest().agents, review.calls], [[before], []]);
      continue;
    }
    const [saved] = review.manifest().agents;
    assert.equal(saved.privacyConsent.version, 2);
    assert.deepEqual(saved.privacyConsent.capabilities, choice === '1' ? CONSENT.capabilities : []);
    assert.equal(saved.larkMessageAccess ?? 'owner', choice === '1' ? 'owner' : 'bot');
    assert.deepEqual(review.calls, [...(choice === '2' ? [['decline']] : []), ['restart', 'asd']]);
  }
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
  assert.deepEqual(replaced.souls.map(([kind, { content }]) => [kind, content]), [['read', undefined], ['write', rolePresetText('qa')]]);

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

test('with no agent that can run and nobody to ask, setup says what to install and fails', async (t) => {
  const h = harness(t, [], { runtimes: RUNTIMES.map((runtime) => ({ ...runtime, available: false })) });
  assert.equal(await setupCommand(h.options), 1);
  // The one installed here says why it cannot; what is not here is not listed.
  assert.match(h.written(), /这台机器上的 agent 现在都用不了：\n\s+Codex {2}已登录\n\s+装好并登录 Codex 或 Claude Code，再运行 \S+ setup\n/);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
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
  h.options.detect.search = () => foundRuntimes(detections++ === 0 ? none : RUNTIMES);
  let launched = 0;
  h.options.connect.pi = async () => { launched += 1; };
  const answering = (async () => {
    const until = async (text) => { while (!written.includes(text)) await new Promise((resolve) => setTimeout(resolve, 5)); };
    await until('现在怎么办');
    input.write('\r');
    // Pi found a model: the questions go on, and stopping there saves nothing.
    await until('在哪里和它聊天');
    input.write('\x03');
  })();
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await answering;
  assert.deepEqual([launched, detections], [1, 2]);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
});

test('quitting to log in to Codex or Claude Code is not a failure', async (t) => {
  const none = RUNTIMES.map((runtime) => ({ ...runtime, available: false }));
  const h = terminalHarness(t, { runtimes: none,
    ov: { configPath: null, url: 'https://ov.example', config: { url: 'https://ov.example', api_key: 'k' }, usable: true, identity: { mode: 'key' } } });
  // Pi can still be offered, so the question is reached before the answer matters.
  h.options.connect.pi = async () => {};
  const driving = h.drive([['现在怎么办', DOWN, '\r']]);
  // The installer chains this exit code into its own: a deliberate pause must
  // not make the install look like it failed.
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  assert.match(h.screen(), /装好并登录 Codex 或 Claude Code，再运行 .*setup/);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
  // What they typed before is not typed twice.
  assert.match(h.screen(), /已保存 OpenViking 连接/);
  assert.deepEqual(JSON.parse(fs.readFileSync(savedOVConfigPath(h.home), 'utf8')), { url: 'https://ov.example', api_key: 'k' });
});

// A terminal for setup: keys are typed one at a time, each once the screen
// shows what it answers.
function terminalHarness(t, options) {
  const h = harness(t, [], options);
  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {} });
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns: 100, rows: 50, getColorDepth: () => 1 });
  let written = '';
  output.on('data', (chunk) => { written += chunk.toString().replaceAll('\r\n', '\n'); });
  h.options.prompter = new Prompter({ input, output, env: {}, setupWizard: true });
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

// A session over ssh, where no page opens by itself.
const NO_BROWSER = { SSH_CONNECTION: '10.0.0.1 22' };

const LEFT = '\x1b[D';
const RIGHT = '\x1b[C';
const DOWN = '\x1b[B';

test('← goes back through a new instance\'s questions; another answer there drops what followed from the first', async (t) => {
  const h = terminalHarness(t);
  h.options.agree = askConsent;
  const driving = h.drive([
    ['在哪里和它聊天', RIGHT], ['同意它用你的身份读写飞书吗', LEFT],
    ['在哪里和它聊天', DOWN, '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  const [agent] = h.manifest().agents;
  assert.deepEqual([agent.channel, agent.privacyConsent, agent.meetingNotes], ['weixin', undefined, false]);
  assert.deepEqual(h.calls.map(([kind]) => kind), ['weixin', 'start', ...consoleStart.map(([kind]) => kind)]);
});

test('← on the Feishu page is back at the consent; an account that cannot run bots is back at the chat app, saying why', async (t) => {
  const h = terminalHarness(t);
  h.options.agree = askConsent;
  const connect = h.options.connect.lark;
  const ends = [new GoBack(), new GoBack('这个飞书账号不能运行机器人')];
  h.options.connect.lark = async (options) => { if (ends.length) throw ends.shift(); return connect(options); };
  const driving = h.drive([
    ['在哪里和它聊天', '\r'], ['同意它用你的身份读写飞书吗', DOWN, '\r'],
    // Asked again, and again nothing is chosen.
    ['同意它用你的身份读写飞书吗', '\r', DOWN, '\r'],
    ['这个飞书账号不能运行机器人'], ['在哪里和它聊天', '\r'], ['同意它用你的身份读写飞书吗', DOWN, DOWN, '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  const [{ larkMessageAccess, privacyConsent: { version, capabilities: allowed } }] = h.manifest().agents;
  assert.deepEqual([larkMessageAccess, version, allowed], ['bot', PRIVACY_CONSENT_VERSION, []], 'the last answer, not the first');
  assert.equal(h.calls.filter(([kind]) => kind === 'lark').length, 1);
});

test('QQ verification cannot go back after Slack has already bound in the same setup', async (t) => {
  const h = terminalHarness(t);
  const verified = [];
  h.options.connect.slack = async ({ canGoBack }) => { verified.push(['slack', canGoBack]); };
  h.options.connect.qq = async ({ canGoBack }) => { verified.push(['qq', canGoBack]); };
  existing(h, {});
  const driving = h.drive([
    ['要做什么', DOWN, '\r'], ['放弃修改', DOWN, DOWN, DOWN, DOWN, '\r'],
    ['接入哪些 IM', ' ', DOWN, DOWN, DOWN, DOWN, ' ', DOWN, ' ', RIGHT],
    ['放弃修改', DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  assert.deepEqual(verified, [['slack', true], ['qq', false]]);
  const [agent] = h.manifest().agents;
  assert.deepEqual(agent.connectors, ['slack', 'qq']);
  assert.equal(agent.channel, 'slack');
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

test('back from Telegram key entry is back at the chat app, with nothing saved or started', async (t) => {
  const h = terminalHarness(t);
  h.options.connect.telegram = connectTelegram;
  const driving = h.drive([
    ['在哪里和它聊天', DOWN, DOWN, DOWN, '\r'], ['Telegram Bot token', LEFT], ['在哪里和它聊天', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'config.json')), false);
  assert.equal(fs.existsSync(path.join(h.home, '.ov-superagent', 'data', 'bob', 'telegram')), false);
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

test('a new instance\'s OV menu is a step like the others: ← leaves it, ← comes back to it, and a new choice rewrites the config', async (t) => {
  const h = terminalHarness(t);
  const before = existing(h, {});
  fs.mkdirSync(path.join(h.home, '.openviking'));
  fs.writeFileSync(path.join(h.home, '.openviking', 'ovcli.conf'), JSON.stringify({ url: 'https://first.example', api_key: 'one' }));
  const saved = JSON.stringify({ url: 'https://second.example', api_key: 'two' });
  fs.writeFileSync(savedOVConfigPath(h.home), saved);
  h.options.configureOV = configureOpenViking;
  h.options.detect.openViking = detectOpenViking;
  h.options.allocate = async () => 3739;
  h.options.fetchImpl = keyedServers({ 'https://first.example': 'one', 'https://second.example': 'two' });
  const driving = h.drive([
    ['要做什么', '\r'],
    ['助手的记忆存在哪个 OpenViking', LEFT],
    ['要做什么', '\r'],
    // The connection typed in setup last time is listed first.
    ['助手的记忆存在哪个 OpenViking', '\r'],
    // The instance's OV config is written by now.
    ['在哪里和它聊天', LEFT],
    ['助手的记忆存在哪个 OpenViking', DOWN, '\r'],
    ['在哪里和它聊天', '\r'],
  ]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  const [unchanged, fresh] = h.manifest().agents;
  assert.deepEqual(unchanged, before);
  assert.deepEqual(fs.readdirSync(path.join(h.home, '.ov-superagent', 'ov')), ['bob.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(fresh.ovConfig, 'utf8')), { url: 'https://first.example', api_key: 'one' });
  assert.equal(fs.readFileSync(savedOVConfigPath(h.home), 'utf8'), saved, 'the CLI config is found anyway; nothing to save');
});

test('← on the consent asked before changing an instance goes back to 要做什么, not out of setup', async (t) => {
  const h = terminalHarness(t);
  const before = existing(h, { privacyConsent: undefined });
  h.options.agree = askConsent;
  const driving = h.drive([
    ['要做什么', DOWN, '\r'],
    ['同意它用你的身份读写飞书吗', LEFT],
    // Back where the instance was chosen; nothing was changed or saved.
    ['要做什么', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.deepEqual(h.manifest().agents, [JSON.parse(JSON.stringify(before))], 'nothing saved, the consent still unasked');
  assert.deepEqual(h.calls, []);
});

test('in the change list, ← leaves a setting as it was; ← on the list goes back to 要做什么', async (t) => {
  const h = terminalHarness(t);
  existing(h, {});
  let searches = 0;
  h.options.detect.search = () => { searches += 1; return foundRuntimes(RUNTIMES); };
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
  assert.equal(searches, 1, 'the machine is searched once');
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
  // The same back and forth as: change → 接入的 IM → ← → ← → 新建 → 在哪里和它聊天 ← → change.
  const driving = h.drive([
    ['要做什么', DOWN, '\r'],
    ['放弃修改', DOWN, DOWN, DOWN, DOWN, '\r'],
    ['接入哪些 IM', LEFT],
    ['放弃修改', LEFT],
    ['要做什么', '\r'],
    ['在哪里和它聊天', LEFT],
    ['要做什么', DOWN, '\r'],
    ['放弃修改', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  const record = stripAnsi(h.options.prompter.transcript.join(''));
  assert.doesNotMatch(record, /↩|新建一个实例|接入哪些 IM|在哪里和它聊天/);
  assert.equal(record.match(/要做什么 · 修改 ASD/g).length, 1);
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
  await assert.rejects(registerApp({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, scopes: { tenant: [], user: [] }, register, canGoBack: true, env: NO_BROWSER }),
    { name: 'GoBack' });
  assert.equal(aborted, true);
});

test('setup asks for the full permission.json scope set', () => {
  const scopes = larkScopes();
  assert.ok(scopes.tenant.includes('im:message.group_msg'));
  assert.ok(scopes.user.includes('im:message.group_msg:get_as_user'));
  assert.ok(scopes.tenant.length > 100 && scopes.user.length > 100);
});

test('Feishu is asked for what the owner agreed to and no more', () => {
  const all = larkScopes();
  assert.deepEqual(larkScopes('owner', ['ownerMessages', 'ownerDocs']), all);
  assert.ok(!all.tenant.includes('search:message'));

  // Without their chats and mail: none of those scopes, all of the others, and search as the bot.
  const without = larkScopes('owner', ['ownerDocs', 'ownerCalendar']);
  const left = all.user.filter((scope) => !without.user.includes(scope));
  assert.ok(left.includes('search:message') && left.includes('im:message.p2p_msg:get_as_user') && left.includes('mail:user_mailbox.message.body:read'));
  assert.ok(left.every((scope) => /^(im|mail):|^search:message$/.test(scope)), left.join());
  assert.ok(without.user.includes('search:docs:read') && without.user.includes('offline_access'));
  assert.deepEqual(without.tenant, [...all.tenant, 'search:message']);

  // The bot's own identity: no user scopes at all.
  assert.deepEqual(larkScopes('bot', []), { tenant: without.tenant, user: [] });

  // An instance goes by its record; one from before the question was given everything.
  assert.deepEqual(instanceScopes({ privacyConsent: WITHOUT_CHATS }), without);
  assert.deepEqual(instanceScopes({ privacyConsent: CONSENT }), all);
  assert.deepEqual(instanceScopes({ larkMessageAccess: 'bot' }).user, []);
  assert.deepEqual(instanceScopes({}), all);
});

// The Feishu/Lark connection as setup hands it over, recorded.
function recordLark(h, result = {}, profiles = []) {
  const given = [];
  h.options.connect.lark = async (options) => {
    given.push(options);
    const profile = options.resolveProfile ? await options.resolveProfile(result.name, profiles) : options.profile;
    h.calls.push(['lark', options.plan.id, profile]);
    return { profile, ownerOpenId: 'ou_owner', ...result };
  };
  return given;
}

test('the name confirmed on Feishu determines the new instance, login and storage together', async (t) => {
  const h = harness(t, ['']);
  h.options.suggest = () => ({ id: 'theo', displayName: 'Theo' });
  const [name, id] = ['Cook', 'cook'];
  const given = recordLark(h, { name });
  assert.equal(await setupCommand(h.options), 0);
  const { agents: [agent], defaultInstance } = h.manifest();
  const root = path.join(h.home, '.ov-superagent');
  assert.deepEqual([agent.displayName, agent.id, defaultInstance, agent.profile], [name, id, id, 'superagent-cook']);
  assert.equal(agent.workspace, path.join(h.home, 'superagent-workspace', id));
  assert.equal(agent.dataDir, path.join(root, 'data', id));
  assert.equal(agent.ovConfig, path.join(root, 'ov', 'cook.json'));
  assert.equal(readOVConfig(agent.ovConfig).user, id);
  assert.deepEqual(given[0].plan, { id, displayName: name, dataDir: agent.dataDir });
  assert.deepEqual(fs.readdirSync(path.join(root, 'ov')), ['cook.json']);
  assert.deepEqual(fs.readdirSync(path.join(h.home, 'superagent-workspace')), [id]);
  assert.equal(fs.existsSync(path.join(root, 'data', 'theo')), false);
  assert.deepEqual(h.calls.find(([kind]) => kind === 'lark'), ['lark', id, agent.profile]);
  assert.ok(h.calls.some(([kind, target]) => kind === 'start' && target === id));
});

test('a new Chinese Feishu name replaces the suggested ID everywhere and avoids occupied paths', async (context) => {
  for (const occupied of [false, true]) {
    const review = harness(context, ['']);
    review.options.suggest = () => ({ id: 'zoe', displayName: 'Zoe' });
    const root = path.join(review.home, '.ov-superagent');
    const workspace = path.join(review.home, 'superagent-workspace');
    const taken = path.join(root, 'ov', 'duoduo-2.json');
    if (occupied) {
      fs.mkdirSync(path.join(workspace, 'duoduo'), { recursive: true });
      fs.mkdirSync(path.dirname(taken), { recursive: true });
      fs.writeFileSync(taken, 'untouched');
    }
    recordLark(review, { name: '多多' });
    assert.equal(await setupCommand(review.options), 0);
    const { agents: [agent], defaultInstance } = review.manifest();
    const id = occupied ? 'duoduo-3' : 'duoduo';
    assert.deepEqual([agent.displayName, agent.id, defaultInstance, agent.profile], ['多多', id, id, `superagent-${id}`]);
    assert.equal(agent.workspace, path.join(workspace, id));
    assert.equal(agent.dataDir, path.join(root, 'data', id));
    assert.equal(agent.ovConfig, path.join(root, 'ov', `${id}.json`));
    assert.equal(readOVConfig(agent.ovConfig).user, id);
    assert.ok(review.written().includes(`多多 (${id}) 已就绪`));
    assert.ok(!fs.existsSync(path.join(root, 'ov', 'zoe.json')));
    assert.ok(!fs.existsSync(path.join(workspace, 'zoe')));
    if (occupied) assert.equal(fs.readFileSync(taken, 'utf8'), 'untouched');
  }
});

test('a Feishu name gets one free suffix across existing instances, paths, profiles and shared memory', async (t) => {
  const h = harness(t, ['1', ''], { ov: { url: 'https://ov.example', usable: true, authMode: 'api_key',
    identity: { mode: 'key' }, sharedWith: 'Cook', config: { url: 'https://ov.example', api_key: 'k' } } });
  const before = existing(h, { displayName: 'COOK' });
  h.options.allocate = async () => 3739;
  h.options.fetchImpl = async (url) => {
    if (!decodeURIComponent(url).includes('viking://~/resources/superagent')) throw new Error('offline');
    return Response.json({ status: 'ok', result: [{ uri: 'viking://user/amy/resources/superagent/cook-6', isDir: true }] });
  };
  const root = path.join(h.home, '.ov-superagent');
  fs.mkdirSync(path.join(h.home, 'superagent-workspace', 'cook-2'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'cook-3'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ov'), { recursive: true });
  const occupied = path.join(root, 'ov', 'cook-4.json');
  fs.writeFileSync(occupied, 'untouched');
  recordLark(h, { name: 'Cook' }, [{ name: 'superagent-cook-5' }]);
  assert.equal(await setupCommand(h.options), 0);
  const [old, agent] = h.manifest().agents;
  assert.deepEqual(old, before);
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'untouched');
  assert.equal(agent.id, 'cook-7');
  assert.equal(agent.displayName, 'Cook');
  assert.equal(agent.workspace, path.join(h.home, 'superagent-workspace', agent.id));
  assert.equal(agent.ovConfig, path.join(root, 'ov', 'cook-7.json'));
  assert.equal(agent.soulUri, 'viking://~/resources/superagent/cook-7/SOUL.md');
  assert.equal(h.souls.at(-1)[1].uri, agent.soulUri);
});

test('Feishu display names never become raw paths or reserved instance IDs', async (t) => {
  for (const [name, id] of [['../Cook\\Book!', 'cook-book'], ['123', 'bot-123'], ['..', 'bob'], ['CON', 'con-2'],
    ['Console', 'console-2'], ['A'.repeat(40), 'a'.repeat(32)], ['Ｃｏｏｋ', 'cook'],
    ['多多 AI-２', 'duoduo-ai-2'], ['小绿', 'xiaolv'], ['多'.repeat(20), 'duo'.repeat(10) + 'du'], ['✨', 'bob']]) {
    const h = harness(t, ['']);
    recordLark(h, { name });
    assert.equal(await setupCommand(h.options), 0);
    const [agent] = h.manifest().agents;
    assert.equal(agent.displayName, name);
    assert.equal(agent.id, id);
    assert.equal(agent.workspace, path.join(h.home, 'superagent-workspace', id));
    assert.equal(agent.ovConfig, path.join(h.home, '.ov-superagent', 'ov', `${id}.json`));
  }
});

test('renaming on Feishu reuses the already registered OpenViking identity', async (t) => {
  const h = harness(t, [''], { ov: REGISTERING });
  const calls = [];
  h.options.fetchImpl = async (url, init) => {
    if (url.endsWith('/studio/')) throw new Error('offline');
    calls.push(init.method);
    return Response.json({ status: 'ok', result: { user_id: 'boss.bob', user_key: 'user-key' } });
  };
  recordLark(h, { name: 'Cook' });
  assert.equal(await setupCommand(h.options), 0);
  const [agent] = h.manifest().agents;
  assert.equal(path.basename(agent.ovConfig), 'cook.json');
  assert.equal(readOVConfig(agent.ovConfig).api_key, 'user-key');
  assert.deepEqual(calls, ['POST']);
});

test('a new Feishu bot is made on its page and takes the name it was given there; what it was asked for is kept, and where to edit it said', async (t) => {
  const h = harness(t, ['']);
  const missing = { scopes: { tenant: [], user: ['vc:note:read'] }, events: [], callbacks: [] };
  const given = recordLark(h, { name: '小维', appId: 'cli_new', brand: 'lark', asked: { appId: 'cli_new', scopes: larkScopes(), missing } });
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual([given[0].source, given[0].access, given[0].capabilities, given[0].app, given[0].heading], ['create', 'owner', CONSENT.capabilities, null, null]);
  const [agent] = h.manifest().agents;
  assert.deepEqual([agent.id, agent.displayName, agent.larkMessageAccess], ['xiaowei', '小维', undefined]);
  assert.match(h.written(), /\n小维 \(xiaowei\) 已就绪\n/);
  assert.match(h.written(), /可在飞书开放平台修改权限\n/);
  assert.match(h.written(), /\n {2}改权限：https:\/\/open\.larksuite\.com\/app\/cli_new\/auth\n/);
  // Not asked for again at every setup.
  assert.deepEqual(withoutAsked(missing, { dataDir: agent.dataDir, appId: 'cli_new' }).scopes.user, []);
});

test('changing the app to one whose account cannot run bots comes back to the list, saying why, with nothing saved', async (t) => {
  //                    change asd  飞书应用  create  save  discard
  const h = harness(t, ['2',        '6',      '2',    '11', '12']);
  const before = existing(h, {});
  h.options.connect.lark = async () => { throw new GoBack('飞书不给应用 cli_doubao 发访问凭证'); };
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /⚠ 飞书不给应用 cli_doubao 发访问凭证\n[\s\S]*6\) 飞书应用\s+新建或选一个机器人（已改）/);
  assert.match(h.written(), /已放弃，没有保存任何改动/);
  assert.deepEqual(h.manifest().agents, [before]);
});

test('another app is picked on a page, or typed in and checked at once, which leaves one page to confirm', async (t) => {
  //                    change asd  飞书应用  by hand  App ID     secret  tenant  save
  const h = harness(t, ['2',        '6',      '3',     'cli_abc', 'sec',  '2',    '11']);
  existing(h, {});
  const given = recordLark(h);
  const agreed = [];
  h.options.agree = async (prompter, about) => { agreed.push(about); return AGREED; };
  const checked = [];
  h.options.fetchImpl = async (url, init) => {
    if (!url.endsWith('/tenant_access_token/internal')) return { json: async () => ({ code: 99991672, msg: 'no permission' }) };
    checked.push([url, JSON.parse(init.body)]);
    return { json: async () => ({ code: 0, tenant_access_token: 't' }) };
  };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(checked, [['https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal', { app_id: 'cli_abc', app_secret: 'sec' }]]);
  assert.equal(given[0].source, 'manual');
  assert.deepEqual(agreed, [{ role: null, runtime: 'Codex', meetings: false, typed: true }]);
  assert.deepEqual(given[0].app, { appId: 'cli_abc', appSecret: 'sec', brand: 'lark', ownerOpenId: null });
  assert.match(h.written(), /6\) 飞书应用\s+应用 cli_abc（已改）/);
  assert.match(h.written(), /将修改 ASD：\n {2}换飞书应用：应用 cli_abc（在浏览器里确认一次）\n/);
  assert.match(h.written(), /这个应用不能同时被别的程序收消息/);
  assert.doesNotMatch(JSON.stringify(h.manifest()), /sec"/);
});

test('an App ID typed in whose account cannot run bots is told so, not called wrong', async (t) => {
  //                    change asd  飞书应用  by hand  App ID        secret  tenant  again?
  const h = harness(t, ['2',        '6',      '3',     'cli_doubao', 's',    '',     'n']);
  existing(h, {});
  h.options.fetchImpl = async () => ({ json: async () => ({ code: 21001, msg: 'access denied by access control policy' }) });
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  const output = h.written();
  assert.match(output, /平台不给这个应用发访问凭证\n {2}⚠ 这个飞书账号不能运行机器人（tenant_access_token failed: code=21001 access denied by access control policy），用豆包账号登录的飞书就是这样。换一个手机号注册的飞书账号或公司的飞书账号下的应用/);
  assert.doesNotMatch(output, /App ID 或 App Secret 不对/);
});

test('an instance with Feishu can switch to another app; the bot takes the app\'s name unless the owner keeps theirs', async (t) => {
  //                    change asd  飞书应用  pick existing  save  call it 小助手
  const h = harness(t, ['2',        '6',      '2',           '11', 'y']);
  const before = existing(h, {});
  fs.mkdirSync(path.join(h.home, '.ov-superagent'), { recursive: true });
  const given = recordLark(h, { name: '小助手', appId: 'cli_picked', brand: 'lark' });
  assert.equal(await setupCommand(h.options), 0);
  assert.match(h.written(), /6\) 飞书应用\s+新建或选一个机器人（已改）/);
  assert.match(h.written(), /将修改 ASD：\n  换飞书应用：新建或选一个机器人（在浏览器里确认两次）\n/);
  assert.deepEqual([given[0].source, given[0].profile], ['select', 'superagent-asd']);
  assert.equal(given[0].resolveProfile, undefined);
  assert.match(h.written(), /这个机器人在飞书里叫「小助手」，OpenViking SuperAgent 里也这么叫它？（选否就还叫「ASD」）/);
  assert.deepEqual(h.manifest().agents, [{ ...before, displayName: '小助手' }]);
  assert.deepEqual(h.calls.map((call) => call.slice(0, 2)), [['lark', 'asd'], ['restart', 'asd'], ['greet', 'ou_owner']]);

  // A bot long called something else keeps that name.
  const keeping = harness(t, ['2', '6', '2', '11', 'n']);
  const kept0 = existing(keeping, {});
  recordLark(keeping, { name: '小助手' });
  assert.equal(await setupCommand(keeping.options), 0);
  assert.deepEqual(keeping.manifest().agents, [kept0]);
  assert.match(keeping.calls.find(([kind]) => kind === 'greet')[2], /我是 ASD/);

  // Keeping the app connects nothing.
  const kept = harness(t, ['2', '6', '1', '11']);
  existing(kept, {});
  assert.equal(await setupCommand(kept.options), 0);
  assert.match(kept.written(), /没有改动/);
  assert.deepEqual(kept.calls, []);
});

test('an instance keeps its answer about the app it has; another app is asked about anew, with nothing chosen', async (t) => {
  // Kept: nothing is asked, and it still reads only its own chats.
  const kept = harness(t, ['2', '1', 'Renamed', '11']);
  const before = existing(kept, { larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_kept' });
  assert.equal(await setupCommand(kept.options), 0);
  assert.doesNotMatch(kept.written(), /同意它用你的身份读写飞书吗/);
  assert.deepEqual(kept.manifest().agents, [{ ...before, displayName: 'Renamed' }]);

  // Another app: its owner is whoever confirmed that app's page.
  //                         change asd  飞书应用  pick existing  nothing, not agreed  save  call it 小助手
  const switched = harness(t, ['2',        '6',      '2',           '', '2',             '11', 'n']);
  const was = existing(switched, { larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_kept' });
  switched.options.agree = askConsent;
  const given = recordLark(switched, { name: '小助手' });
  assert.equal(await setupCommand(switched.options), 0);
  assert.match(switched.written(), /⚠ 同意个人授权后，SuperAgent 会以你的身份使用飞书：\n[\s\S]*\? 同意它用你的身份读写飞书吗\n[\s\S]*还没选：输入一个编号/);
  assert.deepEqual([given[0].access, given[0].capabilities], ['bot', []]);
  const [saved] = switched.manifest().agents;
  assert.deepEqual({ ...saved, privacyConsent: null }, { ...was, larkOwnerOpenId: 'ou_owner', privacyConsent: null });
  assert.deepEqual(saved.privacyConsent.capabilities, []);

  // Agreed this time: the next app acts as the owner, whose login names them.
  const widened = harness(t, ['2', '6', '2', '11', 'n']);
  existing(widened, { larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_kept' });
  recordLark(widened, { name: '小助手' });
  assert.equal(await setupCommand(widened.options), 0);
  assert.equal('larkMessageAccess' in widened.manifest().agents[0], false);
  assert.equal('larkOwnerOpenId' in widened.manifest().agents[0], false);

  // Back to the app it has: what was agreed to for the other one does not count.
  //                      change asd  飞书应用  pick  飞书应用  keep  save
  const back = harness(t, ['2',        '6',      '2',  '6',      '1',  '11']);
  existing(back, {});
  back.options.agree = async () => DECLINED;
  assert.equal(await setupCommand(back.options), 0);
  assert.match(back.written(), /没有改动/);
});

test('an answer stays with the app it was asked about, however the app is changed and changed back', async (t) => {
  // For the app it has, said in this run, it holds after another app was looked at.
  //                         change  other  access  done  飞书应用  pick  飞书应用  keep  save
  const changed = harness(t, ['2',   '10',  '5',    '6',  '6',      '2',  '6',      '1',  '11']);
  existing(changed, {});
  const answers = [DECLINED, AGREED];
  changed.options.agree = async () => answers.shift();
  changed.options.connect.larkDecline = async () => ({ ownerOpenId: 'ou_owner' });
  assert.equal(await setupCommand(changed.options), 0);
  const [agent] = changed.manifest().agents;
  assert.deepEqual([agent.larkMessageAccess, agent.larkOwnerOpenId, agent.privacyConsent.capabilities], ['bot', 'ou_owner', []]);

  // So does the answer of an instance that had none on record.
  const first = harness(t, ['2', '6', '2', '6', '1', '11']);
  const none = existing(first, { privacyConsent: undefined });
  const firstAnswers = [AGREED, DECLINED];
  first.options.agree = async () => firstAnswers.shift();
  assert.equal(await setupCommand(first.options), 0);
  assert.deepEqual(first.manifest().agents, [{ ...none, privacyConsent: CONSENT }]);

  // Agreeing for another app is not for the one it has, also when Feishu was left out in between.
  //                        change  飞书应用  pick  IMs  weixin  IMs  both   keep  save
  const back = harness(t, ['2',     '6',      '2',  '5', '2',    '5', '1,2', '1',  '11']);
  const before = existing(back, { connectors: ['lark', 'weixin'], channel: 'weixin', larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_kept', privacyConsent: DECLINED.consent });
  back.options.connect.larkAgree = async () => assert.fail('nothing to ask Feishu for');
  assert.equal(await setupCommand(back.options), 0);
  assert.match(back.written(), /没有改动/);
  assert.deepEqual(back.manifest().agents, [before]);
});

test('an instance made a Q&A assistant leaves its owner\'s chats and mail', async (t) => {
  const NOTE = /答疑助手查聊天只用机器人自己的身份，隐私授权里不再包含聊天和邮箱/;
  const allowed = (h) => h.manifest().agents[0].privacyConsent.capabilities;
  // Whatever another app was just given.
  //                          change  飞书应用  pick  role  qa   save
  const another = harness(t, ['2',    '6',      '2',  '2',  '2', '11']);
  existing(another, {});
  const given = recordLark(another);
  assert.equal(await setupCommand(another.options), 0);
  assert.match(another.written(), NOTE);
  assert.deepEqual([given[0].capabilities, allowed(another)], [WITHOUT_CHATS.capabilities, WITHOUT_CHATS.capabilities]);

  // The app it has.
  const kept = harness(t, ['2', '2', '2', '11']);
  existing(kept, {});
  assert.equal(await setupCommand(kept.options), 0);
  assert.match(kept.written(), NOTE);
  assert.match(kept.written(), /将修改 ASD：\n {2}角色：[^\n]*\n {2}隐私授权：同意，不含聊天和邮箱\n/);
  assert.deepEqual(allowed(kept), WITHOUT_CHATS.capabilities);

  // A soul left as it is changes nothing after all, nor does a role changed back.
  for (const [answers, soulText] of [[['2', '2', '2', '11', '1'], 'Hand-written soul.'], [['2', '2', '2', '2', '3', '11'], '']]) {
    const same = harness(t, answers, { soulText });
    const before = existing(same, {});
    assert.equal(await setupCommand(same.options), 0);
    assert.deepEqual(same.manifest().agents, [before]);
  }

  // Agreeing once more does not bring them back.
  //                        change  role  qa   other  access  agree  done  save
  const again = harness(t, ['2',    '2',  '2', '10',  '5',    '1',   '6',  '11']);
  existing(again, {});
  again.options.agree = askConsent;
  assert.equal(await setupCommand(again.options), 0);
  assert.match(again.written(), /能看 +你能看到的文档、日历、通讯录、任务和会议纪要（限已授权范围）\n/);
  assert.match(again.written(), /1\) 同意\n {2}2\) 不同意 {2}只有机器人权限，不能以你的身份读取信息\n/);
  assert.deepEqual(allowed(again), WITHOUT_CHATS.capabilities);
});

test('another app for an instance that is a Q&A assistant already is offered what one is given', async (t) => {
  for (const [soulText, role] of [[rolePresetText('qa'), 'qa'], [rolePresetText('colleague'), 'colleague'], ['Hand-written soul.', null], [null, null]]) {
    const h = harness(t, ['2', '6', '2', '11'], { soulText });
    const { ovConfig } = existing(h, {});
    if (soulText === null) h.options.soul.read = async () => { throw new Error('offline'); };
    const agreed = [];
    h.options.agree = async (prompter, about) => { agreed.push(about.role); return AGREED; };
    recordLark(h);
    assert.equal(await setupCommand(h.options), 0);
    assert.deepEqual(agreed, [role]);
    if (soulText !== null) assert.deepEqual(h.souls, [['read', { configPath: ovConfig, uri: LEGACY_OV_SOUL_URI }]]);
  }
});

test('agreeing later asks Feishu for what the app was made without; giving up on that is back at the settings, saying why', async (t) => {
  for (const [was, owner] of [
    [{ larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_kept', privacyConsent: DECLINED.consent }, 'ou_kept'],
    // To a part, when setup asked about each: neither answer is chosen for it.
    [{ privacyConsent: WITHOUT_CHATS }, undefined],
  ]) {
    //                    change  other  access  nothing, agree  done  save
    const h = harness(t, ['2',    '10',  '5',    ...(owner ? [] : ['']), '1', '6', '11']);
    const before = existing(h, was);
    h.options.agree = askConsent;
    h.options.connect.larkAgree = async ({ agent, owner: known }) => {
      h.calls.push(['larkAgree', instanceScopes(agent).user.includes('search:message'), known]);
    };
    assert.equal(await setupCommand(h.options), 0);
    assert.match(h.written(), /隐私授权：同意（在飞书页面上确认）\n/);
    assert.deepEqual(h.calls, [['larkAgree', true, owner], ['restart', 'asd']]);
    const [{ privacyConsent, ...agent }] = h.manifest().agents;
    assert.deepEqual(privacyConsent.capabilities, CONSENT.capabilities);
    const { larkMessageAccess, larkOwnerOpenId, privacyConsent: old, ...rest } = before;
    assert.deepEqual(agent, rest, 'its owner is whoever is logged in');

    //                       change  other  access  nothing, agree  done  save  discard
    const undone = harness(t, ['2',  '10',  '5',    ...(owner ? [] : ['']), '1', '6', '11', '12']);
    const kept = existing(undone, was);
    undone.options.agree = askConsent;
    undone.options.connect.larkAgree = async () => { throw new GoBack('隐私授权没有改成同意：跳过了飞书页面'); };
    assert.equal(await setupCommand(undone.options), 0);
    assert.match(undone.written(), /⚠ 隐私授权没有改成同意：跳过了飞书页面\n[\s\S]*已放弃，没有保存任何改动/);
    assert.deepEqual([undone.manifest().agents, undone.calls], [[kept], []]);
  }
});

test('a new instance whose owner does not agree still starts, on the bot\'s own identity', async (t) => {
  const h = harness(t, ['']);
  h.options.agree = async () => DECLINED;
  const given = recordLark(h);
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual([given[0].access, given[0].capabilities], ['bot', []]);
  const [agent] = h.manifest().agents;
  assert.deepEqual([agent.larkMessageAccess, agent.larkOwnerOpenId, agent.privacyConsent.capabilities, agent.meetingNotes], ['bot', 'ou_owner', [], false]);
});

test('ticking Feishu on an instance that had none asks where its bot comes from, right away', async (t) => {
  //                    change asd  IMs  lark+weixin  create or pick  save
  const h = harness(t, ['2',        '5', '1,2',       '1',             '11']);
  const before = existing(h, { channel: 'weixin', connectors: ['weixin'], profile: undefined });
  const given = recordLark(h);
  assert.equal(await setupCommand(h.options), 0);
  assert.equal(given[0].source, 'select');
  assert.deepEqual(h.manifest().agents, [{ ...before, connectors: ['lark', 'weixin'], profile: 'superagent-asd', privacyConsent: CONSENT }]);
  assert.doesNotMatch(h.written(), /不换，用现在的应用/, 'there is no current app to keep');
});

test('← instead of answering the consent leaves Feishu out', async (t) => {
  const h = terminalHarness(t);
  existing(h, { channel: 'weixin', connectors: ['weixin'], profile: undefined });
  h.options.agree = askConsent;
  const driving = h.drive([
    ['要做什么', DOWN, '\r'], ['放弃修改', DOWN, DOWN, DOWN, DOWN, '\r'],
    ['接入哪些 IM', '\x1b[A', ' ', '\r'], ['飞书机器人', '\r'], ['同意它用你的身份读写飞书吗', LEFT], ['飞书机器人', LEFT],
    ['放弃修改', '\x03'],
  ]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.match(h.screen(), /接入的 IM\s+微信\n/);
  assert.doesNotMatch(h.screen(), /（已改）/);
});

test('an App ID typed in for a bot on a webhook is refused there, and another one can be typed', async (t) => {
  //                    change asd  飞书应用  by hand  App ID      secret  tenant  another?  App ID      secret  tenant  save
  const h = harness(t, ['2',        '6',      '3',     'cli_hook', 's1',   '',     'y',      'cli_good', 's2',   '',     '11']);
  existing(h, {});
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
  assert.match(h.written(), /这个机器人用 webhook 收消息，接不了[\s\S]*换一个应用？/);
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

test('on a terminal, setup says hello and waits for the owner’s answer; s goes on without it', async (t) => {
  for (const arrives of [true, false]) {
    const h = terminalHarness(t);
    h.options.listen = async ({ port }) => {
      h.calls.push(['listen', port]);
      return { wait: async (signal) => arrives || new Promise((resolve) => { signal.addEventListener('abort', () => resolve(false)); }) };
    };
    const driving = h.drive([['在哪里和它聊天', '\r'], ['Bob 在飞书里跟你打招呼了，去回它一下', ...(arrives ? [] : ['s'])]]);
    assert.equal(await setupCommand(h.options), 0);
    await driving;
    const screen = stripAnsi(h.screen());
    // The listener comes first, so that a quick answer counts.
    assert.deepEqual(h.calls.map((call) => call.slice(0, 2)), [['lark', 'bob'], ['start', 'bob'], ...consoleStart, ['listen', 3738], ['greet', 'ou_owner']]);
    assert.match(screen, /Bob 在飞书里跟你打招呼了，去回它一下 0:00（按 s 跳过）/);
    if (arrives) assert.match(screen, /收到你的回复了，飞书这条路是通的\n\nBob 已就绪\n {2}飞书：接着跟它聊就行\n/);
    else assert.match(screen, /\nBob 已就绪\n {2}飞书：它在私聊里跟你打了招呼，回它就行；没看到就搜「Bob」\n/);
    assert.doesNotMatch(screen, /可能是/, 'nothing went wrong');
  }
});

test('a bot that waits for an administrator’s approval is not waited for', async (t) => {
  const h = terminalHarness(t);
  recordLark(h, { awaiting: true });
  h.options.listen = async () => { throw new Error('nothing can arrive yet'); };
  const driving = h.drive([['在哪里和它聊天', '\r']]);
  assert.equal(await setupCommand(h.options), 0);
  await driving;
  assert.match(h.screen(), /Bob 在等企业管理员审核，通过后在飞书里就能和它聊天\n\nBob 已就绪\n {2}(?!飞书)/);
  assert.ok(!h.calls.some(([kind]) => kind === 'greet'), 'it cannot write to anyone yet');
});

test('setup checks connectivity once and leaves each onboarding question to the first conversation', async (t) => {
  for (const [opens, { soulText = '', agree = null, env = {} }] of [
    ['scan', { agree: ['ownerMessages', 'ownerDocs', 'ownerCalendar'] }],
    ['tour', { agree: [] }],
    ['qa', { soulText: rolePresetText('qa'), agree: ['ownerDocs', 'ownerCalendar'] }],
    ['none', { env: { OV_SUPERAGENT_ONBOARDING: 'off' } }],
  ]) {
    const h = harness(t, ['1', ''], { soulText });
    existing(h, {});
    fs.writeFileSync(path.join(h.home, '.ov-superagent', 'config.json'), JSON.stringify({ ...h.manifest(), env }));
    h.options.allocate = async () => 3739;
    if (agree) h.options.agree = async () => ({ access: agree.length ? 'owner' : 'bot', consent: { ...CONSENT, capabilities: agree } });
    assert.equal(await setupCommand(h.options), 0);
    const expected = opens === 'none' ? '你好，我是 Bob，已经在你的电脑上跑起来了。直接给我发消息就行。' : CONNECTED;
    assert.deepEqual(h.calls.filter(([kind]) => kind === 'greet'), [['greet', 'ou_owner', expected]], opens);
    assert.equal(onboardingRole(h.manifest().agents.at(-1)), opens === 'qa' ? 'qa' : 'colleague');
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
    userOpenId: async () => 'ou_owner',
    userScopes: async () => null,
  };
}

// The platform as a picked app's own token sees it: some scopes, its callbacks on a webhook, no message event.
function pickedApp(granted, { pending = false, events = [], callbacks = { callback_type: 'websocket', subscribed_callbacks: [] } } = {}) {
  return async (url) => ({ json: async () => {
    if (url.endsWith('/tenant_access_token/internal')) return { code: 0, tenant_access_token: 't' };
    if (url.includes('/applications/me?')) {
      return { code: 0, data: { app: { app_id: 'cli_old', app_name: '小助手', online_version_id: 'oav_1', unaudit_version_id: pending ? 'oav_2' : '',
        scopes: granted, callback_info: callbacks } } };
    }
    if (url.includes('/app_versions/')) return { code: 0, data: { app_version: { event_infos: events.map((event_type) => ({ event_type })) } } };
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

test('Feishu resolves the final profile before any login changes', async () => {
  const profiles = [{ name: 'superagent-cook', appId: 'cli_kept' }];
  const larkCli = fakeLarkCli(profiles);
  const { prompter } = pipePrompter([]);
  const granted = larkScopes('bot').tenant.map((scope) => ({ scope, token_types: ['tenant'] }));
  const result = await connectLark({ plan: { displayName: 'Theo' }, prompter, larkCli, fetchImpl: pickedApp(granted),
    profile: 'superagent-theo', access: 'bot', settleMs: 0,
    register: async () => ({ client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } }),
    resolveProfile: async (name, listed) => {
      assert.equal(name, '小助手');
      assert.deepEqual(listed, profiles);
      assert.deepEqual(larkCli.calls, []);
      return 'superagent-cook-2';
    } });
  assert.equal(result.profile, 'superagent-cook-2');
  assert.deepEqual(larkCli.calls.map(([, profile]) => profile), Array(3).fill(result.profile));
});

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

test('connecting a picked app: another instance on it is a warning, its new version is waited for, and only the user scopes it has are asked for', async () => {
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
  // It gets no messages until the approval, which is all there is to say; what
  // it lacks until then is for the caller to keep.
  const { asked, ...about } = result;
  assert.deepEqual(about, { profile: 'superagent-new', ownerOpenId: 'ou_owner', appId: 'cli_old', brand: 'feishu', name: '小助手', awaiting: true });
  assert.deepEqual([asked.appId, asked.scopes, asked.missing.scopes.tenant], ['cli_old', scopes, scopes.tenant.slice(0, 2)]);
  const output = written();
  assert.match(output, /实例 Other 也在用应用 cli_old：同时运行时，每条消息只会随机推给其中一个实例。/);
  assert.match(output, /机器人在等管理员审核，通过后就能收消息，不用重新 setup\n/);
  assert.doesNotMatch(output, /个权限|没有订阅|卡片回调/);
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
  (error) => error.name === 'GoBack' && /^这个机器人用 webhook 收消息，接不了/.test(error.notice));
  assert.doesNotMatch(refused.written(), /仍然用这个应用/);
  assert.deepEqual(hooked.calls, []);
});

test('what an app still lacks after its page was confirmed is said once and not asked for at every setup, also while a version awaits approval', async (t) => {
  const { completeLarkApp, larkNeeds } = await import('../src/setup.mjs');
  const scopes = larkScopes();
  const granted = [...scopes.tenant.map((scope) => ({ scope, token_types: ['tenant'] })),
    ...scopes.user.filter((scope) => !scope.startsWith('mail:')).map((scope) => ({ scope, token_types: ['user'] }))];
  const callbacks = { callback_type: 'websocket', subscribed_callbacks: CALLBACKS };
  const register = async () => ({ client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } });
  for (const [pending, events, said, left] of [
    [false, EVENTS, /飞书没有开放 \d+ 个权限（邮箱），用到它们的功能会用不了，其他不受影响/, 0],
    [true, EVENTS, /新加的权限在等管理员审核，通过后自动生效\n/, 0],
    // Without the message event it hears nothing: that stays something to complete.
    [true, EVENTS.filter((event) => event !== MESSAGE_EVENT), /机器人在等管理员审核，通过后就能收消息，不用重新 setup\n/, 1],
  ]) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-app-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const platform = pickedApp(granted, { pending, events, callbacks });
    const larkCli = { ...fakeLarkCli(), get: async ({ pathname }) => {
      const { code, data, bot } = await (await platform(`https://open.feishu.cn${pathname}?`)).json();
      return { code, data: data ?? bot };
    } };
    const agent = { id: 'asd', displayName: 'ASD', profile: 'superagent-asd', dataDir };
    assert.ok((await larkNeeds({ agent, larkCli })).count > left);
    const { prompter, written } = pipePrompter(['y']);
    assert.equal((await completeLarkApp({ agent, prompter, larkCli, register, settleMs: 0 })).updated, true);
    assert.match(written().split('飞书已确认')[1], said);
    assert.doesNotMatch(written().split('飞书已确认')[1], /mail:/, 'named once, before the page');
    assert.equal((await larkNeeds({ agent, larkCli })).count, left);
  }
});

// An instance's app and its owner's login as lark-cli reports them: `has`, the
// scopes the app has; `login`, those its owner has granted, null without one.
function keptApp(t, { has, login = null, openId = 'ou_owner' }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-app-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const now = { has, login };
  const base = fakeLarkCli();
  const larkCli = { ...base,
    get: async ({ pathname }) => {
      const granted = [...now.has.tenant.map((scope) => ({ scope, token_types: ['tenant'] })), ...now.has.user.map((scope) => ({ scope, token_types: ['user'] }))];
      const { code, data, bot } = await (await pickedApp(granted, { events: EVENTS, callbacks: { callback_type: 'websocket', subscribed_callbacks: CALLBACKS } })(`https://open.feishu.cn${pathname}?`)).json();
      return { code, data: data ?? bot };
    },
    userScopes: async () => now.login,
    userOpenId: async () => (now.login ? openId : null),
    beginUserLogin: async (options) => { now.asked = options.scopes; return base.beginUserLogin(options); },
    finishUserLogin: async () => { now.login = now.asked; },
    logoutUser: async ({ profile }) => { base.calls.push(['logout', profile]); now.login = null; },
  };
  return { now, larkCli, agent: { id: 'asd', displayName: 'ASD', profile: 'superagent-asd', dataDir, privacyConsent: CONSENT } };
}

test('agreeing for the app an instance has adds what it lacks on one page and authorizes it on the next, and asks for neither twice', async (t) => {
  const all = larkScopes();
  const pages = [];
  // The page that adds permissions: confirmed, the app has them.
  const page = (now) => async (options) => {
    pages.push(options.addons.scopes);
    options.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=A', expireIn: 600 });
    now.has = all;
    return { client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } };
  };
  const agree = async (kept, more = {}) => {
    const { prompter, written } = pipePrompter([]);
    const done = await agreeLarkApp({ agent: kept.agent, prompter, larkCli: kept.larkCli, register: page(kept.now), settleMs: 0, env: NO_BROWSER, ...more }).then(() => null, (error) => error);
    return { done, written: written(), pages: pages.splice(0), calls: kept.larkCli.calls.splice(0) };
  };

  // Made for the bot alone.
  const alone = keptApp(t, { has: larkScopes('bot') });
  const first = await agree(alone, { owner: 'ou_owner' });
  assert.deepEqual([first.done, first.pages, first.calls], [null, [all], [['login', all.user]]]);
  assert.match(first.written, /给飞书应用 cli_old 加上用你的身份读写的权限\n[\s\S]*授权 ASD 用你的身份读写飞书\n[\s\S]*隐私授权已改成同意\n/);
  assert.doesNotMatch(first.written, /不是原来的主人/);
  // Both are there now.
  const again = await agree(alone, { owner: 'ou_else' });
  assert.deepEqual([again.done, again.pages, again.calls], [null, [], []]);
  assert.match(again.written, /授权的不是原来的主人，机器人现在把授权的这个账号当作主人/);

  // Only the login is short of something, or a permission was taken off since the app was asked for it.
  const login = keptApp(t, { has: all, login: ['offline_access'] });
  assert.deepEqual((await agree(login)).calls, [['login', all.user]]);
  const off = keptApp(t, { has: { ...all, user: all.user.filter((scope) => !scope.startsWith('mail:')) } });
  saveAsked(off.agent.dataDir, { appId: 'cli_old', scopes: all, missing: { events: [], callbacks: [] } });
  const less = await agree(off);
  assert.deepEqual([less.done, less.pages, less.calls], [null, [], [['login', off.now.has.user]]]);
});

test('agreeing that is given up on either page leaves the instance as it was, saying why', async (t) => {
  const refused = keptApp(t, { has: larkScopes('bot') });
  const declined = async () => { throw Object.assign(new Error('declined'), { code: 'access_denied', description: 'declined' }); };
  await assert.rejects(agreeLarkApp({ agent: refused.agent, prompter: pipePrompter([]).prompter, larkCli: refused.larkCli, register: declined }),
    (error) => error.name === 'GoBack' && /^隐私授权没有改成同意：/.test(error.notice));
  assert.deepEqual(refused.larkCli.calls, []);

  const skipped = keptApp(t, { has: larkScopes('bot') });
  const h = terminalHarness(t);
  const waiting = (options) => new Promise((_resolve, reject) => {
    options.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=A', expireIn: 600 });
    options.signal.addEventListener('abort', () => reject({ code: 'abort', description: 'aborted' }));
  });
  const driving = h.drive([['按 s 跳过，应用不改动', 's']]);
  await assert.rejects(agreeLarkApp({ agent: skipped.agent, prompter: h.options.prompter, larkCli: skipped.larkCli, register: waiting, env: NO_BROWSER }),
    (error) => error.name === 'GoBack' && error.notice === '隐私授权没有改成同意：跳过了飞书页面');
  await driving;

  const unauthorized = keptApp(t, { has: larkScopes() });
  unauthorized.larkCli.finishUserLogin = async () => { throw new Error('authorization declined'); };
  await assert.rejects(agreeLarkApp({ agent: unauthorized.agent, prompter: pipePrompter([]).prompter, larkCli: unauthorized.larkCli, env: NO_BROWSER }),
    (error) => error.name === 'GoBack' && error.notice === '隐私授权没有改成同意：authorization declined');
});

test('no longer agreeing removes the owner\'s login, once it is known who they are, and says so only when it is gone', async (t) => {
  const decline = async (kept) => {
    const { prompter, written } = pipePrompter([]);
    const done = await declineLarkApp({ agent: kept.agent, prompter, larkCli: kept.larkCli }).catch((error) => error);
    return { done, written: written(), calls: kept.larkCli.calls };
  };
  const all = larkScopes();
  // The app was made to search as its owner, so it cannot search as itself yet.
  const kept = await decline(keptApp(t, { has: all, login: all.user }));
  assert.deepEqual([kept.done, kept.calls], [{ ownerOpenId: 'ou_owner' }, [['logout', 'superagent-asd']]]);
  assert.match(kept.written, /你的飞书登录已删除，它只剩机器人自己的权限\n[\s\S]*它还不能用自己的身份搜消息，要用就运行 ovsa login lark asd 补上这个权限\n/);
  const searches = await decline(keptApp(t, { has: { tenant: larkScopes('bot').tenant, user: all.user }, login: all.user }));
  assert.doesNotMatch(searches.written, /搜消息/);

  // Without a login nothing tells whose the instance is.
  const unknown = await decline(keptApp(t, { has: all }));
  assert.equal(unknown.done.name, 'GoBack');
  assert.match(unknown.done.notice, /^隐私授权没有改：读不到你现在的飞书登录，认不出谁是主人。先运行 ovsa login lark asd /);
  assert.deepEqual(unknown.calls, []);

  const stuck = keptApp(t, { has: all, login: all.user });
  stuck.larkCli.logoutUser = async () => {};
  const { done, written } = await decline(stuck);
  assert.match(done.message, /superagent-asd 的用户登录没有删掉，它还能用你的身份/);
  assert.doesNotMatch(written, /已删除/);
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
  assert.match(error.notice, /^这个飞书账号不能运行机器人（tenant_access_token failed: code=21001 access denied by access control policy），用豆包账号登录的飞书就是这样。换手机号注册的飞书账号或公司的飞书账号再来，或者先用微信等其他渠道。刚建的应用 cli_doubao 用不了，可以在开放平台删掉$/);
  assert.doesNotMatch(written(), /已创建/);
  assert.deepEqual(larkCli.calls, [], 'no profile, no owner authorization');

  // Picked, not made: there is nothing new to delete.
  const picked = await connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter: pipePrompter([]).prompter, larkCli: fakeLarkCli(),
    fetchImpl: policyRefused, profile: 'superagent-new', source: 'select', register }).then(() => null, (rejected) => rejected);
  assert.equal(picked?.name, 'GoBack');
  assert.doesNotMatch(picked.notice, /刚建的应用/);
});

test('a Feishu page that was declined opens again, or is left for a bot that exists, or gone back from', async (t) => {
  const scopes = larkScopes();
  const granted = [...scopes.tenant, ...scopes.user].map((scope) => ({ scope, token_types: ['tenant', 'user'] }));
  const connect = async (steps, range = {}) => {
    const h = terminalHarness(t);
    let pages = 0;
    const register = async (options) => {
      pages += 1;
      options.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=A', expireIn: 600 });
      if (pages === 1) return Promise.reject({ code: 'access_denied', description: 'declined' });
      return { client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } };
    };
    const driving = h.drive([['飞书页面上取消了'], ...steps]);
    const result = await connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter: h.options.prompter, larkCli: fakeLarkCli(),
      fetchImpl: pickedApp(granted), profile: 'superagent-new', register, canGoBack: true, env: NO_BROWSER, ...range }).catch((error) => error);
    await driving;
    return { result, pages, screen: stripAnsi(h.screen()) };
  };
  const again = await connect([['接下来', '\r']]);
  assert.deepEqual([again.result.appId, again.pages], ['cli_old', 2]);
  const typed = await connect([['接下来', DOWN, '\r'], ['复制下面两项'], ['App ID', 'cli_abc123\r'], ['App Secret', 's\r'], ['租户', '\r']]);
  assert.deepEqual([typed.result.appId, typed.pages], ['cli_abc123', 1]);
  const left = await connect([['接下来', DOWN, DOWN, '\r']]);
  assert.deepEqual([left.result.name, left.pages], ['GoBack', 1]);
  assert.match(left.screen, /按 m 用已有的机器人，填它的 App ID\n[\s\S]*用已有的机器人 {2}填它的 App ID 和 App Secret/);

  // On the bot's own identity that is no way out: only the owner's login tells whose such an app is.
  const alone = await connect([['接下来', DOWN, '\r']], { access: 'bot', capabilities: [] });
  assert.deepEqual([alone.result.name, alone.pages], ['GoBack', 1]);
  assert.doesNotMatch(alone.screen, /用已有的机器人/);
});

test('the pages ask Feishu for what was agreed to: a new app, one that lacks something, and the owner\'s login', async (t) => {
  const { completeLarkApp, larkNeeds, reauthorizeOwner, updateLarkApp } = await import('../src/setup.mjs');
  const callbacks = { callback_type: 'websocket', subscribed_callbacks: CALLBACKS };
  for (const [access, capabilities] of [['owner', CONSENT.capabilities], ['owner', WITHOUT_CHATS.capabilities], ['bot', []]]) {
    const scopes = larkScopes(access, capabilities);
    const logins = scopes.user.length ? [['login', scopes.user]] : [];
    const pages = [];
    const register = async (options) => {
      pages.push(options.addons.scopes);
      return { client_id: 'cli_old', client_secret: 's', user_info: { open_id: 'ou_owner' } };
    };
    // An app that has these scopes but the first of them, and a login with as much.
    const granted = [...scopes.tenant.slice(1).map((scope) => ({ scope, token_types: ['tenant'] })), ...scopes.user.map((scope) => ({ scope, token_types: ['user'] }))];
    const platform = pickedApp(granted, { events: EVENTS, callbacks });
    const cli = () => ({ ...fakeLarkCli(), userScopes: async () => (scopes.user.length ? scopes.user : null), get: async ({ pathname }) => {
      const { code, data, bot } = await (await platform(`https://open.feishu.cn${pathname}?`)).json();
      return { code, data: data ?? bot };
    } });
    const login = ({ calls }) => calls.filter(([kind]) => kind === 'login');

    const connected = cli();
    await connectLark({ plan: { displayName: 'OpenViking SuperAgent' }, prompter: pipePrompter([]).prompter, larkCli: connected, fetchImpl: platform,
      profile: 'superagent-asd', access, capabilities, register, settleMs: 0 });
    assert.deepEqual([pages.splice(0), login(connected)], [[scopes], logins], `a new app, ${access} ${capabilities}`);

    // An instance goes by what it was saved with.
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-app-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const agent = { id: 'asd', displayName: 'ASD', profile: 'superagent-asd', dataDir, privacyConsent: { ...CONSENT, capabilities }, ...(access === 'bot' ? { larkMessageAccess: 'bot' } : {}) };
    const needs = await larkNeeds({ agent, larkCli: cli() });
    assert.deepEqual([needs.missing.scopes, needs.login], [{ tenant: [scopes.tenant[0]], user: [] }, []], 'what it was not given is not missing');
    await completeLarkApp({ agent, prompter: pipePrompter(['y']).prompter, larkCli: cli(), register, settleMs: 0 });
    assert.deepEqual(pages.splice(0), [scopes]);
    const renewed = cli();
    await reauthorizeOwner({ agent, prompter: pipePrompter([]).prompter, larkCli: renewed });
    assert.deepEqual(login(renewed), logins);
    const updated = { ...cli(), userScopes: async () => ['offline_access'] };
    await updateLarkApp({ agent, prompter: pipePrompter(['y']).prompter, larkCli: updated, register });
    assert.deepEqual([pages.splice(0), login(updated)], [[scopes], logins]);
  }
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
  assert.match(output, /用机器人 小助手\n/);
  assert.doesNotMatch(output, /个权限没开通/);
  assert.match(output, /事件走长连接还是 webhook 读不到/);
  assert.match(output, /缺的在飞书开放平台给应用补上；你是应用的所有者或管理员的话，之后运行 ovsa setup 也能补/);
  // The only page left; without a terminal its link is all there is.
  assert.match(output, /\n授权 小助手 用你的身份读写飞书\n {2}在浏览器里打开这个链接：\nhttps:\/\/accounts\.feishu\.cn\/x\n {2}在页面上点授权\n/);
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

test('while a page waits, m switches to typing the App ID and Secret of a bot that exists, checked with the platform', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  const prompter = new Prompter({ input, output, env: {} });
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
  const app = await registerApp({ plan: { displayName: 'OpenViking SuperAgent' }, prompter, scopes: larkScopes(), env: NO_BROWSER, register, fetchImpl });
  await typing;
  assert.match(written, /按 m 用已有的机器人，填它的 App ID\n/);
  assert.equal(aborted, true, 'the abandoned registration stops polling');
  assert.deepEqual(app, { appId: 'cli_abc123', appSecret: 'the-secret', brand: 'feishu', ownerOpenId: null });
  assert.deepEqual(tried.map(([, appId]) => appId), ['cli_abc123', 'cli_abc123']);
  assert.ok(tried.every(([url]) => url === 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal'));
  assert.match(written, /打开要用的应用，从「凭证与基础信息」复制下面两项/);
  assert.match(written, /平台不认这组凭证（tenant_access_token failed: code=10014 app secret invalid）/);
  assert.doesNotMatch(written, /the-secret|wrong/);
});

const ENGLISH_RUNTIMES = RUNTIMES.map((runtime) => ({ ...runtime, note: 'ok' }));

test('in English, a first setup says it all in English', async (t) => {
  const h = harness(t, [''], { runtimes: ENGLISH_RUNTIMES });
  h.options.env.OV_SUPERAGENT_LANG = 'en';
  h.options.agree = askConsent;
  // The agreement asked with it, as on a terminal.
  h.options.prompter = new Prompter({ input: Object.assign(new PassThrough(), { isTTY: false }), output: new PassThrough() });
  h.options.prompter.input.end('\n1\n');
  let text = '';
  h.options.prompter.output.on('data', (chunk) => { text += chunk; });
  h.options.updates = { plan: codexUpdate(), run: async () => ({ version: '0.120.0', updated: true }) };
  h.options.control.autostart = async () => 0;
  assert.equal(await setupCommand(h.options), 0);
  assert.doesNotMatch(text, /[一-鿿]|undefined/);
  assert.match(text, /Where to chat with it\n {2}1\) Feishu\/Lark/);
  assert.match(text, /Bob is running, on Codex\n/);
  assert.deepEqual(h.calls.filter(([kind]) => kind === 'greet'), [
    ['greet', 'ou_owner', 'Bob is connected to Feishu/Lark. Reply "Hi" to check that messages work both ways.'],
  ]);
  assert.match(text, /\nBob is ready\n {2}Feishu\/Lark: it said hello in your chat; just answer\. If you do not see it, search for "Bob"\n/);
  // OV_SUPERAGENT_LANG is the owner's own choice, so later commands keep it.
  assert.equal(fs.readFileSync(path.join(h.home, '.ov-superagent', 'language'), 'utf8'), 'en\n');
});

test('OneBot is a QQ of its own, last in the list; the summary says how its groups are followed, or what a policy file that is there decides', async (t) => {
  for (const [policy, said] of [
    [null, /QQ \(OneBot\): Message the account in a private QQ chat; it follows every group it is in, and \S+[\\/]onebot[\\/]config\.json can set a group to "off"/],
    ['{"groups": {"*": "off"}}\n', /QQ \(OneBot\): Message the account in a private QQ chat; groups \S+[\\/]onebot[\\/]config\.json does not name are "off", and a group it names follows its own entry/],
  ]) {
    const h = harness(t, ['6'], { runtimes: ENGLISH_RUNTIMES });
    h.options.env.OV_SUPERAGENT_LANG = 'en';
    h.options.connect.onebot = async ({ plan }) => {
      if (!policy) return;
      fs.mkdirSync(path.join(plan.dataDir, 'onebot'), { recursive: true });
      fs.writeFileSync(path.join(plan.dataDir, 'onebot', 'config.json'), policy);
    };
    assert.equal(await setupCommand(h.options), 0);
    assert.doesNotMatch(h.written(), /[一-鿿]|undefined/);
    assert.match(h.written(), / {2}6\) QQ \(OneBot\).*\n(?! {2}7\))/);
    assert.match(h.written(), said);
  }
});

test('with a locale that is not Chinese, a terminal setup asks the language first, once, and keeps it', async (t) => {
  const h = terminalHarness(t);
  h.options.env.LANG = 'en_US.UTF-8';
  // Chinese comes first; this owner takes it.
  const driving = h.drive([['Language / 语言', '\r'], ['在哪里和它聊天', '\x03']]);
  await assert.rejects(setupCommand(h.options), { name: 'PromptAborted' });
  await driving;
  assert.match(h.screen(), /Language \/ 语言（↑↓ 移动，回车确认）\n\x1b\[\?25l❯ 中文\n {2}English/);
  assert.ok(h.screen().indexOf('Language / 语言') < h.screen().indexOf('OpenViking SuperAgent setup'), 'asked before anything else is said');
  assert.equal(fs.readFileSync(path.join(h.home, '.ov-superagent', 'language'), 'utf8'), 'zh\n');

  const again = terminalHarness(t);
  again.options.env.LANG = 'en_US.UTF-8';
  fs.mkdirSync(path.join(again.home, '.ov-superagent'), { recursive: true });
  fs.writeFileSync(path.join(again.home, '.ov-superagent', 'language'), 'en\n');
  const drivingAgain = again.drive([['Where to chat with it', '\x03']]);
  await assert.rejects(setupCommand(again.options), { name: 'PromptAborted' });
  await drivingAgain;
  assert.doesNotMatch(again.screen(), /Language/);

  // Without a terminal nothing is asked or kept: Chinese it is.
  const piped = harness(t, ['']);
  piped.options.env.LANG = 'en_US.UTF-8';
  assert.equal(await setupCommand(piped.options), 0);
  assert.match(piped.written(), /在哪里和它聊天/);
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
  assert.match(text, /1\) Bot name\s+ASD\n  2\) Role\s+Keep the current soul\n  3\) Workspace\s+~[\\/]ws\n[\s\S]*  6\) Feishu\/Lark app\s+the current app\n[\s\S]*  10\) Other settings\s+Group chats: every message · all off\n\n  11\) Save\n  12\) Discard changes/);
  // What a setting says shows above the list drawn after it.
  assert.doesNotMatch(text, /No OpenViking found|Stop using it/);
  assert.match(text, /11\) Save \(2 changes\)/);
  assert.match(text, /Changing ASD:\n  Connect WeChat \(scan a code with your phone\)\n  Primary channel: Feishu\/Lark → WeChat\n/);
  assert.match(text, /ASD is updated\n  WeChat: say "hi" to it first/);
});

test('meeting notes are stored by the first colleague on Feishu; a second instance does not ask for them', async (t) => {
  const h = harness(t, ['1', '']);
  existing(h, { meetingNotes: true });
  h.options.allocate = async () => 3739;
  const agreed = [];
  h.options.agree = async (prompter, about) => { agreed.push(about); return AGREED; };
  assert.equal(await setupCommand(h.options), 0);
  assert.deepEqual(h.manifest().agents.map(({ id, meetingNotes }) => [id, meetingNotes]), [['asd', true], ['bob', false]]);
  assert.deepEqual(agreed, [{ role: 'colleague', runtime: 'Codex', meetings: false }]);
});

test('meeting notes are read as the owner, so a bot-only Feishu/Lark bot never stores them', async (t) => {
  // Switching them on is refused, and nothing changes.
  //                          change asd  other  notes  done  discard
  const refused = harness(t, ['2',        '10',  '1',   '6',  '12']);
  const before = existing(refused, { larkMessageAccess: 'bot' });
  assert.equal(await setupCommand(refused.options), 0);
  assert.match(refused.written(), /会议纪要要用你的身份读：先在「隐私授权」里选同意\n[\s\S]*1\) 会议纪要入库\s+关 · /);
  assert.deepEqual(refused.manifest().agents, [before]);
  assert.deepEqual(refused.calls, []);

  // An instance that stores them and moves to a bot-only app switches them off.
  //                        change asd  飞书应用  pick  save  call it 小助手
  const moved = harness(t, ['2',        '6',      '2',  '11', 'n']);
  const was = existing(moved, { meetingNotes: true });
  moved.options.agree = async () => DECLINED;
  recordLark(moved, { name: '小助手' });
  assert.equal(await setupCommand(moved.options), 0);
  assert.match(moved.written(), /会议纪要要用你的身份读，会议纪要入库随之关掉/);
  assert.deepEqual(moved.manifest().agents, [{ ...was, larkMessageAccess: 'bot', larkOwnerOpenId: 'ou_owner', meetingNotes: false, privacyConsent: DECLINED.consent }]);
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
  assert.match(h.written(), /会议纪要已经由 BEE 入库：一台机器上只有一个实例能开，先修改 bee 把它关掉\n[\s\S]*1\) 会议纪要入库\s+关 · /);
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
  assert.match(text, /1\) 新建一个实例\n  2\) 修改 ASD\s+飞书  ▲ 飞书应用缺权限，进去补齐\n/);
  assert.match(text, /6\) 飞书应用\s+现在的应用（缺 3 项：1 个权限、接收消息事件、文档评论事件）\n/);
  assert.match(text, /1\) 补齐缺的 3 项\s+1 个权限、接收消息事件、文档评论事件；保存时打开飞书页面确认，你要是这个应用的所有者或管理员\n  2\) 不换，用现在的应用/);
  assert.match(text, /6\) 飞书应用\s+现在的应用，保存时补齐缺的 3 项（已改）/);
  assert.match(text, /将修改 ASD：\n  补齐飞书应用缺的权限和事件（在浏览器里确认一次）\n/);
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
  assert.match(h.written(), /2\) 修改 ASD\s+飞书  ▲ 飞书需重新授权\n/);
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
          ...MEETING_EVENTS.map((event_type) => ({ event_type })),
        ] } } };
      }
      return { code: 0, data: { activate_status: 2 } };
    },
    async userScopes() { return login; },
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

  // Declining the page still renews the owner's login for what the app has.
  const input = new PassThrough();
  input.end('n\n');
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  const cli = larkCli(['search:message'], ['im:message']);
  const updated = await updateLarkApp({ agent: { id: 'asd', displayName: 'ASD', profile: 'superagent-asd' },
    prompter: new Prompter({ input, output }), larkCli: cli, scopes, register: async () => { throw new Error('not asked for'); } });
  assert.equal(updated, false);
  assert.match(written, /有 1 个权限没开通（消息）：im:chat:read/);
  assert.match(written, /你给 ASD 的授权还缺 1 个权限（会议），再授权一次/);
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
