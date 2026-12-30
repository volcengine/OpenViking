// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { capabilities } from '../../daemon/src/capabilities.mjs';
import { GoBack, PromptAborted } from '../src/prompt.mjs';
import { showPage, showScan } from '../src/qr.mjs';
import { foundRuntimes } from '../src/runtimes.mjs';
import { setupCommand } from '../src/setup.mjs';
import { WebPrompter } from '../src/web-prompter.mjs';
import { PRIVACY_CONSENT_VERSION } from '../src/privacy-consent.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a text question stays open with its error until an answer passes, then folds into the record', async () => {
  const prompter = new WebPrompter();
  const asked = prompter.text('实例名称', { initial: 'agent2', validate: (value) => (value === 'all' ? '这个名字留给命令用' : null), label: '名称' });
  const { id } = prompter.view().question;
  assert.deepEqual(prompter.view().question, { id, back: false, type: 'text', label: '实例名称', short: '名称', initial: 'agent2' });

  assert.equal(prompter.answer({ question: 'q999', value: 'x' }), false, 'not the open question');
  prompter.answer({ question: id, value: 'all' });
  assert.equal(prompter.view().question.error, '这个名字留给命令用');
  // Nothing typed takes the value shown, as Enter does on a terminal.
  prompter.answer({ question: id, value: '  ' });
  assert.equal(await asked, 'agent2');
  assert.equal(prompter.view().question, null);
  assert.deepEqual(prompter.view().entries, [{ kind: 'answer', text: 'agent2', label: '名称' }]);
  assert.equal(prompter.asked, 1);
});

test('choices are answered by index and come back as their values; a secret is never in the record', async () => {
  const prompter = new WebPrompter();
  const runtime = { id: 'codex' };
  const picked = prompter.select('Agent 运行时', [{ label: 'Codex', value: runtime, hint: '已登录' }, { label: 'Claude Code', value: 'claude', disabled: true }]);
  const question = prompter.view().question;
  assert.deepEqual(question.choices, [{ label: 'Codex', hint: '已登录' }, { label: 'Claude Code', disabled: true }]);
  prompter.answer({ question: question.id, value: 1 });
  assert.equal(prompter.view().question.error, '选一项', 'a disabled choice is not an answer');
  prompter.answer({ question: question.id, value: 0 });
  assert.equal(await picked, runtime);

  const ims = prompter.multiselect('接入哪些 IM', [{ label: '飞书', value: 'lark' }, { label: '微信', value: 'weixin' }], { initial: [0] });
  const many = prompter.view().question;
  assert.deepEqual(many.initial, [0]);
  prompter.answer({ question: many.id, value: [] });
  assert.equal(prompter.view().question.error, '至少选 1 项');
  prompter.answer({ question: many.id, value: [1, 0] });
  assert.deepEqual(await ims, ['lark', 'weixin']);

  // What takes time to find out joins the open question.
  const late = prompter.select('要做什么', [{ label: '修改 Bob', value: 'bob' }], { later: Promise.resolve([{ label: '修改 Bob', value: 'bob', hint: '缺 3 个权限' }]) });
  assert.deepEqual(prompter.view().question.choices, [{ label: '修改 Bob' }]);
  await tick();
  assert.deepEqual(prompter.view().question.choices, [{ label: '修改 Bob', hint: '缺 3 个权限' }]);
  prompter.answer({ question: prompter.view().question.id, value: 0 });
  assert.equal(await late, 'bob');

  const secret = prompter.secret('App Secret');
  prompter.answer({ question: prompter.view().question.id, value: 's3cret' });
  assert.equal(await secret, 's3cret');
  assert.ok(!JSON.stringify(prompter.view()).includes('s3cret'));
  const key = prompter.secret('API Key', { tail: 5 });
  prompter.answer({ question: prompter.view().question.id, value: `${'k'.repeat(40)}7k2qx` });
  assert.equal(await key, `${'k'.repeat(40)}7k2qx`);
  assert.equal(prompter.view().entries.at(-1).text, '******7k2qx');

  const sure = prompter.confirm('确认删除这个实例？', false);
  assert.equal(prompter.view().question.initial, false);
  prompter.answer({ question: prompter.view().question.id, value: true });
  assert.equal(await sure, true);
});

test('back leaves a question only while setup lets it', async () => {
  const prompter = new WebPrompter();
  const first = prompter.select('要做什么', [{ label: '新建一个实例', value: 'new' }], { back: false });
  prompter.navigable = true;
  assert.equal(prompter.view().question.back, false);
  prompter.answer({ question: prompter.view().question.id, back: true });
  assert.ok(prompter.view().question, 'still open');
  prompter.answer({ question: prompter.view().question.id, value: 0 });
  assert.equal(await first, 'new');

  const second = prompter.text('机器人名字');
  assert.equal(prompter.view().question.back, true);
  prompter.answer({ question: prompter.view().question.id, back: true });
  await assert.rejects(second, GoBack);
});

test('the record follows the terminal: spinners settle in place and rewind takes back what came after the mark', () => {
  const prompter = new WebPrompter();
  prompter.section('OpenViking 记忆', { step: 1, total: 4 });
  const mark = prompter.mark();
  const spinning = prompter.spin('核对应用');
  prompter.info('\x1b[2m提示\x1b[22m');
  spinning.succeed('应用可用');
  prompter.spin('再看一次').stop();
  assert.deepEqual(prompter.view().entries, [
    { kind: 'section', text: 'OpenViking 记忆', step: 1, total: 4 },
    { kind: 'success', text: '应用可用' },
    { kind: 'info', text: '提示' },
  ]);
  const { version } = prompter.view();
  prompter.rewind(mark);
  assert.equal(prompter.view().entries.length, 1);
  assert.ok(prompter.view().version > version);
});

test('a code to scan is its link and matrix, with the keys of the wait as buttons', async () => {
  const prompter = new WebPrompter();
  const pressed = [];
  let backs = 0;
  const scan = showScan(prompter, {
    url: 'https://open.feishu.cn/page/launcher?user_code=ABCD', title: '第 1 次扫码', label: '等待扫码',
    keys: { m: ['手动填 App ID', () => pressed.push('m')] }, onBack: () => { backs += 1; },
  });
  const view = prompter.view();
  assert.equal(view.scan.url, 'https://open.feishu.cn/page/launcher?user_code=ABCD');
  assert.equal(view.scan.matrix.length, view.scan.matrix[0].length);
  assert.match(view.scan.matrix.join(''), /^[01]+$/);
  assert.deepEqual(view.keys, { keys: [{ key: 'm', label: '手动填 App ID' }], back: true });

  scan.status('等待扫码确认');
  scan.say('识别到国际版 Lark 租户');
  assert.equal(prompter.view().scan.status, '等待扫码确认');
  assert.deepEqual(prompter.view().scan.notes, ['识别到国际版 Lark 租户']);
  assert.equal(prompter.press({ key: 'x' }), false);
  prompter.press({ key: 'm' });
  prompter.press({ back: true });
  assert.deepEqual([pressed, backs], [['m'], 1]);
  scan.stop();
  assert.equal(await scan.pressed, false);
  assert.deepEqual([prompter.view().scan, prompter.view().keys], [null, null]);

  // The key that ends a wait resolves it, as `s` skips the wait for a first message.
  const watch = prompter.watchKey('s');
  assert.deepEqual(prompter.view().keys.keys, [{ key: 's', label: '跳过' }]);
  prompter.press({ key: 's' });
  assert.equal(await watch.pressed, true);
});

test('abort refuses the open question and every later one, and leaves a wait the way back would', async () => {
  const prompter = new WebPrompter();
  const open = prompter.text('机器人名字');
  let left = false;
  prompter.watchKey(null, { onBack: () => { left = true; } });
  prompter.abort();
  await assert.rejects(open, PromptAborted);
  assert.equal(left, true);
  await assert.rejects(prompter.confirm('开始接入？'), PromptAborted);
  assert.throws(() => prompter.scan({ url: 'https://example.com', title: '扫码' }), PromptAborted);
});

// `ovsa setup` itself, answered the way the console's page answers it.
test('a first instance through the web prompter: the CLI flow asks, the page answers, and the instance is saved and started', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-web-setup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const prompter = new WebPrompter();
  const running = setupCommand({
    prompter,
    env: { HOME: home, PATH: '', LARK_CLI_BIN: '/opt/lark/bin/lark-cli', LANG: 'zh_CN.UTF-8' },
    homeDir: home,
    detect: {
      search: () => foundRuntimes([{ id: 'codex', label: 'Codex', model: 'codex:', bin: '/opt/codex/bin/codex', binEnv: 'CODEX_BIN', available: true, note: '已登录' }]),
      openViking: async () => ({ configPath: null, url: 'http://127.0.0.1:1933', usable: true }),
    },
    configureOV: async ({ detect, ...options }) => detect(options),
    soul: { read: async () => '', write: async (input) => input.uri },
    connect: {
      // The page to confirm is shown through the prompter, for the browser this one is open in.
      lark: async ({ plan, profile, prompter: asking }) => {
        const page = showPage(asking, { url: 'https://open.feishu.cn/page/launcher?user_code=ABCD', title: '创建飞书机器人 Bob', todo: '在页面上点创建' });
        const { title, page: opens, todo } = asking.view().scan;
        calls.push(['lark', plan.id, [title, opens, todo]]);
        page.stop();
        return { profile, ownerOpenId: 'ou_owner', name: '小维' };
      },
      greet: async (message) => { calls.push(['greet', message.userId]); },
    },
    control: { start: async (target) => { calls.push(['start', target]); return 0; } },
    updates: { plan: async () => null },
    suggest: () => ({ id: 'bob', displayName: 'Bob' }),
    listen: async () => ({ wait: async () => true }),
    allocate: async () => 3738,
  });

  // The page: every question takes the value it shows, and one that shows none
  // is not answered without a choice.
  const seen = [];
  const answering = (async () => {
    for (;;) {
      const { question, keys } = prompter.view();
      if (question) {
        seen.push(question.label);
        if (question.type === 'select' && !question.initial.length) {
          for (const nothing of [[], null]) {
            prompter.answer({ question: question.id, value: nothing });
            assert.equal(prompter.view().question.error, '还没选：先点选一项');
          }
        }
        const value = { text: '', confirm: true, select: question.initial?.[0] ?? 0, multiselect: question.initial }[question.type];
        prompter.answer({ question: question.id, value });
      } else if (keys?.keys.some((item) => item.key === 's')) {
        prompter.press({ key: 's' });
      }
      await tick();
      if (done) return;
    }
  })();
  let done = false;
  const code = await running.finally(() => { done = true; });
  await answering;

  assert.equal(code, 0);
  assert.deepEqual(seen, ['在哪里和它聊天', '同意它用你的身份读写飞书吗']);
  const manifest = JSON.parse(fs.readFileSync(path.join(home, '.ov-superagent', 'config.json'), 'utf8'));
  assert.deepEqual([manifest.agents[0].id, manifest.agents[0].displayName, manifest.agents[0].connectors, manifest.agents[0].privacyConsent.version],
    ['bob', '小维', ['lark'], PRIVACY_CONSENT_VERSION]);
  assert.deepEqual(calls, [['lark', 'bob', ['创建飞书机器人 Bob', true, '在页面上点创建']], ['start', 'bob'], ...(capabilities.console ? [['start', 'console']] : []), ['greet', 'ou_owner']]);
  const record = prompter.view().entries;
  assert.deepEqual(record.filter((entry) => entry.kind === 'section').map((entry) => [entry.text, entry.step]),
    [['连接 OpenViking', 1], ['接入聊天', 2], ['启动', 3]]);
  assert.ok(record.some((entry) => entry.kind === 'answer' && entry.label === '聊天' && entry.text === '飞书'));
  assert.ok(record.some((entry) => entry.text.includes('小维 (bob) 已就绪')), 'the summary is the last thing the page shows');
});
